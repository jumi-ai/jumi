import { buildPiAttemptStamp, type PiAttemptRole, type PiAttemptStamp } from "./pi_attempt.ts";
import type { PiResolvedRoute } from "./pi_profiles.ts";
import type { Pull } from "./ports.ts";
import {
  discardPushObligationAfterFailedPush,
  type PushConfirmStore,
  recordPushObligationBeforePush,
} from "./push_confirm.ts";
import { errorMessage } from "./util/error.ts";
import { PR_CLOSED_OBSOLETE_REASON, PR_MERGED_OBSOLETE_REASON } from "./worker_pr_close.ts";

/**
 * Skip signal for a confirmed closed/merged pull at worker checkout or
 * publication. The parent settles it as a clean skip (never a retry): the
 * live forge state is authoritative, and a retained head branch must not keep
 * stale work alive.
 */
export class PiClosedPrSkip extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = "PiClosedPrSkip";
    this.reason = reason;
  }
}

/** Live forge state is authoritative: a non-open or merged pull is obsolete work. */
export function piClosedPrReason(pr: Pull): string | undefined {
  if (pr.merged) return PR_MERGED_OBSOLETE_REASON;
  if (pr.state !== "open") return PR_CLOSED_OBSOLETE_REASON;
  return undefined;
}

export interface PiPrHeadResolution {
  pr: Pull;
  headRef: string;
  headCloneUrl: string | null;
}

/**
 * Resolve the head for a Pi follow-up/conflict checkout, skipping confirmed closes.
 *
 * `validatePr`, when supplied, replaces the default closed/merged skip
 * for this read: it runs on the fetched detail before any close check
 * and throws `PiClosedPrSkip` for confirmed obsolete detail or an
 * ordinary error for malformed detail. Due infra-retry leases use it so
 * malformed detail (missing `state`, malformed `merged`, ...) fails
 * ordinarily instead of being misread as a confirmed close.
 */
export async function resolvePrHeadForPiCheckout(
  getPR: (owner: string, repo: string, prNumber: number) => Promise<Pull>,
  owner: string,
  repo: string,
  prNumber: number,
  opts?: { validatePr?: ((pr: Pull) => void) | undefined }
): Promise<PiPrHeadResolution> {
  const pr = await getPR(owner, repo, prNumber);
  if (opts?.validatePr) {
    opts.validatePr(pr);
  } else {
    const closedReason = piClosedPrReason(pr);
    if (closedReason) throw new PiClosedPrSkip(closedReason);
  }
  return { pr, headRef: pr.head.ref, headCloneUrl: pr.head.repo?.clone_url ?? null };
}

/**
 * Fetch a head ref with a close/delete race re-check. A confirmed close/merge
 * skips; a missing ref, auth error, or unavailable PR API is not proof of
 * closure, so the genuine open-PR failure propagates unchanged and keeps its
 * retry classification. Shared by the same-repo and fork checkout paths.
 */
export async function fetchPrHeadWithCloseRecheck(opts: {
  run: (args: string[], cwd: string) => Promise<unknown>;
  getPR: (owner: string, repo: string, prNumber: number) => Promise<Pull>;
  owner: string;
  repo: string;
  prNumber: number;
  workdir: string;
  args: string[];
}): Promise<void> {
  try {
    await opts.run(opts.args, opts.workdir);
  } catch (fetchErr) {
    let reread: Pull | undefined;
    try {
      reread = await opts.getPR(opts.owner, opts.repo, opts.prNumber);
    } catch {
      throw fetchErr;
    }
    const rereadReason = reread ? piClosedPrReason(reread) : undefined;
    if (rereadReason) throw new PiClosedPrSkip(rereadReason);
    throw fetchErr;
  }
}

/** Guarded-publication inputs: PR identity plus the push checkout. */
export interface PiPublishPrState {
  getPR: (owner: string, repo: string, prNumber: number) => Promise<Pull>;
  owner: string;
  repo: string;
  prNumber?: number;
  kind: string;
  jobHeadSha?: string;
  checkoutHeadSha?: string;
  log: (message: string) => void;
}

/** Pre-push recheck: closed/merged or moved head returns a skip reason. */
async function checkPrBeforePiPublish(
  state: Omit<PiPublishPrState, "prNumber"> & { prNumber: number }
): Promise<string | undefined> {
  let live: Pull;
  try {
    live = await state.getPR(state.owner, state.repo, state.prNumber);
  } catch (err) {
    state.log(
      "pi " + state.kind + " pre-push PR read failed: " + errorMessage(err) + "; not pushing without live PR state"
    );
    throw err;
  }
  const closedReason = piClosedPrReason(live);
  if (closedReason) return closedReason;
  const expectedHead = (state.checkoutHeadSha ?? state.jobHeadSha ?? "").trim();
  const liveHead = (live.head.sha ?? "").trim();
  if (expectedHead && liveHead && liveHead !== expectedHead) {
    return "PR head changed from " + expectedHead + " to " + liveHead;
  }
  return undefined;
}

