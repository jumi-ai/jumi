-- Frozen ledger schema created by PgReviewJobStore.migrate() at git tag v13.0.5
-- (a706673). Used by test/ledger_schema_pg.test.ts as the pre-upgrade baseline:
-- the test applies this fixture, runs the current migration, and compares the
-- result with a fresh database created by the current migration. Do not edit
-- this file when the ledger changes; it is a historical baseline.

CREATE TABLE IF NOT EXISTS review_jobs (
  id BIGSERIAL PRIMARY KEY,
  job_key TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  delivery TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'leased', 'succeeded', 'skipped', 'failed', 'cancelled')),
  attempt INTEGER NOT NULL DEFAULT 0,
  leased_by TEXT,
  leased_until TIMESTAMPTZ,
  result_markdown TEXT,
  result_reason TEXT,
  error TEXT,
  pending_status_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  pr_updated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS review_jobs_inflight_job_key
  ON review_jobs (job_key)
  WHERE state IN ('queued', 'leased');

CREATE INDEX IF NOT EXISTS review_jobs_queued_created
  ON review_jobs (created_at, id)
  WHERE state = 'queued';

CREATE INDEX IF NOT EXISTS review_jobs_leased_until
  ON review_jobs (leased_until)
  WHERE state = 'leased';

ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pr_updated_at TIMESTAMPTZ;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'review';
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS issue_number INTEGER;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS payload JSONB;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS result_runner TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS result_json JSONB;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS recovery_outcome JSONB;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS rewake_requested BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS cancel_requested BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS reclaim_publish_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS harness_mode TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_profile TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_role TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_model TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_funding_pool TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_payer TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_outcome TEXT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_tokens_input BIGINT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_tokens_cache_read BIGINT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_tokens_output BIGINT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_tokens_cache_write BIGINT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS pi_tokens_reasoning BIGINT;
ALTER TABLE review_jobs ADD COLUMN IF NOT EXISTS leased_started_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS review_jobs_queued_kind_created
  ON review_jobs (kind, created_at, id)
  WHERE state = 'queued';

CREATE UNIQUE INDEX IF NOT EXISTS review_jobs_leased_worker_issue
  ON review_jobs (owner, repo, issue_number)
  WHERE state = 'leased' AND kind IN ('implement', 'follow-up', 'conflict') AND issue_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS review_jobs_delivery_job_key
  ON review_jobs (delivery, job_key);

CREATE TABLE IF NOT EXISTS issue_skip_latches (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  skip_reason TEXT,
  followup JSONB NOT NULL DEFAULT '{}'::jsonb,
  conflict JSONB NOT NULL DEFAULT '{}'::jsonb,
  ci JSONB NOT NULL DEFAULT '{}'::jsonb,
  stuck JSONB NOT NULL DEFAULT '{}'::jsonb,
  review_stuck JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, issue_number)
);

ALTER TABLE issue_skip_latches ADD COLUMN IF NOT EXISTS generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE issue_skip_latches ADD COLUMN IF NOT EXISTS skip_reason TEXT;
ALTER TABLE issue_skip_latches ADD COLUMN IF NOT EXISTS followup JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE issue_skip_latches ADD COLUMN IF NOT EXISTS conflict JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE issue_skip_latches ADD COLUMN IF NOT EXISTS ci JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE issue_skip_latches ADD COLUMN IF NOT EXISTS stuck JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE issue_skip_latches ADD COLUMN IF NOT EXISTS review_stuck JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS router_sits (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  reason TEXT NOT NULL,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, number)
);

CREATE TABLE IF NOT EXISTS closed_pulls (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  closed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, number)
);

CREATE TABLE IF NOT EXISTS maintainer_waits (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL DEFAULT '',
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, pr_number)
);

