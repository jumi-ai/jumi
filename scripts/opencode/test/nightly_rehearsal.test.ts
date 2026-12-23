/**
 * Nightly release rehearsal (jumi#1486): the three offline nights over
 * the workflow's own shell. See `test/fakes/nightly_rehearsal.ts` for
 * the runner; this file only supplies scenarios and assertions.
 */

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { evalRehearsalSpecFromEnv, rehearsalVerdict } from "../src/eval_rehearsal.ts";
import { parseReleaseTagTuple } from "../src/release_publication.ts";
import { listWorkerEvalFixtures } from "../src/worker_eval.ts";
import {
  assertNightlyStepClassification,
  type NightlyRehearsalResult,
  OUT_OF_SCOPE_STEP_REASONS,
  RELEASE_PATH_STEP_NAMES,
  rehearsalStep,
  runNightlyRehearsal,
} from "./fakes/nightly_rehearsal.ts";
import { digestOfBody, repositoryOfImage } from "./fakes/release_remote.ts";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const REVIEWER_IMAGE = "ghcr.io/jumi-ai/jumi-reviewer";
const WORKER_IMAGE = "ghcr.io/jumi-ai/jumi-worker";

function manifestDigest(result: NightlyRehearsalResult, image: string, ref: string): string {
  const entry = result.remote.manifests.get(`${repositoryOfImage(image)}@${ref}`);
  if (!entry) throw new Error(`no manifest for ${image}@${ref}`);
  return digestOfBody(entry.body);
}

/** The publication order every publishing night must show on the fake remote. */
function expectPublished(result: NightlyRehearsalResult): void {
  expect(result.version).toBe("v1.0.1");
  const events = result.remote.events;
  const indexOf = (kind: string, detailIncludes: string): number =>
    events.findIndex((event) => event.kind === kind && event.detail.includes(detailIncludes));
  const tagRef = indexOf("tag-ref", result.version);
  const reviewerVersion = indexOf("manifest-put", `${repositoryOfImage(REVIEWER_IMAGE)}@${result.version}`);
  const workerVersion = indexOf("manifest-put", `${repositoryOfImage(WORKER_IMAGE)}@${result.version}`);
  const release = indexOf("release-created", result.version);
  const reviewerLatest = indexOf("manifest-put", `${repositoryOfImage(REVIEWER_IMAGE)}@latest`);
  const workerLatest = indexOf("manifest-put", `${repositoryOfImage(WORKER_IMAGE)}@latest`);
  for (const index of [tagRef, reviewerVersion, workerVersion, release, reviewerLatest, workerLatest]) {
    expect(index).toBeGreaterThan(-1);
  }
  // Tag reserved first, then both version refs, then the Release, and
  // `latest` moves last.
  expect(tagRef).toBeLessThan(reviewerVersion);
  expect(tagRef).toBeLessThan(workerVersion);
  expect(Math.max(reviewerVersion, workerVersion)).toBeLessThan(release);
  expect(release).toBeLessThan(Math.min(reviewerLatest, workerLatest));
  // Both version refs (and `latest`) point at exactly the tested digests.
  expect(manifestDigest(result, REVIEWER_IMAGE, result.version)).toBe(result.reviewerDigest);
  expect(manifestDigest(result, WORKER_IMAGE, result.version)).toBe(result.workerDigest);
  expect(manifestDigest(result, REVIEWER_IMAGE, "latest")).toBe(result.reviewerDigest);
  expect(manifestDigest(result, WORKER_IMAGE, "latest")).toBe(result.workerDigest);
  // The reserved tag carries the bound tuple; the Release notes carry both digests.
  const ref = result.remote.refs.get(result.version);
  expect(ref).toBeDefined();
  const tuple = parseReleaseTagTuple(result.remote.tagMessages.get(ref?.sha ?? "") ?? "");
  expect(tuple).toMatchObject({
    version: result.version,
    sha: result.targetSha,
    reviewerDigest: result.reviewerDigest,
    workerDigest: result.workerDigest,
    runId: "42",
    attempt: "1",
  });
  const published = result.remote.releases.get(result.version);
  expect(published?.body).toContain(result.reviewerDigest);
  expect(published?.body).toContain(result.workerDigest);
}

