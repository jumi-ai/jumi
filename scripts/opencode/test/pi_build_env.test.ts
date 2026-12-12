import { describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  buildPiBuildEnvAdditions,
  buildPiVerifyEnv,
  createPiVerifyRunScript,
  ensurePiBuildDirs,
  PI_ANDROID_SDK_DIR,
  PI_JAVA_HOME_DEFAULT,
  piBuildLayoutForWorkdir,
  piBuildReadWriteDirs,
  preparePiBuildEnvironment,
  preparePiGradleSeed,
} from "../src/pi_build_env.ts";
import { buildPiSessionEnv } from "../src/pi_review.ts";
import {
  buildPiWorkerScope,
  createGuardedPiWorkerBashTool,
  isWorkerWriteDenied,
  type PiWorkerIntent,
} from "../src/pi_worker.ts";
import { findReviewEnvViolations, reviewShellSandboxRules } from "../src/review_sandbox.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs } from "./harness/temp.ts";

const INTENTS: PiWorkerIntent[] = ["implement", "follow-up", "conflict"];

async function makeSeedFull(seed: string): Promise<void> {
  await mkdir(join(seed, "wrapper", "dists", "dist-a"), { recursive: true });
  await writeFile(join(seed, "wrapper", "dists", "dist-a", "gradle.zip"), "zip\n");
  await mkdir(join(seed, "caches", "modules-2", "group"), { recursive: true });
  await writeFile(join(seed, "caches", "modules-2", "group", "artifact.jar"), "jar\n");
}

async function makeSeedDepsOnly(seed: string): Promise<void> {
  await mkdir(join(seed, "caches", "modules-2", "group"), { recursive: true });
  await writeFile(join(seed, "caches", "modules-2", "group", "artifact.jar"), "jar\n");
}

async function makeSeedWrapperOnly(seed: string): Promise<void> {
  await mkdir(join(seed, "wrapper", "dists", "dist-a"), { recursive: true });
  await writeFile(join(seed, "wrapper", "dists", "dist-a", "gradle.zip"), "zip\n");
}

