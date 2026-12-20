import { describe, test } from "bun:test";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import {
  ambiguousSettlementRecoversWithoutOverwrite,
  failedDeferralRecoversThroughLease,
  followUpBotAuthoredWithoutIssueAdmitsViaPickupLabel,
  followUpDuplicateWakePreservesGeneration,
  followUpInternalKeepsPrivatePolicy,
  followUpOwnerRateLimitPreservesUnknownBudget,
  followUpPreflightCancelHoldVariants,
  followUpPreflightCancelLostAckRereadFailureRunsCleanupOnce,
  followUpPreflightCancelLostAckRunsCleanupOnce,
  followUpPreflightCancelNoticeFailureStillCleansUp,
  followUpPreflightCancelReadFailureLeavesRecovery,
  followUpPreflightCancelRefusedAfterOtherWorkerSettlement,
  followUpPreflightCancelRefusedLeavesRecovery,
  followUpPreflightCancelRunsWorkerCleanup,
  followUpPreflightCancelWinsOverExhaustion,
  followUpPreflightExhaustMarkPublishedLostAckRunsCleanupOnce,
  followUpPreflightExhaustMarkPublishedRefusedAfterOtherWorkerSettlement,
  followUpPreflightLeaseLossStopsWithoutCleanup,
  followUpPreflightOtherWorkerCancelOnExhaustionStopsWithoutCleanup,
  followUpPreflightOtherWorkerCancelStopsWithoutCleanup,
  followUpRateLimitAfterVisibilityPreservesUnknownBudget,
  followUpRevalidationMissingWaits,
  followUpRevalidationRequiresPickupAndSameRepo,
  followUpSecondOwnerLimitKeepsCarriedWait,
  followUpUnknownDefersAndPublicContinuation,
  giteaUnreadableRepoKeepsPrivateFallback,
  githubAbsentVisibilityFieldAdmitsPublic,
  githubNotFoundIsUnknownVisibilityWait,
  privateCapableRouteStillDefersUnknown,
  reviewCancellationDuringRead,
  reviewDueCancellationStops,
  reviewNetworkFailureRetriesThenExhausts,
  reviewOwnerRateLimitExhaustsVisibly,
  reviewOwnerRateLimitPreservesUnknownBudget,
  reviewPlain403IsUnknownNotRateLimit,
  reviewPrimaryAndSecondaryLimitsUseRateLimitWait,
  reviewPrivateAndInternalKeepPrivatePolicy,
  reviewRateLimitsExhaustAt24,
  reviewStaleAndClosedSettleWithoutInference,
  reviewUnknownDefersThenPublicContinuation,
  visibilityExhaustCancelRunsWorkerCleanup,
  visibilityExhaustPreservesPersistedReviewResult,
} from "./harness/pi_visibility_retry.ts";

