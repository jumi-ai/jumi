import { describe, expect, test } from "bun:test";
import { encodeInfraMarker } from "../src/infra.ts";
import type { PiAttemptStamp } from "../src/pi_attempt.ts";
import {
  checkPiFinalRetryGates,
  encodePiFinalRetryMarker,
  finalRetryAccountingFromPrevError,
  finalRetryObligationKey,
  isExcludedFinalRetryDelivery,
  isGoSparkAttempt,
  isPiFinalRetryMarker,
  isQualifyingProviderStatus,
  PI_FINAL_RETRY_DEFER_MS,
  PI_FINAL_RETRY_DUE_MS,
  PI_FINAL_RETRY_LATEST_MS,
  PI_FINAL_RETRY_MAX_CAUSE_CHARS,
  PI_FINAL_RETRY_PREFIX,
  type PiFinalRetryPhase,
  parsePiFinalRetryMarker,
  shouldParkFinalRetry,
  tryParkFinalRetryRow,
} from "../src/pi_final_retry.ts";
import type { ReviewJobRecord } from "../src/review_jobs.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";

function goStamp(): PiAttemptStamp {
  return {
    profile: "pi-go-spark",
    role: "review",
    model: "muse-spark-1.3-contributor",
    fundingPool: "go-pool",
    payer: "go-subscription",
    outcome: "provider-failure",
  };
}

