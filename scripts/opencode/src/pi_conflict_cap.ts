/**
 * Pi conflict admission and accounting under the shared `decide()` table.
 *
 * Mirrors the legacy `implementConflict` decision order without copying the
 * table: the live PR plus default-branch inputs build the same snapshot,
 * `decide(..., "conflict")` drives the `need` protocol, and skip effects run
 * through the shared `applyEffects`. All ledger state (round, attempted
 * pair, `mergeThrow`, `mergeDefaultFailed`) lives in the `conflict` cell so
 * a harness switch keeps counting.
 */

import { MERGE_DEFAULT_STUCK_TEXT } from "./skip_why_texts.ts";
import { errorMessage } from "./util/error.ts";

export interface PiConflictAdmissionOpts {
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  headSha?: string;
  defaultBranch?: string;
  cloneUrl?: string;
  title?: string;
  body?: string;
  botUsername: string;
  home: string;
  maxConflictRounds?: number;
  maxFollowupRounds?: number;
  ignoreConflictsLabel?: string;
  skipLatches?: import("./skip_latches.ts").SkipLatchStore;
}

export type PiConflictAdmissionResult =
  | {
      kind: "run";
      pr: import("./ports.ts").Pull;
      defaultBranch: string;
      latch: import("./conflict.ts").ConflictState;
    }
  | {
      kind: "skip";
      status: "skipped" | "stuck";
      reason: string;
      why: string;
      pr: import("./ports.ts").Pull;
      defaultBranch: string;
    };

/**
 * Shared conflict admission for Pi. Resolves the live PR, builds the legacy
 * snapshot, runs `decide(..., "conflict")`, and applies the shared effects.
 * Owner denial is resolved by the caller; settings-unreadable returns a
 * plain skip with no sticky or latch. Any other snapshot or store failure
 * throws so the tick fails instead of running as if the count were zero.
 */
export async function evaluatePiConflictAdmission(
  opts: PiConflictAdmissionOpts,
  deps: {
    // biome-ignore lint/suspicious/noExplicitAny: forge fakes vary per test.
    api: any;
    log?: (message: string) => void;
  }
): Promise<PiConflictAdmissionResult> {
  const log = deps.log ?? (() => undefined);
  const pr = await deps.api.getPR(opts.owner, opts.repo, opts.prNumber);
  const defaultBranch =
    opts.defaultBranch?.trim() ||
    (typeof pr.base?.ref === "string" && pr.base.ref.trim() ? pr.base.ref.trim() : "main");
  const job = {
    delivery: `pi-conflict-${opts.owner}/${opts.repo}#${opts.issueNumber}`,
    owner: opts.owner,
    repo: opts.repo,
    issueNumber: opts.issueNumber,
    action: "assigned" as const,
    title: opts.title ?? "",
    body: opts.body ?? "",
    htmlUrl: pr.html_url,
    issueUpdatedAt: new Date().toISOString(),
    defaultBranch,
    cloneUrl: opts.cloneUrl ?? "",
    receivedAt: new Date().toISOString(),
    mode: "conflict" as const,
    prNumber: opts.prNumber,
    ...(opts.headSha ? { headSha: opts.headSha } : { headSha: pr.head.sha }),
  };
  const { buildConflictDecisionSnapshot } = await import("./pr_snapshot.ts");
  const { applyEffects, decide } = await import("./pr_decision.ts");
  const { skipLatchesFor } = await import("./skip_latches.ts");
  const store = skipLatchesFor({ home: opts.home, skipLatches: opts.skipLatches });
  const built = await buildConflictDecisionSnapshot(
    {
      owner: opts.owner,
      repo: opts.repo,
      pr,
      job: job as unknown as import("./types.ts").IssueJob,
      botUsername: opts.botUsername,
      home: opts.home,
      ...(defaultBranch ? { defaultBranch } : {}),
      ...(opts.maxConflictRounds !== undefined ? { maxConflictRounds: opts.maxConflictRounds } : {}),
      ...(opts.maxFollowupRounds !== undefined ? { maxFollowupRounds: opts.maxFollowupRounds } : {}),
      ...(opts.ignoreConflictsLabel !== undefined ? { ignoreConflictsLabel: opts.ignoreConflictsLabel } : {}),
      skipLatches: store,
    },
    { api: deps.api, log }
  );
  let leftResolved:
    | { value: { leftToAuthor: boolean; leftReason: string; conflictedLeftToAuthor: boolean } }
    | undefined;
  for (;;) {
    const input = leftResolved ? { ...built.base, leftToAuthor: leftResolved } : built.base;
    const decision = decide(input, "conflict");
    if (decision.kind === "need") {
      const resolved = await built.getLeftToAuthor();
      leftResolved = {
        value: {
          leftToAuthor: resolved.leftToAuthor,
          leftReason: resolved.leftReason,
          conflictedLeftToAuthor: resolved.conflictedLeftToAuthor,
        },
      };
      continue;
    }
    if (decision.kind === "skip") {
      const { upsertWorkerComment } = await import("./gitea_issues.ts");
      await applyEffects(decision.effects, {
        log,
        sticky: (text: string) =>
          upsertWorkerComment(deps.api, opts.owner, opts.repo, opts.issueNumber, opts.botUsername, text, {
            index: pr.number,
          }).then(() => undefined),
        recordCiHandled: async () => {
          throw new Error("conflict decision must not record CI handled");
        },
        resolveHeld: async () => {
          throw new Error("conflict decision must not resolve held");
        },
        forgetClaim: async () => undefined,
      });
      if (decision.why === "conflict-cap" || decision.why === "quota" || decision.why === "stuck") {
        return { kind: "skip", status: "stuck", reason: decision.reason, why: decision.why, pr, defaultBranch };
      }
      return { kind: "skip", status: "skipped", reason: decision.reason, why: decision.why, pr, defaultBranch };
    }
    break;
  }
  return { kind: "run", pr, defaultBranch, latch: built.conflictLatch };
}

