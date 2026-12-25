import { describe, expect, setSystemTime, test } from "bun:test";
import { encodeCiPendingWait } from "../src/ci.ts";
import {
  encodeConflictProbeWait,
  parseCiPendingWaitTiming,
  recoverCiWaitPendingReviewsOnTick,
} from "../src/ci_wait_recovery.ts";
import { isConflictWaitMarker } from "../src/review_conflict.ts";
import { MemoryReviewJobStore, REVIEW_KIND } from "../src/review_jobs.ts";
import { createFetchHandler, processEngineTick, reclaimExpiredJobs } from "../src/server.ts";
import type { ReviewJob } from "../src/types.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { makeBranch, makeConfig, makeJob, makePayload, makePR, makeRepo, makeUser } from "./fixtures.ts";
import { reviewerRequest } from "./harness/webhook.ts";

const MINUTE = 60_000;
const FIVE_MIN = 5 * MINUTE;
const TEN_MIN = 10 * MINUTE;
const TWENTY_MIN = 20 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const HEAD = "0123456789abcdef0123456789abcdef01234567";

type StatusEntry = Record<string, unknown>;

interface ForgeState {
  mergeable: boolean | null | undefined;
  statuses: StatusEntry[];
  checkRuns: StatusEntry[];
  actionJobs: StatusEntry[];
}

function statusesFor(plan: "success" | "failure" | "pending" | "missing", buildah: "skipped" = "skipped") {
  const out: StatusEntry[] = [];
  if (plan !== "missing") out.push({ id: 1, context: "Plan", status: plan });
  out.push({ id: 2, context: "Buildah", status: buildah });
  return out;
}

function makeGiteaForge(initial: Partial<ForgeState> = {}) {
  const state: ForgeState = {
    mergeable: initial.mergeable ?? false,
    statuses: initial.statuses ?? [],
    checkRuns: initial.checkRuns ?? [],
    actionJobs: initial.actionJobs ?? [],
  };
  const livePr = () => ({
    number: 7,
    title: "Add feature",
    body: "PR body",
    state: "open",
    html_url: "https://gitea.kirmanak.stream/kirmanak/demo/pulls/7",
    user: { login: "alice" },
    head: {
      ref: "feature",
      sha: HEAD,
      repo: { full_name: "kirmanak/demo", clone_url: "https://gitea.kirmanak.stream/kirmanak/demo.git" },
    },
    base: { ref: "main", sha: "basesha" },
    merged: false,
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
    ...(state.mergeable === undefined ? {} : { mergeable: state.mergeable }),
  });
  const api = makeReviewApi({
    getPR: async () => livePr() as never,
    getRepo: async () => makeRepo() as never,
    getRepoFile: async () => ({ found: false }),
    getBranch: async () => ({
      protected: true,
      enableStatusCheck: true,
      requiredContexts: ["Plan", "Buildah"],
    }),
    listOpenPulls: async () => [livePr() as never],
    listCommitStatuses: async () => state.statuses as never,
    listCheckRuns: async () => state.checkRuns as never,
    listActionJobs: async () => state.actionJobs as never,
    getCollaboratorPermission: async () => ({ permission: "write" as const, role_name: "write" }),
  } as never) as ReturnType<typeof makeReviewApi>;
  return { api, state };
}

const READ_METHODS = new Set([
  "getPR",
  "getRepo",
  "getRepoFile",
  "getBranch",
  "listCommitStatuses",
  "listCheckRuns",
  "listActionJobs",
  "getActionJobLogs",
]);

function readMethods(api: ReturnType<typeof makeReviewApi>): string[] {
  return api.calls.map((call) => call.method).filter((method) => READ_METHODS.has(method));
}

function resetCalls(api: ReturnType<typeof makeReviewApi>): void {
  api.calls.length = 0;
}

