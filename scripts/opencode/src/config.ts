import { readFileSync, unlinkSync } from "node:fs";
import { type ForgeKind, parseForge } from "./forge.ts";
import { type HarnessMode, parseHarnessMode } from "./harness_mode.ts";
import { parseOpenCodeWellKnownUrl } from "./opencode_auth.ts";
import { validatePiStartupEnv } from "./pi_env.ts";
import {
  type IndependentReviewConfig,
  loadRunnersCatalog,
  modelsFromCatalog,
  type RunnerConfig,
  type RunnerSelectionMode,
  resolveRunnerCooldownConfig,
  resolveRunnerSelection,
} from "./runners.ts";
import { searxngUrlFromEnv } from "./searxng.ts";
import { parseQuotaPercentLimits } from "./subscription_quota.ts";
import {
  csvEnv,
  intEnv,
  optionalEnv,
  parseNonNegativeIntValue,
  parsePositiveIntValue,
  parsePositiveNumberValue,
} from "./util/env.ts";

type JumiRole = "router" | "engine";

export interface ServiceConfig {
  host: string;
  port: number;
  forge: ForgeKind;
  giteaUrl: string;
  giteaToken: string;
  webhookSecret: string;
  githubWebhookSecret?: string;
  webhookAuthToken?: string;
  allowedOrgs: string[];
  allowedRepos: string[];
  /** Optional deployment-owned exact owner/repo deny list (`GITEA_DENIED_REPOS`). Empty is the default. */
  deniedRepos: string[];
  /** Opt-in same-repo-only PR policy (`GITEA_SAME_REPO_ONLY` or `JUMI_SAME_REPO_ONLY`). Unset is false. */
  sameRepoOnly: boolean;
  githubAppId?: string;
  githubAppPrivateKey?: string;
  githubAppInstallationId?: string;
  botUsername: string;
  followupIgnoreLogins: string[];
  trustedSenderLogins: string[];
  ignoreConflictsLabel: string;
  blockingQuestionAuthors: string[];
  automergeRepos: string[];
  /** Owners that must have a readable `<owner>/jumi-config` `.jumi.yml`. Unset means none. For a listed owner a missing file counts as unreadable and denies review and worker runs like any other unreadable file. */
  configRequiredOwners: string[];
  /** Optional override for the signed review-meta forge identity. Unset derives `host/bot` from the forge URL. */
  forgeIdentity?: string;
  /** Global auto-merge kill switch. Unset defaults to on; `false` disables every schedule. */
  automergeEnabled: boolean;
  model: string;
  variant?: string;
  fallbackModel?: string;
  fallbackVariant?: string;
  runners: Record<string, RunnerConfig>;
  chain: string[];
  independentReview?: IndependentReviewConfig;
  runnerSelection: RunnerSelectionMode;
  runnerCooldown: import("./runner_cooldown.ts").RunnerCooldownConfig;
  opencodeConfig?: string;
  opencodeWellKnownUrl?: string;
  opencodeWellKnownKey: string;
  opencodeWellKnownToken: string;
  codexAuthFile?: string;
  /** Deployer's SearXNG base URL, or undefined when search stays native/absent. */
  searxngUrl?: string;
  home: string;
  workdir: string;
  queueConcurrency: number;
  maxFiles: number;
  maxPatchBytes: number;
  /** Deployer maxima for the review size budget. Unset each defaults to the deployment value, so a repository can only lower the budget. */
  maxFilesMax: number;
  maxPatchBytesMax: number;
  maxOutputBytes: number;
  maxWebhookBytes: number;
  opencodeTimeoutMs: number;
  /** Deployer maximum for the review timeout. Unset defaults to `opencodeTimeoutMs`, so a repository can only shorten. */
  opencodeTimeoutMaxMs: number;
  /** Deployer maximum for repository `setup` runs. Unset defaults to 10 minutes, so a repository can only shorten. */
  setupTimeoutMaxMs: number;
  role: JumiRole;
  databaseUrl?: string;
  leaseMs: number;
  maxJobAttempts: number;
  maxFollowupRounds: number;
  maxIncompleteRetries: number;
  /** Optional rolling 24h model-run cap (`MAX_MODEL_RUNS_PER_24H`). Unset means no limit. */
  maxModelRunsPer24h?: number;
  /** Optional deployment ceiling on open Jumi PRs per repository (`MAX_OPEN_PRS_PER_REPO`). */
  maxOpenPrsPerRepo?: number;
  /** Optional deployment ceiling on new issue starts per repository per day (`MAX_NEW_ISSUES_PER_DAY`). */
  maxNewIssuesPerDay?: number;
  /** Optional monthly USD cap for legacy Claude API-key runners (`MAX_API_KEY_USD_PER_MONTH`). Unset means no cap. */
  maxApiKeyUsdPerMonth?: number;
  /** Optional subscription quota rest percentage for the 5h window (`MAX_QUOTA_PERCENT_5H`). Unset means no limit. */
  maxQuotaPercent5h?: number;
  /** Optional subscription quota rest percentage for the weekly window (`MAX_QUOTA_PERCENT_WEEKLY`). Unset means no limit. */
  maxQuotaPercentWeekly?: number;
  /** Deployment-only harness selector. Unset is legacy; never inferred from forge or repo settings. */
  harnessMode?: HarnessMode;
  phoenixOtlpEndpoint?: string;
  boardPeerUrl?: string;
  boardPeerToken?: string;
  boardMcpToken?: string;
  boardMcpKickToken?: string;
}

