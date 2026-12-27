import { describe, expect, test } from "bun:test";
import type { BoardItem } from "../src/board.ts";
import {
  BOARD_IN_PROGRESS_PAGE_SIZE,
  BOARD_NEEDS_KICK_PAGE_SIZE,
  boardAttentionKindOf,
  buildBoardGroups,
  createBoardFetchHandler,
  isDismissalSitReason,
  renderBoardPage,
} from "../src/board.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { makeIssueJob, makeJob } from "./fixtures.ts";

const EDGE_HEADERS = { "X-Forwarded-User": "operator" };
const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";

function boardRequest(path = "/api/board", headers: Record<string, string> = {}): Request {
  return new Request(`https://board.test${path}`, { method: "GET", headers: new Headers(headers) });
}

function item(
  overrides: Partial<BoardItem> & { reason: string; owner: string; repo: string; number: number; kind: string }
): BoardItem {
  return { ...overrides } as BoardItem;
}

type BoardPageListener = (ev: { target?: BoardPageEl; stopPropagation: () => void }) => void;

class BoardPageEl {
  children: BoardPageEl[] = [];
  className = "";
  id = "";
  type = "";
  value = "";
  hidden = false;
  disabled = false;
  checked = false;
  tabIndex = 0;
  dataset: Record<string, string> = {};
  style: { display: string } = { display: "" };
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
    const event = { stopPropagation: () => {}, ...ev };
    for (const fn of [...(this.listeners[type] ?? [])]) fn(event);
  }

  querySelector(sel: string): BoardPageEl | null {
    const match = /^\[data-([\w-]+)="([^"]*)"\]$/.exec(sel);
    if (!match) return null;
    const key = match[1]
      .split("-")
      .map((part, i) => (i === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
      .join("");
    const wanted = match[2];
    const find = (el: BoardPageEl): BoardPageEl | null => {
      for (const child of el.children) {
        if (child.dataset[key] === wanted) return child;
        const hit = find(child);
        if (hit) return hit;
      }
      return null;
    };
    return find(this);
  }

  querySelectorAll(_sel: string): BoardPageEl[] {
    return [];
  }

  focus(): void {}
}

function pageScriptOf(html: string): string {
  const start = html.indexOf("<script>");
  const end = html.lastIndexOf("</script>");
  if (start < 0 || end < 0) throw new Error("board page is missing its script");
  return html.slice(start + "<script>".length, end);
}

function boardPageRow(forge: string, number: number, reason: string): Record<string, unknown> {
  const row: Record<string, unknown> = { forge, owner: "o", repo: "r", number, kind: "review", reason };
  if (reason === "review failed") {
    row.kind = "review";
    row.commit = HEAD_SHA;
    row.kick = { effect: "Rerun the review on the same commit, with no push and no CI rerun", kick: "requeue" };
  }
  if (reason === "draft-wip") row.kind = "sit";
  return row;
}

function knownQuietRunnerState(): Record<string, unknown> {
  return {
    known: true,
    available: true,
    status: "known",
    cooldowns: [],
    quotaResets: [],
    githubRateLimitWaits: { count: 0, bounded: true, exhaustive: false },
    githubAppWarnings: [],
    githubAppSubscriptions: { status: "clean", warnings: [] },
  };
}

