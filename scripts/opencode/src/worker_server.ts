import { hostname } from "node:os";
import { scrubSecretEnv } from "./config.ts";
import { meterWebhook, renderEphemeralMetrics } from "./control_metrics.ts";
import {
  chainHasCodex,
  chainHasOpenCodeXai,
  createOrdinalDeviceLoginServer,
  deviceLoginResultLogger,
  ORDINAL_DEVICE_LOGIN_PORT,
} from "./device_login.ts";
import { createForge } from "./forge.ts";
import { forgeCapabilities } from "./forge_capabilities.ts";
import { handleGithubWebhook } from "./github_webhook.ts";
import { ensureOpenCodeWellKnownAuth } from "./opencode_auth.ts";
import { adoptOpenCodeDbCredentials } from "./opencode_credentials.ts";
import type { ReviewQueue } from "./queue.ts";
import { createPgReviewJobStore, isJobMode, QUEUE_POLL_MS, type ReviewJobStore } from "./review_jobs.ts";
import { installProcessShutdown } from "./shutdown.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { verifyGiteaSignature } from "./webhook.ts";
import { createDeliveryDedupe, type DeliveryDedupe } from "./webhook_delivery.ts";
import {
  abortIssueQueue,
  createIssueQueue,
  handleIssueCancel,
  isWorkerTickOwner,
  runPersistentWorkerTick,
  type WorkerQueueLike,
} from "./worker.ts";
import type { WorkerConfig } from "./worker_config.ts";
import { loadWorkerConfig } from "./worker_config.ts";
import { type HandleWorkerWebhookDeps, handleWorkerWebhookEvent } from "./worker_webhook.ts";
import { adoptOrphanXaiSibling } from "./xai_auth.ts";

export {
  isFollowUpWebhookEvent,
  isIssuesWebhookEvent,
  isPullAssignWebhookEvent,
  isPushWebhookEvent,
  isWorkerWebhookEvent,
  isWorkflowJobWebhookEvent,
} from "./worker_webhook.ts";

