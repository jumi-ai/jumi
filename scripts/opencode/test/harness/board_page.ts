/**
 * Shared operator-board page test harness.
 *
 * One DOM/page-script stub for every board page test (first-screen,
 * scannable, rows, needs-person, runner state, device login, and Sol
 * sign-in), so page code touching a new element works in all of them
 * instead of silently no-oping where the id was never created.
 *
 * This superset boot supports both call styles that arrived on the two
 * branches merged for #1530:
 *
 * - HEAD style: `bootBoardPage({ wide, hash, forge, catalog, boardBody,
 *   boardHttp, fetchHandler })` boots every board id, defaults the device
 *   and Sol status routes to healthy bodies, records window listeners
 *   (so `setHash` fires `hashchange`), and returns `intervals`, `sheet`,
 *   `primary`, and `message`.
 * - Main style: `bootBoardPage({ body, fetchImpl, ids, roleValue,
 *   synthetic })` boots only the requested ids (core ids by default),
 *   uses the caller's `fetchImpl` verbatim, resolves
 *   `document.querySelector` through `synthetic`, and returns `timers`,
 *   `walk`, `buttons`, `text`, and `html`.
 *
 * When a caller mixes styles, explicit options win: `ids` beats the
 * style-derived default id list, `fetchImpl` beats `fetchHandler`, and
 * `boardBody` beats `body`.
 */
import { renderBoardPage } from "../../src/board.ts";

type BoardPageListener = (ev: {
  target?: BoardPageEl;
  key?: string;
  stopPropagation: () => void;
  preventDefault?: () => void;
}) => void;

/** Ids every board page test boots: the forge switch, sheet, and list roots. */
const BOARD_PAGE_CORE_IDS: readonly string[] = [
  "forge-switch",
  "refresh",
  "sheet-backdrop",
  "sheet-wrap",
  "sheet",
  "load-error",
  "catalog-mismatch",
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
const BOARD_PAGE_SOL_IDS: readonly string[] = [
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
 * Minimal element stub: children/text, attributes, listeners with `emit`,
 * and descendant selector matching (comma alternatives, `.class`, `#id`,
 * `tag.class`, and `[data-key="value"]`; combinators do not match).
 */
export class BoardPageEl {
  children: BoardPageEl[] = [];
  className = "";
  id = "";
  type = "";
  value = "";
  title = "";
  href = "";
  rel = "";
  target = "";
  open = false;
  hidden = false;
  disabled = false;
  checked = false;
  scrolled = false;
  tabIndex = 0;
  dataset: Record<string, string> = {};
  style: Record<string, string> = { display: "" };
  attrs: Record<string, string> = {};
  parentNode: BoardPageEl | null = null;
  private text = "";
  private listeners: Record<string, BoardPageListener[]> = {};

  constructor(readonly tag: string) {}

  get textContent(): string {
    if (this.children.length === 0) return this.text;
    return this.children.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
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

  insertBefore(node: BoardPageEl, _before: BoardPageEl | null): BoardPageEl {
    return this.appendChild(node);
  }

  removeChild(node: BoardPageEl): BoardPageEl {
    this.children = this.children.filter((child) => child !== node);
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

  emit(type: string, ev: Partial<Parameters<BoardPageListener>[0]> = {}): void {
    const event = { stopPropagation: () => {}, preventDefault: () => {}, ...ev };
    for (const fn of [...(this.listeners[type] ?? [])]) fn(event);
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

  focus(): void {}

  scrollIntoView(): void {
    this.scrolled = true;
  }
}

/** HEAD-style alias for the shared element stub. */
export const FakeEl = BoardPageEl;
export type FakeEl = BoardPageEl;

function matchesBoardPageEl(el: BoardPageEl, selector: string): boolean {
  for (const rawPart of selector.split(",")) {
    const part = rawPart.trim();
    if (part === "" || /\s/.test(part)) continue;
    const dataMatch = /^\[data-([\w-]+)="([^"]*)"\]$/.exec(part);
    if (dataMatch) {
      const key = (dataMatch[1] ?? "")
        .split("-")
        .map((piece, i) => (i === 0 ? piece : piece.charAt(0).toUpperCase() + piece.slice(1)))
        .join("");
      if (el.dataset[key] === dataMatch[2]) return true;
      continue;
    }
    const compound = /^([a-zA-Z][\w-]*)?((?:[.#][\w-]+)*)$/.exec(part);
    if (!compound) continue;
    const tag = compound[1] ?? "";
    if (tag !== "" && el.tag !== tag) continue;
    const suffixes = [...(compound[2] ?? "").matchAll(/([.#])([\w-]+)/g)];
    if (suffixes.length === 0 && tag === "") continue;
    let ok = true;
    for (const [, mark, name] of suffixes) {
      if (mark === "." && !el.className.split(/\s+/).includes(name ?? "")) ok = false;
      if (mark === "#" && el.id !== name) ok = false;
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
  /** Wide-viewport fixture: `matchMedia("(min-width: 700px)")` matches. */
  wide?: boolean;
  /** Initial `window.location.hash` (HEAD style). */
  hash?: string;
  /** Local forge for the default board body (HEAD style). */
  forge?: string;
  /** Catalog string handed to `renderBoardPage`. Defaults to `catalog123`. */
  catalog?: string;
  /** `/api/board` fixture returned by the default fetch route (HEAD style). */
  boardBody?: Record<string, unknown>;
  /** HTTP status for the default `/api/board` route (HEAD style). */
  boardHttp?: number;
  /** Route specs; returning `undefined` falls back to the healthy defaults (HEAD style). */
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
  const documentStub = {
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: (sel: string) => synthetic[sel] ?? null,
    querySelectorAll: (_sel: string) => [] as BoardPageEl[],
    activeElement: null,
    readyState: "complete",
    createElement: (tag: string) => new BoardPageEl(tag),
    createTextNode: (text: string) => {
      const node = new BoardPageEl("#text");
      node.textContent = text;
      return node;
    },
    addEventListener: (_type: string, _fn: BoardPageListener) => {},
  };
  const windowListeners: Record<string, Array<() => void>> = {};
  const windowStub = {
    matchMedia: (_query: string) => ({ matches: headStyle ? options.wide === true : true }),
    addEventListener: (type: string, fn: () => void) => {
      const list = windowListeners[type] ?? [];
      list.push(fn);
      windowListeners[type] = list;
    },
    location: { hash: options.hash ?? "" },
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000000" },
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
    const found = byId.get(id);
    if (!found) throw new Error(`missing #${id}`);
    return found;
  };
  const walk = (root: BoardPageEl): BoardPageEl[] => root.children.flatMap((child) => [child, ...walk(child)]);
  const sheet = () => el("sheet");
  return {
    el,
    byId,
    calls,
    intervals,
    timers: intervals,
    timeouts,
    synthetic,
    html,
    walk,
    sheet,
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
      for (const fn of [...(windowListeners.hashchange ?? [])]) fn();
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
