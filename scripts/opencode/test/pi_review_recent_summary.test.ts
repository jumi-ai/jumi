import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgePreset, makeReviewApi } from "../src/forge_fake.ts";
import { type PiJobSeams, runPiReviewJob } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { buildPiReviewRecentSummary } from "../src/pi_review_recent.ts";
import type { Comment, Pull, PullFile, PullReview, Repo } from "../src/ports.ts";
import { runGit } from "../src/workspace.ts";
import { withEnv } from "./harness/env.ts";
import { git, gitTestEnv } from "./harness/git.ts";
import { contextText, type LoopbackStep, makeLoopback } from "./harness/loopback.ts";

const GO_ENDPOINT = "https://opencode.ai/zen/go/v1";
const MARKER = "<!-- jumi-review:o/r#1495 -->";

const CATALOG: PiProfileCatalog = {
  "route-a": {
    provider: "alpha",
    model: "loopback-a",
    endpoint: GO_ENDPOINT,
    fundingPool: "pool-a",
    payer: "payer-a",
    credentialRef: "env:FICTIONAL_A",
    scopes: ["public", "private"],
  },
  "route-b": {
    provider: "beta",
    model: "loopback-b",
    endpoint: GO_ENDPOINT,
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

interface SeededRepo {
  dir: string;
  rootSha: string;
  baseTipSha: string;
  reviewedSha: string;
  nextSha: string;
  headSha: string;
  nextSubject: string;
}

function writeFileIn(dir: string, name: string, content: string): Promise<void> {
  return writeFile(join(dir, name), content);
}

async function commitAll(dir: string, name: string, content: string, subject: string): Promise<string> {
  await writeFileIn(dir, name, content);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", subject]);
  return git(dir, ["rev-parse", "HEAD"]);
}

/**
 * Root base -> feature review commit -> one commit changing a pull file ->
 * main advances a base-only file -> feature merges main. `reviewedSha` is the
 * last commit the earlier Jumi review covered.
 */
async function seedReviewRepo(prefix: string): Promise<SeededRepo> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await mkdir(join(dir, "src"), { recursive: true });
  git(process.cwd(), ["init", "-q", dir]);
  await writeFileIn(dir, "src/pr.ts", "one\ntwo\nthree\n");
  await writeFileIn(dir, "src/base-only.ts", "base original\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "root"]);
  const rootSha = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["branch", "-M", "main"]);
  git(dir, ["checkout", "-qb", "feature", rootSha]);
  await writeFileIn(dir, "src/feature.ts", "feature\n");
  await writeFileIn(dir, "src/pr.ts", "one\ntwo\nthree\nreviewed\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "reviewed commit"]);
  const reviewedSha = git(dir, ["rev-parse", "HEAD"]);
  const nextSubject = "edit pr file after review";
  const nextSha = await commitAll(
    dir,
    "src/pr.ts",
    "one\ntwo changed\nthree\nreviewed\nADDED-LINE-1495\nSECOND-ADDED-1495\n",
    nextSubject
  );
  git(dir, ["checkout", "-q", "main"]);
  const baseTipSha = await commitAll(dir, "src/base-only.ts", "base changed on main\n", "advance base only");
  git(dir, ["checkout", "-q", "feature"]);
  git(dir, ["merge", "--no-ff", "-q", "-m", "merge main into feature", "main"]);
  const headSha = git(dir, ["rev-parse", "HEAD"]);
  return { dir, rootSha, baseTipSha, reviewedSha, nextSha, headSha, nextSubject };
}

/** Rewrite feature from the root commit so the old reviewed commit still exists locally but is not an ancestor. */
async function rewriteHistory(dir: string, reviewedSha: string): Promise<string> {
  git(dir, ["branch", "old-reviewed", reviewedSha]);
  git(dir, ["checkout", "-q", "-B", "feature", git(dir, ["rev-list", "--max-parents=0", "HEAD"])]);
  await writeFileIn(dir, "src/pr.ts", "one\ntwo\nrewritten\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "rewritten history commit"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

function reviewComment(sha: string): Comment {
  return {
    id: 50,
    body: `${MARKER}\n### Jumi review\n\nReviewed commit: \`${sha}\`\n\nEARLIER-FINDING-1495\n\n<!-- jumi-check: failure -->`,
    user: { login: "jumi" },
    created_at: "2026-05-23T00:00:00Z",
    updated_at: "2026-05-23T00:00:01Z",
  };
}

function reviewArtifact(sha: string, commitId: string): PullReview {
  const body = `${MARKER}\n### Jumi review\n\nReviewed commit: \`${sha}\`\n\nEARLIER-FINDING-1495\n\n<!-- jumi-check: failure -->`;
  return {
    id: 70,
    body,
    user: { login: "jumi" },
    commit_id: commitId,
    submitted_at: "2026-05-23T00:00:02Z",
  };
}

function repoFixture(forge: "github" | "gitea"): Repo {
  const host = forge === "github" ? "github.example" : "gitea.example";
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
    title: "Change pr file",
    body: "Body",
    state: "open",
    html_url: `https://${host}/o/r/${api}/1495`,
    user: { login: "alice" },
    head: { ref: "feature", sha: headSha, repo: { full_name: "o/r", clone_url: `https://${host}/o/r.git` } },
    base: { ref: "main", sha: baseSha },
    merged: false,
    created_at: "2026-05-23T00:00:00Z",
    updated_at: "2026-05-23T00:00:00Z",
  };
}

const PR_FILES: PullFile[] = [
  {
    filename: "src/pr.ts",
    status: "modified",
    additions: 1,
    deletions: 1,
    changes: 2,
    patch: "@@ -1 +1 @@\n-old\n+new",
  },
  {
    filename: "src/feature.ts",
    status: "added",
    additions: 1,
    deletions: 0,
    changes: 1,
    patch: "@@ -0,0 +1 @@\n+feature",
  },
];

interface RunReviewResult {
  status: string;
  inputsByRoute: Map<string, string[]>;
  seenRoutes: string[];
  publishedBodies: string[];
}

async function runReview(opts: {
  forge: "github" | "gitea";
  dir: string;
  headSha: string;
  baseSha: string;
  prior?: { comments?: Comment[]; reviews?: PullReview[] };
  allowlist?: string[];
  stepsByRoute?: (routeName: string) => LoopbackStep[];
}): Promise<RunReviewResult> {
  const pr = pullFixture(opts.forge, opts.headSha, opts.baseSha);
  const publishedBodies: string[] = [];
  const api = makeReviewApi({
    capabilities: forgePreset(opts.forge).capabilities,
    getRepo: async () => repoFixture(opts.forge),
    getPR: async () => pr,
    getPRFiles: async () => PR_FILES,
    listIssueComments: async () => opts.prior?.comments ?? [],
    listPullReviews: async () => opts.prior?.reviews ?? [],
    listPullReviewComments: async () => [],
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
    getRepoFile: (async () => ({ found: false as const })) as never,
    createPullReview: async (...args) => {
      const review = args[3] as { body?: string } | undefined;
      if (review?.body) publishedBodies.push(review.body);
      return { id: 1 };
    },
  });
  const inputsByRoute = new Map<string, string[]>();
  const seenRoutes: string[] = [];
  const seams: PiJobSeams = {
    sandboxAvailable: true,
    workdirForReview: opts.dir,
    sessionDepsFor: async (route) => {
      seenRoutes.push(route.name);
      const steps = opts.stepsByRoute
        ? opts.stepsByRoute(route.name)
        : [{ tool: "jumi_set_verdict", args: { state: "success" } }];
      const { runtime, model } = await makeLoopback(`jumi-pi-recent-${++loopbackSeq}`, steps, {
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
    headSha: opts.headSha,
    config: {
      workdir: opts.dir,
      home: opts.dir,
      giteaUrl: `https://${opts.forge === "github" ? "github.example" : "gitea.example"}`,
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
    publishedBodies,
  };
}

function firstInput(run: RunReviewResult, route = "route-a"): string {
  return run.inputsByRoute.get(route)?.[0] ?? "";
}

function summaryBlockOf(input: string): string {
  const start = input.indexOf("<changes_since_last_review");
  if (start < 0) return "";
  const end = input.indexOf("</changes_since_last_review>", start);
  return end < 0 ? input.slice(start) : input.slice(start, end + "</changes_since_last_review>".length);
}

describe("live Pi re-review recent changes summary (jumi#1495)", () => {
  for (const forge of ["github", "gitea"] as const) {
    test(`${forge}: earlier review + new PR commit + base merge gets the summary on the model request`, async () => {
      restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      const seeded = await seedReviewRepo(`jumi-pi-recent-${forge}-`);
      try {
        const before = git(seeded.dir, ["rev-parse", "HEAD"]);
        const run = await runReview({
          forge,
          dir: seeded.dir,
          headSha: seeded.headSha,
          baseSha: seeded.baseTipSha,
          prior: { comments: [reviewComment(seeded.reviewedSha)], reviews: [] },
        });
        expect(run.status).not.toBe("skipped");
        expect(run.seenRoutes.length).toBeGreaterThan(0);
        const input = firstInput(run);
        const summary = summaryBlockOf(input);
        expect(summary.length).toBeGreaterThan(0);
        expect(summary).toContain(seeded.reviewedSha);
        expect(summary).toContain(seeded.nextSha);
        expect(summary).toContain(seeded.nextSubject);
        expect(summary).toContain("src/pr.ts");
        expect(summary).toMatch(/src\/pr\.ts[^>]*additions="3"[^>]*deletions="1"/);
        expect(summary).not.toContain("src/base-only.ts");
        expect(summary).not.toContain("@@");
        expect(summary).not.toContain("ADDED-LINE-1495");
        expect(summary).not.toContain("EARLIER-FINDING-1495");
        expect(input).toContain("Changed files (2):");
        expect(input).toContain("src/feature.ts");
        expect(input).toMatch(/whole pull request against its target/i);
        expect(git(seeded.dir, ["rev-parse", "HEAD"])).toBe(before);
      } finally {
        await rm(seeded.dir, { recursive: true, force: true });
      }
    });

    test(`${forge}: rewrite leaves the old reviewed commit local but non-ancestor; model runs without summary`, async () => {
      restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      const seeded = await seedReviewRepo(`jumi-pi-recent-rewrite-${forge}-`);
      try {
        const rewrittenHead = await rewriteHistory(seeded.dir, seeded.reviewedSha);
        expect(git(seeded.dir, ["rev-parse", "old-reviewed"])).toBe(seeded.reviewedSha);
        const run = await runReview({
          forge,
          dir: seeded.dir,
          headSha: rewrittenHead,
          baseSha: seeded.rootSha,
          prior: { comments: [reviewComment(seeded.reviewedSha)], reviews: [] },
        });
        expect(run.status).not.toBe("skipped");
        expect(run.seenRoutes.length).toBeGreaterThan(0);
        const input = firstInput(run);
        expect(summaryBlockOf(input)).toBe("");
        expect(input).not.toContain(seeded.reviewedSha);
        expect(run.publishedBodies.length).toBeGreaterThan(0);
      } finally {
        await rm(seeded.dir, { recursive: true, force: true });
      }
    });

    test(`${forge}: first review has no summary`, async () => {
      restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      const seeded = await seedReviewRepo(`jumi-pi-recent-first-${forge}-`);
      try {
        const run = await runReview({
          forge,
          dir: seeded.dir,
          headSha: seeded.headSha,
          baseSha: seeded.baseTipSha,
        });
        expect(run.status).not.toBe("skipped");
        expect(run.seenRoutes.length).toBeGreaterThan(0);
        const input = firstInput(run);
        expect(summaryBlockOf(input)).toBe("");
        expect(input).not.toContain(seeded.reviewedSha);
      } finally {
        await rm(seeded.dir, { recursive: true, force: true });
      }
    });
  }

  test("every model route receives the same summary", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const seeded = await seedReviewRepo("jumi-pi-recent-routes-");
    try {
      const run = await runReview({
        forge: "github",
        dir: seeded.dir,
        headSha: seeded.headSha,
        baseSha: seeded.baseTipSha,
        prior: { comments: [reviewComment(seeded.reviewedSha)], reviews: [] },
        allowlist: ["route-a", "route-b"],
        stepsByRoute: (route) =>
          route === "route-a"
            ? [{ providerError: { status: 503, errorMessage: "Service unavailable: transient 503" } }]
            : [{ tool: "jumi_set_verdict", args: { state: "success" } }],
      });
      expect(run.status).toBe("posted");
      expect(run.seenRoutes).toEqual(["route-a", "route-b"]);
      const first = summaryBlockOf(firstInput(run, "route-a"));
      const second = summaryBlockOf(firstInput(run, "route-b"));
      expect(first.length).toBeGreaterThan(0);
      expect(second).toBe(first);
    } finally {
      await rm(seeded.dir, { recursive: true, force: true });
    }
  });

  test("pull review body short ID and review commit_id full ID agree", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const seeded = await seedReviewRepo("jumi-pi-recent-review-");
    try {
      const review = reviewArtifact(seeded.reviewedSha.slice(0, 7), seeded.reviewedSha);
      const run = await runReview({
        forge: "github",
        dir: seeded.dir,
        headSha: seeded.headSha,
        baseSha: seeded.baseTipSha,
        prior: { comments: [], reviews: [review] },
      });
      expect(run.status).not.toBe("skipped");
      const summary = summaryBlockOf(firstInput(run));
      expect(summary).toContain(seeded.reviewedSha);
    } finally {
      await rm(seeded.dir, { recursive: true, force: true });
    }
  });
});

describe("Pi recent changes summary builder", () => {
  test("binary files are marked binary, conflicts and non-hex IDs omit the summary, and longer changes stay within 4 KiB", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-pi-recent-unit-"));
    try {
      await mkdir(join(dir, "src"), { recursive: true });
      git(process.cwd(), ["init", "-q", dir]);
      await writeFileIn(dir, "src/a.ts", "a\n");
      await writeFileIn(dir, "src/img.bin", "text initially\n");
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-qm", "base"]);
      const base = git(dir, ["rev-parse", "HEAD"]);
      git(dir, ["checkout", "-qb", "feature"]);
      await writeFileIn(dir, "src/a.ts", "a reviewed\n");
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-qm", "reviewed"]);
      const reviewed = git(dir, ["rev-parse", "HEAD"]);
      await writeFile(join(dir, "src/img.bin"), Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]));
      await writeFileIn(dir, "src/a.ts", 'a changed <tag> & "quoted"\n');
      await writeFileIn(dir, 'src/a"><b.ts', "x\n");
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-qm", 'subject <img src=x onerror=bad> & "quote" INS-1495']);
      const gitRun = (args: string[], opts: { cwd: string; env: Record<string, string | undefined> }) =>
        runGit(args, opts);
      const env = gitTestEnv();
      const comment = (body: string): Comment => ({
        id: 1,
        body: `${body}\n\n<!-- jumi-check: failure -->`,
        user: { login: "jumi" },
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:00Z",
      });
      const marker = "<!-- jumi-review:o/r#1495 -->";
      const baseOpts = {
        botUsername: "jumi",
        marker,
        prFilenames: ["src/a.ts", "src/img.bin", 'src/a"><b.ts'],
        git: gitRun,
        cwd: dir,
        env,
      };

      const ok = await buildPiReviewRecentSummary({
        ...baseOpts,
        comments: [comment(`${marker}\nReviewed commit: \`${reviewed}\``)],
        reviews: [],
      });
      expect(ok).toBeDefined();
      expect(ok ?? "").toContain('binary="true"');
      expect(ok ?? "").toContain("src/img.bin");
      expect(ok ?? "").not.toMatch(/src\/img\.bin[^>]*additions="0"/);
      expect(ok ?? "").toContain("&lt;img src=x onerror=bad&gt;");
      expect(ok ?? "").not.toContain("<img src=x");
      expect(ok ?? "").toContain('name="src/a&quot;&gt;&lt;b.ts"');
      expect(ok ?? "").not.toContain('src/a"><b.ts');

      const conflict = await buildPiReviewRecentSummary({
        ...baseOpts,
        comments: [],
        reviews: [reviewArtifact(reviewed, reviewed)],
      });
      expect(conflict).toBeDefined();
      const conflicting: PullReview = {
        id: 2,
        body: `${marker}\nReviewed commit: \`${reviewed}\``,
        user: { login: "jumi" },
        commit_id: base,
        submitted_at: "2026-05-23T00:00:02Z",
      };
      expect(await buildPiReviewRecentSummary({ ...baseOpts, comments: [], reviews: [conflicting] })).toBeUndefined();
      expect(
        await buildPiReviewRecentSummary({
          ...baseOpts,
          comments: [comment(`${marker}\nReviewed commit: \`not-a-sha\``)],
          reviews: [],
        })
      ).toBeUndefined();

      // Many commits force the 4 KiB cap with a left-out note.
      for (let i = 0; i < 120; i++) {
        await writeFileIn(dir, "src/a.ts", `line ${i}\n`);
        git(dir, ["add", "-A"]);
        git(dir, ["commit", "-qm", `commit ${i} ${"x".repeat(80)}`]);
      }
      const many = git(dir, ["rev-parse", "HEAD"]);
      const capped = await buildPiReviewRecentSummary({
        ...baseOpts,
        comments: [comment(`${marker}\nReviewed commit: \`${reviewed}\``)],
        reviews: [],
      });
      expect(capped).toBeDefined();
      expect(new TextEncoder().encode(capped ?? "").byteLength).toBeLessThanOrEqual(4096);
      expect(capped).toMatch(/left out/i);
      expect(capped ?? "").toContain(many.slice(0, 7));
      expect(many).not.toBe(reviewed);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
