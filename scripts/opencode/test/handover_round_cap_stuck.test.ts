import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BOARD_NEEDS_KICK_PAGE_SIZE, buildBoardGroups, createBoardFetchHandler } from "../src/board.ts";
import {
  makeBoardFeedbackCeilingResolver,
  makeBoardRoundCapEffectResolver,
  repairBoardRoundCapSits,
  STUCK_CONFLICT_EFFECT,
  STUCK_FOLLOWUP_EFFECT,
} from "../src/board_round_cap.ts";
import { readFollowUpLatch } from "../src/followup.ts";
import { buildAttemptLatchPayload } from "../src/followup_latch.ts";
import { FORGE_CAPABILITIES } from "../src/forge_capabilities.ts";
import { pickupPolicyForForge } from "../src/github_webhook.ts";
import { enqueueFollowUpFromReview, TOO_MANY_FOLLOWUP_ROUNDS } from "../src/handover.ts";
import { kickReasonOf } from "../src/kick.ts";
import { ownerUnreadableError } from "../src/repo_settings_owner.ts";
import { recordPendingHandover, resumePendingHandoffs } from "../src/review_handover_pending.ts";
import { MemoryReviewJobStore, type ReviewJobRecord } from "../src/review_jobs.ts";
import { createCapIssueSession, requireOpenCapIssue } from "../src/round_cap_issue.ts";
import { stuckMarker } from "../src/stuck.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import {
  makeBranch,
  makeComment,
  makeConfig,
  makeFile,
  makeIssue,
  makeIssueJob,
  makeJob,
  makePR,
  makeRepo,
  makeUser,
} from "./fixtures.ts";

const openCapIssueFor = async (_owner: string, _repo: string, number: number) =>
  makeIssue({ number, state: "open", labels: [{ name: "jumi" }] });
const openCapIssueSession = () =>
  createCapIssueSession({
    lookup: async (_owner: string, _repo: string, number: number) => ({ number, state: "open" }),
  });

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 421;
const PR = 171;
const HEAD = "fedcba9876543210fedcba9876543210fedcba98";
const FAILURE_MARKDOWN = "src/demo.ts:1: 🔴 bug: crash on empty input\n<!-- jumi-check: failure; 1 blocking -->";
const ADVISORY_MARKDOWN = "src/demo.ts:1: 🟡 risk: race on retry\n<!-- jumi-check: success; 1 non-blocking risk -->";

interface ApiOpts {
  repoYaml?: string;
  ownerYaml?: string;
  repoFileThrows?: boolean;
  ownerFileThrows?: boolean;
  headSha?: string;
  prState?: "open" | "closed";
  merged?: boolean;
  draft?: boolean;
  mergeable?: boolean | null;
  headRepo?: string | null;
  labels?: Array<{ name: string }>;
  stickyFailures?: number;
}

function githubApi(opts: ApiOpts = {}) {
  const comments: string[] = [];
  let stickyFailures = opts.stickyFailures ?? 0;
  const fake = makeReviewApi({
    capabilities: FORGE_CAPABILITIES.github,
    getRepo: async () => makeRepo({ default_branch: "main" }),
    getRepoFile: async (_owner: string, repo: string, path: string) => {
      if (path !== ".jumi.yml") return { found: false as const };
      if (repo === "jumi-config") {
        if (opts.ownerFileThrows) throw ownerUnreadableError("owner file unreadable");
        return opts.ownerYaml !== undefined
          ? { found: true as const, content: opts.ownerYaml }
          : { found: false as const };
      }
      if (repo !== REPO) return { found: false as const };
      if (opts.repoFileThrows) throw new Error("forge exploded \u2192 500");
      return opts.repoYaml !== undefined ? { found: true as const, content: opts.repoYaml } : { found: false as const };
    },
    getPR: async () =>
      makePR({
        number: PR,
        body: `Fixes #${ISSUE}`,
        state: opts.prState ?? "open",
        merged: opts.merged ?? false,
        draft: opts.draft ?? false,
        mergeable: opts.mergeable ?? true,
        user: makeUser({ login: "alice" }),
        head: makeBranch({
          ref: "feature",
          sha: opts.headSha ?? HEAD,
          repo: opts.headRepo === null ? (null as never) : makeRepo({ full_name: opts.headRepo ?? "kirmanak/demo" }),
        }),
      }),
    getIssue: async () =>
      makeIssue({
        number: ISSUE,
        title: "Fix the crash",
        body: "issue body",
        html_url: `https://github.example/${OWNER}/${REPO}/issues/${ISSUE}`,
        state: "open",
        labels: opts.labels ?? [{ name: "jumi" }],
      }),
    getPRFiles: async () => [makeFile({ filename: "src/demo.ts", patch: "@@ -1 +1 @@\n-old\n+new" })],
    listCommitStatuses: async () => [{ id: 1, context: "ci/build", state: "success" }],
    listCheckRuns: async () =>
      [{ id: 2, context: "ci/test", status: "completed", conclusion: "success", state: "success" }] as never,
    listActionJobs: async () => [],
    listIssueComments: async () => [],
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
    createPullReview: async () => ({ id: 1 }),
    findStickyIssueComment: async () => {
      if (stickyFailures > 0) {
        stickyFailures--;
        throw new Error("forge sticky lookup exploded");
      }
      return undefined;
    },
    createIssueComment: async (_owner: string, _repo: string, _index: number, body: string) => {
      comments.push(body);
      return makeComment({ body });
    },
    updateIssueComment: async (_owner: string, _repo: string, _id: number, body: string) => {
      comments.push(body);
      return makeComment({ body });
    },
    createCommitStatus: async () => ({}) as never,
  });
  Object.assign(fake, {
    getBranch: async () => ({ protected: true, enableStatusCheck: true, requiredContexts: ["ci/build"] }),
  });
  return Object.assign(fake, { comments });
}

async function seedLatch(store: MemoryReviewJobStore, round: number, prNumber = PR): Promise<void> {
  await store.skipLatches.put(
    { owner: OWNER, repo: REPO, issueNumber: ISSUE },
    {
      followup: {
        prNumber,
        round,
        lastHeadSha: HEAD,
        handledCommentIds: [77],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: new Date().toISOString(),
      },
    }
  );
}

async function publishedPiRow(
  store: MemoryReviewJobStore,
  delivery: string,
  markdown = FAILURE_MARKDOWN
): Promise<ReviewJobRecord> {
  await store.enqueue(makeJob({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD, delivery }));
  const leased = await store.lease("engine-1", 60_000, new Date(), ["review"]);
  if (!leased) throw new Error("lease failed");
  await store.saveResult(leased.id, "engine-1", { kind: "markdown", markdown, harnessMode: "pi" });
  await store.markPublished(leased.id, "engine-1", { state: "succeeded" });
  const row = await store.get(leased.id);
  if (!row) throw new Error("row missing");
  return row;
}

async function handover(
  store: MemoryReviewJobStore,
  api: ReturnType<typeof githubApi>,
  row: ReviewJobRecord,
  opts: { markdown?: string; maxFollowupRounds?: number; logger?: (m: string) => void } = {}
) {
  return enqueueFollowUpFromReview({
    store,
    api,
    row,
    ...pickupPolicyForForge("github", "jumi"),
    forgeKind: "github",
    handoverPath: "direct",
    published: { status: "posted", commentId: 9 },
    markdown: opts.markdown ?? FAILURE_MARKDOWN,
    maxFollowupRounds: opts.maxFollowupRounds ?? 3,
    logger: opts.logger,
  });
}

async function latchedStore(round = 3): Promise<{ store: MemoryReviewJobStore; row: ReviewJobRecord }> {
  const store = new MemoryReviewJobStore();
  await seedLatch(store, round);
  const row = await publishedPiRow(store, "d-latch");
  await handover(store, githubApi(), row);
  return { store, row };
}

function syntheticPayload() {
  return {
    issueNumber: ISSUE,
    title: "Fix the crash",
    body: "issue body",
    htmlUrl: `https://github.example/${OWNER}/${REPO}/issues/${ISSUE}`,
    issueUpdatedAt: "2026-01-01T00:00:00Z",
    defaultBranch: "main",
    cloneUrl: "https://github.example/kirmanak/demo.git",
    action: "review-failure",
    trigger: { event: "review-failure", sender: "jumi" },
  };
}

