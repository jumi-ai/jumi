import { describe, expect, test } from "bun:test";
import { handleGithubWebhookEvent } from "../src/github_webhook.ts";
import {
  checkPiReviewRequestTrust,
  decidePiReviewRequest,
  handlePiReviewRequest,
  parsePiReviewRequestBody,
  piReviewRequestIdempotencyKey,
} from "../src/pi_review_request.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { encodeJson, makeComment, makeJob, makePR, makeRepo, makeUser, signBody } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";

const BOT = "kirmanak-jumi[bot]";
const OWNER = "kirmanak";
const REPO = "demo";
const PR = 127;
const HEAD = "abc123def456abc123def456abc123def456abcd";

function failureBody(prNumber: number, head: string): string {
  return `<!-- jumi-review:${OWNER}/${REPO}#${prNumber} -->\n### Jumi review\n\nReviewed commit: \`${head}\`\n\nblocking\n\n<!-- jumi-check: failure; 1 blocking -->\n\n_Jumi \u00b7 pi \u00b7 pi-go-spark_`;
}

async function seedFailed(
  store: MemoryReviewJobStore,
  prNumber = PR,
  headSha = HEAD,
  reason = "boom"
): Promise<number> {
  await store.enqueue(makeJob({ delivery: "d-1", owner: OWNER, repo: REPO, prNumber, headSha }));
  const leased = await store.lease("worker", 60_000);
  if (!leased) throw new Error("expected leased");
  await store.saveResult(leased.id, "worker", { kind: "error", error: reason });
  await store.markPublished(leased.id, "worker", { state: "failed", reason });
  return leased.id;
}

function openPr(overrides: Record<string, unknown> = {}) {
  const repo = makeRepo({
    name: REPO,
    full_name: `${OWNER}/${REPO}`,
    html_url: `https://github.com/${OWNER}/${REPO}`,
    clone_url: `https://github.com/${OWNER}/${REPO}.git`,
  });
  return makePR({
    number: PR,
    state: "open",
    user: makeUser({ login: BOT }),
    labels: [{ name: "jumi" }],
    head: { label: `${OWNER}:feature`, ref: "feature", sha: HEAD, repo, repo_id: 10 },
    base: { label: `${OWNER}:main`, ref: "main", sha: "basesha", repo, repo_id: 10 },
    ...overrides,
  });
}

function greenCiApi(extra: Record<string, unknown> = {}) {
  return {
    getRepo: async () =>
      makeRepo({
        name: REPO,
        full_name: `${OWNER}/${REPO}`,
        default_branch: "main",
        html_url: `https://github.com/${OWNER}/${REPO}`,
        clone_url: `https://github.com/${OWNER}/${REPO}.git`,
      }),
    getRepoFile: async () => ({ found: false }),
    getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
    listCommitStatuses: async () => [{ context: "build", state: "success" as const }],
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
    getActionJobLogs: async () => "",
    listPullReviews: async () => [],
    ...extra,
  };
}

describe("parsePiReviewRequestBody", () => {
  test("ordinary discussion is not a request", () => {
    expect(parsePiReviewRequestBody("please fix").requested).toBe(false);
    expect(parsePiReviewRequestBody("").requested).toBe(false);
    expect(parsePiReviewRequestBody(null).requested).toBe(false);
    expect(parsePiReviewRequestBody("/review").requested).toBe(false);
    expect(parsePiReviewRequestBody("/review   \n   ").requested).toBe(false);
    expect(parsePiReviewRequestBody("hello\n/review\nclarify").requested).toBe(false);
    expect(parsePiReviewRequestBody("/reviews\nclarify").requested).toBe(false);
  });

  test("standalone first line with clarification is a request", () => {
    const parsed = parsePiReviewRequestBody("/review\nthe risk is accepted because X");
    expect(parsed.requested).toBe(true);
    expect(parsed.clarification).toBe("the risk is accepted because X");
    expect(parsePiReviewRequestBody("  /review  \n  clarify  ").requested).toBe(true);
  });
});

