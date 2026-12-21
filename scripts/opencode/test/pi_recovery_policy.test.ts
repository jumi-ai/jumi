import { describe, expect, test } from "bun:test";
import { publishPiPersistedReview } from "../src/pi_recovery_publish.ts";
import type { InlineComment, PullReview, ReviewApi } from "../src/ports.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { makeBranch, makeComment, makePR, makeUser } from "./fixtures.ts";
import {
  BOT,
  cfg,
  effects,
  type ForgeEffects,
  HEAD,
  ONE_SUGGESTION,
  OWNER,
  policyForge,
  QUESTION_ONLY,
  REPO,
  RISK_ONLY,
  RUNNER,
  seedRow,
  statusesOf,
} from "./harness/pi_recovery_policy.ts";

/**
 * Strict Pi recovery without a usable saved outcome (jumi#1443): inconclusive
 * policy or a required-but-unreadable PR author withholds every write until
 * a healthy reclaim can read afresh, and a no-saved-outcome row whose own
 * fallback verdict or inline already landed derives its round-three
 * advisory outcome from prior history only. Split out of
 * `pi_review_outcome_policy.test.ts` (jumi#1443 follow-up) so that file
 * stays under the 2,000-line mark; the shared recording-forge harness lives
 * in `harness/pi_recovery_policy.ts`.
 */

