import { JUMI_REVIEW_CONTEXT } from "./ci.ts";
import { extractWorkingIssueNumber } from "./gitea_issues.ts";
import type { IssueApi } from "./ports.ts";
import type { SkipLatchKey, SkipLatchStore } from "./skip_latches.ts";
import {
  GITEA_STATUS_DESCRIPTION_MAX_BYTES,
  omitOpenCodeStderr,
  truncateStatusDescription,
} from "./status_description.ts";
import { errorMessage } from "./util/error.ts";

export interface SuggestionHold {
  consumed?: boolean;
  headSha?: string;
  count?: number;
}

export interface SuggestionHoldPrLike {
  title?: string;
  body?: string | null;
  head?: { ref?: string };
}

/** Working issue parsed from the PR text/branch, else the PR number: the one latch-key derivation. */
export function suggestionHoldIssueNumber(pr: SuggestionHoldPrLike, fallbackNumber: number): number {
  return extractWorkingIssueNumber({ title: pr.title ?? "", body: pr.body, head: pr.head }) ?? fallbackNumber;
}

export function suggestionHoldLatchKey(
  owner: string,
  repo: string,
  pr: SuggestionHoldPrLike,
  fallback: number
): SkipLatchKey {
  return { owner, repo, issueNumber: suggestionHoldIssueNumber(pr, fallback) };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

/** Read the one-hold flag from the `followup` latch cell. Missing means no hold yet. */
export async function readSuggestionHold(store: SkipLatchStore, key: SkipLatchKey): Promise<SuggestionHold> {
  const rec = await store.get(key);
  const hold = asRecord(asRecord(rec.followup).suggestionHold);
  return {
    ...(hold.consumed === true ? { consumed: true as const } : {}),
    ...(typeof hold.headSha === "string" && hold.headSha ? { headSha: hold.headSha as string } : {}),
    ...(typeof hold.count === "number" && Number.isSafeInteger(hold.count) && (hold.count as number) > 0
      ? { count: hold.count as number }
      : {}),
  };
}

/** Mark the one hold consumed for this skip-latch generation. Never clears until the generation bumps. */
export async function markSuggestionHoldConsumed(
  store: SkipLatchStore,
  key: SkipLatchKey,
  headSha: string,
  count: number
): Promise<void> {
  const rec = await store.get(key);
  const followup = asRecord(rec.followup);
  await store.put(key, {
    followup: {
      ...followup,
      suggestionHold: { consumed: true, headSha: headSha.toLowerCase(), count },
    },
  });
}

/** Consume unless already landed; call only once the forge holds `pending`. */
async function consumeSuggestionHoldIfOpen(
  store: SkipLatchStore,
  key: SkipLatchKey,
  headSha: string,
  count: number
): Promise<void> {
  const hold = await readSuggestionHold(store, key);
  if (hold.consumed) return;
  // A non-positive count burns the latch with a release no path can settle:
  // withhold the write and let bounded recovery retry the outstanding hold.
  if (!Number.isSafeInteger(count) || count <= 0) {
    throw new Error(`suggestion hold count must be a positive integer, got ${count}`);
  }
  await markSuggestionHoldConsumed(store, key, headSha, count);
}

/**
 * Consume the one hold, logging and throwing on failure. Call only once the
 * forge holds `pending`: throwing withholds settlement for bounded recovery.
 */
export async function consumeSuggestionHoldOrThrow(
  store: SkipLatchStore,
  key: SkipLatchKey,
  headSha: string,
  count: number,
  label: string,
  log: (message: string) => void
): Promise<void> {
  try {
    await consumeSuggestionHoldIfOpen(store, key, headSha, count);
  } catch (err) {
    const message = `suggestion hold consumption failed for ${label}: ${errorMessage(err)}`;
    log(message);
    throw new Error(message);
  }
}

export function suggestionHoldPendingDescription(count: number): string {
  return `${count} suggestion${count === 1 ? "" : "s"} waiting for follow-up`;
}

export function suggestionHoldCompletedDescription(count: number): string {
  return `${count} suggestion${count === 1 ? "" : "s"} (follow-up completed)`;
}

export function suggestionHoldSkippedDescription(count: number, reason: string): string {
  const clean = reason.trim() || "follow-up skipped";
  return `${count} suggestion${count === 1 ? "" : "s"} (follow-up skipped: ${clean})`;
}

function holdStatusDescription(description: string): string {
  return truncateStatusDescription(omitOpenCodeStderr(description), { maxBytes: GITEA_STATUS_DESCRIPTION_MAX_BYTES });
}

export interface HoldStatusApi {
  createCommitStatus(
    owner: string,
    repo: string,
    sha: string,
    status: {
      state: "success" | "pending" | "failure" | "error" | "warning";
      context?: string;
      description?: string;
      target_url?: string;
    }
  ): Promise<unknown>;
}

/**
 * Narrow port for the one status write the hold needs. The optional `getIssue`
 * only lets `IssueApi` holders satisfy the weak-type check; it is never read.
 */
export type HoldStatusPort = Partial<HoldStatusApi> & Partial<Pick<IssueApi, "getIssue">>;

/** Resolve a held `pending` to `success` with a note. Throws on failure. */
export async function postSuggestionHoldSuccessOrThrow(
  api: HoldStatusPort,
  owner: string,
  repo: string,
  headSha: string,
  description: string,
  targetUrl?: string
): Promise<void> {
  const create = api.createCommitStatus;
  if (typeof create !== "function") throw new Error("missing createCommitStatus");
  await create.call(api, owner, repo, headSha, {
    state: "success",
    context: JUMI_REVIEW_CONTEXT,
    description: holdStatusDescription(description),
    ...(targetUrl ? { target_url: targetUrl } : {}),
  });
}

/** Resolve a held `pending` to `success` with a note. Never throws. */
export async function postSuggestionHoldSuccess(
  api: HoldStatusPort,
  owner: string,
  repo: string,
  headSha: string,
  description: string,
  targetUrl?: string
): Promise<void> {
  try {
    await postSuggestionHoldSuccessOrThrow(api, owner, repo, headSha, description, targetUrl);
  } catch {
    // Best-effort: never fail the job on a status post.
  }
}
