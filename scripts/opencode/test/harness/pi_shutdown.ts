/**
 * Shared fake Pi/GitHub fixtures for the one-shot shutdown contract tests
 * (jumi#1386), used by both the memory suite and the real-Postgres suite.
 */
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { runOneShotJob } from "../../src/job.ts";
import type { PiJobSeams } from "../../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../../src/pi_opencode_go.ts";
import type { PiProfileCatalog } from "../../src/pi_profiles.ts";
import type { ReviewJobStore } from "../../src/review_jobs.ts";
import { makeIssueApi, makeReviewApi } from "../fakes/forge.ts";
import { makeConfig, makeFile, makeWorkerConfig } from "../fixtures.ts";
import { withEnv } from "./env.ts";
import { withTempDirs } from "./temp.ts";

export const SHUTDOWN_HEAD = "a".repeat(40);
export const SHUTDOWN_OTHER_HEAD = "c".repeat(40);

function shutdownPiDeployment() {
  const catalog: PiProfileCatalog = {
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
  return { mode: "pi" as const, catalog, allowlist: ["pi-go-spark"] };
}

export function githubPiConfigs(home: string, work: string) {
  const overrides = {
    workdir: work,
    home,
    harnessMode: "pi" as const,
    forge: "github" as const,
    giteaUrl: "https://github.example",
    opencodeWellKnownUrl: "disabled",
  };
  return { engineConfig: makeConfig(overrides), workerConfig: makeWorkerConfig(overrides) };
}

export function runGithubPiReview(opts: {
  store: ReviewJobStore;
  home: string;
  work: string;
  api: unknown;
  seams: PiJobSeams;
  jobId?: number;
  leasedBy?: string;
  abortSignal?: AbortSignal;
  logger?: (message: string) => void;
}) {
  const { engineConfig, workerConfig } = githubPiConfigs(opts.home, opts.work);
  return runOneShotJob({
    store: opts.store,
    jobId: opts.jobId ?? 1,
    engineConfig,
    workerConfig,
    api: opts.api as never,
    logger: opts.logger ?? (() => undefined),
    ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    leasedBy: opts.leasedBy ?? "probe",
    engineExtras: { piDeployment: shutdownPiDeployment(), piSeams: opts.seams },
  });
}

export function runGithubPiFollowUp(opts: {
  store: ReviewJobStore;
  home: string;
  work: string;
  api: unknown;
  seams: PiJobSeams;
  jobId?: number;
  leasedBy?: string;
  abortSignal?: AbortSignal;
  logger?: (message: string) => void;
}) {
  const { engineConfig, workerConfig } = githubPiConfigs(opts.home, opts.work);
  return runOneShotJob({
    store: opts.store,
    jobId: opts.jobId ?? 1,
    engineConfig,
    workerConfig,
    api: opts.api as never,
    logger: opts.logger ?? (() => undefined),
    ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    leasedBy: opts.leasedBy ?? "probe",
    workerExtras: { piDeployment: shutdownPiDeployment(), piSeams: opts.seams },
  });
}

export function failureStatusCalls(api: { callsTo: (method: string) => Array<{ args: unknown[] }> }) {
  return api.callsTo("createCommitStatus").filter((call) => {
    const payload = call.args[3] as { state?: string } | undefined;
    return payload?.state === "failure";
  });
}

export async function withShutdownReviewWorkspace(
  run: (home: string, work: string, checkout: string) => Promise<void>
): Promise<void> {
  const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
  try {
    await withTempDirs(["jumi-pi-shut-home-", "jumi-pi-shut-work-"], async (home, work) => {
      const checkout = `${work}/checkout`;
      await Bun.write(`${checkout}/src/demo.ts`, "old\n");
      await run(home, work, checkout);
    });
  } finally {
    restore();
  }
}

export async function withShutdownFollowUpWorkspace(
  run: (home: string, work: string, workerDir: string) => Promise<void>
): Promise<void> {
  const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });
  try {
    await withTempDirs(["jumi-pi-shutw-home-", "jumi-pi-shutw-work-"], async (home, work) => {
      const workerDir = `${work}/worker`;
      await Bun.write(`${workerDir}/README.md`, "seed\n");
      await run(home, work, workerDir);
    });
  } finally {
    restore();
  }
}

export interface AbortLoopbackOpts {
  abortText?: string;
  autoFinish?: boolean;
  /** Emit an error event instead of a done(aborted) message on abort. */
  abortMode?: "done" | "error";
  /** Return a stream whose async iterator and result reject on abort. */
  rejectStreamOnAbort?: boolean;
  /** Keep the stream open after abort until this promise resolves. */
  holdAbortUntil?: Promise<void>;
}

