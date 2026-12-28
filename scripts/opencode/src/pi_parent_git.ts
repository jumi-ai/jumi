/**
 * Hardened parent git over agent-writable Pi checkouts (jumi#1143).
 *
 * The Pi worker session can write the checkout's git config and hooks
 * (`.git/config`, `.git/hooks`) and any worktree file (including
 * `.gitattributes`). The parent then runs git over that same checkout
 * outside the worker sandbox (diff collection, provenance snapshots,
 * commit, push), so every such invocation must run with
 * repository-configured command execution disabled: hooks,
 * `core.fsmonitor`, external diff and textconv drivers, clean/smudge/process
 * filters, merge drivers, aliases, HTTP proxies, the pager, `core.sshCommand`, `core.askpass`, gpg
 * signing, submodule recursion, and credential-helper/`insteadOf` hijacks.
 * A planted `core.fsmonitor` or filter would otherwise execute as the
 * parent with the parent's env (provider key, forge push credential).
 *
 * Transport hijack (`remote.origin.url` rewrite to a same-host attacker
 * repo) is closed by pinning: the parent records the validated clone URL
 * at checkout time in `JUMI_PI_EXPECTED_ORIGIN_URL` (parent memory, never
 * agent-writable) and every transport (`push`/`fetch`/`ls-remote`) via the
 * `origin` nickname is rewritten to that explicit URL. An explicit URL
 * bypasses `remote.*.url`/`pushurl` entirely, so a rewritten nickname can
 * never redirect the push; `url.*.insteadOf` shadows are built from the
 * pinned URL (longest-match wins) and hostile rewrite sections are still
 * removed from the checkout's own config. Without a pin the transport is
 * refused (fail closed) rather than pushed to a possibly-hijacked remote.
 *
 * Mechanism (each behavior below is pinned by `pi_parent_git.test.ts`,
 * not assumed from the docs):
 * - A static `-c` baseline on top of `gitConfigArgs()` neutralizes every
 *   single-valued execution key. Command-line `-c` wins over all config
 *   files, so repository, worktree, and included values lose.
 * - Per-repo discovery (`git config --list`, which only reads and never
 *   executes anything) finds open-ended driver names the baseline cannot
 *   enumerate (`filter.<driver>.*`, `diff.<driver>.*`, `merge.<driver>.*`,
 *   `pager.<cmd>`, scoped credential helpers) and neutralizes each with
 *   `-c` using values probed to be execution-free and content-preserving
 *   (`cat` passthrough for clean/smudge/textconv, empty for process and
 *   external/merge drivers, `false` for `required`). An empty
 *   `-c credential.helper=` clears previously accumulated helpers (scoped
 *   and global), so the baseline proxy helper is the only one consulted.
 * - `url.*.insteadOf`/`pushInsteadOf` are match-based (an empty `-c`
 *   cannot cancel them), so discovery instead shadows the pinned expected
 *   origin URL with a full-length identity mapping (longest-match wins
 *   over shorter hostile prefixes), and deletes the discovered rewrite
 *   sections from the checkout's own config (ties lose to the file).
 *   Shadowing a hijacked `remote.*.url` value would preserve the hijack,
 *   so shadows are never derived from repository-configured remote URLs.
 * - Read-only calls (status, diff, ls-files, snapshots) run with an
 *   allowlist env that carries no provider or forge credential, plus
 *   `--no-pager --no-ext-diff --no-textconv` where the subcommand accepts
 *   them. The release path keeps its credential env and still pushes
 *   through the same proxy helper; the produced patch and pushed tree are
 *   unchanged for a legitimate change.
 */

import type { PiParentGitCredentials } from "./pi_git_credentials.ts";
import { gitConfigArgs, runGit } from "./workspace.ts";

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
 * Minimal env for read-only parent git (status, diff, ls-files, snapshots).
 * An allowlist: provider and forge credential names from the parent process
 * (provider keys, `GIT_AUTH_TOKEN`, forge tokens, job secrets) never reach
 * the child, so even a repository configuration that escaped neutralization
 * could not exfiltrate them through the child's env.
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

/**
 * Release env for mutating parent git (commit, push, fetch): the caller's
 * credential env (forge auth, author identity) plus the same non-interactive
 * program selection as the read-only env. The credential the push needs is
 * kept; nothing repository-configured is executed.
 */
export function piParentGitReleaseEnv(base: Record<string, string | undefined>): Record<string, string | undefined> {
  return { ...base, GIT_PAGER: "cat", GIT_EDITOR: "true", GIT_ASKPASS: "false" };
}

