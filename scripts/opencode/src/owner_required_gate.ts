/**
 * Router-identical required-owner resolution for worker/review denial (#1028, #1123).
 *
 * Split from `owner_denial.ts` for the file-size ratchet: a required owner
 * is an owner listed in `JUMI_CONFIG_REQUIRED_OWNERS` only. Being served
 * via the deployment allowlist never makes an owner required on its own.
 * The admission/automerge gate (`resolveOwnerGateRequired` in
 * `owner_gate.ts`) resolves it as: an explicit `ownerRequired` wins,
 * otherwise the `JUMI_CONFIG_REQUIRED_OWNERS` list decides. Worker/review
 * denial resolves the same way so a missing owner file for a
 * non-env-listed owner changes nothing everywhere.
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
 * An explicit `ownerRequired` wins; otherwise the required-owners list
 * (`JUMI_CONFIG_REQUIRED_OWNERS`) decides. The deployment allowlist never
 * decides: `ownerPolicy` is a legacy threaded field and is ignored for the
 * required-owner decision.
 */
export interface OwnerDenialGate {
  /** Explicit required flag; wins over the required-owners list (mirrors `resolveOwnerGateRequired`). */
  ownerRequired?: boolean;
  /**
   * Legacy deployment allowlist field. Ignored for the required-owner
   * decision (required is `JUMI_CONFIG_REQUIRED_OWNERS` only). Kept so
   * existing callers keep compiling; new code should not set it.
   */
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
 * Legacy deployment allowlist policy derived from the environment.
 *
 * Kept for compatibility only: the allowlist never makes an owner required
 * (required is `JUMI_CONFIG_REQUIRED_OWNERS` only), so this helper is no
 * longer consulted by the required-owner decision. New code should not call
 * it for gating.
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
 * Legacy helper: build a deployment allowlist policy from a deployment
 * config object. Kept for compatibility; ignored by the required-owner
 * decision.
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
 * Legacy spreadable owner-policy field for worker/server wiring.
 * Still emits `{ ownerPolicy }` from the deployment allowlist so existing
 * callers keep threading it, but the value is ignored by the
 * required-owner decision (required is `JUMI_CONFIG_REQUIRED_OWNERS` only).
 */
export function ownerPolicyField(
  config: { allowedOrgs?: readonly string[]; allowedRepos?: readonly string[] } | undefined | null
): { ownerPolicy: OwnerPolicy } | Record<string, never> {
  const policy = ownerPolicyFromConfig(config);
  return policy ? { ownerPolicy: policy } : {};
}

/**
 * Whether a missing owner file denies: an explicit `ownerRequired` flag
 * wins where the caller supplies one, otherwise the
 * `JUMI_CONFIG_REQUIRED_OWNERS` list decides. The deployment allowlist
 * (explicit `gate.ownerPolicy` or the `*_ALLOWED_*` environment) never
 * decides: allowlisted-but-not-env-listed owners are not required.
 */
export function isMissingRequiredOwner(
  owner: string,
  requiredOwners: OwnerRequiredOwners,
  gate?: OwnerDenialGate | undefined | null
): boolean {
  if (gate?.ownerRequired !== undefined) return gate.ownerRequired;
  // Legacy `ownerPolicy` (explicit or environment-derived) is deliberately
  // ignored: allowlists only decide which repositories the factory serves.
  void gate?.ownerPolicy;
  return isOwnerRequired(owner, requiredSetFromGateOpt(requiredOwners));
}
