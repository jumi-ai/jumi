import { hasLabel } from "./assignee.ts";
import { isBoardCandidateClosed } from "./board_recovery_closure.ts";
import { MAX_CONFLICT_ROUNDS } from "./conflict.ts";
import { MAX_FOLLOWUP_ROUNDS } from "./followup.ts";
import { parseSkipWhy } from "./pr_decision.ts";
import { resolveRepoPolicyAtRef } from "./repo_policy.ts";
import { isRepoUnreadableMergedLoad, type RepoMode } from "./repo_settings.ts";
import { resolveReviewFacts } from "./review_facts.ts";
import type { IssueJobPayload, ReviewJobStore } from "./review_jobs.ts";
import type { ReviewRecord } from "./review_verdict_store.ts";
import { type RoundCapCloserPull, roundCapCloserEligible } from "./round_cap_closer.ts";
import type { RoundCapLatchedIssue } from "./round_cap_settlement.ts";
import type { RoundCapSitRepairInput } from "./round_cap_sit_repair.ts";
import type { RouterSitRecord } from "./router_sits.ts";

export type { RoundCapLatchedIssue, RoundCapSitRepairInput };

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
  mode: RepoMode;
  pickupLabel: string;
  cloneUrl: string;
  defaultBranch: string;
  blockingQuestionAuthors: string[];
}

/** Effective ceiling + pickup label from the default-branch repo policy. Throws on unreadable evidence. */
async function resolveBoardFeedbackPolicy(
  forgeApi: BoardRepoForge,
  owner: string,
  repo: string,
  deploymentMaxFollowupRounds = MAX_FOLLOWUP_ROUNDS,
  deploymentBlockingQuestionAuthors?: readonly string[]
): Promise<BoardFeedbackPolicy> {
  const repoInfo = await forgeApi.getRepo(owner, repo);
  const defaultBranch = repoInfo.default_branch?.trim() ? repoInfo.default_branch : "";
  const policy = await resolveRepoPolicyAtRef({
    api: forgeApi as never,
    owner,
    repo,
    ref: defaultBranch,
    maxFollowupRounds: deploymentMaxFollowupRounds,
    maxConflictRounds: MAX_CONFLICT_ROUNDS,
    blockingQuestionAuthors: deploymentBlockingQuestionAuthors,
  });
  if (policy.status === "invalid") {
    throw new Error(policy.error ?? "repo settings invalid");
  }
  // An unreadable repository file (thrown through, or merged over the owner
  // file with safeguards) leaves the effective ceiling unknown: never reset
  // from the fallback/deployment ceiling (#1420).
  if (policy.status === "unreadable" || isRepoUnreadableMergedLoad(policy.load)) {
    throw new Error("repo settings unreadable");
  }
  return {
    ceiling: policy.maxFollowupRounds,
    mode: policy.mode,
    pickupLabel: policy.pickupLabel,
    cloneUrl: repoInfo.clone_url ?? "",
    defaultBranch,
    blockingQuestionAuthors: policy.blockingQuestionAuthors
      .map((login) => login.trim())
      .filter((login) => login !== ""),
  };
}

/**
 * Board-read effect cache lifetime. The resolver instances live on the
 * board handler, so without an expiry every 15s poll would rerun live
 * forge reads (and the per-sit closer scan) for every round-cap sit.
 */
const BOARD_ROUND_CAP_EFFECT_CACHE_TTL_MS = 30_000;

/**
 * Handler-lived ceiling resolver with a per-repository TTL cache; undefined
 * off GitHub or without a forge seam. Built once per board handler (next to
 * the effect resolver) so polls share one resolution per repository
 * instead of re-reading repo policy per request. A failed lookup resolves
 * `undefined` and is cached for the same TTL, so an unreadable repository
 * costs one resolution per TTL rather than one per poll; the confirmation
 * path always rechecks fresh and stays authoritative.
 */
