import { describe, expect, test } from "bun:test";
import { decideSameRepoOnlyForEvent } from "../src/gitea_admission.ts";
import { QueueUnavailableError } from "../src/review_jobs.ts";
import { createWorkerFetchHandler } from "../src/worker_server.ts";
import {
  makeIssue,
  makeIssuePayload,
  makePayload,
  makePR,
  makeRepo,
  makeUser,
  makeWorkerConfig,
  pushApi,
  responseJson,
} from "./fixtures.ts";
import { makeQueue, workerIssuesRequest } from "./harness/webhook.ts";

const BASE_REPO = "kirmanak/demo";

function sameRepoConfig(overrides: Record<string, unknown> = {}) {
  return makeWorkerConfig({ sameRepoOnly: true, ...overrides });
}

function ordinaryIssueBody(action: string, issueNumber = 2) {
  // Representative ordinary Gitea issue envelope: numbered issue with
  // `pull_request: null` and no `is_pull` marker.
  const repository = makeRepo();
  const issue = makeIssue({
    number: issueNumber,
    title: "Fix the thing",
    body: "Please implement this.",
    html_url: `https://gitea.kirmanak.stream/${BASE_REPO}/issues/${issueNumber}`,
    pull_request: null,
  });
  return makeIssuePayload({
    action,
    number: issueNumber,
    issue,
    repository,
    sender: makeUser({ login: "alice" }),
  });
}

function prBackedIssueBody(issueNumber = 7) {
  const repository = makeRepo();
  const issue = makeIssue({
    number: issueNumber,
    title: "PR title",
    body: "PR body",
    html_url: `https://gitea.kirmanak.stream/${BASE_REPO}/pulls/${issueNumber}`,
    pull_request: { merged_at: null },
  });
  return makeIssuePayload({
    action: "assigned",
    number: issueNumber,
    issue,
    repository,
    sender: makeUser({ login: "alice" }),
  });
}

function trackingApi(getPR: (owner: string, repo: string, n: number) => Promise<unknown>) {
  let calls = 0;
  const seen: number[] = [];
  const api = pushApi({
    getPR: (async (owner: string, repo: string, n: number) => {
      calls++;
      seen.push(n);
      return getPR(owner, repo, n);
    }) as never,
  });
  return { api, calls: () => calls, seen: () => seen };
}

function sameRepoPR() {
  const repository = makeRepo();
  return { repository, headRepo: repository };
}