type Env = Record<string, string | undefined>;

export const SECRET_ENV_KEYS = [
  "GITEA_BOT_TOKEN",
  "GITEA_WEBHOOK_SECRET",
  "GITEA_WEBHOOK_AUTH_TOKEN",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_WEBHOOK_SECRET",
  "BOARD_PEER_TOKEN",
  "BOARD_MCP_TOKEN",
  "BOARD_MCP_KICK_TOKEN",
] as const;
export const SECRETS_FILE_ENV = "JUMI_SECRETS_FILE";
export const SECRETS_DIR_ENV = "JUMI_SECRETS_DIR";

/** Drop forge secrets from the libc environment. Does not rewrite /proc/pid/environ. */
export function scrubSecretEnv(env: Env = process.env): void {
  for (const key of SECRET_ENV_KEYS) {
    delete env[key];
  }
}

/** Read forge secrets from JUMI_SECRETS_FILE once (unlinking it) and merge them into a copy of env. */
export function overlaySecretsFromFile(env: Env): Env {
  const path = env[SECRETS_FILE_ENV];
  if (!path) return env;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  try {
    unlinkSync(path);
  } catch {
    // Best-effort: the file is 0600 and lives on tmpfs.
  }
  const merged: Env = { ...env };
  for (const key of SECRET_ENV_KEYS) {
    const value = parsed[key];
    if (typeof value === "string" && value) merged[key] = value;
  }
  delete merged[SECRETS_FILE_ENV];
  return merged;
}

function requireEnv(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

const AUTOMERGE_ENABLED_ENV = "JUMI_AUTOMERGE_ENABLED";

function parseAutomergeEnabled(value: string | undefined): boolean {
  if (value === undefined || value === "") return true;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "n", "off"].includes(normalized)) return false;
  throw new Error(`Invalid boolean for ${AUTOMERGE_ENABLED_ENV}: ${value}`);
}

export function automergeDeprecationWarning(env: Env = process.env): string | undefined {
  const raw = env.JUMI_AUTOMERGE_REPOS;
  if (raw !== undefined && raw.trim() !== "") {
    return (
      `JUMI_AUTOMERGE_REPOS is deprecated and will be removed in a later release: ` +
      `it still narrows auto-merge to the listed repositories, but unset it to let repositories opt in through .jumi.yml alone`
    );
  }
  return undefined;
}

function normalizeUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;

function requirePem(env: Env, name: string): string {
  const raw = requireEnv(env, name);
  const pem = raw.includes("\n") ? raw : raw.replace(/\\n/g, "\n");
  if (!PEM_BEGIN.test(pem) || !PEM_END.test(pem)) {
    throw new Error(`Invalid PEM for ${name}`);
  }
  return pem;
}

export type ForgeBind = {
  forge: ForgeKind;
  giteaUrl: string;
  giteaToken: string;
  webhookSecret: string;
  webhookAuthToken?: string;
  allowedOrgs: string[];
  allowedRepos: string[];
  deniedRepos: string[];
  sameRepoOnly: boolean;
  githubAppId?: string;
  githubAppPrivateKey?: string;
  githubAppInstallationId?: string;
};

