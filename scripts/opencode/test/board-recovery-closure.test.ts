import { describe, expect, test } from "bun:test";
import {
  handleRecoveryReopen,
  isBoardCandidateClosed,
  isRecoveryReopenAction,
  repairRecoveryBoardSnapshot,
} from "../src/board_recovery_closure.ts";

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
    const result = await repairRecoveryBoardSnapshot({ sits, forge, snapshot });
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
    const snapshot = [{ owner: "kirmanak", repo: "demo", number: 21, kind: "review" }];
    const result = await repairRecoveryBoardSnapshot({ sits, forge, snapshot });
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
});