/** Pinned checkout head plus freshly fetched default-branch SHA before merging. */
export interface PiConflictPinnedPair {
  headSha: string;
  baseSha: string;
}

async function conflictLatchStore(opts: {
  home: string;
  skipLatches?: import("./skip_latches.ts").SkipLatchStore;
}): Promise<import("./skip_latches.ts").SkipLatchStore> {
  const { skipLatchesFor } = await import("./skip_latches.ts");
  return skipLatchesFor({ home: opts.home, skipLatches: opts.skipLatches });
}

/**
 * Same-pair suppression: read-only so a model-free skip needs no catalog and
 * a later pre-inference pack failure leaves conflict accounting untouched.
 * Returns a terminal skip reason when the pinned pair was already attempted.
 */
async function checkPiConflictPinnedPair(opts: {
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  pinned: PiConflictPinnedPair;
  skipLatches?: import("./skip_latches.ts").SkipLatchStore;
}): Promise<{ status: "skipped"; reason: string } | undefined> {
  const { readConflictLatch } = await import("./conflict.ts");
  const store = await conflictLatchStore(opts);
  const key = { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber };
  const current = await readConflictLatch(store, key);
  const pinned = opts.pinned;
  if (
    current.lastHeadSha &&
    current.lastBaseSha &&
    current.lastHeadSha === pinned.headSha &&
    current.lastBaseSha === pinned.baseSha
  ) {
    return { status: "skipped", reason: "same head and base already attempted" };
  }
  return undefined;
}

