import { describe, expect, test } from "bun:test";
import { makeIssueApi } from "../src/forge_fake.ts";
import { attachGithubRateLimitInfo } from "../src/github_rate_limit.ts";
import {
  admitFreshGithubPiIssueJob,
  decidePiFreshPrLookupRetry,
  isPiFreshPrLookupError,
  PI_FRESH_PR_LOOKUP_MAX_ATTEMPTS,
  PiFreshPrLookupError,
  runFreshGithubPiPrAdmission,
} from "../src/pi_fresh_pr_admission.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import { encodePiCreditDeferMarker } from "../src/pi_pool_hold.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import type { IssueApi, Pull } from "../src/ports.ts";
import { MemoryReviewJobStore, PI_FRESH_PR_LOOKUP_PREFIX } from "../src/review_jobs.ts";
import { processWorkerTick, reclaimExpiredWorkerJobs } from "../src/worker.ts";
import { makeIssueJob, makeWorkerConfig } from "./fixtures.ts";
import { withTempDirs } from "./harness/temp.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 1382;
const BOT = "jumi";
const LIVE_SHA = "liveheadsha1397";

function pull(overrides: Partial<Pull> = {}): Pull {
  return {
    number: 1397,
    title: "Fix the thing",
    body: `Fixes #${ISSUE}`,
    state: "open",
    html_url: `https://github.example/${OWNER}/${REPO}/pull/1397`,
    user: { login: "maintainer" },
    head: {
      ref: `jumi/issue-${ISSUE}-fix-the-thing`,
      sha: LIVE_SHA,
      repo: { full_name: `${OWNER}/${REPO}` },
    },
    base: { ref: "main", sha: "basesha" },
    merged: false,
    draft: false,
    created_at: "2026-05-23T00:00:00Z",
    updated_at: "2026-05-23T00:00:00Z",
    ...overrides,
  };
}

function gateApi(
  pulls: Pull[],
  listClosingIssues?: (o: string, r: string, n: number) => Promise<number[]>,
  listClosingIssuesForPulls?: (
    o: string,
    r: string,
    numbers: readonly number[]
  ) => Promise<Map<number, readonly number[]>>
) {
  let listCalls = 0;
  const api = {
    listOpenPulls: async () => {
      listCalls++;
      return pulls;
    },
    ...(listClosingIssues ? { listClosingIssues } : {}),
    ...(listClosingIssuesForPulls ? { listClosingIssuesForPulls } : {}),
  };
  return { api, listCalls: () => listCalls };
}

function gateArgs(pulls: Pull[], extra: Record<string, unknown> = {}) {
  const { api, listCalls } = gateApi(pulls, extra.listClosingIssues as never, extra.listClosingIssuesForPulls as never);
  return {
    args: {
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      botUsername: BOT,
      api,
      nowMs: () => 1_700_000_000_000,
      ...extra,
    },
    listCalls,
  };
}

/** Unrelated same-repo maintainer PRs: non-Jumi identity, so each one needs the forge closing lookup. */
function manyUnrelated(count: number): Pull[] {
  return Array.from({ length: count }, (_, i) =>
    pull({
      number: 3000 + i,
      title: `Unrelated ${i}`,
      body: "unrelated work",
      user: { login: "maintainer" },
      head: { ref: `feature-${i}`, sha: `sha${i}`, repo: { full_name: `${OWNER}/${REPO}` } },
    })
  );
}

