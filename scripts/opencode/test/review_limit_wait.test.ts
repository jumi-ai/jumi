import { afterEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MAX_API_KEY_USD_PER_MONTH_ENV } from "../src/api_key_spend.ts";
import { CI_FAILED_REASON, CI_PENDING_REASON } from "../src/ci.ts";
import { GithubAPI } from "../src/github_api.ts";
import { encodeLimitWaitMarker, MAX_MODEL_RUNS_PER_24H_ENV } from "../src/model_run_limit.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import { findPiRecoveryStatus } from "../src/pi_review_effects.ts";
import { REPO_MODE_OFF_REASON } from "../src/repo_settings.ts";
import { ownerUnreadableError } from "../src/repo_settings_owner.ts";
import type { ReviewApi } from "../src/review.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import {
  finishReviewLimitWaitForClosedPull,
  finishReviewLimitWaitsForRepo,
  isReviewLimitWaitDescription,
  postReviewRunningAfterLimitWait,
  REVIEW_PLAIN_PENDING_DESCRIPTION,
  REVIEW_RUNNING_DESCRIPTION,
  reconcileReviewLimitWaitAfterPark,
  reconcileReviewLimitWaitForRow,
  reconcileReviewLimitWaitOnTick,
  reviewLimitWaitDescription,
} from "../src/review_limit_wait.ts";
import { processEngineTick, reclaimExpiredJobs } from "../src/server.ts";
import { MAX_QUOTA_PERCENT_5H_ENV, MAX_QUOTA_PERCENT_WEEKLY_ENV } from "../src/subscription_quota.ts";
import { maintainerHoldPendingDescription } from "../src/verdict.ts";
import { settleReviewsForClosedPull } from "../src/worker_pr_close.ts";
import { type ForgePreset, forEachForge, makeReviewApi } from "./fakes/forge.ts";
import { makeConfig, makeFile, makeJob, makePR, makeRepo } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { frozenGit } from "./harness/git.ts";
import { makeLoopback } from "./harness/loopback.ts";
import { withTempDirs, withWorkspace } from "./harness/temp.ts";

const T0 = Date.UTC(2026, 11, 31, 6, 0, 0); // 2026-12-31 06:00 UTC
const NINE = Date.UTC(2026, 11, 31, 9, 0, 0);

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});
let restoreUnsandboxed: (() => void) | undefined;

interface RecordedStatus {
  id: number;
  sha: string;
  context?: string;
  state: string;
  description?: string;
  target_url?: string;
}

function statusForge(preset?: ForgePreset) {
  const statuses: RecordedStatus[] = [];
  const comments: string[] = [];
  const control = { outage: false, listCalls: 0, createCalls: 0 };
  let nextId = 1000;
  const api = makeReviewApi({
    capabilities: preset?.capabilities,
    getPR: async () => makePR(),
    getRepo: async () => ({ ...makeRepo(), private: false }),
    getPRFiles: async () => [makeFile()],
    createIssueComment: async (_o: string, _r: string, _i: number, body: string) => {
      comments.push(body);
      return { id: comments.length, body } as never;
    },
    createCommitStatus: async (
      _o: string,
      _r: string,
      sha: string,
      status: { state: string; context?: string; description?: string; target_url?: string }
    ) => {
      control.createCalls++;
      if (control.outage) throw new Error("forge outage");
      statuses.push({
        id: nextId++,
        sha,
        context: status.context,
        state: status.state,
        description: status.description,
        target_url: status.target_url,
      });
      return status as never;
    },
    listCommitStatuses: async (_o: string, _r: string, sha: string) => {
      control.listCalls++;
      if (control.outage) throw new Error("forge outage");
      return [
        { id: 1, context: "build", status: "success" as const },
        ...statuses
          .filter((status) => status.sha === sha)
          .map((status) => ({
            id: status.id,
            context: status.context,
            state: status.state,
            description: status.description,
            target_url: status.target_url,
          })),
      ] as never;
    },
  });
  const seed = (status: Omit<RecordedStatus, "id">) => {
    statuses.push({ id: nextId++, ...status });
  };
  return { api: api as unknown as ReviewApi, statuses, comments, control, seed };
}

function seedStatus(
  forge: ReturnType<typeof statusForge>,
  status: Omit<RecordedStatus, "id" | "sha"> & { sha?: string }
) {
  forge.seed({ sha: "headsha", ...status });
}

interface GithubStatusRequest {
  method: string;
  url: string;
  body: { state?: string; context?: string; description?: string; target_url?: string };
}

/**
 * Status forge backed by the real GitHub adapter (`GithubAPI`) over a
 * fetch mock, so `warning` payloads are proven to reach GitHub as
 * `failure` requests and `listCommitStatuses` reads back through the
 * adapter. Non-status methods keep the fake's neutral behaviour.
 */
function githubStatusForge(preset: ForgePreset) {
  const base = statusForge(preset);
  const statuses: RecordedStatus[] = [];
  const requests: GithubStatusRequest[] = [];
  const control = { outage: false, listCalls: 0, createCalls: 0 };
  let nextId = 1;
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const href = String(url);
    const method = init?.method ?? "GET";
    if (method === "POST" && href.includes("/statuses/")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as GithubStatusRequest["body"];
      requests.push({ method, url: href, body });
      const sha = decodeURIComponent(href.split("/statuses/")[1]!.split("?")[0]!);
      const rec: RecordedStatus = {
        id: nextId++,
        sha,
        context: body.context,
        state: body.state ?? "",
        description: body.description,
        target_url: body.target_url,
      };
      statuses.push(rec);
      return Response.json({
        id: rec.id,
        state: rec.state,
        context: rec.context,
        description: rec.description,
        target_url: rec.target_url,
      });
    }
    if (method === "GET" && href.includes("/commits/") && href.includes("/statuses")) {
      const sha = decodeURIComponent(href.split("/commits/")[1]!.split("/statuses")[0]!);
      const page = new URL(href).searchParams.get("page");
      const rows =
        page && page !== "1"
          ? []
          : [
              { id: 1, context: "build", state: "success", status: "success" },
              ...statuses
                .filter((status) => status.sha === sha)
                .map((status) => ({
                  id: status.id,
                  context: status.context,
                  state: status.state,
                  status: status.state,
                  description: status.description,
                  target_url: status.target_url,
                })),
            ];
      return Response.json(rows);
    }
    return Response.json({ id: 1 });
  }) as unknown as typeof fetch;
  const github = new GithubAPI({ token: "token-1" });
  const api = {
    ...base.api,
    capabilities: preset.capabilities,
    createCommitStatus: async (
      owner: string,
      repo: string,
      sha: string,
      status: { state: string; context?: string; description?: string; target_url?: string }
    ) => {
      control.createCalls++;
      if (control.outage) throw new Error("forge outage");
      return github.createCommitStatus(owner, repo, sha, status as never);
    },
    listCommitStatuses: async (owner: string, repo: string, sha: string) => {
      control.listCalls++;
      if (control.outage) throw new Error("forge outage");
      return github.listCommitStatuses(owner, repo, sha);
    },
  } as unknown as ReviewApi;
  const seed = (status: Omit<RecordedStatus, "id">) => {
    statuses.push({ id: nextId++, ...status });
  };
  return { api, statuses, comments: base.comments, control, seed, requests };
}

function statusForgeFor(preset: ForgePreset) {
  return preset.name === "github" ? githubStatusForge(preset) : statusForge(preset);
}

function forgeKindOf(api: ReviewApi): string | undefined {
  return (api as unknown as { capabilities?: { kind: string } }).capabilities?.kind;
}

function countNoticeClaims(store: MemoryReviewJobStore) {
  const notices = store.reviewLimitWaitNotices!;
  const counts = { claim: 0, release: 0 };
  const claim = notices.claim.bind(notices);
  notices.claim = async (...args: Parameters<typeof claim>) => {
    counts.claim++;
    return claim(...args);
  };
  const release = notices.release.bind(notices);
  notices.release = async (...args: Parameters<typeof release>) => {
    counts.release++;
    return release(...args);
  };
  return counts;
}

async function parkedRow(
  store: MemoryReviewJobStore,
  forge: ReturnType<typeof statusForge>,
  input: { limitName: string; dueAtMs: number; parkedAtMs?: number; limit?: number; nowMs?: number }
) {
  await store.enqueue(makeJob());
  const row = store.rows[0]!;
  row.error = encodeLimitWaitMarker({
    limitName: input.limitName,
    dueAtMs: input.dueAtMs,
    parkedAtMs: input.parkedAtMs ?? T0,
    limit: input.limit ?? 10,
  });
  await reconcileReviewLimitWaitForRow({
    store,
    api: forge.api,
    row,
    logger: () => undefined,
    nowMs: input.nowMs ?? T0,
  });
  return row;
}

async function parkedRowFor(
  store: MemoryReviewJobStore,
  forge: ReturnType<typeof statusForge>,
  input: {
    prNumber: number;
    headSha: string;
    delivery: string;
    limitName?: string;
    dueAtMs?: number;
    nowMs?: number;
    leasedUntil?: number | null;
  }
) {
  await store.enqueue(makeJob({ prNumber: input.prNumber, headSha: input.headSha, delivery: input.delivery }));
  const row = store.rows.find(
    (candidate) => candidate.prNumber === input.prNumber && candidate.headSha === input.headSha
  )!;
  row.error = encodeLimitWaitMarker({
    limitName: input.limitName ?? MAX_MODEL_RUNS_PER_24H_ENV,
    dueAtMs: input.dueAtMs ?? NINE,
    parkedAtMs: input.nowMs ?? T0,
    limit: 10,
  });
  if (input.leasedUntil !== undefined) row.leasedUntil = input.leasedUntil;
  await reconcileReviewLimitWaitForRow({
    store,
    api: forge.api,
    row,
    logger: () => undefined,
    nowMs: input.nowMs ?? T0,
  });
  return row;
}

/**
 * ReviewApi for `reclaimExpiredJobs` whose statuses live in the fake
 * forge's list, with the settings files served by `getRepoFile` (the
 * real settings loader reads them, owner file included).
 */
function reclaimStatusApi(
  forge: ReturnType<typeof statusForge>,
  getRepoFile: (owner: string, repo: string) => Promise<{ found: boolean; content?: string }>
): ReviewApi {
  // Ids must stay above the status forge's seeded ids so the fake's
  // latest-status read sees posts in insertion order.
  let nextId = 5000;
  return makeReviewApi({
    getPRFiles: async () => [makeFile()],
    getPR: async () => makePR(),
    getRepo: async () => makeRepo(),
    getRepoFile: async (owner: string, repo: string) => getRepoFile(owner, repo),
    createCommitStatus: async (
      _o: string,
      _r: string,
      sha: string,
      status: { state: string; context?: string; description?: string; target_url?: string }
    ) => {
      forge.statuses.push({
        id: nextId++,
        sha,
        context: status.context,
        state: status.state,
        description: status.description,
        target_url: status.target_url,
      });
      return status as never;
    },
    listCommitStatuses: async (_o: string, _r: string, sha: string) =>
      forge.statuses
        .filter((status) => status.sha === sha)
        .map((status) => ({
          id: status.id,
          context: status.context,
          state: status.state,
          description: status.description,
          target_url: status.target_url,
        })) as never,
  }) as unknown as ReviewApi;
}

/** Park a row on a limit, then settle it as a CI wait skip and confirm plain pending. */
async function plainCiTakeoverRow(store: MemoryReviewJobStore, forge: ReturnType<typeof statusForge>) {
  const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
  row.state = "skipped";
  row.resultReason = CI_PENDING_REASON;
  await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 60_000 });
  expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", description: REVIEW_PLAIN_PENDING_DESCRIPTION });
  expect((await store.reviewLimitWaitNotices!.list())[0]?.description).toBe(REVIEW_PLAIN_PENDING_DESCRIPTION);
  return row;
}