describe("checkPiReviewRequestTrust", () => {
  test("configured list admits only listed logins", async () => {
    const ok = await checkPiReviewRequestTrust({
      api: undefined,
      owner: OWNER,
      repo: REPO,
      senderLogin: "alice",
      botUsername: BOT,
      effectiveTrusted: ["alice"],
      effectiveIgnore: [],
    });
    expect(ok.ok).toBe(true);
    const denied = await checkPiReviewRequestTrust({
      api: undefined,
      owner: OWNER,
      repo: REPO,
      senderLogin: "mallory",
      botUsername: BOT,
      effectiveTrusted: ["alice"],
      effectiveIgnore: [],
    });
    expect(denied.ok).toBe(false);
  });

  test("effective empty denies all", async () => {
    const denied = await checkPiReviewRequestTrust({
      api: { getCollaboratorPermission: async () => ({ permission: "write" }) },
      owner: OWNER,
      repo: REPO,
      senderLogin: "alice",
      botUsername: BOT,
      effectiveTrusted: [],
      effectiveIgnore: [],
    });
    expect(denied.ok).toBe(false);
  });

  test("unset requires write access; Jumi and ignored never trigger", async () => {
    const writeApi = { getCollaboratorPermission: async () => ({ permission: "write" }) };
    const readApi = { getCollaboratorPermission: async () => ({ permission: "read" }) };
    expect(
      (
        await checkPiReviewRequestTrust({
          api: writeApi,
          owner: OWNER,
          repo: REPO,
          senderLogin: "alice",
          botUsername: BOT,
          effectiveTrusted: undefined,
          effectiveIgnore: [],
        })
      ).ok
    ).toBe(true);
    expect(
      (
        await checkPiReviewRequestTrust({
          api: readApi,
          owner: OWNER,
          repo: REPO,
          senderLogin: "alice",
          botUsername: BOT,
          effectiveTrusted: undefined,
          effectiveIgnore: [],
        })
      ).ok
    ).toBe(false);
    expect(
      (
        await checkPiReviewRequestTrust({
          api: writeApi,
          owner: OWNER,
          repo: REPO,
          senderLogin: BOT,
          botUsername: BOT,
          effectiveTrusted: ["alice", BOT],
          effectiveIgnore: [],
        })
      ).ok
    ).toBe(false);
    expect(
      (
        await checkPiReviewRequestTrust({
          api: writeApi,
          owner: OWNER,
          repo: REPO,
          senderLogin: "alice",
          botUsername: BOT,
          effectiveTrusted: ["alice"],
          effectiveIgnore: ["alice"],
        })
      ).ok
    ).toBe(false);
  });

  test("authorized driver bot qualifies via the trusted list", async () => {
    const ok = await checkPiReviewRequestTrust({
      api: undefined,
      owner: OWNER,
      repo: REPO,
      senderLogin: "filer[bot]",
      botUsername: BOT,
      effectiveTrusted: ["filer[bot]"],
      effectiveIgnore: [],
    });
    expect(ok.ok).toBe(true);
  });

  test("unverifiable trust denies", async () => {
    const denied = await checkPiReviewRequestTrust({
      api: undefined,
      owner: OWNER,
      repo: REPO,
      senderLogin: "alice",
      botUsername: BOT,
      effectiveTrusted: undefined,
      effectiveIgnore: [],
    });
    expect(denied.ok).toBe(false);
  });
});

