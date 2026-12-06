/**
 * Pi first-open plus follow-up/conflict PR-body helpers (split from `pi_jobs.ts`
 * for the file-size ratchet): the pre-session `JUMI_PR.md` seed, the
 * first-open closing-policy formatter, plus the shared legacy refresh
 * builder live here so `pi_jobs.ts` keeps a single post-settlement call
 * site that cannot drift.
 */

import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  buildPullRequestBody,
  buildRefreshedWorkerPrBody,
  jumiPrBodyRegion,
  PR_DESCRIPTION_FILE,
  type RemainingItem,
  seedPullRequestDescription,
  wrapJumiPrBody,
} from "./implement.ts";
import type { IssueApi, Pull } from "./ports.ts";
import { isOwnerFileUnreadableError, loadRepoConventions } from "./repo_settings.ts";
import type { RunnerStamp } from "./runners.ts";
import { errorMessage } from "./util/error.ts";

type PrBodyApi = IssueApi & {
  getPR: (owner: string, repo: string, prNumber: number) => Promise<Pull>;
};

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
  workdir: string;
  log: (message: string) => void;
}): Promise<{ prSeed: string | null | undefined; closingKeyword: string | undefined; pr: Pull | undefined }> {
  let pr: Pull | undefined;
  let prSeed: string | null | undefined;
  try {
    pr = await (opts.api as PrBodyApi).getPR(opts.owner, opts.repo, opts.prNumber);
    try {
      const postedRegion = jumiPrBodyRegion(pr.body);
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
}): string {
  return wrapJumiPrBody(
    buildPullRequestBody(
      opts.issueNumber,
      opts.description,
      opts.runner,
      opts.secrets ?? [],
      opts.closingKeyword,
      opts.remaining
    )
  );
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
 * Follow-up/conflict body refresh for Pi workers: apply the session's
 * `jumi_set_pr_body` (tool-first, seed-guarded file fallback) through the
 * shared legacy refresh builder (`closing_keyword: refs` repos stay
 * non-closing, the adopted-PR original-title marker is preserved, and
 * publish secrets are redacted). A missing description or forge failure
 * only logs and never fails a good code fix. Pi has no follow-up latch, so
 * there is no persisted closing record to reuse: the builder falls back to
 * the live-body parse, which keeps a published `Refs` body non-closing on
 * the next round.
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
  log: (message: string) => void;
}): Promise<{ changed: boolean; headSha: string; prUpdatedAt?: string }> {
  const fallback = opts.fallbackHeadSha ?? "";
  if (opts.description == null || !opts.description.replaceAll("\0", "").trim()) {
    opts.log("PR body not refreshed: empty description");
    return { changed: false, headSha: fallback };
  }
  try {
    const live = await (opts.api as PrBodyApi).getPR(opts.owner, opts.repo, opts.prNumber);
    const liveHeadSha = live.head?.sha ?? fallback;
    const liveUpdatedAt =
      typeof live.updated_at === "string" && live.updated_at ? live.updated_at : undefined;
    const seen = {
      headSha: liveHeadSha,
      ...(liveUpdatedAt ? { prUpdatedAt: liveUpdatedAt } : {}),
    };
    const { body } = buildRefreshedWorkerPrBody({
      issueNumber: opts.issueNumber,
      description: opts.description,
      liveBody: live.body,
      prNumber: opts.prNumber,
      runner: opts.runner,
      secrets: opts.secrets ?? [],
      closingKeyword: opts.closingKeyword,
      remaining: opts.remaining,
    });
    if (body === live.body) {
      opts.log("PR body not refreshed: identical text");
      return { changed: false, ...seen };
    }
    await opts.api.updatePullRequestBody(opts.owner, opts.repo, opts.prNumber, body);
    return { changed: true, ...seen };
  } catch (err) {
    opts.log(
      `PR body not refreshed: forge error for ${opts.owner}/${opts.repo}#${opts.prNumber}: ${errorMessage(err)}`
    );
    return { changed: false, headSha: fallback };
  }
}
