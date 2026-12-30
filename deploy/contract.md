# Deploy contract

GitOps runtime contract for `jumi-reviewer`, `jumi-worker`, `control` (reviewer image, `JUMI_ROLE=control`), and one-shot Jobs. Not the application API.

This file is the semver source of truth. A release's bump is the strongest change of any commit since the last `vX.Y.Z` tag: unchanged → patch, new optional GitOps (env/port/volume) → minor, required GitOps change (new or removed required or gitops env, required constraint, UID, probe, command, port, or image target), or a `BREAKING` heading/marker → major. Per-commit diffs decide, never a single base-to-target diff, and workflow-touching commits count because their code ships with the next releasable target. Candidates carry a describe-style build identifier (`<base>-<n>-g<sha>`), never a version reservation. Reviewer, worker, control, and one-shot Jobs share one version. Adding the one-shot `bun run src/job.ts` command, its required `JUMI_JOB_ID` row id, and its xAI OAuth runner constraint is a major bump; refusing Antigravity (`type: agy`) runners in one-shot Jobs is a major bump.

Env headings: `required env` fails process start when unset. `gitops env` must be set by GitOps/chart, but process start tolerates unset (local/dev only, or a `FORGE` that does not use the key). `optional env` has a default. CI checks these headings against the loaders (`requireEnv` / `requirePem` → required env; the same call reached only under `FORGE=github` → gitops env; any other read → gitops or optional env). The scanner resolves constant env names and constant maps (`GITHUB_ENV.appId`), reads the shared `loadForgeBind` for both images, treats both `if (forge === "github") { … }` and `forge === "github" ? … : …` as forge-conditional (braces, colons, and quotes inside strings, comments, and regexes do not move those ranges), and fails the check on any unlisted key. A name handed to `requireEnv` / `requirePem` that is neither a literal nor a constant fails the check as well, instead of being skipped: a variable cannot hide behind an identifier or a computed key. Required constraints (heading `required constraints`, not env keys) fail process start when violated. Adding or removing one is a required GitOps change, so a later removal is a major bump.

