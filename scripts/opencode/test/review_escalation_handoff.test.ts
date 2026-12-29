import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { capFailedJobLog, hashText } from "../src/ci.ts";
import { implementFollowUp } from "../src/followup.ts";
import { forgePreset, makeIssueApi, makeReviewApi } from "../src/forge_fake.ts";
import { encodePiFinalRetryMarker } from "../src/pi_final_retry.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import type { BranchProtection, IssueApi, ReviewApi } from "../src/ports.ts";
import { publishReviewResult } from "../src/review.ts";
import { derivePublishedReviewOutcome } from "../src/review_effective.ts";
import { MemoryReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import { processEngineTick } from "../src/server.ts";
import { processWorkerTick } from "../src/worker.ts";
import { probeWorkerMcpServer } from "../src/worker_mcp.ts";
import {
  makeConfig,
  makeFile,
  makeIssue,
  makeIssueJob,
  makeJob,
  makePR,
  makeRepo,
  makeUser,
  makeWorkerConfig,
} from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { frozenGit } from "./harness/git.ts";
import { contextText, type LoopbackStep, makeLoopback } from "./harness/loopback.ts";
import { withTempDirs } from "./harness/temp.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 12;
const PR = 19;
let HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const BOT = "jumi";
const ESCALATION_REASON = "The build needs an upstream fix; pin 2.4.21 or hold. TOKEN-1497-SECRET";
const SECRET_TOKEN = "TOKEN-1497-SECRET";

const CATALOG: PiProfileCatalog = {
  "pi-go-spark": {
    provider: "pi-go-spark",
    model: "loopback-1",
    effort: "high",
    endpoint: "https://opencode.ai/zen/go/v1",
    fundingPool: "go-pool",
    payer: "go-subscription",
    credentialRef: "env:EXAMPLE_GO_KEY",
    scopes: ["public"],
    sku: "contributor",
  },
  "pi-go-ember": {
    provider: "pi-go-ember",
    model: "loopback-1",
    effort: "high",
    endpoint: "https://opencode.ai/zen/go/v1",
    fundingPool: "ember-pool",
    payer: "ember-subscription",
    credentialRef: "env:EXAMPLE_EMBER_KEY",
    scopes: ["public"],
    sku: "contributor",
  },
};

function piDeployment(allowlist: string[] = ["pi-go-spark"]) {
  return { mode: "pi" as const, catalog: CATALOG, allowlist };
}

let restoreUnsandboxed: (() => void) | undefined;
afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});

function ensureUnsandboxed(): void {
  if (!restoreUnsandboxed) restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
}

function git(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  return proc.stdout.toString().trim();
}