describe("GitHub Pi round-cap handover settlement (#1420)", () => {
  test("equality latches atomically: reason, issue sit, generation and cells preserved, no worker", async () => {
    const store = new MemoryReviewJobStore();
    // Generation 1 with a live review_stuck cell: settlement preserves both.
    await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
    await seedLatch(store, 3);
    await store.skipLatches.put(
      { owner: OWNER, repo: REPO, issueNumber: ISSUE },
      { reviewStuck: { fingerprints: [{ kind: "action", hash: "abc" }], updatedAt: "2026-01-01T00:00:00Z" } }
    );
    const row = await publishedPiRow(store, "d-eq");
    const api = githubApi();
    const logs: string[] = [];
    const result = await handover(store, api, row, { logger: (m) => logs.push(m) });
    expect(result).toBeUndefined();
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    expect(logs).toContain("persist-insert skipped: round cap");
    expect(logs.some((l) => l.includes("event=handover_round_cap"))).toBe(true);
    expect(api.comments).toEqual([`${stuckMarker(OWNER, REPO, PR)}\n${TOO_MANY_FOLLOWUP_ROUNDS}`]);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
      generation: 1,
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    expect(await store.sits.get(OWNER, REPO, PR)).toBeUndefined();
    const cells = await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE });
    expect((cells.followup as { round?: number }).round).toBe(3);
    expect(cells.reviewStuck).toMatchObject({ fingerprints: [{ kind: "action", hash: "abc" }] });
    // Repeated settlement converges to the same state.
    await handover(store, githubApi(), row);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
      generation: 1,
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
  });

  test("below cap enqueues the follow-up and never latches", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 2);
    const row = await publishedPiRow(store, "d-below");
    const result = await handover(store, githubApi(), row);
    expect(result?.queued).toBe(true);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
  });

  test("excluded reviews latch nothing: fork, draft, closed, advisory-only, lost pickup", async () => {
    const cases: Array<{ name: string; api: ApiOpts; markdown?: string }> = [
      { name: "fork", api: { headRepo: "someone/demo" } },
      { name: "deleted fork head", api: { headRepo: null } },
      { name: "draft", api: { draft: true } },
      { name: "closed", api: { prState: "closed", merged: true } },
      { name: "advisory only", api: {}, markdown: ADVISORY_MARKDOWN },
      { name: "lost pickup", api: { labels: [] } },
    ];
    for (const c of cases) {
      const store = new MemoryReviewJobStore();
      await seedLatch(store, 3);
      const row = await publishedPiRow(store, `d-${c.name}`);
      const result = await handover(store, githubApi(c.api), row, { markdown: c.markdown });
      expect({ case: c.name, result }).toEqual({ case: c.name, result: undefined });
      expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
      expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
      expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    }
  });

  test("a stronger sit wins without replacement and the sticky still posts", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    const row = await publishedPiRow(store, "d-strong-sit");
    await store.sits.remember(OWNER, REPO, ISSUE, "no-changes");
    const api = githubApi();
    await handover(store, api, row);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "no-changes" });
    expect(api.comments).toEqual([`${stuckMarker(OWNER, REPO, PR)}\n${TOO_MANY_FOLLOWUP_ROUNDS}`]);
  });

  test("competing work keeps the obligation: busy throws, then settles once clear", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    const row = await publishedPiRow(store, "d-busy");
    await store.enqueueIssue(
      makeIssueJob({ delivery: "d-compete", mode: "follow-up", prNumber: PR, headSha: HEAD, issueNumber: ISSUE })
    );
    await expect(handover(store, githubApi(), row)).rejects.toThrow(/round-cap busy/);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    const worker = store.rows.find((entry) => entry.kind === "follow-up" && entry.state === "queued");
    if (!worker) throw new Error("worker missing");
    const leasedWorker = await store.lease("worker-1", 60_000, new Date(), ["follow-up"]);
    if (!leasedWorker) throw new Error("worker lease failed");
    await store.markCancelled(leasedWorker.id, "worker-1");
    await handover(store, githubApi(), row);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
  });

  test("a failed sticky upsert keeps the pending obligation for the next drain", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    await store.enqueue(makeJob({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD, delivery: "d-sticky" }));
    const leased = await store.lease("engine-1", 60_000);
    if (!leased) throw new Error("lease failed");
    await store.saveResult(leased.id, "engine-1", {
      kind: "markdown",
      markdown: FAILURE_MARKDOWN,
      harnessMode: "pi",
    });
    await store.markPublishedWithHandover(leased.id, "engine-1", { state: "succeeded" }, "posted");
    await recordPendingHandover(store, leased.id, "posted");
    const failing = githubApi({ stickyFailures: 1 });
    const first = await resumePendingHandoffs(
      store,
      failing,
      makeConfig({ forge: "github", botUsername: "jumi" }),
      () => {}
    );
    expect(first.failed).toBe(1);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
    const good = githubApi();
    const second = await resumePendingHandoffs(
      store,
      good,
      makeConfig({ forge: "github", botUsername: "jumi" }),
      () => {}
    );
    expect(second).toEqual({ completed: 1, failed: 0 });
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    const third = await resumePendingHandoffs(
      store,
      good,
      makeConfig({ forge: "github", botUsername: "jumi" }),
      () => {}
    );
    expect(third).toEqual({ completed: 0, failed: 0 });
    expect(store.rows.filter((entry) => entry.kind === "follow-up")).toHaveLength(0);
  });

  test("a reset landing during the cap forge calls cannot re-latch from the spent round", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    const row = await publishedPiRow(store, "d-cap-race");
    await recordPendingHandover(store, row.id, "posted");
    const api = githubApi();
    let cleared = false;
    Object.assign(api, {
      findStickyIssueComment: async () => {
        if (!cleared) {
          cleared = true;
          await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
        }
        return undefined;
      },
    });
    const drained = await resumePendingHandoffs(
      store,
      api,
      makeConfig({ forge: "github", botUsername: "jumi" }),
      () => {}
    );
    expect(cleared).toBe(true);
    expect(drained).toEqual({ completed: 1, failed: 0 });
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 1, skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    const second = await resumePendingHandoffs(
      store,
      githubApi(),
      makeConfig({ forge: "github", botUsername: "jumi" }),
      () => {}
    );
    expect(second).toEqual({ completed: 0, failed: 0 });
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 1, skipReason: null });
  });

  test("a reset between the round read and settlement cannot re-latch the spent round", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    const row = await publishedPiRow(store, "d-round-reset-race");
    await recordPendingHandover(store, row.id, "posted");
    // The round read returns the spent round, then a reset (generation bump,
    // cleared cells and sit) lands before the settlement fence is checked.
    const originalGet = store.skipLatches.get.bind(store.skipLatches);
    let cleared = false;
    store.skipLatches.get = async (...args: Parameters<typeof originalGet>) => {
      const record = await originalGet(...args);
      if (!cleared && (record.followup as { round?: number }).round === 3) {
        cleared = true;
        await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
      }
      return record;
    };
    const drained = await resumePendingHandoffs(
      store,
      githubApi(),
      makeConfig({ forge: "github", botUsername: "jumi" }),
      () => {}
    );
    expect(cleared).toBe(true);
    expect(drained).toEqual({ completed: 1, failed: 0 });
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 1, skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
  });

  test("settlement with a stale expected round retires without latching", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    const row = await publishedPiRow(store, "d-expected-round");
    // Round cleared without a generation bump: the observed-round fence
    // alone must keep the settlement from latching spent evidence.
    await store.skipLatches.put({ owner: OWNER, repo: REPO, issueNumber: ISSUE }, { followup: {} });
    const outcome = await store.settleBlockingRoundCapHandover({
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      prNumber: PR,
      reviewJobId: row.id,
      expectedGeneration: 0,
      expectedRound: 3,
    });
    expect(outcome).toBe("stale");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
  });

  test("same-SHA re-review alone never resets the counter; kick at 3/3 then 1/3 enqueues again", async () => {
    const { store, row } = await latchedStore(3);
    expect((await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: ISSUE })).round).toBe(
      3
    );
    // Re-review the same SHA through the ordinary review requeue kick.
    const requeue = await store.requeueKick({
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      headSha: HEAD,
      kick: kickReasonOf(row),
      actor: "operator",
      idempotencyKey: "same-sha-rereview",
      delivery: "same-sha-rereview",
    });
    expect(requeue.status).toBe("ok");
    if (requeue.status !== "ok") return;
    const leased2 = await store.lease("engine-2", 60_000);
    if (!leased2) throw new Error("second lease failed");
    await store.saveResult(leased2.id, "engine-2", {
      kind: "markdown",
      markdown: FAILURE_MARKDOWN,
      harnessMode: "pi",
    });
    await store.markPublished(leased2.id, "engine-2", { state: "succeeded" });
    const row2 = await store.get(leased2.id);
    if (!row2) throw new Error("row2 missing");
    await handover(store, githubApi(), row2);
    expect((await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: ISSUE })).round).toBe(
      3
    );
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);

    // One kick renews the budget; a Pi attempt on current feedback lands at 1/3.
    const latch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const kick = await store.stuckKick({
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      kick: "stuck",
      actor: "operator",
      idempotencyKey: "kick-3of3",
      delivery: "kick-3of3",
      closerPrNumber: PR,
      headSha: HEAD,
      syntheticPayload: syntheticPayload(),
      terminalReviewJobId: row2.id,
      expectedGeneration: latch.generation,
      expectedSkipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(kick.status).toBe("ok");
    const state = await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: ISSUE });
    await store.skipLatches.put(
      { owner: OWNER, repo: REPO, issueNumber: ISSUE },
      {
        followup: buildAttemptLatchPayload(state, {
          prNumber: PR,
          headSha: HEAD,
          handledCommentIds: [77],
          handledReviewIds: [],
          handledReviewFindings: [],
          hasFeedback: true,
          updatedAt: new Date().toISOString(),
        }),
      }
    );
    expect((await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: ISSUE })).round).toBe(
      1
    );
    // The next eligible handover can enqueue again below the cap.
    const requeue3 = await store.requeueKick({
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      headSha: HEAD,
      kick: kickReasonOf(row2),
      actor: "operator",
      idempotencyKey: "after-kick-review",
      delivery: "after-kick-review",
    });
    expect(requeue3.status).toBe("ok");
    const leased3 = await store.lease("engine-3", 60_000, new Date(), ["review"]);
    if (!leased3) throw new Error("third lease failed");
    await store.saveResult(leased3.id, "engine-3", {
      kind: "markdown",
      markdown: FAILURE_MARKDOWN,
      harnessMode: "pi",
    });
    await store.markPublished(leased3.id, "engine-3", { state: "succeeded" });
    const row3 = await store.get(leased3.id);
    if (!row3) throw new Error("row3 missing");
    // Below the cap the handover reaches enqueue again; the kick's own
    // queued follow-up for this head dedupes the second insert.
    const result = await handover(store, githubApi(), row3);
    expect(result?.key).toBe(`follow-up:${OWNER}/${REPO}#${PR}:${HEAD}`);
    expect(store.rows.filter((entry) => entry.kind === "follow-up" && entry.state === "queued")).toHaveLength(1);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
  });
});

describe("round-cap superseded reviews cannot latch or enqueue (#1440)", () => {
  function pushNewerGreenReviewRow(store: MemoryReviewJobStore, base: ReviewJobRecord): void {
    // The newer same-head review already published (and completed its own
    // handover as a plain green skip), so it carries no pending obligation;
    // seed it directly because a same-head enqueue dedupes against `base`.
    const nextId = Math.max(...store.rows.map((row) => row.id)) + 1;
    store.rows.push({
      ...base,
      id: nextId,
      state: "succeeded",
      delivery: `d-newer-green-${nextId}`,
      jobKey: `review:${OWNER}/${REPO}#${PR}:newer-green-${nextId}`,
      resultMarkdown: "looks good\n<!-- jumi-check: success -->",
    });
  }

  test("pending replay at the cap latches nothing once a newer green review superseded it", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    const row = await publishedPiRow(store, "d-superseded-cap");
    await recordPendingHandover(store, row.id, "posted");
    pushNewerGreenReviewRow(store, row);
    const drained = await resumePendingHandoffs(
      store,
      githubApi(),
      makeConfig({ forge: "github", botUsername: "jumi" }),
      () => {}
    );
    expect(drained).toEqual({ completed: 1, failed: 0 });
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    // The settlement itself also reports stale for the superseded review.
    const outcome = await store.settleBlockingRoundCapHandover({
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      prNumber: PR,
      reviewJobId: row.id,
      expectedGeneration: 0,
    });
    expect(outcome).toBe("stale");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
    const second = await resumePendingHandoffs(
      store,
      githubApi(),
      makeConfig({ forge: "github", botUsername: "jumi" }),
      () => {}
    );
    expect(second).toEqual({ completed: 0, failed: 0 });
  });

  test("pending replay below the cap enqueues nothing once a newer green review superseded it", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 1);
    const row = await publishedPiRow(store, "d-superseded-below");
    await recordPendingHandover(store, row.id, "posted");
    pushNewerGreenReviewRow(store, row);
    const drained = await resumePendingHandoffs(
      store,
      githubApi(),
      makeConfig({ forge: "github", botUsername: "jumi" }),
      () => {}
    );
    expect(drained).toEqual({ completed: 1, failed: 0 });
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
  });

  test("unreadable settings still retire a superseded pending obligation", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    const row = await publishedPiRow(store, "d-superseded-unreadable");
    await recordPendingHandover(store, row.id, "posted");
    pushNewerGreenReviewRow(store, row);
    // Supersession is ledger-only evidence: it retires the obligation even
    // though the unreadable-settings hold would otherwise throw forever.
    const drained = await resumePendingHandoffs(
      store,
      githubApi({ repoFileThrows: true }),
      makeConfig({ forge: "github", botUsername: "jumi" }),
      () => {}
    );
    expect(drained).toEqual({ completed: 1, failed: 0 });
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    const second = await resumePendingHandoffs(
      store,
      githubApi({ repoFileThrows: true }),
      makeConfig({ forge: "github", botUsername: "jumi" }),
      () => {}
    );
    expect(second).toEqual({ completed: 0, failed: 0 });
  });
});

describe("stuck kick feedback reset in the ledger (#1420)", () => {
  test("absent terminal worker: synthetic closer queues one follow-up with full reset; duplicate dedupes", async () => {
    const { store, row } = await latchedStore(3);
    await store.skipLatches.put(
      { owner: OWNER, repo: REPO, issueNumber: ISSUE },
      { reviewStuck: { fingerprints: [{ kind: "action", hash: "keep" }], updatedAt: "2026-01-01T00:00:00Z" } }
    );
    const latch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const input = {
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      kick: "stuck",
      actor: "operator",
      idempotencyKey: "synth-1",
      delivery: "synth-1",
      closerPrNumber: PR,
      headSha: HEAD,
      syntheticPayload: syntheticPayload(),
      terminalReviewJobId: row.id,
      expectedGeneration: latch.generation,
      expectedSkipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    };
    const outcome = await store.stuckKick(input);
    expect(outcome.status).toBe("ok");
    if (outcome.status !== "ok") return;
    expect(outcome.job.kind).toBe("follow-up");
    expect(outcome.job.prNumber).toBe(PR);
    expect(outcome.job.headSha).toBe(HEAD);
    expect(outcome.job.payload?.generation).toBe(latch.generation + 1);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
      generation: latch.generation + 1,
      skipReason: null,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    const cells = await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE });
    expect(cells.followup).toEqual({});
    expect(cells.conflict).toEqual({});
    expect(cells.ci).toEqual({});
    expect(cells.stuck).toEqual({});
    expect(cells.reviewStuck).toMatchObject({ fingerprints: [{ kind: "action", hash: "keep" }] });
    const replay = await store.stuckKick({ ...input, kick: "follow-up", delivery: "synth-2" });
    expect(replay.status).toBe("ok");
    if (replay.status === "ok") expect(replay.job.id).toBe(outcome.job.id);
    expect(store.rows.filter((entry) => entry.kind === "follow-up" && entry.state === "queued")).toHaveLength(1);
    // The settled review cannot rearm the latch after the kick.
    const stale = await store.settleBlockingRoundCapHandover({
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      prNumber: PR,
      reviewJobId: row.id,
      expectedGeneration: latch.generation,
    });
    expect(stale).toBe("stale");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
  });

  test("wrong-PR and strict-refresh terminal history never redirect or replay intent", async () => {
    const { store } = await latchedStore(3);
    // Strict-refresh terminal on the closer itself.
    await store.enqueueIssue(
      makeIssueJob({
        delivery: "d-strict",
        mode: "follow-up",
        prNumber: PR,
        headSha: "oldhead000",
        issueNumber: ISSUE,
        mergeOnly: true,
        strictRefresh: true,
        trigger: { event: "issue_comment", commentId: 55, sender: "someone" },
      })
    );
    const strictLeased = await store.lease("worker-9", 60_000, new Date(), ["follow-up"]);
    if (!strictLeased) throw new Error("strict lease failed");
    await store.saveResult(strictLeased.id, "worker-9", { kind: "skip", reason: "stuck: too many follow-up rounds" });
    await store.markPublished(strictLeased.id, "worker-9", {
      state: "skipped",
      reason: "stuck: too many follow-up rounds",
    });
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
    const latch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const outcome = await store.stuckKick({
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      kick: "stuck",
      actor: "operator",
      idempotencyKey: "strict-kick",
      delivery: "strict-kick",
      closerPrNumber: PR,
      headSha: HEAD,
      expectedGeneration: latch.generation,
      expectedSkipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(outcome.status).toBe("ok");
    if (outcome.status !== "ok") return;
    expect(outcome.job.headSha).toBe(HEAD);
    expect(outcome.job.payload?.strictRefresh).toBeUndefined();
    expect(outcome.job.payload?.mergeOnly).toBeUndefined();
    expect(outcome.job.payload?.trigger).toEqual({ event: "review-failure", sender: "jumi" });
    expect(outcome.job.payload?.action).toBe("review-failure");
  });

  test("a fenced kick on a non-round-cap latch replays the terminal payload verbatim", async () => {
    const { store } = await latchedStore(3);
    const reason = "stuck: same finding repeated";
    await store.enqueueIssue(
      makeIssueJob({
        delivery: "d-verbatim",
        mode: "follow-up",
        prNumber: PR,
        headSha: "oldhead000",
        issueNumber: ISSUE,
        action: "issue_comment",
        mergeOnly: true,
        strictRefresh: true,
        strictBaseSha: "base-sha-1",
        trigger: { event: "issue_comment", commentId: 55, sender: "someone" },
      })
    );
    const leased = await store.lease("worker-v", 60_000, new Date(), ["follow-up"]);
    if (!leased) throw new Error("verbatim lease failed");
    await store.markPublished(leased.id, "worker-v", { state: "skipped", reason });
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, reason);
    await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
    // A closer review in flight no longer blocks this kick: only the
    // round-cap feedback reset carries that refusal.
    await store.enqueue(
      makeJob({
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        headSha: "otherhead00000000000000000000000000001",
        delivery: "d-review-inflight",
      })
    );
    const latch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const outcome = await store.stuckKick({
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      kick: "stuck",
      actor: "operator",
      idempotencyKey: "verbatim-kick",
      delivery: "verbatim-kick",
      closerPrNumber: PR,
      headSha: HEAD,
      expectedGeneration: latch.generation,
      expectedSkipReason: reason,
    });
    expect(outcome.status).toBe("ok");
    if (outcome.status !== "ok") return;
    expect(outcome.job.payload?.mergeOnly).toBe(true);
    expect(outcome.job.payload?.strictRefresh).toBe(true);
    expect(outcome.job.payload?.strictBaseSha).toBe("base-sha-1");
    expect(outcome.job.payload?.action).toBe("issue_comment");
    expect(outcome.job.payload?.trigger).toEqual({ event: "issue_comment", commentId: 55, sender: "someone" });
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
      generation: latch.generation + 1,
      skipReason: null,
    });
  });

  test("stale generation, wrong reason and competing review refuse without resetting", async () => {
    const { store } = await latchedStore(3);
    const latch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const base = {
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      kick: "stuck",
      actor: "operator",
      delivery: "x",
      closerPrNumber: PR,
      headSha: HEAD,
      syntheticPayload: syntheticPayload(),
      expectedSkipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    };
    const staleGen = await store.stuckKick({
      ...base,
      idempotencyKey: "k-gen",
      expectedGeneration: latch.generation + 9,
    });
    expect(staleGen.status).toBe("rejected");
    if (staleGen.status === "rejected") expect(staleGen.code).toBe("stale-kick");
    const wrongReason = await store.stuckKick({
      ...base,
      idempotencyKey: "k-reason",
      expectedGeneration: latch.generation,
      expectedSkipReason: "stuck: repeated error",
    });
    expect(wrongReason.status).toBe("rejected");
    if (wrongReason.status === "rejected") expect(wrongReason.code).toBe("stale-kick");
    await store.enqueue(
      makeJob({
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        headSha: "otherhead00000000000000000000000000001",
        delivery: "d-review-busy",
      })
    );
    const busy = await store.stuckKick({ ...base, idempotencyKey: "k-busy", expectedGeneration: latch.generation });
    expect(busy.status).toBe("rejected");
    if (busy.status === "rejected") expect(busy.code).toBe("conflict");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      generation: latch.generation,
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    expect(store.rows.some((entry) => entry.kind === "follow-up" && entry.state === "queued")).toBe(false);
  });
});

