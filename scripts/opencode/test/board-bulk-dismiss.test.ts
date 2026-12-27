import { describe, expect, test } from "bun:test";
import { buildBoardGroups, createBoardFetchHandler, renderBoardPage } from "../src/board.ts";
import { BOARD_DISMISS_SCRIPT } from "../src/board_bulk_dismiss_page.ts";
import {
  BOARD_DISMISS_MAX_ITEMS,
  BOARD_DISMISS_PATH,
  BOARD_DISMISSAL_REASONS,
  DISMISS_CATALOG_SUFFIX,
  isBoardDismissPath,
  isDismissalSitReason,
} from "../src/bulk_dismiss.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { MemoryRouterSitStore, PgRouterSitStore } from "../src/router_sits.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { makeJob } from "./fixtures.ts";

const EDGE_HEADERS = { "X-Forwarded-User": "operator" };
const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";

function dismissRequest(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  path = BOARD_DISMISS_PATH
): Request {
  return new Request(`https://board.test${path}`, {
    method: "POST",
    headers: new Headers({ "Content-Type": "application/json", ...EDGE_HEADERS, ...headers }),
    body: JSON.stringify(body),
  });
}

async function rememberSit(
  store: MemoryReviewJobStore,
  owner: string,
  repo: string,
  number: number,
  reason: "not-labeled" | "no-closer" | "no-write-access" | "foreign-branch" | "implement-latch" | "push-unregistered"
) {
  await store.sits.remember(owner, repo, number, reason);
  const sit = await store.sits.get(owner, repo, number);
  if (!sit) throw new Error("expected sit");
  return { owner, repo, number, decidedAt: sit.decidedAt };
}

async function seedFailedReview(store: MemoryReviewJobStore, prNumber: number): Promise<void> {
  await store.enqueue(makeJob({ delivery: `d-${prNumber}`, prNumber, headSha: HEAD_SHA }));
  const leased = await store.lease("worker", 60_000);
  if (!leased) throw new Error("expected leased job");
  await store.saveResult(leased.id, "worker", { kind: "error", error: "boom" });
  await store.markPublished(leased.id, "worker", { state: "failed", reason: "boom" });
}