async function deliverSynchronizedEvent(
  store: MemoryReviewJobStore,
  api: ReturnType<typeof makeReviewApi>,
  now: number
): Promise<void> {
  setSystemTime(new Date(now));
  try {
    const handler = createFetchHandler(makeConfig({ role: "router", forge: "gitea", home: "/tmp" }), {
      queue: store as never,
      ciApi: api as never,
      worker: {
        queue: { enqueue: (job: never) => store.enqueueIssue(job as never) },
        review: store as never,
        api: api as never,
        logger: () => {},
      },
      logger: () => {},
    });
    const payload = makePayload({
      action: "synchronized",
      repository: makeRepo(),
      pull_request: makePR({
        number: 7,
        title: "Add feature",
        body: "PR body",
        state: "open",
        user: makeUser({ login: "alice" }),
        head: makeBranch({ ref: "feature", sha: HEAD, repo: makeRepo() }),
        base: makeBranch({ label: "kirmanak:main", ref: "main", sha: "basesha" }),
        merged: false,
        updated_at: "2026-12-25T00:00:00Z",
      }),
      sender: makeUser({ login: "alice" }),
    });
    const response = await handler(await reviewerRequest(payload));
    expect(response.status).toBe(202);
  } finally {
    setSystemTime();
  }
}

async function parkConflictViaRouter(
  store: MemoryReviewJobStore,
  api: ReturnType<typeof makeReviewApi>,
  state: ForgeState,
  now: number
) {
  state.mergeable = false;
  await deliverSynchronizedEvent(store, api, now);
  expect(store.rows).toHaveLength(1);
  const row = store.rows[0]!;
  expect(row.state).toBe("queued");
  expect(row.headSha).toBe(HEAD);
  expect(isConflictWaitMarker(row.error)).toBe(true);
  expect(row.leasedUntil).toBe(now + DAY);
  resetCalls(api);
  return row;
}

async function parkPendingViaRouter(
  store: MemoryReviewJobStore,
  api: ReturnType<typeof makeReviewApi>,
  state: ForgeState,
  now: number
) {
  state.mergeable = true;
  state.statuses = statusesFor("pending");
  await deliverSynchronizedEvent(store, api, now);
  expect(store.rows).toHaveLength(1);
  const row = store.rows[0]!;
  expect(row.state).toBe("queued");
  expect(row.headSha).toBe(HEAD);
  expect(row.error).toBe(encodeCiPendingWait(now));
  expect(row.leasedUntil).toBe(now + DAY);
  resetCalls(api);
  return row;
}

async function driveRecovery(
  store: MemoryReviewJobStore,
  api: ReturnType<typeof makeReviewApi>,
  now: number,
  logger: (message: string) => void = () => undefined,
  config = makeConfig({ role: "router", forge: "gitea", home: "/tmp" })
) {
  await reclaimExpiredJobs(store, api as never, config, logger, { nowMs: now });
}

