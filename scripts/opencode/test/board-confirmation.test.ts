import { describe, expect, test } from "bun:test";
import { REQUEUE_KICK_EFFECT } from "../src/board.ts";
import { BOARD_PAGE_CORE_IDS, BOARD_PAGE_SOL_IDS, type BoardPageEl, bootBoardPage } from "./harness/board_page.ts";

// Board confirmations (#1528) on the shared board page harness
// (`test/harness/board_page.ts`): bubbling events, focus tracking, the
// narrow/wide switch, and `window.location` live there. This wrapper
// only adds the mutable board/kick/bulk fixtures and the keyboard
// helpers these flows drive (Enter/Space on a button fires click, Space
// on a checkbox toggles it), mirroring the browser defaults.

type FetchCall = { url: string; init?: RequestInit };

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const CATALOG = "catalog123";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

function reviewItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    owner: "kirmanak",
    repo: "demo",
    number: 7,
    kind: "review",
    reason: "review failed",
    message: "Review failed",
    commit: HEAD_A,
    forge: "gitea",
    bulkEligible: true,
    kick: { effect: REQUEUE_KICK_EFFECT, kick: "boom" },
    ...overrides,
  };
}

function stuckItem(generation: number): Record<string, unknown> {
  return {
    owner: "kirmanak",
    repo: "demo",
    number: 12,
    kind: "sit",
    reason: "implement-latch",
    message: "Stuck latch",
    forge: "gitea",
    kick: {
      effect: "Clear the latch and queue a follow-up",
      kick: "stuck",
      expectedSkipReason: "conflict: cannot merge",
      expectedGeneration: generation,
    },
  };
}

function boardData(items: Record<string, unknown>[], catalog = CATALOG): Record<string, unknown> {
  return { forge: "gitea", catalog, in_progress: [], needs_kick: items, sitting: [], grant: "" };
}

function findAnchor(root: BoardPageEl, text: string): BoardPageEl {
  if (root.tag === "a" && root.textContent === text) return root;
  for (const child of root.children) {
    try {
      return findAnchor(child, text);
    } catch {
      // keep searching the rest of the sheet
    }
  }
  throw new Error(`missing anchor ${text}`);
}

