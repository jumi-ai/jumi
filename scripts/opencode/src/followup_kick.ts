import { followUpKickWhy, kickReasonOf } from "./kick.ts";
import { canonicalKickCoords, requeueForgeRefusal } from "./requeue_gate.ts";
import type { JobKind, KickLogRecord, RequeueKickInput, RequeueKickOutcome, ReviewJobRecord } from "./review_jobs.ts";
import type { SqlClient } from "./sql_client.ts";
import { isExternalIssueJob } from "./tracker.ts";
import { asRows, payloadGeneration, pgLatchGenerationTx } from "./worker_pr_close.ts";

/**
 * Shared failed-follow-up kick (`#1425`) and the in-memory terminal-list
 * projections behind the board lists. Kept out of `review_jobs.ts` for the
 * file-size ratchet; the two stores supply only their row access (find,
 * in-flight check, generation, insert, sit clear, kick-log record) through
 * {@link FailedFollowUpKickAccess}, so Memory and Postgres decide alike.
 */

function latestTerminalByPullMemory(
  rows: readonly ReviewJobRecord[],
  kind: JobKind,
  states: readonly ReviewJobRecord["state"][],
  keyOfRow: (row: ReviewJobRecord) => string | undefined,
  limit?: number
): ReviewJobRecord[] {
  const latest = new Map<string, ReviewJobRecord>();
  for (const row of rows) {
    if ((row.kind ?? "review") !== kind) continue;
    if (!states.includes(row.state)) continue;
    const key = keyOfRow(row);
    if (key === undefined) continue;
    if ((latest.get(key)?.id ?? 0) < row.id) latest.set(key, row);
  }
  const sorted = [...latest.values()].sort((a, b) => b.id - a.id);
  const cap =
    limit === undefined ? sorted.length : Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 200;
  return sorted.slice(0, cap).map((row) => ({ ...row }));
}

export function listTerminalReviewsMemory(rows: readonly ReviewJobRecord[], limit?: number): ReviewJobRecord[] {
  return latestTerminalByPullMemory(
    rows,
    "review",
    ["failed", "skipped", "succeeded", "cancelled"],
    (row) => {
      return `${row.owner.toLowerCase()}/${row.repo.toLowerCase()}#${row.prNumber}`;
    },
    limit
  );
}

export function listTerminalImplementsMemory(rows: readonly ReviewJobRecord[], limit?: number): ReviewJobRecord[] {
  const latest = new Map<string, ReviewJobRecord>();
  for (const row of rows) {
    if ((row.kind ?? "review") !== "implement") continue;
    if (typeof row.owner !== "string" || row.owner.trim() === "") continue;
    if (typeof row.repo !== "string" || row.repo.trim() === "") continue;
    if (typeof row.issueNumber !== "number" || !Number.isInteger(row.issueNumber) || row.issueNumber <= 0) continue;
    if (isExternalIssueJob(row.payload ?? {})) continue;
    const key = `${row.owner.toLowerCase()}/${row.repo.toLowerCase()}#${row.issueNumber}`;
    if ((latest.get(key)?.id ?? 0) < row.id) latest.set(key, row);
  }
  const sorted = [...latest.values()].sort((a, b) => b.id - a.id);
  const cap =
    limit === undefined ? sorted.length : Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 200;
  return sorted.slice(0, cap).map((row) => ({ ...row }));
}

/**
 * Latest local implement attempt per issue across all states (highest id,
 * owner/repo case-insensitive, positive integer issue number; external
 * tracker and PR-only identities excluded). No forge calls; throws when the
 * ledger read fails.
 */
export async function listTerminalImplementsPg(
  sql: SqlClient,
  limit: number | undefined,
  mapRow: PgRowMapper
): Promise<ReviewJobRecord[]> {
  const cap =
    limit === undefined ? undefined : Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 200;
  const rows = asRows<Record<string, unknown>>(
    await sql.unsafe(
      `SELECT * FROM (SELECT DISTINCT ON (lower(owner), lower(repo), issue_number) * FROM review_jobs WHERE kind = 'implement' AND issue_number IS NOT NULL AND issue_number > 0 AND btrim(owner) <> '' AND btrim(repo) <> '' AND NOT (COALESCE(btrim(payload->>'tracker'), '') <> '' AND COALESCE(btrim(payload->>'trackerId'), '') <> '' AND lower(btrim(payload->>'tracker')) NOT IN ('gitea', 'github')) ORDER BY lower(owner), lower(repo), issue_number, id DESC) t ORDER BY id DESC${cap === undefined ? "" : " LIMIT $1"}`,
      cap === undefined ? [] : [cap]
    )
  );
  return rows.map((row) => mapRow(row as never));
}

