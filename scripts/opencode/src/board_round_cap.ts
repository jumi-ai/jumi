import { hasLabel } from "./assignee.ts";
import { MAX_CONFLICT_ROUNDS } from "./conflict.ts";
import { MAX_FOLLOWUP_ROUNDS } from "./followup.ts";
import { extractWorkingIssueNumber } from "./gitea_issues.ts";
import { reviewHasCurrentBlockingWork } from "./handover.ts";
import type { Pull } from "./ports.ts";
import { parseSkipWhy } from "./pr_decision.ts";
import { resolveRepoPolicy } from "./repo_policy.ts";
import type { IssueJobPayload, ReviewJobStore } from "./review_jobs.ts";
import type { RoundCapLatchedIssue } from "./round_cap_settlement.ts";
import type { RouterSitRecord } from "./router_sits.ts";

export type { RoundCapLatchedIssue };

import { TOO_MANY_FOLLOWUP_ROUNDS_REASON } from "./skip_why_texts.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Board-side round-cap feedback reset (#1420): live ceiling resolution, the
 * authorized-confirmation recheck, and missing-sit repair. The recheck runs
 * only on the GitHub factory with a wired forge seam; absent seaming keeps
 * the pre-existing unchecked stuck-kick contract. A failed lookup disables
 * the action for the request (503) without resetting anything.
 */

export interface BoardRepoForge {
  getPR(owner: string, repo: string, index: number): Promise<Record<string, unknown>>;
  getIssue?(owner: string, repo: string, index: number): Promise<Record<string, unknown>>;
  getRepo(owner: string, repo: string): Promise<{ default_branch?: string; clone_url?: string }>;
  getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<{ found: boolean; content?: string }>;
}

interface BoardFeedbackPolicy {
  ceiling: number;
  pickupLabel: string;
  cloneUrl: string;
  defaultBranch: string;
}

/** Effective ceiling + pickup label from the default-branch repo policy. Throws on unreadable evidence. */
async function resolveBoardFeedbackPolicy(
  forgeApi: BoardRepoForge,
  owner: string,
  repo: string,
  deploymentMaxFollowupRounds = MAX_FOLLOWUP_ROUNDS
): Promise<BoardFeedbackPolicy> {
  const repoInfo = await forgeApi.getRepo(owner, repo);
  const defaultBranch = repoInfo.default_branch?.trim() ? repoInfo.default_branch : "";
  const policy = await resolveRepoPolicy(
    { api: forgeApi as never, owner, repo, ref: defaultBranch },
    {
      trustedSenderLogins: undefined,
      followupIgnoreLogins: undefined,
      ignoreConflictsLabel: undefined,
      blockingQuestionAuthors: undefined,
      maxFollowupRounds: deploymentMaxFollowupRounds,
      maxConflictRounds: MAX_CONFLICT_ROUNDS,
    },
    { onUnreadable: "throw" }
  );
  if (policy.status === "invalid") {
    throw new Error(policy.error ?? "repo settings invalid");
  }
  return {
    ceiling: policy.maxFollowupRounds,
    pickupLabel: policy.pickupLabel,
    cloneUrl: repoInfo.clone_url ?? "",
    defaultBranch,
  };
}

/** Per-read ceiling resolver with a small per-repository cache; undefined off GitHub or without a forge seam. */
export function makeBoardFeedbackCeilingResolver(
  forgeApi: unknown,
  forgeKind: string | undefined,
  deploymentMaxFollowupRounds?: number
): ((owner: string, repo: string) => Promise<number | undefined>) | undefined {
  const api = forgeApi as BoardRepoForge | undefined;
  if (!api || (forgeKind ?? "").trim().toLowerCase() !== "github") return undefined;
  const cache = new Map<string, Promise<number | undefined>>();
  return (owner: string, repo: string) => {
    const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = resolveBoardFeedbackCeiling(api, owner, repo, deploymentMaxFollowupRounds);
      cache.set(key, pending);
    }
    return pending;
  };
}

