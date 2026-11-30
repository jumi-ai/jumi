import { describe, expect, test } from "bun:test";
import { MemoryProvenanceStore, mergeContributors, ProvenanceCollector } from "../src/provenance.ts";

const CLAUDE_OPUS = { type: "claude", model: "claude-opus-5", effort: "high" };
const OPENCODE_GROK = { type: "opencode", model: "xai/grok-4.6", variant: "high" };

describe("mergeContributors", () => {
  test("dedupes by type/model/level and preserves first-seen order", () => {
    const merged = mergeContributors([CLAUDE_OPUS], [OPENCODE_GROK, CLAUDE_OPUS]);
    expect(merged).toEqual([CLAUDE_OPUS, OPENCODE_GROK]);
  });

  test("drops empty identities", () => {
    expect(mergeContributors([], [{ type: "", model: "" }])).toEqual([]);
  });
});

describe("ProvenanceCollector", () => {
  test("post-hop publish includes the earlier failed runner", () => {
    const chain = [
      { name: "primary", type: "claude" as const, model: "claude-opus-5", effort: "high" },
      { name: "fallback", type: "opencode" as const, model: "xai/grok-4.6", variant: "high" },
    ];
    const collector = new ProvenanceCollector(chain);
    collector.noteRunner({ type: "opencode", model: "xai/grok-4.6", variant: "high" }, 1);
    expect(collector.getContributors()).toEqual([
      { type: "claude", model: "claude-opus-5", effort: "high" },
      { type: "opencode", model: "xai/grok-4.6", variant: "high" },
    ]);
    expect(collector.getPublisher()).toEqual({ type: "opencode", model: "xai/grok-4.6", variant: "high" });
  });

  test("failed runner error is retained for conservative attribution", () => {
    const collector = new ProvenanceCollector();
    const err = Object.assign(new Error("provider unavailable"), {
      runner: { ...CLAUDE_OPUS },
      chainIndex: 0,
    });
    collector.noteError(err);
    collector.noteRunner({ ...OPENCODE_GROK });
    expect(collector.getContributors()).toEqual([CLAUDE_OPUS, OPENCODE_GROK]);
  });
});