/** Clear a stale `mergeThrow` from a different pair before a real attempt. */
async function clearStalePiConflictThrow(opts: {
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  pinned: PiConflictPinnedPair;
  skipLatches?: import("./skip_latches.ts").SkipLatchStore;
  now?: () => Date;
}): Promise<void> {
  const { readConflictLatch, writeConflictLatch, isMergeThrowStale, conflictStateWithoutMergeThrow } = await import(
    "./conflict.ts"
  );
  const store = await conflictLatchStore(opts);
  const key = { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber };
  const current = await readConflictLatch(store, key);
  if (!isMergeThrowStale(current, opts.pinned.headSha, opts.pinned.baseSha)) return;
  const cleared = conflictStateWithoutMergeThrow(current, {
    prNumber: opts.prNumber,
    now: opts.now ?? (() => new Date()),
  });
  await writeConflictLatch(store, key, cleared).catch(() => {
    throw new Error("pi conflict outcome write failed");
  });
}

export async function clearStalePiConflictThrowForJob(
  job: {
    owner: string;
    repo: string;
    issueNumber: number;
    prNumber?: number;
    config: { home: string };
    skipLatches?: import("./skip_latches.ts").SkipLatchStore;
  },
  pinned: PiConflictPinnedPair
): Promise<void> {
  if (job.prNumber === undefined) return;
  await clearStalePiConflictThrow({
    home: job.config.home,
    owner: job.owner,
    repo: job.repo,
    issueNumber: job.issueNumber,
    prNumber: job.prNumber,
    pinned,
    ...(job.skipLatches ? { skipLatches: job.skipLatches } : {}),
  });
}

/**
 * Clear a stale `mergeThrow` after an up-to-date result. A clean or already
 * merged base proves the recorded throw pair is no longer relevant.
 */
async function clearPiConflictMergeThrowForUpToDate(opts: {
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  skipLatches?: import("./skip_latches.ts").SkipLatchStore;
  now?: () => Date;
}): Promise<void> {
  const { readConflictLatch, writeConflictLatch, conflictStateWithoutMergeThrow } = await import("./conflict.ts");
  const store = await conflictLatchStore(opts);
  const key = { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber };
  const current = await readConflictLatch(store, key);
  if (!current.mergeThrow) return;
  const cleared = conflictStateWithoutMergeThrow(current, {
    prNumber: opts.prNumber,
    now: opts.now ?? (() => new Date()),
  });
  await writeConflictLatch(store, key, cleared);
}

/**
 * Genuine unresolved merge: a completed resolution proven invalid against
 * the pinned pair. Counts once, records the pair, writes the
 * `mergeDefaultFailed` marker, upserts the bare sticky, and returns `stuck`.
 * A latch write failure throws so the tick surfaces instead of reporting
 * successful accounting.
 */
async function recordPiConflictGenuineFailure(opts: {
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  headSha: string;
  baseSha: string;
  skipLatches?: import("./skip_latches.ts").SkipLatchStore;
  // biome-ignore lint/suspicious/noExplicitAny: forge fakes vary per test.
  api: any;
  botUsername: string;
  log?: (message: string) => void;
  now?: () => Date;
}): Promise<{ status: "stuck"; reason: string }> {
  const { readConflictLatch, writeConflictLatch } = await import("./conflict.ts");
  const store = await conflictLatchStore(opts);
  const key = { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber };
  let current: import("./conflict.ts").ConflictState;
  try {
    current = await readConflictLatch(store, key);
  } catch (err) {
    throw new Error(`pi conflict outcome read failed: ${errorMessage(err)}`);
  }
  const next: import("./conflict.ts").ConflictState = {
    prNumber: opts.prNumber,
    round: current.round + 1,
    lastHeadSha: opts.headSha,
    lastBaseSha: opts.baseSha,
    updatedAt: (opts.now ?? (() => new Date()))().toISOString(),
    mergeDefaultFailed: { prNumber: opts.prNumber, headSha: opts.headSha, baseSha: opts.baseSha },
  };
  try {
    await writeConflictLatch(store, key, next);
  } catch (err) {
    throw new Error(`pi conflict outcome write failed: ${errorMessage(err)}`);
  }
  const { upsertWorkerComment } = await import("./gitea_issues.ts");
  try {
    await upsertWorkerComment(
      opts.api,
      opts.owner,
      opts.repo,
      opts.issueNumber,
      opts.botUsername,
      MERGE_DEFAULT_STUCK_TEXT,
      {
        index: opts.prNumber,
      }
    );
  } catch (err) {
    throw new Error(`pi conflict outcome write failed: ${errorMessage(err)}`);
  }
  return { status: "stuck", reason: MERGE_DEFAULT_STUCK_TEXT };
}

