import { describe, expect, test } from "bun:test";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processWorkerTick } from "../src/worker.ts";

import { makeIssueApi } from "./fakes/forge.ts";
import { makeComment, makeIssueJob, makePR, makeRepo, makeUser } from "./fixtures.ts";
import { withWorkspace } from "./harness/temp.ts";

const HEADSHA = "headsha";
const OLDSHA = "oldsha000000000000000000000000000000000001";

function jumiReviewBody(opts: { sha?: string; question?: boolean; trailer?: string } = {}): string {
  const sha = opts.sha ?? HEADSHA;
  const q = opts.question === false ? "All good." : "src/foo.ts:12: ❓ maintainer: please clarify the leftover scope?";
  const trailer = opts.trailer ?? "<!-- jumi-check: failure -->";
  const parts = ["<!-- jumi-review:kirmanak/demo#19 -->", "### Jumi review", "", `Reviewed commit: \`${sha}\``, "", q];
  if (trailer) parts.push(trailer);
  return parts.join("\n");
}

function testPR(overrides: Record<string, unknown> = {}): ReturnType<typeof makePR> {
  const repo = makeRepo();
  return makePR({
    number: 19,
    title: "Fix the thing",
    body: "Fixes #12",
    user: makeUser({ login: "alice" }),
    state: "open" as const,
    merged: false,
    html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/19",
    head: {
      label: "kirmanak:jumi/issue-12-fix",
      ref: "jumi/issue-12-fix",
      sha: HEADSHA,
      repo,
      repo_id: repo.id,
    },
    ...(overrides as object),
  } as never);
}

function apiFor(opts: {
  pr?: ReturnType<typeof makePR>;
  comments?: ReturnType<typeof makeComment>[];
  reviews?: { id: number; body: string; user: string; state?: string; commit_id?: string; created_at?: string }[];
  inlines?: never[];
  statuses?: never[];
  getRepoFile?: (o: string, r: string, p: string, ref: string) => Promise<{ found: boolean; content?: string }>;
  prMergeable?: boolean | null;
}) {
  const pr = opts.pr ?? testPR(opts.prMergeable !== undefined ? ({ mergeable: opts.prMergeable } as never) : {});
  const comments = opts.comments ?? [];
  const reviews = (opts.reviews ?? []).map((r) => ({
    id: r.id,
    body: r.body,
    content: r.body,
    user: makeUser({ login: r.user }),
    state: r.state ?? "REQUEST_CHANGES",
    type: "request_changes",
    commit_id: r.commit_id ?? HEADSHA,
    submitted_at: r.created_at ?? "2026-09-11T00:00:00Z",
    updated_at: r.created_at ?? "2026-09-11T00:00:00Z",
    created_at: r.created_at ?? "2026-09-11T00:00:00Z",
  }));
  const posted: { body: string }[] = [];
  const fake = makeIssueApi({
    listOpenPulls: async () => [pr as never],
    listIssueComments: async () => comments as never,
    listPullReviews: async () => reviews as never,
    listPullReviewComments: async () => [] as never,
    getRepo: async () => makeRepo() as never,
    getRepoFile: (opts.getRepoFile as never) ?? (async () => ({ found: false })),
    listCommitStatuses: async () => (opts.statuses as never) ?? ([] as never),
    listCheckRuns: async () => [] as never,
    listActionJobs: async () => [] as never,
    listPullCommits: async () => [] as never,
    getPRFiles: async () => [] as never,
    createIssueComment: async (_o: string, _r: string, _n: number, body: string) => {
      posted.push({ body });
      return makeComment({ body }) as never;
    },
  } as never);
  return Object.assign(fake, { posted, pr });
}

