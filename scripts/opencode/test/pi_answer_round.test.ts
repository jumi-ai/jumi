import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readFollowUpLatch } from "../src/followup.ts";
import type { PiJobSeams } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeComment, makeIssueJob, makeRepo, makeUser, makeWorkerConfig } from "./fixtures.ts";
import { withWorkspace } from "./harness/temp.ts";

const GO_ENDPOINT = "https://opencode.ai/zen/go/v1";
const BOT = "jumi";
const OWNER = "kirmanak";
const REPO = "demo";
const PR = 19;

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
        const typed = next as { tool: string; args: Record<string, unknown> };
        const msg = {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-1", name: typed.tool, arguments: typed.args }],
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
      return (this as unknown as { streamSimple: (m: never, c: never) => never }).streamSimple(model, context);
    },
  };
  const provider = createProvider({
    id: "jumi-pi-answer-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-answer-loopback",
        baseUrl: "http://127.0.0.1/loopback",
        input: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 16000,
        maxTokens: 1000,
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
  const model = runtime.getModel("jumi-pi-answer-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function git(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error("git failed: " + String(proc.stderr));
  return String(proc.stdout).trim();
}

function jumiReviewBody(opts: { sha: string; question?: boolean; trailer?: string } = { sha: "x" }): string {
  const q = opts.question === false ? "All good." : "src/foo.ts:12: ❓ maintainer: please clarify the leftover scope?";
  const trailer = opts.trailer ?? "<!-- jumi-check: failure -->";
  const parts = [
    `<!-- jumi-review:${OWNER}/${REPO}#${PR} -->`,
    "### Jumi review",
    "",
    `Reviewed commit: \`${opts.sha}\``,
    "",
    q,
  ];
  if (trailer) parts.push(trailer);
  return parts.join("\n");
}

async function setupBareWithHead(): Promise<{ seed: string; bare: string; headSha: string }> {
  const seed = await mkdtemp(join(tmpdir(), "jumi-pi-ans-seed-"));
  const bare = await mkdtemp(join(tmpdir(), "jumi-pi-ans-bare-"));
  git(process.cwd(), ["init", "-q", seed]);
  git(seed, ["config", "user.email", "test@example.com"]);
  git(seed, ["config", "user.name", "test"]);
  await mkdir(join(seed, "src"), { recursive: true });
  await writeFile(join(seed, "src", "demo.ts"), "old\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "init"]);
  git(seed, ["branch", "-M", "main"]);
  const headSha = git(seed, ["rev-parse", "HEAD"]);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
  return { seed, bare, headSha };
}

function testPR(headSha: string, overrides: Record<string, unknown> = {}) {
  const repo = makeRepo();
  return {
    number: PR,
    title: "Fix the thing",
    body: "Fixes #12",
    state: "open" as const,
    merged: false,
    html_url: `https://example/${OWNER}/${REPO}/pulls/${PR}`,
    user: makeUser({ login: "alice" }),
    head: { label: `${OWNER}:jumi/issue-12-fix`, ref: "jumi/issue-12-fix", sha: headSha, repo, repo_id: repo.id },
    base: { label: `${OWNER}:main`, ref: "main", sha: "basesha" },
    ...overrides,
  };
}

async function runPiAnswerTick(opts: {
  forge: "gitea" | "github";
  trigger: { event: string; commentId?: number; reviewId?: number; sender: string };
  comments: ReturnType<typeof makeComment>[];
  reviews: { id: number; body: string; user: string; commit_id?: string }[];
  headSha: string;
  bare: string;
  extraConfig?: Record<string, unknown>;
  statuses?: { id: number; context: string; state: string }[];
}) {
  const home = await mkdtemp(join(tmpdir(), "jumi-pi-ans-home-"));
  const work = await mkdtemp(join(tmpdir(), "jumi-pi-ans-work-"));
  const store = new MemoryReviewJobStore();
  await store.setIssueSkipReason(OWNER, REPO, 12, "stuck: too many follow-up rounds");
  await store.skipLatches.put(
    { owner: OWNER, repo: REPO, issueNumber: 12 },
    {
      followup: {
        prNumber: PR,
        round: 3,
        lastHeadSha: opts.headSha,
        handledCommentIds: [],
        handledReviewIds: [],
        handledReviewFindings: [],
        updatedAt: "2026-09-11T00:00:00Z",
      },
    }
  );
  const pr = testPR(opts.headSha);
  const mappedReviews = opts.reviews.map((r) => ({
    id: r.id,
    body: r.body,
    content: r.body,
    user: makeUser({ login: r.user }),
    state: "REQUEST_CHANGES",
    type: "request_changes",
    commit_id: r.commit_id ?? opts.headSha,
    submitted_at: "2026-09-11T00:00:00Z",
    updated_at: "2026-09-11T00:00:00Z",
    created_at: "2026-09-11T00:00:00Z",
  }));
  const posted: { body: string }[] = [];
  const fake = makeIssueApi({
    getRepo: async () =>
      ({
        name: REPO,
        full_name: `${OWNER}/${REPO}`,
        html_url: `https://example/${OWNER}/${REPO}`,
        clone_url: opts.bare,
        default_branch: "main",
        owner: { login: OWNER },
        private: false,
      }) as never,
    getPR: async () => pr as never,
    listOpenPulls: async () => [pr as never] as never,
    listIssueComments: async () => opts.comments as never,
    listPullReviews: async () => mappedReviews as never,
    listPullReviewComments: async () => [] as never,
    listCommitStatuses: async () => (opts.statuses ?? []) as never,
    listCheckRuns: async () => [] as never,
    listActionJobs: async () => [] as never,
    getActionJobLogs: async () => "" as never,
    getRepoFile: async () => ({ found: false }) as never,
    listPullCommits: async () => [] as never,
    getPRFiles: async () => [] as never,
    getCollaboratorPermission: async () => ({ permission: "write" }) as never,
    createIssueComment: async (_o: string, _r: string, _n: number, body: string) => {
      posted.push({ body });
      return makeComment({ body }) as never;
    },
  } as never);
  const api = Object.assign(fake, { posted });
  await store.enqueueIssue(
    makeIssueJob({
      mode: "follow-up",
      prNumber: PR,
      headSha: opts.headSha,
      defaultBranch: "main",
      trigger: opts.trigger as never,
    })
  );
  let modelCalls = 0;
  const seams: PiJobSeams = {
    sandboxAvailable: true,
    sessionDepsFor: async () => {
      modelCalls += 1;
      const { runtime, model } = await makeLoopback([{ tool: "jumi_no_changes", args: { reason: "answered" } }]);
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
    prepareCheckout: async (dir: string) => {
      await rm(dir, { recursive: true, force: true });
      git(process.cwd(), ["clone", "-q", opts.bare, dir]);
      git(dir, ["checkout", "-qB", "jumi/issue-12-fix", "origin/main"]);
      return {
        branch: "jumi/issue-12-fix",
        env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
        cleanup: async () => undefined,
      };
    },
  };
  const logs: string[] = [];
  const config = makeWorkerConfig({
    workdir: work,
    home,
    harnessMode: "pi",
    forge: opts.forge,
    trustedSenderLogins: ["alice"],
    ...(opts.extraConfig ?? {}),
  } as never) as never;
  await processWorkerTick(
    store,
    config,
    api as never,
    "worker-1",
    {
      piDeployment: piDeployment() as never,
      piSeams: seams as never,
      followUp: async () => ({ status: "skipped" as const, reason: "legacy should not run on pi" }) as never,
    } as never,
    (m) => logs.push(m)
  );
  return { store, api, posted, logs, modelCalls, home, work };
}

describe("pi answer round past the round-cap latch", () => {
  test("gitea comment trigger runs one pi round and records handling", async () => {
    await withWorkspace(async () => {
      const { bare, headSha } = await setupBareWithHead();
      try {
        const human = makeComment({ id: 101, body: "here is the answer", user: makeUser({ login: "alice" }) });
        const { store, posted, logs, modelCalls } = await runPiAnswerTick({
          forge: "gitea",
          trigger: { event: "issue_comment", commentId: 101, sender: "alice" },
          comments: [human],
          reviews: [{ id: 900, body: jumiReviewBody({ sha: headSha }), user: BOT }],
          headSha,
          bare,
        });
        expect(modelCalls).toBe(1);
        expect(logs.some((l) => l.includes("answer round admitted"))).toBe(true);
        expect(posted.filter((p) => p.body.includes("did not act")).length).toBe(0);
        const latch = await store.readIssueSkipLatch(OWNER, REPO, 12);
        expect(latch.skipReason).toBe("stuck: too many follow-up rounds");
        const fl = await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: 12 });
        expect(fl.round).toBe(4);
        expect(fl.handledCommentIds).toContain(101);
        expect(fl.answerGrant).toMatchObject({ kind: "comment", id: 101 });
      } finally {
        await rm(bare, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  test("github comment trigger runs one pi round and records handling", async () => {
    await withWorkspace(async () => {
      const { bare, headSha } = await setupBareWithHead();
      try {
        const human = makeComment({ id: 101, body: "here is the answer", user: makeUser({ login: "alice" }) });
        const { store, posted, logs, modelCalls } = await runPiAnswerTick({
          forge: "github",
          trigger: { event: "issue_comment", commentId: 101, sender: "alice" },
          comments: [human],
          reviews: [{ id: 900, body: jumiReviewBody({ sha: headSha }), user: BOT }],
          headSha,
          bare,
        });
        expect(modelCalls).toBe(1);
        expect(logs.some((l) => l.includes("answer round admitted"))).toBe(true);
        expect(posted.filter((p) => p.body.includes("did not act")).length).toBe(0);
        const fl = await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: 12 });
        expect(fl.round).toBe(4);
        expect(fl.handledCommentIds).toContain(101);
        expect(fl.answerGrant).toMatchObject({ kind: "comment", id: 101 });
      } finally {
        await rm(bare, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  test("qualifying review trigger runs one pi round on gitea", async () => {
    await withWorkspace(async () => {
      const { bare, headSha } = await setupBareWithHead();
      try {
        const { store, posted, modelCalls } = await runPiAnswerTick({
          forge: "gitea",
          trigger: { event: "pull_request_review", reviewId: 202, sender: "alice" },
          comments: [],
          reviews: [
            { id: 900, body: jumiReviewBody({ sha: headSha }), user: BOT },
            { id: 202, body: "answer from review", user: "alice" },
          ],
          headSha,
          bare,
        });
        expect(modelCalls).toBe(1);
        expect(posted.filter((p) => p.body.includes("did not act")).length).toBe(0);
        const fl = await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: 12 });
        expect(fl.round).toBe(4);
        expect(fl.handledReviewIds).toContain(202);
        expect(fl.answerGrant).toMatchObject({ kind: "review", id: 202 });
      } finally {
        await rm(bare, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  test("untrusted sender starts no model and posts nothing on pi", async () => {
    await withWorkspace(async () => {
      const { bare, headSha } = await setupBareWithHead();
      try {
        const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
        const { posted, logs, modelCalls, store } = await runPiAnswerTick({
          forge: "github",
          trigger: { event: "issue_comment", commentId: 101, sender: "alice" },
          comments: [human],
          reviews: [{ id: 900, body: jumiReviewBody({ sha: headSha }), user: BOT }],
          headSha,
          bare,
          extraConfig: { trustedSenderLogins: ["bob"] },
        });
        expect(modelCalls).toBe(0);
        expect(posted.length).toBe(0);
        expect(logs.some((l) => l.includes("answer round admitted"))).toBe(false);
        const fl = await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: 12 });
        expect(fl.answerGrant).toBeUndefined();
        expect(fl.round).toBe(3);
      } finally {
        await rm(bare, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  test("no open question posts refusal without a pi round", async () => {
    await withWorkspace(async () => {
      const { bare, headSha } = await setupBareWithHead();
      try {
        const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
        const { posted, modelCalls, store } = await runPiAnswerTick({
          forge: "github",
          trigger: { event: "issue_comment", commentId: 101, sender: "alice" },
          comments: [human],
          reviews: [{ id: 900, body: jumiReviewBody({ sha: headSha, question: false }), user: BOT }],
          headSha,
          bare,
        });
        expect(modelCalls).toBe(0);
        expect(posted.filter((p) => p.body.includes("Jumi did not act on your comment 101")).length).toBe(1);
        const fl = await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: 12 });
        expect(fl.handledCommentIds).toContain(101);
        expect(fl.answerGrant).toBeUndefined();
        expect(fl.round).toBe(3);
      } finally {
        await rm(bare, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  test("already-handled trigger stays silent on pi", async () => {
    await withWorkspace(async () => {
      const { bare, headSha } = await setupBareWithHead();
      try {
        const home = await mkdtemp(join(tmpdir(), "jumi-pi-ans-home-"));
        const work = await mkdtemp(join(tmpdir(), "jumi-pi-ans-work-"));
        const store = new MemoryReviewJobStore();
        await store.setIssueSkipReason(OWNER, REPO, 12, "stuck: too many follow-up rounds");
        await store.skipLatches.put(
          { owner: OWNER, repo: REPO, issueNumber: 12 },
          {
            followup: {
              prNumber: PR,
              round: 3,
              lastHeadSha: headSha,
              handledCommentIds: [101],
              handledReviewIds: [],
              handledReviewFindings: [],
              updatedAt: "2026-09-11T00:00:00Z",
            },
          }
        );
        const pr = testPR(headSha);
        const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
        const posted: { body: string }[] = [];
        const fake = makeIssueApi({
          getRepo: async () =>
            ({
              name: REPO,
              full_name: `${OWNER}/${REPO}`,
              html_url: `https://example/${OWNER}/${REPO}`,
              clone_url: bare,
              default_branch: "main",
              owner: { login: OWNER },
              private: false,
            }) as never,
          getPR: async () => pr as never,
          listOpenPulls: async () => [pr as never] as never,
          listIssueComments: async () => [human] as never,
          listPullReviews: async () =>
            [
              {
                id: 900,
                body: jumiReviewBody({ sha: headSha }),
                content: jumiReviewBody({ sha: headSha }),
                user: makeUser({ login: BOT }),
                state: "REQUEST_CHANGES",
                type: "request_changes",
                commit_id: headSha,
                submitted_at: "2026-09-11T00:00:00Z",
                updated_at: "2026-09-11T00:00:00Z",
                created_at: "2026-09-11T00:00:00Z",
              },
            ] as never,
          listPullReviewComments: async () => [] as never,
          listCommitStatuses: async () => [] as never,
          listCheckRuns: async () => [] as never,
          listActionJobs: async () => [] as never,
          getActionJobLogs: async () => "" as never,
          getRepoFile: async () => ({ found: false }) as never,
          listPullCommits: async () => [] as never,
          getPRFiles: async () => [] as never,
          getCollaboratorPermission: async () => ({ permission: "write" }) as never,
          createIssueComment: async (_o: string, _r: string, _n: number, body: string) => {
            posted.push({ body });
            return makeComment({ body }) as never;
          },
        } as never);
        await store.enqueueIssue(
          makeIssueJob({
            mode: "follow-up",
            prNumber: PR,
            headSha,
            defaultBranch: "main",
            trigger: { event: "issue_comment", commentId: 101, sender: "alice" },
          })
        );
        let modelCalls = 0;
        const seams: PiJobSeams = {
          sandboxAvailable: true,
          sessionDepsFor: async () => {
            modelCalls += 1;
            const { runtime, model } = await makeLoopback([{ tool: "jumi_no_changes", args: { reason: "x" } }]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
          prepareCheckout: async (dir: string) => {
            await rm(dir, { recursive: true, force: true });
            git(process.cwd(), ["clone", "-q", bare, dir]);
            git(dir, ["checkout", "-qB", "jumi/issue-12-fix", "origin/main"]);
            return {
              branch: "jumi/issue-12-fix",
              env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
              cleanup: async () => undefined,
            };
          },
        };
        const logs: string[] = [];
        await processWorkerTick(
          store,
          makeWorkerConfig({
            workdir: work,
            home,
            harnessMode: "pi",
            forge: "gitea",
            trustedSenderLogins: ["alice"],
          } as never) as never,
          fake as never,
          "worker-1",
          { piDeployment: piDeployment() as never, piSeams: seams as never } as never,
          (m) => logs.push(m)
        );
        expect(modelCalls).toBe(0);
        expect(posted.length).toBe(0);
      } finally {
        await rm(bare, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  test("red CI plus a valid answer still runs one pi round", async () => {
    await withWorkspace(async () => {
      const { bare, headSha } = await setupBareWithHead();
      try {
        const human = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
        const { store, posted, modelCalls } = await runPiAnswerTick({
          forge: "github",
          trigger: { event: "issue_comment", commentId: 101, sender: "alice" },
          comments: [human],
          reviews: [{ id: 900, body: jumiReviewBody({ sha: headSha }), user: BOT }],
          headSha,
          bare,
          statuses: [{ id: 1, context: "build", state: "failure" }],
        });
        expect(modelCalls).toBe(1);
        expect(posted.filter((p) => p.body.includes("did not act")).length).toBe(0);
        const fl = await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: 12 });
        expect(fl.round).toBe(4);
        expect(fl.handledCommentIds).toContain(101);
      } finally {
        await rm(bare, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  test("a distinct delivery after the grant gets no second grant and no notice", async () => {
    await withWorkspace(async () => {
      const { bare, headSha } = await setupBareWithHead();
      const home = await mkdtemp(join(tmpdir(), "jumi-pi-ans-home-"));
      const work = await mkdtemp(join(tmpdir(), "jumi-pi-ans-work-"));
      const store = new MemoryReviewJobStore();
      await store.setIssueSkipReason(OWNER, REPO, 12, "stuck: too many follow-up rounds");
      await store.skipLatches.put(
        { owner: OWNER, repo: REPO, issueNumber: 12 },
        {
          followup: {
            prNumber: PR,
            round: 3,
            lastHeadSha: headSha,
            handledCommentIds: [],
            handledReviewIds: [],
            handledReviewFindings: [],
            updatedAt: "2026-09-11T00:00:00Z",
          },
        }
      );
      const pr = testPR(headSha);
      const firstHuman = makeComment({ id: 101, body: "answer", user: makeUser({ login: "alice" }) });
      const secondHuman = makeComment({ id: 102, body: "another", user: makeUser({ login: "alice" }) });
      let comments: ReturnType<typeof makeComment>[] = [firstHuman];
      const posted: { body: string }[] = [];
      const fake = makeIssueApi({
        getRepo: async () =>
          ({
            name: REPO,
            full_name: `${OWNER}/${REPO}`,
            html_url: `https://example/${OWNER}/${REPO}`,
            clone_url: bare,
            default_branch: "main",
            owner: { login: OWNER },
            private: false,
          }) as never,
        getPR: async () => pr as never,
        listOpenPulls: async () => [pr as never] as never,
        listIssueComments: async () => comments as never,
        listPullReviews: async () =>
          [
            {
              id: 900,
              body: jumiReviewBody({ sha: headSha }),
              content: jumiReviewBody({ sha: headSha }),
              user: makeUser({ login: BOT }),
              state: "REQUEST_CHANGES",
              type: "request_changes",
              commit_id: headSha,
              submitted_at: "2026-09-11T00:00:00Z",
              updated_at: "2026-09-11T00:00:00Z",
              created_at: "2026-09-11T00:00:00Z",
            },
          ] as never,
        listPullReviewComments: async () => [] as never,
        listCommitStatuses: async () => [] as never,
        listCheckRuns: async () => [] as never,
        listActionJobs: async () => [] as never,
        getActionJobLogs: async () => "" as never,
        getRepoFile: async () => ({ found: false }) as never,
        listPullCommits: async () => [] as never,
        getPRFiles: async () => [] as never,
        getCollaboratorPermission: async () => ({ permission: "write" }) as never,
        createIssueComment: async (_o: string, _r: string, _n: number, body: string) => {
          posted.push({ body });
          return makeComment({ body }) as never;
        },
      } as never);
      const makeSeams = (counter: { calls: number }): PiJobSeams => ({
        sandboxAvailable: true,
        sessionDepsFor: async () => {
          counter.calls += 1;
          const { runtime, model } = await makeLoopback([{ tool: "jumi_no_changes", args: { reason: "answered" } }]);
          return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
        },
        prepareCheckout: async (dir: string) => {
          await rm(dir, { recursive: true, force: true });
          git(process.cwd(), ["clone", "-q", bare, dir]);
          git(dir, ["checkout", "-qB", "jumi/issue-12-fix", "origin/main"]);
          return {
            branch: "jumi/issue-12-fix",
            env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
            cleanup: async () => undefined,
          };
        },
      });
      const config = makeWorkerConfig({
        workdir: work,
        home,
        harnessMode: "pi",
        forge: "github",
        trustedSenderLogins: ["alice"],
      } as never) as never;
      await store.enqueueIssue(
        makeIssueJob({
          mode: "follow-up",
          prNumber: PR,
          headSha,
          defaultBranch: "main",
          trigger: { event: "issue_comment", commentId: 101, sender: "alice" } as never,
        })
      );
      const firstCounter = { calls: 0 };
      await processWorkerTick(
        store,
        config,
        fake as never,
        "worker-1",
        {
          piDeployment: piDeployment() as never,
          piSeams: makeSeams(firstCounter) as never,
        } as never,
        () => undefined
      );
      expect(firstCounter.calls).toBe(1);
      const afterFirst = await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: 12 });
      expect(afterFirst.answerGrant).toMatchObject({ kind: "comment", id: 101 });
      expect(afterFirst.round).toBe(4);
      comments = [secondHuman];
      await store.enqueueIssue(
        makeIssueJob({
          delivery: "second-delivery",
          mode: "follow-up",
          prNumber: PR,
          headSha,
          defaultBranch: "main",
          trigger: { event: "issue_comment", commentId: 102, sender: "alice" } as never,
        })
      );
      const secondCounter = { calls: 0 };
      await processWorkerTick(
        store,
        config,
        fake as never,
        "worker-1",
        {
          piDeployment: piDeployment() as never,
          piSeams: makeSeams(secondCounter) as never,
        } as never,
        () => undefined
      );
      expect(secondCounter.calls).toBe(0);
      expect(posted.filter((p) => p.body.includes("did not act")).length).toBe(0);
      const afterSecond = await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: 12 });
      expect(afterSecond.answerGrant).toEqual(afterFirst.answerGrant);
      expect(afterSecond.round).toBe(4);
      await rm(bare, { recursive: true, force: true }).catch(() => undefined);
    });
  });
});
