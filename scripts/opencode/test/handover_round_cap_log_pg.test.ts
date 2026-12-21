import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ServiceConfig } from "../src/config.ts";
import { FORGE_CAPABILITIES } from "../src/forge_capabilities.ts";
import { TOO_MANY_FOLLOWUP_ROUNDS } from "../src/handover.ts";
import { kickReasonOf } from "../src/kick.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { resumePendingHandoffs } from "../src/review_handover_pending.ts";
import { PgReviewJobStore, type ReviewJobRecord } from "../src/review_jobs.ts";
import { processEngineTick, reclaimExpiredJobs } from "../src/server.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { stuckMarker } from "../src/stuck.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import {
  makeBranch,
  makeComment,
  makeConfig,
  makeFile,
  makeIssue,
  makeJob,
  makePR,
  makeRepo,
  makeUser,
} from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { type LoopbackStep, makeLoopback } from "./harness/loopback.ts";
import { withTempDirs } from "./harness/temp.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 41;
const PR = 17;
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const FAILURE_MARKDOWN = "src/demo.ts:1: 🔴 bug: crash on empty input\n<!-- jumi-check: failure; 1 blocking -->";
const FAILURE_STEPS: LoopbackStep[] = [
  {
    tool: "jumi_add_finding",
    args: { path: "src/demo.ts", line: 1, severity: "bug", title: "crash", body: "crash on empty input" },
  },
  { tool: "jumi_set_verdict", args: { state: "failure" } },
];

interface ForgeState {
  comments: string[];
  statuses: Array<{ state?: string; description?: string }>;
  reviews: unknown[];
}

function asRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

function parseDiag(logs: string[], event: string): Record<string, string> | undefined {
  const line = logs.find((entry) => entry.includes(`event=${event} `));
  if (!line) return undefined;
  const fields: Record<string, string> = {};
  for (const part of line.slice(line.indexOf("event=")).split(" ")) {
    const at = part.indexOf("=");
    if (at > 0) fields[part.slice(0, at)] = part.slice(at + 1);
  }
  return fields;
}

function githubApi(
  state: ForgeState,
  opts: { repoYaml?: string; headSha?: string; labels?: Array<{ name: string }> } = {}
) {
  const fake = makeReviewApi({
    capabilities: FORGE_CAPABILITIES.github,
    getRepo: async (owner: string, repo: string) =>
      makeRepo({
        owner: makeUser({ login: owner }),
        name: repo,
        full_name: `${owner}/${repo}`,
        clone_url: `https://github.example/${owner}/${repo}.git`,
        default_branch: "main",
      }) as never,
    getRepoFile: async (_owner: string, repo: string, path: string) => {
      if (path !== ".jumi.yml" || repo !== REPO) return { found: false } as never;
      return (opts.repoYaml !== undefined ? { found: true, content: opts.repoYaml } : { found: false }) as never;
    },
    getPR: async () =>
      makePR({
        number: PR,
        body: `Fixes #${ISSUE}`,
        title: "Add feature",
        state: "open",
        merged: false,
        user: makeUser({ login: "alice" }),
        head: makeBranch({ ref: "feature", sha: opts.headSha ?? HEAD, repo: makeRepo() }),
      }) as never,
    getIssue: async () =>
      makeIssue({
        number: ISSUE,
        state: "open",
        labels: opts.labels ?? [{ name: "jumi" }],
      }) as never,
    getPRFiles: async () => [makeFile({ filename: "src/demo.ts", patch: "@@ -1 +1 @@\n-old\n+new" })] as never,
    listCommitStatuses: async () => [{ id: 1, context: "ci/build", state: "success" }] as never,
    listCheckRuns: async () =>
      [{ id: 2, context: "ci/test", status: "completed", conclusion: "success", state: "success" }] as never,
    listActionJobs: async () => [] as never,
    listIssueComments: async () => [] as never,
    listPullReviews: async () => [] as never,
    listPullReviewComments: async () => [] as never,
    findStickyIssueComment: async () => undefined,
    createPullReview: async (_owner: string, _repo: string, _index: number, review: unknown) => {
      state.reviews.push(review);
      return { id: 100 + state.reviews.length };
    },
    createIssueComment: async (_owner: string, _repo: string, _index: number, body: string) => {
      state.comments.push(body);
      return makeComment({ body });
    },
    updateIssueComment: async (_owner: string, _repo: string, id: number, body: string) => {
      state.comments.push(body);
      return makeComment({ id, body });
    },
    createCommitStatus: async (_owner: string, _repo: string, _sha: string, status: unknown) => {
      state.statuses.push(status as { state?: string; description?: string });
      return status as never;
    },
  });
  Object.assign(fake, {
    getBranch: async () => ({ protected: true, enableStatusCheck: true, requiredContexts: ["ci/build"] }),
  });
  return fake;
}