async function setupLatches(
  store: MemoryReviewJobStore,
  opts: {
    round?: number;
    handledCommentIds?: number[];
    handledReviewIds?: number[];
    conflictRound?: number;
    stuckFingerprints?: { kind: "action" | "ci" | "error" | "finding"; hash: string }[];
    quotaReason?: string;
  } = {}
) {
  await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: too many follow-up rounds");
  await store.skipLatches.put(
    { owner: "kirmanak", repo: "demo", issueNumber: 12 },
    {
      followup: {
        prNumber: 19,
        round: opts.round ?? 3,
        lastHeadSha: HEADSHA,
        handledCommentIds: opts.handledCommentIds ?? [],
        handledReviewIds: opts.handledReviewIds ?? [],
        handledReviewFindings: [],
        updatedAt: "2026-09-11T00:00:00Z",
      },
      ...(opts.conflictRound !== undefined
        ? {
            conflict: {
              prNumber: 19,
              round: opts.conflictRound,
              lastHeadSha: HEADSHA,
              updatedAt: "2026-09-11T00:00:00Z",
            },
          }
        : {}),
      ...(opts.stuckFingerprints || opts.quotaReason
        ? {
            stuck: {
              fingerprints: opts.stuckFingerprints ?? [],
              updatedAt: "2026-09-11T00:00:00Z",
              ...(opts.quotaReason ? { quota: { reason: opts.quotaReason, updatedAt: "2026-09-11T00:00:00Z" } } : {}),
            },
          }
        : {}),
    }
  );
}

function baseJob(extra: Record<string, unknown> = {}) {
  return makeIssueJob({
    mode: "follow-up",
    prNumber: 19,
    headSha: HEADSHA,
    defaultBranch: "main",
    trigger: { event: "issue_comment", commentId: 101, sender: "alice" },
    ...extra,
  });
}

async function tickOnce(opts: {
  api: ReturnType<typeof apiFor>;
  job: ReturnType<typeof baseJob>;
  store?: MemoryReviewJobStore;
  config?: Record<string, unknown>;
  followUpResult?: { status: "pushed" | "no-changes" | "skipped"; reason?: string };
}) {
  const store = opts.store ?? new MemoryReviewJobStore();
  const { api, job } = opts;
  if (!opts.store) await setupLatches(store);
  await store.enqueueIssue(job);
  let followUp = 0;
  let conflict = 0;
  const logs: string[] = [];
  const result = opts.followUpResult ?? { status: "pushed" as const };
  await processWorkerTick(
    store,
    (await import("./fixtures.ts")).makeWorkerConfig({
      trustedSenderLogins: ["alice"],
      ...(opts.config ?? {}),
    } as never) as never,
    api as never,
    "worker-1",
    {
      followUp: async () => {
        followUp++;
        return result as never;
      },
      conflict: async () => {
        conflict++;
        return { status: "skipped" as const, reason: "unreachable" } as never;
      },
    },
    (m) => logs.push(m)
  );
  return { store, followUp, conflict, logs, posted: (api as { posted: { body: string }[] }).posted };
}

