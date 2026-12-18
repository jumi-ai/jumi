import { describe, expect, test } from "bun:test";
import { INDEPENDENT_REVIEW_FALLBACK_LINE } from "../src/independent_review_fallback.ts";
import type { ReviewRecord } from "../src/review_verdict_store.ts";
import {
  blockingOpenQuestionCount,
  buildCheckTrailer,
  buildFindingsList,
  countBlockingFindings,
  countBugFindings,
  countMaintainerQuestionFindings,
  countQuestionFindings,
  countRiskFindings,
  describeBlockingReason,
  describeSuggestionsReason,
  findingFingerprint,
  findingListLine,
  hasBlockingFindings,
  hasOnlyMaintainerQuestions,
  hasPublishedFindings,
  isBlockingFindingFirstLine,
  isBlockingQuestionAuthor,
  isBugFindingFirstLine,
  isMaintainerOnlyQuestionText,
  isMaintainerQuestionInline,
  isQuestionInline,
  isRiskFindingFirstLine,
  keepReviewFindingLines,
  parseCheckLine,
  parseReviewFindings,
  parseReviewOutput,
  reviewFindingLines,
  reviewVerdictView,
  sanitizeCheckReason,
  stripFindingLines,
  trailerSuggestionCount,
} from "../src/verdict.ts";

describe("parseReviewOutput", () => {
  test("reads an explicit success check and strips it from the comment", () => {
    expect(parseReviewOutput("Looks good.\n\nNo correctness bugs.\n<!-- jumi-check: success -->")).toEqual({
      comment: "Looks good.\n\nNo correctness bugs.",
      checkLine: "<!-- jumi-check: success -->",
      verdict: { state: "success", description: "No blocking issues", incomplete: false },
    });
  });

  test("reads an explicit failure check with a reason", () => {
    const output = [
      "L12: 🔴 bug: null deref. Guard it.",
      "L40: 🟡 risk: swallowed error. Fail closed.",
      "<!-- jumi-check: failure; 1 blocking, 1 risk -->",
    ].join("\n");
    expect(parseReviewOutput(output)).toEqual({
      comment: "L12: 🔴 bug: null deref. Guard it.\nL40: 🟡 risk: swallowed error. Fail closed.",
      checkLine: "<!-- jumi-check: failure; 1 blocking, 1 risk -->",
      verdict: { state: "failure", description: "1 blocking, 1 risk", incomplete: false },
    });
  });

  test("accepts a check comment only as the last non-empty line", () => {
    const output = [
      "Do not grep 🔴. Ask for `<!-- jumi-check: failure -->` instead.",
      "❓ q: why special-case 🔴?",
      "<!-- jumi-check: success -->",
    ].join("\n");
    expect(parseReviewOutput(output).verdict).toEqual({
      state: "success",
      description: "No blocking issues",
      incomplete: false,
    });
  });

  test("ignores a quoted check comment that is not the whole last line", () => {
    const output = ["<!-- jumi-check: failure; 1 risk -->", "example: <!-- jumi-check: success -->"].join("\n");
    expect(parseReviewOutput(output).verdict).toEqual({
      state: "failure",
      description: "Incomplete review: no check verdict",
      incomplete: true,
    });
  });

  test("fails closed when the last line is prose after a trailer", () => {
    const output = ["Looks good.", "<!-- jumi-check: success -->", "Hope this helps."].join("\n");
    expect(parseReviewOutput(output).verdict.incomplete).toBe(true);
  });

  test("fails closed when the check comment is missing", () => {
    expect(parseReviewOutput("Looks good.\n\nNo correctness bugs.")).toEqual({
      comment: "Looks good.\n\nNo correctness bugs.",
      verdict: { state: "failure", description: "Incomplete review: no check verdict", incomplete: true },
    });
  });

  test("fails empty output as incomplete", () => {
    expect(parseReviewOutput("   ")).toEqual({
      comment: "",
      verdict: { state: "failure", description: "Incomplete review: no output", incomplete: true },
    });
  });

  test("treats a stub without a check comment as incomplete", () => {
    expect(parseReviewOutput("I'll inspect the PR and check for correctness issues.").verdict).toEqual({
      state: "failure",
      description: "Incomplete review: no check verdict",
      incomplete: true,
    });
  });

  test("reads a success trailer with a suggestion count", () => {
    expect(parseReviewOutput("drop the helper\n<!-- jumi-check: success; 2 suggestions -->")).toEqual({
      comment: "drop the helper",
      checkLine: "<!-- jumi-check: success; 2 suggestions -->",
      verdict: { state: "success", description: "2 suggestions", incomplete: false },
    });
  });

  test("parses > and -> in the reason with a sanitized description", () => {
    expect(
      parseReviewOutput("Looks good.\n<!-- jumi-check: success; bumps codex 0.167.1->0.167.2, patch only -->").verdict
    ).toEqual({
      state: "success",
      description: "bumps codex 0.167.1→0.167.2, patch only",
      incomplete: false,
    });
    expect(parseReviewOutput("Needs work.\n<!-- jumi-check: failure; x > y comparison inverted -->").verdict).toEqual({
      state: "failure",
      description: "x › y comparison inverted",
      incomplete: false,
    });
    expect(
      parseReviewOutput("Looks good.\n<!-- jumi-check: success; bumps codex 0.167.1 to 0.167.2 -->").verdict
    ).toEqual({
      state: "success",
      description: "bumps codex 0.167.1 to 0.167.2",
      incomplete: false,
    });
  });

  test("still rejects a reason that itself contains -->", () => {
    expect(parseReviewOutput("Looks good.\n<!-- jumi-check: success; a --> b -->").verdict.incomplete).toBe(true);
  });
});