function liveForge(opts: ApiOpts & { getPrThrows?: boolean } = {}) {
  return {
    getPR: async () => {
      if (opts.getPrThrows) throw new Error("forge exploded → 500");
      return makePR({
        number: PR,
        body: `Fixes #${ISSUE}`,
        state: opts.prState ?? "open",
        merged: opts.merged ?? false,
        draft: opts.draft ?? false,
        mergeable: opts.mergeable ?? true,
        user: makeUser({ login: "alice" }),
        head: makeBranch({
          ref: "feature",
          sha: opts.headSha ?? HEAD,
          repo: opts.headRepo === null ? (null as never) : makeRepo({ full_name: opts.headRepo ?? "kirmanak/demo" }),
        }),
      });
    },
    getIssue: async () =>
      makeIssue({
        number: ISSUE,
        title: "Fix the crash",
        body: "issue body",
        html_url: `https://github.example/${OWNER}/${REPO}/issues/${ISSUE}`,
        updated_at: "2026-01-01T00:00:00Z",
        state: "open",
        labels: opts.labels ?? [{ name: "jumi" }],
      }),
    getRepo: async () => makeRepo({ default_branch: "main", clone_url: "https://github.example/kirmanak/demo.git" }),
    getRepoFile: async (_o: string, repo: string, path: string) => {
      if (path !== ".jumi.yml") return { found: false };
      if (repo === "jumi-config") {
        return opts.ownerYaml !== undefined ? { found: true, content: opts.ownerYaml } : { found: false };
      }
      if (opts.repoFileThrows && repo === REPO) throw new Error("forge exploded \u2192 500");
      return opts.repoYaml !== undefined ? { found: true, content: opts.repoYaml } : { found: false };
    },
    closePullRequest: async () => ({}),
    reopenPullRequest: async () => ({}),
  };
}

function githubHandler(
  store: MemoryReviewJobStore,
  forge: ReturnType<typeof liveForge>,
  opts: { blockingQuestionAuthors?: readonly string[] } = {}
) {
  return createBoardFetchHandler({
    store,
    forge: "github",
    peerToken: "tok",
    forgeApi: forge as never,
    maxFollowupRounds: 3,
    blockingQuestionAuthors: opts.blockingQuestionAuthors,
    getGrantNotice: () => undefined,
    logger: () => {},
  });
}

/** Per-number forge fake: PR open only when `closerOpen` and the number is the closer PR. */
function countingForge(calls: number[], closerOpen = true) {
  return {
    getPR: async (_owner: string, _repo: string, n: number) => {
      calls.push(n);
      const open = closerOpen && n === PR;
      return makePR({
        number: n,
        body: open ? `Fixes #${ISSUE}` : "Fixes #9999",
        state: open ? "open" : "closed",
        merged: !open,
        draft: false,
        mergeable: true,
        user: makeUser({ login: "alice" }),
        head: makeBranch({
          ref: "feature",
          sha: HEAD,
          repo: makeRepo({ full_name: `${OWNER}/${REPO}` }),
        }),
      });
    },
    getIssue: async () =>
      makeIssue({
        number: ISSUE,
        title: "Fix the crash",
        body: "issue body",
        html_url: `https://github.example/${OWNER}/${REPO}/issues/${ISSUE}`,
        state: "open",
        labels: [{ name: "jumi" }],
      }),
    getRepo: async () => makeRepo({ default_branch: "main", clone_url: "https://github.example/kirmanak/demo.git" }),
    getRepoFile: async () => ({ found: false as const }),
  };
}

function boardKickRequest(body: Record<string, unknown>): Request {
  return new Request("https://board.test/api/board/kick", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer tok" },
    body: JSON.stringify(body),
  });
}

describe("board round-cap feedback reset live recheck (#1420)", () => {
  test("happy path queues follow-up with full reset; effect must match the determined kind", async () => {
    const { store } = await latchedStore(3);
    const handler = githubHandler(store, liveForge({ mergeable: false }));
    const latch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const staleEffect = await handler(
      boardKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        effect: STUCK_FOLLOWUP_EFFECT,
        idempotencyKey: "live-1",
      })
    );
    expect(staleEffect.status).toBe(409);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual(latch);
    expect(store.rows.some((entry) => entry.kind === "follow-up" && entry.state === "queued")).toBe(false);
    const ok = await handler(
      boardKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        effect: STUCK_CONFLICT_EFFECT,
        idempotencyKey: "live-2",
      })
    );
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as Record<string, unknown>;
    expect(okBody.kind).toBe("conflict");
    expect(okBody.key).toBe(`conflict:${OWNER}/${REPO}#${PR}:${HEAD}`);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
      generation: latch.generation + 1,
      skipReason: null,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
  });

  test("moved head, lost pickup, closed PR and forge failure refuse without resetting", async () => {
    const scenarios: Array<{ name: string; forge: ApiOpts & { getPrThrows?: boolean }; status: number }> = [
      { name: "moved head", forge: { headSha: "f".repeat(40) }, status: 409 },
      { name: "lost pickup", forge: { labels: [] }, status: 409 },
      { name: "closed", forge: { prState: "closed", merged: true }, status: 409 },
      { name: "forge failure", forge: { getPrThrows: true }, status: 503 },
    ];
    for (const scenario of scenarios) {
      const { store } = await latchedStore(3);
      const handler = githubHandler(store, liveForge(scenario.forge));
      const before = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
      const res = await handler(
        boardKickRequest({
          owner: OWNER,
          repo: REPO,
          number: ISSUE,
          kick: "stuck",
          idempotencyKey: `live-${scenario.name}`,
        })
      );
      expect({ scenario: scenario.name, status: res.status }).toEqual({
        scenario: scenario.name,
        status: scenario.status,
      });
      expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual(before);
      expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
      expect(store.rows.some((entry) => entry.state === "queued" && entry.kind !== "review")).toBe(false);
    }
  });

  test("zero ceiling refuses the feedback reset", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 0);
    const row = await publishedPiRow(store, "d-zero");
    await handover(store, githubApi({ repoYaml: "max_followup_rounds: 0\n" }), row);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    const handler = githubHandler(store, liveForge({ repoYaml: "max_followup_rounds: 0\n" }));
    const res = await handler(
      boardKickRequest({ owner: OWNER, repo: REPO, number: ISSUE, kick: "stuck", idempotencyKey: "live-zero" })
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as Record<string, unknown>;
    expect(String(body.error)).toContain("disabled");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
  });

  test("peer-forwarded kick lands on the GitHub factory and peer rows offer the stuck action", async () => {
    const { store } = await latchedStore(3);
    const github = githubHandler(store, liveForge());
    const homelab = createBoardFetchHandler({
      store: new MemoryReviewJobStore(),
      peerUrl: "https://peer.internal",
      peerToken: "tok",
      fetchFn: (async (url: string, init?: RequestInit) => github(new Request(url, init))) as unknown as typeof fetch,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const read = await homelab(
      new Request("https://board.test/api/board", { headers: { "X-Forwarded-User": "operator" } })
    );
    expect(read.status).toBe(200);
    const readBody = (await read.json()) as { peers?: Record<string, { needs_kick?: Array<Record<string, unknown>> }> };
    const peerItems = readBody.peers?.github?.needs_kick ?? [];
    const peerItem = peerItems.find(
      (item) => item.number === ISSUE && (item.kick as { kick?: string })?.kick === "stuck"
    );
    expect(peerItem).toBeDefined();
    const peerKick = peerItem?.kick as {
      effect?: string;
      expectedSkipReason?: string;
      expectedGeneration?: number;
    };
    expect(peerKick.expectedSkipReason).toBe(TOO_MANY_FOLLOWUP_ROUNDS);
    expect(peerKick.expectedGeneration).toBeTypeOf("number");
    const kicked = await homelab(
      new Request("https://board.test/api/board/kick", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-User": "operator" },
        body: JSON.stringify({
          owner: OWNER,
          repo: REPO,
          number: ISSUE,
          forge: "github",
          kick: "stuck",
          effect: peerKick.effect ?? STUCK_FOLLOWUP_EFFECT,
          expectedSkipReason: peerKick.expectedSkipReason,
          expectedGeneration: peerKick.expectedGeneration,
          idempotencyKey: "peer-kick-1",
        }),
      })
    );
    expect(kicked.status).toBe(200);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
  });
});

describe("board stuck kick stale-confirmation fence on the Gitea factory (#1440)", () => {
  test("stale expected latch refuses on Gitea and the fresh confirmation lands", async () => {
    const { store } = await latchedStore(3);
    await store.enqueueIssue(
      makeIssueJob({ delivery: "d-gitea-term", mode: "follow-up", prNumber: PR, headSha: HEAD, issueNumber: ISSUE })
    );
    const leased = await store.lease("worker-g", 60_000, new Date(), ["follow-up"]);
    if (!leased) throw new Error("gitea terminal lease failed");
    await store.markPublished(leased.id, "worker-g", { state: "skipped", reason: TOO_MANY_FOLLOWUP_ROUNDS });
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
    const handler = createBoardFetchHandler({
      store,
      forge: "gitea",
      peerToken: "tok",
      forgeApi: liveForge() as never,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const latch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const giteaKickRequest = (body: Record<string, unknown>) =>
      new Request("https://board.test/api/board/kick", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-User": "operator" },
        body: JSON.stringify(body),
      });
    const stale = await handler(
      giteaKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        expectedSkipReason: TOO_MANY_FOLLOWUP_ROUNDS,
        expectedGeneration: latch.generation + 9,
        idempotencyKey: "gitea-stale-1",
      })
    );
    expect(stale.status).toBe(409);
    const staleBody = (await stale.json()) as Record<string, unknown>;
    expect(staleBody.code).toBe("stale-kick");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual(latch);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    expect(store.rows.some((entry) => entry.kind === "follow-up" && entry.state === "queued")).toBe(false);
    const ok = await handler(
      giteaKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        expectedSkipReason: TOO_MANY_FOLLOWUP_ROUNDS,
        expectedGeneration: latch.generation,
        idempotencyKey: "gitea-fresh-1",
      })
    );
    expect(ok.status).toBe(200);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
    expect(store.rows.filter((entry) => entry.kind === "follow-up" && entry.state === "queued")).toHaveLength(1);
  });
});

