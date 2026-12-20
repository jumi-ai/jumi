import { describe, expect, test } from "bun:test";
import {
  boardAttentionKindOf,
  buildBoardGroups,
  createBoardFetchHandler,
  FOLLOWUP_REQUEUE_KICK_EFFECT,
  renderBoardPage,
} from "../src/board.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { makeIssueJob, makeJob } from "./fixtures.ts";

const EDGE_HEADERS = { "X-Forwarded-User": "operator" };
const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const NEW_HEAD_SHA = "fedcba9876543210fedcba9876543210fedcba98";
const MAX_ATTEMPTS_REASON = "Jumi failed: max attempts exceeded";

function kickRequest(body: Record<string, unknown>, headers: Record<string, string> = {}): Request {
  return new Request("https://board.test/api/board/kick", {
    method: "POST",
    headers: new Headers({ "Content-Type": "application/json", ...EDGE_HEADERS, ...headers }),
    body: JSON.stringify(body),
  });
}

async function seedFailedFollowUp(
  store: MemoryReviewJobStore,
  opts: { prNumber?: number; issueNumber?: number; headSha?: string; reason?: string } = {}
): Promise<number> {
  const prNumber = opts.prNumber ?? 7;
  const issueNumber = opts.issueNumber ?? 12;
  const headSha = opts.headSha ?? HEAD_SHA;
  const reason = opts.reason ?? MAX_ATTEMPTS_REASON;
  await store.enqueueIssue(
    makeIssueJob({
      delivery: `d-fu-${prNumber}-${headSha.slice(0, 6)}`,
      issueNumber,
      mode: "follow-up",
      prNumber,
      headSha,
    })
  );
  const leased = await store.lease("worker", 60_000, new Date(), ["follow-up"]);
  if (!leased) throw new Error("expected a follow-up lease");
  await store.saveResult(leased.id, "worker", { kind: "error", error: reason });
  await store.markPublished(leased.id, "worker", { state: "failed", reason });
  return leased.id;
}

async function seedSucceededFollowUp(
  store: MemoryReviewJobStore,
  opts: { prNumber?: number; issueNumber?: number; headSha?: string } = {}
): Promise<number> {
  const prNumber = opts.prNumber ?? 7;
  const issueNumber = opts.issueNumber ?? 12;
  const headSha = opts.headSha ?? HEAD_SHA;
  await store.enqueueIssue(
    makeIssueJob({
      delivery: `d-fu-ok-${prNumber}-${headSha.slice(0, 6)}`,
      issueNumber,
      mode: "follow-up",
      prNumber,
      headSha,
    })
  );
  const leased = await store.lease("worker", 60_000, new Date(), ["follow-up"]);
  if (!leased) throw new Error("expected a follow-up lease");
  await store.saveResult(leased.id, "worker", { kind: "markdown", markdown: "done" });
  await store.markPublished(leased.id, "worker", { state: "succeeded" });
  return leased.id;
}

async function seedUpToDateConflict(
  store: MemoryReviewJobStore,
  opts: { prNumber?: number; issueNumber?: number; headSha?: string } = {}
): Promise<number> {
  const prNumber = opts.prNumber ?? 7;
  const issueNumber = opts.issueNumber ?? 12;
  const headSha = opts.headSha ?? HEAD_SHA;
  await store.enqueueIssue(
    makeIssueJob({
      delivery: `d-cf-${prNumber}-${headSha.slice(0, 6)}`,
      issueNumber,
      mode: "conflict",
      prNumber,
      headSha,
    })
  );
  const leased = await store.lease("worker", 60_000, new Date(), ["conflict"]);
  if (!leased) throw new Error("expected a conflict lease");
  await store.saveResult(leased.id, "worker", { kind: "markdown", markdown: "up-to-date" });
  await store.markPublished(leased.id, "worker", { state: "succeeded" });
  return leased.id;
}

async function seedFailingVerdictReview(store: MemoryReviewJobStore, headSha = HEAD_SHA): Promise<number> {
  await store.enqueue(makeJob({ delivery: `d-v-${headSha.slice(0, 6)}`, prNumber: 7, headSha }));
  const leased = await store.lease("worker", 60_000);
  if (!leased) throw new Error("expected a review lease");
  await store.saveResult(leased.id, "worker", {
    kind: "markdown",
    markdown: "note\n<!-- jumi-check: failure; bad finding -->\n",
  });
  await store.markPublished(leased.id, "worker", { state: "succeeded" });
  return leased.id;
}

