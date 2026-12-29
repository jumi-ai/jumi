/**
 * Shared local Git policy discovery/plan for Pi parent git.
 *
 * Split from `pi_parent_git.ts` for the file-size ratchet: the same
 * execution-setting rules protect setup cleanup, local inspection, patch
 * collection, provenance and release. Discovery uses `git config --list
 * --name-only -z` (read-only), preserves case-sensitive subsection identity
 * (including URL rewrite sections), keeps a key containing `=` distinct from
 * its reset value via `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`, and throws when
 * discovery fails or a key cannot be represented losslessly so callers skip
 * the requested Git operation and use their existing failure result.
 */

/** Env keys a read-only parent git call inherits; everything else is dropped. */
const PI_PARENT_GIT_READONLY_PASSTHROUGH_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TZ",
  "XDG_CONFIG_HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_SYSTEM",
] as const;

/**
 * Minimal env for read-only parent git (status, diff, ls-files, snapshots,
 * setup cleanup). An allowlist: provider and forge credential names from the
 * parent process (provider keys, `GIT_AUTH_TOKEN`, forge tokens, job secrets)
 * never reach the child, so even a repository configuration that escaped
 * neutralization could not exfiltrate them through the child's env.
 */
export function piParentGitReadOnlyEnv(from: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of PI_PARENT_GIT_READONLY_PASSTHROUGH_KEYS) {
    const value = from[key];
    if (value !== undefined) env[key] = value;
  }
  // Pager/editor/prompt fallbacks: repository config can no longer select
  // the program git spawns, and nothing here ever prompts or pages.
  env.GIT_PAGER = "cat";
  env.GIT_EDITOR = "true";
  env.GIT_ASKPASS = "false";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_LFS_SKIP_SMUDGE = "1";
  return env;
}

function piParentGitDiscoveryEnv(source?: Record<string, string | undefined>): Record<string, string> {
  // Caller-supplied env may carry GIT_CONFIG_GLOBAL/GIT_CONFIG_NOSYSTEM or a
  // custom HOME; keep those while the allowlist still drops credentials.
  return source ? piParentGitReadOnlyEnv({ ...process.env, ...source }) : piParentGitReadOnlyEnv();
}

async function piParentGitReadConfigKeys(
  workdir: string,
  source?: Record<string, string | undefined>
): Promise<string[]> {
  // The discovery read itself runs subcommand `config`, so it carries an
  // inline `alias.config=` guard: a planted `alias.config = !...` must not
  // shadow the listing that enumerates it. Any failure or undecodable key
  // throws: callers skip the requested Git operation instead of running it
  // on an incomplete plan.
  let stdoutBytes: Uint8Array;
  try {
    const proc = Bun.spawn(["git", "--no-pager", "-c", "alias.config=", "config", "--list", "--name-only", "-z"], {
      cwd: workdir,
      stdout: "pipe",
      stderr: "pipe",
      env: piParentGitDiscoveryEnv(source),
    });
    // Drain stderr alongside stdout so a chatty config error cannot block on a full pipe.
    const [stdout, , exitCode] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).arrayBuffer(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`git config discovery failed with exit code ${exitCode}`);
    }
    stdoutBytes = new Uint8Array(stdout);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`pi parent git: repository config discovery failed: ${message}`);
  }
  return piParentGitParseConfigKeys(stdoutBytes);
}