export function listTerminalFollowUpsMemory(rows: readonly ReviewJobRecord[], limit?: number): ReviewJobRecord[] {
  return latestTerminalByPullMemory(
    rows,
    "follow-up",
    ["failed", "skipped", "succeeded", "cancelled"],
    (row) => `${row.owner.toLowerCase()}/${row.repo.toLowerCase()}#${row.prNumber}`,
    limit
  );
}

/**
 * The newest *terminal* follow-up at the coordinates, returned only when
 * that row is the failed one. A newer terminal follow-up at the same head
 * (succeeded/skipped/cancelled) supersedes an older failed row, so a stale
 * kick addressing it must not re-queue past it.
 */
function findTerminalFollowUpMemory(
  rows: readonly ReviewJobRecord[],
  input: { owner: string; repo: string; prNumber: number; headSha: string }
): ReviewJobRecord | undefined {
  const latest = rows
    .filter(
      (row) =>
        row.kind === "follow-up" &&
        row.owner === input.owner &&
        row.repo === input.repo &&
        row.prNumber === input.prNumber &&
        row.headSha === input.headSha &&
        (row.state === "failed" || row.state === "skipped" || row.state === "succeeded" || row.state === "cancelled")
    )
    .sort((a, b) => b.id - a.id)[0];
  return latest?.state === "failed" ? latest : undefined;
}

function followUpInFlightMemory(
  rows: readonly ReviewJobRecord[],
  input: { owner: string; repo: string; prNumber: number }
): boolean {
  return rows.some(
    (row) =>
      row.kind === "follow-up" &&
      row.owner === input.owner &&
      row.repo === input.repo &&
      row.prNumber === input.prNumber &&
      (row.state === "queued" || row.state === "leased")
  );
}

export interface FailedFollowUpKickAccess {
  findTerminal: () => Promise<ReviewJobRecord | undefined>;
  isInFlight: () => Promise<boolean>;
  generationFor: (row: ReviewJobRecord) => Promise<number>;
  insert: (
    row: ReviewJobRecord,
    payload: NonNullable<ReviewJobRecord["payload"]>,
    canonical: { owner: string; repo: string } | null
  ) => Promise<ReviewJobRecord | undefined>;
  /** Clear the sit at `number` (the pull number and/or the closing issue number). */
  clearSit: (number: number) => Promise<void>;
  recordKick: (terminalId: number | null, newJobId: number | null, result: string) => Promise<KickLogRecord>;
}

type RejectedCode = Extract<RequeueKickOutcome, { status: "rejected" }>["code"];

/**
 * Queue a failed follow-up again on its head when the kick addresses it.
 * Returns undefined when the kick does not address a failed follow-up (no
 * such row at the coordinates, the newest terminal follow-up there is not
 * the failed one, or a reason mismatch while a review terminal exists for
 * the ordinary review requeue to answer), so the caller falls through to
 * the review path unchanged.
 */
