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

  test("mixed-case owner/repo still links the verified wait", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("Acme", "Demo", 892, "waiting-maintainer");
    await store.sits.rememberMaintainerWait?.("ACME", "DEMO", 892, HEAD);
    // Cross-case reads share one entry.
    expect((await store.sits.getMaintainerWait?.("acme", "demo", 892))?.headSha).toBe(HEAD);
    expect((await store.sits.listMaintainerWaits?.())?.length).toBe(1);
    const groups = await buildBoardGroups(store, "gitea");
    const verified = groups.sitting.find((i) => i.number === 892);
    expect(verified?.isPull).toBe(true);
    expect(verified?.headSha).toBe(HEAD);
    expect(verified?.unverified).toBeUndefined();
    expect(boardAttentionKindOf(verified!)).toBe("answer-needed");
    // Cross-case clear removes the same entry.
    await store.sits.clearMaintainerWait?.("acme", "demo", 892);
    expect(await store.sits.getMaintainerWait?.("Acme", "Demo", 892)).toBeUndefined();
  });

  test("mixed-case close marker still suppresses the PR wait", async () => {
    const store = new MemoryReviewJobStore();
    await store.sits.remember("Acme", "Demo", 892, "waiting-maintainer");
    await store.sits.rememberMaintainerWait?.("acme", "demo", 892, HEAD);
    await store.sits.markPullClosed?.("ACME", "demo", 892);
    const groups = await buildBoardGroups(store);
    expect(groups.sitting.some((i) => i.number === 892)).toBe(false);
    expect(groups.needs_kick.some((i) => i.number === 892)).toBe(false);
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
    const olderAt = Date.parse("2026-11-19T00:00:00Z");
    const newerAt = Date.parse("2026-11-20T00:00:00Z");
    // Older wait on the same head; the delayed completion snapshots it.
    await sits.rememberMaintainerWait?.("acme", "demo", 127, HEAD, olderAt);
    const { clearSettledMaintainerWaitBestEffort } = await import("../src/router_sits.ts");
    const expected = (await sits.getMaintainerWait?.("acme", "demo", 127))?.decidedAt;
    // Older completion for a different head must not clear.
    const keptHead = await clearSettledMaintainerWaitBestEffort(sits, "acme", "demo", 127, HEAD2, undefined, expected);
    expect(keptHead).toBe(false);
    expect((await sits.get("acme", "demo", 127))?.reason).toBe("waiting-maintainer");
    // A newer question overwrites the single per-PR row on the same head.
    await sits.rememberMaintainerWait?.("acme", "demo", 127, HEAD, newerAt);
    // The delayed older completion (stale snapshot version) must not clear it.
    const keptSameHead = await clearSettledMaintainerWaitBestEffort(
      sits,
      "acme",
      "demo",
      127,
      HEAD,
      undefined,
      expected
    );
    expect(keptSameHead).toBe(false);
    expect((await sits.get("acme", "demo", 127))?.reason).toBe("waiting-maintainer");
    expect((await sits.getMaintainerWait?.("acme", "demo", 127))?.headSha).toBe(HEAD);
    // The matching (current-version) completion clears.
    const current = (await sits.getMaintainerWait?.("acme", "demo", 127))?.decidedAt;
    const cleared = await clearSettledMaintainerWaitBestEffort(sits, "acme", "demo", 127, HEAD, undefined, current);
    expect(cleared).toBe(true);
    expect(await sits.get("acme", "demo", 127)).toBeUndefined();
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

  test("legacy retire keeps live waits; clears only on conclusive forge staleness", async () => {
    const { retireStaleBoardWait } = await import("../src/board_maintainer_waits.ts");
    async function legacySits() {
      const sits = new MemoryRouterSitStore();
      await sits.remember("acme", "demo", 892, "waiting-maintainer");
      return sits;
    }
    const logs: string[] = [];
    const log = (m: string) => logs.push(m);
    // No forge read: a live legacy wait must stay visible.
    const noForgeSits = await legacySits();
    expect(await retireStaleBoardWait(noForgeSits, "acme", "demo", 892, "waiting-maintainer", log)).toBe("blocked");
    expect((await noForgeSits.get("acme", "demo", 892))?.reason).toBe("waiting-maintainer");
    // Open PR: blocked, row kept.
    const openSits = await legacySits();
    expect(
      await retireStaleBoardWait(openSits, "acme", "demo", 892, "waiting-maintainer", log, {
        getPR: async () => ({ state: "open", merged: false }),
      })
    ).toBe("blocked");
    expect((await openSits.get("acme", "demo", 892))?.reason).toBe("waiting-maintainer");
    // Merged PR: stale, row cleared.
    const mergedSits = await legacySits();
    const merged = await retireStaleBoardWait(mergedSits, "acme", "demo", 892, "waiting-maintainer", log, {
      getPR: async () => ({ state: "closed", merged: true }),
    });
    expect(typeof merged).toBe("object");
    expect(await mergedSits.get("acme", "demo", 892)).toBeUndefined();
    // Verified PR-backed waits are never retireable here, even when merged.
    const verifiedSits = await legacySits();
    await verifiedSits.rememberMaintainerWait?.("acme", "demo", 892, HEAD);
    expect(
      await retireStaleBoardWait(verifiedSits, "acme", "demo", 892, "waiting-maintainer", log, {
        getPR: async () => ({ state: "closed", merged: true }),
      })
    ).toBe("blocked");
    expect((await verifiedSits.get("acme", "demo", 892))?.reason).toBe("waiting-maintainer");
  });

  test("bare sit-clear keeps a live legacy wait and retires a merged one", async () => {
    const { createBoardFetchHandler } = await import("../src/board.ts");
    const kickRequest = (body: unknown) =>
      new Request("https://board.test/api/board/kick", {
        method: "POST",
        headers: new Headers({ "Content-Type": "application/json", "X-Forwarded-User": "operator" }),
        body: JSON.stringify(body),
      });
    // Open PR: the bare POST must not hide the live wait.
    const openStore = new MemoryReviewJobStore();
    await openStore.sits.remember("acme", "demo", 892, "waiting-maintainer");
    const openHandler = createBoardFetchHandler({
      store: openStore,
      getGrantNotice: () => undefined,
      logger: () => {},
      forgeApi: {
        getPR: async () => ({ state: "open", merged: false }),
        closePullRequest: async () => ({}),
        reopenPullRequest: async () => ({}),
        getRepo: async () => ({}),
      },
    });
    const openRes = await openHandler(kickRequest({ owner: "acme", repo: "demo", number: 892 }));
    expect(openRes.status).toBe(409);
    expect((await openStore.sits.get("acme", "demo", 892))?.reason).toBe("waiting-maintainer");
    // Merged PR: conclusive forge staleness retires the legacy row.
    const mergedStore = new MemoryReviewJobStore();
    await mergedStore.sits.remember("acme", "demo", 892, "waiting-maintainer");
    const mergedHandler = createBoardFetchHandler({
      store: mergedStore,
      getGrantNotice: () => undefined,
      logger: () => {},
      forgeApi: {
        getPR: async () => ({ state: "closed", merged: true }),
        closePullRequest: async () => ({}),
        reopenPullRequest: async () => ({}),
        getRepo: async () => ({}),
      },
    });
    const mergedRes = await mergedHandler(kickRequest({ owner: "acme", repo: "demo", number: 892 }));
    expect(mergedRes.status).toBe(200);
    expect(await mergedStore.sits.get("acme", "demo", 892)).toBeUndefined();
  });

  test("server sit-link helper matches the inline browser rule", async () => {
    const { maintainerWaitSitHref } = await import("../src/board_maintainer_waits.ts");
    const verified = { reason: "waiting-maintainer", unverified: undefined, isPull: true as const, forge: "github" };
    expect(
      maintainerWaitSitHref({ ...verified, base: "https://forge.example", owner: "acme", repo: "demo", number: 892 })
    ).toBe("https://forge.example/acme/demo/pull/892");
    expect(
      maintainerWaitSitHref({
        ...verified,
        forge: "gitea",
        base: "https://forge.example",
        owner: "acme",
        repo: "demo",
        number: 892,
      })
    ).toBe("https://forge.example/acme/demo/pulls/892");
    expect(
      maintainerWaitSitHref({
        ...verified,
        unverified: true,
        base: "https://forge.example",
        owner: "acme",
        repo: "demo",
        number: 892,
      })
    ).toBeNull();
    expect(
      maintainerWaitSitHref({
        reason: "shared-ci-wait",
        unverified: undefined,
        isPull: undefined,
        forge: "gitea",
        base: "https://forge.example",
        owner: "acme",
        repo: "demo",
        number: 893,
      })
    ).toBeNull();
  });

  test("served board page links verified sits inline without an undefined helper", async () => {
    const { renderBoardPage } = await import("../src/board.ts");
    const html = renderBoardPage("deadbeef");
    expect(html).not.toContain("maintainerWaitSitHref(");
    expect(html).toContain('if (item.reason !== "waiting-maintainer"');
  });
});
