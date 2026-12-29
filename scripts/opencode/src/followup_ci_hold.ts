/**
 * Durable hold for ordinary GitHub Pi follow-ups while sibling CI is pending.
 *
 * An Actions completion can otherwise start a Pi worker Job that clones the
 * PR and exits `CI still pending` without calling a model. Collapsing
 * equivalent completions on one head to a single durable wake keeps worker
 * slots free until the head settles (including green, which still releases
 * one ordinary evaluation).
 */
import { CI_PENDING_REASON } from "./ci.ts";
import { resolveRepoModeFull } from "./followup_ci_hold_eligibility.ts";
import { FOLLOWUP_CI_HOLD_MAX_DELAY_MS, initialFollowUpHoldDueMs } from "./followup_ci_hold_schedule.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import type { EscalationClaimStore } from "./review_escalations.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { isSameRepoHead } from "./webhook.ts";

export const FOLLOWUP_CI_HOLD_FALLBACK_MS = FOLLOWUP_CI_HOLD_MAX_DELAY_MS;
const FOLLOWUP_CI_HOLD_PREFIX = "followup-ci-wait-pending:";

function encodeFollowUpCiHold(firstSeenMs: number): string {
  return `${FOLLOWUP_CI_HOLD_PREFIX}${firstSeenMs}`;
}

/** Hold key collapses sibling `workflow_job` completions (and `workflow_run`) on one head. */
export function followUpHoldKey(owner: string, repo: string, prNumber: number, headSha: string): string {
  return `follow-up:${owner}/${repo}#${prNumber}:${headSha}`;
}

function headsEqual(a: string, b: string): boolean {
  const left = (a ?? "").trim().toLowerCase();
  const right = (b ?? "").trim().toLowerCase();
  return Boolean(left && right && left === right);
}

interface FollowUpHoldRequest {
  owner: string;
  repo: string;
  prNumber: number;
  issueNumber: number;
  liveHeadSha: string;
  liveHeadRef: string;
  liveHeadRepoFullName?: string | null;
  jobHeadSha?: string | null;
  jobHeadBranch?: string | null;
  forgeKind?: string | undefined;
  harnessMode?: string | undefined;
  botUsername: string;
}

type FollowUpHoldEligibility = { eligible: true } | { eligible: false; reason: string };

/**
 * Gate-keeper before any forge CI/feedback read: exact live head, same-repo,
 * known GitHub Pi worker-Job harness. Branch-only matches, forks, unknown
 * head repos, non-GitHub forges and non-Pi worker selections all admit as
 * today. `harnessMode` is the selected worker Job harness (worker template),
 * never the router's own mode: only `pi` holds, `legacy`/unknown (including
 * a failed lookup) admits for this wake and is re-evaluated on the next one.
 */
function holdEligibilityForHead(req: FollowUpHoldRequest): FollowUpHoldEligibility {
  if ((req.forgeKind ?? "github") !== "github") {
    return { eligible: false, reason: "non-github forge keeps today's behavior" };
  }
  const liveRepo = (req.liveHeadRepoFullName ?? "").trim();
  if (!liveRepo) return { eligible: false, reason: "unknown head repository keeps today's behavior" };
  if (liveRepo.toLowerCase() !== `${req.owner}/${req.repo}`.toLowerCase()) {
    return { eligible: false, reason: "fork pull request keeps today's behavior" };
  }
  if (!isSameRepoHead(liveRepo, req.owner, req.repo)) {
    return { eligible: false, reason: "fork pull request keeps today's behavior" };
  }
  const mode = (req.harnessMode ?? "").trim().toLowerCase();
  if (mode !== "pi") {
    if (mode === "legacy") return { eligible: false, reason: "non-pi worker keeps today's behavior" };
    return { eligible: false, reason: "uncertain worker mode keeps today's behavior" };
  }
  const liveSha = (req.liveHeadSha ?? "").trim();
  const jobSha = (req.jobHeadSha ?? "").trim();
  if (!liveSha || !jobSha) return { eligible: false, reason: "incomplete evidence keeps today's behavior" };
  if (!headsEqual(jobSha, liveSha)) {
    const jobBranch = (req.jobHeadBranch ?? "").trim();
    const liveRef = (req.liveHeadRef ?? "").trim();
    if (jobBranch && liveRef && jobBranch === liveRef) {
      return { eligible: false, reason: "branch-only match keeps today's behavior" };
    }
    return { eligible: false, reason: "stale head keeps today's behavior" };
  }
  return { eligible: true };
}