/**
 * Resolving push: reset the round to 0 and keep the original attempted pair,
 * never the pushed tip or catch-up base.
 */
async function recordPiConflictPush(opts: {
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  headSha: string;
  baseSha: string;
  skipLatches?: import("./skip_latches.ts").SkipLatchStore;
  now?: () => Date;
}): Promise<void> {
  const { writeConflictLatch } = await import("./conflict.ts");
  const store = await conflictLatchStore(opts);
  const key = { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber };
  await writeConflictLatch(store, key, {
    prNumber: opts.prNumber,
    round: 0,
    lastHeadSha: opts.headSha,
    lastBaseSha: opts.baseSha,
    updatedAt: (opts.now ?? (() => new Date()))().toISOString(),
  });
}

/**
 * Merge-throw accounting shared with legacy. The first throw on the pinned
 * pair records only `mergeThrow`; a second throw on that pair counts once,
 * records the pair, and clears `mergeThrow`. Neither writes
 * `mergeDefaultFailed`. Appends the legacy error fingerprint and the `Jumi
 * failed` sticky, then the caller rethrows for normal failure handling.
 */
async function recordPiConflictMergeThrow(opts: {
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  headSha: string;
  baseSha: string;
  error: unknown;
  giteaToken?: string;
  skipLatches?: import("./skip_latches.ts").SkipLatchStore;
  // biome-ignore lint/suspicious/noExplicitAny: forge fakes vary per test.
  api: any;
  botUsername: string;
  now?: () => Date;
}): Promise<void> {
  const { readConflictLatch, writeConflictLatch, nextConflictStateAfterMergeThrow } = await import("./conflict.ts");
  const { appendStuckLatchFingerprint, fingerprintError } = await import("./stuck.ts");
  const store = await conflictLatchStore(opts);
  const key = { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber };
  let current: import("./conflict.ts").ConflictState;
  try {
    current = await readConflictLatch(store, key);
  } catch (err) {
    throw new Error(`pi conflict outcome read failed: ${errorMessage(err)}`);
  }
  const next = nextConflictStateAfterMergeThrow(current, {
    headSha: opts.headSha,
    baseSha: opts.baseSha,
    error: opts.error,
    prNumber: opts.prNumber,
    now: opts.now ?? (() => new Date()),
  });
  try {
    await writeConflictLatch(store, key, next);
  } catch (err) {
    throw new Error(`pi conflict outcome write failed: ${errorMessage(err)}`);
  }
  const hash = fingerprintError(errorMessage(opts.error ?? ""));
  if (hash) {
    try {
      await appendStuckLatchFingerprint(store, key, { kind: "error", hash }, opts.now ?? (() => new Date()));
    } catch (err) {
      throw new Error(`pi conflict outcome write failed: ${errorMessage(err)}`);
    }
  }
  try {
    const { upsertWorkerComment } = await import("./gitea_issues.ts");
    const { stickyFailureDetail } = await import("./sticky_failure.ts");
    const { workerPublishSecrets } = await import("./implement.ts");
    const detail = stickyFailureDetail(opts.error, workerPublishSecrets(opts.giteaToken ?? "", []));
    await upsertWorkerComment(
      opts.api,
      opts.owner,
      opts.repo,
      opts.issueNumber,
      opts.botUsername,
      `Jumi failed: ${detail}`,
      { index: opts.prNumber }
    );
  } catch (err) {
    throw new Error(`pi conflict outcome write failed: ${errorMessage(err)}`);
  }
}

