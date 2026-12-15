import { describe, expect, test } from "bun:test";
import { collectPiSessionTelemetry } from "../src/pi_telemetry.ts";

describe("collectPiSessionTelemetry exactly-once-per-entry", () => {
  test("same usage object at both levels is counted once", () => {
    const shared = { input: 100, output: 50 };
    const branch = [{ type: "message", message: { role: "assistant", usage: shared }, usage: shared }];
    const got = collectPiSessionTelemetry(branch);
    expect(got.usage).toMatchObject({ inputTokens: 100, outputTokens: 50 });
  });

  test("equal-value usage at both levels is counted once, not summed", () => {
    const branch = [
      {
        type: "message",
        message: { role: "assistant", usage: { input: 100, output: 50 } },
        usage: { input: 100, output: 50 },
      },
    ];
    const got = collectPiSessionTelemetry(branch);
    expect(got.usage).toMatchObject({ inputTokens: 100, outputTokens: 50 });
  });

  test("duplicated allowance at both levels is counted once", () => {
    const branch = [
      {
        type: "message",
        message: { role: "assistant", usage: { input: 10, output: 5, opencode: { allowance: 0.04 } } },
        usage: { input: 10, output: 5, opencode: { allowance: 0.04 } },
      },
    ];
    const got = collectPiSessionTelemetry(branch);
    expect(got.allowanceUsd).toBeCloseTo(0.04, 9);
    expect(got.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 });
  });

  test("complementary cells across levels merge without loss", () => {
    const branch = [
      {
        type: "message",
        message: { role: "assistant", usage: { output: 50 } },
        usage: { input: 100 },
      },
    ];
    const got = collectPiSessionTelemetry(branch);
    expect(got.usage).toMatchObject({ inputTokens: 100, outputTokens: 50 });
  });

  test("messages still sum across entries", () => {
    const branch = [
      {
        type: "message",
        message: { role: "assistant", usage: { input: 100, output: 50 } },
        usage: { input: 100, output: 50 },
      },
      { type: "message", message: { role: "assistant", usage: { input: 200, output: 25 } } },
    ];
    const got = collectPiSessionTelemetry(branch);
    expect(got.usage).toMatchObject({ inputTokens: 300, outputTokens: 75 });
  });

  test("an assistant message with no usage envelope leaves allowance unknown", () => {
    const branch = [
      {
        type: "message",
        message: { role: "assistant", usage: { input: 10, output: 5, opencode: { allowance: 0.02 } } },
      },
      { type: "message", message: { role: "assistant", stopReason: "stop" } },
    ];
    const got = collectPiSessionTelemetry(branch);
    expect(got.allowanceUsd).toBeUndefined();
    expect(got.allowanceComplete).toBe(false);
    expect(got.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 });
  });
});