export type { FollowUpCiHoldRow } from "./followup_ci_hold_store.ts";
export {
  deleteFollowUpCiHold,
  findFollowUpCiHold,
  holdRowMatches,
  insertFollowUpCiHoldIfMissing,
  listFollowUpCiHolds,
  rearmFollowUpCiHold,
  setFollowUpCiHoldDelivery,
} from "./followup_ci_hold_store.ts";

/**
 * Router-side hold decision for one otherwise eligible ordinary follow-up.
 * Returns `hold` only when fresh evidence confirms the exact live head,
 * pending CI under its existing wait policy, and no feedback requiring
 * immediate evaluation. Every other case admits as today with a log reason.
 */
export async function decideFollowUpCiHold(opts: {
  api: Record<string, unknown>;
  owner: string;
  repo: string;
  prNumber: number;
  issueNumber: number;
  pr: { head: { sha: string; ref: string; repo?: { full_name?: string } | null }; base: { ref: string } };
  jobHeadSha?: string | null;
  jobHeadBranch?: string | null;
  defaultBranch?: string | undefined;
  botUsername: string;
  forgeKind?: string | undefined;
  harnessMode?: string | undefined;
  home: string;
  skipLatches?: unknown;
  escalationClaims?: EscalationClaimStore | undefined;
  log?: (message: string) => void;
  nowMs?: number;
  /** Recovery-side read: omit the webhook admission's 2-second CI re-inspect. */
  skipPendingCiRetry?: boolean;
  sleep?: (ms: number) => Promise<void>;
  /** Recovery-side result detail; ordinary callers keep the historical shape. */
  detailed?: boolean;
  /** Recovery-side: recognized GitHub limits propagate to stop the pass. */
  rethrowRateLimit?: boolean;
}): Promise<
  | { hold: true; holdKey: string; waitUntilMs: number; waitMarker: string; firstSeenMs: number; outcome?: "pending" }
  | { hold: false; reason: string; outcome?: "ineligible" | "immediate" | "settled" | "unknown" }
