import { test } from "bun:test";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import {
  ambiguousDeferRereadConfirmsWait,
  cancellationWinsOnRateLimit,
  cleanMissingAliasFallbackRuns,
  exhaustionCancelRunsWorkerCleanup,
  exhaustionSettlesTerminalOnSameRow,
  lostLeaseWinsOnRateLimit,
  plain403KeepsCurrentBehavior,
  primaryRepoLimitDefersAndDueWorkerRuns,
  refusedDeferLeavesLeaseForRecovery,
  secondaryContentsLimitDefersWithHealthyAlias,
  uncertainCancelSettleExpiresLeaseForRecovery,
} from "./harness/worker_owner_rate_limit.ts";

test("primary 403 at the owner repo detail defers the leased worker and runs when due", async () => {
  await primaryRepoLimitDefersAndDueWorkerRuns(new MemoryReviewJobStore());
});

test("secondary 429 at Contents defers before the healthy alias", async () => {
  await secondaryContentsLimitDefersWithHealthyAlias(new MemoryReviewJobStore());
});

test("a plain 403 owner lookup keeps today's non-defer behavior", async () => {
  await plain403KeepsCurrentBehavior(new MemoryReviewJobStore());
});

test("cancellation during a rate-limited owner lookup wins over defer", async () => {
  await cancellationWinsOnRateLimit(new MemoryReviewJobStore());
});

test("an uncertain cancel settle expires the lease for ordinary recovery", async () => {
  await uncertainCancelSettleExpiresLeaseForRecovery(new MemoryReviewJobStore());
});

test("a lease lost during a rate-limited owner lookup wins over defer", async () => {
  await lostLeaseWinsOnRateLimit(new MemoryReviewJobStore());
});

test("a refused defer leaves the lease for ordinary recovery", async () => {
  await refusedDeferLeavesLeaseForRecovery(new MemoryReviewJobStore());
});

test("an ambiguous defer is decided by re-reading the landed wait", async () => {
  await ambiguousDeferRereadConfirmsWait(new MemoryReviewJobStore());
});

test("repeated limits exhaust to the terminal rate-limit reason on the same row", async () => {
  await exhaustionSettlesTerminalOnSameRow(new MemoryReviewJobStore());
});

test("cancellation on the exhaustion path runs the worker cancel cleanup", async () => {
  await exhaustionCancelRunsWorkerCleanup(new MemoryReviewJobStore());
});

test("a clean 404 falls back to the alias owner repo and runs", async () => {
  await cleanMissingAliasFallbackRuns(new MemoryReviewJobStore());
});
