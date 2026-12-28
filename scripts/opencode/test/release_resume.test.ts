import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { buildNightlyVerdictRecord, type NightlyVerdictRecord } from "../src/nightly_verdict.ts";
import { candidateDetail, type ReleaseCandidateInfo, type ReleaseEnumeration } from "../src/partial_release.ts";
import type { ReleaseTagTuple } from "../src/release_receipt.ts";
import { type ReconcileDeps, reconcileReleases, reconcileRemoteReleases } from "../src/release_resume.ts";
import { SafeDetailError, safeDetailFromError } from "../src/safe_detail.ts";

const sha = "c".repeat(40);
const reviewerDigest = `sha256:${"a".repeat(64)}`;
const workerDigest = `sha256:${"b".repeat(64)}`;

function tupleFor(version: string, runId: string): ReleaseTagTuple {
  return { version, sha, reviewerDigest, workerDigest, runId, attempt: "1" };
}

function candidateFor(version: string, runId: string): ReleaseCandidateInfo {
  return {
    version,
    sha,
    tuple: tupleFor(version, runId),
    published: false,
    missingSteps: ["5 create GitHub Release"],
    conflicts: [],
  };
}

interface StubOverrides {
  enumeration?: ReleaseEnumeration;
  verdicts?: Map<string, NightlyVerdictRecord | null>;
  finishResults?: Map<string, "finished" | "conflict" | "failed">;
  finishDetails?: Map<string, string>;
  legacy?:
    | { kind: "clear"; movedSides: string[] }
    | { kind: "hold"; detail: string }
    | { kind: "unknown"; detail: string };
}

/** Stub deps recording every finish/repair call, so ordering and stop-at-first-hold are observable. */
function stubDeps(overrides: StubOverrides = {}) {
  const finished: string[] = [];
  const finishSelections: Array<string | null> = [];
  const repaired: string[] = [];
  const enumeration: ReleaseEnumeration = overrides.enumeration ?? {
    kind: "ok",
    candidates: [candidateFor("v1.0.1", "42"), candidateFor("v1.0.2", "43")],
    newestPublishedRelease: null,
    highestPublished: null,
  };
  const defaultVerdict = (tuple: ReleaseTagTuple): NightlyVerdictRecord =>
    buildNightlyVerdictRecord({ ...tuple, outcome: tuple.overrideActor ? "override" : "pass" });
  const deps: ReconcileDeps = {
    repoFullName: "jumi-ai/jumi",
    enumerate: async () => enumeration,
    defaultBranch: async () => ({ kind: "ok", branch: "main" }),
    runAttempt: async (tuple) => ({
      kind: "ok",
      run: {
        runId: tuple.runId,
        attempt: tuple.attempt,
        workflowPath: ".github/workflows/jumi-nightly-release.yml",
        headBranch: "main",
        headRepositoryFullName: "jumi-ai/jumi",
      },
    }),
    verdict: async (tuple) => {
      const key = tuple.version;
      if (overrides.verdicts?.has(key)) {
        const record = overrides.verdicts.get(key) ?? null;
        return record ? { kind: "ok", record } : { kind: "missing", detail: "no artifact" };
      }
      return { kind: "ok", record: defaultVerdict(tuple) };
    },
    finish: async (tuple, selection) => {
      finished.push(tuple.version);
      finishSelections.push(selection?.highestPublishedVersionAtSelection ?? null);
      const result = overrides.finishResults?.get(tuple.version) ?? "finished";
      if (result === "finished") return { kind: "finished" };
      return {
        kind: result,
        detail: overrides.finishDetails?.get(tuple.version) ?? `${result} detail for ${tuple.version}`,
      };
    },
    repairLegacyLatest: async (version) => {
      repaired.push(version);
      return overrides.legacy ?? { kind: "clear", movedSides: [] };
    },
  };
  return { deps, finished, finishSelections, repaired };
}

