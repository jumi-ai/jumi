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
 */
import { renderBoardPage } from "../../src/board.ts";

type BoardPageListener = (ev: {
  target?: BoardPageEl;
  key?: string;
  stopPropagation: () => void;
  preventDefault?: () => void;
}) => void;

/** Ids every board page test boots: the forge switch, sheet, and list roots. */
export const BOARD_PAGE_CORE_IDS: readonly string[] = [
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

/** Elements the page starts hidden (mirrors the real board markup). */
const HIDDEN_IDS = new Set([
  "load-error",
  "catalog-mismatch",
  "stale",
  "peer-note",
  "grant",
  "grok-result",
  "codex-result",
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
  open = false;
  hidden = false;
  disabled = false;
  checked = false;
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
}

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
  const windowStub = {
    matchMedia: () => ({ matches: true }),
    addEventListener: () => {},
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000000" },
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
    const found = byId.get(id);
    if (!found) throw new Error(`missing #${id}`);
    return found;
  };
  const walk = (root: BoardPageEl): BoardPageEl[] => root.children.flatMap((child) => [child, ...walk(child)]);
  return {
    el,
    calls,
    timers,
    timeouts,
    synthetic,
    html,
    walk,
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
