/**
 * Nightly verdict record: the proof a later night reads back before it
 * finishes an interrupted reservation without re-running evals.
 *
 * A passing (or authorized override) night stores this record as a
 * workflow artifact of its own run attempt *before* it reserves the
 * version tag. GitHub lists artifacts per workflow run (there is no
 * attempt-scoped artifacts route), so a later run lists that run's
 * artifacts and selects the exact `jumi-nightly-verdict-<run id>-<attempt>`
 * name the tag tuple names — the name scopes it to that attempt — then
 * downloads it and compares it field-by-field with the tuple. A tag
 * alone proves nothing (anyone with contents write can mint one); the
 * conjunction of (a) the run-attempt record showing this
 * repository's nightly workflow on the default branch, (b) the verdict
 * artifact of that attempt, and (c) an exact tuple match plus a
 * pass/authorized-override outcome is the provenance gate. Anything
 * missing, mismatched, or unreadable fails closed.
 */

import { inflateRawSync } from "node:zlib";
import { validateEvalSkipOverride } from "./release_override.ts";
import { formatReleaseTagMessage, parseReleaseTagTuple, type ReleaseTagTuple } from "./release_receipt.ts";

export const NIGHTLY_VERDICT_WORKFLOW_PATH = ".github/workflows/jumi-nightly-release.yml";
const VERDICT_RECORD_KIND = "jumi-nightly-verdict";
const VERDICT_ENTRY_NAME = "verdict.json";
const MAX_VERDICT_ZIP_BYTES = 16 * 1024 * 1024;
const MAX_VERDICT_ENTRY_BYTES = 1024 * 1024;
const MAX_VERDICT_ARTIFACT_PAGES = 10;

export type NightlyVerdictOutcome = "pass" | "override" | "fail" | "inconclusive";

export interface NightlyVerdictRecord {
  kind: typeof VERDICT_RECORD_KIND;
  outcome: NightlyVerdictOutcome;
  tuple: ReleaseTagTuple;
}

/** Artifact name carrying one attempt's verdict record (unique per run attempt). */
export function nightlyVerdictArtifactName(runId: string, attempt: string): string {
  return `jumi-nightly-verdict-${runId.trim()}-${attempt.trim()}`;
}

function normalizeTuple(tuple: ReleaseTagTuple): ReleaseTagTuple {
  const normalized: ReleaseTagTuple = {
    version: tuple.version.trim(),
    sha: tuple.sha.trim().toLowerCase(),
    reviewerDigest: tuple.reviewerDigest.trim(),
    workerDigest: tuple.workerDigest.trim(),
    runId: (tuple.runId ?? "").trim(),
    attempt: (tuple.attempt ?? "").trim(),
  };
  if (tuple.overrideActor?.trim()) normalized.overrideActor = tuple.overrideActor.trim();
  if (tuple.overrideReason?.trim()) normalized.overrideReason = tuple.overrideReason.trim();
  return normalized;
}

function tupleKey(tuple: ReleaseTagTuple): string {
  const normalized = normalizeTuple(tuple);
  return JSON.stringify([
    normalized.version,
    normalized.sha,
    normalized.reviewerDigest,
    normalized.workerDigest,
    normalized.runId,
    normalized.attempt,
    normalized.overrideActor ?? "",
    normalized.overrideReason ?? "",
  ]);
}

/**
 * Build the verdict record for a night that is about to publish. The
 * tuple is round-tripped through the annotated-tag message format so the
 * record carries exactly the fields the reserved tag will carry; a
 * malformed tuple is refused here, before any artifact upload.
 */
