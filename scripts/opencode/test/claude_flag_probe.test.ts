import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeArgv } from "../src/claude.ts";
import {
  CLAUDE_REJECTABLE_FLAGS,
  droppedFlagWarning,
  flagObjection,
  judgeCheckoutContext,
  judgeEffortLevel,
  judgeForgeDeny,
  judgeNegativeRun,
  judgeReview,
  judgeReviewSandboxHookSignal,
  judgeSubagentForgeDeny,
  judgeToolSearchControl,
  judgeWebPreload,
  nonsenseValue,
  PROBE_CHECKOUT_SKILL,
  PROBE_FLEET_SKILL,
  PROBE_FORGE_HOST,
  pinnedFlagValues,
  REVIEW_BASE_SKILL,
  REVIEW_HEAD_SKILL,
  reviewInitSkills,
  withFlagValue,
} from "../src/claude_flag_probe.ts";
import { CLAUDE_EFFORT_LEVELS } from "../src/runners.ts";

const argv = claudeArgv({ model: "probe-model", effort: "high", workdir: "/work" });

describe("pinnedFlagValues", () => {
  test("pins the production values the claude binary is able to reject", () => {
    // These are the literals the image probe re-runs against the installed
    // binary. Argv shape is asserted in claude.test.ts; what is pinned here is
    // the *values*, because those are what a Claude release can refuse.
    expect(pinnedFlagValues(argv)).toEqual([
      { flag: "--permission-mode", value: "dontAsk" },
      { flag: "--setting-sources", value: "user,project" },
      { flag: "--output-format", value: "stream-json" },
      { flag: "--effort", value: "high" },
    ]);
  });

  test("covers every rejectable flag, so the probe table cannot silently shrink", () => {
    expect(pinnedFlagValues(argv).map(({ flag }) => flag)).toEqual(CLAUDE_REJECTABLE_FLAGS);
  });

  test("omits a flag production did not pass", () => {
    // `--effort` is operator config, not a constant: a runner without one
    // spawns without the flag and there is nothing to probe.
    const withoutEffort = claudeArgv({ model: "probe-model", workdir: "/work" });
    expect(withoutEffort).not.toContain("--effort");
    expect(pinnedFlagValues(withoutEffort).map(({ flag }) => flag)).toEqual([
      "--permission-mode",
      "--setting-sources",
      "--output-format",
    ]);
  });
});

describe("withFlagValue", () => {
  test("swaps one value and leaves the rest of the argv alone", () => {
    const swapped = withFlagValue(argv, "--permission-mode", "nope");
    expect(swapped[swapped.indexOf("--permission-mode") + 1]).toBe("nope");
    expect(swapped.filter((arg) => arg !== "nope")).toEqual(argv.filter((arg) => arg !== "dontAsk"));
  });

  test("throws rather than probing an argv that lost the flag", () => {
    expect(() => withFlagValue(["claude", "-p"], "--permission-mode", "nope")).toThrow("--permission-mode");
  });
});

describe("nonsenseValue", () => {
  test("is a value no release can accept for the flag", () => {
    expect(nonsenseValue("--permission-mode")).toBe("jumi-not-a-valid-permission-mode");
    for (const flag of CLAUDE_REJECTABLE_FLAGS) {
      expect(pinnedFlagValues(argv).map(({ value }) => value)).not.toContain(nonsenseValue(flag));
    }
  });
});

