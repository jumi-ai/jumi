/**
 * Offline rehearsal of the nightly release workflow's own shell
 * (jumi#1486).
 *
 * Reads `.github/workflows/jumi-nightly-release.yml`, classifies every
 * step (release-path steps are executed in order; every other step
 * must be listed as out of scope with a reason, or the rehearsal fails
 * naming the step), evaluates the `if:` conditions and `${{ }}`
 * expressions the file declares against step outputs captured from
 * each executed step's `$GITHUB_OUTPUT`, and runs the real shell with
 * the real CLIs from `scripts/opencode`. Only the outside is fake:
 * GitHub/GHCR are the stateful loopback fake in `release_remote.ts`,
 * `docker` is a stub that refuses refs a registry would refuse and
 * hands the container command only its `-e` variables plus the mounted
 * directory, the model never runs (the eval CLIs' rehearsal seam
 * supplies records after the real pre-model steps), and git is a small
 * synthetic repository built fresh per night.
 */

import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CANDIDATE_STATUS_CONTEXTS } from "../../src/nightly_release.ts";
import { git } from "../harness/git.ts";
import {
  createFakeReleaseRemote,
  digestOfBody,
  type FakeReleaseRemote,
  handleFakeReleaseRequest,
  rehearsalManifestBody,
  seedManifest,
} from "./release_remote.ts";

/** Steps the rehearsal executes, in workflow order. */
export const RELEASE_PATH_STEP_NAMES = [
  "Resolve HEAD, releasable target, version, and candidates",
  "Validate eval-skip override",
  "Run Pi evals in the tested images and decide",
  "Recheck the bound tuple before storing the verdict record",
  "Store the passing verdict record",
  "Upload the verdict record for this run attempt",
  "Publish the release and promote the tested digests",
] as const;

/** Steps deliberately not executed, each with the reason it is out of scope. */
export const OUT_OF_SCOPE_STEP_REASONS: Record<string, string> = {
  "Checkout repository": "setup: the rehearsal builds its own synthetic repository",
  "Load tool versions": "setup: the test runner already provides the pinned bun",
  "Set up Bun": "setup: the test runner already provides the pinned bun",
  "Install dependencies": "setup: the rehearsal links the checkout's installed node_modules",
  "Mint release-issue token": "issue reporting is out of scope",
  "Report a failing night": "rolling release-blocked issue reporting is out of scope",
  "Comment a resumed override release on the rolling issue": "issue reporting is out of scope",
  "Comment the override on the rolling issue": "issue reporting is out of scope",
  "Close the rolling issue on a passing night": "issue reporting is out of scope",
  "Upload eval records and summary": "artifact upload of eval records, not the release path",
  "Fail the night when the gate did not pass": "job-failure signalling, not the release path",
};

interface WorkflowStep {
  name?: string;
  id?: string;
  if?: string | boolean;
  uses?: string;
  run?: string;
  env?: Record<string, unknown>;
  with?: Record<string, unknown>;
  "working-directory"?: string;
  "continue-on-error"?: unknown;
}

interface WorkflowJob {
  if?: string | boolean;
  env?: Record<string, unknown>;
  steps?: WorkflowStep[];
}

/** Fail naming any step that is neither release-path nor declared out of scope. */
export function assertNightlyStepClassification(stepNames: readonly string[]): void {
  for (const name of stepNames) {
    if ((RELEASE_PATH_STEP_NAMES as readonly string[]).includes(name)) continue;
    if (name in OUT_OF_SCOPE_STEP_REASONS) continue;
    throw new Error(
      `nightly rehearsal: unclassified step "${name}"; add it to the release path or declare it out of scope`
    );
  }
  for (const name of RELEASE_PATH_STEP_NAMES) {
    if (!stepNames.includes(name)) throw new Error(`nightly rehearsal: release-path step "${name}" is missing`);
  }
}

export interface RehearsalStepResult {
  name: string;
  id?: string;
  status: "ran" | "skipped" | "failed";
  exitCode?: number;
  stdout: string;
  stderr: string;
}

