# AGENTS.md

OpenCode and Claude Code load this file for sessions in this checkout, including Jumi's own implement and review runs. It is facts about this repository, not a second README. `README.md` is the human overview. `deploy/contract.md` is the GitOps runtime contract.

## Keep docs current

`AGENTS.md` is for agents in this checkout. `README.md` is the human overview. `deploy/contract.md` is the GitOps contract. Do not add a `CLAUDE.md`. OpenCode uses `AGENTS.md` and ignores `CLAUDE.md` when both exist.

If a change makes any command, path, pin, or rule in this file wrong, update `AGENTS.md` in that same change.

If a change adds or changes a user-visible contract, update `README.md` in that same change. That means pickup, artifacts, trailers, files a reviewed repository may commit (such as `REVIEW.md`), HTTP surfaces a human hits, and env a deployer sets. Do not leave it for a follow-up. Do not document unmerged work. Do not paste implementation notes, hostnames, or secrets into `README.md`. A private refactor, a dependency bump, or a test-only change does not need a README edit.

GitOps keys, ports, and probes belong in `deploy/contract.md` in that same change, with the semver bump that file already requires. Do not invent secret values.

Reviewers: a stale line here, or a README sentence this diff makes false or leaves missing for a user-visible contract, is a finding. Do not edit either file during review.

## Layout

Application code is `scripts/opencode` (TypeScript on Bun). Tests are `scripts/opencode/test`. One-shot Jobs run `bun run src/job.ts` with required `JUMI_JOB_ID` (`src/job.ts`, `src/job_requirements.ts`, `src/shutdown.ts` for abort-wait-release). `REVIEW.md` is this repository's review rules. `README.md` documents its heading syntax, and `review_md.test.ts` pins its shape. Tool pins are `.gitea/tool-versions.env` (`agy` version and SHA-512 live as `ARG`s in `Dockerfile`, not in that env file; `yq`/`uv` versions live there like helm/bun with per-arch SHA-256 checksums like codex so Renovate moves each version with both archive checksums). There is no Helm chart and no Compose file here. Cluster GitOps lives in another repository. Do not copy another deploy's hostnames, owner names, or secrets into this tree.

The worker image ships Temurin 21 (`JAVA_HOME=/opt/java/openjdk`, the default) and Temurin 25 at `/opt/java/temurin-25`, which Gradle toolchain and daemon-JVM auto-detection find under `/opt/java`. The reviewer image has no JVM. Do not add one. `type: agy` is refused unless `FORGE=github`. One-shot Jobs refuse xAI OAuth (chain, `independentReview`, or OpenCode `small_model`/`compaction` pinning `xai/*`); static keys such as `OPENCODE_API_KEY_FILE` keep working.

