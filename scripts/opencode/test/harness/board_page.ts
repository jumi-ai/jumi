/**
 * Shared operator-board page test harness.
 *
 * One DOM/page-script stub for every board page test, replacing the copies
 * that lived in `board-scannable.test.ts`, `board-needs-person.test.ts`,
 * `board_runner_state.test.ts`, and `board_device_login.test.ts` (the Sol
 * partial-script test shares `BoardPageEl` but keeps its own thin boot,
 * because it boots only `BOARD_SOL_SIGNIN_SCRIPT` with `state`/`render`
 * stubs rather than the full page). Each full-page test passes only its
 * `/api/board` fixture (or a custom `fetchImpl` for tests that also drive
 * kick/device-login endpoints) and any synthetic element the page script
 * looks up by selector, such as the bulk-requeue
 * `[data-group="needs-exec-failure"]` details element.
 *
 * The stub mirrors the browser behaviour the page flows rely on:
 * events bubble (and honour `stopPropagation`), `focus()` tracks
 * `document.activeElement`, `getElementById` walks elements the page
 * created (not just the booted roots), selectors support descendant
 * chains and tag+attribute compounds, and the window stub carries a
 * mutable wide/narrow `matchMedia`, resize listeners, `location.reload`
 * (counted in `reloads`), and `confirm`. Boot wide by default; pass
 * `wide: false` for the phone sheet flows.
 */
import { renderBoardPage } from "../../src/board.ts";

export interface BoardPageEvent {
  target: BoardPageEl;
  currentTarget: BoardPageEl | null;
  key?: string;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
}

type BoardPageListener = (ev: {
  target?: BoardPageEl;
  currentTarget?: BoardPageEl | null;
  key?: string;
  defaultPrevented?: boolean;
  propagationStopped?: boolean;
  stopPropagation: () => void;
  preventDefault?: () => void;
}) => void;

interface BoardPageDocumentStub {
  readyState: string;
  activeElement: BoardPageEl | null;
  createElement: (tag: string) => BoardPageEl;
  createTextNode: (text: string) => BoardPageEl;
  getElementById: (id: string) => BoardPageEl | null;
  querySelector: (sel: string) => BoardPageEl | null;
  querySelectorAll: (sel: string) => BoardPageEl[];
  addEventListener: (type: string, fn: BoardPageListener) => void;
}

/** Ids every board page test boots: the forge switch, sheet, and list roots. */
export const BOARD_PAGE_CORE_IDS: readonly string[] = [
  "forge-switch",
  "refresh",
  "sheet-backdrop",
  "sheet-wrap",
  "sheet",
  "load-error",
  "catalog-mismatch",
  "catalog-reload",
  "stale",
  "peer-note",
  "grant",
  "inspector",
  "inprogress",
  "sitting",
  "needs-groups",
  "run-counts",
  "run-lists",
  "waiting-groups",
];

/** Grok/Codex device-login card ids, for tests that boot those mounts. */
export const BOARD_PAGE_DEVICE_IDS: readonly string[] = [
  "grok",
  "grok-role",
  "grok-ordinal",
  "grok-check",
  "grok-start",
  "grok-cancel",
  "grok-note",
  "grok-result",
  "grok-link",
  "grok-code",
  "grok-expiry",
  "grok-state",
  "codex",
  "codex-role",
  "codex-ordinal",
  "codex-check",
  "codex-start",
  "codex-cancel",
  "codex-note",
  "codex-result",
  "codex-link",
  "codex-code",
  "codex-expiry",
  "codex-state",
];

/** Repair card ids, for tests that boot the repair mount. */
export const BOARD_PAGE_REPAIR_IDS: readonly string[] = ["repair-recovery", "repair-note"];

/** Sol sign-in card ids, for tests that boot the Sol mount. */
export const BOARD_PAGE_SOL_IDS: readonly string[] = [
  "sol",
  "sol-start",
  "sol-cancel",
  "sol-note",
  "sol-grant-state",
  "sol-publish-state",
  "sol-state",
  "sol-result",
  "sol-link",
  "sol-redirect",
  "sol-expiry",
  "sol-callback",
  "sol-submit",
];

/** Elements the page starts hidden (mirrors the real board markup). */
const HIDDEN_IDS = new Set([
  "load-error",
  "catalog-mismatch",
  "stale",
  "peer-note",
  "grant",
  "grok-result",
  "codex-result",
  "sol-result",
  "sheet-wrap",
]);

