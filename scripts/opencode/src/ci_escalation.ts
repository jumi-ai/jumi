// CI escalation: a follow-up worker can record that a named failing check
// cannot be fixed in this repository without narrowing the PR. The claim
// (check plus reason citing evidence and maintainer options) routes through
// the existing maintainer hold via one same-head followup-body review.

import { CI_FAILED_REASON, type CiFollowUpState, parseCiState } from "./ci.ts";
import { BODY_ONLY_REVIEW_ACTION } from "./review.ts";
import type { SkipLatchKey, SkipLatchStore } from "./skip_latches.ts";
import { skipLatchesFor } from "./skip_latches.ts";
import type { ReviewJob } from "./types.ts";
import { errorMessage } from "./util/error.ts";

const MAX_ESCALATION_CHECK_CHARS = 200;
const MAX_ESCALATION_REASON_CHARS = 2000;

export interface CiEscalation {
  sha: string;
  check: string;
  reason: string;
}

function validateEscalationCheck(check: unknown): { ok: true; check: string } | { ok: false; error: string } {
  if (typeof check !== "string") return { ok: false, error: "check is required" };
  const trimmed = check.replaceAll("\0", "").trim();
  if (!trimmed) return { ok: false, error: "check is required" };
  if (trimmed.length > MAX_ESCALATION_CHECK_CHARS) {
    return { ok: false, error: `check is too long (max ${MAX_ESCALATION_CHECK_CHARS} chars)` };
  }
  return { ok: true, check: trimmed };
}

function validateEscalationReason(reason: unknown): { ok: true; reason: string } | { ok: false; error: string } {
  if (typeof reason !== "string") return { ok: false, error: "reason is required" };
  const trimmed = reason.replaceAll("\0", "").trim();
  if (!trimmed) return { ok: false, error: "reason is required" };
  if (trimmed.length > MAX_ESCALATION_REASON_CHARS) {
    return { ok: false, error: `reason is too long (max ${MAX_ESCALATION_REASON_CHARS} chars)` };
  }
  return { ok: true, reason: trimmed };
}

export function validateEscalation(input: {
  check?: unknown;
  reason?: unknown;
}): { ok: true; check: string; reason: string } | { ok: false; error: string } {
  const checked = validateEscalationCheck(input.check);
  if (!checked.ok) return checked;
  const reasoned = validateEscalationReason(input.reason);
  if (!reasoned.ok) return reasoned;
  return { ok: true, check: checked.check, reason: reasoned.reason };
}

function parseEscalations(value: unknown): CiEscalation[] {
  if (!Array.isArray(value)) return [];
  const out: CiEscalation[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { sha?: unknown; check?: unknown; reason?: unknown };
    if (typeof rec.sha !== "string" || !rec.sha) continue;
    if (typeof rec.check !== "string" || !rec.check.trim()) continue;
    out.push({
      sha: rec.sha.toLowerCase(),
      check: rec.check.trim(),
      reason: typeof rec.reason === "string" ? rec.reason : "",
    });
  }
  return out;
}

function escalationsFromCi(ci: unknown): CiEscalation[] {
  if (!ci || typeof ci !== "object") return [];
  return parseEscalations((ci as { escalations?: unknown }).escalations);
}

export async function recordEscalation(opts: {
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  sha: string;
  check: string;
  reason: string;
  now?: () => Date;
  skipLatches?: SkipLatchStore;
}): Promise<void> {
  const store = skipLatchesFor({ home: opts.home, ...(opts.skipLatches ? { skipLatches: opts.skipLatches } : {}) });
  const keys: SkipLatchKey[] = [{ owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber }];
  if (opts.prNumber !== opts.issueNumber) keys.push({ owner: opts.owner, repo: opts.repo, issueNumber: opts.prNumber });
  for (const key of keys) {
    const raw = (await store.get(key)).ci;
    const state = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const existing = escalationsFromCi(state);
    const next = existing.filter((entry) => !(entry.sha === opts.sha.toLowerCase() && entry.check === opts.check));
    next.push({ sha: opts.sha.toLowerCase(), check: opts.check, reason: opts.reason });
    await store.put(key, { ci: { ...state, escalations: next } });
  }
  void opts.now;
}

