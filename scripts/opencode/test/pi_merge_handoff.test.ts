import { describe, expect, test } from "bun:test";
import { forgeRequestError } from "../src/forge_errors.ts";
import { githubWebhookPolicy, handleGithubWebhookEvent } from "../src/github_webhook.ts";
import { wrapJumiPrBody } from "../src/implement.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { encodeJson, makePayload, makePR, makeRepo, makeUser } from "./fixtures.ts";

const githubRepo = makeRepo({
  html_url: "https://github.com/kirmanak/demo",
  clone_url: "https://github.com/kirmanak/demo.git",
});

const BOT = "jumi";

function policy() {
  return githubWebhookPolicy({
    webhookSecret: "webhook-secret",
    maxWebhookBytes: 1_048_576,
    allowedOrgs: ["kirmanak"],
    allowedRepos: [],
    botUsername: BOT,
  });
}

function livePull(overrides: Record<string, unknown> = {}) {
  const inner = "Refs #1297\n\nRemaining:\n- offline fixture alpha\n- offline fixture beta\n\n_Jumi · pi · test-model_";
  return {
    number: 1298,
    title: "Implement 1297",
    body: wrapJumiPrBody(inner),
    state: "closed",
    html_url: "https://github.com/kirmanak/demo/pull/1298",
    user: { login: BOT },
    head: {
      ref: "jumi/issue-1297-deferred-fixtures",
      sha: "headsha",
      repo: { full_name: "kirmanak/demo" },
    },
    base: { ref: "main", sha: "basesha" },
    merged: true,
    created_at: "2026-05-23T00:00:00Z",
    updated_at: "2026-05-23T00:00:00Z",
    ...overrides,
  };
}

function liveIssue(overrides: Record<string, unknown> = {}) {
  return {
    number: 1297,
    title: "Source issue",
    body: "Do the thing.",
    state: "open",
    html_url: "https://github.com/kirmanak/demo/issues/1297",
    user: { login: "alice" },
    assignee: null,
    assignees: [],
    updated_at: "2026-05-23T00:00:00Z",
    created_at: "2026-05-23T00:00:00Z",
    labels: [{ name: "jumi" }],
    ...overrides,
  };
}

function closedPayload() {
  return encodeJson(
    makePayload({
      action: "closed",
      repository: githubRepo,
      pull_request: makePR({
        number: 1298,
        title: "Implement 1297",
        body: "",
        state: "closed",
        merged: true,
        user: makeUser({ login: BOT, type: "Bot" }),
        html_url: "https://github.com/kirmanak/demo/pull/1298",
        head: {
          label: "kirmanak:jumi/issue-1297-deferred-fixtures",
          ref: "jumi/issue-1297-deferred-fixtures",
          sha: "headsha",
          repo: githubRepo,
          repo_id: githubRepo.id,
        },
      }),
    })
  );
}

type FakeApi = {
  getPR: (owner: string, repo: string, n: number) => Promise<unknown>;
  getIssue: (owner: string, repo: string, n: number) => Promise<unknown>;
  listIssueComments: (owner: string, repo: string, n: number) => Promise<unknown[]>;
  createIssueComment: (owner: string, repo: string, n: number, body: string) => Promise<unknown>;
  listOpenPulls: () => Promise<unknown[]>;
  listIssueBlocks: () => Promise<unknown[]>;
  listRepoIssues: () => Promise<unknown[]>;
  getRepo: () => Promise<unknown>;
  getCollaboratorPermission: () => Promise<unknown>;
};

