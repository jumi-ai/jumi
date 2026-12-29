/**
 * Hardened parent git over agent-writable Pi checkouts (jumi#1143).
 *
 * The Pi worker session can write the checkout's git config and hooks
 * (`.git/config`, `.git/hooks`) and any worktree file (including
 * `.gitattributes`). The parent then runs git over that same checkout
 * outside the worker sandbox (setup cleanup, diff collection, provenance
 * snapshots, commit, push), so every such invocation must run with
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
 * - Per-repo discovery (`git config --list --name-only -z`, which only
 *   reads and never executes anything) finds each distinct open-ended driver
 *   name the baseline cannot enumerate (`filter.<driver>.*`,
 *   `diff.<driver>.*`, `merge.<driver>.*`, `pager.<cmd>`, scoped credential
 *   helpers, aliases) and neutralizes it, preserving subsection case and
 *   keeping the key distinct from its reset value (keys containing `=` go
 *   through `GIT_CONFIG_KEY_*`/`GIT_CONFIG_VALUE_*`, never a joined `-c`
 *   argument), with values probed to be execution-free and
 *   content-preserving (`cat` passthrough for clean/smudge/textconv, empty
 *   for process and external/merge drivers, `false` for `required`). An empty
 *   `credential.helper` clear wipes previously accumulated helpers (scoped
 *   and global), so the baseline proxy helper is the only one consulted.
 *   Discovery failure (command error, or a key that cannot be represented
 *   losslessly, such as undecodable bytes) skips the requested Git operation
 *   instead of running it with only the baseline.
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
import {
  piParentGitPlanEnv,
  piParentGitReadOnlyEnv,
  piParentGitRemoveUrlSections,
  piParentGitRepoPlan,
} from "./pi_parent_git_plan.ts";
import { gitConfigArgs, runGit } from "./workspace.ts";

export {
  piParentGitPlanEnv,
  piParentGitReadOnlyEnv,
  piParentGitRepoArgs,
  piParentGitRepoPlan,
} from "./pi_parent_git_plan.ts";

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

/**
 * Inline `-c` guard for the subcommand actually being invoked. Discovery
 * already neutralizes every planted `alias.*`, and the static baseline
 * guards the subcommands the parent is known to run; this covers any
 * other subcommand a generic `runPiParentGit` caller passes. Skips
 * `-c key=value` pairs and flags to find the real subcommand (`commit` in
 * `["-c", "user.name=x", "commit", ...]`).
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
 * config discovery failure or an unrepresentable key skips the requested
 * Git operation instead of running it with only the baseline, and the next
 * ordinary call discovers again.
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
  const plan = await piParentGitRepoPlan(opts.cwd, expectedOrigin, opts.env);
  // Delete checkout-owned rewrite sections first: ties lose to the file, so
  // only removal restores the true remote for an exact-length prefix.
  if (plan.urlSubsections.length > 0) await piParentGitRemoveUrlSections(opts.cwd, plan.urlSubsections, opts.env);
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
  const env = piParentGitPlanEnv(piParentGitReleaseEnv(opts.env), plan);
  if (opts.signal) return runGit(full, { cwd: opts.cwd, env, signal: opts.signal });
  return runGit(full, { cwd: opts.cwd, env });
}