export async function removeEscalation(opts: {
  home: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  sha: string;
  check: string;
  skipLatches?: SkipLatchStore;
}): Promise<void> {
  const store = skipLatchesFor({ home: opts.home, ...(opts.skipLatches ? { skipLatches: opts.skipLatches } : {}) });
  const keys: SkipLatchKey[] = [{ owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber }];
  if (opts.prNumber !== opts.issueNumber) keys.push({ owner: opts.owner, repo: opts.repo, issueNumber: opts.prNumber });
  for (const key of keys) {
    const raw = (await store.get(key)).ci;
    const state = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const existing = escalationsFromCi(state);
    const next = existing.filter((entry) => !(entry.sha === opts.sha.toLowerCase() && entry.check === opts.check));
    if (next.length === existing.length) continue;
    await store.put(key, { ci: { ...state, escalations: next } });
  }
}

export function normalizeEscalationCheckName(name: string): string {
  return name.trim();
}

export async function escalationsForHead(
  store: SkipLatchStore,
  key: SkipLatchKey,
  sha: string
): Promise<CiEscalation[]> {
  const escalations = escalationsFromCi((await store.get(key)).ci);
  const lowered = sha.toLowerCase();
  return escalations.filter((entry) => entry.sha === lowered);
}

/** First stored escalation for this head whose check names one of `checkNames`. */
export function escalationMatchingChecks(
  escalations: readonly CiEscalation[],
  checkNames: readonly string[]
): CiEscalation | undefined {
  const normalized = new Set(checkNames.map((name) => normalizeEscalationCheckName(name)));
  return escalations.find((entry) => normalized.has(normalizeEscalationCheckName(entry.check)));
}

/**
 * Stable prefix of the parent-prepended escalation note. `publishReviewResult`
 * also recognizes this prefix inside persisted markdown so reclaimed reviews
 * stay under the same bypass enforcement as live ones.
 */
export const ESCALATION_NOTE_PREFIX = "The head is red and the follow-up worker escalated failing check `";

/**
 * Prepend the parent escalation note once. Every persist/publish path on an
 * escalated head must carry the note so a reclaimed review (published from
 * persisted markdown without the explicit flag) stays under the same bypass
 * enforcement via the markdown fallback.
 */
export function withEscalationNote(markdown: string, note: string | undefined): string {
  if (!note || markdown.includes(note)) return markdown;
  return `${note}\n\n${markdown}`;
}

/** Review prompt note for an escalated red head. */
export function escalationReviewNote(escalation: { check: string; reason: string }): string {
  return (
    `${ESCALATION_NOTE_PREFIX}${escalation.check}\` as not fixable ` +
    `in this repository without narrowing the PR. Verify the claim against the escalation reason and the ` +
    `failing logs: ${escalation.reason} If the claim holds, publish a success trailer with only ` +
    `\u2753 maintainer: items carrying the options. If it does not hold, publish a normal failing review.`
  );
}

/**
 * Escalated check named by a parent-prepended escalation note in review
 * markdown, if any. The note is injected parent-side, so a reviewer model
 * can neither plant it (planting only fails its own review) nor strip it.
 */
export function escalationBypassCheckFromMarkdown(markdown: string | undefined): string | undefined {
  if (!markdown) return undefined;
  const at = markdown.indexOf(ESCALATION_NOTE_PREFIX);
  if (at === -1) return undefined;
  const rest = markdown.slice(at + ESCALATION_NOTE_PREFIX.length);
  const end = rest.indexOf("`");
  if (end <= 0) return undefined;
  const check = rest.slice(0, end).trim();
  return check ? check : undefined;
}

/** Failure reason published when a bypassed review claims success with no open maintainer question. */
export function escalationBypassRejectionReason(check: string): string {
  return `Escalated red-CI claim for \`${check}\` needs an open \u2753 maintainer: question`;
}

