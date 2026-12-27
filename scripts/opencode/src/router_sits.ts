import * as MW from "./maintainer_wait_store.ts";
import { sitForOwnedReason } from "./pr_decision.ts";
import { isHeadSettingsFailureReason } from "./repo_settings.ts";
import { type SqlClient, wrapSqlError } from "./sql_client.ts";
import { errorMessage } from "./util/error.ts";

export {
  clearSettledMaintainerWaitBestEffort,
  MAINTAINER_WAITS_SCHEMA_SQL,
  rememberMaintainerWaitBestEffort,
} from "./maintainer_wait_store.ts";

/**
 * Why Jumi is sitting still for one pull or issue.
 *
 * The router mailbox accepts a deliberate refusal as 202-skip (counted in
 * `jumi_webhooks_total{result="skipped"}`) and then forgets it. The board
 * cannot show that state, so the router remembers the last closed reason per
 * object in `router_sits` — one current record per pull or issue.
 *
 * - Sits live outside `review_jobs`. The in-flight uniqueness index on
 *   `review_jobs(job_key)` must never fight a watching row.
 * - Reason codes are a closed set shared with later kick work. An unknown
 *   reason never creates a sit, so it can never grow a kick button.
 * - No reconciler: no periodic scan invents or expires rows. `decided_at`
 *   keeps the age of the decision visible for the board.
 * - Push events are out of scope and never touch sits.
 */

const ROUTER_SIT_REASONS = [
  "ci-not-completed",
  "draft-wip",
  "foreign-branch",
  "no-closer",
  "implement-latch",
  "no-changes",
  "terminal-result",
  "repo-mutex",
  "no-write-access",
  "not-labeled",
  "conflict-ignored",
  "waiting-maintainer",
  "shared-ci-wait",
  "push-unregistered",
] as const;

export type RouterSitReason = (typeof ROUTER_SIT_REASONS)[number];

const REASON_SET = new Set<string>(ROUTER_SIT_REASONS);

export function isKickableSitReason(reason: string | null | undefined): reason is RouterSitReason {
  return typeof reason === "string" && REASON_SET.has(reason);
}

export interface RouterSitRecord {
  owner: string;
  repo: string;
  number: number;
  reason: RouterSitReason;
  /** Epoch ms when the router last decided this sit. Visible age for the board. */
  decidedAt: number;
  updatedAt: number;
}

