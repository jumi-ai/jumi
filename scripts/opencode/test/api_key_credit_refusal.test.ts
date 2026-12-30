import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { describeApiKeyCreditRefusalScenarios } from "./harness/api_key_credit_refusal.ts";

describeApiKeyCreditRefusalScenarios(
  "API-key credit refusal release (memory store)",
  async () => {
    return new MemoryReviewJobStore();
  },
  {
    listApiKeyRows: async (store) => {
      const memory = store as MemoryReviewJobStore;
      return memory.modelRuns
        .filter((row) => row.apiKey === true)
        .map((row) => ({
          costUsd: typeof row.costUsd === "number" ? row.costUsd : null,
          costReported: row.costReported === true,
          sessionId: typeof row.sessionId === "string" ? row.sessionId : null,
        }));
    },
  }
);