describe("board failed follow-up kick (#1425)", () => {
  test("failed follow-up with only an up-to-date conflict in history shows one needs_kick row; kick queues a follow-up on that head", async () => {
    const store = new MemoryReviewJobStore();
    await seedFailingVerdictReview(store);
    const terminalId = await seedFailedFollowUp(store);
    await seedUpToDateConflict(store);
    await store.sits.remember("kirmanak", "demo", 12, "terminal-result");
    // A review deduped against a terminal row also records the sit on the
    // pull key; the board card covers both keys while it is shown.
    await store.sits.remember("kirmanak", "demo", 7, "terminal-result");

    const groups = await buildBoardGroups(store);
    expect(groups.in_progress).toHaveLength(0);
    const followUps = groups.needs_kick.filter((item) => item.kind === "follow-up");
    expect(followUps).toHaveLength(1);
    expect(groups.needs_kick).toHaveLength(1);
    const row = followUps[0]!;
    expect(row).toMatchObject({
      owner: "kirmanak",
      repo: "demo",
      number: 7,
      kind: "follow-up",
      reason: "follow-up failed",
      commit: HEAD_SHA,
      headSha: HEAD_SHA,
      kick: { effect: FOLLOWUP_REQUEUE_KICK_EFFECT, kick: MAX_ATTEMPTS_REASON },
    });
    expect(boardAttentionKindOf(row)).toBe("followup-failure");
    expect(groups.sitting.filter((item) => item.reason === "terminal-result")).toHaveLength(0);

    const terminal = await store.get(terminalId);
    expect(terminal?.jobKey).toContain("follow-up:");

    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });
    const payload = {
      owner: "kirmanak",
      repo: "demo",
      number: 7,
      commit: HEAD_SHA,
      kick: MAX_ATTEMPTS_REASON,
      idempotencyKey: "fu-kick-1",
    };
    const ok = await handler(kickRequest(payload));
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as Record<string, unknown>;
    expect(body.terminalJobId).toBe(terminalId);
    expect(body.deduped).toBe(false);
    expect(typeof body.jobId).toBe("number");
    expect(body.jobId).not.toBe(terminalId);
    expect(body.key).toBe(terminal?.jobKey);

    const queued = await store.get(body.jobId as number);
    expect(queued?.kind).toBe("follow-up");
    expect(queued?.state).toBe("queued");
    expect(queued?.headSha).toBe(HEAD_SHA);
    expect(queued?.prNumber).toBe(7);
    expect(queued?.issueNumber).toBe(12);
    expect(queued?.jobKey).toBe(terminal?.jobKey);
    expect((await store.get(terminalId))?.state).toBe("failed");

    // Idempotent replay returns the same job without a second queued row.
    const replay = await handler(kickRequest(payload));
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ jobId: body.jobId, deduped: true });
    const inflight = await store.listInflight(200);
    expect(inflight.filter((r) => r.kind === "follow-up" && r.state === "queued")).toHaveLength(1);

    const after = await buildBoardGroups(store);
    expect(after.needs_kick.filter((item) => item.kind === "follow-up")).toHaveLength(0);
    expect(after.in_progress.some((item) => item.kind === "follow-up")).toBe(true);
    // The kick cleared both covered sits: the pull-key sit must not
    // resurface in `sitting` next to the queued follow-up, whose primary
    // number is the issue so only the issue key stays in flight.
    expect((await store.sits.list()).filter((sit) => sit.reason === "terminal-result")).toHaveLength(0);
    expect(after.sitting.filter((item) => item.reason === "terminal-result")).toHaveLength(0);
  });

  test("closed pull shows nothing", async () => {
    const store = new MemoryReviewJobStore();
    await seedFailedFollowUp(store);
    await store.sits.markPullClosed?.("kirmanak", "demo", 7);
    const groups = await buildBoardGroups(store);
    expect(groups.needs_kick.filter((item) => item.kind === "follow-up")).toHaveLength(0);
  });

  test("follow-up already queued or leased shows nothing", async () => {
    const store = new MemoryReviewJobStore();
    await seedFailedFollowUp(store);
    await store.enqueueIssue(
      makeIssueJob({ delivery: "d-fu-again", issueNumber: 12, mode: "follow-up", prNumber: 7, headSha: HEAD_SHA })
    );
    expect((await buildBoardGroups(store)).needs_kick.filter((i) => i.kind === "follow-up")).toHaveLength(0);
    const leased = await store.lease("worker", 60_000, new Date(), ["follow-up"]);
    expect(leased).toBeDefined();
    expect((await buildBoardGroups(store)).needs_kick.filter((i) => i.kind === "follow-up")).toHaveLength(0);

    // The kick endpoint itself also refuses while a follow-up is in flight.
    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });
    const refused = await handler(
      kickRequest({ owner: "kirmanak", repo: "demo", number: 7, commit: HEAD_SHA, kick: MAX_ATTEMPTS_REASON })
    );
    expect(refused.status).toBe(409);
  });

  test("head that has moved since the failed row shows nothing", async () => {
    // A newer terminal review on a new head.
    const byReview = new MemoryReviewJobStore();
    await seedFailedFollowUp(byReview);
    await seedFailingVerdictReview(byReview, NEW_HEAD_SHA);
    expect((await buildBoardGroups(byReview)).needs_kick.filter((i) => i.kind === "follow-up")).toHaveLength(0);

    // A newer up-to-date conflict row on a new head.
    const byConflict = new MemoryReviewJobStore();
    await seedFailedFollowUp(byConflict);
    await seedUpToDateConflict(byConflict, { headSha: NEW_HEAD_SHA });
    expect((await buildBoardGroups(byConflict)).needs_kick.filter((i) => i.kind === "follow-up")).toHaveLength(0);
  });

  test("non-stalled failed reason shows nothing", async () => {
    const store = new MemoryReviewJobStore();
    await seedFailedFollowUp(store, { reason: "boom" });
    expect((await buildBoardGroups(store)).needs_kick.filter((i) => i.kind === "follow-up")).toHaveLength(0);
    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });
    const refused = await handler(
      kickRequest({ owner: "kirmanak", repo: "demo", number: 7, commit: HEAD_SHA, kick: "boom" })
    );
    expect(refused.status).toBe(422);
  });

  test("up-to-date conflict queued in flight does not hide the failed follow-up, and a failing verdict shows next to it", async () => {
    const store = new MemoryReviewJobStore();
    await seedFailedFollowUp(store);
    await store.enqueueIssue(
      makeIssueJob({ delivery: "d-cf-queued", issueNumber: 12, mode: "conflict", prNumber: 7, headSha: HEAD_SHA })
    );
    const groups = await buildBoardGroups(store);
    expect(groups.needs_kick.filter((i) => i.kind === "follow-up")).toHaveLength(1);

    const verdictStore = new MemoryReviewJobStore();
    await seedFailingVerdictReview(verdictStore);
    await verdictStore.enqueueIssue(
      makeIssueJob({ delivery: "d-cf-queued-2", issueNumber: 12, mode: "conflict", prNumber: 7, headSha: HEAD_SHA })
    );
    const verdictGroups = await buildBoardGroups(verdictStore);
    const verdict = verdictGroups.needs_kick.find((i) => i.kind === "review");
    expect(verdict).toBeDefined();
    expect(verdict?.failingVerdict).toBe(true);
  });

  test("kick refuses when the forge head has moved past the failed row", async () => {
    const store = new MemoryReviewJobStore();
    const terminalId = await seedFailedFollowUp(store);
    const handler = createBoardFetchHandler({
      store,
      getGrantNotice: () => undefined,
      logger: () => {},
      forgeApi: {
        getPR: async () => ({ state: "open", merged: false, head: { sha: NEW_HEAD_SHA } }),
        getRepo: async () => ({ default_branch: "main" }),
        closePullRequest: async () => ({}),
        reopenPullRequest: async () => ({}),
      },
    });
    const refused = await handler(
      kickRequest({ owner: "kirmanak", repo: "demo", number: 7, commit: HEAD_SHA, kick: MAX_ATTEMPTS_REASON })
    );
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as Record<string, unknown>;
    expect(body.code).toBe("stale-kick");
    expect(body.terminalJobId).toBe(terminalId);
    expect(await store.listInflight(200)).toHaveLength(0);
  });

  test("succeeded follow-up after the failed row blocks a stale failed-follow-up kick", async () => {
    const store = new MemoryReviewJobStore();
    const failedId = await seedFailedFollowUp(store);
    const succeededId = await seedSucceededFollowUp(store);
    expect(succeededId).toBeGreaterThan(failedId);

    // The board offers nothing for the superseded failure.
    expect((await buildBoardGroups(store)).needs_kick.filter((i) => i.kind === "follow-up")).toHaveLength(0);

    // A stale kick with a fresh idempotency key (a second kick after the
    // first kick's follow-up succeeded, or an operator's still-open tab)
    // queues nothing on the already-addressed head.
    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });
    const refused = await handler(
      kickRequest({
        owner: "kirmanak",
        repo: "demo",
        number: 7,
        commit: HEAD_SHA,
        kick: MAX_ATTEMPTS_REASON,
        idempotencyKey: "fu-stale-after-success",
      })
    );
    expect(refused.status).toBe(404);
    const body = (await refused.json()) as Record<string, unknown>;
    expect(body.code).toBe("not-found");
    expect(await store.listInflight(200)).toHaveLength(0);
  });

  test("same reason on a failed review and a failed follow-up still requeues the review", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ delivery: "d-rev-boom", prNumber: 7, headSha: HEAD_SHA }));
    const leased = await store.lease("worker", 60_000);
    if (!leased) throw new Error("expected a review lease");
    await store.saveResult(leased.id, "worker", { kind: "error", error: "boom" });
    await store.markPublished(leased.id, "worker", { state: "failed", reason: "boom" });
    await seedFailedFollowUp(store, { reason: "boom" });

    const groups = await buildBoardGroups(store);
    expect(groups.needs_kick.filter((i) => i.kind === "follow-up")).toHaveLength(0);
    expect(groups.needs_kick.filter((i) => i.kind === "review")).toHaveLength(1);

    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });
    const ok = await handler(
      kickRequest({ owner: "kirmanak", repo: "demo", number: 7, commit: HEAD_SHA, kick: "boom" })
    );
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as Record<string, unknown>;
    const queued = await store.get(body.jobId as number);
    expect(queued?.kind).toBe("review");
    expect(queued?.state).toBe("queued");
  });

  test("page renders the follow-up failure group and button label", () => {
    const html = renderBoardPage("catalog123");
    expect(html).toContain("Follow-up execution failed");
    expect(html).toContain("Queue follow-up again");
    expect(html).toContain(FOLLOWUP_REQUEUE_KICK_EFFECT);
  });
});