describe("fresh GitHub Pi PR admission matching", () => {
  test("canonical-branch manual closer suppresses with the live PR and head", async () => {
    const { args } = gateArgs([pull()]);
    const result = await runFreshGithubPiPrAdmission(args as never);
    expect(result.admitted).toBe(false);
    if (!result.admitted) {
      expect(result.prNumber).toBe(1397);
      expect(result.headSha).toBe(LIVE_SHA);
      expect(result.reason).toContain("#1397");
      expect(result.reason).toContain(`${OWNER}/${REPO}#${ISSUE}`);
      expect(result.reason).toContain(LIVE_SHA);
    }
  });

  test("configured prefix and canonical fallback both identify a working PR", async () => {
    const custom = gateArgs(
      [
        pull({
          head: { ref: `custom/issue-${ISSUE}-x`, sha: LIVE_SHA, repo: { full_name: `${OWNER}/${REPO}` } },
          body: `Refs #${ISSUE}`,
        }),
      ],
      { branchPrefix: "custom" }
    );
    expect((await runFreshGithubPiPrAdmission(custom.args as never)).admitted).toBe(false);

    const fallback = gateArgs([pull()], { branchPrefix: "custom" });
    expect((await runFreshGithubPiPrAdmission(fallback.args as never)).admitted).toBe(false);
  });

  test("branch issue takes precedence over a non-closing reference to another issue", async () => {
    const pr = pull({ body: "Refs #999" });
    const own = gateArgs([pr]);
    expect((await runFreshGithubPiPrAdmission(own.args as never)).admitted).toBe(false);
    const other = gateArgs([pr]);
    const result = await runFreshGithubPiPrAdmission({ ...other.args, issueNumber: 999 } as never);
    expect(result.admitted).toBe(true);
  });

  test("eligible bot Refs suppresses; foreign Refs does not", async () => {
    const botRefs = gateArgs([
      pull({
        user: { login: BOT },
        head: { ref: "feature-x", sha: LIVE_SHA, repo: { full_name: `${OWNER}/${REPO}` } },
        body: `Refs #${ISSUE}`,
      }),
    ]);
    expect((await runFreshGithubPiPrAdmission(botRefs.args as never)).admitted).toBe(false);

    const foreignRefs = gateArgs([
      pull({
        head: { ref: "feature-x", sha: LIVE_SHA, repo: { full_name: `${OWNER}/${REPO}` } },
        body: `Refs #${ISSUE}`,
      }),
    ]);
    expect((await runFreshGithubPiPrAdmission(foreignRefs.args as never)).admitted).toBe(true);
  });

  test("draft Jumi Refs admits, but a draft's visible closing text suppresses", async () => {
    const noClosing = async () => [] as number[];
    const draftRefs = gateArgs([pull({ draft: true, body: `Refs #${ISSUE}` })], { listClosingIssues: noClosing });
    expect((await runFreshGithubPiPrAdmission(draftRefs.args as never)).admitted).toBe(true);

    const draftCloser = gateArgs([pull({ draft: true })], { listClosingIssues: noClosing });
    expect((await runFreshGithubPiPrAdmission(draftCloser.args as never)).admitted).toBe(false);
  });

  test("fork branch name alone admits; verified forge closing relationship suppresses", async () => {
    const fork = pull({
      user: { login: "contributor" },
      head: { ref: `jumi/issue-${ISSUE}-fix`, sha: LIVE_SHA, repo: { full_name: "contributor/demo" } },
      body: "work in progress",
    });
    const bare = gateArgs([fork], { listClosingIssues: async () => [] });
    expect((await runFreshGithubPiPrAdmission(bare.args as never)).admitted).toBe(true);

    const seen: Array<[string, string, number]> = [];
    const verified = gateArgs([fork], {
      listClosingIssues: async (o: string, r: string, n: number) => {
        seen.push([o, r, n]);
        return [ISSUE];
      },
    });
    expect((await runFreshGithubPiPrAdmission(verified.args as never)).admitted).toBe(false);
    expect(seen).toEqual([[OWNER, REPO, 1397]]);
  });

  test("same-repository non-Jumi PR gets the forge closing lookup", async () => {
    // A maintainer's feature-branch PR is same-repo, non-draft, and not a
    // Jumi identity, so neither the branch rule nor the visible parser
    // (the closing keyword sits in a code span) can decide it. The forge
    // closing relationship (e.g. from commit text) is decisive.
    const maintainerPr = pull({
      body: "```\nFixes #" + ISSUE + "\n```",
      title: "Fix the thing",
      user: { login: "maintainer" },
      head: { ref: "feature-x", sha: LIVE_SHA, repo: { full_name: `${OWNER}/${REPO}` } },
    });
    const absent = gateArgs([maintainerPr], { listClosingIssues: async () => [] });
    expect((await runFreshGithubPiPrAdmission(absent.args as never)).admitted).toBe(true);

    const seen: Array<[string, string, number]> = [];
    const verified = gateArgs([maintainerPr], {
      listClosingIssues: async (o: string, r: string, n: number) => {
        seen.push([o, r, n]);
        return [ISSUE];
      },
    });
    const result = await runFreshGithubPiPrAdmission(verified.args as never);
    expect(result.admitted).toBe(false);
    if (!result.admitted) {
      expect(result.prNumber).toBe(1397);
      expect(result.headSha).toBe(LIVE_SHA);
    }
    expect(seen).toEqual([[OWNER, REPO, 1397]]);
  });

  test("quoted, code, bare mention, and similar-title lookalikes admit", async () => {
    for (const body of [`> Fixes #${ISSUE}`, "```\nFixes #" + ISSUE + "\n```", `mention #${ISSUE}`, ""]) {
      // Non-Jumi feature branch: only the (blanked) text could identify
      // the issue, and a canonical branch would legitimately match.
      const { args } = gateArgs([
        pull({
          body,
          title: "Fix the thing part two",
          head: { ref: "feature-x", sha: LIVE_SHA, repo: { full_name: `${OWNER}/${REPO}` } },
        }),
      ]);
      expect((await runFreshGithubPiPrAdmission(args as never)).admitted).toBe(true);
    }
  });

  test("WIP Jumi branch work admits when nothing positively closes", async () => {
    const { args } = gateArgs([pull({ title: `WIP: fix`, body: `Refs #${ISSUE}` })], {
      listClosingIssues: async () => [],
    });
    expect((await runFreshGithubPiPrAdmission(args as never)).admitted).toBe(true);
  });

  test("stale closed hint cannot rule out a different live closer; moved head uses the live SHA", async () => {
    const closedHint = pull({
      number: 1390,
      state: "closed",
      head: { ref: `jumi/issue-${ISSUE}-old`, sha: "oldsha", repo: { full_name: `${OWNER}/${REPO}` } },
    });
    const { args } = gateArgs([closedHint, pull()], { hintPrNumber: 1390 });
    const result = await runFreshGithubPiPrAdmission(args as never);
    expect(result.admitted).toBe(false);
    if (!result.admitted) expect(result.prNumber).toBe(1397);

    const moved = gateArgs([pull()], { hintPrNumber: 1397 });
    const movedResult = await runFreshGithubPiPrAdmission(moved.args as never);
    expect(movedResult.admitted).toBe(false);
    if (!movedResult.admitted) expect(movedResult.reason).toContain(LIVE_SHA);
  });

  test("more than 50 unrelated open PRs admit through one batched forge closing lookup", async () => {
    const batchCalls: Array<readonly number[]> = [];
    let singleCalls = 0;
    const { args } = gateArgs(manyUnrelated(60), {
      listClosingIssues: async () => {
        singleCalls++;
        return [];
      },
      listClosingIssuesForPulls: async (_o: string, _r: string, numbers: readonly number[]) => {
        batchCalls.push([...numbers]);
        return new Map(numbers.map((n) => [n, [] as readonly number[]]));
      },
    });
    expect((await runFreshGithubPiPrAdmission(args as never)).admitted).toBe(true);
    expect(batchCalls).toHaveLength(1);
    expect(batchCalls[0]).toHaveLength(60);
    expect(singleCalls).toBe(0);
  });

  test("a forge-verified closer past the 50th candidate suppresses with its live head", async () => {
    const pulls = manyUnrelated(60);
    const last = pulls[59]!;
    const { args } = gateArgs(pulls, {
      listClosingIssuesForPulls: async (_o: string, _r: string, numbers: readonly number[]) =>
        new Map(numbers.map((n) => [n, n === last.number ? [ISSUE] : []])),
    });
    const result = await runFreshGithubPiPrAdmission(args as never);
    expect(result.admitted).toBe(false);
    if (!result.admitted) {
      expect(result.prNumber).toBe(last.number);
      expect(result.headSha).toBe(last.head.sha);
    }
  });

  test("per-PR forge fallback carries no cap below the scanned list bound", async () => {
    let calls = 0;
    const absent = gateArgs(manyUnrelated(60), {
      listClosingIssues: async () => {
        calls++;
        return [];
      },
    });
    expect((await runFreshGithubPiPrAdmission(absent.args as never)).admitted).toBe(true);
    expect(calls).toBe(60);

    calls = 0;
    const pulls = manyUnrelated(60);
    const last = pulls[59]!;
    const matched = gateArgs(pulls, {
      listClosingIssues: async (_o: string, _r: string, n: number) => {
        calls++;
        return n === last.number ? [ISSUE] : [];
      },
    });
    const result = await runFreshGithubPiPrAdmission(matched.args as never);
    expect(result.admitted).toBe(false);
    if (!result.admitted) expect(result.prNumber).toBe(last.number);
    expect(calls).toBe(60);
  });

  test("complete empty and unrelated reads admit ordinary implementation", async () => {
    expect((await runFreshGithubPiPrAdmission(gateArgs([]).args as never)).admitted).toBe(true);
    const unrelated = gateArgs([
      pull({ body: "Fixes #999", head: { ref: "feature", sha: LIVE_SHA, repo: { full_name: `${OWNER}/${REPO}` } } }),
    ]);
    expect((await runFreshGithubPiPrAdmission(unrelated.args as never)).admitted).toBe(true);
  });
});