describe("Gitea conflict-wait recovery with skipped commit statuses", () => {
  test("false at park recovers on true at +5 with skipped Buildah and settled Plan success or failure", async () => {
    for (const plan of ["success", "failure"] as const) {
      const base = 1_700_000_000_000 + (plan === "failure" ? DAY : 0);
      const store = new MemoryReviewJobStore();
      const { api, state } = makeGiteaForge();
      const seeded = await parkConflictViaRouter(store, api, state, base);
      const originalDeadline = seeded.leasedUntil!;
      const originalId = seeded.id;

      const logs: string[] = [];
      await driveRecovery(store, api, base + FIVE_MIN - 1, (message) => logs.push(message));
      expect(readMethods(api)).toEqual([]);
      expect(await store.peekRunnable([REVIEW_KIND], 10, new Date(base + FIVE_MIN - 1))).toEqual([]);

      state.mergeable = true;
      state.statuses = statusesFor(plan, "skipped");
      resetCalls(api);
      await driveRecovery(store, api, base + FIVE_MIN, (message) => logs.push(message));
      const row = store.rows[0]!;
      expect(row.id).toBe(originalId);
      expect(row.headSha).toBe(HEAD);
      expect(row.state).toBe("queued");
      expect(row.error).toBeNull();
      expect(row.leasedUntil).toBeNull();
      expect(row.leasedUntil).not.toBe(originalDeadline);
      expect(store.rows).toHaveLength(1);
      expect((await store.peekRunnable([REVIEW_KIND], 10, new Date(base + FIVE_MIN))).map((r) => r.id)).toEqual([
        originalId,
      ]);
      expect(api.calls.some((call) => call.method === "listCommitStatuses")).toBe(true);
      const planLog = logs.find((message) => message.includes("ci-wait probe"));
      expect(planLog).toBeDefined();
      expect(logs.join("\n")).not.toContain("missing decisive state");
      expect(logs.join("\n")).not.toContain("validation error");
    }
  });

  test("false stays a visible conflict wait with original deadline, then true pending/missing CI keeps timing", async () => {
    for (const plan of ["pending", "missing"] as const) {
      const base = 1_700_000_000_000 + (plan === "missing" ? DAY : 0);
      const store = new MemoryReviewJobStore();
      const { api, state } = makeGiteaForge();
      const seeded = await parkConflictViaRouter(store, api, state, base);
      const originalDeadline = seeded.leasedUntil!;
      const originalId = seeded.id;

      // Even green CI must not promote or inspect CI while mergeable is false.
      state.mergeable = false;
      state.statuses = statusesFor("success", "skipped");
      await driveRecovery(store, api, base + FIVE_MIN - 1);
      expect(readMethods(api)).toEqual([]);
      resetCalls(api);
      const logs: string[] = [];
      await driveRecovery(store, api, base + FIVE_MIN, (message) => logs.push(message));
      let row = store.rows[0]!;
      expect(row.id).toBe(originalId);
      expect(isConflictWaitMarker(row.error)).toBe(true);
      expect(parseCiPendingWaitTiming(row.error)).toEqual({
        firstSeenMs: base,
        probesDone: 1,
        nextProbeAtMs: base + FIVE_MIN + TEN_MIN,
      });
      expect(row.leasedUntil).toBe(originalDeadline);
      expect(await store.peekRunnable([REVIEW_KIND], 10, new Date(base + FIVE_MIN))).toEqual([]);
      expect(readMethods(api)).not.toContain("listCommitStatuses");
      expect(readMethods(api)).not.toContain("listCheckRuns");
      expect(readMethods(api)).not.toContain("listActionJobs");

      // Router restart: the next probe is due at +15 from the persisted marker.
      const restartedConfig = makeConfig({ role: "router", forge: "gitea", home: "/tmp" });
      resetCalls(api);
      await driveRecovery(store, api, base + FIVE_MIN + TEN_MIN - 1, () => undefined, restartedConfig);
      expect(readMethods(api)).toEqual([]);

      state.mergeable = true;
      state.statuses = statusesFor(plan, "skipped");
      resetCalls(api);
      logs.length = 0;
      await driveRecovery(store, api, base + FIVE_MIN + TEN_MIN, (message) => logs.push(message), restartedConfig);
      row = store.rows[0]!;
      expect(row.error?.startsWith("ci-wait-pending:")).toBe(true);
      expect(parseCiPendingWaitTiming(row.error)).toEqual({
        firstSeenMs: base,
        probesDone: 2,
        nextProbeAtMs: base + FIVE_MIN + TEN_MIN + TWENTY_MIN,
      });
      expect(row.leasedUntil).toBe(originalDeadline);
      expect(await store.peekRunnable([REVIEW_KIND], 10, new Date(base + FIVE_MIN + TEN_MIN))).toEqual([]);
      expect(logs.some((message) => message.includes("CI pending"))).toBe(true);
      expect(logs.join("\n")).not.toContain("missing decisive state");
      expect(logs.join("\n")).not.toContain("validation error");

      state.statuses = statusesFor("success", "skipped");
      resetCalls(api);
      await driveRecovery(store, api, base + FIVE_MIN + TEN_MIN + TWENTY_MIN, () => undefined, restartedConfig);
      row = store.rows[0]!;
      expect(row.id).toBe(originalId);
      expect(row.error).toBeNull();
      expect(row.leasedUntil).toBeNull();
      expect(
        (await store.peekRunnable([REVIEW_KIND], 10, new Date(base + FIVE_MIN + TEN_MIN + TWENTY_MIN))).map((r) => r.id)
      ).toEqual([originalId]);
    }
  });

  test("false through the fallback expiry leaves the due row to the Job gate without a model", async () => {
    const base = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    const { api, state } = makeGiteaForge();
    const seeded = await parkConflictViaRouter(store, api, state, base);
    const originalDeadline = seeded.leasedUntil!;
    state.mergeable = false;
    state.statuses = statusesFor("success", "skipped");
    await driveRecovery(store, api, base + FIVE_MIN);

    resetCalls(api);
    await driveRecovery(store, api, originalDeadline);
    expect(readMethods(api)).toEqual([]);
    const due = await store.peekRunnable([REVIEW_KIND], 10, new Date(originalDeadline));
    expect(due.map((r) => r.id)).toEqual([seeded.id]);

    const logs: string[] = [];
    const outcome = await processEngineTick(
      store,
      makeConfig({ role: "engine", harnessMode: "legacy", forge: "gitea", home: "/tmp" }),
      api as never,
      "engine-1",
      { now: () => originalDeadline },
      (message) => logs.push(message)
    );
    expect(outcome).toBe("processed");
    const row = store.rows[0]!;
    expect(row.id).toBe(seeded.id);
    expect(row.state).toBe("queued");
    expect(isConflictWaitMarker(row.error)).toBe(true);
    expect(row.leasedUntil).toBe(originalDeadline + DAY);
    expect(await store.peekRunnable([REVIEW_KIND], 10, new Date(originalDeadline))).toEqual([]);
    expect(api.calls.some((call) => call.method === "getPRFiles")).toBe(false);
    expect(api.calls.some((call) => call.method === "createCommitStatus")).toBe(false);
    expect(logs.join("\n")).toContain("conflict wait");
  });

  test("pending-CI wait recovers on true with skipped Buildah at +5", async () => {
    const base = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    const { api, state } = makeGiteaForge();
    const seeded = await parkPendingViaRouter(store, api, state, base);
    const originalDeadline = seeded.leasedUntil!;

    state.mergeable = true;
    state.statuses = statusesFor("success", "skipped");
    const logs: string[] = [];
    await driveRecovery(store, api, base + FIVE_MIN, (message) => logs.push(message));
    const row = store.rows[0]!;
    expect(row.id).toBe(seeded.id);
    expect(row.error).toBeNull();
    expect(row.leasedUntil).toBeNull();
    expect(row.leasedUntil).not.toBe(originalDeadline);
    expect(store.rows).toHaveLength(1);
    expect((await store.peekRunnable([REVIEW_KIND], 10, new Date(base + FIVE_MIN))).map((r) => r.id)).toEqual([
      seeded.id,
    ]);
    expect(logs.join("\n")).not.toContain("missing decisive state");
  });

  test("pending-CI wait reads false at +5 into conflict wait and recovers on true at +15", async () => {
    const base = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    const { api, state } = makeGiteaForge();
    const seeded = await parkPendingViaRouter(store, api, state, base);
    const originalDeadline = seeded.leasedUntil!;

    state.mergeable = false;
    state.statuses = statusesFor("success", "skipped");
    resetCalls(api);
    await driveRecovery(store, api, base + FIVE_MIN);
    let row = store.rows[0]!;
    expect(row.id).toBe(seeded.id);
    expect(isConflictWaitMarker(row.error)).toBe(true);
    expect(parseCiPendingWaitTiming(row.error)).toEqual({
      firstSeenMs: base,
      probesDone: 1,
      nextProbeAtMs: base + FIVE_MIN + TEN_MIN,
    });
    expect(row.leasedUntil).toBe(originalDeadline);
    expect(await store.peekRunnable([REVIEW_KIND], 10, new Date(base + FIVE_MIN))).toEqual([]);
    expect(readMethods(api)).not.toContain("listCommitStatuses");

    state.mergeable = true;
    state.statuses = statusesFor("success", "skipped");
    resetCalls(api);
    await driveRecovery(store, api, base + FIVE_MIN + TEN_MIN);
    row = store.rows[0]!;
    expect(row.id).toBe(seeded.id);
    expect(row.error).toBeNull();
    expect(row.leasedUntil).toBeNull();
    expect((await store.peekRunnable([REVIEW_KIND], 10, new Date(base + FIVE_MIN + TEN_MIN))).map((r) => r.id)).toEqual(
      [seeded.id]
    );
  });

  test("conflict wait missing or null mergeability retries on schedule and unreadable non-boolean reschedules", async () => {
    const base = 1_700_000_000_000;
    for (const value of [undefined, null] as const) {
      const store = new MemoryReviewJobStore();
      const { api, state } = makeGiteaForge();
      const seeded = await parkConflictViaRouter(store, api, state, base);
      state.mergeable = value;
      state.statuses = statusesFor("success", "skipped");
      resetCalls(api);
      await driveRecovery(store, api, base + FIVE_MIN);
      let row = store.rows[0]!;
      expect(isConflictWaitMarker(row.error)).toBe(true);
      expect(parseCiPendingWaitTiming(row.error)).toEqual({
        firstSeenMs: base,
        probesDone: 1,
        nextProbeAtMs: base + FIVE_MIN + TEN_MIN,
      });
      expect(row.leasedUntil).toBe(seeded.leasedUntil!);
      expect(readMethods(api)).not.toContain("listCommitStatuses");

      state.mergeable = true;
      state.statuses = statusesFor("success", "skipped");
      resetCalls(api);
      await driveRecovery(store, api, base + FIVE_MIN + TEN_MIN);
      row = store.rows[0]!;
      expect(row.error).toBeNull();
      expect(row.leasedUntil).toBeNull();
    }

    for (const value of ["true", 1, {}] as const) {
      const store = new MemoryReviewJobStore();
      const { api, state } = makeGiteaForge();
      await parkConflictViaRouter(store, api, state, base);
      state.mergeable = value as never;
      state.statuses = statusesFor("success", "skipped");
      resetCalls(api);
      await driveRecovery(store, api, base + FIVE_MIN);
      const row = store.rows[0]!;
      expect(isConflictWaitMarker(row.error)).toBe(true);
      expect(parseCiPendingWaitTiming(row.error)?.probesDone).toBe(1);
      expect(row.leasedUntil).toBe(base + DAY);
      expect(readMethods(api)).not.toContain("listCommitStatuses");
    }
  });

  test("conflict wait decisive read failures reschedule the conflict wait, not a pending wait", async () => {
    const base = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    const { api, state } = makeGiteaForge();
    const seeded = await parkConflictViaRouter(store, api, state, base);
    state.mergeable = true;
    api.listCommitStatuses = async () => {
      throw new Error("Gitea API GET statuses → 503: down");
    };
    resetCalls(api);
    await driveRecovery(store, api, base + FIVE_MIN);
    const row = store.rows[0]!;
    expect(row.state).toBe("queued");
    expect(isConflictWaitMarker(row.error)).toBe(true);
    expect(parseCiPendingWaitTiming(row.error)).toEqual({
      firstSeenMs: base,
      probesDone: 1,
      nextProbeAtMs: base + FIVE_MIN + TEN_MIN,
    });
    expect(row.leasedUntil).toBe(seeded.leasedUntil!);
    expect(await store.peekRunnable([REVIEW_KIND], 10, new Date(base + FIVE_MIN))).toEqual([]);
  });
});