describe("bulk dismissal snapshot (#1526)", () => {
  test("constants and routes are the dismissal-only contract", () => {
    expect(BOARD_DISMISS_MAX_ITEMS).toBe(20);
    expect(DISMISS_CATALOG_SUFFIX).toContain("dismiss-v1:20:");
    expect(BOARD_DISMISSAL_REASONS).toHaveLength(4);
    for (const reason of ["foreign-branch", "no-closer", "no-write-access", "not-labeled"] as const) {
      expect(BOARD_DISMISSAL_REASONS).toContain(reason);
    }
    for (const reason of ["foreign-branch", "no-closer", "no-write-access", "not-labeled"]) {
      expect(isDismissalSitReason(reason)).toBe(true);
    }
    for (const reason of ["implement-latch", "push-unregistered", "conflict-ignored", "review failed", "stuck"]) {
      expect(isDismissalSitReason(reason)).toBe(false);
    }
    expect(isBoardDismissPath(BOARD_DISMISS_PATH)).toBe(true);
    expect(isBoardDismissPath(`${BOARD_DISMISS_PATH}/`)).toBe(true);
    expect(isBoardDismissPath("/api/board/kick/dismiss")).toBe(false);
    expect(isBoardDismissPath("/api/board/dismiss")).toBe(false);
    expect(isBoardDismissPath("/api/board/kick")).toBe(false);
  });

  test("HTTP snapshot removes several unlabeled sits, shows counts, and leaves mixed rows untouched", async () => {
    const store = new MemoryReviewJobStore();
    const a = await rememberSit(store, "kirmanak", "demo", 1, "not-labeled");
    const b = await rememberSit(store, "kirmanak", "demo", 2, "not-labeled");
    const c = await rememberSit(store, "kirmanak", "demo", 3, "not-labeled");
    const stuck = await rememberSit(store, "kirmanak", "demo", 4, "implement-latch");
    const push = await rememberSit(store, "kirmanak", "demo", 5, "push-unregistered");
    await seedFailedReview(store, 6);
    let pushDismissCalls = 0;
    const originalDismiss = store.pushConfirm.dismiss.bind(store.pushConfirm);
    store.pushConfirm.dismiss = async (owner: string, repo: string, prNumber: number) => {
      pushDismissCalls++;
      return originalDismiss(owner, repo, prNumber);
    };
    await store.setIssueSkipReason("kirmanak", "demo", 4, "stuck: too many follow-up rounds");
    const log = (store as unknown as { kickLog?: unknown[] }).kickLog;
    const logBefore = Array.isArray(log) ? log.length : 0;
    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });

    const res = await handler(
      dismissRequest({
        forge: "gitea",
        reason: "not-labeled",
        idempotencyKey: "dismiss-1",
        items: [
          a,
          b,
          c,
          // A stuck row and a failed review sit in the same forged payload.
          stuck,
          { owner: "kirmanak", repo: "demo", number: 6, decidedAt: a.decidedAt },
          push,
        ],
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.removed).toBe(3);
    expect(body.remaining).toBe(3);
    expect(body.reason).toBe("not-labeled");
    expect(body.forge).toBe("gitea");
    expect(body.totals).toMatchObject({ removed: 3, remaining: 3, refused: 1 });
    const refused = body.refused as Array<Record<string, unknown>>;
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ owner: "kirmanak", repo: "demo", number: 4, code: "ineligible" });
    expect(String(refused[0]?.reason)).toContain("refused");
    expect(await store.sits.get("kirmanak", "demo", 1)).toBeUndefined();
    expect(await store.sits.get("kirmanak", "demo", 2)).toBeUndefined();
    expect(await store.sits.get("kirmanak", "demo", 3)).toBeUndefined();
    expect((await store.sits.get("kirmanak", "demo", 4))?.reason).toBe("implement-latch");
    expect((await store.sits.get("kirmanak", "demo", 5))?.reason).toBe("push-unregistered");
    expect(await store.readIssueSkipLatch("kirmanak", "demo", 4)).toMatchObject({
      skipReason: "stuck: too many follow-up rounds",
    });
    expect(pushDismissCalls).toBe(0);
    // No job queued by the dismissal itself; the failed review row stays failed.
    const inflight = await store.listInflight(500);
    expect(inflight.some((row) => row.prNumber === 6 && row.kind === "review" && row.state === "failed")).toBe(false);
    expect(inflight.length).toBe(0);
    expect(await store.listKickLog(100)).toHaveLength(logBefore + 1);
  });

  test("changed reason or decision timestamp between confirm and apply is refused and stays", async () => {
    const store = new MemoryReviewJobStore();
    const one = await rememberSit(store, "kirmanak", "demo", 11, "not-labeled");
    const two = await rememberSit(store, "kirmanak", "demo", 12, "not-labeled");
    const three = await rememberSit(store, "kirmanak", "demo", 13, "not-labeled");
    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });

    // Reason changed after the operator took the snapshot.
    await Bun.sleep(2);
    await store.sits.remember("kirmanak", "demo", 11, "no-closer");
    // Decision timestamp changed after the operator took the snapshot.
    await Bun.sleep(2);
    await store.sits.remember("kirmanak", "demo", 12, "not-labeled");

    const res = await handler(
      dismissRequest({
        forge: "gitea",
        reason: "not-labeled",
        idempotencyKey: "changed-1",
        items: [one, two, three],
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.removed).toBe(0);
    expect(body.remaining).toBe(3);
    const refused = body.refused as Array<Record<string, unknown>>;
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ owner: "kirmanak", repo: "demo", number: 11, code: "changed" });
    expect(String(refused[0]?.reason)).toContain("changed");
    expect((await store.sits.get("kirmanak", "demo", 11))?.reason).toBe("no-closer");
    expect((await store.sits.get("kirmanak", "demo", 12))?.reason).toBe("not-labeled");
    expect((await store.sits.get("kirmanak", "demo", 13))?.reason).toBe("not-labeled");

    // The timestamp-only change is refused too (new snapshot timestamp differs).
    const oldTwo = { ...two };
    await Bun.sleep(2);
    await store.sits.remember("kirmanak", "demo", 12, "not-labeled");
    const res2 = await handler(
      dismissRequest({
        forge: "gitea",
        reason: "not-labeled",
        idempotencyKey: "changed-2",
        items: [oldTwo],
      })
    );
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as Record<string, unknown>;
    expect(body2.removed).toBe(0);
    expect((body2.refused as Array<Record<string, unknown>>)[0]).toMatchObject({
      number: 12,
      code: "changed",
    });
    expect((body2.refused as Array<Record<string, unknown>>)[0]?.reason).toContain("timestamp");
    expect(await store.sits.get("kirmanak", "demo", 12)).toBeDefined();
  });

  test("duplicate and concurrent same-key submissions replay without removing another group", async () => {
    const store = new MemoryReviewJobStore();
    const items = [];
    for (let n = 21; n <= 23; n++) items.push(await rememberSit(store, "kirmanak", "demo", n, "not-labeled"));
    const other = await rememberSit(store, "kirmanak", "demo", 24, "no-closer");
    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });
    const body = { forge: "gitea", reason: "not-labeled", idempotencyKey: "same-key", items };

    const [first, second] = await Promise.all([
      handler(dismissRequest(body)),
      handler(dismissRequest(body, { "Idempotency-Key": "same-key" })),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstBody = (await first.json()) as Record<string, unknown>;
    const secondBody = (await second.json()) as Record<string, unknown>;
    expect(firstBody.removed).toBe(3);
    expect(secondBody.removed).toBe(3);
    expect(secondBody.deduped).toBe(true);
    const replay = await handler(dismissRequest(body));
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as Record<string, unknown>;
    expect(replayBody).toMatchObject({ removed: 3, remaining: 0, deduped: true });
    expect(await store.sits.get("kirmanak", "demo", 24)).toMatchObject({ reason: "no-closer" });
    expect(other.decidedAt).toBeGreaterThan(0);

    // Same key for another snapshot is a client error, never a second delete.
    const mismatch = await handler(
      dismissRequest({
        forge: "gitea",
        reason: "no-closer",
        idempotencyKey: "same-key",
        items: [other],
      })
    );
    expect(mismatch.status).toBe(400);
    expect(await store.sits.get("kirmanak", "demo", 24)).toBeDefined();
  });

  test("mixed or forged batches and over-cap groups remove nothing and fall through nowhere", async () => {
    const store = new MemoryReviewJobStore();
    const unlabeled = await rememberSit(store, "kirmanak", "demo", 31, "not-labeled");
    const closer = await rememberSit(store, "kirmanak", "demo", 32, "no-closer");
    const stuck = await rememberSit(store, "kirmanak", "demo", 33, "implement-latch");
    const push = await rememberSit(store, "kirmanak", "demo", 34, "push-unregistered");
    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });
    await seedFailedReview(store, 35);

    // Non-dismissal top-level reasons are rejected outright.
    for (const reason of ["implement-latch", "push-unregistered", "conflict-ignored", "review failed"]) {
      const res = await handler(
        dismissRequest({ forge: "gitea", reason, idempotencyKey: `bad-${reason}`, items: [unlabeled] })
      );
      expect(res.status).toBe(400);
    }
    // Per-item reason/forge/kick/kind mismatches are refused before deletion.
    const wrongReason = await handler(
      dismissRequest({
        forge: "gitea",
        reason: "not-labeled",
        idempotencyKey: "item-reason",
        items: [{ ...unlabeled, reason: "no-closer" }, closer],
      })
    );
    expect(wrongReason.status).toBe(200);
    const wrongReasonBody = (await wrongReason.json()) as Record<string, unknown>;
    expect(wrongReasonBody.removed).toBe(0);
    expect((wrongReasonBody.refused as Array<Record<string, unknown>>)[0]).toMatchObject({ code: "malformed" });
    expect(await store.sits.get("kirmanak", "demo", 31)).toBeDefined();
    expect(await store.sits.get("kirmanak", "demo", 32)).toBeDefined();

    for (const [key, item] of [
      ["item-forge", { ...unlabeled, forge: "github" }],
      ["item-kick", { ...unlabeled, kick: "stuck" }],
      ["item-kind", { ...unlabeled, kind: "review" }],
      ["item-timestamp", { owner: unlabeled.owner, repo: unlabeled.repo, number: unlabeled.number }],
    ] as const) {
      const rejected = await handler(
        dismissRequest({ forge: "gitea", reason: "not-labeled", idempotencyKey: key, items: [item] })
      );
      expect(rejected.status).toBe(400);
      expect(await store.sits.get("kirmanak", "demo", 31)).toBeDefined();
    }

    // An allowed top-level reason cannot delete stuck/push/other-reason sits.
    const forged = await handler(
      dismissRequest({
        forge: "gitea",
        reason: "not-labeled",
        idempotencyKey: "forged-sits",
        items: [stuck, push, closer],
      })
    );
    expect(forged.status).toBe(200);
    const forgedBody = (await forged.json()) as Record<string, unknown>;
    expect(forgedBody.removed).toBe(0);
    expect(await store.sits.get("kirmanak", "demo", 32)).toBeDefined();
    expect(await store.sits.get("kirmanak", "demo", 33)).toBeDefined();
    expect(await store.sits.get("kirmanak", "demo", 34)).toBeDefined();

    // Over the request bound is rejected and removes nothing.
    const many = [];
    for (let n = 100; n < 100 + BOARD_DISMISS_MAX_ITEMS; n++) {
      many.push(await rememberSit(store, "kirmanak", "demo", n, "not-labeled"));
    }
    const over = await handler(
      dismissRequest({
        forge: "gitea",
        reason: "not-labeled",
        idempotencyKey: "over-cap",
        items: [...many, { owner: "kirmanak", repo: "demo", number: 999, decidedAt: many[0]?.decidedAt }],
      })
    );
    expect(over.status).toBe(400);
    for (let n = 100; n < 100 + BOARD_DISMISS_MAX_ITEMS; n++) {
      expect(await store.sits.get("kirmanak", "demo", n)).toBeDefined();
    }
    // No job was ever queued by any of these malformed calls.
    expect(await store.listInflight(500)).toHaveLength(0);
  });

  test("auth, Origin, content-type, and peer isolation hold", async () => {
    const store = new MemoryReviewJobStore();
    const item = await rememberSit(store, "kirmanak", "demo", 41, "not-labeled");
    const handler = createBoardFetchHandler({
      store,
      forge: "gitea",
      peerUrl: "https://peer.internal/",
      peerToken: "peer-secret",
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const body = { forge: "gitea", reason: "not-labeled", idempotencyKey: "auth-1", items: [item] };
    const noIdentity = new Request("https://board.test/api/board/kick/bulk-dismiss", {
      method: "POST",
      headers: new Headers({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });
    expect((await handler(noIdentity)).status).toBe(401);
    const badType = new Request("https://board.test/api/board/kick/bulk-dismiss", {
      method: "POST",
      headers: new Headers({ "Content-Type": "text/plain", "X-Forwarded-User": "operator" }),
      body: "hi",
    });
    expect((await handler(badType)).status).toBe(400);
    const foreignOrigin = await handler(dismissRequest(body, { Origin: "https://evil.test" }));
    expect(foreignOrigin.status).toBe(403);
    const get = await handler(
      new Request("https://board.test/api/board/kick/bulk-dismiss", {
        method: "GET",
        headers: new Headers(EDGE_HEADERS),
      })
    );
    expect(get.status).toBe(405);

    // Peer listener trusts only the bearer; edge identity alone never authorizes.
    const peer = createBoardFetchHandler({
      store: new MemoryReviewJobStore(),
      forge: "github",
      peerToken: "peer-secret",
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const peerEdgeOnly = new Request("https://board.test/api/board/kick/bulk-dismiss", {
      method: "POST",
      headers: new Headers({ "Content-Type": "application/json", ...EDGE_HEADERS }),
      body: JSON.stringify({ ...body, forge: "github" }),
    });
    expect((await peer(peerEdgeOnly)).status).toBe(401);

    // A github-forge request on homelab never falls back to the local store.
    let hops = 0;
    const unavailablePeer = createBoardFetchHandler({
      store,
      forge: "gitea",
      peerUrl: "https://peer.internal/",
      peerToken: "peer-secret",
      fetchFn: (async () => {
        hops++;
        throw new Error("peer down");
      }) as unknown as typeof fetch,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const down = await unavailablePeer(
      dismissRequest({
        forge: "github",
        reason: "not-labeled",
        idempotencyKey: "peer-down",
        items: [item],
      })
    );
    expect(down.status).toBe(503);
    expect(hops).toBe(1);
    expect(await store.sits.get("kirmanak", "demo", 41)).toBeDefined();

    const noPeer = createBoardFetchHandler({
      store,
      forge: "gitea",
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const stopped = await noPeer(
      dismissRequest({ forge: "github", reason: "not-labeled", idempotencyKey: "peer-none", items: [item] })
    );
    expect(stopped.status).toBe(503);
    expect(await store.sits.get("kirmanak", "demo", 41)).toBeDefined();
  });

  test("peer hop forwards bearer-only and the peer owns the conditional delete", async () => {
    const peerStore = new MemoryReviewJobStore();
    const item = await rememberSit(peerStore, "kirmanak", "demo", 51, "not-labeled");
    const peerHandler = createBoardFetchHandler({
      store: peerStore,
      forge: "github",
      peerToken: "peer-secret",
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const localStore = new MemoryReviewJobStore();
    const localCopy = await rememberSit(localStore, "kirmanak", "demo", 51, "not-labeled");
    const seen: Array<{ url: string; auth: string | null; edge: string | null; body: unknown }> = [];
    const delegating = (async (input: string, init?: RequestInit) => {
      const headers = new Headers((init?.headers as Record<string, string> | undefined) ?? {});
      seen.push({
        url: String(input),
        auth: headers.get("authorization"),
        edge: headers.get("x-forwarded-user"),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return peerHandler(
        new Request("https://peer.test/api/board/kick/bulk-dismiss", {
          method: "POST",
          headers,
          body: init?.body as string,
        })
      );
    }) as unknown as typeof fetch;
    const logs: string[] = [];
    const homelab = createBoardFetchHandler({
      store: localStore,
      forge: "gitea",
      peerUrl: "https://peer.internal/api/board",
      peerToken: "peer-secret",
      fetchFn: delegating,
      getGrantNotice: () => undefined,
      logger: (m: string) => logs.push(m),
    });
    const res = await homelab(
      dismissRequest({
        forge: "github",
        reason: "not-labeled",
        idempotencyKey: "peer-ok",
        items: [item],
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, forge: "github", removed: 1, remaining: 0 });
    expect(await peerStore.sits.get("kirmanak", "demo", 51)).toBeUndefined();
    // The local store is never touched for a peer request.
    expect(await localStore.sits.get("kirmanak", "demo", 51)).toBeDefined();
    expect(localCopy.decidedAt).toBeGreaterThan(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://peer.internal/api/board/kick/bulk-dismiss");
    expect(seen[0]?.auth).toBe("Bearer peer-secret");
    expect(seen[0]?.edge).toBeNull();
    expect(seen[0]?.body).toEqual({
      forge: "github",
      reason: "not-labeled",
      idempotencyKey: "peer-ok",
      items: [{ owner: "kirmanak", repo: "demo", number: 51, decidedAt: item.decidedAt }],
    });
    expect(logs.some((line) => line.includes("dismiss forward") && line.includes("actor=operator"))).toBe(true);
    for (const line of logs) expect(line).not.toContain("peer-secret");
  });

  test("peer hop forwards a mixed batch verbatim and refuses at the same position as local", async () => {
    const peerStore = new MemoryReviewJobStore();
    const first = await rememberSit(peerStore, "kirmanak", "demo", 71, "not-labeled");
    const second = await rememberSit(peerStore, "kirmanak", "demo", 72, "not-labeled");
    const third = await rememberSit(peerStore, "kirmanak", "demo", 73, "not-labeled");
    const peerHandler = createBoardFetchHandler({
      store: peerStore,
      forge: "github",
      peerToken: "peer-secret",
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const localStore = new MemoryReviewJobStore();
    await rememberSit(localStore, "kirmanak", "demo", 71, "not-labeled");
    const forwarded: Array<Record<string, unknown>> = [];
    const delegating = (async (_input: string, init?: RequestInit) => {
      forwarded.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      const headers = new Headers((init?.headers as Record<string, string> | undefined) ?? {});
      return peerHandler(
        new Request("https://peer.test/api/board/kick/bulk-dismiss", {
          method: "POST",
          headers,
          body: init?.body as string,
        })
      );
    }) as unknown as typeof fetch;
    const homelab = createBoardFetchHandler({
      store: localStore,
      forge: "gitea",
      peerUrl: "https://peer.internal/api/board",
      peerToken: "peer-secret",
      fetchFn: delegating,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const mixedItems = [first, { ...third, reason: "no-closer" }, second];
    const res = await homelab(
      dismissRequest({
        forge: "github",
        reason: "not-labeled",
        idempotencyKey: "peer-mixed",
        items: mixedItems,
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.removed).toBe(1);
    expect(body.remaining).toBe(2);
    const refused = body.refused as Array<Record<string, unknown>>;
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ owner: "kirmanak", repo: "demo", number: 73, code: "malformed" });
    expect(await peerStore.sits.get("kirmanak", "demo", 71)).toBeUndefined();
    expect(await peerStore.sits.get("kirmanak", "demo", 72)).toBeDefined();
    expect(await peerStore.sits.get("kirmanak", "demo", 73)).toBeDefined();
    expect(await localStore.sits.get("kirmanak", "demo", 71)).toBeDefined();
    // The malformed row keeps the field that made it malformed through the hop.
    expect(forwarded).toHaveLength(1);
    const items = forwarded[0]?.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(3);
    expect(items[1]).toMatchObject({ number: 73, reason: "no-closer" });
  });

  test("page batch failure marks only the unapplied batch onward as outcome unknown", async () => {
    class El {
      children: El[] = [];
      parentNode: El | null = null;
      className = "";
      type = "";
      disabled = false;
      dataset: Record<string, string> = {};
      private text = "";
      private listeners: Record<string, Array<() => void>> = {};
      constructor(readonly tag: string) {}
      get textContent(): string {
        return this.children.length === 0 ? this.text : this.children.map((child) => child.textContent).join("");
      }
      set textContent(value: string) {
        this.children = [];
        this.text = value == null ? "" : String(value);
      }
      appendChild(child: El): El {
        child.parentNode = this;
        this.children.push(child);
        return child;
      }
      removeChild(child: El): El {
        this.children = this.children.filter((entry) => entry !== child);
        child.parentNode = null;
        return child;
      }
      addEventListener(type: string, fn: () => void): void {
        const list = this.listeners[type] ?? [];
        list.push(fn);
        this.listeners[type] = list;
      }
      emit(type: string): void {
        for (const fn of [...(this.listeners[type] ?? [])]) fn();
      }
      querySelector(selector: string): El | null {
        const match = /^\[data-([a-z-]+)="([^"]+)"\]$/.exec(selector);
        if (!match) return null;
        const attr = match[1] ?? "";
        const want = match[2] ?? "";
        for (const child of this.children) {
          if (child.dataset[attr] === want) return child;
          const found = child.querySelector(selector);
          if (found) return found;
        }
        return null;
      }
    }
    function matches(root: El, predicate: (el: El) => boolean): El[] {
      const out: El[] = [];
      const walk = (el: El) => {
        if (predicate(el)) out.push(el);
        for (const child of el.children) walk(child);
      };
      walk(root);
      return out;
    }
    async function runBatchFailure(mode: "throw" | "status") {
      const box = new El("div");
      const det = new El("div");
      det.dataset.group = "waiting-not-labeled";
      box.appendChild(det);
      const rows = Array.from({ length: 22 }, (_, i) => ({
        kind: "sit",
        reason: "not-labeled",
        forge: "gitea",
        owner: "acme",
        repo: "demo",
        number: i + 1,
        decidedAt: 1000 + i,
      }));
      const state = { forge: "gitea", stale: false, catalogOk: true, data: { forge: "gitea" } };
      const payloads: Array<{ items: Array<{ number: number }> }> = [];
      const documentStub = {
        readyState: "complete",
        getElementById: (id: string) => (id === "waiting-groups" ? box : null),
        createElement: (tag: string) => new El(tag),
        createTextNode: (text: string) => {
          const node = new El("#text");
          node.textContent = text;
          return node;
        },
        addEventListener: () => {},
      };
      const fetchStub = async (_url: string, init?: RequestInit) => {
        payloads.push(JSON.parse(String(init?.body ?? "{}")) as { items: Array<{ number: number }> });
        if (payloads.length === 1) {
          return { ok: true, status: 200, json: async () => ({ removed: 20, remaining: 0, refused: [], unknown: [] }) };
        }
        if (mode === "throw") throw new Error("network");
        return { ok: false, status: 503, json: async () => ({ error: "peer unavailable" }) };
      };
      const sandbox: Record<string, unknown> & { render: () => void } = {
        state,
        groupsOf: () => ({ needsKick: rows, sitting: [] }),
        load: async () => {},
        render: () => {
          box.children = [];
          box.appendChild(det);
        },
        document: documentStub,
        window: {},
        fetch: fetchStub,
        setTimeout: () => 0,
        clearTimeout: () => {},
        AbortController,
      };
      new Function("sandbox", `with (sandbox) {\n${BOARD_DISMISS_SCRIPT}\n}`)(sandbox);
      sandbox.render();
      const action = matches(det, (el) => el.tag === "button" && el.textContent.startsWith("Clear all 22"))[0];
      expect(action).toBeDefined();
      action?.emit("click");
      const confirm = matches(det, (el) => el.tag === "button" && el.textContent === "Confirm remove 22")[0];
      expect(confirm).toBeDefined();
      confirm?.emit("click");
      let result: El | null = null;
      for (let attempt = 0; attempt < 100; attempt++) {
        result = box.querySelector('[data-dismiss="result"]');
        if (result && payloads.length >= 2) break;
        await Bun.sleep(5);
      }
      expect(result).not.toBeNull();
      expect(payloads).toHaveLength(2);
      expect(payloads[0]?.items.map((item) => item.number)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      expect(payloads[1]?.items.map((item) => item.number)).toEqual([21, 22]);
      const text = result?.textContent ?? "";
      expect(text).toContain("removed 20");
      expect(text).toContain("remaining 2");
      const markedUnknown = [...text.matchAll(/acme\/demo#(\d+)/g)].map((match) => Number(match[1]));
      expect(markedUnknown).toEqual([21, 22]);
    }
    await runBatchFailure("status");
    await runBatchFailure("throw");
  });

  test("page offers one group action per dismissal reason with the bound in the confirmation", () => {
    const html = renderBoardPage("catalog123");
    expect(html).toContain("/api/board/kick/bulk-dismiss");
    expect(html).toContain("no job is queued and no forge object is changed");
    expect(html).toContain("not labeled");
    expect(html).toContain("no closer");
    expect(html).toContain("no write access");
    expect(html).toContain("foreign branch");
    expect(html).toContain("-row request bound");
    expect(html).toContain("removed ");
    expect(html).toContain("remaining ");
    expect(html).toContain("Refused");
  });

  test("groups still expose dismissal sits with decidedAt for the snapshot", async () => {
    const store = new MemoryReviewJobStore();
    const item = await rememberSit(store, "kirmanak", "demo", 61, "foreign-branch");
    const groups = await buildBoardGroups(store);
    const found = groups.needs_kick.find((row) => row.number === 61);
    expect(found?.reason).toBe("foreign-branch");
    expect(found?.decidedAt).toBe(item.decidedAt);
  });
});

describe("conditional sit delete in memory and Postgres", () => {
  test("memory conditional delete requires exact reason and decision timestamp", async () => {
    const store = new MemoryRouterSitStore();
    await store.remember("Acme", "Demo", 7, "not-labeled");
    const sit = await store.get("acme", "demo", 7);
    expect(sit).toBeDefined();
    expect(await store.clearIfMatch("ACME", "DEMO", 7, "no-closer", sit!.decidedAt)).toBe(false);
    expect(await store.clearIfMatch("ACME", "DEMO", 7, "not-labeled", sit!.decidedAt + 1)).toBe(false);
    expect(await store.clearIfMatch("ACME", "DEMO", 7, "not-labeled", sit!.decidedAt)).toBe(true);
    expect(await store.get("acme", "demo", 7)).toBeUndefined();
    expect(await store.clearIfMatch("acme", "demo", 7, "not-labeled", sit!.decidedAt)).toBe(false);
  });

  test("Postgres conditional delete sends exact fence and returns whether a row was deleted", async () => {
    const rows: Array<{ owner: string; repo: string; number: number; reason: string; decided_at_ms: number }> = [];
    const queries: Array<{ query: string; params: unknown[] }> = [];
    const fake: SqlClient = {
      async unsafe(query: string, params?: unknown[]) {
        queries.push({ query, params: params ?? [] });
        if (query.startsWith("SELECT 1 AS one FROM router_sits")) {
          const [owner, repo, number] = params as [string, string, number];
          return rows.some(
            (row) =>
              row.owner.toLowerCase() === owner.toLowerCase() &&
              row.repo.toLowerCase() === repo.toLowerCase() &&
              row.number === number
          )
            ? [{ one: 1 }]
            : [];
        }
        if (query.startsWith("INSERT INTO router_sits")) {
          const [owner, repo, number, reason] = params as [string, string, number, string];
          rows.push({ owner, repo, number, reason, decided_at_ms: 1_700_000_000_123 });
          return [];
        }
        if (query.startsWith("UPDATE router_sits")) {
          const [owner, repo, number, reason] = params as [string, string, number, string];
          for (const row of rows) {
            if (
              row.owner.toLowerCase() === owner.toLowerCase() &&
              row.repo.toLowerCase() === repo.toLowerCase() &&
              row.number === number
            ) {
              row.reason = reason;
              row.decided_at_ms = 1_700_000_000_123;
            }
          }
          return [];
        }
        if (query.startsWith("DELETE FROM router_sits") && query.includes("reason = $4")) {
          const [owner, repo, number, reason, decidedAt] = params as [string, string, number, string, number];
          const index = rows.findIndex(
            (row) =>
              row.owner.toLowerCase() === owner.toLowerCase() &&
              row.repo.toLowerCase() === repo.toLowerCase() &&
              row.number === number &&
              row.reason === reason &&
              row.decided_at_ms >= decidedAt &&
              row.decided_at_ms < decidedAt + 1
          );
          if (index < 0) return [];
          rows.splice(index, 1);
          return [{ one: 1 }];
        }
        if (query.startsWith("SELECT owner, repo, number, reason")) {
          const [owner, repo, number] = params as [string, string, number];
          return rows
            .filter(
              (row) =>
                row.owner.toLowerCase() === owner.toLowerCase() &&
                row.repo.toLowerCase() === repo.toLowerCase() &&
                row.number === number
            )
            .map((row) => ({
              owner: row.owner,
              repo: row.repo,
              number: row.number,
              reason: row.reason,
              decided_at: new Date(row.decided_at_ms),
              updated_at: new Date(row.decided_at_ms),
            }));
        }
        return [];
      },
      async begin<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
        return fn(fake);
      },
    };
    const pg = new PgRouterSitStore(fake);
    await pg.remember("Acme", "Demo", 7, "not-labeled");
    const sit = await pg.get("acme", "demo", 7);
    expect(sit?.decidedAt).toBe(1_700_000_000_123);
    expect(await pg.clearIfMatch("Acme", "Demo", 7, "not-labeled", 1_700_000_000_124)).toBe(false);
    expect(await pg.clearIfMatch("Acme", "Demo", 7, "no-closer", 1_700_000_000_123)).toBe(false);
    expect(await pg.clearIfMatch("Acme", "Demo", 7, "not-labeled", 1_700_000_000_123)).toBe(true);
    expect(await pg.get("acme", "demo", 7)).toBeUndefined();
    const deleteQuery = queries
      .filter((entry) => entry.query.startsWith("DELETE FROM router_sits") && entry.query.includes("reason = $4"))
      .at(-1);
    expect(deleteQuery).toBeDefined();
    expect(deleteQuery?.query).toContain("LOWER(owner) = LOWER($1)");
    expect(deleteQuery?.query).toContain("LOWER(repo) = LOWER($2)");
    expect(deleteQuery?.query).toContain("reason = $4");
    expect(deleteQuery?.query).toContain("decided_at");
    expect(deleteQuery?.params).toEqual(["Acme", "Demo", 7, "not-labeled", 1_700_000_000_123]);
  });

  test("store without conditional delete refuses instead of falling back to clear", async () => {
    const store = new MemoryReviewJobStore();
    const sit = await rememberSit(store, "kirmanak", "demo", 71, "not-labeled");
    const original = store.sits;
    const fallbackCalls: number[] = [];
    const noConditional = {
      list: original.list.bind(original),
      get: original.get.bind(original),
      clear: async (_o: string, _r: string, n: number) => {
        fallbackCalls.push(n);
      },
    };
    Object.defineProperty(store, "sits", { value: noConditional, configurable: true });
    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });
    const res = await handler(
      dismissRequest({
        forge: "gitea",
        reason: "not-labeled",
        idempotencyKey: "no-conditional",
        items: [sit],
      })
    );
    expect(res.status).toBe(503);
    expect(fallbackCalls).toEqual([]);
  });
});
