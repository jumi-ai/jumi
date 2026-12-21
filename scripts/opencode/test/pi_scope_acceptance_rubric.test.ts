import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeReviewApi } from "../src/forge_fake.ts";
import { type PiJobSeams, runPiReviewJob } from "../src/pi_jobs.ts";
import type { ReviewApi } from "../src/ports.ts";
import { withEnv } from "./harness/env.ts";
import { git } from "./harness/git.ts";
import { contextText, makeLoopback } from "./harness/loopback.ts";

const GO_ENDPOINT = "https://opencode.ai/zen/go/v1";

function piDeployment() {
  return {
    mode: "pi" as const,
    catalog: {
      "pi-go-spark": {
        provider: "pi-go-spark",
        model: "loopback-1",
        effort: "high",
        endpoint: GO_ENDPOINT,
        fundingPool: "go-pool",
        payer: "go-subscription",
        credentialRef: "env:EXAMPLE_GO_KEY",
        scopes: ["public"],
        sku: "contributor",
      },
    } as never,
    allowlist: ["pi-go-spark"],
  };
}

let loopbackSeq = 0;

let restoreUnsandboxed: (() => void) | undefined;

afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});

const encoder = new TextEncoder();
function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

describe("pi working-issue acceptance rubric (#1285)", () => {
  test("offline GitHub Pi review checks the visible item and marks the cut Acceptance section", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const VISIBLE_ITEM = "VISIBLE-ITEM-7f3a: Add tests/acceptance-rubric.test.ts covering checkout helper behavior";
    const CUT_MARKER = "CUT-ACCEPTANCE-9e21";
    const seed = await mkdtemp(join(tmpdir(), "jumi-pi-scope-accept-"));
    try {
      git(process.cwd(), ["init", "-q", seed]);
      await writeFile(join(seed, "a.txt"), "seed\n");
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "root"]);
      git(seed, ["branch", "-M", "main"]);
      await writeFile(join(seed, "a.txt"), "base\n");
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "base"]);
      const baseSha = git(seed, ["rev-parse", "HEAD"]);
      git(seed, ["checkout", "-qb", "jumi/issue-1235-acceptance-rubric", baseSha]);
      await writeFile(join(seed, "src-demo.ts"), "x\n");
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "head"]);
      const headSha = git(seed, ["rev-parse", "HEAD"]);

      const scopeFiller = `${"SCOPE-FILLER-abc123 xyz ".repeat(200)}`;
      const issueBody = [
        "## Requirements",
        "",
        `- ${VISIBLE_ITEM}`,
        "- Keep the existing checkout helper behavior for unchanged paths.",
        "",
        "## Scope",
        "",
        scopeFiller,
        "",
        "## Acceptance",
        "",
        `- ${CUT_MARKER}: the later acceptance item falls outside the budget and stays unassessed.`,
        "- A second acceptance item that is also cut.",
        "",
      ].join("\n");
      expect(byteLength(issueBody)).toBeGreaterThan(4096);

      const api = makeReviewApi({
        getRepo: async () => ({
          name: "r",
          full_name: "o/r",
          html_url: "https://github.example/o/r",
          clone_url: "https://github.example/o/r.git",
          default_branch: "main",
          owner: { login: "o" },
          private: false,
        }),
        getPR: async () => ({
          number: 1236,
          title: "Change",
          body: "PR body without Refs.",
          state: "open",
          html_url: "https://github.example/o/r/pull/1236",
          user: { login: "alice" },
          head: {
            ref: "jumi/issue-1235-acceptance-rubric",
            sha: headSha,
            repo: { full_name: "o/r", clone_url: "https://github.example/o/r.git" },
          },
          base: { ref: "main", sha: baseSha },
          merged: false,
          created_at: "2026-05-23T00:00:00Z",
          updated_at: "2026-05-23T00:00:00Z",
        }),
        getPRFiles: async () => [
          {
            filename: "src/demo.ts",
            status: "modified",
            additions: 1,
            deletions: 1,
            changes: 2,
            patch: "@@ -1 +1 @@\n-old\n+new",
          },
        ],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
        getIssue: async () => ({
          number: 1235,
          title: "Acceptance rubric",
          body: issueBody,
          state: "open",
          html_url: "https://github.example/o/r/issues/1235",
          user: { login: "alice" },
          updated_at: "2026-05-23T00:00:00Z",
          created_at: "2026-05-23T00:00:00Z",
        }),
      }) as unknown as ReviewApi;

      const captured: { input?: string } = {};
      const findingBody = `Missing required test: "${VISIBLE_ITEM}" has no matching change in the whole PR diff. src/demo.ts does not exercise that behavior.`;
      const seams: PiJobSeams = {
        sandboxAvailable: true,
        sessionDepsFor: async () => {
          const { runtime, model } = await makeLoopback(
            `jumi-pi-scope-loopback-${++loopbackSeq}`,
            [
              {
                tool: "jumi_add_finding",
                args: {
                  path: "src/demo.ts",
                  line: 1,
                  severity: "risk",
                  title: "Missing acceptance test",
                  body: findingBody,
                },
              },
              { tool: "jumi_set_verdict", args: { state: "failure" } },
            ],
            {
              onContext: (context) => {
                captured.input = contextText(context);
              },
            }
          );
          return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
        },
        workdirForReview: seed,
      };
      let publishedMarkdown = "";
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 1236,
        headSha,
        config: {
          workdir: seed,
          home: seed,
          giteaUrl: "https://github.example",
          giteaToken: "t",
          botUsername: "jumi",
          trustedSenderLogins: ["alice"],
        },
        api,
        logger: () => undefined,
        deployment: piDeployment(),
        forgeKind: "github",
        persist: async (saved) => {
          if (saved.kind === "markdown") publishedMarkdown = saved.markdown;
        },
        seams,
      });
      expect(result.status).not.toBe("skipped");
      const input = captured.input ?? "";
      expect(input.length).toBeGreaterThan(0);
      // Directs Pi to check the visible item against the whole PR.
      expect(input).toContain("Check each supplied");
      expect(input).toContain("whole PR at the reviewed head");
      expect(input).toContain(VISIBLE_ITEM);
      expect(input).toContain("cut alone supplies no finding");
      // Identifies the cut Acceptance section.
      expect(input).toContain("Acceptance");
      expect(input).toContain("Incomplete working-issue sections cut");
      // The later Acceptance item falls outside the budget.
      expect(input).not.toContain(CUT_MARKER);
      // Both serialized limits hold on the input Pi received.
      const issueMatch = input.match(/<working_issue\s[\s\S]*?<\/working_issue>/);
      expect(issueMatch).not.toBeNull();
      expect(byteLength(issueMatch![0]!)).toBeLessThanOrEqual(4096);
      const scopeMatch = input.match(/<working_issue_scope>[\s\S]*?<\/working_issue_scope>/);
      expect(scopeMatch).not.toBeNull();
      expect(byteLength(scopeMatch![0]!)).toBeLessThanOrEqual(6144);
      // The scripted risk quoting the visible item publishes and fails under default policy.
      expect(publishedMarkdown).toContain(VISIBLE_ITEM);
      expect(publishedMarkdown).toContain("jumi-check: failure");
    } finally {
      await rm(seed, { recursive: true, force: true });
    }
  });
});