/**
 * Parent-owned pin for the `origin` remote over an agent-writable checkout.
 * Set at clone time (see `preparePiWorkerCheckout`) to the validated clone
 * URL without credentials; it lives in parent memory (`release.env`), never
 * in the agent-writable `.git/config`. Transport via the `origin` nickname
 * is rewritten to this explicit URL, so a `remote.origin.url` rewrite in the
 * checkout can never redirect the release push/fetch.
 */
export const PI_PARENT_GIT_EXPECTED_ORIGIN_ENV = "JUMI_PI_EXPECTED_ORIGIN_URL";

/**
 * Capture the pristine `origin` URL into parent memory before the session runs.
 * `preparePiWorkerCheckout` already pins the validated clone URL; custom test
 * seams clone a loopback `bare` remote without a pin, so the parent records
 * the checkout's current `remote.origin.url` here (before any agent write can
 * hijack it) and later rewrites `origin` transports to that explicit URL.
 * The read itself is `git config --get` with an alias guard: it never executes
 * repository-configured programs.
 */
export async function piParentGitEnsureOriginPin(
  workdir: string,
  env: Record<string, string | undefined>
): Promise<void> {
  if (env[PI_PARENT_GIT_EXPECTED_ORIGIN_ENV]) return;
  try {
    const proc = Bun.spawn(["git", "--no-pager", "-c", "alias.config=", "config", "--get", "remote.origin.url"], {
      cwd: workdir,
      stdout: "pipe",
      stderr: "pipe",
      env: piParentGitReadOnlyEnv(),
    });
    const [stdout, , exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) return;
    const url = stdout.trim();
    if (url) env[PI_PARENT_GIT_EXPECTED_ORIGIN_ENV] = url;
  } catch {
    // Best-effort: without a pin the transport is refused (fail closed).
  }
}