/** True when a round-cap sit must show disabled feedback instead of a reset kick. */
export function isRoundCapFeedbackDisabled(
  sitReason: string,
  stuckReason: string,
  feedbackCeiling: number | undefined
): boolean {
  return (
    sitReason === "implement-latch" && stuckReason.trim() === TOO_MANY_FOLLOWUP_ROUNDS_REASON && feedbackCeiling === 0
  );
}

/** Ceiling-only read for board display; unknown (undefined) on any failure. */
async function resolveBoardFeedbackCeiling(
  forgeApi: BoardRepoForge,
  owner: string,
  repo: string,
  deploymentMaxFollowupRounds = MAX_FOLLOWUP_ROUNDS
): Promise<number | undefined> {
  try {
    return (await resolveBoardFeedbackPolicy(forgeApi, owner, repo, deploymentMaxFollowupRounds)).ceiling;
  } catch {
    return undefined;
  }
}

interface RoundCapKickPlan {
  closerPrNumber: number;
  headSha: string;
  kind: "follow-up" | "conflict";
  generation: number;
  payload: IssueJobPayload;
  reviewJobId: number;
}

type RoundCapKickPlanResult =
  { ok: true; plan: RoundCapKickPlan } | { ok: false; status: 409 | 422 | 503; error: string; code: string };

function isGoneError(err: unknown): boolean {
  return err instanceof Error && (/→ 404\b/.test(err.message) || /→ 410\b/.test(err.message));
}

function sameRepoPull(pr: Record<string, unknown>, owner: string, repo: string): boolean {
  const head = pr.head as { repo?: { full_name?: unknown } | null } | undefined;
  if (head?.repo === null) return false;
  const full = typeof head?.repo?.full_name === "string" ? head.repo.full_name.trim() : "";
  if (full) return full.toLowerCase() === `${owner}/${repo}`.toLowerCase();
  return true;
}

async function readMaintainerWait(
  store: ReviewJobStore,
  owner: string,
  repo: string,
  prNumber: number
): Promise<boolean> {
  // A failed lookup propagates: the caller disables the kick for the request.
  const wait = await store.sits.getMaintainerWait?.(owner, repo, prNumber);
  return wait !== undefined;
}

/**
 * Recheck a round-cap feedback reset against live forge state. The caller
 * (board handler) has already confirmed the exact latch reason and the
 * implement-latch sit; this verifies ceiling, closer, head, blocking work,
 * issue pickup and holds, and builds the ordinary follow-up payload.
 */
