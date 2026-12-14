import { readConflictLatch } from "./conflict.ts";
import {
  assessAnswerRoundReview,
  commitMatchesHead,
  FEEDBACK_MAX_BYTES,
  parseReviewedCommitSha,
  readFollowUpLatch,
} from "./followup.ts";
import { buildPostCapHandledLatch, preservedFollowUpExtras } from "./followup_latch.ts";
import { isJumiWorkerBody, loginInList } from "./followup_webhook.ts";
import { isEligibleWorkerPR, resolveWorkerPullRequest } from "./gitea_issues.ts";
import { senderCanSteer } from "./permissions.ts";
import { decide } from "./pr_decision.ts";
import { buildFollowUpSnapshot } from "./pr_snapshot.ts";
import { quotaStuckReasonForText } from "./quota.ts";
import type { ReviewJobStore } from "./review_jobs.ts";
import { LatchFenceRejected, LatchFenceUnsupported, type SkipLatchKey, type SkipLatchStore } from "./skip_latches.ts";
import { TOO_MANY_FOLLOWUP_ROUNDS_REASON } from "./skip_why_texts.ts";
import { isQuotaStuck, readStuckLatch } from "./stuck.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { loginEquals } from "./util/login.ts";

const ANSWER_COMMENT_EVENTS = new Set(["issue_comment", "pull_request_comment", "pull_request_review_comment"]);

const ANSWER_REVIEW_EVENTS = new Set(["pull_request_review", "pull_request_rejected", "pull_request_review_rejected"]);

export type AnswerGateDecision =
  | { decision: "decline" }
  | { decision: "silent" }
  | { decision: "refused" }
  | { decision: "admit" };

export interface AnswerGateDeps {
  api: any;
  job: IssueJob;
  rowKind: string;
  rowId: number;
  store: ReviewJobStore;
  skipLatches: SkipLatchStore;
  fencedLatches: SkipLatchStore;
  latchReason: string;
  botUsername: string;
  trustedSenderLogins: readonly string[] | undefined;
  followupIgnoreLogins: readonly string[];
  maxFollowupRounds: number;
  maxConflictRounds: number;
  defaultBranch: string;
  home: string;
  isPi: boolean;
  logger: (message: string) => void;
}

function isAnswerEligibleJob(job: IssueJob, rowKind: string): boolean {
  if (job.mode !== "follow-up") return false;
  if (rowKind !== "follow-up") return false;
  if (job.mergeOnly === true) return false;
  if (job.strictRefresh === true) return false;
  if ((job as { cleanOnly?: boolean }).cleanOnly === true) return false;
  const trigger = job.trigger;
  if (!trigger) return false;
  const hasComment = trigger.commentId !== undefined;
  const hasReview = trigger.reviewId !== undefined;
  if (hasComment === hasReview) return false;
  // Enforce event↔ID pairing: a stale webhook body or redelivered pickup
  // record can pair one event with the other kind's ID. Admit only the
  // pairing the forge produces (comment events carry a comment ID, review
  // events carry a review ID); anything else stays declined with zero model
  // calls.
  if (ANSWER_COMMENT_EVENTS.has(trigger.event)) {
    if (!hasComment || hasReview) return false;
  } else if (ANSWER_REVIEW_EVENTS.has(trigger.event)) {
    if (!hasReview || hasComment) return false;
  } else {
    return false;
  }
  if (typeof trigger.sender !== "string" || !trigger.sender.trim()) return false;
  return true;
}

function liveBodyBytes(body: string): number {
  return new TextEncoder().encode(body).byteLength;
}

type AnswerGrantLatch = Pick<
  import("./followup.ts").FollowUpState,
  "answerGrant" | "handledCommentIds" | "handledReviewIds"
>;

/** A recorded grant whose trigger id already landed in handled state. */
function isGrantConsumed(latch: AnswerGrantLatch): boolean {
  const grant = latch.answerGrant;
  if (!grant) return false;
  return grant.kind === "comment"
    ? latch.handledCommentIds.includes(grant.id)
    : latch.handledReviewIds.includes(grant.id);
}

function isLatchFenceError(err: unknown): boolean {
  return err instanceof LatchFenceRejected || err instanceof LatchFenceUnsupported;
}

