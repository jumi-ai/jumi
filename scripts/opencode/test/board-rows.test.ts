import { describe, expect, test } from "bun:test";
import { buildBoardGroups, renderBoardPage } from "../src/board.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { makeIssueJob, makeJob } from "./fixtures.ts";

type Listener = (ev: {
  target?: FakeEl;
  key?: string;
  stopPropagation: () => void;
  preventDefault: () => void;
}) => void;

class FakeEl {
  children: FakeEl[] = [];
  className = "";
  id = "";
  tag = "";
  type = "";
  value = "";
  href = "";
  rel = "";
  target = "";
  title = "";
  hidden = false;
  disabled = false;
  open = false;
  tabIndex = 0;
  dataset: Record<string, string> = {};
  style: { display: string } = { display: "" };
  private text = "";
  private listeners: Record<string, Listener[]> = {};

  constructor(tag: string) {
    this.tag = tag;
  }

  get textContent(): string {
    if (this.children.length === 0) return this.text;
    return this.children.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    this.children = [];
    this.text = value == null ? "" : String(value);
  }

  appendChild(node: FakeEl): FakeEl {
    this.children.push(node);
    return node;
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners[type] ?? [];
    list.push(fn);
    this.listeners[type] = list;
  }

  emit(type: string, ev: Partial<Parameters<Listener>[0]> = {}): void {
    const event = {
      stopPropagation: () => {},
      preventDefault: () => {},
      ...ev,
    };
    for (const fn of [...(this.listeners[type] ?? [])]) fn(event);
  }

  querySelector(_sel: string): FakeEl | null {
    return null;
  }

  querySelectorAll(_sel: string): FakeEl[] {
    return [];
  }

  focus(): void {}
}

function hasClass(el: FakeEl, name: string): boolean {
  return el.className.split(/\s+/).includes(name);
}

function descendants(root: FakeEl): FakeEl[] {
  const out: FakeEl[] = [];
  for (const child of root.children) {
    out.push(child);
    out.push(...descendants(child));
  }
  return out;
}

function findClass(root: FakeEl, name: string): FakeEl[] {
  return descendants(root).filter((el) => hasClass(el, name));
}

function anchorsIn(root: FakeEl): FakeEl[] {
  return descendants(root).filter((el) => el.tag === "a");
}

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function pageScript(html: string): string {
  const start = html.indexOf("<script>");
  const end = html.lastIndexOf("</script>");
  if (start < 0 || end < 0) throw new Error("board page is missing its script");
  return html.slice(start + "<script>".length, end);
}