async function planRoundCapFeedbackKick(deps: {
  store: ReviewJobStore;
  forgeApi: BoardRepoForge;
  owner: string;
  repo: string;
  issueNumber: number;
  deploymentMaxFollowupRounds?: number;
  logger: (message: string) => void;
  actor: string;
}): Promise<RoundCapKickPlanResult> {
  const { store, forgeApi, owner, repo, issueNumber } = deps;
  const unavailable = (err: unknown): RoundCapKickPlanResult => {
    deps.logger(
      `stuck kick forge unavailable actor=${deps.actor} ${owner}/${repo}#${issueNumber}: ${errorMessage(err)}`
    );
    return { ok: false, status: 503, error: "forge unavailable", code: "unavailable" };
  };
  let policy: BoardFeedbackPolicy;
  let latch: Awaited<ReturnType<ReviewJobStore["readIssueSkipLatch"]>>;
  try {
    policy = await resolveBoardFeedbackPolicy(
      forgeApi,
      owner,
      repo,
      deps.deploymentMaxFollowupRounds ?? MAX_FOLLOWUP_ROUNDS
    );
    latch = await store.readIssueSkipLatch(owner, repo, issueNumber);
  } catch (err) {
    return unavailable(err);
  }
  if (policy.ceiling <= 0) {
    return {
      ok: false,
      status: 422,
      error:
        "Follow-up feedback is disabled: the effective follow-up round limit is 0. Raise the limit before resetting the latch.",
      code: "not-kickable",
    };
  }
  if (!forgeApi.getIssue) return unavailable(new Error("forge issue lookup unavailable"));
  let issue: Record<string, unknown>;
  try {
    issue = await forgeApi.getIssue(owner, repo, issueNumber);
  } catch (err) {
    return unavailable(err);
  }
  if (String(issue.state ?? "").toLowerCase() !== "open") {
    return { ok: false, status: 409, error: "Kick is stale: the working issue is not open.", code: "stale-kick" };
  }
  if (!hasLabel(issue as { labels?: Array<string | { name?: string }> | null }, policy.pickupLabel)) {
    return {
      ok: false,
      status: 409,
      error: "Kick is stale: the working issue is no longer picked up.",
      code: "stale-kick",
    };
  }
  const candidates: number[] = [];
  const addCandidate = (n: unknown): void => {
    if (typeof n === "number" && Number.isInteger(n) && n > 0 && !candidates.includes(n)) candidates.push(n);
  };
  const cells = await store.skipLatches.get({ owner, repo, issueNumber });
  const followup = cells.followup as { prNumber?: unknown } | null;
  addCandidate(followup?.prNumber);
  let reviews: Awaited<ReturnType<ReviewJobStore["listTerminalReviews"]>> = [];
  try {
    reviews = await store.listTerminalReviews();
  } catch (err) {
    return unavailable(err);
  }
  const mine = reviews
    .filter(
      (row) =>
        row.owner.toLowerCase() === owner.toLowerCase() &&
        row.repo.toLowerCase() === repo.toLowerCase() &&
        row.state === "succeeded"
    )
    .sort((a, b) => b.id - a.id);
  for (const row of mine) addCandidate(row.prNumber);
  const followUps = (await store.listTerminalFollowUps?.()) ?? [];
  for (const row of followUps) {
    if (row.issueNumber === issueNumber) addCandidate(row.prNumber);
  }
  for (const prNumber of candidates) {
    let pr: Record<string, unknown>;
    try {
      pr = await forgeApi.getPR(owner, repo, prNumber);
    } catch (err) {
      if (isGoneError(err)) continue;
      return unavailable(err);
    }
    if (String(pr.state ?? "").toLowerCase() !== "open" || pr.merged === true || pr.draft === true) continue;
    if (extractWorkingIssueNumber(pr as unknown as Pull) !== issueNumber) continue;
    if (!sameRepoPull(pr, owner, repo)) continue;
    const head = pr.head as { sha?: unknown } | undefined;
    const headSha = typeof head?.sha === "string" ? head.sha.trim() : "";
    if (!headSha) continue;
    const reviewRow = mine.find((row) => row.prNumber === prNumber);
    if (!reviewRow) continue;
    if ((reviewRow.headSha ?? "").trim() !== headSha) continue;
    if (reviewRow.harnessMode && reviewRow.harnessMode !== "pi") continue;
    if (!reviewHasCurrentBlockingWork(reviewRow.resultMarkdown, reviewRow.resultJson)) continue;
    if (await readMaintainerWait(store, owner, repo, prNumber)) {
      return {
        ok: false,
        status: 409,
        error: "Kick refused: an unresolved maintainer hold owns this pull; resetting would erase it.",
        code: "conflict",
      };
    }
    const mergeable = pr.mergeable === false ? false : pr.mergeable === true ? true : null;
    const kind: RoundCapKickPlan["kind"] =
      mergeable === false || parseSkipWhy(TOO_MANY_FOLLOWUP_ROUNDS_REASON).kickKind === "conflict"
        ? "conflict"
        : "follow-up";
    return {
      ok: true,
      plan: {
        closerPrNumber: prNumber,
        headSha,
        kind,
        generation: latch.generation,
        reviewJobId: reviewRow.id,
        payload: {
          issueNumber,
          title: typeof issue.title === "string" ? issue.title : "",
          body: typeof issue.body === "string" ? issue.body : "",
          htmlUrl: typeof issue.html_url === "string" ? issue.html_url : "",
          issueUpdatedAt: typeof issue.updated_at === "string" ? issue.updated_at : "",
          defaultBranch: policy.defaultBranch || "main",
          cloneUrl: policy.cloneUrl,
          action: "review-failure",
          trigger: { event: "review-failure", sender: "jumi" },
        },
      },
    };
  }
  return {
    ok: false,
    status: 409,
    error: "Kick is stale: no live open closer with current blocking work on its head.",
    code: "stale-kick",
  };
}

