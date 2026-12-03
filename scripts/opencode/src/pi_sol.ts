/**
 * Pi Sol production route: `Pi/Sol-6.2-high` (jumi#1114).
 *
 * First non-Go Pi integration and the shared route-dispatch contract. The
 * plan-funded adapter shapes live in `src/pi_chatgpt.ts` (exact
 * `gpt-6.2-sol`, public Responses API, SIWC scopes, fixture store); this
 * module owns the production dispatch contract: exact model plus explicit
 * reasoning effort `high` on every outbound inference request, plan-payer
 * preservation, public-scope-only admission, and fresh-job isolation (the
 * parent owns renewal and durable refresh state; the job holds only a
 * short-lived inference bearer, never a refresh grant or reusable login
 * state).
 *
 * Disabled by default: resolving or selecting the profile never enables it.
 * Production still requires `JUMI_PI_ALLOWED_ROUTES` to name the route and
 * the startup catalog to carry the wired Sol shape (`src/pi_env.ts`).
 * Existing Go/Spark profiles, order, and behavior are unchanged.
 *
 * Upstream grounding: same SIWC docs as `src/pi_chatgpt.ts`
 * (https://developers.openai.com/siwc/token-sharing-open-source and the
 * models-and-inference, token-reference, errors-and-recovery, and
 * preview-limitations pages), plus Pi's own OSS flow
 * (`node_modules/@earendil-works/pi-ai/dist/auth/oauth/openai-chatgpt.js`,
 * `node_modules/@earendil-works/pi-ai/dist/api/openai-responses.js`,
 * `node_modules/@earendil-works/pi-ai/dist/providers/openai.js`).
 * No Codex CLI, replayed CLI credentials, `backend-api`, API-key billing,
 * or metered spillover exist here; each is refused without substitution.
 */

import { readFileSync } from "node:fs";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  PI_CHATGPT_DIRECT_SCOPE,
  PI_CHATGPT_EFFORT,
  PI_CHATGPT_ELIGIBLE_MODEL,
  PI_CHATGPT_ENDPOINT,
  PI_CHATGPT_PAYER,
  PI_CHATGPT_POOL,
  PI_CHATGPT_PROVIDER,
  PI_CHATGPT_RESPONSES_URL,
} from "./pi_chatgpt.ts";
import {
  type PiDataScope,
  type PiProfileCatalog,
  type PiResolvedRoute,
  PiRouteDeniedError,
  selectPiRoute,
} from "./pi_profiles.ts";

/** Deployment allowlist name for the production Sol route. Default off. */
export const PI_SOL_ROUTE_NAME = "Pi/Sol-6.2-high" as const;

/** Exact model served here. No substitution. */
export const PI_SOL_MODEL = PI_CHATGPT_ELIGIBLE_MODEL;

/** Explicit reasoning effort on every request. Never silently lowered. */
export const PI_SOL_EFFORT = PI_CHATGPT_EFFORT;

/** Provider id for this route. Never the Go provider. */
export const PI_SOL_PROVIDER = PI_CHATGPT_PROVIDER;

/** Provider base URL for this route. Must stay a known endpoint. */
export const PI_SOL_ENDPOINT = PI_CHATGPT_ENDPOINT;

/** Who is billed on this route. Never the Go subscription. */
export const PI_SOL_PAYER = PI_CHATGPT_PAYER;

/** Shared funding pool on this route. Never the Go pool. */
export const PI_SOL_POOL = PI_CHATGPT_POOL;

/** Opaque credential reference (never a value). Dummy bearer arrives per job. */
export const PI_SOL_CREDENTIAL_REF = "env:EXAMPLE_CHATGPT_OSS_CREDENTIAL" as const;

/** Billing SKU for this route. Sol is not a training-discounted SKU. */
export const PI_SOL_SKU: string | undefined = undefined;

/** Canonical doc for the deployment-facing contract. */
export const PI_SOL_DOC = "https://developers.openai.com/siwc/token-sharing-open-source" as const;

/** Bearer env for one inference request (parent-delivered dummy in tests). */
export const PI_SOL_KEY_ENV = "CHATGPT_OSS_ACCESS" as const;

/** Bearer file for one inference request (`*_FILE` re-read wins over env). */
export const PI_SOL_KEY_FILE_ENV = "CHATGPT_OSS_ACCESS_FILE" as const;