export const ROUTER_SITS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS router_sits (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  reason TEXT NOT NULL,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, number)
);
`;

/**
 * Map a router-computed skip string to a closed sit code.
 * Returns undefined for unknown reasons (no kick button) and for skips that
 * must never create a record: ping, bad signature (handled before routing),
 * unsupported actions/events, repository policy refusals, malformed payloads,
 * and closes/merges that clear instead of sitting.
 *
 * The input must be the reason the router already computed, never a new guess.
 */
export function normalizeSitReason(reason: string | null | undefined): RouterSitReason | undefined {
  if (!reason) return undefined;
  const text = reason.trim();
  if (!text) return undefined;

  // Texts owned by the decision table (skip reasons plus the round-cap hold
  // alias) map through the parsed row. The router-computed list below stays
  // exactly as is for everything the router itself computed.
  const owned = sitForOwnedReason(reason);
  if (owned.owned) return owned.sit;

  // Never sit on these: no kick, no record.
  if (text === "ping") return undefined;
  if (text.startsWith("unsupported action ")) return undefined;
  if (text.startsWith("unsupported event ")) return undefined;
  if (text === "repository not allowed") return undefined;
  if (text.includes("is not allowed")) return undefined;
  if (text.includes("does not match configured Gitea origin")) return undefined;
  if (text.startsWith("malformed ")) return undefined;
  if (text === "malformed workflow_job payload" || text === "malformed status payload") return undefined;
  if (text === "malformed push payload" || text === "malformed check_run payload") return undefined;
  if (text === "no matching pull request") return undefined;
  if (text === "not an in-scope jumi pull request") return undefined;
  if (text === "no managed jumi PRs") return undefined;
  if (text === "no blocked issues to wake") return undefined;
  if (text === "no waiting issues to wake") return undefined;
  if (text === "no open jumi closing PR") return undefined;
  if (text === "bot still assigned") return undefined;
  if (text === "sender is bot") return undefined;
  if (text === "sender ignored") return undefined;
  if (text === "empty comment body") return undefined;
  if (text === "jumi internal comment") return undefined;
  if (text === "jumi review status") return undefined;
  if (text === "not a pull request comment") return undefined;
  if (text === "pull request issue") return undefined;
  if (text === "unlabeled other label") return undefined;
  // Closes / merges / head moves clear instead of sitting.
  if (text === "pull request not open") return undefined;
  if (text === "issue not open") return undefined;
  if (text === "issue is closed") return undefined;
  if (text.startsWith("PR is ")) return undefined;
  if (text === "PR is already merged") return undefined;
  if (text.startsWith("PR head changed from ")) return undefined;
  if (text.startsWith("Incomplete review:")) return undefined;
  if (text === "head moved") return undefined;
  if (text === "unassigned") return undefined;
  if (text === "incomplete") return undefined;
  if (text === "success trailer") return undefined;
  if (text === "failed to load issue") return undefined;
  if (text.startsWith("failed to load ")) return undefined;
  if (text.startsWith("failed to re-check")) return undefined;
  if (text.startsWith("failed to set dependency")) return undefined;
  if (text.startsWith("failed to load candidate")) return undefined;
  if (text.startsWith("failed to load dependencies")) return undefined;

  // CI not completed: the router saw a sibling check that has not finished.
  if (text.startsWith("workflow_job ")) return "ci-not-completed";
  if (text === "workflow_job not completed") return "ci-not-completed";
  if (text.startsWith("status ")) return "ci-not-completed";
  if (text === "status not completed") return "ci-not-completed";
  if (text.startsWith("check_run ")) return "ci-not-completed";
  if (text === "check_run not completed") return "ci-not-completed";

  // Draft / WIP.
  if (text === "draft or WIP pull request") return "draft-wip";
  if (text === "PR title disables review") return "draft-wip";

  // Foreign branch.
  if (text === "fork pull request") return "foreign-branch";

  // No closer.
  if (text === "no closer") return "no-closer";
  if (text === "no closing issue") return "no-closer";
  if (text === "closing issue mismatch") return "no-closer";

  // Implement latch (closing issue already owned by the issue job) sits on
  // purpose with no button; a stuck latch sits kickable until the board
  // clears it with a stuck kick (follow-up, or conflict resolution on a
  // conflict-capped latch or unmergeable pull).
  if (text === "closing issue already assigned") return "repo-mutex";
  if (text === "claim is live") return "repo-mutex";

  // No changes: implement finished with nothing to ship.
  if (text === "no-changes") return "no-changes";

  // Sender without write access.
  if (text === "sender lacks write access") return "no-write-access";
  if (text === "sender not on trusted list") return "no-write-access";
  if (text === "PR author cannot push to the base repository") return "no-write-access";

  // Not labeled / not assigned: the object is not picked up.
  if (text === "not labeled jumi" || text.startsWith("not labeled ")) return "not-labeled";
  if (text === "not assigned to bot") return "not-labeled";
  if (text === "labeled other label") return "not-labeled";
  if (text === "not a jumi pull request") return "not-labeled";

  // Maintainer-only review question: the worker cannot act, a human answers on the forge.
  if (text === "waiting on maintainer") return "waiting-maintainer";
  if (text === "waiting-maintainer") return "waiting-maintainer";
  // Router-side maintainer-hold release that kept the hold: still waiting.
  if (text.startsWith("maintainer hold kept")) return "waiting-maintainer";
  // Release-only skips that must not read as a generic not-labeled pickup sit.
  if (text === "maintainer hold disabled") return undefined;
  if (text === "no held maintainer review") return undefined;
  if (text.startsWith("maintainer hold skipped")) return undefined;
  if (text === "failed to load pull request") return undefined;
  // Shared CI waiter: distinct waiting sit so waiters never read as a maintainer question.
  if (text.startsWith("waiting on #")) return "shared-ci-wait";

  // Push-confirmation exhaustion: Jumi pushed but the forge never registered it.
  if (text.startsWith("forge did not register push ")) return "push-unregistered";

  // Invalid head settings: requeueing the same commit can only skip the same
  // way, so the board shows it as waiting on a change to the pull instead of
  // offering a same-commit requeue.
  if (isHeadSettingsFailureReason(text)) {
    return "terminal-result";
  }

  return undefined;
}

type SitMatchDelete = (o: string, r: string, n: number, reason: RouterSitReason, at: number) => Promise<boolean>;

export interface RouterSitStore extends MW.MaintainerWaitMethods {
  migrate(): Promise<void>;
  remember(owner: string, repo: string, number: number, reason: RouterSitReason): Promise<void>;
  /** Insert a sit only when no case-insensitive row exists; true when inserted. */
  rememberIfAbsent?(owner: string, repo: string, number: number, reason: RouterSitReason): Promise<boolean>;
  clear(owner: string, repo: string, number: number): Promise<void>;
  /** Conditional delete matching case-folded coordinates, exact reason, and epoch-ms decidedAt; true when deleted. */
  clearIfMatch: SitMatchDelete;
  /** Alias of `clearIfMatch`. */
  clearIfUnchanged: SitMatchDelete;
  get(owner: string, repo: string, number: number): Promise<RouterSitRecord | undefined>;
  list(): Promise<RouterSitRecord[]>;
  /** Forge-free closed/merged marker for the board requeue filter. Set from the closed/merged webhook path, cleared on reopen. */
  markPullClosed?(owner: string, repo: string, number: number): Promise<void>;
  clearPullClosed?(owner: string, repo: string, number: number): Promise<void>;
  /** Forge-free closed check for the engine backstop. Absent means unknown (not closed). */
  isPullClosed?(owner: string, repo: string, number: number): Promise<boolean>;
  listClosedPulls?(): Promise<ClosedPullRecord[]>;
}

export interface ClosedPullRecord {
  owner: string;
  repo: string;
  number: number;
}

/** Shared board-list bound. Memory and Postgres must drop the same tail. */
export const ROUTER_SIT_LIST_LIMIT = 500;

function compareSitKey(a: ClosedPullRecord, b: ClosedPullRecord): number {
  if (a.owner !== b.owner) return a.owner < b.owner ? -1 : 1;
  if (a.repo !== b.repo) return a.repo < b.repo ? -1 : 1;
  return a.number - b.number;
}

function capSitList<T extends ClosedPullRecord>(rows: T[]): T[] {
  return rows.sort(compareSitKey).slice(0, ROUTER_SIT_LIST_LIMIT);
}

export const CLOSED_PULLS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS closed_pulls (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  closed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, number)
);
`;

