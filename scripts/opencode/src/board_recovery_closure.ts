/**
 * Recovery-board closure suppression and one-time repair.
 *
 * Closed issues and closed/merged PRs leave both `needs_kick` and `sitting`.
 * Event webhooks mark the object named by the event (whether or not a
 * dependent wakes); reopening lifts the suppression, including repair
 * suppressions. The board consults local ledger reads only on load: the
 * long-standing `closed_pulls` markers plus board-only repair suppressions
 * defined here. No per-load forge scans, no polling, no model-facing tools.
 *
 * Repair is operator-invoked, bounded to one local factory snapshot of the
 * two displayed groups. At most one exact-object forge lookup per distinct
 * candidate. Only confirmed closed issues and closed/merged PRs suppress.
 * Open, missing, rate-limited, unreadable, or mismatched results never
 * suppress. Replaying a snapshot queues no work and preserves history. A
 * reopen processed between a repair read and its write discards the stale
 * observation: suppressions carry the forge-read timestamp and reopens carry
 * their own timestamp, so a stale observation never hides an open object.
 * Repair affects board visibility only.
 */

import { isQueueUnavailable, QueueUnavailableError } from "./sql_client.ts";

interface RecoveryForgePR {
  number?: unknown;
  state?: unknown;
  merged?: unknown;
}

interface RecoveryForgeIssue {
  number?: unknown;
  state?: unknown;
  pull_request?: unknown;
  is_pull?: unknown;
}

interface RecoveryForge {
  getPR?: (owner: string, repo: string, number: number) => Promise<RecoveryForgePR | null | undefined>;
  getIssue?: (owner: string, repo: string, number: number) => Promise<RecoveryForgeIssue | null | undefined>;
}

interface SuppressionRow {
  owner: string;
  repo: string;
  number: number;
  observedAt: number;
}

function foldedKey(owner: string, repo: string, number: number): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;
}

function validCoords(owner: unknown, repo: unknown, number: unknown): number | undefined {
  if (typeof owner !== "string" || !owner.trim()) return undefined;
  if (typeof repo !== "string" || !repo.trim()) return undefined;
  if (typeof number !== "number" || !Number.isInteger(number) || number <= 0) return undefined;
  return number;
}

const suppressionMemory = new WeakMap<object, Map<string, SuppressionRow>>();
const reopenMemory = new WeakMap<object, Map<string, number>>();

function memorySuppressions(sits: object): Map<string, SuppressionRow> {
  let map = suppressionMemory.get(sits);
  if (!map) {
    map = new Map();
    suppressionMemory.set(sits, map);
  }
  return map;
}

function memoryReopens(sits: object): Map<string, number> {
  let map = reopenMemory.get(sits);
  if (!map) {
    map = new Map();
    reopenMemory.set(sits, map);
  }
  return map;
}

function sqlOf(sits: unknown): { unsafe: (sql: string, params?: unknown[]) => Promise<unknown> } | undefined {
  if (!sits || typeof sits !== "object") return undefined;
  const sql = (sits as Record<string, unknown>).sql;
  if (sql && typeof sql === "object" && typeof (sql as { unsafe?: unknown }).unsafe === "function") {
    return sql as { unsafe: (sql: string, params?: unknown[]) => Promise<unknown> };
  }
  return undefined;
}

function asRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

function epochOf(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

const RECOVERY_SUPPRESSIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS recovery_suppressions (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, number)
);
`;

const RECOVERY_REOPENS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS recovery_reopens (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  reopened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, number)
);
`;

export async function ensureRecoveryTables(sql: {
  unsafe: (sql: string, params?: unknown[]) => Promise<unknown>;
}): Promise<void> {
  try {
    await sql.unsafe(RECOVERY_SUPPRESSIONS_SCHEMA_SQL);
  } catch {
    // Best-effort: callers treat ledger failures as no suppression.
  }
  try {
    await sql.unsafe(RECOVERY_REOPENS_SCHEMA_SQL);
  } catch {
    // Best-effort.
  }
}

