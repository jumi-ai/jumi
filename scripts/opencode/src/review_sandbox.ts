import { accessSync, constants, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EngineRunOptions } from "./engine.ts";
import { EngineFailedError } from "./engine.ts";
import { childScratchDir } from "./engine_scratch.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Landlock sandbox for review spawns (jumi#531, part 2 jumi#550).
 *
 * Part-1 wrapped the whole agent (single domain). Part-2 keeps the agent
 * process outside the sandbox: the agent needs its HOME login and the
 * per-spawn MCP bearer token, which live in files the model must never read.
 * Every shell or command the model executes runs in its own Landlock domain
 * that cannot see the agent's secrets.
 *
 * Shape:
 * - Harness temp root (prompt file, MCP configs, XDG dirs, session DB) lives
 *   outside the checkout (`os.tmpdir()/jumi-review-*`), created per spawn by
 *   `makeReviewHarnessTempRoot`. It is never in the shell allow-list.
 * - Generic shell rules (`reviewShellSandboxRules`) grant RW on the checkout
 *   and the scratch dir only, RO on toolchains/system paths *without* `/tmp`
 *   (so the outside temp under the shared tmpdir stays unreachable), and no
 *   HOME. Worker, verify, and setup shells keep this RW-checkout shape.
 * - Pi reviewer shells (`piReviewShellSandboxRules`) keep the checkout and
 *   any external git dirs read-only and the job-owned scratch dir
 *   read-write (jumi#1270): Landlock unions overlapping rules, so scratch
 *   nested inside the checkout stays writable while every other project or
 *   Git administrative path stays read-only. Reads and Git inspection still
 *   work; creates, overwrites, and removals do not.
 * - Shells get their own HOME/XDG dirs under scratch
 *   (`sandboxedShellHome`), so tools needing a writable HOME still work.
 * - The wrapper is reused (`review_sandbox.py`); only the policy differs.
 * - Provider keys are scrubbed from shell env via the `env -u` prefix in
 *   `reviewShellWrapperPrefix`, so a shell that prints its env learns nothing.
 * - Per-runner wiring is Jumi-owned (never from the checkout): OpenCode via a
 *   Jumi-owned V2 plugin (`Plugin.define` with `ctx.tool.hook("execute.before")`
 *   for the shell tool plus `ctx.shell.hook("create.before")`), Claude via a
 *   Jumi-owned `PreToolUse` hook (`updatedInput` rewrite), Codex/Agy via
 *   their `PreToolUse` equivalents. A runner that cannot be wrapped refuses
 *   instead of running unsandboxed.
 *
 * Filesystem allow-lists live here; environment scrubbing stays in the
 * per-runner builders, and this module audits the built agent env before
 * spawn so a token that slipped through fails the spawn closed.
 */

export const REVIEW_SANDBOX_MIN_ABI = 6;
/**
 * Name `writeClaudeReviewShellPlugin` stamps on the Claude review plugin.
 * The binary reports it as `<name>@inline` in `plugin_id` on
 * `hook_no_verdict` stream events, which is how the parent tells a failed
 * sandbox hook from a failed tracing hook.
 */
export const CLAUDE_REVIEW_SHELL_PLUGIN_NAME = "jumi-review-shell-sandbox";
export const REVIEW_SANDBOX_WRAPPER_ENV = "JUMI_REVIEW_SANDBOX_WRAPPER";
export const ALLOW_UNSANDBOXED_REVIEWS_ENV = "JUMI_ALLOW_UNSANDBOXED_REVIEWS";

const WRAPPER_FILE = "review_sandbox.py";

/** System paths a review agent may read (and traverse) but never write. */
const REVIEW_SANDBOX_READ_ONLY_SYSTEM: readonly string[] = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/opt",
  "/etc",
  "/proc",
  "/sys",
  "/tmp",
  "/app",
];

/**
 * System paths a sandboxed *shell* may read. Same as the agent set without
 * `/tmp`: the harness temp root lives under the shared tmpdir
 * (`os.tmpdir()/jumi-review-*`, outside the checkout), and Landlock unions
 * rights from every matching rule — keeping `/tmp` readable would keep the
 * outside temp and its MCP bearer-token configs readable too. Shells get
 * `TMPDIR` pointing at scratch, so tools that need temp space still work.
 */
const REVIEW_SHELL_READ_ONLY_SYSTEM: readonly string[] = REVIEW_SANDBOX_READ_ONLY_SYSTEM.filter(
  (path) => path !== "/tmp"
);

/** Provider keys a review agent holds but its shells must never see. */
const REVIEW_SHELL_SCRUB_KEYS: readonly string[] = [
  "OPENCODE_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "XAI_API_KEY",
];

/** Sandboxed HOME for model-run shells, under scratch so tools can still write. */
function sandboxedShellHome(scratchDir: string): string {
  return join(scratchDir, "sandbox-home");
}

/** XDG/HOME/TMPDIR overrides for a sandboxed shell. All paths stay in scratch. */
export function sandboxedShellEnv(scratchDir: string): Record<string, string> {
  const home = sandboxedShellHome(scratchDir);
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    TMPDIR: scratchDir,
  };
}

/** Per-spawn harness temp root outside the checkout (holds MCP token configs). */
export async function makeReviewHarnessTempRoot(): Promise<string> {
  const { mkdtemp } = await import("node:fs/promises");
  // Fixed `/tmp` parent, never `os.tmpdir()`: the implement/review harness
  // points `TMPDIR` at `<checkout>/.jumi-tmp/scratch`, and `os.tmpdir()`
  // follows `TMPDIR` — using it would put the token configs back inside the
  // checkout the shells can read. `/tmp` is outside every checkout, and the
  // shell policy omits `/tmp` so the outside temp stays unreachable.
  return mkdtemp("/tmp/jumi-review-");
}

/** Device paths that also need /dev/null-style writes (tools open O_RDWR). Never grants creation. */
const REVIEW_SANDBOX_DEVICE_PATHS: readonly string[] = ["/dev"];

export interface ReviewSandboxRules {
  readWrite: string[];
  readOnly: string[];
  devices: string[];
}

export interface ReviewSandboxRuleInput {
  workdir: string;
  scratchDir?: string;
  homeDir?: string;
  gitDirs?: string[];
}

function dedupeAbsolute(paths: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of paths) {
    if (!path) continue;
    const absolute = isAbsolute(path) ? path : resolve(path);
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    out.push(absolute);
  }
  return out;
}

/**
 * Best-effort locations of the git dir behind `workdir`. Linked worktrees
 * keep objects outside the checkout (`.git` file with `gitdir: ...`), and a
 * sandboxed `git` needs both the worktree dir (HEAD, index, refs/worktree
 * state) and the common dir (objects) in the allow-list. Returns [] when
 * `.git` is a directory inside the checkout (already covered) or unreadable
 * (the spawn then fails loudly on first git use, never silently unsandboxed).
 */