export function buildNightlyVerdictRecord(opts: {
  version: string;
  sha: string;
  reviewerDigest: string;
  workerDigest: string;
  runId: string;
  attempt: string;
  outcome: NightlyVerdictOutcome;
  overrideActor?: string;
  overrideReason?: string;
}): NightlyVerdictRecord {
  const isOverride = opts.outcome === "override";
  const actor = opts.overrideActor?.trim() ?? "";
  const reason = opts.overrideReason?.trim() ?? "";
  if (isOverride && (!actor || !reason)) {
    throw new Error("verdict record for an override outcome needs the override actor and reason");
  }
  if (!isOverride && (actor || reason)) {
    throw new Error("verdict record for a non-override outcome must not carry an override actor or reason");
  }
  const tuple = normalizeTuple({
    version: opts.version,
    sha: opts.sha,
    reviewerDigest: opts.reviewerDigest,
    workerDigest: opts.workerDigest,
    runId: opts.runId,
    attempt: opts.attempt,
    ...(isOverride ? { overrideActor: actor, overrideReason: reason } : {}),
  });
  const parsed = parseReleaseTagTuple(formatReleaseTagMessage(tuple));
  if (!parsed) throw new Error("verdict tuple is not a well-formed release tuple");
  return { kind: VERDICT_RECORD_KIND, outcome: opts.outcome, tuple: parsed };
}

/** Parse a verdict record's JSON text; null for anything malformed (never throws). */
export function parseNightlyVerdictRecord(text: string): NightlyVerdictRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as { kind?: unknown; outcome?: unknown; tuple?: unknown };
  if (record.kind !== VERDICT_RECORD_KIND) return null;
  if (
    record.outcome !== "pass" &&
    record.outcome !== "override" &&
    record.outcome !== "fail" &&
    record.outcome !== "inconclusive"
  ) {
    return null;
  }
  if (typeof record.tuple !== "object" || record.tuple === null || Array.isArray(record.tuple)) return null;
  const raw = record.tuple as Record<string, unknown>;
  const asString = (value: unknown): string => (typeof value === "string" ? value : "");
  const tuple = normalizeTuple({
    version: asString(raw.version),
    sha: asString(raw.sha),
    reviewerDigest: asString(raw.reviewerDigest),
    workerDigest: asString(raw.workerDigest),
    runId: asString(raw.runId),
    attempt: typeof raw.attempt === "number" ? String(raw.attempt) : asString(raw.attempt),
    ...(asString(raw.overrideActor) ? { overrideActor: asString(raw.overrideActor) } : {}),
    ...(asString(raw.overrideReason) ? { overrideReason: asString(raw.overrideReason) } : {}),
  });
  const roundTripped = parseReleaseTagTuple(formatReleaseTagMessage(tuple));
  if (!roundTripped || tupleKey(roundTripped) !== tupleKey(tuple)) return null;
  return { kind: VERDICT_RECORD_KIND, outcome: record.outcome, tuple: roundTripped };
}

/**
 * Caller-supplied run/attempt echoes for hold reports: only the
 * numeric shape a real workflow run carries is ever emitted; any
 * other tag text collapses to a fixed placeholder so a minted tag
 * cannot smuggle markup into the rolling issue through a detail.
 */
function safeRunAttemptEcho(value: string): string {
  return /^\d+$/.test(value.trim()) ? value.trim() : "(invalid)";
}

/** True when the tuple names a numeric workflow run id + attempt (check before any read keyed on them). */
export function hasNumericRunAttempt(tuple: ReleaseTagTuple): boolean {
  return /^\d+$/.test(tuple.runId.trim()) && /^\d+$/.test(tuple.attempt.trim());
}

function safePathEcho(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "(unknown)";
  return /^[A-Za-z0-9._/-]+$/.test(trimmed) ? trimmed : "(invalid)";
}

function safeBranchEcho(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "(unknown)";
  return /^[A-Za-z0-9._/-]+$/.test(trimmed) ? trimmed : "(invalid)";
}

function safeRepositoryEcho(value: string | null): string {
  if (!value?.trim()) return "(unknown)";
  const trimmed = value.trim();
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed) ? trimmed : "(invalid)";
}

/** Exact tuple equality after the same normalization the tag message applies. */
export function verdictTupleMatches(record: NightlyVerdictRecord, tuple: ReleaseTagTuple): boolean {
  return tupleKey(record.tuple) === tupleKey(tuple);
}

export interface NightlyRunAttemptInfo {
  runId: string;
  attempt: string;
  workflowPath: string;
  headBranch: string;
  headRepositoryFullName: string | null;
}

/**
 * Provenance check 1: the run named in the tuple is this repository's
 * nightly workflow run attempt on the default branch. Returns a failure
 * detail, or null when proven. Fails closed on every missing field.
 */
