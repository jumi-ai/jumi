import { errorMessage } from "./util/error.ts";

/**
 * Where a native dependency read failed. Attached to the thrown error.
 *
 * Split from `dependencies.ts` for the file-size ratchet: the blocker walk
 * stays there, the failure attribution lives here.
 */
type DependencyReadContext = {
  owner: string;
  repo: string;
  /** Issue number for `listIssueDependencies`, undefined for repo-wide `listOpenPulls`. */
  number?: number;
  operation: "listIssueDependencies" | "listOpenPulls";
};

const DEPENDENCY_READ_CONTEXT = Symbol.for("jumi.dependencyReadContext");

export function enrichDependencyReadError(err: unknown, context: DependencyReadContext): Error {
  const base = err instanceof Error ? err : new Error(errorMessage(err));
  try {
    Object.defineProperty(base, DEPENDENCY_READ_CONTEXT, { value: context, enumerable: false });
  } catch {
    // Never fail the read path on property definition.
  }
  return base;
}

function dependencyReadContextOf(err: unknown): DependencyReadContext | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const context = (err as Record<symbol, unknown>)[DEPENDENCY_READ_CONTEXT];
  if (!context || typeof context !== "object") return undefined;
  const row = context as Partial<DependencyReadContext>;
  if (typeof row.owner !== "string" || typeof row.repo !== "string") return undefined;
  if (row.operation !== "listIssueDependencies" && row.operation !== "listOpenPulls") return undefined;
  if (row.number !== undefined && (!Number.isFinite(row.number) || (row.number as number) <= 0)) return undefined;
  return row as DependencyReadContext;
}

/** Status code from a forge request error message (`→ 403:`), when present. */
function dependencyReadStatusOf(err: unknown): number | undefined {
  const text = errorMessage(err);
  const match = text.match(/→\s*(\d{3})\b/);
  if (!match) return undefined;
  const status = Number(match[1]);
  return Number.isFinite(status) ? status : undefined;
}

/**
 * Retryable first-run skip reason for a failed native dependency read.
 * Names the root issue the worker was picked up for, the failed operation
 * with the affected issue or repo, and the available status. Never starts
 * with `blocked on ` so unknown stays distinct from a confirmed blocker.
 */
export function dependencyReadFailureReason(
  rootOwner: string,
  rootRepo: string,
  rootNumber: number,
  err: unknown
): string {
  const context = dependencyReadContextOf(err);
  const status = dependencyReadStatusOf(err);
  const affected = context
    ? context.number !== undefined
      ? `${context.owner}/${context.repo}#${context.number}`
      : `${context.owner}/${context.repo}`
    : `${rootOwner}/${rootRepo}#${rootNumber}`;
  const operation = context?.operation ?? "listIssueDependencies";
  const statusText = status !== undefined ? ` → ${status}` : "";
  return `failed to load dependencies for ${rootOwner}/${rootRepo}#${rootNumber} (${operation} ${affected}${statusText}): ${errorMessage(err)}`;
}
