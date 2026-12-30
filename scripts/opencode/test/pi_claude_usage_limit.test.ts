import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeIssueApi, makeReviewApi } from "../src/forge_fake.ts";
import { isLimitWaitMarker, parseLimitWaitMarker } from "../src/model_run_limit.ts";
import { CLAUDE_SUBSCRIPTION_LIMIT_NAME } from "../src/pi_claude.ts";
import {
  PI_CLAUDE_ENDPOINT,
  PI_CLAUDE_MODEL,
  PI_CLAUDE_PAYER,
  PI_CLAUDE_POOL,
  PI_CLAUDE_PROVIDER,
  PI_CLAUDE_ROUTE_NAME,
  PI_CLAUDE_TOKEN_ENV,
} from "../src/pi_claude_constants.ts";
import { parsePiClaudeStream } from "../src/pi_claude_response.ts";
import { resolvePiClaudeUsageLimit } from "../src/pi_claude_usage_limit.ts";
import { classifyPiProviderOutcome, type PiProviderOutcome } from "../src/pi_profiles.ts";
import type { PiDeployment } from "../src/pi_runtime.ts";
import type { IssueApi, ReviewApi } from "../src/ports.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { processEngineTick } from "../src/server.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeConfig, makeFile, makeIssueJob, makeJob, makeWorkerConfig } from "./fixtures.ts";
import { withFakeBins } from "./harness/bins.ts";
import { withEnv } from "./harness/env.ts";

const NOW = 1_800_000_000_000;

function resultEvent(opts: {
  isError?: boolean;
  apiErrorType?: string;
  apiErrorStatus?: number;
  result?: string;
  subtype?: string;
  terminalReason?: string;
}): string {
  return JSON.stringify({
    type: "result",
    subtype: opts.subtype ?? (opts.isError ? "error_during_execution" : "success"),
    is_error: opts.isError ?? false,
    result: opts.result ?? "",
    ...(opts.apiErrorType ? { api_error_type: opts.apiErrorType } : {}),
    ...(opts.apiErrorStatus !== undefined ? { api_error_status: opts.apiErrorStatus } : {}),
    ...(opts.terminalReason ? { terminal_reason: opts.terminalReason } : {}),
    num_turns: 1,
  });
}