export const GITHUB_ENV = {
  appId: "GITHUB_APP_ID",
  appPrivateKey: "GITHUB_APP_PRIVATE_KEY",
  appInstallationId: "GITHUB_APP_INSTALLATION_ID",
  webhookSecret: "GITHUB_WEBHOOK_SECRET",
  url: "FORGE_URL",
  allowedOrgs: "GITHUB_ALLOWED_ORGS",
  allowedRepos: "GITHUB_ALLOWED_REPOS",
} as const;

function parseSameRepoOnlyFlag(env: Env): boolean {
  const gitea = env.GITEA_SAME_REPO_ONLY;
  if (gitea !== undefined && gitea !== "") {
    const normalized = gitea.trim().toLowerCase();
    if (["1", "true", "yes", "y", "on"].includes(normalized)) return true;
  }
  const jumi = env.JUMI_SAME_REPO_ONLY;
  if (jumi !== undefined && jumi !== "") {
    const normalized = jumi.trim().toLowerCase();
    if (["1", "true", "yes", "y", "on"].includes(normalized)) return true;
  }
  return false;
}

function parseGiteaDeniedRepos(value: string | undefined): string[] {
  if (!value) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of value.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const segments = trimmed.split("/");
    if (segments.length !== 2) continue;
    const owner = (segments[0] ?? "").trim();
    const repo = (segments[1] ?? "").trim();
    if (!owner || !repo) continue;
    if (/\s/.test(owner) || /\s/.test(repo)) continue;
    const canonical = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return out;
}

export function loadForgeBind(env: Env, opts: { requireWebhookSecret: boolean }): ForgeBind {
  const forge = parseForge(env.FORGE);
  if (forge === "github") {
    const githubAppId = requireEnv(env, GITHUB_ENV.appId);
    const githubAppPrivateKey = requirePem(env, GITHUB_ENV.appPrivateKey);
    const githubAppInstallationId = optionalEnv(env, GITHUB_ENV.appInstallationId);
    const webhookSecret = opts.requireWebhookSecret
      ? requireEnv(env, GITHUB_ENV.webhookSecret)
      : (env[GITHUB_ENV.webhookSecret] ?? "");
    const giteaUrl = normalizeUrl(requireEnv(env, GITHUB_ENV.url));
    requireEnv(env, GITHUB_ENV.allowedOrgs);
    return {
      forge,
      giteaUrl,
      giteaToken: "",
      webhookSecret,
      allowedOrgs: csvEnv(env, GITHUB_ENV.allowedOrgs),
      allowedRepos: csvEnv(env, GITHUB_ENV.allowedRepos),
      deniedRepos: [],
      sameRepoOnly: false,
      githubAppId,
      githubAppPrivateKey,
      githubAppInstallationId,
    };
  }
  return {
    forge,
    giteaUrl: normalizeUrl(requireEnv(env, "GITEA_URL")),
    giteaToken: requireEnv(env, "GITEA_BOT_TOKEN"),
    webhookSecret: opts.requireWebhookSecret
      ? requireEnv(env, "GITEA_WEBHOOK_SECRET")
      : (env.GITEA_WEBHOOK_SECRET ?? ""),
    webhookAuthToken: optionalEnv(env, "GITEA_WEBHOOK_AUTH_TOKEN"),
    allowedOrgs: csvEnv(env, "GITEA_ALLOWED_ORGS", ["kirmanak"]),
    allowedRepos: csvEnv(env, "GITEA_ALLOWED_REPOS"),
    deniedRepos: parseGiteaDeniedRepos(env.GITEA_DENIED_REPOS),
    sameRepoOnly: parseSameRepoOnlyFlag(env),
  };
}

function parseJumiRole(value: string | undefined): JumiRole {
  if (value === "router" || value === "engine") return value;
  if (!value) throw new Error("Missing required environment variable: JUMI_ROLE");
  throw new Error(`Invalid JUMI_ROLE: ${value}`);
}