export async function makeAbortLoopback(onPrompt: () => void, opts: AbortLoopbackOpts = {}) {
  const api = {
    streamSimple(model: never, _context: never, streamOptions?: { signal?: AbortSignal }) {
      const stream = createAssistantMessageEventStream();
      onPrompt();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        const errorText = opts.abortText ?? "Request was aborted";
        const msg = {
          role: "assistant",
          content: [{ type: "text", text: errorText }],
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
          stopReason: opts.abortMode === "error" ? "error" : "aborted",
          errorMessage: errorText,
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: msg } as never);
        if (opts.abortMode === "error") stream.push({ type: "error", error: msg } as never);
        else stream.push({ type: "done", reason: "aborted", message: msg } as never);
        stream.end(msg as never);
      };
      const finishOnAbort = () => {
        if (opts.holdAbortUntil) void opts.holdAbortUntil.then(finish);
        else finish();
      };
      if (opts.rejectStreamOnAbort) {
        const fail = () => new Error(opts.abortText ?? "Request aborted");
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                new Promise((_resolve, reject) => {
                  if (streamOptions?.signal?.aborted) reject(fail());
                  else streamOptions?.signal?.addEventListener("abort", () => reject(fail()), { once: true });
                }),
              return: async () => ({ done: true as const, value: undefined }),
            };
          },
          result: () => Promise.reject(fail()),
        } as never;
      }
      if (opts.autoFinish) setTimeout(finish, 5);
      else if (streamOptions?.signal?.aborted) finishOnAbort();
      else streamOptions?.signal?.addEventListener("abort", finishOnAbort, { once: true });
      return stream;
    },
    stream(model: never, context: never, options?: never) {
      return (this as unknown as { streamSimple: (m: never, c: never, o?: never) => never }).streamSimple(
        model,
        context,
        options
      );
    },
  };
  const provider = createProvider({
    id: "jumi-pi-shutdown-contract-loopback",
    name: "loopback",
    models: [
      {
        id: "loopback-1",
        name: "loopback",
        api: "openai-completions",
        provider: "jumi-pi-shutdown-contract-loopback",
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
  const model = runtime.getModel("jumi-pi-shutdown-contract-loopback", "loopback-1");
  if (!model) throw new Error("loopback model missing");
  return { runtime, model };
}

function githubRepo() {
  return {
    name: "demo",
    full_name: "kirmanak/demo",
    html_url: "https://github.example/kirmanak/demo",
    clone_url: "https://github.example/kirmanak/demo.git",
    default_branch: "main",
    owner: { login: "kirmanak" },
    private: false,
  };
}

function githubPull(head = SHUTDOWN_HEAD) {
  return {
    number: 7,
    title: "Add feature",
    body: "PR body",
    state: "open" as const,
    html_url: "https://github.example/kirmanak/demo/pull/7",
    user: { login: "alice" },
    head: { ref: "feature", sha: head, repo: { full_name: "kirmanak/demo", clone_url: githubRepo().clone_url } },
    base: { ref: "main", sha: "b".repeat(40) },
    merged: false,
    created_at: "",
    updated_at: "",
  };
}

export function githubReviewApi(state: { head: string } = { head: SHUTDOWN_HEAD }) {
  return makeReviewApi({
    getRepo: async () => githubRepo() as never,
    getPR: async () => githubPull(state.head) as never,
    getPRFiles: async () => [makeFile({ filename: "src/demo.ts" })],
    listCommitStatuses: async () => [{ id: 1, context: "ci/build", state: "success" }] as never,
    listCheckRuns: async () =>
      [{ id: 2, context: "ci/test", status: "completed", conclusion: "success", state: "success" }] as never,
    listActionJobs: async () => [],
    getRepoFile: async () => ({ found: false }) as never,
  });
}

function reviewFeedbackComment(head = SHUTDOWN_HEAD) {
  return {
    id: 38022,
    body: [
      "<!-- jumi-review:kirmanak/demo#7 -->",
      "### Jumi review",
      "",
      `Reviewed commit: \`${head}\``,
      "",
      "src/demo.ts:1: blocking: fix the null deref",
      "<!-- jumi-check: failure -->",
    ].join("\n"),
    user: { login: "jumi" },
    created_at: "",
    updated_at: "",
  };
}

export function githubFollowUpApi(state: { head: string } = { head: SHUTDOWN_HEAD }) {
  return makeIssueApi({
    getRepo: async () => githubRepo() as never,
    getPR: async () => githubPull(state.head) as never,
    listIssueComments: async () => [reviewFeedbackComment(state.head)] as never,
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
    listCommitStatuses: async () => [{ id: 1, context: "ci/build", state: "success" }] as never,
    listCheckRuns: async () =>
      [{ id: 2, context: "ci/test", status: "completed", conclusion: "success", state: "success" }] as never,
    listActionJobs: async () => [],
    getRepoFile: async (_o: string, r: string) =>
      r === "jumi-config" ? ({ found: true, content: "automerge: true\n" } as never) : ({ found: false } as never),
  });
}
