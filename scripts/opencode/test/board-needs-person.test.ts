import { describe, expect, test } from "bun:test";
import {
  boardAttentionKindOf,
  buildBoardGroups,
  createBoardFetchHandler,
  isDismissalSitReason,
  PEER_FORGE,
  REQUEUE_KICK_EFFECT,
  renderBoardPage,
} from "../src/board.ts";
import { PUSH_DETAIL_LAST_ERROR_MAX } from "../src/board_sit_kicks.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { BOARD_PAGE_CORE_IDS, BOARD_PAGE_DEVICE_IDS, type BoardPageEl, bootBoardPage } from "./harness/board_page.ts";

const EDGE_HEADERS = { "X-Forwarded-User": "operator" };
const EXPECTED = "0123456789abcdef0123456789abcdef01234567";

async function exhaustPush(
  store: MemoryReviewJobStore,
  opts: { owner?: string; repo?: string; prNumber?: number; expectedSha?: string; branch?: string; lastError: string }
): Promise<void> {
  const owner = opts.owner ?? "o";
  const repo = opts.repo ?? "r";
  const prNumber = opts.prNumber ?? 12;
  const expectedSha = opts.expectedSha ?? EXPECTED;
  const branch = opts.branch ?? "jumi/issue-12-fix";
  let now = 1_000;
  await store.pushConfirm.request(owner, repo, prNumber, expectedSha, branch, "cause-1", now);
  for (let i = 0; i < 4; i += 1) {
    now += 10 * 60_000;
    const claimed = await store.pushConfirm.claimDue("tok", 60_000, 1, now);
    const row = claimed[0];
    if (!row) throw new Error("expected a due push-confirm row");
    const settled = await store.pushConfirm.fail(owner, repo, prNumber, "tok", row.generation, opts.lastError, now);
    if (settled !== "exhausted" && i === 3) throw new Error(`expected exhausted, got ${settled}`);
  }
}

function boardRequest(path = "/api/board", headers: Record<string, string> = {}): Request {
  return new Request(`https://board.test${path}`, { method: "GET", headers: new Headers(headers) });
}

function kickRequest(body: Record<string, unknown>): Request {
  return new Request("https://board.test/api/board/kick", {
    method: "POST",
    headers: new Headers({ "Content-Type": "application/json", ...EDGE_HEADERS }),
    body: JSON.stringify(body),
  });
}

