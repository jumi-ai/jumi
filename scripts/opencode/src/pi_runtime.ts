/**
 * Pi production runtime for the OpenCode Go (Spark plus opt-in Flash, free Ember, and paid Ember at max), Grok SuperGrok, Sol plan, and Claude subscription routes (jumi#981, jumi#1114, jumi#1118, jumi#1144, jumi#1315, jumi#1353).
 *
 * Glues the deployment-owned Pi configuration (profile catalog file plus
 * route allowlist) to the existing Pi building blocks: the route chain is
 * the `JUMI_PI_ALLOWED_ROUTES` order capped at `PI_HOP_MAX_ROUTES` and driven
 * by `runPiHop`, a repository may narrow it (never add to it), data scope
 * comes from the forge's repository visibility read at job time, and the Go
 * key comes from the existing `resolvePiGoApiKey` (no new secret).
 *
 * Only this module (plus `src/pi_jobs.ts`) imports the Pi SDK on the
 * production path. Legacy mode never imports this module: the loaders fail
 * pi startup through the import-free `src/pi_env.ts` instead.
 */

import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createPiClaudeSessionDeps, isPiClaudeModel, PI_CLAUDE_PROVIDER } from "./pi_claude.ts";
import { validatePiStartupEnv } from "./pi_env.ts";
import { piGoProviderWithWiredModels } from "./pi_go_model_catalog.ts";
import { assertPiGoPaidEmberModelRegistration } from "./pi_go_paid_ember_model.ts";
import { createPiGrokSessionDeps, PI_GROK_MODEL, PI_GROK_PROVIDER } from "./pi_grok.ts";
import { PI_HOP_MAX_ROUTES } from "./pi_hop.ts";
import {
  createPiGoSessionId,
  isPiGoCandidateModel,
  PI_GO_BASE_URL,
  PI_GO_MODEL_ID,
  PI_GO_PAID_EMBER_MODEL_ID,
  PI_GO_PROVIDER_ID,
  piGoMissingKeyMessage,
  resolvePiGoApiKey,
  withPiGoCandidateTransport,
  withPiGoTransport,
} from "./pi_opencode_go.ts";
import { narrowPiRoutesWithRepo, type PiDataScope, type PiProfileCatalog } from "./pi_profiles.ts";
import { PI_SKILL_PACKS_FILE_ENV } from "./pi_skill_packs.ts";
import { createPiSolSessionDeps, PI_SOL_MODEL, PI_SOL_PROVIDER } from "./pi_sol.ts";
import type { Repo } from "./ports.ts";

export interface PiDeployment {
  mode: "legacy" | "pi";
  catalog: PiProfileCatalog;
  allowlist: string[];
  /** Single opt-in toggle for writer/reviewer routing (default off). */
  writerReviewRouting?: boolean;
  /** Deployment skill-pack catalog file (jumi#1522, jumi#1609); unset keeps reviews and workers unchanged. */
  skillPacksFile?: string;
}

/**
 * Resolve the deployment-owned Pi configuration. Legacy mode returns an
 * empty catalog without reading any file or touching credentials. Pi mode
 * reuses the startup validation (unset file, empty allowlist, or unwired
 * route fails naming the cause) so the tick fails the same way start does.
 */
export function loadPiDeployment(
  env: Record<string, string | undefined> = process.env,
  readFile?: (path: string) => string
): PiDeployment {
  if ((env.JUMI_HARNESS_MODE ?? "").trim() === "pi") {
    const validated = readFile ? validatePiStartupEnv(env, readFile) : validatePiStartupEnv(env);
    const skillPacksFile = env[PI_SKILL_PACKS_FILE_ENV]?.trim();
    return {
      mode: "pi",
      catalog: validated.catalog as unknown as PiProfileCatalog,
      allowlist: validated.allowlist,
      ...(env.JUMI_PI_WRITER_REVIEW_ROUTING?.trim() === "1" ? { writerReviewRouting: true as const } : {}),
      ...(skillPacksFile ? { skillPacksFile } : {}),
    };
  }
  return { mode: "legacy", catalog: {}, allowlist: [] };
}

/**
 * Every eligible route for one job: the deployment allowlist order,
 * optionally narrowed by the repository (never widened), uncapped.
 * Writer/reviewer routing orders this whole list first, then caps the ordered
 * result at `PI_HOP_MAX_ROUTES`, so a third allowlisted route can start,
 * stick, or review even though each job still attempts at most two routes.
 */
export function piEligibleRoutesForJob(
  deployment: Pick<PiDeployment, "allowlist">,
  repoAllowed?: readonly string[]
): string[] {
  return narrowPiRoutesWithRepo(deployment.allowlist, repoAllowed);
}

