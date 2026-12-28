import { describe, expect, test } from "bun:test";
import { buildFollowupPrompt, buildImplementPrompt } from "../src/git.ts";
import { closesIssuePattern, visibleClosingText } from "../src/gitea_issues.ts";
import {
  buildFollowupPullRequestBody,
  buildPullRequestBody,
  filterCiOnlyRemainingItems,
  isCiOnlyRemainingItem,
  isNonClosingLiveBody,
  jumiPrBodyRegion,
  rewriteClosingToRefs,
  rewriteRefsToClosing,
} from "../src/implement.ts";
import { buildPiFirstPrBody } from "../src/pi_pr_body.ts";
import { decidePrClosing } from "../src/pr_closing.ts";
import { resolveClosingIssuesForReview } from "../src/review.ts";
import { makePR } from "./fixtures.ts";

describe("resolveClosingIssuesForReview", () => {
  test("GitHub path uses the forge list even when the body only closes in a code span", async () => {
    const pr = makePR({ body: "`Fixes #12`\n\nSome work" });
    const forge = {
      listClosingIssues: async () => [12],
    };
    const result = await resolveClosingIssuesForReview({
      forge,
      owner: "o",
      repo: "r",
      prNumber: pr.number,
      pr,
      log: () => undefined,
    });
    expect(result).toEqual({ issues: [12], source: "forge" });
  });

  test("Gitea fallback uses the parser, which ignores code spans and quotes", async () => {
    const plain = makePR({ body: "Fixes #12" });
    const fallbackPlain = await resolveClosingIssuesForReview({
      forge: {},
      owner: "o",
      repo: "r",
      prNumber: plain.number,
      pr: plain,
      log: () => undefined,
    });
    expect(fallbackPlain).toEqual({ issues: [12], source: "fallback" });

    const quoted = makePR({ body: "> Fixes #12" });
    const fallbackQuoted = await resolveClosingIssuesForReview({
      forge: {},
      owner: "o",
      repo: "r",
      prNumber: quoted.number,
      pr: quoted,
      log: () => undefined,
    });
    expect(fallbackQuoted).toEqual({ issues: [], source: "fallback" });
  });

  test("a throwing forge list falls back to the parser", async () => {
    const pr = makePR({ body: "Fixes #13" });
    const forge = {
      listClosingIssues: async () => {
        throw new Error("graphql boom");
      },
    };
    const result = await resolveClosingIssuesForReview({
      forge,
      owner: "o",
      repo: "r",
      prNumber: pr.number,
      pr,
      log: () => undefined,
    });
    expect(result).toEqual({ issues: [13], source: "fallback" });
  });
});

describe("closing rewrite keeps ignored ranges", () => {
  test("rewriteClosingToRefs leaves code spans and quotes alone", () => {
    expect(rewriteClosingToRefs("`Fixes #12`", 12)).toBe("`Fixes #12`");
    expect(rewriteClosingToRefs("> Fixes #12", 12)).toBe("> Fixes #12");
    expect(rewriteClosingToRefs("Fixes #12", 12)).toBe("Refs #12");
    expect(rewriteClosingToRefs("`Fixes #12`\nFixes #12", 12)).toBe("`Fixes #12`\nRefs #12");
  });

  test("PR body build appends a fallback when the only keyword is ignored", () => {
    expect(buildPullRequestBody(12, "`Fixes #12`")).toBe("`Fixes #12`\n\nFixes #12");
    expect(buildPullRequestBody(12, "> Fixes #12")).toBe("> Fixes #12\n\nFixes #12");
    expect(buildPullRequestBody(12, "Fixes #12")).toBe("Fixes #12");
  });
});

