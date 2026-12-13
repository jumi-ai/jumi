import { describe, expect, test } from "bun:test";
import type { IssueApi } from "../src/gitea_issues.ts";
import { GiteaAPI } from "../src/api.ts";
import { hasJumiLabel } from "../src/github_webhook.ts";
import { parsePushPayload, shouldEnqueuePushConflicts } from "../src/push_webhook.ts";
import type { IssueJob } from "../src/types.ts";
import type { WorkerQueueLike } from "../src/worker.ts";
import { createWorkerFetchHandler } from "../src/worker_server.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import {
  encodeJson,
  makeIssue,
  makePR,
  makePushPayload,
  makeRepo,
  makeUser,
  makeWorkerConfig,
  responseJson,
} from "./fixtures.ts";
import { makeQueue, workerPushRequest } from "./harness/webhook.ts";

const policy = {
  giteaUrl: "https://gitea.kirmanak.stream",
  allowedOrgs: ["kirmanak"],
  allowedRepos: [],
  botUsername: "jumi",
};

const repo = makeRepo();

function jumiPr() {
  return makePR({
    number: 127,
    title: "Fix the thing",
    body: "Fixes #12",
    user: makeUser({ login: "jumi" }),
    html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/127",
    head: {
      label: "kirmanak:jumi/issue-12-fix-the-thing",
      ref: "jumi/issue-12-fix-the-thing",
      sha: "headsha",
      repo,
      repo_id: repo.id,
    },
  });
}

function pushWebhookApi(overrides: Partial<IssueApi> = {}) {
  return makeIssueApi({
    listOpenPulls: async () => [jumiPr()],
    getIssue: async () => makeIssue(),
    ...overrides,
  });
}

