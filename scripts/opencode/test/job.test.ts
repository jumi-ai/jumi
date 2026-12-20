import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECRETS_FILE_ENV } from "../src/config.ts";
import {
  JOB_LEDGER_OPEN_INITIAL_DELAY_MS,
  JOB_LEDGER_OPEN_MAX_DELAY_MS,
  JOB_LEDGER_OPEN_TIMEOUT_MS,
  loadJobConfigs,
  openJobLedgerOrExit,
  openJobLedgerWithRetry,
  parseJobId,
  runOneShotJob,
} from "../src/job.ts";
import {
  ANTIGRAVITY_JOB_CONSTRAINT,
  openCodeConfigUsesXai,
  refuseAgyJobMode,
  refuseXaiOAuth,
} from "../src/job_requirements.ts";
import { QUOTA_MESSAGE } from "../src/quota.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { makeReviewApi as makeSharedReviewApi } from "./fakes/forge.ts";
import { makeConfig, makeFile, makeIssue, makeIssueJob, makeJob, makeRepo, makeWorkerConfig } from "./fixtures.ts";
import { frozenGitRunner } from "./harness/git.ts";
import { withWorkspace } from "./harness/temp.ts";

function jobReviewApi() {
  return makeSharedReviewApi({
    getPRFiles: async () => [makeFile()],
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
  });
}

describe("parseJobId", () => {
  test("requires JUMI_JOB_ID", () => {
    expect(() => parseJobId(undefined)).toThrow("JUMI_JOB_ID");
    expect(() => parseJobId("")).toThrow("JUMI_JOB_ID");
    expect(() => parseJobId("abc")).toThrow("Invalid JUMI_JOB_ID");
    expect(parseJobId("42")).toBe(42);
  });
});

