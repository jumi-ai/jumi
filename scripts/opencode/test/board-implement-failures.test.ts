import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  BLOCKED_IMPLEMENT_KICK_EFFECT,
  boardAttentionKindOf,
  buildBoardGroups,
  createBoardFetchHandler,
} from "../src/board.ts";
import {
  IMPLEMENT_FAILURE_FALLBACK_MESSAGE,
  IMPLEMENT_FAILURE_MAX_AGE_MS,
  IMPLEMENT_FAILURE_MESSAGE_MAX,
  IMPLEMENT_FAILURE_REASON,
} from "../src/board_implement_failures.ts";
import { MemoryReviewJobStore, type ReviewJobRecord, WORKER_MAX_ATTEMPTS_REASON } from "../src/review_jobs.ts";
import type { RouterSitRecord } from "../src/router_sits.ts";
import { makeIssueJob } from "./fixtures.ts";
import { type BoardPageEl, bootBoardPage } from "./harness/board_page.ts";

const EDGE_HEADERS = { "X-Forwarded-User": "operator" };
const T0 = 1_700_000_000_000;
const MCP_TOKEN = "implement-mcp-token";
const SECRET = "planted-secret-token";

function boardRequest(path = "/api/board", headers: Record<string, string> = {}): Request {
  return new Request(`https://board.test${path}`, { method: "GET", headers: new Headers(headers) });
}

function repairRequest(body: unknown): Request {
  return new Request("https://board.test/api/board/repair-recovery", {
    method: "POST",
    headers: new Headers({ "Content-Type": "application/json", ...EDGE_HEADERS }),
    body: JSON.stringify(body),
  });
}

function implementRecord(overrides: Partial<ReviewJobRecord> = {}): ReviewJobRecord {
  const issueNumber = overrides.issueNumber ?? 12;
  return {
    id: 1,
    jobKey: `implement:${overrides.owner ?? "kirmanak"}/${overrides.repo ?? "demo"}#${issueNumber}`,
    kind: "implement",
    owner: "kirmanak",
    repo: "demo",
    prNumber: 0,
    headSha: "",
    issueNumber,
    payload: null,
    delivery: "manual-delivery",
    state: "failed",
    attempt: 1,
    leasedBy: null,
    leasedUntil: null,
    resultMarkdown: null,
    resultReason: WORKER_MAX_ATTEMPTS_REASON,
    error: null,
    pendingStatusAt: null,
    publishedAt: null,
    prUpdatedAt: null,
    cancelRequested: false,
    createdAt: T0,
    updatedAt: T0 + 1_000,
    ...overrides,
  };
}

