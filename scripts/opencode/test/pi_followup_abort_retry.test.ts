import { describe, expect, test } from "bun:test";
import {
  attachGithubRateLimitInfo,
  encodeGithubRateLimitMarker,
  GITHUB_RATE_LIMIT_WAIT_BUDGET_MS,
  GithubRateLimitWaitError,
  githubRateLimitInfoFromParts,
} from "../src/github_rate_limit.ts";
import {
  abortRetryDeliveryFor,
  isAbortFailureText,
  isAbortRetryCandidateRow,
  isAbortRetryDelivery,
  recoverPiFollowupAbortsOnTick,
} from "../src/pi_followup_abort_retry.ts";
import { piFollowupAbortRateLimitDelayMs } from "../src/pi_followup_abort_schedule.ts";
import { listDuePiFollowupAbortCandidates } from "../src/pi_followup_abort_store.ts";
import { MemoryReviewJobStore, type ReviewJobRecord } from "../src/review_jobs.ts";

const HEAD = "c662c56c662c56c662c56c662c56c662c56c66";
const BOT = "jumi-bot";

function baseFailedRow(overrides: Partial<ReviewJobRecord> = {}): ReviewJobRecord {
  const now = Date.now();
  return {
    id: 18499,
    jobKey: `follow-up:o/r#1284:${HEAD}`,
    kind: "follow-up",
    owner: "o",
    repo: "r",
    prNumber: 1284,
    headSha: HEAD,
    issueNumber: 7,
    payload: {
      issueNumber: 7,
      title: "t",
      body: "",
      htmlUrl: "",
      issueUpdatedAt: "",
      defaultBranch: "main",
      cloneUrl: "",
      action: "completed",
      generation: 3,
    } as never,
    delivery: "workflow-1",
    state: "failed",
    attempt: 1,
    leasedBy: null,
    leasedUntil: null,
    resultMarkdown: null,
    resultRunner: null,
    resultReason: null,
    error: "pi worker failed: The operation was aborted.",
    pendingStatusAt: null,
    publishedAt: null,
    prUpdatedAt: null,
    cancelRequested: false,
    harnessMode: "pi",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as ReviewJobRecord;
}

function redForge(headSha: string, opts: { pr?: Record<string, unknown> } = {}) {
  const pr = {
    number: 1284,
    state: "open",
    merged: false,
    draft: false,
    title: "fix red",
    body: "Closes #7",
    user: { login: "author" },
    head: { sha: headSha, ref: "jumi/issue-7-work", repo: { full_name: "o/r" } },
    base: { ref: "main" },
    mergeable: true,
    ...(opts.pr ?? {}),
  };
  return {
    getPR: async () => pr,
    getIssue: async () => ({ state: "open", labels: [{ name: "jumi" }] }),
    listCommitStatuses: async () => [{ context: "ci/build", state: "failure" as const }],
    listCheckRuns: async () => [{ context: "ci/test", state: "failure" as const, conclusion: "failure" }],
    listActionJobs: async () => [],
    getRepo: async () => ({ default_branch: "main" }),
    getRepoFile: async () => ({ found: false }),
    getCollaboratorPermission: async () => ({ permission: "write" }),
    listPullReviews: async () => [],
  };
}

function greenForge(headSha: string) {
  const base = redForge(headSha);
  return {
    ...base,
    listCommitStatuses: async () => [{ context: "ci/build", state: "success" as const }],
    listCheckRuns: async () => [{ context: "ci/test", state: "success" as const, conclusion: "success" }],
  };
}

function policy() {
  return { botUsername: BOT, home: "/tmp/jumi-home", forgeKind: "github", harnessMode: "pi" };
}

describe("pi followup abort rate-limit delay", () => {
  const now = 1_700_000_000_000;
  const limited = (headers: Record<string, string>, body = "rate limit exceeded"): Error =>
    attachGithubRateLimitInfo(
      new Error("GitHub API GET \u2192 403 : API rate limit exceeded"),
      githubRateLimitInfoFromParts({ status: 403, headers, body, nowMs: now })
    );

  test("the latest stated deadline wins, with a one-minute fallback", () => {
    // A later reset is not cut short by a short Retry-After, and vice versa.
    expect(
      piFollowupAbortRateLimitDelayMs(
        limited({ remaining: "0", reset: String(Math.floor((now + 20 * 60_000) / 1000)), retryAfter: "60" }),
        now
      )
    ).toBe(20 * 60_000);
    expect(
      piFollowupAbortRateLimitDelayMs(
        limited({ remaining: "0", reset: String(Math.floor((now + 60_000) / 1000)), retryAfter: "1200" }),
        now
      )
    ).toBe(1_200_000);
    // A stated reset already in the past and a secondary limit without
    // headers both fall back to the one-minute wait.
    expect(
      piFollowupAbortRateLimitDelayMs(
        limited({ remaining: "0", reset: String(Math.floor((now - 60_000) / 1000)) }),
        now
      )
    ).toBe(60_000);
    expect(piFollowupAbortRateLimitDelayMs(limited({}, "secondary rate limit"), now)).toBe(60_000);
    // Non-rate-limit errors stay distinct: no stated wait.
    expect(piFollowupAbortRateLimitDelayMs(new Error("boom"), now)).toBeUndefined();
  });

  test("a pre-classified wait takes the later of its backoff and reset", () => {
    const wait = new GithubRateLimitWaitError({
      action: "requeue",
      count: 1,
      firstHitAt: now,
      backoffMs: 120_000,
      marker: encodeGithubRateLimitMarker(1, now, now + 600_000),
      resetAtMs: now + 600_000,
      budgetRemainingMs: GITHUB_RATE_LIMIT_WAIT_BUDGET_MS,
    });
    expect(piFollowupAbortRateLimitDelayMs(wait, now)).toBe(600_000);
    expect(piFollowupAbortRateLimitDelayMs(wait, now + 500_000)).toBe(120_000);
  });
});

describe("abort text helpers", () => {
  test("matches the saved abort and the retry delivery", () => {
    expect(isAbortFailureText("pi worker failed: The operation was aborted.")).toBe(true);
    expect(isAbortFailureText("other error")).toBe(false);
    expect(isAbortRetryDelivery(abortRetryDeliveryFor(18499))).toBe(true);
    expect(isAbortRetryDelivery("workflow-1")).toBe(false);
    expect(isAbortRetryCandidateRow(baseFailedRow(), { forgeKind: "github", harnessMode: "pi" })).toBe(true);
    expect(isAbortRetryCandidateRow(baseFailedRow(), { forgeKind: "gitea", harnessMode: "pi" })).toBe(false);
    expect(
      isAbortRetryCandidateRow({ ...baseFailedRow(), kind: "conflict" }, { forgeKind: "github", harnessMode: "pi" })
    ).toBe(false);
    expect(
      isAbortRetryCandidateRow({ ...baseFailedRow(), kind: "review" }, { forgeKind: "github", harnessMode: "pi" })
    ).toBe(false);
    // Row harness gates ordinary Pi follow-ups only: pre-rollout legacy
    // rows (`harness_mode` NULL) and non-pi harness rows never retry.
    expect(isAbortRetryCandidateRow({ ...baseFailedRow(), harnessMode: undefined }, policy())).toBe(false);
    expect(isAbortRetryCandidateRow({ ...baseFailedRow(), harnessMode: null }, policy())).toBe(false);
    expect(isAbortRetryCandidateRow({ ...baseFailedRow(), harnessMode: "legacy" }, policy())).toBe(false);
    expect(isAbortRetryCandidateRow({ ...baseFailedRow(), harnessMode: "other" }, policy())).toBe(false);
    // Runner/hop surfacing varies in case; the abort text matches either way.
    expect(
      isAbortRetryCandidateRow({ ...baseFailedRow(), error: "pi worker failed: THE OPERATION WAS ABORTED." }, policy())
    ).toBe(true);
  });

  test("legacy abort rows are excluded from the candidate set with zero starts", async () => {
    const store = new MemoryReviewJobStore();
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow({ harnessMode: undefined }));
    const result = await recoverPiFollowupAbortsOnTick({
      store: store as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now(),
    });
    expect(result.queued).toBe(0);
    expect(result.scanned).toBe(0);
    expect(await store.listInflight(10)).toHaveLength(0);
  });

  test("the single candidate scan matches case-variant abort text like the Pg ILIKE scan", async () => {
    const store = new MemoryReviewJobStore();
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push(
      baseFailedRow({ error: "pi worker failed: THE OPERATION WAS ABORTED." })
    );
    const candidates = await listDuePiFollowupAbortCandidates(store, Date.now(), 50);
    expect(candidates).toHaveLength(1);
    const row = await store.get(candidates[0]!.sourceJobId);
    expect(isAbortRetryCandidateRow(row!, policy())).toBe(true);
  });
});