Notes (not keys): `JUMI_ROLE` is required (`router`, `engine`, or `control`; unset, empty, or unknown fails process start). `GITEA_WEBHOOK_SECRET` / `GITHUB_WEBHOOK_SECRET` is not required when `JUMI_ROLE=engine`, and is not required for one-shot Jobs (which serve no HTTP). Reviewer `DATABASE_URL` is required: router and engine fail process start without it. Control reads `DATABASE_URL` only when dispatch is enabled for either role (`CONTROL_DISPATCH_ENGINE` / `CONTROL_DISPATCH_WORKER`); then it is required and the process fails without it, opening job-mode (no migrate, fail clearly when the router has not migrated yet). With dispatch off control stays diskless apart from the Codex grant: it owns the Codex login, refreshes the grant, and publishes a token-only Secret; the router stays diskless and holds no Codex credentials. Worker `DATABASE_URL` is gitops env: the chart must set it (the worker then leases jobs from the shared ledger); without it the worker still starts for local/dev with an in-process queue and no ledger tick, and logs `ledger=none`. Do not 202 org-hook jobs into that RAM queue. `FORGE` is optional (`gitea` or `github`; unset or empty = gitea). With `FORGE=github` the GitHub keys under `gitops env` fail process start when unset (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` as PEM, `FORGE_URL`, `GITHUB_ALLOWED_ORGS`, and `GITHUB_WEBHOOK_SECRET` outside `JUMI_ROLE=engine`); with `FORGE` unset, empty, or `gitea` they are never read and the `GITEA_*` keys apply instead. `GITHUB_APP_INSTALLATION_ID` and `GITHUB_ALLOWED_REPOS` stay optional under either forge. `GITEA_URL` / `GITEA_BOT_TOKEN` / `GITEA_WEBHOOK_SECRET` stay required env because `FORGE` defaults to gitea. `JUMI_SECRETS_FILE` is written by the image entrypoint (tmpfs, 0600, unlinked on read), not by GitOps; it is listed only because the loaders read it. Router is the org-hook mailbox (assign/comment/CI/push write the shared ledger; worker HTTP is unused for correctness). Worker `workflow_job` wake uses the existing webhook port/secret (no new env). `OPENCODE_WELLKNOWN_URL=disabled` turns well-known off (no seed, no fetch); unset or empty disables well-known too, same as `disabled`; other non-URL values fail closed. `JUMI_SEARXNG_URL` is an optional `http(s)` base URL of a deployer-run SearXNG instance (unset or blank keeps native search; any other non-`http(s)` value fails process start naming the variable): with it every runner searches through one MCP `searxng` server, Codex runs `web_search="disabled"` and OpenCode `websearch` is denied, and results on the forge host are dropped. `JUMI_RUNNERS_FILE` may name `type: claude` runners (`model`, optional `effort` — one of `low`, `medium`, `high`, `xhigh`, `max`, since claude only *warns* about a level it does not know and then runs at the default; anything else fails process start; spawn `--setting-sources user,project` and command-line `--settings '{"switchModelsOnFlag":false,"alwaysThinkingEnabled":true}'` on every Claude inference spawn — legacy, Pi helper, and probes — so a safety-flagged request ends as a failed attempt instead of switching to an older Claude model and thinking stays on for Opus 5.6, whose thinking is always on; `MAX_THINKING_TOKENS` is dropped from every Claude child env). Unset still synthesizes an OpenCode-only chain from `OPENCODE_*`. Do not bake Claude model ids into the image. `CLAUDE_CODE_OAUTH_TOKEN` stays in the parent env, not this file. `JUMI_RUNNERS_FILE` may also name `type: agy` runners (official Antigravity CLI `agy -p`; `model`, optional `effort`) only when `FORGE=github` (the isolated GitHub factory). With `FORGE` unset, empty, or `gitea`, a runners file that names `type: agy` (in the chain or only under `runners`) fails process start with `AntigravityRefusedError` (`Antigravity refused unless FORGE=github`). The default synthesized chain never selects it. Do not bake `agy` model ids into the image. `agy` auth is the operator's own login under `$HOME/.gemini/antigravity-cli/` (inside `/data`); keep that tree on the retained auth volume like `$HOME/.claude`, one login per ordinal, never a shared or CI-minted token. Every `agy` spawn merges `read_url(<GIT_AUTH_HOST>)` into that directory's `settings.json` `permissions.deny` and does not spawn if the rule cannot be installed. OpenCode provider auth stays at `$HOME/.local/share/opencode/auth.json`; the xAI refresh grant is owned by the long-lived process, which refreshes it there at job start and hands the child a credential that cannot refresh. That file must be durable: when the path is a symlink onto a Retain volume, Jumi follows it and writes the Retain file, so init may keep recreating the symlink but must not point it at ephemeral storage. One grant per ordinal; never copy one ordinal's auth file onto another. `JUMI_RUNNERS_FILE` may also name `type: codex` runners (official Codex CLI `codex exec`; `model`, `effort` defaulting to `high`, `ultra` refused). Unset still synthesizes an OpenCode-only chain; pinning the Codex binary does not insert `codex` into either factory. Auth is the operator's ChatGPT login under `$HOME/.codex` on the retained auth volume, one login per ordinal, never a copied `auth.json`. When `CODEX_AUTH_FILE` names a published token-only file, every Codex spawn (including resume) symlinks `$HOME/.codex/auth.json` at it first: `$HOME/.codex` stays writable for sessions and sqlite and only the file is read-only, Codex re-reads that path after a 401 so a rotated token reaches a running job, the token's `exp` must cover the run budget plus the 5-minute refresh skew plus clock margin (missing, malformed, expired, too short, or carrying a refresh token fails as auth so the chain hops), and a refresh token in the published file is never run. Do not require or inject an API key. Claude Phoenix tracing needs no new key: it reuses `PHOENIX_OTLP_ENDPOINT` (in-cluster base URL; the parent strips the `/v1/traces` path the OpenCode exporter wants) and `AGENT_INSTANCE` as the Phoenix project, and the hook plugin is vendored in the image. `JUMI_RUNNERS_FILE` may set top-level `selection` to `ordered` (default when absent) or `random-start` on reviewer and worker alike; any other value fails process start. Unset keeps ordered starts and synthesized `OPENCODE_*` behavior. A non-empty runner chain is authoritative even when cooldowns reduce it to one entry: each entry keeps its own name, type, model, effort/variant, and credential, and `OPENCODE_FALLBACK_MODEL` / `OPENCODE_FALLBACK_VARIANT` apply only when no non-empty chain is supplied.
`MAX_API_KEY_USD_PER_MONTH` is an optional positive number (decimals allowed; unset or empty means no cap; any other invalid value fails process start) capping one deployment's estimated monthly spend on legacy `type: claude` runners with `auth: api-key`, across reviews and worker jobs together, per UTC calendar month. Subscriptions, Pi routes, and eval budgets are not covered. The value is based on Claude Code's `total_cost_usd` session estimate, not the bill, so actual billed spend can pass the cap. Each API-key run's assumed cost is stored on its `jumi_model_runs` row in the run's UTC start month: at start it is the highest cost reported for a single API-key run so far, or $10 when no positive reported cost exists. A run whose child process never started releases the assumed cost; a started run that reports a missing, zero, or malformed cost keeps the assumed amount, and a reported cost or session id is stored even when the run throws or is aborted (a session id without a cost keeps the assumed amount so a later cumulative report can replace it). The one exception is a legacy `type: claude` `auth: api-key` run (even when the cap is unset; no historical backfill): its estimate defaults to $0 only when the child exits on its own with status 1, Jumi classifies the exit as credit exhaustion, and the stream confirms a zero-cost refusal — an assistant with `error: "billing_error"` and `is_api_error_message: true`, followed by a single final `result` with `is_error: true`, `terminal_reason: "api_error"`, the credit phrase, numeric zero `total_cost_usd`, explicit numeric zeros for all four usage counts in both events, empty `modelUsage`, and empty `model_usage_since_last_result` when present, with no tokens in earlier or repeated assistant events, no cache reads or writes, no thinking or side-model usage, and no conflicting evidence; text or a quota classification alone is insufficient. A confirmed zero releases only that start's estimate, keeping any session id, earlier charges, pending estimates, and the prior cumulative baseline (including on a resumed invocation such as verify repair); a positive reported cost still takes precedence, and a later positive cumulative report still replaces covered estimates once and charges only the increase. A resumed session reports cumulative spend, so only the increase over previously reported spend included in that total counts, any assumed costs the total covers are replaced exactly once, and an increase that cannot be split across months is charged to the reporting run's start month. At or above the cap no new API-key run starts (runs in progress finish and may pass the cap), rested API-key runners are skipped in favour of the next allowed runner, and when no runner remains the job waits with the shared `waiting on a limit` reason until the first of the next UTC month or until a reported cost or released estimate brings the month total from at or over the cap to under it, spending no attempt. The deadline is the earliest return of any runner in the active repository-allowed chain, including runners skipped at selection, counting each runner's latest blocking window (subscription rest, this UTC month boundary, and its current cooldown for the role); a skipped runner already back makes the job due at the next poll without starting a model, and a woken job that is still blocked re-parks for the next deadline. That recovery wakes every job waiting on a subscription or API-key limit, whichever limit its wait stored, including a recovery that lands while the job is being parked; a woken job that still finds no usable runner re-parks without spending an attempt or quota-retry budget and stays parked until its deadline or the next recovery, and later costs that stay under the cap do not wake it again. Waits on `MAX_MODEL_RUNS_PER_24H` are not woken by either recovery. The board runner state and `/metrics` (`jumi_api_key_spend_usd`, `jumi_api_key_spend_cap_usd`, `jumi_api_key_resting`) show the month's spend, cap, and rest state.
`MAX_MODEL_RUNS_PER_24H` is an optional positive integer (unset or empty means no limit; any other invalid value fails process start) capping model runner starts across all repositories and job kinds in a rolling 24 hours. One run is one model runner start: a legacy spawn (including a hop, a retry or a recovery round) or one Pi route attempt; a repair turn inside the same Pi session is not a new run, and a failed run counts. Each run is recorded in Postgres (`jumi_model_runs`) before it starts, so a pod that dies mid-run leaves it counted. The first model run of a lease atomically checks the window and records the run; later runs in the same lease record without rechecking, so the total can overshoot the limit by what running jobs still need. A job that needs no model (a skip, a clean merge, a strict refresh without conflicts) is never held. A refused job goes back to `queued` with its attempt count, retry budgets, conflict rounds, runner choice and wake causes intact, a `limit-wait:` marker (elapsed-time budgets pause during the wait) and a not-before time when enough runs leave the window; cancel and supersede still win and a repeated webhook does not shorten the wait. With a limit set a failed record blocks the run and takes the existing infra retry; with no limit set a failed record never blocks a run. The board shows the wait as `waiting on a limit` with the limit name, and `/metrics` exports `jumi_model_runs_window`, `jumi_model_runs_limit` (0 when unset) and `jumi_model_runs_limit_waiting`.
`MAX_OPEN_PRS_PER_REPO` and `MAX_NEW_ISSUES_PER_DAY` are optional non-negative integers (unset or empty means no ceiling; any other invalid value fails process start) that cap first issue implementations per repository, as a ceiling over the repository's `.jumi.yml` `max_open_prs` / `max_new_issues_per_day` (the lower of the two applies; `0` starts no new issues). Both count per repository and apply only to the first implementation of an issue on Gitea and GitHub, legacy and Pi: reviews, follow-ups, conflicts, and work on an existing pull request continue, and the checks for dependencies, an existing pull request and unfinished publication still run first and take no place. Open pull requests are read fresh from the forge at admission (open pull requests authored by Jumi's account, drafts included) plus fresh implementations that hold a place without a pull request yet, including one being published; a place is given up when its pull request opens or the job ends without one and is never counted twice. New issues are first implementations that started a model in the last rolling 24 hours, counted from the `jumi_model_runs` records, with a fresh job holding a place before its first model run counted as one pending start (once per job, never twice with its later first run); a restart of the same issue counts again while a hop, a retry of the same job, or publishing already finished work does not. Checking and taking a place is one atomic step per repository; a retry reuses its job's place, the first model start takes no place when another limit blocks it, and a later run keeps a place already held. An incomplete or unreadable open-pull count follows the existing failure path for that read and is never treated as zero. A held issue stays queued with its attempt count intact and the shared `waiting on a limit` reason; removing the label or assignee still cancels it. It wakes on a closed or merged Jumi pull request on that repository, an implementation ending there without a pull request, when an earlier start leaves the 24-hour window (the admission then re-reads any required PR count; no timer reads the forge), or when a changed limit `.jumi.yml` push or deployment restart changes a value; each wake rechecks both limits and uses the existing worker queue order. A held issue is never in `needs_kick`.
`MAX_QUOTA_PERCENT_5H` and `MAX_QUOTA_PERCENT_WEEKLY` are optional integers 1–100 (unset or empty means no limit for that window; any other invalid value fails process start) for the legacy `claude` subscription runner and legacy `codex` runner only (not Pi routes, API-key runners, or OpenCode Go). The newest reading per subscription account and window, with its reset and observation time, is stored in Postgres (`runner_quota_readings`) and shared across reviews, worker jobs, and every runner name on that account; an older reading never replaces a newer one and an API-key run never updates it. At or above its limit with the reset still ahead, the account starts no fresh run; a successful run does not clear the rest, only the reset or a newer reading below the limit does. Real continuation of the same session is allowed while a hop to a resting account is refused or skipped; with every runner unavailable, a resting one is never started and the job parks with the shared `waiting on a limit` marker until the earliest return of any runner in the active repository-allowed chain (including runners skipped at selection) is back, spending no attempt and no quota-retry budget; the deadline counts each runner's latest blocking window (subscription rest, the UTC month boundary for capped keys, and current cooldowns for the role), a skipped runner already back makes the job due at the next poll without starting a model, and a woken job that is still blocked re-parks for the next deadline. A newer reading that ends any subscription rest wakes every job waiting on a subscription or API-key limit, whichever limit its wait stored, including a reading that lands while the job is being parked; a woken job that still finds no usable runner re-parks the same way. Missing, unreadable, or expired samples change nothing and log once per run. The board runner state reports each account's percentage per window, reset, and resting flag; `/metrics` exports `jumi_runner_quota_used_percent`, `jumi_runner_quota_limit_percent`, `jumi_runner_quota_reset_seconds`, `jumi_runner_quota_resting`, and `jumi_runner_quota_rest_until_seconds`.

## GitOps

`JUMI_HARNESS_MODE` is deployment-only (`legacy` or `pi`) for reviewer, worker, and one-shot Jobs. Unset or empty is `legacy`; any other value fails process start. The two factories are independent deployments of the same release: never infer the mode from forge, never allow a repository override, and never change live config. `legacy` follows the existing runner dispatch with unchanged catalogs and no Pi import, initialization, or credentials; `pi` runs reviews and the three worker intents through the existing Pi sessions on the wired Go route (preserved Spark plus opt-in Flash `opencode-go/deepseek-v4.1-flash`, free Ember `opencode-go/muse-ember-1.1-free`, and paid Ember `opencode-go/muse-ember-1.1`, each at `max` for public GitHub deployments only; paid Ember shares `go-pool` with Flash and Spark, so paid Go quota exhaustion can suppress both), the opt-in Grok SuperGrok route (`Pi/Grok-4.7-high`, public scope only), the opt-in Sol plan route (`Pi/Sol-6.2-high`, public scope by default with a private opt-in), and the opt-in Claude subscription route (`pi-claude-opus-subscription`), keeping leases, role policy, the required verdict contract, retries, quota holds, push, and publication as in legacy — except GitHub Pi first-PR implement publication, which records a durable publication record before pushing its verified result (bound to the issue, original task, generation, job, branch, verified SHA, intended base, PR inputs, verification note, closing policy and actual writers) and lets a retry, lease reclaim or same-generation redelivery resume only publication from that record, after revalidating the current lease in the original generation, owner policy, the unchanged open issue and pickup label, native blockers, the default branch, the exact branch SHA and a complete all-state pull history; cancel/relabel cannot adopt, replace or publish and preserves the original record for manual reconciliation, at most one create request is ever claimed, `create-claimed` and `created` are never erased or demoted, and an uncertain create stops visibly for manual reconciliation instead of adopting a pull or posting again (legacy, Gitea, follow-up and conflict publication unchanged). A Pi failure never starts a legacy process.

`JUMI_PI_ALLOWED_ROUTES` is the deployment-owned Pi route allowlist (CSV of profile names) for reviewer, worker, and one-shot Jobs. Unset or blank means all Pi production routes stay off; having a profile, key, installed adapter, or discovered model never enables a route. A repository may narrow the list by profile name through `.jumi.yml` `allowed_runners` (merged owner/repository default branch only, never a PR head), never add to it; unknown or legacy-only names grant no route, deployment order is kept before writer/reviewer routing, and an invalid settings file or an empty intersection starts no model with the existing failure status or worker note. The route chain is the allowlist order, capped at two routes per attempt. With `JUMI_PI_WRITER_REVIEW_ROUTING=1`, writer/reviewer ordering covers the whole eligible allowlist first and the ordered result is capped at two routes per attempt.

`JUMI_PI_PROFILES_FILE` is the deployment-owned Pi profile catalog file (JSON object of named profiles) for reviewer, worker, and one-shot Jobs. Unset with `JUMI_HARNESS_MODE=pi` fails process start naming the key. It is never read in legacy mode. Only the OpenCode Go (preserved Spark `opencode-go/muse-spark-1.3-contributor` plus opt-in Flash `opencode-go/deepseek-v4.1-flash` at `max` with `sku standard` on `go-pool` shared with Spark, opt-in paid Ember `opencode-go/muse-ember-1.1` at `max` with `sku standard` on the same `go-pool` (paid Go quota is shared with Flash, accepting that exhaustion can suppress both; the 1.11 SDK lists paid Ember under Go but dropped Spark and free Ember from the Go catalog, so Jumi pins their Go definitions and falls back to the Meta catalog with Go fields for a missing paid Ember, resolving the wired models with reasoning enabled, explicit `thinkingLevelMap.max: "max"` on paid Ember, Responses base URL `https://opencode.ai/inference/go/openai/v1`, Go session/client attribution, and the paid Go catalog costs $0.07 input / $0.002 cache read / $0.35 output per million tokens, and every paid Ember payload must carry the selected model and nested `reasoning.effort: "max"` before sending), and opt-in free Ember `opencode-go/muse-ember-1.1-free` at `max` with `sku free` on `go-ember-free`, each `payer go-subscription`, `credential env:OPENCODE_API_KEY`, `endpoint https://opencode.ai/inference/go`, `scopes ["public"]`, explicit `FORGE=github`; Flash and paid Ember aliases must share `go-pool`, free Ember aliases must use `go-ember-free`, even when deployed alone; a free Ember profile keeps its free tuple and is never converted to paid), Grok SuperGrok, Sol plan (`Pi/Sol-6.2-high`: `openai` / `gpt-6.2-sol` at effort `high`, payer `chatgpt-plan`, `scopes` `["public"]` by default with an opt-in to `["public", "private"]`), and Claude subscription (`pi-claude-opus-subscription`: `claude-code` / `claude-opus-5-5` or `claude-opus-5-6` by full model ID at effort `high`, no alias, payer `claude-subscription`, credential `CLAUDE_CODE_OAUTH_TOKEN`, `scopes` `["public"]` by default with an opt-in to `["public", "private"]`) routes are wired: an allowlisted route whose transport is not wired yet fails process start as "route not wired". The Sol route re-resolves its bearer on every model call (including calls after a tool result) from `CHATGPT_OSS_ACCESS_FILE` (first token) with expiry from the token's own `exp` claim (opaque apart from that claim, signature never verified), falling back to `CHATGPT_OSS_ACCESS` with `CHATGPT_OSS_EXPIRES_AT_MS` for an env-only bearer; a rotated file reaches the next call while an in-flight request keeps its token, and a missing, unreadable, expired, or platform-key bearer fails that call as provider auth failure with no refresh and no token-endpoint request. The Claude helper env is a minimal allowlist plus that token with `ANTHROPIC_API_KEY`/forge/proxy dropped, a fresh empty per-attempt `HOME`/`CLAUDE_CONFIG_DIR`, no API-credit substitution and no metered fallback; an allowlisted Claude route with `JUMI_ALLOW_UNSANDBOXED_REVIEWS=1` fails process start because the token isolation from model tools depends on the Landlock shell domain. A profile whose payer is `chatgpt-plan` (the Sol route) or `claude-subscription` (the Claude route) may declare `scopes` `["public", "private"]` to serve private repositories; Contributor SKUs, Go Flash/Ember candidates (including paid Ember), and the Grok SuperGrok route stay public-only, and declaring `private` on them fails process start naming the profile. An unknown scope value fails process start. Data scope comes from the forge's repository visibility read at job time: private or non-public means private, and private work is refused with a clear reason before any request reaches a provider when no route in the chain the hop actually receives admits the private scope through the existing handoff check; inside the hop the scope is passed to every handoff check so a Contributor route is skipped without a request and the next private-capable route runs. Unreadable visibility also means private for Gitea, implement/conflict jobs, legacy mode, and provider final retries; GitHub Pi reviews and ordinary PR follow-ups instead defer the same ledger row with zero provider requests under the bounded visibility retry budget (even on a private-capable route) and refuse visibly only on exhaustion. The hop takes at most `PI_HOP_MAX_ROUTES` (2) routes, so a private-only factory must list its private-capable routes first. Every Pi attempt writes its attempt stamp (`harness_mode` plus the named profile, role, model, funding pool, payer, outcome, and stated usage); unknown usage stays NULL. A confirmed credit rejection records one durable hold for the route's deployment-configured `fundingPool` in the shared ledger: six hours from the first rejection, twelve hours after one confirmed failed recovery attempt, then twenty-four hours after each subsequent confirmed failed recovery (cap), each measured from that rejection. These are policy defaults in code, not provider resets and not repository knobs; repeated rejections during an active hold are idempotent and never slide it, and successive failures count recoveries, not the jobs that saw the same outage. The hold is the billing identity inside one factory ledger: aliases intentionally sharing a pool share the hold across review and worker jobs, while different pools stay independent even with the same provider and model. Deployments that share one ledger must not reuse a pool ID for different payers or accounts. After a hold expires, the first ordinary eligible job across worker and review atomically claims the pool's single recovery attempt at its route (no standalone probe, extra provider request, forced routing, or credit check); the claim follows the owner job's lease/heartbeat and cancellation lifecycle, other jobs skip the pool or defer to the current reservation deadline and recheck on the ordinary queue wake, an expired reservation can be claimed by a fresh job, and distinct claim tokens plus pool generations stop a displaced claimant or a request started before the outage from clearing, extending, or advancing the pool. A completed model response with no provider error clears the streak even if the job later fails verification or publication; confirmed credit exhaustion on any later turn of the same recovery attempt, including a verify-repair turn, counts as the failed recovery instead; auth, cancellation, transient failure, or no model call releases the claim without clearing or advancing the streak. Rows already deferred to a reservation deadline may wait until their next due time after an early recovery succeeds; there is no bulk wakeup mechanism for this. Claims and outcomes are observable in the job logs (`pi credit-recovery claimed/cleared/failed/released`, `pi credit-hold ...`) with pool, route, streak, and next deadline, and the board shows the deferred pool and next eligible time. Held pools defer the same queued job to the earliest applicable expiry (a queued `credit-defer:` reason with the next eligible time on the board) without setting a role quota or infra gate, exhausting a quota latch, or saving a result; unrelated work in both roles still dispatches, and the router owns the additive `pi_pool_holds` migration while job pods never migrate. Pool IDs come only from the deployment profile catalog, never from repository input or secret-derived values.

`JUMI_PI_SKILL_PACKS_FILE` is an optional deployment-owned Pi skill-pack catalog file (an absolute path to a read-only JSON catalog) for reviewer, worker, and one-shot Jobs. Unset or blank disables skill packs everywhere; it is never read in legacy mode, at process start, or on model-free skip, merge-only refresh, setup-failure skip, or publication-recovery paths. Each catalog entry pins one separately mounted read-only pack directory by SHA-256 digest for exact `owner/repo` sessions with `roles` selected from `review`, `worker`, or both; no repository file can widen it. At a production Pi review or worker session's first eligible route, after skips and green-review carry (or worker setup) and before the model-run admission records a start, the selected packs for that role are verified once and their bytes ride the session snapshot across route handoffs and worker verify repair turns; a fresh job attempt re-verifies. A missing, invalid, or mismatched selected pack (or an unreadable or invalid catalog) ends the review or worker job before inference with the normal failure publication, no model run or attempt stamp, no inference retry, fallback, or push, and no feedback or conflict round, merge throw, or handled feedback. See README "Pi skill packs" for the catalog format, digest definition, and warnings.

`JUMI_PI_WRITER_REVIEW_ROUTING` is the single opt-in deployment toggle for Pi writer/reviewer routing (reviewer, worker, and one-shot Jobs). Unset or any value but `1` is disabled (default off). When `1`, ordering sees the whole eligible allowlist (deployment allowlist narrowed by the repository, never widened): fresh implement jobs pick a random start once across all eligible routes and keep it across retries, follow-up and conflict jobs prefer the recorded writer family when still eligible, and reviews try eligible non-writer families first with same-family fallback disclosed in the published result. The ordered result is capped at two routes, so each job still attempts at most two routes. Repo narrowing and the deployment allowlist, credentials, and quotas stay ceilings; there is no per-repo switch and no second merge gate.

### reviewer

#### required env
- `GITEA_URL`
- `GITEA_BOT_TOKEN`
- `GITEA_WEBHOOK_SECRET`
- `JUMI_ROLE`
- `DATABASE_URL`

#### gitops env
- `FORGE_URL`
- `GITHUB_APP_ID`
- `GITHUB_APP_PRIVATE_KEY`
- `GITHUB_ALLOWED_ORGS`
- `GITHUB_WEBHOOK_SECRET`
- `CONTROL_ENGINE_JOB_TEMPLATE_FILE`
- `CONTROL_WORKER_JOB_TEMPLATE_FILE`

#### optional env
- `HOST`
- `PORT`
- `FORGE`
- `GITEA_WEBHOOK_AUTH_TOKEN`
- `GITEA_ALLOWED_ORGS`
- `GITEA_ALLOWED_REPOS`
- `GITEA_DENIED_REPOS`
- `GITEA_SAME_REPO_ONLY`
- `JUMI_SAME_REPO_ONLY`
- `GITHUB_APP_INSTALLATION_ID`
- `GITHUB_ALLOWED_REPOS`
- `JUMI_SECRETS_FILE`
- `JUMI_SECRETS_DIR`
- `BOT_USERNAME`
- `JUMI_GIT_NAME`
- `JUMI_GIT_EMAIL`
- `FOLLOWUP_IGNORE_LOGINS`
- `TRUSTED_SENDER_LOGINS`
- `IGNORE_CONFLICTS_LABEL`
- `REVIEW_BLOCKING_QUESTION_AUTHORS`
- `JUMI_AUTOMERGE_ENABLED`
- `JUMI_AUTOMERGE_REPOS`
- `JUMI_CONFIG_REQUIRED_OWNERS`
- `OPENCODE_MODEL`
- `OPENCODE_VARIANT`
- `OPENCODE_FALLBACK_MODEL`
- `OPENCODE_FALLBACK_VARIANT`
- `JUMI_RUNNERS_FILE`
- `OPENCODE_CONFIG`
- `OPENCODE_WELLKNOWN_URL`
- `OPENCODE_WELLKNOWN_KEY`
- `OPENCODE_WELLKNOWN_TOKEN`
- `CODEX_AUTH_FILE`
- `JUMI_SEARXNG_URL`
- `JUMI_FORGE_IDENTITY`
- `HOME`
- `WORKDIR`
- `QUEUE_CONCURRENCY`
- `MAX_FILES`
- `MAX_FILES_MAX`
- `MAX_PATCH_BYTES`
- `MAX_PATCH_BYTES_MAX`
- `MAX_OUTPUT_BYTES`
- `MAX_WEBHOOK_BYTES`
- `OPENCODE_TIMEOUT_MS`
- `OPENCODE_TIMEOUT_MAX_MS`
- `SETUP_TIMEOUT_MAX_MS`
- `LEASE_MS`
- `MAX_JOB_ATTEMPTS`
- `MAX_API_KEY_USD_PER_MONTH`
- `MAX_MODEL_RUNS_PER_24H`
- `MAX_OPEN_PRS_PER_REPO`
- `MAX_NEW_ISSUES_PER_DAY`
- `MAX_QUOTA_PERCENT_5H`
- `MAX_QUOTA_PERCENT_WEEKLY`
- `MAX_FOLLOWUP_ROUNDS`
- `MAX_INCOMPLETE_RETRIES`
- `PHOENIX_OTLP_ENDPOINT`
- `PHOENIX_PUBLIC_HOST`
- `BOARD_PEER_URL`
- `BOARD_PEER_TOKEN`
- `BOARD_MCP_TOKEN`
- `BOARD_MCP_KICK_TOKEN`
- `JUMI_ALLOW_UNSANDBOXED_REVIEWS`
- `JUMI_HARNESS_MODE`
- `JUMI_PI_ALLOWED_ROUTES`
- `JUMI_PI_PROFILES_FILE`
- `JUMI_PI_WRITER_REVIEW_ROUTING`
- `JUMI_PI_SKILL_PACKS_FILE`
- `CHATGPT_OSS_ACCESS_FILE`

#### required constraints
- `Antigravity refused unless FORGE=github`

#### ports
- `3000`
- `3001`
- `3010`

`3010` is engine-only; the router never binds it. Ordinal-local Grok device login; the chart allows router->ordinal:3010.

#### runAs
- `10001:10001`

#### probes
- `GET /healthz port 3000`

#### command
- `bun run src/server.ts`

#### image target
- `runtime`

#### volumes
- `/data`
- `/work`

Split dispatch role selection: `CONTROL_ENGINE_JOB_TEMPLATE_FILE` and `CONTROL_WORKER_JOB_TEMPLATE_FILE` are the same Job template files control dispatches from. GitOps must mount each role's template into the router pod (it may share control's mounts). The router reads each role's template independently on every delivery or recovery tick: the engine template selects review-request gating and the worker template selects conflict clean-skip, follow-up CI holds and aborted-follow-up recovery. A role whose template input is missing (for example a worker-only mount lacks `CONTROL_ENGINE_JOB_TEMPLATE_FILE`), empty, ambiguous, invalid or unreadable is unknown for that role this wake, so its Pi gate stays off and ordinary behavior applies; the router's own `JUMI_HARNESS_MODE`, the other role and historical row stamps never override it. Unset both keeps single-process behavior: the router uses its own `JUMI_HARNESS_MODE` for both roles.

