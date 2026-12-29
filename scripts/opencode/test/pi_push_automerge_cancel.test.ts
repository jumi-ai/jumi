import { describe, expect, test } from "bun:test";
import { chmod, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { AUTOMERGE_NOTE_MARKER, AUTOMERGE_REFUSED_MARKER, cancelAutomergeAfterPiPush } from "../src/automerge.ts";
import { JUMI_REVIEW_CONTEXT } from "../src/ci.ts";
import { makeIssueApi } from "../src/forge_fake.ts";
import { OWNER_NOTE_MARKER } from "../src/owner_gate.ts";
import { type PiJobSeams, runPiWorkerJob } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import type { IssueApi, Pull } from "../src/ports.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 12;
const PR = 11;
const BRANCH = "feature";
const BOT = "jumi";

function goCatalog(): PiProfileCatalog {
  return {
    "pi-go-spark": {
      provider: PI_GO_PROVIDER_ID,
      model: PI_GO_MODEL_ID,
      effort: "high",
      endpoint: "https://opencode.ai/zen/go/v1",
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
        const baseMessage = {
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
          timestamp: Date.now(),
        };
        if ("text" in next) {
          const msg = {
            role: "assistant",
            content: [{ type: "text", text: (next as { text: string }).text }],
            ...baseMessage,
            stopReason: "stop",
          };
          stream.push({ type: "start", partial: msg } as never);
          stream.push({ type: "done", reason: "stop", message: msg } as never);
          stream.end(msg as never);
          return;
        }
        const step = next as { tool: string; args: Record<string, unknown> };
        const msg = {
          role: "assistant",
          content: [
            { type: "toolCall", id: `call-${Date.now()}-${Math.random()}`, name: step.tool, arguments: step.args },
          ],
          ...baseMessage,
          stopReason: "toolUse",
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
    id: "jumi-pi-push-automerge-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-push-automerge-loopback",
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
  const model = runtime.getModel("jumi-pi-push-automerge-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function loopbackSeams(steps: ScriptStep[], onSession?: () => void): PiJobSeams {
  return {
    sandboxAvailable: true,
    sessionDepsFor: async () => {
      onSession?.();
      const { runtime, model } = await makeLoopback(steps);
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
  };
}

function git(cwd: string, args: string[], env?: Record<string, string>): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: (env ?? process.env) as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
}

function gitOut(cwd: string, args: string[], env?: Record<string, string>): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: (env ?? process.env) as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
  return String(proc.stdout).trim();
}

async function seedBare(bare: string, seed: string): Promise<void> {
  git(process.cwd(), ["init", "-q", seed]);
  git(seed, ["config", "user.email", "test@example.com"]);
  git(seed, ["config", "user.name", "test"]);
  await writeFile(join(seed, "app.txt"), "broken\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "init"]);
  git(seed, ["branch", "-M", "main"]);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
}

async function advanceMain(bare: string, dir: string, content: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  git(process.cwd(), ["clone", "-q", "--branch", "main", bare, dir]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "test"]);
  await writeFile(join(dir, "app.txt"), content);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "main advances"]);
  git(dir, ["push", "-q", "origin", "main"]);
}

type Preset = "gitea" | "github";
type JobKind = "follow-up" | "conflict";

type FileEntry = {
  filename: string;
  previous_filename?: string;
  status?: string;
  additions?: number;
  deletions?: number;
  changes?: number;
};

interface ForgeState {
  armed: boolean;
  refuseSchedule: boolean;
  cancelError?: Error;
  files: unknown;
  filesError?: Error;
  filesMissing: boolean;
  ownerFile: string | Error | undefined;
  repoFile: string | Error | undefined;
  defaultBranch: string | Error | null;
  prUser: string;
  enabler: { login: string; type?: string } | undefined;
  prBody: string;
  prState: "open" | "closed";
  triggerCommentId: number;
}

interface ForgeOptions {
  preset: Preset;
  barePath: string;
  overrides?: Partial<ForgeState>;
}

function makeForge(opts: ForgeOptions) {
  const state: ForgeState = {
    armed: false,
    refuseSchedule: false,
    files: [],
    filesMissing: false,
    ownerFile: undefined,
    repoFile: "automerge: true\n",
    defaultBranch: "main",
    prUser: "alice",
    enabler: { login: "alice", type: "User" },
    prBody: "fix the app",
    prState: "open",
    triggerCommentId: 101,
    ...(opts.overrides ?? {}),
  };
  const scheduled: number[] = [];
  const cancels: number[] = [];
  const notes: string[] = [];
  const calls: string[] = [];

  const branchSha = (): string => {
    try {
      return gitOut(opts.barePath, ["rev-parse", "--verify", `refs/heads/${BRANCH}`]);
    } catch {
      return "0".repeat(40);
    }
  };
  const mainSha = (): string => gitOut(opts.barePath, ["rev-parse", "--verify", "refs/heads/main"]);

  const repoObject = () => {
    const branch = state.defaultBranch;
    if (branch instanceof Error) throw branch;
    return {
      name: REPO,
      full_name: `${OWNER}/${REPO}`,
      html_url: `https://${opts.preset}.example/${OWNER}/${REPO}`,
      clone_url: `https://${opts.preset}.example/${OWNER}/${REPO}.git`,
      owner: { login: OWNER },
      private: false,
      visibility: "public",
      ...(typeof branch === "string" && branch.trim() ? { default_branch: branch } : {}),
      ...(opts.preset === "github"
        ? { allowAutoMerge: true, allowMergeCommit: true, allowSquashMerge: true, allowRebaseMerge: true }
        : { defaultMergeStyle: "merge" }),
    };
  };

  const pullObject = (number = PR): Pull => ({
    number,
    title: "Fix the thing",
    body: state.prBody,
    state: state.prState,
    html_url: `https://${opts.preset}.example/${OWNER}/${REPO}/pulls/${number}`,
    user: { login: state.prUser },
    head: {
      ref: BRANCH,
      sha: branchSha(),
      repo: { full_name: `${OWNER}/${REPO}`, clone_url: `https://${opts.preset}.example/${OWNER}/${REPO}.git` },
    },
    base: { ref: "main", sha: mainSha() },
    merged: false,
    created_at: "2026-05-23T00:00:00Z",
    updated_at: "2026-05-23T00:00:00Z",
    labels: [],
    ...(opts.preset === "github" && state.armed
      ? { autoMergeEnabled: true, ...(state.enabler ? { autoMergeEnabledBy: state.enabler } : {}) }
      : {}),
  });

  const base = makeIssueApi({
    getRepo: async () => {
      calls.push("getRepo");
      return repoObject() as never;
    },
    getPR: async (_o: string, _r: string, n: number) => {
      calls.push("getPR");
      return pullObject(n);
    },
    getIssue: async () =>
      ({
        number: ISSUE,
        title: "Fix the thing",
        body: "Please implement this.",
        state: "open",
        html_url: `https://${opts.preset}.example/${OWNER}/${REPO}/issues/${ISSUE}`,
        user: { login: "alice" },
        assignee: { login: BOT },
        assignees: [{ login: BOT }],
        updated_at: "2026-05-23T00:00:00Z",
        created_at: "2026-05-23T00:00:00Z",
        labels: opts.preset === "github" ? ["jumi"] : [],
      }) as never,
    createPullRequest: async (_o: string, _r: string, input: { title: string; body: string; head: string }) => {
      calls.push("createPullRequest");
      state.prBody = input.body;
      return {
        ...pullObject(PR),
        head: {
          ref: input.head,
          sha: gitOut(opts.barePath, ["rev-parse", "--verify", `refs/heads/${input.head}`]),
          repo: { full_name: `${OWNER}/${REPO}`, clone_url: `https://${opts.preset}.example/${OWNER}/${REPO}.git` },
        },
      } as never;
    },
    updatePullRequestBody: async (_o: string, _r: string, n: number, body: string) => {
      calls.push("updatePullRequestBody");
      state.prBody = body;
      return pullObject(n);
    },
    listIssueComments: async (_o: string, _r: string, index: number) =>
      index === PR
        ? [
            {
              id: state.triggerCommentId,
              body: `please update app.txt (#${state.triggerCommentId})`,
              user: { login: "alice" },
              created_at: "2026-05-23T00:00:00Z",
              updated_at: "2026-05-23T00:00:00Z",
            },
          ]
        : [],
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
    listCommitStatuses: async () => [],
    listCheckRuns: async () => [],
  });
  const anyApi = base as unknown as Record<string, unknown>;
  anyApi["getRepoFile"] = async (_o: string, repo: string) => {
    calls.push("getRepoFile");
    const ownerRepo = repo === ".jumi" || repo === "jumi-config";
    const source = ownerRepo ? state.ownerFile : state.repoFile;
    if (source instanceof Error) throw source;
    if (typeof source === "string") return { found: true, content: source };
    return { found: false };
  };
  anyApi["getPRFiles"] = async () => {
    calls.push("getPRFiles");
    if (state.filesError) throw state.filesError;
    if (state.filesMissing) return undefined;
    return state.files;
  };
  anyApi["getBranch"] = async () => {
    calls.push("getBranch");
    return { protected: true, enableStatusCheck: true, requiredContexts: [JUMI_REVIEW_CONTEXT] };
  };
  anyApi["scheduleAutoMerge"] = async (_o: string, _r: string, n: number) => {
    calls.push("scheduleAutoMerge");
    scheduled.push(n);
    if (state.refuseSchedule) {
      throw new Error(
        `${opts.preset === "github" ? "GitHub API" : "Gitea API"} POST /repos/${OWNER}/${REPO}/pulls/${n}/merge → 422: Auto-merge is not allowed for this repository`
      );
    }
    state.armed = true;
  };
  anyApi["cancelAutoMerge"] = async (_o: string, _r: string, n: number) => {
    calls.push("cancelAutoMerge");
    cancels.push(n);
    if (state.cancelError) throw state.cancelError;
    if (state.armed) {
      state.armed = false;
      return true;
    }
    return false;
  };
  anyApi["findStickyIssueComment"] = async () => undefined;
  anyApi["createIssueComment"] = async (_o: string, _r: string, _n: number, body: string) => {
    calls.push("createIssueComment");
    notes.push(body);
    return { id: 100 + notes.length, body, user: { login: BOT }, created_at: "", updated_at: "" };
  };
  anyApi["updateIssueComment"] = async (_o: string, _r: string, id: number, body: string) => {
    calls.push("updateIssueComment");
    notes.push(body);
    return { id, body, user: { login: BOT }, created_at: "", updated_at: "" };
  };
  anyApi["listIssueTimeline"] = async () => [];
  anyApi["addIssueLabel"] = async () => undefined;
  anyApi["getCollaboratorPermission"] = async () => ({ permission: "write", role_name: "write" });
  anyApi["listPulls"] = async () => [pullObject(PR)];
  anyApi["listOpenPulls"] = async () => [pullObject(PR)];

  return {
    api: base as unknown as IssueApi,
    state,
    scheduled,
    cancels,
    notes,
    calls,
    automergeNotes: () => notes.filter((body) => body.includes(AUTOMERGE_NOTE_MARKER)),
    ownerNotes: () => notes.filter((body) => body.includes(OWNER_NOTE_MARKER)),
  };
}

function implementSteps(): ScriptStep[] {
  return [
    { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
    { tool: "jumi_set_pr_body", args: { markdown: "fix the app" } },
    { tool: "jumi_set_handoff", args: { notes: "edited app.txt" } },
  ];
}

function followUpSteps(content = "followup"): ScriptStep[] {
  return [
    { tool: "write", args: { path: "app.txt", content: `${content}\n` } },
    { tool: "jumi_set_pr_body", args: { markdown: `follow-up notes ${content}` } },
    { tool: "jumi_set_handoff", args: { notes: "updated app.txt" } },
  ];
}

function conflictSteps(): ScriptStep[] {
  return [
    { tool: "write", args: { path: "app.txt", content: "resolved\n" } },
    { tool: "jumi_set_pr_body", args: { markdown: "conflict resolved" } },
    { tool: "jumi_set_handoff", args: { notes: "resolved app.txt" } },
  ];
}

interface Harness {
  forge: ReturnType<typeof makeForge>;
  bare: string;
  work: string;
  implement: () => Promise<Awaited<ReturnType<typeof runPiWorkerJob>>>;
  followUp: (opts?: {
    steps?: ScriptStep[];
    skipPush?: boolean;
    onSession?: () => void;
  }) => Promise<Awaited<ReturnType<typeof runPiWorkerJob>>>;
  conflict: (opts?: {
    steps?: ScriptStep[];
    onSession?: () => void;
  }) => Promise<Awaited<ReturnType<typeof runPiWorkerJob>>>;
  advanceMain: (content: string) => Promise<void>;
  head: () => string;
  show: (path: string) => string;
  logs: string[];
}

async function withHarness(
  preset: Preset,
  initial: Partial<ForgeState>,
  fn: (h: Harness) => Promise<void>
): Promise<void> {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    await withTempDirs(
      ["jumi-pi-push-home-", "jumi-pi-push-work-", "jumi-pi-push-bare-", "jumi-pi-push-seed-"],
      async (home, work, bare, seed) => {
        await seedBare(bare!, seed!);
        const forge = makeForge({ preset, barePath: bare!, overrides: initial });
        const logs: string[] = [];
        const gitEnv = { ...process.env, GIT_ALLOW_PROTOCOL: "file" };
        const prepareCheckout = async (workdir: string, fromMain: boolean) => {
          await rm(workdir, { recursive: true, force: true });
          git(process.cwd(), ["clone", "-q", bare!, workdir]);
          if (fromMain) git(workdir, ["checkout", "-qb", BRANCH, "origin/main"]);
          else git(workdir, ["checkout", "-qB", BRANCH, `origin/${BRANCH}`]);
          return {
            branch: BRANCH,
            headSha: gitOut(workdir, ["rev-parse", "HEAD"]),
            env: gitEnv,
            cleanup: async () => undefined,
          };
        };
        const config = {
          workdir: work!,
          home: home!,
          giteaUrl: "https://forge.example",
          giteaToken: "token",
          botUsername: BOT,
        };
        const baseJob = {
          owner: OWNER,
          repo: REPO,
          issueNumber: ISSUE,
          title: "Fix the thing",
          body: "Please implement this.",
          defaultBranch: "main",
          config,
          api: forge.api,
          logger: (line: string) => logs.push(line),
          deployment: piDeployment(),
          forgeKind: preset,
          save: async () => undefined,
        } as const;

        const h: Harness = {
          forge,
          bare: bare!,
          work: work!,
          implement: async () =>
            runPiWorkerJob({
              ...baseJob,
              kind: "implement",
              seams: {
                ...loopbackSeams(implementSteps()),
                prepareCheckout: async (workdir) => prepareCheckout(workdir, true),
              },
            }),
          followUp: async (opts = {}) =>
            runPiWorkerJob({
              ...baseJob,
              kind: "follow-up",
              prNumber: PR,
              headSha: gitOut(bare!, ["rev-parse", `refs/heads/${BRANCH}`]),
              trigger: {
                event: "comment",
                commentId: forge.state.triggerCommentId,
                sender: "alice",
                body: `please update app.txt (#${forge.state.triggerCommentId})`,
              },
              seams: {
                ...loopbackSeams(opts.steps ?? followUpSteps(), opts.onSession),
                prepareCheckout: async (workdir) => prepareCheckout(workdir, false),
                ...(opts.skipPush === true ? { skipPush: true } : {}),
              },
            }),
          conflict: async (opts = {}) =>
            runPiWorkerJob({
              ...baseJob,
              kind: "conflict",
              prNumber: PR,
              headSha: gitOut(bare!, ["rev-parse", `refs/heads/${BRANCH}`]),
              seams: {
                ...loopbackSeams(opts.steps ?? conflictSteps(), opts.onSession),
                prepareCheckout: async (workdir) => prepareCheckout(workdir, false),
              },
            }),
          advanceMain: async (content: string) => advanceMain(bare!, join(work!, "main-advance"), content),
          head: () => gitOut(bare!, ["rev-parse", `refs/heads/${BRANCH}`]),
          show: (path: string) => gitOut(bare!, ["show", `${BRANCH}:${path}`]),
          logs,
        };
        await fn(h);
      }
    );
  });
}

/** Run an implement job that arms the pull, then apply the veto state and run the requested job. */
async function armedPush(
  preset: Preset,
  job: JobKind,
  initial: Partial<ForgeState>,
  veto: Partial<ForgeState>,
  after: (h: Harness, headBefore: string) => Promise<void>
): Promise<void> {
  await withHarness(preset, initial, async (h) => {
    const implemented = await h.implement();
    expect(implemented.status).toBe("pr");
    expect(h.forge.scheduled).toHaveLength(1);
    expect(h.forge.state.armed).toBe(true);
    const applyVeto = () => {
      Object.assign(h.forge.state, veto);
    };
    if (job === "conflict") await h.advanceMain("main version\n");
    const before = h.head();
    const scheduledBefore = h.forge.scheduled.length;
    const result =
      job === "follow-up" ? await h.followUp({ onSession: applyVeto }) : await h.conflict({ onSession: applyVeto });
    expect(result.status).toBe("pushed");
    expect(h.head()).not.toBe(before);
    expect(h.forge.scheduled).toHaveLength(scheduledBefore);
    await after(h, before);
  });
}

const settingsTouch: FileEntry[] = [
  { filename: ".jumi.yml", status: "modified", additions: 1, deletions: 0, changes: 1 },
];
const settingsRenameAway: FileEntry[] = [
  {
    filename: "renamed.yml",
    previous_filename: ".jumi.yml",
    status: "renamed",
    additions: 0,
    deletions: 0,
    changes: 0,
  },
];
const settingsRenameToGiteaShape: FileEntry[] = [
  { filename: ".jumi.yml", status: "renamed", additions: 0, deletions: 0, changes: 0 },
];
const excludedMatch: FileEntry[] = [
  { filename: "generated/schema.ts", status: "modified", additions: 2, deletions: 0, changes: 2 },
];
const ordinaryFiles: FileEntry[] = [
  { filename: "app.txt", status: "modified", additions: 1, deletions: 1, changes: 2 },
];
const unresolvedRename: FileEntry[] = [
  { filename: "docs/new.md", status: "renamed", additions: 0, deletions: 0, changes: 0 },
];
const excludedPolicy = 'automerge: true\nreview_exclude:\n  - "generated/**"\n';

describe("pi push auto-merge cancellation", () => {
  for (const preset of ["gitea", "github"] as const) {
    for (const job of ["follow-up", "conflict"] as const) {
      test(`${preset} ${job}: ordinary push lands, preserves the armed schedule and never enables`, async () => {
        await armedPush(preset, job, {}, { files: ordinaryFiles }, async (h) => {
          expect(h.show("app.txt")).toContain(job === "follow-up" ? "followup" : "resolved");
          expect(h.forge.state.armed).toBe(true);
          expect(h.forge.cancels).toEqual([]);
          expect(h.forge.scheduled).toHaveLength(1);
          expect(h.forge.automergeNotes()).toEqual([]);
        });
      });

      test(`${preset} ${job}: a root settings touch cancels once, disarms and posts the settings note`, async () => {
        await armedPush(preset, job, {}, { files: settingsTouch }, async (h) => {
          expect(h.forge.cancels).toEqual([PR]);
          expect(h.forge.state.armed).toBe(false);
          expect(h.forge.scheduled).toHaveLength(1);
          const notes = h.forge.automergeNotes();
          expect(notes).toHaveLength(1);
          expect(notes[0]).toContain("cancelled the auto-merge schedule");
          expect(notes[0]).toContain(".jumi.yml");
        });
      });

      test(`${preset} ${job}: settings renames cancel once with the settings note`, async () => {
        for (const files of [settingsRenameAway, settingsRenameToGiteaShape]) {
          await armedPush(preset, job, {}, { files }, async (h) => {
            expect(h.forge.cancels).toEqual([PR]);
            expect(h.forge.state.armed).toBe(false);
            const notes = h.forge.automergeNotes();
            expect(notes).toHaveLength(1);
            expect(notes[0]).toContain("changes the repository settings file");
          });
        }
      });

      test(`${preset} ${job}: a review_exclude match cancels once and avoids review-coverage claims`, async () => {
        await armedPush(preset, job, {}, { files: excludedMatch, repoFile: excludedPolicy }, async (h) => {
          expect(h.forge.cancels).toEqual([PR]);
          expect(h.forge.state.armed).toBe(false);
          const notes = h.forge.automergeNotes();
          expect(notes).toHaveLength(1);
          expect(notes[0]).toContain("cancelled the auto-merge schedule");
          expect(notes[0]).toContain("review_exclude");
          expect(notes[0]).toContain("generated/schema.ts");
          expect(notes[0]).not.toContain("green review");
          expect(notes[0]).not.toContain("left out of review");
          expect(notes[0]).not.toContain("patches not read");
        });
      });

      test(`${preset} ${job}: unreadable files and unresolved rename evidence cancel silently`, async () => {
        for (const veto of [
          { files: unresolvedRename },
          { files: [], filesError: new Error("pull files down") },
          { files: [], filesMissing: true },
          { files: null },
        ] as Partial<ForgeState>[]) {
          await armedPush(preset, job, {}, veto, async (h) => {
            expect(h.forge.cancels).toEqual([PR]);
            expect(h.forge.state.armed).toBe(false);
            expect(h.forge.automergeNotes()).toEqual([]);
          });
        }
      });

      test(`${preset} ${job}: a successful empty file list carries no veto`, async () => {
        await armedPush(preset, job, {}, { files: [] }, async (h) => {
          expect(h.forge.cancels).toEqual([]);
          expect(h.forge.state.armed).toBe(true);
          expect(h.forge.automergeNotes()).toEqual([]);
        });
      });

      test(`${preset} ${job}: unknown default branch, invalid and unreadable settings cancel silently`, async () => {
        for (const veto of [
          { files: ordinaryFiles, defaultBranch: new Error("repo detail down") },
          { files: ordinaryFiles, defaultBranch: null },
          { files: ordinaryFiles, repoFile: "not: [valid" },
          { files: ordinaryFiles, repoFile: new Error("settings 500") },
          { files: ordinaryFiles, repoFile: new Error("settings 500"), ownerFile: "automerge: true\n" },
        ] as Partial<ForgeState>[]) {
          await armedPush(preset, job, {}, veto, async (h) => {
            expect(h.forge.cancels).toEqual([PR]);
            expect(h.forge.state.armed).toBe(false);
            expect(h.forge.automergeNotes()).toEqual([]);
          });
        }
      });

      test(`${preset} ${job}: owner denial wins over the settings veto and preserves the owner note`, async () => {
        await withHarness(preset, {}, async (h) => {
          const implemented = await h.implement();
          expect(implemented.status).toBe("pr");
          expect(h.forge.state.armed).toBe(true);
          if (job === "conflict") await h.advanceMain("main version\n");
          const before = h.head();
          const result =
            job === "follow-up"
              ? await h.followUp({
                  onSession: () => {
                    h.forge.state.ownerFile = "unknown_owner_key: 1\n";
                    h.forge.state.files = settingsTouch;
                  },
                })
              : await h.conflict({
                  onSession: () => {
                    h.forge.state.ownerFile = "unknown_owner_key: 1\n";
                    h.forge.state.files = settingsTouch;
                  },
                });
          expect(result.status).toBe("pushed");
          expect(h.head()).not.toBe(before);
          expect(h.forge.cancels).toEqual([PR]);
          expect(h.forge.state.armed).toBe(false);
          expect(h.forge.scheduled).toHaveLength(1);
          expect(h.forge.automergeNotes()).toEqual([]);
          const ownerNotes = h.forge.ownerNotes();
          expect(ownerNotes).toHaveLength(1);
          expect(ownerNotes[0]).toContain("did not start work");
          expect(ownerNotes[0]).toContain("owner settings file");
        });
      });

      test(`${preset} ${job}: a failed cancellation is logged, posts no sticky and keeps publication`, async () => {
        await withHarness(preset, {}, async (h) => {
          const implemented = await h.implement();
          expect(implemented.status).toBe("pr");
          h.forge.state.cancelError = new Error("cancel boom");
          h.forge.state.files = settingsTouch;
          if (job === "conflict") await h.advanceMain("main version\n");
          const before = h.head();
          const result = job === "follow-up" ? await h.followUp() : await h.conflict();
          expect(result.status).toBe("pushed");
          expect(h.head()).not.toBe(before);
          expect(h.forge.cancels).toEqual([PR]);
          expect(h.forge.state.armed).toBe(true);
          expect(h.forge.scheduled).toHaveLength(1);
          expect(h.forge.automergeNotes()).toEqual([]);
          expect(h.logs.some((line) => line.includes("cancel failed"))).toBe(true);
        });
      });

      test(`${preset} ${job}: a human-authored request with a human enabler still cancels`, async () => {
        await armedPush(
          preset,
          job,
          { prUser: "alice", enabler: { login: "alice", type: "User" } },
          { files: settingsTouch },
          async (h) => {
            expect(h.forge.cancels).toEqual([PR]);
            expect(h.forge.state.armed).toBe(false);
            expect(h.forge.automergeNotes()).toHaveLength(1);
          }
        );
      });
    }
  }
});

describe("pi push auto-merge cancellation schedule states", () => {
  for (const preset of ["gitea", "github"] as const) {
    test(`${preset}: an unarmed pull returns silently on GitHub and evaluates regardless on Gitea`, async () => {
      await withHarness(preset, { repoFile: "automerge: false\n" }, async (h) => {
        const implemented = await h.implement();
        expect(implemented.status).toBe("pr");
        expect(h.forge.scheduled).toEqual([]);
        expect(h.forge.state.armed).toBe(false);
        expect(h.forge.automergeNotes()).toEqual([]);
        // Now the repository opts in, but the pull itself was never armed.
        h.forge.state.repoFile = "automerge: true\n";
        const before = h.head();
        const result = await h.followUp({
          onSession: () => {
            h.forge.state.files = settingsTouch;
          },
        });
        expect(result.status).toBe("pushed");
        expect(h.head()).not.toBe(before);
        expect(h.forge.scheduled).toEqual([]);
        expect(h.forge.state.armed).toBe(false);
        expect(h.forge.cancels).toEqual(preset === "github" ? [] : [PR]);
        expect(h.forge.automergeNotes()).toEqual([]);
      });
    });

    test(`${preset}: a dropped schedule is absent (no sticky) and is never re-armed`, async () => {
      await withHarness(preset, {}, async (h) => {
        const implemented = await h.implement();
        expect(implemented.status).toBe("pr");
        expect(h.forge.scheduled).toHaveLength(1);
        h.forge.state.armed = false; // the forge dropped the schedule on the push
        const before = h.head();
        const result = await h.followUp({
          onSession: () => {
            h.forge.state.files = settingsTouch;
          },
        });
        expect(result.status).toBe("pushed");
        expect(h.head()).not.toBe(before);
        expect(h.forge.scheduled).toHaveLength(1);
        expect(h.forge.state.armed).toBe(false);
        expect(h.forge.cancels).toEqual(preset === "github" ? [] : [PR]);
        expect(h.forge.automergeNotes()).toEqual([]);
      });
    });

    test(`${preset}: a refused schedule at open is not retried and posts no cancellation sticky`, async () => {
      await withHarness(preset, { refuseSchedule: true }, async (h) => {
        const implemented = await h.implement();
        expect(implemented.status).toBe("pr");
        expect(h.forge.scheduled).toHaveLength(1);
        expect(h.forge.state.armed).toBe(false);
        const refusedNotes = h.forge.automergeNotes();
        expect(refusedNotes).toHaveLength(1);
        expect(refusedNotes[0]).toContain(AUTOMERGE_REFUSED_MARKER);
        h.forge.state.refuseSchedule = false;
        const before = h.head();
        const result = await h.followUp({
          onSession: () => {
            h.forge.state.files = settingsTouch;
          },
        });
        expect(result.status).toBe("pushed");
        expect(h.head()).not.toBe(before);
        expect(h.forge.scheduled).toHaveLength(1);
        expect(h.forge.state.armed).toBe(false);
        expect(h.forge.cancels).toEqual(preset === "github" ? [] : [PR]);
        expect(h.forge.automergeNotes()).toHaveLength(1);
        expect(h.forge.automergeNotes()[0]).toContain(AUTOMERGE_REFUSED_MARKER);
      });
    });

    test(`${preset}: the next eligible push reads fresh files`, async () => {
      await withHarness(preset, {}, async (h) => {
        await h.implement();
        h.forge.state.files = ordinaryFiles;
        const first = await h.followUp();
        expect(first.status).toBe("pushed");
        expect(h.forge.cancels).toEqual([]);
        expect(h.forge.state.armed).toBe(true);
        h.forge.state.triggerCommentId = 102;
        const before = h.head();
        const second = await h.followUp({
          steps: followUpSteps("second"),
          onSession: () => {
            h.forge.state.files = settingsTouch;
          },
        });
        expect(second.status).toBe("pushed");
        expect(h.head()).not.toBe(before);
        expect(h.forge.cancels).toEqual([PR]);
        expect(h.forge.state.armed).toBe(false);
        expect(h.forge.scheduled).toHaveLength(1);
        expect(h.forge.automergeNotes()).toHaveLength(1);
      });
    });
  }
});

describe("pi push auto-merge cancellation publication outcomes", () => {
  for (const preset of ["gitea", "github"] as const) {
    test(`${preset}: skipPush publication runs no auto-merge recheck`, async () => {
      await withHarness(preset, {}, async (h) => {
        const implemented = await h.implement();
        expect(implemented.status).toBe("pr");
        const before = h.head();
        const marked = h.forge.calls.length;
        const result = await h.followUp({
          skipPush: true,
          onSession: () => {
            h.forge.state.files = settingsTouch;
          },
        });
        expect(result.status).toBe("pushed");
        expect(h.head()).toBe(before);
        const after = h.forge.calls.slice(marked);
        expect(after).not.toContain("cancelAutoMerge");
        expect(after).not.toContain("scheduleAutoMerge");
        expect(h.forge.state.armed).toBe(true);
        expect(h.forge.automergeNotes()).toEqual([]);
      });
    });

    test(`${preset}: skipped guarded publication runs no auto-merge recheck`, async () => {
      await withHarness(preset, {}, async (h) => {
        const implemented = await h.implement();
        expect(implemented.status).toBe("pr");
        const before = h.head();
        const marked = h.forge.calls.length;
        const result = await h.followUp({
          onSession: () => {
            h.forge.state.prState = "closed";
            h.forge.state.files = settingsTouch;
          },
        });
        expect(result.status).toBe("skipped");
        if (result.status === "skipped") expect(result.reason).toContain("closed");
        expect(h.head()).toBe(before);
        const after = h.forge.calls.slice(marked);
        expect(after).not.toContain("cancelAutoMerge");
        expect(after).not.toContain("scheduleAutoMerge");
        expect(h.forge.state.armed).toBe(true);
        expect(h.forge.automergeNotes()).toEqual([]);
      });
    });

    test(`${preset}: a failed publication push runs no auto-merge recheck`, async () => {
      await withHarness(preset, {}, async (h) => {
        const implemented = await h.implement();
        expect(implemented.status).toBe("pr");
        const before = h.head();
        const hook = join(h.bare, "hooks", "pre-receive");
        await writeFile(hook, "#!/bin/sh\nexit 1\n");
        await chmod(hook, 0o755);
        const marked = h.forge.calls.length;
        let error: unknown;
        try {
          await h.followUp({
            onSession: () => {
              h.forge.state.files = settingsTouch;
            },
          });
        } catch (err) {
          error = err;
        }
        expect(error).toBeDefined();
        expect(h.head()).toBe(before);
        const after = h.forge.calls.slice(marked);
        expect(after).not.toContain("cancelAutoMerge");
        expect(after).not.toContain("scheduleAutoMerge");
        expect(h.forge.state.armed).toBe(true);
        expect(h.forge.automergeNotes()).toEqual([]);
      });
    });
  }
});

interface DirectFake {
  calls: string[];
  notes: string[];
  cancelCalls: number;
  state: {
    files: unknown;
    filesError?: Error;
    ownerFile: string | Error | undefined;
    ownerReadThrows: Error | undefined;
    repoFile: string | Error | undefined;
    defaultBranch: string | Error | null;
    cancelResult: boolean | "throw";
    noteError?: Error;
    scheduleCalls: number;
  };
  input: (overrides?: Record<string, unknown>) => Parameters<typeof cancelAutomergeAfterPiPush>[0];
}

function directFake(init: Partial<DirectFake["state"]> = {}): DirectFake {
  const calls: string[] = [];
  const notes: string[] = [];
  const state: DirectFake["state"] = {
    files: [],
    ownerFile: undefined,
    ownerReadThrows: undefined,
    repoFile: "automerge: true\n",
    defaultBranch: "main",
    cancelResult: true,
    scheduleCalls: 0,
    ...init,
  };
  const api = {
    getRepo: async (_owner: string, repo: string) => {
      calls.push("getRepo");
      if (repo === ".jumi" || repo === "jumi-config") return { default_branch: "main" };
      if (state.defaultBranch instanceof Error) throw state.defaultBranch;
      return typeof state.defaultBranch === "string" ? { default_branch: state.defaultBranch } : {};
    },
    getPR: async () => {
      calls.push("getPR");
      return {
        number: PR,
        title: "t",
        body: "b",
        state: "open",
        html_url: "x",
        user: { login: "alice" },
        head: { ref: BRANCH, sha: "headsha", repo: { full_name: `${OWNER}/${REPO}` } },
        base: { ref: "main", sha: "basesha" },
        merged: false,
        created_at: "",
        updated_at: "",
        labels: [],
        autoMergeEnabled: true,
      };
    },
    getPRFiles: async () => {
      calls.push("getPRFiles");
      if (state.filesError) throw state.filesError;
      return state.files;
    },
    getRepoFile: async (_o: string, repo: string) => {
      calls.push("getRepoFile");
      const ownerRepo = repo === ".jumi" || repo === "jumi-config";
      if (ownerRepo && state.ownerReadThrows) throw state.ownerReadThrows;
      const source = ownerRepo ? state.ownerFile : state.repoFile;
      if (source instanceof Error) throw source;
      if (typeof source === "string") return { found: true, content: source };
      return { found: false };
    },
    cancelAutoMerge: async () => {
      calls.push("cancelAutoMerge");
      if (state.cancelResult === "throw") throw new Error("cancel boom");
      return state.cancelResult;
    },
    scheduleAutoMerge: async () => {
      calls.push("scheduleAutoMerge");
      state.scheduleCalls += 1;
    },
    findStickyIssueComment: async () => undefined,
    createIssueComment: async (_o: string, _r: string, _n: number, body: string) => {
      calls.push("createIssueComment");
      if (state.noteError) throw state.noteError;
      notes.push(body);
      return { id: 1, body, user: { login: BOT }, created_at: "", updated_at: "" };
    },
    updateIssueComment: async (_o: string, _r: string, id: number, body: string) => {
      calls.push("updateIssueComment");
      if (state.noteError) throw state.noteError;
      notes.push(body);
      return { id, body, user: { login: BOT }, created_at: "", updated_at: "" };
    },
    listIssueComments: async () => [],
    listIssueTimeline: async () => [],
    getIssue: async () => {
      throw new Error("not used");
    },
    addIssueLabel: async () => undefined,
    getCollaboratorPermission: async () => ({ permission: "write" }),
    getBranch: async () => ({ protected: true, enableStatusCheck: true, requiredContexts: [JUMI_REVIEW_CONTEXT] }),
  };
  return {
    calls,
    notes,
    get cancelCalls() {
      return calls.filter((call) => call === "cancelAutoMerge").length;
    },
    state,
    input: (overrides = {}) => ({
      api: api as never,
      forgeKind: "gitea" as const,
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      automergeRepos: [] as readonly string[],
      botUsername: BOT,
      livePr: { autoMergeEnabled: true },
      log: () => undefined,
      ...overrides,
    }),
  };
}

describe("cancelAutomergeAfterPiPush rules", () => {
  test("deployment disabled or allowlist excluded skips every read and call", async () => {
    const off = directFake({ files: settingsTouch });
    await cancelAutomergeAfterPiPush(off.input({ automergeEnabled: false }));
    expect(off.calls).toEqual([]);
    const unlisted = directFake({ files: settingsTouch });
    await cancelAutomergeAfterPiPush(unlisted.input({ automergeRepos: ["other/repo"] }));
    expect(unlisted.calls).toEqual([]);
    // Real work next to the suppressed cases still cancels and notes.
    const allowed = directFake({ files: settingsTouch });
    await cancelAutomergeAfterPiPush(allowed.input());
    expect(allowed.cancelCalls).toBe(1);
    expect(allowed.notes).toHaveLength(1);
  });

  test("missing or failed file lists cancel silently", async () => {
    for (const failure of [
      { files: [], filesError: new Error("file list down") },
      { files: undefined },
      { files: "not a list" },
    ] as const) {
      const fake = directFake({ files: failure.files });
      if ("filesError" in failure) fake.state.filesError = failure.filesError;
      await cancelAutomergeAfterPiPush(fake.input());
      expect(fake.cancelCalls).toBe(1);
      expect(fake.notes).toEqual([]);
    }
    const missingMethod = directFake({ files: [] });
    (missingMethod.input() as { api: { getPRFiles: unknown } }).api.getPRFiles = undefined;
    await cancelAutomergeAfterPiPush(missingMethod.input());
    expect(missingMethod.cancelCalls).toBe(1);
    expect(missingMethod.notes).toEqual([]);
  });

  test("GitHub evaluates only with an armed live PR; Gitea evaluates regardless", async () => {
    const unarmed = directFake({ files: settingsTouch });
    await cancelAutomergeAfterPiPush(unarmed.input({ forgeKind: "github", livePr: undefined }));
    expect(unarmed.calls).toEqual([]);
    const nullFlag = directFake({ files: settingsTouch });
    await cancelAutomergeAfterPiPush(nullFlag.input({ forgeKind: "github", livePr: {} }));
    expect(nullFlag.calls).toEqual([]);
    const armed = directFake({ files: settingsTouch });
    await cancelAutomergeAfterPiPush(armed.input({ forgeKind: "github", livePr: { autoMergeEnabled: true } }));
    expect(armed.cancelCalls).toBe(1);
    expect(armed.notes).toHaveLength(1);
    const gitea = directFake({ files: settingsTouch });
    await cancelAutomergeAfterPiPush(gitea.input({ forgeKind: "gitea", livePr: undefined }));
    expect(gitea.cancelCalls).toBe(1);
    expect(gitea.notes).toHaveLength(1);
  });

  test("the owner settings repository veto wins over a failed file list and notes on confirmed removal", async () => {
    const fake = directFake({ files: [], filesError: new Error("file list down") });
    await cancelAutomergeAfterPiPush(fake.input({ repo: ".jumi", automergeRepos: ["kirmanak/.jumi"] }));
    expect(fake.cancelCalls).toBe(1);
    expect(fake.notes).toHaveLength(1);
    expect(fake.notes[0]).toContain("owner settings repository");

    const absent = directFake({
      files: [],
      filesError: new Error("file list down"),
      cancelResult: false,
    });
    await cancelAutomergeAfterPiPush(absent.input({ repo: ".jumi", automergeRepos: ["kirmanak/.jumi"] }));
    expect(absent.cancelCalls).toBe(1);
    expect(absent.notes).toEqual([]);
  });

  test("owner denial precedes the owner settings repository and unreadable files", async () => {
    const fake = directFake({ files: [] });
    await cancelAutomergeAfterPiPush(
      fake.input({
        repo: ".jumi",
        automergeRepos: ["kirmanak/.jumi"],
        ownerLoad: { state: "invalid", error: "bad owner file" },
        ownerRequired: false,
      })
    );
    expect(fake.cancelCalls).toBe(1);
    expect(fake.notes).toHaveLength(1);
    expect(fake.notes[0]).toContain("did not start work");
    expect(fake.notes[0]).not.toContain("owner settings repository");
  });

  test("owner denial preserves its note even when the cancellation fails or is absent", async () => {
    for (const cancelResult of [false, "throw"] as const) {
      const fake = directFake({ files: [], cancelResult, ownerFile: "not: [valid" });
      const logs: string[] = [];
      await cancelAutomergeAfterPiPush(fake.input({ ownerRequired: false, log: (line: string) => logs.push(line) }));
      expect(fake.cancelCalls).toBe(1);
      expect(fake.notes).toHaveLength(1);
      expect(fake.notes[0]).toContain("did not start work");
      expect(fake.notes[0]).not.toContain(AUTOMERGE_NOTE_MARKER);
      if (cancelResult === "throw") expect(logs.some((line) => line.includes("cancel failed"))).toBe(true);
    }
  });

  test("a root settings touch outranks a review_exclude match", async () => {
    const fake = directFake({
      files: [...settingsTouch, ...excludedMatch],
      repoFile: excludedPolicy,
    });
    await cancelAutomergeAfterPiPush(fake.input());
    expect(fake.cancelCalls).toBe(1);
    expect(fake.notes).toHaveLength(1);
    expect(fake.notes[0]).toContain("changes the repository settings file");
    expect(fake.notes[0]).not.toContain("review_exclude");
  });

  test("unresolved rename evidence outranks a settings rename and posts no note", async () => {
    const fake = directFake({
      files: [
        ...settingsRenameAway,
        { filename: "docs/new.md", status: "renamed", additions: 0, deletions: 0, changes: 0 },
      ],
    });
    await cancelAutomergeAfterPiPush(fake.input());
    expect(fake.cancelCalls).toBe(1);
    expect(fake.notes).toEqual([]);
  });

  test("a settings rename to the root file with Gitea adapter output cancels with the settings note", async () => {
    const fake = directFake({ files: settingsRenameToGiteaShape });
    await cancelAutomergeAfterPiPush(fake.input());
    expect(fake.cancelCalls).toBe(1);
    expect(fake.notes).toHaveLength(1);
    expect(fake.notes[0]).toContain("changes the repository settings file");
  });

  test("a review_exclude veto posts no note when the removal is absent or failed, and logs failure", async () => {
    const absent = directFake({ files: excludedMatch, repoFile: excludedPolicy, cancelResult: false });
    await cancelAutomergeAfterPiPush(absent.input());
    expect(absent.cancelCalls).toBe(1);
    expect(absent.notes).toEqual([]);

    const failed = directFake({ files: excludedMatch, repoFile: excludedPolicy, cancelResult: "throw" });
    const logs: string[] = [];
    await cancelAutomergeAfterPiPush(failed.input({ log: (line: string) => logs.push(line) }));
    expect(failed.cancelCalls).toBe(1);
    expect(failed.notes).toEqual([]);
    expect(logs.some((line) => line.includes("cancel failed"))).toBe(true);
  });

  test("missing settings supply no patterns while invalid or unreadable settings cancel silently", async () => {
    const missing = directFake({ files: ordinaryFiles, repoFile: undefined });
    await cancelAutomergeAfterPiPush(missing.input());
    expect(missing.cancelCalls).toBe(0);
    expect(missing.notes).toEqual([]);

    for (const repoFile of ["not: [valid", new Error("settings 500")] as const) {
      const fake = directFake({ files: ordinaryFiles, repoFile });
      await cancelAutomergeAfterPiPush(fake.input());
      expect(fake.cancelCalls).toBe(1);
      expect(fake.notes).toEqual([]);
    }
    // A valid owner file with an unreadable repository file still leaves the
    // exclusion policy unknown (the shared unreadable-repo safeguard load).
    const mergedUnreadable = directFake({
      files: ordinaryFiles,
      repoFile: new Error("settings 500"),
      ownerFile: "automerge: true\n",
    });
    await cancelAutomergeAfterPiPush(mergedUnreadable.input());
    expect(mergedUnreadable.cancelCalls).toBe(1);
    expect(mergedUnreadable.notes).toEqual([]);
  });

  test("unknown default branch and the marked owner fallback cancel silently", async () => {
    for (const defaultBranch of [new Error("repo down"), null, ""] as const) {
      const fake = directFake({ files: ordinaryFiles, defaultBranch });
      await cancelAutomergeAfterPiPush(fake.input());
      expect(fake.cancelCalls).toBe(1);
      expect(fake.notes).toEqual([]);
    }
    const fallback = directFake({
      files: ordinaryFiles,
      ownerReadThrows: new Error("owner lookup failed"),
    });
    await cancelAutomergeAfterPiPush(fallback.input({ ownerLoad: { state: "valid" }, ownerRequired: false }));
    expect(fallback.cancelCalls).toBe(1);
    expect(fallback.notes).toEqual([]);
  });

  test("a successful empty file list needs no exclusion policy and carries no veto", async () => {
    for (const defaultBranch of [new Error("repo down"), null] as const) {
      const fake = directFake({ files: [], defaultBranch });
      await cancelAutomergeAfterPiPush(fake.input());
      expect(fake.cancelCalls).toBe(0);
      expect(fake.notes).toEqual([]);
      expect(fake.calls).toContain("getPRFiles");
      expect(fake.calls).not.toContain("cancelAutoMerge");
    }
  });

  test("a failed note or an unexpected check failure never throws", async () => {
    const noteFails = directFake({ files: settingsTouch, noteError: new Error("comment 500") });
    const logs: string[] = [];
    await cancelAutomergeAfterPiPush(noteFails.input({ log: (line: string) => logs.push(line) }));
    expect(noteFails.cancelCalls).toBe(1);
    expect(logs.some((line) => line.includes("automerge note failed"))).toBe(true);

    const broken = directFake({ files: settingsTouch });
    await expect(cancelAutomergeAfterPiPush({ ...broken.input(), api: undefined as never })).resolves.toBeUndefined();
  });

  test("never schedules or restores", async () => {
    const fake = directFake({ files: settingsTouch });
    await cancelAutomergeAfterPiPush(fake.input());
    expect(fake.state.scheduleCalls).toBe(0);
    expect(fake.calls).not.toContain("scheduleAutoMerge");
  });
});
