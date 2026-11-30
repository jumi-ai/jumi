/**
 * Board maintainer-wait helpers.
 *
 * Split from `board.ts` to keep the file-size ratchet green. All helpers
 * are forge-free and bounded: one ledger read per board row at most, no
 * polling, no per-render forge reads. Legacy rows without explicit PR
 * identity stay visible as unverified; never inferred. The legacy retire
 * below is the one place that performs a bounded forge read (one getPR),
 * gated on conclusive staleness before any ledger delete.
 */
import { verifyLegacyMaintainerWait } from "./maintainer_wait_verify.ts";

const UNVERIFIED_WAIT_MESSAGE = "Unverified wait: no explicit PR identity. Verify on the forge before retiring.";

export interface BoardMaintainerWaitDetail {
  headSha: string;
}

export interface BoardMaintainerWaitIndex {
  byKey: Map<string, BoardMaintainerWaitDetail>;
  hasTable: boolean;
}

interface BoardMaintainerSits {
  listMaintainerWaits?(): Promise<Array<{ owner: string; repo: string; prNumber: number; headSha: string }>>;
  isPullClosed?(owner: string, repo: string, number: number): Promise<boolean>;
  getMaintainerWait?(owner: string, repo: string, prNumber: number): Promise<{ headSha: string } | undefined>;
  clear?(owner: string, repo: string, number: number): Promise<void>;
  clearMaintainerWait?(owner: string, repo: string, number: number): Promise<void>;
}

function boardWaitKey(owner: string, repo: string, number: number): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;
}

/** Load explicit PR identity for new maintainer waits. Never throws. */
export async function loadMaintainerWaitIndex(sits: BoardMaintainerSits): Promise<BoardMaintainerWaitIndex> {
  const byKey = new Map<string, BoardMaintainerWaitDetail>();
  let hasTable = typeof sits.listMaintainerWaits === "function";
  try {
    if (hasTable && typeof sits.listMaintainerWaits === "function") {
      const details = await sits.listMaintainerWaits();
      hasTable = true;
      for (const detail of details) {
        byKey.set(boardWaitKey(detail.owner, detail.repo, detail.prNumber), {
          headSha: detail.headSha ?? "",
        });
      }
    }
  } catch {
    hasTable = false;
  }
  return { byKey, hasTable };
}

/**
 * Per-row closure check against the local ledger, not the capped prefix
 * list. Forge-free and bounded. A ledger failure never fails the board.
 */
async function isBoardRowClosed(
  sits: BoardMaintainerSits,
  closedKeys: Set<string>,
  owner: string,
  repo: string,
  number: number,
  key: string
): Promise<boolean> {
  if (closedKeys.has(key)) return true;
  try {
    if (typeof sits.isPullClosed === "function") {
      return await sits.isPullClosed(owner, repo, number);
    }
  } catch {
    // Best-effort.
  }
  return false;
}

export interface BoardSitContext {
  sits: BoardMaintainerSits;
  closedKeys: Set<string>;
  byKey: Map<string, BoardMaintainerWaitDetail>;
  hasTable: boolean;
}
/** True when a sit row should be suppressed because its PR is closed in the local ledger. */
export async function shouldSuppressBoardSit(
  ctx: BoardSitContext,
  sit: { owner: string; repo: string; number: number; reason: string },
  key: string
): Promise<boolean> {
  const detail = ctx.byKey.get(key);
  if (sit.reason === "waiting-maintainer" || sit.reason === "shared-ci-wait") {
    if (!isPrBackedBoardWait(sit.reason, detail, ctx.hasTable)) return false;
    return isBoardRowClosed(ctx.sits, ctx.closedKeys, sit.owner, sit.repo, sit.number, key);
  }
  return isBoardRowClosed(ctx.sits, ctx.closedKeys, sit.owner, sit.repo, sit.number, key);
}

/** True when a wait row is PR-backed and closure should suppress it. */
function isPrBackedBoardWait(
  reason: string,
  _detail: BoardMaintainerWaitDetail | undefined,
  _hasTable: boolean
): boolean {
  if (reason === "shared-ci-wait") return true;
  if (reason !== "waiting-maintainer") return false;
  // The sit row already carries owner/repo/number, so close-suppression
  // uses the per-key ledger check alone. Legacy rows without explicit PR
  // identity must still be suppressed on close; never infer identity here.
  return true;
}

