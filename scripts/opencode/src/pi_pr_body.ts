/**
 * Pi first-open plus follow-up/conflict PR-body helpers (split from `pi_jobs.ts`
 * for the file-size ratchet): the pre-session `JUMI_PR.md` seed, the
 * first-open closing-policy formatter, plus the shared legacy refresh
 * builder live here so `pi_jobs.ts` keeps a single post-settlement call
 * site that cannot drift.
 */

import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { githubPrReadWaitErrorFrom, validateLivePrDetailForRetry } from "./github_pr_read.ts";
import {
  buildPullRequestBody,
  buildRefreshedWorkerPrBody,
  jumiPrBodyRegion,
  PR_BODY_FENCE_END,
  PR_BODY_FENCE_START,
  PR_DESCRIPTION_FILE,
  type RemainingItem,
  replaceJumiPrBodyRegion,
  seedPullRequestDescription,
  wrapJumiPrBody,
} from "./implement.ts";
import { parseEffectiveInfraMarker } from "./pi_pool_hold.ts";
import { PiClosedPrSkip } from "./pi_pr_close.ts";
import type { IssueApi, Pull } from "./ports.ts";
import { isOwnerFileUnreadableError, loadRepoConventions } from "./repo_settings.ts";
import type { RunnerStamp } from "./runners.ts";
import { errorMessage } from "./util/error.ts";

type PrBodyApi = IssueApi & {
  getPR: (owner: string, repo: string, prNumber: number) => Promise<Pull>;
};

// Only the parent delimits its region: the two exact literals in worker prose
// are inert here while surrounding prose before/between/after is preserved.
function neutralizePiMarkers(text: string): string {
  if (!text.includes(PR_BODY_FENCE_START) && !text.includes(PR_BODY_FENCE_END)) return text;
  return text.replaceAll(PR_BODY_FENCE_START, "").replaceAll(PR_BODY_FENCE_END, "");
}

/** Parent verification receipts are single `Verify: ...` lines from `formatVerifyNote`. */
const PI_VERIFY_RECEIPT_RE = /^Verify:\s+(passed\b|failed\b|not run\b)/;

/** Whether a single line is a parent verification receipt. */
function isPiVerifyReceiptLine(line: string): boolean {
  return PI_VERIFY_RECEIPT_RE.test(line.trim());
}

/**
 * Strip parent receipt lines from worker prose. A copied seed line supplies
 * no new result: only the fresh `verifyNote` passed alongside the prose
 * ever becomes the owned receipt.
 */