describe("board round-cap sit repair and zero display (#1420)", () => {
  test("missing sit is restored on read; a stronger sit is never replaced", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    const groups = await buildBoardGroups(store, "github", null, {
      feedbackCeilingFor: async () => 3,
      capIssueFor: openCapIssueFor,
    });
    const item = groups.needs_kick.find((entry) => entry.number === ISSUE);
    expect(item?.reason).toBe("implement-latch");
    expect(item?.kick?.kick).toBe("stuck");
    expect(item?.message).toContain(TOO_MANY_FOLLOWUP_ROUNDS);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });

    const strong = new MemoryReviewJobStore();
    await strong.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    await strong.sits.remember(OWNER, REPO, ISSUE, "no-changes");
    await buildBoardGroups(strong, "github", null, {
      feedbackCeilingFor: async () => 3,
      capIssueFor: openCapIssueFor,
    });
    expect(await strong.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "no-changes" });
  });

  test("a closed latched issue is not resurrected by board-read sit repair", async () => {
    const store = new MemoryReviewJobStore();
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
    // The close handler clears the sit and records the closure; the latch
    // row keeps the stuck reason. The next board read must not re-create
    // the sit the close handler just deleted.
    await store.sits.clear(OWNER, REPO, ISSUE);
    await store.sits.markPullClosed?.(OWNER, REPO, ISSUE);
    const groups = await buildBoardGroups(store, "github", null, {
      feedbackCeilingFor: async () => 3,
      capIssueFor: openCapIssueFor,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(groups.needs_kick.some((entry) => entry.number === ISSUE)).toBe(false);
    expect(groups.sitting.some((entry) => entry.number === ISSUE)).toBe(false);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
  });

  test("a failed restore retains the latch and retries on the next read", async () => {
    const store = new MemoryReviewJobStore();
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    const sits = store.sits as unknown as { remember: (...args: unknown[]) => Promise<void> };
    const original = sits.remember.bind(store.sits);
    sits.remember = async () => {
      throw new Error("sit store exploded");
    };
    const first = await buildBoardGroups(store, "github", null, {
      feedbackCeilingFor: async () => 3,
      capIssueFor: openCapIssueFor,
    });
    expect(first.needs_kick.some((entry) => entry.number === ISSUE)).toBe(false);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    sits.remember = original as typeof sits.remember;
    const second = await buildBoardGroups(store, "github", null, {
      feedbackCeilingFor: async () => 3,
      capIssueFor: openCapIssueFor,
    });
    expect(second.needs_kick.some((entry) => entry.number === ISSUE)).toBe(true);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
  });

  test("conflict settle clears the sit once; the next board read restores it", async () => {
    const { store } = await latchedStore(3);
    await store.enqueueIssue(
      makeIssueJob({ delivery: "d-conflict-settle", mode: "conflict", prNumber: PR, headSha: HEAD, issueNumber: ISSUE })
    );
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    const leased = await store.lease("worker-7", 60_000, new Date(), ["conflict"]);
    if (!leased) throw new Error("conflict lease failed");
    await store.markPublished(leased.id, "worker-7", { state: "succeeded" });
    const groups = await buildBoardGroups(store, "github", null, {
      feedbackCeilingFor: async () => 3,
      capIssueFor: openCapIssueFor,
    });
    expect(groups.needs_kick.some((entry) => entry.number === ISSUE && entry.kick?.kick === "stuck")).toBe(true);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
  });

  test("at zero the board shows why feedback is disabled and offers no reset", async () => {
    const store = new MemoryReviewJobStore();
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
    const groups = await buildBoardGroups(store, "github", null, {
      feedbackCeilingFor: async () => 0,
      capIssueFor: openCapIssueFor,
    });
    expect(groups.needs_kick.some((entry) => entry.number === ISSUE)).toBe(false);
    const item = groups.sitting.find((entry) => entry.number === ISSUE);
    expect(item?.message).toContain("disabled (round limit 0)");
    expect(item?.kick).toBeUndefined();
  });
});

const CONFLICT_CAP_REASON = "stuck: cannot resolve conflicts (3/3 conflict rounds)";
const QUESTION_MARKDOWN = "src/demo.ts:1: \u2753 q: is the timeout intentional?\n<!-- jumi-check: success -->";

async function githubBoardKickItem(
  handler: ReturnType<typeof githubHandler>,
  issueNumber = ISSUE
): Promise<Record<string, unknown>> {
  const res = await handler(new Request("https://board.test/api/board", { headers: { Authorization: "Bearer tok" } }));
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    needs_kick?: Array<Record<string, unknown>>;
    sitting?: Array<Record<string, unknown>>;
  };
  const item = [...(body.needs_kick ?? []), ...(body.sitting ?? [])].find((entry) => entry.number === issueNumber);
  if (!item) throw new Error("board item missing");
  return item;
}

function kickOf(item: Record<string, unknown>): {
  effect?: string;
  kick?: string;
  expectedSkipReason?: string;
  expectedGeneration?: number;
} {
  return (item.kick ?? {}) as {
    effect?: string;
    kick?: string;
    expectedSkipReason?: string;
    expectedGeneration?: number;
  };
}

describe("round-cap confirmation effects name the planned job (#1440)", () => {
  test("board offers the conflict effect on a live unmergeable closer and that confirmation lands", async () => {
    const { store } = await latchedStore(3);
    const handler = githubHandler(store, liveForge({ mergeable: false }));
    const item = await githubBoardKickItem(handler);
    const kick = kickOf(item);
    expect(kick.kick).toBe("stuck");
    expect(kick.effect).toBe(STUCK_CONFLICT_EFFECT);
    expect(kick.expectedSkipReason).toBe(TOO_MANY_FOLLOWUP_ROUNDS);
    expect(kick.expectedGeneration).toBeTypeOf("number");
    const res = await handler(
      boardKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        effect: kick.effect,
        expectedSkipReason: kick.expectedSkipReason,
        expectedGeneration: kick.expectedGeneration,
        idempotencyKey: "board-conflict-effect-1",
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.kind).toBe("conflict");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
  });

  test("board offers the follow-up effect on a mergeable closer", async () => {
    const { store } = await latchedStore(3);
    const handler = githubHandler(store, liveForge({ mergeable: true }));
    const kick = kickOf(await githubBoardKickItem(handler));
    expect(kick.effect).toBe(STUCK_FOLLOWUP_EFFECT);
    expect(kick.expectedSkipReason).toBe(TOO_MANY_FOLLOWUP_ROUNDS);
  });

  test("stale confirmation after the latch became a conflict cap refuses stale-kick; the refreshed item lands", async () => {
    const { store } = await latchedStore(3);
    const handler = githubHandler(store, liveForge());
    const staleKick = kickOf(await githubBoardKickItem(handler));
    expect(staleKick.expectedSkipReason).toBe(TOO_MANY_FOLLOWUP_ROUNDS);
    // A conflict wake allowed under the round-cap latch fails to its own cap
    // and replaces the issue reason while the implement-latch sit stays.
    await store.enqueueIssue(
      makeIssueJob({ delivery: "d-conflict-term", mode: "conflict", prNumber: PR, headSha: HEAD, issueNumber: ISSUE })
    );
    const leased = await store.lease("worker-c", 60_000, new Date(), ["conflict"]);
    if (!leased) throw new Error("conflict terminal lease failed");
    await store.markPublished(leased.id, "worker-c", { state: "skipped", reason: CONFLICT_CAP_REASON });
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, CONFLICT_CAP_REASON);
    await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
    const before = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    expect(before.skipReason).toBe(CONFLICT_CAP_REASON);

    const stale = await handler(
      boardKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        effect: staleKick.effect,
        expectedSkipReason: staleKick.expectedSkipReason,
        expectedGeneration: staleKick.expectedGeneration,
        idempotencyKey: "stale-conflict-cap-1",
      })
    );
    expect(stale.status).toBe(409);
    const staleBody = (await stale.json()) as Record<string, unknown>;
    expect(staleBody.code).toBe("stale-kick");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual(before);
    expect(store.rows.some((entry) => entry.kind === "conflict" && entry.state === "queued")).toBe(false);
    expect(store.rows.some((entry) => entry.kind === "follow-up" && entry.state === "queued")).toBe(false);

    const freshKick = kickOf(await githubBoardKickItem(handler));
    expect(freshKick.effect).toBe(STUCK_CONFLICT_EFFECT);
    expect(freshKick.expectedSkipReason).toBe(CONFLICT_CAP_REASON);
    const ok = await handler(
      boardKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        effect: freshKick.effect,
        expectedSkipReason: freshKick.expectedSkipReason,
        expectedGeneration: freshKick.expectedGeneration,
        idempotencyKey: "fresh-conflict-cap-1",
      })
    );
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as Record<string, unknown>;
    expect(okBody.kind).toBe("conflict");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
  });
});

describe("round-cap blocking-work recheck counts only blocking questions (#1440)", () => {
  async function questionLatchedStore(): Promise<MemoryReviewJobStore> {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    const row = await publishedPiRow(store, "d-question", QUESTION_MARKDOWN);
    // The green question review hands over nowhere (success trailer).
    await handover(store, githubApi(), row, { markdown: QUESTION_MARKDOWN });
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
    return store;
  }

  test("a plain question from a non-allowlisted author is not blocking work", async () => {
    const store = await questionLatchedStore();
    const handler = githubHandler(store, liveForge());
    const kick = kickOf(await githubBoardKickItem(handler));
    const before = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const res = await handler(
      boardKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        effect: kick.effect,
        expectedSkipReason: kick.expectedSkipReason,
        expectedGeneration: kick.expectedGeneration,
        idempotencyKey: "plain-question-1",
      })
    );
    expect(res.status).toBe(409);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual(before);
    expect(store.rows.some((entry) => entry.kind === "follow-up" && entry.state === "queued")).toBe(false);
  });

  test("the same question from an allowlisted author is blocking work and resets", async () => {
    const store = await questionLatchedStore();
    const handler = githubHandler(store, liveForge({ repoYaml: "blocking_question_authors:\n  - alice\n" }));
    const kick = kickOf(await githubBoardKickItem(handler));
    const res = await handler(
      boardKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        effect: kick.effect,
        expectedSkipReason: kick.expectedSkipReason,
        expectedGeneration: kick.expectedGeneration,
        idempotencyKey: "blocking-question-1",
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.kind).toBe("follow-up");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
  });

  test("a question author only in the deployment list is blocking work and resets", async () => {
    const store = await questionLatchedStore();
    // No repository/owner list names alice; only the deployment list does.
    const handler = githubHandler(store, liveForge(), { blockingQuestionAuthors: ["alice"] });
    const kick = kickOf(await githubBoardKickItem(handler));
    const latch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const res = await handler(
      boardKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        effect: kick.effect,
        expectedSkipReason: kick.expectedSkipReason,
        expectedGeneration: kick.expectedGeneration,
        idempotencyKey: "deployment-question-1",
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.kind).toBe("follow-up");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
      generation: latch.generation + 1,
      skipReason: null,
    });
  });
});