export function resolveWorktreeGitDirsSync(workdir: string): string[] {
  let dotGit: string;
  try {
    dotGit = join(workdir, ".git");
    const text = readFileSync(dotGit, "utf8");
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
    if (!match?.[1]) return [];
    const gitdir = resolve(workdir, match[1]);
    try {
      const commondir = readFileSync(join(gitdir, "commondir"), "utf8").trim();
      if (commondir) return [gitdir, resolve(gitdir, commondir)];
    } catch {
      // No commondir: the gitdir itself holds the objects.
    }
    return [gitdir];
  } catch {
    return [];
  }
}

export function reviewSandboxRules(input: ReviewSandboxRuleInput): ReviewSandboxRules {
  const scratchDir = input.scratchDir ?? childScratchDir(input.workdir);
  return {
    readWrite: dedupeAbsolute([input.workdir, scratchDir, input.homeDir, ...(input.gitDirs ?? [])]),
    readOnly: [...REVIEW_SANDBOX_READ_ONLY_SYSTEM],
    devices: [...REVIEW_SANDBOX_DEVICE_PATHS],
  };
}

export interface ReviewShellSandboxRuleInput {
  workdir: string;
  scratchDir?: string;
  gitDirs?: string[];
}

/**
 * Filesystem policy for one model-run shell. RW on the checkout and scratch
 * only; RO on toolchains/system paths without `/tmp`; no harness temp root,
 * no agent HOME, no MCP config. The harness temp root lives outside the
 * checkout (see `makeReviewHarnessTempRoot`), so omitting it here denies it.
 *
 * Worker, verify, and setup shells keep this shape: they must write the
 * checkout (repo tests, build state). Pi reviewer shells must not (jumi#1270)
 * and use `piReviewShellSandboxRules` instead.
 */
export function reviewShellSandboxRules(input: ReviewShellSandboxRuleInput): ReviewSandboxRules {
  const scratchDir = input.scratchDir ?? childScratchDir(input.workdir);
  return {
    readWrite: dedupeAbsolute([input.workdir, scratchDir, ...(input.gitDirs ?? [])]),
    readOnly: [...REVIEW_SHELL_READ_ONLY_SYSTEM],
    devices: [...REVIEW_SANDBOX_DEVICE_PATHS],
  };
}

/**
 * Filesystem policy for one Pi reviewer shell (jumi#1270). The checkout and
 * any external git dirs are read-only; only the job-owned scratch dir is
 * read-write. Landlock unions overlapping allow-list entries, so the scratch
 * dir nested inside the checkout (`<workdir>/.jumi-tmp/scratch`) stays
 * writable while every other project or Git administrative path denies
 * create, overwrite, and removal. Reads and ordinary Git inspection
 * (`rev-parse`, `status`, `diff`, `log`, `ls-files`, `show`) still work
 * because they need only read access. RO on toolchains/system paths without
 * `/tmp`; no harness temp root, no agent HOME, no MCP config.
 */
export function piReviewShellSandboxRules(input: ReviewShellSandboxRuleInput): ReviewSandboxRules {
  const scratchDir = input.scratchDir ?? childScratchDir(input.workdir);
  return {
    readWrite: dedupeAbsolute([scratchDir]),
    readOnly: dedupeAbsolute([input.workdir, ...(input.gitDirs ?? [])]).concat([...REVIEW_SHELL_READ_ONLY_SYSTEM]),
    devices: [...REVIEW_SANDBOX_DEVICE_PATHS],
  };
}

