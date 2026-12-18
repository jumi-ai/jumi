import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { attachGithubRateLimitInfo, githubRateLimitInfoFromParts } from "../src/github_rate_limit.ts";
import { type AbortRetryTickDeps, recoverPiFollowupAbortsOnTick } from "../src/pi_followup_abort_retry.ts";
import {
  listDuePiFollowupAbortCandidates,
  PI_FOLLOWUP_ABORT_RECOVERY_TABLE,
  readPiFollowupAbortRecovery,
} from "../src/pi_followup_abort_store.ts";
import { PgReviewJobStore, workerJobKey } from "../src/review_jobs.ts";
import { WORKER_JOB_TEMPLATE_FILE_ENV } from "../src/role_harness.ts";
import type { SqlClient } from "../src/sql_client.ts";
import type { IssueJob } from "../src/types.ts";
import { makeIssueJob } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withWorkspace } from "./harness/temp.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const OWNER = "o";
const REPO = "r";
const BOT = "jumi-bot";
const PR = 1284;
const ISSUE = 7;
const HEAD = "c".repeat(40);
const HEAD_B = "d".repeat(40);
const HEAD_C = "e".repeat(40);
const NOW = 1_700_000_000_000;
const MINUTE = 60_000;

function asRows<T>(result: unknown): T[] {
  return Array.isArray(result) ? (result as T[]) : [];
}

function payloadFor(issueNumber = ISSUE): Record<string, unknown> {
  return {
    issueNumber,
    title: "t",
    body: "",
    htmlUrl: "",
    issueUpdatedAt: "",
    defaultBranch: "main",
    cloneUrl: "",
    action: "completed",
    generation: 3,
  };
}

function openPr(overrides: Record<string, unknown> = {}) {
  return {
    number: PR,
    state: "open",
    merged: false,
    merged_at: null,
    draft: false,
    title: "fix red",
    body: "Closes #7",
    user: { login: "author" },
    head: { sha: HEAD, ref: "jumi/issue-7-work", repo: { full_name: `${OWNER}/${REPO}` } },
    base: { ref: "main" },
    html_url: `https://github.com/${OWNER}/${REPO}/pull/${PR}`,
    ...overrides,
  };
}

interface ForgeOptions {
  pr?: Record<string, unknown>;
  issue?: unknown;
  statuses?: unknown[];
  checkRuns?: unknown[];
  actionJobs?: unknown[];
  repoFile?: string | null;
  getPR?: (owner: string, repo: string, prNumber: number) => Promise<unknown>;
  getRepoFile?: (owner: string, repo: string, path: string, ref: string) => Promise<unknown>;
  getBranch?: () => Promise<{ enableStatusCheck?: boolean; requiredContexts?: string[] }>;
}

function forge(opts: ForgeOptions = {}) {
  const calls = {
    getPR: 0,
    getIssue: 0,
    getRepo: 0,
    getRepoFile: 0,
    listCommitStatuses: 0,
    listCheckRuns: 0,
    listActionJobs: 0,
    prNumbers: [] as number[],
  };
  const api = {
    getPR: async (owner: string, repo: string, prNumber: number) => {
      calls.getPR++;
      calls.prNumbers.push(prNumber);
      if (opts.getPR) return opts.getPR(owner, repo, prNumber);
      return openPr({ number: prNumber, ...(opts.pr ?? {}) });
    },
    getIssue: async () => {
      calls.getIssue++;
      return opts.issue ?? { state: "open", labels: [{ name: "jumi" }] };
    },
    listCommitStatuses: async () => {
      calls.listCommitStatuses++;
      return opts.statuses ?? [{ context: "ci/build", state: "failure" }];
    },
    listCheckRuns: async () => {
      calls.listCheckRuns++;
      return opts.checkRuns ?? [{ context: "ci/test", state: "failure", conclusion: "failure" }];
    },
    listActionJobs: async () => {
      calls.listActionJobs++;
      return opts.actionJobs ?? [];
    },
    getRepo: async () => {
      calls.getRepo++;
      return { default_branch: "main" };
    },
    getRepoFile: async (owner: string, repo: string, path: string, ref: string) => {
      calls.getRepoFile++;
      if (opts.getRepoFile) return opts.getRepoFile(owner, repo, path, ref);
      if (repo === "jumi-config" || repo === ".jumi") return { found: false };
      if (opts.repoFile === null) return { found: false };
      if (typeof opts.repoFile === "string") return { found: true, content: opts.repoFile };
      return { found: false };
    },
    getCollaboratorPermission: async () => ({ permission: "write" }),
    listPullReviews: async () => [],
    getActionJobLogs: async () => "",
    ...(opts.getBranch ? { getBranch: opts.getBranch } : {}),
  };
  return { api, calls };
}

function greenForge(opts: ForgeOptions = {}) {
  return forge({
    ...opts,
    statuses: [{ context: "ci/build", state: "success" }],
    checkRuns: [],
  });
}

function workerTemplate(mode: string): Record<string, unknown> {
  return {
    spec: {
      template: {
        spec: { containers: [{ name: "job", image: "img", env: [{ name: "JUMI_HARNESS_MODE", value: mode }] }] },
      },
    },
  };
}

async function withPiWorkerTemplate<T>(run: () => Promise<T>): Promise<T> {
  return withWorkspace(async (dir) => {
    const file = join(dir, "worker.json");
    await writeFile(file, JSON.stringify(workerTemplate("pi")), "utf8");
    return withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: file }, run);
  });
}

