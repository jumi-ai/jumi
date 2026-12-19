import { describe, expect, test } from "bun:test";
import { attachGithubRateLimitInfo, githubRateLimitInfoFromParts } from "../src/github_rate_limit.ts";
import { processDuePendingEffects, recordTransition, retireRecoveryRecord } from "../src/pi_followup_abort_effects.ts";
import { checkLiveAbortEligibility } from "../src/pi_followup_abort_eligibility.ts";
import {
  type AbortRetryCandidateFilter,
  type AbortRetryGateApi,
  type AbortRetryTickDeps,
  type AbortRetryTickResult,
  abortRetryDeliveryFor,
  abortRetrySourceIdFor,
  isAbortFailureText,
  isAbortRetryCandidateRow,
  isAbortRetryDelivery,
  type LivePr,
  recoverPiFollowupAbortsOnTick,
} from "../src/pi_followup_abort_retry.ts";
import {
  nextPiFollowupAbortDueMs,
  PI_FOLLOWUP_ABORT_CHECK_INTERVAL_MS,
  PI_FOLLOWUP_ABORT_DEFER_DELAYS_MS,
  PI_FOLLOWUP_ABORT_MAX_DELAY_MS,
  PI_FOLLOWUP_ABORT_MIN_CHECK_INTERVAL_MS,
  PI_FOLLOWUP_ABORT_WRITE_RETRY_MS,
  piFollowupAbortDeferDelayMs,
} from "../src/pi_followup_abort_schedule.ts";
import {
  claimPiFollowupAbortRecovery,
  listDuePiFollowupAbortPendingTransitions,
  listPiFollowupAbortRecoveries,
  PI_FOLLOWUP_ABORT_RECOVERY_SCHEMA_SQL,
  PI_FOLLOWUP_ABORT_RECOVERY_TABLE,
  type PiFollowupAbortRecovery,
  readPiFollowupAbortPendingTransition,
  readPiFollowupAbortRecovery,
  writePiFollowupAbortRecovery,
} from "../src/pi_followup_abort_store.ts";
import { MemoryReviewJobStore, type ReviewJobRecord } from "../src/review_jobs.ts";
import type { IssueJob } from "../src/types.ts";

const HEAD = "c".repeat(40);
const BOT = "jumi-bot";
const NOW = 1_700_000_000_000;
const MINUTE = 60_000;

