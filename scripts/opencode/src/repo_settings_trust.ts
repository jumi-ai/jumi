/**
 * Trusted-sender trust resolution for repository settings (split from
 * `repo_settings.ts` under the file-size ratchet).
 *
 * Pure base-plus-additions-plus-cap resolution: the repository's
 * `trusted_senders` when set, otherwise the owner file's (see #1029),
 * otherwise the deployment list (`TRUSTED_SENDER_LOGINS`).
 * `additional_trusted_senders` appends to that base and the deployment list,
 * when set, caps the combination, so the key never widens the deployment
 * ceiling. No base anywhere ignores the additions (`undefined`,
 * write-access fallback). Matching stays case-insensitive whole-login at
 * the check site.
 */

import type { RepoSettingsLoad } from "./repo_settings.ts";

/**
 * Keys the owner file may not set (see #1026, #1029). `setup`, `verify`,
 * `conflict_regenerate`, and `review_exclude` describe one codebase, and
 * `additional_trusted_senders` is repository-only: the owner file sets the
 * base list (`trusted_senders`), never the additions. An owner file
 * containing any of them is invalid. Single source of truth: `owner_settings.ts`
 * re-exports this list and `parseOwnerSettingsText` rejects every entry.
 */
export const OWNER_DISALLOWED_KEYS: readonly string[] = [
  "setup",
  "verify",
  "conflict_regenerate",
  "review_exclude",
  "additional_trusted_senders",
];

/** Whether a top-level `.jumi.yml` key is rejected in the owner file. */
export function isOwnerDisallowedKey(key: string): boolean {
  return (OWNER_DISALLOWED_KEYS as readonly string[]).includes(key);
}

/**
 * First owner-disallowed key present in a parsed YAML record, in
 * `OWNER_DISALLOWED_KEYS` order. Presence is `value !== undefined`, the same
 * rule the owner/repo merge uses, so snapshot validation and effective
 * settings never fork on a repository-only key.
 */
export function firstOwnerDisallowedKey(record: Record<string, unknown>): string | undefined {
  for (const key of OWNER_DISALLOWED_KEYS) {
    if (record[key] !== undefined) return key;
  }
  return undefined;
}

/** Shared rejection reason for an owner file that sets a repository-only key. */
export function ownerDisallowedKeyError(key: string): string {
  return `"${key}" may not be set in the owner file`;
}

/** Options for {@link effectiveTrustedSenderLogins} beyond the two today. */
export interface EffectiveTrustedSenderOptions {
  /** Owner-file base list (see #1029). Absent until the owner layer lands. */
  ownerLogins?: readonly string[] | undefined | null;
  /** Called when `additional_trusted_senders` is ignored (no base anywhere). */
  log?: ((message: string) => void) | undefined;
}

/**
 * Effective trusted senders for a repository. The base list is the
 * repository's `trusted_senders` when set, otherwise the owner file's
 * (see #1029), otherwise the deployment list (`TRUSTED_SENDER_LOGINS`).
 * `additional_trusted_senders` appends to that base (case-insensitive
 * duplicates dropped, base order then additions order); the deployment list,
 * when set, then caps the combination (intersection), so the key never
 * widens the deployment ceiling — with only the env list as the base it
 * adds nothing new. When the deployment leaves it unset, the combination is
 * the list (listing is the admit, same as the env list today, no forge
 * permission lookup). No base anywhere (no repository, owner, or deployment
 * list) ignores the additions and returns no list (`undefined`,
 * write-access fallback): the key never mixes "listed" with "anyone with
 * write access". Combining otherwise valid policies can yield an explicitly
 * empty effective list (`[]`, no eligible senders): the deployment ceiling
 * stays authoritative and the empty list denies everyone without a forge
 * lookup. A repository file that is invalid, missing, or unreadable discards
 * its entries: the valid owner list applies when there is one, then the
 * non-blank deployment cap, so an invalid file never widens access. An
 * invalid error that names the owner file (merged owner/repo collision, or
 * owner error with no repository file) denies instead (`[]`, no eligible
 * senders). Blank
 * deployment entries are ignored (blank-only counts as unset). Matching stays
 * case-insensitive whole-login at the check site.
 */
