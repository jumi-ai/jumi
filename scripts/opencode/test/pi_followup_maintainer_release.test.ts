import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { JUMI_REVIEW_CONTEXT } from "../src/ci.ts";
import { readFollowUpLatch } from "../src/followup.ts";
import { forgePreset, makeIssueApi } from "../src/forge_fake.ts";
import { type PiJobSeams, runPiWorkerJob } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import type { IssueApi } from "../src/ports.ts";
import { MemoryReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import { MemoryRouterSitStore } from "../src/router_sits.ts";
import { MemorySkipLatchStore } from "../src/skip_latches.ts";
import type { ReviewJob } from "../src/types.ts";
import { processWorkerTick } from "../src/worker.ts";
import { type ForgePreset, forEachForge } from "./fakes/forge.ts";
import { makeBranch, makeComment, makeIssueJob, makePR, makeRepo, makeUser, makeWorkerConfig } from "./fixtures.ts";
import { withEnv } from "./harness/env.ts";
import { git } from "./harness/git.ts";
import { type LoopbackStep, makeLoopback } from "./harness/loopback.ts";
import { withTempDirs } from "./harness/temp.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 12;
const PR = 127;
const BOT = "jumi";
const INLINE_REVIEW_ID = 4109;
const SUMMARY_REVIEW_ID = 4110;
const REPLY_ID = 86577;
const REVIEW_REPLY_ID = 86578;
const QUESTION_INLINE_ID = 9001;
const NEW_HEAD = "b".repeat(40);
const BASE_SHA = "c".repeat(40);

let providerSeq = 0;

function goCatalog(): PiProfileCatalog {
  return {
    "pi-go-spark": {
      provider: PI_GO_PROVIDER_ID,
      model: PI_GO_MODEL_ID,
      effort: "high",
      endpoint: "https://opencode.ai/zen/go/v1",
      fundingPool: "go-pool",
      payer: "go-subscription",
      credentialRef: "env:EXAMPLE_GO_KEY",
      scopes: ["public"],
      sku: "contributor",
    },
  };
}

function piDeployment() {
  return { mode: "pi" as const, catalog: goCatalog(), allowlist: ["pi-go-spark"] };
}

function summaryBody(sha: string): string {
  return [
    `<!-- jumi-review:${OWNER}/${REPO}#${PR} -->`,
    "### Jumi review",
    "",
    `Reviewed commit: \`${sha}\``,
    "",
    "<!-- jumi-findings-list:start -->",
    `- ❓ [\`src/foo.ts:73\`](https://forge.example/${OWNER}/${REPO}/pulls/${PR}#issuecomment-1): maintainer: please file the follow-up issue?`,
    "<!-- jumi-findings-list:end -->",
    "",
    "<!-- jumi-check: success; 1 maintainer question -->",
  ].join("\n");
}

function heldReviews(sha: string): unknown[] {
  return [
    {
      id: INLINE_REVIEW_ID,
      body: "",
      user: makeUser({ login: BOT }),
      commit_id: sha,
      submitted_at: "2026-11-19T18:29:19Z",
      updated_at: "2026-11-19T18:29:19Z",
    },
    {
      id: SUMMARY_REVIEW_ID,
      body: summaryBody(sha),
      user: makeUser({ login: BOT }),
      commit_id: sha,
      submitted_at: "2026-11-19T18:29:20Z",
      updated_at: "2026-11-19T18:29:20Z",
    },
  ];
}

function questionInline() {
  return {
    ...makeComment({
      id: QUESTION_INLINE_ID,
      body: `❓ maintainer: please file the follow-up issue?\n\n<!-- jumi-review:${OWNER}/${REPO}#${PR} -->`,
      user: makeUser({ login: BOT }),
    }),
    path: "src/foo.ts",
    pull_request_review_id: INLINE_REVIEW_ID,
  };
}

function replyInline() {
  return {
    ...makeComment({
      id: REPLY_ID,
      body: "Answered here: the follow-up issue is filed, thanks.",
      user: makeUser({ login: "alice" }),
    }),
    path: "src/foo.ts",
    pull_request_review_id: INLINE_REVIEW_ID,
  };
}

function topLevelReply() {
  return makeComment({
    id: REPLY_ID,
    body: "Answered here: the follow-up issue is filed, thanks.",
    user: makeUser({ login: "alice" }),
  });
}

async function seedBare(bare: string, seed: string): Promise<string> {
  git(seed, ["init", "-q"]);
  git(seed, ["config", "user.email", "test@example.com"]);
  git(seed, ["config", "user.name", "test"]);
  await mkdir(join(seed, "src"), { recursive: true });
  await writeFile(join(seed, "src", "foo.ts"), "old\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "init"]);
  git(seed, ["branch", "-M", "main"]);
  git(seed, ["checkout", "-qb", "feature"]);
  const headSha = git(seed, ["rev-parse", "HEAD"]);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
  return headSha;
}

type ReplyKind = "inline" | "top-level" | "review-shaped-unverifiable" | "review-shaped" | "review-shaped-jumi";

interface RunOpts {
  preset: ForgePreset;
  replyKind: ReplyKind;
  steps?: LoopbackStep[];
  pastCapGrant?: boolean;
  redCi?: boolean;
  rejectStatusWrite?: boolean;
  moveHeadDuringSession?: boolean;
  openRiskInline?: boolean;
  reviewStatusState?: string;
  failReviewsAfterSession?: boolean;
  failSitClear?: boolean;
}

async function runPiMaintainerFollowUp(opts: RunOpts) {
  return withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    return withTempDirs(
      ["jumi-pi-hold-home-", "jumi-pi-hold-work-", "jumi-pi-hold-bare-", "jumi-pi-hold-seed-"],
      async (home, work, bare, seed) => {
        const headSha = await seedBare(bare!, seed!);
        const bareHeadBefore = git(bare!, ["rev-parse", "feature"]);
        const sits = new MemoryRouterSitStore();
        const latches = new MemorySkipLatchStore();
        if (opts.pastCapGrant) {
          await latches.put(
            { owner: OWNER, repo: REPO, issueNumber: ISSUE },
            {
              followup: {
                prNumber: PR,
                round: 3,
                handledCommentIds: [],
                handledReviewIds: [],
                handledReviewFindings: [],
                answerGrant: { kind: "comment", id: REPLY_ID },
              },
            }
          );
        }
        await sits.remember(OWNER, REPO, PR, "waiting-maintainer");
        await sits.rememberMaintainerWait(OWNER, REPO, PR, headSha);

        if (opts.failSitClear) {
          sits.clear = async () => {
            throw new Error("board down");
          };
        }
        // Gitea's inline reply wake is review-shaped (worker_webhook routes
        // `pull_request_review_comment` to a `reviewId` trigger, never a
        // `commentId`): seed the reply as a PullReview so the gate can
        // recheck it by ID in `state.reviews`.
        const giteaInlineReviewShaped = opts.preset.name === "gitea" && opts.replyKind === "inline";
        const replyReview =
          opts.replyKind === "review-shaped" || giteaInlineReviewShaped
            ? {
                id: REVIEW_REPLY_ID,
                body: "Answered here: the follow-up issue is filed, thanks.",
                user: makeUser({ login: "alice" }),
                commit_id: headSha,
                submitted_at: "2026-11-19T18:29:30Z",
                updated_at: "2026-11-19T18:29:30Z",
              }
            : opts.replyKind === "review-shaped-jumi"
              ? {
                  id: REVIEW_REPLY_ID,
                  body: "Answered here: the follow-up issue is filed, thanks.",
                  user: makeUser({ login: BOT }),
                  commit_id: headSha,
                  submitted_at: "2026-11-19T18:29:30Z",
                  updated_at: "2026-11-19T18:29:30Z",
                }
              : undefined;
        const state = {
          sessionStarted: false,
          headSha,
          reviews: [...heldReviews(headSha), ...(replyReview ? [replyReview] : [])] as unknown[],
          comments: opts.replyKind === "top-level" ? ([topLevelReply()] as unknown[]) : ([] as unknown[]),
          inlines: [
            questionInline(),
            ...(opts.replyKind === "top-level" ? [] : [replyInline()]),
            ...(opts.openRiskInline
              ? [
                  {
                    ...makeComment({
                      id: 9002,
                      body: `🟡 risk: race in the retry loop.\n\n<!-- jumi-review:${OWNER}/${REPO}#${PR} -->`,
                      user: makeUser({ login: BOT }),
                    }),
                    path: "src/bar.ts",
                    pull_request_review_id: INLINE_REVIEW_ID,
                  },
                ]
              : []),
          ] as unknown[],
        };
        const postedStatuses: Array<{ sha: string; state: string; context?: string; description?: string }> = [];

        const pullFor = (sha: string) =>
          makePR({
            number: PR,
            title: "Fix the thing",
            body: `Fixes #${ISSUE}`,
            user: makeUser({ login: "alice" }),
            html_url: `https://forge.example/${OWNER}/${REPO}/pulls/${PR}`,
            head: {
              label: `${OWNER}:feature`,
              ref: "feature",
              sha,
              repo: makeRepo({ private: false }),
              repo_id: 10,
            },
            base: makeBranch({ label: `${OWNER}:main`, ref: "main", sha: BASE_SHA }),
          });

        const api = makeIssueApi({
          capabilities: opts.preset.capabilities,
          getRepo: async () =>
            ({
              name: REPO,
              full_name: `${OWNER}/${REPO}`,
              html_url: `https://forge.example/${OWNER}/${REPO}`,
              clone_url: `https://forge.example/${OWNER}/${REPO}.git`,
              default_branch: "main",
              owner: { login: OWNER },
              private: false,
            }) as never,
          getRepoFile: async (_owner: string, repo: string) => {
            if (repo === "jumi-config" || repo === ".jumi") return { found: true as const, content: "{}\n" };
            return { found: false as const };
          },
          getPR: async () => pullFor(state.headSha) as never,
          listOpenPulls: async () => [pullFor(state.headSha)] as never,
          listIssueComments: async () => state.comments as never,
          listPullReviews: async () => {
            if (opts.failReviewsAfterSession && state.sessionStarted) throw new Error("503 reviews unavailable");
            return state.reviews as never;
          },
          listPullReviewComments: async () => state.inlines as never,
          listCommitStatuses: async (_owner: string, _repo: string, sha: string) => {
            if (String(sha) !== state.headSha) return [] as never;
            const rows: Array<Record<string, unknown>> = [
              {
                id: 1,
                context: JUMI_REVIEW_CONTEXT,
                state: opts.reviewStatusState ?? "pending",
                status: opts.reviewStatusState ?? "pending",
                description:
                  opts.reviewStatusState === "success" ? "No blocking issues" : "waiting on maintainer: 1 question",
              },
            ];
            if (opts.redCi) {
              rows.push({ id: 2, context: "checks", state: "failure", status: "failure", description: "boom" });
            }
            return rows as never;
          },
          listCheckRuns: async (_owner: string, _repo: string, sha: string) =>
            opts.redCi && String(sha) === state.headSha
              ? ([{ id: 9, name: "checks", head_sha: sha, status: "completed", conclusion: "failure" }] as never)
              : ([] as never),
          listActionJobs: async (_owner: string, _repo: string, filter?: unknown) =>
            opts.redCi && (filter as { headSha?: string } | undefined)?.headSha === state.headSha
              ? ([
                  { id: 9, name: "checks", head_sha: state.headSha, status: "completed", conclusion: "failure" },
                ] as never)
              : ([] as never),
          getActionJobLogs: async () => "##[error] boom",
          createCommitStatus: async (
            _owner: string,
            _repo: string,
            sha: string,
            status: { state: string; description?: string; context?: string }
          ) => {
            if (opts.rejectStatusWrite) throw new Error("409 status write refused");
            postedStatuses.push({ sha, state: status.state, context: status.context, description: status.description });
            return status as never;
          },
        } as never);

        const trigger =
          opts.replyKind === "review-shaped" || opts.replyKind === "review-shaped-jumi" || giteaInlineReviewShaped
            ? {
                event: "pull_request_review_comment",
                reviewId: REVIEW_REPLY_ID,
                sender: "alice",
                body: "Answered here: the follow-up issue is filed, thanks.",
              }
            : opts.replyKind === "inline"
              ? {
                  event: "pull_request_review_comment",
                  commentId: REPLY_ID,
                  sender: "alice",
                  body: "Answered here: the follow-up issue is filed, thanks.",
                }
              : opts.replyKind === "top-level"
                ? {
                    event: "issue_comment",
                    commentId: REPLY_ID,
                    sender: "alice",
                    body: "Answered here: the follow-up issue is filed, thanks.",
                  }
                : {
                    event: "pull_request_review_comment",
                    sender: "alice",
                    body: "Answered here: the follow-up issue is filed, thanks.",
                  };

        const queued: ReviewJob[] = [];
        const claimStore = new MemoryReviewJobStore();
        let escalationFence: { jobId: number; leasedBy: string; generation: number } | undefined;
        if (opts.redCi && opts.steps) {
          await claimStore.enqueueIssue(
            makeIssueJob({
              delivery: "pi-hold-escalation-worker",
              owner: OWNER,
              repo: REPO,
              issueNumber: ISSUE,
              prNumber: PR,
              headSha,
              mode: "follow-up",
            })
          );
          const worker = await claimStore.lease("pi-hold-escalation-worker", 60_000, new Date(), WORKER_JOB_KINDS);
          if (!worker) throw new Error("expected worker lease");
          escalationFence = { jobId: worker.id, leasedBy: "pi-hold-escalation-worker", generation: 0 };
        }
        const reviewQueue = {
          enqueue: (job: ReviewJob) => {
            queued.push(job);
            return { key: `${job.action}-${job.prNumber}`, queued: true };
          },
          escalations: claimStore.escalations,
        };
        const logs: string[] = [];
        let modelCalls = 0;
        const steps: LoopbackStep[] = opts.steps ?? [
          {
            tool: "jumi_no_changes",
            args: { reason: "The maintainer answer resolves the question; nothing to change." },
          },
        ];
        const seams: PiJobSeams = {
          sandboxAvailable: true,
          prepareCheckout: async (workdir: string) => {
            const { rm } = await import("node:fs/promises");
            await rm(workdir, { recursive: true, force: true });
            git(process.cwd(), ["clone", "-q", bare!, workdir]);
            git(workdir, ["checkout", "-qB", "feature", "origin/feature"]);
            return {
              branch: "feature",
              env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
              cleanup: async () => undefined,
            };
          },
          sessionDepsFor: async () => {
            modelCalls += 1;
            state.sessionStarted = true;
            if (opts.moveHeadDuringSession) {
              state.headSha = NEW_HEAD;
              state.reviews = heldReviews(NEW_HEAD);
              await sits.rememberMaintainerWait(OWNER, REPO, PR, NEW_HEAD);
            }
            providerSeq += 1;
            const { runtime, model } = await makeLoopback(`jumi-pi-hold-${providerSeq}`, steps);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
        };

        const result = await runPiWorkerJob({
          kind: "follow-up",
          owner: OWNER,
          repo: REPO,
          issueNumber: ISSUE,
          prNumber: PR,
          headSha,
          title: "Fix the thing",
          body: "Please address the review feedback.",
          defaultBranch: "main",
          trigger,
          config: {
            workdir: work!,
            home: home!,
            giteaUrl: "https://forge.example",
            giteaToken: "token",
            botUsername: BOT,
          },
          api: api as unknown as IssueApi,
          logger: (line) => logs.push(line),
          deployment: piDeployment(),
          trustedSenderLogins: ["alice"],
          forgeKind: opts.preset.name,
          skipLatches: latches,
          sits,
          reviewQueue,
          escalationClaims: claimStore.escalations,
          ...(escalationFence ? { escalationFence } : {}),
          save: async () => undefined,
          seams,
        });

        return {
          result,
          logs,
          queued,
          claimStore,
          claimRows: claimStore.rows.filter((row) => row.kind === "review"),
          modelCalls,
          postedStatuses,
          api,
          sits,
          latches,
          headSha,
          bareHeadBefore,
          bareHeadAfter: git(bare!, ["rev-parse", "feature"]),
        };
      }
    );
  });
}

function expectReleased(run: Awaited<ReturnType<typeof runPiMaintainerFollowUp>>): void {
  expect(run.result.status).toBe("no-changes");
  expect(run.modelCalls).toBe(1);
  expect(run.postedStatuses).toEqual([
    { sha: run.headSha, state: "success", context: JUMI_REVIEW_CONTEXT, description: "No blocking issues" },
  ]);
  expect(run.api.callsTo("createCommitStatus")).toHaveLength(1);
  expect(run.queued).toHaveLength(0);
  expect(run.api.callsTo("createPullReview")).toHaveLength(0);
  expect(run.api.callsTo("submitPullReview")).toHaveLength(0);
  expect(run.bareHeadAfter).toBe(run.bareHeadBefore);
  expect(run.logs.some((line) => line.includes("maintainer hold released") && line.includes("1 answered"))).toBe(true);
}

async function expectHeld(run: Awaited<ReturnType<typeof runPiMaintainerFollowUp>>, headSha?: string): Promise<void> {
  expect(run.result.status).toBe("no-changes");
  expect(run.modelCalls).toBe(1);
  expect(run.postedStatuses.filter((status) => status.state === "success")).toHaveLength(0);
  await expect(run.sits.getMaintainerWait(OWNER, REPO, PR)).resolves.toMatchObject({ headSha: headSha ?? run.headSha });
}

forEachForge("pi follow-up no-changes releases the maintainer hold for a trusted inline reply", async (preset) => {
  const run = await runPiMaintainerFollowUp({ preset, replyKind: "inline" });
  expectReleased(run);
  await expect(run.sits.getMaintainerWait(OWNER, REPO, PR)).resolves.toBeUndefined();
  await expect(run.sits.get(OWNER, REPO, PR)).resolves.toBeUndefined();
});

forEachForge("pi follow-up no-changes releases the maintainer hold for a trusted top-level reply", async (preset) => {
  const run = await runPiMaintainerFollowUp({ preset, replyKind: "top-level" });
  expectReleased(run);
  await expect(run.sits.getMaintainerWait(OWNER, REPO, PR)).resolves.toBeUndefined();
});

test("pi follow-up no-changes releases the hold for an admitted past-cap answer", async () => {
  const run = await runPiMaintainerFollowUp({
    preset: forgePreset("github"),
    replyKind: "top-level",
    pastCapGrant: true,
  });
  expectReleased(run);
  const latch = await readFollowUpLatch(run.latches, { owner: OWNER, repo: REPO, issueNumber: ISSUE });
  expect(latch.round).toBe(4);
  expect(latch.handledCommentIds).toContain(REPLY_ID);
  expect(latch.answerGrant).toMatchObject({ kind: "comment", id: REPLY_ID });
  await expect(run.sits.getMaintainerWait(OWNER, REPO, PR)).resolves.toBeUndefined();
});

test("gitea review-shaped inline wake with sender and text alone does not release the hold", async () => {
  const run = await runPiMaintainerFollowUp({
    preset: forgePreset("gitea"),
    replyKind: "review-shaped-unverifiable",
  });
  await expectHeld(run);
  expect(run.api.callsTo("createCommitStatus")).toHaveLength(0);
  expect(run.logs.some((line) => line.includes("no-authorized-reply"))).toBe(true);
});

test("gitea review-shaped inline wake with a verifiable reviewId releases the hold", async () => {
  const run = await runPiMaintainerFollowUp({
    preset: forgePreset("gitea"),
    replyKind: "review-shaped",
  });
  expectReleased(run);
  await expect(run.sits.getMaintainerWait(OWNER, REPO, PR)).resolves.toBeUndefined();
});

test("gitea review-shaped wake whose reviewId names a Jumi review does not release the hold", async () => {
  const run = await runPiMaintainerFollowUp({
    preset: forgePreset("gitea"),
    replyKind: "review-shaped-jumi",
  });
  await expectHeld(run);
  expect(run.api.callsTo("createCommitStatus")).toHaveLength(0);
  expect(run.logs.some((line) => line.includes("no-authorized-reply"))).toBe(true);
});

test("pi follow-up completion does not touch either commit when the head moves to a new held review", async () => {
  const run = await runPiMaintainerFollowUp({
    preset: forgePreset("github"),
    replyKind: "top-level",
    moveHeadDuringSession: true,
  });
  await expectHeld(run, NEW_HEAD);
  expect(run.postedStatuses).toHaveLength(0);
  expect(run.api.callsTo("createCommitStatus")).toHaveLength(0);
  expect(run.logs.some((line) => line.includes("head-mismatch"))).toBe(true);
});

test("pi follow-up completion keeps the wait when the status write is rejected", async () => {
  const run = await runPiMaintainerFollowUp({
    preset: forgePreset("github"),
    replyKind: "inline",
    rejectStatusWrite: true,
  });
  await expectHeld(run);
  expect(run.api.callsTo("createCommitStatus")).toHaveLength(1);
  expect(run.logs.some((line) => line.includes("failed to post status"))).toBe(true);
});

test("pi red-CI escalation returning no-changes does not release the hold", async () => {
  const run = await runPiMaintainerFollowUp({
    preset: forgePreset("gitea"),
    replyKind: "inline",
    redCi: true,
    steps: [
      {
        tool: "jumi_escalate",
        args: { check: "checks", reason: "The failing check needs an upstream fix; options are in the pull body." },
      },
    ],
  });
  await expectHeld(run);
  expect(run.api.callsTo("createCommitStatus")).toHaveLength(0);
  expect(run.claimRows).toHaveLength(1);
  expect(run.claimRows[0]?.headSha).toBe(run.headSha);
  expect(
    await run.claimStore.escalations.listCoverage({
      owner: OWNER,
      repo: REPO,
      prNumber: PR,
      headSha: run.headSha,
    })
  ).toHaveLength(1);
  expect(run.logs.some((line) => line.includes("escalate from tool for checks"))).toBe(true);
});

test("pi qualifying red-CI no-changes completion releases only the review check", async () => {
  const run = await runPiMaintainerFollowUp({
    preset: forgePreset("gitea"),
    replyKind: "inline",
    redCi: true,
  });
  expectReleased(run);
  expect(run.postedStatuses.every((status) => status.context === JUMI_REVIEW_CONTEXT)).toBe(true);
  await expect(run.sits.getMaintainerWait(OWNER, REPO, PR)).resolves.toBeUndefined();
});

test("worker tick admits a past-cap answer and releases the hold on completion", async () => {
  await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
    await withTempDirs(
      ["jumi-pi-hold-tick-home-", "jumi-pi-hold-tick-work-", "jumi-pi-hold-tick-bare-", "jumi-pi-hold-tick-seed-"],
      async (home, work, bare, seed) => {
        const headSha = await seedBare(bare!, seed!);
        const store = new MemoryReviewJobStore();
        await store.setIssueSkipReason(OWNER, REPO, ISSUE, "stuck: too many follow-up rounds");
        await store.skipLatches.put(
          { owner: OWNER, repo: REPO, issueNumber: ISSUE },
          {
            followup: {
              prNumber: PR,
              round: 3,
              lastHeadSha: headSha,
              handledCommentIds: [],
              handledReviewIds: [],
              handledReviewFindings: [],
              updatedAt: "2026-09-11T00:00:00Z",
            },
          }
        );
        await store.sits.remember(OWNER, REPO, PR, "waiting-maintainer");
        await store.sits.rememberMaintainerWait(OWNER, REPO, PR, headSha);
        const pr = makePR({
          number: PR,
          title: "Fix the thing",
          body: `Fixes #${ISSUE}`,
          user: makeUser({ login: "alice" }),
          html_url: `https://forge.example/${OWNER}/${REPO}/pulls/${PR}`,
          head: {
            label: `${OWNER}:feature`,
            ref: "feature",
            sha: headSha,
            repo: makeRepo({ private: false }),
            repo_id: 10,
          },
          base: makeBranch({ label: `${OWNER}:main`, ref: "main", sha: BASE_SHA }),
        });
        const postedStatuses: Array<{ sha: string; state: string; context?: string }> = [];
        const api = makeIssueApi({
          capabilities: forgePreset("gitea").capabilities,
          getRepo: async () =>
            ({
              name: REPO,
              full_name: `${OWNER}/${REPO}`,
              html_url: `https://forge.example/${OWNER}/${REPO}`,
              clone_url: bare!,
              default_branch: "main",
              owner: { login: OWNER },
              private: false,
            }) as never,
          getPR: async () => pr as never,
          listOpenPulls: async () => [pr] as never,
          listIssueComments: async () => [topLevelReply()] as never,
          listPullReviews: async () => heldReviews(headSha) as never,
          listPullReviewComments: async () => [questionInline()] as never,
          listCommitStatuses: async (_o: string, _r: string, sha: string) =>
            String(sha) === headSha
              ? ([
                  {
                    id: 1,
                    context: JUMI_REVIEW_CONTEXT,
                    state: "pending",
                    status: "pending",
                    description: "waiting on maintainer: 1 question",
                  },
                ] as never)
              : ([] as never),
          listCheckRuns: async () => [] as never,
          listActionJobs: async () => [] as never,
          getActionJobLogs: async () => "" as never,
          getRepoFile: async (_o: string, repo: string) =>
            repo === "jumi-config" || repo === ".jumi"
              ? { found: true as const, content: "{}\n" }
              : { found: false as const },
          listPullCommits: async () => [] as never,
          getPRFiles: async () => [] as never,
          getCollaboratorPermission: async () => ({ permission: "write" }) as never,
          createCommitStatus: async (
            _o: string,
            _r: string,
            sha: string,
            status: { state: string; context?: string }
          ) => {
            postedStatuses.push({ sha, state: status.state, context: status.context });
            return status as never;
          },
        } as never);
        await store.enqueueIssue(
          makeIssueJob({
            mode: "follow-up",
            prNumber: PR,
            headSha,
            defaultBranch: "main",
            trigger: { event: "issue_comment", commentId: REPLY_ID, sender: "alice" } as never,
          })
        );
        let modelCalls = 0;
        const seams: PiJobSeams = {
          sandboxAvailable: true,
          sessionDepsFor: async () => {
            modelCalls += 1;
            providerSeq += 1;
            const { runtime, model } = await makeLoopback(`jumi-pi-hold-tick-${providerSeq}`, [
              { tool: "jumi_no_changes", args: { reason: "answered; nothing to change" } },
            ]);
            return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
          },
          prepareCheckout: async (dir: string) => {
            const { rm } = await import("node:fs/promises");
            await rm(dir, { recursive: true, force: true });
            git(process.cwd(), ["clone", "-q", bare!, dir]);
            git(dir, ["checkout", "-qB", "feature", "origin/feature"]);
            return {
              branch: "feature",
              env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
              cleanup: async () => undefined,
            };
          },
        };
        const logs: string[] = [];
        const config = makeWorkerConfig({
          workdir: work!,
          home: home!,
          harnessMode: "pi",
          forge: "gitea",
          trustedSenderLogins: ["alice"],
        } as never) as never;
        const tick = await processWorkerTick(
          store,
          config,
          api as unknown as IssueApi,
          "worker-1",
          {
            piDeployment: piDeployment() as never,
            piSeams: seams as never,
            followUp: async () => ({ status: "skipped" as const, reason: "legacy should not run on pi" }) as never,
          } as never,
          (m) => logs.push(m)
        );
        expect(tick).toBe("processed");
        expect(modelCalls).toBe(1);
        expect(postedStatuses).toEqual([{ sha: headSha, state: "success", context: JUMI_REVIEW_CONTEXT }]);
        expect(logs.some((line) => line.includes("answer round admitted"))).toBe(true);
        expect(logs.some((line) => line.includes("maintainer hold released"))).toBe(true);
        await expect(store.sits.getMaintainerWait(OWNER, REPO, PR)).resolves.toBeUndefined();
        const latch = await readFollowUpLatch(store.skipLatches, { owner: OWNER, repo: REPO, issueNumber: ISSUE });
        expect(latch.round).toBe(4);
        expect(latch.handledCommentIds).toContain(REPLY_ID);
      }
    );
  });
});

