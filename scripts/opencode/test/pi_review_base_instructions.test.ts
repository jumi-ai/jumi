import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { makeReviewApi } from "../src/forge_fake.ts";
import { type PiJobSeams, runPiReviewJob } from "../src/pi_jobs.ts";
import type { ReviewApi } from "../src/ports.ts";
import { selectReviewMdSections } from "../src/review_md.ts";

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

const UNSANDBOXED_ENV = "JUMI_ALLOW_UNSANDBOXED_REVIEWS";
let savedUnsandboxed: string | undefined;
function allowUnsandboxed(): void {
  savedUnsandboxed = process.env[UNSANDBOXED_ENV];
  process.env[UNSANDBOXED_ENV] = "1";
}
afterEach(() => {
  if (savedUnsandboxed === undefined) delete process.env[UNSANDBOXED_ENV];
  else process.env[UNSANDBOXED_ENV] = savedUnsandboxed;
  savedUnsandboxed = undefined;
});

function git(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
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
    } as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
}

function gitOut(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_ALLOW_PROTOCOL: "file",
    } as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  return String(proc.stdout).trim();
}

/** Loopback whose captured system preamble is the instructions the model actually received. */
async function makeCapturingLoopback(steps: ScriptStep[], captured: { preamble?: string }) {
  const queue = [...steps];
  const api = {
    streamSimple(model: never, context: { messages: Array<{ role: string; sections?: { preamble?: string } }> }) {
      try {
        const first = context.messages[0] as unknown as { sections?: { preamble?: string } };
        captured.preamble = first?.sections?.preamble;
      } catch {
        captured.preamble = undefined;
      }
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
            { type: "toolCall", id: `call-${Date.now()}-${Math.random()}`, name: next.tool, arguments: next.args },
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
    id: "jumi-pi-base-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-base-loopback",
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
  const model = runtime.getModel("jumi-pi-base-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function capturingSeams(captured: { preamble?: string }): PiJobSeams {
  return {
    sandboxAvailable: true,
    sessionDepsFor: async () => {
      const { runtime, model } = await makeCapturingLoopback(
        [{ tool: "jumi_set_verdict", args: { state: "success" } }],
        captured
      );
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
  };
}

function buildBaseReviewMd(
  globalMarker: string,
  matchingMarker: string,
  fillerMarker: string,
  fillerSections = 60
): string {
  const parts = [`# Base title`, ``, globalMarker, ``];
  for (let i = 0; i < fillerSections; i++) {
    const id = String(i).padStart(4, "0");
    parts.push(`## unrelated-${id}.zzz`, ``, `${fillerMarker}-${id} ${"x".repeat(180)}`, ``);
  }
  parts.push(`## src/demo.ts`, ``, matchingMarker, `matching detail line`, ``);
  return parts.join("\n");
}

describe("pi review base-commit instructions", () => {
  test("exact base reaches the model past 8k of unrelated rules; tip/default/head do not; head edits change nothing", async () => {
    allowUnsandboxed();
    const globalBase = "GLOBAL-BASE-9f31ac";
    const matchingBase = "MATCHING-BASE-44d2e1";
    const fillerMarker = "FILLER-UNRELATED";
    const tipMarker = "GLOBAL-TIP-aaaa11";
    const defaultMarker = "GLOBAL-DEFAULT-bbbb22";
    const headMarkerV1 = "GLOBAL-HEAD-cccc33";
    const headMarkerV2 = "GLOBAL-HEAD-dddd44";
    const changedFilename = "src/demo.ts";

    const seed = await mkdtemp(join(tmpdir(), "jumi-pi-base-seed-"));
    try {
      git(process.cwd(), ["init", "-q", seed]);
      await writeFile(join(seed, "a.txt"), "seed\n");
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "root"]);
      git(seed, ["branch", "-M", "main"]);
      // Non-default target branch.
      git(seed, ["checkout", "-qb", "release-1.x"]);
      const baseContent = buildBaseReviewMd(globalBase, matchingBase, fillerMarker);
      // Sanity: matching rule sits after more than 8,000 chars of unrelated rules.
      expect(baseContent.indexOf(matchingBase)).toBeGreaterThan(8000);
      await writeFile(join(seed, "REVIEW.md"), baseContent);
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "base"]);
      const baseSha = gitOut(seed, ["rev-parse", "HEAD"]);
      // Later tip on the same target branch.
      await writeFile(join(seed, "REVIEW.md"), `# Tip\n\n${tipMarker}\n`);
      git(seed, ["commit", "-qam", "tip"]);
      const tipSha = gitOut(seed, ["rev-parse", "HEAD"]);
      // Default branch tip.
      git(seed, ["checkout", "-q", "main"]);
      await writeFile(join(seed, "REVIEW.md"), `# Default\n\n${defaultMarker}\n`);
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "default"]);
      const defaultSha = gitOut(seed, ["rev-parse", "HEAD"]);
      // PR head forked from the exact base.
      git(seed, ["checkout", "-qb", "feature", baseSha]);
      await writeFile(join(seed, "REVIEW.md"), `# Head\n\n${headMarkerV1}\n`);
      await writeFile(join(seed, "a.txt"), "head change\n");
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "head v1"]);
      let headSha = gitOut(seed, ["rev-parse", "HEAD"]);

      const repoCalls: Array<{ path: string; ref: string }> = [];
      const prBase = { ref: "release-1.x", sha: baseSha };
      const getApi = (currentHeadSha: string) =>
        makeReviewApi({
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
              sha: currentHeadSha,
              repo: { full_name: "o/r", clone_url: "https://gitea.example/o/r.git" },
            },
            base: { ...prBase },
            merged: false,
            created_at: "2026-05-23T00:00:00Z",
            updated_at: "2026-05-23T00:00:00Z",
          }),
          getPRFiles: async () => [
            {
              filename: changedFilename,
              status: "modified",
              additions: 1,
              deletions: 1,
              changes: 2,
              patch: "@@ -1 +1 @@\n-old\n+new",
            },
          ],
          listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
          getRepoFile: (async (_o: string, _r: string, path: string, ref: string) => {
            repoCalls.push({ path, ref });
            // Forge mirror of the same objects, keyed by exact SHA only.
            if (path !== "REVIEW.md") return { found: false as const };
            if (ref === baseSha) return { found: true as const, content: baseContent };
            if (ref === tipSha) return { found: true as const, content: `# Tip\n\n${tipMarker}\n` };
            if (ref === defaultSha) return { found: true as const, content: `# Default\n\n${defaultMarker}\n` };
            return { found: false as const };
          }) as never,
        }) as unknown as ReviewApi;

      // Use the seeded repo itself as the checkout so the exact base objects are present.
      // No baseInstructions override: the job must do its normal lookup.
      const captured1: { preamble?: string } = {};
      const result1 = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha,
        config: { workdir: seed, home: seed, giteaUrl: "https://gitea.example", giteaToken: "t", botUsername: "jumi" },
        api: getApi(headSha),
        logger: () => undefined,
        deployment: piDeployment(),
        persist: async () => undefined,
        seams: { ...capturingSeams(captured1), workdirForReview: seed },
      });
      expect(result1.status).not.toBe("skipped");
      const preamble1 = captured1.preamble ?? "";
      expect(preamble1).toContain(globalBase);
      expect(preamble1).toContain(matchingBase);
      expect(preamble1).toContain(baseSha);
      expect(preamble1).toContain('truncated="false"');
      expect(preamble1).not.toContain(fillerMarker);
      expect(preamble1).not.toContain(tipMarker);
      expect(preamble1).not.toContain(defaultMarker);
      expect(preamble1).not.toContain(headMarkerV1);
      for (const call of repoCalls) {
        if (call.path === "REVIEW.md") expect(call.ref).toBe(baseSha);
      }

      // Editing REVIEW.md on the head must not change the delivered instructions.
      repoCalls.length = 0;
      await writeFile(join(seed, "REVIEW.md"), `# Head edited\n\n${headMarkerV2}\n`);
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "head v2"]);
      headSha = gitOut(seed, ["rev-parse", "HEAD"]);
      const captured2: { preamble?: string } = {};
      const result2 = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha,
        config: { workdir: seed, home: seed, giteaUrl: "https://gitea.example", giteaToken: "t", botUsername: "jumi" },
        api: getApi(headSha),
        logger: () => undefined,
        deployment: piDeployment(),
        persist: async () => undefined,
        seams: { ...capturingSeams(captured2), workdirForReview: seed },
      });
      expect(result2.status).not.toBe("skipped");
      const preamble2 = captured2.preamble ?? "";
      expect(preamble2).toContain(globalBase);
      expect(preamble2).toContain(matchingBase);
      expect(preamble2).not.toContain(headMarkerV2);
      expect(preamble2).not.toContain(headMarkerV1);

      // Deleting REVIEW.md on the head still leaves the base instructions.
      repoCalls.length = 0;
      git(seed, ["rm", "-q", "REVIEW.md"]);
      git(seed, ["commit", "-qm", "head deletes review"]);
      headSha = gitOut(seed, ["rev-parse", "HEAD"]);
      const captured3: { preamble?: string } = {};
      const result3 = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 7,
        headSha,
        config: { workdir: seed, home: seed, giteaUrl: "https://gitea.example", giteaToken: "t", botUsername: "jumi" },
        api: getApi(headSha),
        logger: () => undefined,
        deployment: piDeployment(),
        persist: async () => undefined,
        seams: { ...capturingSeams(captured3), workdirForReview: seed },
      });
      expect(result3.status).not.toBe("skipped");
      const preamble3 = captured3.preamble ?? "";
      expect(preamble3).toContain(globalBase);
      expect(preamble3).toContain(matchingBase);
    } finally {
      await rm(seed, { recursive: true, force: true });
    }
  });

  test("missing base rules review normally with no repo rules even when the head adds the file", async () => {
    allowUnsandboxed();
    const headAddedMarker = "HEAD-ADDED-RULE-ee55";
    const seed = await mkdtemp(join(tmpdir(), "jumi-pi-base-missing-"));
    try {
      git(process.cwd(), ["init", "-q", seed]);
      await writeFile(join(seed, "a.txt"), "seed\n");
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "root"]);
      git(seed, ["branch", "-M", "main"]);
      git(seed, ["checkout", "-qb", "release-1.x"]);
      // Exact base has no REVIEW.md.
      await writeFile(join(seed, "a.txt"), "base change\n");
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "base without rules"]);
      const baseSha = gitOut(seed, ["rev-parse", "HEAD"]);
      git(seed, ["checkout", "-qb", "feature", baseSha]);
      await writeFile(join(seed, "REVIEW.md"), `# Head adds rules\n\n${headAddedMarker}\n`);
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "head adds review"]);
      const headSha = gitOut(seed, ["rev-parse", "HEAD"]);

      const repoCalls: Array<{ path: string; ref: string }> = [];
      const api = makeReviewApi({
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
          number: 8,
          title: "Change",
          body: "body",
          state: "open",
          html_url: "https://gitea.example/o/r/pulls/8",
          user: { login: "alice" },
          head: {
            ref: "feature",
            sha: headSha,
            repo: { full_name: "o/r", clone_url: "https://gitea.example/o/r.git" },
          },
          base: { ref: "release-1.x", sha: baseSha },
          merged: false,
          created_at: "2026-05-23T00:00:00Z",
          updated_at: "2026-05-23T00:00:00Z",
        }),
        getPRFiles: async () => [
          {
            filename: "src/demo.ts",
            status: "modified",
            additions: 1,
            deletions: 1,
            changes: 2,
            patch: "@@ -1 +1 @@\n-old\n+new",
          },
        ],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
        getRepoFile: (async (_o: string, _r: string, path: string, ref: string) => {
          repoCalls.push({ path, ref });
          if (path === "REVIEW.md" && ref === baseSha) return { found: false as const };
          return { found: false as const };
        }) as never,
      }) as unknown as ReviewApi;

      const captured: { preamble?: string } = {};
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 8,
        headSha,
        config: { workdir: seed, home: seed, giteaUrl: "https://gitea.example", giteaToken: "t", botUsername: "jumi" },
        api,
        logger: () => undefined,
        deployment: piDeployment(),
        persist: async () => undefined,
        seams: { ...capturingSeams(captured), workdirForReview: seed },
      });
      // Reviews normally (publishes) with no repo rules injected.
      expect(result.status).not.toBe("skipped");
      expect(captured.preamble ?? "").not.toContain(headAddedMarker);
      expect(captured.preamble ?? "").not.toContain("<base_instructions>");
      for (const call of repoCalls) {
        if (call.path === "REVIEW.md") expect(call.ref).toBe(baseSha);
      }
    } finally {
      await rm(seed, { recursive: true, force: true });
    }
  });

  test("forge fallback at the same base SHA when the checkout has no git objects", async () => {
    allowUnsandboxed();
    const globalBase = "GLOBAL-BASE-fb001";
    const matchingBase = "MATCHING-BASE-fb002";
    const seed = await mkdtemp(join(tmpdir(), "jumi-pi-base-forge-"));
    const checkout = await mkdtemp(join(tmpdir(), "jumi-pi-base-checkout-"));
    try {
      git(process.cwd(), ["init", "-q", seed]);
      await writeFile(join(seed, "a.txt"), "seed\n");
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "root"]);
      git(seed, ["branch", "-M", "main"]);
      git(seed, ["checkout", "-qb", "release-1.x"]);
      const baseContent = buildBaseReviewMd(globalBase, matchingBase, "FILLER-FB");
      expect(baseContent.indexOf(matchingBase)).toBeGreaterThan(8000);
      await writeFile(join(seed, "REVIEW.md"), baseContent);
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "base"]);
      const baseSha = gitOut(seed, ["rev-parse", "HEAD"]);
      git(seed, ["checkout", "-qb", "feature", baseSha]);
      await writeFile(join(seed, "a.txt"), "head\n");
      git(seed, ["add", "-A"]);
      git(seed, ["commit", "-qm", "head"]);
      const headSha = gitOut(seed, ["rev-parse", "HEAD"]);
      const repoCalls: Array<{ path: string; ref: string }> = [];
      const api = makeReviewApi({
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
          number: 9,
          title: "Change",
          body: "body",
          state: "open",
          html_url: "https://gitea.example/o/r/pulls/9",
          user: { login: "alice" },
          head: {
            ref: "feature",
            sha: headSha,
            repo: { full_name: "o/r", clone_url: "https://gitea.example/o/r.git" },
          },
          base: { ref: "release-1.x", sha: baseSha },
          merged: false,
          created_at: "2026-05-23T00:00:00Z",
          updated_at: "2026-05-23T00:00:00Z",
        }),
        getPRFiles: async () => [
          {
            filename: "src/demo.ts",
            status: "modified",
            additions: 1,
            deletions: 1,
            changes: 2,
            patch: "@@ -1 +1 @@\n-old\n+new",
          },
        ],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
        getRepoFile: (async (_o: string, _r: string, path: string, ref: string) => {
          repoCalls.push({ path, ref });
          if (path === "REVIEW.md" && ref === baseSha) return { found: true as const, content: baseContent };
          return { found: false as const };
        }) as never,
      }) as unknown as ReviewApi;
      const captured: { preamble?: string } = {};
      const result = await runPiReviewJob({
        owner: "o",
        repo: "r",
        prNumber: 9,
        headSha,
        config: {
          workdir: checkout,
          home: checkout,
          giteaUrl: "https://gitea.example",
          giteaToken: "t",
          botUsername: "jumi",
        },
        api,
        logger: () => undefined,
        deployment: piDeployment(),
        persist: async () => undefined,
        seams: { ...capturingSeams(captured), workdirForReview: checkout },
      });
      expect(result.status).not.toBe("skipped");
      expect(captured.preamble ?? "").toContain(globalBase);
      expect(captured.preamble ?? "").toContain(matchingBase);
      expect(captured.preamble ?? "").toContain(baseSha);
      for (const call of repoCalls) {
        if (call.path === "REVIEW.md") expect(call.ref).toBe(baseSha);
      }
    } finally {
      await rm(seed, { recursive: true, force: true });
      await rm(checkout, { recursive: true, force: true });
    }
  });

  test("jumi REVIEW.md sibling-worker-flow section covers the pi worker dispatch path", async () => {
    const reviewMd = await readFile(join(import.meta.dir, "..", "..", "..", "REVIEW.md"), "utf8");
    const piDispatch = selectReviewMdSections(
      reviewMd,
      [
        {
          filename: "scripts/opencode/src/pi_jobs.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          changes: 2,
          patch: "x",
        },
      ],
      24_000
    );
    expect(piDispatch.text).toContain("reaches its siblings");
    const unrelated = selectReviewMdSections(
      reviewMd,
      [{ filename: "docs/notes.md", status: "modified", additions: 1, deletions: 1, changes: 2, patch: "x" }],
      24_000
    );
    expect(unrelated.text).not.toContain("reaches its siblings");
  });
});