export function effectiveTrustedSenderLogins(
  deployerLogins: readonly string[] | undefined | null,
  settings: RepoSettingsLoad,
  ownerOrOpts?: readonly string[] | undefined | null | EffectiveTrustedSenderOptions,
  maybeLog?: (message: string) => void
): readonly string[] | undefined {
  let ownerLogins: readonly string[] | undefined | null;
  let log: ((message: string) => void) | undefined;
  if (typeof ownerOrOpts === "function") {
    log = ownerOrOpts as (message: string) => void;
  } else if (Array.isArray(ownerOrOpts)) {
    ownerLogins = ownerOrOpts;
  } else if (ownerOrOpts != null && typeof ownerOrOpts === "object") {
    const opts = ownerOrOpts as EffectiveTrustedSenderOptions;
    ownerLogins = opts.ownerLogins;
    log = opts.log;
  }
  if (maybeLog !== undefined) log = maybeLog;
  const deployer = [...(deployerLogins ?? [])].filter((entry) => entry.trim() !== "");
  const hasDeployer = deployer.length > 0;
  const ownerForInvalid = ownerLogins == null ? undefined : [...ownerLogins].filter((entry) => entry.trim() !== "");
  if (settings.state !== "valid") {
    // Owner-named invalid results fail closed (empty list, no eligible
    // senders) so one owner typo or owner/repo collision never widens a
    // repository's own narrow list to the deployer ceiling. Other
    // invalid/missing/unreadable repository files discard their entries:
    // the valid owner list applies when there is one, then the non-blank
    // env cap. A repository error with a valid owner default names the
    // owner file (so `mode` still fails closed to `off`) but keeps the
    // trust fallback here: the `"default not applied"` marker is not a
    // deny. Additions from an unusable repository file are ignored with
    // the file.
    if (
      settings.state === "invalid" &&
      settings.error.includes("owner file") &&
      !settings.error.includes("default not applied")
    )
      return [];
    if ((ownerForInvalid ?? []).length > 0) {
      if (!hasDeployer) return [...(ownerForInvalid as string[])];
      const deployerKeys = new Set(deployer.map((entry) => entry.trim().toLowerCase()));
      return (ownerForInvalid as string[]).filter((entry) => deployerKeys.has(entry.trim().toLowerCase()));
    }
    return hasDeployer ? deployer : undefined;
  }
  const repo = settings.trustedSenders;
  const additions = settings.additionalTrustedSenders;
  const hasAdditions = (additions ?? []).length > 0;
  const owner = ownerLogins == null ? undefined : [...ownerLogins].filter((entry) => entry.trim() !== "");
  const hasOwner = (owner ?? []).length > 0;
  const hasRepo = repo !== undefined;
  let base: string[] | undefined;
  if (hasRepo) base = [...(repo as string[])];
  else if (hasOwner) base = [...(owner as string[])];
  else if (hasDeployer) base = [...deployer];
  else base = undefined;
  if (base === undefined) {
    if (hasAdditions) {
      log?.(
        `additional_trusted_senders ignored: no base trusted-sender list ` +
          `(no repository, owner, or deployment list), falling back to write access`
      );
    }
    return hasDeployer ? deployer : undefined;
  }
  const seen = new Set<string>();
  const combined: string[] = [];
  for (const entry of base) {
    const key = entry.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    combined.push(entry.trim());
  }
  for (const entry of additions ?? []) {
    const key = entry.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    combined.push(entry.trim());
  }
  if (!hasDeployer) return combined;
  const deployerKeys = new Set(deployer.map((entry) => entry.trim().toLowerCase()));
  return combined.filter((entry) => deployerKeys.has(entry.trim().toLowerCase()));
}
