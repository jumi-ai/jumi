/**
 * Shared operator-board page test harness.
 *
 * One DOM/page-script stub for every board page test (first-screen,
 * confirmation, scannable, rows, needs-person, runner state, device
 * login, and Sol sign-in), so page code touching a new element works in
 * all of them instead of silently no-oping where the id was never created.
 * (The Sol partial-script test shares `BoardPageEl` but keeps its own thin
 * boot, because it boots only `BOARD_SOL_SIGNIN_SCRIPT` with
 * `state`/`render` stubs rather than the full page.) Each full-page test
 * passes only its `/api/board` fixture (or a custom `fetchImpl` for tests
 * that also drive kick/device-login endpoints) and any synthetic element
 * the page script looks up by selector, such as the bulk-requeue
 * `[data-group="needs-exec-failure"]` details element.
 *
 * This superset boot supports both call styles that arrived with #1530
 * (first screen) and #1536 (confirmation):
 *
 * - First-screen style: `bootBoardPage({ wide, hash, forge, catalog,
 *   boardBody, boardHttp, fetchHandler })` boots every board id, defaults
 *   the device and Sol status routes to healthy bodies, records window
 *   listeners (so `setHash` fires `hashchange`), and returns `intervals`,
 *   `byId`, `sheet`, `primary`, and `message`.
 * - Confirmation/main style: `bootBoardPage({ body, fetchImpl, ids,
 *   roleValue, synthetic })` boots only the requested ids (core ids by
 *   default), uses the caller's `fetchImpl` verbatim, resolves
 *   `document.querySelector` through `synthetic` first, and returns
 *   `timers`, `walk`, `buttons`, `text`, and `html`.
 *
 * When a caller mixes styles, explicit options win: `ids` beats the
 * style-derived default id list, `fetchImpl` beats `fetchHandler`, and
 * `boardBody` beats `body`. The stub mirrors the browser behaviour the
 * page flows rely on: events bubble (and honour `stopPropagation`),
 * `focus()` tracks `document.activeElement` through `ownerDocument`,
 * `getElementById` walks elements the page created (not just the booted
 * roots), selectors support descendant chains and tag+attribute
 * compounds, and the window stub carries a mutable wide/narrow
 * `matchMedia`, resize and hashchange listeners, `location.hash` and
 * counted `location.reload`, `confirm`, and unique idempotency keys.
 * `wide` starts narrow for a first-screen-style call that omits it and
 * wide otherwise; `resize(toWide)` flips it and fires resize listeners.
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
const BOARD_PAGE_DEVICE_IDS: readonly string[] = [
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
const BOARD_PAGE_REPAIR_IDS: readonly string[] = ["repair-recovery", "repair-note"];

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

/** First-screen ids (attention summary, collapsed sign-in panel, header link). */
const BOARD_PAGE_FIRST_SCREEN_IDS: readonly string[] = [
  "signin-alerts",
  "signin-link",
  "signin-panel",
  "attention-summary",
];

/** Every id the served page can look up. */
const BOARD_PAGE_IDS: readonly string[] = [
  ...BOARD_PAGE_CORE_IDS,
  ...BOARD_PAGE_FIRST_SCREEN_IDS,
  ...BOARD_PAGE_REPAIR_IDS,
  ...BOARD_PAGE_DEVICE_IDS,
  ...BOARD_PAGE_SOL_IDS,
];

/** Elements the page starts hidden (mirrors the real board markup). */
const HIDDEN_IDS = new Set([
  "load-error",
  "catalog-mismatch",
  "stale",
  "peer-note",
  "grant",
  "signin-alerts",
  "grok-result",
  "codex-result",
  "sol-result",
  "sheet-wrap",
]);

/**
 * Minimal element stub: children/text, attributes, bubbling listeners
 * (`dispatch`, with `emit` kept as the local-call spelling), focus
 * tracking through `ownerDocument.activeElement`, `scrollIntoView`
 * recording `scrolled`, and selector matching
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
  scrolled = false;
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

  scrollIntoView(): void {
    this.scrolled = true;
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

/** HEAD-style alias for the shared element stub. */
export const FakeEl = BoardPageEl;
export type FakeEl = BoardPageEl;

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
function pageScriptOf(html: string): string {
  const start = html.indexOf("<script>");
  const end = html.lastIndexOf("</script>");
  if (start < 0 || end < 0) throw new Error("board page is missing its script");
  return html.slice(start + "<script>".length, end);
}

/** HEAD-style alias for `pageScriptOf`. */
export const pageScript = pageScriptOf;

export type FetchCall = { url: string; init?: RequestInit };

export type Endpoint = { http: number; body: unknown; throw?: boolean };

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

