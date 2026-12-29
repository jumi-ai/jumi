import { optionalSetting, type RepoSettingResult } from "../repo_settings_shared.ts";

/** `.jumi.yml` key `max_new_issues_per_day`. See `repo_settings.ts` for the registry. */
export const maxNewIssuesPerDaySetting = optionalSetting({
  key: "max_new_issues_per_day",
  field: "maxNewIssuesPerDay",
  doc: "Cap first implementations started in a rolling 24 hours on this repository; 0 starts no new issues.",
  parse: (raw): RepoSettingResult<number> => {
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0)
      return { ok: false, error: `"max_new_issues_per_day" must be a non-negative integer` };
    return { ok: true, value: raw };
  },
});