export async function admitPiConflictOrSkip(
  jobOpts: {
    owner: string;
    repo: string;
    issueNumber: number;
    prNumber?: number;
    headSha?: string;
    defaultBranch?: string;
    cloneUrl?: string;
    title?: string;
    body?: string;
    config: { botUsername: string; home: string };
    maxConflictRounds?: number;
    ignoreConflictsLabel?: string;
    skipLatches?: import("./skip_latches.ts").SkipLatchStore;
  },
  ctx: {
    // biome-ignore lint/suspicious/noExplicitAny: forge fakes vary per test.
    api: any;
    log: (m: string) => void;
    firstRoute: import("./pi_profiles.ts").PiResolvedRoute;
    role: import("./pi_attempt.ts").PiAttemptRole;
    savePi: (r: import("./review.ts").PersistReviewResult) => Promise<void>;
  }
): Promise<{ status: "skipped"; reason: string } | { status: "stuck"; reason?: string } | undefined> {
  if (jobOpts.prNumber === undefined) return undefined;
  const { buildPiAttemptStamp } = await import("./pi_attempt.ts");
  const admission = await evaluatePiConflictAdmission(
    {
      owner: jobOpts.owner,
      repo: jobOpts.repo,
      issueNumber: jobOpts.issueNumber,
      prNumber: jobOpts.prNumber,
      ...(jobOpts.headSha ? { headSha: jobOpts.headSha } : {}),
      ...(jobOpts.defaultBranch ? { defaultBranch: jobOpts.defaultBranch } : {}),
      ...(jobOpts.cloneUrl ? { cloneUrl: jobOpts.cloneUrl } : {}),
      ...(jobOpts.title ? { title: jobOpts.title } : {}),
      ...(jobOpts.body ? { body: jobOpts.body } : {}),
      botUsername: jobOpts.config.botUsername,
      home: jobOpts.config.home,
      ...(jobOpts.maxConflictRounds !== undefined ? { maxConflictRounds: jobOpts.maxConflictRounds } : {}),
      ...(jobOpts.ignoreConflictsLabel !== undefined ? { ignoreConflictsLabel: jobOpts.ignoreConflictsLabel } : {}),
      ...(jobOpts.skipLatches ? { skipLatches: jobOpts.skipLatches } : {}),
    },
    { api: ctx.api, log: ctx.log }
  );
  if (admission.kind !== "skip") return undefined;
  await ctx.savePi({
    kind: "skip",
    reason: admission.reason,
    piAttempt: buildPiAttemptStamp({ route: ctx.firstRoute, role: ctx.role, outcome: "ok" }),
  });
  return admission.status === "stuck"
    ? { status: "stuck", reason: admission.reason }
    : { status: "skipped", reason: admission.reason };
}

export async function suppressPiConflictSamePair(
  jobOpts: {
    owner: string;
    repo: string;
    issueNumber: number;
    prNumber?: number;
    config: { home: string };
    skipLatches?: import("./skip_latches.ts").SkipLatchStore;
    abortSignal?: AbortSignal;
  },
  pinned: PiConflictPinnedPair,
  ctx: {
    workdir: string;
    releaseEnv: Record<string, string | undefined>;
    firstRoute: import("./pi_profiles.ts").PiResolvedRoute;
    role: import("./pi_attempt.ts").PiAttemptRole;
    savePi: (r: import("./review.ts").PersistReviewResult) => Promise<void>;
    log: (m: string) => void;
  }
): Promise<{ status: "skipped"; reason: string } | undefined> {
  if (jobOpts.prNumber === undefined) return undefined;
  const suppressed = await checkPiConflictPinnedPair({
    home: jobOpts.config.home,
    owner: jobOpts.owner,
    repo: jobOpts.repo,
    issueNumber: jobOpts.issueNumber,
    pinned,
    ...(jobOpts.skipLatches ? { skipLatches: jobOpts.skipLatches } : {}),
  });
  if (!suppressed) return undefined;
  const { piAbortMerge } = await import("./pi_conflict_merge.ts");
  const { buildPiAttemptStamp } = await import("./pi_attempt.ts");
  await piAbortMerge(ctx.workdir, ctx.releaseEnv, jobOpts.abortSignal);
  await ctx.savePi({
    kind: "skip",
    reason: suppressed.reason,
    piAttempt: buildPiAttemptStamp({ route: ctx.firstRoute, role: ctx.role, outcome: "ok" }),
  });
  return suppressed;
}

