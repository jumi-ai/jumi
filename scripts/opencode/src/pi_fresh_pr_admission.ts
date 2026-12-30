/**
 * Fresh GitHub Pi issue-admission check (jumi#1409).
 *
 * A leased first-implementation (`implement`) wake may run with no PR
 * coordinates (batch-style wake), so before any checkout, setup, or
 * inference the worker tick reads the target repository's current open
 * PRs at this instance's point in time and suppresses the fresh run when
 * a PR already works on the issue. Suppression settles only this issue
 * job as skipped; it never writes to the PR, starts corrective/conflict
 * work, enqueues review, or touches rounds, holds, or latches.
 *
 * Matching follows Jumi's existing rules:
 * - Working PRs: the eligible open, unmerged, same-repository,
 *   non-draft/non-WIP identity (`isInScopeJumiPR`) with the exact
 *   working-issue resolution (canonical/configured issue branch first,
 *   then visible closing text, then non-closing `Refs #N`). A canonical
 *   branch therefore identifies a maintainer's manual PR too.
 * - Other open PRs (forks, drafts, non-Jumi authors): suppression needs
 *   a positive identification of this issue from the repository-qualified
 *   forge closing relationship (`listClosingIssues` on the target
 *   repository's PR) or from the existing visible closing-keyword rule.
 *   A fork branch name, bare mention, similar title, quoted/code text,
 *   or a foreign `Refs` alone never suppresses.
 *
 * A stored PR/head on the wake is only a lookup hint: the scan confirms
 * the live PR's identity and uses its live head, so a closed, moved, or
 * unrelated hint never rules out another open match and a stale SHA
 * never disqualifies a still-matching PR.
 *
 * Only a complete bounded read with no qualifying match admits ordinary
 * implementation. Missing decisive fields, a truncated/partial list, a
 * returned failure, an exception, or a failed forge closing lookup
 * leaves the decision unknown: no implementation starts, and the caller
 * retries the same row on the bounded ladder below (`PiFreshPrLookupError`
 * requeues; exhaustion saves the distinguishable lookup reason and
 * throws it plainly so the tick's generic failure publication settles
 * the row `failed`). GitHub rate limits and aborts pass through
 * unwrapped to their existing tick policies. A recorded publication
 * (persisted result, a provenance intent that already recorded its PR
 * target, or the durable #1395 first-PR publication record in a
 * post-push phase when the store exposes one) keeps priority: fresh
 * admission stands aside and the existing recovery owns the outcome.
 *
 * The Pi owner gate keeps its pre-check priority over all of this: the
 * worker-tick entry supplies an owner-denial probe that runs before
 * any other check, and a denial admits so `runPiWorkerJob`'s existing
 * gate settles the skip with its single denial note naming the owner
 * file. Owner-file failures surfacing through the branch-prefix
 * settings read (an owner-named invalid load, or a tagged owner-file
 * unreadable throw) likewise stand aside to that same gate instead of
 * entering the lookup ladder; only the repository file's own
 * unreadable/invalid states stay unknown here. Forge closing lookups
 * for the many PRs the local rules cannot decide are batched when the
 * forge offers it (one bounded request per chunk) and otherwise fall
 * back to per-PR calls bounded by the same scanned-list bound — a
 * per-PR cap below the list size would fail every fresh run in a
 * repository with more unrelated open PRs than the cap.
 */

import { sanitizeDependencyReadReason } from "./dependency_read_errors.ts";
import {
  extractWorkingIssueNumber,
  isInScopeJumiPR,
  isJumiPrIdentity,
  pullRequestClosesIssue,
} from "./gitea_issues.ts";
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";
import { publishFailureWithRecovery, requeueInfraAfterFailure } from "./infra_reconcile.ts";
import { releaseIssueWorkOnLimitWait } from "./issue_work_admission.ts";
import { type OwnerDenialGate, type OwnerRequiredOwners, resolveOwnerWorkerDenial } from "./owner_denial.ts";
import {
  BoundedPiRetryError,
  boundedPiRetryConfig,
  decideBoundedRetry,
  isBoundedRetryMarker,
} from "./pi_bounded_retry.ts";
import { effectivePiRetryError } from "./pi_pool_hold.ts";
import type { IssueApi, Pull } from "./ports.ts";
import type { IntentRecord } from "./provenance.ts";
import { conventionsFromLoad, isRepoUnreadableMergedLoad, loadSettingsSnapshot } from "./repo_settings.ts";
import { isOwnerFileUnreadableError } from "./repo_settings_owner.ts";
import {
  hasPersistedResult,
  PI_FRESH_PR_LOOKUP_PREFIX,
  type ReviewJobRecord,
  type ReviewJobStore,
} from "./review_jobs.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { publishWorkerFailureRow } from "./worker_failure_publish.ts";
import { abandonWorkerProvenance, rependWorkerProvenance } from "./worker_provenance.ts";

