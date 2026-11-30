import { sitForOwnedReason } from "./pr_decision.ts";
import { isHeadSettingsFailureReason } from "./repo_settings.ts";
import { createBunSqlClient, type SqlClient, wrapSqlError } from "./sql_client.ts";
import { errorMessage } from "./util/error.ts";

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
  // Shared CI failure: this PR waits for another open PR's fix to land.
  // Boards as a distinct waiting sit so waiters never read as a maintainer
  // question. The full `waiting on #N` text is preserved by the sticky, not
  // the sit code.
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

export interface MaintainerWaitRecord {
  owner: string;
  repo: string;
  /** Pull number carrying the maintainer question. Explicit PR identity for new waits. */
  prNumber: number;
  /** Head SHA the question was asked on. Empty when unknown. */
  headSha: string;
  /** Epoch ms when the wait was recorded. Guards delayed completions. */
  decidedAt: number;
}

export interface RouterSitStore {
  migrate(): Promise<void>;
  remember(owner: string, repo: string, number: number, reason: RouterSitReason): Promise<void>;
  clear(owner: string, repo: string, number: number): Promise<void>;
  get(owner: string, repo: string, number: number): Promise<RouterSitRecord | undefined>;
  list(): Promise<RouterSitRecord[]>;
  /** Forge-free closed/merged marker for the board requeue filter. Set from the closed/merged webhook path, cleared on reopen. */
  markPullClosed?(owner: string, repo: string, number: number): Promise<void>;
  clearPullClosed?(owner: string, repo: string, number: number): Promise<void>;
  /** Forge-free closed check for the engine backstop. Absent means unknown (not closed). */
  isPullClosed?(owner: string, repo: string, number: number): Promise<boolean>;
  listClosedPulls?(): Promise<ClosedPullRecord[]>;
  /** Explicit PR identity for new maintainer waits. Absent on old images. */
  rememberMaintainerWait?(owner: string, repo: string, prNumber: number, headSha?: string): Promise<void>;
  clearMaintainerWait?(owner: string, repo: string, prNumber: number): Promise<void>;
  getMaintainerWait?(owner: string, repo: string, prNumber: number): Promise<MaintainerWaitRecord | undefined>;
  listMaintainerWaits?(): Promise<MaintainerWaitRecord[]>;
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

export const MAINTAINER_WAITS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS maintainer_waits (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL DEFAULT '',
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, pr_number)
);
`;

export class MemoryRouterSitStore implements RouterSitStore {
  private readonly rows = new Map<string, RouterSitRecord>();
  private readonly closed = new Map<string, ClosedPullRecord>();
  private readonly maintainerWaits = new Map<string, MaintainerWaitRecord>();

  private key(owner: string, repo: string, number: number): string {
    return `${owner}/${repo}#${number}`;
  }

  async migrate(): Promise<void> {}

  async remember(owner: string, repo: string, number: number, reason: RouterSitReason): Promise<void> {
    if (!isKickableSitReason(reason)) return;
    if (!owner || !repo || !Number.isFinite(number)) return;
    const now = Date.now();
    this.rows.set(this.key(owner, repo, number), { owner, repo, number, reason, decidedAt: now, updatedAt: now });
  }

  async clear(owner: string, repo: string, number: number): Promise<void> {
    this.rows.delete(this.key(owner, repo, number));
  }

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

  async rememberMaintainerWait(owner: string, repo: string, prNumber: number, headSha?: string): Promise<void> {
    if (!owner || !repo || !Number.isFinite(prNumber)) return;
    const sha = typeof headSha === "string" ? headSha.trim() : "";
    this.maintainerWaits.set(this.key(owner, repo, prNumber), {
      owner,
      repo,
      prNumber,
      headSha: sha,
      decidedAt: Date.now(),
    });
  }

  async clearMaintainerWait(owner: string, repo: string, prNumber: number): Promise<void> {
    this.maintainerWaits.delete(this.key(owner, repo, prNumber));
  }

  async getMaintainerWait(owner: string, repo: string, prNumber: number): Promise<MaintainerWaitRecord | undefined> {
    const row = this.maintainerWaits.get(this.key(owner, repo, prNumber));
    return row ? { ...row } : undefined;
  }

  async listMaintainerWaits(): Promise<MaintainerWaitRecord[]> {
    return [...this.maintainerWaits.values()].map((row) => ({ ...row }));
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
      await this.sql.unsafe(MAINTAINER_WAITS_SCHEMA_SQL);
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async remember(owner: string, repo: string, number: number, reason: RouterSitReason): Promise<void> {
    if (!isKickableSitReason(reason)) return;
    if (!owner || !repo || !Number.isFinite(number)) return;
    try {
      await this.sql.unsafe(
        `INSERT INTO router_sits (owner, repo, number, reason, decided_at, updated_at)
         VALUES ($1, $2, $3, $4, NOW(), NOW())
         ON CONFLICT (owner, repo, number)
         DO UPDATE SET reason = EXCLUDED.reason, decided_at = NOW(), updated_at = NOW()`,
        [owner, repo, number, reason]
      );
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async clear(owner: string, repo: string, number: number): Promise<void> {
    try {
      await this.sql.unsafe(`DELETE FROM router_sits WHERE owner = $1 AND repo = $2 AND number = $3`, [
        owner,
        repo,
        number,
      ]);
    } catch (err) {
      wrapSqlError(err);
    }
  }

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
          `SELECT owner, repo, number, reason, decided_at, updated_at FROM router_sits WHERE owner = $1 AND repo = $2 AND number = $3`,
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
      return out;
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async markPullClosed(owner: string, repo: string, number: number): Promise<void> {
    if (!owner || !repo || !Number.isFinite(number)) return;
    try {
      await this.sql.unsafe(
        `INSERT INTO closed_pulls (owner, repo, number, closed_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (owner, repo, number)
         DO UPDATE SET closed_at = NOW()`,
        [owner, repo, number]
      );
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async clearPullClosed(owner: string, repo: string, number: number): Promise<void> {
    try {
      await this.sql.unsafe(`DELETE FROM closed_pulls WHERE owner = $1 AND repo = $2 AND number = $3`, [
        owner,
        repo,
        number,
      ]);
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async isPullClosed(owner: string, repo: string, number: number): Promise<boolean> {
    if (!owner || !repo || !Number.isFinite(number)) return false;
    try {
      const rows = asRows<{ one: unknown }>(
        await this.sql.unsafe(`SELECT 1 AS one FROM closed_pulls WHERE owner = $1 AND repo = $2 AND number = $3`, [
          owner,
          repo,
          number,
        ])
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
      return rows.map((row) => ({ owner: String(row.owner), repo: String(row.repo), number: num(row.number) }));
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async rememberMaintainerWait(owner: string, repo: string, prNumber: number, headSha?: string): Promise<void> {
    if (!owner || !repo || !Number.isFinite(prNumber)) return;
    const sha = typeof headSha === "string" ? headSha.trim() : "";
    try {
      await this.sql.unsafe(
        `INSERT INTO maintainer_waits (owner, repo, pr_number, head_sha, decided_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (owner, repo, pr_number)
         DO UPDATE SET head_sha = EXCLUDED.head_sha, decided_at = NOW()`,
        [owner, repo, prNumber, sha]
      );
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async clearMaintainerWait(owner: string, repo: string, prNumber: number): Promise<void> {
    try {
      await this.sql.unsafe(`DELETE FROM maintainer_waits WHERE owner = $1 AND repo = $2 AND pr_number = $3`, [
        owner,
        repo,
        prNumber,
      ]);
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async getMaintainerWait(owner: string, repo: string, prNumber: number): Promise<MaintainerWaitRecord | undefined> {
    if (!owner || !repo || !Number.isFinite(prNumber)) return undefined;
    try {
      const rows = asRows<{
        owner: unknown;
        repo: unknown;
        pr_number: unknown;
        head_sha: unknown;
        decided_at: unknown;
      }>(
        await this.sql.unsafe(
          `SELECT owner, repo, pr_number, head_sha, decided_at FROM maintainer_waits WHERE owner = $1 AND repo = $2 AND pr_number = $3`,
          [owner, repo, prNumber]
        )
      );
      const row = rows[0];
      if (!row) return undefined;
      return {
        owner: String(row.owner),
        repo: String(row.repo),
        prNumber: num(row.pr_number),
        headSha: typeof row.head_sha === "string" ? row.head_sha : "",
        decidedAt: epoch(row.decided_at),
      };
    } catch (err) {
      wrapSqlError(err);
    }
  }

  async listMaintainerWaits(): Promise<MaintainerWaitRecord[]> {
    try {
      const rows = asRows<{
        owner: unknown;
        repo: unknown;
        pr_number: unknown;
        head_sha: unknown;
        decided_at: unknown;
      }>(
        await this.sql.unsafe(
          `SELECT owner, repo, pr_number, head_sha, decided_at FROM maintainer_waits ORDER BY owner ASC, repo ASC, pr_number ASC LIMIT ${ROUTER_SIT_LIST_LIMIT}`
        )
      );
      return rows.map((row) => ({
        owner: String(row.owner),
        repo: String(row.repo),
        prNumber: num(row.pr_number),
        headSha: typeof row.head_sha === "string" ? row.head_sha : "",
        decidedAt: epoch(row.decided_at),
      }));
    } catch (err) {
      wrapSqlError(err);
    }
  }
}

async function createPgRouterSitStore(databaseUrl: string, sql?: SqlClient): Promise<PgRouterSitStore> {
  const store = new PgRouterSitStore(sql ?? createBunSqlClient(databaseUrl));
  await store.migrate();
  return store;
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

/** Best-effort explicit PR identity for a new maintainer wait. Never throws. */
export async function rememberMaintainerWaitBestEffort(
  sits: RouterSitStore | undefined,
  owner: string,
  repo: string,
  prNumber: number,
  headSha?: string,
  logger?: (message: string) => void
): Promise<void> {
  if (!sits?.rememberMaintainerWait) return;
  if (!owner || !repo || !Number.isFinite(prNumber)) return;
  try {
    await sits.rememberMaintainerWait(owner, repo, prNumber, headSha);
  } catch (err) {
    logger?.(`maintainer wait remember failed ${owner}/${repo}#${prNumber}: ${errorMessage(err)}`);
  }
}

/** Best-effort clear of both the sit row and its explicit PR identity. Never throws. */
export async function clearMaintainerWaitBestEffort(
  sits: RouterSitStore | undefined,
  owner: string,
  repo: string,
  prNumber: number,
  logger?: (message: string) => void
): Promise<void> {
  if (!sits) return;
  try {
    await sits.clear(owner, repo, prNumber);
  } catch (err) {
    logger?.(`sit clear failed ${owner}/${repo}#${prNumber}: ${errorMessage(err)}`);
  }
  try {
    await sits.clearMaintainerWait?.(owner, repo, prNumber);
  } catch (err) {
    logger?.(`maintainer wait clear failed ${owner}/${repo}#${prNumber}: ${errorMessage(err)}`);
  }
}

/**
 * Guarded maintainer-wait clear: a delayed completion for an older review
 * must not clear a newer wait, even on the same head SHA. When explicit PR
 * identity exists, only clear when the settled head matches the current
 * wait's head (or the wait has no head). Without identity, never clear here:
 * the caller must have fresh positive evidence for this exact hold.
 */
export async function clearSettledMaintainerWaitBestEffort(
  sits: RouterSitStore | undefined,
  owner: string,
  repo: string,
  prNumber: number,
  settledHeadSha: string,
  logger?: (message: string) => void
): Promise<boolean> {
  if (!sits) return false;
  const want = (settledHeadSha ?? "").trim().toLowerCase();
  try {
    const detail = await sits.getMaintainerWait?.(owner, repo, prNumber);
    if (detail) {
      const have = (detail.headSha ?? "").trim().toLowerCase();
      if (have && want && have !== want) return false;
    }
  } catch {
    // Missing table on old images reads as no detail: fall through to clear.
  }
  await clearMaintainerWaitBestEffort(sits, owner, repo, prNumber, logger);
  return true;
}