describe("trailerSuggestionCount", () => {
  test("reads a positive count and ignores questions-only reasons", () => {
    expect(trailerSuggestionCount("2 suggestions")).toBe(2);
    expect(trailerSuggestionCount("1 suggestion")).toBe(1);
    expect(trailerSuggestionCount("no blocking issues")).toBe(0);
    expect(trailerSuggestionCount("0 suggestions")).toBe(0);
    expect(trailerSuggestionCount("")).toBe(0);
  });
});

describe("sanitizeCheckReason", () => {
  test("replaces -> with → and other > with ›", () => {
    expect(sanitizeCheckReason("bump 0.167.1->0.167.2, a >= b")).toBe("bump 0.167.1→0.167.2, a ›= b");
    expect(sanitizeCheckReason("a > b")).toBe("a › b");
    expect(sanitizeCheckReason("a => b")).toBe("a =› b");
  });

  test("collapses whitespace and newlines to single spaces", () => {
    expect(sanitizeCheckReason("  bump\n0.167.1->0.167.2\r\nnext  line  ")).toBe("bump 0.167.1→0.167.2 next line");
  });

  test("removes --> by replacing its > so the comment never ends early", () => {
    const safe = sanitizeCheckReason("reason with a literal --> inside");
    expect(safe).not.toContain(">");
    expect(safe).not.toContain("-->");
    expect(safe).toBe("reason with a literal -→ inside");
  });

  test("never leaves > or a newline in the output", () => {
    for (const reason of ["a>b", "a -> b", "a --> b", "line1\nline2", "x\ty", "  padded  "]) {
      const safe = sanitizeCheckReason(reason);
      expect(safe).not.toContain(">");
      expect(safe).not.toContain("\n");
    }
    expect(sanitizeCheckReason("   ")).toBe("");
  });

  test("a sanitized reason round-trips through the trailer parser", () => {
    const trailer = buildCheckTrailer("success", "bump 0.167.1->0.167.2, a >= b");
    expect(trailer).toBe("<!-- jumi-check: success; bump 0.167.1→0.167.2, a ›= b -->");
    expect(parseCheckLine(trailer)).toEqual({
      state: "success",
      reason: "bump 0.167.1→0.167.2, a ›= b",
    });
    expect(parseReviewOutput(`Looks good.\n${trailer}`).verdict).toEqual({
      state: "success",
      description: "bump 0.167.1→0.167.2, a ›= b",
      incomplete: false,
    });
  });
});