function log(message: string) {
  console.log(`[worker] ${message}`);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function authMatches(actual: string | null, expected?: string): boolean {
  if (!expected) return true;
  return actual === expected || actual === `Bearer ${expected}`;
}

export interface WorkerFetchHandlerDeps extends HandleWorkerWebhookDeps {
  queue: WorkerQueueLike;
  /** Durable ledger store for follow-up CI holds (defaults to `review`). */
  holdStore?: object;
  /** Replay guard for delivery IDs. Defaults to a handler-local LRU. */
  deliveryDedupe?: DeliveryDedupe;
}

export function createWorkerFetchHandler(config: WorkerConfig, deps: WorkerFetchHandlerDeps) {
  const logger = deps.logger ?? log;
  const deliveryDedupe = deps.deliveryDedupe ?? createDeliveryDedupe();
  return async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") return json(200, { ok: true });
    if (url.pathname === "/metrics") {
      if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "method not allowed" });
      // Health gauges only: durable totals come from the router's ledger export.
      return new Response(renderEphemeralMetrics(), {
        status: 200,
        headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" },
      });
    }
    if (url.pathname === "/webhooks/github") {
      // No delivery check here: handleGithubWebhook verifies the HMAC first
      // and owns the replay guard, so unauthenticated probes get 401.
      return meterWebhook(
        request.headers.get("x-github-event"),
        handleGithubWebhook(request, config, {
          ...((deps.holdStore ?? deps.review) ? { holdStore: (deps.holdStore ?? deps.review) as object } : {}),
          ciHome: config.home,
          worker: {
            queue: deps.queue,
            issueWorkStore: deps.issueWorkStore ?? deps.holdStore ?? deps.review,
            api: deps.api,
            cancel: deps.cancel,
            logger,
            sits: deps.sits,
            handoffs: deps.handoffs,
            strictSlots: deps.strictSlots,
            automergeReconcile: deps.automergeReconcile,
            reviewTrust: {
              ...(config.webhookSecret ? { webhookSecret: config.webhookSecret } : {}),
              ...(config.forgeIdentity ? { forgeIdentity: config.forgeIdentity } : {}),
              giteaUrl: config.giteaUrl,
            },
          },
          logger,
          deliveryDedupe,
        })
      );
    }
    if (url.pathname !== "/webhooks/gitea") return json(404, { error: "not found" });
    const event = request.headers.get("x-gitea-event") || request.headers.get("x-gitea-event-type") || "unknown";
    return meterWebhook(event, handleGiteaWebhook());

    async function handleGiteaWebhook(): Promise<Response> {
      if (request.method !== "POST") return json(405, { error: "method not allowed" });
      if (!request.headers.get("content-type")?.includes("application/json")) {
        return json(415, { error: "expected application/json" });
      }
      if (!authMatches(request.headers.get("authorization"), config.webhookAuthToken)) {
        return json(401, { error: "invalid authorization header" });
      }

      const rawBody = new Uint8Array(await request.arrayBuffer());
      if (rawBody.byteLength > config.maxWebhookBytes) {
        return json(413, { error: "webhook payload too large" });
      }
      const signatureOk = await verifyGiteaSignature(
        rawBody,
        config.webhookSecret,
        request.headers.get("x-gitea-signature")
      );
      if (!signatureOk) return json(401, { error: "invalid signature" });

      const deliveryHeader = request.headers.get("x-gitea-delivery");
      const delivery = deliveryHeader ?? crypto.randomUUID();
      if (deliveryHeader && deliveryDedupe.has(delivery)) {
        logger(`deduped replay delivery=${delivery}`);
        return json(202, { queued: false, deduped: true });
      }

      // Mark only durable outcomes: a 4xx/5xx from the worker handler leaves
      // the delivery unmarked so the forge retry is processed, not deduped.
      const response = await handleWorkerWebhookEvent(
        rawBody,
        request.headers.get("x-gitea-event"),
        request.headers.get("x-gitea-event-type"),
        delivery,
        {
          giteaUrl: config.giteaUrl,
          allowedOrgs: config.allowedOrgs,
          allowedRepos: config.allowedRepos,
          deniedRepos: config.deniedRepos ?? [],
          sameRepoOnly: (config as unknown as { sameRepoOnly?: boolean }).sameRepoOnly ?? false,
          botUsername: config.botUsername,
          followupIgnoreLogins: config.followupIgnoreLogins,
          trustedSenderLogins: config.trustedSenderLogins,
          ignoreConflictsLabel: config.ignoreConflictsLabel,
          automergeRepos: config.automergeRepos,
          automergeEnabled: config.automergeEnabled,
          forgeKind: config.forge,
        },
        {
          queue: deps.queue,
          issueWorkStore: deps.issueWorkStore ?? deps.holdStore ?? deps.review,
          api: deps.api,
          cancel: deps.cancel,
          logger,
          sits: deps.sits,
          handoffs: deps.handoffs,
          strictSlots: deps.strictSlots,
          automergeReconcile: deps.automergeReconcile,
        },
        { forgeDeliveryId: deliveryHeader }
      );
      if (deliveryHeader && (response.status === 200 || response.status === 202)) {
        deliveryDedupe.mark(delivery);
      }
      return response;
    }
  };
}

function workerId(): string {
  return `worker-${hostname()}-${process.pid}-${crypto.randomUUID()}`;
}

function bindAbort(signal: AbortSignal | undefined, fn: () => void): void {
  if (!signal) return;
  if (signal.aborted) {
    fn();
    return;
  }
  signal.addEventListener("abort", fn, { once: true });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error("aborted"));
      },
      { once: true }
    );
  });
}