function fakeApi(opts: {
  pr?: unknown;
  prError?: unknown;
  issue?: unknown;
  issueError?: unknown;
  comments?: unknown[];
  commentsError?: unknown;
  created: unknown[];
  createError?: unknown;
  createAndThrowOnce?: boolean;
}): FakeApi & { calls: { created: unknown[] } } {
  const comments = opts.comments ?? [];
  const created = opts.created;
  const prCalls = 0;
  void prCalls;
  return {
    calls: { created },
    getPR: async () => {
      if (opts.prError) throw opts.prError;
      return opts.pr ?? livePull();
    },
    getIssue: async () => {
      if (opts.issueError) throw opts.issueError;
      return opts.issue ?? liveIssue();
    },
    listIssueComments: async () => {
      if (opts.commentsError) throw opts.commentsError;
      return [...comments, ...created] as unknown[];
    },
    createIssueComment: async (_o: string, _r: string, _n: number, body: string) => {
      const comment = {
        id: 100 + created.length,
        body,
        user: { login: BOT },
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
      };
      if (opts.createAndThrowOnce && created.length === 0) {
        created.push(comment);
        throw opts.createError ?? new Error("lost response");
      }
      if (opts.createError) throw opts.createError;
      created.push(comment);
      return comment;
    },
    listOpenPulls: async () => [],
    listIssueBlocks: async () => [],
    listRepoIssues: async () => [],
    getRepo: async () => githubRepo,
    getCollaboratorPermission: async () => ({ permission: "write" }),
  };
}

async function handleWith(api: FakeApi, rawBody = closedPayload(), delivery = `d-${Math.random()}`) {
  const store = new MemoryReviewJobStore();
  const workerJobs: unknown[] = [];
  const logs: string[] = [];
  const deps = {
    review: store,
    worker: {
      queue: {
        enqueue: (job: never) => {
          workerJobs.push(job);
          return store.enqueueIssue(job as never) as never;
        },
      },
      api: api as never,
      logger: (m: string) => logs.push(m),
    },
    logger: (m: string) => logs.push(m),
  };
  const response = await handleGithubWebhookEvent(rawBody, "pull_request", delivery, policy(), deps as never);
  return { response, store, workerJobs, logs, api };
}

