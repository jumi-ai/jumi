import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeReviewApi } from "../src/forge_fake.ts";
import { type PiJobSeams, runPiReviewJob } from "../src/pi_jobs.ts";
import type { Pull, PullFile, Repo, ReviewApi } from "../src/ports.ts";
import { buildPROpenedPrompt, REVIEW_RUBRIC } from "../src/prompt.ts";
import { withEnv } from "./harness/env.ts";
import { git } from "./harness/git.ts";
import { contextText, type LoopbackStep, makeLoopback } from "./harness/loopback.ts";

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

function capturingSeams(steps: LoopbackStep[], captured: { input?: string }, seed: string): PiJobSeams {
  return {
    sandboxAvailable: true,
    sessionDepsFor: async () => {
      const { runtime, model } = await makeLoopback(`jumi-pi-grounding-loopback-${++loopbackSeq}`, steps, {
        onContext: (context) => {
          captured.input = `${captured.input ?? ""}\n${contextText(context)}`;
        },
      });
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
    workdirForReview: seed,
  };
}

/**
 * Concept groups, not verbatim sentences: each Pi-grounding idea can be
 * phrased several ways and still satisfy its group.
 */
const GROUNDING_CONCEPTS: Record<string, RegExp[]> = {
  basis: [
    /violates|puts at risk|at risk/i,
    /requirement|invariant|required test|repository review rule|review rule|adverse outcome/i,
  ],
  wordingOnlyOmission: [/solely/i, /preference|ambiguity/i, /explicitly requested/i],
  otherUses: [/other uses|other callers|another use|other surface/i, /independent/i],
  missingTestStillQualifies: [/missing required test/i, /quot\w+/i],
  missingContext: [/missing|absent|unavailable/i, /infer|no new error|no .*error.*retry/i],
  realTrigger: [/names the source in this deployment/i, /why it can occur/i],
  riskKinds: [/correctness/i, /security/i, /rollout|data[- ]loss/i],
};

function hasConcepts(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.every((pattern) => pattern.test(text));
}

function expectGrounding(text: string): void {
  for (const [name, patterns] of Object.entries(GROUNDING_CONCEPTS)) {
    expect(hasConcepts(text, patterns), `grounding concept ${name}`).toBe(true);
  }
}

async function seedRepo(opts: {
  branch: string;
  reviewMd?: string;
  headFiles: Record<string, string>;
}): Promise<{ seed: string; baseSha: string; headSha: string }> {
  const seed = await mkdtemp(join(tmpdir(), "jumi-pi-grounding-"));
  git(process.cwd(), ["init", "-q", seed]);
  await writeFile(join(seed, "a.txt"), "seed\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "root"]);
  git(seed, ["branch", "-M", "main"]);
  if (opts.reviewMd !== undefined) await writeFile(join(seed, "REVIEW.md"), opts.reviewMd);
  await writeFile(join(seed, "a.txt"), "base\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "base"]);
  const baseSha = git(seed, ["rev-parse", "HEAD"]);
  git(seed, ["checkout", "-qb", opts.branch, baseSha]);
  await mkdir(join(seed, "src"), { recursive: true });
  for (const [name, content] of Object.entries(opts.headFiles)) {
    await writeFile(join(seed, name), content);
  }
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "head"]);
  const headSha = git(seed, ["rev-parse", "HEAD"]);
  return { seed, baseSha, headSha };
}

function repoFixture(host: string): Repo {
  return {
    name: "r",
    full_name: "o/r",
    html_url: `https://${host}/o/r`,
    clone_url: `https://${host}/o/r.git`,
    default_branch: "main",
    owner: { login: "o" },
    private: false,
  };
}

function pullFixture(opts: {
  number: number;
  title: string;
  body: string;
  headRef: string;
  headSha: string;
  baseSha: string;
  host: string;
  api: "pulls" | "pull";
}): Pull {
  return {
    number: opts.number,
    title: opts.title,
    body: opts.body,
    state: "open" as const,
    html_url: `https://${opts.host}/o/r/${opts.api}/${opts.number}`,
    user: { login: "alice" },
    head: {
      ref: opts.headRef,
      sha: opts.headSha,
      repo: { full_name: "o/r", clone_url: `https://${opts.host}/o/r.git` },
    },
    base: { ref: "main", sha: opts.baseSha },
    merged: false,
    created_at: "2026-05-23T00:00:00Z",
    updated_at: "2026-05-23T00:00:00Z",
  };
}

const EXACT_COPY = "Time to stretch and breathe";
const ACCEPTANCE_ITEM = "ACCEPTANCE-1470-ITEM: Add tests/reminder-copy.test.ts covering the exact reminder copy";
const BASE_RULE_MARKER = "BASE-RULE-1470-LAUNCHER";

describe("live Pi review grounding (jumi#1470)", () => {
  test("GitHub: exact-copy PR carries task, acceptance item and base rule with wording-only omission and independent-use guidance", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const reviewMd = [
      "# Review rules",
      "",
      "Display strings shared across surfaces need care on every surface that reads them.",
      "",
      "## src/reminder.ts",
      "",
      `${BASE_RULE_MARKER}: the reminder string is also read as the launcher app label; assess that other use independently from the requested reminder copy itself.`,
      "",
    ].join("\n");
    const { seed, baseSha, headSha } = await seedRepo({
      branch: "jumi/issue-1470-reminder-copy",
      reviewMd,
      headFiles: {
        "src/reminder.ts": `export const REMINDER_COPY = "${EXACT_COPY}";\n`,
        "src/launcher.ts": 'import { REMINDER_COPY } from "./reminder.ts";\nexport const appLabel = REMINDER_COPY;\n',
      },
    });
    try {
      const pr = pullFixture({
        number: 1471,
        title: `Set reminder copy to exactly "${EXACT_COPY}"`,
        body: `Set the reminder copy to exactly "${EXACT_COPY}". The launcher reads the same shared string as its app label.`,
        headRef: "jumi/issue-1470-reminder-copy",
        headSha,
        baseSha,
        host: "github.example",
        api: "pull",
      });
      const files: PullFile[] = [
        {
          filename: "src/reminder.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          changes: 2,
          patch: `@@ -1 +1 @@\n-old copy\n+export const REMINDER_COPY = "${EXACT_COPY}";`,
        },
        {
          filename: "src/launcher.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          changes: 2,
          patch: '@@ -1 +1 @@\n-appLabel = "Old label"\n+appLabel = REMINDER_COPY',
        },
      ];
      const api = makeReviewApi({
        getRepo: async () => repoFixture("github.example"),
        getPR: async () => pr,
        getPRFiles: async () => files,
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
        getIssue: async () => ({
          number: 1470,
          title: "Reminder copy",
          body: [
            "## Requirements",
            "",
            `- Set the reminder copy exactly as requested.`,
            "",
            "## Acceptance",
            "",
            `- ${ACCEPTANCE_ITEM}`,
            "",
          ].join("\n"),
          state: "open",
          html_url: "https://github.example/o/r/issues/1470",
          user: { login: "alice" },
          updated_at: "2026-05-23T00:00:00Z",
          created_at: "2026-05-23T00:00:00Z",
        }),
        getRepoFile: (async (_o: string, _r: string, path: string, ref: string) =>
          path === "REVIEW.md" && ref === baseSha
            ? { found: true as const, content: reviewMd }
            : { found: false as const }) as never,
      }) as unknown as ReviewApi;

      const captured: { input?: string } = {};
      const steps: LoopbackStep[] = [
        {
          tool: "jumi_add_finding",
          args: {
            path: "src/launcher.ts",
            line: 1,
            severity: "risk",
            title: "Launcher inherits the reminder string as its app label",
            body: `${BASE_RULE_MARKER}: the launcher reads the shared REMINDER_COPY as its app label, so users see the full reminder sentence as the app name — a concrete adverse outcome through the launcher caller, independent of the requested reminder copy. Source in this deployment: the changed shared string is read by the launcher on every launch.`,
            proof: { location: "src/launcher.ts:1", excerpt: "appLabel = REMINDER_COPY" },
          },
        },
        {
          tool: "jumi_add_finding",
          args: {
            path: "src/reminder.ts",
            line: 1,
            severity: "risk",
            title: "Missing required acceptance test",
            body: `Missing required test: "${ACCEPTANCE_ITEM}" has no matching change in the whole PR diff; no test exercises the exact reminder copy.`,
            proof: { location: "src/reminder.ts:1", excerpt: `REMINDER_COPY = "${EXACT_COPY}"` },
          },
        },
        { tool: "jumi_set_verdict", args: { state: "failure" } },
      ];
      let publishedMarkdown = "";
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 1471,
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
        seams: capturingSeams(steps, captured, seed),
      });
      expect(result.status).not.toBe("skipped");
      const input = captured.input ?? "";
      expect(input.length).toBeGreaterThan(0);
      // The actual task, supplied acceptance item, matching base rule and
      // the launcher fixture all reach the model together.
      expect(input).toContain(EXACT_COPY);
      expect(input).toContain(ACCEPTANCE_ITEM);
      expect(input).toContain(BASE_RULE_MARKER);
      expect(input).toContain("src/launcher.ts");
      // Grounding concepts are delivered (checked semantically, not verbatim).
      expectGrounding(input);
      expect(input).toContain("needs_maintainer");
      // A demonstrably unmet acceptance item still qualifies: the scripted
      // risks quoting it (and the independent launcher consequence) publish.
      expect(publishedMarkdown).toContain(ACCEPTANCE_ITEM);
      expect(publishedMarkdown).toContain(BASE_RULE_MARKER);
      expect(publishedMarkdown).toContain("jumi-check: failure");
    } finally {
      await rm(seed, { recursive: true, force: true });
    }
  });

  test("Gitea round-three re-review with no body, scope or base rules still receives grounding and shared rules; legacy prompt does not", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const { seed, baseSha, headSha } = await seedRepo({
      branch: "feature",
      headFiles: {
        "src/reminder.ts": `export const REMINDER_COPY = "${EXACT_COPY}";\n`,
      },
    });
    try {
      const pr = pullFixture({
        number: 1472,
        title: "Update reminder copy",
        body: "",
        headRef: "feature",
        headSha,
        baseSha,
        host: "gitea.example",
        api: "pulls",
      });
      const files: PullFile[] = [
        {
          filename: "src/reminder.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          changes: 2,
          patch: `@@ -1 +1 @@\n-old copy\n+export const REMINDER_COPY = "${EXACT_COPY}";`,
        },
      ];
      const api = makeReviewApi({
        getRepo: async () => repoFixture("gitea.example"),
        getPR: async () => pr,
        getPRFiles: async () => files,
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
        getRepoFile: (async () => ({ found: false as const })) as never,
      }) as unknown as ReviewApi;

      const captured: { input?: string } = {};
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 1472,
        headSha,
        config: {
          workdir: seed,
          home: seed,
          giteaUrl: "https://gitea.example",
          giteaToken: "t",
          botUsername: "jumi",
        },
        api,
        logger: () => undefined,
        deployment: piDeployment(),
        forgeKind: "gitea",
        reviewRound: 3,
        persist: async () => undefined,
        seams: capturingSeams([{ tool: "jumi_set_verdict", args: { state: "success" } }], captured, seed),
      });
      expect(result.status).not.toBe("skipped");
      const input = captured.input ?? "";
      expect(input.length).toBeGreaterThan(0);
      // No PR body was supplied.
      expect(input).toContain("PR body:\n\nChanged files");
      // Grounding and the shared real-trigger / proof instructions still arrive.
      expectGrounding(input);
      expect(input).toContain("Proof:");
      // Nothing is attributed to the missing scope or base rules.
      expect(input).not.toContain("<working_issue_scope>");
      expect(input).not.toContain("Repository review instructions (base commit");
      expect(input).not.toContain(BASE_RULE_MARKER);
      expect(input).not.toContain(ACCEPTANCE_ITEM);

      // Harness counterexample: the same PR fixture through legacy prompt
      // assembly receives the ordinary shared rubric without the Pi addition.
      const legacy = buildPROpenedPrompt({
        repo: repoFixture("gitea.example") as never,
        pr: pr as never,
        prFiles: files as never,
      });
      expect(legacy).toContain(REVIEW_RUBRIC);
      expect(legacy).toContain("names the source in this deployment");
      expect(legacy).not.toContain("<pi-review-grounding>");
      for (const name of ["basis", "wordingOnlyOmission", "otherUses", "missingContext"] as const) {
        expect(hasConcepts(legacy, GROUNDING_CONCEPTS[name]!), `legacy lacks Pi concept ${name}`).toBe(false);
      }
    } finally {
      await rm(seed, { recursive: true, force: true });
    }
  });
});