function isPiConflictUnresolvedReason(reason: string): boolean {
  return reason.startsWith("pi conflict unresolved:");
}

async function settlePiConflictValidationSkip(
  jobOpts: {
    owner: string;
    repo: string;
    issueNumber: number;
    prNumber: number;
    config: { home: string; botUsername: string };
    skipLatches?: import("./skip_latches.ts").SkipLatchStore;
    // biome-ignore lint/suspicious/noExplicitAny: forge fakes vary per test.
    api: any;
  },
  pinned: PiConflictPinnedPair,
  skipped: { status: "skipped"; reason: string }
): Promise<{ status: "skipped"; reason: string } | { status: "stuck"; reason: string }> {
  if (!isPiConflictUnresolvedReason(skipped.reason)) return skipped;
  return recordPiConflictGenuineFailure({
    home: jobOpts.config.home,
    owner: jobOpts.owner,
    repo: jobOpts.repo,
    issueNumber: jobOpts.issueNumber,
    prNumber: jobOpts.prNumber,
    headSha: pinned.headSha,
    baseSha: pinned.baseSha,
    ...(jobOpts.skipLatches ? { skipLatches: jobOpts.skipLatches } : {}),
    api: jobOpts.api,
    botUsername: jobOpts.config.botUsername,
  });
}

async function maybeRecordPiConflictMergeThrow(
  jobOpts: {
    owner: string;
    repo: string;
    issueNumber: number;
    prNumber: number;
    headSha: string;
    baseSha: string;
    config: { home: string; botUsername: string; giteaToken: string };
    skipLatches?: import("./skip_latches.ts").SkipLatchStore;
    // biome-ignore lint/suspicious/noExplicitAny: forge fakes vary per test.
    api: any;
  },
  err: unknown
): Promise<void> {
  const { isQuotaWaitError } = await import("./quota.ts");
  const { isPiConflictBaseMovedError } = await import("./pi_conflict_retry.ts");
  const { isGithubRateLimitError, isGithubRateLimitWaitError } = await import("./github_rate_limit.ts");
  const { isModelRunLimitError } = await import("./model_run_limit.ts");
  const { isInfraFailure } = await import("./infra.ts");
  const { isAbortError } = await import("./util/error.ts");
  if (isModelRunLimitError(err)) return;
  if (isQuotaWaitError(err) || isPiConflictBaseMovedError(err)) return;
  if (isGithubRateLimitError(err) || isGithubRateLimitWaitError(err)) return;
  if (isInfraFailure(err)) return;
  if (isAbortError(err)) return;
  const name = (err as { name?: unknown }).name;
  if (name === "PiQuotaWaitError" || name === "PiInfraRetryError" || name === "PiFinalRetryParkError") return;
  if (name === "PiCreditDeferError" || name === "PiCreditFenceError" || name === "PiPoolHoldLedgerError") return;
  await recordPiConflictMergeThrow({
    home: jobOpts.config.home,
    owner: jobOpts.owner,
    repo: jobOpts.repo,
    issueNumber: jobOpts.issueNumber,
    prNumber: jobOpts.prNumber,
    headSha: jobOpts.headSha,
    baseSha: jobOpts.baseSha,
    error: err,
    giteaToken: jobOpts.config.giteaToken,
    ...(jobOpts.skipLatches ? { skipLatches: jobOpts.skipLatches } : {}),
    api: jobOpts.api,
    botUsername: jobOpts.config.botUsername,
  });
}

