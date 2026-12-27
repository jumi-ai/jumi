import { describe, expect, test } from "bun:test";
import { renderBoardPage } from "../src/board.ts";
import { bootBoardPage, type Endpoint, FakeEl } from "./harness/board_page.ts";

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const GRANT_TEXT = "xAI refresh grant refused; run /connect to restore Grok";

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
    hash?: string;
    boardBody?: Record<string, unknown>;
    boardHttp?: number;
    codex?: Endpoint;
    grok?: Endpoint;
    sol?: Endpoint;
  } = {}
) {
  let codexSpec: Endpoint = options.codex ?? { http: 200, body: healthyCodex() };
  let grokSpec: Endpoint = options.grok ?? { http: 200, body: healthyCodex() };
  let solSpec: Endpoint = options.sol ?? { http: 200, body: healthySol() };
  const page = bootBoardPage({
    wide: options.wide,
    hash: options.hash,
    boardHttp: options.boardHttp,
    boardBody: options.boardBody ?? {
      forge: "gitea",
      catalog: "catalog123",
      in_progress: [],
      sitting: [],
      needs_kick: [attentionRow, dismissalRow],
      grant: "",
    },
    fetchHandler(url) {
      if (url.startsWith("/api/board/device-login/status")) {
        return url.includes("provider=codex") ? codexSpec : grokSpec;
      }
      if (url === "/api/board/sol-signin/status") return solSpec;
      if (url === "/api/board/sol-signin/start") {
        return {
          http: 200,
          body: {
            ok: true,
            target: "control",
            state: "waiting",
            url: "https://auth.openai.com/api/accounts/authorize?state=s1",
            redirectUri: "http://127.0.0.1:51000/auth/callback",
            expiresAt: Date.now() + 600_000,
          },
        };
      }
      if (url === "/api/board/sol-signin/finish") return { http: 202, body: { ok: true, state: "finishing" } };
      return undefined;
    },
  });
  return {
    ...page,
    setCodex(spec: Endpoint) {
      codexSpec = spec;
    },
    setGrok(spec: Endpoint) {
      grokSpec = spec;
    },
    setSol(spec: Endpoint) {
      solSpec = spec;
    },
    solPollPending() {
      return page.timeouts.some((timer) => timer.ms === 4000);
    },
    async fireSolPoll() {
      const timer = page.timeouts.find((candidate) => candidate.ms === 4000);
      if (!timer) throw new Error("missing Sol poll timer");
      timer.fn();
      await page.settle();
    },
    statusCalls(provider: "grok" | "codex") {
      return page.calls.filter((call) => {
        if (!call.url.startsWith("/api/board/device-login/status")) return false;
        const codex = call.url.includes("provider=codex");
        return provider === "codex" ? codex : !codex;
      });
    },
    execGroup() {
      const group = findAll(page.el("needs-groups"), (node) => node.dataset.group === "needs-exec-failure")[0];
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

  test("selected peer forge with a failed lookup shows the attention count as unavailable, not zero", async () => {
    const page = bootBoard({
      boardBody: {
        forge: "gitea",
        catalog: "catalog123",
        in_progress: [],
        sitting: [],
        needs_kick: [attentionRow],
        grant: "",
        peers: { github: { forge: "github", available: false } },
      },
    });
    await page.settle();
    expect(page.el("attention-summary").textContent).toBe("1 item needs attention on this forge.");
    page.chooseForge("github");
    await page.settle();
    expect(page.el("attention-summary").textContent).toBe(
      "Attention count unavailable: the github peer is unreachable."
    );
    // The board's forge-switch render hides every local sign-in section.
    expect(page.el("grok").style.display).toBe("none");
    expect(page.el("codex").style.display).toBe("none");
    expect(page.el("sol").style.display).toBe("none");
    page.chooseForge("gitea");
    await page.settle();
    expect(page.el("attention-summary").textContent).toBe("1 item needs attention on this forge.");
    expect(page.el("grok").style.display).toBe("");
    expect(page.el("codex").style.display).toBe("");
    expect(page.el("sol").style.display).toBe("");
  });

  test("selected peer forge with no peer entry shows the attention count as unavailable, not zero", async () => {
    const page = bootBoard({
      boardBody: {
        forge: "gitea",
        catalog: "catalog123",
        in_progress: [],
        sitting: [],
        needs_kick: [attentionRow],
        grant: "",
      },
    });
    await page.settle();
    page.chooseForge("github");
    await page.settle();
    expect(page.el("attention-summary").textContent).toBe(
      "Attention count unavailable: the github peer is unreachable."
    );
    expect(page.el("needs-groups").textContent).toContain("counts unknown");
    expect(page.el("needs-groups").textContent).not.toContain("(0)");
  });

  test("selected peer forge that answered empty still says no items need attention", async () => {
    const page = bootBoard({
      boardBody: {
        forge: "gitea",
        catalog: "catalog123",
        in_progress: [],
        sitting: [],
        needs_kick: [],
        grant: "",
        peers: {
          github: { forge: "github", available: true, in_progress: [], needs_kick: [], sitting: [] },
        },
      },
    });
    await page.settle();
    page.chooseForge("github");
    await page.settle();
    expect(page.el("attention-summary").textContent).toBe("No items need attention on this forge.");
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

  test("Grok Check on control does not report control's Codex loginDead as a Grok alert", async () => {
    // Control's status carries loginDead (its Codex flag) with no provider
    // tag and hasXaiRunner false. Typing control into the Grok card must
    // show only the Grok unavailable note, never a Grok dead-login alert.
    const page = bootBoard({
      grok: {
        http: 200,
        body: {
          available: true,
          state: "signed-in",
          hasXaiRunner: false,
          hasCodexRunner: true,
          authPresent: true,
          codexAuthPresent: true,
          leased: false,
          loginDead: true,
          loginDeadReason: "refresh_token_reused",
        },
      },
    });
    await page.settle();
    expect(page.el("signin-alerts").hidden).toBe(true);
    page.el("grok-role").value = "control";
    page.el("grok-ordinal").value = "control";
    page.press(page.el("grok-check"));
    await page.settle();
    const grokCalls = page.statusCalls("grok");
    expect(grokCalls).toHaveLength(1);
    expect(grokCalls[0]?.url).toBe("/api/board/device-login/status?ordinal=control&role=control");
    const alerts = page.el("signin-alerts");
    expect(alerts.hidden).toBe(true);
    expect(alerts.textContent).not.toContain("login dead");
    expect(alerts.textContent).not.toContain("refresh_token_reused");
    expect(page.el("grok-note").textContent).toContain("Grok sign-in is unavailable on this ordinal");
    expect(page.el("grok-note").textContent).not.toContain("login dead");
    expect(page.el("grok-start").style.display).toBe("none");

    // The same flag on the Codex mount still surfaces: suppression here is
    // the Grok/no-runner case, not the dead-login alert itself.
    page.setCodex({
      http: 200,
      body: { ...healthyCodex(), state: "error", loginDead: true, loginDeadReason: "refresh_token_reused" },
    });
    page.press(page.el("codex-check"));
    await page.settle();
    expect(page.el("signin-alerts").hidden).toBe(false);
    expect(page.el("signin-alerts").textContent).toContain("Codex login dead");
    expect(page.el("signin-alerts").textContent).toContain("refresh_token_reused");
    expect(page.el("signin-alerts").textContent).not.toContain("Grok login dead");
  });

  test("dead Codex flag is suppressed only while waiting; signed-in still reporting it shows the alert", async () => {
    const waiting = bootBoard({
      codex: {
        http: 200,
        body: { ...healthyCodex(), state: "waiting", loginDead: true, loginDeadReason: "invalid_grant" },
      },
    });
    await waiting.settle();
    expect(waiting.el("signin-alerts").hidden).toBe(true);
    expect(waiting.el("signin-alerts").textContent).not.toContain("login dead");
    expect(waiting.el("codex-note").textContent).not.toContain("login dead");

    // Control's device-login state stays signed-in after a completed login,
    // so a dead flag reported with signed-in is the current grant. Credential
    // presence must not be presented as health instead of the reason.
    const sticky = bootBoard({
      codex: {
        http: 200,
        body: {
          ...healthyCodex(),
          state: "signed-in",
          loginDead: true,
          loginDeadReason: "refresh_token_reused",
        },
      },
    });
    await sticky.settle();
    const stickyAlerts = sticky.el("signin-alerts");
    expect(stickyAlerts.hidden).toBe(false);
    expect(stickyAlerts.textContent).toContain("Codex login dead");
    expect(stickyAlerts.textContent).toContain("refresh_token_reused");
    expect(sticky.el("codex-note").textContent).toContain("refresh_token_reused");
    expect(sticky.el("codex-note").textContent).not.toContain("Control already has a Codex sign-in.");
    sticky.press(buttonByText(stickyAlerts, "Show Codex sign-in"));
    expect(sticky.el("signin-panel").open).toBe(true);
    expect(sticky.el("codex").scrolled).toBe(true);

    // A fresh signed-in with no dead flag (control clears the stale flag when
    // the refresh token rotates) stays quiet.
    const page = bootBoard({
      codex: {
        http: 200,
        body: { ...healthyCodex(), state: "error", loginDead: true, loginDeadReason: "invalid_grant" },
      },
    });
    await page.settle();
    expect(page.el("signin-alerts").textContent).toContain("Codex login dead");
    page.setCodex({
      http: 200,
      body: { ...healthyCodex(), state: "signed-in" },
    });
    page.press(page.el("codex-check"));
    await page.settle();
    expect(page.el("signin-alerts").hidden).toBe(true);
    expect(page.el("signin-alerts").textContent).not.toContain("login dead");
    expect(page.el("codex-note").textContent).not.toContain("login dead");
  });

  test("failed Codex status lookup keeps the dead-login alert; only a successful status clears it", async () => {
    const dead = {
      http: 200,
      body: { ...healthyCodex(), state: "error", loginDead: true, loginDeadReason: "invalid_grant" },
    };
    const page = bootBoard({ codex: dead });
    await page.settle();
    expect(page.el("signin-alerts").textContent).toContain("Codex login dead");
    expect(page.el("signin-alerts").textContent).toContain("invalid_grant");
    // A 502 from the control hop is a failed lookup, not health: the last
    // known dead-login alert and its reason stay on the first screen.
    page.setCodex({ http: 502, body: {} });
    page.press(page.el("codex-check"));
    await page.settle();
    const alerts = page.el("signin-alerts");
    expect(alerts.hidden).toBe(false);
    expect(alerts.textContent).toContain("Codex login dead");
    expect(alerts.textContent).toContain("invalid_grant");
    expect(page.el("codex-note").textContent).toContain("Ordinal unavailable (502)");
    // A thrown fetch takes the same unavailable path and also keeps it.
    page.setCodex({ http: 200, body: healthyCodex(), throw: true });
    page.press(page.el("codex-check"));
    await page.settle();
    expect(page.el("signin-alerts").hidden).toBe(false);
    expect(page.el("signin-alerts").textContent).toContain("invalid_grant");
    expect(page.el("codex-note").textContent).toContain("Ordinal unavailable.");
    // Only a successful status reporting no dead login clears the alert.
    page.setCodex({ http: 200, body: { ...healthyCodex(), state: "signed-in" } });
    page.press(page.el("codex-check"));
    await page.settle();
    expect(page.el("signin-alerts").hidden).toBe(true);
    expect(page.el("signin-alerts").textContent).not.toContain("login dead");
  });

  test("Codex status lookup failure on page load shows status unavailable instead of reading healthy", async () => {
    for (const codex of [
      { http: 502, body: {} },
      { http: 200, body: healthyCodex(), throw: true },
    ] as Endpoint[]) {
      const page = bootBoard({ codex });
      await page.settle();
      const alerts = page.el("signin-alerts");
      expect(alerts.hidden).toBe(false);
      expect(alerts.textContent).toContain("Codex status unavailable");
      expect(alerts.textContent).not.toContain("login dead");
      page.press(buttonByText(alerts, "Show Codex sign-in"));
      expect(page.el("signin-panel").open).toBe(true);
      expect(page.el("codex").scrolled).toBe(true);
    }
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

  test("completing the Sol reauthorization clears the first-screen alert on the confirming recheck", async () => {
    const reauthGrant = {
      state: "reauthorization_required",
      saved: true,
      pending: false,
      bearerPublished: false,
      reason: "invalid_grant",
    };
    const page = bootBoard({
      sol: { http: 200, body: { ...healthySol(), grant: reauthGrant, canStart: true } },
    });
    await page.settle();
    const alerts = page.el("signin-alerts");
    expect(alerts.hidden).toBe(false);
    expect(alerts.textContent).toContain("Sol grant: reauthorization required");
    expect(page.el("sol-grant-state").textContent).toContain("reauthorization required");

    page.press(buttonByText(alerts, "Show Sol sign-in"));
    expect(page.el("signin-panel").open).toBe(true);
    page.press(page.el("sol-start"));
    page.press(page.primary());
    await page.settle();
    expect(page.el("sol-result").hidden).toBe(false);

    page.setSol({
      http: 200,
      body: { ...healthySol(), grant: reauthGrant, attempt: { state: "finishing" }, canStart: false },
    });
    const callback = "http://127.0.0.1:51000/auth/callback?code=secret&state=s1";
    page.el("sol-callback").value = callback;
    page.press(page.el("sol-submit"));
    await page.settle();
    const finishCall = page.calls.find((call) => call.url === "/api/board/sol-signin/finish");
    expect(finishCall?.init?.method).toBe("POST");
    expect(JSON.parse(String(finishCall?.init?.body))).toEqual({ url: callback });

    // The first saved report still carries the stale reauthorization (control
    // has not reconsidered the old grant yet): the alert stays next to
    // "Sign-in: saved", and one confirming recheck is queued instead of
    // stranding both until a full reload.
    page.setSol({
      http: 200,
      body: { ...healthySol(), grant: reauthGrant, attempt: { state: "saved" }, canStart: true },
    });
    await page.fireSolPoll();
    expect(page.el("sol-state").textContent).toBe("Sign-in: saved");
    expect(page.el("sol-grant-state").textContent).toContain("reauthorization required");
    expect(alerts.hidden).toBe(false);
    expect(page.solPollPending()).toBe(true);

    // The confirming recheck reads the healthy grant: alert and card clear
    // together and polling stops.
    page.setSol({ http: 200, body: { ...healthySol(), attempt: { state: "saved" } } });
    await page.fireSolPoll();
    expect(page.el("sol-state").textContent).toBe("Sign-in: saved");
    expect(page.el("sol-grant-state").textContent).toBe("Sol grant: saved");
    expect(alerts.hidden).toBe(true);
    expect(alerts.textContent).not.toContain("reauthorization required");
    expect(page.solPollPending()).toBe(false);
  });

  test("Sol control unavailable alert clears when the queued recheck finds control back", async () => {
    const page = bootBoard({ sol: { http: 502, body: {} } });
    await page.settle();
    const alerts = page.el("signin-alerts");
    expect(alerts.hidden).toBe(false);
    expect(alerts.textContent).toContain("Control unavailable (502)");
    expect(page.el("sol-start").style.display).toBe("none");
    expect(page.solPollPending()).toBe(true);

    page.setSol({ http: 200, body: healthySol() });
    await page.fireSolPoll();
    expect(alerts.hidden).toBe(true);
    expect(alerts.textContent).not.toContain("Control unavailable");
    expect(page.el("sol-grant-state").textContent).toBe("Sol grant: saved");
    expect(page.el("sol-start").style.display).toBe("");
    expect(page.solPollPending()).toBe(false);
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
    expect(page.el("signin-link").style.display).toBe("none");
    expect(page.el("grok").style.display).toBe("none");
    expect(page.el("codex").style.display).toBe("none");
    expect(page.el("sol").style.display).toBe("none");
    // The hidden header link must not open the panel on the GitHub view.
    page.press(page.el("signin-link"));
    expect(page.el("signin-panel").open).toBe(false);
    expect(page.el("signin-panel").style.display).toBe("none");
  });

  test("runner-state sign-in links open the collapsed panel at the matching card", async () => {
    const now = Date.now();
    const knownState = (cooldowns: unknown[]) => ({
      known: true,
      available: true,
      status: "known",
      cooldowns,
      quotaResets: [],
      githubRateLimitWaits: { count: 0 },
      githubAppWarnings: [],
      githubAppSubscriptions: { status: "clean", warnings: [] },
    });
    const page = bootBoard({
      boardBody: {
        forge: "gitea",
        catalog: "catalog123",
        in_progress: [],
        sitting: [],
        needs_kick: [],
        grant: "",
        runnerState: knownState([
          { role: "engine", runner: "opencode", reason: "credit", source: "default", untilMs: now + 3_600_000 },
          { role: "worker", runner: "codex", reason: "auth", source: "credential", untilMs: now + 600_000 },
        ]),
        signInAnchors: { opencode: "#grok", codex: "#codex" },
        peers: {
          github: {
            available: true,
            forge: "github",
            in_progress: [],
            needs_kick: [],
            sitting: [],
            runnerState: knownState([
              { role: "worker", runner: "codex", reason: "auth", source: "credential", untilMs: now + 600_000 },
            ]),
          },
        },
      },
    });
    await page.settle();
    expect(page.el("signin-panel").open).toBe(false);
    // Peer cooldowns offer no local sign-in link; the two local ones do.
    const links = findAll(page.el("run-lists"), (node) => node.tag === "a" && node.textContent === "Runner sign-in");
    expect(links.map((link) => link.href)).toEqual(["#grok", "#codex"]);
    page.press(links[0]!);
    expect(page.el("signin-panel").open).toBe(true);
    expect(page.el("grok").scrolled).toBe(true);
    page.el("signin-panel").open = false;
    page.press(links[1]!);
    expect(page.el("signin-panel").open).toBe(true);
    expect(page.el("codex").scrolled).toBe(true);
  });

  test("sign-in hash targets open the panel on load and on hashchange, other hashes do not", async () => {
    const page = bootBoard({ hash: "#codex" });
    await page.settle();
    expect(page.el("signin-panel").open).toBe(true);
    expect(page.el("codex").scrolled).toBe(true);
    page.el("signin-panel").open = false;
    page.setHash("#grok");
    expect(page.el("signin-panel").open).toBe(true);
    expect(page.el("grok").scrolled).toBe(true);
    page.el("signin-panel").open = false;
    page.setHash("#needs-groups");
    expect(page.el("signin-panel").open).toBe(false);
  });

  test("sign-in hash does not open local sign-in on the GitHub forge view", async () => {
    const page = bootBoard({
      hash: "#grok",
      boardBody: {
        forge: "github",
        catalog: "catalog123",
        in_progress: [],
        sitting: [],
        needs_kick: [],
        grant: GRANT_TEXT,
      },
    });
    await page.settle();
    expect(page.el("signin-panel").open).toBe(false);
    expect(page.el("signin-panel").style.display).toBe("none");
    page.setHash("#codex");
    expect(page.el("signin-panel").open).toBe(false);
    expect(page.el("signin-panel").style.display).toBe("none");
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
    expect(visible).toContain(
      'Board updated — <button id="catalog-reload" type="button">Reload page</button> to get the latest kick list.'
    );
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