describe("safeDetailFromError classification", () => {
  test("a tagged producer error survives verbatim; an arbitrary caught error collapses", () => {
    // A producer wording under no consumer-side heading survives
    // because the producer tagged it SafeDetailError, not because a
    // consumer-side list recognised its opening words — a wording
    // change in any publication module needs no edit here.
    const tagged = "brand-new producer wording for v1.0.1: frobnicate stalled";
    expect(safeDetailFromError(new SafeDetailError(tagged))).toBe(tagged);
    // Arbitrary caught errors are the single untrusted boundary:
    // unstructured text, raw SyntaxErrors quoting a remote body, and
    // non-Error throws all collapse to a byte count.
    const hostile = "<html>502 @evil $(touch pwned)</html>";
    const caught: unknown[] = [
      new Error(`some random finish wibble ${hostile}`),
      new SyntaxError(`Unexpected token '<', "${hostile}" is not valid JSON`),
      `raw remote string ${hostile}`,
    ];
    for (const error of caught) {
      const detail = safeDetailFromError(error);
      expect(detail).toMatch(/^publication step failed \(\d+ bytes\)$/);
      expect(detail).not.toContain("wibble");
      expect(detail).not.toContain("<html>");
      expect(detail).not.toContain("@evil");
      expect(detail).not.toContain("touch");
      expect(detail).not.toContain("Unexpected");
    }
  });
});

