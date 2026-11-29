import { describe, expect, test } from "bun:test";
import { resolveIndependentReviewers } from "../src/independent_review.ts";
import { MemoryProvenanceStore } from "../src/provenance.ts";

const CLAUDE_OPUS = { type: "claude", model: "claude-opus-5", effort: "high" };
const GROK_OPENCODE = { type: "opencode", model: "xai/grok-4.6", variant: "high" };

function policy() {
  return {
    enabled: true,
    groups: {
      opus: [{ type: "claude", model: "claude-opus-5" }],
      grok: [{ type: "opencode", model: "xai/grok-4.6" }],
    },
  };
}

function chain() {
  return [
    { name: "opus-review", type: "claude" as const, model: "claude-opus-5", effort: "high" },
    { name: "grok-review", type: "opencode" as const, model: "xai/grok-4.6", variant: "high" },
  ];
}

for (const forge of ["gitea", "github"] as const) {
  describe(`abandoned intents on ${forge}`, () => {
    test("follow-up skip with no unhandled feedback leaves ordinary-chain review", async () => {
      const store = new MemoryProvenanceStore();
      // Renovate-style PR with no known Jumi writer: a follow-up wakes, finds
      // no unhandled feedback, and ends without publishing.
      await store.ensureIntent({
        forge,
        owner: "personal",
        repo: "server_configuration",
        issueNumber: 7147,
        prNumber: 7147,
        branch: "renovate/all-minor",
        jobId: 36761,
        jobKey: "follow-up:personal/server_configuration#7147:headA",
        jobKind: "follow-up",
        delivery: "d36761",
      });
      await store.noteIntentRunners(36761, [], null);
      // Worker settlement for a no-push terminal abandons the intent.
      await store.markIntentAbandoned(36761, "skipped: no unhandled feedback");
      expect((await store.getIntent(36761))?.status).toBe("abandoned");

      const lookup = await store.lookupForReview({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7147,
        headSha: "headA",
        branch: "renovate/all-minor",
      });
      expect(lookup.status).toBe("unknown");
      const outcome = resolveIndependentReviewers({
        chain: chain(),
        provenance: lookup,
        policy: policy(),
        headSha: "headA",
      });
      expect(outcome.kind).toBe("unknown");
      if (outcome.kind === "unknown")
        expect(outcome.eligible.map((r) => r.name)).toEqual(["opus-review", "grok-review"]);
    });

    test("conflict success without moving head leaves no blocking intent", async () => {
      const store = new MemoryProvenanceStore();
      // Known head stays known even after a later no-push conflict abandons.
      await store.confirmPublication({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7122,
        branch: "jumi/issue-1-x",
        headSha: "045efbff",
        contributors: [CLAUDE_OPUS],
        publisher: CLAUDE_OPUS,
        jobId: 1,
        jobKey: "implement:personal/server_configuration#1",
        delivery: "d1",
        jobKind: "implement",
      });
      await store.ensureIntent({
        forge,
        owner: "personal",
        repo: "server_configuration",
        issueNumber: 1,
        prNumber: 7122,
        branch: "jumi/issue-1-x",
        jobId: 99,
        jobKey: "conflict:personal/server_configuration#7122:045efbff",
        jobKind: "conflict",
        delivery: "d99",
      });
      await store.markIntentAbandoned(99, "up-to-date");
      const known = await store.lookupForReview({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7122,
        headSha: "045efbff",
        branch: "jumi/issue-1-x",
      });
      expect(known.status).toBe("known");

      // Unknown head with only an abandoned conflict intent stays unknown.
      await store.ensureIntent({
        forge,
        owner: "personal",
        repo: "server_configuration",
        issueNumber: 2,
        prNumber: 8000,
        branch: "renovate/other",
        jobId: 100,
        jobKey: "conflict:personal/server_configuration#8000:headZ",
        jobKind: "conflict",
        delivery: "d100",
      });
      await store.markIntentAbandoned(100, "up-to-date");
      const unknown = await store.lookupForReview({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 8000,
        headSha: "headZ",
        branch: "renovate/other",
      });
      expect(unknown.status).toBe("unknown");
    });

    test("leased and crashed-around-push intents still fail closed", async () => {
      const store = new MemoryProvenanceStore();
      await store.ensureIntent({
        forge,
        owner: "personal",
        repo: "server_configuration",
        issueNumber: 7147,
        prNumber: 7147,
        branch: "renovate/all-minor",
        jobId: 500,
        jobKey: "follow-up:personal/server_configuration#7147:headA",
        jobKind: "follow-up",
        delivery: "d500",
      });
      await store.noteIntentRunners(500, [GROK_OPENCODE], GROK_OPENCODE);
      // Still leased: no terminal verdict, so no abandon and no healing.
      const pending = await store.lookupForReview({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7147,
        headSha: "headA",
        branch: "renovate/all-minor",
      });
      expect(pending.status).toBe("pending");
      expect(pending.jobId).toBe(500);

      // A crash around push keeps a recoverable pending state: the lookup
      // override reports \"not a no-push terminal\", so review still blocks.
      const crashed = await store.lookupForReview(
        {
          forge,
          owner: "personal",
          repo: "server_configuration",
          prNumber: 7147,
          headSha: "headA",
          branch: "renovate/all-minor",
        },
        { isNoPublishTerminal: () => false }
      );
      expect(crashed.status).toBe("pending");

      // A real publication failure still fails closed even when some other
      // job ended without a push.
      await store.ensureIntent({
        forge,
        owner: "personal",
        repo: "server_configuration",
        issueNumber: 7148,
        prNumber: 7148,
        branch: "renovate/other",
        jobId: 501,
        jobKey: "follow-up:personal/server_configuration#7148:headB",
        jobKind: "follow-up",
        delivery: "d501",
      });
      await store.markIntentFailed(501, "push rejected", "headB");
      const failed = await store.lookupForReview(
        {
          forge,
          owner: "personal",
          repo: "server_configuration",
          prNumber: 7148,
          headSha: "headB",
          branch: "renovate/other",
        },
        { isNoPublishTerminal: () => true }
      );
      expect(failed.status).toBe("failed");
    });

    test("stranded pending whose job ended without a push heals at lookup time", async () => {
      const store = new MemoryProvenanceStore();
      await store.ensureIntent({
        forge,
        owner: "personal",
        repo: "server_configuration",
        issueNumber: 7151,
        prNumber: 7151,
        branch: "renovate/all-minor",
        jobId: 36778,
        jobKey: "follow-up:personal/server_configuration#7151:headC",
        jobKind: "follow-up",
        delivery: "d36778",
      });
      // Pre-upgrade row: still `pending` because no abandon ran.
      expect((await store.getIntent(36778))?.status).toBe("pending");
      const before = await store.lookupForReview({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7151,
        headSha: "headC",
        branch: "renovate/all-minor",
      });
      expect(before.status).toBe("pending");

      // After upgrade the review knows job 36778 ended without publishing
      // (skipped: no unhandled feedback), so the same head is unknown.
      const after = await store.lookupForReview(
        {
          forge,
          owner: "personal",
          repo: "server_configuration",
          prNumber: 7151,
          headSha: "headC",
          branch: "renovate/all-minor",
        },
        { isNoPublishTerminal: (jobId) => jobId === 36778 }
      );
      expect(after.status).toBe("unknown");
    });

    test("abandoned never blocks and only pending transitions", async () => {
      const store = new MemoryProvenanceStore();
      await store.ensureIntent({
        forge,
        owner: "o",
        repo: "r",
        issueNumber: 1,
        prNumber: 7,
        branch: "b",
        jobId: 700,
        jobKey: "follow-up:o/r#7:h",
        jobKind: "follow-up",
        delivery: "d700",
      });
      await store.markIntentAbandoned(700, "no-changes");
      // Second abandon and a later failure/confirm keep `abandoned`.
      await store.markIntentAbandoned(700, "again");
      await store.markIntentFailed(700, "late push error", "h");
      expect((await store.getIntent(700))?.status).toBe("abandoned");

      await store.ensureIntent({
        forge,
        owner: "o",
        repo: "r",
        issueNumber: 1,
        prNumber: 8,
        branch: "b",
        jobId: 701,
        jobKey: "follow-up:o/r#8:h2",
        jobKind: "follow-up",
        delivery: "d701",
      });
      await store.confirmPublication({
        forge,
        owner: "o",
        repo: "r",
        prNumber: 8,
        branch: "b",
        headSha: "head-known",
        contributors: [CLAUDE_OPUS],
        publisher: CLAUDE_OPUS,
        jobId: 701,
        jobKey: "follow-up:o/r#8:h2",
        delivery: "d701",
        jobKind: "follow-up",
      });
      await store.markIntentAbandoned(701, "late no-push");
      expect((await store.getIntent(701))?.status).toBe("confirmed");
    });

    test("abandoned on the same PR does not suppress live intents", async () => {
      const store = new MemoryProvenanceStore();
      // Older abandoned row has the lowest intent id on this PR/branch: a
      // regression that drops every row once any abandoned exists (or that
      // picks the suppressed id) would return unknown here.
      await store.ensureIntent({
        forge,
        owner: "personal",
        repo: "server_configuration",
        issueNumber: 7147,
        prNumber: 7147,
        branch: "renovate/all-minor",
        jobId: 600,
        jobKey: "follow-up:personal/server_configuration#7147:headA",
        jobKind: "follow-up",
        delivery: "d600",
      });
      await store.markIntentAbandoned(600, "skipped: no unhandled feedback");
      await store.ensureIntent({
        forge,
        owner: "personal",
        repo: "server_configuration",
        issueNumber: 7147,
        prNumber: 7147,
        branch: "renovate/all-minor",
        jobId: 601,
        jobKey: "follow-up:personal/server_configuration#7147:headA",
        jobKind: "follow-up",
        delivery: "d601",
      });
      await store.noteIntentRunners(601, [GROK_OPENCODE], GROK_OPENCODE);
      const pending = await store.lookupForReview({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7147,
        headSha: "headA",
        branch: "renovate/all-minor",
      });
      expect(pending.status).toBe("pending");
      expect(pending.jobId).toBe(601);

      // A live failure co-located with the same abandoned row still blocks
      // as failed (pending wins while it is live).
      const failedStore = new MemoryProvenanceStore();
      await failedStore.ensureIntent({
        forge,
        owner: "personal",
        repo: "server_configuration",
        issueNumber: 7147,
        prNumber: 7147,
        branch: "renovate/all-minor",
        jobId: 602,
        jobKey: "follow-up:personal/server_configuration#7147:headA",
        jobKind: "follow-up",
        delivery: "d602",
      });
      await failedStore.markIntentAbandoned(602, "skipped: no unhandled feedback");
      await failedStore.ensureIntent({
        forge,
        owner: "personal",
        repo: "server_configuration",
        issueNumber: 7147,
        prNumber: 7147,
        branch: "renovate/all-minor",
        jobId: 603,
        jobKey: "follow-up:personal/server_configuration#7147:headA",
        jobKind: "follow-up",
        delivery: "d603",
      });
      await failedStore.markIntentFailed(603, "push rejected", "headA");
      const failed = await failedStore.lookupForReview(
        {
          forge,
          owner: "personal",
          repo: "server_configuration",
          prNumber: 7147,
          headSha: "headA",
          branch: "renovate/all-minor",
        },
        { isNoPublishTerminal: () => true }
      );
      expect(failed.status).toBe("failed");
      expect(failed.jobId).toBe(603);
    });

    test("merge-only push carries earlier contributors with no new author", async () => {
      const store = new MemoryProvenanceStore();
      // Jumi-written PR: an earlier implement recorded the writer.
      await store.confirmPublication({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7122,
        branch: "jumi/issue-1-x",
        headSha: "045efbff",
        contributors: [CLAUDE_OPUS],
        publisher: CLAUDE_OPUS,
        jobId: 1,
        jobKey: "implement:personal/server_configuration#1",
        delivery: "d1",
        jobKind: "implement",
      });
      // Merge-only follow-up pushes a merge of the default branch: no
      // model author, so the confirm carries an empty contributor set and
      // inherits the PR's earlier writers.
      await store.ensureIntent({
        forge,
        owner: "personal",
        repo: "server_configuration",
        issueNumber: 1,
        prNumber: 7122,
        branch: "jumi/issue-1-x",
        jobId: 36669,
        jobKey: "follow-up:personal/server_configuration#7122:045effbb",
        jobKind: "follow-up",
        delivery: "d36669",
      });
      await store.confirmPublication({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7122,
        branch: "jumi/issue-1-x",
        headSha: "045effbb",
        contributors: [],
        publisher: null,
        jobId: 36669,
        jobKey: "follow-up:personal/server_configuration#7122:045effbb",
        delivery: "d36669",
        jobKind: "follow-up",
      });
      expect((await store.getIntent(36669))?.status).toBe("confirmed");
      const lookup = await store.lookupForReview({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7122,
        headSha: "045effbb",
        branch: "jumi/issue-1-x",
      });
      expect(lookup.status).toBe("known");
      expect(lookup.contributors).toEqual([CLAUDE_OPUS]);
      expect(lookup.publisher ?? null).toBeNull();
      const outcome = resolveIndependentReviewers({
        chain: chain(),
        provenance: lookup,
        policy: policy(),
        headSha: "045effbb",
      });
      expect(outcome.kind).toBe("selected");
      if (outcome.kind === "selected") {
        expect(outcome.eligible.map((r) => r.name)).toEqual(["grok-review"]);
        expect(outcome.chosen.name).toBe("grok-review");
      }
    });

    test("stranded merge-only push without a confirm resolves to earlier contributors", async () => {
      const store = new MemoryProvenanceStore();
      // Jumi-written PR: an earlier implement recorded the writer.
      await store.confirmPublication({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7122,
        branch: "jumi/issue-1-x",
        headSha: "045efbff",
        contributors: [CLAUDE_OPUS],
        publisher: CLAUDE_OPUS,
        jobId: 1,
        jobKey: "implement:personal/server_configuration#1",
        delivery: "d1",
        jobKind: "implement",
      });
      // Pre-fix merge-only job 36669 pushed 045effbb without confirming:
      // the intent stays `pending` with no runners and the new head has
      // no writer row.
      await store.ensureIntent({
        forge,
        owner: "personal",
        repo: "server_configuration",
        issueNumber: 1,
        prNumber: 7122,
        branch: "jumi/issue-1-x",
        jobId: 36669,
        jobKey: "follow-up:personal/server_configuration#7122:045effbb",
        jobKind: "follow-up",
        delivery: "d36669",
      });
      const input = {
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7122,
        headSha: "045effbb",
        branch: "jumi/issue-1-x",
      };
      // No verdict: the race fails closed.
      expect((await store.lookupForReview(input)).status).toBe("pending");
      // Live job (may still push) keeps failing closed.
      expect((await store.lookupForReview(input, { isSucceededPush: () => false })).status).toBe("pending");
      // Ledger proves a push: the head resolves as known with the PR's
      // earlier contributors and no new author, and review prefers a
      // family instead of refusing.
      const healed = await store.lookupForReview(input, { isSucceededPush: (jobId) => jobId === 36669 });
      expect(healed.status).toBe("known");
      expect(healed.contributors).toEqual([CLAUDE_OPUS]);
      expect(healed.publisher ?? null).toBeNull();
      expect(healed.jobId).toBe(36669);
      const outcome = resolveIndependentReviewers({
        chain: chain(),
        provenance: healed,
        policy: policy(),
        headSha: "045effbb",
      });
      expect(outcome.kind).toBe("selected");
      // A runner-noted push that crashed before confirming keeps failing
      // closed even when the ledger says it succeeded: the model author
      // is unknown, so the head must not be attributed to earlier writers.
      const runnerStore = new MemoryProvenanceStore();
      await runnerStore.confirmPublication({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7122,
        branch: "jumi/issue-1-x",
        headSha: "045efbff",
        contributors: [CLAUDE_OPUS],
        publisher: CLAUDE_OPUS,
        jobId: 1,
        jobKey: "implement:personal/server_configuration#1",
        delivery: "d1",
        jobKind: "implement",
      });
      await runnerStore.ensureIntent({
        forge,
        owner: "personal",
        repo: "server_configuration",
        issueNumber: 1,
        prNumber: 7122,
        branch: "jumi/issue-1-x",
        jobId: 36670,
        jobKey: "follow-up:personal/server_configuration#7122:045effcc",
        jobKind: "follow-up",
        delivery: "d36670",
      });
      await runnerStore.noteIntentRunners(36670, [GROK_OPENCODE], GROK_OPENCODE);
      const runnerPush = await runnerStore.lookupForReview(
        {
          forge,
          owner: "personal",
          repo: "server_configuration",
          prNumber: 7122,
          headSha: "045effcc",
          branch: "jumi/issue-1-x",
        },
        { isSucceededPush: () => true }
      );
      expect(runnerPush.status).toBe("pending");
    });

    test("pending refusal names the blocking job id and kind", async () => {
      const store = new MemoryProvenanceStore();
      await store.ensureIntent({
        forge,
        owner: "personal",
        repo: "server_configuration",
        issueNumber: 7147,
        prNumber: 7147,
        branch: "renovate/all-minor",
        jobId: 36761,
        jobKey: "follow-up:personal/server_configuration#7147:headA",
        jobKind: "follow-up",
        delivery: "d36761",
      });
      const lookup = await store.lookupForReview({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7147,
        headSha: "headA",
        branch: "renovate/all-minor",
      });
      expect(lookup.status).toBe("pending");
      const outcome = resolveIndependentReviewers({
        chain: chain(),
        provenance: lookup,
        policy: policy(),
        headSha: "headA",
      });
      expect(outcome.kind).toBe("refused");
      if (outcome.kind === "refused") {
        expect(outcome.reason).toContain("36761");
        expect(outcome.reason).toContain("follow-up");
      }
    });
  });
}
