import { type RepoSettingResult, requiredSetting } from "../repo_settings_shared.ts";

/** `.jumi.yml` key `review_last`. See `repo_settings.ts` for the registry. */
export const reviewLastSetting = requiredSetting({
  key: "review_last",
  field: "reviewLast",
  doc: "Opt in to reviewing last for strict auto-merge PRs on up-to-date-head branches.",
  defaultValue: false,
  parse: (raw): RepoSettingResult<boolean> => {
    if (typeof raw !== "boolean") return { ok: false, error: `"review_last" must be a boolean` };
    return { ok: true, value: raw };
  },
});
