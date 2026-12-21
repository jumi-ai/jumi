import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FORGE_CAPABILITIES } from "../src/forge_capabilities.ts";
import { pickupPolicyForForge } from "../src/github_webhook.ts";
import { enqueueFollowUpFromReview, TOO_MANY_FOLLOWUP_ROUNDS } from "../src/handover.ts";
import { kickReasonOf } from "../src/kick.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { recordPendingHandover, resumePendingHandoffs } from "../src/review_handover_pending.ts";
import { MemoryReviewJobStore, type ReviewJobRecord } from "../src/review_jobs.ts";
import { processEngineTick, reclaimExpiredJobs } from "../src/server.ts";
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

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 41;
const PR = 17;
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const FAILURE_MARKDOWN = "src/demo.ts:1: 🔴 bug: crash on empty input\n<!-- jumi-check: failure; 1 blocking -->";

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

function githubApi(opts: { repoYaml?: string; labels?: Array<{ name: string }>; headSha?: string } = {}) {
  const comments: string[] = [];
  const statuses: Array<{ state?: string; description?: string }> = [];
  const fake = makeReviewApi({
    capabilities: FORGE_CAPABILITIES.github,
    getRepo: async () => makeRepo({ default_branch: "main" }),
    getRepoFile: async (_owner: string, repo: string, path: string) => {
      if (path !== ".jumi.yml" || repo !== REPO) return { found: false as const };
      return opts.repoYaml !== undefined ? { found: true as const, content: opts.repoYaml } : { found: false as const };
    },
    getPR: async () =>
      makePR({
        number: PR,
        body: `Fixes #${ISSUE}`,
        user: makeUser({ login: "alice" }),
        head: makeBranch({ ref: "feature", sha: opts.headSha ?? HEAD, repo: makeRepo() }),
      }),
    getIssue: async () =>
      makeIssue({
        number: ISSUE,
        state: "open",
        labels: opts.labels ?? [{ name: "jumi" }],
      }),
    getPRFiles: async () => [makeFile({ filename: "src/demo.ts", patch: "@@ -1 +1 @@\n-old\n+new" })],
    listCommitStatuses: async () => [{ id: 1, context: "ci/build", state: "success" }],
    listCheckRuns: async () =>
      [{ id: 2, context: "ci/test", status: "completed", conclusion: "success", state: "success" }] as never,
    listActionJobs: async () => [],
    listIssueComments: async () => [],
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
    createPullReview: async () => ({ id: 1 }),
    createIssueComment: async (_owner: string, _repo: string, _index: number, body: string) => {
      comments.push(body);
      return makeComment({ body });
    },
    updateIssueComment: async (_owner: string, _repo: string, id: number, body: string) => {
      comments.push(body);
      return makeComment({ id, body });
    },
    createCommitStatus: async (
      _owner: string,
      _repo: string,
      _sha: string,
      status: { state?: string; description?: string }
    ) => {
      statuses.push(status);
      return status as never;
    },
  });
  Object.assign(fake, {
    getBranch: async () => ({ protected: true, enableStatusCheck: true, requiredContexts: ["ci/build"] }),
  });
  return Object.assign(fake, { comments, statuses });
}

