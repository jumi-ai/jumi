/**
 * Marker for a recognized GitHub limit raised while resolving owner settings
 * on the deferring path. The tick treats it as a visibility rate failure even
 * when the row carried no prior visibility wait marker.
 */
import { isGithubRateLimitError, isGithubRateLimitWaitError } from "./github_rate_limit.ts";

const deferredOwnerLimits = new WeakSet<object>();

export function isGithubLimit(err: unknown): boolean {
  return isGithubRateLimitError(err) || isGithubRateLimitWaitError(err);
}

export function markDeferredOwnerRateLimit<T>(err: T): T {
  if (err && (typeof err === "object" || typeof err === "function")) {
    deferredOwnerLimits.add(err as object);
  }
  return err;
}

export function isDeferredOwnerRateLimit(err: unknown): boolean {
  return Boolean(
    err && (typeof err === "object" || typeof err === "function") && deferredOwnerLimits.has(err as object)
  );
}