export function runProvenanceFailure(
  tuple: ReleaseTagTuple,
  run: NightlyRunAttemptInfo,
  opts: { repoFullName: string; defaultBranch: string }
): string | null {
  const runId = tuple.runId.trim();
  const attempt = tuple.attempt.trim();
  if (!/^\d+$/.test(runId) || !/^\d+$/.test(attempt)) {
    // Fixed wording: the raw tuple text is caller-supplied tag data
    // and must never be echoed into the rolling-issue hold report.
    return "tag tuple run/attempt is not a workflow run id + attempt";
  }
  if (run.runId !== runId || run.attempt !== attempt) {
    return `workflow run record is ${safeRunAttemptEcho(run.runId)}/${safeRunAttemptEcho(run.attempt)}, not the tuple run ${runId}/${attempt}`;
  }
  if (run.workflowPath !== NIGHTLY_VERDICT_WORKFLOW_PATH) {
    return `run ${runId} attempt ${attempt} belongs to workflow ${safePathEcho(run.workflowPath)}, not ${NIGHTLY_VERDICT_WORKFLOW_PATH}`;
  }
  if (!run.headBranch || run.headBranch !== opts.defaultBranch) {
    return `run ${runId} attempt ${attempt} ran on branch ${safeBranchEcho(run.headBranch)}, not the default branch ${safeBranchEcho(opts.defaultBranch)}`;
  }
  if (!run.headRepositoryFullName || run.headRepositoryFullName.toLowerCase() !== opts.repoFullName.toLowerCase()) {
    return `run ${runId} attempt ${attempt} ran from repository ${safeRepositoryEcho(run.headRepositoryFullName)}, not ${safeRepositoryEcho(opts.repoFullName)}`;
  }
  return null;
}

/**
 * Provenance check 2: the verdict record read back from that run
 * attempt exists, matches the tag tuple exactly, and its outcome is a
 * pass or an override allowed by today's rule. Returns a failure
 * detail, or null when proven.
 */
export function verdictProvenanceFailure(
  tuple: ReleaseTagTuple,
  record: NightlyVerdictRecord | null,
  opts: { overrideAllowlistRaw?: string | null }
): string | null {
  const runEcho = safeRunAttemptEcho(tuple.runId);
  const attemptEcho = safeRunAttemptEcho(tuple.attempt);
  if (!record) {
    return `no verdict record for run ${runEcho} attempt ${attemptEcho} (tags reserved before verdict records existed are never finished)`;
  }
  if (!verdictTupleMatches(record, tuple)) {
    return `verdict record for run ${runEcho} attempt ${attemptEcho} does not match the tag tuple exactly`;
  }
  if (record.outcome === "pass") {
    if (tuple.overrideActor || tuple.overrideReason) {
      return `verdict outcome is pass but the tuple carries an override actor/reason`;
    }
    return null;
  }
  if (record.outcome === "override") {
    const actor = tuple.overrideActor?.trim() ?? "";
    const reason = tuple.overrideReason?.trim() ?? "";
    if (!actor || !reason) return `verdict outcome is override but the tuple carries no override actor/reason`;
    const checked = validateEvalSkipOverride({ skip: true, actor, allowlistRaw: opts.overrideAllowlistRaw, reason });
    // The validator's message interpolates the caller-supplied actor;
    // the hold report carries only this fixed wording.
    if (!checked.ok) return "override verdict does not satisfy today's override rule";
    return null;
  }
  const outcomeEcho = record.outcome === "fail" || record.outcome === "inconclusive" ? record.outcome : "(invalid)";
  return `verdict outcome is ${outcomeEcho}, not pass or an authorized override`;
}

// --- Minimal zip reader for the single verdict entry -------------------------
// The Actions artifact download is a zip; the verdict file inside it is
// small. This reader walks the central directory, inflates (or stores)
// the one named entry, and verifies its CRC-32. Bounds fail closed.
// Both archive endings are accepted: the classic end-of-central-directory
// record and, when its fields carry the Zip64 sentinel values, the Zip64
// end-of-central-directory locator + record that precede it (PKZIP APPNOTE,
// zip64 extensions: locator signature 0x07064b50, record signature
// 0x06064b50). Per-entry Zip64 extra fields (extra-field id 0x0001) supply
// any size/offset the central header capped at 0xffffffff. The artifact
// service owns which dialect it serves; a reader that only accepted the
// classic ending would fail closed on every Zip64 artifact and hold every
// interrupted reservation forever, so sentinel values redirect to the
// Zip64 record instead of rejecting the archive.

