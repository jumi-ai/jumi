import { describe, expect, test } from "bun:test";
import {
  BOARD_KICK_CATALOG_VERSION,
  buildBoardGroups,
  createBoardFetchHandler,
  PEER_FORGE,
  renderBoardPage,
} from "../src/board.ts";
import { encodeCiPendingWait } from "../src/ci.ts";
import { encodeGithubRateLimitMarker } from "../src/github_rate_limit.ts";
import { encodePiCreditDeferMarker } from "../src/pi_credit_marker.ts";
import { encodeQuotaWaitMarker } from "../src/quota.ts";
import { encodeConflictWait } from "../src/review_conflict.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { encodeStrictRefreshWait } from "../src/strict_refresh.ts";
import { makeJob } from "./fixtures.ts";

const EDGE_HEADERS = { "X-Forwarded-User": "operator" };
const PEER_TOKEN = "peer-secret-token";

function boardRequest(path = "/api/board", headers: Record<string, string> = {}): Request {
  return new Request(`https://board.test${path}`, { method: "GET", headers: new Headers(headers) });
}

async function jsonBody(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

async function seedQueuedWithError(store: MemoryReviewJobStore, prNumber: number, error: string | null): Promise<void> {
  await store.enqueue(makeJob({ delivery: `d-${prNumber}`, prNumber, headSha: `head-${prNumber}` }));
  const row = store.rows.find((candidate) => candidate.prNumber === prNumber);
  if (!row) throw new Error("queued row missing");
  row.error = error;
}

function emittedSummary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    count: 0,
    bounded: true,
    exhaustive: false,
    snapshotLimit: 500,
    snapshotRows: 0,
    resetAtMs: null,
    resetAt: null,
    latestResetAtMs: null,
    latestResetAt: null,
    resetUnknown: true,
    unknownReset: true,
    unknownResetCount: 0,
    ...overrides,
  };
}

function emittedRunnerState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    known: true,
    available: true,
    status: "known",
    cooldowns: [],
    quotaResets: [],
    githubRateLimitWaits: emittedSummary(),
    githubAppWarnings: [],
    githubAppSubscriptions: { status: "clean", warnings: [] },
    ...overrides,
  };
}

function pageScript(html: string): string {
  const start = html.indexOf("<script>");
  const end = html.lastIndexOf("</script>");
  if (start < 0 || end < 0) throw new Error("board page is missing its script");
  return html.slice(start + "<script>".length, end);
}

class FakeEl {
  children: FakeEl[] = [];
  className = "";
  dataset: Record<string, string> = {};
  hidden = false;
  href = "";
  value = "";
  id = "";
  style: Record<string, string> = {};
  private text = "";
  constructor(readonly tag: string) {}
  get textContent(): string {
    return [this.text, ...this.children.map((child) => child.textContent)].join("");
  }
  set textContent(value: string) {
    this.children = [];
    this.text = value == null ? "" : String(value);
  }
  appendChild(node: FakeEl): FakeEl {
    this.children.push(node);
    return node;
  }
  addEventListener(): void {}
  querySelector(): FakeEl | null {
    return null;
  }
  focus(): void {}
  click(): void {}
}

