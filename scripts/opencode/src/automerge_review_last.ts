import { type StickyCommentApi, upsertStickyComment } from "./sticky_comment.ts";
import { isReviewLastTurnHolder } from "./strict_refresh_review_last.ts";

/**
 * Review-last turn gate for Jumi-owned forge auto-merge (issue #1100).
 * Pure: `true` only when the durable slot names this PR's current head, so
 * an earlier Jumi-owned schedule (parked or fallback review) can never let
 * a waiting or stale head authorize merge. Fences late jobs and webhook
 * deliveries: a later head or base change fails on old evidence. Forge
 * protection, required CI, and approvals are preserved by the caller.
 */
export function reviewLastAllowsAutomerge(opts: {
  slot: { prNumber: number; headSha: string; generation?: number } | undefined | null;
  prNumber: number;
  headSha: string;
  expectedGeneration?: number;
}): boolean {
  if (!opts.headSha) return false;
  return isReviewLastTurnHolder(opts.slot, opts.prNumber, opts.headSha, opts.expectedGeneration);
}

function reviewLastTurnNote(prNumber: number): string {
  return (
    `Jumi did not schedule auto-merge on this pull request: it is waiting for its review-last turn ` +
    `(#${prNumber} holds no active strict-refresh slot for this head). A person needs to merge once reviews and CI are green.`
  );
}

/**
 * Post the review-last turn note through the caller's sticky writer.
 * The sticky marker stays owned by `automerge.ts` (passed in) to avoid a
 * module cycle; a failed note never fails the job. Lives here instead of
 * `automerge.ts` for the file-size ratchet (issue #1100).
 */
export async function postReviewLastTurnNote(
  api: StickyCommentApi,
  marker: string,
  input: { owner: string; repo: string; prNumber: number; botUsername: string }
): Promise<void> {
  try {
    await upsertStickyComment(
      api,
      input.owner,
      input.repo,
      input.prNumber,
      input.botUsername,
      marker,
      reviewLastTurnNote(input.prNumber)
    );
  } catch {
    // A failed schedule must not fail the job, and neither may its note.
  }
}

export type ReviewLastSlotReader = {
  getSlot(
    owner: string,
    repo: string,
    baseBranch: string
  ): Promise<{ prNumber: number; headSha: string; generation?: number } | undefined>;
};

/** Slot store shape shared by every automerge schedule/restore input. */
export type ReviewLastSlotStore = ReviewLastSlotReader;

/** Optional turn-store carriage threaded through schedule/restore inputs. */
export type ReviewLastSlotCarrying = {
  strictRefreshSlots?: ReviewLastSlotStore;
  prHeadSha?: string;
};

/** Turn gate as a boolean: true means the caller must not schedule/restore. Never throws.
 * Pass `enabled: false` when review-last is off to skip the gate (and its
 * forge reads) entirely; absent/true preserves the fail-closed strict check. */
export async function reviewLastTurnBlocked(opts: {
  enabled?: boolean;
  api: ReviewLastForgeApi;
  slots?: ReviewLastSlotReader | undefined;
  strictRefreshSlots?: ReviewLastSlotReader | undefined;
  owner: string;
  repo: string;
  gateBranch: string;
  prNumber: number;
  headSha?: string;
  log?: (message: string) => void;
}): Promise<boolean> {
  if (opts.enabled === false) return false;
  const store = opts.slots ?? opts.strictRefreshSlots;
  const turn = await reviewLastTurnCheck({
    api: opts.api,
    slots: store,
    owner: opts.owner,
    repo: opts.repo,
    gateBranch: opts.gateBranch,
    prNumber: opts.prNumber,
    ...(opts.headSha !== undefined ? { headSha: opts.headSha } : {}),
  });
  if (turn.applies && !turn.allowed) {
    opts.log?.(`automerge review-last turn not held for ${opts.owner}/${opts.repo}#${opts.prNumber}`);
    return true;
  }
  return false;
}

type ReviewLastForgeApi = {
  getBranch?: (owner: string, repo: string, branch: string) => Promise<{ strict?: unknown }>;
  getPR?: (owner: string, repo: string, prNumber: number) => Promise<{ head?: { sha?: string } }>;
};

/**
 * Decide whether the review-last turn gate applies and whether it passes.
 * Fail-closed on strict targets when no slot store is supplied (a missing
 * store never proves the turn is held); fail-closed (no schedule) when the
 * slot is missing, held by another PR, or names a different head, or when
 * strictness is unreadable. Non-strict targets never apply. Never throws.
 */
export async function reviewLastTurnCheck(opts: {
  api: ReviewLastForgeApi;
  slots: ReviewLastSlotReader | undefined;
  owner: string;
  repo: string;
  gateBranch: string;
  prNumber: number;
  headSha?: string;
}): Promise<{ applies: boolean; allowed: boolean }> {
  const hasSlots = !!opts.slots;
  let strict: boolean | undefined;
  try {
    const getBranch = opts.api?.getBranch;
    if (typeof getBranch !== "function" || !(opts.gateBranch ?? "").trim()) {
      strict = undefined;
    } else {
      const fetched = await (getBranch as (o: string, r: string, b: string) => Promise<{ strict?: unknown }>).call(
        opts.api,
        opts.owner,
        opts.repo,
        opts.gateBranch
      );
      if ((fetched as { strict?: unknown })?.strict === true) strict = true;
      else if ((fetched as { strict?: unknown })?.strict === false) strict = false;
      else strict = undefined;
    }
  } catch {
    strict = undefined;
  }
  if (strict === false) return { applies: false, allowed: true };
  if (strict === undefined) return { applies: true, allowed: false };
  let headSha = (opts.headSha ?? "").trim();
  if (!headSha) {
    try {
      const getPR = opts.api?.getPR;
      if (typeof getPR === "function") {
        const pr = await (getPR as (o: string, r: string, n: number) => Promise<{ head?: { sha?: string } }>).call(
          opts.api,
          opts.owner,
          opts.repo,
          opts.prNumber
        );
        headSha = (pr?.head?.sha ?? "").trim();
      }
    } catch {
      headSha = "";
    }
  }
  if (!hasSlots) return { applies: true, allowed: false };
  let slot: { prNumber: number; headSha: string; generation?: number } | undefined;
  try {
    slot = await opts.slots!.getSlot(opts.owner, opts.repo, opts.gateBranch);
  } catch {
    slot = undefined;
  }
  return { applies: true, allowed: reviewLastAllowsAutomerge({ slot, prNumber: opts.prNumber, headSha }) };
}
