import { describe, expect, test } from "bun:test";
import type { ServiceConfig } from "../src/config.ts";
import {
  attachGithubRateLimitInfo,
  githubRateLimitInfoFromParts,
  normalizeGithubRateLimitHeaders,
} from "../src/github_rate_limit.ts";
import { githubWebhookPolicy, handleGithubWebhookEvent } from "../src/github_webhook.ts";
import { PUSH_CONFIRM_DELAY_MS } from "../src/push_confirm.ts";
import { drainPushConfirm } from "../src/push_confirm_drain.ts";
import { MemoryReviewJobStore, QueueUnavailableError } from "../src/review_jobs.ts";
import { createFetchHandler } from "../src/server.ts";
import { handleWorkerWebhookEvent } from "../src/worker_webhook.ts";
import {
  encodeJson,
  makeBranch,
  makeConfig,
  makePayload,
  makePR,
  makeRepo,
  makeUser,
  makeWorkflowJobPayload,
  responseJson,
} from "./fixtures.ts";
import { reviewerRequest } from "./harness/webhook.ts";

const BASE = 1_700_000_000_000;
const DUE = BASE + PUSH_CONFIRM_DELAY_MS;
const HEAD_SHA = "headsha";
const HEAD_SHA_2 = "headsha2";
const BRANCH = "feature";
const H2_AT = BASE + 1_000;
const H2_DUE = H2_AT + PUSH_CONFIRM_DELAY_MS;

function synchronizePayload(branch: string, repository = makeRepo(), sha: string = HEAD_SHA) {
  return makePayload({
    action: "synchronize",
    repository,
    pull_request: makePR({
      number: 7,
      head: makeBranch({ ref: branch, sha, repo: repository }),
      updated_at: "2026-05-23T00:00:01Z",
    }),
  });
}

function githubRateLimitError(resetAtMs: number, nowMs: number): Error {
  return attachGithubRateLimitInfo(
    new Error("GitHub API GET → 403 : API rate limit exceeded"),
    githubRateLimitInfoFromParts({
      status: 403,
      headers: normalizeGithubRateLimitHeaders(
        new Headers({
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(resetAtMs / 1000)),
        })
      ),
      body: "API rate limit exceeded",
      nowMs,
    })
  );
}

function greenDrainApi(branch: string, sha: string = HEAD_SHA) {
  let prReads = 0;
  const api = {
    getPR: async () => {
      prReads += 1;
      return makePR({
        number: 7,
        title: "Add feature",
        head: makeBranch({ ref: branch, sha, repo: makeRepo() }),
      });
    },
    listCommitStatuses: async () => [{ context: "build", state: "success" }],
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
    getActionJobLogs: async () => "",
    getRepoFile: async () => ({ found: false }),
    getRepo: async () => ({
      name: "demo",
      full_name: "kirmanak/demo",
      html_url: "https://gitea.kirmanak.stream/kirmanak/demo",
      clone_url: "https://gitea.kirmanak.stream/kirmanak/demo.git",
      default_branch: "main",
      owner: { login: "kirmanak" },
    }),
  };
  return { api, prReads: () => prReads };
}

function drainConfig(overrides: Partial<ServiceConfig> = {}): ServiceConfig {
  return makeConfig({ leaseMs: 60_000, allowedOrgs: ["kirmanak"], ...overrides });
}

/** Non-consuming peek: a 1ms lease on the claimed row proves it is pending. */
async function expectObligationPending(
  store: MemoryReviewJobStore,
  expectedSha: string,
  atMs: number = DUE
): Promise<void> {
  const claimed = await store.pushConfirm.claimDue("peek", 1, 1, atMs);
  expect(claimed).toHaveLength(1);
  expect(claimed[0]?.expectedSha).toBe(expectedSha);
}

const CI_WAKE_KINDS = ["status", "workflow_job", "status-absent-wait", "status-pending-no-admit"] as const;
type CiWakeKind = (typeof CI_WAKE_KINDS)[number];