function failedRow(overrides: Partial<ReviewJobRecord> = {}): ReviewJobRecord {
  return {
    id: 100,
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
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as ReviewJobRecord;
}

function openPr(overrides: Record<string, unknown> = {}) {
  return {
    number: 1284,
    state: "open",
    merged: false,
    merged_at: null,
    draft: false,
    title: "fix red",
    body: "Closes #7",
    user: { login: "author" },
    head: { sha: HEAD, ref: "jumi/issue-7-work", repo: { full_name: "o/r" } },
    base: { ref: "main" },
    html_url: "https://github.com/o/r/pull/1284",
    ...overrides,
  };
}

function forge(
  opts: {
    pr?: Record<string, unknown>;
    issue?: unknown;
    issueLabel?: string;
    statuses?: unknown[];
    checkRuns?: unknown[];
    actionJobs?: unknown[];
    repoFile?: string | null;
    getPR?: (owner: string, repo: string, prNumber: number) => Promise<unknown>;
  } = {}
) {
  const calls = {
    getPR: 0,
    getIssue: 0,
    getRepo: 0,
    getRepoFile: 0,
    listCommitStatuses: 0,
    listCheckRuns: 0,
    listActionJobs: 0,
  };
  const label = opts.issueLabel ?? "jumi";
  const api = {
    getPR: async (owner: string, repo: string, prNumber: number) => {
      calls.getPR++;
      if (opts.getPR) return opts.getPR(owner, repo, prNumber);
      return openPr(opts.pr);
    },
    getIssue: async () => {
      calls.getIssue++;
      return opts.issue ?? { state: "open", labels: [{ name: label }] };
    },
    listCommitStatuses: async () => {
      calls.listCommitStatuses++;
      return opts.statuses ?? [{ context: "ci/build", state: "failure" }];
    },
    listCheckRuns: async () => {
      calls.listCheckRuns++;
      return opts.checkRuns ?? [{ context: "ci/test", state: "failure", conclusion: "failure" }];
    },
    listActionJobs: async () => {
      calls.listActionJobs++;
      return opts.actionJobs ?? [];
    },
    getRepo: async () => {
      calls.getRepo++;
      return { default_branch: "main" };
    },
    getRepoFile: async (_owner: string, repo: string, _path: string) => {
      calls.getRepoFile++;
      if (repo === "jumi-config" || repo === ".jumi") return { found: false };
      if (opts.repoFile === null) return { found: false };
      if (typeof opts.repoFile === "string") return { found: true, content: opts.repoFile };
      return { found: false };
    },
    getCollaboratorPermission: async () => ({ permission: "write" }),
    listPullReviews: async () => [],
    getActionJobLogs: async () => "",
  };
  return { api, calls };
}

function policy(extra: Record<string, unknown> = {}) {
  return {
    botUsername: BOT,
    home: "/tmp/jumi-home",
    forgeKind: "github",
    harnessMode: "legacy",
    ...extra,
  };
}

function seed(store: MemoryReviewJobStore, ...rows: ReviewJobRecord[]) {
  for (const row of rows) (store as unknown as { rows: ReviewJobRecord[] }).rows.push(row);
}

function copyStoreForFaults(
  store: MemoryReviewJobStore
): MemoryReviewJobStore & { enqueueIssue: typeof store.enqueueIssue } {
  const wrapped = Object.create(store) as MemoryReviewJobStore & { enqueueIssue: typeof store.enqueueIssue };
  const copy = wrapped as unknown as Record<string, unknown>;
  copy.skipLatches = store.skipLatches;
  copy.sits = store.sits;
  copy.get = store.get.bind(store);
  copy.listRowsForNumber = store.listRowsForNumber.bind(store);
  copy.listInflight = store.listInflight.bind(store);
  copy.isCancelRequested = store.isCancelRequested.bind(store);
  copy.readIssueSkipLatch = store.readIssueSkipLatch.bind(store);
  copy.wakeCauses = store.wakeCauses;
  return wrapped;
}

function tick(store: MemoryReviewJobStore, api: unknown, nowMs: number, extra: Partial<AbortRetryTickDeps> = {}) {
  return recoverPiFollowupAbortsOnTick({
    store: store as never,
    api: api as never,
    policy: policy(),
    workerHarnessMode: "pi",
    logger: () => undefined,
    nowMs,
    ...extra,
  } as AbortRetryTickDeps);
}

describe("aborted follow-up recovery persistence and pacing", () => {
  test("schedule ladder is 1, 2, 5, then 15 minutes capped", () => {
    expect(PI_FOLLOWUP_ABORT_DEFER_DELAYS_MS).toEqual([60_000, 120_000, 300_000, 900_000]);
    expect(PI_FOLLOWUP_ABORT_MAX_DELAY_MS).toBe(15 * MINUTE);
    expect(PI_FOLLOWUP_ABORT_MIN_CHECK_INTERVAL_MS).toBe(MINUTE);
    expect(PI_FOLLOWUP_ABORT_CHECK_INTERVAL_MS).toBe(MINUTE);
    expect(PI_FOLLOWUP_ABORT_WRITE_RETRY_MS).toBe(MINUTE);
    expect([0, 1, 2, 3, 8].map((n) => piFollowupAbortDeferDelayMs(n))).toEqual([
      MINUTE,
      2 * MINUTE,
      5 * MINUTE,
      15 * MINUTE,
      15 * MINUTE,
    ]);
    expect(nextPiFollowupAbortDueMs(NOW, 0)).toBe(NOW + MINUTE);
    expect(PI_FOLLOWUP_ABORT_RECOVERY_TABLE).toBeTruthy();
  });

  test("label-only pickup queues, assignment-only retires, and a custom label applies", async () => {
    const labelStore = new MemoryReviewJobStore();
    seed(labelStore, failedRow());
    const labelForge = forge({ issue: { state: "open", labels: [{ name: "jumi" }] } });
    const queued = await tick(labelStore, labelForge.api, NOW);
    expect(queued.queued).toBe(1);

    const assignmentStore = new MemoryReviewJobStore();
    seed(assignmentStore, failedRow({ id: 101 }));
    const assignmentForge = forge({
      issue: { state: "open", labels: [], assignee: { login: BOT }, assignees: [{ login: BOT }] },
    });
    const retired = await tick(assignmentStore, assignmentForge.api, NOW);
    expect(retired.queued).toBe(0);
    expect(retired.settled).toBe(1);
    expect(await readPiFollowupAbortRecovery(assignmentStore, 101)).toMatchObject({ state: "retired" });

    const customStore = new MemoryReviewJobStore();
    seed(customStore, failedRow({ id: 102 }));
    const customForge = forge({
      issue: { state: "open", labels: [{ name: "here" }] },
      repoFile: "pickup_label: here\n",
    });
    const custom = await tick(customStore, customForge.api, NOW);
    expect(custom.queued).toBe(1);

    const wrongStore = new MemoryReviewJobStore();
    seed(wrongStore, failedRow({ id: 103 }));
    const wrongForge = forge({
      issue: { state: "open", labels: [{ name: "jumi" }] },
      repoFile: "pickup_label: here\n",
    });
    const wrong = await tick(wrongStore, wrongForge.api, NOW, {
      policy: policy({ pickupLabel: "here" }) as never,
    });
    expect(wrong.queued).toBe(0);
    expect(wrong.settled).toBe(1);
  });

  test("older ordinary rows do not supersede; a newer ordinary follow-up retires", async () => {
    for (const [name, siblingId, expected] of [
      ["older", 90, 1],
      ["newer", 110, 0],
    ] as const) {
      const store = new MemoryReviewJobStore();
      seed(
        store,
        failedRow({ id: 100 }),
        failedRow({ id: siblingId, state: "succeeded", error: null, delivery: `old-${siblingId}` })
      );
      const api = forge();
      const result = await tick(store, api.api, NOW + (name === "older" ? 0 : 10 * MINUTE));
      expect(result.queued).toBe(expected);
    }
    const conflictStore = new MemoryReviewJobStore();
    seed(
      conflictStore,
      failedRow({ id: 100 }),
      failedRow({ id: 110, kind: "conflict", state: "succeeded", error: null, delivery: "conflict-1" })
    );
    expect((await tick(conflictStore, forge().api, NOW)).queued).toBe(1);
  });

  test("pending CI persists deferrals 1, 2, 5, 15 and zero early reads after restart", async () => {
    const store = new MemoryReviewJobStore();
    seed(store, failedRow());
    const pendingForge = forge({
      statuses: [{ context: "ci/build", state: "pending" }],
      checkRuns: [],
    });
    const first = await tick(store, pendingForge.api, NOW);
    expect(first.deferred).toBe(1);
    expect(pendingForge.calls.getPR).toBe(1);
    let rec = await readPiFollowupAbortRecovery(store, 100);
    expect(rec?.dueAtMs).toBe(NOW + MINUTE);
    expect(rec?.deferrals).toBe(1);
    expect(rec?.error).toBe("pi worker failed: The operation was aborted.");

    const early = await tick(store, pendingForge.api, NOW + MINUTE - 1);
    expect(early.scanned).toBe(0);
    expect(pendingForge.calls.getPR).toBe(1);

    const second = await tick(store, pendingForge.api, NOW + MINUTE);
    expect(second.deferred).toBe(1);
    expect(pendingForge.calls.getPR).toBe(2);
    rec = await readPiFollowupAbortRecovery(store, 100);
    expect(rec?.dueAtMs).toBe(NOW + MINUTE + 2 * MINUTE);

    const third = await tick(store, pendingForge.api, NOW + 3 * MINUTE);
    expect(third.deferred).toBe(1);
    rec = await readPiFollowupAbortRecovery(store, 100);
    expect(rec?.dueAtMs).toBe(NOW + 3 * MINUTE + 5 * MINUTE);

    const fourth = await tick(store, pendingForge.api, NOW + 8 * MINUTE);
    expect(fourth.deferred).toBe(1);
    rec = await readPiFollowupAbortRecovery(store, 100);
    expect(rec?.dueAtMs).toBe(NOW + 8 * MINUTE + 15 * MINUTE);

    const fifth = await tick(store, pendingForge.api, NOW + 23 * MINUTE);
    expect(fifth.deferred).toBe(1);
    rec = await readPiFollowupAbortRecovery(store, 100);
    expect(rec?.dueAtMs).toBe(NOW + 23 * MINUTE + 15 * MINUTE);
  });

  test("at most one scheduled check per minute, first immediate, and due work behind irrelevant or retired matches", async () => {
    const store = new MemoryReviewJobStore();
    for (let i = 0; i < 50; i++) {
      seed(
        store,
        failedRow({
          id: 1000 + i,
          headSha: `${i}`.padStart(40, "0"),
          harnessMode: undefined,
          issueNumber: 20 + i,
          prNumber: 2000 + i,
          jobKey: `follow-up:o/r#${2000 + i}:${`${i}`.padStart(40, "0")}`,
        })
      );
      seed(
        store,
        failedRow({
          id: 2000 + i,
          headSha: `${i}`.padStart(40, "0"),
          cancelRequested: true,
          issueNumber: 30 + i,
          prNumber: 3000 + i,
          jobKey: `follow-up:o/r#${3000 + i}:${`${i}`.padStart(40, "0")}`,
        })
      );
    }
    seed(store, failedRow({ id: 5000 }));
    const api = forge();
    const result = await tick(store, api.api, NOW);
    expect(result.scanned).toBe(1);
    expect(result.queued).toBe(1);
    expect(api.calls.getPR).toBe(1);
    const again = await tick(store, api.api, NOW + 59_000);
    expect(again.scanned).toBe(0);
    expect(api.calls.getPR).toBe(1);
  });

  test("403/429 honors the stated reset and stops the pass", async () => {
    const store = new MemoryReviewJobStore();
    seed(store, failedRow({ id: 1 }));
    seed(store, failedRow({ id: 2, prNumber: 1285, issueNumber: 8, jobKey: `follow-up:o/r#1285:${HEAD}` }));
    const resetAt = NOW + 10 * MINUTE;
    let reads = 0;
    const api = forge({
      getPR: async (_owner, _repo, prNumber) => {
        reads++;
        if (prNumber === 1284) {
          throw attachGithubRateLimitInfo(
            new Error("GitHub API GET /pulls/1284 → 429: rate limit exceeded"),
            githubRateLimitInfoFromParts({
              status: 429,
              headers: { reset: String(Math.floor(resetAt / 1000)), remaining: "0" },
              body: "rate limit exceeded",
              nowMs: NOW,
            })
          );
        }
        return openPr({ number: prNumber });
      },
    });
    const first = await tick(store, api.api, NOW);
    expect(first.deferred).toBe(1);
    expect(reads).toBe(1);
    const rec = await readPiFollowupAbortRecovery(store, 1);
    expect(rec?.dueAtMs).toBe(resetAt);
    const early = await tick(store, api.api, resetAt - 1000);
    expect(early.scanned).toBe(0);
    expect(reads).toBe(1);
  });

  test("unreadable evidence and ambiguous 404s defer; green and handled retire", async () => {
    for (const [name, apiOpts] of [
      [
        "pr-404",
        {
          getPR: async () => {
            throw new Error("GitHub API GET /pulls/1284 → 404: Not Found");
          },
        },
      ],
      ["pr-partial", { pr: { title: undefined } }],
      ["issue-missing", { issue: { state: "open" } }],
      ["ci-partial", { statuses: [{}] }],
      ["action-missing-conclusion", { actionJobs: [{ id: 1, name: "build", head_sha: HEAD, status: "completed" }] }],
    ] as const) {
      const store = new MemoryReviewJobStore();
      seed(store, failedRow());
      const result = await tick(store, forge(apiOpts as never).api, NOW);
      expect([name, result.queued, result.deferred]).toEqual([name, 0, 1]);
      expect((await readPiFollowupAbortRecovery(store, 100))?.state).toBe("active");
    }
    for (const [name, apiOpts] of [
      ["green", { statuses: [{ context: "ci/build", state: "success" }], checkRuns: [] }],
      [
        "jumi-excluded",
        {
          statuses: [
            { context: "jumi/opencode-review", state: "failure" },
            { context: "ci/build", state: "success" },
          ],
          checkRuns: [],
        },
      ],
    ] as const) {
      const store = new MemoryReviewJobStore();
      seed(store, failedRow());
      const result = await tick(store, forge(apiOpts as never).api, NOW);
      expect([name, result.queued, result.settled]).toEqual([name, 0, 1]);
      expect((await readPiFollowupAbortRecovery(store, 100))?.state).toBe("retired");
    }
  });

  test("pending CI under ci_gate wait none or optional pending checks defers without retiring", async () => {
    const waitNone = new MemoryReviewJobStore();
    seed(waitNone, failedRow({ id: 1 }));
    const waitNoneForge = forge({
      statuses: [{ context: "ci/build", state: "pending" }],
      checkRuns: [],
      repoFile: "ci_gate:\n  wait: none\n",
    });
    const noneResult = await tick(waitNone, waitNoneForge.api, NOW);
    expect(noneResult.queued).toBe(0);
    expect(noneResult.settled).toBe(0);
    expect(noneResult.deferred).toBe(1);
    expect((await readPiFollowupAbortRecovery(waitNone, 1))?.state).toBe("active");

    const optional = new MemoryReviewJobStore();
    seed(optional, failedRow({ id: 2 }));
    const optionalForge = forge({
      statuses: [
        { context: "ci/required", state: "success" },
        { context: "ci/optional", state: "pending" },
      ],
      checkRuns: [],
    });
    const optionalApi = {
      ...optionalForge.api,
      getBranch: async () => ({ enableStatusCheck: true, requiredContexts: ["ci/required"] }),
    };
    const optionalResult = await tick(optional, optionalApi, NOW);
    expect(optionalResult.queued).toBe(0);
    expect(optionalResult.settled).toBe(0);
    expect(optionalResult.deferred).toBe(1);
    expect((await readPiFollowupAbortRecovery(optional, 2))?.state).toBe("active");
  });

  test("404-shaped URLs on 403/429 defer with the limit delay instead of swallowing the failure", async () => {
    const store = new MemoryReviewJobStore();
    seed(store, failedRow({ id: 1 }));
    const resetAt = NOW + 10 * MINUTE;
    const rateLimited = forge({
      getPR: async () => {
        throw attachGithubRateLimitInfo(
          new Error("GitHub API GET https://api.github.com/repos/o/r-404/pulls/1284 → 429: rate limit exceeded"),
          githubRateLimitInfoFromParts({
            status: 429,
            headers: { reset: String(Math.floor(resetAt / 1000)), remaining: "0" },
            body: "rate limit exceeded",
            nowMs: NOW,
          })
        );
      },
    });
    const first = await tick(store, rateLimited.api, NOW);
    expect(first.deferred).toBe(1);
    expect((await readPiFollowupAbortRecovery(store, 1))?.dueAtMs).toBe(resetAt);
    expect(rateLimited.calls.getPR).toBe(1);
    const early = await tick(store, rateLimited.api, resetAt - 1000);
    expect(early.scanned).toBe(0);
    expect(rateLimited.calls.getPR).toBe(1);

    const settingsStore = new MemoryReviewJobStore();
    seed(settingsStore, failedRow({ id: 2 }));
    const denied = forge({ issue: { state: "open", labels: [{ name: "jumi" }] } });
    const settingsApi = {
      ...denied.api,
      getRepoFile: async () => {
        throw new Error("GitHub API GET https://api.github.com/repos/o/r-404/contents/.jumi.yml → 403: Forbidden");
      },
    };
    const deniedResult = await tick(settingsStore, settingsApi, NOW);
    expect(deniedResult.queued).toBe(0);
    expect(deniedResult.deferred).toBe(1);
    expect((await readPiFollowupAbortRecovery(settingsStore, 2))?.state).toBe("active");
    expect(await settingsStore.listInflight(10)).toHaveLength(0);
  });

  test("a second abort exhausts outside the 50-row window and during starting/pre-start revalidation", async () => {
    const windowStore = new MemoryReviewJobStore();
    seed(windowStore, failedRow({ id: 100 }));
    for (let i = 0; i < 49; i++) {
      seed(windowStore, failedRow({ id: 200 + i, kind: "review", state: "succeeded", error: null }));
    }
    seed(windowStore, failedRow({ id: 300, delivery: "workflow-2" }));
    // Later unrelated rows push both the source and the second abort outside
    // the newest-50 window as well.
    for (let i = 0; i < 50; i++) {
      seed(windowStore, failedRow({ id: 400 + i, kind: "review", state: "succeeded", error: null }));
    }
    const windowResult = await tick(windowStore, forge().api, NOW);
    expect(windowResult.exhausted).toBe(1);
    expect(windowResult.queued).toBe(0);
    expect(await windowStore.sits.get("o", "r", 7)).toMatchObject({ reason: "terminal-result" });
    expect(await windowStore.listInflight(10)).toHaveLength(0);

    const startingStore = new MemoryReviewJobStore();
    seed(startingStore, failedRow({ id: 100 }));
    const red = forge();
    const flaky = Object.create(startingStore) as MemoryReviewJobStore & {
      enqueueIssue: typeof startingStore.enqueueIssue;
    };
    flaky.enqueueIssue = (async () => {
      throw new Error("ledger blip");
    }) as never;
    (flaky as unknown as Record<string, unknown>).skipLatches = startingStore.skipLatches;
    (flaky as unknown as Record<string, unknown>).sits = startingStore.sits;
    (flaky as unknown as Record<string, unknown>).get = startingStore.get.bind(startingStore);
    (flaky as unknown as Record<string, unknown>).listRowsForNumber =
      startingStore.listRowsForNumber.bind(startingStore);
    (flaky as unknown as Record<string, unknown>).listInflight = startingStore.listInflight.bind(startingStore);
    (flaky as unknown as Record<string, unknown>).isCancelRequested =
      startingStore.isCancelRequested.bind(startingStore);
    (flaky as unknown as Record<string, unknown>).readIssueSkipLatch =
      startingStore.readIssueSkipLatch.bind(startingStore);
    (flaky as unknown as Record<string, unknown>).wakeCauses = startingStore.wakeCauses;
    const started = await tick(flaky, red.api, NOW);
    expect(started.deferred).toBe(1);
    expect((await readPiFollowupAbortRecovery(startingStore, 100))?.state).toBe("starting");
    seed(startingStore, failedRow({ id: 101, delivery: "workflow-2" }));
    const readsBefore = red.calls.getPR;
    const startingExhausted = await tick(startingStore, red.api, NOW + MINUTE);
    expect(startingExhausted.queued).toBe(0);
    expect(startingExhausted.exhausted).toBe(1);
    expect((await readPiFollowupAbortRecovery(startingStore, 100))?.state).toBe("exhausted");
    expect(await startingStore.sits.get("o", "r", 7)).toMatchObject({ reason: "terminal-result" });
    expect(red.calls.getPR).toBe(readsBefore);
    expect(await startingStore.listInflight(10)).toHaveLength(0);

    const preStartStore = new MemoryReviewJobStore();
    seed(preStartStore, failedRow({ id: 100 }));
    let prReads = 0;
    const base = forge();
    const racingApi = {
      ...base.api,
      getPR: async () => {
        prReads += 1;
        if (prReads === 1) seed(preStartStore, failedRow({ id: 101, delivery: "workflow-2" }));
        return openPr();
      },
    };
    const preStart = await tick(preStartStore, racingApi, NOW);
    expect(preStart.queued).toBe(0);
    expect(preStart.exhausted).toBe(1);
    expect((await readPiFollowupAbortRecovery(preStartStore, 100))?.state).toBe("exhausted");
    expect(await preStartStore.sits.get("o", "r", 7)).toMatchObject({ reason: "terminal-result" });
    expect(await preStartStore.listInflight(10)).toHaveLength(0);
  });

  test("failed writes reread and retry only the missing effect, and a possible start is never refilled", async () => {
    const store = new MemoryReviewJobStore();
    seed(store, failedRow());
    // Enqueue fails before commit; the start is retried after the paced delay
    // without another forge check.
    const redForge = forge();
    let failEnqueue = true;
    const flaky = Object.create(store) as MemoryReviewJobStore & { enqueueIssue: typeof store.enqueueIssue };
    flaky.enqueueIssue = (async (job: IssueJob) => {
      if (failEnqueue) throw new Error("ledger blip");
      return store.enqueueIssue(job);
    }) as never;
    (flaky as unknown as Record<string, unknown>).skipLatches = store.skipLatches;
    (flaky as unknown as Record<string, unknown>).sits = store.sits;
    (flaky as unknown as Record<string, unknown>).get = store.get.bind(store);
    (flaky as unknown as Record<string, unknown>).listRowsForNumber = store.listRowsForNumber.bind(store);
    (flaky as unknown as Record<string, unknown>).listInflight = store.listInflight.bind(store);
    (flaky as unknown as Record<string, unknown>).isCancelRequested = store.isCancelRequested.bind(store);
    (flaky as unknown as Record<string, unknown>).readIssueSkipLatch = store.readIssueSkipLatch.bind(store);
    (flaky as unknown as Record<string, unknown>).wakeCauses = store.wakeCauses;
    const first = await tick(flaky, redForge.api, NOW);
    expect(first.deferred).toBe(1);
    expect(redForge.calls.getPR).toBe(1);
    expect((await readPiFollowupAbortRecovery(store, 100))?.state).toBe("starting");
    const early = await tick(flaky, redForge.api, NOW + MINUTE - 1);
    expect(early.scanned).toBe(0);
    expect(redForge.calls.getPR).toBe(1);
    failEnqueue = false;
    const retried = await tick(flaky, redForge.api, NOW + MINUTE);
    expect(retried.queued).toBe(1);
    expect(redForge.calls.getPR).toBe(2);
    expect(await store.listInflight(10)).toHaveLength(1);

    // Ambiguous enqueue that committed after throwing still yields one job.
    const ambiguousStore = new MemoryReviewJobStore();
    seed(ambiguousStore, failedRow({ id: 200 }));
    const queuedRun = forge();
    let throwAfter = true;
    const ambiguous = Object.create(ambiguousStore) as MemoryReviewJobStore & {
      enqueueIssue: typeof ambiguousStore.enqueueIssue;
    };
    ambiguous.enqueueIssue = (async (job: IssueJob) => {
      const result = await ambiguousStore.enqueueIssue(job);
      if (throwAfter) {
        throwAfter = false;
        throw new Error("connection reset after commit");
      }
      return result;
    }) as never;
    (ambiguous as unknown as Record<string, unknown>).skipLatches = ambiguousStore.skipLatches;
    (ambiguous as unknown as Record<string, unknown>).sits = ambiguousStore.sits;
    (ambiguous as unknown as Record<string, unknown>).get = ambiguousStore.get.bind(ambiguousStore);
    (ambiguous as unknown as Record<string, unknown>).listRowsForNumber =
      ambiguousStore.listRowsForNumber.bind(ambiguousStore);
    (ambiguous as unknown as Record<string, unknown>).listInflight = ambiguousStore.listInflight.bind(ambiguousStore);
    (ambiguous as unknown as Record<string, unknown>).isCancelRequested =
      ambiguousStore.isCancelRequested.bind(ambiguousStore);
    (ambiguous as unknown as Record<string, unknown>).readIssueSkipLatch =
      ambiguousStore.readIssueSkipLatch.bind(ambiguousStore);
    (ambiguous as unknown as Record<string, unknown>).wakeCauses = ambiguousStore.wakeCauses;
    const ambiguousResult = await tick(ambiguous, queuedRun.api, NOW);
    expect(ambiguousResult.queued).toBe(1);
    expect(await ambiguousStore.listInflight(10)).toHaveLength(1);
    expect((await readPiFollowupAbortRecovery(ambiguousStore, 200))?.state).toBe("started");
    const after = await tick(ambiguous, queuedRun.api, NOW + 2 * MINUTE);
    expect(after.queued).toBe(0);
    expect(queuedRun.calls.getPR).toBe(1);
  });

  test("racing ticks and a normal wake yield one job", async () => {
    const store = new MemoryReviewJobStore();
    seed(store, failedRow());
    const api = forge();
    const [first, second] = await Promise.all([tick(store, api.api, NOW), tick(store, api.api, NOW)]);
    expect(first.queued + second.queued).toBe(1);
    expect(await store.listInflight(10)).toHaveLength(1);

    const raceStore = new MemoryReviewJobStore();
    seed(raceStore, failedRow({ id: 300 }));
    const raceForge = forge();
    const normalJob: IssueJob = {
      delivery: "normal-wake",
      owner: "o",
      repo: "r",
      issueNumber: 7,
      action: "completed",
      title: "ordinary",
      body: "",
      htmlUrl: "",
      issueUpdatedAt: new Date(NOW).toISOString(),
      defaultBranch: "main",
      cloneUrl: "",
      receivedAt: new Date(NOW).toISOString(),
      mode: "follow-up",
      prNumber: 1284,
      headSha: HEAD,
      trigger: { event: "workflow_job", sender: "github", workflowJobId: 99 },
    };
    const [recoveryResult, normalResult] = await Promise.all([
      tick(raceStore, raceForge.api, NOW),
      raceStore.enqueueIssue(normalJob),
    ]);
    expect(recoveryResult.queued + (normalResult.queued ? 1 : 0)).toBeGreaterThanOrEqual(1);
    expect(await raceStore.listInflight(10)).toHaveLength(1);
    expect(await raceStore.wakeCauses.countPending(`follow-up:o/r#1284:${HEAD}`)).toBe(0);
  });

  test("starting claim blocks a stale red tick after a competing green retire and starts once", async () => {
    const startWithFailedEnqueue = async () => {
      const store = new MemoryReviewJobStore();
      seed(store, failedRow());
      const failing = copyStoreForFaults(store);
      failing.enqueueIssue = (async () => {
        throw new Error("ledger blip");
      }) as never;
      const seeded = await tick(failing, forge().api, NOW);
      expect(seeded.deferred).toBe(1);
      expect((await readPiFollowupAbortRecovery(store, 100))?.state).toBe("starting");
      return store;
    };

    const staleStore = await startWithFailedEnqueue();
    let releaseRed!: () => void;
    const redGate = new Promise<void>((resolve) => {
      releaseRed = resolve;
    });
    let signalRed!: () => void;
    const redStarted = new Promise<void>((resolve) => {
      signalRed = resolve;
    });
    const redBase = forge();
    const redApi = {
      ...redBase.api,
      listCommitStatuses: async () => {
        signalRed();
        await redGate;
        return [{ context: "ci/build", state: "failure" }];
      },
    };
    const staleA = copyStoreForFaults(staleStore);
    const staleB = copyStoreForFaults(staleStore);
    staleA.enqueueIssue = staleStore.enqueueIssue.bind(staleStore) as never;
    staleB.enqueueIssue = staleStore.enqueueIssue.bind(staleStore) as never;
    const staleTick = tick(staleA, redApi, NOW + MINUTE);
    await redStarted;
    expect((await readPiFollowupAbortRecovery(staleStore, 100))?.dueAtMs).toBe(NOW + 2 * MINUTE);
    const green = forge({ statuses: [{ context: "ci/build", state: "success" }], checkRuns: [] });
    const competing = await tick(staleB, green.api, NOW + 2 * MINUTE);
    expect(competing.settled).toBe(1);
    expect(competing.queued).toBe(0);
    expect((await readPiFollowupAbortRecovery(staleStore, 100))?.state).toBe("retired");
    releaseRed();
    const stale = await staleTick;
    expect(stale.queued).toBe(0);
    expect(await staleStore.listInflight(10)).toHaveLength(0);
    const retired = await readPiFollowupAbortRecovery(staleStore, 100);
    expect(retired?.state).toBe("retired");
    expect(retired?.retiredReason).toBe("CI green");

    const eligibleStore = await startWithFailedEnqueue();
    const raceA = copyStoreForFaults(eligibleStore);
    const raceB = copyStoreForFaults(eligibleStore);
    raceA.enqueueIssue = eligibleStore.enqueueIssue.bind(eligibleStore) as never;
    raceB.enqueueIssue = eligibleStore.enqueueIssue.bind(eligibleStore) as never;
    const [a, b] = await Promise.all([tick(raceA, forge().api, NOW + MINUTE), tick(raceB, forge().api, NOW + MINUTE)]);
    expect(a.queued + b.queued).toBe(1);
    expect(await eligibleStore.listInflight(10)).toHaveLength(1);
    expect((await readPiFollowupAbortRecovery(eligibleStore, 100))?.state).toBe("started");
    const after = await tick(eligibleStore, forge().api, NOW + 2 * MINUTE);
    expect(after.scanned).toBe(0);
    expect(after.queued).toBe(0);
    expect(await eligibleStore.listInflight(10)).toHaveLength(1);
  });

  test("a second abort exhausts visibly and never starts a third attempt", async () => {
    const store = new MemoryReviewJobStore();
    seed(store, failedRow({ id: 100 }));
    const api = forge();
    const first = await tick(store, api.api, NOW);
    expect(first.queued).toBe(1);
    const recoveryRow = (await store.listInflight(10)).find((row) => isAbortRetryDelivery(row.delivery))!;
    const rows = (store as unknown as { rows: ReviewJobRecord[] }).rows;
    const stored = rows.find((row) => row.id === recoveryRow.id)!;
    stored.state = "failed";
    stored.error = "pi worker failed: The operation was aborted.";
    stored.harnessMode = "pi";
    const prReadsBefore = api.calls.getPR;
    const exhausted = await tick(store, api.api, NOW + 2000);
    expect(exhausted.exhausted).toBe(1);
    expect(exhausted.queued).toBe(0);
    expect(await store.sits.get("o", "r", 7)).toMatchObject({ reason: "terminal-result" });
    const third = await tick(store, api.api, NOW + 3000);
    expect(third.queued).toBe(0);
    expect(api.calls.getPR).toBe(prReadsBefore);
  });

  test("an owned repo-mutex exhaustion sit is retried durably until the holder releases", async () => {
    const store = new MemoryReviewJobStore();
    seed(store, failedRow({ id: 1 }));
    seed(store, failedRow({ id: 2 }));
    seed(store, {
      ...failedRow({ id: 3, state: "queued", error: null, delivery: "review-1", issueNumber: 1284 }),
      kind: "review",
    } as ReviewJobRecord);
    await store.sits.remember("o", "r", 7, "repo-mutex");
    const exhausted = await tick(store, forge().api, NOW);
    expect(exhausted.exhausted).toBe(1);
    expect(await store.sits.get("o", "r", 7)).toMatchObject({ reason: "repo-mutex" });
    const rec = await readPiFollowupAbortRecovery(store, 1);
    expect(rec?.state).toBe("exhausted");
    expect(rec?.sitPending).toBe(true);
    expect(rec?.dueAtMs).toBe(NOW + MINUTE);

    const stillHeld = await tick(store, forge().api, NOW + MINUTE);
    expect(stillHeld.exhausted).toBe(0);
    expect(await store.sits.get("o", "r", 7)).toMatchObject({ reason: "repo-mutex" });
    expect((await readPiFollowupAbortRecovery(store, 1))?.dueAtMs).toBe(NOW + 2 * MINUTE);

    const rows = (store as unknown as { rows: ReviewJobRecord[] }).rows;
    rows.find((row) => row.id === 3)!.state = "succeeded";
    const repaired = await tick(store, forge().api, NOW + 2 * MINUTE);
    expect(repaired.queued).toBe(0);
    expect(await store.sits.get("o", "r", 7)).toMatchObject({ reason: "terminal-result" });
    expect((await readPiFollowupAbortRecovery(store, 1))?.sitPending).toBe(false);
  });

  test("a later abort on a superseded or started head still exhausts visibly", async () => {
    const supersededStore = new MemoryReviewJobStore();
    seed(supersededStore, failedRow({ id: 100 }));
    seed(supersededStore, failedRow({ id: 110, state: "succeeded", error: null, delivery: "workflow-2" }));
    const supersededForge = forge();
    const retired = await tick(supersededStore, supersededForge.api, NOW);
    expect(retired.queued).toBe(0);
    expect(supersededForge.calls.getPR).toBe(0);
    expect((await readPiFollowupAbortRecovery(supersededStore, 100))?.state).toBe("retired");
    const supersededRows = (supersededStore as unknown as { rows: ReviewJobRecord[] }).rows;
    const later = supersededRows.find((row) => row.id === 110)!;
    later.state = "failed";
    later.error = "pi worker failed: The operation was aborted.";
    const retryForge = forge();
    const exhausted = await tick(supersededStore, retryForge.api, NOW + 2 * MINUTE);
    expect(exhausted.exhausted).toBe(1);
    expect(exhausted.queued).toBe(0);
    expect(retryForge.calls.getPR).toBe(0);
    expect((await readPiFollowupAbortRecovery(supersededStore, 110))?.state).toBe("exhausted");
    expect(await supersededStore.sits.get("o", "r", 7)).toMatchObject({ reason: "terminal-result" });

    const startedStore = new MemoryReviewJobStore();
    seed(startedStore, failedRow({ id: 100 }));
    const started = await tick(startedStore, forge().api, NOW);
    expect(started.queued).toBe(1);
    expect((await readPiFollowupAbortRecovery(startedStore, 100))?.state).toBe("started");
    const recoveryRow = (startedStore as unknown as { rows: ReviewJobRecord[] }).rows.find((row) =>
      isAbortRetryDelivery(row.delivery)
    )!;
    // Production id order: the started recovery row sits between the failed
    // source and the later abort, so it is scanned before the older abort.
    recoveryRow.id = 105;
    seed(startedStore, failedRow({ id: 110, delivery: "workflow-2" }));
    const startedForge = forge();
    const exhaustedAgain = await tick(startedStore, startedForge.api, NOW + 2 * MINUTE);
    expect(exhaustedAgain.exhausted).toBe(1);
    expect(exhaustedAgain.queued).toBe(0);
    expect(startedForge.calls.getPR).toBe(0);
    expect((await readPiFollowupAbortRecovery(startedStore, 110))?.state).toBe("exhausted");
    expect(await startedStore.sits.get("o", "r", 7)).toMatchObject({ reason: "terminal-result" });
  });

  test("starting retry revalidates the live head and pickup label before enqueueing", async () => {
    const makeFlaky = (store: MemoryReviewJobStore) => {
      let fail = true;
      const flaky = Object.create(store) as MemoryReviewJobStore & { enqueueIssue: typeof store.enqueueIssue };
      flaky.enqueueIssue = (async (job: IssueJob) => {
        if (fail) throw new Error("ledger blip");
        return store.enqueueIssue(job);
      }) as never;
      const copy = flaky as unknown as Record<string, unknown>;
      copy.skipLatches = store.skipLatches;
      copy.sits = store.sits;
      copy.get = store.get.bind(store);
      copy.listRowsForNumber = store.listRowsForNumber.bind(store);
      copy.listInflight = store.listInflight.bind(store);
      copy.isCancelRequested = store.isCancelRequested.bind(store);
      copy.readIssueSkipLatch = store.readIssueSkipLatch.bind(store);
      copy.wakeCauses = store.wakeCauses;
      return {
        flaky,
        release: () => {
          fail = false;
        },
      };
    };

    const movedStore = new MemoryReviewJobStore();
    seed(movedStore, failedRow());
    const movedFlaky = makeFlaky(movedStore);
    await tick(movedFlaky.flaky, forge().api, NOW);
    expect((await readPiFollowupAbortRecovery(movedStore, 100))?.state).toBe("starting");
    movedFlaky.release();
    const movedForge = forge({
      pr: { head: { sha: "d".repeat(40), ref: "jumi/issue-7-work", repo: { full_name: "o/r" } } },
    });
    const moved = await tick(movedFlaky.flaky, movedForge.api, NOW + MINUTE);
    expect(moved.queued).toBe(0);
    expect(moved.settled).toBe(1);
    expect(await movedStore.listInflight(10)).toHaveLength(0);
    expect((await readPiFollowupAbortRecovery(movedStore, 100))?.state).toBe("retired");

    const unlabeledStore = new MemoryReviewJobStore();
    seed(unlabeledStore, failedRow());
    const unlabeledFlaky = makeFlaky(unlabeledStore);
    await tick(unlabeledFlaky.flaky, forge().api, NOW);
    unlabeledFlaky.release();
    const unlabeledForge = forge({ issue: { state: "open", labels: [] } });
    const unlabeled = await tick(unlabeledFlaky.flaky, unlabeledForge.api, NOW + MINUTE);
    expect(unlabeled.queued).toBe(0);
    expect(unlabeled.settled).toBe(1);
    expect(await unlabeledStore.listInflight(10)).toHaveLength(0);
    expect((await readPiFollowupAbortRecovery(unlabeledStore, 100))?.state).toBe("retired");

    const errorStore = new MemoryReviewJobStore();
    seed(errorStore, failedRow());
    const errorFlaky = makeFlaky(errorStore);
    await tick(errorFlaky.flaky, forge().api, NOW);
    errorFlaky.release();
    const failingForge = forge({
      getPR: async () => {
        throw new Error("GitHub API GET /pulls/1284 → 500: oops");
      },
    });
    const errored = await tick(errorFlaky.flaky, failingForge.api, NOW + MINUTE);
    expect(errored.queued).toBe(0);
    expect(errored.deferred).toBe(1);
    expect(await errorStore.listInflight(10)).toHaveLength(0);
    const rec = await readPiFollowupAbortRecovery(errorStore, 100);
    expect(rec?.state).toBe("starting");
    expect(rec?.dueAtMs).toBe(NOW + 2 * MINUTE);
    const recovered = await tick(errorFlaky.flaky, forge().api, NOW + 2 * MINUTE);
    expect(recovered.queued).toBe(1);
    expect(await errorStore.listInflight(10)).toHaveLength(1);
  });

  test("starting retry rechecks siblings, generation and competing work after live reads", async () => {
    const makeStarting = async () => {
      const store = new MemoryReviewJobStore();
      seed(store, failedRow());
      let fail = true;
      const flaky = Object.create(store) as MemoryReviewJobStore & { enqueueIssue: typeof store.enqueueIssue };
      flaky.enqueueIssue = (async (job: IssueJob) => {
        if (fail) throw new Error("ledger blip");
        return store.enqueueIssue(job);
      }) as never;
      const copy = flaky as unknown as Record<string, unknown>;
      copy.skipLatches = store.skipLatches;
      copy.sits = store.sits;
      copy.get = store.get.bind(store);
      copy.listRowsForNumber = store.listRowsForNumber.bind(store);
      copy.listInflight = store.listInflight.bind(store);
      copy.isCancelRequested = store.isCancelRequested.bind(store);
      copy.readIssueSkipLatch = store.readIssueSkipLatch.bind(store);
      copy.wakeCauses = store.wakeCauses;
      await tick(flaky, forge().api, NOW);
      expect((await readPiFollowupAbortRecovery(store, 100))?.state).toBe("starting");
      fail = false;
      return { store, flaky };
    };

    const sibling = await makeStarting();
    const siblingForge = forge({
      getPR: async () => {
        seed(sibling.store, failedRow({ id: 101, delivery: "workflow-2" }));
        return openPr();
      },
    });
    const siblingResult = await tick(sibling.flaky, siblingForge.api, NOW + MINUTE);
    expect(siblingResult.exhausted).toBe(1);
    expect(siblingResult.queued).toBe(0);
    expect((await readPiFollowupAbortRecovery(sibling.store, 100))?.state).toBe("exhausted");
    expect(await sibling.store.sits.get("o", "r", 7)).toMatchObject({ reason: "terminal-result" });
    expect(await sibling.store.listInflight(10)).toHaveLength(0);

    const generation = await makeStarting();
    const generationForge = forge({
      getPR: async () => {
        for (let i = 0; i < 4; i++) await generation.store.clearIssueSkipLatch("o", "r", 7);
        return openPr();
      },
    });
    const generationResult = await tick(generation.flaky, generationForge.api, NOW + MINUTE);
    expect(generationResult.settled).toBe(1);
    expect(generationResult.queued).toBe(0);
    expect((await readPiFollowupAbortRecovery(generation.store, 100))?.state).toBe("retired");
    expect(await generation.store.listInflight(10)).toHaveLength(0);

    const competing = await makeStarting();
    const competingForge = forge({
      getPR: async () => {
        seed(
          competing.store,
          failedRow({
            id: 50,
            state: "queued",
            error: null,
            delivery: "ordinary",
            jobKey: `follow-up:o/r#1284:${HEAD}`,
          })
        );
        return openPr();
      },
    });
    const competingResult = await tick(competing.flaky, competingForge.api, NOW + MINUTE);
    expect(competingResult.queued).toBe(0);
    expect(competingResult.deferred).toBe(1);
    expect((await readPiFollowupAbortRecovery(competing.store, 100))?.state).toBe("starting");
    expect((await competing.store.listInflight(10)).map((row) => row.id)).toEqual([50]);
  });

  test("starting retry reruns the CI gate and persists the deferral ladder", async () => {
    const startWithFailedEnqueue = async (store: MemoryReviewJobStore) => {
      const wrapped = copyStoreForFaults(store);
      let fail = true;
      wrapped.enqueueIssue = (async (job: IssueJob) => {
        if (fail) throw new Error("ledger blip");
        return store.enqueueIssue(job);
      }) as never;
      await tick(wrapped, forge().api, NOW);
      expect((await readPiFollowupAbortRecovery(store, 100))?.state).toBe("starting");
      fail = false;
      return wrapped;
    };

    const greenStore = new MemoryReviewJobStore();
    seed(greenStore, failedRow());
    const greenStart = await startWithFailedEnqueue(greenStore);
    const green = forge({ statuses: [{ context: "ci/build", state: "success" }], checkRuns: [] });
    const retired = await tick(greenStart, green.api, NOW + MINUTE);
    expect(retired.queued).toBe(0);
    expect(retired.settled).toBe(1);
    expect((await readPiFollowupAbortRecovery(greenStore, 100))?.state).toBe("retired");
    expect(await greenStore.listInflight(10)).toHaveLength(0);

    const pendingStore = new MemoryReviewJobStore();
    seed(pendingStore, failedRow());
    const pendingStart = await startWithFailedEnqueue(pendingStore);
    const pendingForge = forge({ statuses: [{ context: "ci/build", state: "pending" }], checkRuns: [] });
    const firstDefer = await tick(pendingStart, pendingForge.api, NOW + MINUTE);
    expect(firstDefer.deferred).toBe(1);
    let pendingRec = await readPiFollowupAbortRecovery(pendingStore, 100);
    expect(pendingRec).toMatchObject({ state: "starting", deferrals: 1, dueAtMs: NOW + 2 * MINUTE });
    const early = await tick(pendingStart, pendingForge.api, NOW + 2 * MINUTE - 1);
    expect(early.scanned).toBe(0);
    const secondDefer = await tick(pendingStart, pendingForge.api, NOW + 2 * MINUTE);
    expect(secondDefer.deferred).toBe(1);
    pendingRec = await readPiFollowupAbortRecovery(pendingStore, 100);
    expect(pendingRec).toMatchObject({ state: "starting", deferrals: 2, dueAtMs: NOW + 4 * MINUTE });

    const limitedStore = new MemoryReviewJobStore();
    seed(limitedStore, failedRow());
    const limitedStart = await startWithFailedEnqueue(limitedStore);
    const resetAt = NOW + 10 * MINUTE;
    const limited = forge({
      getPR: async () => {
        throw attachGithubRateLimitInfo(
          new Error("GitHub API GET /pulls/1284 → 429: rate limit exceeded"),
          githubRateLimitInfoFromParts({
            status: 429,
            headers: { reset: String(Math.floor(resetAt / 1000)), remaining: "0" },
            body: "rate limit exceeded",
            nowMs: NOW + MINUTE,
          })
        );
      },
    });
    const limitedResult = await tick(limitedStart, limited.api, NOW + MINUTE);
    expect(limitedResult.deferred).toBe(1);
    expect(await readPiFollowupAbortRecovery(limitedStore, 100)).toMatchObject({
      state: "starting",
      deferrals: 1,
      dueAtMs: resetAt,
    });
  });

  test("coalesced recovery parks only its recovery cause durably before retiring", async () => {
    const key = `follow-up:o/r#1284:${HEAD}`;
    const normalJob = (delivery: string): IssueJob => ({
      delivery,
      owner: "o",
      repo: "r",
      issueNumber: 7,
      action: "completed",
      title: "ordinary",
      body: "",
      htmlUrl: "",
      issueUpdatedAt: new Date(NOW).toISOString(),
      defaultBranch: "main",
      cloneUrl: "",
      receivedAt: new Date(NOW).toISOString(),
      mode: "follow-up",
      prNumber: 1284,
      headSha: HEAD,
      trigger: { event: "issue_comment", sender: "github" },
    });
    const wrapWithPendingOrdinaryWake = (store: MemoryReviewJobStore, failPark?: () => boolean) => {
      const wrapped = copyStoreForFaults(store);
      const original = store.enqueueIssue.bind(store);
      let injected = false;
      wrapped.enqueueIssue = (async (job: IssueJob) => {
        if (!injected && isAbortRetryDelivery(job.delivery)) {
          injected = true;
          await original(normalJob("normal-wake-1"));
          await original(normalJob("normal-wake-2"));
        }
        return original(job);
      }) as never;
      if (failPark) {
        const baseWake = store.wakeCauses;
        (wrapped as unknown as Record<string, unknown>).wakeCauses = {
          list: (jobKey: string, state?: "pending" | "promoted" | "parked") => baseWake.list(jobKey, state),
          parkPendingByDelivery: async (jobKey: string, delivery: string, reason: string) => {
            if (failPark()) throw new Error("wake park blip");
            return baseWake.parkPendingByDelivery(jobKey, delivery, reason);
          },
        };
      }
      return wrapped;
    };

    const immediateStore = new MemoryReviewJobStore();
    seed(immediateStore, failedRow({ id: 100 }));
    const immediate = await tick(wrapWithPendingOrdinaryWake(immediateStore), forge().api, NOW);
    expect(immediate.queued).toBe(0);
    expect(immediate.settled).toBe(1);
    expect((await readPiFollowupAbortRecovery(immediateStore, 100))?.state).toBe("retired");
    expect((await immediateStore.wakeCauses.list(key, "pending")).map((cause) => cause.delivery)).toEqual([
      "normal-wake-2",
    ]);
    expect(await immediateStore.listInflight(10)).toHaveLength(1);

    const retryStore = new MemoryReviewJobStore();
    seed(retryStore, failedRow({ id: 100 }));
    let parkFails = true;
    const failing = wrapWithPendingOrdinaryWake(retryStore, () => parkFails);
    const deferred = await tick(failing, forge().api, NOW);
    expect(deferred.queued).toBe(0);
    expect(deferred.deferred).toBe(1);
    expect(await readPiFollowupAbortRecovery(retryStore, 100)).toMatchObject({
      state: "starting",
      parkPending: true,
      recoveryDelivery: "pi-abort-retry:100",
    });
    expect((await retryStore.wakeCauses.list(key, "pending")).map((cause) => cause.delivery).sort()).toEqual([
      "normal-wake-2",
      "pi-abort-retry:100",
    ]);
    parkFails = false;
    const restarted = copyStoreForFaults(retryStore);
    const redAfter = forge();
    const repaired = await tick(restarted, redAfter.api, NOW + MINUTE);
    expect(repaired.queued).toBe(0);
    expect(repaired.settled).toBe(1);
    expect(redAfter.calls.getPR).toBe(0);
    expect((await readPiFollowupAbortRecovery(retryStore, 100))?.state).toBe("retired");
    expect((await retryStore.wakeCauses.list(key, "pending")).map((cause) => cause.delivery)).toEqual([
      "normal-wake-2",
    ]);
  });

  test("pending transition retries keep their deadline and report exhaustion once applied", async () => {
    const store = new MemoryReviewJobStore();
    seed(store, failedRow({ id: 100 }));
    const claimed = await claimPiFollowupAbortRecovery(
      store,
      {
        sourceJobId: 100,
        owner: "o",
        repo: "r",
        prNumber: 1284,
        headSha: HEAD,
        error: "pi worker failed: The operation was aborted.",
        issueNumber: 7,
      },
      NOW,
      MINUTE
    );
    expect(claimed).toBeDefined();
    const expected = { state: claimed!.state, checks: claimed!.checks };
    const target: PiFollowupAbortRecovery = {
      ...claimed!,
      checks: claimed!.checks + 1,
      state: "exhausted",
      dueAtMs: NOW + MINUTE,
      retiredReason: "aborted twice",
      retiredAtMs: NOW,
      headSettled: true,
      sitPending: true,
      updatedAtMs: NOW,
    };
    await recordTransition(store, 100, target, expected, NOW, 1, () => undefined);
    expect(await listDuePiFollowupAbortPendingTransitions(store, NOW + MINUTE - 1, 10)).toHaveLength(0);
    const due = await listDuePiFollowupAbortPendingTransitions(store, NOW + MINUTE, 10);
    expect(due).toHaveLength(1);
    expect(due[0]?.nextAtMs).toBe(NOW + MINUTE);
    expect(due[0]?.attempts).toBe(1);
    await recordTransition(store, 100, target, expected, NOW + 30_000, 1, () => undefined);
    const preserved = await listDuePiFollowupAbortPendingTransitions(store, NOW + MINUTE, 10);
    expect(preserved[0]?.nextAtMs).toBe(NOW + MINUTE);
    expect(preserved[0]?.attempts).toBe(1);
    const result = { settled: 0, deferred: 0, exhausted: 0 };
    expect(await processDuePendingEffects(store, NOW + MINUTE, () => undefined, result)).toBe(true);
    expect(result.exhausted).toBe(1);
    const rec = await readPiFollowupAbortRecovery(store, 100);
    expect(rec?.state).toBe("exhausted");
    expect(rec?.sitPending).toBe(true);
    expect(await readPiFollowupAbortPendingTransition(store, 100)).toBeUndefined();
  });

  test("a racing retire preserves a committed terminal state and pending exhaustion sit", async () => {
    const store = new MemoryReviewJobStore();
    seed(store, failedRow({ id: 100 }));
    const claimed = await claimPiFollowupAbortRecovery(
      store,
      {
        sourceJobId: 100,
        owner: "o",
        repo: "r",
        prNumber: 1284,
        headSha: HEAD,
        error: "pi worker failed: The operation was aborted.",
        issueNumber: 7,
      },
      NOW,
      MINUTE
    );
    expect(claimed).toBeDefined();
    const expected = { state: claimed!.state, checks: claimed!.checks };
    const retiring: PiFollowupAbortRecovery = {
      ...claimed!,
      checks: claimed!.checks + 1,
      state: "retired",
      dueAtMs: NOW + MINUTE,
      retiredReason: "CI green",
      retiredAtMs: NOW,
      headSettled: true,
      sitPending: false,
      updatedAtMs: NOW,
    };
    await recordTransition(store, 100, retiring, expected, NOW, 1, () => undefined);
    const exhausted: PiFollowupAbortRecovery = {
      ...claimed!,
      checks: claimed!.checks + 1,
      state: "exhausted",
      dueAtMs: NOW + MINUTE,
      retiredReason: "aborted twice",
      retiredAtMs: NOW,
      headSettled: true,
      sitPending: true,
      updatedAtMs: NOW,
    };
    expect(await writePiFollowupAbortRecovery(store, exhausted, expected)).toBe(true);
    const result = { settled: 0, deferred: 0, exhausted: 0 };
    expect(await processDuePendingEffects(store, NOW + MINUTE, () => undefined, result)).toBe(true);
    expect(result.settled).toBe(0);
    const rec = await readPiFollowupAbortRecovery(store, 100);
    expect(rec?.state).toBe("exhausted");
    expect(rec?.sitPending).toBe(true);
    const loser = { settled: 0, deferred: 0, exhausted: 0 };
    await retireRecoveryRecord(store, { ...claimed! }, "CI green", "retired", NOW + MINUTE + 1, () => undefined, loser);
    expect(loser.settled).toBe(0);
    expect((await readPiFollowupAbortRecovery(store, 100))?.state).toBe("exhausted");
    expect((await readPiFollowupAbortRecovery(store, 100))?.sitPending).toBe(true);
  });

  test("tick result shape and helpers keep the public surface", async () => {
    const store = new MemoryReviewJobStore();
    const result = await tick(store, forge().api, NOW);
    expect(result).toEqual({
      scanned: 0,
      queued: 0,
      settled: 0,
      deferred: 0,
      exhausted: 0,
    } satisfies AbortRetryTickResult);
    expect(isAbortFailureText("The operation was aborted.")).toBe(true);
    expect(isAbortRetryDelivery(abortRetryDeliveryFor(1))).toBe(true);
    expect(abortRetrySourceIdFor(abortRetryDeliveryFor(42))).toBe(42);
    const row = failedRow();
    expect(
      isAbortRetryCandidateRow(row, { forgeKind: "github", harnessMode: "pi" } satisfies AbortRetryCandidateFilter)
    ).toBe(true);
    const rec: PiFollowupAbortRecovery | undefined = await readPiFollowupAbortRecovery(store, 1);
    expect(rec).toBeUndefined();
    expect(await listPiFollowupAbortRecoveries(store)).toEqual([]);
    const live = await checkLiveAbortEligibility({
      api: forge().api as AbortRetryGateApi,
      owner: "o",
      repo: "r",
      prNumber: 1284,
      headSha: HEAD,
      rowIssueNumber: 7,
      policy: policy(),
      nowMs: NOW,
      logger: () => undefined,
    });
    expect(live.action).toBe("ok");
    const pr: LivePr = openPr();
    expect(pr.state).toBe("open");
    expect(PI_FOLLOWUP_ABORT_RECOVERY_TABLE).toBeTruthy();
    expect(PI_FOLLOWUP_ABORT_RECOVERY_SCHEMA_SQL).toContain(PI_FOLLOWUP_ABORT_RECOVERY_TABLE);
  });
});