describe("parseReviewFindings", () => {
  test("parses file:line findings and skips lines without a usable path or line", () => {
    const text = [
      "src/foo.ts:12: 🔴 bug: null deref. Guard it.",
      "No location on this sentence.",
      "deploy/contract.md:1: 🟡 risk: missing env.",
      "../secret:3: 🔴 bug: skip traversal.",
      "src/bar.ts:0: 🔴 bug: skip zero.",
      "- src/list.ts:9: 💡 simpler: drop the helper.",
    ].join("\n");
    expect(parseReviewFindings(text)).toEqual([
      { path: "src/foo.ts", line: 12, body: "🔴 bug: null deref. Guard it." },
      { path: "deploy/contract.md", line: 1, body: "🟡 risk: missing env." },
      { path: "src/list.ts", line: 9, body: "💡 simpler: drop the helper." },
    ]);
  });

  test("resolves L-form only when a single-file path is provided", () => {
    const text = "L12: 🔴 bug: null deref. Guard it.\nL40: ❓ q: why swallow errors?";
    expect(parseReviewFindings(text)).toEqual([]);
    expect(parseReviewFindings(text, { singleFilePath: "src/demo.ts" })).toEqual([
      { path: "src/demo.ts", line: 12, body: "🔴 bug: null deref. Guard it." },
      { path: "src/demo.ts", line: 40, body: "❓ q: why swallow errors?" },
    ]);
    expect(parseReviewFindings(text, { singleFilePath: "../oops.ts" })).toEqual([]);
  });

  test("strips locatable findings and keeps prose", () => {
    const text = [
      "src/foo.ts:12: 🔴 bug: null deref. Guard it.",
      "plain prose without a location",
      "L12: ❓ q: is the timeout intentional?",
    ].join("\n");
    expect(stripFindingLines(text)).toBe("plain prose without a location\nL12: ❓ q: is the timeout intentional?");
    expect(stripFindingLines(text, { singleFilePath: "src/demo.ts" })).toBe("plain prose without a location");
    expect(
      stripFindingLines(text, {
        posted: new Set([findingFingerprint("src/foo.ts", "🔴 bug: null deref. Guard it.")]),
      })
    ).toBe("plain prose without a location\nL12: ❓ q: is the timeout intentional?");
  });

  test("a finding ending with a colon or an unclosed fence does not absorb the parent disclosure line", () => {
    const finding = "src/demo.ts:1: 🟡 risk: retry race:";
    const disclosed = [finding, "", INDEPENDENT_REVIEW_FALLBACK_LINE].join("\n");
    expect(parseReviewFindings(disclosed)).toEqual([{ path: "src/demo.ts", line: 1, body: "🟡 risk: retry race:" }]);
    expect(keepReviewFindingLines(disclosed)).toBe(finding);
    expect(stripFindingLines(disclosed)).toBe(INDEPENDENT_REVIEW_FALLBACK_LINE);

    const fenced = [finding, "```ts", "const retry = 1;", INDEPENDENT_REVIEW_FALLBACK_LINE].join("\n");
    const parsed = parseReviewFindings(fenced);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.body).toContain("const retry = 1;");
    expect(parsed[0]!.body).not.toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
    expect(keepReviewFindingLines(fenced)).not.toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
    expect(stripFindingLines(fenced)).toBe(INDEPENDENT_REVIEW_FALLBACK_LINE);
  });

  test("fingerprints findings by path and normalized text, not line", () => {
    expect(findingFingerprint("src/foo.ts", "🔴 bug: first.")).toBe(
      findingFingerprint("src/foo.ts", "🔴 bug: first.\n\n<!-- jumi-review:kirmanak/demo#7 -->")
    );
    expect(findingFingerprint("src/foo.ts", "🔴 bug: first.")).not.toBe(
      findingFingerprint("src/bar.ts", "🔴 bug: first.")
    );
  });
});

