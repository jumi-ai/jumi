import { describe, expect, test } from "bun:test";
import { CI_FAILED_REASON } from "../src/ci.ts";
import { escalationMatchingChecks, shouldBypassCiFailedForReview } from "../src/ci_escalation.ts";
import { BODY_ONLY_REVIEW_ACTION } from "../src/review.ts";

describe("red-CI body-only bypass needs a stored escalation", () => {
  const stored = [{ sha: "abc", check: "build", reason: "upstream" }];
  const matched = escalationMatchingChecks(stored, ["build"]);

  test("body-only on red CI bypasses only with a matching escalation", () => {
    expect(shouldBypassCiFailedForReview(BODY_ONLY_REVIEW_ACTION, CI_FAILED_REASON, matched)).toBe(true);
  });

  test("no stored escalation stays skipped", () => {
    expect(shouldBypassCiFailedForReview(BODY_ONLY_REVIEW_ACTION, CI_FAILED_REASON, undefined)).toBe(false);
  });

  test("an escalation naming another check does not bypass", () => {
    const other = escalationMatchingChecks(stored, ["lint"]);
    expect(other).toBeUndefined();
    expect(shouldBypassCiFailedForReview(BODY_ONLY_REVIEW_ACTION, CI_FAILED_REASON, other)).toBe(false);
  });

  test("other actions and other skip reasons never bypass", () => {
    expect(shouldBypassCiFailedForReview("review", CI_FAILED_REASON, matched)).toBe(false);
    expect(shouldBypassCiFailedForReview(BODY_ONLY_REVIEW_ACTION, "CI pending", matched)).toBe(false);
  });
});