describe("replay #1284 from an already-failed row", () => {
  test("queues one ordinary follow-up without a webhook, push, CI rerun or click", async () => {
    const store = new MemoryReviewJobStore();
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow());
    const result = await recoverPiFollowupAbortsOnTick({
      store: store as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now(),
    });
    expect(result.queued).toBe(1);
    expect(result.scanned).toBe(1);
    const inflight = await store.listInflight(10);
    expect(inflight).toHaveLength(1);
    expect(inflight[0]?.kind).toBeTruthy();
    expect(inflight[0]?.delivery.startsWith("pi-abort-retry:")).toBe(true);
    expect(inflight[0]?.headSha).toBe(HEAD);
  });

  test("racing two ticks coalesce to one recovery job", async () => {
    const store = new MemoryReviewJobStore();
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow());
    const deps = {
      store: store as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now(),
    };
    const first = await recoverPiFollowupAbortsOnTick(deps);
    const second = await recoverPiFollowupAbortsOnTick(deps);
    expect(first.queued).toBe(1);
    expect(first.queued + second.queued).toBe(1);
    const inflight = await store.listInflight(10);
    expect(inflight).toHaveLength(1);
  });

  test("a normal wake and a restart after an ambiguous commit still yield one job", async () => {
    const store = new MemoryReviewJobStore();
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow());
    const api = redForge(HEAD);
    const flaky = {
      ...api,
      listCommitStatuses: async () => {
        throw new Error("forge 500 ambiguous");
      },
    };
    const ambiguous = await recoverPiFollowupAbortsOnTick({
      store: store as never,
      api: flaky as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now(),
    });
    expect(ambiguous.queued).toBe(0);
    expect(ambiguous.deferred).toBe(1);
    const retry = await recoverPiFollowupAbortsOnTick({
      store: store as never,
      api: api as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now() + 61_000,
    });
    expect(retry.queued).toBe(1);
  });
});

