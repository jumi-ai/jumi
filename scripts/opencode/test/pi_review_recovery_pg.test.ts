import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServiceConfig } from "../src/config.ts";
import { settleFollowUpHold } from "../src/hold_settlement.ts";
import { type PiJobSeams, type PiReviewJobOptions, runPiReviewJob } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { publishPiPersistedReview } from "../src/pi_recovery_publish.ts";
import type { Check, Comment, InlineComment, PullFile, PullReview, ReviewApi } from "../src/ports.ts";
import type { PersistReviewResult } from "../src/review.ts";
import { PgReviewJobStore, type ReviewJobRecord } from "../src/review_jobs.ts";
import { reclaimExpiredJobs } from "../src/server.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { readSuggestionHold, suggestionHoldCompletedDescription } from "../src/suggestion_hold.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { makeBranch, makeComment, makeConfig, makeFile, makeIssue, makeJob, makePR, makeUser } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { type LoopbackStep, makeLoopback } from "./harness/loopback.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const PR = 7;
const BOT = "jumi";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const ZEN = "https://opencode.ai/zen/v1";

function catalog(): PiProfileCatalog {
  return {
    "route-a": {
      provider: "alpha",
      model: "m1",
      endpoint: ZEN,
      fundingPool: "pool-a",
      payer: "payer-a",
      credentialRef: "env:FICTIONAL_A",
      scopes: ["public", "private"],
    },
  };
}

let providerSeq = 0;
function seamsFor(workdir: string, steps: LoopbackStep[], onSession?: () => void): PiJobSeams {
  return {
    sandboxAvailable: true,
    workdirForReview: workdir,
    sessionDepsFor: async () => {
      onSession?.();
      const { runtime, model } = await makeLoopback(`jumi-pi-recovery-pg-${providerSeq++}`, steps);
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
    },
  };
}

interface FaultInfo {
  kind: "review" | "comment" | "status";
  topLevel: boolean;
}
type FaultDecision = "ok" | "throw-before" | "commit-then-throw";
type Fault = (info: FaultInfo) => FaultDecision;

interface Effects {
  reviews: PullReview[];
  comments: Comment[];
  inlines: InlineComment[];
  statuses: Check[];
  writes: { topReviews: number; inlineReviews: number; comments: number; statuses: number };
  topReviewEvents: string[];
  selfReviewRejections: number;
}

function effects(): Effects {
  return {
    reviews: [],
    comments: [],
    inlines: [],
    statuses: [],
    writes: { topReviews: 0, inlineReviews: 0, comments: 0, statuses: 0 },
    topReviewEvents: [],
    selfReviewRejections: 0,
  };
}

function recordingForge(
  state: Effects,
  opts: {
    ownerYaml?: string;
    repoYaml?: string;
    headSha?: () => string;
    fault?: () => Fault | undefined;
    priorComments?: number;
    selfReviewRejectTopLevel?: boolean;
  } = {}
): ReviewApi {
  let commentId = 500;
  let statusId = 500;
  let inlineId = 7000;
  const headSha = opts.headSha ?? (() => HEAD);
  if (opts.priorComments && opts.priorComments > 0) {
    for (let i = 0; i < opts.priorComments; i++) {
      state.comments.push(
        makeComment({
          id: 100 + i,
          user: makeUser({ login: BOT }),
          body:
            `<!-- jumi-review:${OWNER}/${REPO}#${PR} -->\n### Jumi review\n\n` +
            `Reviewed commit: \`${headSha()}\`\n\nprior ${i}\n\n<!-- jumi-check: success -->`,
        })
      );
    }
  }
  const decide = (info: FaultInfo): FaultDecision => opts.fault?.()?.(info) ?? "ok";
  return makeReviewApi({
    // Complete public visibility evidence: the GitHub pre-model visibility
    // admission (jumi#1356, on main) defers a review whose repository detail
    // carries no `private` flag before any session runs, so the neutral
    // fake default would never reach the model on the github loop.
    getRepo: async () => ({
      name: REPO,
      full_name: `${OWNER}/${REPO}`,
      html_url: `https://gitea.example/${OWNER}/${REPO}`,
      clone_url: `https://gitea.example/${OWNER}/${REPO}.git`,
      default_branch: "main",
      owner: { login: OWNER },
      private: false,
      visibility: "public",
    }),
    getRepoFile: async (_owner, repo) => {
      if (repo === ".jumi" || repo === "jumi-config") {
        return opts.ownerYaml !== undefined ? { found: true, content: opts.ownerYaml } : { found: false };
      }
      if (repo === REPO) {
        return opts.repoYaml !== undefined ? { found: true, content: opts.repoYaml } : { found: false };
      }
      return { found: false };
    },
    getPR: async () =>
      makePR({
        number: PR,
        body: "Fixes #12",
        title: "Add feature",
        state: "open",
        merged: false,
        user: makeUser({ login: "alice" }),
        head: makeBranch({ sha: headSha() }),
      }),
    // The closing issue (#12) is picked up on both forges: assigned to the
    // bot (Gitea pickup) and carrying the `jumi` label (GitHub pickup).
    // Without the label the GitHub handover legitimately skips the
    // follow-up as unassigned and releases the suggestion hold, which is
    // not the picked-up handoff these scenarios mean to exercise.
    getIssue: async () => makeIssue({ labels: [{ name: "jumi" }] }),
    getPRFiles: async (): Promise<PullFile[]> => [makeFile({ filename: "src/demo.ts" })],
    listPullReviews: async () => [...state.reviews],
    listIssueComments: async () => [...state.comments],
    // Inlines posted inside `createPullReview` are captured below so
    // reads see what `postPullReview` actually published (an
    // empty-body inline review ahead of the summary), which is what
    // the hold-settlement release path reads back.
    listPullReviewComments: async () => [...state.inlines],
    listCommitStatuses: async () => [{ id: 900, context: "build", status: "success" } as Check, ...state.statuses],
    createPullReview: async (_owner, _repo, _index, review) => {
      const body = (review as { body?: string }).body ?? "";
      const topLevel = body.includes("### Jumi review");
      const event = (review as { event?: string }).event ?? "";
      if (topLevel && opts.selfReviewRejectTopLevel && event !== "COMMENT") {
        state.selfReviewRejections += 1;
        throw new Error("not allowed to review own pull request");
      }
      const decision = decide({ kind: "review", topLevel });
      if (decision === "throw-before") throw new Error("injected write failure before commit");
      const reviewId = state.reviews.length + 201;
      // Real forges stamp every submitted review (and its inlines) with
      // creation/submission times (`toPullReview`/`toInlineComment` in
      // `api.ts` carry them through); strict recovery places a separate
      // empty-body inline container inside the recovering row's window
      // by that stamp, so an unstamped container withholds the outcome.
      const submittedAt = new Date().toISOString();
      state.reviews.push({
        id: reviewId,
        body,
        user: { login: BOT },
        state: "APPROVED",
        commit_id: headSha(),
        submitted_at: submittedAt,
        updated_at: submittedAt,
        created_at: submittedAt,
      } as PullReview);
      const reviewComments =
        (review as { comments?: Array<{ path?: string; body?: string; new_position?: number }> }).comments ?? [];
      for (const inline of reviewComments) {
        const id = ++inlineId;
        state.inlines.push({
          id,
          body: inline.body ?? "",
          path: inline.path,
          new_position: inline.new_position,
          pull_request_review_id: reviewId,
          user: { login: BOT },
          created_at: submittedAt,
          updated_at: submittedAt,
          html_url: `https://gitea.example/${OWNER}/${REPO}/pulls/${PR}#issuecomment-${id}`,
        } as InlineComment);
      }
      if (topLevel) {
        state.writes.topReviews += 1;
        state.topReviewEvents.push(event);
      } else state.writes.inlineReviews += 1;
      if (decision === "commit-then-throw") throw new Error("injected lost POST response");
      return { id: state.reviews.length + 200 };
    },
    createIssueComment: async (_owner, _repo, _index, body) => {
      const decision = decide({ kind: "comment", topLevel: body.includes("### Jumi review") });
      if (decision === "throw-before") throw new Error("injected write failure before commit");
      const createdAt = new Date().toISOString();
      state.comments.push(
        makeComment({
          id: ++commentId,
          body,
          user: makeUser({ login: BOT }),
          created_at: createdAt,
          updated_at: createdAt,
        })
      );
      state.writes.comments += 1;
      if (decision === "commit-then-throw") throw new Error("injected lost POST response");
      return state.comments[state.comments.length - 1]!;
    },
    createCommitStatus: async (_owner, _repo, _sha, status) => {
      const decision = decide({ kind: "status", topLevel: true });
      if (decision === "throw-before") throw new Error("injected write failure before commit");
      state.statuses.push({
        id: statusId++,
        context: status.context,
        state: status.state,
        description: status.description,
        target_url: status.target_url,
      } as Check);
      state.writes.statuses += 1;
      if (decision === "commit-then-throw") throw new Error("injected lost POST response");
      return status;
    },
  });
}

