import { describe, expect, test } from "bun:test";
import {
  buildNightlyVerdictRecord,
  extractZipEntryText,
  NIGHTLY_VERDICT_WORKFLOW_PATH,
  type NightlyRunAttemptInfo,
  nightlyVerdictArtifactName,
  parseNightlyVerdictRecord,
  runProvenanceFailure,
  verdictProvenanceFailure,
  verdictTupleMatches,
} from "../src/nightly_verdict.ts";
import { parseReleaseTagTuple, type ReleaseTagTuple } from "../src/release_receipt.ts";

const tuple: ReleaseTagTuple = {
  version: "v1.2.3",
  sha: "c".repeat(40),
  reviewerDigest: `sha256:${"a".repeat(64)}`,
  workerDigest: `sha256:${"b".repeat(64)}`,
  runId: "42",
  attempt: "1",
};

const run: NightlyRunAttemptInfo = {
  runId: "42",
  attempt: "1",
  workflowPath: NIGHTLY_VERDICT_WORKFLOW_PATH,
  headBranch: "main",
  headRepositoryFullName: "jumi-ai/jumi",
};

describe("nightly verdict record", () => {
  test("builds a pass record carrying exactly the tag tuple", () => {
    const record = buildNightlyVerdictRecord({ ...tuple, outcome: "pass" });
    expect(record).toEqual({ kind: "jumi-nightly-verdict", outcome: "pass", tuple });
    // What the tag will carry and what the record carries are one tuple.
    expect(parseReleaseTagTuple(`jumi-release-tuple: ${JSON.stringify(record.tuple)}`)).toEqual(tuple);
  });

  test("builds an override record with actor and reason in the tuple", () => {
    const record = buildNightlyVerdictRecord({
      ...tuple,
      outcome: "override",
      overrideActor: "kirmanak",
      overrideReason: "hotfix needed",
    });
    expect(record.tuple).toMatchObject({ overrideActor: "kirmanak", overrideReason: "hotfix needed" });
    expect(() => buildNightlyVerdictRecord({ ...tuple, outcome: "override", overrideActor: "kirmanak" })).toThrow(
      "needs the override actor and reason"
    );
    expect(() =>
      buildNightlyVerdictRecord({ ...tuple, outcome: "pass", overrideActor: "kirmanak", overrideReason: "x" })
    ).toThrow("must not carry an override");
  });

  test("malformed tuples are refused before any upload", () => {
    expect(() => buildNightlyVerdictRecord({ ...tuple, sha: "not-a-sha", outcome: "pass" })).toThrow(
      "not a well-formed release tuple"
    );
    expect(() => buildNightlyVerdictRecord({ ...tuple, reviewerDigest: "sha256:nope", outcome: "pass" })).toThrow(
      "not a well-formed release tuple"
    );
  });

  test("parse round-trips and rejects malformed records without throwing", () => {
    const record = buildNightlyVerdictRecord({ ...tuple, outcome: "pass" });
    expect(parseNightlyVerdictRecord(JSON.stringify(record))).toEqual(record);
    expect(parseNightlyVerdictRecord("not json")).toBeNull();
    expect(parseNightlyVerdictRecord(JSON.stringify({ kind: "other", outcome: "pass", tuple }))).toBeNull();
    expect(
      parseNightlyVerdictRecord(JSON.stringify({ kind: "jumi-nightly-verdict", outcome: "skip", tuple }))
    ).toBeNull();
    expect(
      parseNightlyVerdictRecord(
        JSON.stringify({ kind: "jumi-nightly-verdict", outcome: "pass", tuple: { ...tuple, workerDigest: "x" } })
      )
    ).toBeNull();
  });

  test("tuple matching is exact after normalization, override fields included", () => {
    const record = buildNightlyVerdictRecord({ ...tuple, outcome: "pass" });
    expect(verdictTupleMatches(record, { ...tuple, sha: tuple.sha.toUpperCase() })).toBe(true);
    expect(verdictTupleMatches(record, { ...tuple, runId: "43" })).toBe(false);
    expect(verdictTupleMatches(record, { ...tuple, attempt: "2" })).toBe(false);
    expect(verdictTupleMatches(record, { ...tuple, overrideActor: "kirmanak", overrideReason: "x" })).toBe(false);
  });

  test("artifact name is unique per run attempt", () => {
    expect(nightlyVerdictArtifactName("42", "1")).toBe("jumi-nightly-verdict-42-1");
    expect(nightlyVerdictArtifactName("42", "2")).not.toBe(nightlyVerdictArtifactName("42", "1"));
  });
});