export async function queueFailedFollowUpKick(
  access: FailedFollowUpKickAccess,
  input: RequeueKickInput,
  hasReviewTerminal: boolean
): Promise<RequeueKickOutcome | undefined> {
  const terminal = await access.findTerminal();
  if (!terminal) return undefined;
  const reason = kickReasonOf(terminal);
  const rejected = async (code: RejectedCode, why: string, result: string): Promise<RequeueKickOutcome> => {
    const logged = await access.recordKick(terminal.id, null, result);
    return { status: "rejected", code, why, terminalId: terminal.id, newJobId: null, kickLogId: logged.id };
  };
  if (reason !== input.kick) {
    if (hasReviewTerminal) return undefined;
    return rejected(
      "stale-kick",
      `Kick id does not match the item's current reason (expected ${JSON.stringify(reason)}).`,
      "stale-kick"
    );
  }
  // A reason that cannot kick a follow-up may still kick a review terminal
  // carrying the same reason text; only take this path when the follow-up
  // itself is kickable (or no review terminal exists to answer instead).
  const why = followUpKickWhy(reason);
  if ((why !== undefined || !terminal.payload) && hasReviewTerminal) return undefined;
  const forgeRefusal = requeueForgeRefusal(input.owner, input.repo, input.prNumber, input.forge);
  if (forgeRefusal) {
    return rejected(
      forgeRefusal.code,
      forgeRefusal.why,
      forgeRefusal.code === "not-found" ? "not-found" : "not-kickable"
    );
  }
  if (input.forge?.headSha && input.forge.headSha !== input.headSha) {
    return rejected(
      "stale-kick",
      `No kick: the pull request head moved since the failed follow-up; queueing ${input.headSha} would run on a stale commit.`,
      "stale-kick"
    );
  }
  if (why) return rejected("not-kickable", why, "not-kickable");
  if (!terminal.payload) {
    return rejected("not-kickable", "No kick: failed follow-up has no payload to queue again.", "not-kickable");
  }
  const conflictWhy = `A follow-up for ${input.owner}/${input.repo}#${input.prNumber} is already queued or leased; not a second queued row.`;
  if (await access.isInFlight()) return rejected("conflict", conflictWhy, "conflict");
  const generation = await access.generationFor(terminal);
  const job = await access.insert(
    terminal,
    { ...terminal.payload, generation },
    canonicalKickCoords(input.forge?.canonicalFullName)
  );
  if (!job) return rejected("conflict", conflictWhy, "conflict");
  // The failed-follow-up board card covered sits at both the pull key and
  // the closing-issue key, so the kick must clear both: the queued row's
  // primary number is the issue, leaving the pull sit behind would make
  // its `terminal-result` sit resurface in `sitting` next to the running
  // follow-up.
  await access.clearSit(input.prNumber);
  if (terminal.issueNumber != null && terminal.issueNumber !== input.prNumber) {
    await access.clearSit(terminal.issueNumber);
  }
  const logged = await access.recordKick(terminal.id, job.id, "ok");
  return { status: "ok", job, terminalId: terminal.id, deduped: false, kickLogId: logged.id };
}

/** Memory row access for {@link queueFailedFollowUpKick}. */
export function memoryFollowUpKickAccess(args: {
  rows: ReviewJobRecord[];
  now: number;
  allocateId: () => number;
  latchGenerationFor: (row: ReviewJobRecord) => number;
  clearSit: (issueNumber: number) => Promise<void>;
  recordKick: FailedFollowUpKickAccess["recordKick"];
  input: { owner: string; repo: string; prNumber: number; headSha: string; delivery: string };
}): FailedFollowUpKickAccess {
  return {
    findTerminal: async () => findTerminalFollowUpMemory(args.rows, args.input),
    isInFlight: async () => followUpInFlightMemory(args.rows, args.input),
    generationFor: async (row) =>
      row.issueNumber == null ? payloadGeneration(row.payload) : args.latchGenerationFor(row),
    insert: async (row, payload, canonical) => {
      const job: ReviewJobRecord = {
        id: args.allocateId(),
        jobKey: row.jobKey,
        kind: "follow-up",
        owner: canonical?.owner ?? row.owner,
        repo: canonical?.repo ?? row.repo,
        prNumber: row.prNumber,
        headSha: row.headSha,
        issueNumber: row.issueNumber,
        payload,
        delivery: args.input.delivery,
        state: "queued",
        attempt: 0,
        leasedBy: null,
        leasedUntil: null,
        resultMarkdown: null,
        resultRunner: null,
        resultReason: null,
        error: null,
        pendingStatusAt: null,
        publishedAt: null,
        prUpdatedAt: row.prUpdatedAt,
        cancelRequested: false,
        createdAt: args.now,
        updatedAt: args.now,
      };
      args.rows.push(job);
      return { ...job };
    },
    clearSit: args.clearSit,
    recordKick: args.recordKick,
  };
}

