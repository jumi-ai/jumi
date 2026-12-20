import { describe, expect, test } from "bun:test";
import { buildNightlyVerdictRecord, type NightlyVerdictRecord } from "../src/nightly_verdict.ts";
import type { ReleaseCandidateInfo, ReleaseEnumeration } from "../src/partial_release.ts";
import type { ReleaseTagTuple } from "../src/release_receipt.ts";
import { type ReconcileDeps, reconcileReleases } from "../src/release_resume.ts";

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
    finish: async (tuple) => {
      finished.push(tuple.version);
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
  return { deps, finished, repaired };
}

describe("reconcileReleases ordering and holds", () => {
  test("proven candidates finish in ascending order", async () => {
    const { deps, finished } = stubDeps();
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("clear");
    expect(finished).toEqual(["v1.0.1", "v1.0.2"]);
    if (outcome.kind !== "clear") throw new Error("expected clear");
    expect(outcome.resumed.map((entry) => entry.version)).toEqual(["v1.0.1", "v1.0.2"]);
  });

  test("the first unproven candidate stops the walk: later proven ones are never finished", async () => {
    const { deps, finished } = stubDeps({ verdicts: new Map([["v1.0.1", null]]) });
    const outcome = await reconcileReleases(deps);
    expect(outcome.kind).toBe("hold");
    expect(finished).toEqual([]);
    if (outcome.kind !== "hold") throw new Error("expected hold");
    expect(outcome.heldVersion).toBe("v1.0.1");
    expect(outcome.detail).toContain("unproven");
    expect(outcome.resumed).toEqual([]);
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
      // Arbitrary unstructured error text with no remote markers.
      { detail: "some random finish wibble happened", collapsed: "unstructured detail" },
      // A recognised template smuggling remote header text after it.
      {
        detail:
          `source manifest bytes do not prove tested digest ${reviewerDigest} ` +
          `(computed ${reviewerDigest}, header ${hostile})`,
        collapsed: "unstructured detail",
      },
      // A hostile prefix riding an HTTP-body detail.
      { detail: `${hostile} → 502: ${hostile}`, collapsed: "remote request → 502" },
      // A plain unstructured prefix on an HTTP-body detail.
      { detail: "some random wibble → 502: body text here", collapsed: "remote request → 502" },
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

  test("unknown enumeration is inconclusive, never a hold that writes", async () => {
    const { deps, finished } = stubDeps({ enumeration: { kind: "unknown", detail: "tags list 502" } });
    const outcome = await reconcileReleases(deps);
    expect(outcome).toMatchObject({ kind: "unknown", resumed: [] });
    expect(finished).toEqual([]);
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

  test("a clear tree with a tuple highest release performs no repair", async () => {
    const { deps, repaired } = stubDeps({
      enumeration: legacyEnumeration({ highestPublished: { version: "v1.0.1", sha, tuple: tupleFor("v1.0.1", "42") } }),
    });
    const outcome = await reconcileReleases(deps);
    expect(outcome).toMatchObject({ kind: "clear", resumed: [] });
    expect(repaired).toEqual([]);
  });
});
