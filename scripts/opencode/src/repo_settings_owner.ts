/**
 * Owner-file inheritance for `.jumi.yml`.
 *
 * Split out of `repo_settings.ts` so that file stays within the file-size
 * ratchet: this module merges the `<owner>/jumi-config` owner file with the
 * repository file and loads the effective settings. `repo_settings.ts`
 * re-exports the public surface so existing importers keep working.
 */

import { isNotFoundError } from "./forge_errors.ts";
import {
  assembleSettings,
  defaultRepoSettingsFromRegistry,
  parseRepoSettingsText,
  parserErrorMessage,
  REPO_SETTINGS_PATH,
  REPO_SETTINGS_REGISTRY,
  type RepoSettings,
  type RepoSettingsLoad,
  type RepoSettingsParse,
} from "./repo_settings_registry.ts";
import type { CiGateWait } from "./repo_settings_shared.ts";

/** Owner-level defaults repository: `<owner>/jumi-config` holds the owner `.jumi.yml`. */
const OWNER_SETTINGS_REPO = "jumi-config";

/** Owner file name: same `.jumi.yml`, read from the owner repo's default branch. */
const OWNER_SETTINGS_PATH = REPO_SETTINGS_PATH;

/**
 * Repository-only keys: read only from the repository file. The owner file
 * must not set them (`#1026`); an owner file that does is invalid.
 */
const REPO_ONLY_KEYS: ReadonlySet<string> = new Set([
  "setup",
  "verify",
  "conflict_regenerate",
  "review_exclude",
  "additional_trusted_senders",
]);

/** Marker set on an effective load built while the repository file was unreadable. */
const REPO_UNREADABLE_MARKER = "__repoUnreadable";

/** Labels that can never match a real PR label: force no automerge schedule while unreadable. */
const UNREADABLE_AUTOMERGE_LABEL = "__jumi-unreadable-no-automerge__";
const UNREADABLE_NO_AUTOMERGE_LABEL = "__jumi-unreadable-no-noautomerge__";
/** Parse YAML text to a plain record for presence tracking. Returns undefined for empty text. */
function parseYamlRecord(text: string): { ok: true; record: Record<string, unknown> } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(text);
  } catch (err) {
    return { ok: false, error: parserErrorMessage(err) };
  }
  if (parsed === null || parsed === undefined) return { ok: true, record: {} };
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "top-level value must be a mapping" };
  }
  return { ok: true, record: parsed as Record<string, unknown> };
}

/** Top-level keys present in the YAML source (value !== undefined). Presence decides inheritance. */
function presentTopKeys(record: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) out.add(key);
  }
  return out;
}

/** First repo-only key present in an owner record, in registry order. */
function firstRepoOnlyKeyPresent(present: Set<string>): string | undefined {
  for (const def of REPO_SETTINGS_REGISTRY) {
    if (REPO_ONLY_KEYS.has(def.key) && present.has(def.key)) return def.key;
  }
  return undefined;
}

function ownerOnlyKeyError(key: string): string {
  return `"${key}" cannot be set in the owner file (owner file "${OWNER_SETTINGS_PATH}")`;
}

function bothFilesCollisionError(value: string): string {
  return `"automerge_label" and "no_automerge_label" must be different (owner file "${OWNER_SETTINGS_PATH}" and repository file "${REPO_SETTINGS_PATH}" combine to "${value}")`;
}

function unionLogins(first: readonly string[], second: readonly string[]): string[] {
  const out = [...first];
  const seen = new Set(first.map((entry) => entry.trim().toLowerCase()).filter(Boolean));
  for (const entry of second) {
    const key = entry.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(entry.trim());
  }
  return out;
}

function intersectLogins(ownerList: readonly string[], repoList: readonly string[]): string[] {
  const ownerKeys = new Set(ownerList.map((entry) => entry.trim().toLowerCase()));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of repoList) {
    const key = entry.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    if (!ownerKeys.has(key)) continue;
    seen.add(key);
    out.push(entry.trim());
  }
  return out;
}

