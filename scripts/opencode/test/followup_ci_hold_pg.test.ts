import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { shouldEnqueueWorkflowJobFollowUp } from "../src/ci_webhook.ts";
import type { ControlConfig } from "../src/control_config.ts";
import { resetDispatchMetricsForTests, runDispatchTick } from "../src/dispatch.ts";
import { followUpHoldKey, listFollowUpCiHolds } from "../src/followup_ci_hold.ts";
import { enqueueWorkflowFollowUpsWithHold, recoverFollowUpCiHolds } from "../src/followup_ci_hold_router.ts";
import { FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS } from "../src/followup_ci_hold_schedule.ts";
import { githubWebhookPolicy } from "../src/github_webhook.ts";
import { PgReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import type { IssueJob } from "../src/types.ts";
import { WORKER_JOB_TEMPLATE_FILE_ENV } from "../src/worker_harness.ts";
import { makeBranch, makePR, makeRepo, makeUser, makeWorkflowJobPayload } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { createFakeK8s } from "./harness/k8s.ts";
import { withWorkspace } from "./harness/temp.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const HEAD = "b".repeat(40);
const NOW = 1_700_000_000_000;

/**
 * Split-deployment offline acceptance for the ordinary GitHub follow-up CI
 * hold (#1317): the router runs legacy while worker Jobs run Pi. Two
 * distinct exact-head sibling completions arrive while another required
 * check stays pending. Recovery and dispatch run with a free worker slot
 * between the deliveries and dispatch runs again afterward: one durable
 * `followup_ci_holds` row, zero runnable follow-ups, zero worker Job
 * creates at the fake Kubernetes endpoint. Legacy and unknown worker
 * selections keep ordinary admission instead.
 */
describePg("follow-up CI hold against real postgres with a fake Kubernetes API", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    await store.migrate();
  });

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    resetDispatchMetricsForTests();
    await sql.unsafe(
      `TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, jumi_run_usage RESTART IDENTITY`
    );
    await sql.unsafe(`TRUNCATE role_gates`);
    try {
      await sql.unsafe(`TRUNCATE followup_ci_holds RESTART IDENTITY`);
    } catch {
      // Created on the first hold write; nothing to clear before that.
    }
    await store.migrate();
  });

  function testConfig(templateFile: string, maxJobs = 5): ControlConfig {
    return {
      host: "127.0.0.1",
      port: 3000,
      home: "/data",
      role: "control",
      secretName: "codex-token",
      secretNamespace: "default",
      k8sApiUrl: "https://k8s.test",
      k8sTokenFile: "/nonexistent-token-file",
      k8sCaFile: "/nonexistent-ca.crt",
      pollMs: 60_000,
      databaseUrl: pgDatabaseUrl,
      jobNamespace: "test-ns",
      jobStartupTimeoutMs: 10 * 60 * 1000,
      dispatchPollMs: 10_000,
      dispatchEngine: { enabled: false },
      dispatchWorker: { enabled: true, maxJobs, templateFile },
    };
  }

  function dispatchTemplate(harness: "pi" | "legacy"): Record<string, unknown> {
    return {
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: { name: "placeholder", labels: { "jumi-role": "worker" } },
      spec: {
        backoffLimit: 0,
        template: {
          metadata: { labels: { "jumi-role": "worker" } },
          spec: {
            restartPolicy: "Never",
            serviceAccountName: "jumi-job",
            containers: [
              {
                name: "job",
                image: "example-image:1",
                env: [{ name: "JUMI_HARNESS_MODE", value: harness }],
              },
            ],
          },
        },
      },
    };
  }

  function pullRequest() {
    // GitHub origin: the production mailbox policy pins `giteaUrl` to
    // github.com, so the admission origin check needs github.com remotes.
    const repo = makeRepo({
      name: "r",
      owner: makeUser({ login: "o" }),
      html_url: "https://github.com/o/r",
      clone_url: "https://github.com/o/r.git",
    });
    return makePR({
      number: 100,
      title: "Fix the thing",
      body: "Fixes #12",
      user: makeUser({ login: "jumi[bot]" }),
      state: "open",
      merged: false,
      head: makeBranch({ label: "o:jumi/issue-12-fix", ref: "jumi/issue-12-fix", sha: HEAD, repo }),
      base: makeBranch({ label: "o:main", ref: "main", sha: "c".repeat(40), repo }),
    });
  }

  function siblingPayload(id: number, name: string) {
    return makeWorkflowJobPayload({
      repository: makeRepo({
        name: "r",
        owner: makeUser({ login: "o" }),
        html_url: "https://github.com/o/r",
        clone_url: "https://github.com/o/r.git",
      }),
      workflow_job: {
        id,
        name,
        status: "completed",
        conclusion: "success",
        head_sha: HEAD,
        head_branch: "feature",
        html_url: `https://github.com/o/r/actions/runs/1/jobs/${id}`,
        run_id: 1,
      },
    });
  }

  /** Non-Pi router policy through the production mailbox wiring. */
  function routerPolicy() {
    return githubWebhookPolicy({
      webhookSecret: "webhook-secret",
      maxWebhookBytes: 1_048_576,
      allowedOrgs: ["o"],
      allowedRepos: [],
      botUsername: "jumi[bot]",
      harnessMode: "legacy",
    });
  }

  function admissionApi(pr: ReturnType<typeof pullRequest>) {
    return {
      listOpenPulls: async () => [pr],
      getIssue: async () => ({ state: "open", labels: [{ name: "jumi" }] }),
    };
  }

  /** Live CI/feedback evidence: one required check pending, no feedback. */
  function holdApi() {
    return {
      getPR: async () => ({
        number: 100,
        state: "open",
        merged: false,
        draft: false,
        title: "Fix the thing",
        body: "Fixes #12",
        user: { login: "jumi[bot]" },
        labels: [],
        head: { sha: HEAD, ref: "feature", repo: { full_name: "o/r" } },
        base: { ref: "main", sha: "c".repeat(40) },
      }),
      getIssue: async () => ({ state: "open", labels: [{ name: "jumi" }] }),
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async () => ({ found: false }),
      listIssueComments: async () => [],
      listPullReviews: async () => [],
      listPullReviewComments: async () => [],
      getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
      listCommitStatuses: async () => [],
      listCheckRuns: async () => [{ id: 1, context: "required", state: "pending" }],
      listActionJobs: async () => [],
      getBranch: async () => ({ protected: false }),
      listPullCommits: async () => [],
      getPRFiles: async () => [],
    };
  }

  async function deliverSibling(opts: {
    payloadId: number;
    payloadName: string;
    delivery: string;
    followupDelivery: string;
    home: string;
  }) {
    const policy = routerPolicy();
    const pr = pullRequest();
    const decision = await shouldEnqueueWorkflowJobFollowUp(
      siblingPayload(opts.payloadId, opts.payloadName),
      policy,
      admissionApi(pr) as never
    );
    expect(decision.type).toBe("enqueue");
    if (decision.type !== "enqueue") throw new Error("sibling admission skipped");
    expect(decision.jobs).toHaveLength(1);
    const response = await enqueueWorkflowFollowUpsWithHold({
      holdStore: { sql } as object,
      workerQueue: { enqueue: (job: IssueJob) => store.enqueueIssue(job) },
      api: holdApi() as never,
      jobs: decision.jobs,
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      policy,
      logger: () => undefined,
      home: opts.home,
      forgeKind: "github",
      defaultBranch: "main",
      delivery: opts.delivery,
      followupDelivery: opts.followupDelivery,
      receivedAt: new Date(NOW).toISOString(),
      nowMs: NOW,
    });
    expect(response.status).toBe(202);
    return response;
  }

  test("pi worker template holds both siblings with no ledger rows and no job creates", async () => {
    await withWorkspace(async (dir) => {
      const templateFile = join(dir, "job.json");
      await writeFile(templateFile, JSON.stringify(dispatchTemplate("pi")), "utf8");
      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: templateFile }, async () => {
        const home = join(dir, "home");
        const workerQueue = { enqueue: (job: IssueJob) => store.enqueueIssue(job) };
        const logger = () => undefined;

        const first = await deliverSibling({
          payloadId: 101,
          payloadName: "build",
          delivery: "delivery-sib-1",
          followupDelivery: "followup-sib-1",
          home,
        });
        expect(await first.json()).toEqual({
          queued: false,
          waiting: true,
          key: followUpHoldKey("o", "r", 100, HEAD),
        });

        const storeView = { sql } as object;
        const early = await recoverFollowUpCiHolds({
          holdStore: storeView,
          workerQueue,
          api: holdApi() as never,
          logger,
          home,
          botUsername: "jumi[bot]",
          forgeKind: "github",
          harnessMode: "legacy",
          defaultBranch: "main",
          nowMs: NOW,
        });
        expect(early).toEqual({ checked: 0, released: 0, rearmed: 0, dropped: 0 });
        const recovered = await recoverFollowUpCiHolds({
          holdStore: storeView,
          workerQueue,
          api: holdApi() as never,
          logger,
          home,
          botUsername: "jumi[bot]",
          forgeKind: "github",
          harnessMode: "legacy",
          defaultBranch: "main",
          nowMs: NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS,
        });
        expect(recovered).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
        const fake = createFakeK8s();
        const dispatchOpts = { fetchImpl: fake.fetchImpl, k8sToken: "t", logger: () => {} };
        const ticked = await runDispatchTick(store, testConfig(templateFile), dispatchOpts);
        expect(ticked.reduce((total, result) => total + result.created, 0)).toBe(0);
        expect(fake.jobs.size).toBe(0);

        const second = await deliverSibling({
          payloadId: 102,
          payloadName: "lint",
          delivery: "delivery-sib-2",
          followupDelivery: "followup-sib-2",
          home,
        });
        expect(await second.json()).toEqual({
          queued: false,
          waiting: true,
          key: followUpHoldKey("o", "r", 100, HEAD),
        });
        const reticked = await runDispatchTick(store, testConfig(templateFile), dispatchOpts);
        expect(reticked.reduce((total, result) => total + result.created, 0)).toBe(0);
        expect(fake.jobs.size).toBe(0);

        const holds = await listFollowUpCiHolds({ sql } as object);
        expect(holds).toHaveLength(1);
        expect(holds[0]).toMatchObject({ owner: "o", repo: "r", prNumber: 100, headSha: HEAD });
        const runnable = await store.lease("hold-probe", 60_000, new Date(), WORKER_JOB_KINDS);
        expect(runnable).toBeUndefined();
      });
    });
  }, 30000);

  test("legacy worker template keeps ordinary admission and dispatches", async () => {
    await withWorkspace(async (dir) => {
      const templateFile = join(dir, "job.json");
      await writeFile(templateFile, JSON.stringify(dispatchTemplate("legacy")), "utf8");
      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: templateFile }, async () => {
        const home = join(dir, "home");

        const first = await deliverSibling({
          payloadId: 101,
          payloadName: "build",
          delivery: "delivery-legacy-1",
          followupDelivery: "followup-legacy-1",
          home,
        });
        expect(await first.json()).toMatchObject({ queued: true });
        const second = await deliverSibling({
          payloadId: 102,
          payloadName: "lint",
          delivery: "delivery-legacy-2",
          followupDelivery: "followup-legacy-2",
          home,
        });
        expect(await second.json()).toMatchObject({ queued: true });

        expect(await listFollowUpCiHolds({ sql } as object)).toHaveLength(0);
        const fake = createFakeK8s();
        const ticked = await runDispatchTick(store, testConfig(templateFile), {
          fetchImpl: fake.fetchImpl,
          k8sToken: "t",
          logger: () => {},
        });
        expect(ticked.reduce((total, result) => total + result.created, 0)).toBeGreaterThanOrEqual(1);
        expect(fake.jobs.size).toBeGreaterThanOrEqual(1);
      });
    });
  }, 30000);

  test("unknown worker selection keeps ordinary admission", async () => {
    await withWorkspace(async (dir) => {
      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: join(dir, "missing-template.json") }, async () => {
        const home = join(dir, "home");

        const first = await deliverSibling({
          payloadId: 101,
          payloadName: "build",
          delivery: "delivery-unknown-1",
          followupDelivery: "followup-unknown-1",
          home,
        });
        expect(await first.json()).toMatchObject({ queued: true });
        const second = await deliverSibling({
          payloadId: 102,
          payloadName: "lint",
          delivery: "delivery-unknown-2",
          followupDelivery: "followup-unknown-2",
          home,
        });
        expect(await second.json()).toMatchObject({ queued: true });

        expect(await listFollowUpCiHolds({ sql } as object)).toHaveLength(0);
        const runnable = await store.lease("unknown-probe", 60_000, new Date(), WORKER_JOB_KINDS);
        expect(runnable).not.toBeUndefined();
      });
    });
  }, 30000);
});
