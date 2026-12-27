import { describe, expect, test } from "bun:test";
import { renderBoardPage } from "../src/board.ts";

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const GRANT_TEXT = "xAI refresh grant refused; run /connect to restore Grok";

type Listener = (ev: { target?: FakeEl; key?: string; stopPropagation: () => void }) => void;

class FakeEl {
  children: FakeEl[] = [];
  className = "";
  id = "";
  type = "";
  value = "";
  href = "";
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

  focus(): void {}
  scrollIntoView(): void {
    this.scrolled = true;
  }
}

type FetchCall = { url: string; init?: RequestInit };
type Endpoint = { http: number; body: Record<string, unknown>; throw?: boolean };

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function pageScript(html: string): string {
  const start = html.indexOf("<script>");
  const end = html.lastIndexOf("</script>");
  if (start < 0 || end < 0) throw new Error("board page is missing its script");
  return html.slice(start + "<script>".length, end);
}

const attentionRow = {
  owner: "o",
  repo: "r",
  number: 7,
  kind: "review",
  reason: "review failed",
  commit: HEAD_SHA,
  kick: { effect: "Requeue review of the same commit", kick: "review failed" },
};
const dismissalRow = {
  owner: "o",
  repo: "r",
  number: 21,
  kind: "sit",
  reason: "not-labeled",
  kick: { effect: "Remove this board row only", kick: "sit-clear" },
};

function healthyCodex(): Record<string, unknown> {
  return {
    available: true,
    state: "idle",
    hasXaiRunner: true,
    hasCodexRunner: true,
    authPresent: true,
    codexAuthPresent: true,
    leased: false,
  };
}

function healthySol(): Record<string, unknown> {
  return {
    ok: true,
    target: "control",
    available: true,
    enabled: true,
    grant: { state: "saved", saved: true, pending: false, bearerPublished: true },
    attempt: { state: "idle" },
    canStart: true,
  };
}

function findAll(el: FakeEl, pred: (node: FakeEl) => boolean, out: FakeEl[] = []): FakeEl[] {
  if (pred(el)) out.push(el);
  for (const child of el.children) findAll(child, pred, out);
  return out;
}

function buttonByText(root: FakeEl, text: string): FakeEl {
  const found = findAll(root, (node) => node.tag === "button" && node.textContent === text)[0];
  if (!found) throw new Error(`missing button ${text}`);
  return found;
}

function bootBoard(
  options: {
    wide?: boolean;
    boardBody?: Record<string, unknown>;
    boardHttp?: number;
    codex?: Endpoint;
    sol?: Endpoint;
  } = {}
) {
  const byId = new Map<string, FakeEl>();
  const hiddenIds = new Set([
    "load-error",
    "catalog-mismatch",
    "stale",
    "peer-note",
    "signin-alerts",
    "grok-result",
    "codex-result",
    "sheet-wrap",
  ]);
  const ids = [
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
  for (const id of ids) {
    const el = new FakeEl("div");
    el.id = id;
    el.hidden = hiddenIds.has(id);
    if (id === "forge-switch") el.value = "gitea";
    if (id.endsWith("-role")) el.value = "worker";
    byId.set(id, el);
  }
  const documentStub = {
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: (_sel: string) => null,
    activeElement: null,
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => {
      const node = new FakeEl("#text");
      node.textContent = text;
      return node;
    },
    addEventListener: (_type: string, _fn: Listener) => {},
  };
  const windowStub = {
    matchMedia: (_query: string) => ({ matches: options.wide === true }),
    addEventListener: () => {},
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000000" },
  };
  const calls: FetchCall[] = [];
  let boardBody: Record<string, unknown> = options.boardBody ?? {
    forge: "gitea",
    catalog: "catalog123",
    in_progress: [],
    sitting: [],
    needs_kick: [attentionRow, dismissalRow],
    grant: "",
  };
  let codexSpec: Endpoint = options.codex ?? { http: 200, body: healthyCodex() };
  const solSpec: Endpoint = options.sol ?? { http: 200, body: healthySol() };
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === "/api/board") return jsonResponse(options.boardHttp ?? 200, boardBody);
    if (url.startsWith("/api/board/device-login/status")) {
      const spec = url.includes("provider=codex") ? codexSpec : { http: 200, body: healthyCodex() };
      if (spec.throw) throw new Error("network");
      return jsonResponse(spec.http, spec.body);
    }
    if (url === "/api/board/sol-signin/status") {
      if (solSpec.throw) throw new Error("network");
      return jsonResponse(solSpec.http, solSpec.body);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const timers: Array<{ id: number; ms: number; fn: () => void }> = [];
  let nextTimer = 1;
  const run = new Function(
    "document",
    "window",
    "fetch",
    "setInterval",
    "clearInterval",
    "setTimeout",
    "clearTimeout",
    pageScript(renderBoardPage("catalog123"))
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
      // Record only; bulk/Sol timers must not fire during these boots.
      void fn;
      void ms;
      return id;
    },
    (_id: number) => {}
  );
  const el = (id: string) => {
    const found = byId.get(id);
    if (!found) throw new Error(`missing #${id}`);
    return found;
  };
  return {
    calls,
    el,
    async settle() {
      for (let i = 0; i < 30; i++) await Promise.resolve();
    },
    press(target: FakeEl) {
      target.emit("click");
    },
    chooseForge(next: string) {
      const forgeSwitch = el("forge-switch");
      forgeSwitch.value = next;
      forgeSwitch.emit("change", { target: forgeSwitch });
    },
    setCodex(spec: Endpoint) {
      codexSpec = spec;
    },
    setBoardBody(body: Record<string, unknown>) {
      boardBody = body;
    },
    statusCalls(provider: "grok" | "codex") {
      return calls.filter((call) => {
        if (!call.url.startsWith("/api/board/device-login/status")) return false;
        const codex = call.url.includes("provider=codex");
        return provider === "codex" ? codex : !codex;
      });
    },
    execGroup() {
      const group = findAll(el("needs-groups"), (node) => node.dataset.group === "needs-exec-failure")[0];
      if (!group) throw new Error("missing exec-failure group");
      return group;
    },
  };
}