export interface NightlyRehearsalInput {
  skipEvals: boolean;
  reason: string;
  actor: string;
  actorType: string;
  failures: Array<{ caseKey: string; trials: number[] }>;
}

export interface NightlyRehearsalResult {
  remote: FakeReleaseRemote;
  steps: RehearsalStepResult[];
  stepOutputs: Record<string, Record<string, string>>;
  dockerCalls: Array<{ image: string; envNames: string[]; containerEnvNames: string[]; mounts: string[] }>;
  reviewerDigest: string;
  workerDigest: string;
  targetSha: string;
  version: string;
  verdictRecord: Record<string, unknown> | null;
  cleanup: () => Promise<void>;
}

/** The named step's result, or a thrown error carrying its output tails. */
export function rehearsalStep(result: NightlyRehearsalResult, name: string): RehearsalStepResult {
  const step = result.steps.find((entry) => entry.name === name);
  if (!step) throw new Error(`nightly rehearsal: step "${name}" never ran`);
  if (step.status !== "ran") {
    throw new Error(
      `nightly rehearsal: step "${name}" status=${step.status} exit=${step.exitCode ?? ""}\n` +
        `stdout tail:\n${step.stdout.slice(-3000)}\nstderr tail:\n${step.stderr.slice(-3000)}`
    );
  }
  return step;
}

// --- Expression evaluation (the subset the release path declares) ----------

type ExprValue = string | boolean | number | null;

interface ExprContext {
  stepName: string;
  github: Record<string, unknown>;
  vars: Record<string, string>;
  secrets: Record<string, string>;
  inputs: Record<string, string | boolean>;
  env: Record<string, string>;
  runnerTemp: string;
  stepOutputs: Map<string, Map<string, string>>;
  executedStepIds: Set<string>;
  knownStepIds: Set<string>;
  jobFailed: boolean;
}

function exprError(ctx: ExprContext, detail: string): Error {
  return new Error(`nightly rehearsal: step "${ctx.stepName}": ${detail}`);
}

function resolveExprPath(ctx: ExprContext, path: string): ExprValue {
  const parts = path.split(".");
  const root = parts[0] ?? "";
  if (root === "steps") {
    const id = parts[1] ?? "";
    if (!ctx.knownStepIds.has(id)) throw exprError(ctx, `unknown step id "${id}" in expression "${path}"`);
    if (parts[2] !== "outputs" || parts.length < 4) {
      throw exprError(ctx, `unsupported steps expression "${path}"`);
    }
    const key = parts.slice(3).join(".");
    const outputs = ctx.stepOutputs.get(id) ?? new Map<string, string>();
    if (outputs.has(key)) return outputs.get(key) as string;
    // A skipped step legitimately reads as empty outputs; a ran step
    // that never wrote the named output is a renamed-output fault.
    if (ctx.executedStepIds.has(id)) {
      throw exprError(ctx, `output "${key}" was not written by step "${id}" (expression "${path}")`);
    }
    return "";
  }
  if (root === "github" || root === "runner-through-github") {
    let node: unknown = ctx.github;
    for (const part of parts.slice(1)) {
      if (node === null || typeof node !== "object" || !(part in node)) {
        throw exprError(ctx, `unknown expression "${path}"`);
      }
      node = (node as Record<string, unknown>)[part];
    }
    if (typeof node === "string" || typeof node === "boolean" || typeof node === "number") return node;
    throw exprError(ctx, `expression "${path}" does not resolve to a scalar`);
  }
  if (root === "runner") {
    if (path === "runner.temp") return ctx.runnerTemp;
    throw exprError(ctx, `unknown expression "${path}"`);
  }
  const maps: Record<string, Record<string, string | boolean>> = {
    vars: ctx.vars,
    secrets: ctx.secrets,
    inputs: ctx.inputs,
    env: ctx.env,
  };
  const map = maps[root];
  if (map && parts.length === 2) {
    const key = parts[1] ?? "";
    if (key in map) return map[key] as ExprValue;
    throw exprError(ctx, `unknown expression "${path}"`);
  }
  throw exprError(ctx, `unsupported expression "${path}"`);
}

