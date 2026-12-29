/**
 * Repository settings registry: the parse layer for `.jumi.yml`.
 *
 * Split out of `repo_settings.ts` so that file stays within the file-size
 * ratchet: this module owns the settings path, the key registry, the raw-text
 * parser, and the defaults/assembly helpers. `repo_settings_owner.ts` builds
 * on it for the owner-file merge, and `repo_settings.ts` re-exports the
 * public surface so existing importers keep working.
 *
 * Adding a key: add one file under `repo_settings_keys/` (named after the
 * YAML key), import it below, and list it in `REPO_SETTINGS_REGISTRY` at the
 * alphabetical position. Keep the registry sorted: parallel additions then
 * land in different hunks instead of conflicting at the same spot. Document
 * the key in `docs/repo-settings.md` (see "Adding a setting" there) and cover
 * it with a per-key test under `test/repo_settings_keys/`.
 */

import { additionalTrustedSendersSetting } from "./repo_settings_keys/additional_trusted_senders.ts";
import { allowedRunnersSetting } from "./repo_settings_keys/allowed_runners.ts";
import { autoRerunFlakesSetting } from "./repo_settings_keys/auto_rerun_flakes.ts";
import { automergeSetting } from "./repo_settings_keys/automerge.ts";
import { automergeLabelSetting } from "./repo_settings_keys/automerge_label.ts";
import { automergeMethodSetting } from "./repo_settings_keys/automerge_method.ts";
import { blockingQuestionAuthorsSetting } from "./repo_settings_keys/blocking_question_authors.ts";
import { blockingRisksSetting } from "./repo_settings_keys/blocking_risks.ts";
import { branchPrefixSetting } from "./repo_settings_keys/branch_prefix.ts";
import { ciGateSetting } from "./repo_settings_keys/ci_gate.ts";
import { closingKeywordSetting } from "./repo_settings_keys/closing_keyword.ts";
import { commitMessageSetting } from "./repo_settings_keys/commit_message.ts";
import { conflictRegenerateSetting } from "./repo_settings_keys/conflict_regenerate.ts";
import { followupIgnoreLoginsSetting } from "./repo_settings_keys/followup_ignore_logins.ts";
import { followupOnRisksSetting } from "./repo_settings_keys/followup_on_risks.ts";
import { followupOnSuggestionsSetting } from "./repo_settings_keys/followup_on_suggestions.ts";
import { ignoreConflictsAuthorsSetting } from "./repo_settings_keys/ignore_conflicts_authors.ts";
import { ignoreConflictsLabelSetting } from "./repo_settings_keys/ignore_conflicts_label.ts";
import { maintainerQuestionsHoldMergeSetting } from "./repo_settings_keys/maintainer_questions_hold_merge.ts";
import { maxConflictRoundsSetting } from "./repo_settings_keys/max_conflict_rounds.ts";
import { maxFollowupRoundsSetting } from "./repo_settings_keys/max_followup_rounds.ts";
import { maxNewIssuesPerDaySetting } from "./repo_settings_keys/max_new_issues_per_day.ts";
import { maxOpenPrsSetting } from "./repo_settings_keys/max_open_prs.ts";
import { maxSuggestionsSetting } from "./repo_settings_keys/max_suggestions.ts";
import { modeSetting } from "./repo_settings_keys/mode.ts";
import { noAutomergeLabelSetting } from "./repo_settings_keys/no_automerge_label.ts";
import { pickupLabelSetting } from "./repo_settings_keys/pickup_label.ts";
import { prTitleSetting } from "./repo_settings_keys/pr_title.ts";
import { retitleAdoptedPrsSetting } from "./repo_settings_keys/retitle_adopted_prs.ts";
import { reviewBudgetSetting } from "./repo_settings_keys/review_budget.ts";
import { reviewCarrySetting } from "./repo_settings_keys/review_carry.ts";
import { reviewDraftsSetting } from "./repo_settings_keys/review_drafts.ts";
import { reviewExcludeSetting } from "./repo_settings_keys/review_exclude.ts";
import { reviewLastSetting } from "./repo_settings_keys/review_last.ts";
import { setupSetting } from "./repo_settings_keys/setup.ts";
import { strictBranchRefreshSetting } from "./repo_settings_keys/strict_branch_refresh.ts";
import { suggestionsHoldMergeSetting } from "./repo_settings_keys/suggestions_hold_merge.ts";
import { takeoverAuthorsSetting } from "./repo_settings_keys/takeover_authors.ts";
import { timeoutsSetting } from "./repo_settings_keys/timeouts.ts";
import { trustedSendersSetting } from "./repo_settings_keys/trusted_senders.ts";
import { verifySetting } from "./repo_settings_keys/verify.ts";
import { workerReviewRulesSetting } from "./repo_settings_keys/worker_review_rules.ts";
import { type RepoSettingDef, unknownKeyError } from "./repo_settings_shared.ts";
import { errorMessage } from "./util/error.ts";

export const REPO_SETTINGS_PATH = ".jumi.yml";