describe("keepReviewFindingLines", () => {
  test("drops a verification essay entirely", () => {
    const essay = [
      "## What I checked",
      "",
      "I read `src/review.ts` and traced `publishReviewResult` end to end.",
      "The diff adds a helper and wires it into the publish path.",
      "",
      "No blocking findings. No 🔴 or 🟡 issues on this SHA.",
    ].join("\n");
    expect(keepReviewFindingLines(essay)).toBe("");
  });

  test("keeps file:line and marker lines, drops the tour around them", () => {
    const text = [
      "## Summary",
      "This PR restates the diff in prose.",
      "",
      "- src/foo.ts:12: 🔴 bug: null deref. Guard it.",
      "- src/foo.ts:40: 💡 simpler: drop the helper.",
      "",
      "Verified the rest; nothing else stands out.",
      "",
      "❓ q: is the timeout intentional?",
      "🟡 risk: the retry swallows the error.",
    ].join("\n");
    expect(keepReviewFindingLines(text)).toBe(
      [
        "- src/foo.ts:12: 🔴 bug: null deref. Guard it.",
        "- src/foo.ts:40: 💡 simpler: drop the helper.",
        "",
        "❓ q: is the timeout intentional?",
        "🟡 risk: the retry swallows the error.",
      ].join("\n")
    );
  });

  test("keeps an L-line only on a single-file review or when it carries a marker", () => {
    expect(keepReviewFindingLines("L12: guard the null.", { singleFilePath: "src/demo.ts" })).toBe(
      "L12: guard the null."
    );
    expect(keepReviewFindingLines("L12: guard the null.")).toBe("");
    expect(keepReviewFindingLines("L12: 🔴 bug: null deref.")).toBe("L12: 🔴 bug: null deref.");
  });

  test("keeps a marker line whose location is backticked, bolded, or a range", () => {
    for (const line of [
      "`src/foo.ts:12`: 🔴 bug: null deref.",
      "**src/foo.ts:12**: 🔴 bug: null deref.",
      "src/foo.ts:12-14: 🔴 bug: null deref.",
      "- `L12`: 🟡 risk: retry swallows the error.",
    ]) {
      expect(keepReviewFindingLines(`Tour first.\n\n${line}`)).toBe(line);
    }
  });

  test("does not promote a narrated bug", () => {
    expect(keepReviewFindingLines("I think there might be a bug in the retry loop around line 40.")).toBe("");
  });

  test("keeps exact parent-authored lines", () => {
    const note = "This repository has no CI checks on this head.";
    expect(keepReviewFindingLines(`${note}\n\nLooks good overall.`, { keep: [note] })).toBe(note);
  });

  test("keeps a parent-authored note the child wrote as a bullet or inside a sentence", () => {
    const note = "This repository has no CI checks on this head.";
    expect(keepReviewFindingLines(`- ${note}\n\nLooks good overall.`, { keep: [note] })).toBe(note);
    expect(keepReviewFindingLines(`Note: ${note} I ran the tests locally.`, { keep: [note] })).toBe(note);
  });

  test("keeps a bullet list under a finding", () => {
    const text = [
      "src/foo.ts:12: ❓ q: which session handling is right?",
      "- first case breaks X",
      "- second case breaks Y",
    ].join("\n");
    expect(keepReviewFindingLines(text)).toBe(text);
    const parsed = parseReviewFindings(text);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].body).toContain("first case breaks X");
    expect(parsed[0].body).toContain("second case breaks Y");
  });

  test("keeps an indented continuation paragraph under a finding", () => {
    const text = ["src/bar.ts:7: 🟡 risk: retry swallows the error.", "  The retry discards the cause."].join("\n");
    expect(keepReviewFindingLines(text)).toBe(text);
    expect(parseReviewFindings(text)[0].body).toContain("The retry discards the cause.");
  });

  test("keeps sub-bullets for two adjacent findings", () => {
    const text = [
      "src/a.ts:1: 🔴 bug: null deref.",
      "  - check X",
      "  - check Y",
      "src/b.ts:2: 🟡 risk: race.",
      "  - lock Y",
      "  - retry Z",
    ].join("\n");
    expect(keepReviewFindingLines(text)).toBe(text);
    const parsed = parseReviewFindings(text);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].body).toContain("check X");
    expect(parsed[1].body).toContain("retry Z");
  });

  test("drops filler prose between findings with continuations", () => {
    const text = [
      "Tour of the change.",
      "",
      "src/a.ts:1: 🔴 bug: null deref.",
      "  - detail kept",
      "",
      "Looks good overall, verified the rest.",
      "",
      "src/b.ts:2: 🟡 risk: race.",
      "  - detail kept",
    ].join("\n");
    expect(keepReviewFindingLines(text)).toBe(
      ["src/a.ts:1: 🔴 bug: null deref.", "  - detail kept", "", "src/b.ts:2: 🟡 risk: race.", "  - detail kept"].join(
        "\n"
      )
    );
  });

  test("publishes the #5228 question together with both listed cases", () => {
    const text = [
      "I read the exporter and traced the session handling.",
      "",
      "❓ q: `k3s/_lib/files/ai_token_exporter.py:405`: each `.jsonl` file is treated as an independent session. Two cases would break that, and the fixtures don't cover either:",
      "  - first case breaks X",
      "  - second case breaks Y",
      "",
      "Verified the rest; nothing else stands out.",
    ].join("\n");
    expect(keepReviewFindingLines(text)).toBe(
      [
        "❓ q: `k3s/_lib/files/ai_token_exporter.py:405`: each `.jsonl` file is treated as an independent session. Two cases would break that, and the fixtures don't cover either:",
        "  - first case breaks X",
        "  - second case breaks Y",
      ].join("\n")
    );
  });

  test("strips a whole finding block when its finding is posted", () => {
    const text = ["src/a.ts:1: 🔴 bug: null deref.", "  - detail kept", "", "plain prose"].join("\n");
    const posted = new Set([findingFingerprint("src/a.ts", "🔴 bug: null deref.\n  - detail kept")]);
    expect(stripFindingLines(text, { posted })).toBe("plain prose");
    expect(stripFindingLines(text)).toBe("plain prose");
  });

  test("requires at least one published finding block for a failure trailer", () => {
    expect(hasPublishedFindings("tour only, no findings")).toBe(false);
    expect(hasPublishedFindings("src/a.ts:1: 🔴 bug: null deref.\n  - detail kept")).toBe(true);
  });

  test("blocking findings ignore suggestions, questions, and prose", () => {
    expect(hasBlockingFindings("tour only, no findings")).toBe(false);
    expect(hasBlockingFindings("src/a.ts:1: 💡 simpler: drop the helper.")).toBe(false);
    expect(hasBlockingFindings("src/a.ts:1: ❓ q: is the timeout intentional?")).toBe(false);
    expect(hasBlockingFindings("src/a.ts:1: 🔴 bug: null deref.")).toBe(true);
    expect(hasBlockingFindings("src/a.ts:1: 🟡 risk: swallowed error.")).toBe(true);
    expect(hasBlockingFindings("🔴 bug: null deref with no location.")).toBe(true);
    expect(countBlockingFindings("src/a.ts:1: 🔴 bug: one.\nsrc/b.ts:2: 🟡 risk: two.")).toBe(2);
    expect(countBlockingFindings("src/a.ts:1: 💡 simpler: one.\nsrc/b.ts:2: ❓ q: two?")).toBe(0);
    expect(isBlockingFindingFirstLine("src/a.ts:1: 🔴 bug: null deref.")).toBe(true);
    expect(isBlockingFindingFirstLine("src/a.ts:1: 💡 simpler: drop it.")).toBe(false);
  });

  test("blocking findings split into bugs and risks with canonical reasons", () => {
    expect(countBugFindings("src/a.ts:1: 🔴 bug: one.\nsrc/b.ts:2: 🟡 risk: two.")).toBe(1);
    expect(countRiskFindings("src/a.ts:1: 🔴 bug: one.\nsrc/b.ts:2: 🟡 risk: two.")).toBe(1);
    expect(countBugFindings("src/a.ts:1: bug: words without emoji count.")).toBe(1);
    expect(countRiskFindings("src/a.ts:1: 🟡 risk: swallowed error.")).toBe(1);
    expect(countRiskFindings("src/a.ts:1: 🔴 bug: not a risk.")).toBe(0);
    expect(isBugFindingFirstLine("src/a.ts:1: 🔴 bug: null deref.")).toBe(true);
    expect(isBugFindingFirstLine("src/a.ts:1: 🟡 risk: swallowed error.")).toBe(false);
    expect(isRiskFindingFirstLine("src/a.ts:1: 🟡 risk: swallowed error.")).toBe(true);
    expect(isRiskFindingFirstLine("src/a.ts:1: 🔴 bug: null deref.")).toBe(false);
    expect(describeBlockingReason(2, 0)).toBe("2 blocking");
    expect(describeBlockingReason(1, 0)).toBe("1 blocking");
    expect(describeBlockingReason(0, 1)).toBe("1 risk");
    expect(describeBlockingReason(1, 1)).toBe("1 blocking, 1 risk");
    expect(describeBlockingReason(1, 2)).toBe("1 blocking, 2 risks");
    expect(describeBlockingReason(0, 0)).toBe("");
    expect(describeSuggestionsReason(1)).toBe("1 suggestion");
    expect(describeSuggestionsReason(2)).toBe("2 suggestions");
  });

  test("a marker-only line with no location or own body is not actionable", () => {
    expect(hasBlockingFindings("🔴")).toBe(false);
    expect(countBlockingFindings("🔴")).toBe(0);
    expect(hasBlockingFindings("src/foo.ts:12: 🔴")).toBe(true);
    expect(hasBlockingFindings("- 🔴\n  The earlier finding is fixed and dropped.")).toBe(false);
    expect(hasBlockingFindings("- 🔴 Fixed and dropped.")).toBe(true);
  });
});