describe("eval rehearsal seam", () => {
  test("inactive without the env var, fail-closed when the named spec is unreadable, and maps listed trials to fail", () => {
    expect(evalRehearsalSpecFromEnv({})).toBeUndefined();
    expect(() => evalRehearsalSpecFromEnv({ JUMI_EVAL_REHEARSAL_SPEC: "/nonexistent/spec.json" })).toThrow(
      "unreadable"
    );
    const spec = { failures: [{ caseKey: "worker/greet-shout/single", trials: [2, 3] }] };
    expect(rehearsalVerdict(spec, "worker/greet-shout/single", 1)).toBe("pass");
    expect(rehearsalVerdict(spec, "worker/greet-shout/single", 2)).toBe("fail");
    expect(rehearsalVerdict(spec, "worker/greet-shout/single", 3)).toBe("fail");
    expect(rehearsalVerdict(spec, "worker/median-fix/single", 2)).toBe("pass");
  });
});

describe("nightly workflow rehearsal classification", () => {
  test("every step is release-path or declared out of scope, and GHCR is redirected only by the rehearsal", async () => {
    const workflowPath = join(repoRoot, ".github", "workflows", "jumi-nightly-release.yml");
    const text = await readFile(workflowPath, "utf8");
    const doc = Bun.YAML.parse(text) as { jobs?: Record<string, { steps?: Array<{ name?: string }> }> };
    const names = (doc.jobs?.nightly?.steps ?? []).map((step) => step.name ?? "");
    expect(() => assertNightlyStepClassification(names)).not.toThrow();
    // The declared sets match the workflow exactly, in workflow order.
    expect(names.filter((name) => (RELEASE_PATH_STEP_NAMES as readonly string[]).includes(name))).toEqual([
      ...RELEASE_PATH_STEP_NAMES,
    ]);
    expect(names.filter((name) => name in OUT_OF_SCOPE_STEP_REASONS)).toEqual(Object.keys(OUT_OF_SCOPE_STEP_REASONS));
    // The workflow must not redirect GHCR itself; only the rehearsal env does.
    expect(text).not.toContain("GHCR_API_URL");
  });
});

