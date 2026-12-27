import { expect, test } from "bun:test";
import { createBoardFetchHandler } from "../src/board.ts";
import { BOARD_DISMISS_PATH } from "../src/bulk_dismiss.ts";
import { PgReviewJobStore } from "../src/review_jobs.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

const EDGE_HEADERS = { "X-Forwarded-User": "operator" };

function dismissRequest(body: Record<string, unknown>): Request {
  return new Request(`https://board.test${BOARD_DISMISS_PATH}`, {
    method: "POST",
    headers: new Headers({ "Content-Type": "application/json", ...EDGE_HEADERS }),
    body: JSON.stringify(body),
  });
}

describePg("bulk dismissal conditional delete on postgres (#1526)", () => {
  test("snapshot deletes only exact reason/timestamp matches and reports refusals", async () => {
    const sql = openTestSqlClient(pgDatabaseUrl);
    try {
      const store = new PgReviewJobStore(sql);
      await store.migrate();
      await sql.unsafe(`TRUNCATE router_sits, review_jobs, review_kicks RESTART IDENTITY`);
      await store.sits.remember("kirmanak", "demo", 1, "not-labeled");
      await store.sits.remember("kirmanak", "demo", 2, "not-labeled");
      await store.sits.remember("kirmanak", "demo", 3, "not-labeled");
      const one = await store.sits.get("kirmanak", "demo", 1);
      const two = await store.sits.get("kirmanak", "demo", 2);
      const three = await store.sits.get("kirmanak", "demo", 3);
      expect(one && two && three).toBeTruthy();
      const snapshot = [
        { owner: "kirmanak", repo: "demo", number: 1, decidedAt: one!.decidedAt },
        { owner: "kirmanak", repo: "demo", number: 2, decidedAt: two!.decidedAt },
        { owner: "kirmanak", repo: "demo", number: 3, decidedAt: three!.decidedAt },
      ];
      // Change one row's timestamp and another row's reason after the snapshot.
      await Bun.sleep(2);
      await store.sits.remember("kirmanak", "demo", 2, "not-labeled");
      await store.sits.remember("kirmanak", "demo", 3, "no-closer");
      const handler = createBoardFetchHandler({ store, getGrantNotice: () => undefined, logger: () => {} });
      const res = await handler(
        dismissRequest({
          forge: "gitea",
          reason: "not-labeled",
          idempotencyKey: "pg-dismiss-1",
          items: snapshot,
        })
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.removed).toBe(1);
      expect(body.remaining).toBe(2);
      expect((body.refused as Array<Record<string, unknown>>)[0]).toMatchObject({
        number: 2,
        code: "changed",
      });
      expect(await store.sits.get("kirmanak", "demo", 1)).toBeUndefined();
      expect(await store.sits.get("kirmanak", "demo", 2)).toBeDefined();
      expect((await store.sits.get("kirmanak", "demo", 3))?.reason).toBe("no-closer");

      const exact = await store.sits.clearIfMatch(
        "kirmanak",
        "demo",
        2,
        "not-labeled",
        (await store.sits.get("kirmanak", "demo", 2))!.decidedAt
      );
      expect(exact).toBe(true);
      expect(await store.sits.get("kirmanak", "demo", 2)).toBeUndefined();
    } finally {
      await sql.close?.();
    }
  });
});
