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
  GithubRateLimitWaitError,
  githubRateLimitDelayMs,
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

describe("githubRateLimitDelayMs", () => {
  test("latest stated deadline wins, whether reset or Retry-After is later", () => {
    const now = 1_700_000_000_000;
    const both = (resetAtMs: number, retryAfterSec: number) =>
      attachGithubRateLimitInfo(
        new Error("GitHub API GET \u2192 403 : API rate limit exceeded"),
        githubRateLimitInfoFromParts({
          status: 403,
          headers: {
            remaining: "0",
            reset: String(Math.floor(resetAtMs / 1000)),
            retryAfter: String(retryAfterSec),
          },
          body: "API rate limit exceeded",
          nowMs: now,
        })
      );
    // Short Retry-After does not cut a later reset short.
    expect(githubRateLimitDelayMs(both(now + 20 * 60_000, 60), now)).toBe(20 * 60_000);
    // A later Retry-After wins over an earlier reset.
    expect(githubRateLimitDelayMs(both(now + 60_000, 1_200), now)).toBe(1_200_000);
  });

  test("secondary without headers waits a minute; non-rate-limit errors wait nothing", () => {
    const now = 1_700_000_000_000;
    const secondary = attachGithubRateLimitInfo(
      new Error("GitHub API GET \u2192 403 : secondary rate limit"),
      githubRateLimitInfoFromParts({ status: 403, headers: {}, body: "secondary rate limit", nowMs: now })
    );
    expect(githubRateLimitDelayMs(secondary, now)).toBe(60_000);
    expect(githubRateLimitDelayMs(permissionsError(), now)).toBeUndefined();
    expect(githubRateLimitDelayMs(giteaRateLimitShapedError(), now)).toBeUndefined();
    // An ordinary response merely carrying x-ratelimit-reset is not a limit.
    const notFound = attachGithubRateLimitInfo(
      new Error("GitHub API GET \u2192 404 : Not Found"),
      githubRateLimitInfoFromParts({
        status: 404,
        headers: { remaining: "1", reset: String(Math.floor((now + 20 * 60_000) / 1000)) },
        body: "Not Found",
        nowMs: now,
      })
    );
    expect(githubRateLimitDelayMs(notFound, now)).toBeUndefined();
  });

  test("a pre-classified wait takes the later of its backoff and reset", () => {
    const now = 1_700_000_000_000;
    const wait = new GithubRateLimitWaitError({
      action: "requeue",
      count: 1,
      firstHitAt: now,
      backoffMs: 120_000,
      marker: encodeGithubRateLimitMarker(1, now, now + 600_000),
      resetAtMs: now + 600_000,
      budgetRemainingMs: GITHUB_RATE_LIMIT_WAIT_BUDGET_MS,
    });
    expect(githubRateLimitDelayMs(wait, now)).toBe(600_000);
    expect(githubRateLimitDelayMs(wait, now + 500_000)).toBe(120_000);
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
  test("no wait marker, settles failed without a rate-limit reason", async () => {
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
      // A real 403 never parks as a rate-limit wait: the row stays in-flight
      // (leased, not queued with a wait marker) and keeps its attempt.
      const rows = await store.listInflight(10);
      expect(rows).toHaveLength(1);
      for (const row of rows) {
        expect(isGithubRateLimitWaitMarker(row.error)).toBe(false);
      }
      expect(isGithubRateLimitError(permissionsError())).toBe(false);
      // Drive the retry to terminal: reclaim counts attempts and publishes
      // max-attempts failure. The job really settles failed (not waiting,
      // not stuck on a rate-limit reason).
      const { reclaimExpiredWorkerJobs } = await import("../src/worker.ts");
      const terminal = await (async () => {
        for (let i = 0; i < 5; i++) {
          const inflight = await store.listInflight(10);
          if (inflight.length === 0) break;
          // Expire the lease so reclaim counts the next attempt.
          for (const row of inflight) {
            if (row.state === "leased" && row.leasedBy) {
              await store.expireLease(row.id, row.leasedBy, new Date()).catch(() => undefined);
            }
          }
          await reclaimExpiredWorkerJobs(store, 2, () => undefined, {
            api: api as never,
            botUsername: "jumi",
          });
          // Retry the failed attempt (permissions still 403) until attempts run out.
          const again = await store.listInflight(10);
          if (again.length === 0) break;
          const leased = again.find((r) => r.state === "queued");
          if (!leased) break;
          await processWorkerTick(store, config, api as never, `worker-${i + 2}`, {
            followUp: async () => {
              throw permissionsError();
            },
          });
        }
        return await store.listInflight(10);
      })();
      // After max attempts the ledger has no in-flight rows left.
      expect(terminal).toHaveLength(0);
      const stored = (
        store as unknown as { rows: Array<{ state: string; error: string | null; resultReason: string | null }> }
      ).rows;
      expect(stored.length).toBeGreaterThan(0);
      for (const row of stored) {
        expect(row.state).not.toBe("queued");
        expect(row.state).not.toBe("leased");
        expect(isGithubRateLimitWaitMarker(row.error)).toBe(false);
        expect(row.error ?? row.resultReason ?? "").not.toContain("GitHub rate limit wait exhausted");
      }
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

describe("stated waits do not consume the budget", () => {
  test("first wait with a stated reset nearly the whole budget, then a retry-after waits again", () => {
    const firstHitAt = 1_700_000_000_000;
    // Primary reset 58 minutes after the first hit: nearly the whole hour budget.
    const resetAtMs = firstHitAt + 58 * 60 * 1000;
    const first = decideGithubRateLimitRetry(null, firstHitAt, resetAtMs - firstHitAt, resetAtMs, () => 0);
    expect(first.action).toBe("requeue");
    if (first.action !== "requeue") throw new Error("expected requeue");
    // Waking right after the stated reset, a secondary limit with only
    // retry-after must wait again instead of giving up.
    const wakeMs = firstHitAt + first.backoffMs;
    const secondNow = Math.max(wakeMs, resetAtMs) + 1_000;
    const second = decideGithubRateLimitRetry(first.marker, secondNow, 30_000, undefined, () => 0);
    expect(second.action).toBe("requeue");
    if (second.action !== "requeue") throw new Error("expected second requeue");
    expect(isGithubRateLimitWaitMarker(second.marker)).toBe(true);
  });

  test("unstated backoff still exhausts on the bounded budget", () => {
    const firstHitAt = 1_700_000_000_000;
    let marker: string | null = null;
    let now = firstHitAt;
    let last: ReturnType<typeof decideGithubRateLimitRetry> | undefined;
    // Repeated secondary hits with no reset and no retry-after back off on
    // the ladder; the hour budget still bounds them.
    for (let i = 0; i < 30; i++) {
      const decision = decideGithubRateLimitRetry(marker, now, undefined, undefined, () => 0);
      last = decision;
      if (decision.action === "exhaust") break;
      marker = decision.marker;
      now += decision.backoffMs;
      if (i > 25) break;
    }
    expect(last?.action).toBe("exhaust");
    if (last?.action !== "exhaust") throw new Error("expected exhaust");
    expect(last.reason).toBe(GITHUB_RATE_LIMIT_EXHAUSTED_REASON);
  });
});

describe("raw rate-limit errors clean the worktree like quota waits", () => {
  test("claimed loop detaches for raw GitHub rate-limit errors", async () => {
    const { beginClaimedWorktree, isClaimedEarlyResult, openClaimedLoop, runClaimedLoop } = await import(
      "../src/claimed_worktree.ts"
    );
    const { decideQuotaRetry, QuotaWaitError } = await import("../src/quota.ts");
    const { makeIssueJob, stripGitConfigArgs } = await import("./fixtures.ts");
    const { withDirs } = await import("./harness/temp.ts");
    const fallbackEngine = async () => ({ status: "ok" as const });
    const loopAuth = {
      giteaUrl: "https://gitea.kirmanak.stream",
      giteaToken: "bot-token",
      botUsername: "jumi",
    };
    const collectDetaches = async (throwErr: () => Error | InstanceType<typeof QuotaWaitError>) => {
      let removes = 0;
      await withDirs(async (home, workdir) => {
        const gitCalls: string[][] = [];
        const git = async (args: string[]) => {
          gitCalls.push(stripGitConfigArgs(args));
          return "";
        };
        const claimed = await beginClaimedWorktree({
          job: makeIssueJob(),
          home,
          workdir,
          fallbackEngine: fallbackEngine as never,
          gitRunner: git as never,
          useClaim: false,
        });
        if (isClaimedEarlyResult(claimed)) throw new Error("expected session");
        const loop = openClaimedLoop(claimed, { ...loopAuth, heartbeatIntervalMs: 0 });
        await runClaimedLoop(
          loop,
          undefined,
          async () => {
            throw throwErr();
          },
          async () => undefined
        ).catch((err) => err);
        removes = gitCalls.filter((args) => args[0] === "worktree" && args[1] === "remove").length;
      });
      return removes;
    };
    const quotaDecision = decideQuotaRetry(null, Date.now(), 60_000, () => 0);
    if (quotaDecision.action !== "requeue") throw new Error("expected quota requeue");
    const quotaRemoves = await collectDetaches(() => new QuotaWaitError(quotaDecision));
    expect(quotaRemoves).toBeGreaterThan(0);
    const rawRemoves = await collectDetaches(() => primaryError(Date.now() + 60_000));
    expect(rawRemoves).toBeGreaterThan(0);
    expect(rawRemoves).toBe(quotaRemoves);
  });
});

describe("engine tick requeues rate-limited reviews without using an attempt", () => {
  test("raw GitHub rate limit on a review requeues with a marker and keeps the attempt", async () => {
    const { processEngineTick } = await import("../src/server.ts");
    const { makeReviewApi } = await import("./fakes/forge.ts");
    const { makeConfig, makeJob } = await import("./fixtures.ts");
    const { withWorkspace } = await import("./harness/temp.ts");
    const { frozenGit } = await import("./harness/git.ts");
    await withWorkspace(async (workspace) => {
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      const before = await store.listInflight(10);
      expect(before).toHaveLength(1);
      const attemptBefore = before[0]?.attempt ?? 0;
      const resetAtMs = Date.now() + 120_000;
      const api = makeReviewApi({
        getPR: async () => {
          throw primaryError(resetAtMs);
        },
      });
      const config = makeConfig({ workdir: workspace, home: workspace, forge: "github" as never });
      const result = await processEngineTick(store, config, api as never, "engine-1", {
        gitRunner: frozenGit(),
        workspacePreparer: async () => undefined,
        verdictContract: "legacy" as const,
        openCodeRunner: async () => {
          throw new Error("must not run while rate-limited at getPR");
        },
      });
      expect(result).toBe("processed");
      const waiting = await store.listInflight(10);
      expect(waiting).toHaveLength(1);
      expect(waiting[0]?.state).toBe("queued");
      expect(isGithubRateLimitWaitMarker(waiting[0]?.error)).toBe(true);
      expect(waiting[0]?.attempt).toBe(attemptBefore);
    });
  });
});

describe("rate-limit give-up never fails on GitHub writes", () => {
  test("review exhaust settles with the rate-limit reason when stuck comment/status throw", async () => {
    const { processEngineTick } = await import("../src/server.ts");
    const { makeReviewApi } = await import("./fakes/forge.ts");
    const { makeConfig, makeJob } = await import("./fixtures.ts");
    const { withWorkspace } = await import("./harness/temp.ts");
    const { frozenGit } = await import("./harness/git.ts");
    await withWorkspace(async (workspace) => {
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      const before = await store.listInflight(10);
      expect(before).toHaveLength(1);
      const attemptBefore = before[0]?.attempt ?? 0;
      // Previous waits already used 23 attempts: park the row with that marker
      // so the next hit exhausts. Requeue with no backoff so it is leasable.
      const rowId = before[0]?.id;
      if (rowId == null) throw new Error("expected a row");
      const prevMarker = encodeGithubRateLimitMarker(23, Date.now() - 1_000, Date.now() - 500);
      const leased = await store.leaseJobById(rowId, "setup-1", 60_000, new Date());
      expect(leased.leased).toBe(true);
      if (!leased.leased) throw new Error("expected a lease");
      expect(await store.requeueInfra(rowId, "setup-1", 0, prevMarker, new Date())).toBe(true);
      const api = makeReviewApi({
        getPR: async () => {
          throw primaryError(Date.now() + 60_000);
        },
        createIssueComment: async () => {
          throw primaryError(Date.now() + 60_000);
        },
        updateIssueComment: async () => {
          throw primaryError(Date.now() + 60_000);
        },
        createCommitStatus: async () => {
          throw primaryError(Date.now() + 60_000);
        },
      });
      const config = makeConfig({ workdir: workspace, home: workspace, forge: "github" as never });
      const result = await processEngineTick(
        store,
        config,
        api as never,
        "engine-1",
        {
          gitRunner: frozenGit(),
          workspacePreparer: async () => undefined,
          verdictContract: "legacy" as const,
          previousError: prevMarker,
          openCodeRunner: async () => {
            throw primaryError(Date.now() + 60_000);
          },
        },
        () => undefined
      );
      expect(result).toBe("processed");
      // The review settled with the rate-limit reason and without consuming
      // an attempt via lease expiry, even though the stuck comment and the
      // commit status threw rate-limit 403s (best-effort GitHub writes).
      const stored = (
        store as unknown as {
          rows: Array<{
            kind: string;
            state: string;
            attempt: number;
            error: string | null;
            resultReason: string | null;
          }>;
        }
      ).rows;
      expect(stored.length).toBeGreaterThan(0);
      const reviewRows = stored.filter((r) => r.kind === "review");
      expect(reviewRows.length).toBeGreaterThan(0);
      const row = reviewRows[0];
      expect(["skipped", "failed"]).toContain(row?.state);
      expect(row?.attempt).toBe(attemptBefore);
      const reason = row?.error ?? row?.resultReason ?? "";
      expect(reason).toContain("rate limit");
      expect(reason).toBe(GITHUB_RATE_LIMIT_EXHAUSTED_REASON);
    });
  });
});
