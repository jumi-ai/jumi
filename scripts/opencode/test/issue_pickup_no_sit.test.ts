import { describe, expect, test } from "bun:test";
import { createBoardFetchHandler } from "../src/board.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import type { RouterSitStore } from "../src/router_sits.ts";
import type { IssueJob } from "../src/types.ts";
import { createWorkerFetchHandler } from "../src/worker_server.ts";
import {
  encodeJson,
  makeIssue,
  makeLinkedIssue,
  makePayload,
  makePR,
  makeRepo,
  makeUser,
  makeWorkerConfig,
  pushApi,
  responseJson,
  signBody,
} from "./fixtures.ts";

const giteaRepo = makeRepo();
const githubRepo = makeRepo({
  html_url: "https://github.com/kirmanak/demo",
  clone_url: "https://github.com/kirmanak/demo.git",
});

async function signedGiteaRequest(body: unknown, delivery: string, event = "issues"): Promise<Request> {
  const raw = encodeJson(body);
  return new Request("https://worker.test/webhooks/gitea", {
    method: "POST",
    body: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
    headers: {
      "content-type": "application/json",
      "x-gitea-event": event,
      "x-gitea-signature": await signBody(raw, "webhook-secret"),
      "x-gitea-delivery": delivery,
    },
  });
}

async function signedGithubRequest(
  body: unknown,
  delivery: string,
  event = "issues",
  url = "https://worker.test/webhooks/github"
): Promise<Request> {
  const raw = encodeJson(body);
  return new Request(url, {
    method: "POST",
    body: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-hub-signature-256": `sha256=${await signBody(raw, "webhook-secret")}`,
    },
  });
}

function giteaIssueBody(
  number: number,
  opts: { action?: string; assignedToBot?: boolean; absentAssignees?: boolean } = {}
): Record<string, unknown> {
  return {
    action: opts.action ?? "opened",
    issue: {
      number,
      title: "Fix the thing",
      body: "Please implement this.",
      state: "open",
      html_url: `https://gitea.kirmanak.stream/kirmanak/demo/issues/${number}`,
      user: { login: "alice" },
      updated_at: "2026-05-23T00:00:00Z",
      ...(opts.absentAssignees
        ? {}
        : opts.assignedToBot
          ? { assignee: { login: "jumi" }, assignees: [{ login: "jumi" }] }
          : { assignee: { login: "alice" }, assignees: [{ login: "alice" }] }),
    },
    repository: giteaRepo,
    sender: { login: "alice" },
  };
}

function githubIssueBody(number: number, label: unknown, pickedUp = false): Record<string, unknown> {
  return {
    action: "labeled",
    label,
    issue: {
      number,
      title: "Fix the thing",
      body: "Please implement this.",
      state: "open",
      html_url: `https://github.com/kirmanak/demo/issues/${number}`,
      user: { login: "alice" },
      assignee: null,
      assignees: [],
      labels: pickedUp ? [{ name: "jumi" }] : [],
      updated_at: "2026-05-23T00:00:00Z",
    },
    repository: githubRepo,
    sender: { login: "alice", type: "User" },
  };
}

function githubApi() {
  return {
    getRepo: async () => githubRepo,
    listOpenPulls: async () => [],
    getIssue: async (_owner: string, _repo: string, index: number) =>
      makeIssue({
        number: index,
        html_url: `https://github.com/kirmanak/demo/issues/${index}`,
        assignee: null,
        assignees: [],
        labels: [{ name: "jumi" }],
      }),
    getPR: async () => makePR(),
    getCollaboratorPermission: async () => ({ permission: "write" }),
  };
}

function giteaHandler(
  store: MemoryReviewJobStore,
  logs: string[],
  api: ReturnType<typeof pushApi> = pushApi(),
  sits: RouterSitStore = store.sits
) {
  return createWorkerFetchHandler(makeWorkerConfig(), {
    queue: { enqueue: (job: IssueJob) => store.enqueueIssue(job) },
    api,
    sits,
    logger: (message: string) => logs.push(message),
  });
}

