# Pi Go eval comparison (operator procedure)

Offline only. No live inference results are published, no production forge
reads/writes, no real repository data.

## Profiles

- `pi-go-spark` (`muse-spark-1.3-contributor`, unchanged baseline, zen endpoint, no explicit effort)
- `pi-go-flash` (`deepseek-v4.1-flash`, `max`, `standard`, `go-pool`)
- `pi-go-ember` (`muse-ember-1.1`, `max`, `standard`, `go-pool`, paid)
- `pi-go-ember-free` (`muse-ember-1.1-free`, `max`, `free`, `go-ember-free`)

Each candidate bills `go-subscription`, credential `env:OPENCODE_API_KEY`,
endpoint `https://opencode.ai/inference/go`, scopes `["public"]`, explicit
`FORGE=github`. Profile names are operator-owned examples: an existing free
Ember profile keeps its `muse-ember-1.1-free` / `free` / `go-ember-free`
tuple and is never silently converted to paid.

Paid Ember (`muse-ember-1.1`) shares `go-pool` with Flash and Spark; paid Go
quota exhaustion can suppress both. The pinned SDK lists the paid ID only
under Meta, so Go resolves it with reasoning enabled, explicit
`thinkingLevelMap.max: "max"`, Responses base URL
`https://opencode.ai/inference/go/openai/v1`, Go session and client
attribution, and the paid Go catalog costs $0.07 input / $0.002 cache read /
$0.35 output per million tokens. Every paid Ember payload must contain the
selected model and nested `reasoning.effort: "max"`; omissions or downgrades
are rejected before sending.

Only the exact selected profile runs. No fallback during measurement. Both
eval roles require an explicit `--pi-route <profile>` for this candidate and
measure only that route. Default is one explicitly selected allowlisted
profile per invocation (`--pi-route <profile>`); without it the run uses the
first allowlisted profile (preserved single-Spark). An unnamed run with a
candidate first is refused before inference (zero requests).

## Nightly release gate

The ordinary nightly release gate runs both tested candidate images on
`pi-go-flash` (`FORGE=github`, singleton allowlist and catalog) after Spark's
upstream retirement: public `opencode-go/deepseek-v4.1-flash` at `max`, `sku`
`standard` on `go-pool`, payer `go-subscription`, credential
`env:OPENCODE_API_KEY` from the protected `release` environment, endpoint
`https://opencode.ai/inference/go`. The nightly passes `--trials 3` per case,
`--timeout-ms 120000` for worker trials and `--timeout-ms 300000` (five
minutes) for review trials, sharing one `EVAL_BUDGET_USD` (`$1` default)
budget. Release prerequisites are a Go subscription key with Flash access
that reports a provider allowance on every request (explicit zero counts).
Missing credentials or access, a failed eval invocation, missing or
mismatched recorded route/model/effort evidence, or unknown spend even on the
final passing trial holds ordinary promotion as `inconclusive`; Spark list
prices are never substituted. Operators verify Flash access and the recorded
route, model, effort, and allowance receipts in the normal release run's
uploaded records.

Every hop builds the production SDK session once for the invoked route with
its session id and thinking level.

## Timeouts