### worker

#### required env
- `GITEA_URL`
- `GITEA_BOT_TOKEN`
- `GITEA_WEBHOOK_SECRET`

#### gitops env
- `DATABASE_URL`
- `FORGE_URL`
- `GITHUB_APP_ID`
- `GITHUB_APP_PRIVATE_KEY`
- `GITHUB_ALLOWED_ORGS`
- `GITHUB_WEBHOOK_SECRET`

#### optional env
- `HOST`
- `PORT`
- `FORGE`
- `GITEA_WEBHOOK_AUTH_TOKEN`
- `GITEA_ALLOWED_ORGS`
- `GITEA_ALLOWED_REPOS`
- `GITEA_DENIED_REPOS`
- `GITEA_SAME_REPO_ONLY`
- `JUMI_SAME_REPO_ONLY`
- `GITHUB_APP_INSTALLATION_ID`
- `GITHUB_ALLOWED_REPOS`
- `JUMI_SECRETS_FILE`
- `JUMI_SECRETS_DIR`
- `BOT_USERNAME`
- `JUMI_FORGE_IDENTITY`
- `JUMI_GIT_NAME`
- `JUMI_GIT_EMAIL`
- `FOLLOWUP_IGNORE_LOGINS`
- `TRUSTED_SENDER_LOGINS`
- `IGNORE_CONFLICTS_LABEL`
- `REVIEW_BLOCKING_QUESTION_AUTHORS`
- `JUMI_AUTOMERGE_ENABLED`
- `JUMI_AUTOMERGE_REPOS`
- `JUMI_CONFIG_REQUIRED_OWNERS`
- `OPENCODE_MODEL`
- `OPENCODE_VARIANT`
- `OPENCODE_FALLBACK_MODEL`
- `OPENCODE_FALLBACK_VARIANT`
- `JUMI_RUNNERS_FILE`
- `OPENCODE_CONFIG`
- `OPENCODE_WELLKNOWN_URL`
- `OPENCODE_WELLKNOWN_KEY`
- `OPENCODE_WELLKNOWN_TOKEN`
- `CODEX_AUTH_FILE`
- `JUMI_SEARXNG_URL`
- `HOME`
- `WORKDIR`
- `GRADLE_SEED_HOME`
- `JUMI_CACHE_DIR`
- `QUEUE_CONCURRENCY`
- `MAX_OUTPUT_BYTES`
- `MAX_WEBHOOK_BYTES`
- `OPENCODE_TIMEOUT_MS`
- `FOLLOWUP_TIMEOUT_MS`
- `CONFLICT_TIMEOUT_MS`
- `OPENCODE_TIMEOUT_MAX_MS`
- `FOLLOWUP_TIMEOUT_MAX_MS`
- `CONFLICT_TIMEOUT_MAX_MS`
- `SETUP_TIMEOUT_MAX_MS`
- `JUMI_VERIFY_ENABLED`
- `JUMI_VERIFY_TIMEOUT_MAX_MS`
- `JUMI_VERIFY_ATTEMPTS_MAX`
- `MAX_FOLLOWUP_ROUNDS`
- `MAX_CONFLICT_ROUNDS`
- `LEASE_MS`
- `MAX_JOB_ATTEMPTS`
- `MAX_API_KEY_USD_PER_MONTH`
- `MAX_MODEL_RUNS_PER_24H`
- `MAX_OPEN_PRS_PER_REPO`
- `MAX_NEW_ISSUES_PER_DAY`
- `MAX_QUOTA_PERCENT_5H`
- `MAX_QUOTA_PERCENT_WEEKLY`
- `PHOENIX_OTLP_ENDPOINT`
- `PHOENIX_PUBLIC_HOST`
- `JUMI_CHECKPOINT_ENABLED`
- `JUMI_CHECKPOINT_INTERVAL_MS`
- `JUMI_CHECKPOINT_MAX_AGE_MS`
- `JUMI_HARNESS_MODE`
- `JUMI_PI_ALLOWED_ROUTES`
- `JUMI_PI_PROFILES_FILE`
- `JUMI_PI_WRITER_REVIEW_ROUTING`
- `JUMI_PI_SKILL_PACKS_FILE`
- `CHATGPT_OSS_ACCESS_FILE`