const GITEA_WAKE_POLICY = {
  giteaUrl: "https://gitea.kirmanak.stream",
  allowedOrgs: ["kirmanak"],
  allowedRepos: [] as string[],
  botUsername: "jumi",
};

/** Commit statuses the CI gate sees for each wake kind (absent = no checks yet). */
function ciWakeStatuses(kind: CiWakeKind) {
  if (kind === "status-absent-wait") return [];
  return [{ context: "build", state: kind === "status-pending-no-admit" ? "pending" : "success" }];
}

/** Worker api whose only open pull is the human PR #7 at HEAD_SHA (review-only wake). */
function ciWakeApi(branch: string, repository: ReturnType<typeof makeRepo>) {
  return {
    listOpenPulls: async () => [
      makePR({
        number: 7,
        title: "Add feature",
        body: "please review",
        user: makeUser({ login: "alice", type: "User" }),
        head: makeBranch({ ref: branch, sha: HEAD_SHA, repo: repository }),
      }),
    ],
    getRepo: async () => repository,
    getIssue: async () => ({ state: "open", assignee: null, assignees: [], labels: [] }),
  };
}

function statusWakePayload(repository: ReturnType<typeof makeRepo>) {
  return { sha: HEAD_SHA, state: "success", context: "build", repository };
}

function workflowWakePayload(repository: ReturnType<typeof makeRepo>, branch: string) {
  return makeWorkflowJobPayload({
    repository,
    workflow_job: {
      id: 99,
      name: "build",
      status: "completed",
      conclusion: "success",
      head_sha: HEAD_SHA,
      head_branch: branch,
    },
  });
}