const CRC32_TABLE: number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table.push(c >>> 0);
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = (CRC32_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Extract one entry (exact path, else unique basename match) from zip bytes as text. Throws fixed-wording errors. */
export function extractZipEntryText(data: Uint8Array, entryName: string): string {
  if (data.length > MAX_VERDICT_ZIP_BYTES)
    throw new Error(`verdict artifact zip exceeds ${MAX_VERDICT_ZIP_BYTES} bytes`);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const findSignature = (signature: number): number => {
    const start = Math.max(0, data.length - 22 - 65536);
    for (let offset = data.length - 22; offset >= start; offset -= 1) {
      if (view.getUint32(offset, true) === signature) return offset;
    }
    return -1;
  };
  const eocd = findSignature(0x06054b50);
  if (eocd < 0) throw new Error("verdict artifact zip has no end-of-central-directory record");
  let entryCount = view.getUint16(eocd + 10, true);
  let cdOffset = view.getUint32(eocd + 16, true);
  const cdSize = view.getUint32(eocd + 12, true);
  if (entryCount === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    // Zip64: the 20-byte locator sits immediately before the classic
    // record and names the Zip64 end-of-central-directory record,
    // whose 64-bit fields then carry the real counts/offsets.
    const locator = eocd - 20;
    if (locator < 0 || view.getUint32(locator, true) !== 0x07064b50) {
      throw new Error("verdict artifact zip64 locator is malformed");
    }
    const recordOffset = view.getBigUint64(locator + 8, true);
    if (recordOffset > BigInt(data.length)) {
      throw new Error("verdict artifact zip64 end-of-central-directory is malformed");
    }
    const record = Number(recordOffset);
    if (record + 56 > data.length || view.getUint32(record, true) !== 0x06064b50) {
      throw new Error("verdict artifact zip64 end-of-central-directory is malformed");
    }
    const zip64EntryCount = view.getBigUint64(record + 32, true);
    if (zip64EntryCount > 100n) throw new Error("verdict artifact zip has too many entries");
    const zip64CdOffset = view.getBigUint64(record + 48, true);
    if (zip64CdOffset > BigInt(data.length)) {
      throw new Error("verdict artifact zip64 end-of-central-directory is malformed");
    }
    entryCount = Number(zip64EntryCount);
    cdOffset = Number(zip64CdOffset);
  }
  if (entryCount > 100) throw new Error("verdict artifact zip has too many entries");
  interface ZipEntryCandidate {
    name: string;
    method: number;
    flags: number;
    crc: number;
    compressedSize: number;
    uncompressedSize: number;
    localOffset: number;
  }
  const entries: ZipEntryCandidate[] = [];
  let cursor = cdOffset;
  const decoder = new TextDecoder();
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > data.length || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error("verdict artifact zip central directory is malformed");
    }
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const nameStart = cursor + 46;
    if (nameStart + nameLength > data.length) throw new Error("verdict artifact zip entry name is truncated");
    let compressedSize = view.getUint32(cursor + 20, true);
    let uncompressedSize = view.getUint32(cursor + 24, true);
    let localOffset = view.getUint32(cursor + 42, true);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      // Zip64 extra field (id 0x0001): 64-bit values in the fixed order
      // uncompressed size, compressed size, local-header offset, disk
      // start — each present only when its central-header field carries
      // the 0xffffffff sentinel. Bounds reuse the checks below (entry
      // size cap, truncated data, local-header range).
      const extraStart = nameStart + nameLength;
      const extraEnd = extraStart + extraLength;
      if (extraEnd > data.length) throw new Error("verdict artifact zip entry name is truncated");
      let extraCursor = extraStart;
      let zip64: bigint[] | null = null;
      while (extraCursor + 4 <= extraEnd) {
        const fieldId = view.getUint16(extraCursor, true);
        const fieldSize = view.getUint16(extraCursor + 2, true);
        const fieldEnd = extraCursor + 4 + fieldSize;
        if (fieldEnd > extraEnd) throw new Error("verdict artifact zip entry zip64 extra is malformed");
        if (fieldId === 0x0001) {
          zip64 = [];
          for (let at = extraCursor + 4; at + 8 <= fieldEnd; at += 8) zip64.push(view.getBigUint64(at, true));
          if ((fieldEnd - (extraCursor + 4)) % 8 !== 0) {
            throw new Error("verdict artifact zip entry zip64 extra is malformed");
          }
        }
        extraCursor = fieldEnd;
      }
      if (!zip64) throw new Error("verdict artifact zip entry zip64 extra is malformed");
      let zip64Index = 0;
      const take = (): number => {
        const value = zip64[zip64Index];
        zip64Index += 1;
        if (value === undefined || value > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error("verdict artifact zip entry zip64 extra is malformed");
        }
        return Number(value);
      };
      if (uncompressedSize === 0xffffffff) uncompressedSize = take();
      if (compressedSize === 0xffffffff) compressedSize = take();
      if (localOffset === 0xffffffff) localOffset = take();
    }
    entries.push({
      flags: view.getUint16(cursor + 8, true),
      method: view.getUint16(cursor + 10, true),
      crc: view.getUint32(cursor + 16, true),
      compressedSize,
      uncompressedSize,
      localOffset,
      name: decoder.decode(data.subarray(nameStart, nameStart + nameLength)).replace(/\\/g, "/"),
    });
    cursor = nameStart + nameLength + extraLength + commentLength;
  }
  const basename = (name: string): string => name.split("/").pop() ?? name;
  const exact = entries.filter((entry) => entry.name === entryName || entry.name === `./${entryName}`);
  const matches = exact.length > 0 ? exact : entries.filter((entry) => basename(entry.name) === entryName);
  if (matches.length === 0) throw new Error(`verdict artifact zip has no ${entryName} entry`);
  if (matches.length > 1) throw new Error(`verdict artifact zip has multiple ${entryName} entries`);
  const entry = matches[0] as ZipEntryCandidate;
  if ((entry.flags & 0x1) !== 0) throw new Error("verdict artifact zip entry is encrypted");
  if (entry.uncompressedSize > MAX_VERDICT_ENTRY_BYTES) {
    throw new Error(`verdict artifact entry exceeds ${MAX_VERDICT_ENTRY_BYTES} bytes`);
  }
  const at = entry.localOffset;
  if (at + 30 > data.length || view.getUint32(at, true) !== 0x04034b50) {
    throw new Error("verdict artifact zip local header is malformed");
  }
  const dataStart = at + 30 + view.getUint16(at + 26, true) + view.getUint16(at + 28, true);
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > data.length) throw new Error("verdict artifact zip entry data is truncated");
  const compressed = data.subarray(dataStart, dataEnd);
  let decompressed: Uint8Array;
  if (entry.method === 0) {
    decompressed = compressed;
  } else if (entry.method === 8) {
    decompressed = inflateRawSync(compressed);
  } else {
    throw new Error(`verdict artifact zip entry uses unsupported compression method ${entry.method}`);
  }
  if (decompressed.length !== entry.uncompressedSize) {
    throw new Error("verdict artifact zip entry size does not match the central directory");
  }
  if (crc32(decompressed) !== entry.crc) throw new Error("verdict artifact zip entry CRC-32 does not match");
  return decoder.decode(decompressed);
}