const PI_FRESH_PR_LOOKUP_LADDER = boundedPiRetryConfig(PI_FRESH_PR_LOOKUP_PREFIX);

export const PI_FRESH_PR_LOOKUP_MAX_ATTEMPTS = PI_FRESH_PR_LOOKUP_LADDER.maxAttempts;

const MAX_PULLS_SCANNED = 1_000;
const LOOKUP_DETAIL_MAX_CHARS = 500;

/**
 * Internal stand-aside signal: the branch-prefix settings read failed
 * on the owner file, so the Pi owner gate downstream must settle this
 * wake (its denial note names the owner file) instead of the lookup
 * ladder. Never escapes `runFreshGithubPiPrAdmission`.
 */
class FreshAdmissionStandAsideError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FreshAdmissionStandAsideError";
  }
}

function isPiFreshPrLookupMarker(error: string | null | undefined): boolean {
  return isBoundedRetryMarker(error, PI_FRESH_PR_LOOKUP_PREFIX);
}

export type PiFreshPrLookupDecision =
  | { action: "requeue"; count: number; firstHitAt: number; backoffMs: number; marker: string }
  | { action: "exhaust"; count: number };

export function decidePiFreshPrLookupRetry(
  prevError: string | null | undefined,
  nowMs: number
): PiFreshPrLookupDecision {
  const decision = decideBoundedRetry(PI_FRESH_PR_LOOKUP_LADDER, prevError, nowMs);
  return decision.action === "exhaust" ? { action: "exhaust", count: decision.count } : decision;
}

/**
 * Thrown when the open-PR lookup is unknown but the bounded ladder still
 * has budget. The worker tick requeues the same row with this marker (no
 * saved result, so the requeue is never blocked) and the next attempt
 * reads the PR list fresh. Never a role hold.
 */
export class PiFreshPrLookupError extends BoundedPiRetryError {
  constructor(message: string, decision: Extract<PiFreshPrLookupDecision, { action: "requeue" }>) {
    super("PiFreshPrLookupError", message, decision);
  }
}

export function isPiFreshPrLookupError(err: unknown): err is PiFreshPrLookupError {
  return err instanceof PiFreshPrLookupError;
}

export type FreshPiPrAdmission =
  { admitted: true } | { admitted: false; reason: string; prNumber: number; headSha: string };

type FreshPiPrAdmissionApi = Pick<IssueApi, "listOpenPulls"> & {
  listClosingIssues?: (owner: string, repo: string, index: number) => Promise<number[]>;
  listClosingIssuesForPulls?: (
    owner: string,
    repo: string,
    numbers: readonly number[]
  ) => Promise<Map<number, readonly number[]>>;
};

/**
 * Structural view of the #1395 durable first-PR publication store
 * (`pi_first_pr_publications`, keyed by forge/owner/repo/issue). It is
 * read structurally, never imported, so stores predating #1395 (which
 * do not expose it) simply never stand aside for it, while a store that
 * has merged #1395 is honoured before the open-PR scan.
 */
type FirstPrPublicationProbeStore = {
  get: (key: { forge: string; owner: string; repo: string; issueNumber: number }) => Promise<unknown>;
};

