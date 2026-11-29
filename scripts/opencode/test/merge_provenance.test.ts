import { describe, expect, test } from "bun:test";
import type { ImplementOptions } from "../src/implement.ts";
import { confirmMergeOnlyProvenance } from "../src/merge_provenance.ts";
import { MemoryProvenanceStore, ProvenanceCollector } from "../src/provenance.ts";

const WRITER = { type: "claude", model: "claude-opus-5", effort: "high" } as const;
const RESOLVER = { type: "opencode", model: "xai/grok-4.6", variant: "high" } as const;

function mergeOpts(store: MemoryProvenanceStore, jobId: number): ImplementOptions {
  return {
    provenance: store,
    provenanceJob: {
      jobId,
      jobKey: `follow-up:o/r#7:${jobId}`,
      delivery: `d${jobId}`,
      kind: "follow-up",
      forge: "gitea",
      issueNumber: 12,
    },
    job: { owner: "o", repo: "r", issueNumber: 7 },
  } as unknown as ImplementOptions;
}

const log = () => {};

describe("confirmMergeOnlyProvenance", () => {
  test("pure git merge on an unknown head abandons the intent and stays unknown", async () => {
    const store = new MemoryProvenanceStore();
    await store.ensureIntent({
      forge: "gitea",
      owner: "o",
      repo: "r",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-7-a",
      jobId: 90,
      jobKey: "follow-up:o/r#7:90",
      jobKind: "follow-up",
      delivery: "d90",
    });
    await confirmMergeOnlyProvenance(
      mergeOpts(store, 90),
      {
        prNumber: 7,
        branch: "jumi/issue-7-a",
        headSha: "merge-head",
        previousHeadSha: "external-head",
        owner: "o",
        repo: "r",
      },
      log
    );
    expect((await store.getIntent(90))?.status).toBe("abandoned");
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "o",
      repo: "r",
      prNumber: 7,
      headSha: "merge-head",
      branch: "jumi/issue-7-a",
    });
    expect(review.status).toBe("unknown");
  });

  test("merge head inherits the previous head's known writers", async () => {
    const store = new MemoryProvenanceStore();
    await store.confirmPublication({
      forge: "gitea",
      owner: "o",
      repo: "r",
      prNumber: 7,
      branch: "jumi/issue-7-a",
      headSha: "prev-head",
      contributors: [WRITER],
      publisher: WRITER,
      jobId: 91,
      jobKey: "implement:o/r#7",
      delivery: "d91",
      jobKind: "implement",
      issueNumber: 12,
    });
    await store.ensureIntent({
      forge: "gitea",
      owner: "o",
      repo: "r",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-7-a",
      jobId: 92,
      jobKey: "follow-up:o/r#7:92",
      jobKind: "follow-up",
      delivery: "d92",
    });
    await confirmMergeOnlyProvenance(
      mergeOpts(store, 92),
      {
        prNumber: 7,
        branch: "jumi/issue-7-a",
        headSha: "merge-head",
        previousHeadSha: "prev-head",
        owner: "o",
        repo: "r",
      },
      log
    );
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "o",
      repo: "r",
      prNumber: 7,
      headSha: "merge-head",
      branch: "jumi/issue-7-a",
    });
    expect(review.status).toBe("known");
  });

  test("publisher-only previous head still confirms the merge head as known", async () => {
    const store = new MemoryProvenanceStore();
    await store.confirmPublication({
      forge: "gitea",
      owner: "o",
      repo: "r",
      prNumber: 7,
      branch: "jumi/issue-7-a",
      headSha: "prev-head",
      contributors: [],
      publisher: WRITER,
      jobId: 95,
      jobKey: "implement:o/r#7",
      delivery: "d95",
      jobKind: "implement",
      issueNumber: 12,
    });
    await store.ensureIntent({
      forge: "gitea",
      owner: "o",
      repo: "r",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-7-a",
      jobId: 96,
      jobKey: "follow-up:o/r#7:96",
      jobKind: "follow-up",
      delivery: "d96",
    });
    await confirmMergeOnlyProvenance(
      mergeOpts(store, 96),
      {
        prNumber: 7,
        branch: "jumi/issue-7-a",
        headSha: "merge-head",
        previousHeadSha: "prev-head",
        owner: "o",
        repo: "r",
      },
      log
    );
    // A publisher-only collector must confirm, not abandon: abandoning
    // would leave the head `unknown` and fail open independent review to
    // the publisher family.
    expect((await store.getIntent(96))?.status).toBe("confirmed");
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "o",
      repo: "r",
      prNumber: 7,
      headSha: "merge-head",
      branch: "jumi/issue-7-a",
    });
    expect(review.status).toBe("known");
    expect(review.publisher).toMatchObject({ type: WRITER.type, model: WRITER.model });
  });

  test("conflict sibling: pure merge with an empty extra collector also abandons", async () => {
    const store = new MemoryProvenanceStore();
    await store.ensureIntent({
      forge: "gitea",
      owner: "o",
      repo: "r",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-7-a",
      jobId: 94,
      jobKey: "conflict:o/r#7:94",
      jobKind: "conflict",
      delivery: "d94",
    });
    // The conflict push path forwards its worker collector as
    // `extraCollector`. A pure git merge leaves it empty, so the shared
    // helper must abandon rather than record a known head with zero
    // contributors (which would refuse independent review forever).
    const emptyCollector = new ProvenanceCollector([{ name: "primary", ...RESOLVER }]);
    await confirmMergeOnlyProvenance(
      { ...mergeOpts(store, 94), chain: [{ name: "primary", ...RESOLVER }] },
      {
        prNumber: 7,
        branch: "jumi/issue-7-a",
        headSha: "merge-head",
        previousHeadSha: "external-head",
        owner: "o",
        repo: "r",
        extraCollector: emptyCollector,
      },
      log
    );
    expect((await store.getIntent(94))?.status).toBe("abandoned");
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "o",
      repo: "r",
      prNumber: 7,
      headSha: "merge-head",
      branch: "jumi/issue-7-a",
    });
    expect(review.status).toBe("unknown");
  });

  test("a previous-head lookup error keeps the intent pending (fail closed)", async () => {
    const store = new MemoryProvenanceStore();
    await store.ensureIntent({
      forge: "gitea",
      owner: "o",
      repo: "r",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-7-a",
      jobId: 97,
      jobKey: "follow-up:o/r#7:97",
      jobKind: "follow-up",
      delivery: "d97",
    });
    // A transient ledger read failure is distinct from empty/unknown: the
    // intent must stay pending for a later round, not abandon to `unknown`
    // (which would let independent review proceed on the ordinary chain).
    const failingProvenance = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "getByHead") {
          return () => Promise.reject(new Error("transient ledger failure"));
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await confirmMergeOnlyProvenance(
      { ...mergeOpts(store, 97), provenance: failingProvenance as unknown as MemoryProvenanceStore },
      {
        prNumber: 7,
        branch: "jumi/issue-7-a",
        headSha: "merge-head",
        previousHeadSha: "prev-head",
        owner: "o",
        repo: "r",
      },
      log
    );
    expect((await store.getIntent(97))?.status).toBe("pending");
  });

  test("a resolving runner on an unknown head records a known merge head", async () => {
    const store = new MemoryProvenanceStore();
    await store.ensureIntent({
      forge: "gitea",
      owner: "o",
      repo: "r",
      issueNumber: 12,
      prNumber: 7,
      branch: "jumi/issue-7-a",
      jobId: 93,
      jobKey: "conflict:o/r#7:93",
      jobKind: "conflict",
      delivery: "d93",
    });
    await confirmMergeOnlyProvenance(
      { ...mergeOpts(store, 93), chain: [{ name: "primary", ...RESOLVER }] },
      {
        prNumber: 7,
        branch: "jumi/issue-7-a",
        headSha: "merge-head",
        previousHeadSha: "external-head",
        owner: "o",
        repo: "r",
        mergeRunner: RESOLVER,
        mergeRunnerChainIndex: 0,
      },
      log
    );
    const review = await store.lookupForReview({
      forge: "gitea",
      owner: "o",
      repo: "r",
      prNumber: 7,
      headSha: "merge-head",
      branch: "jumi/issue-7-a",
    });
    expect(review.status).toBe("known");
  });
});