describePg("aborted Pi follow-up recovery against real postgres", () => {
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
      `TRUNCATE ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE}, review_jobs, follow_up_wake_causes, issue_skip_latches, router_sits RESTART IDENTITY`
    );
    await store.migrate();
    await readPiFollowupAbortRecovery(store, 0);
  });

  async function seedFailedRow(
    opts: {
      owner?: string;
      repo?: string;
      prNumber?: number;
      issueNumber?: number;
      headSha?: string;
      delivery?: string;
      error?: string;
      harnessMode?: string | null;
      kind?: string;
      payload?: Record<string, unknown>;
    } = {}
  ): Promise<number> {
    const owner = opts.owner ?? OWNER;
    const repo = opts.repo ?? REPO;
    const prNumber = opts.prNumber ?? PR;
    const issueNumber = opts.issueNumber ?? ISSUE;
    const headSha = opts.headSha ?? HEAD;
    const delivery = opts.delivery ?? `workflow-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const rows = asRows<{ id: unknown }>(
      await sql.unsafe(
        `INSERT INTO review_jobs (
           job_key, kind, owner, repo, pr_number, head_sha, issue_number, delivery, state, attempt,
           error, harness_mode, payload
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'failed', 1, $9, $10, $11::jsonb)
         RETURNING id`,
        [
          `follow-up:${owner}/${repo}#${prNumber}:${headSha}:${delivery}`,
          opts.kind ?? "follow-up",
          owner,
          repo,
          prNumber,
          headSha,
          issueNumber,
          delivery,
          opts.error ?? "pi worker failed: The operation was aborted.",
          opts.harnessMode === undefined ? "pi" : opts.harnessMode,
          opts.payload ?? payloadFor(issueNumber),
        ]
      )
    );
    return Number(rows[0]?.id);
  }

  async function seedRetiredRecovery(sourceJobId: number, prNumber: number, headSha: string): Promise<void> {
    await sql.unsafe(
      `INSERT INTO ${PI_FOLLOWUP_ABORT_RECOVERY_TABLE} (
         source_job_id, owner, repo, pr_number, head_sha, error, source_error, issue_number,
         state, due_at_ms, deferrals, checks, retired_reason, retired_at_ms, head_settled, created_at_ms, updated_at_ms
       ) VALUES ($1, $2, $3, $4, $5, $6, $6, $7, 'retired', $8, 0, 1, 'CI green', $8, TRUE, $8, $8)`,
      [sourceJobId, OWNER, REPO, prNumber, headSha, "pi worker failed: The operation was aborted.", ISSUE, NOW - 1000]
    );
  }

  function tick(storeForTick: PgReviewJobStore, api: unknown, nowMs: number, extra: Partial<AbortRetryTickDeps> = {}) {
    return recoverPiFollowupAbortsOnTick({
      store: storeForTick as never,
      api: api as never,
      policy: { botUsername: BOT, home: "/tmp/jumi-home", forgeKind: "github", harnessMode: "legacy" },
      logger: () => undefined,
      nowMs,
      ...extra,
      // Isolate router pacing per tick call: fake time jumps between ticks in
      // these scenarios, while the ledger still enforces durable due times.
      routerKey: {},
    } as AbortRetryTickDeps);
  }

  async function withFreshStore<T>(run: (fresh: PgReviewJobStore) => Promise<T>): Promise<T> {
    const freshSql = openTestSqlClient(pgDatabaseUrl);
    try {
      return await run(new PgReviewJobStore(freshSql));
    } finally {
      await freshSql.close?.();
    }
  }

  function faultySql(match: (query: string) => boolean, mode: "throw-before" | "throw-after"): SqlClient {
    let fired = false;
    return {
      async unsafe(query, params) {
        if (!fired && match(query)) {
          fired = true;
          if (mode === "throw-before") throw new Error("simulated ledger failure before commit");
          await sql.unsafe(query, params);
          throw new Error("simulated ledger failure after commit");
        }
        return sql.unsafe(query, params);
      },
      begin(fn) {
        return sql.begin(fn);
      },
    };
  }

  function faultyRecoveryStore(
    match: (query: string) => boolean,
    mode: "throw-before" | "throw-after"
  ): PgReviewJobStore {
    return new PgReviewJobStore(faultySql(match, mode));
  }

  function enqueueFaultStore(base: PgReviewJobStore, fault: "before" | "after"): PgReviewJobStore {
    let fired = false;
    const wrapped = Object.create(base) as PgReviewJobStore & {
      enqueueIssue: PgReviewJobStore["enqueueIssue"];
    };
    wrapped.enqueueIssue = (async (job: IssueJob) => {
      if (!fired && fault === "before") {
        fired = true;
        throw new Error("simulated enqueue failure before commit");
      }
      const result = await base.enqueueIssue(job);
      if (!fired && fault === "after") {
        fired = true;
        throw new Error("simulated ambiguous enqueue after commit");
      }
      return result;
    }) as PgReviewJobStore["enqueueIssue"];
    return wrapped;
  }

  test("restart persists due times, the deferral ladder, retirement and zero early or retired reads", async () => {
    await withPiWorkerTemplate(async () => {
      const sourceId = await seedFailedRow();
      const pending = forge({
        statuses: [{ context: "ci/build", state: "pending" }],
        checkRuns: [],
      });
      const first = await tick(store, pending.api, NOW);
      expect(first.deferred).toBe(1);
      expect(pending.calls.getPR).toBe(1);
      const persisted = await readPiFollowupAbortRecovery(store, sourceId);
      expect(persisted?.state).toBe("active");
      expect(persisted?.dueAtMs).toBe(NOW + MINUTE);
      expect(persisted?.deferrals).toBe(1);
      expect(persisted?.error).toBe("pi worker failed: The operation was aborted.");

      await withFreshStore(async (fresh) => {
        const early = await tick(fresh, pending.api, NOW + MINUTE - 1);
        expect(early.scanned).toBe(0);
        expect(early.queued).toBe(0);
        expect(pending.calls.getPR).toBe(1);
      });

      await withFreshStore(async (fresh) => {
        const second = await tick(fresh, pending.api, NOW + MINUTE);
        expect(second.deferred).toBe(1);
        expect(pending.calls.getPR).toBe(2);
        const rec = await readPiFollowupAbortRecovery(fresh, sourceId);
        expect(rec?.dueAtMs).toBe(NOW + 3 * MINUTE);
        expect(rec?.deferrals).toBe(2);
      });

      const green = greenForge();
      await withFreshStore(async (fresh) => {
        const retired = await tick(fresh, green.api, NOW + 3 * MINUTE);
        expect(retired.settled).toBe(1);
        expect(green.calls.getPR).toBe(1);
        const rec = await readPiFollowupAbortRecovery(fresh, sourceId);
        expect(rec?.state).toBe("retired");
        expect(rec?.retiredReason).toBe("CI green");
      });

      const red = forge();
      await withFreshStore(async (fresh) => {
        const afterRestart = await tick(fresh, red.api, NOW + 4 * MINUTE);
        expect(afterRestart.scanned).toBe(0);
        expect(afterRestart.queued).toBe(0);
        expect(red.calls.getPR).toBe(0);
        expect(await listDuePiFollowupAbortCandidates(fresh, NOW + 10 * MINUTE, 50)).toEqual([]);
      });
    });
  });

  test("50 retired and irrelevant matches never crowd out due work or get polled after restart", async () => {
    await withPiWorkerTemplate(async () => {
      for (let i = 0; i < 50; i++) {
        const prNumber = 2000 + i;
        const headSha = `${i}`.padStart(40, "0");
        const sourceId = await seedFailedRow({
          prNumber,
          issueNumber: 30 + i,
          headSha,
          delivery: `retired-${i}`,
        });
        await seedRetiredRecovery(sourceId, prNumber, headSha);
      }
      await sql.unsafe(
        `INSERT INTO review_jobs (
           job_key, kind, owner, repo, pr_number, head_sha, issue_number, delivery, state, attempt,
           error, harness_mode
         )
         SELECT 'legacy-' || g, 'follow-up', $1, $2, 3000 + g, lpad(g::text, 40, '0'), 60 + g,
                'legacy-' || g, 'failed', 1, 'pi worker failed: The operation was aborted.', 'legacy'
         FROM generate_series(1, 50) g`,
        [OWNER, REPO]
      );
      const dueId = await seedFailedRow({ delivery: "due-work" });
      const red = forge();
      const result = await tick(store, red.api, NOW);
      expect(result.scanned).toBe(1);
      expect(result.queued).toBe(1);
      expect(red.calls.getPR).toBe(1);
      expect(red.calls.prNumbers).toEqual([PR]);
      expect((await readPiFollowupAbortRecovery(store, dueId))?.state).toBe("started");

      const restarted = forge();
      await withFreshStore(async (fresh) => {
        const again = await tick(fresh, restarted.api, NOW + 2 * MINUTE);
        expect(again.scanned).toBe(0);
        expect(again.queued).toBe(0);
        expect(restarted.calls.getPR).toBe(0);
      });
    });
  });

  test("legacy router with a Pi worker template exercises label, assignment, custom label, moved head, pending, green, unreadable and 429", async () => {
    await withPiWorkerTemplate(async () => {
      const resetAt = NOW + 10 * MINUTE;
      const cases: Array<{
        name: string;
        opts: ForgeOptions;
        expected: { queued: number; settled: number; deferred: number; state: string; dueAtMs?: number };
        prNumber: number;
        issueNumber: number;
      }> = [
        {
          name: "label-only",
          prNumber: 1300,
          issueNumber: 50,
          opts: {},
          expected: { queued: 1, settled: 0, deferred: 0, state: "started" },
        },
        {
          name: "assignment-only",
          prNumber: 1301,
          issueNumber: 51,
          opts: {
            issue: {
              state: "open",
              labels: [],
              assignee: { login: BOT },
              assignees: [{ login: BOT }],
            },
          },
          expected: { queued: 0, settled: 1, deferred: 0, state: "retired" },
        },
        {
          name: "custom-label",
          prNumber: 1302,
          issueNumber: 52,
          opts: { repoFile: "pickup_label: here\n", issue: { state: "open", labels: [{ name: "here" }] } },
          expected: { queued: 1, settled: 0, deferred: 0, state: "started" },
        },
        {
          name: "moved-head",
          prNumber: 1303,
          issueNumber: 53,
          opts: {
            pr: {
              head: {
                sha: "moved".padEnd(40, "0"),
                ref: "jumi/issue-7-work",
                repo: { full_name: `${OWNER}/${REPO}` },
              },
            },
          },
          expected: { queued: 0, settled: 1, deferred: 0, state: "retired" },
        },
        {
          name: "pending",
          prNumber: 1304,
          issueNumber: 54,
          opts: { statuses: [{ context: "ci/build", state: "pending" }], checkRuns: [] },
          expected: { queued: 0, settled: 0, deferred: 1, state: "active", dueAtMs: NOW + MINUTE },
        },
        {
          name: "pending-wait-none",
          prNumber: 1308,
          issueNumber: 58,
          opts: {
            repoFile: "ci_gate:\n  wait: none\n",
            statuses: [{ context: "ci/build", state: "pending" }],
            checkRuns: [],
          },
          expected: { queued: 0, settled: 0, deferred: 1, state: "active", dueAtMs: NOW + MINUTE },
        },
        {
          name: "pending-optional",
          prNumber: 1309,
          issueNumber: 59,
          opts: {
            statuses: [
              { context: "ci/required", state: "success" },
              { context: "ci/optional", state: "pending" },
            ],
            checkRuns: [],
            getBranch: async () => ({ enableStatusCheck: true, requiredContexts: ["ci/required"] }),
          },
          expected: { queued: 0, settled: 0, deferred: 1, state: "active", dueAtMs: NOW + MINUTE },
        },
        {
          name: "green",
          prNumber: 1305,
          issueNumber: 55,
          opts: { statuses: [{ context: "ci/build", state: "success" }], checkRuns: [] },
          expected: { queued: 0, settled: 1, deferred: 0, state: "retired" },
        },
        {
          name: "unreadable",
          prNumber: 1306,
          issueNumber: 56,
          opts: { pr: { title: undefined } },
          expected: { queued: 0, settled: 0, deferred: 1, state: "active" },
        },
        {
          name: "rate-limited",
          prNumber: 1307,
          issueNumber: 57,
          opts: {
            getPR: async () => {
              throw attachGithubRateLimitInfo(
                new Error("GitHub API GET https://api.github.com/repos/o/r-404/pulls/1307 → 429: rate limit exceeded"),
                githubRateLimitInfoFromParts({
                  status: 429,
                  headers: { reset: String(Math.floor(resetAt / 1000)), remaining: "0" },
                  body: "rate limit exceeded",
                  nowMs: NOW,
                })
              );
            },
          },
          expected: { queued: 0, settled: 0, deferred: 1, state: "active", dueAtMs: resetAt },
        },
      ];
      for (const c of cases) {
        const sourceId = await seedFailedRow({
          prNumber: c.prNumber,
          issueNumber: c.issueNumber,
          delivery: `gate-${c.name}`,
        });
        const api = forge(c.opts);
        const scenarioStore = new PgReviewJobStore(sql);
        const result = await tick(scenarioStore, api.api, NOW);
        expect([c.name, result.queued, result.settled, result.deferred]).toEqual([
          c.name,
          c.expected.queued,
          c.expected.settled,
          c.expected.deferred,
        ]);
        const rec = await readPiFollowupAbortRecovery(scenarioStore, sourceId);
        expect([c.name, rec?.state]).toEqual([c.name, c.expected.state]);
        if (c.expected.dueAtMs !== undefined) {
          expect([c.name, rec?.dueAtMs]).toEqual([c.name, c.expected.dueAtMs]);
        }
      }
    });
  });

  test("legacy or unknown selection makes zero forge reads and rechecks selection later", async () => {
    const sourceId = await seedFailedRow({ prNumber: 1310, issueNumber: 60 });
    const red = forge();
    await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: undefined }, async () => {
      const stopped = await tick(store, red.api, NOW);
      expect(stopped.scanned).toBe(0);
      expect(stopped.queued).toBe(0);
      expect(red.calls.getPR).toBe(0);
      expect(await readPiFollowupAbortRecovery(store, sourceId)).toBeUndefined();
    });
    await withPiWorkerTemplate(async () => {
      const selected = await tick(store, red.api, NOW);
      expect(selected.queued).toBe(1);
      expect(red.calls.getPR).toBe(1);
      expect((await readPiFollowupAbortRecovery(store, sourceId))?.state).toBe("started");
    });
  });

  test("racing ticks and a normal wake coalesce to one job", async () => {
    await withPiWorkerTemplate(async () => {
      const sourceId = await seedFailedRow({ prNumber: 1320, issueNumber: 70 });
      const red = forge();
      const storeA = new PgReviewJobStore(sql);
      const storeB = new PgReviewJobStore(sql);
      const [tickA, tickB] = await Promise.all([tick(storeA, red.api, NOW), tick(storeB, red.api, NOW)]);
      expect(tickA.queued + tickB.queued).toBe(1);
      const inflight = await store.listInflight(20);
      expect(inflight.filter((row) => row.kind === "follow-up")).toHaveLength(1);
      expect((await readPiFollowupAbortRecovery(store, sourceId))?.state).toBe("started");

      const sourceB = await seedFailedRow({ prNumber: 1321, issueNumber: 71, headSha: HEAD_B });
      const redB = forge({
        pr: {
          body: "Closes #71",
          head: { sha: HEAD_B, ref: "jumi/issue-71-work", repo: { full_name: `${OWNER}/${REPO}` } },
        },
        issue: { state: "open", labels: [{ name: "jumi" }] },
      });
      const normalJob: IssueJob = makeIssueJob({
        delivery: "normal-wake",
        owner: OWNER,
        repo: REPO,
        issueNumber: 71,
        action: "completed",
        title: "fix",
        body: "Closes #71",
        htmlUrl: `https://github.com/${OWNER}/${REPO}/pull/1321`,
        issueUpdatedAt: new Date(NOW).toISOString(),
        defaultBranch: "main",
        cloneUrl: `https://github.com/${OWNER}/${REPO}.git`,
        receivedAt: new Date(NOW).toISOString(),
        mode: "follow-up",
        prNumber: 1321,
        headSha: HEAD_B,
      });
      const raceStore = new PgReviewJobStore(sql);
      const [recoveryResult, normalResult] = await Promise.all([
        tick(raceStore, redB.api, NOW),
        raceStore.enqueueIssue(normalJob),
      ]);
      expect(recoveryResult.queued + (normalResult.queued ? 1 : 0)).toBe(1);
      const raceInflight = (await store.listInflight(20)).filter((row) => row.prNumber === 1321);
      expect(raceInflight).toHaveLength(1);
      const rec = await readPiFollowupAbortRecovery(store, sourceB);
      expect(rec?.state === "started" || rec?.state === "retired" || rec?.state === "active").toBe(true);
      expect(await store.wakeCauses.countPending(workerJobKey(normalJob))).toBeLessThanOrEqual(1);
    });
  });

  test("starting claim blocks a stale red tick after a competing green retire and starts once", async () => {
    await withPiWorkerTemplate(async () => {
      const stalePr = 1435;
      const staleIssue = 155;
      const staleHead = "f".repeat(40);
      const staleSource = await seedFailedRow({
        prNumber: stalePr,
        issueNumber: staleIssue,
        headSha: staleHead,
        delivery: "starting-stale-source",
      });
      const stalePrOverrides = {
        number: stalePr,
        body: `Closes #${staleIssue}`,
        head: { sha: staleHead, ref: `jumi/issue-${staleIssue}-work`, repo: { full_name: `${OWNER}/${REPO}` } },
      };
      const initial = forge({ pr: stalePrOverrides });
      const started = await tick(enqueueFaultStore(store, "before"), initial.api, NOW);
      expect(started.deferred).toBe(1);
      expect((await readPiFollowupAbortRecovery(store, staleSource))?.state).toBe("starting");

      let releaseRed!: () => void;
      const redGate = new Promise<void>((resolve) => {
        releaseRed = resolve;
      });
      let signalRed!: () => void;
      const redStarted = new Promise<void>((resolve) => {
        signalRed = resolve;
      });
      const redBase = forge({ pr: stalePrOverrides, issue: { state: "open", labels: [{ name: "jumi" }] } });
      const redApi = {
        ...redBase.api,
        listCommitStatuses: async () => {
          signalRed();
          await redGate;
          return [{ context: "ci/build", state: "failure" }];
        },
      };
      const storeA = new PgReviewJobStore(sql);
      const storeB = new PgReviewJobStore(sql);
      const staleTick = tick(storeA, redApi, NOW + MINUTE);
      await redStarted;
      const claimed = await readPiFollowupAbortRecovery(store, staleSource);
      expect(claimed?.state).toBe("starting");
      expect(claimed?.dueAtMs).toBe(NOW + 2 * MINUTE);
      const green = greenForge({ pr: stalePrOverrides });
      const competing = await tick(storeB, green.api, NOW + 2 * MINUTE);
      expect(competing.settled).toBe(1);
      expect(competing.queued).toBe(0);
      expect((await readPiFollowupAbortRecovery(store, staleSource))?.state).toBe("retired");
      releaseRed();
      const stale = await staleTick;
      expect(stale.queued).toBe(0);
      expect((await store.listInflight(20)).filter((row) => row.prNumber === stalePr)).toHaveLength(0);
      const retired = await readPiFollowupAbortRecovery(store, staleSource);
      expect(retired?.state).toBe("retired");
      expect(retired?.retiredReason).toBe("CI green");

      const eligiblePr = 1436;
      const eligibleIssue = 156;
      const eligibleHead = "0".repeat(40);
      const eligibleSource = await seedFailedRow({
        prNumber: eligiblePr,
        issueNumber: eligibleIssue,
        headSha: eligibleHead,
        delivery: "starting-eligible-source",
      });
      const eligiblePrOverrides = {
        number: eligiblePr,
        body: `Closes #${eligibleIssue}`,
        head: { sha: eligibleHead, ref: `jumi/issue-${eligibleIssue}-work`, repo: { full_name: `${OWNER}/${REPO}` } },
      };
      const seedRed = forge({ pr: eligiblePrOverrides });
      const seeded = await tick(enqueueFaultStore(store, "before"), seedRed.api, NOW);
      expect(seeded.deferred).toBe(1);
      expect((await readPiFollowupAbortRecovery(store, eligibleSource))?.state).toBe("starting");
      const raceA = forge({ pr: eligiblePrOverrides });
      const raceB = forge({ pr: eligiblePrOverrides });
      const [a, b] = await Promise.all([
        tick(new PgReviewJobStore(sql), raceA.api, NOW + MINUTE),
        tick(new PgReviewJobStore(sql), raceB.api, NOW + MINUTE),
      ]);
      expect(a.queued + b.queued).toBe(1);
      expect(
        (await store.listInflight(20)).filter((row) => row.prNumber === eligiblePr && row.kind === "follow-up")
      ).toHaveLength(1);
      expect((await readPiFollowupAbortRecovery(store, eligibleSource))?.state).toBe("started");
      const after = await withFreshStore(async (fresh) => tick(fresh, raceA.api, NOW + 2 * MINUTE));
      expect(after.scanned).toBe(0);
      expect(after.queued).toBe(0);
      expect(
        (await store.listInflight(20)).filter((row) => row.prNumber === eligiblePr && row.kind === "follow-up")
      ).toHaveLength(1);
    });
  });

  test("failed and ambiguous claim writes reread durable state and retry only the missing effect", async () => {
    await withPiWorkerTemplate(async () => {
      const sourceId = await seedFailedRow({ prNumber: 1330, issueNumber: 80 });
      const red = forge();
      const claimBefore = faultyRecoveryStore(
        (query) => query.includes("INSERT INTO pi_followup_abort_recoveries"),
        "throw-before"
      );
      const failed = await tick(claimBefore, red.api, NOW);
      expect(failed.deferred).toBe(1);
      expect(red.calls.getPR).toBe(0);
      const rec = await readPiFollowupAbortRecovery(store, sourceId);
      expect(rec?.state).toBe("active");
      expect(rec?.dueAtMs).toBe(NOW + MINUTE);
      expect(rec?.error).toBe("pi worker failed: The operation was aborted.");

      const retried = await tick(claimBefore, red.api, NOW + MINUTE);
      expect(retried.queued).toBe(1);
      expect(red.calls.getPR).toBe(1);
      expect((await readPiFollowupAbortRecovery(store, sourceId))?.state).toBe("started");
      expect((await store.listInflight(20)).filter((row) => row.prNumber === 1330)).toHaveLength(1);

      const ambiguousSource = await seedFailedRow({
        prNumber: 1331,
        issueNumber: 81,
        headSha: HEAD_B,
        delivery: "ambiguous-claim",
      });
      const red2 = forge({
        pr: {
          body: "Closes #81",
          head: { sha: HEAD_B, ref: "jumi/issue-81-work", repo: { full_name: `${OWNER}/${REPO}` } },
        },
        issue: { state: "open", labels: [{ name: "jumi" }] },
      });
      const claimAfter = faultyRecoveryStore(
        (query) => query.includes("INSERT INTO pi_followup_abort_recoveries"),
        "throw-after"
      );
      const ambiguous = await tick(claimAfter, red2.api, NOW);
      expect(ambiguous.deferred).toBe(1);
      expect(red2.calls.getPR).toBe(0);
      const ambiguousRec = await readPiFollowupAbortRecovery(store, ambiguousSource);
      expect(ambiguousRec?.state).toBe("claimed");
      expect(ambiguousRec?.dueAtMs).toBe(NOW + MINUTE);

      const confirmed = await tick(claimAfter, red2.api, NOW + MINUTE);
      expect(confirmed.queued).toBe(1);
      expect(red2.calls.getPR).toBe(1);
      expect((await store.listInflight(20)).filter((row) => row.prNumber === 1331)).toHaveLength(1);
      const after = await withFreshStore(async (fresh) => tick(fresh, red2.api, NOW + 2 * MINUTE));
      expect(after.scanned).toBe(0);
      expect(after.queued).toBe(0);
      expect(red2.calls.getPR).toBe(1);
    });
  });

  test("failed and ambiguous defer writes keep the persisted deferral after reread", async () => {
    await withPiWorkerTemplate(async () => {
      const pending = forge({
        statuses: [{ context: "ci/build", state: "pending" }],
        checkRuns: [],
      });
      const sourceBefore = await seedFailedRow({ prNumber: 1340, issueNumber: 90 });
      const deferBefore = faultyRecoveryStore(
        (query) => query.includes("UPDATE pi_followup_abort_recoveries"),
        "throw-before"
      );
      const first = await tick(deferBefore, pending.api, NOW);
      expect(first.deferred).toBe(1);
      expect(pending.calls.getPR).toBe(1);
      const pendingRec = await readPiFollowupAbortRecovery(store, sourceBefore);
      expect(pendingRec?.state).toBe("claimed");
      expect(pendingRec?.deferrals).toBe(0);

      const early = await tick(deferBefore, pending.api, NOW + MINUTE - 1);
      expect(early.scanned).toBe(0);
      expect(pending.calls.getPR).toBe(1);
      const applied = await tick(deferBefore, pending.api, NOW + MINUTE);
      expect(applied.deferred).toBe(1);
      expect(pending.calls.getPR).toBe(1);
      const appliedRec = await readPiFollowupAbortRecovery(store, sourceBefore);
      expect(appliedRec?.state).toBe("active");
      expect(appliedRec?.dueAtMs).toBe(NOW + MINUTE);
      expect(appliedRec?.deferrals).toBe(1);

      const next = await tick(deferBefore, pending.api, NOW + MINUTE);
      expect(next.deferred).toBe(1);
      expect(pending.calls.getPR).toBe(2);
      expect((await readPiFollowupAbortRecovery(store, sourceBefore))?.dueAtMs).toBe(NOW + 3 * MINUTE);

      const sourceAfter = await seedFailedRow({
        prNumber: 1341,
        issueNumber: 91,
        headSha: HEAD_B,
        delivery: "ambiguous-defer",
      });
      const pending2 = forge({
        pr: {
          body: "Closes #91",
          head: { sha: HEAD_B, ref: "jumi/issue-91-work", repo: { full_name: `${OWNER}/${REPO}` } },
        },
        statuses: [{ context: "ci/build", state: "pending" }],
        checkRuns: [],
        issue: { state: "open", labels: [{ name: "jumi" }] },
      });
      const deferAfter = faultyRecoveryStore(
        (query) => query.includes("UPDATE pi_followup_abort_recoveries"),
        "throw-after"
      );
      const ambiguous = await tick(deferAfter, pending2.api, NOW);
      expect(ambiguous.deferred).toBe(1);
      expect(pending2.calls.getPR).toBe(1);
      const ambiguousRec = await readPiFollowupAbortRecovery(store, sourceAfter);
      expect(ambiguousRec?.state).toBe("active");
      expect(ambiguousRec?.dueAtMs).toBe(NOW + MINUTE);
      expect(ambiguousRec?.deferrals).toBe(1);
    });
  });

  test("failed and ambiguous retire writes reread and retire once across restart", async () => {
    await withPiWorkerTemplate(async () => {
      const sourceBefore = await seedFailedRow({ prNumber: 1350, issueNumber: 100 });
      const green = greenForge();
      const retireBefore = faultyRecoveryStore(
        (query) => query.includes("UPDATE pi_followup_abort_recoveries"),
        "throw-before"
      );
      const failed = await tick(retireBefore, green.api, NOW);
      expect(failed.settled).toBe(0);
      expect(green.calls.getPR).toBe(1);
      expect((await readPiFollowupAbortRecovery(store, sourceBefore))?.state).toBe("claimed");

      const applied = await tick(retireBefore, green.api, NOW + MINUTE);
      expect(applied.settled).toBe(1);
      expect(green.calls.getPR).toBe(1);
      const retiredRec = await readPiFollowupAbortRecovery(store, sourceBefore);
      expect(retiredRec?.state).toBe("retired");
      expect(retiredRec?.retiredReason).toBe("CI green");

      const red = forge({ pr: { number: 1350 } });
      const restartedBefore = await withFreshStore(async (fresh) => tick(fresh, red.api, NOW + 2 * MINUTE));
      expect(restartedBefore.scanned).toBe(0);
      expect(red.calls.getPR).toBe(0);

      const sourceAfter = await seedFailedRow({
        prNumber: 1351,
        issueNumber: 101,
        headSha: HEAD_B,
        delivery: "ambiguous-retire",
      });
      const green2 = greenForge({
        pr: {
          number: 1351,
          body: "Closes #101",
          head: { sha: HEAD_B, ref: "jumi/issue-101-work", repo: { full_name: `${OWNER}/${REPO}` } },
        },
        issue: { state: "open", labels: [{ name: "jumi" }] },
      });
      const retireAfter = faultyRecoveryStore(
        (query) => query.includes("UPDATE pi_followup_abort_recoveries"),
        "throw-after"
      );
      const ambiguous = await tick(retireAfter, green2.api, NOW);
      expect(ambiguous.settled).toBe(1);
      expect(green2.calls.getPR).toBe(1);
      expect((await readPiFollowupAbortRecovery(store, sourceAfter))?.state).toBe("retired");
      const red2 = forge();
      const after = await withFreshStore(async (fresh) => tick(fresh, red2.api, NOW + MINUTE));
      expect(after.scanned).toBe(0);
      expect(red2.calls.getPR).toBe(0);
    });
  });

  test("failed and ambiguous enqueue writes never refill a possible start", async () => {
    await withPiWorkerTemplate(async () => {
      const sourceBefore = await seedFailedRow({ prNumber: 1360, issueNumber: 110 });
      const red = forge();
      const enqueueBefore = enqueueFaultStore(store, "before");
      const failed = await tick(enqueueBefore, red.api, NOW);
      expect(failed.deferred).toBe(1);
      expect(red.calls.getPR).toBe(1);
      const startingRec = await readPiFollowupAbortRecovery(store, sourceBefore);
      expect(startingRec?.state).toBe("starting");
      expect(startingRec?.dueAtMs).toBe(NOW + MINUTE);
      expect((await store.listInflight(20)).filter((row) => row.prNumber === 1360)).toHaveLength(0);

      const early = await withFreshStore(async (fresh) => tick(fresh, red.api, NOW + MINUTE - 1));
      expect(early.scanned).toBe(0);
      expect(red.calls.getPR).toBe(1);
      const retried = await tick(store, red.api, NOW + MINUTE);
      expect(retried.queued).toBe(1);
      expect(red.calls.getPR).toBe(2);
      expect((await store.listInflight(20)).filter((row) => row.prNumber === 1360)).toHaveLength(1);
      expect((await readPiFollowupAbortRecovery(store, sourceBefore))?.state).toBe("started");

      const sourceAfter = await seedFailedRow({
        prNumber: 1361,
        issueNumber: 111,
        headSha: HEAD_B,
        delivery: "ambiguous-enqueue",
      });
      const red2 = forge({
        pr: {
          number: 1361,
          body: "Closes #111",
          head: { sha: HEAD_B, ref: "jumi/issue-111-work", repo: { full_name: `${OWNER}/${REPO}` } },
        },
        issue: { state: "open", labels: [{ name: "jumi" }] },
      });
      const enqueueAfter = enqueueFaultStore(store, "after");
      const ambiguous = await tick(enqueueAfter, red2.api, NOW);
      expect(ambiguous.queued).toBe(1);
      expect(red2.calls.getPR).toBe(1);
      expect((await readPiFollowupAbortRecovery(store, sourceAfter))?.state).toBe("started");
      const inflight = (await store.listInflight(20)).filter((row) => row.prNumber === 1361);
      expect(inflight).toHaveLength(1);
      const after = await withFreshStore(async (fresh) => tick(fresh, red2.api, NOW + 2 * MINUTE));
      expect(after.scanned).toBe(0);
      expect(after.queued).toBe(0);
      expect(red2.calls.getPR).toBe(1);
    });
  });

  test("second-abort exhaustion holds outside the 50-row window and in starting/pre-start revalidation", async () => {
    await withPiWorkerTemplate(async () => {
      const windowSource = await seedFailedRow({ prNumber: 1400, issueNumber: 120 });
      await sql.unsafe(
        `INSERT INTO review_jobs (
           job_key, kind, owner, repo, pr_number, head_sha, issue_number, delivery, state, attempt,
           error, harness_mode
         )
         SELECT 'window-review-' || g, 'review', $1, $2, 1400, $3, 120, 'window-review-' || g,
                'succeeded', 1, NULL, NULL
         FROM generate_series(1, 49) g`,
        [OWNER, REPO, HEAD]
      );
      await seedFailedRow({ prNumber: 1400, issueNumber: 120, delivery: "second-abort" });
      await sql.unsafe(
        `INSERT INTO review_jobs (
           job_key, kind, owner, repo, pr_number, head_sha, issue_number, delivery, state, attempt,
           error, harness_mode
         )
         SELECT 'window-review-late-' || g, 'review', $1, $2, 1400, $3, 120,
                'window-review-late-' || g, 'succeeded', 1, NULL, NULL
         FROM generate_series(1, 50) g`,
        [OWNER, REPO, HEAD]
      );
      const red = forge({ pr: { number: 1400, body: "Closes #120" } });
      const exhausted = await tick(store, red.api, NOW);
      expect(exhausted.exhausted).toBe(1);
      expect(exhausted.queued).toBe(0);
      expect(red.calls.getPR).toBe(0);
      expect((await readPiFollowupAbortRecovery(store, windowSource))?.state).toBe("exhausted");
      expect(await store.sits.get(OWNER, REPO, 120)).toMatchObject({ reason: "terminal-result" });
      expect((await store.listInflight(20)).filter((row) => row.prNumber === 1400)).toHaveLength(0);
      const redAfter = forge();
      const third = await withFreshStore(async (fresh) => tick(fresh, redAfter.api, NOW + MINUTE));
      expect(third.scanned).toBe(0);
      expect(third.queued).toBe(0);
      expect(redAfter.calls.getPR).toBe(0);

      const startingSource = await seedFailedRow({
        prNumber: 1401,
        issueNumber: 121,
        headSha: HEAD_B,
        delivery: "starting-source",
      });
      const redB = forge({
        pr: {
          number: 1401,
          body: "Closes #121",
          head: { sha: HEAD_B, ref: "jumi/issue-121-work", repo: { full_name: `${OWNER}/${REPO}` } },
        },
        issue: { state: "open", labels: [{ name: "jumi" }] },
      });
      const enqueueBefore = enqueueFaultStore(store, "before");
      const started = await tick(enqueueBefore, redB.api, NOW);
      expect(started.deferred).toBe(1);
      expect((await readPiFollowupAbortRecovery(store, startingSource))?.state).toBe("starting");
      await seedFailedRow({
        prNumber: 1401,
        issueNumber: 121,
        headSha: HEAD_B,
        delivery: "starting-second-abort",
      });
      const readsBefore = redB.calls.getPR;
      const startingExhausted = await tick(store, redB.api, NOW + MINUTE);
      expect(startingExhausted.exhausted).toBe(1);
      expect(startingExhausted.queued).toBe(0);
      expect(redB.calls.getPR).toBe(readsBefore);
      expect((await readPiFollowupAbortRecovery(store, startingSource))?.state).toBe("exhausted");
      expect((await store.listInflight(20)).filter((row) => row.prNumber === 1401)).toHaveLength(0);

      const preStartSource = await seedFailedRow({
        prNumber: 1402,
        issueNumber: 122,
        headSha: HEAD_C,
        delivery: "pre-start-source",
      });
      let prReads = 0;
      const preStartApi = forge({
        issue: { state: "open", labels: [{ name: "jumi" }] },
        getPR: async () => {
          prReads += 1;
          if (prReads === 1) {
            await seedFailedRow({
              prNumber: 1402,
              issueNumber: 122,
              headSha: HEAD_C,
              delivery: "pre-start-second-abort",
            });
          }
          return openPr({
            number: 1402,
            body: "Closes #122",
            head: { sha: HEAD_C, ref: "jumi/issue-122-work", repo: { full_name: `${OWNER}/${REPO}` } },
          });
        },
      });
      const preStart = await tick(store, preStartApi.api, NOW);
      expect(preStart.exhausted).toBe(1);
      expect(preStart.queued).toBe(0);
      expect((await readPiFollowupAbortRecovery(store, preStartSource))?.state).toBe("exhausted");
      expect(await store.sits.get(OWNER, REPO, 122)).toMatchObject({ reason: "terminal-result" });
      expect((await store.listInflight(20)).filter((row) => row.prNumber === 1402)).toHaveLength(0);

      const startingRaceSource = await seedFailedRow({
        prNumber: 1403,
        issueNumber: 123,
        delivery: "starting-race-source",
      });
      const racePr = {
        number: 1403,
        body: "Closes #123",
        head: { sha: HEAD, ref: "jumi/issue-123-work", repo: { full_name: `${OWNER}/${REPO}` } },
      };
      const raceRed = forge({ pr: racePr, issue: { state: "open", labels: [{ name: "jumi" }] } });
      const raceStarted = await tick(enqueueFaultStore(store, "before"), raceRed.api, NOW);
      expect(raceStarted.deferred).toBe(1);
      expect((await readPiFollowupAbortRecovery(store, startingRaceSource))?.state).toBe("starting");
      let seededSecond = false;
      const raceLive = forge({
        issue: { state: "open", labels: [{ name: "jumi" }] },
        getPR: async () => {
          if (!seededSecond) {
            seededSecond = true;
            await seedFailedRow({
              prNumber: 1403,
              issueNumber: 123,
              delivery: "starting-race-second-abort",
            });
          }
          return openPr(racePr);
        },
      });
      const raceExhausted = await withFreshStore(async (fresh) => tick(fresh, raceLive.api, NOW + MINUTE));
      expect(raceExhausted.exhausted).toBe(1);
      expect(raceExhausted.queued).toBe(0);
      expect((await readPiFollowupAbortRecovery(store, startingRaceSource))?.state).toBe("exhausted");
      expect(await store.sits.get(OWNER, REPO, 123)).toMatchObject({ reason: "terminal-result" });
      expect((await store.listInflight(20)).filter((row) => row.prNumber === 1403)).toHaveLength(0);
    });
  });

  test("owned repo-mutex exhaustion sit repairs durably across restart", async () => {
    await withPiWorkerTemplate(async () => {
      const firstId = await seedFailedRow({ prNumber: 1410, issueNumber: 130, delivery: "mutex-a" });
      await seedFailedRow({ prNumber: 1410, issueNumber: 130, delivery: "mutex-b" });
      await sql.unsafe(
        `INSERT INTO review_jobs (
           job_key, kind, owner, repo, pr_number, head_sha, issue_number, delivery, state, attempt, error
         ) VALUES ('review-live', 'review', $1, $2, 1410, $3, 130, 'review-live', 'queued', 1, NULL)`,
        [OWNER, REPO, HEAD]
      );
      await store.sits.remember(OWNER, REPO, 130, "repo-mutex");
      const red = forge();
      const exhausted = await tick(store, red.api, NOW);
      expect(exhausted.exhausted).toBe(1);
      expect(await store.sits.get(OWNER, REPO, 130)).toMatchObject({ reason: "repo-mutex" });
      expect((await readPiFollowupAbortRecovery(store, firstId))?.sitPending).toBe(true);

      await withFreshStore(async (fresh) => {
        const held = await tick(fresh, red.api, NOW + MINUTE);
        expect(held.exhausted).toBe(0);
        expect(await store.sits.get(OWNER, REPO, 130)).toMatchObject({ reason: "repo-mutex" });
        expect((await readPiFollowupAbortRecovery(store, firstId))?.dueAtMs).toBe(NOW + 2 * MINUTE);
      });
      await sql.unsafe(`UPDATE review_jobs SET state = 'succeeded' WHERE delivery = 'review-live'`);
      await withFreshStore(async (fresh) => {
        const repaired = await tick(fresh, red.api, NOW + 2 * MINUTE);
        expect(repaired.queued).toBe(0);
        expect(await store.sits.get(OWNER, REPO, 130)).toMatchObject({ reason: "terminal-result" });
        expect((await readPiFollowupAbortRecovery(fresh, firstId))?.sitPending).toBe(false);
      });
      const afterForge = forge();
      await withFreshStore(async (fresh) => {
        const after = await tick(fresh, afterForge.api, NOW + 3 * MINUTE);
        expect(after.scanned).toBe(0);
        expect(afterForge.calls.getPR).toBe(0);
      });
    });
  });

  test("a later abort on a superseded head still exhausts and writes the sit", async () => {
    await withPiWorkerTemplate(async () => {
      await seedFailedRow({ prNumber: 1420, issueNumber: 140, delivery: "superseded-source" });
      const laterId = await seedFailedRow({ prNumber: 1420, issueNumber: 140, delivery: "superseding-row" });
      await sql.unsafe(`UPDATE review_jobs SET state = 'succeeded', error = NULL WHERE id = $1`, [laterId]);
      const retiredForge = forge();
      const retired = await tick(store, retiredForge.api, NOW);
      expect(retired.queued).toBe(0);
      expect(retiredForge.calls.getPR).toBe(0);
      await sql.unsafe(
        `UPDATE review_jobs SET state = 'failed', error = 'pi worker failed: The operation was aborted.' WHERE id = $1`,
        [laterId]
      );
      const retryForge = forge();
      const exhausted = await withFreshStore(async (fresh) => tick(fresh, retryForge.api, NOW + 2 * MINUTE));
      expect(exhausted.exhausted).toBe(1);
      expect(exhausted.queued).toBe(0);
      expect(retryForge.calls.getPR).toBe(0);
      expect((await readPiFollowupAbortRecovery(store, laterId))?.state).toBe("exhausted");
      expect(await store.sits.get(OWNER, REPO, 140)).toMatchObject({ reason: "terminal-result" });
      await seedFailedRow({ prNumber: 1420, issueNumber: 140, delivery: "post-exhaustion" });
      const postForge = forge();
      const post = await withFreshStore(async (fresh) => tick(fresh, postForge.api, NOW + 3 * MINUTE));
      expect(post.scanned).toBe(0);
      expect(postForge.calls.getPR).toBe(0);
    });
  });

  test("a later abort behind a started recovery row still exhausts and writes the sit", async () => {
    await withPiWorkerTemplate(async () => {
      const sourceId = await seedFailedRow({ prNumber: 1425, issueNumber: 145, delivery: "started-source" });
      const pr = {
        number: 1425,
        body: "Closes #145",
        head: { sha: HEAD, ref: "jumi/issue-145-work", repo: { full_name: `${OWNER}/${REPO}` } },
      };
      const started = await tick(store, forge({ pr }).api, NOW);
      expect(started.queued).toBe(1);
      // The started recovery row sits after its source and before the later abort.
      await sql.unsafe(`UPDATE review_jobs SET state = 'succeeded', error = NULL WHERE delivery = $1`, [
        `pi-abort-retry:${sourceId}`,
      ]);
      const laterId = await seedFailedRow({ prNumber: 1425, issueNumber: 145, delivery: "started-later-abort" });
      const red = forge({ pr });
      const exhausted = await withFreshStore(async (fresh) => tick(fresh, red.api, NOW + 2 * MINUTE));
      expect(exhausted.exhausted).toBe(1);
      expect(exhausted.queued).toBe(0);
      expect(red.calls.getPR).toBe(0);
      expect((await readPiFollowupAbortRecovery(store, laterId))?.state).toBe("exhausted");
      expect(await store.sits.get(OWNER, REPO, 145)).toMatchObject({ reason: "terminal-result" });
      expect((await store.listInflight(20)).filter((row) => row.prNumber === 1425 && row.id === laterId)).toHaveLength(
        0
      );
    });
  });

  test("starting retry revalidates live head and pickup label across restart", async () => {
    await withPiWorkerTemplate(async () => {
      const sourceId = await seedFailedRow({ prNumber: 1430, issueNumber: 150, delivery: "starting-moved" });
      const red = forge();
      const failed = await tick(enqueueFaultStore(store, "before"), red.api, NOW);
      expect(failed.deferred).toBe(1);
      expect(red.calls.getPR).toBe(1);
      expect((await readPiFollowupAbortRecovery(store, sourceId))?.state).toBe("starting");
      const moved = forge({
        pr: {
          number: 1430,
          body: "Closes #150",
          head: { sha: "m".repeat(40), ref: "jumi/issue-150-work", repo: { full_name: `${OWNER}/${REPO}` } },
        },
      });
      const retired = await withFreshStore(async (fresh) => tick(fresh, moved.api, NOW + MINUTE));
      expect(retired.queued).toBe(0);
      expect(retired.settled).toBe(1);
      expect(moved.calls.getPR).toBe(1);
      expect((await store.listInflight(20)).filter((row) => row.prNumber === 1430)).toHaveLength(0);
      expect((await readPiFollowupAbortRecovery(store, sourceId))?.state).toBe("retired");

      const unlabeledId = await seedFailedRow({
        prNumber: 1431,
        issueNumber: 151,
        headSha: HEAD_B,
        delivery: "starting-unlabeled",
      });
      const redB = forge({
        pr: {
          number: 1431,
          body: "Closes #151",
          head: { sha: HEAD_B, ref: "jumi/issue-151-work", repo: { full_name: `${OWNER}/${REPO}` } },
        },
      });
      const failedB = await tick(enqueueFaultStore(store, "before"), redB.api, NOW);
      expect(failedB.deferred).toBe(1);
      const unlabeled = forge({
        pr: {
          number: 1431,
          body: "Closes #151",
          head: { sha: HEAD_B, ref: "jumi/issue-151-work", repo: { full_name: `${OWNER}/${REPO}` } },
        },
        issue: { state: "open", labels: [] },
      });
      const unlabeledResult = await withFreshStore(async (fresh) => tick(fresh, unlabeled.api, NOW + MINUTE));
      expect(unlabeledResult.queued).toBe(0);
      expect(unlabeledResult.settled).toBe(1);
      expect((await store.listInflight(20)).filter((row) => row.prNumber === 1431)).toHaveLength(0);
      expect((await readPiFollowupAbortRecovery(store, unlabeledId))?.state).toBe("retired");
    });
  });
});
