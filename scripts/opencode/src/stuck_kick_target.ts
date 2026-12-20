import type { IssueJobPayload, ReviewJobRecord, StuckKickInput } from "./review_jobs.ts";
import { TOO_MANY_FOLLOWUP_ROUNDS_REASON } from "./skip_why_texts.ts";
import type { SqlClient } from "./sql_client.ts";
import { asRows } from "./worker_pr_close.ts";

/**
 * Target resolution shared by both stuck-kick stores (#1420). The live
 * closer/head verified by the board handler wins over terminal worker
 * history: an absent, wrong-PR, prior-head or strict-refresh terminal never
 * redirects the queued job. A feedback reset (the round-cap kick) never
 * replays a stale trigger or a merge-only/strict-refresh intent from the
 * terminal template: the payload is normalized to an ordinary
 * `review-failure` follow-up.
 */

export interface StuckKickTargetSource {
  id: number;
  prNumber: number;
  headSha: string | null;
  payload: IssueJobPayload | null;
}

export type StuckKickTarget =
  | {
      ok: true;
      closer: number;
      headSha: string;
      payload: IssueJobPayload;
      /** Terminal worker id when one matches, else the reviewed closer's review id. */
      terminalId: number | null;
    }
  | { ok: false; code: "not-found" | "not-kickable"; why: string; terminalId: number | null };

/**
 * Whether a stuck kick is the round-cap feedback reset. Follows the stored
 * latch reason only: the expected-latch fence guards the click for every
 * reason, but payload normalization (and the closer-review refusal) is the
 * round-cap reset's alone; other reasons replay the terminal payload verbatim.
 */
export function isRoundCapFeedbackReset(skipReason: string | null): boolean {
  return skipReason === TOO_MANY_FOLLOWUP_ROUNDS_REASON;
}

/** Stale-confirmation fence why, or undefined when the latch still matches the confirmation. */
export function feedbackResetStaleWhy(
  input: Pick<StuckKickInput, "expectedGeneration" | "expectedSkipReason">,
  generation: number,
  skipReason: string | null
): string | undefined {
  if (input.expectedSkipReason !== undefined && skipReason !== input.expectedSkipReason) {
    return `Kick id does not match the item's current reason (expected ${JSON.stringify(skipReason)}).`;
  }
  if (input.expectedGeneration !== undefined && generation !== input.expectedGeneration) {
    return "Kick is stale: the latch changed since confirmation; refresh and confirm again.";
  }
  return undefined;
}

export function memoryReviewInflight(
  rows: readonly ReviewJobRecord[],
  owner: string,
  repo: string,
  prNumber: number
): boolean {
  return rows.some(
    (row) =>
      row.owner === owner &&
      row.repo === repo &&
      row.kind === "review" &&
      row.prNumber === prNumber &&
      (row.state === "queued" || row.state === "leased")
  );
}

export async function pgReviewInflight(
  sql: SqlClient,
  owner: string,
  repo: string,
  prNumber: number
): Promise<boolean> {
  const rows = asRows<{ one: unknown }>(
    await sql.unsafe(
      `SELECT 1 AS one FROM review_jobs WHERE owner = $1 AND repo = $2 AND kind = 'review' AND pr_number = $3 AND state IN ('queued', 'leased') LIMIT 1`,
      [owner, repo, prNumber]
    )
  );
  return rows.length > 0;
}

/** Rejection why for a failed target resolution (coordinates restored for not-found). */
export function stuckKickTargetRejectWhy(
  target: StuckKickTarget,
  owner: string,
  repo: string,
  issueNumber: number
): string {
  if (target.ok) return "";
  return target.code === "not-found" ? `No terminal work for ${owner}/${repo}#${issueNumber}.` : target.why;
}

function normalizeFeedbackPayload(payload: IssueJobPayload, feedbackReset: boolean): IssueJobPayload {
  if (!feedbackReset) return payload;
  const { mergeOnly: _mergeOnly, strictRefresh: _strictRefresh, strictBaseSha: _strictBaseSha, ...rest } = payload;
  return {
    ...rest,
    action: "review-failure",
    trigger: { event: "review-failure", sender: "jumi" },
  };
}

export function resolveStuckKickTarget(input: {
  issueNumber: number;
  headSha?: string;
  closerPrNumber?: number;
  syntheticPayload?: IssueJobPayload | null;
  terminalReviewJobId?: number | null;
  feedbackReset: boolean;
  terminal: StuckKickTargetSource | ReviewJobRecord | undefined;
}): StuckKickTarget {
  const expectedCloser =
    typeof input.closerPrNumber === "number" && Number.isInteger(input.closerPrNumber) && input.closerPrNumber > 0
      ? input.closerPrNumber
      : undefined;
  const terminal = input.terminal;
  const terminalMatches =
    terminal !== undefined && (expectedCloser === undefined || terminal.prNumber === expectedCloser);
  if (terminal === undefined && expectedCloser === undefined) {
    return {
      ok: false,
      code: "not-found",
      why: `No terminal work for this issue.`,
      terminalId: null,
    };
  }
  const closer = expectedCloser ?? terminal?.prNumber ?? 0;
  const logTerminalId = terminalMatches ? terminal.id : (input.terminalReviewJobId ?? null);
  if (!closer || closer <= 0) {
    return {
      ok: false,
      code: "not-kickable",
      why: "No kick: no open closer to queue on; not opening a second pull.",
      terminalId: logTerminalId,
    };
  }
  const headSha = input.headSha?.trim() ? input.headSha.trim() : terminalMatches ? (terminal.headSha ?? "") : "";
  const synthetic = input.syntheticPayload ?? null;
  if (
    synthetic &&
    (typeof synthetic.issueNumber !== "number" ||
      !Number.isFinite(synthetic.issueNumber) ||
      typeof synthetic.title !== "string")
  ) {
    return {
      ok: false,
      code: "not-kickable",
      why: "No kick: no usable payload to queue for the live closer.",
      terminalId: logTerminalId,
    };
  }
  const basePayload = synthetic ?? (terminalMatches ? terminal.payload : null);
  if (!basePayload) {
    return {
      ok: false,
      code: "not-kickable",
      why: "No kick: terminal row has no payload to queue.",
      terminalId: logTerminalId,
    };
  }
  return {
    ok: true,
    closer,
    headSha,
    payload: normalizeFeedbackPayload(basePayload, input.feedbackReset),
    terminalId: logTerminalId,
  };
}
