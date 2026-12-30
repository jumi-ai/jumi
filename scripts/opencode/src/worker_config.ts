import { GITHUB_ENV, loadForgeBind, overlaySecretsFromFile, SECRETS_DIR_ENV } from "./config.ts";
import type { ForgeKind } from "./forge.ts";
import { type HarnessMode, parseHarnessMode } from "./harness_mode.ts";
import { parseOpenCodeWellKnownUrl } from "./opencode_auth.ts";
import { validatePiStartupEnv } from "./pi_env.ts";
import { DEFAULT_VERIFY_ATTEMPTS, DEFAULT_VERIFY_TIMEOUT_MS } from "./repo_verify.ts";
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

export interface WorkerConfig {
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
  /** Expected `<forge-host>/<bot>` review identity. Unset signs/verifies under the documented default. */
  forgeIdentity?: string;
  followupIgnoreLogins: string[];
  trustedSenderLogins: string[];
  ignoreConflictsLabel: string;
  blockingQuestionAuthors: string[];
  automergeRepos: string[];
  /** Owners that must have a readable `<owner>/jumi-config` `.jumi.yml`. Unset means none. For a listed owner a missing file counts as unreadable and denies review and worker runs like any other unreadable file. */
  configRequiredOwners: string[];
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
  gradleSeedHome?: string;
  cacheDir?: string;
  queueConcurrency: number;
  maxOutputBytes: number;
  maxWebhookBytes: number;
  opencodeTimeoutMs: number;
  followupTimeoutMs: number;
  conflictTimeoutMs: number;
  /** Deployer maxima for repository timeouts. Unset, each maximum is the deployment timeout for that kind, so a repository can only shorten. */
  opencodeTimeoutMaxMs: number;
  followupTimeoutMaxMs: number;
  conflictTimeoutMaxMs: number;
  /** Deployer maximum for repository `setup` runs. Unset defaults to 10 minutes, so a repository can only shorten. */
  setupTimeoutMaxMs: number;
  /** Global verify kill switch. Unset defaults to on; `false` disables every verify run. */
  verifyEnabled: boolean;
  /** Deployer maximum for repository `verify` runs. Unset defaults to 10 minutes, so a repository can only shorten. */
  verifyTimeoutMaxMs: number;
  /** Deployer ceiling for repository `verify.attempts`. Unset defaults to 2 resumes. */
  verifyAttemptsMax: number;
  maxFollowupRounds: number;
  maxConflictRounds: number;
  databaseUrl?: string;
  leaseMs: number;
  maxJobAttempts: number;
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
  checkpointEnabled: boolean;
  checkpointIntervalMs: number;
  checkpointMaxAgeMs: number;
}

type Env = Record<string, string | undefined>;

function checkpointBit(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "n", "off"].includes(normalized)) return false;
  throw new Error(`Invalid boolean for JUMI_CHECKPOINT_ENABLED: ${value}`);
}

function automergeBit(value: string | undefined, fallback = true): boolean {
  if (value === undefined || value === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "n", "off"].includes(normalized)) return false;
  throw new Error(`Invalid boolean for JUMI_AUTOMERGE_ENABLED: ${value}`);
}

function verifyBit(value: string | undefined, fallback = true): boolean {
  if (value === undefined || value === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "n", "off"].includes(normalized)) return false;
  throw new Error(`Invalid boolean for JUMI_VERIFY_ENABLED: ${value}`);
}

function verifyTimeoutMaxMs(resolved: Env): number {
  const raw = resolved.JUMI_VERIFY_TIMEOUT_MAX_MS?.trim();
  if (!raw) return DEFAULT_VERIFY_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_VERIFY_TIMEOUT_MS;
  return parsed;
}

function verifyAttemptsMax(resolved: Env): number {
  const raw = resolved.JUMI_VERIFY_ATTEMPTS_MAX?.trim();
  if (!raw) return DEFAULT_VERIFY_ATTEMPTS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_VERIFY_ATTEMPTS;
  return parsed;
}