describe("verdict provenance", () => {
  test("a nightly-workflow run on the default branch in this repo proves the run leg", () => {
    expect(runProvenanceFailure(tuple, run, { repoFullName: "jumi-ai/jumi", defaultBranch: "main" })).toBeNull();
    // Repository comparison is case-insensitive, like every login/name check.
    expect(
      runProvenanceFailure(
        tuple,
        { ...run, headRepositoryFullName: "JUMI-AI/Jumi" },
        {
          repoFullName: "jumi-ai/jumi",
          defaultBranch: "main",
        }
      )
    ).toBeNull();
  });

  test("every run-leg mismatch fails closed with its own reason", () => {
    const opts = { repoFullName: "jumi-ai/jumi", defaultBranch: "main" };
    expect(runProvenanceFailure(tuple, { ...run, workflowPath: ".github/workflows/other.yml" }, opts)).toContain(
      "belongs to workflow"
    );
    expect(runProvenanceFailure(tuple, { ...run, headBranch: "feature-x" }, opts)).toContain("not the default branch");
    expect(runProvenanceFailure(tuple, { ...run, headRepositoryFullName: "fork/jumi" }, opts)).toContain(
      "not jumi-ai/jumi"
    );
    expect(runProvenanceFailure(tuple, { ...run, headRepositoryFullName: null }, opts)).toContain("not jumi-ai/jumi");
    expect(runProvenanceFailure(tuple, { ...run, attempt: "2" }, opts)).toContain("not the tuple run");
    expect(runProvenanceFailure({ ...tuple, runId: "previous-run" }, run, opts)).toContain("not a workflow run id");
  });

  test("pass and authorized-override verdicts prove; everything else fails", () => {
    const pass = buildNightlyVerdictRecord({ ...tuple, outcome: "pass" });
    expect(verdictProvenanceFailure(tuple, pass, {})).toBeNull();

    const overrideTuple = { ...tuple, overrideActor: "kirmanak", overrideReason: "hotfix" };
    const override = buildNightlyVerdictRecord({ ...overrideTuple, outcome: "override" });
    expect(verdictProvenanceFailure(overrideTuple, override, {})).toBeNull();
    expect(verdictProvenanceFailure(overrideTuple, override, { overrideAllowlistRaw: "alice" })).toContain(
      "today's override rule"
    );

    expect(verdictProvenanceFailure(tuple, null, {})).toContain("no verdict record");
    const failing = buildNightlyVerdictRecord({ ...tuple, outcome: "fail" });
    expect(verdictProvenanceFailure(tuple, failing, {})).toContain("outcome is fail");
    const inconclusive = buildNightlyVerdictRecord({ ...tuple, outcome: "inconclusive" });
    expect(verdictProvenanceFailure(tuple, inconclusive, {})).toContain("outcome is inconclusive");

    const mismatched = buildNightlyVerdictRecord({
      ...tuple,
      workerDigest: `sha256:${"d".repeat(64)}`,
      outcome: "pass",
    });
    expect(verdictProvenanceFailure(tuple, mismatched, {})).toContain("does not match the tag tuple exactly");

    // A bot login can never be an authorized override, allowlist or not.
    const botTuple = { ...tuple, overrideActor: "deploy[bot]", overrideReason: "hotfix" };
    const bot = buildNightlyVerdictRecord({ ...botTuple, outcome: "override" });
    expect(verdictProvenanceFailure(botTuple, bot, { overrideAllowlistRaw: "deploy[bot]" })).toContain(
      "today's override rule"
    );
  });
});

describe("verdict artifact zip reader", () => {
  // A real deflated zip (Python zipfile) holding one verdict.json record.
  const realZipBase64 =
    "UEsDBBQAAAAIAJqdlF0i27bciwAAAF4BAAAMAAAAdmVyZGljdC5qc29upVA7DoMwDN17CuS5IEE/A3OXHiMNFriQjxInqELcvZi5QyXe5vez5QVGsh20BbyTodJSP/D0KTOGjjTDuQCXWDuDYvEqRqE4+UmIBTZfJGdFzHXVVBeR46CE0H9CIgEz4YzhQT1GlvRW0tzurToIKZ9dGH9Uvw5ivzvZ5/69ayOjYkbj9yU1rOvpC1BLAQIUAxQAAAAIAJqdlF0i27bciwAAAF4BAAAMAAAAAAAAAAAAAACAAQAAAAB2ZXJkaWN0Lmpzb25QSwUGAAAAAAEAAQA6AAAAtQAAAAAA";

  test("extracts and parses the verdict record from a real zip", () => {
    const bytes = Uint8Array.from(atob(realZipBase64), (ch) => ch.charCodeAt(0));
    const text = extractZipEntryText(bytes, "verdict.json");
    expect(parseNightlyVerdictRecord(text)).toEqual({
      kind: "jumi-nightly-verdict",
      outcome: "pass",
      tuple,
    });
  });

  test("corrupt bytes, a missing entry, and a CRC mismatch all fail closed", () => {
    const bytes = Uint8Array.from(atob(realZipBase64), (ch) => ch.charCodeAt(0));
    expect(() => extractZipEntryText(new Uint8Array([1, 2, 3]), "verdict.json")).toThrow("no end-of-central-directory");
    expect(() => extractZipEntryText(bytes, "other.json")).toThrow("has no other.json entry");
    const corrupted = new Uint8Array(bytes);
    // Flip a byte inside the compressed data region (after the local header).
    corrupted[60] = (corrupted[60] as number) ^ 0xff;
    expect(() => extractZipEntryText(corrupted, "verdict.json")).toThrow();
  });
});
