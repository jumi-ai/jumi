import { test } from "bun:test";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import {
  cancellationWinsOnRateLimit,
  exhaustionSavesTerminalRateLimitError,
  failedDeferLeavesLeaseRecovery,
  plain403StillDenies,
  primaryRepoLimitDefersAndDueReviewRuns,
  requiredOwnerMissingStillDenies,
  secondaryContentsLimitDefersWithHealthyAlias,
} from "./harness/pi_owner_rate_limit.ts";

test("primary 403 at owner repo detail defers, preserves the wait and runs when due", async () => {
  await primaryRepoLimitDefersAndDueReviewRuns(new MemoryReviewJobStore());
});

test("secondary 429 at owner Contents stops before the healthy alias and defers", async () => {
  await secondaryContentsLimitDefersWithHealthyAlias(new MemoryReviewJobStore());
});

test("cancellation during a rate-limited owner read wins over defer", async () => {
  await cancellationWinsOnRateLimit(new MemoryReviewJobStore());
});

test("exhaustion saves the terminal rate-limit error on the same row", async () => {
  await exhaustionSavesTerminalRateLimitError(new MemoryReviewJobStore());
});

test("a refused defer leaves the row for normal lease recovery", async () => {
  await failedDeferLeavesLeaseRecovery(new MemoryReviewJobStore());
});

test("a plain 403 owner denial still skips with a failure status", async () => {
  await plain403StillDenies(new MemoryReviewJobStore());
});

test("a missing required owner still skips with a failure status", async () => {
  await requiredOwnerMissingStillDenies(new MemoryReviewJobStore());
});
