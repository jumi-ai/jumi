import { describe, expect, test } from "bun:test";
import { MemoryReviewJobStore, QueueUnavailableError } from "../src/review_jobs.ts";
import { handleWorkerWebhookEvent } from "../src/worker_webhook.ts";
import { makeIssue, makeLinkedIssue, makePayload, makePR, makeRepo, makeUser } from "./fixtures.ts";

const policy = {
  giteaUrl: "https://gitea.kirmanak.stream",
  allowedOrgs: ["kirmanak"],
  allowedRepos: [] as string[],
  botUsername: "jumi",
  forgeKind: "gitea",
};

const repo = makeRepo();
function foreignPR() {
  return makePR({
    number: 4373,
    state: "closed",
    merged: true,
    title: "chore(deps)",
    body: "",
    user: makeUser({ login: "renovate" }),
    assignee: makeUser({ login: "jumi" }),
    assignees: [makeUser({ login: "jumi" })],
    html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/4373",
    head: {
      label: "kirmanak:renovate/all-digest",
      ref: "renovate/all-digest",
      sha: "headsha",
      repo,
      repo_id: repo.id,
    },
  });
}

function encodePayload(pr: ReturnType<typeof makePR>) {
  return new TextEncoder().encode(
    JSON.stringify(makePayload({ action: "closed", pull_request: pr, repository: repo }))
  );
}

function baseApi(overrides: Record<string, unknown> = {}) {
  return {
    listOpenPulls: async () => [],
    listRepoIssues: async () => [makeLinkedIssue({ number: 800, title: "waiter" })],
    getIssue: async () =>
      makeIssue({
        number: 800,
        title: "Waiter",
        body: "do",
        html_url: "https://gitea.kirmanak.stream/kirmanak/demo/issues/800",
        updated_at: "2026-12-01T00:00:00Z",
        user: makeUser({ login: "alice" }),
      }),
    listIssueDependencies: async () => [],
    listIssueBlocks: async () => [],
    getRepo: async () => repo,
    getCollaboratorPermission: async () => ({ permission: "write" }),
    getPR: async () => ({ ...foreignPR(), state: "closed", merged: true }),
    ...overrides,
  };
}