function grantMatchesTrigger(
  grant: NonNullable<AnswerGrantLatch["answerGrant"]>,
  commentId: number | undefined,
  reviewId: number | undefined
): boolean {
  return (
    (commentId !== undefined && grant.kind === "comment" && grant.id === commentId) ||
    (reviewId !== undefined && grant.kind === "review" && grant.id === reviewId)
  );
}

export async function tryAnswerRoundUnderLatch(deps: AnswerGateDeps): Promise<AnswerGateDecision> {
  const { api, job, rowKind, store, skipLatches, fencedLatches, logger } = deps;
  const prefix = `${job.owner}/${job.repo}#${job.issueNumber}`;
  try {
    // Pi and legacy share this admission: the `isPi` flag stays for logging
    // only and never declines. A check that cannot be reached for Pi keeps
    // #1263's skip and notice via `decline`/`silent` below.
    void deps.isPi;
    if (deps.latchReason !== TOO_MANY_FOLLOWUP_ROUNDS_REASON) return { decision: "decline" };
    if (!isAnswerEligibleJob(job, rowKind)) return { decision: "decline" };
    const trigger = job.trigger!;
    const commentId = trigger.commentId;
    const reviewId = trigger.reviewId;
    const sender = trigger.sender;
    const key: SkipLatchKey = { owner: job.owner, repo: job.repo, issueNumber: job.issueNumber };
    let latch: Awaited<ReturnType<typeof readFollowUpLatch>>;
    try {
      latch = await readFollowUpLatch(skipLatches, key);
    } catch {
      return { decision: "silent" };
    }
    if (latch.round < deps.maxFollowupRounds) return { decision: "decline" };
    if (latch.answerGrant) {
      // One grant per latch. A consumed grant (its trigger id already
      // handled) stays silent, as does any distinct delivery or distinct
      // trigger. Only a same-job retry whose granted trigger is still
      // unhandled falls through to full re-evaluation toward another
      // admission under the same grant, without writing a second grant.
      if (isGrantConsumed(latch)) {
        logger(`answer round already granted for ${prefix} trigger, no second admission`);
        return { decision: "silent" };
      }
      const sameTrigger = grantMatchesTrigger(latch.answerGrant, commentId, reviewId);
      const sameJob = latch.answerGrant.jobId !== undefined && latch.answerGrant.jobId === deps.rowId;
      if (sameTrigger && sameJob) {
        logger(`answer round retry continues same grant for ${prefix} trigger, revalidating admission`);
      } else {
        if (sameTrigger) {
          logger(`answer round already granted for ${prefix} trigger, no second admission`);
        } else {
          logger(`answer round already granted for ${prefix}, no further grant`);
        }
        return { decision: "silent" };
      }
    }
    if (commentId !== undefined && latch.handledCommentIds.includes(commentId)) return { decision: "silent" };
    if (reviewId !== undefined && latch.handledReviewIds.includes(reviewId)) return { decision: "silent" };
    let pr: Awaited<ReturnType<typeof resolveWorkerPullRequest>>;
    try {
      pr = await resolveWorkerPullRequest(api, job.owner, job.repo, job.issueNumber, deps.botUsername, job.prNumber);
    } catch {
      return { decision: "silent" };
    }
    if (
      !pr ||
      !isEligibleWorkerPR(pr, job.owner, job.repo) ||
      pr.state !== "open" ||
      (pr as { merged?: boolean }).merged
    ) {
      return { decision: "silent" };
    }
    const headSha: string = (pr.head as { sha: string }).sha;
    let rawComments: Array<{ id: number; body?: string | null; user?: { login?: string }; created_at?: string }> = [];
    let rawReviews: Array<{
      id: number;
      body?: string | null;
      content?: string | null;
      user?: { login?: string };
      state?: string;
      type?: string;
      commit_id?: string;
      submitted_at?: string;
      updated_at?: string;
      created_at?: string;
    }> = [];
    let rawInlines: Array<{
      id: number;
      body?: string | null;
      user?: { login?: string };
      pull_request_review_id?: number;
      path?: string;
      new_position?: number;
      resolved?: boolean;
      resolver?: unknown;
    }> = [];
    try {
      const [comments, reviews] = await Promise.all([
        (api.listIssueComments as (o: string, r: string, n: number) => Promise<any[]>)(job.owner, job.repo, pr.number),
        (api.listPullReviews as (o: string, r: string, n: number) => Promise<any[]>)(job.owner, job.repo, pr.number),
      ]);
      rawComments = comments ?? [];
      rawReviews = reviews ?? [];
      try {
        rawInlines =
          (await (api.listPullReviewComments as (...a: unknown[]) => Promise<any[]>)(
            job.owner,
            job.repo,
            pr.number,
            rawReviews
          )) ?? [];
      } catch (err) {
        if (err instanceof Error && /→ 404\b/.test(err.message)) rawInlines = [];
        else throw err;
      }
    } catch {
      return { decision: "silent" };
    }
    let liveBody = "";
    let liveAuthor: string | undefined;
    let liveFound = false;
    if (commentId !== undefined) {
      const issueMatch = rawComments.find((c) => c.id === commentId);
      const inlineMatch = rawInlines.find((c) => (c as { id: number }).id === commentId);
      const found = issueMatch ?? (inlineMatch as unknown as typeof issueMatch);
      if (!found) return { decision: "silent" };
      liveBody = (found.body ?? "") as string;
      liveAuthor = found.user?.login;
      liveFound = true;
    } else if (reviewId !== undefined) {
      const found = rawReviews.find((r) => r.id === reviewId);
      if (!found) return { decision: "silent" };
      liveBody = (found.body ?? found.content ?? "") as string;
      liveAuthor = found.user?.login;
      liveFound = true;
    }
    if (!liveFound) return { decision: "silent" };
    if (!liveBody.trim()) return { decision: "silent" };
    if (isJumiWorkerBody(liveBody)) return { decision: "silent" };
    if (liveBodyBytes(liveBody) > FEEDBACK_MAX_BYTES) return { decision: "silent" };
    if (!liveAuthor || !loginEquals(liveAuthor, sender)) return { decision: "silent" };
    if (loginEquals(sender, deps.botUsername)) return { decision: "silent" };
    if (loginInList(sender, deps.followupIgnoreLogins)) return { decision: "silent" };
    let trusted = false;
    try {
      trusted = await senderCanSteer(api, job.owner, job.repo, sender, deps.trustedSenderLogins);
    } catch {
      return { decision: "silent" };
    }
    if (!trusted) return { decision: "silent" };
    const webhookBody = typeof trigger.body === "string" ? trigger.body.trim() : "";
    if (webhookBody && webhookBody !== liveBody.trim()) {
      logger(`answer round stale webhook body for ${prefix}, fails closed`);
      return { decision: "silent" };
    }
    let ignoreAuthors: string[] | undefined;
    try {
      const { loadIgnoreConflictsAuthors } = await import("./ignore_conflicts.ts");
      ignoreAuthors = await loadIgnoreConflictsAuthors(
        api,
        job.owner,
        job.repo,
        job.defaultBranch || deps.defaultBranch,
        logger
      );
    } catch {
      ignoreAuthors = undefined;
    }
    if (ignoreAuthors === undefined) return { decision: "decline" };
    let conflictRound = 0;
    try {
      conflictRound = (await readConflictLatch(skipLatches, key)).round;
    } catch {
      return { decision: "silent" };
    }
    const mergeable = (pr as { mergeable?: boolean | null }).mergeable;
    if (mergeable === false) {
      let conflictedLeft = false;
      try {
        const { isLeftToAuthor } = await import("./ignore_conflicts.ts");
        let settingsBranch = (job.defaultBranch || deps.defaultBranch || "").trim();
        if (!settingsBranch) {
          try {
            const repoInfo = await (api.getRepo as (o: string, r: string) => Promise<{ default_branch?: string }>)(
              job.owner,
              job.repo
            );
            settingsBranch = (repoInfo.default_branch ?? "").trim();
          } catch {
            settingsBranch = "";
          }
        }
        const left = await isLeftToAuthor(
          api,
          job.owner,
          job.repo,
          pr as never,
          {
            botUsername: deps.botUsername,
            ignoreConflictsLabel: undefined,
            ignoreConflictsAuthors: ignoreAuthors,
            prAuthor: (pr as { user?: { login?: string } }).user?.login,
            defaultBranch: job.defaultBranch || deps.defaultBranch,
          },
          logger
        );
        conflictedLeft = mergeable === false && left;
      } catch {
        return { decision: "silent" };
      }
      if (!conflictedLeft && conflictRound >= deps.maxConflictRounds) return { decision: "decline" };
    }
    let snapshot: Awaited<ReturnType<typeof buildFollowUpSnapshot>>;
    try {
      const { loadSettingsSnapshot } = await import("./repo_settings.ts");
      let settingsBranch = (job.defaultBranch || deps.defaultBranch || "").trim();
      if (!settingsBranch) {
        try {
          const repoInfo = await (api.getRepo as (o: string, r: string) => Promise<{ default_branch?: string }>)(
            job.owner,
            job.repo
          );
          settingsBranch = (repoInfo.default_branch ?? "").trim();
        } catch {
          settingsBranch = "";
        }
      }
      const settings = settingsBranch
        ? await loadSettingsSnapshot(api, job.owner, job.repo, settingsBranch)
        : ({ state: "no-branch" } as never);
      snapshot = await buildFollowUpSnapshot(
        {
          owner: job.owner,
          repo: job.repo,
          issueNumber: job.issueNumber,
          pr: pr as never,
          job,
          botUsername: deps.botUsername,
          home: deps.home,
          defaultBranch: job.defaultBranch || deps.defaultBranch,
          deployment: {
            maxFollowupRounds: deps.maxFollowupRounds,
            maxConflictRounds: deps.maxConflictRounds,
            followupIgnoreLogins: deps.followupIgnoreLogins,
            trustedSenderLogins: deps.trustedSenderLogins,
          },
          settings,
          skipLatches,
        },
        { api, log: logger }
      );
    } catch {
      return { decision: "silent" };
    }
    const assessment = assessAnswerRoundReview(snapshot.items, headSha, deps.botUsername);
    const idLabel = commentId !== undefined ? `(comment ${commentId})` : `(review ${reviewId})`;
    const idForBody = commentId !== undefined ? commentId : reviewId;
    const postRefusal = async (why: string): Promise<void> => {
      logger(`post-cap answer refused for ${job.owner}/${job.repo}#${pr.number} ${idLabel}: ${why}`);
      try {
        await (api.createIssueComment as (o: string, r: string, n: number, b: string) => Promise<unknown>)(
          job.owner,
          job.repo,
          pr.number,
          `Jumi did not act on your comment${idForBody !== undefined ? ` ${idForBody}` : ""}: ${why}, so the follow-up round cap still applies.`
        );
      } catch (err) {
        logger(
          `post-cap refusal comment failed for ${job.owner}/${job.repo}#${pr.number}: ${errorMessage(err as Error)}`
        );
      }
      try {
        const current = await readFollowUpLatch(skipLatches, key);
        await fencedLatches.put(key, {
          followup: buildPostCapHandledLatch(current, { commentId, reviewId }, new Date().toISOString(), pr.number),
        });
      } catch (err) {
        // A fenced handled write rejected by a generation bump or an
        // unsupported store must settle through the authoritative fence
        // path, not as a silent skip: rethrow so the recorded flag wins.
        if (isLatchFenceError(err)) throw err;
        logger(
          `post-cap handled latch update failed for ${job.owner}/${job.repo}#${pr.number}: ${errorMessage(err as Error)}`
        );
      }
    };
    if (!assessment.foundOnHead) {
      const why = assessment.hasAnyReview
        ? "the held review is on an older head"
        : "no open ❓ maintainer: question on the current head";
      await postRefusal(why);
      return { decision: "refused" };
    }
    if (assessment.incomplete) {
      await postRefusal("the held review is incomplete");
      return { decision: "refused" };
    }
    if (assessment.openCount === 0) {
      await postRefusal("no open ❓ maintainer: question on the current head");
      return { decision: "refused" };
    }
    const { decide: decideFn } = await import("./pr_decision.ts");
    void decideFn;
    let leftResolved:
      | { value: { leftToAuthor: boolean; leftReason: string; conflictedLeftToAuthor: boolean } }
      | undefined;
    let diffResolved: { value: string | undefined } | undefined;
    let final: ReturnType<typeof decide> | undefined;
    for (let i = 0; i < 3; i++) {
      const input: Parameters<typeof decide>[0] = {
        branchIsDefault: false,
        triggerCommentId: commentId,
        triggerReviewId: reviewId,
        handledCommentIds: snapshot.latch.followup.handledCommentIds,
        handledReviewIds: snapshot.latch.followup.handledReviewIds,
        ciWake: false,
        ignoreAuthors: snapshot.lists.ignoreAuthors,
        mergeable: snapshot.pr.mergeable,
        conflictRound: snapshot.latch.conflict.round,
        maxConflictRounds: snapshot.policy.maxConflictRounds,
        ...(leftResolved ? { leftToAuthor: leftResolved } : {}),
        hasFeedback: snapshot.hasFeedback,
        stateRound: snapshot.latch.followup.round,
        maxFollowupRounds: snapshot.policy.maxFollowupRounds,
        answerRoundPastCap: true,
        ciPending: snapshot.ci.pending,
        ciUnhandled: snapshot.ci.unhandled,
        ...(snapshot.currentFingerprint ? { preCapFingerprint: snapshot.currentFingerprint } : {}),
        ...(snapshot.findingIdentityHash ? { findingIdentityHash: snapshot.findingIdentityHash } : {}),
        ...(diffResolved ? { diffHash: diffResolved } : {}),
        stuckFingerprints: snapshot.latch.stuck.fingerprints,
        quotaStuck: isQuotaStuck(snapshot.latch.stuck),
        quotaReason: quotaStuckReasonForText(snapshot.latch.stuck.quota?.reason),
        owner: job.owner,
        repo: job.repo,
        prNumber: pr.number,
      };
      const out = decide(input);
      if (out.kind !== "need") {
        final = out;
        break;
      }
      if (out.field === "leftToAuthor") {
        const resolved = await snapshot.getLeftToAuthor();
        leftResolved = {
          value: {
            leftToAuthor: resolved.leftToAuthor,
            leftReason: resolved.leftReason,
            conflictedLeftToAuthor: resolved.conflictedLeftToAuthor,
          },
        };
      } else {
        diffResolved = { value: await snapshot.getPrDiffHash() };
      }
    }
    if (!final || final.kind !== "run" || !final.hasFeedback) {
      return { decision: "decline" };
    }
    const kind = commentId !== undefined ? ("comment" as const) : ("review" as const);
    const id = (commentId ?? reviewId) as number;
    try {
      const current = await readFollowUpLatch(skipLatches, key);
      if (
        (commentId !== undefined && current.handledCommentIds.includes(commentId)) ||
        (reviewId !== undefined && current.handledReviewIds.includes(reviewId))
      ) {
        return { decision: "silent" };
      }
      if (current.answerGrant) {
        // Same consumed-vs-failed distinction as the early check: a consumed
        // grant or a distinct delivery gets no second admission, while a
        // same-job retry whose granted trigger is still unhandled continues
        // the same grant without writing a second grant record.
        if (isGrantConsumed(current)) {
          logger(`answer round already granted for ${prefix}, no second admission`);
          return { decision: "silent" };
        }
        const sameTrigger = grantMatchesTrigger(current.answerGrant, commentId, reviewId);
        const sameJob = current.answerGrant.jobId !== undefined && current.answerGrant.jobId === deps.rowId;
        if (sameTrigger && sameJob) {
          logger(`answer round retry continues same grant for ${prefix}, no second grant record`);
        } else {
          logger(`answer round already granted for ${prefix}, no second admission`);
          return { decision: "silent" };
        }
      } else {
        await fencedLatches.put(key, {
          followup: {
            prNumber: pr.number,
            round: current.round,
            lastHeadSha: current.lastHeadSha,
            handledCommentIds: current.handledCommentIds,
            handledReviewIds: current.handledReviewIds,
            handledReviewFindings: current.handledReviewFindings,
            updatedAt: new Date().toISOString(),
            ...preservedFollowUpExtras(current),
            answerGrant: { kind, id, jobId: deps.rowId },
          },
        });
      }
    } catch (err) {
      // A fenced grant write rejected by a generation bump or an
      // unsupported store must settle through the authoritative fence
      // path, not as a silent skip: rethrow so the recorded flag wins.
      if (isLatchFenceError(err)) throw err;
      return { decision: "silent" };
    }
    try {
      const check = await readFollowUpLatch(skipLatches, key);
      void check;
    } catch {
      return { decision: "silent" };
    }
    try {
      void store;
      void parseReviewedCommitSha;
      void commitMatchesHead;
      void readStuckLatch;
    } catch {
      /* no-op */
    }
    logger(`answer round past cap for ${job.owner}/${job.repo}#${pr.number} ${idLabel}`);
    return { decision: "admit" };
  } catch (err) {
    // The recorded fence flag (not the runner return) is authoritative:
    // never convert a fence rejection into a decline/silent outcome here.
    if (isLatchFenceError(err)) throw err;
    logger(`answer gate failed for ${job.owner}/${job.repo}#${job.issueNumber}: ${errorMessage(err as Error)}`);
    return { decision: "decline" };
  }
}
