import { describe, expect, test } from "bun:test";
import { githubWebhookPolicy, handleGithubWebhookEvent } from "../src/github_webhook.ts";
import { runPiReviewJob } from "../src/pi_jobs.ts";
import { loadPiDeployment } from "../src/pi_runtime.ts";
import { shouldEnqueuePushConflicts } from "../src/push_webhook.ts";
import {
  CONFLICT_LOOKUP_BUDGET_MS,
  decideConflictLookupRetry,
  isConflictLookupRetryMarker,
  isConflictWaitMarker,
  MERGE_CONFLICT_WAIT_REASON,
  resolveMergeConflictState,
} from "../src/review_conflict.ts";
import { enqueueCiWakeWithGate, enqueueReviewWithCiGate } from "../src/review_gate.ts";
import { MemoryReviewJobStore, REVIEW_KIND } from "../src/review_jobs.ts";
import { createFetchHandler, processEngineTick, runReviewJob } from "../src/server.ts";
import { handleWorkerWebhookEvent } from "../src/worker_webhook.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import {
  encodeJson,
  makeBranch,
  makeConfig,
  makeJob,
  makePayload,
  makePR,
  makePushPayload,
  makeRepo,
  makeUser,
  signBody,
} from "./fixtures.ts";
import { reviewerRequest } from "./harness/webhook.ts";

function reviewApiWith(opts: {
  mergeable?: boolean | null;
  mergeableState?: string;
  ci?: "success" | "pending" | "empty";
}) {
  const ci = opts.ci ?? "empty";
  return makeReviewApi({
    getPR: async (_o: string, _r: string, n: number) => ({
      number: n,
      title: "Add feature",
      body: "PR body",
      state: "open" as const,
      html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/7",
      user: { login: "alice" },
      head: {
        ref: "feature",
        sha: "headsha",
        repo: { full_name: "kirmanak/demo", clone_url: "https://gitea.kirmanak.stream/kirmanak/demo.git" },
      },
      base: { ref: "main", sha: "basesha" },
      merged: false,
      created_at: "2026-05-23T00:00:00Z",
      updated_at: "2026-05-23T00:00:00Z",
      ...(opts.mergeable === undefined ? {} : { mergeable: opts.mergeable }),
      ...(opts.mergeableState === undefined ? {} : { mergeableState: opts.mergeableState }),
    }),
    listCommitStatuses: async () => {
      if (ci === "success") return [{ id: 1, context: "build", status: "success" } as never];
      if (ci === "pending") return [{ id: 1, context: "build", status: "pending" } as never];
      return [];
    },
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
  });
}

