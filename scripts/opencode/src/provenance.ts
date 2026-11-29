import { RUNNER_AUTH_API_KEY } from "./claude_credentials.ts";
import type { EngineResult } from "./engine.ts";
import { thrownChainIndex, thrownRunner } from "./engine.ts";
import type { ForgeKind } from "./forge.ts";
import {
  ABANDONED_STATUS_CONSTRAINT_SQL,
  asRows,
  chooseIntentForReview,
  filterStrandedNoPushIntents,
  HEAL_STRANDED_NO_PUSH_SQL,
  type IntentRow,
  intentTargetsReview,
  listLedgerStrandedNoPush,
  lookupFromIntent,
  mapIntentRow,
  mapProvenanceRow,
  mergeContributors,
  type NoPublishTerminalVerdict,
  normalizeRunnerStamp,
  type ProvenanceRow,
  parseContributorsJson,
  provenanceRunnerKey,
  unknownLookup,
} from "./provenance_intents.ts";
import { type NamedRunner, type RunnerStamp, runnerStamp } from "./runners.ts";
import type { SqlClient } from "./sql_client.ts";

export { mergeContributors, provenanceRunnerKey } from "./provenance_intents.ts";

type ProvenanceStatus = "known" | "unknown" | "pending" | "failed";
type IntentStatus = "pending" | "confirmed" | "failed" | "abandoned";

interface ProvenanceContributors {
  contributors: RunnerStamp[];
  publisher?: RunnerStamp | null;
}

export interface ProvenanceRecord extends ProvenanceContributors {
  id: number;
  forge: string;
  owner: string;
  repo: string;
  prNumber: number;
  branch: string;
  headSha: string;
  status: "known";
  jobId: number;
  jobKey: string;
  delivery: string;
  jobKind: string;
  createdAt: number;
  updatedAt: number;
}

