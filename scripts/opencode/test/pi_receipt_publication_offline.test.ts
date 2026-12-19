import { describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeIssueApi } from "../src/forge_fake.ts";
import { jumiPrBodyRegion, PR_BODY_FENCE_END, PR_BODY_FENCE_START } from "../src/implement.ts";
import { type PiJobSeams, runPiWorkerJob } from "../src/pi_jobs.ts";
import { PI_GO_MODEL_ID, PI_GO_PROVIDER_ID } from "../src/pi_opencode_go.ts";
import { refreshPiWorkerPrBody } from "../src/pi_pr_body.ts";
import type { PiProfileCatalog } from "../src/pi_profiles.ts";
import type { Comment, IssueApi, Pull } from "../src/ports.ts";
import { BODY_ONLY_REVIEW_ACTION, type PersistReviewResult } from "../src/review.ts";
import type { ReviewJob } from "../src/types.ts";
import { withEnv } from "./harness/env.ts";
import { git } from "./harness/git.ts";
import { type LoopbackStep, makeLoopback } from "./harness/loopback.ts";
import { withTempDirs } from "./harness/temp.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 12;
const PR = 127;
const HEAD = "a".repeat(40);
const BOT = "jumi";
const RUNNER = { type: "pi", model: "pi-go-spark" } as const;

const INFRA_NOTE = "Verify: not run (infrastructure error running `sh check.sh`)";
const PASS_NOTE = "Verify: passed (`sh check.sh`)";
const PRIOR_RECEIPT = "Verify: failed after 2 attempts (`sh prior-check.sh`)";
const OLD_WRITEUP = "Old owned writeup for the pull request.";
const OLD_EXTERIOR_TOP = "Maintainer preamble before the refresh fault.";
const OLD_EXTERIOR_TRAILER = "Maintainer trailer before the refresh fault.";
const OPENING_WRITEUP = "Fix the app by writing fixed into app.txt.";
const CHANGED_PROSE = "Clarified the follow-up explanation with the requested detail.";
const NO_CHANGES_REASON = "Only the pull request description changed; the tree is clean.";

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

function countReceipts(text: string): number {
  return text.split("\n").filter((line) => /^Verify:\s+(passed\b|failed\b|not run\b)/.test(line.trim())).length;
}

function regionOf(body: string): string {
  return jumiPrBodyRegion(body) ?? "";
}

function exteriorOf(body: string): string {
  const end = body.lastIndexOf(PR_BODY_FENCE_END);
  const start = body.lastIndexOf(PR_BODY_FENCE_START, end);
  if (end < 0 || start < 0) return body;
  return `${body.slice(0, start)}${body.slice(end + PR_BODY_FENCE_END.length)}`;
}

function ownedBody(top: string, trailer: string): string {
  const region = [
    PR_BODY_FENCE_START,
    OLD_WRITEUP,
    "",
    `Fixes #${ISSUE}`,
    "",
    "_Jumi · pi · test-model_",
    "",
    PRIOR_RECEIPT,
    PR_BODY_FENCE_END,
  ].join("\n");
  return `${top}\n\n${region}\n\n${trailer}`;
}

function replaceExterior(body: string, top: string, trailer: string): string {
  const start = body.indexOf(PR_BODY_FENCE_START);
  const end = body.indexOf(PR_BODY_FENCE_END, start);
  if (start < 0 || end < 0) throw new Error("fenced body missing");
  const regionBlock = body.slice(start, end + PR_BODY_FENCE_END.length);
  return `${top}\n\n${regionBlock}\n\n${trailer}`;
}

function failedReviewSticky(headSha: string): Comment {
  return {
    id: 55,
    body: [
      `<!-- jumi-review:${OWNER}/${REPO}#${PR} -->`,
      "### Jumi review",
      "",
      `Reviewed commit: \`${headSha}\``,
      "",
      "src/a.ts:10: 🔴 bug: null deref.",
      "<!-- jumi-check: failure -->",
    ].join("\n"),
    user: { login: BOT },
    created_at: "2026-09-11T00:00:00Z",
    updated_at: "2026-09-11T00:00:00Z",
  };
}

function humanTriggerComment(): Comment {
  return {
    id: 101,
    body: "please update the pull request notes",
    user: { login: "alice" },
    created_at: "2026-09-11T00:00:00Z",
    updated_at: "2026-09-11T00:00:00Z",
  };
}

interface FakeFaults {
  getAfterSession?: Error;
  patchOnce?: Error;
}

