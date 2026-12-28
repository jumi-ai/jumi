import { describe, expect, test } from "bun:test";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { enumerateFollowUpWakeOrders, runFollowUpWakeOrder } from "./harness/followup_wake_orders.ts";

describe("follow-up wake handling under every event order (memory)", () => {
  test("MemoryReviewJobStore satisfies every rule for all 630 orders", async () => {
    const orders = enumerateFollowUpWakeOrders();
    expect(orders).toHaveLength(630);
    for (const order of orders) {
      await runFollowUpWakeOrder(new MemoryReviewJobStore(), "MemoryReviewJobStore", order);
    }
  }, 60_000);
});
