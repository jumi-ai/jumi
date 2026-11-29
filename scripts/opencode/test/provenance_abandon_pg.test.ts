import { afterAll, expect, test } from "bun:test";
import { PgProvenanceStore } from "../src/provenance.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

// Durable twin of `provenance_abandon.test.ts`: the same SQL runs against
// real Postgres. Skipped without JUMI_TEST_DATABASE_URL.

describePg("PgProvenanceStore abandoned intents against real postgres", () => {
  let sql!: SqlClient;
  let store!: PgProvenanceStore;

  function reopen(): PgProvenanceStore {
    return new PgProvenanceStore(sql);
  }

  async function setup(): Promise<void> {
    if ((setup as { done?: boolean }).done) return;
    (setup as { done?: boolean }).done = true;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgProvenanceStore(sql);
    await sql.unsafe(`DROP TABLE IF EXISTS pr_writer_provenance, pr_publication_intents`);
    await store.migrate();
  }

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  async function reset(): Promise<void> {
    await setup();
    await sql.unsafe(`TRUNCATE pr_writer_provenance, pr_publication_intents RESTART IDENTITY`);
    // A minimal ledger for the stranded-join test below. Production
    // `review_jobs` has many more columns; the provenance join only needs
    // `id` and `state`, so tests create the narrow shape and drop it after.
    await sql.unsafe(`DROP TABLE IF EXISTS review_jobs`);
    await store.migrate();
    store = reopen();
  }

  for (const forge of ["gitea", "github"] as const) {
    test(`follow-up skip settles to abandoned and review goes unknown (${forge})`, async () => {
      await reset();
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
      const pending = await reopen().lookupForReview({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7147,
        headSha: "headA",
        branch: "renovate/all-minor",
      });
      expect(pending.status).toBe("pending");
      expect(pending.jobId).toBe(36761);
      expect(pending.jobKind).toBe("follow-up");

      await store.markIntentAbandoned(36761, "skipped: no unhandled feedback");
      expect((await store.getIntent(36761))?.status).toBe("abandoned");
      const after = await reopen().lookupForReview({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7147,
        headSha: "headA",
        branch: "renovate/all-minor",
      });
      expect(after.status).toBe("unknown");
    });

    test(`conflict up-to-date leaves no blocking intent (${forge})`, async () => {
      await reset();
      await store.confirmPublication({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7122,
        branch: "jumi/issue-1-x",
        headSha: "045efbff",
        contributors: [{ type: "claude", model: "claude-opus-5", effort: "high" }],
        publisher: { type: "claude", model: "claude-opus-5", effort: "high" },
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
      const known = await reopen().lookupForReview({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7122,
        headSha: "045efbff",
        branch: "jumi/issue-1-x",
      });
      expect(known.status).toBe("known");
    });

    test(`merge-only push carries earlier contributors with no new author (${forge})`, async () => {
      await reset();
      await store.confirmPublication({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7122,
        branch: "jumi/issue-1-x",
        headSha: "045efbff",
        contributors: [{ type: "claude", model: "claude-opus-5", effort: "high" }],
        publisher: { type: "claude", model: "claude-opus-5", effort: "high" },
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
        jobId: 36669,
        jobKey: "follow-up:personal/server_configuration#7122:045effbb",
        jobKind: "follow-up",
        delivery: "d36669",
      });
      // Git-only merge: no model author, so the confirm carries an empty
      // contributor set and inherits the PR's earlier writers.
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
      const lookup = await reopen().lookupForReview({
        forge,
        owner: "personal",
        repo: "server_configuration",
        prNumber: 7122,
        headSha: "045effbb",
        branch: "jumi/issue-1-x",
      });
      expect(lookup.status).toBe("known");
      expect(lookup.contributors).toEqual([{ type: "claude", model: "claude-opus-5", effort: "high" }]);
      expect(lookup.publisher ?? null).toBeNull();
    });

    test(`live pending still fails closed while stranded heals (${forge})`, async () => {
      await reset();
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
      // No ledger row and no override: the race fails closed.
      expect(
        (
          await reopen().lookupForReview({
            forge,
            owner: "personal",
            repo: "server_configuration",
            prNumber: 7147,
            headSha: "headA",
            branch: "renovate/all-minor",
          })
        ).status
      ).toBe("pending");
      // Explicit crash-around-push verdict keeps it pending.
      expect(
        (
          await reopen().lookupForReview(
            {
              forge,
              owner: "personal",
              repo: "server_configuration",
              prNumber: 7147,
              headSha: "headA",
              branch: "renovate/all-minor",
            },
            { isNoPublishTerminal: () => false }
          )
        ).status
      ).toBe("pending");
      // A job known to have ended without publishing heals at lookup time.
      expect(
        (
          await reopen().lookupForReview(
            {
              forge,
              owner: "personal",
              repo: "server_configuration",
              prNumber: 7147,
              headSha: "headA",
              branch: "renovate/all-minor",
            },
            { isNoPublishTerminal: (jobId) => jobId === 500 }
          )
        ).status
      ).toBe("unknown");
    });

    test(`migrate heals stranded pending from a terminal ledger row (${forge})`, async () => {
      await reset();
      await sql.unsafe(
        `CREATE TABLE review_jobs (id BIGINT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('queued','leased','succeeded','skipped','failed','cancelled')), result_reason TEXT)`
      );
      try {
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
        await sql.unsafe(`INSERT INTO review_jobs (id, state) VALUES (36778, 'skipped')`);
        // The lookup-time ledger join already heals stranded pendings, so
        // one board kick after deploy produces a real review even before
        // the durable migrate below runs.
        expect(
          (
            await reopen().lookupForReview({
              forge,
              owner: "personal",
              repo: "server_configuration",
              prNumber: 7151,
              headSha: "headC",
              branch: "renovate/all-minor",
            })
          ).status
        ).toBe("unknown");
        // migrate makes it durable.
        await store.migrate();
        expect((await store.getIntent(36778))?.status).toBe("abandoned");
        expect(
          (
            await reopen().lookupForReview({
              forge,
              owner: "personal",
              repo: "server_configuration",
              prNumber: 7151,
              headSha: "headC",
              branch: "renovate/all-minor",
            })
          ).status
        ).toBe("unknown");
      } finally {
        await sql.unsafe(`DROP TABLE IF EXISTS review_jobs`);
      }
    });

    test(`abandoned on the same PR does not suppress live intents (${forge})`, async () => {
      await reset();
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
      const pending = await reopen().lookupForReview({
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
      // as failed.
      await reset();
      await store.ensureIntent({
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
      await store.markIntentAbandoned(602, "skipped: no unhandled feedback");
      await store.ensureIntent({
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
      await store.markIntentFailed(603, "push rejected", "headA");
      const failed = await reopen().lookupForReview(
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

    test(`succeeded ledger row with a push and no confirm stays pending (${forge})`, async () => {
      await reset();
      await sql.unsafe(
        `CREATE TABLE review_jobs (id BIGINT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('queued','leased','succeeded','skipped','failed','cancelled')), result_reason TEXT)`
      );
      try {
        // A pushed head whose confirm failed transiently settles to ledger
        // `succeeded` with no reason while its intent stays `pending`.
        // Healing it would erase a pushed writer (head goes `pending` to
        // `unknown`), so lookup and migrate must fail closed. Realistic
        // fixture: the PR already has a Jumi writer (earlier head) and the
        // job noted its runners before the confirm failed.
        await store.confirmPublication({
          forge,
          owner: "personal",
          repo: "server_configuration",
          prNumber: 7122,
          branch: "jumi/issue-1-x",
          headSha: "045efbff",
          contributors: [{ type: "claude", model: "claude-opus-5", effort: "high" }],
          publisher: { type: "claude", model: "claude-opus-5", effort: "high" },
          jobId: 1,
          jobKey: "implement:personal/server_configuration#1",
          delivery: "d1",
          jobKind: "implement",
        });
        await store.ensureIntent({
          forge,
          owner: "personal",
          repo: "server_configuration",
          issueNumber: 7122,
          prNumber: 7122,
          branch: "jumi/issue-1-x",
          jobId: 36669,
          jobKey: "follow-up:personal/server_configuration#7122:headP",
          jobKind: "follow-up",
          delivery: "d36669",
        });
        await store.noteIntentRunners(36669, [{ type: "claude", model: "claude-opus-5", effort: "high" }], {
          type: "claude",
          model: "claude-opus-5",
          effort: "high",
        });
        await sql.unsafe(`INSERT INTO review_jobs (id, state, result_reason) VALUES (36669, 'succeeded', NULL)`);
        expect(
          (
            await reopen().lookupForReview({
              forge,
              owner: "personal",
              repo: "server_configuration",
              prNumber: 7122,
              headSha: "headP",
              branch: "jumi/issue-1-x",
            })
          ).status
        ).toBe("pending");
        await store.migrate();
        expect((await store.getIntent(36669))?.status).toBe("pending");
      } finally {
        await sql.unsafe(`DROP TABLE IF EXISTS review_jobs`);
      }
    });

    test(`succeeded with a no-push reason heals a stranded pending (${forge})`, async () => {
      await reset();
      await sql.unsafe(
        `CREATE TABLE review_jobs (id BIGINT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('queued','leased','succeeded','skipped','failed','cancelled')), result_reason TEXT)`
      );
      try {
        // Post-fix workers record the no-push outcome (`up-to-date`/`stuck`)
        // as the ledger reason on `succeeded` rows, so the healer can tell
        // them apart from real pushes (which settle with no reason).
        for (const [jobId, reason] of [
          [700, "up-to-date"],
          [701, "stuck"],
        ] as const) {
          await store.ensureIntent({
            forge,
            owner: "personal",
            repo: "server_configuration",
            issueNumber: 7147,
            prNumber: 7147,
            branch: "renovate/all-minor",
            jobId,
            jobKey: `conflict:personal/server_configuration#7147:head${jobId}`,
            jobKind: "conflict",
            delivery: `d${jobId}`,
          });
          await sql.unsafe(
            `INSERT INTO review_jobs (id, state, result_reason) VALUES (${jobId}, 'succeeded', '${reason}')`
          );
        }
        for (const jobId of [700, 701]) {
          expect(
            (
              await reopen().lookupForReview({
                forge,
                owner: "personal",
                repo: "server_configuration",
                prNumber: 7147,
                headSha: `head${jobId}`,
                branch: "renovate/all-minor",
              })
            ).status
          ).toBe("unknown");
        }
        await store.migrate();
        expect((await store.getIntent(700))?.status).toBe("abandoned");
        expect((await store.getIntent(701))?.status).toBe("abandoned");
      } finally {
        await sql.unsafe(`DROP TABLE IF EXISTS review_jobs`);
      }
    });

    test(`stranded merge-only push without a confirm resolves to earlier contributors (${forge})`, async () => {
      await reset();
      await sql.unsafe(
        `CREATE TABLE review_jobs (id BIGINT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('queued','leased','succeeded','skipped','failed','cancelled')), result_reason TEXT)`
      );
      try {
        // Jumi-written PR: an earlier implement recorded the writer.
        await store.confirmPublication({
          forge,
          owner: "personal",
          repo: "server_configuration",
          prNumber: 7122,
          branch: "jumi/issue-1-x",
          headSha: "045efbff",
          contributors: [{ type: "claude", model: "claude-opus-5", effort: "high" }],
          publisher: { type: "claude", model: "claude-opus-5", effort: "high" },
          jobId: 1,
          jobKey: "implement:personal/server_configuration#1",
          delivery: "d1",
          jobKind: "implement",
        });
        // Pre-fix merge-only job 36669 pushed without confirming: the
        // intent stays `pending` with no runners and the new head has no
        // writer row, while the ledger proves a push (`succeeded`, NULL).
        await store.ensureIntent({
          forge,
          owner: "personal",
          repo: "server_configuration",
          issueNumber: 7122,
          prNumber: 7122,
          branch: "jumi/issue-1-x",
          jobId: 36669,
          jobKey: "follow-up:personal/server_configuration#7122:045effbb",
          jobKind: "follow-up",
          delivery: "d36669",
        });
        await sql.unsafe(`INSERT INTO review_jobs (id, state, result_reason) VALUES (36669, 'succeeded', NULL)`);
        const lookup = await reopen().lookupForReview({
          forge,
          owner: "personal",
          repo: "server_configuration",
          prNumber: 7122,
          headSha: "045effbb",
          branch: "jumi/issue-1-x",
        });
        expect(lookup.status).toBe("known");
        expect(lookup.contributors).toEqual([{ type: "claude", model: "claude-opus-5", effort: "high" }]);
        expect(lookup.publisher ?? null).toBeNull();
        expect(lookup.jobId).toBe(36669);
        // Live jobs keep failing closed: a leased row is not a push.
        await store.ensureIntent({
          forge,
          owner: "personal",
          repo: "server_configuration",
          issueNumber: 7123,
          prNumber: 7123,
          branch: "jumi/issue-1-y",
          jobId: 36670,
          jobKey: "follow-up:personal/server_configuration#7123:headQ",
          jobKind: "follow-up",
          delivery: "d36670",
        });
        await sql.unsafe(`INSERT INTO review_jobs (id, state, result_reason) VALUES (36670, 'leased', NULL)`);
        // Seed a writer for 7123 so only the ledger state differs.
        await store.confirmPublication({
          forge,
          owner: "personal",
          repo: "server_configuration",
          prNumber: 7123,
          branch: "jumi/issue-1-y",
          headSha: "oldhead",
          contributors: [{ type: "claude", model: "claude-opus-5", effort: "high" }],
          publisher: { type: "claude", model: "claude-opus-5", effort: "high" },
          jobId: 2,
          jobKey: "implement:personal/server_configuration#2",
          delivery: "d2",
          jobKind: "implement",
        });
        expect(
          (
            await reopen().lookupForReview({
              forge,
              owner: "personal",
              repo: "server_configuration",
              prNumber: 7123,
              headSha: "headQ",
              branch: "jumi/issue-1-y",
            })
          ).status
        ).toBe("pending");
      } finally {
        await sql.unsafe(`DROP TABLE IF EXISTS review_jobs`);
      }
    });

    test(`legacy succeeded without a reason heals where Jumi never wrote (${forge})`, async () => {
      await reset();
      await sql.unsafe(
        `CREATE TABLE review_jobs (id BIGINT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('queued','leased','succeeded','skipped','failed','cancelled')), result_reason TEXT)`
      );
      try {
        // Pre-fix conflict `up-to-date`/`stuck` jobs settled to `succeeded`
        // with no reason and left their intent `pending`. On a PR with no
        // known Jumi writer and an intent that recorded no runners, there
        // is no pushed writer to protect: the head resolves as unknown.
        await store.ensureIntent({
          forge,
          owner: "personal",
          repo: "server_configuration",
          issueNumber: 7147,
          prNumber: 7147,
          branch: "renovate/all-minor",
          jobId: 36760,
          jobKey: "conflict:personal/server_configuration#7147:headA",
          jobKind: "conflict",
          delivery: "d36760",
        });
        await sql.unsafe(`INSERT INTO review_jobs (id, state, result_reason) VALUES (36760, 'succeeded', NULL)`);
        expect(
          (
            await reopen().lookupForReview({
              forge,
              owner: "personal",
              repo: "server_configuration",
              prNumber: 7147,
              headSha: "headA",
              branch: "renovate/all-minor",
            })
          ).status
        ).toBe("unknown");
        await store.migrate();
        expect((await store.getIntent(36760))?.status).toBe("abandoned");
      } finally {
        await sql.unsafe(`DROP TABLE IF EXISTS review_jobs`);
      }
    });
  }
});