describe("merge-conflict admission", () => {
  test("confirmed conflict parks even when CI is green", async () => {
    const store = new MemoryReviewJobStore();
    const job = makeJob({ headSha: "headsha" });
    const result = await enqueueReviewWithCiGate(store, job, {
      ciApi: reviewApiWith({ mergeable: false, ci: "success" }) as never,
      home: "/tmp",
      nowMs: 1_000,
    });
    expect(result.queued).toBe(true);
    const row = store.rows[0]!;
    expect(isConflictWaitMarker(row.error)).toBe(true);
    expect(row.leasedUntil).not.toBeNull();
    expect(await store.peekRunnable([REVIEW_KIND], 10, new Date(1_000))).toEqual([]);
  });

  test("confirmed conflict parks even when no-CI fallback would otherwise run", async () => {
    const store = new MemoryReviewJobStore();
    const job = makeJob({ headSha: "headsha" });
    const result = await enqueueReviewWithCiGate(store, job, {
      ciApi: reviewApiWith({ mergeable: false, ci: "empty" }) as never,
      home: "/tmp",
      nowMs: 2_000,
    });
    expect(result.queued).toBe(true);
    expect(isConflictWaitMarker(store.rows[0]?.error)).toBe(true);
  });

  test("mergeable, clean-but-behind, and unknown-after-retries follow ordinary rules", async () => {
    // Mergeable proceeds (dispatchable when CI green).
    {
      const store = new MemoryReviewJobStore();
      const job = makeJob({ headSha: "h1", delivery: "d1" });
      const result = await enqueueReviewWithCiGate(store, job, {
        ciApi: reviewApiWith({ mergeable: true, ci: "success" }) as never,
        home: "/tmp",
        nowMs: 1_000,
      });
      expect(result.queued).toBe(true);
      expect(store.rows[0]?.error).toBeNull();
    }
    // Clean but behind (mergeable true + mergeable_state behind) is not a conflict.
    {
      const store = new MemoryReviewJobStore();
      const job = makeJob({ headSha: "h2", delivery: "d2" });
      const result = await enqueueReviewWithCiGate(store, job, {
        ciApi: reviewApiWith({ mergeable: true, mergeableState: "behind", ci: "success" }) as never,
        home: "/tmp",
        nowMs: 1_000,
      });
      expect(result.queued).toBe(true);
      expect(isConflictWaitMarker(store.rows[0]?.error)).toBe(false);
    }
    // Generic blocked alone is not a conflict.
    {
      const state = await resolveMergeConflictState(
        reviewApiWith({ mergeable: true, mergeableState: "blocked" }) as never,
        "o",
        "r",
        7
      );
      expect(state.state).toBe("clear");
    }
    // Unknown fails open to the CI gate (no conflict park).
    {
      const store = new MemoryReviewJobStore();
      const job = makeJob({ headSha: "h3", delivery: "d3" });
      const result = await enqueueReviewWithCiGate(store, job, {
        ciApi: reviewApiWith({ mergeable: null, ci: "success" }) as never,
        home: "/tmp",
        nowMs: 1_000,
      });
      expect(result.queued).toBe(true);
      expect(isConflictWaitMarker(store.rows[0]?.error)).toBe(false);
    }
    // Unknown retries exhaust to ordinary rules, never a conflict park.
    {
      let prev: string | null = null;
      const now0 = 10_000;
      for (let i = 0; i < 5; i++) {
        const d = decideConflictLookupRetry(prev, now0 + i * 15_000);
        expect(d.action).toBe("requeue");
        if (d.action === "requeue") prev = d.marker;
      }
      expect(isConflictLookupRetryMarker(prev)).toBe(true);
      const exhausted = decideConflictLookupRetry(prev, now0 + CONFLICT_LOOKUP_BUDGET_MS + 1);
      expect(exhausted.action).toBe("exhaust");
    }
  });

  test("CI wake does not promote a still-conflicted head", async () => {
    const store = new MemoryReviewJobStore();
    const job = makeJob({ headSha: "headsha" });
    await enqueueReviewWithCiGate(store, job, {
      ciApi: reviewApiWith({ mergeable: false, ci: "empty" }) as never,
      home: "/tmp",
      nowMs: 1_000,
    });
    const wake = await enqueueCiWakeWithGate(store, job, {
      ciApi: reviewApiWith({ mergeable: false, ci: "success" }) as never,
      home: "/tmp",
      nowMs: 2_000,
    });
    expect("waiting" in wake && wake.waiting).toBe(true);
    expect(isConflictWaitMarker(store.rows[0]?.error)).toBe(true);
  });
});