/** Split NUL-separated `--name-only` config output into lossless keys. */
function piParentGitParseConfigKeys(stdout: Uint8Array): string[] {
  const keys: string[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let start = 0;
  for (let i = 0; i <= stdout.length; i += 1) {
    if (i < stdout.length && stdout[i] !== 0) continue;
    if (i > start) {
      let key: string;
      try {
        key = decoder.decode(stdout.subarray(start, i));
      } catch {
        throw new Error("pi parent git: cannot represent repository config key losslessly (undecodable bytes)");
      }
      if (!key || key.includes("\r") || key.includes("\n") || key.includes("\0")) {
        throw new Error("pi parent git: cannot represent repository config key losslessly");
      }
      keys.push(key);
    }
    start = i + 1;
  }
  return keys;
}

/**
 * Remove repository `url.*` rewrite sections from the checkout's own config.
 * An empty `-c` cannot cancel an `insteadOf` entry (match-based,
 * append-only, and ties lose to the file), so the discovered sections are
 * deleted where the agent could have written them (`.git/config`). Only
 * sections discovery actually saw are touched; anything else (system,
 * global, or include-sourced entries) is left alone and failures are
 * swallowed, so a clean checkout never notices this step.
 */
export async function piParentGitRemoveUrlSections(
  workdir: string,
  subsections: readonly string[],
  source?: Record<string, string | undefined>
): Promise<void> {
  const seen = new Set<string>();
  for (const subsection of subsections) {
    if (!subsection || seen.has(subsection)) continue;
    seen.add(subsection);
    try {
      // Same alias guard as the discovery read: this `config` invocation
      // must not expand a planted `alias.config`.
      const proc = Bun.spawn(
        ["git", "--no-pager", "-c", "alias.config=", "config", "--local", "--remove-section", `url.${subsection}`],
        {
          cwd: workdir,
          stdout: "pipe",
          stderr: "pipe",
          env: piParentGitDiscoveryEnv(source),
        }
      );
      await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    } catch {
      // Best-effort: the -c shadows still cover shorter hostile prefixes.
    }
  }
}

type PiParentGitDiscovered =
  { kind: "override"; key: string; value: string } | { kind: "urlRewrite"; subsection: string };

/**
 * Map one repository config key to its neutralization. Matching is
 * case-insensitive for the section and variable name while the configured
 * key (and subsection, including URL rewrite subsections) is returned
 * verbatim: git subsections are case-sensitive, so `filter.Foo.clean` and
 * `filter.foo.clean` are distinct keys. Returns `null` for keys that never
 * make git execute a program (cosmetic, ignore/exclude, transport selection,
 * values rather than programs). `url-rewrite` keys cannot be cancelled with
 * `-c` (match-based, append-only, ties lose); they get identity shadows plus
 * section removal.
 */
function piParentGitNeutralizeKey(key: string): PiParentGitDiscovered | null {
  const lowerKey = key.toLowerCase();
  let match = /^filter\.(.+)\.(clean|smudge)$/.exec(lowerKey);
  // `cat` is a content-preserving passthrough: the blob git writes is
  // byte-identical to the worktree file, matching a run without the filter.
  if (match) return { kind: "override", key, value: "cat" };
  match = /^filter\.(.+)\.required$/.exec(lowerKey);
  if (match) return { kind: "override", key, value: "false" };
  match = /^filter\.(.+)\.process$/.exec(lowerKey);
  // Empty disables the long-running process protocol, falling back to the
  // (neutralized) clean/smudge pair above.
  if (match) return { kind: "override", key, value: "" };
  match = /^diff\.(.+)\.textconv$/.exec(lowerKey);
  // `cat` keeps the diff content intact; an empty textconv breaks `git diff`.
  if (match) return { kind: "override", key, value: "cat" };
  match = /^diff\.(.+)\.command$/.exec(lowerKey);
  // Empty fails a full diff closed (no execution); `--no-ext-diff` callers
  // never reach the driver at all.
  if (match) return { kind: "override", key, value: "" };
  match = /^merge\.(.+)\.driver$/.exec(lowerKey);
  // Empty fails a merge closed instead of running the configured program.
  if (match) return { kind: "override", key, value: "" };
  match = /^pager\.(.+)$/.exec(lowerKey);
  if (match) return { kind: "override", key, value: "cat" };
  match = /^credential(\..+)?\.helper$/.exec(lowerKey);
  // Empty clears previously accumulated helpers (global and URL-scoped),
  // so only the baseline proxy helper remains.
  if (match) return { kind: "override", key, value: "" };
  // Any alias shadows the builtin of the same name and executes as the
  // parent (`alias.status = !touch marker`). An empty `-c` override wins
  // over repository config and falls back to the builtin, so the
  // legitimate subcommand still runs while the planted program never does.
  match = /^alias\.(.+)$/.exec(lowerKey);
  if (match) return { kind: "override", key, value: "" };
  // A planted proxy receives the forge `Authorization` header on the
  // release push/fetch path. The bare key is also in the static baseline;
  // scoped `http.<url>.proxy` entries need per-repo discovery like the
  // filter/diff drivers above. Empty disables the proxy.
  match = /^http\.proxy$/.exec(lowerKey);
  if (match) return { kind: "override", key, value: "" };
  match = /^http\.(.+)\.proxy$/.exec(lowerKey);
  if (match) return { kind: "override", key, value: "" };
  match = /^url\.(.+)\.(insteadof|pushinsteadof)$/.exec(lowerKey);
  // The subsection carries the rewrite base; preserve its exact case for
  // section removal. The -c override cannot cancel an exact-length hostile
  // prefix (ties lose to the file), so the section itself is removed from
  // the repository config as well.
  if (match) {
    const suffix = `.${match[2] ?? ""}`;
    const subsection = key.slice("url.".length, key.length - suffix.length);
    return { kind: "urlRewrite", subsection };
  }
  return null;
}

function piParentGitPushConfigEntry(
  plan: { args: string[]; configEntries: Array<[string, string]> },
  key: string,
  value: string
): void {
  // A key containing `=` cannot be written as one `-c key=value` argument
  // without splitting in the wrong place; GIT_CONFIG_KEY_n and
  // GIT_CONFIG_VALUE_n keep the key and its reset value distinct.
  if (key.includes("=")) plan.configEntries.push([key, value]);
  else plan.args.push("-c", `${key}=${value}`);
}

function piParentGitAddUrlShadows(
  plan: { args: string[]; configEntries: Array<[string, string]> },
  expectedOrigin: string | undefined
): void {
  if (!expectedOrigin) return;
  const url = expectedOrigin.trim();
  if (!url) return;
  piParentGitPushConfigEntry(plan, `url.${url}.insteadOf`, url);
  piParentGitPushConfigEntry(plan, `url.${url}.pushInsteadOf`, url);
}

/**
 * Per-repo config plan for one agent-writable checkout. Reads the effective
 * repository config (safe: `git config --list --name-only -z` never executes
 * anything) and neutralizes every distinct open-ended execution key it finds.
 * Throws when discovery fails or a discovered key cannot be represented
 * losslessly: callers must skip the requested Git operation rather than run
 * it with only the baseline. Resets are ordered before the baseline proxy
 * helper; keys containing `=` go through separate GIT_CONFIG_KEY_n/VALUE_n
 * environment entries so the key and reset value stay distinct.
 */
export interface PiParentGitPlan {
  /** `-c` options, all emitted before the static baseline. */
  args: string[];
  /** Separate `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` entries. */
  configEntries: Array<[string, string]>;
  /** `url.*` rewrite subsections to delete from the checkout's own config. */
  urlSubsections: string[];
}

export async function piParentGitRepoPlan(
  workdir: string,
  expectedOrigin?: string,
  source?: Record<string, string | undefined>
): Promise<PiParentGitPlan> {
  const keys = await piParentGitReadConfigKeys(workdir, source);
  const plan: PiParentGitPlan = { args: [], configEntries: [], urlSubsections: [] };
  const seen = new Set<string>();
  for (const key of keys) {
    const neutral = piParentGitNeutralizeKey(key);
    if (!neutral) continue;
    if (neutral.kind === "urlRewrite") {
      plan.urlSubsections.push(neutral.subsection);
      continue;
    }
    // Dedupe by the exact configured key: subsection case is part of the
    // identity, and a repeated identical key must not stop distinct keys
    // later in the listing from being covered.
    if (seen.has(neutral.key)) continue;
    seen.add(neutral.key);
    piParentGitPushConfigEntry(plan, neutral.key, neutral.value);
  }
  // Pin the expected origin (parent-owned, never agent-writable) and shadow
  // it against hostile `url.*.insteadOf` prefixes.
  if (expectedOrigin) {
    const url = expectedOrigin.trim();
    if (url) {
      piParentGitPushConfigEntry(plan, "remote.origin.url", url);
      piParentGitPushConfigEntry(plan, "remote.origin.pushurl", url);
    }
  }
  if (plan.urlSubsections.length > 0 || expectedOrigin) piParentGitAddUrlShadows(plan, expectedOrigin);
  return plan;
}

/**
 * Merge a plan's separate `GIT_CONFIG_*` entries into a base env, preserving
 * any entries the base already carried and appending after them.
 */
export function piParentGitPlanEnv<T extends Record<string, string | undefined>>(
  base: T,
  plan: Pick<PiParentGitPlan, "configEntries">
): T {
  if (plan.configEntries.length === 0) return { ...base };
  const env: Record<string, string | undefined> = { ...base };
  const rawCount = env.GIT_CONFIG_COUNT;
  const parsed = typeof rawCount === "string" && /^\d+$/.test(rawCount) ? Number.parseInt(rawCount, 10) : 0;
  let count = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  for (const [key, value] of plan.configEntries) {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  env.GIT_CONFIG_COUNT = String(count);
  return env as T;
}

/**
 * Per-repo `-c` overrides for one agent-writable checkout. Reads the
 * effective repository config (safe: `git config --list --name-only -z`
 * never executes anything) and neutralizes every open-ended execution key
 * it finds. Callers that may see keys containing `=` must use
 * `piParentGitRepoPlan` plus `piParentGitPlanEnv`; this helper returns the
 * argv-only portion for callers that only inspect argv.
 */
export async function piParentGitRepoArgs(workdir: string, expectedOrigin?: string): Promise<string[]> {
  return (await piParentGitRepoPlan(workdir, expectedOrigin)).args;
}