/** Record a reopen for one object and drop its repair suppression. Every ledger failure surfaces as queue-unavailable so ingress answers 503 and the forge retries instead of acking 202 behind a stale suppression. */
async function recordRecoveryReopen(
  sits: unknown,
  owner: string,
  repo: string,
  number: number,
  atMs?: number
): Promise<void> {
  const n = validCoords(owner, repo, number);
  if (n === undefined) return;
  const at = Number.isFinite(atMs) ? Number(atMs) : Date.now();
  const key = foldedKey(owner, repo, n);
  if (sits && typeof sits === "object") {
    try {
      memoryReopens(sits as object).set(key, at);
    } catch {
      // Best-effort.
    }
    try {
      memorySuppressions(sits as object).delete(key);
    } catch {
      // Best-effort.
    }
  }
  const sql = sqlOf(sits);
  if (!sql) return;
  await ensureRecoveryTables(sql);
  try {
    const existing = asRows<{ one: unknown }>(
      await sql.unsafe(
        `SELECT 1 AS one FROM recovery_reopens WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3 LIMIT 1`,
        [owner, repo, n]
      )
    );
    if (existing.length > 0) {
      await sql.unsafe(
        `UPDATE recovery_reopens SET reopened_at = to_timestamp($4 / 1000.0) WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3`,
        [owner, repo, n, at]
      );
    } else {
      await sql.unsafe(
        `INSERT INTO recovery_reopens (owner, repo, number, reopened_at) VALUES ($1, $2, $3, to_timestamp($4 / 1000.0)) ON CONFLICT (owner, repo, number) DO UPDATE SET reopened_at = EXCLUDED.reopened_at`,
        [owner, repo, n, at]
      );
    }
  } catch (err) {
    // A ledger outage must fail closed so the caller answers 503 and the
    // forge retries; acking 202 would strand the open object behind a stale
    // suppression. The production client already wraps SQL failures; wrap
    // anything else (test fakes, foreign clients) the same way so every
    // ingress path maps a failed clear to 503.
    throw isQueueUnavailable(err) ? err : new QueueUnavailableError(err);
  }
  try {
    await sql.unsafe(
      `DELETE FROM recovery_suppressions WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3`,
      [owner, repo, n]
    );
  } catch (err) {
    throw isQueueUnavailable(err) ? err : new QueueUnavailableError(err);
  }
}

async function readReopenAt(sits: unknown, owner: string, repo: string, n: number): Promise<number | undefined> {
  if (sits && typeof sits === "object") {
    try {
      const at = memoryReopens(sits as object).get(foldedKey(owner, repo, n));
      if (Number.isFinite(at)) return Number(at);
    } catch {
      // Fall through to SQL.
    }
  }
  const sql = sqlOf(sits);
  if (!sql) return undefined;
  try {
    const rows = asRows<{ reopened_at: unknown }>(
      await sql.unsafe(
        `SELECT reopened_at FROM recovery_reopens WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3 LIMIT 1`,
        [owner, repo, n]
      )
    );
    const at = epochOf(rows[0]?.reopened_at);
    return Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined;
  }
}

async function readSuppression(
  sits: unknown,
  owner: string,
  repo: string,
  n: number
): Promise<SuppressionRow | undefined> {
  if (sits && typeof sits === "object") {
    try {
      const row = memorySuppressions(sits as object).get(foldedKey(owner, repo, n));
      if (row) return { ...row };
    } catch {
      // Fall through to SQL.
    }
  }
  const sql = sqlOf(sits);
  if (!sql) return undefined;
  try {
    const rows = asRows<{ owner: unknown; repo: unknown; number: unknown; observed_at: unknown }>(
      await sql.unsafe(
        `SELECT owner, repo, number, observed_at FROM recovery_suppressions WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3 LIMIT 1`,
        [owner, repo, n]
      )
    );
    const row = rows[0];
    if (!row) return undefined;
    const at = epochOf(row.observed_at);
    const num = typeof row.number === "bigint" ? Number(row.number) : Number(row.number);
    if (!Number.isFinite(at) || !Number.isFinite(num)) return undefined;
    return { owner: String(row.owner), repo: String(row.repo), number: num, observedAt: at };
  } catch {
    return undefined;
  }
}