describe("board first screen", () => {
  test("narrow and wide: one attention row shows count and row, sign-in starts collapsed, Codex is checked once on load", async () => {
    for (const wide of [false, true]) {
      const page = bootBoard({ wide });
      await page.settle();

      expect(page.el("attention-summary").textContent).toBe("1 item needs attention on this forge.");
      const group = page.execGroup();
      expect(group.open).toBe(true);
      expect(group.textContent).toContain("o/r#7");
      expect(group.textContent).toContain("Review failed");

      // Collapsed means the panel is a closed disclosure, not geometry.
      expect(page.el("signin-panel").open).toBe(false);
      expect(page.el("signin-alerts").hidden).toBe(true);
      expect(page.el("grok-ordinal").value).toBe("");

      // Exactly one read-only Codex check on load; no Grok check is invented.
      const codexCalls = page.statusCalls("codex");
      expect(codexCalls).toHaveLength(1);
      expect(codexCalls[0]?.url).toBe("/api/board/device-login/status?ordinal=control&role=control&provider=codex");
      expect(codexCalls[0]?.init?.method).toBeUndefined();
      expect(codexCalls[0]?.init?.cache).toBe("no-store");
      expect(page.statusCalls("grok")).toHaveLength(0);

      // Header reachability: one control opens the collapsed panel.
      page.press(page.el("signin-link"));
      expect(page.el("signin-panel").open).toBe(true);
    }
  });

  test("zero attention rows says so plainly and dismissal rows do not count", async () => {
    const page = bootBoard({
      boardBody: {
        forge: "gitea",
        catalog: "catalog123",
        in_progress: [],
        sitting: [],
        needs_kick: [dismissalRow],
        grant: "",
      },
    });
    await page.settle();
    expect(page.el("attention-summary").textContent).toBe("No items need attention on this forge.");
    expect(page.el("signin-panel").open).toBe(false);
  });

  test("refused xAI grant appears above the lists with a control that reveals Grok sign-in and invents no ordinal", async () => {
    const page = bootBoard({
      boardBody: {
        forge: "gitea",
        catalog: "catalog123",
        in_progress: [],
        sitting: [],
        needs_kick: [attentionRow],
        grant: GRANT_TEXT,
      },
    });
    await page.settle();
    const alerts = page.el("signin-alerts");
    expect(alerts.hidden).toBe(false);
    expect(alerts.textContent).toContain("xAI refresh grant refused");
    page.press(buttonByText(alerts, "Show Grok sign-in"));
    expect(page.el("signin-panel").open).toBe(true);
    expect(page.el("grok").scrolled).toBe(true);
    expect(page.el("grok-ordinal").value).toBe("");
  });

  test("dead Codex login on load shows its reason, presence is not health, and the control reveals Codex sign-in", async () => {
    const page = bootBoard({
      codex: {
        http: 200,
        body: {
          ...healthyCodex(),
          state: "error",
          loginDead: true,
          loginDeadReason: "invalid_grant",
        },
      },
    });
    await page.settle();
    const alerts = page.el("signin-alerts");
    expect(alerts.hidden).toBe(false);
    expect(alerts.textContent).toContain("Codex login dead");
    expect(alerts.textContent).toContain("invalid_grant");
    expect(page.el("codex-note").textContent).toContain("invalid_grant");
    page.press(buttonByText(alerts, "Show Codex sign-in"));
    expect(page.el("signin-panel").open).toBe(true);
    expect(page.el("codex").scrolled).toBe(true);
  });

  test("manual Codex Check also surfaces a dead login and its reason", async () => {
    const page = bootBoard();
    await page.settle();
    expect(page.el("signin-alerts").hidden).toBe(true);
    page.setCodex({
      http: 200,
      body: { ...healthyCodex(), state: "error", loginDead: true, loginDeadReason: "refresh_token_reused" },
    });
    page.press(page.el("codex-check"));
    await page.settle();
    expect(page.el("codex-note").textContent).toContain("Codex login dead");
    expect(page.el("codex-note").textContent).toContain("refresh_token_reused");
    expect(page.el("signin-alerts").textContent).toContain("refresh_token_reused");
  });

  test("Sol grant requiring reauthorization shows in the first screen and reveals the Sol card", async () => {
    const page = bootBoard({
      sol: {
        http: 200,
        body: {
          ...healthySol(),
          grant: {
            state: "reauthorization_required",
            saved: true,
            pending: false,
            bearerPublished: false,
            reason: "invalid_grant",
          },
          canStart: true,
        },
      },
    });
    await page.settle();
    const alerts = page.el("signin-alerts");
    expect(alerts.hidden).toBe(false);
    expect(alerts.textContent).toContain("Sol grant: reauthorization required");
    expect(alerts.textContent).toContain("invalid_grant");
    page.press(buttonByText(alerts, "Show Sol sign-in"));
    expect(page.el("signin-panel").open).toBe(true);
    expect(page.el("sol").scrolled).toBe(true);
  });

  test("Sol status error shows in the first screen and reveals the Sol card", async () => {
    const page = bootBoard({ sol: { http: 502, body: {} } });
    await page.settle();
    const alerts = page.el("signin-alerts");
    expect(alerts.hidden).toBe(false);
    expect(alerts.textContent).toContain("Control unavailable (502)");
    page.press(buttonByText(alerts, "Show Sol sign-in"));
    expect(page.el("signin-panel").open).toBe(true);
    expect(page.el("sol").scrolled).toBe(true);
  });

  test("GitHub forge view offers no local sign-in alerts or panel", async () => {
    const page = bootBoard({
      boardBody: {
        forge: "github",
        catalog: "catalog123",
        in_progress: [],
        sitting: [],
        needs_kick: [],
        grant: GRANT_TEXT,
      },
      codex: {
        http: 200,
        body: { ...healthyCodex(), state: "error", loginDead: true, loginDeadReason: "invalid_grant" },
      },
    });
    await page.settle();
    expect(page.el("signin-alerts").hidden).toBe(true);
    expect(page.el("signin-alerts").textContent).toBe("");
    expect(page.el("signin-panel").style.display).toBe("none");
    expect(page.el("grok").style.display).toBe("none");
    expect(page.el("codex").style.display).toBe("none");
    expect(page.el("sol").style.display).toBe("none");
  });

  test("failed first load does not leave the attention summary on its loading text", async () => {
    const page = bootBoard({ boardHttp: 503 });
    await page.settle();
    expect(page.el("attention-summary").textContent).toBe("Attention count unavailable until fresh board data loads.");
    expect(page.el("load-error").hidden).toBe(false);
    expect(page.el("signin-panel").open).toBe(false);
  });

  test("healthy page text shows no catalog hash or implementation sentences, work precedes sign-in, mismatch banner stays", () => {
    const html = renderBoardPage("deadbeefcafe1234");
    const visible = html.slice(0, html.indexOf("<script>"));
    expect(visible).not.toContain("catalog deadbeef");
    expect(visible).not.toContain('id="catalog"');
    expect(visible).not.toContain("Runner sign-in lives here");
    expect(visible).not.toContain("Effects and access rules are unchanged");
    expect(visible).not.toContain("No exec into the pod");
    expect(visible).not.toContain("Long-running per-ordinal");
    expect(visible).not.toContain("Jumi adaptation");
    expect(visible).not.toContain("preserving control's host ID");
    expect(visible).toContain('id="catalog-mismatch"');
    expect(visible).toContain("Board updated — refresh to get the latest kick list.");
    expect(visible).toContain('<details id="signin-panel"');
    expect(visible).not.toContain('<details id="signin-panel" open');
    const summaryAt = visible.indexOf('id="attention-summary"');
    const panelAt = visible.indexOf('id="signin-panel"');
    const grokAt = visible.indexOf('id="grok"');
    expect(summaryAt).toBeGreaterThan(-1);
    expect(summaryAt).toBeLessThan(panelAt);
    expect(panelAt).toBeLessThan(grokAt);
  });
});
