import { RUNNER_AUTH_API_KEY } from "./claude_credentials.ts";
import { type NamedRunner, type RunnerStamp, runnerStamp } from "./runners.ts";

export function provenanceRunnerKey(runner: RunnerStamp): string {
  const level = runner.effort ?? runner.variant ?? "";
  // The credential is part of the identity: two catalog entries may share
  // type, model and effort and differ only in billing (subscription token vs
  // API key), and both must be recorded. The public stamp and the
  // independence family ignore it (see `independenceIdentityKey`).
  return `${runner.type}|${runner.model}|${level}|${runner.auth ?? ""}`;
}

export function normalizeRunnerStamp(runner: RunnerStamp): RunnerStamp | undefined {
  const type = (runner.type ?? "").trim();
  const model = (runner.model ?? "").trim();
  if (!type || !model) return undefined;
  const effort = typeof runner.effort === "string" && runner.effort ? runner.effort : undefined;
  const variant = typeof runner.variant === "string" && runner.variant ? runner.variant : undefined;
  const auth = runner.auth === RUNNER_AUTH_API_KEY ? RUNNER_AUTH_API_KEY : undefined;
  if (effort) return auth ? { type, model, effort, auth } : { type, model, effort };
  if (variant) return auth ? { type, model, variant, auth } : { type, model, variant };
  return auth ? { type, model, auth } : { type, model };
}

export function mergeContributors(existing: RunnerStamp[], incoming: RunnerStamp[]): RunnerStamp[] {
  const seen = new Set<string>();
  const out: RunnerStamp[] = [];
  for (const runner of [...existing, ...incoming]) {
    const normalized = normalizeRunnerStamp(runner);
    if (!normalized) continue;
    const key = provenanceRunnerKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

export function runnerStampsFromChain(chain: readonly NamedRunner[], uptoIndex?: number): RunnerStamp[] {
  const end = uptoIndex == null ? chain.length - 1 : Math.min(uptoIndex, chain.length - 1);
  const out: RunnerStamp[] = [];
  for (let i = 0; i <= end; i++) {
    const entry = chain[i];
    if (!entry) continue;
    out.push(runnerStamp(entry));
  }
  return out;
}

export function narrowedContributors(
  runners: readonly NamedRunner[],
  uptoIndex: number,
  excluded: ReadonlySet<NamedRunner>
): RunnerStamp[] {
  const out: RunnerStamp[] = [];
  const seen = new Set<string>();
  const end = Math.min(uptoIndex, runners.length - 1);
  for (let i = 0; i <= end; i++) {
    const entry = runners[i];
    if (!entry || excluded.has(entry)) continue;
    const stamp = runnerStamp(entry);
    const key = `${stamp.type}|${stamp.model}|${stamp.effort ?? stamp.variant ?? ""}|${stamp.auth ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(stamp);
  }
  return out;
}

export function chainIndexForRunner(chain: readonly NamedRunner[], runner: RunnerStamp): number | undefined {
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