function tokenizeExpr(ctx: ExprContext, text: string): Array<{ kind: string; value: string }> {
  const tokens: Array<{ kind: string; value: string }> = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (text.startsWith("&&", i) || text.startsWith("||", i) || text.startsWith("==", i) || text.startsWith("!=", i)) {
      tokens.push({ kind: "op", value: text.slice(i, i + 2) });
      i += 2;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "!") {
      tokens.push({ kind: ch === "!" ? "op" : ch, value: ch });
      i++;
      continue;
    }
    if (ch === "'") {
      let value = "";
      i++;
      for (;;) {
        if (i >= text.length) throw exprError(ctx, `unterminated string in expression "${text}"`);
        if (text[i] === "'") {
          if (text[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += text[i];
        i++;
      }
      tokens.push({ kind: "string", value });
      continue;
    }
    const ident = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*(?:\(\))?/.exec(text.slice(i));
    if (ident) {
      tokens.push({ kind: "ident", value: ident[0] });
      i += ident[0].length;
      continue;
    }
    const number = /^-?\d+(?:\.\d+)?/.exec(text.slice(i));
    if (number) {
      tokens.push({ kind: "number", value: number[0] });
      i += number[0].length;
      continue;
    }
    throw exprError(ctx, `cannot tokenize expression "${text}" at offset ${i}`);
  }
  tokens.push({ kind: "eof", value: "" });
  return tokens;
}

function exprEquals(a: ExprValue, b: ExprValue): boolean {
  const norm = (v: ExprValue): string => {
    if (v === null) return "";
    if (typeof v === "boolean") return v ? "true" : "false";
    return String(v);
  };
  return norm(a).toLowerCase() === norm(b).toLowerCase();
}

function exprTruthy(value: ExprValue): boolean {
  if (value === null) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  return value !== "";
}

function evaluateExpression(text: string, ctx: ExprContext): ExprValue {
  const tokens = tokenizeExpr(ctx, text);
  let pos = 0;
  const peek = (): { kind: string; value: string } => tokens[pos] ?? { kind: "eof", value: "" };
  const next = (): { kind: string; value: string } => tokens[pos++] ?? { kind: "eof", value: "" };
  const parseOr = (): ExprValue => {
    let left = parseAnd();
    while (peek().value === "||") {
      next();
      const right = parseAnd();
      left = exprTruthy(left) || exprTruthy(right);
    }
    return left;
  };
  const parseAnd = (): ExprValue => {
    let left = parseEquality();
    while (peek().value === "&&") {
      next();
      const right = parseEquality();
      left = exprTruthy(left) && exprTruthy(right);
    }
    return left;
  };
  const parseEquality = (): ExprValue => {
    const left = parseUnary();
    if (peek().value === "==" || peek().value === "!=") {
      const op = next().value;
      const right = parseUnary();
      const equal = exprEquals(left, right);
      return op === "==" ? equal : !equal;
    }
    return left;
  };
  const parseUnary = (): ExprValue => {
    if (peek().value === "!") {
      // `!=` is tokenized as one operator, so a bare `!` here is negation.
      next();
      return !exprTruthy(parseUnary());
    }
    return parsePrimary();
  };
  const parsePrimary = (): ExprValue => {
    const token = next();
    if (token.kind === "(") {
      const value = parseOr();
      if (next().kind !== ")") throw exprError(ctx, `unbalanced parenthesis in expression "${text}"`);
      return value;
    }
    if (token.kind === "string") return token.value;
    if (token.kind === "number") return Number(token.value);
    if (token.kind === "ident") {
      const name = token.value;
      if (name === "true") return true;
      if (name === "false") return false;
      if (name === "null") return null;
      if (name.endsWith("()")) {
        const fn = name.slice(0, -2);
        if (fn === "always") return true;
        if (fn === "success") return !ctx.jobFailed;
        if (fn === "failure") return ctx.jobFailed;
        if (fn === "cancelled") return false;
        throw exprError(ctx, `unsupported status function "${fn}()" in expression "${text}"`);
      }
      return resolveExprPath(ctx, name);
    }
    throw exprError(ctx, `unexpected token "${token.value}" in expression "${text}"`);
  };
  const value = parseOr();
  if (peek().kind !== "eof") throw exprError(ctx, `trailing tokens in expression "${text}"`);
  return value;
}

/** Evaluate an `if:` condition with GitHub's implicit `success()` rule. */
function evaluateCondition(text: string, ctx: ExprContext): boolean {
  const value = evaluateExpression(text, ctx);
  const hasStatusFn = /\b(?:always|success|failure|cancelled)\s*\(/.test(text);
  if (hasStatusFn) return exprTruthy(value);
  return !ctx.jobFailed && exprTruthy(value);
}

function stringifyExprValue(value: ExprValue): string {
  if (value === null) return "";
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

function substituteExpressions(text: string, ctx: ExprContext): string {
  return text.replace(/\$\{\{([\s\S]*?)\}\}/g, (_match, expr: string) =>
    stringifyExprValue(evaluateExpression(expr.trim(), ctx))
  );
}

// --- Synthetic repository ---------------------------------------------------

const repoRootDir = join(import.meta.dir, "..", "..", "..", "..");
const scriptsOpencodeDir = join(repoRootDir, "scripts", "opencode");

async function createSyntheticRepo(baseDir: string): Promise<{ root: string; headSha: string }> {
  const root = join(baseDir, "repo");
  await mkdir(root, { recursive: true });
  // The deterministic `git` helper supplies identity and isolated global
  // config, so host git config (signing, hooks) cannot leak into the fixture.
  git(root, ["init", "-b", "main"]);
  await mkdir(join(root, "deploy"), { recursive: true });
  await writeFile(
    join(root, "deploy", "contract.md"),
    "# Deploy contract\n\n### reviewer\n- none\n\n### worker\n- none\n"
  );
  git(root, ["add", "deploy/contract.md"]);
  git(root, ["commit", "-m", "baseline"]);
  git(root, ["tag", "-a", "v1.0.0", "-m", "v1.0.0"]);
  await writeFile(join(root, "fix.txt"), "fix\n");
  git(root, ["add", "fix.txt"]);
  git(root, ["commit", "-m", "code fix"]);
  const headSha = git(root, ["rev-parse", "HEAD"]);
  // Link the real CLI tree after the commits so HEAD stays the target:
  // `bun src/...` in scripts/opencode runs the checkout's real code
  // while every git query resolves inside this synthetic repository.
  const linkDir = join(root, "scripts", "opencode");
  await mkdir(linkDir, { recursive: true });
  await symlink(join(scriptsOpencodeDir, "src"), join(linkDir, "src"), "dir");
  await symlink(join(scriptsOpencodeDir, "node_modules"), join(linkDir, "node_modules"), "dir");
  await symlink(join(scriptsOpencodeDir, "package.json"), join(linkDir, "package.json"), "file");
  await symlink(join(scriptsOpencodeDir, "bun.lock"), join(linkDir, "bun.lock"), "file");
  return { root, headSha };
}

// --- Docker stub --------------------------------------------------------------

const DOCKER_STUB_SOURCE = String.raw`#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
function fail(message) {
  console.error("docker stub: " + message);
  process.exit(125);
}
const configPath = process.env.JUMI_REHEARSAL_DOCKER_CONFIG ?? "";
if (!configPath) fail("missing JUMI_REHEARSAL_DOCKER_CONFIG");
let config;
try {
  config = JSON.parse(readFileSync(configPath, "utf8"));
} catch {
  fail("unreadable rehearsal docker config");
}
const args = process.argv.slice(2);
if (args[0] !== "run") fail("unsupported docker command " + (args[0] ?? "(none)"));
let i = 1;
const mounts = [];
const envSpecs = [];
while (i < args.length) {
  const a = args[i];
  if (a === "--rm") { i++; continue; }
  if (a === "-v" || a === "--volume") {
    if (i + 1 >= args.length) fail("missing value for " + a);
    mounts.push(args[i + 1]); i += 2; continue;
  }
  if (a.startsWith("--volume=")) { mounts.push(a.slice("--volume=".length)); i++; continue; }
  if (a === "-e" || a === "--env") {
    if (i + 1 >= args.length) fail("missing value for " + a);
    envSpecs.push(args[i + 1]); i += 2; continue;
  }
  if (a.startsWith("--env=")) { envSpecs.push(a.slice("--env=".length)); i++; continue; }
  if (a.startsWith("-")) fail("unsupported flag " + a);
  break;
}
const image = args[i];
i++;
if (!image) fail("missing image reference");
if (!/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?(?:\/[a-z0-9._-]+)+@sha256:[0-9a-f]{64}$/.test(image)) {
  fail("invalid image reference " + image + " (a registry requires name@sha256:<64 hex>)");
}
const command = args.slice(i);
if (command.length === 0) fail("missing container command");
const parsedMounts = mounts.map((spec) => {
  const parts = spec.split(":");
  if (parts.length < 2 || !parts[0] || !parts[1].startsWith("/")) fail("invalid volume mount " + spec);
  return { host: parts[0], target: parts[1] };
});
if (parsedMounts.length === 0) fail("no volume mount: the command would have no mounted directory");
const containerEnv = {};
const envNames = [];
for (const spec of envSpecs) {
  const eq = spec.indexOf("=");
  const name = eq >= 0 ? spec.slice(0, eq) : spec;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail("invalid env name " + name);
  envNames.push(name);
  if (eq >= 0) containerEnv[name] = spec.slice(eq + 1);
  else if (name in process.env) containerEnv[name] = process.env[name];
}
function translate(text) {
  let out = text;
  const sorted = [...parsedMounts].sort((x, y) => y.target.length - x.target.length);
  for (const m of sorted) out = out.split(m.target + "/").join(m.host + "/");
  if (config.appRoot) out = out.split("/app/").join(config.appRoot + "/");
  return out;
}
for (const k of Object.keys(containerEnv)) containerEnv[k] = translate(containerEnv[k]);
containerEnv.PATH = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
containerEnv.HOME = config.home;
containerEnv.TMPDIR = config.tmp;
containerEnv.WORKDIR = config.work;
for (const m of parsedMounts) {
  writeFileSync(join(m.host, ".jumi-eval-rehearsal.json"), JSON.stringify(config.spec ?? { failures: [] }));
}
containerEnv.JUMI_EVAL_REHEARSAL_SPEC = join(parsedMounts[0].host, ".jumi-eval-rehearsal.json");
try {
  appendFileSync(config.logFile, JSON.stringify({ image, envNames, containerEnvNames: Object.keys(containerEnv), mounts: parsedMounts.map((m) => m.target) }) + "\n");
} catch (err) {
  fail("cannot write docker call log " + config.logFile + ": " + (err instanceof Error ? err.message : String(err)));
}
const translated = command.map(translate);
const proc = Bun.spawn(translated, { env: containerEnv, stdout: "inherit", stderr: "inherit", stdin: "inherit" });
process.exit(await proc.exited);
`;

async function readDockerCalls(logFile: string): Promise<NightlyRehearsalResult["dockerCalls"]> {
  let text: string;
  try {
    text = await readFile(logFile, "utf8");
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === "ENOENT") return [];
    throw new Error(
      `nightly rehearsal: docker call log ${logFile} is unreadable: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line) as NightlyRehearsalResult["dockerCalls"][number];
      } catch (err) {
        throw new Error(
          `nightly rehearsal: docker call log ${logFile} has a malformed line: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err }
        );
      }
    });
}