export interface FreshPiPrAdmissionArgs {
  owner: string;
  repo: string;
  issueNumber: number;
  botUsername: string;
  /** Stored PR number from the wake, if any. A hint only; see module doc. */
  hintPrNumber?: number;
  branchPrefix?: string;
  api: FreshPiPrAdmissionApi;
  log?: (message: string) => void;
  abortSignal?: AbortSignal;
  prevError?: string | null;
  nowMs?: () => number;
  publishSecrets?: readonly (string | undefined)[];
  /** True when the row already carries a persisted result (recovery owns it). */
  hasPersistedResult?: boolean;
  /**
   * Owner-denial probe (the Pi owner gate's default-branch state). Runs
   * before every other check; a denial admits so the gate downstream
   * settles the skip and its note. Absent on direct unit calls.
   */
  ownerDenial?: () => Promise<string | undefined>;
  /** Provenance intent reader for this job, when a store is available. */
  provenanceIntent?: () => Promise<IntentRecord | undefined>;
  /**
   * #1395 durable first-PR publication reader for this issue, when the
   * store exposes one. Resolves to the stored row (or undefined when no
   * record exists); a post-push or corrupt row stands the gate aside.
   */
  firstPrPublication?: () => Promise<unknown>;
  /** Configured issue-branch prefix reader (repo conventions). */
  loadBranchPrefix?: () => Promise<string | undefined>;
  /** Persists the terminal lookup failure before the plain throw. */
  saveLookupFailure?: (reason: string) => Promise<void>;
}

function boundedDetail(err: unknown): string {
  const text = errorMessage(err);
  return text.length <= LOOKUP_DETAIL_MAX_CHARS ? text : `${text.slice(0, LOOKUP_DETAIL_MAX_CHARS)}…`;
}

function abortReasonOf(signal: AbortSignal | undefined, fallback?: unknown): unknown {
  if (fallback !== undefined) return fallback;
  const reason = (signal as { reason?: unknown } | undefined)?.reason;
  return reason ?? new Error("aborted");
}

function isPassThroughError(err: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted) return true;
  if (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err)) return true;
  return isOwnerFileUnreadableError(err);
}

const FIRST_PR_POST_PUSH_PHASES = new Set(["push-attempted", "pushed", "create-claimed", "created"]);

/**
 * True when a #1395 publication row must own this wake before any fresh
 * admission: a corrupt/unreadable record (recovery settles it visibly),
 * or a post-push phase whose verified push/PR creation is already in
 * flight (persisted result and intent checks miss this window — the
 * implement intent keeps `prNumber: 0` until provenance is confirmed
 * after scheduling). `prepared` rows do not stand aside: recovery can
 * clear a proven pre-push record into fresh implementation, so those still
 * take the fresh scan first. A real stopped row (with bound evidence) is
 * permanent and does not fall through; a minimal structural `{phase:
 * "stopped"}` fixture still takes the fresh scan.
 */
function firstPrPublicationStandsAside(row: unknown): boolean {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  const value = row as Record<string, unknown>;
  if (value.corrupt === true) return true;
  const record = value.record;
  const phase =
    record && typeof record === "object" && !Array.isArray(record)
      ? (record as Record<string, unknown>).phase
      : typeof value.phase === "string"
        ? value.phase
        : undefined;
  if (typeof phase === "string") {
    if (FIRST_PR_POST_PUSH_PHASES.has(phase)) return true;
    // A real stopped row is permanent evidence (a confirmed push or a
    // competing branch) and must own its wake before fresh admission: the
    // minimal structural `{phase:"stopped"}` fixture still falls through.
    if (phase === "stopped") {
      const bound =
        record && typeof record === "object" && !Array.isArray(record) ? (record as Record<string, unknown>) : value;
      return typeof bound.verifiedSha === "string" && /^[0-9a-f]{6,}$/i.test(bound.verifiedSha);
    }
    return false;
  }
  return "record" in value || "corrupt" in value;
}

function validPrNumber(pr: Pull): number | undefined {
  return Number.isInteger(pr.number) && pr.number > 0 ? pr.number : undefined;
}

function liveHeadSha(pr: Pull): string | undefined {
  const sha = pr.head?.sha;
  return typeof sha === "string" && sha.trim() ? sha.trim() : undefined;
}

/** One open PR from the scan: local verdict first, forge closing second. */
interface FreshScanEntry {
  index: number;
  prNumber?: number;
  headSha?: string;
  localMatched: boolean;
  needsForgeClosing: boolean;
  forgeMatched: boolean;
}

function skipReasonFor(owner: string, repo: string, issueNumber: number, prNumber: number, headSha: string): string {
  const head = headSha.slice(0, 64);
  return `open PR #${prNumber} already works on ${owner}/${repo}#${issueNumber} (head ${head})`;
}