/** Trusted expected `origin` URL from the caller's env, if present. */
function piParentGitExpectedOrigin(env: Record<string, string | undefined>): string | undefined {
  const raw = env[PI_PARENT_GIT_EXPECTED_ORIGIN_ENV];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

const PI_PARENT_GIT_TRANSPORT_SUBCOMMANDS = new Set(["push", "fetch", "ls-remote"]);

/** Subcommand of an invocation, skipping `-c k=v` pairs and flags. */
function piParentGitSubcommand(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "-c") {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return null;
}

/** Whether this invocation transports via the `origin` nickname. */
function piParentGitUsesOriginNickname(args: readonly string[]): boolean {
  const subcommand = piParentGitSubcommand(args);
  if (!subcommand || !PI_PARENT_GIT_TRANSPORT_SUBCOMMANDS.has(subcommand)) return false;
  return args.some((arg) => arg === "origin");
}

/**
 * Rewrite transport via the `origin` nickname to the pinned explicit URL.
 * An explicit URL bypasses `remote.*.url`/`pushurl` (and `branch.*.remote`)
 * entirely, so repository config can no longer redirect the destination.
 * Only exact `origin` positionals are replaced; `origin/<branch>` tracking
 * refs and refspecs containing `origin` are left untouched.
 */
function piParentGitResolveTransportArgs(args: readonly string[], expectedOrigin: string): string[] {
  return args.map((arg) => (arg === "origin" ? expectedOrigin : arg));
}

/**
 * `-c` pin for `remote.origin.url`/`pushurl`: defense in depth for any
 * remaining nickname use (diagnostics, future callers). Command-line `-c`
 * wins over the agent-writable `.git/config`, so the pinned URL restores
 * the true remote even when the file was rewritten.
 */
function piParentGitRemotePinArgs(expectedOrigin: string): string[] {
  return ["-c", `remote.origin.url=${expectedOrigin}`, "-c", `remote.origin.pushurl=${expectedOrigin}`];
}

/**
 * Static `-c` baseline for every parent git call over an agent-writable
 * checkout: `gitConfigArgs()` (hooks, symlinks, LFS, file protocol,
 * credential proxy) plus every other single-valued key that makes git
 * execute a program. Command-line `-c` has the highest precedence, so
 * repository-level values for these keys lose.
 */
export function piParentGitConfigArgs(): string[] {
  return [
    ...gitConfigArgs(),
    "-c",
    "core.fsmonitor=",
    "-c",
    "core.sshCommand=false",
    "-c",
    "core.gitProxy=false",
    "-c",
    "http.proxy=",
    // Fail-closed alias guards for every subcommand the parent invokes
    // over an agent-writable checkout. Command-line `-c` wins over
    // repository config, and an empty alias falls back to the builtin, so
    // a planted `alias.status = !...` (likewise `diff`, `add`, `push`,
    // `fetch`, `rev-parse`, `ls-files`, `config`, ...) never shadows the
    // builtin even when per-repo discovery cannot run. Any other alias
    // name the parent never invokes is neutralized via discovery below.
    "-c",
    "alias.config=",
    "-c",
    "alias.status=",
    "-c",
    "alias.diff=",
    "-c",
    "alias.ls-files=",
    "-c",
    "alias.add=",
    "-c",
    "alias.reset=",
    "-c",
    "alias.commit=",
    "-c",
    "alias.push=",
    "-c",
    "alias.fetch=",
    "-c",
    "alias.rev-parse=",
    "-c",
    "alias.show=",
    "-c",
    "alias.ls-remote=",
    "-c",
    "alias.merge-base=",
    "-c",
    "alias.merge=",
    "-c",
    "alias.log=",
    "-c",
    "core.sshCommand=false",
    "-c",
    "core.gitProxy=false",
    "-c",
    "core.pager=cat",
    "-c",
    "core.editor=true",
    "-c",
    "sequence.editor=true",
    "-c",
    "core.askpass=false",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "tag.gpgsign=false",
    "-c",
    "tag.forceSignAnnotated=false",
    "-c",
    "push.gpgsign=false",
    "-c",
    "gpg.program=false",
    "-c",
    "diff.external=",
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "submodule.recurse=false",
    "-c",
    "push.recurseSubmodules=no",
    "-c",
    "fetch.recurseSubmodules=no",
  ];
}

type PiParentGitDiscovered =
  { kind: "override"; key: string; value: string } | { kind: "urlRewrite"; subsection: string };

/**
 * Map one lowercased repository config key to its neutralization. Returns
 * `null` for keys that never make git execute a program (cosmetic,
 * ignore/exclude, transport selection, values rather than programs).
 * `url-rewrite` keys cannot be cancelled with `-c` (match-based,
 * append-only, ties lose); they get identity shadows plus section removal.
 */
function piParentGitNeutralizeKey(lowerKey: string): PiParentGitDiscovered | null {
  let match = /^filter\.(.+)\.(clean|smudge)$/.exec(lowerKey);
  // `cat` is a content-preserving passthrough: the blob git writes is
  // byte-identical to the worktree file, matching a run without the filter.
  if (match) return { kind: "override", key: match[0], value: "cat" };
  match = /^filter\.(.+)\.required$/.exec(lowerKey);
  if (match) return { kind: "override", key: match[0], value: "false" };
  match = /^filter\.(.+)\.process$/.exec(lowerKey);
  // Empty disables the long-running process protocol, falling back to the
  // (neutralized) clean/smudge pair above.
  if (match) return { kind: "override", key: match[0], value: "" };
  match = /^diff\.(.+)\.textconv$/.exec(lowerKey);
  // `cat` keeps the diff content intact; an empty textconv breaks `git diff`.
  if (match) return { kind: "override", key: match[0], value: "cat" };
  match = /^diff\.(.+)\.command$/.exec(lowerKey);
  // Empty fails a full diff closed (no execution); `--no-ext-diff` callers
  // never reach the driver at all.
  if (match) return { kind: "override", key: match[0], value: "" };
  match = /^merge\.(.+)\.driver$/.exec(lowerKey);
  // Empty fails a merge closed instead of running the configured program.
  if (match) return { kind: "override", key: match[0], value: "" };
  match = /^pager\.(.+)$/.exec(lowerKey);
  if (match) return { kind: "override", key: match[0], value: "cat" };
  match = /^credential(\..+)?\.helper$/.exec(lowerKey);
  // Empty clears previously accumulated helpers (global and URL-scoped),
  // so only the baseline proxy helper remains.
  if (match) return { kind: "override", key: match[0], value: "" };
  // Any alias shadows the builtin of the same name and executes as the
  // parent (`alias.status = !touch marker`). An empty `-c` override wins
  // over repository config and falls back to the builtin, so the
  // legitimate subcommand still runs while the planted program never does.
  // Discovery enumerates every planted name; the static baseline above
  // already guards the subcommands the parent invokes when discovery
  // itself cannot run.
  match = /^alias\.(.+)$/.exec(lowerKey);
  if (match) return { kind: "override", key: match[0], value: "" };
  // A planted proxy receives the forge `Authorization` header on the
  // release push/fetch path. The bare key is also in the static baseline;
  // scoped `http.<url>.proxy` entries need per-repo discovery like the
  // filter/diff drivers above. Empty disables the proxy.
  match = /^http\.proxy$/.exec(lowerKey);
  if (match) return { kind: "override", key: match[0], value: "" };
  match = /^http\.(.+)\.proxy$/.exec(lowerKey);
  if (match) return { kind: "override", key: match[0], value: "" };
  match = /^url\.(.+)\.(insteadof|pushinsteadof)$/.exec(lowerKey);
  // The subsection carries the rewrite base; the -c override below cannot
  // cancel an exact-length hostile prefix (ties lose to the file), so the
  // section itself is removed from the repository config as well.
  if (match) return { kind: "urlRewrite", subsection: match[1] ?? "" };
  return null;
}

async function piParentGitReadConfig(workdir: string, args: string[]): Promise<Array<{ key: string; value: string }>> {
  // Unspawnable (missing directory, no git) or unreadable config: no
  // overrides, the caller still applies the static baseline (fail closed).
  // The discovery read itself runs subcommand `config`, so it carries an
  // inline `alias.config=` guard: a planted `alias.config = !...` must not
  // shadow the listing that enumerates it.
  try {
    const proc = Bun.spawn(["git", "--no-pager", "-c", "alias.config=", "config", "-z", ...args], {
      cwd: workdir,
      stdout: "pipe",
      stderr: "pipe",
      env: piParentGitReadOnlyEnv(),
    });
    // Drain stderr alongside stdout so a chatty config error cannot block on a full pipe.
    const [stdout, , exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) return [];
    return piParentGitParseConfigEntries(stdout);
  } catch {
    return [];
  }
}

/** Split null-separated `key\nvalue` config output into entries. */
function piParentGitParseConfigEntries(stdout: string): Array<{ key: string; value: string }> {
  const entries: Array<{ key: string; value: string }> = [];
  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    const cut = entry.indexOf("\n");
    if (cut < 0) {
      if (entry.trim()) entries.push({ key: entry.trim(), value: "" });
      continue;
    }
    const key = entry.slice(0, cut).trim();
    if (!key) continue;
    entries.push({ key, value: entry.slice(cut + 1) });
  }
  return entries;
}