describe("merge-conflict wakes (production router paths)", () => {
  const githubRepo = makeRepo({
    html_url: "https://github.com/kirmanak/demo",
    clone_url: "https://github.com/kirmanak/demo.git",
  });

  function githubPrPayload(opts: { action: string; sha: string; base?: string; delivery?: string }) {
    return makePayload({
      action: opts.action,
      repository: githubRepo,
      pull_request: makePR({
        html_url: "https://github.com/kirmanak/demo/pulls/7",
        head: {
          label: "kirmanak:feature",
          ref: "feature",
          sha: opts.sha,
          repo: githubRepo,
          repo_id: githubRepo.id,
        },
        base: makeBranch({ label: "kirmanak:main", ref: opts.base ?? "main", sha: "basesha" }),
      }),
    });
  }

  async function _signedGithub(body: unknown, event: string, delivery: string): Promise<Request> {
    const raw = encodeJson(body);
    const sig = await signBody(raw, "webhook-secret");
    const headers = new Headers();
    headers.set("content-type", "application/json");
    headers.set("x-hub-signature-256", `sha256=${sig}`);
    headers.set("x-github-event", event);
    headers.set("x-github-delivery", delivery);
    return new Request("https://reviewer.test/webhooks/github", {
      method: "POST",
      body: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer,
      headers,
    });
  }

  function githubPolicy() {
    // Production policy construction: same helper the server uses so the
    // origin/allowlist checks match the deployed router.
    return githubWebhookPolicy({
      webhookSecret: "webhook-secret",
      maxWebhookBytes: 1_048_576,
      allowedOrgs: ["kirmanak"],
      allowedRepos: [],
      botUsername: "kirmanak-jumi[bot]",
    });
  }

  test("GitHub: resolving head push reviews the newest eligible head once", async () => {
    // Production wake path for GitHub head pushes is `pull_request`
    // (`synchronize`) through `handleGithubWebhookEvent`.
    const store = new MemoryReviewJobStore();
    const logs: string[] = [];
    // Park the old head as conflicted.
    await enqueueReviewWithCiGate(store, makeJob({ headSha: "oldsha", delivery: "d-old" }), {
      ciApi: reviewApiWith({ mergeable: false, ci: "success" }) as never,
      home: "/tmp",
      nowMs: 1_000,
    });
    expect(isConflictWaitMarker(store.rows[0]?.error)).toBe(true);
    // Resolving head push: new SHA, now mergeable, CI green.
    const liveMergeable: boolean | null = true;
    const api = reviewApiWith({ mergeable: true, ci: "success" }) as never as Record<string, unknown>;
    (api as { getPR: unknown }).getPR = async (_o: string, _r: string, n: number) => ({
      number: n,
      title: "Add feature",
      body: "PR body",
      state: "open" as const,
      html_url: "https://github.com/kirmanak/demo/pull/7",
      user: { login: "alice" },
      head: { ref: "feature", sha: "newsha", repo: { full_name: "kirmanak/demo" } },
      base: { ref: "main", sha: "basesha" },
      merged: false,
      created_at: "2026-05-23T00:00:00Z",
      updated_at: "2026-05-23T00:00:01Z",
      mergeable: liveMergeable,
    });
    const deps = {
      review: store,
      worker: { queue: { enqueue: (job: never) => store.enqueueIssue(job) }, api },
      logger: (m: string) => logs.push(m),
    };
    const first = await handleGithubWebhookEvent(
      encodeJson(githubPrPayload({ action: "synchronize", sha: "newsha" })),
      "pull_request",
      "delivery-new",
      githubPolicy() as never,
      deps as never
    );
    expect(first.status).toBe(202);
    // Old parked row is cancelled; only the newest eligible head is queued.
    expect(store.rows.find((r) => r.headSha === "oldsha")?.state).toBe("cancelled");
    const fresh = store.rows.find((r) => r.headSha === "newsha");
    expect(fresh?.state).toBe("queued");
    expect(fresh?.error).toBeNull();
    expect(await store.peekRunnable([REVIEW_KIND], 10, new Date(2_000))).toHaveLength(1);
    // Repeated delivery coalesces: same delivery does not duplicate.
    const replay = await handleGithubWebhookEvent(
      encodeJson(githubPrPayload({ action: "synchronize", sha: "newsha" })),
      "pull_request",
      "delivery-new",
      githubPolicy() as never,
      deps as never
    );
    expect(replay.status).toBe(202);
    expect(store.rows.filter((r) => r.headSha === "newsha")).toHaveLength(1);
  });

  test("GitHub: target-only push clears a known conflict with the head unchanged", async () => {
    // Production wake path for GitHub target pushes is `push` through
    // `handleGithubWebhookEvent`. Same-SHA dedupe must promote, not swallow.
    const store = new MemoryReviewJobStore();
    const logs: string[] = [];
    await enqueueReviewWithCiGate(store, makeJob({ headSha: "headsha", delivery: "d-park" }), {
      ciApi: reviewApiWith({ mergeable: false, ci: "success" }) as never,
      home: "/tmp",
      nowMs: 1_000,
    });
    expect(isConflictWaitMarker(store.rows[0]?.error)).toBe(true);
    const openPr = {
      number: 7,
      title: "Add feature",
      body: "PR body",
      state: "open" as const,
      html_url: "https://github.com/kirmanak/demo/pull/7",
      user: { login: "alice" },
      head: { ref: "feature", sha: "headsha", repo: { full_name: "kirmanak/demo" } },
      base: { ref: "main", sha: "newbase" },
      merged: false,
      created_at: "2026-05-23T00:00:00Z",
      updated_at: "2026-05-23T00:00:00Z",
      mergeable: true as boolean | null,
    };
    const api = {
      ...(reviewApiWith({ mergeable: true, ci: "success" }) as object),
      listOpenPulls: async () => [openPr],
      getPR: async () => openPr,
    };
    const deps = {
      review: store,
      worker: { queue: { enqueue: (job: never) => store.enqueueIssue(job) }, api, ciApi: api },
      logger: (m: string) => logs.push(m),
    };
    const pushBody = {
      ref: "refs/heads/main",
      before: "1111111111111111111111111111111111111111",
      after: "2222222222222222222222222222222222222222",
      repository: { ...githubRepo, default_branch: "main", full_name: "kirmanak/demo" },
      pusher: { login: "alice" },
      sender: { login: "alice" },
    };
    const first = await handleGithubWebhookEvent(
      encodeJson(pushBody),
      "push",
      "push-1",
      githubPolicy() as never,
      deps as never
    );
    expect(first.status).toBe(202);
    const row = store.rows.find((r) => r.headSha === "headsha")!;
    expect(row.state).toBe("queued");
    expect(row.error).toBeNull();
    expect(row.leasedUntil).toBeNull();
    expect(await store.peekRunnable([REVIEW_KIND], 10, new Date(2_000))).toHaveLength(1);
    // Repeated delivery of the same target push coalesces.
    const replay = await handleGithubWebhookEvent(
      encodeJson(pushBody),
      "push",
      "push-1",
      githubPolicy() as never,
      deps as never
    );
    expect(replay.status).toBe(202);
    expect(store.rows.filter((r) => r.headSha === "headsha")).toHaveLength(1);
  });

  test("Gitea: head push, non-default target push, and retarget/close while parked", async () => {
    // Production wake paths for Gitea: head pushes and retargets arrive as
    // `pull_request` through the server `createFetchHandler`
    // (`/webhooks/gitea`); target pushes arrive as `push` through
    // `handleWorkerWebhookEvent` (worker router).
    const repo = makeRepo();
    const store = new MemoryReviewJobStore();
    const logs: string[] = [];
    // Park a PR whose actual target is non-default (`develop`).
    const parkedPr = makePR({
      number: 7,
      head: makeBranch({ ref: "feature", sha: "headsha" }),
      base: makeBranch({ label: "kirmanak:develop", ref: "develop", sha: "basesha" }),
    });
    void parkedPr;
    await enqueueReviewWithCiGate(store, makeJob({ headSha: "headsha", delivery: "d-park" }), {
      ciApi: reviewApiWith({ mergeable: false, ci: "success" }) as never,
      home: "/tmp",
      nowMs: 1_000,
    });
    expect(isConflictWaitMarker(store.rows[0]?.error)).toBe(true);
    // Parked state is ledger-persisted (queued + future not-before + marker),
    // so a restart reading the same ledger still hides it from dispatch.
    expect(store.rows[0]?.state).toBe("queued");
    expect(store.rows[0]?.leasedUntil).not.toBeNull();
    expect(await store.peekRunnable([REVIEW_KIND], 10, new Date(1_000))).toEqual([]);
    // Non-default target push clears the conflict with the head unchanged.
    const livePr = {
      number: 7,
      title: "Add feature",
      body: "PR body",
      state: "open" as const,
      html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/7",
      user: { login: "alice" },
      head: { ref: "feature", sha: "headsha", repo: { full_name: "kirmanak/demo" } },
      base: { ref: "develop", sha: "newbase" },
      merged: false,
      created_at: "2026-05-23T00:00:00Z",
      updated_at: "2026-05-23T00:00:00Z",
      mergeable: true as boolean | null,
    };
    const workerApi = {
      ...(reviewApiWith({ mergeable: true, ci: "success" }) as object),
      listOpenPulls: async () => [livePr],
      getPR: async () => livePr,
      listPullCommits: async () => [],
      getIssue: async () => (await import("./fixtures.ts")).makeIssue(),
      getRepoFile: async () => ({ found: false }),
    };
    const pushPayload = makePushPayload({ ref: "refs/heads/develop", repository: { ...repo, default_branch: "main" } });
    const pushRes = await handleWorkerWebhookEvent(
      encodeJson(pushPayload),
      "push",
      null,
      "push-target-1",
      { giteaUrl: "https://gitea.kirmanak.stream", allowedOrgs: ["kirmanak"], allowedRepos: [], botUsername: "jumi" },
      {
        queue: { enqueue: (job: never) => store.enqueueIssue(job) },
        review: store,
        api: workerApi,
        logger: (m: string) => logs.push(m),
      } as never
    );
    expect(pushRes.status).toBe(202);
    const promoted = store.rows.find((r) => r.headSha === "headsha")!;
    expect(promoted.error).toBeNull();
    expect(await store.peekRunnable([REVIEW_KIND], 10, new Date(2_000))).toHaveLength(1);
    // Retarget while parked is a no-op once clear (stays dispatchable, no duplicate).
    expect(store.rows.filter((r) => r.headSha === "headsha")).toHaveLength(1);
    // Close while parked settles the row without a review.
    const { settleReviewsForClosedPull } = await import("../src/worker_webhook.ts");
    await settleReviewsForClosedPull(undefined, store, "kirmanak", "demo", 7, () => {});
    expect(store.rows.find((r) => r.headSha === "headsha")?.state).toBe("cancelled");
  });
});