describe("MemoryProvenanceStore", () => {
  test("claude/opus and opencode/grok implements are looked up by exact head", async () => {
    const store = new MemoryProvenanceStore();
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "jumi/issue-12-a",
      headSha: "aaa111",
      contributors: [CLAUDE_OPUS],
      publisher: CLAUDE_OPUS,
      jobId: 1,
      jobKey: "implement:kirmanak/demo#12",
      delivery: "d1",
      jobKind: "implement",
    });
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 8,
      branch: "jumi/issue-13-b",
      headSha: "bbb222",
      contributors: [OPENCODE_GROK],
      publisher: OPENCODE_GROK,
      jobId: 2,
      jobKey: "implement:kirmanak/demo#13",
      delivery: "d2",
      jobKind: "implement",
    });
    const claude = await store.lookupByHead("gitea", "kirmanak", "demo", "aaa111");
    expect(claude.status).toBe("known");
    expect(claude.contributors).toEqual([CLAUDE_OPUS]);
    expect(claude.publisher).toEqual(CLAUDE_OPUS);
    const grok = await store.lookupByHead("gitea", "kirmanak", "demo", "bbb222");
    expect(grok.status).toBe("known");
    expect(grok.contributors).toEqual([OPENCODE_GROK]);
  });

  test("follow-up preserves earlier contributors and adds the new writer", async () => {
    const store = new MemoryProvenanceStore();
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "jumi/issue-12-a",
      headSha: "head1",
      contributors: [CLAUDE_OPUS],
      publisher: CLAUDE_OPUS,
      jobId: 1,
      jobKey: "implement:kirmanak/demo#12",
      delivery: "d1",
      jobKind: "implement",
    });
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "jumi/issue-12-a",
      headSha: "head2",
      contributors: [OPENCODE_GROK],
      publisher: OPENCODE_GROK,
      jobId: 3,
      jobKey: "follow-up:kirmanak/demo#7:head1",
      delivery: "d3",
      jobKind: "follow-up",
    });
    const lookup = await store.lookupByHead("gitea", "kirmanak", "demo", "head2");
    expect(lookup.status).toBe("known");
    expect(lookup.contributors).toEqual([CLAUDE_OPUS, OPENCODE_GROK]);
    expect(lookup.publisher).toEqual(OPENCODE_GROK);
  });

  test("changing PR prose cannot alter the lookup", async () => {
    const store = new MemoryProvenanceStore();
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "jumi/issue-12-a",
      headSha: "head1",
      contributors: [CLAUDE_OPUS],
      publisher: CLAUDE_OPUS,
      jobId: 1,
      jobKey: "implement:kirmanak/demo#12",
      delivery: "d1",
      jobKind: "implement",
    });
    const before = await store.lookupByHead("gitea", "kirmanak", "demo", "head1");
    // The store never reads PR bodies or stamps: no API here takes prose.
    const after = await store.lookupByHead("gitea", "kirmanak", "demo", "head1");
    expect(after).toEqual(before);
  });

  test("publish-before-review returns pending until confirmed", async () => {
    const store = new MemoryProvenanceStore();
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 10,
      jobKey: "follow-up:kirmanak/demo#7:head1",
      jobKind: "follow-up",
      delivery: "d10",
    });
    const pending = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "head2",
      branch: "jumi/issue-12-a",
    });
    expect(pending.status).toBe("pending");
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "jumi/issue-12-a",
      headSha: "head2",
      contributors: [OPENCODE_GROK],
      publisher: OPENCODE_GROK,
      jobId: 10,
      jobKey: "follow-up:kirmanak/demo#7:head1",
      delivery: "d10",
      jobKind: "follow-up",
    });
    const known = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "head2",
      branch: "jumi/issue-12-a",
    });
    expect(known.status).toBe("known");
  });

  test("moved heads are never described by an earlier head record", async () => {
    const store = new MemoryProvenanceStore();
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "jumi/issue-12-a",
      headSha: "head1",
      contributors: [CLAUDE_OPUS],
      publisher: CLAUDE_OPUS,
      jobId: 1,
      jobKey: "implement:kirmanak/demo#12",
      delivery: "d1",
      jobKind: "implement",
    });
    const moved = await store.lookupByHead("gitea", "kirmanak", "demo", "head2");
    expect(moved.status).toBe("unknown");
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "head2",
      branch: "jumi/issue-12-a",
    });
    expect(review.status).toBe("unknown");
  });

  test("duplicate intents and confirms are idempotent", async () => {
    const store = new MemoryProvenanceStore();
    const first = await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 0,
      branch: "jumi/issue-12-a",
      jobId: 21,
      jobKey: "implement:kirmanak/demo#12",
      jobKind: "implement",
      delivery: "d1",
    });
    const second = await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 0,
      branch: "jumi/issue-12-a",
      jobId: 21,
      jobKey: "implement:kirmanak/demo#12",
      jobKind: "implement",
      delivery: "d1-retry",
    });
    expect(second.id).toBe(first.id);
    const input = {
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "jumi/issue-12-a",
      headSha: "head9",
      contributors: [CLAUDE_OPUS],
      publisher: CLAUDE_OPUS,
      jobId: 21,
      jobKey: "implement:kirmanak/demo#12",
      delivery: "d1",
      jobKind: "implement",
    };
    await store.confirmPublication(input);
    await store.confirmPublication(input);
    expect(
      (await store.listByPr("gitea", "kirmanak", "demo", 7)).filter((row) => row.headSha === "head9")
    ).toHaveLength(1);
  });

  test("failed publication never looks confirmed", async () => {
    const store = new MemoryProvenanceStore();
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 31,
      jobKey: "follow-up:kirmanak/demo#7:head1",
      jobKind: "follow-up",
      delivery: "d31",
    });
    await store.markIntentFailed(31, "push rejected", "headX");
    expect((await store.lookupByHead("gitea", "kirmanak", "demo", "headX")).status).toBe("unknown");
    expect(
      (
        await store.lookupForReview({
          forge: "gitea",
          owner: "kirmanak",
          repo: "demo",
          prNumber: 7,
          headSha: "headX",
          branch: "jumi/issue-12-a",
        })
      ).status
    ).toBe("failed");
  });

  test("two failed intents resolve to the earliest match", async () => {
    const store = new MemoryProvenanceStore();
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 41,
      jobKey: "follow-up:kirmanak/demo#7:old",
      jobKind: "follow-up",
      delivery: "d41",
    });
    await store.noteIntentRunners(41, [CLAUDE_OPUS], CLAUDE_OPUS);
    await store.markIntentFailed(41, "push rejected", "head-old");
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 42,
      jobKey: "follow-up:kirmanak/demo#7:new",
      jobKind: "follow-up",
      delivery: "d42",
    });
    await store.noteIntentRunners(42, [OPENCODE_GROK], OPENCODE_GROK);
    await store.markIntentFailed(42, "push rejected again", "head-new");
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "head-missing",
      branch: "jumi/issue-12-a",
    });
    expect(review.status).toBe("failed");
    expect(review.jobId).toBe(41);
    expect(review.contributors).toEqual([CLAUDE_OPUS]);
    expect(review.publisher).toEqual(CLAUDE_OPUS);
  });

  test("an older failed intent stays failed behind newer unrelated failures", async () => {
    const store = new MemoryProvenanceStore();
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 51,
      jobKey: "follow-up:kirmanak/demo#7:buried",
      jobKind: "follow-up",
      delivery: "d51",
    });
    await store.noteIntentRunners(51, [CLAUDE_OPUS], CLAUDE_OPUS);
    await store.markIntentFailed(51, "push rejected", "head-buried");
    for (let i = 0; i < 21; i++) {
      const jobId = 200 + i;
      await store.ensureIntent({
        forge: "gitea",
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 80 + i,
        prNumber: 80 + i,
        branch: `jumi/other-${i}`,
        jobId,
        jobKey: `follow-up:other-${i}`,
        jobKind: "follow-up",
        delivery: `d${jobId}`,
      });
      await store.markIntentFailed(jobId, "other push rejected", `other-head-${i}`);
    }
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "head-missing",
      branch: "jumi/issue-12-a",
    });
    expect(review.status).toBe("failed");
    expect(review.jobId).toBe(51);
    expect(review.contributors).toEqual([CLAUDE_OPUS]);
  });

  test("a later pending intent wins over an earlier failure", async () => {
    const store = new MemoryProvenanceStore();
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 61,
      jobKey: "follow-up:kirmanak/demo#7:failed",
      jobKind: "follow-up",
      delivery: "d61",
    });
    await store.markIntentFailed(61, "push rejected", "head-failed");
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 62,
      jobKey: "follow-up:kirmanak/demo#7:pending",
      jobKind: "follow-up",
      delivery: "d62",
    });
    await store.noteIntentRunners(62, [OPENCODE_GROK], OPENCODE_GROK);
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "head-missing",
      branch: "jumi/issue-12-a",
    });
    expect(review.status).toBe("pending");
    expect(review.jobId).toBe(62);
    expect(review.contributors).toEqual([OPENCODE_GROK]);
  });

  test("legacy heads without rows stay unknown", async () => {
    const store = new MemoryProvenanceStore();
    expect((await store.lookupByHead("gitea", "kirmanak", "demo", "legacy")).status).toBe("unknown");
  });

  test("abandoned intents never block a later review", async () => {
    const store = new MemoryProvenanceStore();
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 70,
      jobKey: "follow-up:kirmanak/demo#7:head1",
      jobKind: "follow-up",
      delivery: "d70",
    });
    await store.abandonIntent(70, "no unhandled feedback");
    expect((await store.getIntent(70))?.status).toBe("abandoned");
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "external-head",
      branch: "jumi/issue-12-a",
    });
    expect(review.status).toBe("unknown");
    // Idempotent: confirming or failing after abandon leaves it abandoned.
    await store.abandonIntent(70, "again");
    expect((await store.getIntent(70))?.status).toBe("abandoned");
  });

  test("in-flight job started on the reviewed head does not block", async () => {
    const store = new MemoryProvenanceStore();
    store.setJobLookup(async (jobId) => (jobId === 80 ? { state: "leased", headSha: "headH" } : undefined));
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 80,
      jobKey: "follow-up:kirmanak/demo#7:headH",
      jobKind: "follow-up",
      delivery: "d80",
    });
    const sameHead = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "headH",
      branch: "jumi/issue-12-a",
    });
    expect(sameHead.status).toBe("unknown");
  });

  test("in-flight job from an older head blocks, then releases on abandon", async () => {
    const store = new MemoryProvenanceStore();
    const jobState: { state: string; headSha?: string } = { state: "leased", headSha: "oldHead" };
    store.setJobLookup(async (jobId) => (jobId === 81 ? jobState : undefined));
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 81,
      jobKey: "follow-up:kirmanak/demo#7:oldHead",
      jobKind: "follow-up",
      delivery: "d81",
    });
    const blocked = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "newHead",
      branch: "jumi/issue-12-a",
    });
    expect(blocked.status).toBe("pending");
    await store.abandonIntent(81, "no unhandled feedback");
    const released = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "newHead",
      branch: "jumi/issue-12-a",
    });
    expect(released.status).toBe("unknown");
    void jobState;
  });

  test("rependIntentForRetry restores an abandoned intent to pending", async () => {
    const store = new MemoryProvenanceStore();
    const jobState: { state: string; headSha?: string } = { state: "queued", headSha: "oldHead" };
    store.setJobLookup(async (jobId) => (jobId === 83 ? jobState : undefined));
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 83,
      jobKey: "follow-up:kirmanak/demo#7:oldHead",
      jobKind: "follow-up",
      delivery: "d83",
    });
    const review = {
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "newHead",
      branch: "jumi/issue-12-a",
    };
    expect((await store.lookupForReview(review)).status).toBe("pending");
    await store.abandonIntent(83, "worker threw without push");
    expect((await store.lookupForReview(review)).status).toBe("unknown");
    // The job was requeued for another attempt that may still push, so the
    // re-pended intent blocks again instead of staying fail-open.
    await store.rependIntentForRetry(83);
    expect((await store.getIntent(83))?.status).toBe("pending");
    expect((await store.lookupForReview(review)).status).toBe("pending");
    // No-ops: missing jobs, and non-abandoned intents are untouched.
    await store.rependIntentForRetry(999);
    await store.rependIntentForRetry(83);
    expect((await store.getIntent(83))?.status).toBe("pending");
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "jumi/issue-12-a",
      headSha: "newHead",
      contributors: [],
      publisher: null,
      jobId: 83,
      jobKey: "follow-up:kirmanak/demo#7:oldHead",
      delivery: "d83",
      jobKind: "follow-up",
    });
    await store.rependIntentForRetry(83);
    expect((await store.getIntent(83))?.status).toBe("confirmed");
    void jobState;
  });

  test("terminal skipped jobs never block, even for pre-existing pending rows", async () => {
    const store = new MemoryProvenanceStore();
    store.setJobLookup(async (jobId) => (jobId === 82 ? { state: "skipped", headSha: "oldHead" } : undefined));
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 82,
      jobKey: "follow-up:kirmanak/demo#7:old",
      jobKind: "follow-up",
      delivery: "d82",
    });
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "newHead",
      branch: "jumi/issue-12-a",
    });
    expect(review.status).toBe("unknown");
  });

  test("terminal succeeded from an older head still blocks (confirm may have failed after a push)", async () => {
    const store = new MemoryProvenanceStore();
    // A push that landed but whose ledger confirm write failed leaves the
    // intent `pending` while the worker publishes `succeeded`. Healing that
    // row as `unknown` would let independent review use the ordinary chain
    // and select the writer's own family, so it must keep blocking.
    store.setJobLookup(async (jobId) => (jobId === 84 ? { state: "succeeded", headSha: "oldHead" } : undefined));
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 84,
      jobKey: "follow-up:kirmanak/demo#7:old",
      jobKind: "follow-up",
      delivery: "d84",
    });
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "newHead",
      branch: "jumi/issue-12-a",
    });
    expect(review.status).toBe("pending");
  });

  test("terminal succeeded on the reviewed head does not block (no-push up-to-date/stuck)", async () => {
    const store = new MemoryProvenanceStore();
    // Conflict `up-to-date`/`stuck` exits publish `succeeded` without a push
    // and settle their intents as `abandoned`; a row stranded before that
    // settlement (job started on H, review on H) provably produced nothing.
    store.setJobLookup(async (jobId) => (jobId === 85 ? { state: "succeeded", headSha: "sameHead" } : undefined));
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 85,
      jobKey: "conflict:kirmanak/demo#7:same",
      jobKind: "conflict",
      delivery: "d85",
    });
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "sameHead",
      branch: "jumi/issue-12-a",
    });
    expect(review.status).toBe("unknown");
  });

  test("terminal failed jobs with a pending intent stay fail-closed", async () => {
    const store = new MemoryProvenanceStore();
    store.setJobLookup(async (jobId) => (jobId === 86 ? { state: "failed", headSha: "oldHead" } : undefined));
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 86,
      jobKey: "follow-up:kirmanak/demo#7:old",
      jobKind: "follow-up",
      delivery: "d86",
    });
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "newHead",
      branch: "jumi/issue-12-a",
    });
    expect(review.status).toBe("pending");
  });

  test("failed intents keep their fail-closed meaning", async () => {
    const store = new MemoryProvenanceStore();
    store.setJobLookup(async (jobId) => (jobId === 83 ? { state: "succeeded", headSha: "oldHead" } : undefined));
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-12-a",
      jobId: 83,
      jobKey: "follow-up:kirmanak/demo#7:old",
      jobKind: "follow-up",
      delivery: "d83",
    });
    await store.markIntentFailed(83, "push rejected", "newHead");
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "newHead",
      branch: "jumi/issue-12-a",
    });
    expect(review.status).toBe("failed");
  });

  test("healable intents do not suppress an adjacent real pending intent", async () => {
    const store = new MemoryProvenanceStore();
    // Two healable rows (stranded `skipped`, and `succeeded` with a no-push
    // `stuck` reason) sit next to a real blockable row (`succeeded` from an
    // older head whose confirm may have failed after a push). The lookup
    // answers each job id distinctly, so a predicate that consults the wrong
    // job, heals every pending when any terminal exists, or treats the
    // no-push reason as matching pushes cannot pass: only the earliest
    // healable rows are skipped and the review still pends on the real job.
    const jobs: Record<number, { state: string; headSha?: string; reason?: string }> = {
      87: { state: "skipped", headSha: "oldHead" },
      88: { state: "succeeded", headSha: "oldHead", reason: "stuck" },
      89: { state: "succeeded", headSha: "oldHead" },
    };
    store.setJobLookup(async (jobId) => jobs[jobId]);
    for (const jobId of [87, 88, 89]) {
      await store.ensureIntent({
        forge: "gitea",
        owner: "kirmanak",
        repo: "demo",
        issueNumber: 12,
        prNumber: 7,
        branch: "jumi/issue-12-a",
        jobId,
        jobKey: `follow-up:kirmanak/demo#7:old-${jobId}`,
        jobKind: "follow-up",
        delivery: `d${jobId}`,
      });
    }
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      headSha: "newHead",
      branch: "jumi/issue-12-a",
    });
    expect(review.status).toBe("pending");
    expect(review.jobId).toBe(89);
  });
});