`--timeout-ms <n>` sets the Pi session timeout for the eval (whole positive
decimal integer of milliseconds within the timer's range). Without it the
harness reads `OPENCODE_TIMEOUT_MS`, falling back to the shared production
defaults: 900000 ms (15 min) for review, 14400000 ms (4 h) for the worker.
The nightly invocations pass their deadlines explicitly: worker trials keep
`--timeout-ms 120000` (2 min) and review trials get `--timeout-ms 300000`
(5 min). Production deployment values (GitHub: 30 min review, 4 h worker)
are passed explicitly too and are never discovered automatically. Every Pi
row records the configured `timeoutMs`, including unstarted budget skips and
outer errors. A review that finishes within its deadline goes to grading;
expiry aborts it as `inconclusive` without retry. Complete provider allowance
counts once; incomplete spend evidence (missing or partial allowance, with
possibly partial token counts) preserves the attempted row, persists
`budget-unmeasurable`, and skips the remaining trials without inference. Legacy timeouts and row shape are unchanged, including in mixed
`legacy,pi` runs. Pi rows carry the route stamp
`_Jumi · pi · <provider>/<model>[_ (effort)]_` with the selected route's
provider, model and effort, and the worker grader counts both `Remaining:`
and `Post-merge checks:` as remaining work.

## Reproducible run (same worker case plus both review halves)

One profile at a time, serially. Use a fresh private directory per profile,
separate outputs per role, and a spend file initialized once to zero for that
profile. Use one runner slot, one explicit Pi route, and `--trials 3` on
both commands. Run `done-while-ci-pending` then both `adult-boundary`
halves. Pass the same positive `--budget-usd` and spend file to both roles
of that profile. The proposed USD 1 threshold applies only with operator
approval and disabled paid overage.

Verify the catalog first: Spark, Flash, and paid Ember share `go-pool`; free
Ember uses `go-ember-free` (exact tuples, `go-subscription`,
`env:OPENCODE_API_KEY`, `https://opencode.ai/inference/go`, `["public"]`,
explicit `FORGE=github`).
Start the review only after a successful worker and valid handoff state.
Missing state, a failed command, or an interruption ends the sequence.
Retain the private files and do not reset or rerun that comparison. Read
the rows and cumulative subtotal to identify attempted cases, skips, and
any one-trial overshoot (a started trial may cross the cap; at or above
the cap later trials record `budget-exhausted`; incomplete spend evidence
keeps its row, stops further inference, and exits nonzero with
`budget-unmeasurable`).

```sh
PROFILE=pi-go-spark # or pi-go-flash, pi-go-ember, or pi-go-ember-free; one at a time
PRIVATE_DIR="/tmp/pi-eval-$PROFILE" # fresh private directory
mkdir -p "$PRIVATE_DIR"
printf '0\n' > "$PRIVATE_DIR/spend.txt" # initialized once to zero per profile

export FORGE=github
# Fake credentials in tests; operator Go key only for the private run.
# Reject unexpected destinations locally (allowlist is the route endpoint).
export OPENCODE_API_KEY='<go-key>'
export JUMI_PI_PROFILES_FILE="$PRIVATE_DIR/profiles.json"
export JUMI_PI_ALLOWED_ROUTES="$PROFILE"

# One runner slot, one explicit Pi route, --trials 3 on both commands.
bun run src/worker_eval.ts --harness pi --pi-route "$PROFILE" \
  --fixture done-while-ci-pending --trials 3 --out "$PRIVATE_DIR/worker" \
  --budget-usd 1 --spend-file "$PRIVATE_DIR/spend.txt"
# Start review only after a successful worker and valid handoff state;
# missing state, a failed command, or an interruption ends the sequence.
bun run src/review_eval.ts --harness pi --pi-route "$PROFILE" \
  --fixture adult-boundary --trials 3 --out "$PRIVATE_DIR/review" \
  --budget-usd 1 --spend-file "$PRIVATE_DIR/spend.txt"
```

Each record reports route, provider/model, effort, payer, trial, verdict,
duration and usage/cache when known. Quota, unavailable service and
infrastructure errors stay inconclusive and distinct from model failures.
Unknown token counts stay `null`, never zero; retained counts may be partial,
and unknown-spend Pi rows whose receipt capture ran carry the raw
`spendDiagnostic` artifact documented in README.

Spend carries model identity: Flash and both Ember variants price from
explicit provider allowance only (including a reported zero); without
trustworthy pricing under a budget the run stops as unmeasurable (persisted
as `budget-unmeasurable`, not a numeric subtotal). Paid Ember's paid catalog
costs ($0.07 / $0.002 / $0.35 per million tokens) are model identity, never a
list estimate, and no Spark estimate or free SKU is applied to a candidate.
Spark keeps list-estimate accounting for this private comparison only; the
nightly release gate runs Flash at `max` and never substitutes Spark.