function jobRunConfig(workdir: string, blockingQuestionAuthors: readonly string[]): PiReviewJobOptions["config"] {
  return {
    workdir,
    home: workdir,
    giteaUrl: "https://gitea.example",
    giteaToken: "fictional-token",
    botUsername: BOT,
    blockingQuestionAuthors: [...blockingQuestionAuthors],
    trustedSenderLogins: [],
    automergeRepos: [],
  };
}

function jobConfig(workdir: string, blockingQuestionAuthors: readonly string[] = []): ServiceConfig {
  return makeConfig({
    workdir,
    home: workdir,
    giteaUrl: "https://gitea.example",
    giteaToken: "fictional-token",
    botUsername: BOT,
    forge: "gitea",
    harnessMode: "pi",
    blockingQuestionAuthors: [...blockingQuestionAuthors],
    trustedSenderLogins: [],
    automergeRepos: [],
    automergeEnabled: false,
    maxJobAttempts: 5,
  });
}

function rowStatuses(state: Effects): Array<{ state?: string; description?: string }> {
  return state.statuses
    .filter((status) => status.context === "jumi/opencode-review")
    .map((status) => ({ state: status.state ?? status.status, description: status.description }));
}

function topLevelReviews(state: Effects): PullReview[] {
  return state.reviews.filter((review) => (review.body ?? "").includes("### Jumi review"));
}

const QUESTION_STEPS: LoopbackStep[] = [
  {
    tool: "jumi_add_finding",
    args: { path: "src/demo.ts", line: 1, severity: "question", title: "why?", body: "explain" },
  },
  { tool: "jumi_set_verdict", args: { state: "success" } },
];
const RISK_STEPS: LoopbackStep[] = [
  {
    tool: "jumi_add_finding",
    args: { path: "src/demo.ts", line: 1, severity: "risk", title: "race", body: "race in cache" },
  },
  { tool: "jumi_set_verdict", args: { state: "failure" } },
];
const BUG_AND_RISK_STEPS: LoopbackStep[] = [
  {
    tool: "jumi_add_finding",
    args: { path: "src/demo.ts", line: 1, severity: "bug", title: "crash", body: "crash on empty input" },
  },
  {
    tool: "jumi_add_finding",
    args: { path: "src/demo.ts", line: 2, severity: "risk", title: "race", body: "race in cache" },
  },
  { tool: "jumi_set_verdict", args: { state: "failure" } },
];
const SUGGESTION_STEPS: LoopbackStep[] = [
  {
    tool: "jumi_add_finding",
    args: { path: "src/demo.ts", line: 1, severity: "suggestion", title: "extract helper", body: "explain" },
  },
  { tool: "jumi_set_verdict", args: { state: "success" } },
];
const MAINTAINER_STEPS: LoopbackStep[] = [
  {
    tool: "jumi_add_finding",
    args: {
      path: "src/demo.ts",
      line: 1,
      severity: "question",
      title: "file the follow-up issue",
      body: "please file it",
      needs_maintainer: true,
    },
  },
  { tool: "jumi_set_verdict", args: { state: "success" } },
];

