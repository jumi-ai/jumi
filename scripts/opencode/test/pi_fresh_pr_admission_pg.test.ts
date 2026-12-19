import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { decidePiFreshPrLookupRetry } from "../src/pi_fresh_pr_admission.ts";
import { PgReviewJobStore, PI_FRESH_PR_LOOKUP_PREFIX } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { makeIssueJob } from "./fixtures.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const ISSUE = 1382;

describePg("fresh PR lookup marker clear against real postgres", () => {
  let sql!: SqlClient;
  let store!: PgReviewJobStore;

  beforeAll(async () => {
    if (!pgDatabaseUrl) return;
    sql = openTestSqlClient(pgDatabaseUrl);
    store = new PgReviewJobStore(sql);
    await store.migrate();
  });

  afterAll(async () => {
    await (sql as SqlClient | undefined)?.close?.();
  });

  beforeEach(async () => {
    if (!pgDatabaseUrl) return;
    await sql.unsafe(
      `TRUNCATE review_jobs, jumi_job_reclaims, issue_skip_latches, router_sits, review_handover_pending,
        pr_writer_provenance, pr_publication_intents, jumi_run_usage, jumi_review_suggestions,
        jumi_review_findings, role_gates, runner_cooldowns, follow_up_wake_causes RESTART IDENTITY`
    );
  });

  async function seedMarkerLease(leasedBy: string, leaseMs = 60_000) {
    const t0 = Date.now() - 120_000;
    await store.enqueueIssue(makeIssueJob({ owner: OWNER, repo: REPO, issueNumber: ISSUE, defaultBranch: "main" }));
    const seed = await store.lease("seed", 60_000, new Date(t0), ["implement"]);
    if (!seed) throw new Error("seed lease failed");
    const decision = decidePiFreshPrLookupRetry(null, t0);
    if (decision.action !== "requeue") throw new Error("expected requeue decision");
    await store.requeueInfra(seed.id, "seed", decision.backoffMs, decision.marker, new Date(t0), null, undefined);
    const leased = await store.lease(leasedBy, leaseMs, new Date(t0 + decision.backoffMs + 1), ["implement"]);
    if (!leased) throw new Error("probe lease failed");
    return { leased, marker: decision.marker, t0, backoffMs: decision.backoffMs };
  }

  test("clearFreshPrLookupMarker clears only under the lease fence and exact marker", async () => {
    const { leased, marker } = await seedMarkerLease("probe");
    expect(await store.clearFreshPrLookupMarker?.(leased.id, "other", marker)).toBe(false);
    expect(await store.clearFreshPrLookupMarker?.(leased.id, "probe", `${PI_FRESH_PR_LOOKUP_PREFIX}9:1`)).toBe(false);
    expect(await store.clearFreshPrLookupMarker?.(leased.id, "probe", marker)).toBe(true);
    const row = await store.get(leased.id);
    expect(row?.state).toBe("leased");
    expect(row?.error).toBeNull();
  });

  test("an expired admitted lease reclaims without the stale lookup marker", async () => {
    const { leased, t0, backoffMs } = await seedMarkerLease("probe", 1_000);
    const expiredAt = new Date(t0 + backoffMs + 5_000);
    const { requeued } = await store.reclaimExpired(5, expiredAt, 1_000, ["implement"]);
    expect(requeued).toHaveLength(1);
    expect(requeued[0]?.error).toBeNull();
    expect((await store.get(leased.id))?.error).toBeNull();
  });
});