describe("ledger startup retry", () => {
  test("defaults are 2 s doubling to 30 s within a 10 minute window", () => {
    expect(JOB_LEDGER_OPEN_INITIAL_DELAY_MS).toBe(2_000);
    expect(JOB_LEDGER_OPEN_MAX_DELAY_MS).toBe(30_000);
    expect(JOB_LEDGER_OPEN_TIMEOUT_MS).toBe(10 * 60 * 1000);
  });

  test("opener that fails N times then succeeds leases and runs the row with no attempt used", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const queued = (await store.listInflight()).find((row) => row.kind === "review");
    expect(queued).toBeDefined();
    let opens = 0;
    const delays: number[] = [];
    const logs: string[] = [];
    const opened = await openJobLedgerWithRetry(
      async () => {
        opens += 1;
        if (opens <= 3) throw new Error("Failed to connect");
        return store;
      },
      {
        logger: (message) => logs.push(message),
        sleep: async (ms) => {
          delays.push(ms);
        },
      }
    );
    expect(opens).toBe(4);
    expect(delays).toEqual([2_000, 4_000, 8_000]);
    expect(logs).toHaveLength(3);
    expect(logs[0]).toContain("attempt 1");
    expect(logs[0]).toContain("Failed to connect");
    expect(logs[2]).toContain("attempt 3");
    // Nothing was leased while the ledger was down, so no attempt is spent.
    expect((await opened.get(queued!.id))?.state).toBe("queued");
    expect((await opened.get(queued!.id))?.attempt).toBe(0);
    let ran = false;
    await withWorkspace(async (workspace) => {
      const result = await runOneShotJob({
        store: opened,
        jobId: queued!.id,
        engineConfig: makeConfig({ workdir: workspace, home: workspace, opencodeWellKnownUrl: "disabled" }),
        workerConfig: makeWorkerConfig({ opencodeWellKnownUrl: "disabled" }),
        // biome-ignore lint/suspicious/noExplicitAny: fake forge for the retry-then-run path.
        api: jobReviewApi() as any,
        engineExtras: {
          gitRunner: frozenGitRunner() as never,
          workspacePreparer: async () => undefined,
          openCodeRunner: async () => {
            ran = true;
            return { status: "ok" as const, exitCode: 0, stdout: "" };
          },
        },
      });
      expect(result.exitCode).toBe(0);
    });
    expect(ran).toBe(true);
    const settled = await store.get(queued!.id);
    // The empty fake verdict settles the row skipped; either way the row
    // ran to a ledger-understood terminal state on its first attempt.
    expect(settled?.state).toBe("skipped");
    expect(settled?.attempt).toBe(0);
  });

  test("opener that keeps failing past the window throws (job mode exits 1)", async () => {
    let clock = 0;
    const delays: number[] = [];
    const logs: string[] = [];
    let opens = 0;
    await expect(
      openJobLedgerWithRetry(
        async () => {
          opens += 1;
          throw new Error("Failed to connect");
        },
        {
          initialDelayMs: 2,
          maxDelayMs: 8,
          timeoutMs: 10,
          now: () => clock,
          logger: (message) => logs.push(message),
          sleep: async (ms) => {
            delays.push(ms);
            clock += ms;
          },
        }
      )
    ).rejects.toThrow("Failed to connect");
    expect(clock).toBe(10);
    expect(delays).toEqual([2, 4, 4]);
    expect(logs).toHaveLength(3);
    expect(opens).toBe(4);
  });

  test("opener keeps failing past the window without an abort exits 1 (ledger unreachable)", async () => {
    // The job-mode branch in `openJobLedgerOrExit` main calls: inject a
    // short window and a capturing exit (production default is
    // `process.exit`), with no abort signal, so a regression that exits 0
    // on a real outage fails here.
    let clock = 0;
    const exits: number[] = [];
    const logs: string[] = [];
    const errors: string[] = [];
    const store = await openJobLedgerOrExit({
      open: async () => {
        throw new Error("Failed to connect");
      },
      signal: new AbortController().signal,
      retryOptions: {
        initialDelayMs: 2,
        maxDelayMs: 8,
        timeoutMs: 10,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
      exit: (code) => {
        exits.push(code);
      },
      log: (message) => logs.push(message),
      logError: (message) => errors.push(message),
    });
    expect(store).toBeUndefined();
    expect(exits).toEqual([1]);
    expect(errors).toContain("[job] ledger unreachable: Failed to connect");
    expect(logs).toHaveLength(0);
  });

  test("shutdown abort during the startup wait exits 0, not 1", async () => {
    const controller = new AbortController();
    const exits: number[] = [];
    const logs: string[] = [];
    const errors: string[] = [];
    const store = await openJobLedgerOrExit({
      open: async () => {
        controller.abort();
        throw new Error("Failed to connect");
      },
      signal: controller.signal,
      retryOptions: { initialDelayMs: 2, maxDelayMs: 8, timeoutMs: 10_000 },
      exit: (code) => {
        exits.push(code);
      },
      log: (message) => logs.push(message),
      logError: (message) => errors.push(message),
    });
    expect(store).toBeUndefined();
    expect(exits).toEqual([0]);
    expect(logs.join("\n")).toContain("shutdown during ledger startup");
    expect(errors).toHaveLength(0);
  });
});