describe("blocking questions", () => {
  test("counts question findings and ignores other markers", () => {
    const text = [
      "src/foo.ts:12: ❓ q: is the timeout intentional?",
      "src/bar.ts:7: 🟡 risk: retry swallows the error.",
      "❓ question: was the pg upgrade validated with vchord preloaded?",
      "src/baz.ts:3: 💡 simpler: drop the helper.",
      "L9: ❓ q: does this start a new service when the env var is unset?",
    ].join("\n");
    expect(countQuestionFindings(text)).toBe(3);
  });

  test("counts questions with backticked, bolded, and ranged locations", () => {
    expect(countQuestionFindings("`src/foo.ts:12`: ❓ q: why?")).toBe(1);
    expect(countQuestionFindings("**src/foo.ts:12**: ❓ q: why?")).toBe(1);
    expect(countQuestionFindings("src/foo.ts:12-14: ❓ q: why?")).toBe(1);
    expect(countQuestionFindings("src/foo.ts:12: 🔴 bug: broken.")).toBe(0);
    expect(countQuestionFindings("tour only, no findings")).toBe(0);
  });

  test("matches blocking authors case-insensitively and treats empty as off", () => {
    expect(isBlockingQuestionAuthor("renovate-bot", ["renovate-bot"])).toBe(true);
    expect(isBlockingQuestionAuthor("Renovate-Bot", ["renovate-bot"])).toBe(true);
    expect(isBlockingQuestionAuthor(" renovate-bot ", ["renovate-bot"])).toBe(true);
    expect(isBlockingQuestionAuthor("alice", ["renovate-bot"])).toBe(false);
    expect(isBlockingQuestionAuthor("renovate-bot", [])).toBe(false);
    expect(isBlockingQuestionAuthor("renovate-bot", undefined)).toBe(false);
    expect(isBlockingQuestionAuthor(undefined, ["renovate-bot"])).toBe(false);
  });

  test("blockingOpenQuestionCount is zero with the setting off, unlisted, or non-success", () => {
    const questions = "src/foo.ts:12: ❓ q: is the timeout intentional?\n<!-- jumi-check: success -->";
    expect(blockingOpenQuestionCount(questions, "renovate-bot", [])).toBe(0);
    expect(blockingOpenQuestionCount(questions, "renovate-bot", undefined)).toBe(0);
    expect(blockingOpenQuestionCount(questions, "alice", ["renovate-bot"])).toBe(0);
    expect(blockingOpenQuestionCount("tour only\n<!-- jumi-check: success -->", "renovate-bot", ["renovate-bot"])).toBe(
      0
    );
    expect(
      blockingOpenQuestionCount("src/foo.ts:12: ❓ q: why?\n<!-- jumi-check: failure; 1 risk -->", "renovate-bot", [
        "renovate-bot",
      ])
    ).toBe(0);
    expect(blockingOpenQuestionCount("no trailer", "renovate-bot", ["renovate-bot"])).toBe(0);
  });

  test("blockingOpenQuestionCount counts questions for a listed author on success", () => {
    const markdown = [
      "src/foo.ts:12: ❓ q: is the timeout intentional?",
      "src/bar.ts:7: ❓ question: was the upgrade validated?",
      "<!-- jumi-check: success -->",
    ].join("\n");
    expect(blockingOpenQuestionCount(markdown, "renovate-bot", ["renovate-bot"])).toBe(2);
    expect(blockingOpenQuestionCount(markdown, "Renovate-Bot", ["RENOVATE-bot"])).toBe(2);
  });

  test("isQuestionInline uses the same marker rule for path or body", () => {
    expect(isQuestionInline("❓ q: k3s/garm/values.yaml", "Was the default re-checked?")).toBe(true);
    expect(isQuestionInline("src/foo.ts", "❓ q: is the timeout intentional?")).toBe(true);
    expect(isQuestionInline("src/foo.ts", "🔴 bug: null deref.")).toBe(false);
    expect(isQuestionInline("src/foo.ts", "Was the default re-checked?")).toBe(false);
    expect(isQuestionInline(undefined, "❓ q: is the timeout intentional?")).toBe(true);
  });

  test("maintainer-only questions are detected and mixed reviews are not", () => {
    const maintainer =
      "src/foo.ts:12: ❓ maintainer: please file a follow-up issue for the second scope?\n<!-- jumi-check: success -->";
    expect(countMaintainerQuestionFindings(maintainer)).toBe(1);
    expect(hasOnlyMaintainerQuestions(maintainer)).toBe(true);
    expect(isMaintainerOnlyQuestionText("src/foo.ts:12: ❓ maintainer: please close the other issue?")).toBe(true);

    const worker = "src/foo.ts:12: ❓ q: is the timeout intentional?\n<!-- jumi-check: success -->";
    expect(countMaintainerQuestionFindings(worker)).toBe(0);
    expect(hasOnlyMaintainerQuestions(worker)).toBe(false);

    const mixed = [
      "src/foo.ts:12: ❓ maintainer: please change the label?",
      "src/bar.ts:7: ❓ q: is the timeout intentional?",
      "<!-- jumi-check: success -->",
    ].join("\n");
    expect(hasOnlyMaintainerQuestions(mixed)).toBe(false);

    const failure = "src/foo.ts:12: ❓ maintainer: please decide the scope?\n<!-- jumi-check: failure; 1 blocking -->";
    expect(hasOnlyMaintainerQuestions(failure)).toBe(false);
  });

  test("a path or wording that merely mentions maintainer is not maintainer-only", () => {
    const pathMention = "src/maintainer.ts:12: ❓ q: is the timeout intentional?\n<!-- jumi-check: success -->";
    expect(countMaintainerQuestionFindings(pathMention)).toBe(0);
    expect(hasOnlyMaintainerQuestions(pathMention)).toBe(false);
    expect(isMaintainerOnlyQuestionText("src/maintainer.ts:12: ❓ q: is the timeout intentional?")).toBe(false);

    const bodyMention = "src/foo.ts:12: ❓ q: the maintainer script is confusing?\n<!-- jumi-check: success -->";
    expect(countMaintainerQuestionFindings(bodyMention)).toBe(0);
    expect(hasOnlyMaintainerQuestions(bodyMention)).toBe(false);

    expect(isMaintainerQuestionInline("src/maintainer.ts", "❓ q: is the timeout intentional?")).toBe(false);
    expect(isMaintainerQuestionInline("src/foo.ts", "❓ maintainer: please file the follow-up issue?")).toBe(true);
  });
});