#### required constraints
- `Antigravity refused unless FORGE=github`

#### ports
- `3000`
- `3010`

`3010` is ordinal-local Grok device login; the chart allows router->ordinal:3010.

#### runAs
- `10001:10001`

#### probes
- `GET /healthz port 3000`

#### command
- `bun run src/worker_server.ts`

#### image target
- `worker`

#### volumes
- `/data`
- `/work`
- `/gradle-seed`
- `/cache`

`/gradle-seed` is the read-only Gradle seed mounted only when `GRADLE_SEED_HOME` is set (see `GRADLE_SEED_HOME`); without it the worker runs cold. `/cache` is the optional shared tool-cache root mounted only when `JUMI_CACHE_DIR` is set (for example `JUMI_CACHE_DIR=/cache`); without it the worker keeps per-pod caches under `$WORKDIR`. Worker children get an effective `HOME` that is writable (`$HOME` probed, `$WORKDIR/.home` fallback) and `-Duser.home` on it, with per-repository caches under `<JUMI_CACHE_DIR>/<owner>/<repo>/` when set.

### control

#### required env
- `JUMI_ROLE`

#### gitops env
- `CONTROL_SECRET_NAME`
- `CONTROL_SECRET_NAMESPACE`
- `DATABASE_URL`
- `CONTROL_ENGINE_MAX_JOBS`
- `CONTROL_WORKER_MAX_JOBS`
- `CONTROL_ENGINE_JOB_TEMPLATE_FILE`
- `CONTROL_WORKER_JOB_TEMPLATE_FILE`