/**
 * Full-length identity shadows for the pinned expected origin URL. A
 * repository `url.*.insteadOf`/`pushInsteadOf` cannot be cancelled with
 * `-c`, but longest-match wins, so mapping the expected URL onto itself
 * beats a shorter hostile prefix and restores the true remote. (An
 * exact-length hostile prefix still ties; those sections are removed below.)
 * Shadows are never derived from repository-configured `remote.*.url`
 * values: shadowing a hijacked remote URL would preserve the hijack.
 */
function piParentGitUrlShadows(expectedOrigin: string | undefined): string[] {
  if (!expectedOrigin) return [];
  const url = expectedOrigin.trim();
  if (!url) return [];
  return ["-c", `url.${url}.insteadOf=${url}`, "-c", `url.${url}.pushInsteadOf=${url}`];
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
async function piParentGitRemoveUrlSections(workdir: string, subsections: readonly string[]): Promise<void> {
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
          env: piParentGitReadOnlyEnv(),
        }
      );
      await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    } catch {
      // Best-effort: the -c shadows still cover shorter hostile prefixes.
    }
  }
}

/**
 * Per-repo `-c` overrides for one agent-writable checkout. Reads the
 * effective repository config (safe: `git config --list` never executes
 * anything) and neutralizes every open-ended execution key it finds.
 * Best-effort: an unreadable config yields no overrides and the caller
 * still applies the static baseline, so commands fail closed instead of
 * running hostile programs.
 */
interface PiParentGitRepoPlan {
  /** `-c` overrides, with resets ordered before the baseline proxy helper. */
  args: string[];
  /** `url.*` rewrite subsections to delete from the checkout's own config. */
  urlSubsections: string[];
}

async function piParentGitRepoPlan(workdir: string, expectedOrigin?: string): Promise<PiParentGitRepoPlan> {
  const entries = await piParentGitReadConfig(workdir, ["--list"]);
  const args: string[] = [];
  const seen = new Set<string>();
  const urlSubsections: string[] = [];
  for (const entry of entries) {
    const neutral = piParentGitNeutralizeKey(entry.key.toLowerCase());
    if (!neutral) continue;
    if (neutral.kind === "urlRewrite") {
      urlSubsections.push(neutral.subsection);
      continue;
    }
    if (seen.has(neutral.key)) continue;
    seen.add(neutral.key);
    // The key that matched may differ in case from the configured key;
    // re-emit the configured spelling so the override targets it exactly.
    args.push("-c", `${entry.key}=${neutral.value}`);
  }
  // Pin the expected origin (parent-owned, never agent-writable) and shadow
  // it against hostile `url.*.insteadOf` prefixes. Discovered resets must
  // precede the baseline: the baseline ends with a global helper clear plus
  // the proxy helper, which must stay last.
  if (expectedOrigin) args.push(...piParentGitRemotePinArgs(expectedOrigin));
  if (urlSubsections.length > 0 || expectedOrigin) args.push(...piParentGitUrlShadows(expectedOrigin));
  return { args, urlSubsections };
}