function bootBoard(opts: { wide: boolean; bakedCatalog?: string; data: Record<string, unknown> }) {
  let data = opts.data;
  let boardFails = false;
  let kickSpec = { status: 422, body: { error: "Refused: stale head", code: "not-kickable" } as unknown };
  let kickDeferred = false;
  let resolveDeferredKick: ((response: ReturnType<typeof jsonResponse>) => void) | null = null;
  // A request-level bulk refusal records no kick log, so the batch key is
  // kept for the retry (unlike a recorded single-kick refusal below).
  let bulkSpec = { status: 503, body: { error: "Bulk refused: stale" } as unknown };
  const ids = [...BOARD_PAGE_CORE_IDS, ...BOARD_PAGE_SOL_IDS];
  const page = bootBoardPage({
    wide: opts.wide,
    catalog: opts.bakedCatalog ?? CATALOG,
    ids,
    fetchImpl: async (url: string) => {
      if (url === "/api/board") {
        if (boardFails) throw new Error("board down");
        return jsonResponse(200, data);
      }
      if (url === "/api/board/kick") {
        if (kickDeferred) {
          return new Promise<ReturnType<typeof jsonResponse>>((resolve) => {
            resolveDeferredKick = resolve;
          });
        }
        return jsonResponse(kickSpec.status, kickSpec.body);
      }
      if (url === "/api/board/kick/bulk") return jsonResponse(bulkSpec.status, bulkSpec.body);
      if (url.startsWith("/api/board/device-login/status")) {
        return jsonResponse(200, {
          available: true,
          state: "idle",
          hasXaiRunner: true,
          hasCodexRunner: true,
          authPresent: false,
          codexAuthPresent: false,
          leased: false,
        });
      }
      if (url === "/api/board/sol-signin/status") return jsonResponse(200, { available: false });
      if (url.startsWith("/api/board/device-login/")) return jsonResponse(200, { ok: true });
      return jsonResponse(404, { error: `unexpected ${url}` });
    },
  });
  const walkAll = (root: BoardPageEl): BoardPageEl[] => [root, ...page.walk(root)];
  const findAll = (predicate: (e: BoardPageEl) => boolean): BoardPageEl[] => {
    const out: BoardPageEl[] = [];
    for (const id of ids) {
      const root = page.documentStub.getElementById(id);
      if (!root) continue;
      for (const node of walkAll(root)) {
        if (predicate(node)) out.push(node);
      }
    }
    return out;
  };
  const keyOfCall = (call: FetchCall) =>
    (call.init?.headers as Record<string, string> | undefined)?.["Idempotency-Key"] ??
    (call.init?.headers as Record<string, string> | undefined)?.["idempotency-key"];
  const settle = async () => {
    for (let i = 0; i < 60; i++) await Promise.resolve();
  };
  return {
    el: page.el,
    documentStub: page.documentStub,
    get reloads() {
      return page.reloads;
    },
    settle,
    setData(next: Record<string, unknown>) {
      data = next;
    },
    setBoardFails(fails: boolean) {
      boardFails = fails;
    },
    setKick(status: number, body: unknown) {
      kickSpec = { status, body };
    },
    deferKick() {
      kickDeferred = true;
    },
    resolveKick(status: number, body: unknown) {
      kickDeferred = false;
      const resolve = resolveDeferredKick;
      resolveDeferredKick = null;
      if (!resolve) throw new Error("no deferred kick in flight");
      resolve(jsonResponse(status, body));
    },
    setBulk(status: number, body: unknown) {
      bulkSpec = { status, body };
    },
    async refresh() {
      const timer = page.timers.find((t) => t.ms === 15000);
      if (!timer) throw new Error("board refresh interval not registered");
      timer.fn();
      await settle();
    },
    resize(toWide: boolean) {
      page.resize(toWide);
    },
    pressEscape() {
      page.dispatchDocument("keydown", { key: "Escape", target: page.documentStub.activeElement ?? undefined });
    },
    kickCalls() {
      return page.calls.filter((c) => c.url === "/api/board/kick");
    },
    bulkCalls() {
      return page.calls.filter((c) => c.url === "/api/board/kick/bulk");
    },
    kickKey(call: FetchCall) {
      return keyOfCall(call);
    },
    rowFor(number: number) {
      const row = findAll(
        (e) => e.tag === "li" && e.className.split(/\s+/).includes("row") && e.textContent.includes(`#${number}`)
      )[0];
      if (!row) throw new Error(`missing row #${number}`);
      return row;
    },
    buttonIn(root: BoardPageEl, text: string) {
      const btn = walkAll(root).find((e) => e.tag === "button" && e.textContent.includes(text));
      if (!btn) throw new Error(`missing button ${text}`);
      return btn;
    },
    findButton(text: string) {
      const btn = findAll((e) => e.tag === "button" && e.textContent.includes(text))[0];
      if (!btn) throw new Error(`missing button ${text}`);
      return btn;
    },
    findButtonOrNull(text: string) {
      return findAll((e) => e.tag === "button" && e.textContent.includes(text))[0] ?? null;
    },
    checkboxWithLabel(label: string) {
      const box = findAll((e) => e.tag === "input" && e.attrs["aria-label"] === label)[0];
      if (!box) throw new Error(`missing checkbox ${label}`);
      return box;
    },
    byIdOrNull(id: string) {
      return page.documentStub.getElementById(id);
    },
    pressEnter(target: BoardPageEl) {
      const ev = target.dispatch("keydown", { key: "Enter" });
      if (!ev.defaultPrevented && target.tag === "button") target.dispatch("click");
      return ev;
    },
    pressSpace(target: BoardPageEl) {
      const ev = target.dispatch("keydown", { key: " " });
      if (!ev.defaultPrevented) {
        if (target.tag === "input" && target.type === "checkbox") {
          target.checked = !target.checked;
          target.dispatch("click");
          target.dispatch("change");
        } else if (target.tag === "button") {
          target.dispatch("keyup", { key: " " });
          target.dispatch("click");
        }
      }
      return ev;
    },
    click(target: BoardPageEl) {
      target.dispatch("click");
    },
  };
}

