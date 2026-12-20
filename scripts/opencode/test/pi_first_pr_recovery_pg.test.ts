import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { JUMI_REVIEW_CONTEXT } from "../src/ci.ts";
import { makeIssueApi } from "../src/forge_fake.ts";
import { piFirstPrTaskFingerprint } from "../src/pi_first_pr_recovery.ts";
import { PgPiFirstPrPublicationStore, type PiFirstPrRecord } from "../src/pi_first_pr_store.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeIssueJob, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const GO_ENDPOINT = "https://opencode.ai/zen/go/v1";
const BRANCH = "jumi/issue-12-fix-the-thing";
const KEY = { forge: "github", owner: "kirmanak", repo: "demo", issueNumber: 12 };

function goCatalog(): PiProfileCatalog {
  return {
    "pi-go-spark": {
      provider: PI_GO_PROVIDER_ID,
      model: PI_GO_MODEL_ID,
      effort: "high",
      endpoint: GO_ENDPOINT,
      fundingPool: "go-pool",
      payer: "go-subscription",
      credentialRef: "env:EXAMPLE_GO_KEY",
      scopes: ["public"],
      sku: "contributor",
    },
  };
}

function piDeployment() {
  return { mode: "pi" as const, catalog: goCatalog(), allowlist: ["pi-go-spark"] };
}

type ScriptStep = { tool: string; args: Record<string, unknown> } | { text: string };