#### optional env
- `HOST`
- `PORT`
- `HOME`
- `JUMI_SECRETS_FILE`
- `JUMI_SECRETS_DIR`
- `CODEX_REFRESH_TOKEN_URL_OVERRIDE`
- `CONTROL_K8S_API_URL`
- `CONTROL_K8S_TOKEN_FILE`
- `CONTROL_K8S_CA_FILE`
- `CONTROL_POLL_MS`
- `CONTROL_DISPATCH_ENGINE`
- `CONTROL_DISPATCH_WORKER`
- `CONTROL_JOB_NAMESPACE`
- `CONTROL_JOB_STARTUP_TIMEOUT_MS`
- `CONTROL_DISPATCH_POLL_MS`
- `CONTROL_SOL_GRANT_FILE`
- `CONTROL_SOL_SECRET_NAME`
- `CONTROL_SOL_SECRET_NAMESPACE`
- `CHATGPT_OSS_TOKEN_URL_OVERRIDE`
- `KUBERNETES_SERVICE_HOST`
- `KUBERNETES_SERVICE_PORT`

#### ports
- `3000`
- `3010`

`3010` is control-only device login; the router proxies the board Codex control to `control:3010`. No public ingress; one replica with one retained volume.

#### runAs
- `10001:10001`

#### probes
- `GET /healthz port 3000`