/**
 * Per-repo `-c` overrides for one agent-writable checkout. Reads the
 * effective repository config (safe: `git config --list` never executes
 * anything) and neutralizes every open-ended execution key it finds.
 * Best-effort: an unreadable config yields no overrides and the caller
 * still applies the static baseline, so commands fail closed instead of
 * running hostile programs.
 */
export async function piParentGitRepoArgs(workdir: string, expectedOrigin?: string): Promise<string[]> {
  return (await piParentGitRepoPlan(workdir, expectedOrigin)).args;
}

/**
 * Inline `-c` guard for the subcommand actually being invoked. Discovery
 * already neutralizes every planted `alias.*`, and the static baseline
 * guards the subcommands the parent is known to run; this covers any
 * other subcommand a generic `runPiParentGit` caller passes when discovery
 * cannot run (fail closed). Skips `-c key=value` pairs and flags to find
 * the real subcommand (`commit` in `["-c", "user.name=x", "commit", ...]`).
 */
function piParentGitSubcommandGuard(args: readonly string[]): string[] {
  let subcommand: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "-c") {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    subcommand = arg;
    break;
  }
  if (!subcommand) return [];
  return ["-c", `alias.${subcommand}=`];
}

/**
 * Run one parent git command over an agent-writable checkout with
 * repository-configured execution disabled and non-interactive program
 * selection. The caller's env keeps the credential the release path needs;
 * discovery failures degrade to the static baseline (fail closed).
 *
 * Transport via the `origin` nickname is rewritten to the pinned expected
 * URL from the caller's env and refused when no pin is present: a
 * repository-configured `remote.origin.url` rewrite must never redirect
 * the release push/fetch to an attacker repo with the parent's credential.
 */
export async function runPiParentGit(
  args: string[],
  opts: {
    cwd: string;
    env: Record<string, string | undefined>;
    signal?: AbortSignal;
    credentials?: PiParentGitCredentials;
  }
): Promise<string> {
  const expectedOrigin = piParentGitExpectedOrigin(opts.env);
  const usesOrigin = piParentGitUsesOriginNickname(args);
  if (usesOrigin && !expectedOrigin) {
    throw new Error(
      "pi parent git: refusing transport via `origin` without a pinned expected remote (possible remote.url hijack)"
    );
  }
  const subcommand = piParentGitSubcommand(args);
  if (opts.credentials && subcommand && PI_PARENT_GIT_TRANSPORT_SUBCOMMANDS.has(subcommand)) {
    // Renew (or share a valid fresh credential) before any GitHub Git
    // transport, before the local config discovery or spawn below.
    await opts.credentials.ensureFresh(opts.signal, opts.env);
  }
  const effectiveArgs = usesOrigin && expectedOrigin ? piParentGitResolveTransportArgs(args, expectedOrigin) : args;
  const plan = await piParentGitRepoPlan(opts.cwd, expectedOrigin);
  // Delete checkout-owned rewrite sections first: ties lose to the file, so
  // only removal restores the true remote for an exact-length prefix.
  if (plan.urlSubsections.length > 0) await piParentGitRemoveUrlSections(opts.cwd, plan.urlSubsections);
  const repoArgs = plan.args;
  // Test-only escape hatch for real-git fixtures over `file://`:
  // production never sets it, so the `protocol.file.allow=never` hardening
  // stays in force outside tests. The trailing `-c` wins over the earlier
  // `never`.
  const fileProtocol = process.env.JUMI_TEST_ALLOW_FILE_PROTOCOL === "1" ? ["-c", "protocol.file.allow=always"] : [];
  const full = [
    ...repoArgs,
    ...piParentGitConfigArgs(),
    ...piParentGitSubcommandGuard(effectiveArgs),
    ...fileProtocol,
    ...effectiveArgs,
  ];
  const env = piParentGitReleaseEnv(opts.env);
  if (opts.signal) return runGit(full, { cwd: opts.cwd, env, signal: opts.signal });
  return runGit(full, { cwd: opts.cwd, env });
}