describe("merge-conflict dispatch and backstops", () => {
  test("tick requeues a confirmed conflict without running the model", async () => {
    const store = new MemoryReviewJobStore();
    const now = 50_000;
    const job = makeJob({ headSha: "headsha", delivery: "d-tick" });
    await store.enqueue(job, { nowMs: now });
    const api = reviewApiWith({ mergeable: false, ci: "success" }) as never;
    const config = makeConfig({ role: "engine", harnessMode: "legacy" });
    const outcome = await processEngineTick(store, config, api as never, "engine-1", {}, () => {});
    expect(outcome).toBe("processed");
    const row = store.rows[0]!;
    expect(row.state).toBe("queued");
    expect(isConflictWaitMarker(row.error)).toBe(true);
    expect(row.resultMarkdown).toBeNull();
    expect(await store.peekRunnable([REVIEW_KIND], 10, new Date(now))).toEqual([]);
  });

  test("tick fails open on unknown (ordinary CI rules own the retries)", async () => {
    const { withWorkspace } = await import("./harness/temp.ts");
    const { CI_PENDING_REASON } = await import("../src/ci.ts");
    await withWorkspace(async (workspace) => {
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob({ headSha: "headsha", delivery: "d-unknown" }));
      // Mergeability still calculating (`null`) with CI pending: ordinary CI
      // rules apply, not a conflict park. The CI lookup budget provides the
      // bounded retries; unknown never strands the PR.
      const unknownApi = reviewApiWith({ mergeable: null, ci: "pending" }) as never;
      (unknownApi as unknown as { getPRFiles: unknown }).getPRFiles = async () => [
        (await import("./fixtures.ts")).makeFile(),
      ];
      const config = makeConfig({ workdir: workspace, home: workspace, role: "engine", harnessMode: "legacy" });
      await processEngineTick(
        store,
        config,
        unknownApi as never,
        "engine-1",
        { workspacePreparer: async () => undefined, gitRunner: async () => "" } as never,
        () => {}
      );
      expect(store.rows[0]?.resultReason).toBe(CI_PENDING_REASON);
      expect(isConflictWaitMarker(store.rows[0]?.error)).toBe(false);
    });
  });

  test("legacy and Pi runners skip a confirmed conflict without writing", async () => {
    const api = reviewApiWith({ mergeable: false, ci: "success" }) as never;
    const created: string[] = [];
    const apiNoWrite = {
      ...(api as object),
      createIssueComment: async () => {
        created.push("comment");
        throw new Error("must not write");
      },
    };
    const legacy = await runReviewJob(
      makeConfig({ harnessMode: "legacy" }),
      makeJob({ headSha: "headsha" }),
      apiNoWrite as never,
      () => {}
    );
    expect(legacy.status).toBe("skipped");
    expect(legacy.reason).toBe(MERGE_CONFLICT_WAIT_REASON);
    const pi = await runPiReviewJob({
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "headsha",
      config: {
        workdir: "/tmp",
        home: "/tmp",
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: "t",
        botUsername: "jumi",
      },
      api: apiNoWrite as never,
      deployment: loadPiDeployment(),
      logger: () => {},
    });
    expect(pi.status).toBe("skipped");
    expect(pi.reason).toBe(MERGE_CONFLICT_WAIT_REASON);
    expect(created).toEqual([]);
  });

  test("managed conflict job still proceeds while review is parked; author-owned is left alone", async () => {
    const policy = {
      giteaUrl: "https://gitea.kirmanak.stream",
      allowedOrgs: ["kirmanak"],
      allowedRepos: [],
      botUsername: "jumi",
    };
    const managedPr = makePR({
      number: 127,
      title: "Fix the thing",
      body: "Fixes #12",
      user: makeUser({ login: "jumi" }),
      mergeable: false as never,
    });
    const managedApi = {
      listOpenPulls: async () => [managedPr],
      getIssue: async () => (await import("./fixtures.ts")).makeIssue(),
      listPullCommits: async () => [{ sha: "abc" }],
      getRepoFile: async () => ({ found: false }),
      getRepo: async () => ({ default_branch: "main" }),
    };
    const managed = await shouldEnqueuePushConflicts(makePushPayload(), policy, managedApi as never, () => {});
    expect(managed.type).toBe("enqueue");
    // Author-owned with the ignore label is left to the author: no write.
    const authorPr = makePR({
      number: 128,
      title: "Author fix",
      body: "Fixes #13",
      user: makeUser({ login: "alice" }),
      labels: ["ignore-conflicts"],
      mergeable: false as never,
    });
    const authorApi = {
      listOpenPulls: async () => [authorPr],
      getIssue: async () => (await import("./fixtures.ts")).makeIssue({ number: 13 }),
      listPullCommits: async () => [],
      getRepoFile: async () => ({ found: false }),
      getRepo: async () => ({ default_branch: "main" }),
    };
    const author = await shouldEnqueuePushConflicts(makePushPayload(), policy, authorApi as never, () => {});
    // The author-owned PR is not taken for managed resolution; the parked
    // review reason stays visible and the branch is untouched.
    if (author.type === "enqueue") {
      expect(author.jobs.every((j) => j.prNumber !== 128)).toBe(true);
    } else {
      expect(author.type).toBe("skip");
    }
  });
});

