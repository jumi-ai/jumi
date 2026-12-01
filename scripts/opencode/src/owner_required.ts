/**
 * Required-owner helpers for the owner settings file (#1026, #1028).
 *
 * Split from `owner_settings.ts` for the file-size ratchet: which owners
 * must have a readable owner file (`JUMI_CONFIG_REQUIRED_OWNERS`) and which
 * owners the deployment serves (allowlist policy). Pure functions, no
 * imports from `owner_settings.ts` (no cycle); `owner_settings.ts`
 * re-exports this module so existing importers keep working.
 */

/** Deployment setting listing owners that must have a readable owner file. */
export const OWNER_REQUIRED_ENV = "JUMI_CONFIG_REQUIRED_OWNERS";

export interface OwnerPolicy {
  giteaUrl?: string;
  allowedOrgs: readonly string[];
  allowedRepos: readonly string[];
}

/** Parse `JUMI_CONFIG_REQUIRED_OWNERS` into lowercase owner logins. */
export function parseRequiredOwners(env: Record<string, string | undefined> = process.env): string[] {
  const raw = env[OWNER_REQUIRED_ENV];
  if (!raw) return [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const login = part.trim().toLowerCase();
    if (!login || seen.has(login)) continue;
    seen.add(login);
  }
  return [...seen];
}

/** Parse required owners from an already-split list (tests and callers). */
export function normalizeRequiredOwners(list: readonly string[] | undefined | null): Set<string> {
  const out = new Set<string>();
  for (const entry of list ?? []) {
    const login = entry.trim().toLowerCase();
    if (login) out.add(login);
  }
  return out;
}

/**
 * Whether `owner` is a required owner.
 *
 * Two call shapes share this name (one function, union parameter):
 * - required-owner set/list (`Set<string> | readonly string[]`), used by the
 *   `#1026` snapshot loaders (`JUMI_CONFIG_REQUIRED_OWNERS` semantics). A
 *   missing owner file for a required owner blocks like invalid/unreadable;
 *   missing for anyone else changes nothing.
 * - allowlist policy (`OwnerPolicy` with `allowedOrgs` / `allowedRepos`),
 *   used by the `#1028` admission/automerge gate: Jumi is configured to
 *   serve the owner when it is allowlisted directly or via a repo entry.
 */
export function isOwnerRequired(
  owner: string,
  required: Set<string> | readonly string[] | OwnerPolicy | undefined | null
): boolean {
  if (!required) return false;
  if (required instanceof Set) {
    return required.has(owner.trim().toLowerCase());
  }
  if (Array.isArray(required)) {
    const needle = owner.trim().toLowerCase();
    return required.some((entry) => entry.trim().toLowerCase() === needle);
  }
  const policy = required as OwnerPolicy;
  if (!Array.isArray((policy as OwnerPolicy).allowedOrgs) && !Array.isArray((policy as OwnerPolicy).allowedRepos)) {
    return false;
  }
  const needle = owner.toLowerCase();
  if ((policy.allowedOrgs ?? []).some((entry) => entry.trim().toLowerCase() === needle || entry.trim() === "*")) {
    return true;
  }
  for (const entry of policy.allowedRepos ?? []) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed === "*" || trimmed === "*/*") return true;
    const slash = trimmed.indexOf("/");
    if (slash < 0) {
      if (trimmed.toLowerCase() === needle) return true;
      continue;
    }
    const entryOwner = trimmed.slice(0, slash).toLowerCase();
    if (entryOwner === needle || entryOwner === "*") return true;
  }
  return false;
}
