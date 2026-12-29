import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CI_ABSENT_NOTE } from "../src/ci.ts";
import { forgePreset, makeReviewApi } from "../src/forge_fake.ts";
import { type PiJobSeams, piReviewPrompt, runPiReviewJob } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import type { Check, Pull, PullFile, Repo } from "../src/ports.ts";
import { MemoryReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import { makeIssueJob } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { git } from "./harness/git.ts";
import { contextText, type LoopbackStep, makeLoopback } from "./harness/loopback.ts";

const ZEN = "https://opencode.ai/zen/v1";
const LOG_MARKER = "JOB-LOG-MARKER-1494";
const ESCALATION_REASON = "ESCALATION-REASON-1494: upstream suite broken on base too";

const CATALOG: PiProfileCatalog = {
  "route-a": {
    provider: "alpha",
    model: "loopback-a",
    endpoint: ZEN,
    fundingPool: "pool-a",
    payer: "payer-a",
    credentialRef: "env:FICTIONAL_A",
    scopes: ["public", "private"],
  },
  "route-b": {
    provider: "beta",
    model: "loopback-b",
    endpoint: ZEN,
    fundingPool: "pool-b",
    payer: "payer-b",
    credentialRef: "env:FICTIONAL_B",
    scopes: ["public", "private"],
  },
};

let loopbackSeq = 0;
let restoreUnsandboxed: (() => void) | undefined;
afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});

