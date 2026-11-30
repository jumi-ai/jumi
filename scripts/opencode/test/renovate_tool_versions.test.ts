import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compileAutoReplace, extractFirst } from "./tool_pin_helpers.ts";

const repoRoot = join(process.cwd(), "../..");
const renovateRaw = readFileSync(join(repoRoot, "renovate.json"), "utf8");
const renovate = JSON.parse(renovateRaw) as {
  extends?: string[];
  customManagers?: {
    description?: string;
    customType?: string;
    managerFilePatterns?: string[];
    matchStrings?: string[];
    datasourceTemplate?: string;
    depNameTemplate?: string;
    packageNameTemplate?: string;
    versioningTemplate?: string;
    autoReplaceStringTemplate?: string;
  }[];
  packageRules?: {
    description?: string;
    matchDatasources?: string[];
    matchPackageNames?: string[];
    matchDepNames?: string[];
    matchUpdateTypes?: string[];
    allowedVersions?: string;
    groupName?: string;
    groupSlug?: string;
    automerge?: boolean;
  }[];
  constraints?: Record<string, string>;
};

const toolVersions = readFileSync(join(repoRoot, ".gitea/tool-versions.env"), "utf8");
const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");

function toolManager() {
  return renovate.customManagers?.filter((m) => m.managerFilePatterns?.includes("/^\\.gitea\\/tool-versions\\.env$/"));
}

function temurinManager() {
  return toolManager()?.find((m) => m.depNameTemplate === "eclipse-temurin");
}

function temurin25Manager() {
  return toolManager()?.find((m) => m.depNameTemplate === "eclipse-temurin-25");
}

function nonDockerManager() {
  return toolManager()?.find((m) => m.depNameTemplate === undefined);
}

// Minimal Handlebars subset used by our autoReplace templates lives in
// ./tool_pin_helpers.ts (compileAutoReplace / extractFirst), shared with the
// *_pins.test.ts suites so the next template-syntax change touches one place.

const OLD_DIGEST = `sha256:${"a".repeat(64)}`;
const NEW_DIGEST = `sha256:${"b".repeat(64)}`;
const TAG = "21.0.12_8-jdk";
const OLD_TAG = "21.0.11_9-jdk";

const UNPINNED = "# renovate: datasource=docker depName=eclipse-temurin\nTEMURIN_TAG=21.0.12_8-jdk";
const PINNED_OLD = `# renovate: datasource=docker depName=eclipse-temurin\nTEMURIN_TAG=${TAG}@${OLD_DIGEST}`;
const PINNED_OLD_TAG = `# renovate: datasource=docker depName=eclipse-temurin\nTEMURIN_TAG=${OLD_TAG}@${OLD_DIGEST}`;

const TAG25 = "25.0.5.1_2-jdk";
const OLD_TAG25 = "25.0.4_7-jdk";

const UNPINNED25 = "# renovate: datasource=docker depName=eclipse-temurin-25\nTEMURIN_25_TAG=25.0.5.1_2-jdk";
const PINNED25 = `# renovate: datasource=docker depName=eclipse-temurin-25\nTEMURIN_25_TAG=${TAG25}@${OLD_DIGEST}`;
const PINNED25_OLD_TAG = `# renovate: datasource=docker depName=eclipse-temurin-25\nTEMURIN_25_TAG=${OLD_TAG25}@${OLD_DIGEST}`;

function effectiveAllowedVersions(depName: string, packageName: string): string | undefined {
  // Renovate applies matching packageRules in order; the last match wins.
  let effective: string | undefined;
  for (const r of renovate.packageRules ?? []) {
    const matchesPackage = r.matchPackageNames?.includes(packageName) === true;
    const matchesDep = r.matchDepNames?.includes(depName) === true;
    if (matchesPackage || matchesDep) {
      effective = r.allowedVersions;
    }
  }
  return effective;
}

// The `postgres-queue` job's `postgres` service image is the source of truth
// for the queue-test database. Read it out of the workflow instead of
// repeating its tag here, so a tag+digest bump only touches the workflow.
// Returns null when the job, its services block, the postgres service, or its
// image is missing (so the wiring check fails instead of passing silently).
export function extractPostgresQueueImage(workflow: string): string | null {
  const jobKey = "postgres-queue:";
  const jobStart = workflow.indexOf(jobKey);
  if (jobStart < 0) return null;
  const tail = workflow.slice(jobStart);
  const nextJob = /\n {2}[A-Za-z0-9_-]+:\s*\n/.exec(tail.slice(jobKey.length));
  const jobBlock = nextJob ? tail.slice(0, jobKey.length + nextJob.index + 1) : tail;
  const servicesAt = jobBlock.indexOf("services:");
  if (servicesAt < 0) return null;
  const postgresAt = jobBlock.indexOf("postgres:", servicesAt);
  if (postgresAt < 0) return null;
  const afterPostgres = jobBlock.slice(postgresAt + "postgres:".length);
  const imageMatch = /image:\s*(?<image>\S+)/.exec(afterPostgres);
  if (!imageMatch?.groups?.image) return null;
  // A sibling key at the service indent (or shallower) between `postgres:`
  // and `image:` means the image belongs to another block, not the postgres
  // service (e.g. the service lost its own image line).
  const between = afterPostgres.slice(0, imageMatch.index);
  for (const line of between.split("\n").slice(1)) {
    if (/^ {0,6}[A-Za-z0-9_-]+:\s*$/.test(line)) return null;
  }
  return imageMatch.groups.image;
}