describe("fresh GitHub Pi PR admission unknown decisions", () => {
  test("bounded ladder counts, backs off, and exhausts on the marker", () => {
    const now = 1_700_000_000_000;
    const first = decidePiFreshPrLookupRetry(null, now);
    expect(first.action).toBe("requeue");
    if (first.action === "requeue") {
      expect(first.count).toBe(1);
      expect(first.backoffMs).toBe(5_000);
      expect(first.marker).toBe(`${PI_FRESH_PR_LOOKUP_PREFIX}1:${now}`);
    }
    const prev = `${PI_FRESH_PR_LOOKUP_PREFIX}${PI_FRESH_PR_LOOKUP_MAX_ATTEMPTS - 1}:${now}`;
    expect(decidePiFreshPrLookupRetry(prev, now).action).toBe("exhaust");
  });

  test("missing decisive fields leave the decision unknown", async () => {
    const missingSha = gateArgs([
      pull({ head: { ref: `jumi/issue-${ISSUE}-x`, sha: "", repo: { full_name: `${OWNER}/${REPO}` } } }),
    ]);
    await expect(runFreshGithubPiPrAdmission(missingSha.args as never)).rejects.toThrowError(PiFreshPrLookupError);
  });

  test("returned failure and partial pagination throw the retryable lookup error", async () => {
    const failing = {
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      botUsername: BOT,
      api: {
        listOpenPulls: async () => {
          throw new Error("open pulls list is incomplete: fetched 50 of 120");
        },
      },
      nowMs: () => 1_700_000_000_000,
    };
    let caught: unknown;
    try {
      await runFreshGithubPiPrAdmission(failing as never);
    } catch (err) {
      caught = err;
    }
    expect(isPiFreshPrLookupError(caught)).toBe(true);
    if (isPiFreshPrLookupError(caught)) expect(caught.marker).toContain(`${PI_FRESH_PR_LOOKUP_PREFIX}1:`);
  });

  test("truncated scan without a match is unknown", async () => {
    const many = Array.from({ length: 1001 }, (_, i) =>
      pull({
        number: 2000 + i,
        body: "unrelated work",
        title: `PR ${i}`,
        user: { login: "maintainer" },
        head: { ref: `feature-${i}`, sha: `sha${i}`, repo: { full_name: `${OWNER}/${REPO}` } },
      })
    );
    const { args } = gateArgs(many);
    await expect(runFreshGithubPiPrAdmission(args as never)).rejects.toThrowError(PiFreshPrLookupError);
  });

  test("exhaustion saves a distinguishable lookup reason and throws it plainly", async () => {
    const saved: string[] = [];
    const now = 1_700_000_000_000;
    const args = {
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      botUsername: BOT,
      api: {
        listOpenPulls: async () => {
          throw new Error("GitHub API boom → 500: upstream unavailable");
        },
      },
      nowMs: () => now,
      prevError: `${PI_FRESH_PR_LOOKUP_PREFIX}${PI_FRESH_PR_LOOKUP_MAX_ATTEMPTS - 1}:${now}`,
      saveLookupFailure: async (reason: string) => {
        saved.push(reason);
      },
    };
    let caught: unknown;
    try {
      await runFreshGithubPiPrAdmission(args as never);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(isPiFreshPrLookupError(caught)).toBe(false);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toContain(`failed to look up open PRs for ${OWNER}/${REPO}#${ISSUE}`);
    expect(saved[0]).toContain(`after ${PI_FRESH_PR_LOOKUP_MAX_ATTEMPTS} attempts`);
    expect((caught as Error).message).toBe(saved[0]);
  });

  test("a lookup ladder carried across a credit deferral continues and exhausts without restarting", async () => {
    const now = 1_700_000_000_000;
    const fail = {
      listOpenPulls: async () => {
        throw new Error("GitHub API boom → 500: upstream unavailable");
      },
    };
    const carried = encodePiCreditDeferMarker({
      untilMs: now,
      pool: "pool-a",
      carriedMarker: `${PI_FRESH_PR_LOOKUP_PREFIX}2:${now}`,
    });
    let requeued: unknown;
    try {
      await runFreshGithubPiPrAdmission({
        owner: OWNER,
        repo: REPO,
        issueNumber: ISSUE,
        botUsername: BOT,
        api: fail,
        nowMs: () => now,
        prevError: carried,
      } as never);
    } catch (err) {
      requeued = err;
    }
    expect(isPiFreshPrLookupError(requeued)).toBe(true);
    if (isPiFreshPrLookupError(requeued)) {
      expect(requeued.marker).toBe(`${PI_FRESH_PR_LOOKUP_PREFIX}3:${now}`);
    }

    const saved: string[] = [];
    const exhausted = encodePiCreditDeferMarker({
      untilMs: now,
      pool: "pool-a",
      carriedMarker: `${PI_FRESH_PR_LOOKUP_PREFIX}${PI_FRESH_PR_LOOKUP_MAX_ATTEMPTS - 1}:${now}`,
    });
    let caught: unknown;
    try {
      await runFreshGithubPiPrAdmission({
        owner: OWNER,
        repo: REPO,
        issueNumber: ISSUE,
        botUsername: BOT,
        api: fail,
        nowMs: () => now,
        prevError: exhausted,
        saveLookupFailure: async (reason: string) => {
          saved.push(reason);
        },
      } as never);
    } catch (err) {
      caught = err;
    }
    expect(isPiFreshPrLookupError(caught)).toBe(false);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toContain(`after ${PI_FRESH_PR_LOOKUP_MAX_ATTEMPTS} attempts`);
  });

  test("rate limits and aborts pass through unwrapped", async () => {
    const rateLimited = attachGithubRateLimitInfo(new Error("GitHub API rate limit exceeded"), {
      status: 429,
      isRateLimit: true,
    });
    const rateArgs = {
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      botUsername: BOT,
      api: {
        listOpenPulls: async () => {
          throw rateLimited;
        },
      },
      nowMs: () => 1_700_000_000_000,
    };
    await expect(runFreshGithubPiPrAdmission(rateArgs as never)).rejects.toBe(rateLimited);

    const controller = new AbortController();
    controller.abort();
    const abortError = new Error("aborted by test");
    const abortArgs = {
      ...rateArgs,
      abortSignal: controller.signal,
      api: {
        listOpenPulls: async () => {
          throw abortError;
        },
      },
    };
    await expect(runFreshGithubPiPrAdmission(abortArgs as never)).rejects.toBe(abortError);
  });

  test("failed forge closing lookup for a fork is unknown, not an admission", async () => {
    const fork = pull({
      user: { login: "contributor" },
      head: { ref: "feature", sha: LIVE_SHA, repo: { full_name: "contributor/demo" } },
      body: "no keyword here",
    });
    const { args } = gateArgs([fork], {
      listClosingIssues: async () => {
        throw new Error("GraphQL unavailable");
      },
    });
    await expect(runFreshGithubPiPrAdmission(args as never)).rejects.toThrowError(PiFreshPrLookupError);
  });

  test("batched forge closing failure, missing entry, or non-map result is unknown", async () => {
    const failed = gateArgs(manyUnrelated(3), {
      listClosingIssuesForPulls: async () => {
        throw new Error("GraphQL unavailable");
      },
    });
    await expect(runFreshGithubPiPrAdmission(failed.args as never)).rejects.toThrowError(PiFreshPrLookupError);

    const missing = gateArgs(manyUnrelated(3), {
      listClosingIssuesForPulls: async (_o: string, _r: string, numbers: readonly number[]) =>
        new Map(numbers.slice(1).map((n) => [n, [] as readonly number[]])),
    });
    await expect(runFreshGithubPiPrAdmission(missing.args as never)).rejects.toThrowError(PiFreshPrLookupError);

    const notMap = gateArgs(manyUnrelated(3), {
      listClosingIssuesForPulls: async () => ({ error: "not a map" }) as never,
    });
    await expect(runFreshGithubPiPrAdmission(notMap.args as never)).rejects.toThrowError(PiFreshPrLookupError);
  });

  test("returned non-array results are unknown, not admissions", async () => {
    const badList = {
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      botUsername: BOT,
      api: {
        listOpenPulls: async () => ({ error: "not a list" }),
      },
      nowMs: () => 1_700_000_000_000,
    };
    await expect(runFreshGithubPiPrAdmission(badList as never)).rejects.toThrowError(PiFreshPrLookupError);

    const maintainerPr = pull({
      body: "```\nFixes #" + ISSUE + "\n```",
      user: { login: "maintainer" },
      head: { ref: "feature-x", sha: LIVE_SHA, repo: { full_name: `${OWNER}/${REPO}` } },
    });
    const badClosing = gateArgs([maintainerPr], {
      listClosingIssues: async () => ({ error: "not a list" }) as never,
    });
    await expect(runFreshGithubPiPrAdmission(badClosing.args as never)).rejects.toThrowError(PiFreshPrLookupError);
  });

  test("recorded publication bypasses the fresh read entirely", async () => {
    const persisted = gateArgs([pull()], { hasPersistedResult: true });
    expect((await runFreshGithubPiPrAdmission(persisted.args as never)).admitted).toBe(true);
    expect(persisted.listCalls()).toBe(0);

    const intent = { status: "confirmed", prNumber: 1397, headSha: LIVE_SHA };
    const confirmed = gateArgs([pull()], { provenanceIntent: async () => intent });
    expect((await runFreshGithubPiPrAdmission(confirmed.args as never)).admitted).toBe(true);
    expect(confirmed.listCalls()).toBe(0);

    const pendingRecorded = gateArgs([pull()], {
      provenanceIntent: async () => ({ status: "pending", prNumber: 1397, headSha: "" }),
    });
    expect((await runFreshGithubPiPrAdmission(pendingRecorded.args as never)).admitted).toBe(true);
    expect(pendingRecorded.listCalls()).toBe(0);
  });

  test("#1395 post-push publication record stands the fresh gate aside before any PR read", async () => {
    for (const phase of ["push-attempted", "pushed", "create-claimed", "created"]) {
      const probe = gateArgs([pull()], {
        firstPrPublication: async () => ({ corrupt: false, record: { phase, prNumber: 1397 } }),
      });
      expect((await runFreshGithubPiPrAdmission(probe.args as never)).admitted).toBe(true);
      expect(probe.listCalls()).toBe(0);
    }
    const corrupt = gateArgs([pull()], {
      firstPrPublication: async () => ({ corrupt: true, record: undefined }),
    });
    expect((await runFreshGithubPiPrAdmission(corrupt.args as never)).admitted).toBe(true);
    expect(corrupt.listCalls()).toBe(0);
  });

  test("#1395 prepared and stopped records do not stand aside; the fresh scan still decides", async () => {
    for (const phase of ["prepared", "stopped"]) {
      const matched = gateArgs([pull()], {
        firstPrPublication: async () => ({ corrupt: false, record: { phase } }),
      });
      expect((await runFreshGithubPiPrAdmission(matched.args as never)).admitted).toBe(false);
      expect(matched.listCalls()).toBe(1);
    }
    const absent = gateArgs([], {
      firstPrPublication: async () => ({ corrupt: false, record: { phase: "stopped" } }),
    });
    expect((await runFreshGithubPiPrAdmission(absent.args as never)).admitted).toBe(true);
    expect(absent.listCalls()).toBe(1);
  });

  test("unreadable #1395 publication record is unknown on the bounded ladder, with a fresh read on retry", async () => {
    let fail = true;
    const { args, listCalls } = gateArgs([pull()], {
      firstPrPublication: async () => {
        if (fail) throw new Error("ledger unavailable");
        return undefined;
      },
    });
    let marker: string | undefined;
    try {
      await runFreshGithubPiPrAdmission(args as never);
      throw new Error("expected a lookup retry");
    } catch (err) {
      expect(isPiFreshPrLookupError(err)).toBe(true);
      marker = (err as PiFreshPrLookupError).marker;
    }
    expect(listCalls()).toBe(0);
    fail = false;
    const retried = await runFreshGithubPiPrAdmission({ ...args, prevError: marker } as never);
    expect(retried.admitted).toBe(false);
    expect(listCalls()).toBe(1);

    const rateLimited = attachGithubRateLimitInfo(new Error("GitHub API rate limit exceeded"), {
      status: 429,
      isRateLimit: true,
    });
    const limited = gateArgs([pull()], {
      firstPrPublication: async () => {
        throw rateLimited;
      },
    });
    await expect(runFreshGithubPiPrAdmission(limited.args as never)).rejects.toBe(rateLimited);
    expect(limited.listCalls()).toBe(0);
  });

  test("scope guard admits PR-bound, Gitea, legacy, and external-tracker jobs without a read", async () => {
    let calls = 0;
    const api = {
      listOpenPulls: async () => {
        calls++;
        return [pull()];
      },
    };
    const base = {
      api,
      store: {} as never,
      row: {} as never,
      leasedBy: "worker-1",
      job: makeIssueJob({ owner: OWNER, repo: REPO, issueNumber: ISSUE }),
      kind: "implement",
      forge: "github",
      isPi: true,
      strictMergeOnly: false,
      botUsername: BOT,
    };
    expect((await admitFreshGithubPiIssueJob({ ...base, kind: "follow-up" } as never)).admitted).toBe(true);
    expect((await admitFreshGithubPiIssueJob({ ...base, forge: "gitea" } as never)).admitted).toBe(true);
    expect((await admitFreshGithubPiIssueJob({ ...base, isPi: false } as never)).admitted).toBe(true);
    expect(
      (
        await admitFreshGithubPiIssueJob({
          ...base,
          job: makeIssueJob({ owner: OWNER, repo: REPO, issueNumber: ISSUE, tracker: "linear", trackerId: "abc" }),
        } as never)
      ).admitted
    ).toBe(true);
    expect(calls).toBe(0);
  });
});

describe("fresh admission marker reset and strict branch-prefix read", () => {
  const NOT_FOUND_OWNER = new Error(
    "GitHub API GET https://example.invalid/repos/kirmanak/jumi-config → 404: not found"
  );

  async function admitFixture(
    pulls: Pull[],
    apiExtra: Record<string, unknown> = {}
  ): Promise<{
    store: MemoryReviewJobStore;
    leased: { id: number };
    marker: string;
    listCalls: () => number;
    admit: (leasedBy?: string, extra?: Record<string, unknown>) => Promise<{ admitted: boolean }>;
  }> {
    const store = new MemoryReviewJobStore();
    const job = makeIssueJob({
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      title: "Fix the thing",
      body: "Please implement this.",
      defaultBranch: "main",
      cloneUrl: `https://github.example/${OWNER}/${REPO}.git`,
    });
    await store.enqueueIssue(job);
    const t0 = 1_700_000_000_000;
    const first = await store.lease("worker-1", 60_000, new Date(t0), ["implement"]);
    if (!first) throw new Error("seed lease failed");
    const decision = decidePiFreshPrLookupRetry(null, t0);
    if (decision.action !== "requeue") throw new Error("expected requeue decision");
    await store.requeueInfra(first.id, "worker-1", decision.backoffMs, decision.marker, new Date(t0), null, undefined);
    const leased = await store.lease("worker-2", 60_000, new Date(t0 + decision.backoffMs + 1), ["implement"]);
    if (!leased) throw new Error("second lease failed");
    let listCalls = 0;
    const api = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async () => ({ found: false }),
      listOpenPulls: async () => {
        listCalls++;
        return pulls;
      },
      ...apiExtra,
    };
    return {
      store,
      leased,
      marker: decision.marker,
      listCalls: () => listCalls,
      admit: (leasedBy = "worker-2", extra: Record<string, unknown> = {}) =>
        admitFreshGithubPiIssueJob({
          api,
          store,
          row: leased,
          leasedBy,
          job,
          kind: "implement",
          forge: "github",
          isPi: true,
          strictMergeOnly: false,
          botUsername: BOT,
          nowMs: () => t0 + decision.backoffMs + 1,
          ...extra,
        } as never),
    };
  }

  test("successful admission clears the lookup-retry marker under the lease fence", async () => {
    const fixture = await admitFixture([]);
    expect((await fixture.store.get(fixture.leased.id))?.error).toBe(fixture.marker);
    expect((await fixture.admit()).admitted).toBe(true);
    expect((await fixture.store.get(fixture.leased.id))?.error).toBeNull();
  });

  test("the marker clear does not land under a foreign lease", async () => {
    const fixture = await admitFixture([]);
    expect((await fixture.admit("worker-99")).admitted).toBe(true);
    expect((await fixture.store.get(fixture.leased.id))?.error).toBe(fixture.marker);
  });

  test("an expired admitted lease reclaims without the stale lookup marker", async () => {
    const fixture = await admitFixture([]);
    const expiredAt = new Date(1_700_000_000_000 + 120_000);
    const { requeued } = await fixture.store.reclaimExpired(5, expiredAt, 1_000, ["implement"]);
    expect(requeued).toHaveLength(1);
    expect(requeued[0]?.error).toBeNull();
    expect((await fixture.store.get(fixture.leased.id))?.error).toBeNull();
  });

  test("a transient settings-read failure leaves the decision unknown instead of admitting on the default prefix", async () => {
    const customBranchPr = pull({
      body: "unrelated work",
      head: { ref: `custom/issue-${ISSUE}-x`, sha: LIVE_SHA, repo: { full_name: `${OWNER}/${REPO}` } },
    });
    // Owner repos answer a clean 404 so the owner gate passes and only
    // the repository file read is transiently unreadable.
    const fixture = await admitFixture([customBranchPr], {
      getRepo: async (_o: string, r: string) => {
        if (r === "jumi-config" || r === ".jumi") throw NOT_FOUND_OWNER;
        return { default_branch: "main" };
      },
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config" || r === ".jumi") return { found: false };
        throw new Error("GitHub API GET https://example.invalid/repos/kirmanak/demo/contents/.jumi.yml → 500: boom");
      },
    });
    await expect(fixture.admit()).rejects.toThrowError(PiFreshPrLookupError);
    expect(fixture.listCalls()).toBe(0);
    expect((await fixture.store.get(fixture.leased.id))?.error).toBe(fixture.marker);
  });

  test("an invalid settings file leaves the branch prefix unknown", async () => {
    // Same clean-owner discipline: the invalid file is the repository's.
    const fixture = await admitFixture([pull()], {
      getRepo: async (_o: string, r: string) => {
        if (r === "jumi-config" || r === ".jumi") throw NOT_FOUND_OWNER;
        return { default_branch: "main" };
      },
      getRepoFile: async (_o: string, r: string) =>
        r === "jumi-config" || r === ".jumi" ? { found: false } : { found: true, content: "bogus_key: 1\n" },
    });
    await expect(fixture.admit()).rejects.toThrowError(PiFreshPrLookupError);
    expect(fixture.listCalls()).toBe(0);
  });

  test("a repository file invalid behind a valid owner file leaves the branch prefix unknown", async () => {
    // The merged load names the owner file only in its "default not
    // applied" suffix; the valid owner file passes the owner gate, so
    // the admission must stay unknown on the lookup ladder (not stand
    // aside on the default prefix) and never read the PR list.
    const fixture = await admitFixture([pull()], {
      getRepoFile: async (_o: string, r: string) => {
        if (r === ".jumi") return { found: false };
        if (r === "jumi-config") return { found: true, content: "automerge: true\n" };
        return { found: true, content: "bogus_key: 1\n" };
      },
    });
    await expect(fixture.admit()).rejects.toThrowError(PiFreshPrLookupError);
    expect(fixture.listCalls()).toBe(0);
    expect((await fixture.store.get(fixture.leased.id))?.error).toBe(fixture.marker);
  });

  test("a repository file unreadable behind an owner fallback leaves the prefix unknown", async () => {
    const fixture = await admitFixture([pull()], {
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config") return { found: true, content: "automerge: true\n" };
        throw new Error("GitHub API GET https://example.invalid/contents/.jumi.yml → 500: boom");
      },
    });
    await expect(fixture.admit()).rejects.toThrowError(PiFreshPrLookupError);
    expect(fixture.listCalls()).toBe(0);
  });

  test("a valid configured prefix from the settings file still suppresses", async () => {
    const customBranchPr = pull({
      body: "unrelated work",
      head: { ref: `custom/issue-${ISSUE}-x`, sha: LIVE_SHA, repo: { full_name: `${OWNER}/${REPO}` } },
    });
    const fixture = await admitFixture([customBranchPr], {
      getRepoFile: async (_o: string, r: string) =>
        r === "jumi-config" ? { found: false } : { found: true, content: "branch_prefix: custom\n" },
    });
    const result = await fixture.admit();
    expect(result.admitted).toBe(false);
    expect(fixture.listCalls()).toBe(1);
  });

  test("invalid owner file admits to the owner gate before any PR read, even with a matching PR open", async () => {
    const fixture = await admitFixture([pull()], {
      getRepo: async (_o: string, r: string) => {
        if (r === ".jumi") throw NOT_FOUND_OWNER;
        return { default_branch: "main" };
      },
      getRepoFile: async (_o: string, r: string) =>
        r === "jumi-config" ? { found: true, content: "bogus_key: 1\n" } : { found: false },
    });
    expect((await fixture.admit()).admitted).toBe(true);
    expect(fixture.listCalls()).toBe(0);
  });

  test("unreadable owner file admits to the owner gate instead of the lookup ladder", async () => {
    const fixture = await admitFixture([pull()], {
      getRepo: async (_o: string, r: string) => {
        if (r === ".jumi") throw NOT_FOUND_OWNER;
        if (r === "jumi-config")
          throw new Error("GitHub API GET https://example.invalid/repos/kirmanak/jumi-config → 500: boom");
        return { default_branch: "main" };
      },
      getRepoFile: async () => ({ found: false }),
    });
    expect((await fixture.admit()).admitted).toBe(true);
    expect(fixture.listCalls()).toBe(0);
  });

  test("missing required owner admits to the owner gate before the PR scan", async () => {
    const fixture = await admitFixture([pull()]);
    expect((await fixture.admit("worker-2", { configRequiredOwners: [OWNER] })).admitted).toBe(true);
    expect(fixture.listCalls()).toBe(0);
  });

  test("invalid .jumi owner file preempts a matching PR even when the repository file is valid", async () => {
    const fixture = await admitFixture([pull()], {
      getRepoFile: async (_o: string, r: string) => {
        if (r === ".jumi") return { found: true, content: "bogus_key: 1\n" };
        if (r === "jumi-config") return { found: false };
        return { found: true, content: "branch_prefix: custom\n" };
      },
    });
    expect((await fixture.admit()).admitted).toBe(true);
    expect(fixture.listCalls()).toBe(0);
  });

  test("owner-named invalid settings stand aside when the probe passes on the .jumi winner", async () => {
    const fixture = await admitFixture([pull()], {
      getRepoFile: async (_o: string, r: string) => {
        if (r === ".jumi") return { found: true, content: "automerge: true\n" };
        if (r === "jumi-config") return { found: true, content: "bogus_key: 1\n" };
        return { found: false };
      },
    });
    expect((await fixture.admit()).admitted).toBe(true);
    expect(fixture.listCalls()).toBe(0);
  });

  test("owner-file read error in the settings snapshot stands aside instead of passing through", async () => {
    const fixture = await admitFixture([pull()], {
      getRepoFile: async (_o: string, r: string) => {
        if (r === ".jumi") return { found: true, content: "automerge: true\n" };
        if (r === "jumi-config") throw new Error("GitHub API GET https://example.invalid/owner → 500: boom");
        return { found: false };
      },
    });
    expect((await fixture.admit()).admitted).toBe(true);
    expect(fixture.listCalls()).toBe(0);
  });
});

