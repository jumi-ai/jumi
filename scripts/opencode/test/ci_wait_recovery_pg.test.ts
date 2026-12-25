import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCiAbsentWait, encodeCiPendingWait } from "../src/ci.ts";
import {
  encodeCiPendingProbeWait,
  encodeConflictProbeWait,
  parseCiPendingWaitTiming,
  recoverCiWaitPendingReviewsOnTick,
} from "../src/ci_wait_recovery.ts";
import type { ControlConfig } from "../src/control_config.ts";
import { resetDispatchMetricsForTests, runDispatchTick } from "../src/dispatch.ts";
import type { Pull } from "../src/ports.ts";
import { encodeConflictWait } from "../src/review_conflict.ts";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import type { ReviewJob } from "../src/types.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { makeJob } from "./fixtures.ts";
import { createFakeK8s } from "./harness/k8s.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const MINUTE = 60_000;
const FIVE_MIN = 5 * MINUTE;
const TEN_MIN = 10 * MINUTE;
const TWENTY_MIN = 20 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const HEAD = "0123456789abcdef0123456789abcdef01234567";

type SqlAction = "pass" | "throw";

/** Real Postgres client wrapper that fails the selected recovery write before it executes. */
function hookedSql(base: SqlClient, hook: (query: string) => SqlAction): SqlClient {
  const wrap = (real: SqlClient): SqlClient => ({
    async unsafe(query: string, params?: unknown[]) {
      if (hook(query) === "throw") throw new Error("ledger write failed");
      return real.unsafe(query, params);
    },
    async begin<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
      return real.begin((inner) => fn(wrap(inner)));
    },
  });
  return wrap(base);
}

function openPr(overrides: Record<string, unknown> = {}): Pull {
  return {
    number: 7,
    title: "Add feature",
    body: "body",
    state: "open",
    merged: false,
    merged_at: null,
    draft: false,
    mergeable: true,
    user: { login: "author" },
    head: {
      sha: HEAD,
      ref: "feature",
      repo: { full_name: "kirmanak/demo" },
    },
    base: { ref: "main", sha: "base" },
    html_url: "https://github.com/kirmanak/demo/pull/7",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  } as unknown as Pull;
}

function ciApi(overrides: Record<string, unknown> = {}) {
  return makeReviewApi({
    getPR: async () => openPr(),
    getRepo: async () => ({
      name: "demo",
      full_name: "kirmanak/demo",
      html_url: "https://github.com/kirmanak/demo",
      clone_url: "https://github.com/kirmanak/demo.git",
      default_branch: "main",
      owner: { login: "kirmanak" },
    }),
    getRepoFile: async () => ({ found: false }),
    getBranch: async () => ({ protected: false }),
    listCommitStatuses: async () => [{ id: 1, context: "build", state: "success" }],
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
    ...overrides,
  } as never) as ReturnType<typeof makeReviewApi>;
}

function readCalls(api: ReturnType<typeof makeReviewApi>): number {
  return api.calls.filter((call) =>
    [
      "getPR",
      "getRepo",
      "getRepoFile",
      "getBranch",
      "listCommitStatuses",
      "listCheckRuns",
      "listActionJobs",
      "getActionJobLogs",
    ].includes(call.method)
  ).length;
}

function probeState() {
  return { pendingWrites: new Map() };
}

function asRows<T>(result: unknown): T[] {
  return Array.isArray(result) ? (result as T[]) : [];
}