/** Postgres row access for {@link queueFailedFollowUpKick}. */
export function pgFollowUpKickAccess(args: {
  tx: SqlClient;
  mapRow: PgRowMapper;
  clearSitTx: (issueNumber: number) => Promise<void>;
  insertKickLog: FailedFollowUpKickAccess["recordKick"];
  input: { owner: string; repo: string; prNumber: number; headSha: string; delivery: string };
}): FailedFollowUpKickAccess {
  return {
    findTerminal: () => findTerminalFollowUpPg(args.tx, args.input, args.mapRow),
    isInFlight: () => followUpInFlightPg(args.tx, args.input),
    generationFor: async (row) =>
      row.issueNumber == null
        ? payloadGeneration(row.payload)
        : pgLatchGenerationTx(args.tx, row.owner, row.repo, row.issueNumber),
    insert: (row, payload, canonical) =>
      insertQueuedFollowUpPg(args.tx, row, payload, canonical, args.input.delivery, args.mapRow),
    clearSit: args.clearSitTx,
    recordKick: args.insertKickLog,
  };
}

/** Postgres row mapper owned by `review_jobs.ts`; rows arrive untyped here. */
type PgRowMapper = (row: never) => ReviewJobRecord;

export async function listTerminalFollowUpsPg(
  sql: SqlClient,
  limit: number | undefined,
  mapRow: PgRowMapper
): Promise<ReviewJobRecord[]> {
  const cap =
    limit === undefined ? undefined : Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 200;
  const rows = asRows<Record<string, unknown>>(
    await sql.unsafe(
      `SELECT * FROM (SELECT DISTINCT ON (lower(owner), lower(repo), pr_number) * FROM review_jobs WHERE kind = 'follow-up' AND state IN ('failed', 'skipped', 'succeeded', 'cancelled') ORDER BY lower(owner), lower(repo), pr_number, id DESC) t ORDER BY id DESC${cap === undefined ? "" : " LIMIT $1"}`,
      cap === undefined ? [] : [cap]
    )
  );
  return rows.map((row) => mapRow(row as never));
}

/** Postgres twin of {@link findTerminalFollowUpMemory} (see its doc). */
async function findTerminalFollowUpPg(
  tx: SqlClient,
  input: { owner: string; repo: string; prNumber: number; headSha: string },
  mapRow: PgRowMapper
): Promise<ReviewJobRecord | undefined> {
  const rows = asRows<Record<string, unknown>>(
    await tx.unsafe(
      `SELECT * FROM review_jobs WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND head_sha = $4 AND kind = 'follow-up' AND state IN ('failed', 'skipped', 'succeeded', 'cancelled') ORDER BY id DESC LIMIT 1`,
      [input.owner, input.repo, input.prNumber, input.headSha]
    )
  );
  if (!rows[0]) return undefined;
  const latest = mapRow(rows[0] as never);
  return latest.state === "failed" ? latest : undefined;
}

async function followUpInFlightPg(
  tx: SqlClient,
  input: { owner: string; repo: string; prNumber: number }
): Promise<boolean> {
  const rows = asRows<{ id: unknown }>(
    await tx.unsafe(
      `SELECT id FROM review_jobs WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND kind = 'follow-up' AND state IN ('queued', 'leased') LIMIT 1`,
      [input.owner, input.repo, input.prNumber]
    )
  );
  return rows.length > 0;
}

async function insertQueuedFollowUpPg(
  tx: SqlClient,
  row: ReviewJobRecord,
  payload: NonNullable<ReviewJobRecord["payload"]>,
  canonical: { owner: string; repo: string } | null,
  delivery: string,
  mapRow: PgRowMapper
): Promise<ReviewJobRecord | undefined> {
  const rows = asRows<Record<string, unknown>>(
    await tx.unsafe(
      `INSERT INTO review_jobs (job_key, kind, owner, repo, pr_number, head_sha, issue_number, payload, delivery, state, attempt, pr_updated_at) VALUES ($1, 'follow-up', $2, $3, $4, $5, $6, $7::jsonb, $8, 'queued', 0, (SELECT pr_updated_at FROM review_jobs WHERE id = $9)) ON CONFLICT (job_key) WHERE state IN ('queued', 'leased') DO NOTHING RETURNING *`,
      [
        row.jobKey,
        canonical?.owner ?? row.owner,
        canonical?.repo ?? row.repo,
        row.prNumber,
        row.headSha,
        row.issueNumber,
        payload,
        delivery,
        row.id,
      ]
    )
  );
  return rows[0] ? mapRow(rows[0] as never) : undefined;
}