describe("review limit wait status (direct reconciliation)", () => {
  test("weekly limit: the 09:00 runner return is the check time, with no promise of a start", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    await parkedRow(store, forge, { limitName: MAX_QUOTA_PERCENT_WEEKLY_ENV, dueAtMs: NINE });
    expect(forge.statuses).toHaveLength(1);
    expect(forge.statuses[0]).toMatchObject({ sha: "headsha", state: "pending", context: "jumi/opencode-review" });
    expect(forge.statuses[0]!.description).toContain("Weekly subscription use");
    expect(forge.statuses[0]!.description).toContain("2026-12-31 09:00 UTC or sooner");
    expect(forge.statuses[0]!.description).toContain("No action needed");
    expect(forge.statuses[0]!.description).not.toMatch(/will start|starts at/);
    expect(forge.comments).toEqual([]);
  });

  test("monthly API key message fits both forges without a cost; unknown limit with a private error says only a limit", async () => {
    const monthly = reviewLimitWaitDescription({
      limitName: MAX_API_KEY_USD_PER_MONTH_ENV,
      dueAtMs: Date.UTC(2027, 0, 1, 0, 0),
      parkedAtMs: T0,
      limit: 50,
    });
    expect(monthly).toContain("Monthly API key spending");
    expect(monthly).not.toContain("50");
    expect(monthly).not.toContain("$");
    expect(Array.from(monthly).length).toBeLessThanOrEqual(140);
    expect(new TextEncoder().encode(monthly).byteLength).toBeLessThanOrEqual(255);

    const unknown = reviewLimitWaitDescription({
      limitName: "SECRET_LIMIT_ON_INTERNAL_HOST",
      dueAtMs: NINE,
      parkedAtMs: T0,
      carriedError: "token=hunter2 cost $999 https://internal.example/",
      limit: 3,
    });
    expect(unknown).toContain("a limit");
    expect(unknown).not.toContain("SECRET");
    expect(unknown).not.toContain("hunter2");
    expect(unknown).not.toContain("internal");
    expect(unknown).not.toContain("$999");
    expect(isReviewLimitWaitDescription(unknown)).toBe(true);
  });

  test("moving the five-hour check by a minute adds one status; an early wake with the same time adds nothing", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRow(store, forge, { limitName: MAX_QUOTA_PERCENT_5H_ENV, dueAtMs: NINE });
    expect(forge.statuses).toHaveLength(1);

    // Early wake: the row is leased for a check but no model has started.
    row.state = "leased";
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 60_000 });
    expect(forge.statuses).toHaveLength(1);

    // Re-parked with the same check time: still nothing, not even briefly.
    row.state = "queued";
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 120_000 });
    expect(forge.statuses).toHaveLength(1);
    expect(forge.statuses[0]!.description).not.toBe(REVIEW_RUNNING_DESCRIPTION);

    // The check moves by one minute: exactly one new status.
    row.error = encodeLimitWaitMarker({
      limitName: MAX_QUOTA_PERCENT_5H_ENV,
      dueAtMs: NINE + 60_000,
      parkedAtMs: T0 + 120_000,
      limit: 10,
    });
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 180_000 });
    expect(forge.statuses).toHaveLength(2);
    expect(forge.statuses[1]!.description).toContain("2026-12-31 09:01 UTC or sooner");
    expect(forge.comments).toEqual([]);
  });

  test("an ended episode's skipped or incomplete terminal does not suppress the next limit pending, but a verdict still wins", async () => {
    // Skipped warning (Gitea), the same skipped finish mapped to failure
    // (GitHub), and an incomplete engine failure on the same head are not
    // verdicts: a fresh row parking on a limit posts its pending over them.
    for (const seeded of [
      { state: "warning", description: "Jumi review skipped: PR closed" },
      { state: "failure", description: "Jumi review skipped: PR closed" },
      { state: "failure", description: "Incomplete review: no output" },
    ]) {
      const store = new MemoryReviewJobStore();
      const forge = statusForge();
      seedStatus(forge, { context: "jumi/opencode-review", ...seeded });
      await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
      expect(forge.statuses).toHaveLength(2);
      expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", context: "jumi/opencode-review" });
      expect(forge.statuses.at(-1)?.description).toContain("Model starts per 24 hours");
      expect(forge.comments).toEqual([]);
    }

    // A real verdict on the head still takes precedence for limit and
    // running desired: nothing is posted over it.
    for (const seeded of [
      { state: "success", description: "No blocking issues" },
      { state: "failure", description: "Review requested changes" },
    ]) {
      const store = new MemoryReviewJobStore();
      const forge = statusForge();
      seedStatus(forge, { context: "jumi/opencode-review", ...seeded });
      await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
      expect(forge.statuses).toHaveLength(1);
      expect(forge.statuses.at(-1)).toMatchObject(seeded);
      await postReviewRunningAfterLimitWait({ api: forge.api, owner: "kirmanak", repo: "demo", headSha: "headsha" });
      expect(forge.statuses).toHaveLength(1);
    }
  });

  test("a resumed review shows running, a later block shows the wait again, and a switch to CI drops to plain pending", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    expect(forge.statuses).toHaveLength(1);

    row.state = "leased";
    await reconcileReviewLimitWaitForRow({
      store,
      api: forge.api,
      row,
      logger: () => undefined,
      nowMs: T0 + 60_000,
      resumed: true,
    });
    expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", description: REVIEW_RUNNING_DESCRIPTION });

    row.state = "queued";
    row.error = encodeLimitWaitMarker({
      limitName: MAX_QUOTA_PERCENT_5H_ENV,
      dueAtMs: NINE + 3_600_000,
      parkedAtMs: T0 + 120_000,
      limit: 10,
    });
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 120_000 });
    expect(forge.statuses.at(-1)?.description).toContain("Five-hour subscription use");

    // A queued CI takeover is held by its wait gate: the CI marker plus a
    // future `leasedUntil` (the shape `enqueue`/`requeueInfra` park).
    row.error = `ci-wait-pending:${T0}`;
    row.leasedUntil = NINE;
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 180_000 });
    expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", description: REVIEW_PLAIN_PENDING_DESCRIPTION });
    expect(forge.statuses.at(-1)?.description).not.toContain("limit");

    // Plain pending is settled too: later ticks neither claim nor re-read.
    const counts = countNoticeClaims(store);
    const listCalls = forge.control.listCalls;
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 240_000 });
    expect(forge.control.listCalls).toBe(listCalls);
    expect(counts.claim).toBe(0);
    expect(forge.statuses.at(-1)?.description).toBe(REVIEW_PLAIN_PENDING_DESCRIPTION);
  });

  test("a released or reclaimed early-check lease keeps the limit status: the router tick posts nothing", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRow(store, forge, { limitName: MAX_QUOTA_PERCENT_5H_ENV, dueAtMs: NINE });
    expect(forge.statuses).toHaveLength(1);
    const limitDescription = forge.statuses[0]!.description ?? "";
    expect(limitDescription).not.toBe("");

    // Release path (shutdown/abort): leasing the parked row consumes the
    // `limit-wait:` marker, and `releaseLease` requeues it dispatchable
    // (`leasedUntil` null) before any model admission. The limit wait is
    // still active, so the router tick must not rewrite the status to
    // plain pending (and a retry must not post the limit text again).
    const leased = await store.leaseJobById(row.id, "tester", 60_000, new Date(T0 + 60_000));
    expect(leased.leased).toBe(true);
    expect(store.rows[0]?.error).toBeNull();
    await store.releaseLease(row.id, "tester");
    expect(store.rows[0]).toMatchObject({ state: "queued", leasedUntil: null, error: null });

    const createCalls = forge.control.createCalls;
    const listCalls = forge.control.listCalls;
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 120_000 });
    expect(forge.control.createCalls).toBe(createCalls);
    expect(forge.control.listCalls).toBe(listCalls);
    expect(forge.statuses).toHaveLength(1);
    expect(forge.statuses[0]!.description).toBe(limitDescription);
    expect((await store.reviewLimitWaitNotices!.list())[0]?.description).toBe(limitDescription);

    // Reclaim path: lease again, let the lease expire, and
    // `reclaimExpired` requeues the same dispatchable shape; the tick
    // still posts nothing.
    const reLeased = await store.leaseJobById(row.id, "tester", 60_000, new Date(T0 + 180_000));
    expect(reLeased.leased).toBe(true);
    await store.reclaimExpired(5, new Date(T0 + 300_000));
    expect(store.rows[0]).toMatchObject({ state: "queued", leasedUntil: null });
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 360_000 });
    expect(forge.control.createCalls).toBe(createCalls);
    expect(forge.statuses).toHaveLength(1);
    expect(forge.statuses[0]!.description).toBe(limitDescription);
    expect((await store.reviewLimitWaitNotices!.list())[0]?.description).toBe(limitDescription);
  });

  test("a parked review leasing into a CI wait skip drops to plain pending, stays plain, and a real end still finishes it", async () => {
    // Production path (not the queued CI marker above, which a limit
    // row can never take): the parked row leases at its due time, the
    // review returns skipped/CI-pending before any model runs, and
    // the server settles the row skipped with that result reason.
    for (const ciReason of [CI_PENDING_REASON, CI_FAILED_REASON]) {
      const store = new MemoryReviewJobStore();
      const forge = statusForge();
      const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
      expect(forge.statuses).toHaveLength(1);
      row.state = "skipped";
      row.resultReason = ciReason;
      await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 60_000 });
      expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", description: REVIEW_PLAIN_PENDING_DESCRIPTION });
      expect(forge.statuses.some((status) => status.description?.startsWith("Jumi review skipped"))).toBe(false);
      expect((await store.reviewLimitWaitNotices!.list())[0]?.description).toBe(REVIEW_PLAIN_PENDING_DESCRIPTION);

      // Plain is settled: later ticks neither claim nor re-read the forge.
      const counts = countNoticeClaims(store);
      const listCalls = forge.control.listCalls;
      const createCalls = forge.control.createCalls;
      await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 120_000 });
      await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 180_000 });
      expect(forge.control.listCalls).toBe(listCalls);
      expect(forge.control.createCalls).toBe(createCalls);
      expect(counts.claim).toBe(0);
      expect(forge.statuses.at(-1)?.description).toBe(REVIEW_PLAIN_PENDING_DESCRIPTION);

      // A real end (closure here) still finishes the plain pending.
      await reconcileReviewLimitWaitForRow({
        store,
        api: forge.api,
        row,
        logger: () => undefined,
        nowMs: T0 + 240_000,
        reason: "PR closed",
      });
      expect(forge.statuses.at(-1)).toMatchObject({ state: "warning", description: "Jumi review skipped: PR closed" });
      expect(await store.reviewLimitWaitNotices!.list()).toEqual([]);
    }
  });

  test("a CI wait skip after a park whose confirm failed still drops to plain, not red skipped", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const notices = store.reviewLimitWaitNotices!;
    const confirm = notices.confirm.bind(notices);
    let failNext = true;
    notices.confirm = async (...args: Parameters<typeof confirm>) => {
      if (failNext) {
        failNext = false;
        return false;
      }
      return confirm(...args);
    };
    const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    expect(forge.statuses).toHaveLength(1);
    expect((await notices.list())[0]?.description).toBeNull();
    // Production path: lease the parked row through the store (which
    // consumes the limit marker) and settle it skipped with the CI
    // reason, so no marker survives when the takeover reconciles.
    const leased = await store.leaseJobById(row.id, "tester", 60_000, new Date(T0 + 360_000));
    expect(leased.leased).toBe(true);
    expect(store.rows[0]?.error).toBeNull();
    await store.markPublished(
      row.id,
      "tester",
      { state: "skipped", reason: CI_PENDING_REASON },
      new Date(T0 + 360_000)
    );
    expect(store.rows[0]).toMatchObject({ state: "skipped", resultReason: CI_PENDING_REASON });
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 400_000 });
    expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", description: REVIEW_PLAIN_PENDING_DESCRIPTION });
    expect(forge.statuses.some((status) => status.description?.startsWith("Jumi review skipped"))).toBe(false);
  });

  test("a CI wait skip after a re-park whose confirm failed (record still running) drops to plain, not red skipped", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const notices = store.reviewLimitWaitNotices!;
    const confirm = notices.confirm.bind(notices);
    let failNext = false;
    notices.confirm = async (...args: Parameters<typeof confirm>) => {
      if (failNext) {
        failNext = false;
        return false;
      }
      return confirm(...args);
    };
    const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    // Resume once (record confirms "running"), then re-park on another
    // limit; the re-park post lands but its confirm fails, leaving the
    // record on "running" while the forge shows the limit text.
    row.state = "leased";
    await reconcileReviewLimitWaitForRow({
      store,
      api: forge.api,
      row,
      logger: () => undefined,
      nowMs: T0 + 60_000,
      resumed: true,
    });
    expect((await notices.list())[0]?.description).toBe(REVIEW_RUNNING_DESCRIPTION);
    row.state = "queued";
    row.error = encodeLimitWaitMarker({
      limitName: MAX_QUOTA_PERCENT_5H_ENV,
      dueAtMs: NINE + 3_600_000,
      parkedAtMs: T0 + 120_000,
      limit: 10,
    });
    failNext = true;
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 120_000 });
    expect(forge.statuses.at(-1)?.description).toContain("Five-hour subscription use");
    expect((await notices.list())[0]?.description).toBe(REVIEW_RUNNING_DESCRIPTION);
    // Lease through the store (marker consumed) and settle CI-failed.
    const leased = await store.leaseJobById(row.id, "tester", 60_000, new Date(T0 + 480_000));
    expect(leased.leased).toBe(true);
    expect(store.rows[0]?.error).toBeNull();
    await store.markPublished(row.id, "tester", { state: "skipped", reason: CI_FAILED_REASON }, new Date(T0 + 480_000));
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 500_000 });
    expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", description: REVIEW_PLAIN_PENDING_DESCRIPTION });
    expect(forge.statuses.some((status) => status.description?.startsWith("Jumi review skipped"))).toBe(false);
  });

  test("a CI wait skip over a legacy running status (park post failed) settles on plain instead of looping every tick", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    // Legacy first attempt posted "running"; the park post then failed
    // during a forge outage, leaving the record with no description.
    seedStatus(forge, { context: "jumi/opencode-review", state: "pending", description: REVIEW_RUNNING_DESCRIPTION });
    await store.enqueue(makeJob());
    const row = store.rows[0]!;
    row.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      dueAtMs: NINE,
      parkedAtMs: T0,
      limit: 10,
    });
    forge.control.outage = true;
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 });
    forge.control.outage = false;
    expect(forge.statuses).toHaveLength(1);
    expect((await store.reviewLimitWaitNotices!.list())[0]?.description).toBeNull();
    // The parked row leases inside the failure floor (marker consumed)
    // and settles skipped on the CI wait reason.
    const leased = await store.leaseJobById(row.id, "tester", 60_000, new Date(T0 + 120_000));
    expect(leased.leased).toBe(true);
    expect(store.rows[0]?.error).toBeNull();
    await store.markPublished(
      row.id,
      "tester",
      { state: "skipped", reason: CI_PENDING_REASON },
      new Date(T0 + 120_000)
    );
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 400_000 });
    expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", description: REVIEW_PLAIN_PENDING_DESCRIPTION });
    expect((await store.reviewLimitWaitNotices!.list())[0]?.description).toBe(REVIEW_PLAIN_PENDING_DESCRIPTION);
    // Settled on plain: later ticks neither claim nor re-read the forge.
    const counts = countNoticeClaims(store);
    const listCalls = forge.control.listCalls;
    const createCalls = forge.control.createCalls;
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 460_000 });
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 520_000 });
    expect(forge.control.listCalls).toBe(listCalls);
    expect(forge.control.createCalls).toBe(createCalls);
    expect(counts.claim).toBe(0);
  });

  test("a CI wait skip with no status on the forge (Pi park post failed) drops the record instead of looping", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    await store.enqueue(makeJob());
    const row = store.rows[0]!;
    row.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      dueAtMs: NINE,
      parkedAtMs: T0,
      limit: 10,
    });
    // Pi never posted "running", and the park post fails in the outage:
    // no status of ours ever lands on the forge.
    forge.control.outage = true;
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 });
    forge.control.outage = false;
    expect(forge.statuses).toEqual([]);
    expect((await store.reviewLimitWaitNotices!.list())[0]?.description).toBeNull();
    const leased = await store.leaseJobById(row.id, "tester", 60_000, new Date(T0 + 120_000));
    expect(leased.leased).toBe(true);
    await store.markPublished(row.id, "tester", { state: "skipped", reason: CI_FAILED_REASON }, new Date(T0 + 120_000));
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 400_000 });
    // Nothing to convert to plain: no status is created and the record
    // drops, so later ticks spend no claim and no forge read on it.
    expect(forge.statuses).toEqual([]);
    expect(await store.reviewLimitWaitNotices!.list()).toEqual([]);
    const listCalls = forge.control.listCalls;
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 460_000 });
    expect(forge.control.listCalls).toBe(listCalls);
    expect(forge.statuses).toEqual([]);
  });

  test("a CI wait skip over a running status another active row owns drops the record without posting plain", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    seedStatus(forge, { context: "jumi/opencode-review", state: "pending", description: REVIEW_RUNNING_DESCRIPTION });
    await store.enqueue(makeJob());
    const row = store.rows[0]!;
    row.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      dueAtMs: NINE,
      parkedAtMs: T0,
      limit: 10,
    });
    forge.control.outage = true;
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 });
    forge.control.outage = false;
    const leased = await store.leaseJobById(row.id, "tester", 60_000, new Date(T0 + 120_000));
    expect(leased.leased).toBe(true);
    await store.markPublished(
      row.id,
      "tester",
      { state: "skipped", reason: CI_PENDING_REASON },
      new Date(T0 + 120_000)
    );
    // Another queued review row on the same head owns the running status.
    await store.enqueue(makeJob({ delivery: "delivery-2" }));
    expect(store.rows[1]).toMatchObject({ state: "queued", headSha: "headsha" });
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 400_000 });
    expect(forge.statuses).toHaveLength(1);
    expect(forge.statuses.at(-1)?.description).toBe(REVIEW_RUNNING_DESCRIPTION);
    expect(await store.reviewLimitWaitNotices!.list()).toEqual([]);
    const listCalls = forge.control.listCalls;
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 460_000 });
    expect(forge.control.listCalls).toBe(listCalls);
    expect(forge.statuses.at(-1)?.description).toBe(REVIEW_RUNNING_DESCRIPTION);
  });

  test("a CI wait skip over an unprovable pending description keeps the record behind the retry floor", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    await store.enqueue(makeJob());
    const row = store.rows[0]!;
    row.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      dueAtMs: NINE,
      parkedAtMs: T0,
      limit: 10,
    });
    forge.control.outage = true;
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 });
    forge.control.outage = false;
    seedStatus(forge, { context: "jumi/opencode-review", state: "pending", description: "external check pending" });
    const leased = await store.leaseJobById(row.id, "tester", 60_000, new Date(T0 + 120_000));
    expect(leased.leased).toBe(true);
    await store.markPublished(
      row.id,
      "tester",
      { state: "skipped", reason: CI_PENDING_REASON },
      new Date(T0 + 120_000)
    );
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 400_000 });
    // Left alone, and not released cleanly: the record now retries only
    // after the five-minute floor instead of on every tick.
    expect(forge.statuses).toHaveLength(1);
    expect(forge.statuses.at(-1)?.description).toBe("external check pending");
    const record = (await store.reviewLimitWaitNotices!.list())[0]!;
    expect(record.description).toBeNull();
    expect(record.retryAfterMs).toBe(T0 + 400_000 + 5 * 60_000);
    const listCalls = forge.control.listCalls;
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 460_000 });
    expect(forge.control.listCalls).toBe(listCalls);
  });

  test("an explicit end whose record confirm fails stays behind the retry floor until a later tick finishes it", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    expect(forge.statuses).toHaveLength(1);
    const notices = store.reviewLimitWaitNotices!;
    const confirm = notices.confirm.bind(notices);
    let failNext = true;
    notices.confirm = async (...args: Parameters<typeof confirm>) => {
      if (failNext) {
        failNext = false;
        return false;
      }
      return confirm(...args);
    };
    row.state = "cancelled";
    row.resultReason = "PR is closed";
    await reconcileReviewLimitWaitForRow({
      store,
      api: forge.api,
      row,
      logger: () => undefined,
      nowMs: T0 + 60_000,
      reason: "PR closed",
    });
    expect(forge.statuses).toHaveLength(1);
    const record = (await notices.list())[0]!;
    expect(record.endReason).toBeNull();
    expect(record.retryAfterMs).toBe(T0 + 60_000 + 5 * 60_000);
    const listCalls = forge.control.listCalls;
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 120_000 });
    expect(forge.control.listCalls).toBe(listCalls);
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 400_000 });
    expect(forge.statuses.at(-1)).toMatchObject({ state: "warning", description: "Jumi review skipped: PR closed" });
    expect(await notices.list()).toEqual([]);
  });

  test("a push after a plain CI takeover finishes the old commit skipped on the next tick", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await plainCiTakeoverRow(store, forge);
    await store.enqueue(makeJob({ headSha: "newsha", delivery: "delivery-2" }));
    // Enqueue only cancels queued rows: the skipped takeover row is untouched.
    expect(store.rows[0]).toMatchObject({ id: row.id, state: "skipped" });
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 120_000 });
    expect(forge.statuses.filter((status) => status.sha === "headsha").at(-1)).toMatchObject({
      state: "warning",
      description: "Jumi review skipped: superseded by newer commit",
    });
    expect(forge.statuses.filter((status) => status.sha === "newsha")).toEqual([]);
    expect(await store.reviewLimitWaitNotices!.list()).toEqual([]);
  });

  test("a same-head verdict after a plain CI takeover drops the record and beats a closed pull", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    await plainCiTakeoverRow(store, forge);
    await store.enqueue(makeJob({ delivery: "delivery-2" }));
    const verdictRow = store.rows[1]!;
    expect(verdictRow).toMatchObject({ state: "queued", headSha: "headsha" });
    const leased = await store.leaseJobById(verdictRow.id, "tester", 60_000, new Date(T0 + 120_000));
    expect(leased.leased).toBe(true);
    await store.markPublished(verdictRow.id, "tester", { state: "succeeded" }, new Date(T0 + 120_000));
    seedStatus(forge, {
      context: "jumi/opencode-review",
      state: "success",
      description: "no findings",
      target_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/7",
    });
    await store.sits.markPullClosed("kirmanak", "demo", 7);
    const statusCount = forge.statuses.length;
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 180_000 });
    expect(forge.statuses).toHaveLength(statusCount);
    expect(forge.statuses.at(-1)).toMatchObject({ state: "success", description: "no findings" });
    expect(await store.reviewLimitWaitNotices!.list()).toEqual([]);
  });

  test("closing the pull after a plain CI takeover finishes skipped on the next tick", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    await plainCiTakeoverRow(store, forge);
    await store.sits.markPullClosed("kirmanak", "demo", 7);
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 120_000 });
    expect(forge.statuses.at(-1)).toMatchObject({ state: "warning", description: "Jumi review skipped: PR closed" });
    expect(await store.reviewLimitWaitNotices!.list()).toEqual([]);
  });

  forEachForge("closing a waiting PR finishes it skipped with PR closed", async (preset) => {
    const store = new MemoryReviewJobStore();
    const forge = statusForgeFor(preset);
    expect(forgeKindOf(forge.api)).toBe(preset.name);
    const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    // The park itself is an ordinary pending request on both forges.
    expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", context: "jumi/opencode-review" });
    row.state = "cancelled";
    await reconcileReviewLimitWaitForRow({
      store,
      api: forge.api,
      row,
      logger: () => undefined,
      nowMs: T0 + 60_000,
      reason: "PR closed",
    });
    const last = forge.statuses.at(-1)!;
    // The skipped payload is `warning`: Gitea posts it as warning and the
    // real GitHub adapter maps it to failure. Neither forge ever sees
    // success or a leftover pending from this finish.
    const expectedFinishState = preset.name === "github" ? "failure" : "warning";
    expect(last).toMatchObject({ state: expectedFinishState, description: "Jumi review skipped: PR closed" });
    expect(last.state).not.toBe("success");
    expect(last.state).not.toBe("pending");
    expect(forge.comments).toEqual([]);
    if (preset.name === "github") {
      const requests = (forge as { requests?: GithubStatusRequest[] }).requests ?? [];
      const posts = requests.filter((request) => request.method === "POST");
      expect(posts.at(-1)?.body).toMatchObject({
        state: "failure",
        description: "Jumi review skipped: PR closed",
      });
      expect(posts.some((request) => request.body.state === "success")).toBe(false);
      // The finish reads back through the real GitHub adapter as failure.
      const listed = await forge.api.listCommitStatuses("kirmanak", "demo", "headsha");
      const ours = listed.filter((status) => status.context === "jumi/opencode-review");
      expect(ours.at(-1)).toMatchObject({ state: "failure", description: "Jumi review skipped: PR closed" });
    }
  });

  test("closing through the shared closed-pull settle finishes the recorded wait", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const api = makeReviewApi({
      getPR: async () => ({ ...makePR(), state: "closed" }),
      createCommitStatus: async (
        _o: string,
        _r: string,
        sha: string,
        status: { state: string; context?: string; description?: string; target_url?: string }
      ) => {
        forge.statuses.push({
          id: 700 + forge.statuses.length,
          sha,
          context: status.context,
          state: status.state,
          description: status.description,
          target_url: status.target_url,
        });
        return status as never;
      },
      listCommitStatuses: async (_o: string, _r: string, sha: string) =>
        forge.statuses
          .filter((status) => status.sha === sha)
          .map((status) => ({
            id: status.id,
            context: status.context,
            state: status.state,
            description: status.description,
            target_url: status.target_url,
          })) as never,
    });
    await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    const settled = await settleReviewsForClosedPull(store.sits, store, "kirmanak", "demo", 7, () => undefined, {
      api,
    });
    expect(settled.deferred).toBe(false);
    expect(store.rows[0]?.state).toBe("cancelled");
    expect(forge.statuses.at(-1)).toMatchObject({
      state: "warning",
      description: "Jumi review skipped: PR closed",
    });
  });

  test("a push finishing the old commit leaves the new commit alone, and a newer verdict on the old commit wins", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    await store.enqueue(makeJob({ headSha: "newsha", delivery: "delivery-2" }));
    expect(store.rows[0]?.state).toBe("cancelled");
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 60_000 });
    const oldStatuses = forge.statuses.filter((status) => status.sha === "headsha");
    expect(oldStatuses.at(-1)).toMatchObject({
      state: "warning",
      description: "Jumi review skipped: superseded by newer commit",
    });
    expect(forge.statuses.filter((status) => status.sha === "newsha")).toEqual([]);
    const afterFinish = forge.statuses.length;
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 120_000 });
    expect(forge.statuses).toHaveLength(afterFinish);

    // A newer verdict lands on the old commit before late cleanup runs:
    // cleanup must leave it untouched.
    const store2 = new MemoryReviewJobStore();
    const forge2 = statusForge();
    const row2 = await parkedRow(store2, forge2, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    seedStatus(forge2, {
      context: "jumi/opencode-review",
      state: "success",
      description: "no findings",
      target_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/7",
    });
    row2.state = "cancelled";
    await reconcileReviewLimitWaitOnTick({
      store: store2,
      api: forge2.api,
      logger: () => undefined,
      nowMs: T0 + 60_000,
    });
    expect(forge2.statuses.at(-1)).toMatchObject({ state: "success", description: "no findings" });
    expect(forge2.statuses.some((status) => status.description?.startsWith("Jumi review skipped"))).toBe(false);
  });

  test("a push on the newest head finishes skipped even past 200 settled records", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    for (let i = 0; i <= 200; i++) {
      await parkedRowFor(store, forge, {
        prNumber: 1000 + i,
        headSha: `head-${i}`,
        delivery: `delivery-${i}`,
        nowMs: T0 + i * 1_000,
      });
    }
    expect(await store.reviewLimitWaitNotices!.list()).toHaveLength(201);
    const targetPr = 1200;
    const target = store.rows.find((row) => row.prNumber === targetPr && row.headSha === "head-200")!;
    await store.enqueue(makeJob({ prNumber: targetPr, headSha: "pushed-head", delivery: "delivery-pushed" }));
    expect(target.state).toBe("cancelled");
    await reconcileReviewLimitWaitOnTick({
      store,
      api: forge.api,
      logger: () => undefined,
      nowMs: T0 + 300_000,
    });
    const oldStatuses = forge.statuses.filter((status) => status.sha === "head-200");
    expect(oldStatuses.at(-1)).toMatchObject({
      state: "warning",
      description: "Jumi review skipped: superseded by newer commit",
    });
    expect(forge.statuses.filter((status) => status.sha === "pushed-head")).toEqual([]);
    expect(await store.reviewLimitWaitNotices!.listForPull("kirmanak", "demo", targetPr)).toEqual([]);
  });

  test("cancel during an outage finishes skipped on recovery without a new attempt; uncertain ownership is left alone", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    forge.control.outage = true;
    const row = await store.enqueue(makeJob()).then(() => store.rows[0]!);
    row.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      dueAtMs: NINE,
      parkedAtMs: T0,
      limit: 10,
    });
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 });
    expect(forge.statuses).toEqual([]);
    expect(await store.reviewLimitWaitNotices!.list()).toHaveLength(1);
    const attemptBefore = row.attempt;
    const runsBefore = store.modelRuns.length;

    row.state = "cancelled";
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 1_000 });
    const listCallsDuringFloor = forge.control.listCalls;
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 2_000 });
    expect(forge.control.listCalls).toBe(listCallsDuringFloor);

    forge.control.outage = false;
    // The pending limit status never landed (outage at park time), so
    // recovery has nothing to finish and creates no status of its own.
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 6 * 60_000 });
    expect(store.rows[0]?.state).toBe("cancelled");
    expect(store.rows[0]?.attempt).toBe(attemptBefore);
    expect(store.modelRuns).toHaveLength(runsBefore);
  });

  test("outage at cancel time: the landed pending wait finishes skipped after recovery, with no rerun", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    expect(forge.statuses).toHaveLength(1);
    forge.control.outage = true;
    row.state = "cancelled";
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 60_000 });
    expect(forge.statuses).toHaveLength(1);
    forge.control.outage = false;
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 2 * 60_000 });
    expect(forge.statuses).toHaveLength(1); // still inside the five-minute retry floor
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 7 * 60_000 });
    expect(forge.statuses.at(-1)).toMatchObject({
      state: "warning",
      description: "Jumi review skipped: cancelled",
    });
    expect(store.rows[0]?.state).toBe("cancelled");
    expect(store.modelRuns).toHaveLength(0);
  });

  test("a pending status this row cannot prove it owns is left alone", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    // Another attempt's running status is now latest; our cancelled row
    // cannot claim it.
    seedStatus(forge, {
      context: "jumi/opencode-review",
      state: "pending",
      description: REVIEW_RUNNING_DESCRIPTION,
      target_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/7",
    });
    row.state = "cancelled";
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 60_000 });
    expect(forge.statuses.at(-1)?.description).toBe(REVIEW_RUNNING_DESCRIPTION);
    expect(forge.statuses.some((status) => status.description?.startsWith("Jumi review skipped"))).toBe(false);

    // No record at all: a foreign pending limit wait is not ours to finish.
    const store2 = new MemoryReviewJobStore();
    const forge2 = statusForge();
    await store2.enqueue(makeJob());
    const row2 = store2.rows[0]!;
    row2.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      dueAtMs: NINE + 3_600_000,
      parkedAtMs: T0,
      limit: 10,
    });
    seedStatus(forge2, {
      context: "jumi/opencode-review",
      state: "pending",
      description: reviewLimitWaitDescription({
        limitName: MAX_MODEL_RUNS_PER_24H_ENV,
        dueAtMs: NINE,
        parkedAtMs: T0,
        limit: 10,
      }),
      target_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/7",
    });
    row2.state = "cancelled";
    await reconcileReviewLimitWaitForRow({
      store: store2,
      api: forge2.api,
      row: row2,
      logger: () => undefined,
      nowMs: T0 + 60_000,
    });
    expect(forge2.statuses).toHaveLength(1);
  });

  test("admission inside a failure retry floor still confirms running, so a later cancel finishes it", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    // A moved check during a forge outage sets the five-minute floor.
    row.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      dueAtMs: NINE + 60_000,
      parkedAtMs: T0 + 60_000,
      limit: 10,
    });
    forge.control.outage = true;
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 60_000 });
    forge.control.outage = false;
    expect((await store.reviewLimitWaitNotices!.list())[0]?.retryAfterMs).toBe(T0 + 60_000 + 5 * 60_000);

    // Admission lands inside the floor (quota-recovery wake): the
    // resumed pass bypasses it, confirms running, then posts.
    row.state = "leased";
    await reconcileReviewLimitWaitForRow({
      store,
      api: forge.api,
      row,
      logger: () => undefined,
      nowMs: T0 + 120_000,
      resumed: true,
    });
    expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", description: REVIEW_RUNNING_DESCRIPTION });
    expect((await store.reviewLimitWaitNotices!.list())[0]?.description).toBe(REVIEW_RUNNING_DESCRIPTION);
    // An executor-style running post afterwards adds nothing.
    const count = forge.statuses.length;
    await postReviewRunningAfterLimitWait({
      api: forge.api,
      owner: row.owner,
      repo: row.repo,
      headSha: row.headSha ?? "headsha",
      logger: () => undefined,
    });
    expect(forge.statuses).toHaveLength(count);

    row.state = "cancelled";
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 180_000 });
    expect(forge.statuses.at(-1)).toMatchObject({ state: "warning", description: "Jumi review skipped: cancelled" });
  });

  test("a failed running confirm posts no running status, so a later cancel still owns the limit pending", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    const notices = store.reviewLimitWaitNotices!;
    const confirm = notices.confirm.bind(notices);
    let failNext = true;
    notices.confirm = async (...args: Parameters<typeof confirm>) => {
      if (failNext) {
        failNext = false;
        return false;
      }
      return confirm(...args);
    };
    row.state = "leased";
    const attempt = (row as { attempt?: number }).attempt;
    await reconcileReviewLimitWaitForRow({
      store,
      api: forge.api,
      row,
      logger: () => undefined,
      nowMs: T0 + 60_000,
      resumed: true,
    });
    // Confirm-first: the forge never got ahead of the record.
    expect(forge.statuses).toHaveLength(1);
    const record = (await notices.list())[0]!;
    expect(isReviewLimitWaitDescription(record.description ?? undefined)).toBe(true);
    expect(record.retryAfterMs).toBe(T0 + 60_000 + 5 * 60_000);

    row.state = "cancelled";
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 120_000 });
    expect(forge.statuses).toHaveLength(1);
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 400_000 });
    expect(forge.statuses.at(-1)).toMatchObject({ state: "warning", description: "Jumi review skipped: cancelled" });
    expect((row as { attempt?: number }).attempt).toBe(attempt);
    expect(await notices.list()).toEqual([]);
  });

  test("a plain takeover whose confirm fails is confirmed on the next pass without a second status", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    const notices = store.reviewLimitWaitNotices!;
    const confirm = notices.confirm.bind(notices);
    let failNext = true;
    notices.confirm = async (...args: Parameters<typeof confirm>) => {
      if (failNext) {
        failNext = false;
        return false;
      }
      return confirm(...args);
    };
    row.error = `ci-wait-pending:${T0}`;
    row.leasedUntil = NINE;
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 60_000 });
    expect(forge.statuses).toHaveLength(2);
    expect(forge.statuses.at(-1)?.description).toBe(REVIEW_PLAIN_PENDING_DESCRIPTION);
    expect(isReviewLimitWaitDescription((await notices.list())[0]?.description ?? undefined)).toBe(true);
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 400_000 });
    expect(forge.statuses).toHaveLength(2);
    expect((await notices.list())[0]?.description).toBe(REVIEW_PLAIN_PENDING_DESCRIPTION);
  });

  test("without a record store, a parked limit posts and a CI-taken-over skipped row drops to plain", async () => {
    const store = new MemoryReviewJobStore();
    (store as unknown as { reviewLimitWaitNotices?: unknown }).reviewLimitWaitNotices = undefined;
    const forge = statusForge();
    const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    expect(forge.statuses).toHaveLength(1);
    expect(isReviewLimitWaitDescription(forge.statuses[0]!.description)).toBe(true);
    row.state = "skipped";
    row.resultReason = CI_PENDING_REASON;
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 60_000 });
    expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", description: REVIEW_PLAIN_PENDING_DESCRIPTION });
  });

  test("without a record store, a CI-taken-over skipped row replaces a legacy running status with plain", async () => {
    const store = new MemoryReviewJobStore();
    (store as unknown as { reviewLimitWaitNotices?: unknown }).reviewLimitWaitNotices = undefined;
    const forge = statusForge();
    seedStatus(forge, { context: "jumi/opencode-review", state: "pending", description: REVIEW_RUNNING_DESCRIPTION });
    await store.enqueue(makeJob());
    const row = store.rows[0]!;
    row.error = encodeLimitWaitMarker({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      dueAtMs: NINE,
      parkedAtMs: T0,
      limit: 10,
    });
    row.state = "skipped";
    row.resultReason = CI_PENDING_REASON;
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 60_000 });
    expect(forge.statuses).toHaveLength(2);
    expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", description: REVIEW_PLAIN_PENDING_DESCRIPTION });
  });

  test("off mode finishes an existing wait as skipped with the reason", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
    row.state = "skipped";
    row.resultReason = REPO_MODE_OFF_REASON;
    await reconcileReviewLimitWaitForRow({
      store,
      api: forge.api,
      row,
      logger: () => undefined,
      nowMs: T0 + 60_000,
      reason: REPO_MODE_OFF_REASON,
    });
    expect(forge.statuses.at(-1)).toMatchObject({
      state: "warning",
      description: `Jumi review skipped: ${REPO_MODE_OFF_REASON}`,
    });
  });

  test("off mode finishes a genuinely parked queued wait, and a verdict still beats the finish", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRowFor(store, forge, {
      prNumber: 8,
      headSha: "parked-sha",
      delivery: "delivery-parked",
      leasedUntil: NINE,
    });
    expect(row.state).toBe("queued");
    expect(forge.statuses).toHaveLength(1);
    // The off finish is strict-gated on a conclusive settings read.
    const offApi = { ...forge.api, getRepoFile: async () => ({ found: true as const, content: "mode: off\n" }) };
    await finishReviewLimitWaitsForRepo({
      store,
      api: offApi,
      owner: row.owner,
      repo: row.repo,
      reason: REPO_MODE_OFF_REASON,
      logger: () => undefined,
      nowMs: T0 + 60_000,
    });
    expect(forge.statuses.filter((status) => status.sha === "parked-sha")).toHaveLength(2);
    expect(forge.statuses.at(-1)).toMatchObject({
      sha: "parked-sha",
      state: "warning",
      description: `Jumi review skipped: ${REPO_MODE_OFF_REASON}`,
    });
    // Still parked: the record is retained (limit text + off end reason)
    // so a later conclusive `not-off` check can revive the wait.
    const retained = await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "demo");
    expect(retained).toHaveLength(1);
    expect(retained[0]).toMatchObject({
      headSha: "parked-sha",
      description: forge.statuses[0]?.description,
      endReason: REPO_MODE_OFF_REASON,
    });

    // A verdict already on the head is never overwritten by the finish.
    const store2 = new MemoryReviewJobStore();
    const forge2 = statusForge();
    const row2 = await parkedRowFor(store2, forge2, {
      prNumber: 9,
      headSha: "verdict-sha",
      delivery: "delivery-verdict",
      leasedUntil: NINE,
    });
    seedStatus(forge2, {
      sha: "verdict-sha",
      context: "jumi/opencode-review",
      state: "success",
      description: "no findings",
    });
    await finishReviewLimitWaitsForRepo({
      store: store2,
      api: { ...forge2.api, getRepoFile: async () => ({ found: true as const, content: "mode: off\n" }) } as never,
      owner: row2.owner,
      repo: row2.repo,
      reason: REPO_MODE_OFF_REASON,
      logger: () => undefined,
      nowMs: T0 + 60_000,
    });
    expect(forge2.statuses.at(-1)).toMatchObject({ sha: "verdict-sha", state: "success", description: "no findings" });
    expect(forge2.statuses.some((status) => status.description?.startsWith("Jumi review skipped"))).toBe(false);
    expect(await store2.reviewLimitWaitNotices!.list()).toEqual([]);

    // An owner-file lookup failure never finishes the waits this way
    // (the engine/worker branches still refuse their own job on such
    // an error): the limit pending and its record stay exactly as
    // they were.
    const store3 = new MemoryReviewJobStore();
    const forge3 = statusForge();
    const row3 = await parkedRowFor(store3, forge3, {
      prNumber: 10,
      headSha: "unreadable-sha",
      delivery: "delivery-unreadable",
      leasedUntil: NINE,
    });
    await finishReviewLimitWaitsForRepo({
      store: store3,
      api: {
        ...forge3.api,
        getRepoFile: async (_owner: string, repo: string) => {
          if (repo === "jumi-config") throw new Error("500 from jumi-config");
          return { found: false };
        },
      } as never,
      owner: row3.owner,
      repo: row3.repo,
      reason: REPO_MODE_OFF_REASON,
      logger: () => undefined,
      nowMs: T0 + 60_000,
    });
    expect(forge3.statuses).toHaveLength(1);
    expect(forge3.statuses.at(-1)).toMatchObject({ sha: "unreadable-sha", state: "pending" });
    expect(await store3.reviewLimitWaitNotices!.list()).toMatchObject([{ headSha: "unreadable-sha", endReason: null }]);
  });
});