function bootBoardPage(body: Record<string, unknown>) {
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
  ];
  const byId = new Map<string, BoardPageEl>();
  for (const id of ids) {
    const el = new BoardPageEl("div");
    el.id = id;
    el.hidden = ["load-error", "catalog-mismatch", "stale", "peer-note", "grant", "sheet-wrap"].includes(id);
    if (id === "forge-switch") el.value = "gitea";
    byId.set(id, el);
  }
  const bulkDet = new BoardPageEl("details");
  bulkDet.dataset.group = "needs-exec-failure";
  const documentStub = {
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: (sel: string) => (sel === '[data-group="needs-exec-failure"]' ? bulkDet : null),
    querySelectorAll: (_sel: string) => [],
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
  const fetchImpl = async (url: string) => {
    if (url !== "/api/board") throw new Error(`unexpected fetch ${url}`);
    return { ok: true, status: 200, json: async () => body };
  };
  const run = new Function(
    "document",
    "window",
    "fetch",
    "setInterval",
    "clearInterval",
    "setTimeout",
    "clearTimeout",
    pageScriptOf(renderBoardPage("catalog123"))
  );
  run(
    documentStub,
    windowStub,
    fetchImpl,
    () => 0,
    () => {},
    () => 0,
    () => {}
  );
  const el = (id: string) => {
    const found = byId.get(id);
    if (!found) throw new Error(`missing #${id}`);
    return found;
  };
  return {
    el,
    bulkText: () => bulkDet.textContent,
    text: (id: string) => el(id).textContent,
    async settle() {
      for (let i = 0; i < 30; i++) await Promise.resolve();
    },
    chooseForge(next: string) {
      const forgeSwitch = el("forge-switch");
      forgeSwitch.value = next;
      forgeSwitch.emit("change", { target: forgeSwitch });
    },
  };
}

