import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { makeReviewApi } from "../src/forge_fake.ts";
import { type PiJobSeams, runPiReviewJob } from "../src/pi_jobs.ts";
import type { ReviewApi } from "../src/ports.ts";
import { MemoryReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import { makeIssueJob } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";

const MARKER = "<!-- jumi-review:o/r#7 -->";
const GO_ENDPOINT = "https://opencode.ai/zen/go/v1";

function piDeployment() {
  return {
    mode: "pi" as const,
    catalog: {
      "pi-go-spark": {
        provider: "pi-go-spark",
        model: "loopback-1",
        effort: "high",
        endpoint: GO_ENDPOINT,
        fundingPool: "go-pool",
        payer: "go-subscription",
        credentialRef: "env:EXAMPLE_GO_KEY",
        scopes: ["public"],
        sku: "contributor",
      },
    } as never,
    allowlist: ["pi-go-spark"],
  };
}

type ScriptStep = { tool: string; args: Record<string, unknown> } | { text: string };

let restoreUnsandboxed: (() => void) | undefined;
afterEach(() => {
  restoreUnsandboxed?.();
  restoreUnsandboxed = undefined;
});

function gitEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
}

function git(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: gitEnv(),
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
}

function gitOut(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: gitEnv(),
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  return String(proc.stdout).trim();
}