/** True when a repair suppression hides this object (observed after the last reopen). Never throws. */
async function isRecoverySuppressed(sits: unknown, owner: string, repo: string, number: number): Promise<boolean> {
  const n = validCoords(owner, repo, number);
  if (n === undefined) return false;
  try {
    const [suppression, reopenAt] = await Promise.all([
      readSuppression(sits, owner, repo, n),
      readReopenAt(sits, owner, repo, n),
    ]);
    if (!suppression) return false;
    if (reopenAt !== undefined && Number.isFinite(reopenAt) && suppression.observedAt <= reopenAt) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Record a confirmed closure observed at `observedAt`. Discards observations
 * obtained before a reopen processed for that object. Returns true when the
 * object is now suppressed. Never queues work and never touches job history.
 */
async function suppressRecoveryClosed(
  sits: unknown,
  owner: string,
  repo: string,
  number: number,
  observedAt: number
): Promise<boolean> {
  const n = validCoords(owner, repo, number);
  if (n === undefined) return false;
  const observed = Number.isFinite(observedAt) ? Number(observedAt) : Date.now();
  try {
    const reopenAt = await readReopenAt(sits, owner, repo, n);
    if (reopenAt !== undefined && Number.isFinite(reopenAt) && observed <= reopenAt) return false;
  } catch {
    // Best-effort read: fall through and attempt the write.
  }
  if (sits && typeof sits === "object") {
    try {
      memorySuppressions(sits as object).set(foldedKey(owner, repo, n), {
        owner,
        repo,
        number: n,
        observedAt: observed,
      });
    } catch {
      // Best-effort.
    }
  }
  const sql = sqlOf(sits);
  if (!sql) {
    try {
      const reopenAt = await readReopenAt(sits, owner, repo, n);
      if (reopenAt !== undefined && Number.isFinite(reopenAt) && observed <= reopenAt) {
        try {
          if (sits && typeof sits === "object") memorySuppressions(sits as object).delete(foldedKey(owner, repo, n));
        } catch {
          // Best-effort.
        }
        return false;
      }
    } catch {
      // Best-effort.
    }
    return true;
  }
  await ensureRecoveryTables(sql);
  try {
    const reopenAt = await readReopenAt(sits, owner, repo, n);
    if (reopenAt !== undefined && Number.isFinite(reopenAt) && observed <= reopenAt) {
      try {
        if (sits && typeof sits === "object") memorySuppressions(sits as object).delete(foldedKey(owner, repo, n));
      } catch {
        // Best-effort.
      }
      try {
        await sql.unsafe(
          `DELETE FROM recovery_suppressions WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3`,
          [owner, repo, n]
        );
      } catch {
        // Best-effort.
      }
      return false;
    }
    const existing = asRows<{ one: unknown }>(
      await sql.unsafe(
        `SELECT 1 AS one FROM recovery_suppressions WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3 LIMIT 1`,
        [owner, repo, n]
      )
    );
    if (existing.length > 0) {
      await sql.unsafe(
        `UPDATE recovery_suppressions SET observed_at = to_timestamp($4 / 1000.0) WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3`,
        [owner, repo, n, observed]
      );
    } else {
      await sql.unsafe(
        `INSERT INTO recovery_suppressions (owner, repo, number, observed_at) VALUES ($1, $2, $3, to_timestamp($4 / 1000.0)) ON CONFLICT (owner, repo, number) DO UPDATE SET observed_at = EXCLUDED.observed_at`,
        [owner, repo, n, observed]
      );
    }
    return true;
  } catch {
    // A ledger outage must not hide or expose cards: report not suppressed
    // and let the board fall back to the event markers. Memory already holds
    // the observation for this process.
    try {
      const mem =
        sits && typeof sits === "object"
          ? memorySuppressions(sits as object).get(foldedKey(owner, repo, n))
          : undefined;
      if (mem) return true;
    } catch {
      // Best-effort.
    }
    return false;
  }
}

/**
 * Board read-time check: event closed markers (capped prefix list plus one
 * local per-row read that reaches beyond the old marker window) or a repair
 * suppression observed after the last reopen. Never throws; uncertain
 * identity or closure stays under the ordinary board rules.
 */
export async function isBoardCandidateClosed(
  sits: unknown,
  closedKeys: Set<string> | undefined,
  owner: string,
  repo: string,
  number: number,
  key?: string
): Promise<boolean> {
  const n = validCoords(owner, repo, number);
  if (n === undefined) return false;
  if (typeof owner !== "string" || !owner.trim()) return false;
  if (typeof repo !== "string" || !repo.trim()) return false;
  const folded = typeof key === "string" && key ? key : foldedKey(owner, repo, n);
  if (closedKeys && closedKeys.has(folded)) return true;
  try {
    const isPullClosed = (sits as { isPullClosed?: unknown } | null | undefined)?.isPullClosed;
    if (typeof isPullClosed === "function") {
      try {
        const closed = await (isPullClosed as (o: string, r: string, num: number) => Promise<unknown>).call(
          sits,
          owner,
          repo,
          n
        );
        if (closed === true) return true;
      } catch {
        // Best-effort: fall through to repair suppressions.
      }
    }
  } catch {
    // Best-effort.
  }
  try {
    if (await isRecoverySuppressed(sits, owner, repo, n)) return true;
  } catch {
    // Best-effort.
  }
  return false;
}

function prStateOf(pr: RecoveryForgePR | null | undefined): string {
  if (!pr || typeof pr !== "object") return "";
  return typeof pr.state === "string" ? pr.state.trim().toLowerCase() : "";
}

function issueStateOf(issue: RecoveryForgeIssue | null | undefined): string {
  if (!issue || typeof issue !== "object") return "";
  return typeof issue.state === "string" ? issue.state.trim().toLowerCase() : "";
}

function isRateLimitedError(err: unknown): boolean {
  const text = `${err instanceof Error ? `${err.name} ${err.message}` : String(err ?? "")}`.toLowerCase();
  return (
    text.includes("rate limit") ||
    text.includes("rate-limit") ||
    text.includes("ratelimit") ||
    text.includes("429") ||
    (text.includes("403") && text.includes("limit"))
  );
}

async function confirmedClosedPR(
  forge: RecoveryForge | undefined,
  owner: string,
  repo: string,
  number: number
): Promise<boolean> {
  if (!forge || typeof forge.getPR !== "function") return false;
  let pr: RecoveryForgePR | null | undefined;
  try {
    pr = await forge.getPR(owner, repo, number);
  } catch (err) {
    void isRateLimitedError(err);
    return false;
  }
  if (!pr || typeof pr !== "object") return false;
  if (typeof pr.number === "number" && Number.isFinite(pr.number) && pr.number !== number) return false;
  if (pr.merged === true) return true;
  const state = prStateOf(pr);
  if (state === "") return false;
  if (state === "closed") return true;
  if (state === "open") return false;
  return false;
}

async function confirmedClosedIssue(
  forge: RecoveryForge | undefined,
  owner: string,
  repo: string,
  number: number
): Promise<boolean> {
  if (!forge || typeof forge.getIssue !== "function") return false;
  let issue: RecoveryForgeIssue | null | undefined;
  try {
    issue = await forge.getIssue(owner, repo, number);
  } catch (err) {
    void isRateLimitedError(err);
    return false;
  }
  if (!issue || typeof issue !== "object") return false;
  if (typeof issue.number === "number" && Number.isFinite(issue.number) && issue.number !== number) return false;
  const state = issueStateOf(issue);
  if (state === "") return false;
  if (state === "closed") return true;
  return false;
}

interface RecoveryBoardItem {
  owner?: unknown;
  repo?: unknown;
  number?: unknown;
  kind?: unknown;
  reason?: unknown;
  isPull?: unknown;
  unverified?: unknown;
  forge?: unknown;
}

interface RepairRecoverySnapshotInput {
  needs_kick?: unknown;
  needsKick?: unknown;
  sitting?: unknown;
  sitting_on_purpose?: unknown;
  sittingOnPurpose?: unknown;
  items?: unknown;
}

function toBoardItems(value: unknown): RecoveryBoardItem[] {
  if (!Array.isArray(value)) return [];
  const out: RecoveryBoardItem[] = [];
  for (const entry of value) {
    if (entry && typeof entry === "object") out.push(entry as RecoveryBoardItem);
  }
  return out;
}

function snapshotItems(snapshot: unknown): RecoveryBoardItem[] {
  if (Array.isArray(snapshot)) return toBoardItems(snapshot);
  if (!snapshot || typeof snapshot !== "object") return [];
  const rec = snapshot as RepairRecoverySnapshotInput & Record<string, unknown>;
  if (Array.isArray(rec.items)) return toBoardItems(rec.items);
  const out: RecoveryBoardItem[] = [];
  for (const key of ["needs_kick", "needsKick", "sitting", "sitting_on_purpose", "sittingOnPurpose"] as const) {
    out.push(...toBoardItems(rec[key]));
  }
  // A bare BoardGroups-shaped snapshot without the two known keys but with
  // in_progress only carries no recovery cards: stop without extra reads.
  return out;
}

function sitsOf(store: unknown): unknown {
  if (!store || typeof store !== "object") return undefined;
  const rec = store as Record<string, unknown>;
  if (rec.sits && typeof rec.sits === "object") return rec.sits;
  // A RouterSitStore passed directly also carries the marker methods.
  if (typeof rec.isPullClosed === "function" || typeof rec.markPullClosed === "function") return store;
  return undefined;
}

function forgeOf(...candidates: unknown[]): RecoveryForge | undefined {
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const rec = candidate as Record<string, unknown>;
    if (typeof rec.getPR === "function" || typeof rec.getIssue === "function") {
      return candidate as RecoveryForge;
    }
    for (const key of ["forge", "api", "tracker", "forgeApi"]) {
      const nested = rec[key];
      if (nested && typeof nested === "object") {
        const nrec = nested as Record<string, unknown>;
        if (typeof nrec.getPR === "function" || typeof nrec.getIssue === "function") {
          return nested as RecoveryForge;
        }
      }
    }
  }
  return undefined;
}

function snapshotOf(...candidates: unknown[]): unknown {
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
    if (!candidate || typeof candidate !== "object") continue;
    const rec = candidate as Record<string, unknown>;
    if (
      Array.isArray(rec.needs_kick) ||
      Array.isArray(rec.needsKick) ||
      Array.isArray(rec.sitting) ||
      Array.isArray(rec.sitting_on_purpose) ||
      Array.isArray(rec.items)
    ) {
      return candidate;
    }
  }
  return undefined;
}

