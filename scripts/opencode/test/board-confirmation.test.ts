import { describe, expect, test } from "bun:test";
import { REQUEUE_KICK_EFFECT, renderBoardPage } from "../src/board.ts";

// Page-level harness for the board confirmations (#1528). The repo has no DOM
// library, so this is a small fake DOM with bubbling events and the browser
// default actions that matter here: Enter/Space on a button fires click,
// Space on a checkbox toggles it. It runs the real rendered page script.

type Listener = (ev: FakeEvent) => void;

interface FakeEvent {
  target: FakeEl;
  currentTarget: FakeEl | null;
  key?: string;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
}

function datasetKey(attr: string): string {
  return attr.replace(/^data-/, "").replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
}

class FakeEl {
  children: FakeEl[] = [];
  parentNode: FakeEl | null = null;
  className = "";
  id = "";
  type = "";
  value = "";
  href = "";
  title = "";
  hidden = false;
  disabled = false;
  checked = false;
  open = false;
  dataset: Record<string, string> = {};
  style: { display: string } = { display: "" };
  ownerDocument: FakeDocument | null = null;
  private text = "";
  private listeners: Record<string, Listener[]> = {};
  readonly attrs: Record<string, string> = {};

  constructor(readonly tag: string) {}

  get firstChild(): FakeEl | null {
    return this.children[0] ?? null;
  }

  get textContent(): string {
    if (this.children.length === 0) return this.text;
    return this.children.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.text = value == null ? "" : String(value);
  }

  appendChild(node: FakeEl): FakeEl {
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  insertBefore(node: FakeEl, ref: FakeEl | null): FakeEl {
    node.parentNode = this;
    const index = ref ? this.children.indexOf(ref) : -1;
    if (index < 0) this.children.push(node);
    else this.children.splice(index, 0, node);
    return node;
  }

  removeChild(node: FakeEl): FakeEl {
    const index = this.children.indexOf(node);
    if (index >= 0) this.children.splice(index, 1);
    node.parentNode = null;
    return node;
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners[type] ?? [];
    list.push(fn);
    this.listeners[type] = list;
  }

  dispatch(type: string, init: { key?: string; target?: FakeEl } = {}): FakeEvent {
    const ev: FakeEvent = {
      target: init.target ?? this,
      currentTarget: null,
      key: init.key,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        ev.defaultPrevented = true;
      },
      stopPropagation() {
        ev.propagationStopped = true;
      },
    };
    let node: FakeEl | null = this;
    while (node && !ev.propagationStopped) {
      ev.currentTarget = node;
      for (const fn of [...(node.listeners[type] ?? [])]) fn(ev);
      node = node.parentNode;
    }
    ev.currentTarget = null;
    return ev;
  }

  emit(type: string, ev: Partial<FakeEvent> = {}): void {
    this.dispatch(type, { key: ev.key, target: ev.target });
  }