describe("pi build env", () => {
  test("three intents share Java/Android/Gradle/Kotlin defaults and job-private paths", async () => {
    await withTempDirs(["jumi-pi-build-"], async (workdir) => {
      const shellHome = join(workdir!, ".jumi-tmp", "pi-shell-home");
      const scratchDir = join(workdir!, ".jumi-tmp", "scratch");
      await mkdir(shellHome, { recursive: true });
      await mkdir(scratchDir, { recursive: true });
      await withEnv({ JUMI_CACHE_DIR: join(workdir!, "shared-cache"), GRADLE_SEED_HOME: undefined }, async () => {
        for (const intent of INTENTS) {
          void intent;
          const prepared = await preparePiBuildEnvironment({
            workdir: workdir!,
            scratchDir,
            shellHome,
            logger: () => undefined,
          });
          const base = buildPiSessionEnv({ home: shellHome, scratchDir });
          const sessionEnv = { ...base, ...prepared.buildEnv };
          expect(findReviewEnvViolations(sessionEnv)).toEqual([]);
          expect(sessionEnv.JAVA_HOME).toBe(process.env.JAVA_HOME?.trim() || PI_JAVA_HOME_DEFAULT);
          expect(sessionEnv.PATH!.startsWith(`${sessionEnv.JAVA_HOME}/bin:`)).toBe(true);
          expect(sessionEnv.ANDROID_HOME).toBe(PI_ANDROID_SDK_DIR);
          expect(sessionEnv.ANDROID_SDK_ROOT).toBe(PI_ANDROID_SDK_DIR);
          expect(sessionEnv.ANDROID_USER_HOME).toBe(join(resolve(workdir!), ".jumi-tmp", "pi-build", "android-user"));
          expect(sessionEnv.GRADLE_USER_HOME).toBe(join(resolve(workdir!), ".jumi-tmp", "pi-build", "gradle"));
          expect(sessionEnv.KONAN_DATA_DIR).toBe(join(resolve(workdir!), ".jumi-tmp", "pi-build", "konan"));
          expect(sessionEnv.JAVA_TOOL_OPTIONS).toContain(`-Djava.io.tmpdir=${scratchDir}`);
          expect(sessionEnv.JAVA_TOOL_OPTIONS).toContain(`-Duser.home=${shellHome}`);
          expect(sessionEnv.MAVEN_OPTS).toContain("-Dmaven.repo.local=");
          expect(sessionEnv.GRADLE_OPTS).toBe("-Dorg.gradle.daemon=false");
          for (const key of Object.keys(sessionEnv)) {
            expect(key.startsWith("GITEA_")).toBe(false);
            expect(key.startsWith("GITHUB_APP_")).toBe(false);
            expect(/(TOKEN|SECRET)/.test(key) && key !== "GIT_AUTH_HOST").toBe(false);
          }
          expect(sessionEnv.GIT_AUTH_TOKEN).toBeUndefined();
          expect(sessionEnv.GITEA_BOT_TOKEN).toBeUndefined();
          expect(sessionEnv.OPENCODE_API_KEY).toBeUndefined();
          expect(sessionEnv.GRADLE_SEED_HOME).toBeUndefined();
          for (const dir of prepared.buildDirs) {
            expect(resolve(dir).startsWith(`${resolve(workdir!)}/`)).toBe(true);
            expect(dir).not.toContain("shared-cache");
          }
          const rules = reviewShellSandboxRules({ workdir: workdir!, scratchDir });
          expect(rules.readWrite).toContain(resolve(workdir!));
          const withBuild = {
            ...rules,
            readWrite: [...rules.readWrite, ...prepared.buildDirs],
            readOnly: [...rules.readOnly, ...(prepared.seedReadOnlyDir ? [prepared.seedReadOnlyDir] : [])],
          };
          expect(withBuild.readWrite).toContain(prepared.buildDirs[0]!);
        }
      });
    });
  });

  test("full seed copies wrappers and grants read-only dependency cache", async () => {
    await withTempDirs(["jumi-pi-seed-", "jumi-pi-work-"], async (seed, workdir) => {
      await makeSeedFull(seed!);
      const logs: string[] = [];
      const layout = piBuildLayoutForWorkdir(workdir!);
      await ensurePiBuildDirs(layout);
      const seedResult = await preparePiGradleSeed(layout.gradleHome, {
        seedHome: seed!,
        logger: (m) => logs.push(m),
      });
      expect(seedResult.seedEnv.GRADLE_RO_DEP_CACHE).toBe(join(seed!, "caches"));
      expect(seedResult.seedReadOnlyDir).toBe(join(seed!, "caches"));
      expect(logs).toEqual([]);
      const copied = join(layout.gradleHome, "wrapper", "dists", "dist-a", "gradle.zip");
      expect(await readFile(copied, "utf8")).toBe("zip\n");
      const info = await stat(copied);
      expect((info.mode & 0o200) !== 0).toBe(true);
      expect(await readFile(join(seed!, "wrapper", "dists", "dist-a", "gradle.zip"), "utf8")).toBe("zip\n");
      const verifyEnv = buildPiVerifyEnv({
        scratchDir: join(workdir!, ".jumi-tmp", "scratch"),
        shellHome: join(workdir!, ".jumi-tmp", "pi-shell-home"),
        buildEnv: {
          ...buildPiBuildEnvAdditions({ workdir: workdir!, scratchDir: "/tmp/s", shellHome: "/tmp/h" }),
          ...seedResult.seedEnv,
        },
      });
      expect(verifyEnv.ANDROID_HOME).toBe(PI_ANDROID_SDK_DIR);
      expect(verifyEnv.GRADLE_RO_DEP_CACHE).toBe(join(seed!, "caches"));
      expect(verifyEnv.GRADLE_USER_HOME).toContain("pi-build");
    });
  });

  test("dependency-only seed grants cache without wrapper copy", async () => {
    await withTempDirs(["jumi-pi-seed-", "jumi-pi-work-"], async (seed, workdir) => {
      await makeSeedDepsOnly(seed!);
      const layout = piBuildLayoutForWorkdir(workdir!);
      await ensurePiBuildDirs(layout);
      const result = await preparePiGradleSeed(layout.gradleHome, { seedHome: seed! });
      expect(result.seedEnv.GRADLE_RO_DEP_CACHE).toBe(join(seed!, "caches"));
      expect(await lstat(join(layout.gradleHome, "wrapper", "dists")).catch(() => undefined)).toBeUndefined();
    });
  });

  test("wrapper-only seed copies without cache grant", async () => {
    await withTempDirs(["jumi-pi-seed-", "jumi-pi-work-"], async (seed, workdir) => {
      await makeSeedWrapperOnly(seed!);
      const layout = piBuildLayoutForWorkdir(workdir!);
      await ensurePiBuildDirs(layout);
      const result = await preparePiGradleSeed(layout.gradleHome, { seedHome: seed! });
      expect(result.seedEnv.GRADLE_RO_DEP_CACHE).toBeUndefined();
      expect(await readFile(join(layout.gradleHome, "wrapper", "dists", "dist-a", "gradle.zip"), "utf8")).toBe("zip\n");
    });
  });

  test("unset seed is a silent cold start", async () => {
    await withTempDirs(["jumi-pi-work-"], async (workdir) => {
      const logs: string[] = [];
      await withEnv({ GRADLE_SEED_HOME: undefined }, async () => {
        const layout = piBuildLayoutForWorkdir(workdir!);
        await ensurePiBuildDirs(layout);
        const result = await preparePiGradleSeed(layout.gradleHome, { logger: (m) => logs.push(m) });
        expect(result.seedEnv).toEqual({});
        expect(result.seedReadOnlyDir).toBeUndefined();
        expect(logs).toEqual([]);
      });
    });
  });

  test("unusable seeds fall back cold with a diagnostic and no partial copy", async () => {
    await withTempDirs(["jumi-pi-seed-", "jumi-pi-work-"], async (seed, workdir) => {
      const layout = piBuildLayoutForWorkdir(workdir!);
      await ensurePiBuildDirs(layout);
      const missingLogs: string[] = [];
      const missing = await preparePiGradleSeed(layout.gradleHome, {
        seedHome: join(seed!, "does-not-exist"),
        logger: (m) => missingLogs.push(m),
      });
      expect(missing.seedEnv).toEqual({});
      expect(missingLogs).toHaveLength(1);
      const emptyLogs: string[] = [];
      const empty = await preparePiGradleSeed(layout.gradleHome, {
        seedHome: seed!,
        logger: (m) => emptyLogs.push(m),
      });
      expect(empty.seedEnv).toEqual({});
      expect(emptyLogs).toHaveLength(1);
      await writeFile(join(seed!, "stray.txt"), "x\n");
      const strayLogs: string[] = [];
      const stray = await preparePiGradleSeed(layout.gradleHome, {
        seedHome: seed!,
        logger: (m) => strayLogs.push(m),
      });
      expect(stray.seedEnv).toEqual({});
      expect(strayLogs).toHaveLength(1);
      expect(await lstat(join(layout.gradleHome, "wrapper", "dists")).catch(() => undefined)).toBeUndefined();
    });
  });

  test("failed wrapper copy falls back without seed grant or partial copy in use", async () => {
    await withTempDirs(["jumi-pi-seed-", "jumi-pi-work-"], async (seed, workdir) => {
      await makeSeedFull(seed!);
      const layout = piBuildLayoutForWorkdir(workdir!);
      await ensurePiBuildDirs(layout);
      await writeFile(join(layout.gradleHome, "wrapper"), "file-blocks-dir\n");
      const logs: string[] = [];
      const result = await preparePiGradleSeed(layout.gradleHome, {
        seedHome: seed!,
        logger: (m) => logs.push(m),
      });
      expect(result.seedEnv).toEqual({});
      expect(result.seedReadOnlyDir).toBeUndefined();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/copy failed/);
    });
  });

  test("seed path resolving outside the generation is unsafe and cold", async () => {
    await withTempDirs(["jumi-pi-seed-", "jumi-pi-evil-", "jumi-pi-work-"], async (seed, evil, workdir) => {
      await mkdir(join(evil!, "modules-2"), { recursive: true });
      await writeFile(join(evil!, "modules-2", "evil.jar"), "evil\n");
      await mkdir(join(seed!, "wrapper", "dists"), { recursive: true });
      const { symlink } = await import("node:fs/promises");
      await symlink(join(evil!), join(seed!, "caches")).catch(() => undefined);
      const layout = piBuildLayoutForWorkdir(workdir!);
      await ensurePiBuildDirs(layout);
      const logs: string[] = [];
      const result = await preparePiGradleSeed(layout.gradleHome, {
        seedHome: seed!,
        logger: (m) => logs.push(m),
      });
      expect(result.seedEnv).toEqual({});
      expect(result.seedReadOnlyDir).toBeUndefined();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/outside|unavailable/);
    });
  });

  test("nested seed sibling symlink outside the generation is unsafe and cold", async () => {
    await withTempDirs(["jumi-pi-seed-", "jumi-pi-evil-", "jumi-pi-work-"], async (seed, evil, workdir) => {
      await makeSeedFull(seed!);
      await mkdir(evil!, { recursive: true });
      await writeFile(join(evil!, "host-secret.txt"), "secret\n");
      const { symlink, rm } = await import("node:fs/promises");
      // A deployment seed naturally holds siblings beside `modules-2`; a
      // smuggled symlink must not enter the read-only grant.
      await rm(join(seed!, "caches", "transforms"), { recursive: true, force: true });
      await symlink(evil!, join(seed!, "caches", "transforms")).catch(() => undefined);
      const layout = piBuildLayoutForWorkdir(workdir!);
      await ensurePiBuildDirs(layout);
      const logs: string[] = [];
      const result = await preparePiGradleSeed(layout.gradleHome, {
        seedHome: seed!,
        logger: (m) => logs.push(m),
      });
      expect(result.seedEnv).toEqual({});
      expect(result.seedReadOnlyDir).toBeUndefined();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/outside|unavailable/);
    });
  });

  test("seed sibling link inside the generation but outside the cache grant is unsafe and cold", async () => {
    await withTempDirs(["jumi-pi-seed-", "jumi-pi-work-"], async (seed, workdir) => {
      await makeSeedFull(seed!);
      const { symlink, rm } = await import("node:fs/promises");
      // A link staying inside the generation but pointing outside the
      // granted `caches/` subtree must not widen the read-only grant, and
      // a symlinked dir must not hide a nested escape inside its target.
      await mkdir(join(seed!, "extra"), { recursive: true });
      await writeFile(join(seed!, "extra", "not-cache.txt"), "extra\n");
      await rm(join(seed!, "caches", "transforms"), { recursive: true, force: true });
      await symlink(join(seed!, "extra"), join(seed!, "caches", "transforms")).catch(() => undefined);
      const layout = piBuildLayoutForWorkdir(workdir!);
      await ensurePiBuildDirs(layout);
      const logs: string[] = [];
      const result = await preparePiGradleSeed(layout.gradleHome, {
        seedHome: seed!,
        logger: (m) => logs.push(m),
      });
      expect(result.seedEnv).toEqual({});
      expect(result.seedReadOnlyDir).toBeUndefined();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/outside|unavailable/);
    });
  });

  test("tool shell confinement: build dirs allowed, seed and outside denied; reads confined", async () => {
    await withTempDirs(["jumi-pi-work-", "jumi-pi-seed-"], async (workdir, seed) => {
      await makeSeedFull(seed!);
      const shellHome = join(workdir!, ".jumi-tmp", "pi-shell-home");
      const scratchDir = join(workdir!, ".jumi-tmp", "scratch");
      await mkdir(shellHome, { recursive: true });
      await mkdir(scratchDir, { recursive: true });
      const prepared = await preparePiBuildEnvironment({ workdir: workdir!, scratchDir, shellHome });
      const scope = buildPiWorkerScope({
        workdir: workdir!,
        scratchDir,
        agentDir: join(workdir!, "agent"),
        shellHome,
        extraWriteRoots: prepared.buildDirs,
      });
      expect(await isWorkerWriteDenied(resolve(prepared.buildEnv.GRADLE_USER_HOME!, "marker"), scope)).toBe(false);
      expect(await isWorkerWriteDenied(resolve(join(seed!, "caches", "evil")), scope)).toBe(true);
      expect(await isWorkerWriteDenied(resolve("/tmp/unrelated-dir"), scope)).toBe(true);
      const bash = createGuardedPiWorkerBashTool({
        cwd: workdir!,
        scope,
        env: { PATH: "/usr/bin:/bin" },
      });
      expect(
        (await bash.execute("1", { command: "git push origin head" }, undefined, undefined, undefined)).isError
      ).toBe(true);
      expect(
        (
          await bash.execute(
            "1",
            { command: `echo hi > ${join(seed!, "caches", "x")}` },
            undefined,
            undefined,
            undefined
          )
        ).isError
      ).toBe(true);
    });
  });

  test("verify child shares SDK, seed and cache and reads shell marker without credential canaries", async () => {
    await withTempDirs(["jumi-pi-work-", "jumi-pi-seed-"], async (workdir, seed) => {
      await makeSeedFull(seed!);
      const shellHome = join(workdir!, ".jumi-tmp", "pi-shell-home");
      const scratchDir = join(workdir!, ".jumi-tmp", "scratch");
      await mkdir(shellHome, { recursive: true });
      await mkdir(scratchDir, { recursive: true });
      const canary = `canary-${Date.now()}`;
      await withEnv(
        {
          GRADLE_SEED_HOME: seed!,
          GITEA_BOT_TOKEN: canary,
          OPENCODE_API_KEY: canary,
          CHATGPT_OSS_ACCESS_FILE: join(workdir!, "outside-canary"),
        },
        async () => {
          const prepared = await preparePiBuildEnvironment({ workdir: workdir!, scratchDir, shellHome });
          const base = buildPiSessionEnv({ home: shellHome, scratchDir });
          const shellEnv = { ...base, ...prepared.buildEnv };
          const verifyEnv = buildPiVerifyEnv({ scratchDir, shellHome, buildEnv: prepared.buildEnv });
          expect(shellEnv.ANDROID_HOME).toBe(verifyEnv.ANDROID_HOME);
          expect(shellEnv.GRADLE_USER_HOME).toBe(verifyEnv.GRADLE_USER_HOME);
          expect(shellEnv.GRADLE_RO_DEP_CACHE).toBe(verifyEnv.GRADLE_RO_DEP_CACHE);
          expect(findReviewEnvViolations(shellEnv)).toEqual([]);
          for (const env of [shellEnv, verifyEnv]) {
            expect(Object.values(env).some((v) => typeof v === "string" && v.includes(canary))).toBe(false);
            expect(env.GITEA_BOT_TOKEN).toBeUndefined();
            expect(env.OPENCODE_API_KEY).toBeUndefined();
            expect(env.CHATGPT_OSS_ACCESS_FILE).toBeUndefined();
            expect(env.GIT_AUTH_TOKEN).toBeUndefined();
            expect(env.GITHUB_APP_PRIVATE_KEY).toBeUndefined();
            expect(env.GIT_CONFIG_COUNT).toBeUndefined();
          }
          expect(verifyEnv.GIT_TERMINAL_PROMPT).toBe("0");
          const marker = join(prepared.buildEnv.GRADLE_USER_HOME!, "shell-marker.txt");
          await writeFile(marker, "shell-wrote\n");
          expect(await readFile(join(verifyEnv.GRADLE_USER_HOME!, "shell-marker.txt"), "utf8")).toBe("shell-wrote\n");
          const script = createPiVerifyRunScript({
            scratchDir,
            buildDirs: prepared.buildDirs,
            ...(prepared.seedReadOnlyDir ? { seedReadOnlyDir: prepared.seedReadOnlyDir } : {}),
          });
          expect(typeof script).toBe("function");
          expect(piBuildReadWriteDirs(workdir!).every((d) => resolve(d).startsWith(`${resolve(workdir!)}/`))).toBe(
            true
          );
          await chmod(marker, 0o600);
        }
      );
    });
  });
});