// Independent contract for the queue-test database: the right service uses a
// fixed Postgres tag plus a digest pin. Generic over the tag so a major bump
// does not touch this assertion; still rejects an unpinned tag, a non-postgres
// image, or a malformed digest.
export function isPinnedPostgresImage(image: string): boolean {
  return /^postgres:[^\s@]+@sha256:[0-9a-f]{64}$/.test(image);
}

describe("renovate tool-versions config", () => {
  test("keeps digest pinning enabled via preset and digest group", () => {
    expect(renovate.extends).toContain("config:best-practices");
    expect(renovate.extends).toContain("group:allDigest");
    expect(renovateRaw).not.toMatch(/"pinDigests"\s*:\s*false/);
    expect(renovateRaw).not.toMatch(/"pinDigest"\s*:\s*false/);
  });

  test("keeps the Temurin 21 restriction intact", () => {
    const rule = renovate.packageRules?.find((r) => r.matchPackageNames?.includes("eclipse-temurin"));
    expect(rule?.allowedVersions).toBe("/^21\\./");
    expect(/^21\./.test(TAG)).toBe(true);
    expect(/^21\./.test(OLD_TAG)).toBe(true);
    expect(/^21\./.test("17.0.0-jdk")).toBe(false);
    // The 21 pin stays on its own major: it still rejects a Temurin 25 tag.
    expect(/^21\./.test(TAG25)).toBe(false);
  });

  test("keeps the Temurin 25 restriction on its own major", () => {
    const effective25 = effectiveAllowedVersions("eclipse-temurin-25", "eclipse-temurin");
    expect(effective25).toBe("/^25\\./");
    expect(new RegExp(effective25!.slice(1, effective25!.lastIndexOf("/"))).test(TAG25)).toBe(true);
    expect(new RegExp(effective25!.slice(1, effective25!.lastIndexOf("/"))).test("21.0.13.1_2-jdk")).toBe(false);
    expect(new RegExp(effective25!.slice(1, effective25!.lastIndexOf("/"))).test("26.0.0-jdk")).toBe(false);
    // The last matching rule wins, so the 25 dep is not held on 21...
    const effective21 = effectiveAllowedVersions("eclipse-temurin", "eclipse-temurin");
    expect(effective21).toBe("/^21\\./");
    expect(new RegExp(effective21!.slice(1, effective21!.lastIndexOf("/"))).test(TAG25)).toBe(false);
  });

  test("has separate non-docker and Temurin docker managers for the same file", () => {
    const managers = toolManager();
    expect(managers?.length).toBe(19);
    const nonDocker = nonDockerManager();
    const temurin = temurinManager();
    expect(nonDocker?.matchStrings?.length).toBe(1);
    expect(temurin?.matchStrings?.length).toBe(1);
    expect(temurin?.datasourceTemplate).toBe("docker");
    expect(temurin?.depNameTemplate).toBe("eclipse-temurin");
    expect(temurin?.autoReplaceStringTemplate).toContain("{{{newValue}}}");
    expect(temurin?.autoReplaceStringTemplate).toContain("{{{newDigest}}}");
    // The Temurin 25 manager mirrors the 21 one on its own dep name.
    const temurin25 = temurin25Manager();
    expect(temurin25?.matchStrings?.length).toBe(1);
    expect(temurin25?.datasourceTemplate).toBe("docker");
    expect(temurin25?.packageNameTemplate).toBe("eclipse-temurin");
    expect(temurin25?.depNameTemplate).toBe("eclipse-temurin-25");
    expect(temurin25?.autoReplaceStringTemplate).toContain("# renovate: datasource=docker depName=eclipse-temurin-25");
    expect(temurin25?.autoReplaceStringTemplate).toContain("TEMURIN_25_TAG={{{newValue}}}");
    expect(temurin25?.autoReplaceStringTemplate).toContain("{{{newDigest}}}");
    expect(temurin25?.autoReplaceStringTemplate).toContain("@");
    expect(temurin25?.autoReplaceStringTemplate?.includes("sha256:")).toBe(false);
    // The two Temurin managers are mutually exclusive: neither matches the other's line.
    expect(extractFirst(temurin?.matchStrings?.[0] ?? "", UNPINNED25)).toBeNull();
    expect(extractFirst(temurin25?.matchStrings?.[0] ?? "", UNPINNED)).toBeNull();
    expect(extractFirst(temurin25?.matchStrings?.[0] ?? "", UNPINNED25)?.groups.currentValue).toBe("25.0.5.1_2-jdk");
    expect(extractFirst(temurin25?.matchStrings?.[0] ?? "", PINNED25)?.groups.currentValue).toBe(TAG25);
    expect(extractFirst(temurin25?.matchStrings?.[0] ?? "", PINNED25)?.groups.currentDigest).toBe(OLD_DIGEST);
    // yq/uv per-arch checksum managers move with the version like codex.
    const yqManagers = managers?.filter((m) => m.depNameTemplate === "mikefarah/yq");
    const uvManagers = managers?.filter((m) => m.depNameTemplate === "astral-sh/uv");
    // node-version has no getDigest, so per-arch Node SHAs stay manual:
    // no node checksum managers exist.
    const nodeManagers = managers?.filter(
      (m) => m.depNameTemplate === "node" && m.matchStrings?.[0]?.includes("NODE_")
    );
    expect(yqManagers?.length).toBe(2);
    expect(uvManagers?.length).toBe(2);
    expect(nodeManagers?.length).toBe(0);
    for (const m of [...(yqManagers ?? []), ...(uvManagers ?? [])]) {
      expect(m?.datasourceTemplate).toBe("github-release-attachments");
      expect(m?.matchStrings?.length).toBe(1);
      expect(m?.autoReplaceStringTemplate).toContain("{{{newValue}}}");
      expect(m?.autoReplaceStringTemplate).toContain("{{{newDigest}}}");
    }
    expect(yqManagers?.some((m) => m.matchStrings?.[0]?.includes("YQ_AMD64_TAG"))).toBe(true);
    expect(yqManagers?.some((m) => m.matchStrings?.[0]?.includes("YQ_ARM64_TAG"))).toBe(true);
    expect(uvManagers?.some((m) => m.matchStrings?.[0]?.includes("UV_AMD64_TAG"))).toBe(true);
    expect(uvManagers?.some((m) => m.matchStrings?.[0]?.includes("UV_ARM64_TAG"))).toBe(true);
    // promtool/tofu/kubeconform per-arch checksum managers move with the version like yq/uv/codex.
    // kubectl SHAs are manual: kubernetes/kubernetes releases carry no kubectl
    // binary attachment, so no attachment manager can resolve the dl.k8s.io
    // hash (NOTE(kubectl) in tool-versions.env) — same shape as Node.
    const promtoolManagers = managers?.filter((m) => m.depNameTemplate === "prometheus/prometheus");
    const tofuManagers = managers?.filter((m) => m.depNameTemplate === "opentofu/opentofu");
    const kubeconformManagers = managers?.filter((m) => m.depNameTemplate === "yannh/kubeconform");
    const kubectlManagers = managers?.filter((m) => m.depNameTemplate === "kubernetes/kubernetes");
    expect(promtoolManagers?.length).toBe(2);
    expect(tofuManagers?.length).toBe(2);
    expect(kubeconformManagers?.length).toBe(2);
    expect(kubectlManagers?.length).toBe(0);
    for (const m of [...(promtoolManagers ?? []), ...(tofuManagers ?? []), ...(kubeconformManagers ?? [])]) {
      expect(m?.datasourceTemplate).toBe("github-release-attachments");
      expect(m?.matchStrings?.length).toBe(1);
      expect(m?.autoReplaceStringTemplate).toContain("{{{newValue}}}");
      expect(m?.autoReplaceStringTemplate).toContain("{{{newDigest}}}");
    }
    expect(promtoolManagers?.some((m) => m.matchStrings?.[0]?.includes("PROMTOOL_AMD64_TAG"))).toBe(true);
    expect(promtoolManagers?.some((m) => m.matchStrings?.[0]?.includes("PROMTOOL_ARM64_TAG"))).toBe(true);
    expect(tofuManagers?.some((m) => m.matchStrings?.[0]?.includes("TOFU_AMD64_TAG"))).toBe(true);
    expect(tofuManagers?.some((m) => m.matchStrings?.[0]?.includes("TOFU_ARM64_TAG"))).toBe(true);
    expect(kubeconformManagers?.some((m) => m.matchStrings?.[0]?.includes("KUBECONFORM_AMD64_TAG"))).toBe(true);
    expect(kubeconformManagers?.some((m) => m.matchStrings?.[0]?.includes("KUBECONFORM_ARM64_TAG"))).toBe(true);
    // actionlint/shellcheck per-arch checksum managers move with the version like yq/uv/codex.
    const actionlintManagers = managers?.filter((m) => m.depNameTemplate === "rhysd/actionlint");
    const shellcheckManagers = managers?.filter((m) => m.depNameTemplate === "koalaman/shellcheck");
    expect(actionlintManagers?.length).toBe(2);
    expect(shellcheckManagers?.length).toBe(2);
    for (const m of [...(actionlintManagers ?? []), ...(shellcheckManagers ?? [])]) {
      expect(m?.datasourceTemplate).toBe("github-release-attachments");
      expect(m?.matchStrings?.length).toBe(1);
      expect(m?.autoReplaceStringTemplate).toContain("{{{newValue}}}");
      expect(m?.autoReplaceStringTemplate).toContain("{{{newDigest}}}");
    }
    expect(actionlintManagers?.some((m) => m.matchStrings?.[0]?.includes("ACTIONLINT_AMD64_TAG"))).toBe(true);
    expect(actionlintManagers?.some((m) => m.matchStrings?.[0]?.includes("ACTIONLINT_ARM64_TAG"))).toBe(true);
    expect(shellcheckManagers?.some((m) => m.matchStrings?.[0]?.includes("SHELLCHECK_AMD64_TAG"))).toBe(true);
    expect(shellcheckManagers?.some((m) => m.matchStrings?.[0]?.includes("SHELLCHECK_ARM64_TAG"))).toBe(true);
    // Node and kubectl per-arch tags/SHAs are manual (see NOTE(node) and
    // NOTE(kubectl) in tool-versions.env): no manager may claim them.
    for (const m of managers ?? []) {
      for (const s of m.matchStrings ?? []) {
        expect(s).not.toContain("NODE_AMD64_TAG");
        expect(s).not.toContain("NODE_ARM64_TAG");
        expect(s).not.toContain("KUBECTL_AMD64_TAG");
        expect(s).not.toContain("KUBECTL_ARM64_TAG");
      }
    }
    // Every matchStrings regex must compile (RE2-compatible subset: no lookahead).
    for (const m of managers ?? []) {
      for (const s of m.matchStrings ?? []) {
        expect(() => new RegExp(s, "g")).not.toThrow();
        expect(s).not.toMatch(/\(\?!|\(\?<=|\(\?<!/);
      }
    }
  });

  test("non-docker extraction still works and never matches the Temurin line", () => {
    const nonDocker = nonDockerManager();
    const temurin = temurinManager();
    const pattern = nonDocker?.matchStrings?.[0] ?? "";
    const temurinPattern = temurin?.matchStrings?.[0] ?? "";
    // Current non-docker pins still extract.
    for (const line of [
      "BUN_VERSION=1.4.2",
      "OPENCODE_VERSION=1.18.35",
      "HELM_VERSION=4.3.0",
      "YQ_VERSION=4.54.2",
      "UV_VERSION=0.13.7",
      "PROMTOOL_VERSION=3.16.0",
      "TOFU_VERSION=1.13.1",
      "KUBECONFORM_VERSION=0.8.0",
      "KUBECTL_VERSION=1.37.2",
      "NODE_VERSION=24.22.3",
    ]) {
      const varName = line.split("=")[0];
      const datasource = varName === "NODE_VERSION" ? "node-version" : "github-releases";
      const sample = `# renovate: datasource=${datasource} depName=example/${varName}\n${line}`;
      const found = extractFirst(pattern, sample);
      expect(found?.groups.currentValue).toBe(line.split("=")[1]);
    }
    // Managers are mutually exclusive: no duplicate dep for the Temurin line.
    expect(extractFirst(pattern, UNPINNED)).toBeNull();
    expect(extractFirst(pattern, PINNED_OLD)).toBeNull();
    expect(extractFirst(pattern, UNPINNED25)).toBeNull();
    expect(extractFirst(pattern, PINNED25)).toBeNull();
    expect(extractFirst(temurinPattern, UNPINNED)?.groups.currentValue).toBe(TAG);
  });

  test("non-docker values never acquire a docker digest suffix", () => {
    const nonDocker = nonDockerManager();
    expect(nonDocker?.autoReplaceStringTemplate).toBeUndefined();
    const sample = "# renovate: datasource=npm depName=@anthropic-ai/claude-code\nCLAUDE_VERSION=2.1.294";
    const found = extractFirst(nonDocker?.matchStrings?.[0] ?? "", sample);
    expect(found?.groups.currentValue).toBe("2.1.294");
    expect(found?.groups.currentDigest).toBeUndefined();
  });
});

describe("temurin tag-and-digest replacement", () => {
  test("initial pin keeps the tag and appends the digest", () => {
    const temurin = temurinManager();
    const pattern = temurin?.matchStrings?.[0] ?? "";
    const template = temurin?.autoReplaceStringTemplate ?? "";
    const found = extractFirst(pattern, UNPINNED);
    expect(found?.groups.currentValue).toBe(TAG);
    expect(found?.groups.currentDigest).toBeUndefined();
    const replaceString = found?.replaceString ?? "";
    expect(UNPINNED).toContain(replaceString);

    const newString = compileAutoReplace(template, { newValue: TAG, newDigest: NEW_DIGEST });
    expect(newString).toBe(`# renovate: datasource=docker depName=eclipse-temurin\nTEMURIN_TAG=${TAG}@${NEW_DIGEST}`);
    const newContent = UNPINNED.replace(replaceString, newString);
    expect(newContent).toContain(`TEMURIN_TAG=${TAG}@${NEW_DIGEST}`);
    expect(newContent).not.toContain(`${NEW_DIGEST}@${NEW_DIGEST}`);

    // Re-extract (mirrors Renovate confirmIfDepUpdated): tag and digest both land.
    const reextracted = extractFirst(pattern, newContent);
    expect(reextracted?.groups.currentValue).toBe(TAG);
    expect(reextracted?.groups.currentDigest).toBe(NEW_DIGEST);
  });

  test("same-tag digest refresh replaces the digest without duplicating it", () => {
    const temurin = temurinManager();
    const pattern = temurin?.matchStrings?.[0] ?? "";
    const template = temurin?.autoReplaceStringTemplate ?? "";
    const found = extractFirst(pattern, PINNED_OLD);
    expect(found?.groups.currentValue).toBe(TAG);
    expect(found?.groups.currentDigest).toBe(OLD_DIGEST);

    const newString = compileAutoReplace(template, { newValue: TAG, newDigest: NEW_DIGEST });
    const newContent = PINNED_OLD.replace(found?.replaceString ?? "", newString);
    expect(newContent).toBe(`# renovate: datasource=docker depName=eclipse-temurin\nTEMURIN_TAG=${TAG}@${NEW_DIGEST}`);
    expect(newContent.match(/@sha256:/g)?.length).toBe(1);

    const reextracted = extractFirst(pattern, newContent);
    expect(reextracted?.groups.currentValue).toBe(TAG);
    expect(reextracted?.groups.currentDigest).toBe(NEW_DIGEST);
  });

  test("tag-plus-digest update moves both without losing the tag", () => {
    const temurin = temurinManager();
    const pattern = temurin?.matchStrings?.[0] ?? "";
    const template = temurin?.autoReplaceStringTemplate ?? "";
    const found = extractFirst(pattern, PINNED_OLD_TAG);
    expect(found?.groups.currentValue).toBe(OLD_TAG);
    expect(found?.groups.currentDigest).toBe(OLD_DIGEST);

    const newString = compileAutoReplace(template, { newValue: TAG, newDigest: NEW_DIGEST });
    const newContent = PINNED_OLD_TAG.replace(found?.replaceString ?? "", newString);
    expect(newContent).toContain(`TEMURIN_TAG=${TAG}@${NEW_DIGEST}`);
    expect(newContent).not.toContain(OLD_TAG);

    const reextracted = extractFirst(pattern, newContent);
    expect(reextracted?.groups.currentValue).toBe(TAG);
    expect(reextracted?.groups.currentDigest).toBe(NEW_DIGEST);
  });
});

describe("temurin 25 tag-and-digest replacement", () => {
  test("initial pin keeps the tag and appends the digest, preserving the comment", () => {
    const temurin25 = temurin25Manager();
    const pattern = temurin25?.matchStrings?.[0] ?? "";
    const template = temurin25?.autoReplaceStringTemplate ?? "";
    const found = extractFirst(pattern, UNPINNED25);
    expect(found?.groups.currentValue).toBe("25.0.5.1_2-jdk");
    expect(found?.groups.currentDigest).toBeUndefined();
    const replaceString = found?.replaceString ?? "";
    expect(UNPINNED25).toContain(replaceString);

    const newString = compileAutoReplace(template, { newValue: TAG25, newDigest: NEW_DIGEST });
    expect(newString).toBe(
      `# renovate: datasource=docker depName=eclipse-temurin-25\nTEMURIN_25_TAG=${TAG25}@${NEW_DIGEST}`
    );
    const newContent = UNPINNED25.replace(replaceString, newString);
    expect(newContent).toContain(`TEMURIN_25_TAG=${TAG25}@${NEW_DIGEST}`);
    expect(newContent).not.toContain(`${NEW_DIGEST}@${NEW_DIGEST}`);

    const reextracted = extractFirst(pattern, newContent);
    expect(reextracted?.groups.currentValue).toBe(TAG25);
    expect(reextracted?.groups.currentDigest).toBe(NEW_DIGEST);
  });

  test("same-tag digest refresh replaces the digest without duplicating it", () => {
    const temurin25 = temurin25Manager();
    const pattern = temurin25?.matchStrings?.[0] ?? "";
    const template = temurin25?.autoReplaceStringTemplate ?? "";
    const found = extractFirst(pattern, PINNED25);
    expect(found?.groups.currentValue).toBe(TAG25);
    expect(found?.groups.currentDigest).toBe(OLD_DIGEST);

    const newString = compileAutoReplace(template, { newValue: TAG25, newDigest: NEW_DIGEST });
    const newContent = PINNED25.replace(found?.replaceString ?? "", newString);
    expect(newContent).toBe(
      `# renovate: datasource=docker depName=eclipse-temurin-25\nTEMURIN_25_TAG=${TAG25}@${NEW_DIGEST}`
    );
    expect(newContent.match(/@sha256:/g)?.length).toBe(1);

    const reextracted = extractFirst(pattern, newContent);
    expect(reextracted?.groups.currentValue).toBe(TAG25);
    expect(reextracted?.groups.currentDigest).toBe(NEW_DIGEST);
  });

  test("tag-plus-digest update moves both without losing the tag", () => {
    const temurin25 = temurin25Manager();
    const pattern = temurin25?.matchStrings?.[0] ?? "";
    const template = temurin25?.autoReplaceStringTemplate ?? "";
    const found = extractFirst(pattern, PINNED25_OLD_TAG);
    expect(found?.groups.currentValue).toBe(OLD_TAG25);
    expect(found?.groups.currentDigest).toBe(OLD_DIGEST);

    const newString = compileAutoReplace(template, { newValue: TAG25, newDigest: NEW_DIGEST });
    const newContent = PINNED25_OLD_TAG.replace(found?.replaceString ?? "", newString);
    expect(newContent).toContain(`TEMURIN_25_TAG=${TAG25}@${NEW_DIGEST}`);
    expect(newContent).not.toContain(OLD_TAG25);

    const reextracted = extractFirst(pattern, newContent);
    expect(reextracted?.groups.currentValue).toBe(TAG25);
    expect(reextracted?.groups.currentDigest).toBe(NEW_DIGEST);
  });
});

describe("worker image consumes the full pinned reference", () => {
  test("Dockerfile keeps a digest-pinned default and passes the full ARG to the jdk stage", () => {
    expect(dockerfile).toMatch(/^ARG TEMURIN_TAG=21\.[^\\s]*@sha256:[0-9a-f]+$/m);
    expect(dockerfile).toMatch(/FROM docker\.io\/library\/eclipse-temurin:\$\{TEMURIN_TAG\} AS jdk/);
  });

  test("Dockerfile adds a digest-pinned Temurin 25 default, a jdk25 stage, and a second JDK copy", () => {
    // Mirrors the TEMURIN_TAG pattern above: the default is a parse fallback so
    // `target: runtime` (reviewer) builds, which pass no JDK args, still parse.
    // Worker builds always pass the explicit pin from tool-versions.env.
    expect(dockerfile).toMatch(/^ARG TEMURIN_25_TAG=25\.[^\s]*@sha256:[0-9a-f]+$/m);
    expect(dockerfile).toMatch(/FROM docker\.io\/library\/eclipse-temurin:\$\{TEMURIN_25_TAG\} AS jdk25/);
    expect(dockerfile).toContain("COPY --from=jdk25 /opt/java/openjdk /opt/java/temurin-25");
    expect(dockerfile).toContain(
      "printf 'java25 %s\\n' \"$(/opt/java/temurin-25/bin/java -version 2>&1 | head -n 1)\""
    );
    // The default JAVA_HOME stays on 21.
    expect(dockerfile).toMatch(/^ENV JAVA_HOME=\/opt\/java\/openjdk /m);
  });

  test("workflows and build script pass TEMURIN_TAG through without stripping the digest", () => {
    const workerWorkflow = readFileSync(join(repoRoot, ".github/workflows/jumi-worker-image.yml"), "utf8");
    const checksWorkflow = readFileSync(join(repoRoot, ".github/workflows/opencode-checks.yml"), "utf8");
    const buildScript = readFileSync(join(repoRoot, ".gitea/scripts/build-worker-image.sh"), "utf8");
    for (const content of [workerWorkflow, checksWorkflow]) {
      expect(content).toContain("grep -v '^#' .gitea/tool-versions.env >> \"$GITHUB_ENV\"");
      expect(content).toContain("TEMURIN_TAG=${{ env.TEMURIN_TAG }}");
      expect(content).toContain("TEMURIN_25_TAG=${{ env.TEMURIN_25_TAG }}");
    }
    expect(buildScript).toContain('--build-arg "TEMURIN_TAG=${TEMURIN_TAG}"');
    expect(buildScript).toContain('--build-arg "TEMURIN_25_TAG=${TEMURIN_25_TAG}"');
    expect(buildScript).toContain(': "${TEMURIN_25_TAG:?TEMURIN_25_TAG is required}"');
    for (const content of [workerWorkflow, checksWorkflow, buildScript, dockerfile]) {
      expect(content).not.toMatch(/TEMURIN_TAG%@\*/);
      expect(content).not.toMatch(/cut -d@/);
    }
    expect(workerWorkflow).toContain("/opt/java/temurin-25/bin/java -version");
    expect(checksWorkflow).toContain("/opt/java/temurin-25/bin/java -version");
    expect(buildScript).toContain("/opt/java/temurin-25/bin/java -version");
  });

  test("postgres service pinning and Dockerfile digest defaults remain enabled", () => {
    const checksWorkflow = readFileSync(join(repoRoot, ".github/workflows/opencode-checks.yml"), "utf8");
    // The workflow is the source of truth for the tag: assert the wiring
    // (right job/service, fixed tag plus digest) without repeating the major.
    const queueImage = extractPostgresQueueImage(checksWorkflow);
    expect(queueImage).not.toBeNull();
    expect(isPinnedPostgresImage(queueImage ?? "")).toBe(true);
    expect(dockerfile).toMatch(/FROM docker\.io\/library\/debian:bookworm-slim@sha256:[0-9a-f]+ AS tools/);
    expect(dockerfile).toMatch(/FROM docker\.io\/library\/debian:bookworm-slim@sha256:[0-9a-f]+ AS runtime/);
    expect(toolVersions).toMatch(/^TEMURIN_TAG=21\./m);
    expect(toolVersions).toMatch(/^TEMURIN_25_TAG=25\./m);
    expect(toolVersions).toContain("# renovate: datasource=docker depName=eclipse-temurin-25\nTEMURIN_25_TAG=");
  });
});

describe("postgres queue image wiring", () => {
  const goodDigest = `sha256:${"c".repeat(64)}`;
  const pinned = (tag: string) => `postgres:${tag}@${goodDigest}`;
  const jobWith = (servicesBody: string) =>
    [
      "jobs:",
      "  postgres-queue:",
      "    runs-on: ubuntu-latest",
      "    services:",
      ...servicesBody.split("\n"),
      "    steps:",
      "      - run: bun run test:pg",
      "  image-build:",
      "    runs-on: ubuntu-latest",
      "",
    ].join("\n");
  const pinnedJob = (tag: string) => jobWith(`      postgres:\n        image: ${pinned(tag)}`);

  test("accepts any coherent tag+digest without a hardcoded major", () => {
    for (const tag of ["99-alpine", "100-alpine3.22"]) {
      const image = extractPostgresQueueImage(pinnedJob(tag));
      expect(image).toBe(pinned(tag));
      expect(isPinnedPostgresImage(image ?? "")).toBe(true);
    }
  });

  test("rejects an unpinned tag, a wrong image, and a malformed digest", () => {
    expect(isPinnedPostgresImage("postgres:99-alpine")).toBe(false);
    expect(isPinnedPostgresImage(`mysql:99@${goodDigest}`)).toBe(false);
    expect(isPinnedPostgresImage("postgres:99-alpine@sha256:short")).toBe(false);
    expect(isPinnedPostgresImage(pinned("99-alpine").toUpperCase())).toBe(false);
    const unpinnedJob = jobWith("      postgres:\n        image: postgres:99-alpine");
    expect(isPinnedPostgresImage(extractPostgresQueueImage(unpinnedJob) ?? "")).toBe(false);
    const wrongJob = jobWith(`      postgres:\n        image: mysql:99@${goodDigest}`);
    expect(isPinnedPostgresImage(extractPostgresQueueImage(wrongJob) ?? "")).toBe(false);
  });

  test("returns null when the job, service, or image is missing", () => {
    expect(extractPostgresQueueImage("jobs:\n  checks:\n    runs-on: ubuntu-latest\n")).toBeNull();
    expect(extractPostgresQueueImage(jobWith("      redis:\n        image: redis:99-alpine"))).toBeNull();
    expect(extractPostgresQueueImage(jobWith("      postgres:\n        env:\n          FOO: bar"))).toBeNull();
  });
});

describe("node LTS pin coherence", () => {
  test("tool-versions.env has NODE_VERSION and both per-arch checksums paired with tags", () => {
    const version = /^NODE_VERSION=(?<v>[^\s]+)$/m.exec(toolVersions)?.groups?.v;
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(Number(version?.split(".")[0]) % 2).toBe(0);
    for (const arch of ["AMD64", "ARM64"]) {
      const tag = new RegExp(`^NODE_${arch}_TAG=(?<t>[^\\s]+)$`, "m").exec(toolVersions)?.groups?.t;
      const sha = new RegExp(`^NODE_SHA256_${arch}=(?<s>[0-9a-f]{64})$`, "m").exec(toolVersions)?.groups?.s;
      expect(tag).toBe(version);
      expect(sha).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(toolVersions).toContain("# renovate: datasource=node-version depName=node\nNODE_VERSION=");
  });

  test("Dockerfile declares the Node pins as ARG with no default and fails closed", () => {
    for (const name of ["NODE_VERSION", "NODE_SHA256_AMD64", "NODE_SHA256_ARM64"]) {
      expect(dockerfile).toMatch(new RegExp(`^ARG ${name}$`, "m"));
      expect(dockerfile).not.toMatch(new RegExp(`^ARG ${name}=`, "m"));
    }
    expect(dockerfile).toContain(': "${NODE_VERSION:?NODE_VERSION build-arg is required}"');
    expect(dockerfile).toContain(
      "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.gz"
    );
    expect(dockerfile).toContain('echo "${node_sha256}  ${tmp_dir}/node.tar.gz" | sha256sum -c -');
    expect(dockerfile).toContain('test "$(node --version)" = "v${NODE_VERSION}"');
    expect(dockerfile).toContain('test "$(node -p "process.versions.bun === undefined")" = "true"');
    expect(dockerfile).toContain("npm --version");
    expect(dockerfile).toContain("npx --version");
    expect(dockerfile).not.toMatch(/link.*node.*[Bb]un|bun.*node/);
  });

  test("every build path passes the Node pins through", () => {
    const paths = [
      ".github/workflows/jumi-reviewer-image.yml",
      ".github/workflows/jumi-worker-image.yml",
      ".github/workflows/opencode-checks.yml",
      ".gitea/scripts/build-reviewer-image.sh",
      ".gitea/scripts/build-worker-image.sh",
    ];
    for (const path of paths) {
      const text = readFileSync(join(repoRoot, path), "utf8");
      for (const name of ["NODE_VERSION", "NODE_SHA256_AMD64", "NODE_SHA256_ARM64"]) {
        expect(text).toContain(name);
      }
    }
    for (const path of [
      ".github/workflows/jumi-reviewer-image.yml",
      ".github/workflows/jumi-worker-image.yml",
      ".github/workflows/opencode-checks.yml",
    ]) {
      const text = readFileSync(join(repoRoot, path), "utf8");
      expect(text).toContain("NODE_VERSION=${{ env.NODE_VERSION }}");
      expect(text).toContain("NODE_SHA256_AMD64=${{ env.NODE_SHA256_AMD64 }}");
      expect(text).toContain("NODE_SHA256_ARM64=${{ env.NODE_SHA256_ARM64 }}");
      expect(text).toContain("grep -v '^#' .gitea/tool-versions.env >> \"$GITHUB_ENV\"");
    }
  });

  test("image CI proves real Node, not the Bun shim, on both images", () => {
    const paths = [
      ".github/workflows/jumi-reviewer-image.yml",
      ".github/workflows/jumi-worker-image.yml",
      ".github/workflows/opencode-checks.yml",
      ".gitea/scripts/build-reviewer-image.sh",
      ".gitea/scripts/build-worker-image.sh",
    ];
    for (const path of paths) {
      const text = readFileSync(join(repoRoot, path), "utf8");
      expect(text).toContain("process.versions.bun === undefined");
      expect(text).toContain("npm --version");
      expect(text).toContain("npx --version");
      expect(text).toContain("bun --version");
    }
  });

  test("renovate tracks Node LTS via node versioning, SHAs stay manual", () => {
    // node-version has no getDigest, so only NODE_VERSION is automated;
    // per-arch SHAs follow manually (NOTE(node) in tool-versions.env).
    const managers = toolManager();
    const nodeManagers = managers?.filter(
      (m) => m.depNameTemplate === "node" && m.matchStrings?.[0]?.includes("NODE_")
    );
    expect(nodeManagers?.length).toBe(0);
    const nonDocker = nonDockerManager();
    const nodeSample = "# renovate: datasource=node-version depName=node\nNODE_VERSION=24.22.3";
    expect(extractFirst(nonDocker?.matchStrings?.[0] ?? "", nodeSample)?.groups.currentValue).toBe("24.22.3");
    // LTS stability comes from the node versioning + node-version datasource
    // (isStable = lts !== false; odd majors pre-27 never go stable, and from
    // 27 every major becomes stable via the schedule), so no even-major
    // allowedVersions regex is kept: it would block post-27 LTS majors forever.
    const rule = renovate.packageRules?.find((r) => r.matchPackageNames?.includes("node"));
    expect(rule).toBeDefined();
    expect(rule?.matchDatasources).toContain("node-version");
    expect(rule?.allowedVersions).toBeUndefined();
    expect(rule?.groupName).toBe("node");
    expect(toolVersions).toContain("NOTE(node)");
  });
});