describe("decidePiReviewRequest", () => {
  async function eligibleSetup(store: MemoryReviewJobStore, overrides: Record<string, unknown> = {}) {
    await seedFailed(store);
    const requestCreated = "2026-05-24T00:00:00Z";
    const failureCreated = "2026-05-23T00:00:00Z";
    const requestBody = "/review\nthe risk is accepted because X";
    const comments = [
      {
        id: 900,
        body: failureBody(PR, HEAD),
        user: { login: BOT },
        created_at: failureCreated,
      },
      { id: 901, body: requestBody, user: { login: "alice" }, created_at: requestCreated },
    ];
    const api = {
      ...greenCiApi(),
      getPR: async () => openPr(),
      listIssueComments: async () => comments,
      ...(overrides as Record<string, unknown>),
    };
    return { api, requestBody, requestCreated };
  }

  test("eligible request admits with the ledger kick reason", async () => {
    const store = new MemoryReviewJobStore();
    const { api, requestBody, requestCreated } = await eligibleSetup(store);
    const decision = await decidePiReviewRequest({
      api: api as never,
      store: store as never,
      policy: { botUsername: BOT, trustedSenderLogins: ["alice"], followupIgnoreLogins: [], harnessMode: "pi" },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      commentId: 901,
      commentBody: requestBody,
      commentAuthor: "alice",
      commentCreatedAt: requestCreated,
      senderLogin: "alice",
      defaultBranch: "main",
      home: "/tmp",
      log: () => undefined,
    });
    expect(decision.admitted).toBe(true);
    expect(decision.reason).toBe("boom");
  });

  test("ordinary comment is not a request", async () => {
    const store = new MemoryReviewJobStore();
    const decision = await decidePiReviewRequest({
      api: {} as never,
      store: store as never,
      policy: { botUsername: BOT, harnessMode: "pi" },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      commentId: 1,
      commentBody: "ordinary discussion",
      commentAuthor: "alice",
      commentCreatedAt: "2026-05-24T00:00:00Z",
      senderLogin: "alice",
    });
    expect(decision.admitted).toBe(false);
    expect(decision.reason).toBe("not a review request");
  });

  test("denied trust does not admit", async () => {
    const store = new MemoryReviewJobStore();
    const { api, requestBody, requestCreated } = await eligibleSetup(store);
    const decision = await decidePiReviewRequest({
      api: api as never,
      store: store as never,
      policy: { botUsername: BOT, trustedSenderLogins: ["bob"], followupIgnoreLogins: [], harnessMode: "pi" },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      commentId: 901,
      commentBody: requestBody,
      commentAuthor: "alice",
      commentCreatedAt: requestCreated,
      senderLogin: "alice",
      defaultBranch: "main",
      home: "/tmp",
      log: () => undefined,
    });
    expect(decision.admitted).toBe(false);
    expect(decision.reason).toContain("trusted");
  });

  test("unreadable trust does not admit", async () => {
    const store = new MemoryReviewJobStore();
    await seedFailed(store);
    const api = {
      ...greenCiApi({
        getCollaboratorPermission: async () => {
          throw new Error("boom");
        },
      }),
      getPR: async () => openPr(),
      listIssueComments: async () => [
        { id: 900, body: failureBody(PR, HEAD), user: { login: BOT }, created_at: "2026-05-23T00:00:00Z" },
        { id: 901, body: "/review\nclarify", user: { login: "alice" }, created_at: "2026-05-24T00:00:00Z" },
      ],
    };
    const decision = await decidePiReviewRequest({
      api: api as never,
      store: store as never,
      policy: { botUsername: BOT, trustedSenderLogins: undefined, followupIgnoreLogins: [], harnessMode: "pi" },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      commentId: 901,
      commentBody: "/review\nclarify",
      commentAuthor: "alice",
      commentCreatedAt: "2026-05-24T00:00:00Z",
      senderLogin: "alice",
      defaultBranch: "main",
      home: "/tmp",
      log: () => undefined,
    });
    expect(decision.admitted).toBe(false);
  });

  test("non-green CI does not admit", async () => {
    const store = new MemoryReviewJobStore();
    const { api, requestBody, requestCreated } = await eligibleSetup(store);
    const redApi = {
      ...api,
      listCommitStatuses: async () => [{ context: "build", state: "failure" as const }],
    };
    const decision = await decidePiReviewRequest({
      api: redApi as never,
      store: store as never,
      policy: { botUsername: BOT, trustedSenderLogins: ["alice"], followupIgnoreLogins: [], harnessMode: "pi" },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      commentId: 901,
      commentBody: requestBody,
      commentAuthor: "alice",
      commentCreatedAt: requestCreated,
      senderLogin: "alice",
      defaultBranch: "main",
      home: "/tmp",
      log: () => undefined,
    });
    expect(decision.admitted).toBe(false);
    expect(decision.reason).toMatch(/CI|failed/i);
  });

  test("closed PR does not admit", async () => {
    const store = new MemoryReviewJobStore();
    const { api, requestBody, requestCreated } = await eligibleSetup(store);
    const closedApi = { ...api, getPR: async () => ({ ...openPr(), state: "closed" as const }) };
    const decision = await decidePiReviewRequest({
      api: closedApi as never,
      store: store as never,
      policy: { botUsername: BOT, trustedSenderLogins: ["alice"], followupIgnoreLogins: [], harnessMode: "pi" },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      commentId: 901,
      commentBody: requestBody,
      commentAuthor: "alice",
      commentCreatedAt: requestCreated,
      senderLogin: "alice",
      defaultBranch: "main",
      home: "/tmp",
      log: () => undefined,
    });
    expect(decision.admitted).toBe(false);
    expect(decision.reason).toContain("not open");
  });

  test("identity mismatch does not admit", async () => {
    const store = new MemoryReviewJobStore();
    const { api, requestBody, requestCreated } = await eligibleSetup(store);
    const decision = await decidePiReviewRequest({
      api: api as never,
      store: store as never,
      policy: {
        botUsername: BOT,
        trustedSenderLogins: ["alice", "mallory"],
        followupIgnoreLogins: [],
        harnessMode: "pi",
      },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      commentId: 901,
      commentBody: requestBody,
      commentAuthor: "alice",
      commentCreatedAt: requestCreated,
      senderLogin: "mallory",
      defaultBranch: "main",
      home: "/tmp",
      log: () => undefined,
    });
    expect(decision.admitted).toBe(false);
    expect(decision.reason).toContain("identity");
  });
});

