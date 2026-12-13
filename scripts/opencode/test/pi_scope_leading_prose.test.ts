import { describe, expect, test } from "bun:test";
import { loadPiReviewScope } from "../src/pi_jobs_scope.ts";

const encoder = new TextEncoder();
function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

function buildFiledBody(): { title: string; body: string } {
  const title = "Run configured setup before Pi implement and follow-up sessions";
  const backgroundOne = `BACKGROUND-OMIT-MARKER-ONE ${"Background context that should be omitted when the budget is tight. ".repeat(30)}`;
  const backgroundTwo = `BACKGROUND-OMIT-MARKER-TWO ${"Older narrative that is farther from the first heading. ".repeat(25)}`;
  const implementRequirement =
    "Run configured setup before Pi implement and ordinary follow-up sessions after the existing skip gates and before the first Pi session.";
  const conflictExclusion =
    "This requirement explicitly excludes conflict sessions from the setup boundary crossed on the follow-up review.";
  const requirements = `## Requirements\n\n- Run the repository setup command for implement jobs.\n- Run the same setup for ordinary follow-up jobs.\n- Keep the setup independent of verify with the existing timeout and cleanup.`;
  const scope = `## Scope\n\nApplies to the shared GitHub and Gitea Pi worker path and the conflict helper entry.`;
  const acceptance = `## Acceptance\n\n- Implement sessions run setup before model work.\n- Ordinary follow-up sessions run setup before model work.\n- Conflict sessions stay outside this boundary unless explicitly selected.`;
  const body = [
    backgroundOne,
    backgroundTwo,
    implementRequirement,
    conflictExclusion,
    requirements,
    scope,
    acceptance,
  ].join("\n\n");
  return { title, body };
}

describe("pi working-issue excerpt keeps leading requirements (#1256)", () => {
  test("oversized issue keeps leading implement/follow-up requirement, conflict exclusion, and Acceptance", async () => {
    const { title, body } = buildFiledBody();
    expect(byteLength(body)).toBeGreaterThan(4096);
    const issueAuthor = "alice";
    const api = {
      getIssue: async () => ({
        number: 1235,
        title,
        body,
        state: "open",
        html_url: "https://github.com/jumi-ai/jumi/issues/1235",
        user: { login: issueAuthor },
        updated_at: "2026-12-13T00:00:00Z",
        created_at: "2026-12-12T00:00:00Z",
      }),
    };
    const pr = {
      number: 1236,
      title: "Run configured setup",
      body: "",
      state: "open",
      html_url: "https://github.com/jumi-ai/jumi/pull/1236",
      user: { login: "jumi-ai-jumi[bot]" },
      head: {
        ref: "jumi/issue-1235-run-setup",
        sha: "abc123abc123abc123abc123abc123abc123abcd",
        repo: { full_name: "jumi-ai/jumi" },
      },
      base: { ref: "main", sha: "def456def456def456def456def456def456def4" },
      merged: false,
      created_at: "2026-12-13T00:00:00Z",
      updated_at: "2026-12-13T00:00:00Z",
    };
    const result = await loadPiReviewScope({
      api: api as never,
      owner: "jumi-ai",
      repo: "jumi",
      prNumber: 1236,
      pr: pr as never,
      forgeKind: "github",
      botUsername: "jumi-ai-jumi[bot]",
      deployerTrusted: [issueAuthor],
      defaultBranch: "main",
      prComments: [],
    });
    expect(result.workingIssue).toBe(1235);
    expect(result.addition.length).toBeGreaterThan(0);
    expect(result.addition).toContain("Run configured setup before Pi implement and ordinary follow-up sessions");
    expect(result.addition).toContain("explicitly excludes conflict");
    expect(result.addition).toContain("Ordinary follow-up sessions run setup before model work.");
    expect(result.addition).toContain("[omitted to fit working-issue budget]");
    // Omitted background is marked and the earliest filler is dropped while the
    // paragraphs nearest the first heading are kept in reading order.
    expect(result.addition).not.toContain("BACKGROUND-OMIT-MARKER-ONE");
    const implementIndex = result.addition.indexOf("ordinary follow-up sessions");
    const acceptanceIndex = result.addition.indexOf("Ordinary follow-up sessions run setup");
    expect(implementIndex).toBeGreaterThanOrEqual(0);
    expect(acceptanceIndex).toBeGreaterThan(implementIndex);
    // Measure both serialized UTF-8 limits on the resulting prompt text.
    const workingIssueMatch = result.addition.match(/<working_issue[\s\S]*?<\/working_issue>/);
    expect(workingIssueMatch).not.toBeNull();
    expect(byteLength(workingIssueMatch![0]!)).toBeLessThanOrEqual(4096);
    expect(byteLength(result.addition)).toBeLessThanOrEqual(6144);
  });
});
