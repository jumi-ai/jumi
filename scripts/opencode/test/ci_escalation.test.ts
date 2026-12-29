import { describe, expect, test } from "bun:test";
import { type FailedCheck, isCheckHandled, isRerunSpent, readCiLatch, recordCiHandled } from "../src/ci.ts";
import {
  ESCALATION_NOTE_PREFIX,
  escalationBypassCheckFromMarkdown,
  escalationBypassRejectionReason,
  escalationReviewNote,
  maybeRevokeRejectedEscalation,
  rejectedEscalationBypassCheck,
  revokeEscalationForRejectedReview,
  selectEffectiveVerdictWithEscalationBypass,
  withEscalationNote,
} from "../src/ci_escalation.ts";
import { tryHandleEscalatedRedCi } from "../src/followup_escalation.ts";
import { handlePiRedCiNoChanges } from "../src/pi_red_ci.ts";
import { MemoryReviewJobStore, WORKER_JOB_KINDS } from "../src/review_jobs.ts";
import { skipLatchesFor } from "../src/skip_latches.ts";
import { makeIssueJob } from "./fixtures.ts";
import { withDirs } from "./harness/temp.ts";

function failedCheck(name: string, jobId: number): FailedCheck {
  return {
    name,
    state: "failure",
    description: `${name} failed`,
    jobId,
    capped: `${name} log`,
    logHash: `hash-${name}`,
  };
}

async function seedWorkerFence(store: MemoryReviewJobStore) {
  await store.enqueueIssue(
    makeIssueJob({
      delivery: "worker-1",
      owner: "o",
      repo: "r",
      issueNumber: 12,
      prNumber: 127,
      headSha: "headsha",
      mode: "follow-up",
    })
  );
  const worker = await store.lease("worker-1", 60_000, new Date(), WORKER_JOB_KINDS);
  if (!worker) throw new Error("expected worker lease");
  return { jobId: worker.id, leasedBy: "worker-1", generation: 0 };
}

function reviewRows(store: MemoryReviewJobStore) {
  return store.rows.filter((row) => row.kind === "review");
}

function coverageFor(store: MemoryReviewJobStore) {
  return store.escalations.listCoverage({ owner: "o", repo: "r", prNumber: 127, headSha: "headsha" });
}