describe("round-cap reset scans past newer review rows (#1440)", () => {
  async function laterSucceededReviewRow(
    store: MemoryReviewJobStore,
    delivery: string,
    headSha: string
  ): Promise<void> {
    await store.enqueue(makeJob({ owner: OWNER, repo: REPO, prNumber: PR, headSha, delivery }));
    const leased = await store.lease("engine-2", 60_000, new Date(), ["review"]);
    if (!leased) throw new Error("lease failed");
    await store.saveResult(leased.id, "engine-2", { kind: "markdown", markdown: FAILURE_MARKDOWN, harnessMode: "pi" });
    await store.markPublished(leased.id, "engine-2", { state: "succeeded" });
  }

  function laterSkippedReviewRow(store: MemoryReviewJobStore): void {
    // A same-head re-review enqueue dedupes against the succeeded closer, so
    // seed the newer terminal row directly (the row shape stays the real one).
    const closer = store.rows.find((row) => row.kind === "review" && row.state === "succeeded");
    if (!closer) throw new Error("succeeded closer missing");
    const nextId = Math.max(...store.rows.map((row) => row.id)) + 1;
    store.rows.push({
      ...closer,
      id: nextId,
      state: "skipped",
      delivery: "d-later-skipped",
      jobKey: `review:${OWNER}/${REPO}#${PR}:later-skipped`,
    });
  }

  async function kickAfterLaterRow(
    store: MemoryReviewJobStore,
    idempotencyKey: string
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const handler = githubHandler(store, liveForge());
    const res = await handler(
      boardKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        idempotencyKey,
      })
    );
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  }

  test("a newer skipped review for the same pull does not hide the succeeded closer", async () => {
    const { store } = await latchedStore(3);
    laterSkippedReviewRow(store);
    // The per-pull terminal projection now reports only the skipped row.
    const latest = (await store.listTerminalReviews()).find((row) => row.prNumber === PR);
    expect(latest?.state).toBe("skipped");
    const latch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const { status, body } = await kickAfterLaterRow(store, "later-skipped-1");
    expect(status).toBe(200);
    expect(body.kind).toBe("follow-up");
    expect(body.key).toBe(`follow-up:${OWNER}/${REPO}#${PR}:${HEAD}`);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
      generation: latch.generation + 1,
      skipReason: null,
    });
  });

  test("a newer succeeded review at a prior head does not hide the live-head closer", async () => {
    const { store } = await latchedStore(3);
    await laterSucceededReviewRow(store, "d-later-prior-head", "a".repeat(40));
    const latest = (await store.listTerminalReviews()).find((row) => row.prNumber === PR);
    expect(latest?.headSha).toBe("a".repeat(40));
    const { status, body } = await kickAfterLaterRow(store, "later-prior-head-1");
    expect(status).toBe(200);
    expect(body.kind).toBe("follow-up");
    expect(body.key).toBe(`follow-up:${OWNER}/${REPO}#${PR}:${HEAD}`);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
  });

  test("a closer named by no live cell still resets when its newest terminal row is skipped", async () => {
    const store = new MemoryReviewJobStore();
    // The follow-up cell still names the prior pull (999); settlement
    // preserves cells, so only the terminal-review scan can surface PR.
    await seedLatch(store, 3, 999);
    const row = await publishedPiRow(store, "d-closer-not-in-cell");
    await handover(store, githubApi(), row);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    laterSkippedReviewRow(store);
    const latest = (await store.listTerminalReviews()).find((entry) => entry.prNumber === PR);
    expect(latest?.state).toBe("skipped");
    const calls: number[] = [];
    const handler = createBoardFetchHandler({
      store,
      forge: "github",
      peerToken: "tok",
      forgeApi: countingForge(calls) as never,
      maxFollowupRounds: 3,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const latch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const res = await handler(
      boardKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        idempotencyKey: "closer-not-in-cell-1",
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.kind).toBe("follow-up");
    expect(body.key).toBe(`follow-up:${OWNER}/${REPO}#${PR}:${HEAD}`);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
      generation: latch.generation + 1,
      skipReason: null,
    });
  });
});

describe("round-cap unreadable repo settings hold settlement and reset (#1440)", () => {
  test("a thrown repository-file read holds the handover; the readable retry latches", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    const row = await publishedPiRow(store, "d-unreadable");
    const opts: ApiOpts = { repoFileThrows: true };
    const api = githubApi(opts);
    await expect(handover(store, api, row)).rejects.toThrow(/round-cap settings unreadable/);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    opts.repoFileThrows = false;
    await handover(store, api, row);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
  });

  test("an owner-merged load with an unreadable repository file also holds", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    const row = await publishedPiRow(store, "d-unreadable-owner");
    const api = githubApi({ repoFileThrows: true, ownerYaml: "blocking_question_authors:\n  - alice\n" });
    await expect(handover(store, api, row)).rejects.toThrow(/round-cap settings unreadable/);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
  });

  test("an unreadable owner-file lookup holds the handover instead of retiring it; the readable retry latches", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    const row = await publishedPiRow(store, "d-unreadable-owner-file");
    const opts: ApiOpts = { ownerFileThrows: true };
    const api = githubApi(opts);
    await expect(handover(store, api, row)).rejects.toThrow(/round-cap settings unreadable/);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    opts.ownerFileThrows = false;
    await handover(store, api, row);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
  });

  test("a question-only review under an unreadable repo file holds instead of deciding from the fallback list", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    const row = await publishedPiRow(store, "d-unreadable-question", QUESTION_MARKDOWN);
    const opts: ApiOpts = { repoFileThrows: true };
    const api = githubApi(opts);
    // Alice is allowlisted only by the unreadable repo file: the fallback
    // list sees an advisory question, so the hold must not retire the
    // obligation before the readable retry decides it (and latches).
    await expect(handover(store, api, row, { markdown: QUESTION_MARKDOWN })).rejects.toThrow(
      /round-cap settings unreadable/
    );
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    opts.repoFileThrows = false;
    opts.repoYaml = "blocking_question_authors:\n  - alice\n";
    await handover(store, api, row, { markdown: QUESTION_MARKDOWN });
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
  });

  test("an unreadable repo file holds below the fallback ceiling when the repo ceiling is lower; the readable retry latches", async () => {
    const store = new MemoryReviewJobStore();
    // Round 1 is below the deployment fallback (3) but at the repository
    // ceiling (1) once readable: the unreadable attempt must still hold.
    await seedLatch(store, 1);
    const row = await publishedPiRow(store, "d-unreadable-below-fallback");
    const opts: ApiOpts = { repoFileThrows: true, repoYaml: "max_followup_rounds: 1\n" };
    const api = githubApi(opts);
    await expect(handover(store, api, row)).rejects.toThrow(/round-cap settings unreadable/);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    opts.repoFileThrows = false;
    await handover(store, api, row);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
  });

  test("an unreadable repo file holds at round zero; the readable retry enqueues below the real ceiling", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 0);
    const row = await publishedPiRow(store, "d-unreadable-round-zero");
    const opts: ApiOpts = { repoFileThrows: true, repoYaml: "max_followup_rounds: 2\n" };
    const api = githubApi(opts);
    await expect(handover(store, api, row)).rejects.toThrow(/round-cap settings unreadable/);
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    opts.repoFileThrows = false;
    const result = await handover(store, api, row);
    expect(result?.queued).toBe(true);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
  });

  test("an unreadable repo file holds a green advisory review at round zero; the readable retry at ceiling 0 neither enqueues nor latches", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 0);
    const row = await publishedPiRow(store, "d-unreadable-advisory", ADVISORY_MARKDOWN);
    const opts: ApiOpts = { repoFileThrows: true, repoYaml: "max_followup_rounds: 0\n" };
    const api = githubApi(opts);
    // The effective ceiling is unknown while the repo file is unreadable (it
    // can lower it to 0), so a green advisory wake must hold for a readable
    // retry instead of enqueueing on the fallback ceiling.
    await expect(handover(store, api, row, { markdown: ADVISORY_MARKDOWN })).rejects.toThrow(
      /round-cap settings unreadable/
    );
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    opts.repoFileThrows = false;
    const result = await handover(store, api, row, { markdown: ADVISORY_MARKDOWN });
    expect(result).toBeUndefined();
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
  });

  test("an unreadable repo file holds a green suggestion review; the readable retry enqueues below the real ceiling", async () => {
    const suggestion = "src/demo.ts:1: 💡 simpler: drop the helper\n<!-- jumi-check: success; 1 suggestion -->";
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 0);
    const row = await publishedPiRow(store, "d-unreadable-suggestion", suggestion);
    const opts: ApiOpts = { repoFileThrows: true, repoYaml: "max_followup_rounds: 2\n" };
    const api = githubApi(opts);
    await expect(handover(store, api, row, { markdown: suggestion })).rejects.toThrow(/round-cap settings unreadable/);
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    opts.repoFileThrows = false;
    const result = await handover(store, api, row, { markdown: suggestion });
    expect(result?.queued).toBe(true);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
  });

  test("board reset answers 503 under unreadable settings and resets nothing", async () => {
    for (const forge of [
      liveForge({ repoFileThrows: true }),
      liveForge({ repoFileThrows: true, ownerYaml: "blocking_question_authors:\n  - alice\n" }),
    ]) {
      const { store } = await latchedStore(3);
      const handler = githubHandler(store, forge);
      const before = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
      const res = await handler(
        boardKickRequest({ owner: OWNER, repo: REPO, number: ISSUE, kick: "stuck", idempotencyKey: "unreadable-kick" })
      );
      expect(res.status).toBe(503);
      expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual(before);
      expect(store.rows.some((entry) => entry.kind === "follow-up" && entry.state === "queued")).toBe(false);
    }
  });
});

