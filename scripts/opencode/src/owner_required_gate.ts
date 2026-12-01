/**
 * Router-identical required-owner resolution for worker/review denial (#1028).
 *
 * Split from `owner_denial.ts` for the file-size ratchet: a required owner
 * is an owner listed in `JUMI_CONFIG_REQUIRED_OWNERS` **or** served via the
 * deployment allowlist. The admission/automerge gate
 * (`resolveOwnerGateRequired` in `owner_gate.ts`) resolves it as: an explicit
 * `ownerRequired` wins, otherwise an explicit `ownerPolicy` (deployment
 * allowlist) decides, otherwise the `JUMI_CONFIG_REQUIRED_OWNERS` list
 * decides. Worker/review denial resolves the same way so a missing owner
 * file for an allowlisted-but-not-env-listed owner denies worker and review
 * runs exactly as it denies admission and automerge.
 */

import { isOwnerRequired, normalizeRequiredOwners, type OwnerPolicy, parseRequiredOwners } from "./owner_required.ts";

/** Required-owner list shape accepted by the denial loader (mirrors owner_settings). */
export type OwnerRequiredOwners =
  | readonly string[]
  | Set<string>
  | Record<string, string | undefined>
  | undefined
  | null;

/**
 * Router-identical required context for worker/review denial.
 * An explicit `ownerRequired` wins; otherwise `ownerPolicy` (deployment
 * allowlist) wins; otherwise the required-owners list decides.
 */
export interface OwnerDenialGate {
  /** Explicit required flag; wins over every list (mirrors `resolveOwnerGateRequired`). */
  ownerRequired?: boolean;
  /** Deployment allowlist; wins over `JUMI_CONFIG_REQUIRED_OWNERS` (mirrors `resolveOwnerGateRequired`). */
  ownerPolicy?: OwnerPolicy;
}

function requiredSetFromGateOpt(requiredOwners: OwnerRequiredOwners): Set<string> {
  if (!requiredOwners) return new Set(parseRequiredOwners(process.env));
  if (requiredOwners instanceof Set) return requiredOwners;
  if (Array.isArray(requiredOwners)) return normalizeRequiredOwners(requiredOwners);
  return new Set(parseRequiredOwners(requiredOwners as Record<string, string | undefined>));
}

function splitAllowlistEnv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Deployment allowlist policy derived from the environment: the same
 * `*_ALLOWED_ORGS` / `*_ALLOWED_REPOS` variables the deployment config
 * (`loadForgeBind` in `config.ts`) builds its `OwnerPolicy` from. Lets
 * queued worker/review jobs resolve the allowlist half of "required" even
 * when their options carry no explicit policy. Returns undefined when no
 * allowlist variable names anything (then the required-owners list decides).
 *
 * Mirrors `loadForgeBind` defaults: a non-GitHub deployment (Gitea is the
 * default when `FORGE` is unset, matching `parseForge`) serves `kirmanak`
 * when `GITEA_ALLOWED_ORGS` is unset or empty. The union across both forges
 * keeps the fallback fail-closed; the router's forge-specific policy is
 * always a subset, so every router-denied owner is denied here too.
 */
export function ownerPolicyFromEnv(env: Record<string, string | undefined> = process.env): OwnerPolicy | undefined {
  const forge = (env.FORGE ?? "").trim().toLowerCase();
  const giteaDefaultOrgs = forge === "github" || env.GITEA_ALLOWED_ORGS ? [] : ["kirmanak"];
  const allowedOrgs = [
    ...splitAllowlistEnv(env.GITHUB_ALLOWED_ORGS),
    ...splitAllowlistEnv(env.GITEA_ALLOWED_ORGS),
    ...giteaDefaultOrgs,
  ];
  const allowedRepos = [...splitAllowlistEnv(env.GITHUB_ALLOWED_REPOS), ...splitAllowlistEnv(env.GITEA_ALLOWED_REPOS)];
  if (allowedOrgs.length === 0 && allowedRepos.length === 0) return undefined;
  return { allowedOrgs, allowedRepos };
}

/**
 * Build the denial gate policy from a deployment config object (worker and
 * server wiring). Returns undefined when the deployment names no allowlist
 * (then the required-owners list decides, as before).
 */
export function ownerPolicyFromConfig(
  config: { allowedOrgs?: readonly string[]; allowedRepos?: readonly string[] } | undefined | null
): OwnerPolicy | undefined {
  if (!config) return undefined;
  const allowedOrgs = [...(config.allowedOrgs ?? [])];
  const allowedRepos = [...(config.allowedRepos ?? [])];
  if (allowedOrgs.length === 0 && allowedRepos.length === 0) return undefined;
  return { allowedOrgs, allowedRepos };
}

/**
 * Spreadable owner-policy field for worker/server wiring (`...ownerPolicyField(config)`).
 * Emits `{ ownerPolicy }` from the deployment allowlist, or nothing when the
 * deployment names no allowlist (then the required-owners list decides).
 */
export function ownerPolicyField(
  config: { allowedOrgs?: readonly string[]; allowedRepos?: readonly string[] } | undefined | null
): { ownerPolicy: OwnerPolicy } | Record<string, never> {
  const policy = ownerPolicyFromConfig(config);
  return policy ? { ownerPolicy: policy } : {};
}

/**
 * Whether a missing owner file denies: router-identical precedence (explicit
 * flag wins, then an explicitly threaded allowlist, mirroring
 * `resolveOwnerGateRequired`). Without an explicit gate the fallback is
 * fail-closed either way: the environment allowlist (including the Gitea
 * default) *or* the required-owners list names the owner, so queued
 * worker/review jobs without a threaded policy still stop for every
 * router-denied owner and for every explicitly listed one.
 */
export function isMissingRequiredOwner(
  owner: string,
  requiredOwners: OwnerRequiredOwners,
  gate?: OwnerDenialGate | undefined | null
): boolean {
  if (gate?.ownerRequired !== undefined) return gate.ownerRequired;
  if (gate?.ownerPolicy) return isOwnerRequired(owner, gate.ownerPolicy);
  const envPolicy = ownerPolicyFromEnv();
  if (envPolicy && isOwnerRequired(owner, envPolicy)) return true;
  return isOwnerRequired(owner, requiredSetFromGateOpt(requiredOwners));
}
