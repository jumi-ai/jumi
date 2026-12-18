import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { shouldEnqueueWorkflowJobFollowUp } from "../src/ci_webhook.ts";
import type { ControlConfig } from "../src/control_config.ts";
import { resetDispatchMetricsForTests, runDispatchTick } from "../src/dispatch.ts";
import {
  findFollowUpCiHold,
  followUpHoldKey,
  insertFollowUpCiHoldIfMissing,
  listFollowUpCiHolds,
} from "../src/followup_ci_hold.ts";
import { enqueueWorkflowFollowUpsWithHold, recoverFollowUpCiHolds } from "../src/followup_ci_hold_router.ts";
import { FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS, FOLLOWUP_CI_HOLD_MAX_DELAY_MS } from "../src/followup_ci_hold_schedule.ts";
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

type SqlAction = "pass" | "throw" | "throw-after";

/** Real Postgres client wrapper that fails selected statements before or after they execute. */
function hookedSql(base: SqlClient, hook: (query: string) => SqlAction): SqlClient {
  const wrap = (real: SqlClient): SqlClient => ({
    async unsafe(query: string, params?: unknown[]) {
      const action = hook(query);
      if (action === "throw") throw new Error("hold storage failed");
      const result = await real.unsafe(query, params);
      if (action === "throw-after") throw new Error("hold storage failed after commit");
      return result;
    },
    async begin<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
      return real.begin((inner) => fn(wrap(inner)));
    },
  });
  return wrap(base);
}