describe("one-shot lease conditions", () => {
  test("row already taken exits 0 without running", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const taken = await store.lease("other-holder", 60_000);
    expect(taken).toBeDefined();
    const logs: string[] = [];
    await withWorkspace(async (workspace) => {
      let ran = false;
      const result = await runOneShotJob({
        store,
        jobId: taken!.id,
        engineConfig: makeConfig({ workdir: workspace, home: workspace, opencodeWellKnownUrl: "disabled" }),
        workerConfig: makeWorkerConfig({ opencodeWellKnownUrl: "disabled" }),
        // biome-ignore lint/suspicious/noExplicitAny: fake forge for the lease-taken path.
        api: jobReviewApi() as any,
        logger: (m) => logs.push(m),
        engineExtras: {
          gitRunner: frozenGitRunner() as never,
          workspacePreparer: async () => undefined,
          openCodeRunner: async () => {
            ran = true;
            return { status: "ok" as const, exitCode: 0, stdout: "" };
          },
        },
      });
      expect(result.exitCode).toBe(0);
      expect(ran).toBe(false);
      expect(logs.join("\n")).toMatch(/already leased|not queued|is leased/i);
    });
  });

  test("failed job still exits 0", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const leased = await store.lease("probe", 60_000);
    expect(leased).toBeDefined();
    await store.releaseLease(leased!.id, "probe");
    await withWorkspace(async (workspace) => {
      const result = await runOneShotJob({
        store,
        jobId: leased!.id,
        engineConfig: makeConfig({ workdir: workspace, home: workspace, opencodeWellKnownUrl: "disabled" }),
        workerConfig: makeWorkerConfig({ opencodeWellKnownUrl: "disabled" }),
        // biome-ignore lint/suspicious/noExplicitAny: fake forge for the failure path.
        api: jobReviewApi() as any,
        engineExtras: {
          gitRunner: frozenGitRunner() as never,
          workspacePreparer: async () => undefined,
          openCodeRunner: async () => ({
            status: "exit" as const,
            exitCode: 1,
            auth: true,
            message: "engine opencode/test: provider auth death",
          }),
        },
      });
      expect(result.exitCode).toBe(0);
      const row = await store.get(leased!.id);
      expect(row?.state).toBe("failed");
    });
  });

  test("unreachable ledger exits non-zero", async () => {
    const store = new MemoryReviewJobStore();
    const broken = {
      ...store,
      get: async () => {
        throw new Error("connection refused");
      },
    } as unknown as MemoryReviewJobStore;
    const result = await runOneShotJob({
      store: broken,
      jobId: 1,
      engineConfig: makeConfig({ opencodeWellKnownUrl: "disabled" }),
      workerConfig: makeWorkerConfig({ opencodeWellKnownUrl: "disabled" }),
      // biome-ignore lint/suspicious/noExplicitAny: unreachable ledger never touches the forge.
      api: jobReviewApi() as any,
    });
    expect(result.exitCode).toBe(1);
  });

  test("ledger failure mid-run exits non-zero", async () => {
    const base = new MemoryReviewJobStore();
    await base.enqueue(makeJob());
    const probe = await base.lease("probe", 60_000);
    expect(probe).toBeDefined();
    await base.releaseLease(probe!.id, "probe");
    const down = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "markPublished" || prop === "expireLease" || prop === "requeueInfra" || prop === "saveResult") {
          return async () => {
            throw new Error("ledger down");
          };
        }
        if (prop === "recordRoleSuccess" || prop === "recordRoleInfra" || prop === "recordRoleQuotaWait") {
          return async () => undefined;
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as unknown as MemoryReviewJobStore;
    await withWorkspace(async (workspace) => {
      const result = await runOneShotJob({
        store: down,
        jobId: probe!.id,
        engineConfig: makeConfig({ workdir: workspace, home: workspace, opencodeWellKnownUrl: "disabled" }),
        workerConfig: makeWorkerConfig({ opencodeWellKnownUrl: "disabled" }),
        // biome-ignore lint/suspicious/noExplicitAny: ledger-down path uses the fake forge.
        api: jobReviewApi() as any,
        engineExtras: {
          gitRunner: frozenGitRunner() as never,
          workspacePreparer: async () => undefined,
          openCodeRunner: async () => ({ status: "ok" as const, exitCode: 0, stdout: "" }),
        },
      });
      expect(result.exitCode).toBe(1);
      const row = await base.get(probe!.id);
      expect(row?.state).toBe("leased");
    });
  });
});