export interface BootBoardPageOptions {
  /** `/api/board` fixture returned by the default fetch route (main style). */
  body?: Record<string, unknown>;
  /** Custom fetch routing for tests that drive more than `/api/board` (main style). */
  fetchImpl?: (url: string, init?: RequestInit) => Promise<unknown>;
  /** Element ids to create up front. Defaults by call style (see header). */
  ids?: readonly string[];
  /** Initial value for ids ending in `-role`, when the test boots sign-in cards. */
  roleValue?: string;
  /** Synthetic elements `document.querySelector` can find, keyed by selector. */
  synthetic?: (create: (tag: string) => BoardPageEl) => Record<string, BoardPageEl>;
  /**
   * Wide-viewport fixture: `matchMedia("(min-width: 700px)")` matches.
   * A first-screen-style call omitting it starts narrow; a main-style call
   * omitting it starts wide. `resize(toWide)` flips it later.
   */
  wide?: boolean;
  /** Initial `window.location.hash` (first-screen style). */
  hash?: string;
  /** Local forge for the default board body (first-screen style). */
  forge?: string;
  /** Catalog string handed to `renderBoardPage`. Defaults to `catalog123`. */
  catalog?: string;
  /** `/api/board` fixture returned by the default fetch route (first-screen style). */
  boardBody?: Record<string, unknown>;
  /** HTTP status for the default `/api/board` route (first-screen style). */
  boardHttp?: number;
  /** Route specs; returning `undefined` falls back to the healthy defaults (first-screen style). */
  fetchHandler?: (url: string, init?: RequestInit) => Endpoint | undefined;
}

/**
 * Boot the full board page script against stub elements and a stub fetch.
 * Intervals are captured (never fired) in `timers`/`intervals`; timeouts
 * are captured and never fired. Calls are recorded in `calls` before
 * routing.
 */
export function bootBoardPage(options: BootBoardPageOptions = {}) {
  const headStyle =
    options.wide !== undefined ||
    options.hash !== undefined ||
    options.forge !== undefined ||
    options.boardBody !== undefined ||
    options.boardHttp !== undefined ||
    options.fetchHandler !== undefined;
  const ids =
    options.ids ??
    (headStyle || (options.body === undefined && options.fetchImpl === undefined && options.synthetic === undefined)
      ? BOARD_PAGE_IDS
      : BOARD_PAGE_CORE_IDS);
  const byId = new Map<string, BoardPageEl>();
  for (const id of ids) {
    const el = new BoardPageEl("div");
    el.id = id;
    el.hidden = HIDDEN_IDS.has(id);
    if (id === "forge-switch") el.value = "gitea";
    if (id.endsWith("-role")) el.value = options.roleValue ?? "worker";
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
  // First-screen-style calls start narrow unless `wide` is set; main-style
  // calls (no first-screen-only option) start wide. `resize` flips this.
  let wide = headStyle ? options.wide === true : true;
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
      hash: options.hash ?? "",
      reload: () => {
        reloads += 1;
      },
    },
  };
  const calls: FetchCall[] = [];
  const catalog = options.catalog ?? "catalog123";
  const boardBody: Record<string, unknown> = options.boardBody ??
    options.body ?? {
      forge: options.forge ?? "gitea",
      catalog,
      in_progress: [],
      sitting: [],
      needs_kick: [],
      grant: "",
    };
  const defaultRoute = (url: string): Endpoint | undefined => {
    if (url === "/api/board") return { http: options.boardHttp ?? 200, body: boardBody };
    if (url.startsWith("/api/board/device-login/status")) {
      return {
        http: 200,
        body: {
          available: true,
          state: "idle",
          hasXaiRunner: true,
          hasCodexRunner: true,
          authPresent: false,
          codexAuthPresent: false,
          leased: false,
        },
      };
    }
    if (url === "/api/board/sol-signin/status") {
      return {
        http: 200,
        body: {
          ok: true,
          target: "control",
          available: true,
          enabled: true,
          grant: { state: "saved", saved: true, pending: false, bearerPublished: true },
          attempt: { state: "idle" },
          canStart: true,
        },
      };
    }
    return undefined;
  };
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (options.fetchImpl) return options.fetchImpl(String(url), init);
    const spec =
      (options.fetchHandler ? options.fetchHandler(String(url), init) : undefined) ?? defaultRoute(String(url));
    if (!spec) throw new Error(`unexpected fetch ${url}`);
    if (spec.throw) throw new Error("network");
    return jsonResponse(spec.http, spec.body);
  };
  const intervals: Array<{ id: number; ms: number; fn: () => void }> = [];
  const timeouts: Array<{ id: number; ms: number; fn: () => void }> = [];
  let nextTimer = 1;
  const html = renderBoardPage(catalog);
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
      intervals.push({ id, ms, fn });
      return id;
    },
    (id: number) => {
      const index = intervals.findIndex((timer) => timer.id === id);
      if (index >= 0) intervals.splice(index, 1);
    },
    (fn: () => void, ms: number) => {
      const id = nextTimer++;
      // Record only; page timers must not fire unless a suite fires them.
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
  const sheet = () => el("sheet");
  return {
    el,
    byId,
    documentStub,
    calls,
    intervals,
    timers: intervals,
    timeouts,
    synthetic,
    html,
    walk,
    sheet,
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
    setHash(hash: string) {
      windowStub.location.hash = hash;
      for (const fn of [...(windowListeners.hashchange ?? [])]) fn({ stopPropagation: () => {} });
    },
    chooseForge(next: string) {
      const forgeSwitch = el("forge-switch");
      forgeSwitch.value = next;
      forgeSwitch.emit("change", { target: forgeSwitch });
    },
    primary() {
      const button = sheet().querySelector("button.primary");
      if (!button) throw new Error("confirm sheet has no primary button");
      return button;
    },
    message() {
      const subs = sheet().children.filter((child) => child.className === "sub");
      const msg = subs[subs.length - 1];
      if (!msg) throw new Error("confirm sheet has no message");
      return msg;
    },
  };
}
