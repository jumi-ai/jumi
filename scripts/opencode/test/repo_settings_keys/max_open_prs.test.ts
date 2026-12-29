import { describe, expect, test } from "bun:test";
import { parseRepoSettingsText } from "../../src/repo_settings.ts";

describe("max_open_prs setting", () => {
  test("a negative value is invalid", () => {
    expect(parseRepoSettingsText("max_open_prs: -1\n")).toEqual({
      ok: false,
      error: '"max_open_prs" must be a non-negative integer',
    });
  });
});