describe("pi merge handoff", () => {
  test("#1298-like merge delivered twice leaves one linked comment and queues no implementation", async () => {
    const created: unknown[] = [];
    const api = fakeApi({ created });
    const first = await handleWith(api, closedPayload(), "delivery-1");
    expect(first.response.status).toBe(202);
    expect(created).toHaveLength(1);
    const body = (created[0] as { body: string }).body;
    expect(body).toContain("https://github.com/kirmanak/demo/pull/1298");
    expect(body).toContain("offline fixture alpha");
    expect(body).toContain("offline fixture beta");
    expect(body).toContain("jumi-pi-merge-handoff:kirmanak/demo#1298");
    expect(first.workerJobs).toHaveLength(0);
    expect(first.store.rows).toHaveLength(0);

    const second = await handleWith(api, closedPayload(), "delivery-2");
    expect(second.response.status).toBe(202);
    expect(created).toHaveLength(1);
    expect(second.workerJobs).toHaveLength(0);
  });

  test("bare reference asks for disposition", async () => {
    const created: unknown[] = [];
    const inner = "Refs #1297\n\n_Jumi · pi · test-model_";
    const api = fakeApi({ pr: livePull({ body: wrapJumiPrBody(inner) }), created });
    const out = await handleWith(api, closedPayload(), "bare-1");
    expect(out.response.status).toBe(202);
    expect(created).toHaveLength(1);
    const body = (created[0] as { body: string }).body;
    expect(body).toContain("Refs #1297");
    expect(body.toLowerCase()).toContain("follow-up");
  });

  test("unmerged close produces no comment", async () => {
    const created: unknown[] = [];
    const api = fakeApi({ pr: livePull({ merged: false }), created });
    const out = await handleWith(api, closedPayload(), "unmerged-1");
    expect(out.response.status).toBe(202);
    expect(created).toHaveLength(0);
  });

  test("normal closer produces no comment", async () => {
    const created: unknown[] = [];
    const inner = "Fixes #1297\n\nRemaining:\n- offline fixture alpha\n\n_Jumi · pi · test-model_";
    const api = fakeApi({ pr: livePull({ body: wrapJumiPrBody(inner) }), created });
    const out = await handleWith(api, closedPayload(), "closer-1");
    expect(out.response.status).toBe(202);
    expect(created).toHaveLength(0);
  });

  test("missing pickup evidence produces no comment", async () => {
    const created: unknown[] = [];
    const api = fakeApi({ issue: liveIssue({ labels: [] }), created });
    const out = await handleWith(api, closedPayload(), "pickup-1");
    expect(out.response.status).toBe(202);
    expect(created).toHaveLength(0);
  });

  test("lookup failure retries, then redelivery posts once", async () => {
    const created: unknown[] = [];
    const base = livePull();
    let failPr = true;
    const api = fakeApi({ created });
    api.getPR = (async () => {
      if (failPr)
        throw forgeRequestError({
          service: "GitHub API",
          method: "GET",
          url: "https://api.github.com/x",
          status: 500,
          body: "boom",
        });
      return base;
    }) as never;
    const first = await handleWith(api, closedPayload(), "lookup-1");
    expect(first.response.status).toBe(503);
    expect(created).toHaveLength(0);
    failPr = false;
    const second = await handleWith(api, closedPayload(), "lookup-2");
    expect(second.response.status).toBe(202);
    expect(created).toHaveLength(1);
  });

  test("lost create response leaves one comment total after redelivery", async () => {
    const created: unknown[] = [];
    const api = fakeApi({ created, createAndThrowOnce: true });
    const first = await handleWith(api, closedPayload(), "lost-1");
    expect(first.response.status).toBe(503);
    expect(created).toHaveLength(1);
    const second = await handleWith(api, closedPayload(), "lost-2");
    expect(second.response.status).toBe(202);
    expect(created).toHaveLength(1);
  });

  test("post-merge checks qualify and are quoted", async () => {
    const created: unknown[] = [];
    const inner = "Refs #1297\n\nPost-merge checks:\n- offline pg check\n\n_Jumi · pi · test-model_";
    const api = fakeApi({ pr: livePull({ body: wrapJumiPrBody(inner) }), created });
    const out = await handleWith(api, closedPayload(), "postmerge-1");
    expect(out.response.status).toBe(202);
    expect(created).toHaveLength(1);
    expect((created[0] as { body: string }).body).toContain("offline pg check");
  });

  test("bot author match is case-insensitive", async () => {
    const created: unknown[] = [];
    const api = fakeApi({ pr: livePull({ user: { login: "JUMI" } }), created });
    const out = await handleWith(api, closedPayload(), "case-1");
    expect(out.response.status).toBe(202);
    expect(created).toHaveLength(1);
  });

  test("fork head and missing runner footer produce no comment", async () => {
    const forked = livePull({
      head: { ref: "jumi/issue-1297-x", sha: "headsha", repo: { full_name: "other/demo" } },
    });
    const outFork = await handleWith(fakeApi({ pr: forked, created: [] }), closedPayload(), "fork-1");
    expect(outFork.response.status).toBe(202);
    expect((outFork.api as unknown as { calls: { created: unknown[] } }).calls.created).toHaveLength(0);
    const noFooter = livePull({ body: wrapJumiPrBody("Refs #1297") });
    const created: unknown[] = [];
    const outNoFooter = await handleWith(fakeApi({ pr: noFooter, created }), closedPayload(), "footer-1");
    expect(outNoFooter.response.status).toBe(202);
    expect(created).toHaveLength(0);
  });

  test("non-Pi runner footer produces no comment", async () => {
    const created: unknown[] = [];
    const inner = "Refs #1297\n\nRemaining:\n- offline fixture alpha\n\n_Jumi · opencode · test-model_";
    const api = fakeApi({ pr: livePull({ body: wrapJumiPrBody(inner) }), created });
    const out = await handleWith(api, closedPayload(), "nonpi-1");
    expect(out.response.status).toBe(202);
    expect(created).toHaveLength(0);
  });

  test("null body is empty and produces no comment", async () => {
    const created: unknown[] = [];
    const api = fakeApi({ pr: livePull({ body: null }), created });
    const out = await handleWith(api, closedPayload(), "nullbody-1");
    expect(out.response.status).toBe(202);
    expect(created).toHaveLength(0);
  });
});