export async function handlePiConflictThrowForJob(
  job: {
    kind: string;
    owner: string;
    repo: string;
    issueNumber: number;
    prNumber?: number;
    config: { home: string; botUsername: string; giteaToken: string };
    skipLatches?: import("./skip_latches.ts").SkipLatchStore;
    api: unknown;
  },
  pinned: { headSha: string; baseSha: string } | undefined,
  inPublish: boolean,
  err: unknown
): Promise<void> {
  if (job.kind !== "conflict" || !pinned || job.prNumber === undefined || inPublish) return;
  await maybeRecordPiConflictMergeThrow(
    {
      owner: job.owner,
      repo: job.repo,
      issueNumber: job.issueNumber,
      prNumber: job.prNumber,
      headSha: pinned.headSha,
      baseSha: pinned.baseSha,
      config: { home: job.config.home, botUsername: job.config.botUsername, giteaToken: job.config.giteaToken },
      ...(job.skipLatches ? { skipLatches: job.skipLatches } : {}),
      api: job.api,
    },
    err
  );
}

export async function recordPiConflictPushForJob(
  job: {
    kind: string;
    owner: string;
    repo: string;
    issueNumber: number;
    prNumber?: number;
    config: { home: string };
    skipLatches?: import("./skip_latches.ts").SkipLatchStore;
  },
  pinned?: { headSha: string; baseSha: string }
): Promise<void> {
  if (job.kind !== "conflict" || !pinned || job.prNumber === undefined) return;
  await recordPiConflictPush({
    home: job.config.home,
    owner: job.owner,
    repo: job.repo,
    issueNumber: job.issueNumber,
    prNumber: job.prNumber,
    headSha: pinned.headSha,
    baseSha: pinned.baseSha,
    ...(job.skipLatches ? { skipLatches: job.skipLatches } : {}),
  });
}

export async function pinPiConflictPairBestEffort(
  workdir: string,
  env: Record<string, string | undefined>,
  defaultBranch: string
): Promise<{ headSha: string; baseSha: string } | undefined> {
  try {
    const { runPiParentGit } = await import("./pi_parent_git.ts");
    const headSha = (await runPiParentGit(["rev-parse", "HEAD"], { cwd: workdir, env })).trim();
    const baseSha = (await runPiParentGit(["rev-parse", `origin/${defaultBranch}`], { cwd: workdir, env })).trim();
    if (headSha && baseSha) return { headSha, baseSha };
  } catch {
    // Pre-pin read failure stays uncounted.
  }
  return undefined;
}

export async function clearPiConflictThrowForJob(job: {
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber?: number;
  config: { home: string };
  skipLatches?: import("./skip_latches.ts").SkipLatchStore;
}): Promise<void> {
  if (job.prNumber === undefined) return;
  await clearPiConflictMergeThrowForUpToDate({
    home: job.config.home,
    owner: job.owner,
    repo: job.repo,
    issueNumber: job.issueNumber,
    prNumber: job.prNumber,
    ...(job.skipLatches ? { skipLatches: job.skipLatches } : {}),
  });
}

export async function settlePiConflictSkipForJob(
  job: {
    owner: string;
    repo: string;
    issueNumber: number;
    prNumber?: number;
    config: { home: string; botUsername: string };
    skipLatches?: import("./skip_latches.ts").SkipLatchStore;
    api: unknown;
  },
  pinned: { headSha: string; baseSha: string } | undefined,
  skipped: { status: "skipped"; reason: string }
): Promise<{ status: "skipped"; reason: string } | { status: "stuck"; reason: string }> {
  if (!pinned || job.prNumber === undefined) return skipped;
  return settlePiConflictValidationSkip(
    {
      owner: job.owner,
      repo: job.repo,
      issueNumber: job.issueNumber,
      prNumber: job.prNumber,
      config: { home: job.config.home, botUsername: job.config.botUsername },
      ...(job.skipLatches ? { skipLatches: job.skipLatches } : {}),
      api: job.api,
    },
    pinned,
    skipped
  );
}