function githubHandler(
  store: MemoryReviewJobStore,
  logs: string[],
  api: ReturnType<typeof githubApi> = githubApi(),
  sits: RouterSitStore = store.sits,
  queue: {
    enqueue: (job: IssueJob) => { key: string; queued: boolean } | Promise<{ key: string; queued: boolean }>;
  } = {
    enqueue: (job: IssueJob) => store.enqueueIssue(job),
  }
) {
  return createWorkerFetchHandler(makeWorkerConfig({ githubWebhookSecret: "webhook-secret" }), {
    queue,
    api,
    sits,
    logger: (message: string) => logs.push(message),
  });
}

function throwingSits(store: MemoryReviewJobStore, counter: { writes: number }): RouterSitStore {
  const inner = store.sits;
  return {
    migrate: () => inner.migrate(),
    remember: async () => {
      counter.writes++;
      throw new Error("sit writer down");
    },
    clear: async () => {
      counter.writes++;
      throw new Error("sit writer down");
    },
    clearIfMatch: (owner, repo, number, reason, at) => inner.clearIfMatch(owner, repo, number, reason, at),
    get: (owner, repo, number) => inner.get(owner, repo, number),
    list: () => inner.list(),
    markPullClosed: async (owner, repo, number) => {
      await inner.markPullClosed?.(owner, repo, number);
    },
    clearPullClosed: async (owner, repo, number) => {
      await inner.clearPullClosed?.(owner, repo, number);
    },
    isPullClosed: async (owner, repo, number) => (await inner.isPullClosed?.(owner, repo, number)) ?? false,
    listClosedPulls: async () => (await inner.listClosedPulls?.()) ?? [],
  };
}

type BoardRow = Record<string, unknown>;

async function boardRows(
  handler: ReturnType<typeof createBoardFetchHandler>,
  headers: HeadersInit
): Promise<BoardRow[]> {
  const response = await handler(new Request("https://board.test/api/board", { headers: new Headers(headers) }));
  expect(response.status).toBe(200);
  const body = (await response.json()) as Record<string, unknown>;
  return [
    ...((body.in_progress as BoardRow[] | undefined) ?? []),
    ...((body.needs_kick as BoardRow[] | undefined) ?? []),
    ...((body.sitting as BoardRow[] | undefined) ?? []),
  ];
}

function giteaBoard(store: MemoryReviewJobStore) {
  return createBoardFetchHandler({
    store,
    forge: "gitea",
    forgeUrl: "https://gitea.kirmanak.stream",
    getGrantNotice: () => undefined,
    logger: () => {},
  });
}

function githubBoard(store: MemoryReviewJobStore) {
  return createBoardFetchHandler({
    store,
    forge: "github",
    peerToken: "peer-secret",
    getGrantNotice: () => undefined,
    logger: () => {},
  });
}

const EDGE_HEADERS = { "X-Forwarded-User": "operator" };
const PEER_HEADERS = { Authorization: "Bearer peer-secret" };

function rowsFor(rows: BoardRow[], number: number): BoardRow[] {
  return rows.filter((row) => row.number === number && row.owner === "kirmanak" && row.repo === "demo");
}