describe("nightly release rehearsal", () => {
  test("a passing night publishes: tag first, then both version refs, then the Release, and latest last", async () => {
    const result = await runNightlyRehearsal({
      skipEvals: false,
      reason: "",
      actor: "kirmanak",
      actorType: "User",
      failures: [],
    });
    try {
      for (const name of [
        "Resolve HEAD, releasable target, version, and candidates",
        "Run Pi evals in the tested images and decide",
        "Recheck the bound tuple before storing the verdict record",
        "Store the passing verdict record",
        "Upload the verdict record for this run attempt",
        "Publish the release and promote the tested digests",
      ]) {
        rehearsalStep(result, name);
      }
      expect(result.stepOutputs.gate?.decision).toBe("eval");
      expect(result.stepOutputs.eval?.outcome).toBe("pass");
      expect(result.stepOutputs.eval?.reason).toBe("all-pass");
      expect(result.stepOutputs.eval?.["worker-exit"]).toBe("0");
      expect(result.stepOutputs.eval?.["review-exit"]).toBe("0");
      expect(result.verdictRecord).toMatchObject({
        outcome: "pass",
        tuple: {
          version: "v1.0.1",
          sha: result.targetSha,
          reviewerDigest: result.reviewerDigest,
          workerDigest: result.workerDigest,
        },
      });
      // Both eval containers ran the tested digests by digest ref,
      // with only the workflow-declared `-e` variables (never the
      // GitHub token or the GHCR redirect) inside.
      expect(result.dockerCalls.length).toBe(2);
      const [workerCall, reviewerCall] = result.dockerCalls;
      expect(workerCall?.image).toBe(`${WORKER_IMAGE}@${result.workerDigest}`);
      expect(reviewerCall?.image).toBe(`${REVIEWER_IMAGE}@${result.reviewerDigest}`);
      for (const call of result.dockerCalls) {
        expect(call.envNames).toContain("OPENCODE_API_KEY");
        expect(call.envNames).toContain("FORGE");
        expect(call.envNames).toContain("JUMI_PI_PROFILES_FILE");
        expect(call.envNames).toContain("JUMI_PI_ALLOWED_ROUTES");
        expect(call.envNames).not.toContain("GITHUB_TOKEN");
        expect(call.envNames).not.toContain("GHCR_API_URL");
        expect(call.containerEnvNames).toContain("OPENCODE_API_KEY");
        expect(call.containerEnvNames).not.toContain("GITHUB_TOKEN");
        expect(call.containerEnvNames).not.toContain("GHCR_API_URL");
        expect(call.containerEnvNames).not.toContain("GITHUB_API_URL");
        expect(call.mounts).toEqual(["/nightly"]);
      }
      expectPublished(result);
    } finally {
      await result.cleanup();
    }
  }, 60_000);

  test("a night with a failed eval case publishes nothing: fail / case-failed after two of three trials fail", async () => {
    const workerFixtures = await listWorkerEvalFixtures();
    const failingFixture = workerFixtures[0];
    if (!failingFixture) throw new Error("expected at least one worker fixture");
    const caseKey = `worker/${failingFixture}/single`;
    const result = await runNightlyRehearsal({
      skipEvals: false,
      reason: "",
      actor: "kirmanak",
      actorType: "User",
      failures: [{ caseKey, trials: [2, 3] }],
    });
    try {
      rehearsalStep(result, "Resolve HEAD, releasable target, version, and candidates");
      rehearsalStep(result, "Run Pi evals in the tested images and decide");
      expect(result.stepOutputs.gate?.decision).toBe("eval");
      expect(result.stepOutputs.eval?.outcome).toBe("fail");
      expect(result.stepOutputs.eval?.reason).toBe("case-failed");
      const artifactDir = result.stepOutputs.gate?.["artifact-dir"] ?? "";
      const evaluation = JSON.parse(await readFile(join(artifactDir, "evaluate.json"), "utf8")) as {
        outcome: string;
        reasonCategory: string;
        cases: Array<{ caseKey: string; passes: number; total: number; passed: boolean }>;
      };
      expect(evaluation.outcome).toBe("fail");
      expect(evaluation.reasonCategory).toBe("case-failed");
      expect(evaluation.cases).toContainEqual({ caseKey, passes: 1, total: 3, passed: false });
      for (const name of [
        "Recheck the bound tuple before storing the verdict record",
        "Store the passing verdict record",
        "Upload the verdict record for this run attempt",
        "Publish the release and promote the tested digests",
      ]) {
        expect(result.steps.find((step) => step.name === name)?.status).toBe("skipped");
      }
      expect(result.verdictRecord).toBeNull();
      expect(result.remote.events).toEqual([]);
      expect(result.remote.refs.size).toBe(0);
      expect(result.remote.releases.size).toBe(0);
      // Only the two seeded source manifests exist: no version ref, no latest move.
      expect(result.remote.manifests.size).toBe(2);
    } finally {
      await result.cleanup();
    }
  }, 60_000);

  test("an authorized eval skip publishes the same target without running the evals", async () => {
    const result = await runNightlyRehearsal({
      skipEvals: true,
      reason: "rehearsal override",
      actor: "kirmanak",
      actorType: "User",
      failures: [],
    });
    try {
      rehearsalStep(result, "Resolve HEAD, releasable target, version, and candidates");
      rehearsalStep(result, "Validate eval-skip override");
      rehearsalStep(result, "Publish the release and promote the tested digests");
      expect(result.stepOutputs.override?.skipped).toBe("true");
      expect(result.steps.find((step) => step.name === "Run Pi evals in the tested images and decide")?.status).toBe(
        "skipped"
      );
      expect(result.dockerCalls).toEqual([]);
      expect(result.verdictRecord).toMatchObject({
        outcome: "override",
        tuple: {
          version: "v1.0.1",
          sha: result.targetSha,
          reviewerDigest: result.reviewerDigest,
          workerDigest: result.workerDigest,
          overrideActor: "kirmanak",
          overrideReason: "rehearsal override",
        },
      });
      expectPublished(result);
    } finally {
      await result.cleanup();
    }
  }, 60_000);
});
