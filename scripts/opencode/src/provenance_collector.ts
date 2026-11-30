import { RUNNER_AUTH_API_KEY } from "./claude_credentials.ts";
import type { EngineResult } from "./engine.ts";
import { thrownChainIndex, thrownRunner } from "./engine.ts";
import {
  chainIndexForRunner,
  mergeContributors,
  normalizeRunnerStamp,
  runnerStampsFromChain,
} from "./provenance_contributors.ts";
import type { NamedRunner, RunnerStamp } from "./runners.ts";
import { runnerStamp } from "./runners.ts";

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
    return this.contributors.length === 0 && this.publisher == null;
  }
}
