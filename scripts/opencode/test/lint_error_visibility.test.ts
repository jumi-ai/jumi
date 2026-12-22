import { describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const PKG_DIR = join(import.meta.dir, "..");
const PACKAGE_JSON = join(PKG_DIR, "package.json");
const BIOME_BIN = join(PKG_DIR, "node_modules", ".bin", "biome");

// Every path the lint script has always checked. The error-visibility fix must
// not add, drop, or rename any of them.
const LINT_PATHS = [
  "src",
  "test",
  "package.json",
  "tsconfig.json",
  "knip.json",
  "../../.gitea/opencode-review.json",
  "../../.gitea/opencode-implement.json",
];

// More warnings than Biome's default 20-diagnostic cap, so a hidden-behind-the-cap
// error is guaranteed without the fix.
const WARNING_COUNT = 25;

async function loadScripts(): Promise<Record<string, string>> {
  const pkg = JSON.parse(await readFile(PACKAGE_JSON, "utf8")) as { scripts?: Record<string, string> };
  return pkg.scripts ?? {};
}

/** Flag tokens (for example `--diagnostic-level=error`) parsed out of a script. */
export function lintFlagTokens(script: string): string[] {
  return script.split(/\s+/).filter((token) => token.startsWith("--"));
}

function checkBiome(args: string[]): { exitCode: number | null; output: string } {
  const proc = Bun.spawnSync([BIOME_BIN, ...args], {
    cwd: PKG_DIR,
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = `${proc.stdout.toString()}\n${proc.stderr.toString()}`;
  return { exitCode: proc.exitCode, output };
}

describe("lint error visibility", () => {
  test("lint shows every error and still checks every path", async () => {
    const scripts = await loadScripts();
    const lint = scripts.lint ?? "";
    expect(lint).toContain("biome check");
    // Errors only, with no display cap, so a failing error is always in the log
    // no matter how many warnings and infos exist.
    expect(lint).toContain("--diagnostic-level=error");
    expect(lint).toContain("--max-diagnostics=none");
    for (const path of LINT_PATHS) {
      expect(lint.split(/\s+/)).toContain(path);
    }
    // The gate is unchanged: CI still runs the same lint script.
    expect(scripts.ci ?? "").toContain("bun run lint");
    // Local use stays easy: full output (warnings included) is one script away.
    expect(scripts["lint:all"] ?? "").toContain("biome check");
  });

  test("lint flag parsing keeps the error-display flags", () => {
    expect(lintFlagTokens("biome check --diagnostic-level=error --max-diagnostics=none src")).toEqual([
      "--diagnostic-level=error",
      "--max-diagnostics=none",
    ]);
    expect(lintFlagTokens("biome check src test")).toEqual([]);
  });

  test("an error is printed in full past the default 20-diagnostic cap", async () => {
    expect(WARNING_COUNT + 1).toBeGreaterThan(20);
    const scripts = await loadScripts();
    const flags = lintFlagTokens(scripts.lint ?? "");
    expect(flags).toContain("--diagnostic-level=error");
    expect(flags).toContain("--max-diagnostics=none");

    const fixtureDir = join(PKG_DIR, "test", ".lint-visibility-fixture");
    const warningFiles: string[] = [];
    for (let i = 1; i <= WARNING_COUNT; i++) {
      const n = String(i).padStart(2, "0");
      warningFiles.push(join(fixtureDir, `warn-${n}.ts`));
    }
    const errorFile = join(fixtureDir, "zz-format-error.ts");
    await mkdir(fixtureDir, { recursive: true });
    try {
      // noExplicitAny stays a warning (unused-code rules are errors since
      // #1128), so `any` gives warning-only diagnostics that never fail the gate.
      for (const file of warningFiles) {
        const n = file.replace(/^.*warn-/, "").replace(/\.ts$/, "");
        await writeFile(file, `export function warn${n}(value: any): any {\n  return value;\n}\n`);
      }
      await writeFile(errorFile, "export const   broken=1\n");

      // Warnings alone still pass: the gate does not change.
      const warningsOnly = checkBiome(["check", ...flags, ...warningFiles]);
      expect(warningsOnly.exitCode).toBe(0);
      expect(warningsOnly.output).not.toContain("noExplicitAny");

      // The error is printed in full even though the fixture holds more
      // diagnostics than the default cap, and nothing is hidden by the cap.
      const withError = checkBiome(["check", ...flags, ...warningFiles, errorFile]);
      expect(withError.exitCode).not.toBe(0);
      expect(withError.output).toContain("zz-format-error.ts");
      expect(withError.output).toContain("Formatter would have printed the following content");
      expect(withError.output).toContain("Found 1 error.");
      expect(withError.output).not.toContain("Diagnostics not shown");
      expect(withError.output).not.toContain("noExplicitAny");
      expect(withError.output).not.toMatch(/Found \d+ warning/);
    } finally {
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });
});