describe("Gitea routine issue pickup skips leave the sit untouched", () => {
  test("opened with neither assignee field: 202 skip, no job, no sit, no board card", async () => {
    const store = new MemoryReviewJobStore();
    const logs: string[] = [];
    const handler = giteaHandler(store, logs);
    const response = await handler(
      await signedGiteaRequest(giteaIssueBody(9101, { absentAssignees: true }), "gitea-opened-9101")
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "not assigned to bot" });
    expect(logs).toContain("skipped not assigned to bot");
    expect(store.rows).toHaveLength(0);
    expect(await store.sits.get("kirmanak", "demo", 9101)).toBeUndefined();
    expect(rowsFor(await boardRows(giteaBoard(store), EDGE_HEADERS), 9101)).toHaveLength(0);
  });

  test("a pre-existing no-write-access sit survives with reason and timestamps", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("kirmanak", "demo", 9102, "no-write-access");
    const before = await store.sits.get("kirmanak", "demo", 9102);
    expect(before?.reason).toBe("no-write-access");
    const logs: string[] = [];
    const handler = giteaHandler(store, logs);
    const response = await handler(
      await signedGiteaRequest(giteaIssueBody(9102, { absentAssignees: true }), "gitea-opened-9102")
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "not assigned to bot" });
    expect(logs).toContain("skipped not assigned to bot");
    expect(await store.sits.get("kirmanak", "demo", 9102)).toEqual(before);
    const card = rowsFor(await boardRows(giteaBoard(store), EDGE_HEADERS), 9102);
    expect(card).toHaveLength(1);
    expect(card[0]).toMatchObject({ reason: "no-write-access" });
  });

  test("a throwing sit writer is never used on the skip", async () => {
    const store = new MemoryReviewJobStore();
    const counter = { writes: 0 };
    const logs: string[] = [];
    const handler = giteaHandler(store, logs, pushApi(), throwingSits(store, counter));
    const response = await handler(
      await signedGiteaRequest(giteaIssueBody(9103, { absentAssignees: true }), "gitea-opened-9103")
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "not assigned to bot" });
    expect(counter.writes).toBe(0);
    expect(store.rows).toHaveLength(0);
    expect(await store.sits.get("kirmanak", "demo", 9103)).toBeUndefined();
  });

  test("an authorized assignment to the bot enqueues an implement and clears the old sit", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("kirmanak", "demo", 9104, "no-write-access");
    const logs: string[] = [];
    const handler = giteaHandler(store, logs);
    const response = await handler(
      await signedGiteaRequest(
        giteaIssueBody(9104, { action: "assigned", assignedToBot: true }),
        "gitea-assigned-9104",
        "issue_assign"
      )
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ key: "implement:kirmanak/demo#9104", queued: true });
    expect(store.rows.filter((row) => row.kind === "implement" && row.issueNumber === 9104)).toHaveLength(1);
    expect(await store.sits.get("kirmanak", "demo", 9104)).toBeUndefined();
  });

  test("a bot-assigned issue from a sender without push still records its refusal sit", async () => {
    const store = new MemoryReviewJobStore();
    const logs: string[] = [];
    const api = pushApi({ getCollaboratorPermission: async () => ({ permission: "read" }) });
    const handler = giteaHandler(store, logs, api);
    const response = await handler(
      await signedGiteaRequest(
        giteaIssueBody(9105, { action: "assigned", assignedToBot: true }),
        "gitea-assigned-9105-reader"
      )
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "sender lacks write access" });
    expect(store.rows).toHaveLength(0);
    expect(await store.sits.get("kirmanak", "demo", 9105)).toMatchObject({ reason: "no-write-access" });
  });

  test("reopened with no dependents still lifts closure suppression and leaves the sit untouched", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("kirmanak", "demo", 9108, "no-write-access");
    await store.sits.markPullClosed?.("kirmanak", "demo", 9108);
    const before = await store.sits.get("kirmanak", "demo", 9108);
    const logs: string[] = [];
    const handler = giteaHandler(store, logs);
    const response = await handler(
      await signedGiteaRequest(
        giteaIssueBody(9108, { action: "reopened", absentAssignees: true }),
        "gitea-reopened-9108"
      )
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "not assigned to bot" });
    expect(store.rows).toHaveLength(0);
    expect(await store.sits.get("kirmanak", "demo", 9108)).toEqual(before);
    expect(await store.sits.isPullClosed?.("kirmanak", "demo", 9108)).toBe(false);
  });

  test("reopened wakes eligible dependents and leaves the reopened issue's own sit untouched", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("kirmanak", "demo", 9106, "no-write-access");
    await store.sits.remember("kirmanak", "demo", 9107, "no-write-access");
    const before = await store.sits.get("kirmanak", "demo", 9106);
    const logs: string[] = [];
    const api = pushApi({
      listIssueBlocks: async (_owner: string, _repo: string, index: number) =>
        index === 9106 ? [makeLinkedIssue({ number: 9107 })] : [],
      getIssue: async (_owner: string, _repo: string, index: number) => makeIssue({ number: index }),
    });
    const handler = giteaHandler(store, logs, api);
    const response = await handler(
      await signedGiteaRequest(
        giteaIssueBody(9106, { action: "reopened", absentAssignees: true }),
        "gitea-reopened-9106"
      )
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ key: "implement:kirmanak/demo#9107", queued: true });
    expect(store.rows.filter((row) => row.kind === "implement").map((row) => row.issueNumber)).toEqual([9107]);
    expect(await store.sits.get("kirmanak", "demo", 9106)).toEqual(before);
    expect(await store.sits.get("kirmanak", "demo", 9107)).toBeUndefined();
  });
});