/** Optional expiry (ms since epoch) the parent sets beside the bearer. */
export const PI_SOL_EXPIRES_AT_ENV = "CHATGPT_OSS_EXPIRES_AT_MS" as const;

/**
 * Pi-mode startup guard for the mounted Sol bearer file.
 *
 * Jobs mount the published Secret at a path the Pi shell sandbox cannot
 * read. The env value is `realpath`ed first (Kubernetes Secret mounts are
 * symlinks), then refused when it falls under any root the shell sandbox
 * policy grants read access. The root set is derived from the policy
 * itself (`reviewShellSandboxRules`), never a second hand-kept list.
 *
 * Returns the resolved path, or undefined when no file is configured.
 * Throws naming the variable when the path is sandbox-readable.
 */
export async function assertSolBearerFileOutsideSandbox(
  env: Record<string, string | undefined> = process.env,
  opts: {
    workdir?: string;
    scratchDir?: string;
    gitDirs?: readonly string[];
    realpath?: (path: string) => Promise<string>;
  } = {}
): Promise<string | undefined> {
  const raw = env[PI_SOL_KEY_FILE_ENV]?.trim();
  if (!raw) return undefined;
  const { reviewShellSandboxRules } = await import("./review_sandbox.ts");
  const { childScratchDir } = await import("./engine_scratch.ts");
  const workdir = opts.workdir ?? env.WORKDIR?.trim() ?? "/work";
  const scratchDir = opts.scratchDir ?? childScratchDir(workdir);
  const rules = reviewShellSandboxRules({ workdir, scratchDir, gitDirs: [...(opts.gitDirs ?? [])] });
  const roots = [...rules.readWrite, ...rules.readOnly, ...rules.devices];
  const realpathFn =
    opts.realpath ??
    (async (p: string) => {
      const { realpath } = await import("node:fs/promises");
      return realpath(p);
    });
  let resolved: string;
  try {
    resolved = await realpathFn(raw);
  } catch {
    // Missing file: resolve the nearest existing parent so a not-yet-mounted
    // path is still checked against the sandbox roots lexically.
    try {
      const { dirname, join } = await import("node:path");
      const parentReal = await realpathFn(dirname(raw));
      const base = raw.split("/").pop() ?? "";
      resolved = base ? join(parentReal, base) : parentReal;
    } catch {
      resolved = raw;
    }
  }
  const under = (root: string): boolean => resolved === root || resolved.startsWith(`${root}/`);
  if (roots.some(under)) {
    throw new Error(
      `${PI_SOL_KEY_FILE_ENV} must mount outside the Pi shell sandbox readable roots (${resolved}); ` +
        `move the Secret mount outside the checkout, scratch, and system read paths`
    );
  }
  return resolved;
}

/** Pi profile for this route. The allowlist still gates selection. */
export function piSolProfileDefinition(): {
  provider: string;
  model: string;
  effort: string;
  endpoint: string;
  fundingPool: string;
  payer: string;
  credentialRef: string;
  scopes: PiDataScope[];
} {
  return {
    provider: PI_SOL_PROVIDER,
    model: PI_SOL_MODEL,
    effort: PI_SOL_EFFORT,
    endpoint: PI_SOL_ENDPOINT,
    fundingPool: PI_SOL_POOL,
    payer: PI_SOL_PAYER,
    credentialRef: PI_SOL_CREDENTIAL_REF,
    scopes: ["public"],
  };
}

/**
 * Select the Sol route: shared allowlist + scope checks, then exact-shape
 * enforcement. Only `openai` / `gpt-6.2-sol` at effort `high` on the plan
 * payer/pool passes; anything else (Go payer, wrong model, lowered effort)
 * is denied without substitution or paid fallback. `scope` is required so a
 * caller cannot drift private data into this route by omission; the only
 * approved scope here is `public`.
 */