describe("findings list", () => {
  test("lists one line per finding with marker, location, and first sentence", () => {
    expect(findingListLine({ path: "src/foo.ts", line: 12, body: "🔴 bug: null deref. Guard it." })).toBe(
      "- 🔴 `src/foo.ts:12`: null deref."
    );
    expect(
      findingListLine(
        { path: "renovate.json", line: 37, body: "🟡 risk: the tag could drop the prefix." },
        "https://example.com/discussion/1"
      )
    ).toBe("- 🟡 [`renovate.json:37`](https://example.com/discussion/1): the tag could drop the prefix.");
  });

  test("maps word severities to markers and keeps marker-less findings plain", () => {
    expect(findingListLine({ path: "a.ts", line: 1, body: "bug: null deref. Guard it." })).toBe(
      "- 🔴 `a.ts:1`: null deref."
    );
    expect(findingListLine({ path: "b.ts", line: 2, body: "question: was it validated? Later." })).toBe(
      "- ❓ `b.ts:2`: was it validated?"
    );
    expect(findingListLine({ path: "c.ts", line: 3, body: "please rename this" })).toBe(
      "- `c.ts:3`: please rename this"
    );
  });

  test("buildFindingsList is empty without findings and links entries by fingerprint", () => {
    expect(buildFindingsList([])).toBe("");
    const findings = [
      { path: "src/foo.ts", line: 12, body: "🔴 bug: first breaks. More." },
      { path: "src/bar.ts", line: 40, body: "🟡 risk: second slips. More." },
    ];
    const urls = new Map([[findingFingerprint("src/foo.ts", "🔴 bug: first breaks. More."), "https://example.com/1"]]);
    expect(buildFindingsList(findings, urls)).toBe(
      [
        "<!-- jumi-findings-list:start -->",
        "- 🔴 [`src/foo.ts:12`](https://example.com/1): first breaks.",
        "- 🟡 `src/bar.ts:40`: second slips.",
        "<!-- jumi-findings-list:end -->",
      ].join("\n")
    );
  });

  test("the published list never parses back as findings", () => {
    const findings = [
      { path: "src/foo.ts", line: 12, body: "🔴 bug: null deref. Guard it." },
      { path: "src/bar.ts", line: 7, body: "❓ q: is the timeout intentional?" },
    ];
    const body = [
      "<!-- jumi-review:o/r#1 -->",
      "### Jumi review",
      "",
      "Reviewed commit: `abc123`",
      "",
      buildFindingsList(findings, new Map([[findingFingerprint("src/foo.ts", findings[0].body), "https://x/1"]])),
      "",
      "<!-- jumi-check: failure; 1 risk -->",
    ].join("\n");
    expect(reviewFindingLines(body)).toEqual([]);
    expect(stripFindingLines(body)).not.toContain("null deref");
    expect(stripFindingLines(body)).not.toContain("src/foo.ts:12");
    expect(countQuestionFindings(body)).toBe(0);
    expect(hasPublishedFindings(body)).toBe(false);
  });
});