/**
 * Worker-tick entry point for fresh admission: applies the scope guard
 * (Pi, GitHub, first implementation, git-host issue) and derives the
 * row/store callbacks so `worker.ts` stays small. Out-of-scope jobs
 * admit without any forge read.
 */
export async function admitFreshGithubPiIssueJob(opts: {
  api: IssueApi;
  store: ReviewJobStore;
  row: ReviewJobRecord;
  leasedBy: string;
  job: IssueJob;
  kind: string;
  forge: string;
  isPi: boolean;
  strictMergeOnly: boolean;
  botUsername: string;
  /** `JUMI_CONFIG_REQUIRED_OWNERS` for the owner-gate probe (see `runPiWorkerJob` config). */
  configRequiredOwners?: OwnerRequiredOwners;
  /** Owner-gate context for the probe (mirrors the Pi worker config gate). */
  ownerGate?: OwnerDenialGate;
  giteaToken?: string;
  abortSignal?: AbortSignal;
  nowMs?: () => number;
  logger?: (message: string) => void;
}): Promise<FreshPiPrAdmission> {
  const { job } = opts;
  if (
    !opts.isPi ||
    opts.kind !== "implement" ||
    opts.forge !== "github" ||
    opts.strictMergeOnly ||
    job.tracker ||
    job.trackerId ||
    !Number.isInteger(job.issueNumber) ||
    job.issueNumber <= 0
  ) {
    return { admitted: true };
  }
  const { api, store, row, leasedBy } = opts;
  // #1395's durable publication store, when this store exposes it. Read
  // structurally (see FirstPrPublicationProbeStore): a store predating
  // #1395 has no such member and the gate simply never stands aside.
  const firstPrPublications = (store as unknown as { firstPrPublications?: Partial<FirstPrPublicationProbeStore> })
    .firstPrPublications;
  const admission = await runFreshGithubPiPrAdmission({
    owner: job.owner,
    repo: job.repo,
    issueNumber: job.issueNumber,
    botUsername: opts.botUsername,
    hintPrNumber: job.prNumber,
    api: api as FreshPiPrAdmissionApi,
    log: opts.logger,
    abortSignal: opts.abortSignal,
    prevError: row.error,
    nowMs: opts.nowMs,
    publishSecrets: [opts.giteaToken],
    hasPersistedResult: hasPersistedResult(row),
    // Owner gate first (see module doc): the probe mirrors
    // `runPiWorkerJob`'s gate so an invalid/unreadable/missing-required
    // owner file settles there, with its note, instead of here as a
    // lookup failure or a matching-PR skip.
    ownerDenial: () =>
      resolveOwnerWorkerDenial(
        api as never,
        job.owner,
        opts.logger ?? (() => undefined),
        opts.configRequiredOwners,
        opts.ownerGate
      ),
    provenanceIntent: store.provenance ? () => store.provenance.getIntent(row.id) : undefined,
    firstPrPublication:
      firstPrPublications && typeof firstPrPublications.get === "function"
        ? () =>
            firstPrPublications.get!({
              forge: "github",
              owner: job.owner,
              repo: job.repo,
              issueNumber: job.issueNumber,
            })
        : undefined,
    // Strict branch-prefix read: this gate fails closed, so a settings
    // read that threw (or an invalid/unreadable repository file whose
    // configured prefix is unknown) throws into the lookup ladder
    // instead of falling back to the default prefix. A missing file is a
    // conclusive read and yields the default through conventions.
    loadBranchPrefix: async () => {
      const snapshot = await loadSettingsSnapshot(api as never, job.owner, job.repo, job.defaultBranch ?? "", {
        rethrowRateLimit: true,
      });
      if (snapshot.state === "threw") {
        // An owner-file read error is the owner gate's state, not a PR
        // lookup failure: stand aside so that gate settles it.
        if (isOwnerFileUnreadableError(snapshot.error)) {
          throw new FreshAdmissionStandAsideError(
            `owner settings unreadable for ${job.owner}/${job.repo}: ${boundedDetail(snapshot.error)}`
          );
        }
        throw snapshot.error;
      }
      if (snapshot.state === "no-branch") return undefined;
      if (snapshot.load.state === "invalid") {
        // An owner-file-only invalid load (error starting with the
        // owner-file name) is likewise the owner gate's to settle.
        // A repository-file invalid also names the owner file in its
        // "default not applied" suffix, so it must not match here:
        // like a merged cross-file collision it leaves the prefix
        // unknown on the lookup ladder below.
        if (snapshot.load.error.startsWith('owner file ".jumi.yml"')) {
          throw new FreshAdmissionStandAsideError(
            `owner settings invalid for ${job.owner}/${job.repo}: ${snapshot.load.error}`
          );
        }
        throw new Error(
          `branch-prefix settings invalid for ${job.owner}/${job.repo}@${job.defaultBranch}: ${snapshot.load.error}`
        );
      }
      if (isRepoUnreadableMergedLoad(snapshot.load)) {
        throw new Error(
          `branch-prefix settings unreadable for ${job.owner}/${job.repo}@${job.defaultBranch}: repository settings file could not be read`
        );
      }
      return conventionsFromLoad(snapshot.load).branchPrefix;
    },
    saveLookupFailure: (reason) =>
      store.saveResult(row.id, leasedBy, { kind: "error", error: reason, harnessMode: "pi" }),
  });
  // A successful read resets the lookup ladder: clear the exact marker
  // from the leased row (fenced) so it cannot leak into the admitted
  // run's prevError or resume the old count on a later lease. A failed
  // clear (lease moved, result saved) leaves reclaim to settle it.
  const marker = row.error;
  if (admission.admitted && marker && isPiFreshPrLookupMarker(marker) && store.clearFreshPrLookupMarker) {
    try {
      if (await store.clearFreshPrLookupMarker(row.id, leasedBy, marker)) row.error = null;
    } catch (err) {
      opts.logger?.(`pi-fresh-pr-lookup marker clear failed for ${row.jobKey}: ${errorMessage(err)}`);
    }
  }
  return admission;
}