/** Effective `ci_gate.wait` presence from a raw record plus its parsed settings. */
function ciWaitFromRaw(
  raw: Record<string, unknown> | undefined,
  settings: RepoSettings
): { present: boolean; wait?: CiGateWait } {
  if (!raw) return { present: false };
  const ciRaw = (raw as Record<string, unknown>)["ci_gate"];
  if (ciRaw === undefined) return { present: false };
  if (!ciRaw || typeof ciRaw !== "object" || Array.isArray(ciRaw)) return { present: false };
  const waitRaw = (ciRaw as Record<string, unknown>)["wait"];
  if (waitRaw === undefined) return { present: false };
  const wait = (settings as Record<string, unknown>)["ciGate"] as { wait?: CiGateWait } | undefined;
  if (!wait || typeof wait.wait !== "string") return { present: false };
  return { present: true, wait: wait.wait };
}

/**
 * Merge one owner file and one repository file to effective settings.
 * Precedence per key: built-in default, then the owner file, then the
 * repository file. Presence comes from the YAML source, so explicit
 * `false`/`0`/`[]` override while an omitted key inherits. `ci_gate`,
 * `timeouts` and `review_budget` merge sub-key by sub-key; every other
 * inheritable key replaces whole (except the protective `trusted_senders`,
 * `blocking_question_authors` and `followup_ignore_logins` rules, which
 * stay union/intersection). Repository-only keys come only from the
 * repository file. Cross-field label equality is checked on the effective
 * result. Texts that are `undefined`/`null` count as missing files.
 */