describe("board rows needing a person (#1527)", () => {
  test("exhausted strict refresh renders in needs-person with no kick and no waiting copy", async () => {
    const store = new MemoryReviewJobStore();
    await store.strictSlots.tryAdmit({
      owner: "o",
      repo: "r",
      baseBranch: "main",
      prNumber: 100,
      headSha: "head-100",
      baseSha: "base-1",
      admittedAtMs: 1_000,
      updatedAtMs: 1_000,
    });
    const gen = (await store.strictSlots.getSlot("o", "r", "main"))?.generation ?? 1;
    await store.strictSlots.markNeedsKick(
      "o",
      "r",
      "main",
      gen,
      "strict refresh: pull request unreadable (503 Service Unavailable)",
      2_000
    );
    const groups = await buildBoardGroups(store, "gitea");
    const row = groups.needs_kick.find((item) => item.reason === "strict-refresh-needs-kick");
    expect(row).toBeDefined();
    expect(row?.kick).toBeUndefined();
    expect(boardAttentionKindOf(row!)).toBe("needs-person");
    expect(row?.message).toContain("main");
    expect(row?.message).toContain("#100");
    expect(row?.message).toContain("503 Service Unavailable");
    expect(row?.message).toContain("retries are exhausted");
    expect(row?.message).toContain("the fix is outside the board");
    expect(row?.message?.toLowerCase()).not.toContain("wait");

    const html = renderBoardPage("catalog123");
    expect(html).toContain("Needs a person");
    expect(html).toContain("strict-refresh-needs-kick");
    expect(html).toContain("needs-person");
  });

  test("unregistered push matches an exhausted confirmation locally and stays separate from commit fields", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("sitsOwner", "Demo", 12, "push-unregistered");
    await exhaustPush(store, {
      owner: "owner",
      repo: "demo",
      prNumber: 12,
      lastError: `push failed at https://bot:hunter2@forge.test/repo secret-token ${"x".repeat(600)}`,
    });
    const groupsNoMatch = await buildBoardGroups(store);
    const unmatched = groupsNoMatch.needs_kick.find((item) => item.reason === "push-unregistered");
    expect(unmatched).toBeDefined();
    expect(unmatched?.message).toContain("the forge may not have registered the commit");
    expect(unmatched?.expectedCommit).toBeUndefined();
    expect(unmatched?.branch).toBeUndefined();
    expect(unmatched?.lastError).toBeUndefined();
    expect(unmatched?.commit).toBeUndefined();
    expect(unmatched?.headSha).toBeUndefined();

    // Matching is by repository and pull number.
    const matchedStore = new MemoryReviewJobStore();
    await matchedStore.sits.remember("Owner", "Demo", 12, "push-unregistered");
    await exhaustPush(matchedStore, {
      owner: "owner",
      repo: "demo",
      prNumber: 12,
      lastError: `push failed at https://bot:hunter2@forge.test/repo secret-token ${"x".repeat(600)}`,
    });
    const groups = await buildBoardGroups(matchedStore, "gitea", null, { secrets: ["secret-token"] });
    const row = groups.needs_kick.find((item) => item.reason === "push-unregistered");
    expect(row).toBeDefined();
    expect(boardAttentionKindOf(row!)).toBe("needs-person");
    expect(isDismissalSitReason("push-unregistered")).toBe(true);
    expect(row?.commit).toBeUndefined();
    expect(row?.headSha).toBeUndefined();
    expect(row?.expectedCommit).toBe(EXPECTED);
    expect(row?.expectedSha).toBe(EXPECTED);
    expect(row?.branch).toBe("jumi/issue-12-fix");
    expect(row?.lastError).toBeDefined();
    expect(row?.lastError?.length).toBeLessThanOrEqual(PUSH_DETAIL_LAST_ERROR_MAX);
    expect(row?.lastError).not.toContain("hunter2");
    expect(row?.lastError).not.toContain("secret-token");
    expect(row?.lastError).toContain("***");
    expect(row?.kick?.effect).toContain("dismiss the exhausted push confirmation");
    expect(row?.kick?.effect).toContain("does not register the commit");
    expect(row?.kick?.effect).toContain("does not queue work");
  });

  test("peer push-unregistered row keeps expected commit, branch, and bounded redacted error", async () => {
    const peerStore = new MemoryReviewJobStore();
    await peerStore.sits.remember("o", "r", 12, "push-unregistered");
    await exhaustPush(peerStore, {
      owner: "o",
      repo: "r",
      prNumber: 12,
      lastError: `mismatch https://bot:hunter2@forge.test/repo secret-token ${"y".repeat(600)}`,
    });
    const peerHandler = createBoardFetchHandler({
      store: peerStore,
      forge: PEER_FORGE,
      peerToken: "peer-token",
      mcpSecrets: ["secret-token"],
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const fetchFn = (async (input: string, init?: RequestInit) => {
      const target = String(input).endsWith("/api/board")
        ? "https://peer.test/api/board"
        : "https://peer.test/api/board/kick";
      return peerHandler(
        new Request(target, { method: init?.method ?? "GET", headers: init?.headers, body: init?.body })
      );
    }) as unknown as typeof fetch;
    const homelabStore = new MemoryReviewJobStore();
    const homelab = createBoardFetchHandler({
      store: homelabStore,
      forge: "gitea",
      peerUrl: "https://peer.internal/api/board",
      peerToken: "peer-token",
      mcpSecrets: ["secret-token"],
      fetchFn,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const res = await homelab(boardRequest("/api/board", EDGE_HEADERS));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    const peerRow = (body.peers.github.needs_kick as Record<string, any>[]).find(
      (item) => item.reason === "push-unregistered"
    );
    if (!peerRow) throw new Error("expected a peer push-unregistered row");
    expect(peerRow.forge).toBe("github");
    expect(peerRow.expectedCommit).toBe(EXPECTED);
    expect(peerRow.expectedSha).toBe(EXPECTED);
    expect(peerRow.branch).toBe("jumi/issue-12-fix");
    expect(peerRow.lastError).toBeDefined();
    expect(peerRow.lastError.length).toBeLessThanOrEqual(PUSH_DETAIL_LAST_ERROR_MAX);
    expect(peerRow.lastError).not.toContain("hunter2");
    expect(peerRow.lastError).not.toContain("secret-token");
    expect(peerRow.commit).toBeUndefined();
    expect(peerRow.headSha).toBeUndefined();
  });

  test("push removal keeps no commit, dismisses the confirmation, queues no work, and names the effect", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("o", "r", 12, "push-unregistered");
    await exhaustPush(store, { lastError: "forge did not register push" });
    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });
    const res = await handler(
      kickRequest({ owner: "o", repo: "r", number: 12, kick: "sit-clear", effect: "ignored from page" })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(String(body.effect)).toContain("dismiss the exhausted push confirmation");
    expect(String(body.effect)).toContain("does not register the commit");
    expect(String(body.effect)).toContain("does not queue work");
    expect(await store.listInflight()).toHaveLength(0);
    expect(await store.sits.get("o", "r", 12)).toBeUndefined();
    expect(await store.pushConfirm.listExhausted(10)).toHaveLength(0);
  });

  test("conflict left to author emits no kick and direct removal is refused with the sit intact", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("o", "r", 5, "conflict-ignored");
    const groups = await buildBoardGroups(store, "gitea");
    expect(groups.needs_kick.find((item) => item.reason === "conflict-ignored")).toBeUndefined();
    const row = groups.sitting.find((item) => item.reason === "conflict-ignored");
    expect(row).toBeDefined();
    expect(row?.kick).toBeUndefined();
    expect(row?.message).toContain("left to author");
    expect(boardAttentionKindOf(row!)).toBe("waiting");

    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });
    const refused = await handler(kickRequest({ owner: "o", repo: "r", number: 5, kick: "sit-clear" }));
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as Record<string, unknown>;
    expect(body.code).toBe("conflict-ignored");
    expect((await store.sits.get("o", "r", 5))?.reason).toBe("conflict-ignored");
    expect(await store.listInflight()).toHaveLength(0);
  });

  test("older peer payload carrying a conflict kick is suppressed server-side and client-side", async () => {
    const store = new MemoryReviewJobStore();
    const fetchFn = (async () =>
      new Response(
        JSON.stringify({
          forge: "github",
          in_progress: [],
          needs_kick: [
            {
              reason: "conflict-ignored",
              owner: "o",
              repo: "r",
              number: 5,
              kind: "sit",
              message: "conflicted, left to author (ignore label)",
              forge: "github",
              kick: { effect: "Report conflict left to author (no job queued)", kick: "sit-clear" },
            },
          ],
          sitting: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as unknown as typeof fetch;
    const handler = createBoardFetchHandler({
      store,
      forge: "gitea",
      peerUrl: "https://peer.internal/api/board",
      peerToken: "peer-token",
      fetchFn,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const res = await handler(boardRequest("/api/board", EDGE_HEADERS));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    const peerRow = body.peers.github.needs_kick[0] as Record<string, any>;
    expect(peerRow.reason).toBe("conflict-ignored");
    expect(peerRow.kick).toBeUndefined();

    // The page also suppresses a supplied control if the payload reaches it directly.
    const page = bootPage({
      forge: "gitea",
      catalog: "catalog123",
      in_progress: [],
      sitting: [],
      needs_kick: [
        {
          reason: "conflict-ignored",
          owner: "o",
          repo: "r",
          number: 5,
          kind: "sit",
          forge: "gitea",
          message: "conflicted, left to author (ignore label)",
          kick: { effect: "Report conflict left to author (no job queued)", kick: "sit-clear" },
        },
      ],
    });
    await page.settle();
    const row = page.rows().find((li) => li.dataset.key === "gitea/o/r/sit#5");
    expect(row).toBeDefined();
    expect(page.buttons(row!).length).toBe(0);
    expect(page.text(row!)).toContain("Left to author");
    expect(page.text(row!)).not.toContain("Waiting");
    row!.emit("click");
    await page.settle();
    const inspector = page.el("inspector");
    expect(page.buttons(inspector).length).toBe(0);
    expect(page.text(inspector)).toContain("Left to author");
    expect(page.text(inspector)).not.toContain("Report conflict left to author");
  });

  test("rendered fixture: strict refresh and unregistered push are in Needs attention, not Waiting", async () => {
    const page = bootPage({
      forge: "gitea",
      catalog: "catalog123",
      in_progress: [],
      sitting: [],
      needs_kick: [
        {
          reason: "strict-refresh-needs-kick",
          owner: "o",
          repo: "r",
          number: 100,
          kind: "follow-up",
          forge: "gitea",
          message:
            "Strict refresh needs attention on o/r#main (holder #100): 503 (retries are exhausted; the fix is outside the board).",
          commit: "head-100",
          headSha: "head-100",
        },
        {
          reason: "push-unregistered",
          owner: "o",
          repo: "r",
          number: 12,
          kind: "sit",
          forge: "gitea",
          message: "Jumi pushed a commit, but the forge may not have registered the commit.",
          expectedCommit: EXPECTED,
          expectedSha: EXPECTED,
          branch: "jumi/issue-12-fix",
          lastError: "mismatch at https://bot:***@forge.test/repo",
          kick: {
            effect:
              "Remove this board row and attempt to dismiss the exhausted push confirmation; it does not register the commit, does not push, and does not queue work",
            kick: "sit-clear",
          },
        },
      ],
    });
    await page.settle();

    const needsText = page.text(page.el("needs-groups"));
    expect(needsText).toContain("Needs a person");
    expect(needsText).toContain("Strict refresh needs attention on o/r#main");
    expect(needsText).toContain("retries are exhausted");
    expect(needsText).toContain("the fix is outside the board");
    expect(needsText).toContain("Jumi pushed a commit, but the forge may not have registered the commit.");
    expect(needsText).toContain(EXPECTED);
    expect(needsText).toContain("jumi/issue-12-fix");
    expect(needsText).toContain("mismatch at https://bot:***@forge.test/repo");
    const waitingText = page.text(page.el("waiting-groups"));
    expect(waitingText).not.toContain("strict-refresh-needs-kick");
    expect(waitingText).not.toContain("push-unregistered");

    const strictRow = page.rows().find((li) => li.dataset.key === "gitea/o/r/follow-up#100");
    expect(strictRow).toBeDefined();
    expect(page.buttons(strictRow!).length).toBe(0);
    expect(page.text(strictRow!)).toContain("Strict refresh needs attention on o/r#main");
    expect(page.text(strictRow!).toLowerCase()).not.toContain("wait");
    strictRow!.emit("click");
    await page.settle();
    expect(page.buttons(page.el("inspector")).length).toBe(0);
    expect(page.text(page.el("inspector"))).toContain("retries are exhausted");

    const pushRow = page.rows().find((li) => li.dataset.key === "gitea/o/r/sit#12");
    expect(pushRow).toBeDefined();
    const pushButtons = page.buttons(pushRow!);
    expect(pushButtons).toHaveLength(1);
    expect(pushButtons[0]?.className).toContain("secondary");
    expect(page.text(pushRow!)).toContain("may not have registered the commit");
    expect(page.text(pushRow!)).toContain(EXPECTED);
    expect(page.text(pushRow!)).toContain("jumi/issue-12-fix");
    expect(page.text(pushRow!)).toContain("mismatch at https://bot:***@forge.test/repo");

    pushRow!.emit("click");
    await page.settle();
    const inspector = page.el("inspector");
    expect(page.text(inspector)).toContain(EXPECTED);
    expect(page.text(inspector)).toContain("jumi/issue-12-fix");
    expect(page.text(inspector)).toContain("dismiss the exhausted push confirmation");
    const confirmBtn = page.buttons(inspector).find((btn) => btn.textContent === "Remove from board");
    expect(confirmBtn).toBeDefined();
    expect(confirmBtn?.className).toContain("secondary");
    confirmBtn!.emit("click");
    await page.settle();
    const post = page.calls.find((call) => call.url === "/api/board/kick");
    expect(post).toBeDefined();
    const payload = JSON.parse(String(post?.init?.body)) as Record<string, unknown>;
    expect(payload.commit).toBeUndefined();
    expect(payload.headSha).toBeUndefined();
    expect(payload.kick).toBe("sit-clear");
    expect(String(payload.effect)).toContain("dismiss the exhausted push confirmation");
    expect(String(payload.effect)).toContain("does not queue work");
    expect(JSON.stringify(payload)).not.toContain(EXPECTED);
  });

  test("row prose shows on the row and stays in the inspector for rows that do not need a person", async () => {
    const prose = "Review failed: long terminal ledger failure prose that stays in detail.";
    const page = bootPage({
      forge: "gitea",
      catalog: "catalog123",
      in_progress: [],
      sitting: [],
      needs_kick: [
        {
          reason: "review failed",
          owner: "o",
          repo: "r",
          number: 7,
          kind: "review",
          forge: "gitea",
          message: prose,
          commit: EXPECTED,
          kick: { effect: REQUEUE_KICK_EFFECT, kick: "review" },
        },
      ],
    });
    await page.settle();
    const row = page.rows().find((li) => li.dataset.key === "gitea/o/r/review#7");
    expect(row).toBeDefined();
    expect(page.text(row!)).toContain(prose);
    row!.emit("click");
    await page.settle();
    expect(page.text(page.el("inspector"))).toContain(prose);
  });
});

function bootPage(data: Record<string, unknown>) {
  const page = bootBoardPage({
    ids: [...BOARD_PAGE_CORE_IDS, ...BOARD_PAGE_DEVICE_IDS],
    roleValue: "worker",
    fetchImpl: async (url: string) => {
      if (String(url) === "/api/board") {
        return { ok: true, status: 200, json: async () => data };
      }
      if (String(url) === "/api/board/kick") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
    },
  });
  const roots = () => [page.el("needs-groups"), page.el("waiting-groups"), page.el("run-lists")];
  return {
    el: page.el,
    calls: page.calls,
    settle: page.settle,
    rows() {
      return roots()
        .flatMap((root) => page.walk(root))
        .filter((node) => node.tag === "li");
    },
    buttons(root: BoardPageEl) {
      return page.buttons(root);
    },
    text(root: BoardPageEl) {
      return root.textContent;
    },
  };
}
