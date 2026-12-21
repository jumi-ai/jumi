import type { ServiceConfig } from "../../src/config.ts";
import type { Check, Comment, InlineComment, PullFile, PullReview, ReviewApi } from "../../src/ports.ts";
import type { PublishedReviewOutcome } from "../../src/review_effective.ts";
import type { MemoryReviewJobStore } from "../../src/review_jobs.ts";
import { makeReviewApi } from "../fakes/forge.ts";
import { makeBranch, makeComment, makeConfig, makeFile, makeJob, makePR, makeUser } from "../fixtures.ts";

/**
 * Shared recording-forge harness for Pi recovery policy tests
 * (`pi_review_outcome_policy.test.ts` and `pi_recovery_policy.test.ts`,
 * jumi#1382/#1443): a Gitea-flavored fake whose reviews, comments,
 * inlines and statuses the test seeds and asserts on, plus row seeding
 * through the real in-memory job store.
 */

export const OWNER = "kirmanak";
export const REPO = "demo";
export const BOT = "jumi";
export const RUNNER = "pi:route-a";
export const HEAD = "0123456789abcdef0123456789abcdef01234567";

let nextPr = 7;
let nextReq = 0;

/** Unique loopback model-server name for a one-shot Pi policy test. */
export function piPolicyLoopbackName(): string {
  return `jumi-pi-policy-${nextReq++}`;
}

export function cfg(overrides: Partial<ServiceConfig> = {}): ServiceConfig {
  return makeConfig({
    forge: "gitea",
    botUsername: BOT,
    blockingQuestionAuthors: [],
    automergeEnabled: false,
    allowedRepos: [],
    trustedSenderLogins: [],
    ...overrides,
  });
}

export interface ForgeEffects {
  reviews: PullReview[];
  comments: Comment[];
  inlines: InlineComment[];
  statuses: Check[];
  writes: { reviews: number; comments: number; statuses: number };
}

export function effects(): ForgeEffects {
  return {
    reviews: [],
    comments: [],
    inlines: [],
    statuses: [],
    writes: { reviews: 0, comments: 0, statuses: 0 },
  };
}

export function policyForge(
  state: ForgeEffects,
  opts: {
    ownerYaml?: string;
    repoYaml?: string;
    repoError?: string;
    repoFileError?: string;
    getPR?: () => Promise<ReturnType<typeof makePR>>;
    files?: PullFile[];
    prNumber?: number;
    listIssueTimeline?: NonNullable<ReviewApi["listIssueTimeline"]>;
  } = {}
): ReviewApi {
  let commentId = 100;
  return makeReviewApi({
    getRepo: async (_owner: string, repo: string) => {
      if (opts.repoError && repo === ".jumi") throw new Error(opts.repoError);
      // Pre-model GitHub visibility admission (jumi#1356) needs complete
      // public evidence on the repository detail read.
      return { default_branch: "main", private: false, visibility: "public" } as never;
    },
    getRepoFile: async (_owner: string, repo: string) => {
      if (opts.repoFileError && repo === REPO) throw new Error(opts.repoFileError);
      if (opts.repoError && repo === REPO) throw new Error(opts.repoError);
      if (repo === ".jumi" || repo === "jumi-config") {
        return opts.ownerYaml !== undefined ? { found: true, content: opts.ownerYaml } : { found: false };
      }
      if (repo === REPO) {
        return opts.repoYaml !== undefined ? { found: true, content: opts.repoYaml } : { found: false };
      }
      return { found: false };
    },
    getPR: async () =>
      opts.getPR
        ? await opts.getPR()
        : makePR({
            number: opts.prNumber ?? nextPr,
            head: makeBranch({ sha: HEAD }),
            user: makeUser({ login: "alice" }),
            state: "open",
            merged: false,
          }),
    ...(opts.listIssueTimeline ? { listIssueTimeline: opts.listIssueTimeline } : {}),
    getPRFiles: async () => opts.files ?? [makeFile({ filename: "src/demo.ts" })],
    listPullReviews: async () => state.reviews,
    listIssueComments: async () => state.comments,
    listPullReviewComments: async () => [...state.inlines],
    listCommitStatuses: async () => [{ id: 900, context: "build", status: "success" }, ...state.statuses] as Check[],
    createPullReview: async (_owner, _repo, _index, review) => {
      state.writes.reviews += 1;
      const body = (review as { body?: string }).body ?? "";
      state.reviews.push({
        id: state.reviews.length + 1,
        body,
        user: { login: BOT },
        state: "APPROVED",
        commit_id: HEAD,
      } as PullReview);
      return { id: state.reviews.length };
    },
    createIssueComment: async (_owner, _repo, _index, body) => {
      state.writes.comments += 1;
      const comment = makeComment({ id: ++commentId, body, user: makeUser({ login: BOT }) });
      state.comments.push(comment);
      return comment;
    },
    createCommitStatus: async (_owner, _repo, _sha, status) => {
      state.writes.statuses += 1;
      const check = {
        // Monotonic past directly seeded statuses (ids 800+rowId), so
        // `latestStatuses` settlement reads see this write as newest.
        id: state.statuses.reduce((max, seeded) => Math.max(max, seeded.id ?? 0), 0) + 1,
        context: status.context,
        state: status.state,
        description: status.description,
        target_url: status.target_url,
      } as Check;
      state.statuses.push(check);
      return status;
    },
  });
}