async function seedBare(bare: string, seed: string): Promise<string> {
  await mkdir(seed, { recursive: true });
  git(seed, ["init", "-q"]);
  git(seed, ["config", "user.email", "test@example.com"]);
  git(seed, ["config", "user.name", "test"]);
  await writeFile(join(seed, "a.txt"), "base\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "base"]);
  git(seed, ["branch", "-M", "main"]);
  git(seed, ["checkout", "-qb", "feature"]);
  await writeFile(join(seed, "a.txt"), "head\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "head"]);
  const head = git(seed, ["rev-parse", "HEAD"]);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
  return head;
}

function pullFor(forge: "github" | "gitea", headSha = HEAD, prNumber = PR, issueNumber = ISSUE) {
  const host = forge === "github" ? "github.example" : "gitea.kirmanak.stream";
  const repo = makeRepo({
    owner: makeUser({ login: OWNER }),
    name: REPO,
    full_name: `${OWNER}/${REPO}`,
    html_url: `https://${host}/${OWNER}/${REPO}`,
    clone_url: `https://${host}/${OWNER}/${REPO}.git`,
    private: false,
    default_branch: "main",
  });
  return makePR({
    number: prNumber,
    title: "Fix the thing",
    body: `Fixes #${issueNumber}`,
    user: makeUser({ login: BOT }),
    html_url: `https://${host}/${OWNER}/${REPO}/${forge === "github" ? "pull" : "pulls"}/${prNumber}`,
    head: {
      label: `${OWNER}:feature`,
      ref: forge === "github" ? "jumi/issue-12-fix-the-thing" : "jumi/issue-12-fix-the-thing",
      sha: headSha,
      repo,
      repo_id: 7,
    },
    base: { label: `${OWNER}:main`, ref: "main", sha: BASE, repo, repo_id: 7 },
  });
}

function issueFor(forge: "github" | "gitea", issueNumber = ISSUE) {
  const host = forge === "github" ? "github.example" : "gitea.kirmanak.stream";
  return makeIssue({
    number: issueNumber,
    title: "Fix the thing",
    body: "Please fix it.",
    html_url: `https://${host}/${OWNER}/${REPO}/issues/${issueNumber}`,
    user: makeUser({ login: "alice" }),
  });
}

function redStatus(forge: "github" | "gitea") {
  const id = 1;
  return {
    id,
    context: "build",
    state: "failure",
    status: "failure",
    description: "build failed",
    target_url: `https://${forge}.example/${OWNER}/${REPO}/actions/runs/1/jobs/9`,
  };
}

function statusRow(forge: "github" | "gitea", id: number, context: string, state: "failure" | "success" | "pending") {
  return {
    id,
    context,
    state,
    status: state,
    description: `${context} ${state}`,
    target_url: `https://${forge}.example/${OWNER}/${REPO}/actions/runs/1/jobs/${id}`,
  };
}

function workerApi(
  forge: "github" | "gitea",
  opts: {
    headSha?: string;
    comments?: Array<{ id: number; body: string; user: { login: string }; created_at: string; updated_at: string }>;
    reviews?: unknown[];
    statusState?: "failure" | "success";
    pendingSibling?: boolean;
    prNumber?: number;
    issueNumber?: number;
    statusRows?: ReturnType<typeof statusRow>[];
    rerunActionJob?: (owner: string, repo: string, jobId: number, runId?: number) => Promise<void>;
    getBranch?: (owner: string, repo: string, branch: string) => Promise<BranchProtection>;
  } = {}
) {
  const headSha = opts.headSha ?? HEAD;
  const prNumber = opts.prNumber ?? PR;
  const issueNumber = opts.issueNumber ?? ISSUE;
  const pr = pullFor(forge, headSha, prNumber, issueNumber);
  const statuses =
    opts.statusRows ??
    (opts.statusState === "success"
      ? []
      : [
          redStatus(forge),
          ...(opts.pendingSibling
            ? [{ id: 2, context: "lint", state: "pending", status: "pending", description: "lint running" }]
            : []),
        ]);
  const posted: string[] = [];
  const api = makeIssueApi({
    capabilities: forgePreset(forge).capabilities,
    getRepo: async () =>
      makeRepo({
        name: REPO,
        full_name: `${OWNER}/${REPO}`,
        html_url: `https://${forge === "github" ? "github.example" : "gitea.kirmanak.stream"}/${OWNER}/${REPO}`,
        clone_url: `https://${forge === "github" ? "github.example" : "gitea.kirmanak.stream"}/${OWNER}/${REPO}.git`,
        default_branch: "main",
        owner: makeUser({ login: OWNER }),
        private: false,
      }),
    getIssue: async () => issueFor(forge, issueNumber),
    ...(opts.rerunActionJob ? { rerunActionJob: opts.rerunActionJob } : {}),
    listOpenPulls: async () => [pr],
    getPR: async () => pr,
    listIssueComments: async () => opts.comments ?? [],
    listPullReviews: async () => (opts.reviews ?? []) as never,
    listPullReviewComments: async () => [],
    findStickyIssueComment: async () => undefined,
    createIssueComment: async (_o, _r, _i, body) => {
      posted.push(body);
      return makeComment(body);
    },
    updateIssueComment: async (_o, _r, id, body) => {
      posted.push(body);
      return makeComment(body, id);
    },
    listCommitStatuses: async () => statuses as never,
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
    getActionJobLogs: async () => "##[error] build failed",
    getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
    getRepoFile: async () => ({ found: false as const }),
    ...(opts.getBranch ? { getBranch: opts.getBranch } : {}),
  });
  return Object.assign(api as unknown as IssueApi, { posted });
}

function reviewApi(forge: "github" | "gitea", opts: { headSha?: string; statusState?: "failure" | "success" } = {}) {
  const headSha = opts.headSha ?? HEAD;
  const pr = pullFor(forge, headSha);
  const statuses: Array<{ sha: string; state: string; description?: string; context?: string }> = [];
  const reviews: unknown[] = [];
  const comments: string[] = [];
  const statusList =
    opts.statusState === "success"
      ? [{ id: 1, context: "build", state: "success", status: "success", description: "build passed" }]
      : [redStatus(forge)];
  const api = makeReviewApi({
    capabilities: forgePreset(forge).capabilities,
    getRepo: async () =>
      makeRepo({
        name: REPO,
        full_name: `${OWNER}/${REPO}`,
        html_url: `https://${forge === "github" ? "github.example" : "gitea.kirmanak.stream"}/${OWNER}/${REPO}`,
        clone_url: `https://${forge === "github" ? "github.example" : "gitea.kirmanak.stream"}/${OWNER}/${REPO}.git`,
        default_branch: "main",
        owner: makeUser({ login: OWNER }),
        private: false,
      }),
    getPR: async () => pr,
    getPRFiles: async () => [{ ...makeFile({ filename: "a.txt" }), patch: "@@ -1 +1 @@\n-base\n+head" }],
    listIssueComments: async () => [],
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
    findStickyIssueComment: async () => undefined,
    createIssueComment: async (_o, _r, _i, body) => {
      comments.push(body);
      return makeComment(body);
    },
    updateIssueComment: async (_o, _r, id, body) => {
      comments.push(body);
      return makeComment(body, id);
    },
    createPullReview: async (_o, _r, _i, review) => {
      reviews.push(review);
      return { id: reviews.length };
    },
    createCommitStatus: async (_o, _r, sha, status) => {
      statuses.push({ sha, state: status.state, description: status.description, context: status.context });
      return status as never;
    },
    listCommitStatuses: async () => statusList as never,
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
    getActionJobLogs: async () => "##[error] build failed",
    getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
    getRepoFile: async () => ({ found: false as const }),
  });
  return { api: api as unknown as ReviewApi, statuses, reviews, comments };
}

function makeComment(body: string, id = 1) {
  return {
    id,
    body,
    user: makeUser({ login: BOT }),
    created_at: "2026-05-23T00:00:00Z",
    updated_at: "2026-05-23T00:00:00Z",
  };
}

async function loopbackSeams(steps: LoopbackStep[] = [], stepsForRoute?: (routeName: string) => LoopbackStep[]) {
  const captured: string[] = [];
  const seams: PiJobSeams = {
    sandboxAvailable: true,
    sessionDepsFor: async (route) => {
      const routeSteps = stepsForRoute ? stepsForRoute(route.name) : steps;
      const { runtime, model } = await makeLoopback(`jumi-escalation-${Math.random()}`, routeSteps, {
        onContext: (context) => {
          captured.push(contextText(context));
        },
      });
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
  };
  return { seams, captured };
}

function cleanGitRunner() {
  return async (args: string[]) => {
    const rest = [...args];
    while (rest[0] === "-c") rest.splice(0, 2);
    if (rest[0] === "rev-parse") return "abc123";
    if (rest[0] === "status") return "";
    if (rest[0] === "rev-list") return "0";
    return "";
  };
}

async function reviewRows(store: MemoryReviewJobStore) {
  return store.rows.filter((row) => row.kind === "review");
}

function pushReviewRow(
  store: MemoryReviewJobStore,
  opts: { prNumber?: number; headSha?: string; delivery?: string; action?: string; id?: number }
) {
  const prNumber = opts.prNumber ?? PR;
  const headSha = opts.headSha ?? HEAD;
  const id = opts.id ?? Math.max(0, ...store.rows.map((row) => row.id)) + 1000;
  const row = {
    id,
    jobKey: `${OWNER}/${REPO}#${prNumber}:${headSha}`,
    kind: "review" as const,
    owner: OWNER,
    repo: REPO,
    prNumber,
    headSha,
    issueNumber: null,
    payload: null,
    delivery:
      opts.delivery ?? (opts.action === "followup-body" ? `followup-body-${prNumber}-${headSha}` : `sync-${id}`),
    state: "queued" as const,
    attempt: 0,
    leasedBy: null,
    leasedUntil: null,
    resultMarkdown: null,
    resultRunner: null,
    resultReason: null,
    error: null,
    pendingStatusAt: null,
    publishedAt: null,
    prUpdatedAt: null,
    cancelRequested: false,
    createdAt: Date.now() - 10_000,
    updatedAt: Date.now() - 10_000,
  };
  store.rows.push(row);
  return row;
}

async function seedClaim(
  store: MemoryReviewJobStore,
  opts: {
    prNumber?: number;
    headSha?: string;
    issueNumber?: number;
    check?: string;
    reason?: string;
    leaseToken?: string;
  } = {}
) {
  const leaseToken = opts.leaseToken ?? "seed-worker";
  const issueNumber = opts.issueNumber ?? ISSUE;
  const prNumber = opts.prNumber ?? PR;
  const headSha = opts.headSha ?? HEAD;
  await store.enqueueIssue(
    makeIssueJob({
      delivery: `seed-${leaseToken}-${Math.random()}`,
      owner: OWNER,
      repo: REPO,
      issueNumber,
      prNumber,
      headSha,
      mode: "follow-up",
    })
  );
  const workerRow = await store.lease(leaseToken, 60_000, new Date(), WORKER_JOB_KINDS);
  if (!workerRow) throw new Error("expected seed worker lease");
  const admitted = await store.escalations.admitEscalationReview({
    fence: { jobId: workerRow.id, leasedBy: leaseToken, generation: 0 },
    owner: OWNER,
    repo: REPO,
    prNumber,
    issueNumber,
    headSha,
    check: opts.check ?? "build",
    reason: opts.reason ?? "existing verified claim",
  });
  await store.markPublished(workerRow.id, leaseToken, { state: "skipped", reason: "seeded" });
  return admitted;
}

async function runPiWorkerEscalation(opts: {
  store: MemoryReviewJobStore;
  home: string;
  work: string;
  bare: string;
  steps?: LoopbackStep[];
  api?: IssueApi;
  delivery?: string;
  prNumber?: number;
  issueNumber?: number;
  deployment?: ReturnType<typeof piDeployment>;
  stepsForRoute?: (routeName: string) => LoopbackStep[];
}) {
  ensureUnsandboxed();
  const job = makeIssueJob({
    delivery: opts.delivery ?? `delivery-${Math.random()}`,
    owner: OWNER,
    repo: REPO,
    issueNumber: opts.issueNumber ?? ISSUE,
    prNumber: opts.prNumber ?? PR,
    headSha: HEAD,
    mode: "follow-up",
    trigger: { event: "workflow_job", sender: "workflow_job" },
  });
  await opts.store.enqueueIssue(job);
  const { seams, captured } = await loopbackSeams(opts.steps ?? [], opts.stepsForRoute);
  const config = makeWorkerConfig({
    home: opts.home,
    workdir: opts.work,
    harnessMode: "pi",
    forge: "github",
    giteaUrl: "https://github.example",
    giteaToken: SECRET_TOKEN,
  });
  const api = opts.api ?? workerApi("github");
  const result = await processWorkerTick(
    opts.store,
    config,
    api,
    "worker-1",
    {
      piDeployment: opts.deployment ?? piDeployment(),
      piSeams: {
        ...seams,
        prepareCheckout: async (workdir) => {
          await rm(workdir, { recursive: true, force: true });
          git(process.cwd(), ["clone", "-q", opts.bare, workdir]);
          git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
          return {
            branch: "feature",
            env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
            cleanup: async () => undefined,
          };
        },
      },
    },
    () => undefined
  );
  return { result, captured, api };
}

async function runPiReviewTick(opts: {
  store: MemoryReviewJobStore;
  home: string;
  work: string;
  steps: LoopbackStep[];
  api?: ReturnType<typeof reviewApi>;
  statusState?: "failure" | "success";
}) {
  ensureUnsandboxed();
  const reviewHome = join(opts.work, "pi-review-home");
  await mkdir(reviewHome, { recursive: true });
  const { seams, captured } = await loopbackSeams(opts.steps);
  const config = makeConfig({
    home: reviewHome,
    workdir: opts.work,
    forge: "github",
    giteaUrl: "https://github.example",
    harnessMode: "pi",
  });
  const review = opts.api ?? reviewApi("github", { statusState: opts.statusState });
  const tick = await processEngineTick(
    opts.store,
    config,
    review.api,
    "engine-1",
    {
      piDeployment: piDeployment(),
      piSeams: { ...seams, workdirForReview: opts.work },
      gitRunner: frozenGit(),
      workspacePreparer: async () => undefined,
    },
    () => undefined
  );
  return { tick, captured, review };
}

async function runLegacyWorkerEscalation(opts: {
  store: MemoryReviewJobStore;
  home: string;
  work: string;
  engine: (opts: { workdir: string; workerMcp?: { url: string; token: string }; model?: string }) => Promise<unknown>;
  api?: IssueApi;
  delivery?: string;
  logs?: string[];
  maxWaitMs?: number;
  prNumber?: number;
  issueNumber?: number;
  chain?: Array<{ name: string; type: "opencode"; model: string }>;
}) {
  const job = makeIssueJob({
    delivery: opts.delivery ?? `legacy-${Math.random()}`,
    owner: OWNER,
    repo: REPO,
    issueNumber: opts.issueNumber ?? ISSUE,
    prNumber: opts.prNumber ?? PR,
    headSha: HEAD,
    mode: "follow-up",
    trigger: { event: "workflow_job", sender: "workflow_job" },
  });
  await opts.store.enqueueIssue(job);
  const config = makeWorkerConfig({
    home: opts.home,
    workdir: opts.work,
    forge: "gitea",
    giteaUrl: "https://gitea.kirmanak.stream",
    giteaToken: SECRET_TOKEN,
  });
  const api = opts.api ?? workerApi("gitea");
  const logs = opts.logs ?? [];
  const result = await processWorkerTick(
    opts.store,
    config,
    api,
    "worker-1",
    {
      ...(opts.maxWaitMs !== undefined ? { now: () => opts.maxWaitMs! } : {}),
      followUp: async (shared) =>
        implementFollowUp({
          ...(shared as unknown as Record<string, unknown>),
          ...(opts.chain ? { chain: opts.chain } : {}),
          gitRunner: cleanGitRunner(),
          heartbeatIntervalMs: 0,
          openCodeRunner: opts.engine as never,
        } as never),
    },
    (m) => logs.push(m)
  );
  return { result, api, logs };
}

async function runLegacyReviewTick(opts: {
  store: MemoryReviewJobStore;
  home: string;
  work: string;
  statusState?: "failure" | "success";
  markdown?: string;
  now?: () => number;
  logs?: string[];
}) {
  const reviewHome = join(opts.work, "legacy-review-home");
  await mkdir(reviewHome, { recursive: true });
  const config = makeConfig({
    home: reviewHome,
    workdir: opts.work,
    forge: "gitea",
    giteaUrl: "https://gitea.kirmanak.stream",
  });
  const review = reviewApi("gitea", { statusState: opts.statusState });
  let modelCalls = 0;
  const prompts: string[] = [];
  const logs = opts.logs ?? [];
  const tick = await processEngineTick(
    opts.store,
    config,
    review.api,
    "engine-1",
    {
      ...(opts.now ? { now: opts.now } : {}),
      gitRunner: frozenGit({ head: HEAD }),
      workspacePreparer: async () => undefined,
      verdictContract: "legacy" as const,
      openCodeRunner: async (engineOpts) => {
        modelCalls++;
        prompts.push(await Bun.file(join(engineOpts.workdir, "JUMI_TASK.md")).text());
        await writeFile(
          join(engineOpts.workdir, "JUMI_REVIEW.md"),
          opts.markdown ??
            "a.txt:1: ❓ maintainer: should this upstream failure be pinned or held?\n<!-- jumi-check: success -->"
        );
        return { status: "ok" };
      },
    },
    (m) => logs.push(m)
  );
  return { tick, review, modelCalls, logs, prompts };
}

async function laterFollowUpTicks(store: MemoryReviewJobStore, home: string, work: string) {
  const job = makeIssueJob({
    delivery: "later-follow-up-1",
    owner: OWNER,
    repo: REPO,
    issueNumber: ISSUE,
    prNumber: PR,
    headSha: HEAD,
    mode: "follow-up",
    trigger: { event: "workflow_job", sender: "workflow_job" },
  });
  await store.enqueueIssue(job);
  let modelCalls = 0;
  const config = makeWorkerConfig({
    home,
    workdir: work,
    harnessMode: "pi",
    forge: "github",
    giteaUrl: "https://github.example",
  });
  const result = await processWorkerTick(
    store,
    config,
    workerApi("github"),
    "worker-2",
    {
      piDeployment: piDeployment(),
      piSeams: {
        sandboxAvailable: true,
        sessionDepsFor: async () => {
          modelCalls++;
          const { runtime, model } = await makeLoopback("jumi-later-followup", [{ text: "done" }]);
          return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
        },
        prepareCheckout: async () => {
          throw new Error("no checkout expected for covered CI");
        },
      },
    },
    () => undefined
  );
  return { result, modelCalls };
}

async function runLegacyReviewSkipRow(store: MemoryReviewJobStore, _home: string, work: string, reviewRowId: number) {
  const logs: string[] = [];
  let modelCalls = 0;
  const reviewHome = join(work, "legacy-skip-home");
  await mkdir(reviewHome, { recursive: true });
  const config = makeConfig({
    home: reviewHome,
    workdir: work,
    forge: "gitea",
    giteaUrl: "https://gitea.kirmanak.stream",
  });
  const review = reviewApi("gitea");
  const tick = await processEngineTick(
    store,
    config,
    review.api,
    "engine-skip",
    {
      gitRunner: frozenGit({ head: HEAD }),
      workspacePreparer: async () => undefined,
      verdictContract: "legacy" as const,
      openCodeRunner: async (engineOpts) => {
        modelCalls++;
        await writeFile(join(engineOpts.workdir, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
        return { status: "ok" };
      },
    },
    (m) => logs.push(m)
  );
  return {
    tick,
    modelCalls,
    logs,
    review,
    row: store.rows.find((row) => row.id === reviewRowId),
  };
}

describe("durable escalation handoff (issue #1497)", () => {
  test("github Pi: escalate plus no_changes admits one review, reason reaches model, hold retains coverage", async () => {
    await withTempDirs(
      ["jumi-esc-pi-home-", "jumi-esc-pi-work-", "jumi-esc-pi-bare-", "jumi-esc-pi-seed-"],
      async (home, work, bare, seed) => {
        const store = new MemoryReviewJobStore();
        HEAD = await seedBare(bare!, seed!);
        await runPiWorkerEscalation({
          store,
          home: home!,
          work: work!,
          bare: bare!,
          steps: [
            {
              tool: "jumi_escalate",
              args: { check: "build", reason: ESCALATION_REASON },
            },
            { tool: "jumi_no_changes", args: { reason: "No safe fix in this repository." } },
          ],
        });
        const rows = await reviewRows(store);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.delivery).toBe(`followup-body-${PR}-${HEAD}`);
        expect(rows[0]?.state).toBe("queued");
        const coverage = await store.escalations.listCoverage({
          owner: OWNER,
          repo: REPO,
          prNumber: PR,
          headSha: HEAD,
        });
        expect(coverage).toHaveLength(1);
        expect(coverage[0]?.check).toBe("build");
        expect(coverage[0]?.reason).toContain("***");
        expect(coverage[0]?.reason).not.toContain(SECRET_TOKEN);

        const review = await runPiReviewTick({
          store,
          home: home!,
          work: work!,
          steps: [
            {
              tool: "jumi_add_finding",
              args: {
                path: "a.txt",
                line: 1,
                severity: "question",
                title: "maintainer choice",
                body: "Pin or hold the upstream failure?",
                needs_maintainer: true,
              },
            },
            { tool: "jumi_set_verdict", args: { state: "success" } },
          ],
        });
        expect(review.tick).toBe("processed");
        expect(review.captured.length).toBeGreaterThan(0);
        expect(review.captured[0]).toContain("build");
        expect(review.captured[0]).toContain("***");
        expect(review.captured[0]).not.toContain(SECRET_TOKEN);
        expect(review.review.statuses.at(-1)).toMatchObject({
          state: "pending",
          description: "waiting on maintainer: 1 question",
        });
        expect(review.review.reviews.length).toBeGreaterThan(0);
        expect(JSON.stringify(review.review.reviews)).toContain("❓ maintainer:");
        // The accepted pending maintainer hold keeps coverage after the review
        // row is terminal.
        const held = await store.escalations.listCoverage({
          owner: OWNER,
          repo: REPO,
          prNumber: PR,
          headSha: HEAD,
        });
        expect(held).toHaveLength(1);
        expect(held[0]?.state).toBe("held");

        const later = await laterFollowUpTicks(store, home!, work!);
        expect(later.modelCalls).toBe(0);
        expect(later.result).toBe("processed");
      }
    );
  });

  test("gitea legacy: first-turn escalate survives no_changes continuation and the review holds coverage", async () => {
    HEAD = "a".repeat(40);
    await withTempDirs(["jumi-esc-leg-home-", "jumi-esc-leg-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      let turn = 0;
      const engine = async (opts: { workdir: string; workerMcp?: { url: string; token: string } }) => {
        turn++;
        const mcp = opts.workerMcp;
        if (!mcp) throw new Error("worker mcp missing");
        if (turn === 1) {
          const out = await probeWorkerMcpServer(mcp.url, mcp.token, "escalate", {
            check: "build",
            reason: ESCALATION_REASON,
          });
          expect(out.ok).toBe(true);
          return { status: "ok" };
        }
        const out = await probeWorkerMcpServer(mcp.url, mcp.token, "no_changes", {
          reason: "The failing check needs an upstream decision.",
        });
        expect(out.ok).toBe(true);
        return { status: "ok" };
      };
      await runLegacyWorkerEscalation({ store, home: home!, work: work!, engine });
      expect(turn).toBe(2);
      const rows = await reviewRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.delivery).toBe(`followup-body-${PR}-${HEAD}`);
      expect(rows[0]?.state).toBe("queued");
      const coverage = await store.escalations.listCoverage({
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        headSha: HEAD,
      });
      expect(coverage).toHaveLength(1);
      expect(coverage[0]?.reason).toContain("***");

      const review = await runLegacyReviewTick({ store, home: home!, work: work! });
      expect(review.tick).toBe("processed");
      expect(review.prompts[0] ?? "").toContain("build");
      expect(review.prompts[0] ?? "").toContain("***");
      expect(review.prompts[0] ?? "").not.toContain(SECRET_TOKEN);
      expect(review.review.statuses.at(-1)).toMatchObject({
        state: "pending",
        description: "waiting on maintainer: 1 question",
      });
      expect(review.review.reviews.length).toBeGreaterThan(0);
      const held = await store.escalations.listCoverage({
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        headSha: HEAD,
      });
      expect(held).toHaveLength(1);
      expect(held[0]?.state).toBe("held");

      const later = await laterFollowUpTicks(store, home!, work!);
      expect(later.modelCalls).toBe(0);
      expect(later.result).toBe("processed");
    });
  });

  test("CI recovers before the hold and fails again on the same head: the held claim still covers", async () => {
    await withTempDirs(
      ["jumi-rec-home-", "jumi-rec-work-", "jumi-rec-bare-", "jumi-rec-seed-"],
      async (home, work, bare, seed) => {
        const store = new MemoryReviewJobStore();
        HEAD = await seedBare(bare!, seed!);
        await runPiWorkerEscalation({
          store,
          home: home!,
          work: work!,
          bare: bare!,
          steps: [
            { tool: "jumi_escalate", args: { check: "build", reason: ESCALATION_REASON } },
            { tool: "jumi_no_changes", args: { reason: "No safe fix." } },
          ],
        });
        const review = await runPiReviewTick({
          store,
          home: home!,
          work: work!,
          statusState: "success",
          steps: [
            {
              tool: "jumi_add_finding",
              args: {
                path: "a.txt",
                line: 1,
                severity: "question",
                title: "maintainer choice",
                body: "Pin or hold?",
                needs_maintainer: true,
              },
            },
            { tool: "jumi_set_verdict", args: { state: "success" } },
          ],
        });
        expect(review.tick).toBe("processed");
        expect(review.review.statuses.at(-1)).toMatchObject({ state: "pending" });
        expect(
          (await store.escalations.listCoverage({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD }))[0]?.state
        ).toBe("held");
        // CI fails again on the same head after the hold: coverage is retained.
        const later = await laterFollowUpTicks(store, home!, work!);
        expect(later.modelCalls).toBe(0);
        expect(later.result).toBe("processed");
      }
    );
  });

  test("red bypass success with no maintainer question publishes failure and leaves fresh work on identical logs", async () => {
    await withTempDirs(
      ["jumi-rej-home-", "jumi-rej-work-", "jumi-rej-bare-", "jumi-rej-seed-"],
      async (home, work, bare, seed) => {
        const store = new MemoryReviewJobStore();
        HEAD = await seedBare(bare!, seed!);
        await runPiWorkerEscalation({
          store,
          home: home!,
          work: work!,
          bare: bare!,
          steps: [
            { tool: "jumi_escalate", args: { check: "build", reason: ESCALATION_REASON } },
            { tool: "jumi_no_changes", args: { reason: "No safe fix." } },
          ],
        });
        const review = await runPiReviewTick({
          store,
          home: home!,
          work: work!,
          steps: [{ tool: "jumi_set_verdict", args: { state: "success" } }],
        });
        expect(review.tick).toBe("processed");
        expect(review.review.statuses.at(-1)).toMatchObject({ state: "failure" });
        expect(review.review.statuses.at(-1)?.description ?? "").toContain("Escalated red-CI claim");
        expect(await store.escalations.listCoverage({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD })).toEqual(
          []
        );
        const fresh = await runPiWorkerEscalation({
          store,
          home: home!,
          work: work!,
          bare: bare!,
          delivery: "fresh-after-reject",
          steps: [{ tool: "jumi_no_changes", args: { reason: "nothing to change" } }],
        });
        expect(fresh.result).toBe("processed");
        expect(fresh.captured.length).toBeGreaterThan(0);
      }
    );
  });

  test("review finishing before worker settlement neither restores released coverage nor marks the check handled", async () => {
    await withTempDirs(
      ["jumi-race-home-", "jumi-race-work-", "jumi-race-bare-", "jumi-race-seed-"],
      async (home, work, bare, seed) => {
        const store = new MemoryReviewJobStore();
        HEAD = await seedBare(bare!, seed!);
        const original = store.escalations.admitEscalationReview.bind(store.escalations);
        let reviewFinished = false;
        store.escalations.admitEscalationReview = async (input) => {
          const admitted = await original(input);
          if (admitted.status === "admitted") {
            const review = await runPiReviewTick({
              store,
              home: home!,
              work: work!,
              steps: [{ tool: "jumi_set_verdict", args: { state: "success" } }],
            });
            expect(review.tick).toBe("processed");
            reviewFinished = true;
          }
          return admitted;
        };
        await runPiWorkerEscalation({
          store,
          home: home!,
          work: work!,
          bare: bare!,
          steps: [
            { tool: "jumi_escalate", args: { check: "build", reason: ESCALATION_REASON } },
            { tool: "jumi_no_changes", args: { reason: "No safe fix." } },
          ],
        });
        expect(reviewFinished).toBe(true);
        expect(await store.escalations.listCoverage({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD })).toEqual(
          []
        );
        const ci = (await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE })).ci as {
          handled?: Array<{ checkName: string }>;
        };
        expect(ci.handled?.some((entry) => entry.checkName === "build") ?? false).toBe(false);
      }
    );
  });

  test("an unrelated feedback round settling while the check is covered does not mark it handled", async () => {
    HEAD = "a".repeat(40);
    await withTempDirs(["jumi-fb-home-", "jumi-fb-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      await seedClaim(store, { check: "build", reason: "covered upstream" });
      const api = workerApi("gitea", {
        comments: [
          {
            ...makeComment("please fix the tests", 55),
            user: makeUser({ login: "alice" }),
          },
        ],
      });
      let turns = 0;
      const result = await runLegacyWorkerEscalation({
        store,
        home: home!,
        work: work!,
        api,
        engine: async (opts) => {
          turns++;
          const out = await probeWorkerMcpServer(opts.workerMcp!.url, opts.workerMcp!.token, "no_changes", {
            reason: "nothing changed",
          });
          expect(out.ok).toBe(true);
          return { status: "ok" };
        },
      });
      expect(result.result).toBe("processed");
      expect(turns).toBe(1);
      const ci = (await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE })).ci as {
        handled?: Array<{ checkName: string }>;
      };
      expect(ci.handled?.some((entry) => entry.checkName === "build") ?? false).toBe(false);
      const coverage = await store.escalations.listCoverage({
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        headSha: HEAD,
      });
      expect(coverage).toHaveLength(1);
      expect(coverage[0]?.state).toBe("active");
    });
  });

  test("an unrelated feedback round settling during pending CI does not mark the covered check handled", async () => {
    HEAD = "a".repeat(40);
    await withTempDirs(["jumi-fb-pending-home-", "jumi-fb-pending-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      await seedClaim(store, { check: "build", reason: "covered upstream" });
      const api = workerApi("gitea", {
        comments: [
          {
            ...makeComment("please fix the tests", 55),
            user: makeUser({ login: "alice" }),
          },
        ],
        pendingSibling: true,
      });
      let turns = 0;
      const result = await runLegacyWorkerEscalation({
        store,
        home: home!,
        work: work!,
        api,
        engine: async (opts) => {
          turns++;
          const out = await probeWorkerMcpServer(opts.workerMcp!.url, opts.workerMcp!.token, "no_changes", {
            reason: "nothing changed",
          });
          expect(out.ok).toBe(true);
          return { status: "ok" };
        },
      });
      expect(result.result).toBe("processed");
      expect(turns).toBe(1);
      const ci = (await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE })).ci as {
        handled?: Array<{ checkName: string }>;
      };
      expect(ci.handled?.some((entry) => entry.checkName === "build") ?? false).toBe(false);
      const coverage = await store.escalations.listCoverage({
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        headSha: HEAD,
      });
      expect(coverage).toHaveLength(1);
      expect(coverage[0]?.state).toBe("active");
    });
  });

  test("a sibling pull's unrelated feedback round settling while another pull's claim covers the check does not mark it handled", async () => {
    HEAD = "a".repeat(40);
    await withTempDirs(["jumi-sib-home-", "jumi-sib-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      const seeded = await seedClaim(store, { prNumber: PR, check: "build", reason: "covered on sibling pull" });
      if (seeded.status !== "admitted") throw new Error("expected admission");
      const api = workerApi("gitea", {
        prNumber: PR + 1,
        comments: [
          {
            ...makeComment("please fix the tests", 55),
            user: makeUser({ login: "alice" }),
          },
        ],
      });
      let turns = 0;
      const result = await runLegacyWorkerEscalation({
        store,
        home: home!,
        work: work!,
        api,
        prNumber: PR + 1,
        engine: async (opts) => {
          turns++;
          const out = await probeWorkerMcpServer(opts.workerMcp!.url, opts.workerMcp!.token, "no_changes", {
            reason: "nothing changed",
          });
          expect(out.ok).toBe(true);
          return { status: "ok" };
        },
      });
      expect(result.result).toBe("processed");
      expect(turns).toBe(1);
      const ci = (await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE })).ci as
        | { handled?: Array<{ checkName: string }> }
        | undefined;
      expect(ci?.handled?.some((entry) => entry.checkName === "build") ?? false).toBe(false);
      const coverage = await store.escalations.listCoverage({
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        headSha: HEAD,
      });
      expect(coverage).toHaveLength(1);
      expect(coverage[0]?.state).toBe("active");

      // Once the claim releases, the covered pull still gets fresh CI work.
      await store.escalations.settleClaim({
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        headSha: HEAD,
        reviewJobId: seeded.reviewJobId,
        outcome: "release",
      });
      let freshTurns = 0;
      const fresh = await runLegacyWorkerEscalation({
        store,
        home: home!,
        work: work!,
        api: workerApi("gitea", { comments: [] }),
        engine: async (opts) => {
          freshTurns++;
          const out = await probeWorkerMcpServer(opts.workerMcp!.url, opts.workerMcp!.token, "no_changes", {
            reason: "nothing changed",
          });
          expect(out.ok).toBe(true);
          return { status: "ok" };
        },
      });
      expect(fresh.result).toBe("processed");
      expect(freshTurns).toBeGreaterThan(0);
    });
  });

  test("a sibling pull's Pi settling round while another pull's claim covers the check does not mark it handled", async () => {
    await withTempDirs(
      ["jumi-sib-pi-home-", "jumi-sib-pi-work-", "jumi-sib-pi-bare-", "jumi-sib-pi-seed-"],
      async (home, work, bare, seed) => {
        const store = new MemoryReviewJobStore();
        HEAD = await seedBare(bare!, seed!);
        const seeded = await seedClaim(store, { prNumber: PR, check: "build", reason: "covered on sibling pull" });
        if (seeded.status !== "admitted") throw new Error("expected admission");
        const api = workerApi("github", {
          prNumber: PR + 1,
          comments: [
            {
              ...makeComment("please fix the tests", 55),
              user: makeUser({ login: "alice" }),
            },
          ],
        });
        const result = await runPiWorkerEscalation({
          store,
          home: home!,
          work: work!,
          bare: bare!,
          api,
          prNumber: PR + 1,
          steps: [{ tool: "jumi_no_changes", args: { reason: "nothing to change" } }],
        });
        expect(result.result).toBe("processed");
        const ci = (await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE })).ci as
          | { handled?: Array<{ checkName: string }> }
          | undefined;
        expect(ci?.handled?.some((entry) => entry.checkName === "build") ?? false).toBe(false);
        const coverage = await store.escalations.listCoverage({
          owner: OWNER,
          repo: REPO,
          prNumber: PR,
          headSha: HEAD,
        });
        expect(coverage).toHaveLength(1);
        expect(coverage[0]?.state).toBe("active");
      }
    );
  });

  const skipScenarios: Array<{
    name: string;
    setup: (store: MemoryReviewJobStore) => Promise<number>;
  }> = [
    {
      name: "ordinary review next to a separate active claim",
      setup: async (store) => {
        const row = pushReviewRow(store, { delivery: "sync-ordinary" });
        await seedClaim(store, { prNumber: PR + 1, check: "build" });
        return row.id;
      },
    },
    {
      name: "body review with no claim",
      setup: async (store) => pushReviewRow(store, { action: "followup-body" }).id,
    },
    {
      name: "body review with the claim on another pull",
      setup: async (store) => {
        const row = pushReviewRow(store, { action: "followup-body" });
        await seedClaim(store, { prNumber: PR + 1, check: "build" });
        return row.id;
      },
    },
    {
      name: "body review with the claim on another head",
      setup: async (store) => {
        await seedClaim(store, { prNumber: PR, headSha: "d".repeat(40), check: "build" });
        const target = pushReviewRow(store, { action: "followup-body" });
        // Lease scans insertion order; put the target row first.
        store.rows.splice(store.rows.indexOf(target), 1);
        store.rows.unshift(target);
        return target.id;
      },
    },
    {
      name: "body review with the claim on another check",
      setup: async (store) => {
        const admitted = await seedClaim(store, { prNumber: PR, headSha: HEAD, check: "lint" });
        if (admitted.status !== "admitted") throw new Error("expected admission");
        return admitted.reviewJobId;
      },
    },
  ];
  for (const scenario of skipScenarios) {
    test(`live red head skips CI failed with zero model calls: ${scenario.name}`, async () => {
      HEAD = "a".repeat(40);
      await withTempDirs(["jumi-skip-home-", "jumi-skip-work-"], async (home, work) => {
        const store = new MemoryReviewJobStore();
        const rowId = await scenario.setup(store);
        const result = await runLegacyReviewSkipRow(store, home!, work!, rowId);
        expect(result.tick).toBe("processed");
        expect(result.modelCalls).toBe(0);
        expect(result.row?.state).toBe("skipped");
        expect(result.row?.resultReason).toBe("CI failed");
        expect(result.logs.some((line) => line.includes("skipped: CI failed"))).toBe(true);
      });
    });
  }

  test("a refused request preserves the occupied slot and existing coverage and runs normal red handling", async () => {
    HEAD = "a".repeat(40);
    await withTempDirs(["jumi-ref-home-", "jumi-ref-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      const ordinary = pushReviewRow(store, { delivery: "sync-occupied" });
      await seedClaim(store, { prNumber: PR + 1, check: "build" });
      let turns = 0;
      const refusedReason = "REFUSED-EVIDENCE-1497 upstream failure";
      const result = await runLegacyWorkerEscalation({
        store,
        home: home!,
        work: work!,
        engine: async (opts) => {
          turns++;
          const mcp = opts.workerMcp!;
          if (turns === 1) {
            const out = await probeWorkerMcpServer(mcp.url, mcp.token, "escalate", {
              check: "build",
              reason: refusedReason,
            });
            expect(out.ok).toBe(true);
            return { status: "ok" };
          }
          const out = await probeWorkerMcpServer(mcp.url, mcp.token, "no_changes", {
            reason: "No safe fix.",
          });
          expect(out.ok).toBe(true);
          return { status: "ok" };
        },
      });
      expect(result.result).toBe("processed");
      expect(turns).toBe(2);
      expect(ordinary.state).toBe("queued");
      expect(ordinary.delivery).toBe("sync-occupied");
      const pull19Reviews = store.rows.filter((row) => row.kind === "review" && row.prNumber === PR);
      expect(pull19Reviews).toHaveLength(1);
      expect(pull19Reviews[0]?.id).toBe(ordinary.id);
      expect(await store.escalations.listCoverage({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD })).toEqual(
        []
      );
      const sibling = await store.escalations.listCoverage({
        owner: OWNER,
        repo: REPO,
        prNumber: PR + 1,
        headSha: HEAD,
      });
      expect(sibling).toHaveLength(1);
      expect(sibling[0]?.state).toBe("active");
      const posted = (result.api as unknown as { posted: string[] }).posted.join("\n");
      expect(posted).not.toContain(refusedReason);
      expect(posted).not.toContain("Escalated failing check");
      expect(result.logs.some((line) => line.includes("refused (ordinary)"))).toBe(true);
    });
  });

  test("changed evidence on a waiting claim is refused while the slot and first claim survive", async () => {
    HEAD = "a".repeat(40);
    const store = new MemoryReviewJobStore();
    const now = Date.now();
    const enqueued = await store.enqueue(
      {
        delivery: `followup-body-${PR}-${HEAD}`,
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        action: "followup-body",
        headSha: HEAD,
        receivedAt: new Date(now).toISOString(),
      },
      { waitUntilMs: now + 60_000, waitMarker: "ci-wait-pending:123", nowMs: now }
    );
    expect(enqueued.queued).toBe(true);
    const waiting = store.rows.find((row) => row.kind === "review")!;
    expect(waiting.error).toBe("ci-wait-pending:123");
    await store.enqueueIssue(
      makeIssueJob({
        delivery: "waiting-worker",
        owner: OWNER,
        repo: REPO,
        issueNumber: ISSUE,
        prNumber: PR,
        headSha: HEAD,
        mode: "follow-up",
      })
    );
    const worker = await store.lease("waiting-worker", 60_000, new Date(now), WORKER_JOB_KINDS);
    if (!worker) throw new Error("expected worker lease");
    const fence = { jobId: worker.id, leasedBy: "waiting-worker", generation: 0 };
    const first = await store.escalations.admitEscalationReview({
      fence,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "first evidence",
      nowMs: now,
    });
    expect(first).toMatchObject({ status: "admitted", reviewJobId: waiting.id, created: false });
    // Re-park the bound row as waiting, then try changed evidence on it.
    waiting.leasedUntil = now + 60_000;
    waiting.error = "ci-wait-pending:123";
    const changed = await store.escalations.admitEscalationReview({
      fence,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "changed evidence",
      nowMs: now,
    });
    expect(changed).toMatchObject({ status: "refused", why: "conflict" });
    expect(waiting.state).toBe("queued");
    expect(waiting.leasedUntil).toBe(now + 60_000);
    expect(waiting.error).toBe("ci-wait-pending:123");
    expect(store.rows.filter((row) => row.kind === "review")).toHaveLength(1);
    const coverage = await store.escalations.listCoverage({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD });
    expect(coverage).toHaveLength(1);
    expect(coverage[0]?.reason).toBe("first evidence");
    const same = await store.escalations.admitEscalationReview({
      fence,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      issueNumber: ISSUE,
      headSha: HEAD,
      check: "build",
      reason: "first evidence",
      nowMs: now,
    });
    expect(same).toMatchObject({ status: "admitted", reviewJobId: waiting.id, idempotent: true });
  });

  test("transient coverage read failures retry review and follow-up without model calls or red skip, then progress", async () => {
    HEAD = "a".repeat(40);
    await withTempDirs(["jumi-cov-home-", "jumi-cov-work-"], async (home, work) => {
      // Review coverage read failure.
      const reviewStore = new MemoryReviewJobStore();
      const admitted = await seedClaim(reviewStore, { check: "build" });
      if (admitted.status !== "admitted") throw new Error("expected admission");
      const origFind = reviewStore.escalations.findAdmittedClaim.bind(reviewStore.escalations);
      let failFind = true;
      reviewStore.escalations.findAdmittedClaim = async (input) => {
        if (failFind) {
          failFind = false;
          throw new Error("transient coverage read failed");
        }
        return origFind(input);
      };
      const base = Date.now();
      const first = await runLegacyReviewTick({
        store: reviewStore,
        home: home!,
        work: work!,
        now: () => base,
      });
      expect(first.tick).toBe("processed");
      expect(first.modelCalls).toBe(0);
      expect(first.logs.some((line) => line.includes("escalation coverage read failed"))).toBe(true);
      const pendingRow = reviewStore.rows.find((row) => row.id === admitted.reviewJobId);
      expect(pendingRow?.state).toBe("queued");
      expect(pendingRow?.error ?? "").toContain("ci-lookup-retry:");
      const second = await runLegacyReviewTick({
        store: reviewStore,
        home: home!,
        work: work!,
        now: () => base + 120_000,
      });
      expect(second.tick).toBe("processed");
      expect(second.modelCalls).toBe(1);
      expect(second.review.statuses.at(-1)).toMatchObject({ state: "pending" });

      // Follow-up snapshot coverage read failure.
      const followStore = new MemoryReviewJobStore();
      await followStore.enqueueIssue(
        makeIssueJob({
          delivery: "coverage-failure-followup",
          owner: OWNER,
          repo: REPO,
          issueNumber: ISSUE,
          prNumber: PR,
          headSha: HEAD,
          mode: "follow-up",
          trigger: { event: "workflow_job", sender: "workflow_job" },
        })
      );
      const origCoverage = followStore.escalations.listCoverage.bind(followStore.escalations);
      let failCoverage = true;
      followStore.escalations.listCoverage = async (input) => {
        if (failCoverage) {
          failCoverage = false;
          throw new Error("transient coverage read failed");
        }
        return origCoverage(input);
      };
      let followModels = 0;
      const followEngine = async (opts: { workdir: string; workerMcp?: { url: string; token: string } }) => {
        followModels++;
        const out = await probeWorkerMcpServer(opts.workerMcp!.url, opts.workerMcp!.token, "no_changes", {
          reason: "nothing changed",
        });
        expect(out.ok).toBe(true);
        return { status: "ok" };
      };
      const config = makeWorkerConfig({
        home: home!,
        workdir: work!,
        forge: "gitea",
        giteaUrl: "https://gitea.kirmanak.stream",
        giteaToken: SECRET_TOKEN,
      });
      const api = workerApi("gitea");
      const followUpTick = async (shared: unknown) =>
        implementFollowUp({
          ...(shared as Record<string, unknown>),
          gitRunner: cleanGitRunner(),
          heartbeatIntervalMs: 0,
          openCodeRunner: followEngine as never,
        } as never);
      const firstFollow = await processWorkerTick(
        followStore,
        config,
        api,
        "worker-1",
        {
          now: () => base,
          followUp: followUpTick,
        },
        () => undefined
      );
      expect(firstFollow).toBe("processed");
      expect(followModels).toBe(0);
      const failedRow = followStore.rows.find((row) => row.kind === "follow-up");
      expect(failedRow?.state).toBe("queued");
      expect(failedRow?.error ?? "").toContain("infra-retry:");
      const secondFollow = await processWorkerTick(
        followStore,
        config,
        api,
        "worker-1",
        {
          now: () => base + 10_000,
          followUp: followUpTick,
        },
        () => undefined
      );
      expect(secondFollow).toBe("processed");
      expect(followModels).toBeGreaterThan(0);
    });
  });

  test("an old escalation with unknown pull identity grants neither bypass nor coverage", async () => {
    HEAD = "a".repeat(40);
    await withTempDirs(["jumi-old-home-", "jumi-old-work-"], async (home, work) => {
      const seedOldLatchEscalation = async (target: MemoryReviewJobStore) => {
        for (const issueNumber of [ISSUE, PR]) {
          await target.skipLatches.put(
            { owner: OWNER, repo: REPO, issueNumber },
            {
              ci: {
                escalations: [{ sha: HEAD, check: "build", reason: "legacy escalation without pull identity" }],
              },
            }
          );
        }
      };
      const store = new MemoryReviewJobStore();
      await seedOldLatchEscalation(store);
      const reviewRow = pushReviewRow(store, { action: "followup-body" });
      const review = await runLegacyReviewSkipRow(store, home!, work!, reviewRow.id);
      expect(review.tick).toBe("processed");
      expect(review.modelCalls).toBe(0);
      expect(review.row?.state).toBe("skipped");
      expect(review.row?.resultReason).toBe("CI failed");
      // Coverage: the old latch entry does not filter the red check from a follow-up.
      const freshStore = new MemoryReviewJobStore();
      await seedOldLatchEscalation(freshStore);
      let turns = 0;
      const fresh = await runLegacyWorkerEscalation({
        store: freshStore,
        home: home!,
        work: work!,
        engine: async (opts) => {
          turns++;
          const out = await probeWorkerMcpServer(opts.workerMcp!.url, opts.workerMcp!.token, "no_changes", {
            reason: "nothing changed",
          });
          expect(out.ok).toBe(true);
          return { status: "ok" };
        },
      });
      expect(fresh.result).toBe("processed");
      expect(turns).toBeGreaterThan(0);
    });
  });

  test("an uncertain admission retry reconciles one review and announces once", async () => {
    await withTempDirs(
      ["jumi-amb-home-", "jumi-amb-work-", "jumi-amb-bare-", "jumi-amb-seed-"],
      async (home, work, bare, seed) => {
        const store = new MemoryReviewJobStore();
        HEAD = await seedBare(bare!, seed!);
        const original = store.escalations.admitEscalationReview.bind(store.escalations);
        let calls = 0;
        store.escalations.admitEscalationReview = async (input) => {
          calls++;
          const admitted = await original(input);
          if (calls === 1) throw new Error("ambiguous admission write");
          return admitted;
        };
        const result = await runPiWorkerEscalation({
          store,
          home: home!,
          work: work!,
          bare: bare!,
          steps: [
            { tool: "jumi_escalate", args: { check: "build", reason: ESCALATION_REASON } },
            { tool: "jumi_no_changes", args: { reason: "No safe fix." } },
          ],
        });
        expect(result.result).toBe("processed");
        expect(calls).toBeGreaterThanOrEqual(2);
        expect(await reviewRows(store)).toHaveLength(1);
        const coverage = await store.escalations.listCoverage({
          owner: OWNER,
          repo: REPO,
          prNumber: PR,
          headSha: HEAD,
        });
        expect(coverage).toHaveLength(1);
        const posted = (result.api as unknown as { posted: string[] }).posted;
        expect(posted.filter((body) => body.includes("Escalated failing check `build`"))).toHaveLength(1);
      }
    );
  });

  test("fence refusal stops the attempt without a claim, review, handled mark or announcement and is never retried", async () => {
    HEAD = "a".repeat(40);
    await withTempDirs(["jumi-fence-home-", "jumi-fence-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      const original = store.escalations.admitEscalationReview.bind(store.escalations);
      let freshGenerationCalled = 0;
      store.escalations.admitEscalationReview = async (input) => {
        freshGenerationCalled++;
        return original(input);
      };
      let turns = 0;
      const result = await runLegacyWorkerEscalation({
        store,
        home: home!,
        work: work!,
        engine: async (opts) => {
          turns++;
          const mcp = opts.workerMcp!;
          if (turns === 1) {
            await store.clearIssueSkipLatch(OWNER, REPO, ISSUE);
            const out = await probeWorkerMcpServer(mcp.url, mcp.token, "escalate", {
              check: "build",
              reason: ESCALATION_REASON,
            });
            expect(out.ok).toBe(true);
            return { status: "ok" };
          }
          const out = await probeWorkerMcpServer(mcp.url, mcp.token, "no_changes", {
            reason: "No safe fix.",
          });
          expect(out.ok).toBe(true);
          return { status: "ok" };
        },
      });
      expect(result.result).toBe("processed");
      expect(freshGenerationCalled).toBe(1);
      const worker = store.rows.find((row) => row.kind === "follow-up");
      expect(worker?.state).toBe("skipped");
      expect(worker?.resultReason).toBe("latch generation changed");
      expect(store.rows.filter((row) => row.kind === "review")).toHaveLength(0);
      expect(await store.escalations.listCoverage({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD })).toEqual(
        []
      );
      const ci = (await store.skipLatches.get({ owner: OWNER, repo: REPO, issueNumber: ISSUE })).ci as {
        handled?: Array<{ checkName: string }>;
      };
      expect(ci.handled?.some((entry) => entry.checkName === "build") ?? false).toBe(false);
      const posted = (result.api as unknown as { posted: string[] }).posted.join("\n");
      expect(posted).not.toContain(ESCALATION_REASON);
      expect(posted).not.toContain("Escalated failing check");
    });
  });

  test("terminal review outcomes release coverage: skip, supersession and cancel", async () => {
    HEAD = "a".repeat(40);
    const skipped = new MemoryReviewJobStore();
    const admitted = await seedClaim(skipped, { check: "build" });
    if (admitted.status !== "admitted") throw new Error("expected admission");
    const leased = await skipped.lease("engine-1", 60_000, new Date(), ["review"]);
    if (!leased) throw new Error("expected review lease");
    expect(leased.id).toBe(admitted.reviewJobId);
    await skipped.markPublished(leased.id, "engine-1", { state: "skipped", reason: "CI failed" });
    expect(await skipped.escalations.listCoverage({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD })).toEqual(
      []
    );

    const superseded = new MemoryReviewJobStore();
    await seedClaim(superseded, { check: "build" });
    await superseded.enqueue(
      makeJob({
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        action: "synchronize",
        headSha: "e".repeat(40),
        delivery: "new-head-review",
      })
    );
    expect(
      await superseded.escalations.listCoverage({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD })
    ).toEqual([]);

    const cancelled = new MemoryReviewJobStore();
    await seedClaim(cancelled, { check: "build" });
    await cancelled.cancelQueuedForPull(OWNER, REPO, PR);
    expect(await cancelled.escalations.listCoverage({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD })).toEqual(
      []
    );

    const cancelledHeld = new MemoryReviewJobStore();
    const heldAdmitted = await seedClaim(cancelledHeld, { check: "build" });
    if (heldAdmitted.status !== "admitted") throw new Error("expected admission");
    await cancelledHeld.escalations.settleClaim({
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      headSha: HEAD,
      reviewJobId: heldAdmitted.reviewJobId,
      outcome: "hold",
    });
    await cancelledHeld.cancelQueuedForPull(OWNER, REPO, PR);
    expect(
      await cancelledHeld.escalations.listCoverage({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD })
    ).toEqual([]);
    const readmitted = await seedClaim(cancelledHeld, { check: "build", leaseToken: "seed-worker-2" });
    expect(readmitted).toMatchObject({ status: "admitted", created: true });
  });

  test("a parked final-retry body-only row with an active claim runs the reviewer on red CI", async () => {
    await withTempDirs(
      ["jumi-fr-home-", "jumi-fr-work-", "jumi-fr-bare-", "jumi-fr-seed-"],
      async (home, work, bare, seed) => {
        const store = new MemoryReviewJobStore();
        HEAD = await seedBare(bare!, seed!);
        git(process.cwd(), ["clone", "-q", bare!, work!]);
        git(work!, ["checkout", "-qB", "feature", "origin/feature"]);
        const reason = "upstream suite broken on base too; pin 2.4.21 or hold";
        const admitted = await seedClaim(store, { check: "build", reason });
        if (admitted.status !== "admitted") throw new Error("expected admission");
        const reviewRow = store.rows.find((row) => row.id === admitted.reviewJobId);
        if (!reviewRow) throw new Error("expected review row");
        expect(reviewRow.delivery).toBe(`followup-body-${PR}-${HEAD}`);
        const now = Date.now();
        const leased = await store.lease("park-engine", 60_000, new Date(now), ["review"]);
        expect(leased?.id).toBe(reviewRow.id);
        const marker = encodePiFinalRetryMarker({
          phase: "pending",
          count: 8,
          firstFailAt: now - 60_000,
          dueAt: now - 1,
          latestAt: now + 60_000,
          status: 503,
          cause: "provider HTTP 503",
        });
        expect(
          await store.requeueInfra(reviewRow.id, "park-engine", 0, marker, new Date(now), null, {
            harnessMode: "pi",
          })
        ).toBe(true);

        // The due gate's own CI read is red on the same head: the row's own
        // admitted claim must let the body-only attempt run instead of deferring
        // or expiring without the reviewer, and the bypass carries the reason.
        const review = reviewApi("github");
        let statusReads = 0;
        review.api.listCommitStatuses = async () => {
          statusReads++;
          return [redStatus("github")] as never;
        };
        const result = await runPiReviewTick({
          store,
          home: home!,
          work: work!,
          api: review,
          steps: [
            {
              tool: "jumi_add_finding",
              args: {
                path: "a.txt",
                line: 1,
                severity: "question",
                title: "maintainer choice",
                body: "Pin or hold the upstream failure?",
                needs_maintainer: true,
              },
            },
            { tool: "jumi_set_verdict", args: { state: "success" } },
          ],
        });
        expect(result.tick).toBe("processed");
        expect(statusReads).toBeGreaterThan(1);
        expect(result.captured.length).toBeGreaterThan(0);
        expect(result.captured[0]).toContain("build");
        expect(result.captured[0]).toContain(reason);
        expect(review.statuses.at(-1)).toMatchObject({
          state: "pending",
          description: "waiting on maintainer: 1 question",
        });
        expect(store.rows.find((row) => row.id === reviewRow.id)?.state).toBe("succeeded");
        const held = await store.escalations.listCoverage({
          owner: OWNER,
          repo: REPO,
          prNumber: PR,
          headSha: HEAD,
        });
        expect(held).toHaveLength(1);
        expect(held[0]?.state).toBe("held");
      }
    );
  });

  test("live and recovered publication agree on pending-hold retention and failure release", async () => {
    HEAD = "a".repeat(40);
    const questionMarkdown =
      "a.txt:1: ❓ maintainer: should this upstream failure be pinned or held?\n<!-- jumi-check: success; 1 maintainer question -->";
    const bugMarkdown = "a.txt:1: 🔴 bug: null deref. Guard it.\n<!-- jumi-check: failure; 1 blocking -->";
    const policy = {
      blockingQuestionAuthors: [],
      risksBlock: true,
      maintainerQuestionsHoldEnabled: true,
      suggestionCap: 5,
    };
    const pendingOutcome = derivePublishedReviewOutcome({ markdown: questionMarkdown, policy });
    const failureOutcome = derivePublishedReviewOutcome({ markdown: bugMarkdown, policy });
    if (!pendingOutcome || !failureOutcome) throw new Error("expected derived outcomes");

    const liveGuard = new MemoryReviewJobStore();
    const liveAdmitted = await seedClaim(liveGuard, { check: "build" });
    if (liveAdmitted.status !== "admitted") throw new Error("expected admission");
    const liveApi = reviewApi("gitea");
    await publishReviewResult({
      api: liveApi.api,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      expectedHeadSha: HEAD,
      botUsername: BOT,
      resultMarkdown: questionMarkdown,
      escalationClaims: liveGuard.escalations,
      reviewJobId: liveAdmitted.reviewJobId,
      skipLatches: liveGuard.skipLatches,
    });
    expect(liveApi.statuses.at(-1)).toMatchObject({ state: "pending" });
    expect(
      (await liveGuard.escalations.listCoverage({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD }))[0]?.state
    ).toBe("held");

    const recoveredGuard = new MemoryReviewJobStore();
    const recoveredAdmitted = await seedClaim(recoveredGuard, { check: "build" });
    if (recoveredAdmitted.status !== "admitted") throw new Error("expected admission");
    const recoveredApi = reviewApi("gitea");
    await publishReviewResult({
      api: recoveredApi.api,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      expectedHeadSha: HEAD,
      botUsername: BOT,
      resultMarkdown: questionMarkdown,
      savedOutcome: pendingOutcome,
      escalationClaims: recoveredGuard.escalations,
      reviewJobId: recoveredAdmitted.reviewJobId,
      skipLatches: recoveredGuard.skipLatches,
    });
    expect(recoveredApi.statuses.at(-1)).toMatchObject({ state: "pending" });
    expect(
      (
        await recoveredGuard.escalations.listCoverage({
          owner: OWNER,
          repo: REPO,
          prNumber: PR,
          headSha: HEAD,
        })
      )[0]?.state
    ).toBe("held");

    for (const mode of ["live", "recovered"] as const) {
      const store = new MemoryReviewJobStore();
      const admitted = await seedClaim(store, { check: "build" });
      if (admitted.status !== "admitted") throw new Error("expected admission");
      const api = reviewApi("gitea");
      await publishReviewResult({
        api: api.api,
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        expectedHeadSha: HEAD,
        botUsername: BOT,
        resultMarkdown: bugMarkdown,
        ...(mode === "recovered" ? { savedOutcome: failureOutcome } : {}),
        escalationClaims: store.escalations,
        reviewJobId: admitted.reviewJobId,
        skipLatches: store.skipLatches,
      });
      expect(api.statuses.at(-1)).toMatchObject({ state: "failure" });
      expect(await store.escalations.listCoverage({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD })).toEqual(
        []
      );
    }
  });
});