export function automergeDeprecationWarning(env: Record<string, string | undefined> = process.env): string | undefined {
  const raw = env.JUMI_AUTOMERGE_REPOS;
  if (raw !== undefined && raw.trim() !== "") {
    return (
      `JUMI_AUTOMERGE_REPOS is deprecated and will be removed in a later release: ` +
      `it still narrows auto-merge to the listed repositories, but unset it to let repositories opt in through .jumi.yml alone`
    );
  }
  return undefined;
}

function checkpointInterval(resolved: Env): number {
  const raw = resolved.JUMI_CHECKPOINT_INTERVAL_MS;
  if (raw === undefined || raw === "") return 300_000;
  if (raw.trim() === "0") return 0;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid positive integer for JUMI_CHECKPOINT_INTERVAL_MS: ${raw}`);
  }
  return parsed;
}

function checkpointMaxAge(resolved: Env): number {
  const raw = resolved.JUMI_CHECKPOINT_MAX_AGE_MS;
  if (raw === undefined || raw === "") return 7 * 24 * 60 * 60 * 1000;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid positive integer for JUMI_CHECKPOINT_MAX_AGE_MS: ${raw}`);
  }
  return parsed;
}

function checkpointFromEnv(
  resolved: Env
): Pick<WorkerConfig, "checkpointEnabled" | "checkpointIntervalMs" | "checkpointMaxAgeMs"> {
  const enabled = checkpointBit(resolved.JUMI_CHECKPOINT_ENABLED, true);
  const intervalMs = checkpointInterval(resolved);
  const maxAgeMs = checkpointMaxAge(resolved);
  if (!enabled || intervalMs === 0)
    return { checkpointEnabled: false, checkpointIntervalMs: intervalMs, checkpointMaxAgeMs: maxAgeMs };
  return { checkpointEnabled: true, checkpointIntervalMs: intervalMs, checkpointMaxAgeMs: maxAgeMs };
}