function piCatalog(): PiProfileCatalog {
  return {
    "pi-go-spark": {
      provider: PI_GO_PROVIDER_ID,
      model: PI_GO_MODEL_ID,
      effort: "high",
      endpoint: "https://opencode.ai/zen/go/v1",
      fundingPool: "go-pool",
      payer: "go-subscription",
      credentialRef: "env:EXAMPLE_GO_KEY",
      scopes: ["public"],
      sku: "contributor",
    },
  };
}

interface TickCounters {
  checkout: number;
  session: number;
}

function tickSeams(counters: TickCounters): PiJobSeams {
  return {
    prepareCheckout: async () => {
      counters.checkout++;
      throw new Error("checkout sentinel: fresh admission must stand aside first");
    },
    sessionDepsFor: async () => {
      counters.session++;
      throw new Error("session sentinel");
    },
  } as PiJobSeams;
}

async function tickFixture(
  run: (ctx: {
    store: MemoryReviewJobStore;
    config: ReturnType<typeof makeWorkerConfig>;
    api: ReturnType<typeof makeIssueApi>;
    counters: TickCounters;
    tick: (leasedBy: string, now?: () => number) => Promise<string>;
  }) => Promise<void>,
  apiOverrides: Record<string, unknown> | ((store: MemoryReviewJobStore) => Record<string, unknown>) = {}
): Promise<void> {
  await withTempDirs(["jumi-fresh-home-", "jumi-fresh-work-"], async (home, work) => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(
      makeIssueJob({
        owner: OWNER,
        repo: REPO,
        issueNumber: ISSUE,
        title: "Fix the thing",
        body: "Please implement this.",
        defaultBranch: "main",
        cloneUrl: `https://github.example/${OWNER}/${REPO}.git`,
      })
    );
    const api = makeIssueApi({
      getRepo: async () => ({
        name: REPO,
        full_name: `${OWNER}/${REPO}`,
        html_url: `https://github.example/${OWNER}/${REPO}`,
        clone_url: `https://github.example/${OWNER}/${REPO}.git`,
        default_branch: "main",
        owner: { login: OWNER },
        private: false,
      }),
      listOpenPulls: async () => [pull()],
      listClosingIssues: async () => [],
      ...(typeof apiOverrides === "function" ? apiOverrides(store) : apiOverrides),
    } as never);
    const config = makeWorkerConfig({ workdir: work!, home: home!, harnessMode: "pi", forge: "github" });
    const counters: TickCounters = { checkout: 0, session: 0 };
    const tick = async (leasedBy: string, now?: () => number) =>
      processWorkerTick(
        store,
        config,
        api as unknown as IssueApi,
        leasedBy,
        {
          piDeployment: { mode: "pi", catalog: piCatalog(), allowlist: ["pi-go-spark"] } as never,
          piSeams: tickSeams(counters),
          ...(now ? { now } : {}),
        },
        () => undefined
      );
    await run({ store, config, api, counters, tick });
  });
}