function makeFakePrForge(opts: {
  initialBody: string;
  comments?: readonly Comment[];
  faults?: FakeFaults;
  verifyYml?: string;
  headSha?: string;
}) {
  const headSha = opts.headSha ?? HEAD;
  const state = { body: opts.initialBody, updatedAt: "2026-09-11T01:02:03Z" };
  const reads: string[] = [];
  const getFailures: Error[] = [];
  const patchAttempts: string[] = [];
  const patchConfirmed: string[] = [];
  const patchFailures: Error[] = [];
  const createdBodies: string[] = [];
  let getCalls = 0;
  let sessionStarted = false;
  let getFaultLeft = opts.faults?.getAfterSession ? 1 : 0;
  let patchFaultLeft = opts.faults?.patchOnce ? 1 : 0;

  const pull = (): Pull => ({
    number: PR,
    title: "Fix the thing",
    body: state.body,
    state: "open",
    html_url: `https://gitea.example/${OWNER}/${REPO}/pulls/${PR}`,
    user: { login: "alice" },
    head: {
      ref: "feature",
      sha: headSha,
      repo: { full_name: `${OWNER}/${REPO}`, clone_url: `https://gitea.example/${OWNER}/${REPO}.git` },
    },
    base: { ref: "main", sha: "basesha" },
    merged: false,
    created_at: "2026-09-11T00:00:00Z",
    updated_at: state.updatedAt,
  });

  const api = makeIssueApi({
    getRepo: async () => ({
      name: REPO,
      full_name: `${OWNER}/${REPO}`,
      html_url: `https://gitea.example/${OWNER}/${REPO}`,
      clone_url: `https://gitea.example/${OWNER}/${REPO}.git`,
      default_branch: "main",
      owner: { login: OWNER },
      private: false,
    }),
    getRepoFile: async (_owner, repo, path) => {
      if (repo === "jumi-config" || repo === ".jumi") return { found: true as const, content: "{}\n" };
      if (path === ".jumi.yml" && opts.verifyYml !== undefined) {
        return { found: true as const, content: opts.verifyYml };
      }
      return { found: false as const };
    },
    getPR: async () => {
      getCalls++;
      if (opts.faults?.getAfterSession && sessionStarted && getFaultLeft > 0) {
        getFaultLeft--;
        const err = opts.faults.getAfterSession;
        getFailures.push(err);
        throw err;
      }
      reads.push(state.body);
      return pull();
    },
    createPullRequest: async (_owner, _repo, input) => {
      const body = (input as { body: string }).body;
      createdBodies.push(body);
      state.body = body;
      state.updatedAt = "2026-09-11T02:00:00Z";
      return pull();
    },
    updatePullRequestBody: async (_owner, _repo, _number, next: string) => {
      patchAttempts.push(next);
      if (opts.faults?.patchOnce && patchFaultLeft > 0) {
        patchFaultLeft--;
        const err = opts.faults.patchOnce;
        patchFailures.push(err);
        throw err;
      }
      state.body = next;
      state.updatedAt = "2026-09-11T03:00:00Z";
      patchConfirmed.push(next);
      return pull();
    },
    listIssueComments: async () => [...(opts.comments ?? [])],
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
  });

  return {
    api,
    state,
    reads,
    getFailures,
    patchAttempts,
    patchConfirmed,
    patchFailures,
    createdBodies,
    getCalls: () => getCalls,
    markSessionStarted: () => {
      sessionStarted = true;
    },
  };
}