export function loadWorkerConfig(env: Env = process.env, opts: { requireWebhookSecret?: boolean } = {}): WorkerConfig {
  const resolved = overlaySecretsFromFile(env);
  // Owned by the image entrypoint (secrets tmpfs dir); read here so the
  // contract gate sees the optional key.
  void optionalEnv(resolved, SECRETS_DIR_ENV);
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
  // here so the contract gate sees the optional worker key. Runtime reads it
  // via `loadPiDeployment`; unset keeps workers unchanged.
  void optionalEnv(resolved, "JUMI_PI_SKILL_PACKS_FILE");
  // Mounted Sol bearer file (`src/pi_sol.ts`): must mount outside the Pi shell
  // sandbox readable roots. Read here so the contract gate sees the key.
  void optionalEnv(resolved, "CHATGPT_OSS_ACCESS_FILE");
  void csvEnv(resolved, "GITEA_DENIED_REPOS");
  void optionalEnv(resolved, "GITEA_SAME_REPO_ONLY");
  void optionalEnv(resolved, "JUMI_SAME_REPO_ONLY");
  const opencodeTimeoutMs = intEnv(resolved, "OPENCODE_TIMEOUT_MS", 4 * 60 * 60 * 1000);
  const followupTimeoutMs = intEnv(resolved, "FOLLOWUP_TIMEOUT_MS", 60 * 60 * 1000);
  const conflictTimeoutMs = intEnv(resolved, "CONFLICT_TIMEOUT_MS", 60 * 60 * 1000);
  const setupTimeoutMaxMs = intEnv(resolved, "SETUP_TIMEOUT_MAX_MS", 10 * 60 * 1000);
  const rawMaxModelRuns = optionalEnv(resolved, "MAX_MODEL_RUNS_PER_24H");
  const maxModelRunsPer24h =
    rawMaxModelRuns === undefined ? undefined : parsePositiveIntValue("MAX_MODEL_RUNS_PER_24H", rawMaxModelRuns);
  const rawMaxOpenPrs = optionalEnv(resolved, "MAX_OPEN_PRS_PER_REPO");
  const maxOpenPrsPerRepo =
    rawMaxOpenPrs === undefined ? undefined : parseNonNegativeIntValue("MAX_OPEN_PRS_PER_REPO", rawMaxOpenPrs);
  const rawMaxNewIssues = optionalEnv(resolved, "MAX_NEW_ISSUES_PER_DAY");
  const maxNewIssuesPerDay =
    rawMaxNewIssues === undefined ? undefined : parseNonNegativeIntValue("MAX_NEW_ISSUES_PER_DAY", rawMaxNewIssues);
  const rawMaxApiKeyUsd = optionalEnv(resolved, "MAX_API_KEY_USD_PER_MONTH");
  const maxApiKeyUsdPerMonth =
    rawMaxApiKeyUsd === undefined ? undefined : parsePositiveNumberValue("MAX_API_KEY_USD_PER_MONTH", rawMaxApiKeyUsd);
  const quotaLimits = parseQuotaPercentLimits({
    fiveHour: optionalEnv(resolved, "MAX_QUOTA_PERCENT_5H"),
    weekly: optionalEnv(resolved, "MAX_QUOTA_PERCENT_WEEKLY"),
  });
  const fromEnv = {
    model: optionalEnv(resolved, "OPENCODE_MODEL", "openai/gpt-5.5") ?? "openai/gpt-5.5",
    variant: optionalEnv(resolved, "OPENCODE_VARIANT"),
    fallbackModel: optionalEnv(resolved, "OPENCODE_FALLBACK_MODEL"),
    fallbackVariant: optionalEnv(resolved, "OPENCODE_FALLBACK_VARIANT"),
  };
  const forgeBind = loadForgeBind(resolved, { requireWebhookSecret: opts.requireWebhookSecret ?? true });
  const runnersFile = optionalEnv(resolved, "JUMI_RUNNERS_FILE");
  const runnersCatalog = loadRunnersCatalog(runnersFile, fromEnv, forgeBind.forge);
  // Pi startup fails here naming the cause; legacy mode never reads the file.
  const harnessMode = parseHarnessMode(optionalEnv(resolved, "JUMI_HARNESS_MODE"));
  if (harnessMode === "pi") validatePiStartupEnv(resolved);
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
    automergeEnabled: automergeBit(resolved.JUMI_AUTOMERGE_ENABLED, true),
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
    gradleSeedHome: optionalEnv(resolved, "GRADLE_SEED_HOME"),
    cacheDir: optionalEnv(resolved, "JUMI_CACHE_DIR"),
    queueConcurrency: intEnv(resolved, "QUEUE_CONCURRENCY", 1),
    maxOutputBytes: intEnv(resolved, "MAX_OUTPUT_BYTES", 80_000),
    maxWebhookBytes: intEnv(resolved, "MAX_WEBHOOK_BYTES", 1_048_576),
    opencodeTimeoutMs,
    followupTimeoutMs,
    conflictTimeoutMs,
    opencodeTimeoutMaxMs: intEnv(resolved, "OPENCODE_TIMEOUT_MAX_MS", opencodeTimeoutMs),
    followupTimeoutMaxMs: intEnv(resolved, "FOLLOWUP_TIMEOUT_MAX_MS", followupTimeoutMs),
    conflictTimeoutMaxMs: intEnv(resolved, "CONFLICT_TIMEOUT_MAX_MS", conflictTimeoutMs),
    setupTimeoutMaxMs,
    verifyEnabled: verifyBit(resolved.JUMI_VERIFY_ENABLED, true),
    verifyTimeoutMaxMs: verifyTimeoutMaxMs(resolved),
    verifyAttemptsMax: verifyAttemptsMax(resolved),
    maxFollowupRounds: intEnv(resolved, "MAX_FOLLOWUP_ROUNDS", 3),
    maxConflictRounds: intEnv(resolved, "MAX_CONFLICT_ROUNDS", 3),
    databaseUrl: optionalEnv(resolved, "DATABASE_URL"),
    leaseMs: intEnv(resolved, "LEASE_MS", opencodeTimeoutMs + 10 * 60 * 1000),
    maxJobAttempts: intEnv(resolved, "MAX_JOB_ATTEMPTS", 2),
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
    ...checkpointFromEnv(resolved),
  };
}