/** Real Postgres client wrapper that can pause after one selected statement returns its rows. */
function pausingSql(base: SqlClient, pauseOn: (query: string) => boolean) {
  let paused = false;
  let releaseGate: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let markSelected: () => void = () => {};
  const selected = new Promise<void>((resolve) => {
    markSelected = resolve;
  });
  const wrap = (real: SqlClient): SqlClient => ({
    async unsafe(query: string, params?: unknown[]) {
      const result = await real.unsafe(query, params);
      if (!paused && pauseOn(query.trim())) {
        paused = true;
        markSelected();
        await gate;
      }
      return result;
    },
    async begin<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
      return real.begin((inner) => fn(wrap(inner)));
    },
  });
  return { sql: wrap(base), selected, resume: () => releaseGate() };
}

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

  function holdPartial(): Omit<IssueJob, "delivery" | "receivedAt"> {
    return {
      owner: "o",
      repo: "r",
      issueNumber: 12,
      action: "completed",
      title: "Fix the thing",
      body: "Fixes #12",
      htmlUrl: "https://github.com/o/r/pull/100",
      issueUpdatedAt: new Date(NOW).toISOString(),
      defaultBranch: "main",
      cloneUrl: "https://github.com/o/r.git",
      mode: "follow-up",
      prNumber: 100,
      headSha: HEAD,
      trigger: { event: "workflow_job", sender: "workflow_job" },
    };
  }

  function greenHoldApi() {
    return {
      ...holdApi(),
      listCheckRuns: async () => [{ id: 1, context: "required", state: "success", conclusion: "success" }],
    };
  }

  function followUpRecoveryOpts(
    holdStore: object,
    api: unknown,
    workerQueue: { enqueue: (job: IssueJob) => unknown },
    nowMs: number
  ) {
    return {
      holdStore,
      workerQueue: workerQueue as never,
      api: api as never,
      logger: () => undefined,
      home: "/data",
      botUsername: "jumi[bot]",
      forgeKind: "github",
      harnessMode: "pi",
      defaultBranch: "main",
      nowMs,
    };
  }

  function followUpWebhookOpts(
    holdStore: object,
    api: unknown,
    workerQueue: { enqueue: (job: IssueJob) => unknown },
    followupDelivery: string
  ) {
    return {
      holdStore,
      workerQueue: workerQueue as never,
      api: api as never,
      jobs: [holdPartial()],
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
      logger: () => undefined,
      home: "/data",
      forgeKind: "github",
      defaultBranch: "main",
      delivery: `delivery-${followupDelivery}`,
      followupDelivery,
      receivedAt: new Date(NOW).toISOString(),
      nowMs: NOW,
      decideHold: async () => ({ hold: false as const, reason: "settled CI" }),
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
      sleep: async () => {},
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

  test("uncertain delivery or delete write stays one release after restart", async () => {
    const key = followUpHoldKey("o", "r", 100, HEAD);
    const api = greenHoldApi();

    let failDelivery = true;
    const firstHoldStore = {
      sql: hookedSql(sql, (query) =>
        failDelivery && /UPDATE followup_ci_holds SET delivery/.test(query) ? "throw" : "pass"
      ),
    };
    await insertFollowUpCiHoldIfMissing(firstHoldStore, {
      jobKey: key,
      owner: "o",
      repo: "r",
      prNumber: 100,
      issueNumber: 12,
      headSha: HEAD,
      delivery: "followup-old",
      generation: 0,
      firstSeenMs: NOW,
      waitUntilMs: NOW + FOLLOWUP_CI_HOLD_MAX_DELAY_MS,
    });
    const jobs: IssueJob[] = [];
    const queue = {
      enqueue: (job: IssueJob) => {
        jobs.push(job);
        return store.enqueueIssue(job);
      },
    };
    const firstResponse = await enqueueWorkflowFollowUpsWithHold(
      followUpWebhookOpts(firstHoldStore, api, queue, "followup-new") as never
    );
    expect(firstResponse.status).toBe(202);
    expect(await firstResponse.json()).toMatchObject({ queued: false, waiting: true, key });
    expect(jobs).toHaveLength(0);
    const held = await findFollowUpCiHold(firstHoldStore, key);
    expect(held?.delivery).toBe("followup-old");
    expect(held?.waitUntilMs).toBe(NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS);

    failDelivery = false;
    const retried = await enqueueWorkflowFollowUpsWithHold(
      followUpWebhookOpts(firstHoldStore, api, queue, "followup-new") as never
    );
    expect(await retried.json()).toMatchObject({ queued: true });
    expect(jobs).toHaveLength(1);
    expect(await findFollowUpCiHold(firstHoldStore, key)).toBeUndefined();
    expect(await store.listInflight(10)).toHaveLength(1);

    await sql.unsafe(`TRUNCATE review_jobs, follow_up_wake_causes, followup_ci_holds RESTART IDENTITY`);

    let failDelete = true;
    const secondHoldStore = {
      sql: hookedSql(sql, (query) =>
        failDelete && /^DELETE FROM followup_ci_holds/i.test(query.trim()) ? "throw" : "pass"
      ),
    };
    await insertFollowUpCiHoldIfMissing(secondHoldStore, {
      jobKey: key,
      owner: "o",
      repo: "r",
      prNumber: 100,
      issueNumber: 12,
      headSha: HEAD,
      delivery: "followup-old",
      generation: 0,
      firstSeenMs: NOW,
      waitUntilMs: NOW + FOLLOWUP_CI_HOLD_MAX_DELAY_MS,
    });
    const jobs2: IssueJob[] = [];
    const queue2 = {
      enqueue: (job: IssueJob) => {
        jobs2.push(job);
        return store.enqueueIssue(job);
      },
    };
    const released = await enqueueWorkflowFollowUpsWithHold(
      followUpWebhookOpts(secondHoldStore, api, queue2, "followup-new") as never
    );
    expect(released.status).toBe(202);
    expect(await released.json()).toMatchObject({ queued: true });
    expect(jobs2).toHaveLength(1);
    const leftover = await findFollowUpCiHold(secondHoldStore, key);
    expect(leftover?.delivery).toBe("followup-new");
    failDelete = false;
    const recovered = await recoverFollowUpCiHolds(
      followUpRecoveryOpts(secondHoldStore, api, queue2, leftover!.waitUntilMs)
    );
    expect(recovered).toEqual({ checked: 1, released: 0, rearmed: 0, dropped: 0 });
    expect(jobs2).toHaveLength(1);
    expect(await store.listInflight(10)).toHaveLength(1);
    expect(await findFollowUpCiHold(secondHoldStore, key)).toBeUndefined();
  }, 30000);

  test("failed release writes persist backoff instead of retrying every tick", async () => {
    let failQueue = true;
    const holdStore = { sql };
    const key = followUpHoldKey("o", "r", 100, HEAD);
    await insertFollowUpCiHoldIfMissing(holdStore, {
      jobKey: key,
      owner: "o",
      repo: "r",
      prNumber: 100,
      issueNumber: 12,
      headSha: HEAD,
      delivery: "followup-1",
      generation: 0,
      firstSeenMs: NOW,
      waitUntilMs: NOW,
    });
    const base = greenHoldApi();
    let prReads = 0;
    const api = {
      ...base,
      getPR: async (_owner: string, _repo: string, _prNumber: number) => {
        prReads++;
        return base.getPR();
      },
    };
    const queue = {
      enqueue: async (job: IssueJob) => {
        if (failQueue) throw new Error("ledger blip");
        return store.enqueueIssue(job);
      },
    };
    const first = await recoverFollowUpCiHolds(followUpRecoveryOpts(holdStore, api, queue, NOW));
    expect(first).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(prReads).toBe(1);
    expect((await findFollowUpCiHold(holdStore, key))?.waitUntilMs).toBe(NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS);

    const duplicate = await recoverFollowUpCiHolds(followUpRecoveryOpts(holdStore, api, queue, NOW));
    expect(duplicate).toEqual({ checked: 0, released: 0, rearmed: 0, dropped: 0 });
    expect(prReads).toBe(1);

    const backedOff = await recoverFollowUpCiHolds(followUpRecoveryOpts(holdStore, api, queue, NOW + 60_000));
    expect(backedOff).toEqual({ checked: 0, released: 0, rearmed: 0, dropped: 0 });
    expect(prReads).toBe(1);

    failQueue = false;
    const retried = await recoverFollowUpCiHolds(
      followUpRecoveryOpts(holdStore, api, queue, NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS)
    );
    expect(retried).toEqual({ checked: 1, released: 1, rearmed: 0, dropped: 0 });
    expect(prReads).toBe(2);
    expect(await findFollowUpCiHold(holdStore, key)).toBeUndefined();
  }, 30000);

  test("ambiguous committed hold claim retains the hold for its next due check", async () => {
    const key = followUpHoldKey("o", "r", 100, HEAD);
    let failClaim = true;
    const holdStore = {
      sql: hookedSql(sql, (query) => {
        if (!failClaim) return "pass";
        const q = query.trim();
        if (/^INSERT INTO followup_ci_holds/i.test(q)) return "throw-after";
        if (/FROM followup_ci_holds WHERE job_key = \$1/i.test(q)) return "throw";
        return "pass";
      }),
    };
    const jobs: IssueJob[] = [];
    const queue = {
      enqueue: (job: IssueJob) => {
        jobs.push(job);
        return store.enqueueIssue(job);
      },
    };
    const response = await enqueueWorkflowFollowUpsWithHold({
      holdStore,
      workerQueue: queue,
      api: holdApi() as never,
      jobs: [
        {
          ...holdPartial(),
          trigger: { event: "workflow_job", sender: "workflow_job", workflowJobId: 4242 },
        },
      ],
      payloadHeadSha: HEAD,
      payloadHeadBranch: "feature",
      policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
      logger: () => undefined,
      home: "/data",
      forgeKind: "github",
      defaultBranch: "main",
      delivery: "delivery-ambiguous",
      followupDelivery: "followup-ambiguous",
      receivedAt: new Date(NOW).toISOString(),
      nowMs: NOW,
      decideHold: async () => ({
        hold: true as const,
        holdKey: key,
        waitUntilMs: NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS,
        waitMarker: "followup-ci-wait-pending:1",
        firstSeenMs: NOW,
      }),
    } as never);
    expect(response.status).toBe(503);
    expect(jobs).toHaveLength(0);

    failClaim = false;
    expect((await findFollowUpCiHold(holdStore, key))?.delivery).toBe("followup-ambiguous");
    const recovered = await recoverFollowUpCiHolds(
      followUpRecoveryOpts(holdStore, greenHoldApi(), queue, NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS)
    );
    expect(recovered).toEqual({ checked: 1, released: 1, rearmed: 0, dropped: 0 });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.trigger?.workflowJobId).toBeUndefined();
    expect(await store.listInflight(10)).toHaveLength(1);
    expect((await store.listInflight(10))[0]?.jobKey).toBe(key);
    expect(await findFollowUpCiHold(holdStore, key)).toBeUndefined();
  }, 30000);

  test("persisted next-due backoff selects newer due holds before the limit", async () => {
    const holdStore = { sql };
    for (let i = 0; i < 20; i++) {
      await insertFollowUpCiHoldIfMissing(holdStore, {
        jobKey: followUpHoldKey("o", "r", 100 + i, HEAD),
        owner: "o",
        repo: "r",
        prNumber: 100 + i,
        issueNumber: 12,
        headSha: HEAD,
        delivery: `followup-${i}`,
        generation: 0,
        firstSeenMs: NOW,
        waitUntilMs: NOW,
      });
    }
    await insertFollowUpCiHoldIfMissing(holdStore, {
      jobKey: followUpHoldKey("o", "r", 120, HEAD),
      owner: "o",
      repo: "r",
      prNumber: 120,
      issueNumber: 12,
      headSha: HEAD,
      delivery: "followup-20",
      generation: 0,
      firstSeenMs: NOW + 1,
      waitUntilMs: NOW + 1,
    });
    const base = holdApi();
    let prReads = 0;
    const api = {
      ...base,
      getPR: async () => {
        prReads++;
        return base.getPR();
      },
    };
    const queue = { enqueue: async () => ({ key: "k", queued: true }) };
    const first = await recoverFollowUpCiHolds(followUpRecoveryOpts(holdStore, api, queue, NOW));
    expect(first).toEqual({ checked: 20, released: 0, rearmed: 20, dropped: 0 });
    expect(prReads).toBe(20);
    expect((await findFollowUpCiHold(holdStore, followUpHoldKey("o", "r", 100, HEAD)))?.waitUntilMs).toBe(
      NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS
    );

    const second = await recoverFollowUpCiHolds(followUpRecoveryOpts(holdStore, api, queue, NOW + 60_000));
    expect(second).toEqual({ checked: 1, released: 0, rearmed: 1, dropped: 0 });
    expect(prReads).toBe(21);
  }, 30000);

  test("stale recovery over a refreshed same-SHA hold preserves G+1 and settles once", async () => {
    await withWorkspace(async (dir) => {
      const templateFile = join(dir, "job.json");
      await writeFile(templateFile, JSON.stringify(dispatchTemplate("pi")), "utf8");
      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: templateFile }, async () => {
        const home = join(dir, "home");
        const key = followUpHoldKey("o", "r", 100, HEAD);
        const first = await deliverSibling({
          payloadId: 501,
          payloadName: "build",
          delivery: "delivery-g0",
          followupDelivery: "followup-g0",
          home,
        });
        expect(await first.json()).toEqual({ queued: false, waiting: true, key });
        const holdStore = { sql } as object;
        expect(await findFollowUpCiHold(holdStore, key)).toMatchObject({
          generation: 0,
          delivery: "followup-g0",
          firstSeenMs: NOW,
        });

        const dueNow = NOW + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS;
        const pauser = pausingSql(sql, (q) => /FROM followup_ci_holds WHERE wait_until_ms <= \$1::bigint/i.test(q));
        const workerQueue = { enqueue: (job: IssueJob) => store.enqueueIssue(job) };
        const recoveryStore = { sql: pauser.sql } as object;
        const recovery = recoverFollowUpCiHolds({
          holdStore: recoveryStore,
          workerQueue,
          api: holdApi() as never,
          logger: () => undefined,
          home,
          botUsername: "jumi[bot]",
          forgeKind: "github",
          harnessMode: "pi",
          defaultBranch: "main",
          nowMs: dueNow,
        });
        await pauser.selected;

        let pickedUp = false;
        const pickupApi = {
          ...holdApi(),
          getIssue: async () => ({ state: "open", labels: pickedUp ? [{ name: "jumi" }] : [] }),
        };
        await store.clearIssueSkipLatch("o", "r", 12);
        pickedUp = true;

        const refreshedAt = dueNow + 1000;
        const refreshedWait = refreshedAt + FOLLOWUP_CI_HOLD_INITIAL_DELAY_MS;
        const refreshedDelivery = "followup-g1";
        const refreshed = await enqueueWorkflowFollowUpsWithHold({
          holdStore,
          workerQueue,
          api: pickupApi as never,
          jobs: [holdPartial()],
          payloadHeadSha: HEAD,
          payloadHeadBranch: "feature",
          policy: { botUsername: "jumi[bot]", harnessMode: "pi", forgeKind: "github" },
          logger: () => undefined,
          home,
          forgeKind: "github",
          defaultBranch: "main",
          delivery: "delivery-g1",
          followupDelivery: refreshedDelivery,
          receivedAt: new Date(refreshedAt).toISOString(),
          nowMs: refreshedAt,
          sleep: async () => {},
        });
        expect(refreshed.status).toBe(202);
        expect(await refreshed.json()).toEqual({ queued: false, waiting: true, key });
        expect(await findFollowUpCiHold(holdStore, key)).toMatchObject({
          generation: 1,
          delivery: refreshedDelivery,
          firstSeenMs: refreshedAt,
          waitUntilMs: refreshedWait,
        });

        pauser.resume();
        expect(await recovery).toEqual({ checked: 1, released: 0, rearmed: 0, dropped: 0 });
        expect(await findFollowUpCiHold(holdStore, key)).toMatchObject({
          generation: 1,
          delivery: refreshedDelivery,
          firstSeenMs: refreshedAt,
          waitUntilMs: refreshedWait,
        });
        expect(await store.listInflight(10)).toHaveLength(0);
        const causesBefore = (await sql.unsafe(
          `SELECT COUNT(*)::int AS n FROM follow_up_wake_causes WHERE job_key = $1`,
          [key]
        )) as Array<{ n: number }>;
        expect(causesBefore[0]?.n).toBe(0);

        const settleSql = pausingSql(sql, () => false).sql;
        const settled = await recoverFollowUpCiHolds({
          holdStore: { sql: settleSql },
          workerQueue,
          api: greenHoldApi() as never,
          logger: () => undefined,
          home,
          botUsername: "jumi[bot]",
          forgeKind: "github",
          harnessMode: "pi",
          defaultBranch: "main",
          nowMs: refreshedWait,
        });
        expect(settled).toEqual({ checked: 1, released: 1, rearmed: 0, dropped: 0 });
        expect(await findFollowUpCiHold(holdStore, key)).toBeUndefined();
        expect(await store.listInflight(10)).toHaveLength(1);
        expect((await store.listInflight(10))[0]?.jobKey).toBe(key);
        const jobs = (await sql.unsafe(`SELECT COUNT(*)::int AS n FROM review_jobs WHERE job_key = $1`, [
          key,
        ])) as Array<{
          n: number;
        }>;
        expect(jobs[0]?.n).toBe(1);
      });
    });
  }, 30000);
});