describe("round-cap closer candidate bound and board-read effect cache (#1440)", () => {
  function pushTerminalReviewRow(store: MemoryReviewJobStore, prNumber: number, state: ReviewJobRecord["state"]): void {
    const base = store.rows.find((row) => row.kind === "review" && row.state === "succeeded");
    if (!base) throw new Error("succeeded base row missing");
    const nextId = Math.max(...store.rows.map((row) => row.id)) + 1;
    store.rows.push({
      ...base,
      id: nextId,
      state,
      prNumber,
      delivery: `bound-${nextId}`,
      jobKey: `review:${OWNER}/${REPO}#${prNumber}:bound-${nextId}`,
    });
  }

  test("closer discovery fetches only the bounded newest terminal candidates", async () => {
    const { store } = await latchedStore(3);
    for (let prNumber = 1000; prNumber < 1120; prNumber++) pushTerminalReviewRow(store, prNumber, "succeeded");
    const calls: number[] = [];
    const resolver = makeBoardRoundCapEffectResolver(store, countingForge(calls, false) as never, "github", 3);
    if (!resolver) throw new Error("effect resolver missing");
    const effect = await resolver(OWNER, REPO, ISSUE);
    expect(effect).toBeUndefined();
    // The follow-up cell candidate plus at most 50 recent terminal pulls,
    // never every reviewed pull in the repository (120 seeded here).
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.length).toBeLessThanOrEqual(51);
    expect(calls).not.toContain(1000);
  });

  test("the effect resolver caches its plan across reads until the TTL expires", async () => {
    const { store } = await latchedStore(3);
    const calls: number[] = [];
    const forge = countingForge(calls) as never;
    const resolver = makeBoardRoundCapEffectResolver(store, forge, "github", 3);
    if (!resolver) throw new Error("effect resolver missing");
    expect(await resolver(OWNER, REPO, ISSUE)).toBe(STUCK_FOLLOWUP_EFFECT);
    const afterFirst = calls.length;
    expect(afterFirst).toBeGreaterThan(0);
    expect(await resolver(OWNER, REPO, ISSUE)).toBe(STUCK_FOLLOWUP_EFFECT);
    expect(calls.length).toBe(afterFirst);
    const uncached = makeBoardRoundCapEffectResolver(store, forge, "github", 3, undefined, 0);
    if (!uncached) throw new Error("effect resolver missing");
    await uncached(OWNER, REPO, ISSUE);
    const afterUncachedFirst = calls.length;
    await uncached(OWNER, REPO, ISSUE);
    expect(calls.length).toBeGreaterThan(afterUncachedFirst);
  });

  test("repeated board reads on one handler do not rerun the closer scan", async () => {
    const { store } = await latchedStore(3);
    const calls: number[] = [];
    const handler = createBoardFetchHandler({
      store,
      forge: "github",
      peerToken: "tok",
      forgeApi: countingForge(calls) as never,
      maxFollowupRounds: 3,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const read = () =>
      handler(new Request("https://board.test/api/board", { headers: { Authorization: "Bearer tok" } }));
    const first = await read();
    expect(first.status).toBe(200);
    const afterFirst = calls.length;
    expect(afterFirst).toBeGreaterThan(0);
    const second = await read();
    expect(second.status).toBe(200);
    expect(calls.length).toBe(afterFirst);
  });

  test("board polls reuse the handler-lived ceiling cache instead of rereading repo policy per request", async () => {
    const { store } = await latchedStore(3);
    const base = liveForge();
    let policyReads = 0;
    let prReads = 0;
    const handler = createBoardFetchHandler({
      store,
      forge: "github",
      peerToken: "tok",
      forgeApi: {
        ...base,
        getPR: async () => {
          prReads++;
          return base.getPR();
        },
        getRepo: async () => {
          policyReads++;
          return base.getRepo();
        },
        getRepoFile: async (owner: string, repo: string, path: string) => {
          policyReads++;
          return base.getRepoFile(owner, repo, path);
        },
      } as never,
      maxFollowupRounds: 3,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const read = () =>
      handler(new Request("https://board.test/api/board", { headers: { Authorization: "Bearer tok" } }));
    expect((await read()).status).toBe(200);
    const policyAfterFirst = policyReads;
    const prAfterFirst = prReads;
    expect(policyAfterFirst).toBeGreaterThan(0);
    expect((await read()).status).toBe(200);
    expect(policyReads).toBe(policyAfterFirst);
    expect(prReads).toBe(prAfterFirst);
  });

  test("an unreadable repo policy is cached for the TTL and short-circuits the effect plan on board reads", async () => {
    const { store } = await latchedStore(3);
    const base = liveForge({ repoFileThrows: true });
    let policyReads = 0;
    let prReads = 0;
    const handler = createBoardFetchHandler({
      store,
      forge: "github",
      peerToken: "tok",
      forgeApi: {
        ...base,
        getPR: async () => {
          prReads++;
          return base.getPR();
        },
        getRepo: async () => {
          policyReads++;
          return base.getRepo();
        },
        getRepoFile: async (owner: string, repo: string, path: string) => {
          policyReads++;
          return base.getRepoFile(owner, repo, path);
        },
      } as never,
      maxFollowupRounds: 3,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const read = () =>
      handler(new Request("https://board.test/api/board", { headers: { Authorization: "Bearer tok" } }));
    expect((await read()).status).toBe(200);
    const policyAfterFirst = policyReads;
    expect(policyAfterFirst).toBeGreaterThan(0);
    // The failed ceiling lookup short-circuits the effect plan, so the
    // closer scan never runs its per-candidate getPR fetches.
    expect(prReads).toBe(0);
    expect((await read()).status).toBe(200);
    expect(policyReads).toBe(policyAfterFirst);
    expect(prReads).toBe(0);
  });

  test("the ceiling resolver honours its TTL: zero rescans, the default caches", async () => {
    const base = liveForge();
    let reads = 0;
    const forge = {
      getRepo: async () => {
        reads++;
        return base.getRepo();
      },
      getRepoFile: async (owner: string, repo: string, path: string) => {
        reads++;
        return base.getRepoFile(owner, repo, path);
      },
    };
    const uncached = makeBoardFeedbackCeilingResolver(forge as never, "github", 3, undefined, 0);
    if (!uncached) throw new Error("ceiling resolver missing");
    expect(await uncached(OWNER, REPO)).toBe(3);
    const afterFirstUncached = reads;
    expect(await uncached(OWNER, REPO)).toBe(3);
    expect(reads).toBeGreaterThan(afterFirstUncached);
    const cached = makeBoardFeedbackCeilingResolver(forge as never, "github", 3);
    if (!cached) throw new Error("ceiling resolver missing");
    expect(await cached(OWNER, REPO)).toBe(3);
    const afterFirstCached = reads;
    expect(await cached(OWNER, REPO)).toBe(3);
    expect(reads).toBe(afterFirstCached);
  });
});

describe("MCP board read at a zero round limit (#1440)", () => {
  test("the board tool shows why feedback is disabled and offers no stuck reset", async () => {
    const store = new MemoryReviewJobStore();
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
    const handler = createBoardFetchHandler({
      store,
      forge: "github",
      peerToken: "tok",
      mcpToken: "mcp-read-token",
      forgeApi: liveForge({ repoYaml: "max_followup_rounds: 0\n" }) as never,
      maxFollowupRounds: 3,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
    const client = new Client({ name: "round-cap-mcp-test", version: "1.0.0" });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
        requestInit: { headers: { Authorization: "Bearer mcp-read-token" } },
      });
      await client.connect(transport);
      const board = await client.callTool({ name: "board", arguments: {} });
      expect(board.isError).toBeFalsy();
      const rec = board as { content?: Array<{ type?: string; text?: string }> };
      const text = rec.content?.[0]?.text;
      if (typeof text !== "string") throw new Error("expected board text content");
      const groups = JSON.parse(text) as {
        needs_kick: Array<Record<string, unknown>>;
        sitting: Array<Record<string, unknown>>;
      };
      expect(groups.needs_kick.some((entry) => entry.number === ISSUE)).toBe(false);
      const item = groups.sitting.find((entry) => entry.number === ISSUE);
      expect(item).toBeDefined();
      expect(String(item?.message)).toContain("disabled (round limit 0)");
      expect(item?.kick).toBeUndefined();
      await client.close();
    } finally {
      server.stop(true);
    }
  });
});

describe("round-cap fail-closed follow-ups (#1440 round 5)", () => {
  test("unreadable settings never retire on the fallback pickup label for custom pickup_label repos; the readable retry latches", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    const row = await publishedPiRow(store, "d-unreadable-custom-pickup");
    const opts: ApiOpts = {
      repoFileThrows: true,
      repoYaml: "pickup_label: custom-pickup\n",
      labels: [{ name: "custom-pickup" }],
    };
    const api = githubApi(opts);
    // The issue carries only the custom label, so the fallback `jumi`
    // policy would call it unpicked and retire the obligation; under
    // unreadable settings pickup must not be decided at all.
    await expect(handover(store, api, row)).rejects.toThrow(/round-cap settings unreadable/);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    opts.repoFileThrows = false;
    await handover(store, api, row);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
  });

  test("board reset in a restricted-mode repository refuses without clearing the latch or queueing work", async () => {
    for (const mode of ["review-only", "off"]) {
      const { store } = await latchedStore(3);
      const handler = githubHandler(store, liveForge({ repoYaml: `mode: ${mode}\n` }));
      const before = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
      const res = await handler(
        boardKickRequest({ owner: OWNER, repo: REPO, number: ISSUE, kick: "stuck", idempotencyKey: `mode-${mode}` })
      );
      expect(res.status).toBe(422);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.code).toBe("not-kickable");
      expect(String(body.error)).toContain(mode);
      expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual(before);
      expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
      expect(store.rows.some((entry) => entry.state === "queued" && entry.kind !== "review")).toBe(false);
    }
  });

  function pushNewerSucceededRow(store: MemoryReviewJobStore, overrides: Partial<ReviewJobRecord>): void {
    const base = store.rows.find((row) => row.kind === "review" && row.state === "succeeded");
    if (!base) throw new Error("succeeded base row missing");
    const nextId = Math.max(...store.rows.map((row) => row.id)) + 1;
    store.rows.push({
      ...base,
      ...overrides,
      id: nextId,
      delivery: `d-newer-kick-${nextId}`,
      jobKey: `review:${OWNER}/${REPO}#${PR}:newer-kick-${nextId}`,
    });
  }

  test("board reset refuses when the newest succeeded review at the live head is green, never falling back to the older blocking row", async () => {
    const { store } = await latchedStore(3);
    pushNewerSucceededRow(store, {
      resultMarkdown: "looks good\n<!-- jumi-check: success -->",
      resultJson: null,
    });
    const handler = githubHandler(store, liveForge());
    const before = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const res = await handler(
      boardKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        idempotencyKey: "newest-green-kick",
      })
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("stale-kick");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual(before);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    expect(store.rows.some((entry) => entry.kind === "follow-up" && entry.state === "queued")).toBe(false);
  });

  test("an incomplete newest succeeded row at the live head does not hide the older blocking row", async () => {
    const { store } = await latchedStore(3);
    pushNewerSucceededRow(store, { resultMarkdown: null, resultJson: null });
    const handler = githubHandler(store, liveForge());
    const res = await handler(
      boardKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        effect: STUCK_FOLLOWUP_EFFECT,
        idempotencyKey: "newest-incomplete-kick",
      })
    );
    expect(res.status).toBe(200);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({ skipReason: null });
  });

  test("sit repair probes the issue sit by key: an existing stronger sit past the capped list is left alone", async () => {
    let remembered = false;
    const store = {
      listRoundCapLatchedIssues: async () => [{ owner: OWNER, repo: REPO, issueNumber: ISSUE }],
      sits: {
        get: async () => ({
          owner: OWNER,
          repo: REPO,
          number: ISSUE,
          reason: "no-changes",
          decidedAt: 1,
          updatedAt: 1,
        }),
        remember: async () => {
          remembered = true;
        },
      },
    };
    const restored = await repairBoardRoundCapSits(store as never, new Set(), undefined, openCapIssueSession());
    expect(restored).toEqual([]);
    expect(remembered).toBe(false);
  });

  test("sit repair skips a closed latched issue even when its sit is missing", async () => {
    let remembered = false;
    const store = {
      listRoundCapLatchedIssues: async () => [{ owner: OWNER, repo: REPO, issueNumber: ISSUE }],
      sits: {
        get: async () => undefined,
        remember: async () => {
          remembered = true;
        },
      },
    };
    const restored = await repairBoardRoundCapSits(
      store as never,
      new Set(),
      new Set([`${OWNER}/${REPO}#${ISSUE}`]),
      openCapIssueSession()
    );
    expect(restored).toEqual([]);
    expect(remembered).toBe(false);
  });

  test("sit repair writes implement-latch only when no sit exists for the key, and stays hands-off when the probe fails", async () => {
    let remembered = 0;
    const missing = {
      listRoundCapLatchedIssues: async () => [{ owner: OWNER, repo: REPO, issueNumber: ISSUE }],
      sits: {
        get: async () => undefined,
        remember: async () => {
          remembered++;
        },
      },
    };
    const restored = await repairBoardRoundCapSits(missing as never, new Set(), undefined, openCapIssueSession());
    expect(remembered).toBe(1);
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ owner: OWNER, repo: REPO, number: ISSUE, reason: "implement-latch" });

    let rememberedOnFailure = false;
    const failingProbe = {
      listRoundCapLatchedIssues: async () => [{ owner: OWNER, repo: REPO, issueNumber: ISSUE }],
      sits: {
        get: async (): Promise<never> => {
          throw new Error("sit store exploded");
        },
        remember: async () => {
          rememberedOnFailure = true;
        },
      },
    };
    expect(await repairBoardRoundCapSits(failingProbe as never, new Set(), undefined, openCapIssueSession())).toEqual(
      []
    );
    expect(rememberedOnFailure).toBe(false);
  });
});

describe("round-cap confirmation keeps the first verified generation (#1461)", () => {
  function planningRaceForge(race: () => Promise<void>, opts: ApiOpts = {}): ReturnType<typeof liveForge> {
    const forge = liveForge(opts);
    const original = forge.getRepoFile;
    let raced = false;
    return {
      ...forge,
      getRepoFile: async (owner: string, repo: string, path: string) => {
        if (!raced) {
          raced = true;
          await race();
        }
        return original(owner, repo, path);
      },
    };
  }

  async function raceDuringPlanning(mode: "reset" | "relatch"): Promise<void> {
    const { store, row } = await latchedStore(3);
    const before = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const handler = githubHandler(
      store,
      planningRaceForge(async () => {
        const b = await store.stuckKick({
          owner: OWNER,
          repo: REPO,
          issueNumber: ISSUE,
          kick: "stuck",
          actor: "operator-b",
          idempotencyKey: `race-b-${mode}`,
          delivery: `race-b-${mode}`,
          closerPrNumber: PR,
          headSha: HEAD,
          syntheticPayload: syntheticPayload(),
          terminalReviewJobId: row.id,
          expectedGeneration: before.generation,
          expectedSkipReason: TOO_MANY_FOLLOWUP_ROUNDS,
        });
        expect(b.status).toBe("ok");
        const leased = await store.lease("worker-b", 60_000, new Date(), ["follow-up"]);
        if (!leased) throw new Error("rival follow-up lease failed");
        await store.markCancelled(leased.id, "worker-b");
        if (mode === "relatch") {
          await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
          await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
        }
      })
    );
    const res = await handler(
      boardKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        idempotencyKey: `race-a-${mode}`,
        expectedGeneration: before.generation,
        expectedSkipReason: TOO_MANY_FOLLOWUP_ROUNDS,
      })
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("stale-kick");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
      generation: before.generation + 1,
      skipReason: mode === "relatch" ? TOO_MANY_FOLLOWUP_ROUNDS : null,
    });
    expect(store.rows.filter((entry) => entry.kind === "follow-up")).toHaveLength(1);
    expect(store.rows.filter((entry) => entry.kind === "follow-up" && entry.state === "queued")).toHaveLength(0);
    if (mode === "relatch") {
      expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    } else {
      expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    }
  }

  test("a reset during planning rejects 409 without a second job or second reset", async () => {
    await raceDuringPlanning("reset");
  });

  test("a same-reason re-latch during planning rejects 409 without a second job or second reset", async () => {
    await raceDuringPlanning("relatch");
  });

  test("a reset after the planning latch read still rejects 409 at the locked check", async () => {
    const { store } = await latchedStore(3);
    const before = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const forge = liveForge();
    const originalIssue = forge.getIssue;
    let raced = false;
    const racing = {
      ...forge,
      getIssue: async () => {
        if (!raced) {
          raced = true;
          await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
        }
        return originalIssue();
      },
    };
    const handler = githubHandler(store, racing as ReturnType<typeof liveForge>);
    const res = await handler(
      boardKickRequest({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        idempotencyKey: "race-after-plan",
        expectedGeneration: before.generation,
        expectedSkipReason: TOO_MANY_FOLLOWUP_ROUNDS,
      })
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("stale-kick");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
      generation: before.generation + 1,
      skipReason: null,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(store.rows.some((entry) => entry.kind === "follow-up" && entry.state === "queued")).toBe(false);
  });
});