describe("zero starts on unknown or ineligible state", () => {
  test("closed, moved head, draft, fork, green and handled retire or defer without a start", async () => {
    const cases: Array<{ name: string; forge: unknown; row?: Partial<ReviewJobRecord> }> = [
      { name: "closed", forge: redForge(HEAD, { pr: { state: "closed" } }) },
      { name: "merged", forge: redForge(HEAD, { pr: { merged: true } }) },
      { name: "moved", forge: redForge("other".padEnd(40, "0")) },
      { name: "draft", forge: redForge(HEAD, { pr: { draft: true } }) },
      {
        name: "fork",
        forge: redForge(HEAD, { pr: { head: { sha: HEAD, ref: "jumi/issue-7-work", repo: { full_name: "fork/r" } } } }),
      },
      { name: "green", forge: greenForge(HEAD) },
    ];
    for (const c of cases) {
      const store = new MemoryReviewJobStore();
      (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow(c.row));
      const result = await recoverPiFollowupAbortsOnTick({
        store: store as never,
        api: c.forge as never,
        policy: policy(),
        logger: () => undefined,
        nowMs: Date.now(),
      });
      expect(result.queued).toBe(0);
    }
  });

  test("pending CI, empty CI and lookup failures defer with zero starts", async () => {
    const pending = {
      ...redForge(HEAD),
      listCommitStatuses: async () => [{ context: "ci/build", state: "pending" as const }],
      listCheckRuns: async () => [],
    };
    const empty = {
      ...redForge(HEAD),
      listCommitStatuses: async () => [],
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
    };
    const failing = {
      ...redForge(HEAD),
      listCommitStatuses: async () => {
        throw new Error("forge unavailable");
      },
    };
    for (const forge of [pending, empty, failing]) {
      const store = new MemoryReviewJobStore();
      (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow());
      const result = await recoverPiFollowupAbortsOnTick({
        store: store as never,
        api: forge as never,
        policy: policy(),
        logger: () => undefined,
        nowMs: Date.now(),
      });
      expect(result.queued).toBe(0);
      expect(result.deferred).toBe(1);
    }
  });

  test("competing live work defers and a superseding ordinary follow-up retires without a start", async () => {
    const competingStore = new MemoryReviewJobStore();
    (competingStore as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow({ id: 2 }));
    (competingStore as unknown as { rows: ReviewJobRecord[] }).rows.push({
      ...baseFailedRow({ id: 1, state: "queued", error: null, delivery: "normal-wake" }),
    } as ReviewJobRecord);
    const competing = await recoverPiFollowupAbortsOnTick({
      store: competingStore as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now(),
    });
    expect(competing.queued).toBe(0);
    expect(competing.deferred).toBe(1);

    const supersedingStore = new MemoryReviewJobStore();
    (supersedingStore as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow({ id: 1 }));
    (supersedingStore as unknown as { rows: ReviewJobRecord[] }).rows.push({
      ...baseFailedRow({ id: 2, state: "queued", error: null, delivery: "normal-wake" }),
    } as ReviewJobRecord);
    const superseding = await recoverPiFollowupAbortsOnTick({
      store: supersedingStore as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now(),
    });
    expect(superseding.queued).toBe(0);
    expect(superseding.settled).toBe(1);
  });

  test("later clean conflict rows never supersede the abort recovery", async () => {
    const store = new MemoryReviewJobStore();
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow({ id: 1 }));
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push({
      ...baseFailedRow({ id: 2, kind: "conflict", state: "succeeded", error: null, delivery: "conflict-1" }),
    } as unknown as ReviewJobRecord);
    const result = await recoverPiFollowupAbortsOnTick({
      store: store as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now(),
    });
    expect(result.settled).toBe(0);
    expect(result.queued).toBe(1);
  });
});

