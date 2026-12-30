import { optionalSetting, type RepoSettingResult } from "../repo_settings_shared.ts";

/** `.jumi.yml` key `max_open_prs`. See `repo_settings.ts` for the registry. */
export const maxOpenPrsSetting = optionalSetting({
  key: "max_open_prs",
  field: "maxOpenPrs",
  doc: "Cap open Jumi pull requests on this repository; 0 starts no new issues.",
  parse: (raw): RepoSettingResult<number> => {
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0)
      return { ok: false, error: `"max_open_prs" must be a non-negative integer` };
    return { ok: true, value: raw };
  },
});