> {
  const nowMs = opts.nowMs ?? Date.now();
  const log = opts.log ?? (() => undefined);
  const detailed = opts.detailed === true;
  const outcome = (value: "ineligible" | "immediate" | "settled" | "unknown") => (detailed ? { outcome: value } : {});
  const eligibility = holdEligibilityForHead({
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    issueNumber: opts.issueNumber,
    liveHeadSha: opts.pr.head.sha,
    liveHeadRef: opts.pr.head.ref,
    liveHeadRepoFullName: opts.pr.head.repo?.full_name,
    jobHeadSha: opts.jobHeadSha,
    jobHeadBranch: opts.jobHeadBranch,
    forgeKind: opts.forgeKind,
    harnessMode: opts.harnessMode,
    botUsername: opts.botUsername,
  });
  if (!eligibility.eligible) {
    log(`followup-ci-hold fallback admission for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${eligibility.reason}`);
    return {
      hold: false,
      reason: eligibility.reason,
      ...outcome(/uncertain|incomplete|unknown/i.test(eligibility.reason) ? "unknown" : "ineligible"),
    };
  }
  const mode = await resolveRepoModeFull(
    opts.api as never,
    opts.owner,
    opts.repo,
    opts.defaultBranch,
    opts.log,
    opts.rethrowRateLimit === true
  );
  if (mode !== "full") {
    const reason =
      mode === "unknown"
        ? "uncertain worker mode keeps today's behavior"
        : `worker mode ${mode} keeps today's behavior`;
    log(`followup-ci-hold fallback admission for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${reason}`);
    return { hold: false, reason, ...outcome(mode === "unknown" ? "unknown" : "immediate") };
  }
  const api = opts.api as {
    listCommitStatuses?: unknown;
    listCheckRuns?: unknown;
    listActionJobs?: unknown;
  };
  if (
    typeof api.listCommitStatuses !== "function" &&
    typeof api.listCheckRuns !== "function" &&
    typeof api.listActionJobs !== "function"
  ) {
    const reason = "incomplete CI evidence keeps today's behavior";
    log(`followup-ci-hold fallback admission for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${reason}`);
    return { hold: false, reason, ...outcome("unknown") };
  }
  try {
    const { buildFollowUpSnapshot } = await import("./pr_snapshot.ts");
    const { decidePiFollowUpGate } = await import("./pi_followup_gate.ts");
    const { skipLatchesFor } = await import("./skip_latches.ts");
    const skipLatches =
      (opts.skipLatches as import("./skip_latches.ts").SkipLatchStore | undefined) ??
      skipLatchesFor({ home: opts.home });
    const job: IssueJob = {
      delivery: `followup-ci-hold-decide-${nowMs}`,
      owner: opts.owner,
      repo: opts.repo,
      issueNumber: opts.issueNumber,
      action: "completed",
      title: "",
      body: "",
      htmlUrl: "",
      issueUpdatedAt: new Date(nowMs).toISOString(),
      defaultBranch: opts.defaultBranch ?? "",
      cloneUrl: "",
      receivedAt: new Date(nowMs).toISOString(),
      mode: "follow-up",
      prNumber: opts.prNumber,
      headSha: opts.pr.head.sha,
      trigger: { event: "workflow_job", sender: "workflow_job" },
    };
    const snapshot = await buildFollowUpSnapshot(
      {
        owner: opts.owner,
        repo: opts.repo,
        issueNumber: opts.issueNumber,
        pr: opts.pr as never,
        job: job as never,
        botUsername: opts.botUsername,
        home: opts.home,
        defaultBranch: opts.defaultBranch ?? "",
        deployment: { maxFollowupRounds: 3, maxConflictRounds: 3 },
        skipLatches: skipLatches as never,
        ...(opts.escalationClaims ? { escalationClaims: opts.escalationClaims } : {}),
      },
      {
        api: opts.api as never,
        log,
        ...(opts.skipPendingCiRetry ? { skipPendingCiRetry: true } : {}),
        ...(opts.sleep ? { sleep: opts.sleep } : {}),
        ...(opts.rethrowRateLimit ? { rethrowRateLimit: true } : {}),
      }
    );
    const gate = decidePiFollowUpGate(snapshot, {
      liveHeadSha: opts.pr.head.sha,
      triggerEvent: "workflow_job",
      botUsername: opts.botUsername,
      forgeKind: "github",
      fallbackHasFeedback: false,
    });
    if (gate.skip && gate.reason === CI_PENDING_REASON) {
      const holdKey = followUpHoldKey(opts.owner, opts.repo, opts.prNumber, opts.pr.head.sha);
      const firstSeenMs = nowMs;
      return {
        hold: true,
        holdKey,
        waitUntilMs: initialFollowUpHoldDueMs(firstSeenMs),
        waitMarker: encodeFollowUpCiHold(firstSeenMs),
        firstSeenMs,
        ...(detailed ? { outcome: "pending" as const } : {}),
      };
    }
    const reason = gate.skip
      ? `no unhandled work (${gate.reason}) keeps today's behavior`
      : `unhandled work during pending CI (${gate.reason}) keeps today's behavior`;
    log(`followup-ci-hold fallback admission for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${reason}`);
    const resultOutcome = gate.hasWork
      ? gate.hasFeedbackWork
        ? "immediate"
        : snapshot.ci.lookupFailed
          ? "unknown"
          : "immediate"
      : snapshot.ci.lookupFailed
        ? "unknown"
        : "settled";
    return { hold: false, reason, ...outcome(resultOutcome) };
  } catch (err) {
    if (opts.rethrowRateLimit && (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err))) throw err;
    const reason = `incomplete evidence keeps today's behavior: ${errorMessage(err)}`;
    log(`followup-ci-hold fallback admission for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${reason}`);
    return { hold: false, reason, ...outcome("unknown") };
  }
}