describe("shouldEnqueuePushConflicts", () => {
  test("enqueues when ref is the default branch and an in-scope jumi closer is assigned", async () => {
    const decision = await shouldEnqueuePushConflicts(makePushPayload(), policy, pushWebhookApi());
    expect(decision.type).toBe("enqueue");
    if (decision.type !== "enqueue") return;
    expect(decision.jobs).toHaveLength(1);
    expect(decision.jobs[0]?.mode).toBe("conflict");
    expect(decision.jobs[0]?.issueNumber).toBe(12);
    expect(decision.jobs[0]?.prNumber).toBe(127);
    expect(decision.jobs[0]?.action).toBe("push");
    expect(decision.jobs[0]?.trigger).toEqual({ event: "push", sender: "alice" });
  });

  test("enqueues for a jumi branch PR whose body says Refs #N", async () => {
    const decision = await shouldEnqueuePushConflicts(
      makePushPayload(),
      policy,
      pushWebhookApi({
        listOpenPulls: async () => [
          makePR({
            number: 127,
            title: "Fix the thing",
            body: "Refs #12",
            user: makeUser({ login: "jumi" }),
            html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/127",
            head: {
              label: "kirmanak:jumi/issue-12-fix-the-thing",
              ref: "jumi/issue-12-fix-the-thing",
              sha: "headsha",
              repo,
              repo_id: repo.id,
            },
          }),
        ],
      })
    );
    expect(decision.type).toBe("enqueue");
    if (decision.type !== "enqueue") return;
    expect(decision.jobs[0]?.issueNumber).toBe(12);
    expect(decision.jobs[0]?.prNumber).toBe(127);
  });

  test("skips push to a non-default branch", async () => {
    const decision = await shouldEnqueuePushConflicts(
      makePushPayload({ ref: "refs/heads/jumi/issue-12-x" }),
      policy,
      pushWebhookApi()
    );
    expect(decision).toEqual({ type: "skip", reason: "not the default branch" });
  });

  test("skips tags", async () => {
    const decision = await shouldEnqueuePushConflicts(
      makePushPayload({ ref: "refs/tags/v1" }),
      policy,
      pushWebhookApi()
    );
    expect(decision).toEqual({ type: "skip", reason: "not a branch ref" });
  });

  test("skips after all-zeros", async () => {
    const decision = await shouldEnqueuePushConflicts(
      makePushPayload({ after: "0000000000000000000000000000000000000000" }),
      policy,
      pushWebhookApi()
    );
    expect(decision).toEqual({ type: "skip", reason: "deleted ref" });
  });

  test("skips missing after", async () => {
    const decision = await shouldEnqueuePushConflicts(makePushPayload({ after: undefined }), policy, pushWebhookApi());
    expect(decision).toEqual({ type: "skip", reason: "deleted ref" });
  });

  test("enqueues conflict for a labeled GitHub foreign PR", async () => {
    const githubRepo = makeRepo({
      html_url: "https://github.com/kirmanak/demo",
      clone_url: "https://github.com/kirmanak/demo.git",
    });
    const foreign = makePR({
      number: 55,
      title: "chore(deps)",
      body: "",
      user: makeUser({ login: "renovate[bot]" }),
      assignee: null,
      assignees: [],
      labels: [{ name: "jumi" }],
      html_url: "https://github.com/kirmanak/demo/pull/55",
      head: {
        label: "kirmanak:renovate/all-digest",
        ref: "renovate/all-digest",
        sha: "headsha",
        repo: githubRepo,
        repo_id: githubRepo.id,
      },
    });
    const decision = await shouldEnqueuePushConflicts(
      makePushPayload({ repository: githubRepo }),
      {
        giteaUrl: "https://github.com",
        allowedOrgs: ["kirmanak"],
        allowedRepos: [],
        botUsername: "kirmanak-jumi[bot]",
        isPickedUp: hasJumiLabel,
      },
      pushWebhookApi({ listOpenPulls: async () => [foreign] })
    );
    expect(decision.type).toBe("enqueue");
    if (decision.type !== "enqueue") return;
    expect(decision.jobs[0]?.mode).toBe("conflict");
    expect(decision.jobs[0]?.issueNumber).toBe(55);
    expect(decision.jobs[0]?.prNumber).toBe(55);
  });

  test("enqueues conflict for an assigned foreign PR", async () => {
    const foreign = makePR({
      number: 50,
      title: "chore(deps)",
      body: "",
      user: makeUser({ login: "renovate" }),
      assignee: makeUser({ login: "jumi" }),
      assignees: [makeUser({ login: "jumi" })],
      html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/50",
      head: {
        label: "kirmanak:renovate/all-digest",
        ref: "renovate/all-digest",
        sha: "headsha",
        repo,
        repo_id: repo.id,
      },
    });
    const decision = await shouldEnqueuePushConflicts(
      makePushPayload(),
      policy,
      pushWebhookApi({ listOpenPulls: async () => [foreign] })
    );
    expect(decision.type).toBe("enqueue");
    if (decision.type !== "enqueue") return;
    expect(decision.jobs[0]?.mode).toBe("conflict");
    expect(decision.jobs[0]?.issueNumber).toBe(50);
    expect(decision.jobs[0]?.prNumber).toBe(50);
  });

  test("skips when listOpenPulls has no managed jumi PR", async () => {
    const decision = await shouldEnqueuePushConflicts(
      makePushPayload(),
      policy,
      pushWebhookApi({
        listOpenPulls: async () => [makePR({ title: "Fix", body: "Fixes #12", user: makeUser({ login: "alice" }) })],
      })
    );
    expect(decision).toEqual({ type: "skip", reason: "no managed jumi PRs" });
  });

  test("skips when closing issue is unassigned", async () => {
    const decision = await shouldEnqueuePushConflicts(
      makePushPayload(),
      policy,
      pushWebhookApi({
        getIssue: async () =>
          makeIssue({ assignee: makeUser({ login: "alice" }), assignees: [makeUser({ login: "alice" })] }),
      })
    );
    expect(decision).toEqual({ type: "skip", reason: "no managed jumi PRs" });
  });

  test("skips when getIssue is 404 missing", async () => {
    const decision = await shouldEnqueuePushConflicts(
      makePushPayload(),
      policy,
      pushWebhookApi({
        getIssue: async () => {
          throw new Error(
            "Gitea API GET https://gitea.kirmanak.stream/api/v1/repos/kirmanak/demo/issues/12 → 404: not found"
          );
        },
      })
    );
    expect(decision).toEqual({ type: "skip", reason: "no managed jumi PRs" });
  });

  test("getIssue 5xx propagates", async () => {
    await expect(
      shouldEnqueuePushConflicts(
        makePushPayload(),
        policy,
        pushWebhookApi({
          getIssue: async () => {
            throw new Error(
              "Gitea API GET https://gitea.kirmanak.stream/api/v1/repos/kirmanak/demo/issues/12 → 500: boom"
            );
          },
        })
      )
    ).rejects.toThrow("→ 500");
  });

  test("pi clean-skip drops the clean PR but enqueues the conflicted PR in the same push", async () => {
    const payload = makePushPayload();
    const pushTip = payload.after;
    const cleanList = makePR({
      number: 55,
      title: "chore(deps)",
      body: "",
      user: makeUser({ login: "renovate" }),
      assignee: makeUser({ login: "jumi" }),
      assignees: [makeUser({ login: "jumi" })],
      html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/55",
      head: {
        label: "kirmanak:renovate/all-digest",
        ref: "renovate/all-digest",
        sha: "cleansha55",
        repo,
        repo_id: repo.id,
      },
    });
    const conflictList = makePR({
      number: 56,
      title: "chore(deps)",
      body: "",
      user: makeUser({ login: "renovate" }),
      assignee: makeUser({ login: "jumi" }),
      assignees: [makeUser({ login: "jumi" })],
      html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/56",
      head: {
        label: "kirmanak:renovate/other-digest",
        ref: "renovate/other-digest",
        sha: "conflictsha56",
        repo,
        repo_id: repo.id,
      },
    });
    const api = pushWebhookApi({
      listOpenPulls: async () => [cleanList, conflictList],
      getPR: (async (_owner: string, _repo: string, index: number) => {
        if (index === 55) {
          return makePR({
            number: 55,
            mergeable: true,
            head: {
              label: "kirmanak:renovate/all-digest",
              ref: "renovate/all-digest",
              sha: "cleansha55",
              repo,
              repo_id: repo.id,
            },
            base: { label: "kirmanak:main", ref: "main", sha: pushTip as string, repo, repo_id: repo.id },
          });
        }
        return makePR({
          number: 56,
          mergeable: false,
          head: {
            label: "kirmanak:renovate/other-digest",
            ref: "renovate/other-digest",
            sha: "conflictsha56-refreshed",
            repo,
            repo_id: repo.id,
          },
          base: { label: "kirmanak:main", ref: "main", sha: pushTip as string, repo, repo_id: repo.id },
        });
      }) as never,
    });
    const logs: string[] = [];
    const decision = await shouldEnqueuePushConflicts(
      payload,
      { ...policy, harnessMode: "pi" },
      api,
      (message: string) => {
        logs.push(message);
      },
      { delivery: "delivery-1" }
    );
    expect(decision.type).toBe("enqueue");
    if (decision.type !== "enqueue") return;
    expect(decision.jobs).toHaveLength(1);
    expect(decision.jobs[0]?.prNumber).toBe(56);
    expect(decision.jobs[0]?.mode).toBe("conflict");
    // Fallback keeps admission and preserves the head refresh from the read.
    expect((decision.jobs[0] as { headSha?: string }).headSha).toBe("conflictsha56-refreshed");
    expect(logs.some((line) => line.includes("clean conflict skip") && line.includes("#55"))).toBe(true);
    expect(
      api
        .callsTo("getPR")
        .map((call) => call.args[2])
        .sort()
    ).toEqual([55, 56]);
  });
});