The `control` role (`JUMI_ROLE=control`, reviewer image, `bun run src/control.ts`) owns the Codex login: one replica, one retained volume (`/data`), no public ingress, no `DATABASE_URL`. It refreshes when remaining access-token life drops below a lifetime fraction, writes the rotated pair atomically and durably, and publishes a token-only Secret via plain HTTP. Control also owns the independent Sol Sign in with ChatGPT grant and browser/paste sign-in on its `:3010` listener (surfaced by the homelab board's Sol card); the verified grant lives at `CONTROL_SOL_GRANT_FILE` with a sibling `.host-id`, and only the bearer is published to `CONTROL_SOL_SECRET_NAME`. The old "one login per ordinal, never a copied auth.json" rule holds for Grok ordinals; for Codex and Sol on control deployments the only copies are the token-only Secrets, never the grants. `deploy/contract.md` lists control as its own image section; a new role/env/volume/port/command there is a major bump.

## Ledger schema

Only the router migrates (`PgReviewJobStore.migrate` under a Postgres advisory lock). Job-mode processes (`JUMI_JOB_MODE=1`, `openPgReviewJobStoreForJob`) never migrate; they check the schema with `assertLedgerSchema` and fail clearly when the router has not migrated yet. Schema changes stay compatible with the previous release, because a job can run on the old image for hours after a rollout.

## Verify

From `scripts/opencode`, after `bun install --frozen-lockfile`:

- `bun run ci` runs `biome check` (via `bun run lint`), `tsc --noEmit`, `bun run lint:repo`, `bun run knip`, and `bun test`. That is the `checks` job. It does not start Postgres.
- `bun run lint` prints only error-level diagnostics (`--diagnostic-level=error --max-diagnostics=none`) so a failing error is never hidden behind Biome's default 20-diagnostic cap; warnings and infos never fail the job. `bun run lint:all` checks the same paths with full output to see warnings locally.
- `bun run test:pg` runs every `test/*_pg.test.ts` file against Postgres (the queue, lease, and one-shot suite). It needs `JUMI_TEST_DATABASE_URL`. CI runs it only in `postgres-queue`. Do not treat `bun run ci` as proof that job passed. A Postgres-only suite belongs in a `*_pg.test.ts` file using the `describePg` helper from `test/pg.ts` (it fails instead of skipping when `JUMI_TEST_PG_REQUIRED=1`); the `pg_suite_guard` test in the `checks` job fails any other test file that reads `JUMI_TEST_DATABASE_URL`.
- `bun run lint:repo` runs shellcheck (`-S warning` on `scripts/opencode/entrypoint.sh`, `.gitea/scripts/*.sh`, `claude-plugins/claude-code-tracing/hooks/*.sh`), actionlint and zizmor (`--min-severity medium`) on `.github/workflows`, and ruff (`--select F,B`) on the Python under `scripts/opencode/src`. Pins live in `.gitea/tool-versions.env` (`ACTIONLINT_*`, `SHELLCHECK_*`, `ZIZMOR_VERSION`, `RUFF_VERSION`).
- The file-size ratchet (enforced by `test/file_size_ratchet.test.ts` in `bun run ci`) compares `src/**/*.ts` line counts against the target-branch base commit: it fails a new `src/**/*.ts` file over 2,000 lines and an existing file more than 50 lines past its base count; the failure names the file with its base and current counts and tells you to split it. There is no baseline file to regenerate — the base is `HEAD^1` in CI and the merge-base with the default branch's remote-tracking ref locally. Without a resolvable base the ordinary local check (`bun test`) skips with a notice while pre-push `verify:ratchet` errors so verification cannot pass without a real comparison; in CI an unresolvable base (or an unreadable baseline) fails the check.
- `bun run knip` (`knip.json`, `--include files,dependencies,exports,types`) must report 0 unused files, dependencies, exports and types. Entry points are `src/server.ts` (via `package.json`), `src/job.ts`, `src/control.ts`, `src/worker.ts`, `src/worker_server.ts`, `src/release.ts`, `src/nightly_release.ts`, `src/repo_lint.ts` (via `package.json`), `src/verify_ratchet.ts` (via `package.json`), `src/searxng_server.ts`, `src/*_probe.ts`, and `test/shutdown_signal_harness.ts`.

Biome is 2-space indent, double quotes, semicolons, line width 120. Do not reformat unrelated files.

Dockerfile or `.gitea/tool-versions.env` bumps are proved by the image jobs, not by `bun run ci`.

A new or removed required or gitops env key, required constraint, UID, probe, command, port, or image target, or a `BREAKING` marker, is a major bump of `deploy/contract.md`. A new optional env key, port, or volume is a minor bump. Do not invent secret values (webhook secrets, PEM keys, tokens).

## Implement

Read the parent-injected `JUMI_*.md` files. Do not inventory the repo first. Do not call the forge API or `tea`. Do not ask questions. Do not force-push. Do not open the pull request.

You may commit and push the task branch. Do not commit `JUMI_PR.md`, `JUMI_SKIP.md`, `JUMI_BLOCKED.md`, `JUMI_TASK.md`, or `JUMI_HANDOFF.md`. Change `REVIEW.md` only when the task names it: reviews read that file from the base branch the pull request targets, so an edit on your branch is reviewed under the base rules and cannot weaken the review of its own branch. When finished, write `JUMI_PR.md` at the repo root: what changed, why, and what you ran to verify. If there is nothing to change, write `JUMI_SKIP.md` with a short reason and do not commit it. Before finishing, write `JUMI_HANDOFF.md` at the repo root with notes for the next round (key files, verified commands, workarounds, what is left or risky); it is never committed.

Verify once at the end. For a TypeScript change, that is `bun run ci` in `scripts/opencode`. Run `bun run test:pg` only if you touched queue or lease SQL and Postgres is available.

Conflict jobs resolve only the paths listed in `JUMI_CONFLICT.md`. One adjacent file only if the resolution needs it. Do not rebase.

## Review

Do not run `bun install`, `bun run ci`, `bun run test:pg`, `helm upgrade`, or `kubectl apply`. The only file you write is `JUMI_REVIEW.md` at the repo root. Do not commit or push. Any other dirty file drops the review.

Do not comment on style, naming, or formatting.

Do not print forge tokens, webhook secrets, or `auth.json`. The child is not given them.
