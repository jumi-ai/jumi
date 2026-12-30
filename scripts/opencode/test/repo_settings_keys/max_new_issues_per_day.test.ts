import { describe, expect, test } from "bun:test";
import { parseRepoSettingsText } from "../../src/repo_settings.ts";

describe("max_new_issues_per_day setting", () => {
  test("a negative value is invalid", () => {
    expect(parseRepoSettingsText("max_new_issues_per_day: -1\n")).toEqual({
      ok: false,
      error: '"max_new_issues_per_day" must be a non-negative integer',
    });
  });
});