type RegistryEntry = (typeof REPO_SETTINGS_REGISTRY)[number];

type SettingValue<Entry> = Entry extends RepoSettingDef<string, infer Value> ? Value : never;

/**
 * `RepoSettings` derived from the registry: every `required` entry is a
 * required field, every other entry an optional one. Field value types come
 * from each entry's parser.
 */
export type RepoSettings = {
  [Entry in RegistryEntry as Entry extends { presence: "required" } ? Entry["field"] : never]: SettingValue<Entry>;
} & {
  [Entry in RegistryEntry as Entry extends { presence: "required" } ? never : Entry["field"]]?: SettingValue<Entry>;
};

export type RepoSettingsParse = { ok: true; settings: RepoSettings } | { ok: false; error: string };
/**
 * One entry per top-level `.jumi.yml` key, in alphabetical order: the first
 * invalid key in this order decides the error text, so `parseRepoSettingsText`
 * iterates this array in order. Each entry lives in its own file under
 * `repo_settings_keys/` and reuses the shared helpers with their exact error
 * strings.
 */
export const REPO_SETTINGS_REGISTRY = [
  additionalTrustedSendersSetting,
  allowedRunnersSetting,
  autoRerunFlakesSetting,
  automergeSetting,
  automergeLabelSetting,
  automergeMethodSetting,
  blockingQuestionAuthorsSetting,
  blockingRisksSetting,
  branchPrefixSetting,
  ciGateSetting,
  closingKeywordSetting,
  commitMessageSetting,
  conflictRegenerateSetting,
  followupIgnoreLoginsSetting,
  followupOnRisksSetting,
  followupOnSuggestionsSetting,
  ignoreConflictsAuthorsSetting,
  ignoreConflictsLabelSetting,
  maintainerQuestionsHoldMergeSetting,
  maxConflictRoundsSetting,
  maxFollowupRoundsSetting,
  maxNewIssuesPerDaySetting,
  maxOpenPrsSetting,
  maxSuggestionsSetting,
  modeSetting,
  noAutomergeLabelSetting,
  pickupLabelSetting,
  prTitleSetting,
  retitleAdoptedPrsSetting,
  reviewBudgetSetting,
  reviewCarrySetting,
  reviewDraftsSetting,
  reviewExcludeSetting,
  reviewLastSetting,
  setupSetting,
  strictBranchRefreshSetting,
  suggestionsHoldMergeSetting,
  takeoverAuthorsSetting,
  timeoutsSetting,
  trustedSendersSetting,
  verifySetting,
  workerReviewRulesSetting,
];

/**
 * Output order for the parsed settings object: registry order, except `early`
 * entries assemble first and `late` entries assemble last. The registry is
 * alphabetical by key, so this order is alphabetical within each placement
 * group; `{ state: "valid", ...parsed.settings }` carries the same keys.
 */
const REPO_SETTINGS_ASSEMBLY_ORDER: readonly RegistryEntry[] = [
  ...REPO_SETTINGS_REGISTRY.filter((def) => def.placement === "early"),
  ...REPO_SETTINGS_REGISTRY.filter((def) => def.placement === undefined),
  ...REPO_SETTINGS_REGISTRY.filter((def) => def.placement === "late"),
];

/** Every top-level `.jumi.yml` key, derived from the registry (alphabetical order). */
export const KNOWN_KEYS = new Set(REPO_SETTINGS_REGISTRY.map((def) => def.key));
export function parserErrorMessage(err: unknown): string {
  const message = errorMessage(err);
  const single = message.replace(/\s+/g, " ").trim();
  return single.length > 500 ? `${single.slice(0, 497)}...` : single || "could not be parsed";
}

/**
 * Record one absent key's default: `required` fields take the entry default,
 * `always` fields are present with `undefined`, `optional` fields stay absent.
 * Object and array defaults are cloned so every parse gets its own mutable
 * value instead of sharing the registry's `defaultValue` reference.
 */
function applyAbsentDefault(def: RegistryEntry, values: Map<string, unknown>, present: Set<string>): void {
  if (def.presence === "required") {
    const dv = def.defaultValue;
    if (Array.isArray(dv)) values.set(def.field, [...dv]);
    else if (dv !== null && typeof dv === "object") values.set(def.field, { ...(dv as Record<string, unknown>) });
    else values.set(def.field, dv);
    present.add(def.field);
  } else if (def.presence === "always") {
    values.set(def.field, undefined);
    present.add(def.field);
  }
}

/** Build the settings object in assembly order from validated values. */
export function assembleSettings(values: Map<string, unknown>, present: Set<string>): RepoSettings {
  const settings: Record<string, unknown> = {};
  for (const def of REPO_SETTINGS_ASSEMBLY_ORDER) {
    if (present.has(def.field)) settings[def.field] = values.get(def.field);
  }
  return settings as RepoSettings;
}

/** Defaults for a missing or empty file: required defaults plus always-present undefineds. */
export function defaultRepoSettingsFromRegistry(): RepoSettings {
  const values = new Map<string, unknown>();
  const present = new Set<string>();
  for (const def of REPO_SETTINGS_REGISTRY) applyAbsentDefault(def, values, present);
  return assembleSettings(values, present);
}