async function makeLoopback(steps: ScriptStep[]) {
  const queue = [...steps];
  const api = {
    streamSimple(model: never, _context: never) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const next = queue.shift() ?? { text: "done" };
        if ("text" in next) {
          const msg = {
            role: "assistant",
            content: [{ type: "text", text: (next as { text: string }).text }],
            api: (model as { api: string }).api,
            provider: (model as { provider: string }).provider,
            model: (model as { id: string }).id,
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
          };
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "stop", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        const msg = {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: `call-${Date.now()}-${Math.random()}`,
              name: (next as { tool: string }).tool,
              arguments: (next as { tool: string; args: Record<string, unknown> }).args,
            },
          ],
          api: (model as { api: string }).api,
          provider: (model as { provider: string }).provider,
          model: (model as { id: string }).id,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "toolUse",
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: msg } as never);
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: msg } as never);
        stream.push({
          type: "toolcall_end",
          contentIndex: 0,
          toolCall: (msg.content as Array<never>)[0],
          partial: msg,
        } as never);
        stream.push({ type: "done", reason: "toolUse", message: msg } as never);
        stream.end(msg as never);
      });
      return stream;
    },
    stream(model: never, context: never) {
      return (this as unknown as { streamSimple: (model: never, context: never) => never }).streamSimple(
        model,
        context
      );
    },
  };
  const provider = createProvider({
    id: "jumi-pi-first-pr-pg-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-first-pr-pg-loopback",
        baseUrl: "http://127.0.0.1/loopback",
        input: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 16_000,
        maxTokens: 1_000,
      },
    ],
    auth: {
      apiKey: {
        name: "loopback",
        resolve: async () => ({ auth: { type: "apiKey", key: "loopback-key" }, source: "test" }),
      },
    },
    api: api as never,
  } as never);
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false } as never);
  (runtime as unknown as { registerNativeProvider: (p: unknown) => void }).registerNativeProvider(provider);
  const model = runtime.getModel("jumi-pi-first-pr-pg-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function implementSteps(): ScriptStep[] {
  return [
    { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
    { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
    { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
  ];
}

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: (env ?? process.env) as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  return proc.stdout.toString().trim();
}

function pushedRecord(sha: string, generation = 0): PiFirstPrRecord {
  return {
    version: 1,
    phase: "pushed",
    jobId: 4242,
    delivery: "delivery-4242",
    generation,
    taskFingerprint: piFirstPrTaskFingerprint({
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      title: "Fix the thing",
      body: "Please implement this.",
    }),
    branch: BRANCH,
    verifiedSha: sha.toLowerCase(),
    base: "main",
    title: "Fix the thing",
    description: "fix the app",
    remaining: null,
    pickupLabel: "jumi",
    stamp: {
      profile: "pi-go-spark",
      role: "implement",
      model: PI_GO_MODEL_ID,
      fundingPool: "go-pool",
      payer: "go-subscription",
      outcome: "ok",
    },
    contributors: [{ type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID }],
    publisher: { type: PI_GO_PROVIDER_ID, model: PI_GO_MODEL_ID },
    schedulingAttempted: false,
    updatedAt: Date.now(),
  };
}

describePg("pi first-pr publication against real postgres", () => {
  let sql!: SqlClient;
  let restoreUnsandboxed: (() => void) | undefined;

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    await new PgReviewJobStore(sql).migrate();
  });

  afterEach(() => {
    restoreUnsandboxed?.();
    restoreUnsandboxed = undefined;
  });

  afterAll(async () => {
    restoreUnsandboxed?.();
    restoreUnsandboxed = undefined;
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(
      "TRUNCATE review_jobs, pi_first_pr_publications, pr_writer_provenance, pr_publication_intents, issue_skip_latches, follow_up_wake_causes, jumi_run_usage, role_gates RESTART IDENTITY CASCADE"
    );
    await new PgReviewJobStore(sql).migrate();
  });

  test("record survives restart and exactly one create claim wins", async () => {
    if (!pgDatabaseUrl) return;
    const sha = "c".repeat(40);
    const store = new PgPiFirstPrPublicationStore(sql);
    expect(await store.create(KEY, pushedRecord(sha))).toBe(true);
    // An active record blocks a competing create.
    expect(await store.create(KEY, pushedRecord(sha))).toBe(false);
    const reopened = new PgPiFirstPrPublicationStore(sql);
    const row = await reopened.get(KEY);
    expect(row?.record?.phase).toBe("pushed");
    expect(row?.record?.verifiedSha).toBe(sha);
    const claimed = { ...pushedRecord(sha), phase: "create-claimed" as const, updatedAt: Date.now() + 1 };
    const results = await Promise.all([
      reopened.transition(KEY, { expected: ["pushed"], record: claimed }),
      reopened.transition(KEY, { expected: ["pushed"], record: claimed }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    // A stale expected phase can never advance again.
    expect(await reopened.transition(KEY, { expected: ["pushed"], record: claimed })).toBe(false);
    const after = await reopened.get(KEY);
    expect(after?.record?.phase).toBe("create-claimed");
    // The same-phase scheduling claim is single-winner too: the second
    // concurrent claim sees `schedulingAttempted` already landed.
    const created = {
      ...pushedRecord(sha),
      phase: "created" as const,
      prNumber: 21,
      prUrl: "https://github.com/kirmanak/demo/pull/21",
      updatedAt: Date.now() + 2,
    };
    expect(await reopened.transition(KEY, { expected: ["create-claimed"], record: created })).toBe(true);
    const schedulingClaimed = { ...created, schedulingAttempted: true, updatedAt: Date.now() + 3 };
    const claimResults = await Promise.all([
      reopened.transition(KEY, { expected: ["created"], record: schedulingClaimed }),
      reopened.transition(KEY, { expected: ["created"], record: schedulingClaimed }),
    ]);
    expect(claimResults.filter(Boolean)).toHaveLength(1);
    expect((await reopened.get(KEY))?.record?.schedulingAttempted).toBe(true);
    // `create` never replaces an active row — same generation, older or
    // newer — and a stopped row is not replaceable either.
    expect(await reopened.create(KEY, pushedRecord(sha))).toBe(false);
    expect(await reopened.create(KEY, { ...pushedRecord(sha, 1), jobId: 5555 })).toBe(false);
    // Transfer/adopt is a CAS on expected owner, generation and phase within
    // the original generation; every mismatched guard refuses.
    const adopt = { expectedJobId: 4242, expectedGeneration: 0, expectedPhase: "created" as const, jobId: 5555 };
    expect(await reopened.adopt(KEY, { ...adopt, expectedJobId: 9999, updatedAt: Date.now() + 4 })).toBe(false);
    expect(await reopened.adopt(KEY, { ...adopt, expectedPhase: "pushed", updatedAt: Date.now() + 4 })).toBe(false);
    expect(await reopened.adopt(KEY, { ...adopt, expectedGeneration: 1, updatedAt: Date.now() + 4 })).toBe(false);
    expect(await reopened.adopt(KEY, { ...adopt, updatedAt: Date.now() + 5 })).toBe(true);
    const adopted = await reopened.get(KEY);
    expect(adopted?.record?.generation).toBe(0);
    expect(adopted?.record?.jobId).toBe(5555);
    expect(adopted?.record?.phase).toBe("created");
    expect(adopted?.record?.verifiedSha).toBe(sha);
    expect(adopted?.record?.branch).toBe(BRANCH);
    expect(adopted?.record?.base).toBe("main");
    expect(adopted?.record?.prNumber).toBe(21);
    expect(adopted?.record?.schedulingAttempted).toBe(true);
    // Stale owner/generation mutations cannot write; a created phase is
    // never demoted to stopped and no stale same-phase mutation lands.
    expect(await reopened.adopt(KEY, { ...adopt, jobId: 6666, updatedAt: Date.now() + 6 })).toBe(false);
    expect(
      await reopened.transition(KEY, { expected: ["created"], record: { ...adopted!.record!, phase: "stopped" } })
    ).toBe(false);
    expect(
      await reopened.transition(KEY, {
        expected: ["created"],
        record: { ...adopted!.record!, schedulingAttempted: false },
      })
    ).toBe(false);
    expect(await reopened.create(KEY, { ...pushedRecord(sha, 2), jobId: 6666 })).toBe(false);
    // Even a stopped row stays preserved as evidence: create never replaces it.
    const stopped = {
      ...pushedRecord(sha, 0),
      phase: "stopped" as const,
      jobId: 5555,
      stopReason: "manual reconciliation",
      updatedAt: Date.now() + 7,
    };
    expect(await reopened.transition(KEY, { expected: ["created"], record: stopped })).toBe(false);
    expect(await reopened.create(KEY, pushedRecord(sha, 0))).toBe(false);
    expect((await reopened.get(KEY))?.record?.phase).toBe("created");
  }, 30000);

  test("same-generation transfer rebinds an active record exactly once under concurrent jobs", async () => {
    if (!pgDatabaseUrl) return;
    const sha = "d".repeat(40);
    const store = new PgPiFirstPrPublicationStore(sql);
    expect(await store.create(KEY, pushedRecord(sha))).toBe(true);
    const results = await Promise.all([
      store.transfer(KEY, {
        expectedJobId: 4242,
        expectedGeneration: 0,
        expectedPhase: "pushed",
        jobId: 5555,
        updatedAt: Date.now() + 1,
      }),
      store.transfer(KEY, {
        expectedJobId: 4242,
        expectedGeneration: 0,
        expectedPhase: "pushed",
        jobId: 6666,
        updatedAt: Date.now() + 1,
      }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const row = await store.get(KEY);
    expect(row?.record?.generation).toBe(0);
    expect([5555, 6666]).toContain(row?.record?.jobId ?? -1);
    const winner = row?.record?.jobId ?? -1;
    expect(row?.record?.phase).toBe("pushed");
    expect(row?.record?.verifiedSha).toBe(sha);
    // The losing job's stale expected owner/generation can never transfer,
    // a newer generation cannot adopt, and no create replaces the row.
    expect(
      await store.transfer(KEY, {
        expectedJobId: 4242,
        expectedGeneration: 0,
        expectedPhase: "pushed",
        jobId: 7777,
        updatedAt: Date.now() + 2,
      })
    ).toBe(false);
    expect(
      await store.transfer(KEY, {
        expectedJobId: winner,
        expectedGeneration: 1,
        expectedPhase: "pushed",
        jobId: 7777,
        updatedAt: Date.now() + 2,
      })
    ).toBe(false);
    expect(await store.create(KEY, { ...pushedRecord(sha, 2), jobId: 7777 })).toBe(false);
  }, 30000);

  // One parameterized acceptance scenario, interrupted two ways: the
  // pre-push convention GET is rate-limited (wait before any model or push),
  // or the worker is lost immediately after push (the first recovery-stage
  // issue read fails). Both must resume after restart/reclaim and race wakes
  // with one model run, one push and one linked PR on the original SHA; the
  // post-push scenario also proves publication from the durable record with
  // its checkout removed and no second model run.
  for (const scenario of [
    {
      name: "rate-limited convention GET before push: real worker tick waits then restart and race wakes create one PR with one implementation and one push",
      interruptImmediatelyAfterPush: false,
    },
    {
      name: "interruption immediately after push: real worker tick resumed by router reclaim after restart and checkout removal creates one PR with no second model run",
      interruptImmediatelyAfterPush: true,
    },
  ] as const) {
    test(scenario.name, async () => {
      if (!pgDatabaseUrl) return;
      restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
      const seed = await mkdtemp(join(tmpdir(), "jumi-pi-firstpr-pg-seed-"));
      const bare = await mkdtemp(join(tmpdir(), "jumi-pi-firstpr-pg-bare-"));
      const home = await mkdtemp(join(tmpdir(), "jumi-pi-firstpr-pg-home-"));
      const work = await mkdtemp(join(tmpdir(), "jumi-pi-firstpr-pg-work-"));
      try {
        git(process.cwd(), ["init", "-q", seed]);
        git(seed, ["config", "user.email", "test@example.com"]);
        git(seed, ["config", "user.name", "test"]);
        await writeFile(join(seed, "app.txt"), "broken\n");
        git(seed, ["add", "-A"]);
        git(seed, ["commit", "-qm", "init"]);
        git(seed, ["branch", "-M", "main"]);
        git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);

        const bareSha = (branch: string): string | undefined => {
          try {
            return git(bare, ["rev-parse", "--verify", `refs/heads/${branch}`]) || undefined;
          } catch {
            return undefined;
          }
        };

        let modelCalls = 0;
        let checkoutCalls = 0;
        // Injected clock: the pi seams and the worker ticks read fakeNow, so
        // the rate-limit wait, the reclaim expiry and the durable record
        // timestamps all advance only when the test advances it.
        let fakeNow = Date.now();
        let conventionRateLimited = false;
        let conventionConsumed = false;
        // Immediately-after-push scenario: the first recovery-stage issue
        // read once the branch exists on the bare remote fails, interrupting
        // publication before the convention GET. Earlier issue reads (before
        // the push) pass because the branch does not exist yet.
        let getIssueFailuresAfterPush = scenario.interruptImmediatelyAfterPush ? 1 : 0;
        const conventionRateLimitError = (): Error => {
          const err = new Error(
            "GitHub API GET /repos/kirmanak/demo/contents/.jumi.yml \u2192 403: API rate limit exceeded"
          );
          (err as unknown as { githubRateLimit: unknown }).githubRateLimit = {
            status: 403,
            isRateLimit: true,
            remaining: "0",
            resetAtMs: fakeNow + 60_000,
            retryAfterMs: 1_000,
          };
          return err;
        };
        const createCalls: Array<{ head: string; base: string; body: string }> = [];
        const scheduleCalls: number[] = [];
        const pulls: Array<Record<string, unknown>> = [];

        const base = makeIssueApi({
          getRepo: async (owner: string, repo: string) => {
            if (owner === "kirmanak" && repo === "jumi-config") {
              return {
                name: "jumi-config",
                full_name: "kirmanak/jumi-config",
                html_url: "https://github.com/kirmanak/jumi-config",
                clone_url: "https://github.com/kirmanak/jumi-config.git",
                default_branch: "main",
                owner: { login: "kirmanak" },
              };
            }
            return {
              name: "demo",
              full_name: "kirmanak/demo",
              html_url: "https://github.com/kirmanak/demo",
              clone_url: "https://github.com/kirmanak/demo.git",
              default_branch: "main",
              owner: { login: "kirmanak" },
              private: false,
              allowAutoMerge: true,
              allowMergeCommit: true,
            };
          },
          getIssue: async () => {
            if (getIssueFailuresAfterPush > 0 && bareSha(BRANCH)) {
              getIssueFailuresAfterPush -= 1;
              throw new Error("GitHub API GET /repos/kirmanak/demo/issues/12 \u2192 500: boom");
            }
            return {
              number: 12,
              title: "Fix the thing",
              body: "Please implement this.",
              state: "open",
              html_url: "https://github.com/kirmanak/demo/issues/12",
              user: { login: "alice" },
              assignee: { login: "jumi" },
              assignees: [{ login: "jumi" }],
              updated_at: "2026-05-23T00:00:00Z",
              created_at: "2026-05-23T00:00:00Z",
              labels: ["jumi"],
            } as never;
          },
          getPR: async (_o: string, _r: string, n: number) =>
            (pulls.find((pr) => pr.number === n) ?? {
              number: n,
              title: "Fix the thing",
              body: "Fixes #12",
              state: "open",
              html_url: `https://github.com/kirmanak/demo/pull/${n}`,
              user: { login: "jumi" },
              head: {
                ref: BRANCH,
                sha: bareSha(BRANCH) ?? "d".repeat(40),
                repo: { full_name: "kirmanak/demo", clone_url: "https://github.com/kirmanak/demo.git" },
              },
              base: { ref: "main", sha: "basesha" },
              merged: false,
              created_at: "2026-05-23T00:00:00Z",
              updated_at: "2026-05-23T00:00:00Z",
              labels: [],
            }) as never,
          createPullRequest: async (
            _o: string,
            _r: string,
            input: { title: string; body: string; head: string; base: string }
          ) => {
            createCalls.push({ head: input.head, base: input.base, body: input.body });
            const pr: Record<string, unknown> = {
              number: 21,
              title: input.title,
              body: input.body,
              state: "open",
              html_url: "https://github.com/kirmanak/demo/pull/21",
              user: { login: "jumi" },
              head: {
                ref: input.head,
                sha: bareSha(input.head) ?? "d".repeat(40),
                repo: { full_name: "kirmanak/demo", clone_url: "https://github.com/kirmanak/demo.git" },
              },
              base: { ref: input.base, sha: "basesha" },
              merged: false,
              created_at: "2026-05-23T00:00:00Z",
              updated_at: "2026-05-23T00:00:00Z",
              labels: [],
            };
            pulls.push(pr);
            return pr as never;
          },
          listIssueDependencies: async () => {
            if (!scenario.interruptImmediatelyAfterPush && !conventionConsumed) {
              conventionConsumed = true;
              conventionRateLimited = true;
            }
            return [] as never;
          },
          listOpenPulls: async () => [] as never,
        });
        const anyApi = base as unknown as Record<string, unknown>;
        anyApi["getBranchHeadSha"] = async (_o: string, _r: string, branch: string) => {
          const sha = bareSha(branch);
          if (!sha) throw new Error(`GitHub API GET /repos/kirmanak/demo/branches/${branch} → 404: Not Found`);
          return sha;
        };
        anyApi["listPulls"] = async () => [...pulls];
        anyApi["getRepoFile"] = async () => {
          if (conventionRateLimited) throw conventionRateLimitError();
          return { found: true, content: "automerge: true\n" };
        };
        anyApi["getPRFiles"] = async () => [];
        anyApi["getBranch"] = async () => ({
          protected: true,
          enableStatusCheck: true,
          requiredContexts: [JUMI_REVIEW_CONTEXT],
        });
        anyApi["scheduleAutoMerge"] = async (_o: string, _r: string, prNumber: number) => {
          scheduleCalls.push(prNumber);
        };
        anyApi["cancelAutoMerge"] = async () => false;
        anyApi["findStickyIssueComment"] = async () => undefined;
        anyApi["createIssueComment"] = async () => ({
          id: 1,
          body: "",
          user: { login: "jumi" },
          created_at: "",
          updated_at: "",
        });
        anyApi["updateIssueComment"] = async () => ({
          id: 1,
          body: "",
          user: { login: "jumi" },
          created_at: "",
          updated_at: "",
        });
        anyApi["listIssueComments"] = async () => [];
        anyApi["listIssueTimeline"] = async () => [];
        anyApi["getCollaboratorPermission"] = async () => ({ permission: "write", role_name: "write" });
        anyApi["addIssueLabel"] = async () => undefined;

        const seams: PiJobSeams = {
          sandboxAvailable: true,
          nowMs: () => fakeNow,
          sessionDepsFor: async (_route, _sessionId) => {
            modelCalls += 1;
            const { runtime, model } = await makeLoopback(implementSteps());
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
          prepareCheckout: async (workdir: string) => {
            checkoutCalls += 1;
            await rm(workdir, { recursive: true, force: true });
            git(process.cwd(), ["clone", "-q", bare, workdir]);
            git(workdir, ["checkout", "-qb", BRANCH, "origin/main"]);
            return {
              branch: BRANCH,
              env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
              cleanup: async () => undefined,
            };
          },
        };
        const config = makeWorkerConfig({ workdir: work, home, harnessMode: "pi", forge: "github" });
        const extras = {
          implement: (async () => {
            throw new Error("must not spawn legacy on pi");
          }) as never,
          followUp: (async () => {
            throw new Error("must not spawn legacy on pi");
          }) as never,
          conflict: (async () => {
            throw new Error("must not spawn legacy on pi");
          }) as never,
          piDeployment: piDeployment(),
          piSeams: seams,
          now: () => fakeNow,
        };

        const storeA = new PgReviewJobStore(sql);
        await storeA.enqueueIssue(makeIssueJob());
        const jobRow = (await sql.unsafe("SELECT id FROM review_jobs")) as Array<{ id: unknown }>;
        const jobId = Number(jobRow[0]!.id);
        await processWorkerTick(storeA, config, base as unknown as never, "worker-a", extras, () => undefined);
        const checkoutDir = join(work, "jumi-pi-kirmanak-demo-12");
        const firstSha = bareSha(BRANCH);
        if (scenario.interruptImmediatelyAfterPush) {
          expect(firstSha).toBeTruthy();
          expect(createCalls).toHaveLength(0);
          expect(modelCalls).toBe(1);
          const recordA = await storeA.firstPrPublications.get(KEY);
          expect(recordA?.record?.phase).toBe("pushed");
          expect(recordA?.record?.verifiedSha).toBe(firstSha);
          expect(conventionRateLimited).toBe(false);
          expect(getIssueFailuresAfterPush).toBe(0);
          expect(checkoutCalls).toBe(1);
          // Remove the checkout entirely: the retry must publish from the
          // durable record alone, without cloning or running the model again.
          expect(existsSync(checkoutDir)).toBe(true);
          await rm(checkoutDir, { recursive: true, force: true });
          expect(existsSync(checkoutDir)).toBe(false);
        } else {
          expect(firstSha).toBeUndefined();
          expect(createCalls).toHaveLength(0);
          expect(modelCalls).toBe(0);
          expect(checkoutCalls).toBe(0);
          expect(existsSync(checkoutDir)).toBe(false);
          expect(await storeA.firstPrPublications.get(KEY)).toBeUndefined();
          expect(conventionRateLimited).toBe(true);
          const waiting = await storeA.get(jobId);
          expect(waiting?.state).toBe("queued");
          expect(waiting?.error ?? "").toContain("github-rate-limit-wait");
        }
        conventionRateLimited = false;
        getIssueFailuresAfterPush = 0;
        fakeNow += 120_000;

        // Restart: a fresh store on the same database, the dead attempt marked
        // leased-expired on the injected clock, then the router reclaim
        // requeues the same row. A duplicate delivery wakes the same row.
        const storeB = new PgReviewJobStore(sql);
        await sql.unsafe(
          "UPDATE review_jobs SET state = 'leased', leased_by = 'dead-pod', leased_until = $2::timestamptz WHERE id = $1",
          [jobId, new Date(fakeNow - 1_000).toISOString()]
        );
        const reclaimed = await storeB.reclaimExpired(10, new Date(fakeNow), 60_000, ["implement"]);
        expect(reclaimed.requeued.map((row) => row.id)).toContain(jobId);
        await storeB.enqueueIssue(makeIssueJob({ delivery: "delivery-duplicate" }));
        // Duplicate wakes race the lease: exactly one tick wins the row and
        // publishes; the loser leases nothing.
        await Promise.all([
          processWorkerTick(storeB, config, base as unknown as never, "worker-b1", extras, () => undefined),
          processWorkerTick(storeB, config, base as unknown as never, "worker-b2", extras, () => undefined),
        ]);

        const row = await storeB.get(jobId);
        expect(row?.state).toBe("succeeded");
        expect(modelCalls).toBe(1);
        expect(checkoutCalls).toBe(1);
        expect(existsSync(checkoutDir)).toBe(!scenario.interruptImmediatelyAfterPush);
        expect(createCalls).toHaveLength(1);
        expect(createCalls[0]?.head).toBe(BRANCH);
        expect(createCalls[0]?.base).toBe("main");
        expect(createCalls[0]?.body).toContain("Fixes #12");
        expect(scheduleCalls).toEqual([21]);
        const pushedSha = bareSha(BRANCH);
        expect(pushedSha).toBeTruthy();
        if (scenario.interruptImmediatelyAfterPush) expect(pushedSha).toBe(firstSha);
        const finalRecord = await storeB.firstPrPublications.get(KEY);
        expect(finalRecord?.record?.phase).toBe("created");
        expect(finalRecord?.record?.verifiedSha).toBe(pushedSha);
        expect(finalRecord?.record?.updatedAt).toBe(fakeNow);
        const lookup = await storeB.provenance.lookupByHead("github", "kirmanak", "demo", pushedSha!);
        expect(lookup.status).toBe("known");
        expect(lookup.contributors.length).toBeGreaterThan(0);
      } finally {
        await rm(seed, { recursive: true, force: true });
        await rm(bare, { recursive: true, force: true });
        await rm(home, { recursive: true, force: true });
        await rm(work, { recursive: true, force: true });
      }
    }, 30000);
  }
});