/**
 * Minimal element stub: children/text, attributes, bubbling listeners
 * (`dispatch`, with `emit` kept as the local-call spelling), focus
 * tracking through `ownerDocument.activeElement`, and selector matching
 * (comma alternatives, descendant chains, `.class`, `#id`, `tag.class`,
 * and `[data-key="value"]` alone or after a tag).
 */
export class BoardPageEl {
  children: BoardPageEl[] = [];
  className = "";
  id = "";
  type = "";
  value = "";
  title = "";
  href = "";
  target = "";
  rel = "";
  open = false;
  hidden = false;
  disabled = false;
  checked = false;
  tabIndex = 0;
  scrollTop = 0;
  dataset: Record<string, string> = {};
  style: Record<string, string> = { display: "" };
  attrs: Record<string, string> = {};
  parentNode: BoardPageEl | null = null;
  ownerDocument: BoardPageDocumentStub | null = null;
  private text = "";
  private listeners: Record<string, BoardPageListener[]> = {};

  constructor(readonly tag: string) {}

  get textContent(): string {
    if (this.children.length === 0) return this.text;
    return this.children.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.text = value == null ? "" : String(value);
  }

  get firstChild(): BoardPageEl | null {
    return this.children[0] ?? null;
  }

  appendChild(node: BoardPageEl): BoardPageEl {
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  insertBefore(node: BoardPageEl, before: BoardPageEl | null): BoardPageEl {
    node.parentNode = this;
    const index = before ? this.children.indexOf(before) : -1;
    if (index < 0) this.children.push(node);
    else this.children.splice(index, 0, node);
    return node;
  }

  removeChild(node: BoardPageEl): BoardPageEl {
    this.children = this.children.filter((child) => child !== node);
    node.parentNode = null;
    return node;
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }

  addEventListener(type: string, fn: BoardPageListener): void {
    const list = this.listeners[type] ?? [];
    list.push(fn);
    this.listeners[type] = list;
  }

  dispatch(type: string, init: { key?: string; target?: BoardPageEl } = {}): BoardPageEvent {
    const ev: BoardPageEvent = {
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
    let node: BoardPageEl | null = this;
    while (node && !ev.propagationStopped) {
      ev.currentTarget = node;
      for (const fn of [...(node.listeners[type] ?? [])]) fn(ev);
      node = node.parentNode;
    }
    ev.currentTarget = null;
    return ev;
  }

  emit(type: string, ev: Partial<Parameters<BoardPageListener>[0]> = {}): void {
    this.dispatch(type, { key: ev.key, target: ev.target });
  }

  click(): void {
    this.emit("click");
  }

  querySelector(selector: string): BoardPageEl | null {
    for (const child of this.children) {
      if (matchesBoardPageEl(child, selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  querySelectorAll(selector: string): BoardPageEl[] {
    const out: BoardPageEl[] = [];
    const find = (el: BoardPageEl): void => {
      for (const child of el.children) {
        if (matchesBoardPageEl(child, selector)) out.push(child);
        find(child);
      }
    };
    find(this);
    return out;
  }

  focus(_options?: unknown): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  blur(): void {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }
}

function datasetKeyOf(attr: string): string {
  return attr
    .replace(/^data-/, "")
    .split("-")
    .map((piece, i) => (i === 0 ? piece : piece.charAt(0).toUpperCase() + piece.slice(1)))
    .join("");
}

function matchesCompound(el: BoardPageEl, part: string): boolean {
  const compound = /^([a-zA-Z][\w-]*)?((?:[.#][\w-]+|\[[^\]]+\])*)$/.exec(part);
  if (!compound) return false;
  const tag = compound[1] ?? "";
  if (tag !== "" && el.tag !== tag) return false;
  const suffixes = [...(compound[2] ?? "").matchAll(/([.#])([\w-]+)|\[([^\]]+)\]/g)];
  if (suffixes.length === 0 && tag === "") return false;
  for (const [, mark, name, attr] of suffixes) {
    if (attr !== undefined) {
      const eq = attr.indexOf("=");
      const attrName = (eq < 0 ? attr : attr.slice(0, eq)).trim();
      const want =
        eq < 0
          ? null
          : attr
              .slice(eq + 1)
              .trim()
              .replace(/^["']|["']$/g, "");
      const got = attrName.startsWith("data-") ? el.dataset[datasetKeyOf(attrName)] : el.attrs[attrName];
      if (want === null ? got === undefined : got !== want) return false;
    } else if (mark === "." && !el.className.split(/\s+/).includes(name ?? "")) return false;
    else if (mark === "#" && el.id !== name) return false;
  }
  return true;
}

function matchesBoardPageEl(el: BoardPageEl, selector: string): boolean {
  for (const rawPart of selector.split(",")) {
    const parts = rawPart
      .trim()
      .split(/\s+/)
      .filter((part) => part !== "");
    if (parts.length === 0 || !matchesCompound(el, parts[parts.length - 1] ?? "")) continue;
    let node: BoardPageEl | null = el.parentNode;
    let ok = true;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (node && !matchesCompound(node, parts[i] ?? "")) node = node.parentNode;
      if (!node) {
        ok = false;
        break;
      }
      node = node.parentNode;
    }
    if (ok) return true;
  }
  return false;
}

/** Extract the single inline page script from rendered board HTML. */
export function pageScriptOf(html: string): string {
  const start = html.indexOf("<script>");
  const end = html.lastIndexOf("</script>");
  if (start < 0 || end < 0) throw new Error("board page is missing its script");
  return html.slice(start + "<script>".length, end);
}

interface BoardPageBootOptions {
  /** `/api/board` fixture returned by the default fetch route. */
  body?: Record<string, unknown>;
  /** Custom fetch routing for tests that drive more than `/api/board`. */
  fetchImpl?: (url: string, init?: RequestInit) => Promise<unknown>;
  /** Catalog string handed to `renderBoardPage`. Defaults to `catalog123`. */
  catalog?: string;
  /** Element ids to create up front. Defaults to `BOARD_PAGE_CORE_IDS`. */
  ids?: readonly string[];
  /** Initial value for ids ending in `-role`, when the test boots sign-in cards. */
  roleValue?: string;
  /** Synthetic elements `document.querySelector` can find, keyed by selector. */
  synthetic?: (create: (tag: string) => BoardPageEl) => Record<string, BoardPageEl>;
  /** `matchMedia("(min-width: 700px)")` result: wide (desktop) by default. */
  wide?: boolean;
}

/**
 * Boot the full board page script against stub elements and a stub fetch.
 * Intervals are captured (never fired) in `timers`; timeouts are captured
 * and never fired, matching the earlier per-test stubs. Calls are recorded
 * in `calls` before routing to `fetchImpl` or the `/api/board` fixture.
 */
export function bootBoardPage(options: BoardPageBootOptions = {}) {
  const byId = new Map<string, BoardPageEl>();
  for (const id of options.ids ?? BOARD_PAGE_CORE_IDS) {
    const el = new BoardPageEl("div");
    el.id = id;
    el.hidden = HIDDEN_IDS.has(id);
    if (id === "forge-switch") el.value = "gitea";
    if (options.roleValue !== undefined && id.endsWith("-role")) el.value = options.roleValue;
    byId.set(id, el);
  }
  const synthetic = options.synthetic ? options.synthetic((tag) => new BoardPageEl(tag)) : {};
  const findById = (root: BoardPageEl, id: string): BoardPageEl | null => {
    if (root.id === id) return root;
    for (const child of root.children) {
      const found = findById(child, id);
      if (found) return found;
    }
    return null;
  };
  const documentListeners: Record<string, BoardPageListener[]> = {};
  const documentStub: BoardPageDocumentStub = {
    getElementById: (id: string) => {
      const direct = byId.get(id);
      if (direct) return direct;
      for (const root of byId.values()) {
        const found = findById(root, id);
        if (found) return found;
      }
      return null;
    },
    // A synthetic element wins over the booted tree for its selector:
    // existing tests read the bulk controls from the synthetic details
    // element they pass in, so the tree fallback must not shadow it.
    querySelector: (sel: string) => {
      const pinned = synthetic[sel];
      if (pinned) return pinned;
      for (const root of byId.values()) {
        if (matchesBoardPageEl(root, sel)) return root;
        const found = root.querySelector(sel);
        if (found) return found;
      }
      return null;
    },
    querySelectorAll: (sel: string) => {
      const out: BoardPageEl[] = [];
      for (const root of byId.values()) {
        if (matchesBoardPageEl(root, sel)) out.push(root);
        out.push(...root.querySelectorAll(sel));
      }
      return out;
    },
    activeElement: null,
    readyState: "complete",
    createElement: (tag: string) => {
      const created = new BoardPageEl(tag);
      created.ownerDocument = documentStub;
      return created;
    },
    createTextNode: (text: string) => {
      const node = new BoardPageEl("#text");
      node.ownerDocument = documentStub;
      node.textContent = text;
      return node;
    },
    addEventListener: (type: string, fn: BoardPageListener) => {
      const list = documentListeners[type] ?? [];
      list.push(fn);
      documentListeners[type] = list;
    },
  };
  for (const root of byId.values()) root.ownerDocument = documentStub;
  for (const pinned of Object.values(synthetic)) pinned.ownerDocument = documentStub;
  const windowListeners: Record<string, BoardPageListener[]> = {};
  let wide = options.wide ?? true;
  let reloads = 0;
  let keyCounter = 0;
  const windowStub = {
    matchMedia: () => ({ matches: wide }),
    addEventListener: (type: string, fn: BoardPageListener) => {
      const list = windowListeners[type] ?? [];
      list.push(fn);
      windowListeners[type] = list;
    },
    crypto: { randomUUID: () => `00000000-0000-4000-8000-${String(++keyCounter).padStart(12, "0")}` },
    confirm: () => true,
    location: {
      reload: () => {
        reloads += 1;
      },
    },
  };
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const routeFetch =
    options.fetchImpl ??
    (async (url: string) => {
      if (url === "/api/board" && options.body !== undefined) {
        return { ok: true, status: 200, json: async () => options.body };
      }
      throw new Error(`unexpected fetch ${url}`);
    });
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return routeFetch(String(url), init);
  };
  const timers: Array<{ id: number; ms: number; fn: () => void }> = [];
  const timeouts: Array<{ id: number; ms: number; fn: () => void }> = [];
  let nextTimer = 1;
  const html = renderBoardPage(options.catalog ?? "catalog123");
  const run = new Function(
    "document",
    "window",
    "fetch",
    "setInterval",
    "clearInterval",
    "setTimeout",
    "clearTimeout",
    pageScriptOf(html)
  );
  run(
    documentStub,
    windowStub,
    fetchImpl,
    (fn: () => void, ms: number) => {
      const id = nextTimer++;
      timers.push({ id, ms, fn });
      return id;
    },
    (id: number) => {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
    (fn: () => void, ms: number) => {
      const id = nextTimer++;
      timeouts.push({ id, ms, fn });
      return id;
    },
    (id: number) => {
      const index = timeouts.findIndex((timer) => timer.id === id);
      if (index >= 0) timeouts.splice(index, 1);
    }
  );
  const el = (id: string) => {
    const found = documentStub.getElementById(id);
    if (!found) throw new Error(`missing #${id}`);
    return found;
  };
  const walk = (root: BoardPageEl): BoardPageEl[] => root.children.flatMap((child) => [child, ...walk(child)]);
  return {
    el,
    documentStub,
    calls,
    timers,
    timeouts,
    synthetic,
    html,
    walk,
    get reloads() {
      return reloads;
    },
    resize(toWide: boolean) {
      wide = toWide;
      const ev: BoardPageEvent = {
        target: documentStub.getElementById("sheet-wrap") ?? (documentStub as unknown as BoardPageEl),
        currentTarget: null,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {},
        stopPropagation() {},
      };
      for (const fn of [...(windowListeners["resize"] ?? [])]) fn(ev);
    },
    dispatchDocument(type: string, init: { key?: string; target?: BoardPageEl } = {}): BoardPageEvent {
      const ev: BoardPageEvent = {
        target: init.target ?? documentStub.activeElement ?? (documentStub as unknown as BoardPageEl),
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
      for (const fn of [...(documentListeners[type] ?? [])]) fn(ev);
      return ev;
    },
    async settle() {
      for (let i = 0; i < 30; i++) await Promise.resolve();
    },
    text(idOrEl: string | BoardPageEl): string {
      return (typeof idOrEl === "string" ? el(idOrEl) : idOrEl).textContent;
    },
    press(target: BoardPageEl) {
      target.emit("click");
    },
    buttons(root: BoardPageEl): BoardPageEl[] {
      return [root, ...walk(root)].filter((node) => node.tag === "button");
    },
    chooseForge(next: string) {
      const forgeSwitch = el("forge-switch");
      forgeSwitch.value = next;
      forgeSwitch.emit("change", { target: forgeSwitch });
    },
  };
}