/**
 * Code enforcement for the escalated red-CI bypass: a review that ran despite
 * `CI failed` may only succeed with at least one open maintainer question. A
 * success trailer with none is rejected (the caller forces failure) so a
 * reviewer that ignores the escalation note can never clear the red-CI gate
 * and launder the named check. An incomplete (unparsable/missing) trailer
 * cannot prove the maintainer question, so incomplete success is rejected
 * too: the bypass fails closed and the review posts failure instead of
 * success. Incomplete failure already fails on its own verdict.
 */
export function rejectedEscalationBypassCheck(input: {
  bypassCheck: string | undefined;
  verdictIncomplete: boolean;
  verdictState: "success" | "failure";
  openMaintainerQuestions: number;
}): string | undefined {
  if (input.bypassCheck === undefined) return undefined;
  if (input.verdictState !== "success") return undefined;
  if (!input.verdictIncomplete && input.openMaintainerQuestions > 0) return undefined;
  return input.bypassCheck;
}

/** Resolve the bypassed check (explicit flag, else persisted note) and enforce it. */
function resolveRejectedEscalationBypass(input: {
  escalationBypassCheck?: string | null;
  resultMarkdown?: string | null;
  verdictIncomplete: boolean;
  verdictState: "success" | "failure";
  openMaintainerQuestions: number;
}): string | undefined {
  const explicit = input.escalationBypassCheck?.trim();
  const bypassCheck = explicit ? explicit : escalationBypassCheckFromMarkdown(input.resultMarkdown ?? undefined);
  return rejectedEscalationBypassCheck({
    bypassCheck,
    verdictIncomplete: input.verdictIncomplete,
    verdictState: input.verdictState,
    openMaintainerQuestions: input.openMaintainerQuestions,
  });
}

/** Red-CI bypass decision for one `CI failed` skip. Returns the parent note
 * and check to record when a stored escalation for this head names a
 * currently failing check, else undefined. Short-circuits before any latch
 * read unless the action and reason are already the bypass shape, so a bare
 * body-only action never bypasses the gate. */
export async function bypassCiFailedForReviewIfEscalated(input: {
  home?: string;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  failedNames: readonly string[];
  action: string | undefined;
  skipReason: string | undefined;
  skipLatches?: SkipLatchStore;
}): Promise<{ note: string; check: string } | undefined> {
  if (input.action !== BODY_ONLY_REVIEW_ACTION || input.skipReason !== CI_FAILED_REASON) return undefined;
  const esc = await loadEscalationForCiSkip(input);
  if (esc === undefined || !shouldBypassCiFailedForReview(input.action, input.skipReason, esc)) return undefined;
  return { note: escalationReviewNote(esc), check: esc.check };
}

/** Effective verdict with the escalated red-CI bypass folded in. Keeps the
 * `publishReviewResult` precedence (blocking questions, then bypass
 * rejection, then the parsed trailer) in one place so callers stay small. */
export function selectEffectiveVerdictWithEscalationBypass(input: {
  escalationBypassCheck?: string | null;
  resultMarkdown?: string | null;
  verdictIncomplete: boolean;
  verdictState: "success" | "failure";
  verdictDescription: string;
  openMaintainerQuestions: number;
  blockingQuestions: number;
  blockingQuestionDescription: string;
  publishedFailureDescription: string;
  publishedSuccessDescription: string;
  hasBlockingContent: boolean;
}): { rejectedBypass: string | undefined; state: "success" | "failure"; description: string; incomplete: boolean } {
  const rejectedBypass = resolveRejectedEscalationBypass({
    escalationBypassCheck: input.escalationBypassCheck,
    resultMarkdown: input.resultMarkdown,
    verdictIncomplete: input.verdictIncomplete,
    verdictState: input.verdictState,
    openMaintainerQuestions: input.openMaintainerQuestions,
  });
  if (input.blockingQuestions > 0)
    return { rejectedBypass, state: "failure", description: input.blockingQuestionDescription, incomplete: false };
  if (rejectedBypass !== undefined)
    return {
      rejectedBypass,
      state: "failure",
      description: escalationBypassRejectionReason(rejectedBypass),
      incomplete: false,
    };
  if (input.verdictIncomplete)
    return { rejectedBypass, state: input.verdictState, description: input.verdictDescription, incomplete: true };
  if (input.verdictState === "failure") {
    if (input.hasBlockingContent)
      return { rejectedBypass, state: "failure", description: input.publishedFailureDescription, incomplete: false };
    // A failure trailer with no blocking content upgrades to success below.
    // Enforce the bypass in code on the upgrade path too so it can never
    // launder a bypassed red-CI check when no open maintainer question exists.
    const explicit = input.escalationBypassCheck?.trim();
    const upgradeBypassCheck = explicit
      ? explicit
      : escalationBypassCheckFromMarkdown(input.resultMarkdown ?? undefined);
    if (upgradeBypassCheck !== undefined && !input.verdictIncomplete && input.openMaintainerQuestions <= 0)
      return {
        rejectedBypass: upgradeBypassCheck,
        state: "failure",
        description: escalationBypassRejectionReason(upgradeBypassCheck),
        incomplete: false,
      };
    return { rejectedBypass, state: "success", description: input.publishedSuccessDescription, incomplete: false };
  }
  return { rejectedBypass, state: "success", description: input.publishedSuccessDescription, incomplete: false };
}