function assistantErrorEvent(opts: {
  apiErrorType?: string;
  apiErrorStatus?: number;
  text?: string;
  error?: string;
  serverMessage?: string;
}): string {
  return JSON.stringify({
    type: "assistant",
    is_api_error_message: true,
    ...(opts.error ? { error: opts.error } : {}),
    ...(opts.apiErrorType ? { api_error_type: opts.apiErrorType } : {}),
    ...(opts.apiErrorStatus !== undefined ? { api_error_status: opts.apiErrorStatus } : {}),
    ...(opts.serverMessage ? { api_error_params: { server_message: opts.serverMessage } } : {}),
    message: {
      id: "msg_err",
      role: "assistant",
      model: "<synthetic>",
      content: [{ type: "text", text: opts.text ?? "API Error" }],
      stop_reason: "stop_sequence",
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });
}

function rateLimitEvent(info: Record<string, unknown>): string {
  return JSON.stringify({ type: "rate_limit_event", rate_limit_info: info });
}

function classify(outcome: ReturnType<typeof parsePiClaudeStream>, nowMs = NOW) {
  const provider: PiProviderOutcome = {
    stopReason: "error",
    errorMessage: "claude helper reported an error result",
    piClaudeTurn: { helper: true, ...(outcome.usageLimit ? { usageLimit: outcome.usageLimit } : {}) },
  };
  return classifyPiProviderOutcome(provider, nowMs);
}

describe("Claude subscription limit evidence", () => {
  test("usage_limit_reached uses the latest future reset among rejected windows", () => {
    const short = NOW / 1000 + 600;
    const weekly = NOW / 1000 + 3 * 24 * 60 * 60;
    const stdout = [
      rateLimitEvent({
        status: "rejected",
        unifiedWindows: {
          five_hour: { status: "rejected", resetsAt: short, utilization: 1 },
          seven_day: { status: "rejected", resetsAt: weekly, utilization: 1 },
        },
      }),
      assistantErrorEvent({
        apiErrorType: "usage_limit_reached",
        apiErrorStatus: 429,
        error: "rate_limit",
        text: "You've hit your limit · resets 5pm (UTC)",
        serverMessage: "You've hit your limit · resets 5pm (UTC)",
      }),
      resultEvent({
        isError: true,
        apiErrorType: "usage_limit_reached",
        apiErrorStatus: 429,
        terminalReason: "api_error",
        result:
          "API Error: Server is temporarily limiting requests (not your usage limit) · You've hit your limit · resets 5pm (UTC)",
      }),
    ].join("\n");
    const outcome = parsePiClaudeStream(stdout, "claude-opus-5-5");
    expect(outcome.usageLimit?.source).toBe("usage_limit_reached");
    const classified = classify(outcome);
    expect(classified.kind).toBe("quota");
    expect(classified.claudeSubscriptionLimit?.resetAtMs).toBe(weekly * 1000);
    expect(resolvePiClaudeUsageLimit(outcome.usageLimit!, NOW).resetAtMs).toBe(weekly * 1000);
  });

  test("rate_limit_error needs a rejected five-hour or weekly window for that turn", () => {
    const reset = NOW / 1000 + 900;
    const corroborated = [
      rateLimitEvent({
        status: "rejected",
        unifiedWindows: {
          five_hour: { status: "rejected", resetsAt: reset, utilization: 1 },
          seven_day: { status: "allowed_warning", resetsAt: NOW / 1000 + 90000, utilization: 0.4 },
        },
      }),
      assistantErrorEvent({
        apiErrorType: "rate_limit_error",
        apiErrorStatus: 429,
        error: "rate_limit",
        text: "limit",
      }),
      resultEvent({
        isError: true,
        apiErrorType: "rate_limit_error",
        apiErrorStatus: 429,
        terminalReason: "api_error",
        result: "API Error: Server is temporarily limiting requests (not your usage limit) · limit",
      }),
    ].join("\n");
    const outcome = parsePiClaudeStream(corroborated, "claude-opus-5-5");
    expect(outcome.usageLimit?.source).toBe("rate_limit_window");
    const classified = classify(outcome);
    expect(classified.kind).toBe("quota");
    expect(classified.claudeSubscriptionLimit?.resetAtMs).toBe(reset * 1000);

    const bare = [
      rateLimitEvent({ status: "rejected" }),
      assistantErrorEvent({ apiErrorType: "rate_limit_error", apiErrorStatus: 429, error: "rate_limit" }),
      resultEvent({
        isError: true,
        apiErrorType: "rate_limit_error",
        apiErrorStatus: 429,
        terminalReason: "api_error",
      }),
    ].join("\n");
    const bareOutcome = parsePiClaudeStream(bare, "claude-opus-5-5");
    expect(bareOutcome.usageLimit).toBeUndefined();
    expect(classify(bareOutcome).kind).toBe("provider-failure");

    const warning = [
      rateLimitEvent({
        status: "allowed_warning",
        unifiedWindows: { five_hour: { status: "rejected", resetsAt: reset, utilization: 1 } },
      }),
      assistantErrorEvent({ apiErrorType: "rate_limit_error", apiErrorStatus: 429, error: "rate_limit" }),
      resultEvent({
        isError: true,
        apiErrorType: "rate_limit_error",
        apiErrorStatus: 429,
        terminalReason: "api_error",
      }),
    ].join("\n");
    expect(parsePiClaudeStream(warning, "claude-opus-5-5").usageLimit).toBeUndefined();
  });

  test("one-hour default, legacy diagnostic form, and copied or stderr text", () => {
    const noReset = [
      assistantErrorEvent({ apiErrorType: "usage_limit_reached", apiErrorStatus: 429, error: "rate_limit" }),
      resultEvent({
        isError: true,
        apiErrorType: "usage_limit_reached",
        apiErrorStatus: 429,
        terminalReason: "api_error",
      }),
    ].join("\n");
    const noResetOutcome = parsePiClaudeStream(noReset, "claude-opus-5-5");
    expect(classify(noResetOutcome).claudeSubscriptionLimit?.resetAtMs).toBe(NOW + 60 * 60 * 1000);

    const epoch = NOW / 1000 + 7200;
    const legacy = [
      resultEvent({
        isError: true,
        result: `Claude AI usage limit reached|${epoch}`,
        terminalReason: "api_error",
      }),
    ].join("\n");
    const legacyOutcome = parsePiClaudeStream(legacy, "claude-opus-5-5");
    expect(legacyOutcome.usageLimit?.source).toBe("legacy_diagnostic");
    expect(classify(legacyOutcome).claudeSubscriptionLimit?.resetAtMs).toBe(epoch * 1000);

    const copied = [resultEvent({ isError: false, result: "Claude AI usage limit reached|" + epoch })].join("\n");
    expect(parsePiClaudeStream(copied, "claude-opus-5-5").usageLimit).toBeUndefined();
  });

  test("an inactive tool named quota exceeded follows the ordinary path", () => {
    const output = resultEvent({
      isError: false,
      result: JSON.stringify({ calls: [{ id: "c1", name: "quota exceeded", arguments: {} }] }),
    });
    const outcome = parsePiClaudeStream(output, "claude-opus-5-5");
    expect(outcome.usageLimit).toBeUndefined();
    expect(classify(outcome).kind).toBe("provider-failure");
    expect(classify(outcome).claudeSubscriptionLimit).toBeUndefined();
  });
});

function fakeClaudeQueueScript(stateDir: string): string {
  const dir = stateDir.replace(/'/g, "'\\''");
  return `#!/bin/sh
dir='${dir}'
n=0
if [ -f "$dir/count" ]; then n=$(cat "$dir/count"); fi
n=$((n + 1))
printf '%s' "$n" > "$dir/count"
cat "$dir/out-$n.txt" 2>/dev/null || exit 1
code=0
if [ -f "$dir/exit-$n.txt" ]; then code=$(cat "$dir/exit-$n.txt"); fi
exit $code
`;
}

async function withClaudeQueue(
  outputs: string[],
  run: (stateDir: string) => Promise<void>,
  exits: number[] = []
): Promise<void> {
  const stateDir = await mkdtemp(join(tmpdir(), "jumi-claude-limit-state-"));
  try {
    for (const [index, output] of outputs.entries()) {
      await writeFile(join(stateDir, `out-${index + 1}.txt`), output);
      await writeFile(join(stateDir, `exit-${index + 1}.txt`), String(exits[index] ?? 1));
    }
    await withFakeBins({ claude: fakeClaudeQueueScript(stateDir) }, async () => run(stateDir));
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
}

function claudeDeployment() {
  return {
    mode: "pi" as const,
    catalog: {
      [PI_CLAUDE_ROUTE_NAME]: {
        provider: PI_CLAUDE_PROVIDER,
        model: PI_CLAUDE_MODEL,
        effort: "high",
        endpoint: PI_CLAUDE_ENDPOINT,
        fundingPool: PI_CLAUDE_POOL,
        payer: PI_CLAUDE_PAYER,
        credentialRef: `env:${PI_CLAUDE_TOKEN_ENV}`,
        scopes: ["public", "private"] as ("public" | "private")[],
      },
    },
    allowlist: [PI_CLAUDE_ROUTE_NAME],
  };
}

function claudeLimitOutput(resetSeconds: number, text = "You've hit your limit · resets 5pm (UTC)"): string {
  return [
    JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        unifiedWindows: {
          five_hour: { status: "rejected", resetsAt: resetSeconds, utilization: 1 },
        },
      },
    }),
    assistantErrorEvent({
      apiErrorType: "usage_limit_reached",
      apiErrorStatus: 429,
      error: "rate_limit",
      text: text,
      serverMessage: text,
    }),
    resultEvent({
      isError: true,
      apiErrorType: "usage_limit_reached",
      apiErrorStatus: 429,
      terminalReason: "api_error",
      result: text,
    }),
  ].join("\n");
}