function catalog(): PiProfileCatalog {
  return {
    "route-a": {
      provider: "alpha",
      model: "m1",
      endpoint: "https://opencode.ai/zen/v1",
      fundingPool: "pool-a",
      payer: "payer-a",
      credentialRef: "env:FICTIONAL_A",
      scopes: ["public", "private"],
    },
  };
}

function deployment() {
  return { mode: "pi" as const, catalog: catalog(), allowlist: ["route-a"] };
}

let providerSeq = 0;
function seamsFor(workdir: string, steps: LoopbackStep[], onSession?: () => void): PiJobSeams {
  return {
    sandboxAvailable: true,
    workdirForReview: workdir,
    sessionDepsFor: async () => {
      onSession?.();
      const { runtime, model } = await makeLoopback(`jumi-handover-log-${providerSeq++}`, steps);
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
    },
  };
}

function configFor(workdir: string, overrides: Partial<ServiceConfig> = {}): ServiceConfig {
  return makeConfig({
    workdir,
    home: workdir,
    giteaUrl: "https://github.example",
    forge: "github",
    harnessMode: "pi",
    blockingQuestionAuthors: [],
    trustedSenderLogins: [],
    automergeRepos: [],
    automergeEnabled: false,
    maxJobAttempts: 5,
    maxFollowupRounds: 3,
    ...overrides,
  });
}

interface CapCase {
  name: string;
  round: number;
  deployment: number;
  effective: number;
  repoYaml?: string;
}

const CAP_CASES: CapCase[] = [
  { name: "equality", round: 3, deployment: 3, effective: 3 },
  { name: "over cap", round: 4, deployment: 3, effective: 3 },
  { name: "lower policy ceiling", round: 2, deployment: 3, effective: 2, repoYaml: "max_followup_rounds: 2\n" },
  { name: "zero policy ceiling", round: 0, deployment: 3, effective: 0, repoYaml: "max_followup_rounds: 0\n" },
];

