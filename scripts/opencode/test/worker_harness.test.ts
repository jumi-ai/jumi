import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decideFollowUpCiHold } from "../src/followup_ci_hold.ts";
import { enqueueWorkflowFollowUpsWithHold, recoverFollowUpCiHolds } from "../src/followup_ci_hold_router.ts";
import { QueueUnavailableError } from "../src/sql_client.ts";
import type { IssueJob } from "../src/types.ts";
import {
  parseWorkerHarnessValue,
  resolveHoldWorkerHarness,
  resolveWorkerJobHarness,
  WORKER_JOB_TEMPLATE_FILE_ENV,
  type WorkerHarnessSelection,
  workerHarnessFromTemplateJson,
} from "../src/worker_harness.ts";
import { withEnv } from "./harness/env.ts";
import { withWorkspace } from "./harness/temp.ts";

const HEAD = "b".repeat(40);
const NOW = 1_700_000_000_000;

function piTemplate(): Record<string, unknown> {
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name: "placeholder" },
    spec: {
      template: {
        spec: {
          containers: [{ name: "job", image: "example-image:1", env: [{ name: "JUMI_HARNESS_MODE", value: "pi" }] }],
        },
      },
    },
  };
}

function legacyTemplate(): Record<string, unknown> {
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name: "placeholder" },
    spec: {
      template: {
        spec: {
          containers: [
            { name: "job", image: "example-image:1", env: [{ name: "JUMI_HARNESS_MODE", value: "legacy" }] },
          ],
        },
      },
    },
  };
}

function openPr(owner: string, repo: string) {
  return {
    number: 100,
    state: "open",
    head: { sha: HEAD, ref: "feature", repo: { full_name: `${owner}/${repo}` } },
    base: { ref: "main" },
  };
}

function partialJob(): Omit<IssueJob, "delivery" | "receivedAt"> {
  return {
    owner: "o",
    repo: "r",
    issueNumber: 12,
    action: "completed",
    title: "",
    body: "",
    htmlUrl: "",
    issueUpdatedAt: new Date(NOW).toISOString(),
    defaultBranch: "main",
    cloneUrl: "",
    mode: "follow-up",
    prNumber: 100,
    headSha: HEAD,
    trigger: { event: "workflow_job", sender: "workflow_job" },
  };
}