test("pi follow-up completion keeps the hold while a companion risk is open", async () => {
  const run = await runPiMaintainerFollowUp({
    preset: forgePreset("github"),
    replyKind: "top-level",
    openRiskInline: true,
  });
  await expectHeld(run);
  expect(run.api.callsTo("createCommitStatus")).toHaveLength(0);
  expect(run.logs.some((line) => line.includes("risk-findings"))).toBe(true);
});

test("pi follow-up completion clears the wait without reposting an existing success", async () => {
  const run = await runPiMaintainerFollowUp({
    preset: forgePreset("github"),
    replyKind: "inline",
    reviewStatusState: "success",
  });
  expect(run.result.status).toBe("no-changes");
  expect(run.modelCalls).toBe(1);
  expect(run.postedStatuses).toHaveLength(0);
  expect(run.api.callsTo("createCommitStatus")).toHaveLength(0);
  await expect(run.sits.getMaintainerWait(OWNER, REPO, PR)).resolves.toBeUndefined();
});

test("pi follow-up completion keeps the wait when a required settlement read fails", async () => {
  const run = await runPiMaintainerFollowUp({
    preset: forgePreset("github"),
    replyKind: "inline",
    failReviewsAfterSession: true,
  });
  await expectHeld(run);
  expect(run.api.callsTo("createCommitStatus")).toHaveLength(0);
  expect(run.logs.some((line) => line.includes("failed to load pull reviews"))).toBe(true);
});

test("pi follow-up completion reports failed board cleanup without undoing the confirmed success", async () => {
  const run = await runPiMaintainerFollowUp({
    preset: forgePreset("github"),
    replyKind: "inline",
    failSitClear: true,
  });
  expect(run.result.status).toBe("no-changes");
  expect(run.modelCalls).toBe(1);
  expect(run.postedStatuses).toEqual([
    { sha: run.headSha, state: "success", context: JUMI_REVIEW_CONTEXT, description: "No blocking issues" },
  ]);
  expect(run.logs.some((line) => line.includes("sit clear failed") && line.includes("board down"))).toBe(true);
  await expect(run.sits.getMaintainerWait(OWNER, REPO, PR)).resolves.toBeUndefined();
});

describe("pi follow-up maintainer release fixtures", () => {
  test("seeds a held pair whose summary is a complete success", () => {
    expect(summaryBody("abc123")).toContain("jumi-check: success; 1 maintainer question");
    expect(heldReviews("abc123")).toHaveLength(2);
  });
});