#### command
- `bun run src/control.ts`

#### image target
- `runtime`

#### volumes
- `/data`

The Job template files (`CONTROL_ENGINE_JOB_TEMPLATE_FILE`, `CONTROL_WORKER_JOB_TEMPLATE_FILE`) are GitOps-mounted files (for example a ConfigMap at `/etc/jumi/job-engine.json`); the paths above stay configurable via env, so no extra fixed volume is listed.

#### sol grant (Sign in with ChatGPT plan, Pi Sol)

`control` owns the Sign in with ChatGPT (OSS) plan grant for the Sol route next to the Codex grant and independent of it. A failure in either grant never affects the other; the Codex grant's behavior and Secret are unchanged.

- Control-side keys: `CONTROL_SOL_GRANT_FILE` (durable JSON credential record: issued `client_id`, verified `subject` and `id_token`, tokens, granted scopes, timing, `ext_agent_host_id`; defaults to `$HOME/.chatgpt-oss/grant.json` on the retained `/data` volume, `0600`), `CONTROL_SOL_SECRET_NAME` (deployment-named Secret holding the published bearer; unset keeps Sol disabled and disables board sign-in), `CONTROL_SOL_SECRET_NAMESPACE` (defaults to `CONTROL_SECRET_NAMESPACE`), and `CHATGPT_OSS_TOKEN_URL_OVERRIDE` (keyless-CI loopback only; production uses `https://auth.openai.com/api/accounts/oauth/token`). A deployment without the Sol grant (missing file or unset Secret name) starts and behaves as today: every Sol tick returns disabled and never POSTs, and the board Sol card reports disabled. The stable `ext_agent_host_id` is persisted beside the grant at `${CONTROL_SOL_GRANT_FILE}.host-id` (`0600`); conflicting, invalid, or unreadable records and failed persistence block Start until corrected.
- Operator sign-in and manual import: the local Gitea operator board has a Sol card under Runner sign-in, fixed to `control:3010` (no selectable host, peer hop, or device code). **Continue with ChatGPT** opens OpenAI's authorization page for a fresh ten-minute in-memory attempt (owner-shared link/deadline, one attempt independent of Codex); the operator pastes the full `http://127.0.0.1:<port>/auth/callback` URL back, control claims it once, exchanges the authorization code itself with the issued `client_id` (never `dynamic_agent_client`), verifies the ID token via trusted OpenAI JWKS (issuer, issued-client audience, expiry, nonce, nonempty `sub`, and the saved grant's verified subject when one exists), then atomically saves the grant; the next Sol tick clears a differing latch and publishes. The paste flow is a Jumi adaptation, not OpenAI's documented VM flow: loopback may show a connection error, and if the full URL is not available the operator cancels and uses the manual import step separately, preserving control's host ID. Legacy grants without a verified subject retain refresh but block Start pending verified manual reimport. Board writes require edge identity on both hops, bounded JSON POSTs, and a present Origin matching the public board origin; internal and token requests refuse redirects; responses are uncached; other actors only see busy; pasted data, provider bodies, verifiers, and tokens stay out of diagnostics and responses. Deployment must require an authenticated HTTPS board, router-only access to control's listener, control egress to OpenAI auth/JWKS, and Sol Secret RBAC. The manual import step remains: transfer a verified credential record onto `CONTROL_SOL_GRANT_FILE` (`0600`, one grant per ordinal, never a shared token store) and set `CONTROL_SOL_SECRET_NAME` plus RBAC. `control` owns later refreshes; the record, endpoint, and error classes follow `src/pi_chatgpt.ts`, and refreshes present the issued `client_id`, never `dynamic_agent_client`.
- Refresh, persist, publish: `control` refreshes at half the observed access-token lifetime (1h access, 30d rotating refresh per the token reference), persists the rotated pair atomically and durably (sibling + fsync + rename + re-read) before publishing, and publishes the access token as plain text (`access_token` data key plus trailing newline, the format `resolvePiSolBearer` consumes: trim plus first whitespace-delimited token, `*_FILE` re-read wins over env). Publishing refuses any document carrying a refresh token or client registration data. At most one refresh is in flight; a refused or revoked grant latches, is never re-POSTed, and leaves the last published token to expire so jobs fail as auth failure and hop.
- Job mount requirement: Jobs mount the published Secret at `CHATGPT_OSS_ACCESS_FILE`. The mount path must sit outside every root the Pi shell sandbox policy grants read access (checkout, scratch, and system read paths from `reviewShellSandboxRules` in `src/review_sandbox.ts`, never a second hand-kept list). Pi-mode startup `realpath`s the env path (Secret mounts are symlinks) and refuses a sandbox-readable path; Jobs hold only this bearer file, never the refresh token, grant record, or token-endpoint capability.

#### dispatch (one-shot Jobs, `#359`)