describe("visibleClosingText masks UTF-16 ignored ranges", () => {
  test("masks code spans after non-BMP text without shifting visible characters", () => {
    const inline = "🚀🚀 `x` Fixes #12";
    const masked = visibleClosingText(inline);
    expect(masked).toBe(`🚀🚀${" ".repeat(5)}Fixes #12`);
    expect(masked.length).toBe(inline.length);
    expect(closesIssuePattern(12).test(masked)).toBe(true);

    const withRocketInside = "🚀🚀 `x 🚀` Fixes #12";
    const maskedSpan = visibleClosingText(withRocketInside);
    expect(maskedSpan).toBe(`🚀🚀${" ".repeat(8)}Fixes #12`);
    expect(maskedSpan.length).toBe(withRocketInside.length);
    expect(maskedSpan).toContain("Fixes #12");
  });

  test("preserves exact length and CR/LF offsets under CRLF", () => {
    const crlf = "🚀🚀\r\n> Fixes #12\r\nFixes #12\r\n";
    const masked = visibleClosingText(crlf);
    expect(masked).toBe(`🚀🚀\r\n${" ".repeat(11)}\r\nFixes #12\r\n`);
    expect(masked.length).toBe(crlf.length);
    const newlineOffsets = (value: string) => {
      const offsets: number[] = [];
      for (let i = 0; i < value.length; i++) {
        if (value[i] === "\r" || value[i] === "\n") offsets.push(i);
      }
      return offsets;
    };
    expect(newlineOffsets(masked)).toEqual(newlineOffsets(crlf));
  });

  test("an ignored directive alone stays invisible", () => {
    expect(visibleClosingText("`Fixes #12`")).toBe(" ".repeat(11));
    expect(closesIssuePattern(12).test(visibleClosingText("`Fixes #12`"))).toBe(false);
    expect(closesIssuePattern(12).test(visibleClosingText("> Fixes #12"))).toBe(false);
    expect(closesIssuePattern(12).test(visibleClosingText("&gt; Fixes #12"))).toBe(false);
    expect(closesIssuePattern(12).test(visibleClosingText("```\nFixes #12\n```"))).toBe(false);
    expect(closesIssuePattern(12).test(visibleClosingText("~~~\nFixes #12\n~~~"))).toBe(false);
  });
});

describe("ignored ranges after non-BMP text", () => {
  const remaining = [{ text: "separate work", kind: "work" as const }];

  test("inline code span with rockets rewrites the visible directive under both policies", () => {
    for (const policy of [undefined, "refs"] as const) {
      const body = buildPullRequestBody(12, "🚀🚀 `x` Fixes #12", undefined, [], policy, remaining);
      expect(body).toBe("🚀🚀 `x` Refs #12\n\nRemaining:\n- separate work");
      expect(closesIssuePattern(12).test(visibleClosingText(body))).toBe(false);
    }
  });

  test("rockets above a quote or fence leave the next-line directive visible", () => {
    const cases: Array<[string, string]> = [
      ["🚀🚀\n> Fixes #12\nFixes #12", "🚀🚀\n> Fixes #12\nRefs #12"],
      ["🚀🚀\n&gt; Fixes #12\nFixes #12", "🚀🚀\n&gt; Fixes #12\nRefs #12"],
      ["🚀🚀\n```\nFixes #12\n```\nFixes #12", "🚀🚀\n```\nFixes #12\n```\nRefs #12"],
      ["🚀🚀\n~~~\nFixes #12\n~~~\nFixes #12", "🚀🚀\n~~~\nFixes #12\n~~~\nRefs #12"],
    ];
    for (const [input, expected] of cases) {
      for (const policy of [undefined, "refs"] as const) {
        const body = buildPullRequestBody(12, input, undefined, [], policy, remaining);
        expect(body).toBe(`${expected}\n\nRemaining:\n- separate work`);
        expect(body).toContain("Fixes #12");
        expect(closesIssuePattern(12).test(visibleClosingText(body))).toBe(false);
      }
    }
  });

  test("a visible directive for another issue stays intact", () => {
    for (const policy of [undefined, "refs"] as const) {
      const body = buildPullRequestBody(12, "Fixes #13\nFixes #12", undefined, [], policy, remaining);
      expect(body).toBe("Fixes #13\nRefs #12\n\nRemaining:\n- separate work");
    }
  });

  test("Pi first-open owned region rewrites the inline rocket example", () => {
    for (const closingKeyword of [undefined, "refs"] as const) {
      const body = buildPiFirstPrBody({
        issueNumber: 12,
        description: "🚀🚀 `x` Fixes #12",
        remaining,
        runner: { type: "pi", model: "test-model" },
        secrets: [],
        closingKeyword,
      });
      const region = jumiPrBodyRegion(body);
      expect(region).not.toBeUndefined();
      const owned = region ?? "";
      expect(owned.startsWith("🚀🚀 `x` Refs #12\n\nRemaining:\n- separate work")).toBe(true);
      expect(owned).not.toContain("Fixes #12");
      expect(owned).toContain("_Jumi · pi · test-model_");
    }
  });

  test("no remaining items rewrite a visible Refs after the span by policy", () => {
    const input = "🚀🚀 `x` Refs #12";
    expect(buildPullRequestBody(12, input)).toBe("🚀🚀 `x` Fixes #12");
    expect(buildPullRequestBody(12, input, undefined, [], "refs")).toBe("🚀🚀 `x` Refs #12");
  });
});