describe("review limit wait status (router tick settled records)", () => {
  test("ticks for a settled parked wait neither claim nor re-read the forge; a moved check still posts once", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRow(store, forge, { limitName: MAX_QUOTA_PERCENT_5H_ENV, dueAtMs: NINE });
    expect(forge.statuses).toHaveLength(1);
    const notices = store.reviewLimitWaitNotices!;
    const counts = countNoticeClaims(store);
    const before = (await notices.list())[0]!;
    const listCalls = forge.control.listCalls;
    const createCalls = forge.control.createCalls;

    for (const offset of [1_000, 2_000, 3_000]) {
      await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + offset });
    }
    expect(forge.control.listCalls).toBe(listCalls);
    expect(forge.control.createCalls).toBe(createCalls);
    expect(forge.statuses).toHaveLength(1);
    expect(counts.claim).toBe(0);
    expect(counts.release).toBe(0);
    const settled = (await notices.list())[0]!;
    expect(settled.description).toBe(before.description);
    expect(settled.updatedAtMs).toBe(before.updatedAtMs);
    expect(settled.claimToken).toBeNull();
    expect(settled.retryAfterMs).toBeNull();

    // A moved check minute is not settled: the claim/read/post path runs once.
    row.error = encodeLimitWaitMarker({
      limitName: MAX_QUOTA_PERCENT_5H_ENV,
      dueAtMs: NINE + 60_000,
      parkedAtMs: T0 + 3_000,
      limit: 10,
    });
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 4_000 });
    expect(forge.statuses).toHaveLength(2);
    expect(forge.statuses[1]!.description).toContain("2026-12-31 09:01 UTC or sooner");
    expect(counts.claim).toBeGreaterThan(0);
  });

  test("ticks for a leased early check neither claim nor read the forge, so admission can confirm running and cancel can finish it", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRow(store, forge, { limitName: MAX_QUOTA_PERCENT_5H_ENV, dueAtMs: NINE });
    const counts = countNoticeClaims(store);
    const listCalls = forge.control.listCalls;

    row.state = "leased";
    for (const offset of [1_000, 2_000, 3_000]) {
      await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + offset });
    }
    expect(forge.control.listCalls).toBe(listCalls);
    expect(forge.statuses).toHaveLength(1);
    expect(counts.claim).toBe(0);
    expect(counts.release).toBe(0);

    // Admission lands while no tick holds the claim: running is confirmed
    // in the record, so a later cancel owns (and finishes) that pending.
    await reconcileReviewLimitWaitForRow({
      store,
      api: forge.api,
      row,
      logger: () => undefined,
      nowMs: T0 + 60_000,
      resumed: true,
    });
    expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", description: REVIEW_RUNNING_DESCRIPTION });
    expect((await store.reviewLimitWaitNotices!.list())[0]?.description).toBe(REVIEW_RUNNING_DESCRIPTION);

    row.state = "cancelled";
    await reconcileReviewLimitWaitForRow({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 + 120_000 });
    expect(forge.statuses.at(-1)).toMatchObject({
      state: "warning",
      description: "Jumi review skipped: cancelled",
    });
  });

  test("a park pass posts the limit text over a diverged running status even when the record already matches", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRow(store, forge, { limitName: MAX_QUOTA_PERCENT_5H_ENV, dueAtMs: NINE });
    seedStatus(forge, {
      context: "jumi/opencode-review",
      state: "pending",
      description: REVIEW_RUNNING_DESCRIPTION,
      target_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/7",
    });
    await reconcileReviewLimitWaitAfterPark({
      store,
      api: forge.api,
      row,
      logger: () => undefined,
      nowMs: T0 + 60_000,
    });
    expect(forge.statuses.at(-1)?.description).toBe(forge.statuses[0]!.description);
    expect(forge.statuses.at(-1)?.description).not.toBe(REVIEW_RUNNING_DESCRIPTION);
  });
});