describe("round-cap sit repair atomicity and idempotence (#1461)", () => {
  test("mem: a reset after the board list leaves no phantom implement-latch sit", async () => {
    const store = new MemoryReviewJobStore();
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    const original = store.listRoundCapLatchedIssues.bind(store);
    store.listRoundCapLatchedIssues = async (limit?: number) => {
      const listed = await original(limit);
      await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
      return listed;
    };
    expect(await repairBoardRoundCapSits(store, new Set(), undefined, openCapIssueSession())).toEqual([]);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 1, skipReason: null });
  });

  test("mem: a concurrent no-changes sit is preserved by repair", async () => {
    const store = new MemoryReviewJobStore();
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    const original = store.sits.isPullClosed!.bind(store.sits);
    let injected = false;
    store.sits.isPullClosed = async (owner: string, repo: string, number: number) => {
      if (!injected) {
        injected = true;
        await store.sits.remember(OWNER.toUpperCase(), REPO.toUpperCase(), ISSUE, "no-changes");
      }
      return original(owner, repo, number);
    };
    expect(await repairBoardRoundCapSits(store, new Set(), undefined, openCapIssueSession())).toEqual([]);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "no-changes" });
  });

  test("mem: repair rechecks busy and closed state under the lock", async () => {
    const busy = new MemoryReviewJobStore();
    await busy.enqueueIssue(
      makeIssueJob({ delivery: "repair-busy", mode: "follow-up", prNumber: PR, headSha: HEAD, issueNumber: ISSUE })
    );
    await busy.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    expect(await repairBoardRoundCapSits(busy, new Set(), undefined, openCapIssueSession())).toEqual([]);
    expect(await busy.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();

    const closed = new MemoryReviewJobStore();
    await closed.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    await closed.sits.markPullClosed?.(OWNER, REPO, ISSUE);
    expect(await repairBoardRoundCapSits(closed, new Set(), undefined, openCapIssueSession())).toEqual([]);
    expect(await closed.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
  });

  test("mem: repair checks closure for latched candidates concurrently", async () => {
    let active = 0;
    let peak = 0;
    let started = 0;
    let release!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = {
      listRoundCapLatchedIssues: async () => [
        { owner: OWNER, repo: REPO, issueNumber: ISSUE },
        { owner: OWNER, repo: REPO, issueNumber: ISSUE + 1 },
      ],
      sits: {
        get: async () => undefined,
        remember: async () => {},
        isPullClosed: async () => {
          started += 1;
          active += 1;
          peak = Math.max(peak, active);
          if (started === 2) release();
          await Promise.race([bothStarted, Bun.sleep(50)]);
          active -= 1;
          return false;
        },
      },
    };
    const restored = await repairBoardRoundCapSits(store as never, new Set(), new Set(), openCapIssueSession());
    expect(peak).toBe(2);
    expect(restored.map((sit) => sit.number).sort((a, b) => a - b)).toEqual([ISSUE, ISSUE + 1]);
  });
});

