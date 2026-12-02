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
 * Whether `owner` is a required owner (#1123: `JUMI_CONFIG_REQUIRED_OWNERS` only).
 *
 * Two call shapes share this name (one function, union parameter):
 * - required-owner set/list (`Set<string> | readonly string[]`): the only
 *   shape gates consult. An owner is required only when the deployment
 *   names it in `JUMI_CONFIG_REQUIRED_OWNERS`. A missing owner file for a
 *   required owner blocks like invalid/unreadable; missing for anyone else
 *   changes nothing.
 * - allowlist policy (`OwnerPolicy` with `allowedOrgs` / `allowedRepos`):
 *   legacy shape kept for compatibility. Gates no longer consult it; being
 *   served via the deployment allowlist never makes an owner required.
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
  // Legacy allowlist shape (#1123): being served via the deployment
  // allowlist never makes an owner required. Always false so no caller can
  // reintroduce allowlist-decides-required through this overload.
  void owner;
  void required;
  return false;
}
