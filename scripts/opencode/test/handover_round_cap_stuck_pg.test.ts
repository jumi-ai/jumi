import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { buildBoardGroups, createBoardFetchHandler } from "../src/board.ts";
import { repairBoardRoundCapSits } from "../src/board_round_cap.ts";
import { FORGE_CAPABILITIES } from "../src/forge_capabilities.ts";
import { TOO_MANY_FOLLOWUP_ROUNDS } from "../src/handover.ts";
import { resumePendingHandoffs } from "../src/review_handover_pending.ts";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import { createCapIssueSession } from "../src/round_cap_issue.ts";
import type { SqlClient } from "../src/sql_client.ts";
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
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 1421;
const PR = 1171;
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const FAILURE_MARKDOWN = "src/demo.ts:1: 🔴 bug: crash on empty input\n<!-- jumi-check: failure; 1 blocking -->";

const openCapIssueSession = () =>
  createCapIssueSession({
    lookup: async (_owner: string, _repo: string, number: number) => ({ number, state: "open" }),
  });

interface ForgeState {
  comments: string[];
  statuses: Array<{ state?: string; description?: string }>;
}

function asRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

function githubApi(state: ForgeState) {
  const fake = makeReviewApi({
    capabilities: FORGE_CAPABILITIES.github,
    getRepo: async (owner: string, repo: string) =>
      makeRepo({
        owner: makeUser({ login: owner }),
        name: repo,
        full_name: `${owner}/${repo}`,
        clone_url: `https://github.example/${owner}/${repo}.git`,
        default_branch: "main",
      }) as never,
    getRepoFile: async () => ({ found: false }) as never,
    getPR: async () =>
      makePR({
        number: PR,
        body: `Fixes #${ISSUE}`,
        title: "Add feature",
        state: "open",
        merged: false,
        draft: false,
        user: makeUser({ login: "alice" }),
        head: makeBranch({ ref: "feature", sha: HEAD, repo: makeRepo() }),
      }) as never,
    getIssue: async () => makeIssue({ number: ISSUE, state: "open", labels: [{ name: "jumi" }] }) as never,
    getPRFiles: async () => [makeFile({ filename: "src/demo.ts", patch: "@@ -1 +1 @@\n-old\n+new" })] as never,
    listCommitStatuses: async () => [{ id: 1, context: "ci/build", state: "success" }] as never,
    listCheckRuns: async () =>
      [{ id: 2, context: "ci/test", status: "completed", conclusion: "success", state: "success" }] as never,
    listActionJobs: async () => [] as never,
    listIssueComments: async () => [] as never,
    listPullReviews: async () => [] as never,
    listPullReviewComments: async () => [] as never,
    findStickyIssueComment: async () => undefined,
    createPullReview: async () => ({ id: 1 }),
    createIssueComment: async (_owner: string, _repo: string, _index: number, body: string) => {
      state.comments.push(body);
      return makeComment({ body });
    },
    updateIssueComment: async (_owner: string, _repo: string, _id: number, body: string) => {
      state.comments.push(body);
      return makeComment({ body });
    },
    createCommitStatus: async (_o: string, _r: string, _s: string, status: unknown) => {
      state.statuses.push(status as { state?: string; description?: string });
      return status as never;
    },
  });
  Object.assign(fake, {
    getBranch: async () => ({ protected: true, enableStatusCheck: true, requiredContexts: ["ci/build"] }),
  });
  return fake;
}

