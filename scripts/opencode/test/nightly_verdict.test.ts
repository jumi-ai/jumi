import { describe, expect, test } from "bun:test";
import {
  buildNightlyVerdictRecord,
  extractZipEntryText,
  fetchNightlyVerdict,
  fetchWorkflowRunAttempt,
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
    const nonNumeric = runProvenanceFailure({ ...tuple, runId: "previous-run" }, run, opts);
    expect(nonNumeric).toContain("not a workflow run id");
    expect(nonNumeric).not.toContain("previous-run");
  });

  test("hostile forge/tag text is never echoed into provenance failures", () => {
    const opts = { repoFullName: "jumi-ai/jumi", defaultBranch: "main" };
    const hostilePath = runProvenanceFailure(tuple, { ...run, workflowPath: "<script>@evil" }, opts);
    expect(hostilePath).toContain("belongs to workflow (invalid)");
    expect(hostilePath).not.toContain("<script>");
    expect(hostilePath).not.toContain("@evil");
    const hostileBranch = runProvenanceFailure(tuple, { ...run, headBranch: "feat/<b>#x@evil" }, opts);
    expect(hostileBranch).toContain("ran on branch (invalid), not the default branch main");
    expect(hostileBranch).not.toContain("<b>");
    expect(hostileBranch).not.toContain("#x");
    expect(hostileBranch).not.toContain("@evil");
    const hostileRepo = runProvenanceFailure(tuple, { ...run, headRepositoryFullName: "<evil>@x/y" }, opts);
    expect(hostileRepo).toContain("ran from repository (invalid), not jumi-ai/jumi");
    expect(hostileRepo).not.toContain("<evil>");
    const hostileTuple = runProvenanceFailure({ ...tuple, runId: "42<script>@evil", attempt: "1`x`" }, run, opts);
    expect(hostileTuple).toContain("is not a workflow run id + attempt");
    expect(hostileTuple).not.toContain("<script>");
    expect(hostileTuple).not.toContain("@evil");
    expect(hostileTuple).not.toContain("`x`");
    // Safe-shaped neighbours are still reported verbatim.
    expect(runProvenanceFailure(tuple, { ...run, headBranch: "release/1.2" }, opts)).toContain("release/1.2");
    expect(runProvenanceFailure(tuple, { ...run, workflowPath: ".github/workflows/other.yml" }, opts)).toContain(
      ".github/workflows/other.yml"
    );
  });

  test("verdict failures never echo a hostile override actor or run text", () => {
    const hostileTuple = {
      ...tuple,
      runId: "<run>@evil",
      overrideActor: "<mallory>@evil",
      overrideReason: "<reason>#x",
    };
    const hostileRecord = buildNightlyVerdictRecord({ ...hostileTuple, outcome: "override" });
    const overrideFailure = verdictProvenanceFailure(hostileTuple, hostileRecord, { overrideAllowlistRaw: "kirmanak" });
    expect(overrideFailure).toContain("today's override rule");
    expect(overrideFailure).not.toContain("<mallory>");
    expect(overrideFailure).not.toContain("@evil");
    expect(overrideFailure).not.toContain("<reason>");
    const missing = verdictProvenanceFailure(hostileTuple, null, {});
    expect(missing).toContain("no verdict record for run (invalid) attempt 1");
    expect(missing).not.toContain("<run>");
  });

  test("run-attempt and verdict reads refuse non-numeric ids before any fetch", async () => {
    let fetches = 0;
    const fetchImpl = async () => {
      fetches += 1;
      throw new Error("must not be called");
    };
    const apiOpts = { apiUrl: "https://api.github.com", token: "t", owner: "jumi-ai", repo: "jumi", fetchImpl };
    const runRead = await fetchWorkflowRunAttempt({ ...apiOpts, runId: "42<script>", attempt: "1" });
    expect(runRead.kind).toBe("unknown");
    if (runRead.kind === "unknown") {
      expect(runRead.detail).toContain("is not a workflow run id + attempt");
      expect(runRead.detail).not.toContain("<script>");
    }
    const verdictRead = await fetchNightlyVerdict({ ...apiOpts, runId: "42", attempt: "x<y>" });
    expect(verdictRead.kind).toBe("unknown");
    if (verdictRead.kind === "unknown") {
      expect(verdictRead.detail).toContain("is not a workflow run id + attempt");
      expect(verdictRead.detail).not.toContain("x<y>");
    }
    expect(fetches).toBe(0);
  });

  test("a non-200 run-attempt read reports status + bytes only, never the body", async () => {
    const hostile = "<html>502 @evil $(touch pwned)</html>";
    const read = await fetchWorkflowRunAttempt({
      apiUrl: "https://api.github.com",
      token: "t",
      owner: "jumi-ai",
      repo: "jumi",
      runId: "42",
      attempt: "1",
      fetchImpl: async () => new Response(hostile, { status: 404 }),
    });
    expect(read.kind).toBe("unknown");
    if (read.kind === "unknown") {
      expect(read.detail).toContain(`GitHub run attempt GET 42/1 -> 404 (${hostile.length} bytes)`);
      expect(read.detail).not.toContain("<html>");
      expect(read.detail).not.toContain("@evil");
      expect(read.detail).not.toContain("touch");
    }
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

  // Zip64 dialect built byte-for-byte from the PKZIP APPNOTE layout
  // (Zip64 EOCD locator 0x07064b50 + record 0x06064b50, per-entry
  // 0x0001 extra carrying the sentinel-capped sizes/offset): the
  // reader must accept the ending the artifact service may serve,
  // not reject every Zip64 archive as unreadable provenance.
  function crc32Of(data: Uint8Array): number {
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function zip64VerdictZip(text: string): Uint8Array {
    const encoder = new TextEncoder();
    const name = encoder.encode("verdict.json");
    const data = encoder.encode(text);
    const crc = crc32Of(data);
    const parts: Uint8Array[] = [];
    const push = (bytes: Uint8Array) => parts.push(bytes);
    const block = (size: number, fill: (view: DataView) => void) => {
      const bytes = new Uint8Array(size);
      fill(new DataView(bytes.buffer));
      push(bytes);
      return bytes;
    };
    // Local header: both sizes sentinel-capped, Zip64 extra carries them.
    block(30, (view) => {
      view.setUint32(0, 0x04034b50, true);
      view.setUint16(4, 45, true);
      view.setUint32(14, crc, true);
      view.setUint32(18, 0xffffffff, true);
      view.setUint32(22, 0xffffffff, true);
      view.setUint16(26, name.length, true);
      view.setUint16(28, 20, true);
    });
    push(name);
    block(20, (view) => {
      view.setUint16(0, 0x0001, true);
      view.setUint16(2, 16, true);
      view.setBigUint64(4, BigInt(data.length), true);
      view.setBigUint64(12, BigInt(data.length), true);
    });
    push(data);
    const cdOffset = parts.reduce((sum, part) => sum + part.length, 0);
    const centralSize = 46 + name.length + 28;
    block(46, (view) => {
      view.setUint32(0, 0x02014b50, true);
      view.setUint16(4, 45, true);
      view.setUint16(6, 45, true);
      view.setUint32(16, crc, true);
      view.setUint32(20, 0xffffffff, true);
      view.setUint32(24, 0xffffffff, true);
      view.setUint16(28, name.length, true);
      view.setUint16(30, 28, true);
      view.setUint32(42, 0xffffffff, true);
    });
    push(name);
    block(28, (view) => {
      view.setUint16(0, 0x0001, true);
      view.setUint16(2, 24, true);
      view.setBigUint64(4, BigInt(data.length), true);
      view.setBigUint64(12, BigInt(data.length), true);
      view.setBigUint64(20, 0n, true);
    });
    const recordOffset = cdOffset + centralSize;
    block(56, (view) => {
      view.setUint32(0, 0x06064b50, true);
      view.setBigUint64(4, 44n, true);
      view.setUint16(12, 45, true);
      view.setUint16(14, 45, true);
      view.setBigUint64(24, 1n, true);
      view.setBigUint64(32, 1n, true);
      view.setBigUint64(40, BigInt(centralSize), true);
      view.setBigUint64(48, BigInt(cdOffset), true);
    });
    block(20, (view) => {
      view.setUint32(0, 0x07064b50, true);
      view.setBigUint64(8, BigInt(recordOffset), true);
      view.setUint32(16, 1, true);
    });
    block(22, (view) => {
      view.setUint32(0, 0x06054b50, true);
      view.setUint16(8, 0xffff, true);
      view.setUint16(10, 0xffff, true);
      view.setUint32(12, 0xffffffff, true);
      view.setUint32(16, 0xffffffff, true);
    });
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  }

  test("extracts the verdict record from a Zip64 archive (zip64 EOCD + entry extra)", () => {
    const record = buildNightlyVerdictRecord({ ...tuple, outcome: "pass" });
    const text = extractZipEntryText(zip64VerdictZip(JSON.stringify(record)), "verdict.json");
    expect(parseNightlyVerdictRecord(text)).toEqual(record);
  });

  test("a Zip64 sentinel with a malformed locator or record fails closed", () => {
    const record = buildNightlyVerdictRecord({ ...tuple, outcome: "pass" });
    const brokenLocator = zip64VerdictZip(JSON.stringify(record));
    // Corrupt the locator signature (20 bytes before the classic EOCD).
    brokenLocator[brokenLocator.length - 42] = 0;
    expect(() => extractZipEntryText(brokenLocator, "verdict.json")).toThrow("zip64 locator is malformed");
    const brokenRecord = zip64VerdictZip(JSON.stringify(record));
    // Point the locator at a record offset past the end of the archive:
    // locator+8 within the last 42 bytes (locator 20 + classic EOCD 22).
    const view = new DataView(brokenRecord.buffer, brokenRecord.byteOffset, brokenRecord.byteLength);
    view.setBigUint64(brokenRecord.length - 42 + 8, BigInt(brokenRecord.length + 100), true);
    expect(() => extractZipEntryText(brokenRecord, "verdict.json")).toThrow(
      "zip64 end-of-central-directory is malformed"
    );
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