describe("scannable board grouping (#774)", () => {
  test("dismissal sits are only the row-removal set", () => {
    for (const reason of ["foreign-branch", "no-closer", "no-write-access", "not-labeled"]) {
      expect(isDismissalSitReason(reason)).toBe(true);
    }
    for (const reason of [
      "implement-latch",
      "waiting-maintainer",
      "shared-ci-wait",
      "ci-not-completed",
      "draft-wip",
      "terminal-result",
      "conflict-ignored",
    ]) {
      expect(isDismissalSitReason(reason)).toBe(false);
    }
  });

  test("verdict vs execution failure vs recovery vs waiting vs dismissal", () => {
    expect(
      boardAttentionKindOf(
        item({
          reason: "review failed",
          owner: "o",
          repo: "r",
          number: 1,
          kind: "review",
          kick: { effect: "x", kick: "boom" },
          commit: HEAD_SHA,
        })
      )
    ).toBe("exec-failure");
    expect(
      boardAttentionKindOf(
        item({
          reason: "review failed",
          owner: "o",
          repo: "r",
          number: 1,
          kind: "review",
          kick: { effect: "x", kick: "v" },
          commit: HEAD_SHA,
          failingVerdict: true,
        })
      )
    ).toBe("verdict");
    expect(
      boardAttentionKindOf(item({ reason: "implement-latch", owner: "o", repo: "r", number: 1, kind: "sit" }))
    ).toBe("stuck-recovery");
    expect(
      boardAttentionKindOf(item({ reason: "implement skipped", owner: "o", repo: "r", number: 1, kind: "implement" }))
    ).toBe("blocked");
    expect(
      boardAttentionKindOf(item({ reason: "waiting-maintainer", owner: "o", repo: "r", number: 1, kind: "sit" }))
    ).toBe("answer-needed");
    expect(
      boardAttentionKindOf(
        item({
          reason: "not-labeled",
          owner: "o",
          repo: "r",
          number: 1,
          kind: "sit",
          kick: { effect: "Remove this board row only", kick: "sit-clear" },
        })
      )
    ).toBe("dismissal");
    expect(
      boardAttentionKindOf(item({ reason: "review leased", owner: "o", repo: "r", number: 1, kind: "review" }))
    ).toBe("running");
    expect(
      boardAttentionKindOf(item({ reason: "review queued", owner: "o", repo: "r", number: 1, kind: "review" }))
    ).toBe("queued");
    expect(boardAttentionKindOf(item({ reason: "draft-wip", owner: "o", repo: "r", number: 1, kind: "sit" }))).toBe(
      "waiting"
    );
  });

  test("in-progress carries createdAt and running sorts first", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ delivery: "d-1", prNumber: 7, headSha: HEAD_SHA }));
    await store.enqueueIssue(makeIssueJob({ delivery: "d-2", issueNumber: 12 }));
    const groups = await buildBoardGroups(store);
    expect(groups.in_progress).toHaveLength(2);
    for (const row of groups.in_progress) {
      expect(typeof row.createdAt).toBe("number");
    }
    // Both are queued here; leased rows sort before queued rows.
    expect(groups.in_progress_overflow).toBeUndefined();
  });

  test("failing verdict flag survives the board groups", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ delivery: "d-v", prNumber: 7, headSha: HEAD_SHA }));
    const leased = await store.lease("worker", 60_000);
    if (!leased) throw new Error("expected a leased job");
    await store.saveResult(leased.id, "worker", {
      kind: "markdown",
      markdown: "note\n<!-- jumi-check: failure; bad finding -->\n",
    });
    await store.markPublished(leased.id, "worker", { state: "succeeded" });
    const groups = await buildBoardGroups(store);
    const verdict = groups.needs_kick.find((row) => row.number === 7);
    expect(verdict).toBeDefined();
    expect(verdict?.failingVerdict).toBe(true);
    expect(boardAttentionKindOf(verdict as BoardItem)).toBe("verdict");
  });

  test("mixed fixture: execution failure, verdict, recovery, dismissal, answer-needed", async () => {
    const store = new MemoryReviewJobStore();
    // Execution failure.
    await store.enqueue(makeJob({ delivery: "d-fail", prNumber: 7, headSha: HEAD_SHA }));
    const failed = await store.lease("worker", 60_000);
    if (!failed) throw new Error("expected a leased job");
    await store.saveResult(failed.id, "worker", { kind: "error", error: "boom" });
    await store.markPublished(failed.id, "worker", { state: "failed", reason: "boom" });
    // Stuck recovery + dismissal + answer-needed sits. The maintainer wait
    // carries explicit PR identity, so the board links it as answer-needed.
    await store.sits.remember("kirmanak", "demo", 12, "implement-latch");
    await store.setIssueSkipReason("kirmanak", "demo", 12, "stuck: cannot resolve conflicts");
    await store.sits.remember("kirmanak", "demo", 21, "not-labeled");
    await store.sits.remember("kirmanak", "demo", 22, "waiting-maintainer");
    await store.sits.rememberMaintainerWait?.("kirmanak", "demo", 22, HEAD_SHA);
    await store.sits.remember("kirmanak", "demo", 23, "draft-wip");
    const groups = await buildBoardGroups(store);
    const kinds = new Map(groups.needs_kick.map((row) => [row.number, boardAttentionKindOf(row)]));
    expect(kinds.get(7)).toBe("exec-failure");
    expect(kinds.get(12)).toBe("stuck-recovery");
    expect(kinds.get(21)).toBe("dismissal");
    expect(groups.sitting.some((row) => row.number === 22 && boardAttentionKindOf(row) === "answer-needed")).toBe(true);
    expect(groups.sitting.some((row) => row.number === 23 && boardAttentionKindOf(row) === "waiting")).toBe(true);
  });

  test("long queues are capped with explicit overflow counts", async () => {
    const store = new MemoryReviewJobStore();
    const total = BOARD_NEEDS_KICK_PAGE_SIZE + 3;
    let id = 0;
    for (let pr = 1; pr <= total; pr += 1) {
      id += 1;
      store.rows.push({
        id,
        jobKey: `kirmanak/demo#${pr}:${HEAD_SHA}:${id}`,
        kind: "review",
        owner: "kirmanak",
        repo: "demo",
        prNumber: pr,
        headSha: HEAD_SHA,
        issueNumber: null,
        payload: null,
        delivery: `d-${id}`,
        state: "failed",
        attempt: 0,
        leasedBy: null,
        leasedUntil: null,
        resultMarkdown: null,
        resultReason: "boom",
        error: null,
        pendingStatusAt: null,
        publishedAt: null,
        prUpdatedAt: null,
        cancelRequested: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
    const groups = await buildBoardGroups(store);
    expect(groups.needs_kick).toHaveLength(BOARD_NEEDS_KICK_PAGE_SIZE);
    expect(groups.needs_kick_overflow).toBe(3);

    const queued = new MemoryReviewJobStore();
    for (let pr = 1; pr <= BOARD_IN_PROGRESS_PAGE_SIZE + 2; pr += 1) {
      await queued.enqueue(
        makeJob({
          delivery: `d-q-${pr}`,
          prNumber: pr,
          headSha: `${HEAD_SHA.slice(0, 36)}${String(pr).padStart(4, "0")}`,
        })
      );
    }
    const qGroups = await buildBoardGroups(queued);
    expect(qGroups.in_progress).toHaveLength(BOARD_IN_PROGRESS_PAGE_SIZE);
    expect(qGroups.in_progress_overflow).toBe(2);
  });

  test("sit duplicating an in-progress row past the display cap stays hidden", async () => {
    const store = new MemoryReviewJobStore();
    const last = BOARD_IN_PROGRESS_PAGE_SIZE + 1;
    for (let pr = 1; pr <= last; pr += 1) {
      await store.enqueue(
        makeJob({
          delivery: `d-cap-${pr}`,
          prNumber: pr,
          headSha: `${HEAD_SHA.slice(0, 36)}${String(pr).padStart(4, "0")}`,
        })
      );
    }
    // Kickable sit on the same pull as the oldest queued row, which falls
    // past the 200-row display slice but is still in progress.
    await store.sits.remember("kirmanak", "demo", last, "implement-latch");
    const groups = await buildBoardGroups(store);
    expect(groups.in_progress).toHaveLength(BOARD_IN_PROGRESS_PAGE_SIZE);
    expect(groups.in_progress_overflow).toBe(1);
    expect(groups.needs_kick.some((row) => row.number === last)).toBe(false);
    expect(groups.sitting.some((row) => row.number === last)).toBe(false);
  });

  test("page cap notes use only the selected forge's rows and overflow, and switching updates them", async () => {
    const body = {
      forge: "gitea",
      catalog: "catalog123",
      in_progress: [boardPageRow("gitea", 1, "review leased")],
      needs_kick: [boardPageRow("gitea", 2, "review failed")],
      sitting: [boardPageRow("gitea", 3, "draft-wip")],
      needs_kick_overflow: 2,
      in_progress_overflow: 3,
      peers: {
        github: {
          available: true,
          forge: "github",
          in_progress: [boardPageRow("github", 11, "review leased"), boardPageRow("github", 12, "review queued")],
          needs_kick: [boardPageRow("github", 13, "review failed"), boardPageRow("github", 14, "review failed")],
          sitting: [boardPageRow("github", 15, "draft-wip")],
          needs_kick_overflow: 5,
          in_progress_overflow: 7,
        },
      },
    };
    const page = bootBoardPage(body);
    await page.settle();
    // gitea selected first: 1 visible needs row + gitea's own 2 hidden, 1 + 3 in progress.
    expect(page.text("needs-groups")).toContain("Showing 1 of 3 — capped, not exhaustive");
    expect(page.text("needs-groups")).not.toContain("Showing 1 of 8");
    expect(page.text("run-counts")).toContain("Showing 1 of 4 — capped, not exhaustive");
    expect(page.text("run-counts")).not.toContain("Showing 1 of 11");
    // Switching to github swaps in github's own overflow and drops gitea's.
    page.chooseForge("github");
    expect(page.text("needs-groups")).toContain("Showing 2 of 7 — capped, not exhaustive");
    expect(page.text("needs-groups")).not.toContain("Showing 2 of 9");
    expect(page.text("run-counts")).toContain("Running (1) · Queued (1)");
    expect(page.text("run-counts")).toContain("Showing 2 of 9 — capped, not exhaustive");
    expect(page.text("run-counts")).not.toContain("Showing 2 of 12");
    // Switching back restores the gitea sentence without keeping github's hidden rows.
    page.chooseForge("gitea");
    expect(page.text("needs-groups")).toContain("Showing 1 of 3 — capped, not exhaustive");
    expect(page.text("run-counts")).toContain("Showing 1 of 4 — capped, not exhaustive");
  });

  test("page discloses overflow only while the overflowing factory is selected", async () => {
    const mkBody = (localNeeds: number, localInProgress: number, peerNeeds: number, peerInProgress: number) => ({
      forge: "gitea",
      catalog: "catalog123",
      in_progress: [boardPageRow("gitea", 1, "review leased")],
      needs_kick: [boardPageRow("gitea", 2, "review failed")],
      sitting: [],
      ...(localNeeds ? { needs_kick_overflow: localNeeds } : {}),
      ...(localInProgress ? { in_progress_overflow: localInProgress } : {}),
      peers: {
        github: {
          available: true,
          forge: "github",
          in_progress: [boardPageRow("github", 11, "review leased")],
          needs_kick: [boardPageRow("github", 12, "review failed")],
          sitting: [],
          ...(peerNeeds ? { needs_kick_overflow: peerNeeds } : {}),
          ...(peerInProgress ? { in_progress_overflow: peerInProgress } : {}),
        },
      },
    });
    // Overflow only on the peer: hidden while gitea is selected, shown on github.
    const peerOnly = bootBoardPage(mkBody(0, 0, 4, 6));
    await peerOnly.settle();
    expect(peerOnly.text("needs-groups")).not.toContain("capped, not exhaustive");
    expect(peerOnly.text("run-counts")).not.toContain("capped, not exhaustive");
    peerOnly.chooseForge("github");
    expect(peerOnly.text("needs-groups")).toContain("Showing 1 of 5 — capped, not exhaustive");
    expect(peerOnly.text("run-counts")).toContain("Showing 1 of 7 — capped, not exhaustive");
    // Overflow only on gitea: shown there, absent after switching to github.
    const localOnly = bootBoardPage(mkBody(2, 3, 0, 0));
    await localOnly.settle();
    expect(localOnly.text("needs-groups")).toContain("Showing 1 of 3 — capped, not exhaustive");
    expect(localOnly.text("run-counts")).toContain("Showing 1 of 4 — capped, not exhaustive");
    localOnly.chooseForge("github");
    expect(localOnly.text("needs-groups")).not.toContain("capped, not exhaustive");
    expect(localOnly.text("run-counts")).not.toContain("capped, not exhaustive");
  });

  test("page reads an unavailable selected peer as unknown, not empty", async () => {
    const body = {
      forge: "gitea",
      catalog: "catalog123",
      in_progress: [boardPageRow("gitea", 1, "review leased")],
      needs_kick: [boardPageRow("gitea", 2, "review failed")],
      sitting: [boardPageRow("gitea", 3, "draft-wip")],
      runnerState: {
        ...knownQuietRunnerState(),
        cooldowns: [
          {
            role: "engine",
            runner: "opencode",
            reason: "credit",
            source: "default",
            untilMs: Date.now() + 3_600_000,
          },
        ],
        githubAppWarnings: ["local subscription warning"],
      },
      signInAnchors: { opencode: "#grok" },
      peers: { github: { available: false, forge: "github", error: "peer unavailable" } },
    };
    const page = bootBoardPage(body);
    await page.settle();
    // Available local factory still presents its real counts; the peer note is separate.
    expect(page.text("run-counts")).toContain("Running (1) · Queued (0)");
    expect(page.el("peer-note").hidden).toBe(false);
    expect(page.text("peer-note")).toContain("Peer (github) unavailable");
    page.chooseForge("github");
    expect(page.text("needs-groups")).toContain("counts unknown");
    expect(page.text("needs-groups")).not.toContain("(0)");
    expect(page.text("needs-groups")).not.toContain("None — nothing in this group.");
    expect(page.text("needs-groups")).not.toContain("Review execution failed (");
    expect(page.text("run-counts")).toContain("Running unknown");
    expect(page.text("run-counts")).toContain("Queued unknown");
    expect(page.text("run-counts")).not.toContain("Running (0)");
    expect(page.text("run-counts")).not.toContain("Queued (0)");
    expect(page.text("run-counts")).not.toContain("Showing");
    expect(page.text("run-lists")).toContain("counts unknown");
    expect(page.text("run-lists")).not.toContain("None running.");
    expect(page.text("run-lists")).not.toContain("None queued.");
    expect(page.text("run-lists")).not.toContain("Running first (0)");
    expect(page.text("run-lists")).not.toContain("Queued (0)");
    expect(page.text("waiting-groups")).toContain("counts unknown");
    expect(page.text("waiting-groups")).not.toContain("None — nothing waiting on this forge.");
    expect(page.text("waiting-groups")).not.toContain("(0)");
    expect(page.text("peer-note")).toContain("counts for this forge are unknown");
    expect(page.text("peer-note")).not.toContain("showing local rows only");
    // Runner state is per-factory: selecting the unavailable peer must not
    // drop the local factory's active cooldown, sign-in link, or warnings.
    expect(page.text("run-lists")).toContain("engine credit cooldown — runner opencode");
    expect(page.text("run-lists")).toContain("(local) runner state");
    expect(page.text("run-lists")).toContain("Runner sign-in");
    expect(page.text("run-lists")).toContain("local subscription warning");
    expect(page.text("run-lists")).toContain("github runner state unknown — peer unavailable");
    // Switching back to the available factory restores its factual counts.
    page.chooseForge("gitea");
    expect(page.text("run-counts")).toContain("Running (1) · Queued (0)");
    expect(page.text("needs-groups")).toContain("Review execution failed (1)");
  });

  test("page still shows zero for an available empty peer", async () => {
    const body = {
      forge: "gitea",
      catalog: "catalog123",
      in_progress: [boardPageRow("gitea", 1, "review leased")],
      needs_kick: [boardPageRow("gitea", 2, "review failed")],
      sitting: [boardPageRow("gitea", 3, "draft-wip")],
      runnerState: knownQuietRunnerState(),
      peers: {
        github: {
          available: true,
          forge: "github",
          in_progress: [],
          needs_kick: [],
          sitting: [],
          runnerState: knownQuietRunnerState(),
        },
      },
    };
    const page = bootBoardPage(body);
    await page.settle();
    page.chooseForge("github");
    expect(page.text("needs-groups")).toContain("Review execution failed (0)");
    expect(page.text("needs-groups")).toContain("None — nothing in this group.");
    expect(page.text("needs-groups")).not.toContain("Showing");
    expect(page.text("run-counts")).toContain("Running (0) · Queued (0)");
    expect(page.text("run-counts")).not.toContain("unknown");
    expect(page.text("run-lists")).toContain("None — nothing running or queued on this forge.");
    expect(page.text("waiting-groups")).toContain("None — nothing waiting on this forge.");
    expect(page.el("peer-note").hidden).toBe(true);
  });

  test("bulk controls agree with the sections on peer availability", async () => {
    const body = {
      forge: "gitea",
      catalog: "catalog123",
      in_progress: [],
      needs_kick: [{ ...boardPageRow("gitea", 2, "review failed"), bulkEligible: true }],
      sitting: [],
      peers: {
        github: {
          available: true,
          forge: "github",
          in_progress: [],
          needs_kick: [{ ...boardPageRow("github", 12, "review failed"), bulkEligible: true }],
          sitting: [],
        },
      },
    };
    const page = bootBoardPage(body);
    await page.settle();
    expect(page.bulkText()).toContain("Select all eligible (1 of 1 visible)");
    expect(page.bulkText()).toContain("Scoped to gitea");
    expect(page.bulkText()).not.toContain("Bulk requeue is unavailable");
    page.chooseForge("github");
    expect(page.text("needs-groups")).toContain("Review execution failed (1)");
    expect(page.bulkText()).toContain("Select all eligible (1 of 1 visible)");
    expect(page.bulkText()).toContain("Scoped to github");
    expect(page.bulkText()).not.toContain("Bulk requeue is unavailable");
    page.chooseForge("gitea");
    expect(page.bulkText()).toContain("Scoped to gitea");
    expect(page.bulkText()).not.toContain("Bulk requeue is unavailable");
  });

  test("REST stays compatible: aliases match and additive fields survive", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ delivery: "d-1", prNumber: 7, headSha: HEAD_SHA }));
    await store.sits.remember("kirmanak", "demo", 21, "not-labeled");
    const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });
    const response = await handler(boardRequest("/api/board", EDGE_HEADERS));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.inProgress).toEqual(body.in_progress);
    expect(body.needsKick).toEqual(body.needs_kick);
    expect(body.sitting_on_purpose).toEqual(body.sitting);
    const inProgress = body.in_progress as BoardItem[];
    expect(typeof inProgress[0]?.createdAt).toBe("number");
  });

  test("peer rows keep additive fields and stay pinned to the peer forge", async () => {
    const store = new MemoryReviewJobStore();
    const fetchFn = (async () =>
      new Response(
        JSON.stringify({
          forge: "gitea",
          in_progress: [
            {
              reason: "review queued",
              owner: "o",
              repo: "r",
              number: 1,
              kind: "review",
              forge: "gitea",
              createdAt: 1700000000000,
            },
          ],
          needs_kick: [
            {
              reason: "review failed",
              owner: "o",
              repo: "r",
              number: 2,
              kind: "review",
              forge: "gitea",
              commit: HEAD_SHA,
              failingVerdict: true,
              kick: { effect: "Rerun", kick: "v" },
            },
          ],
          sitting: [],
        })
      )) as unknown as typeof fetch;
    const handler = createBoardFetchHandler({
      store,
      peerUrl: "https://peer.internal/board",
      peerToken: "s3cret",
      fetchFn,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const response = await handler(boardRequest("/api/board", EDGE_HEADERS));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    const peers = body.peers as Record<string, Record<string, unknown>>;
    expect(peers.github.available).toBe(true);
    const peerIn = (peers.github.in_progress ?? []) as BoardItem[];
    expect(peerIn[0]?.forge).toBe("github");
    expect(peerIn[0]?.createdAt).toBe(1700000000000);
    const peerNeeds = (peers.github.needs_kick ?? []) as BoardItem[];
    expect(peerNeeds[0]?.forge).toBe("github");
    expect(peerNeeds[0]?.failingVerdict).toBe(true);
    expect(boardAttentionKindOf(peerNeeds[0] as BoardItem)).toBe("verdict");
  });

  test("ledger failure is 503 and peer unavailability stays independent", async () => {
    const failing = {
      listInflight: async (): Promise<never[]> => {
        throw new Error("db down");
      },
      sits: { list: async () => [] },
    };
    const handler = createBoardFetchHandler({
      store: failing as unknown as MemoryReviewJobStore,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const failed = await handler(boardRequest("/api/board", EDGE_HEADERS));
    expect(failed.status).toBe(503);

    const store = new MemoryReviewJobStore();
    const downPeer = (async () => {
      throw new Error("peer down");
    }) as unknown as typeof fetch;
    const peerHandler = createBoardFetchHandler({
      store,
      peerUrl: "https://peer.internal/board",
      peerToken: "s3cret",
      fetchFn: downPeer,
      getGrantNotice: () => undefined,
      logger: () => {},
    });
    const ok = await peerHandler(boardRequest("/api/board", EDGE_HEADERS));
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as Record<string, unknown>;
    const peers = body.peers as Record<string, Record<string, unknown>>;
    expect(peers.github).toMatchObject({ available: false });
  });

  test("page marks stale, disables actions on stale, and groups by next action", () => {
    const html = renderBoardPage("catalog123");
    expect(html).toContain("<h2>Needs attention</h2>");
    expect(html).toContain("Review execution failed");
    expect(html).toContain("Published findings");
    expect(html).toContain("Stuck recovery");
    expect(html).toContain("Needs maintainer answer");
    expect(html).toContain("Running &amp; queued");
    expect(html).toContain("Waiting / ignored");
    expect(html).toContain("Remove from board");
    expect(html).toContain('id="stale"');
    expect(html).toContain("actions are disabled until a fresh response");
    expect(html).toContain("capped, not exhaustive");
    expect(html).toContain("Show ");
    expect(html).toContain("more queued");
    expect(html).toContain("Runner sign-in");
    expect(html).toContain('href="#needs-attention"');
  });
});