/**
 * Restore missing implement-latch sits for round-cap latched issues with no
 * competing in-flight work and no stronger sit. A failed remember leaves
 * the latch intact for the next board read. Returns the restored records.
 */
async function repairRoundCapSits(input: {
  latched: readonly RoundCapLatchedIssue[];
  sits: readonly RouterSitRecord[];
  busyKeys: ReadonlySet<string>;
  remember(owner: string, repo: string, issueNumber: number): Promise<void>;
}): Promise<RouterSitRecord[]> {
  const existing = new Set(
    input.sits.map((sit) => `${sit.owner.toLowerCase()}/${sit.repo.toLowerCase()}#${sit.number}`)
  );
  const restored: RouterSitRecord[] = [];
  for (const entry of input.latched) {
    const key = `${entry.owner.toLowerCase()}/${entry.repo.toLowerCase()}#${entry.issueNumber}`;
    if (existing.has(key) || input.busyKeys.has(key)) continue;
    try {
      await input.remember(entry.owner, entry.repo, entry.issueNumber);
    } catch {
      continue;
    }
    const now = Date.now();
    restored.push({
      owner: entry.owner,
      repo: entry.repo,
      number: entry.issueNumber,
      reason: "implement-latch",
      decidedAt: now,
      updatedAt: now,
    });
    existing.add(key);
  }
  return restored;
}

export { TOO_MANY_FOLLOWUP_ROUNDS_REASON };

/** Confirm texts naming the job a stuck kick actually queues. */
export const STUCK_FOLLOWUP_EFFECT = "Clear the stuck latch and queue follow-up on the open closer";
export const STUCK_CONFLICT_EFFECT = "Clear the stuck latch and queue conflict resolution on the open closer";

/**
 * Board-read repair entry: restore missing round-cap sits for latched
 * issues with no competing in-flight work. Never throws to the caller.
 */
export async function repairBoardRoundCapSits(
  store: {
    listRoundCapLatchedIssues?(limit?: number): Promise<RoundCapLatchedIssue[]>;
    sits: { remember?(owner: string, repo: string, number: number, reason: "implement-latch"): Promise<void> };
  },
  sits: readonly RouterSitRecord[],
  busyKeys: ReadonlySet<string>
): Promise<RouterSitRecord[]> {
  try {
    const latched = await store.listRoundCapLatchedIssues?.(200);
    if (!latched?.length || !store.sits.remember) return [];
    return await repairRoundCapSits({
      latched,
      sits,
      busyKeys,
      remember: (o, r, n) => store.sits.remember!(o, r, n, "implement-latch"),
    });
  } catch {
    return [];
  }
}

export type RoundCapKickArgs = {
  closerPrNumber: number;
  headSha: string;
  mergeable?: boolean;
  syntheticPayload: IssueJobPayload;
  terminalReviewJobId: number;
  expectedGeneration: number;
  expectedSkipReason: string;
};

export type RoundCapKickPreparation =
  { response: { status: number; body: Record<string, unknown> } } | { kickArgs: RoundCapKickArgs };