`control` turns runnable ledger rows into one Kubernetes Job per row (`engine` rows use the reviewer image, `worker` rows use the worker image; each Job runs `bun run src/job.ts` with `JUMI_JOB_ID`). Dispatch peeks with the same conditions as `lease` (not the `queued` count, which includes backoff rows and same-issue-held rows), and starts nothing for a role while its cooldown/breaker (`#354`) is active. Reviews keep oldest-first order. Among worker rows, `follow-up` and `conflict` rows go before `implement` rows, oldest first within each group; an `implement` due for at least 24 hours (counted from when it last became due — the `leased_until` timer/limit expiry, or creation when no timer is set) competes in that oldest-first order instead of deferring. Each enabled role has its own pod cap (`CONTROL_ENGINE_MAX_JOBS` / `CONTROL_WORKER_MAX_JOBS`); the cap is required when dispatch is enabled for that role and there is no unlimited default. `CONTROL_DISPATCH_ENGINE` / `CONTROL_DISPATCH_WORKER` enable each role independently.

The deployment supplies one Job template per role as a mounted JSON file. `control` fills in only `metadata.name` and the `JUMI_JOB_ID` container env; image, service account, security context, volumes, and labels stay in GitOps, and any `ownerReferences` are stripped (never point one at anything that rolls). The name is deterministic (`jumi-<role>-<row id>-g<generation>-a<attempt>`) so a repeated create returns `AlreadyExists`. All Kubernetes calls are plain authenticated HTTP with the service-account bearer token; no client library. Deleting a Job passes `propagationPolicy=Background`, or its pods are orphaned. The template must set `backoffLimit: 0` and `restartPolicy: Never`; `activeDeadlineSeconds` must exceed the largest effective lease plus the 10-minute ledger startup wait (`LEASE_MS` by default, larger when a repository timeout with a raised deployer maximum allows a longer run; `leaseAllowsHop` needs the lease to cover the run timeout, or runner hops are silently declined — do not shorten `LEASE_MS` to speed recovery). A failed Job (its pod died, `#356` exit codes) expires the lease at once so the row moves within seconds instead of waiting for `LEASE_MS`; this counts as one attempt and `MAX_JOB_ATTEMPTS` still applies. A Job whose pod has not started within `CONTROL_JOB_STARTUP_TIMEOUT_MS` (default 10 minutes) is deleted; the row stays queued with no attempt used. Cancelling a running job goes through the ledger (`#361`), never through deleting its Job.

Required RBAC on the Job namespace: `jobs` create, get, list, watch, delete; `pods` get, list, watch. This access effectively reaches the namespace's Secrets, so pair it with an admission policy that only admits Jobs from `control`'s service account when they match the mounted template (image, service account, security context, volumes, labels). Jumi does not ship that policy.

### job

One-shot Job per ledger row (`#359` creates the Jobs, `#361` replaces the unassign path). `bun run src/job.ts` takes one `JUMI_JOB_ID` row id, leases that row with the same conditions as the queue (not-before time, per-issue serialization, shared role gates from `#354`), runs it, and exits. Requires `DATABASE_URL`; there is no in-process queue path. Serves no HTTP (`HOST`/`PORT` unused, no `:3000`, no `:3010`, no probes). Does not migrate and does not run reclaim; the router still migrates and reclaims. Opening the ledger retries with backoff (2 s doubling to 30 s, up to 10 minutes total) so a Postgres restart does not burn a job attempt per pod; after the window it exits non-zero as before. Long-running `server.ts` / `worker_server.ts` stay as they are for local use. Exit 0 whenever the row reached a state the ledger understands (including a failed job or a requeue); non-zero only when the process itself could not finish (ledger unreachable, bad config, xAI OAuth or Antigravity refusal). SIGTERM aborts, waits for the child to stop, then releases the lease, then exits 0. For GitHub Pi one-shot reviews and ordinary follow-ups interrupted mid-prompt, the same contract releases the same uncancelled row back to `queued` with one `shutdown_released` reclaim record and no saved abort result or partial work, restoring a consumed `pi-final-retry` marker to pending; refused, thrown, or uncertain releases are reread and left to normal lease reclaim, and a committed result is recovered only through publication. Skips xAI grant adoption and file sibling cleanup (`HOME` is empty). Refuses to start when anything the job could run needs xAI OAuth (chain runner, `independentReview` group, or an OpenCode `small_model`/`compaction` pinning `xai/*` including the remote well-known config); static keys such as `OPENCODE_API_KEY_FILE` keep working. Refuses to start when anything the job could run is `type: agy` (chain runner or `independentReview` group): Antigravity auth is one interactive login per ordinal under `$HOME/.gemini/antigravity-cli/` (`antigravity-oauth-token` holding OAuth access, refresh, and `expiry` of about an hour plus `id_token`, refreshed by the CLI itself on load), and job pods start with an empty `HOME` holding no grant. A token-only copy without the refresh grant authenticates while unexpired, but the hour-long token cannot cover multi-hour jobs and the CLI has no documented control-side refresh, so a job-mode chain must lead with a runner that has a static or published credential, such as an OpenCode runner with a static key (which itself must not use an xAI OAuth model for `small_model` or compaction). Every job starts empty and does a full clone with no shared cache; clone time is recorded in the per-run `jumi_run_usage` data. Pi one-shot review and worker rows use the same optional `JUMI_PI_SKILL_PACKS_FILE` catalog as the long-lived roles, selected by the row's exact repository and role before inference; model-free skips, strict merge-only refresh, setup failures, and first-PR publication recovery need no catalog.

#### required env
- `GITEA_URL`
- `GITEA_BOT_TOKEN`
- `DATABASE_URL`
- `JUMI_JOB_ID`

#### gitops env
- `FORGE_URL`
- `GITHUB_APP_ID`
- `GITHUB_APP_PRIVATE_KEY`
- `GITHUB_ALLOWED_ORGS`

