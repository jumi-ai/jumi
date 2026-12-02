import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TARGET = "JUMI_ALLOW_UNSANDBOXED_REVIEWS";

/**
 * Return human-readable hits for direct `process.env` assignments of the
 * unsandboxed escape switch in `source`. Catches:
 * - `process.env.JUMI_ALLOW_UNSANDBOXED_REVIEWS = ...`
 * - `process.env["JUMI_ALLOW_UNSANDBOXED_REVIEWS"] = ...` (either quote)
 * - `process.env[ALIAS] = ...` where `ALIAS` is a local
 *   `const|let|var ALIAS = "JUMI_ALLOW_UNSANDBOXED_REVIEWS"` in the same file.
 * - `process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV] = ...` (or any bracket
 *   expression mentioning `ALLOW_UNSANDBOXED_REVIEWS` / `JUMI_ALLOW...` ,
 *   e.g. an imported constant alias).
 * `withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" })` is not a direct
 * assignment and is never flagged. `delete process.env...` is not an
 * assignment and is never flagged.
 */
export function findDirectUnsandboxedAssignments(source: string): string[] {
  const hits: string[] = [];
  const lines = source.split("\n");
  const aliasNames = new Set<string>();
  const aliasDecl = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*["']JUMI_ALLOW_UNSANDBOXED_REVIEWS["']/g;
  let m: RegExpExecArray | null = aliasDecl.exec(source);
  while (m !== null) {
    aliasNames.add(m[1]);
    m = aliasDecl.exec(source);
  }

  const dotAssign = /process\.env\.JUMI_ALLOW_UNSANDBOXED_REVIEWS\s*=(?![=>])/;
  const literalBracketAssign = /process\.env\[\s*["']JUMI_ALLOW_UNSANDBOXED_REVIEWS["']\s*\]\s*=(?![=>])/;
  // Imported (or otherwise out-of-file) constant alias, e.g.
  // `process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV] = ...`. The bracket expression
  // mentions the switch name but is not a local string-literal declaration,
  // so the local-alias pass above misses it. Generic `process.env[key]`
  // helpers do not mention the name and stay unflagged; `delete` lines have
  // no trailing `=` and stay unflagged.
  const importedAliasAssign =
    /process\.env\[\s*[^\]]*(?:JUMI_ALLOW_UNSANDBOXED_REVIEWS|ALLOW_UNSANDBOXED_REVIEWS)[^\]]*\]\s*=(?![=>])/;
  const aliasAssigns = [...aliasNames].map((name) => ({
    name,
    re: new RegExp(`process\\.env\\[\\s*${name}\\s*\\]\\s*=(?![=>])`),
  }));

  lines.forEach((line, idx) => {
    if (dotAssign.test(line)) hits.push(`${idx + 1}: direct process.env.${TARGET} assignment`);
    else if (literalBracketAssign.test(line)) hits.push(`${idx + 1}: direct process.env["${TARGET}"] assignment`);
    else if (importedAliasAssign.test(line))
      hits.push(`${idx + 1}: direct process.env[...] assignment mentioning ${TARGET}`);
    for (const { name, re } of aliasAssigns) {
      if (re.test(line)) hits.push(`${idx + 1}: direct process.env[${name}] assignment (alias for ${TARGET})`);
    }
  });
  return hits;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("unsandboxed env hygiene", () => {
  test("counter-case: direct assignment through a constant alias is flagged, withEnv is not", () => {
    const leaking = `const X = "JUMI_ALLOW_UNSANDBOXED_REVIEWS";\nprocess.env[X] = "1";\n`;
    expect(findDirectUnsandboxedAssignments(leaking).length).toBeGreaterThan(0);

    const literalLeak = `process.env.JUMI_ALLOW_UNSANDBOXED_REVIEWS = "1";\n`;
    expect(findDirectUnsandboxedAssignments(literalLeak).length).toBeGreaterThan(0);

    const bracketLeak = `process.env["JUMI_ALLOW_UNSANDBOXED_REVIEWS"] = "1";\n`;
    expect(findDirectUnsandboxedAssignments(bracketLeak).length).toBeGreaterThan(0);

    const importedAliasLeak = `process.env[ALLOW_UNSANDBOXED_REVIEWS_ENV] = "1";\n`;
    expect(findDirectUnsandboxedAssignments(importedAliasLeak).length).toBeGreaterThan(0);

    const clean = `await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {\n  await run();\n});\n`;
    expect(findDirectUnsandboxedAssignments(clean)).toEqual([]);

    const cleanRestore = `const restore = withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" });\nrestore();\n`;
    expect(findDirectUnsandboxedAssignments(cleanRestore)).toEqual([]);
  });

  test("no test file assigns the escape switch directly", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const files = walk(here).filter(
      (f) => !f.endsWith("harness/env.ts") && !f.endsWith("unsandboxed_env_hygiene.test.ts")
    );
    const offenders: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const hits = findDirectUnsandboxedAssignments(source);
      for (const hit of hits) offenders.push(`${file}: ${hit}`);
    }
    expect(offenders).toEqual([]);
  });
});