async function seedRepo(): Promise<{ seed: string; baseSha: string; headSha: string }> {
  const seed = await mkdtemp(join(tmpdir(), "jumi-pi-ci-results-"));
  git(process.cwd(), ["init", "-q", seed]);
  await writeFile(join(seed, "a.txt"), "seed\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "root"]);
  git(seed, ["branch", "-M", "main"]);
  await writeFile(join(seed, "a.txt"), "base\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "base"]);
  const baseSha = git(seed, ["rev-parse", "HEAD"]);
  git(seed, ["checkout", "-qb", "feature", baseSha]);
  await writeFile(join(seed, "a.txt"), "head\n");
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

function pullFixture(forge: "github" | "gitea", headSha: string, baseSha: string): Pull {
  const host = forge === "github" ? "github.example" : "gitea.example";
  const api = forge === "github" ? "pull" : "pulls";
  return {
    number: 1495,
    title: "Change a.txt",
    body: "Body",
    state: "open",
    html_url: `https://${host}/o/r/${api}/1495`,
    user: { login: "alice" },
    head: {
      ref: "feature",
      sha: headSha,
      repo: { full_name: "o/r", clone_url: `https://${host}/o/r.git` },
    },
    base: { ref: "main", sha: baseSha },
    merged: false,
    created_at: "2026-05-23T00:00:00Z",
    updated_at: "2026-05-23T00:00:00Z",
  };
}

const FILES: PullFile[] = [
  {
    filename: "a.txt",
    status: "modified",
    additions: 1,
    deletions: 1,
    changes: 2,
    patch: "@@ -1 +1 @@\n-base\n+head",
  },
];

interface RunCaseOpts {
  forge: "github" | "gitea";
  statuses: Check[];
  requiredContexts?: string[];
  assumeNoCi?: boolean;
  action?: string;
  escalateBuild?: boolean;
  stepsByRoute?: (routeName: string) => LoopbackStep[];
  allowlist?: string[];
}

interface RunCaseResult {
  status: string;
  inputsByRoute: Map<string, string[]>;
  seenRoutes: string[];
  logReads: number;
  headSha: string;
}

async function seedEscalationClaim(headSha: string) {
  const store = new MemoryReviewJobStore();
  await store.enqueueIssue(makeIssueJob({ owner: "o", repo: "r", issueNumber: 1495, prNumber: 1495, headSha }));
  const row = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
  if (!row) throw new Error("expected worker lease");
  const admitted = await store.escalations.admitEscalationReview({
    fence: { jobId: row.id, leasedBy: "worker-1", generation: 0 },
    owner: "o",
    repo: "r",
    prNumber: 1495,
    issueNumber: 1495,
    headSha,
    check: "build",
    reason: ESCALATION_REASON,
  });
  if (admitted.status !== "admitted") throw new Error(`expected admission, got ${admitted.why}`);
  return { escalationClaims: store.escalations, reviewJobId: admitted.reviewJobId };
}

async function runCase(opts: RunCaseOpts): Promise<RunCaseResult> {
  const { seed, baseSha, headSha } = await seedRepo();
  try {
    const escalation = opts.escalateBuild ? await seedEscalationClaim(headSha) : undefined;
    const host = opts.forge === "github" ? "github.example" : "gitea.example";
    const pr = pullFixture(opts.forge, headSha, baseSha);
    const api = makeReviewApi({
      capabilities: forgePreset(opts.forge).capabilities,
      getRepo: async () => repoFixture(host),
      getPR: async () => pr,
      getPRFiles: async () => FILES,
      listCommitStatuses: async () => opts.statuses,
      listCheckRuns: async () => [],
      listActionJobs: async () => [],
      getActionJobLogs: async () => `${LOG_MARKER} failing log tail`,
      getRepoFile: (async () => ({ found: false as const })) as never,
    });
    if (opts.requiredContexts) {
      const required = opts.requiredContexts;
      (api as unknown as { getBranch: unknown }).getBranch = async () => ({
        protected: true,
        enableStatusCheck: true,
        requiredContexts: required,
      });
    }
    const inputsByRoute = new Map<string, string[]>();
    const seenRoutes: string[] = [];
    const seams: PiJobSeams = {
      sandboxAvailable: true,
      workdirForReview: seed,
      sessionDepsFor: async (route) => {
        seenRoutes.push(route.name);
        const steps = opts.stepsByRoute
          ? opts.stepsByRoute(route.name)
          : [{ tool: "jumi_set_verdict", args: { state: "success" } }];
        const { runtime, model } = await makeLoopback(`jumi-pi-ci-results-${++loopbackSeq}`, steps, {
          onContext: (context) => {
            const list = inputsByRoute.get(route.name) ?? [];
            list.push(contextText(context));
            inputsByRoute.set(route.name, list);
          },
        });
        return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
      },
    };
    const result = await runPiReviewJob({
      owner: "o",
      repo: "r",
      prNumber: 1495,
      headSha,
      ...(opts.action ? { action: opts.action } : {}),
      ...(escalation ?? {}),
      ...(opts.assumeNoCi ? { assumeNoCi: true } : {}),
      config: {
        workdir: seed,
        home: seed,
        giteaUrl: `https://${host}`,
        giteaToken: "t",
        botUsername: "jumi",
      },
      api,
      logger: () => undefined,
      deployment: { mode: "pi" as const, catalog: CATALOG, allowlist: opts.allowlist ?? ["route-a"] },
      forgeKind: opts.forge,
      persist: async () => undefined,
      seams,
    });
    return {
      status: result.status,
      inputsByRoute,
      seenRoutes,
      logReads: api.callsTo("getActionJobLogs").length,
      headSha,
    };
  } finally {
    await rm(seed, { recursive: true, force: true });
  }
}

/** First model request captured for a route (the prompt that route was tried with). */
function firstInput(run: RunCaseResult, route = "route-a"): string {
  return run.inputsByRoute.get(route)?.[0] ?? "";
}

function ciBlockOf(input: string): string {
  const start = input.indexOf("<ci_results head=");
  if (start < 0) return "";
  const end = input.indexOf("</ci_results>", start);
  return end < 0 ? input.slice(start) : input.slice(start, end + "</ci_results>".length);
}

/** The four guidance ideas, checked as concepts rather than verbatim sentences. */
function expectCiGuidance(input: string): void {
  expect(/cite the check by name/i.test(input), "cites a check by name").toBe(true);
  expect(/workflow files/i.test(input), "reads workflow files for coverage").toBe(true);
  expect(/do not re-run that suite/i.test(input), "does not rerun a covered suite").toBe(true);
  expect(/non-success conclusion is not coverage/i.test(input), "pending/non-success is not coverage").toBe(true);
  expect(/required="false"[^.\n]*still running|still running[^.\n]*required="false"/i.test(input)).toBe(true);
}

const GREEN_AND_PENDING: Check[] = [
  {
    id: 1,
    context: "build",
    status: "success",
    created_at: "2026-11-08T08:15:00.000Z",
    updated_at: "2026-11-08T08:35:07.000Z",
  },
  { id: 2, context: "docs", status: "pending" },
  { id: 3, context: "jumi/opencode-review", state: "success" },
];

describe("piReviewPrompt ci_results formatting", () => {
  const pr = pullFixture("gitea", "abc123", "def456");

  test("renders the legacy block: escaped, non-success first, capped", () => {
    const checks = [
      { name: "build", conclusion: "success" },
      { name: 'weird "name" <tag>', conclusion: "failure", url: "https://example/?a=1&b=2" },
      ...Array.from({ length: 60 }, (_, i) => ({ name: `job-${i}`, conclusion: "success" })),
    ];
    const prompt = piReviewPrompt(pr, "abc123", FILES, undefined, { headSha: "abc123", checks });
    const block = ciBlockOf(prompt);
    expect(block).toContain('<ci_results head="abc123">');
    expect(block.indexOf("weird")).toBeLessThan(block.indexOf('name="build"'));
    expect(block).toContain('name="weird &quot;name&quot; &lt;tag&gt;" conclusion="failure"');
    expect(block).toContain('url="https://example/?a=1&amp;b=2"');
    expect(block).not.toContain('"name" <tag>');
    expect(block.match(/<check /g)).toHaveLength(50);
    expect(block).toContain("<truncated");
    expectCiGuidance(prompt);
  });

  test("no checks render no block and no guidance, keeping the no-CI note", () => {
    const note = "This repository has no CI checks on this head.";
    const prompt = piReviewPrompt(pr, "abc123", FILES, note, { headSha: "abc123", checks: [] });
    expect(prompt).toContain(note);
    expect(prompt).not.toContain("<ci_results head=");
    expect(prompt).not.toContain("cite the check by name");
  });
});

describe("live Pi review ci_results (jumi#1494)", () => {
  for (const forge of ["github", "gitea"] as const) {
    test(`${forge}: required build green and optional docs pending reach the first model request`, async () => {
      restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      const run = await runCase({ forge, statuses: GREEN_AND_PENDING, requiredContexts: ["build"] });
      expect(run.status).not.toBe("skipped");
      const input = firstInput(run);
      expect(input.length).toBeGreaterThan(0);
      const block = ciBlockOf(input);
      expect(block).toContain(`<ci_results head="${run.headSha}">`);
      expect(block).toContain('name="build" conclusion="success"');
      expect(block).toContain('name="docs" conclusion="pending" required="false"');
      expect(block).not.toContain("jumi/opencode-review");
      expect(block).not.toContain(LOG_MARKER);
      expectCiGuidance(input);
    });

    test(`${forge}: no-CI fallback with an empty recheck runs with the note and no block`, async () => {
      restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      const run = await runCase({ forge, statuses: [], assumeNoCi: true });
      expect(run.status).not.toBe("skipped");
      const input = firstInput(run);
      expect(input).toContain(CI_ABSENT_NOTE);
      expect(input).not.toContain("<ci_results head=");
      expect(input).not.toContain("</ci_results>");
    });

    test(`${forge}: fallback route receives the same ci_results block as the first attempt`, async () => {
      restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      const run = await runCase({
        forge,
        statuses: GREEN_AND_PENDING,
        requiredContexts: ["build"],
        allowlist: ["route-a", "route-b"],
        stepsByRoute: (route) =>
          route === "route-a"
            ? [{ providerError: { status: 503, errorMessage: "Service unavailable: transient 503" } }]
            : [{ tool: "jumi_set_verdict", args: { state: "success" } }],
      });
      expect(run.status).toBe("posted");
      expect(run.seenRoutes).toEqual(["route-a", "route-b"]);
      const first = ciBlockOf(firstInput(run, "route-a"));
      const second = ciBlockOf(firstInput(run, "route-b"));
      expect(first).toContain(`<ci_results head="${run.headSha}">`);
      expect(second).toBe(first);
      expect(second).toContain('name="build" conclusion="success"');
      expect(second).toContain('name="docs" conclusion="pending" required="false"');
    });

    test(`${forge}: escalated followup-body review keeps the note and the failed check's real result`, async () => {
      restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      const run = await runCase({
        forge,
        statuses: [
          {
            id: 1,
            context: "build",
            status: "failure",
            description: "build broke",
            target_url: "https://example.invalid/actions/runs/1/jobs/92860",
          },
          { id: 2, context: "docs", status: "success" },
        ],
        requiredContexts: ["build"],
        action: "followup-body",
        escalateBuild: true,
        stepsByRoute: () => [
          {
            tool: "jumi_add_finding",
            args: {
              path: "a.txt",
              line: 1,
              severity: "risk",
              title: "Escalated build failure",
              body: "The escalated failing check build is still red on this head.",
            },
          },
          { tool: "jumi_set_verdict", args: { state: "failure", reason: "1 risk" } },
        ],
      });
      expect(run.status).not.toBe("skipped");
      const input = firstInput(run);
      expect(input).toContain("The head is red and the follow-up worker escalated failing check `build`");
      expect(input).toContain(ESCALATION_REASON);
      const block = ciBlockOf(input);
      expect(block).toContain(`<ci_results head="${run.headSha}">`);
      expect(block).toContain('name="build" conclusion="failure"');
      expect(block).toContain('name="docs" conclusion="success"');
      // CI inspection still reads the failed job's log; the log text itself
      // never enters the prompt.
      expect(run.logReads).toBeGreaterThan(0);
      expect(input).not.toContain(LOG_MARKER);
      expectCiGuidance(input);
    });
  }
});