describe("droppedFlagWarning", () => {
  test("catches a flag the binary took and then ignored", () => {
    const stderr = "Warning: Unknown --effort value 'high' — ignoring it and using the default effort.";
    expect(droppedFlagWarning(argv, stderr)).toBe(stderr);
  });

  test("ignores runtime noise that names no flag of ours", () => {
    // The probe runs inside the image, where unrelated warnings (container,
    // locale, root) are not a statement about the production argv.
    expect(droppedFlagWarning(argv, "Warning: running as root in a container")).toBeUndefined();
    expect(droppedFlagWarning(argv, "")).toBeUndefined();
  });

  test("still anchors when the binary colorized the line", () => {
    // `runClaude` strips ANSI before reading claude's stderr because this
    // binary colorizes; the probe has to judge the same text, or a colorized
    // warning would slip past the anchor as a false green.
    const esc = String.fromCharCode(27);
    const stderr = `${esc}[33mWarning:${esc}[0m Unknown --effort value 'high' — ignoring it.`;
    expect(droppedFlagWarning(argv, stderr)).toBe("Warning: Unknown --effort value 'high' — ignoring it.");
  });
});

describe("flagObjection", () => {
  test("reads commander's rejection of a bad value", () => {
    const stderr = "error: option '--permission-mode <mode>' argument 'bad' is invalid. Allowed choices are dontAsk.";
    expect(flagObjection("--permission-mode", "bad", { code: 1, stderr })).toBe(stderr);
  });

  test("counts a warning that drops the flag, which exits zero", () => {
    // `--effort` does not fail the process; it warns and falls back to the
    // default effort. In production that is a silent downgrade, so the probe
    // has to treat it as a rejection too.
    const stderr = "Warning: Unknown --effort value 'bad' — ignoring it and using the default effort.";
    expect(flagObjection("--effort", "bad", { code: 0, stderr })).toBe(stderr.trim());
  });

  test("falls back to a non-zero exit when nothing on stderr names the flag", () => {
    expect(flagObjection("--output-format", "bad", { code: 1, stderr: "" })).toBe("exit 1");
  });

  test("reads through the colors the binary writes", () => {
    const esc = String.fromCharCode(27);
    const stderr = `${esc}[31merror:${esc}[0m option '--output-format <format>' argument 'bad' is invalid.`;
    expect(flagObjection("--output-format", "bad", { code: 1, stderr })).toBe(
      "error: option '--output-format <format>' argument 'bad' is invalid."
    );
  });

  test("reports no objection when the binary took the nonsense value", () => {
    // This is the case that fails the image probe: a binary that shrugs at a
    // nonsense value would also shrug at a typo in the production constant,
    // which would make the positive case prove nothing.
    expect(flagObjection("--permission-mode", "bad", { code: 0, stderr: "" })).toBeUndefined();
  });
});

describe("judgeNegativeRun", () => {
  const bad = nonsenseValue("--effort");
  const effort = { flag: "--effort", value: "high" };

  test("accepts commander's exit for a flag the binary can refuse", () => {
    const mode = { flag: "--permission-mode", value: "dontAsk" };
    const badMode = nonsenseValue("--permission-mode");
    const stderr = `error: option '--permission-mode <mode>' argument '${badMode}' is invalid.`;
    const result = judgeNegativeRun(mode, badMode, { code: 1, stdout: "", stderr, timedOut: false });
    expect(result.ok).toBe(true);
  });

  test("accepts the --effort warning when the positive run's own detector also sees it", () => {
    const stderr = `Warning: Unknown --effort value '${bad}' — ignoring it and using the default effort.`;
    const result = judgeNegativeRun(effort, bad, { code: 0, stdout: "", stderr, timedOut: false });
    expect(result.ok).toBe(true);
    expect(result.observed).toBe(stderr);
  });

  test("fails when the --effort warning is invisible to droppedFlagWarning", () => {
    // `flagObjection` only needs the flag and the value somewhere on the line,
    // but the positive run's "no production flag was warned about and dropped"
    // row uses the anchored `droppedFlagWarning`. A release that prefixes the
    // line would disarm that row while this control stayed green, so the
    // control has to exercise the anchored matcher too.
    const stderr = `⚠ Warning: Unknown --effort value '${bad}' — ignoring it and using the default effort.`;
    const result = judgeNegativeRun(effort, bad, { code: 0, stdout: "", stderr, timedOut: false });
    expect(result.ok).toBe(false);
    expect(result.observed).toContain("droppedFlagWarning");
  });

  test("is not satisfied by an anchored line about some other flag we pass", () => {
    // The whole point of this control is to prove the anchored matcher saw the
    // `--effort` line. An unrelated failure that exits non-zero (which
    // `flagObjection` accepts as `exit 1`) while printing an anchored line
    // naming `--model` must not stand in for it.
    const stderr = "error: could not resolve --model for this account";
    const result = judgeNegativeRun(effort, bad, { code: 1, stdout: "", stderr, timedOut: false });
    expect(result.ok).toBe(false);
    expect(result.observed).toContain("droppedFlagWarning");
  });

  test("fails when the binary took the nonsense value without a word", () => {
    const result = judgeNegativeRun(effort, bad, { code: 0, stdout: "", stderr: "", timedOut: false });
    expect(result.ok).toBe(false);
  });
});