describe("review limit wait status (Pi recovery recognition)", () => {
  test("a pending maintainer hold is still recognised after restart and a limit wait is never a verdict", async () => {
    const limitDescription = reviewLimitWaitDescription({
      limitName: MAX_MODEL_RUNS_PER_24H_ENV,
      dueAtMs: NINE,
      parkedAtMs: T0,
      limit: 10,
    });
    const holdDescription = maintainerHoldPendingDescription(1);
    const rowTarget = "https://gitea.kirmanak.stream/kirmanak/demo/pulls/7#jumi-review-row-1";
    const statuses = [
      {
        id: 1,
        context: "jumi/opencode-review",
        state: "pending" as const,
        description: limitDescription,
        target_url: rowTarget,
      },
      {
        id: 2,
        context: "jumi/opencode-review",
        state: "pending" as const,
        description: holdDescription,
        target_url: rowTarget,
      },
    ];
    const api = { listCommitStatuses: async () => statuses } as unknown as ReviewApi;
    const hold = await findPiRecoveryStatus({
      api,
      owner: "kirmanak",
      repo: "demo",
      headSha: "headsha",
      expectedState: "pending",
      expectedReason: [holdDescription],
      rowId: 1,
    });
    expect(hold?.description).toBe(holdDescription);

    const limitOnly = await findPiRecoveryStatus({
      api: { listCommitStatuses: async () => [statuses[0]] } as unknown as ReviewApi,
      owner: "kirmanak",
      repo: "demo",
      headSha: "headsha",
      expectedState: "pending",
      expectedReason: [limitDescription],
      rowId: 1,
    });
    expect(limitOnly).toBeUndefined();
  });
});

