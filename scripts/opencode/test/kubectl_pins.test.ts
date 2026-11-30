import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const script = join(repoRoot, ".gitea", "scripts", "update-kubectl-pins.sh");
const toolVersions = readFileSync(join(repoRoot, ".gitea", "tool-versions.env"), "utf8");
const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");
const renovateRaw = readFileSync(join(repoRoot, "renovate.json"), "utf8");

const NEW_VERSION = "9.9.9";
const NEW_AMD_SHA = "a".repeat(64);
const NEW_ARM_SHA = "b".repeat(64);
const OLD_AMD_SHA = "c".repeat(64);
const OLD_ARM_SHA = "d".repeat(64);
const TMP_PREFIX = join(tmpdir(), "jumi-kubectl-");

function fixtureEnv(version: string, amdSha: string, armSha: string): string {
  return [
    "# renovate: datasource=github-releases depName=helm/helm",
    "HELM_VERSION=4.3.2",
    "# renovate: datasource=github-releases depName=kubernetes/kubernetes",
    `KUBECTL_VERSION=${version}`,
    "# NOTE(kubectl): fixture",
    `KUBECTL_AMD64_TAG=v${version}`,
    `KUBECTL_SHA256_AMD64=${amdSha}`,
    "# NOTE(kubectl): fixture",
    `KUBECTL_ARM64_TAG=v${version}`,
    `KUBECTL_SHA256_ARM64=${armSha}`,
    "",
  ].join("\n");
}

async function writeReleaseTree(base: string, version: string, amd: string | null, arm: string | null) {
  const pairs: Array<[string, string | null]> = [
    ["amd64", amd],
    ["arm64", arm],
  ];
  for (const [arch, sha] of pairs) {
    const dir = join(base, "release", `v${version}`, "bin", "linux", arch);
    await mkdir(dir, { recursive: true });
    if (sha !== null) {
      await writeFile(join(dir, "kubectl.sha256"), `${sha}  kubectl\n`);
    }
  }
}

function runScript(file: string, base: string, args: string[] = []) {
  return spawnSync(script, [...args, "--file", file], {
    encoding: "utf8",
    env: {
      ...process.env,
      KUBECTL_RELEASE_BASE_URL: `file://${base}/release`,
    },
  });
}