describe("answer round under round-cap latch", () => {
  test("trusted comment with open question runs one round, latch unchanged, id handled", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "here is the answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({
        comments: [human],
        reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }],
      });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const { followUp, posted, logs } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(1);
      expect(logs.some((l) => l.includes("answer round admitted"))).toBe(true);
      const latch = await store.readIssueSkipLatch("kirmanak", "demo", 12);
      expect(latch.skipReason).toBe("stuck: too many follow-up rounds");
      const fl = await (await import("../src/followup.ts")).readFollowUpLatch(store.skipLatches, {
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 12,
      });
      expect(fl.answerGrant).toMatchObject({ kind: "comment", id: 101 });
      expect(posted.filter((p) => p.body.includes("did not act")).length).toBe(0);
    });
  });

  test("qualifying review id runs one round", async () => {
    await withWorkspace(async () => {
      const humanReview = { id: 202, body: "answer from review", user: "alice", commit_id: HEADSHA };
      const api = apiFor({
        comments: [],
        reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }, humanReview],
      });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const job = baseJob({ trigger: { event: "pull_request_review", reviewId: 202, sender: "alice" } });
      const { followUp } = await tickOnce({ api, job, store });
      expect(followUp).toBe(1);
    });
  });

  test("untrusted sender gets silent skip", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const { followUp, posted } = await tickOnce({
        api,
        job: baseJob(),
        store,
        config: { trustedSenderLogins: ["bob"] },
      });
      expect(followUp).toBe(0);
      expect(posted.length).toBe(0);
    });
  });

  test("bot sender gets silent skip", async () => {
    await withWorkspace(async () => {
      const bot = makeComment({ id: 101, body: "answer", user: makeUser({ login: "jumi" }) });
      const api = apiFor({ comments: [bot], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const job = baseJob({ trigger: { event: "issue_comment", commentId: 101, sender: "jumi" } });
      const { followUp, posted } = await tickOnce({ api, job, store });
      expect(followUp).toBe(0);
      expect(posted.length).toBe(0);
    });
  });

  test("ignored sender gets silent skip", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const { followUp, posted } = await tickOnce({
        api,
        job: baseJob(),
        store,
        config: { trustedSenderLogins: ["alice"], followupIgnoreLogins: ["alice"] },
      });
      expect(followUp).toBe(0);
      expect(posted.length).toBe(0);
    });
  });

  test("no open question posts refusal, no second notice", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({
        comments: [human],
        reviews: [{ id: 900, body: jumiReviewBody({ question: false }), user: "jumi" }],
      });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const { followUp, posted } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
      const refusals = posted.filter((p) => p.body.includes("Jumi did not act on your comment 101"));
      expect(refusals.length).toBe(1);
      expect(refusals[0]!.body).toContain("round cap");
    });
  });

  test("held review on older head posts refusal", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({
        comments: [human],
        reviews: [{ id: 900, body: jumiReviewBody({ sha: OLDSHA }), user: "jumi", commit_id: OLDSHA }],
      });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const { followUp, posted } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
      expect(posted.filter((p) => p.body.includes("older head")).length).toBe(1);
    });
  });

  test("newer incomplete write-up blocks older complete", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const complete = { id: 900, body: jumiReviewBody(), user: "jumi", created_at: "2026-09-10T00:00:00Z" };
      const incomplete = {
        id: 901,
        body: jumiReviewBody({ trailer: "" }),
        user: "jumi",
        created_at: "2026-09-11T00:00:00Z",
      };
      const api = apiFor({ comments: [human], reviews: [complete, incomplete] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const { followUp, posted } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
      expect(posted.filter((p) => p.body.includes("incomplete")).length).toBe(1);
    });
  });

  test("unrelated feedback only does not grant", async () => {
    await withWorkspace(async () => {
      const other = makeComment({ id: 999, body: "unrelated", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [other], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const { followUp } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
    });
  });

  test("stale webhook body fails closed silently", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "live body here", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const job = baseJob({
        trigger: { event: "issue_comment", commentId: 101, sender: "alice", body: "stale body" },
      });
      const { followUp, posted } = await tickOnce({ api, job, store });
      expect(followUp).toBe(0);
      expect(posted.length).toBe(0);
    });
  });

  test("mismatched author fails closed", async () => {
    await withWorkspace(async () => {
      const bob = makeComment({ id: 101, body: "answer", user: makeUser({ login: "bob" }) });
      const api = apiFor({ comments: [bob], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const { followUp, posted } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
      expect(posted.length).toBe(0);
    });
  });

  test("missing PR fails closed", async () => {
    await withWorkspace(async () => {
      const fake = makeIssueApi({
        listOpenPulls: async () => [],
        listIssueComments: async () => [],
        listPullReviews: async () => [],
        listPullReviewComments: async () => [],
      } as never);
      const posted: { body: string }[] = [];
      (fake as unknown as { createIssueComment: unknown }).createIssueComment = async (
        _o: string,
        _r: string,
        _n: number,
        body: string
      ) => {
        posted.push({ body });
        return makeComment({ body }) as never;
      };
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      await store.enqueueIssue(baseJob());
      let followUp = 0;
      await processWorkerTick(
        store,
        (await import("./fixtures.ts")).makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never) as never,
        fake as never,
        "worker-1",
        {
          followUp: async () => {
            followUp++;
            return { status: "skipped" as const, reason: "x" } as never;
          },
        },
        () => undefined
      );
      expect(followUp).toBe(0);
      expect(posted.length).toBe(0);
    });
  });

  test("oversized trigger fails closed", async () => {
    await withWorkspace(async () => {
      const big = makeComment({ id: 101, body: "x".repeat(40 * 1024), user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [big], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const { followUp, posted } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
      expect(posted.length).toBe(0);
    });
  });

  test("already-handled trigger gets silent skip", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store, { handledCommentIds: [101] });
      const { followUp, posted } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
      expect(posted.length).toBe(0);
    });
  });

  test("settings-unreadable does not grant, fail-closed with no comment", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({
        comments: [human],
        reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }],
        getRepoFile: async () => {
          throw new Error("boom");
        },
      });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const { followUp, posted } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
      expect(posted.filter((p) => p.body.includes("did not act")).length).toBe(0);
    });
  });

  test("conflict-cap on conflicted PR does not grant", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const pr = testPR({ mergeable: false } as never);
      const api = apiFor({
        pr,
        comments: [human],
        reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }],
      });
      const store = new MemoryReviewJobStore();
      await setupLatches(store, { conflictRound: 3 });
      const { followUp } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
    });
  });

  test("raised cap does not reopen ordinary work", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store, { round: 2 });
      const { followUp } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
    });
  });

  test("missing round state does not reopen ordinary work", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store, { round: 0 });
      const { followUp } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
    });
  });

  test("CI-only wake gets no answer round", async () => {
    await withWorkspace(async () => {
      const api = apiFor({ comments: [], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const job = baseJob({ trigger: { event: "workflow_job", sender: "alice" } });
      const { followUp } = await tickOnce({ api, job, store });
      expect(followUp).toBe(0);
    });
  });

  test("duplicate deliveries grant once, no notice after grant", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const first = await tickOnce({ api, job: baseJob({ delivery: "d1" }), store });
      expect(first.followUp).toBe(1);
      const secondJob = baseJob({ delivery: "d2" });
      await store.enqueueIssue(secondJob);
      let followUp = 0;
      await processWorkerTick(
        store,
        (await import("./fixtures.ts")).makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never) as never,
        api as never,
        "worker-1",
        {
          followUp: async () => {
            followUp++;
            return { status: "pushed" as const } as never;
          },
        },
        () => undefined
      );
      expect(followUp).toBe(0);
      expect((api as { posted: { body: string }[] }).posted.filter((p) => p.body.includes("did not act")).length).toBe(
        0
      );
    });
  });

  test("quota veto does not grant", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store, { quotaReason: "usage limit exceeded" });
      const { followUp } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
    });
  });

  test("conflict jobs under latch still dispatch", async () => {
    await withWorkspace(async () => {
      const api = apiFor({ comments: [], reviews: [] });
      const store = new MemoryReviewJobStore();
      await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: too many follow-up rounds");
      await store.enqueueIssue(
        makeIssueJob({ mode: "conflict", prNumber: 19, headSha: HEADSHA, trigger: { event: "push", sender: "alice" } })
      );
      let conflict = 0;
      await processWorkerTick(
        store,
        (await import("./fixtures.ts")).makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never) as never,
        api as never,
        "worker-1",
        {
          followUp: async () => ({ status: "skipped" as const, reason: "x" }) as never,
          conflict: async () => {
            conflict++;
            return { status: "skipped" as const, reason: "x" } as never;
          },
        },
        () => undefined
      );
      expect(conflict).toBe(1);
    });
  });

  test("same-finding veto does not grant", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      const fp = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      await setupLatches(store, {
        stuckFingerprints: [
          { kind: "finding", hash: fp },
          { kind: "finding", hash: fp },
          { kind: "finding", hash: fp },
        ],
      });
      const { followUp } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
    });
  });

  test("repeated-action veto does not grant", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      const fp = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      await setupLatches(store, {
        stuckFingerprints: [
          { kind: "action", hash: fp },
          { kind: "action", hash: fp },
          { kind: "action", hash: fp },
          { kind: "action", hash: fp },
        ],
      });
      const { followUp } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
    });
  });

  test("zz-red-ci-alone-never-grants", async () => {
    await withWorkspace(async () => {
      const api = apiFor({
        comments: [],
        reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }],
        statuses: [{ id: 1, context: "build", state: "failure" } as never],
      });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const job = baseJob({ trigger: { event: "workflow_job", sender: "alice" } });
      const { followUp } = await tickOnce({ api, job, store });
      expect(followUp).toBe(0);
    });
  });

  test("zz-conflicted-no-feedback-no-answer", async () => {
    await withWorkspace(async () => {
      const other = makeComment({ id: 999, body: "unrelated", user: makeUser({ login: "alice" }) });
      const pr = testPR({ mergeable: false } as never);
      const api = apiFor({ pr, comments: [other], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store, { conflictRound: 0 });
      const { followUp } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
    });
  });

  test("zz-distinct-later-wake-capped", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const first = await tickOnce({ api, job: baseJob({ delivery: "d1" }), store });
      expect(first.followUp).toBe(1);
      const other = makeComment({ id: 102, body: "another", user: makeUser({ login: "alice" }) });
      const api2 = apiFor({ comments: [other], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      (api2 as { posted: { body: string }[] }).posted = (api as { posted: { body: string }[] }).posted;
      await store.enqueueIssue(
        baseJob({ delivery: "d2", trigger: { event: "issue_comment", commentId: 102, sender: "alice" } })
      );
      let followUp = 0;
      await processWorkerTick(
        store,
        (await import("./fixtures.ts")).makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never) as never,
        api2 as never,
        "worker-1",
        {
          followUp: async () => {
            followUp++;
            return { status: "pushed" as const } as never;
          },
        },
        () => undefined
      );
      expect(followUp).toBe(0);
    });
  });

  test("zz-fenced-write-refuses", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      await store.clearIssueSkipLatch("kirmanak", "demo", 12);
      await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: too many follow-up rounds");
      await store.skipLatches.put(
        { owner: "kirmanak", repo: "demo", issueNumber: 12 },
        {
          followup: {
            prNumber: 19,
            round: 3,
            lastHeadSha: HEADSHA,
            handledCommentIds: [],
            handledReviewIds: [],
            handledReviewFindings: [],
            updatedAt: "2026-09-11T00:00:00Z",
          },
        }
      );
      const { followUp } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(0);
    });
  });

  test("zz-pi-gitea-no-executor", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const { followUp, posted } = await tickOnce({
        api,
        job: baseJob(),
        store,
        config: { harnessMode: "pi", trustedSenderLogins: ["alice"], forge: "gitea" },
      });
      expect(followUp).toBe(0);
      expect(posted.filter((p) => p.body.includes("did not act")).length).toBe(1);
    });
  });

  test("zz-pi-github-no-executor", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const { followUp, posted } = await tickOnce({
        api,
        job: baseJob(),
        store,
        config: { harnessMode: "pi", trustedSenderLogins: ["alice"], forge: "github" },
      });
      expect(followUp).toBe(0);
      expect(posted.filter((p) => p.body.includes("did not act")).length).toBe(1);
    });
  });

  test("zz-red-ci-grants", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({
        comments: [human],
        reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }],
        statuses: [{ id: 1, context: "build", state: "failure" } as never],
      });
      const store = new MemoryReviewJobStore();
      await setupLatches(store);
      const { followUp } = await tickOnce({ api, job: baseJob(), store });
      expect(followUp).toBe(1);
    });
  });

  test("other stuck latches still skip", async () => {
    await withWorkspace(async () => {
      const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const api = apiFor({ comments: [human], reviews: [{ id: 900, body: jumiReviewBody(), user: "jumi" }] });
      const store = new MemoryReviewJobStore();
      await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: repeated error");
      await store.skipLatches.put(
        { owner: "kirmanak", repo: "demo", issueNumber: 12 },
        {
          followup: {
            prNumber: 19,
            round: 3,
            lastHeadSha: HEADSHA,
            handledCommentIds: [],
            handledReviewIds: [],
            handledReviewFindings: [],
            updatedAt: "2026-09-11T00:00:00Z",
          },
        }
      );
      await store.enqueueIssue(baseJob());
      let followUp = 0;
      await processWorkerTick(
        store,
        (await import("./fixtures.ts")).makeWorkerConfig({ trustedSenderLogins: ["alice"] } as never) as never,
        api as never,
        "worker-1",
        {
          followUp: async () => {
            followUp++;
            return { status: "skipped" as const, reason: "x" } as never;
          },
        },
        () => undefined
      );
      expect(followUp).toBe(0);
    });
  });
});