/** Tick extras for the Pi limit tests: a throwing session seam unless a
 * working one is supplied for the resumed tick. */
function piLimitTickExtras(opts: {
  nowMs: () => number;
  checkout: string;
  sessionDepsFor?: PiJobSeams["sessionDepsFor"];
}) {
  return {
    now: opts.nowMs,
    engine: async () => {
      throw new Error("must not spawn legacy on pi");
    },
    piDeployment: {
      mode: "pi" as const,
      catalog: {
        "pi-go-spark": {
          provider: PI_GO_PROVIDER_ID,
          model: PI_GO_MODEL_ID,
          effort: "high",
          endpoint: "https://opencode.ai/zen/go/v1",
          fundingPool: "go-pool",
          payer: "go-subscription",
          credentialRef: "env:EXAMPLE_GO_KEY",
          scopes: ["public"],
          sku: "contributor",
        },
      },
      allowlist: ["pi-go-spark"],
    } as never,
    piSeams: {
      sandboxAvailable: true,
      sessionDepsFor:
        opts.sessionDepsFor ??
        (async () => {
          throw new Error("session must not start while the limit refuses admission");
        }),
      workdirForReview: opts.checkout,
      nowMs: opts.nowMs,
    },
  };
}

function piSeamsFor(words: string): PiJobSeams {
  void words;
  return {
    sandboxAvailable: true,
    sessionDepsFor: async () => {
      throw new Error("session must not start while the limit refuses admission");
    },
  };
}