describePg("GitHub Pi handover round-cap operator report against real postgres", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;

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
    await sql.unsafe(
      `TRUNCATE review_jobs, jumi_job_reclaims, issue_skip_latches, router_sits, review_handover_pending,
        pr_writer_provenance, pr_publication_intents, jumi_run_usage, jumi_review_suggestions,
        jumi_review_findings, role_gates, runner_cooldowns, follow_up_wake_causes, review_kicks RESTART IDENTITY`
    );
  });

  async function seedLatch(round: number, suggestionHold = false): Promise<void> {
    await store.skipLatches.put(
      { owner: OWNER, repo: REPO, issueNumber: ISSUE },
      {
        followup: {
          prNumber: PR,
          round,
          lastHeadSha: HEAD,
          handledCommentIds: [],
          handledReviewIds: [],
          handledReviewFindings: [],
          updatedAt: new Date().toISOString(),
          ...(suggestionHold ? { suggestionHold: { consumed: true, headSha: HEAD, count: 2 } } : {}),
        },
      }
    );
  }

  async function enqueueLease(delivery: string): Promise<ReviewJobRecord> {
    await store.enqueue(makeJob({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD, delivery }));
    const leased = await store.lease("engine-1", 60_000);
    if (!leased) throw new Error("lease failed");
    return leased;
  }

  async function countKind(kind: string): Promise<number> {
    const rows = asRows<{ id: unknown }>(await sql.unsafe(`SELECT id FROM review_jobs WHERE kind = $1`, [kind]));
    return rows.length;
  }

  async function pendingCount(): Promise<number> {
    const rows = asRows<{ review_job_id: unknown }>(
      await sql.unsafe(`SELECT review_job_id FROM review_handover_pending`)
    );
    return rows.length;
  }

  function expectedFields(
    rowId: number,
    capCase: CapCase,
    path: "direct" | "saved-result" | "pending-replay"
  ): Record<string, string> {
    return {
      event: "handover_round_cap",
      owner: OWNER,
      repo: REPO,
      issue: String(ISSUE),
      pr: String(PR),
      sha: HEAD,
      review_job: String(rowId),
      path,
      round: String(capCase.round),
      deployment_ceiling: String(capCase.deployment),
      effective_ceiling: String(capCase.effective),
    };
  }

  function stuckNoticePosted(state: ForgeState): boolean {
    return state.comments.some(
      (body) => body.includes(stuckMarker(OWNER, REPO, PR)) && body.includes(TOO_MANY_FOLLOWUP_ROUNDS)
    );
  }

  // #1420 supersedes #1406's no-latch/no-sit assertion for still-current
  // blocking GitHub Pi cap refusals: the exact reason latches (generation
  // preserved) and the issue sits implement-latch; no worker is queued.
  async function assertRoundCapLatchedSideState(): Promise<void> {
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
      generation: 0,
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(await store.sits.get(OWNER, REPO, PR)).toBeUndefined();
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
    expect(await countKind("follow-up")).toBe(0);
  }

  for (const capCase of CAP_CASES) {
    test(`engine completion logs the cap refusal inputs (${capCase.name})`, async () => {
      await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
        await withTempDirs(["jumi-handover-log-direct-"], async (workdir) => {
          await mkdir(join(workdir, "src"), { recursive: true });
          await writeFile(join(workdir, "src", "demo.ts"), "old\n");
          const state: ForgeState = { comments: [], statuses: [], reviews: [] };
          const api = githubApi(state, capCase.repoYaml ? { repoYaml: capCase.repoYaml } : {});
          await seedLatch(capCase.round, capCase.name === "equality");
          await store.enqueue(
            makeJob({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD, delivery: "direct-d1" })
          );
          const logs: string[] = [];
          let sessions = 0;
          const tick = await processEngineTick(
            store,
            configFor(workdir, { maxFollowupRounds: capCase.deployment }),
            api as never,
            "engine-1",
            {
              piDeployment: deployment(),
              piSeams: seamsFor(workdir, FAILURE_STEPS, () => {
                sessions++;
              }),
            },
            (message) => logs.push(message)
          );
          expect(tick).toBe("processed");
          expect(sessions).toBe(1);
          const row = await store.get(1);
          expect(row?.state).toBe("succeeded");
          expect(row?.harnessMode).toBe("pi");
          expect(logs).toContain("persist-insert skipped: round cap");
          expect(parseDiag(logs, "handover_round_cap")).toEqual(expectedFields(row!.id, capCase, "direct"));
          expect(stuckNoticePosted(state)).toBe(true);
          if (capCase.name === "equality") {
            expect(state.statuses.at(-1)).toMatchObject({ state: "success" });
            expect(state.statuses.at(-1)?.description).toContain("follow-up skipped: round cap");
          }
          await assertRoundCapLatchedSideState();
          expect(await pendingCount()).toBe(0);
          const drain = await resumePendingHandoffs(
            store,
            api as never,
            configFor(workdir, { harnessMode: "legacy" }),
            () => undefined
          );
          expect(drain).toEqual({ completed: 0, failed: 0 });
          if (capCase.name === "equality") {
            const reason = kickReasonOf(row!);
            expect(reason.length).toBeGreaterThan(0);
            const kick = await store.requeueKick({
              owner: OWNER,
              repo: REPO,
              prNumber: PR,
              headSha: HEAD,
              kick: reason,
              actor: "operator",
              idempotencyKey: "same-head-review",
              delivery: "same-head-review",
            });
            expect(kick.status).toBe("ok");
            if (kick.status === "ok") {
              expect(kick.job.kind).toBe("review");
              expect(kick.job.state).toBe("queued");
            }
          }
        });
      });
    });

    test(`saved-result reclaim logs the cap refusal inputs (${capCase.name})`, async () => {
      await withTempDirs(["jumi-handover-log-saved-"], async (workdir) => {
        const state: ForgeState = { comments: [], statuses: [], reviews: [] };
        const api = githubApi(state, capCase.repoYaml ? { repoYaml: capCase.repoYaml } : {});
        await seedLatch(capCase.round);
        const row = await enqueueLease("saved-d1");
        await store.saveResult(row.id, "engine-1", {
          kind: "markdown",
          markdown: FAILURE_MARKDOWN,
          runner: "pi:route-a",
          harnessMode: "pi",
        });
        await sql.unsafe(
          `UPDATE review_jobs SET leased_until = NOW() - INTERVAL '1 minute' WHERE id = $1 AND state = 'leased'`,
          [row.id]
        );
        const otherSql = openTestSqlClient(pgDatabaseUrl);
        const otherStore = new PgReviewJobStore(otherSql);
        try {
          const logs: string[] = [];
          const otherConfig = configFor(workdir, { harnessMode: "legacy", maxFollowupRounds: capCase.deployment });
          await reclaimExpiredJobs(otherStore, api as never, otherConfig, (message) => logs.push(message));
          const after = await store.get(row.id);
          expect(after?.state).toBe("succeeded");
          expect(after?.harnessMode).toBe("pi");
          expect(logs).toContain("persist-insert skipped: round cap");
          expect(parseDiag(logs, "handover_round_cap")).toEqual(expectedFields(row.id, capCase, "saved-result"));
          expect(stuckNoticePosted(state)).toBe(true);
          await assertRoundCapLatchedSideState();
          expect(await pendingCount()).toBe(0);
          const second = await resumePendingHandoffs(otherStore, api as never, otherConfig, () => undefined);
          expect(second).toEqual({ completed: 0, failed: 0 });
        } finally {
          await otherSql.close?.();
        }
      });
    });

    test(`pending replay logs the cap refusal inputs (${capCase.name})`, async () => {
      await withTempDirs(["jumi-handover-log-pending-"], async (workdir) => {
        const state: ForgeState = { comments: [], statuses: [], reviews: [] };
        const api = githubApi(state, capCase.repoYaml ? { repoYaml: capCase.repoYaml } : {});
        await seedLatch(capCase.round, capCase.name === "equality");
        const row = await enqueueLease("pending-d1");
        await store.saveResult(row.id, "engine-1", {
          kind: "markdown",
          markdown: FAILURE_MARKDOWN,
          runner: "pi:route-a",
          harnessMode: "pi",
        });
        await store.markPublishedWithHandover(row.id, "engine-1", { state: "succeeded" }, "posted");
        expect(await pendingCount()).toBe(1);
        const otherSql = openTestSqlClient(pgDatabaseUrl);
        const otherStore = new PgReviewJobStore(otherSql);
        try {
          const logs: string[] = [];
          const otherConfig = configFor(workdir, { harnessMode: "legacy", maxFollowupRounds: capCase.deployment });
          const first = await resumePendingHandoffs(otherStore, api as never, otherConfig, (message) =>
            logs.push(message)
          );
          expect(first).toEqual({ completed: 1, failed: 0 });
          expect(logs).toContain("persist-insert skipped: round cap");
          expect(parseDiag(logs, "handover_round_cap")).toEqual(expectedFields(row.id, capCase, "pending-replay"));
          expect(stuckNoticePosted(state)).toBe(true);
          expect(state.reviews).toHaveLength(0);
          if (capCase.name === "equality") {
            expect(state.statuses.at(-1)).toMatchObject({ state: "success" });
            expect(state.statuses.at(-1)?.description).toContain("follow-up skipped: round cap");
          }
          await assertRoundCapLatchedSideState();
          expect(await pendingCount()).toBe(0);
          const secondLogs: string[] = [];
          const second = await resumePendingHandoffs(otherStore, api as never, otherConfig, (message) =>
            secondLogs.push(message)
          );
          expect(second).toEqual({ completed: 0, failed: 0 });
          expect(parseDiag(secondLogs, "handover_round_cap")).toBeUndefined();
          expect(stuckNoticePosted(state)).toBe(true);
        } finally {
          await otherSql.close?.();
        }
      });
    });
  }

  test("pending replay preserves an existing stronger latch reason and sit", async () => {
    await withTempDirs(["jumi-handover-log-state-"], async (workdir) => {
      const state: ForgeState = { comments: [], statuses: [], reviews: [] };
      const api = githubApi(state);
      await seedLatch(3);
      await store.setIssueSkipReason(OWNER, REPO, ISSUE, "stuck: same finding repeated");
      const row = await enqueueLease("pending-state-d1");
      await store.saveResult(row.id, "engine-1", {
        kind: "markdown",
        markdown: FAILURE_MARKDOWN,
        runner: "pi:route-a",
        harnessMode: "pi",
      });
      await store.markPublishedWithHandover(row.id, "engine-1", { state: "succeeded" }, "posted");
      // Seed sits after the review enqueue: enqueueing a review clears the
      // pull's own sit by design. These stronger sits predate the pending replay.
      await store.sits.remember(OWNER, REPO, PR, "terminal-result");
      await store.sits.remember(OWNER, REPO, ISSUE, "no-changes");
      const logs: string[] = [];
      const resumed = await resumePendingHandoffs(
        store,
        api as never,
        configFor(workdir, { harnessMode: "legacy" }),
        (message) => logs.push(message)
      );
      expect(resumed).toEqual({ completed: 1, failed: 0 });
      expect(parseDiag(logs, "handover_round_cap")).toEqual(expectedFields(row.id, CAP_CASES[0]!, "pending-replay"));
      expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
        generation: 0,
        skipReason: "stuck: same finding repeated",
      });
      expect((await store.sits.get(OWNER, REPO, PR))?.reason).toBe("terminal-result");
      expect((await store.sits.get(OWNER, REPO, ISSUE))?.reason).toBe("no-changes");
      expect(await countKind("follow-up")).toBe(0);
      expect(await pendingCount()).toBe(0);
    });
  });

  test("pending replay below the cap still enqueues and reports nothing", async () => {
    await withTempDirs(["jumi-handover-log-below-"], async (workdir) => {
      const state: ForgeState = { comments: [], statuses: [], reviews: [] };
      const api = githubApi(state);
      await seedLatch(2);
      const row = await enqueueLease("pending-below-d1");
      await store.saveResult(row.id, "engine-1", {
        kind: "markdown",
        markdown: FAILURE_MARKDOWN,
        runner: "pi:route-a",
        harnessMode: "pi",
      });
      await store.markPublishedWithHandover(row.id, "engine-1", { state: "succeeded" }, "posted");
      const logs: string[] = [];
      const resumed = await resumePendingHandoffs(
        store,
        api as never,
        configFor(workdir, { harnessMode: "legacy" }),
        (message) => logs.push(message)
      );
      expect(resumed).toEqual({ completed: 1, failed: 0 });
      expect(parseDiag(logs, "handover_round_cap")).toBeUndefined();
      expect(stuckNoticePosted(state)).toBe(false);
      expect(await countKind("follow-up")).toBe(1);
      expect(await pendingCount()).toBe(0);
      const second = await resumePendingHandoffs(
        store,
        api as never,
        configFor(workdir, { harnessMode: "legacy" }),
        () => undefined
      );
      expect(second).toEqual({ completed: 0, failed: 0 });
      expect(await countKind("follow-up")).toBe(1);
    });
  });

  test("reporting failure leaves the cap refusal and pending replay outcome unchanged", async () => {
    await withTempDirs(["jumi-handover-log-throw-"], async (workdir) => {
      const state: ForgeState = { comments: [], statuses: [], reviews: [] };
      const api = githubApi(state);
      await seedLatch(3);
      const row = await enqueueLease("pending-throw-d1");
      await store.saveResult(row.id, "engine-1", {
        kind: "markdown",
        markdown: FAILURE_MARKDOWN,
        runner: "pi:route-a",
        harnessMode: "pi",
      });
      await store.markPublishedWithHandover(row.id, "engine-1", { state: "succeeded" }, "posted");
      const logs: string[] = [];
      const resumed = await resumePendingHandoffs(
        store,
        api as never,
        configFor(workdir, { harnessMode: "legacy" }),
        (message) => {
          if (message.includes("event=handover_round_cap")) throw new Error("report boom");
          logs.push(message);
        }
      );
      expect(resumed).toEqual({ completed: 1, failed: 0 });
      expect(logs).toContain("persist-insert skipped: round cap");
      expect(await pendingCount()).toBe(0);
      expect(await countKind("follow-up")).toBe(0);
      expect(stuckNoticePosted(state)).toBe(true);
      const second = await resumePendingHandoffs(
        store,
        api as never,
        configFor(workdir, { harnessMode: "legacy" }),
        () => undefined
      );
      expect(second).toEqual({ completed: 0, failed: 0 });
    });
  });
});