describe("reviewVerdictView suggestion counts", () => {
  function recordWithSuggestion(count: number, reason = "1 suggestion"): ReviewRecord {
    return {
      version: 1,
      state: "success",
      reason,
      findings: [],
      counts: { bug: 0, risk: 0, question: 0, suggestion: count },
    };
  }

  test("usable record with 0 suggestions ignores a trailer claiming one", () => {
    const markdown = "note\n<!-- jumi-check: success; 1 suggestion -->";
    const view = reviewVerdictView({ markdown, record: recordWithSuggestion(0) });
    expect(view.incomplete).toBe(false);
    expect(view.state).toBe("success");
    expect(view.suggestionCount).toBe(0);
  });

  test("usable record with suggestions ignores a trailer claiming none", () => {
    const markdown = "note\n<!-- jumi-check: success -->";
    const view = reviewVerdictView({ markdown, record: recordWithSuggestion(2, "2 suggestions") });
    expect(view.suggestionCount).toBe(2);
  });

  test("legacy row with only a trailer digit still yields that count", () => {
    const markdown = "note\n<!-- jumi-check: success; 1 suggestion -->";
    const view = reviewVerdictView({ markdown });
    expect(view.suggestionCount).toBe(1);
  });

  test("a corrupt record falls back to the text path", () => {
    const markdown = "note\n<!-- jumi-check: success; 1 suggestion -->";
    const corrupt = {
      version: 2,
      state: "success",
      reason: "1 suggestion",
      findings: [],
      counts: { bug: 0, risk: 0, question: 0, suggestion: 0 },
    } as unknown as ReviewRecord;
    const view = reviewVerdictView({ markdown, record: corrupt });
    expect(view.suggestionCount).toBe(1);
  });
});