describe("handlePiReviewRequest idempotency", () => {
  async function setup(store: MemoryReviewJobStore) {
    await seedFailed(store);
    const comments = [
      { id: 900, body: failureBody(PR, HEAD), user: { login: BOT }, created_at: "2026-05-23T00:00:00Z" },
      { id: 901, body: "/review\naccept risk", user: { login: "alice" }, created_at: "2026-05-24T00:00:00Z" },
    ];
    const api = {
      ...greenCiApi(),
      getPR: async () => openPr(),
      listIssueComments: async () => comments,
    };
    const input = {
      api: api as never,
      store: store as never,
      policy: { botUsername: BOT, trustedSenderLogins: ["alice"], followupIgnoreLogins: [], harnessMode: "pi" },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      commentId: 901,
      commentBody: "/review\naccept risk",
      commentAuthor: "alice",
      commentCreatedAt: "2026-05-24T00:00:00Z",
      senderLogin: "alice",
      defaultBranch: "main",
      delivery: "delivery-1",
      home: "/tmp",
      log: () => undefined,
    };
    return { api, input, comments };
  }

  test("replay after completion declines without a second row", async () => {
    const store = new MemoryReviewJobStore();
    const { input } = await setup(store);
    const first = await handlePiReviewRequest(input);
    expect(first.handled).toBe(true);
    expect((first as { admitted: boolean }).admitted).toBe(true);
    const queued = await store.lease("completer", 60_000);
    expect(queued).toBeDefined();
    if (queued) {
      await store.saveResult(queued.id, "completer", { kind: "error", error: "boom" });
      await store.markPublished(queued.id, "completer", { state: "failed", reason: "boom" });
    }
    const rowsAfterFirst = store.rows.filter((r) => r.prNumber === PR && r.headSha === HEAD).length;
    const second = await handlePiReviewRequest({ ...input, delivery: "delivery-2" });
    expect(second.handled).toBe(true);
    expect((second as { admitted: boolean }).admitted).toBe(false);
    expect((second as { reason: string }).reason).toBe("already requested");
    const rowsAfterSecond = store.rows.filter((r) => r.prNumber === PR && r.headSha === HEAD).length;
    expect(rowsAfterSecond).toBe(rowsAfterFirst);
  });

  test("concurrent requests yield one review", async () => {
    const store = new MemoryReviewJobStore();
    const { input } = await setup(store);
    const [a, b] = await Promise.all([
      handlePiReviewRequest({ ...input, delivery: "delivery-a" }),
      handlePiReviewRequest({ ...input, delivery: "delivery-b" }),
    ]);
    const admitted = [a, b].filter((r) => (r as { admitted: boolean }).admitted);
    expect(admitted.length).toBe(1);
    expect(store.rows.filter((r) => r.prNumber === PR && r.headSha === HEAD && r.state === "queued").length).toBe(1);
  });

  test("head change before publication denies the stale head", async () => {
    const store = new MemoryReviewJobStore();
    const { api } = await setup(store);
    const movedApi = {
      ...api,
      getPR: async () => ({ ...openPr(), head: { ...(openPr().head as object), sha: "newhead".padEnd(40, "0") } }),
    };
    const decision = await decidePiReviewRequest({
      api: movedApi as never,
      store: store as never,
      policy: { botUsername: BOT, trustedSenderLogins: ["alice"], followupIgnoreLogins: [], harnessMode: "pi" },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      commentId: 901,
      commentBody: "/review\naccept risk",
      commentAuthor: "alice",
      commentCreatedAt: "2026-05-24T00:00:00Z",
      senderLogin: "alice",
      defaultBranch: "main",
      home: "/tmp",
      log: () => undefined,
    });
    expect(decision.admitted).toBe(false);
  });

  test("head change between decide and enqueue does not transfer the request", async () => {
    const store = new MemoryReviewJobStore();
    const NEW_HEAD = "newhead".padEnd(40, "0");
    // Seed the new head first so the live head's terminal stays the latest
    // per-PR row returned by `listTerminalReviews` (latest-per-PR window);
    // `requeueKick` still finds the new head's same-kick terminal by SHA.
    await seedFailed(store, PR, NEW_HEAD, "boom");
    await seedFailed(store, PR, HEAD, "boom");
    const comments = [
      { id: 900, body: failureBody(PR, HEAD), user: { login: BOT }, created_at: "2026-05-23T00:00:00Z" },
      { id: 901, body: "/review\naccept risk", user: { login: "alice" }, created_at: "2026-05-24T00:00:00Z" },
    ];
    let calls = 0;
    const api = {
      ...greenCiApi(),
      // First read (decide time) sees HEAD; every later read sees NEW_HEAD,
      // simulating a push landing in the decide-to-enqueue window. Both
      // heads share the same kick reason so only the decided-head pin
      // refuses the transfer.
      getPR: async () => {
        calls += 1;
        const sha = calls <= 1 ? HEAD : NEW_HEAD;
        return { ...openPr(), head: { ...(openPr().head as object), sha } };
      },
      listIssueComments: async () => comments,
    };
    const result = await handlePiReviewRequest({
      api: api as never,
      store: store as never,
      policy: { botUsername: BOT, trustedSenderLogins: ["alice"], followupIgnoreLogins: [], harnessMode: "pi" },
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      commentId: 901,
      commentBody: "/review\naccept risk",
      commentAuthor: "alice",
      commentCreatedAt: "2026-05-24T00:00:00Z",
      senderLogin: "alice",
      defaultBranch: "main",
      delivery: "delivery-moved",
      home: "/tmp",
      log: () => undefined,
    });
    expect(result.handled).toBe(true);
    expect((result as { admitted: boolean }).admitted).toBe(false);
    expect((result as { reason: string }).reason).toBe("head moved");
    expect(store.rows.filter((r) => r.prNumber === PR && r.headSha === NEW_HEAD && r.state === "queued").length).toBe(
      0
    );
  });

  test("idempotency key is stable per PR and SHA", () => {
    expect(piReviewRequestIdempotencyKey(OWNER, REPO, PR, HEAD)).toBe(
      piReviewRequestIdempotencyKey(OWNER, REPO, PR, HEAD)
    );
    expect(piReviewRequestIdempotencyKey(OWNER, REPO, PR, HEAD)).not.toBe(
      piReviewRequestIdempotencyKey(OWNER, REPO, PR, `${HEAD}0`)
    );
  });
});

