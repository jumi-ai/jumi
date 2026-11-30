import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IssueApi } from "../src/ports.ts";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { MemoryStrictRefreshSlotStore } from "../src/strict_refresh_queue.ts";
import { releaseStrictSlotForTerminalJob, settleStrictSlotForWorkerOutcome } from "../src/strict_refresh_terminal.ts";
import { processWorkerTick } from "../src/worker.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeIssueJob, makeWorkerConfig } from "./fixtures.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

function piDeployment() {
  return {
    mode: "pi" as const,
    catalog: {},
    allowlist: [],
  };
}

describePg("strict refresh pi persisted queue and slot", () => {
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
      `TRUNCATE review_jobs, follow_up_wake_causes, issue_skip_latches, jumi_run_usage RESTART IDENTITY`
    );
    await sql.unsafe(`TRUNCATE role_gates`);
    await sql.unsafe(`TRUNCATE strict_refresh_slots RESTART IDENTITY`);
  });

  test("two strict merge-only jobs persist and the first head fences the second", async () => {
    if (!pgDatabaseUrl) return;
    // Two green PRs behind the same base enqueue as strict merge-only work.
    await store.enqueueIssue(
      makeIssueJob({
        mode: "follow-up",
        prNumber: 100,
        headSha: "head-100",
        mergeOnly: true,
        strictRefresh: true,
        strictBaseSha: "base-2",
      })
    );
    await store.enqueueIssue(
      makeIssueJob({
        mode: "follow-up",
        prNumber: 101,
        headSha: "head-101",
        mergeOnly: true,
        strictRefresh: true,
        strictBaseSha: "base-2",
      })
    );
    const inflight = await store.listInflight(10);
    expect(inflight.filter((r) => r.kind === "follow-up")).toHaveLength(2);

    // The persisted slot path fences stale results by generation and head:
    // exercise the real PG slot store through the same settlement helpers
    // the worker tick uses.
    const slots = store.strictSlots;
    await slots.tryAdmit({
      owner: "kirmanak",
      repo: "demo",
      baseBranch: "main",
      prNumber: 100,
      headSha: "head-100",
      baseSha: "base-2",
      admittedAtMs: 1000,
      updatedAtMs: 1000,
    });
    const gen = (await slots.getSlot("kirmanak", "demo", "main"))?.generation ?? 1;
    // A stale generation for the same head cannot release the newer admission.
    const stale = await settleStrictSlotForWorkerOutcome({
      slots,
      job: {
        owner: "kirmanak",
        repo: "demo",
        prNumber: 100,
        headSha: "head-100",
        strictRefresh: true,
        mergeOnly: true,
        strictBaseSha: "base-2",
      },
      status: "skipped",
      reason: "strict refresh: competing head update",
      expectedGeneration: gen + 100,
      nowMs: 2000,
    });
    expect(stale).toBe(false);
    expect((await slots.getSlot("kirmanak", "demo", "main"))?.prNumber).toBe(100);
    // The current generation releases, handing the branch to the next PR.
    const released = await releaseStrictSlotForTerminalJob({
      slots,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 100,
      headSha: "head-100",
      baseSha: "base-2",
      reason: "strict refresh: competing head update",
      expectedGeneration: gen,
      nowMs: 3000,
    });
    expect(released).toBe(true);
    const admitted = await slots.tryAdmit({
      owner: "kirmanak",
      repo: "demo",
      baseBranch: "main",
      prNumber: 101,
      headSha: "head-101",
      baseSha: "base-2",
      admittedAtMs: 4000,
      updatedAtMs: 4000,
    });
    expect(admitted).toBe(true);
    expect((await slots.getSlot("kirmanak", "demo", "main"))?.prNumber).toBe(101);
    void MemoryStrictRefreshSlotStore;
  });

  test("persisted strict merge-only wake runs the guarded merge without a model", async () => {
    if (!pgDatabaseUrl) return;
    const home = await mkdtemp(join(tmpdir(), "jumi-pi-strict-pg-home-"));
    const work = await mkdtemp(join(tmpdir(), "jumi-pi-strict-pg-work-"));
    try {
      await store.enqueueIssue(
        makeIssueJob({
          mode: "follow-up",
          prNumber: 100,
          headSha: "head-100",
          mergeOnly: true,
          strictRefresh: true,
          strictBaseSha: "base-2",
        })
      );
      // A second green PR behind the same base waits its turn in the
      // persisted queue while the first holds the slot.
      await store.enqueueIssue(
        makeIssueJob({
          delivery: "strict-101",
          mode: "follow-up",
          prNumber: 101,
          headSha: "head-101",
          mergeOnly: true,
          strictRefresh: true,
          strictBaseSha: "base-2",
        })
      );
      await store.strictSlots.tryAdmit({
        owner: "kirmanak",
        repo: "demo",
        baseBranch: "main",
        prNumber: 100,
        headSha: "head-100",
        baseSha: "base-2",
        admittedAtMs: 1000,
        updatedAtMs: 1000,
      });
      const api = makeIssueApi({
        getRepo: async () => ({
          name: "demo",
          full_name: "kirmanak/demo",
          html_url: "https://gitea.example/kirmanak/demo",
          clone_url: "https://gitea.example/kirmanak/demo.git",
          default_branch: "main",
          owner: { login: "kirmanak" },
          private: false,
        }),
      });
      let legacyCalls = 0;
      let piSessions = 0;
      const tick = await processWorkerTick(
        store,
        makeWorkerConfig({ workdir: work, home, harnessMode: "pi" }),
        api as unknown as IssueApi,
        "worker-1",
        {
          followUp: (async () => {
            legacyCalls += 1;
            return { status: "skipped", reason: "strict refresh: competing head update" };
          }) as never,
          piDeployment: piDeployment() as never,
          piSeams: {
            sessionDepsFor: (async () => {
              piSessions += 1;
              throw new Error("pi session must not start for a strict merge-only wake");
            }) as never,
          },
        },
        () => undefined
      );
      expect(tick).toBe("processed");
      expect(legacyCalls).toBe(1);
      expect(piSessions).toBe(0);
      // The fenced settlement released the first holder through the real
      // worker dispatch against PostgreSQL; the waiter can now be admitted
      // without operator action.
      expect(await store.strictSlots.getSlot("kirmanak", "demo", "main")).toBeUndefined();
      const admitted = await store.strictSlots.tryAdmit({
        owner: "kirmanak",
        repo: "demo",
        baseBranch: "main",
        prNumber: 101,
        headSha: "head-101",
        baseSha: "base-2",
        admittedAtMs: 4000,
        updatedAtMs: 4000,
      });
      expect(admitted).toBe(true);
      expect((await store.strictSlots.getSlot("kirmanak", "demo", "main"))?.prNumber).toBe(101);
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    }
  });
});
