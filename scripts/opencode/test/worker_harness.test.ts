import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  decideFollowUpCiHold,
  findFollowUpCiHold,
  followUpHoldKey,
  insertFollowUpCiHoldIfMissing,
} from "../src/followup_ci_hold.ts";
import { enqueueWorkflowFollowUpsWithHold, recoverFollowUpCiHolds } from "../src/followup_ci_hold_router.ts";
import { FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS } from "../src/followup_ci_hold_schedule.ts";
import { githubWebhookPolicy } from "../src/github_webhook.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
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
    merged: false,
    draft: false,
    title: "Fix the thing",
    body: "Fixes #12",
    user: { login: "jumi[bot]" },
    labels: [],
    head: { sha: HEAD, ref: "feature", repo: { full_name: `${owner}/${repo}` } },
    base: { ref: "main", sha: "c".repeat(40) },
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
    expect(mixed).toBe("unknown");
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
      const liveApi = () => ({
        getPR: async (owner: string, repo: string, _prNumber: number) => openPr(owner, repo),
        getIssue: async () => ({ state: "open", labels: [{ name: "jumi" }] }),
        getRepo: async (_owner: string, _repo: string) => ({ default_branch: "main" }),
        getRepoFile: async () => ({ found: false }),
        listIssueComments: async () => [],
        listPullReviews: async () => [],
        listPullReviewComments: async () => [],
        getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
        listCommitStatuses: async () => [],
        listCheckRuns: async () => [{ id: 1, context: "build", state: "pending" }],
        listActionJobs: async () => [],
        getBranch: async () => ({ protected: false }),
        listPullCommits: async () => [],
        getPRFiles: async () => [],
      });
      const seedHold = async (holdStore: object) => {
        const holdKey = followUpHoldKey("o", "r", 100, HEAD);
        await insertFollowUpCiHoldIfMissing(holdStore, {
          jobKey: holdKey,
          owner: "o",
          repo: "r",
          prNumber: 100,
          issueNumber: 12,
          headSha: HEAD,
          delivery: "followup-live-1",
          generation: 0,
          firstSeenMs: NOW - 60_000,
          waitUntilMs: NOW - 1_000,
        });
        return holdKey;
      };
      // Pi worker template wins over a legacy router fallback: still pending rearms.
      await writeFile(templatePath, JSON.stringify(piTemplate()), "utf8");
      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: templatePath }, async () => {
        const holdStore: Record<string, unknown> = {};
        const holdKey = await seedHold(holdStore);
        const enqueued: IssueJob[] = [];
        const summary = await recoverFollowUpCiHolds({
          holdStore: holdStore as object,
          workerQueue: {
            enqueue: (job: IssueJob) => {
              enqueued.push(job);
              return { key: "k", queued: true };
            },
          },
          api: liveApi() as never,
          logger: () => undefined,
          home: "/tmp/jumi-hold-recover-pi-template",
          botUsername: "jumi[bot]",
          forgeKind: "github",
          harnessMode: "legacy",
          defaultBranch: "main",
          nowMs: NOW,
        });
        expect(summary).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
        expect(enqueued.length).toBe(0);
        const retained = await findFollowUpCiHold(holdStore, holdKey);
        expect(retained?.waitUntilMs).toBe(NOW - 60_000 + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS);
      });
      // Legacy worker template wins over a pi router fallback: ordinary release.
      await writeFile(templatePath, JSON.stringify(legacyTemplate()), "utf8");
      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: templatePath }, async () => {
        const holdStore = new MemoryReviewJobStore();
        const holdKey = await seedHold(holdStore);
        const enqueued: IssueJob[] = [];
        const summary = await recoverFollowUpCiHolds({
          holdStore,
          workerQueue: {
            enqueue: (job: IssueJob) => {
              enqueued.push(job);
              return holdStore.enqueueIssue(job);
            },
          },
          api: liveApi() as never,
          logger: () => undefined,
          home: "/tmp/jumi-hold-recover-legacy-template",
          botUsername: "jumi[bot]",
          forgeKind: "github",
          harnessMode: "pi",
          defaultBranch: "main",
          nowMs: NOW,
        });
        expect(summary).toEqual({ checked: 1, released: 1, rearmed: 0, dropped: 0 });
        expect(enqueued.length).toBe(1);
        expect(await findFollowUpCiHold(holdStore, holdKey)).toBeUndefined();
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

  test("single-process router mode survives as the hold fallback without a worker template", async () => {
    const baseConfig = {
      webhookSecret: "webhook-secret",
      maxWebhookBytes: 1_048_576,
      allowedOrgs: ["o"],
      allowedRepos: [] as string[],
      botUsername: "jumi[bot]",
    };
    // The mailbox policy carries the router mode so the hold fallback keeps
    // single-process behavior when no worker template is configured.
    expect(githubWebhookPolicy({ ...baseConfig, harnessMode: "pi" }).harnessMode).toBe("pi");
    expect(githubWebhookPolicy({ ...baseConfig, harnessMode: "legacy" }).harnessMode).toBe("legacy");
    expect(githubWebhookPolicy(baseConfig).harnessMode).toBeUndefined();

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
    await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: undefined }, async () => {
      const held = await enqueueWorkflowFollowUpsWithHold({
        holdStore: {},
        workerQueue: queue,
        api: api as never,
        jobs: [partialJob()],
        payloadHeadSha: HEAD,
        payloadHeadBranch: "feature",
        policy: githubWebhookPolicy({ ...baseConfig, harnessMode: "pi" }),
        logger: () => undefined,
        home: "/tmp",
        forgeKind: "github",
        defaultBranch: "main",
        delivery: "d-single-pi",
        followupDelivery: "f-single-pi",
        receivedAt: new Date(NOW).toISOString(),
        nowMs: NOW,
        decideHold: decideHold as never,
      });
      expect(held.status).toBe(202);
      expect(seen).toEqual(["pi"]);

      seen.length = 0;
      const admitted = await enqueueWorkflowFollowUpsWithHold({
        holdStore: {},
        workerQueue: queue,
        api: api as never,
        jobs: [partialJob()],
        payloadHeadSha: HEAD,
        payloadHeadBranch: "feature",
        policy: githubWebhookPolicy({ ...baseConfig, harnessMode: "legacy" }),
        logger: () => undefined,
        home: "/tmp",
        forgeKind: "github",
        defaultBranch: "main",
        delivery: "d-single-legacy",
        followupDelivery: "f-single-legacy",
        receivedAt: new Date(NOW).toISOString(),
        nowMs: NOW,
        decideHold: decideHold as never,
      });
      expect(admitted.status).toBe(202);
      expect(seen).toEqual(["legacy"]);
    });
  });
});