CREATE TABLE IF NOT EXISTS review_kicks (
  id BIGSERIAL PRIMARY KEY,
  idempotency_key TEXT,
  actor TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  commit TEXT NOT NULL,
  kick TEXT NOT NULL,
  result TEXT NOT NULL,
  terminal_job_id BIGINT,
  new_job_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS review_kicks_idempotency_key
  ON review_kicks (idempotency_key)
  WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';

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

CREATE TABLE IF NOT EXISTS pi_first_pr_publications (
  forge TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  job_id BIGINT NOT NULL,
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (forge, owner, repo, issue_number)
);

ALTER TABLE pr_publication_intents DROP CONSTRAINT IF EXISTS pr_publication_intents_status_check;
ALTER TABLE pr_publication_intents ADD CONSTRAINT pr_publication_intents_status_check CHECK (status IN ('pending', 'confirmed', 'failed', 'abandoned'));

CREATE TABLE IF NOT EXISTS jumi_run_usage (
  id BIGSERIAL PRIMARY KEY,
  job_id BIGINT NULL,
  job_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  runner TEXT NOT NULL,
  model TEXT NOT NULL,
  agent_instance TEXT NOT NULL,
  tokens_input BIGINT NOT NULL DEFAULT 0,
  tokens_cache_read BIGINT NOT NULL DEFAULT 0,
  tokens_output BIGINT NOT NULL DEFAULT 0,
  tokens_cache_write BIGINT NOT NULL DEFAULT 0,
  tokens_reasoning BIGINT NOT NULL DEFAULT 0,
  sessions BIGINT NOT NULL DEFAULT 0,
  exit_class TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL,
  duration_seconds DOUBLE PRECISION NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS jumi_run_usage_job_key
  ON jumi_run_usage (job_key);

CREATE INDEX IF NOT EXISTS jumi_run_usage_kind_exit
  ON jumi_run_usage (kind, exit_class);

ALTER TABLE jumi_run_usage ADD COLUMN IF NOT EXISTS clone_seconds DOUBLE PRECISION NULL;
ALTER TABLE jumi_run_usage ADD COLUMN IF NOT EXISTS build_seconds DOUBLE PRECISION NULL;
ALTER TABLE jumi_run_usage ADD COLUMN IF NOT EXISTS runner_outcome TEXT NOT NULL DEFAULT 'incomplete';
ALTER TABLE jumi_run_usage ADD COLUMN IF NOT EXISTS quota_reset_at TIMESTAMPTZ NULL;
ALTER TABLE jumi_run_usage ADD COLUMN IF NOT EXISTS attempt_id TEXT NULL;

CREATE INDEX IF NOT EXISTS jumi_run_usage_attempt
  ON jumi_run_usage (attempt_id);

CREATE TABLE IF NOT EXISTS jumi_review_suggestions (
  id BIGSERIAL PRIMARY KEY,
  runner TEXT NOT NULL,
  forge TEXT NOT NULL,
  posted INTEGER NOT NULL DEFAULT 0,
  dropped INTEGER NOT NULL DEFAULT 0,
  addressed INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS jumi_review_suggestions_runner_forge
  ON jumi_review_suggestions (runner, forge);

CREATE TABLE IF NOT EXISTS jumi_review_findings (
  id BIGSERIAL PRIMARY KEY,
  forge TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  severity TEXT NOT NULL,
  reviewer_runner TEXT NOT NULL,
  writer_runner TEXT NOT NULL DEFAULT '',
  review_round INTEGER NOT NULL DEFAULT 1,
  outcome TEXT NOT NULL,
  fingerprint TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  line INTEGER NOT NULL DEFAULT 0,
  worker_status TEXT NOT NULL DEFAULT '',
  worker_reason TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS jumi_review_findings_pr
  ON jumi_review_findings (owner, repo, pr_number);

CREATE INDEX IF NOT EXISTS jumi_review_findings_runner_severity_outcome
  ON jumi_review_findings (reviewer_runner, severity, outcome);

CREATE TABLE IF NOT EXISTS jumi_job_reclaims (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  leased_seconds DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS jumi_job_reclaims_kind_reason
  ON jumi_job_reclaims (kind, reason);

CREATE TABLE IF NOT EXISTS role_gates (
  role TEXT PRIMARY KEY,
  infra_consecutive INTEGER NOT NULL DEFAULT 0,
  infra_open_until TIMESTAMPTZ,
  quota_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS runner_cooldowns (
  role TEXT NOT NULL,
  runner TEXT NOT NULL,
  cooldown_until TIMESTAMPTZ NOT NULL,
  reason TEXT,
  source TEXT,
  fingerprint TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (role, runner)
);

ALTER TABLE runner_cooldowns ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE runner_cooldowns ADD COLUMN IF NOT EXISTS fingerprint TEXT;

CREATE TABLE IF NOT EXISTS issue_handoffs (
  forge TEXT NOT NULL DEFAULT 'gitea',
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (forge, owner, repo, issue_number)
);

CREATE TABLE IF NOT EXISTS review_handover_pending (
  review_job_id BIGINT PRIMARY KEY,
  published_status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS strict_refresh_slots (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  pr_number INTEGER,
  head_sha TEXT,
  base_sha TEXT,
  admitted_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ,
  last_terminal_pr INTEGER,
  last_terminal_head TEXT,
  last_terminal_base TEXT,
  last_terminal_reason TEXT,
  last_terminal_at TIMESTAMPTZ,
  laps INTEGER NOT NULL DEFAULT 0,
  pending_job JSONB,
  generation BIGINT NOT NULL DEFAULT 1,
  phase TEXT NOT NULL DEFAULT 'held',
  due_at TIMESTAMPTZ,
  retry_marker TEXT,
  last_error TEXT,
  admit_next_deferred BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (owner, repo, base_branch)
);

CREATE SEQUENCE IF NOT EXISTS strict_refresh_generation_seq;

ALTER TABLE strict_refresh_slots ADD COLUMN IF NOT EXISTS laps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE strict_refresh_slots ADD COLUMN IF NOT EXISTS pending_job JSONB;
ALTER TABLE strict_refresh_slots ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 1;
ALTER TABLE strict_refresh_slots ADD COLUMN IF NOT EXISTS phase TEXT NOT NULL DEFAULT 'held';
ALTER TABLE strict_refresh_slots ADD COLUMN IF NOT EXISTS due_at TIMESTAMPTZ;
ALTER TABLE strict_refresh_slots ADD COLUMN IF NOT EXISTS retry_marker TEXT;
ALTER TABLE strict_refresh_slots ADD COLUMN IF NOT EXISTS last_error TEXT;
ALTER TABLE strict_refresh_slots ADD COLUMN IF NOT EXISTS admit_next_deferred BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS pi_followup_abort_recoveries (
  source_job_id BIGINT PRIMARY KEY,
  owner TEXT NOT NULL DEFAULT '',
  repo TEXT NOT NULL DEFAULT '',
  pr_number INTEGER NOT NULL DEFAULT 0,
  head_sha TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  source_error TEXT NOT NULL DEFAULT '',
  issue_number INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'active',
  due_at_ms BIGINT NOT NULL DEFAULT 0,
  deferrals INTEGER NOT NULL DEFAULT 0,
  checks INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT,
  claimed_at_ms BIGINT,
  recovery_delivery TEXT,
  recovery_job_key TEXT,
  retired_reason TEXT,
  retired_at_ms BIGINT,
  head_settled BOOLEAN NOT NULL DEFAULT FALSE,
  sit_pending BOOLEAN NOT NULL DEFAULT FALSE,
  park_pending BOOLEAN NOT NULL DEFAULT FALSE,
  pending_transition TEXT,
  pending_next_at_ms BIGINT,
  pending_state TEXT,
  pending_head_settled BOOLEAN,
  created_at_ms BIGINT NOT NULL DEFAULT 0,
  updated_at_ms BIGINT NOT NULL DEFAULT 0
);

ALTER TABLE pi_followup_abort_recoveries ADD COLUMN IF NOT EXISTS head_settled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE pi_followup_abort_recoveries ADD COLUMN IF NOT EXISTS sit_pending BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE pi_followup_abort_recoveries ADD COLUMN IF NOT EXISTS park_pending BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE pi_followup_abort_recoveries ADD COLUMN IF NOT EXISTS pending_transition TEXT;
ALTER TABLE pi_followup_abort_recoveries ADD COLUMN IF NOT EXISTS pending_next_at_ms BIGINT;
ALTER TABLE pi_followup_abort_recoveries ADD COLUMN IF NOT EXISTS pending_state TEXT;
ALTER TABLE pi_followup_abort_recoveries ADD COLUMN IF NOT EXISTS pending_head_settled BOOLEAN;

CREATE INDEX IF NOT EXISTS pi_followup_abort_recoveries_due
  ON pi_followup_abort_recoveries (state, due_at_ms, source_job_id);

CREATE INDEX IF NOT EXISTS pi_followup_abort_recoveries_head
  ON pi_followup_abort_recoveries (owner, repo, pr_number, head_sha);

CREATE TABLE IF NOT EXISTS follow_up_wake_causes (
  id BIGSERIAL PRIMARY KEY,
  job_key TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  pr_number INTEGER NOT NULL DEFAULT 0,
  head_sha TEXT NOT NULL DEFAULT '',
  cause_id TEXT NOT NULL,
  delivery TEXT NOT NULL DEFAULT '',
  payload JSONB NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'promoted', 'parked')),
  park_reason TEXT,
  promoted_job_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at TIMESTAMPTZ,
  UNIQUE (job_key, cause_id)
);

CREATE INDEX IF NOT EXISTS follow_up_wake_causes_job_state
  ON follow_up_wake_causes (job_key, state, id);

CREATE INDEX IF NOT EXISTS follow_up_wake_causes_issue
  ON follow_up_wake_causes (owner, repo, issue_number, state, id);

CREATE TABLE IF NOT EXISTS automerge_reconcile (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  generation BIGINT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'exhausted')),
  retry_marker TEXT,
  next_attempt_at TIMESTAMPTZ,
  lease_token TEXT,
  leased_until TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, pr_number)
);

CREATE TABLE IF NOT EXISTS automerge_reconcile_cause (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  cause_id TEXT NOT NULL,
  admitted_generation BIGINT NOT NULL,
  seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, pr_number, cause_id)
);

CREATE SEQUENCE IF NOT EXISTS automerge_reconcile_generation_seq;

CREATE TABLE IF NOT EXISTS push_confirm (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  generation BIGINT NOT NULL,
  expected_sha TEXT NOT NULL,
  branch TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'exhausted')),
  retry_marker TEXT,
  next_attempt_at TIMESTAMPTZ,
  lease_token TEXT,
  leased_until TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, pr_number)
);