describe("github comment dispatch", () => {
  async function _signedGithubRequest(body: unknown, event = "issue_comment", delivery = `delivery-${Math.random()}`) {
    const raw = encodeJson(body);
    const signature = await signBody(raw, "webhook-secret");
    const headers = new Headers();
    headers.set("content-type", "application/json");
    headers.set("x-hub-signature-256", `sha256=${signature}`);
    headers.set("x-github-event", event);
    headers.set("x-github-delivery", delivery);
    return new Request("https://reviewer.test/webhooks/github", {
      method: "POST",
      body: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
      headers,
    });
  }

  function githubRepo() {
    return makeRepo({
      name: REPO,
      full_name: `${OWNER}/${REPO}`,
      default_branch: "main",
      html_url: `https://github.com/${OWNER}/${REPO}`,
      clone_url: `https://github.com/${OWNER}/${REPO}.git`,
    });
  }

  async function dispatchWith(body: unknown, store: MemoryReviewJobStore, apiOverrides: Record<string, unknown> = {}) {
    const { githubWebhookPolicy } = await import("../src/github_webhook.ts");
    const fetched = openPr();
    const api = {
      getRepo: async () => githubRepo(),
      getRepoFile: async () => ({ found: false }),
      getIssue: async () => ({
        number: PR,
        state: "open" as const,
        title: "t",
        body: "",
        html_url: "",
        user: makeUser(),
      }),
      getPR: async () => fetched,
      listIssueComments: async () => [
        { id: 900, body: failureBody(PR, HEAD), user: makeUser({ login: BOT }), created_at: "2026-05-23T00:00:00Z" },
        {
          id: 901,
          body: "/review\naccept risk",
          user: makeUser({ login: "alice" }),
          created_at: "2026-05-24T00:00:00Z",
        },
      ],
      listPullReviews: async () => [],
      listCommitStatuses: async () => [{ context: "build", state: "success" as const }],
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
      getActionJobLogs: async () => "",
      getCollaboratorPermission: async (_o: string, _r: string, login: string) => {
        if (login.toLowerCase() === "alice") return { permission: "write" };
        return { permission: "none" };
      },
      listOpenPulls: async () => [],
      ...apiOverrides,
    };
    const policy = githubWebhookPolicy({
      webhookSecret: "webhook-secret",
      maxWebhookBytes: 1_048_576,
      allowedOrgs: [OWNER],
      allowedRepos: [],
      botUsername: BOT,
    });
    const workerJobs: Array<Record<string, unknown>> = [];
    const deps = {
      review: store,
      worker: {
        queue: {
          enqueue: (job: never) => {
            workerJobs.push(job as never);
            return { key: "w", queued: true };
          },
        },
        api: api as never,
      },
      getPR: (async () => fetched) as never,
      ciApi: api as never,
      ciHome: "/tmp",
      logger: () => undefined,
    };
    const response = await handleGithubWebhookEvent(
      encodeJson(body),
      "issue_comment",
      `delivery-${Math.random()}`,
      policy as never,
      deps as never
    );
    return { response, api, workerJobs };
  }

  function reviewPayload(commentBody: string, sender = "alice", commentId = 901) {
    return {
      action: "created",
      comment: makeComment({
        id: commentId,
        body: commentBody,
        user: makeUser({ login: "alice" }),
        created_at: "2026-05-24T00:00:00Z",
        updated_at: "2026-05-24T00:00:00Z",
      }),
      issue: {
        number: PR,
        title: "Fix",
        body: "Fixes #12",
        state: "open",
        html_url: `https://github.com/${OWNER}/${REPO}/pull/${PR}`,
        user: makeUser({ login: BOT }),
        pull_request: {
          url: `https://api.github.com/repos/${OWNER}/${REPO}/pulls/${PR}`,
          html_url: `https://github.com/${OWNER}/${REPO}/pull/${PR}`,
        },
      },
      repository: { ...githubRepo(), full_name: `${OWNER}/${REPO}`, default_branch: "main" },
      sender: makeUser({ login: sender, type: "User" }),
    };
  }

  test("eligible request yields one Pi review on the unchanged SHA", async () => {
    await withEnv({ JUMI_HARNESS_MODE: "pi" }, async () => {
      const store = new MemoryReviewJobStore();
      await seedFailed(store);
      const { response, workerJobs } = await dispatchWith(reviewPayload("/review\naccept risk"), store);
      expect(response.status).toBe(202);
      const queued = store.rows.filter((r) => r.prNumber === PR && r.headSha === HEAD && r.state === "queued");
      expect(queued.length).toBe(1);
      expect(queued[0]?.headSha).toBe(HEAD);
      expect(workerJobs.length).toBe(0);
    });
  });

  test("ordinary comment keeps follow-up handling and starts no review", async () => {
    await withEnv({ JUMI_HARNESS_MODE: "pi" }, async () => {
      const store = new MemoryReviewJobStore();
      await seedFailed(store);
      const { response, workerJobs } = await dispatchWith(reviewPayload("ordinary discussion"), store);
      expect(response.status).toBe(202);
      expect(store.rows.filter((r) => r.kind === "review" && r.state === "queued").length).toBe(0);
      expect(workerJobs.length).toBeGreaterThan(0);
    });
  });

  test("denied trust starts no review", async () => {
    await withEnv({ JUMI_HARNESS_MODE: "pi" }, async () => {
      const store = new MemoryReviewJobStore();
      await seedFailed(store);
      const { response } = await dispatchWith(reviewPayload("/review\naccept risk", "mallory"), store, {
        getCollaboratorPermission: async () => ({ permission: "none" }),
      });
      expect(response.status).toBe(202);
      expect(store.rows.filter((r) => r.prNumber === PR && r.headSha === HEAD && r.state === "queued").length).toBe(0);
    });
  });

  test("it can still fail for an independent defect", async () => {
    await withEnv({ JUMI_HARNESS_MODE: "pi" }, async () => {
      const store = new MemoryReviewJobStore();
      await seedFailed(store);
      const { response } = await dispatchWith(reviewPayload("/review\naccept risk"), store);
      expect(response.status).toBe(202);
      const queued = store.rows.filter((r) => r.prNumber === PR && r.headSha === HEAD && r.state === "queued");
      expect(queued.length).toBe(1);
      const leased = await store.lease("engine", 60_000);
      expect(leased?.prNumber).toBe(PR);
      await store.saveResult(leased!.id, "engine", { kind: "error", error: "independent defect" });
      await store.markPublished(leased!.id, "engine", { state: "failed", reason: "independent defect" });
      const terminals = await store.listTerminalReviews(10);
      expect(terminals.some((r) => r.resultReason === "independent defect" || r.error === "independent defect")).toBe(
        true
      );
    });
  });
});