export function selectPiSolRoute(
  name: string,
  catalog: PiProfileCatalog,
  allowlist: readonly string[],
  opts: { scope: PiDataScope }
): PiResolvedRoute {
  const route = selectPiRoute(name, catalog, allowlist, { scope: opts.scope });
  if (route.provider !== PI_SOL_PROVIDER) {
    throw new PiRouteDeniedError(route.name, `Sol transport needs provider ${PI_SOL_PROVIDER}, got ${route.provider}`);
  }
  if (route.model !== PI_SOL_MODEL) {
    throw new PiRouteDeniedError(route.name, `Sol transport serves only ${PI_SOL_MODEL}, got ${route.model}`);
  }
  if ((route.effort ?? "").toLowerCase() !== PI_SOL_EFFORT) {
    throw new PiRouteDeniedError(
      route.name,
      `Sol transport needs reasoning effort ${PI_SOL_EFFORT}, got ${route.effort ?? "(none)"}`
    );
  }
  if (route.payer !== PI_SOL_PAYER) {
    throw new PiRouteDeniedError(route.name, `Sol transport bills ${PI_SOL_PAYER}, got ${route.payer}`);
  }
  if (route.fundingPool !== PI_SOL_POOL) {
    throw new PiRouteDeniedError(route.name, `Sol transport uses pool ${PI_SOL_POOL}, got ${route.fundingPool}`);
  }
  if (route.endpoint.replace(/\/+$/, "") !== PI_SOL_ENDPOINT.replace(/\/+$/, "")) {
    throw new PiRouteDeniedError(route.name, `Sol transport serves only ${PI_SOL_ENDPOINT}, got ${route.endpoint}`);
  }
  if (route.scopes.length !== 1 || route.scopes[0] !== "public") {
    throw new PiRouteDeniedError(
      route.name,
      `Sol transport serves public scope only, got scopes ${JSON.stringify(route.scopes)}`
    );
  }
  return route;
}

function effortOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * True when a `reasoning` option already carries an effort, either as the
 * string shorthand (`"high"`) or as the Responses shape
 * (`{ effort: "high" }`). Only a missing/empty value needs the `high`
 * backfill; a present object must be preserved, never overwritten with a
 * string.
 */
function reasoningHasEffort(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== "";
  if (value !== null && typeof value === "object") {
    return effortOf((value as Record<string, unknown>).effort) !== undefined;
  }
  return false;
}

/**
 * Fail closed when a single outbound request drifts off the Sol contract.
 * Checks the model identity plus every effort-shaped field Pi may carry
 * (`reasoningEffort`, `reasoning`, `thinkingLevel`, `effort`); a present
 * value other than `high` throws, and a missing value is filled with `high`
 * so the wire never silently lowers effort. The Responses payload (`model`,
 * `reasoning.effort`) is checked the same way when an `onPayload` hook
 * surfaces it.
 */
export function assertPiSolRequest(
  model: unknown,
  options: Record<string, unknown> | undefined,
  payload?: Record<string, unknown> | undefined
): void {
  const id = (model as { id?: unknown } | null | undefined)?.id;
  if (id !== PI_SOL_MODEL) {
    throw new PiRouteDeniedError(
      "Pi/Sol-6.2-high",
      `Sol transport serves only ${PI_SOL_MODEL}, got ${typeof id === "string" ? id : "(unknown)"}`
    );
  }
  const opts = options ?? {};
  for (const key of ["reasoningEffort", "reasoning", "thinkingLevel", "effort"] as const) {
    const raw = (opts as Record<string, unknown>)[key];
    const effort = effortOf(raw);
    if (effort !== undefined && effort.toLowerCase() !== PI_SOL_EFFORT) {
      throw new PiRouteDeniedError(
        "Pi/Sol-6.2-high",
        `Sol transport needs reasoning effort ${PI_SOL_EFFORT}, got ${key}=${effort}`
      );
    }
    // `reasoning` may also ride as the Responses object shape
    // (`{ effort: "high" }`); a present object effort other than `high`
    // must throw here, since `effortOf` only reads the string shorthand.
    if (raw !== null && typeof raw === "object") {
      const inner = effortOf((raw as Record<string, unknown>).effort);
      if (inner !== undefined && inner.toLowerCase() !== PI_SOL_EFFORT) {
        throw new PiRouteDeniedError(
          "Pi/Sol-6.2-high",
          `Sol transport needs reasoning effort ${PI_SOL_EFFORT}, got ${key}.effort=${inner}`
        );
      }
    }
  }
  if (payload !== undefined) {
    const payloadModel = (payload as Record<string, unknown>).model;
    if (typeof payloadModel === "string" && payloadModel !== PI_SOL_MODEL) {
      throw new PiRouteDeniedError("Pi/Sol-6.2-high", `Sol payload model must be ${PI_SOL_MODEL}, got ${payloadModel}`);
    }
    const reasoning = (payload as Record<string, unknown>).reasoning;
    if (reasoning !== undefined && reasoning !== null && typeof reasoning === "object") {
      const effort = effortOf((reasoning as Record<string, unknown>).effort);
      if (effort !== undefined && effort.toLowerCase() !== PI_SOL_EFFORT) {
        throw new PiRouteDeniedError(
          "Pi/Sol-6.2-high",
          `Sol payload reasoning effort must be ${PI_SOL_EFFORT}, got ${effort}`
        );
      }
    }
  }
}