describe("Gitea same-repo-only admission distinguishes ordinary issues", () => {
  test("ordinary opened issue queues exactly once with zero PR lookups (replay deduped)", async () => {
    const { api, calls } = trackingApi(async () => {
      throw new Error("getPR must not be called for ordinary issues");
    });
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(sameRepoConfig(), { queue, api: api as never });
    const body = ordinaryIssueBody("opened", 2);

    const first = await handler(
      await workerIssuesRequest(body, { event: "issues", eventType: "issues", delivery: "ordinary-open-1" })
    );
    expect(first.status).toBe(202);
    expect(await responseJson(first)).toMatchObject({ key: "kirmanak/demo#2", queued: true });
    expect(queue.jobs).toHaveLength(1);
    expect(calls()).toBe(0);

    const replay = await handler(
      await workerIssuesRequest(body, { event: "issues", eventType: "issues", delivery: "ordinary-open-1" })
    );
    expect(replay.status).toBe(202);
    expect(await responseJson(replay)).toMatchObject({ queued: false, deduped: true });
    expect(queue.jobs).toHaveLength(1);
    expect(calls()).toBe(0);
  });

  test("ordinary assigned issue queues with zero PR lookups", async () => {
    const { api, calls } = trackingApi(async () => {
      throw new Error("getPR must not be called for ordinary issues");
    });
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(sameRepoConfig(), { queue, api: api as never });
    const response = await handler(
      await workerIssuesRequest(ordinaryIssueBody("assigned", 3), {
        event: "issues",
        eventType: "issue_assign",
        delivery: "ordinary-assign-1",
      })
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toMatchObject({ key: "kirmanak/demo#3", queued: true });
    expect(queue.jobs).toHaveLength(1);
    expect(calls()).toBe(0);
  });

  test("ordinary issue still queues when the forge would fail a PR lookup", async () => {
    const { api, calls } = trackingApi(async () => {
      throw new QueueUnavailableError("forge down");
    });
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(sameRepoConfig(), { queue, api: api as never });
    const response = await handler(
      await workerIssuesRequest(ordinaryIssueBody("opened", 4), {
        event: "issues",
        delivery: "ordinary-open-down",
      })
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toMatchObject({ key: "kirmanak/demo#4", queued: true });
    expect(calls()).toBe(0);
  });

  test("direct PR admits same-repo head and skips foreign head before enqueue", async () => {
    const { repository } = sameRepoPR();
    // Eligible same-repo head enqueues the PR-assign follow-up without a PR lookup.
    {
      const tracker = trackingApi(async () => {
        throw new Error("head is present: no lookup needed");
      });
      const queue = makeQueue();
      const handler = createWorkerFetchHandler(sameRepoConfig(), { queue, api: tracker.api as never });
      const response = await handler(
        await workerIssuesRequest(
          makePayload({
            action: "assigned",
            pull_request: makePR({
              number: 50,
              title: "chore(deps)",
              body: "",
              user: makeUser({ login: "renovate" }),
              assignee: makeUser({ login: "jumi" }),
              assignees: [makeUser({ login: "jumi" })],
              head: {
                label: "kirmanak:renovate/all-digest",
                ref: "renovate/all-digest",
                sha: "headsha",
                repo: repository,
                repo_id: repository.id,
              },
            }),
          }),
          { event: "pull_request", eventType: "pull_request_assign", delivery: "pr-same-1" }
        )
      );
      expect(response.status).toBe(202);
      expect(await responseJson(response)).toMatchObject({ key: "kirmanak/demo#50", queued: true });
      expect(queue.jobs).toHaveLength(1);
      expect(tracker.calls()).toBe(0);
    }
    // Foreign head skips as a fork before enqueue.
    {
      const tracker = trackingApi(async () => {
        throw new Error("head is present: no lookup needed");
      });
      const queue = makeQueue();
      const logs: string[] = [];
      const handler = createWorkerFetchHandler(sameRepoConfig(), {
        queue,
        api: tracker.api as never,
        logger: (message) => logs.push(message),
      });
      const forkRepo = makeRepo({ owner: makeUser({ login: "mallory" }), name: "demo" });
      const response = await handler(
        await workerIssuesRequest(
          makePayload({
            action: "assigned",
            pull_request: makePR({
              number: 51,
              title: "external change",
              body: "",
              user: makeUser({ login: "mallory" }),
              assignee: makeUser({ login: "jumi" }),
              assignees: [makeUser({ login: "jumi" })],
              head: {
                label: "mallory:feature",
                ref: "feature",
                sha: "headsha",
                repo: forkRepo,
                repo_id: forkRepo.id,
              },
            }),
          }),
          { event: "pull_request", eventType: "pull_request_assign", delivery: "pr-fork-1" }
        )
      );
      expect(response.status).toBe(202);
      expect(await responseJson(response)).toEqual({ skipped: "fork pull request" });
      expect(queue.jobs).toHaveLength(0);
      expect(tracker.calls()).toBe(0);
      expect(logs.some((line) => line.includes("skipped fork pull request"))).toBe(true);
    }
  });

  test("PR-backed issue envelope skips foreign or unresolved heads before enqueue", async () => {
    const repository = makeRepo();
    const sameHead = makePR({
      number: 7,
      head: {
        label: "kirmanak:feature",
        ref: "feature",
        sha: "headsha",
        repo: repository,
        repo_id: repository.id,
      },
    });
    const forkRepo = makeRepo({ owner: makeUser({ login: "mallory" }), name: "demo" });
    const forkHead = makePR({
      number: 7,
      head: {
        label: "mallory:feature",
        ref: "feature",
        sha: "headsha",
        repo: forkRepo,
        repo_id: forkRepo.id,
      },
    });

    // Eligible same-repo head passes the same-repo gate (later skipped as a
    // pull-request issue, never as a fork).
    {
      const tracker = trackingApi(async () => sameHead);
      const queue = makeQueue();
      const handler = createWorkerFetchHandler(sameRepoConfig(), { queue, api: tracker.api as never });
      const response = await handler(
        await workerIssuesRequest(prBackedIssueBody(7), { event: "issues", delivery: "pr-backed-same" })
      );
      expect(response.status).toBe(202);
      expect(await responseJson(response)).toEqual({ skipped: "pull request issue" });
      expect(queue.jobs).toHaveLength(0);
      expect(tracker.calls()).toBe(1);
      expect(tracker.seen()).toEqual([7]);
    }
    // Foreign head stops at the same-repo gate.
    {
      const tracker = trackingApi(async () => forkHead);
      const queue = makeQueue();
      const handler = createWorkerFetchHandler(sameRepoConfig(), { queue, api: tracker.api as never });
      const response = await handler(
        await workerIssuesRequest(prBackedIssueBody(7), { event: "issues", delivery: "pr-backed-fork" })
      );
      expect(response.status).toBe(202);
      expect(await responseJson(response)).toEqual({ skipped: "fork pull request" });
      expect(queue.jobs).toHaveLength(0);
      expect(tracker.calls()).toBe(1);
    }
    // Unresolved origin (no PR row) stays fail-closed at the gate.
    {
      const tracker = trackingApi(async () => null);
      const queue = makeQueue();
      const handler = createWorkerFetchHandler(sameRepoConfig(), { queue, api: tracker.api as never });
      const response = await handler(
        await workerIssuesRequest(prBackedIssueBody(7), { event: "issues", delivery: "pr-backed-missing" })
      );
      expect(response.status).toBe(202);
      expect(await responseJson(response)).toEqual({ skipped: "fork pull request" });
      expect(queue.jobs).toHaveLength(0);
      expect(tracker.calls()).toBe(1);
    }
  });

  test("repo-denied ordinary issue stays denied with zero PR lookups", async () => {
    const tracker = trackingApi(async () => {
      throw new Error("denied before any PR lookup");
    });
    const queue = makeQueue();
    const logs: string[] = [];
    const handler = createWorkerFetchHandler(sameRepoConfig({ deniedRepos: [BASE_REPO] }), {
      queue,
      api: tracker.api as never,
      logger: (message) => logs.push(message),
    });
    const response = await handler(
      await workerIssuesRequest(ordinaryIssueBody("assigned", 9), { event: "issues", delivery: "denied-1" })
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "repository not allowed" });
    expect(queue.jobs).toHaveLength(0);
    expect(tracker.calls()).toBe(0);
    expect(logs.some((line) => line.includes("repository not allowed"))).toBe(true);
  });

  test("transient PR lookup failure stays retryable", async () => {
    const tracker = trackingApi(async () => {
      throw new QueueUnavailableError("forge down");
    });
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(sameRepoConfig(), { queue, api: tracker.api as never });
    // Direct PR without a head must resolve authoritatively: a retryable
    // forge failure answers 503 so the forge retries.
    const raw = new TextEncoder().encode(
      JSON.stringify({
        action: "assigned",
        repository: makeRepo(),
        pull_request: { number: 60 },
      })
    );
    const { decideSameRepoOnlyForEvent: gate } = await import("../src/gitea_admission.ts");
    await expect(gate(raw, true, tracker.api, { includeIssueFallback: true })).rejects.toBeInstanceOf(
      QueueUnavailableError
    );
    const response = await handler(
      await workerIssuesRequest(
        {
          action: "assigned",
          repository: makeRepo(),
          pull_request: {
            number: 60,
            title: "needs head",
            body: "",
            state: "open",
            user: makeUser({ login: "alice" }),
            assignee: makeUser({ login: "jumi" }),
            assignees: [makeUser({ login: "jumi" })],
            html_url: `https://gitea.kirmanak.stream/${BASE_REPO}/pulls/60`,
            head: null,
            merged: false,
            created_at: "2026-05-23T00:00:00Z",
            updated_at: "2026-05-23T00:00:00Z",
          },
        },
        { event: "pull_request", eventType: "pull_request_assign", delivery: "pr-transient-1" }
      )
    );
    expect(response.status).toBe(503);
    expect(await responseJson(response)).toEqual({ error: "queue unavailable" });
    expect(queue.jobs).toHaveLength(0);
  });

  test("ordinary issue envelope never performs a PR lookup at the gate", async () => {
    let calls = 0;
    const api = { getPR: async () => ({ head: { repo: { full_name: BASE_REPO } } }) };
    const wrapped = new Proxy(api, {
      get(target, prop, receiver) {
        if (prop === "getPR") {
          calls++;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const raw = new TextEncoder().encode(
      JSON.stringify({
        action: "opened",
        repository: { full_name: BASE_REPO },
        issue: { number: 2, pull_request: null },
      })
    );
    await expect(decideSameRepoOnlyForEvent(raw, true, wrapped, { includeIssueFallback: true })).resolves.toEqual({
      kind: "proceed",
    });
    expect(calls).toBe(0);
  });
});
