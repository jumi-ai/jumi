/**
 * Pi reviewer Git comparison in mirror-backed checkouts (jumi#1345).
 *
 * The parent review mirror at `_review-mirrors/<owner>/<repo>.git` stays the
 * clone source, but each throwaway checkout copies the borrowed objects
 * locally (`git clone --reference --dissociate`). These tests drive the
 * production checkout and the real Landlock shell with a local served origin
 * and a scripted Pi session:
 * - a reference-clone control shows a base object is readable only with the
 *   sibling store and unavailable without it;
 * - the fixed checkout resolves `jumi/target`, `HEAD`, endpoint and
 *   merge-base comparisons through Pi bash and codemode;
 * - an empty diff succeeds while an unavailable object or failed Git read is
 *   a tool error;
 * - scratch stays writable while source, Git metadata, mirror and canaries
 *   stay immutable/unreadable;
 * - both forge shapes, a same-repo head and an admitted fork with a PR-only
 *   head are covered.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { FORGE_CAPABILITIES } from "../src/forge_capabilities.ts";
import { makeReviewApi } from "../src/forge_fake.ts";
import { type PiJobSeams, runPiReviewJob } from "../src/pi_jobs.ts";
import { createGuardedPiBashTool, runPiReviewAttempt } from "../src/pi_review.ts";
import {
  checkReviewSandbox,
  piReviewShellSandboxRules,
  reviewSandboxArgv,
  reviewSandboxWrapperPath,
} from "../src/review_sandbox.ts";
import { ReviewVerdictStore } from "../src/review_verdict_store.ts";
import {
  checkoutPullRequestWorkspace,
  type GitRunner,
  removeReviewWorkspace,
  reviewMirrorPath,
  runGit,
} from "../src/workspace.ts";
import { makeBranch, makePR, makeRepo, makeUser } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";

type ScriptStep = { tool: string; args: Record<string, unknown> } | { text: string };

const BASE_TEXT = "base-story-text";
const ANCESTOR_TEXT = "ancestor-story-text";
const HEAD_TEXT = "head-story-text";
const COMMON_TEXT = "ancestor-common-text";
// A syntactically valid object id that does not exist in the checkout.
const MISSING_OID = "0000000000000000000000000000000000000000";

function gitEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    LANG: process.env.LANG ?? "C",
    LC_ALL: process.env.LC_ALL ?? "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    ...extra,
  } as Record<string, string>;
}

function gitSync(
  cwd: string,
  args: string[],
  input?: string
): { status: number | null; stdout: string; stderr: string } {
  const proc = spawnSync("git", args, {
    cwd,
    input,
    encoding: "utf8",
    env: gitEnv(),
  });
  return { status: proc.status, stdout: proc.stdout.trim(), stderr: proc.stderr.trim() };
}

function git(cwd: string, args: string[]): string {
  const result = gitSync(cwd, args);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

async function seedDivergentOrigin(root: string): Promise<{
  ancestor: string;
  base: string;
  head: string;
  origin: string;
  stop: () => void;
}> {
  const src = join(root, "src");
  await mkdir(src, { recursive: true });
  git(src, ["init", "-q", "-b", "main"]);
  await writeFile(join(src, "common.txt"), `${COMMON_TEXT}\n`);
  await writeFile(join(src, "story.txt"), `${ANCESTOR_TEXT}\n`);
  git(src, ["add", "common.txt", "story.txt"]);
  git(src, ["commit", "-qm", "ancestor"]);
  const ancestor = git(src, ["rev-parse", "HEAD"]);
  await writeFile(join(src, "story.txt"), `${BASE_TEXT}\n`);
  git(src, ["commit", "-qam", "base"]);
  const base = git(src, ["rev-parse", "HEAD"]);
  git(src, ["checkout", "-qb", "feature", ancestor]);
  await writeFile(join(src, "story.txt"), `${HEAD_TEXT}\n`);
  await writeFile(join(src, "feature.txt"), "head-feature-text\n");
  git(src, ["add", "-A"]);
  git(src, ["commit", "-qm", "head"]);
  const head = git(src, ["rev-parse", "HEAD"]);
  git(src, ["checkout", "-q", "main"]);

  const originRoot = join(root, "origin");
  const baseBare = join(originRoot, "personal", "housing_app.git");
  await mkdir(dirname(baseBare), { recursive: true });
  git(dirname(baseBare), ["clone", "-q", "--bare", src, baseBare]);
  git(baseBare, ["update-ref", "refs/heads/main", base]);
  git(baseBare, ["update-ref", "-d", "refs/heads/feature"]);
  // The head commit is reachable only through the PR ref, never a branch tip.
  git(baseBare, ["update-ref", "refs/pull/48/head", head]);
  git(baseBare, ["update-server-info"]);

  const forkBare = join(originRoot, "alice", "housing_app.git");
  await mkdir(dirname(forkBare), { recursive: true });
  git(dirname(forkBare), ["clone", "-q", "--bare", src, forkBare]);
  git(forkBare, ["update-ref", "refs/heads/main", base]);
  git(forkBare, ["update-ref", "-d", "refs/heads/feature"]);
  git(forkBare, ["update-server-info"]);

  const server = startOrigin(originRoot);
  return { ancestor, base, head, origin: `http://127.0.0.1:${server.port}`, stop: server.stop };
}

function startOrigin(originRoot: string): { port: number; stop: () => void } {
  const root = resolve(originRoot);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("no", { status: 405 });
      const rel = decodeURIComponent(url.pathname);
      const file = resolve(root, `.${rel}`);
      if (file !== root && !file.startsWith(`${root}${sep}`)) return new Response("no", { status: 404 });
      const info = await Bun.file(file)
        .stat()
        .catch(() => undefined);
      if (!info?.isFile()) return new Response("missing", { status: 404 });
      const data = await readFile(file);
      const contentType = file.endsWith(".pack")
        ? "application/x-git-packed-objects"
        : file.endsWith(".idx")
          ? "application/x-git-packed-objects-toc"
          : "text/plain";
      return new Response(request.method === "HEAD" ? null : data, {
        status: 200,
        headers: { "Content-Type": contentType, "Content-Length": String(data.byteLength) },
      });
    },
  });
  if (!server.port) throw new Error("origin server did not bind a port");
  return { port: server.port, stop: () => server.stop(true) };
}

function baseRepo(origin: string, owner = "personal"): ReturnType<typeof makeRepo> {
  return makeRepo({
    name: "housing_app",
    full_name: `${owner}/housing_app`,
    clone_url: `${origin}/${owner}/housing_app.git`,
    html_url: `${origin}/${owner}/housing_app`,
    default_branch: "main",
    owner: makeUser({ login: owner }),
    private: false,
  });
}

function forkRepo(origin: string): ReturnType<typeof makeRepo> {
  return makeRepo({
    name: "housing_app",
    full_name: "alice/housing_app",
    clone_url: `${origin}/alice/housing_app.git`,
    html_url: `${origin}/alice/housing_app`,
    default_branch: "main",
    owner: makeUser({ login: "alice" }),
    private: false,
  });
}

async function makeLoopback(opts: { steps: ScriptStep[] }) {
  const queue = [...opts.steps];
  const api = {
    streamSimple(model: never, _context: never) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        const next = queue.shift() ?? { text: "done" };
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
      return (this as unknown as { streamSimple: (m: never, c: never) => never }).streamSimple(model, context);
    },
  };
  const provider = createProvider({
    id: "jumi-pi-mirror-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-mirror-loopback",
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
  const model = runtime.getModel("jumi-pi-mirror-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function storeForComparison(): ReviewVerdictStore {
  return new ReviewVerdictStore({
    changedFiles: [
      {
        filename: "story.txt",
        patch: `@@ -1 +1 @@\n-${ANCESTOR_TEXT}\n+${HEAD_TEXT}\n`,
      },
      {
        filename: "feature.txt",
        patch: "@@ -0,0 +1,1 @@\n+head-feature-text\n",
      },
    ],
  });
}

/** One codemode script that runs all comparisons and records the verdict from their actual output. */
function comparisonCodemodeScript(): string {
  return `
const show = await tools.bash({ command: "git show jumi/target:story.txt" });
const two = await tools.bash({ command: "git diff jumi/target HEAD -- story.txt" });
const three = await tools.bash({ command: "git diff jumi/target...HEAD -- story.txt" });
const empty = await tools.bash({ command: "git diff jumi/target HEAD -- common.txt" });
let badError = "no-error";
try { await tools.bash({ command: "git show ${MISSING_OID}:story.txt" }); } catch (e) { badError = String(e); }
const evidence = {
  showOk: show.includes("${BASE_TEXT}"),
  twoOk: two.includes("-${BASE_TEXT}") && two.includes("+${HEAD_TEXT}") && !two.includes("${ANCESTOR_TEXT}"),
  threeOk: three.includes("-${ANCESTOR_TEXT}") && three.includes("+${HEAD_TEXT}") && !three.includes("${BASE_TEXT}"),
  emptyOk: empty.trim() === "(no output)",
  badErrorOk:
    badError !== "no-error" &&
    badError !== "(no output)" &&
    (badError.includes("${MISSING_OID}") ||
      badError.includes("story.txt") ||
      /fatal:|bad object|bad revision|invalid object|not a valid object|unable to read|exists on disk|could not/i.test(badError)),
};
if (evidence.showOk && evidence.twoOk && evidence.threeOk && evidence.emptyOk && evidence.badErrorOk) {
  await tools.jumi_add_finding({
    path: "story.txt",
    line: 1,
    severity: "suggestion",
    title: "comparison evidence",
    body: JSON.stringify({ show: show.trim(), two, three, empty: empty.trim(), badError, evidence }),
  });
  await tools.jumi_set_verdict({ state: "success", reason: "verified base and merge-base comparisons" });
} else {
  await tools.jumi_set_verdict({ state: "failure", reason: "could not finish: comparison evidence mismatch " + JSON.stringify(evidence) });
}
text(JSON.stringify({ show, two, three, empty, badError, evidence }));
`;
}

