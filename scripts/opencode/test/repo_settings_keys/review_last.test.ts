import { describe, expect, test } from "bun:test";
import { isReviewLastEnabled, parseRepoSettingsText } from "../../src/repo_settings.ts";

describe("review_last setting", () => {
  test("a non-boolean value is invalid", () => {
    expect(parseRepoSettingsText('review_last: "yes"\n')).toEqual({
      ok: false,
      error: '"review_last" must be a boolean',
    });
  });

  test("absent defaults to off", () => {
    const parsed = parseRepoSettingsText("automerge: true\n");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect((parsed.settings as { reviewLast?: boolean }).reviewLast).toBe(false);
    expect(isReviewLastEnabled({ state: "valid", ...parsed.settings })).toBe(false);
  });

  test("true opts in only on a valid load", () => {
    const parsed = parseRepoSettingsText("review_last: true\n");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(isReviewLastEnabled({ state: "valid", ...parsed.settings })).toBe(true);
    expect(isReviewLastEnabled({ state: "missing" })).toBe(false);
    expect(isReviewLastEnabled({ state: "invalid", error: "boom" })).toBe(false);
  });
});