describe("fresh GitHub Pi admission at the leased worker boundary", () => {
  test("batch wake with no PR coordinates settles one skip with zero downstream effects", async () => {
    await tickFixture(async ({ store, api, counters, tick }) => {
      // Exhausted PR corrective round state and a maintainer hold sit next
      // to the suppressed case; both must survive untouched, and no issue
      // latch blocks entry.
      await store.skipLatches.put(
        { owner: OWNER, repo: REPO, issueNumber: ISSUE },
        { followup: { round: 3, prNumber: 1397 } }
      );
      await store.sits.remember(OWNER, REPO, ISSUE, "waiting-maintainer");

      expect(await tick("worker-1")).toBe("processed");

      const row = await store.get(1);
      expect(row?.state).toBe("skipped");
      expect(row?.resultReason).toContain("#1397");
      expect(row?.resultReason).toContain(`${OWNER}/${REPO}#${ISSUE}`);
      expect(row?.resultReason).toContain(LIVE_SHA);
      expect(counters).toEqual({ checkout: 0, session: 0 });
      expect(api.callsTo("createPullRequest")).toHaveLength(0);
      expect(api.callsTo("scheduleAutoMerge")).toHaveLength(0);
      expect(await store.provenance.getIntent(1)).toBeUndefined();
      const latch = await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE });
      expect(latch.followup).toEqual({ round: 3, prNumber: 1397 });
      expect((await store.sits.get(OWNER, REPO, ISSUE))?.reason).toBe("waiting-maintainer");
    });
  });

  test("invalid owner file settles the owner-gate skip at the tick boundary, before the PR scan", async () => {
    await tickFixture(
      async ({ store, api, counters, tick }) => {
        expect(await tick("worker-1")).toBe("processed");
        const row = await store.get(1);
        expect(row?.state).toBe("skipped");
        expect(row?.resultReason).toContain(`${OWNER}/.jumi/.jumi.yml is invalid`);
        expect(row?.resultReason ?? "").not.toContain("already works on");
        expect(counters).toEqual({ checkout: 0, session: 0 });
        expect(api.callsTo("listOpenPulls")).toHaveLength(0);
        expect(api.callsTo("createPullRequest")).toHaveLength(0);
        const notes = api.callsTo("createIssueComment").map((call) => String(call.args[3] ?? ""));
        expect(notes.some((note) => note.includes(`${OWNER}/.jumi/.jumi.yml is invalid`))).toBe(true);
      },
      {
        // The invalid file sits in `<owner>/.jumi`, which the tick's
        // repo-mode snapshot does not read (it passes `full`), while the
        // owner gate reads it first and denies. A valid repository file
        // also keeps the mode gate out of the way.
        getRepoFile: async (_o: string, r: string) => {
          if (r === ".jumi") return { found: true, content: "bogus_key: 1\n" };
          if (r === "jumi-config") return { found: false };
          return { found: true, content: "branch_prefix: custom\n" };
        },
      }
    );
  });

  test("unreadable owner file settles the owner-gate skip at the tick boundary", async () => {
    await tickFixture(
      async ({ store, api, counters, tick }) => {
        expect(await tick("worker-1")).toBe("processed");
        const row = await store.get(1);
        expect(row?.state).toBe("skipped");
        expect(row?.resultReason).toContain(`${OWNER}/.jumi/.jumi.yml could not be read`);
        expect(row?.resultReason ?? "").not.toContain("already works on");
        expect(row?.resultReason ?? "").not.toContain("failed to look up open PRs");
        expect(counters).toEqual({ checkout: 0, session: 0 });
        expect(api.callsTo("listOpenPulls")).toHaveLength(0);
      },
      {
        // Blank `<owner>/.jumi` file: the gate's winner reads as
        // unreadable, while the tick snapshots that only read
        // `jumi-config` pass `full`, so the owner gate denies.
        getRepoFile: async (_o: string, r: string) =>
          r === ".jumi" ? { found: true, content: " \n" } : { found: false },
      }
    );
  });

  test("replay after interrupted settlement re-reads and lands one effective skip", async () => {
    await tickFixture(async ({ store, api, counters, tick }) => {
      const original = store.markPublished.bind(store);
      let markCalls = 0;
      store.markPublished = (async (...args: Parameters<typeof original>) => {
        markCalls++;
        if (markCalls === 1) throw new Error("settlement interrupted");
        return original(...args);
      }) as typeof original;

      expect(await tick("worker-1")).toBe("processed");
      const interrupted = await store.get(1);
      expect(interrupted?.state).not.toBe("skipped");
      expect(counters).toEqual({ checkout: 0, session: 0 });

      await reclaimExpiredWorkerJobs(store, 5, () => undefined, {
        api: api as never,
        botUsername: BOT,
      });
      expect(await tick("worker-2")).toBe("processed");

      const row = await store.get(1);
      expect(row?.state).toBe("skipped");
      expect(row?.resultReason).toContain(LIVE_SHA);
      expect(counters).toEqual({ checkout: 0, session: 0 });
      expect(api.callsTo("listOpenPulls").length).toBeGreaterThanOrEqual(2);
    });
  });

  test("unknown lookup requeues the same row, then a fresh read finds the closer", async () => {
    let mode: "fail" | "match" = "fail";
    const now = 1_700_000_000_000;
    let clock = now;
    await tickFixture(
      async ({ store, counters, tick }) => {
        expect(await tick("worker-1", () => clock)).toBe("processed");
        const queued = await store.get(1);
        expect(queued?.state).toBe("queued");
        expect(queued?.error).toContain(`${PI_FRESH_PR_LOOKUP_PREFIX}1:`);
        expect(counters).toEqual({ checkout: 0, session: 0 });

        mode = "match";
        clock += 10_000;
        expect(await tick("worker-2", () => clock)).toBe("processed");
        const row = await store.get(1);
        expect(row?.state).toBe("skipped");
        expect(row?.resultReason).toContain(LIVE_SHA);
        expect(counters).toEqual({ checkout: 0, session: 0 });
      },
      {
        listOpenPulls: async () => {
          if (mode === "fail") throw new Error("GitHub API boom → 500: upstream unavailable");
          return [pull()];
        },
      }
    );
  });

  test("bounded exhaustion settles failed with the distinguishable lookup reason", async () => {
    const start = 1_700_000_000_000;
    let clock = start;
    await tickFixture(
      async ({ store, counters, tick }) => {
        for (let attempt = 1; attempt <= PI_FRESH_PR_LOOKUP_MAX_ATTEMPTS; attempt++) {
          expect(await tick(`worker-${attempt}`, () => clock)).toBe("processed");
          const row = await store.get(1);
          if (attempt < PI_FRESH_PR_LOOKUP_MAX_ATTEMPTS) {
            expect(row?.state).toBe("queued");
            expect(row?.error).toContain(`${PI_FRESH_PR_LOOKUP_PREFIX}${attempt}:`);
          } else {
            expect(row?.state).toBe("failed");
            expect(row?.error).toContain(`failed to look up open PRs for ${OWNER}/${REPO}#${ISSUE}`);
            expect(row?.resultReason).toContain("failed to look up open PRs");
          }
          clock += 200_000;
        }
        expect(counters).toEqual({ checkout: 0, session: 0 });
      },
      {
        listOpenPulls: async () => {
          throw new Error("GitHub API boom → 500: upstream unavailable");
        },
      }
    );
  });

  test("complete absence admits and the existing native blocker gate still stops the run", async () => {
    await tickFixture(
      async ({ store, counters, tick }) => {
        expect(await tick("worker-1")).toBe("processed");
        const row = await store.get(1);
        expect(row?.state).toBe("skipped");
        expect(row?.resultReason).toContain("blocked on #999");
        expect(counters).toEqual({ checkout: 0, session: 0 });
      },
      {
        listOpenPulls: async () => [],
        listIssueDependencies: async (_o: string, _r: string, index: number) =>
          index === ISSUE
            ? [
                {
                  owner: OWNER,
                  repo: REPO,
                  number: 999,
                  title: "Blocker",
                  state: "open",
                  html_url: `https://github.example/${OWNER}/${REPO}/issues/999`,
                  body: null,
                },
              ]
            : [],
      }
    );
  });

  test("lease loss during the lookup lands no stale skip", async () => {
    await tickFixture(
      async ({ store, counters, tick }) => {
        expect(await tick("worker-1")).toBe("processed");
        const row = await store.get(1);
        expect(row?.state).not.toBe("skipped");
        expect(row?.resultReason).toBeFalsy();
        expect(counters).toEqual({ checkout: 0, session: 0 });
      },
      (store) => ({
        listOpenPulls: async () => {
          await store.expireLease(1, "worker-1");
          return [pull()];
        },
      })
    );
  });

  test("cancellation during the lookup settles cancelled with no skip reason", async () => {
    await tickFixture(
      async ({ store, counters, tick }) => {
        expect(await tick("worker-1")).toBe("processed");
        const row = await store.get(1);
        expect(row?.state).toBe("cancelled");
        expect(row?.resultReason).toBeFalsy();
        expect(counters).toEqual({ checkout: 0, session: 0 });
      },
      (store) => ({
        listOpenPulls: async () => {
          await store.cancelQueuedForIssue(OWNER, REPO, ISSUE);
          return [pull()];
        },
      })
    );
  });

  test("no-match cancellation during the lookup settles cancelled before dispatch", async () => {
    await tickFixture(
      async ({ store, counters, tick }) => {
        expect(await tick("worker-1")).toBe("processed");
        const row = await store.get(1);
        expect(row?.state).toBe("cancelled");
        expect(row?.resultReason).toBeFalsy();
        expect(counters).toEqual({ checkout: 0, session: 0 });
      },
      (store) => ({
        listOpenPulls: async () => {
          await store.cancelQueuedForIssue(OWNER, REPO, ISSUE);
          return [];
        },
      })
    );
  });

  test("lease loss during a no-match lookup dispatches nothing", async () => {
    await tickFixture(
      async ({ store, counters, tick }) => {
        expect(await tick("worker-1")).toBe("processed");
        const row = await store.get(1);
        expect(row?.leasedBy).not.toBe("worker-1");
        expect(row?.resultReason).toBeFalsy();
        expect(counters).toEqual({ checkout: 0, session: 0 });
      },
      (store) => ({
        listOpenPulls: async () => {
          await store.expireLease(1, "worker-1");
          return [];
        },
      })
    );
  });

  test("generation bump during the lookup leaves the new latch and hold intact", async () => {
    await tickFixture(
      async ({ store, counters, tick }) => {
        expect(await tick("worker-1")).toBe("processed");
        expect(counters).toEqual({ checkout: 0, session: 0 });
        // The fresh skip reason is non-latching, so the post-bump latch,
        // hold, and round state survive untouched.
        const latch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
        expect(latch.generation).toBe(1);
        expect(latch.skipReason).toBe("stuck: new hold");
        expect((await store.sits.get(OWNER, REPO, ISSUE))?.reason).toBe("waiting-maintainer");
        expect((await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE })).followup).toEqual({
          round: 7,
        });
      },
      (store) => ({
        listOpenPulls: async () => {
          await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
          await store.setIssueSkipReason(OWNER, REPO, ISSUE, "stuck: new hold");
          await store.sits.remember(OWNER, REPO, ISSUE, "waiting-maintainer");
          await store.skipLatches.put({ owner: OWNER, repo: REPO, issueNumber: ISSUE }, { followup: { round: 7 } });
          return [pull()];
        },
      })
    );
  });

  test("retry returning no match reaches the admitted path after a failed lookup", async () => {
    let mode: "fail" | "empty" = "fail";
    const now = 1_700_000_000_000;
    let clock = now;
    await tickFixture(
      async ({ store, api, counters, tick }) => {
        expect(await tick("worker-1", () => clock)).toBe("processed");
        const queued = await store.get(1);
        expect(queued?.state).toBe("queued");
        expect(queued?.error).toContain(`${PI_FRESH_PR_LOOKUP_PREFIX}1:`);
        expect(counters).toEqual({ checkout: 0, session: 0 });

        mode = "empty";
        clock += 10_000;
        expect(await tick("worker-2", () => clock)).toBe("processed");
        // Absence after recovery admits: ordinary dispatch reached
        // checkout (whose seam stops the run) instead of a fresh skip.
        expect(counters.checkout).toBe(1);
        const row = await store.get(1);
        expect(row?.resultReason ?? "").not.toContain("already works on");
        expect(api.callsTo("listOpenPulls").length).toBeGreaterThanOrEqual(2);
      },
      {
        listOpenPulls: async () => {
          if (mode === "fail") throw new Error("GitHub API boom \u2192 500: upstream unavailable");
          return [];
        },
      }
    );
  });

  test("confirmed recorded publication stands the fresh gate aside for existing dispatch", async () => {
    await tickFixture(async ({ store, counters, tick }) => {
      await store.provenance.ensureIntent({
        forge: "github",
        owner: OWNER,
        repo: REPO,
        issueNumber: ISSUE,
        prNumber: 1397,
        branch: `jumi/issue-${ISSUE}-fix-the-thing`,
        jobId: 1,
        jobKey: `implement:${OWNER}/${REPO}#${ISSUE}`,
        jobKind: "implement",
        delivery: "delivery-1",
      });
      await store.provenance.confirmPublication({
        forge: "github",
        owner: OWNER,
        repo: REPO,
        prNumber: 1397,
        branch: `jumi/issue-${ISSUE}-fix-the-thing`,
        headSha: LIVE_SHA,
        contributors: [],
        jobId: 1,
        jobKey: `implement:${OWNER}/${REPO}#${ISSUE}`,
        delivery: "delivery-1",
        jobKind: "implement",
        issueNumber: ISSUE,
      } as never);

      await tick("worker-1");
      // The gate stood aside: ordinary dispatch reached checkout (whose
      // seam then stops the run) instead of settling a fresh skip.
      expect(counters.checkout).toBe(1);
      const row = await store.get(1);
      expect(row?.resultReason ?? "").not.toContain("already works on");
    });
  });

  test("created #1395 publication record stands the gate aside at the tick boundary", async () => {
    await tickFixture(async ({ store, api, counters, tick }) => {
      const keys: unknown[] = [];
      (store as unknown as { firstPrPublications?: unknown }).firstPrPublications = {
        get: async (key: unknown) => {
          keys.push(key);
          return { corrupt: false, record: { phase: "created", prNumber: 1397 } };
        },
      };

      await tick("worker-1");
      // The structural #1395 store was probed with the GitHub issue key
      // and the gate stood aside before its open-PR scan: no fresh read,
      // no skip settlement, no PR creation or scheduling from this gate.
      // Dispatch reached #1395 recovery, which probes the same store a
      // second time and resumes the recorded publication before any
      // checkout or model work; the minimal structural stub record
      // cannot bind generation/task, so recovery settles it visibly.
      expect(keys).toEqual([
        { forge: "github", owner: OWNER, repo: REPO, issueNumber: ISSUE },
        { forge: "github", owner: OWNER, repo: REPO, issueNumber: ISSUE },
      ]);
      expect(api.callsTo("listOpenPulls")).toHaveLength(0);
      expect(counters.checkout).toBe(0);
      expect(counters.session).toBe(0);
      const row = await store.get(1);
      expect(row?.resultReason ?? "").not.toContain("already works on");
      expect(api.callsTo("createPullRequest")).toHaveLength(0);
      expect(api.callsTo("scheduleAutoMerge")).toHaveLength(0);
    });
  });
});
