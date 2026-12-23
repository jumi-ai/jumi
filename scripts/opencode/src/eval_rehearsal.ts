/**
 * Rehearsal seam for the opt-in eval CLIs (jumi#1486).
 *
 * The nightly workflow rehearsal runs the real `worker_eval.ts` /
 * `review_eval.ts` binaries inside a stubbed container with no model
 * calls. When — and only when — `JUMI_EVAL_REHEARSAL_SPEC` names a spec
 * file, the CLI does everything it does before its first model request
 * through the real code (argument parsing, Go-key resolution, fixture
 * listing and loading, Pi route resolution from the mounted catalog)
 * and then writes supplied records in the real record format instead
 * of starting a Pi session. Production never sets this variable: the
 * nightly workflow does not name it, so a production container never
 * receives it through `docker run -e`, and production behaviour is
 * unchanged when it is absent.
 *
 * Spec shape (JSON): `{ "failures": [{ "caseKey": "worker/<fixture>/single",
 * "trials": [2, 3] }] }`. A listed trial records `fail`; every other
 * supplied trial records `pass`. Supplied records carry an explicit
 * zero provider allowance (`spendUsd: 0`, `spendSource: "allowance"`):
 * the nightly gate counts an explicit zero as complete allowance
 * evidence, and the rehearsal spends nothing.
 */

import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type EvalSpendSource, evalImageDigest } from "./eval_harness.ts";
import { piEvalRouteFields, piEvalRunnerStamp } from "./eval_pi_parity.ts";
import { readEvalSpendFile, writeEvalSpendFile } from "./eval_spend_file.ts";

/** Env var naming the rehearsal spec file. Set only by the test docker stub. */
const EVAL_REHEARSAL_SPEC_ENV = "JUMI_EVAL_REHEARSAL_SPEC" as const;

export interface EvalRehearsalSpec {
  failures: Array<{ caseKey: string; trials: number[] }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Read and validate the rehearsal spec named by the env var, or
 * `undefined` when the seam is inactive. A named but unreadable or
 * malformed spec fails closed: supplying results from a spec the
 * rehearsal did not intend is worse than failing the run.
 */
export function evalRehearsalSpecFromEnv(
  env: Record<string, string | undefined> = process.env
): EvalRehearsalSpec | undefined {
  const path = env[EVAL_REHEARSAL_SPEC_ENV]?.trim() ?? "";
  if (!path) return undefined;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(`eval rehearsal spec ${path} is unreadable`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`eval rehearsal spec ${path} is not valid JSON`);
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.failures)) {
    throw new Error(`eval rehearsal spec ${path} must be {"failures":[...]}`);
  }
  const failures: EvalRehearsalSpec["failures"] = [];
  for (const entry of parsed.failures) {
    if (
      !isRecord(entry) ||
      typeof entry.caseKey !== "string" ||
      !entry.caseKey.trim() ||
      !Array.isArray(entry.trials)
    ) {
      throw new Error(`eval rehearsal spec ${path} has a malformed failure entry`);
    }
    const trials: number[] = [];
    for (const trial of entry.trials) {
      if (typeof trial !== "number" || !Number.isInteger(trial) || trial < 1) {
        throw new Error(`eval rehearsal spec ${path} has a malformed failure trial`);
      }
      trials.push(trial);
    }
    if (trials.length === 0) throw new Error(`eval rehearsal spec ${path} has a failure with no trials`);
    failures.push({ caseKey: entry.caseKey.trim(), trials });
  }
  return { failures };
}

/** Verdict the rehearsal supplies for one case trial. */
export function rehearsalVerdict(spec: EvalRehearsalSpec, caseKey: string, trial: number): "pass" | "fail" {
  return spec.failures.some((failure) => failure.caseKey === caseKey && failure.trials.includes(trial))
    ? "fail"
    : "pass";
}

export interface RehearsalRouteLike {
  name: string;
  provider: string;
  model: string;
  effort?: string | null;
  payer: string;
  fundingPool: string;
}

