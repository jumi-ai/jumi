import { describe, expect, test } from "bun:test";
import {
  clearRecoveryReopenBestEffort,
  handleRecoveryReopen,
  isBoardCandidateClosed,
  isRecoveryReopenAction,
  type RepairRecoveryInput,
  repairRecoveryBoardSnapshot,
} from "../src/board_recovery_closure.ts";
import { QueueUnavailableError } from "../src/sql_client.ts";

describe("recovery closure repair snapshot", () => {
  test("only confirmed closures suppress with one lookup per candidate", async () => {
    const sits = {};
    const prCalls = new Map<number, number>();
    const issueCalls = new Map<number, number>();
    const forge = {
      getPR: async (_owner: string, _repo: string, number: number) => {
        prCalls.set(number, (prCalls.get(number) ?? 0) + 1);
        if (number === 7) return { number: 7, state: "closed", merged: false };
        if (number === 8) return { number: 8, state: "open", merged: false };
        return undefined;
      },
      getIssue: async (_owner: string, _repo: string, number: number) => {
        issueCalls.set(number, (issueCalls.get(number) ?? 0) + 1);
        if (number === 9) return { number: 9, state: "closed" };
        return { number, state: "open" };
      },
    };
    const snapshot = {
      needs_kick: [
        { owner: "kirmanak", repo: "demo", number: 7, kind: "review" },
        { owner: "kirmanak", repo: "demo", number: 7, kind: "review" },
        { owner: "kirmanak", repo: "demo", number: 8, kind: "review" },
        { owner: "kirmanak", repo: "demo", number: 12, kind: "review" },
      ],
      sitting: [{ owner: "kirmanak", repo: "demo", number: 9, kind: "implement" }],
    };
    const input: RepairRecoveryInput = { sits, forge, snapshot, localForge: "gitea" };
    const result = await repairRecoveryBoardSnapshot(input);
    expect(result.checked).toBe(4);
    expect(result.suppressed).toBe(2);
    expect(prCalls.get(7)).toBe(1);
    expect(prCalls.get(8)).toBe(1);
    expect(issueCalls.get(9)).toBe(1);
    expect(await isBoardCandidateClosed(sits, new Set(), "kirmanak", "demo", 7)).toBe(true);
    expect(await isBoardCandidateClosed(sits, new Set(), "kirmanak", "demo", 8)).toBe(false);
    expect(await isBoardCandidateClosed(sits, new Set(), "kirmanak", "demo", 9)).toBe(true);
    expect(await isBoardCandidateClosed(sits, new Set(), "kirmanak", "demo", 12)).toBe(false);
  });

  test("reopen lifts a repair suppression", async () => {
    const sits = {};
    const forge = {
      getPR: async () => ({ state: "closed", merged: false }),
      getIssue: async () => ({ state: "open" }),
    };
    const snapshot = {
      needs_kick: [{ owner: "kirmanak", repo: "demo", number: 21, kind: "review" }],
      sitting: [],
    };
    const input: RepairRecoveryInput = { sits, forge, snapshot, localForge: "gitea" };
    const result = await repairRecoveryBoardSnapshot(input);
    expect(result.suppressed).toBe(1);
    expect(await isBoardCandidateClosed(sits, new Set(), "kirmanak", "demo", 21)).toBe(true);
    await handleRecoveryReopen(sits, "kirmanak", "demo", 21);
    expect(await isBoardCandidateClosed(sits, new Set(), "kirmanak", "demo", 21)).toBe(false);
  });

  test("synchronize is not reopen evidence for a closed pull", () => {
    // Pushes to the head branch also arrive for closed pulls, so a
    // synchronize must not lift board suppression on its own.
    expect(isRecoveryReopenAction("opened")).toBe(true);
    expect(isRecoveryReopenAction("reopened")).toBe(true);
    expect(isRecoveryReopenAction("ready_for_review")).toBe(true);
    expect(isRecoveryReopenAction("synchronize")).toBe(false);
    expect(isRecoveryReopenAction("synchronized")).toBe(false);
    expect(isRecoveryReopenAction("closed")).toBe(false);
    expect(isRecoveryReopenAction(undefined)).toBe(false);
  });

  test("enqueueing synchronize keeps a closed pull suppressed, reopen lifts it", async () => {
    const { MemoryReviewJobStore } = await import("../src/review_jobs.ts");
    const store = new MemoryReviewJobStore();
    await store.sits.markPullClosed("o", "r", 5);
    expect(await isBoardCandidateClosed(store.sits, undefined, "o", "r", 5)).toBe(true);
    await store.enqueue({
      delivery: "sync-closed",
      owner: "o",
      repo: "r",
      prNumber: 5,
      action: "synchronize",
      headSha: "aaa",
      receivedAt: new Date().toISOString(),
    });
    expect(await isBoardCandidateClosed(store.sits, undefined, "o", "r", 5)).toBe(true);
    await store.enqueue({
      delivery: "reopen-5",
      owner: "o",
      repo: "r",
      prNumber: 5,
      action: "reopened",
      headSha: "bbb",
      receivedAt: new Date().toISOString(),
    });
    expect(await isBoardCandidateClosed(store.sits, undefined, "o", "r", 5)).toBe(false);
  });

  test("reopen clear propagates a ledger outage so ingress answers 503", async () => {
    // A ledger outage while clearing must reject with QueueUnavailableError
    // (callers map it to 503 so the forge retries) instead of resolving
    // into a 202 that strands the open object behind a stale suppression.
    const outage = {
      clearPullClosed: async () => {
        throw new QueueUnavailableError("ledger down");
      },
    };
    await expect(handleRecoveryReopen(outage, "o", "r", 5)).rejects.toBeInstanceOf(QueueUnavailableError);
    await expect(clearRecoveryReopenBestEffort(outage, "o/r", 5)).rejects.toBeInstanceOf(QueueUnavailableError);
  });

  test("reopen clear propagates a ledger outage on the suppression ledger", async () => {
    // The repair-suppression delete shares the ledger: when it is down the
    // reopen must still reject instead of acking.
    const outage = {
      clearPullClosed: async () => undefined,
      sql: {
        unsafe: async () => {
          throw new QueueUnavailableError("ledger down");
        },
      },
    };
    await expect(handleRecoveryReopen(outage, "o", "r", 6)).rejects.toBeInstanceOf(QueueUnavailableError);
  });

  test("reopen clear failure keeps the card suppressed so the forge retries", async () => {
    // A failed clear surfaces as QueueUnavailableError so ingress answers
    // 503 and the delivery stays unmarked; the card stays suppressed until
    // the retried delivery clears it through the shared helper.
    const sits = {
      clearPullClosed: async () => {
        throw new Error("boom");
      },
    };
    const forge = {
      getPR: async () => ({ state: "closed", merged: false }),
      getIssue: async () => ({ state: "open" }),
    };
    const snapshot = {
      needs_kick: [{ owner: "o", repo: "r", number: 31, kind: "review" }],
      sitting: [],
    };
    const input: RepairRecoveryInput = { sits, forge, snapshot, localForge: "gitea" };
    const result = await repairRecoveryBoardSnapshot(input);
    expect(result.suppressed).toBe(1);
    expect(await isBoardCandidateClosed(sits, new Set(), "o", "r", 31)).toBe(true);
    await expect(handleRecoveryReopen(sits, "o", "r", 31)).rejects.toBeInstanceOf(QueueUnavailableError);
    await expect(clearRecoveryReopenBestEffort(sits, "o/r", 31)).rejects.toBeInstanceOf(QueueUnavailableError);
    // Delivery stays unmarked: the stale suppression is still in force until
    // the forge retries the reopen.
    expect(await isBoardCandidateClosed(sits, new Set(), "o", "r", 31)).toBe(true);
  });
});
