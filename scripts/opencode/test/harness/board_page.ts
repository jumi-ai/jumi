/**
 * Shared fake-DOM boot for the served operator board page.
 *
 * One element-id list and one `FakeEl` for every board page suite
 * (first-screen, device-login, Sol sign-in, rows, runner state, needs-person), so page code touching a new
 * element works in all of them instead of silently no-oping where the id
 * was never created. Suites supply mutable route specs through
 * `fetchHandler`; returning `undefined` falls back to the harness defaults
 * (board body, healthy device-login status, healthy Sol status).
 */
import { renderBoardPage } from "../../src/board.ts";

type Listener = (ev: { target?: FakeEl; key?: string; stopPropagation: () => void }) => void;

export class FakeEl {
  children: FakeEl[] = [];
  className = "";
  id = "";
  type = "";
  value = "";
  href = "";
  rel = "";
  target = "";
  tabIndex = 0;
  title = "";
  hidden = false;
  disabled = false;
  open = false;
  checked = false;
  scrolled = false;
  dataset: Record<string, string> = {};
  style: { display: string } = { display: "" };
  private text = "";
  private listeners: Record<string, Listener[]> = {};

  constructor(readonly tag: string) {}

  get textContent(): string {
    if (this.children.length === 0) return this.text;
    return this.children.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    this.children = [];
    this.text = value == null ? "" : String(value);
  }

  appendChild(node: FakeEl): FakeEl {
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  insertBefore(node: FakeEl, _before: FakeEl | null): FakeEl {
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  removeChild(node: FakeEl): FakeEl {
    this.children = this.children.filter((child) => child !== node);
    return node;
  }

  parentNode: FakeEl | null = null;
  firstChild: FakeEl | null = null;

  setAttribute(_name: string, _value: string): void {}

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners[type] ?? [];
    list.push(fn);
    this.listeners[type] = list;
  }

  emit(type: string, ev: Partial<Parameters<Listener>[0]> = {}): void {
    const event = { stopPropagation: () => {}, ...ev };
    for (const fn of [...(this.listeners[type] ?? [])]) fn(event);
  }

  querySelector(sel: string): FakeEl | null {
    for (const child of this.children) {
      const classes = child.className.split(/\s+/);
      if (
        child.tag === "button" &&
        sel.includes("button") &&
        (sel.includes("primary") ? classes.includes("primary") : true)
      ) {
        if (!sel.includes("primary") || classes.includes("primary")) return child;
      }
      const found = child.querySelector(sel);
      if (found) return found;
    }
    return null;
  }

  querySelectorAll(_sel: string): FakeEl[] {
    return [];
  }

  focus(): void {}
  scrollIntoView(): void {
    this.scrolled = true;
  }
}

export type FetchCall = { url: string; init?: RequestInit };

export type Endpoint = { http: number; body: unknown; throw?: boolean };

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

export function pageScript(html: string): string {
  const start = html.indexOf("<script>");
  const end = html.lastIndexOf("</script>");
  if (start < 0 || end < 0) throw new Error("board page is missing its script");
  return html.slice(start + "<script>".length, end);
}

const BOARD_PAGE_IDS = [
  "forge-switch",
  "refresh",
  "repair-recovery",
  "repair-note",
  "sheet-backdrop",
  "sheet-wrap",
  "sheet",
  "load-error",
  "catalog-mismatch",
  "stale",
  "peer-note",
  "grant",
  "signin-alerts",
  "signin-link",
  "signin-panel",
  "attention-summary",
  "inspector",
  "inprogress",
  "sitting",
  "needs-groups",
  "run-counts",
  "run-lists",
  "waiting-groups",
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

const BOARD_PAGE_HIDDEN_IDS = new Set([
  "load-error",
  "catalog-mismatch",
  "stale",
  "peer-note",
  "grant",
  "signin-alerts",
  "grok-result",
  "codex-result",
  "sheet-wrap",
]);

export interface BootBoardPageOptions {
  wide?: boolean;
  hash?: string;
  forge?: string;
  catalog?: string;
  boardBody?: Record<string, unknown>;
  boardHttp?: number;
  fetchHandler?: (url: string, init?: RequestInit) => Endpoint | undefined;
}

export function bootBoardPage(options: BootBoardPageOptions = {}) {
  const byId = new Map<string, FakeEl>();
  for (const id of BOARD_PAGE_IDS) {
    const el = new FakeEl("div");
    el.id = id;
    el.hidden = BOARD_PAGE_HIDDEN_IDS.has(id);
    if (id === "forge-switch") el.value = "gitea";
    if (id.endsWith("-role")) el.value = "worker";
    byId.set(id, el);
  }
  const documentStub = {
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: (_sel: string) => null,
    querySelectorAll: (_sel: string) => [],
    activeElement: null,
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => {
      const node = new FakeEl("#text");
      node.textContent = text;
      return node;
    },
    addEventListener: (_type: string, _fn: Listener) => {},
  };
  const windowListeners: Record<string, Array<() => void>> = {};
  const windowStub = {
    matchMedia: (_query: string) => ({ matches: options.wide === true }),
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
  const boardBody: Record<string, unknown> = options.boardBody ?? {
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
    calls.push({ url, init });
    const spec = (options.fetchHandler ? options.fetchHandler(url, init) : undefined) ?? defaultRoute(url);
    if (!spec) throw new Error(`unexpected fetch ${url}`);
    if (spec.throw) throw new Error("network");
    return jsonResponse(spec.http, spec.body);
  };
  const intervals: Array<{ id: number; ms: number; fn: () => void }> = [];
  const timeouts: Array<{ id: number; ms: number; fn: () => void }> = [];
  let nextTimer = 1;
  const run = new Function(
    "document",
    "window",
    "fetch",
    "setInterval",
    "clearInterval",
    "setTimeout",
    "clearTimeout",
    pageScript(renderBoardPage(catalog))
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
  const sheet = () => el("sheet");
  return {
    calls,
    el,
    byId,
    intervals,
    timeouts,
    sheet,
    async settle() {
      for (let i = 0; i < 30; i++) await Promise.resolve();
    },
    press(target: FakeEl) {
      target.emit("click");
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
