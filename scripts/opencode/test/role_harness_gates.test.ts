import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { recoverPiFollowupAbortsOnTick } from "../src/pi_followup_abort_retry.ts";
import { handlePiReviewRequest } from "../src/pi_review_request.ts";
import { shouldEnqueuePushConflicts } from "../src/push_webhook.ts";
import { MemoryReviewJobStore, type ReviewJobRecord } from "../src/review_jobs.ts";
import {
  ENGINE_JOB_TEMPLATE_FILE_ENV,
  resolveRoleHarnessSelection,
  roleHarnessFromTemplateJson,
  WORKER_JOB_TEMPLATE_FILE_ENV,
} from "../src/role_harness.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeIssue, makeJob, makePR, makePushPayload, makeRepo, makeUser } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { withWorkspace } from "./harness/temp.ts";

const HEAD = "b".repeat(40);
const BOT = "jumi";

function template(mode: string): Record<string, unknown> {
  return {
    spec: {
      template: {
        spec: { containers: [{ name: "job", image: "img", env: [{ name: "JUMI_HARNESS_MODE", value: mode }] }] },
      },
    },
  };
}

function pushApi(detail: unknown, calls: number[]) {
  const repo = makeRepo();
  const pr = makePR({
    number: 55,
    title: "chore",
    body: "",
    user: makeUser({ login: "renovate" }),
    assignee: makeUser({ login: "jumi" }),
    assignees: [makeUser({ login: "jumi" })],
    head: { label: "o:feature", ref: "feature", sha: "candidate-head", repo, repo_id: repo.id },
  });
  return {
    api: makeIssueApi({
      listOpenPulls: async () => [pr],
      getIssue: async () => makeIssue(),
      getPR: (async (_owner: string, _repo: string, number: number) => {
        calls.push(number);
        if (typeof detail === "function") return (detail as (n: number) => unknown)(number);
        return detail;
      }) as never,
    }),
    pr,
  };
}

function policy(harnessMode?: string) {
  return {
    giteaUrl: "https://gitea.kirmanak.stream",
    allowedOrgs: ["kirmanak"],
    allowedRepos: [],
    botUsername: BOT,
    harnessMode,
  };
}

function abortRow(): ReviewJobRecord {
  const now = Date.now();
  return {
    id: 1,
    jobKey: `follow-up:kirmanak/demo#7:${HEAD}`,
    kind: "follow-up",
    owner: "kirmanak",
    repo: "demo",
    prNumber: 7,
    headSha: HEAD,
    issueNumber: 3,
    payload: { issueNumber: 3, generation: 1 } as never,
    delivery: "d1",
    state: "failed",
    attempt: 1,
    leasedBy: null,
    leasedUntil: null,
    resultMarkdown: null,
    resultRunner: null,
    resultReason: null,
    error: "pi worker failed: The operation was aborted.",
    pendingStatusAt: null,
    publishedAt: null,
    prUpdatedAt: null,
    cancelRequested: false,
    harnessMode: "pi",
    createdAt: now,
    updatedAt: now,
  } as ReviewJobRecord;
}

function abortForge() {
  return {
    getPR: async () => ({
      state: "open",
      merged: false,
      draft: false,
      title: "fix",
      body: "Closes #3",
      user: { login: "author" },
      head: { sha: HEAD, ref: "jumi/issue-3-work", repo: { full_name: "kirmanak/demo" } },
      base: { ref: "main" },
    }),
    getIssue: async () => ({ state: "open", labels: [{ name: "jumi" }], assignee: { login: BOT } }),
    listCommitStatuses: async () => [{ context: "build", state: "failure" }],
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
    getRepo: async () => ({ default_branch: "main" }),
    getRepoFile: async () => ({ found: false }),
    getCollaboratorPermission: async () => ({ permission: "write" }),
    listPullReviews: async () => [],
  };
}

describe("role harness selection", () => {
  test("template ambiguity, invalidity and split missing role input are unknown", () => {
    expect(roleHarnessFromTemplateJson(template("pi"))).toBe("pi");
    expect(roleHarnessFromTemplateJson(template("legacy"))).toBe("legacy");
    expect(roleHarnessFromTemplateJson(template("bogus"))).toBe("unknown");
    expect(
      roleHarnessFromTemplateJson({
        containers: [
          { env: [{ name: "JUMI_HARNESS_MODE", value: "pi" }] },
          { env: [{ name: "JUMI_HARNESS_MODE", value: "legacy" }] },
        ],
      })
    ).toBe("unknown");
  });

  test("a worker-only mount leaves engine unknown while worker follows the file", async () => {
    await withWorkspace(async (dir) => {
      const workerFile = join(dir, "worker.json");
      await writeFile(workerFile, JSON.stringify(template("pi")), "utf8");
      const env = { [WORKER_JOB_TEMPLATE_FILE_ENV]: workerFile };
      expect(await resolveRoleHarnessSelection({ role: "engine", fallbackMode: "pi", env })).toBe("unknown");
      expect(await resolveRoleHarnessSelection({ role: "worker", fallbackMode: "legacy", env })).toBe("pi");
      expect(await resolveRoleHarnessSelection({ role: "engine", fallbackMode: "pi", env: {} })).toBe("pi");
    });
  });
});

