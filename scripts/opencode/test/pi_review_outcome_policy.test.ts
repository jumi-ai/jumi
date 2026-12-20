import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServiceConfig } from "../src/config.ts";
import { settleFollowUpHold } from "../src/hold_settlement.ts";
import { type PiJobSeams, runPiReviewJob } from "../src/pi_jobs.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import { publishPiPersistedReview } from "../src/pi_recovery_publish.ts";
import type { Check, Comment, InlineComment, PullFile, PullReview, ReviewApi } from "../src/ports.ts";
import { parseRepoSettingsText } from "../src/repo_settings.ts";
import { derivePublishedReviewOutcome } from "../src/review_effective.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { effectivePolicyFromPublishPolicy, resolveReviewStatusHold } from "../src/review_publish_policy.ts";
import { MemorySkipLatchStore, type SkipLatchStore } from "../src/skip_latches.ts";
import {
  markSuggestionHoldConsumed,
  readSuggestionHold,
  suggestionHoldCompletedDescription,
} from "../src/suggestion_hold.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { makeBranch, makeComment, makeConfig, makeFile, makeJob, makePR, makeUser } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { makeLoopback } from "./harness/loopback.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const BOT = "jumi";
const RUNNER = "pi:route-a";
const HEAD = "0123456789abcdef0123456789abcdef01234567";

let nextPr = 7;
let nextReq = 0;

