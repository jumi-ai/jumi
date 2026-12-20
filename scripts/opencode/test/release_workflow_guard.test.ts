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

const SHA = "<sha>";
const CANDIDATE_TAG_NAME = /^sha-(?:<sha>|[0-9a-f]{7,40})$/i;

/**
 * Release-write tokens, matched as substrings anywhere on a comment-stripped
 * line. The guard deliberately parses no workflow or shell grammar: a new
 * legitimate construct goes in `GHCR_WRITE_ALLOWLIST` with a reason, and
 * everything else fails closed.
 */
const GHCR_WRITE_TOKENS = [/build-push-action/i, /imagetools/i, /crane/i, /oras/i, /docker\s+push/i, /--push/i];

const GIT_RELEASE_TOKENS = [
  /--tags/i,
  /git.*tag/i,
  /gh\s+release/i,
  /\/releases/i,
  /\/git\/(?:refs|tags)/i,
  /createRelease|createRef/i,
  /action-gh-release|release-action|create-release/i,
  /release\.ts\s+publish/i,
];

const PERMISSION_WRITE_TOKENS = [/contents\s*:\s*['"]?write/i, /write-all/i];

/**
 * The only non-nightly workflows allowed to contain GHCR-write tokens, each
 * with the reason it is safe. Every pushed tag in an allowlisted file must
 * resolve to the `sha-<SHA>` candidate form; a tag or push flag the guard
 * cannot resolve is a violation, not a pass.
 */
const GHCR_WRITE_ALLOWLIST: Record<string, string> = {
  "jumi-worker-image.yml": "pushes only the sha-<SHA> candidate worker tag the probes verify",
  "jumi-reviewer-image.yml": "pushes only the sha-<SHA> candidate reviewer tag the probes verify",
  "opencode-checks.yml": "builds both images with load: true and never pushes",
};

type Assignments = Map<string, Set<string>>;

/** A `#` at line start or after whitespace starts a YAML or shell comment. */
function stripComment(line: string): string {
  const index = line.search(/(?:^|\s)#/);
  return index < 0 ? line : line.slice(0, index);
}

function matchedLines(text: string, tokens: RegExp[]): string[] {
  const lines: string[] = [];
  for (const raw of text.split("\n")) {
    const line = stripComment(raw);
    if (line.trim() && tokens.some((token) => token.test(line))) lines.push(line);
  }
  return lines;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Literal env values and `KEY=value` assignments in the file, for tag resolution. */
function workflowEnv(doc: unknown): Assignments {
  const env: Assignments = new Map();
  const record = (name: string, value: string): void => {
    if (name === "GITHUB_SHA" || !value) return;
    const values = env.get(name) ?? new Set<string>();
    values.add(value);
    env.set(name, values);
  };
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isRecord(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "env" && isRecord(value)) {
        for (const [name, raw] of Object.entries(value)) {
          if (typeof raw === "string") record(name, raw);
        }
      }
      if (typeof value === "string") {
        for (const match of value.matchAll(/\b([A-Z][A-Z0-9_]*)=(?:"([^"]*)"|'([^']*)'|([^\s"';]+))/g)) {
          record(match[1], match[2] ?? match[3] ?? match[4] ?? "");
        }
      }
      visit(value);
    }
  };
  visit(doc);
  return env;
}

/** Expand `${{ env.X }}`, `$X`, and `${{ github.sha }}`; ambiguous or unknown names stay unresolved. */
function resolveValue(raw: string, env: Assignments): string {
  const lookup = (name: string): string | null => {
    if (name === "GITHUB_SHA") return SHA;
    const values = env.get(name);
    if (!values || values.size !== 1) return null;
    return [...values][0];
  };
  let text = raw.trim();
  for (let pass = 0; pass < 10; pass++) {
    const next = text
      .replace(/\$\{\{\s*github\.sha\s*\}\}/gi, SHA)
      .replace(/\$\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (match: string, name: string) => lookup(name) ?? match)
      .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match: string, name: string) => lookup(name) ?? match)
      .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (match: string, name: string) => lookup(name) ?? match);
    if (next === text) break;
    text = next;
  }
  return text;
}

function imageTag(ref: string): string | null {
  const base = ref.includes("@") ? ref.slice(0, ref.indexOf("@")) : ref;
  const afterSlash = base.slice(base.lastIndexOf("/") + 1);
  const colon = afterSlash.lastIndexOf(":");
  return colon < 0 ? null : afterSlash.slice(colon + 1);
}