async function reviewSetup() {
  const store = new MemoryReviewJobStore();
  await store.enqueue(makeJob({ delivery: "d-1", owner: "kirmanak", repo: "demo", prNumber: 7, headSha: HEAD }));
  const leased = await store.lease("worker", 60_000);
  await store.saveResult(leased!.id, "worker", { kind: "error", error: "boom" });
  await store.markPublished(leased!.id, "worker", { state: "failed", reason: "boom" });
  const repo = makeRepo();
  const failure = `<!-- jumi-review:kirmanak/demo#7 -->\nReviewed commit: \`${HEAD}\`\n\n<!-- jumi-check: failure; 1 blocking -->`;
  const comments = [
    { id: 900, body: failure, user: { login: BOT }, created_at: "2026-05-23T00:00:00Z" },
    { id: 901, body: "/review\naccept risk", user: { login: "alice" }, created_at: "2026-05-24T00:00:00Z" },
  ];
  const api = {
    getPR: async () =>
      makePR({
        number: 7,
        state: "open",
        user: makeUser({ login: BOT }),
        labels: [{ name: "jumi" }],
        head: { label: "kirmanak:feature", ref: "jumi/issue-3-work", sha: HEAD, repo, repo_id: repo.id },
        base: { label: "kirmanak:main", ref: "main", sha: "basesha", repo, repo_id: repo.id },
      }),
    getRepo: async () => repo,
    getRepoFile: async () => ({ found: false }),
    getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
    listIssueComments: async () => comments,
    listPullReviews: async () => [],
    listCommitStatuses: async () => [{ context: "build", state: "success" as const }],
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
    getActionJobLogs: async () => "",
  };
  return {
    store,
    input: {
      api: api as never,
      store: store as never,
      policy: { botUsername: BOT, trustedSenderLogins: ["alice"], followupIgnoreLogins: [], harnessMode: "legacy" },
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      commentId: 901,
      commentBody: "/review\naccept risk",
      commentAuthor: "alice",
      commentCreatedAt: "2026-05-24T00:00:00Z",
      senderLogin: "alice",
      defaultBranch: "main",
      delivery: "delivery-1",
      home: "/tmp",
      log: () => undefined,
    },
  };
}

describe("split engine selection for trusted review requests", () => {
  test("engine template pi admits while a legacy router does not override it", async () => {
    await withWorkspace(async (dir) => {
      const engineFile = join(dir, "engine.json");
      await writeFile(engineFile, JSON.stringify(template("pi")), "utf8");
      await withEnv({ [ENGINE_JOB_TEMPLATE_FILE_ENV]: engineFile }, async () => {
        const { store, input } = await reviewSetup();
        const result = await handlePiReviewRequest(input);
        expect(result).toMatchObject({ handled: true, admitted: true });
        expect(store.rows.filter((row) => row.kind === "review" && row.state === "queued")).toHaveLength(1);
      });
    });
  });

  test("legacy engine or a worker-only mount keeps ordinary comment handling", async () => {
    await withWorkspace(async (dir) => {
      const engineFile = join(dir, "engine.json");
      const workerFile = join(dir, "worker.json");
      await writeFile(workerFile, JSON.stringify(template("pi")), "utf8");
      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: workerFile }, async () => {
        const { input } = await reviewSetup();
        const workerOnly = await handlePiReviewRequest({
          ...input,
          policy: { ...input.policy, harnessMode: "pi" },
        });
        expect(workerOnly).toEqual({ handled: false });
      });
      await writeFile(engineFile, JSON.stringify(template("legacy")), "utf8");
      await withEnv({ [ENGINE_JOB_TEMPLATE_FILE_ENV]: engineFile }, async () => {
        const { input } = await reviewSetup();
        const legacy = await handlePiReviewRequest({
          ...input,
          policy: { ...input.policy, harnessMode: "pi" },
        });
        expect(legacy).toEqual({ handled: false });
      });
    });
  });
});

