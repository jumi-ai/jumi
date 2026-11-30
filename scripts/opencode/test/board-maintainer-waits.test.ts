import { describe, expect, test } from "bun:test";
import { boardAttentionKindOf, buildBoardGroups } from "../src/board.ts";
import { settleFollowUpHold } from "../src/hold_settlement.ts";
import { verifyLegacyMaintainerWait } from "../src/maintainer_wait_verify.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { MemoryRouterSitStore, normalizeSitReason } from "../src/router_sits.ts";
import { MemorySkipLatchStore } from "../src/skip_latches.ts";
import { markSuggestionHoldConsumed } from "../src/suggestion_hold.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeComment, makePR, makeUser } from "./fixtures.ts";

const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

describe("board maintainer waits (#1094)", () => {
  test("shared-CI waits never masquerade as maintainer questions", () => {
    expect(normalizeSitReason("waiting on #7 (check build)")).toBe("shared-ci-wait");
    expect(normalizeSitReason("waiting on maintainer")).toBe("waiting-maintainer");
    expect(normalizeSitReason("waiting-maintainer")).toBe("waiting-maintainer");
    expect(normalizeSitReason("maintainer hold kept: foo")).toBe("waiting-maintainer");
  });

  test("verified maintainer wait links to its PR; shared and legacy do not infer", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("acme", "demo", 892, "waiting-maintainer");
    await store.sits.rememberMaintainerWait?.("acme", "demo", 892, HEAD);
    await store.sits.remember("acme", "demo", 893, "shared-ci-wait");
    await store.sits.remember("acme", "demo", 894, "waiting-maintainer");
    const groups = await buildBoardGroups(store, "gitea");
    const verified = groups.sitting.find((i) => i.number === 892);
    const shared = groups.sitting.find((i) => i.number === 893);
    const legacy = groups.sitting.find((i) => i.number === 894);
    expect(verified?.isPull).toBe(true);
    expect(verified?.headSha).toBe(HEAD);
    expect(verified?.unverified).toBeUndefined();
    expect(boardAttentionKindOf(verified!)).toBe("answer-needed");
    expect(shared?.isPull).toBeUndefined();
    expect(boardAttentionKindOf(shared!)).toBe("waiting");
    expect(legacy?.unverified).toBe(true);
    expect(boardAttentionKindOf(legacy!)).toBe("waiting");
    expect(legacy?.message?.toLowerCase()).toContain("unverified");
  });

  test("peer rows keep their forge for PR links", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("acme", "demo", 892, "waiting-maintainer");
    await store.sits.rememberMaintainerWait?.("acme", "demo", 892, HEAD);
    const groups = await buildBoardGroups(store, "github");
    const verified = groups.sitting.find((i) => i.number === 892);
    expect(verified?.forge).toBe("github");
    expect(verified?.isPull).toBe(true);
  });

  test("closure outside the old capped prefix still suppresses the PR wait", async () => {
    const store = new MemoryReviewJobStore();
    // Fill the capped prefix with earlier keys so the target falls past 500.
    for (let n = 1; n <= 500; n++) {
      await store.sits.markPullClosed?.("aaa", "aaa", n);
    }
    await store.sits.remember("zzz", "zzz", 892, "waiting-maintainer");
    await store.sits.rememberMaintainerWait?.("zzz", "zzz", 892, HEAD);
    await store.sits.markPullClosed?.("zzz", "zzz", 892);
    // The capped list drops the target, but the per-key ledger check sees it.
    const listed = (await store.sits.listClosedPulls?.()) ?? [];
    expect(listed.some((r) => r.owner === "zzz" && r.number === 892)).toBe(false);
    expect(await store.sits.isPullClosed?.("zzz", "zzz", 892)).toBe(true);
    const groups = await buildBoardGroups(store);
    expect(groups.sitting.some((i) => i.number === 892)).toBe(false);
    expect(groups.needs_kick.some((i) => i.number === 892)).toBe(false);
  });

  test("reopen plus a fresh question shows the fresh wait without reviving the old one", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("acme", "demo", 892, "waiting-maintainer");
    await store.sits.rememberMaintainerWait?.("acme", "demo", 892, HEAD);
    await store.sits.markPullClosed?.("acme", "demo", 892);
    expect((await buildBoardGroups(store)).sitting).toHaveLength(0);
    // Reopen clears the marker; the old wait stays cleared.
    await store.sits.clearPullClosed?.("acme", "demo", 892);
    await store.sits.clear("acme", "demo", 892);
    await store.sits.clearMaintainerWait?.("acme", "demo", 892);
    // Fresh question on a new head.
    await store.sits.remember("acme", "demo", 892, "waiting-maintainer");
    await store.sits.rememberMaintainerWait?.("acme", "demo", 892, HEAD2);
    const groups = await buildBoardGroups(store);
    const fresh = groups.sitting.find((i) => i.number === 892);
    expect(fresh?.isPull).toBe(true);
    expect(fresh?.headSha).toBe(HEAD2);
    expect(boardAttentionKindOf(fresh!)).toBe("answer-needed");
  });

  test("successful settlement clears the matching wait; rejected status write keeps it", async () => {
    const latchKey = { owner: "acme", repo: "demo", issueNumber: 12 };
    const pr = makePR({ number: 127, state: "open" } as never);
    // Minimal Jumi review with one open maintainer question is covered by the
    // existing hold_settlement fixtures; here we exercise the sit-clear gate
    // with a suggestion-only hold so the forge fake stays small.
    const summary = [
      "<!-- jumi-review:acme/demo#127 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${HEAD}\``,
      "",
      "src/foo.ts:12: 💡 suggestion: extract a helper",
      "<!-- jumi-check: success; 1 suggestion -->",
    ].join("\n");
    const review = {
      id: 1,
      body: summary,
      user: makeUser({ login: "jumi" }),
      commit_id: HEAD,
      submitted_at: "2026-11-19T18:29:20Z",
      updated_at: "2026-11-19T18:29:20Z",
    };
    async function runWith(createCommitStatus: (s: { state: string }) => Promise<unknown>) {
      const sits = new MemoryRouterSitStore();
      await sits.remember("acme", "demo", 127, "waiting-maintainer");
      await sits.rememberMaintainerWait?.("acme", "demo", 127, HEAD);
      const latches = new MemorySkipLatchStore();
      await markSuggestionHoldConsumed(latches, latchKey, HEAD, 1);
      const api = makeIssueApi({
        listOpenPulls: async () => [{ ...pr, number: 127, head: { sha: HEAD } }],
        getPR: async () => ({
          ...pr,
          number: 127,
          head: { sha: HEAD },
          html_url: "https://example.test/acme/demo/pulls/127",
        }),
        listIssueComments: async () => [],
        listPullReviews: async () => [review],
        listPullReviewComments: async () => [],
        createCommitStatus: (async (_o: string, _r: string, _s: string, status: { state: string }) => {
          await createCommitStatus(status);
          return status as never;
        }) as never,
        getRepoFile: async () => ({ found: false }),
        listCommitStatuses: async () => [],
      } as never);
      const logged: string[] = [];
      await settleFollowUpHold({
        api,
        owner: "acme",
        repo: "demo",
        prNumber: 127,
        sits,
        latches,
        latchKey,
        intent: { kind: "completed" },
        botUsername: "jumi",
        defaultBranch: "main",
        log: (m) => logged.push(m),
      });
      return { sits, logged };
    }
    const ok = await runWith(async () => undefined);
    expect(await ok.sits.get("acme", "demo", 127)).toBeUndefined();
    const failing = await runWith(async () => {
      throw new Error("rejected");
    });
    expect((await failing.sits.get("acme", "demo", 127))?.reason).toBe("waiting-maintainer");
    expect(failing.logged.some((l) => l.includes("failed to post status"))).toBe(true);
    expect(failing.logged.some((l) => l.includes("maintainer hold released"))).toBe(false);
  });

  test("delayed older completion does not clear a newer same-head wait", async () => {
    const sits = new MemoryRouterSitStore();
    await sits.remember("acme", "demo", 127, "waiting-maintainer");
    // Newer wait on the same head.
    await sits.rememberMaintainerWait?.("acme", "demo", 127, HEAD);
    const { clearSettledMaintainerWaitBestEffort } = await import("../src/router_sits.ts");
    // Older completion for a different head must not clear.
    const kept = await clearSettledMaintainerWaitBestEffort(sits, "acme", "demo", 127, HEAD2);
    expect(kept).toBe(false);
    expect((await sits.get("acme", "demo", 127))?.reason).toBe("waiting-maintainer");
  });

  test("legacy stale versus ambiguous verification", async () => {
    const merged = await verifyLegacyMaintainerWait(
      { getPR: async () => ({ state: "closed", merged: true }) },
      "acme",
      "demo",
      892
    );
    expect(merged).toEqual({ stale: true, reason: "merged" });
    const closed = await verifyLegacyMaintainerWait(
      { getPR: async () => ({ state: "closed", merged: false }) },
      "acme",
      "demo",
      892
    );
    expect(closed).toEqual({ stale: true, reason: "closed" });
    const open = await verifyLegacyMaintainerWait(
      { getPR: async () => ({ state: "open", merged: false }) },
      "acme",
      "demo",
      892
    );
    expect(open).toEqual({ stale: false, reason: "open" });
    const unverified = await verifyLegacyMaintainerWait(undefined, "acme", "demo", 892);
    expect(unverified).toEqual({ stale: false, reason: "unverified" });
    const ambiguous = await verifyLegacyMaintainerWait(
      {
        getPR: async () => ({ state: "open", merged: false }),
        listCommitStatuses: async () => [],
      },
      "acme",
      "demo",
      892,
      { headSha: HEAD }
    );
    expect(ambiguous).toEqual({ stale: false, reason: "ambiguous" });
  });
});