describe("Pi GitHub visibility retry", () => {
  test("review unknown defers, duplicate wakes/restart keep the wait, public due runs once", async () => {
    await reviewUnknownDefersThenPublicContinuation(new MemoryReviewJobStore());
  });
  test("review network failures use 1/2/5 minutes then settle on the fourth", async () => {
    await reviewNetworkFailureRetriesThenExhausts(new MemoryReviewJobStore());
  });
  test("plain 403 is an unknown visibility failure, not a rate limit", async () => {
    await reviewPlain403IsUnknownNotRateLimit(new MemoryReviewJobStore());
  });
  for (const variant of ["primary", "secondary"] as const) {
    test(`${variant} visibility limit uses rate-limit accounting and continues when due`, async () => {
      await reviewPrimaryAndSecondaryLimitsUseRateLimitWait(new MemoryReviewJobStore(), variant);
    });
  }
  test("recognized visibility rate limits cap at 24 failed reads", async () => {
    await reviewRateLimitsExhaustAt24(new MemoryReviewJobStore());
  });
  for (const variant of ["private", "internal"] as const) {
    test(`${variant} visibility keeps private policy`, async () => {
      await reviewPrivateAndInternalKeepPrivatePolicy(new MemoryReviewJobStore(), variant);
    });
  }
  for (const caseName of ["closed", "merged", "merged_at", "head"] as const) {
    test(`stale review (${caseName}) settles without inference`, async () => {
      await reviewStaleAndClosedSettleWithoutInference(new MemoryReviewJobStore(), caseName);
    });
  }
  for (const variant of ["primary", "secondary"] as const) {
    test(`${variant} owner rate limit keeps the visibility unknown budget`, async () => {
      await reviewOwnerRateLimitPreservesUnknownBudget(new MemoryReviewJobStore(), variant);
    });
  }
  test("owner rate limit exhaustion settles visibly with both causes", async () => {
    await reviewOwnerRateLimitExhaustsVisibly(new MemoryReviewJobStore());
  });
  test("follow-up rate limit keeps the visibility unknown budget", async () => {
    await followUpRateLimitAfterVisibilityPreservesUnknownBudget(new MemoryReviewJobStore());
  });
  for (const variant of ["primary", "secondary"] as const) {
    test(`${variant} preflight owner rate limit keeps the follow-up visibility budget`, async () => {
      await followUpOwnerRateLimitPreservesUnknownBudget(new MemoryReviewJobStore(), variant);
    });
  }
  for (const variant of ["primary", "secondary"] as const) {
    for (const carried of ["rate", "unknown"] as const) {
      test(`${variant} second owner limit keeps the carried ${carried} wait`, async () => {
        await followUpSecondOwnerLimitKeepsCarriedWait(new MemoryReviewJobStore(), variant, carried);
      });
    }
  }
  test("bot-authored PR without a working issue admits through its pickup label", async () => {
    await followUpBotAuthoredWithoutIssueAdmitsViaPickupLabel(new MemoryReviewJobStore());
  });
  test("cancellation wins during the visibility read", async () => {
    await reviewCancellationDuringRead(new MemoryReviewJobStore());
  });
  test("due lease cancellation stops before inference", async () => {
    await reviewDueCancellationStops(new MemoryReviewJobStore());
  });
  test("follow-up internal visibility keeps private policy", async () => {
    await followUpInternalKeepsPrivatePolicy(new MemoryReviewJobStore());
  });
  for (const kind of ["review", "follow-up"] as const) {
    test(`gitea ${kind} unreadable visibility keeps the private fallback refusal`, async () => {
      await giteaUnreadableRepoKeepsPrivateFallback(new MemoryReviewJobStore(), kind);
    });
    test(`github ${kind} admits public scope when the optional visibility field is absent`, async () => {
      await githubAbsentVisibilityFieldAdmitsPublic(new MemoryReviewJobStore(), kind);
    });
    test(`github ${kind} defers unknown visibility even with a private-capable route`, async () => {
      await privateCapableRouteStillDefersUnknown(new MemoryReviewJobStore(), kind);
    });
  }
  test("ambiguous 404 repository detail is an unknown-counted visibility wait", async () => {
    await githubNotFoundIsUnknownVisibilityWait(new MemoryReviewJobStore());
  });
  test("follow-up unknown defers then continues when public", async () => {
    await followUpUnknownDefersAndPublicContinuation(new MemoryReviewJobStore());
  });
  for (const caseName of [
    "draft missing head repo",
    "wip missing head repo",
    "fork",
    "head",
    "closed",
    "not picked",
    "issue closed",
    "jumi label closed issue",
    "foreign body issue",
    "bot-authored unpicked",
  ] as const) {
    test(`follow-up revalidation settles ineligible (${caseName})`, async () => {
      await followUpRevalidationRequiresPickupAndSameRepo(new MemoryReviewJobStore(), caseName);
    });
  }
  test("failed follow-up revalidation waits under the same bounds", async () => {
    await followUpRevalidationMissingWaits(new MemoryReviewJobStore());
  });
  test("failed deferral recovers through lease expiry", async () => {
    await failedDeferralRecoversThroughLease(new MemoryReviewJobStore());
  });
  test("ambiguous settlement recovers without overwriting", async () => {
    await ambiguousSettlementRecoversWithoutOverwrite(new MemoryReviewJobStore());
  });
  test("duplicate follow-up wake keeps the wait and generation", async () => {
    await followUpDuplicateWakePreservesGeneration(new MemoryReviewJobStore());
  });
  test("visibility exhaust on a publish rate limit preserves the persisted review result", async () => {
    await visibilityExhaustPreservesPersistedReviewResult(new MemoryReviewJobStore());
  });
  test("cancelled markPublished during visibility exhaustion runs worker cleanup", async () => {
    await visibilityExhaustCancelRunsWorkerCleanup(new MemoryReviewJobStore());
  });
  for (const variant of ["primary", "secondary"] as const) {
    test(`${variant} preflight limit cancel on a due follow-up runs worker cleanup`, async () => {
      await followUpPreflightCancelRunsWorkerCleanup(new MemoryReviewJobStore(), variant);
    });
  }
  test("preflight limit cancel wins over visibility exhaustion", async () => {
    await followUpPreflightCancelWinsOverExhaustion(new MemoryReviewJobStore());
  });
  test("lost-ack cancel write on the preflight path runs cleanup once", async () => {
    await followUpPreflightCancelLostAckRunsCleanupOnce(new MemoryReviewJobStore());
  });
  test("lost-ack cancel write with a failed settler reread runs cleanup once", async () => {
    await followUpPreflightCancelLostAckRereadFailureRunsCleanupOnce(new MemoryReviewJobStore());
  });
  test("lost-ack exhaustion markPublished runs cleanup once", async () => {
    await followUpPreflightExhaustMarkPublishedLostAckRunsCleanupOnce(new MemoryReviewJobStore());
  });
  test("other worker's preflight cancel settlement gets no cleanup from the stale worker", async () => {
    await followUpPreflightOtherWorkerCancelStopsWithoutCleanup(new MemoryReviewJobStore());
  });
  test("other worker's exhaustion cancel settlement gets no cleanup from the stale worker", async () => {
    await followUpPreflightOtherWorkerCancelOnExhaustionStopsWithoutCleanup(new MemoryReviewJobStore());
  });
  test("refused cancel write on the preflight path leaves recovery without cleanup", async () => {
    await followUpPreflightCancelRefusedLeavesRecovery(new MemoryReviewJobStore());
  });
  test("refused cancel write after another actor's settlement runs no cleanup", async () => {
    await followUpPreflightCancelRefusedAfterOtherWorkerSettlement(new MemoryReviewJobStore());
  });
  test("refused exhaustion publish after another actor's settlement runs no cleanup", async () => {
    await followUpPreflightExhaustMarkPublishedRefusedAfterOtherWorkerSettlement(new MemoryReviewJobStore());
  });
  test("lease loss during the preflight limit stops without cleanup", async () => {
    await followUpPreflightLeaseLossStopsWithoutCleanup(new MemoryReviewJobStore());
  });
  test("failed ownership read on the preflight cancel leaves recovery without cleanup", async () => {
    await followUpPreflightCancelReadFailureLeavesRecovery(new MemoryReviewJobStore());
  });
  test("missing ownership read on the preflight cancel leaves recovery without cleanup", async () => {
    await followUpPreflightCancelReadFailureLeavesRecovery(new MemoryReviewJobStore(), "missing");
  });
  test("stopped notice failure on the preflight cancel still cleans up independently", async () => {
    await followUpPreflightCancelNoticeFailureStillCleansUp(new MemoryReviewJobStore());
  });
  for (const variant of [
    "pending-suggestion",
    "already-resolved",
    "maintainer",
    "superseded",
    "status-throw",
  ] as const) {
    test(`preflight cancel hold variant ${variant}`, async () => {
      await followUpPreflightCancelHoldVariants(new MemoryReviewJobStore(), variant);
    });
  }
});