describe("round-cap cap sits require a live open issue (#1465)", () => {
  type IssueForge = {
    getIssue: (owner: string, repo: string, number: number, signal?: AbortSignal) => Promise<unknown>;
  };

  function issueForge(getIssue: IssueForge["getIssue"]): IssueForge {
    return { getIssue };
  }

  function boardHandler(store: MemoryReviewJobStore, forge: "github" | "gitea", forgeApi: IssueForge, extra = {}) {
    return createBoardFetchHandler({
      store,
      forge,
      peerToken: "tok",
      forgeApi: forgeApi as never,
      getGrantNotice: () => undefined,
      logger: () => {},
      ...extra,
    });
  }

  async function readBoard(
    handler: (request: Request) => Promise<Response>,
    headers: Record<string, string> = { "X-Forwarded-User": "operator", Authorization: "Bearer tok" }
  ): Promise<{
    needs_kick: Array<Record<string, unknown>>;
    sitting: Array<Record<string, unknown>>;
    needs_kick_overflow?: number;
  }> {
    const res = await handler(new Request("https://board.test/api/board", { headers }));
    expect(res.status).toBe(200);
    return (await res.json()) as {
      needs_kick: Array<Record<string, unknown>>;
      sitting: Array<Record<string, unknown>>;
      needs_kick_overflow?: number;
    };
  }

  function visible(
    body: { needs_kick: Array<Record<string, unknown>>; sitting: Array<Record<string, unknown>> },
    number = ISSUE
  ) {
    return [...body.needs_kick, ...body.sitting].some((item) => item.number === number);
  }

  async function seedConflictTerminal(store: MemoryReviewJobStore, number = ISSUE, prNumber = PR): Promise<void> {
    await store.enqueueIssue(
      makeIssueJob({ delivery: `d-term-${number}`, mode: "follow-up", prNumber, headSha: HEAD, issueNumber: number })
    );
    const leased = await store.lease("worker-g", 60_000, new Date(), ["follow-up"]);
    if (!leased) throw new Error("terminal lease failed");
    await store.saveResult(leased.id, "worker-g", { kind: "skip", reason: TOO_MANY_FOLLOWUP_ROUNDS });
    await store.markPublished(leased.id, "worker-g", { state: "skipped", reason: TOO_MANY_FOLLOWUP_ROUNDS });
    await store.setIssueSkipReason(OWNER, REPO, number, TOO_MANY_FOLLOWUP_ROUNDS);
    await store.sits.remember(OWNER, REPO, number, "implement-latch");
  }

  test("closed issues create nothing and stay hidden on HTTP, peer and MCP for both forges", async () => {
    for (const forge of ["github", "gitea"] as const) {
      for (const marker of ["none", "pr-only"] as const) {
        const store = new MemoryReviewJobStore();
        await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
        if (marker === "pr-only") await store.sits.markPullClosed?.(OWNER, REPO, PR);
        const closedForge = issueForge(async (_o, _r, number) => ({ number, state: "closed" }));
        const handler = boardHandler(store, forge, closedForge);
        const first = await readBoard(handler);
        const second = await readBoard(handler);
        for (const body of [first, second]) {
          expect(visible(body)).toBe(false);
          expect(body.needs_kick_overflow).toBeUndefined();
        }
        expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();

        await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
        const seeded = await readBoard(handler);
        expect(visible(seeded)).toBe(false);
        expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
      }
    }

    // HTTP, peer and MCP visibility on a closed issue with a seeded sit.
    const githubStore = new MemoryReviewJobStore();
    await githubStore.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    await githubStore.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
    const closedGithub = issueForge(async (_o, _r, number) => ({ number, state: "closed" }));
    const github = boardHandler(githubStore, "github", closedGithub);
    const local = await readBoard(github);
    expect(visible(local)).toBe(false);

    const homelab = createBoardFetchHandler({
      store: new MemoryReviewJobStore(),
      peerUrl: "https://peer.internal",
      peerToken: "tok",
      fetchFn: (async (url: string, init?: RequestInit) => github(new Request(url, init))) as unknown as typeof fetch,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const hostRead = await homelab(
      new Request("https://board.test/api/board", { headers: { "X-Forwarded-User": "operator" } })
    );
    expect(hostRead.status).toBe(200);
    const hostBody = (await hostRead.json()) as {
      peers?: Record<string, { needs_kick?: Array<Record<string, unknown>>; sitting?: Array<Record<string, unknown>> }>;
    };
    const peer = hostBody.peers?.github ?? {};
    expect(visible({ needs_kick: peer.needs_kick ?? [], sitting: peer.sitting ?? [] })).toBe(false);

    const mcpHandler = boardHandler(githubStore, "github", closedGithub, { mcpToken: "mcp-read-token" });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: mcpHandler });
    const client = new Client({ name: "cap-mcp-test", version: "1.0.0" });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
        requestInit: { headers: { Authorization: "Bearer mcp-read-token" } },
      });
      await client.connect(transport);
      const result = (await client.callTool({ name: "board", arguments: {} })) as {
        content?: Array<{ text?: string }>;
      };
      const body = JSON.parse(result.content?.[0]?.text ?? "{}") as {
        needs_kick?: Array<Record<string, unknown>>;
        sitting?: Array<Record<string, unknown>>;
      };
      expect(visible({ needs_kick: body.needs_kick ?? [], sitting: body.sitting ?? [] })).toBe(false);
      await client.close();
    } finally {
      server.stop(true);
    }
  });

  test("persisted cap sits outside the repair batch still require open issue evidence", async () => {
    for (const state of ["open", "closed"] as const) {
      const store = new MemoryReviewJobStore();
      await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
      await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
      store.listRoundCapLatchedIssues = async () => [];
      let calls = 0;
      const forge = issueForge(async (_o, _r, number) => {
        calls += 1;
        return { number, state };
      });
      const body = await readBoard(boardHandler(store, "github", forge));
      expect({ state, shown: visible(body) }).toEqual({ state, shown: state === "open" });
      expect(calls).toBe(1);
      expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    }
  });

  test("hidden cap sits stay out of the needs-kick overflow count", async () => {
    const store = new MemoryReviewJobStore();
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
    for (let n = 1000; n < 1000 + BOARD_NEEDS_KICK_PAGE_SIZE; n++) {
      await store.sits.remember(OWNER, REPO, n, "not-labeled");
    }
    const groups = await buildBoardGroups(store, "gitea", null, {
      capIssueFor: async (_o, _r, number) => ({ number, state: "closed" }),
    });
    expect(groups.needs_kick.some((item) => item.number === ISSUE)).toBe(false);
    expect(groups.needs_kick).toHaveLength(BOARD_NEEDS_KICK_PAGE_SIZE);
    expect(groups.needs_kick_overflow).toBeUndefined();
  });

  test("empty, mismatched, missing-state, failed, throwing and PR lookups hide reads and refuse clicks", async () => {
    const variants: Array<{
      name: string;
      response: (owner: string, repo: string, number: number) => Promise<unknown>;
    }> = [
      { name: "empty object", response: async () => ({}) },
      { name: "null", response: async () => null },
      { name: "undefined", response: async () => undefined },
      { name: "mismatch", response: async (_o, _r, n) => ({ number: n + 1, state: "open" }) },
      { name: "missing state", response: async (_o, _r, n) => ({ number: n }) },
      { name: "failed result", response: async () => ({ error: "boom" }) },
      {
        name: "threw",
        response: async () => {
          throw new Error("forge exploded");
        },
      },
    ];
    for (const forge of ["github", "gitea"] as const) {
      for (const variant of variants) {
        const store = new MemoryReviewJobStore();
        await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
        await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
        const read = await readBoard(boardHandler(store, forge, issueForge(variant.response as never)));
        expect({ forge, variant: variant.name, shown: visible(read) }).toEqual({
          forge,
          variant: variant.name,
          shown: false,
        });

        const clickStore = new MemoryReviewJobStore();
        await seedConflictTerminal(clickStore);
        const beforeLatch = await clickStore.readIssueSkipLatch(OWNER, REPO, ISSUE);
        const beforeCells = await clickStore.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE });
        const clickHandler = boardHandler(clickStore, forge, issueForge(variant.response as never));
        const res = await clickHandler(
          new Request("https://board.test/api/board/kick", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Forwarded-User": "operator",
              Authorization: "Bearer tok",
            },
            body: JSON.stringify({ owner: OWNER, repo: REPO, number: ISSUE, kick: "stuck" }),
          })
        );
        expect({ forge, variant: variant.name, refused: res.status >= 400 }).toEqual({
          forge,
          variant: variant.name,
          refused: true,
        });
        expect(await clickStore.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual(beforeLatch);
        expect(await clickStore.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE })).toEqual(beforeCells);
        expect(await clickStore.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
        expect(clickStore.rows.some((row) => row.state === "queued")).toBe(false);
      }
    }
  });

  test("PR objects are rejected; Gitea null pull_request is accepted; open issues restore and show", async () => {
    for (const forge of ["github", "gitea"] as const) {
      const store = new MemoryReviewJobStore();
      await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
      const prObject = await readBoard(
        boardHandler(
          store,
          forge,
          issueForge(async (_o, _r, n) => ({ number: n, state: "open", pull_request: {} }))
        )
      );
      expect(visible(prObject)).toBe(false);
      expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();

      const nullPull = await readBoard(
        boardHandler(
          store,
          forge,
          issueForge(async (_o, _r, n) => ({ number: n, state: "open", pull_request: null }))
        )
      );
      const allowed = forge === "gitea";
      expect(visible(nullPull)).toBe(allowed);
      if (allowed) expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
      await store.sits.clear(OWNER, REPO, ISSUE);
    }
    const flagged = new MemoryReviewJobStore();
    await flagged.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    const isPull = await readBoard(
      boardHandler(
        flagged,
        "gitea",
        issueForge(async (_o, _r, n) => ({ number: n, state: "open", pull_request: null, is_pull: true }))
      )
    );
    expect(visible(isPull)).toBe(false);
  });

  test("a local closure veto still hides and refuses even when the live issue is open", async () => {
    const store = new MemoryReviewJobStore();
    await seedConflictTerminal(store);
    await store.sits.markPullClosed?.(OWNER, REPO, ISSUE);
    const handler = boardHandler(
      store,
      "gitea",
      issueForge(async (_o, _r, n) => ({ number: n, state: "open" }))
    );
    const body = await readBoard(handler);
    expect(visible(body)).toBe(false);
    const res = await handler(
      new Request("https://board.test/api/board/kick", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-User": "operator",
          Authorization: "Bearer tok",
        },
        body: JSON.stringify({ owner: OWNER, repo: REPO, number: ISSUE, kick: "stuck" }),
      })
    );
    expect(res.status).toBe(409);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    expect(store.rows.some((row) => row.state === "queued")).toBe(false);
  });

  test("missing or unreadable latch evidence omits an implement-latch card and refuses a kick", async () => {
    const store = new MemoryReviewJobStore();
    await seedConflictTerminal(store);
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, "stuck: cannot resolve conflicts");
    const handler = boardHandler(
      store,
      "gitea",
      issueForge(async (_o, _r, n) => ({ number: n, state: "open" }))
    );
    const otherReason = await readBoard(handler);
    expect(visible(otherReason)).toBe(true);

    const original = store.readIssueSkipLatch.bind(store);
    store.readIssueSkipLatch = async () => {
      throw new Error("latch unreadable");
    };
    try {
      const unreadable = await readBoard(handler);
      expect(visible(unreadable)).toBe(false);
      const refused = await handler(
        new Request("https://board.test/api/board/kick", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Forwarded-User": "operator" },
          body: JSON.stringify({ owner: OWNER, repo: REPO, number: ISSUE, kick: "stuck" }),
        })
      );
      expect(refused.status).toBe(503);
      expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
      expect(store.rows.some((row) => row.state === "queued")).toBe(false);
    } finally {
      store.readIssueSkipLatch = original;
    }

    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    await store.sits.clear(OWNER, REPO, ISSUE);
    const missingStore = new MemoryReviewJobStore();
    await missingStore.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
    const missingHandler = boardHandler(
      missingStore,
      "gitea",
      issueForge(async (_o, _r, n) => ({ number: n, state: "open" }))
    );
    expect(visible(await readBoard(missingHandler))).toBe(false);
  });

  test("an empty sit lookup permits restoration only and never authorizes a kick", async () => {
    const store = new MemoryReviewJobStore();
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    const handler = boardHandler(
      store,
      "gitea",
      issueForge(async (_o, _r, n) => ({ number: n, state: "open" }))
    );
    const body = await readBoard(handler);
    expect(visible(body)).toBe(true);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    await store.sits.clear(OWNER, REPO, ISSUE);
    const before = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const refused = await handler(
      new Request("https://board.test/api/board/kick", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-User": "operator" },
        body: JSON.stringify({ owner: OWNER, repo: REPO, number: ISSUE, kick: "stuck" }),
      })
    );
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual(before);
    expect(store.rows.some((row) => row.state === "queued")).toBe(false);
  });

  test("failed and unacknowledged repair inserts omit the row and recover next read without duplicates", async () => {
    const store = new MemoryReviewJobStore();
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    const original = store.repairRoundCapSit.bind(store);
    const opts = { capIssueFor: openCapIssueFor };

    store.repairRoundCapSit = async () => false;
    const failed = await buildBoardGroups(store, "github", null, opts);
    expect(failed.needs_kick.some((item) => item.number === ISSUE)).toBe(false);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();

    store.repairRoundCapSit = async (input) => {
      await original(input);
      throw new Error("lost ack");
    };
    const unacked = await buildBoardGroups(store, "github", null, opts);
    expect(unacked.needs_kick.some((item) => item.number === ISSUE)).toBe(false);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });

    store.repairRoundCapSit = original;
    const healthy = await buildBoardGroups(store, "github", null, opts);
    expect(healthy.needs_kick.filter((item) => item.number === ISSUE)).toHaveLength(1);
    expect((await store.sits.list()).filter((sit) => sit.number === ISSUE)).toHaveLength(1);
  });

  test("one issue lookup per distinct candidate per build and next build reevaluates", async () => {
    const store = new MemoryReviewJobStore();
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
    await store.setIssueSkipReason(OWNER, REPO, ISSUE + 1, TOO_MANY_FOLLOWUP_ROUNDS);
    const calls: number[] = [];
    const opts = {
      capIssueFor: async (_o: string, _r: string, number: number) => {
        calls.push(number);
        return { number, state: "open" };
      },
    };
    const first = await buildBoardGroups(store, "gitea", null, opts);
    expect(first.needs_kick.some((item) => item.number === ISSUE)).toBe(true);
    expect(first.needs_kick.some((item) => item.number === ISSUE + 1)).toBe(true);
    expect(calls.sort((a, b) => a - b)).toEqual([ISSUE, ISSUE + 1]);
    calls.length = 0;
    await buildBoardGroups(store, "gitea", null, opts);
    expect(calls.sort((a, b) => a - b)).toEqual([ISSUE, ISSUE + 1]);
  });

  test("issue lookup budget anchors at the first check, not session creation", async () => {
    let clock = 1_000;
    const session = createCapIssueSession({
      lookup: async (_o: string, _r: string, number: number) => ({ number, state: "open" }),
      timeoutMs: 100,
      now: () => clock,
    });
    clock += 60_000;
    expect(await session.check(OWNER, REPO, ISSUE)).toMatchObject({ state: "open" });
  });

  test("issue lookups are time-bounded and concurrency-bounded while healthy rows stay visible", async () => {
    const store = new MemoryReviewJobStore();
    for (const number of [ISSUE, ISSUE + 1, ISSUE + 2, ISSUE + 3]) {
      await store.setIssueSkipReason(OWNER, REPO, number, TOO_MANY_FOLLOWUP_ROUNDS);
      await store.sits.remember(OWNER, REPO, number, "implement-latch");
    }
    let active = 0;
    let peak = 0;
    const opts = {
      capIssueTimeoutMs: 80,
      capIssueConcurrency: 2,
      capIssueFor: async (_o: string, _r: string, number: number) => {
        if (number === ISSUE) return await new Promise<never>(() => {});
        active += 1;
        peak = Math.max(peak, active);
        await Bun.sleep(10);
        active -= 1;
        return { number, state: "open" };
      },
    };
    const started = Date.now();
    const groups = await buildBoardGroups(store, "gitea", null, opts);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(peak).toBeLessThanOrEqual(2);
    expect(groups.needs_kick.some((item) => item.number === ISSUE)).toBe(false);
    expect(groups.needs_kick.some((item) => item.number === ISSUE + 1)).toBe(true);
  });

  test("timed-out issue lookups receive an abort signal and cancellation stays a timeout", async () => {
    let seen: AbortSignal | undefined;
    const session = createCapIssueSession({
      lookup: async (_owner, _repo, _number, signal) => {
        seen = signal;
        return await new Promise<never>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      },
      timeoutMs: 30,
    });
    expect(await session.check(OWNER, REPO, ISSUE)).toEqual({ state: "unknown", why: "timeout" });
    expect(seen).toBeInstanceOf(AbortSignal);
    expect(seen?.aborted).toBe(true);

    let confirmSignal: AbortSignal | undefined;
    const confirmation = await requireOpenCapIssue(
      {
        getIssue: async (_owner: string, _repo: string, _number: number, signal?: AbortSignal) => {
          confirmSignal = signal;
          return await new Promise<never>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          });
        },
      },
      "github",
      OWNER,
      REPO,
      ISSUE,
      30
    );
    expect(confirmation).toEqual({ ok: false, unavailable: true, why: "timeout" });
    expect(confirmSignal).toBeInstanceOf(AbortSignal);
    expect(confirmSignal?.aborted).toBe(true);
  });

  test("board clicks pass an abort signal through the forge issue lookup", async () => {
    const store = new MemoryReviewJobStore();
    await seedConflictTerminal(store);
    let seen: AbortSignal | undefined;
    const handler = boardHandler(store, "gitea", {
      getIssue: async (_owner, _repo, number, signal) => {
        seen = signal;
        return { number, state: "open" };
      },
    });
    const res = await handler(
      new Request("https://board.test/api/board/kick", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-User": "operator",
          Authorization: "Bearer tok",
        },
        body: JSON.stringify({ owner: OWNER, repo: REPO, number: ISSUE, kick: "stuck" }),
      })
    );
    expect(res.status).toBe(200);
    expect(seen).toBeInstanceOf(AbortSignal);
    expect(seen?.aborted).toBe(false);
  });

  test("Gitea: eligible open sit at generation zero kicks once; close after display refuses without expectations", async () => {
    const store = new MemoryReviewJobStore();
    await seedConflictTerminal(store);
    await store.skipLatches.put(
      { owner: OWNER, repo: REPO, issueNumber: ISSUE },
      {
        followup: { prNumber: PR, round: 3, lastHeadSha: HEAD },
        conflict: { round: 1 },
        ci: { marker: "x" },
        stuck: { marker: "y" },
        reviewStuck: { fingerprints: [{ kind: "action", hash: "keep" }] },
      }
    );
    let state: "open" | "closed" = "open";
    const forge = issueForge(async (_o, _r, n) => ({ number: n, state, pull_request: null }));
    const handler = boardHandler(store, "gitea", forge);
    const item = await readBoard(handler);
    const row = item.needs_kick.find((entry) => entry.number === ISSUE);
    expect(row).toBeDefined();
    expect((row?.kick as { expectedGeneration?: number })?.expectedGeneration).toBe(0);

    state = "closed";
    const beforeLatch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const beforeCells = await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE });
    const closedClick = await handler(
      new Request("https://board.test/api/board/kick", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-User": "operator",
          Authorization: "Bearer tok",
        },
        body: JSON.stringify({ owner: OWNER, repo: REPO, number: ISSUE, kick: "stuck" }),
      })
    );
    expect(closedClick.status).toBe(409);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual(beforeLatch);
    expect(await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE })).toEqual(beforeCells);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    expect(store.rows.some((entry) => entry.state === "queued")).toBe(false);

    state = "open";
    const ok = await handler(
      new Request("https://board.test/api/board/kick", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-User": "operator",
          Authorization: "Bearer tok",
        },
        body: JSON.stringify({ owner: OWNER, repo: REPO, number: ISSUE, kick: "stuck" }),
      })
    );
    expect(ok.status).toBe(200);
    expect(store.rows.filter((entry) => entry.state === "queued")).toHaveLength(1);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 1, skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    const cells = await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE });
    expect(cells.followup).toEqual({});
    expect(cells.conflict).toEqual({});
    expect(cells.ci).toEqual({});
    expect(cells.stuck).toEqual({});
    expect(cells.reviewStuck).toEqual({ fingerprints: [{ kind: "action", hash: "keep" }] });
  });

  test("an uncertain commit resolves by the same idempotency key without a duplicate", async () => {
    const store = new MemoryReviewJobStore();
    await seedConflictTerminal(store);
    const handler = boardHandler(
      store,
      "gitea",
      issueForge(async (_o, _r, n) => ({ number: n, state: "open" }))
    );
    const original = store.stuckKick.bind(store);
    let dropped = false;
    store.stuckKick = async (input) => {
      const outcome = await original(input);
      if (!dropped) {
        dropped = true;
        throw new Error("lost acknowledgement");
      }
      return outcome;
    };
    const request = (idempotencyKey?: string) =>
      handler(
        new Request("https://board.test/api/board/kick", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Forwarded-User": "operator" },
          body: JSON.stringify({
            owner: OWNER,
            repo: REPO,
            number: ISSUE,
            kick: "stuck",
            ...(idempotencyKey ? { idempotencyKey } : {}),
          }),
        })
      );
    try {
      const first = await request("uncertain-1");
      expect(first.status).toBe(503);
      expect(store.rows.filter((entry) => entry.state === "queued")).toHaveLength(1);
      const replay = await request("uncertain-1");
      expect(replay.status).toBe(200);
      const body = (await replay.json()) as Record<string, unknown>;
      expect(body.deduped).toBe(true);
      expect(store.rows.filter((entry) => entry.state === "queued")).toHaveLength(1);
      expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 1, skipReason: null });
      expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    } finally {
      store.stuckKick = original;
    }
  });

  test("memory write failure reports 503 without a partial reset of latch, sit, cells or queue", async () => {
    const store = new MemoryReviewJobStore();
    await seedConflictTerminal(store);
    await store.skipLatches.put(
      { owner: OWNER, repo: REPO, issueNumber: ISSUE },
      { followup: { round: 3, prNumber: PR }, reviewStuck: { fingerprints: [] } }
    );
    const handler = boardHandler(
      store,
      "gitea",
      issueForge(async (_o, _r, n) => ({ number: n, state: "open" }))
    );
    const beforeLatch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const beforeCells = await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE });
    const originalClear = store.sits.clear.bind(store.sits);
    store.sits.clear = async () => {
      throw new Error("sit clear failed");
    };
    try {
      const res = await handler(
        new Request("https://board.test/api/board/kick", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-User": "operator",
            Authorization: "Bearer tok",
          },
          body: JSON.stringify({ owner: OWNER, repo: REPO, number: ISSUE, kick: "stuck" }),
        })
      );
      expect(res.status).toBe(503);
      expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual(beforeLatch);
      expect(await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE })).toEqual(beforeCells);
      expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
      expect(store.rows.some((entry) => entry.state === "queued")).toBe(false);
      expect((await store.listKickLog(500)).some((entry) => entry.result === "ok")).toBe(false);
    } finally {
      store.sits.clear = originalClear;
    }
  });
});
