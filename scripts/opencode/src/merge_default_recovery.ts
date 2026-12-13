import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MergeDefaultFailedMarker, parseMergeDefaultFailedMarker } from "./conflict.ts";
import { loginInList } from "./followup_webhook.ts";
import { isEligibleWorkerPR } from "./gitea_issues.ts";
import { senderCanSteer } from "./permissions.ts";
import type { Pull } from "./ports.ts";
import type { ReviewJobStore } from "./review_jobs.ts";
import { MERGE_DEFAULT_STUCK_TEXT } from "./skip_why_texts.ts";
import type { IssueJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";
import { loginEquals } from "./util/login.ts";
import {
  gitAuthResolverFor,
  gitConfigArgs,
  gitEnv,
  gitRemoteUrl,
  resolveGitAuth,
  runGit,
  validateCloneUrl,
} from "./workspace.ts";

const MERGE_DEFAULT_RECOVERY_PROBE_TIMEOUT_MS = 60_000;

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

function isFullSha(value: unknown): value is string {
  return typeof value === "string" && FULL_SHA_RE.test(value.trim());
}

type MergeDefaultProbeResult = { clean: boolean; via: "contained" | "merge-tree" };

export type MergeDefaultProbe = (args: {
  headSha: string;
  baseSha: string;
  headRef: string;
  defaultBranch: string;
  cloneUrl: string;
}) => Promise<MergeDefaultProbeResult>;

interface RecoveryForge {
  listOpenPulls(owner: string, repo: string): Promise<Pull[]>;
  getRepo(owner: string, repo: string): Promise<{ default_branch?: string }>;
  getCollaboratorPermission?(owner: string, repo: string, username: string): Promise<unknown>;
  resolveGitCredentials?(target?: { owner?: string; repo?: string }): Promise<{
    giteaUrl: string;
    username: string;
    token: string;
    embedTokenInUrl?: boolean;
  }>;
}

interface AttemptRecoveryDeps {
  store: ReviewJobStore;
  api: RecoveryForge;
  job: IssueJob;
  rowId: number;
  leasedBy: string;
  observedLatch: { generation: number; skipReason: string | null };
  observedGeneration: number;
  marker: MergeDefaultFailedMarker;
  config: {
    home: string;
    giteaUrl: string;
    giteaToken: string;
    botUsername: string;
    trustedSenderLogins?: readonly string[] | null;
    followupIgnoreLogins?: readonly string[];
    forge?: string;
  };
  logger: (message: string) => void;
  abortSignal?: AbortSignal;
  probe?: MergeDefaultProbe;
}

function jobKey(job: IssueJob): string {
  return `${job.owner}/${job.repo}#${job.issueNumber}`;
}

/** Gate shape: conflict, or ordinary trusted comment/review follow-up only. */
function isRecoveryEligibleJob(job: IssueJob): boolean {
  if (job.mode === "conflict") return true;
  if (job.mode !== "follow-up") return false;
  if (job.mergeOnly === true || job.strictRefresh === true) return false;
  if (job.mode === "follow-up" && (job as { mergeOnly?: boolean; strictRefresh?: boolean }).mergeOnly === true) {
    return false;
  }
  // Strict merge-only refresh never recovers: it runs a guarded merge-only path.
  const trigger = job.trigger as { commentId?: unknown; reviewId?: unknown } | undefined;
  if (typeof trigger?.commentId !== "number" && typeof trigger?.reviewId !== "number") return false;
  return true;
}

async function findPr(api: RecoveryForge, owner: string, repo: string, prNumber: number): Promise<Pull | undefined> {
  const pulls = await api.listOpenPulls(owner, repo);
  return pulls.find((pr) => pr.number === prNumber);
}

function sameSha(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

interface VerifiedPr {
  pr: Pull;
  headSha: string;
  baseSha: string;
  headRef: string;
  baseRef: string;
}

async function verifyPrForRecovery(
  api: RecoveryForge,
  job: IssueJob,
  marker: MergeDefaultFailedMarker,
  trustedSenderLogins: readonly string[] | null | undefined,
  followupIgnoreLogins: readonly string[] | undefined,
  botUsername: string,
  logger: (message: string) => void
): Promise<VerifiedPr | { keep: string }> {
  const prefix = jobKey(job);
  let pr: Pull | undefined;
  try {
    pr = await findPr(api, job.owner, job.repo, marker.prNumber);
  } catch (err) {
    logger(`merge-default recovery keep for ${prefix}: PR read failed: ${errorMessage(err)}`);
    return { keep: "pr read failed" };
  }
  if (!pr) {
    logger(`merge-default recovery keep for ${prefix}: PR not found`);
    return { keep: "pr not found" };
  }
  if (typeof job.prNumber === "number" && job.prNumber !== marker.prNumber) {
    logger(`merge-default recovery keep for ${prefix}: job PR mismatch`);
    return { keep: "job PR mismatch" };
  }
  if (!isEligibleWorkerPR(pr, job.owner, job.repo) || pr.state !== "open" || pr.merged) {
    logger(`merge-default recovery keep for ${prefix}: PR not open or eligible`);
    return { keep: "pr not eligible" };
  }
  let defaultBranch = "";
  try {
    const repo = await api.getRepo(job.owner, job.repo);
    defaultBranch = typeof repo.default_branch === "string" ? repo.default_branch : "";
  } catch (err) {
    logger(`merge-default recovery keep for ${prefix}: default branch read failed: ${errorMessage(err)}`);
    return { keep: "default branch read failed" };
  }
  if (!defaultBranch) {
    logger(`merge-default recovery keep for ${prefix}: default branch unknown`);
    return { keep: "default branch unknown" };
  }
  const headRef = pr.head?.ref ?? "";
  const baseRef = pr.base?.ref ?? "";
  if (!headRef || headRef === defaultBranch) {
    logger(`merge-default recovery keep for ${prefix}: non-default head required`);
    return { keep: "default head" };
  }
  if (baseRef !== defaultBranch) {
    logger(`merge-default recovery keep for ${prefix}: PR target is not the default branch`);
    return { keep: "target not default" };
  }
  const headSha = pr.head?.sha ?? "";
  const baseSha = pr.base?.sha ?? "";
  if (!isFullSha(headSha) || !isFullSha(baseSha)) {
    logger(`merge-default recovery keep for ${prefix}: full SHAs required`);
    return { keep: "sha not full" };
  }
  if (pr.mergeable !== true) {
    logger(`merge-default recovery keep for ${prefix}: forge does not report mergeable`);
    return { keep: "not mergeable" };
  }
  if (job.mode === "follow-up") {
    const trigger = job.trigger as { sender?: unknown; commentId?: unknown; reviewId?: unknown } | undefined;
    const sender = typeof trigger?.sender === "string" ? trigger.sender : undefined;
    if (sender !== undefined && loginEquals(sender, botUsername)) {
      logger(`merge-default recovery keep for ${prefix}: sender is bot`);
      return { keep: "bot sender" };
    }
    if (loginInList(sender, followupIgnoreLogins)) {
      logger(`merge-default recovery keep for ${prefix}: sender ignored`);
      return { keep: "sender ignored" };
    }
    let trusted = false;
    try {
      trusted = await senderCanSteer(
        api as Parameters<typeof senderCanSteer>[0],
        job.owner,
        job.repo,
        sender,
        trustedSenderLogins ?? undefined
      );
    } catch {
      trusted = false;
    }
    if (!trusted) {
      logger(`merge-default recovery keep for ${prefix}: untrusted sender`);
      return { keep: "untrusted" };
    }
  }
  return { pr, headSha, baseSha, headRef, baseRef };
}

async function readHandledForJob(
  store: ReviewJobStore,
  job: IssueJob
): Promise<{ commentIds: readonly number[]; reviewIds: readonly number[] } | undefined> {
  try {
    const { readFollowUpLatch: readLatch } = await import("./followup.ts");
    const handled = await readLatch(store.skipLatches, {
      owner: job.owner,
      repo: job.repo,
      issueNumber: job.issueNumber,
    });
    return { commentIds: handled.handledCommentIds, reviewIds: handled.handledReviewIds };
  } catch {
    return undefined;
  }
}

async function runRealProbe(deps: {
  cloneUrl: string;
  giteaUrl: string;
  auth: { giteaUrl: string; username: string; token: string; embedTokenInUrl?: boolean };
  headSha: string;
  baseSha: string;
  headRef: string;
  defaultBranch: string;
  signal?: AbortSignal;
  logger: (message: string) => void;
}): Promise<MergeDefaultProbeResult> {
  const dir = await mkdtemp(join(tmpdir(), "merge-recovery-"));
  const cleanup = async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  const timeoutMs = MERGE_DEFAULT_RECOVERY_PROBE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  deps.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const cloneUrl = validateCloneUrl(deps.cloneUrl, deps.giteaUrl);
    const remoteUrl = gitRemoteUrl(cloneUrl, deps.auth);
    const env = gitEnv(deps.auth);
    const gitArgs = gitConfigArgs();
    const run = (args: string[], opts?: { cwd?: string }) =>
      runGit([...gitArgs, ...args], { cwd: opts?.cwd ?? dir, env, signal: controller.signal });
    await run(["init", "--bare", "--initial-branch=main", dir]);
    // Fetch only the required refs into disposable probe refs.
    await run([
      "fetch",
      "--no-tags",
      "--prune",
      remoteUrl,
      `${deps.headRef}:refs/probe/head`,
      `${deps.defaultBranch}:refs/probe/base`,
    ]);
    const headTip = (await run(["rev-parse", "refs/probe/head"])).trim().toLowerCase();
    const baseTip = (await run(["rev-parse", "refs/probe/base"])).trim().toLowerCase();
    if (headTip !== deps.headSha.trim().toLowerCase() || baseTip !== deps.baseSha.trim().toLowerCase()) {
      throw new Error("fetch tips do not match observed SHAs");
    }
    try {
      await run(["merge-base", "--is-ancestor", deps.baseSha, deps.headSha]);
      return { clean: true, via: "contained" };
    } catch {
      // Not contained: fall through to the merge-tree check.
    }
    const out = await run(["merge-tree", "--write-tree", deps.headSha, deps.baseSha]);
    const lines = out
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const tree = (lines[0] ?? "").toLowerCase();
    if (lines.length !== 1 || !FULL_SHA_RE.test(lines[0] ?? "")) {
      throw new Error("merge-tree did not produce a single tree");
    }
    const matches = await run(["grep", "--name-only", "-I", "<<<<<<<", tree, "--"]).catch((err: unknown) => {
      const text = errorMessage(err);
      // `git grep` exits 1 with no output when nothing matches: that is clean.
      if (/exit code 1/.test(text)) return "";
      throw err;
    });
    if (matches.trim() !== "") {
      return { clean: false, via: "merge-tree" };
    }
    return { clean: true, via: "merge-tree" };
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener("abort", onAbort);
    await cleanup();
  }
}

/**
 * Opportunistic recovery for a bare merge-default stuck latch with a genuine
 * failure marker. Fail-closed: any unknown state, error, timeout, movement,
 * or disagreement keeps the latch. Only the exact observed reason and marker
 * are cleared, via the fenced store clear.
 */
async function attemptMergeDefaultStuckRecovery(deps: AttemptRecoveryDeps): Promise<{
  recovered: boolean;
  stale?: boolean;
  via?: string;
  headSha?: string;
  baseSha?: string;
}> {
  const { store, api, job, rowId, leasedBy, observedLatch, observedGeneration, marker, config, logger } = deps;
  const prefix = jobKey(job);
  if (observedLatch.skipReason !== MERGE_DEFAULT_STUCK_TEXT) return { recovered: false };
  const storedMarker = parseMergeDefaultFailedMarker(marker as unknown);
  if (!storedMarker) return { recovered: false };
  if (!isRecoveryEligibleJob(job)) return { recovered: false };
  if (typeof job.prNumber === "number" && job.prNumber !== storedMarker.prNumber) return { recovered: false };

  const verified = await verifyPrForRecovery(
    api,
    job,
    storedMarker,
    config.trustedSenderLogins ?? null,
    config.followupIgnoreLogins,
    config.botUsername,
    logger
  );
  if (!("pr" in verified)) return { recovered: false };

  // Follow-up handled check through the ledger-backed latch (fail-closed).
  if (job.mode === "follow-up") {
    const handled = await readHandledForJob(store, job);
    if (!handled) {
      logger(`merge-default recovery keep for ${prefix}: handled read failed`);
      return { recovered: false };
    }
    const commentId = (job.trigger as { commentId?: unknown } | undefined)?.commentId;
    const reviewId = (job.trigger as { reviewId?: unknown } | undefined)?.reviewId;
    if (typeof commentId === "number" && handled.commentIds.includes(commentId)) {
      logger(`merge-default recovery keep for ${prefix}: already handled`);
      return { recovered: false };
    }
    if (typeof reviewId === "number" && handled.reviewIds.includes(reviewId)) {
      logger(`merge-default recovery keep for ${prefix}: already handled`);
      return { recovered: false };
    }
  }

  // Skip git when the observed pair is still the failed pair: nothing was
  // manually merged since the genuine failure.
  if (sameSha(verified.headSha, storedMarker.headSha) && sameSha(verified.baseSha, storedMarker.baseSha)) {
    logger(`merge-default recovery keep for ${prefix}: observed pair is the failed pair`);
    return { recovered: false };
  }

  let probeResult: MergeDefaultProbeResult;
  if (deps.probe) {
    try {
      probeResult = await deps.probe({
        headSha: verified.headSha,
        baseSha: verified.baseSha,
        headRef: verified.headRef,
        defaultBranch: verified.baseRef,
        cloneUrl: job.cloneUrl,
      });
    } catch (err) {
      logger(`merge-default recovery keep for ${prefix}: probe failed: ${errorMessage(err)}`);
      return { recovered: false };
    }
  } else {
    if (!job.cloneUrl) {
      logger(`merge-default recovery keep for ${prefix}: clone URL unknown`);
      return { recovered: false };
    }
    let auth: { giteaUrl: string; username: string; token: string; embedTokenInUrl?: boolean };
    try {
      const resolver = gitAuthResolverFor(
        { giteaUrl: config.giteaUrl, giteaToken: config.giteaToken, botUsername: config.botUsername },
        api as never,
        { owner: job.owner, repo: job.repo }
      );
      auth = (await resolveGitAuth({
        giteaUrl: config.giteaUrl,
        giteaToken: config.giteaToken,
        botUsername: config.botUsername,
        gitAuthResolver: resolver,
      })) as typeof auth;
    } catch (err) {
      logger(`merge-default recovery keep for ${prefix}: auth failed: ${errorMessage(err)}`);
      return { recovered: false };
    }
    try {
      probeResult = await runRealProbe({
        cloneUrl: job.cloneUrl,
        giteaUrl: config.giteaUrl,
        auth,
        headSha: verified.headSha,
        baseSha: verified.baseSha,
        headRef: verified.headRef,
        defaultBranch: verified.baseRef,
        signal: deps.abortSignal,
        logger,
      });
    } catch (err) {
      logger(`merge-default recovery keep for ${prefix}: probe failed: ${errorMessage(err)}`);
      return { recovered: false };
    }
  }
  if (!probeResult.clean) {
    logger(`merge-default recovery keep for ${prefix}: merge still conflicts`);
    return { recovered: false };
  }

  // Keep the latch: re-read the PR and require the same PR, refs, head and
  // base before clearing. Any movement or disagreement keeps the latch.
  // Post-proof movement is stale (no restore), not an ordinary keep.
  let reread: Pull | undefined;
  try {
    reread = await findPr(api, job.owner, job.repo, storedMarker.prNumber);
  } catch (err) {
    logger(`merge-default recovery keep for ${prefix}: PR re-read failed: ${errorMessage(err)}`);
    return { recovered: false, stale: true };
  }
  if (!reread) {
    logger(`merge-default recovery keep for ${prefix}: PR gone on re-read`);
    return { recovered: false, stale: true };
  }
  if (
    !isEligibleWorkerPR(reread, job.owner, job.repo) ||
    reread.state !== "open" ||
    reread.merged ||
    (reread.head?.ref ?? "") !== verified.headRef ||
    (reread.base?.ref ?? "") !== verified.baseRef ||
    !sameSha(reread.head?.sha ?? "", verified.headSha) ||
    !sameSha(reread.base?.sha ?? "", verified.baseSha) ||
    reread.mergeable !== true
  ) {
    logger(`merge-default recovery keep for ${prefix}: PR moved before clear`);
    return { recovered: false, stale: true };
  }
  let currentLatch: { generation: number; skipReason: string | null };
  try {
    currentLatch = await store.readIssueSkipLatch(job.owner, job.repo, job.issueNumber);
  } catch (err) {
    logger(`merge-default recovery keep for ${prefix}: latch re-read failed: ${errorMessage(err)}`);
    return { recovered: false, stale: true };
  }
  if (currentLatch.generation !== observedGeneration || currentLatch.skipReason !== MERGE_DEFAULT_STUCK_TEXT) {
    logger(`merge-default recovery keep for ${prefix}: latch moved before clear`);
    return { recovered: false, stale: true };
  }
  let conflictCell: unknown;
  try {
    conflictCell = (await store.skipLatches.get({ owner: job.owner, repo: job.repo, issueNumber: job.issueNumber }))
      .conflict;
  } catch (err) {
    logger(`merge-default recovery keep for ${prefix}: conflict re-read failed: ${errorMessage(err)}`);
    return { recovered: false, stale: true };
  }
  const currentMarker = parseMergeDefaultFailedMarker(
    (conflictCell as { mergeDefaultFailed?: unknown })?.mergeDefaultFailed
  );
  if (
    !currentMarker ||
    currentMarker.prNumber !== storedMarker.prNumber ||
    !sameSha(currentMarker.headSha, storedMarker.headSha) ||
    !sameSha(currentMarker.baseSha, storedMarker.baseSha)
  ) {
    logger(`merge-default recovery keep for ${prefix}: marker moved before clear`);
    return { recovered: false, stale: true };
  }

  let cleared = false;
  try {
    cleared = await store.clearMergeDefaultStuckLatchIfUnchanged({
      owner: job.owner,
      repo: job.repo,
      issueNumber: job.issueNumber,
      jobId: rowId,
      leasedBy,
      observedGeneration,
      observedReason: MERGE_DEFAULT_STUCK_TEXT,
      marker: { prNumber: storedMarker.prNumber, headSha: storedMarker.headSha, baseSha: storedMarker.baseSha },
    });
  } catch (err) {
    logger(`merge-default recovery keep for ${prefix}: fenced clear failed: ${errorMessage(err)}`);
    return { recovered: false, stale: true };
  }
  if (!cleared) {
    logger(`merge-default recovery keep for ${prefix}: fenced clear rejected`);
    return { recovered: false, stale: true };
  }
  logger(
    `merge-default recovery cleared ${prefix} latch ${MERGE_DEFAULT_STUCK_TEXT} head ${verified.headSha} base ${verified.baseSha} via ${probeResult.via}`
  );
  return { recovered: true, via: probeResult.via, headSha: verified.headSha, baseSha: verified.baseSha };
}

export type RecoveryGateAction = "settled" | "recovered-followup" | "keep";

export interface RecoveryGateDeps {
  store: ReviewJobStore;
  api: RecoveryForge & {
    getIssue?: (owner: string, repo: string, issueNumber: number) => Promise<unknown>;
    createIssueComment?: (owner: string, repo: string, index: number, body: string) => Promise<unknown>;
  };
  job: IssueJob;
  row: { id: number; jobKey: string; kind: string; delivery: string; payload: unknown };
  rowId: number;
  leasedBy: string;
  latch: { generation: number; skipReason: string | null };
  config: AttemptRecoveryDeps["config"] & { forge?: string };
  effectiveForge?: string;
  logger: (message: string) => void;
  abortSignal?: AbortSignal;
  probe?: MergeDefaultProbe;
  stopHeartbeat: () => void;
  settleObservedCancel: (owner: string, repo: string, issueNumber: number, jobKey: string) => Promise<boolean>;
  issueJobKey: (job: IssueJob) => string;
}

/** Gate entry: reads the marker, attempts recovery, settles conflict/stale. */
export async function handleMergeDefaultLatchGate(deps: RecoveryGateDeps): Promise<RecoveryGateAction> {
  const { store, api, job, row, rowId, leasedBy, latch, config, logger } = deps;
  if (latch.skipReason !== MERGE_DEFAULT_STUCK_TEXT) return "keep";
  if (!isRecoveryEligibleJob(job)) return "keep";
  const { parseMergeDefaultFailedMarker: parseMarker } = await import("./conflict.ts");
  const { payloadGenerationOf: payloadGen } = await import("./followup_wake_causes.ts");
  let marker: MergeDefaultFailedMarker | undefined;
  try {
    const cell = (await store.skipLatches.get({ owner: job.owner, repo: job.repo, issueNumber: job.issueNumber }))
      .conflict;
    marker = parseMarker((cell as { mergeDefaultFailed?: unknown } | undefined)?.mergeDefaultFailed);
  } catch {
    return "keep";
  }
  if (!marker) return "keep";
  let outcome: { recovered: boolean; stale?: boolean };
  try {
    outcome = await attemptMergeDefaultStuckRecovery({
      store,
      api,
      job,
      rowId,
      leasedBy,
      observedLatch: latch,
      observedGeneration: payloadGen(row.payload),
      marker,
      config,
      logger,
      ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}),
      ...(deps.probe ? { probe: deps.probe } : {}),
    });
  } catch (err) {
    logger(`merge-default recovery failed for ${deps.issueJobKey(job)}: ${errorMessage(err)}`);
    return "keep";
  }
  if (outcome.stale === true && outcome.recovered !== true) {
    const { abandonWorkerProvenance, rependWorkerProvenance } = await import("./worker_provenance.ts");
    const { cancelIssueWork } = await import("./implement.ts");
    const { recordJobCompleted } = await import("./control_metrics.ts");
    const { errorMessage: errMsg } = await import("./util/error.ts");
    const staleCurrent = await store.get(rowId).catch(() => undefined);
    if (staleCurrent?.state !== "leased" || staleCurrent.leasedBy !== leasedBy) {
      logger(`${deps.issueJobKey(job)} cancelled`);
      await rependWorkerProvenance(store, row.id);
      return "settled";
    }
    const stalePublished = await store.markPublished(row.id, leasedBy, {
      state: "skipped",
      reason: latch.skipReason ?? undefined,
    });
    if (stalePublished.cancelled) {
      try {
        await cancelIssueWork({
          api: api as never,
          owner: job.owner,
          repo: job.repo,
          issueNumber: job.issueNumber,
          botUsername: config.botUsername,
          home: config.home,
          killPid: () => undefined,
        });
      } catch (err) {
        logger(`cancel cleanup failed ${deps.issueJobKey(job)}: ${errMsg(err)}`);
      }
      logger(`${deps.issueJobKey(job)} cancelled`);
      await abandonWorkerProvenance(store, row.id, "skip latch cancelled without push");
      return "settled";
    }
    recordJobCompleted(row.kind as never, "skipped");
    logger(`${deps.issueJobKey(job)} skipped: stale observation`);
    await abandonWorkerProvenance(store, row.id, "stale skip latch observation without push");
    return "settled";
  }
  if (!outcome.recovered) return "keep";
  if (job.mode !== "conflict") return "recovered-followup";
  const { abandonProvenanceIntent, cancelIssueWork } = await import("./implement.ts");
  const { abandonWorkerProvenance, rependWorkerProvenance, settleWorkerProvenanceForResult } = await import(
    "./worker_provenance.ts"
  );
  const { recordJobCompleted } = await import("./control_metrics.ts");
  const { clearSitBestEffort } = await import("./router_sits.ts");
  const { errorMessage: errMsg } = await import("./util/error.ts");
  deps.stopHeartbeat();
  await settleWorkerProvenanceForResult(store, row.id, { status: "up-to-date" } as never);
  if (await deps.settleObservedCancel(job.owner, job.repo, job.issueNumber, deps.issueJobKey(job))) {
    await abandonWorkerProvenance(store, row.id, "job cancelled before run without push");
    return "settled";
  }
  const current = await store.get(row.id);
  if (current?.state !== "leased" || current.leasedBy !== leasedBy) {
    logger(`${deps.issueJobKey(job)} cancelled`);
    await rependWorkerProvenance(store, row.id);
    return "settled";
  }
  await abandonProvenanceIntent(
    {
      provenance: store.provenance,
      provenanceJob: {
        jobId: row.id,
        jobKey: row.jobKey,
        delivery: row.delivery,
        kind: row.kind,
        forge: deps.effectiveForge ?? config.forge ?? "gitea",
        issueNumber: job.issueNumber,
      },
    } as never,
    "up-to-date",
    logger
  );
  const publishedRecovery = await store.markPublished(row.id, leasedBy, {
    state: "succeeded",
    reason: "up-to-date",
  });
  if (publishedRecovery.cancelled) {
    try {
      await cancelIssueWork({
        api: api as never,
        owner: job.owner,
        repo: job.repo,
        issueNumber: job.issueNumber,
        botUsername: config.botUsername,
        home: config.home,
        killPid: () => undefined,
      });
    } catch (err) {
      logger(`cancel cleanup failed ${deps.issueJobKey(job)}: ${errMsg(err)}`);
    }
    logger(`${deps.issueJobKey(job)} cancelled`);
    return "settled";
  }
  recordJobCompleted(row.kind as never, "succeeded");
  logger(`${deps.issueJobKey(job)} up-to-date`);
  await clearSitBestEffort(store.sits, job.owner, job.repo, job.issueNumber, logger);
  return "settled";
}