function isCandidateImageRef(ref: string): boolean {
  if (/[$`{}'"\s]/.test(ref)) return false;
  const tag = imageTag(ref);
  return tag !== null && CANDIDATE_TAG_NAME.test(tag);
}

function isBuildPushAction(step: Record<string, unknown>): boolean {
  return typeof step.uses === "string" && /build-push-action/i.test(step.uses);
}

/**
 * The only `with` keys a `docker/build-push-action` step may carry. The guard
 * models `push`/`tags` and treats the rest as inert; any other key (for example
 * `outputs` or `cache-to`, which can push to a registry on their own) fails
 * closed rather than passing unevaluated.
 */
const BUILD_PUSH_MODELED_INPUTS = new Set([
  "context",
  "file",
  "target",
  "platforms",
  "load",
  "push",
  "tags",
  "build-args",
  "labels",
  "provenance",
  "sbom",
  "no-cache",
]);

/** Normalized `with` inputs, or null when any key is outside the modeled set. */
function buildPushInputs(step: Record<string, unknown>): Record<string, unknown> | null {
  if (step.with === undefined) return {};
  if (!isRecord(step.with)) return null;
  const inputs: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(step.with)) {
    const name = key.toLowerCase();
    if (!BUILD_PUSH_MODELED_INPUTS.has(name) || Object.hasOwn(inputs, name)) return null;
    inputs[name] = value;
  }
  return inputs;
}

function stepTags(inputs: Record<string, unknown>): string[] {
  const rawTags = inputs.tags;
  if (typeof rawTags === "string") {
    return rawTags
      .split(/[\n,]/)
      .map((tag) => tag.trim())
      .filter(Boolean);
  }
  if (Array.isArray(rawTags)) {
    return rawTags
      .filter((tag): tag is string => typeof tag === "string")
      .map((tag) => tag.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * A `docker/build-push-action` step is allowed only when every input is modeled
 * and it pushes resolvable candidate tags. An unknown `with` key is a violation
 * even when `push` is false, because inputs such as `outputs` or `cache-to` can
 * push to a registry on their own.
 */
function stepPushesForbiddenGhcr(step: Record<string, unknown>, env: Assignments): boolean {
  const inputs = buildPushInputs(step);
  if (!inputs) return true;
  const push = inputs.push === undefined ? "" : resolveValue(String(inputs.push), env).trim().toLowerCase();
  // A push flag the guard cannot evaluate counts as pushing.
  if (/[$`{}]/.test(push)) return true;
  if (push === "" || push === "false") return false;
  const tags = stepTags(inputs).map((tag) => resolveValue(tag, env));
  if (tags.length === 0) return true;
  return tags.some((tag) => !isCandidateImageRef(tag));
}

/**
 * An allowlisted workflow may only push `sha-<SHA>` candidate tags: every
 * GHCR token line must be the `uses:` of a `docker/build-push-action` step,
 * every such step may use only modeled `with` keys, and every such step that
 * pushes must resolve every tag to the candidate form. Anything the guard
 * cannot parse, model or resolve is a violation.
 */
function allowlistedGhcrOk(text: string, ghcrLines: string[]): boolean {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(text);
  } catch {
    return false;
  }
  if (!isRecord(doc) || !isRecord(doc.jobs)) return false;
  const env = workflowEnv(doc);
  const actionSteps: Array<Record<string, unknown>> = [];
  for (const job of Object.values(doc.jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue;
    for (const step of job.steps) {
      if (isRecord(step) && isBuildPushAction(step)) actionSteps.push(step);
    }
  }
  const actionUses = new Set(actionSteps.map((step) => step.uses as string));
  // One GHCR token line per build-push-action step: a second token line, even
  // a duplicated `uses:`, is a construct the guard does not evaluate.
  if (ghcrLines.length !== actionSteps.length) return false;
  for (const line of ghcrLines) {
    const uses = /^\s*(?:-\s+)?uses:\s*['"]?(docker\/build-push-action[^\s'"]*)['"]?\s*$/.exec(line);
    if (!uses || !actionUses.has(uses[1])) return false;
  }
  return !actionSteps.some((step) => stepPushesForbiddenGhcr(step, env));
}