describe("reconcileReleases ordering and holds", () => {
  test("proven candidates finish in ascending order", async () => {
    const { deps, finished } = stubDeps();
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("clear");
    expect(finished).toEqual(["v1.0.1", "v1.0.2"]);
    if (outcome.kind !== "clear") throw new Error("expected clear");
    expect(outcome.resumed.map((entry) => entry.version)).toEqual(["v1.0.1", "v1.0.2"]);
  });

  test("each finish receives the selection list's highest published version", async () => {
    const { deps, finished, finishSelections } = stubDeps({
      enumeration: {
        kind: "ok",
        candidates: [candidateFor("v1.0.1", "42")],
        newestPublishedRelease: "v1.0.2",
        highestPublished: { version: "v1.0.2", sha, tuple: tupleFor("v1.0.2", "43") },
      },
    });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("clear");
    expect(finished).toEqual(["v1.0.1"]);
    expect(finishSelections).toEqual(["v1.0.2"]);
  });

  test("the first unproven candidate stops the walk: later proven ones are never finished", async () => {
    const { deps, finished } = stubDeps({ verdicts: new Map([["v1.0.1", null]]) });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("hold");
    expect(finished).toEqual([]);
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.heldVersion).toBe("v1.0.1");
    expect(outcome.heldReviewerDigest).toBe(reviewerDigest);
    expect(outcome.heldWorkerDigest).toBe(workerDigest);
    expect(outcome.detail).toContain("unproven");
    expect(outcome.resumed).toEqual([]);
  });

  test("a hold without a candidate tuple reports empty digest fields, never another candidate's digests", async () => {
    const noTuple: ReleaseCandidateInfo = { ...candidateFor("v1.0.1", "42"), tuple: null };
    const { deps, finished } = stubDeps({
      enumeration: {
        kind: "ok",
        candidates: [noTuple, candidateFor("v1.0.2", "43")],
        newestPublishedRelease: null,
        highestPublished: null,
      },
    });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("hold");
    expect(finished).toEqual([]);
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.heldVersion).toBe("v1.0.1");
    expect(outcome.heldReviewerDigest).toBe("");
    expect(outcome.heldWorkerDigest).toBe("");
  });

  test("a hold validates each held digest independently and never echoes an invalid one", async () => {
    const badReviewer: ReleaseTagTuple = {
      ...tupleFor("v1.0.1", "42"),
      reviewerDigest: "<reviewer>@evil",
    };
    const { deps } = stubDeps({
      enumeration: {
        kind: "ok",
        candidates: [{ ...candidateFor("v1.0.1", "42"), tuple: badReviewer }],
        newestPublishedRelease: null,
        highestPublished: null,
      },
      verdicts: new Map([["v1.0.1", null]]),
    });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("hold");
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.heldReviewerDigest).toBe("");
    expect(outcome.heldWorkerDigest).toBe(workerDigest);
    expect(outcome.detail).not.toContain("<reviewer>");
    expect(outcome.detail).not.toContain("@evil");
  });

  test("a legacy stale-latest hold carries no digests because its candidate has no tuple", async () => {
    const { deps } = stubDeps({
      enumeration: {
        kind: "ok",
        candidates: [],
        newestPublishedRelease: "v1.0.1",
        highestPublished: { version: "v1.0.1", sha: "d".repeat(40), tuple: null },
      },
      legacy: { kind: "hold", detail: "reviewer image has no v1.0.1 version ref" },
    });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("hold");
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.heldVersion).toBe("v1.0.1");
    expect(outcome.heldReviewerDigest).toBe("");
    expect(outcome.heldWorkerDigest).toBe("");
  });

  test("an earlier finish is reported when a later candidate holds", async () => {
    const { deps, finished } = stubDeps({ verdicts: new Map([["v1.0.2", null]]) });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("hold");
    expect(finished).toEqual(["v1.0.1"]);
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.heldVersion).toBe("v1.0.2");
    expect(outcome.resumed.map((entry) => entry.version)).toEqual(["v1.0.1"]);
  });

  test("a finish conflict or failure holds at that candidate without touching later ones", async () => {
    const otherDigest = `sha256:${"d".repeat(64)}`;
    // Real fixed-wording producer shapes: the step-3 conflict line the
    // remote finish builds, and a status + byte-length failure.
    const structured: Record<string, string> = {
      conflict:
        `step 3 conflict on reviewer ghcr.io/jumi-ai/jumi-reviewer:v1.0.1: expected ${reviewerDigest}, ` +
        `actual ${otherDigest}; tag v1.0.1 stays reserved, no Release or latest move follows`,
      failed: "GitHub API POST /releases → 502 (57 bytes)",
    };
    for (const kind of ["conflict", "failed"] as const) {
      const { deps, finished } = stubDeps({
        finishResults: new Map([["v1.0.1", kind]]),
        finishDetails: new Map([["v1.0.1", structured[kind]!]]),
      });
      const outcome = await reconcileReleases(deps);
      expect(outcome.kind).toBe("hold");
      expect(finished).toEqual(["v1.0.1"]);
      if (outcome.kind !== "hold") throw new Error("expected hold");
      // Structured fixed-wording details pass through unchanged.
      expect(outcome.detail).toContain(`finish stopped (${kind}): ${structured[kind]}`);
    }
  });

  test("a finish failure carrying a raw remote body is sanitized in the hold detail", async () => {
    const hostile = "<html>502 @evil $(touch pwned)</html>";
    for (const arrow of ["→", "->"] as const) {
      const { deps, finished } = stubDeps({
        finishResults: new Map([["v1.0.1", "failed"]]),
        finishDetails: new Map([["v1.0.1", `GitHub API POST /releases ${arrow} 502: ${hostile}`]]),
      });
      const outcome = await reconcileReleases(deps);
      expect(outcome.kind).toBe("hold");
      expect(finished).toEqual(["v1.0.1"]);
      if (outcome.kind !== "hold") throw new Error("expected hold");
      expect(outcome.detail).toContain("GitHub API POST /releases → 502");
      expect(outcome.detail).toContain(`(${new TextEncoder().encode(hostile).byteLength} bytes)`);
      expect(outcome.detail).not.toContain("<html>");
      expect(outcome.detail).not.toContain("@evil");
      expect(outcome.detail).not.toContain("touch");
    }
  });

  test("unstructured finish text and JSON.parse SyntaxErrors never reach the hold detail", async () => {
    const hostile = "<html>502 @evil $(touch pwned)</html>";
    const cases: Array<{ detail: string; collapsed: string }> = [
      // A V8-style SyntaxError quoting the remote body verbatim.
      { detail: `Unexpected token '<', "${hostile}" is not valid JSON`, collapsed: "returned invalid JSON" },
      // A Bun-style SyntaxError from the same bare parse.
      { detail: "JSON Parse error: Unrecognized token '<'", collapsed: "returned invalid JSON" },
      // A recognised template smuggling remote header text after it.
      {
        detail:
          `source manifest bytes do not prove tested digest ${reviewerDigest} ` +
          `(computed ${reviewerDigest}, header ${hostile})`,
        collapsed: "unstructured detail",
      },
      // A hostile prefix riding an HTTP-body detail.
      { detail: `${hostile} → 502: ${hostile}`, collapsed: "remote request → 502" },
    ];
    for (const { detail, collapsed } of cases) {
      const { deps, finished } = stubDeps({
        finishResults: new Map([["v1.0.1", "failed"]]),
        finishDetails: new Map([["v1.0.1", detail]]),
      });
      const outcome = await reconcileReleases(deps);
      expect(outcome.kind).toBe("hold");
      expect(finished).toEqual(["v1.0.1"]);
      if (outcome.kind !== "hold") throw new Error("expected hold");
      expect(outcome.detail).toContain(collapsed);
      expect(outcome.detail).not.toContain("<html>");
      expect(outcome.detail).not.toContain("@evil");
      expect(outcome.detail).not.toContain("touch");
      expect(outcome.detail).not.toContain("wibble");
      expect(outcome.detail).not.toContain("Unexpected");
      expect(outcome.detail).not.toContain("Unrecognized");
    }
  });

  test("markup riding a known producer phrase never reaches the hold detail", async () => {
    // The forge object.sha echo must not ride a recognised template
    // (`publication readback mismatch: ... resolves to <sha>`) into the
    // rolling issue. Producers validate their echoes at the source and
    // tag their failures `SafeDetailError`; the sanitizer backstop
    // checks only the remote-text marker class: markup tails collapse
    // to a byte count, while marker-free producer wording passes
    // through with no consumer-side wording list to keep in sync.
    const smuggled: Array<{ detail: string; forbidden: string[] }> = [
      {
        detail: `publication readback mismatch: tag v1.0.1 resolves to <img src=x onerror=alert(1)>, expected gate target ${sha}`,
        forbidden: ["<img", "onerror", "alert"],
      },
      {
        detail: `GitHub tag object ${sha} is missing peeled commit for <script>alert(1)</script>`,
        forbidden: ["<script>", "alert"],
      },
    ];
    for (const { detail, forbidden } of smuggled) {
      const { deps, finished } = stubDeps({
        finishResults: new Map([["v1.0.1", "failed"]]),
        finishDetails: new Map([["v1.0.1", detail]]),
      });
      const outcome = await reconcileReleases(deps);
      expect(outcome.kind).toBe("hold");
      expect(finished).toEqual(["v1.0.1"]);
      if (outcome.kind !== "hold") throw new Error("expected hold");
      expect(outcome.detail).toContain("unstructured detail");
      for (const text of forbidden) expect(outcome.detail).not.toContain(text);
    }
    // The same template with a real 40-hex substitution still passes
    // through unchanged, as does the readback-prefixed missing-object
    // wording a producer emits: both are trusted fixed producer
    // wording, so a producer wording change needs no matching edit
    // here.
    const legitimate = [
      `publication readback mismatch: tag v1.0.1 resolves to ${"d".repeat(40)}, expected gate target ${sha}`,
      "publication readback failed: GitHub ref tags/v1.0.1 is missing object sha",
      "publication readback failed: GitHub ref tags/v1.0.1 is missing a commit/tag object",
    ];
    for (const detail of legitimate) {
      const { deps } = stubDeps({
        finishResults: new Map([["v1.0.1", "failed"]]),
        finishDetails: new Map([["v1.0.1", detail]]),
      });
      const outcome = await reconcileReleases(deps);
      if (outcome.kind !== "hold") throw new Error("expected hold");
      expect(outcome.detail).toContain(`finish stopped (failed): ${detail}`);
    }
  });

  test("hostile forge run fields never reach the hold detail", async () => {
    const hostileRuns: Array<
      Partial<{ workflowPath: string; headBranch: string; headRepositoryFullName: string | null }>
    > = [
      { workflowPath: "<script>@evil" },
      { headBranch: "feat/<b>#x@evil" },
      { headRepositoryFullName: "<evil>@x/y" },
    ];
    for (const hostileRun of hostileRuns) {
      const { deps, finished } = stubDeps();
      deps.runAttempt = async (tuple) => ({
        kind: "ok",
        run: {
          runId: tuple.runId,
          attempt: tuple.attempt,
          workflowPath: ".github/workflows/jumi-nightly-release.yml",
          headBranch: "main",
          headRepositoryFullName: "jumi-ai/jumi",
          ...hostileRun,
        },
      });
      const outcome = await reconcileReleases(deps);
      expect(outcome.kind).toBe("hold");
      expect(finished).toEqual([]);
      if (outcome.kind !== "hold") throw new Error("expected hold");
      expect(outcome.detail).toContain("unproven");
      expect(outcome.detail).not.toContain("<script>");
      expect(outcome.detail).not.toContain("<b>");
      expect(outcome.detail).not.toContain("<evil>");
      expect(outcome.detail).not.toContain("@evil");
      expect(outcome.detail).not.toContain("#x");
    }
  });

  test("a non-numeric tuple run holds before any provenance read, echoing nothing raw", async () => {
    const { deps, finished } = stubDeps({
      enumeration: {
        kind: "ok",
        candidates: [candidateFor("v1.0.1", "42<evil>@x")],
        newestPublishedRelease: null,
        highestPublished: null,
      },
    });
    let branchReads = 0;
    let runReads = 0;
    deps.defaultBranch = async () => {
      branchReads += 1;
      return { kind: "ok", branch: "main" };
    };
    deps.runAttempt = async (tuple) => {
      runReads += 1;
      return {
        kind: "ok",
        run: {
          runId: tuple.runId,
          attempt: tuple.attempt,
          workflowPath: ".github/workflows/jumi-nightly-release.yml",
          headBranch: "main",
          headRepositoryFullName: "jumi-ai/jumi",
        },
      };
    };
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("hold");
    expect(finished).toEqual([]);
    expect(branchReads).toBe(0);
    expect(runReads).toBe(0);
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.detail).toContain("is not a workflow run id + attempt");
    expect(outcome.detail).toContain("run=(invalid)");
    expect(outcome.detail).not.toContain("<evil>");
    expect(outcome.detail).not.toContain("@x");
  });

  test("hostile override tuple fields are validated or dropped in the hold detail", async () => {
    const hostileTuple: ReleaseTagTuple = {
      ...tupleFor("v1.0.1", "42"),
      overrideActor: "<mallory>@evil",
      overrideReason: "<reason>#x`y`",
    };
    const { deps, finished } = stubDeps({
      enumeration: {
        kind: "ok",
        candidates: [{ ...candidateFor("v1.0.1", "42"), tuple: hostileTuple }],
        newestPublishedRelease: null,
        highestPublished: null,
      },
    });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("hold");
    expect(finished).toEqual([]);
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.detail).toContain("overrideActor=(invalid) overrideReason=(present)");
    expect(outcome.detail).toContain("today's override rule");
    expect(outcome.detail).not.toContain("<mallory>");
    expect(outcome.detail).not.toContain("<reason>");
    expect(outcome.detail).not.toContain("@evil");
    expect(outcome.detail).not.toContain("#x");
  });

  test("hostile unreadable-provenance tails are sanitized in the hold detail", async () => {
    const hostile = "<html>502 @evil $(touch pwned)</html>";
    const legs: Array<(deps: ReconcileDeps) => void> = [
      (deps) => {
        deps.defaultBranch = async () => ({ kind: "unknown", detail: `${hostile} -> 502: ${hostile}` });
      },
      (deps) => {
        deps.runAttempt = async () => ({ kind: "unknown", detail: `${hostile} -> 502: ${hostile}` });
      },
      (deps) => {
        deps.verdict = async () => ({ kind: "unknown", detail: `${hostile} -> 502: ${hostile}` });
      },
    ];
    for (const breakLeg of legs) {
      const { deps, finished } = stubDeps();
      breakLeg(deps);
      const outcome = await reconcileReleases(deps);
      expect(outcome.kind).toBe("hold");
      expect(finished).toEqual([]);
      if (outcome.kind !== "hold") throw new Error("expected hold");
      expect(outcome.detail).toContain("provenance unreadable");
      expect(outcome.detail).toContain("remote request");
      expect(outcome.detail).not.toContain("<html>");
      expect(outcome.detail).not.toContain("@evil");
      expect(outcome.detail).not.toContain("touch");
    }
  });

  test("candidateDetail validates every echoed tuple and conflict field", () => {
    const hostile: ReleaseCandidateInfo = {
      version: "v<evil>",
      sha: "<sha>@evil",
      tuple: {
        version: "<version>",
        sha: "<tuple-sha>",
        reviewerDigest: "<reviewer>",
        workerDigest: "<worker>",
        runId: "42<evil>",
        attempt: "<attempt>",
        overrideActor: "<mallory>@evil",
        overrideReason: "<reason>#x",
      },
      published: false,
      missingSteps: ["5 create GitHub Release"],
      conflicts: [
        {
          side: "worker",
          image: "ghcr.io/jumi-ai/jumi-worker",
          expectedDigest: "<expected>",
          actualDigests: ["<actual>"],
        },
      ],
    };
    const detail = candidateDetail(hostile, "<newest>");
    expect(detail).toContain("run=(invalid) attempt=(invalid)");
    expect(detail).toContain("overrideActor=(invalid) overrideReason=(present)");
    expect(detail).not.toContain("<evil>");
    expect(detail).not.toContain("<sha>");
    expect(detail).not.toContain("<mallory>");
    expect(detail).not.toContain("<reason>");
    expect(detail).not.toContain("<expected>");
    expect(detail).not.toContain("<actual>");
    expect(detail).not.toContain("<newest>");
    expect(detail).not.toContain("@evil");
  });

  test("unknown enumeration is inconclusive, never a hold that writes", async () => {
    const { deps, finished } = stubDeps({ enumeration: { kind: "unknown", detail: "tags list 502" } });
    const outcome = await reconcileReleases(deps);
    expect(outcome).toMatchObject({ kind: "unknown", resumed: [] });
    expect(finished).toEqual([]);
  });

  test("a hostile unknown-enumeration detail is sanitized, never echoed", async () => {
    const hostile = "<html>502 @evil $(touch pwned)</html>";
    const { deps, finished } = stubDeps({
      enumeration: { kind: "unknown", detail: `${hostile} -> 502: ${hostile}` },
    });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("unknown");
    expect(finished).toEqual([]);
    expect(outcome.detail).not.toContain("<html>");
    expect(outcome.detail).not.toContain("@evil");
    expect(outcome.detail).not.toContain("touch");
  });

  test("a hostile tuple/tag mismatch echoes neither side raw", async () => {
    const mismatched: ReleaseCandidateInfo = {
      ...candidateFor("v1.0.1", "42"),
      tuple: { ...tupleFor("v1.0.1", "42"), version: "<evil-version>", sha: "<evil-sha>@evil" },
    };
    const { deps, finished } = stubDeps({
      enumeration: { kind: "ok", candidates: [mismatched], newestPublishedRelease: null, highestPublished: null },
    });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("hold");
    expect(finished).toEqual([]);
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.detail).toContain("tuple does not match the tag it rides on");
    expect(outcome.detail).not.toContain("<evil-version>");
    expect(outcome.detail).not.toContain("<evil-sha>");
    expect(outcome.detail).not.toContain("@evil");
  });

  test("a tuple that does not match its tag holds before any provenance read", async () => {
    const mismatched: ReleaseCandidateInfo = {
      ...candidateFor("v1.0.1", "42"),
      tuple: { ...tupleFor("v1.0.1", "42"), sha: "d".repeat(40) },
    };
    const { deps, finished } = stubDeps({
      enumeration: { kind: "ok", candidates: [mismatched], newestPublishedRelease: null, highestPublished: null },
    });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("hold");
    expect(finished).toEqual([]);
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.detail).toContain("tuple does not match the tag");
  });
});