/**
 * The route chain for one job: the deployment allowlist order, optionally
 * narrowed by the repository (never widened), capped at `PI_HOP_MAX_ROUTES`.
 * Routing off uses this capped chain directly; routing on (`pi_writer_review.ts`)
 * orders `piEligibleRoutesForJob` first and caps the ordered result instead.
 */
export function piChainForJob(deployment: Pick<PiDeployment, "allowlist">, repoAllowed?: readonly string[]): string[] {
  return piEligibleRoutesForJob(deployment, repoAllowed).slice(0, PI_HOP_MAX_ROUTES);
}

/**
 * Data scope from the forge's repository visibility, read at job time on
 * both forges. `private: true`, any `visibility` other than `public` (for
 * example GitHub `internal`), or a missing/unreadable record means
 * `private`. Private work never reaches a Contributor route.
 */
export function resolvePiDataScope(repo: Pick<Repo, "private" | "visibility"> | null | undefined): PiDataScope {
  if (!repo || typeof repo !== "object") return "private";
  if (repo.private === true) return "private";
  const visibility = typeof repo.visibility === "string" ? repo.visibility.trim().toLowerCase() : "";
  if (visibility && visibility !== "public") return "private";
  if (repo.private === false && !visibility) return "public";
  if (repo.private === false && visibility === "public") return "public";
  // Fail closed: no usable visibility signal means private.
  return "private";
}

/**
 * Read the repository visibility and map it to a Pi data scope. A failed
 * read means `private` (fail closed); the caller records the failure in the
 * refusal reason but never sends a request to the provider.
 */
export async function piScopeForRepo(
  getRepo: (owner: string, repo: string) => Promise<Pick<Repo, "private" | "visibility">>,
  owner: string,
  repo: string
): Promise<{ scope: PiDataScope; visibilityFailed: boolean }> {
  try {
    const info = await getRepo(owner, repo);
    return { scope: resolvePiDataScope(info), visibilityFailed: false };
  } catch {
    return { scope: "private", visibilityFailed: true };
  }
}

export interface PiGoSessionDeps {
  modelRuntime: unknown;
  model: unknown;
  sessionId: string;
  apiKey: string;
  allowedFetchHosts: readonly string[];
}

/**
 * Build one Go inference session: fresh static key (`OPENCODE_API_KEY_FILE`
 * re-read wins over `OPENCODE_API_KEY`), opaque conversation id, and a
 * `ModelRuntime` with the `opencode-go` provider wrapped so every request
 * carries the Go routing header plus the actual-agent identity. Missing key
 * fails closed as provider auth death before any fetch; the key never
 * appears in the error text. When `modelId` names a Flash/Ember candidate,
 * the candidate transport enforces the exact model plus explicit `max` on
 * every request (no Spark substitution); otherwise the Spark session is
 * built (preserved, no explicit effort).
 */
export async function createPiGoSessionDeps(opts: {
  env?: Record<string, string | undefined>;
  readFile?: (path: string) => string;
  sessionId?: string;
  modelId?: string;
}): Promise<PiGoSessionDeps> {
  const env = opts.env ?? process.env;
  const resolved = resolvePiGoApiKey(env, opts.readFile);
  if (!resolved.key) {
    throw new Error(piGoMissingKeyMessage(resolved.filePath, resolved.fileError));
  }
  const modelId = (opts.modelId ?? PI_GO_MODEL_ID).trim();
  const isCandidate = isPiGoCandidateModel(modelId);
  if (modelId !== PI_GO_MODEL_ID && !isCandidate) {
    throw new Error(`refusing the OpenCode Go request: model ${PI_GO_PROVIDER_ID}/${modelId} is not a wired Go model`);
  }
  const sessionId = opts.sessionId ?? createPiGoSessionId();
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false } as never);
  const baseProvider = piGoProviderWithWiredModels(opencodeGoProvider());
  // Spark keeps the header/identity transport; candidates add the exact
  // model plus explicit `max` enforcement (same header/identity inside).
  const provider = isCandidate
    ? withPiGoTransport(withPiGoCandidateTransport(baseProvider))
    : withPiGoTransport(baseProvider);
  (runtime as unknown as { registerNativeProvider: (provider: unknown) => void }).registerNativeProvider(provider);
  const model = (runtime as unknown as { getModel: (provider: string, model: string) => unknown }).getModel(
    PI_GO_PROVIDER_ID,
    modelId
  );
  if (!model) {
    throw new Error(`refusing the OpenCode Go request: model ${PI_GO_PROVIDER_ID}/${modelId} is not registered`);
  }
  if (modelId === PI_GO_PAID_EMBER_MODEL_ID) assertPiGoPaidEmberModelRegistration(model);
  // The freshly re-read file key wins without mutating the process env: a
  // rotation applies to the next session with no restart, and concurrent jobs
  // never see each other's key.
  await (runtime as unknown as { setRuntimeApiKey: (provider: string, key: string) => Promise<void> }).setRuntimeApiKey(
    PI_GO_PROVIDER_ID,
    resolved.key
  );
  const hosts = new Set<string>();
  for (const base of [PI_GO_BASE_URL]) {
    try {
      hosts.add(new URL(base).hostname.toLowerCase());
    } catch {
      // Base URL is a deployment constant; ignore a parse failure here.
    }
  }
  return { modelRuntime: runtime, model, sessionId, apiKey: resolved.key, allowedFetchHosts: [...hosts] };
}