/** Stored escalation for this head naming a currently failing check, if any. Fails closed. */
async function loadEscalationForCiSkip(input: {
  home?: string;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  failedNames: readonly string[];
  skipLatches?: SkipLatchStore;
}): Promise<CiEscalation | undefined> {
  if (!input.home) return undefined;
  try {
    const store = skipLatchesFor({
      home: input.home,
      ...(input.skipLatches ? { skipLatches: input.skipLatches } : {}),
    });
    const stored = await escalationsForHead(
      store,
      { owner: input.owner, repo: input.repo, issueNumber: input.prNumber },
      input.headSha
    );
    return escalationMatchingChecks(stored, input.failedNames);
  } catch {
    return undefined;
  }
}

/**
 * Whether a red-CI skip must not apply. The body-only re-review runs
 * despite CI failed only when a stored escalation for this head names a
 * currently failing check. The escalation lookup (and its failure) stays at
 * the call site so a latch blip fails closed; this predicate requires the
 * matched escalation so a bare body-only action never bypasses the gate.
 */
export function shouldBypassCiFailedForReview(
  action: string | undefined,
  skipReason: string | undefined,
  escalation: { check: string } | undefined
): boolean {
  return action === BODY_ONLY_REVIEW_ACTION && skipReason === CI_FAILED_REASON && escalation !== undefined;
}

export interface EscalationReviewQueue {
  enqueue(job: ReviewJob): Promise<unknown> | unknown;
}

/**
 * Queue one same-head followup-body review even when no Jumi review exists yet.
 * Fail-closed: a missing queue or an enqueue failure throws so callers never
 * record the check handled or report success with no review queued.
 */
export async function queueEscalationReview(
  reviewQueue: EscalationReviewQueue | undefined,
  opts: { owner: string; repo: string; prNumber: number; headSha: string; prUpdatedAt?: string },
  log: (message: string) => void
): Promise<void> {
  if (!reviewQueue) {
    const message = `escalation review queue unavailable for ${opts.owner}/${opts.repo}#${opts.prNumber}`;
    log(message);
    throw new Error(message);
  }
  const job: ReviewJob = {
    delivery: `followup-body-${opts.prNumber}-${opts.headSha}`,
    owner: opts.owner,
    repo: opts.repo,
    prNumber: opts.prNumber,
    action: BODY_ONLY_REVIEW_ACTION,
    headSha: opts.headSha,
    receivedAt: new Date().toISOString(),
    ...(opts.prUpdatedAt ? { prUpdatedAt: opts.prUpdatedAt } : {}),
  };
  try {
    await reviewQueue.enqueue(job);
  } catch (err) {
    const detail = (err as Error)?.message ?? String(err);
    const message = `escalation review enqueue failed for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${detail}`;
    log(message);
    throw err instanceof Error ? err : new Error(message);
  }
}

export function buildEscalationSticky(check: string, reason: string): string {
  return (
    `Escalated failing check \`${check}\` as not fixable in this repository without narrowing the PR. ` +
    `No rerun; queuing a followup-body review for a maintainer decision.\n\n${reason}`
  );
}