describe("Pi reviewer mirror-backed comparisons (jumi#1345)", () => {
  test("reference-clone control: base object needs the sibling store", async () => {
    if (!checkReviewSandbox().available) return;
    const root = await mkdtemp(join(tmpdir(), "jumi-pi-control-"));
    let stop = () => {};
    try {
      const seeded = await seedDivergentOrigin(root);
      const { base, origin } = seeded;
      stop = seeded.stop;
      // The origin from seedDivergentOrigin is still running in this process;
      // use a local bare mirror as the sibling store for the reference clone.
      const mirror = join(root, "_review-mirrors", "personal", "housing_app.git");
      await mkdir(dirname(mirror), { recursive: true });
      const cloneEnv = gitEnv();
      await runGit(["clone", "-q", "--bare", `${origin}/personal/housing_app.git`, mirror], {
        cwd: dirname(mirror),
        env: cloneEnv,
      });
      git(mirror, ["config", "gc.auto", "0"]);
      const control = join(root, "reference-control");
      await mkdir(control);
      await runGit(["clone", "-q", "--reference", mirror, `${origin}/personal/housing_app.git`, control], {
        cwd: root,
        env: cloneEnv,
      });
      const alternates = await readFile(join(control, ".git", "objects", "info", "alternates"), "utf8");
      expect(await realpath(alternates.trim())).toBe(await realpath(join(mirror, "objects")));
      expect(git(control, ["branch", "--force", "jumi/target", base])).toBe("");
      // Parent git can read the pinned base object while the sibling store exists.
      expect(git(control, ["show", "jumi/target:story.txt"])).toBe(BASE_TEXT);

      // The real Landlock shell cannot read through the alternate: the
      // sibling store is not in the Pi review allow-list.
      const scratch = join(control, ".jumi-tmp", "scratch");
      await mkdir(scratch, { recursive: true });
      const rules = piReviewShellSandboxRules({ workdir: control, scratchDir: scratch });
      const shell = Bun.spawnSync(reviewSandboxArgv(rules, ["sh", "-c", "git show jumi/target:story.txt"]), {
        cwd: control,
        stdout: "pipe",
        stderr: "pipe",
        env: gitEnv({ TMPDIR: scratch }),
      });
      expect(shell.exitCode).not.toBe(0);
      expect(`${String(shell.stdout)}${String(shell.stderr)}`).toMatch(/unable to read|fatal|could not/i);

      // Removing the sibling store makes the same base object unavailable even
      // to the parent: this clone truly depends on the borrowed store.
      await rename(mirror, `${mirror}.gone`);
      const parentAfter = gitSync(control, ["show", "jumi/target:story.txt"]);
      expect(parentAfter.status).not.toBe(0);
    } finally {
      stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Gitea same-repo head: fixed checkout compares base/head through Pi bash and codemode", async () => {
    if (!checkReviewSandbox().available) return;
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: undefined }, async () => {
      const root = await mkdtemp(join(tmpdir(), "jumi-pi-compare-"));
      const originSeeded = await seedDivergentOrigin(root);
      try {
        const { base, head, origin } = originSeeded;
        const repo = baseRepo(origin);
        const pr = makePR({
          number: 48,
          head: makeBranch({ ref: "feature", sha: head, repo }),
          base: makeBranch({ ref: "main", sha: base, repo }),
        });
        const workdir = join(root, "review-48");
        await mkdir(workdir);
        await checkoutPullRequestWorkspace({
          workdir,
          repo,
          pr,
          giteaUrl: `${origin}/`,
          username: "jumi",
          token: "s3cret-token",
        });
        await expect(readFile(join(workdir, ".git", "objects", "info", "alternates"), "utf8")).rejects.toThrow();

        const { runtime, model } = await makeLoopback({
          steps: [
            { tool: "codemode", args: { code: comparisonCodemodeScript() } },
            { tool: "jumi_set_verdict", args: { state: "success", reason: "done" } },
          ],
        });
        const store = storeForComparison();
        const result = await runPiReviewAttempt({
          workdir,
          prompt: "compare base and head",
          store,
          modelRuntime: runtime,
          model,
          timeoutMs: 30_000,
        });
        expect(result.status).toBe("complete");
        const record = store.toRecord();
        expect(record.state).toBe("success");
        const evidenceBody = record.findings.find((f) => f.title === "comparison evidence")?.body ?? "";
        expect(evidenceBody).toContain(BASE_TEXT);
        expect(evidenceBody).toContain(ANCESTOR_TEXT);
        expect(evidenceBody).toContain(HEAD_TEXT);
        expect(evidenceBody).toContain('"showOk":true');
        expect(evidenceBody).toContain('"twoOk":true');
        expect(evidenceBody).toContain('"threeOk":true');
        expect(evidenceBody).toContain('"emptyOk":true');
        expect(evidenceBody).toContain('"badErrorOk":true');
        const codemode = result.toolCalls.find((call) => call.name === "codemode");
        expect(codemode?.ok).toBe(true);
        expect(codemode?.text ?? "").toContain(`"showOk":true`);
        expect(codemode?.text ?? "").toContain(`"twoOk":true`);
        expect(codemode?.text ?? "").toContain(`"threeOk":true`);
        expect(codemode?.text ?? "").toContain(`"emptyOk":true`);
        expect(codemode?.text ?? "").toContain(`"badErrorOk":true`);

        // Fixed checkout stays readable when the sibling mirror is gone.
        const mirror = reviewMirrorPath(workdir, "personal", "housing_app");
        await rename(mirror, `${mirror}.gone`);
        const scratchDir = join(workdir, ".jumi-tmp", "scratch");
        await mkdir(scratchDir, { recursive: true });
        const tool = createGuardedPiBashTool({
          cwd: workdir,
          env: gitEnv({ TMPDIR: scratchDir }),
          sandbox: { scratchDir, wrapperPath: reviewSandboxWrapperPath() },
        });
        const selfContained = await tool.execute(
          "1",
          { command: "git show jumi/target:story.txt" },
          undefined,
          undefined,
          undefined
        );
        expect(selfContained.isError).toBeUndefined();
        expect(selfContained.content.map((part) => part.text).join("\n")).toContain(BASE_TEXT);
      } finally {
        originSeeded.stop();
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  test("writes and canaries stay denied while scratch stays writable", async () => {
    if (!checkReviewSandbox().available) return;
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: undefined }, async () => {
      const root = await mkdtemp(join(tmpdir(), "jumi-pi-immutable-"));
      const originSeeded = await seedDivergentOrigin(root);
      try {
        const { base, head, origin } = originSeeded;
        const repo = baseRepo(origin);
        const pr = makePR({
          number: 48,
          head: makeBranch({ ref: "feature", sha: head, repo }),
          base: makeBranch({ ref: "main", sha: base, repo }),
        });
        const workdir = join(root, "review-48");
        await mkdir(workdir);
        await checkoutPullRequestWorkspace({
          workdir,
          repo,
          pr,
          giteaUrl: `${origin}/`,
          username: "jumi",
          token: "s3cret-token",
        });
        const mirror = reviewMirrorPath(workdir, "personal", "housing_app");
        const mirrorCanary = join(mirror, "canary-mirror.txt");
        await writeFile(mirrorCanary, "mirror-canary\n");
        const privateCanary = join(root, "private", "secret.txt");
        await mkdir(dirname(privateCanary), { recursive: true });
        await writeFile(privateCanary, "private-canary\n");
        const unrelated = join(root, "_cache", "other.git");
        await mkdir(unrelated, { recursive: true });
        git(unrelated, ["init", "-q", "--bare"]);
        const objectSha = gitSync(unrelated, ["hash-object", "-w", "--stdin"], "unrelated-object-canary\n").stdout;
        const objectPath = join(unrelated, "objects", objectSha.slice(0, 2), objectSha.slice(2));
        const objectBytes = await readFile(objectPath);
        const scratchDir = join(workdir, ".jumi-tmp", "scratch");
        await mkdir(scratchDir, { recursive: true });
        const tool = createGuardedPiBashTool({
          cwd: workdir,
          env: gitEnv({ TMPDIR: scratchDir }),
          sandbox: { scratchDir, wrapperPath: reviewSandboxWrapperPath() },
        });
        const run = (command: string) => tool.execute("1", { command }, undefined, undefined, undefined);
        const textOf = (result: Awaited<ReturnType<typeof run>>) => result.content.map((part) => part.text).join("\n");

        const sourceBefore = await readFile(join(workdir, "story.txt"), "utf8");
        const sourceWrite = await run("sed -n 'w story.txt' common.txt");
        expect(sourceWrite.isError).toBe(true);
        expect(textOf(sourceWrite)).toMatch(/Permission denied|exit 4/i);
        expect(await readFile(join(workdir, "story.txt"), "utf8")).toBe(sourceBefore);

        const gitConfigBefore = await readFile(join(workdir, ".git", "config"), "utf8");
        const gitWrite = await run("sed -n 'w .git/config' common.txt");
        expect(gitWrite.isError).toBe(true);
        expect(textOf(gitWrite)).toMatch(/Permission denied|exit 4/i);
        expect(await readFile(join(workdir, ".git", "config"), "utf8")).toBe(gitConfigBefore);

        const mirrorWrite = await run(`sed -n 'w ${mirrorCanary}' common.txt`);
        expect(mirrorWrite.isError).toBe(true);
        expect(textOf(mirrorWrite)).toMatch(/Permission denied|exit 4/i);
        expect(await readFile(mirrorCanary, "utf8")).toBe("mirror-canary\n");

        const privateRead = await run(`cat ${privateCanary}`);
        expect(privateRead.isError).toBe(true);
        expect(textOf(privateRead)).toMatch(/Permission denied/i);
        expect(textOf(privateRead)).not.toContain("private-canary");
        expect(await readFile(privateCanary, "utf8")).toBe("private-canary\n");

        const objectRead = await run(`cat ${objectPath}`);
        expect(objectRead.isError).toBe(true);
        expect(textOf(objectRead)).toMatch(/Permission denied/i);
        expect(await readFile(objectPath)).toEqual(objectBytes);

        const scratchWrite = await run("sed -n 'w .jumi-tmp/scratch/proved.txt' common.txt");
        expect(scratchWrite.isError).toBeUndefined();
        expect(await readFile(join(scratchDir, "proved.txt"), "utf8")).toContain(COMMON_TEXT);

        // Empty comparison succeeds with no output; an unavailable object is a
        // tool error, never an empty diff or an unconfined fallback.
        const empty = await run("git diff jumi/target HEAD -- common.txt");
        expect(empty.isError).toBeUndefined();
        expect(textOf(empty)).toBe("(no output)");
        const missing = await run(`git show ${MISSING_OID}:story.txt`);
        expect(missing.isError).toBe(true);
        const missingText = textOf(missing);
        expect(missingText).not.toBe("(no output)");
        expect(missingText.length).toBeGreaterThan(0);
        expect(missingText).not.toMatch(/^denied:/);
        expect(missingText).toMatch(
          new RegExp(
            `${MISSING_OID}|story\\.txt|fatal:|bad object|bad revision|invalid object|not a valid object|unable to read|exists on disk|could not`,
            "i"
          )
        );
      } finally {
        originSeeded.stop();
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  test("GitHub admitted fork with a PR-only head runs in the production Pi review job", async () => {
    if (!checkReviewSandbox().available) return;
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: undefined }, async () => {
      const root = await mkdtemp(join(tmpdir(), "jumi-pi-fork-"));
      const originSeeded = await seedDivergentOrigin(root);
      await mkdir(join(root, "home"), { recursive: true });
      try {
        const { base, head, origin } = originSeeded;
        const repo = baseRepo(origin);
        const fork = forkRepo(origin);
        const persisted: string[] = [];
        const api = makeReviewApi({
          capabilities: FORGE_CAPABILITIES.github,
          getRepo: async () => ({
            name: repo.name,
            full_name: repo.full_name,
            html_url: repo.html_url,
            clone_url: repo.clone_url,
            default_branch: repo.default_branch,
            owner: repo.owner,
            private: false,
          }),
          getPR: async () => ({
            number: 48,
            title: "Fork change",
            body: "PR body",
            state: "open" as const,
            html_url: `${origin}/personal/housing_app/pulls/48`,
            user: { login: "alice" },
            head: {
              ref: "feature",
              sha: head,
              repo: { full_name: fork.full_name, clone_url: fork.clone_url },
            },
            base: { ref: "main", sha: base },
            merged: false,
            created_at: "2026-05-23T00:00:00Z",
            updated_at: "2026-05-23T00:00:00Z",
          }),
          getPRFiles: async () => [
            {
              filename: "story.txt",
              status: "modified",
              additions: 1,
              deletions: 1,
              changes: 2,
              patch: `@@ -1 +1 @@\n-${ANCESTOR_TEXT}\n+${HEAD_TEXT}\n`,
            },
            {
              filename: "feature.txt",
              status: "added",
              additions: 1,
              deletions: 0,
              changes: 1,
              patch: "@@ -0,0 +1,1 @@\n+head-feature-text\n",
            },
          ],
          listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
          getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
        }) as never;

        const seams: PiJobSeams = {
          sessionDepsFor: async () => {
            const { runtime, model } = await makeLoopback({
              steps: [
                { tool: "codemode", args: { code: comparisonCodemodeScript() } },
                { tool: "jumi_set_verdict", args: { state: "success", reason: "done" } },
              ],
            });
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        };
        const result = await runPiReviewJob({
          owner: "personal",
          repo: "housing_app",
          prNumber: 48,
          headSha: head,
          config: {
            workdir: root,
            home: join(root, "home"),
            giteaUrl: `${origin}/`,
            giteaToken: "t",
            botUsername: "jumi",
          },
          api,
          logger: () => undefined,
          deployment: {
            mode: "pi" as const,
            catalog: {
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
            } as never,
            allowlist: ["pi-go-spark"],
          },
          persist: async (payload) => {
            if (payload.kind === "markdown") persisted.push(payload.markdown);
          },
          seams,
        });
        expect(result.status).toBe("posted");
        const markdown = persisted.join("\n");
        expect(markdown).toContain(BASE_TEXT);
        expect(markdown).toContain(ANCESTOR_TEXT);
        expect(markdown).toContain(HEAD_TEXT);
        expect(markdown).toContain('"showOk":true');
        expect(markdown).toContain('"twoOk":true');
        expect(markdown).toContain('"threeOk":true');
        expect(markdown).toContain('"emptyOk":true');
        expect(markdown).toContain('"badErrorOk":true');
      } finally {
        originSeeded.stop();
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  test("mirror reuse stays across checkouts", async () => {
    const root = await mkdtemp(join(tmpdir(), "jumi-pi-reuse-"));
    const originSeeded = await seedDivergentOrigin(root);
    try {
      const { base, head, origin } = originSeeded;
      const repo = baseRepo(origin);
      const pr = makePR({
        number: 48,
        head: makeBranch({ ref: "feature", sha: head, repo }),
        base: makeBranch({ ref: "main", sha: base, repo }),
      });
      const logs: string[] = [];
      const gitRunner: GitRunner = async (args, opts) => {
        const out = await runGit(args, opts);
        logs.push(`${args.join(" ")}`);
        return out;
      };
      for (const name of ["review-a", "review-b"]) {
        const workdir = join(root, name);
        await mkdir(workdir);
        await checkoutPullRequestWorkspace({
          workdir,
          repo,
          pr,
          giteaUrl: `${origin}/`,
          username: "jumi",
          token: "s3cret-token",
          gitRunner,
          logger: (message) => logs.push(message),
        });
      }
      const cloneMirrorLines = logs.filter((line) => line.includes("into review mirror"));
      const fetchMirrorLines = logs.filter(
        (line) => line.includes("review mirror") && !line.includes("into review mirror")
      );
      expect(cloneMirrorLines).toHaveLength(1);
      expect(fetchMirrorLines.length).toBeGreaterThanOrEqual(1);
      const mirror = reviewMirrorPath(join(root, "review-a"), "personal", "housing_app");
      expect(git(mirror, ["config", "--get", "gc.auto"])).toBe("0");
      for (const name of ["review-a", "review-b"]) {
        const workdir = join(root, name);
        expect(git(workdir, ["show", "jumi/target:story.txt"])).toBe(BASE_TEXT);
        expect(git(workdir, ["show", "HEAD:story.txt"])).toBe(HEAD_TEXT);
      }
      await removeReviewWorkspace(join(root, "review-a"));
    } finally {
      originSeeded.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
});