describe("GitHub routine issue pickup skips leave the sit untouched", () => {
  test("labeled with a string other label: 202 skip, no job, no sit, no board card", async () => {
    const store = new MemoryReviewJobStore();
    const logs: string[] = [];
    const handler = githubHandler(store, logs);
    const response = await handler(await signedGithubRequest(githubIssueBody(9201, "bug"), "github-labeled-9201"));
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "labeled other label" });
    expect(logs).toContain("skipped labeled other label");
    expect(store.rows).toHaveLength(0);
    expect(await store.sits.get("kirmanak", "demo", 9201)).toBeUndefined();
    // The GitHub board is peer-bearer only; edge identity alone is refused.
    const board = githubBoard(store);
    const forged = await board(new Request("https://board.test/api/board", { headers: new Headers(EDGE_HEADERS) }));
    expect(forged.status).toBe(401);
    expect(rowsFor(await boardRows(board, PEER_HEADERS), 9201)).toHaveLength(0);

    const missing = await handler(
      await signedGithubRequest(githubIssueBody(9210, undefined), "github-labeled-9210-missing")
    );
    expect(missing.status).toBe(202);
    expect(await responseJson(missing)).toEqual({ skipped: "labeled other label" });
    expect(store.rows).toHaveLength(0);
    expect(await store.sits.get("kirmanak", "demo", 9210)).toBeUndefined();
  });

  test("a pre-existing no-write-access sit survives with reason and timestamps", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("kirmanak", "demo", 9202, "no-write-access");
    const before = await store.sits.get("kirmanak", "demo", 9202);
    const logs: string[] = [];
    const handler = githubHandler(store, logs);
    const response = await handler(
      await signedGithubRequest(githubIssueBody(9202, { name: "bug" }), "github-labeled-9202")
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "labeled other label" });
    expect(logs).toContain("skipped labeled other label");
    expect(await store.sits.get("kirmanak", "demo", 9202)).toEqual(before);
    const card = rowsFor(await boardRows(githubBoard(store), PEER_HEADERS), 9202);
    expect(card).toHaveLength(1);
    expect(card[0]).toMatchObject({ reason: "no-write-access" });
  });

  test("a throwing sit writer is never used on the skip", async () => {
    const store = new MemoryReviewJobStore();
    const counter = { writes: 0 };
    const logs: string[] = [];
    const handler = githubHandler(store, logs, githubApi(), throwingSits(store, counter));
    const response = await handler(
      await signedGithubRequest(githubIssueBody(9203, { name: "bug" }), "github-labeled-9203")
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "labeled other label" });
    expect(counter.writes).toBe(0);
    expect(store.rows).toHaveLength(0);
    expect(await store.sits.get("kirmanak", "demo", 9203)).toBeUndefined();
  });

  test("bot-sender precedence is retained over the other-label skip", async () => {
    const store = new MemoryReviewJobStore();
    const logs: string[] = [];
    const handler = githubHandler(store, logs);
    const body = githubIssueBody(9204, { name: "bug" });
    body.sender = { login: "jumi", type: "Bot" };
    const response = await handler(await signedGithubRequest(body, "github-labeled-9204-bot"));
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "sender is bot" });
    expect(store.rows).toHaveLength(0);
    expect(await store.sits.get("kirmanak", "demo", 9204)).toBeUndefined();
  });

  test("an authorized pickup-label event enqueues an implement and clears the old sit", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("kirmanak", "demo", 9205, "no-write-access");
    const logs: string[] = [];
    const handler = githubHandler(store, logs);
    const response = await handler(
      await signedGithubRequest(githubIssueBody(9205, { name: "jumi" }, true), "github-labeled-9205")
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ key: "implement:kirmanak/demo#9205", queued: true });
    expect(store.rows.filter((row) => row.kind === "implement" && row.issueNumber === 9205)).toHaveLength(1);
    expect(await store.sits.get("kirmanak", "demo", 9205)).toBeUndefined();
  });
});

