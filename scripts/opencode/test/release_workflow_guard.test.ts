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

/** Drop full-line YAML comments so explanatory prose cannot trip the write guards. */
function stripComments(text: string): string {
  return text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

/** GHCR `vX.Y.Z` / `latest` tags, including references through VERSION/LATEST_TAG variables. */
const FORBIDDEN_GHCR_TAG =
  /:(?:latest\b|v?\d+\.\d+\.\d+\b|v?\$\{\{[^}]*(?:VERSION|LATEST)[^}]*\}\}|v?\$\{?(?:VERSION|LATEST_TAG|VERSION_TAG|version|latest)[A-Za-z0-9_]*\}?)/i;
const GHCR_WRITE_COMMAND = /\b(?:imagetools\s+create|(?:crane|oras)\s+(?:tag|copy|cp|push))\b/;

const GIT_TAG_CREATE = /\bgit\s+tag\b(?!\s+(?:-l|--list)\b)/;
const GIT_PUSH_TAG = /\bgit\s+push\b[^\n]*(?:--tags\b|--follow-tags\b|\brefs\/tags\/|\bv\d+\.\d+\.\d+\b)/;
const GH_RELEASE_CREATE = /\bgh\s+release\s+create\b/;
const RELEASE_ACTION = /\b(?:softprops\/action-gh-release|ncipollo\/release-action|actions\/create-release)\b/;
const RELEASE_TS_PUBLISH = /\brelease\.ts\s+(?:publish-github|publish)\b/;
const API_RELEASE_WRITE =
  /(?:-X\s*POST|--request\s+POST|--method\s+POST|method\s*:\s*['"]?POST\b)[\s\S]{0,400}?(?:\/git\/refs\b|\/git\/tags\b|\/releases\b|\/api\/v1\/repos\/[^\s"']+\/(?:tags|releases)\b)|(?:\/git\/refs\b|\/git\/tags\b|\/releases\b|\/api\/v1\/repos\/[^\s"']+\/(?:tags|releases)\b)[\s\S]{0,400}?(?:-X\s*POST|--request\s+POST|--method\s+POST|method\s*:\s*['"]?POST\b)/;
const GRAPHQL_TAG_OR_RELEASE_WRITE = /\b(?:createRef|createRelease)\b/;

const CONTENTS_WRITE = /\bcontents\s*:\s*['"]?write\b/;
const WRITE_ALL = /\bpermissions\s*:\s*['"]?write-all\b/;

function isNightlyRelease(workflow: string): boolean {
  return workflow === NIGHTLY_RELEASE_WORKFLOW;
}

function workflowViolations(workflow: string, text: string): WorkflowViolation[] {
  const body = stripComments(text);
  const violations: WorkflowViolation[] = [];
  if (GHCR_WRITE_COMMAND.test(body) || FORBIDDEN_GHCR_TAG.test(body)) {
    violations.push({ workflow, kind: "ghcr-release-tag" });
  }
  if (
    GIT_TAG_CREATE.test(body) ||
    GIT_PUSH_TAG.test(body) ||
    GH_RELEASE_CREATE.test(body) ||
    RELEASE_ACTION.test(body) ||
    RELEASE_TS_PUBLISH.test(body) ||
    API_RELEASE_WRITE.test(body) ||
    GRAPHQL_TAG_OR_RELEASE_WRITE.test(body)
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
