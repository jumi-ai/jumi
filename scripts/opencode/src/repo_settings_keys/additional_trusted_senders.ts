import { alwaysPresentSetting, parseStringList, type RepoSettingResult } from "../repo_settings_shared.ts";

/** `.jumi.yml` key `additional_trusted_senders`. See `repo_settings.ts` for the registry. */
export const additionalTrustedSendersSetting = alwaysPresentSetting({
  key: "additional_trusted_senders",
  field: "additionalTrustedSenders",
  doc: "Extra trusted-sender logins for this repository, added to the base list then capped by the deployment list.",
  parse: (raw): RepoSettingResult<string[]> => {
    const parsed = parseStringList(raw, "additional_trusted_senders", {
      notListError: `"additional_trusted_senders" must be a list of logins`,
    });
    if (!parsed.ok) return parsed;
    if (parsed.values.length === 0) {
      return {
        ok: false,
        error: `"additional_trusted_senders" is empty, so it adds no sender; omit the key instead`,
      };
    }
    return { ok: true, value: parsed.values };
  },
});