async function makeLoopback(steps: ScriptStep[]) {
  const queue = [...steps];
  const api = {
    streamSimple(model: never, _context: never) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        const next: ScriptStep | { text: string } = queue.shift() ?? { text: "done" };
        if ("text" in next) {
          const msg = {
            role: "assistant",
            content: [{ type: "text", text: next.text }],
            api: (model as { api: string }).api,
            provider: (model as { provider: string }).provider,
            model: (model as { id: string }).id,
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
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
            { type: "toolCall", id: `call-${Date.now()}-${Math.random()}`, name: next.tool, arguments: next.args },
          ],
          api: (model as { api: string }).api,
          provider: (model as { provider: string }).provider,
          model: (model as { id: string }).id,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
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
    id: "jumi-pi-carry-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-carry-loopback",
        baseUrl: "http://127.0.0.1/loopback",
        input: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 16000,
        maxTokens: 1000,
      },
    ],
    auth: {
      apiKey: { name: "loopback", resolve: async () => ({ auth: { type: "apiKey", key: "k" }, source: "test" }) },
    },
    api: api as never,
  } as never);
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false } as never);
  (runtime as unknown as { registerNativeProvider: (p: unknown) => void }).registerNativeProvider(provider);
  const model = runtime.getModel("jumi-pi-carry-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function countingSeams(counter: { sessions: number }): PiJobSeams {
  return {
    sandboxAvailable: true,
    sessionDepsFor: async () => {
      counter.sessions++;
      const { runtime, model } = await makeLoopback([{ tool: "jumi_set_verdict", args: { state: "success" } }]);
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
  };
}

function stickyBody(sha: string, prose: string, checkLine: string): string {
  return `${MARKER}\n### Jumi review\n\nReviewed commit: \`${sha}\`\n\n${prose}\n\n${checkLine}`;
}

/**
 * Seed a real repo where `feature` (reviewed at p1) merges `main` (at
 * targetTip) into a merge commit. The PR owns `src/pr.ts`; the target
 * branch touches `src/target.ts` (disjoint) or appends to `src/pr.ts` at a
 * non-conflicting hunk (overlap) so the merge still resolves automatically.
 */
async function seedMergeRepo(dir: string, overlap: boolean): Promise<{ p1: string; targetTip: string; head: string }> {
  git(process.cwd(), ["init", "-q", dir]);
  await writeFile(join(dir, "src-pr.ts"), "line1\nline2\nline3\n");
  await writeFile(join(dir, "src-target.ts"), "target base\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  git(dir, ["branch", "-M", "main"]);
  git(dir, ["checkout", "-qb", "feature"]);
  await writeFile(join(dir, "src-pr.ts"), "line1-pr\nline2\nline3\n");
  git(dir, ["commit", "-qam", "pr change"]);
  const p1 = gitOut(dir, ["rev-parse", "HEAD"]);
  git(dir, ["checkout", "-q", "main"]);
  if (overlap) {
    await writeFile(join(dir, "src-pr.ts"), "line1\nline2\nline3\nline4-target\n");
  } else {
    await writeFile(join(dir, "src-target.ts"), "target changed\n");
  }
  git(dir, ["commit", "-qam", "target change"]);
  const targetTip = gitOut(dir, ["rev-parse", "HEAD"]);
  git(dir, ["checkout", "-q", "feature"]);
  git(dir, ["merge", "--no-ff", "-m", "merge main", "main"]);
  const head = gitOut(dir, ["rev-parse", "HEAD"]);
  return { p1, targetTip, head };
}

function carryApi(opts: {
  headSha: string;
  targetTipSha: string;
  previousBody: string;
  previousSha: string;
  statuses: Array<{ state: string; description?: string }>;
  bodies: string[];
  commitStatuses?: Array<{ id: number; context: string; status: "success" | "failure" | "pending" | "error" }>;
  settingsContent?: string;
  ownerSettingsContent?: string;
}): ReviewApi {
  return makeReviewApi({
    getRepo: async () => ({
      name: "demo",
      full_name: "o/r",
      html_url: "https://gitea.example/o/r",
      clone_url: "https://gitea.example/o/r.git",
      default_branch: "main",
      owner: { login: "o" },
      private: false,
    }),
    getPR: async () => ({
      number: 7,
      title: "Change",
      body: "body",
      state: "open",
      html_url: "https://gitea.example/o/r/pulls/7",
      user: { login: "alice" },
      head: {
        ref: "feature",
        sha: opts.headSha,
        repo: { full_name: "o/r", clone_url: "https://gitea.example/o/r.git" },
      },
      base: { ref: "main", sha: opts.targetTipSha },
      merged: false,
      created_at: "2026-05-23T00:00:00Z",
      updated_at: "2026-05-23T00:00:00Z",
    }),
    getPRFiles: async () => [
      {
        filename: "src-pr.ts",
        status: "modified",
        additions: 1,
        deletions: 1,
        changes: 2,
        patch: "@@ -1 +1 @@\n-line1\n+line1-pr",
      },
    ],
    listIssueComments: async () => [
      {
        id: 50,
        body: opts.previousBody,
        user: { login: "jumi" },
        created_at: "2026-05-23T00:00:00Z",
        updated_at: "2026-05-23T00:00:01Z",
      },
    ],
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
    listCommitStatuses: async () => opts.commitStatuses ?? [{ id: 1, context: "build", status: "success" }],
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
    getRepoFile: async (_o: string, r: string) => {
      if (r === "jumi-config") {
        return opts.ownerSettingsContent !== undefined
          ? { found: true, content: opts.ownerSettingsContent }
          : { found: false };
      }
      return opts.settingsContent !== undefined ? { found: true, content: opts.settingsContent } : { found: false };
    },
    createCommitStatus: async (_o, _r, _s, status) => {
      opts.statuses.push(status);
      return status;
    },
    createPullReview: async (_o, _r, _n, review) => {
      opts.bodies.push((review as { body?: string }).body ?? "");
      return { id: opts.bodies.length };
    },
    createIssueComment: async (_o, _r, _n, body) => {
      opts.bodies.push(body);
      return { id: opts.bodies.length, body } as never;
    },
  }) as unknown as ReviewApi;
}

describe("pi review carry", () => {
  test("clean target-branch merge carries the green verdict without a model session", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const dir = await mkdtemp(join(tmpdir(), "jumi-pi-carry-clean-"));
    try {
      const { p1, targetTip, head } = await seedMergeRepo(dir, false);
      const statuses: Array<{ state: string; description?: string }> = [];
      const bodies: string[] = [];
      const persisted: string[] = [];
      const counter = { sessions: 0 };
      const api = carryApi({
        headSha: head,
        targetTipSha: targetTip,
        previousBody: stickyBody(p1, "All good.", "<!-- jumi-check: success -->"),
        previousSha: p1,
        statuses,
        bodies,
      });
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: head,
        config: { workdir: dir, home: dir, giteaUrl: "https://gitea.example", giteaToken: "t", botUsername: "jumi" },
        api,
        logger: () => undefined,
        deployment: piDeployment(),
        persist: async (entry) => {
          if (entry.kind === "markdown") persisted.push(entry.markdown);
        },
        seams: { ...countingSeams(counter), workdirForReview: dir },
      });
      expect(counter.sessions).toBe(0);
      expect(result.status).toBe("posted");
      expect(persisted.join("\n")).toContain(p1);
      expect(bodies.join("\n").toLowerCase()).toContain("carried");
      expect(statuses.at(-1)?.state).toBe("success");
      expect(statuses.at(-1)?.description).toContain(p1.slice(0, 12));

      // A duplicate delivery of the same carried result republishes without a model.
      const carriedBody = bodies.join("\n");
      const counter2 = { sessions: 0 };
      const bodies2: string[] = [];
      const statuses2: Array<{ state: string; description?: string }> = [];
      const api2 = carryApi({
        headSha: head,
        targetTipSha: targetTip,
        previousBody: carriedBody,
        previousSha: p1,
        statuses: statuses2,
        bodies: bodies2,
      });
      const again = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: head,
        config: { workdir: dir, home: dir, giteaUrl: "https://gitea.example", giteaToken: "t", botUsername: "jumi" },
        api: api2,
        logger: () => undefined,
        deployment: piDeployment(),
        persist: async () => undefined,
        seams: { ...countingSeams(counter2), workdirForReview: dir },
      });
      expect(counter2.sessions).toBe(0);
      expect(again.status).toBe("posted");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("review_carry false opts out and runs the model instead of carrying", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const dir = await mkdtemp(join(tmpdir(), "jumi-pi-carry-optout-"));
    try {
      const { p1, targetTip, head } = await seedMergeRepo(dir, false);
      const statuses: Array<{ state: string; description?: string }> = [];
      const bodies: string[] = [];
      const counter = { sessions: 0 };
      const api = carryApi({
        headSha: head,
        targetTipSha: targetTip,
        previousBody: stickyBody(p1, "All good.", "<!-- jumi-check: success -->"),
        previousSha: p1,
        statuses,
        bodies,
        settingsContent: "review_carry: false\n",
      });
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: head,
        config: { workdir: dir, home: dir, giteaUrl: "https://gitea.example", giteaToken: "t", botUsername: "jumi" },
        api,
        logger: () => undefined,
        deployment: piDeployment(),
        persist: async () => undefined,
        seams: { ...countingSeams(counter), workdirForReview: dir },
      });
      expect(counter.sessions).toBeGreaterThan(0);
      expect(result.status).toBe("posted");
      expect(bodies.join("\n")).not.toContain("Carried forward from");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("overlapping PR path runs the model instead of carrying", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const dir = await mkdtemp(join(tmpdir(), "jumi-pi-carry-overlap-"));
    try {
      const { p1, targetTip, head } = await seedMergeRepo(dir, true);
      const statuses: Array<{ state: string; description?: string }> = [];
      const bodies: string[] = [];
      const counter = { sessions: 0 };
      const api = carryApi({
        headSha: head,
        targetTipSha: targetTip,
        previousBody: stickyBody(p1, "All good.", "<!-- jumi-check: success -->"),
        previousSha: p1,
        statuses,
        bodies,
      });
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: head,
        config: { workdir: dir, home: dir, giteaUrl: "https://gitea.example", giteaToken: "t", botUsername: "jumi" },
        api,
        logger: () => undefined,
        deployment: piDeployment(),
        persist: async () => undefined,
        seams: { ...countingSeams(counter), workdirForReview: dir },
      });
      expect(counter.sessions).toBeGreaterThan(0);
      expect(result.status).toBe("posted");
      expect(bodies.join("\n")).not.toContain("Carried forward from");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("failing prior verdict runs the model instead of carrying", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const dir = await mkdtemp(join(tmpdir(), "jumi-pi-carry-failing-"));
    try {
      const { p1, targetTip, head } = await seedMergeRepo(dir, false);
      const statuses: Array<{ state: string; description?: string }> = [];
      const bodies: string[] = [];
      const counter = { sessions: 0 };
      const api = carryApi({
        headSha: head,
        targetTipSha: targetTip,
        previousBody: stickyBody(p1, "src-pr.ts:1: 🔴 bug: bad.", "<!-- jumi-check: failure -->"),
        previousSha: p1,
        statuses,
        bodies,
      });
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: head,
        config: { workdir: dir, home: dir, giteaUrl: "https://gitea.example", giteaToken: "t", botUsername: "jumi" },
        api,
        logger: () => undefined,
        deployment: piDeployment(),
        persist: async () => undefined,
        seams: { ...countingSeams(counter), workdirForReview: dir },
      });
      expect(counter.sessions).toBeGreaterThan(0);
      expect(result.status).toBe("posted");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("absent CI runs the model instead of carrying", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const dir = await mkdtemp(join(tmpdir(), "jumi-pi-carry-noci-"));
    try {
      const { p1, targetTip, head } = await seedMergeRepo(dir, false);
      const statuses: Array<{ state: string; description?: string }> = [];
      const bodies: string[] = [];
      const counter = { sessions: 0 };
      const api = carryApi({
        headSha: head,
        targetTipSha: targetTip,
        previousBody: stickyBody(p1, "All good.", "<!-- jumi-check: success -->"),
        previousSha: p1,
        statuses,
        bodies,
        commitStatuses: [],
      });
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: head,
        config: { workdir: dir, home: dir, giteaUrl: "https://gitea.example", giteaToken: "t", botUsername: "jumi" },
        api,
        logger: () => undefined,
        deployment: piDeployment(),
        persist: async () => undefined,
        assumeNoCi: true,
        seams: { ...countingSeams(counter), workdirForReview: dir },
      });
      expect(counter.sessions).toBeGreaterThan(0);
      expect(result.status).toBe("posted");
      expect(bodies.join("\n")).not.toContain("Carried forward from");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("red-CI escalation bypass runs the model instead of carrying", async () => {
    restoreUnsandboxed = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
    const dir = await mkdtemp(join(tmpdir(), "jumi-pi-carry-escalated-"));
    try {
      const { p1, targetTip, head } = await seedMergeRepo(dir, false);
      const statuses: Array<{ state: string; description?: string }> = [];
      const bodies: string[] = [];
      const counter = { sessions: 0 };
      const api = carryApi({
        headSha: head,
        targetTipSha: targetTip,
        previousBody: stickyBody(p1, "All good.", "<!-- jumi-check: success -->"),
        previousSha: p1,
        statuses,
        bodies,
        commitStatuses: [{ id: 1, context: "build", status: "failure" }],
      });
      const store = new MemoryReviewJobStore();
      await store.enqueueIssue(makeIssueJob({ owner: "o", repo: "r", issueNumber: 7, prNumber: 7, headSha: head }));
      const workerRow = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
      if (!workerRow) throw new Error("expected worker lease");
      const admitted = await store.escalations.admitEscalationReview({
        fence: { jobId: workerRow.id, leasedBy: "worker-1", generation: 0 },
        owner: "o",
        repo: "r",
        prNumber: 7,
        issueNumber: 7,
        headSha: head,
        check: "build",
        reason: "upstream Koin crash; hold or pin 2.4.21",
      });
      if (admitted.status !== "admitted") throw new Error(`expected admission, got ${admitted.why}`);
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha: head,
        action: "followup-body",
        escalationClaims: store.escalations,
        reviewJobId: admitted.reviewJobId,
        config: { workdir: dir, home: dir, giteaUrl: "https://gitea.example", giteaToken: "t", botUsername: "jumi" },
        api,
        logger: () => undefined,
        deployment: piDeployment(),
        persist: async () => undefined,
        seams: { ...countingSeams(counter), workdirForReview: dir },
      });
      expect(counter.sessions).toBeGreaterThan(0);
      expect(result.status).toBe("posted");
      expect(bodies.join("\n")).not.toContain("Carried forward from");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