async function rememberSitAt(
  store: MemoryReviewJobStore,
  owner: string,
  repo: string,
  number: number,
  reason: "repo-mutex" | "no-changes" | "not-labeled",
  decidedAt: number
): Promise<void> {
  await store.sits.remember(owner, repo, number, reason);
  const rows = (store.sits as unknown as { rows: Map<string, RouterSitRecord> }).rows;
  const key = `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;
  const sit = rows.get(key);
  if (!sit) throw new Error("expected a memory sit");
  sit.decidedAt = decidedAt;
  sit.updatedAt = decidedAt;
}

async function seedFailedImplement(
  store: MemoryReviewJobStore,
  issueNumber = 12,
  reason: string = WORKER_MAX_ATTEMPTS_REASON
): Promise<ReviewJobRecord> {
  await store.enqueueIssue(makeIssueJob({ delivery: `d-impl-${issueNumber}`, issueNumber }));
  const leased = await store.lease("worker", 60_000, new Date(), ["implement"]);
  if (!leased) throw new Error("expected an implement lease");
  await store.saveResult(leased.id, "worker", { kind: "error", error: reason });
  await store.markPublished(leased.id, "worker", { state: "failed", reason });
  const settled = await store.get(leased.id);
  if (!settled) throw new Error("expected the settled implement row");
  return settled;
}

function descendants(root: BoardPageEl): BoardPageEl[] {
  return root.children.flatMap((child) => [child, ...descendants(child)]);
}

function groupByKey(root: BoardPageEl, key: string): BoardPageEl | undefined {
  return descendants(root).find((node) => node.dataset.group === key);
}

describe("board recent implement failures (#1558)", () => {
  test("offline real handler and memory store: duplicate enqueue, failed settlement, one card, no kick, hidden mutex, no write", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob({ delivery: "d-impl-dup-1", issueNumber: 12 }));
    await store.enqueueIssue(makeIssueJob({ delivery: "d-impl-dup-2", issueNumber: 12 }));
    expect((await store.listInflight(500)).filter((row) => row.kind === "implement")).toHaveLength(1);
    expect((await store.sits.get("kirmanak", "demo", 12))?.reason).toBe("repo-mutex");

    const leased = await store.lease("worker", 60_000, new Date(), ["implement"]);
    if (!leased) throw new Error("expected an implement lease");
    await store.saveResult(leased.id, "worker", { kind: "error", error: WORKER_MAX_ATTEMPTS_REASON });
    await store.markPublished(leased.id, "worker", { state: "failed", reason: WORKER_MAX_ATTEMPTS_REASON });

    const rowsBefore = JSON.stringify(store.rows);
    const sitsBefore = JSON.stringify(await store.sits.list());
    const groups = await buildBoardGroups(store);
    const failures = groups.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      owner: "kirmanak",
      repo: "demo",
      number: 12,
      kind: "implement",
      reason: "implement failed",
      message: WORKER_MAX_ATTEMPTS_REASON,
    });
    expect(failures[0]?.kick).toBeUndefined();
    expect(boardAttentionKindOf(failures[0]!)).toBe("implement-failure");
    expect(groups.sitting.filter((item) => item.reason === "repo-mutex")).toHaveLength(0);
    expect(groups.needs_kick.filter((item) => item.reason === "repo-mutex")).toHaveLength(0);
    // Showing the failure is read-only: rows and sits are untouched.
    expect(JSON.stringify(store.rows)).toBe(rowsBefore);
    expect(JSON.stringify(await store.sits.list())).toBe(sitsBefore);
    // Repeat read: still exactly one card, no duplicate.
    const again = await buildBoardGroups(store);
    expect(again.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(1);

    const handler = createBoardFetchHandler({
      store,
      getGrantNotice: () => undefined,
      logger: () => {},
      mcpSecrets: [SECRET],
    });
    const response = await handler(boardRequest("/api/board", EDGE_HEADERS));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    const needsKick = body.needs_kick as Array<Record<string, unknown>>;
    expect(body.needsKick).toEqual(needsKick);
    const restFailure = needsKick.find((item) => item.reason === "implement failed");
    expect(restFailure).toMatchObject({ kind: "implement", forge: "gitea", message: WORKER_MAX_ATTEMPTS_REASON });
    expect(restFailure).not.toHaveProperty("kick");
    expect(restFailure).not.toHaveProperty("error");
    expect(restFailure).not.toHaveProperty("payload");
    expect(restFailure).not.toHaveProperty("resultMarkdown");
    expect((body.sitting as Array<Record<string, unknown>>).some((item) => item.reason === "repo-mutex")).toBe(false);
  });

  test("fixed clock: 168-hour lifetime, old mutex and old blocked skip stay hidden, later mutex and reopen clock", async () => {
    const store = new MemoryReviewJobStore();
    store.rows.push(
      implementRecord({
        id: 1,
        issueNumber: 12,
        state: "skipped",
        resultReason: "blocked on #99",
        createdAt: T0 - 5_000,
        updatedAt: T0 - 4_000,
      }),
      implementRecord({ id: 2, issueNumber: 12, state: "failed", createdAt: T0, updatedAt: T0 + 1_000 })
    );
    await rememberSitAt(store, "kirmanak", "demo", 12, "repo-mutex", T0 + 500);

    const beforeExpiry = await buildBoardGroups(store, "gitea", null, {
      nowMs: T0 + 1_000 + IMPLEMENT_FAILURE_MAX_AGE_MS - 1,
    });
    expect(beforeExpiry.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(1);
    expect(beforeExpiry.needs_kick.filter((item) => item.reason === "implement skipped")).toHaveLength(0);
    expect(beforeExpiry.sitting.filter((item) => item.reason === "repo-mutex")).toHaveLength(0);

    const expired = await buildBoardGroups(store, "gitea", null, {
      nowMs: T0 + 1_000 + IMPLEMENT_FAILURE_MAX_AGE_MS,
    });
    expect(expired.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(0);
    // The old blocked skip is not revived, and the old mutex stays hidden.
    expect(expired.needs_kick.filter((item) => item.reason === "implement skipped")).toHaveLength(0);
    expect(expired.sitting.filter((item) => item.reason === "repo-mutex")).toHaveLength(0);

    // A mutex decided after the failed attempt's update survives.
    await rememberSitAt(store, "kirmanak", "demo", 12, "repo-mutex", T0 + 2_000);
    const later = await buildBoardGroups(store, "gitea", null, { nowMs: T0 + 1_000 + IMPLEMENT_FAILURE_MAX_AGE_MS });
    expect(later.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(0);
    expect(later.sitting.filter((item) => item.reason === "repo-mutex")).toHaveLength(1);

    // Reopening restores ordinary eligibility without restarting the clock.
    const reopenStore = new MemoryReviewJobStore();
    reopenStore.rows.push(
      implementRecord({ id: 1, issueNumber: 12, state: "failed", createdAt: T0, updatedAt: T0 + 1_000 })
    );
    await reopenStore.sits.markPullClosed?.("kirmanak", "demo", 12);
    expect(
      (
        await buildBoardGroups(reopenStore, "gitea", null, { nowMs: T0 + 1_000 + IMPLEMENT_FAILURE_MAX_AGE_MS - 1 })
      ).needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)
    ).toHaveLength(0);
    await reopenStore.sits.clearPullClosed?.("kirmanak", "demo", 12);
    expect(
      (
        await buildBoardGroups(reopenStore, "gitea", null, { nowMs: T0 + 1_000 + IMPLEMENT_FAILURE_MAX_AGE_MS - 1 })
      ).needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)
    ).toHaveLength(1);
    expect(
      (
        await buildBoardGroups(reopenStore, "gitea", null, { nowMs: T0 + 1_000 + IMPLEMENT_FAILURE_MAX_AGE_MS })
      ).needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)
    ).toHaveLength(0);
  });

  test("mutex suppression window is inclusive at both ends and leaves unknown sit time alone", async () => {
    const cases: Array<{ decidedAt: number; hidden: boolean }> = [
      { decidedAt: T0 - 1, hidden: false },
      { decidedAt: T0, hidden: true },
      { decidedAt: T0 + 1_000, hidden: true },
      { decidedAt: T0 + 1_001, hidden: false },
      { decidedAt: Number.NaN, hidden: false },
    ];
    for (const entry of cases) {
      const store = new MemoryReviewJobStore();
      store.rows.push(implementRecord({ id: 1, issueNumber: 12, createdAt: T0, updatedAt: T0 + 1_000 }));
      await rememberSitAt(store, "kirmanak", "demo", 12, "repo-mutex", entry.decidedAt);
      const groups = await buildBoardGroups(store, "gitea", null, { nowMs: T0 + 2_000 });
      expect(groups.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(1);
      const mutexShown =
        groups.sitting.some((item) => item.reason === "repo-mutex") ||
        groups.needs_kick.some((item) => item.reason === "repo-mutex");
      expect(mutexShown).toBe(!entry.hidden);
    }
  });

  test("queued replacement beyond the 500-row read limit hides the failure; same-issue follow-up alone leaves it visible", async () => {
    const store = new MemoryReviewJobStore();
    store.rows.push(
      implementRecord({ id: 1, issueNumber: 12, createdAt: T0, updatedAt: T0 + 1_000 }),
      implementRecord({
        id: 600,
        issueNumber: 12,
        state: "queued",
        resultReason: null,
        createdAt: T0 + 10_000,
        updatedAt: T0 + 10_000,
      })
    );
    for (let index = 0; index < 500; index++) {
      store.rows.push(
        implementRecord({
          id: 2 + index,
          kind: "review",
          jobKey: `review:kirmanak/demo#${1000 + index}:sha`,
          prNumber: 1000 + index,
          issueNumber: null,
          state: "queued",
          resultReason: null,
          createdAt: T0 + 1 + index,
          updatedAt: T0 + 1 + index,
        })
      );
    }
    const inflight = await store.listInflight(500);
    expect(inflight).toHaveLength(500);
    expect(inflight.some((row) => row.kind === "implement")).toBe(false);
    const replaced = await buildBoardGroups(store, "gitea", null, { nowMs: T0 + 11_000 });
    expect(replaced.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(0);

    const followUpStore = new MemoryReviewJobStore();
    followUpStore.rows.push(
      implementRecord({ id: 1, issueNumber: 12, createdAt: T0, updatedAt: T0 + 1_000 }),
      implementRecord({
        id: 2,
        kind: "follow-up",
        jobKey: "follow-up:kirmanak/demo#7:sha",
        prNumber: 7,
        issueNumber: 12,
        state: "queued",
        resultReason: null,
        createdAt: T0 + 2_000,
        updatedAt: T0 + 2_000,
      })
    );
    const followUp = await buildBoardGroups(followUpStore, "gitea", null, { nowMs: T0 + 3_000 });
    expect(followUp.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(1);
  });

  test("newer success or cancellation, and a recorded close, hide the failure", async () => {
    for (const state of ["succeeded", "cancelled"] as const) {
      const store = new MemoryReviewJobStore();
      store.rows.push(
        implementRecord({ id: 1, issueNumber: 12, createdAt: T0, updatedAt: T0 + 1_000 }),
        implementRecord({
          id: 2,
          issueNumber: 12,
          state,
          resultReason: null,
          createdAt: T0 + 2_000,
          updatedAt: T0 + 2_000,
        })
      );
      const groups = await buildBoardGroups(store, "gitea", null, { nowMs: T0 + 3_000 });
      expect(groups.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(0);
    }
    const closed = new MemoryReviewJobStore();
    closed.rows.push(implementRecord({ id: 1, issueNumber: 12, createdAt: T0, updatedAt: T0 + 1_000 }));
    await rememberSitAt(closed, "kirmanak", "demo", 12, "repo-mutex", T0 + 500);
    await closed.sits.markPullClosed?.("kirmanak", "demo", 12);
    const hidden = await buildBoardGroups(closed, "gitea", null, { nowMs: T0 + 2_000 });
    expect(hidden.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(0);
    expect(hidden.sitting.filter((item) => item.reason === "repo-mutex")).toHaveLength(0);
  });

  test("blocked skip actions: independent remains, older hidden behind failure or cancellation, latest blocked supersedes failure", async () => {
    const store = new MemoryReviewJobStore();
    // Independent latest blocked skip retains its dependency action.
    store.rows.push(
      implementRecord({
        id: 1,
        issueNumber: 20,
        state: "skipped",
        resultReason: "blocked on #99",
        createdAt: T0,
        updatedAt: T0,
      }),
      // Older blocked skip behind a later failure stays hidden.
      implementRecord({
        id: 2,
        issueNumber: 21,
        state: "skipped",
        resultReason: "blocked on #99",
        createdAt: T0,
        updatedAt: T0,
      }),
      implementRecord({ id: 3, issueNumber: 21, state: "failed", createdAt: T0, updatedAt: T0 + 1_000 }),
      // Older blocked skip behind a later cancellation stays hidden.
      implementRecord({
        id: 4,
        issueNumber: 22,
        state: "skipped",
        resultReason: "blocked on #99",
        createdAt: T0,
        updatedAt: T0,
      }),
      implementRecord({ id: 5, issueNumber: 22, state: "cancelled", createdAt: T0, updatedAt: T0 + 1_000 }),
      // Older failure behind a latest blocked skip: only the dependency action shows.
      implementRecord({ id: 6, issueNumber: 23, state: "failed", createdAt: T0, updatedAt: T0 + 1_000 }),
      implementRecord({
        id: 7,
        issueNumber: 23,
        state: "skipped",
        resultReason: "blocked on #99",
        createdAt: T0 + 2_000,
        updatedAt: T0 + 2_000,
      })
    );
    const groups = await buildBoardGroups(store, "gitea", null, { nowMs: T0 + 5_000 });
    const blocked = groups.needs_kick.filter((item) => item.reason === "implement skipped");
    expect(blocked.map((item) => item.number).sort((a, b) => a - b)).toEqual([20, 23]);
    for (const item of blocked) {
      expect(item.kick).toEqual({ effect: BLOCKED_IMPLEMENT_KICK_EFFECT, kick: "implement" });
    }
    const failures = groups.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON);
    expect(failures.map((item) => item.number)).toEqual([21]);
  });

  test("external tracker, PR-only, other kind/repo, and out-of-scope rows do not replace a local issue; case-insensitive key", async () => {
    const store = new MemoryReviewJobStore();
    store.rows.push(
      implementRecord({ id: 1, owner: "Owner", repo: "Repo", issueNumber: 12, createdAt: T0, updatedAt: T0 + 1_000 }),
      // External tracker row with the same number and a higher id.
      implementRecord({
        id: 2,
        owner: "Owner",
        repo: "Repo",
        issueNumber: 12,
        state: "succeeded",
        payload: {
          issueNumber: 12,
          title: "t",
          body: "b",
          htmlUrl: "u",
          issueUpdatedAt: "x",
          defaultBranch: "main",
          cloneUrl: "c",
          action: "assigned",
          tracker: "linear",
          trackerId: "ABC-1",
        },
      }),
      // PR-only implement row with the same number and a higher id.
      implementRecord({
        id: 3,
        owner: "Owner",
        repo: "Repo",
        issueNumber: null,
        prNumber: 12,
        state: "succeeded",
      }),
      // Another job kind and another repo cannot replace it.
      implementRecord({
        id: 4,
        kind: "review",
        owner: "Owner",
        repo: "Repo",
        issueNumber: null,
        prNumber: 12,
        state: "succeeded",
      }),
      implementRecord({ id: 5, owner: "other", repo: "repo", issueNumber: 12, state: "succeeded" })
    );
    await rememberSitAt(store, "owner", "repo", 12, "repo-mutex", T0 + 500);
    const groups = await buildBoardGroups(store, "gitea", null, { nowMs: T0 + 2_000 });
    const failures = groups.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ owner: "Owner", repo: "Repo", number: 12 });
    expect(groups.sitting.filter((item) => item.reason === "repo-mutex")).toHaveLength(0);

    const outOfScope = await buildBoardGroups(
      store,
      "gitea",
      { allowedOrgs: ["someone-else"], allowedRepos: [] },
      { nowMs: T0 + 2_000 }
    );
    expect(outOfScope.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(0);
    expect(outOfScope.sitting.filter((item) => item.reason === "repo-mutex")).toHaveLength(1);
  });

  test("missing/ambiguous identity, state, ordering or invalid job times establish neither a failure card nor mutex suppression", async () => {
    const cases: Array<Partial<ReviewJobRecord>> = [
      { state: "bogus" as ReviewJobRecord["state"] },
      { issueNumber: 0 },
      { issueNumber: 1.5 },
      { createdAt: 0 },
      { createdAt: T0 + 2_000, updatedAt: T0 + 1_000 },
      { updatedAt: T0 - 1, createdAt: T0 },
      { createdAt: Number.NaN },
      { updatedAt: Number.POSITIVE_INFINITY },
    ];
    for (const overrides of cases) {
      const store = new MemoryReviewJobStore();
      store.rows.push(implementRecord({ id: 1, issueNumber: 12, createdAt: T0, updatedAt: T0 + 1_000, ...overrides }));
      await rememberSitAt(store, "kirmanak", "demo", 12, "repo-mutex", T0 + 500);
      const groups = await buildBoardGroups(store, "gitea", null, { nowMs: T0 + 2_000 });
      expect(groups.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(0);
      expect(groups.sitting.filter((item) => item.reason === "repo-mutex")).toHaveLength(1);
    }
  });

  test("implement failure message redacts configured secrets and Git URL passwords before the 500-character limit; fallback wording", async () => {
    const store = new MemoryReviewJobStore();
    const rawReason = `  Failed at https://user:gitpass@git.example/repo.git with ${SECRET} ${"x".repeat(700)}  `;
    store.rows.push(
      implementRecord({
        id: 1,
        issueNumber: 12,
        resultReason: rawReason,
        error: "RAW_ERROR_SHOULD_NOT_APPEAR",
        resultMarkdown: "RAW_MARKDOWN_SHOULD_NOT_APPEAR",
        createdAt: T0,
        updatedAt: T0 + 1_000,
      })
    );
    const groups = await buildBoardGroups(store, "gitea", null, { secrets: [SECRET], nowMs: T0 + 2_000 });
    const item = groups.needs_kick.find((entry) => entry.reason === IMPLEMENT_FAILURE_REASON);
    expect(item).toBeDefined();
    const message = item?.message ?? "";
    expect(message.length).toBe(IMPLEMENT_FAILURE_MESSAGE_MAX);
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain("gitpass");
    expect(message).toContain("***@");
    expect(message.startsWith("Failed at")).toBe(true);
    const raw = JSON.stringify(item);
    expect(raw).not.toContain("RAW_ERROR_SHOULD_NOT_APPEAR");
    expect(raw).not.toContain("RAW_MARKDOWN_SHOULD_NOT_APPEAR");

    const emptyStore = new MemoryReviewJobStore();
    emptyStore.rows.push(
      implementRecord({ id: 1, issueNumber: 12, resultReason: "   ", createdAt: T0, updatedAt: T0 + 1_000 })
    );
    const fallback = await buildBoardGroups(emptyStore, "gitea", null, { nowMs: T0 + 2_000 });
    expect(fallback.needs_kick.find((entry) => entry.reason === IMPLEMENT_FAILURE_REASON)?.message).toBe(
      IMPLEMENT_FAILURE_FALLBACK_MESSAGE
    );
  });

  test("implement failure cap counts once, newest failure ids first, capped-out failure stays overflow and still hides its mutex", async () => {
    const store = new MemoryReviewJobStore();
    for (let id = 1; id <= 201; id++) {
      store.rows.push(
        implementRecord({
          id,
          issueNumber: id,
          createdAt: T0,
          updatedAt: T0 + 1_000,
          resultReason: `failure ${id}`,
        })
      );
    }
    await rememberSitAt(store, "kirmanak", "demo", 1, "repo-mutex", T0 + 500);
    const groups = await buildBoardGroups(store, "gitea", null, { nowMs: T0 + 2_000 });
    expect(groups.needs_kick).toHaveLength(200);
    expect(groups.needs_kick_overflow).toBe(1);
    const failures = groups.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON);
    expect(failures).toHaveLength(200);
    expect(failures[0]?.number).toBe(201);
    expect(failures[199]?.number).toBe(2);
    expect(failures.some((item) => item.number === 1)).toBe(false);
    expect(groups.sitting.filter((item) => item.reason === "repo-mutex")).toHaveLength(0);
  });

  test("empty implement list or absent optional listing capability shows no failures and hides no mutex sit", async () => {
    const empty = new MemoryReviewJobStore();
    empty.rows.push(implementRecord({ id: 1, issueNumber: 12, createdAt: T0, updatedAt: T0 + 1_000 }));
    await rememberSitAt(empty, "kirmanak", "demo", 12, "repo-mutex", T0 + 500);
    empty.listTerminalImplements = async () => [];
    const emptyGroups = await buildBoardGroups(empty, "gitea", null, { nowMs: T0 + 2_000 });
    expect(emptyGroups.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(0);
    expect(emptyGroups.sitting.filter((item) => item.reason === "repo-mutex")).toHaveLength(1);

    const absent = new MemoryReviewJobStore();
    absent.rows.push(implementRecord({ id: 1, issueNumber: 12, createdAt: T0, updatedAt: T0 + 1_000 }));
    await rememberSitAt(absent, "kirmanak", "demo", 12, "repo-mutex", T0 + 500);
    (absent as unknown as { listTerminalImplements?: unknown }).listTerminalImplements = undefined;
    const absentGroups = await buildBoardGroups(absent, "gitea", null, { nowMs: T0 + 2_000 });
    expect(absentGroups.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(0);
    expect(absentGroups.sitting.filter((item) => item.reason === "repo-mutex")).toHaveLength(1);
  });

  test("list failure returns local 503 and MCP board error, then recovers on the next read; peer outage is isolated", async () => {
    const store = new MemoryReviewJobStore();
    const settled = await seedFailedImplement(store);
    const original = store.listTerminalImplements.bind(store);
    let mode: "ok" | "reject" | "throw" = "reject";
    store.listTerminalImplements = () => {
      if (mode === "throw") throw new Error("ledger down");
      if (mode === "reject") return Promise.reject(new Error("ledger down"));
      return original();
    };
    const logs: string[] = [];
    const handler = createBoardFetchHandler({
      store,
      getGrantNotice: () => undefined,
      logger: (line) => logs.push(line),
      mcpToken: MCP_TOKEN,
    });
    const rejected = await handler(boardRequest("/api/board", EDGE_HEADERS));
    expect(rejected.status).toBe(503);
    expect(await rejected.json()).toEqual({ error: "queue unavailable" });

    mode = "throw";
    const thrown = await handler(boardRequest("/api/board", EDGE_HEADERS));
    expect(thrown.status).toBe(503);

    mode = "ok";
    const recovered = await handler(boardRequest("/api/board", EDGE_HEADERS));
    expect(recovered.status).toBe(200);
    const body = (await recovered.json()) as Record<string, unknown>;
    const failure = (body.needs_kick as Array<Record<string, unknown>>).find(
      (item) => item.reason === "implement failed"
    );
    expect(failure).toMatchObject({ kind: "implement", number: settled.issueNumber });

    // Peer unavailable does not fail the local board.
    const peerHandler = createBoardFetchHandler({
      store,
      getGrantNotice: () => undefined,
      logger: () => {},
      peerUrl: "https://peer.internal/board",
      peerToken: "peer-token",
      fetchFn: (async () => {
        throw new Error("peer down");
      }) as unknown as typeof fetch,
    });
    const peerResponse = await peerHandler(boardRequest("/api/board", EDGE_HEADERS));
    expect(peerResponse.status).toBe(200);
    const peerBody = (await peerResponse.json()) as Record<string, unknown>;
    expect((peerBody.peers as Record<string, Record<string, unknown>>).github).toMatchObject({ available: false });
  });

  test("MCP board output returns implement failed needs_kick with redacted message and no kick", async () => {
    const store = new MemoryReviewJobStore();
    await seedFailedImplement(store, 12, `failed with ${SECRET}`);
    const handler = createBoardFetchHandler({
      store,
      getGrantNotice: () => undefined,
      logger: () => {},
      mcpToken: MCP_TOKEN,
      mcpSecrets: [SECRET],
    });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${MCP_TOKEN}` } },
      });
      const client = new Client({ name: "implement-failure-mcp-test", version: "1.0.0" });
      await client.connect(transport);
      const board = await client.callTool({ name: "board", arguments: {} });
      expect(board.isError).toBeFalsy();
      const text = (board.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(text).not.toContain(SECRET);
      const payload = JSON.parse(text) as { needs_kick: Array<Record<string, unknown>> };
      const failure = payload.needs_kick.find((item) => item.reason === "implement failed");
      expect(failure).toMatchObject({ kind: "implement", number: 12, message: "failed with ***" });
      expect(failure).not.toHaveProperty("kick");
      await client.close();
    } finally {
      server.stop(true);
    }
  });

  test("Clear closed applies issue lookup to a displayed implement failure; thrown lookup keeps it, confirmed close hides it", async () => {
    const store = new MemoryReviewJobStore();
    await seedFailedImplement(store);
    let lookup: () => Promise<unknown> = async () => {
      throw new Error("forge down");
    };
    const forgeApi = {
      getPR: async (_o: string, _r: string, n: number) => ({ number: n, state: "open", merged: false }),
      getIssue: async () => await lookup(),
      getRepo: async () => ({ default_branch: "main" }),
      closePullRequest: async () => ({}),
      reopenPullRequest: async () => ({}),
    };
    const handler = createBoardFetchHandler({
      store,
      forgeApi: forgeApi as never,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const thrown = await handler(repairRequest({ forge: "gitea" }));
    expect(thrown.status).toBe(200);
    expect((await thrown.json()) as Record<string, unknown>).toMatchObject({ suppressed: 0, checked: 1 });
    const stillVisible = await buildBoardGroups(store);
    expect(stillVisible.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(1);

    lookup = async () => ({ number: 12, state: "closed" });
    const closed = await handler(repairRequest({ forge: "gitea" }));
    expect(closed.status).toBe(200);
    expect((await closed.json()) as Record<string, unknown>).toMatchObject({ suppressed: 1, checked: 1 });
    const hidden = await buildBoardGroups(store);
    expect(hidden.needs_kick.filter((item) => item.reason === IMPLEMENT_FAILURE_REASON)).toHaveLength(0);
  });

  test("served page groups implement failures separately on both forges and counts shown vs overflow", async () => {
    const giteaFailure = {
      owner: "o",
      repo: "r",
      number: 12,
      kind: "implement",
      reason: "implement failed",
      message: "boom gitea",
      forge: "gitea",
    };
    const githubFailure = {
      owner: "p",
      repo: "q",
      number: 13,
      kind: "implement",
      reason: "implement failed",
      message: "boom github",
      forge: "github",
    };
    const page = bootBoardPage({
      wide: true,
      catalog: "catalog123",
      boardBody: {
        forge: "gitea",
        forgeUrl: "https://gitea.example",
        catalog: "catalog123",
        in_progress: [],
        sitting: [],
        needs_kick: [giteaFailure],
        needs_kick_overflow: 1,
        peers: {
          github: {
            available: true,
            forge: "github",
            forgeUrl: "https://github.example",
            in_progress: [],
            sitting: [],
            needs_kick: [githubFailure],
            needs_kick_overflow: 1,
          },
        },
      },
    });
    await page.settle();
    expect(page.el("attention-summary").textContent).toBe("1 item needs attention on this forge.");
    const giteaGroup = groupByKey(page.el("needs-groups"), "needs-implement-failure");
    expect(giteaGroup).toBeDefined();
    expect(giteaGroup?.textContent).toContain("Implement execution failed (1)");
    expect(giteaGroup?.textContent).toContain("o/r#12");
    expect(giteaGroup?.textContent).toContain("boom gitea");
    expect(page.el("needs-groups").textContent).toContain("Showing 1 of 2");
    expect(page.buttons(giteaGroup!)).toHaveLength(0);
    expect(giteaGroup?.textContent).not.toContain("Waiting");
    const giteaRow = descendants(giteaGroup!).find((node) => node.tag === "a");
    expect(giteaRow?.href).toBe("https://gitea.example/o/r/issues/12");

    page.chooseForge("github");
    expect(page.el("attention-summary").textContent).toBe("1 item needs attention on this forge.");
    const githubGroup = groupByKey(page.el("needs-groups"), "needs-implement-failure");
    expect(githubGroup).toBeDefined();
    expect(githubGroup?.textContent).toContain("p/q#13");
    expect(githubGroup?.textContent).toContain("boom github");
    expect(page.el("needs-groups").textContent).toContain("Showing 1 of 2");
    expect(githubGroup?.textContent).not.toContain("o/r#12");
    expect(page.buttons(githubGroup!)).toHaveLength(0);
    const githubRow = descendants(githubGroup!).find((node) => node.tag === "a");
    expect(githubRow?.href).toBe("https://github.example/p/q/issues/13");
  });
});
