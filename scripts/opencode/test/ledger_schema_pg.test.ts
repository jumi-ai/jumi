import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PgReviewJobStore, REQUIRED_LEDGER_TABLES } from "../src/review_jobs.ts";
import type { SqlClient } from "../src/sql_client.ts";
import { describePg, openTestSqlClient, pgDatabaseUrl } from "./pg.ts";

// Tables the migration creates that `assertLedgerSchema` deliberately does not
// require. This records today's startup behaviour; adding a table to either
// list is a visible decision, and any other new table fails the list test.
const OPTIONAL_LEDGER_TABLES = [
  "maintainer_waits",
  "pi_followup_abort_recoveries",
  "recovery_reopens",
  "recovery_suppressions",
  "runner_cooldowns",
] as const;

const REQUIRED_LEDGER_TABLE_SET = new Set<string>(REQUIRED_LEDGER_TABLES);
const OPTIONAL_LEDGER_TABLE_SET = new Set<string>(OPTIONAL_LEDGER_TABLES);

function asRows<T>(result: unknown): T[] {
  return Array.isArray(result) ? (result as T[]) : [];
}

function asText(value: unknown): string {
  return value == null ? "" : String(value);
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function databaseUrlFor(name: string): string {
  const url = new URL(pgDatabaseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

/**
 * Create uniquely named temporary databases on the test server and drop only
 * those, even when the test body throws. Setup and cleanup failures propagate.
 */
async function withTempLedgerDatabases<T>(labels: readonly string[], run: (urls: string[]) => Promise<T>): Promise<T> {
  const admin = openTestSqlClient();
  const token = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  const created: string[] = [];
  let result: T | undefined;
  let runError: unknown;
  let runFailed = false;
  try {
    for (const label of labels) {
      const name = `jumi_ledger_${label}_${token}`;
      await admin.unsafe(`CREATE DATABASE ${quoteIdentifier(name)}`);
      created.push(name);
    }
    result = await run(created.map((name) => databaseUrlFor(name)));
  } catch (err) {
    runFailed = true;
    runError = err;
  }
  const cleanupErrors: unknown[] = [];
  for (const name of created.reverse()) {
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)} WITH (FORCE)`);
    } catch (err) {
      cleanupErrors.push(err);
    }
  }
  try {
    await admin.close?.();
  } catch (err) {
    cleanupErrors.push(err);
  }
  if (cleanupErrors.length > 0) {
    if (runFailed) throw new AggregateError([runError, ...cleanupErrors], "ledger test and cleanup failed");
    throw cleanupErrors[0];
  }
  if (runFailed) throw runError;
  return result as T;
}

async function closeTempClients(...clients: readonly SqlClient[]): Promise<void> {
  const errors: unknown[] = [];
  for (const client of clients) {
    try {
      await client.close?.();
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "failed to close temporary ledger clients");
}

async function listLedgerTables(sql: SqlClient): Promise<string[]> {
  const rows = asRows<{ table_name: unknown }>(
    await sql.unsafe(
      `SELECT c.relname AS table_name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
       ORDER BY c.relname`
    )
  );
  return rows.map((row) => asText(row.table_name));
}

type SchemaObjectKind = "table" | "column" | "constraint" | "index";

interface SchemaObject {
  kind: SchemaObjectKind;
  qualifiedName: string;
  definition: string;
}

type LedgerSchema = Map<string, SchemaObject>;

async function snapshotLedgerSchema(sql: SqlClient): Promise<LedgerSchema> {
  const schema: LedgerSchema = new Map();
  for (const table of await listLedgerTables(sql)) {
    schema.set(`table:${table}`, {
      kind: "table",
      qualifiedName: `public.${table}`,
      definition: "",
    });
  }

  const columns = asRows<{
    table_name: unknown;
    column_name: unknown;
    data_type: unknown;
    nullability: unknown;
    column_default: unknown;
  }>(
    await sql.unsafe(
      `SELECT c.relname AS table_name,
              a.attname AS column_name,
              format_type(a.atttypid, a.atttypmod) AS data_type,
              CASE WHEN a.attnotnull THEN 'not null' ELSE 'nullable' END AS nullability,
              COALESCE(pg_get_expr(d.adbin, d.adrelid), '<no default>') AS column_default
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE n.nspname = 'public'
         AND c.relkind IN ('r', 'p')
         AND a.attnum > 0
         AND NOT a.attisdropped
       ORDER BY c.relname, a.attname`
    )
  );
  for (const row of columns) {
    const table = asText(row.table_name);
    const column = asText(row.column_name);
    schema.set(`column:${table}.${column}`, {
      kind: "column",
      qualifiedName: `public.${table}.${column}`,
      definition: `type=${asText(row.data_type)} nullability=${asText(row.nullability)} default=${asText(row.column_default)}`,
    });
  }

  // PostgreSQL 18+ catalogs NOT NULL constraints in pg_constraint with
  // generated names. Column nullability above already compares them, so omit
  // contype 'n' instead of comparing those generated names.
  const constraints = asRows<{
    table_name: unknown;
    constraint_name: unknown;
    definition: unknown;
  }>(
    await sql.unsafe(
      `SELECT c.relname AS table_name,
              con.conname AS constraint_name,
              pg_get_constraintdef(con.oid) AS definition
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relkind IN ('r', 'p')
         AND con.contype::text <> 'n'
       ORDER BY c.relname, con.conname`
    )
  );
  for (const row of constraints) {
    const table = asText(row.table_name);
    const constraint = asText(row.constraint_name);
    schema.set(`constraint:${table}.${constraint}`, {
      kind: "constraint",
      qualifiedName: `public.${table}.${constraint}`,
      definition: asText(row.definition),
    });
  }

  const indexes = asRows<{
    table_name: unknown;
    index_name: unknown;
    definition: unknown;
  }>(
    await sql.unsafe(
      `SELECT table_class.relname AS table_name,
              index_class.relname AS index_name,
              pg_get_indexdef(i.indexrelid) AS definition
       FROM pg_index i
       JOIN pg_class index_class ON index_class.oid = i.indexrelid
       JOIN pg_class table_class ON table_class.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = table_class.relnamespace
       WHERE n.nspname = 'public'
         AND table_class.relkind IN ('r', 'p')
       ORDER BY table_class.relname, index_class.relname`
    )
  );
  for (const row of indexes) {
    const table = asText(row.table_name);
    const index = asText(row.index_name);
    schema.set(`index:${table}.${index}`, {
      kind: "index",
      qualifiedName: `public.${table}.${index}`,
      definition: asText(row.definition),
    });
  }

  return schema;
}

function describeSchemaObject(object: SchemaObject): string {
  return object.definition
    ? `${object.kind} ${object.qualifiedName} (${object.definition})`
    : `${object.kind} ${object.qualifiedName}`;
}

function compareLedgerSchemas(reference: LedgerSchema, candidate: LedgerSchema): string[] {
  const differences: string[] = [];
  const keys = [...new Set([...reference.keys(), ...candidate.keys()])].sort();
  for (const key of keys) {
    const expected = reference.get(key);
    const actual = candidate.get(key);
    if (!expected && actual) {
      differences.push(`extra ${describeSchemaObject(actual)}`);
    } else if (expected && !actual) {
      differences.push(`missing ${describeSchemaObject(expected)}`);
    } else if (expected && actual && expected.definition !== actual.definition) {
      differences.push(
        `different ${expected.kind} ${expected.qualifiedName}: reference ${expected.definition}; actual ${actual.definition}`
      );
    }
  }
  return differences;
}

const SURVIVAL_REVIEW_JOB_KEY = "upgrade-survival-job";
const SURVIVAL_STRICT_SLOT = { owner: "acme", repo: "ledger", baseBranch: "main" } as const;

async function insertSurvivalRows(sql: SqlClient): Promise<void> {
  await sql.unsafe(
    `INSERT INTO review_jobs (
       job_key, owner, repo, pr_number, head_sha, delivery, state, attempt, kind, issue_number,
       payload, result_runner, result_json, recovery_outcome, rewake_requested, cancel_requested,
       reclaim_publish_failures, harness_mode, pi_profile, pi_role, pi_model, pi_funding_pool,
       pi_payer, pi_outcome, pi_tokens_input, pi_tokens_cache_read, pi_tokens_output,
       pi_tokens_cache_write, pi_tokens_reasoning, leased_started_at
     ) VALUES (
       $1, 'acme', 'ledger', 42, 'abc123', 'delivery-old', 'queued', 3, 'review', 7,
       '{"generation":7}'::jsonb, 'codex', '{"ok":true}'::jsonb, '{"note":"old"}'::jsonb, TRUE, FALSE,
       2, 'pi', 'default', 'review', 'model-old', 'pool-old',
       'payer-old', 'succeeded', 101, 202, 303,
       404, 505, '2026-01-02T03:04:05.000Z'::timestamptz
     )`,
    [SURVIVAL_REVIEW_JOB_KEY]
  );
  await sql.unsafe(
    `INSERT INTO strict_refresh_slots (
       owner, repo, base_branch, pr_number, head_sha, base_sha, admitted_at, updated_at,
       last_terminal_pr, last_terminal_head, last_terminal_base, last_terminal_reason,
       last_terminal_at, laps, pending_job, generation, phase, due_at, retry_marker,
       last_error, admit_next_deferred
     ) VALUES (
       $1, $2, $3, 42, 'abc123', 'base456',
       '2026-01-02T03:04:05.000Z'::timestamptz, '2026-01-02T03:04:06.000Z'::timestamptz,
       41, 'prevhead', 'prevbase', 'merged',
       '2026-01-01T00:00:00.000Z'::timestamptz, 2,
       '{"owner":"acme","repo":"ledger","issueNumber":7,"prNumber":42,"headSha":"abc123","baseSha":"base456","title":"t","body":"b","htmlUrl":"https://example.invalid/pr/42","issueUpdatedAt":"2026-01-01T00:00:00.000Z","defaultBranch":"main","cloneUrl":"https://example.invalid/repo.git"}'::jsonb,
       9, 'held', '2026-01-02T04:05:06.000Z'::timestamptz, 'retry-marker-old',
       'last-error-old', TRUE
     )`,
    [SURVIVAL_STRICT_SLOT.owner, SURVIVAL_STRICT_SLOT.repo, SURVIVAL_STRICT_SLOT.baseBranch]
  );
}

interface SurvivalColumns {
  reviewJob: readonly string[];
  strictSlot: readonly string[];
}

async function listTableColumns(sql: SqlClient, table: string): Promise<string[]> {
  const rows = asRows<{ column_name: unknown }>(
    await sql.unsafe(
      `SELECT a.attname AS column_name
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = $1
         AND c.relkind IN ('r', 'p')
         AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum`,
      [table]
    )
  );
  return rows.map((row) => asText(row.column_name));
}

async function captureSurvivalColumns(sql: SqlClient): Promise<SurvivalColumns> {
  return {
    reviewJob: await listTableColumns(sql, "review_jobs"),
    strictSlot: await listTableColumns(sql, "strict_refresh_slots"),
  };
}

function columnProjection(columns: readonly string[]): string {
  if (columns.length === 0) throw new Error("cannot compare a survival row without baseline columns");
  return columns.map(quoteIdentifier).join(", ");
}

async function readSurvivalRows(
  sql: SqlClient,
  columns: SurvivalColumns
): Promise<{ reviewJob: string; strictSlot: string }> {
  // Project only columns that existed before the upgrade. A correctly migrated
  // new column may appear on these rows; changed or dropped baseline columns
  // still fail the comparison.
  const review = asRows<{ row: unknown }>(
    await sql.unsafe(
      `SELECT to_jsonb(t)::text AS row
       FROM (SELECT ${columnProjection(columns.reviewJob)} FROM review_jobs WHERE job_key = $1) t`,
      [SURVIVAL_REVIEW_JOB_KEY]
    )
  );
  const slot = asRows<{ row: unknown }>(
    await sql.unsafe(
      `SELECT to_jsonb(t)::text AS row
       FROM (
         SELECT ${columnProjection(columns.strictSlot)}
         FROM strict_refresh_slots
         WHERE owner = $1 AND repo = $2 AND base_branch = $3
       ) t`,
      [SURVIVAL_STRICT_SLOT.owner, SURVIVAL_STRICT_SLOT.repo, SURVIVAL_STRICT_SLOT.baseBranch]
    )
  );
  if (review.length !== 1 || slot.length !== 1) {
    throw new Error(
      `expected one review_jobs row and one strict_refresh_slots row, found ${review.length} and ${slot.length}`
    );
  }
  return { reviewJob: asText(review[0]?.row), strictSlot: asText(slot[0]?.row) };
}

describePg("ledger schema migration", () => {
  test("upgrading a v13.0.5 ledger matches a fresh ledger and keeps its rows", async () => {
    const fixtureSql = await readFile(join(import.meta.dir, "fixtures", "ledger_v13_0_5.sql"), "utf8");
    await withTempLedgerDatabases(["old", "fresh"], async (urls) => {
      const [oldUrl, freshUrl] = urls;
      const oldSql = openTestSqlClient(oldUrl);
      const freshSql = openTestSqlClient(freshUrl);
      try {
        await oldSql.unsafe(fixtureSql);
        await insertSurvivalRows(oldSql);
        const baselineColumns = await captureSurvivalColumns(oldSql);
        const originalRows = await readSurvivalRows(oldSql, baselineColumns);

        const oldStore = new PgReviewJobStore(oldSql);
        await oldStore.migrate();
        const upgradedRows = await readSurvivalRows(oldSql, baselineColumns);
        expect(upgradedRows).toEqual(originalRows);
        const upgradedSchema = await snapshotLedgerSchema(oldSql);

        await oldStore.migrate();
        expect(await readSurvivalRows(oldSql, baselineColumns)).toEqual(originalRows);
        const rerunDifferences = compareLedgerSchemas(upgradedSchema, await snapshotLedgerSchema(oldSql));
        if (rerunDifferences.length > 0) {
          throw new Error(`re-running the migration changed the ledger schema:\n${rerunDifferences.join("\n")}`);
        }

        const freshSqlStore = new PgReviewJobStore(freshSql);
        await freshSqlStore.migrate();
        const freshSchema = await snapshotLedgerSchema(freshSql);
        const differences = compareLedgerSchemas(freshSchema, upgradedSchema);
        if (differences.length > 0) {
          throw new Error(`upgraded v13.0.5 ledger differs from a fresh ledger:\n${differences.join("\n")}`);
        }
      } finally {
        await closeTempClients(oldSql, freshSql);
      }
    });
  });

  test("every migrated ledger table is required or explicitly not required at startup", async () => {
    await withTempLedgerDatabases(["tables"], async (urls) => {
      const [tablesUrl] = urls;
      const sql = openTestSqlClient(tablesUrl);
      try {
        await new PgReviewJobStore(sql).migrate();
        const migratedTables = await listLedgerTables(sql);
        expect(migratedTables.length).toBeGreaterThan(0);
        const unclassified = migratedTables.filter(
          (table) => !REQUIRED_LEDGER_TABLE_SET.has(table) && !OPTIONAL_LEDGER_TABLE_SET.has(table)
        );
        if (unclassified.length > 0) {
          throw new Error(
            `ledger migration creates tables missing from REQUIRED_LEDGER_TABLES and the explicit not-required list: ${unclassified.sort().join(", ")}`
          );
        }
      } finally {
        await closeTempClients(sql);
      }
    });
  });
});