/**
 * Decide fresh Pi admission for one GitHub issue wake. Returns admitted
 * when the complete bounded read finds no qualifying PR (or a recorded
 * publication owns recovery), or the bounded skip reason when a live PR
 * already works on the issue. Throws `PiFreshPrLookupError` for an
 * unknown decision with retry budget left; on exhaustion it saves the
 * lookup failure (when a saver is given) and throws that reason plainly.
 * Rate limits and aborts pass through; an owner denial (supplied probe)
 * or an owner-settings stand-aside from the branch-prefix read admits
 * so the Pi owner gate downstream settles.
 */
export async function runFreshGithubPiPrAdmission(args: FreshPiPrAdmissionArgs): Promise<FreshPiPrAdmission> {
  const { owner, repo, issueNumber, api } = args;
  const secrets = args.publishSecrets ?? [];
  const nowMs = args.nowMs ?? Date.now;
  const throwIfAborted = (fallback?: unknown): void => {
    if (args.abortSignal?.aborted) throw abortReasonOf(args.abortSignal, fallback);
  };
  const unknown = async (detail: string): Promise<never> => {
    throwIfAborted();
    const decision = decidePiFreshPrLookupRetry(effectivePiRetryError(args.prevError) ?? null, nowMs());
    if (decision.action === "requeue") {
      const message = sanitizeDependencyReadReason(
        `failed to look up open PRs for ${owner}/${repo}#${issueNumber}: ${detail}; retry ${decision.count}/${PI_FRESH_PR_LOOKUP_MAX_ATTEMPTS} in ${decision.backoffMs}ms`,
        secrets
      );
      args.log?.(message);
      throw new PiFreshPrLookupError(message, decision);
    }
    const reason = sanitizeDependencyReadReason(
      `failed to look up open PRs for ${owner}/${repo}#${issueNumber} after ${decision.count} attempts: ${detail}`,
      secrets
    );
    args.log?.(reason);
    if (args.saveLookupFailure) await args.saveLookupFailure(reason);
    throw new Error(reason);
  };
  const classify = async (err: unknown): Promise<never> => {
    if (isPassThroughError(err, args.abortSignal)) throw err;
    return unknown(boundedDetail(err));
  };

  // Owner gate first: `runPiWorkerJob` checks it before anything else,
  // so a denied owner file must settle there (skip + single note naming
  // the file), never as a lookup-ladder failure from the settings read
  // below and never preempted by a matching open PR's skip reason.
  if (args.ownerDenial) {
    let denied: string | undefined;
    try {
      denied = await args.ownerDenial();
    } catch (err) {
      return classify(err);
    }
    throwIfAborted();
    if (denied) return { admitted: true };
  }

  // Recorded-publication recovery (jumi#1395) keeps priority: a persisted
  // result or an intent that already recorded its PR target is owned by
  // recovery, never re-decided as a fresh admission.
  if (args.hasPersistedResult) return { admitted: true };
  if (args.provenanceIntent) {
    let intent: IntentRecord | undefined;
    try {
      intent = await args.provenanceIntent();
    } catch (err) {
      return classify(err);
    }
    throwIfAborted();
    if (intent?.status === "confirmed") return { admitted: true };
    if (intent?.status === "pending" && intent.prNumber > 0) return { admitted: true };
  }
  // #1395's durable publication record keeps priority over the fresh
  // scan: neither bypass above fires while a post-push record exists
  // (the implement intent still carries prNumber 0 until recovery
  // confirms provenance), so matching the open PR here would settle
  // this row skipped and abandon the record recovery must resume. An
  // unreadable record is unknown, never an admission: it takes the
  // same bounded lookup ladder as a failed PR read.
  if (args.firstPrPublication) {
    let publication: unknown;
    try {
      publication = await args.firstPrPublication();
    } catch (err) {
      if (isPassThroughError(err, args.abortSignal)) throw err;
      return unknown(`first-PR publication record unreadable: ${boundedDetail(err)}`);
    }
    throwIfAborted();
    if (firstPrPublicationStandsAside(publication)) return { admitted: true };
  }

  let branchPrefix = args.branchPrefix;
  if (args.loadBranchPrefix) {
    try {
      branchPrefix = (await args.loadBranchPrefix()) ?? branchPrefix;
    } catch (err) {
      if (err instanceof FreshAdmissionStandAsideError) return { admitted: true };
      return classify(err);
    }
    throwIfAborted();
  }

  let pulls: Pull[];
  try {
    pulls = await api.listOpenPulls(owner, repo);
  } catch (err) {
    return classify(err);
  }
  throwIfAborted();
  if (!Array.isArray(pulls)) {
    return unknown("listOpenPulls returned no pull list");
  }

  const hintPrNumber =
    args.hintPrNumber !== undefined && Number.isInteger(args.hintPrNumber) && args.hintPrNumber > 0
      ? args.hintPrNumber
      : undefined;
  const targetRepo = `${owner}/${repo}`;
  let incompleteDetail: string | undefined;
  const entries: FreshScanEntry[] = [];
  const hasForgeClosing =
    typeof api.listClosingIssuesForPulls === "function" || typeof api.listClosingIssues === "function";

  // Local pass: working-issue and visible closing-text verdicts need no
  // forge round-trip. PRs those rules cannot positively decide are
  // collected for the forge closing pass below instead of being decided
  // inline, so the closing lookups can batch. The candidate set is
  // bounded by the same `MAX_PULLS_SCANNED` list bound as the scan, so a
  // repository with more unrelated open PRs than any per-PR cap still
  // gets a complete answer.
  for (const [index, pr] of pulls.entries()) {
    if (index >= MAX_PULLS_SCANNED) {
      incompleteDetail ??= `open PR list truncated at ${MAX_PULLS_SCANNED} entries`;
      break;
    }
    if (!pr || typeof pr !== "object") {
      incompleteDetail ??= "open PR entry is not an object";
      continue;
    }
    if (typeof pr.state !== "string") {
      incompleteDetail ??= "open PR entry missing state";
      continue;
    }
    if (pr.state !== "open") continue;

    const prNumber = validPrNumber(pr);
    const headSha = liveHeadSha(pr);
    const sameRepo = pr.head?.repo?.full_name === targetRepo;
    const titleOk = typeof pr.title === "string";
    const bodyOk = pr.body === null || typeof pr.body === "string";
    const canJudgeWorking =
      prNumber !== undefined &&
      headSha !== undefined &&
      titleOk &&
      bodyOk &&
      typeof pr.merged === "boolean" &&
      typeof pr.head?.ref === "string" &&
      typeof pr.head?.repo?.full_name === "string";

    let localMatched = false;
    if (canJudgeWorking && isInScopeJumiPR(pr, owner, repo, args.botUsername, branchPrefix)) {
      localMatched = extractWorkingIssueNumber(pr, branchPrefix) === issueNumber;
    }
    if (!localMatched && prNumber !== undefined && headSha !== undefined && titleOk && bodyOk) {
      localMatched = pullRequestClosesIssue(pr, issueNumber);
    }
    // Forge closing lookup candidates: PRs the rules above cannot
    // positively decide and that could still close from commit text —
    // forks, drafts/WIP, the wake's hinted PR, and same-repository
    // non-Jumi PRs (a maintainer's feature-branch PR can close from
    // commit text the visible parser cannot see). Eligible Jumi PRs are
    // decided by the working-issue rules above.
    let needsForgeClosing = false;
    if (!localMatched && prNumber !== undefined && headSha !== undefined && hasForgeClosing) {
      const forkOrMissingRepo = pr.head?.repo == null || !sameRepo;
      const draftOrWip = pr.draft === true || (titleOk && pr.title.trim().toLowerCase().startsWith("wip:"));
      const nonJumiIdentity = !isJumiPrIdentity(pr, args.botUsername, branchPrefix);
      needsForgeClosing = forkOrMissingRepo || draftOrWip || hintPrNumber === prNumber || nonJumiIdentity;
    }
    entries.push({ index, prNumber, headSha, localMatched, needsForgeClosing, forgeMatched: false });

    // No local match from this PR: it is a conclusive negative only when
    // every field a decision path needed was present. Fields that only
    // the same-repository working-PR path reads (merged, head ref,
    // author login) do not block a fork/draft negative decided by
    // visible text and the forge closing relationship.
    if (!localMatched) {
      const missing: string[] = [];
      if (prNumber === undefined) missing.push("number");
      if (headSha === undefined) missing.push("head.sha");
      if (!titleOk) missing.push("title");
      if (!bodyOk) missing.push("body");
      if (pr.head?.repo === undefined) missing.push("head.repo");
      else if (pr.head.repo !== null && typeof pr.head.repo.full_name !== "string") missing.push("head.repo.full_name");
      if (sameRepo) {
        if (typeof pr.merged !== "boolean") missing.push("merged");
        if (typeof pr.head?.ref !== "string") missing.push("head.ref");
        if (typeof pr.user?.login !== "string") missing.push("user.login");
      }
      if (missing.length > 0) {
        const label = prNumber !== undefined ? `PR #${prNumber}` : "an open PR";
        incompleteDetail ??= `${label} missing decisive field(s): ${missing.join(", ")}`;
      }
    }
  }

  // Forge closing pass over every candidate, batched when the forge
  // offers it and per-PR otherwise. A positive match anywhere wins over
  // an earlier incomplete note, exactly as the inline scan behaved.
  const forgeCandidates = entries.filter((entry) => entry.needsForgeClosing);
  if (forgeCandidates.length > 0 && typeof api.listClosingIssuesForPulls === "function") {
    const numbers = [...new Set(forgeCandidates.map((entry) => entry.prNumber as number))];
    let byNumber: Map<number, readonly number[]> | undefined;
    try {
      byNumber = await api.listClosingIssuesForPulls(owner, repo, numbers);
    } catch (err) {
      if (isPassThroughError(err, args.abortSignal)) throw err;
      incompleteDetail ??= `forge closing lookup failed for ${numbers.length} PR(s): ${boundedDetail(err)}`;
    }
    throwIfAborted();
    if (byNumber) {
      const get = (byNumber as Map<number, readonly number[]>).get;
      if (typeof get !== "function") {
        incompleteDetail ??= "forge closing lookup returned no list";
      } else {
        for (const entry of forgeCandidates) {
          const closing = get.call(byNumber, entry.prNumber as number);
          if (!Array.isArray(closing)) {
            incompleteDetail ??= `forge closing lookup missing PR #${entry.prNumber}`;
          } else if (closing.some((value) => Number(value) === issueNumber)) {
            entry.forgeMatched = true;
          }
        }
      }
    }
  } else if (forgeCandidates.length > 0 && typeof api.listClosingIssues === "function") {
    // Per-PR fallback (forges without the batched form): list order, and
    // stop at the first forge match or once past the earliest local
    // match, mirroring the inline scan's call pattern.
    const earliestLocal = entries.find((entry) => entry.localMatched)?.index;
    for (const entry of forgeCandidates) {
      if (earliestLocal !== undefined && entry.index > earliestLocal) break;
      let closing: number[];
      try {
        closing = await api.listClosingIssues(owner, repo, entry.prNumber as number);
      } catch (err) {
        if (isPassThroughError(err, args.abortSignal)) throw err;
        incompleteDetail ??= `forge closing lookup failed for PR #${entry.prNumber}: ${boundedDetail(err)}`;
        closing = [];
      }
      throwIfAborted();
      if (!Array.isArray(closing)) {
        incompleteDetail ??= `forge closing lookup returned no list for PR #${entry.prNumber}`;
      } else if (closing.some((value) => Number(value) === issueNumber)) {
        entry.forgeMatched = true;
        break;
      }
    }
  }

  const matchedEntry = entries.find((entry) => entry.localMatched || entry.forgeMatched);
  if (matchedEntry && matchedEntry.prNumber !== undefined && matchedEntry.headSha !== undefined) {
    return {
      admitted: false,
      reason: skipReasonFor(owner, repo, issueNumber, matchedEntry.prNumber, matchedEntry.headSha),
      prNumber: matchedEntry.prNumber,
      headSha: matchedEntry.headSha,
    };
  }

  if (incompleteDetail) return unknown(incompleteDetail);
  return { admitted: true };
}