describe("one-shot xAI OAuth refusal", () => {
  let savedKeys: Record<string, string | undefined> = {};
  const clearStaticKeys = () => {
    savedKeys = {
      OPENCODE_API_KEY_FILE: process.env.OPENCODE_API_KEY_FILE,
      OPENCODE_API_KEY: process.env.OPENCODE_API_KEY,
      XAI_API_KEY: process.env.XAI_API_KEY,
    };
    delete process.env.OPENCODE_API_KEY_FILE;
    delete process.env.OPENCODE_API_KEY;
    delete process.env.XAI_API_KEY;
  };
  const restoreStaticKeys = () => {
    for (const [k, v] of Object.entries(savedKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  beforeEach(clearStaticKeys);
  afterEach(restoreStaticKeys);
  test("refuses a runner in the chain", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const row = (await store.lease("probe", 60_000))!;
    await store.releaseLease(row.id, "probe");
    const result = await runOneShotJob({
      store,
      jobId: row.id,
      engineConfig: makeConfig({
        runners: { grok: { type: "opencode", model: "xai/grok-4.6" } },
        chain: ["grok"],
      }),
      workerConfig: makeWorkerConfig(),
      // biome-ignore lint/suspicious/noExplicitAny: refusal happens before the forge is touched.
      api: jobReviewApi() as any,
    });
    expect(result.exitCode).toBe(2);
    expect(result.reason).toMatch(/runner/i);
    const current = await store.get(row.id);
    expect(current?.state).toBe("queued");
  });

  test("refuses a runner in independentReview groups", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const row = (await store.lease("probe", 60_000))!;
    await store.releaseLease(row.id, "probe");
    const result = await runOneShotJob({
      store,
      jobId: row.id,
      engineConfig: makeConfig({
        independentReview: {
          enabled: true,
          groups: { grok: [{ type: "opencode", model: "xai/grok-4.6" }] },
        },
      }),
      workerConfig: makeWorkerConfig(),
      // biome-ignore lint/suspicious/noExplicitAny: refusal happens before the forge is touched.
      api: jobReviewApi() as any,
    });
    expect(result.exitCode).toBe(2);
    expect(result.reason).toMatch(/independentReview/i);
  });

  test("refuses an OpenCode small_model pinning Grok, static keys keep working", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-job-xai-"));
    const configPath = join(dir, "opencode.json");
    await writeFile(configPath, JSON.stringify({ small_model: "xai/grok-4.6" }));
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const row = (await store.lease("probe", 60_000))!;
    await store.releaseLease(row.id, "probe");
    try {
      const refused = await runOneShotJob({
        store,
        jobId: row.id,
        engineConfig: makeConfig({ opencodeConfig: configPath, opencodeWellKnownUrl: "disabled" }),
        workerConfig: makeWorkerConfig(),
        // biome-ignore lint/suspicious/noExplicitAny: refusal happens before the forge is touched.
        api: jobReviewApi() as any,
      });
      expect(refused.exitCode).toBe(2);
      const allowed = await runOneShotJob({
        store,
        jobId: row.id,
        engineConfig: makeConfig({ opencodeConfig: configPath, opencodeWellKnownUrl: "disabled" }),
        workerConfig: makeWorkerConfig(),
        // biome-ignore lint/suspicious/noExplicitAny: static-key path still leases.
        api: jobReviewApi() as any,
        fetchImpl: (async () => {
          throw new Error("unused");
        }) as unknown as typeof fetch,
        engineExtras: {
          gitRunner: frozenGitRunner() as never,
          workspacePreparer: async () => undefined,
          openCodeRunner: async () => ({ status: "ok" as const, exitCode: 0, stdout: "" }),
        },
      });
      void allowed;
      // Static keys bypass the refusal: same config with a key file proceeds
      // past the gate (here to a skip, exit 0).
      process.env.OPENCODE_API_KEY_FILE = configPath;
      try {
        await withWorkspace(async (_workspace) => {
          const withKey = await runOneShotJob({
            store,
            jobId: row.id,
            engineConfig: makeConfig({ opencodeConfig: configPath, opencodeWellKnownUrl: "disabled" }),
            workerConfig: makeWorkerConfig(),
            // biome-ignore lint/suspicious/noExplicitAny: static key path uses the fake forge.
            api: jobReviewApi() as any,
            engineExtras: {
              gitRunner: frozenGitRunner() as never,
              workspacePreparer: async () => undefined,
              openCodeRunner: async () => ({ status: "ok" as const, exitCode: 0, stdout: "" }),
            },
          });
          expect(withKey.exitCode).toBe(0);
        });
      } finally {
        delete process.env.OPENCODE_API_KEY_FILE;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("openCodeConfigUsesXai matches small_model and compaction", () => {
    expect(openCodeConfigUsesXai({ small_model: "xai/grok-4.6" })).toBe(true);
    expect(openCodeConfigUsesXai({ smallModel: "xai/grok-4.6" })).toBe(true);
    expect(openCodeConfigUsesXai({ agents: { compaction: { model: "xai/grok-4.6" } } })).toBe(true);
    expect(openCodeConfigUsesXai({ compaction: { model: "xai/grok-4.6" } })).toBe(true);
    expect(openCodeConfigUsesXai({ small_model: "openai/gpt-5.5" })).toBe(false);
    expect(openCodeConfigUsesXai({ model: "xai/grok-4.6" })).toBe(false);
  });

  test("refuseXaiOAuth checks the remote well-known config", async () => {
    const refusal = await refuseXaiOAuth({
      chain: [{ name: "primary", type: "opencode", model: "openai/gpt-5.5" }],
      opencodeConfigPath: undefined,
      wellKnownUrl: "https://example.test",
      fetchRemoteImpl: async () => ({ small_model: "xai/grok-4.6" }),
    });
    expect(refusal.refused).toBe(true);
    expect(refusal.reason).toMatch(/well-known/i);
  });

  test("refuseXaiOAuth fails closed when the remote well-known fetch errors", async () => {
    const refused = await refuseXaiOAuth({
      chain: [{ name: "primary", type: "opencode", model: "openai/gpt-5.5" }],
      opencodeConfigPath: undefined,
      wellKnownUrl: "https://example.test",
      fetchRemoteImpl: async () => {
        throw new Error("connection reset");
      },
    });
    expect(refused.refused).toBe(true);
    expect(refused.reason).toMatch(/well-known/i);
  });

  test("refuseXaiOAuth fails closed on a well-known HTTP error", async () => {
    const refusal = await refuseXaiOAuth({
      chain: [{ name: "primary", type: "opencode", model: "openai/gpt-5.5" }],
      opencodeConfigPath: undefined,
      wellKnownUrl: "https://example.test",
      fetchImpl: (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch,
    });
    expect(refusal.refused).toBe(true);
    expect(refusal.reason).toMatch(/well-known/i);
  });
});

describe("one-shot Antigravity refusal", () => {
  test("refuseAgyJobMode names the chain runner", () => {
    expect(refuseAgyJobMode({ chain: [{ name: "agy", type: "agy", model: "gemini-3-pro" }] }).refused).toBe(true);
    expect(refuseAgyJobMode({ chain: [{ name: "agy", type: "agy", model: "gemini-3-pro" }] }).reason).toMatch(
      /one-shot jobs.*runner agy/i
    );
    expect(refuseAgyJobMode({ chain: [{ name: "primary", type: "opencode", model: "openai/gpt-5.5" }] }).refused).toBe(
      false
    );
  });

  test("refuses a runner in the chain", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const row = (await store.lease("probe", 60_000))!;
    await store.releaseLease(row.id, "probe");
    const result = await runOneShotJob({
      store,
      jobId: row.id,
      engineConfig: makeConfig({
        opencodeWellKnownUrl: "disabled",
        runners: { agy: { type: "agy", model: "gemini-3-pro", effort: "high" } },
        chain: ["agy"],
      }),
      workerConfig: makeWorkerConfig(),
      // biome-ignore lint/suspicious/noExplicitAny: refusal happens before the forge is touched.
      api: jobReviewApi() as any,
    });
    expect(result.exitCode).toBe(2);
    expect(result.reason).toContain(ANTIGRAVITY_JOB_CONSTRAINT);
    const current = await store.get(row.id);
    expect(current?.state).toBe("queued");
  });

  test("refuses a runner in independentReview groups", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const row = (await store.lease("probe", 60_000))!;
    await store.releaseLease(row.id, "probe");
    const result = await runOneShotJob({
      store,
      jobId: row.id,
      engineConfig: makeConfig({
        opencodeWellKnownUrl: "disabled",
        independentReview: {
          enabled: true,
          groups: { gemini: [{ type: "agy", model: "gemini-3-pro" }] },
        },
      }),
      workerConfig: makeWorkerConfig(),
      // biome-ignore lint/suspicious/noExplicitAny: refusal happens before the forge is touched.
      api: jobReviewApi() as any,
    });
    expect(result.exitCode).toBe(2);
    expect(result.reason).toMatch(/independentReview/i);
  });

  test("a chain without agy proceeds past the gate", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob());
    const row = (await store.lease("probe", 60_000))!;
    await store.releaseLease(row.id, "probe");
    await withWorkspace(async (_workspace) => {
      const result = await runOneShotJob({
        store,
        jobId: row.id,
        engineConfig: makeConfig({ opencodeWellKnownUrl: "disabled" }),
        workerConfig: makeWorkerConfig(),
        // biome-ignore lint/suspicious/noExplicitAny: agy-free chain uses the fake forge.
        api: jobReviewApi() as any,
        engineExtras: {
          gitRunner: frozenGitRunner() as never,
          workspacePreparer: async () => undefined,
          openCodeRunner: async () => ({ status: "ok" as const, exitCode: 0, stdout: "" }),
        },
      });
      expect(result.exitCode).toBe(0);
    });
  });
});

describe("one-shot SIGTERM holds the lease until the child stops", () => {
  test("abort waits for the child, then releases", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(makeIssueJob());
    const probe = await store.lease("probe", 60_000, new Date(), ["implement", "follow-up", "conflict"]);
    expect(probe).toBeDefined();
    await store.releaseLease(probe!.id, "probe");
    const row = await store.get(probe!.id);
    expect(row?.state).toBe("queued");

    let childResolve!: () => void;
    const childDone = new Promise<void>((resolve) => {
      childResolve = resolve;
    });
    const abort = new AbortController();
    const logs: string[] = [];
    const runPromise = runOneShotJob({
      store,
      jobId: probe!.id,
      engineConfig: makeConfig({ opencodeWellKnownUrl: "disabled" }),
      workerConfig: makeWorkerConfig({ opencodeWellKnownUrl: "disabled" }),
      api: {
        getRepo: async () => makeRepo(),
        getCollaboratorPermission: async () => ({ permission: "write" }),
        getIssue: async () => makeIssue(),
      } as never,
      logger: (m) => logs.push(m),
      abortSignal: abort.signal,
      leasedBy: "one-shot-test",
      workerExtras: {
        implement: async () => {
          await childDone;
          const err = new Error("cancelled");
          err.name = "AbortError";
          throw err;
        },
      },
    });
    // Give the tick a beat to lease.
    await Bun.sleep(100);
    const leased = await store.get(probe!.id);
    expect(leased?.state).toBe("leased");
    abort.abort();
    await Bun.sleep(200);
    // Still leased while the child is running.
    const mid = await store.get(probe!.id);
    expect(mid?.state).toBe("leased");
    childResolve();
    const result = await runPromise;
    expect(result.exitCode).toBe(0);
    const done = await store.get(probe!.id);
    expect(done?.state).not.toBe("leased");
  });
});

