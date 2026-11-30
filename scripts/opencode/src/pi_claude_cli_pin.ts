/**
 * Expected Claude CLI pin for the Pi Claude route (jumi#1080).
 *
 * Split from `pi_claude.ts` so a CLI-only bump needs no hand edit to Pi
 * code: the canonical pin lives in `.gitea/tool-versions.env`
 * (`CLAUDE_VERSION`, baked into the image at
 * `/app/.gitea/tool-versions.env`), and the probe compares the installed
 * binary against exactly that pin.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Trusted build pin name: the canonical version lives in `.gitea/tool-versions.env`. */
export const PI_CLAUDE_VERSION_ENV_NAME = "CLAUDE_VERSION" as const;

const PI_CLAUDE_VERSION_RE = /^\d+\.\d+\.\d+$/;

/** True when the value is a usable `CLAUDE_VERSION` pin (`X.Y.Z`). */
export function isPiClaudeCliVersion(value: string | undefined | null): value is string {
  return typeof value === "string" && PI_CLAUDE_VERSION_RE.test(value.trim());
}

/**
 * Extract the installed version from `claude --version` output.
 * Returns the full dotted version (for example `1.2.3` from
 * `1.2.3 (Claude Code)`); callers compare it for exact equality so a
 * different release never passes as a substring.
 */
export function parsePiClaudeCliVersionOutput(output: string): string | undefined {
  const match = output.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
  return match?.[1];
}

/**
 * Read `CLAUDE_VERSION` from `.gitea/tool-versions.env` text.
 * Returns undefined when the entry is missing or not a valid pin, so the
 * probe fails closed instead of comparing against a stale literal.
 */
export function parsePiClaudeExpectedCliVersionFile(text: string): string | undefined {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    if (trimmed.slice(0, eq).trim() !== PI_CLAUDE_VERSION_ENV_NAME) continue;
    const value = trimmed
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    return isPiClaudeCliVersion(value) ? value : undefined;
  }
  return undefined;
}

/**
 * Resolve the expected Claude CLI version from the trusted build/CI inputs.
 * Either side may be absent, but a present side must be a valid pin and both
 * present sides must agree; otherwise this throws so the probe fails closed.
 */
export function resolvePiClaudeExpectedCliVersion(opts: {
  envValue?: string | undefined;
  fileValue?: string | undefined;
}): string {
  const envRaw = opts.envValue?.trim() ?? "";
  const fileRaw = opts.fileValue?.trim() ?? "";
  const envPresent = envRaw !== "";
  const filePresent = fileRaw !== "";
  if (envPresent && !isPiClaudeCliVersion(envRaw)) {
    throw new Error(`pi-claude expected CLI version is invalid: ${JSON.stringify(opts.envValue)}`);
  }
  if (filePresent && !isPiClaudeCliVersion(fileRaw)) {
    throw new Error(`pi-claude expected CLI version is invalid: ${JSON.stringify(opts.fileValue)}`);
  }
  if (envPresent && filePresent && envRaw !== fileRaw) {
    throw new Error(
      `pi-claude expected CLI version mismatch: env ${JSON.stringify(envRaw)} != file ${JSON.stringify(fileRaw)}`
    );
  }
  const expected = envPresent ? envRaw : fileRaw;
  if (!isPiClaudeCliVersion(expected)) {
    throw new Error("pi-claude expected CLI version is missing (CLAUDE_VERSION in .gitea/tool-versions.env)");
  }
  return expected;
}

/** Exact identity check: the installed binary must report exactly the expected pin. */
export function isPiClaudeCliVersionMatch(actualOutput: string, expected: string): boolean {
  if (!isPiClaudeCliVersion(expected)) return false;
  const actual = parsePiClaudeCliVersionOutput(actualOutput);
  return actual === expected.trim();
}

/**
 * Load the expected CLI pin from the trusted build/CI inputs: the
 * `CLAUDE_VERSION` env when CI provides it plus the baked
 * `.gitea/tool-versions.env` copies. Both present sides must agree;
 * a missing or invalid pin throws so the probe fails closed.
 */
export async function loadPiClaudeExpectedCliVersion(
  opts: { envValue?: string | undefined; candidates?: readonly string[] } = {}
): Promise<string> {
  const candidates = opts.candidates ?? [
    "/app/.gitea/tool-versions.env",
    join(import.meta.dir, "..", "..", "..", ".gitea", "tool-versions.env"),
  ];
  let fileValue: string | undefined;
  for (const candidate of candidates) {
    try {
      const text = await readFile(candidate, "utf8");
      const parsed = parsePiClaudeExpectedCliVersionFile(text);
      if (parsed !== undefined) {
        fileValue = parsed;
        break;
      }
    } catch {
      // Try the next candidate; a missing/unreadable copy is not the verdict.
    }
  }
  // A file that exists but carries no valid pin still fails closed: fall back
  // to the raw text so an invalid entry is not mistaken for a missing file.
  if (fileValue === undefined) {
    for (const candidate of candidates) {
      try {
        const text = await readFile(candidate, "utf8");
        const direct = text
          .split("\n")
          .map((line) => line.trim())
          .find((line) => !line.startsWith("#") && line.startsWith(`${PI_CLAUDE_VERSION_ENV_NAME}=`));
        if (direct !== undefined) {
          fileValue = direct.slice(direct.indexOf("=") + 1).trim();
          break;
        }
      } catch {
        // Already tried above; keep looking.
      }
    }
  }
  return resolvePiClaudeExpectedCliVersion({ envValue: opts.envValue, fileValue });
}
