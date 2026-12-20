import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const WORKFLOWS_DIR = join(repoRoot, ".github", "workflows");
const NIGHTLY_RELEASE_WORKFLOW = "jumi-nightly-release.yml";

type ForbiddenWrite = "ghcr-release-tag" | "git-tag-or-release" | "contents-write";

interface WorkflowViolation {
  workflow: string;
  kind: ForbiddenWrite;
}

type Assignments = Map<string, Set<string>>;

/** Drop full-line YAML comments so explanatory prose cannot trip the write guards. */
function stripComments(text: string): string {
  return text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

const SHA_PLACEHOLDER = "<sha>";

const RELEASE_OR_TAG_ENDPOINT =
  /(?:\/git\/refs\b|\/git\/tags\b|\/releases\b|\/api\/v1\/repos\/[^\s"'`]+\/(?:tags|releases)\b)/;
const API_WRITE_METHOD =
  /(?:-X\s*(?:POST|PUT|PATCH|DELETE)\b|--request(?:\s+|=)(?:POST|PUT|PATCH|DELETE)\b|--method(?:\s+|=)(?:POST|PUT|PATCH|DELETE)\b|\bmethod\s*[:=]\s*['"]?(?:POST|PUT|PATCH|DELETE)\b)/i;
const CURL_BODY_FLAG =
  /(?:^|\s)(?:--data(?:-[a-z]+)?(?:=|\s|$)|--json(?:=|\s|$)|--form(?:=|\s|$)|--upload-file(?:=|\s|$)|-[A-Za-z]*[dFT][A-Za-z]*(?=\s|$|=|@|['"]))/;
const CURL_GET_FLAG = /(?:^|\s)(?:-G\b|--get\b)/;
const GH_API_BODY_FLAG = /(?:^|\s)(?:-f|--field|-F|--raw-field|--input)(?:\s|=|$)/;

const GIT_TAG_CREATE = /\bgit\s+(?:-C\s+\S+\s+)?tag\b(?!\s+(?:-l|--list)\b)/;
const GH_RELEASE_CREATE = /\bgh\s+release\s+create\b/;
const RELEASE_ACTION = /\b(?:softprops\/action-gh-release|ncipollo\/release-action|actions\/create-release)\b/;
const RELEASE_TS_PUBLISH = /\brelease\.ts\s+(?:publish-github|publish)\b/;
const GRAPHQL_TAG_OR_RELEASE_WRITE = /\b(?:createRef|createRelease)\b/;

const CONTENTS_WRITE = /\bcontents\s*:\s*['"]?write\b/;
const WRITE_ALL = /\bpermissions\s*:\s*['"]?write-all\b/;

const CANDIDATE_TAG_NAME = /^sha-(?:<sha>|[0-9a-f]{7,40})$/i;

function isNightlyRelease(workflow: string): boolean {
  return workflow === NIGHTLY_RELEASE_WORKFLOW;
}

function unquote(text: string): string {
  let value = text.trim();
  for (let pass = 0; pass < 2; pass++) {
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
  }
  return value;
}

/** Extract a shell assignment's value: quoted string, or the first token. */
function shellAssignmentValue(rest: string): string {
  const text = rest.trim();
  if (text.startsWith('"') || text.startsWith("'")) {
    const quote = text[0];
    let value = "";
    for (let i = 1; i < text.length; i++) {
      const ch = text[i];
      if (quote === '"' && ch === "\\" && i + 1 < text.length) {
        value += text[++i];
        continue;
      }
      if (ch === quote) break;
      value += ch;
    }
    return value;
  }
  const end = text.search(/[\s;&|]/);
  return end === -1 ? text : text.slice(0, end);
}

/**
 * Collect in-file variable values from YAML env entries, `$GITHUB_ENV` writes,
 * and shell assignments so tags/refspecs reached through a variable resolve.
 */
function collectAssignments(body: string): Assignments {
  const assignments: Assignments = new Map();
  const add = (name: string, raw: string): void => {
    const value = unquote(raw);
    if (!value) return;
    const existing = assignments.get(name) ?? new Set<string>();
    existing.add(value);
    assignments.set(name, existing);
  };

  for (const line of body.split("\n")) {
    // YAML env entry (`IMAGE: ...`); lowercase keys (name/uses/run/with) are skipped.
    const yaml = /^\s*(?:-\s+)?([A-Z][A-Z0-9_]*):\s+(.+?)\s*$/.exec(line);
    if (yaml) add(yaml[1], yaml[2]);

    // Step output into $GITHUB_ENV: echo "KEY=value" >> "$GITHUB_ENV".
    if (/\bGITHUB_ENV\b/.test(line) && line.includes(">>")) {
      const before = line.slice(0, line.indexOf(">>"));
      for (const match of before.matchAll(/\b([A-Z][A-Z0-9_]*)=([^\s"']+)/g)) {
        add(match[1], match[2]);
      }
    }

    // Shell assignment in a run step: KEY=value, KEY="value", KEY=$(...).
    const shell = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (shell) add(shell[1], shellAssignmentValue(shell[2]));
  }
  return assignments;
}

/** Expand in-file variables and `github.sha`; unresolved expressions stay visible. */
function resolveValue(raw: string, assignments: Assignments): string {
  let text = unquote(raw);
  const lookup = (name: string): string | null => {
    if (name === "GITHUB_SHA") return SHA_PLACEHOLDER;
    const values = assignments.get(name);
    if (!values || values.size !== 1) return null;
    return [...values][0];
  };
  for (let pass = 0; pass < 12; pass++) {
    let next = text;
    next = next.replace(/\$\{\{\s*github\.sha\s*\}\}/gi, SHA_PLACEHOLDER);
    next = next.replace(
      /\$\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g,
      (match: string, name: string) => lookup(name) ?? match
    );
    next = next.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match: string, name: string) => lookup(name) ?? match);
    next = next.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (match: string, name: string) => lookup(name) ?? match);
    if (next === text) break;
    text = next;
  }
  return text;
}

function hasUnresolved(text: string): boolean {
  return /[$`]|\{\{|\}\}|\s/.test(text);
}

function imageTag(ref: string): string | null {
  const base = ref.includes("@") ? ref.slice(0, ref.indexOf("@")) : ref;
  const lastSlash = base.lastIndexOf("/");
  const afterSlash = lastSlash >= 0 ? base.slice(lastSlash + 1) : base;
  const colon = afterSlash.lastIndexOf(":");
  return colon < 0 ? null : afterSlash.slice(colon + 1);
}

function isCandidateTagName(tag: string): boolean {
  return !hasUnresolved(tag) && CANDIDATE_TAG_NAME.test(tag);
}

function isCandidateImageRef(ref: string): boolean {
  if (hasUnresolved(ref)) return false;
  const tag = imageTag(ref);
  return tag !== null && isCandidateTagName(tag);
}

/** Split a shell line on quotes and operators, preserving quoted expressions. */
function shellWords(text: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < text.length) {
        current += text[++i];
        continue;
      }
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        words.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) words.push(current);
  return words;
}

function commandSegments(line: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let depth = 0;
  const push = (): void => {
    const text = current.trim();
    if (text) segments.push(text);
    current = "";
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (quote) {
      current += ch;
      if (quote === '"' && ch === "\\" && i + 1 < line.length) {
        current += line[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "$" && next === "(") {
      depth++;
      current += ch;
      continue;
    }
    if (ch === ")" && depth > 0) {
      depth--;
      current += ch;
      continue;
    }
    if (depth === 0 && ch === ";") {
      push();
      continue;
    }
    if (depth === 0 && ch === "|") {
      push();
      if (next === "|") i++;
      continue;
    }
    if (depth === 0 && ch === "&" && next === "&") {
      push();
      i++;
      continue;
    }
    current += ch;
  }
  push();
  return segments;
}

/** Join backslash continuations and split a run script into logical command lines. */
function logicalCommandLines(script: string): string[] {
  const result: string[] = [];
  let buffer = "";
  for (const raw of script.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.endsWith("\\")) {
      buffer += `${buffer ? " " : ""}${line.slice(0, -1).trimEnd()}`;
      continue;
    }
    buffer += `${buffer ? " " : ""}${line}`;
    result.push(buffer);
    buffer = "";
  }
  if (buffer) result.push(buffer);
  return result;
}

function extractRunScripts(body: string): string[] {
  const lines = body.split("\n");
  const scripts: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const keyIndent = match[1].length;
    const rest = match[2].trim();
    if (/^[|>][+-]?$/.test(rest) || rest === "") {
      const scriptLines: string[] = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const line = lines[j];
        if (!line.trim()) {
          scriptLines.push("");
          continue;
        }
        const indent = /^(\s*)/.exec(line)?.[1].length ?? 0;
        if (indent <= keyIndent) break;
        scriptLines.push(line);
      }
      scripts.push(scriptLines.join("\n"));
      i = j - 1;
    } else {
      scripts.push(unquote(rest));
    }
  }
  return scripts;
}

function yamlListItemBlocks(body: string): string[] {
  const blocks: string[] = [];
  let current: string[] | null = null;
  let currentIndent = -1;
  const flush = (): void => {
    if (current) {
      blocks.push(current.join("\n"));
      current = null;
    }
  };
  for (const line of body.split("\n")) {
    const item = /^(\s*)-\s/.exec(line);
    if (item) {
      const indent = item[1].length;
      if (current && indent > currentIndent) {
        current.push(line);
        continue;
      }
      flush();
      current = [line];
      currentIndent = indent;
      continue;
    }
    if (!current) continue;
    const indent = /^(\s*)/.exec(line)?.[1].length ?? 0;
    if (!line.trim() || indent > currentIndent) current.push(line);
    else flush();
  }
  flush();
  return blocks;
}

function yamlFieldValues(block: string, key: string): string[] {
  const lines = block.split("\n");
  const values: string[] = [];
  const pattern = new RegExp(`^(\\s*)${key}:\\s*(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const match = pattern.exec(lines[i]);
    if (!match) continue;
    const keyIndent = match[1].length;
    const rest = match[2].trim();
    if (/^[|>][+-]?$/.test(rest)) {
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (!line.trim()) continue;
        const indent = /^(\s*)/.exec(line)?.[1].length ?? 0;
        if (indent <= keyIndent) break;
        const entry = line.trim().replace(/^-\s+/, "");
        if (entry) values.push(entry);
      }
      continue;
    }
    if (rest) {
      const scalar = unquote(rest);
      if (scalar.startsWith("[") && scalar.endsWith("]")) {
        for (const part of scalar.slice(1, -1).split(",")) {
          const item = unquote(part);
          if (item) values.push(item);
        }
      } else {
        values.push(scalar);
      }
      continue;
    }
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (!line.trim()) continue;
      const indent = /^(\s*)/.exec(line)?.[1].length ?? 0;
      if (indent <= keyIndent) break;
      const item = /^\s*-\s+(.+?)\s*$/.exec(line);
      if (item) values.push(unquote(item[1]));
    }
  }
  return values;
}

function optionValues(args: string[], short: string, long: string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === short || long.includes(arg)) {
      if (i + 1 < args.length) values.push(args[++i]);
      continue;
    }
    const longEq = long.find((name) => arg.startsWith(`${name}=`));
    if (longEq) {
      values.push(arg.slice(longEq.length + 1));
      continue;
    }
    if (arg.startsWith(`${short}=`)) {
      values.push(arg.slice(short.length + 1));
      continue;
    }
    if (arg.startsWith(short) && !arg.startsWith("--") && arg.length > short.length) {
      values.push(arg.slice(short.length));
    }
  }
  return values;
}

function positionalArgs(args: string[]): string[] {
  return args.filter((arg) => !arg.startsWith("-"));
}

/** A `docker/build-push-action` step that pushes only candidate tags is allowed. */
function actionPushesForbiddenGhcr(body: string, assignments: Assignments): boolean {
  for (const block of yamlListItemBlocks(body)) {
    if (!/^\s*uses:\s*docker\/build-push-action(?:@|\s|$)/m.test(block)) continue;
    const pushValues = yamlFieldValues(block, "push");
    if (pushValues.length === 0) continue;
    const pushes = pushValues.some((value) => resolveValue(value, assignments).trim().toLowerCase() !== "false");
    if (!pushes) continue;
    const tags = yamlFieldValues(block, "tags");
    if (tags.length === 0) return true;
    if (tags.some((tag) => !isCandidateImageRef(resolveValue(tag, assignments)))) return true;
  }
  return false;
}

function segmentPushesForbiddenGhcr(segment: string, assignments: Assignments): boolean {
  const forbiddenRef = (raw: string): boolean => !isCandidateImageRef(resolveValue(raw, assignments));
  const forbiddenTagName = (raw: string): boolean => !isCandidateTagName(resolveValue(raw, assignments));
  const argsAfter = (pattern: RegExp): string[] | null => {
    const match = pattern.exec(segment);
    if (!match) return null;
    return shellWords(segment.slice(match.index + match[0].length));
  };

  const pushArgs = argsAfter(/\bdocker\s+push\b/);
  if (pushArgs) {
    const refs: string[] = [];
    for (let i = 0; i < pushArgs.length; i++) {
      const arg = pushArgs[i];
      if (arg === "--all-tags" || arg === "-a") return true;
      if (arg === "--platform") {
        i++;
        continue;
      }
      if (arg.startsWith("-")) continue;
      refs.push(arg);
    }
    if (refs.length === 0 || refs.some(forbiddenRef)) return true;
  }

  const imagetoolsArgs = argsAfter(/\bdocker\s+buildx\s+imagetools\s+create\b/);
  if (imagetoolsArgs) {
    const tags = optionValues(imagetoolsArgs, "-t", ["--tag"]);
    if (tags.length === 0 || tags.some(forbiddenRef)) return true;
  }

  const buildxArgs = argsAfter(/\bdocker\s+buildx\s+(?:build|bake)\b/);
  if (buildxArgs) {
    const outputs = optionValues(buildxArgs, "-o", ["--output"]);
    const pushes =
      buildxArgs.some((arg) => arg === "--push" || /^--push=(?:true|1)$/i.test(arg)) ||
      outputs.some((value) => /type=registry|push=true/i.test(value));
    if (pushes) {
      const tags = optionValues(buildxArgs, "-t", ["--tag"]);
      if (tags.length === 0 || tags.some(forbiddenRef)) return true;
    }
  }

  const manifestArgs = argsAfter(/\bdocker\s+manifest\s+push\b/);
  if (manifestArgs) {
    const refs = positionalArgs(manifestArgs);
    if (refs.length === 0 || refs.some(forbiddenRef)) return true;
  }

  for (const tool of ["crane", "oras"] as const) {
    const match = new RegExp(`\\b${tool}\\s+(tag|copy|cp|push)\\b`).exec(segment);
    if (!match) continue;
    const sub = match[1];
    const args = positionalArgs(shellWords(segment.slice(match.index + match[0].length)));
    if (sub === "tag") {
      const tagArg = args[1];
      if (!tagArg || forbiddenTagName(tagArg)) return true;
    } else if (sub === "copy" || sub === "cp") {
      const dest = args[1];
      if (!dest || forbiddenRef(dest)) return true;
    } else {
      const refs = args.filter((arg) => /[:@]/.test(arg) || arg.startsWith("ghcr.io/"));
      if (refs.length === 0 || refs.some(forbiddenRef)) return true;
    }
  }
  return false;
}

function segmentWritesGitTagPush(segment: string): boolean {
  const match = /\bgit\s+push\b/.exec(segment);
  if (!match) return false;
  const args = shellWords(segment.slice(match.index + match[0].length));
  const positionals: string[] = [];
  const flagsWithValue = new Set(["--repo", "-o", "--push-option", "--receive-pack", "--exec"]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--tags" || arg === "--follow-tags" || arg === "--mirror" || arg === "--all") return true;
    if (flagsWithValue.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    positionals.push(arg);
  }
  for (const refspec of positionals.slice(1)) {
    // A tag hidden behind a shell or GitHub variable is rejected.
    if (/[$`]|\{\{/.test(refspec)) return true;
    if (/(?:^|\/)refs\/tags(?:\/|$)/.test(refspec)) return true;
    const dst = refspec.includes(":") ? refspec.slice(refspec.indexOf(":") + 1) : refspec;
    if (/^(?:v?\d+\.\d+\.\d+|latest)$/i.test(dst)) return true;
  }
  return false;
}

/** curl/gh API calls that create or move a tag or Release, explicit or implicit POST. */
function lineWritesReleaseApi(line: string): boolean {
  if (!RELEASE_OR_TAG_ENDPOINT.test(line)) return false;
  if (/\bcurl\b/.test(line)) {
    if (API_WRITE_METHOD.test(line)) return true;
    if (CURL_GET_FLAG.test(line)) return false;
    return CURL_BODY_FLAG.test(line);
  }
  if (/\bgh\s+api\b/.test(line)) {
    if (API_WRITE_METHOD.test(line)) return true;
    const explicitGet = /(?:-X|--method)(?:\s+|=)GET\b/i.test(line);
    return !explicitGet && GH_API_BODY_FLAG.test(line);
  }
  return false;
}

function bodyWritesReleaseApi(body: string): boolean {
  for (const match of body.matchAll(new RegExp(RELEASE_OR_TAG_ENDPOINT.source, "g"))) {
    const index = match.index ?? 0;
    const start = Math.max(0, index - 400);
    const end = Math.min(body.length, index + match[0].length + 400);
    if (API_WRITE_METHOD.test(body.slice(start, end))) return true;
  }
  return false;
}

function scanRunScripts(body: string, assignments: Assignments): { ghcr: boolean; release: boolean } {
  const result = { ghcr: false, release: false };
  for (const script of extractRunScripts(body)) {
    for (const line of logicalCommandLines(script)) {
      if (lineWritesReleaseApi(line)) result.release = true;
      for (const segment of commandSegments(line)) {
        if (segmentPushesForbiddenGhcr(segment, assignments)) result.ghcr = true;
        if (segmentWritesGitTagPush(segment)) result.release = true;
      }
    }
  }
  return result;
}

function workflowViolations(workflow: string, text: string): WorkflowViolation[] {
  const body = stripComments(text);
  const assignments = collectAssignments(body);
  const scriptScan = scanRunScripts(body, assignments);
  const violations: WorkflowViolation[] = [];
  if (actionPushesForbiddenGhcr(body, assignments) || scriptScan.ghcr) {
    violations.push({ workflow, kind: "ghcr-release-tag" });
  }
  if (
    GIT_TAG_CREATE.test(body) ||
    GH_RELEASE_CREATE.test(body) ||
    RELEASE_ACTION.test(body) ||
    RELEASE_TS_PUBLISH.test(body) ||
    GRAPHQL_TAG_OR_RELEASE_WRITE.test(body) ||
    bodyWritesReleaseApi(body) ||
    scriptScan.release
  ) {
    violations.push({ workflow, kind: "git-tag-or-release" });
  }
  if (CONTENTS_WRITE.test(body) || WRITE_ALL.test(body)) {
    violations.push({ workflow, kind: "contents-write" });
  }
  return violations;
}

/** Every workflow except the nightly release workflow must be free of release writes. */
function releaseWriterViolations(files: Record<string, string>): WorkflowViolation[] {
  return Object.entries(files)
    .filter(([workflow]) => !isNightlyRelease(workflow))
    .flatMap(([workflow, text]) => workflowViolations(workflow, text));
}

async function readWorkflowFiles(dir = WORKFLOWS_DIR): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (current: string): Promise<void> => {
    const entries = (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        files[relative(dir, full).split(sep).join("/")] = await readFile(full, "utf8");
      }
    }
  };
  await walk(dir);
  return files;
}

function candidateIdiomFixture(candidateTag: string): string {
  return `name: Fixture release writer
on:
  workflow_dispatch:
jobs:
  write:
    runs-on: ubuntu-latest
    env:
      IMAGE: ghcr.io/jumi-ai/jumi-worker
    steps:
      - name: Compute candidate tag
        run: |
          echo "CANDIDATE_TAG=${candidateTag}" >> "\${GITHUB_ENV}"
      - name: Build and push candidate image
        uses: docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc
        with:
          context: .
          push: true
          tags: |
            \${{ env.IMAGE }}:\${{ env.CANDIDATE_TAG }}
`;
}

describe("release workflow write guard", () => {
  test("only the nightly release workflow may write release state across every workflow file", async () => {
    const files = await readWorkflowFiles();
    expect(Object.keys(files)).toContain(NIGHTLY_RELEASE_WORKFLOW);
    // The nightly itself still exercises every permitted write class.
    const nightly = files[NIGHTLY_RELEASE_WORKFLOW] ?? "";
    expect(nightly).toContain("contents: write");
    expect(nightly).toContain("imagetools create");
    expect(nightly).toContain("publish-github --target-sha");
    expect(releaseWriterViolations(files)).toEqual([]);
  });

  test("allows the candidate build-push idiom that resolves only to sha-<SHA>", () => {
    expect(releaseWriterViolations({ "fixture-candidate.yml": candidateIdiomFixture("sha-${GITHUB_SHA}") })).toEqual(
      []
    );
  });

  const fixtureHeader = `name: Fixture release writer
on:
  workflow_dispatch:
jobs:
  write:
    runs-on: ubuntu-latest
    steps:
`;

  const fixtures: Array<{ name: string; kind: ForbiddenWrite; body: string }> = [
    {
      name: "imagetools create moves a version tag",
      kind: "ghcr-release-tag",
      body: `${fixtureHeader}      - name: Move version tag
        run: docker buildx imagetools create -t ghcr.io/jumi-ai/jumi-reviewer:v1.2.3 ghcr.io/jumi-ai/jumi-reviewer@sha256:${"a".repeat(64)}
`,
    },
    {
      name: "docker push pushes latest",
      kind: "ghcr-release-tag",
      body: `${fixtureHeader}      - name: Push latest
        run: docker push ghcr.io/jumi-ai/jumi-worker:latest
`,
    },
    {
      name: "buildx --push pushes a version expression tag",
      kind: "ghcr-release-tag",
      body: `${fixtureHeader}      - name: Build and push version
        run: docker buildx build --push -t ghcr.io/jumi-ai/jumi-worker:\${{ env.VERSION }} .
`,
    },
    {
      name: "candidate build-push idiom with CANDIDATE_TAG=latest",
      kind: "ghcr-release-tag",
      body: candidateIdiomFixture("latest"),
    },
    {
      name: "candidate build-push idiom with CANDIDATE_TAG=v1.2.3",
      kind: "ghcr-release-tag",
      body: candidateIdiomFixture("v1.2.3"),
    },
    {
      name: "docker push with a tag variable assigned in-file",
      kind: "ghcr-release-tag",
      body: `${fixtureHeader}      - name: Push variable tag
        run: |
          TAG=v1.2.3
          docker push ghcr.io/jumi-ai/jumi-worker:\$TAG
`,
    },
    {
      name: "crane tag moves a version tag",
      kind: "ghcr-release-tag",
      body: `${fixtureHeader}      - name: Tag with crane
        run: crane tag ghcr.io/jumi-ai/jumi-worker@sha256:${"b".repeat(64)} v1.2.3
`,
    },
    {
      name: "oras tag moves latest",
      kind: "ghcr-release-tag",
      body: `${fixtureHeader}      - name: Tag with oras
        run: oras tag ghcr.io/jumi-ai/jumi-worker@sha256:${"c".repeat(64)} latest
`,
    },
    {
      name: "git tag creation and push",
      kind: "git-tag-or-release",
      body: `${fixtureHeader}      - name: Create tag
        run: |
          git tag -a v1.2.3 -m v1.2.3
          git push origin --tags
`,
    },
    {
      name: "git push of a variable refspec",
      kind: "git-tag-or-release",
      body: `${fixtureHeader}      - name: Push tag variable
        run: |
          TAG=v1.2.3
          git push origin \$TAG
`,
    },
    {
      name: "GitHub Release creation",
      kind: "git-tag-or-release",
      body: `${fixtureHeader}      - name: Create release
        run: gh release create v1.2.3 --title v1.2.3
`,
    },
    {
      name: "release.ts publish-github from a non-nightly workflow",
      kind: "git-tag-or-release",
      body: `${fixtureHeader}      - name: Publish
        run: bun src/release.ts publish-github --target-sha abc --version v1.2.3
`,
    },
    {
      name: "GitHub API tag creation",
      kind: "git-tag-or-release",
      body: `${fixtureHeader}      - name: Create ref
        run: curl -sS -X POST -H "Authorization: Bearer $TOKEN" "https://api.github.com/repos/jumi-ai/jumi/git/refs"
`,
    },
    {
      name: "GitHub API Release creation through curl implicit POST",
      kind: "git-tag-or-release",
      body: `${fixtureHeader}      - name: Post release payload
        run: curl -sS -d @payload.json "https://api.github.com/repos/jumi-ai/jumi/releases"
`,
    },
    {
      name: "contents write permission",
      kind: "contents-write",
      body: `name: Fixture release writer
on:
  workflow_dispatch:
permissions:
  contents: write
jobs:
  write:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
    },
  ];

  for (const fixture of fixtures) {
    test(`fails on a fixture workflow that ${fixture.name}`, () => {
      const violations = releaseWriterViolations({ "fixture-writer.yml": fixture.body });
      expect(violations.map((violation) => violation.kind)).toContain(fixture.kind);
      expect(violations.every((violation) => violation.workflow === "fixture-writer.yml")).toBe(true);
    });
  }
});