/** Single-quote `arg` for `sh -c`. */
function shellEscape(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface ShellWrapperPrefixInput {
  wrapperPath?: string;
  sandboxHome?: string;
  scratchDir?: string;
  /**
   * Preserve `sh -e` (errexit) on the inner shell. Review setup runs its
   * script as `sh -e -c`, so the sandboxed inner shell must keep `-e`;
   * model shells keep the default `sh -c` shape.
   */
  errexit?: boolean;
}

/**
 * Shell prefix that scrubs provider keys, points HOME/XDG/TMPDIR at scratch,
 * and execs the Landlock wrapper. Prepend to `sh -c <escaped original>`.
 * The `env -u` list removes the agent's provider keys from the shell env so a
 * `printenv` in pull code learns nothing; HOME override hides the agent's
 * login configs.
 */
function reviewShellWrapperPrefix(
  rules: ReviewSandboxRules,
  input: ShellWrapperPrefixInput = {},
  env: Record<string, string | undefined> = process.env
): string {
  const wrapper = input.wrapperPath ?? reviewSandboxWrapperPath(env);
  const parts: string[] = ["env"];
  for (const key of REVIEW_SHELL_SCRUB_KEYS) parts.push("-u", key);
  if (input.sandboxHome && input.scratchDir) {
    const shellEnv = sandboxedShellEnv(input.scratchDir);
    // HOME is derived from scratchDir; sandboxHome param pins the exact dir
    // the parent created (same value by construction).
    void input.sandboxHome;
    for (const [key, value] of Object.entries(shellEnv)) parts.push(`${key}=${value}`);
  } else if (input.scratchDir) {
    const shellEnv = sandboxedShellEnv(input.scratchDir);
    for (const [key, value] of Object.entries(shellEnv)) parts.push(`${key}=${value}`);
  }
  parts.push(wrapper);
  const flagParts: string[] = [];
  pushFlag(flagParts, "--ro", rules.readOnly);
  pushFlag(flagParts, "--dev", rules.devices);
  pushFlag(flagParts, "--rw", rules.readWrite);
  return [...parts, ...flagParts, "--"].map((part) => (part.includes(" ") ? shellEscape(part) : part)).join(" ");
}

/**
 * Wrap one shell command string so it runs inside the shell Landlock domain
 * with a scrubbed env. `original` is the model's `Bash` command text. The
 * inner shell defaults to `sh -c`; pass `errexit: true` to preserve `sh -e`
 * semantics for callers (such as review setup) that run `sh -e -c`.
 */
export function wrapShellCommand(
  original: string,
  rules: ReviewSandboxRules,
  input: ShellWrapperPrefixInput = {},
  env: Record<string, string | undefined> = process.env
): string {
  const innerShell = input.errexit ? "sh -e -c" : "sh -c";
  return `${reviewShellWrapperPrefix(rules, input, env)} ${innerShell} ${shellEscape(original)}`;
}

/** Absolute path of the wrapper script; overridable for tests. Never a value, only a path. */
export function reviewSandboxWrapperPath(env: Record<string, string | undefined> = process.env): string {
  const override = env[REVIEW_SANDBOX_WRAPPER_ENV]?.trim();
  if (override) return override;
  return join(dirname(fileURLToPath(import.meta.url)), WRAPPER_FILE);
}

/** Deployer escape hatch for rollout. Off unless exactly `"1"`; when on, every bypass is logged loudly. */
export function allowUnsandboxedReviews(env: Record<string, string | undefined> = process.env): boolean {
  return env[ALLOW_UNSANDBOXED_REVIEWS_ENV] === "1";
}

function pushFlag(argv: string[], flag: string, paths: readonly string[]): void {
  for (const path of paths) argv.push(flag, path);
}

/**
 * Full wrapper argv for an agent spawn. The `--` separator is always the
 * last wrapper flag so a fake wrapper in tests can passthrough-exec whatever
 * follows it, and a reader can see where policy ends and the agent begins.
 *
 * The agent binary itself is resolved to an absolute path in the parent
 * (pre-sandbox): an in-sandbox `execvp` PATH search would silently skip a
 * denied entry and run whatever same-named binary comes next on PATH, so the parent
 * pins exactly which file the wrapper execs. Unresolvable names stay bare
 * and fail loudly in the wrapper instead.
 */
export function reviewSandboxArgv(
  rules: ReviewSandboxRules,
  agentArgv: readonly string[],
  wrapperPath?: string
): string[] {
  const argv = [wrapperPath ?? reviewSandboxWrapperPath()];
  pushFlag(argv, "--ro", rules.readOnly);
  pushFlag(argv, "--dev", rules.devices);
  pushFlag(argv, "--rw", rules.readWrite);
  argv.push("--", ...resolveAgentBin(agentArgv));
  return argv;
}

/** Absolute agent binary when it is a bare name on the parent PATH. */
export function resolveAgentBin(
  agentArgv: readonly string[],
  env: Record<string, string | undefined> = process.env
): string[] {
  const [bin, ...rest] = agentArgv;
  if (!bin || bin.includes("/")) return [...agentArgv];
  const found = findOnPath(bin, env.PATH);
  if (!found) return [...agentArgv];
  return [found, ...rest];
}

/**
 * First executable `name` on `pathList`, checked live (unlike `Bun.which`,
 * which does not see PATH entries added after process start, exactly what
 * the test fakes — and a deployer wrapper dir — rely on).
 */
export function findOnPath(name: string, pathList: string | undefined): string | undefined {
  if (!name || name.includes("/") || !pathList) return undefined;
  for (const dir of pathList.split(":")) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return undefined;
}

export interface ReviewSandboxProbe {
  available: boolean;
  abi?: number;
  reason?: string;
}

let probeOverride: ReviewSandboxProbe | undefined;

/** Test seam: force the probe to report `probe` (or clear with undefined). */
export function setReviewSandboxProbeForTests(probe: ReviewSandboxProbe | undefined): void {
  probeOverride = probe;
}

function probeWrapper(wrapperPath: string): ReviewSandboxProbe {
  try {
    accessSync(wrapperPath, constants.X_OK);
  } catch {
    return { available: false, reason: `sandbox wrapper is not executable: ${wrapperPath}` };
  }
  let proc: { exitCode: number | null; stdout: unknown; stderr: unknown };
  try {
    proc = Bun.spawnSync([wrapperPath, "--check"], { stdout: "pipe", stderr: "pipe" });
  } catch (err) {
    return {
      available: false,
      reason: `sandbox wrapper would not start: ${errorMessage(err)}`,
    };
  }
  const out = String(proc.stdout ?? "");
  const abi = /landlock-abi=(\d+)/.exec(out)?.[1];
  if (proc.exitCode === 0 && abi !== undefined && Number.parseInt(abi, 10) >= REVIEW_SANDBOX_MIN_ABI) {
    return { available: true, abi: Number.parseInt(abi, 10) };
  }
  const detail =
    String(proc.stderr ?? out)
      .trim()
      .split("\n")
      .pop() || `exit ${proc.exitCode}`;
  return { available: false, reason: `Landlock unavailable or below ABI ${REVIEW_SANDBOX_MIN_ABI}: ${detail}` };
}

export function checkReviewSandbox(env: Record<string, string | undefined> = process.env): ReviewSandboxProbe {
  if (probeOverride) return probeOverride;
  // Probed on every review spawn: a cached "available" must never survive a
  // rotated wrapper, and one spawnSync is noise next to a model run.
  return probeWrapper(reviewSandboxWrapperPath(env));
}

/**
 * Harness env namespace and credential shapes that must never reach a review
 * model. Provider keys the child legitimately needs (`OPENCODE_API_KEY`,
 * `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
 * `XAI_API_KEY`) and the six Phoenix tracing labels (`JUMI_TRACE_KIND`,
 * `JUMI_OWNER`, `JUMI_REPO`, `JUMI_SHA`, `JUMI_JOB_ID`, `JUMI_AGENT_INSTANCE`,
 * owner/repo/sha/job labels the model already knows) are allowlisted by exact
 * name; everything matching a forbidden shape is a violation even when a
 * builder let it pass.
 */
const REVIEW_ENV_FORBIDDEN_PREFIXES = ["JUMI_", "GITEA_", "GITHUB_APP_", "GITHUB_WEBHOOK_", "GIT_"] as const;
const REVIEW_ENV_FORBIDDEN_EXACT = new Set([
  "GIT_AUTH_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITEA_BOT_TOKEN",
  "GITEA_WEBHOOK_SECRET",
  "GITHUB_WEBHOOK_SECRET",
  "BOARD_PEER_TOKEN",
  "BOARD_MCP_TOKEN",
  "BOARD_MCP_KICK_TOKEN",
  "GIT_PASSWORD",
  "JUMI_SECRETS_FILE",
]);
const REVIEW_ENV_ALLOWED_EXACT = new Set([
  "OPENCODE_API_KEY",
  "OPENCODE_MODEL",
  "OPENCODE_VARIANT",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_DB",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "XAI_API_KEY",
  "GIT_CONFIG_COUNT",
  // Non-secret forge hostname driving the host-scoped webfetch deny
  // (`child_git_proxy.ts`, `forge_webfetch.ts`); the write-capable token
  // itself never reaches the child (stripped parent-side) and stays
  // forbidden below.
  "GIT_AUTH_HOST",
]);
const REVIEW_ENV_ALLOWED_PREFIXES = ["GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"] as const;
/**
 * Phoenix tracing labels a review Claude child carries (`claudeTracingEnv`).
 * They ride the child env so spans land under the same job/owner/repo as an
 * OpenCode run; they are owner/repo/sha/job labels the model already knows,
 * never credentials, so they are exempt from the `JUMI_` prefix ban.
 */
const REVIEW_ENV_ALLOWED_TRACING_EXACT = new Set([
  "JUMI_TRACE_KIND",
  "JUMI_OWNER",
  "JUMI_REPO",
  "JUMI_SHA",
  "JUMI_JOB_ID",
  "JUMI_AGENT_INSTANCE",
]);
const REVIEW_ENV_TOKEN_HINT = /(MCP.*(TOKEN|KEY|SECRET)|(TOKEN|KEY|SECRET).*MCP)/i;

/** Names (never values) in `env` that must fail a review spawn closed. Empty means clean. */
export function findReviewEnvViolations(env: Record<string, string>): string[] {
  const violations: string[] = [];
  for (const key of Object.keys(env)) {
    if (REVIEW_ENV_ALLOWED_EXACT.has(key)) continue;
    if (REVIEW_ENV_ALLOWED_TRACING_EXACT.has(key)) continue;
    if (REVIEW_ENV_ALLOWED_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    if (REVIEW_ENV_FORBIDDEN_EXACT.has(key) || REVIEW_ENV_FORBIDDEN_PREFIXES.some((p) => key.startsWith(p))) {
      violations.push(key);
      continue;
    }
    if (REVIEW_ENV_TOKEN_HINT.test(key)) violations.push(key);
  }
  return violations.sort();
}

export interface ReviewSpawnSandbox {
  argv: string[];
  sandboxed: boolean;
}

/**
 * Fail-closed sandbox decision for one agent spawn. Non-review spawns pass
 * through untouched. Review spawns are audited (forbidden env fails closed),
 * then the Landlock probe for *shell* sandboxing must pass unless the
 * deployer bypass is set (logged loudly) or the spawn is refused with the
 * remediation in the message. A review spawn without sanitized env is refused
 * instead of running unsandboxed.
 *
 * Part-2 shape (jumi#550): the agent itself runs UNSANDBOXED so it keeps its
 * HOME login and MCP token; every shell the model runs is wrapped separately
 * by Jumi-owned per-runner hooks (OpenCode V2 plugin, Claude/Codex/Agy
 * PreToolUse) built from `reviewShellSandboxRules` + `wrapShellCommand`.
 * `sandboxed` is therefore always false here — it only reports whether the
 * agent argv itself was wrapped (never, for reviews). Callers set up the
 * shell hooks before spawn; this gate ensures they never run unsandboxed.
 */
export function resolveReviewSpawnSandbox(
  opts: Pick<EngineRunOptions, "trace" | "sanitizeEnv" | "workdir" | "home" | "model">,
  agentArgv: readonly string[],
  childEnv: Record<string, string>,
  log: (message: string) => void = () => undefined,
  env: Record<string, string | undefined> = process.env
): ReviewSpawnSandbox {
  if (opts.trace?.kind !== "review") return { argv: [...agentArgv], sandboxed: false };
  if (!opts.sanitizeEnv) {
    throw new EngineFailedError("review spawn refused: sanitizeEnv is required for review spawns", false);
  }
  const violations = findReviewEnvViolations(childEnv);
  if (violations.length > 0) {
    throw new EngineFailedError(
      `review spawn refused: child env carries forbidden keys: ${violations.join(", ")}`,
      false
    );
  }
  if (allowUnsandboxedReviews(env)) {
    log(
      `WARNING: ${ALLOW_UNSANDBOXED_REVIEWS_ENV}=1: running review spawn UNSANDBOXED without per-shell Landlock confinement`
    );
    return { argv: [...agentArgv], sandboxed: false };
  }
  const probe = checkReviewSandbox(env);
  if (!probe.available) {
    throw new EngineFailedError(
      `review spawn refused: Landlock sandbox unavailable (${probe.reason ?? "unknown"}). ` +
        `Set ${ALLOW_UNSANDBOXED_REVIEWS_ENV}=1 to run unsandboxed reviews (not recommended).`,
      false
    );
  }
  return { argv: [...agentArgv], sandboxed: false };
}

/** Runner types Jumi can sandbox per-shell with a Jumi-owned hook. */
const REVIEW_SANDBOXABLE_RUNNERS: readonly string[] = ["opencode", "claude", "codex", "agy"] as const;

/**
 * Fail-closed per-runner support check. Every review runner must come through
 * a Jumi-owned hook that wraps its shells; a runner with no hook refuses with
 * one clear line instead of running unsandboxed. All four pinned runners have
 * hooks (OpenCode V2 plugin, Claude/Codex `PreToolUse`
 * `updatedInput`, Agy `PreToolUse` `overwrite`); unknown types refuse.
 */
export function assertReviewRunnerSandboxable(runnerType: string): void {
  if ((REVIEW_SANDBOXABLE_RUNNERS as readonly string[]).includes(runnerType)) return;
  throw new EngineFailedError(
    `review spawn refused: ${runnerType} runner cannot be sandboxed with the installed binary (no Jumi-owned shell hook); refusing instead of running unsandboxed`,
    false
  );
}

export interface ReviewShellHookInput {
  workdir: string;
  scratchDir: string;
  harnessTempDir: string;
  homeDir?: string;
  gitDirs?: string[];
  wrapperPath?: string;
}

function reviewShellHookPrefix(input: ReviewShellHookInput, env?: Record<string, string | undefined>): string {
  const rules = reviewShellSandboxRules({
    workdir: input.workdir,
    scratchDir: input.scratchDir,
    gitDirs: input.gitDirs,
  });
  return reviewShellWrapperPrefix(
    rules,
    { wrapperPath: input.wrapperPath, sandboxHome: sandboxedShellHome(input.scratchDir), scratchDir: input.scratchDir },
    env
  );
}

/** Paths a model's Read/Grep tools must never open (hook-level deny, not FS). */
export function reviewShellDeniedReadPrefixes(input: ReviewShellHookInput): string[] {
  const prefixes = [input.harnessTempDir];
  if (input.homeDir) {
    prefixes.push(
      join(input.homeDir, ".codex", "auth.json"),
      join(input.homeDir, ".claude", ".credentials.json"),
      join(input.homeDir, ".local", "share", "opencode", "auth.json"),
      join(input.homeDir, ".gemini")
    );
  }
  return prefixes;
}

/**
 * File-reading tools each runner exposes that the hook must deny on
 * credential paths. The hook `matcher` strings below are built from these
 * same lists so the matcher and the script branch cannot drift apart.
 */
const CLAUDE_REVIEW_FILE_TOOLS: readonly string[] = ["Read", "Edit", "Write", "Grep", "Glob"];
const AGY_REVIEW_SHELL_TOOL = "run_command";
const AGY_REVIEW_FILE_TOOLS: readonly string[] = [
  "view_file",
  "list_dir",
  "find_by_name",
  "grep_search",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
];
export const OPENCODE_REVIEW_FILE_TOOLS: readonly string[] = ["read", "edit", "write", "grep", "glob", "list"];

/**
 * Bare Claude spellings for the canonical OpenCode tools: the names a
 * Claude-native model or integration emits instead of the registry ids
 * Jumi's permission denies key on. Every probe table is built from this one
 * list (filtering the spellings it drives through its own rows), so adding a
 * spelling for a future OpenCode bump adds it to each probe at once. The
 * destructive `Edit`/`Write` spellings stay last for the plugin case's
 * sequencing.
 */
export const OPENCODE_BARE_CLAUDE_TOOLS: readonly string[] = [
  "Read",
  "Grep",
  "Glob",
  "List",
  "Bash",
  "WebFetch",
  "WebSearch",
  "Task",
  "Agent",
  "AskUserQuestion",
  "TodoWrite",
  "Edit",
  "Write",
];

/** Languages for the shared hook deny predicate (Python hooks and the OpenCode JS plugin). */
export type ReviewShellDenyPredicateLanguage = "python" | "javascript";

/**
 * Shared deny predicate for all three review hook scripts. Hook candidates are
 * lexical paths: relative candidates resolve against the spawn workdir
 * (embedded at generation time), `..`/`.`/duplicate slashes collapse, and a
 * candidate is denied when it is inside a denied prefix *or* a denied prefix
 * is inside it. The bidirectional check closes ancestor bypasses (`/`, `/tmp`,
 * or a harness-temp parent): listing a parent must not reveal the token files
 * beneath it. Symlinks are resolved too (`os.path.realpath` in Python,
 * `realpathSync` in JS): the pull controls the checkout and can commit a link
 * such as `docs/x -> /tmp`, so the predicate denies when either the lexical
 * form or the resolved form is denied. A write target that does not exist yet
 * resolves through its nearest existing parent; when even that fails the
 * candidate is denied (fail closed). The hook is defense in depth for agent
 * file tools; Landlock still enforces shell filesystem access.
 */
export function reviewShellDenyPredicateSnippet(
  language: ReviewShellDenyPredicateLanguage,
  workdir: string,
  deniedPrefixes: readonly string[]
): string {
  const denied = JSON.stringify([...deniedPrefixes]);
  const dir = JSON.stringify(workdir);
  if (language === "javascript") {
    return [
      `const sandboxWorkdir = ${dir};`,
      `const deniedPrefixes = ${denied};`,
      `const normalizeCandidate = (p) => {`,
      `  if (typeof p !== "string" || p.length === 0) return "";`,
      `  const abs = p.startsWith("/") ? p : sandboxWorkdir + "/" + p;`,
      `  const stack = [];`,
      `  for (const part of abs.split("/")) {`,
      `    if (part === "" || part === ".") continue;`,
      `    if (part === "..") { if (stack.length > 0) stack.pop(); continue; }`,
      `    stack.push(part);`,
      `  }`,
      `  return "/" + stack.join("/");`,
      `};`,
      `const normalizePrefix = (d) => {`,
      `  if (typeof d !== "string" || d.length === 0 || !d.startsWith("/")) return "";`,
      `  let normalized = d;`,
      `  while (normalized.length > 1 && normalized.charAt(normalized.length - 1) === "/") {`,
      `    normalized = normalized.slice(0, -1);`,
      `  }`,
      `  return normalized;`,
      `};`,
      `const _deniedVariants = () => {`,
      `  const out = [];`,
      `  for (const raw of deniedPrefixes) {`,
      `    const d = normalizePrefix(raw);`,
      `    if (!d || out.includes(d)) continue;`,
      `    out.push(d);`,
      `    try {`,
      `      if (typeof realpathSync === "function") {`,
      `        const rp = normalizePrefix(realpathSync(d));`,
      `        if (rp && !out.includes(rp)) out.push(rp);`,
      `      }`,
      `    } catch {}`,
      `  }`,
      `  return out;`,
      `};`,
      `const _isDeniedNorm = (norm, variants) => {`,
      `  if (!norm) return false;`,
      `  const slash = norm === "/" ? "/" : norm + "/";`,
      `  return variants.some((d) => {`,
      `    const want = d === "/" ? "/" : d + "/";`,
      `    return norm === d || norm.startsWith(want) || d.startsWith(slash);`,
      `  });`,
      `};`,
      `const _resolveCandidate = (norm) => {`,
      `  let impl = null;`,
      `  try { if (typeof realpathSync === "function") impl = realpathSync; } catch { impl = null; }`,
      `  if (!impl) {`,
      `    try {`,
      `      if (typeof require === "function") {`,
      `        const fs = require("node:fs");`,
      `        if (fs && typeof fs.realpathSync === "function") impl = fs.realpathSync;`,
      `      }`,
      `    } catch { impl = null; }`,
      `  }`,
      `  if (!impl) return "";`,
      `  let cur = norm;`,
      `  const tail = [];`,
      `  for (let i = 0; i < 256; i++) {`,
      `    try {`,
      `      let out = impl(cur);`,
      `      for (let j = tail.length - 1; j >= 0; j--) out += "/" + tail[j];`,
      `      const stack = [];`,
      `      for (const part of out.split("/")) {`,
      `        if (part === "" || part === ".") continue;`,
      `        if (part === "..") { if (stack.length > 0) stack.pop(); continue; }`,
      `        stack.push(part);`,
      `      }`,
      `      return "/" + stack.join("/");`,
      `    } catch (e) {`,
      `      const code = e && typeof e.code === "string" ? e.code : "";`,
      `      if (code !== "ENOENT" && code !== "ENOTDIR") return "";`,
      `      if (cur === "/") return "";`,
      `      const idx = cur.lastIndexOf("/");`,
      `      if (idx < 0) return "";`,
      `      tail.push(cur.slice(idx + 1));`,
      `      cur = idx <= 0 ? "/" : cur.slice(0, idx);`,
      `    }`,
      `  }`,
      `  return "";`,
      `};`,
      `const isDenied = (p) => {`,
      `  const norm = normalizeCandidate(p);`,
      `  if (!norm) return false;`,
      `  const variants = _deniedVariants();`,
      `  if (_isDeniedNorm(norm, variants)) return true;`,
      `  const resolved = _resolveCandidate(norm);`,
      `  if (!resolved) return true;`,
      `  return _isDeniedNorm(resolved, variants);`,
      `};`,
    ].join("\n");
  }
  return [
    `WORKDIR = ${dir}`,
    `DENIED = ${denied}`,
    ``,
    `def _normalize_candidate(path):`,
    `    if not isinstance(path, str) or not path:`,
    `        return ""`,
    `    return os.path.normpath(os.path.join(WORKDIR, path))`,
    ``,
    `def _normalize_prefix(value):`,
    `    if not isinstance(value, str) or not value:`,
    `        return ""`,
    `    if not os.path.isabs(value):`,
    `        return ""`,
    `    return os.path.normpath(value)`,
    ``,
    `def _denied_variants():`,
    `    out = []`,
    `    for raw in DENIED:`,
    `        prefix = _normalize_prefix(raw)`,
    `        if not prefix or prefix in out:`,
    `            continue`,
    `        out.append(prefix)`,
    `        try:`,
    `            rp = os.path.normpath(os.path.realpath(prefix))`,
    `            if rp and rp not in out:`,
    `                out.append(rp)`,
    `        except Exception:`,
    `            pass`,
    `    return out`,
    ``,
    `def _is_denied_norm(norm, variants):`,
    `    if not norm:`,
    `        return False`,
    `    slash = "/" if norm == "/" else norm + "/"`,
    `    for prefix in variants:`,
    `        want = "/" if prefix == "/" else prefix + "/"`,
    `        if norm == prefix or norm.startswith(want) or prefix.startswith(slash):`,
    `            return True`,
    `    return False`,
    ``,
    `def _resolve_candidate(norm):`,
    `    if not norm:`,
    `        return ""`,
    `    try:`,
    `        return os.path.normpath(os.path.realpath(norm))`,
    `    except Exception:`,
    `        return ""`,
    ``,
    `def is_denied(path):`,
    `    norm = _normalize_candidate(path)`,
    `    if not norm:`,
    `        return False`,
    `    variants = _denied_variants()`,
    `    if _is_denied_norm(norm, variants):`,
    `        return True`,
    `    resolved = _resolve_candidate(norm)`,
    `    if not resolved:`,
    `        return True`,
    `    return _is_denied_norm(resolved, variants)`,
  ].join("\n");
}

/** Matcher for the Claude/Codex `PreToolUse` hook: Bash plus every file tool. */
function claudeReviewHookMatcher(): string {
  return ["Bash", ...CLAUDE_REVIEW_FILE_TOOLS].join("|");
}

/** Matcher for the Agy `PreToolUse` hook: shell plus every file/dir tool. */
function agyReviewHookMatcher(): string {
  return [AGY_REVIEW_SHELL_TOOL, ...AGY_REVIEW_FILE_TOOLS].join("|");
}

/**
 * OpenCode V2 plugin (Jumi-owned, lives under the harness temp root outside
 * the checkout). Registered as a plugin *directory* under the `plugins`
 * (plural) key: V2 loads `index.js` at the directory root and ignores a
 * single-file path. Denies reads of the harness temp / credential files in
 * `execute.before`, wraps every shell creation in `create.before`, and writes
 * a ready marker after both hook registrations (the image probe asserts it,
 * so a plugin that loads but drops a hook fails the case instead of running
 * half-wrapped).
 *
 * Fail-closed bootstrap (jumi#831): the default export is a plain
 * `{ id, setup }` object (accepted by V2 without a static `@opencode/plugin`
 * import) whose `setup` dynamically imports the plugin API inside a
 * non-throwing `try` covering the import, both hook installations, and the
 * ready-marker write. A caught failure writes the per-spawn startup-failed
 * marker (`REVIEW_SHELL_PLUGIN_FAILED_NAME` in the harness temp root) and
 * then awaits a promise that never settles, so the binary stays parked before
 * its first model request and the parent kills the owned child. Even a failure
 * while writing that marker still pends forever; the engine timeout bounds it.
 *
 * Wrapping lives only in `create.before` (exactly once per shell): the observed
 * binary (2.3.2, hash unverified) ships the shell tool as `shell` and every shell creation
 * passes through this hook, so a second rewrite in `execute.before` would
 * only double-wrap — execing the wrapper inside its own Landlock domain,
 * where the wrapper path itself is denied unless it sits in the allow-list.
 * Each hook's firing is distinctly observable: wrapped HOME proves the shell
 * hook, blocked reads prove the tool hook.
 *
 * Limitation: a binary-side rejection of a syntactically valid plugin before
 * its factory runs produces no failure marker and is not covered by this
 * slice.
 */
export const REVIEW_SHELL_PLUGIN_READY_NAME = "review-shell-plugin.ready";
/**
 * Per-spawn startup-failed marker (jumi#831). The review plugin's
 * fail-closed bootstrap writes it when the plugin API import, hook
 * installation, or ready-marker write throws, then awaits a promise that
 * never settles so the binary cannot dispatch a model/tool run unwrapped.
 * The parent watches for this file while the child runs (local-file check,
 * `REVIEW_PLUGIN_STARTUP_WATCH_INTERVAL_MS`) and kills the owned child on
 * sight. The harness temp root is fresh per spawn (`makeReviewHarnessTempRoot`),
 * so a previous spawn's marker can never cancel a new spawn.
 *
 * Limitation (honest): a binary-side rejection of a syntactically valid
 * plugin before its factory runs produces no failure marker and is not
 * covered by this slice. Neither the existing eventual-wrapping image probe
 * nor the selected local scenarios proves that every such rejection fails
 * closed.
 */
export const REVIEW_SHELL_PLUGIN_FAILED_NAME = "review-shell-plugin.startup-failed";
/** Default poll interval for the parent's startup-failed marker watch. */
export const REVIEW_PLUGIN_STARTUP_WATCH_INTERVAL_MS = 100;
/** Absolute path of the per-spawn startup-failed marker. */
export function reviewShellPluginFailedPath(harnessTempDir: string): string {
  return join(harnessTempDir, REVIEW_SHELL_PLUGIN_FAILED_NAME);
}
/**
 * Pre-spawn refusal for the OpenCode review shell plugin (jumi#831). Verifies
 * before spawn that the generated plugin file exists, that the Jumi-owned
 * global config's `plugins` list references its directory, and that its
 * contents parse (transpile check). Any failure throws the existing
 * engine-failed error type with a clear message. No auto-discovery is relied
 * on: the config reference is asserted, not inferred.
 */
export async function assertOpenCodeReviewPluginReady(pluginDir: string, globalConfigPath: string): Promise<void> {
  const indexPath = join(pluginDir, "index.js");
  let code: string;
  try {
    const { readFile } = await import("node:fs/promises");
    code = await readFile(indexPath, "utf8");
  } catch (err) {
    throw new EngineFailedError(
      `opencode review spawn refused: review shell plugin missing at ${indexPath}: ${errorMessage(err)}`,
      false
    );
  }
  let raw: string;
  try {
    const { readFile } = await import("node:fs/promises");
    raw = await readFile(globalConfigPath, "utf8");
  } catch (err) {
    throw new EngineFailedError(
      `opencode review spawn refused: review global config missing at ${globalConfigPath}: ${errorMessage(err)}`,
      false
    );
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch (err) {
    throw new EngineFailedError(
      `opencode review spawn refused: review global config at ${globalConfigPath} is not valid JSON: ${errorMessage(err)}`,
      false
    );
  }
  const plugins = Array.isArray(parsed.plugins) ? (parsed.plugins as unknown[]) : [];
  if (!plugins.includes(pluginDir)) {
    throw new EngineFailedError(
      `opencode review spawn refused: review shell plugin ${pluginDir} is not registered in ${globalConfigPath}`,
      false
    );
  }
  try {
    new Bun.Transpiler({ loader: "js" }).transformSync(code);
  } catch (err) {
    throw new EngineFailedError(
      `opencode review spawn refused: review shell plugin at ${indexPath} has invalid syntax: ${errorMessage(err)}`,
      false
    );
  }
}
export function openCodeReviewShellPluginCode(input: ReviewShellHookInput): string {
  const prefix = reviewShellHookPrefix(input);
  const shellEnv = JSON.stringify(sandboxedShellEnv(input.scratchDir));
  const scrubKeys = JSON.stringify([...REVIEW_SHELL_SCRUB_KEYS]);
  const fileTools = JSON.stringify([...OPENCODE_REVIEW_FILE_TOOLS]);
  const denyPredicate = reviewShellDenyPredicateSnippet(
    "javascript",
    input.workdir,
    reviewShellDeniedReadPrefixes(input)
  );
  const readyPath = JSON.stringify(join(input.harnessTempDir, REVIEW_SHELL_PLUGIN_READY_NAME));
  const failedPath = JSON.stringify(reviewShellPluginFailedPath(input.harnessTempDir));
  return `// Jumi-owned review shell sandbox (jumi#550, fail-closed bootstrap jumi#831). Loaded from the harness temp root, never the checkout.
// The bootstrap below never throws, never resolves on failure, and never
// permits model/tool dispatch when the plugin API import, hook installation,
// or ready-marker write fails: a caught failure writes the per-spawn
// startup-failed marker and then awaits a promise that never settles, so the
// binary stays parked before its first model request and the parent (watching
// for that marker) kills the owned child. Even a failure while writing the
// marker still pends forever; the existing overall engine timeout then bounds
// the blocked child. A healthy setup keeps today's wrapping behavior.
import { realpathSync, writeFileSync } from "node:fs";
export default {
  id: "jumi-review-shell-sandbox",
  async setup(ctx) {
    const failedPath = ${failedPath};
    const failClosed = async (err) => {
      try {
        writeFileSync(failedPath, "review shell plugin startup failed: " + String(err?.message ?? err));
      } catch {}
      await new Promise(() => {});
    };
    try {
      const pluginApi = await import("@opencode/plugin");
      const Plugin = pluginApi?.Plugin;
      if (typeof Plugin?.define !== "function") throw new Error("missing Plugin.define in @opencode/plugin");
${denyPredicate
  .split("\n")
  .map((line) => `      ${line}`)
  .join("\n")}
      const prefix = ${JSON.stringify(prefix)};
      const shellEnv = ${shellEnv};
      const scrubKeys = ${scrubKeys};
      const fileTools = ${fileTools};
      const readyPath = ${readyPath};
      const escape = (cmd) => "'" + cmd.replace(/'/g, "'\\\\''") + "'";
      // File reads only: shell wrapping lives in create.before below (exactly
      // once). A rewrite here too would double-wrap.
      await ctx.tool.hook("execute.before", (event) => {
        // Case-insensitive: a resolving bare Claude spelling (Read) must
        // hit the same name-keyed deny as the canonical tool.
        const tool = typeof event.tool === "string" ? event.tool.toLowerCase() : event.tool;
        if (typeof tool === "string" && fileTools.includes(tool)) {
          const toolInput = event.input ?? {};
          const p = toolInput.filePath ?? toolInput.path ?? toolInput.file_path;
          if (isDenied(p)) throw new Error("Blocked: review sandbox denies reads of agent credentials");
        }
      });
      await ctx.shell.hook("create.before", (event) => {
        const cmd = event.command;
        if (typeof cmd === "string" && cmd.length > 0) {
          event.command = prefix + " sh -c " + escape(cmd);
        }
        for (const [key, value] of Object.entries(shellEnv)) event.env[key] = value;
        for (const key of scrubKeys) delete event.env[key];
      });
      // Both hooks registered: a load that drops one fails the image probe,
      // which asserts this marker, instead of running half-wrapped.
      writeFileSync(readyPath, "ready");
    } catch (err) {
      await failClosed(err);
    }
  },
};
`;
}

/**
 * Claude/Codex `PreToolUse` hook script (Jumi-owned, under the harness temp
 * root). Reads the hook JSON on stdin; rewrites `Bash.command` through the
 * shell wrapper via `updatedInput`; denies reads of harness temp / credential
 * files with exit 2. `hookSpecificOutput.updatedInput` replaces the whole
 * input, so every field is echoed back.
 */
export function claudeReviewHookScriptCode(input: ReviewShellHookInput): string {
  const prefix = reviewShellHookPrefix(input);
  const fileTools = `(${[...CLAUDE_REVIEW_FILE_TOOLS].map((tool) => JSON.stringify(tool)).join(", ")})`;
  const denyPredicate = reviewShellDenyPredicateSnippet("python", input.workdir, reviewShellDeniedReadPrefixes(input));
  return `#!/usr/bin/env python3
"""Jumi-owned review shell sandbox hook (jumi#550). Rewrites Bash through Landlock, denies credential reads."""
import json
import os
import sys

PREFIX = ${JSON.stringify(prefix)}
${denyPredicate}

def main():
    try:
        event = json.load(sys.stdin)
    except Exception:
        sys.exit(0)
    tool = event.get("tool_name", "")
    tool_input = event.get("tool_input", {}) or {}
    if tool == "Bash":
        cmd = tool_input.get("command", "")
        if isinstance(cmd, str) and cmd:
            new_input = dict(tool_input)
            new_input["command"] = PREFIX + " sh -c '" + cmd.replace("'", "'\\\\''") + "'"
            print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow", "updatedInput": new_input}}))
        sys.exit(0)
    if tool in ${fileTools}:
        path = tool_input.get("file_path", "") or tool_input.get("path", "")
        if is_denied(path):
            print("Blocked: review sandbox denies reads of agent credentials", file=sys.stderr)
            sys.exit(2)
        sys.exit(0)
    sys.exit(0)

if __name__ == "__main__":
    main()
`;
}

/** Claude plugin `hooks/hooks.json` registering the hook above for Bash + file tools. */
export function claudeReviewHooksJson(hookCommand: string): string {
  return `${JSON.stringify(
    {
      hooks: {
        PreToolUse: [
          {
            matcher: claudeReviewHookMatcher(),
            hooks: [{ type: "command", command: hookCommand, timeout: 10 }],
          },
        ],
      },
    },
    null,
    2
  )}\n`;
}

/** Codex `hooks.json` (under CODEX_HOME): same rewrite shape as Claude. */
export function codexReviewHooksJson(hookCommand: string): string {
  return claudeReviewHooksJson(hookCommand);
}

/**
 * Agy `hooks.json` (global `~/.gemini/config/hooks.json` shape): `run_command`
 * is Agy's shell tool; `overwrite.CommandLine` replaces its command text.
 * The hook script below handles the Agy envelope (`toolCall.name/args`) and
 * the Claude envelope, so one script serves both runners in tests.
 */
export function agyReviewHooksJson(hookCommand: string): string {
  return `${JSON.stringify(
    {
      "jumi-review-shell-sandbox": {
        PreToolUse: [
          {
            matcher: agyReviewHookMatcher(),
            hooks: [{ type: "command", command: hookCommand, timeout: 10 }],
          },
        ],
      },
    },
    null,
    2
  )}\n`;
}

/**
 * Agy-compatible hook script: handles `toolCall{name,args}` (Agy) and
 * `tool_name/tool_input` (Claude/Codex). Shell commands are wrapped with the
 * same Landlock prefix; credential reads are denied.
 */
export function agyReviewHookScriptCode(input: ReviewShellHookInput): string {
  const prefix = reviewShellHookPrefix(input);
  const fileTools = `(${[...AGY_REVIEW_FILE_TOOLS].map((tool) => JSON.stringify(tool)).join(", ")})`;
  const claudeFileTools = `(${[...CLAUDE_REVIEW_FILE_TOOLS].map((tool) => JSON.stringify(tool)).join(", ")})`;
  const shellTool = JSON.stringify(AGY_REVIEW_SHELL_TOOL);
  const denyPredicate = reviewShellDenyPredicateSnippet("python", input.workdir, reviewShellDeniedReadPrefixes(input));
  return `#!/usr/bin/env python3
"""Jumi-owned review shell sandbox hook for Agy (jumi#550). Handles the Agy toolCall envelope."""
import json
import os
import sys

PREFIX = ${JSON.stringify(prefix)}
${denyPredicate}

def main():
    try:
        event = json.load(sys.stdin)
    except Exception:
        sys.exit(0)
    call = event.get("toolCall") or {}
    name = call.get("name", "") or event.get("tool_name", "")
    args = call.get("args") or event.get("tool_input") or {}
    if name == ${shellTool}:
        cmd = args.get("CommandLine", "") or args.get("command", "")
        if isinstance(cmd, str) and cmd:
            wrapped = PREFIX + " sh -c '" + cmd.replace("'", "'\\\\''") + "'"
            print(json.dumps({"decision": "allow", "overwrite": {"CommandLine": wrapped}}))
        sys.exit(0)
    if name in ${fileTools}:
        path = args.get("FilePath", "") or args.get("file_path", "") or args.get("path", "") or args.get("directory", "") or args.get("Directory", "")
        if is_denied(path):
            print(json.dumps({"decision": "deny", "reason": "Blocked: review sandbox denies reads of agent credentials"}))
            sys.exit(0)
        sys.exit(0)
    # Claude/Codex envelope fallback (same file can serve those runners in tests).
    tool = event.get("tool_name", "")
    tool_input = event.get("tool_input", {}) or {}
    if tool == "Bash":
        cmd = tool_input.get("command", "")
        if isinstance(cmd, str) and cmd:
            new_input = dict(tool_input)
            new_input["command"] = PREFIX + " sh -c '" + cmd.replace("'", "'\\\\''") + "'"
            print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow", "updatedInput": new_input}}))
        sys.exit(0)
    if tool in ${claudeFileTools}:
        path = tool_input.get("file_path", "") or tool_input.get("path", "")
        if is_denied(path):
            print("Blocked: review sandbox denies reads of agent credentials", file=sys.stderr)
            sys.exit(2)
        sys.exit(0)
    sys.exit(0)

if __name__ == "__main__":
    main()
`;
}

/** Create the sandbox HOME tree under scratch (writable for tools). */
export async function ensureSandboxedShellHome(scratchDir: string): Promise<string> {
  const { mkdir } = await import("node:fs/promises");
  const home = sandboxedShellHome(scratchDir);
  await mkdir(home, { recursive: true });
  await mkdir(join(home, ".config"), { recursive: true });
  await mkdir(join(home, ".local", "share"), { recursive: true });
  await mkdir(join(home, ".cache"), { recursive: true });
  return home;
}

/** Write the OpenCode review shell plugin under the harness temp (Jumi-owned). */
export async function writeOpenCodeReviewShellPlugin(
  harnessTempDir: string,
  input: ReviewShellHookInput
): Promise<string> {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const xdgConfig = join(harnessTempDir, "xdg-config", "opencode");
  // V2 loads a plugin *directory* (a single-file path is skipped): the
  // directory below is registered under the `plugins` (plural) key and V2
  // loads `index.js` at its root.
  const pluginDir = join(xdgConfig, "plugin", "jumi-review-shell-sandbox");
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, "index.js"), openCodeReviewShellPluginCode(input), { mode: 0o600 });
  return pluginDir;
}

/** Write the Claude review shell hook plugin dir under the harness temp (Jumi-owned). */
export async function writeClaudeReviewShellPlugin(
  harnessTempDir: string,
  input: ReviewShellHookInput
): Promise<string> {
  const { mkdir, writeFile, chmod } = await import("node:fs/promises");
  const pluginDir = join(harnessTempDir, "claude-review-shell-sandbox");
  const hooksDir = join(pluginDir, "hooks");
  await mkdir(hooksDir, { recursive: true });
  const hookPath = join(hooksDir, "sandbox-bash.py");
  await writeFile(hookPath, claudeReviewHookScriptCode(input), { mode: 0o700 });
  await chmod(hookPath, 0o700).catch(() => undefined);
  await writeFile(join(hooksDir, "hooks.json"), claudeReviewHooksJson(hookPath));
  await mkdir(join(pluginDir, ".claude-plugin"), { recursive: true });
  await writeFile(
    join(pluginDir, ".claude-plugin", "plugin.json"),
    `${JSON.stringify({ name: CLAUDE_REVIEW_SHELL_PLUGIN_NAME, description: "Jumi-owned review shell sandbox" }, null, 2)}\n`
  );
  return pluginDir;
}

/** Write Codex review hooks under its review-only CODEX_HOME (Jumi-owned). */
export async function writeCodexReviewShellHooks(
  reviewHomeDir: string,
  input: ReviewShellHookInput
): Promise<{ hooksPath: string; hookPath: string }> {
  const { mkdir, writeFile, chmod } = await import("node:fs/promises");
  await mkdir(reviewHomeDir, { recursive: true });
  const hookPath = join(reviewHomeDir, "jumi-review-shell-sandbox.py");
  await writeFile(hookPath, claudeReviewHookScriptCode(input), { mode: 0o700 });
  await chmod(hookPath, 0o700).catch(() => undefined);
  const hooksPath = join(reviewHomeDir, "hooks.json");
  await writeFile(hooksPath, codexReviewHooksJson(hookPath), { mode: 0o600 });
  return { hooksPath, hookPath };
}

/** Write the Agy review hook script under the harness temp (Jumi-owned). */
export async function writeAgyReviewShellHook(harnessTempDir: string, input: ReviewShellHookInput): Promise<string> {
  const { mkdir, writeFile, chmod } = await import("node:fs/promises");
  await mkdir(harnessTempDir, { recursive: true });
  const hookPath = join(harnessTempDir, "agy-review-shell-sandbox.py");
  await writeFile(hookPath, agyReviewHookScriptCode(input), { mode: 0o700 });
  await chmod(hookPath, 0o700).catch(() => undefined);
  return hookPath;
}