describe("reconcileReleases stale-latest repair", () => {
  const legacyEnumeration = (
    extra: {
      candidates?: ReleaseCandidateInfo[];
      highestPublished?: { version: string; sha: string; tuple: ReleaseTagTuple | null } | null;
    } = {}
  ): ReleaseEnumeration => ({
    kind: "ok",
    candidates: extra.candidates ?? [],
    newestPublishedRelease: "v1.0.1",
    highestPublished: extra.highestPublished ?? { version: "v1.0.1", sha: "d".repeat(40), tuple: null },
  });

  test("a legacy highest release with a stale latest is repaired and reported", async () => {
    const { deps, repaired } = stubDeps({
      enumeration: legacyEnumeration(),
      legacy: { kind: "clear", movedSides: ["reviewer"] },
    });
    const outcome = await reconcileReleases(deps);
    expect(repaired).toEqual(["v1.0.1"]);
    expect(outcome.kind).toBe("clear");
    if (outcome.kind !== "clear") throw new Error("expected clear");
    expect(outcome.resumed).toEqual([{ version: "v1.0.1", sha: "d".repeat(40), latestRepair: true }]);
  });

  test("a resumed newer release supersedes the legacy repair (latest already re-pointed by its finish)", async () => {
    const { deps, repaired } = stubDeps({
      enumeration: legacyEnumeration({ candidates: [candidateFor("v1.0.2", "43")] }),
      legacy: { kind: "clear", movedSides: ["reviewer"] },
    });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("clear");
    expect(repaired).toEqual([]);
  });

  test("a legacy repair hold holds the night at the highest version", async () => {
    const { deps } = stubDeps({
      enumeration: legacyEnumeration(),
      legacy: { kind: "hold", detail: "reviewer image has no v1.0.1 version ref" },
    });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("hold");
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.heldVersion).toBe("v1.0.1");
    expect(outcome.detail).toContain("stale latest");
  });

  test("a hostile legacy-repair hold detail is sanitized in the hold report", async () => {
    const hostile = "<html>502 @evil $(touch pwned)</html>";
    const { deps } = stubDeps({
      enumeration: legacyEnumeration(),
      legacy: { kind: "hold", detail: `${hostile} -> 502: ${hostile}` },
    });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("hold");
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.detail).toContain("stale latest");
    expect(outcome.detail).not.toContain("<html>");
    expect(outcome.detail).not.toContain("@evil");
    expect(outcome.detail).not.toContain("touch");
  });

  test("a legacy repair detail echoing the version after the side is not collapsed", async () => {
    const { deps } = stubDeps({
      enumeration: legacyEnumeration(),
      legacy: {
        kind: "hold",
        detail: "reviewer v1.0.1 version ref does not identify one linux/amd64 digest",
      },
    });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("hold");
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.detail).toContain("reviewer v1.0.1 version ref does not identify one linux/amd64 digest");
    expect(outcome.detail).not.toContain("unstructured detail");
  });

  test("a proven override resumed before a legacy-repair unknown stays in the unknown outcome", async () => {
    // The override reservation (v1.0.1) sits below the highest
    // published legacy release (v1.0.2), so its finish does not
    // supersede the legacy repair. When that repair then comes back
    // `unknown`, the outcome must still carry the already-finished
    // override in `.resumed` (the workflow's comment input) plus the
    // sanitized detail — dropping either would lose the resumed
    // override's comment forever, since later nights no longer list
    // it once its Release exists.
    const overrideTuple: ReleaseTagTuple = {
      ...tupleFor("v1.0.1", "42"),
      overrideActor: "kirmanak",
      overrideReason: "manual override reason",
    };
    const { deps, finished, repaired } = stubDeps({
      enumeration: legacyEnumeration({
        candidates: [{ ...candidateFor("v1.0.1", "42"), tuple: overrideTuple }],
        highestPublished: { version: "v1.0.2", sha: "d".repeat(40), tuple: null },
      }),
      legacy: {
        kind: "unknown",
        detail: "reviewer latest manifest evidence is uncertain: manifest GET -> 502: <html>body</html>",
      },
    });
    const outcome = await reconcileReleases(deps);
    expect(finished).toEqual(["v1.0.1"]);
    expect(repaired).toEqual(["v1.0.2"]);
    expect(outcome.kind).toBe("unknown");
    if (outcome.kind !== "unknown") throw new Error("expected unknown");
    expect(outcome.resumed).toEqual([
      {
        version: "v1.0.1",
        sha,
        override: { actor: "kirmanak", reason: "manual override reason", runId: "42", attempt: "1" },
      },
    ]);
    expect(outcome.detail).toContain("reviewer latest manifest evidence is uncertain: manifest GET → 502");
    expect(outcome.detail).not.toContain("<html>");
  });

  test("a clear tree with a tuple highest release performs no repair", async () => {
    const { deps, repaired } = stubDeps({
      enumeration: legacyEnumeration({ highestPublished: { version: "v1.0.1", sha, tuple: tupleFor("v1.0.1", "42") } }),
    });
    const outcome = await reconcileReleases(deps);
    expect(outcome).toMatchObject({ kind: "clear", resumed: [] });
    expect(repaired).toEqual([]);
  });
});