describe("lock-release ingress replay and settlement (jumi#1311)", () => {
  test("waiter enqueues once and clears wait sit; redelivery and new delivery cause no churn", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("kirmanak", "demo", 800, "repo-mutex");
    const before = await store.sits.get("kirmanak", "demo", 800);
    expect(before?.reason).toBe("repo-mutex");
    const api = baseApi();
    const deps = {
      queue: { enqueue: (job: never) => store.enqueueIssue(job) },
      review: store,
      api: api as never,
      sits: store.sits,
      logger: () => {},
    };
    const raw = encodePayload(foreignPR());
    const first = await handleWorkerWebhookEvent(
      raw,
      "pull_request",
      "pull_request",
      "delivery-1",
      policy as never,
      deps as never
    );
    expect(first.status).toBe(202);
    expect(store.rows.filter((r) => r.issueNumber === 800 && r.state === "queued")).toHaveLength(1);
    expect(await store.sits.get("kirmanak", "demo", 800)).toBeUndefined();

    const redelivered = await handleWorkerWebhookEvent(
      raw,
      "pull_request",
      "pull_request",
      "delivery-1",
      policy as never,
      deps as never
    );
    expect(redelivered.status).toBe(202);
    expect(store.rows.filter((r) => r.issueNumber === 800)).toHaveLength(1);
    expect(await store.sits.get("kirmanak", "demo", 800)).toBeUndefined();

    const freshDelivery = await handleWorkerWebhookEvent(
      raw,
      "pull_request",
      "pull_request",
      "delivery-2",
      policy as never,
      deps as never
    );
    expect(freshDelivery.status).toBe(202);
    expect(store.rows.filter((r) => r.issueNumber === 800)).toHaveLength(1);
    expect(await store.sits.get("kirmanak", "demo", 800)).toBeUndefined();
  });

  test("remaining lock holder keeps waiter parked; live dependency keeps waiter parked", async () => {
    const store = new MemoryReviewJobStore();
    const holder = makePR({
      number: 90,
      state: "open",
      merged: false,
      title: "other",
      body: "",
      user: makeUser({ login: "renovate" }),
      assignee: makeUser({ login: "jumi" }),
      assignees: [makeUser({ login: "jumi" })],
      head: { label: "kirmanak:renovate/z", ref: "renovate/z", sha: "zzz", repo, repo_id: repo.id },
    });
    const lockedApi = baseApi({ listOpenPulls: async () => [holder] });
    const lockedDeps = {
      queue: { enqueue: (job: never) => store.enqueueIssue(job) },
      review: store,
      api: lockedApi as never,
      sits: store.sits,
      logger: () => {},
    };
    const lockedRes = await handleWorkerWebhookEvent(
      encodePayload(foreignPR()),
      "pull_request",
      "pull_request",
      "d-lock",
      policy as never,
      lockedDeps as never
    );
    expect(lockedRes.status).toBe(202);
    expect(store.rows.filter((r) => r.issueNumber === 800)).toHaveLength(0);

    const blockedApi = baseApi({
      listIssueDependencies: async () => [makeLinkedIssue({ number: 999, title: "blocker", state: "open" })],
    });
    const blockedDeps = {
      queue: { enqueue: (job: never) => store.enqueueIssue(job) },
      review: store,
      api: blockedApi as never,
      sits: store.sits,
      logger: () => {},
    };
    const blockedRes = await handleWorkerWebhookEvent(
      encodePayload(foreignPR()),
      "pull_request",
      "pull_request",
      "d-blocked",
      policy as never,
      blockedDeps as never
    );
    expect(blockedRes.status).toBe(202);
    expect(store.rows.filter((r) => r.issueNumber === 800)).toHaveLength(0);
  });

  test("dependency close wakes eligible pickup when both wake paths find it, once", async () => {
    const store = new MemoryReviewJobStore();
    const closer = makePR({
      number: 500,
      state: "closed",
      merged: true,
      title: "fix",
      body: "Fixes #801",
      user: makeUser({ login: "alice" }),
      assignee: null,
      assignees: [],
      head: { label: "kirmanak:fix", ref: "fix", sha: "abc", repo, repo_id: repo.id },
    });
    const api = {
      listOpenPulls: async () => [],
      listRepoIssues: async () => [makeLinkedIssue({ number: 801, title: "dependent" })],
      getIssue: async () =>
        makeIssue({
          number: 801,
          title: "Dependent",
          body: "do",
          html_url: "https://gitea.kirmanak.stream/kirmanak/demo/issues/801",
          updated_at: "2026-12-01T00:00:00Z",
          user: makeUser({ login: "alice" }),
        }),
      listIssueBlocks: async () => [makeLinkedIssue({ number: 801, title: "dependent" })],
      listIssueDependencies: async () => [],
      getRepo: async () => repo,
      getCollaboratorPermission: async () => ({ permission: "write" }),
      getPR: async () => ({ ...closer, state: "closed", merged: true }),
    };
    const deps = {
      queue: { enqueue: (job: never) => store.enqueueIssue(job) },
      review: store,
      api: api as never,
      sits: store.sits,
      logger: () => {},
    };
    const raw = new TextEncoder().encode(
      JSON.stringify(makePayload({ action: "closed", pull_request: closer, repository: repo }))
    );
    const res = await handleWorkerWebhookEvent(
      raw,
      "pull_request",
      "pull_request",
      "d-both",
      policy as never,
      deps as never
    );
    expect(res.status).toBe(202);
    expect(store.rows.filter((r) => r.issueNumber === 801 && r.state === "queued")).toHaveLength(1);
  });

  test("failed enqueue surfaces 503; retry after row exists finishes sit clear without duplicating", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("kirmanak", "demo", 802, "repo-mutex");
    let shouldFailEnqueue = true;
    const api = baseApi({
      listRepoIssues: async () => [makeLinkedIssue({ number: 802, title: "waiter" })],
      getIssue: async () =>
        makeIssue({
          number: 802,
          title: "Waiter",
          body: "do",
          html_url: "https://gitea.kirmanak.stream/kirmanak/demo/issues/802",
          updated_at: "2026-12-01T00:00:00Z",
          user: makeUser({ login: "alice" }),
        }),
    });
    const flakyQueue = {
      enqueue: async (job: never) => {
        if (shouldFailEnqueue) throw new QueueUnavailableError("queue down");
        return store.enqueueIssue(job);
      },
    };
    const deps = {
      queue: flakyQueue,
      review: store,
      api: api as never,
      sits: store.sits,
      logger: () => {},
    };
    const raw = encodePayload(foreignPR());
    const first = await handleWorkerWebhookEvent(
      raw,
      "pull_request",
      "pull_request",
      "d-flaky",
      policy as never,
      deps as never
    );
    expect(first.status).toBe(503);
    expect(store.rows.filter((r) => r.issueNumber === 802)).toHaveLength(0);
    expect((await store.sits.get("kirmanak", "demo", 802))?.reason).toBe("repo-mutex");

    shouldFailEnqueue = false;
    const retry = await handleWorkerWebhookEvent(
      raw,
      "pull_request",
      "pull_request",
      "d-flaky",
      policy as never,
      deps as never
    );
    expect(retry.status).toBe(202);
    expect(store.rows.filter((r) => r.issueNumber === 802 && r.state === "queued")).toHaveLength(1);
    expect(await store.sits.get("kirmanak", "demo", 802)).toBeUndefined();

    const replay = await handleWorkerWebhookEvent(
      raw,
      "pull_request",
      "pull_request",
      "d-flaky",
      policy as never,
      deps as never
    );
    expect(replay.status).toBe(202);
    expect(store.rows.filter((r) => r.issueNumber === 802)).toHaveLength(1);
    expect(await store.sits.get("kirmanak", "demo", 802)).toBeUndefined();
  });

  test("failed sit clear surfaces 503; replay finishes clear without clearing newer sit", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("kirmanak", "demo", 803, "repo-mutex");
    const api = baseApi({
      listRepoIssues: async () => [makeLinkedIssue({ number: 803, title: "waiter" })],
      getIssue: async () =>
        makeIssue({
          number: 803,
          title: "Waiter",
          body: "do",
          html_url: "https://gitea.kirmanak.stream/kirmanak/demo/issues/803",
          updated_at: "2026-12-01T00:00:00Z",
          user: makeUser({ login: "alice" }),
        }),
    });
    let failClear = true;
    const failingSits = {
      ...store.sits,
      clear: async (o: string, r: string, n: number) => {
        if (failClear && n === 803) throw new QueueUnavailableError("sits down");
        return store.sits.clear(o, r, n);
      },
      get: (o: string, r: string, n: number) => store.sits.get(o, r, n),
      remember: (o: string, r: string, n: number, reason: never) => store.sits.remember(o, r, n, reason),
    };
    const deps = {
      queue: { enqueue: (job: never) => store.enqueueIssue(job) },
      review: store,
      api: api as never,
      sits: failingSits as never,
      logger: () => {},
    };
    const raw = encodePayload(foreignPR());
    const first = await handleWorkerWebhookEvent(
      raw,
      "pull_request",
      "pull_request",
      "d-clear",
      policy as never,
      deps as never
    );
    expect(first.status).toBe(503);
    expect(store.rows.filter((r) => r.issueNumber === 803 && r.state === "queued")).toHaveLength(1);

    failClear = false;
    const retry = await handleWorkerWebhookEvent(
      raw,
      "pull_request",
      "pull_request",
      "d-clear",
      policy as never,
      deps as never
    );
    expect(retry.status).toBe(202);
    expect(await store.sits.get("kirmanak", "demo", 803)).toBeUndefined();

    await store.sits.remember("kirmanak", "demo", 803, "terminal-result");
    const newer = await store.sits.get("kirmanak", "demo", 803);
    const replay = await handleWorkerWebhookEvent(
      raw,
      "pull_request",
      "pull_request",
      "d-clear",
      policy as never,
      deps as never
    );
    expect(replay.status).toBe(202);
    expect(await store.sits.get("kirmanak", "demo", 803)).toEqual(newer);
  });

  test("deduped replay leaves an unchanged non-repo-mutex sit exactly as found", async () => {
    const store = new MemoryReviewJobStore();
    const api = baseApi({
      listRepoIssues: async () => [makeLinkedIssue({ number: 804, title: "waiter" })],
      getIssue: async () =>
        makeIssue({
          number: 804,
          title: "Waiter",
          body: "do",
          html_url: "https://gitea.kirmanak.stream/kirmanak/demo/issues/804",
          updated_at: "2026-12-01T00:00:00Z",
          user: makeUser({ login: "alice" }),
        }),
    });
    const deps = {
      queue: { enqueue: (job: never) => store.enqueueIssue(job) },
      review: store,
      api: api as never,
      sits: store.sits,
      logger: () => {},
    };
    const raw = encodePayload(foreignPR());
    const first = await handleWorkerWebhookEvent(
      raw,
      "pull_request",
      "pull_request",
      "d-latch",
      policy as never,
      deps as never
    );
    expect(first.status).toBe(202);
    expect(store.rows.filter((r) => r.issueNumber === 804 && r.state === "queued")).toHaveLength(1);

    // Settle the row without touching sits so the replay dedupes through the
    // same-delivery guard, which leaves sits exactly as found.
    const settled = store.rows.find((r) => r.issueNumber === 804);
    expect(settled).toBeDefined();
    settled!.state = "cancelled";
    await store.sits.remember("kirmanak", "demo", 804, "implement-latch");
    const latched = await store.sits.get("kirmanak", "demo", 804);
    expect(latched?.reason).toBe("implement-latch");

    const replay = await handleWorkerWebhookEvent(
      raw,
      "pull_request",
      "pull_request",
      "d-latch",
      policy as never,
      deps as never
    );
    expect(replay.status).toBe(202);
    expect(store.rows.filter((r) => r.issueNumber === 804)).toHaveLength(1);
    expect(await store.sits.get("kirmanak", "demo", 804)).toEqual(latched);
  });

  test("close settlement preserved when filtering leaves zero jobs", async () => {
    const store = new MemoryReviewJobStore();
    const api = baseApi({
      listRepoIssues: async () => [makeLinkedIssue({ number: 900, title: "settled" })],
      getIssue: async () => {
        throw new Error("should not fetch settled");
      },
    });
    const deps = {
      queue: { enqueue: (job: never) => store.enqueueIssue(job) },
      review: store,
      api: api as never,
      sits: store.sits,
      logger: () => {},
    };
    const raw = new TextEncoder().encode(
      JSON.stringify(
        makePayload({
          action: "closed",
          pull_request: foreignPR(),
          repository: repo,
        })
      )
    );
    const withTerminal = {
      ...deps,
      review: {
        ...store,
        findImplementTerminal: async () => ({ state: "succeeded", resultReason: null, payload: null }),
        findInflightImplement: async () => undefined,
      } as never,
    };
    const res = await handleWorkerWebhookEvent(
      raw,
      "pull_request",
      "pull_request",
      "d-settle",
      policy as never,
      withTerminal as never
    );
    expect(res.status).toBe(202);
    expect(store.rows.filter((r) => r.issueNumber === 900)).toHaveLength(0);
  });
});