/**
 * Guarded follow-up/conflict publication: recheck PR state and the expected
 * head, then push as an update of the existing expected head, fast-forward
 * only. A branch deleted in the check-to-push gap must not be recreated,
 * and a newer head must not be overwritten. The implement path still
 * creates its first branch and PR. Never weakens publish or permission
 * checks.
 */
export async function guardAndPushPiWorkerBranch(
  opts: PiPublishPrState & {
    run: (args: string[], cwd: string) => Promise<string>;
    workdir: string;
    branch: string;
    skipPush: boolean;
    /**
     * Durable push-confirmation obligation for existing-PR pushes (#1545):
     * recorded after every skip-producing guard check and immediately
     * before the Git write, like the legacy follow-up/conflict push.
     * Skips and suppressed pushes create nothing; a failed push discards
     * only its own generation and propagates. A missing or failing store
     * still permits the push.
     */
    pushConfirm?: PushConfirmStore | undefined;
  }
): Promise<{ status: "pushed" } | { status: "skipped"; reason: string }> {
  if (opts.kind !== "implement" && opts.prNumber !== undefined) {
    const skipReason = await checkPrBeforePiPublish({
      getPR: opts.getPR,
      owner: opts.owner,
      repo: opts.repo,
      prNumber: opts.prNumber,
      kind: opts.kind,
      ...(opts.jobHeadSha !== undefined ? { jobHeadSha: opts.jobHeadSha } : {}),
      ...(opts.checkoutHeadSha !== undefined ? { checkoutHeadSha: opts.checkoutHeadSha } : {}),
      log: opts.log,
    });
    if (skipReason !== undefined) return { status: "skipped", reason: skipReason };
  }
  if (opts.skipPush || opts.kind === "implement") return { status: "pushed" };
  const lsRemote = (await opts.run(["ls-remote", "origin", opts.branch], opts.workdir)).trim();
  const remoteHead = (lsRemote.split(/\s+/)[0] ?? "").trim();
  if (!remoteHead) {
    return { status: "skipped", reason: "pi worker skipped: remote branch " + opts.branch + " no longer exists" };
  }
  try {
    await opts.run(["merge-base", "--is-ancestor", remoteHead, "HEAD"], opts.workdir);
  } catch {
    return { status: "skipped", reason: "PR head changed from " + opts.branch + " tip to " + remoteHead };
  }
  const pushGeneration =
    opts.kind !== "implement" && opts.prNumber !== undefined
      ? await recordPushObligationBeforePush(
          {
            runConfiguredGit: (args, gitOpts) => opts.run(args, gitOpts.cwd),
            worktree: opts.workdir,
            env: {},
          },
          opts.pushConfirm,
          opts.owner,
          opts.repo,
          opts.prNumber,
          opts.branch,
          opts.log
        )
      : undefined;
  try {
    await opts.run(
      ["push", "--force-with-lease=" + opts.branch + ":" + remoteHead, "origin", opts.branch],
      opts.workdir
    );
  } catch (err) {
    await discardPushObligationAfterFailedPush(
      opts.pushConfirm,
      opts.owner,
      opts.repo,
      opts.prNumber ?? 0,
      pushGeneration
    );
    throw err;
  }
  return { status: "pushed" };
}

/** PiPersist-shaped skip writer for a checkout that hit a closed pull. */
export type PiSkipSaver = (result: { kind: "skip"; reason: string; piAttempt: PiAttemptStamp }) => Promise<void>;

/**
 * Settle a checkout that threw for a closed pull as a clean skip without
 * starting a session. Returns the skip result, or undefined when the error
 * is not a close (the caller rethrows). Live forge state stays authoritative.
 */
export async function settlePiClosedPrCheckoutSkip(opts: {
  err: unknown;
  saveSkip: PiSkipSaver;
  route: PiResolvedRoute;
  role: PiAttemptRole;
}): Promise<{ status: "skipped"; reason: string } | undefined> {
  if (!(opts.err instanceof PiClosedPrSkip)) return undefined;
  await opts.saveSkip({
    kind: "skip",
    reason: opts.err.reason,
    piAttempt: buildPiAttemptStamp({ route: opts.route, role: opts.role, outcome: "ok" }),
  });
  return { status: "skipped", reason: opts.err.reason };
}