describe("one-shot job secrets file", () => {
  test("loadJobConfigs reads the secrets file once for both configs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-job-secrets-"));
    const file = join(dir, "secrets.json");
    await writeFile(
      file,
      JSON.stringify({
        GITEA_BOT_TOKEN: "file-bot-token",
        GITEA_WEBHOOK_SECRET: "file-webhook-secret",
        GITEA_WEBHOOK_AUTH_TOKEN: "file-auth-token",
      }),
      { mode: 0o600 }
    );
    const prevFile = process.env[SECRETS_FILE_ENV];
    const prevBot = process.env.GITEA_BOT_TOKEN;
    const prevSecret = process.env.GITEA_WEBHOOK_SECRET;
    const prevAuth = process.env.GITEA_WEBHOOK_AUTH_TOKEN;
    delete process.env.GITEA_BOT_TOKEN;
    delete process.env.GITEA_WEBHOOK_SECRET;
    delete process.env.GITEA_WEBHOOK_AUTH_TOKEN;
    process.env[SECRETS_FILE_ENV] = file;
    try {
      const { engineConfig, workerConfig } = loadJobConfigs({
        GITEA_URL: "https://gitea.kirmanak.stream",
        DATABASE_URL: "postgres://jumi",
        [SECRETS_FILE_ENV]: file,
      });
      expect(engineConfig.giteaToken).toBe("file-bot-token");
      expect(engineConfig.webhookAuthToken).toBe("file-auth-token");
      expect(workerConfig.giteaToken).toBe("file-bot-token");
      expect(workerConfig.webhookSecret).toBe("file-webhook-secret");
      expect(workerConfig.webhookAuthToken).toBe("file-auth-token");
      expect(existsSync(file)).toBe(false);
      expect(process.env[SECRETS_FILE_ENV]).toBeUndefined();
    } finally {
      if (prevFile === undefined) delete process.env[SECRETS_FILE_ENV];
      else process.env[SECRETS_FILE_ENV] = prevFile;
      if (prevBot === undefined) delete process.env.GITEA_BOT_TOKEN;
      else process.env.GITEA_BOT_TOKEN = prevBot;
      if (prevSecret === undefined) delete process.env.GITEA_WEBHOOK_SECRET;
      else process.env.GITEA_WEBHOOK_SECRET = prevSecret;
      if (prevAuth === undefined) delete process.env.GITEA_WEBHOOK_AUTH_TOKEN;
      else process.env.GITEA_WEBHOOK_AUTH_TOKEN = prevAuth;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("entrypoint delivers secrets to job mode past config loading; ledger outage retries", async () => {
    const entrypoint = join(import.meta.dir, "../entrypoint.sh");
    chmodSync(entrypoint, 0o755);
    const child = spawn(process.execPath, ["run", "src/job.ts"], {
      cwd: join(import.meta.dir, ".."),
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? tmpdir(),
        TMPDIR: process.env.TMPDIR ?? "/tmp",
        GITEA_URL: "https://gitea.kirmanak.stream",
        GITEA_BOT_TOKEN: "entry-bot-token",
        GITEA_WEBHOOK_SECRET: "entry-webhook-secret",
        DATABASE_URL: "postgres://127.0.0.1:1/jumi",
        JUMI_JOB_ID: "1",
        OPENCODE_WELLKNOWN_URL: "disabled",
      },
    });
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      output += String(chunk);
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
    });
    // Config loading passed (no ENOENT from a second secrets-file read), so
    // the stubbed ledger is what fails: job mode now waits it out with a
    // logged retry instead of exiting on the first refused connection.
    const deadline = Date.now() + 30_000;
    while (!output.includes("ledger unreachable attempt 1") && Date.now() < deadline) {
      await Bun.sleep(50);
    }
    expect(output).toContain("ledger unreachable attempt 1");
    expect(output).not.toContain("bad config");
    expect(output).not.toContain("ENOENT");
    // Shutdown aborts the startup wait before any row is leased: job mode
    // exits 0 (the pre-lease idle case), so dispatch deletes a succeeded
    // Job and spends no attempt on the still-queued row.
    child.kill("SIGTERM");
    const code = await Promise.race([
      exited,
      Bun.sleep(15_000).then(() => {
        child.kill("SIGKILL");
        return exited;
      }),
    ]);
    expect(code).toBe(0);
    // The final stdout/stderr chunk can land just after the exit event.
    const shutdownDeadline = Date.now() + 5_000;
    while (!output.includes("shutdown during ledger startup") && Date.now() < shutdownDeadline) {
      await Bun.sleep(50);
    }
    expect(output).toContain("shutdown during ledger startup");
  });

  test("ledger opener keeps failing past a short window: process exits 1", async () => {
    // Real-process counterpart of the seam test above: drive
    // `openJobLedgerOrExit` with its default `process.exit` and a short
    // injected window, so a window expiry that exits 0 (or returns without
    // exiting) fails on the child status, not just a captured callback.
    const dir = await mkdtemp(join(tmpdir(), "jumi-job-ledger-exit-"));
    try {
      const driver = join(dir, "driver.ts");
      const jobTs = join(import.meta.dir, "../src/job.ts");
      await writeFile(
        driver,
        [
          `import { openJobLedgerOrExit } from ${JSON.stringify(jobTs)};`,
          `const store = await openJobLedgerOrExit({`,
          `  open: async () => { throw new Error("Failed to connect"); },`,
          `  retryOptions: { initialDelayMs: 5, maxDelayMs: 10, timeoutMs: 30 },`,
          `});`,
          `if (store) process.exit(42);`,
          ``,
        ].join("\n")
      );
      const child = spawn(process.execPath, ["run", driver], {
        cwd: join(import.meta.dir, ".."),
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: process.env.HOME ?? tmpdir(),
          TMPDIR: process.env.TMPDIR ?? "/tmp",
        },
      });
      let output = "";
      child.stdout?.on("data", (chunk) => {
        output += String(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        output += String(chunk);
      });
      const exited = new Promise<number | null>((resolve) => {
        child.once("exit", (code) => resolve(code));
      });
      const code = await Promise.race([
        exited,
        Bun.sleep(30_000).then(() => {
          child.kill("SIGKILL");
          return exited;
        }),
      ]);
      expect(code).toBe(1);
      // The final stderr chunk can land just after the exit event.
      const deadline = Date.now() + 5_000;
      while (!output.includes("[job] ledger unreachable: Failed to connect") && Date.now() < deadline) {
        await Bun.sleep(50);
      }
      expect(output).toContain("[job] ledger unreachable: Failed to connect");
      expect(output).not.toContain("shutdown during ledger startup");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("one-shot runner cooldown persistence", () => {
  test("quota on A persists after fallback success; next job skips A, expiry restores A, other runner/role isolated", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueue(makeJob({ prNumber: 201, delivery: "cool-1", headSha: "headsha" }));
    await store.enqueue(makeJob({ prNumber: 202, delivery: "cool-2", headSha: "headsha" }));
    await store.enqueue(makeJob({ prNumber: 203, delivery: "cool-3", headSha: "headsha" }));
    const rows = await store.listInflight();
    const idFor = (pr: number) => rows.find((r) => r.prNumber === pr)!.id;
    await withWorkspace(async (workspace) => {
      const engineConfig = makeConfig({
        workdir: workspace,
        home: workspace,
        opencodeWellKnownUrl: "disabled",
        runners: {
          a: { type: "opencode", model: "openai/model-a" },
          b: { type: "opencode", model: "anthropic/model-b" },
        },
        chain: ["a", "b"],
        runnerSelection: "ordered",
        runnerCooldown: { quotaMs: 60_000, quotaMaxMs: 60_000, creditMs: 60_000, authMs: 60_000 },
      });
      const workerConfig = makeWorkerConfig({ opencodeWellKnownUrl: "disabled" });
      let failA = true;
      let calls: string[] = [];
      const openCodeRunner = async (opts: { model?: string }) => {
        calls.push(opts.model ?? "");
        if (failA && opts.model === "openai/model-a") {
          return { status: "stuck" as const, message: QUOTA_MESSAGE, quota: "resetting" as const };
        }
        return { status: "ok" as const, exitCode: 0, stdout: "done" };
      };
      const extrasFor = () => ({
        gitRunner: frozenGitRunner() as never,
        workspacePreparer: async () => undefined,
        openCodeRunner: openCodeRunner as never,
      });
      // Job 1 records a quota cooldown for A and succeeds via B.
      calls = [];
      const first = await runOneShotJob({
        store,
        jobId: idFor(201),
        engineConfig,
        workerConfig,
        api: jobReviewApi() as never,
        engineExtras: extrasFor(),
      });
      expect(first.exitCode).toBe(0);
      expect(calls[0]).toBe("openai/model-a");
      expect(calls).toContain("anthropic/model-b");
      const persisted = await store.listRunnerCooldowns("engine");
      expect(persisted.some((r) => r.runner === "a" && r.untilMs > Date.now())).toBe(true);
      expect(persisted.some((r) => r.runner === "b")).toBe(false);
      expect(await store.listRunnerCooldowns("worker")).toEqual([]);
      // Job 2 skips cooled A and uses B only.
      calls = [];
      const second = await runOneShotJob({
        store,
        jobId: idFor(202),
        engineConfig,
        workerConfig,
        api: jobReviewApi() as never,
        engineExtras: extrasFor(),
      });
      expect(second.exitCode).toBe(0);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((m) => m === "anthropic/model-b")).toBe(true);
      // Expire A's entry (ledger prune on next hydrate clears it).
      await store.clearRunnerCooldown("engine", "a");
      await store.recordRunnerCooldown("engine", "a", Date.now() - 1_000, "quota", "default", null);
      // Job 3 uses A again after expiry.
      failA = false;
      calls = [];
      const third = await runOneShotJob({
        store,
        jobId: idFor(203),
        engineConfig,
        workerConfig,
        api: jobReviewApi() as never,
        engineExtras: extrasFor(),
      });
      expect(third.exitCode).toBe(0);
      expect(calls).toContain("openai/model-a");
    });
  });

  test("a persistence error does not fail the Job", async () => {
    const base = new MemoryReviewJobStore();
    await base.enqueue(makeJob({ prNumber: 204, delivery: "cool-err", headSha: "headsha" }));
    const rows = await base.listInflight();
    const jobId = rows.find((r) => r.prNumber === 204)!.id;
    const failing = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "recordRunnerCooldown" || prop === "clearRunnerCooldown") {
          return async () => {
            throw new Error("ledger write down");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as unknown as MemoryReviewJobStore;
    await withWorkspace(async (workspace) => {
      const result = await runOneShotJob({
        store: failing,
        jobId,
        engineConfig: makeConfig({ workdir: workspace, home: workspace, opencodeWellKnownUrl: "disabled" }),
        workerConfig: makeWorkerConfig({ opencodeWellKnownUrl: "disabled" }),
        api: jobReviewApi() as never,
        engineExtras: {
          gitRunner: frozenGitRunner() as never,
          workspacePreparer: async () => undefined,
          openCodeRunner: (async () => ({ status: "ok" as const, exitCode: 0, stdout: "done" })) as never,
        },
      });
      expect(result.exitCode).toBe(0);
    });
  });
});
