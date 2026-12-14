# Pi Go eval comparison (operator procedure)

Offline only. No live inference results are published, no production forge
reads/writes, no real repository data.

## Profiles

- `pi-go-spark` (`muse-spark-1.3-contributor`, unchanged baseline, zen endpoint, no explicit effort)
- `pi-go-flash` (`deepseek-v4.1-flash`, `max`, `standard`, `go-pool`)
- `pi-go-ember` (`muse-ember-1.1-free`, `max`, `free`, `go-ember-free`)

Each candidate bills `go-subscription`, credential `env:OPENCODE_API_KEY`,
endpoint `https://opencode.ai/inference/go`, scopes `["public"]`, explicit
`FORGE=github`. Only the exact selected profile runs. No fallback during
measurement. Default is one explicitly selected allowlisted profile per
invocation (`--pi-route <profile>`); without it the run uses the first
allowlisted profile (preserved single-Spark). An unnamed run with a candidate
first is refused before inference (zero requests).

Every hop builds the production SDK session once for the invoked route with
its session id and thinking level.

## Reproducible run (same worker case plus both review halves)

Separate local outputs, one shared spend file:

```sh
export FORGE=github
export OPENCODE_API_KEY='<go-key>'
export JUMI_PI_PROFILES_FILE=/tmp/pi-profiles.json
export JUMI_PI_ALLOWED_ROUTES=pi-go-spark,pi-go-flash,pi-go-ember

for route in pi-go-spark pi-go-flash pi-go-ember; do
  bun run src/worker_eval.ts --harness pi --pi-route "$route" \
    --fixture done-while-ci-pending --out "/tmp/eval-worker-$route" \
    --spend-file /tmp/eval-spend.txt
  bun run src/review_eval.ts --harness pi --pi-route "$route" \
    --fixture adult-boundary --out "/tmp/eval-review-$route" \
    --spend-file /tmp/eval-spend.txt
done
```

Each record reports route, provider/model, effort, payer, trial, verdict,
duration and usage/cache when known. Quota, unavailable service and
infrastructure errors stay inconclusive and distinct from model failures.
Missing usage is unknown (`null`), never zero.

Spend carries model identity: Flash/Ember price from explicit provider
allowance only (including a reported zero); without trustworthy pricing
under a budget the run stops as unmeasurable (persisted as
`budget-unmeasurable`, not a numeric subtotal). Spark keeps list-estimate
accounting and the nightly path.