export interface IntentRecord extends ProvenanceContributors {
  id: number;
  forge: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber: number;
  branch: string;
  jobId: number;
  jobKey: string;
  jobKind: string;
  delivery: string;
  status: IntentStatus;
  headSha: string;
  error?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface EnsureIntentInput {
  forge: string;
  owner: string;
  repo: string;
  issueNumber: number;
  prNumber?: number;
  branch?: string;
  jobId: number;
  jobKey: string;
  jobKind: string;
  delivery: string;
}

export interface ConfirmPublicationInput {
  forge: string;
  owner: string;
  repo: string;
  prNumber: number;
  branch: string;
  headSha: string;
  contributors: RunnerStamp[];
  publisher?: RunnerStamp | null;
  jobId: number;
  jobKey: string;
  delivery: string;
  jobKind: string;
  issueNumber?: number;
}

export interface ProvenanceLookup {
  status: ProvenanceStatus;
  forge: string;
  owner: string;
  repo: string;
  prNumber: number;
  branch: string;
  headSha: string;
  contributors: RunnerStamp[];
  publisher?: RunnerStamp | null;
  jobId?: number | null;
  jobKey?: string | null;
  jobKind?: string | null;
}

export const PROVENANCE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pr_writer_provenance (
  id BIGSERIAL PRIMARY KEY,
  forge TEXT NOT NULL DEFAULT 'gitea',
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  branch TEXT NOT NULL DEFAULT '',
  head_sha TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'known' CHECK (status IN ('known', 'pending', 'failed')),
  contributors JSONB NOT NULL DEFAULT '[]',
  publisher JSONB,
  job_id BIGINT NOT NULL,
  job_key TEXT NOT NULL,
  delivery TEXT NOT NULL DEFAULT '',
  job_kind TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS pr_writer_provenance_head_unique
  ON pr_writer_provenance (forge, owner, repo, head_sha);

CREATE INDEX IF NOT EXISTS pr_writer_provenance_pr_idx
  ON pr_writer_provenance (owner, repo, pr_number);

CREATE TABLE IF NOT EXISTS pr_publication_intents (
  id BIGSERIAL PRIMARY KEY,
  forge TEXT NOT NULL DEFAULT 'gitea',
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  pr_number INTEGER NOT NULL DEFAULT 0,
  branch TEXT NOT NULL DEFAULT '',
  job_id BIGINT NOT NULL,
  job_key TEXT NOT NULL,
  job_kind TEXT NOT NULL,
  delivery TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'failed', 'abandoned')),
  contributors JSONB NOT NULL DEFAULT '[]',
  publisher JSONB,
  head_sha TEXT NOT NULL DEFAULT '',
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS pr_publication_intents_job_unique
  ON pr_publication_intents (job_id);

CREATE INDEX IF NOT EXISTS pr_publication_intents_pr_idx
  ON pr_publication_intents (owner, repo, pr_number);

CREATE INDEX IF NOT EXISTS pr_publication_intents_branch_idx
  ON pr_publication_intents (owner, repo, branch);
`;

function sameContributor(left: RunnerStamp, right: RunnerStamp): boolean {
  return (
    provenanceRunnerKey(normalizeRunnerStamp(left) ?? left) ===
    provenanceRunnerKey(normalizeRunnerStamp(right) ?? right)
  );
}

function runnerStampsFromChain(chain: readonly NamedRunner[], uptoIndex?: number): RunnerStamp[] {
  const end = uptoIndex == null ? chain.length - 1 : Math.min(uptoIndex, chain.length - 1);
  const out: RunnerStamp[] = [];
  for (let i = 0; i <= end; i++) {
    const entry = chain[i];
    if (!entry) continue;
    out.push(runnerStamp(entry));
  }
  return out;
}

function chainIndexForRunner(chain: readonly NamedRunner[], runner: RunnerStamp): number | undefined {
  const normalized = normalizeRunnerStamp(runner);
  if (!normalized) return undefined;
  const want = provenanceRunnerKey(normalized);
  for (let i = 0; i < chain.length; i++) {
    const entry = chain[i];
    if (!entry) continue;
    if (provenanceRunnerKey(runnerStamp(entry)) === want) return i;
  }
  return undefined;
}

/** Conservative per-job collector: every code-writing runner that ran, plus the actual publisher. */
export class ProvenanceCollector {
  private contributors: RunnerStamp[] = [];
  private publisher: RunnerStamp | undefined;

  constructor(private readonly chain?: readonly NamedRunner[]) {}

  noteRunner(runner: RunnerStamp | undefined, chainIndex?: number): void {
    if (!runner) return;
    const normalized = normalizeRunnerStamp(runner);
    if (!normalized) return;
    let toAdd: RunnerStamp[];
    if (this.chain && this.chain.length > 0) {
      let idx = chainIndex;
      if (idx == null) idx = chainIndexForRunner(this.chain, normalized);
      if (idx != null && idx >= 0) {
        toAdd = runnerStampsFromChain(this.chain, idx);
      } else {
        toAdd = [normalized];
      }
    } else {
      toAdd = [normalized];
    }
    this.contributors = mergeContributors(this.contributors, toAdd);
    this.publisher = normalized;
  }

  /**
   * Merge an explicit narrowed writer set (clean quota/auth hops excluded).
   * Used when the engine chain could verify the worktree state; otherwise the
   * conservative `noteRunner` expansion applies and ambiguity fails closed.
   */
  noteContributors(contributors: readonly RunnerStamp[], publisher?: RunnerStamp | null): void {
    if (contributors.length > 0) {
      this.contributors = mergeContributors(this.contributors, [...contributors]);
    }
    if (publisher) {
      const normalized = normalizeRunnerStamp(publisher);
      if (normalized) this.publisher = normalized;
    } else if (contributors.length > 0) {
      const last = normalizeRunnerStamp(contributors[contributors.length - 1]!);
      if (last) this.publisher = last;
    }
  }

  noteResult(
    result: EngineResult,
    fallback?: { type?: string; model: string; variant?: string; effort?: string }
  ): void {
    if (result.contributors && result.contributors.length > 0) {
      const publisher = result.runner ?? (fallback ? runnerStamp(fallback) : undefined);
      this.noteContributors(result.contributors, publisher ?? null);
      // The narrowed list already names the publisher; keep the stamp exact.
      if (result.runner) {
        const normalized = normalizeRunnerStamp(result.runner);
        if (normalized) this.publisher = normalized;
      } else if (fallback) {
        const normalized = normalizeRunnerStamp(runnerStamp(fallback));
        if (normalized) this.publisher = normalized;
      }
      return;
    }
    const runner = result.runner ?? (fallback ? runnerStamp(fallback) : undefined);
    this.noteRunner(runner, result.chainIndex);
  }

  noteError(err: unknown): void {
    const narrowed = (err as { contributors?: unknown } | null | undefined)?.contributors;
    if (Array.isArray(narrowed) && narrowed.length > 0) {
      const stamps: RunnerStamp[] = [];
      for (const entry of narrowed) {
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as { type?: unknown; model?: unknown; variant?: unknown; effort?: unknown; auth?: unknown };
        if (typeof rec.type !== "string" || typeof rec.model !== "string") continue;
        const normalized = normalizeRunnerStamp({
          type: rec.type,
          model: rec.model,
          ...(typeof rec.variant === "string" ? { variant: rec.variant } : {}),
          ...(typeof rec.effort === "string" ? { effort: rec.effort } : {}),
          ...(rec.auth === RUNNER_AUTH_API_KEY ? { auth: rec.auth } : {}),
        });
        if (normalized) stamps.push(normalized);
      }
      if (stamps.length > 0) {
        this.noteContributors(stamps, thrownRunner(err) ?? null);
        return;
      }
    }
    this.noteRunner(thrownRunner(err), thrownChainIndex(err));
  }

  getContributors(): RunnerStamp[] {
    return [...this.contributors];
  }

  getPublisher(): RunnerStamp | undefined {
    return this.publisher ? { ...this.publisher } : undefined;
  }

  isEmpty(): boolean {
    return this.contributors.length === 0;
  }
}

export function normalizeForge(value: string | ForgeKind | undefined): string {
  if (value === "github") return "github";
  return "gitea";
}

function normalizeHead(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

export interface ProvenanceStore {
  migrate(): Promise<void>;
  ensureIntent(input: EnsureIntentInput): Promise<IntentRecord>;
  setIntentTarget(jobId: number, target: { prNumber?: number; branch?: string }): Promise<void>;
  noteIntentRunners(jobId: number, contributors: RunnerStamp[], publisher?: RunnerStamp | null): Promise<void>;
  markIntentFailed(jobId: number, error: string, headSha?: string): Promise<void>;
  /**
   * Settle a `pending` intent whose job ended without publishing (skipped,
   * no-changes, up-to-date, cancelled). The ledger still shows the job ran
   * and published nothing; the intent stops blocking review. Only
   * `pending` transitions; `confirmed`/`failed`/`abandoned` are kept.
   */
  markIntentAbandoned(jobId: number, detail?: string): Promise<void>;
  confirmPublication(input: ConfirmPublicationInput): Promise<ProvenanceRecord>;
  getIntent(jobId: number): Promise<IntentRecord | undefined>;
  getByHead(forge: string, owner: string, repo: string, headSha: string): Promise<ProvenanceRecord | undefined>;
  listByPr(forge: string, owner: string, repo: string, prNumber: number): Promise<ProvenanceRecord[]>;
  lookupByHead(forge: string, owner: string, repo: string, headSha: string): Promise<ProvenanceLookup>;
  lookupForReview(
    input: {
      forge: string;
      owner: string;
      repo: string;
      prNumber: number;
      headSha: string;
      branch?: string;
    },
    opts?: {
      /**
       * Lookup-time healing for intents stranded by pre-upgrade jobs that
       * ended without a push. Return true only when the job is known to
       * have ended without publishing; leased/reclaimable jobs, crashes
       * around push, and unknown jobs keep failing closed. When omitted,
       * every `pending`/`failed` intent blocks as before (plus the Pg
       * store's own `review_jobs` join below).
       */
      isNoPublishTerminal?: NoPublishTerminalVerdict;
      /**
       * Lookup-time fallback for pre-fix merge-only pushes that landed
       * without confirming: return true only when the job is known to
       * have ended with a push (`succeeded` with no ledger reason).
       * A merge-only-like `pending` intent (no runners recorded) with a
       * succeeded push and a known writer for the PR resolves as `known`
       * with the PR's earlier contributors and no new author. Live,
       * failed, and unknown jobs keep failing closed.
       */
      isSucceededPush?: NoPublishTerminalVerdict;
    }
  ): Promise<ProvenanceLookup>;
}

export class MemoryProvenanceStore implements ProvenanceStore {
  private nextProvenanceId = 1;
  private nextIntentId = 1;
  private readonly provenance = new Map<string, ProvenanceRecord>();
  private readonly intents = new Map<number, IntentRecord>();

  async migrate(): Promise<void> {}

  private headKey(forge: string, owner: string, repo: string, headSha: string): string {
    return `${forge}|${owner}|${repo}|${normalizeHead(headSha)}`;
  }

  async ensureIntent(input: EnsureIntentInput): Promise<IntentRecord> {
    const existing = this.intents.get(input.jobId);
    if (existing) return { ...existing, contributors: [...existing.contributors] };
    const now = Date.now();
    const record: IntentRecord = {
      id: this.nextIntentId++,
      forge: normalizeForge(input.forge),
      owner: input.owner,
      repo: input.repo,
      issueNumber: input.issueNumber,
      prNumber: input.prNumber ?? 0,
      branch: input.branch ?? "",
      jobId: input.jobId,
      jobKey: input.jobKey,
      jobKind: input.jobKind,
      delivery: input.delivery,
      status: "pending",
      contributors: [],
      publisher: null,
      headSha: "",
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.intents.set(input.jobId, record);
    return { ...record, contributors: [] };
  }

  async setIntentTarget(jobId: number, target: { prNumber?: number; branch?: string }): Promise<void> {
    const intent = this.intents.get(jobId);
    if (!intent) return;
    if (target.prNumber != null) intent.prNumber = target.prNumber;
    if (target.branch != null) intent.branch = target.branch;
    intent.updatedAt = Date.now();
  }

  async noteIntentRunners(jobId: number, contributors: RunnerStamp[], publisher?: RunnerStamp | null): Promise<void> {
    const intent = this.intents.get(jobId);
    if (!intent) return;
    intent.contributors = mergeContributors(intent.contributors, contributors);
    if (publisher) intent.publisher = normalizeRunnerStamp(publisher) ?? intent.publisher;
    intent.updatedAt = Date.now();
  }

  async markIntentFailed(jobId: number, error: string, headSha?: string): Promise<void> {
    const intent = this.intents.get(jobId);
    if (!intent) return;
    if (intent.status !== "pending") return;
    intent.status = "failed";
    intent.error = error.slice(0, 2000);
    if (headSha) intent.headSha = normalizeHead(headSha);
    intent.updatedAt = Date.now();
  }

  async markIntentAbandoned(jobId: number, detail?: string): Promise<void> {
    const intent = this.intents.get(jobId);
    if (!intent) return;
    if (intent.status !== "pending") return;
    intent.status = "abandoned";
    if (detail) intent.error = detail.slice(0, 2000);
    intent.updatedAt = Date.now();
  }

  async confirmPublication(input: ConfirmPublicationInput): Promise<ProvenanceRecord> {
    const forge = normalizeForge(input.forge);
    const head = normalizeHead(input.headSha);
    if (!head) throw new Error("confirmPublication requires headSha");
    const now = Date.now();
    let previous: RunnerStamp[] = [];
    for (const row of this.provenance.values()) {
      if (
        row.forge === forge &&
        row.owner === input.owner &&
        row.repo === input.repo &&
        row.prNumber === input.prNumber
      ) {
        previous = mergeContributors(previous, row.contributors);
      }
    }
    const merged = mergeContributors(previous, input.contributors);
    const publisher = input.publisher ?? null;
    const key = this.headKey(forge, input.owner, input.repo, head);
    const existing = this.provenance.get(key);
    if (existing) {
      existing.contributors = mergeContributors(existing.contributors, merged);
      if (!existing.publisher && publisher) existing.publisher = publisher;
      existing.updatedAt = now;
      const intent = this.intents.get(input.jobId);
      if (intent && intent.status === "pending") {
        intent.status = "confirmed";
        intent.headSha = head;
        intent.prNumber = input.prNumber;
        intent.branch = input.branch;
        intent.contributors = mergeContributors(intent.contributors, merged);
        if (publisher && !intent.publisher) intent.publisher = publisher;
        intent.updatedAt = now;
      }
      return { ...existing, contributors: [...existing.contributors] };
    }
    const record: ProvenanceRecord = {
      id: this.nextProvenanceId++,
      forge,
      owner: input.owner,
      repo: input.repo,
      prNumber: input.prNumber,
      branch: input.branch,
      headSha: head,
      status: "known",
      contributors: merged,
      publisher,
      jobId: input.jobId,
      jobKey: input.jobKey,
      delivery: input.delivery,
      jobKind: input.jobKind,
      createdAt: now,
      updatedAt: now,
    };
    this.provenance.set(key, record);
    const intent = this.intents.get(input.jobId);
    if (intent && intent.status === "pending") {
      intent.status = "confirmed";
      intent.headSha = head;
      intent.prNumber = input.prNumber;
      intent.branch = input.branch;
      intent.contributors = mergeContributors(intent.contributors, merged);
      if (publisher && !intent.publisher) intent.publisher = publisher;
      intent.updatedAt = now;
    }
    return { ...record, contributors: [...record.contributors] };
  }

  async getIntent(jobId: number): Promise<IntentRecord | undefined> {
    const intent = this.intents.get(jobId);
    return intent ? { ...intent, contributors: [...intent.contributors] } : undefined;
  }

  async getByHead(forge: string, owner: string, repo: string, headSha: string): Promise<ProvenanceRecord | undefined> {
    const row = this.provenance.get(this.headKey(normalizeForge(forge), owner, repo, normalizeHead(headSha)));
    return row ? { ...row, contributors: [...row.contributors] } : undefined;
  }

  async listByPr(forge: string, owner: string, repo: string, prNumber: number): Promise<ProvenanceRecord[]> {
    const norm = normalizeForge(forge);
    return [...this.provenance.values()]
      .filter((row) => row.forge === norm && row.owner === owner && row.repo === repo && row.prNumber === prNumber)
      .sort((a, b) => a.id - b.id)
      .map((row) => ({ ...row, contributors: [...row.contributors] }));
  }

  async lookupByHead(forge: string, owner: string, repo: string, headSha: string): Promise<ProvenanceLookup> {
    const norm = normalizeForge(forge);
    const head = normalizeHead(headSha);
    const row = await this.getByHead(norm, owner, repo, head);
    if (row) {
      return {
        status: "known",
        forge: row.forge,
        owner: row.owner,
        repo: row.repo,
        prNumber: row.prNumber,
        branch: row.branch,
        headSha: row.headSha,
        contributors: [...row.contributors],
        publisher: row.publisher,
        jobId: row.jobId,
        jobKey: row.jobKey,
        jobKind: row.jobKind,
      };
    }
    return unknownLookup({ forge: norm, owner, repo, prNumber: 0, branch: "", headSha: head });
  }

  async lookupForReview(
    input: {
      forge: string;
      owner: string;
      repo: string;
      prNumber: number;
      headSha: string;
      branch?: string;
    },
    opts?: {
      isNoPublishTerminal?: NoPublishTerminalVerdict;
      isSucceededPush?: NoPublishTerminalVerdict;
    }
  ): Promise<ProvenanceLookup> {
    const norm = normalizeForge(input.forge);
    const head = normalizeHead(input.headSha);
    const branch = input.branch ?? "";
    const known = await this.getByHead(norm, input.owner, input.repo, head);
    if (known) {
      return {
        status: "known",
        forge: known.forge,
        owner: known.owner,
        repo: known.repo,
        prNumber: known.prNumber,
        branch: known.branch,
        headSha: known.headSha,
        contributors: [...known.contributors],
        publisher: known.publisher,
        jobId: known.jobId,
        jobKey: known.jobKey,
        jobKind: known.jobKind,
      };
    }
    const synthesizePushAsKnown = async (chosen: IntentRecord): Promise<ProvenanceLookup | undefined> => {
      // Pre-fix merge-only pushes landed without confirming: the intent
      // stays `pending` with no runners and the new head has no writer
      // row. A git-only merge adds no model author, so the head carries
      // the PR's earlier contributors with no new publisher.
      if (chosen.status !== "pending") return undefined;
      if (chosen.contributors.length !== 0 || chosen.publisher != null) return undefined;
      if (!opts?.isSucceededPush) return undefined;
      let push = false;
      try {
        push = await opts.isSucceededPush(chosen.jobId);
      } catch {
        return undefined;
      }
      if (!push) return undefined;
      let merged: import("./runners.ts").RunnerStamp[] = [];
      for (const row of this.provenance.values()) {
        if (
          row.forge === norm &&
          row.owner === input.owner &&
          row.repo === input.repo &&
          row.prNumber === input.prNumber
        ) {
          merged = mergeContributors(merged, row.contributors);
        }
      }
      if (merged.length === 0) return undefined;
      return {
        status: "known",
        forge: norm,
        owner: input.owner,
        repo: input.repo,
        prNumber: input.prNumber,
        branch,
        headSha: head,
        contributors: merged,
        publisher: null,
        jobId: chosen.jobId,
        jobKey: chosen.jobKey,
        jobKind: chosen.jobKind,
      };
    };
    const candidates = [...this.intents.values()]
      .filter((intent) => intent.status === "pending" || intent.status === "failed")
      .filter((intent) => intentTargetsReview(intent, input.owner, input.repo, input.prNumber, branch))
      .sort((a, b) => a.id - b.id);
    // Stranded no-push pendings never block: only intents whose job may
    // still publish (live/failed-unknown) fail closed. `failed` intents
    // always block: a real publication failure must not become unknown.
    if (opts?.isNoPublishTerminal) {
      const live = await filterStrandedNoPushIntents(candidates, opts.isNoPublishTerminal);
      const chosen = chooseIntentForReview(live, input.owner, input.repo, input.prNumber, branch);
      if (chosen && (chosen.status === "pending" || chosen.status === "failed")) {
        const synthesized = await synthesizePushAsKnown(chosen);
        if (synthesized) return synthesized;
        return lookupFromIntent(chosen, chosen.status, head, input.prNumber, branch);
      }
      return unknownLookup({
        forge: norm,
        owner: input.owner,
        repo: input.repo,
        prNumber: input.prNumber,
        branch,
        headSha: head,
      });
    }
    const chosen = chooseIntentForReview(candidates, input.owner, input.repo, input.prNumber, branch);
    if (chosen && (chosen.status === "pending" || chosen.status === "failed")) {
      const synthesized = await synthesizePushAsKnown(chosen);
      if (synthesized) return synthesized;
      return lookupFromIntent(chosen, chosen.status, head, input.prNumber, branch);
    }
    return unknownLookup({
      forge: norm,
      owner: input.owner,
      repo: input.repo,
      prNumber: input.prNumber,
      branch,
      headSha: head,
    });
  }
}

export class PgProvenanceStore implements ProvenanceStore {
  constructor(private readonly sql: SqlClient) {}

  async migrate(): Promise<void> {
    await this.sql.unsafe(PROVENANCE_SCHEMA_SQL);
    // Upgrade pre-abandoned deployments: the original CHECK rejected
    // `abandoned`, so allow it, then settle stranded no-push pendings.
    try {
      await this.sql.unsafe(ABANDONED_STATUS_CONSTRAINT_SQL.drop);
    } catch {
      // Best-effort: a missing table or insufficient privilege leaves the
      // base schema above; lookups still ignore `abandoned` rows.
    }
    try {
      await this.sql.unsafe(ABANDONED_STATUS_CONSTRAINT_SQL.add);
    } catch {
      // Already constrained (concurrent migrate) or table missing.
    }
    await this.healStrandedNoPushIntents().catch(() => undefined);
  }

  /**
   * One-time healing for intents stranded by pre-upgrade jobs that ended
   * without publishing. Only `pending` intents whose ledger row proves no
   * publication become `abandoned`: `skipped`/`cancelled`, `succeeded`
   * with a no-push reason (`up-to-date`/`stuck`/`no-changes`), and legacy
   * `succeeded` rows with no reason when the intent recorded no runners
   * and the PR has no known writer at all. Pushed heads (runners noted,
   * or a writer already recorded for the PR) stay `pending` (fail closed)
   * rather than erase a pushed writer. Leased/queued (may still push),
   * `failed` (recoverable), and missing rows stay `pending` and keep
   * failing closed. Guarded on a missing `review_jobs` table (standalone
   * provenance tests) so migrate stays green.
   */
  private async healStrandedNoPushIntents(): Promise<void> {
    await this.sql.unsafe(HEAL_STRANDED_NO_PUSH_SQL);
  }

  async ensureIntent(input: EnsureIntentInput): Promise<IntentRecord> {
    const rows = asRows<IntentRow>(
      await this.sql.unsafe(
        `INSERT INTO pr_publication_intents (
           forge, owner, repo, issue_number, pr_number, branch, job_id, job_key, job_kind, delivery, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending')
         ON CONFLICT (job_id) DO NOTHING
         RETURNING *`,
        [
          normalizeForge(input.forge),
          input.owner,
          input.repo,
          input.issueNumber,
          input.prNumber ?? 0,
          input.branch ?? "",
          input.jobId,
          input.jobKey,
          input.jobKind,
          input.delivery,
        ]
      )
    );
    if (rows[0]) return mapIntentRow(rows[0]);
    const existing = await this.getIntent(input.jobId);
    if (!existing) throw new Error(`failed to ensure publication intent for job ${input.jobId}`);
    return existing;
  }

  async setIntentTarget(jobId: number, target: { prNumber?: number; branch?: string }): Promise<void> {
    const sets: string[] = ["updated_at = NOW()"];
    const params: unknown[] = [jobId];
    if (target.prNumber != null) {
      params.push(target.prNumber);
      sets.push(`pr_number = $${params.length}`);
    }
    if (target.branch != null) {
      params.push(target.branch);
      sets.push(`branch = $${params.length}`);
    }
    if (sets.length <= 1) return;
    await this.sql.unsafe(`UPDATE pr_publication_intents SET ${sets.join(", ")} WHERE job_id = $1`, params);
  }

  async noteIntentRunners(jobId: number, contributors: RunnerStamp[], publisher?: RunnerStamp | null): Promise<void> {
    const current = await this.getIntent(jobId);
    if (!current) return;
    const merged = mergeContributors(current.contributors, contributors);
    const nextPublisher = publisher ? (normalizeRunnerStamp(publisher) ?? current.publisher) : current.publisher;
    await this.sql.unsafe(
      `UPDATE pr_publication_intents
       SET contributors = $2::jsonb, publisher = $3::jsonb, updated_at = NOW()
       WHERE job_id = $1`,
      [jobId, JSON.stringify(merged), nextPublisher ? JSON.stringify(nextPublisher) : null]
    );
  }

  async markIntentFailed(jobId: number, error: string, headSha?: string): Promise<void> {
    if (headSha) {
      await this.sql.unsafe(
        `UPDATE pr_publication_intents
         SET status = 'failed', error = $2, head_sha = $3, updated_at = NOW()
         WHERE job_id = $1 AND status = 'pending'`,
        [jobId, error.slice(0, 2000), normalizeHead(headSha)]
      );
    } else {
      await this.sql.unsafe(
        `UPDATE pr_publication_intents
         SET status = 'failed', error = $2, updated_at = NOW()
         WHERE job_id = $1 AND status = 'pending'`,
        [jobId, error.slice(0, 2000)]
      );
    }
  }

  async markIntentAbandoned(jobId: number, detail?: string): Promise<void> {
    await this.sql.unsafe(
      `UPDATE pr_publication_intents
       SET status = 'abandoned', error = COALESCE($2, error), updated_at = NOW()
       WHERE job_id = $1 AND status = 'pending'`,
      [jobId, detail ? detail.slice(0, 2000) : null]
    );
  }

  async confirmPublication(input: ConfirmPublicationInput): Promise<ProvenanceRecord> {
    const forge = normalizeForge(input.forge);
    const head = normalizeHead(input.headSha);
    if (!head) throw new Error("confirmPublication requires headSha");
    return this.sql.begin(async (tx) => {
      const prior = asRows<{ contributors: unknown }>(
        await tx.unsafe(
          `SELECT contributors FROM pr_writer_provenance
           WHERE forge = $1 AND owner = $2 AND repo = $3 AND pr_number = $4`,
          [forge, input.owner, input.repo, input.prNumber]
        )
      );
      let previous: RunnerStamp[] = [];
      for (const row of prior) previous = mergeContributors(previous, parseContributorsJson(row.contributors));
      const merged = mergeContributors(previous, input.contributors);
      const publisher = input.publisher ?? null;
      const existing = asRows<ProvenanceRow>(
        await tx.unsafe(
          `SELECT * FROM pr_writer_provenance WHERE forge = $1 AND owner = $2 AND repo = $3 AND head_sha = $4`,
          [forge, input.owner, input.repo, head]
        )
      );
      if (existing[0]) {
        const current = mapProvenanceRow(existing[0]);
        const nextContributors = mergeContributors(current.contributors, merged);
        const nextPublisher = current.publisher ?? publisher;
        await tx.unsafe(
          `UPDATE pr_writer_provenance
           SET contributors = $5::jsonb, publisher = $6::jsonb, updated_at = NOW()
           WHERE forge = $1 AND owner = $2 AND repo = $3 AND head_sha = $4`,
          [
            forge,
            input.owner,
            input.repo,
            head,
            JSON.stringify(nextContributors),
            nextPublisher ? JSON.stringify(nextPublisher) : null,
          ]
        );
        const refreshed = asRows<ProvenanceRow>(
          await tx.unsafe(
            `SELECT * FROM pr_writer_provenance WHERE forge = $1 AND owner = $2 AND repo = $3 AND head_sha = $4`,
            [forge, input.owner, input.repo, head]
          )
        );
        const row = refreshed[0] ? mapProvenanceRow(refreshed[0]) : current;
        await tx.unsafe(
          `UPDATE pr_publication_intents
           SET status = 'confirmed', head_sha = $2, pr_number = $3, branch = $4,
               contributors = $5::jsonb, publisher = $6::jsonb, updated_at = NOW()
           WHERE job_id = $1 AND status = 'pending'`,
          [
            input.jobId,
            head,
            input.prNumber,
            input.branch,
            JSON.stringify(mergeContributors(row.contributors, merged)),
            (row.publisher ?? publisher) ? JSON.stringify(row.publisher ?? publisher) : null,
          ]
        );
        return row;
      }
      const inserted = asRows<ProvenanceRow>(
        await tx.unsafe(
          `INSERT INTO pr_writer_provenance (
             forge, owner, repo, pr_number, branch, head_sha, status,
             contributors, publisher, job_id, job_key, delivery, job_kind
           ) VALUES ($1, $2, $3, $4, $5, $6, 'known', $7::jsonb, $8::jsonb, $9, $10, $11, $12)
           ON CONFLICT (forge, owner, repo, head_sha) DO NOTHING
           RETURNING *`,
          [
            forge,
            input.owner,
            input.repo,
            input.prNumber,
            input.branch,
            head,
            JSON.stringify(merged),
            publisher ? JSON.stringify(publisher) : null,
            input.jobId,
            input.jobKey,
            input.delivery,
            input.jobKind,
          ]
        )
      );
      let row = inserted[0] ? mapProvenanceRow(inserted[0]) : undefined;
      if (!row) {
        const raced = asRows<ProvenanceRow>(
          await tx.unsafe(
            `SELECT * FROM pr_writer_provenance WHERE forge = $1 AND owner = $2 AND repo = $3 AND head_sha = $4`,
            [forge, input.owner, input.repo, head]
          )
        );
        if (!raced[0]) throw new Error("failed to confirm publication");
        const current = mapProvenanceRow(raced[0]);
        const nextContributors = mergeContributors(current.contributors, merged);
        const nextPublisher = current.publisher ?? publisher;
        await tx.unsafe(
          `UPDATE pr_writer_provenance
           SET contributors = $5::jsonb, publisher = $6::jsonb, updated_at = NOW()
           WHERE forge = $1 AND owner = $2 AND repo = $3 AND head_sha = $4`,
          [
            forge,
            input.owner,
            input.repo,
            head,
            JSON.stringify(nextContributors),
            nextPublisher ? JSON.stringify(nextPublisher) : null,
          ]
        );
        const refreshed = asRows<ProvenanceRow>(
          await tx.unsafe(
            `SELECT * FROM pr_writer_provenance WHERE forge = $1 AND owner = $2 AND repo = $3 AND head_sha = $4`,
            [forge, input.owner, input.repo, head]
          )
        );
        row = refreshed[0] ? mapProvenanceRow(refreshed[0]) : current;
      }
      await tx.unsafe(
        `UPDATE pr_publication_intents
         SET status = 'confirmed', head_sha = $2, pr_number = $3, branch = $4,
             contributors = $5::jsonb, publisher = $6::jsonb, updated_at = NOW()
         WHERE job_id = $1 AND status = 'pending'`,
        [
          input.jobId,
          head,
          input.prNumber,
          input.branch,
          JSON.stringify(merged),
          publisher ? JSON.stringify(publisher) : null,
        ]
      );
      return row;
    });
  }

  async getIntent(jobId: number): Promise<IntentRecord | undefined> {
    const rows = asRows<IntentRow>(
      await this.sql.unsafe(`SELECT * FROM pr_publication_intents WHERE job_id = $1`, [jobId])
    );
    return rows[0] ? mapIntentRow(rows[0]) : undefined;
  }

  async getByHead(forge: string, owner: string, repo: string, headSha: string): Promise<ProvenanceRecord | undefined> {
    const rows = asRows<ProvenanceRow>(
      await this.sql.unsafe(
        `SELECT * FROM pr_writer_provenance WHERE forge = $1 AND owner = $2 AND repo = $3 AND head_sha = $4`,
        [normalizeForge(forge), owner, repo, normalizeHead(headSha)]
      )
    );
    return rows[0] ? mapProvenanceRow(rows[0]) : undefined;
  }

  async listByPr(forge: string, owner: string, repo: string, prNumber: number): Promise<ProvenanceRecord[]> {
    const rows = asRows<ProvenanceRow>(
      await this.sql.unsafe(
        `SELECT * FROM pr_writer_provenance
         WHERE forge = $1 AND owner = $2 AND repo = $3 AND pr_number = $4 ORDER BY id ASC`,
        [normalizeForge(forge), owner, repo, prNumber]
      )
    );
    return rows.map(mapProvenanceRow);
  }

  async lookupByHead(forge: string, owner: string, repo: string, headSha: string): Promise<ProvenanceLookup> {
    const norm = normalizeForge(forge);
    const head = normalizeHead(headSha);
    const row = await this.getByHead(norm, owner, repo, head);
    if (row) {
      return {
        status: "known",
        forge: row.forge,
        owner: row.owner,
        repo: row.repo,
        prNumber: row.prNumber,
        branch: row.branch,
        headSha: row.headSha,
        contributors: row.contributors,
        publisher: row.publisher,
        jobId: row.jobId,
        jobKey: row.jobKey,
        jobKind: row.jobKind,
      };
    }
    return unknownLookup({ forge: norm, owner, repo, prNumber: 0, branch: "", headSha: head });
  }

  async lookupForReview(
    input: {
      forge: string;
      owner: string;
      repo: string;
      prNumber: number;
      headSha: string;
      branch?: string;
    },
    opts?: {
      isNoPublishTerminal?: NoPublishTerminalVerdict;
      isSucceededPush?: NoPublishTerminalVerdict;
    }
  ): Promise<ProvenanceLookup> {
    const norm = normalizeForge(input.forge);
    const head = normalizeHead(input.headSha);
    const branch = input.branch ?? "";
    const known = await this.getByHead(norm, input.owner, input.repo, head);
    if (known) {
      return {
        status: "known",
        forge: known.forge,
        owner: known.owner,
        repo: known.repo,
        prNumber: known.prNumber,
        branch: known.branch,
        headSha: known.headSha,
        contributors: known.contributors,
        publisher: known.publisher,
        jobId: known.jobId,
        jobKey: known.jobKey,
        jobKind: known.jobKind,
      };
    }
    const intents = asRows<IntentRow>(
      await this.sql.unsafe(
        `SELECT * FROM pr_publication_intents
         WHERE owner = $1 AND repo = $2 AND status IN ('pending', 'failed')
         ORDER BY id ASC`,
        [input.owner, input.repo]
      )
    );
    let candidates = intents.map(mapIntentRow);
    // Lookup-time healing for stranded pre-upgrade pendings: ignore a
    // `pending` intent whose job is known to have ended without a
    // publication. `failed` always blocks. An explicit caller override
    // wins; otherwise consult the ledger when it exists.
    const strandedNoPush = new Set<number>();
    if (opts?.isNoPublishTerminal) {
      for (const intent of candidates) {
        if (intent.status !== "pending") continue;
        try {
          if (await opts.isNoPublishTerminal(intent.jobId)) strandedNoPush.add(intent.jobId);
        } catch {
          // Fail closed: an unreadable verdict keeps the intent blocking.
        }
      }
    } else {
      for (const id of await listLedgerStrandedNoPush(this.sql, input.owner, input.repo)) strandedNoPush.add(id);
    }
    if (strandedNoPush.size > 0) {
      candidates = candidates.filter((intent) => intent.status !== "pending" || !strandedNoPush.has(intent.jobId));
    }
    const chosen = chooseIntentForReview(candidates, input.owner, input.repo, input.prNumber, branch);
    if (chosen && (chosen.status === "pending" || chosen.status === "failed")) {
      // Pre-fix merge-only pushes landed without confirming: the intent
      // stays `pending` with no runners and the new head has no writer
      // row. A git-only merge adds no model author, so the head carries
      // the PR's earlier contributors with no new publisher. Only
      // merge-only-like intents (no runners recorded) whose ledger row
      // proves a push (`succeeded` with no reason) synthesize; live,
      // failed, no-push, and runner-noted pushes keep failing closed.
      if (chosen.status === "pending" && chosen.contributors.length === 0 && chosen.publisher == null) {
        let push = false;
        if (opts?.isSucceededPush) {
          try {
            push = await opts.isSucceededPush(chosen.jobId);
          } catch {
            push = false;
          }
        } else {
          try {
            const ledger = asRows<{ state: unknown; result_reason: unknown }>(
              await this.sql.unsafe(`SELECT state, result_reason FROM review_jobs WHERE id = $1`, [chosen.jobId])
            );
            const state = ledger[0] ? String(ledger[0].state ?? "") : "";
            const reason = ledger[0]?.result_reason == null ? "" : String(ledger[0]?.result_reason ?? "");
            push = state === "succeeded" && reason === "";
          } catch {
            push = false;
          }
        }
        if (push) {
          try {
            const prior = asRows<{ contributors: unknown }>(
              await this.sql.unsafe(
                `SELECT contributors FROM pr_writer_provenance WHERE forge = $1 AND owner = $2 AND repo = $3 AND pr_number = $4`,
                [norm, input.owner, input.repo, input.prNumber]
              )
            );
            let merged: import("./runners.ts").RunnerStamp[] = [];
            for (const row of prior) merged = mergeContributors(merged, parseContributorsJson(row.contributors));
            if (merged.length > 0) {
              return {
                status: "known",
                forge: norm,
                owner: input.owner,
                repo: input.repo,
                prNumber: input.prNumber,
                branch,
                headSha: head,
                contributors: merged,
                publisher: null,
                jobId: chosen.jobId,
                jobKey: chosen.jobKey,
                jobKind: chosen.jobKind,
              };
            }
          } catch {
            // Fail closed to the pending intent below.
          }
        }
      }
      return lookupFromIntent(chosen, chosen.status, head, input.prNumber, branch);
    }
    return unknownLookup({
      forge: norm,
      owner: input.owner,
      repo: input.repo,
      prNumber: input.prNumber,
      branch,
      headSha: head,
    });
  }
}