type PiSolStreamFn = (model: unknown, context: unknown, options?: Record<string, unknown>) => unknown;

/**
 * Wrap a provider API surface so every request carries the Sol contract:
 * the exact model plus explicit effort `high`, stable for the whole
 * conversation. The wrapper asserts the incoming model/effort (initial and
 * subsequent requests alike), fills missing effort fields with `high`, and
 * chains any caller `onPayload` hook to assert the final Responses payload
 * before it reaches the wire. A drift throws `PiRouteDeniedError` before
 * any fetch; nothing is silently lowered, aliased, or switched to another
 * payer.
 */
export function withPiSolTransport<TStreams>(streams: TStreams): TStreams {
  const source = streams as {
    stream?: PiSolStreamFn;
    streamSimple?: PiSolStreamFn;
  };
  const wrap = (fn: PiSolStreamFn | undefined): PiSolStreamFn | undefined => {
    if (!fn) return fn;
    return async (model: unknown, context: unknown, options?: Record<string, unknown>) => {
      assertPiSolRequest(model, options);
      const current: Record<string, unknown> = { ...(options ?? {}) };
      if (effortOf(current.reasoningEffort) === undefined) current.reasoningEffort = PI_SOL_EFFORT;
      if (!reasoningHasEffort(current.reasoning)) current.reasoning = PI_SOL_EFFORT;
      if (effortOf(current.thinkingLevel) === undefined) current.thinkingLevel = PI_SOL_EFFORT;
      if (effortOf(current.effort) === undefined) current.effort = PI_SOL_EFFORT;
      const prevOnPayload = current.onPayload as
        | ((params: Record<string, unknown>, model: unknown) => unknown)
        | undefined;
      current.onPayload = (params: Record<string, unknown>, payloadModel: unknown) => {
        assertPiSolRequest(payloadModel ?? model, current, params);
        if (prevOnPayload) return prevOnPayload(params, payloadModel);
        return undefined;
      };
      return fn(model, context, current);
    };
  };
  return {
    ...(streams as Record<string, unknown>),
    ...(source.stream ? { stream: wrap(source.stream) } : {}),
    ...(source.streamSimple ? { streamSimple: wrap(source.streamSimple) } : {}),
  } as TStreams;
}

export interface PiSolBearer {
  bearer: string | undefined;
  filePath: string | undefined;
  fileError: string | undefined;
  expiresAtMs: number | undefined;
}

/** Resolve the per-request inference bearer. `*_FILE` re-read wins over env. */
export function resolvePiSolBearer(
  env: Record<string, string | undefined> = process.env,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8")
): PiSolBearer {
  const filePath = env[PI_SOL_KEY_FILE_ENV]?.trim() ? env[PI_SOL_KEY_FILE_ENV]!.trim() : undefined;
  let fileBearer: string | undefined;
  let fileError: string | undefined;
  if (filePath) {
    try {
      const text = readFile(filePath);
      fileBearer = text.trim() ? text.trim().split(/\s+/)[0] : undefined;
      if (!fileBearer) fileError = "empty";
    } catch (err) {
      fileError = (err instanceof Error ? err.message : String(err)).slice(0, 120);
    }
    if (fileBearer) {
      return { bearer: fileBearer, filePath, fileError: undefined, expiresAtMs: readSolExpiry(env) };
    }
    if (fileError === undefined) fileError = "empty";
  }
  const envBearer = env[PI_SOL_KEY_ENV]?.trim() ? env[PI_SOL_KEY_ENV]!.trim() : undefined;
  return { bearer: envBearer, filePath, fileError, expiresAtMs: readSolExpiry(env) };
}