describe("push-confirmation receiver recovery (#1545)", () => {
  test("Gitea: enqueue failing before storage leaves the obligation pending; the drain recovers without another event", async () => {
    const store = new MemoryReviewJobStore();
    await store.pushConfirm.request("kirmanak", "demo", 7, HEAD_SHA, BRANCH, "cause-gitea", BASE);
    const realEnqueue = store.enqueue.bind(store);
    let failEnqueue = true;
    store.enqueue = async (...args: Parameters<typeof realEnqueue>) => {
      if (failEnqueue) throw new QueueUnavailableError("ledger down");
      return realEnqueue(...args);
    };
    const handler = createFetchHandler(makeConfig(), { queue: store as never, logger: () => undefined });
    const failed = await handler(await reviewerRequest(synchronizePayload(BRANCH)));
    expect(failed.status).toBe(503);
    expect(await store.listRowsForNumber("kirmanak", "demo", 7, 10)).toEqual([]);
    await expectObligationPending(store, HEAD_SHA);

    failEnqueue = false;
    const { api } = greenDrainApi(BRANCH);
    const drained = await drainPushConfirm(store, api as never, drainConfig(), () => undefined, 50, {
      nowMs: DUE + 60_000,
    });
    expect(drained.completed).toBe(1);
    const rows = await store.listRowsForNumber("kirmanak", "demo", 7, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.headSha).toBe(HEAD_SHA);
    expect(rows[0]?.error).toBeNull();

    // A late replay of the same synchronize adds no duplicate row.
    const replay = await handler(await reviewerRequest(synchronizePayload(BRANCH), { delivery: "delivery-replay" }));
    expect(replay.status).toBe(202);
    expect(await responseJson(replay)).toMatchObject({ queued: false });
    expect(await store.listRowsForNumber("kirmanak", "demo", 7, 10)).toHaveLength(1);
  });

  test("Gitea: a webhook that saves a CI wait first settles the obligation and leaves the wait intact", async () => {
    const store = new MemoryReviewJobStore();
    await store.pushConfirm.request("kirmanak", "demo", 7, HEAD_SHA, BRANCH, "cause-ci-wait", BASE);
    const ciApi = {
      listCommitStatuses: async () => [{ context: "build", state: "pending" }],
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
      getActionJobLogs: async () => "",
      getRepo: async () => ({ default_branch: "main" }),
    };
    const handler = createFetchHandler(makeConfig(), {
      queue: store as never,
      ciApi: ciApi as never,
      logger: () => undefined,
    });
    const response = await handler(await reviewerRequest(synchronizePayload(BRANCH)));
    expect(response.status).toBe(202);
    const rows = await store.listRowsForNumber("kirmanak", "demo", 7, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.error).toContain("ci-wait-pending");
    // Settled on the durable parked row: the drain must not probe again.
    expect(await store.pushConfirm.confirm("kirmanak", "demo", 7, HEAD_SHA)).toBe("unknown");
    const { api, prReads } = greenDrainApi(BRANCH);
    const drained = await drainPushConfirm(store, api as never, drainConfig(), () => undefined, 50, {
      nowMs: DUE,
    });
    expect(drained.claimed).toBe(0);
    expect(prReads()).toBe(0);
    const after = await store.listRowsForNumber("kirmanak", "demo", 7, 10);
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(rows[0]?.id);
    expect(after[0]?.error).toBe(rows[0]?.error);

    // An overlapping redelivery dedupes and preserves the parked wait.
    const replay = await handler(
      await reviewerRequest(synchronizePayload(BRANCH), { delivery: "delivery-ci-wait-replay" })
    );
    expect(replay.status).toBe(202);
    const replayed = await store.listRowsForNumber("kirmanak", "demo", 7, 10);
    expect(replayed).toHaveLength(1);
    expect(replayed[0]?.error).toBe(rows[0]?.error);
  });

  test("GitHub: protection rate limit leaves the obligation pending; the drain admits one review and replays add none", async () => {
    const store = new MemoryReviewJobStore();
    const branch = "jumi/issue-12-fix";
    const reset = DUE + 20 * 60_000;
    await store.pushConfirm.request("kirmanak", "demo", 7, HEAD_SHA, branch, "cause-github", BASE);
    const githubRepo = makeRepo({
      html_url: "https://github.com/kirmanak/demo",
      clone_url: "https://github.com/kirmanak/demo.git",
    });
    const policy = githubWebhookPolicy({
      webhookSecret: "webhook-secret",
      maxWebhookBytes: 1_048_576,
      allowedOrgs: ["kirmanak"],
      allowedRepos: [],
      botUsername: "kirmanak-jumi[bot]",
    });
    let limited = true;
    const ciApi = {
      getBranch: async () => {
        if (limited) throw githubRateLimitError(reset, DUE);
        return { enableStatusCheck: false, requiredContexts: [] };
      },
      listCommitStatuses: async () => [{ context: "build", state: "success" }],
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
      getActionJobLogs: async () => "",
    };
    const deps = { review: store, ciApi, logger: () => undefined };
    const raw = encodeJson(synchronizePayload(branch, githubRepo));
    const failed = await handleGithubWebhookEvent(raw, "pull_request", "delivery-gh-limit", policy, deps as never);
    expect(failed.status).toBe(503);
    expect(await store.listRowsForNumber("kirmanak", "demo", 7, 10)).toEqual([]);
    await expectObligationPending(store, HEAD_SHA);

    limited = false;
    const { api } = greenDrainApi(branch);
    const drained = await drainPushConfirm(store, api as never, drainConfig({ forge: "github" }), () => undefined, 50, {
      nowMs: DUE + 60_000,
    });
    expect(drained.completed).toBe(1);
    const rows = await store.listRowsForNumber("kirmanak", "demo", 7, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.headSha).toBe(HEAD_SHA);
    expect(rows[0]?.error).toBeNull();

    const replay = await handleGithubWebhookEvent(raw, "pull_request", "delivery-gh-replay", policy, deps as never);
    expect(replay.status).toBe(202);
    expect(await responseJson(replay)).toMatchObject({ queued: false });
    expect(await store.listRowsForNumber("kirmanak", "demo", 7, 10)).toHaveLength(1);
  });

  test("GitHub: a successful webhook admission settles the obligation so the drain never probes", async () => {
    const store = new MemoryReviewJobStore();
    const branch = "jumi/issue-12-fix";
    await store.pushConfirm.request("kirmanak", "demo", 7, HEAD_SHA, branch, "cause-github-ok", BASE);
    const githubRepo = makeRepo({
      html_url: "https://github.com/kirmanak/demo",
      clone_url: "https://github.com/kirmanak/demo.git",
    });
    const policy = githubWebhookPolicy({
      webhookSecret: "webhook-secret",
      maxWebhookBytes: 1_048_576,
      allowedOrgs: ["kirmanak"],
      allowedRepos: [],
      botUsername: "kirmanak-jumi[bot]",
    });
    const ciApi = {
      getBranch: async () => ({ enableStatusCheck: false, requiredContexts: [] }),
      listCommitStatuses: async () => [{ context: "build", state: "success" }],
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
      getActionJobLogs: async () => "",
    };
    const raw = encodeJson(synchronizePayload(branch, githubRepo));
    const response = await handleGithubWebhookEvent(raw, "pull_request", "delivery-gh-ok", policy, {
      review: store,
      ciApi,
      logger: () => undefined,
    } as never);
    expect(response.status).toBe(202);
    expect(await store.listRowsForNumber("kirmanak", "demo", 7, 10)).toHaveLength(1);
    expect(await store.pushConfirm.confirm("kirmanak", "demo", 7, HEAD_SHA)).toBe("unknown");
    const { api, prReads } = greenDrainApi(branch);
    const drained = await drainPushConfirm(store, api as never, drainConfig({ forge: "github" }), () => undefined, 50, {
      nowMs: DUE,
    });
    expect(drained.claimed).toBe(0);
    expect(prReads()).toBe(0);
  });

  // Counterexample (#1545): H is pushed and recorded, then the same caller
  // pushes H2 before H's webhook is (re)delivered. The stale H event must
  // not enqueue an H review, settle H2's obligation, or warn — and H2 must
  // still be recoverable by the drain with no further event.
  test("Gitea: replaying H's synchronize while H2 is live enqueues no H review and H2 stays recoverable", async () => {
    const store = new MemoryReviewJobStore();
    await store.pushConfirm.request("kirmanak", "demo", 7, HEAD_SHA, BRANCH, "cause-h", BASE);
    const h2 = await store.pushConfirm.request("kirmanak", "demo", 7, HEAD_SHA_2, BRANCH, "cause-h2", H2_AT);
    expect(h2.status).toBe("bumped");
    const handler = createFetchHandler(makeConfig(), {
      queue: store as never,
      logger: () => undefined,
      getPR: async () => makePR({ number: 7, head: makeBranch({ ref: BRANCH, sha: HEAD_SHA_2, repo: makeRepo() }) }),
    });
    const replay = await handler(
      await reviewerRequest(synchronizePayload(BRANCH), { delivery: "delivery-stale-h-gitea" })
    );
    expect(replay.status).toBe(202);
    expect(await responseJson(replay)).toMatchObject({ queued: false });
    expect(await store.listRowsForNumber("kirmanak", "demo", 7, 10)).toEqual([]);
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    expect(await store.sits.get("kirmanak", "demo", 7)).toBeUndefined();
    await expectObligationPending(store, HEAD_SHA_2, H2_DUE);

    const { api } = greenDrainApi(BRANCH, HEAD_SHA_2);
    const drained = await drainPushConfirm(store, api as never, drainConfig(), () => undefined, 50, {
      nowMs: H2_DUE + 60_000,
    });
    expect(drained.completed).toBe(1);
    const rows = await store.listRowsForNumber("kirmanak", "demo", 7, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.headSha).toBe(HEAD_SHA_2);
    expect(await store.pushConfirm.confirm("kirmanak", "demo", 7, HEAD_SHA_2)).toBe("unknown");
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    expect(await store.sits.get("kirmanak", "demo", 7)).toBeUndefined();
  });

  test("GitHub: replaying H's synchronize while H2 is live enqueues no H review and H2 stays recoverable", async () => {
    const store = new MemoryReviewJobStore();
    const branch = "jumi/issue-12-fix";
    await store.pushConfirm.request("kirmanak", "demo", 7, HEAD_SHA, branch, "cause-h", BASE);
    const h2 = await store.pushConfirm.request("kirmanak", "demo", 7, HEAD_SHA_2, branch, "cause-h2", H2_AT);
    expect(h2.status).toBe("bumped");
    const githubRepo = makeRepo({
      html_url: "https://github.com/kirmanak/demo",
      clone_url: "https://github.com/kirmanak/demo.git",
    });
    const policy = githubWebhookPolicy({
      webhookSecret: "webhook-secret",
      maxWebhookBytes: 1_048_576,
      allowedOrgs: ["kirmanak"],
      allowedRepos: [],
      botUsername: "kirmanak-jumi[bot]",
    });
    const ciApi = {
      getBranch: async () => ({ enableStatusCheck: false, requiredContexts: [] }),
      listCommitStatuses: async () => [{ context: "build", state: "success" }],
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
      getActionJobLogs: async () => "",
    };
    const deps = {
      review: store,
      ciApi,
      logger: () => undefined,
      getPR: async () => ({ head: { sha: HEAD_SHA_2 } }),
    };
    const raw = encodeJson(synchronizePayload(branch, githubRepo));
    const replay = await handleGithubWebhookEvent(
      raw,
      "pull_request",
      "delivery-stale-h-github",
      policy,
      deps as never
    );
    expect(replay.status).toBe(202);
    expect(await responseJson(replay)).toMatchObject({ queued: false });
    expect(await store.listRowsForNumber("kirmanak", "demo", 7, 10)).toEqual([]);
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    expect(await store.sits.get("kirmanak", "demo", 7)).toBeUndefined();
    await expectObligationPending(store, HEAD_SHA_2, H2_DUE);

    const { api } = greenDrainApi(branch, HEAD_SHA_2);
    const drained = await drainPushConfirm(store, api as never, drainConfig({ forge: "github" }), () => undefined, 50, {
      nowMs: H2_DUE + 60_000,
    });
    expect(drained.completed).toBe(1);
    const rows = await store.listRowsForNumber("kirmanak", "demo", 7, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.headSha).toBe(HEAD_SHA_2);
    expect(await store.pushConfirm.confirm("kirmanak", "demo", 7, HEAD_SHA_2)).toBe("unknown");
    expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
    expect(await store.sits.get("kirmanak", "demo", 7)).toBeUndefined();
  });

  // CI-wake admissions (status/check_run and workflow_job) go through
  // `enqueueCiWakeWithGate`, not the pull-request gate, so they must settle
  // the push obligation too — on the same durable-row proof, including a
  // gate-parked waiting row, and never on a wake that admitted nothing.
  test("GitHub: a CI wake after a failed synchronize settles the obligation; the drain probes nothing", async () => {
    const branch = "jumi/issue-12-fix";
    const githubRepo = makeRepo({
      html_url: "https://github.com/kirmanak/demo",
      clone_url: "https://github.com/kirmanak/demo.git",
    });
    const policy = githubWebhookPolicy({
      webhookSecret: "webhook-secret",
      maxWebhookBytes: 1_048_576,
      allowedOrgs: ["kirmanak"],
      allowedRepos: [],
      botUsername: "kirmanak-jumi[bot]",
    });
    for (const wake of CI_WAKE_KINDS) {
      const store = new MemoryReviewJobStore();
      await store.pushConfirm.request("kirmanak", "demo", 7, HEAD_SHA, branch, `cause-gh-wake-${wake}`, BASE);
      let limited = true;
      const statuses = ciWakeStatuses(wake);
      const ciApi = {
        getBranch: async () => {
          if (limited) throw githubRateLimitError(DUE + 20 * 60_000, DUE);
          return { enableStatusCheck: false, requiredContexts: [] };
        },
        listCommitStatuses: async () => statuses,
        listCheckRuns: async () => [],
        listActionJobs: async () => [],
        getActionJobLogs: async () => "",
      };
      const failed = await handleGithubWebhookEvent(
        encodeJson(synchronizePayload(branch, githubRepo)),
        "pull_request",
        `delivery-gh-wake-${wake}-sync`,
        policy,
        { review: store, ciApi, logger: () => undefined } as never
      );
      expect(failed.status).toBe(503);
      expect(await store.listRowsForNumber("kirmanak", "demo", 7, 10)).toEqual([]);
      await expectObligationPending(store, HEAD_SHA);

      limited = false;
      const isWorkflow = wake === "workflow_job";
      const response = await handleGithubWebhookEvent(
        encodeJson(isWorkflow ? workflowWakePayload(githubRepo, branch) : statusWakePayload(githubRepo)),
        isWorkflow ? "workflow_job" : "status",
        `delivery-gh-wake-${wake}`,
        policy,
        {
          review: store,
          ciApi,
          logger: () => undefined,
          worker: { api: ciWakeApi(branch, githubRepo) },
        } as never
      );
      expect(response.status).toBe(202);

      if (wake === "status-pending-no-admit") {
        // The gate kept the wait without admitting a row: nothing settles.
        expect(await responseJson(response)).toEqual({ skipped: "CI still pending" });
        expect(await store.listRowsForNumber("kirmanak", "demo", 7, 10)).toEqual([]);
        await expectObligationPending(store, HEAD_SHA, DUE + 60_000);
        continue;
      }
      const rows = await store.listRowsForNumber("kirmanak", "demo", 7, 10);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.headSha).toBe(HEAD_SHA);
      expect(rows[0]?.state).toBe("queued");
      if (wake === "status-absent-wait") {
        // The gate parked its own budget-wait row: still a durable admission.
        expect(await responseJson(response)).toEqual({ skipped: "CI still pending" });
        expect(rows[0]?.error).toContain("ci-wait-absent:");
      } else {
        expect(await responseJson(response)).toEqual({ key: "kirmanak/demo#7:headsha", queued: true });
      }
      // Settled by the wake: no obligation remains for the drain to probe.
      expect(await store.pushConfirm.confirm("kirmanak", "demo", 7, HEAD_SHA)).toBe("unknown");
      const { api, prReads } = greenDrainApi(branch);
      const drained = await drainPushConfirm(
        store,
        api as never,
        drainConfig({ forge: "github" }),
        () => undefined,
        50,
        {
          nowMs: DUE,
        }
      );
      expect(drained.claimed).toBe(0);
      expect(prReads()).toBe(0);

      if (wake === "status") {
        // An external new head after the wake: its own admission stands and
        // the (already settled) H obligation spends no mismatch budget.
        const h2 = await handleGithubWebhookEvent(
          encodeJson(synchronizePayload(branch, githubRepo, HEAD_SHA_2)),
          "pull_request",
          `delivery-gh-wake-${wake}-h2`,
          policy,
          { review: store, ciApi, logger: () => undefined } as never
        );
        expect(h2.status).toBe(202);
        const h2Rows = await store.listRowsForNumber("kirmanak", "demo", 7, 10);
        expect(h2Rows.find((row) => row.headSha === HEAD_SHA_2)?.state).toBe("queued");
        const second = greenDrainApi(branch, HEAD_SHA_2);
        const drained2 = await drainPushConfirm(
          store,
          second.api as never,
          drainConfig({ forge: "github" }),
          () => undefined,
          50,
          { nowMs: H2_DUE + 60_000 }
        );
        expect(drained2.claimed).toBe(0);
        expect(second.prReads()).toBe(0);
        expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
        expect(await store.sits.get("kirmanak", "demo", 7)).toBeUndefined();
      }
    }
  });

  test("Gitea: a CI wake after a failed synchronize settles the obligation; the drain probes nothing", async () => {
    for (const wake of CI_WAKE_KINDS) {
      const store = new MemoryReviewJobStore();
      await store.pushConfirm.request("kirmanak", "demo", 7, HEAD_SHA, BRANCH, `cause-gitea-wake-${wake}`, BASE);
      const realEnqueue = store.enqueue.bind(store);
      let failEnqueue = true;
      store.enqueue = async (...args: Parameters<typeof realEnqueue>) => {
        if (failEnqueue) throw new QueueUnavailableError("ledger down");
        return realEnqueue(...args);
      };
      const handler = createFetchHandler(makeConfig(), { queue: store as never, logger: () => undefined });
      const failed = await handler(
        await reviewerRequest(synchronizePayload(BRANCH), { delivery: `delivery-gitea-wake-${wake}-sync` })
      );
      expect(failed.status).toBe(503);
      expect(await store.listRowsForNumber("kirmanak", "demo", 7, 10)).toEqual([]);
      await expectObligationPending(store, HEAD_SHA);
      failEnqueue = false;

      const repository = makeRepo();
      const statuses = ciWakeStatuses(wake);
      const isWorkflow = wake === "workflow_job";
      const response = await handleWorkerWebhookEvent(
        encodeJson(isWorkflow ? workflowWakePayload(repository, BRANCH) : statusWakePayload(repository)),
        isWorkflow ? "workflow_job" : "status",
        null,
        `delivery-gitea-wake-${wake}`,
        GITEA_WAKE_POLICY as never,
        {
          queue: { enqueue: (job: never) => store.enqueueIssue(job) },
          review: store,
          api: ciWakeApi(BRANCH, repository),
          ciApi: {
            listCommitStatuses: async () => statuses,
            listCheckRuns: async () => [],
            listActionJobs: async () => [],
            getActionJobLogs: async () => "",
            getRepo: async () => ({ default_branch: "main" }),
          },
          sits: store.sits,
          logger: () => undefined,
        } as never
      );
      expect(response.status).toBe(202);

      if (wake === "status-pending-no-admit") {
        // The gate kept the wait without admitting a row: nothing settles.
        expect(await responseJson(response)).toEqual({ skipped: "CI still pending" });
        expect(await store.listRowsForNumber("kirmanak", "demo", 7, 10)).toEqual([]);
        await expectObligationPending(store, HEAD_SHA, DUE + 60_000);
        continue;
      }
      const rows = await store.listRowsForNumber("kirmanak", "demo", 7, 10);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.headSha).toBe(HEAD_SHA);
      expect(rows[0]?.state).toBe("queued");
      if (wake === "status-absent-wait") {
        // The gate parked its own budget-wait row: still a durable admission.
        expect(await responseJson(response)).toEqual({ skipped: "CI still pending" });
        expect(rows[0]?.error).toContain("ci-wait-absent:");
      } else {
        expect(await responseJson(response)).toEqual({ key: "kirmanak/demo#7:headsha", queued: true });
      }
      // Settled by the wake: no obligation remains for the drain to probe.
      expect(await store.pushConfirm.confirm("kirmanak", "demo", 7, HEAD_SHA)).toBe("unknown");
      const { api, prReads } = greenDrainApi(BRANCH);
      const drained = await drainPushConfirm(store, api as never, drainConfig(), () => undefined, 50, {
        nowMs: DUE,
      });
      expect(drained.claimed).toBe(0);
      expect(prReads()).toBe(0);

      if (wake === "status") {
        // An external new head after the wake: its own admission stands and
        // the (already settled) H obligation spends no mismatch budget.
        const h2 = await handler(
          await reviewerRequest(synchronizePayload(BRANCH, makeRepo(), HEAD_SHA_2), {
            delivery: `delivery-gitea-wake-${wake}-h2`,
          })
        );
        expect(h2.status).toBe(202);
        const h2Rows = await store.listRowsForNumber("kirmanak", "demo", 7, 10);
        expect(h2Rows.find((row) => row.headSha === HEAD_SHA_2)?.state).toBe("queued");
        const second = greenDrainApi(BRANCH, HEAD_SHA_2);
        const drained2 = await drainPushConfirm(store, second.api as never, drainConfig(), () => undefined, 50, {
          nowMs: H2_DUE + 60_000,
        });
        expect(drained2.claimed).toBe(0);
        expect(second.prReads()).toBe(0);
        expect(await store.pushConfirm.listExhausted(10)).toEqual([]);
        expect(await store.sits.get("kirmanak", "demo", 7)).toBeUndefined();
      }
    }
  });
});
