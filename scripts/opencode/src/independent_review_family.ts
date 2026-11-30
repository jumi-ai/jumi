import type { IndependentReviewConfig, RunnerStamp } from "./runners.ts";

/** Family identity ignores effort/variant AND credential: a subscription Claude
 * and an API-key Claude on the same model are the same writer. Same family
 * across levels or billing stays one family. Nothing is guessed from harness,
 * provider prefix, or fuzzy model-name matching. */
function independenceIdentityKey(type: string, model: string): string {
  return `${type.trim().toLowerCase()}|${model.trim()}`;
}

export function identityKeyOfStamp(stamp: RunnerStamp): string | undefined {
  const type = (stamp.type ?? "").trim();
  const model = (stamp.model ?? "").trim();
  if (!type || !model) return undefined;
  return independenceIdentityKey(type, model);
}

function identityKeyOfRunner(runner: { type?: string; model: string }): string | undefined {
  const type = (runner.type ?? "opencode").trim();
  const model = (runner.model ?? "").trim();
  if (!type || !model) return undefined;
  return independenceIdentityKey(type, model);
}

export function describeIdentity(type: string, model: string): string {
  return `${type.trim()}:${model.trim()}`;
}

export function buildFamilyMap(policy: IndependentReviewConfig): Map<string, string> {
  const map = new Map<string, string>();
  for (const [family, members] of Object.entries(policy.groups)) {
    for (const member of members) {
      const key = independenceIdentityKey(member.type, member.model);
      const owner = map.get(key);
      if (owner && owner !== family) {
        throw new Error(
          `Invalid JUMI_RUNNERS_FILE: independence identity ${member.type}:${member.model} in contradictory groups ${owner} and ${family}`
        );
      }
      map.set(key, family);
    }
  }
  return map;
}

export function familyOfStamp(stamp: RunnerStamp, familyMap: Map<string, string>): string | undefined {
  const key = identityKeyOfStamp(stamp);
  if (!key) return undefined;
  return familyMap.get(key);
}

export function familyOfRunner(
  runner: { type?: string; model: string },
  familyMap: Map<string, string>
): string | undefined {
  const key = identityKeyOfRunner(runner);
  if (!key) return undefined;
  return familyMap.get(key);
}

/** True when the stamp's independence family is one of the writer families. */
export function isWriterFamilyRunner(
  policy: IndependentReviewConfig,
  writerFamilies: readonly string[],
  runner: { type?: string; model: string }
): boolean {
  if (writerFamilies.length === 0) return false;
  try {
    const family = familyOfRunner(runner, buildFamilyMap(policy));
    return family != null && writerFamilies.includes(family);
  } catch {
    return false;
  }
}