function cfg(overrides: Partial<ServiceConfig> = {}): ServiceConfig {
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

interface ForgeEffects {
  reviews: PullReview[];
  comments: Comment[];
  inlines: InlineComment[];
  statuses: Check[];
  writes: { reviews: number; comments: number; statuses: number };
}

function effects(): ForgeEffects {
  return {
    reviews: [],
    comments: [],
    inlines: [],
    statuses: [],
    writes: { reviews: 0, comments: 0, statuses: 0 },
  };
}

function policyForge(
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

async function seedRow(
  store: MemoryReviewJobStore,
  markdown: string,
  opts: { outcome?: ReturnType<typeof derivePublishedReviewOutcome> } = {}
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

interface OneShotSaved {
  kind: string;
  recoveryOutcome?: { state?: string; statusDescription?: string; postedState?: string };
}

async function runOneShotReview(opts: {
  severity: string;
  title: string;
  repoYaml?: string;
  forgeKind?: "gitea" | "github";
  prLabels?: Array<{ name: string }>;
  skipLatches?: MemorySkipLatchStore;
  timelineUnreadableBeforeVerdict?: boolean;
}): Promise<{
  result: Awaited<ReturnType<typeof runPiReviewJob>>;
  saved: OneShotSaved[];
  state: ForgeEffects;
  sessions: number;
}> {
  const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-outcome-policy-"));
  const catalog: PiProfileCatalog = {
    "route-a": {
      provider: "alpha",
      model: "m1",
      endpoint: "https://opencode.ai/zen/v1",
      fundingPool: "pool-a",
      payer: "payer-a",
      credentialRef: "env:FICTIONAL_A",
      scopes: ["public", "private"],
    },
  };
  try {
    return await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      await mkdir(join(workdir, "src"), { recursive: true });
      await writeFile(join(workdir, "src", "demo.ts"), "old\n");
      const state = effects();
      const api = policyForge(state, {
        prNumber: 7,
        ...(opts.repoYaml !== undefined ? { repoYaml: opts.repoYaml } : {}),
        getPR: async () =>
          makePR({
            number: 7,
            head: makeBranch({ sha: HEAD }),
            user: makeUser({ login: "alice" }),
            state: "open",
            merged: false,
            ...(opts.prLabels ? { labels: opts.prLabels } : {}),
          }),
        ...(opts.timelineUnreadableBeforeVerdict
          ? {
              listIssueTimeline: async () => {
                if (state.reviews.length === 0) throw new Error("timeline unreadable");
                return [{ event: "labeled", label: { name: "automerge" }, actor: { login: "alice" } }];
              },
            }
          : {}),
      });
      const saved: OneShotSaved[] = [];
      let sessions = 0;
      const seams: PiJobSeams = {
        sandboxAvailable: true,
        workdirForReview: workdir,
        sessionDepsFor: async () => {
          sessions += 1;
          const { runtime, model } = await makeLoopback(`jumi-pi-policy-${nextReq++}`, [
            {
              tool: "jumi_add_finding",
              args: { path: "src/demo.ts", line: 1, severity: opts.severity, title: opts.title, body: "explain" },
            },
            { tool: "jumi_set_verdict", args: { state: "success" } },
          ]);
          return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
        },
      };
      const result = await runPiReviewJob({
        owner: OWNER,
        repo: REPO,
        prNumber: 7,
        headSha: HEAD,
        ...(opts.forgeKind ? { forgeKind: opts.forgeKind } : {}),
        ...(opts.skipLatches ? { skipLatches: opts.skipLatches } : {}),
        config: {
          workdir,
          home: workdir,
          giteaUrl: "https://gitea.example",
          giteaToken: "fictional-token",
          botUsername: BOT,
          blockingQuestionAuthors: [],
          trustedSenderLogins: [],
          automergeRepos: [],
        },
        api,
        deployment: { mode: "pi", catalog, allowlist: ["route-a"] },
        persist: async (savedResult) => {
          saved.push(savedResult as never);
        },
        seams,
      });
      return { result, saved, state, sessions };
    });
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
}

function statusesOf(state: ForgeEffects): Array<{ state?: string; description?: string }> {
  return state.statuses.map((status) => ({
    state: status.state ?? status.status,
    description: status.description,
  }));
}

/** Seed the attributable top-level verdict for `row` exactly as the publisher wrote it. */
function seedAttributableVerdict(state: ForgeEffects, row: { id: number; prNumber: number }, markdown: string): void {
  state.reviews.push({
    id: 900 + row.id,
    body:
      `<!-- jumi-review:${OWNER}/${REPO}#${row.prNumber} -->\n` +
      `<!-- jumi-review-row: ${row.id} -->\n### Jumi review\n\nReviewed commit: \`${HEAD}\`\n\n${RUNNER}\n\n${markdown}\n`,
    user: { login: BOT },
    state: "APPROVED",
    commit_id: HEAD,
  } as PullReview);
}

/** Seed a commit status carrying `rowId`'s target fragment. */
function seedRowStatus(
  state: ForgeEffects,
  rowId: number | string,
  statusState: string,
  description: string,
  context = "jumi/opencode-review"
): void {
  state.statuses.push({
    id: 800 + Number(rowId),
    context,
    state: statusState,
    description,
    target_url: `https://gitea.example/${OWNER}/${REPO}/pulls/7#jumi-review-row-${rowId}`,
  } as Check);
}

function jumiStatuses(state: ForgeEffects): Array<{ state?: string; description?: string }> {
  return state.statuses
    .filter((status) => status.context === "jumi/opencode-review")
    .map((status) => ({ state: status.state ?? status.status, description: status.description }));
}

function heldSuggestionOutcome(): NonNullable<ReturnType<typeof derivePublishedReviewOutcome>> {
  const parsedSettings = parseRepoSettingsText("automerge: true\n");
  if (!parsedSettings.ok) throw new Error(`settings fixture invalid: ${parsedSettings.error}`);
  const outcome = derivePublishedReviewOutcome({
    markdown: ONE_SUGGESTION,
    runner: RUNNER,
    policy: {
      blockingQuestionAuthors: [],
      risksBlock: true,
      maintainerQuestionsHoldEnabled: true,
      suggestionCap: 5,
    },
    statusHold: {
      settingsForHold: { state: "valid", ...parsedSettings.settings },
      holdOptedIn: true,
      automergeEnabled: true,
      suggestionHoldLatch: "unconsumed",
    },
  });
  if (!outcome) throw new Error("held suggestion outcome missing");
  return outcome;
}

const QUESTION_ONLY = "src/demo.ts:1: ❓ q: why is this needed?\n<!-- jumi-check: success -->";
const RISK_ONLY = "src/demo.ts:1: 🟡 risk: race in cache\n<!-- jumi-check: failure -->";
const BUG_AND_RISK =
  "src/demo.ts:1: 🔴 bug: crash on empty input\nsrc/demo.ts:2: 🟡 risk: race in cache\n<!-- jumi-check: failure -->";
const MAINTAINER_ONLY = "src/demo.ts:1: ❓ maintainer: please file the follow-up issue\n<!-- jumi-check: success -->";
const SUGGESTION_AND_MAINTAINER =
  "src/demo.ts:1: ❓ maintainer: please file the follow-up issue\nsrc/demo.ts:2: 💡 simpler: one\n<!-- jumi-check: success -->";
const ONE_SUGGESTION = "src/demo.ts:1: 💡 simpler: one\n<!-- jumi-check: success -->";
const FAILURE_NO_FINDINGS = "src/demo.ts:1: ❓ q: why is this needed?\n<!-- jumi-check: failure -->";
const SUGGESTIONS = [
  "src/demo.ts:1: 💡 simpler: one",
  "src/demo.ts:1: 💡 simpler: two",
  "src/demo.ts:1: 💡 simpler: three",
  "<!-- jumi-check: success -->",
].join("\n");

describe("Pi review policy recovery (jumi#1382)", () => {
  test("normal one-shot saves the policy-derived effective outcome before publication", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "jumi-pi-outcome-policy-"));
    const catalog: PiProfileCatalog = {
      "route-a": {
        provider: "alpha",
        model: "m1",
        endpoint: "https://opencode.ai/zen/v1",
        fundingPool: "pool-a",
        payer: "payer-a",
        credentialRef: "env:FICTIONAL_A",
        scopes: ["public", "private"],
      },
    };
    try {
      await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
        await mkdir(join(workdir, "src"), { recursive: true });
        await writeFile(join(workdir, "src", "demo.ts"), "old\n");
        const state = effects();
        const api = policyForge(state, {
          prNumber: 7,
          repoYaml: "blocking_question_authors:\n  - alice\n",
        });
        const saved: Array<{
          kind: string;
          recoveryOutcome?: { state?: string; statusDescription?: string };
        }> = [];
        let sessions = 0;
        const seams: PiJobSeams = {
          sandboxAvailable: true,
          workdirForReview: workdir,
          sessionDepsFor: async () => {
            sessions += 1;
            const { runtime, model } = await makeLoopback(`jumi-pi-policy-${nextReq++}`, [
              {
                tool: "jumi_add_finding",
                args: {
                  path: "src/demo.ts",
                  line: 1,
                  severity: "question",
                  title: "why?",
                  body: "explain",
                },
              },
              { tool: "jumi_set_verdict", args: { state: "success" } },
            ]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        };
        const result = await runPiReviewJob({
          owner: OWNER,
          repo: REPO,
          prNumber: 7,
          headSha: HEAD,
          config: {
            workdir,
            home: workdir,
            giteaUrl: "https://gitea.example",
            giteaToken: "fictional-token",
            botUsername: BOT,
            blockingQuestionAuthors: [],
            trustedSenderLogins: [],
            automergeRepos: [],
          },
          api,
          deployment: { mode: "pi", catalog, allowlist: ["route-a"] },
          persist: async (savedResult) => {
            saved.push(savedResult as never);
          },
          seams,
        });
        expect(result.status).toBe("posted");
        expect(sessions).toBe(1);
        expect(saved).toHaveLength(1);
        expect(saved[0]?.recoveryOutcome?.state).toBe("failure");
        expect(saved[0]?.recoveryOutcome?.statusDescription).toBe("1 open question");
        expect(statusesOf(state).at(-1)).toEqual({ state: "failure", description: "1 open question" });
      });
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("one-shot publication replays the saved suggestion-hold snapshot instead of re-reading label admission", async () => {
    const latches = new MemorySkipLatchStore();
    // The timeline is unreadable while the outcome snapshot is taken (before
    // the verdict POST) and readable afterwards: a live publisher re-read
    // would admit the `automerge` label, consume the one-hold latch and post
    // `pending`, disagreeing with the saved plain-success outcome.
    const { result, saved, state } = await runOneShotReview({
      severity: "suggestion",
      title: "extract helper",
      repoYaml: "automerge: false\n",
      prLabels: [{ name: "automerge" }],
      skipLatches: latches,
      timelineUnreadableBeforeVerdict: true,
    });
    expect(result.status).toBe("posted");
    expect(saved).toHaveLength(1);
    expect(saved[0]?.recoveryOutcome?.postedState).toBe("success");
    expect(saved[0]?.recoveryOutcome?.statusDescription).toBe("1 suggestion");
    expect(statusesOf(state).at(-1)).toEqual({ state: "success", description: "1 suggestion" });
    const hold = await readSuggestionHold(latches, { owner: OWNER, repo: REPO, issueNumber: 7 });
    expect(hold.consumed).toBeUndefined();
  });

  test("GitHub Pi one-shot saves the recovery outcome and publishes it (jumi#1384)", async () => {
    const { result, saved, state } = await runOneShotReview({
      severity: "question",
      title: "why?",
      repoYaml: "blocking_question_authors:\n  - alice\n",
      forgeKind: "github",
    });
    expect(result.status).toBe("posted");
    expect(saved).toHaveLength(1);
    expect(saved[0]?.recoveryOutcome?.state).toBe("failure");
    expect(saved[0]?.recoveryOutcome?.postedState).toBe("failure");
    expect(saved[0]?.recoveryOutcome?.statusDescription).toBe("1 open question");
    expect(statusesOf(state).at(-1)).toEqual({ state: "failure", description: "1 open question" });
  });

  test("blocking questions honor deployment, owner and repo author lists and the unlisted control", async () => {
    for (const [label, source] of [
      ["deployment", { config: ["alice"], ownerYaml: undefined, repoYaml: undefined }],
      ["owner", { config: [], ownerYaml: "blocking_question_authors:\n  - alice\n", repoYaml: undefined }],
      ["repo", { config: [], ownerYaml: undefined, repoYaml: "blocking_question_authors:\n  - alice\n" }],
      ["unlisted", { config: [], ownerYaml: undefined, repoYaml: "blocking_question_authors:\n  - someone-else\n" }],
    ] as const) {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, QUESTION_ONLY);
      const state = effects();
      const api = policyForge(state, {
        prNumber: row.prNumber,
        ...(source.ownerYaml !== undefined ? { ownerYaml: source.ownerYaml } : {}),
        ...(source.repoYaml !== undefined ? { repoYaml: source.repoYaml } : {}),
      });
      await publishPiPersistedReview(
        api,
        cfg({ blockingQuestionAuthors: [...source.config] }),
        row,
        () => undefined,
        store
      );
      const expected = label === "unlisted" ? "success" : "failure";
      expect(statusesOf(state).at(-1)).toEqual({
        state: expected,
        description: expected === "success" ? "No blocking issues" : "1 open question",
      });
      expect(state.reviews.at(-1)?.body ?? "").toContain(`jumi-check: ${expected}`);
      expect((await store.get(row.id))?.recoveryOutcome?.state).toBe(expected);
    }
  });

  test("advisory risks, bugs, default blocking, late-round advisory, cap and maintainer opt-out derive the publisher verdict", async () => {
    const base = {
      version: 1 as const,
      state: "success" as const,
      reason: "x",
      statusDescription: "x",
      comment: "",
    };
    // guard: sanity check helper exists for shape type only
    expect(base.version).toBe(1);

    const advisory = derivePublishedReviewOutcome({
      markdown: RISK_ONLY,
      policy: {
        blockingQuestionAuthors: [],
        risksBlock: false,
        maintainerQuestionsHoldEnabled: true,
        suggestionCap: 5,
      },
    });
    expect(advisory?.state).toBe("success");
    expect(advisory?.statusDescription).toBe("1 non-blocking risk");
    expect(advisory?.checkLine).toContain("jumi-check: success; 1 non-blocking risk");

    const bugAndAdvisory = derivePublishedReviewOutcome({
      markdown: BUG_AND_RISK,
      policy: {
        blockingQuestionAuthors: [],
        risksBlock: false,
        maintainerQuestionsHoldEnabled: true,
        suggestionCap: 5,
      },
    });
    expect(bugAndAdvisory?.state).toBe("failure");
    expect(bugAndAdvisory?.statusDescription).toBe("1 blocking");

    const defaultBlocking = derivePublishedReviewOutcome({
      markdown: RISK_ONLY,
      policy: {
        blockingQuestionAuthors: [],
        risksBlock: true,
        maintainerQuestionsHoldEnabled: true,
        suggestionCap: 5,
      },
    });
    expect(defaultBlocking?.state).toBe("failure");
    expect(defaultBlocking?.statusDescription).toBe("1 risk");

    const lateRound = derivePublishedReviewOutcome({
      markdown: RISK_ONLY,
      reviewRound: 3,
      policy: {
        blockingQuestionAuthors: [],
        risksBlock: true,
        maintainerQuestionsHoldEnabled: true,
        suggestionCap: 5,
      },
    });
    expect(lateRound?.state).toBe("success");
    expect(lateRound?.statusDescription).toBe("1 non-blocking risk");

    const capped = derivePublishedReviewOutcome({
      markdown: SUGGESTIONS,
      policy: {
        blockingQuestionAuthors: [],
        risksBlock: true,
        maintainerQuestionsHoldEnabled: true,
        suggestionCap: 2,
      },
    });
    expect(capped?.statusDescription).toBe("2 suggestions");
    expect(capped?.comment).toContain("Jumi dropped 1 💡 suggestion (cap 2).");

    const maintainerOptOut = derivePublishedReviewOutcome({
      markdown: MAINTAINER_ONLY,
      policy: {
        blockingQuestionAuthors: [],
        risksBlock: true,
        maintainerQuestionsHoldEnabled: false,
        suggestionCap: 5,
      },
    });
    expect(maintainerOptOut?.state).toBe("success");
    expect(maintainerOptOut?.statusDescription).toBe("No blocking issues");
  });

  test("recovery fallback reads repository policy, late-round history and maintainer opt-out", async () => {
    const cases: Array<{
      name: string;
      markdown: string;
      repoYaml?: string;
      priorComments?: number;
      state: "success" | "failure";
      description: string;
    }> = [
      {
        name: "advisory risk",
        markdown: RISK_ONLY,
        repoYaml: "blocking_risks: false\n",
        state: "success",
        description: "1 non-blocking risk",
      },
      {
        name: "advisory risk with bug",
        markdown: BUG_AND_RISK,
        repoYaml: "blocking_risks: false\n",
        state: "failure",
        description: "1 blocking",
      },
      {
        name: "default blocking",
        markdown: RISK_ONLY,
        state: "failure",
        description: "1 risk",
      },
      {
        name: "late-round advisory",
        markdown: RISK_ONLY,
        priorComments: 2,
        state: "success",
        description: "1 non-blocking risk",
      },
      {
        name: "suggestion cap",
        markdown: SUGGESTIONS,
        repoYaml: "max_suggestions: 2\n",
        state: "success",
        description: "2 suggestions",
      },
      {
        name: "maintainer opt-out",
        markdown: MAINTAINER_ONLY,
        repoYaml: "maintainer_questions_hold_merge: false\n",
        state: "success",
        description: "No blocking issues",
      },
    ];
    for (const testCase of cases) {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, testCase.markdown);
      const state = effects();
      for (let i = 0; i < (testCase.priorComments ?? 0); i++) {
        state.comments.push(
          makeComment({
            id: 500 + i,
            body:
              `<!-- jumi-review:${OWNER}/${REPO}#${row.prNumber} -->\n### Jumi review\n\n` +
              `Reviewed commit: \`${HEAD}\`\n\nprior ${i}\n\n<!-- jumi-check: success -->`,
            user: makeUser({ login: BOT }),
          })
        );
      }
      const api = policyForge(state, {
        prNumber: row.prNumber,
        ...(testCase.repoYaml !== undefined ? { repoYaml: testCase.repoYaml } : {}),
      });
      await publishPiPersistedReview(api, cfg(), row, () => undefined, store);
      expect({ case: testCase.name, status: statusesOf(state).at(-1) ?? null }).toEqual({
        case: testCase.name,
        status: { state: testCase.state, description: testCase.description },
      });
      expect((await store.get(row.id))?.recoveryOutcome?.state).toBe(testCase.state);
    }
  });

  test("strict recovery withholds on inconclusive policy and recovers on a healthy reclaim (jumi#1443)", async () => {
    const ownerYaml = "trusted_senders:\n  - carol\n";
    const cases: Array<{
      name: string;
      markdown: string;
      repoYaml: string;
      faulty: (state: ForgeEffects, prNumber: number) => ReviewApi;
      expected: { state: "success" | "failure"; description: string };
    }> = [
      {
        name: "repository settings GET fails behind a valid owner file (blocking question)",
        markdown: QUESTION_ONLY,
        repoYaml: "blocking_question_authors:\n  - alice\n",
        faulty: (state, prNumber) =>
          policyForge(state, {
            prNumber,
            ownerYaml,
            repoYaml: "blocking_question_authors:\n  - alice\n",
            repoFileError: "503 settings down",
          }),
        expected: { state: "failure", description: "1 open question" },
      },
      {
        name: "repository settings GET fails behind a valid owner file (advisory risk)",
        markdown: RISK_ONLY,
        repoYaml: "blocking_risks: false\n",
        faulty: (state, prNumber) =>
          policyForge(state, {
            prNumber,
            ownerYaml,
            repoYaml: "blocking_risks: false\n",
            repoFileError: "503 settings down",
          }),
        expected: { state: "success", description: "1 non-blocking risk" },
      },
      {
        name: "blank default branch",
        markdown: RISK_ONLY,
        repoYaml: "blocking_risks: false\n",
        faulty: (state, prNumber) =>
          makeReviewApi({
            ...(policyForge(state, { prNumber, ownerYaml, repoYaml: "blocking_risks: false\n" }) as object),
            getRepo: async () => ({ default_branch: "" }) as never,
          }) as ReviewApi,
        expected: { state: "success", description: "1 non-blocking risk" },
      },
      {
        name: "repository lookup throws 503",
        markdown: RISK_ONLY,
        repoYaml: "blocking_risks: false\n",
        faulty: (state, prNumber) =>
          makeReviewApi({
            ...(policyForge(state, { prNumber, ownerYaml, repoYaml: "blocking_risks: false\n" }) as object),
            getRepo: async (_owner: string, repo: string) => {
              if (repo === REPO) throw new Error("503 unavailable");
              return { default_branch: "main", private: false, visibility: "public" } as never;
            },
          }) as ReviewApi,
        expected: { state: "success", description: "1 non-blocking risk" },
      },
    ];
    for (const testCase of cases) {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, testCase.markdown);
      const state = effects();
      await expect(
        publishPiPersistedReview(testCase.faulty(state, row.prNumber), cfg(), row, () => undefined, store)
      ).rejects.toThrow(/policy unreadable|withholds writes|unreadable/);
      expect({ case: testCase.name, writes: state.writes }).toEqual({
        case: testCase.name,
        writes: { reviews: 0, comments: 0, statuses: 0 },
      });
      expect((await store.get(row.id))?.recoveryOutcome ?? null).toBeNull();
      // A subsequent healthy reclaim derives the correct outcome afresh.
      const healthy = policyForge(state, { prNumber: row.prNumber, ownerYaml, repoYaml: testCase.repoYaml });
      await publishPiPersistedReview(healthy, cfg(), row, () => undefined, store);
      expect({ case: testCase.name, status: statusesOf(state).at(-1) ?? null }).toEqual({
        case: testCase.name,
        status: testCase.expected,
      });
      expect((await store.get(row.id))?.recoveryOutcome?.state).toBe(testCase.expected.state);
    }
  });

  test("strict recovery withholds when the required PR author is unreadable (jumi#1443)", async () => {
    const store = new MemoryReviewJobStore();
    const row = await seedRow(store, QUESTION_ONLY);
    const state = effects();
    const prWithAuthor = (login: string) =>
      makePR({
        number: row.prNumber,
        head: makeBranch({ sha: HEAD }),
        user: makeUser({ login }),
        state: "open",
        merged: false,
      });
    const faulty = policyForge(state, {
      prNumber: row.prNumber,
      repoYaml: "blocking_question_authors:\n  - alice\n",
      getPR: async () => prWithAuthor(""),
    });
    await expect(publishPiPersistedReview(faulty, cfg(), row, () => undefined, store)).rejects.toThrow(
      /PR author unreadable/
    );
    expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
    expect((await store.get(row.id))?.recoveryOutcome ?? null).toBeNull();
    const healthy = policyForge(state, {
      prNumber: row.prNumber,
      repoYaml: "blocking_question_authors:\n  - alice\n",
      getPR: async () => prWithAuthor("alice"),
    });
    await publishPiPersistedReview(healthy, cfg(), row, () => undefined, store);
    expect(statusesOf(state).at(-1)).toEqual({ state: "failure", description: "1 open question" });
  });

  test("no-saved-outcome fallback verdict and inline-alone recovery derive round-three advisory success (jumi#1443)", async () => {
    const seedPriors = (state: ForgeEffects, rowId: number) => {
      const marker = `<!-- jumi-review:${OWNER}/${REPO}#${rowId} -->`;
      const prior = (id: number, priorRow: number, at: string, text: string) =>
        ({
          id,
          body:
            `${marker}\n<!-- jumi-review-row: ${priorRow} -->\n### Jumi review\n\n` +
            `Reviewed commit: \`${HEAD}\`\n\n${RUNNER}\n\n${text}\n\n<!-- jumi-check: success -->`,
          user: { login: BOT },
          state: "APPROVED",
          commit_id: HEAD,
          submitted_at: at,
        }) as PullReview;
      state.reviews.push(prior(201, 91, "2026-01-01T00:00:01Z", "prior one"));
      state.reviews.push(prior(202, 92, "2026-01-01T00:00:02Z", "prior two"));
      state.reviews.push({
        id: 203,
        body: "",
        user: { login: BOT },
        state: "COMMENTED",
        commit_id: HEAD,
        submitted_at: "2026-01-01T00:00:03Z",
      } as PullReview);
      state.inlines.push({
        id: 9001,
        body: `🟡 risk: race in cache\n\n${marker}`,
        path: "src/demo.ts",
        new_position: 1,
        pull_request_review_id: 203,
        user: { login: BOT },
        html_url: `https://gitea.example/${OWNER}/${REPO}/pulls/${rowId}#issuecomment-9001`,
      } as InlineComment);
      return marker;
    };
    // Fallback comment verdict present, status missing: publish only the status.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, RISK_ONLY);
      const state = effects();
      const marker = seedPriors(state, row.prNumber);
      state.comments.push(
        makeComment({
          id: 777,
          body:
            `${marker}\n<!-- jumi-review-row: ${row.id} -->\n### Jumi review\n\n` +
            `Reviewed commit: \`${HEAD}\`\n\n${RUNNER}\n\nsee inline\n\n<!-- jumi-check: success -->`,
          user: makeUser({ login: BOT }),
          created_at: "2026-01-01T00:00:04Z",
          updated_at: "2026-01-01T00:00:04Z",
        })
      );
      const api = policyForge(state, { prNumber: row.prNumber });
      await publishPiPersistedReview(api, cfg(), row, () => undefined, store);
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 1 });
      expect(statusesOf(state)).toEqual([{ state: "success", description: "1 non-blocking risk" }]);
      expect((await store.get(row.id))?.recoveryOutcome?.state).toBe("success");
      // Replay with both effects present writes nothing.
      await publishPiPersistedReview(api, cfg(), row, () => undefined, store);
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 1 });
    }
    // Inline alone: the existing inline is reused, verdict + status post once.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, RISK_ONLY);
      const state = effects();
      seedPriors(state, row.prNumber);
      const api = policyForge(state, { prNumber: row.prNumber });
      await publishPiPersistedReview(api, cfg(), row, () => undefined, store);
      expect(state.writes.reviews).toBe(1);
      expect(state.inlines).toHaveLength(1);
      expect(statusesOf(state)).toEqual([{ state: "success", description: "1 non-blocking risk" }]);
      expect((await store.get(row.id))?.recoveryOutcome?.state).toBe("success");
    }
  });

  test("saved outcome survives changed router defaults and unavailable policy and never turns a blocked question green", async () => {
    const store = new MemoryReviewJobStore();
    const outcome = derivePublishedReviewOutcome({
      markdown: QUESTION_ONLY,
      prAuthor: "alice",
      policy: {
        blockingQuestionAuthors: ["alice"],
        risksBlock: true,
        maintainerQuestionsHoldEnabled: true,
        suggestionCap: 5,
      },
    });
    expect(outcome?.state).toBe("failure");
    const row = await seedRow(store, QUESTION_ONLY, { outcome: outcome ?? undefined });
    const state = effects();
    const api = policyForge(state, {
      getPR: async () =>
        makePR({
          number: row.prNumber,
          head: makeBranch({ sha: HEAD }),
          user: makeUser({ login: "alice" }),
          state: "open",
          merged: false,
        }),
    });
    // Router defaults changed (author list removed) and policy reads are unavailable.
    const changed = cfg({ blockingQuestionAuthors: [] });
    const apiUnavailablePolicy = makeReviewApi({
      ...(api as object),
      getRepo: async () => {
        throw new Error("policy read down");
      },
      getRepoFile: async () => {
        throw new Error("policy read down");
      },
    }) as ReviewApi;
    await publishPiPersistedReview(apiUnavailablePolicy, changed, row, () => undefined, store);
    expect(statusesOf(state).at(-1)).toEqual({ state: "failure", description: "1 open question" });
    expect(state.reviews.at(-1)?.body ?? "").toContain("jumi-check: failure; 1 open question");
    const topLevel = () => state.reviews.filter((review) => (review.body ?? "").includes("### Jumi review"));
    expect(topLevel()).toHaveLength(1);
    expect(state.writes.comments).toBe(0);
    expect(state.writes.statuses).toBe(1);
    const reviewWrites = state.writes.reviews;

    // Replay sees both effects and writes nothing.
    const again = await publishPiPersistedReview(apiUnavailablePolicy, changed, row, () => undefined, store);
    expect(again).toEqual({ status: "posted" });
    expect(state.writes.reviews).toBe(reviewWrites);
    expect(state.writes.comments).toBe(0);
    expect(state.writes.statuses).toBe(1);
  });

  test("recovery withholds on a conflicting attributable verdict or status", async () => {
    const store = new MemoryReviewJobStore();
    const outcome = derivePublishedReviewOutcome({
      markdown: QUESTION_ONLY,
      prAuthor: "alice",
      policy: {
        blockingQuestionAuthors: ["alice"],
        risksBlock: true,
        maintainerQuestionsHoldEnabled: true,
        suggestionCap: 5,
      },
    });
    const row = await seedRow(store, QUESTION_ONLY, { outcome: outcome ?? undefined });
    const state = effects();
    state.statuses.push({
      id: 1,
      context: "jumi/opencode-review",
      state: "success",
      description: "No blocking issues",
      target_url: `https://gitea.example/${OWNER}/${REPO}/pulls/${row.prNumber}#jumi-review-row-${row.id}`,
    } as Check);
    const api = policyForge(state, {
      getPR: async () =>
        makePR({
          number: row.prNumber,
          head: makeBranch({ sha: HEAD }),
          user: makeUser({ login: "alice" }),
          state: "open",
          merged: false,
        }),
    });
    await expect(publishPiPersistedReview(api, cfg(), row, () => undefined, store)).rejects.toThrow(
      /withholds writes|differs/
    );
    expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
  });

  function validSettings(yaml: string) {
    const parsed = parseRepoSettingsText(yaml);
    if (!parsed.ok) throw new Error(`settings fixture invalid: ${parsed.error}`);
    return { state: "valid" as const, ...parsed.settings };
  }

  test("effective policy and derived outcome carry reviewDraftsEnabled", () => {
    const policyFor = (yaml?: string) =>
      effectivePolicyFromPublishPolicy({
        blockingQuestionAuthors: [],
        suggestionCap: 5,
        settingsForHold: yaml !== undefined ? validSettings(yaml) : undefined,
        holdTrusted: [],
        defaultBranch: "main",
      });
    expect(policyFor("review_drafts: true\n").reviewDraftsEnabled).toBe(true);
    expect(policyFor("review_drafts: false\n").reviewDraftsEnabled).toBe(false);
    expect(policyFor(undefined).reviewDraftsEnabled).toBe(false);
    const base = {
      blockingQuestionAuthors: [] as string[],
      risksBlock: true,
      maintainerQuestionsHoldEnabled: true,
      suggestionCap: 5,
    };
    expect(
      derivePublishedReviewOutcome({ markdown: ONE_SUGGESTION, policy: { ...base, reviewDraftsEnabled: true } })
        ?.reviewDraftsEnabled
    ).toBe(true);
    expect(
      derivePublishedReviewOutcome({
        markdown: FAILURE_NO_FINDINGS,
        policy: { ...base, reviewDraftsEnabled: false },
      })?.reviewDraftsEnabled
    ).toBe(false);
    expect(
      derivePublishedReviewOutcome({ markdown: ONE_SUGGESTION, policy: base })?.reviewDraftsEnabled
    ).toBeUndefined();
  });

  test("recovery replay of a saved outcome re-applies the draft gate under the saved opt-in", async () => {
    const markdown = "Looks good\n<!-- jumi-check: success -->";
    for (const testCase of [
      { savedDraftsEnabled: false, repoYaml: "review_drafts: true\n", posted: false },
      { savedDraftsEnabled: true, repoYaml: "review_drafts: false\n", posted: true },
    ]) {
      const store = new MemoryReviewJobStore();
      const outcome = derivePublishedReviewOutcome({
        markdown,
        runner: RUNNER,
        policy: {
          blockingQuestionAuthors: [],
          risksBlock: true,
          maintainerQuestionsHoldEnabled: true,
          suggestionCap: 5,
          reviewDraftsEnabled: testCase.savedDraftsEnabled,
        },
      });
      const row = await seedRow(store, markdown, { outcome: outcome ?? undefined });
      const state = effects();
      // Live settings say the opposite of the saved flag: replay must honor
      // the policy that produced the verdict, in both directions.
      const api = policyForge(state, {
        prNumber: row.prNumber,
        repoYaml: testCase.repoYaml,
        getPR: async () =>
          makePR({
            number: row.prNumber,
            head: makeBranch({ sha: HEAD }),
            user: makeUser({ login: "alice" }),
            state: "open",
            merged: false,
            draft: true,
          }),
      });
      const result = await publishPiPersistedReview(api, cfg(), row, () => undefined, store);
      if (testCase.posted) {
        expect(result).toEqual({ status: "posted" });
        expect(state.writes.reviews).toBe(1);
        expect(statusesOf(state)).toEqual([{ state: "success", description: "No blocking issues" }]);
      } else {
        expect(result).toEqual({ status: "skipped", reason: "draft or WIP pull request" });
        expect(state.writes.reviews).toBe(0);
        expect(state.writes.comments).toBe(0);
        expect(statusesOf(state)).toEqual([
          { state: "warning", description: "Jumi review skipped: draft or WIP pull request" },
        ]);
      }
    }
  });

  test("strict hold resolution reads the suggestion-hold latch only when the hold can apply", async () => {
    let reads = 0;
    const throwingLatches: SkipLatchStore = {
      get: async () => {
        reads += 1;
        throw new Error("latch unreadable");
      },
      put: async () => undefined,
      delete: async () => undefined,
    };
    const resolve = (yaml: string) =>
      resolveReviewStatusHold({
        api: {},
        owner: OWNER,
        repo: REPO,
        prNumber: 7,
        botUsername: BOT,
        pr: { labels: [], title: "Add thing", body: "", head: { ref: "feat" } },
        policy: {
          blockingQuestionAuthors: [],
          suggestionCap: 5,
          settingsForHold: validSettings(yaml),
          holdTrusted: [],
          defaultBranch: "main",
        },
        automergeEnabled: true,
        skipLatches: throwingLatches,
        strictLatch: true,
      });
    // Hold ruled out by settings: an unreadable latch cannot change the
    // outcome, so strict recovery resolves without touching the store.
    reads = 0;
    await expect(resolve("automerge: false\n")).resolves.toMatchObject({
      holdOptedIn: false,
      suggestionHoldLatch: "consumed",
    });
    expect(reads).toBe(0);
    await expect(resolve("automerge: true\nsuggestions_hold_merge: false\n")).resolves.toMatchObject({
      suggestionHoldLatch: "consumed",
    });
    expect(reads).toBe(0);
    // Hold actually enabled: the latch is read and strict recovery throws.
    await expect(resolve("automerge: true\n")).rejects.toThrow("latch unreadable");
    expect(reads).toBe(1);
  });

  test("final posted status models suggestion holds, skip notes, maintainer hold and incomplete-no-findings", () => {
    const policy = {
      blockingQuestionAuthors: [] as string[],
      risksBlock: true,
      maintainerQuestionsHoldEnabled: true,
      suggestionCap: 5,
    };
    const held = derivePublishedReviewOutcome({
      markdown: ONE_SUGGESTION,
      policy,
      statusHold: {
        settingsForHold: validSettings("automerge: true\n"),
        holdOptedIn: true,
        automergeEnabled: true,
        suggestionHoldLatch: "unconsumed",
      },
    });
    expect(held?.state).toBe("success");
    expect(held?.postedState).toBe("pending");
    expect(held?.postedDescription).toBe("1 suggestion waiting for follow-up");
    expect(held?.statusDescription).toBe("1 suggestion waiting for follow-up");
    expect(held?.suggestionHoldPending).toBe(true);

    const consumed = derivePublishedReviewOutcome({
      markdown: ONE_SUGGESTION,
      policy,
      statusHold: {
        settingsForHold: validSettings("automerge: true\n"),
        holdOptedIn: true,
        automergeEnabled: true,
        suggestionHoldLatch: "consumed",
      },
    });
    expect(consumed?.postedState).toBe("success");
    expect(consumed?.postedDescription).toBe("1 suggestion");

    const followupOff = derivePublishedReviewOutcome({
      markdown: ONE_SUGGESTION,
      policy,
      statusHold: {
        settingsForHold: validSettings("automerge: true\nfollowup_on_suggestions: false\n"),
        holdOptedIn: true,
        automergeEnabled: true,
        suggestionHoldLatch: "unconsumed",
      },
    });
    expect(followupOff?.postedState).toBe("success");
    expect(followupOff?.postedDescription).toBe("1 suggestion (follow-up skipped: suggestions disabled)");
    expect(followupOff?.statusDescription).toBe("1 suggestion (follow-up skipped: suggestions disabled)");

    const modeRestricted = derivePublishedReviewOutcome({
      markdown: ONE_SUGGESTION,
      policy,
      statusHold: {
        settingsForHold: validSettings("automerge: true\nmode: review-only\n"),
        holdOptedIn: true,
        automergeEnabled: true,
        suggestionHoldLatch: "unconsumed",
      },
    });
    expect(modeRestricted?.postedDescription).toBe("1 suggestion (follow-up skipped: mode restricted)");

    const maintainerHeld = derivePublishedReviewOutcome({ markdown: MAINTAINER_ONLY, policy });
    expect(maintainerHeld?.state).toBe("success");
    expect(maintainerHeld?.postedState).toBe("pending");
    expect(maintainerHeld?.postedDescription).toBe("waiting on maintainer: 1 question");
    expect(maintainerHeld?.statusDescription).toBe("waiting on maintainer: 1 question");

    const noFindings = derivePublishedReviewOutcome({ markdown: FAILURE_NO_FINDINGS, policy });
    expect(noFindings?.incompleteNoFindings).toBe(true);
    expect(noFindings?.state).toBe("failure");
    expect(noFindings?.postedState).toBe("failure");
    expect(noFindings?.reason).toBe("Incomplete review: no findings");
    expect(noFindings?.statusDescription).toBe("Incomplete review: no findings");
  });

  test("saved suggestion-hold outcome replays pending under changed live policy and repeats without writes", async () => {
    const store = new MemoryReviewJobStore();
    const outcome = derivePublishedReviewOutcome({
      markdown: ONE_SUGGESTION,
      runner: RUNNER,
      policy: {
        blockingQuestionAuthors: [],
        risksBlock: true,
        maintainerQuestionsHoldEnabled: true,
        suggestionCap: 5,
      },
      statusHold: {
        settingsForHold: validSettings("automerge: true\n"),
        holdOptedIn: true,
        automergeEnabled: true,
        suggestionHoldLatch: "unconsumed",
      },
    });
    const row = await seedRow(store, ONE_SUGGESTION, { outcome: outcome ?? undefined });
    const state = effects();
    // Live policy flipped to no-automerge: the saved hold must still post pending.
    const api = policyForge(state, { prNumber: row.prNumber, repoYaml: "automerge: false\n" });
    await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
    expect(statusesOf(state)).toEqual([{ state: "pending", description: "1 suggestion waiting for follow-up" }]);
    expect(state.reviews.filter((review) => (review.body ?? "").includes("### Jumi review"))).toHaveLength(1);
    const reviewWrites = state.writes.reviews;
    const hold = await readSuggestionHold(store.skipLatches, {
      owner: OWNER,
      repo: REPO,
      issueNumber: row.prNumber,
    });
    expect(hold.consumed).toBe(true);

    const again = await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
    expect(again).toEqual({ status: "posted" });
    expect(state.writes.reviews).toBe(reviewWrites);
    expect(state.writes.statuses).toBe(1);
    expect(state.writes.comments).toBe(0);
  });

  test("saved skip-note outcome replays its exact status and repeats without writes", async () => {
    const store = new MemoryReviewJobStore();
    const outcome = derivePublishedReviewOutcome({
      markdown: ONE_SUGGESTION,
      runner: RUNNER,
      policy: {
        blockingQuestionAuthors: [],
        risksBlock: true,
        maintainerQuestionsHoldEnabled: true,
        suggestionCap: 5,
      },
      statusHold: {
        settingsForHold: validSettings("automerge: true\nfollowup_on_suggestions: false\n"),
        holdOptedIn: true,
        automergeEnabled: true,
        suggestionHoldLatch: "unconsumed",
      },
    });
    const row = await seedRow(store, ONE_SUGGESTION, { outcome: outcome ?? undefined });
    const state = effects();
    const api = policyForge(state, { prNumber: row.prNumber, repoYaml: "automerge: true\n" });
    await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
    expect(statusesOf(state)).toEqual([
      { state: "success", description: "1 suggestion (follow-up skipped: suggestions disabled)" },
    ]);
    const reviewWrites = state.writes.reviews;
    const again = await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
    expect(again).toEqual({ status: "posted" });
    expect(state.writes.reviews).toBe(reviewWrites);
    expect(state.writes.statuses).toBe(1);
    expect(state.writes.comments).toBe(0);
    expect(state.reviews.filter((review) => (review.body ?? "").includes("### Jumi review"))).toHaveLength(1);
  });

  test("strict recovery without a saved outcome recognizes label-forced suggestion holds when deployment trust is unset", async () => {
    // Regression: strict recovery used the raw deployment trust list (`[]`
    // when TRUSTED_SENDER_LOGINS is unset) instead of the publisher's
    // effective list (`undefined` -> collaborator check). A collaborator-
    // added `automerge` label therefore replayed as no hold: the pending
    // hold status was skipped and overwritten with success, and the
    // skip-note status mismatched. Both cases must replay with no writes.
    for (const testCase of [
      {
        name: "pending hold",
        repoYaml: "automerge: true\n",
        statusState: "pending",
        statusDescription: "1 suggestion waiting for follow-up",
      },
      {
        name: "skip note",
        repoYaml: "automerge: true\nfollowup_on_suggestions: false\n",
        statusState: "success",
        statusDescription: "1 suggestion (follow-up skipped: suggestions disabled)",
      },
    ] as const) {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, ONE_SUGGESTION);
      const state = effects();
      state.reviews.push({
        id: 11,
        body:
          `<!-- jumi-review:${OWNER}/${REPO}#${row.prNumber} -->\n` +
          `<!-- jumi-review-row: ${row.id} -->\n### Jumi review\n\nReviewed commit: \`${HEAD}\`\n\n${RUNNER}\n\n${ONE_SUGGESTION}\n`,
        user: { login: BOT },
        state: "APPROVED",
        commit_id: HEAD,
      } as PullReview);
      state.statuses.push({
        id: 21,
        context: "jumi/opencode-review",
        state: testCase.statusState,
        description: testCase.statusDescription,
        target_url: `https://gitea.example/${OWNER}/${REPO}/pulls/${row.prNumber}#jumi-review-row-${row.id}`,
      } as Check);
      const api = policyForge(state, {
        prNumber: row.prNumber,
        repoYaml: testCase.repoYaml,
        getPR: async () =>
          makePR({
            number: row.prNumber,
            head: makeBranch({ sha: HEAD }),
            user: makeUser({ login: "alice" }),
            state: "open",
            merged: false,
            labels: [{ name: "automerge" }],
          }),
      });
      (api as unknown as Record<string, unknown>)["listIssueTimeline"] = async () => [
        { event: "labeled", label: "automerge", actor: { login: "maintainer" } },
      ];
      (api as unknown as Record<string, unknown>)["getCollaboratorPermission"] = async () => ({
        permission: "write",
        role_name: "write",
      });
      const result = await publishPiPersistedReview(
        api,
        cfg({ automergeEnabled: true, trustedSenderLogins: [] }),
        row,
        () => undefined,
        store
      );
      expect({ case: testCase.name, result }).toEqual({ case: testCase.name, result: { status: "posted" } });
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
      expect(statusesOf(state)).toEqual([{ state: testCase.statusState, description: testCase.statusDescription }]);
      const saved = (await store.get(row.id))?.recoveryOutcome;
      expect(saved?.statusDescription).toBe(testCase.statusDescription);
    }
  });

  test("incomplete-no-findings recovery posts one failure status, no verdict, and repeats without writes", async () => {
    for (const withOutcome of [true, false]) {
      const store = new MemoryReviewJobStore();
      const outcome = withOutcome
        ? derivePublishedReviewOutcome({
            markdown: FAILURE_NO_FINDINGS,
            runner: RUNNER,
            policy: {
              blockingQuestionAuthors: [],
              risksBlock: true,
              maintainerQuestionsHoldEnabled: true,
              suggestionCap: 5,
            },
          })
        : undefined;
      const row = await seedRow(store, FAILURE_NO_FINDINGS, { outcome: outcome ?? undefined });
      const state = effects();
      const api = policyForge(state, { prNumber: row.prNumber });
      const result = await publishPiPersistedReview(api, cfg(), row, () => undefined, store);
      expect(result).toEqual({ status: "skipped", reason: "Incomplete review: no findings" });
      expect(statusesOf(state)).toEqual([{ state: "failure", description: "Incomplete review: no findings" }]);
      expect(state.writes.reviews).toBe(0);
      expect(state.writes.statuses).toBe(1);
      expect(state.reviews).toHaveLength(0);
      if (!withOutcome) {
        expect((await store.get(row.id))?.recoveryOutcome?.incompleteNoFindings).toBe(true);
      }
      const again = await publishPiPersistedReview(api, cfg(), row, () => undefined, store);
      expect(again).toEqual({ status: "skipped", reason: "Incomplete review: no findings" });
      expect(state.writes.statuses).toBe(1);
      expect(state.reviews).toHaveLength(0);
    }
  });

  // Interrupted hold publication (jumi#1384): a one-round suggestion hold
  // or a maintainer hold must survive consumption-before-POST, a lost
  // pending reply, and stop-before-settlement on both forges, reclaim
  // after reclaim, with exactly one attributable pending effect and no
  // early green.
  test("saved suggestion hold consumed before its POST finishes once on both forges", async () => {
    for (const forge of ["gitea", "github"] as const) {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, ONE_SUGGESTION, { outcome: heldSuggestionOutcome() });
      // Legacy interruption state: the first attempt consumed the latch
      // but its pending POST never reached the forge.
      await markSuggestionHoldConsumed(
        store.skipLatches,
        { owner: OWNER, repo: REPO, issueNumber: row.prNumber },
        HEAD,
        1
      );
      const state = effects();
      seedAttributableVerdict(state, row, ONE_SUGGESTION);
      const api = policyForge(state, { prNumber: row.prNumber, repoYaml: "automerge: true\n" });
      const result = await publishPiPersistedReview(
        api,
        cfg({ forge, automergeEnabled: true }),
        row,
        () => undefined,
        store
      );
      expect({ forge, result }).toEqual({ forge, result: { status: "posted" } });
      expect(jumiStatuses(state)).toEqual([{ state: "pending", description: "1 suggestion waiting for follow-up" }]);
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 1 });
      // Reclaim again: the committed hold is recognized, never greened.
      const again = await publishPiPersistedReview(
        api,
        cfg({ forge, automergeEnabled: true }),
        row,
        () => undefined,
        store
      );
      expect(again).toEqual({ status: "posted" });
      expect(state.writes.statuses).toBe(1);
      expect(jumiStatuses(state).some((status) => status.state === "success")).toBe(false);
    }
  });

  test("only this row's attributable pending hold satisfies recovery on both forges", async () => {
    for (const forge of ["gitea", "github"] as const) {
      const cases: Array<{
        name: string;
        seed: (state: ForgeEffects, rowId: number) => void;
        expectedStatusWrites: number;
      }> = [
        {
          name: "committed pending hold (lost reply / before settlement)",
          seed: (state, rowId) => seedRowStatus(state, rowId, "pending", "1 suggestion waiting for follow-up"),
          expectedStatusWrites: 0,
        },
        {
          name: "earlier row's pending hold",
          seed: (state, rowId) => seedRowStatus(state, rowId + 999, "pending", "1 suggestion waiting for follow-up"),
          expectedStatusWrites: 1,
        },
        {
          name: "running placeholder",
          seed: (state) =>
            state.statuses.push({
              id: 700,
              context: "jumi/opencode-review",
              state: "pending",
              description: "Jumi review is running",
              target_url: "https://gitea.example/kirmanak/demo/pulls/7",
            } as Check),
          expectedStatusWrites: 1,
        },
        {
          name: "unrelated pending CI",
          seed: (state) =>
            state.statuses.push({ id: 701, context: "build", state: "pending", description: "ci running" } as Check),
          expectedStatusWrites: 1,
        },
      ];
      for (const testCase of cases) {
        const store = new MemoryReviewJobStore();
        const row = await seedRow(store, ONE_SUGGESTION, { outcome: heldSuggestionOutcome() });
        // The latch starts unconsumed: a lost pending reply (or stop
        // before settlement) reaches recovery before consumption, and
        // recovery must consume it once the hold is known accepted.
        const state = effects();
        seedAttributableVerdict(state, row, ONE_SUGGESTION);
        testCase.seed(state, row.id);
        const api = policyForge(state, { prNumber: row.prNumber, repoYaml: "automerge: true\n" });
        const result = await publishPiPersistedReview(
          api,
          cfg({ forge, automergeEnabled: true }),
          row,
          () => undefined,
          store
        );
        expect({ forge, case: testCase.name, result }).toEqual({
          forge,
          case: testCase.name,
          result: { status: "posted" },
        });
        expect(state.writes.statuses).toBe(testCase.expectedStatusWrites);
        expect(
          (await readSuggestionHold(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: row.prNumber }))
            .consumed
        ).toBe(true);
        expect(jumiStatuses(state).at(-1)).toEqual({
          state: "pending",
          description: "1 suggestion waiting for follow-up",
        });
        expect(jumiStatuses(state).some((status) => status.state === "success")).toBe(false);
        if (testCase.expectedStatusWrites === 1) {
          // The one finished hold carries this row's fragment.
          const posted = state.statuses.at(-1);
          expect(posted?.target_url ?? "").toContain(`#jumi-review-row-${row.id}`);
        }
        // Reclaim twice: no further writes, still no green.
        await publishPiPersistedReview(api, cfg({ forge, automergeEnabled: true }), row, () => undefined, store);
        expect(state.writes.statuses).toBe(testCase.expectedStatusWrites);
      }
    }
  });

  test("no-saved-outcome row keeps its committed pending hold instead of publishing green", async () => {
    // Suggestion hold: the latch was consumed by the first attempt, so a
    // live re-derivation alone predicts plain success.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, ONE_SUGGESTION);
      await markSuggestionHoldConsumed(
        store.skipLatches,
        { owner: OWNER, repo: REPO, issueNumber: row.prNumber },
        HEAD,
        1
      );
      const state = effects();
      seedAttributableVerdict(state, row, ONE_SUGGESTION);
      seedRowStatus(state, row.id, "pending", "1 suggestion waiting for follow-up");
      const api = policyForge(state, { prNumber: row.prNumber, repoYaml: "automerge: true\n" });
      const result = await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(result).toEqual({ status: "posted" });
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
      expect(jumiStatuses(state)).toEqual([{ state: "pending", description: "1 suggestion waiting for follow-up" }]);
      expect((await store.get(row.id))?.recoveryOutcome?.postedState).toBe("pending");
      expect((await store.get(row.id))?.recoveryOutcome?.suggestionHoldPending).toBe(true);
    }
    // Maintainer hold: the opt-out flipped live after the pending hold
    // committed; the outstanding hold still wins for this row.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, MAINTAINER_ONLY);
      const state = effects();
      seedAttributableVerdict(state, row, MAINTAINER_ONLY);
      seedRowStatus(state, row.id, "pending", "waiting on maintainer: 1 question");
      const api = policyForge(state, {
        prNumber: row.prNumber,
        repoYaml: "maintainer_questions_hold_merge: false\n",
      });
      const result = await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(result).toEqual({ status: "posted" });
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
      expect(jumiStatuses(state)).toEqual([{ state: "pending", description: "waiting on maintainer: 1 question" }]);
      expect((await store.get(row.id))?.recoveryOutcome?.postedState).toBe("pending");
    }
  });

  test("no-saved-outcome row with both findings keeps the committed hold kind instead of guessing", async () => {
    // Suggestion hold committed while the maintainer opt-out is live off:
    // the publisher posted the suggestion pending (maintainer held off),
    // so recovery must recognize that form — not throw on a maintainer
    // guess — and restore it as the suggestion hold.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, SUGGESTION_AND_MAINTAINER);
      await markSuggestionHoldConsumed(
        store.skipLatches,
        { owner: OWNER, repo: REPO, issueNumber: row.prNumber },
        HEAD,
        1
      );
      const state = effects();
      seedAttributableVerdict(state, row, SUGGESTION_AND_MAINTAINER);
      seedRowStatus(state, row.id, "pending", "1 suggestion waiting for follow-up");
      const api = policyForge(state, {
        prNumber: row.prNumber,
        repoYaml: "automerge: true\nmaintainer_questions_hold_merge: false\n",
      });
      const result = await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(result).toEqual({ status: "posted" });
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
      expect(jumiStatuses(state)).toEqual([{ state: "pending", description: "1 suggestion waiting for follow-up" }]);
      const saved = (await store.get(row.id))?.recoveryOutcome;
      expect(saved?.postedState).toBe("pending");
      expect(saved?.postedDescription).toBe("1 suggestion waiting for follow-up");
      expect(saved?.suggestionHoldPending).toBe(true);
    }
    // Maintainer hold committed, suggestion hold never engaged (latch
    // still open), live opt-out flipped off: recovery restores the
    // maintainer hold and must not spend the one-hold latch on a
    // suggestion hold that was never posted.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, SUGGESTION_AND_MAINTAINER);
      const state = effects();
      seedAttributableVerdict(state, row, SUGGESTION_AND_MAINTAINER);
      seedRowStatus(state, row.id, "pending", "waiting on maintainer: 1 question");
      const api = policyForge(state, {
        prNumber: row.prNumber,
        repoYaml: "maintainer_questions_hold_merge: false\n",
      });
      const result = await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(result).toEqual({ status: "posted" });
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
      expect(jumiStatuses(state)).toEqual([{ state: "pending", description: "waiting on maintainer: 1 question" }]);
      const saved = (await store.get(row.id))?.recoveryOutcome;
      expect(saved?.postedState).toBe("pending");
      expect(saved?.postedDescription).toBe("waiting on maintainer: 1 question");
      expect(saved?.suggestionHoldPending).toBeUndefined();
      expect(
        (await readSuggestionHold(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: row.prNumber })).consumed
      ).toBeUndefined();
    }
  });

  test("no-saved-outcome pending derivation keeps the committed hold kind under opt-out, latch, and cap drift", async () => {
    // Suggestion hold committed while the maintainer opt-out was off and
    // the latch was spent by the first attempt; the reclaim enables the
    // maintainer hold, so the live derivation now yields maintainer
    // `pending`. The committed suggestion hold wins instead of throwing
    // a description mismatch.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, SUGGESTION_AND_MAINTAINER);
      await markSuggestionHoldConsumed(
        store.skipLatches,
        { owner: OWNER, repo: REPO, issueNumber: row.prNumber },
        HEAD,
        1
      );
      const state = effects();
      seedAttributableVerdict(state, row, SUGGESTION_AND_MAINTAINER);
      seedRowStatus(state, row.id, "pending", "1 suggestion waiting for follow-up");
      const api = policyForge(state, { prNumber: row.prNumber, repoYaml: "automerge: true\n" });
      const result = await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(result).toEqual({ status: "posted" });
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
      expect(jumiStatuses(state)).toEqual([{ state: "pending", description: "1 suggestion waiting for follow-up" }]);
      const saved = (await store.get(row.id))?.recoveryOutcome;
      expect(saved?.postedState).toBe("pending");
      expect(saved?.postedDescription).toBe("1 suggestion waiting for follow-up");
      expect(saved?.suggestionHoldPending).toBe(true);
    }
    // Reverse drift: maintainer hold committed while the suggestion hold
    // was not engaged (latch still open); the reclaim disables the
    // maintainer hold and enables the suggestion hold, so the live
    // derivation yields suggestion `pending`. The committed maintainer
    // hold wins and the suggestion latch is not spent.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, SUGGESTION_AND_MAINTAINER);
      const state = effects();
      seedAttributableVerdict(state, row, SUGGESTION_AND_MAINTAINER);
      seedRowStatus(state, row.id, "pending", "waiting on maintainer: 1 question");
      const api = policyForge(state, {
        prNumber: row.prNumber,
        repoYaml: "automerge: true\nmaintainer_questions_hold_merge: false\n",
      });
      const result = await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(result).toEqual({ status: "posted" });
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
      expect(jumiStatuses(state)).toEqual([{ state: "pending", description: "waiting on maintainer: 1 question" }]);
      const saved = (await store.get(row.id))?.recoveryOutcome;
      expect(saved?.postedState).toBe("pending");
      expect(saved?.postedDescription).toBe("waiting on maintainer: 1 question");
      expect(saved?.suggestionHoldPending).toBeUndefined();
      expect(
        (await readSuggestionHold(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: row.prNumber })).consumed
      ).toBeUndefined();
    }
    // Same-description drift: maintainer hold committed while the
    // suggestion hold was not engaged; the reclaim enables the suggestion
    // hold with the maintainer hold still on, so the live derivation
    // posts the same maintainer description but guesses
    // `suggestionHoldPending`. The matched maintainer kind clears the
    // guess and must not spend the latch.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, SUGGESTION_AND_MAINTAINER);
      const state = effects();
      seedAttributableVerdict(state, row, SUGGESTION_AND_MAINTAINER);
      seedRowStatus(state, row.id, "pending", "waiting on maintainer: 1 question");
      const api = policyForge(state, { prNumber: row.prNumber, repoYaml: "automerge: true\n" });
      const result = await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(result).toEqual({ status: "posted" });
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
      const saved = (await store.get(row.id))?.recoveryOutcome;
      expect(saved?.postedDescription).toBe("waiting on maintainer: 1 question");
      expect(saved?.suggestionHoldPending).toBeUndefined();
      expect(
        (await readSuggestionHold(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: row.prNumber })).consumed
      ).toBeUndefined();
    }
    // Cap drift: three suggestions committed the hold at the first
    // attempt's cap; the reclaim lowers the cap to one, so the live
    // derivation counts one. The row's own committed count still
    // matches and is pinned as the posted description.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, SUGGESTIONS);
      const state = effects();
      seedAttributableVerdict(state, row, SUGGESTIONS);
      seedRowStatus(state, row.id, "pending", "3 suggestions waiting for follow-up");
      const api = policyForge(state, {
        prNumber: row.prNumber,
        repoYaml: "automerge: true\nmax_suggestions: 1\n",
      });
      const result = await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(result).toEqual({ status: "posted" });
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
      const saved = (await store.get(row.id))?.recoveryOutcome;
      expect(saved?.postedState).toBe("pending");
      expect(saved?.postedDescription).toBe("3 suggestions waiting for follow-up");
      expect(saved?.suggestionHoldPending).toBe(true);
      // The latch spends the committed count (3), not the drifted live
      // count (1), so the release description matches the posted hold.
      expect(saved?.suggestionPosted).toBe(3);
      const hold = await readSuggestionHold(store.skipLatches, {
        owner: OWNER,
        repo: REPO,
        issueNumber: row.prNumber,
      });
      expect(hold).toEqual({ consumed: true, headSha: HEAD, count: 3 });
      await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(state.writes.statuses).toBe(0);
    }
    // Fresh `pending` with nothing committed finishes the missing hold
    // once, then replays with no further write.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, SUGGESTION_AND_MAINTAINER);
      const state = effects();
      seedAttributableVerdict(state, row, SUGGESTION_AND_MAINTAINER);
      const api = policyForge(state, {
        prNumber: row.prNumber,
        repoYaml: "automerge: true\nmaintainer_questions_hold_merge: false\n",
      });
      const result = await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(result).toEqual({ status: "posted" });
      expect(state.writes.statuses).toBe(1);
      expect(jumiStatuses(state)).toEqual([{ state: "pending", description: "1 suggestion waiting for follow-up" }]);
      expect(
        (await readSuggestionHold(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: row.prNumber })).consumed
      ).toBe(true);
      await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(state.writes.statuses).toBe(1);
    }
  });

  test("both-effects recovery does not settle posted when the recovered hold latch write fails", async () => {
    const store = new MemoryReviewJobStore();
    const row = await seedRow(store, ONE_SUGGESTION, { outcome: heldSuggestionOutcome() });
    const state = effects();
    seedAttributableVerdict(state, row, ONE_SUGGESTION);
    seedRowStatus(state, row.id, "pending", "1 suggestion waiting for follow-up");
    const inner = store.skipLatches;
    const originalPut = inner.put.bind(inner);
    let failPut = true;
    inner.put = async (key, patch, fence) => {
      const followup = patch.followup as { suggestionHold?: unknown } | undefined;
      if (failPut && followup?.suggestionHold !== undefined) throw new Error("latch write lost");
      await originalPut(key, patch, fence);
    };
    const api = policyForge(state, { prNumber: row.prNumber, repoYaml: "automerge: true\n" });
    await expect(
      publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store)
    ).rejects.toThrow(/suggestion hold consumption failed/);
    expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
    expect(
      (await readSuggestionHold(inner, { owner: OWNER, repo: REPO, issueNumber: row.prNumber })).consumed
    ).toBeUndefined();
    // The bounded retry with the latch writable again consumes the hold
    // once and reports posted without any further forge writes.
    failPut = false;
    const retry = await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
    expect(retry).toEqual({ status: "posted" });
    expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
    expect((await readSuggestionHold(inner, { owner: OWNER, repo: REPO, issueNumber: row.prNumber })).consumed).toBe(
      true
    );
  });

  test("saved maintainer hold finishes once when missing and never overwrites when present", async () => {
    for (const forge of ["gitea", "github"] as const) {
      for (const statusPresent of [false, true]) {
        const store = new MemoryReviewJobStore();
        const outcome = derivePublishedReviewOutcome({
          markdown: MAINTAINER_ONLY,
          runner: RUNNER,
          policy: {
            blockingQuestionAuthors: [],
            risksBlock: true,
            maintainerQuestionsHoldEnabled: true,
            suggestionCap: 5,
          },
        });
        expect(outcome?.postedState).toBe("pending");
        const row = await seedRow(store, MAINTAINER_ONLY, { outcome: outcome ?? undefined });
        const state = effects();
        seedAttributableVerdict(state, row, MAINTAINER_ONLY);
        if (statusPresent) seedRowStatus(state, row.id, "pending", "waiting on maintainer: 1 question");
        const api = policyForge(state, { prNumber: row.prNumber });
        const result = await publishPiPersistedReview(
          api,
          cfg({ forge, automergeEnabled: true }),
          row,
          () => undefined,
          store
        );
        expect({ forge, statusPresent, result }).toEqual({ forge, statusPresent, result: { status: "posted" } });
        expect(state.writes.statuses).toBe(statusPresent ? 0 : 1);
        expect(jumiStatuses(state).at(-1)).toEqual({
          state: "pending",
          description: "waiting on maintainer: 1 question",
        });
        await publishPiPersistedReview(api, cfg({ forge, automergeEnabled: true }), row, () => undefined, store);
        expect(state.writes.statuses).toBe(statusPresent ? 0 : 1);
        expect(jumiStatuses(state).some((status) => status.state === "success")).toBe(false);
      }
    }
  });

  test("replay after release does not rearm the hold, and a new review on the same SHA posts plain success", async () => {
    const store = new MemoryReviewJobStore();
    const row = await seedRow(store, ONE_SUGGESTION, { outcome: heldSuggestionOutcome() });
    const state = effects();
    const api = policyForge(state, { prNumber: row.prNumber, repoYaml: "automerge: true\n" });
    await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
    expect(jumiStatuses(state)).toEqual([{ state: "pending", description: "1 suggestion waiting for follow-up" }]);
    expect(
      (await readSuggestionHold(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: row.prNumber })).consumed
    ).toBe(true);
    await store.markPublished(row.id, "worker-1", { state: "succeeded" });
    // The authorized release through the normal follow-up settlement
    // path: a completed follow-up posts exactly one success.
    await settleFollowUpHold({
      api,
      owner: OWNER,
      repo: REPO,
      prNumber: row.prNumber,
      latches: store.skipLatches,
      latchKey: { owner: OWNER, repo: REPO, issueNumber: row.prNumber },
      intent: { kind: "completed" },
      trigger: { event: "workflow_job", sender: "jumi" },
      botUsername: BOT,
      defaultBranch: "main",
      log: () => undefined,
    });
    expect(jumiStatuses(state).filter((status) => status.state === "success")).toEqual([
      { state: "success", description: suggestionHoldCompletedDescription(1) },
    ]);
    const writesAfterRelease = { ...state.writes };
    const settled = await store.get(row.id);
    const replay = await publishPiPersistedReview(
      api,
      cfg({ automergeEnabled: true }),
      settled ?? row,
      () => undefined,
      store
    );
    expect(replay).toEqual({ status: "posted" });
    expect(state.writes).toEqual(writesAfterRelease);
    expect(jumiStatuses(state).at(-1)).toEqual({
      state: "success",
      description: "1 suggestion (follow-up completed)",
    });
    // A new review on the same SHA (new row, latch already consumed)
    // derives plain success; the released hold is not rearmed for it.
    const consumedOutcome = derivePublishedReviewOutcome({
      markdown: ONE_SUGGESTION,
      runner: RUNNER,
      policy: {
        blockingQuestionAuthors: [],
        risksBlock: true,
        maintainerQuestionsHoldEnabled: true,
        suggestionCap: 5,
      },
      statusHold: {
        settingsForHold: validSettings("automerge: true\n"),
        holdOptedIn: true,
        automergeEnabled: true,
        suggestionHoldLatch: "consumed",
      },
    });
    expect(consumedOutcome?.postedState).toBe("success");
    const row2 = await seedRow(store, ONE_SUGGESTION, { outcome: consumedOutcome ?? undefined });
    const api2 = policyForge(state, { prNumber: row2.prNumber, repoYaml: "automerge: true\n" });
    await publishPiPersistedReview(api2, cfg({ automergeEnabled: true }), row2, () => undefined, store);
    expect(jumiStatuses(state).at(-1)).toEqual({ state: "success", description: "1 suggestion" });
    expect(
      state.statuses.filter(
        (status) => status.state === "pending" && (status.target_url ?? "").includes(`#jumi-review-row-${row2.id}`)
      )
    ).toHaveLength(0);
  });

  test("cap lowered to zero still consumes the committed suggestion count on recovery", async () => {
    // Both effects committed but the latch write was lost with the POST
    // reply, and a settings edit lowered `max_suggestions` to 0 before
    // reclaim: the fresh derivation counts zero suggestions, yet the
    // committed pending hold for this row is the evidence. Recovery
    // must spend the latch with the committed count (3), not return
    // silently with the latch open.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, SUGGESTIONS);
      const state = effects();
      seedAttributableVerdict(state, row, SUGGESTIONS);
      seedRowStatus(state, row.id, "pending", "3 suggestions waiting for follow-up");
      const api = policyForge(state, {
        prNumber: row.prNumber,
        repoYaml: "automerge: true\nmax_suggestions: 0\n",
      });
      const result = await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(result).toEqual({ status: "posted" });
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
      const saved = (await store.get(row.id))?.recoveryOutcome;
      expect(saved?.postedDescription).toBe("3 suggestions waiting for follow-up");
      expect(saved?.suggestionPosted).toBe(3);
      expect(
        await readSuggestionHold(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: row.prNumber })
      ).toEqual({ consumed: true, headSha: HEAD, count: 3 });
    }
    // Same drift with the verdict missing: the publisher finishes only
    // the verdict and consumes the latch in the skip-status branch,
    // again with the committed count rather than the live zero.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, SUGGESTIONS);
      const state = effects();
      seedRowStatus(state, row.id, "pending", "3 suggestions waiting for follow-up");
      const api = policyForge(state, {
        prNumber: row.prNumber,
        repoYaml: "automerge: true\nmax_suggestions: 0\n",
      });
      const result = await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(result).toEqual({ status: "posted" });
      expect(state.writes.statuses).toBe(0);
      expect(state.writes.reviews).toBe(1);
      expect((await store.get(row.id))?.recoveryOutcome?.suggestionPosted).toBe(3);
      expect(
        await readSuggestionHold(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: row.prNumber })
      ).toEqual({ consumed: true, headSha: HEAD, count: 3 });
    }
  });

  test("recovered holds release exactly once through the normal settlement paths", async () => {
    // Suggestion hold recovered under a drifted cap (committed 3, live
    // cap 1): the completed follow-up settlement releases with the
    // committed count, a second settlement posts nothing, and replaying
    // recovery afterwards does not rearm the pending hold.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, SUGGESTIONS);
      const state = effects();
      seedAttributableVerdict(state, row, SUGGESTIONS);
      seedRowStatus(state, row.id, "pending", "3 suggestions waiting for follow-up");
      const api = policyForge(state, {
        prNumber: row.prNumber,
        repoYaml: "automerge: true\nmax_suggestions: 1\n",
      });
      await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(
        await readSuggestionHold(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: row.prNumber })
      ).toEqual({ consumed: true, headSha: HEAD, count: 3 });
      const settle = () =>
        settleFollowUpHold({
          api,
          owner: OWNER,
          repo: REPO,
          prNumber: row.prNumber,
          latches: store.skipLatches,
          latchKey: { owner: OWNER, repo: REPO, issueNumber: row.prNumber },
          intent: { kind: "completed" },
          trigger: { event: "workflow_job", sender: "jumi" },
          botUsername: BOT,
          defaultBranch: "main",
          log: () => undefined,
        });
      await settle();
      expect(jumiStatuses(state).filter((status) => status.state === "success")).toEqual([
        { state: "success", description: "3 suggestions (follow-up completed)" },
      ]);
      const writesAfterRelease = { ...state.writes };
      await settle();
      expect(state.writes).toEqual(writesAfterRelease);
      await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(state.writes).toEqual(writesAfterRelease);
      expect(jumiStatuses(state).filter((status) => status.state === "pending")).toHaveLength(1);
    }
    // Maintainer hold recovered with the latch still open: a wake with
    // no authorized reply keeps the hold; a trusted maintainer reply
    // through `settleFollowUpHold` releases it exactly once.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, MAINTAINER_ONLY);
      const state = effects();
      seedAttributableVerdict(state, row, MAINTAINER_ONLY);
      seedRowStatus(state, row.id, "pending", "waiting on maintainer: 1 question");
      const api = policyForge(state, { prNumber: row.prNumber, repoYaml: "automerge: true\n" });
      await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
      expect(
        (await readSuggestionHold(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: row.prNumber })).consumed
      ).toBeUndefined();
      const settle = (trigger: { event: string; commentId?: number; sender: string }) =>
        settleFollowUpHold({
          api,
          owner: OWNER,
          repo: REPO,
          prNumber: row.prNumber,
          latches: store.skipLatches,
          latchKey: { owner: OWNER, repo: REPO, issueNumber: row.prNumber },
          intent: { kind: "completed" },
          trigger,
          botUsername: BOT,
          defaultBranch: "main",
          deploymentTrusted: ["alice"],
          log: () => undefined,
        });
      await settle({ event: "workflow_job", sender: "jumi" });
      expect(jumiStatuses(state).some((status) => status.state === "success")).toBe(false);
      state.comments.push(makeComment({ id: 7777, body: "answered, thanks", user: makeUser({ login: "alice" }) }));
      await settle({ event: "issue_comment", commentId: 7777, sender: "alice" });
      expect(jumiStatuses(state).filter((status) => status.state === "success")).toEqual([
        { state: "success", description: "No blocking issues" },
      ]);
      const writesAfterRelease = { ...state.writes };
      await settle({ event: "issue_comment", commentId: 7777, sender: "alice" });
      expect(state.writes).toEqual(writesAfterRelease);
      await publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store);
      expect(state.writes).toEqual(writesAfterRelease);
    }
  });

  test("moved head and cancellation withhold hold writes", async () => {
    // Moved head: even with both effects committed for the old head, a
    // stale publisher writes nothing.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, ONE_SUGGESTION, { outcome: heldSuggestionOutcome() });
      const state = effects();
      seedAttributableVerdict(state, row, ONE_SUGGESTION);
      seedRowStatus(state, row.id, "pending", "1 suggestion waiting for follow-up");
      const api = policyForge(state, {
        prNumber: row.prNumber,
        repoYaml: "automerge: true\n",
        getPR: async () =>
          makePR({
            number: row.prNumber,
            head: makeBranch({ sha: "fedcba9876543210fedcba9876543210fedcba98" }),
            user: makeUser({ login: "alice" }),
            state: "open",
            merged: false,
          }),
      });
      await expect(
        publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store)
      ).rejects.toThrow(/head moved/);
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
      expect(jumiStatuses(state)).toHaveLength(1);
    }
    // Cancellation lands before reclaim: no verdict or status write.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, ONE_SUGGESTION, { outcome: heldSuggestionOutcome() });
      const stored = store.rows.find((candidate) => candidate.id === row.id);
      if (!stored) throw new Error("row missing");
      stored.cancelRequested = true;
      const state = effects();
      const api = policyForge(state, { prNumber: row.prNumber, repoYaml: "automerge: true\n" });
      await expect(
        publishPiPersistedReview(api, cfg({ automergeEnabled: true }), row, () => undefined, store)
      ).rejects.toThrow(/cancel/);
      expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
    }
  });
});