describe("split worker selection for push clean-skip", () => {
  test("worker template pi skips a confirmed clean detail and rejects null/missing/stale fields", async () => {
    await withWorkspace(async (dir) => {
      const workerFile = join(dir, "worker.json");
      await writeFile(workerFile, JSON.stringify(template("pi")), "utf8");
      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: workerFile }, async () => {
        const payload = makePushPayload({ after: "push-tip" });
        const clean = pushApi(
          {
            state: "open",
            merged: false,
            mergeable: true,
            head: { sha: "candidate-head" },
            base: { ref: "main", sha: "push-tip" },
          },
          []
        );
        const skip = await shouldEnqueuePushConflicts(payload, policy("legacy"), clean.api);
        expect(skip).toEqual({ type: "skip", reason: "no managed jumi PRs" });

        const cases = [
          {
            state: "open",
            merged: false,
            mergeable: null,
            head: { sha: "candidate-head" },
            base: { ref: "main", sha: "push-tip" },
          },
          {
            state: "open",
            merged: false,
            mergeable: true,
            head: { sha: "other" },
            base: { ref: "main", sha: "push-tip" },
          },
          {
            state: "open",
            merged: false,
            mergeable: true,
            head: { sha: "candidate-head" },
            base: { ref: "main", sha: "old" },
          },
          { state: "open", mergeable: true, head: { sha: "candidate-head" }, base: { ref: "main", sha: "push-tip" } },
          undefined,
        ];
        for (const detail of cases) {
          const calls: number[] = [];
          const subject = pushApi(detail, calls);
          const decision = await shouldEnqueuePushConflicts(payload, policy("legacy"), subject.api);
          expect(decision.type).toBe("enqueue");
          expect(calls).toEqual([55]);
        }
      });
    });
  });

  test("a Pi router with legacy worker Jobs admits the clean detail", async () => {
    await withWorkspace(async (dir) => {
      const workerFile = join(dir, "worker.json");
      await writeFile(workerFile, JSON.stringify(template("legacy")), "utf8");
      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: workerFile }, async () => {
        const payload = makePushPayload({ after: "push-tip" });
        const subject = pushApi(
          {
            state: "open",
            merged: false,
            mergeable: true,
            head: { sha: "candidate-head" },
            base: { ref: "main", sha: "push-tip" },
          },
          []
        );
        const decision = await shouldEnqueuePushConflicts(payload, policy("pi"), subject.api);
        expect(decision.type).toBe("enqueue");
      });
    });
  });
});

describe("split worker selection for abort recovery", () => {
  test("worker template pi recovers a stamped abort despite a legacy router; legacy template stops", async () => {
    await withWorkspace(async (dir) => {
      const workerFile = join(dir, "worker.json");
      await withEnv({ [WORKER_JOB_TEMPLATE_FILE_ENV]: workerFile }, async () => {
        await writeFile(workerFile, JSON.stringify(template("pi")), "utf8");
        const store = new MemoryReviewJobStore();
        (store as unknown as { rows: ReviewJobRecord[] }).rows.push(abortRow());
        const first = await recoverPiFollowupAbortsOnTick({
          store: store as never,
          api: abortForge() as never,
          policy: { botUsername: BOT, home: "/tmp", forgeKind: "github", harnessMode: "legacy" },
          logger: () => undefined,
          nowMs: Date.now(),
        });
        expect(first.queued).toBe(1);

        const store2 = new MemoryReviewJobStore();
        (store2 as unknown as { rows: ReviewJobRecord[] }).rows.push(abortRow());
        await writeFile(workerFile, JSON.stringify(template("legacy")), "utf8");
        const second = await recoverPiFollowupAbortsOnTick({
          store: store2 as never,
          api: abortForge() as never,
          policy: { botUsername: BOT, home: "/tmp", forgeKind: "github", harnessMode: "pi" },
          logger: () => undefined,
          nowMs: Date.now(),
        });
        expect(second.queued).toBe(0);

        // Restoring valid selection takes effect without a restart.
        await writeFile(workerFile, JSON.stringify(template("pi")), "utf8");
        const third = await recoverPiFollowupAbortsOnTick({
          store: store2 as never,
          api: abortForge() as never,
          policy: { botUsername: BOT, home: "/tmp", forgeKind: "github", harnessMode: "legacy" },
          logger: () => undefined,
          nowMs: Date.now(),
        });
        expect(third.queued).toBe(1);
      });
    });
  });

  test("an engine-only mount leaves the worker role unknown", async () => {
    await withWorkspace(async (dir) => {
      const engineFile = join(dir, "engine.json");
      await writeFile(engineFile, JSON.stringify(template("pi")), "utf8");
      await withEnv({ [ENGINE_JOB_TEMPLATE_FILE_ENV]: engineFile }, async () => {
        const store = new MemoryReviewJobStore();
        (store as unknown as { rows: ReviewJobRecord[] }).rows.push(abortRow());
        const result = await recoverPiFollowupAbortsOnTick({
          store: store as never,
          api: abortForge() as never,
          policy: { botUsername: BOT, home: "/tmp", forgeKind: "github", harnessMode: "pi" },
          logger: () => undefined,
          nowMs: Date.now(),
        });
        expect(result.queued).toBe(0);
      });
    });
  });
});