describe("review limit wait status (engine tick)", () => {
  forEachForge("legacy tick replaces running with the limit pending and posts no comment", async (preset) => {
    await withWorkspace(async (workspace) => {
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      const admitted = await store.admitModelRun({
        jobId: 999,
        jobKey: "review:kirmanak/demo#99:other",
        kind: "review",
        limit: 1,
        now: new Date(T0),
      });
      expect(admitted.admitted).toBe(true);
      const forge = statusForgeFor(preset);
      expect(forgeKindOf(forge.api)).toBe(preset.name);
      let ran = 0;
      const tick = await processEngineTick(
        store,
        makeConfig({ workdir: workspace, home: workspace, maxModelRunsPer24h: 1 }),
        forge.api,
        "engine-1",
        {
          now: () => T0,
          gitRunner: frozenGit(),
          workspacePreparer: async () => undefined,
          verdictContract: "legacy" as const,
          openCodeRunner: async () => {
            ran++;
            return { status: "ok" };
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(ran).toBe(0);
      expect(forge.statuses.map((status) => [status.state, status.description])).toEqual([
        ["pending", REVIEW_RUNNING_DESCRIPTION],
        ["pending", expect.stringContaining("Model starts per 24 hours")],
      ]);
      expect(forge.statuses[1]!.description).toContain("2027-01-01 06:00 UTC or sooner");
      expect(forge.comments).toEqual([]);
      const row = store.rows[0]!;
      expect(row.state).toBe("queued");
      expect(row.attempt).toBe(0);
      expect(store.modelRuns).toHaveLength(1);
    });
  });

  test("legacy early-wake tick with the same check time adds no status at all", async () => {
    await withWorkspace(async (workspace) => {
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      await store.admitModelRun({
        jobId: 999,
        jobKey: "review:kirmanak/demo#99:other",
        kind: "review",
        limit: 1,
        now: new Date(T0),
      });
      const forge = statusForge();
      let ran = 0;
      const config = makeConfig({ workdir: workspace, home: workspace, maxModelRunsPer24h: 1 });
      const extras = {
        gitRunner: frozenGit(),
        workspacePreparer: async () => undefined,
        verdictContract: "legacy" as const,
        openCodeRunner: async () => {
          ran++;
          return { status: "ok" as const };
        },
      };
      await processEngineTick(store, config, forge.api, "engine-1", { ...extras, now: () => T0 }, () => undefined);
      expect(forge.statuses).toHaveLength(2);
      const row = store.rows[0]!;
      row.leasedUntil = T0 + 3_600_000;
      await processEngineTick(
        store,
        config,
        forge.api,
        "engine-1",
        { ...extras, now: () => T0 + 3_600_000 },
        () => undefined
      );
      expect(ran).toBe(0);
      expect(forge.statuses).toHaveLength(2);
      expect(forge.statuses.at(-1)?.description).toContain("Model starts per 24 hours");
      expect(store.rows[0]?.state).toBe("queued");
      expect(store.modelRuns).toHaveLength(1);
    });
  });

  test("legacy early wake over a verdict or pending hold adds no status and leaves it untouched", async () => {
    for (const seeded of [
      { state: "failure", description: "Review requested changes" },
      { state: "pending", description: maintainerHoldPendingDescription(1) },
    ]) {
      await withWorkspace(async (workspace) => {
        const store = new MemoryReviewJobStore();
        const forge = statusForge();
        seedStatus(forge, { context: "jumi/opencode-review", ...seeded });
        await store.admitModelRun({
          jobId: 999,
          jobKey: "review:kirmanak/demo#99:other",
          kind: "review",
          limit: 1,
          now: new Date(T0),
        });
        // Park on a five-hour limit while the verdict/hold is latest: the
        // notice posts nothing over it, but the settled record keeps the
        // row's resume identity for the early wake below.
        const row = await parkedRow(store, forge, { limitName: MAX_QUOTA_PERCENT_5H_ENV, dueAtMs: NINE });
        expect(forge.statuses).toHaveLength(1);
        expect(forge.statuses[0]).toMatchObject(seeded);
        const settled = (await store.reviewLimitWaitNotices!.list())[0];
        expect(settled?.rowId).toBe(row.id);
        expect(settled?.description).toContain("Five-hour subscription use");

        // Another runner's quota recovery wakes the row early (its due
        // time pulled to now) while admission is still refused here.
        // Leasing strips the limit marker, so only the retained record
        // can defer "running" in the legacy executor.
        row.leasedUntil = T0 + 60_000;
        let ran = 0;
        const config = makeConfig({ workdir: workspace, home: workspace, maxModelRunsPer24h: 1 });
        await processEngineTick(
          store,
          config,
          forge.api,
          "engine-1",
          {
            now: () => T0 + 60_000,
            gitRunner: frozenGit(),
            workspacePreparer: async () => undefined,
            verdictContract: "legacy" as const,
            openCodeRunner: async () => {
              ran++;
              return { status: "ok" as const };
            },
          },
          () => undefined
        );
        expect(ran).toBe(0);
        expect(forge.statuses).toHaveLength(1);
        expect(forge.statuses[0]).toMatchObject(seeded);
        expect(forge.comments).toEqual([]);
        expect(store.rows[0]?.state).toBe("queued");
        expect(store.modelRuns).toHaveLength(1);
        expect((await store.reviewLimitWaitNotices!.list())[0]?.rowId).toBe(row.id);

        // The re-park settled over the verdict/hold: the next router tick
        // spends no forge read on it.
        const listCalls = forge.control.listCalls;
        await reconcileReviewLimitWaitOnTick({
          store,
          api: forge.api,
          logger: () => undefined,
          nowMs: T0 + 120_000,
        });
        expect(forge.control.listCalls).toBe(listCalls);
        expect(forge.statuses).toHaveLength(1);
        expect(forge.statuses[0]).toMatchObject(seeded);
      });
    }
  });

  test("legacy resumed tick shows running again once a model starts, then the verdict", async () => {
    await withWorkspace(async (workspace) => {
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      await store.admitModelRun({
        jobId: 999,
        jobKey: "review:kirmanak/demo#99:other",
        kind: "review",
        limit: 1,
        now: new Date(T0),
      });
      const forge = statusForge();
      const extras = {
        gitRunner: frozenGit(),
        workspacePreparer: async () => undefined,
        verdictContract: "legacy" as const,
        openCodeRunner: async (opts: { workdir: string }) => {
          await writeFile(join(opts.workdir, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok" as const };
        },
      };
      const config = makeConfig({ workdir: workspace, home: workspace, maxModelRunsPer24h: 1 });
      await processEngineTick(store, config, forge.api, "engine-1", { ...extras, now: () => T0 }, () => undefined);
      expect(forge.statuses.map((status) => status.state)).toEqual(["pending", "pending"]);

      const later = T0 + 24 * 60 * 60 * 1000 + 60_000;
      await processEngineTick(store, config, forge.api, "engine-1", { ...extras, now: () => later }, () => undefined);
      const descriptions = forge.statuses.map((status) => status.description);
      expect(descriptions[0]).toBe(REVIEW_RUNNING_DESCRIPTION);
      expect(descriptions[1]).toContain("Model starts per 24 hours");
      expect(descriptions[2]).toBe(REVIEW_RUNNING_DESCRIPTION);
      expect(forge.statuses.at(-1)?.state).toBe("success");
      expect(store.rows[0]?.state).toBe("succeeded");
    });
  });

  forEachForge("Pi tick at the model start limit creates one pending limit status and no comment", async (preset) => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-review-limit-"], async (workdir) => {
      const checkout = join(workdir, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      await store.admitModelRun({
        jobId: 999,
        jobKey: "review:kirmanak/demo#99:other",
        kind: "review",
        limit: 1,
        now: new Date(T0),
      });
      const forge = statusForgeFor(preset);
      expect(forgeKindOf(forge.api)).toBe(preset.name);
      let legacyRan = 0;
      const tick = await processEngineTick(
        store,
        makeConfig({ workdir, home: workdir, harnessMode: "pi", maxModelRunsPer24h: 1 }),
        forge.api,
        "engine-1",
        {
          now: () => T0,
          engine: async () => {
            legacyRan++;
            throw new Error("must not spawn legacy on pi");
          },
          piDeployment: {
            mode: "pi" as const,
            catalog: {
              "pi-go-spark": {
                provider: PI_GO_PROVIDER_ID,
                model: PI_GO_MODEL_ID,
                effort: "high",
                endpoint: "https://opencode.ai/zen/go/v1",
                fundingPool: "go-pool",
                payer: "go-subscription",
                credentialRef: "env:EXAMPLE_GO_KEY",
                scopes: ["public"],
                sku: "contributor",
              },
            },
            allowlist: ["pi-go-spark"],
          } as never,
          piSeams: { ...piSeamsFor("x"), workdirForReview: checkout, nowMs: () => T0 },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(legacyRan).toBe(0);
      expect(forge.statuses).toHaveLength(1);
      expect(forge.statuses[0]).toMatchObject({ state: "pending", context: "jumi/opencode-review" });
      expect(forge.statuses[0]!.description).toContain("Model starts per 24 hours");
      expect(forge.comments).toEqual([]);
      const row = store.rows[0]!;
      expect(row.state).toBe("queued");
      expect(row.attempt).toBe(0);
      expect(store.modelRuns).toHaveLength(1);
    });
  });

  test("Pi tick over an ended episode's skipped warning on the same head posts one pending limit status", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-review-limit-"], async (workdir) => {
      const checkout = join(workdir, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      await store.admitModelRun({
        jobId: 999,
        jobKey: "review:kirmanak/demo#99:other",
        kind: "review",
        limit: 1,
        now: new Date(T0),
      });
      const forge = statusForge();
      // The previous episode on this head ended as skipped (PR closed,
      // then reopened): its warning must not suppress the new row's
      // limit-wait pending.
      seedStatus(forge, {
        context: "jumi/opencode-review",
        state: "warning",
        description: "Jumi review skipped: PR closed",
      });
      const tick = await processEngineTick(
        store,
        makeConfig({ workdir, home: workdir, harnessMode: "pi", maxModelRunsPer24h: 1 }),
        forge.api,
        "engine-1",
        piLimitTickExtras({ nowMs: () => T0, checkout }),
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(forge.statuses).toHaveLength(2);
      expect(forge.statuses[0]).toMatchObject({ state: "warning", description: "Jumi review skipped: PR closed" });
      expect(forge.statuses[1]).toMatchObject({ state: "pending", context: "jumi/opencode-review" });
      expect(forge.statuses[1]!.description).toContain("Model starts per 24 hours");
      expect(forge.comments).toEqual([]);
      expect(store.rows[0]?.state).toBe("queued");
      expect(store.modelRuns).toHaveLength(1);
    });
  });

  test("Pi early wake keeps the limit text, and a resumed Pi tick posts running exactly once before the verdict", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    await withTempDirs(["jumi-pi-review-limit-"], async (workdir) => {
      const checkout = join(workdir, "checkout");
      await Bun.write(join(checkout, "src", "demo.ts"), "old\n");
      const store = new MemoryReviewJobStore();
      await store.enqueue(makeJob());
      await store.admitModelRun({
        jobId: 999,
        jobKey: "review:kirmanak/demo#99:other",
        kind: "review",
        limit: 1,
        now: new Date(T0),
      });
      const forge = statusForge();
      const config = makeConfig({ workdir, home: workdir, harnessMode: "pi", maxModelRunsPer24h: 1 });

      // First tick parks on the model-start limit.
      await processEngineTick(
        store,
        config,
        forge.api,
        "engine-1",
        piLimitTickExtras({ nowMs: () => T0, checkout }),
        () => undefined
      );
      expect(forge.statuses).toHaveLength(1);
      expect(forge.statuses[0]).toMatchObject({ state: "pending", context: "jumi/opencode-review" });
      expect(forge.statuses[0]!.description).toContain("Model starts per 24 hours");

      // Early wake while still blocked: admission is refused again and
      // the limit text stays exactly as it is (no running flash).
      const row = store.rows[0]!;
      row.leasedUntil = T0 + 3_600_000;
      await processEngineTick(
        store,
        config,
        forge.api,
        "engine-1",
        piLimitTickExtras({ nowMs: () => T0 + 3_600_000, checkout }),
        () => undefined
      );
      expect(forge.statuses).toHaveLength(1);
      expect(forge.statuses[0]!.description).toContain("Model starts per 24 hours");
      expect(forge.statuses.some((status) => status.description === REVIEW_RUNNING_DESCRIPTION)).toBe(false);
      expect(store.rows[0]?.state).toBe("queued");
      expect(store.modelRuns).toHaveLength(1);

      // Past the check time a model is admitted: the armed resume posts
      // ordinary pending exactly once, then the Pi verdict lands.
      const later = T0 + 24 * 60 * 60 * 1000 + 60_000;
      store.rows[0]!.leasedUntil = later;
      await processEngineTick(
        store,
        config,
        forge.api,
        "engine-1",
        piLimitTickExtras({
          nowMs: () => later,
          checkout,
          sessionDepsFor: async () => {
            const { runtime, model } = await makeLoopback("jumi-pi-limit-resume-loopback", [
              { tool: "jumi_set_verdict", args: { state: "success" } },
            ]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        }),
        () => undefined
      );
      const descriptions = forge.statuses.map((status) => status.description);
      expect(descriptions.filter((description) => description === REVIEW_RUNNING_DESCRIPTION)).toHaveLength(1);
      expect(descriptions[1]).toBe(REVIEW_RUNNING_DESCRIPTION);
      expect(forge.statuses.at(-1)?.state).toBe("success");
      expect(forge.comments).toEqual([]);
      expect(store.rows[0]?.state).toBe("succeeded");
    });
  });

  test("off mode through the tick finishes a parked wait and leaves an untouched review without a status", async () => {
    await withWorkspace(async (workspace) => {
      const store = new MemoryReviewJobStore();
      const forge = statusForge();
      const row = await parkedRow(store, forge, { limitName: MAX_MODEL_RUNS_PER_24H_ENV, dueAtMs: NINE });
      expect(forge.statuses).toHaveLength(1);
      const offApi = makeReviewApi({
        getPRFiles: async () => [makeFile()],
        getPR: async () => makePR(),
        getRepo: async () => makeRepo(),
        getRepoFile: async () => ({ found: true as const, content: "mode: off\n" }),
        createCommitStatus: async (
          _o: string,
          _r: string,
          sha: string,
          status: { state: string; context?: string; description?: string; target_url?: string }
        ) => {
          forge.statuses.push({
            id: 900 + forge.statuses.length,
            sha,
            context: status.context,
            state: status.state,
            description: status.description,
            target_url: status.target_url,
          });
          return status as never;
        },
        listCommitStatuses: async (_o: string, _r: string, sha: string) =>
          forge.statuses
            .filter((status) => status.sha === sha)
            .map((status) => ({
              id: status.id,
              context: status.context,
              state: status.state,
              description: status.description,
              target_url: status.target_url,
            })) as never,
      }) as unknown as ReviewApi;
      row.leasedUntil = 0;
      await processEngineTick(
        store,
        makeConfig({ workdir: workspace, home: workspace }),
        offApi,
        "engine-1",
        { now: () => T0 + 60_000, gitRunner: frozenGit(), workspacePreparer: async () => undefined },
        () => undefined
      );
      expect(store.rows[0]?.state).toBe("skipped");
      expect(forge.statuses.at(-1)).toMatchObject({
        state: "warning",
        description: `Jumi review skipped: ${REPO_MODE_OFF_REASON}`,
      });

      const fresh = new MemoryReviewJobStore();
      await fresh.enqueue(makeJob());
      const before = forge.statuses.length;
      await processEngineTick(
        fresh,
        makeConfig({ workdir: workspace, home: workspace }),
        offApi,
        "engine-1",
        { now: () => T0 + 60_000, gitRunner: frozenGit(), workspacePreparer: async () => undefined },
        () => undefined
      );
      expect(fresh.rows[0]?.state).toBe("skipped");
      expect(forge.statuses).toHaveLength(before);
    });
  });

  test("off mode through the tick finishes every parked wait in the repo, not only the leased row", async () => {
    await withWorkspace(async (workspace) => {
      const store = new MemoryReviewJobStore();
      const forge = statusForge();
      await parkedRowFor(store, forge, {
        prNumber: 7,
        headSha: "headsha",
        delivery: "delivery-1",
        leasedUntil: 0,
      });
      await parkedRowFor(store, forge, {
        prNumber: 8,
        headSha: "parked-sha",
        delivery: "delivery-2",
        leasedUntil: NINE,
      });
      await store.enqueue(makeJob({ prNumber: 9, headSha: "untouched-sha", delivery: "delivery-3" }));
      expect(forge.statuses).toHaveLength(2);
      const offApi = makeReviewApi({
        getPRFiles: async () => [makeFile()],
        getPR: async () => makePR(),
        getRepo: async () => makeRepo(),
        getRepoFile: async () => ({ found: true as const, content: "mode: off\n" }),
        createCommitStatus: async (
          _o: string,
          _r: string,
          sha: string,
          status: { state: string; context?: string; description?: string; target_url?: string }
        ) => {
          forge.statuses.push({
            id: 900 + forge.statuses.length,
            sha,
            context: status.context,
            state: status.state,
            description: status.description,
            target_url: status.target_url,
          });
          return status as never;
        },
        listCommitStatuses: async (_o: string, _r: string, sha: string) =>
          forge.statuses
            .filter((status) => status.sha === sha)
            .map((status) => ({
              id: status.id,
              context: status.context,
              state: status.state,
              description: status.description,
              target_url: status.target_url,
            })) as never,
      }) as unknown as ReviewApi;
      await processEngineTick(
        store,
        makeConfig({ workdir: workspace, home: workspace }),
        offApi,
        "engine-1",
        { now: () => T0 + 60_000, gitRunner: frozenGit(), workspacePreparer: async () => undefined },
        () => undefined
      );
      for (const sha of ["headsha", "parked-sha"]) {
        const shaStatuses = forge.statuses.filter((status) => status.sha === sha);
        expect(shaStatuses).toHaveLength(2);
        expect(shaStatuses.at(-1)).toMatchObject({
          state: "warning",
          description: `Jumi review skipped: ${REPO_MODE_OFF_REASON}`,
        });
      }
      expect(forge.statuses.filter((status) => status.sha === "untouched-sha")).toEqual([]);
      // The leased row settled skipped (record dropped); the still-parked
      // row's record is retained for a possible revival.
      const retained = await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "demo");
      expect(retained).toHaveLength(1);
      expect(retained[0]).toMatchObject({ headSha: "parked-sha", endReason: REPO_MODE_OFF_REASON });
    });
  });

  test("off mode through the reclaim tick finishes a parked-only repository with no leasable row", async () => {
    await withWorkspace(async (workspace) => {
      const store = new MemoryReviewJobStore();
      const forge = statusForge();
      // The only review row in the repo is parked until its limit reset:
      // it cannot lease, so no engine/worker tick off branch ever runs.
      const row = await parkedRowFor(store, forge, {
        prNumber: 7,
        headSha: "parked-only-sha",
        delivery: "delivery-parked-only",
        leasedUntil: NINE,
      });
      await store.enqueue(makeJob({ prNumber: 9, headSha: "untouched-sha", delivery: "delivery-untouched" }));
      expect(row.state).toBe("queued");
      expect(forge.statuses).toHaveLength(1);
      expect(forge.statuses[0]).toMatchObject({ sha: "parked-only-sha", state: "pending" });
      const offApi = makeReviewApi({
        getPRFiles: async () => [makeFile()],
        getPR: async () => makePR(),
        getRepo: async () => makeRepo(),
        getRepoFile: async () => ({ found: true as const, content: "mode: off\n" }),
        createCommitStatus: async (
          _o: string,
          _r: string,
          sha: string,
          status: { state: string; context?: string; description?: string; target_url?: string }
        ) => {
          forge.statuses.push({
            id: 900 + forge.statuses.length,
            sha,
            context: status.context,
            state: status.state,
            description: status.description,
            target_url: status.target_url,
          });
          return status as never;
        },
        listCommitStatuses: async (_o: string, _r: string, sha: string) =>
          forge.statuses
            .filter((status) => status.sha === sha)
            .map((status) => ({
              id: status.id,
              context: status.context,
              state: status.state,
              description: status.description,
              target_url: status.target_url,
            })) as never,
      }) as unknown as ReviewApi;
      await reclaimExpiredJobs(
        store,
        offApi,
        makeConfig({ workdir: workspace, home: workspace }),
        () => undefined,
        T0 + 60_000
      );
      expect(forge.statuses).toHaveLength(2);
      expect(forge.statuses.at(-1)).toMatchObject({
        sha: "parked-only-sha",
        state: "warning",
        description: `Jumi review skipped: ${REPO_MODE_OFF_REASON}`,
      });
      expect(forge.statuses.filter((status) => status.sha === "untouched-sha")).toEqual([]);
      // The status finished and the record is retained for revival; the
      // parked ledger row itself is untouched.
      const retained = await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "demo");
      expect(retained).toHaveLength(1);
      expect(retained[0]).toMatchObject({
        headSha: "parked-only-sha",
        description: forge.statuses[0]?.description,
        endReason: REPO_MODE_OFF_REASON,
      });
      expect(row.state).toBe("queued");
    });
  });

  test("reclaim tick: one 500 from jumi-config does not finish a parked wait as off", async () => {
    await withWorkspace(async (workspace) => {
      const store = new MemoryReviewJobStore();
      const forge = statusForge();
      const row = await parkedRowFor(store, forge, {
        prNumber: 7,
        headSha: "parked-only-sha",
        delivery: "delivery-parked-only",
        leasedUntil: NINE,
      });
      expect(forge.statuses).toHaveLength(1);
      let ownerDown = true;
      let ownerModeOff = false;
      const api = reclaimStatusApi(forge, async (_owner, repo) => {
        if (repo !== "jumi-config") return { found: false };
        if (ownerDown) throw new Error("500 from jumi-config");
        return ownerModeOff ? { found: true, content: "mode: off\n" } : { found: false };
      });
      const reclaim = (nowMs: number) =>
        reclaimExpiredJobs(store, api, makeConfig({ workdir: workspace, home: workspace }), () => undefined, nowMs);
      await reclaim(T0 + 60_000);
      // The failed read leaves the limit pending and its record alone.
      expect(forge.statuses).toHaveLength(1);
      expect(forge.statuses.at(-1)).toMatchObject({ sha: "parked-only-sha", state: "pending" });
      expect(await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "demo")).toMatchObject([
        { headSha: "parked-only-sha", endReason: null },
      ]);
      // Later ticks with working settings (no mode key) never finish it
      // as off retroactively.
      ownerDown = false;
      for (const nowMs of [T0 + 121_000, T0 + 182_000, T0 + 243_000]) {
        await reclaim(nowMs);
        expect(forge.statuses).toHaveLength(1);
      }
      // A conclusive inherited `off` (owner file only) still finishes it.
      ownerModeOff = true;
      await reclaim(T0 + 304_000);
      expect(forge.statuses.at(-1)).toMatchObject({
        sha: "parked-only-sha",
        state: "warning",
        description: `Jumi review skipped: ${REPO_MODE_OFF_REASON}`,
      });
      expect(row.state).toBe("queued");
      expect(store.modelRuns).toHaveLength(0);
    });
  });

  test("reclaim tick: one 500 reading the repository file does not finish a parked wait as off, even with owner mode off", async () => {
    await withWorkspace(async (workspace) => {
      const store = new MemoryReviewJobStore();
      const forge = statusForge();
      const row = await parkedRowFor(store, forge, {
        prNumber: 7,
        headSha: "parked-only-sha",
        delivery: "delivery-parked-only",
        leasedUntil: NINE,
      });
      expect(forge.statuses).toHaveLength(1);
      let repoDown = true;
      const api = reclaimStatusApi(forge, async (_owner, repo) => {
        if (repo === "jumi-config") return { found: true, content: "mode: off\n" };
        if (repoDown) throw new Error("500 reading repository .jumi.yml");
        return { found: false };
      });
      const reclaim = (nowMs: number) =>
        reclaimExpiredJobs(store, api, makeConfig({ workdir: workspace, home: workspace }), () => undefined, nowMs);
      await reclaim(T0 + 60_000);
      // The repository read failed, so the inherited owner `off` is not a
      // conclusive read for the wait finish: the limit pending and its
      // record stay exactly as they were.
      expect(forge.statuses).toHaveLength(1);
      expect(forge.statuses.at(-1)).toMatchObject({ sha: "parked-only-sha", state: "pending" });
      expect(await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "demo")).toMatchObject([
        { headSha: "parked-only-sha", endReason: null },
      ]);
      // Once the repository file reads again (missing), the inherited
      // owner `off` is conclusive and finishes the wait.
      repoDown = false;
      await reclaim(T0 + 121_000);
      expect(forge.statuses.at(-1)).toMatchObject({
        sha: "parked-only-sha",
        state: "warning",
        description: `Jumi review skipped: ${REPO_MODE_OFF_REASON}`,
      });
      expect(row.state).toBe("queued");
      expect(store.modelRuns).toHaveLength(0);
    });
  });

  test("reclaim tick: turning mode back on restores the limit text while still parked", async () => {
    await withWorkspace(async (workspace) => {
      const store = new MemoryReviewJobStore();
      const forge = statusForge();
      const row = await parkedRowFor(store, forge, {
        prNumber: 7,
        headSha: "parked-only-sha",
        delivery: "delivery-parked-only",
        leasedUntil: NINE,
      });
      const limitDescription = forge.statuses[0]?.description;
      let repoModeContent = "mode: off\n";
      const api = reclaimStatusApi(forge, async (_owner, repo) =>
        repo === "jumi-config" ? { found: false } : { found: true, content: repoModeContent }
      );
      const reclaim = (nowMs: number) =>
        reclaimExpiredJobs(store, api, makeConfig({ workdir: workspace, home: workspace }), () => undefined, nowMs);
      await reclaim(T0 + 60_000);
      expect(forge.statuses.at(-1)).toMatchObject({
        sha: "parked-only-sha",
        state: "warning",
        description: `Jumi review skipped: ${REPO_MODE_OFF_REASON}`,
      });
      // Back on inside the throttle window: not observed yet, so the
      // skipped status and the retained record stay exactly as they are.
      repoModeContent = "mode: full\n";
      await reclaim(T0 + 90_000);
      expect(forge.statuses).toHaveLength(2);
      expect(await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "demo")).toMatchObject([
        { headSha: "parked-only-sha", endReason: REPO_MODE_OFF_REASON },
      ]);
      // At the next successful mode check the limit text returns.
      await reclaim(T0 + 121_000);
      expect(forge.statuses.at(-1)).toMatchObject({
        sha: "parked-only-sha",
        state: "pending",
        description: limitDescription,
      });
      expect(await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "demo")).toMatchObject([
        { headSha: "parked-only-sha", description: limitDescription, endReason: null },
      ]);
      await reclaim(T0 + 182_000);
      expect(forge.statuses).toHaveLength(3);
      expect(row.state).toBe("queued");
      expect(store.modelRuns).toHaveLength(0);
    });
  });

  test("reclaim tick finishes a remembered running status after cancel when the park post failed", async () => {
    await withWorkspace(async (workspace) => {
      const store = new MemoryReviewJobStore();
      const forge = statusForge();
      // Legacy first attempt posted "running", hit the limit while the
      // wait post failed in the outage, and never landed the limit text.
      seedStatus(forge, { context: "jumi/opencode-review", state: "pending", description: REVIEW_RUNNING_DESCRIPTION });
      await store.enqueue(makeJob());
      const row = store.rows[0]!;
      row.error = encodeLimitWaitMarker({
        limitName: MAX_MODEL_RUNS_PER_24H_ENV,
        dueAtMs: NINE,
        parkedAtMs: T0,
        limit: 10,
      });
      row.leasedUntil = NINE;
      forge.control.outage = true;
      await reconcileReviewLimitWaitAfterPark({ store, api: forge.api, row, logger: () => undefined, nowMs: T0 });
      forge.control.outage = false;
      expect(forge.statuses).toHaveLength(1);
      // The park pass remembered this review's own running pending.
      expect((await store.reviewLimitWaitNotices!.list())[0]?.description).toBe(REVIEW_RUNNING_DESCRIPTION);
      const attemptsBefore = row.attempt;
      row.state = "cancelled";
      const api = reclaimStatusApi(forge, async () => ({ found: false }));
      const reclaim = (nowMs: number) =>
        reclaimExpiredJobs(store, api, makeConfig({ workdir: workspace, home: workspace }), () => undefined, nowMs);
      await reclaim(T0 + 60_000);
      expect(forge.statuses).toHaveLength(1); // still inside the retry floor
      await reclaim(T0 + 400_000);
      expect(forge.statuses.at(-1)).toMatchObject({
        state: "warning",
        description: "Jumi review skipped: cancelled",
      });
      expect(await store.reviewLimitWaitNotices!.list()).toEqual([]);
      // Finished without rerunning the cancelled review.
      expect(store.rows[0]?.state).toBe("cancelled");
      expect(store.rows[0]?.attempt).toBe(attemptsBefore);
      expect(store.modelRuns).toHaveLength(0);
    });
  });

  test("tick mode lookup is throttled per repository and finishes the wait once off is observed", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    await parkedRowFor(store, forge, {
      prNumber: 7,
      headSha: "parked-only-sha",
      delivery: "delivery-parked-only",
      leasedUntil: NINE,
    });
    expect(forge.statuses).toHaveLength(1);
    let mode = "full";
    let modeCalls = 0;
    const resolveRepoMode = async (): Promise<string> => {
      modeCalls++;
      return mode;
    };
    await reconcileReviewLimitWaitOnTick({
      store,
      api: forge.api,
      logger: () => undefined,
      nowMs: T0 + 60_000,
      resolveRepoMode,
    });
    expect(modeCalls).toBe(1);
    expect(forge.statuses).toHaveLength(1);
    // Turning off inside the throttle window is not observed yet: the
    // settled parked wait stays exactly as it is, with no forge read.
    mode = "off";
    const listCalls = forge.control.listCalls;
    await reconcileReviewLimitWaitOnTick({
      store,
      api: forge.api,
      logger: () => undefined,
      nowMs: T0 + 90_000,
      resolveRepoMode,
    });
    expect(modeCalls).toBe(1);
    expect(forge.statuses).toHaveLength(1);
    expect(forge.control.listCalls).toBe(listCalls);
    // Past the window the off mode is observed and the wait finishes.
    await reconcileReviewLimitWaitOnTick({
      store,
      api: forge.api,
      logger: () => undefined,
      nowMs: T0 + 121_000,
      resolveRepoMode,
    });
    expect(modeCalls).toBe(2);
    expect(forge.statuses.at(-1)).toMatchObject({
      sha: "parked-only-sha",
      state: "warning",
      description: `Jumi review skipped: ${REPO_MODE_OFF_REASON}`,
    });
    // Retained for revival: limit text plus the off end reason.
    const retained = await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "demo");
    expect(retained).toHaveLength(1);
    expect(retained[0]).toMatchObject({ headSha: "parked-only-sha", endReason: REPO_MODE_OFF_REASON });
    expect(store.rows[0]?.state).toBe("queued");
    // Turning back on inside the throttle window does not revive yet:
    // no lookup, no forge read, record untouched.
    mode = "full";
    const listCallsAfterOff = forge.control.listCalls;
    await reconcileReviewLimitWaitOnTick({
      store,
      api: forge.api,
      logger: () => undefined,
      nowMs: T0 + 150_000,
      resolveRepoMode,
    });
    expect(modeCalls).toBe(2);
    expect(forge.statuses).toHaveLength(2);
    expect(forge.control.listCalls).toBe(listCallsAfterOff);
    // At the next successful check the limit text returns (the skipped
    // status is still the latest) and the end reason clears.
    await reconcileReviewLimitWaitOnTick({
      store,
      api: forge.api,
      logger: () => undefined,
      nowMs: T0 + 181_000,
      resolveRepoMode,
    });
    expect(modeCalls).toBe(3);
    expect(forge.statuses.at(-1)).toMatchObject({
      sha: "parked-only-sha",
      state: "pending",
      description: forge.statuses[0]?.description,
    });
    expect(await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "demo")).toMatchObject([
      { headSha: "parked-only-sha", endReason: null },
    ]);
    expect(store.rows[0]?.state).toBe("queued");
  });

  test("a retained off finish that already landed is not re-claimed or re-read on later off ticks, but a failed one still retries", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    await parkedRowFor(store, forge, {
      prNumber: 7,
      headSha: "parked-only-sha",
      delivery: "delivery-parked-only",
      leasedUntil: NINE,
    });
    expect(forge.statuses).toHaveLength(1);
    const limitDescription = forge.statuses[0]?.description;
    const counts = countNoticeClaims(store);
    let mode = "off";
    const resolveRepoMode = async (): Promise<string> => mode;
    const tick = (nowMs: number) =>
      reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs, resolveRepoMode });

    // The first conclusive off check cannot land its finish during the
    // outage: the record keeps the off end reason behind the retry
    // floor and the pending limit text stays exactly as it was.
    forge.control.outage = true;
    await tick(T0 + 60_000);
    forge.control.outage = false;
    expect(forge.statuses).toHaveLength(1);
    expect(forge.statuses.at(-1)).toMatchObject({
      sha: "parked-only-sha",
      state: "pending",
      description: limitDescription,
    });
    expect(await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "demo")).toMatchObject([
      { headSha: "parked-only-sha", description: limitDescription, endReason: REPO_MODE_OFF_REASON },
    ]);
    // Inside the retry floor the next off window makes no forge read.
    const listCallsDuringRetry = forge.control.listCalls;
    await tick(T0 + 121_000);
    expect(forge.control.listCalls).toBe(listCallsDuringRetry);
    expect(forge.statuses).toHaveLength(1);
    // Once the floor elapses the failed finish retries and lands.
    await tick(T0 + 500_000);
    expect(forge.statuses.at(-1)).toMatchObject({
      sha: "parked-only-sha",
      state: "warning",
      description: `Jumi review skipped: ${REPO_MODE_OFF_REASON}`,
    });
    const retained = (await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "demo"))[0]!;
    expect(retained).toMatchObject({
      headSha: "parked-only-sha",
      description: limitDescription,
      endReason: REPO_MODE_OFF_REASON,
      claimToken: null,
      retryAfterMs: null,
    });
    // A second conclusive off check more than the mode window later
    // makes no claim and no status read: the retained record is
    // settled and its skipped finish already landed.
    const claimsAfterLanding = counts.claim;
    const releasesAfterLanding = counts.release;
    const listCallsAfterLanding = forge.control.listCalls;
    const createCallsAfterLanding = forge.control.createCalls;
    await tick(T0 + 561_000);
    expect(counts.claim).toBe(claimsAfterLanding);
    expect(counts.release).toBe(releasesAfterLanding);
    expect(forge.control.listCalls).toBe(listCallsAfterLanding);
    expect(forge.control.createCalls).toBe(createCallsAfterLanding);
    expect(forge.statuses).toHaveLength(2);
    expect(await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "demo")).toMatchObject([
      { headSha: "parked-only-sha", description: limitDescription, endReason: REPO_MODE_OFF_REASON },
    ]);
    // Turning the mode back on still revives the retained wait.
    mode = "full";
    await tick(T0 + 622_000);
    expect(forge.statuses.at(-1)).toMatchObject({
      sha: "parked-only-sha",
      state: "pending",
      description: limitDescription,
    });
    expect(store.rows[0]?.state).toBe("queued");
    expect(store.modelRuns).toHaveLength(0);
  });

  test("tick mode lookup defers on any read error, generic or owner-file", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    await parkedRowFor(store, forge, {
      prNumber: 7,
      headSha: "parked-only-sha",
      delivery: "delivery-parked-only",
      leasedUntil: NINE,
    });
    expect(forge.statuses).toHaveLength(1);
    await reconcileReviewLimitWaitOnTick({
      store,
      api: forge.api,
      logger: () => undefined,
      nowMs: T0 + 60_000,
      resolveRepoMode: async () => {
        throw new Error("forge down");
      },
    });
    expect(forge.statuses).toHaveLength(1);
    await reconcileReviewLimitWaitOnTick({
      store,
      api: forge.api,
      logger: () => undefined,
      nowMs: T0 + 121_000,
      resolveRepoMode: async () => {
        throw ownerUnreadableError("owner file unreadable");
      },
    });
    // An owner-file read error is a failed settings read for the wait
    // finish (the job-start gate still refuses jobs on it): the limit
    // pending and its record stay exactly as they were.
    expect(forge.statuses).toHaveLength(1);
    expect(forge.statuses.at(-1)).toMatchObject({ sha: "parked-only-sha", state: "pending" });
    expect(await store.reviewLimitWaitNotices!.listForRepo("kirmanak", "demo")).toMatchObject([
      { headSha: "parked-only-sha", endReason: null },
    ]);
    // A null resolution (settings unreadable) defers the same way, and
    // the next conclusive `off` in a later window still finishes.
    await reconcileReviewLimitWaitOnTick({
      store,
      api: forge.api,
      logger: () => undefined,
      nowMs: T0 + 182_000,
      resolveRepoMode: async () => null,
    });
    expect(forge.statuses).toHaveLength(1);
    await reconcileReviewLimitWaitOnTick({
      store,
      api: forge.api,
      logger: () => undefined,
      nowMs: T0 + 243_000,
      resolveRepoMode: async () => "off",
    });
    expect(forge.statuses.at(-1)).toMatchObject({
      sha: "parked-only-sha",
      state: "warning",
      description: `Jumi review skipped: ${REPO_MODE_OFF_REASON}`,
    });
  });

  test("a verdict that lands after an off finish is never overwritten by a later revival", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    await parkedRowFor(store, forge, {
      prNumber: 7,
      headSha: "parked-only-sha",
      delivery: "delivery-parked-only",
      leasedUntil: NINE,
    });
    await reconcileReviewLimitWaitOnTick({
      store,
      api: forge.api,
      logger: () => undefined,
      nowMs: T0 + 60_000,
      resolveRepoMode: async () => "off",
    });
    expect(forge.statuses.at(-1)?.description).toBe(`Jumi review skipped: ${REPO_MODE_OFF_REASON}`);
    seedStatus(forge, {
      sha: "parked-only-sha",
      context: "jumi/opencode-review",
      state: "success",
      description: "no findings",
    });
    const count = forge.statuses.length;
    await reconcileReviewLimitWaitOnTick({
      store,
      api: forge.api,
      logger: () => undefined,
      nowMs: T0 + 121_000,
      resolveRepoMode: async () => "full",
    });
    expect(forge.statuses).toHaveLength(count);
    expect(forge.statuses.at(-1)).toMatchObject({ state: "success", description: "no findings" });
  });

  test("a retained off record drops when the parked row is cancelled", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const row = await parkedRowFor(store, forge, {
      prNumber: 7,
      headSha: "parked-only-sha",
      delivery: "delivery-parked-only",
      leasedUntil: NINE,
    });
    await reconcileReviewLimitWaitOnTick({
      store,
      api: forge.api,
      logger: () => undefined,
      nowMs: T0 + 60_000,
      resolveRepoMode: async () => "off",
    });
    expect(forge.statuses.at(-1)?.description).toBe(`Jumi review skipped: ${REPO_MODE_OFF_REASON}`);
    expect(await store.reviewLimitWaitNotices!.list()).toHaveLength(1);
    row.state = "cancelled";
    await reconcileReviewLimitWaitOnTick({ store, api: forge.api, logger: () => undefined, nowMs: T0 + 120_000 });
    // The skipped status already landed; the retained record drops
    // instead of lingering or reviving a cancelled review.
    expect(forge.statuses).toHaveLength(2);
    expect(await store.reviewLimitWaitNotices!.list()).toEqual([]);
  });
});

