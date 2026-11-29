import { describe, expect, test } from "bun:test";
import { buildBoardGroups } from "../src/board.ts";
import { forgeRequestError } from "../src/forge_errors.ts";
import {
  attachGithubRateLimitInfo,
  decideGithubRateLimitRetry,
  describeGithubRateLimitWait,
  encodeGithubRateLimitMarker,
  GITHUB_RATE_LIMIT_EXHAUSTED_REASON,
  GITHUB_RATE_LIMIT_WAIT_BUDGET_MS,
  githubRateLimitInfoFromParts,
  isGithubRateLimitError,
  isGithubRateLimitWaitError,
  isGithubRateLimitWaitMarker,
} from "../src/github_rate_limit.ts";
import { gateShipAfterOpenCode } from "../src/issue_recheck.ts";
import { disabledKickWhy, isKickableReviewRow } from "../src/kick.ts";
import { parseSkipWhy } from "../src/pr_decision.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeComment, makeIssue, makeIssueJob, makeWorkerConfig } from "./fixtures.ts";
import { withDirs } from "./harness/temp.ts";

function primaryError(resetAtMs: number): Error {
  const resetSec = Math.floor(resetAtMs / 1000);
  const body = "API rate limit exceeded for installation ID 123.";
  const err = forgeRequestError({
    service: "GitHub API",
    method: "GET",
    url: "https://api.github.com/repos/o/r/issues/1/comments",
    status: 403,
    body,
    secrets: [],
  });
  return attachGithubRateLimitInfo(
    err,
    githubRateLimitInfoFromParts({ status: 403, headers: { remaining: "0", reset: String(resetSec) }, body })
  );
}

function secondaryRetryOnlyError(retryAfterSec: number): Error {
  const body = "Something went wrong";
  const err = forgeRequestError({
    service: "GitHub API",
    method: "GET",
    url: "https://api.github.com/repos/o/r/issues/1",
    status: 403,
    body,
    secrets: [],
  });
  return attachGithubRateLimitInfo(
    err,
    githubRateLimitInfoFromParts({ status: 403, headers: { retryAfter: String(retryAfterSec) }, body })
  );
}

function permissionsError(): Error {
  const body = "Resource not accessible by integration";
  const err = forgeRequestError({
    service: "GitHub API",
    method: "GET",
    url: "https://api.github.com/repos/o/r/issues/1",
    status: 403,
    body,
    secrets: [],
  });
  return attachGithubRateLimitInfo(err, githubRateLimitInfoFromParts({ status: 403, headers: {}, body }));
}

function giteaRateLimitShapedError(): Error {
  const body = "API rate limit exceeded";
  return forgeRequestError({
    service: "Gitea API",
    method: "GET",
    url: "https://gitea.example/api/v1/repos/o/r/issues/1/comments",
    status: 403,
    body,
    secrets: [],
  });
}

describe("github rate limit detection", () => {
  test("primary 403 with remaining 0 is a rate limit, permissions 403 is not", () => {
    const now = Date.now();
    expect(isGithubRateLimitError(primaryError(now + 60_000))).toBe(true);
    expect(isGithubRateLimitError(permissionsError())).toBe(false);
  });

  test("secondary with only retry-after is a rate limit", () => {
    expect(isGithubRateLimitError(secondaryRetryOnlyError(30))).toBe(true);
  });

  test("Gitea 403 never counts, even with rate-limit shape", () => {
    expect(isGithubRateLimitError(giteaRateLimitShapedError())).toBe(false);
  });

  test("non-403 statuses never count", () => {
    const body = "API rate limit exceeded";
    const err = forgeRequestError({
      service: "GitHub API",
      method: "GET",
      url: "https://api.github.com/repos/o/r/issues/1",
      status: 500,
      body,
      secrets: [],
    });
    const withInfo = attachGithubRateLimitInfo(err, githubRateLimitInfoFromParts({ status: 500, headers: {}, body }));
    expect(isGithubRateLimitError(withInfo)).toBe(false);
  });
});