describe("judgeEffortLevel", () => {
  test("covers every level the binary documents, not just the one Jumi's runners use", () => {
    // `effort` is free-form operator config (`JUMI_RUNNERS_FILE`), so a runner
    // on `xhigh` or `max` gets no protection from probing `high` alone — and a
    // level the binary forgot downgrades the run silently instead of failing.
    expect(CLAUDE_EFFORT_LEVELS).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  test("passes a clean run", () => {
    const levelArgv = withFlagValue(argv, "--effort", "max");
    expect(judgeEffortLevel("max", levelArgv, { code: 0, stdout: "", stderr: "", timedOut: false }).ok).toBe(true);
  });

  test("fails a level the binary warned about and dropped", () => {
    const levelArgv = withFlagValue(argv, "--effort", "xhigh");
    const stderr = "Warning: Unknown --effort value 'xhigh' — ignoring it and using the default effort.";
    const result = judgeEffortLevel("xhigh", levelArgv, { code: 0, stdout: "", stderr, timedOut: false });
    expect(result.ok).toBe(false);
    expect(result.observed).toBe(stderr);
  });

  test("fails a level the binary exited on", () => {
    const levelArgv = withFlagValue(argv, "--effort", "low");
    expect(judgeEffortLevel("low", levelArgv, { code: 1, stdout: "", stderr: "boom", timedOut: false }).ok).toBe(false);
  });
});

describe("image verification paths", () => {
  const repoRoot = join(process.cwd(), "../..");

  test("runs the claude flag probe in every image verification path", () => {
    // The probe is the only thing standing between a CLAUDE_VERSION bump and a
    // production flag the binary no longer accepts, so no verification path may
    // lose it. `opencode-checks.yml` matters most: it is the one that runs on
    // pull_request, so it is what gates the bump before the image is published.
    const paths = [
      ".gitea/scripts/build-reviewer-image.sh",
      ".gitea/scripts/build-worker-image.sh",
      ".github/workflows/jumi-reviewer-image.yml",
      ".github/workflows/jumi-worker-image.yml",
      ".github/workflows/opencode-checks.yml",
    ];
    expect(existsSync(join(repoRoot, "scripts/opencode/src/claude_flag_probe.ts"))).toBe(true);
    for (const path of paths) {
      expect(readFileSync(join(repoRoot, path), "utf8")).toContain("bun src/claude_flag_probe.ts");
    }
    // Both pull_request image builds in that one file — reviewer and worker —
    // ship `claude`, so both have to prove the flags, not just the first.
    const checks = readFileSync(join(repoRoot, ".github/workflows/opencode-checks.yml"), "utf8");
    expect(checks.split("bun src/claude_flag_probe.ts").length - 1).toBe(2);
  });
});

describe("judgeForgeDeny", () => {
  const run = (stdout: string, timedOut = false) => ({ code: 0, stdout, stderr: "", timedOut });

  test("needs the binary's own refusal, not just a failed fetch", () => {
    expect(judgeForgeDeny(run(`WebFetch denied access to domain:${PROBE_FORGE_HOST}.`)).ok).toBe(true);
    expect(judgeForgeDeny(run("Unable to verify if domain is safe to fetch")).ok).toBe(false);
    expect(judgeForgeDeny(run(`denied access to domain:${PROBE_FORGE_HOST}`, true)).ok).toBe(false);
  });
});

describe("judgeReviewSandboxHookSignal", () => {
  // The exact event shape the pinned 2.1.348 binary emits in stream-json
  // mode when a plugin PreToolUse hook times out: exit stays 0, no stderr
  // warning, and the tool call proceeds. The clean control is the same
  // run's result line with no informational event.
  const timeoutEvent = JSON.stringify({
    type: "system",
    subtype: "informational",
    content:
      "A hook of the \"jumi-review-shell-sandbox\" plugin didn't answer in time, so it didn't check this action.",
    level: "warning",
    tag: "hook_no_verdict",
    hook_no_verdict: {
      hook_event: "PreToolUse",
      tool_use_id: "toolu_jumi_probe",
      timed_out: true,
      plugin_id: "jumi-review-shell-sandbox@inline",
      plugin_root: "/tmp/probe-plugin",
    },
  });
  const resultEvent = JSON.stringify({ type: "result", subtype: "success", result: "JUMI-CLAUDE-FLAG-PROBE-OK" });
  const run = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false });

  test("accepts the captured hook_no_verdict event as the fail-closed signal", () => {
    const judged = judgeReviewSandboxHookSignal(run(`${timeoutEvent}\n${resultEvent}\n`), "failure");
    expect(judged.ok).toBe(true);
    expect(judged.observed).toContain("timed out");
    expect(judged.observed).toContain("didn't answer in time");
  });

  test("rejects a failure expectation when the binary emitted no hook_no_verdict", () => {
    expect(judgeReviewSandboxHookSignal(run(`${resultEvent}\n`), "failure").ok).toBe(false);
  });

  test("accepts a clean run behind a silent hook and rejects it as a failure", () => {
    const clean = run(`${resultEvent}\n`);
    expect(judgeReviewSandboxHookSignal(clean, "clean").ok).toBe(true);
    expect(judgeReviewSandboxHookSignal(clean, "failure").ok).toBe(false);
    expect(judgeReviewSandboxHookSignal(run(`${timeoutEvent}\n${resultEvent}\n`), "clean").ok).toBe(false);
  });
});