function storeOf(...candidates: unknown[]): unknown {
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const rec = candidate as Record<string, unknown>;
    if (rec.sits && typeof rec.sits === "object") return candidate;
    if (typeof rec.isPullClosed === "function" || typeof rec.markPullClosed === "function") return candidate;
    if (typeof rec.listTerminalReviews === "function") return candidate;
  }
  return undefined;
}

function localForgeOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const rec = input as Record<string, unknown>;
  for (const key of ["localForge", "forge", "servingForge"]) {
    const value = rec[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim().toLowerCase();
  }
  return undefined;
}

type RepairCandidateKind = "pr" | "issue" | "skip";

function repairKindFor(item: RecoveryBoardItem): RepairCandidateKind {
  const kind = typeof item.kind === "string" ? item.kind.trim().toLowerCase() : "";
  const reason = typeof item.reason === "string" ? item.reason.trim().toLowerCase() : "";
  if (kind === "review") return "pr";
  if (kind === "implement") return "issue";
  if (kind === "follow-up" || kind === "followup" || reason === "strict-refresh-needs-kick") return "pr";
  if (kind === "sit" || kind === "") {
    if (item.isPull === true) return "pr";
    if (reason === "waiting-maintainer" || reason === "shared-ci-wait") return "pr";
    if (reason === "implement-latch" || reason === "no-changes") return "issue";
    // Most remaining sit reasons name PR pickup refusals; defaulting those to
    // the PR lookup keeps one exact-object read while issue-backed latch and
    // no-change sits use the issue lookup above.
    if (
      reason === "foreign-branch" ||
      reason === "no-closer" ||
      reason === "not-labeled" ||
      reason === "no-write-access" ||
      reason === "conflict-ignored" ||
      reason === "push-unregistered" ||
      reason === "ci-not-completed" ||
      reason === "draft-wip" ||
      reason === "terminal-result" ||
      reason === "repo-mutex"
    ) {
      return "pr";
    }
    // Truly uncertain sits stay under the ordinary board rules: no lookup.
    if (item.unverified === true) return "skip";
    return "skip";
  }
  return "skip";
}