async function renderPage(payload: Record<string, unknown>): Promise<{ lists: FakeEl; counts: FakeEl; html: string }> {
  const byId = new Map<string, FakeEl>();
  const ids = [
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
    "repair-recovery",
    "repair-note",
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
  for (const id of ids) {
    const el = new FakeEl("div");
    el.id = id;
    if (id === "forge-switch") el.value = "gitea";
    byId.set(id, el);
  }
  const documentStub = {
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: () => null,
    activeElement: null,
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => {
      const node = new FakeEl("#text");
      node.textContent = text;
      return node;
    },
    addEventListener: () => {},
  };
  const windowStub = {
    matchMedia: () => ({ matches: true }),
    addEventListener: () => {},
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000000" },
  };
  const fetchImpl = async (url: string) => {
    if (url === "/api/board") return { ok: true, status: 200, json: async () => payload };
    throw new Error(`unexpected fetch ${url}`);
  };
  const html = renderBoardPage(BOARD_KICK_CATALOG_VERSION);
  const run = new Function("document", "window", "fetch", "setInterval", "clearInterval", pageScript(html));
  run(
    documentStub,
    windowStub,
    fetchImpl,
    () => 1,
    () => {}
  );
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
  const lists = byId.get("run-lists");
  const counts = byId.get("run-counts");
  if (!lists || !counts) throw new Error("missing lists");
  return { lists, counts, html };
}

describe("board runner state (#1524)", () => {
  test("local state shows unexpired cooldowns, sources, future quota resets, and strips fingerprints", async () => {
    const store = new MemoryReviewJobStore();
    const now = Date.now();
    await store.recordRunnerCooldown?.("engine", "opencode", now + 3_600_000, "credit", "default", "secret-fp-1");
    await store.recordRunnerCooldown?.("worker", "codex", now + 1_800_000, "auth", "credential", "secret-fp-2");
    await store.recordRunnerCooldown?.("engine", "old-runner", now - 1_000, "quota", "parsed", "secret-fp-3");
    await store.recordRunnerCooldown?.("worker", "mystery", now + 60_000, undefined, undefined, undefined);
    await store.recordRunUsageRows([
      {
        jobId: null,
        jobKey: "review:o/r#1:s1",
        kind: "review",
        runner: "opencode",
        model: "openai/gpt-5.5",
        agentInstance: "jumi",
        tokensInput: 1,
        tokensCacheRead: 0,
        tokensOutput: 1,
        tokensCacheWrite: 0,
        tokensReasoning: 0,
        sessions: 1,
        exitClass: "ok",
        runnerOutcome: "ok",
        quotaResetAt: new Date(now + 1_800_000),
        startedAt: new Date(),
        endedAt: new Date(),
        durationSeconds: 1,
      },
      {
        jobId: null,
        jobKey: "review:o/r#2:s2",
        kind: "review",
        runner: "expired-runner",
        model: "m",
        agentInstance: "jumi",
        tokensInput: 1,
        tokensCacheRead: 0,
        tokensOutput: 1,
        tokensCacheWrite: 0,
        tokensReasoning: 0,
        sessions: 1,
        exitClass: "ok",
        runnerOutcome: "ok",
        quotaResetAt: new Date(now - 1_000),
        startedAt: new Date(),
        endedAt: new Date(),
        durationSeconds: 1,
      },
    ]);

    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });
    const body = await jsonBody(await handler(boardRequest("/api/board", EDGE_HEADERS)));
    expect(body.runnerState).toBeDefined();
    const state = body.runnerState as {
      known: boolean;
      cooldowns: Array<{
        role: string;
        runner: string;
        reason: string;
        source: string;
        untilMs: number;
        remainingMs: number;
        attention: boolean;
      }>;
      quotaResets: Array<{ runner: string; resetAtMs: number; remainingMs: number }>;
    };
    expect(state.known).toBe(true);
    expect(state.cooldowns.map((row) => `${row.role}:${row.runner}:${row.reason}:${row.source}`)).toEqual([
      "engine:opencode:credit:default",
      "worker:codex:auth:credential",
      "worker:mystery:unknown:unknown",
    ]);
    expect(state.cooldowns.find((row) => row.runner === "opencode")?.attention).toBe(true);
    expect(state.cooldowns.find((row) => row.runner === "mystery")?.attention).toBe(false);
    expect(state.cooldowns.every((row) => row.remainingMs > 0)).toBe(true);
    expect(state.quotaResets.map((row) => row.runner)).toEqual(["opencode"]);
    expect(state.quotaResets[0]?.remainingMs).toBeGreaterThan(0);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("secret-fp");
    expect(serialized).not.toContain("fingerprint");
  });

  test("github rate-limit markers become one bounded summary with known or unknown reset", async () => {
    const now = Date.now();
    const store = new MemoryReviewJobStore();
    const reset1 = now + 1_000_000;
    const reset2 = now + 2_000_000;
    await seedQueuedWithError(store, 1, encodeGithubRateLimitMarker(2, now, reset1));
    await seedQueuedWithError(store, 2, encodeGithubRateLimitMarker(1, now, reset2));
    await seedQueuedWithError(store, 3, encodeGithubRateLimitMarker(2, now));
    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });
    const body = await jsonBody(await handler(boardRequest("/api/board", EDGE_HEADERS)));
    const state = body.runnerState as {
      githubRateLimitWaits: {
        count: number;
        bounded: boolean;
        resetAtMs: number | null;
        resetUnknown: boolean;
        latestResetAtMs: number | null;
      };
    };
    expect(state.githubRateLimitWaits.count).toBe(3);
    expect(state.githubRateLimitWaits.bounded).toBe(true);
    expect(state.githubRateLimitWaits.resetAtMs).toBe(reset2);
    expect(state.githubRateLimitWaits.latestResetAtMs).toBe(reset2);
    expect(state.githubRateLimitWaits.resetUnknown).toBe(false);

    const unknownStore = new MemoryReviewJobStore();
    await seedQueuedWithError(unknownStore, 4, encodeGithubRateLimitMarker(1, now));
    const unknownHandler = createBoardFetchHandler({
      store: unknownStore,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const unknownBody = await jsonBody(await unknownHandler(boardRequest("/api/board", EDGE_HEADERS)));
    const unknownState = unknownBody.runnerState as {
      githubRateLimitWaits: { count: number; resetAtMs: number | null; resetUnknown: boolean };
    };
    expect(unknownState.githubRateLimitWaits.count).toBe(1);
    expect(unknownState.githubRateLimitWaits.resetAtMs).toBeNull();
    expect(unknownState.githubRateLimitWaits.resetUnknown).toBe(true);
  });

  test("subscription warnings are standing notices and unreadable stays unreadable without raw error text", async () => {
    const store = new MemoryReviewJobStore();
    // Use peer bearer path for the github factory.
    const peerHandler = createBoardFetchHandler({
      store,
      getGrantNotice: () => undefined,
      logger: () => {},
      forge: "github",
      peerToken: PEER_TOKEN,
      githubAppWarnings: [
        'github app not subscribed to "status": review-green strict-refresh wake will not fire',
        "github app subscriptions unreadable: GET /app timed out after 10000ms secret-body",
      ],
    });
    const peerBody = await jsonBody(
      await peerHandler(boardRequest("/api/board", { Authorization: `Bearer ${PEER_TOKEN}` }))
    );
    const state = peerBody.runnerState as {
      githubAppWarnings: string[];
      githubAppSubscriptions: { status: string; warnings: string[] };
    };
    expect(state.githubAppWarnings).toHaveLength(2);
    expect(state.githubAppWarnings.join(" ")).toContain("unreadable");
    expect(state.githubAppWarnings.join(" ")).not.toContain("secret-body");
    expect(state.githubAppSubscriptions.status).toBe("unreadable");
    const again = await jsonBody(
      await peerHandler(boardRequest("/api/board", { Authorization: `Bearer ${PEER_TOKEN}` }))
    );
    expect((again.runnerState as { githubAppWarnings: string[] }).githubAppWarnings).toEqual(state.githubAppWarnings);
  });

  test("queued rows show recorded waits instead of waiting for a worker; no wait says Queued", async () => {
    const now = Date.now();
    const store = new MemoryReviewJobStore();
    await seedQueuedWithError(store, 1, encodeCiPendingWait(now));
    await seedQueuedWithError(store, 2, encodeConflictWait(now));
    await seedQueuedWithError(store, 3, encodeStrictRefreshWait(now));
    await seedQueuedWithError(store, 4, encodeQuotaWaitMarker(1, now));
    await seedQueuedWithError(store, 5, encodePiCreditDeferMarker({ untilMs: now + 600_000, pool: "pool-a" }));
    await seedQueuedWithError(store, 6, encodeGithubRateLimitMarker(2, now, now + 3_600_000));
    await seedQueuedWithError(store, 7, null);
    await seedQueuedWithError(store, 8, "raw provider error with secret-token");
    const groups = await buildBoardGroups(store);
    const messages = new Map(groups.in_progress.map((item) => [item.number, item.message ?? ""]));
    expect(messages.get(1)).toContain("CI");
    expect(messages.get(2)).toContain("conflict");
    expect(messages.get(3)).toContain("strict-refresh");
    expect(messages.get(4)).toContain("quota");
    expect(messages.get(4)).toContain("timed");
    expect(messages.get(5)).toContain("credit");
    expect(messages.get(6)).toContain("GitHub rate limit");
    expect(messages.get(6)).toContain("reset at");
    expect(messages.get(7)).toBe("Queued");
    expect(messages.get(8)).toBe("Queued");
    for (const message of messages.values()) {
      expect(message).not.toContain("waiting for a worker");
      expect(message).not.toContain("available worker");
      expect(message).not.toContain("secret-token");
      expect(message).not.toContain("raw provider error");
    }
  });

  test("peer GET /, /board, /api/board stay JSON and include runner state; combined board validates and preserves it", async () => {
    const store = new MemoryReviewJobStore();
    const now = Date.now();
    await store.recordRunnerCooldown?.("engine", "opencode", now + 600_000, "credit", "parsed", "fp");
    const peer = createBoardFetchHandler({
      store,
      getGrantNotice: () => undefined,
      logger: () => {},
      forge: "github",
      peerToken: PEER_TOKEN,
    });
    for (const path of ["/", "/board", "/api/board"]) {
      const response = await peer(boardRequest(path, { Authorization: `Bearer ${PEER_TOKEN}` }));
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toContain("application/json");
      const body = await jsonBody(response);
      expect((body.runnerState as { known: boolean }).known).toBe(true);
    }

    const peerBody = {
      forge: "github",
      available: true,
      in_progress: [],
      needs_kick: [],
      sitting: [],
      runnerState: emittedRunnerState({
        cooldowns: [
          {
            role: "engine",
            runner: "opencode",
            reason: "credit",
            source: "parsed",
            untilMs: now + 600_000,
            until: new Date(now + 600_000).toISOString(),
            remainingMs: 600_000,
            attention: true,
            fingerprint: "must-not-pass",
          },
        ],
        quotaResets: [
          {
            runner: "opencode",
            resetAtSeconds: Math.floor((now + 3_600_000) / 1000),
            resetAtMs: now + 3_600_000,
            resetAt: new Date(now + 3_600_000).toISOString(),
            remainingMs: 3_600_000,
          },
        ],
        githubRateLimitWaits: emittedSummary({
          count: 2,
          snapshotRows: 2,
          resetAtMs: now + 1_200_000,
          resetAt: new Date(now + 1_200_000).toISOString(),
          latestResetAtMs: now + 1_200_000,
          latestResetAt: new Date(now + 1_200_000).toISOString(),
          resetUnknown: false,
          unknownReset: false,
          unknownResetCount: 0,
        }),
        githubAppWarnings: ['github app not subscribed to "status": wake will not fire'],
        githubAppSubscriptions: {
          status: "warning",
          warnings: ['github app not subscribed to "status": wake will not fire'],
        },
      }),
    };
    const fetchFn = (async () =>
      new Response(JSON.stringify(peerBody), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    const homelab = createBoardFetchHandler({
      store: new MemoryReviewJobStore(),
      getGrantNotice: () => undefined,
      logger: () => {},
      peerUrl: "https://peer.internal/board",
      peerToken: PEER_TOKEN,
      fetchFn,
    });
    const combined = await jsonBody(await homelab(boardRequest("/api/board", EDGE_HEADERS)));
    const peers = combined.peers as Record<string, Record<string, unknown>>;
    const peerState = peers[PEER_FORGE]?.runnerState as {
      known: boolean;
      cooldowns: Array<{ runner: string; remainingMs: number }>;
      quotaResets: Array<{ runner: string }>;
      githubRateLimitWaits: { count: number; resetAtMs: number | null };
      githubAppWarnings: string[];
    };
    expect(peerState.known).toBe(true);
    expect(peerState.cooldowns.map((row) => row.runner)).toEqual(["opencode"]);
    expect(peerState.quotaResets.map((row) => row.runner)).toEqual(["opencode"]);
    expect(peerState.githubRateLimitWaits.count).toBe(2);
    expect(peerState.githubRateLimitWaits.resetAtMs).toBe(now + 1_200_000);
    expect(JSON.stringify(combined)).not.toContain("must-not-pass");
    expect(JSON.stringify(combined)).not.toContain("fingerprint");

    const missingPeer = (async () =>
      new Response(JSON.stringify({ forge: "github", in_progress: [], needs_kick: [], sitting: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    const missingHandler = createBoardFetchHandler({
      store: new MemoryReviewJobStore(),
      getGrantNotice: () => undefined,
      logger: () => {},
      peerUrl: "https://peer.internal/board",
      peerToken: PEER_TOKEN,
      fetchFn: missingPeer,
    });
    const missing = await jsonBody(await missingHandler(boardRequest("/api/board", EDGE_HEADERS)));
    const missingState = (missing.peers as Record<string, Record<string, unknown>>)[PEER_FORGE]?.runnerState as {
      known: boolean;
      cooldowns?: unknown[];
    };
    expect(missingState.known).toBe(false);
    expect(missingState.cooldowns).toBeUndefined();

    const partialPeer = (async () =>
      new Response(
        JSON.stringify({
          forge: "github",
          in_progress: [],
          needs_kick: [],
          sitting: [],
          runnerState: {
            known: true,
            status: "known",
            cooldowns: [],
            quotaResets: [],
            githubRateLimitWaits: emittedSummary(),
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as unknown as typeof fetch;
    const partialHandler = createBoardFetchHandler({
      store: new MemoryReviewJobStore(),
      getGrantNotice: () => undefined,
      logger: () => {},
      peerUrl: "https://peer.internal/board",
      peerToken: PEER_TOKEN,
      fetchFn: partialPeer,
    });
    const partial = await jsonBody(await partialHandler(boardRequest("/api/board", EDGE_HEADERS)));
    const partialState = (partial.peers as Record<string, Record<string, unknown>>)[PEER_FORGE]?.runnerState as {
      known: boolean;
      cooldowns?: unknown[];
    };
    expect(partialState.known).toBe(false);
    expect(partialState.cooldowns).toBeUndefined();

    const unavailable = createBoardFetchHandler({
      store: new MemoryReviewJobStore(),
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const unavailableBody = await jsonBody(await unavailable(boardRequest("/api/board", EDGE_HEADERS)));
    const unavailableState = (unavailableBody.peers as Record<string, Record<string, unknown>>)[PEER_FORGE]
      ?.runnerState as { known: boolean; cooldowns?: unknown[] };
    expect(unavailableState.known).toBe(false);
    expect(unavailableState.cooldowns).toBeUndefined();
  });

  test("page renders cooldown, timed quota wait, bounded rate-limit summary, warnings, and unknown peer", async () => {
    const now = Date.now();
    const localState = emittedRunnerState({
      cooldowns: [
        {
          role: "engine",
          runner: "opencode",
          reason: "credit",
          source: "default",
          untilMs: now + 3_600_000,
          remainingMs: 3_600_000,
        },
        {
          role: "worker",
          runner: "codex",
          reason: "auth",
          source: "credential",
          untilMs: now + 1_800_000,
          remainingMs: 1_800_000,
        },
        {
          role: "engine",
          runner: "opencode",
          reason: "quota",
          source: "parsed",
          untilMs: now + 1_200_000,
          remainingMs: 1_200_000,
        },
        {
          role: "engine",
          runner: "expired",
          reason: "credit",
          source: "default",
          untilMs: now - 1_000,
          remainingMs: 0,
        },
      ],
      quotaResets: [{ runner: "opencode", resetAtMs: now + 7_200_000, resetAtSeconds: 0, remainingMs: 7_200_000 }],
      githubRateLimitWaits: emittedSummary({
        count: 3,
        snapshotRows: 3,
        resetAtMs: now + 1_800_000,
        resetAt: new Date(now + 1_800_000).toISOString(),
        latestResetAtMs: now + 1_800_000,
        latestResetAt: new Date(now + 1_800_000).toISOString(),
        resetUnknown: false,
        unknownReset: false,
        unknownResetCount: 0,
      }),
      githubAppWarnings: ["github app subscriptions unreadable"],
      githubAppSubscriptions: { status: "unreadable", warnings: ["github app subscriptions unreadable"] },
    });
    const payload = {
      forge: "gitea",
      catalog: BOARD_KICK_CATALOG_VERSION,
      in_progress: [],
      needs_kick: [],
      sitting: [],
      runnerState: localState,
      signInAnchors: { opencode: "#grok", codex: "#codex" },
      peers: {
        github: {
          available: true,
          forge: "github",
          in_progress: [],
          needs_kick: [],
          sitting: [],
          runnerState: emittedRunnerState({
            cooldowns: [
              {
                role: "worker",
                runner: "codex",
                reason: "auth",
                source: "credential",
                untilMs: now + 600_000,
              },
            ],
            githubRateLimitWaits: emittedSummary({
              count: 2,
              snapshotRows: 2,
              resetUnknown: true,
              unknownReset: true,
              unknownResetCount: 2,
            }),
          }),
        },
      },
    };
    const { lists, counts } = await renderPage(payload);
    const text = lists.textContent;
    expect(text).toContain("engine credit cooldown — runner opencode");
    expect(text).toContain("remaining");
    expect(text).toContain("source default");
    expect(text).toContain("needs attention");
    expect(text).toContain("worker auth cooldown — runner codex");
    expect(text).toContain("source credential");
    expect(text).toContain("engine quota cooldown");
    expect(text).toContain("timed wait");
    expect(text).toContain("quota reset");
    expect(text).toContain("GitHub rate-limit waits: 3 affected in the bounded in-flight snapshot (not exhaustive)");
    expect(text).toContain("latest known reset");
    expect(text).toContain("reset unknown");
    expect(text).toContain("could not be read");
    expect(text).toContain("unreadable");
    expect(text).toContain("standing notice");
    expect(text).not.toContain("expired");
    expect(text).not.toContain("subscriptions are fine");
    expect(counts.textContent).toContain("Runner cooldowns active");
    expect(text).toContain("(local) runner state");
    expect(text).toContain("(peer) runner state");
    // Credit/auth local cooldowns link to sign-in; peer cooldowns do not.
    const linkTexts = text.match(/Runner sign-in/g) ?? [];
    expect(linkTexts).toHaveLength(2);

    const emptyWithCredit = await renderPage({
      forge: "gitea",
      catalog: BOARD_KICK_CATALOG_VERSION,
      in_progress: [],
      needs_kick: [],
      sitting: [],
      runnerState: emittedRunnerState({
        cooldowns: [
          {
            role: "engine",
            runner: "opencode",
            reason: "credit",
            source: "default",
            untilMs: now + 3_600_000,
          },
        ],
      }),
      peers: { github: { available: true, forge: "github", in_progress: [], needs_kick: [], sitting: [] } },
    });
    expect(emptyWithCredit.lists.textContent).toContain("cooldowns are active");
    expect(emptyWithCredit.lists.textContent).not.toContain("None — nothing running or queued");
    expect(emptyWithCredit.lists.textContent).not.toContain("Runner sign-in");

    const unknownPeer = await renderPage({
      forge: "gitea",
      catalog: BOARD_KICK_CATALOG_VERSION,
      in_progress: [],
      needs_kick: [],
      sitting: [],
      runnerState: emittedRunnerState(),
      peers: { github: { available: false, forge: "github" } },
    });
    expect(unknownPeer.lists.textContent).toContain("runner state unknown");
    expect(unknownPeer.lists.textContent).toContain("peer unavailable");
    expect(unknownPeer.lists.textContent).not.toContain("0 cooldowns");

    const quiet = await renderPage({
      forge: "gitea",
      catalog: BOARD_KICK_CATALOG_VERSION,
      in_progress: [],
      needs_kick: [],
      sitting: [],
      runnerState: emittedRunnerState(),
      peers: {
        github: {
          available: true,
          forge: "github",
          in_progress: [],
          needs_kick: [],
          sitting: [],
          runnerState: emittedRunnerState(),
        },
      },
    });
    expect(quiet.lists.textContent).toBe("None — nothing running or queued on this forge.");
    expect(quiet.counts.textContent).toBe("Running (0) · Queued (0)");
  });
});