describe("postReviewRunningAfterLimitWait", () => {
  test("posts running over a limit wait once, and never overwrites a verdict", async () => {
    const forge = statusForge();
    seedStatus(forge, {
      context: "jumi/opencode-review",
      state: "pending",
      description: reviewLimitWaitDescription({
        limitName: MAX_MODEL_RUNS_PER_24H_ENV,
        dueAtMs: NINE,
        parkedAtMs: T0,
        limit: 10,
      }),
      target_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/7",
    });
    await postReviewRunningAfterLimitWait({ api: forge.api, owner: "kirmanak", repo: "demo", headSha: "headsha" });
    expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", description: REVIEW_RUNNING_DESCRIPTION });
    const count = forge.statuses.length;
    await postReviewRunningAfterLimitWait({ api: forge.api, owner: "kirmanak", repo: "demo", headSha: "headsha" });
    expect(forge.statuses).toHaveLength(count);
    seedStatus(forge, { context: "jumi/opencode-review", state: "success", description: "no findings" });
    await postReviewRunningAfterLimitWait({ api: forge.api, owner: "kirmanak", repo: "demo", headSha: "headsha" });
    expect(forge.statuses.at(-1)?.state).toBe("success");
  });

  test("posts running over an ended episode's skipped or incomplete terminal on the same head", async () => {
    for (const seeded of [
      { state: "warning", description: "Jumi review skipped: PR closed" },
      { state: "failure", description: "Incomplete review: no output" },
    ]) {
      const forge = statusForge();
      seedStatus(forge, { context: "jumi/opencode-review", ...seeded });
      await postReviewRunningAfterLimitWait({ api: forge.api, owner: "kirmanak", repo: "demo", headSha: "headsha" });
      expect(forge.statuses.at(-1)).toMatchObject({ state: "pending", description: REVIEW_RUNNING_DESCRIPTION });
    }
  });
});