describe("reconcileRemoteReleases legacy latest repair", () => {
  test("a legacy version ref index with no linux/amd64 child holds with its real detail, not a collapsed byte count", async () => {
    // The reviewer version ref serves an arm64-only index: classifying it
    // is a conflict with no amd64 digests, so the real repair producer
    // reaches its "does not identify one linux/amd64 digest" hold. That
    // wording must survive the hold-detail sanitizer verbatim (it opens
    // with a recognised producer category and carries no markers);
    // collapsing it to a byte count would lose the only actionable
    // reason from the rolling issue.
    const indexBody = JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [
        {
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          digest: `sha256:${"e".repeat(64)}`,
          platform: { os: "linux", architecture: "arm64" },
        },
      ],
    });
    const indexDigest = `sha256:${createHash("sha256").update(indexBody).digest("hex")}`;
    const writes: string[] = [];
    const githubFetch = async (input: string) => {
      const url = String(input);
      if (url.includes("/tags?")) return Response.json([]);
      if (url.includes("/releases?")) return Response.json([{ tag_name: "v1.0.1", draft: false }]);
      return Response.json({ message: "Not Found" }, { status: 404 });
    };
    const ghcrFetch = async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "PUT") writes.push(url);
      if (url.includes("/token?")) return Response.json({ token: "pull-token" });
      if (url.includes("/manifests/v1.0.1")) {
        return new Response(indexBody, {
          status: 200,
          headers: {
            "content-type": "application/vnd.oci.image.index.v1+json",
            "docker-content-digest": indexDigest,
          },
        });
      }
      return Response.json({ errors: [{ code: "MANIFEST_UNKNOWN" }] }, { status: 404 });
    };
    const outcome = await reconcileRemoteReleases({
      apiUrl: "https://api.github.test",
      token: "test-token",
      owner: "jumi-ai",
      repo: "jumi",
      reviewerImage: "ghcr.io/jumi-ai/jumi-reviewer",
      workerImage: "ghcr.io/jumi-ai/jumi-worker",
      githubFetchImpl: githubFetch,
      ghcrFetchImpl: ghcrFetch,
      releaseBodyForTuple: () => "unused",
    });
    expect(outcome.kind).toBe("hold");
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.heldVersion).toBe("v1.0.1");
    expect(outcome.detail).toContain("version ref v1.0.1 does not identify one linux/amd64 digest");
    expect(outcome.detail).not.toContain("unstructured detail");
    expect(writes).toEqual([]);
  });
});