#### optional env
- `FORGE`
- `GITEA_ALLOWED_ORGS`
- `GITEA_ALLOWED_REPOS`
- `GITEA_DENIED_REPOS`
- `GITEA_SAME_REPO_ONLY`
- `JUMI_SAME_REPO_ONLY`
- `GITHUB_APP_INSTALLATION_ID`
- `GITHUB_ALLOWED_REPOS`
- `JUMI_SECRETS_FILE`
- `JUMI_SECRETS_DIR`
- `BOT_USERNAME`
- `JUMI_GIT_NAME`
- `JUMI_GIT_EMAIL`
- `FOLLOWUP_IGNORE_LOGINS`
- `TRUSTED_SENDER_LOGINS`
- `IGNORE_CONFLICTS_LABEL`
- `REVIEW_BLOCKING_QUESTION_AUTHORS`
- `JUMI_AUTOMERGE_ENABLED`
- `JUMI_AUTOMERGE_REPOS`
- `JUMI_CONFIG_REQUIRED_OWNERS`
- `OPENCODE_MODEL`
- `OPENCODE_VARIANT`
- `OPENCODE_FALLBACK_MODEL`
- `OPENCODE_FALLBACK_VARIANT`
- `JUMI_RUNNERS_FILE`
- `OPENCODE_CONFIG`
- `OPENCODE_WELLKNOWN_URL`
- `OPENCODE_WELLKNOWN_KEY`
- `OPENCODE_WELLKNOWN_TOKEN`
- `CODEX_AUTH_FILE`
- `JUMI_SEARXNG_URL`
- `JUMI_FORGE_IDENTITY`
- `HOME`
- `WORKDIR`
- `GRADLE_SEED_HOME`
- `JUMI_CACHE_DIR`
- `MAX_OUTPUT_BYTES`
- `OPENCODE_TIMEOUT_MS`
- `FOLLOWUP_TIMEOUT_MS`
- `CONFLICT_TIMEOUT_MS`
- `OPENCODE_TIMEOUT_MAX_MS`
- `FOLLOWUP_TIMEOUT_MAX_MS`
- `CONFLICT_TIMEOUT_MAX_MS`
- `SETUP_TIMEOUT_MAX_MS`
- `JUMI_VERIFY_ENABLED`
- `JUMI_VERIFY_TIMEOUT_MAX_MS`
- `JUMI_VERIFY_ATTEMPTS_MAX`
- `MAX_FOLLOWUP_ROUNDS`
- `MAX_CONFLICT_ROUNDS`
- `MAX_INCOMPLETE_RETRIES`
- `LEASE_MS`
- `MAX_JOB_ATTEMPTS`
- `MAX_API_KEY_USD_PER_MONTH`
- `MAX_MODEL_RUNS_PER_24H`
- `MAX_OPEN_PRS_PER_REPO`
- `MAX_NEW_ISSUES_PER_DAY`
- `MAX_QUOTA_PERCENT_5H`
- `MAX_QUOTA_PERCENT_WEEKLY`
- `PHOENIX_OTLP_ENDPOINT`
- `PHOENIX_PUBLIC_HOST`
- `JUMI_CHECKPOINT_ENABLED`
- `JUMI_CHECKPOINT_INTERVAL_MS`
- `JUMI_CHECKPOINT_MAX_AGE_MS`
- `JUMI_HARNESS_MODE`
- `JUMI_PI_ALLOWED_ROUTES`
- `JUMI_PI_PROFILES_FILE`
- `JUMI_PI_WRITER_REVIEW_ROUTING`
- `JUMI_PI_SKILL_PACKS_FILE`
- `CHATGPT_OSS_ACCESS_FILE`

#### required constraints
- `Antigravity refused unless FORGE=github`
- `Antigravity refused in one-shot jobs`
- `xAI OAuth refused in one-shot jobs`

#### ports
- none (serves no HTTP)

#### runAs
- `10001:10001`

#### probes
- none (serves no HTTP)

#### command
- `bun run src/job.ts`

#### image target
- `runtime` (review rows) and `worker` (implement rows)

#### volumes
- `/work`
- `/gradle-seed`
- `/cache`

`HOME` is an emptyDir (empty `HOME`, no xAI or Antigravity grant adoption). Each Job clones full history into its own emptyDir. `/data` is not mounted. When the Sol plan route is enabled, GitOps mounts the `CONTROL_SOL_SECRET_NAME` Secret (plain-text `access_token`) at `CHATGPT_OSS_ACCESS_FILE`, outside the Pi shell sandbox readable roots (see the control Sol grant section); Jobs hold only that bearer file, never the refresh token, grant record, or token endpoint. `/gradle-seed` is the read-only Gradle seed mounted only when `GRADLE_SEED_HOME` is set; without it the job runs cold. `/cache` is the optional shared tool-cache root mounted only when `JUMI_CACHE_DIR` is set (for example `JUMI_CACHE_DIR=/cache`); without it the job keeps per-pod caches under `$WORKDIR`. Worker children get an effective `HOME` that is writable (`$HOME` probed, `$WORKDIR/.home` fallback) and `-Duser.home` on it, with per-repository caches under `<JUMI_CACHE_DIR>/<owner>/<repo>/` when set.

## Metrics

No new env, ports, or volumes. `GET /metrics` sources:

- Router: `jumi_review_jobs*`, `jumi_webhooks_total`, `jumi_api_key_spend_usd`, `jumi_api_key_spend_cap_usd`, `jumi_api_key_resting` (from API-key run rows in `jumi_model_runs`), `jumi_model_runs_window`, `jumi_model_runs_limit`, `jumi_model_runs_limit_waiting`, `jumi_runner_quota_used_percent`, `jumi_runner_quota_limit_percent`, `jumi_runner_quota_reset_seconds`, `jumi_runner_quota_resting`, `jumi_runner_quota_rest_until_seconds`, plus ledger-backed `ai_tokens_total`, `ai_tokens`, `ai_sessions`, `jumi_jobs_completed_total`, `jumi_jobs_reclaimed_total{kind,reason}`, `jumi_jobs_reclaimed_leased_seconds_total{kind,reason}`, `jumi_job_duration_seconds_*`, `jumi_opencode_exits_total`, `jumi_opencode_runner_exits_total{kind,runner,outcome}`, and `jumi_opencode_runner_quota_reset_seconds{runner}` (from `jumi_run_usage` per-run rows, terminal `review_jobs` rows, and `jumi_job_reclaims` reclaim rows). Scrape the router for these names. Router, control and engine/worker pods also export their process-local GitHub request/rate-limit series: `jumi_github_requests_total{component,route,method,status}`, `jumi_github_ratelimit_remaining{installation,resource}`, `jumi_github_ratelimit_used{installation,resource}`, `jumi_github_ratelimit_limit{installation,resource}`, and `jumi_github_ratelimit_reset_seconds{installation,resource}` (bounded route templates and installation owner/resource labels; no owner/repo/PR/branch/SHA labels). Scrape every component pod for these, not only the router; one-shot Jobs have no endpoint and log one `github-requests` line at exit with per-route counts and the last remaining value.
- Control: `codex_access_token_seconds_remaining`, `codex_access_token_lifetime_seconds`, `codex_last_refresh_timestamp_seconds`, `codex_login_dead`, `codex_publish_failures_total`, `codex_last_publish_timestamp_seconds`, `sol_access_token_seconds_remaining`, `sol_access_token_lifetime_seconds`, `sol_last_refresh_timestamp_seconds`, `sol_login_dead`, `sol_publish_failures_total`, `sol_last_publish_timestamp_seconds`, plus dispatch `jumi_dispatch_jobs_created_total`, `jumi_dispatch_active_jobs{role}`, `jumi_dispatch_never_started_total{role}`, and `jumi_dispatch_errors_total{role,op}`, so a stopped dispatcher is told apart from an idle queue. Alerts use the remaining fraction, not fixed days. Control also serves the process-local GitHub series above.
- Engine/worker: exporter-health gauges (`ai_token_exporter_*`, `ai_trace_exporter_errors`, `ai_quota_db_schema_errors`) plus the process-local GitHub series above. They must not export the durable counter names above or totals double.

## BREAKING

Homelab defaults moved to deployment config. Set these to keep today's behaviour:

- `JUMI_GIT_EMAIL` (default `jumi@localhost`) and `JUMI_GIT_NAME` (default `jumi`) replace the built-in committer `jumi` / `jumi@kirmanak.stream`. Existing deploy keeps `JUMI_GIT_EMAIL=jumi@kirmanak.stream`.
- The forge webfetch deny host is derived from the configured forge URL (`config.giteaUrl` host on Gitea, the configured GitHub host on GitHub) instead of the built-in `kirmanak.stream`.
- Unset `OPENCODE_WELLKNOWN_URL` now disables well-known instead of defaulting to `https://kirmanak.stream`. Existing deploy keeps `OPENCODE_WELLKNOWN_URL=https://kirmanak.stream`.
- `PHOENIX_PUBLIC_HOST` (unset: no public-host check) replaces the built-in `phoenix.kirmanak.stream` refuse. Existing deploy keeps `PHOENIX_PUBLIC_HOST=phoenix.kirmanak.stream`.
- `gitops_notes.ts` (built-in `gitea.kirmanak.stream/personal/jumi-(reviewer|worker)` image match) is deleted.