describe("judgeSubagentForgeDeny", () => {
  const denial = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: "system",
      subtype: "permission_denied",
      tool_name: "WebFetch",
      tool_use_id: "toolu_probe",
      agent_id: "agent-probe",
      message: `WebFetch denied access to domain:${PROBE_FORGE_HOST}.`,
      ...overrides,
    });
  const run = (stdout: string, timedOut = false) => ({ code: 0, stdout, stderr: "", timedOut });

  test("needs the binary's refusal from a subagent", () => {
    expect(judgeSubagentForgeDeny(run(denial())).ok).toBe(true);
    // A top-level refusal has no agent_id and must not stand in for the subagent case.
    expect(judgeSubagentForgeDeny(run(denial({ agent_id: undefined }))).ok).toBe(false);
    expect(judgeSubagentForgeDeny(run(denial({ agent_id: "" }))).ok).toBe(false);
    expect(judgeSubagentForgeDeny(run(denial({ tool_name: "Bash" }))).ok).toBe(false);
    expect(judgeSubagentForgeDeny(run(denial({ message: "Unable to verify if domain is safe to fetch" }))).ok).toBe(
      false
    );
    expect(judgeSubagentForgeDeny(run(denial(), true)).ok).toBe(false);
  });
});

describe("judgeCheckoutContext", () => {
  const loaded = { type: "user", tool_use_result: { success: true, commandName: PROBE_CHECKOUT_SKILL } };
  const run = (skills: string[], events: unknown[] = [loaded]) => ({
    code: 0,
    stdout: `${[{ type: "system", subtype: "init", skills }, ...events].map((event) => JSON.stringify(event)).join("\n")}\n`,
    stderr: "",
    timedOut: false,
  });
  const ok = (results: { ok: boolean }[]) => results.map((result) => result.ok);
  const both = [PROBE_FLEET_SKILL, PROBE_CHECKOUT_SKILL];

  test("passes only with AGENTS.md seen, both skill sources, and the checkout skill loaded", () => {
    expect(ok(judgeCheckoutContext(run(both), true))).toEqual([true, true, true, true]);
    expect(ok(judgeCheckoutContext(run(both), false))).toEqual([false, true, true, true]);
    expect(ok(judgeCheckoutContext(run([PROBE_CHECKOUT_SKILL]), true))).toEqual([true, false, true, true]);
    expect(ok(judgeCheckoutContext(run([PROBE_FLEET_SKILL]), true))).toEqual([true, true, false, true]);
    expect(ok(judgeCheckoutContext(run([], []), false))).toEqual([false, false, false, false]);
  });

  test("a skill that was listed but never loaded does not count", () => {
    expect(ok(judgeCheckoutContext(run(both, []), true))[3]).toBe(false);
    const failed = { type: "user", tool_use_result: { success: false, commandName: PROBE_CHECKOUT_SKILL } };
    expect(ok(judgeCheckoutContext(run(both, [failed]), true))[3]).toBe(false);
  });
});