const MAX_FOLLOWUP_ROUNDS_ENV = "MAX_FOLLOWUP_ROUNDS";
const MAX_INCOMPLETE_RETRIES_ENV = "MAX_INCOMPLETE_RETRIES";
const MAX_MODEL_RUNS_PER_24H_ENV = "MAX_MODEL_RUNS_PER_24H";
const MAX_OPEN_PRS_PER_REPO_ENV = "MAX_OPEN_PRS_PER_REPO";
const MAX_NEW_ISSUES_PER_DAY_ENV = "MAX_NEW_ISSUES_PER_DAY";

export function loadConfig(env: Env = process.env): ServiceConfig {
  const resolved = overlaySecretsFromFile(env);
  const role = parseJumiRole(requireEnv(resolved, "JUMI_ROLE"));
  // Owned by the image entrypoint (secrets tmpfs dir); read here so the
  // contract gate sees the optional key.
  void optionalEnv(resolved, SECRETS_DIR_ENV);
  // Read by the review sandbox gate (`src/review_sandbox.ts`); referenced
  // here so the contract gate sees the optional key.
  void optionalEnv(resolved, "JUMI_ALLOW_UNSANDBOXED_REVIEWS");
  // Deployment-owned identity and tracing knobs, plus the deployer-only
  // Searxng endpoint; read here so the contract gate sees the optional keys.
  // Runtime reads them via process.env. Unset or blank searxng means
  // "not configured".
  void optionalEnv(resolved, "JUMI_GIT_NAME");
  void optionalEnv(resolved, "JUMI_GIT_EMAIL");
  void optionalEnv(resolved, "PHOENIX_PUBLIC_HOST");
  void optionalEnv(resolved, "JUMI_SEARXNG_URL");
  // Deployment-owned Pi route allowlist (`src/pi_profiles.ts`); read here
  // so the contract gate sees the optional key. Unset or blank means all Pi
  // routes stay off; runtime reads it via `piAllowedRoutesFromEnv`.
  void optionalEnv(resolved, "JUMI_PI_ALLOWED_ROUTES");
  // Deployment-owned Pi profile catalog file (`src/pi_env.ts`); read here so
  // the contract gate sees the optional key. Never read in legacy mode.
  void optionalEnv(resolved, "JUMI_PI_PROFILES_FILE");
  void optionalEnv(resolved, "JUMI_PI_WRITER_REVIEW_ROUTING");
  // Deployment-owned Pi skill-pack catalog (`src/pi_skill_packs.ts`); read
  // here so the contract gate sees the optional key for reviewer, worker, and
  // one-shot job env. Runtime reads it via `loadPiDeployment`; unset keeps
  // reviews and workers unchanged.
  void optionalEnv(resolved, "JUMI_PI_SKILL_PACKS_FILE");
  // Mounted Sol bearer file (`src/pi_sol.ts`): the published Secret must mount
  // outside the Pi shell sandbox readable roots. Read here so the contract
  // gate sees the optional key; the sandbox check runs at Pi session startup.
  void optionalEnv(resolved, "CHATGPT_OSS_ACCESS_FILE");
  // Role Job template files (`src/role_harness.ts`): the router reads each
  // role's GitOps-mounted template independently to select that role's Pi
  // gates in split deployments. Read here so the contract gate sees the
  // gitops keys; unset keeps single-process behavior (router `harnessMode`
  // fallback).
  void optionalEnv(resolved, "CONTROL_ENGINE_JOB_TEMPLATE_FILE");
  void optionalEnv(resolved, "CONTROL_WORKER_JOB_TEMPLATE_FILE");
  void csvEnv(resolved, "GITEA_DENIED_REPOS");
  void optionalEnv(resolved, "GITEA_SAME_REPO_ONLY");
  void optionalEnv(resolved, "JUMI_SAME_REPO_ONLY");
  const opencodeTimeoutMs = intEnv(resolved, "OPENCODE_TIMEOUT_MS", 15 * 60 * 1000);
  const opencodeTimeoutMaxMs = intEnv(resolved, "OPENCODE_TIMEOUT_MAX_MS", opencodeTimeoutMs);
  const setupTimeoutMaxMs = intEnv(resolved, "SETUP_TIMEOUT_MAX_MS", 10 * 60 * 1000);
  // Deployment-only harness selector is validated below: pi mode needs the
  // profiles file, a non-empty allowlist, and only wired routes, and fails
  // process start naming the cause. Legacy mode never reads the file.
  const harnessMode = parseHarnessMode(optionalEnv(resolved, "JUMI_HARNESS_MODE"));
  if (harnessMode === "pi") validatePiStartupEnv(resolved);
  const maxFiles = intEnv(resolved, "MAX_FILES", 100);
  const maxPatchBytes = intEnv(resolved, "MAX_PATCH_BYTES", 500_000);
  const maxFilesMax = intEnv(resolved, "MAX_FILES_MAX", maxFiles);
  const maxPatchBytesMax = intEnv(resolved, "MAX_PATCH_BYTES_MAX", maxPatchBytes);
  const rawMaxModelRuns = optionalEnv(resolved, MAX_MODEL_RUNS_PER_24H_ENV);
  const maxModelRunsPer24h =
    rawMaxModelRuns === undefined ? undefined : parsePositiveIntValue(MAX_MODEL_RUNS_PER_24H_ENV, rawMaxModelRuns);
  const rawMaxOpenPrs = optionalEnv(resolved, MAX_OPEN_PRS_PER_REPO_ENV);
  const maxOpenPrsPerRepo =
    rawMaxOpenPrs === undefined ? undefined : parseNonNegativeIntValue(MAX_OPEN_PRS_PER_REPO_ENV, rawMaxOpenPrs);
  const rawMaxNewIssues = optionalEnv(resolved, MAX_NEW_ISSUES_PER_DAY_ENV);
  const maxNewIssuesPerDay =
    rawMaxNewIssues === undefined ? undefined : parseNonNegativeIntValue(MAX_NEW_ISSUES_PER_DAY_ENV, rawMaxNewIssues);
  const rawMaxApiKeyUsd = optionalEnv(resolved, "MAX_API_KEY_USD_PER_MONTH");
  const maxApiKeyUsdPerMonth =
    rawMaxApiKeyUsd === undefined ? undefined : parsePositiveNumberValue("MAX_API_KEY_USD_PER_MONTH", rawMaxApiKeyUsd);
  const quotaLimits = parseQuotaPercentLimits({
    fiveHour: optionalEnv(resolved, "MAX_QUOTA_PERCENT_5H"),
    weekly: optionalEnv(resolved, "MAX_QUOTA_PERCENT_WEEKLY"),
  });
  const forgeBind = loadForgeBind(resolved, { requireWebhookSecret: role !== "engine" });
  const fromEnv = {
    model: optionalEnv(resolved, "OPENCODE_MODEL", "openai/gpt-5.5") ?? "openai/gpt-5.5",
    variant: optionalEnv(resolved, "OPENCODE_VARIANT"),
    fallbackModel: optionalEnv(resolved, "OPENCODE_FALLBACK_MODEL"),
    fallbackVariant: optionalEnv(resolved, "OPENCODE_FALLBACK_VARIANT"),
  };
  const runnersFile = optionalEnv(resolved, "JUMI_RUNNERS_FILE");
  const runnersCatalog = loadRunnersCatalog(runnersFile, fromEnv, forgeBind.forge);
  return {
    host: optionalEnv(resolved, "HOST", "0.0.0.0") ?? "0.0.0.0",
    port: intEnv(resolved, "PORT", 3000),
    ...forgeBind,
    githubWebhookSecret: resolved[GITHUB_ENV.webhookSecret] || undefined,
    botUsername: optionalEnv(resolved, "BOT_USERNAME", "jumi") ?? "jumi",
    forgeIdentity: optionalEnv(resolved, "JUMI_FORGE_IDENTITY"),
    followupIgnoreLogins: csvEnv(resolved, "FOLLOWUP_IGNORE_LOGINS"),
    trustedSenderLogins: csvEnv(resolved, "TRUSTED_SENDER_LOGINS"),
    ignoreConflictsLabel: optionalEnv(resolved, "IGNORE_CONFLICTS_LABEL", "ignore-conflicts") ?? "ignore-conflicts",
    blockingQuestionAuthors: csvEnv(resolved, "REVIEW_BLOCKING_QUESTION_AUTHORS"),
    automergeRepos: csvEnv(resolved, "JUMI_AUTOMERGE_REPOS"),
    configRequiredOwners: csvEnv(resolved, "JUMI_CONFIG_REQUIRED_OWNERS"),
    automergeEnabled: parseAutomergeEnabled(optionalEnv(resolved, AUTOMERGE_ENABLED_ENV)),
    ...(runnersFile ? modelsFromCatalog(runnersCatalog) : fromEnv),
    runners: runnersCatalog.runners,
    chain: runnersCatalog.chain,
    ...(runnersCatalog.independentReview ? { independentReview: runnersCatalog.independentReview } : {}),
    runnerSelection: resolveRunnerSelection(runnersCatalog),
    runnerCooldown: resolveRunnerCooldownConfig(runnersCatalog),
    opencodeConfig: optionalEnv(resolved, "OPENCODE_CONFIG"),
    opencodeWellKnownUrl: parseOpenCodeWellKnownUrl(resolved.OPENCODE_WELLKNOWN_URL),
    opencodeWellKnownKey:
      optionalEnv(resolved, "OPENCODE_WELLKNOWN_KEY", "OPENCODE_WELLKNOWN_TOKEN") ?? "OPENCODE_WELLKNOWN_TOKEN",
    opencodeWellKnownToken: optionalEnv(resolved, "OPENCODE_WELLKNOWN_TOKEN", "unused") ?? "unused",
    codexAuthFile: optionalEnv(resolved, "CODEX_AUTH_FILE"),
    // Validated here so a non-`http(s)` value fails process start naming the
    // variable; spawns read the same value from the environment.
    searxngUrl: searxngUrlFromEnv(resolved),
    home: optionalEnv(resolved, "HOME", "/data") ?? "/data",
    workdir: optionalEnv(resolved, "WORKDIR", "/work") ?? "/work",
    queueConcurrency: intEnv(resolved, "QUEUE_CONCURRENCY", 1),
    maxFiles,
    maxPatchBytes,
    maxFilesMax,
    maxPatchBytesMax,
    maxOutputBytes: intEnv(resolved, "MAX_OUTPUT_BYTES", 80_000),
    maxWebhookBytes: intEnv(resolved, "MAX_WEBHOOK_BYTES", 1_048_576),
    opencodeTimeoutMs,
    opencodeTimeoutMaxMs,
    setupTimeoutMaxMs,
    role,
    databaseUrl: requireEnv(resolved, "DATABASE_URL"),
    leaseMs: intEnv(resolved, "LEASE_MS", opencodeTimeoutMs + 10 * 60 * 1000),
    maxJobAttempts: intEnv(resolved, "MAX_JOB_ATTEMPTS", 2),
    maxFollowupRounds: intEnv(resolved, MAX_FOLLOWUP_ROUNDS_ENV, 3),
    maxIncompleteRetries: intEnv(resolved, MAX_INCOMPLETE_RETRIES_ENV, 2),
    ...(maxModelRunsPer24h !== undefined ? { maxModelRunsPer24h } : {}),
    ...(maxOpenPrsPerRepo !== undefined ? { maxOpenPrsPerRepo } : {}),
    ...(maxNewIssuesPerDay !== undefined ? { maxNewIssuesPerDay } : {}),
    ...(maxApiKeyUsdPerMonth !== undefined ? { maxApiKeyUsdPerMonth } : {}),
    ...(quotaLimits.fiveHour !== undefined ? { maxQuotaPercent5h: quotaLimits.fiveHour } : {}),
    ...(quotaLimits.weekly !== undefined ? { maxQuotaPercentWeekly: quotaLimits.weekly } : {}),
    // Deployment-only harness selector: unset is legacy, invalid fails startup.
    // Never inferred from forge, never from repository settings. Pi startup was
    // validated above (`validatePiStartupEnv` fails pi start naming the cause).
    harnessMode,
    phoenixOtlpEndpoint: optionalEnv(resolved, "PHOENIX_OTLP_ENDPOINT"),
    boardPeerUrl: optionalEnv(resolved, "BOARD_PEER_URL"),
    boardPeerToken: optionalEnv(resolved, "BOARD_PEER_TOKEN"),
    boardMcpToken: optionalEnv(resolved, "BOARD_MCP_TOKEN"),
    boardMcpKickToken: optionalEnv(resolved, "BOARD_MCP_KICK_TOKEN"),
  };
}