/**
 * Revoke a rejected escalation: the escalated review published failure (a
 * normal failing review, or the enforced bypass rejection for a success
 * trailer with no open maintainer question), so the claim does not hold.
 * Removes the stored escalation and the handled mark for the named check
 * on this head, from both the working-issue and PR latch keys, so the next
 * round returns the check to today's rerun/stuck handling instead of
 * sitting suppressed forever. Keeping the escalation would filter the
 * check out of `unhandled` (snapshot) and out of the red-CI gate (review
 * bypass) with no maintainer question and no follow-up wake. Idempotent:
 * re-revoking a missing entry writes nothing.
 */
export async function revokeEscalationForRejectedReview(opts: {
  store: SkipLatchStore;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  sha: string;
  check: string;
  log?: (message: string) => void;
}): Promise<void> {
  const keys: SkipLatchKey[] = [{ owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber }];
  if (opts.prNumber !== opts.issueNumber) keys.push({ owner: opts.owner, repo: opts.repo, issueNumber: opts.prNumber });
  const loweredSha = opts.sha.toLowerCase();
  const normalizedCheck = normalizeEscalationCheckName(opts.check);
  for (const key of keys) {
    const state: CiFollowUpState = parseCiState((await opts.store.get(key)).ci);
    const existing = state.escalations ?? [];
    const next = existing.filter(
      (entry) => !(entry.sha === loweredSha && normalizeEscalationCheckName(entry.check) === normalizedCheck)
    );
    const handled = state.handled ?? [];
    const nextHandled = handled.filter(
      (entry) => !(entry.sha === loweredSha && entry.checkName.trim() === normalizedCheck)
    );
    if (next.length === existing.length && nextHandled.length === handled.length) continue;
    await opts.store.put(key, {
      ci: { ...state, escalations: next, handled: nextHandled, updatedAt: new Date().toISOString() },
    });
  }
  opts.log?.(
    `revoked rejected escalation for \`${opts.check}\` on ${opts.owner}/${opts.repo}#${opts.prNumber}@${opts.sha}`
  );
}

/**
 * Tail hook for `publishReviewResult`: revoke a rejected escalation once
 * the review has published. A bypassed review that publishes failure — a
 * normal failing review or the enforced bypass rejection — voids the
 * worker's "not fixable here" claim, so the stored escalation and the
 * handled mark for the named check must go: otherwise the check stays
 * filtered out of `unhandled` (snapshot) and out of the red-CI gate
 * (review bypass) forever, with no maintainer question and no follow-up
 * wake. An accepted claim holds via the maintainer count and keeps the
 * suppression, so a held review never revokes. Best-effort and fail-open:
 * the failing review already published, and the next round retries.
 */
export async function maybeRevokeRejectedEscalation(
  publish: {
    home?: string;
    skipLatches?: SkipLatchStore;
    escalationRevokeLatches?: SkipLatchStore;
    owner: string;
    repo: string;
    prNumber: number;
    expectedHeadSha: string;
    escalationBypassCheck?: string | null;
    resultMarkdown?: string | null;
  },
  closerIssueNumber: number,
  holdMaintainerCount: number,
  log: (message: string) => void
): Promise<void> {
  const explicit = publish.escalationBypassCheck?.trim();
  const check = explicit ? explicit : escalationBypassCheckFromMarkdown(publish.resultMarkdown ?? undefined);
  if (check === undefined || holdMaintainerCount > 0) return;
  const store =
    publish.skipLatches ??
    publish.escalationRevokeLatches ??
    (publish.home ? skipLatchesFor({ home: publish.home }) : undefined);
  if (!store) {
    log("escalation revoke skipped: no skip latch store");
    return;
  }
  try {
    await revokeEscalationForRejectedReview({
      store,
      owner: publish.owner,
      repo: publish.repo,
      issueNumber: closerIssueNumber,
      prNumber: publish.prNumber,
      sha: publish.expectedHeadSha,
      check,
      log,
    });
  } catch (err) {
    log(`escalation revoke failed: ${errorMessage(err)}`);
  }
}