// --- GitHub Actions API reads (run attempt, artifacts, default branch) -------

export interface NightlyVerdictApiOpts {
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}

function apiBase(opts: NightlyVerdictApiOpts): string {
  return `${opts.apiUrl.replace(/\/+$/, "")}/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}`;
}

function apiHeaders(opts: NightlyVerdictApiOpts): Record<string, string> {
  return {
    Authorization: `Bearer ${opts.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "jumi",
  };
}

async function getJson(
  opts: NightlyVerdictApiOpts,
  path: string
): Promise<{ status: number; json: unknown; bytes: number }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const res = await fetchImpl(`${apiBase(opts)}${path}`, { headers: apiHeaders(opts) });
  const buf = await res.arrayBuffer().catch(() => new ArrayBuffer(0));
  let json: unknown = null;
  if (res.status === 200) {
    try {
      json = JSON.parse(new TextDecoder().decode(buf)) as unknown;
    } catch {
      json = null;
    }
  }
  return { status: res.status, json, bytes: buf.byteLength };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Default branch of this repository, or unknown evidence (status + bytes only). */
export async function fetchDefaultBranch(
  opts: NightlyVerdictApiOpts
): Promise<{ kind: "ok"; branch: string } | { kind: "unknown"; detail: string }> {
  try {
    const res = await getJson(opts, "");
    if (res.status !== 200) {
      return { kind: "unknown", detail: `GitHub repo GET -> ${res.status} (${res.bytes} bytes)` };
    }
    const record = asRecord(res.json);
    const branch = typeof record?.default_branch === "string" ? record.default_branch.trim() : "";
    if (!branch) return { kind: "unknown", detail: "GitHub repo GET carries no default_branch" };
    return { kind: "ok", branch };
  } catch {
    return { kind: "unknown", detail: "GitHub repo GET failed" };
  }
}

/** One workflow run attempt record, or unknown evidence (status + bytes only; bodies never ride along). */
export async function fetchWorkflowRunAttempt(
  opts: NightlyVerdictApiOpts & { runId: string; attempt: string }
): Promise<{ kind: "ok"; run: NightlyRunAttemptInfo } | { kind: "unknown"; detail: string }> {
  const runId = opts.runId.trim();
  const attempt = opts.attempt.trim();
  // Validate before any read (and before either value can be echoed):
  // a non-numeric tuple run/attempt is caller-supplied tag text.
  if (!/^\d+$/.test(runId) || !/^\d+$/.test(attempt)) {
    return { kind: "unknown", detail: "GitHub run attempt GET is not a workflow run id + attempt" };
  }
  const path = `/actions/runs/${encodeURIComponent(runId)}/attempts/${encodeURIComponent(attempt)}`;
  try {
    const res = await getJson(opts, path);
    if (res.status !== 200) {
      return {
        kind: "unknown",
        detail: `GitHub run attempt GET ${runId}/${attempt} -> ${res.status} (${res.bytes} bytes)`,
      };
    }
    const record = asRecord(res.json);
    const headRepo = asRecord(record?.head_repository);
    const idValue = record?.id;
    const attemptValue = record?.run_attempt;
    const recordRunId = typeof idValue === "number" ? String(idValue) : typeof idValue === "string" ? idValue : "";
    const recordAttempt =
      typeof attemptValue === "number" ? String(attemptValue) : typeof attemptValue === "string" ? attemptValue : "";
    if (!record || !recordRunId || !recordAttempt) {
      return { kind: "unknown", detail: `GitHub run attempt ${runId}/${attempt} record is malformed` };
    }
    return {
      kind: "ok",
      run: {
        runId: recordRunId,
        attempt: recordAttempt,
        workflowPath: typeof record.path === "string" ? record.path : "",
        headBranch: typeof record.head_branch === "string" ? record.head_branch : "",
        headRepositoryFullName:
          typeof headRepo?.full_name === "string" && headRepo.full_name.trim() ? headRepo.full_name.trim() : null,
      },
    };
  } catch {
    return { kind: "unknown", detail: `GitHub run attempt GET ${runId}/${attempt} failed` };
  }
}

export type NightlyVerdictFetch =
  | { kind: "ok"; record: NightlyVerdictRecord }
  | { kind: "missing"; detail: string }
  | { kind: "unknown"; detail: string };

/**
 * Read the verdict artifact of one run attempt back: list the run's
 * artifacts (`GET /actions/runs/{run_id}/artifacts` — GitHub has no
 * attempt-scoped artifacts route; attempts share the run id), select
 * the exact `jumi-nightly-verdict-<run id>-<attempt>` name, require
 * exactly one unexpired match, download its zip, and parse the record
 * inside. A missing artifact is `missing`; every read/parse failure
 * is `unknown` — both hold, but the report keeps them distinct.
 */
export async function fetchNightlyVerdict(
  opts: NightlyVerdictApiOpts & { runId: string; attempt: string }
): Promise<NightlyVerdictFetch> {
  const runId = opts.runId.trim();
  const attempt = opts.attempt.trim();
  // Same numeric gate as the run-attempt read, before the artifact
  // name is built or any detail can echo the raw tuple values.
  if (!/^\d+$/.test(runId) || !/^\d+$/.test(attempt)) {
    return { kind: "unknown", detail: "verdict artifact read is not a workflow run id + attempt" };
  }
  const expectedName = nightlyVerdictArtifactName(runId, attempt);
  try {
    const matches: Array<{ id: number; expired: boolean }> = [];
    let sawExpired = false;
    let collected = 0;
    for (let page = 1; page <= MAX_VERDICT_ARTIFACT_PAGES; page += 1) {
      const path = `/actions/runs/${encodeURIComponent(runId)}/artifacts?per_page=100&page=${page}`;
      const res = await getJson(opts, path);
      if (res.status !== 200) {
        return {
          kind: "unknown",
          detail: `GitHub run artifacts GET ${runId} -> ${res.status} (${res.bytes} bytes)`,
        };
      }
      const listRecord = asRecord(res.json);
      const entries = Array.isArray(listRecord?.artifacts) ? listRecord.artifacts : null;
      if (!entries) {
        return { kind: "unknown", detail: `GitHub run artifacts ${runId} is malformed` };
      }
      collected += entries.length;
      for (const entry of entries) {
        const record = asRecord(entry);
        if (!record || record.name !== expectedName) continue;
        const id = typeof record.id === "number" ? record.id : Number(record.id);
        if (!Number.isFinite(id) || id <= 0) continue;
        if (record.expired === true) {
          sawExpired = true;
          continue;
        }
        matches.push({ id, expired: false });
      }
      const totalCount = typeof listRecord?.total_count === "number" ? listRecord.total_count : undefined;
      if (entries.length < 100 || (totalCount !== undefined && collected >= totalCount)) break;
      if (page === MAX_VERDICT_ARTIFACT_PAGES) {
        return {
          kind: "unknown",
          detail: `GitHub run artifacts ${runId} exceeds the searched pages`,
        };
      }
    }
    if (matches.length === 0) {
      return {
        kind: "missing",
        detail: sawExpired
          ? `verdict artifact ${expectedName} for run ${runId} attempt ${attempt} is expired`
          : `no verdict artifact ${expectedName} for run ${runId} attempt ${attempt}`,
      };
    }
    if (matches.length > 1) {
      return {
        kind: "unknown",
        detail: `multiple verdict artifacts named ${expectedName} for run ${runId} attempt ${attempt}`,
      };
    }
    const artifactId = (matches[0] as { id: number }).id;
    const fetchImpl = opts.fetchImpl ?? fetch;
    const res = await fetchImpl(`${apiBase(opts)}/actions/artifacts/${artifactId}/zip`, { headers: apiHeaders(opts) });
    const lengthHeader = Number(res.headers?.get?.("content-length") ?? "");
    if (Number.isFinite(lengthHeader) && lengthHeader > MAX_VERDICT_ZIP_BYTES) {
      return { kind: "unknown", detail: `verdict artifact ${artifactId} zip exceeds ${MAX_VERDICT_ZIP_BYTES} bytes` };
    }
    const buf = await res.arrayBuffer().catch(() => new ArrayBuffer(0));
    if (res.status !== 200) {
      return {
        kind: "unknown",
        detail: `GitHub artifact zip GET ${artifactId} -> ${res.status} (${buf.byteLength} bytes)`,
      };
    }
    let text: string;
    try {
      text = extractZipEntryText(new Uint8Array(buf), VERDICT_ENTRY_NAME);
    } catch (error) {
      // Only this reader's own fixed-wording errors ride along; a
      // zlib/decoder message collapses to a fixed malformed-zip line.
      const message = error instanceof Error ? error.message : "";
      return {
        kind: "unknown",
        detail: message.startsWith("verdict artifact")
          ? `verdict artifact ${expectedName}: ${message}`
          : `verdict artifact ${expectedName} zip is malformed`,
      };
    }
    const record = parseNightlyVerdictRecord(text);
    if (!record) {
      return { kind: "unknown", detail: `verdict artifact ${expectedName} does not carry a valid verdict record` };
    }
    return { kind: "ok", record };
  } catch {
    return { kind: "unknown", detail: `verdict artifact read for run ${runId} attempt ${attempt} failed` };
  }
}
