import { describe, expect, test } from "bun:test";
import type { SkipLatchStore } from "../src/skip_latches.ts";
import { MemorySkipLatchStore } from "../src/skip_latches.ts";
import {
  consumeSuggestionHoldOrThrow,
  markSuggestionHoldConsumed,
  readSuggestionHold,
  suggestionHoldCompletedDescription,
  suggestionHoldIssueNumber,
  suggestionHoldLatchKey,
  suggestionHoldPendingDescription,
  suggestionHoldSkippedDescription,
} from "../src/suggestion_hold.ts";

describe("suggestion hold", () => {
  test("pending description singular and plural", () => {
    expect(suggestionHoldPendingDescription(1)).toBe("1 suggestion waiting for follow-up");
    expect(suggestionHoldPendingDescription(3)).toBe("3 suggestions waiting for follow-up");
  });

  test("completed and skipped descriptions carry the count and reason", () => {
    expect(suggestionHoldCompletedDescription(2)).toBe("2 suggestions (follow-up completed)");
    expect(suggestionHoldSkippedDescription(1, "round cap")).toBe("1 suggestion (follow-up skipped: round cap)");
  });

  test("latch key derives the working issue once, falling back to the PR number", () => {
    // A jumi branch names the issue even when the body does not close it.
    expect(suggestionHoldLatchKey("o", "r", { title: "x", head: { ref: "jumi/issue-42-fix" } }, 9)).toEqual({
      owner: "o",
      repo: "r",
      issueNumber: 42,
    });
    expect(suggestionHoldIssueNumber({ title: "x", body: "Refs #7" }, 9)).toBe(7);
    expect(suggestionHoldIssueNumber({ title: "x" }, 9)).toBe(9);
    expect(suggestionHoldLatchKey("o", "r", {}, 9).issueNumber).toBe(9);
  });

  test("consume-or-throw consumes an open latch and is a no-op once consumed", async () => {
    const store = new MemorySkipLatchStore();
    const key = { owner: "o", repo: "r", issueNumber: 7 };
    const logs: string[] = [];
    await consumeSuggestionHoldOrThrow(store, key, "ABC123", 2, "row 1", (m) => logs.push(m));
    expect(await readSuggestionHold(store, key)).toMatchObject({ consumed: true, headSha: "abc123", count: 2 });
    // Replay does not replace the consumed decision, even with a new count.
    await consumeSuggestionHoldOrThrow(store, key, "def456", 5, "row 1", (m) => logs.push(m));
    expect(await readSuggestionHold(store, key)).toMatchObject({ headSha: "abc123", count: 2 });
    expect(logs).toEqual([]);
  });

  test("consume-or-throw logs and throws while the latch is still open", async () => {
    const key = { owner: "o", repo: "r", issueNumber: 7 };
    const store = new MemorySkipLatchStore();
    const logs: string[] = [];
    // A non-positive count while open must surface, not strand the hold.
    await expect(consumeSuggestionHoldOrThrow(store, key, "abc123", 0, "row 1", (m) => logs.push(m))).rejects.toThrow(
      "suggestion hold consumption failed for row 1: suggestion hold count must be a positive integer"
    );
    expect(logs).toEqual([expect.stringContaining("suggestion hold consumption failed for row 1:")]);
    expect((await readSuggestionHold(store, key)).consumed).toBeUndefined();
    // A store failure surfaces the same way.
    const failing: SkipLatchStore = {
      get: async () => {
        throw new Error("latch down");
      },
      put: async () => undefined,
      delete: async () => undefined,
    };
    const failingLogs: string[] = [];
    await expect(
      consumeSuggestionHoldOrThrow(failing, key, "abc123", 1, "review", (m) => failingLogs.push(m))
    ).rejects.toThrow("suggestion hold consumption failed for review: latch down");
    expect(failingLogs).toEqual(["suggestion hold consumption failed for review: latch down"]);
  });

  test("latch starts empty, marks consumed once, and survives the round fields", async () => {
    const store = new MemorySkipLatchStore();
    const key = { owner: "o", repo: "r", issueNumber: 7 };
    expect((await readSuggestionHold(store, key)).consumed).toBeUndefined();
    await markSuggestionHoldConsumed(store, key, "ABC123", 2);
    const hold = await readSuggestionHold(store, key);
    expect(hold).toMatchObject({ consumed: true, headSha: "abc123", count: 2 });
  });
});