function parseOutputFile(text: string): Map<string, string> {
  const outputs = new Map<string, string>();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const heredoc = /^([^=<>]+)<<(.+)$/.exec(line);
    if (heredoc) {
      const key = heredoc[1].trim();
      const delimiter = heredoc[2].trim();
      const valueLines: string[] = [];
      i++;
      while (i < lines.length && (lines[i] ?? "") !== delimiter) {
        valueLines.push(lines[i] ?? "");
        i++;
      }
      outputs.set(key, valueLines.join("\n"));
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0) outputs.set(line.slice(0, eq).trim(), line.slice(eq + 1));
  }
  return outputs;
}

function capOutput(text: string): string {
  return text.length > 50_000 ? `${text.slice(0, 50_000)}\n...[truncated]` : text;
}

// --- The rehearsal itself ------------------------------------------------------

export async function runNightlyRehearsal(input: NightlyRehearsalInput): Promise<NightlyRehearsalResult> {
  const workflowText = await readFile(join(repoRootDir, ".github", "workflows", "jumi-nightly-release.yml"), "utf8");
  const doc = Bun.YAML.parse(workflowText) as { jobs?: Record<string, WorkflowJob> };
  const job = doc.jobs?.nightly;
  if (!job || !Array.isArray(job.steps)) throw new Error("nightly rehearsal: workflow has no jobs.nightly.steps");
  const steps = job.steps;
  const stepNames = steps.map((step) => {
    if (!step.name) throw new Error("nightly rehearsal: a workflow step has no name");
    return step.name;
  });
  assertNightlyStepClassification(stepNames);
  const knownStepIds = new Set<string>();
  for (const step of steps) if (step.id) knownStepIds.add(step.id);

  const baseDir = await mkdtemp(join(tmpdir(), "jumi-nightly-rehearsal-"));
  const runnerTemp = join(baseDir, "runner-temp");
  const homeDir = join(baseDir, "home");
  await mkdir(runnerTemp, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  const { root: syntheticRoot, headSha } = await createSyntheticRepo(baseDir);

  const reviewerBody = rehearsalManifestBody("reviewer");
  const workerBody = rehearsalManifestBody("worker");
  const reviewerDigest = digestOfBody(reviewerBody);
  const workerDigest = digestOfBody(workerBody);
  const reviewerImage = "ghcr.io/jumi-ai/jumi-reviewer";
  const workerImage = "ghcr.io/jumi-ai/jumi-worker";

  const remote = createFakeReleaseRemote();
  const candidateVersion = `v1.0.0-1-g${headSha.slice(0, 12)}`;
  remote.statuses.set(headSha, [
    {
      context: CANDIDATE_STATUS_CONTEXTS.reviewer,
      state: "success",
      description: `digest=${reviewerDigest} version=${candidateVersion}`,
    },
    {
      context: CANDIDATE_STATUS_CONTEXTS.worker,
      state: "success",
      description: `digest=${workerDigest} version=${candidateVersion}`,
    },
  ]);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req: Request) => handleFakeReleaseRequest(remote, req),
  });
  const fakeBase = `http://127.0.0.1:${server.port}`;

  const stubBinDir = join(baseDir, "stub-bin");
  await mkdir(stubBinDir, { recursive: true });
  const stubPath = join(stubBinDir, "docker");
  await writeFile(stubPath, DOCKER_STUB_SOURCE);
  await chmod(stubPath, 0o755);
  const dockerLogFile = join(baseDir, "docker-calls.jsonl");
  const dockerHome = join(baseDir, "docker-home");
  const dockerTmp = join(baseDir, "docker-tmp");
  const dockerWork = join(baseDir, "docker-work");
  for (const dir of [dockerHome, dockerTmp, dockerWork]) await mkdir(dir, { recursive: true });
  const dockerConfigPath = join(baseDir, "docker-config.json");
  await writeFile(
    dockerConfigPath,
    JSON.stringify({
      appRoot: syntheticRoot,
      spec: { failures: input.failures },
      home: dockerHome,
      tmp: dockerTmp,
      work: dockerWork,
      logFile: dockerLogFile,
    })
  );

  const cleanup = async (): Promise<void> => {
    server.stop(true);
    await rm(baseDir, { recursive: true, force: true });
  };

  try {
    const vars: Record<string, string> = {
      EVAL_BUDGET_USD: "",
      RELEASE_OVERRIDE_ACTORS: "kirmanak",
      JUMI_AI_RELEASES_APP_ID: "123456",
    };
    const secrets: Record<string, string> = {
      GITHUB_TOKEN: "rehearsal-token",
      OPENCODE_API_KEY: "rehearsal-go-key",
      JUMI_AI_RELEASES_PRIVATE_KEY: "rehearsal-private-key",
    };
    const github: Record<string, unknown> = {
      repository: "jumi-ai/jumi",
      api_url: fakeBase,
      actor: input.actor,
      actor_id: "1",
      server_url: "https://github.com",
      run_id: "42",
      run_attempt: "1",
      sha: headSha,
      ref: "refs/heads/main",
      event: { sender: { type: input.actorType } },
    };
    const inputs: Record<string, string | boolean> = {
      skip_evals: input.skipEvals,
      reason: input.reason,
    };
    const stepOutputs = new Map<string, Map<string, string>>();
    const executedStepIds = new Set<string>();
    let jobFailed = false;

    const makeCtx = (stepName: string, env: Record<string, string>): ExprContext => ({
      stepName,
      github,
      vars,
      secrets,
      inputs,
      env,
      runnerTemp,
      stepOutputs,
      executedStepIds,
      knownStepIds,
      jobFailed,
    });

    // Job-level env and `if:` (the repository guard).
    const jobEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(job.env ?? {})) {
      jobEnv[key] =
        typeof value === "string" ? substituteExpressions(value, makeCtx("job nightly", jobEnv)) : String(value);
    }
    if (job.if !== undefined) {
      const jobIf = typeof job.if === "string" ? job.if : String(job.if);
      const verdict = evaluateCondition(jobIf, makeCtx("job nightly", jobEnv));
      if (!verdict) throw new Error(`nightly rehearsal: job condition "${jobIf}" is false for jumi-ai/jumi`);
    }
    // Seed the GHCR source manifests under whatever image names the
    // workflow's job env declares, at the tested digests.
    seedManifest(remote, jobEnv.REVIEWER_IMAGE ?? reviewerImage, reviewerDigest, reviewerBody);
    seedManifest(remote, jobEnv.WORKER_IMAGE ?? workerImage, workerDigest, workerBody);

    const accumulatedEnv: Record<string, string> = { ...jobEnv };
    const githubEnvFile = join(runnerTemp, "github-env.txt");
    await writeFile(githubEnvFile, "");
    const scriptDir = join(runnerTemp, "step-scripts");
    await mkdir(scriptDir, { recursive: true });

    const results: RehearsalStepResult[] = [];
    let stepIndex = 0;
    for (const step of steps) {
      const name = step.name as string;
      stepIndex++;
      if (!(RELEASE_PATH_STEP_NAMES as readonly string[]).includes(name)) {
        results.push({
          name,
          id: step.id,
          status: "skipped",
          stdout: "",
          stderr: `out of scope: ${OUT_OF_SCOPE_STEP_REASONS[name]}`,
        });
        continue;
      }
      const ctxForEnv = makeCtx(name, { ...accumulatedEnv });
      if (step.if !== undefined) {
        const condition = typeof step.if === "string" ? step.if : String(step.if);
        if (!evaluateCondition(condition, ctxForEnv)) {
          results.push({ name, id: step.id, status: "skipped", stdout: "", stderr: `if: ${condition}` });
          continue;
        }
      } else if (jobFailed) {
        results.push({ name, id: step.id, status: "skipped", stdout: "", stderr: "a prior step failed" });
        continue;
      }

      const stepEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(step.env ?? {})) {
        stepEnv[key] = typeof value === "string" ? substituteExpressions(value, ctxForEnv) : String(value);
      }

      if (step.uses) {
        if (name !== "Upload the verdict record for this run attempt" || !/upload-artifact/.test(step.uses)) {
          throw new Error(`nightly rehearsal: step "${name}" uses "${step.uses}", which the rehearsal does not handle`);
        }
        const artifactName = substituteExpressions(String(step.with?.name ?? ""), ctxForEnv);
        const artifactPath = substituteExpressions(String(step.with?.path ?? ""), ctxForEnv);
        if (!artifactName || !artifactPath) {
          throw new Error(`nightly rehearsal: step "${name}" upload needs a name and a path after substitution`);
        }
        let content: string;
        try {
          content = await readFile(resolve(artifactPath), "utf8");
        } catch {
          throw new Error(`nightly rehearsal: step "${name}": verdict artifact path "${artifactPath}" does not exist`);
        }
        remote.uploadedArtifacts.set(artifactName, content);
        if (step.id) executedStepIds.add(step.id);
        results.push({ name, id: step.id, status: "ran", exitCode: 0, stdout: `uploaded ${artifactName}`, stderr: "" });
        continue;
      }
      if (!step.run) {
        throw new Error(`nightly rehearsal: step "${name}" has neither run nor a handled uses`);
      }

      const outputFile = join(runnerTemp, `github-output-${stepIndex}.txt`);
      await writeFile(outputFile, "");
      const script = substituteExpressions(step.run, ctxForEnv);
      const scriptFile = join(scriptDir, `step-${stepIndex}.sh`);
      await writeFile(scriptFile, script.endsWith("\n") ? script : `${script}\n`);
      const cwd = step["working-directory"] ? resolve(syntheticRoot, step["working-directory"]) : syntheticRoot;
      const env: Record<string, string> = {
        PATH: `${stubBinDir}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
        HOME: homeDir,
        TMPDIR: runnerTemp,
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: outputFile,
        GITHUB_ENV: githubEnvFile,
        GITHUB_WORKSPACE: syntheticRoot,
        GITHUB_SHA: headSha,
        GITHUB_REF: "refs/heads/main",
        GITHUB_REF_NAME: "main",
        GITHUB_REPOSITORY: "jumi-ai/jumi",
        // The existing GHCR redirect, set in the rehearsal environment
        // only; the workflow itself never sets it.
        GHCR_API_URL: fakeBase,
        JUMI_REHEARSAL_DOCKER_CONFIG: dockerConfigPath,
        CI: "true",
        ...jobEnv,
        ...stepEnv,
      };
      const proc = Bun.spawn(["bash", "--noprofile", "--norc", "-eo", "pipefail", scriptFile], {
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      const outputs = parseOutputFile(await readFile(outputFile, "utf8").catch(() => ""));
      if (step.id) {
        stepOutputs.set(step.id, outputs);
        executedStepIds.add(step.id);
      }
      const envAdditions = parseOutputFile(await readFile(githubEnvFile, "utf8").catch(() => ""));
      for (const [key, value] of envAdditions) accumulatedEnv[key] = value;
      const failed = exitCode !== 0;
      if (failed && step["continue-on-error"] !== true) jobFailed = true;
      results.push({
        name,
        id: step.id,
        status: failed ? "failed" : "ran",
        exitCode,
        stdout: capOutput(stdout),
        stderr: capOutput(stderr),
      });
    }

    const stepOutputsRecord: Record<string, Record<string, string>> = {};
    for (const [id, outputs] of stepOutputs) stepOutputsRecord[id] = Object.fromEntries(outputs);
    let verdictRecord: Record<string, unknown> | null = null;
    const verdictContent = remote.uploadedArtifacts.get("jumi-nightly-verdict-42-1");
    if (verdictContent) verdictRecord = JSON.parse(verdictContent) as Record<string, unknown>;
    const gateOutputs = stepOutputsRecord.gate ?? {};
    return {
      remote,
      steps: results,
      stepOutputs: stepOutputsRecord,
      dockerCalls: await readDockerCalls(dockerLogFile),
      reviewerDigest,
      workerDigest,
      targetSha: gateOutputs["target-sha"] ?? headSha,
      version: gateOutputs.version ?? "",
      verdictRecord,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