describe("strict Pi recovery policy (jumi#1443)", () => {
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
        name: "repository settings GET fails behind an invalid owner file (blocking question)",
        markdown: QUESTION_ONLY,
        repoYaml: "blocking_question_authors:\n  - alice\n",
        faulty: (state, prNumber) =>
          policyForge(state, {
            prNumber,
            ownerYaml: "mode: bogus\n",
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

  test("strict recovery needs no PR author when no blocking question authors are configured (jumi#1443)", async () => {
    // With an empty effective blocking-author list no author can block, so a
    // blank login cannot change the derived outcome and must not withhold.
    const store = new MemoryReviewJobStore();
    const row = await seedRow(store, QUESTION_ONLY);
    const state = effects();
    const api = policyForge(state, {
      prNumber: row.prNumber,
      getPR: async () =>
        makePR({
          number: row.prNumber,
          head: makeBranch({ sha: HEAD }),
          user: makeUser({ login: "" }),
          state: "open",
          merged: false,
        }),
    });
    await publishPiPersistedReview(api, cfg(), row, () => undefined, store);
    expect(statusesOf(state).at(-1)).toEqual({ state: "success", description: "No blocking issues" });
    expect((await store.get(row.id))?.recoveryOutcome?.state).toBe("success");
  });

  test("strict recovery withholds when suggestion-hold label admission is unreadable (jumi#1443)", async () => {
    // The `automerge` label was added by a trusted maintainer, so a
    // readable admission lookup forces the one-round suggestion hold
    // (pending). A thrown timeline read during reclaim must withhold
    // every write and save no outcome instead of deriving plain success;
    // a healthy reclaim then posts the pending hold.
    const store = new MemoryReviewJobStore();
    const row = await seedRow(store, ONE_SUGGESTION);
    const state = effects();
    const prWithLabel = () =>
      makePR({
        number: row.prNumber,
        head: makeBranch({ sha: HEAD }),
        user: makeUser({ login: "alice" }),
        state: "open",
        merged: false,
        labels: [{ name: "automerge" }] as never,
      });
    const repoYaml = "automerge: true\ntrusted_senders:\n  - carol\n";
    const faulty = policyForge(state, {
      prNumber: row.prNumber,
      repoYaml,
      getPR: async () => prWithLabel(),
      listIssueTimeline: async () => {
        throw new Error("503 timeline down");
      },
    });
    const config = cfg({ automergeEnabled: true, trustedSenderLogins: ["carol"] });
    await expect(publishPiPersistedReview(faulty, config, row, () => undefined, store)).rejects.toThrow(
      /withholds writes.*suggestion hold unreadable|label admission unreadable/
    );
    expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
    expect((await store.get(row.id))?.recoveryOutcome ?? null).toBeNull();
    const healthy = policyForge(state, {
      prNumber: row.prNumber,
      repoYaml,
      getPR: async () => prWithLabel(),
      listIssueTimeline: async () => [{ event: "labeled", label: "automerge", actor: { login: "carol" } }] as never,
    });
    await publishPiPersistedReview(healthy, config, row, () => undefined, store);
    expect(statusesOf(state).at(-1)).toEqual({
      state: "pending",
      description: "1 suggestion waiting for follow-up",
    });
    expect((await store.get(row.id))?.recoveryOutcome?.postedState).toBe("pending");
  });

  test("strict recovery withholds when the suggestion-hold collaborator lookup is unreadable (jumi#1443)", async () => {
    // The collaborator half of the timeline case above: no deployment or
    // file trust list (`trustedSenderLogins` unset, no `trusted_senders`)
    // makes label admission fall back to the collaborator lookup for the
    // maintainer who added the `automerge` label. A thrown lookup during
    // reclaim must withhold every write and save no outcome instead of
    // deriving plain success; a healthy reclaim (readable write access)
    // admits the label and posts the pending hold.
    const store = new MemoryReviewJobStore();
    const row = await seedRow(store, ONE_SUGGESTION);
    const state = effects();
    const prWithLabel = () =>
      makePR({
        number: row.prNumber,
        head: makeBranch({ sha: HEAD }),
        user: makeUser({ login: "alice" }),
        state: "open",
        merged: false,
        labels: [{ name: "automerge" }] as never,
      });
    const timeline = async () => [{ event: "labeled", label: "automerge", actor: { login: "carol" } }] as never;
    const config = cfg({ automergeEnabled: true });
    const faulty = policyForge(state, {
      prNumber: row.prNumber,
      repoYaml: "automerge: true\n",
      getPR: async () => prWithLabel(),
      listIssueTimeline: timeline,
    });
    faulty.getCollaboratorPermission = async () => {
      throw new Error("503 collaborator permission down");
    };
    await expect(publishPiPersistedReview(faulty, config, row, () => undefined, store)).rejects.toThrow(
      /withholds writes.*suggestion hold unreadable|label admission unreadable/
    );
    expect(state.writes).toEqual({ reviews: 0, comments: 0, statuses: 0 });
    expect((await store.get(row.id))?.recoveryOutcome ?? null).toBeNull();
    const healthy = policyForge(state, {
      prNumber: row.prNumber,
      repoYaml: "automerge: true\n",
      getPR: async () => prWithLabel(),
      listIssueTimeline: timeline,
    });
    await publishPiPersistedReview(healthy, config, row, () => undefined, store);
    expect(statusesOf(state).at(-1)).toEqual({
      state: "pending",
      description: "1 suggestion waiting for follow-up",
    });
    expect((await store.get(row.id))?.recoveryOutcome?.postedState).toBe("pending");
  });

  test("no-saved-outcome fallback verdict and inline-alone recovery derive round-three advisory success (jumi#1443)", async () => {
    const seedPriors = (state: ForgeEffects, row: { prNumber: number; createdAt: number }) => {
      const marker = `<!-- jumi-review:${OWNER}/${REPO}#${row.prNumber} -->`;
      // Forge times relative to the row's real creation: the two prior
      // rounds predate it, its own inline container follows it (the
      // creation-window evidence strict history requires).
      const at = (offsetMs: number) => new Date(row.createdAt + offsetMs).toISOString();
      const prior = (id: number, priorRow: number, offsetMs: number, text: string) =>
        ({
          id,
          body:
            `${marker}\n<!-- jumi-review-row: ${priorRow} -->\n### Jumi review\n\n` +
            `Reviewed commit: \`${HEAD}\`\n\n${RUNNER}\n\n${text}\n\n<!-- jumi-check: success -->`,
          user: { login: BOT },
          state: "APPROVED",
          commit_id: HEAD,
          submitted_at: at(offsetMs),
        }) as PullReview;
      state.reviews.push(prior(201, 91, -2_000, "prior one"));
      state.reviews.push(prior(202, 92, -1_000, "prior two"));
      state.reviews.push({
        id: 203,
        body: "",
        user: { login: BOT },
        state: "COMMENTED",
        commit_id: HEAD,
        submitted_at: at(1_000),
      } as PullReview);
      state.inlines.push({
        id: 9001,
        body: `🟡 risk: race in cache\n\n${marker}`,
        path: "src/demo.ts",
        new_position: 1,
        pull_request_review_id: 203,
        user: { login: BOT },
        created_at: at(1_000),
        updated_at: at(1_000),
        html_url: `https://gitea.example/${OWNER}/${REPO}/pulls/${row.prNumber}#issuecomment-9001`,
      } as InlineComment);
      return marker;
    };
    // Fallback comment verdict present, status missing: publish only the status.
    {
      const store = new MemoryReviewJobStore();
      const row = await seedRow(store, RISK_ONLY);
      const state = effects();
      const marker = seedPriors(state, row);
      state.comments.push(
        makeComment({
          id: 777,
          body:
            `${marker}\n<!-- jumi-review-row: ${row.id} -->\n### Jumi review\n\n` +
            `Reviewed commit: \`${HEAD}\`\n\n${RUNNER}\n\nsee inline\n\n<!-- jumi-check: success -->`,
          user: makeUser({ login: BOT }),
          created_at: new Date(row.createdAt + 2_000).toISOString(),
          updated_at: new Date(row.createdAt + 2_000).toISOString(),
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
      seedPriors(state, row);
      const api = policyForge(state, { prNumber: row.prNumber });
      await publishPiPersistedReview(api, cfg(), row, () => undefined, store);
      expect(state.writes.reviews).toBe(1);
      expect(state.inlines).toHaveLength(1);
      expect(statusesOf(state)).toEqual([{ state: "success", description: "1 non-blocking risk" }]);
      expect((await store.get(row.id))?.recoveryOutcome?.state).toBe("success");
    }
  });
});