describe("board confirmation tied to its action (#1528)", () => {
  test("Enter on the row only selects; Enter on the row button opens the phone sheet", async () => {
    const page = bootBoard({ wide: false, data: boardData([reviewItem()]) });
    await page.settle();
    const row = page.rowFor(7);
    row.focus();
    page.pressEnter(row);
    await page.settle();
    expect(page.el("sheet-wrap").hidden).toBe(true);
    expect(page.kickCalls()).toHaveLength(0);

    const rowAfter = page.rowFor(7);
    expect(rowAfter.className).toContain("selected");
    const button = page.buttonIn(rowAfter, "Requeue review");
    page.pressEnter(button);
    await page.settle();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    expect(page.byIdOrNull("sheet-confirm")).not.toBeNull();
    expect(page.kickCalls()).toHaveLength(0);
  });

  test("Space on a nested bulk checkbox keeps native behaviour and does not select the row", async () => {
    const page = bootBoard({ wide: false, data: boardData([reviewItem()]) });
    await page.settle();
    const checkbox = page.checkboxWithLabel("Select for bulk requeue");
    checkbox.focus();
    page.pressSpace(checkbox);
    await page.settle();
    expect(checkbox.checked).toBe(true);
    expect(page.el("sheet-wrap").hidden).toBe(true);
    expect(page.rowFor(7).className).not.toContain("selected");
  });

  test("desktop: unchanged refresh keeps error and focus; a recorded refusal rotates the key; changed head invalidates without submitting", async () => {
    const page = bootBoard({ wide: true, data: boardData([reviewItem()]) });
    await page.settle();
    page.click(page.buttonIn(page.rowFor(7), "Requeue review"));
    await page.settle();
    const primary = page.byIdOrNull("insp-confirm");
    expect(primary).not.toBeNull();
    page.click(primary as BoardPageEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(1);
    const firstKey = page.kickKey(page.kickCalls()[0] as FetchCall);
    expect(firstKey).toBeTruthy();
    expect(page.el("insp-msg").textContent).toBe("Refused: stale head");

    await page.refresh();
    expect(page.el("insp-msg").textContent).toBe("Refused: stale head");
    expect(page.documentStub.activeElement?.id).toBe("insp-confirm");
    const primaryAfterRefresh = page.byIdOrNull("insp-confirm") as BoardPageEl;
    page.click(primaryAfterRefresh);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(2);
    // The 422 was recorded under firstKey; retrying it would replay the
    // recorded refusal forever, so the retry must carry a fresh key.
    const retryKey = page.kickKey(page.kickCalls()[1] as FetchCall);
    expect(retryKey).not.toBe(firstKey);
    expect(page.el("insp-msg").textContent).toBe("Refused: stale head");

    page.click(page.byIdOrNull("insp-close") as BoardPageEl);
    await page.settle();
    expect(page.el("insp-msg").textContent).toBe("");
    page.click(page.byIdOrNull("insp-confirm") as BoardPageEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(3);
    const dismissalKey = page.kickKey(page.kickCalls()[2] as FetchCall);
    expect(dismissalKey).not.toBe(retryKey);

    const stalePrimary = page.byIdOrNull("insp-confirm") as BoardPageEl;
    page.setData(boardData([reviewItem({ commit: HEAD_B })]));
    await page.refresh();
    expect(page.el("insp-msg").textContent).toBe("");
    page.click(stalePrimary);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(3);
    const freshPrimary = page.byIdOrNull("insp-confirm") as BoardPageEl;
    page.click(freshPrimary);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(4);
    expect(page.kickKey(page.kickCalls()[3] as FetchCall)).not.toBe(dismissalKey);

    page.setData(boardData([]));
    await page.refresh();
    expect(page.byIdOrNull("insp-confirm")).toBeNull();
    expect(page.el("inspector").textContent).toContain("Select a row");
    page.click(freshPrimary);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(4);
  });

  test("desktop: changed head does not move focus to the replacement confirmation, and Enter on the old focus does not submit; a successful kick does not refocus either", async () => {
    const page = bootBoard({ wide: true, data: boardData([reviewItem()]) });
    await page.settle();
    page.click(page.buttonIn(page.rowFor(7), "Requeue review"));
    await page.settle();
    const oldPrimary = page.byIdOrNull("insp-confirm") as BoardPageEl;
    expect(oldPrimary).not.toBeNull();
    expect(page.documentStub.activeElement).toBe(oldPrimary);

    page.setData(boardData([reviewItem({ commit: HEAD_B })]));
    await page.refresh();
    const replacement = page.byIdOrNull("insp-confirm") as BoardPageEl;
    expect(replacement).not.toBeNull();
    expect(replacement).not.toBe(oldPrimary);
    // Focus must not be rebound to the fresh confirmation for the new head:
    // the operator never confirmed that target, so the next Enter must go
    // to the old focus (nowhere useful), not to the replacement button.
    expect(page.documentStub.activeElement).not.toBe(replacement);
    page.pressEnter(page.documentStub.activeElement as BoardPageEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(0);

    // An explicit click on the fresh confirmation still submits...
    page.setKick(200, { ok: true });
    page.click(page.byIdOrNull("insp-confirm") as BoardPageEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(1);
    // ...but the successful kick must not land focus on the brand-new
    // confirmation the reload renders for the still-actionable row, so a
    // following Enter cannot resubmit under the new key.
    const afterSuccess = page.byIdOrNull("insp-confirm") as BoardPageEl;
    expect(afterSuccess).not.toBeNull();
    expect(page.documentStub.activeElement).not.toBe(afterSuccess);
    page.pressEnter(page.documentStub.activeElement as BoardPageEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(1);
  });

  test("stale data disables the confirmation; ambiguous failures keep the key across the gap, a recorded refusal rotates it", async () => {
    const page = bootBoard({ wide: true, data: boardData([reviewItem()]) });
    await page.settle();
    page.setKick(503, { error: "queue unavailable" });
    page.click(page.buttonIn(page.rowFor(7), "Requeue review"));
    await page.settle();
    page.click(page.byIdOrNull("insp-confirm") as BoardPageEl);
    await page.settle();
    const firstKey = page.kickKey(page.kickCalls()[0] as FetchCall);
    expect(page.el("insp-msg").textContent).toBe("queue unavailable");

    page.setBoardFails(true);
    await page.refresh();
    expect(page.el("stale").hidden).toBe(false);
    expect(page.byIdOrNull("insp-confirm")).toBeNull();

    page.setBoardFails(false);
    await page.refresh();
    expect(page.el("stale").hidden).toBe(true);
    const primary = page.byIdOrNull("insp-confirm") as BoardPageEl;
    expect(primary).not.toBeNull();
    page.click(primary);
    await page.settle();
    // The 503 recorded nothing and the target never changed, so the key
    // survives the stale gap and the refreshes around it.
    expect(page.kickKey(page.kickCalls()[1] as FetchCall)).toBe(firstKey);

    page.setKick(401, { error: "unauthorized" });
    page.click(page.byIdOrNull("insp-confirm") as BoardPageEl);
    await page.settle();
    expect(page.kickKey(page.kickCalls()[2] as FetchCall)).toBe(firstKey);
    expect(page.el("insp-msg").textContent).toBe("Sign in via the edge proxy, then try again.");

    page.setKick(422, { error: "Refused: stale head", code: "not-kickable" });
    page.click(page.byIdOrNull("insp-confirm") as BoardPageEl);
    await page.settle();
    expect(page.kickKey(page.kickCalls()[3] as FetchCall)).toBe(firstKey);
    expect(page.el("insp-msg").textContent).toBe("Refused: stale head");
    page.click(page.byIdOrNull("insp-confirm") as BoardPageEl);
    await page.settle();
    expect(page.kickKey(page.kickCalls()[4] as FetchCall)).not.toBe(firstKey);
  });

  test("phone: unchanged refresh keeps the error in the sheet and a recorded refusal rotates the key; changed latch generation closes it and does not submit", async () => {
    const page = bootBoard({ wide: false, data: boardData([stuckItem(3)]) });
    await page.settle();
    page.setKick(422, { error: "Latch moved", code: "conflict" });
    page.click(page.buttonIn(page.rowFor(12), "Clear latch"));
    await page.settle();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    const primary = page.byIdOrNull("sheet-confirm") as BoardPageEl;
    page.click(primary);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(1);
    const firstKey = page.kickKey(page.kickCalls()[0] as FetchCall);
    expect(page.el("sheet-msg").textContent).toBe("Latch moved");

    await page.refresh();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    expect(page.el("sheet-msg").textContent).toBe("Latch moved");
    page.click(page.byIdOrNull("sheet-confirm") as BoardPageEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(2);
    // Recorded 409 under firstKey: the retry needs a fresh key, and the
    // refusal text stays on screen.
    const retryKey = page.kickKey(page.kickCalls()[1] as FetchCall);
    expect(retryKey).not.toBe(firstKey);
    expect(page.el("sheet-msg").textContent).toBe("Latch moved");

    const stalePrimary = page.byIdOrNull("sheet-confirm") as BoardPageEl;
    page.setData(boardData([stuckItem(4)]));
    await page.refresh();
    expect(page.el("sheet-wrap").hidden).toBe(true);
    page.click(stalePrimary);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(2);

    page.click(page.buttonIn(page.rowFor(12), "Clear latch"));
    await page.settle();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    page.click(page.byIdOrNull("sheet-confirm") as BoardPageEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(3);
    expect(page.kickKey(page.kickCalls()[2] as FetchCall)).not.toBe(retryKey);
  });

  test("phone: unchanged refresh keeps the idempotency key and error after a non-recorded refusal", async () => {
    const page = bootBoard({ wide: false, data: boardData([stuckItem(3)]) });
    await page.settle();
    page.setKick(503, { error: "Peer unavailable" });
    page.click(page.buttonIn(page.rowFor(12), "Clear latch"));
    await page.settle();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    page.click(page.byIdOrNull("sheet-confirm") as BoardPageEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(1);
    const firstKey = page.kickKey(page.kickCalls()[0] as FetchCall);
    expect(firstKey).toBeTruthy();
    expect(page.el("sheet-msg").textContent).toBe("Peer unavailable");
    const firstBody = JSON.parse(String(page.kickCalls()[0]?.init?.body)) as Record<string, unknown>;
    expect(firstBody).toMatchObject({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      number: 12,
      kick: "stuck",
      expectedSkipReason: "conflict: cannot merge",
      expectedGeneration: 3,
    });
    expect(firstBody.idempotencyKey).toBe(firstKey);

    await page.refresh();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    expect(page.el("sheet-msg").textContent).toBe("Peer unavailable");
    page.click(page.byIdOrNull("sheet-confirm") as BoardPageEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(2);
    // The 503 recorded nothing, so nothing rotated the key before the
    // refresh: an unchanged target must keep the original key (header and
    // body) across it. Rebuilding the sheet confirmation with a fresh key
    // would fail here, unlike the recorded-refusal case above where the
    // key already differs before the refresh begins.
    expect(page.kickKey(page.kickCalls()[1] as FetchCall)).toBe(firstKey);
    expect(JSON.parse(String(page.kickCalls()[1]?.init?.body)) as Record<string, unknown>).toEqual(firstBody);
    expect(page.el("sheet-msg").textContent).toBe("Peer unavailable");
  });

  test("phone: an unchanged refresh does not rebuild the sheet; a detail-only change rebuilds but keeps focus and scroll", async () => {
    const withForgeUrl = (items: Record<string, unknown>[]) => ({
      ...boardData(items),
      forgeUrl: "https://gitea.example",
    });
    const page = bootBoard({ wide: false, data: withForgeUrl([reviewItem()]) });
    await page.settle();
    page.click(page.buttonIn(page.rowFor(7), "Requeue review"));
    await page.settle();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    const sheet = page.el("sheet");
    sheet.scrollTop = 123;
    const forgeLink = findAnchor(sheet, "Open in forge");
    forgeLink.focus();
    expect(page.documentStub.activeElement).toBe(forgeLink);
    const confirmBefore = page.byIdOrNull("sheet-confirm");
    expect(confirmBefore).not.toBeNull();

    await page.refresh();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    // Unchanged action: the sheet DOM is not rebuilt at all, so the same
    // nodes keep focus and scroll instead of resetting every 15s.
    expect(page.byIdOrNull("sheet-confirm")).toBe(confirmBefore);
    expect(page.documentStub.activeElement).toBe(forgeLink);
    expect(sheet.scrollTop).toBe(123);
    expect(page.kickCalls()).toHaveLength(0);

    // A detail-only change (same fingerprint) does rebuild the sheet, but
    // focus lands on the replacement forge link and scroll survives.
    page.setData(withForgeUrl([reviewItem({ message: "Review failed again" })]));
    await page.refresh();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    expect(page.byIdOrNull("sheet-confirm")).not.toBe(confirmBefore);
    expect(sheet.textContent).toContain("Review failed again");
    expect(page.documentStub.activeElement).toBe(findAnchor(sheet, "Open in forge"));
    expect(sheet.scrollTop).toBe(123);
    expect(page.kickCalls()).toHaveLength(0);

    // A trailing-slash-only forge URL renders the same href, so the
    // signature (forgeBaseFor) is unchanged and the sheet is not rebuilt.
    const confirmAfterRebuild = page.byIdOrNull("sheet-confirm");
    page.setData({
      ...withForgeUrl([reviewItem({ message: "Review failed again" })]),
      forgeUrl: "https://gitea.example/",
    });
    await page.refresh();
    expect(page.byIdOrNull("sheet-confirm")).toBe(confirmAfterRebuild);
    expect(page.kickCalls()).toHaveLength(0);

    // Removing the forge link rebuilds the sheet without it: focus must
    // not land on the confirm button by position (the old index 0 was the
    // link), and Enter on the old focus must not submit.
    const focusedLink = findAnchor(sheet, "Open in forge");
    focusedLink.focus();
    expect(page.documentStub.activeElement).toBe(focusedLink);
    page.setData(boardData([reviewItem({ message: "Review failed again" })]));
    await page.refresh();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    expect(page.byIdOrNull("sheet-confirm")).not.toBeNull();
    expect(page.byIdOrNull("sheet-forge-link")).toBeNull();
    expect(page.documentStub.activeElement?.id).not.toBe("sheet-confirm");
    page.pressEnter(page.documentStub.activeElement as BoardPageEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(0);
    expect(sheet.scrollTop).toBe(123);
  });

  test("phone: a Sol sheet that replaced the board sheet content is not overwritten by the next refresh", async () => {
    const page = bootBoard({ wide: false, data: boardData([reviewItem()]) });
    await page.settle();
    page.click(page.buttonIn(page.rowFor(7), "Requeue review"));
    await page.settle();
    expect(page.byIdOrNull("sheet-confirm")).not.toBeNull();

    // The Sol builder replaces #sheet's content wholesale; the board
    // marker (on the replaced wrapper) goes with it, with no clear needed.
    page.click(page.el("sol-start"));
    await page.settle();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    expect(page.el("sheet").textContent).toContain("Continue with ChatGPT on control?");
    expect(page.byIdOrNull("sheet-confirm")).toBeNull();

    await page.refresh();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    expect(page.el("sheet").textContent).toContain("Continue with ChatGPT on control?");
    expect(page.byIdOrNull("sheet-confirm")).toBeNull();
    expect(page.kickCalls()).toHaveLength(0);
  });

  test("desktop: a refusal that lands after a refresh during the kick replaces Working… immediately", async () => {
    const page = bootBoard({ wide: true, data: boardData([reviewItem()]) });
    await page.settle();
    page.click(page.buttonIn(page.rowFor(7), "Requeue review"));
    await page.settle();
    page.deferKick();
    page.click(page.byIdOrNull("insp-confirm") as BoardPageEl);
    expect(page.kickCalls()).toHaveLength(1);
    expect(page.el("insp-msg").textContent).toBe("Working…");
    const firstKey = page.kickKey(page.kickCalls()[0] as FetchCall);

    await page.refresh();
    expect(page.el("insp-msg").textContent).toBe("Working…");

    page.resolveKick(422, { error: "Refused: stale head", code: "not-kickable" });
    await page.settle();
    expect(page.el("insp-msg").textContent).toBe("Refused: stale head");

    page.click(page.byIdOrNull("insp-confirm") as BoardPageEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(2);
    expect(page.kickKey(page.kickCalls()[1] as FetchCall)).not.toBe(firstKey);
  });

  test("phone: a refusal that lands after a refresh during the kick replaces Working… in the sheet immediately", async () => {
    const page = bootBoard({ wide: false, data: boardData([reviewItem()]) });
    await page.settle();
    page.click(page.buttonIn(page.rowFor(7), "Requeue review"));
    await page.settle();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    page.deferKick();
    page.click(page.byIdOrNull("sheet-confirm") as BoardPageEl);
    expect(page.kickCalls()).toHaveLength(1);
    expect(page.el("sheet-msg").textContent).toBe("Working…");
    const firstKey = page.kickKey(page.kickCalls()[0] as FetchCall);

    await page.refresh();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    expect(page.el("sheet-msg").textContent).toBe("Working…");

    page.resolveKick(422, { error: "Latch moved", code: "conflict" });
    await page.settle();
    expect(page.el("sheet-msg").textContent).toBe("Latch moved");

    page.click(page.byIdOrNull("sheet-confirm") as BoardPageEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(2);
    expect(page.kickKey(page.kickCalls()[1] as FetchCall)).not.toBe(firstKey);
  });

  test("Escape dismisses a visible phone sheet but leaves a hidden sheet's confirmation alone", async () => {
    const page = bootBoard({ wide: false, data: boardData([reviewItem()]) });
    await page.settle();
    page.click(page.buttonIn(page.rowFor(7), "Requeue review"));
    await page.settle();
    expect(page.el("sheet-wrap").hidden).toBe(false);

    page.pressEscape();
    await page.settle();
    expect(page.el("sheet-wrap").hidden).toBe(true);
    expect(page.el("insp-msg").textContent).toBe("");
    expect(page.kickCalls()).toHaveLength(0);

    page.click(page.buttonIn(page.rowFor(7), "Requeue review"));
    await page.settle();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    page.click(page.byIdOrNull("sheet-confirm") as BoardPageEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(1);
    const firstKey = page.kickKey(page.kickCalls()[0] as FetchCall);
    expect(page.el("sheet-msg").textContent).toBe("Refused: stale head");

    await page.refresh();
    expect(page.el("insp-msg").textContent).toBe("Refused: stale head");

    page.resize(true);
    expect(page.el("sheet-wrap").hidden).toBe(true);
    page.pressEscape();
    await page.settle();
    expect(page.el("insp-msg").textContent).toBe("Refused: stale head");

    page.click(page.byIdOrNull("insp-confirm") as BoardPageEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(2);
    // The hidden sheet's Escape left the confirmation (and its error) in
    // place, but the recorded refusal already rotated its key.
    expect(page.kickKey(page.kickCalls()[1] as FetchCall)).not.toBe(firstKey);
  });

  test("bulk: refusal stays visible after redraws with the same batch key; a changed snapshot is not submitted", async () => {
    const page = bootBoard({ wide: true, data: boardData([reviewItem()]) });
    await page.settle();
    const selectAll = page.checkboxWithLabel("Select all eligible");
    selectAll.checked = true;
    selectAll.dispatch("change");
    await page.settle();
    page.click(page.findButton("Preview requeue"));
    await page.settle();
    const confirm = page.findButton("Confirm requeue");
    page.click(confirm);
    await page.settle();
    expect(page.bulkCalls()).toHaveLength(1);
    const firstKey = page.kickKey(page.bulkCalls()[0] as FetchCall);
    expect(page.el("bulk-msg").textContent).toBe("Bulk refused: stale");

    await page.refresh();
    expect(page.el("bulk-msg").textContent).toBe("Bulk refused: stale");
    page.click(page.findButton("Confirm requeue"));
    await page.settle();
    expect(page.bulkCalls()).toHaveLength(2);
    expect(page.kickKey(page.bulkCalls()[1] as FetchCall)).toBe(firstKey);

    const staleConfirm = confirm;
    page.setData(boardData([reviewItem({ commit: HEAD_B })]));
    await page.refresh();
    expect(page.findButtonOrNull("Confirm requeue")).toBeNull();
    page.click(staleConfirm);
    await page.settle();
    expect(page.bulkCalls()).toHaveLength(2);
  });

  test("catalog mismatch disables actions until the banner reloads the full page", async () => {
    const page = bootBoard({
      wide: true,
      bakedCatalog: CATALOG,
      data: boardData([reviewItem()], "other999"),
    });
    await page.settle();
    expect(page.el("catalog-mismatch").hidden).toBe(false);
    expect(page.rowFor(7).querySelector("button")).toBeNull();
    page.click(page.rowFor(7));
    await page.settle();
    expect(page.byIdOrNull("insp-confirm")).toBeNull();

    await page.refresh();
    expect(page.reloads).toBe(0);
    expect(page.el("catalog-mismatch").hidden).toBe(false);
    expect(page.rowFor(7).querySelector("button")).toBeNull();

    page.click(page.el("catalog-reload"));
    expect(page.reloads).toBe(1);

    const reloaded = bootBoard({
      wide: true,
      bakedCatalog: "other999",
      data: boardData([reviewItem()], "other999"),
    });
    await reloaded.settle();
    expect(reloaded.el("catalog-mismatch").hidden).toBe(true);
    expect(reloaded.buttonIn(reloaded.rowFor(7), "Requeue review")).not.toBeNull();
  });
});