describe("GitHub pull_request label skips still record a sit", () => {
  function prLabeledBody(number: number) {
    return makePayload({
      action: "labeled",
      label: { name: "other" },
      repository: githubRepo,
      sender: makeUser({ login: "alice", type: "User" }),
      pull_request: makePR({
        number,
        title: "chore(deps)",
        body: "",
        user: makeUser({ login: "renovate[bot]" }),
        labels: [{ name: "other" }],
        html_url: `https://github.com/kirmanak/demo/pull/${number}`,
        head: {
          label: "kirmanak:renovate/all-digest",
          ref: "renovate/all-digest",
          sha: "headsha",
          repo: githubRepo,
          repo_id: githubRepo.id,
        },
      }),
    });
  }

  test("records not-labeled and the board offers sit-clear", async () => {
    const store = new MemoryReviewJobStore();
    const jobs: IssueJob[] = [];
    const logs: string[] = [];
    const handler = githubHandler(store, logs, githubApi(), store.sits, {
      enqueue: (job: IssueJob) => {
        jobs.push(job);
        return { key: `kirmanak/demo#${job.issueNumber}`, queued: true };
      },
    });
    const response = await handler(
      await signedGithubRequest(prLabeledBody(9206), "github-pr-labeled-9206", "pull_request")
    );
    expect(response.status).toBe(202);
    expect(await responseJson(response)).toEqual({ skipped: "labeled other label" });
    expect(jobs).toHaveLength(0);
    expect(await store.sits.get("kirmanak", "demo", 9206)).toMatchObject({ reason: "not-labeled" });
    const card = rowsFor(await boardRows(githubBoard(store), PEER_HEADERS), 9206);
    expect(card).toHaveLength(1);
    expect(card[0]).toMatchObject({ reason: "not-labeled", kick: { kick: "sit-clear" } });
  });

  test("a failing sit write on the PR path still returns 503 for redelivery", async () => {
    const store = new MemoryReviewJobStore();
    const counter = { writes: 0 };
    const logs: string[] = [];
    const handler = githubHandler(store, logs, githubApi(), throwingSits(store, counter), {
      enqueue: () => ({ key: "unused", queued: true }),
    });
    const response = await handler(
      await signedGithubRequest(prLabeledBody(9207), "github-pr-labeled-9207", "pull_request")
    );
    expect(response.status).toBe(503);
    expect(await responseJson(response)).toEqual({ error: "queue unavailable" });
    expect(counter.writes).toBeGreaterThan(0);
    expect(await store.sits.get("kirmanak", "demo", 9207)).toBeUndefined();
  });
});