function epochOf(value: unknown): number | null {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

describePg("ci-wait pending recovery against real postgres and dispatcher", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    await store.migrate();
  });

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    resetDispatchMetricsForTests();
    await sql.unsafe(
      `TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, jumi_run_usage, router_sits RESTART IDENTITY`
    );
    await sql.unsafe(`TRUNCATE role_gates`);
    await store.migrate();
  });

  async function rawReviewRow(id: number): Promise<{
    id: number;
    state: string;
    error: string | null;
    leasedUntil: number | null;
  }> {
    const rows = asRows<Record<string, unknown>>(
      await sql.unsafe(`SELECT id, state, error, leased_until FROM review_jobs WHERE id = $1`, [id])
    );
    const row = rows[0];
    if (!row) throw new Error(`review_jobs row ${id} missing`);
    return {
      id: Number(row.id),
      state: String(row.state),
      error: row.error == null ? null : String(row.error),
      leasedUntil: epochOf(row.leased_until),
    };
  }

  async function reviewJobCount(): Promise<number> {
    const rows = asRows<{ n: unknown }>(await sql.unsafe(`SELECT COUNT(*)::int AS n FROM review_jobs`));
    return Number(rows[0]?.n ?? 0);
  }

  async function seedPending(now: number, overrides: Partial<ReviewJob> = {}) {
    const job = makeJob({
      headSha: HEAD,
      prNumber: 7,
      delivery: `d-${now}`,
      prUpdatedAt: new Date(now).toISOString(),
      ...overrides,
    });
    const result = await store.enqueue(job, {
      waitUntilMs: now + DAY,
      waitMarker: encodeCiPendingWait(now),
      nowMs: now,
    });
    expect(result.queued).toBe(true);
    const pending = await store.listQueuedCiWaitPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: HEAD,
      error: encodeCiPendingWait(now),
      leasedUntil: now + DAY,
    });
    const row = await store.get(pending[0]!.id);
    expect(row?.state).toBe("queued");
    return row!;
  }

  async function seedConflict(now: number, overrides: Partial<ReviewJob> = {}) {
    const job = makeJob({
      headSha: HEAD,
      prNumber: 7,
      delivery: `dc-${now}`,
      prUpdatedAt: new Date(now).toISOString(),
      ...overrides,
    });
    const result = await store.enqueue(job, {
      waitUntilMs: now + DAY,
      waitMarker: encodeConflictWait(now),
      nowMs: now,
    });
    expect(result.queued).toBe(true);
    const row = (await store.listRowsForNumber("kirmanak", "demo", 7, 10))[0]!;
    expect(row.state).toBe("queued");
    expect(row.error).toBe(encodeConflictWait(now));
    expect(row.leasedUntil).toBe(now + DAY);
    return row;
  }

  function engineConfig(templateFile: string): ControlConfig {
    return {
      host: "127.0.0.1",
      port: 3000,
      home: "/data",
      role: "control",
      secretName: "codex-token",
      secretNamespace: "default",
      k8sApiUrl: "https://k8s.test",
      k8sTokenFile: "/nonexistent",
      k8sCaFile: "/nonexistent-ca.crt",
      pollMs: 60_000,
      databaseUrl: pgDatabaseUrl,
      jobNamespace: "test-ns",
      jobStartupTimeoutMs: 10 * 60 * 1000,
      dispatchPollMs: 10_000,
      dispatchEngine: { enabled: true, maxJobs: 2, templateFile },
      dispatchWorker: { enabled: false },
    };
  }

  test("pending webhook replay preserves persisted probe timing and original fallback", async () => {
    const now = Date.now();
    const seeded = await seedPending(now);
    const originalFallback = seeded.leasedUntil!;
    const api = ciApi({ listCommitStatuses: async () => [{ id: 1, context: "build", state: "pending" }] });
    const first = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(first.probed).toBe(1);
    expect(first.deferred).toBe(1);
    const marker = encodeCiPendingProbeWait(now, 1, now + FIVE_MIN + TEN_MIN);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: marker,
      leasedUntil: originalFallback,
    });

    const replay = await store.enqueue(
      makeJob({
        headSha: HEAD,
        prNumber: 7,
        delivery: "pending-replay",
        prUpdatedAt: new Date(now + FIVE_MIN + 30_000).toISOString(),
      }),
      {
        waitUntilMs: now + 2 * DAY,
        waitMarker: encodeCiPendingWait(now + FIVE_MIN),
        nowMs: now + FIVE_MIN + 30_000,
      }
    );
    expect(replay.queued).toBe(false);
    expect(await reviewJobCount()).toBe(1);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: marker,
      leasedUntil: originalFallback,
    });
    const listed = await store.listQueuedCiWaitPending();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: seeded.id, error: marker, leasedUntil: originalFallback });
  }, 30000);

  test("pending wait parks a dispatchable queued row with null error on postgres", async () => {
    const now = Date.now();
    const job = makeJob({
      headSha: HEAD,
      prNumber: 7,
      delivery: "dispatchable",
      prUpdatedAt: new Date(now).toISOString(),
    });
    expect(await store.enqueue(job)).toEqual({ key: `kirmanak/demo#7:${HEAD}`, queued: true });
    const row = (await store.listRowsForNumber("kirmanak", "demo", 7, 10))[0]!;
    expect(row.state).toBe("queued");
    expect(row.error).toBeNull();
    expect(row.leasedUntil).toBeNull();

    const waitMarker = encodeCiPendingWait(now);
    const waitUntilMs = now + DAY;
    const refresh = await store.enqueue(
      makeJob({
        headSha: HEAD,
        prNumber: 7,
        delivery: "dispatchable-pending",
        prUpdatedAt: new Date(now + 30_000).toISOString(),
      }),
      { waitUntilMs, waitMarker, nowMs: now }
    );
    expect(refresh.queued).toBe(false);
    expect(await rawReviewRow(row.id)).toEqual({
      id: row.id,
      state: "queued",
      error: waitMarker,
      leasedUntil: waitUntilMs,
    });
    expect(await reviewJobCount()).toBe(1);
  }, 30000);

  test("compare-and-swap SQL updates reschedule, absent, conflict and settle on review_jobs", async () => {
    const now = Date.now();
    const seeded = await seedPending(now);
    const rescheduled = encodeCiPendingProbeWait(now, 1, now + FIVE_MIN + TEN_MIN);
    expect(
      await store.applyQueuedCiWaitChange(seeded.id, seeded.error!, {
        action: "reschedule",
        marker: rescheduled,
        nowMs: now + FIVE_MIN,
      })
    ).toBe(true);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: rescheduled,
      leasedUntil: seeded.leasedUntil!,
    });

    const absent = encodeCiAbsentWait(now + FIVE_MIN);
    expect(
      await store.applyQueuedCiWaitChange(seeded.id, rescheduled, {
        action: "absent",
        marker: absent,
        untilMs: now + FIVE_MIN + TEN_MIN,
        nowMs: now + FIVE_MIN,
      })
    ).toBe(true);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: absent,
      leasedUntil: now + FIVE_MIN + TEN_MIN,
    });

    expect(await store.applyQueuedCiWaitChange(seeded.id, rescheduled, { action: "promote", nowMs: now })).toBe(false);
    expect((await rawReviewRow(seeded.id)).error).toBe(absent);

    const conflict = encodeConflictWait(now + FIVE_MIN);
    expect(
      await store.applyQueuedCiWaitChange(seeded.id, absent, {
        action: "conflict",
        marker: conflict,
        untilMs: seeded.leasedUntil!,
        nowMs: now + FIVE_MIN,
      })
    ).toBe(true);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: conflict,
      leasedUntil: seeded.leasedUntil!,
    });

    expect(
      await store.applyQueuedCiWaitChange(seeded.id, conflict, {
        action: "settle",
        state: "skipped",
        reason: "repository mode is off",
        nowMs: now + FIVE_MIN,
      })
    ).toBe(true);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "skipped",
      error: null,
      leasedUntil: null,
    });
    expect((await store.get(seeded.id))?.resultReason).toBe("repository mode is off");
    expect(await reviewJobCount()).toBe(1);
  }, 30000);

  test("failed PR discovery persists probe timing on the queued postgres row", async () => {
    const now = Date.now();
    const seeded = await seedPending(now);
    const api = ciApi({
      getPR: async () => {
        throw new Error("GitHub API GET → 404: not found");
      },
    });
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(result.probed).toBe(1);
    expect(result.promoted).toBe(0);
    expect(result.deferred).toBe(1);
    const marker = encodeCiPendingProbeWait(now, 1, now + FIVE_MIN + TEN_MIN);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: marker,
      leasedUntil: now + DAY,
    });
    const listed = await store.listQueuedCiWaitPending();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: seeded.id,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: HEAD,
      error: marker,
      leasedUntil: now + DAY,
    });
  }, 30000);

  test("restart after downtime promotes the original postgres row on green", async () => {
    const now = Date.now();
    const seeded = await seedPending(now);
    const result = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: ciApi() as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: probeState(),
    });
    expect(result.probed).toBe(1);
    expect(result.promoted).toBe(1);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: null,
      leasedUntil: null,
    });
    expect(await store.listQueuedCiWaitPending()).toEqual([]);
    expect(await reviewJobCount()).toBe(1);
  }, 30000);

  test("dropped CI completion recovers on postgres and dispatches with fake time", async () => {
    const now = Date.now();
    const seeded = await seedPending(now);
    const dir = await mkdtemp(join(tmpdir(), "jumi-ci-wait-pg-"));
    try {
      const templateFile = join(dir, "job.json");
      await writeFile(
        templateFile,
        JSON.stringify({
          apiVersion: "batch/v1",
          kind: "Job",
          metadata: { name: "placeholder" },
          spec: {
            backoffLimit: 0,
            template: {
              metadata: { labels: {} },
              spec: { restartPolicy: "Never", containers: [{ name: "job", image: "img", env: [] }] },
            },
          },
        }),
        "utf8"
      );
      const config = engineConfig(templateFile);
      const fake = createFakeK8s();
      const early = await runDispatchTick(store, config, {
        fetchImpl: fake.fetchImpl,
        k8sToken: "t",
        logger: () => {},
        now: () => now + FIVE_MIN - 1,
      });
      expect(early[0]?.created ?? 0).toBe(0);
      expect(fake.jobs.size).toBe(0);

      // The completion webhook is dropped; the production ledger recovery
      // probes the queued row and clears the CI wait on that same row.
      const recovered = await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: ciApi() as never,
        home: "/tmp",
        nowMs: now + FIVE_MIN,
        probeState: probeState(),
      });
      expect(recovered.promoted).toBe(1);
      expect(await rawReviewRow(seeded.id)).toEqual({
        id: seeded.id,
        state: "queued",
        error: null,
        leasedUntil: null,
      });

      const after = await runDispatchTick(store, config, {
        fetchImpl: fake.fetchImpl,
        k8sToken: "t",
        logger: () => {},
        now: () => now + FIVE_MIN,
      });
      expect(after[0]?.created).toBe(1);
      expect(fake.jobs.size).toBe(1);
      expect([...fake.jobs.keys()][0]).toContain(`-${seeded.id}-`);
      expect(await reviewJobCount()).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);

  test("Gitea conflict-wait selection and conditional change on postgres", async () => {
    const now = Date.now();
    const seeded = await seedConflict(now);
    const originalFallback = seeded.leasedUntil!;

    // One bounded scan sees pending and conflict rows; GitHub narrows it to pending only.
    expect((await store.listQueuedCiWaitPending()).map((row) => row.id)).toEqual([seeded.id]);
    expect(await store.listQueuedCiWaitPending(200, { includeConflictWait: false })).toEqual([]);
    expect((await store.listQueuedCiWaitPending(200, { includeConflictWait: true })).map((row) => row.id)).toEqual([
      seeded.id,
    ]);

    // GitHub recovery leaves the Gitea conflict row untouched.
    const githubApi = ciApi({ getPR: async () => openPr({ mergeable: true }) });
    const github = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: githubApi as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      forgeKind: "github",
      probeState: probeState(),
    });
    expect(github.probed).toBe(0);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: encodeConflictWait(now),
      leasedUntil: originalFallback,
    });

    // Gitea false keeps the conflict wait with persisted timing and the original fallback.
    const falseApi = ciApi({ getPR: async () => openPr({ mergeable: false }) });
    const first = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: falseApi as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      forgeKind: "gitea",
      probeState: probeState(),
    });
    expect(first.probed).toBe(1);
    expect(first.conflicts).toBe(1);
    const conflictMarker = encodeConflictProbeWait(now, 1, now + FIVE_MIN + TEN_MIN);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: conflictMarker,
      leasedUntil: originalFallback,
    });
    expect(falseApi.calls.some((call) => call.method === "getPR")).toBe(true);
    expect(falseApi.calls.some((call) => call.method === "listCommitStatuses")).toBe(false);

    // A stale marker cannot change the row; the exact marker can.
    expect(
      await store.applyQueuedCiWaitChange(seeded.id, encodeConflictWait(now), {
        action: "promote",
        nowMs: now + FIVE_MIN,
      })
    ).toBe(false);
    expect((await rawReviewRow(seeded.id)).error).toBe(conflictMarker);

    // Gitea true with Plan pending and skipped Buildah clears into a pending-CI wait
    // with the same firstSeen, schedule and original fallback.
    const pendingStatuses = [
      { id: 1, context: "Plan", status: "pending" },
      { id: 2, context: "Buildah", status: "skipped" },
    ];
    const trueApi = ciApi({
      getPR: async () => openPr({ mergeable: true }),
      getBranch: async () => ({ enableStatusCheck: true, requiredContexts: ["Plan", "Buildah"] }),
      listCommitStatuses: async () => pendingStatuses as never,
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
    });
    const second = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: trueApi as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN + TEN_MIN,
      forgeKind: "gitea",
      probeState: probeState(),
    });
    expect(second.deferred).toBe(1);
    const pendingMarker = encodeCiPendingProbeWait(now, 2, now + FIVE_MIN + TEN_MIN + TWENTY_MIN);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: pendingMarker,
      leasedUntil: originalFallback,
    });

    // Settled Plan plus skipped Buildah clears the marker and deadline for ordinary handling.
    const greenApi = ciApi({
      getPR: async () => openPr({ mergeable: true }),
      getBranch: async () => ({ enableStatusCheck: true, requiredContexts: ["Plan", "Buildah"] }),
      listCommitStatuses: async () => [
        { id: 1, context: "Plan", status: "success" },
        { id: 2, context: "Buildah", status: "skipped" },
      ],
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
    });
    const third = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: greenApi as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN + TEN_MIN + TWENTY_MIN,
      forgeKind: "gitea",
      probeState: probeState(),
    });
    expect(third.promoted).toBe(1);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: null,
      leasedUntil: null,
    });
    expect(await store.listQueuedCiWaitPending(200, { includeConflictWait: true })).toEqual([]);
    expect(await reviewJobCount()).toBe(1);
  }, 30000);

  test("failed compare-and-swap write retries with backoff without repeating forge reads", async () => {
    const now = Date.now();
    const seeded = await seedPending(now);
    const failingStore = new PgReviewJobStore(
      hookedSql(sql, (query) => (/UPDATE\s+review_jobs\s+SET\s+error\s*=/s.test(query) ? "throw" : "pass"))
    );
    const api = ciApi();
    const state = probeState();
    const first = await recoverCiWaitPendingReviewsOnTick({
      store: failingStore as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN,
      probeState: state,
    });
    expect(first.deferred).toBe(1);
    expect(state.pendingWrites.has(seeded.id)).toBe(true);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: seeded.error!,
      leasedUntil: seeded.leasedUntil!,
    });
    const readsAfterProbe = readCalls(api);

    // Inside the write backoff: no apply attempt, no additional forge read.
    await recoverCiWaitPendingReviewsOnTick({
      store: failingStore as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN + 1_000,
      probeState: state,
    });
    expect(state.pendingWrites.has(seeded.id)).toBe(true);
    expect(readCalls(api)).toBe(readsAfterProbe);

    // Backoff elapsed: the retry applies the CAS write through the real store.
    const retried = await recoverCiWaitPendingReviewsOnTick({
      store: store as never,
      api: api as never,
      home: "/tmp",
      nowMs: now + FIVE_MIN + 30_000,
      probeState: state,
    });
    expect(retried.writeRetries).toBe(1);
    expect(state.pendingWrites.has(seeded.id)).toBe(false);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: null,
      leasedUntil: null,
    });
    expect(readCalls(api)).toBe(readsAfterProbe);
    expect(await reviewJobCount()).toBe(1);
  }, 30000);

  test("racing webhook, cancellation or another tick is never overwritten and stale CAS fails", async () => {
    for (const mode of ["webhook", "cancel", "tick"] as const) {
      await sql.unsafe(`TRUNCATE review_jobs, router_sits RESTART IDENTITY`);
      const now = Date.now();
      const seeded = await seedPending(now);
      const otherMarker = encodeCiPendingProbeWait(now, 1, now + FIVE_MIN);
      const api = ciApi({
        listCommitStatuses: async () => {
          if (mode === "webhook") {
            await store.enqueue(
              makeJob({
                headSha: HEAD,
                prNumber: 7,
                delivery: "wake",
                prUpdatedAt: new Date(now + FIVE_MIN).toISOString(),
              })
            );
          } else if (mode === "cancel") {
            await store.cancelQueuedForPull("kirmanak", "demo", 7);
          } else {
            await store.applyQueuedCiWaitChange(seeded.id, seeded.error!, {
              action: "reschedule",
              marker: otherMarker,
              nowMs: now + FIVE_MIN,
            });
          }
          return [{ id: 1, context: "build", state: "success" }];
        },
      });
      const result = await recoverCiWaitPendingReviewsOnTick({
        store: store as never,
        api: api as never,
        home: "/tmp",
        nowMs: now + FIVE_MIN,
        probeState: probeState(),
      });
      expect(result.promoted).toBe(0);
      const row = await rawReviewRow(seeded.id);
      if (mode === "webhook") {
        expect(row).toEqual({ id: seeded.id, state: "queued", error: null, leasedUntil: null });
      } else if (mode === "cancel") {
        expect(row.state).toBe("cancelled");
        expect(row.leasedUntil).toBeNull();
      } else {
        expect(row).toEqual({
          id: seeded.id,
          state: "queued",
          error: otherMarker,
          leasedUntil: seeded.leasedUntil!,
        });
      }
      expect(await reviewJobCount()).toBe(1);
    }

    await sql.unsafe(`TRUNCATE review_jobs, router_sits RESTART IDENTITY`);
    const now = Date.now();
    const seeded = await seedPending(now);
    expect(
      await store.applyQueuedCiWaitChange(seeded.id, encodeCiAbsentWait(now), {
        action: "promote",
        nowMs: now,
      })
    ).toBe(false);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: seeded.error!,
      leasedUntil: seeded.leasedUntil!,
    });
    expect(await store.applyQueuedCiWaitChange(seeded.id, seeded.error!, { action: "promote", nowMs: now })).toBe(true);
    expect(await rawReviewRow(seeded.id)).toEqual({
      id: seeded.id,
      state: "queued",
      error: null,
      leasedUntil: null,
    });
    expect(parseCiPendingWaitTiming(seeded.error)).toEqual({
      firstSeenMs: now,
      probesDone: 0,
      nextProbeAtMs: now + FIVE_MIN,
    });
  }, 30000);
});
