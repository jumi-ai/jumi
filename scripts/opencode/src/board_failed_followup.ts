import type { BoardItem, BoardStore } from "./board.ts";
import { isBoardCandidateClosed } from "./board_recovery_closure.ts";
import { followUpKickWhy, kickReasonOf } from "./kick.ts";
import type { ReviewJobRecord } from "./review_jobs.ts";

/** Server-provided effect for queueing a failed follow-up again on the same commit. */
export const FOLLOWUP_REQUEUE_KICK_EFFECT = "Queue follow-up again on the same commit, with no push";

export interface FailedFollowUpKickGroups {
  items: BoardItem[];
  /** Pull keys (`owner/repo#pr`) with a failed-follow-up kick item. */
  pullKeys: Set<string>;
  /** Sit keys (pull and closing-issue identities) the kick items replace. */
  coveredKeys: Set<string>;
  /** Pull keys with a queued or leased follow-up. */
  inflightFollowUpPullKeys: Set<string>;
}

function failedFollowUpItem(row: ReviewJobRecord, reason: string, forge?: string): BoardItem {
  const trimmed = reason.trim();
  const item: BoardItem = {
    reason: "follow-up failed",
    message: `Follow-up failed: ${trimmed} \u2014 ready to queue again on the same commit.`,
    owner: row.owner,
    repo: row.repo,
    number: row.prNumber,
    kind: "follow-up",
    kick: { effect: FOLLOWUP_REQUEUE_KICK_EFFECT, kick: trimmed },
  };
  if (forge) item.forge = forge;
  const sha = (row.headSha ?? "").trim();
  if (sha !== "") {
    item.commit = sha;
    item.headSha = sha;
  }
  if (Number.isFinite(row.createdAt)) item.createdAt = row.createdAt;
  return item;
}

/**
 * Failed-follow-up needs_kick cards for the board (`#1425`).
 *
 * A failed follow-up with a stalled or killed reason already spent every
 * automatic attempt, so nothing re-queues it: offer the operator kick
 * here instead. The exact GitHub PR-read exhaustion reason qualifies the
 * same way (jumi#1445). The pull counts as in flight only for a queued or
 * leased follow-up (an hourly up-to-date conflict check does not count),
 * and the head must not have moved since the failed row.
 */
export async function failedFollowUpKickItems(args: {
  store: Pick<BoardStore, "sits" | "listRowsForNumber">;
  terminalFollowUps: readonly ReviewJobRecord[];
  inflight: readonly ReviewJobRecord[];
  inflightJobKeys: ReadonlySet<string>;
  closedKeys: Set<string>;
  latestReviewByPull: ReadonlyMap<string, ReviewJobRecord>;
  inScope: (owner: string, repo: string) => boolean;
  forge?: string;
}): Promise<FailedFollowUpKickGroups> {
  const { store, inflight, closedKeys, latestReviewByPull } = args;
  const inflightFollowUpPullKeys = new Set(
    inflight
      .filter(
        (row) =>
          row.kind === "follow-up" &&
          typeof row.prNumber === "number" &&
          Number.isFinite(row.prNumber) &&
          row.prNumber > 0
      )
      .map((row) => `${row.owner.toLowerCase()}/${row.repo.toLowerCase()}#${row.prNumber}`)
  );
  const latestFollowUpByPull = new Map<string, ReviewJobRecord>();
  for (const row of args.terminalFollowUps) {
    if (row.kind !== "follow-up") continue;
    if (!Number.isFinite(row.prNumber) || row.prNumber <= 0) continue;
    if (!args.inScope(row.owner, row.repo)) continue;
    const key = `${row.owner.toLowerCase()}/${row.repo.toLowerCase()}#${row.prNumber}`;
    const existing = latestFollowUpByPull.get(key);
    if (!existing || row.id > existing.id) latestFollowUpByPull.set(key, row);
  }
  const headMoved = async (row: ReviewJobRecord, key: string): Promise<boolean> => {
    const head = (row.headSha ?? "").trim();
    if (store.listRowsForNumber) {
      try {
        const rows = await store.listRowsForNumber(row.owner, row.repo, row.prNumber, 50);
        const newer = rows
          .filter(
            (candidate) =>
              candidate.prNumber === row.prNumber && candidate.id > row.id && (candidate.headSha ?? "").trim() !== ""
          )
          .sort((a, b) => b.id - a.id);
        return newer.length > 0 && (newer[0]?.headSha ?? "").trim() !== head;
      } catch {
        // Fail closed: without the pull's history the head cannot be
        // verified as current, so no kick is offered.
        return true;
      }
    }
    const inflightMoved = inflight.some(
      (candidate) =>
        candidate.owner === row.owner &&
        candidate.repo === row.repo &&
        candidate.prNumber === row.prNumber &&
        candidate.id > row.id &&
        (candidate.headSha ?? "").trim() !== "" &&
        (candidate.headSha ?? "").trim() !== head
    );
    if (inflightMoved) return true;
    const latestReview = latestReviewByPull.get(key);
    return (
      latestReview !== undefined &&
      latestReview.id > row.id &&
      (latestReview.headSha ?? "").trim() !== "" &&
      (latestReview.headSha ?? "").trim() !== head
    );
  };
  const items: BoardItem[] = [];
  const pullKeys = new Set<string>();
  const coveredKeys = new Set<string>();
  for (const row of latestFollowUpByPull.values()) {
    if (row.state !== "failed") continue;
    const key = `${row.owner.toLowerCase()}/${row.repo.toLowerCase()}#${row.prNumber}`;
    if (inflightFollowUpPullKeys.has(key)) continue;
    if (args.inflightJobKeys.has(row.jobKey)) continue;
    if (closedKeys.has(key)) continue;
    if (await isBoardCandidateClosed(store.sits, closedKeys, row.owner, row.repo, row.prNumber, key)) continue;
    const issueNumber =
      typeof row.issueNumber === "number" && Number.isFinite(row.issueNumber) && row.issueNumber > 0
        ? row.issueNumber
        : undefined;
    if (issueNumber !== undefined && issueNumber !== row.prNumber) {
      const issueKey = `${row.owner.toLowerCase()}/${row.repo.toLowerCase()}#${issueNumber}`;
      if (closedKeys.has(issueKey)) continue;
      if (await isBoardCandidateClosed(store.sits, closedKeys, row.owner, row.repo, issueNumber, issueKey)) continue;
    }
    const reason = kickReasonOf(row);
    if (reason === "" || followUpKickWhy(reason) !== undefined) continue;
    if ((row.headSha ?? "").trim() === "") continue;
    if (await headMoved(row, key)) continue;
    items.push(failedFollowUpItem(row, reason, args.forge));
    pullKeys.add(key);
    coveredKeys.add(key);
    if (issueNumber !== undefined) {
      coveredKeys.add(`${row.owner.toLowerCase()}/${row.repo.toLowerCase()}#${issueNumber}`);
    }
  }
  return { items, pullKeys, coveredKeys, inflightFollowUpPullKeys };
}