async function seedLatch(store: MemoryReviewJobStore, round: number, suggestionHold = false): Promise<void> {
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

async function leasedPiRow(store: MemoryReviewJobStore, markdown = FAILURE_MARKDOWN): Promise<ReviewJobRecord> {
  await store.enqueue(makeJob({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD, delivery: "d1" }));
  const leased = await store.lease("engine-1", 60_000);
  if (!leased) throw new Error("lease failed");
  await store.saveResult(leased.id, "engine-1", { kind: "markdown", markdown, harnessMode: "pi" });
  const row = await store.get(leased.id);
  if (!row) throw new Error("row missing");
  return row;
}

describe("GitHub Pi handover round-cap operator report", () => {
  const capCases = [
    { name: "equality", round: 3, deployment: 3, effective: 3, repoYaml: undefined },
    { name: "over cap", round: 4, deployment: 3, effective: 3, repoYaml: undefined },
    { name: "lower policy ceiling", round: 2, deployment: 3, effective: 2, repoYaml: "max_followup_rounds: 2\n" },
    { name: "zero policy ceiling", round: 0, deployment: 3, effective: 0, repoYaml: "max_followup_rounds: 0\n" },
  ] as const;

  for (const capCase of capCases) {
    test(`reports round, deployment and effective ceilings at cap (${capCase.name})`, async () => {
      const store = new MemoryReviewJobStore();
      await seedLatch(store, capCase.round);
      const row = await leasedPiRow(store);
      const api = githubApi(capCase.repoYaml ? { repoYaml: capCase.repoYaml } : {});
      const logs: string[] = [];
      const result = await enqueueFollowUpFromReview({
        store,
        api,
        row,
        ...pickupPolicyForForge("github", "jumi"),
        forgeKind: "github",
        handoverPath: "direct",
        published: { status: "posted", commentId: 1 },
        markdown: FAILURE_MARKDOWN,
        maxFollowupRounds: capCase.deployment,
        logger: (message) => logs.push(message),
      });
      expect(result).toBeUndefined();
      expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
      expect(logs).toContain("persist-insert skipped: round cap");
      expect(parseDiag(logs, "handover_round_cap")).toEqual({
        event: "handover_round_cap",
        owner: OWNER,
        repo: REPO,
        issue: String(ISSUE),
        pr: String(PR),
        sha: HEAD,
        review_job: String(row.id),
        path: "direct",
        round: String(capCase.round),
        deployment_ceiling: String(capCase.deployment),
        effective_ceiling: String(capCase.effective),
      });
      expect(api.comments).toEqual([`${stuckMarker(OWNER, REPO, PR)}\n${TOO_MANY_FOLLOWUP_ROUNDS}`]);
      // #1420 supersedes #1406's no-latch/no-sit outcome for this refusal.
      expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({
        generation: 0,
        skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
      });
      expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
      expect(await store.sits.get(OWNER, REPO, PR)).toBeUndefined();
    });
  }

  test("keeps the skip signal and hold resolution when reporting throws", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3, true);
    const row = await leasedPiRow(store);
    const api = githubApi();
    const logs: string[] = [];
    const result = await enqueueFollowUpFromReview({
      store,
      api,
      row,
      ...pickupPolicyForForge("github", "jumi"),
      forgeKind: "github",
      handoverPath: "direct",
      published: { status: "posted", commentId: 1 },
      markdown: FAILURE_MARKDOWN,
      maxFollowupRounds: 3,
      logger: (message) => {
        if (message.includes("event=handover_round_cap")) throw new Error("report boom");
        logs.push(message);
      },
    });
    expect(result).toBeUndefined();
    expect(logs).toContain("persist-insert skipped: round cap");
    expect(api.comments).toEqual([`${stuckMarker(OWNER, REPO, PR)}\n${TOO_MANY_FOLLOWUP_ROUNDS}`]);
    expect(api.statuses.at(-1)).toMatchObject({ state: "success" });
    expect(api.statuses.at(-1)?.description).toContain("follow-up skipped: round cap");
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toMatchObject({ reason: "implement-latch" });
  });

  test("does not report for green suggestions at the cap", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    const markdown = "src/demo.ts:1: 💡 simpler: drop the helper\n<!-- jumi-check: success; 1 suggestion -->";
    const row = await leasedPiRow(store, markdown);
    const api = githubApi();
    const logs: string[] = [];
    const result = await enqueueFollowUpFromReview({
      store,
      api,
      row,
      ...pickupPolicyForForge("github", "jumi"),
      forgeKind: "github",
      handoverPath: "direct",
      published: { status: "posted", commentId: 1 },
      markdown,
      maxFollowupRounds: 3,
      logger: (message) => logs.push(message),
    });
    expect(result).toBeUndefined();
    expect(logs).toContain("persist-insert skipped: round cap");
    expect(parseDiag(logs, "handover_round_cap")).toBeUndefined();
    // Green suggestions keep the #1406 sticky+skip only: no latch, no sit.
    expect(await store.readIssueSkipLatch(OWNER, REPO, ISSUE)).toEqual({ generation: 0, skipReason: null });
    expect(await store.sits.get(OWNER, REPO, ISSUE)).toBeUndefined();
  });

  test("does not report for moved head, lost pickup or invalid head settings", async () => {
    const scenarios = [
      {
        name: "moved head",
        api: () => githubApi({ headSha: "f".repeat(40) }),
        published: { status: "posted" as const, commentId: 1 },
      },
      {
        name: "lost pickup",
        api: () => githubApi({ labels: [] }),
        published: { status: "posted" as const, commentId: 1 },
      },
      {
        name: "invalid head settings",
        api: () => githubApi(),
        published: { status: "skipped" as const, reason: '.jumi.yml is invalid: unknown key "bogus_key"' },
      },
    ];
    for (const scenario of scenarios) {
      const store = new MemoryReviewJobStore();
      await seedLatch(store, 3);
      const row = await leasedPiRow(store);
      const logs: string[] = [];
      await enqueueFollowUpFromReview({
        store,
        api: scenario.api(),
        row,
        ...pickupPolicyForForge("github", "jumi"),
        forgeKind: "github",
        handoverPath: "direct",
        published: scenario.published,
        markdown: FAILURE_MARKDOWN,
        maxFollowupRounds: 3,
        logger: (message) => logs.push(message),
      });
      expect({ scenario: scenario.name, report: parseDiag(logs, "handover_round_cap") }).toEqual({
        scenario: scenario.name,
        report: undefined,
      });
      expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    }
  });

  test("does not report on cancellation or a later no-work skip", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    await store.enqueue(makeJob({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD, delivery: "d1" }));
    const leased = await store.lease("engine-1", 60_000);
    if (!leased) throw new Error("lease failed");
    await store.saveResult(leased.id, "engine-1", {
      kind: "markdown",
      markdown: FAILURE_MARKDOWN,
      harnessMode: "pi",
    });
    await store.markCancelled(leased.id, "engine-1");
    await recordPendingHandover(store, leased.id, "posted");
    const logs: string[] = [];
    const api = githubApi();
    const resumed = await resumePendingHandoffs(store, api, makeConfig({ forge: "github" }), (message) =>
      logs.push(message)
    );
    expect(resumed.completed).toBe(1);
    expect(parseDiag(logs, "handover_round_cap")).toBeUndefined();
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
  });

  test("engine completion logs the cap refusal with offline Pi and no worker insert", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      await withTempDirs(["jumi-handover-log-engine-"], async (workdir) => {
        await mkdir(join(workdir, "src"), { recursive: true });
        await writeFile(join(workdir, "src", "demo.ts"), "old\n");
        const store = new MemoryReviewJobStore();
        await seedLatch(store, 3);
        await store.enqueue(makeJob({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD, delivery: "d1" }));
        const api = githubApi();
        const logs: string[] = [];
        let sessions = 0;
        const catalog: PiProfileCatalog = {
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
        const steps: LoopbackStep[] = [
          {
            tool: "jumi_add_finding",
            args: { path: "src/demo.ts", line: 1, severity: "bug", title: "crash", body: "crash on empty input" },
          },
          { tool: "jumi_set_verdict", args: { state: "failure" } },
        ];
        const seams: PiJobSeams = {
          sandboxAvailable: true,
          workdirForReview: workdir,
          sessionDepsFor: async () => {
            sessions++;
            const { runtime, model } = await makeLoopback(`jumi-handover-memory-${sessions}`, steps);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] as const };
          },
        };
        const tick = await processEngineTick(
          store,
          makeConfig({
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
          }),
          api as never,
          "engine-1",
          {
            piDeployment: { mode: "pi" as const, catalog, allowlist: ["route-a"] },
            piSeams: seams,
          },
          (message) => logs.push(message)
        );
        expect(tick).toBe("processed");
        expect(sessions).toBe(1);
        const row = await store.get(1);
        expect(row?.state).toBe("succeeded");
        expect(row?.harnessMode).toBe("pi");
        expect(parseDiag(logs, "handover_round_cap")).toEqual({
          event: "handover_round_cap",
          owner: OWNER,
          repo: REPO,
          issue: String(ISSUE),
          pr: String(PR),
          sha: HEAD,
          review_job: "1",
          path: "direct",
          round: "3",
          deployment_ceiling: "3",
          effective_ceiling: "3",
        });
        expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
        expect(api.comments).toContain(`${stuckMarker(OWNER, REPO, PR)}\n${TOO_MANY_FOLLOWUP_ROUNDS}`);
        const reason = kickReasonOf(row!);
        expect(reason.length).toBeGreaterThan(0);
        const kick = await store.requeueKick({
          owner: OWNER,
          repo: REPO,
          prNumber: PR,
          headSha: HEAD,
          kick: reason,
          actor: "operator",
          idempotencyKey: "same-head-review-memory",
          delivery: "same-head-review-memory",
        });
        expect(kick.status).toBe("ok");
      });
    });
  });

  test("saved-result reclaim logs path saved-result on a fresh router config", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3);
    await store.enqueue(makeJob({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD, delivery: "d1" }));
    const leased = await store.lease("engine-1", 60_000);
    if (!leased) throw new Error("lease failed");
    await store.saveResult(leased.id, "engine-1", {
      kind: "markdown",
      markdown: FAILURE_MARKDOWN,
      runner: "pi:route-a",
      harnessMode: "pi",
    });
    const row = store.rows.find((entry) => entry.id === leased.id);
    if (!row) throw new Error("row missing");
    row.leasedUntil = Date.now() - 60_000;
    const api = githubApi();
    const logs: string[] = [];
    await reclaimExpiredJobs(
      store,
      api,
      makeConfig({ forge: "github", harnessMode: "legacy", maxFollowupRounds: 3 }),
      (message) => logs.push(message)
    );
    expect(store.rows.find((entry) => entry.id === leased.id)?.state).toBe("succeeded");
    expect(parseDiag(logs, "handover_round_cap")).toEqual({
      event: "handover_round_cap",
      owner: OWNER,
      repo: REPO,
      issue: String(ISSUE),
      pr: String(PR),
      sha: HEAD,
      review_job: String(leased.id),
      path: "saved-result",
      round: "3",
      deployment_ceiling: "3",
      effective_ceiling: "3",
    });
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    expect(api.comments).toContain(`${stuckMarker(OWNER, REPO, PR)}\n${TOO_MANY_FOLLOWUP_ROUNDS}`);
  });

  test("pending replay logs path pending-replay with the saved Pi review on a fresh router config", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 3, true);
    await store.enqueue(makeJob({ owner: OWNER, repo: REPO, prNumber: PR, headSha: HEAD, delivery: "d1" }));
    const leased = await store.lease("engine-1", 60_000);
    if (!leased) throw new Error("lease failed");
    await store.saveResult(leased.id, "engine-1", {
      kind: "markdown",
      markdown: FAILURE_MARKDOWN,
      runner: "pi:route-a",
      harnessMode: "pi",
    });
    await store.markPublishedWithHandover(leased.id, "engine-1", { state: "succeeded" }, "posted");
    const api = githubApi();
    const logs: string[] = [];
    const config = makeConfig({ forge: "github", harnessMode: "legacy", maxFollowupRounds: 3 });
    const first = await resumePendingHandoffs(store, api as never, config, (message) => logs.push(message));
    expect(first).toEqual({ completed: 1, failed: 0 });
    expect(parseDiag(logs, "handover_round_cap")).toEqual({
      event: "handover_round_cap",
      owner: OWNER,
      repo: REPO,
      issue: String(ISSUE),
      pr: String(PR),
      sha: HEAD,
      review_job: String(leased.id),
      path: "pending-replay",
      round: "3",
      deployment_ceiling: "3",
      effective_ceiling: "3",
    });
    expect(api.comments).toContain(`${stuckMarker(OWNER, REPO, PR)}\n${TOO_MANY_FOLLOWUP_ROUNDS}`);
    expect(api.statuses.at(-1)?.description).toContain("follow-up skipped: round cap");
    expect(store.rows.some((entry) => entry.kind === "follow-up")).toBe(false);
    const second = await resumePendingHandoffs(store, api as never, config, () => undefined);
    expect(second).toEqual({ completed: 0, failed: 0 });
  });

  test("below cap still enqueues the follow-up and reports nothing", async () => {
    const store = new MemoryReviewJobStore();
    await seedLatch(store, 2);
    const row = await leasedPiRow(store);
    const api = githubApi();
    const logs: string[] = [];
    const result = await enqueueFollowUpFromReview({
      store,
      api,
      row,
      ...pickupPolicyForForge("github", "jumi"),
      forgeKind: "github",
      handoverPath: "direct",
      published: { status: "posted", commentId: 1 },
      markdown: FAILURE_MARKDOWN,
      maxFollowupRounds: 3,
      logger: (message) => logs.push(message),
    });
    expect(result).toEqual({ key: `follow-up:${OWNER}/${REPO}#${PR}:${HEAD}`, queued: true });
    expect(parseDiag(logs, "handover_round_cap")).toBeUndefined();
    expect(store.rows.find((entry) => entry.kind === "follow-up")?.state).toBe("queued");
  });
});