export class MemoryRouterSitStore implements RouterSitStore {
  private readonly rows = new Map<string, RouterSitRecord>();
  private readonly closed = new Map<string, ClosedPullRecord>();
  private readonly maintainerWaits = new Map<string, MW.MaintainerWaitRecord>();

  private key(owner: string, repo: string, number: number): string {
    // Forge logins are case-insensitive: `Acme/Demo#892` and `acme/demo#892`
    // share one entry, matching `maintainerWaitKey`/`boardWaitKey`.
    return `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;
  }

  async migrate(): Promise<void> {}

  async remember(owner: string, repo: string, number: number, reason: RouterSitReason): Promise<void> {
    if (!isKickableSitReason(reason)) return;
    if (!owner || !repo || !Number.isFinite(number)) return;
    const now = Date.now();
    this.rows.set(this.key(owner, repo, number), { owner, repo, number, reason, decidedAt: now, updatedAt: now });
  }

  async rememberIfAbsent(owner: string, repo: string, number: number, reason: RouterSitReason): Promise<boolean> {
    if (!isKickableSitReason(reason)) return false;
    if (!owner || !repo || !Number.isFinite(number)) return false;
    if (this.rows.has(this.key(owner, repo, number))) return false;
    await this.remember(owner, repo, number, reason);
    return true;
  }

  async clear(owner: string, repo: string, number: number): Promise<void> {
    this.rows.delete(this.key(owner, repo, number));
  }

  async clearIfMatch(o: string, r: string, n: number, reason: RouterSitReason, at: number): Promise<boolean> {
    if (!isKickableSitReason(reason)) return false;
    if (!o || !r || !Number.isFinite(n) || !Number.isFinite(at)) return false;
    const key = this.key(o, r, n);
    const row = this.rows.get(key);
    if (!row || row.reason !== reason || row.decidedAt !== at) return false;
    this.rows.delete(key);
    return true;
  }

  clearIfUnchanged: SitMatchDelete = (o, r, n, reason, at) => this.clearIfMatch(o, r, n, reason, at);

  async get(owner: string, repo: string, number: number): Promise<RouterSitRecord | undefined> {
    const row = this.rows.get(this.key(owner, repo, number));
    return row ? { ...row } : undefined;
  }

  async list(): Promise<RouterSitRecord[]> {
    return capSitList([...this.rows.values()].map((row) => ({ ...row })));
  }

  async markPullClosed(owner: string, repo: string, number: number): Promise<void> {
    if (!owner || !repo || !Number.isFinite(number)) return;
    this.closed.set(this.key(owner, repo, number), { owner, repo, number });
  }

  async clearPullClosed(owner: string, repo: string, number: number): Promise<void> {
    this.closed.delete(this.key(owner, repo, number));
  }

  async isPullClosed(owner: string, repo: string, number: number): Promise<boolean> {
    if (!owner || !repo || !Number.isFinite(number)) return false;
    return this.closed.has(this.key(owner, repo, number));
  }

  async listClosedPulls(): Promise<ClosedPullRecord[]> {
    return capSitList([...this.closed.values()].map((row) => ({ ...row })));
  }

  async rememberMaintainerWait(
    owner: string,
    repo: string,
    prNumber: number,
    headSha?: string,
    decidedAtMs?: number
  ): Promise<void> {
    MW.memoryRememberMaintainerWait(this.maintainerWaits, owner, repo, prNumber, headSha, decidedAtMs);
  }

  async clearMaintainerWait(owner: string, repo: string, prNumber: number): Promise<void> {
    MW.memoryClearMaintainerWait(this.maintainerWaits, owner, repo, prNumber);
  }

  async getMaintainerWait(owner: string, repo: string, prNumber: number): Promise<MW.MaintainerWaitRecord | undefined> {
    return MW.memoryGetMaintainerWait(this.maintainerWaits, owner, repo, prNumber);
  }

  async listMaintainerWaits(): Promise<MW.MaintainerWaitRecord[]> {
    return MW.memoryListMaintainerWaits(this.maintainerWaits);
  }
}

function num(value: unknown): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  if (typeof value === "string" && value !== "") return Number(value);
  throw new Error(`expected number, got ${typeof value}`);
}

function epoch(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function asRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

export class PgRouterSitStore implements RouterSitStore {
  constructor(private readonly sql: SqlClient) {}

  async migrate(): Promise<void> {
    try {
      await this.sql.unsafe(ROUTER_SITS_SCHEMA_SQL);
      await this.sql.unsafe(CLOSED_PULLS_SCHEMA_SQL);
      await this.sql.unsafe(MW.MAINTAINER_WAITS_SCHEMA_SQL);
      // Recovery-board repair suppressions share this ledger: create them
      // here so board reads and in-tx deletes never hit a missing table.
      const { ensureRecoveryTables } = await import("./board_recovery_closure.ts");
      await ensureRecoveryTables(this.sql);
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async remember(owner: string, repo: string, number: number, reason: RouterSitReason): Promise<void> {
    if (!isKickableSitReason(reason)) return;
    if (!owner || !repo || !Number.isFinite(number)) return;
    await MW.pgRememberSitRow(this.sql, owner, repo, number, reason);
  }

  async rememberIfAbsent(owner: string, repo: string, number: number, reason: RouterSitReason): Promise<boolean> {
    if (!isKickableSitReason(reason)) return false;
    if (!owner || !repo || !Number.isFinite(number)) return false;
    return MW.pgRememberSitRowIfAbsent(this.sql, owner, repo, number, reason);
  }

  async clear(owner: string, repo: string, number: number): Promise<void> {
    try {
      await this.sql.unsafe(
        `DELETE FROM router_sits WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3`,
        [owner, repo, number]
      );
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async clearIfMatch(o: string, r: string, n: number, reason: RouterSitReason, at: number): Promise<boolean> {
    if (!isKickableSitReason(reason)) return false;
    if (!o || !r || !Number.isFinite(n) || !Number.isFinite(at)) return false;
    return MW.pgClearSitIfMatch(this.sql, o, r, n, reason, at);
  }

  clearIfUnchanged: SitMatchDelete = (o, r, n, reason, at) => this.clearIfMatch(o, r, n, reason, at);

  async get(owner: string, repo: string, number: number): Promise<RouterSitRecord | undefined> {
    try {
      const rows = asRows<{
        owner: unknown;
        repo: unknown;
        number: unknown;
        reason: unknown;
        decided_at: unknown;
        updated_at: unknown;
      }>(
        await this.sql.unsafe(
          `SELECT owner, repo, number, reason, decided_at, updated_at FROM router_sits WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3 LIMIT 1`,
          [owner, repo, number]
        )
      );
      const row = rows[0];
      if (!row) return undefined;
      const reason = String(row.reason);
      if (!isKickableSitReason(reason)) return undefined;
      return {
        owner: String(row.owner),
        repo: String(row.repo),
        number: num(row.number),
        reason,
        decidedAt: epoch(row.decided_at),
        updatedAt: epoch(row.updated_at),
      };
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async list(): Promise<RouterSitRecord[]> {
    try {
      const rows = asRows<{
        owner: unknown;
        repo: unknown;
        number: unknown;
        reason: unknown;
        decided_at: unknown;
        updated_at: unknown;
      }>(
        await this.sql.unsafe(
          `SELECT owner, repo, number, reason, decided_at, updated_at FROM router_sits ORDER BY owner ASC, repo ASC, number ASC LIMIT ${ROUTER_SIT_LIST_LIMIT}`
        )
      );
      const out: RouterSitRecord[] = [];
      for (const row of rows) {
        const reason = String(row.reason);
        if (!isKickableSitReason(reason)) continue;
        out.push({
          owner: String(row.owner),
          repo: String(row.repo),
          number: num(row.number),
          reason,
          decidedAt: epoch(row.decided_at),
          updatedAt: epoch(row.updated_at),
        });
      }
      // Legacy cross-case duplicates collapse to one folded entry, matching
      // the single entry Memory keeps for the same pair.
      return capSitList(MW.dedupeByKey(out, (row) => MW.foldedLedgerKey(row.owner, row.repo, row.number)));
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async markPullClosed(owner: string, repo: string, number: number): Promise<void> {
    if (!owner || !repo || !Number.isFinite(number)) return;
    await MW.pgMarkPullClosedRow(this.sql, owner, repo, number);
  }

  async clearPullClosed(owner: string, repo: string, number: number): Promise<void> {
    try {
      await this.sql.unsafe(
        `DELETE FROM closed_pulls WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3`,
        [owner, repo, number]
      );
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async isPullClosed(owner: string, repo: string, number: number): Promise<boolean> {
    if (!owner || !repo || !Number.isFinite(number)) return false;
    try {
      const rows = asRows<{ one: unknown }>(
        await this.sql.unsafe(
          `SELECT 1 AS one FROM closed_pulls WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND number = $3 LIMIT 1`,
          [owner, repo, number]
        )
      );
      return rows.length > 0;
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async listClosedPulls(): Promise<ClosedPullRecord[]> {
    try {
      const rows = asRows<{ owner: unknown; repo: unknown; number: unknown }>(
        await this.sql.unsafe(
          `SELECT owner, repo, number FROM closed_pulls ORDER BY owner ASC, repo ASC, number ASC LIMIT ${ROUTER_SIT_LIST_LIMIT}`
        )
      );
      // Legacy cross-case duplicates collapse to one folded entry, matching
      // the single entry Memory keeps for the same pair.
      return capSitList(
        MW.dedupeByKey(
          rows.map((row) => ({ owner: String(row.owner), repo: String(row.repo), number: num(row.number) })),
          (row) => MW.foldedLedgerKey(row.owner, row.repo, row.number)
        )
      );
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async rememberMaintainerWait(
    owner: string,
    repo: string,
    prNumber: number,
    headSha?: string,
    decidedAtMs?: number
  ): Promise<void> {
    await MW.pgRememberMaintainerWait(this.sql, owner, repo, prNumber, headSha, decidedAtMs);
  }

  async clearMaintainerWait(owner: string, repo: string, prNumber: number): Promise<void> {
    await MW.pgClearMaintainerWait(this.sql, owner, repo, prNumber);
  }

  async getMaintainerWait(owner: string, repo: string, prNumber: number): Promise<MW.MaintainerWaitRecord | undefined> {
    return MW.pgGetMaintainerWait(this.sql, owner, repo, prNumber);
  }

  async listMaintainerWaits(): Promise<MW.MaintainerWaitRecord[]> {
    return MW.pgListMaintainerWaits(this.sql);
  }
}

/** Best-effort sit remember for background paths (engine/worker/handover). Webhook paths fail closed instead. */
export async function rememberSitBestEffort(
  sits: RouterSitStore | undefined,
  owner: string,
  repo: string,
  number: number,
  reasonText: string | null | undefined,
  logger?: (message: string) => void
): Promise<void> {
  if (!sits) return;
  const code = normalizeSitReason(reasonText);
  if (!code) return;
  try {
    await sits.remember(owner, repo, number, code);
  } catch (err) {
    logger?.(`sit remember failed ${owner}/${repo}#${number}: ${errorMessage(err)}`);
  }
}

/** Best-effort sit clear for background paths. */
export async function clearSitBestEffort(
  sits: RouterSitStore | undefined,
  owner: string,
  repo: string,
  number: number,
  logger?: (message: string) => void
): Promise<void> {
  if (!sits) return;
  try {
    await sits.clear(owner, repo, number);
  } catch (err) {
    logger?.(`sit clear failed ${owner}/${repo}#${number}: ${errorMessage(err)}`);
  }
}