/**
 * Shared route-dispatch contract (jumi#1114, extended by jumi#1118 for Grok, jumi#1144 for Claude, jumi#1315 for Go Flash/Ember).
 * Go routes (Spark plus Flash/Ember candidates at `max`) build the Go session for the exact route model;
 * Grok SuperGrok routes build the Grok
 * session; Sol plan routes build the Sol session; Claude subscription routes build the Claude helper session; anything else is denied
 * without substitution. Production dispatch
 * (`src/pi_jobs.ts`) and eval harnesses share this entrypoint so the payer,
 * model, and effort never drift between call sites. Simply relaxing startup
 * could send a different model than the one in the attempt stamp, so the
 * session is always built for `route.model` (never the Spark constant) and
 * the candidate transport enforces that model plus `max` on every request.
 */
export async function createPiSessionDepsForRoute(
  route: { provider: string; model: string; endpoint: string },
  sessionId: string,
  opts: {
    env?: Record<string, string | undefined>;
    readFile?: (path: string) => string;
    /** Claude test/probe seam: loopback endpoint for the local helper. Production omits it. */
    anthropicBaseUrl?: string;
    /** Claude test/probe seam: fresh HOME root to clean up after the attempt. */
    homeDir?: string;
  } = {}
): Promise<{ modelRuntime: unknown; model: unknown; allowedFetchHosts: readonly string[] }> {
  if (route.provider === PI_GROK_PROVIDER && route.model === PI_GROK_MODEL) {
    const deps = await createPiGrokSessionDeps({
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      ...(opts.readFile !== undefined ? { readFile: opts.readFile } : {}),
      sessionId,
    });
    const hosts = new Set<string>(deps.allowedFetchHosts);
    try {
      hosts.add(new URL(route.endpoint).hostname.toLowerCase());
    } catch {
      // Route endpoints are validated at resolve time; ignore a parse failure.
    }
    return { modelRuntime: deps.modelRuntime, model: deps.model, allowedFetchHosts: [...hosts] };
  }
  if (route.provider === PI_SOL_PROVIDER && route.model === PI_SOL_MODEL) {
    const deps = await createPiSolSessionDeps({
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      ...(opts.readFile !== undefined ? { readFile: opts.readFile } : {}),
      sessionId,
    });
    const hosts = new Set<string>(deps.allowedFetchHosts);
    try {
      hosts.add(new URL(route.endpoint).hostname.toLowerCase());
    } catch {
      // Route endpoints are validated at resolve time; ignore a parse failure.
    }
    return { modelRuntime: deps.modelRuntime, model: deps.model, allowedFetchHosts: [...hosts] };
  }
  if (route.provider === PI_CLAUDE_PROVIDER && isPiClaudeModel(route.model)) {
    const deps = await createPiClaudeSessionDeps({
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      ...(opts.anthropicBaseUrl !== undefined ? { anthropicBaseUrl: opts.anthropicBaseUrl } : {}),
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
      sessionId,
      model: route.model,
    });
    return { modelRuntime: deps.modelRuntime, model: deps.model, allowedFetchHosts: [...deps.allowedFetchHosts] };
  }
  if (route.provider === PI_GO_PROVIDER_ID && (route.model === PI_GO_MODEL_ID || isPiGoCandidateModel(route.model))) {
    const deps = await createPiGoSessionDeps({
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      ...(opts.readFile !== undefined ? { readFile: opts.readFile } : {}),
      sessionId,
      modelId: route.model,
    });
    const hosts = new Set<string>(deps.allowedFetchHosts);
    try {
      hosts.add(new URL(route.endpoint).hostname.toLowerCase());
    } catch {
      // Route endpoints are validated at resolve time; ignore a parse failure.
    }
    return { modelRuntime: deps.modelRuntime, model: deps.model, allowedFetchHosts: [...hosts] };
  }
  throw new Error(
    `refusing Pi request: no wired session for provider ${JSON.stringify(route.provider)} model ${JSON.stringify(route.model)}`
  );
}