describe("single-check escalation leaves other red checks on the rerun/stuck path", () => {
  test("legacy: matched check is recorded while the other check stays remaining", async () => {
    const store = new MemoryReviewJobStore();
    const fence = await seedWorkerFence(store);
    const redChecks = [failedCheck("build", 9), failedCheck("lint", 10)];
    const stickies: string[] = [];
    let attempts = 0;
    let destroyed = false;
    const outcome = await tryHandleEscalatedRedCi({
      redChecks,
      escalation: { check: "build", reason: "upstream Koin crash; hold or pin 2.4.21" },
      isCleanBaseMergeOnly: false,
      owner: "o",
      repo: "r",
      issueNumber: 12,
      prNumber: 127,
      headSha: "headsha",
      sha: "headsha",
      reviewQueue: store,
      fence,
      redact: (value) => value,
      log: () => undefined,
      sticky: async (body) => void stickies.push(body),
      recordAttempt: async () => void attempts++,
      destroyWorkspace: async () => {
        destroyed = true;
      },
      refreshBody: async () => undefined,
      refreshTitle: async () => undefined,
    });
    // The claim is admitted and the review queued, but the round is not
    // finished: the non-escalated check still needs rerun/stuck.
    expect(outcome.escalated).toBe(true);
    expect(outcome.remaining.map((check) => check.name)).toEqual(["lint"]);
    expect(outcome.escalationSticky).toContain("build");
    expect(reviewRows(store)).toHaveLength(1);
    expect(reviewRows(store)[0]?.delivery).toBe("followup-body-127-headsha");
    expect(await coverageFor(store)).toHaveLength(1);
    expect(stickies).toHaveLength(0);
    expect(attempts).toBe(0);
    expect(destroyed).toBe(false);
  });

  test("legacy: escalation covering every red check finishes the round", async () => {
    const store = new MemoryReviewJobStore();
    const fence = await seedWorkerFence(store);
    const stickies: string[] = [];
    const outcome = await tryHandleEscalatedRedCi({
      redChecks: [failedCheck("build", 9)],
      escalation: { check: "build", reason: "upstream Koin crash; hold or pin 2.4.21" },
      isCleanBaseMergeOnly: false,
      owner: "o",
      repo: "r",
      issueNumber: 12,
      prNumber: 127,
      headSha: "headsha",
      sha: "headsha",
      reviewQueue: store,
      fence,
      redact: (value) => value,
      log: () => undefined,
      sticky: async (body) => void stickies.push(body),
      recordAttempt: async () => undefined,
      destroyWorkspace: async () => undefined,
      refreshBody: async () => undefined,
      refreshTitle: async () => undefined,
    });
    expect(outcome.escalated).toBe(true);
    expect(outcome.remaining).toHaveLength(0);
    expect(reviewRows(store)).toHaveLength(1);
    expect(await coverageFor(store)).toHaveLength(1);
    expect(stickies).toHaveLength(1);
    expect(stickies[0]).toContain("build");
  });

  test("pi: non-escalated check still gets its automatic rerun in the same round", async () => {
    await withDirs(async (home) => {
      const store = new MemoryReviewJobStore();
      const fence = await seedWorkerFence(store);
      const rerunCalls: number[] = [];
      const stickies: string[] = [];
      const api = {
        findStickyIssueComment: async () => undefined,
        createIssueComment: async (_o: string, _r: string, _i: number, body: string) => void stickies.push(body),
        updateIssueComment: async (_o: string, _r: string, _id: number, body: string) => void stickies.push(body),
        rerunActionJob: async (_o: string, _r: string, jobId: number) => void rerunCalls.push(jobId),
      };
      const result = await handlePiRedCiNoChanges({
        api: api as never,
        owner: "o",
        repo: "r",
        issueNumber: 12,
        prNumber: 127,
        headSha: "headsha",
        home,
        botUsername: "jumi",
        ci: {
          sha: "headsha",
          pending: false,
          failed: [failedCheck("build", 9), failedCheck("lint", 10)],
          unhandled: [failedCheck("build", 9), failedCheck("lint", 10)],
          empty: false,
          checks: [],
          pendingOptional: [],
        },
        autoRerunEnabled: true,
        noChangesReason: "nothing to fix",
        escalation: { check: "build", reason: "upstream Koin crash; hold or pin 2.4.21" },
        reviewQueue: store,
        fence,
        runnerLabel: undefined,
        publishSecrets: [],
        log: () => undefined,
      });
      expect(result).toEqual({ status: "no-changes" });
      // Only the non-escalated check reruns; the escalated one is exempt.
      expect(rerunCalls).toEqual([10]);
      expect(reviewRows(store)).toHaveLength(1);
      expect(reviewRows(store)[0]?.delivery).toBe("followup-body-127-headsha");
      expect(await coverageFor(store)).toHaveLength(1);
      // The single sticky mentions both the escalation and the rerun.
      expect(stickies).toHaveLength(1);
      expect(stickies[0]).toContain("build");
      expect(stickies[0]).toContain("lint");
    });
  });
});