export function makeBoardFeedbackCeilingResolver(
  forgeApi: unknown,
  forgeKind: string | undefined,
  deploymentMaxFollowupRounds?: number,
  deploymentBlockingQuestionAuthors?: readonly string[],
  cacheTtlMs = BOARD_ROUND_CAP_EFFECT_CACHE_TTL_MS
): ((owner: string, repo: string) => Promise<number | undefined>) | undefined {
  const api = forgeApi as BoardRepoForge | undefined;
  if (!api || (forgeKind ?? "").trim().toLowerCase() !== "github") return undefined;
  const ttlMs = Number.isFinite(cacheTtlMs) && cacheTtlMs > 0 ? cacheTtlMs : 0;
  const cache = new Map<string, { expiresAt: number; pending: Promise<number | undefined> }>();
  return (owner: string, repo: string) => {
    const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now) return hit.pending;
    if (hit) cache.delete(key);
    const pending = resolveBoardFeedbackCeiling(
      api,
      owner,
      repo,
      deploymentMaxFollowupRounds,
      deploymentBlockingQuestionAuthors
    );
    cache.set(key, { expiresAt: now + ttlMs, pending });
    if (cache.size > 256) {
      for (const [cachedKey, entry] of cache) {
        if (entry.expiresAt <= now) cache.delete(cachedKey);
      }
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

/**
 * Board-read effect resolver for a round-cap sit (#1420): run the same live
 * plan the confirmation handler runs and name the job it would queue, so a
 * live unmergeable closer offers the conflict effect the handler requires
 * instead of the follow-up effect derived from the latch text alone.
 * Undefined (fall back to the reason-derived effect) on any refusal or
 * failed lookup; the confirmation recheck stays authoritative. Definitive
 * plans (including a stale no-closer refusal) are cached for the TTL;
 * failed lookups (503) are not cached and retry on the next read.
 */
export function makeBoardRoundCapEffectResolver(
  store: ReviewJobStore,
  forgeApi: unknown,
  forgeKind: string | undefined,
  deploymentMaxFollowupRounds?: number,
  deploymentBlockingQuestionAuthors?: readonly string[],
  cacheTtlMs = BOARD_ROUND_CAP_EFFECT_CACHE_TTL_MS
): ((owner: string, repo: string, issueNumber: number) => Promise<string | undefined>) | undefined {
  const api = forgeApi as BoardRepoForge | undefined;
  if (!api || (forgeKind ?? "").trim().toLowerCase() !== "github") return undefined;
  const ttlMs = Number.isFinite(cacheTtlMs) && cacheTtlMs > 0 ? cacheTtlMs : 0;
  const cache = new Map<string, { expiresAt: number; pending: Promise<string | undefined> }>();
  return (owner: string, repo: string, issueNumber: number) => {
    const key = `${owner.toLowerCase()}/${repo.toLowerCase()}#${issueNumber}`;
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now) return hit.pending;
    if (hit) cache.delete(key);
    const holder: { pending?: Promise<string | undefined> } = {};
    holder.pending = (async (): Promise<string | undefined> => {
      try {
        const planned = await planRoundCapFeedbackKick({
          store,
          forgeApi: api,
          owner,
          repo,
          issueNumber,
          ...(deploymentMaxFollowupRounds !== undefined ? { deploymentMaxFollowupRounds } : {}),
          ...(deploymentBlockingQuestionAuthors !== undefined ? { deploymentBlockingQuestionAuthors } : {}),
          logger: () => {},
          actor: "board-read",
        });
        if (!planned.ok) {
          // A 503 is transient evidence, not a plan: retry on the next read.
          if (planned.status === 503 && cache.get(key)?.pending === holder.pending) cache.delete(key);
          return undefined;
        }
        return planned.plan.kind === "conflict" ? STUCK_CONFLICT_EFFECT : STUCK_FOLLOWUP_EFFECT;
      } catch {
        if (cache.get(key)?.pending === holder.pending) cache.delete(key);
        return undefined;
      }
    })();
    const pending = holder.pending as Promise<string | undefined>;
    cache.set(key, { expiresAt: now + ttlMs, pending });
    if (cache.size > 256) {
      for (const [cachedKey, entry] of cache) {
        if (entry.expiresAt <= now) cache.delete(cachedKey);
      }
    }
    return pending;
  };
}

/**
 * Current blocking-work decision for the kick recheck (#1420): true/false
 * when the verdict is complete (blocking or green), undefined when the
 * evidence is incomplete or absent and the row must not decide.
 * Green/maintainer-only never qualifies as blocking.
 */
function reviewBlockingWorkDecision(
  markdown: string | null | undefined,
  record?: ReviewRecord | null,
  prAuthorLogin?: string | undefined | null,
  blockingAuthors?: readonly string[] | undefined | null
): boolean | undefined {
  if (!markdown && !record) return undefined;
  const facts = resolveReviewFacts({ body: markdown, record, prAuthorLogin, blockingAuthors }).facts;
  if (facts.viewIncomplete) return undefined;
  if (facts.viewState === "failure") return true;
  // An ordinary ❓ blocks only from an allowlisted author; a plain question
  // on a green review is advisory, never current blocking work.
  return facts.viewBlockingQuestionCount > 0;
}

/** Skip latch as the board read needs it: reason plus generation for the kick fence. */
export interface BoardSkipLatch {
  skipReason: string | null;
  generation?: number;
}

/** Best-effort stuck latch for an implement-latch sit. Never fails the board read. */
export async function stuckLatchForSit(
  store: { readIssueSkipLatch?: (owner: string, repo: string, issueNumber: number) => Promise<BoardSkipLatch> },
  sit: RouterSitRecord
): Promise<BoardSkipLatch> {
  if (sit.reason !== "implement-latch") return { skipReason: null };
  try {
    const latch = await store.readIssueSkipLatch?.(sit.owner, sit.repo, sit.number);
    return { skipReason: latch?.skipReason ?? null, generation: latch?.generation };
  } catch {
    return { skipReason: null };
  }
}

/** Live board-display resolvers shared by the HTTP and MCP board reads. */
export interface BoardDisplayResolvers {
  feedbackCeilingFor?: (owner: string, repo: string) => Promise<number | undefined>;
  roundCapEffectFor?: (owner: string, repo: string, issueNumber: number) => Promise<string | undefined>;
}

/**
 * Ceiling and planned effect for one round-cap sit row. Both stay undefined
 * off a round-cap latch or without the matching resolver.
 */
export async function resolveRoundCapSitDisplay(
  opts: BoardDisplayResolvers | undefined,
  sit: RouterSitRecord,
  stuckReason: string | null | undefined
): Promise<{ feedbackCeiling?: number; roundCapEffect?: string }> {
  if (sit.reason !== "implement-latch" || (stuckReason ?? "").trim() !== TOO_MANY_FOLLOWUP_ROUNDS_REASON) return {};
  const feedbackCeiling = opts?.feedbackCeilingFor
    ? await opts.feedbackCeilingFor(sit.owner, sit.repo).catch(() => undefined)
    : undefined;
  // A failed ceiling lookup (resolver present, ceiling unknown) would only
  // make the effect plan re-read the same unreadable policy and 503, so
  // skip it for this read; the confirmation recheck stays authoritative.
  const ceilingLookupFailed = opts?.feedbackCeilingFor !== undefined && feedbackCeiling === undefined;
  const roundCapEffect =
    opts?.roundCapEffectFor && feedbackCeiling !== 0 && !ceilingLookupFailed
      ? await opts.roundCapEffectFor(sit.owner, sit.repo, sit.number).catch(() => undefined)
      : undefined;
  return { feedbackCeiling, roundCapEffect };
}

/** Expected-latch fields a stuck confirmation sends back (reason + generation shown on the row). */
export function stuckKickExpectation(
  stuckReason: string | null | undefined,
  generation?: number
): { expectedSkipReason?: string; expectedGeneration?: number } {
  const trimmed = (stuckReason ?? "").trim();
  return {
    ...(trimmed !== "" ? { expectedSkipReason: trimmed } : {}),
    ...(generation !== undefined && Number.isInteger(generation) && generation >= 0
      ? { expectedGeneration: generation }
      : {}),
  };
}

/** Expected-latch fields kept from a peer board payload; anything malformed is dropped. */
export function peerKickExpectation(kick: { expectedSkipReason?: unknown; expectedGeneration?: unknown }): {
  expectedSkipReason?: string;
  expectedGeneration?: number;
} {
  const trimmed = typeof kick.expectedSkipReason === "string" ? kick.expectedSkipReason.trim() : "";
  const generation =
    typeof kick.expectedGeneration === "number" &&
    Number.isInteger(kick.expectedGeneration) &&
    kick.expectedGeneration >= 0
      ? kick.expectedGeneration
      : undefined;
  return {
    ...(trimmed !== "" ? { expectedSkipReason: trimmed.slice(0, 500) } : {}),
    ...(generation !== undefined ? { expectedGeneration: generation } : {}),
  };
}

/** Ceiling-only read for board display; unknown (undefined) on any failure. */
async function resolveBoardFeedbackCeiling(
  forgeApi: BoardRepoForge,
  owner: string,
  repo: string,
  deploymentMaxFollowupRounds = MAX_FOLLOWUP_ROUNDS,
  deploymentBlockingQuestionAuthors?: readonly string[]
): Promise<number | undefined> {
  try {
    return (
      await resolveBoardFeedbackPolicy(
        forgeApi,
        owner,
        repo,
        deploymentMaxFollowupRounds,
        deploymentBlockingQuestionAuthors
      )
    ).ceiling;
  } catch {
    return undefined;
  }
}

/** Terminal-per-pull rows fetched for closer discovery (newest first). */
const TERMINAL_REVIEW_SCAN_LIMIT = 500;
/** Recent terminal pulls added as closer candidates after the issue-linked ones. */
const MAX_TERMINAL_CLOSER_CANDIDATES = 50;
/** Parallelism for closer `getPR` fetches; evaluation stays in priority order. */
const CLOSER_PR_FETCH_CONCURRENCY = 8;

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
  deploymentBlockingQuestionAuthors?: readonly string[];
  logger: (message: string) => void;
  actor: string;
  /** First verified latch generation; the plan must not silently adopt a newer one. */
  verifiedGeneration?: number;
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
      deps.deploymentMaxFollowupRounds ?? MAX_FOLLOWUP_ROUNDS,
      deps.deploymentBlockingQuestionAuthors
    );
    latch = await store.readIssueSkipLatch(owner, repo, issueNumber);
  } catch (err) {
    return unavailable(err);
  }
  if (
    (deps.verifiedGeneration !== undefined && latch.generation !== deps.verifiedGeneration) ||
    latch.skipReason !== TOO_MANY_FOLLOWUP_ROUNDS_REASON
  ) {
    return {
      ok: false,
      status: 409,
      error: "Kick is stale: the latch changed since confirmation; refresh and confirm again.",
      code: "stale-kick",
    };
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
  if (policy.mode !== "full") {
    return {
      ok: false,
      status: 422,
      error: `Repository mode is ${policy.mode}: implementation work is restricted, so the feedback reset is refused. Set mode: full before resetting the latch.`,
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
  // Issue-linked candidates next, bounded by the per-number row window:
  // worker rows recorded against this issue name their pull directly.
  if (typeof store.listRowsForNumber === "function") {
    let issueRows: Awaited<ReturnType<ReviewJobStore["listRowsForNumber"]>>;
    try {
      issueRows = await store.listRowsForNumber(owner, repo, issueNumber, 50);
    } catch (err) {
      return unavailable(err);
    }
    for (const row of issueRows) {
      if (row.issueNumber === issueNumber) addCandidate(row.prNumber);
    }
  } else {
    const followUps = (await store.listTerminalFollowUps?.(200)) ?? [];
    for (const row of followUps) {
      if (row.issueNumber === issueNumber) addCandidate(row.prNumber);
    }
  }
  // Recent terminal reviews for this repository in ANY terminal state: the
  // per-pull projection keeps only the newest terminal row, so a succeeded
  // closer hiding behind a newer skipped/failed row must still surface as a
  // candidate (the per-candidate scan below filters to succeeded rows).
  // Newest-first and capped, so a board read never scans every pull ever
  // reviewed in the repository.
  let reviews: Awaited<ReturnType<ReviewJobStore["listTerminalReviews"]>> = [];
  try {
    reviews = await store.listTerminalReviews(TERMINAL_REVIEW_SCAN_LIMIT);
  } catch (err) {
    return unavailable(err);
  }
  const mine = reviews
    .filter((row) => row.owner.toLowerCase() === owner.toLowerCase() && row.repo.toLowerCase() === repo.toLowerCase())
    .sort((a, b) => b.id - a.id);
  const succeededByPr = new Map<number, typeof mine>();
  for (const row of mine) {
    if (row.state !== "succeeded") continue;
    const group = succeededByPr.get(row.prNumber) ?? [];
    group.push(row);
    succeededByPr.set(row.prNumber, group);
  }
  let terminalCandidates = 0;
  for (const row of mine) {
    if (terminalCandidates >= MAX_TERMINAL_CLOSER_CANDIDATES) break;
    const before = candidates.length;
    addCandidate(row.prNumber);
    if (candidates.length > before) terminalCandidates++;
  }
  // Fetch closer pulls in small parallel chunks, but evaluate them strictly
  // in priority order: a match or a non-gone forge error at an earlier
  // candidate decides before later candidates are considered, exactly as
  // the sequential scan did. Candidates after a match in the same chunk
  // are fetched but never evaluated.
  for (let offset = 0; offset < candidates.length; offset += CLOSER_PR_FETCH_CONCURRENCY) {
    const chunk = candidates.slice(offset, offset + CLOSER_PR_FETCH_CONCURRENCY);
    const fetched = await Promise.all(
      chunk.map(async (candidatePrNumber) => {
        try {
          return {
            ok: true as const,
            pr: (await forgeApi.getPR(owner, repo, candidatePrNumber)) as Record<string, unknown>,
          };
        } catch (err) {
          return { ok: false as const, error: err };
        }
      })
    );
    for (let fetchedIndex = 0; fetchedIndex < fetched.length; fetchedIndex++) {
      const prNumber = chunk[fetchedIndex] as number;
      const fetchedEntry = fetched[fetchedIndex];
      if (!fetchedEntry?.ok) {
        if (isGoneError(fetchedEntry?.error)) continue;
        return unavailable(fetchedEntry?.error);
      }
      const pr = fetchedEntry.pr;
      if (
        !roundCapCloserEligible({
          pull: pr as unknown as RoundCapCloserPull,
          owner,
          repo,
          issueNumber,
        })
      ) {
        continue;
      }
      const head = pr.head as { sha?: unknown; repo?: { full_name?: unknown } | null } | undefined;
      const headSha = typeof head?.sha === "string" ? head.sha.trim() : "";
      if (!headSha) continue;
      const succeededRows = [...(succeededByPr.get(prNumber) ?? [])];
      if (typeof store.listRowsForNumber === "function") {
        let recent: Awaited<ReturnType<ReviewJobStore["listRowsForNumber"]>>;
        try {
          recent = await store.listRowsForNumber(owner, repo, prNumber, 50);
        } catch (err) {
          return unavailable(err);
        }
        const seen = new Set(succeededRows.map((row) => row.id));
        for (const row of recent) {
          if (row.kind !== "review" || row.state !== "succeeded" || seen.has(row.id)) continue;
          if (row.owner.toLowerCase() !== owner.toLowerCase() || row.repo.toLowerCase() !== repo.toLowerCase()) {
            continue;
          }
          seen.add(row.id);
          succeededRows.push(row);
        }
        succeededRows.sort((a, b) => b.id - a.id);
      }
      const prAuthor =
        pr.user && typeof pr.user === "object" && typeof (pr.user as { login?: unknown }).login === "string"
          ? (pr.user as { login: string }).login
          : undefined;
      // Only the newest complete succeeded Pi verdict at the live head
      // decides this candidate: when it is green the candidate is refused
      // instead of falling back to an older blocking row at the same head.
      // Incomplete rows never decide; rows at prior heads (or from another
      // harness) are skipped.
      let reviewRow: (typeof succeededRows)[number] | undefined;
      for (const row of succeededRows) {
        if ((row.headSha ?? "").trim() !== headSha) continue;
        if (row.harnessMode && row.harnessMode !== "pi") continue;
        const blocking = reviewBlockingWorkDecision(
          row.resultMarkdown,
          row.resultJson,
          prAuthor,
          policy.blockingQuestionAuthors
        );
        if (blocking === undefined) continue;
        if (blocking) reviewRow = row;
        break;
      }
      if (!reviewRow) continue;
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
          generation: deps.verifiedGeneration ?? latch.generation,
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
 * competing in-flight work and no stronger sit. Existence is probed by key
 * (`sits.get`), never from the board's capped sits list: any sit already
 * stored for the issue — including one past the list cap — is left alone.
 * A failed probe or remember leaves the latch intact for the next board
 * read. Returns the restored records.
 */
async function repairRoundCapSits(input: {
  latched: readonly RoundCapLatchedIssue[];
  busyKeys: ReadonlySet<string>;
  /** Atomic store-side repair; preferred when the store implements it. */
  repairSit?(entry: RoundCapLatchedIssue): Promise<boolean>;
  getSit?(owner: string, repo: string, issueNumber: number): Promise<RouterSitRecord | undefined>;
  remember?(owner: string, repo: string, issueNumber: number): Promise<void>;
  /** Closed/suppressed latched issues are never resurrected (close handler cleared the sit deliberately). */
  isClosed?(entry: RoundCapLatchedIssue): Promise<boolean>;
}): Promise<RouterSitRecord[]> {
  const handled = new Set<string>();
  const restored: RouterSitRecord[] = [];
  for (const entry of input.latched) {
    const key = `${entry.owner.toLowerCase()}/${entry.repo.toLowerCase()}#${entry.issueNumber}`;
    if (handled.has(key) || input.busyKeys.has(key)) continue;
    try {
      if (input.isClosed && (await input.isClosed(entry))) {
        handled.add(key);
        continue;
      }
      let restoredNow = false;
      if (input.repairSit) {
        restoredNow = await input.repairSit(entry);
      } else if (input.getSit && input.remember) {
        if (await input.getSit(entry.owner, entry.repo, entry.issueNumber)) {
          handled.add(key);
          continue;
        }
        await input.remember(entry.owner, entry.repo, entry.issueNumber);
        restoredNow = true;
      }
      if (!restoredNow) {
        handled.add(key);
        continue;
      }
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
    handled.add(key);
  }
  return restored;
}

/** Confirm texts naming the job a stuck kick actually queues. */
export const STUCK_FOLLOWUP_EFFECT = "Clear the stuck latch and queue follow-up on the open closer";
export const STUCK_CONFLICT_EFFECT = "Clear the stuck latch and queue conflict resolution on the open closer";

/**
 * Board-read repair entry: restore missing round-cap sits for latched
 * issues with no competing in-flight work, probing each issue's sit by
 * key. Closed/suppressed issues are skipped (when the caller supplies
 * the board's closed-marker keys) so a close handler's sit clear is
 * never resurrected. Never throws to the caller.
 */
export async function repairBoardRoundCapSits(
  store: {
    listRoundCapLatchedIssues?(limit?: number): Promise<RoundCapLatchedIssue[]>;
    repairRoundCapSit?(input: RoundCapSitRepairInput): Promise<boolean>;
    sits: {
      get?(owner: string, repo: string, number: number): Promise<RouterSitRecord | undefined>;
      remember?(owner: string, repo: string, number: number, reason: "implement-latch"): Promise<void>;
    };
  },
  busyKeys: ReadonlySet<string>,
  closedKeys?: ReadonlySet<string>
): Promise<RouterSitRecord[]> {
  try {
    const latched = await store.listRoundCapLatchedIssues?.(200);
    const atomicRepair = typeof store.repairRoundCapSit === "function";
    if (!latched?.length || (!atomicRepair && (!store.sits.remember || typeof store.sits.get !== "function"))) {
      return [];
    }
    const closedSet = closedKeys ? new Set(closedKeys) : undefined;
    return await repairRoundCapSits({
      latched,
      busyKeys,
      ...(closedSet
        ? {
            isClosed: (entry: RoundCapLatchedIssue) =>
              isBoardCandidateClosed(store.sits, closedSet, entry.owner, entry.repo, entry.issueNumber),
          }
        : {}),
      ...(atomicRepair
        ? {
            repairSit: (entry: RoundCapLatchedIssue) =>
              store.repairRoundCapSit!({
                owner: entry.owner,
                repo: entry.repo,
                issueNumber: entry.issueNumber,
                generation: entry.generation,
                skipReason: entry.skipReason,
              }),
          }
        : {
            getSit: (o: string, r: string, n: number) => store.sits.get!(o, r, n),
            remember: (o: string, r: string, n: number) => store.sits.remember!(o, r, n, "implement-latch"),
          }),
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
  | { response: { status: number; body: Record<string, unknown> } }
  | { kickArgs: RoundCapKickArgs }
  | { expectedLatch: { expectedGeneration: number; expectedSkipReason: string } };

/** Board-handler entry for the live recheck; see prepareRoundCapFeedbackKick. */
export async function prepareBoardRoundCapKick(
  store: ReviewJobStore,
  forgeApi: BoardRepoForge | undefined,
  kickOpts: { forge?: string; maxFollowupRounds?: number; blockingQuestionAuthors?: readonly string[] } | undefined,
  item: {
    owner: string;
    repo: string;
    number: number;
    expectedSkipReason?: string;
    expectedGeneration?: number;
  },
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
      expectedSkipReason: item.expectedSkipReason,
      expectedGeneration: item.expectedGeneration,
      deploymentMaxFollowupRounds: kickOpts?.maxFollowupRounds,
      ...(kickOpts?.blockingQuestionAuthors !== undefined
        ? { deploymentBlockingQuestionAuthors: kickOpts.blockingQuestionAuthors }
        : {}),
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
  expectedSkipReason?: string;
  expectedGeneration?: number;
  deploymentMaxFollowupRounds?: number;
  deploymentBlockingQuestionAuthors?: readonly string[];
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
  // A confirmation that names the latch it was shown (reason and/or
  // generation from the board item) must still match the current latch:
  // a stale click never falls through to the unchecked legacy kick, which
  // would clear a different (e.g. conflict-cap) latch from terminal history.
  if (
    (input.expectedSkipReason !== undefined && latch.skipReason !== input.expectedSkipReason) ||
    (input.expectedGeneration !== undefined && latch.generation !== input.expectedGeneration)
  ) {
    const error = "Kick is stale: the latch changed since confirmation; refresh and confirm again.";
    input.logger(`stuck kick stale-kick actor=${input.actor} ${owner}/${repo}#${issueNumber}: ${error}`);
    return { response: { status: 409, body: { error, code: "stale-kick" } } };
  }
  const verifiedGeneration = latch.generation;
  if (latch.skipReason !== TOO_MANY_FOLLOWUP_ROUNDS_REASON) {
    if (!latch.skipReason || latch.skipReason.trim() === "") return undefined;
    // Another stuck latch on the GitHub factory: fence the legacy kick with
    // the current latch so a race after this read cannot clear a latch the
    // operator never confirmed, and refuse a confirmation whose effect no
    // longer names the job this reason queues.
    const determinedEffect =
      parseSkipWhy(latch.skipReason).kickKind === "conflict" ? STUCK_CONFLICT_EFFECT : STUCK_FOLLOWUP_EFFECT;
    if (input.confirmedEffect && input.confirmedEffect !== determinedEffect) {
      const error = `Job kind changed: this reset now queues ${parseSkipWhy(latch.skipReason).kickKind} resolution. Refresh and confirm again.`;
      input.logger(`stuck kick conflict actor=${input.actor} ${owner}/${repo}#${issueNumber}: ${error}`);
      return { response: { status: 409, body: { error, code: "conflict" } } };
    }
    return {
      expectedLatch: { expectedGeneration: latch.generation, expectedSkipReason: latch.skipReason },
    };
  }
  const planned = await planRoundCapFeedbackKick({
    store,
    forgeApi: input.forgeApi,
    owner,
    repo,
    issueNumber,
    ...(input.deploymentMaxFollowupRounds !== undefined
      ? { deploymentMaxFollowupRounds: input.deploymentMaxFollowupRounds }
      : {}),
    ...(input.deploymentBlockingQuestionAuthors !== undefined
      ? { deploymentBlockingQuestionAuthors: input.deploymentBlockingQuestionAuthors }
      : {}),
    logger: input.logger,
    actor: input.actor,
    verifiedGeneration,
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
      expectedGeneration: verifiedGeneration,
      expectedSkipReason: TOO_MANY_FOLLOWUP_ROUNDS_REASON,
    },
  };
}