async function seedBare(bare: string, seed: string): Promise<void> {
  git(seed, ["init", "-q"]);
  git(seed, ["config", "user.email", "test@example.com"]);
  git(seed, ["config", "user.name", "test"]);
  await writeFile(join(seed, "app.txt"), "broken\n");
  await writeFile(join(seed, "check.sh"), "#!/bin/sh\ngrep -q fixed app.txt\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "init"]);
  git(seed, ["branch", "-M", "main"]);
  git(seed, ["checkout", "-qb", "feature"]);
  git(seed, ["checkout", "-q", "main"]);
  git(process.cwd(), ["clone", "-q", "--bare", seed, bare]);
}

function checkoutSeam(bare: string, branch: string, startRef: string) {
  return async (workdir: string) => {
    await rm(workdir, { recursive: true, force: true });
    git(process.cwd(), ["clone", "-q", bare, workdir]);
    git(workdir, ["checkout", "-qB", branch, startRef]);
    return {
      branch,
      env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
      cleanup: async () => undefined,
    };
  };
}

function loopbackSeams(
  providerId: string,
  steps: LoopbackStep[],
  opts: {
    bare: string;
    branch: string;
    startRef: string;
    verifyRunScript?: PiJobSeams["verifyRunScript"];
    markSessionStarted?: () => void;
  }
): PiJobSeams {
  return {
    sandboxAvailable: true,
    prepareCheckout: checkoutSeam(opts.bare, opts.branch, opts.startRef),
    ...(opts.verifyRunScript ? { verifyRunScript: opts.verifyRunScript } : {}),
    sessionDepsFor: async () => {
      opts.markSessionStarted?.();
      const { runtime, model } = await makeLoopback(providerId, steps);
      return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
    },
  };
}

const workerConfigBase = (home: string, work: string) => ({
  workdir: work,
  home,
  giteaUrl: "https://gitea.example",
  giteaToken: "token",
  botUsername: BOT,
});

describe("offline pi receipt publication and refresh fixtures", () => {
  test("dirty implement with infra verify publishes the saved opening equal to the created body, then receipt-only refresh replaces the owned receipt", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      await withTempDirs(
        ["jumi-receipt-home-", "jumi-receipt-work-", "jumi-receipt-bare-", "jumi-receipt-seed-"],
        async (home, work, bare, seed) => {
          await seedBare(bare!, seed!);
          const forge = makeFakePrForge({
            initialBody: "",
            verifyYml: "verify:\n  run: sh check.sh\n",
          });
          const saved: PersistReviewResult[] = [];
          const logs: string[] = [];
          let verifyCalls = 0;
          const result = await runPiWorkerJob({
            kind: "implement",
            owner: OWNER,
            repo: REPO,
            issueNumber: ISSUE,
            title: "Fix the thing",
            body: "Please implement this.",
            defaultBranch: "main",
            config: workerConfigBase(home!, work!),
            api: forge.api as unknown as IssueApi,
            logger: (line) => logs.push(line),
            deployment: piDeployment(),
            save: async (persisted) => {
              saved.push(persisted);
            },
            seams: loopbackSeams(
              "jumi-pi-receipt-implement",
              [
                { tool: "edit", args: { path: "app.txt", edits: [{ oldText: "broken", newText: "fixed" }] } },
                { tool: "jumi_set_pr_body", args: { markdown: OPENING_WRITEUP } },
                { tool: "jumi_set_handoff", args: { notes: "done" } },
              ],
              {
                bare: bare!,
                branch: "jumi/issue-12-fix-the-thing",
                startRef: "origin/main",
                verifyRunScript: async () => {
                  verifyCalls++;
                  return { status: "failed", exitCode: 127, output: "check.sh: not found", durationMs: 1 };
                },
              }
            ),
          });

          expect(result.status).toBe("pr");
          expect(verifyCalls).toBe(1);
          const created = forge.api.callsTo("createPullRequest");
          expect(created).toHaveLength(1);
          const createdBody = (created[0]!.args[2] as { body: string }).body;
          const savedMarkdowns = saved.filter(
            (item): item is Extract<PersistReviewResult, { kind: "markdown" }> => item.kind === "markdown"
          );
          expect(savedMarkdowns).toHaveLength(1);
          const opening = savedMarkdowns[0]!.markdown;
          expect(opening).toBe(createdBody);
          expect(forge.createdBodies).toEqual([createdBody]);
          expect(forge.state.body).toBe(opening);
          expect(regionOf(opening)).toContain(OPENING_WRITEUP);
          expect(countReceipts(regionOf(opening))).toBe(1);
          expect(regionOf(opening)).toContain(INFRA_NOTE);
          expect(regionOf(opening)).not.toContain("Verify: passed");
          expect(countReceipts(exteriorOf(opening))).toBe(0);
          expect(logs.some((line) => line.includes("verify infra:") && line.includes(INFRA_NOTE))).toBe(true);

          const patchesBefore = forge.patchAttempts.length;
          const refreshed = await refreshPiWorkerPrBody({
            api: forge.api as unknown as IssueApi,
            owner: OWNER,
            repo: REPO,
            prNumber: PR,
            issueNumber: ISSUE,
            description: null,
            runner: RUNNER,
            secrets: [],
            verifyNote: PASS_NOTE,
            fallbackHeadSha: HEAD,
            log: (line) => logs.push(line),
          });
          expect(refreshed.changed).toBe(true);
          expect(forge.patchAttempts).toHaveLength(patchesBefore + 1);
          expect(forge.patchConfirmed).toHaveLength(1);
          const updated = forge.patchConfirmed[0]!;
          const updatedRegion = regionOf(updated);
          expect(countReceipts(updatedRegion)).toBe(1);
          expect(updatedRegion).toContain(PASS_NOTE);
          expect(updatedRegion).not.toContain(INFRA_NOTE);
          expect(updatedRegion).not.toContain("infrastructure error");
          expect(updatedRegion).toContain(OPENING_WRITEUP);
          expect(exteriorOf(updated)).toBe(exteriorOf(opening));
          expect(countReceipts(exteriorOf(updated))).toBe(0);
          expect(forge.state.body).toBe(updated);
        }
      );
    });
  });

  async function runCleanFollowUp(opts: {
    home: string;
    work: string;
    bare: string;
    initialBody: string;
    faults?: FakeFaults;
    providerId: string;
    changedProse?: string;
  }) {
    const forge = makeFakePrForge({
      initialBody: opts.initialBody,
      comments: [humanTriggerComment(), failedReviewSticky(HEAD)],
      ...(opts.faults ? { faults: opts.faults } : {}),
    });
    const logs: string[] = [];
    const queued: ReviewJob[] = [];
    const saved: PersistReviewResult[] = [];
    const result = await runPiWorkerJob({
      kind: "follow-up",
      owner: OWNER,
      repo: REPO,
      issueNumber: ISSUE,
      prNumber: PR,
      headSha: HEAD,
      title: "Fix the thing",
      body: "Please implement this.",
      defaultBranch: "main",
      trigger: {
        event: "comment",
        commentId: 101,
        sender: "alice",
        body: "please update the pull request notes",
      },
      config: workerConfigBase(opts.home, opts.work),
      api: forge.api as unknown as IssueApi,
      logger: (line) => logs.push(line),
      deployment: piDeployment(),
      save: async (persisted) => {
        saved.push(persisted);
      },
      reviewQueue: {
        enqueue: (job: ReviewJob) => {
          queued.push(job);
          return { key: `${job.action}-${job.prNumber}`, queued: true };
        },
      },
      seams: loopbackSeams(
        opts.providerId,
        [
          { tool: "jumi_set_pr_body", args: { markdown: opts.changedProse ?? CHANGED_PROSE } },
          { tool: "jumi_no_changes", args: { reason: NO_CHANGES_REASON } },
        ],
        {
          bare: opts.bare,
          branch: "feature",
          startRef: "origin/feature",
          markSessionStarted: forge.markSessionStarted,
        }
      ),
    });
    return { forge, logs, queued, saved, result };
  }

  test("clean no-changes follow-up with changed prose queues one same-head followup-body review", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      await withTempDirs(
        ["jumi-receipt-home-", "jumi-receipt-work-", "jumi-receipt-bare-", "jumi-receipt-seed-"],
        async (home, work, bare, seed) => {
          await seedBare(bare!, seed!);
          const initialBody = ownedBody(OLD_EXTERIOR_TOP, OLD_EXTERIOR_TRAILER);
          const { forge, queued, result } = await runCleanFollowUp({
            home: home!,
            work: work!,
            bare: bare!,
            initialBody,
            providerId: "jumi-pi-receipt-success",
          });
          expect(result.status).toBe("no-changes");
          expect(forge.patchAttempts).toHaveLength(1);
          expect(forge.patchConfirmed).toHaveLength(1);
          const payload = forge.patchConfirmed[0]!;
          expect(payload).toContain(CHANGED_PROSE);
          expect(exteriorOf(payload)).toBe(exteriorOf(initialBody));
          expect(countReceipts(regionOf(payload))).toBe(0);
          expect(queued).toHaveLength(1);
          expect(queued[0]?.action).toBe(BODY_ONLY_REVIEW_ACTION);
          expect(queued[0]?.action).toBe("followup-body");
          expect(queued[0]?.prNumber).toBe(PR);
          expect(queued[0]?.headSha).toBe(HEAD);
          expect(queued[0]?.delivery).toBe(`followup-body-${PR}-${HEAD}`);
          expect(queued[0]?.prUpdatedAt).toBeTruthy();
        }
      );
    });
  });

  test("refresh GET fault at worker boundary: earlier reads succeed, zero PATCH, no confirmed change, no-changes preserved, zero reviews", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      await withTempDirs(
        ["jumi-receipt-home-", "jumi-receipt-work-", "jumi-receipt-bare-", "jumi-receipt-seed-"],
        async (home, work, bare, seed) => {
          await seedBare(bare!, seed!);
          const initialBody = ownedBody(OLD_EXTERIOR_TOP, OLD_EXTERIOR_TRAILER);
          const injected = new Error("injected refresh GET fault");
          const { forge, logs, queued, result } = await runCleanFollowUp({
            home: home!,
            work: work!,
            bare: bare!,
            initialBody,
            faults: { getAfterSession: injected },
            providerId: "jumi-pi-receipt-get-fault",
          });
          expect(forge.reads.length).toBeGreaterThan(0);
          expect(forge.reads[0]).toBe(initialBody);
          expect(forge.getFailures).toEqual([injected]);
          expect(forge.patchAttempts).toHaveLength(0);
          expect(forge.patchConfirmed).toHaveLength(0);
          expect(forge.state.body).toBe(initialBody);
          expect(logs.some((line) => line.includes("PR body not refreshed: forge error"))).toBe(true);
          expect(logs.some((line) => line.includes(injected.message))).toBe(true);
          expect(result.status).toBe("no-changes");
          expect(queued).toHaveLength(0);
        }
      );
    });
  });

  test("refresh PATCH fault at worker boundary: earlier reads succeed, one attempted unconfirmed PATCH, no-changes preserved, zero reviews", async () => {
    await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      await withTempDirs(
        ["jumi-receipt-home-", "jumi-receipt-work-", "jumi-receipt-bare-", "jumi-receipt-seed-"],
        async (home, work, bare, seed) => {
          await seedBare(bare!, seed!);
          const initialBody = ownedBody(OLD_EXTERIOR_TOP, OLD_EXTERIOR_TRAILER);
          const injected = new Error("injected refresh PATCH fault");
          const { forge, logs, queued, result } = await runCleanFollowUp({
            home: home!,
            work: work!,
            bare: bare!,
            initialBody,
            faults: { patchOnce: injected },
            providerId: "jumi-pi-receipt-patch-fault",
          });
          expect(forge.reads.length).toBeGreaterThanOrEqual(2);
          expect(forge.reads.at(-1)).toBe(initialBody);
          expect(forge.patchFailures).toEqual([injected]);
          expect(forge.patchAttempts).toHaveLength(1);
          const attempted = forge.patchAttempts[0]!;
          expect(attempted).not.toBe(initialBody);
          expect(attempted).toContain(CHANGED_PROSE);
          expect(countReceipts(regionOf(attempted))).toBe(0);
          expect(forge.patchConfirmed).toHaveLength(0);
          expect(forge.state.body).toBe(initialBody);
          expect(logs.some((line) => line.includes("PR body not refreshed: forge error"))).toBe(true);
          expect(logs.some((line) => line.includes(injected.message))).toBe(true);
          expect(result.status).toBe("no-changes");
          expect(queued).toHaveLength(0);
        }
      );
    });
  });

  for (const faultKind of ["get", "patch"] as const) {
    test(`production refresh reports no confirmed change for the injected ${faultKind.toUpperCase()} fault while capturing attempts`, async () => {
      const initialBody = ownedBody(OLD_EXTERIOR_TOP, OLD_EXTERIOR_TRAILER);
      const injected = new Error(`injected direct ${faultKind.toUpperCase()} fault`);
      const forge = makeFakePrForge({
        initialBody,
        faults: faultKind === "get" ? { getAfterSession: injected } : { patchOnce: injected },
      });
      if (faultKind === "get") forge.markSessionStarted();
      const logs: string[] = [];
      const refreshed = await refreshPiWorkerPrBody({
        api: forge.api as unknown as IssueApi,
        owner: OWNER,
        repo: REPO,
        prNumber: PR,
        issueNumber: ISSUE,
        description: CHANGED_PROSE,
        runner: RUNNER,
        secrets: [],
        fallbackHeadSha: HEAD,
        log: (line) => logs.push(line),
      });
      expect(refreshed).toEqual({ changed: false, headSha: HEAD });
      expect(logs.some((line) => line.includes("PR body not refreshed: forge error"))).toBe(true);
      expect(logs.some((line) => line.includes(injected.message))).toBe(true);
      expect(forge.state.body).toBe(initialBody);
      expect(forge.patchConfirmed).toHaveLength(0);
      if (faultKind === "get") {
        expect(forge.getFailures).toEqual([injected]);
        expect(forge.patchAttempts).toHaveLength(0);
      } else {
        expect(forge.patchFailures).toEqual([injected]);
        expect(forge.patchAttempts).toHaveLength(1);
        expect(forge.patchAttempts[0]).toContain(CHANGED_PROSE);
      }
    });
  }

  for (const faultKind of ["get", "patch"] as const) {
    test(`after refresh ${faultKind.toUpperCase()} fault, a fresh receipt-only refresh keeps changed exterior and publishes one fresh receipt`, async () => {
      await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
        await withTempDirs(
          ["jumi-receipt-home-", "jumi-receipt-work-", "jumi-receipt-bare-", "jumi-receipt-seed-"],
          async (home, work, bare, seed) => {
            await seedBare(bare!, seed!);
            const initialBody = ownedBody(OLD_EXTERIOR_TOP, OLD_EXTERIOR_TRAILER);
            const injected = new Error(`injected refresh ${faultKind.toUpperCase()} fault`);
            const { forge, queued, result } = await runCleanFollowUp({
              home: home!,
              work: work!,
              bare: bare!,
              initialBody,
              faults: faultKind === "get" ? { getAfterSession: injected } : { patchOnce: injected },
              providerId: `jumi-pi-receipt-next-after-${faultKind}`,
            });
            expect(result.status).toBe("no-changes");
            expect(queued).toHaveLength(0);
            expect(forge.state.body).toBe(initialBody);

            const newExteriorTop = `Maintainer preamble changed after the ${faultKind} fault.`;
            const newExteriorTrailer = `Maintainer trailer changed after the ${faultKind} fault.`;
            const changedExteriorBody = replaceExterior(initialBody, newExteriorTop, newExteriorTrailer);
            forge.state.body = changedExteriorBody;
            forge.state.updatedAt = "2026-09-11T04:00:00Z";

            const readsBefore = forge.reads.length;
            const patchAttemptsBefore = forge.patchAttempts.length;
            const patchConfirmedBefore = forge.patchConfirmed.length;
            const freshReceipt = `Verify: passed (\`sh fresh-after-${faultKind}.sh\`)`;
            expect(freshReceipt).not.toBe(PRIOR_RECEIPT);
            if (faultKind === "patch") {
              expect(countReceipts(regionOf(forge.patchAttempts[0]!))).toBe(0);
              expect(forge.patchAttempts[0]).not.toContain(freshReceipt);
            }
            const logs: string[] = [];
            const refreshed = await refreshPiWorkerPrBody({
              api: forge.api as unknown as IssueApi,
              owner: OWNER,
              repo: REPO,
              prNumber: PR,
              issueNumber: ISSUE,
              description: null,
              runner: RUNNER,
              secrets: [],
              verifyNote: freshReceipt,
              fallbackHeadSha: HEAD,
              log: (line) => logs.push(line),
            });

            expect(refreshed.changed).toBe(true);
            expect(forge.getFailures).toHaveLength(faultKind === "get" ? 1 : 0);
            expect(forge.patchFailures).toHaveLength(faultKind === "patch" ? 1 : 0);
            expect(forge.reads).toHaveLength(readsBefore + 1);
            const freshRead = forge.reads.at(-1)!;
            expect(freshRead).toBe(changedExteriorBody);
            expect(freshRead).toContain(newExteriorTop);
            expect(freshRead).toContain(newExteriorTrailer);
            expect(forge.patchAttempts).toHaveLength(patchAttemptsBefore + 1);
            expect(forge.patchConfirmed).toHaveLength(patchConfirmedBefore + 1);
            const payload = forge.patchConfirmed.at(-1)!;
            expect(payload).toBe(forge.patchAttempts.at(-1)!);
            expect(exteriorOf(payload)).toBe(exteriorOf(changedExteriorBody));
            expect(payload).toContain(newExteriorTop);
            expect(payload).toContain(newExteriorTrailer);
            expect(payload).not.toContain(OLD_EXTERIOR_TOP);
            expect(payload).not.toContain(OLD_EXTERIOR_TRAILER);
            const region = regionOf(payload);
            expect(countReceipts(region)).toBe(1);
            expect(region).toContain(freshReceipt);
            expect(region).not.toContain(PRIOR_RECEIPT);
            expect(countReceipts(exteriorOf(payload))).toBe(0);
            expect(region).toContain(OLD_WRITEUP);
            expect(forge.state.body).toBe(payload);
          }
        );
      });
    });
  }
});
