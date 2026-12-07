import { describe, expect, test } from "bun:test";
import { piReviewPrompt } from "../src/pi_jobs.ts";
import { buildPROpenedPrompt, REVIEW_RUBRIC } from "../src/prompt.ts";
import { makeFile, makePR, makeRepo } from "./fixtures.ts";

const REAL_TRIGGER = "names the source in this deployment";
const PARSER_ONCE = "do not open another 🟡 per corner";

describe("reviewer rubric real-trigger rules", () => {
  test("shared rubric carries both rules next to severity and Proof", () => {
    expect(REVIEW_RUBRIC).toContain("🔴 bug:");
    expect(REVIEW_RUBRIC).toContain("🟡 risk:");
    expect(REVIEW_RUBRIC).toContain("Proof:");
    expect(REVIEW_RUBRIC).toContain(REAL_TRIGGER);
    expect(REVIEW_RUBRIC).toContain(PARSER_ONCE);
    expect(REVIEW_RUBRIC).toContain("report it once as a 💡");
    // Both rules sit next to the severity/Proof definitions.
    const proofAt = REVIEW_RUBRIC.indexOf("Proof:");
    const triggerAt = REVIEW_RUBRIC.indexOf(REAL_TRIGGER);
    const parserAt = REVIEW_RUBRIC.indexOf(PARSER_ONCE);
    expect(triggerAt).toBeGreaterThan(proofAt);
    expect(parserAt).toBeGreaterThan(proofAt);
  });

  for (const runnerType of ["opencode", "claude", "agy", "codex"] as const) {
    test(`legacy ${runnerType} prompt carries both rules`, () => {
      const prompt = buildPROpenedPrompt({
        repo: makeRepo(),
        pr: makePR(),
        prFiles: [makeFile()],
        runnerType,
      });
      expect(prompt).toContain("<review-rubric>");
      expect(prompt).toContain(REAL_TRIGGER);
      expect(prompt).toContain(PARSER_ONCE);
      expect(prompt).toContain("report it once as a 💡");
    });
  }

  test("legacy default prompt carries both rules", () => {
    const prompt = buildPROpenedPrompt({
      repo: makeRepo(),
      pr: makePR(),
      prFiles: [makeFile()],
    });
    expect(prompt).toContain(REAL_TRIGGER);
    expect(prompt).toContain(PARSER_ONCE);
  });

  test("Pi reviewer prompt carries both rules", () => {
    const prompt = piReviewPrompt(makePR(), "headsha", [{ filename: "src/demo.ts" }]);
    expect(prompt).toContain("<review-rubric>");
    expect(prompt).toContain(REVIEW_RUBRIC);
    expect(prompt).toContain(REAL_TRIGGER);
    expect(prompt).toContain(PARSER_ONCE);
  });
});