  matchesSimple(sel: string): boolean {
    const match = /^([a-zA-Z][\w-]*)?((?:\.[\w-]+|\[[^\]]+\])*)$/.exec(sel.trim());
    if (!match) return false;
    const tag = match[1]?.toLowerCase();
    if (tag && this.tag !== tag) return false;
    const rest = match[2] ?? "";
    for (const cls of rest.match(/\.[\w-]+/g) ?? []) {
      if (!this.className.split(/\s+/).includes(cls.slice(1))) return false;
    }
    for (const attr of rest.match(/\[[^\]]+\]/g) ?? []) {
      const inner = attr.slice(1, -1);
      const eq = inner.indexOf("=");
      if (eq < 0) return false;
      const name = inner.slice(0, eq).trim();
      const want = inner
        .slice(eq + 1)
        .trim()
        .replace(/^"|"$/g, "");
      const got = name.startsWith("data-") ? this.dataset[datasetKey(name)] : this.attrs[name];
      if (got !== want) return false;
    }
    return true;
  }

  private matchesChain(parts: string[]): boolean {
    if (!this.matchesSimple(parts[parts.length - 1] ?? "")) return false;
    let node: FakeEl | null = this.parentNode;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (node && !node.matchesSimple(parts[i] ?? "")) node = node.parentNode;
      if (!node) return false;
      node = node.parentNode;
    }
    return true;
  }

  querySelectorAll(sel: string): FakeEl[] {
    const alternatives = sel.split(",").map((part) => part.trim().split(/\s+/));
    const found: FakeEl[] = [];
    const walk = (el: FakeEl) => {
      for (const child of el.children) {
        if (alternatives.some((parts) => child.matchesChain(parts))) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(sel: string): FakeEl | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }

  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
}

interface FakeDocument {
  readyState: string;
  activeElement: FakeEl | null;
  createElement: (tag: string) => FakeEl;
  createTextNode: (text: string) => FakeEl;
  getElementById: (id: string) => FakeEl | null;
  querySelector: (sel: string) => FakeEl | null;
  querySelectorAll: (sel: string) => FakeEl[];
  addEventListener: (type: string, fn: Listener) => void;
}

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

function findAnchor(root: FakeEl, text: string): FakeEl {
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
  const html = renderBoardPage(opts.bakedCatalog ?? CATALOG);
  const roots = new Map<string, FakeEl>();
  const docListeners: Record<string, Listener[]> = {};
  const documentStub: FakeDocument = {
    readyState: "complete",
    activeElement: null,
    createElement: (tag) => {
      const el = new FakeEl(tag);
      el.ownerDocument = documentStub;
      return el;
    },
    createTextNode: (text) => {
      const el = new FakeEl("#text");
      el.ownerDocument = documentStub;
      el.textContent = text;
      return el;
    },
    getElementById: (id) => {
      const direct = roots.get(id);
      if (direct) return direct;
      for (const root of roots.values()) {
        const byId = findById(root, id);
        if (byId) return byId;
      }
      return null;
    },
    querySelector: (sel) => {
      for (const root of roots.values()) {
        if (root.matchesSimple(sel)) return root;
        const found = root.querySelector(sel);
        if (found) return found;
      }
      return null;
    },
    querySelectorAll: (sel) => {
      const out: FakeEl[] = [];
      for (const root of roots.values()) {
        if (root.matchesSimple(sel)) out.push(root);
        out.push(...root.querySelectorAll(sel));
      }
      return out;
    },
    addEventListener: (type, fn) => {
      const list = docListeners[type] ?? [];
      list.push(fn);
      docListeners[type] = list;
    },
  };
  function findById(el: FakeEl, id: string): FakeEl | null {
    if (el.id === id) return el;
    for (const child of el.children) {
      const found = findById(child, id);
      if (found) return found;
    }
    return null;
  }
  for (const tagMatch of html.matchAll(/<[^>]+>/g)) {
    const chunk = tagMatch[0];
    const idMatch = /\bid="([^"]+)"/.exec(chunk);
    const tagName = /^<([a-zA-Z][\w-]*)/.exec(chunk)?.[1]?.toLowerCase() ?? "div";
    if (!idMatch) continue;
    const el = new FakeEl(tagName);
    el.ownerDocument = documentStub;
    el.id = idMatch[1] ?? "";
    el.hidden = /\bhidden\b/.test(chunk);
    if (el.id === "forge-switch") el.value = "gitea";
    roots.set(el.id, el);
  }

  let wide = opts.wide;
  const windowListeners: Record<string, Listener[]> = {};
  const windowStub = {
    matchMedia: () => ({ matches: wide }),
    addEventListener: (type: string, fn: Listener) => {
      const list = windowListeners[type] ?? [];
      list.push(fn);
      windowListeners[type] = list;
    },
    crypto: { randomUUID: () => `key-${++keyCounter}` },
    confirm: () => true,
    location: {
      reload: () => {
        reloads += 1;
      },
    },
  };
  let keyCounter = 0;
  let reloads = 0;
  let data = opts.data;
  let boardFails = false;
  let kickSpec = { status: 422, body: { error: "Refused: stale head", code: "not-kickable" } as unknown };
  let kickDeferred = false;
  let resolveDeferredKick: ((response: ReturnType<typeof jsonResponse>) => void) | null = null;
  // A request-level bulk refusal records no kick log, so the batch key is
  // kept for the retry (unlike a recorded single-kick refusal below).
  let bulkSpec = { status: 503, body: { error: "Bulk refused: stale" } as unknown };
  const calls: FetchCall[] = [];
  const intervals: { id: number; ms: number; fn: () => void }[] = [];
  const timeouts: { id: number; ms: number; fn: () => void }[] = [];
  let nextTimer = 1;
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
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
  };
  const scriptStart = html.indexOf("<script>");
  const scriptEnd = html.lastIndexOf("</script>");
  if (scriptStart < 0 || scriptEnd < 0) throw new Error("board page is missing its script");
  const script = html.slice(scriptStart + "<script>".length, scriptEnd);
  const run = new Function(
    "document",
    "window",
    "fetch",
    "setInterval",
    "clearInterval",
    "setTimeout",
    "clearTimeout",
    script
  );
  run(
    documentStub,
    windowStub,
    fetchImpl,
    (fn: () => void, ms: number) => {
      const id = nextTimer++;
      intervals.push({ id, ms, fn });
      return id;
    },
    (id: number) => {
      const index = intervals.findIndex((t) => t.id === id);
      if (index >= 0) intervals.splice(index, 1);
    },
    (fn: () => void, ms: number) => {
      const id = nextTimer++;
      timeouts.push({ id, ms, fn });
      return id;
    },
    (id: number) => {
      const index = timeouts.findIndex((t) => t.id === id);
      if (index >= 0) timeouts.splice(index, 1);
    }
  );

  const el = (id: string) => {
    const found = documentStub.getElementById(id);
    if (!found) throw new Error(`missing #${id}`);
    return found;
  };
  const findAll = (predicate: (e: FakeEl) => boolean): FakeEl[] => {
    const out: FakeEl[] = [];
    const walk = (e: FakeEl) => {
      if (predicate(e)) out.push(e);
      for (const child of e.children) walk(child);
    };
    for (const root of roots.values()) walk(root);
    return out;
  };
  const keyOfCall = (call: FetchCall) =>
    (call.init?.headers as Record<string, string> | undefined)?.["Idempotency-Key"] ??
    (call.init?.headers as Record<string, string> | undefined)?.["idempotency-key"];

  function isDescendant(e: FakeEl, root: FakeEl): boolean {
    let node: FakeEl | null = e.parentNode;
    while (node) {
      if (node === root) return true;
      node = node.parentNode;
    }
    return false;
  }
  return {
    calls,
    el,
    documentStub,
    get reloads() {
      return reloads;
    },
    async settle() {
      for (let i = 0; i < 60; i++) await Promise.resolve();
    },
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
      const timer = intervals.find((t) => t.ms === 15000);
      if (!timer) throw new Error("board refresh interval not registered");
      timer.fn();
      await this.settle();
    },
    resize(toWide: boolean) {
      wide = toWide;
      const ev: FakeEvent = {
        target: el("sheet-wrap"),
        currentTarget: null,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          ev.defaultPrevented = true;
        },
        stopPropagation() {
          ev.propagationStopped = true;
        },
      };
      for (const fn of [...(windowListeners["resize"] ?? [])]) fn(ev);
    },
    pressEscape() {
      const ev: FakeEvent = {
        target: documentStub.activeElement ?? el("sheet-wrap"),
        currentTarget: null,
        key: "Escape",
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          ev.defaultPrevented = true;
        },
        stopPropagation() {
          ev.propagationStopped = true;
        },
      };
      for (const fn of [...(docListeners["keydown"] ?? [])]) fn(ev);
    },
    kickCalls() {
      return calls.filter((c) => c.url === "/api/board/kick");
    },
    bulkCalls() {
      return calls.filter((c) => c.url === "/api/board/kick/bulk");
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
    buttonIn(root: FakeEl, text: string) {
      const btn = findAll((e) => e === root || isDescendant(e, root)).find(
        (e) => e.tag === "button" && e.textContent.includes(text)
      );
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
      return documentStub.getElementById(id);
    },
    pressEnter(target: FakeEl) {
      const ev = target.dispatch("keydown", { key: "Enter" });
      if (!ev.defaultPrevented && target.tag === "button") target.dispatch("click");
      return ev;
    },
    pressSpace(target: FakeEl) {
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
    click(target: FakeEl) {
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
    page.click(primary as FakeEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(1);
    const firstKey = page.kickKey(page.kickCalls()[0] as FetchCall);
    expect(firstKey).toBeTruthy();
    expect(page.el("insp-msg").textContent).toBe("Refused: stale head");

    await page.refresh();
    expect(page.el("insp-msg").textContent).toBe("Refused: stale head");
    expect(page.documentStub.activeElement?.id).toBe("insp-confirm");
    const primaryAfterRefresh = page.byIdOrNull("insp-confirm") as FakeEl;
    page.click(primaryAfterRefresh);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(2);
    // The 422 was recorded under firstKey; retrying it would replay the
    // recorded refusal forever, so the retry must carry a fresh key.
    const retryKey = page.kickKey(page.kickCalls()[1] as FetchCall);
    expect(retryKey).not.toBe(firstKey);
    expect(page.el("insp-msg").textContent).toBe("Refused: stale head");

    page.click(page.byIdOrNull("insp-close") as FakeEl);
    await page.settle();
    expect(page.el("insp-msg").textContent).toBe("");
    page.click(page.byIdOrNull("insp-confirm") as FakeEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(3);
    const dismissalKey = page.kickKey(page.kickCalls()[2] as FetchCall);
    expect(dismissalKey).not.toBe(retryKey);

    const stalePrimary = page.byIdOrNull("insp-confirm") as FakeEl;
    page.setData(boardData([reviewItem({ commit: HEAD_B })]));
    await page.refresh();
    expect(page.el("insp-msg").textContent).toBe("");
    page.click(stalePrimary);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(3);
    const freshPrimary = page.byIdOrNull("insp-confirm") as FakeEl;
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
    const oldPrimary = page.byIdOrNull("insp-confirm") as FakeEl;
    expect(oldPrimary).not.toBeNull();
    expect(page.documentStub.activeElement).toBe(oldPrimary);

    page.setData(boardData([reviewItem({ commit: HEAD_B })]));
    await page.refresh();
    const replacement = page.byIdOrNull("insp-confirm") as FakeEl;
    expect(replacement).not.toBeNull();
    expect(replacement).not.toBe(oldPrimary);
    // Focus must not be rebound to the fresh confirmation for the new head:
    // the operator never confirmed that target, so the next Enter must go
    // to the old focus (nowhere useful), not to the replacement button.
    expect(page.documentStub.activeElement).not.toBe(replacement);
    page.pressEnter(page.documentStub.activeElement as FakeEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(0);

    // An explicit click on the fresh confirmation still submits...
    page.setKick(200, { ok: true });
    page.click(page.byIdOrNull("insp-confirm") as FakeEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(1);
    // ...but the successful kick must not land focus on the brand-new
    // confirmation the reload renders for the still-actionable row, so a
    // following Enter cannot resubmit under the new key.
    const afterSuccess = page.byIdOrNull("insp-confirm") as FakeEl;
    expect(afterSuccess).not.toBeNull();
    expect(page.documentStub.activeElement).not.toBe(afterSuccess);
    page.pressEnter(page.documentStub.activeElement as FakeEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(1);
  });

  test("stale data disables the confirmation; ambiguous failures keep the key across the gap, a recorded refusal rotates it", async () => {
    const page = bootBoard({ wide: true, data: boardData([reviewItem()]) });
    await page.settle();
    page.setKick(503, { error: "queue unavailable" });
    page.click(page.buttonIn(page.rowFor(7), "Requeue review"));
    await page.settle();
    page.click(page.byIdOrNull("insp-confirm") as FakeEl);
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
    const primary = page.byIdOrNull("insp-confirm") as FakeEl;
    expect(primary).not.toBeNull();
    page.click(primary);
    await page.settle();
    // The 503 recorded nothing and the target never changed, so the key
    // survives the stale gap and the refreshes around it.
    expect(page.kickKey(page.kickCalls()[1] as FetchCall)).toBe(firstKey);

    page.setKick(401, { error: "unauthorized" });
    page.click(page.byIdOrNull("insp-confirm") as FakeEl);
    await page.settle();
    expect(page.kickKey(page.kickCalls()[2] as FetchCall)).toBe(firstKey);
    expect(page.el("insp-msg").textContent).toBe("Sign in via the edge proxy, then try again.");

    page.setKick(422, { error: "Refused: stale head", code: "not-kickable" });
    page.click(page.byIdOrNull("insp-confirm") as FakeEl);
    await page.settle();
    expect(page.kickKey(page.kickCalls()[3] as FetchCall)).toBe(firstKey);
    expect(page.el("insp-msg").textContent).toBe("Refused: stale head");
    page.click(page.byIdOrNull("insp-confirm") as FakeEl);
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
    const primary = page.byIdOrNull("sheet-confirm") as FakeEl;
    page.click(primary);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(1);
    const firstKey = page.kickKey(page.kickCalls()[0] as FetchCall);
    expect(page.el("sheet-msg").textContent).toBe("Latch moved");

    await page.refresh();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    expect(page.el("sheet-msg").textContent).toBe("Latch moved");
    page.click(page.byIdOrNull("sheet-confirm") as FakeEl);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(2);
    // Recorded 409 under firstKey: the retry needs a fresh key, and the
    // refusal text stays on screen.
    const retryKey = page.kickKey(page.kickCalls()[1] as FetchCall);
    expect(retryKey).not.toBe(firstKey);
    expect(page.el("sheet-msg").textContent).toBe("Latch moved");

    const stalePrimary = page.byIdOrNull("sheet-confirm") as FakeEl;
    page.setData(boardData([stuckItem(4)]));
    await page.refresh();
    expect(page.el("sheet-wrap").hidden).toBe(true);
    page.click(stalePrimary);
    await page.settle();
    expect(page.kickCalls()).toHaveLength(2);

    page.click(page.buttonIn(page.rowFor(12), "Clear latch"));
    await page.settle();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    page.click(page.byIdOrNull("sheet-confirm") as FakeEl);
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
    page.click(page.byIdOrNull("sheet-confirm") as FakeEl);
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
    page.click(page.byIdOrNull("sheet-confirm") as FakeEl);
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
    const sheet = page.el("sheet") as FakeEl & { scrollTop: number };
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
    page.click(page.byIdOrNull("insp-confirm") as FakeEl);
    expect(page.kickCalls()).toHaveLength(1);
    expect(page.el("insp-msg").textContent).toBe("Working…");
    const firstKey = page.kickKey(page.kickCalls()[0] as FetchCall);

    await page.refresh();
    expect(page.el("insp-msg").textContent).toBe("Working…");

    page.resolveKick(422, { error: "Refused: stale head", code: "not-kickable" });
    await page.settle();
    expect(page.el("insp-msg").textContent).toBe("Refused: stale head");

    page.click(page.byIdOrNull("insp-confirm") as FakeEl);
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
    page.click(page.byIdOrNull("sheet-confirm") as FakeEl);
    expect(page.kickCalls()).toHaveLength(1);
    expect(page.el("sheet-msg").textContent).toBe("Working…");
    const firstKey = page.kickKey(page.kickCalls()[0] as FetchCall);

    await page.refresh();
    expect(page.el("sheet-wrap").hidden).toBe(false);
    expect(page.el("sheet-msg").textContent).toBe("Working…");

    page.resolveKick(422, { error: "Latch moved", code: "conflict" });
    await page.settle();
    expect(page.el("sheet-msg").textContent).toBe("Latch moved");

    page.click(page.byIdOrNull("sheet-confirm") as FakeEl);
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
    page.click(page.byIdOrNull("sheet-confirm") as FakeEl);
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

    page.click(page.byIdOrNull("insp-confirm") as FakeEl);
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