describePg("Pi Gitea review recovery under the effective policy against real postgres", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;

  async function reset(): Promise<void> {
    await store.migrate();
    // Clear every table migrate() creates, not only the job rows: reclaim
    // and settlement phases also write reclaim records, kicks, handoffs,
    // pool holds, cooldowns and provenance, and a leftover row from an
    // earlier combo (or an earlier suite sharing this database) must not
    // leak into the next combo's first phase. This mirrors the fresh
    // memory store the non-Postgres recovery suites start from.
    await sql.unsafe(
      `TRUNCATE review_jobs, follow_up_wake_causes, review_handover_pending, issue_skip_latches,
       jumi_run_usage, role_gates, jumi_job_reclaims, review_kicks, runner_cooldowns,
       jumi_review_suggestions, jumi_review_findings, router_sits, closed_pulls,
       maintainer_waits, pr_writer_provenance, pr_publication_intents,
       pi_first_pr_publications, issue_handoffs, strict_refresh_slots,
       pi_followup_abort_recoveries, automerge_reconcile, automerge_reconcile_cause,
       push_confirm, push_confirm_cause, pi_pool_holds, recovery_suppressions,
       recovery_reopens RESTART IDENTITY CASCADE`
    );
  }

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    await store.migrate();
  });

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    await reset();
  });

  async function enqueueLease(delivery: string): Promise<ReviewJobRecord> {
    await store.enqueue(makeJob({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD, delivery }));
    const leased = await store.lease("engine-1", 60_000);
    if (!leased) throw new Error("lease failed");
    return leased;
  }

  async function expireLease(rowId: number): Promise<void> {
    await sql.unsafe(
      `UPDATE review_jobs SET leased_until = NOW() - INTERVAL '1 minute' WHERE id = $1 AND state = 'leased'`,
      [rowId]
    );
  }

  async function countFollowUps(): Promise<number> {
    const rows = (await sql.unsafe(`SELECT id FROM review_jobs WHERE kind = 'follow-up'`)) as Array<{ id: unknown }>;
    return rows.length;
  }

  async function runNormal(opts: {
    delivery: string;
    steps: LoopbackStep[];
    ownerYaml?: string;
    repoYaml?: string;
    blockingQuestionAuthors?: readonly string[];
    priorComments?: number;
  }): Promise<{
    row: ReviewJobRecord;
    state: Effects;
    api: ReviewApi;
    workdir: string;
    sessions: () => number;
    cleanup: () => Promise<void>;
  }> {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-recovery-pg-"));
    await mkdir(join(workdir, "src"), { recursive: true });
    await writeFile(join(workdir, "src", "demo.ts"), "old\n");
    const state = effects();
    const api = recordingForge(state, {
      ...(opts.ownerYaml !== undefined ? { ownerYaml: opts.ownerYaml } : {}),
      ...(opts.repoYaml !== undefined ? { repoYaml: opts.repoYaml } : {}),
      ...(opts.priorComments ? { priorComments: opts.priorComments } : {}),
    });
    const row = await enqueueLease(opts.delivery);
    let sessions = 0;
    await runPiReviewJob({
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      headSha: HEAD,
      jobId: String(row.id),
      config: jobRunConfig(workdir, opts.blockingQuestionAuthors ?? []),
      api,
      logger: () => undefined,
      deployment: { mode: "pi", catalog: catalog(), allowlist: ["route-a"] },
      persist: async (saved) => {
        await store.saveResult(row.id, "engine-1", saved as PersistReviewResult);
      },
      seams: seamsFor(workdir, opts.steps, () => {
        sessions += 1;
      }),
    });
    return {
      row: (await store.get(row.id)) ?? row,
      state,
      api,
      workdir,
      sessions: () => sessions,
      cleanup: async () => {
        await rm(workdir, { recursive: true, force: true });
      },
    };
  }

  const policyCases: Array<{
    name: string;
    steps: LoopbackStep[];
    ownerYaml?: string;
    repoYaml?: string;
    blockingQuestionAuthors?: readonly string[];
    priorComments?: number;
    expectedStatus: "success" | "failure";
    expectedDescription: string;
    expectedHandoffs: number;
  }> = [
    {
      name: "deployment author blocks a question-only review",
      steps: QUESTION_STEPS,
      blockingQuestionAuthors: ["alice"],
      expectedStatus: "failure",
      expectedDescription: "1 open question",
      expectedHandoffs: 1,
    },
    {
      name: "owner file author blocks a question-only review",
      steps: QUESTION_STEPS,
      ownerYaml: "blocking_question_authors:\n  - alice\n",
      expectedStatus: "failure",
      expectedDescription: "1 open question",
      expectedHandoffs: 1,
    },
    {
      name: "repository file author blocks a question-only review",
      steps: QUESTION_STEPS,
      repoYaml: "blocking_question_authors:\n  - alice\n",
      expectedStatus: "failure",
      expectedDescription: "1 open question",
      expectedHandoffs: 1,
    },
    {
      name: "unlisted author keeps the success",
      steps: QUESTION_STEPS,
      repoYaml: "blocking_question_authors:\n  - someone-else\n",
      expectedStatus: "success",
      expectedDescription: "No blocking issues",
      expectedHandoffs: 0,
    },
    {
      name: "advisory risk alone stays success",
      steps: RISK_STEPS,
      repoYaml: "blocking_risks: false\n",
      expectedStatus: "success",
      expectedDescription: "1 non-blocking risk",
      expectedHandoffs: 1,
    },
    {
      name: "advisory risk with a bug stays failure",
      steps: BUG_AND_RISK_STEPS,
      repoYaml: "blocking_risks: false\n",
      expectedStatus: "failure",
      expectedDescription: "1 blocking",
      expectedHandoffs: 1,
    },
    {
      name: "default risk policy blocks",
      steps: RISK_STEPS,
      expectedStatus: "failure",
      expectedDescription: "1 risk",
      expectedHandoffs: 1,
    },
    {
      name: "late-round unproven risk is advisory",
      steps: RISK_STEPS,
      priorComments: 2,
      expectedStatus: "success",
      expectedDescription: "1 non-blocking risk",
      expectedHandoffs: 1,
    },
    {
      name: "maintainer opt-out posts success",
      steps: MAINTAINER_STEPS,
      repoYaml: "maintainer_questions_hold_merge: false\n",
      expectedStatus: "success",
      expectedDescription: "No blocking issues",
      expectedHandoffs: 0,
    },
  ];

  for (const [index, policyCase] of policyCases.entries()) {
    test(policyCase.name, async () => {
      await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
        const run = await runNormal({
          delivery: `pg-policy-${index}`,
          steps: policyCase.steps,
          ...(policyCase.ownerYaml !== undefined ? { ownerYaml: policyCase.ownerYaml } : {}),
          ...(policyCase.repoYaml !== undefined ? { repoYaml: policyCase.repoYaml } : {}),
          ...(policyCase.blockingQuestionAuthors
            ? { blockingQuestionAuthors: policyCase.blockingQuestionAuthors }
            : {}),
          ...(policyCase.priorComments ? { priorComments: policyCase.priorComments } : {}),
        });
        try {
          expect(run.sessions()).toBe(1);
          expect(rowStatuses(run.state).at(-1)).toEqual({
            state: policyCase.expectedStatus,
            description: policyCase.expectedDescription,
          });
          expect(run.row.recoveryOutcome?.state).toBe(policyCase.expectedStatus);
          expect(run.row.recoveryOutcome?.statusDescription).toBe(policyCase.expectedDescription);
          expect(topLevelReviews(run.state)).toHaveLength(1);
          const writesBefore = { ...run.state.writes };

          await expireLease(run.row.id);
          await reclaimExpiredJobs(
            store,
            run.api,
            makeConfig({
              workdir: run.workdir,
              home: run.workdir,
              forge: "gitea",
              harnessMode: "pi",
              blockingQuestionAuthors: [],
              automergeEnabled: false,
              maxJobAttempts: 5,
            }),
            () => undefined
          );
          expect((await store.get(run.row.id))?.state).toBe("succeeded");
          expect(run.state.writes).toEqual(writesBefore);
          expect(topLevelReviews(run.state)).toHaveLength(1);
          expect(rowStatuses(run.state)).toHaveLength(1);
          expect(rowStatuses(run.state).at(-1)).toEqual({
            state: policyCase.expectedStatus,
            description: policyCase.expectedDescription,
          });
          expect(await countFollowUps()).toBe(policyCase.expectedHandoffs);
          expect(run.sessions()).toBe(1);

          // Repeating reclaim after settlement stays idempotent.
          await reclaimExpiredJobs(
            store,
            run.api,
            makeConfig({
              workdir: run.workdir,
              home: run.workdir,
              forge: "gitea",
              harnessMode: "pi",
              blockingQuestionAuthors: [],
              automergeEnabled: false,
              maxJobAttempts: 5,
            }),
            () => undefined
          );
          expect(await countFollowUps()).toBe(policyCase.expectedHandoffs);
          expect(run.state.writes).toEqual(writesBefore);
        } finally {
          await run.cleanup();
        }
      });
    });
  }

  test("interrupted publication replays once across before-write, lost verdict, lost status and stop-before-settlement", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const scenarios: Array<{
        name: string;
        fault: () => Fault | undefined;
        shouldReject: boolean;
      }> = [
        {
          name: "before first write",
          fault: () => () => "throw-before",
          shouldReject: true,
        },
        {
          name: "lost committed verdict response",
          fault: () => (info) => (info.kind === "review" && info.topLevel ? "commit-then-throw" : "ok"),
          shouldReject: true,
        },
        {
          name: "lost committed status response",
          fault: () => (info) => (info.kind === "status" ? "commit-then-throw" : "ok"),
          shouldReject: true,
        },
        {
          name: "stop before settlement",
          fault: () => undefined,
          shouldReject: false,
        },
      ];
      for (const [index, scenario] of scenarios.entries()) {
        await reset();
        const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-recovery-pg-fault-"));
        await mkdir(join(workdir, "src"), { recursive: true });
        await writeFile(join(workdir, "src", "demo.ts"), "old\n");
        const state = effects();
        let activeFault: Fault | undefined = scenario.fault();
        const api = recordingForge(state, {
          fault: () => activeFault,
        });
        const row = await enqueueLease(`pg-fault-${index}`);
        let sessions = 0;
        let rejected = false;
        try {
          await runPiReviewJob({
            owner: OWNER,
            repo: REPO,
            prNumber: PR,
            headSha: HEAD,
            jobId: String(row.id),
            config: jobRunConfig(workdir, ["alice"]),
            api,
            logger: () => undefined,
            deployment: { mode: "pi", catalog: catalog(), allowlist: ["route-a"] },
            persist: async (saved) => {
              await store.saveResult(row.id, "engine-1", saved as PersistReviewResult);
            },
            seams: seamsFor(workdir, QUESTION_STEPS, () => {
              sessions += 1;
            }),
          });
        } catch {
          rejected = true;
        }
        expect({ scenario: scenario.name, rejected }).toEqual({
          scenario: scenario.name,
          rejected: scenario.shouldReject,
        });
        expect(sessions).toBe(1);
        const saved = await store.get(row.id);
        expect(saved?.recoveryOutcome?.state).toBe("failure");
        expect(saved?.recoveryOutcome?.statusDescription).toBe("1 open question");

        activeFault = undefined;
        await expireLease(row.id);
        const reclaimConfig = makeConfig({
          workdir,
          home: workdir,
          forge: "gitea",
          harnessMode: "pi",
          blockingQuestionAuthors: [],
          automergeEnabled: false,
          maxJobAttempts: 5,
        });
        await reclaimExpiredJobs(store, api, reclaimConfig, () => undefined);
        expect((await store.get(row.id))?.state).toBe("succeeded");
        expect(topLevelReviews(state)).toHaveLength(1);
        expect(rowStatuses(state)).toEqual([{ state: "failure", description: "1 open question" }]);
        expect(await countFollowUps()).toBe(1);
        expect(sessions).toBe(1);

        await reclaimExpiredJobs(store, api, reclaimConfig, () => undefined);
        expect(topLevelReviews(state)).toHaveLength(1);
        expect(rowStatuses(state)).toHaveLength(1);
        expect(await countFollowUps()).toBe(1);
        await rm(workdir, { recursive: true, force: true });
      }
    });
  });

  test("interrupted older writer without a saved outcome recovers round-three advisory success once across two reclaims (jumi#1443)", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-recovery-pg-older-writer-"));
      await mkdir(join(workdir, "src"), { recursive: true });
      await writeFile(join(workdir, "src", "demo.ts"), "old\n");
      try {
        const state = effects();
        // Two distinct prior model rounds on this head.
        const prior = (id: number, priorRow: number, at: string, text: string) =>
          ({
            id,
            body:
              `<!-- jumi-review:${OWNER}/${REPO}#${PR} -->\n<!-- jumi-review-row: ${priorRow} -->\n### Jumi review\n\n` +
              `Reviewed commit: \`${HEAD}\`\n\nprior run\n\n${text}\n\n<!-- jumi-check: success -->`,
            user: { login: BOT },
            state: "APPROVED",
            commit_id: HEAD,
            submitted_at: at,
          }) as PullReview;
        state.reviews.push(prior(301, 91, "2026-01-01T00:00:01Z", "prior one"));
        state.reviews.push(prior(302, 92, "2026-01-01T00:00:02Z", "prior two"));
        // The seeded priors are themselves top-level reviews, so this
        // row's own verdict raises the count by exactly one from here.
        const seededTopReviews = topLevelReviews(state).length;
        let activeFault: Fault | undefined = (info) =>
          info.kind === "review" && info.topLevel ? "commit-then-throw" : "ok";
        const api = recordingForge(state, { fault: () => activeFault });
        const row = await enqueueLease("pg-older-writer");
        let sessions = 0;
        await expect(
          runPiReviewJob({
            owner: OWNER,
            repo: REPO,
            prNumber: PR,
            headSha: HEAD,
            jobId: String(row.id),
            config: jobRunConfig(workdir, []),
            api,
            logger: () => undefined,
            deployment: { mode: "pi", catalog: catalog(), allowlist: ["route-a"] },
            persist: async (saved) => {
              await store.saveResult(row.id, "engine-1", saved as PersistReviewResult);
            },
            seams: seamsFor(workdir, RISK_STEPS, () => {
              sessions += 1;
            }),
          })
        ).rejects.toThrow();
        // One inference; the inline and the top-level verdict committed
        // before the lost response; no status yet.
        expect(sessions).toBe(1);
        expect(topLevelReviews(state)).toHaveLength(seededTopReviews + 1);
        expect(state.inlines).toHaveLength(1);
        expect(rowStatuses(state)).toEqual([]);
        // The interrupted older writer never saved a recovery outcome:
        // durable markdown + runner only.
        await sql.unsafe(`UPDATE review_jobs SET recovery_outcome = NULL WHERE id = $1`, [row.id]);
        expect((await store.get(row.id))?.recoveryOutcome ?? null).toBeNull();

        activeFault = undefined;
        await expireLease(row.id);
        const reclaimConfig = makeConfig({
          workdir,
          home: workdir,
          forge: "gitea",
          harnessMode: "pi",
          blockingQuestionAuthors: [],
          automergeEnabled: false,
          maxJobAttempts: 5,
        });
        await reclaimExpiredJobs(store, api, reclaimConfig, () => undefined);
        const settled = await store.get(row.id);
        expect(settled?.state).toBe("succeeded");
        // Round three with the row's own verdict/inline excluded from
        // history: the new unproven risk is advisory, not repeated.
        expect(settled?.recoveryOutcome?.state).toBe("success");
        expect(settled?.recoveryOutcome?.statusDescription).toBe("1 non-blocking risk");
        expect(topLevelReviews(state)).toHaveLength(seededTopReviews + 1);
        expect(state.inlines).toHaveLength(1);
        expect(rowStatuses(state)).toEqual([{ state: "success", description: "1 non-blocking risk" }]);
        expect(await countFollowUps()).toBe(1);
        expect(sessions).toBe(1);

        const writesBefore = { ...state.writes };
        await reclaimExpiredJobs(store, api, reclaimConfig, () => undefined);
        expect((await store.get(row.id))?.state).toBe("succeeded");
        expect(state.writes).toEqual(writesBefore);
        expect(topLevelReviews(state)).toHaveLength(seededTopReviews + 1);
        expect(rowStatuses(state)).toHaveLength(1);
        expect(await countFollowUps()).toBe(1);
        expect(sessions).toBe(1);
      } finally {
        await rm(workdir, { recursive: true, force: true });
      }
    });
  });

  test("interrupted suggestion and maintainer holds replay once on both forges (jumi#1384)", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const scenarios: Array<{
        name: string;
        steps: LoopbackStep[];
        repoYaml?: string;
        expectedDescription: string;
        expectedHandoffs: number;
        fault: () => Fault | undefined;
        shouldReject: boolean;
        releaseDescription: string;
      }> = [
        {
          name: "suggestion hold interrupted before the pending POST",
          steps: SUGGESTION_STEPS,
          repoYaml: "automerge: true\n",
          expectedDescription: "1 suggestion waiting for follow-up",
          expectedHandoffs: 1,
          fault: () => (info) => (info.kind === "status" ? "throw-before" : "ok"),
          shouldReject: true,
          releaseDescription: suggestionHoldCompletedDescription(1),
        },
        {
          name: "suggestion hold with a lost pending reply",
          steps: SUGGESTION_STEPS,
          repoYaml: "automerge: true\n",
          expectedDescription: "1 suggestion waiting for follow-up",
          expectedHandoffs: 1,
          fault: () => (info) => (info.kind === "status" ? "commit-then-throw" : "ok"),
          shouldReject: true,
          releaseDescription: suggestionHoldCompletedDescription(1),
        },
        {
          name: "suggestion hold stopping before settlement",
          steps: SUGGESTION_STEPS,
          repoYaml: "automerge: true\n",
          expectedDescription: "1 suggestion waiting for follow-up",
          expectedHandoffs: 1,
          fault: () => undefined,
          shouldReject: false,
          releaseDescription: suggestionHoldCompletedDescription(1),
        },
        {
          name: "maintainer hold interrupted before the pending POST",
          steps: MAINTAINER_STEPS,
          expectedDescription: "waiting on maintainer: 1 question",
          expectedHandoffs: 0,
          fault: () => (info) => (info.kind === "status" ? "throw-before" : "ok"),
          shouldReject: true,
          // `settleFollowUpHold`'s trusted-reply release description for
          // a maintainer-only review with no open suggestions.
          releaseDescription: "No blocking issues",
        },
        {
          name: "maintainer hold with a lost pending reply",
          steps: MAINTAINER_STEPS,
          expectedDescription: "waiting on maintainer: 1 question",
          expectedHandoffs: 0,
          fault: () => (info) => (info.kind === "status" ? "commit-then-throw" : "ok"),
          shouldReject: true,
          releaseDescription: "No blocking issues",
        },
        {
          name: "maintainer hold stopping before settlement",
          steps: MAINTAINER_STEPS,
          expectedDescription: "waiting on maintainer: 1 question",
          expectedHandoffs: 0,
          fault: () => undefined,
          shouldReject: false,
          releaseDescription: "No blocking issues",
        },
      ];
      for (const forge of ["gitea", "github"] as const) {
        for (const [index, scenario] of scenarios.entries()) {
          await reset();
          const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-hold-recovery-pg-"));
          await mkdir(join(workdir, "src"), { recursive: true });
          await writeFile(join(workdir, "src", "demo.ts"), "old\n");
          const state = effects();
          let activeFault: Fault | undefined = scenario.fault();
          const api = recordingForge(state, {
            fault: () => activeFault,
            ...(scenario.repoYaml !== undefined ? { repoYaml: scenario.repoYaml } : {}),
          });
          const row = await enqueueLease(`pg-hold-${forge}-${index}`);
          let sessions = 0;
          let rejected = false;
          let firstPhaseError = "";
          let firstPhaseResult = "";
          try {
            firstPhaseResult = JSON.stringify(
              await runPiReviewJob({
                owner: OWNER,
                repo: REPO,
                prNumber: PR,
                headSha: HEAD,
                jobId: String(row.id),
                forgeKind: forge,
                automergeEnabled: true,
                skipLatches: store.skipLatches,
                config: jobRunConfig(workdir, []),
                api,
                logger: () => undefined,
                deployment: { mode: "pi", catalog: catalog(), allowlist: ["route-a"] },
                persist: async (saved) => {
                  await store.saveResult(row.id, "engine-1", saved as PersistReviewResult);
                },
                seams: seamsFor(workdir, scenario.steps, () => {
                  sessions += 1;
                }),
              })
            );
          } catch (err) {
            rejected = true;
            firstPhaseError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
          }
          expect({ forge, scenario: scenario.name, rejected }).toEqual({
            forge,
            scenario: scenario.name,
            rejected: scenario.shouldReject,
          });
          if (sessions !== 1) {
            const diagRow = await store.get(row.id);
            throw new Error(
              `first phase sessions=${sessions} forge=${forge} scenario=${scenario.name} rejected=${rejected} ` +
                `result=${firstPhaseResult} error=${firstPhaseError} writes=${JSON.stringify(state.writes)} ` +
                `rowState=${diagRow?.state ?? "missing"} outcome=${JSON.stringify(diagRow?.recoveryOutcome ?? null)}`
            );
          }
          const saved = await store.get(row.id);
          expect(saved?.recoveryOutcome?.state).toBe("success");
          expect(saved?.recoveryOutcome?.postedState).toBe("pending");
          expect(saved?.recoveryOutcome?.statusDescription).toBe(scenario.expectedDescription);

          activeFault = undefined;
          await expireLease(row.id);
          const reclaimConfig = makeConfig({
            workdir,
            home: workdir,
            forge,
            harnessMode: "pi",
            blockingQuestionAuthors: [],
            automergeEnabled: true,
            maxJobAttempts: 5,
          });
          await reclaimExpiredJobs(store, api, reclaimConfig, () => undefined);
          expect((await store.get(row.id))?.state).toBe("succeeded");
          expect(topLevelReviews(state)).toHaveLength(1);
          expect(rowStatuses(state)).toEqual([{ state: "pending", description: scenario.expectedDescription }]);
          expect(await countFollowUps()).toBe(scenario.expectedHandoffs);
          expect(sessions).toBe(1);
          if (scenario.steps === SUGGESTION_STEPS) {
            const hold = await readSuggestionHold(store.skipLatches, {
              owner: OWNER,
              repo: REPO,
              issueNumber: 12,
            });
            expect(hold.consumed).toBe(true);
            expect(hold.headSha).toBe(HEAD);
          }

          // Reclaim twice more: no inference rerun, no extra handoff, no
          // second pending effect, and never an early green.
          const writesBefore = { ...state.writes };
          await reclaimExpiredJobs(store, api, reclaimConfig, () => undefined);
          await reclaimExpiredJobs(store, api, reclaimConfig, () => undefined);
          expect(state.writes).toEqual(writesBefore);
          expect(await countFollowUps()).toBe(scenario.expectedHandoffs);
          expect(sessions).toBe(1);

          // One authorized release through the normal settlement path
          // resolves the recovered hold: a completed follow-up for the
          // suggestion hold, a trusted maintainer reply for the
          // maintainer hold. A wake without that authorization keeps
          // the maintainer hold first.
          const settleRelease = (trigger: { event: string; commentId?: number; sender: string }) =>
            settleFollowUpHold({
              api,
              owner: OWNER,
              repo: REPO,
              prNumber: PR,
              latches: store.skipLatches,
              latchKey: { owner: OWNER, repo: REPO, issueNumber: 12 },
              intent: { kind: "completed" },
              trigger,
              botUsername: BOT,
              defaultBranch: "main",
              deploymentTrusted: ["alice"],
              log: () => undefined,
            });
          if (scenario.steps === MAINTAINER_STEPS) {
            await settleRelease({ event: "workflow_job", sender: "jumi" });
            expect(rowStatuses(state).some((status) => status.state === "success")).toBe(false);
            state.comments.push(
              makeComment({ id: 9100, body: "answered, thanks", user: makeUser({ login: "alice" }) })
            );
            await settleRelease({ event: "issue_comment", commentId: 9100, sender: "alice" });
          } else {
            await settleRelease({ event: "workflow_job", sender: "jumi" });
          }
          expect(rowStatuses(state).filter((status) => status.state === "success")).toEqual([
            { state: "success", description: scenario.releaseDescription },
          ]);
          expect(rowStatuses(state).at(-1)).toEqual({ state: "success", description: scenario.releaseDescription });
          // Settling again posts nothing more, and replaying recovery
          // after the release must not rearm the pending status.
          const writesAfterRelease = { ...state.writes };
          if (scenario.steps === MAINTAINER_STEPS) {
            await settleRelease({ event: "issue_comment", commentId: 9100, sender: "alice" });
          } else {
            await settleRelease({ event: "workflow_job", sender: "jumi" });
          }
          expect(state.writes).toEqual(writesAfterRelease);
          await reclaimExpiredJobs(store, api, reclaimConfig, () => undefined);
          expect(state.writes).toEqual(writesAfterRelease);
          expect(rowStatuses(state).filter((status) => status.state === "pending")).toHaveLength(1);
          await rm(workdir, { recursive: true, force: true });
        }
      }
    });
  });

  test("fallback COMMENT verdict replays once after stop-before-settlement and a lost fallback response", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const scenarios: Array<{
        name: string;
        fault: () => Fault | undefined;
        shouldReject: boolean;
      }> = [
        {
          name: "stop before settlement after the COMMENT fallback commits",
          fault: () => undefined,
          shouldReject: false,
        },
        {
          name: "lost committed COMMENT fallback response",
          fault: () => (info) => (info.kind === "review" && info.topLevel ? "commit-then-throw" : "ok"),
          shouldReject: true,
        },
      ];
      for (const [index, scenario] of scenarios.entries()) {
        await reset();
        const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-recovery-pg-fallback-"));
        await mkdir(join(workdir, "src"), { recursive: true });
        await writeFile(join(workdir, "src", "demo.ts"), "old\n");
        const state = effects();
        let activeFault: Fault | undefined = scenario.fault();
        const api = recordingForge(state, {
          fault: () => activeFault,
          selfReviewRejectTopLevel: true,
        });
        const row = await enqueueLease(`pg-fallback-${index}`);
        let sessions = 0;
        let rejected = false;
        try {
          await runPiReviewJob({
            owner: OWNER,
            repo: REPO,
            prNumber: PR,
            headSha: HEAD,
            jobId: String(row.id),
            config: jobRunConfig(workdir, ["alice"]),
            api,
            logger: () => undefined,
            deployment: { mode: "pi", catalog: catalog(), allowlist: ["route-a"] },
            persist: async (saved) => {
              await store.saveResult(row.id, "engine-1", saved as PersistReviewResult);
            },
            seams: seamsFor(workdir, QUESTION_STEPS, () => {
              sessions += 1;
            }),
          });
        } catch {
          rejected = true;
        }
        expect({ scenario: scenario.name, rejected }).toEqual({
          scenario: scenario.name,
          rejected: scenario.shouldReject,
        });
        expect(sessions).toBe(1);
        const saved = await store.get(row.id);
        expect(saved?.recoveryOutcome?.state).toBe("failure");
        expect(saved?.recoveryOutcome?.statusDescription).toBe("1 open question");
        // The REQUEST_CHANGES top-level POST was rejected as self-review and
        // the committed top-level verdict is the COMMENT fallback.
        expect(state.selfReviewRejections).toBe(1);
        expect(state.topReviewEvents).toEqual(["COMMENT"]);
        expect(topLevelReviews(state)).toHaveLength(1);

        activeFault = undefined;
        await expireLease(row.id);
        const reclaimConfig = makeConfig({
          workdir,
          home: workdir,
          forge: "gitea",
          harnessMode: "pi",
          blockingQuestionAuthors: [],
          automergeEnabled: false,
          maxJobAttempts: 5,
        });
        await reclaimExpiredJobs(store, api, reclaimConfig, () => undefined);
        expect((await store.get(row.id))?.state).toBe("succeeded");
        expect(topLevelReviews(state)).toHaveLength(1);
        expect(state.topReviewEvents).toEqual(["COMMENT"]);
        expect(state.selfReviewRejections).toBe(1);
        expect(rowStatuses(state)).toEqual([{ state: "failure", description: "1 open question" }]);
        expect(await countFollowUps()).toBe(1);
        expect(sessions).toBe(1);

        await reclaimExpiredJobs(store, api, reclaimConfig, () => undefined);
        expect(topLevelReviews(state)).toHaveLength(1);
        expect(rowStatuses(state)).toHaveLength(1);
        expect(await countFollowUps()).toBe(1);
        await rm(workdir, { recursive: true, force: true });
      }
    });
  });

  test("moved head, lost lease and inconclusive reads withhold writes and recover after the fault clears", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-recovery-pg-guards-"));
      await mkdir(join(workdir, "src"), { recursive: true });
      await writeFile(join(workdir, "src", "demo.ts"), "old\n");
      try {
        // Moved head: recovery withholds and posts nothing.
        await reset();
        const movedState = effects();
        let liveHead = HEAD;
        const movedApi = recordingForge(movedState, {
          headSha: () => liveHead,
          fault: () => () => "throw-before",
        });
        const movedRow = await enqueueLease("pg-guard-moved-head");
        await expect(
          runPiReviewJob({
            owner: OWNER,
            repo: REPO,
            prNumber: PR,
            headSha: HEAD,
            jobId: String(movedRow.id),
            config: jobRunConfig(workdir, ["alice"]),
            api: movedApi,
            logger: () => undefined,
            deployment: { mode: "pi", catalog: catalog(), allowlist: ["route-a"] },
            persist: async (saved) => {
              await store.saveResult(movedRow.id, "engine-1", saved as PersistReviewResult);
            },
            seams: seamsFor(workdir, QUESTION_STEPS),
          })
        ).rejects.toThrow();
        liveHead = "fedcba9876543210fedcba9876543210fedcba98";
        await expireLease(movedRow.id);
        await reclaimExpiredJobs(
          store,
          movedApi,
          makeConfig({
            workdir,
            home: workdir,
            forge: "gitea",
            harnessMode: "pi",
            blockingQuestionAuthors: [],
            automergeEnabled: false,
            maxJobAttempts: 5,
          }),
          () => undefined
        );
        expect(movedState.writes).toEqual({ topReviews: 0, inlineReviews: 0, comments: 0, statuses: 0 });
        expect(await countFollowUps()).toBe(0);

        // Lost lease: the stale owner cannot publish.
        await reset();
        const leaseState = effects();
        const leaseApi = recordingForge(leaseState, { fault: () => () => "throw-before" });
        const leaseRow = await enqueueLease("pg-guard-lost-lease");
        await expect(
          runPiReviewJob({
            owner: OWNER,
            repo: REPO,
            prNumber: PR,
            headSha: HEAD,
            jobId: String(leaseRow.id),
            config: jobRunConfig(workdir, ["alice"]),
            api: leaseApi,
            logger: () => undefined,
            deployment: { mode: "pi", catalog: catalog(), allowlist: ["route-a"] },
            persist: async (saved) => {
              await store.saveResult(leaseRow.id, "engine-1", saved as PersistReviewResult);
            },
            seams: seamsFor(workdir, QUESTION_STEPS),
          })
        ).rejects.toThrow();
        const stale = await store.get(leaseRow.id);
        if (!stale) throw new Error("row missing");
        await sql.unsafe(`UPDATE review_jobs SET leased_by = 'new-owner' WHERE id = $1`, [leaseRow.id]);
        await expect(
          publishPiPersistedReview(leaseApi, jobConfig(workdir, ["alice"]), stale, () => undefined, store)
        ).rejects.toThrow(/superseded owner|withholds writes/);
        expect(leaseState.writes).toEqual({ topReviews: 0, inlineReviews: 0, comments: 0, statuses: 0 });

        // Inconclusive effect read: withhold, then recover once readable.
        await reset();
        const readState = effects();
        let activeFault: Fault | undefined = () => "throw-before";
        const readApi = recordingForge(readState, { fault: () => activeFault });
        const readRow = await enqueueLease("pg-guard-inconclusive");
        await expect(
          runPiReviewJob({
            owner: OWNER,
            repo: REPO,
            prNumber: PR,
            headSha: HEAD,
            jobId: String(readRow.id),
            config: jobRunConfig(workdir, ["alice"]),
            api: readApi,
            logger: () => undefined,
            deployment: { mode: "pi", catalog: catalog(), allowlist: ["route-a"] },
            persist: async (saved) => {
              await store.saveResult(readRow.id, "engine-1", saved as PersistReviewResult);
            },
            seams: seamsFor(workdir, QUESTION_STEPS),
          })
        ).rejects.toThrow();
        // Publication fault cleared, effect read still ambiguous.
        activeFault = undefined;
        let failReads = true;
        const baseList = readApi.listPullReviews.bind(readApi);
        readApi.listPullReviews = async (...args) => {
          if (failReads) throw new Error("effects list down");
          return baseList(...args);
        };
        await expireLease(readRow.id);
        await reclaimExpiredJobs(
          store,
          readApi,
          makeConfig({
            workdir,
            home: workdir,
            forge: "gitea",
            harnessMode: "pi",
            blockingQuestionAuthors: [],
            automergeEnabled: false,
            maxJobAttempts: 5,
          }),
          () => undefined
        );
        expect(readState.writes).toEqual({ topReviews: 0, inlineReviews: 0, comments: 0, statuses: 0 });
        failReads = false;
        await reclaimExpiredJobs(
          store,
          readApi,
          makeConfig({
            workdir,
            home: workdir,
            forge: "gitea",
            harnessMode: "pi",
            blockingQuestionAuthors: [],
            automergeEnabled: false,
            maxJobAttempts: 5,
          }),
          () => undefined
        );
        expect((await store.get(readRow.id))?.state).toBe("succeeded");
        expect(rowStatuses(readState)).toEqual([{ state: "failure", description: "1 open question" }]);
        expect(await countFollowUps()).toBe(1);
      } finally {
        await rm(workdir, { recursive: true, force: true });
      }
    });
  });
});