describe("ownerless mutex suppression", () => {
  test("keeps an owned repo-mutex when a live row is keyed by the PR number", async () => {
    // PR 1284 works on issue 7: a live review row carries the PR number as
    // its issue number, so only the prNumber arm sees the holder. The gate
    // ignores review rows, but the mutex must still survive them.
    const store = new MemoryReviewJobStore();
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow({ id: 1 }));
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push({
      ...baseFailedRow({ id: 2, state: "queued", error: null, delivery: "review-1", issueNumber: 1284 }),
      kind: "review",
    } as unknown as ReviewJobRecord);
    await store.sits.remember("o", "r", 7, "repo-mutex");
    (store as unknown as Record<string, unknown>).enqueueIssue = async () => {
      throw new Error("ledger blip");
    };
    const result = await recoverPiFollowupAbortsOnTick({
      store: store as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now(),
    });
    expect(result.queued).toBe(0);
    expect(result.deferred).toBe(1);
    expect(await store.sits.get("o", "r", 7)).toMatchObject({ reason: "repo-mutex" });
  });

  test("suppresses a demonstrably ownerless repo-mutex and still queues", async () => {
    const store = new MemoryReviewJobStore();
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow());
    await store.sits.remember("o", "r", 7, "repo-mutex");
    const result = await recoverPiFollowupAbortsOnTick({
      store: store as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now(),
    });
    expect(result.queued).toBe(1);
    expect(await store.sits.get("o", "r", 7)).toBeUndefined();
  });
});