/**
 * Tick settlement for a `PiFreshPrLookupError`: requeue the same row on
 * the bounded ladder (no saved result blocks it), publish a concurrently
 * saved result instead of deferring over it, and run the shared cancel
 * cleanup when the requeue settles a cancellation. Lease loss and
 * uncertain writes expire to ordinary recovery; nothing here reports a
 * retry as committed until the store acknowledges it.
 */
export async function settlePiFreshPrLookupRetry(opts: {
  store: ReviewJobStore;
  api: IssueApi;
  config: { botUsername: string; home: string };
  row: ReviewJobRecord;
  leasedBy: string;
  err: PiFreshPrLookupError;
  nowMs: number;
  logger: (message: string) => void;
}): Promise<void> {
  const { store, api, config, row, leasedBy, err, logger } = opts;
  const outcome = await requeueInfraAfterFailure({
    store,
    row,
    leasedBy,
    backoffMs: err.backoffMs,
    marker: err.marker,
    count: err.count,
    now: new Date(opts.nowMs),
    failedRunner: null,
    role: "worker",
    logger,
  });
  if (outcome.status === "requeued") {
    logger(`pi-fresh-pr-lookup-retry ${row.jobKey} backoff=${err.backoffMs} n=${err.count}`);
    await releaseIssueWorkOnLimitWait({ store, row, nowMs: opts.nowMs, logger });
    await rependWorkerProvenance(store, row.id);
    return;
  }
  if (outcome.status === "reconciled-queued") {
    logger(`pi-fresh-pr-lookup-retry-confirmed ${row.jobKey} backoff=${err.backoffMs} n=${err.count}`);
    await releaseIssueWorkOnLimitWait({ store, row, nowMs: opts.nowMs, logger });
    await rependWorkerProvenance(store, row.id);
    return;
  }
  if (outcome.status === "saved-result") {
    await publishFailureWithRecovery({
      store,
      row,
      leasedBy,
      failedRunner: null,
      role: "worker",
      logger,
      publish: async () => {
        await publishWorkerFailureRow(store, api, config, outcome.row, logger);
      },
      onRecovery: () => rependWorkerProvenance(store, row.id),
    });
    return;
  }
  if (outcome.status === "cancelled") {
    if (outcome.settled) {
      const { finishCancelledWorkerCleanup } = await import("./worker_infra_settle.ts");
      await finishCancelledWorkerCleanup({ api, store, config, row, logger });
      return;
    }
    await abandonWorkerProvenance(store, row.id, "job cancelled");
    return;
  }
  if (outcome.status === "failed" || outcome.status === "uncertain") {
    await rependWorkerProvenance(store, row.id);
  }
}