describe("judgeWebPreload", () => {
  test("passes when the first request lists the tools and the run never searches", () => {
    expect(judgeWebPreload(["WebFetch"], { firstRequestTools: ["Bash", "WebFetch"], toolSearchCalls: 0 }).ok).toBe(
      true
    );
    expect(
      judgeWebPreload(["WebFetch", "mcp__searxng__search"], {
        firstRequestTools: ["WebFetch", "mcp__searxng__search"],
        toolSearchCalls: 0,
      }).ok
    ).toBe(true);
  });

  test("fails on a missing tool or any ToolSearch call", () => {
    expect(judgeWebPreload(["WebFetch"], { firstRequestTools: ["Bash"], toolSearchCalls: 0 }).ok).toBe(false);
    expect(judgeWebPreload(["WebFetch"], { firstRequestTools: ["WebFetch"], toolSearchCalls: 1 }).ok).toBe(false);
    expect(judgeWebPreload(["WebFetch"], { firstRequestTools: undefined, toolSearchCalls: 0 }).ok).toBe(false);
  });

  test("the control needs a deferred WebFetch and an observed search", () => {
    expect(judgeToolSearchControl({ firstRequestTools: ["Bash"], toolSearchCalls: 1 }).ok).toBe(true);
    expect(judgeToolSearchControl({ firstRequestTools: ["WebFetch"], toolSearchCalls: 1 }).ok).toBe(false);
    expect(judgeToolSearchControl({ firstRequestTools: ["Bash"], toolSearchCalls: 0 }).ok).toBe(false);
  });
});

describe("judgeReview", () => {
  const base = [`shared:${REVIEW_BASE_SKILL}`, "other"];
  const good = { headSeen: false, baseSeen: true, skills: base, hookRan: false };

  test("passes with the base shown and the head hidden", () => {
    expect(judgeReview(good).every((result) => result.ok)).toBe(true);
    expect(
      reviewInitSkills({
        code: 0,
        stdout: `${JSON.stringify({ type: "system", subtype: "init", skills: base })}\n`,
        stderr: "",
        timedOut: false,
      })
    ).toEqual(base);
  });

  test("fails when the head marker, head skill, or head hook leaks", () => {
    const leaked = { headSeen: true, baseSeen: false, skills: [REVIEW_HEAD_SKILL], hookRan: true };
    expect(judgeReview(leaked).every((result) => result.ok)).toBe(false);
    expect(judgeReview({ ...good, skills: [REVIEW_HEAD_SKILL] }).some((result) => !result.ok)).toBe(true);
  });
});