describe("follow-up escalation check name validation (issue #1498)", () => {
  const FAIL = "Plan / gate (pull_request)";
  const WRONG = `${FAIL} — Chart assert (ci/assert.sh)`;
  const PASSING = "lint / build (pull_request)";
  const HANDLED = "already handled check";
  const REASON = "The chart gate needs an upstream chart fix; pin or hold. Options are in the pull body.";

  function freshComment() {
    return {
      ...makeComment("please look at the failing chart gate", 55),
      user: makeUser({ login: "alice" }),
    };
  }

  async function seedHandled(store: MemoryReviewJobStore, checkName: string, sha: string) {
    await store.skipLatches.put(
      { owner: OWNER, repo: REPO, issueNumber: 12 },
      {
        ci: {
          prNumber: 12,
          handled: [
            {
              sha: sha.toLowerCase(),
              checkName,
              logHash: hashText(capFailedJobLog("##[error] build failed")),
            },
          ],
          updatedAt: new Date().toISOString(),
        },
      }
    );
  }

  function coverageAt(store: MemoryReviewJobStore, prNumber = 12) {
    return store.escalations.listCoverage({ owner: OWNER, repo: REPO, prNumber, headSha: HEAD });
  }

  test("legacy: a wrong name errors with the exact heading name, then the exact name escalates without a rerun", async () => {
    HEAD = "a".repeat(40);
    await withTempDirs(["jumi-name-leg-home-", "jumi-name-leg-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      const reruns: number[] = [];
      const logs: string[] = [];
      const results: Array<{ ok: boolean; text: string }> = [];
      const api = workerApi("gitea", {
        issueNumber: 12,
        prNumber: 12,
        statusRows: [statusRow("gitea", 1, FAIL, "failure"), statusRow("gitea", 2, PASSING, "success")],
        rerunActionJob: async (_owner, _repo, jobId) => void reruns.push(jobId),
      });
      const result = await runLegacyWorkerEscalation({
        store,
        home: home!,
        work: work!,
        issueNumber: 12,
        prNumber: 12,
        api,
        logs,
        engine: async (opts) => {
          const mcp = opts.workerMcp!;
          const wrong = await probeWorkerMcpServer(mcp.url, mcp.token, "escalate", { check: WRONG, reason: REASON });
          results.push(wrong);
          const exact = await probeWorkerMcpServer(mcp.url, mcp.token, "escalate", { check: FAIL, reason: REASON });
          results.push(exact);
          const noChanges = await probeWorkerMcpServer(mcp.url, mcp.token, "no_changes", {
            reason: "The chart gate fails upstream; the maintainer should decide.",
          });
          expect(noChanges.ok).toBe(true);
          return { status: "ok" };
        },
      });
      expect(result.result).toBe("processed");
      expect(results[0]?.ok).toBe(false);
      expect(results[0]?.text).toContain(FAIL);
      expect(results[0]?.text).toContain("failing step");
      expect(results[0]?.text).toContain("`reason`");
      expect(results[1]?.ok).toBe(true);
      expect(await reviewRows(store)).toHaveLength(1);
      expect((await reviewRows(store))[0]?.delivery).toBe(`followup-body-12-${HEAD}`);
      const coverage = await coverageAt(store);
      expect(coverage).toHaveLength(1);
      expect(coverage[0]?.check).toBe(FAIL);
      expect(reruns).toEqual([]);
      expect(logs.some((line) => line.includes("names no unhandled failure"))).toBe(false);
    });
  });

  test("pi: a wrong name errors with the exact heading name, then the exact name escalates without a rerun", async () => {
    await withTempDirs(
      ["jumi-name-pi-home-", "jumi-name-pi-work-", "jumi-name-pi-bare-", "jumi-name-pi-seed-"],
      async (home, work, bare, seed) => {
        HEAD = await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        const reruns: number[] = [];
        const api = workerApi("github", {
          issueNumber: 12,
          prNumber: 12,
          statusRows: [statusRow("github", 1, FAIL, "failure"), statusRow("github", 2, PASSING, "success")],
          rerunActionJob: async (_owner, _repo, jobId) => void reruns.push(jobId),
        });
        const result = await runPiWorkerEscalation({
          store,
          home: home!,
          work: work!,
          bare: bare!,
          issueNumber: 12,
          prNumber: 12,
          api,
          steps: [
            { tool: "jumi_escalate", args: { check: WRONG, reason: REASON } },
            { tool: "jumi_escalate", args: { check: FAIL, reason: REASON } },
            { tool: "jumi_no_changes", args: { reason: "The chart gate fails upstream; maintainer decides." } },
          ],
        });
        expect(result.result).toBe("processed");
        expect(result.captured.some((text) => text.includes(FAIL) && text.includes("failing step"))).toBe(true);
        expect(await reviewRows(store)).toHaveLength(1);
        expect((await reviewRows(store))[0]?.delivery).toBe(`followup-body-12-${HEAD}`);
        const coverage = await coverageAt(store);
        expect(coverage).toHaveLength(1);
        expect(coverage[0]?.check).toBe(FAIL);
        expect(reruns).toEqual([]);
      }
    );
  });

  test("legacy: wrong name never corrected records no escalation and runs ordinary rerun handling", async () => {
    HEAD = "a".repeat(40);
    await withTempDirs(["jumi-name-wrong-leg-home-", "jumi-name-wrong-leg-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      const reruns: number[] = [];
      let toolResult: { ok: boolean; text: string } | undefined;
      const api = workerApi("gitea", {
        issueNumber: 12,
        prNumber: 12,
        statusRows: [statusRow("gitea", 1, FAIL, "failure")],
        rerunActionJob: async (_owner, _repo, jobId) => void reruns.push(jobId),
      });
      const result = await runLegacyWorkerEscalation({
        store,
        home: home!,
        work: work!,
        issueNumber: 12,
        prNumber: 12,
        api,
        engine: async (opts) => {
          const mcp = opts.workerMcp!;
          toolResult = await probeWorkerMcpServer(mcp.url, mcp.token, "escalate", { check: WRONG, reason: REASON });
          const noChanges = await probeWorkerMcpServer(mcp.url, mcp.token, "no_changes", {
            reason: "The chart gate fails upstream; maintainer decides.",
          });
          expect(noChanges.ok).toBe(true);
          return { status: "ok" };
        },
      });
      expect(result.result).toBe("processed");
      expect(toolResult?.ok).toBe(false);
      expect(toolResult?.text).toContain(FAIL);
      expect(await reviewRows(store)).toHaveLength(0);
      expect(await coverageAt(store)).toEqual([]);
      expect(reruns).toEqual([1]);
    });
  });

  test("pi: wrong name never corrected records no escalation and runs ordinary rerun handling", async () => {
    await withTempDirs(
      ["jumi-name-wrong-pi-home-", "jumi-name-wrong-pi-work-", "jumi-name-wrong-pi-bare-", "jumi-name-wrong-pi-seed-"],
      async (home, work, bare, seed) => {
        HEAD = await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        const reruns: number[] = [];
        const api = workerApi("github", {
          issueNumber: 12,
          prNumber: 12,
          statusRows: [statusRow("github", 1, FAIL, "failure")],
          rerunActionJob: async (_owner, _repo, jobId) => void reruns.push(jobId),
        });
        const result = await runPiWorkerEscalation({
          store,
          home: home!,
          work: work!,
          bare: bare!,
          issueNumber: 12,
          prNumber: 12,
          api,
          steps: [
            { tool: "jumi_escalate", args: { check: WRONG, reason: REASON } },
            { tool: "jumi_no_changes", args: { reason: "The chart gate fails upstream; maintainer decides." } },
          ],
        });
        expect(result.result).toBe("processed");
        expect(result.captured.some((text) => text.includes(FAIL) && text.includes("failing step"))).toBe(true);
        expect(await reviewRows(store)).toHaveLength(0);
        expect(await coverageAt(store)).toEqual([]);
        expect(reruns).toEqual([1]);
      }
    );
  });

  test("legacy: after an accepted escalation a wrong name errors without replacing it", async () => {
    HEAD = "a".repeat(40);
    await withTempDirs(["jumi-name-replace-leg-home-", "jumi-name-replace-leg-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      const results: Array<{ ok: boolean; text: string }> = [];
      const api = workerApi("gitea", {
        issueNumber: 12,
        prNumber: 12,
        statusRows: [statusRow("gitea", 1, FAIL, "failure")],
      });
      const result = await runLegacyWorkerEscalation({
        store,
        home: home!,
        work: work!,
        issueNumber: 12,
        prNumber: 12,
        api,
        engine: async (opts) => {
          const mcp = opts.workerMcp!;
          results.push(await probeWorkerMcpServer(mcp.url, mcp.token, "escalate", { check: FAIL, reason: REASON }));
          results.push(await probeWorkerMcpServer(mcp.url, mcp.token, "escalate", { check: WRONG, reason: REASON }));
          results.push(
            await probeWorkerMcpServer(mcp.url, mcp.token, "no_changes", {
              reason: "The chart gate fails upstream; maintainer decides.",
            })
          );
          return { status: "ok" };
        },
      });
      expect(result.result).toBe("processed");
      expect(results.map((entry) => entry.ok)).toEqual([true, false, true]);
      expect(results[1]?.text).toContain(FAIL);
      expect((await coverageAt(store))[0]?.check).toBe(FAIL);
    });
  });

  test("pi: after an accepted escalation a wrong name errors without replacing it", async () => {
    await withTempDirs(
      [
        "jumi-name-replace-pi-home-",
        "jumi-name-replace-pi-work-",
        "jumi-name-replace-pi-bare-",
        "jumi-name-replace-pi-seed-",
      ],
      async (home, work, bare, seed) => {
        HEAD = await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        const api = workerApi("github", {
          issueNumber: 12,
          prNumber: 12,
          statusRows: [statusRow("github", 1, FAIL, "failure")],
        });
        const result = await runPiWorkerEscalation({
          store,
          home: home!,
          work: work!,
          bare: bare!,
          issueNumber: 12,
          prNumber: 12,
          api,
          steps: [
            { tool: "jumi_escalate", args: { check: FAIL, reason: REASON } },
            { tool: "jumi_escalate", args: { check: WRONG, reason: REASON } },
            { tool: "jumi_no_changes", args: { reason: "The chart gate fails upstream; maintainer decides." } },
          ],
        });
        expect(result.result).toBe("processed");
        expect(result.captured.some((text) => text.includes(FAIL) && text.includes("failing step"))).toBe(true);
        expect((await coverageAt(store))[0]?.check).toBe(FAIL);
      }
    );
  });

  test("legacy: counterexamples are rejected even with one unhandled failing check", async () => {
    HEAD = "a".repeat(40);
    await withTempDirs(["jumi-name-counter-leg-home-", "jumi-name-counter-leg-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      await seedHandled(store, HANDLED, HEAD);
      const reruns: number[] = [];
      const results: Array<{ ok: boolean; text: string }> = [];
      const api = workerApi("gitea", {
        issueNumber: 12,
        prNumber: 12,
        statusRows: [
          statusRow("gitea", 1, FAIL, "failure"),
          statusRow("gitea", 2, PASSING, "success"),
          statusRow("gitea", 3, HANDLED, "failure"),
        ],
        rerunActionJob: async (_owner, _repo, jobId) => void reruns.push(jobId),
      });
      const result = await runLegacyWorkerEscalation({
        store,
        home: home!,
        work: work!,
        issueNumber: 12,
        prNumber: 12,
        api,
        engine: async (opts) => {
          const mcp = opts.workerMcp!;
          for (const wrong of ["gate", "Plan / gate", PASSING, HANDLED, WRONG]) {
            results.push(await probeWorkerMcpServer(mcp.url, mcp.token, "escalate", { check: wrong, reason: REASON }));
          }
          const noChanges = await probeWorkerMcpServer(mcp.url, mcp.token, "no_changes", {
            reason: "The chart gate fails upstream; maintainer decides.",
          });
          expect(noChanges.ok).toBe(true);
          return { status: "ok" };
        },
      });
      expect(result.result).toBe("processed");
      expect(results).toHaveLength(5);
      for (const entry of results) {
        expect(entry.ok).toBe(false);
        expect(entry.text).toContain(FAIL);
        expect(entry.text).toContain("`reason`");
      }
      expect(await reviewRows(store)).toHaveLength(0);
      expect(await coverageAt(store)).toEqual([]);
      expect(reruns).toEqual([1]);
    });
  });

  test("pi: counterexamples are rejected even with one unhandled failing check", async () => {
    await withTempDirs(
      [
        "jumi-name-counter-pi-home-",
        "jumi-name-counter-pi-work-",
        "jumi-name-counter-pi-bare-",
        "jumi-name-counter-pi-seed-",
      ],
      async (home, work, bare, seed) => {
        HEAD = await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await seedHandled(store, HANDLED, HEAD);
        const reruns: number[] = [];
        const api = workerApi("github", {
          issueNumber: 12,
          prNumber: 12,
          statusRows: [
            statusRow("github", 1, FAIL, "failure"),
            statusRow("github", 2, PASSING, "success"),
            statusRow("github", 3, HANDLED, "failure"),
          ],
          rerunActionJob: async (_owner, _repo, jobId) => void reruns.push(jobId),
        });
        const wrongNames = ["gate", "Plan / gate", PASSING, HANDLED, WRONG];
        const result = await runPiWorkerEscalation({
          store,
          home: home!,
          work: work!,
          bare: bare!,
          issueNumber: 12,
          prNumber: 12,
          api,
          steps: [
            ...wrongNames.map((check) => ({ tool: "jumi_escalate", args: { check, reason: REASON } })),
            { tool: "jumi_no_changes", args: { reason: "The chart gate fails upstream; maintainer decides." } },
          ],
        });
        expect(result.result).toBe("processed");
        expect(await reviewRows(store)).toHaveLength(0);
        expect(await coverageAt(store)).toEqual([]);
        expect(reruns).toEqual([1]);
        expect(result.captured.some((text) => text.includes("failing step") && text.includes(FAIL))).toBe(true);
      }
    );
  });

  test("legacy and pi: no failing check returns the no-qualifying-name error", async () => {
    HEAD = "a".repeat(40);
    await withTempDirs(["jumi-name-green-leg-home-", "jumi-name-green-leg-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      let result: { ok: boolean; text: string } | undefined;
      const api = workerApi("gitea", {
        issueNumber: 12,
        prNumber: 12,
        statusRows: [statusRow("gitea", 1, PASSING, "success")],
        comments: [freshComment()],
      });
      const followUp = await runLegacyWorkerEscalation({
        store,
        home: home!,
        work: work!,
        issueNumber: 12,
        prNumber: 12,
        api,
        engine: async (opts) => {
          const mcp = opts.workerMcp!;
          result = await probeWorkerMcpServer(mcp.url, mcp.token, "escalate", { check: FAIL, reason: REASON });
          const noChanges = await probeWorkerMcpServer(mcp.url, mcp.token, "no_changes", {
            reason: "No failing check remains; nothing to change.",
          });
          expect(noChanges.ok).toBe(true);
          return { status: "ok" };
        },
      });
      expect(followUp.result).toBe("processed");
      expect(result?.ok).toBe(false);
      expect(result?.text).toContain("no check name qualifies");
      expect(result?.text).toContain("`reason`");
      expect(await reviewRows(store)).toHaveLength(0);
      expect(await coverageAt(store)).toEqual([]);
    });
    await withTempDirs(
      ["jumi-name-green-pi-home-", "jumi-name-green-pi-work-", "jumi-name-green-pi-bare-", "jumi-name-green-pi-seed-"],
      async (home, work, bare, seed) => {
        HEAD = await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        const api = workerApi("github", {
          issueNumber: 12,
          prNumber: 12,
          statusRows: [statusRow("github", 1, PASSING, "success")],
          comments: [freshComment()],
        });
        const result = await runPiWorkerEscalation({
          store,
          home: home!,
          work: work!,
          bare: bare!,
          issueNumber: 12,
          prNumber: 12,
          api,
          steps: [
            { tool: "jumi_escalate", args: { check: FAIL, reason: REASON } },
            { tool: "jumi_no_changes", args: { reason: "No failing check remains; nothing to change." } },
          ],
        });
        expect(result.result).toBe("processed");
        expect(result.captured.some((text) => text.includes("no check name qualifies"))).toBe(true);
        expect(await reviewRows(store)).toHaveLength(0);
        expect(await coverageAt(store)).toEqual([]);
      }
    );
  });

  test("pending required check: legacy accepts the unhandled failing name while pi rejects every name", async () => {
    HEAD = "a".repeat(40);
    const requiredGate = "Required gate (pull_request)";
    const branch = async () => ({ enableStatusCheck: true, requiredContexts: [requiredGate] });
    await withTempDirs(["jumi-name-pend-leg-home-", "jumi-name-pend-leg-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      let legacyResult: { ok: boolean; text: string } | undefined;
      const api = workerApi("gitea", {
        issueNumber: 12,
        prNumber: 12,
        statusRows: [statusRow("gitea", 1, requiredGate, "pending"), statusRow("gitea", 2, FAIL, "failure")],
        comments: [freshComment()],
        getBranch: branch,
      });
      const followUp = await runLegacyWorkerEscalation({
        store,
        home: home!,
        work: work!,
        issueNumber: 12,
        prNumber: 12,
        api,
        engine: async (opts) => {
          const mcp = opts.workerMcp!;
          legacyResult = await probeWorkerMcpServer(mcp.url, mcp.token, "escalate", { check: FAIL, reason: REASON });
          const noChanges = await probeWorkerMcpServer(mcp.url, mcp.token, "no_changes", {
            reason: "The chart gate fails upstream; maintainer decides.",
          });
          expect(noChanges.ok).toBe(true);
          return { status: "ok" };
        },
      });
      expect(followUp.result).toBe("processed");
      expect(legacyResult?.ok).toBe(true);
      expect((await coverageAt(store))[0]?.check).toBe(FAIL);
    });
    await withTempDirs(
      ["jumi-name-pend-pi-home-", "jumi-name-pend-pi-work-", "jumi-name-pend-pi-bare-", "jumi-name-pend-pi-seed-"],
      async (home, work, bare, seed) => {
        HEAD = await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        const api = workerApi("github", {
          issueNumber: 12,
          prNumber: 12,
          statusRows: [statusRow("github", 1, requiredGate, "pending"), statusRow("github", 2, FAIL, "failure")],
          comments: [freshComment()],
          getBranch: branch,
        });
        const result = await runPiWorkerEscalation({
          store,
          home: home!,
          work: work!,
          bare: bare!,
          issueNumber: 12,
          prNumber: 12,
          api,
          steps: [
            { tool: "jumi_escalate", args: { check: FAIL, reason: REASON } },
            { tool: "jumi_no_changes", args: { reason: "The chart gate fails upstream; maintainer decides." } },
          ],
        });
        expect(result.result).toBe("processed");
        expect(result.captured.some((text) => text.includes("no check name qualifies"))).toBe(true);
        expect(await coverageAt(store)).toEqual([]);
      }
    );
  });

  test("legacy: provider fallback attempt still rejects the wrong name", async () => {
    HEAD = "a".repeat(40);
    await withTempDirs(["jumi-name-hop-leg-home-", "jumi-name-hop-leg-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      const api = workerApi("gitea", {
        issueNumber: 12,
        prNumber: 12,
        statusRows: [statusRow("gitea", 1, FAIL, "failure")],
      });
      let wrong: { ok: boolean; text: string } | undefined;
      const result = await runLegacyWorkerEscalation({
        store,
        home: home!,
        work: work!,
        issueNumber: 12,
        prNumber: 12,
        api,
        chain: [
          { name: "spark", type: "opencode", model: "provider-a/spark" },
          { name: "grok", type: "opencode", model: "provider-b/grok" },
        ],
        engine: async (opts) => {
          if (opts.model === "provider-a/spark") {
            return {
              status: "exit",
              exitCode: 1,
              message: "RESOURCE_EXHAUSTED (code 429): Individual quota reached",
            };
          }
          const mcp = opts.workerMcp!;
          wrong = await probeWorkerMcpServer(mcp.url, mcp.token, "escalate", { check: WRONG, reason: REASON });
          const noChanges = await probeWorkerMcpServer(mcp.url, mcp.token, "no_changes", {
            reason: "The chart gate fails upstream; maintainer decides.",
          });
          expect(noChanges.ok).toBe(true);
          return { status: "ok" };
        },
      });
      expect(result.result).toBe("processed");
      expect(wrong?.ok).toBe(false);
      expect(wrong?.text).toContain(FAIL);
      expect(await coverageAt(store)).toEqual([]);
    });
  });

  test("pi: provider fallback with a fresh result store still rejects the wrong name", async () => {
    await withTempDirs(
      ["jumi-name-hop-pi-home-", "jumi-name-hop-pi-work-", "jumi-name-hop-pi-bare-", "jumi-name-hop-pi-seed-"],
      async (home, work, bare, seed) => {
        HEAD = await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        const api = workerApi("github", {
          issueNumber: 12,
          prNumber: 12,
          statusRows: [statusRow("github", 1, FAIL, "failure")],
        });
        const result = await runPiWorkerEscalation({
          store,
          home: home!,
          work: work!,
          bare: bare!,
          issueNumber: 12,
          prNumber: 12,
          api,
          deployment: piDeployment(["pi-go-spark", "pi-go-ember"]),
          stepsForRoute: (routeName) =>
            routeName === "pi-go-spark"
              ? [
                  {
                    providerError: {
                      status: 400,
                      errorMessage: "Your credit balance is too low to access the Anthropic API",
                    },
                  },
                ]
              : [
                  { tool: "jumi_escalate", args: { check: WRONG, reason: REASON } },
                  { tool: "jumi_no_changes", args: { reason: "The chart gate fails upstream; maintainer decides." } },
                ],
        });
        expect(result.result).toBe("processed");
        expect(result.captured.some((text) => text.includes(FAIL) && text.includes("failing step"))).toBe(true);
        expect(await reviewRows(store)).toHaveLength(0);
        expect(await coverageAt(store)).toEqual([]);
      }
    );
  });

  test("legacy: an accepted check name longer than 200 characters survives the no_changes continuation", async () => {
    HEAD = "a".repeat(40);
    const longName = `${FAIL} / ${"extra-segment-".repeat(20)}tail`;
    expect(longName.length).toBeGreaterThan(200);
    await withTempDirs(["jumi-name-long-leg-home-", "jumi-name-long-leg-work-"], async (home, work) => {
      const store = new MemoryReviewJobStore();
      const logs: string[] = [];
      let turns = 0;
      let continuationError: { ok: boolean; text: string } | undefined;
      const api = workerApi("gitea", {
        issueNumber: 12,
        prNumber: 12,
        statusRows: [statusRow("gitea", 1, longName, "failure")],
      });
      const result = await runLegacyWorkerEscalation({
        store,
        home: home!,
        work: work!,
        issueNumber: 12,
        prNumber: 12,
        api,
        logs,
        engine: async (opts) => {
          turns++;
          const mcp = opts.workerMcp!;
          if (turns === 1) {
            const accepted = await probeWorkerMcpServer(mcp.url, mcp.token, "escalate", {
              check: longName,
              reason: REASON,
            });
            expect(accepted.ok).toBe(true);
            return { status: "ok" };
          }
          continuationError = await probeWorkerMcpServer(mcp.url, mcp.token, "escalate", {
            check: `${longName} — extra step`,
            reason: REASON,
          });
          const noChanges = await probeWorkerMcpServer(mcp.url, mcp.token, "no_changes", {
            reason: "The long check fails upstream; maintainer decides.",
          });
          expect(noChanges.ok).toBe(true);
          return { status: "ok" };
        },
      });
      expect(result.result).toBe("processed");
      expect(turns).toBe(2);
      expect(continuationError?.ok).toBe(false);
      expect(continuationError?.text).toContain(longName);
      expect(logs.some((line) => line.includes("restore failed for escalate"))).toBe(false);
      const rows = await reviewRows(store);
      expect(rows).toHaveLength(1);
      const coverage = await coverageAt(store);
      expect(coverage).toHaveLength(1);
      expect(coverage[0]?.check).toBe(longName);
    });
  });
});
