import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { describeQuotaRecoveryScenarios } from "./harness/quota_recovery.ts";

describeQuotaRecoveryScenarios(
  "quota recovery wakes waiting jobs (memory store)",
  async () => {
    const store = new MemoryReviewJobStore();
    return store;
  },
  {
    setCarriedError: async (store, rowId, error) => {
      const row = (store as MemoryReviewJobStore).rows.find((candidate) => candidate.id === rowId);
      if (row) row.error = error;
    },
  }
);