export interface BoardWaitItem {
  reason: string;
  message?: string;
  commit?: string;
  headSha?: string;
  isPull?: boolean;
  unverified?: boolean;
}

/** Decorate a sit item with verified link identity or unverified marking. */
export function applyMaintainerWaitDecoration(
  item: BoardWaitItem,
  sitReason: string,
  detail: BoardMaintainerWaitDetail | null | undefined,
  hasDetail: boolean | undefined
): void {
  if (sitReason !== "waiting-maintainer") return;
  if (detail) {
    const sha = (detail.headSha ?? "").trim();
    if (sha) {
      item.commit = sha;
      item.headSha = sha;
    }
    item.isPull = true;
    return;
  }
  if (hasDetail === true || hasDetail === false) {
    item.unverified = true;
    item.message = UNVERIFIED_WAIT_MESSAGE;
  }
}

/** PR link for a verified maintainer wait; null means no sit link. */
export function maintainerWaitSitHref(args: {
  reason: string;
  unverified: boolean | undefined;
  isPull: boolean | undefined;
  forge: string;
  base: string;
  owner: string;
  repo: string;
  number: number;
}): string | null {
  if (args.reason !== "waiting-maintainer" || args.unverified === true || args.isPull !== true) {
    return null;
  }
  const path = args.forge === "github" ? "pull" : "pulls";
  return `${args.base}/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}/${path}/${args.number}`;
}

export interface StaleRetireDeps {
  getMaintainerWait?(owner: string, repo: string, prNumber: number): Promise<{ headSha: string } | undefined>;
  clear?(owner: string, repo: string, number: number): Promise<void>;
  clearMaintainerWait?(owner: string, repo: string, prNumber: number): Promise<void>;
}

export type StaleRetireResult = "not-retireable" | "blocked" | "unavailable" | { effect: string };

/** Bounded forge surface for legacy retire verification: one getPR read. */
export interface StaleRetireForge {
  getPR?(owner: string, repo: string, number: number): Promise<{ state?: string; merged?: boolean } | undefined | null>;
  listCommitStatuses?(
    owner: string,
    repo: string,
    sha: string
  ): Promise<Array<{ context?: string; state?: string; status?: string; description?: string }>>;
}
/**
 * Narrowly scoped retire for an already-stale legacy wait. Verified
 * PR-backed waits are never retireable here. A legacy row is cleared only
 * after bounded forge verification reports conclusive staleness
 * (closed/merged, or status-success); open, ambiguous, and unverified rows
 * stay visible, and a missing forge read never clears a live wait.
 */
export async function retireStaleBoardWait(
  sits: StaleRetireDeps,
  owner: string,
  repo: string,
  number: number,
  reason: string,
  logger: (message: string) => void,
  forge?: StaleRetireForge
): Promise<StaleRetireResult> {
  if (reason !== "waiting-maintainer" && reason !== "shared-ci-wait") return "not-retireable";
  // Verified PR-backed waits are never retireable here, regardless of the
  // current sit reason: a shared-ci-wait sit on the same key must not
  // unblock or delete an explicit maintainer-wait identity.
  try {
    if (await sits.getMaintainerWait?.(owner, repo, number)) return "blocked";
  } catch {
    // Missing table reads as legacy, but the forge proof below is still required.
  }
  // Require conclusive forge evidence before any ledger delete. A legacy
  // row has no stored head SHA, so without a forge getPR (closed/merged)
  // there is no stale proof and the live wait must stay visible.
  let verdict: { stale: boolean; reason: string } | undefined;
  try {
    if (!forge || typeof forge.getPR !== "function") return "blocked";
    verdict = await verifyLegacyMaintainerWait(forge, owner, repo, number);
  } catch {
    return "blocked";
  }
  if (verdict?.stale !== true) return "blocked";
  const staleReason = verdict.reason;
  try {
    if (typeof sits.clear !== "function") return "unavailable";
    await sits.clear(owner, repo, number);
  } catch (err) {
    logger(`board unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return "unavailable";
  }
  // A shared-ci-wait retire only clears the sit row it names; it must not
  // touch the maintainer_waits identity table.
  if (reason === "waiting-maintainer") {
    try {
      await sits.clearMaintainerWait?.(owner, repo, number);
    } catch {
      // Best-effort.
    }
  }
  return { effect: `Remove this stale wait row only (verified ${staleReason})` };
}