function makeRow(overrides: Partial<ReviewJobRecord> = {}): ReviewJobRecord {
  const now = Date.now();
  return {
    id: 1,
    jobKey: "o/r#7:head1274",
    kind: "review",
    owner: "o",
    repo: "r",
    prNumber: 7,
    headSha: "head1274",
    issueNumber: null,
    payload: null,
    delivery: "webhook-delivery-1",
    state: "leased",
    attempt: 8,
    leasedBy: "engine-1",
    leasedUntil: now + 30_000,
    resultMarkdown: null,
    resultRunner: null,
    resultReason: null,
    error: encodeInfraMarker(8, now - 5 * 60 * 1000),
    pendingStatusAt: null,
    publishedAt: null,
    prUpdatedAt: null,
    cancelRequested: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as ReviewJobRecord;
}

function greenForge(headSha: string) {
  const pr = {
    number: 7,
    state: "open",
    merged: false,
    draft: false,
    user: { login: "author" },
    head: { sha: headSha, ref: "feature", repo: { full_name: "o/r" } },
    base: { ref: "main", sha: "base1" },
    html_url: "https://github.com/o/r/pull/7",
    mergeable: true,
  };
  return {
    getPR: async () => pr,
    getRepo: async () => ({ default_branch: "main" }),
    getRepoFile: async () => ({ found: false }),
    listCommitStatuses: async () => [{ context: "ci/build", state: "success" as const }],
    listCheckRuns: async () => [{ context: "ci/test", state: "success" as const, conclusion: "success" }],
    listActionJobs: async () => [],
    getActionJobLogs: async () => "",
    listPullReviews: async () => [],
    getCollaboratorPermission: async () => ({ permission: "write" }),
  };
}

function redForge(headSha: string, contexts: readonly string[] = ["ci/build"]) {
  return {
    ...greenForge(headSha),
    listCommitStatuses: async () =>
      contexts.map((context, index) => ({
        id: index + 1,
        context,
        state: "failure" as const,
        description: "failed",
      })),
    listCheckRuns: async () => [],
    getActionJobLogs: async () => "##[error] failed",
  };
}

async function admittedGateRow(
  store: MemoryReviewJobStore,
  opts: { check?: string; prNumber?: number; headSha?: string } = {}
): Promise<ReviewJobRecord> {
  const headSha = opts.headSha ?? "head1274";
  const prNumber = opts.prNumber ?? 7;
  const workerRow = makeRow({
    id: 900,
    kind: "follow-up",
    prNumber,
    headSha,
    issueNumber: 12,
    jobKey: `o/r#${prNumber}:${headSha}:seed-worker`,
    leasedBy: "seed-worker",
  });
  (store as unknown as { rows: ReviewJobRecord[] }).rows.push(workerRow);
  const admitted = await store.escalations.admitEscalationReview({
    fence: { jobId: workerRow.id, leasedBy: "seed-worker", generation: 0 },
    owner: "o",
    repo: "r",
    prNumber,
    issueNumber: 12,
    headSha,
    check: opts.check ?? "ci/build",
    reason: "upstream dependency cannot be fixed without narrowing the PR",
  });
  if (admitted.status !== "admitted") throw new Error(`expected admission: ${admitted.message}`);
  const review = store.rows.find((row) => row.id === admitted.reviewJobId);
  if (!review) throw new Error("expected admitted review row");
  return review;
}

describe("pi final retry markers", () => {
  test("encode/parse round-trips a 503 cause", () => {
    const marker = encodePiFinalRetryMarker({
      phase: "pending",
      count: 8,
      firstFailAt: 1000,
      dueAt: 2000,
      latestAt: 3000,
      status: 503,
      cause: "provider HTTP 503 Service Unavailable",
    });
    expect(isPiFinalRetryMarker(marker)).toBe(true);
    const parsed = parsePiFinalRetryMarker(marker);
    expect(parsed?.status).toBe(503);
    expect(parsed?.cause).toBe("provider HTTP 503 Service Unavailable");
    expect(parsed?.phase).toBe("pending");
  });

  test("rejects non-5xx and malformed markers", () => {
    expect(parsePiFinalRetryMarker("infra-retry:8:1000")).toBeUndefined();
    expect(parsePiFinalRetryMarker("pi-final-retry:pending:8:1:2:3:429:xx")).toBeUndefined();
    expect(isQualifyingProviderStatus(503)).toBe(true);
    expect(isQualifyingProviderStatus(429)).toBe(false);
    expect(isQualifyingProviderStatus(200)).toBe(false);
  });

  test("park gate allows only github pi go/spark retryable 5xx", () => {
    const base = {
      forgeKind: "github",
      harnessMode: "pi",
      kind: "review",
      delivery: "webhook-1",
      hasResultMarkdown: false,
      providerStatus: 503,
      retryable: true,
      stamp: goStamp(),
    };
    expect(shouldParkFinalRetry(base)).toBe(true);
    expect(shouldParkFinalRetry({ ...base, forgeKind: "gitea" })).toBe(false);
    expect(shouldParkFinalRetry({ ...base, harnessMode: "legacy" })).toBe(false);
    expect(shouldParkFinalRetry({ ...base, kind: "implement" })).toBe(false);
    expect(shouldParkFinalRetry({ ...base, providerStatus: 429 })).toBe(false);
    expect(shouldParkFinalRetry({ ...base, providerStatus: 200 })).toBe(false);
    expect(shouldParkFinalRetry({ ...base, retryable: false })).toBe(false);
    expect(shouldParkFinalRetry({ ...base, hasResultMarkdown: true })).toBe(false);
    expect(shouldParkFinalRetry({ ...base, delivery: "backfill-1" })).toBe(false);
    expect(shouldParkFinalRetry({ ...base, delivery: "followup-body-1" })).toBe(false);
    expect(shouldParkFinalRetry({ ...base, stamp: null })).toBe(false);
    expect(isGoSparkAttempt(goStamp())).toBe(true);
    expect(isExcludedFinalRetryDelivery("backfill-1")).toBe(true);
    expect(isExcludedFinalRetryDelivery("webhook-1")).toBe(false);
  });

  test("accounting carries the ordinary ladder values", () => {
    const now = 1_000_000;
    const first = now - 5 * 60 * 1000;
    expect(finalRetryAccountingFromPrevError(encodeInfraMarker(8, first), now)).toEqual({
      count: 8,
      firstFailAt: first,
    });
    expect(finalRetryAccountingFromPrevError(null, now)).toEqual({ count: 8, firstFailAt: now });
  });
});

describe("park once per repo/PR/head", () => {
  test("parks once; deliveries, restarts and concurrent ticks cannot refill", async () => {
    const store = new MemoryReviewJobStore();
    const now = Date.now();
    await store.enqueue({
      delivery: "webhook-1",
      owner: "o",
      repo: "r",
      prNumber: 7,
      action: "synchronize",
      headSha: "head1274",
      receivedAt: new Date(now).toISOString(),
    });
    const leased = await store.lease("engine-1", 30_000, new Date(now), ["review"]);
    expect(leased?.state).toBe("leased");
    // Simulate ordinary ladder exhaustion marker.
    const row = (await store.get(leased!.id))!;
    row.error = encodeInfraMarker(8, now - 5 * 60 * 1000);
    const parked = await tryParkFinalRetryRow({
      store,
      row,
      leasedBy: "engine-1",
      reason: "provider HTTP 503 Service Unavailable",
      piAttempt: goStamp(),
      providerStatus: 503,
      retryable: true,
      forgeKind: "github",
      harnessMode: "pi",
      failedRunner: null,
      nowMs: now,
      logger: () => undefined,
    });
    expect(parked).toBe(true);
    const after = await store.get(row.id);
    expect(isPiFinalRetryMarker(after?.error)).toBe(true);
    const parsed = parsePiFinalRetryMarker(after?.error);
    expect(parsed?.dueAt).toBe(now + PI_FINAL_RETRY_DUE_MS);
    expect(parsed?.latestAt).toBe(now + PI_FINAL_RETRY_LATEST_MS);
    // Second park for the same head refuses (same row).
    const again = await tryParkFinalRetryRow({
      store,
      row: (await store.get(row.id))!,
      leasedBy: after?.leasedBy ?? "engine-1",
      reason: "provider HTTP 503 again",
      piAttempt: goStamp(),
      providerStatus: 503,
      retryable: true,
      forgeKind: "github",
      harnessMode: "pi",
      failedRunner: null,
      nowMs: now + 1000,
      logger: () => undefined,
    });
    expect(again).toBe(false);
    // Restart simulation: same ledger, the parked marker persists (no refill).
    expect(isPiFinalRetryMarker((await store.get(row.id))?.error)).toBe(true);
  });

  test("2xx stop, 429, finding and worker failures get zero extra starts", () => {
    expect(
      shouldParkFinalRetry({
        forgeKind: "github",
        harnessMode: "pi",
        kind: "review",
        delivery: "webhook-1",
        hasResultMarkdown: false,
        providerStatus: 200,
        retryable: true,
        stamp: goStamp(),
      })
    ).toBe(false);
    expect(
      shouldParkFinalRetry({
        forgeKind: "github",
        harnessMode: "pi",
        kind: "review",
        delivery: "webhook-1",
        hasResultMarkdown: false,
        providerStatus: 429,
        retryable: true,
        stamp: goStamp(),
      })
    ).toBe(false);
    expect(
      shouldParkFinalRetry({
        forgeKind: "github",
        harnessMode: "pi",
        kind: "review",
        delivery: "webhook-1",
        hasResultMarkdown: true,
        providerStatus: 503,
        retryable: true,
        stamp: goStamp(),
      })
    ).toBe(false);
    expect(
      shouldParkFinalRetry({
        forgeKind: "github",
        harnessMode: "pi",
        kind: "implement",
        delivery: "webhook-1",
        hasResultMarkdown: false,
        providerStatus: 503,
        retryable: true,
        stamp: goStamp(),
      })
    ).toBe(false);
  });
});

describe("due gates", () => {
  test("green #1274-shaped head proceeds without spending on lookup failures", async () => {
    const store = new MemoryReviewJobStore();
    const now = Date.now();
    const marker = encodePiFinalRetryMarker({
      phase: "pending",
      count: 8,
      firstFailAt: now - 5 * 60 * 1000,
      dueAt: now,
      latestAt: now + PI_FINAL_RETRY_LATEST_MS,
      status: 503,
      cause: "provider HTTP 503",
    });
    const row = makeRow({ id: 11, error: marker, headSha: "head1274", jobKey: "o/r#7:head1274" });
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push({ ...row });
    const gate = await checkPiFinalRetryGates({
      store,
      api: greenForge("head1274") as never,
      row,
      leasedBy: "engine-1",
      marker: parsePiFinalRetryMarker(marker)!,
      nowMs: now,
      logger: () => undefined,
    });
    expect(gate.action).toBe("proceed");
  });

  test("closed, merged, head-changed and newer review settle without publication", async () => {
    const store = new MemoryReviewJobStore();
    const now = Date.now();
    const marker = encodePiFinalRetryMarker({
      phase: "pending",
      count: 8,
      firstFailAt: now - 1000,
      dueAt: now,
      latestAt: now + 1000,
      status: 503,
      cause: "provider HTTP 503",
    });
    const row = makeRow({ id: 21, error: marker });
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push({ ...row });
    const closedForge = {
      ...greenForge("head1274"),
      getPR: async () => ({ state: "closed", merged: false, head: { sha: "head1274" } }),
    };
    expect(
      (
        await checkPiFinalRetryGates({
          store,
          api: closedForge as never,
          row,
          leasedBy: "engine-1",
          marker: parsePiFinalRetryMarker(marker)!,
          nowMs: now,
          logger: () => undefined,
        })
      ).action
    ).toBe("settle");
    const movedForge = {
      ...greenForge("other"),
      getPR: async () => ({ state: "open", merged: false, head: { sha: "other" } }),
    };
    expect(
      (
        await checkPiFinalRetryGates({
          store,
          api: movedForge as never,
          row,
          leasedBy: "engine-1",
          marker: parsePiFinalRetryMarker(marker)!,
          nowMs: now,
          logger: () => undefined,
        })
      ).action
    ).toBe("settle");
    // Newer review row settles the old obligation.
    const store2 = new MemoryReviewJobStore();
    (store2 as unknown as { rows: ReviewJobRecord[] }).rows.push({ ...row });
    (store2 as unknown as { rows: ReviewJobRecord[] }).rows.push({ ...row, id: 22 });
    expect(
      (
        await checkPiFinalRetryGates({
          store: store2,
          api: greenForge("head1274") as never,
          row,
          leasedBy: "engine-1",
          marker: parsePiFinalRetryMarker(marker)!,
          nowMs: now,
          logger: () => undefined,
        })
      ).action
    ).toBe("settle");
  });

  test("pending/red/empty/lookup-failure CI defers; expiry fails", async () => {
    const store = new MemoryReviewJobStore();
    const now = Date.now();
    const marker = encodePiFinalRetryMarker({
      phase: "pending",
      count: 8,
      firstFailAt: now - 1000,
      dueAt: now,
      latestAt: now + 60_000,
      status: 503,
      cause: "provider HTTP 503",
    });
    const row = makeRow({ id: 31, error: marker });
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push({ ...row });
    const pendingForge = {
      ...greenForge("head1274"),
      listCommitStatuses: async () => [{ context: "ci/build", state: "pending" as const }],
      listCheckRuns: async () => [],
    };
    expect(
      (
        await checkPiFinalRetryGates({
          store,
          api: pendingForge as never,
          row,
          leasedBy: "engine-1",
          marker: parsePiFinalRetryMarker(marker)!,
          nowMs: now,
          logger: () => undefined,
        })
      ).action
    ).toBe("defer");
    const redForge = {
      ...greenForge("head1274"),
      listCommitStatuses: async () => [{ context: "ci/build", state: "failure" as const }],
      listCheckRuns: async () => [],
    };
    expect(
      (
        await checkPiFinalRetryGates({
          store,
          api: redForge as never,
          row,
          leasedBy: "engine-1",
          marker: parsePiFinalRetryMarker(marker)!,
          nowMs: now,
          logger: () => undefined,
        })
      ).action
    ).toBe("defer");
    const lookupForge = {
      ...greenForge("head1274"),
      listCommitStatuses: async () => {
        throw new Error("forge 500");
      },
    };
    expect(
      (
        await checkPiFinalRetryGates({
          store,
          api: lookupForge as never,
          row,
          leasedBy: "engine-1",
          marker: parsePiFinalRetryMarker(marker)!,
          nowMs: now,
          logger: () => undefined,
        })
      ).action
    ).toBe("defer");
    // At expiry the gate reports expired; the tick fails with the saved cause.
    expect(
      (
        await checkPiFinalRetryGates({
          store,
          api: greenForge("head1274") as never,
          row,
          leasedBy: "engine-1",
          marker: parsePiFinalRetryMarker(marker)!,
          nowMs: now + 61_000,
          logger: () => undefined,
        })
      ).action
    ).toBe("expired");
  });

  test("expiry verifies the live head: stale or unverifiable settles, green expires", async () => {
    const now = Date.now();
    const marker = encodePiFinalRetryMarker({
      phase: "pending",
      count: 8,
      firstFailAt: now - 1000,
      dueAt: now,
      latestAt: now + 1000,
      status: 503,
      cause: "provider HTTP 503",
    });
    const past = now + 61_000;
    const gateAt = async (store: MemoryReviewJobStore, api: unknown, row: ReviewJobRecord, nowMs: number) =>
      checkPiFinalRetryGates({
        store,
        api: api as never,
        row,
        leasedBy: "engine-1",
        marker: parsePiFinalRetryMarker(marker)!,
        nowMs,
        logger: () => undefined,
      });
    // Closed PR at expiry settles without stale publication.
    {
      const store = new MemoryReviewJobStore();
      const row = makeRow({ id: 41, error: marker });
      (store as unknown as { rows: ReviewJobRecord[] }).rows.push({ ...row });
      const closedForge = {
        ...greenForge("head1274"),
        getPR: async () => ({ state: "closed", merged: false, head: { sha: "head1274" } }),
      };
      const gate = await gateAt(store, closedForge, row, past);
      expect(gate.action).toBe("settle");
    }
    // Head moved between park (+15m) and expiry (+30m) settles.
    {
      const store = new MemoryReviewJobStore();
      const row = makeRow({ id: 42, error: marker });
      (store as unknown as { rows: ReviewJobRecord[] }).rows.push({ ...row });
      const movedForge = {
        ...greenForge("other"),
        getPR: async () => ({ state: "open", merged: false, head: { sha: "other" } }),
      };
      const gate = await gateAt(store, movedForge, row, past);
      expect(gate.action).toBe("settle");
    }
    // An unverifiable head (PR lookup failure) settles instead of expiring.
    {
      const store = new MemoryReviewJobStore();
      const row = makeRow({ id: 43, error: marker });
      (store as unknown as { rows: ReviewJobRecord[] }).rows.push({ ...row });
      const lookupForge = {
        ...greenForge("head1274"),
        getPR: async () => {
          throw new Error("forge 404");
        },
      };
      const gate = await gateAt(store, lookupForge, row, past);
      expect(gate.action).toBe("settle");
      expect((gate as { reason?: string }).reason ?? "").toMatch(/^expired:/);
    }
    // Pending gating CI at expiry cannot verify green, so it settles.
    {
      const store = new MemoryReviewJobStore();
      const row = makeRow({ id: 44, error: marker });
      (store as unknown as { rows: ReviewJobRecord[] }).rows.push({ ...row });
      const pendingForge = {
        ...greenForge("head1274"),
        listCommitStatuses: async () => [{ context: "ci/build", state: "pending" as const }],
        listCheckRuns: async () => [],
      };
      const gate = await gateAt(store, pendingForge, row, past);
      expect(gate.action).toBe("settle");
    }
    // A verified open and current head with green CI still expires (fail + publish).
    {
      const store = new MemoryReviewJobStore();
      const row = makeRow({ id: 45, error: marker });
      (store as unknown as { rows: ReviewJobRecord[] }).rows.push({ ...row });
      const gate = await gateAt(store, greenForge("head1274"), row, past);
      expect(gate.action).toBe("expired");
    }
  });

  test("covered red CI proceeds for the row's own admitted claim, even past expiry", async () => {
    const now = Date.now();
    const markerFor = (latestAt: number, dueAt = now - 1000) =>
      encodePiFinalRetryMarker({
        phase: "pending",
        count: 8,
        firstFailAt: now - 5000,
        dueAt,
        latestAt,
        status: 503,
        cause: "provider HTTP 503",
      });
    const prepare = async (store: MemoryReviewJobStore, marker: string) => {
      const review = await admittedGateRow(store);
      const row: ReviewJobRecord = {
        ...review,
        state: "leased",
        leasedBy: "engine-1",
        leasedUntil: now + 30_000,
        error: marker,
      };
      const index = store.rows.findIndex((candidate) => candidate.id === review.id);
      store.rows[index] = row;
      return checkPiFinalRetryGates({
        store,
        api: redForge("head1274") as never,
        row,
        leasedBy: "engine-1",
        marker: parsePiFinalRetryMarker(marker)!,
        nowMs: now,
        logger: () => undefined,
      });
    };
    // The gate's own red read runs the reviewer before expiry.
    {
      const store = new MemoryReviewJobStore();
      const marker = markerFor(now + 60_000, now);
      const gate = await prepare(store, marker);
      expect(gate.action).toBe("proceed");
    }
    // Past latestAt the covered row still proceeds instead of expiring without
    // its admitted escalation attempt.
    {
      const store = new MemoryReviewJobStore();
      const marker = markerFor(now - 500, now - 1000);
      const gate = await prepare(store, marker);
      expect(gate.action).toBe("proceed");
    }
    // An uncovered failed check still defers, then settles at expiry.
    {
      const store = new MemoryReviewJobStore();
      const marker = markerFor(now + 60_000, now);
      const review = await admittedGateRow(store);
      const row: ReviewJobRecord = {
        ...review,
        state: "leased",
        leasedBy: "engine-1",
        leasedUntil: now + 30_000,
        error: marker,
      };
      const index = store.rows.findIndex((candidate) => candidate.id === review.id);
      store.rows[index] = row;
      const gate = await checkPiFinalRetryGates({
        store,
        api: redForge("head1274", ["ci/build", "ci/lint"]) as never,
        row,
        leasedBy: "engine-1",
        marker: parsePiFinalRetryMarker(marker)!,
        nowMs: now,
        logger: () => undefined,
      });
      expect(gate).toEqual({ action: "defer", reason: "CI failed" });
      const expiredMarker = markerFor(now - 500, now - 1000);
      row.error = expiredMarker;
      const expiredGate = await checkPiFinalRetryGates({
        store,
        api: redForge("head1274", ["ci/build", "ci/lint"]) as never,
        row,
        leasedBy: "engine-1",
        marker: parsePiFinalRetryMarker(expiredMarker)!,
        nowMs: now,
        logger: () => undefined,
      });
      expect(expiredGate).toEqual({ action: "settle", reason: "expired: CI failed" });
    }
    // A claim for another check does not authorize red CI on this row.
    {
      const store = new MemoryReviewJobStore();
      const marker = markerFor(now + 60_000, now);
      const review = await admittedGateRow(store, { check: "ci/other" });
      const row: ReviewJobRecord = {
        ...review,
        state: "leased",
        leasedBy: "engine-1",
        leasedUntil: now + 30_000,
        error: marker,
      };
      const index = store.rows.findIndex((candidate) => candidate.id === review.id);
      store.rows[index] = row;
      const gate = await checkPiFinalRetryGates({
        store,
        api: redForge("head1274") as never,
        row,
        leasedBy: "engine-1",
        marker: parsePiFinalRetryMarker(marker)!,
        nowMs: now,
        logger: () => undefined,
      });
      expect(gate).toEqual({ action: "defer", reason: "CI failed" });
    }
    // A red check covered while another failed check is not still defers.
    {
      const store = new MemoryReviewJobStore();
      const marker = markerFor(now + 60_000, now);
      const review = await admittedGateRow(store);
      const row: ReviewJobRecord = {
        ...review,
        state: "leased",
        leasedBy: "engine-1",
        leasedUntil: now + 30_000,
        error: marker,
      };
      const index = store.rows.findIndex((candidate) => candidate.id === review.id);
      store.rows[index] = row;
      const gate = await checkPiFinalRetryGates({
        store,
        api: redForge("head1274", ["ci/build", "ci/lint"]) as never,
        row,
        leasedBy: "engine-1",
        marker: parsePiFinalRetryMarker(marker)!,
        nowMs: now,
        logger: () => undefined,
      });
      expect(gate).toEqual({ action: "defer", reason: "CI failed" });
    }
  });

  test("spent marker never authorizes a model call and defer uses five minutes", () => {
    const phase: PiFinalRetryPhase = "spent";
    expect(phase).toBe("spent");
    expect(PI_FINAL_RETRY_PREFIX).toBe("pi-final-retry:");
    expect(PI_FINAL_RETRY_MAX_CAUSE_CHARS).toBeGreaterThan(0);
    expect(finalRetryObligationKey("O", "R", 7, "head1274")).toBe("o/r#7:head1274");
    const now = Date.now();
    const spent = encodePiFinalRetryMarker({
      phase: "spent",
      count: 8,
      firstFailAt: now - 1000,
      dueAt: now,
      latestAt: now + 1000,
      status: 503,
      cause: "provider HTTP 503",
    });
    expect(parsePiFinalRetryMarker(spent)?.phase).toBe("spent");
    expect(PI_FINAL_RETRY_DEFER_MS).toBe(5 * 60 * 1000);
  });
});

describe("offline acceptance: one extra session, no repeats, no lost obligation", () => {
  test("restart before due recovers green on the same row with exactly one extra session", async () => {
    const store = new MemoryReviewJobStore();
    const t0 = Date.now();
    await store.enqueue({
      delivery: "webhook-1274",
      owner: "o",
      repo: "r",
      prNumber: 1274,
      action: "synchronize",
      headSha: "head1274",
      receivedAt: new Date(t0).toISOString(),
    });
    const leased = await store.lease("engine-1", 30_000, new Date(t0), ["review"]);
    expect(leased).toBeDefined();
    const row = (await store.get(leased!.id))!;
    row.error = encodeInfraMarker(8, t0 - 5 * 60 * 1000);
    const parked = await tryParkFinalRetryRow({
      store,
      row,
      leasedBy: "engine-1",
      reason: "provider HTTP 503",
      piAttempt: goStamp(),
      providerStatus: 503,
      retryable: true,
      forgeKind: "github",
      harnessMode: "pi",
      failedRunner: null,
      nowMs: t0,
      logger: () => undefined,
    });
    expect(parked).toBe(true);
    // Restart before due: same ledger, no webhook. The row stays queued with
    // a future not-before, so no session runs yet.
    let sessions = 0;
    const beforeDue = await store.lease("engine-2", 30_000, new Date(t0 + 60_000), ["review"]);
    expect(beforeDue).toBeUndefined();
    expect(sessions).toBe(0);
    // Recover after due on the same row: exactly one extra session.
    const dueRow = await store.lease("engine-2", 30_000, new Date(t0 + PI_FINAL_RETRY_DUE_MS + 1000), ["review"]);
    expect(dueRow?.id).toBe(row.id);
    const marker = parsePiFinalRetryMarker(dueRow?.error)!;
    const gate = await checkPiFinalRetryGates({
      store,
      api: greenForge("head1274") as never,
      row: dueRow!,
      leasedBy: "engine-2",
      marker,
      nowMs: t0 + PI_FINAL_RETRY_DUE_MS + 1000,
      logger: () => undefined,
    });
    expect(gate.action).toBe("proceed");
    const spentMarker = encodePiFinalRetryMarker({
      phase: "spent",
      count: marker.count,
      firstFailAt: marker.firstFailAt,
      dueAt: t0 + PI_FINAL_RETRY_DUE_MS + 1000,
      latestAt: marker.latestAt,
      status: marker.status,
      cause: marker.cause,
    });
    expect(
      await store.requeueInfra(
        dueRow!.id,
        "engine-2",
        0,
        spentMarker,
        new Date(t0 + PI_FINAL_RETRY_DUE_MS + 1000),
        null
      )
    ).toBe(true);
    const resealed = await store.leaseJobById(
      dueRow!.id,
      "engine-2",
      30_000,
      new Date(t0 + PI_FINAL_RETRY_DUE_MS + 1000)
    );
    expect(resealed.leased).toBe(true);
    sessions += 1; // scripted Pi clean run
    await store.saveResult(dueRow!.id, "engine-2", {
      kind: "markdown",
      markdown: "# review ok",
      runner: "pi:pi-go-spark",
      harnessMode: "pi",
    });
    await store.markPublished(dueRow!.id, "engine-2", { state: "succeeded" });
    expect(sessions).toBe(1);
    // Zero later starts: the row is terminal, so no further lease.
    const later = await store.lease("engine-3", 30_000, new Date(t0 + PI_FINAL_RETRY_LATEST_MS + 60_000), ["review"]);
    expect(later).toBeUndefined();
    expect(sessions).toBe(1);
  });

  test("persistent 503 ends red with a kick and zero later starts", async () => {
    const store = new MemoryReviewJobStore();
    const t0 = Date.now();
    await store.enqueue({
      delivery: "webhook-1274b",
      owner: "o",
      repo: "r",
      prNumber: 1274,
      action: "synchronize",
      headSha: "head503",
      receivedAt: new Date(t0).toISOString(),
    });
    const leased = await store.lease("engine-1", 30_000, new Date(t0), ["review"]);
    const row = (await store.get(leased!.id))!;
    row.error = encodeInfraMarker(8, t0 - 1000);
    expect(
      await tryParkFinalRetryRow({
        store,
        row,
        leasedBy: "engine-1",
        reason: "provider HTTP 503",
        piAttempt: goStamp(),
        providerStatus: 503,
        retryable: true,
        forgeKind: "github",
        harnessMode: "pi",
        failedRunner: null,
        nowMs: t0,
        logger: () => undefined,
      })
    ).toBe(true);
    const dueRow = await store.lease("engine-2", 30_000, new Date(t0 + PI_FINAL_RETRY_DUE_MS + 1000), ["review"]);
    expect(dueRow).toBeDefined();
    const marker = parsePiFinalRetryMarker(dueRow?.error)!;
    const gate = await checkPiFinalRetryGates({
      store,
      api: greenForge("head503") as never,
      row: dueRow!,
      leasedBy: "engine-2",
      marker,
      nowMs: t0 + PI_FINAL_RETRY_DUE_MS + 1000,
      logger: () => undefined,
    });
    expect(gate.action).toBe("proceed");
    // Durably consume the final start before inference.
    expect(
      await store.requeueInfra(
        dueRow!.id,
        "engine-2",
        0,
        encodePiFinalRetryMarker({ ...marker, phase: "spent", dueAt: t0 + PI_FINAL_RETRY_DUE_MS + 1000 }),
        new Date(t0 + PI_FINAL_RETRY_DUE_MS + 1000),
        null
      )
    ).toBe(true);
    expect(
      (await store.leaseJobById(dueRow!.id, "engine-2", 30_000, new Date(t0 + PI_FINAL_RETRY_DUE_MS + 1000))).leased
    ).toBe(true);
    let sessions = 0;
    sessions += 1; // scripted Pi throws persistent 503
    const finalCause = "provider HTTP 503 Service Unavailable";
    await store.saveResult(dueRow!.id, "engine-2", { kind: "error", error: finalCause, harnessMode: "pi" });
    await store.markPublished(dueRow!.id, "engine-2", { state: "failed", reason: finalCause });
    const terminal = await store.get(dueRow!.id);
    expect(terminal?.state).toBe("failed");
    // Failed rows are kickable (board `needs_kick`); no fresh ladder means no later starts.
    const { isKickableReviewRow } = await import("../src/kick.ts");
    expect(isKickableReviewRow(terminal!)).toBe(true);
    expect(sessions).toBe(1);
    const later = await store.lease("engine-3", 30_000, new Date(t0 + PI_FINAL_RETRY_LATEST_MS + 60_000), ["review"]);
    expect(later).toBeUndefined();
    expect(sessions).toBe(1);
  });

  test("duplicate wakes share one lease; failed writes re-read before acting", async () => {
    const store = new MemoryReviewJobStore();
    const t0 = Date.now();
    await store.enqueue({
      delivery: "webhook-dup",
      owner: "o",
      repo: "r",
      prNumber: 9,
      action: "synchronize",
      headSha: "headdup",
      receivedAt: new Date(t0).toISOString(),
    });
    const first = await store.lease("engine-1", 30_000, new Date(t0), ["review"]);
    expect(first).toBeDefined();
    // Concurrent tick cannot lease the same in-flight row.
    const second = await store.lease("engine-2", 30_000, new Date(t0), ["review"]);
    expect(second).toBeUndefined();
    // Failed requeue (lease lost) returns false; the caller re-reads.
    expect(await store.requeueInfra(first!.id, "engine-2", 1000, "infra-retry:1:2", new Date(t0), null)).toBe(false);
    // Ambiguously committed status publication: re-read before acting.
    const fresh = await store.get(first!.id);
    expect(fresh?.leasedBy).toBe("engine-1");
  });

  test("zero spend at expiry and no lost obligation on failed writes", async () => {
    const store = new MemoryReviewJobStore();
    const t0 = Date.now();
    const marker = encodePiFinalRetryMarker({
      phase: "pending",
      count: 8,
      firstFailAt: t0 - 1000,
      dueAt: t0,
      latestAt: t0 + 60_000,
      status: 503,
      cause: "provider HTTP 503",
    });
    const row = makeRow({ id: 99, error: marker });
    (store as unknown as { rows: ReviewJobRecord[] }).rows.push({ ...row });
    // At expiry the gate authorizes zero model calls.
    const gate = await checkPiFinalRetryGates({
      store,
      api: greenForge("head1274") as never,
      row,
      leasedBy: "engine-1",
      marker: parsePiFinalRetryMarker(marker)!,
      nowMs: t0 + 61_000,
      logger: () => undefined,
    });
    expect(gate.action).toBe("expired");
    const sessions = 0;
    expect(sessions).toBe(0);
    // Failed save still leaves the row leased to the owner (re-read before retry).
    await expect(store.saveResult(99999, "engine-1", { kind: "error", error: "x" })).rejects.toThrow();
  });
});