describe("finished-or-partial comes from the explicit remaining list", () => {
  test("CI-only checks never count as remaining work", () => {
    expect(isCiOnlyRemainingItem("bun run test:pg")).toBe(true);
    expect(isCiOnlyRemainingItem("full bun run ci green")).toBe(true);
    expect(isCiOnlyRemainingItem("Postgres tests pass on the forge")).toBe(true);
    expect(isCiOnlyRemainingItem("backfill the missing test")).toBe(false);
    expect(isCiOnlyRemainingItem("add postgres regression test for queue")).toBe(false);
    expect(filterCiOnlyRemainingItems(["bun run test:pg", "backfill x"])).toEqual(["backfill x"]);
    expect(filterCiOnlyRemainingItems(["bun run test:pg", "full bun run ci"])).toEqual([]);
    // A mixed list keeps the real postgres work item and drops the CI check.
    expect(filterCiOnlyRemainingItems(["bun run test:pg", "add postgres regression test for queue"])).toEqual([
      "add postgres regression test for queue",
    ]);
    const mixed = buildPullRequestBody(12, "Did part.", undefined, [], undefined, [
      "bun run test:pg",
      "add postgres regression test for queue",
    ]);
    expect(mixed).toContain("Refs #12");
    expect(mixed).toContain("add postgres regression test for queue");
    expect(mixed).not.toMatch(/fixes #12/i);
  });

  test("only a whole CI token makes a string CI-only", () => {
    const realWork = [
      "implement the full specification",
      "handle forge-specific pagination",
      "add green spacing",
      "run postgres precision migration",
      "sci green",
      "bun run civic",
    ];
    expect(filterCiOnlyRemainingItems(realWork)).toEqual(realWork);
    for (const item of realWork) {
      expect(isCiOnlyRemainingItem(item)).toBe(false);
      expect(decidePrClosing([item])).toBe("refs");
      const body = buildPullRequestBody(12, "Did part.", undefined, [], undefined, [item]);
      expect(body).toContain(`Remaining:\n- ${item}`);
      expect(body).toContain("Refs #12");
      expect(closesIssuePattern(12).test(visibleClosingText(body))).toBe(false);
      expect(body).not.toContain("Fixes #12");
    }

    const ciOnly = ["Full CI green", "bun run ci", "run CI on PG", "Postgres tests pass on the forge"];
    expect(filterCiOnlyRemainingItems(ciOnly)).toEqual([]);
    for (const item of ciOnly) {
      expect(isCiOnlyRemainingItem(item)).toBe(true);
      expect(decidePrClosing([item])).toBe("fixes");
      const body = buildPullRequestBody(12, "Did part.", undefined, [], undefined, [item]);
      expect(body).toMatch(/fixes #12/i);
      expect(body).not.toContain("Remaining:");
      expect(body).not.toContain(item);
    }
    for (const item of ["test:pg", "Gitea Actions"]) {
      expect(isCiOnlyRemainingItem(item)).toBe(true);
      expect(decidePrClosing([item])).toBe("fixes");
    }
    for (const item of ["ci_green", "ci2 green", "bun run ci_green", "full CI2"]) {
      expect(isCiOnlyRemainingItem(item)).toBe(false);
    }

    const typed = [{ text: "full CI green", kind: "work" as const }];
    expect(decidePrClosing(typed)).toBe("refs");
    const typedBody = buildPullRequestBody(12, "Did part.", undefined, [], undefined, typed);
    expect(typedBody).toContain("Remaining:\n- full CI green");
    expect(typedBody).toContain("Refs #12");
    expect(typedBody).not.toMatch(/fixes #12/i);
  });

  test("a bare Refs #N is rewritten to the closing keyword", () => {
    expect(rewriteRefsToClosing("Refs #12", 12)).toBe("Fixes #12");
    expect(rewriteRefsToClosing("`Refs #12`", 12)).toBe("`Refs #12`");
    expect(rewriteRefsToClosing("> Refs #12", 12)).toBe("> Refs #12");
    expect(rewriteRefsToClosing("Refs #13", 12)).toBe("Refs #13");
    expect(buildPullRequestBody(12, "Did the work.\n\nRefs #12")).toBe("Did the work.\n\nFixes #12");
    // No merged PR body from a bare Refs stays without a closing reference.
    expect(buildPullRequestBody(12, "Did the work.\n\nRefs #12")).toMatch(/fixes #12/i);
  });

  test("words in the prose never keep a body non-closing without an explicit list", () => {
    expect(buildPullRequestBody(12, "Partial work.\n\nRefs #12\n\nRemaining:\n- one more case")).toMatch(/fixes #12/i);
    expect(buildPullRequestBody(12, "Review follow-up: addressed comments.\n\nRefs #12")).toBe(
      "Review follow-up: addressed comments.\n\nFixes #12"
    );
    expect(buildPullRequestBody(12, "Did part.\n\nRefs #12\n\nTODO: backfill test")).toMatch(/fixes #12/i);
  });

  test("an explicit remaining list publishes Refs and shows the item", () => {
    const body = buildPullRequestBody(12, "Did part.\n\nRefs #12", undefined, [], undefined, ["one more case"]);
    expect(body).toContain("Refs #12");
    expect(body).toContain("one more case");
    expect(body).not.toMatch(/fixes #12/i);
  });

  test("an explicit remaining list of only CI checks publishes the closing keyword", () => {
    expect(
      buildPullRequestBody(12, "Did the work.\n\nRefs #12", undefined, [], undefined, [
        "bun run test:pg",
        "full bun run ci",
      ])
    ).toMatch(/fixes #12/i);
  });

  test("remaining items never introduce a visible closing keyword", () => {
    const body = buildPullRequestBody(12, "Did part.", undefined, [], undefined, ["Fixes #12"]);
    expect(body).toContain("Refs #12");
    expect(closesIssuePattern(12).test(visibleClosingText(body))).toBe(false);
    const refsBody = buildPullRequestBody(12, "Did part.", undefined, [], "refs", ["Fixes #12"]);
    expect(closesIssuePattern(12).test(visibleClosingText(refsBody))).toBe(false);
  });

  test("closing_keyword refs behaviour is unchanged", () => {
    // Repos that stay open after merge keep Refs, and Fixes is rewritten to Refs.
    expect(buildPullRequestBody(12, "Did the work.\n\nRefs #12", undefined, [], "refs")).toBe(
      "Did the work.\n\nRefs #12"
    );
    expect(buildPullRequestBody(12, "Did the work.", undefined, [], "refs")).toBe("Did the work.\n\nRefs #12");
    expect(buildPullRequestBody(12, "Did the work.\n\nFixes #12", undefined, [], "refs")).toBe(
      "Did the work.\n\nRefs #12"
    );
  });

  test("merged PR fixtures with no remaining items publish the closing keyword", () => {
    // #867/#870 style: Jumi's own "follow-up" vocabulary in the prose.
    expect(buildPullRequestBody(12, "Review follow-up: addressed comments.\n\nRefs #12")).toBe(
      "Review follow-up: addressed comments.\n\nFixes #12"
    );
    expect(buildPullRequestBody(12, "Follow-up round: fixed lint.\n\nRefs #12")).toMatch(/fixes #12/i);
    // #864 style: the word "remaining" in an unrelated sentence.
    expect(
      buildPullRequestBody(
        12,
        "The 9 remaining bun test failures reproduce identically on the clean base tree.\n\nRefs #12"
      )
    ).toMatch(/fixes #12/i);
    // #856 style: a prose "Remaining work"/"Left:" list of only CI-run checks, with no explicit list.
    expect(buildPullRequestBody(12, "Done.\n\nRefs #12\n\nLeft:\n- bun run test:pg\n- full bun run ci")).toMatch(
      /fixes #12/i
    );
  });

  test("worker prompts name the explicit remaining list and forge CI", () => {
    for (const prompt of [buildImplementPrompt(), buildFollowupPrompt()]) {
      expect(prompt).toContain("set_pr_body");
      expect(prompt).toContain("Refs #N");
      expect(prompt).toContain("leave the list empty when Done is met");
      expect(prompt).toContain("forge's CI is what counts");
      expect(prompt).toContain("clean default-branch tree");
    }
  });
});

describe("follow-up re-publish keeps the previous decision without a new list", () => {
  test("no list preserves a non-closing live body", () => {
    const live = "Old writeup.\n\nRefs #12\n\nRemaining:\n- one more case";
    const body = buildFollowupPullRequestBody(12, "Review follow-up: addressed comments.", live);
    expect(body).toContain("Refs #12");
    expect(body).not.toMatch(/fixes #12/i);
  });

  test("no list keeps a closing live body closing", () => {
    const live = "Old writeup.\n\nFixes #12";
    const body = buildFollowupPullRequestBody(12, "Review follow-up: addressed comments.\n\nRefs #12", live);
    expect(body).toMatch(/fixes #12/i);
    expect(body).not.toContain("Refs #12");
  });

  test("a new non-empty list switches to Refs and shows the item", () => {
    const live = "Old writeup.\n\nFixes #12";
    const body = buildFollowupPullRequestBody(12, "Still partial.", live, undefined, [], undefined, ["one more case"]);
    expect(body).toContain("Refs #12");
    expect(body).toContain("one more case");
    expect(body).not.toMatch(/fixes #12/i);
  });

  test("an explicit empty or CI-only list publishes the closing keyword", () => {
    const live = "Old writeup.\n\nRefs #12\n\nRemaining:\n- one more case";
    expect(buildFollowupPullRequestBody(12, "Done now.", live, undefined, [], undefined, [])).toMatch(/fixes #12/i);
    expect(
      buildFollowupPullRequestBody(12, "Done now.", live, undefined, [], undefined, [
        "bun run test:pg",
        "full bun run ci",
      ])
    ).toMatch(/fixes #12/i);
  });

  test("isNonClosingLiveBody ignores closing keywords and code spans", () => {
    expect(isNonClosingLiveBody("Refs #12", 12)).toBe(true);
    expect(isNonClosingLiveBody("Fixes #12", 12)).toBe(false);
    expect(isNonClosingLiveBody("Refs #12\n\nFixes #12", 12)).toBe(false);
    expect(isNonClosingLiveBody("`Refs #12`", 12)).toBe(false);
  });
});