export function parseAndMergeOwnerRepoTexts(
  ownerText: string | undefined | null,
  repoText: string | undefined | null
): RepoSettingsParse {
  const ownerMissing = ownerText === undefined || ownerText === null;
  const repoMissing = repoText === undefined || repoText === null;
  if (ownerMissing && repoMissing) {
    return { ok: true, settings: defaultRepoSettingsFromRegistry() };
  }
  let ownerSettings: RepoSettings | undefined;
  let ownerRaw: Record<string, unknown> | undefined;
  let ownerPresent: Set<string> | undefined;
  if (!ownerMissing) {
    const rawParsed = parseYamlRecord(ownerText as string);
    if (!rawParsed.ok)
      return { ok: false, error: `owner file "${OWNER_SETTINGS_PATH}" is invalid: ${rawParsed.error}` };
    ownerRaw = rawParsed.record;
    ownerPresent = presentTopKeys(ownerRaw);
    const bad = firstRepoOnlyKeyPresent(ownerPresent);
    if (bad) return { ok: false, error: ownerOnlyKeyError(bad) };
    const parsed = parseRepoSettingsText(ownerText as string);
    if (!parsed.ok) return { ok: false, error: `owner file "${OWNER_SETTINGS_PATH}" is invalid: ${parsed.error}` };
    ownerSettings = parsed.settings;
  }
  let repoSettings: RepoSettings | undefined;
  let repoRaw: Record<string, unknown> | undefined;
  let repoPresent: Set<string> | undefined;
  if (!repoMissing) {
    const rawParsed = parseYamlRecord(repoText as string);
    if (!rawParsed.ok) return { ok: false, error: rawParsed.error };
    repoRaw = rawParsed.record;
    repoPresent = presentTopKeys(repoRaw);
    const parsed = parseRepoSettingsText(repoText as string);
    if (!parsed.ok) return parsed;
    repoSettings = parsed.settings;
  }
  const baseSettings = defaultRepoSettingsFromRegistry();
  const ownerVals = (ownerSettings ?? baseSettings) as unknown as Record<string, unknown>;
  const repoVals = (repoSettings ?? baseSettings) as unknown as Record<string, unknown>;
  const merged = new Map<string, unknown>();
  const present = new Set<string>();
  const ownerWait = ownerSettings && ownerRaw ? ciWaitFromRaw(ownerRaw, ownerSettings) : { present: false as const };
  const repoWait = repoSettings && repoRaw ? ciWaitFromRaw(repoRaw, repoSettings) : { present: false as const };
  for (const def of REPO_SETTINGS_REGISTRY) {
    const field = def.field;
    if (REPO_ONLY_KEYS.has(def.key)) {
      const has = repoPresent?.has(def.key) ?? false;
      if (has || def.presence === "required" || def.presence === "always") {
        merged.set(field, cloneSettingValue(repoVals[field]));
        present.add(field);
      } else if (repoVals[field] !== undefined) {
        merged.set(field, cloneSettingValue(repoVals[field]));
        present.add(field);
      }
      continue;
    }
    if (def.key === "trusted_senders") {
      const ownerHas = ownerPresent?.has(def.key) ?? false;
      const repoHas = repoPresent?.has(def.key) ?? false;
      const ownerList = ownerHas ? ((ownerVals[field] as string[] | undefined) ?? []) : undefined;
      const repoList = repoHas ? ((repoVals[field] as string[] | undefined) ?? []) : undefined;
      let value: string[] | undefined;
      if (ownerList !== undefined && repoList !== undefined) value = intersectLogins(ownerList, repoList);
      else if (ownerList !== undefined) value = [...ownerList];
      else if (repoList !== undefined) value = [...repoList];
      else value = undefined;
      merged.set(field, value);
      present.add(field);
      continue;
    }
    if (def.key === "blocking_question_authors") {
      const ownerList = ((ownerVals[field] as string[] | undefined) ?? []) as string[];
      const repoList = ((repoVals[field] as string[] | undefined) ?? []) as string[];
      const ownerHas = ownerPresent?.has(def.key) ?? false;
      const repoHas = repoPresent?.has(def.key) ?? false;
      const effectiveOwner = ownerHas || !ownerMissing ? ownerList : [];
      const effectiveRepo = repoHas || !repoMissing ? repoList : [];
      merged.set(field, unionLogins(effectiveOwner, effectiveRepo));
      present.add(field);
      continue;
    }
    if (def.key === "followup_ignore_logins") {
      const ownerHas = ownerPresent?.has(def.key) ?? false;
      const repoHas = repoPresent?.has(def.key) ?? false;
      const ownerList = ownerHas ? (((ownerVals[field] as string[] | undefined) ?? []) as string[]) : undefined;
      const repoList = repoHas ? (((repoVals[field] as string[] | undefined) ?? []) as string[]) : undefined;
      if (ownerList === undefined && repoList === undefined) {
        merged.set(field, undefined);
      } else {
        merged.set(field, unionLogins(ownerList ?? [], repoList ?? []));
      }
      present.add(field);
      continue;
    }
    if (def.key === "timeouts" || def.key === "review_budget") {
      const ownerMap = ((ownerVals[field] as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>;
      const repoMap = ((repoVals[field] as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>;
      merged.set(field, { ...ownerMap, ...repoMap });
      present.add(field);
      continue;
    }
    if (def.key === "ci_gate") {
      if (repoWait.present) {
        merged.set(field, { wait: (repoWait as { wait: CiGateWait }).wait });
        present.add(field);
      } else if (ownerWait.present) {
        merged.set(field, { wait: (ownerWait as { wait: CiGateWait }).wait });
        present.add(field);
      } else if (def.presence === "optional") {
        // Absent in both files: stay absent so `effectiveCiGateWait` falls back to required.
      } else {
        merged.set(field, cloneSettingValue(repoVals[field]));
        present.add(field);
      }
      continue;
    }
    const repoHas = repoPresent?.has(def.key) ?? false;
    const ownerHas = ownerPresent?.has(def.key) ?? false;
    if (repoHas) {
      merged.set(field, cloneSettingValue(repoVals[field]));
      present.add(field);
    } else if (ownerHas) {
      merged.set(field, cloneSettingValue(ownerVals[field]));
      present.add(field);
    } else if (def.presence === "required" || def.presence === "always") {
      merged.set(field, cloneSettingValue(repoVals[field]));
      present.add(field);
    } else if (repoVals[field] !== undefined) {
      merged.set(field, cloneSettingValue(repoVals[field]));
      present.add(field);
    }
  }
  const automergeLabel = merged.get("automergeLabel") as string;
  const noAutomergeLabel = merged.get("noAutomergeLabel") as string;
  if (
    typeof automergeLabel === "string" &&
    typeof noAutomergeLabel === "string" &&
    automergeLabel.toLowerCase() === noAutomergeLabel.toLowerCase()
  ) {
    const repoLabelsDiffer = (() => {
      const rl = repoVals["automergeLabel"] as string;
      const rn = repoVals["noAutomergeLabel"] as string;
      return typeof rl === "string" && typeof rn === "string" && rl.toLowerCase() !== rn.toLowerCase();
    })();
    const ownerLabelsDiffer = (() => {
      if (ownerMissing) return true;
      const ol = ownerVals["automergeLabel"] as string;
      const on = ownerVals["noAutomergeLabel"] as string;
      return typeof ol === "string" && typeof on === "string" && ol.toLowerCase() !== on.toLowerCase();
    })();
    if (repoLabelsDiffer && ownerLabelsDiffer) {
      return { ok: false, error: bothFilesCollisionError(automergeLabel) };
    }
    // A single file already invalid would have failed its own parse; a merged
    // collision built from two individually valid files still names both files.
    return { ok: false, error: bothFilesCollisionError(automergeLabel) };
  }
  return { ok: true, settings: assembleSettings(merged, present) };
}

function cloneSettingValue(value: unknown): unknown {
  if (Array.isArray(value)) return [...value];
  if (value !== null && typeof value === "object") return { ...(value as Record<string, unknown>) };
  return value;
}

/** True when an effective load was built while the repository file was unreadable. */
export function isRepoUnreadableMergedLoad(load: RepoSettingsLoad): boolean {
  if (load.state !== "valid") return false;
  return (load as Record<string, unknown>)[REPO_UNREADABLE_MARKER] === true;
}

export interface RepoSettingsFileApi {
  getRepoFile?(owner: string, repo: string, path: string, ref: string): Promise<{ found: boolean; content?: string }>;
  /**
   * Owner-file branch lookup for `<owner>/jumi-config`. Required whenever the
   * settings file can be read: without it the owner branch cannot be
   * resolved, so the read fails closed instead of silently skipping owner
   * inheritance (which would widen `trusted_senders` and drop union entries).
   */
  getRepo(owner: string, repo: string): Promise<{ default_branch?: string }>;
}

/**
 * Owner file text for `owner`: `.jumi.yml` in `<owner>/jumi-config` at that repo's
 * default branch. Missing when there is no file API, no owner repo (including
 * a 404 from the owner-repo lookup), no default branch, or no file. A forge
 * error while resolving the owner branch or reading the owner file throws so
 * the caller fails closed instead of silently dropping owner inheritance. An
 * invalid owner file is reported by the caller via the merged error. A
 * missing `getRepo` also throws: resolving the repository file without the
 * owner branch lookup would silently disable owner inheritance (fail-open).
 * Callers with no file API at all pass no `getRepoFile` and stay missing.
 */
async function loadOwnerFileText(
  api: RepoSettingsFileApi,
  owner: string
): Promise<{ state: "missing" } | { state: "found"; text: string }> {
  const getFile = api.getRepoFile;
  if (typeof getFile !== "function") return { state: "missing" };
  const getRepo = api.getRepo;
  if (typeof getRepo !== "function") {
    throw new Error(
      `owner file "${OWNER_SETTINGS_PATH}" unreadable: RepoSettingsFileApi requires getRepo to resolve the "${owner}/${OWNER_SETTINGS_REPO}" default branch`
    );
  }
  let ownerRef: string | undefined;
  try {
    const info = await getRepo.call(api, owner, OWNER_SETTINGS_REPO);
    ownerRef = info?.default_branch?.trim() ? info.default_branch.trim() : undefined;
  } catch (err) {
    if (isNotFoundError(err)) return { state: "missing" };
    throw err;
  }
  if (!ownerRef) return { state: "missing" };
  // Never read the owner file from the repository ref (a head SHA is not a
  // ref in the owner repo): always the owner repo's own default branch.
  if (ownerRef === OWNER_SETTINGS_REPO) return { state: "missing" };
  try {
    const file = await getFile.call(api, owner, OWNER_SETTINGS_REPO, OWNER_SETTINGS_PATH, ownerRef);
    if (file.found !== true || typeof file.content !== "string") return { state: "missing" };
    return { state: "found", text: file.content };
  } catch (err) {
    if (isNotFoundError(err)) return { state: "missing" };
    throw err;
  }
}

/** Apply the unreadable-repository safeguards over owner-derived settings. */
function applyUnreadableRepoSafeguards(settings: RepoSettings): RepoSettings {
  const out = { ...(settings as unknown as Record<string, unknown>) } as unknown as Record<string, unknown>;
  out["automerge"] = false;
  out["automergeLabel"] = UNREADABLE_AUTOMERGE_LABEL;
  out["noAutomergeLabel"] = UNREADABLE_NO_AUTOMERGE_LABEL;
  out["retitleAdoptedPrs"] = false;
  out["ciGate"] = { wait: "required" as const };
  out["strictBranchRefresh"] = false;
  out[REPO_UNREADABLE_MARKER] = true;
  return out as unknown as RepoSettings;
}

/**
 * Load the settings file at a ref (a default-branch name for scheduling, a
 * head SHA for review), merged with the owner file. Missing (or no file API)
 * is `{state:"missing"}`. Precedence per key: built-in default, then the
 * owner file (`<owner>/jumi-config` at its default branch), then the repository
 * file at `ref`. An unreadable repository file throws when there is no owner
 * file to fall back to (today's fail-closed/fail-open split); when the owner
 * file exists its values apply with the unreadable safeguards (no automerge
 * schedule, no retitle, required CI wait, no strict refresh). An invalid
 * owner file, or a merged cross-field collision, is `{state:"invalid"}`
 * naming the owner file. Reads that fail for another reason throw so the
 * caller can fail closed.
 */
export async function loadRepoSettings(
  api: RepoSettingsFileApi,
  owner: string,
  repo: string,
  ref: string
): Promise<RepoSettingsLoad> {
  const getFile = api.getRepoFile;
  if (typeof getFile !== "function") return { state: "missing" };
  let repoText: string | undefined;
  let repoMissing = false;
  try {
    const file = await getFile.call(api, owner, repo, REPO_SETTINGS_PATH, ref);
    if (file.found !== true || typeof file.content !== "string") repoMissing = true;
    else repoText = file.content;
  } catch (err) {
    if (isNotFoundError(err)) {
      repoMissing = true;
    } else {
      // Unreadable repository file: the owner values still apply with the
      // safeguards. Only throw when there is no owner file to fall back to.
      const ownerFile = await loadOwnerFileText(api, owner);
      if (ownerFile.state === "missing") throw err;
      const ownerParsed = parseAndMergeOwnerRepoTexts(ownerFile.text, undefined);
      // An invalid owner file is ignored (never widens the repository's own
      // restrictions via the invalid fallback): without a usable owner file
      // there is nothing to fall back to, so the unreadable read fails.
      if (!ownerParsed.ok) throw err;
      const guarded = applyUnreadableRepoSafeguards(ownerParsed.settings);
      return { state: "valid", ...guarded };
    }
  }
  // Avoid an owner-repo self-read: `<owner>/jumi-config` reads its own file as the
  // repository file, so there is no separate owner file to merge.
  const isOwnerRepo = repo === OWNER_SETTINGS_REPO;
  const ownerFile = isOwnerRepo ? { state: "missing" as const } : await loadOwnerFileText(api, owner);
  // Identical owner and repository texts still merge as (owner, repo): the
  // owner file must be validated even when its text matches the repository
  // file (a repo-only key is forbidden in the owner file either way).
  const ownerText = ownerFile.state === "found" ? ownerFile.text : undefined;
  if (repoMissing && ownerText === undefined) return { state: "missing" };
  const merged = parseAndMergeOwnerRepoTexts(ownerText, repoMissing ? undefined : (repoText as string));
  if (!merged.ok) {
    // An invalid owner file is ignored entirely (the repository file
    // applies alone, valid or invalid with its own error) so one owner
    // typo never widens a repository's own restrictions via the permissive
    // invalid fallbacks (`repoMode` full, deployer trust): the outcome
    // matches having no owner file. A merged cross-field collision from
    // two individually valid files stays invalid, per the spec. With no
    // repository file the owner error still surfaces as invalid (deny).
    if (ownerText !== undefined && !repoMissing) {
      const ownerAlone = parseAndMergeOwnerRepoTexts(ownerText, undefined);
      if (!ownerAlone.ok) {
        const repoAlone = parseAndMergeOwnerRepoTexts(undefined, repoText as string);
        if (repoAlone.ok) return { state: "valid", ...repoAlone.settings };
        return { state: "invalid", error: repoAlone.error };
      }
    }
    return { state: "invalid", error: merged.error };
  }
  return { state: "valid", ...merged.settings };
}