describe("transient faults and exhaustion", () => {
  test("recovery after a transient enqueue fault", async () => {
    const store = new MemoryReviewJobStore();
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow());
    let calls = 0;
    const flakyStore = Object.create(store) as MemoryReviewJobStore & { enqueueIssue: typeof store.enqueueIssue };
    flakyStore.enqueueIssue = (async (job: never) => {
      calls += 1;
      if (calls === 1) throw new Error("ledger blip");
      return store.enqueueIssue(job);
    }) as never;
    // Copy ledger-backed helpers the tick needs.
    (flakyStore as unknown as Record<string, unknown>).skipLatches = store.skipLatches;
    (flakyStore as unknown as Record<string, unknown>).sits = store.sits;
    (flakyStore as unknown as Record<string, unknown>).get = store.get.bind(store);
    (flakyStore as unknown as Record<string, unknown>).listRowsForNumber = store.listRowsForNumber.bind(store);
    (flakyStore as unknown as Record<string, unknown>).listInflight = store.listInflight.bind(store);
    (flakyStore as unknown as Record<string, unknown>).isCancelRequested = store.isCancelRequested.bind(store);
    const first = await recoverPiFollowupAbortsOnTick({
      store: flakyStore as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now(),
    });
    expect(first.queued).toBe(0);
    expect(first.deferred).toBe(1);
    const second = await recoverPiFollowupAbortsOnTick({
      store: store as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now() + 61_000,
    });
    expect(second.queued).toBe(1);
  });

  test("a second abort exhausts with no third automatic attempt", async () => {
    const store = new MemoryReviewJobStore();
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow({ id: 18499 }));
    const first = await recoverPiFollowupAbortsOnTick({
      store: store as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now(),
    });
    expect(first.queued).toBe(1);
    // The recovery itself aborts on the same head.
    const inflight = await store.listInflight(10);
    expect(inflight).toHaveLength(1);
    const recovery = inflight[0]!;
    const rows = (store as unknown as { rows: ReviewJobRecord[] }).rows;
    const stored = rows.find((r) => r.id === recovery.id && r.delivery === recovery.delivery);
    if (stored) {
      stored.state = "failed";
      stored.error = "pi worker failed: The operation was aborted.";
    }
    const exhausted = await recoverPiFollowupAbortsOnTick({
      store: store as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now() + 61_000,
    });
    expect(exhausted.exhausted).toBeGreaterThanOrEqual(1);
    expect(exhausted.queued).toBe(0);
    const third = await recoverPiFollowupAbortsOnTick({
      store: store as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now() + 122_000,
    });
    expect(third.queued).toBe(0);
  });

  test("a surviving ownerless mutex still shows exhaustion on the second abort", async () => {
    const store = new MemoryReviewJobStore();
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow({ id: 1 }));
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow({ id: 2 }));
    await store.sits.remember("o", "r", 7, "repo-mutex");
    const exhausted = await recoverPiFollowupAbortsOnTick({
      store: store as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now(),
    });
    expect(exhausted.exhausted).toBeGreaterThanOrEqual(1);
    expect(exhausted.queued).toBe(0);
    expect(await store.sits.get("o", "r", 7)).toMatchObject({ reason: "terminal-result" });
  });

  test("an owned mutex survives exhaustion", async () => {
    const store = new MemoryReviewJobStore();
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow({ id: 1 }));
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push(baseFailedRow({ id: 2 }));
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push({
      ...baseFailedRow({ id: 3, state: "queued", error: null, delivery: "review-1", issueNumber: 1284 }),
      kind: "review",
    } as unknown as ReviewJobRecord);
    await store.sits.remember("o", "r", 7, "repo-mutex");
    const exhausted = await recoverPiFollowupAbortsOnTick({
      store: store as never,
      api: redForge(HEAD) as never,
      policy: policy(),
      logger: () => undefined,
      nowMs: Date.now(),
    });
    expect(exhausted.exhausted).toBeGreaterThanOrEqual(1);
    expect(await store.sits.get("o", "r", 7)).toMatchObject({ reason: "repo-mutex" });
  });
});