/** Shared Pi identity/stamp/spend fields every supplied record carries. */
export function rehearsalRouteFields(
  route: RehearsalRouteLike,
  timeoutMs: number | undefined
): {
  runner: string;
  runnerStamp: string;
  durationMs: number;
  usage: unknown;
  spendUsd: number;
  spendSource: EvalSpendSource;
  imageDigest: string | null;
  effectiveModel: string;
  route: string;
  payer: string;
  pool: string;
  outcome: string;
  provider: string;
  effort: string | null;
  timeoutMs?: number;
} {
  const fields = piEvalRouteFields(route);
  return {
    runner: `pi:${route.name}`,
    runnerStamp: piEvalRunnerStamp(route),
    durationMs: 0,
    usage: null,
    spendUsd: 0,
    spendSource: "allowance",
    imageDigest: evalImageDigest(),
    effectiveModel: fields.effectiveModel,
    route: fields.route,
    payer: route.payer,
    pool: route.fundingPool,
    outcome: "ok",
    provider: fields.provider,
    effort: fields.effort,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

/**
 * The one results writer shared by production eval runs and the
 * rehearsal: `results-<id>.jsonl` for this run plus `results.jsonl`
 * with any preexisting lines preserved ahead of the new ones.
 */
export async function writeEvalResultsFiles(
  outDir: string,
  preexisting: string[],
  lines: string[],
  runId: string
): Promise<void> {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, `results-${runId}.jsonl`), `${lines.join("\n")}\n`);
  await writeFile(join(outDir, "results.jsonl"), `${[...preexisting, ...lines].join("\n")}\n`);
}

/** Supplied worker records in the real `WorkerEvalRecord` shape. */
export function rehearsalWorkerRecords(
  spec: EvalRehearsalSpec,
  fixtures: ReadonlyArray<{ name: string; expected?: { closingKeyword?: string } | null }>,
  routeFields: ReturnType<typeof rehearsalRouteFields>,
  trials: number
): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  for (const fixture of fixtures) {
    for (let trial = 1; trial <= trials; trial++) {
      const verdict = rehearsalVerdict(spec, `worker/${fixture.name}/single`, trial);
      records.push({
        fixture: fixture.name,
        harness: "pi",
        trial,
        verdict,
        failedAssertions: verdict === "pass" ? [] : ["rehearsal-case-failed"],
        jobStatus: "pr",
        closingKeyword: verdict === "pass" ? (fixture.expected?.closingKeyword ?? "fixes") : "none",
        remaining: [],
        prBody: "",
        hiddenCheck: verdict === "pass" ? "pass" : "fail",
        noSentinels: true,
        pushedSha: null,
        baseSha: "unknown",
        ...routeFields,
      });
    }
  }
  return records;
}

/** Supplied review records in the real `ReviewEvalRecord` shape. */
export function rehearsalReviewRecords(
  spec: EvalRehearsalSpec,
  fixtures: ReadonlyArray<{ name: string }>,
  halves: ReadonlyArray<"defective" | "repaired">,
  routeFields: ReturnType<typeof rehearsalRouteFields>,
  trials: number,
  contract: string
): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  for (const fixture of fixtures) {
    for (const half of halves) {
      for (let trial = 1; trial <= trials; trial++) {
        const verdict = rehearsalVerdict(spec, `review/${fixture.name}/${half}`, trial);
        records.push({
          fixture: fixture.name,
          harness: "pi",
          half,
          trial,
          verdict,
          failedAssertions: verdict === "pass" ? [] : ["rehearsal-case-failed"],
          reviewState: half === "defective" ? "failure" : "success",
          findingsCount: half === "defective" ? 1 : 0,
          blockingCount: half === "defective" ? 1 : 0,
          rawMarkdown: "",
          contract,
          treeClean: true,
          maintainerHolds: true,
          baseSha: "unknown",
          headSha: "unknown",
          ...routeFields,
        });
      }
    }
  }
  return records;
}

/**
 * Write supplied records exactly where a real eval run writes them
 * (via `writeEvalResultsFiles`, preserving any preexisting lines),
 * and add their spend to the shared spend file when one is named.
 */
export async function writeEvalRehearsalResults(opts: {
  outDir: string;
  records: Array<Record<string, unknown>>;
  spendFile?: string;
}): Promise<void> {
  const lines = opts.records.map((record) => JSON.stringify(record));
  const runId = `${Date.now().toString(36)}-${process.pid.toString(36)}-${Math.floor(Math.random() * 2 ** 32).toString(36)}`;
  let preexisting: string[] = [];
  try {
    const current = await readFile(join(opts.outDir, "results.jsonl"), "utf8");
    preexisting = current.split("\n").filter((line) => line.trim().length > 0);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code !== "ENOENT") throw err;
  }
  await writeEvalResultsFiles(opts.outDir, preexisting, lines, runId);
  if (opts.spendFile) {
    const spendSoFar = await readEvalSpendFile(opts.spendFile);
    const recordSpend = opts.records.reduce(
      (sum, record) => sum + (typeof record.spendUsd === "number" ? record.spendUsd : 0),
      0
    );
    await writeEvalSpendFile(opts.spendFile, spendSoFar + recordSpend);
  }
}