async function main() {
  const config = loadWorkerConfig();
  scrubSecretEnv();
  const { automergeDeprecationWarning } = await import("./worker_config.ts");
  const automergeWarning = automergeDeprecationWarning(process.env);
  if (automergeWarning) log(automergeWarning);
  const shutdown = new AbortController();
  installProcessShutdown(shutdown, log);
  await adoptOrphanXaiSibling(config.home, log).catch((err) =>
    log(`xAI sibling adoption failed: ${errorMessage(err)}`)
  );
  await adoptOpenCodeDbCredentials(config.home, log).catch((err) =>
    log(`OpenCode credential adoption failed: ${errorMessage(err)}`)
  );
  await ensureOpenCodeWellKnownAuth({
    home: config.home,
    url: config.opencodeWellKnownUrl,
    key: config.opencodeWellKnownKey,
    token: config.opencodeWellKnownToken,
    logger: log,
  });
  const api = createForge({ ...config, component: "worker" });
  const store: ReviewJobStore | undefined = config.databaseUrl
    ? await createPgReviewJobStore(config.databaseUrl, { migrate: !isJobMode() })
    : undefined;
  const skipLatches = store?.skipLatches;
  const ramQueue: ReviewQueue<IssueJob> | undefined = store
    ? undefined
    : createIssueQueue(config, api, log, skipLatches);
  const aborts = new Map<string, AbortController>();
  const pids = new Map<string, number>();
  const queue: WorkerQueueLike = store ? { enqueue: (job) => store.enqueueIssue(job) } : ramQueue!;
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    fetch: createWorkerFetchHandler(config, {
      queue,
      holdStore: store,
      api,
      sits: store?.sits,
      handoffs: store?.handoffs,
      strictSlots: store?.strictSlots,
      automergeReconcile: store?.automergeReconcile,
      cancel: (owner, repo, issueNumber) =>
        handleIssueCancel(config, api, owner, repo, issueNumber, ramQueue, store, aborts, pids, skipLatches),
    }),
  });

  if (ramQueue) bindAbort(shutdown.signal, () => abortIssueQueue(ramQueue));

  // Ordinal-local device login on the constant 3010, worker only (Grok and
  // Codex). Same HOME the implement child and the Codex runner child use, so
  // the CLI writes the retained auth file as the container uid. A refused
  // connection until the chart allows router->ordinal:3010 is fine.
  const workerOrdinal = hostname();
  const workerLeasedBy = workerId();
  try {
    const { server: deviceLoginServer } = createOrdinalDeviceLoginServer({
      ordinal: workerOrdinal,
      role: "worker",
      home: config.home,
      // The isolated GitHub factory never shows the controls: its Grok hop is
      // skip-if-unauthed.
      hasXaiRunner: forgeCapabilities(config.forge).runnerChainsAvailable && chainHasOpenCodeXai(config),
      hasCodexRunner: forgeCapabilities(config.forge).runnerChainsAvailable && chainHasCodex(config),
      codexTimeoutMs: config.opencodeTimeoutMs,
      isLeased: async () => {
        if (aborts.size > 0) return true;
        if (!store) return false;
        try {
          const rows = await store.listInflight(50);
          return rows.some((row) => row.state === "leased" && isWorkerTickOwner(row.leasedBy, workerLeasedBy));
        } catch {
          return false;
        }
      },
      logger: log,
      onResult: deviceLoginResultLogger(log),
    });
    log(
      `device login listening on ${deviceLoginServer.hostname}:${ORDINAL_DEVICE_LOGIN_PORT} ordinal=${workerOrdinal}`
    );
    shutdown.signal.addEventListener(
      "abort",
      () => {
        try {
          deviceLoginServer.stop(true);
        } catch {
          // Best-effort.
        }
      },
      { once: true }
    );
  } catch (err) {
    log(`device login unavailable: ${errorMessage(err)}`);
  }

  if (store) {
    const recoverHolds = async () => {
      try {
        const { recoverFollowUpCiHolds } = await import("./followup_ci_hold_router.ts");
        const { resolveHoldWorkerHarness } = await import("./worker_harness.ts");
        const harness = await resolveHoldWorkerHarness(config.harnessMode);
        // The router selects the worker Job template too; a legacy worker pod
        // must not recover (and release) holds the Pi worker template owns.
        if (harness !== "pi") return;
        await recoverFollowUpCiHolds({
          holdStore: store as never,
          workerQueue: { enqueue: (job) => store.enqueueIssue(job) },
          sits: store.sits,
          api: api as never,
          logger: log,
          home: config.home,
          botUsername: config.botUsername,
          forgeKind: config.forge,
          harnessMode: harness,
        });
      } catch (err) {
        log(`followup-ci-hold recovery failed: ${errorMessage(err)}`);
      }
    };
    const run = async () => {
      while (!shutdown.signal.aborted) {
        try {
          await recoverHolds();
          const { result } = await runPersistentWorkerTick({
            store,
            config,
            api,
            workerId: workerLeasedBy,
            extras: { abortSignal: shutdown.signal },
            logger: log,
            aborts,
            pids,
          });
          if (result === "idle") await sleep(QUEUE_POLL_MS, shutdown.signal);
        } catch (err) {
          if (shutdown.signal.aborted) return;
          log(`worker tick failed: ${errorMessage(err)}`);
          await sleep(QUEUE_POLL_MS, shutdown.signal).catch(() => undefined);
        }
      }
    };
    void run();
  }

  log(
    `listening on ${server.hostname}:${server.port} ${
      store ? "ledger=postgres" : "ledger=none (DATABASE_URL unset; local/dev in-process queue, no ledger tick)"
    }`
  );
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[worker] Fatal error:", err);
    process.exit(1);
  });
}