export async function seedRow(
  store: MemoryReviewJobStore,
  markdown: string,
  opts: { outcome?: PublishedReviewOutcome } = {}
) {
  const prNumber = nextPr++;
  nextReq += 1;
  await store.enqueue(
    makeJob({
      owner: OWNER,
      repo: REPO,
      prNumber,
      headSha: HEAD,
      delivery: `pi-policy-${nextReq}`,
    })
  );
  const leased = await store.lease("worker-1", 60_000);
  if (!leased) throw new Error("lease failed");
  await store.saveResult(leased.id, "worker-1", {
    kind: "markdown",
    markdown,
    runner: RUNNER,
    harnessMode: "pi",
    ...(opts.outcome ? { recoveryOutcome: opts.outcome } : {}),
  });
  const row = await store.get(leased.id);
  if (!row) throw new Error("row missing");
  return row;
}

export function statusesOf(state: ForgeEffects): Array<{ state?: string; description?: string }> {
  return state.statuses.map((status) => ({
    state: status.state ?? status.status,
    description: status.description,
  }));
}

export const QUESTION_ONLY = "src/demo.ts:1: ❓ q: why is this needed?\n<!-- jumi-check: success -->";
export const RISK_ONLY = "src/demo.ts:1: 🟡 risk: race in cache\n<!-- jumi-check: failure -->";
export const BUG_AND_RISK =
  "src/demo.ts:1: 🔴 bug: crash on empty input\nsrc/demo.ts:2: 🟡 risk: race in cache\n<!-- jumi-check: failure -->";
export const MAINTAINER_ONLY =
  "src/demo.ts:1: ❓ maintainer: please file the follow-up issue\n<!-- jumi-check: success -->";
export const SUGGESTION_AND_MAINTAINER =
  "src/demo.ts:1: ❓ maintainer: please file the follow-up issue\nsrc/demo.ts:2: 💡 simpler: one\n<!-- jumi-check: success -->";
export const ONE_SUGGESTION = "src/demo.ts:1: 💡 simpler: one\n<!-- jumi-check: success -->";
export const FAILURE_NO_FINDINGS = "src/demo.ts:1: ❓ q: why is this needed?\n<!-- jumi-check: failure -->";
export const SUGGESTIONS = [
  "src/demo.ts:1: 💡 simpler: one",
  "src/demo.ts:1: 💡 simpler: two",
  "src/demo.ts:1: 💡 simpler: three",
  "<!-- jumi-check: success -->",
].join("\n");