function workflowViolations(workflow: string, text: string): WorkflowViolation[] {
  const violations: WorkflowViolation[] = [];
  const ghcrLines = matchedLines(text, GHCR_WRITE_TOKENS);
  const allowlisted =
    ghcrLines.length > 0 && Object.hasOwn(GHCR_WRITE_ALLOWLIST, workflow) && allowlistedGhcrOk(text, ghcrLines);
  if (ghcrLines.length > 0 && !allowlisted) {
    violations.push({ workflow, kind: "ghcr-release-tag" });
  }
  if (matchedLines(text, GIT_RELEASE_TOKENS).length > 0) {
    violations.push({ workflow, kind: "git-tag-or-release" });
  }
  if (matchedLines(text, PERMISSION_WRITE_TOKENS).length > 0) {
    violations.push({ workflow, kind: "contents-write" });
  }
  return violations;
}

/** Every workflow except the nightly release workflow must be free of release writes. */
function releaseWriterViolations(files: Record<string, string>): WorkflowViolation[] {
  return Object.entries(files)
    .filter(([workflow]) => workflow !== NIGHTLY_RELEASE_WORKFLOW)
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

const fixtureHeader = `name: Fixture release writer
on:
  workflow_dispatch:
jobs:
  write:
    runs-on: ubuntu-latest
    steps:
`;

/** A workflow named like an allowlisted image workflow, with the given build-push inputs. */
function imageWorkflowFixture(
  tags: string | null,
  push: string | null = "true",
  candidate = "sha-${GITHUB_SHA}",
  extraInputs: string[] = []
): string {
  const inputs: string[] = [];
  if (push !== null) inputs.push(`          push: ${push}`);
  if (tags !== null) inputs.push(`          tags: |\n            ${tags}`);
  inputs.push(...extraInputs);
  return `name: Fixture image workflow
on:
  push:
    branches: [main]
jobs:
  image:
    runs-on: ubuntu-latest
    env:
      IMAGE: ghcr.io/jumi-ai/jumi-worker
    steps:
      - name: Compute candidate tag
        run: |
          echo "CANDIDATE_TAG=${candidate}" >> "\${GITHUB_ENV}"
      - name: Build and push candidate image
        uses: docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc # v7
        with:
${inputs.join("\n")}
`;
}

describe("release workflow write guard", () => {
  test("only the nightly release workflow may write release state across every workflow file", async () => {
    const files = await readWorkflowFiles();
    expect(Object.keys(files)).toContain(NIGHTLY_RELEASE_WORKFLOW);
    // The nightly itself still exercises every permitted write class
    // through publish-github (tag reserve, GHCR version refs, Release,
    // `latest`); the shell carries no imagetools create of its own.
    const nightly = files[NIGHTLY_RELEASE_WORKFLOW] ?? "";
    expect(nightly).toContain("contents: write");
    expect(nightly).not.toContain("imagetools create");
    expect(nightly).toContain("publish-github --target-sha");
    expect(releaseWriterViolations(files)).toEqual([]);
  });

  test("every GHCR write allowlist entry names an existing workflow with a reason", async () => {
    const files = await readWorkflowFiles();
    for (const [workflow, reason] of Object.entries(GHCR_WRITE_ALLOWLIST)) {
      expect(Object.keys(files)).toContain(workflow);
      expect(reason.trim().length).toBeGreaterThan(0);
    }
  });

  test("allows allowlisted image workflows that push only the sha-<SHA> candidate tag", () => {
    const files = {
      "jumi-worker-image.yml": imageWorkflowFixture("${{ env.IMAGE }}:${{ env.CANDIDATE_TAG }}"),
      "jumi-reviewer-image.yml": imageWorkflowFixture("${{ env.IMAGE }}:${{ env.CANDIDATE_TAG }}"),
    };
    expect(releaseWriterViolations(files)).toEqual([]);
  });

  test("allows an allowlisted workflow that builds with load and never pushes", () => {
    expect(releaseWriterViolations({ "opencode-checks.yml": imageWorkflowFixture("jumi-worker:ci", null) })).toEqual(
      []
    );
  });

  const allowlistFixtures: Array<{ name: string; body: string }> = [
    {
      name: "an allowlisted workflow pushes latest",
      body: imageWorkflowFixture("${{ env.IMAGE }}:latest"),
    },
    {
      name: "an allowlisted workflow pushes a version tag through the candidate variable",
      body: imageWorkflowFixture("${{ env.IMAGE }}:${{ env.CANDIDATE_TAG }}", "true", "latest"),
    },
    {
      name: "an allowlisted workflow pushes a tag the guard cannot resolve",
      body: imageWorkflowFixture("${{ env.IMAGE }}:${{ env.UNKNOWN_TAG }}"),
    },
    {
      name: "an allowlisted workflow pushes a tag derived from a step output",
      body: imageWorkflowFixture("${{ env.IMAGE }}:v${{ steps.gate.outputs.version }}"),
    },
    {
      name: "an allowlisted workflow pushes with a push flag the guard cannot resolve",
      body: imageWorkflowFixture("${{ env.IMAGE }}:${{ env.CANDIDATE_TAG }}", "${{ env.PUSH }}"),
    },
    {
      name: "an allowlisted workflow pushes latest through a registry build output",
      body: imageWorkflowFixture("${{ env.IMAGE }}:${{ env.CANDIDATE_TAG }}", "false", "sha-${GITHUB_SHA}", [
        "          outputs: type=registry,name=ghcr.io/jumi-ai/jumi-worker:latest",
      ]),
    },
    {
      name: "an allowlisted workflow writes a registry cache destination",
      body: imageWorkflowFixture("${{ env.IMAGE }}:${{ env.CANDIDATE_TAG }}", "true", "sha-${GITHUB_SHA}", [
        "          cache-to: type=registry,ref=ghcr.io/jumi-ai/jumi-worker:latest,mode=max",
      ]),
    },
    {
      name: "an allowlisted workflow pushes without any tags",
      body: imageWorkflowFixture(null),
    },
    {
      name: "an allowlisted workflow pushes from a shell step",
      body: `${fixtureHeader}      - name: Push latest
        run: docker push ghcr.io/jumi-ai/jumi-worker:latest
`,
    },
  ];

  for (const fixture of allowlistFixtures) {
    test(`fails when ${fixture.name}`, () => {
      const violations = releaseWriterViolations({ "jumi-worker-image.yml": fixture.body });
      expect(violations.map((violation) => violation.kind)).toContain("ghcr-release-tag");
    });
  }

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
      name: "docker push pushes a tag variable assigned in-file",
      kind: "ghcr-release-tag",
      body: `${fixtureHeader}      - name: Push variable tag
        run: |
          TAG=v1.2.3
          docker push ghcr.io/jumi-ai/jumi-worker:$TAG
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
      name: "a compact build-push-action step pushes latest",
      kind: "ghcr-release-tag",
      body: `${fixtureHeader}      - name: Build and push
        uses: docker/build-push-action@v7
        with:
          push: true
          tags: ghcr.io/jumi-ai/jumi-worker:latest
`,
    },
    {
      name: "a workflow that is not allowlisted uses the candidate build-push idiom",
      kind: "ghcr-release-tag",
      body: imageWorkflowFixture("${{ env.IMAGE }}:${{ env.CANDIDATE_TAG }}"),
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
      name: "git push of a tag refspec with a global option",
      kind: "git-tag-or-release",
      body: `${fixtureHeader}      - name: Push tag
        run: git -C /tmp/checkout push origin --tags
`,
    },
    {
      name: "git tag creation with a global option",
      kind: "git-tag-or-release",
      body: `${fixtureHeader}      - name: Create tag
        run: git -C . tag v1.2.3
`,
    },
    {
      name: "git push of a variable refspec",
      kind: "git-tag-or-release",
      body: `${fixtureHeader}      - name: Push tag variable
        run: |
          TAG=v1.2.3
          git push origin $TAG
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
      name: "GitHub API tag creation through an Octokit route verb",
      kind: "git-tag-or-release",
      body: `${fixtureHeader}      - name: Create ref with github-script
        uses: actions/github-script@v8
        with:
          script: |
            await github.request("POST /repos/{owner}/{repo}/git/refs", { ref: "refs/tags/v1.2.3" })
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
      name: "GitHub API Release creation through an Octokit route verb",
      kind: "git-tag-or-release",
      body: `${fixtureHeader}      - name: Create release with github-script
        uses: actions/github-script@v8
        with:
          script: |
            await github.request("POST /repos/{owner}/{repo}/releases", { tag_name: "v1.2.3" })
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
    {
      name: "write-all permissions",
      kind: "contents-write",
      body: `name: Fixture release writer
on:
  workflow_dispatch:
permissions: write-all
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