describe("Pi Claude subscription limit wait through the review tick", () => {
  test("private Gitea review parks until the UTC reset, posts the named wait, starts nothing early", async () => {
    const root = await mkdtemp(join(tmpdir(), "jumi-claude-limit-review-"));
    const checkout = join(root, "checkout");
    const home = join(root, "home");
    await mkdir(join(checkout, "src"), { recursive: true });
    await mkdir(home, { recursive: true });
    await writeFile(join(checkout, "src", "demo.ts"), "old\n");
    const t0 = Date.now();
    const resetSeconds = Math.floor(t0 / 1000) + 3600;
    const verdictCall = JSON.stringify({
      calls: [{ id: "call-verdict", name: "jumi_set_verdict", arguments: { state: "success", reason: "resumed ok" } }],
    });
    const final = JSON.stringify({ final: "done" });
    try {
      await withEnv({ [PI_CLAUDE_TOKEN_ENV]: "dummy-token", JUMI_ALLOW_UNSANDBOXED_REVIEWS: undefined }, async () => {
        await withClaudeQueue([
          claudeLimitOutput(resetSeconds),
          resultEvent({ isError: false, result: verdictCall }),
          resultEvent({ isError: false, result: final }),
        ], async () => {
          const store = new MemoryReviewJobStore();
          const enqueued = await store.enqueue(makeJob());
          expect(enqueued.queued).toBe(true);
          store.rows[0]!.attempt = 2;
          const statuses: Array<{ state?: string; description?: string }> = [];
          const api = makeReviewApi({
            getRepo: async () => ({
              name: "demo",
              full_name: "kirmanak/demo",
              html_url: "https://gitea.example/kirmanak/demo",
              clone_url: "https://gitea.example/kirmanak/demo.git",
              default_branch: "main",
              owner: { login: "kirmanak" },
              private: true,
            }),
            getPRFiles: async () => [makeFile()],
            listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
            createCommitStatus: async (_o, _r, _sha, payload) => {
              statuses.push({ state: payload.state, description: payload.description });
              return payload;
            },
          });
          const config = makeConfig({ workdir: root, home, harnessMode: "pi" });
          const tick = await processEngineTick(
            store,
            config,
            api as unknown as ReviewApi,
            "engine-1",
            {
              now: () => t0,
              piDeployment: claudeDeployment(),
              piSeams: { sandboxAvailable: true, workdirForReview: checkout, nowMs: () => t0 },
            },
            () => undefined
          );
          expect(tick).toBe("processed");
          const parked = (await store.get(1))!;
          expect(parked.state).toBe("queued");
          expect(parked.attempt).toBe(2);
          expect(parseLimitWaitMarker(parked.error)?.limitName).toBe(CLAUDE_SUBSCRIPTION_LIMIT_NAME);
          expect(parked.leasedUntil).toBe(resetSeconds * 1000);
          const predicate = statuses.find((entry) => entry.description?.includes("Claude subscription limit"));
          expect(predicate?.state).toBe("pending");
          expect(predicate?.description).toMatch(
            /Claude subscription limit\. Jumi checks again \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC or sooner/
          );
          expect(statuses.some((entry) => entry.state === "failure")).toBe(false);
          expect(await store.countModelRunsInWindow(new Date(t0))).toBe(1);
          // Before the due time the parked row is not dispatchable and no helper starts.
          const early = await processEngineTick(
            store,
            config,
            api as unknown as ReviewApi,
            "engine-2",
            {
              now: () => t0 + 60_000,
              piDeployment: claudeDeployment(),
              piSeams: { sandboxAvailable: true, workdirForReview: checkout, nowMs: () => t0 + 60_000 },
            },
            () => undefined
          );
          expect(early).toBe("idle");
          expect(await store.countModelRunsInWindow(new Date(t0 + 60_000))).toBe(1);
          const dueMs = resetSeconds * 1000;
          const resumed = await processEngineTick(
            store,
            config,
            api as unknown as ReviewApi,
            "engine-3",
            {
              now: () => dueMs,
              piDeployment: claudeDeployment(),
              piSeams: { sandboxAvailable: true, workdirForReview: checkout, nowMs: () => dueMs },
            },
            () => undefined
          );
          expect(resumed).toBe("processed");
          const finished = (await store.get(1))!;
          expect(finished.id).toBe(1);
          expect(finished.attempt).toBe(2);
          expect(finished.state).toBe("succeeded");
          expect(finished.piOutcome).toBe("ok");
          expect(await store.countModelRunsInWindow(new Date(dueMs))).toBe(2);
          expect(statuses.some((entry) => entry.state === "failure")).toBe(false);
        }, [1, 0, 0]);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function plain429Output(): string {
  return [
    rateLimitEvent({ status: "rejected" }),
    assistantErrorEvent({
      apiErrorType: "rate_limit_error",
      apiErrorStatus: 429,
      error: "rate_limit",
      text: "API Error: Server is temporarily limiting requests (not your usage limit) · limit",
      serverMessage: "limit",
    }),
    resultEvent({
      isError: true,
      apiErrorType: "rate_limit_error",
      apiErrorStatus: 429,
      terminalReason: "api_error",
      result: "API Error: Server is temporarily limiting requests (not your usage limit) · limit",
    }),
  ].join("\n");
}

async function runReviewTickWithOutput(opts: {
  output: string;
  exit?: number;
  resetSeconds?: number;
  deployment?: PiDeployment;
  outputs?: string[];
  exits?: number[];
  t0?: number;
  check?: (ctx: {
    store: MemoryReviewJobStore;
    statuses: Array<{ state?: string; description?: string }>;
    t0: number;
  }) => Promise<void>;
}): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "jumi-claude-limit-review-"));
  const checkout = join(root, "checkout");
  const home = join(root, "home");
  await mkdir(join(checkout, "src"), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(checkout, "src", "demo.ts"), "old\n");
  const t0 = opts.t0 ?? Date.now();
  try {
    await withEnv({ [PI_CLAUDE_TOKEN_ENV]: "dummy-token", JUMI_ALLOW_UNSANDBOXED_REVIEWS: undefined }, async () => {
      await withClaudeQueue(
        opts.outputs ?? [opts.output],
        async () => {
          const store = new MemoryReviewJobStore();
          await store.enqueue(makeJob());
          const statuses: Array<{ state?: string; description?: string }> = [];
          const api = makeReviewApi({
            getRepo: async () => ({
              name: "demo",
              full_name: "kirmanak/demo",
              html_url: "https://gitea.example/kirmanak/demo",
              clone_url: "https://gitea.example/kirmanak/demo.git",
              default_branch: "main",
              owner: { login: "kirmanak" },
              private: true,
            }),
            getPRFiles: async () => [makeFile()],
            listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
            createCommitStatus: async (_o, _r, _sha, payload) => {
              statuses.push({ state: payload.state, description: payload.description });
              return payload;
            },
          });
          const config = makeConfig({ workdir: root, home, harnessMode: "pi" });
          const tick = await processEngineTick(
            store,
            config,
            api as unknown as ReviewApi,
            "engine-1",
            {
              now: () => t0,
              piDeployment: opts.deployment ?? claudeDeployment(),
              piSeams: { sandboxAvailable: true, workdirForReview: checkout, nowMs: () => t0 },
            },
            () => undefined
          );
          expect(tick).toBe("processed");
          await opts.check?.({ store, statuses, t0 });
        },
        opts.exits
      );
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("Pi Claude subscription limit ordinary cases", () => {
  test("plain 429 keeps the ordinary path without a limit or quota wait", async () => {
    await runReviewTickWithOutput({
      output: plain429Output(),
      exit: 1,
      check: async ({ store }) => {
        const row = (await store.get(1))!;
        expect(row.state).toBe("queued");
        expect(row.error ?? "").not.toContain("limit-wait:");
        expect(row.error ?? "").not.toContain("quota-wait:");
        expect(row.error ?? "").toMatch(/^infra-retry:/);
        expect(row.piOutcome).toBe("provider-failure");
      },
    });
  });

  test("confirmed error on exit zero still waits for the reset", async () => {
    const t0 = Date.now();
    const resetSeconds = Math.floor(t0 / 1000) + 120;
    await runReviewTickWithOutput({
      output: claudeLimitOutput(resetSeconds),
      exit: 0,
      t0,
      check: async ({ store }) => {
        const row = (await store.get(1))!;
        expect(row.state).toBe("queued");
        expect(parseLimitWaitMarker(row.error)?.limitName).toBe("claude-subscription-limit");
        expect(row.leasedUntil).toBe(resetSeconds * 1000);
        expect(row.piOutcome).toBe("quota");
      },
    });
  });

  for (const toolName of ["quota exceeded", "another inactive tool"]) {
    test(`inactive tool ${JSON.stringify(toolName)} follows the ordinary invalid-tool path`, async () => {
      const output = resultEvent({
        isError: false,
        result: JSON.stringify({ calls: [{ id: "c1", name: toolName, arguments: {} }] }),
      });
      await runReviewTickWithOutput({
        output,
        exit: 0,
        check: async ({ store }) => {
          const row = (await store.get(1))!;
          expect(row.state).toBe("queued");
          expect(row.error ?? "").not.toContain("limit-wait:");
          expect(row.error ?? "").not.toContain("quota-wait:");
          expect(row.error ?? "").toMatch(/^infra-retry:/);
          expect(row.piOutcome).toBe("provider-failure");
        },
      });
    });
  }
});

describe("Pi Claude subscription limit handoff to an admitted second route", () => {
  test("same-pool alias is not tried and the row still waits for the reset", async () => {
    const t0 = Date.now();
    const resetSeconds = Math.floor(t0 / 1000) + 600;
    const deployment = {
      mode: "pi" as const,
      catalog: {
        "pi-claude-a": {
          provider: PI_CLAUDE_PROVIDER,
          model: PI_CLAUDE_MODEL,
          effort: "high",
          endpoint: PI_CLAUDE_ENDPOINT,
          fundingPool: PI_CLAUDE_POOL,
          payer: PI_CLAUDE_PAYER,
          credentialRef: `env:${PI_CLAUDE_TOKEN_ENV}`,
          scopes: ["public", "private"] as ("public" | "private")[],
        },
        "pi-claude-alias": {
          provider: PI_CLAUDE_PROVIDER,
          model: PI_CLAUDE_MODEL,
          effort: "high",
          endpoint: PI_CLAUDE_ENDPOINT,
          fundingPool: PI_CLAUDE_POOL,
          payer: PI_CLAUDE_PAYER,
          credentialRef: `env:${PI_CLAUDE_TOKEN_ENV}`,
          scopes: ["public", "private"] as ("public" | "private")[],
        },
      },
      allowlist: ["pi-claude-a", "pi-claude-alias"],
    };
    await runReviewTickWithOutput({
      output: claudeLimitOutput(resetSeconds),
      t0,
      deployment,
      check: async ({ store }) => {
        const row = (await store.get(1))!;
        expect(row.state).toBe("queued");
        expect(parseLimitWaitMarker(row.error)?.limitName).toBe(CLAUDE_SUBSCRIPTION_LIMIT_NAME);
        expect(row.leasedUntil).toBe(resetSeconds * 1000);
      },
    });
  });

  test("tries a different pool and attributes the finished review to it", async () => {
    const t0 = Date.now();
    const resetSeconds = Math.floor(t0 / 1000) + 600;
    const deployment = {
      mode: "pi" as const,
      catalog: {
        "pi-claude-a": {
          provider: PI_CLAUDE_PROVIDER,
          model: PI_CLAUDE_MODEL,
          effort: "high",
          endpoint: PI_CLAUDE_ENDPOINT,
          fundingPool: PI_CLAUDE_POOL,
          payer: PI_CLAUDE_PAYER,
          credentialRef: `env:${PI_CLAUDE_TOKEN_ENV}`,
          scopes: ["public", "private"] as ("public" | "private")[],
        },
        "pi-claude-b": {
          provider: PI_CLAUDE_PROVIDER,
          model: PI_CLAUDE_MODEL,
          effort: "high",
          endpoint: PI_CLAUDE_ENDPOINT,
          fundingPool: "second-pool",
          payer: "second-payer",
          credentialRef: `env:${PI_CLAUDE_TOKEN_ENV}`,
          scopes: ["public", "private"] as ("public" | "private")[],
        },
      },
      allowlist: ["pi-claude-a", "pi-claude-b"],
    };
    const verdictCall = JSON.stringify({
      calls: [{ id: "call-verdict", name: "jumi_set_verdict", arguments: { state: "success", reason: "handoff ok" } }],
    });
    const final = JSON.stringify({ final: "done" });
    await runReviewTickWithOutput({
      output: claudeLimitOutput(resetSeconds),
      outputs: [
        claudeLimitOutput(resetSeconds),
        resultEvent({ isError: false, result: verdictCall }),
        resultEvent({ isError: false, result: final }),
      ],
      exits: [1, 0, 0],
      t0,
      deployment,
      check: async ({ store }) => {
        const row = (await store.get(1))!;
        expect(row.state).toBe("succeeded");
        expect(row.piProfile).toBe("pi-claude-b");
        expect(row.piFundingPool).toBe("second-pool");
        expect(row.piPayer).toBe("second-payer");
        expect(row.piOutcome).toBe("ok");
        expect(isLimitWaitMarker(row.error)).toBe(false);
      },
    });
  });
});

function gitRun(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env as Record<string, string>,
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(proc.stderr)}`);
}

async function seedRepo(bare: string, seed: string): Promise<void> {
  gitRun(process.cwd(), ["init", "-q", seed]);
  gitRun(seed, ["config", "user.email", "test@example.com"]);
  gitRun(seed, ["config", "user.name", "test"]);
  await writeFile(join(seed, "app.txt"), "broken\n");
  gitRun(seed, ["add", "-A"]);
  gitRun(seed, ["commit", "-qm", "init"]);
  gitRun(seed, ["branch", "-M", "main"]);
  gitRun(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
}

describe("Pi Claude subscription limit before verify push", () => {
  test("a verify repair rejection parks the row without pushing or skipping", async () => {
    const root = await mkdtemp(join(tmpdir(), "jumi-claude-verify-limit-"));
    const home = join(root, "home");
    const work = join(root, "work");
    const bare = join(root, "bare.git");
    const seed = join(root, "seed");
    await mkdir(home, { recursive: true });
    await mkdir(work, { recursive: true });
    await mkdir(seed, { recursive: true });
    const t0 = Date.now();
    const resetSeconds = Math.floor(t0 / 1000) + 1800;
    const outputs = [
      resultEvent({
        isError: false,
        result: JSON.stringify({
          calls: [
            {
              id: "call-edit",
              name: "edit",
              arguments: { path: "app.txt", edits: [{ oldText: "broken", newText: "intermediate" }] },
            },
          ],
        }),
      }),
      resultEvent({ isError: false, result: JSON.stringify({ final: "first pass" }) }),
      claudeLimitOutput(resetSeconds),
    ];
    try {
      await seedRepo(bare, seed);
      await withEnv({ [PI_CLAUDE_TOKEN_ENV]: "dummy-token", JUMI_ALLOW_UNSANDBOXED_REVIEWS: undefined }, async () => {
        await withClaudeQueue(outputs, async () => {
          const store = new MemoryReviewJobStore();
          await store.enqueueIssue(makeIssueJob());
          const created: Array<{ body?: string }> = [];
          const api = makeIssueApi({
            getRepo: async () => ({
              name: "demo",
              full_name: "kirmanak/demo",
              html_url: "https://gitea.example/kirmanak/demo",
              clone_url: "https://gitea.example/kirmanak/demo.git",
              default_branch: "main",
              owner: { login: "kirmanak" },
              private: true,
            }),
            getRepoFile: async (_owner, repo, path) => {
              if (repo === ".jumi" || repo === "jumi-config") return { found: true as const, content: "{}\n" };
              if (path === ".jumi.yml") return { found: true as const, content: "verify:\n  run: sh check.sh\n" };
              return { found: false as const };
            },
            createIssueComment: async (_owner, _repo, _index, body) => {
              created.push({ body });
              return {
                id: created.length,
                body,
                user: { login: "jumi" },
                created_at: "2026-05-23T00:00:00Z",
                updated_at: "2026-05-23T00:00:00Z",
              };
            },
          });
          const config = makeWorkerConfig({ workdir: root, home, harnessMode: "pi" });
          const tick = await processWorkerTick(
            store,
            config,
            api as unknown as IssueApi,
            "worker-1",
            {
              now: () => t0,
              piDeployment: claudeDeployment(),
              piSeams: {
                sandboxAvailable: true,
                nowMs: () => t0,
                verifyRunScript: async () => ({
                  status: "failed" as const,
                  exitCode: 1,
                  output: "still broken",
                  durationMs: 1,
                }),
                prepareCheckout: async (workdir) => {
                  await rm(workdir, { recursive: true, force: true });
                  gitRun(process.cwd(), ["clone", "-q", bare, workdir]);
                  const branch = "jumi/issue-12-fix-the-thing";
                  gitRun(workdir, ["checkout", "-qb", branch, "origin/main"]);
                  return {
                    branch,
                    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
                    cleanup: async () => undefined,
                  };
                },
              },
            },
            () => undefined
          );
          expect(tick).toBe("processed");
          const parked = (await store.get(1))!;
          expect(parked.state).toBe("queued");
          expect(parseLimitWaitMarker(parked.error)?.limitName).toBe("claude-subscription-limit");
          expect(parked.leasedUntil).toBe(resetSeconds * 1000);
          expect(parked.piOutcome).toBe("quota");
          expect(api.callsTo("createPullRequest")).toHaveLength(0);
          const branches = Bun.spawnSync(["git", "-C", bare, "branch", "--list", "jumi/issue-12-fix-the-thing"], {
            stdout: "pipe",
            stderr: "pipe",
          });
          expect(String(branches.stdout).trim()).toBe("");
          expect(created.some((entry) => entry.body?.toLowerCase().includes("failed"))).toBe(false);
        }, [0, 0, 1]);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Pi Claude subscription limit wait through the worker tick", () => {
  test("private Gitea implement parks, posts the named wait comment, publishes nothing", async () => {
    const root = await mkdtemp(join(tmpdir(), "jumi-claude-limit-worker-"));
    const work = join(root, "work");
    const home = join(root, "home");
    await mkdir(work, { recursive: true });
    await mkdir(home, { recursive: true });
    const t0 = Date.now();
    const resetSeconds = Math.floor(t0 / 1000) + 2 * 24 * 60 * 60;
    try {
      await withEnv({ [PI_CLAUDE_TOKEN_ENV]: "dummy-token", JUMI_ALLOW_UNSANDBOXED_REVIEWS: undefined }, async () => {
        await withClaudeQueue([claudeLimitOutput(resetSeconds)], async () => {
          const store = new MemoryReviewJobStore();
          await store.enqueueIssue(makeIssueJob());
          store.rows[0]!.attempt = 1;
          const created: Array<{ body?: string }> = [];
          const api = makeIssueApi({
            getRepo: async () => ({
              name: "demo",
              full_name: "kirmanak/demo",
              html_url: "https://gitea.example/kirmanak/demo",
              clone_url: "https://gitea.example/kirmanak/demo.git",
              default_branch: "main",
              owner: { login: "kirmanak" },
              private: true,
            }),
            createIssueComment: async (_owner, _repo, _index, body) => {
              created.push({ body });
              return {
                id: created.length,
                body,
                user: { login: "jumi" },
                created_at: "2026-05-23T00:00:00Z",
                updated_at: "2026-05-23T00:00:00Z",
              };
            },
          });
          const config = makeWorkerConfig({ workdir: root, home, harnessMode: "pi" });
          const tick = await processWorkerTick(
            store,
            config,
            api as unknown as IssueApi,
            "worker-1",
            {
              now: () => t0,
              piDeployment: claudeDeployment(),
              piSeams: { sandboxAvailable: true, workdirForWorker: work, nowMs: () => t0 },
            },
            () => undefined
          );
          expect(tick).toBe("processed");
          const parked = (await store.get(1))!;
          expect(parked.state).toBe("queued");
          expect(parked.attempt).toBe(1);
          expect(parseLimitWaitMarker(parked.error)?.limitName).toBe("claude-subscription-limit");
          expect(parked.leasedUntil).toBe(resetSeconds * 1000);
          expect(parked.piOutcome).toBe("quota");
          expect(parked.harnessMode).toBe("pi");
          expect(api.callsTo("createPullRequest")).toHaveLength(0);
          expect(await store.countModelRunsInWindow(new Date(t0))).toBe(1);
          const waitComment = created.find((entry) => entry.body?.includes("jumi-limit-wait:"));
          expect(waitComment?.body).toContain("Claude subscription limit");
          expect(waitComment?.body).not.toContain("a limit.");
          expect(waitComment?.body).toMatch(/Next check: \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
          expect(created.some((entry) => entry.body?.toLowerCase().includes("failed"))).toBe(false);
        });
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