describePg("GitHub Pi round-cap settlement and kick against real postgres (#1420)", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    await store.migrate();
  });

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(
      `TRUNCATE review_jobs, jumi_job_reclaims, issue_skip_latches, router_sits, review_handover_pending,
        pr_writer_provenance, pr_publication_intents, jumi_run_usage, jumi_review_suggestions,
        jumi_review_findings, role_gates, runner_cooldowns, follow_up_wake_causes, review_kicks RESTART IDENTITY`
    );
  });

  async function seedLatch(round: number): Promise<void> {
    await store.skipLatches.put(
      { owner: OWNER, repo: REPO, issueNumber: ISSUE },
      {
        followup: {
          prNumber: PR,
          round,
          lastHeadSha: HEAD,
          handledCommentIds: [77],
          handledReviewIds: [],
          handledReviewFindings: [],
          updatedAt: new Date().toISOString(),
        },
        reviewStuck: { fingerprints: [{ kind: "action", hash: "keep" }], updatedAt: "2026-01-01T00:00:00Z" },
      }
    );
  }

  async function pendingRow(delivery: string) {
    await store.enqueue(makeJob({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD, delivery }));
    const leased = await store.lease("engine-1", 60_000, new Date(), ["review"]);
    if (!leased) throw new Error("lease failed");
    await store.saveResult(leased.id, "engine-1", {
      kind: "markdown",
      markdown: FAILURE_MARKDOWN,
      runner: "pi:route-a",
      harnessMode: "pi",
    });
    await store.markPublishedWithHandover(leased.id, "engine-1", { state: "succeeded" }, "posted");
    return leased;
  }

  async function pendingCount(): Promise<number> {
    const rows = asRows<{ review_job_id: unknown }>(
      await sql.unsafe(`SELECT review_job_id FROM review_handover_pending`)
    );
    return rows.length;
  }

  async function countKind(kind: string): Promise<number> {
    const rows = asRows<{ id: unknown }>(await sql.unsafe(`SELECT id FROM review_jobs WHERE kind = $1`, [kind]));
    return rows.length;
  }

  function config() {
    return makeConfig({ forge: "github", harnessMode: "legacy", maxFollowupRounds: 3, blockingQuestionAuthors: [] });
  }

  test("pending replay atomically latches, preserves generation and cells, clears only its obligation", async () => {
    const state: ForgeState = { comments: [], statuses: [] };
    const api = githubApi(state);
    await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
    await seedLatch(3);
    const row = await pendingRow("pg-latch-d1");
    expect(await pendingCount()).toBe(1);
    const first = await resumePendingHandoffs(store, api as never, config(), () => {});
    expect(first).toEqual({ completed: 1, failed: 0 });
    expect(await pendingCount()).toBe(0);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
      generation: 1,
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    expect(await store.sits.get(OWNER, REPO, PR)).toBeUndefined();
    expect(await countKind("follow-up")).toBe(0);
    expect(state.comments.some((b) => b.includes(stuckMarker(OWNER, REPO, PR)))).toBe(true);
    const cells = await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE });
    expect((cells.followup as { round?: number }).round).toBe(3);
    expect(cells.reviewStuck).toMatchObject({ fingerprints: [{ kind: "action", hash: "keep" }] });
    expect(await store.listRoundCapLatchedIssues()).toEqual([
      { owner: OWNER, repo: REPO, issueNumber: ISSUE, generation: 1, skipReason: TOO_MANY_FOLLOWUP_ROUNDS },
    ]);
    // Repeated settlement converges.
    const again = await store.settleBlockingRoundCapHandover({
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      prNumber: PR,
      reviewJobId: row.id,
      expectedGeneration: 1,
    });
    expect(again).toBe("settled");
    const second = await resumePendingHandoffs(store, api as never, config(), () => {});
    expect(second).toEqual({ completed: 0, failed: 0 });
  });

  test("pending replay superseded by a newer terminal review latches nothing and retires only its obligation", async () => {
    const state: ForgeState = { comments: [], statuses: [] };
    const api = githubApi(state);
    await seedLatch(3);
    const row = await pendingRow("pg-superseded-d1");
    expect(await pendingCount()).toBe(1);
    // A newer review for the same pull publishes a green verdict (its own
    // handover completes as a plain success skip, so only row A's older
    // obligation remains pending).
    await store.enqueue(
      makeJob({ owner: OWNER, repo: REPO, prNumber: PR, headSha: "a".repeat(40), delivery: "pg-superseded-b1" })
    );
    const newer = await store.lease("engine-1", 60_000, new Date(), ["review"]);
    if (!newer) throw new Error("newer lease failed");
    await store.saveResult(newer.id, "engine-1", {
      kind: "markdown",
      markdown: "looks good\n<!-- jumi-check: success -->",
      runner: "pi:route-a",
      harnessMode: "pi",
    });
    await store.markPublished(newer.id, "engine-1", { state: "succeeded" });
    const drained = await resumePendingHandoffs(store, api as never, config(), () => {});
    expect(drained).toEqual({ completed: 1, failed: 0 });
    expect(await pendingCount()).toBe(0);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(await countKind("follow-up")).toBe(0);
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
  });

  test("competing worker keeps the pending obligation; stale generation retires without latching", async () => {
    const state: ForgeState = { comments: [], statuses: [] };
    const api = githubApi(state);
    await seedLatch(3);
    await pendingRow("pg-busy-d1");
    await store.enqueueIssue(
      makeIssueJob({ delivery: "pg-compete", mode: "follow-up", prNumber: PR, headSha: HEAD, issueNumber: ISSUE })
    );
    const busy = await resumePendingHandoffs(store, api as never, config(), () => {});
    expect(busy).toEqual({ completed: 0, failed: 1 });
    expect(await pendingCount()).toBe(1);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
    const leasedWorker = await store.lease("worker-1", 60_000, new Date(), ["follow-up"]);
    if (!leasedWorker) throw new Error("worker lease failed");
    await store.markCancelled(leasedWorker.id, "worker-1");
    const settled = await resumePendingHandoffs(store, api as never, config(), () => {});
    expect(settled).toEqual({ completed: 1, failed: 0 });
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });

    // A stale-generation settlement retires only its own pending row.
    await sql.unsafe(
      `TRUNCATE review_jobs, issue_skip_latches, router_sits, review_handover_pending, review_kicks RESTART IDENTITY CASCADE`
    );
    await seedLatch(3);
    const row2 = await pendingRow("pg-stale-d1");
    const stale = await store.settleBlockingRoundCapHandover({
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      prNumber: PR,
      reviewJobId: row2.id,
      expectedGeneration: 42,
    });
    expect(stale).toBe("stale");
    expect(await pendingCount()).toBe(0);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
  });

  test("settlement folds sit case: a mixed-case stronger sit wins, a mixed-case implement-latch updates in place", async () => {
    await seedLatch(3);
    const row = await pendingRow("pg-case-strong-d1");
    // Stronger sit stored under a different case than the review row.
    await sql.unsafe(
      `INSERT INTO router_sits (owner, repo, number, reason, decided_at, updated_at) VALUES ($1, $2, $3, 'no-changes', NOW(), NOW())`,
      [OWNER.toUpperCase(), REPO.toUpperCase(), ISSUE]
    );
    const stale = await store.settleBlockingRoundCapHandover({
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      prNumber: PR,
      reviewJobId: row.id,
      expectedGeneration: 0,
      expectedRound: 3,
    });
    expect(stale).toBe("stale");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "no-changes" });
    const sitRows = asRows<{ reason: unknown }>(
      await sql.unsafe(`SELECT reason FROM router_sits WHERE number = $1`, [ISSUE])
    );
    expect(sitRows.map((entry) => String(entry.reason))).toEqual(["no-changes"]);

    // A mixed-case `implement-latch` sit settles by canonicalizing that
    // row to the settlement's casing, not by inserting a second folded
    // duplicate beside it (memory/PG parity: `remember` overwrites the
    // row with the settlement casing, and exact-case latch/kick reads key
    // on it).
    await sql.unsafe(
      `TRUNCATE review_jobs, issue_skip_latches, router_sits, review_handover_pending RESTART IDENTITY CASCADE`
    );
    await seedLatch(3);
    const row2 = await pendingRow("pg-case-latch-d1");
    await sql.unsafe(
      `INSERT INTO router_sits (owner, repo, number, reason, decided_at, updated_at) VALUES ($1, $2, $3, 'implement-latch', NOW(), NOW())`,
      [OWNER.toUpperCase(), REPO.toUpperCase(), ISSUE]
    );
    const settled = await store.settleBlockingRoundCapHandover({
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      prNumber: PR,
      reviewJobId: row2.id,
      expectedGeneration: 0,
      expectedRound: 3,
    });
    expect(settled).toBe("settled");
    const sit = await store.sits.get(OWNER, REPO, ISSUE);
    expect(sit).toMatchObject({ owner: OWNER, repo: REPO, reason: "implement-latch" });
    const latchRows = asRows<{ owner: unknown; repo: unknown; reason: unknown }>(
      await sql.unsafe(`SELECT owner, repo, reason FROM router_sits WHERE number = $1`, [ISSUE])
    );
    expect(latchRows.map((entry) => `${String(entry.owner)}/${String(entry.repo)}:${String(entry.reason)}`)).toEqual([
      `${OWNER}/${REPO}:implement-latch`,
    ]);
    // The board latch read and the stuck kick both key by the sit's casing:
    // with the row canonicalized they find the round-cap latch, where a
    // lingering mixed-case row stranded the reset as `not-kickable`.
    if (!sit) throw new Error("settled sit missing");
    expect(await store.readIssueSkipLatch(sit.owner, sit.repo, ISSUE)).toEqual({
      generation: 0,
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    const kick = await store.stuckKick({
      owner: sit.owner,
      repo: sit.repo,
      issueNumber: ISSUE,
      kick: "stuck",
      actor: "operator",
      idempotencyKey: "pg-case-kick-1",
      delivery: "pg-case-kick-1",
      closerPrNumber: PR,
      headSha: HEAD,
      syntheticPayload: {
        issueNumber: ISSUE,
        title: "Fix the crash",
        body: "body",
        htmlUrl: "",
        issueUpdatedAt: "",
        defaultBranch: "main",
        cloneUrl: "",
        action: "review-failure",
        trigger: { event: "review-failure", sender: "jumi" },
      },
      terminalReviewJobId: row2.id,
      expectedGeneration: 0,
      expectedSkipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(kick.status).toBe("ok");
    if (kick.status === "ok") expect(kick.job.kind).toBe("follow-up");
  });

  test("synthetic kick without a terminal worker resets in one transaction and dedupes by key", async () => {
    const state: ForgeState = { comments: [], statuses: [] };
    const api = githubApi(state);
    await seedLatch(3);
    const row = await pendingRow("pg-kick-d1");
    await resumePendingHandoffs(store, api as never, config(), () => {});
    const latch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const input = {
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      kick: "stuck",
      actor: "operator",
      idempotencyKey: "pg-synth-1",
      delivery: "pg-synth-1",
      closerPrNumber: PR,
      headSha: HEAD,
      syntheticPayload: {
        issueNumber: ISSUE,
        title: "Fix the crash",
        body: "body",
        htmlUrl: "",
        issueUpdatedAt: "",
        defaultBranch: "main",
        cloneUrl: "",
        action: "review-failure",
        trigger: { event: "review-failure", sender: "jumi" },
      },
      terminalReviewJobId: row.id,
      expectedGeneration: latch.generation,
      expectedSkipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    };
    const stale = await store.stuckKick({
      ...input,
      idempotencyKey: "pg-synth-stale",
      expectedGeneration: latch.generation + 5,
    });
    expect(stale.status).toBe("rejected");
    if (stale.status === "rejected") expect(stale.code).toBe("stale-kick");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    const ok = await store.stuckKick(input);
    expect(ok.status).toBe("ok");
    if (ok.status === "ok") {
      expect(ok.job.kind).toBe("follow-up");
      expect(ok.job.prNumber).toBe(PR);
      expect(ok.job.payload?.generation).toBe(latch.generation + 1);
    }
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
      generation: latch.generation + 1,
      skipReason: null,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    const cells = await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE });
    expect(cells.followup).toEqual({});
    expect(cells.reviewStuck).toMatchObject({ fingerprints: [{ kind: "action", hash: "keep" }] });
    const replay = await store.stuckKick({ ...input, kick: "followup", delivery: "pg-synth-2" });
    expect(replay.status).toBe("ok");
    if (ok.status === "ok" && replay.status === "ok") expect(replay.job.id).toBe(ok.job.id);
    expect(await countKind("follow-up")).toBe(1);
  });

  test("a latch change committed while the kick waits on the row lock rejects stale without queueing", async () => {
    const state: ForgeState = { comments: [], statuses: [] };
    const api = githubApi(state);
    await seedLatch(3);
    const row = await pendingRow("pg-kick-race-d1");
    await resumePendingHandoffs(store, api as never, config(), () => {});
    const latch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const rivalSql = openTestSqlClient(pgDatabaseUrl);
    let locked!: () => void;
    const lockedP = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const releaseP = new Promise<void>((resolve) => {
      release = resolve;
    });
    const strongerReason = "stuck: cannot resolve conflicts (3/3 conflict rounds)";
    try {
      const rival = rivalSql.begin(async (tx) => {
        await tx.unsafe(
          `SELECT generation, skip_reason FROM issue_skip_latches WHERE owner = $1 AND repo = $2 AND issue_number = $3 FOR UPDATE`,
          [OWNER, REPO, ISSUE]
        );
        locked();
        await releaseP;
        await tx.unsafe(
          `UPDATE issue_skip_latches SET generation = generation + 1, skip_reason = $4, updated_at = NOW()
           WHERE owner = $1 AND repo = $2 AND issue_number = $3`,
          [OWNER, REPO, ISSUE, strongerReason]
        );
      });
      await lockedP;
      const kick = store.stuckKick({
        owner: OWNER,
        repo: REPO,
        issueNumber: ISSUE,
        kick: "stuck",
        actor: "operator",
        idempotencyKey: "pg-race-1",
        delivery: "pg-race-1",
        closerPrNumber: PR,
        headSha: HEAD,
        syntheticPayload: {
          issueNumber: ISSUE,
          title: "Fix the crash",
          body: "body",
          htmlUrl: "",
          issueUpdatedAt: "",
          defaultBranch: "main",
          cloneUrl: "",
          action: "review-failure",
          trigger: { event: "review-failure", sender: "jumi" },
        },
        terminalReviewJobId: row.id,
        expectedGeneration: latch.generation,
        expectedSkipReason: TOO_MANY_FOLLOWUP_ROUNDS,
      });
      release();
      const outcome = await kick;
      await rival;
      expect(outcome.status).toBe("rejected");
      if (outcome.status === "rejected") expect(outcome.code).toBe("stale-kick");
      expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
        generation: latch.generation + 1,
        skipReason: strongerReason,
      });
      expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
      expect(await countKind("follow-up")).toBe(0);
    } finally {
      await rivalSql.close?.();
    }
  });

  function pgSyntheticPayload() {
    return {
      issueNumber: ISSUE,
      title: "Fix the crash",
      body: "body",
      htmlUrl: "",
      issueUpdatedAt: "",
      defaultBranch: "main",
      cloneUrl: "",
      action: "review-failure" as const,
      trigger: { event: "review-failure", sender: "jumi" },
    };
  }

  async function pgLatchedRow(delivery: string) {
    await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
    await seedLatch(3);
    const row = await pendingRow(delivery);
    const first = await resumePendingHandoffs(
      store,
      githubApi({ comments: [], statuses: [] }) as never,
      config(),
      () => {}
    );
    expect(first).toEqual({ completed: 1, failed: 0 });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    return row;
  }

  function pgBoardHandler(api: ReturnType<typeof githubApi>) {
    return createBoardFetchHandler({
      store,
      forge: "github",
      peerToken: "tok",
      forgeApi: api as never,
      maxFollowupRounds: 3,
      blockingQuestionAuthors: [],
      getGrantNotice: () => undefined,
      logger: () => {},
    });
  }

  function pgBoardKick(body: Record<string, unknown>): Request {
    return new Request("https://board.test/api/board/kick", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok" },
      body: JSON.stringify(body),
    });
  }

  test("a reset or same-reason re-latch during planning rejects 409 without a second job or second reset (#1461)", async () => {
    for (const mode of ["reset", "relatch"] as const) {
      await sql.unsafe(
        `TRUNCATE review_jobs, issue_skip_latches, router_sits, review_handover_pending, review_kicks RESTART IDENTITY CASCADE`
      );
      const row = await pgLatchedRow(`pg-plan-race-${mode}`);
      const before = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
      const state: ForgeState = { comments: [], statuses: [] };
      const api = githubApi(state);
      const getRepoFile = api.getRepoFile;
      if (!getRepoFile) throw new Error("forge getRepoFile missing");
      const original = getRepoFile.bind(api);
      let raced = false;
      api.getRepoFile = async (owner: string, repo: string, path: string, ref: string) => {
        if (!raced) {
          raced = true;
          const b = await store.stuckKick({
            owner: OWNER,
            repo: REPO,
            issueNumber: ISSUE,
            kick: "stuck",
            actor: "operator-b",
            idempotencyKey: `pg-race-b-${mode}`,
            delivery: `pg-race-b-${mode}`,
            closerPrNumber: PR,
            headSha: HEAD,
            syntheticPayload: pgSyntheticPayload(),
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
        }
        return original(owner, repo, path, ref);
      };
      const handler = pgBoardHandler(api);
      const res = await handler(
        pgBoardKick({
          owner: OWNER,
          repo: REPO,
          number: ISSUE,
          kick: "stuck",
          idempotencyKey: `pg-race-a-${mode}`,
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
      const followUps = asRows<{ id: unknown; state: unknown }>(
        await sql.unsafe(`SELECT id, state FROM review_jobs WHERE kind = 'follow-up'`)
      );
      expect(followUps).toHaveLength(1);
      expect(String(followUps[0]?.state)).not.toBe("queued");
      if (mode === "relatch") {
        expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
      } else {
        expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
      }
    }
  });

  test("sit repair restores a missing implement-latch sit and reports the restored record (#1461)", async () => {
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(await store.listRoundCapLatchedIssues()).toEqual([
      { owner: OWNER, repo: REPO, issueNumber: ISSUE, generation: 0, skipReason: TOO_MANY_FOLLOWUP_ROUNDS },
    ]);

    const openCheck = openCapIssueSession();
    const restored = await repairBoardRoundCapSits(store, new Set(), undefined, openCheck);
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({
      owner: OWNER,
      repo: REPO,
      number: ISSUE,
      reason: "implement-latch",
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({
      owner: OWNER,
      repo: REPO,
      number: ISSUE,
      reason: "implement-latch",
    });
    expect(await repairBoardRoundCapSits(store, new Set(), undefined, openCheck)).toEqual([]);
  });

  test("a reset after the planning latch read rejects 409 stale-kick at the locked check (#1461)", async () => {
    await pgLatchedRow("pg-post-plan-reset");
    const before = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const state: ForgeState = { comments: [], statuses: [] };
    const api = githubApi(state);
    const originalIssue = api.getIssue;
    if (!originalIssue) throw new Error("forge getIssue missing");
    let raced = false;
    const racing = {
      ...api,
      getIssue: async (owner: string, repo: string, number: number) => {
        if (!raced) {
          raced = true;
          await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
        }
        return originalIssue(owner, repo, number);
      },
    };
    const handler = pgBoardHandler(racing as ReturnType<typeof githubApi>);
    const res = await handler(
      pgBoardKick({
        owner: OWNER,
        repo: REPO,
        number: ISSUE,
        kick: "stuck",
        idempotencyKey: "pg-post-plan-reset",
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
    expect(await countKind("follow-up")).toBe(0);
  });

  test("sit repair verifies the listed generation and cap reason in its transaction (#1461)", async () => {
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    const original = store.listRoundCapLatchedIssues;
    store.listRoundCapLatchedIssues = async (limit?: number) => {
      const listed = await original.call(store, limit);
      await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
      return listed;
    };
    try {
      expect(await repairBoardRoundCapSits(store, new Set(), undefined, openCapIssueSession())).toEqual([]);
    } finally {
      store.listRoundCapLatchedIssues = original;
    }
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 1, skipReason: null });
  });

  test("sit repair preserves a raced mixed-case no-changes sit and rechecks busy/open state (#1461)", async () => {
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    const original = store.listRoundCapLatchedIssues;
    store.listRoundCapLatchedIssues = async (limit?: number) => {
      const listed = await original.call(store, limit);
      await store.sits.remember(OWNER.toUpperCase(), REPO.toUpperCase(), ISSUE, "no-changes");
      return listed;
    };
    try {
      expect(await repairBoardRoundCapSits(store, new Set(), undefined, openCapIssueSession())).toEqual([]);
    } finally {
      store.listRoundCapLatchedIssues = original;
    }
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "no-changes" });
    const sitRows = asRows<{ owner: unknown; repo: unknown; reason: unknown }>(
      await sql.unsafe(`SELECT owner, repo, reason FROM router_sits WHERE number = $1`, [ISSUE])
    );
    expect(sitRows.map((entry) => `${String(entry.owner)}/${String(entry.repo)}:${String(entry.reason)}`)).toEqual([
      `${OWNER.toUpperCase()}/${REPO.toUpperCase()}:no-changes`,
    ]);

    await sql.unsafe(
      `TRUNCATE review_jobs, issue_skip_latches, router_sits, review_handover_pending, review_kicks RESTART IDENTITY CASCADE`
    );
    await store.enqueueIssue(
      makeIssueJob({ delivery: "pg-repair-busy", mode: "follow-up", prNumber: PR, headSha: HEAD, issueNumber: ISSUE })
    );
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    expect(await repairBoardRoundCapSits(store, new Set(), undefined, openCapIssueSession())).toEqual([]);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();

    await sql.unsafe(
      `TRUNCATE review_jobs, issue_skip_latches, router_sits, review_handover_pending, review_kicks RESTART IDENTITY CASCADE`
    );
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    await store.sits.markPullClosed?.(OWNER, REPO, ISSUE);
    expect(await repairBoardRoundCapSits(store, new Set(), undefined, openCapIssueSession())).toEqual([]);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    await store.sits.clearPullClosed?.(OWNER, REPO, ISSUE);
  });

  test("closed issues create nothing and hide seeded sits; open issues restore once (#1465)", async () => {
    const openIssueFor = async (_o: string, _r: string, number: number) =>
      makeIssue({ number, state: "open", labels: [{ name: "jumi" }] });
    const closedIssueFor = async (_o: string, _r: string, number: number) => makeIssue({ number, state: "closed" });

    const base = githubApi({ comments: [], statuses: [] });
    const closed = { ...base, getIssue: closedIssueFor };
    const closedHandler = createBoardFetchHandler({
      store,
      forge: "github",
      peerToken: "tok",
      forgeApi: closed as never,
      maxFollowupRounds: 3,
      blockingQuestionAuthors: [],
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const read = () =>
      closedHandler(new Request("https://board.test/api/board", { headers: { Authorization: "Bearer tok" } }));
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    for (const marker of [false, true]) {
      if (marker) await store.sits.markPullClosed?.(OWNER, REPO, PR);
      expect((await read()).status).toBe(200);
      expect((await read()).status).toBe(200);
      expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    }
    await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
    const seeded = (await (await read()).json()) as {
      needs_kick: Array<{ number: number }>;
      sitting: Array<{ number: number }>;
    };
    expect([...seeded.needs_kick, ...seeded.sitting].some((item) => item.number === ISSUE)).toBe(false);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    await store.sits.clear(OWNER, REPO, ISSUE);
    await store.sits.clearPullClosed?.(OWNER, REPO, PR);

    const openHandler = createBoardFetchHandler({
      store,
      forge: "github",
      peerToken: "tok",
      forgeApi: { ...base, getIssue: openIssueFor } as never,
      maxFollowupRounds: 3,
      blockingQuestionAuthors: [],
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    for (let i = 0; i < 2; i++) {
      const res = await openHandler(
        new Request("https://board.test/api/board", { headers: { Authorization: "Bearer tok" } })
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { needs_kick: Array<{ number: number }> };
      expect(body.needs_kick.some((item) => item.number === ISSUE)).toBe(true);
    }
    const sitRows = asRows<{ one: unknown }>(
      await sql.unsafe(`SELECT 1 AS one FROM router_sits WHERE number = $1`, [ISSUE])
    );
    expect(sitRows).toHaveLength(1);
  });

  test("unacknowledged repair inserts omit the row and recover once (#1465)", async () => {
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    const original = store.repairRoundCapSit.bind(store);
    const opts = {
      capIssueFor: async (_o: string, _r: string, number: number) => ({ number, state: "open" }),
    };
    store.repairRoundCapSit = async (input) => {
      await original(input);
      throw new Error("lost ack");
    };
    try {
      const first = await buildBoardGroups(store, "gitea", null, opts);
      expect(first.needs_kick.some((item) => item.number === ISSUE)).toBe(false);
      expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    } finally {
      store.repairRoundCapSit = original;
    }
    const second = await buildBoardGroups(store, "gitea", null, opts);
    expect(second.needs_kick.filter((item) => item.number === ISSUE)).toHaveLength(1);
    const sitRows = asRows<{ one: unknown }>(
      await sql.unsafe(`SELECT 1 AS one FROM router_sits WHERE number = $1`, [ISSUE])
    );
    expect(sitRows).toHaveLength(1);
  });

  test("Gitea confirmation rechecks the live open issue without expected fields (#1465)", async () => {
    await store.enqueueIssue(
      makeIssueJob({ delivery: "pg-gitea-term", mode: "follow-up", prNumber: PR, headSha: HEAD, issueNumber: ISSUE })
    );
    const leased = await store.lease("worker-g", 60_000, new Date(), ["follow-up"]);
    if (!leased) throw new Error("gitea terminal lease failed");
    await store.saveResult(leased.id, "worker-g", { kind: "skip", reason: TOO_MANY_FOLLOWUP_ROUNDS });
    await store.markPublished(leased.id, "worker-g", { state: "skipped", reason: TOO_MANY_FOLLOWUP_ROUNDS });
    await store.setIssueSkipReason(OWNER, REPO, ISSUE, TOO_MANY_FOLLOWUP_ROUNDS);
    await store.sits.remember(OWNER, REPO, ISSUE, "implement-latch");
    await store.skipLatches.put(
      { owner: OWNER, repo: REPO, issueNumber: ISSUE },
      {
        followup: { prNumber: PR, round: 3, lastHeadSha: HEAD },
        reviewStuck: { fingerprints: [{ kind: "action", hash: "keep" }] },
      }
    );
    let state: "open" | "closed" = "open";
    const forge = {
      getIssue: async (_o: string, _r: string, n: number) => makeIssue({ number: n, state, pull_request: null }),
    };
    const handler = createBoardFetchHandler({
      store,
      forge: "gitea",
      peerToken: "tok",
      forgeApi: forge as never,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const kick = (body: Record<string, unknown>) =>
      handler(
        new Request("https://board.test/api/board/kick", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Forwarded-User": "operator" },
          body: JSON.stringify(body),
        })
      );
    const item = { owner: OWNER, repo: REPO, number: ISSUE, kick: "stuck" };
    state = "closed";
    const beforeLatch = await store.readIssueSkipLatch(OWNER, REPO, ISSUE);
    const beforeCells = await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE });
    const refused = await kick(item);
    expect(refused.status).toBe(409);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual(beforeLatch);
    expect(await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE })).toEqual(beforeCells);
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    expect(await countKind("follow-up")).toBe(1);
    state = "open";
    const ok = await kick(item);
    expect(ok.status).toBe(200);
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
      generation: beforeLatch.generation + 1,
      skipReason: null,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
    expect(await countKind("follow-up")).toBe(2);
    const cells = await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE });
    expect(cells.followup).toEqual({});
    expect(cells.reviewStuck).toEqual({ fingerprints: [{ kind: "action", hash: "keep" }] });
  });
});
