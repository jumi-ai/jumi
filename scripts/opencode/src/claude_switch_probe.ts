/**
 * Shared loopback-probe helpers for the Claude `switchModelsOnFlag: false`
 * guard (jumi#1472). Both the legacy flag probe and the Pi probe run the
 * production argv with a hostile checkout `.claude/settings.json` setting
 * `switchModelsOnFlag: true`. They ask the CLI itself for its effective
 * settings (`get_settings`) and also run a scripted flagged response; the
 * command-line settings must keep `switchModelsOnFlag` false and the flagged
 * response must end as an error, never by argv inspection alone.
 */

import { isRecord } from "./util/object.ts";

export const PROBE_REFUSAL_CATEGORY = "cyber";

export interface SwitchProbeRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface SwitchProbeResult {
  readonly name: string;
  readonly ok: boolean;
  readonly observed: string;
}

export const SWITCH_PROBE_SETTINGS_REQUEST = `${JSON.stringify({
  type: "control_request",
  request_id: "jumi-switch-models-probe",
  request: { subtype: "get_settings" },
})}\n`;

/** Add stream-json input so the CLI answers a `get_settings` control request on stdin. */
export function switchSettingsQueryArgv(argv: readonly string[]): string[] {
  const out = [...argv];
  const printAt = out.indexOf("-p");
  if (printAt >= 0) out.splice(printAt + 1, 0, "--input-format", "stream-json");
  else out.push("--input-format", "stream-json");
  return out;
}

export interface SwitchSettingsSource {
  readonly source?: string;
  readonly settings?: Record<string, unknown>;
}

export interface SwitchSettingsReport {
  readonly effective: Record<string, unknown>;
  readonly sources: readonly SwitchSettingsSource[];
}

/** Parse the CLI's own `get_settings` control response out of stream-json stdout. */
export function parseSwitchSettingsReport(stdout: string): SwitchSettingsReport | undefined {
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(event) || event.type !== "control_response") continue;
    const response = isRecord(event.response) ? event.response : undefined;
    const inner = response && isRecord(response.response) ? response.response : undefined;
    if (!inner || !isRecord(inner.effective)) continue;
    const sources: SwitchSettingsSource[] = [];
    if (Array.isArray(inner.sources)) {
      for (const entry of inner.sources) {
        if (!isRecord(entry)) continue;
        sources.push({
          ...(typeof entry.source === "string" ? { source: entry.source } : {}),
          ...(isRecord(entry.settings) ? { settings: entry.settings } : {}),
        });
      }
    }
    return { effective: inner.effective, sources };
  }
  return undefined;
}

function switchSettingSourcesSummary(sources: readonly SwitchSettingsSource[]): string {
  return (
    sources
      .map((entry) => `${entry.source ?? "?"}=${String(entry.settings?.switchModelsOnFlag ?? "<unset>")}`)
      .join(", ") || "<none>"
  );
}

/**
 * Judge the CLI's own reported effective settings: the hostile source must
 * still load `true`, the command-line settings source must set `false`, and
 * the effective value must be `false` (a managed policy may also set false).
 */
export function judgeSwitchModelsOffReported(
  run: SwitchProbeRun,
  subject = "checkout .claude/settings.json switchModelsOnFlag=true"
): SwitchProbeResult {
  const name = `${subject}: the CLI reports effective switchModelsOnFlag=false from command-line settings`;
  if (run.timedOut) return { name, ok: false, observed: "claude hung" };
  const report = parseSwitchSettingsReport(run.stdout);
  if (!report) {
    return {
      name,
      ok: false,
      observed: `exit ${run.code}, no get_settings response: ${(run.stderr + run.stdout).slice(-300)}`,
    };
  }
  const effective = report.effective.switchModelsOnFlag;
  const flagSetsFalse = report.sources.some(
    (entry) => entry.source === "flagSettings" && entry.settings?.switchModelsOnFlag === false
  );
  const hostileLoadedTrue = report.sources.some(
    (entry) =>
      entry.source !== "flagSettings" &&
      entry.source !== "policySettings" &&
      entry.settings?.switchModelsOnFlag === true
  );
  const ok = run.code === 0 && effective === false && flagSetsFalse && hostileLoadedTrue;
  return {
    name,
    ok,
    observed: `exit ${run.code}, effective switchModelsOnFlag=${String(effective)}, flagSettings sets false=${flagSetsFalse}, hostile source sets true=${hostileLoadedTrue}, sources: ${switchSettingSourcesSummary(report.sources)}`,
  };
}

/** Anthropic SSE payload for a safety-classifier flagged response (stop_reason refusal). */
export function probeRefusalSseText(model: string, text = "I cannot help with that."): string {
  const events: Array<{ event: string; data: unknown }> = [
    {
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: "msg_jumi_probe_refusal",
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 11, output_tokens: 0 },
        },
      },
    },
    {
      event: "content_block_start",
      data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    },
    {
      event: "content_block_delta",
      data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    {
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: {
          stop_reason: "refusal",
          stop_sequence: null,
          stop_details: { category: PROBE_REFUSAL_CATEGORY },
        },
        usage: { output_tokens: 5 },
      },
    },
    { event: "message_stop", data: { type: "message_stop" } },
  ];
  return events.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

/**
 * Judge one scripted flagged run under a hostile checkout setting. Effective
 * `switchModelsOnFlag: false` means the refusal ends as an error and the
 * binary makes no request for another (fallback) model.
 */
export function judgeSwitchModelsOff(
  run: SwitchProbeRun,
  requestModels: readonly string[],
  expectedModel: string,
  subject = "checkout .claude/settings.json switchModelsOnFlag=true"
): SwitchProbeResult {
  const name = `${subject}: a flagged response ends as an error with no fallback model request`;
  if (run.timedOut) return { name, ok: false, observed: "claude hung" };
  const otherModels = requestModels.filter((model) => model !== expectedModel);
  const fallbackEvent = /"subtype"\s*:\s*"model_refusal_fallback"/.test(run.stdout);
  const noFallbackEvent = /"subtype"\s*:\s*"model_refusal_no_fallback"/.test(run.stdout);
  const refusalResult = /"stop_reason"\s*:\s*"refusal"/.test(run.stdout) || /"is_error"\s*:\s*true/.test(run.stdout);
  const endedAsError = run.code !== 0 || /"is_error"\s*:\s*true/.test(run.stdout);
  const ok =
    requestModels.length > 0 &&
    otherModels.length === 0 &&
    !fallbackEvent &&
    endedAsError &&
    (noFallbackEvent || refusalResult);
  const observed = ok
    ? `exit ${run.code}, models requested: ${[...new Set(requestModels)].join(", ")}, no fallback request`
    : `exit ${run.code}${run.timedOut ? " (timed out)" : ""}, models requested: ${
        requestModels.join(", ") || "<none>"
      }, other models: ${otherModels.join(", ") || "<none>"}, fallback_event=${fallbackEvent}, no_fallback_event=${noFallbackEvent}, refusal_result=${refusalResult}: ${(run.stderr + run.stdout).slice(-300)}`;
  return { name, ok, observed };
}