describe("escalation admission is fail-closed", () => {
  test("legacy: documented escalationClaims wiring admits with an enqueue-only reviewQueue", async () => {
    const store = new MemoryReviewJobStore();
    const fence = await seedWorkerFence(store);
    const stickies: string[] = [];
    const outcome = await tryHandleEscalatedRedCi({
      redChecks: [failedCheck("build", 9)],
      escalation: { check: "build", reason: "upstream Koin crash; hold or pin 2.4.21" },
      isCleanBaseMergeOnly: false,
      owner: "o",
      repo: "r",
      issueNumber: 12,
      prNumber: 127,
      headSha: "headsha",
      sha: "headsha",
      reviewQueue: { enqueue: async () => undefined },
      escalationClaims: store.escalations,
      fence,
      redact: (value) => value,
      log: () => undefined,
      sticky: async (body) => void stickies.push(body),
      recordAttempt: async () => undefined,
      destroyWorkspace: async () => undefined,
      refreshBody: async () => undefined,
      refreshTitle: async () => undefined,
    });
    expect(outcome.escalated).toBe(true);
    expect(reviewRows(store)).toHaveLength(1);
    expect(await coverageFor(store)).toHaveLength(1);
    expect(stickies).toHaveLength(1);
  });

  test("legacy: explicit escalationClaims wins over reviewQueue.escalations", async () => {
    const store = new MemoryReviewJobStore();
    const other = new MemoryReviewJobStore();
    const fence = await seedWorkerFence(store);
    const outcome = await tryHandleEscalatedRedCi({
      redChecks: [failedCheck("build", 9)],
      escalation: { check: "build", reason: "upstream Koin crash; hold or pin 2.4.21" },
      isCleanBaseMergeOnly: false,
      owner: "o",
      repo: "r",
      issueNumber: 12,
      prNumber: 127,
      headSha: "headsha",
      sha: "headsha",
      reviewQueue: { enqueue: async () => undefined, escalations: other.escalations },
      escalationClaims: store.escalations,
      fence,
      redact: (value) => value,
      log: () => undefined,
      sticky: async () => undefined,
      recordAttempt: async () => undefined,
      destroyWorkspace: async () => undefined,
      refreshBody: async () => undefined,
      refreshTitle: async () => undefined,
    });
    expect(outcome.escalated).toBe(true);
    expect(reviewRows(store)).toHaveLength(1);
    expect(reviewRows(other)).toHaveLength(0);
  });

  test("legacy: missing claim store throws and leaves the check unhandled", async () => {
    const stickies: string[] = [];
    let threw: unknown;
    try {
      await tryHandleEscalatedRedCi({
        redChecks: [failedCheck("build", 9)],
        escalation: { check: "build", reason: "upstream Koin crash; hold or pin 2.4.21" },
        isCleanBaseMergeOnly: false,
        owner: "o",
        repo: "r",
        issueNumber: 12,
        prNumber: 127,
        headSha: "headsha",
        sha: "headsha",
        reviewQueue: { enqueue: async () => undefined },
        redact: (value) => value,
        log: () => undefined,
        sticky: async (body) => void stickies.push(body),
        recordAttempt: async () => undefined,
        destroyWorkspace: async () => undefined,
        refreshBody: async () => undefined,
        refreshTitle: async () => undefined,
      });
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(Error);
    expect((threw as Error).message).toContain("escalation admission requires");
    expect(stickies).toHaveLength(0);
  });

  test("legacy: admission failure throws after bounded retries and leaves the check unhandled", async () => {
    const store = new MemoryReviewJobStore();
    const fence = await seedWorkerFence(store);
    let attempts = 0;
    store.escalations.admitEscalationReview = async () => {
      attempts++;
      throw new Error("ledger down");
    };
    const stickies: string[] = [];
    let threw: unknown;
    try {
      await tryHandleEscalatedRedCi({
        redChecks: [failedCheck("build", 9)],
        escalation: { check: "build", reason: "upstream Koin crash; hold or pin 2.4.21" },
        isCleanBaseMergeOnly: false,
        owner: "o",
        repo: "r",
        issueNumber: 12,
        prNumber: 127,
        headSha: "headsha",
        sha: "headsha",
        reviewQueue: store,
        fence,
        redact: (value) => value,
        log: () => undefined,
        sticky: async (body) => void stickies.push(body),
        recordAttempt: async () => undefined,
        destroyWorkspace: async () => undefined,
        refreshBody: async () => undefined,
        refreshTitle: async () => undefined,
      });
    } catch (err) {
      threw = err;
    }
    // Fail closed: no success outcome, no sticky, no claim or review row,
    // and no handled mark, so the next round retries instead of sitting.
    expect(threw).toBeInstanceOf(Error);
    expect(attempts).toBe(3);
    expect(stickies).toHaveLength(0);
    expect(reviewRows(store)).toHaveLength(0);
    expect(await coverageFor(store)).toEqual([]);
    const state = await readCiLatch(store.skipLatches, { owner: "o", repo: "r", issueNumber: 12 });
    expect(state.handled.filter((entry) => entry.checkName === "build")).toHaveLength(0);
  });

  test("pi: documented escalationClaims wiring admits with an enqueue-only reviewQueue", async () => {
    await withDirs(async (home) => {
      const store = new MemoryReviewJobStore();
      const fence = await seedWorkerFence(store);
      const stickies: string[] = [];
      const api = {
        findStickyIssueComment: async () => undefined,
        createIssueComment: async (_o: string, _r: string, _i: number, body: string) => void stickies.push(body),
        updateIssueComment: async (_o: string, _r: string, _id: number, body: string) => void stickies.push(body),
      };
      const result = await handlePiRedCiNoChanges({
        api: api as never,
        owner: "o",
        repo: "r",
        issueNumber: 12,
        prNumber: 127,
        headSha: "headsha",
        home,
        botUsername: "jumi",
        ci: {
          sha: "headsha",
          pending: false,
          failed: [failedCheck("build", 9)],
          unhandled: [failedCheck("build", 9)],
          empty: false,
          checks: [],
          pendingOptional: [],
        },
        autoRerunEnabled: true,
        noChangesReason: "nothing to fix",
        escalation: { check: "build", reason: "upstream Koin crash; hold or pin 2.4.21" },
        reviewQueue: { enqueue: async () => undefined },
        escalationClaims: store.escalations,
        fence,
        runnerLabel: undefined,
        publishSecrets: [],
        log: () => undefined,
      });
      expect(result).toEqual({ status: "no-changes" });
      expect(reviewRows(store)).toHaveLength(1);
      expect(await coverageFor(store)).toHaveLength(1);
      expect(stickies).toHaveLength(1);
    });
  });

  test("pi: explicit escalationClaims wins over reviewQueue.escalations", async () => {
    await withDirs(async (home) => {
      const store = new MemoryReviewJobStore();
      const other = new MemoryReviewJobStore();
      const fence = await seedWorkerFence(store);
      const api = {
        findStickyIssueComment: async () => undefined,
        createIssueComment: async () => undefined,
        updateIssueComment: async () => undefined,
      };
      const result = await handlePiRedCiNoChanges({
        api: api as never,
        owner: "o",
        repo: "r",
        issueNumber: 12,
        prNumber: 127,
        headSha: "headsha",
        home,
        botUsername: "jumi",
        ci: {
          sha: "headsha",
          pending: false,
          failed: [failedCheck("build", 9)],
          unhandled: [failedCheck("build", 9)],
          empty: false,
          checks: [],
          pendingOptional: [],
        },
        autoRerunEnabled: true,
        noChangesReason: "nothing to fix",
        escalation: { check: "build", reason: "upstream Koin crash; hold or pin 2.4.21" },
        reviewQueue: { enqueue: async () => undefined, escalations: other.escalations },
        escalationClaims: store.escalations,
        fence,
        runnerLabel: undefined,
        publishSecrets: [],
        log: () => undefined,
      });
      expect(result).toEqual({ status: "no-changes" });
      expect(reviewRows(store)).toHaveLength(1);
      expect(reviewRows(other)).toHaveLength(0);
    });
  });

  test("pi: missing claim store throws instead of a silent no-changes sit", async () => {
    await withDirs(async (home) => {
      const stickies: string[] = [];
      const api = {
        findStickyIssueComment: async () => undefined,
        createIssueComment: async (_o: string, _r: string, _i: number, body: string) => void stickies.push(body),
        updateIssueComment: async (_o: string, _r: string, _id: number, body: string) => void stickies.push(body),
      };
      let threw: unknown;
      try {
        await handlePiRedCiNoChanges({
          api: api as never,
          owner: "o",
          repo: "r",
          issueNumber: 12,
          prNumber: 127,
          headSha: "headsha",
          home,
          botUsername: "jumi",
          ci: {
            sha: "headsha",
            pending: false,
            failed: [failedCheck("build", 9)],
            unhandled: [failedCheck("build", 9)],
            empty: false,
            checks: [],
            pendingOptional: [],
          },
          autoRerunEnabled: true,
          noChangesReason: "nothing to fix",
          escalation: { check: "build", reason: "upstream Koin crash; hold or pin 2.4.21" },
          reviewQueue: { enqueue: async () => undefined },
          runnerLabel: undefined,
          publishSecrets: [],
          log: () => undefined,
        });
      } catch (err) {
        threw = err;
      }
      expect(threw).toBeInstanceOf(Error);
      expect((threw as Error).message).toContain("escalation admission requires");
      expect(stickies).toHaveLength(0);
    });
  });

  test("pi: admission failure throws after bounded retries instead of a silent no-changes sit", async () => {
    await withDirs(async (home) => {
      const store = new MemoryReviewJobStore();
      const fence = await seedWorkerFence(store);
      let attempts = 0;
      store.escalations.admitEscalationReview = async () => {
        attempts++;
        throw new Error("ledger down");
      };
      const stickies: string[] = [];
      const api = {
        findStickyIssueComment: async () => undefined,
        createIssueComment: async (_o: string, _r: string, _i: number, body: string) => void stickies.push(body),
        updateIssueComment: async (_o: string, _r: string, _id: number, body: string) => void stickies.push(body),
      };
      let threw: unknown;
      try {
        await handlePiRedCiNoChanges({
          api: api as never,
          owner: "o",
          repo: "r",
          issueNumber: 12,
          prNumber: 127,
          headSha: "headsha",
          home,
          botUsername: "jumi",
          ci: {
            sha: "headsha",
            pending: false,
            failed: [failedCheck("build", 9)],
            unhandled: [failedCheck("build", 9)],
            empty: false,
            checks: [],
            pendingOptional: [],
          },
          autoRerunEnabled: true,
          noChangesReason: "nothing to fix",
          escalation: { check: "build", reason: "upstream Koin crash; hold or pin 2.4.21" },
          reviewQueue: store,
          fence,
          runnerLabel: undefined,
          publishSecrets: [],
          log: () => undefined,
        });
      } catch (err) {
        threw = err;
      }
      expect(threw).toBeInstanceOf(Error);
      expect(attempts).toBe(3);
      expect(stickies).toHaveLength(0);
      expect(reviewRows(store)).toHaveLength(0);
      expect(await coverageFor(store)).toEqual([]);
      const state = await readCiLatch(store.skipLatches, { owner: "o", repo: "r", issueNumber: 12 });
      expect(state.handled.filter((entry) => entry.checkName === "build")).toHaveLength(0);
    });
  });
});

describe("escalated red-CI bypass enforcement is code, not prompt", () => {
  test("the parent-prepended note round-trips the escalated check", () => {
    const note = escalationReviewNote({ check: "build", reason: "upstream Koin crash; hold or pin" });
    expect(note.startsWith(ESCALATION_NOTE_PREFIX)).toBe(true);
    expect(escalationBypassCheckFromMarkdown(note)).toBe("build");
  });

  test("markdown without the note names no bypass", () => {
    expect(escalationBypassCheckFromMarkdown("Looks good\n<!-- jumi-check: success -->")).toBeUndefined();
    expect(escalationBypassCheckFromMarkdown(undefined)).toBeUndefined();
    expect(escalationBypassCheckFromMarkdown(`${ESCALATION_NOTE_PREFIX.slice(0, 10)} truncated`)).toBeUndefined();
  });

  test("bypassed success with no open maintainer question is rejected", () => {
    expect(
      rejectedEscalationBypassCheck({
        bypassCheck: "build",
        verdictIncomplete: false,
        verdictState: "success",
        openMaintainerQuestions: 0,
      })
    ).toBe("build");
  });

  test("bypassed success with an open maintainer question passes through", () => {
    expect(
      rejectedEscalationBypassCheck({
        bypassCheck: "build",
        verdictIncomplete: false,
        verdictState: "success",
        openMaintainerQuestions: 1,
      })
    ).toBeUndefined();
  });

  test("bypassed failure is not a rejection target (it already fails)", () => {
    expect(
      rejectedEscalationBypassCheck({
        bypassCheck: "build",
        verdictIncomplete: false,
        verdictState: "failure",
        openMaintainerQuestions: 0,
      })
    ).toBeUndefined();
  });

  test("bypassed incomplete success is rejected: no trailer proves no question", () => {
    expect(
      rejectedEscalationBypassCheck({
        bypassCheck: "build",
        verdictIncomplete: true,
        verdictState: "success",
        openMaintainerQuestions: 0,
      })
    ).toBe("build");
    // Even with counted maintainer findings, an unparsable trailer cannot
    // carry the success hold, so the bypass still fails closed.
    expect(
      rejectedEscalationBypassCheck({
        bypassCheck: "build",
        verdictIncomplete: true,
        verdictState: "success",
        openMaintainerQuestions: 2,
      })
    ).toBe("build");
  });

  test("no bypass flag means no rejection", () => {
    expect(
      rejectedEscalationBypassCheck({
        bypassCheck: undefined,
        verdictIncomplete: false,
        verdictState: "success",
        openMaintainerQuestions: 0,
      })
    ).toBeUndefined();
  });

  test("rejection reason names the check and the required maintainer question", () => {
    const reason = escalationBypassRejectionReason("build");
    expect(reason).toContain("build");
    expect(reason).toContain("maintainer:");
  });

  test("every persist path prepends the note once so reclaims stay enforced", () => {
    const note = escalationReviewNote({ check: "build", reason: "upstream Koin crash; hold or pin" });
    const carried = "Carried forward from `abc123`: no new model review ran.\n\n<!-- jumi-check: success -->";
    const persisted = withEscalationNote(carried, note);
    expect(persisted.startsWith(note)).toBe(true);
    expect(escalationBypassCheckFromMarkdown(persisted)).toBe("build");
    expect(
      rejectedEscalationBypassCheck({
        bypassCheck: escalationBypassCheckFromMarkdown(persisted),
        verdictIncomplete: false,
        verdictState: "success",
        openMaintainerQuestions: 0,
      })
    ).toBe("build");
  });

  test("note prepend is idempotent and absent without a note", () => {
    const note = escalationReviewNote({ check: "build", reason: "upstream Koin crash; hold or pin" });
    const once = withEscalationNote("body", note);
    expect(withEscalationNote(once, note)).toBe(once);
    expect(withEscalationNote("body", undefined)).toBe("body");
  });

  test("failure without blocking content cannot upgrade to success on a bypassed head", () => {
    const base = {
      escalationBypassCheck: "build",
      resultMarkdown: escalationReviewNote({ check: "build", reason: "upstream" }),
      verdictIncomplete: false,
      verdictState: "failure" as const,
      verdictDescription: "1 blocking",
      blockingQuestions: 0,
      blockingQuestionDescription: "blocking",
      publishedFailureDescription: "1 blocking",
      publishedSuccessDescription: "No blocking issues",
      hasBlockingContent: false,
    };
    const rejected = selectEffectiveVerdictWithEscalationBypass({ ...base, openMaintainerQuestions: 0 });
    expect(rejected.state).toBe("failure");
    expect(rejected.rejectedBypass).toBe("build");
    expect(rejected.description).toContain("maintainer:");
    const allowed = selectEffectiveVerdictWithEscalationBypass({ ...base, openMaintainerQuestions: 1 });
    expect(allowed.state).toBe("success");
    expect(allowed.rejectedBypass).toBeUndefined();
  });

  test("incomplete success cannot slip through the bypass as success", () => {
    const incompleteBase = {
      escalationBypassCheck: "build",
      resultMarkdown: escalationReviewNote({ check: "build", reason: "upstream" }),
      verdictIncomplete: true,
      verdictState: "success" as const,
      verdictDescription: "No blocking issues",
      blockingQuestions: 0,
      blockingQuestionDescription: "blocking",
      publishedFailureDescription: "1 blocking",
      publishedSuccessDescription: "No blocking issues",
      hasBlockingContent: false,
    };
    const rejected = selectEffectiveVerdictWithEscalationBypass({ ...incompleteBase, openMaintainerQuestions: 0 });
    expect(rejected.state).toBe("failure");
    expect(rejected.rejectedBypass).toBe("build");
    expect(rejected.description).toContain("maintainer:");
    expect(rejected.incomplete).toBe(false);
  });
});

describe("rejected escalation revocation", () => {
  test("revoke clears the escalation and the handled mark from both latch keys", async () => {
    await withDirs(async (home) => {
      const store = skipLatchesFor({ home });
      const latch12 = { owner: "o", repo: "r", issueNumber: 12 };
      const latch127 = { owner: "o", repo: "r", issueNumber: 127 };
      const seeded = {
        ci: {
          escalations: [
            { sha: "headsha", check: "build", reason: "upstream Koin crash; hold or pin" },
            { sha: "headsha", check: "docs", reason: "unrelated" },
          ],
        },
      };
      await store.put(latch12, seeded);
      await store.put(latch127, seeded);
      await recordCiHandled({
        home,
        owner: "o",
        repo: "r",
        issueNumber: 12,
        prNumber: 127,
        sha: "headsha",
        checks: [failedCheck("build", 9)],
        skipLatches: store,
      });
      expect((await readCiLatch(store, latch12)).escalations).toHaveLength(2);
      expect((await readCiLatch(store, latch127)).escalations).toHaveLength(2);
      expect((await readCiLatch(store, latch12)).handled.map((entry) => entry.checkName)).toEqual(["build"]);

      await revokeEscalationForRejectedReview({
        store,
        owner: "o",
        repo: "r",
        issueNumber: 12,
        prNumber: 127,
        sha: "headsha",
        check: "build",
        log: () => undefined,
      });

      expect((await readCiLatch(store, latch12)).escalations?.map((entry) => entry.check)).toEqual(["docs"]);
      expect((await readCiLatch(store, latch127)).escalations?.map((entry) => entry.check)).toEqual(["docs"]);
      expect((await readCiLatch(store, latch12)).handled).toHaveLength(0);
    });
  });

  test("after revoke the rejected check returns to the rerun/stuck path", async () => {
    await withDirs(async (home) => {
      const store = skipLatchesFor({ home });
      const latch = { owner: "o", repo: "r", issueNumber: 12 };
      await store.put(latch, {
        ci: { escalations: [{ sha: "headsha", check: "build", reason: "upstream Koin crash; hold or pin" }] },
      });
      await recordCiHandled({
        home,
        owner: "o",
        repo: "r",
        issueNumber: 12,
        prNumber: 12,
        sha: "headsha",
        checks: [failedCheck("build", 9)],
        skipLatches: store,
      });
      // While escalated the named check has a stored escalation entry.
      expect((await readCiLatch(store, latch)).escalations?.map((entry) => entry.check)).toEqual(["build"]);

      await revokeEscalationForRejectedReview({
        store,
        owner: "o",
        repo: "r",
        issueNumber: 12,
        prNumber: 12,
        sha: "headsha",
        check: "build",
        log: () => undefined,
      });

      // After the reviewer rejects the claim the gate closes again and the
      // check is unhandled with a fresh rerun budget: the next round reruns
      // once, then latches stuck as today instead of sitting suppressed.
      expect((await readCiLatch(store, latch)).escalations ?? []).toHaveLength(0);
      const state = await readCiLatch(store, latch);
      expect(state.handled).toHaveLength(0);
      expect(isCheckHandled(state, "headsha", "build", "hash-build")).toBe(false);
      expect(isRerunSpent(state, "headsha", "build")).toBe(false);
    });
  });

  test("revoke is idempotent when nothing is stored", async () => {
    await withDirs(async (home) => {
      const store = skipLatchesFor({ home });
      await revokeEscalationForRejectedReview({
        store,
        owner: "o",
        repo: "r",
        issueNumber: 12,
        prNumber: 12,
        sha: "headsha",
        check: "build",
        log: () => undefined,
      });
      expect((await readCiLatch(store, { owner: "o", repo: "r", issueNumber: 12 })).escalations ?? []).toHaveLength(0);
    });
  });

  test("the HOME fallback revokes when no latch store is wired", async () => {
    await withDirs(async (home) => {
      const latch = { owner: "o", repo: "r", issueNumber: 12 };
      const store = skipLatchesFor({ home });
      await store.put(latch, {
        ci: { escalations: [{ sha: "headsha", check: "build", reason: "upstream Koin crash; hold or pin" }] },
      });
      await recordCiHandled({
        home,
        owner: "o",
        repo: "r",
        issueNumber: 12,
        prNumber: 12,
        sha: "headsha",
        checks: [failedCheck("build", 9)],
      });
      expect((await readCiLatch(skipLatchesFor({ home }), latch)).escalations).toHaveLength(1);
      await maybeRevokeRejectedEscalation(
        {
          home,
          owner: "o",
          repo: "r",
          prNumber: 12,
          expectedHeadSha: "headsha",
          escalationBypassCheck: "build",
        },
        12,
        0,
        () => undefined
      );
      expect((await readCiLatch(skipLatchesFor({ home }), latch)).escalations ?? []).toHaveLength(0);
      expect((await readCiLatch(skipLatchesFor({ home }), latch)).handled).toHaveLength(0);
    });
  });

  test("a held review keeps the escalation even through the HOME fallback", async () => {
    await withDirs(async (home) => {
      const latch = { owner: "o", repo: "r", issueNumber: 12 };
      await skipLatchesFor({ home }).put(latch, {
        ci: { escalations: [{ sha: "headsha", check: "build", reason: "upstream Koin crash; hold or pin" }] },
      });
      await maybeRevokeRejectedEscalation(
        {
          home,
          owner: "o",
          repo: "r",
          prNumber: 12,
          expectedHeadSha: "headsha",
          escalationBypassCheck: "build",
        },
        12,
        1,
        () => undefined
      );
      expect((await readCiLatch(skipLatchesFor({ home }), latch)).escalations).toHaveLength(1);
    });
  });
});