describe("worker harness selection", () => {
  test("parses template env entries", () => {
    expect(workerHarnessFromTemplateJson(piTemplate())).toBe("pi");
    expect(workerHarnessFromTemplateJson(legacyTemplate())).toBe("legacy");
    expect(workerHarnessFromTemplateJson({ spec: {} })).toBe("unknown");
    expect(workerHarnessFromTemplateJson(null)).toBe("unknown");
    expect(parseWorkerHarnessValue("pi")).toBe("pi");
    expect(parseWorkerHarnessValue("legacy")).toBe("legacy");
    expect(parseWorkerHarnessValue(undefined)).toBe("unknown");
    expect(parseWorkerHarnessValue("bogus")).toBe("unknown");
    const mixed: WorkerHarnessSelection = workerHarnessFromTemplateJson({
      spec: {
        template: {
          spec: {
            containers: [
              { env: [{ name: "JUMI_HARNESS_MODE", value: "legacy" }] },
              { env: [{ name: "JUMI_HARNESS_MODE", value: "pi" }] },
            ],
          },
        },
      },
    });
    expect(mixed).toBe("pi");
  });

  test("missing file and invalid JSON are unknown", async () => {
    await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: undefined }, async () => {
      expect(await resolveWorkerJobHarness()).toBe("unknown");
      expect(await resolveHoldWorkerHarness("legacy")).toBe("legacy");
      expect(await resolveHoldWorkerHarness(undefined)).toBe("unknown");
    });
    await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: "/nonexistent-template.json" }, async () => {
      expect(await resolveWorkerJobHarness()).toBe("unknown");
    });
    await withWorkspace(async (dir) => {
      const path = join(dir, "job.json");
      await writeFile(path, "not json", "utf8");
      expect(await resolveWorkerJobHarness({ templateFile: path })).toBe("unknown");
    });
  });

  test("resolves the template file when configured", async () => {
    await withWorkspace(async (dir) => {
      const path = join(dir, "job.json");
      await writeFile(path, JSON.stringify(piTemplate()), "utf8");
      expect(await resolveWorkerJobHarness({ templateFile: path })).toBe("pi");
      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: path }, async () => {
        expect(await resolveWorkerJobHarness()).toBe("pi");
        expect(await resolveHoldWorkerHarness("legacy")).toBe("pi");
      });
    });
  });

  test("webhook admission uses the worker template ahead of the router mode", async () => {
    await withWorkspace(async (dir) => {
      const templatePath = join(dir, "job.json");
      await writeFile(templatePath, JSON.stringify(piTemplate()), "utf8");
      const seen: Array<string | undefined> = [];
      const decideHold = async (opts: Parameters<typeof decideFollowUpCiHold>[0]) => {
        seen.push(opts.harnessMode);
        return { hold: false as const, reason: "stub admits" };
      };
      const api = {
        getPR: async (owner: string, repo: string, _prNumber: number) => openPr(owner, repo),
        listCheckRuns: async () => ({}),
        getIssue: async () => ({ state: "open" }),
      };
      const queue = {
        enqueue: (job: IssueJob) => ({ key: `ledger:${job.headSha}`, queued: true }),
      };
      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: templatePath }, async () => {
        const res = await enqueueWorkflowFollowUpsWithHold({
          holdStore: {},
          workerQueue: queue,
          api: api as never,
          jobs: [partialJob()],
          payloadHeadSha: HEAD,
          payloadHeadBranch: "feature",
          policy: { botUsername: "jumi[bot]", harnessMode: "legacy", forgeKind: "github" },
          logger: () => undefined,
          home: "/tmp",
          forgeKind: "github",
          defaultBranch: "main",
          delivery: "d1",
          followupDelivery: "f1",
          receivedAt: new Date(NOW).toISOString(),
          nowMs: NOW,
          decideHold: decideHold as never,
        });
        expect(res.status).toBe(202);
      });
      expect(seen).toEqual(["pi"]);
    });
  });

  test("legacy and unknown worker selections admit", async () => {
    await withWorkspace(async (dir) => {
      const templatePath = join(dir, "job.json");
      await writeFile(templatePath, JSON.stringify(legacyTemplate()), "utf8");
      const seen: Array<string | undefined> = [];
      const decideHold = async (opts: Parameters<typeof decideFollowUpCiHold>[0]) => {
        seen.push(opts.harnessMode);
        return { hold: false as const, reason: "stub admits" };
      };
      const api = {
        getPR: async (owner: string, repo: string, _prNumber: number) => openPr(owner, repo),
        listCheckRuns: async () => ({}),
        getIssue: async () => ({ state: "open" }),
      };
      const queue = {
        enqueue: (job: IssueJob) => ({ key: `ledger:${job.headSha}`, queued: true }),
      };
      const base = {
        holdStore: {},
        workerQueue: queue,
        api: api as never,
        jobs: [partialJob()],
        payloadHeadSha: HEAD,
        payloadHeadBranch: "feature",
        policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
        logger: () => undefined,
        home: "/tmp",
        forgeKind: "github",
        defaultBranch: "main",
        delivery: "d1",
        followupDelivery: "f1",
        receivedAt: new Date(NOW).toISOString(),
        nowMs: NOW,
        decideHold: decideHold as never,
      };
      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: templatePath }, async () => {
        const res = await enqueueWorkflowFollowUpsWithHold(base);
        expect(res.status).toBe(202);
      });
      expect(seen).toEqual(["legacy"]);

      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: "/nonexistent-template.json" }, async () => {
        seen.length = 0;
        const res = await enqueueWorkflowFollowUpsWithHold({
          ...base,
          policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
        });
        expect(res.status).toBe(202);
      });
      expect(seen).toEqual(["unknown"]);
    });
  });

  test("recovery uses the same worker selection", async () => {
    await withWorkspace(async (dir) => {
      const templatePath = join(dir, "job.json");
      await writeFile(templatePath, JSON.stringify(piTemplate()), "utf8");
      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: templatePath }, async () => {
        const summary = await recoverFollowUpCiHolds({
          holdStore: {},
          workerQueue: { enqueue: () => ({ key: "k", queued: true }) },
          api: { getPR: async () => undefined } as never,
          logger: () => undefined,
          home: "/tmp",
          botUsername: "jumi[bot]",
          forgeKind: "github",
          harnessMode: "legacy",
        });
        expect(summary).toEqual({ checked: 0, released: 0, rearmed: 0, dropped: 0 });
      });
    });
  });

  test("legacy and unknown worker selections skip the hold predicate", async () => {
    const pr = {
      head: { sha: HEAD, ref: "feature", repo: { full_name: "o/r" } },
      base: { ref: "main" },
    } as never;
    const base = {
      api: {} as never,
      owner: "o",
      repo: "r",
      prNumber: 100,
      issueNumber: 12,
      pr,
      jobHeadSha: HEAD,
      jobHeadBranch: "feature",
      defaultBranch: "main",
      botUsername: "jumi[bot]",
      forgeKind: "github",
      home: "/tmp",
      log: () => undefined,
      nowMs: NOW,
    };
    await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: undefined, JUMI_HARNESS_MODE: undefined }, async () => {
      const legacy = await decideFollowUpCiHold({ ...base, harnessMode: "legacy" });
      expect(legacy).toEqual({ hold: false, reason: "non-pi worker keeps today's behavior" });
      const unknown = await decideFollowUpCiHold({ ...base, harnessMode: "unknown" });
      expect(unknown).toEqual({ hold: false, reason: "uncertain worker mode keeps today's behavior" });
      const missing = await decideFollowUpCiHold({ ...base, harnessMode: undefined });
      expect(missing).toEqual({ hold: false, reason: "uncertain worker mode keeps today's behavior" });
    });
  });

  test("hold write failure falls back to enqueue, and a second failure permits redelivery", async () => {
    const holdStore = {
      sql: {
        unsafe: async () => {
          throw new Error("connection reset");
        },
      },
    };
    const api = {
      getPR: async (owner: string, repo: string, _prNumber: number) => openPr(owner, repo),
      listCheckRuns: async () => ({}),
      getIssue: async () => ({ state: "open" }),
    };
    const holdDecision = async () => ({
      hold: true as const,
      holdKey: `follow-up:o/r#100:${HEAD}`,
      waitUntilMs: NOW + 60_000,
      waitMarker: "followup-ci-wait-pending:1",
      firstSeenMs: NOW,
    });
    const failingQueue = {
      enqueue: () => {
        throw new QueueUnavailableError(new Error("ledger down"));
      },
    };
    const unavailable = await enqueueWorkflowFollowUpsWithHold({
      holdStore: holdStore as unknown as object,
      workerQueue: failingQueue,
      api: api as never,
      jobs: [partialJob()],
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      policy: { botUsername: "jumi[bot]", forgeKind: "github" },
      logger: () => undefined,
      home: "/tmp",
      forgeKind: "github",
      defaultBranch: "main",
      delivery: "d-fail",
      followupDelivery: "f-fail",
      receivedAt: new Date(NOW).toISOString(),
      nowMs: NOW,
      workerHarnessMode: "pi",
      decideHold: holdDecision as never,
    });
    expect(unavailable.status).toBe(503);
    const genericQueue = {
      enqueue: () => {
        throw new Error("boom");
      },
    };
    const failed = await enqueueWorkflowFollowUpsWithHold({
      holdStore: holdStore as unknown as object,
      workerQueue: genericQueue,
      api: api as never,
      jobs: [partialJob()],
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      policy: { botUsername: "jumi[bot]", forgeKind: "github" },
      logger: () => undefined,
      home: "/tmp",
      forgeKind: "github",
      defaultBranch: "main",
      delivery: "d-fail",
      followupDelivery: "f-fail",
      receivedAt: new Date(NOW).toISOString(),
      nowMs: NOW,
      workerHarnessMode: "pi",
      decideHold: holdDecision as never,
    });
    expect(failed.status).toBe(500);
  });
});