describe("github rate limit wait budget", () => {
  test("reset wait encodes the reset and jitter-free backoff covers it", () => {
    const now = 1_700_000_000_000;
    const resetAtMs = now + 90_000;
    const decision = decideGithubRateLimitRetry(null, now, 90_000, resetAtMs, () => 0);
    expect(decision.action).toBe("requeue");
    if (decision.action !== "requeue") throw new Error("expected requeue");
    expect(decision.backoffMs).toBe(90_000);
    expect(isGithubRateLimitWaitMarker(decision.marker)).toBe(true);
    expect(describeGithubRateLimitWait(decision.marker, now)).toContain(new Date(resetAtMs).toISOString());
  });

  test("budget exhaust settles with a rate-limit reason the board requeues", () => {
    const firstHitAt = 1_700_000_000_000;
    const prev = encodeGithubRateLimitMarker(23, firstHitAt, firstHitAt + 60_000);
    const decision = decideGithubRateLimitRetry(
      prev,
      firstHitAt + GITHUB_RATE_LIMIT_WAIT_BUDGET_MS,
      undefined,
      undefined,
      () => 0
    );
    expect(decision.action).toBe("exhaust");
    if (decision.action !== "exhaust") throw new Error("expected exhaust");
    expect(decision.reason).toContain("rate limit");
    expect(decision.reason).toBe(GITHUB_RATE_LIMIT_EXHAUSTED_REASON);
    // Review rows with this reason stay kickable (same-commit requeue).
    const reviewRow = {
      state: "failed",
      resultMarkdown: null,
      resultReason: decision.reason,
      error: decision.reason,
    } as unknown as Parameters<typeof isKickableReviewRow>[0];
    expect(isKickableReviewRow(reviewRow)).toBe(true);
    expect(disabledKickWhy(decision.reason)).toBeUndefined();
    // Worker rows with this reason latch as implement-latch (stuck kick).
    const parsed = parseSkipWhy(decision.reason);
    expect(parsed.latches).toBe(true);
    expect(parsed.sit).toBe("implement-latch");
  });
});

describe("follow-up comment fetch primary limit waits without consuming an attempt", () => {
  test("queued with marker, then succeeds after reset", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const config = makeWorkerConfig({ home, workdir });
      const nowMs = Date.now();
      const resetAtMs = nowMs + 120_000;
      let calls = 0;
      const api = makeIssueApi({
        getIssue: async () => makeIssue(),
        listIssueComments: async () => {
          calls++;
          if (calls === 1) throw primaryError(resetAtMs);
          return [makeComment({ id: 1, body: "hello" })];
        },
        listPullReviews: async () => [],
        listPullReviewComments: async () => [],
        listOpenPulls: async () => [],
        getPR: async () => {
          throw new Error("unexpected getPR");
        },
        findStickyIssueComment: async () => undefined,
        createIssueComment: async (_o: string, _r: string, _i: number, body: string) => makeComment({ body }),
        updateIssueComment: async (_o: string, _r: string, id: number, body: string) => makeComment({ id, body }),
        listCommitStatuses: async () => [],
        listCheckRuns: async () => [],
        listActionJobs: async () => [],
        getActionJobLogs: async () => "",
        getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
        getRepoFile: async () => ({ found: false }),
      });
      const job = makeIssueJob({ mode: "follow-up", issueNumber: 12, prNumber: 127, headSha: "abc123" } as Partial<
        ReturnType<typeof makeIssueJob>
      >);
      await store.enqueueIssue(job);
      const before = await store.listInflight(10);
      expect(before).toHaveLength(1);
      const attemptBefore = before[0]?.attempt ?? 0;

      // First tick: comment fetch hits the primary limit. The job must not
      // settle failed/skipped; it waits with a marker and keeps its attempt.
      const first = await processWorkerTick(store, config, api as never, "worker-1", {
        followUp: async (opts) => {
          await opts.api.listIssueComments(opts.job.owner, opts.job.repo, 127);
          return { status: "no-changes" as const };
        },
      });
      expect(first).toBe("processed");
      const waiting = await store.listInflight(10);
      expect(waiting).toHaveLength(1);
      expect(waiting[0]?.state).toBe("queued");
      expect(isGithubRateLimitWaitMarker(waiting[0]?.error)).toBe(true);
      expect(waiting[0]?.attempt).toBe(attemptBefore);
      expect(calls).toBe(1);

      // Still inside the wait window: no lease, no run.
      expect(
        await processWorkerTick(store, config, api as never, "worker-1", {
          followUp: async () => {
            throw new Error("must not run inside the rate-limit wait");
          },
        })
      ).toBe("idle");

      // After the reset the same head runs and succeeds.
      const waitingRow = waiting[0];
      expect(waitingRow?.leasedUntil).not.toBeNull();
      const resetMs = waitingRow?.leasedUntil ?? resetAtMs;
      const realNow = Date.now;
      (Date as unknown as { now: () => number }).now = () => Math.max(realNow(), resetMs + 1_000);
      try {
        const second = await processWorkerTick(store, config, api as never, "worker-1", {
          followUp: async (opts) => {
            const comments = await opts.api.listIssueComments(opts.job.owner, opts.job.repo, 127);
            expect(comments.map((c) => c.body)).toContain("hello");
            return { status: "no-changes" as const };
          },
        });
        expect(second).toBe("processed");
      } finally {
        (Date as unknown as { now: () => number }).now = realNow;
      }
      expect(calls).toBe(2);
      const after = await store.listInflight(10);
      expect(after).toHaveLength(0);
    });
  });
});

