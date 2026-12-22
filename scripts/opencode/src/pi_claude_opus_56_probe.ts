/**
 * Judges for the installed-binary Opus 5.6 probe (jumi#1473).
 *
 * The Pi loopback probe runs a real `claude-opus-5-6` request through the
 * bundled `claude` binary. These helpers keep the two checks unit-testable:
 * the CLI must not log `unrecognized_model`, and the captured outbound
 * Messages API request must not turn thinking off (Opus 5.6 errors on that).
 */

import { outboundThinkingOffReasons } from "./claude_thinking.ts";

export interface Claude56ProbeRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface Claude56ProbeResult {
  readonly name: string;
  readonly ok: boolean;
  readonly observed: string;
}

/** The binary accepted `claude-opus-5-6` and did not warn it is unrecognized. */
export function judgeClaude56Run(
  run: Claude56ProbeRun,
  requestModels: readonly string[],
  expectedModel: string,
  marker?: string
): Claude56ProbeResult {
  const name = `the installed binary accepts ${expectedModel} without an unrecognized_model warning`;
  const combined = `${run.stdout}\n${run.stderr}`;
  const warning = combined
    .split("\n")
    .map((line) => line.trim())
    .find((line) => /unrecognized_model/i.test(line));
  const requested = requestModels.includes(expectedModel);
  const markerSeen = marker === undefined || run.stdout.includes(marker);
  const ok = !run.timedOut && run.code === 0 && !warning && requested && markerSeen;
  return {
    name,
    ok,
    observed: warning
      ? `unrecognized model warning: ${warning.slice(0, 300)}`
      : run.timedOut
        ? "helper hung"
        : `exit ${run.code}, models requested: ${[...new Set(requestModels)].join(", ") || "<none>"}, marker=${markerSeen}: ${(run.stderr + run.stdout).slice(-300)}`,
  };
}

/** The captured outbound Messages API request keeps thinking on. */
export function judgeClaude56ThinkingOn(requestBodies: readonly string[], expectedModel: string): Claude56ProbeResult {
  const name = `${expectedModel} outbound request carries no thinking-off setting`;
  if (requestBodies.length === 0) {
    return { name, ok: false, observed: "stub saw no outbound request" };
  }
  const problems: string[] = [];
  let matching = 0;
  for (const raw of requestBodies) {
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      problems.push("unparseable request body");
      continue;
    }
    if (typeof body === "object" && body !== null && (body as { model?: unknown }).model === expectedModel) {
      matching++;
    }
    for (const reason of outboundThinkingOffReasons(body)) problems.push(reason);
  }
  const ok = problems.length === 0 && matching > 0;
  return {
    name,
    ok,
    observed: ok
      ? `${matching} outbound request(s) for ${expectedModel} keep thinking on`
      : `requests=${requestBodies.length} matching=${matching} problems=${problems.join("; ") || "<none>"}`,
  };
}