describe("update-kubectl-pins.sh", () => {
  test("is executable and documented in tool-versions.env", () => {
    const stat = Bun.spawnSync(["sh", "-c", `test -x ${JSON.stringify(script)}`]);
    expect(stat.exitCode).toBe(0);
    const content = readFileSync(script, "utf8");
    expect(content).toContain("dl.k8s.io");
    expect(content).toContain("kubectl.sha256");
    expect(toolVersions).toContain("update-kubectl-pins.sh");
    expect(toolVersions).toContain(
      "https://dl.k8s.io/release/v<KUBECTL_VERSION>/bin/linux/{amd64,arm64}/kubectl.sha256"
    );
  });

  test("completes a version-only bump in one change and is a no-op on repeat", async () => {
    const dir = await mkdtemp(TMP_PREFIX);
    try {
      const file = join(dir, "tool-versions.env");
      await writeFile(file, fixtureEnv(NEW_VERSION, OLD_AMD_SHA, OLD_ARM_SHA));
      await writeReleaseTree(dir, NEW_VERSION, NEW_AMD_SHA, NEW_ARM_SHA);
      const first = runScript(file, dir);
      expect(first.status).toBe(0);
      const after = await readFile(file, "utf8");
      expect(after).toContain(`KUBECTL_VERSION=${NEW_VERSION}`);
      expect(after).toContain(`KUBECTL_AMD64_TAG=v${NEW_VERSION}`);
      expect(after).toContain(`KUBECTL_SHA256_AMD64=${NEW_AMD_SHA}`);
      expect(after).toContain(`KUBECTL_ARM64_TAG=v${NEW_VERSION}`);
      expect(after).toContain(`KUBECTL_SHA256_ARM64=${NEW_ARM_SHA}`);
      expect(after).toContain("HELM_VERSION=4.3.2");
      expect(after).not.toContain(OLD_AMD_SHA);
      expect(after).not.toContain(OLD_ARM_SHA);
      const second = runScript(file, dir);
      expect(second.status).toBe(0);
      expect(await readFile(file, "utf8")).toBe(after);
      expect(`${second.stderr}${second.stdout}`).toMatch(/already in sync/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a VERSION argument moves all five values at once", async () => {
    const dir = await mkdtemp(TMP_PREFIX);
    try {
      const file = join(dir, "tool-versions.env");
      await writeFile(file, fixtureEnv("1.2.3", OLD_AMD_SHA, OLD_ARM_SHA));
      await writeReleaseTree(dir, NEW_VERSION, NEW_AMD_SHA, NEW_ARM_SHA);
      const result = runScript(file, dir, [NEW_VERSION]);
      expect(result.status).toBe(0);
      const after = await readFile(file, "utf8");
      expect(after).toContain(`KUBECTL_VERSION=${NEW_VERSION}`);
      expect(after).toContain(`KUBECTL_AMD64_TAG=v${NEW_VERSION}`);
      expect(after).toContain(`KUBECTL_SHA256_AMD64=${NEW_AMD_SHA}`);
      expect(after).toContain(`KUBECTL_SHA256_ARM64=${NEW_ARM_SHA}`);
      expect(after).toContain("HELM_VERSION=4.3.2");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("missing checksum leaves the pins unchanged and fails clearly", async () => {
    const dir = await mkdtemp(TMP_PREFIX);
    try {
      const file = join(dir, "tool-versions.env");
      const before = fixtureEnv(NEW_VERSION, OLD_AMD_SHA, OLD_ARM_SHA);
      await writeFile(file, before);
      await writeReleaseTree(dir, NEW_VERSION, NEW_AMD_SHA, null);
      const result = runScript(file, dir);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/arm64/);
      expect(await readFile(file, "utf8")).toBe(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000);

  test("malformed checksum leaves the pins unchanged and fails clearly", async () => {
    const dir = await mkdtemp(TMP_PREFIX);
    try {
      const file = join(dir, "tool-versions.env");
      const before = fixtureEnv(NEW_VERSION, OLD_AMD_SHA, OLD_ARM_SHA);
      await writeFile(file, before);
      await writeReleaseTree(dir, NEW_VERSION, "not-a-hash", NEW_ARM_SHA);
      const result = runScript(file, dir);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/malformed.*amd64/);
      expect(await readFile(file, "utf8")).toBe(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("partial fetch never publishes the good half", async () => {
    const dir = await mkdtemp(TMP_PREFIX);
    try {
      const file = join(dir, "tool-versions.env");
      const before = fixtureEnv(NEW_VERSION, OLD_AMD_SHA, OLD_ARM_SHA);
      await writeFile(file, before);
      await writeReleaseTree(dir, NEW_VERSION, NEW_AMD_SHA, "ZZZ");
      const result = runScript(file, dir);
      expect(result.status).not.toBe(0);
      const after = await readFile(file, "utf8");
      expect(after).toBe(before);
      expect(after).not.toContain(NEW_AMD_SHA);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the committed pins stay coherent and the image build stays fail-closed", () => {
    expect(toolVersions).toMatch(/^KUBECTL_VERSION=[0-9]+\.[0-9]+\.[0-9]+$/m);
    expect(toolVersions).toMatch(/^KUBECTL_SHA256_AMD64=[0-9a-f]{64}$/m);
    expect(toolVersions).toMatch(/^KUBECTL_SHA256_ARM64=[0-9a-f]{64}$/m);
    const amd = /^KUBECTL_SHA256_AMD64=(?<s>[0-9a-f]{64})$/m.exec(toolVersions)?.groups?.s;
    const arm = /^KUBECTL_SHA256_ARM64=(?<s>[0-9a-f]{64})$/m.exec(toolVersions)?.groups?.s;
    expect(amd).toBeTruthy();
    expect(arm).toBeTruthy();
    expect(amd).not.toBe(arm);
    expect(dockerfile).toContain('echo "${kubectl_sha256}  ${tmp_dir}/kubectl" | sha256sum -c -');
    expect(dockerfile).not.toContain("kubectl.sha256");
    expect(renovateRaw).not.toContain("postUpgradeTasks");
    expect(renovateRaw).not.toContain("KUBECTL_AMD64_TAG");
    expect(renovateRaw).not.toContain("KUBECTL_ARM64_TAG");
  });

  test("mirroring the committed SHAs behind file:// is a no-op", async () => {
    const dir = await mkdtemp(TMP_PREFIX);
    try {
      const version = /^KUBECTL_VERSION=(?<v>[^\s]+)$/m.exec(toolVersions)?.groups?.v ?? "";
      const amd = /^KUBECTL_SHA256_AMD64=(?<s>[0-9a-f]{64})$/m.exec(toolVersions)?.groups?.s ?? "";
      const arm = /^KUBECTL_SHA256_ARM64=(?<s>[0-9a-f]{64})$/m.exec(toolVersions)?.groups?.s ?? "";
      expect(version).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+$/);
      const file = join(dir, "tool-versions.env");
      await writeFile(file, toolVersions);
      await writeReleaseTree(dir, version, amd, arm);
      const result = runScript(file, dir);
      expect(result.status).toBe(0);
      expect(await readFile(file, "utf8")).toBe(toolVersions);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