/** Board-handler entry for the live recheck; see prepareRoundCapFeedbackKick. */
export async function prepareBoardRoundCapKick(
  store: ReviewJobStore,
  forgeApi: BoardRepoForge | undefined,
  kickOpts: { forge?: string; maxFollowupRounds?: number } | undefined,
  item: { owner: string; repo: string; number: number },
  confirmedEffect: string | undefined,
  logger: (message: string) => void,
  actor: string
): Promise<RoundCapKickPreparation | undefined> {
  try {
    return await prepareRoundCapFeedbackKick({
      store,
      forgeApi,
      forgeKind: kickOpts?.forge,
      owner: item.owner,
      repo: item.repo,
      issueNumber: item.number,
      confirmedEffect,
      deploymentMaxFollowupRounds: kickOpts?.maxFollowupRounds,
      logger,
      actor,
    });
  } catch (err) {
    logger(`stuck kick unavailable: ${errorMessage(err)}`);
    return { response: { status: 503, body: { error: "queue unavailable" } } };
  }
}

async function prepareRoundCapFeedbackKick(input: {
  store: ReviewJobStore;
  forgeApi?: BoardRepoForge;
  forgeKind?: string;
  owner: string;
  repo: string;
  issueNumber: number;
  confirmedEffect?: string;
  deploymentMaxFollowupRounds?: number;
  logger: (message: string) => void;
  actor: string;
}): Promise<RoundCapKickPreparation | undefined> {
  if (!input.forgeApi || (input.forgeKind ?? "").trim().toLowerCase() !== "github") return undefined;
  const { store, owner, repo, issueNumber } = input;
  let sit: Awaited<ReturnType<ReviewJobStore["sits"]["get"]>>;
  try {
    sit = await store.sits.get(owner, repo, issueNumber);
  } catch (err) {
    input.logger(`stuck kick unavailable: ${errorMessage(err)}`);
    return { response: { status: 503, body: { error: "queue unavailable" } } };
  }
  if (!sit || sit.reason !== "implement-latch") return undefined;
  let latch: Awaited<ReturnType<ReviewJobStore["readIssueSkipLatch"]>>;
  try {
    latch = await store.readIssueSkipLatch(owner, repo, issueNumber);
  } catch (err) {
    input.logger(`stuck kick unavailable: ${errorMessage(err)}`);
    return { response: { status: 503, body: { error: "queue unavailable" } } };
  }
  if (latch.skipReason !== TOO_MANY_FOLLOWUP_ROUNDS_REASON) return undefined;
  const planned = await planRoundCapFeedbackKick({
    store,
    forgeApi: input.forgeApi,
    owner,
    repo,
    issueNumber,
    ...(input.deploymentMaxFollowupRounds !== undefined
      ? { deploymentMaxFollowupRounds: input.deploymentMaxFollowupRounds }
      : {}),
    logger: input.logger,
    actor: input.actor,
  });
  if (!planned.ok) {
    if (planned.status !== 503) {
      input.logger(`stuck kick ${planned.code} actor=${input.actor} ${owner}/${repo}#${issueNumber}: ${planned.error}`);
    }
    return { response: { status: planned.status, body: { error: planned.error, code: planned.code } } };
  }
  const determinedEffect = planned.plan.kind === "conflict" ? STUCK_CONFLICT_EFFECT : STUCK_FOLLOWUP_EFFECT;
  if (input.confirmedEffect && input.confirmedEffect !== determinedEffect) {
    const error = `Job kind changed: this reset now queues ${planned.plan.kind} resolution. Refresh and confirm again.`;
    input.logger(`stuck kick conflict actor=${input.actor} ${owner}/${repo}#${issueNumber}: ${error}`);
    return { response: { status: 409, body: { error, code: "conflict" } } };
  }
  return {
    kickArgs: {
      closerPrNumber: planned.plan.closerPrNumber,
      headSha: planned.plan.headSha,
      ...(planned.plan.kind === "conflict" ? { mergeable: false } : {}),
      syntheticPayload: planned.plan.payload,
      terminalReviewJobId: planned.plan.reviewJobId,
      expectedGeneration: planned.plan.generation,
      expectedSkipReason: TOO_MANY_FOLLOWUP_ROUNDS_REASON,
    },
  };
}