describe("review limit wait closed-pull helper", () => {
  test("finishReviewLimitWaitForClosedPull is a no-op without records", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    await finishReviewLimitWaitForClosedPull({
      store,
      api: forge.api,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      logger: () => undefined,
      nowMs: T0,
    });
    expect(forge.statuses).toEqual([]);
  });

  test("finishReviewLimitWaitForClosedPull reaches the newest wait past 500 older records", async () => {
    const store = new MemoryReviewJobStore();
    const forge = statusForge();
    const notices = store.reviewLimitWaitNotices!;
    for (let i = 0; i < 500; i++) {
      await notices.claim(
        { owner: "kirmanak", repo: "demo", prNumber: 2000 + i, headSha: `old-${i}` },
        {
          token: `filler-${i}`,
          nowMs: T0 + i,
          expiresAtMs: T0 + i + 60_000,
          initial: { rowId: 900_000 + i, description: "old filler", endReason: null, updatedAtMs: T0 + i },
        }
      );
    }
    await parkedRowFor(store, forge, {
      prNumber: 42,
      headSha: "target-head",
      delivery: "delivery-target",
      nowMs: T0 + 600_000,
    });
    expect(await notices.list()).toHaveLength(501);
    await finishReviewLimitWaitForClosedPull({
      store,
      api: forge.api,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 42,
      logger: () => undefined,
      nowMs: T0 + 660_000,
    });
    expect(forge.statuses.filter((status) => status.sha === "target-head").at(-1)).toMatchObject({
      state: "warning",
      description: "Jumi review skipped: PR closed",
    });
    expect(await notices.listForPull("kirmanak", "demo", 42)).toEqual([]);
    expect(await notices.listForPull("kirmanak", "demo", 2000)).toHaveLength(1);
  });
});