/**
 * Parse raw `.jumi.yml` text. Absent `automerge` (or `false`) means off;
 * absent `automerge_label` means `automerge`; absent `no_automerge_label`
 * means `no-automerge`; a blank, non-string, or identical (case-insensitive)
 * label pair makes the whole file invalid;
 * absent `allowed_runners` means no runner restriction (an explicitly empty
 * list is invalid: no runner could work on the repository, so use
 * `mode: off` or `mode: review-only` instead);
 * absent `review_exclude` means nothing is left out; absent author lists
 * mean empty; absent `mode` means `full`. No schema-version key exists. The
 * error string is the parser's error and is surfaced verbatim in the
 * auto-merge note and the review status. Each key has exactly one spelling
 * (snake_case); an unknown key that normalizes to a known key names the
 * known key as a suggestion. Author lists match whole logins,
 * case-insensitive. Every list key rejects blank or non-string entries:
 * a blank entry makes the whole file invalid instead of being dropped.
 * `followup_on_suggestions` absent means on: a `success` review with
 * suggestions follows up as today; `false` turns that off while failures,
 * blocking questions, red CI, and conflicts run as today.
 * `max_followup_rounds` / `max_conflict_rounds` absent mean the deployment
 * value; `0` is valid and means no rounds of that kind. Absent `timeouts`
 * (or an empty mapping) means no timeout overrides; each present key is
 * whole minutes for that kind (`followup` controls `follow-up` jobs). A
 * value above the deployer maximum runs with the maximum; a value below
 * the documented minimum makes the whole file invalid. Absent
 * `blocking_question_authors` means no repo-listed authors.
 * Absent `trusted_senders` means no repository list (the deployment list or
 * write access decides); a present list narrows a set deployment list
 * (intersection) and never widens it, and an explicitly empty list makes the
 * whole file invalid. Absent `followup_ignore_logins` means no extra
 * ignores (union with the deployment list). Absent `ignore_conflicts_label`
 * means the deployment value; absent `pickup_label` means `jumi` (Gitea
 * ignores it). Absent `conflict_regenerate` means no repository entries.
 * `mode` must be `full`, `review-only`, or `off` when present.
 * Absent `review_drafts` (or `false`) means drafts and `WIP:` titles are
 * skipped, as today; `true` reviews them on every review-dispatch path.
 * Absent `max_suggestions` means the parent ceiling; `0` is valid and means
 * no suggestion. Absent `review_budget` (or an empty mapping) means no
 * budget overrides; each present key is a positive integer, and a value
 * above the deployer maximum runs with the maximum. Absent
 * `automerge_method` means today's merge method (first allowed on GitHub,
 * default style on Gitea); a present value must be one of `merge`,
 * `squash`, `rebase`, `rebase-merge`, or `fast-forward-only`. Absent
 * `strict_branch_refresh` (or `false`) means no Gitea opt-in, as today;
 * `true` lets Gitea strict refresh run when branch protection is unreadable.
 * Absent `worker_review_rules` (or `true`) means implement and follow-up
 * workers receive the base-branch REVIEW.md rules; `false` keeps workers on
 * today's prompts.
 */
export function parseRepoSettingsText(text: string): RepoSettingsParse {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(text);
  } catch (err) {
    return { ok: false, error: parserErrorMessage(err) };
  }
  if (parsed === null || parsed === undefined) return { ok: true, settings: defaultRepoSettingsFromRegistry() };
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "top-level value must be a mapping" };
  }
  for (const key of Object.keys(parsed as Record<string, unknown>)) {
    if (!KNOWN_KEYS.has(key)) return { ok: false, error: unknownKeyError(key, [...KNOWN_KEYS]) };
  }
  const record = parsed as Record<string, unknown>;
  const values = new Map<string, unknown>();
  const present = new Set<string>();
  for (const def of REPO_SETTINGS_REGISTRY) {
    if (def.key in record && record[def.key] !== undefined) {
      const result = def.parse(record[def.key]);
      if (!result.ok) return result;
      values.set(def.field, result.value);
      present.add(def.field);
    } else {
      applyAbsentDefault(def, values, present);
    }
    // Preserved cross-field rule (checked right after `no_automerge_label`
    // resolves, before `blocking_question_authors`): the pair must differ.
    // Runs whether the keys were present or defaulted, like the old code's
    // unconditional check after both labels parsed.
    if (def.key === "no_automerge_label") {
      const automergeLabel = values.get("automergeLabel") as string;
      const noAutomergeLabel = values.get("noAutomergeLabel") as string;
      if (automergeLabel.toLowerCase() === noAutomergeLabel.toLowerCase()) {
        return { ok: false, error: `"automerge_label" and "no_automerge_label" must be different` };
      }
    }
  }
  return { ok: true, settings: assembleSettings(values, present) };
}

export type RepoSettingsLoad =
  { state: "missing" } | ({ state: "valid" } & RepoSettings) | { state: "invalid"; error: string };