describe("Gitea commit status skipped validation", () => {
  test("skipped is terminal for its own context but does not satisfy a missing required context", async () => {
    const base = 1_700_000_000_000;
    // Missing Plan: Buildah skipped cannot satisfy Plan, so the row stays pending.
    {
      const store = new MemoryReviewJobStore();
      const job = makeJob({ headSha: HEAD, prNumber: 7, delivery: "d-missing" });
      await store.enqueue(job, { waitUntilMs: base + DAY, waitMarker: encodeCiPendingWait(base), nowMs: base });
      const { api, state } = makeGiteaForge({
        mergeable: true,
        statuses: [{ id: 2, context: "Buildah", status: "skipped" }],
      });
      const logs: string[] = [];
      await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: base + FIVE_MIN,
        forgeKind: "gitea",
        logger: (message) => logs.push(message),
        probeState: { pendingWrites: new Map() },
      });
      const row = store.rows[0]!;
      expect(row.error?.startsWith("ci-wait-pending:")).toBe(true);
      expect(row.leasedUntil).toBe(base + DAY);
      expect(logs.join("\n")).toContain("CI pending");
      expect(logs.join("\n")).not.toContain("missing decisive state");
      expect(state.statuses).toHaveLength(1);
    }

    // Latest status wins per context: skipped after pending is terminal.
    {
      const store = new MemoryReviewJobStore();
      const job = makeJob({ headSha: HEAD, prNumber: 7, delivery: "d-latest" });
      await store.enqueue(job, { waitUntilMs: base + DAY, waitMarker: encodeCiPendingWait(base), nowMs: base });
      const { api } = makeGiteaForge({
        mergeable: true,
        statuses: [
          { id: 1, context: "Plan", status: "success" },
          { id: 2, context: "Buildah", status: "pending" },
          { id: 3, context: "Buildah", status: "skipped" },
        ],
      });
      await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: base + FIVE_MIN,
        forgeKind: "gitea",
        probeState: { pendingWrites: new Map() },
      });
      expect(store.rows[0]?.error).toBeNull();
      expect(store.rows[0]?.leasedUntil).toBeNull();
    }

    // Jumi's own skipped status is excluded.
    {
      const store = new MemoryReviewJobStore();
      const job = makeJob({ headSha: HEAD, prNumber: 7, delivery: "d-jumi" });
      await store.enqueue(job, { waitUntilMs: base + DAY, waitMarker: encodeCiPendingWait(base), nowMs: base });
      const { api } = makeGiteaForge({
        mergeable: true,
        statuses: [
          { id: 1, context: "Plan", status: "success" },
          { id: 2, context: "Buildah", status: "skipped" },
          { id: 3, context: "jumi/opencode-review", status: "skipped" },
        ],
      });
      await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: base + FIVE_MIN,
        forgeKind: "gitea",
        probeState: { pendingWrites: new Map() },
      });
      expect(store.rows[0]?.error).toBeNull();
    }

    // Live Action job state still outranks the forge row.
    {
      const store = new MemoryReviewJobStore();
      const job = makeJob({ headSha: HEAD, prNumber: 7, delivery: "d-live" });
      await store.enqueue(job, { waitUntilMs: base + DAY, waitMarker: encodeCiPendingWait(base), nowMs: base });
      const { api } = makeGiteaForge({
        mergeable: true,
        statuses: [
          { id: 1, context: "Plan", status: "success" },
          { id: 2, context: "Buildah", status: "skipped" },
        ],
        actionJobs: [{ id: 9, name: "Buildah", head_sha: HEAD, status: "in_progress" }],
      });
      await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: base + FIVE_MIN,
        forgeKind: "gitea",
        probeState: { pendingWrites: new Map() },
      });
      const row = store.rows[0]!;
      expect(row.error?.startsWith("ci-wait-pending:")).toBe(true);
      expect(row.leasedUntil).toBe(base + DAY);
    }
  });

  test("unknown commit status states and skipped check runs remain invalid decisive evidence", async () => {
    const base = 1_700_000_000_000;
    const cases = [
      {
        statuses: [
          { id: 1, context: "Plan", status: "success" },
          { id: 2, context: "Buildah", status: "unknown" },
        ],
        checkRuns: [],
      },
      {
        statuses: [{ id: 1, context: "Plan", status: "success" }],
        checkRuns: [{ id: 2, context: "Buildah", state: "skipped" }],
      },
    ];
    for (const [index, item] of cases.entries()) {
      const now = base + index * DAY;
      const store = new MemoryReviewJobStore();
      const job = makeJob({ headSha: HEAD, prNumber: 7, delivery: `d-invalid-${index}` });
      await store.enqueue(job, { waitUntilMs: now + DAY, waitMarker: encodeCiPendingWait(now), nowMs: now });
      const { api } = makeGiteaForge({
        mergeable: true,
        statuses: item.statuses,
        checkRuns: item.checkRuns,
      });
      const logs: string[] = [];
      await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: now + FIVE_MIN,
        forgeKind: "gitea",
        logger: (message) => logs.push(message),
        probeState: { pendingWrites: new Map() },
      });
      const row = store.rows[0]!;
      expect(row.error?.startsWith("ci-wait-pending:")).toBe(true);
      expect(parseCiPendingWaitTiming(row.error)?.probesDone).toBe(1);
      expect(row.leasedUntil).toBe(now + DAY);
      expect(logs.join("\n")).toContain("CI evidence failed");
    }
  });

  test("empty lists with missing required contexts stay pending instead of entering absent wait", async () => {
    const base = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    const job = makeJob({ headSha: HEAD, prNumber: 7, delivery: "d-empty-required" });
    await store.enqueue(job, { waitUntilMs: base + DAY, waitMarker: encodeCiPendingWait(base), nowMs: base });
    const { api } = makeGiteaForge({ mergeable: true, statuses: [], checkRuns: [], actionJobs: [] });
    await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: base + FIVE_MIN,
      forgeKind: "gitea",
      probeState: { pendingWrites: new Map() },
    });
    const row = store.rows[0]!;
    expect(row.error?.startsWith("ci-wait-pending:")).toBe(true);
    expect(row.leasedUntil).toBe(base + DAY);
  });

  test("GitHub and unset forges never select queued conflict-wait rows", async () => {
    for (const forgeKind of [undefined, "github"] as const) {
      const base = 1_700_000_000_000 + (forgeKind === "github" ? DAY : 0);
      const store = new MemoryReviewJobStore();
      const job = makeJob({ headSha: HEAD, prNumber: 7, delivery: `d-${forgeKind ?? "unset"}` });
      await store.enqueue(job, {
        waitUntilMs: base + DAY,
        waitMarker: `conflict-wait:${base}`,
        nowMs: base,
      });
      const { api, state } = makeGiteaForge({ mergeable: true, statuses: statusesFor("success", "skipped") });
      resetCalls(api);
      await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: base + FIVE_MIN,
        ...(forgeKind ? { forgeKind } : {}),
        probeState: { pendingWrites: new Map() },
      });
      expect(readMethods(api)).toEqual([]);
      const row = store.rows[0]!;
      expect(row.error).toBe(`conflict-wait:${base}`);
      expect(row.leasedUntil).toBe(base + DAY);
      expect(state.mergeable).toBe(true);
    }
  });

  test("conflict marker timing survives probe reason changes and legacy marker reads", async () => {
    const base = 1_700_000_000_000;
    const store = new MemoryReviewJobStore();
    const { api, state } = makeGiteaForge();
    state.mergeable = false;
    const job: ReviewJob = makeJob({ headSha: HEAD, prNumber: 7, delivery: "d-legacy-conflict" });
    await store.enqueue(job, {
      waitUntilMs: base + DAY,
      waitMarker: `conflict-wait:${base - TEN_MIN}`,
      nowMs: base - TEN_MIN,
    });
    resetCalls(api);
    await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: base,
      forgeKind: "gitea",
      probeState: { pendingWrites: new Map() },
    });
    const row = store.rows[0]!;
    const expected = encodeConflictProbeWait(base - TEN_MIN, 1, base + TEN_MIN);
    expect(row.error).toBe(expected);
    expect(row.leasedUntil).toBe(base + DAY);
  });
});
