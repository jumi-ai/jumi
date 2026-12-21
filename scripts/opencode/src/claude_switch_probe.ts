/**
 * Shared loopback-probe helpers for the Claude `switchModelsOnFlag: false`
 * guard (jumi#1472). Both the legacy flag probe and the Pi probe run the
 * production argv with a hostile checkout `.claude/settings.json` setting
 * `switchModelsOnFlag: true` and a scripted flagged response; they must show
 * the effective setting is still false by ending as an error with no fallback
 * model request, never by argv inspection alone.
 */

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
  const name = `${subject} cannot turn Claude's safety-flag model switch back on`;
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