describe("merge-conflict retarget and close via production paths", () => {
  test("GitHub edited retarget wakes a parked row; close settles it", async () => {
    const githubRepo = makeRepo({
      html_url: "https://github.com/kirmanak/demo",
      clone_url: "https://github.com/kirmanak/demo.git",
    });
    const store = new MemoryReviewJobStore();
    await enqueueReviewWithCiGate(store, makeJob({ headSha: "headsha", delivery: "d-park" }), {
      ciApi: reviewApiWith({ mergeable: false, ci: "success" }) as never,
      home: "/tmp",
      nowMs: 1_000,
    });
    expect(isConflictWaitMarker(store.rows[0]?.error)).toBe(true);
    const live = {
      number: 7,
      title: "Add feature",
      body: "PR body",
      state: "open" as const,
      html_url: "https://github.com/kirmanak/demo/pull/7",
      user: { login: "alice" },
      head: { ref: "feature", sha: "headsha", repo: { full_name: "kirmanak/demo" } },
      base: { ref: "main", sha: "newbase" },
      merged: false,
      created_at: "2026-05-23T00:00:00Z",
      updated_at: "2026-05-23T00:00:01Z",
      mergeable: true as boolean | null,
    };
    const api = {
      ...(reviewApiWith({ mergeable: true, ci: "success" }) as object),
      listOpenPulls: async () => [live],
      getPR: async () => live,
    };
    const policy = githubWebhookPolicy({
      webhookSecret: "webhook-secret",
      maxWebhookBytes: 1_048_576,
      allowedOrgs: ["kirmanak"],
      allowedRepos: [],
      botUsername: "kirmanak-jumi[bot]",
    });
    const deps = {
      review: store,
      worker: { queue: { enqueue: (job: never) => store.enqueueIssue(job) }, api, ciApi: api },
      logger: () => {},
    };
    const edited = makePayload({
      action: "edited",
      repository: githubRepo,
      pull_request: makePR({
        html_url: "https://github.com/kirmanak/demo/pulls/7",
        head: { label: "kirmanak:feature", ref: "feature", sha: "headsha", repo: githubRepo, repo_id: githubRepo.id },
        base: makeBranch({ label: "kirmanak:main", ref: "main", sha: "newbase" }),
      }),
    });
    const woke = await handleGithubWebhookEvent(
      encodeJson(edited),
      "pull_request",
      "edited-1",
      policy as never,
      deps as never
    );
    expect(woke.status).toBe(202);
    expect(store.rows.find((r) => r.headSha === "headsha")?.error).toBeNull();
    // Repeated edited delivery coalesces.
    const replay = await handleGithubWebhookEvent(
      encodeJson(edited),
      "pull_request",
      "edited-1",
      policy as never,
      deps as never
    );
    expect(replay.status).toBe(202);
    expect(store.rows.filter((r) => r.headSha === "headsha")).toHaveLength(1);
    // Close settles without a review. The live forge now reports the pull
    // as closed, so the deferred-aware pre-settle and the authoritative
    // router settle both cancel it (a stale open read must not cancel).
    (live as { state: string }).state = "closed";
    const closed = makePayload({
      action: "closed",
      repository: githubRepo,
      pull_request: makePR({
        state: "closed" as never,
        html_url: "https://github.com/kirmanak/demo/pulls/7",
        head: { label: "kirmanak:feature", ref: "feature", sha: "headsha", repo: githubRepo, repo_id: githubRepo.id },
      }),
    });
    const closedRes = await handleGithubWebhookEvent(
      encodeJson(closed),
      "pull_request",
      "closed-1",
      policy as never,
      deps as never
    );
    expect(closedRes.status).toBe(202);
    expect(store.rows.find((r) => r.headSha === "headsha")?.state).toBe("cancelled");
  });

  test("GitHub duplicate/late close with an open live PR cancels nothing", async () => {
    const githubRepo = makeRepo({
      html_url: "https://github.com/kirmanak/demo",
      clone_url: "https://github.com/kirmanak/demo.git",
    });
    const store = new MemoryReviewJobStore();
    await enqueueReviewWithCiGate(store, makeJob({ headSha: "headsha", delivery: "d-park" }), {
      ciApi: reviewApiWith({ mergeable: true, ci: "success" }) as never,
      home: "/tmp",
      nowMs: 1_000,
    });
    expect(store.rows.find((r) => r.headSha === "headsha")?.state).toBe("queued");
    // Live forge still reports the pull as open (duplicate/late close after
    // a reopen): both the pre-settle and the authoritative router settle
    // must skip the cancel.
    const live = {
      number: 7,
      state: "open",
      merged: false,
    };
    const api = {
      ...(reviewApiWith({ mergeable: true, ci: "success" }) as object),
      getPR: async () => live,
    };
    const policy = githubWebhookPolicy({
      webhookSecret: "webhook-secret",
      maxWebhookBytes: 1_048_576,
      allowedOrgs: ["kirmanak"],
      allowedRepos: [],
      botUsername: "kirmanak-jumi[bot]",
    });
    const deps = {
      review: store,
      worker: { queue: { enqueue: (job: never) => store.enqueueIssue(job) }, api, ciApi: api },
      logger: () => {},
    };
    const closed = makePayload({
      action: "closed",
      repository: githubRepo,
      pull_request: makePR({
        state: "closed" as never,
        html_url: "https://github.com/kirmanak/demo/pulls/7",
        head: { label: "kirmanak:feature", ref: "feature", sha: "headsha", repo: githubRepo, repo_id: githubRepo.id },
      }),
    });
    const closedRes = await handleGithubWebhookEvent(
      encodeJson(closed),
      "pull_request",
      "closed-late-1",
      policy as never,
      deps as never
    );
    expect([202, 503]).toContain(closedRes.status);
    expect(store.rows.find((r) => r.headSha === "headsha")?.state).toBe("queued");
  });

  test("GitHub close with an unreadable forge defers and keeps rows", async () => {
    const githubRepo = makeRepo({
      html_url: "https://github.com/kirmanak/demo",
      clone_url: "https://github.com/kirmanak/demo.git",
    });
    const store = new MemoryReviewJobStore();
    await enqueueReviewWithCiGate(store, makeJob({ headSha: "headsha", delivery: "d-park" }), {
      ciApi: reviewApiWith({ mergeable: true, ci: "success" }) as never,
      home: "/tmp",
      nowMs: 1_000,
    });
    const api = {
      ...(reviewApiWith({ mergeable: true, ci: "success" }) as object),
      getPR: async () => {
        throw new Error("forge 500");
      },
    };
    const policy = githubWebhookPolicy({
      webhookSecret: "webhook-secret",
      maxWebhookBytes: 1_048_576,
      allowedOrgs: ["kirmanak"],
      allowedRepos: [],
      botUsername: "kirmanak-jumi[bot]",
    });
    const deps = {
      review: store,
      worker: { queue: { enqueue: (job: never) => store.enqueueIssue(job) }, api, ciApi: api },
      logger: () => {},
    };
    const closed = makePayload({
      action: "closed",
      repository: githubRepo,
      pull_request: makePR({
        state: "closed" as never,
        html_url: "https://github.com/kirmanak/demo/pulls/7",
        head: { label: "kirmanak:feature", ref: "feature", sha: "headsha", repo: githubRepo, repo_id: githubRepo.id },
      }),
    });
    const { settleClosedFromBody } = await import("../src/review_conflict.ts");
    const pre = await settleClosedFromBody(store, store, encodeJson(closed), () => {}, { api: api as never });
    expect(pre.deferred).toBe(true);
    expect(store.rows.find((r) => r.headSha === "headsha")?.state).toBe("queued");
    const closedRes = await handleGithubWebhookEvent(
      encodeJson(closed),
      "pull_request",
      "closed-500-1",
      policy as never,
      deps as never
    );
    expect(closedRes.status).toBe(503);
    expect(store.rows.find((r) => r.headSha === "headsha")?.state).toBe("queued");
  });

  test("Gitea head push via the server router reviews the newest eligible head once", async () => {
    // Production wake path for Gitea head pushes is `pull_request`
    // (`synchronized`) through the server `createFetchHandler`.
    const store = new MemoryReviewJobStore();
    await enqueueReviewWithCiGate(store, makeJob({ headSha: "oldsha", delivery: "d-old" }), {
      ciApi: reviewApiWith({ mergeable: false, ci: "success" }) as never,
      home: "/tmp",
      nowMs: 1_000,
    });
    expect(isConflictWaitMarker(store.rows[0]?.error)).toBe(true);
    const live = {
      number: 7,
      title: "Add feature",
      body: "PR body",
      state: "open" as const,
      html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/7",
      user: { login: "alice" },
      head: { ref: "feature", sha: "newsha", repo: { full_name: "kirmanak/demo" } },
      base: { ref: "main", sha: "basesha" },
      merged: false,
      created_at: "2026-05-23T00:00:00Z",
      updated_at: "2026-05-23T00:00:01Z",
      mergeable: true as boolean | null,
    };
    const workerApi = {
      ...(reviewApiWith({ mergeable: true, ci: "success" }) as object),
      getPR: async () => live,
      getRepoFile: async () => ({ found: false }),
      getRepo: async () => makeRepo(),
      getCollaboratorPermission: async () => ({ permission: "write" as const }),
      listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" } as never],
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
    };
    const handler = createFetchHandler(makeConfig({ role: "router" }), {
      queue: store,
      getPR: async () => live as never,
      ciApi: workerApi as never,
      worker: {
        queue: { enqueue: (job: never) => store.enqueueIssue(job) },
        review: store,
        api: workerApi as never,
        logger: () => {},
      },
    });
    const sync = makePayload({
      action: "synchronized",
      pull_request: makePR({
        head: makeBranch({ ref: "feature", sha: "newsha" }),
        updated_at: "2026-05-23T00:00:01Z",
      }),
    });
    const res = await handler(await reviewerRequest(sync));
    expect(res.status).toBe(202);
    expect(store.rows.find((r) => r.headSha === "oldsha")?.state).toBe("cancelled");
    const fresh = store.rows.find((r) => r.headSha === "newsha");
    expect(fresh?.state).toBe("queued");
    // Ordinary CI gate still owns the head: green dispatches, pending would park.
    expect(await store.peekRunnable([REVIEW_KIND], 10, new Date(2_000))).toHaveLength(1);
    // No stale publish: only the newest eligible head is runnable.
    expect((await store.peekRunnable([REVIEW_KIND], 10, new Date(2_000))).map((r) => r.headSha)).toEqual(["newsha"]);
  });

  test("Gitea edited retarget via the server router wakes a parked row", async () => {
    const store = new MemoryReviewJobStore();
    await enqueueReviewWithCiGate(store, makeJob({ headSha: "headsha", delivery: "d-park" }), {
      ciApi: reviewApiWith({ mergeable: false, ci: "success" }) as never,
      home: "/tmp",
      nowMs: 1_000,
    });
    expect(isConflictWaitMarker(store.rows[0]?.error)).toBe(true);
    const live = {
      number: 7,
      title: "Add feature",
      body: "PR body",
      state: "open" as const,
      html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/7",
      user: { login: "alice" },
      head: { ref: "feature", sha: "headsha", repo: { full_name: "kirmanak/demo" } },
      base: { ref: "main", sha: "newbase" },
      merged: false,
      created_at: "2026-05-23T00:00:00Z",
      updated_at: "2026-05-23T00:00:01Z",
      mergeable: true as boolean | null,
    };
    const workerApi = {
      ...(reviewApiWith({ mergeable: true, ci: "success" }) as object),
      listOpenPulls: async () => [live],
      getPR: async () => live,
      getRepoFile: async () => ({ found: false }),
      getRepo: async () => makeRepo(),
      getCollaboratorPermission: async () => ({ permission: "write" as const }),
    };
    const handler = createFetchHandler(makeConfig({ role: "router" }), {
      queue: store,
      worker: {
        queue: { enqueue: (job: never) => store.enqueueIssue(job) },
        review: store,
        api: workerApi as never,
        logger: () => {},
      },
    });
    const edited = makePayload({
      action: "edited",
      pull_request: makePR({
        head: makeBranch({ ref: "feature", sha: "headsha" }),
        base: makeBranch({ label: "kirmanak:main", ref: "main", sha: "newbase" }),
      }),
    });
    const res = await handler(await reviewerRequest(edited));
    expect(res.status).toBe(202);
    expect(store.rows.find((r) => r.headSha === "headsha")?.error).toBeNull();
  });
});