describe("push webhook HTTP", () => {
  test("enqueues X-Gitea-Event: push when a managed jumi closer exists", async () => {
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(makeWorkerConfig(), { queue, api: pushWebhookApi() });
    const response = await handler(await workerPushRequest(makePushPayload(), { event: "push" }));
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ queued: true, keys: ["kirmanak/demo#12"] });
    expect(queue.jobs).toHaveLength(1);
    expect(queue.jobs[0]?.mode).toBe("conflict");
    expect(queue.jobs[0]?.prNumber).toBe(127);
  });

  test("skips push to refs/heads/jumi/issue-12-x", async () => {
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(makeWorkerConfig(), { queue, api: pushWebhookApi() });
    const response = await handler(
      await workerPushRequest(makePushPayload({ ref: "refs/heads/jumi/issue-12-x" }), { event: "push" })
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "not the default branch" });
    expect(queue.jobs).toHaveLength(0);
  });

  test("skips refs/tags/v1", async () => {
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(makeWorkerConfig(), { queue, api: pushWebhookApi() });
    const response = await handler(
      await workerPushRequest(makePushPayload({ ref: "refs/tags/v1" }), { event: "push" })
    );
    expect(response.status).toBe(202);
    expect((await responseJson(response)).skipped).toBeTruthy();
    expect(queue.jobs).toHaveLength(0);
  });

  test("skips after all-zeros / missing", async () => {
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(makeWorkerConfig(), { queue, api: pushWebhookApi() });
    const zeros = await handler(
      await workerPushRequest(makePushPayload({ after: "0000000000000000000000000000000000000000" }), { event: "push" })
    );
    expect(zeros.status).toBe(202);
    expect(await responseJson(zeros)).toEqual({ skipped: "deleted ref" });
  });

  test("skips when listOpenPulls has no managed jumi PR", async () => {
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(makeWorkerConfig(), {
      queue,
      api: pushWebhookApi({ listOpenPulls: async () => [] }),
    });
    const response = await handler(await workerPushRequest(makePushPayload(), { event: "push" }));
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "no managed jumi PRs" });
  });

  test("skips when closing issue is unassigned", async () => {
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(makeWorkerConfig(), {
      queue,
      api: pushWebhookApi({
        getIssue: async () => makeIssue({ assignee: makeUser({ login: "alice" }), assignees: [] }),
      }),
    });
    const response = await handler(await workerPushRequest(makePushPayload(), { event: "push" }));
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "no managed jumi PRs" });
  });

  test("skips X-Gitea-Event: pull_request", async () => {
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(makeWorkerConfig(), { queue, api: pushWebhookApi() });
    const response = await handler(await workerPushRequest(makePushPayload(), { event: "pull_request" }));
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "unsupported event pull_request" });
    expect(queue.jobs).toHaveLength(0);
  });

  test("accepts Event-Type push if Event header is missing", async () => {
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(makeWorkerConfig(), { queue, api: pushWebhookApi() });
    const response = await handler(await workerPushRequest(makePushPayload(), { event: "", eventType: "push" }));
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ queued: true, keys: ["kirmanak/demo#12"] });
    expect(queue.jobs[0]?.mode).toBe("conflict");
  });

  test("malformed body → 202 skip, not 400", async () => {
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(makeWorkerConfig(), { queue, api: pushWebhookApi() });
    const response = await handler(
      await workerPushRequest({}, { event: "push", raw: new TextEncoder().encode("{not-json") })
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "malformed push payload" });
    expect(queue.jobs).toHaveLength(0);
  });

  test("getIssue 5xx on push webhook is not 202 no-managed-PRs", async () => {
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(makeWorkerConfig(), {
      queue,
      api: pushWebhookApi({
        getIssue: async () => {
          throw new Error(
            "Gitea API GET https://gitea.kirmanak.stream/api/v1/repos/kirmanak/demo/issues/12 → 500: boom"
          );
        },
      }),
    });
    const response = await handler(await workerPushRequest(makePushPayload(), { event: "push" }));
    expect(response.status).toBe(500);
    const body = await responseJson(response);
    expect(body).toEqual({ error: "internal error" });
    expect(body.skipped).toBeUndefined();
    expect(queue.jobs).toHaveLength(0);
  });

  test("listOpenPulls failure → 5xx, not malformed skip", async () => {
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(makeWorkerConfig(), {
      queue,
      api: pushWebhookApi({
        listOpenPulls: async () => {
          throw new Error("gitea unavailable");
        },
      }),
    });
    const response = await handler(await workerPushRequest(makePushPayload(), { event: "push" }));
    expect(response.status).toBe(500);
    expect(await responseJson(response)).toEqual({ error: "internal error" });
    expect(queue.jobs).toHaveLength(0);
  });

  test("enqueue failure → 5xx, not malformed skip", async () => {
    const jobs: IssueJob[] = [];
    const queue: WorkerQueueLike & { jobs: IssueJob[] } = {
      jobs,
      enqueue() {
        throw new Error("queue unavailable");
      },
    };
    const handler = createWorkerFetchHandler(makeWorkerConfig(), { queue, api: pushWebhookApi() });
    const response = await handler(await workerPushRequest(makePushPayload(), { event: "push" }));
    expect(response.status).toBe(500);
    expect(await responseJson(response)).toEqual({ error: "internal error" });
  });

  test("HTTP handler does not call git / OpenCode", async () => {
    const queue = makeQueue();
    const handler = createWorkerFetchHandler(makeWorkerConfig(), { queue, api: pushWebhookApi() });
    const response = await handler(await workerPushRequest(makePushPayload(), { event: "push" }));
    expect(response.status).toBe(202);
    expect(queue.jobs[0]?.mode).toBe("conflict");
  });

  test("parsePushPayload requires repository and ref", () => {
    expect(() => parsePushPayload(encodeJson({ ref: "refs/heads/main" }))).toThrow("missing repository");
  });

  test("PR-disabled repo (pulls 404, repo 200) skips without failed logs (#1250)", async () => {
    const originalFetch = globalThis.fetch;
    const forgeCalls: string[] = [];
    try {
      globalThis.fetch = (async (url: RequestInfo | URL) => {
        const href = String(url);
        forgeCalls.push(href);
        if (href.includes("/pulls?state=open"))
          return new Response('{"message":"not found"}', { status: 404 });
        if (href.includes("/repos/kirmanak/jumi-config") || href.includes("/repos/kirmanak/.jumi"))
          return new Response('{"message":"not found"}', { status: 404 });
        if (href.endsWith("/repos/kirmanak/demo"))
          return Response.json({
            ...makeRepo(),
            has_pull_requests: false,
          });
        if (href.includes("/contents/")) return new Response('{"message":"not found"}', { status: 404 });
        if (href.includes("/branches/main")) return Response.json({ name: "main", protected: false });
        if (href.includes("/branch_protections/"))
          return new Response('{"message":"not found"}', { status: 404 });
        return Response.json([]);
      }) as unknown as typeof fetch;
      const api = new GiteaAPI("https://gitea.kirmanak.stream", "bot-token");
      const logs: string[] = [];
      const queue = makeQueue();
      const handler = createWorkerFetchHandler(makeWorkerConfig(), {
        queue,
        api: api as unknown as IssueApi,
        logger: (message: string) => logs.push(message),
      });
      const response = await handler(await workerPushRequest(makePushPayload(), { event: "push" }));
      expect(response.status).toBe(202);
      expect(await responseJson(response)).toEqual({ skipped: "no managed jumi PRs" });
      expect(queue.jobs).toHaveLength(0);
      expect(logs.join("\n")).not.toContain("listOpenPulls failed");
      expect(logs.join("\n")).not.toContain("open-pull lookup failed");
      expect(logs.join("\n")).not.toContain("push webhook failed");
      expect(logs.every((line) => !line.includes("failed") && !line.includes("404"))).toBe(true);
      expect(forgeCalls.some((u) => u.includes("/pulls?state=open"))).toBe(true);
      expect(forgeCalls.some((u) => u.endsWith("/repos/kirmanak/demo"))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