function stripPiVerifyReceiptLines(text: string): string {
  if (!text.includes("Verify:")) return text.trim();
  const kept = text.split("\n").filter((line) => !isPiVerifyReceiptLine(line));
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Trimmed fresh parent result, or undefined when absent. */
function normalizePiVerifyNote(note: string | null | undefined): string | undefined {
  if (note == null) return undefined;
  const trimmed = note.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Read the pre-session posted Jumi region, stage it as the read-only
 * `JUMI_PR.md` seed (an untouched file counts as no result at
 * `resolveWorkerPrBody` time), and load the repo closing keyword.
 * Fail-open: a forge failure logs and returns undefined guards, preserving
 * the old unguarded fallback. An owner-file lookup error rethrows instead
 * of dropping owner entries.
 */
export async function preparePiWorkerPrSeed(opts: {
  api: IssueApi;
  owner: string;
  repo: string;
  prNumber: number;
  defaultBranch?: string;
  /** Fresh PR detail already validated by a visibility-deferred due lease. */
  pr?: Pull | undefined;
  /**
   * Ordinary GitHub follow-up PR-read deferral context (jumi#1445): when
   * eligible, a qualifying detail failure throws `GithubPrReadWaitError`
   * with its evidence intact instead of the fail-open undefined seed.
   */
  prReadRetry?: { eligible: boolean; prevError?: string | null | undefined; headSha?: string | undefined } | undefined;
  workdir: string;
  log: (message: string) => void;
}): Promise<{ prSeed: string | null | undefined; closingKeyword: string | undefined; pr: Pull | undefined }> {
  let pr: Pull | undefined = opts.pr;
  let prSeed: string | null | undefined;
  try {
    const live = pr ?? (await (opts.api as PrBodyApi).getPR(opts.owner, opts.repo, opts.prNumber));
    if (live == null || typeof (live as Pull).number !== "number") {
      opts.log(`pi pr seed unavailable for ${opts.owner}/${opts.repo}#${opts.prNumber}: pull request unreadable`);
      return { prSeed: undefined, closingKeyword: undefined, pr: undefined };
    }
    pr = live;
    if (opts.pr === undefined && opts.prReadRetry?.eligible && parseEffectiveInfraMarker(opts.prReadRetry.prevError)) {
      // Due infra-retry lease: the seed read must present well-formed
      // detail on the stored head. Malformed detail keeps the fail-open
      // undefined seed (the caller then fails ordinarily); confirmed
      // obsolete detail takes the existing skip signal.
      const validation = validateLivePrDetailForRetry(live, opts.prReadRetry.headSha ?? "", opts.prNumber);
      if (validation.status === "malformed") {
        opts.log(
          `pi pr seed unavailable for ${opts.owner}/${opts.repo}#${opts.prNumber}: pull request detail malformed (${validation.reason})`
        );
        return { prSeed: undefined, closingKeyword: undefined, pr: undefined };
      }
      if (validation.status === "obsolete") throw new PiClosedPrSkip(validation.reason);
    }
    try {
      // Null/omitted bodies normalize to empty (GitHub) / empty input (Gitea).
      const raw: unknown = (live as unknown as { body?: unknown }).body;
      const postedRegion = jumiPrBodyRegion(typeof raw === "string" ? raw : "");
      if (postedRegion != null) {
        prSeed = seedPullRequestDescription(postedRegion);
        await writeFile(join(opts.workdir, PR_DESCRIPTION_FILE), prSeed, "utf8");
      } else {
        prSeed = null;
        await rm(join(opts.workdir, PR_DESCRIPTION_FILE), { recursive: true, force: true }).catch(() => undefined);
      }
    } catch {
      prSeed = undefined;
    }
  } catch (err) {
    if (err instanceof PiClosedPrSkip) throw err;
    // Keep qualifying evidence through seed preparation (jumi#1445): a
    // GitHub PR-detail 5xx/timeout at this read defers the leased row
    // instead of collapsing into the fail-open undefined seed.
    const wait = githubPrReadWaitErrorFrom(err, opts.prReadRetry?.eligible === true);
    if (wait) throw wait;
    opts.log(`pi pr seed unavailable for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`);
    return { prSeed: undefined, closingKeyword: undefined, pr: undefined };
  }
  try {
    const conventions = await loadRepoConventions(
      opts.api as unknown as Parameters<typeof loadRepoConventions>[0],
      opts.owner,
      opts.repo,
      opts.defaultBranch ?? pr?.base?.ref ?? "",
      opts.log
    );
    return { prSeed, closingKeyword: conventions.closingKeyword, pr };
  } catch (err) {
    if (isOwnerFileUnreadableError(err)) throw err;
    return { prSeed, closingKeyword: undefined, pr };
  }
}

/** First-open body for Pi implements: publisher decides Fixes/Refs via the shared rule table. */
export function buildPiFirstPrBody(opts: {
  issueNumber: number;
  description: string;
  remaining?: readonly RemainingItem[] | null | undefined;
  runner: RunnerStamp;
  secrets?: readonly (string | undefined)[];
  closingKeyword?: string;
  verifyNote?: string | null | undefined;
}): string {
  const prose = stripPiVerifyReceiptLines(neutralizePiMarkers(opts.description ?? ""));
  const inner = buildPullRequestBody(
    opts.issueNumber,
    prose,
    opts.runner,
    opts.secrets ?? [],
    opts.closingKeyword,
    opts.remaining
  );
  const note = normalizePiVerifyNote(opts.verifyNote);
  if (!note) return wrapJumiPrBody(inner);
  return wrapJumiPrBody(`${inner.trim()}\n\n${note}`);
}

/** Repo closing keyword for a Pi first-open (fail-open default Fixes; an owner-file lookup error rethrows). */
export async function loadPiImplementClosingKeyword(opts: {
  api: IssueApi;
  owner: string;
  repo: string;
  defaultBranch: string;
  log: (message: string) => void;
}): Promise<string | undefined> {
  try {
    const conventions = await loadRepoConventions(
      opts.api as unknown as Parameters<typeof loadRepoConventions>[0],
      opts.owner,
      opts.repo,
      opts.defaultBranch,
      opts.log
    );
    return conventions.closingKeyword;
  } catch (err) {
    if (isOwnerFileUnreadableError(err)) throw err;
    return undefined;
  }
}

/**
 * Follow-up/conflict body refresh for Pi workers: `jumi_set_pr_body`
 * (tool-first, seed-guarded file fallback) through the shared legacy refresh
 * builder (refs policy, original-title marker, secret redaction). The fresh
 * parent verification result, when present, replaces the previous owned
 * receipt inside the region (including when the worker supplied no prose);
 * without a fresh result the rewritten prose omits the receipt. A copied
 * seed line never becomes a result. With neither prose nor result the write
 * is skipped. A missing description or forge failure only logs and never
 * fails a good code fix.
 */
export async function refreshPiWorkerPrBody(opts: {
  api: IssueApi;
  owner: string;
  repo: string;
  prNumber: number;
  issueNumber: number;
  description: string | null | undefined;
  remaining?: readonly RemainingItem[] | null | undefined;
  runner: RunnerStamp;
  secrets?: readonly (string | undefined)[];
  closingKeyword?: string;
  fallbackHeadSha?: string;
  verifyNote?: string | null | undefined;
  log: (message: string) => void;
}): Promise<{ changed: boolean; headSha: string; prUpdatedAt?: string }> {
  const fallback = opts.fallbackHeadSha ?? "";
  const prose = stripPiVerifyReceiptLines(neutralizePiMarkers(opts.description ?? ""));
  const hasProse = Boolean(prose.replaceAll("\0", "").trim());
  const freshNote = normalizePiVerifyNote(opts.verifyNote);
  if (!hasProse && !freshNote) {
    opts.log("PR body not refreshed: empty description");
    return { changed: false, headSha: fallback };
  }
  let live: Pull | null | undefined;
  try {
    live = await (opts.api as PrBodyApi).getPR(opts.owner, opts.repo, opts.prNumber);
  } catch (err) {
    opts.log(
      `PR body not refreshed: forge error for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`
    );
    return { changed: false, headSha: fallback };
  }
  if (live == null || typeof (live as Pull).number !== "number") {
    opts.log(`PR body not refreshed: pull request unreadable for ${opts.owner}/${opts.repo}#${opts.prNumber}`);
    return { changed: false, headSha: fallback };
  }
  // Null/omitted bodies normalize to empty; an empty body can take its first section.
  const raw: unknown = (live as unknown as { body?: unknown }).body;
  const liveBody = typeof raw === "string" ? raw : "";
  try {
    const seen = {
      headSha: live.head?.sha ?? fallback,
      ...(typeof live.updated_at === "string" && live.updated_at ? { prUpdatedAt: live.updated_at } : {}),
    };
    // Receipt-only refresh swaps just the owned receipt; rebuilding from "" drops prior prose.
    const liveRegion = !hasProse && freshNote ? jumiPrBodyRegion(liveBody) : undefined;
    const receiptBase = liveRegion !== undefined ? stripPiVerifyReceiptLines(liveRegion).trim() : undefined;
    const { body } = buildRefreshedWorkerPrBody({
      issueNumber: opts.issueNumber,
      description: hasProse ? prose : "",
      liveBody,
      prNumber: opts.prNumber,
      runner: opts.runner,
      secrets: opts.secrets ?? [],
      closingKeyword: opts.closingKeyword,
      remaining: opts.remaining,
    });
    const finalBody =
      receiptBase !== undefined && freshNote
        ? replaceJumiPrBodyRegion(liveBody, receiptBase ? `${receiptBase}\n\n${freshNote}` : freshNote)
        : freshNote
          ? replaceJumiPrBodyRegion(body, `${(jumiPrBodyRegion(body) ?? body).trim()}\n\n${freshNote}`)
          : body;
    if (finalBody === liveBody) {
      opts.log("PR body not refreshed: identical text");
      return { changed: false, ...seen };
    }
    const updated = await opts.api.updatePullRequestBody(opts.owner, opts.repo, opts.prNumber, finalBody);
    if (updated == null) throw new Error("pull request update failed");
    return { changed: true, ...seen };
  } catch (err) {
    opts.log(
      `PR body not refreshed: forge error for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`
    );
    return { changed: false, headSha: fallback };
  }
}