CREATE TABLE IF NOT EXISTS push_confirm_cause (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  cause_id TEXT NOT NULL,
  admitted_generation BIGINT NOT NULL,
  seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, pr_number, cause_id)
);

CREATE SEQUENCE IF NOT EXISTS push_confirm_generation_seq;

CREATE TABLE IF NOT EXISTS pi_pool_holds (
  pool_id TEXT PRIMARY KEY,
  held_until TIMESTAMPTZ NOT NULL,
  first_rejected_at TIMESTAMPTZ NOT NULL,
  failed_recoveries INTEGER NOT NULL DEFAULT 0,
  generation BIGINT NOT NULL DEFAULT 0,
  recovery_claim_id TEXT,
  recovery_claim_until TIMESTAMPTZ,
  recovery_claimed_at TIMESTAMPTZ,
  recovery_claim_owner TEXT,
  hold_cleared_at TIMESTAMPTZ,
  pre_recovery_held_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS failed_recoveries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 0;
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS recovery_claim_id TEXT;
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS recovery_claim_until TIMESTAMPTZ;
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS recovery_claimed_at TIMESTAMPTZ;
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS recovery_claim_owner TEXT;
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS hold_cleared_at TIMESTAMPTZ;
ALTER TABLE pi_pool_holds ADD COLUMN IF NOT EXISTS pre_recovery_held_until TIMESTAMPTZ;
ALTER TABLE pi_pool_holds ALTER COLUMN held_until SET NOT NULL;

CREATE TABLE IF NOT EXISTS recovery_suppressions (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, number)
);

CREATE TABLE IF NOT EXISTS recovery_reopens (
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  reopened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner, repo, number)
);