const IDS = [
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

function bootBoard(data: Record<string, unknown>, opts: { narrow?: boolean; failAfterFirst?: boolean } = {}) {
  const byId = new Map<string, FakeEl>();
  const hidden = new Set(["load-error", "catalog-mismatch", "stale", "peer-note", "grant", "sheet-wrap"]);
  for (const id of IDS) {
    const el = new FakeEl("div");
    el.id = id;
    el.hidden = hidden.has(id);
    if (id === "forge-switch") el.value = String(data.forge ?? "gitea");
    byId.set(id, el);
  }
  const documentStub = {
    readyState: "complete",
    activeElement: null,
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: (_sel: string) => null,
    querySelectorAll: (_sel: string) => [],
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => {
      const node = new FakeEl("#text");
      node.textContent = text;
      return node;
    },
    addEventListener: (_type: string, _fn: Listener) => {},
  };
  const windowStub = {
    matchMedia: () => ({ matches: !opts.narrow }),
    addEventListener: () => {},
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000000" },
    confirm: () => true,
  };
  let boardFetches = 0;
  const fetchImpl = async (url: string) => {
    if (url === "/api/board") {
      boardFetches += 1;
      if (opts.failAfterFirst && boardFetches > 1) throw new Error("network down");
      return jsonResponse(200, data);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const run = new Function(
    "document",
    "window",
    "fetch",
    "setInterval",
    "clearInterval",
    "setTimeout",
    "clearTimeout",
    pageScript(renderBoardPage("catalog-test"))
  );
  run(
    documentStub,
    windowStub,
    fetchImpl,
    () => 1,
    () => {},
    () => 1,
    () => {}
  );
  const el = (id: string) => {
    const found = byId.get(id);
    if (!found) throw new Error(`missing #${id}`);
    return found;
  };
  const allRows = () =>
    ["needs-groups", "run-lists", "waiting-groups"].flatMap((id) =>
      descendants(el(id)).filter((item) => item.tag === "li" && hasClass(item, "row"))
    );
  const row = (label: string) => {
    const found = allRows().find((item) => {
      const reason = descendants(item).find((child) => hasClass(child, "reason"));
      return reason !== undefined && reason.textContent.startsWith(label + " ·");
    });
    if (!found) throw new Error(`missing row ${label}`);
    return found;
  };
  const settle = async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  };
  return {
    el,
    allRows,
    row,
    select(label: string) {
      row(label).emit("click");
      return el("inspector");
    },
    chooseForge(next: string) {
      const forgeSwitch = el("forge-switch");
      forgeSwitch.value = next;
      forgeSwitch.emit("change", { target: forgeSwitch });
    },
    settle,
    async refresh() {
      el("refresh").emit("click");
      await settle();
    },
  };
}

function sha(n: number): string {
  return n.toString(16).padStart(40, "0");
}

async function fixtureData(): Promise<Record<string, unknown>> {
  const store = new MemoryReviewJobStore();
  await store.enqueue(makeJob({ delivery: "d-running", prNumber: 50, headSha: sha(50) }));
  const running = await store.lease("worker", 60_000);
  if (!running) throw new Error("expected a running review lease");

  await store.enqueue(makeJob({ delivery: "d-review-failed", prNumber: 7, headSha: sha(7) }));
  const failedReview = await store.lease("worker", 60_000);
  if (!failedReview) throw new Error("expected a failed review lease");
  await store.saveResult(failedReview.id, "worker", { kind: "error", error: "boom" });
  await store.markPublished(failedReview.id, "worker", { state: "failed", reason: "boom" });

  await store.enqueueIssue(
    makeIssueJob({ delivery: "d-followup-failed", issueNumber: 18, mode: "follow-up", prNumber: 8, headSha: sha(8) })
  );
  const failedFollowUp = await store.lease("worker", 60_000, new Date(), ["follow-up"]);
  if (!failedFollowUp) throw new Error("expected a failed follow-up lease");
  await store.saveResult(failedFollowUp.id, "worker", { kind: "error", error: "Jumi failed: max attempts exceeded" });
  await store.markPublished(failedFollowUp.id, "worker", {
    state: "failed",
    reason: "Jumi failed: max attempts exceeded",
  });

  await store.enqueueIssue(makeIssueJob({ delivery: "d-implement", issueNumber: 15 }));
  const blockedImplement = await store.lease("worker", 60_000, new Date(), ["implement"]);
  if (!blockedImplement) throw new Error("expected an implement lease");
  await store.saveResult(blockedImplement.id, "worker", { kind: "skip", reason: "blocked on #99" });
  await store.markPublished(blockedImplement.id, "worker", { state: "skipped", reason: "blocked on #99" });

  await store.enqueueIssue(
    makeIssueJob({
      delivery: "d-inflight-followup",
      owner: "acme",
      repo: "demo",
      issueNumber: 12,
      mode: "follow-up",
      prNumber: 34,
      headSha: sha(34),
    })
  );
  await store.enqueueIssue(
    makeIssueJob({
      delivery: "d-inflight-conflict",
      owner: "acme",
      repo: "demo",
      issueNumber: 13,
      mode: "conflict",
      prNumber: 35,
      headSha: sha(35),
    })
  );

  await store.sits.remember("acme", "demo", 22, "waiting-maintainer");
  await store.sits.rememberMaintainerWait?.("acme", "demo", 22, sha(22));
  await store.sits.remember("acme", "demo", 23, "waiting-maintainer");
  await store.sits.remember("acme", "demo", 24, "no-changes");
  await store.sits.remember("acme", "demo", 25, "conflict-ignored");
  await store.sits.remember("acme", "demo", 26, "not-labeled");

  const now = Date.now();
  const runningRow = store.rows.find((row) => row.prNumber === 50 && row.state === "leased");
  if (!runningRow) throw new Error("missing running row");
  runningRow.createdAt = now - 300_000;
  const failedRow = store.rows.find((row) => row.prNumber === 7 && row.state === "failed");
  if (!failedRow) throw new Error("missing failed review row");
  failedRow.createdAt = now - 125_000;

  const groups = await buildBoardGroups(store, "gitea");
  const strictGroups = await buildBoardGroups(
    {
      listInflight: async () => [],
      sits: { list: async () => [] },
      strictSlots: {
        listNeedsKick: async () => [
          {
            owner: "acme",
            repo: "demo",
            baseBranch: "main",
            prNumber: 101,
            headSha: sha(101),
            lastError: "refresh retries exhausted",
          },
        ],
      },
    } as never,
    "gitea"
  );
  groups.needs_kick.push(...strictGroups.needs_kick);
  return {
    forge: "gitea",
    forgeUrl: "https://gitea.example",
    catalog: "catalog-test",
    in_progress: groups.in_progress,
    needs_kick: groups.needs_kick,
    sitting: groups.sitting,
    peers: {},
  };
}

describe("operator board rows and links (#1525)", () => {
  test("rendered fixture shows messages, ages, known-object links, and unknown-object details", async () => {
    const probe = bootBoard(await fixtureData());
    await probe.settle();

    // The failed review is a timestamped attention row: one-line message and
    // relative age are on the row; the detail keeps the full message and link.
    const failedRow = probe.row("kirmanak/demo#7");
    expect(findClass(failedRow, "row-message")[0]?.textContent).toBe("Review failed: boom — ready to requeue.");
    expect(findClass(failedRow, "row-age")[0]?.textContent).toBe("2m ago");
    const failedLinks = anchorsIn(failedRow);
    expect(failedLinks).toHaveLength(1);
    expect(failedLinks[0]?.textContent).toBe("kirmanak/demo#7");
    expect(failedLinks[0]?.href).toBe("https://gitea.example/kirmanak/demo/pulls/7");
    expect(failedLinks[0]?.target).toBe("_blank");
    expect(failedLinks[0]?.rel).toBe("noopener");

    const expectedLinks: Array<[string, string]> = [
      ["kirmanak/demo#7", "https://gitea.example/kirmanak/demo/pulls/7"],
      ["kirmanak/demo#8", "https://gitea.example/kirmanak/demo/pulls/8"],
      ["kirmanak/demo#15", "https://gitea.example/kirmanak/demo/issues/15"],
      ["acme/demo#22", "https://gitea.example/acme/demo/pulls/22"],
      ["acme/demo#101", "https://gitea.example/acme/demo/pulls/101"],
    ];
    for (const [label, href] of expectedLinks) {
      const anchors = anchorsIn(probe.row(label));
      expect(anchors).toHaveLength(1);
      expect(anchors[0]?.href).toBe(href);
      expect(anchors[0]?.target).toBe("_blank");
      expect(anchors[0]?.rel).toBe("noopener");
      expect(anchors[0]?.textContent).toBe(label);
    }

    // Unknown object types never guess a link: unverified sit, in-flight
    // follow-up (displaying the issue number), and in-flight conflict.
    for (const label of ["acme/demo#23", "acme/demo#12", "acme/demo#13"]) {
      expect(anchorsIn(probe.row(label))).toHaveLength(0);
    }
    // A row without a timestamp invents no age; timestamped sit rows do.
    expect(findClass(probe.row("acme/demo#101"), "row-age")).toHaveLength(0);
    expect(findClass(probe.row("acme/demo#22"), "row-age")[0]?.textContent).toMatch(/^\d+[smhd] ago$/);

    // Detail shows the same full message and link, and explains uncertainty
    // for rows whose object type is unknown.
    for (const [label, href] of expectedLinks) {
      const inspector = probe.select(label);
      expect(descendants(inspector).some((el) => el.href === href)).toBe(true);
      expect(anchorsIn(inspector).some((el) => el.textContent === label)).toBe(true);
    }
    const failedDetail = probe.select("kirmanak/demo#7");
    expect(findClass(failedDetail, "detail-message")[0]?.textContent).toBe("Review failed: boom — ready to requeue.");
    for (const label of ["acme/demo#23", "acme/demo#12", "acme/demo#13"]) {
      const inspector = probe.select(label);
      expect(anchorsIn(inspector)).toHaveLength(0);
      expect(inspector.textContent).toContain("Object type unknown");
    }
    expect(findClass(probe.select("acme/demo#23"), "detail-message")[0]?.textContent).toContain("Unverified wait");
    expect(findClass(probe.select("acme/demo#12"), "detail-message")[0]?.textContent).toBe("Queued");

    // A running row never says it is waiting.
    const runningRow = probe.row("kirmanak/demo#50");
    expect(runningRow.textContent).not.toContain("Waiting");
    expect(runningRow.textContent).toContain("Running — no board action");
  });

  test("detail omits the no-action line on kickable rows when the row is conflict-ignored, stale, or catalog-mismatched", async () => {
    // A conflict left to the author offers no board action; the detail says so
    // and never shows the old removal prompt.
    const probe = bootBoard(await fixtureData());
    await probe.settle();
    const conflictDetail = probe.select("acme/demo#25");
    expect(findClass(conflictDetail, "status-line")).toHaveLength(0);
    expect(conflictDetail.textContent).toContain("Left to author");
    expect(conflictDetail.textContent).not.toContain("Report conflict left to author (no job queued)");
    expect(descendants(conflictDetail).filter((el) => el.tag === "button")).toHaveLength(0);

    // A kickable failed row stays actionable once data is fresh; a stale page
    // explains the block in confirmBlock and does not call the row inactive.
    const stale = bootBoard(await fixtureData(), { failAfterFirst: true });
    await stale.settle();
    await stale.refresh();
    const staleDetail = stale.select("kirmanak/demo#7");
    expect(findClass(staleDetail, "status-line")).toHaveLength(0);
    expect(staleDetail.textContent).not.toContain("no board action");
    expect(staleDetail.textContent).toContain("Data is stale");
    expect(findClass(staleDetail, "detail-message")[0]?.textContent).toBe("Review failed: boom — ready to requeue.");

    // A kickable dismissal sit is not called "Waiting — no board action"
    // merely because the page is stale; confirmBlock explains the block.
    const staleSitRow = stale.row("acme/demo#26");
    expect(staleSitRow.textContent).not.toContain("no board action");
    const staleSitDetail = stale.select("acme/demo#26");
    expect(findClass(staleSitDetail, "status-line")).toHaveLength(0);
    expect(staleSitDetail.textContent).not.toContain("no board action");
    expect(staleSitDetail.textContent).not.toContain("Waiting");
    expect(staleSitDetail.textContent).toContain("Data is stale");

    // A kick-catalog mismatch also reports the refresh needed instead of a
    // contradictory no-action line under the failure headline.
    const mismatch = bootBoard({ ...(await fixtureData()), catalog: "old-catalog" });
    await mismatch.settle();
    const mismatchDetail = mismatch.select("kirmanak/demo#7");
    expect(findClass(mismatchDetail, "status-line")).toHaveLength(0);
    expect(mismatchDetail.textContent).not.toContain("no board action");
    expect(mismatchDetail.textContent).toContain("refresh to get the latest kick list");

    // The same dismissal sit under a catalog mismatch also omits the
    // contradictory no-action line and explains the refresh instead.
    const mismatchSitRow = mismatch.row("acme/demo#26");
    expect(mismatchSitRow.textContent).not.toContain("no board action");
    const mismatchSitDetail = mismatch.select("acme/demo#26");
    expect(findClass(mismatchSitDetail, "status-line")).toHaveLength(0);
    expect(mismatchSitDetail.textContent).not.toContain("no board action");
    expect(mismatchSitDetail.textContent).not.toContain("Waiting");
    expect(mismatchSitDetail.textContent).toContain("refresh to get the latest kick list");

    // Rows with no usable kick still carry the status line in the detail.
    const runningDetail = probe.select("kirmanak/demo#50");
    expect(findClass(runningDetail, "status-line")[0]?.textContent).toBe("Running — no board action");
  });

  test("empty attention groups stay closed without a none sentence; waiting groups use plain sentences in person-first order", async () => {
    const probe = bootBoard(await fixtureData());
    await probe.settle();
    const needsGroups = probe.el("needs-groups").children.filter((child) => child.tag === "details");
    const verdict = needsGroups.find((group) => group.dataset.group === "needs-verdict");
    expect(verdict).toBeDefined();
    expect(verdict?.open).toBe(false);
    expect(verdict?.textContent).not.toContain("None — nothing in this group.");
    const verdictSummary = verdict?.children.find((child) => child.tag === "summary");
    expect(verdictSummary?.textContent).toContain("Published findings (0)");
    expect(verdictSummary?.textContent).toContain("reruns the review on the same commit");
    expect(verdictSummary?.textContent).not.toContain("requeue to address it");
    expect(verdictSummary?.children.some((child) => child.className === "why")).toBe(true);
    const execGroup = needsGroups.find((group) => group.dataset.group === "needs-exec-failure");
    expect(execGroup?.open).toBe(true);
    expect(execGroup?.children.find((child) => child.tag === "summary")?.textContent).toContain(
      "Review execution failed (1)"
    );

    const waitingGroups = probe.el("waiting-groups").children.filter((child) => child.tag === "details");
    const titles = waitingGroups.map(
      (group) => group.children.find((child) => child.tag === "summary")?.textContent ?? ""
    );
    expect(titles).toHaveLength(4);
    for (const code of [
      "no-changes",
      "conflict-ignored",
      "waiting-maintainer",
      "not-labeled",
      "strict-refresh-needs-kick",
    ]) {
      for (const title of titles) expect(title).not.toContain(code);
    }
    const personIndex = titles.findIndex((title) => title.includes("Pull is not labeled for pickup."));
    const conflictIndex = titles.findIndex((title) => title.includes("conflicted, left to author (ignore label)"));
    const finishedIndex = titles.findIndex((title) => title.includes("Finished with nothing to ship."));
    expect(personIndex).toBeGreaterThanOrEqual(0);
    expect(conflictIndex).toBeGreaterThan(personIndex);
    expect(finishedIndex).toBeGreaterThan(personIndex);
  });

  test("narrow viewport choosing a row opens its message, link, age, and action in the sheet", async () => {
    const probe = bootBoard(await fixtureData(), { narrow: true });
    await probe.settle();
    expect(probe.el("sheet-wrap").hidden).toBe(true);

    // A row with no action still opens its detail where the operator is.
    probe.row("kirmanak/demo#50").emit("click");
    const sheetWrap = probe.el("sheet-wrap");
    const sheet = probe.el("sheet");
    expect(sheetWrap.hidden).toBe(false);
    expect(findClass(sheet, "detail-message")[0]?.textContent).toBe("Review is running.");
    expect(sheet.textContent).toContain("5m ago");
    expect(sheet.textContent).toContain("Running — no board action");
    expect(sheet.textContent).not.toMatch(/waiting/i);
    const runningLink = anchorsIn(sheet).find((el) => el.href === "https://gitea.example/kirmanak/demo/pulls/50");
    expect(runningLink).toBeDefined();
    expect(runningLink?.target).toBe("_blank");
    expect(descendants(sheet).filter((el) => el.tag === "button")).toHaveLength(0);

    // An actionable row opens the same detail plus its action in the sheet.
    probe.row("kirmanak/demo#7").emit("click");
    expect(sheetWrap.hidden).toBe(false);
    expect(findClass(sheet, "detail-message")[0]?.textContent).toBe("Review failed: boom — ready to requeue.");
    expect(sheet.textContent).toContain("2m ago");
    expect(sheet.textContent).toContain("Requeue review");
    expect(anchorsIn(sheet).some((el) => el.href === "https://gitea.example/kirmanak/demo/pulls/7")).toBe(true);
  });

  test("GitHub uses pull and issue paths and peer URLs stay validated", async () => {
    const peerData = (peerForgeUrl: string) => ({
      forge: "gitea",
      forgeUrl: "https://gitea.example",
      catalog: "catalog-test",
      in_progress: [],
      needs_kick: [],
      sitting: [],
      peers: {
        github: {
          available: true,
          forge: "github",
          forgeUrl: peerForgeUrl,
          in_progress: [
            {
              reason: "review queued",
              message: "Review is queued and waiting for a worker.",
              owner: "o",
              repo: "r",
              number: 1,
              kind: "review",
              forge: "github",
              createdAt: Date.now() - 60_000,
            },
          ],
          needs_kick: [
            {
              reason: "implement skipped",
              message: "blocked on #2",
              owner: "o",
              repo: "r",
              number: 2,
              kind: "implement",
              forge: "github",
              createdAt: Date.now() - 60_000,
            },
          ],
          sitting: [
            {
              reason: "waiting-maintainer",
              message: "Waiting on a maintainer answer.",
              owner: "o",
              repo: "r",
              number: 3,
              kind: "sit",
              forge: "github",
              isPull: true,
              decidedAt: Date.now() - 60_000,
            },
            {
              reason: "waiting-maintainer",
              message: "Unverified wait: no explicit PR identity. Verify on the forge before retiring.",
              owner: "o",
              repo: "r",
              number: 4,
              kind: "sit",
              forge: "github",
              unverified: true,
              decidedAt: Date.now() - 60_000,
            },
          ],
        },
      },
    });
    const probe = bootBoard(peerData("https://github.example/"));
    await probe.settle();
    probe.chooseForge("github");
    expect(anchorsIn(probe.row("o/r#1"))[0]?.href).toBe("https://github.example/o/r/pull/1");
    expect(anchorsIn(probe.row("o/r#2"))[0]?.href).toBe("https://github.example/o/r/issues/2");
    expect(anchorsIn(probe.row("o/r#3"))[0]?.href).toBe("https://github.example/o/r/pull/3");
    expect(anchorsIn(probe.row("o/r#4"))).toHaveLength(0);

    // An invalid peer base URL is not rendered as a link.
    const invalidPeer = bootBoard(peerData("javascript:alert(1)"));
    await invalidPeer.settle();
    invalidPeer.chooseForge("github");
    expect(anchorsIn(invalidPeer.row("o/r#1"))).toHaveLength(0);
    expect(anchorsIn(invalidPeer.row("o/r#3"))).toHaveLength(0);

    // No usable local base URL omits the link too.
    const noLocalBase = bootBoard({
      forge: "gitea",
      forgeUrl: "",
      catalog: "catalog-test",
      in_progress: [
        {
          reason: "review queued",
          message: "Review is queued and waiting for a worker.",
          owner: "o",
          repo: "r",
          number: 5,
          kind: "review",
          createdAt: Date.now() - 60_000,
        },
      ],
      needs_kick: [],
      sitting: [],
      peers: {},
    });
    await noLocalBase.settle();
    expect(anchorsIn(noLocalBase.row("o/r#5"))).toHaveLength(0);
  });
});