function readSolExpiry(env: Record<string, string | undefined>): number | undefined {
  const raw = env[PI_SOL_EXPIRES_AT_ENV]?.trim();
  if (!raw) return undefined;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Missing-bearer message. Never includes the bearer value. */
export function piSolMissingKeyMessage(filePath?: string, fileError?: string): string {
  if (filePath) {
    return (
      `${PI_SOL_KEY_FILE_ENV} is missing, unreadable, or empty (${filePath}` +
      `${fileError ? `: ${fileError.slice(0, 120)}` : ""}) and ${PI_SOL_KEY_ENV} is not set: ` +
      `refusing the Sol request (provider auth failure)`
    );
  }
  return `${PI_SOL_KEY_ENV} is not set: refusing the Sol request (provider auth failure)`;
}

export interface PiSolSessionDeps {
  modelRuntime: unknown;
  model: unknown;
  sessionId: string;
  bearer: string;
  allowedFetchHosts: readonly string[];
}

/**
 * Build one Sol inference session: fresh per-request bearer (file re-read
 * wins over env), opaque conversation id, and a `ModelRuntime` with the
 * official `openai` provider wrapped so every request carries the exact
 * Sol model plus explicit effort `high`. Missing bearer or an expired
 * bearer fails closed as provider auth death before any fetch; the bearer
 * never appears in the error text. Refresh authority and durable grant
 * state stay in the parent: the job holds only this bearer, and the bearer
 * is never written into the workdir or `HOME`.
 */
export async function createPiSolSessionDeps(opts: {
  env?: Record<string, string | undefined>;
  readFile?: (path: string) => string;
  sessionId?: string;
  nowMs?: () => number;
  workdir?: string;
  scratchDir?: string;
  gitDirs?: readonly string[];
  realpath?: (path: string) => Promise<string>;
}): Promise<PiSolSessionDeps> {
  const env = opts.env ?? process.env;
  // Fail closed when the mounted bearer file is sandbox-readable: the Pi
  // shell sandbox must not reach the Secret mount. Realpaths the env path
  // (Secret mounts are symlinks) against the shell policy roots.
  await assertSolBearerFileOutsideSandbox(env, {
    ...(opts.workdir ? { workdir: opts.workdir } : {}),
    ...(opts.scratchDir ? { scratchDir: opts.scratchDir } : {}),
    ...(opts.gitDirs ? { gitDirs: opts.gitDirs } : {}),
    ...(opts.realpath ? { realpath: opts.realpath } : {}),
  });
  const resolved = resolvePiSolBearer(env, opts.readFile);
  if (!resolved.bearer) {
    throw new Error(piSolMissingKeyMessage(resolved.filePath, resolved.fileError));
  }
  if (resolved.expiresAtMs !== undefined && resolved.expiresAtMs <= (opts.nowMs?.() ?? Date.now())) {
    throw new Error(`Sol bearer is expired: refusing the Sol request (provider auth failure)`);
  }
  if (resolved.bearer.startsWith("sk-")) {
    throw new Error(`Sol route refuses a platform API key; use the plan OAuth bearer`);
  }
  const sessionId =
    opts.sessionId ?? `sol-${Date.now().toString(36)}-${Math.floor(Math.random() * 2 ** 32).toString(36)}`;
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false } as never);
  const provider = withPiSolTransport(openaiProvider());
  (runtime as unknown as { registerNativeProvider: (provider: unknown) => void }).registerNativeProvider(provider);
  const model = (runtime as unknown as { getModel: (provider: string, model: string) => unknown }).getModel(
    PI_SOL_PROVIDER,
    PI_SOL_MODEL
  );
  if (!model) {
    throw new Error(`refusing the Sol request: model ${PI_SOL_PROVIDER}/${PI_SOL_MODEL} is not registered`);
  }
  await (runtime as unknown as { setRuntimeApiKey: (provider: string, key: string) => Promise<void> }).setRuntimeApiKey(
    PI_SOL_PROVIDER,
    resolved.bearer
  );
  const hosts = new Set<string>();
  for (const base of [PI_SOL_ENDPOINT, PI_CHATGPT_RESPONSES_URL]) {
    try {
      hosts.add(new URL(base).hostname.toLowerCase());
    } catch {
      // Deployment constants; ignore a parse failure here.
    }
  }
  void PI_CHATGPT_DIRECT_SCOPE;
  return { modelRuntime: runtime, model, sessionId, bearer: resolved.bearer, allowedFetchHosts: [...hosts] };
}