describe("re-check-issue path waits on rate limit", () => {
  test("primary-limit getIssue throws wait instead of skipping", async () => {
    const resetAtMs = Date.now() + 60_000;
    let calls = 0;
    const api = {
      getIssue: async () => {
        calls++;
        if (calls === 1) throw primaryError(resetAtMs);
        return makeIssue();
      },
      closePullRequest: async () => undefined,
      findStickyIssueComment: async () => undefined,
      createIssueComment: async () => makeComment({}),
      updateIssueComment: async () => makeComment({}),
    };
    const gate = await gateShipAfterOpenCode({
      api: api as never,
      owner: "o",
      repo: "r",
      issueNumber: 1,
      botUsername: "jumi",
      snapshot: { title: "t", body: "b" },
      continueOpenCode: async () => undefined,
    }).catch((err) => err);
    expect(isGithubRateLimitWaitError(gate)).toBe(true);
    expect(calls).toBe(1);
  });

  test("secondary with only retry-after waits instead of skipping", async () => {
    const api = {
      getIssue: async () => {
        throw secondaryRetryOnlyError(45);
      },
      closePullRequest: async () => undefined,
      findStickyIssueComment: async () => undefined,
      createIssueComment: async () => makeComment({}),
      updateIssueComment: async () => makeComment({}),
    };
    const gate = await gateShipAfterOpenCode({
      api: api as never,
      owner: "o",
      repo: "r",
      issueNumber: 1,
      botUsername: "jumi",
      snapshot: { title: "t", body: "b" },
      continueOpenCode: async () => undefined,
    }).catch((err) => err);
    expect(isGithubRateLimitWaitError(gate)).toBe(true);
  });
});

describe("permissions 403 still fails as today", () => {
  test("no wait marker, no wait error", async () => {
    await withDirs(async (home, workdir) => {
      const store = new MemoryReviewJobStore();
      const config = makeWorkerConfig({ home, workdir });
      const api = makeIssueApi({
        getIssue: async () => makeIssue(),
        listIssueComments: async () => [makeComment({})],
        listPullReviews: async () => [],
        listPullReviewComments: async () => [],
        listOpenPulls: async () => [],
        getPR: async () => {
          throw new Error("unexpected");
        },
        findStickyIssueComment: async () => undefined,
        createIssueComment: async (_o: string, _r: string, _i: number, body: string) => makeComment({ body }),
        updateIssueComment: async (_o: string, _r: string, id: number, body: string) => makeComment({ id, body }),
        listCommitStatuses: async () => [],
        listCheckRuns: async () => [],
        listActionJobs: async () => [],
        getActionJobLogs: async () => "",
        getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
        getRepoFile: async () => ({ found: false }),
      });
      const job = makeIssueJob({ mode: "follow-up", issueNumber: 13, prNumber: 128, headSha: "def456" } as Partial<
        ReturnType<typeof makeIssueJob>
      >);
      await store.enqueueIssue(job);
      const result = await processWorkerTick(store, config, api as never, "worker-1", {
        followUp: async () => {
          throw permissionsError();
        },
      });
      expect(result).toBe("processed");
      const rows = await store.listInflight(10);
      // A real 403 never parks as a rate-limit wait.
      for (const row of rows) {
        expect(isGithubRateLimitWaitMarker(row.error)).toBe(false);
      }
      expect(isGithubRateLimitError(permissionsError())).toBe(false);
    });
  });
});

describe("board shows the rate-limit wait with its reset", () => {
  test("in-progress message names the reset instead of a stale repo-mutex sit", async () => {
    const store = new MemoryReviewJobStore();
    const resetAtMs = Date.now() + 180_000;
    const marker = encodeGithubRateLimitMarker(1, Date.now(), resetAtMs);
    const job = makeIssueJob({ mode: "follow-up", issueNumber: 14, prNumber: 129, headSha: "abc999" } as Partial<
      ReturnType<typeof makeIssueJob>
    >);
    await store.enqueueIssue(job);
    const rows = await store.listInflight(10);
    expect(rows).toHaveLength(1);
    // Park the row as a rate-limit wait: future lease + marker, same head.
    const rowId = rows[0]?.id;
    if (rowId == null) throw new Error("expected a row");
    const leased = await store.leaseJobById(rowId, "worker-1", 60_000, new Date());
    expect(leased.leased).toBe(true);
    if (!leased.leased) throw new Error("expected a lease");
    expect(await store.requeueInfra(rowId, "worker-1", 180_000, marker, new Date())).toBe(true);
    const groups = await buildBoardGroups(store);
    const waiting = groups.in_progress.find((item) => item.number === 14);
    expect(waiting).toBeDefined();
    expect(waiting?.message).toContain("GitHub rate limit");
    expect(waiting?.message).toContain(new Date(resetAtMs).toISOString());
  });
});