interface RepairRecoveryResult {
  suppressed: number;
  checked: number;
  skipped: number;
}

/**
 * One-time operator repair for the displayed recovery cards in one local
 * factory snapshot. Bounded: at most one exact-object forge lookup per
 * distinct candidate, snapshot rows only (never a follow-on page). Only
 * confirmed closed issues and closed/merged PRs suppress. Open, missing,
 * rate-limited, unreadable, or mismatched results never suppress. Replaying
 * the snapshot queues no work and preserves history. A reopen between the
 * repair read and its write discards the stale observation.
 */
export async function repairRecoveryBoardSnapshot(...args: unknown[]): Promise<RepairRecoveryResult> {
  const opts = (
    args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])
      ? (args[0] as Record<string, unknown>)
      : {}
  ) as Record<string, unknown>;
  const store = storeOf(opts.store, opts.reviewStore, opts.queue, opts.ledger, ...args) ?? opts;
  const sits = sitsOf(store) ?? storeOf(...args) ?? opts.sits ?? store;
  const forge = forgeOf(opts.forge, opts.api, opts.tracker, ...args);
  const snapshot = snapshotOf(opts.snapshot, opts.groups, opts.board, opts.displayed, ...args) ?? opts;
  const localForge =
    localForgeOf(opts) ?? (typeof opts.forgeName === "string" ? String(opts.forgeName).toLowerCase() : undefined);
  const items = snapshotItems(snapshot);
  const observedAt = Number.isFinite(opts.observedAt) ? Number(opts.observedAt) : Date.now();
  const repairStart = Number.isFinite(opts.repairStart) ? Number(opts.repairStart) : observedAt;
  if (items.length === 0 || !forge) return { suppressed: 0, checked: 0, skipped: items.length };
  const seen = new Map<string, { owner: string; repo: string; number: number; kind: RepairCandidateKind }>();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (localForge && typeof item.forge === "string" && item.forge.trim() !== "") {
      if (item.forge.trim().toLowerCase() !== localForge) continue;
    }
    const owner = typeof item.owner === "string" ? item.owner.trim() : "";
    const repo = typeof item.repo === "string" ? item.repo.trim() : "";
    const number = typeof item.number === "number" && Number.isInteger(item.number) ? item.number : undefined;
    const n = validCoords(owner, repo, number);
    if (n === undefined) continue;
    const key = foldedKey(owner, repo, n);
    if (seen.has(key)) continue;
    const kind = repairKindFor(item);
    if (kind === "skip") continue;
    seen.set(key, { owner, repo, number: n, kind });
  }
  let suppressed = 0;
  let checked = 0;
  for (const candidate of seen.values()) {
    checked += 1;
    let closed = false;
    try {
      closed =
        candidate.kind === "pr"
          ? await confirmedClosedPR(forge, candidate.owner, candidate.repo, candidate.number)
          : await confirmedClosedIssue(forge, candidate.owner, candidate.repo, candidate.number);
    } catch {
      closed = false;
    }
    if (!closed) continue;
    try {
      const ok = await suppressRecoveryClosed(sits, candidate.owner, candidate.repo, candidate.number, repairStart);
      if (ok) suppressed += 1;
    } catch {
      // Best-effort: a ledger outage never fails the repair batch.
    }
  }
  return { suppressed, checked, skipped: items.length - checked };
}

