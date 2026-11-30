import { describe, expect, test } from "bun:test";
import { parseRepoSettingsText } from "../../src/repo_settings.ts";

describe("additional_trusted_senders setting", () => {
  test("an empty list is invalid", () => {
    expect(parseRepoSettingsText("additional_trusted_senders: []\n")).toEqual({
      ok: false,
      error: `"additional_trusted_senders" is empty, so it adds no sender; omit the key instead`,
    });
  });

  test("blank or non-string entries invalidate", () => {
    expect(parseRepoSettingsText('additional_trusted_senders:\n  - ""\n').ok).toBe(false);
    expect(parseRepoSettingsText("additional_trusted_senders: [alice, 1]\n").ok).toBe(false);
    expect(parseRepoSettingsText("additional_trusted_senders: alice\n").ok).toBe(false);
  });

  test("dash and camel spellings are rejected with did you mean", () => {
    expect(parseRepoSettingsText("additional-trusted-senders: [a]\n")).toEqual({
      ok: false,
      error: 'unknown key "additional-trusted-senders" (did you mean "additional_trusted_senders"?)',
    });
    expect(parseRepoSettingsText("additionalTrustedSenders: [a]\n")).toEqual({
      ok: false,
      error: 'unknown key "additionalTrustedSenders" (did you mean "additional_trusted_senders"?)',
    });
  });

  test("parses a login list", () => {
    const parsed = parseRepoSettingsText("additional_trusted_senders:\n  - Alice\n  - bob\n");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.settings.additionalTrustedSenders).toEqual(["Alice", "bob"]);
  });
});