/**
 * Event-path settle for a closed issue: probe the live issue when the forge
 * can answer, mark the closure whether or not a dependent wakes, and leave
 * the card under the ordinary rules when the live object is open or the
 * closure is uncertain. Duplicate deliveries are safe. Never throws for
 * probe failures; ledger outages propagate so callers can answer 503.
 */
export async function maybeMarkIssueClosed(
  sits: unknown,
  api:
    | {
        getIssue?: (
          owner: string,
          repo: string,
          number: number
        ) => Promise<{ number?: unknown; state?: unknown } | null | undefined>;
      }
    | undefined,
  owner: string,
  repo: string,
  number: number,
  logger?: (message: string) => void
): Promise<{ marked: boolean; open: boolean }> {
  const n = validCoords(owner, repo, number);
  if (n === undefined) return { marked: false, open: false };
  const getIssue = (api as { getIssue?: unknown } | undefined)?.getIssue;
  if (typeof getIssue !== "function") {
    try {
      await (
        sits as { markPullClosed?: (o: string, r: string, num: number) => Promise<unknown> } | null | undefined
      )?.markPullClosed?.(owner, repo, n);
    } catch (err) {
      logger?.(`closed marker remember failed: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
    return { marked: true, open: false };
  }
  let issue: { number?: unknown; state?: unknown } | null | undefined;
  try {
    issue = await (
      getIssue as (
        o: string,
        r: string,
        num: number
      ) => Promise<{ number?: unknown; state?: unknown } | null | undefined>
    ).call(api, owner, repo, n);
  } catch (err) {
    logger?.(`close probe unreadable: ${owner}/${repo}#${n}; keeping rows`);
    void err;
    return { marked: false, open: false };
  }
  if (!issue || typeof issue !== "object") {
    logger?.(`close probe unreadable: ${owner}/${repo}#${n}; keeping rows`);
    return { marked: false, open: false };
  }
  if (typeof issue.number === "number" && Number.isFinite(issue.number) && issue.number !== n) {
    logger?.(`close probe mismatched: ${owner}/${repo}#${n}; keeping rows`);
    return { marked: false, open: false };
  }
  const state = typeof issue.state === "string" ? issue.state.trim().toLowerCase() : "";
  if (state === "open") {
    // Live-open: lift suppression through the one shared reopen helper so
    // the legacy closed marker and the repair suppression clear together.
    // A ledger outage propagates so the caller can answer 503 and the forge
    // retries; other failures stay best-effort on this close-probe path.
    try {
      await handleRecoveryReopen(sits, owner, repo, n);
    } catch (err) {
      if (isQueueUnavailable(err)) throw err;
      logger?.(`closed marker clear failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    logger?.(`close skipped: issue ${owner}/${repo}#${n} is open again`);
    return { marked: false, open: true };
  }
  if (state !== "closed") {
    logger?.(`close probe unreadable: ${owner}/${repo}#${n}; keeping rows`);
    return { marked: false, open: false };
  }
  try {
    await (
      sits as { markPullClosed?: (o: string, r: string, num: number) => Promise<unknown> } | null | undefined
    )?.markPullClosed?.(owner, repo, n);
  } catch (err) {
    logger?.(`closed marker remember failed: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
  return { marked: true, open: false };
}

/** Live-open evidence for the recovery board: reopen actions only. A `synchronize` push is not reopen evidence: pushes to the head branch also arrive for closed pulls (`pull_request.state` stays `closed`), so clearing on synchronize would unhide confirmed-closed PRs. An open-state synchronize still clears through the webhook path, which checks the payload state. */
export function isRecoveryReopenAction(action: string | undefined): boolean {
  return action === "opened" || action === "reopened" || action === "ready_for_review";
}

/** Drop the legacy closed marker and the repair suppression for one object in one ledger tx. */
export async function clearRecoveryClosedTx(
  tx: { unsafe: (sql: string, params?: unknown[]) => Promise<unknown> },
  owner: string,
  repo: string,
  number: number
): Promise<void> {
  await tx.unsafe(
    `DELETE FROM closed_pulls WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3`,
    [owner, repo, number]
  );
  await tx.unsafe(
    `DELETE FROM recovery_suppressions WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3`,
    [owner, repo, number]
  );
}

/** Reopen for an issue or an unmerged PR: the one shared helper that clears the legacy closed marker and the repair suppression together. Every clear failure surfaces as queue-unavailable so ingress answers 503 and the forge retries; the delivery stays unmarked instead of acking 202 behind a stale suppression. */
export async function handleRecoveryReopen(sits: unknown, owner: string, repo: string, number: number): Promise<void> {
  const n = validCoords(owner, repo, number);
  if (n === undefined) return;
  try {
    await (
      sits as { clearPullClosed?: (o: string, r: string, num: number) => Promise<unknown> } | null | undefined
    )?.clearPullClosed?.(owner, repo, n);
  } catch (err) {
    throw isQueueUnavailable(err) ? err : new QueueUnavailableError(err);
  }
  await recordRecoveryReopen(sits, owner, repo, n);
}

/** Open-state-gated pull reopen: `synchronize` clears only when the payload says open. */
export function isRecoveryPullReopen(action: string | undefined, state: string | undefined): boolean {
  if (action === "opened" || action === "reopened" || action === "ready_for_review") return true;
  return (action === "synchronize" || action === "synchronized") && state === "open";
}

/** Webhook reopen: split `owner/repo` and lift suppression through the shared helper. Malformed coordinates are ignored; every clear failure propagates as queue-unavailable so ingress answers 503 and the forge retries (never a swallowed best-effort catch before a 202). */
export async function clearRecoveryReopen(sits: unknown, fullName: string, number: number): Promise<void> {
  const [owner, repo] = String(fullName ?? "").split("/");
  if (!owner || !repo) return;
  await handleRecoveryReopen(sits, owner, repo, number);
}

/** Back-compat alias: the reopen clear is durable, not best-effort. */
export const clearRecoveryReopenBestEffort = clearRecoveryReopen;

/** Webhook close: split `owner/repo` and record closure. A live-open probe lifts suppression through the shared reopen helper, so a queue-unavailable ledger failure propagates and ingress answers 503 with a forge retry; every other failure stays best-effort. */
export async function markRecoveryIssueClosed(
  sits: unknown,
  api:
    | {
        getIssue?: (
          owner: string,
          repo: string,
          number: number
        ) => Promise<{ number?: unknown; state?: unknown } | null | undefined>;
      }
    | undefined,
  fullName: string,
  number: number,
  logger?: (message: string) => void
): Promise<void> {
  try {
    const [owner, repo] = String(fullName ?? "").split("/");
    if (!owner || !repo) return;
    try {
      await maybeMarkIssueClosed(sits, api, owner, repo, number, logger);
    } catch (err) {
      if (isQueueUnavailable(err)) throw err;
      // Best-effort marker only.
    }
  } catch (err) {
    if (isQueueUnavailable(err)) throw err;
    // Best-effort marker only.
  }
}

/** Back-compat alias: queue-unavailable failures still propagate to a 503. */
export const markRecoveryIssueClosedBestEffort = markRecoveryIssueClosed;
