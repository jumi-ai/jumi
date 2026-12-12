/**
 * Pi worker build environment: JDK 21 default plus Android SDK and optional
 * Gradle seed (jumi#1215).
 *
 * Pi tool shells inherit the worker image PATH but lose its Java/Android
 * home settings and cannot read the deployment seed. This module gives Pi
 * implement, follow-up and conflict shells (and the eligible pre-push verify
 * child) the same job-private build inputs: JDK 21 default, baked read-only
 * SDK, writable build state under the worktree `.jumi-tmp`, and the
 * deployment `GRADLE_SEED_HOME` generation when usable.
 *
 * Job-private: every writable path lives under
 * `<workdir>/.jumi-tmp/pi-build` (plus the existing shell HOME and scratch
 * dirs), never under `JUMI_CACHE_DIR`, and never inside the published tree
 * (`parentGitDiff` ignores `.jumi-tmp`). No forge, provider, credential-file
 * or Git-helper secrets are added here.
 */

import { chmod, cp, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { runRepoChildScript } from "./repo_script.ts";
import type { RepoVerifyRunScript } from "./repo_verify.ts";
import {
  allowUnsandboxedReviews,
  resolveWorktreeGitDirsSync,
  reviewSandboxWrapperPath,
  reviewShellSandboxRules,
  wrapShellCommand,
} from "./review_sandbox.ts";
import { errorMessage } from "./util/error.ts";

/** Image JDK 21 home (worker `JAVA_HOME`). */
export const PI_JAVA_HOME_DEFAULT = "/opt/java/openjdk" as const;

/** Baked read-only Android SDK. */
export const PI_ANDROID_SDK_DIR = "/opt/android-sdk" as const;

// Alternate JDK 25 stays available at /opt/java/temurin-25 via /usr/local/bin/java25 on PATH.

export interface PiBuildLayout {
  buildDir: string;
  gradleHome: string;
  androidUserHome: string;
  konanDir: string;
  mavenRepo: string;
}

/** Job-private build roots under `<workdir>/.jumi-tmp/pi-build`. */
export function piBuildLayoutForWorkdir(workdir: string): PiBuildLayout {
  const buildDir = join(resolve(workdir), ".jumi-tmp", "pi-build");
  return {
    buildDir,
    gradleHome: join(buildDir, "gradle"),
    androidUserHome: join(buildDir, "android-user"),
    konanDir: join(buildDir, "konan"),
    mavenRepo: join(buildDir, "maven-repo"),
  };
}

/** Create the job-private build roots (best effort for the caller). */
export async function ensurePiBuildDirs(layout: PiBuildLayout): Promise<void> {
  await mkdir(layout.gradleHome, { recursive: true });
  await mkdir(layout.androidUserHome, { recursive: true });
  await mkdir(layout.konanDir, { recursive: true });
  await mkdir(layout.mavenRepo, { recursive: true });
}

export interface PiBuildEnvInput {
  workdir: string;
  scratchDir: string;
  shellHome: string;
  basePath?: string;
}

/**
 * Toolchain env additions for a Pi worker/verify child. No secrets, no
 * `GRADLE_SEED_HOME`, no Git helpers: only Java/Android/Gradle/Kotlin
 * locations plus daemon-off. Callers merge these over the scrubbed shell
 * env and keep the result violation-free.
 */
export function buildPiBuildEnvAdditions(input: PiBuildEnvInput): Record<string, string> {
  const javaHome = process.env.JAVA_HOME?.trim() || PI_JAVA_HOME_DEFAULT;
  const basePath = input.basePath ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const javaBin = join(javaHome, "bin");
  const path = basePath.startsWith(`${javaBin}:`) ? basePath : `${javaBin}:${basePath}`;
  const layout = piBuildLayoutForWorkdir(input.workdir);
  return {
    JAVA_HOME: javaHome,
    PATH: path,
    ANDROID_HOME: PI_ANDROID_SDK_DIR,
    ANDROID_SDK_ROOT: PI_ANDROID_SDK_DIR,
    ANDROID_USER_HOME: layout.androidUserHome,
    GRADLE_USER_HOME: layout.gradleHome,
    KONAN_DATA_DIR: layout.konanDir,
    JAVA_TOOL_OPTIONS: `-Djava.io.tmpdir=${input.scratchDir} -Duser.home=${input.shellHome} -Dmaven.repo.local=${layout.mavenRepo}`,
    MAVEN_OPTS: `-Dmaven.repo.local=${layout.mavenRepo}`,
    GRADLE_OPTS: "-Dorg.gradle.daemon=false",
  };
}

/** Writable roots the Pi tool shell may use (all job-private). */
export function piBuildReadWriteDirs(workdir: string): string[] {
  const layout = piBuildLayoutForWorkdir(workdir);
  return [layout.buildDir, layout.gradleHome, layout.androidUserHome, layout.konanDir, layout.mavenRepo];
}

export interface PiGradleSeedResult {
  seedEnv: Record<string, string>;
  /** Canonical `caches` dir granted read-only when the dependency cache is usable. */
  seedReadOnlyDir?: string;
}

async function makeCopiedTreeOwnerWritable(root: string): Promise<void> {
  const info = await lstat(root);
  if (info.isSymbolicLink()) return;
  await chmod(root, (info.mode & 0o7777) | 0o200);
  if (!info.isDirectory()) return;
  const entries = await readdir(root);
  for (const entry of entries) {
    await makeCopiedTreeOwnerWritable(join(root, entry));
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether `path` (when it exists) stays inside the selected `canonical`
 * generation. Missing paths are inside by construction (lexical join); a
 * symlink that escapes (for example `caches -> /etc`) is unsafe.
 */
async function pathStaysInsideGeneration(path: string, canonical: string): Promise<boolean> {
  try {
    const real = await realpath(path);
    return real === canonical || real.startsWith(`${canonical}/`);
  } catch {
    return true;
  }
}

async function seedPathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether every entry reachable under `root` stays inside `root` itself
 * (and hence inside the selected `canonical` generation). The read-only
 * grant covers the whole `caches/` tree (Gradle expects `modules-2` under
 * it) and the wrapper copy reads the whole `wrapper/dists/` tree, so a
 * nested sibling symlink such as `caches/transforms -> /etc` must refuse
 * the seed even when `modules-2` itself is valid. Symlinked directories
 * are followed by resolved target (with cycle protection) so a link that
 * stays inside the generation but points outside the granted subtree — or
 * whose target subtree escapes — cannot smuggle extra seed content or a
 * host path into the grant or the private wrapper copy.
 */
async function seedSubtreeIsConfined(root: string, canonical: string): Promise<boolean> {
  let scopeReal: string;
  try {
    scopeReal = await realpath(root);
  } catch {
    return true;
  }
  if (scopeReal !== canonical && !scopeReal.startsWith(`${canonical}/`)) return false;
  const visited = new Set<string>([scopeReal]);
  async function walk(dirReal: string): Promise<boolean> {
    let entries: string[];
    try {
      entries = await readdir(dirReal);
    } catch {
      return true;
    }
    for (const entry of entries) {
      const full = join(dirReal, entry);
      let real: string;
      try {
        real = await realpath(full);
      } catch {
        continue;
      }
      if (real !== scopeReal && !real.startsWith(`${scopeReal}/`)) return false;
      let entryStat: Awaited<ReturnType<typeof stat>> | undefined;
      try {
        entryStat = await stat(full);
      } catch {
        continue;
      }
      if (entryStat.isDirectory()) {
        if (visited.has(real)) continue;
        visited.add(real);
        if (!(await walk(real))) return false;
      }
    }
    return true;
  }
  return walk(scopeReal);
}

/**
 * Resolve the deployment seed for a Pi job and copy wrapper dists into the
 * job-private Gradle home.
 *
 * Full / dependency-only / wrapper-only seeds each use whichever component
 * is present and valid. Unset is a silent cold start. A configured but
 * unusable seed (missing, non-directory, unreadable, empty, unsafe, without
 * either component, or a failed copy) logs one short diagnostic and falls
 * back to cold resolution with no seed grant and no partial copy in use.
 */
export async function preparePiGradleSeed(
  gradleUserHome: string,
  opts?: { seedHome?: string; logger?: (message: string) => void }
): Promise<PiGradleSeedResult> {
  const raw = opts?.seedHome ?? process.env.GRADLE_SEED_HOME;
  const trimmed = raw?.trim();
  if (!trimmed) return { seedEnv: {} };
  const log = opts?.logger;
  if (!isAbsolute(trimmed)) {
    log?.(`gradle seed unavailable: ${trimmed} is not absolute, continuing without cache`);
    return { seedEnv: {} };
  }
  let canonical: string;
  try {
    canonical = await realpath(trimmed);
  } catch {
    log?.(`gradle seed unavailable: ${trimmed} missing, continuing without cache`);
    return { seedEnv: {} };
  }
  let entries: string[];
  try {
    const stat = await lstat(canonical);
    if (!stat.isDirectory()) {
      log?.(`gradle seed unavailable: ${trimmed} is not a directory, continuing without cache`);
      return { seedEnv: {} };
    }
    entries = await readdir(canonical);
  } catch (err) {
    log?.(`gradle seed unavailable: ${trimmed} unreadable (${errorMessage(err)}), continuing without cache`);
    return { seedEnv: {} };
  }
  if (entries.length === 0) {
    log?.(`gradle seed unavailable: ${trimmed} is empty, continuing without cache`);
    return { seedEnv: {} };
  }
  const wrapperSrc = join(canonical, "wrapper", "dists");
  const cachesDir = join(canonical, "caches");
  const modulesDir = join(cachesDir, "modules-2");
  if (!(await pathStaysInsideGeneration(wrapperSrc, canonical))) {
    log?.(`gradle seed unavailable: ${trimmed} resolves outside the seed generation, continuing without cache`);
    return { seedEnv: {} };
  }
  if (!(await pathStaysInsideGeneration(cachesDir, canonical))) {
    log?.(`gradle seed unavailable: ${trimmed} resolves outside the seed generation, continuing without cache`);
    return { seedEnv: {} };
  }
  const hasWrapper = await isDirectory(wrapperSrc);
  const hasDeps = (await isDirectory(modulesDir)) && (await pathStaysInsideGeneration(modulesDir, canonical));
  // The grant covers the whole `caches/` tree and the copy reads the whole
  // `wrapper/dists/` tree, so every reachable entry must stay inside the
  // granted subtree before either is used.
  if (hasWrapper && !(await seedSubtreeIsConfined(wrapperSrc, canonical))) {
    log?.(`gradle seed unavailable: ${trimmed} resolves outside the seed generation, continuing without cache`);
    return { seedEnv: {} };
  }
  if ((hasDeps || (await seedPathExists(cachesDir))) && !(await seedSubtreeIsConfined(cachesDir, canonical))) {
    log?.(`gradle seed unavailable: ${trimmed} resolves outside the seed generation, continuing without cache`);
    return { seedEnv: {} };
  }
  if (!hasWrapper && !hasDeps) {
    log?.(
      `gradle seed has neither wrapper dists nor dependency cache: ${modulesDir} missing, continuing without cache`
    );
    return { seedEnv: {} };
  }
  if (hasWrapper) {
    const dest = join(gradleUserHome, "wrapper", "dists");
    const destExistedBefore = await isDirectory(dest);
    let tmpRoot: string | undefined;
    let staging: string | undefined;
    try {
      await mkdir(dirname(dest), { recursive: true });
      tmpRoot = await mkdtemp(join(dirname(dest), ".dists.seed-"));
      staging = join(tmpRoot, "dists");
      await cp(wrapperSrc, staging, { recursive: true });
      await makeCopiedTreeOwnerWritable(staging);
      const destNow = await lstat(dest).catch(() => undefined);
      if (!destNow) {
        try {
          await rename(staging, dest);
        } catch {
          await cp(staging, dest, { recursive: true });
        }
      } else {
        await cp(staging, dest, { recursive: true });
      }
    } catch (err) {
      log?.(`gradle seed copy failed: ${wrapperSrc} (${errorMessage(err)}), continuing without cache`);
      if (!destExistedBefore) {
        await rm(dest, { recursive: true, force: true }).catch(() => undefined);
      }
      return { seedEnv: {} };
    } finally {
      if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  if (!hasDeps) return { seedEnv: {} };
  return { seedEnv: { GRADLE_RO_DEP_CACHE: cachesDir }, seedReadOnlyDir: cachesDir };
}

/**
 * Verify child env for a Pi job: same JDK, SDK, writable build state and
 * seed as the tool shell, but credential-free like the legacy verify child.
 * No forge, provider, credential-file or Git-helper secrets: only build
 * locations plus `GIT_TERMINAL_PROMPT`.
 */
export function buildPiVerifyEnv(opts: {
  scratchDir: string;
  shellHome: string;
  buildEnv: Record<string, string>;
}): Record<string, string> {
  return {
    HOME: opts.shellHome,
    PATH: opts.buildEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    TMPDIR: opts.scratchDir,
    GIT_TERMINAL_PROMPT: "0",
    JAVA_HOME: opts.buildEnv.JAVA_HOME ?? PI_JAVA_HOME_DEFAULT,
    JAVA_TOOL_OPTIONS: opts.buildEnv.JAVA_TOOL_OPTIONS ?? "",
    MAVEN_OPTS: opts.buildEnv.MAVEN_OPTS ?? "",
    GRADLE_USER_HOME: opts.buildEnv.GRADLE_USER_HOME ?? "",
    GRADLE_OPTS: opts.buildEnv.GRADLE_OPTS ?? "-Dorg.gradle.daemon=false",
    ANDROID_HOME: opts.buildEnv.ANDROID_HOME ?? PI_ANDROID_SDK_DIR,
    ANDROID_SDK_ROOT: opts.buildEnv.ANDROID_SDK_ROOT ?? PI_ANDROID_SDK_DIR,
    ANDROID_USER_HOME: opts.buildEnv.ANDROID_USER_HOME ?? "",
    KONAN_DATA_DIR: opts.buildEnv.KONAN_DATA_DIR ?? "",
    ...(opts.buildEnv.GRADLE_RO_DEP_CACHE ? { GRADLE_RO_DEP_CACHE: opts.buildEnv.GRADLE_RO_DEP_CACHE } : {}),
  };
}

/**
 * Sandboxed verify runner sharing the shell build state (jumi#1215).
 *
 * Wraps the repository `verify.run` in the same Landlock domain as the tool
 * shell (worktree plus job-private build dirs RW, selected seed cache RO)
 * with `sh -e` preserved. Credential-free: the caller supplies the Pi
 * verify env. Fail-closed: without sandbox confinement the wrapper still
 * runs only when the deployer bypass is set; otherwise the caller never
 * reaches here because the session refused to start.
 */
export function createPiVerifyRunScript(opts: {
  scratchDir: string;
  buildDirs: readonly string[];
  seedReadOnlyDir?: string;
}): RepoVerifyRunScript {
  const seedRO = opts.seedReadOnlyDir ? [opts.seedReadOnlyDir] : [];
  return async ({ workdir, run, timeoutMs, env }) => {
    let effectiveRun = run;
    if (!allowUnsandboxedReviews()) {
      const base = reviewShellSandboxRules({
        workdir,
        scratchDir: opts.scratchDir,
        gitDirs: resolveWorktreeGitDirsSync(workdir),
      });
      const extraRW = opts.buildDirs.filter((root) => !base.readWrite.includes(root));
      const rules = {
        ...base,
        readWrite: [...base.readWrite, ...extraRW],
        readOnly: [...base.readOnly, ...seedRO.filter((root) => !base.readOnly.includes(root))],
      };
      effectiveRun = wrapShellCommand(run, rules, {
        wrapperPath: reviewSandboxWrapperPath(),
        scratchDir: opts.scratchDir,
        errexit: true,
      });
    }
    return runRepoChildScript({ workdir, run: effectiveRun, timeoutMs, env });
  };
}

/**
 * One shared preparation for a Pi workdir: ensure job-private build dirs,
 * copy the seed wrappers, and return the env additions plus the sandbox
 * inputs. Idempotent: the verify child re-runs it against the same workdir
 * and sees the same Gradle home, seed choice, and read-only grant.
 */
export async function preparePiBuildEnvironment(opts: {
  workdir: string;
  scratchDir: string;
  shellHome: string;
  basePath?: string;
  seedHome?: string;
  logger?: (message: string) => void;
}): Promise<{ buildEnv: Record<string, string>; seedReadOnlyDir?: string; buildDirs: string[] }> {
  const layout = piBuildLayoutForWorkdir(opts.workdir);
  await ensurePiBuildDirs(layout);
  const seed = await preparePiGradleSeed(layout.gradleHome, {
    ...(opts.seedHome !== undefined ? { seedHome: opts.seedHome } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
  });
  const additions = buildPiBuildEnvAdditions({
    workdir: opts.workdir,
    scratchDir: opts.scratchDir,
    shellHome: opts.shellHome,
    ...(opts.basePath !== undefined ? { basePath: opts.basePath } : {}),
  });
  return {
    buildEnv: { ...additions, ...seed.seedEnv },
    ...(seed.seedReadOnlyDir ? { seedReadOnlyDir: seed.seedReadOnlyDir } : {}),
    buildDirs: piBuildReadWriteDirs(opts.workdir),
  };
}

/** Merged tool-shell inputs shared by the Pi worker callers. */
export interface PiWorkerShellBuild {
  sessionEnv: Record<string, string>;
  buildDirs: string[];
  readOnlyExtra: readonly string[];
}

/**
 * Shared prepare-then-merge for Pi tool shells (implement, follow-up and
 * conflict): run the job-private build preparation once and merge it over
 * the scrubbed base env. `pi_worker.ts` and `pi_worker_session.ts` share
 * this so a new build dir or seed input is added in one place.
 */
export async function preparePiWorkerShellBuild(opts: {
  workdir: string;
  scratchDir: string;
  shellHome: string;
  baseEnv: Record<string, string>;
  basePath?: string;
  seedHome?: string;
  logger?: (message: string) => void;
}): Promise<PiWorkerShellBuild> {
  const prepared = await preparePiBuildEnvironment({
    workdir: opts.workdir,
    scratchDir: opts.scratchDir,
    shellHome: opts.shellHome,
    ...(opts.basePath !== undefined ? { basePath: opts.basePath } : {}),
    ...(opts.seedHome !== undefined ? { seedHome: opts.seedHome } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
  });
  return {
    sessionEnv: { ...opts.baseEnv, ...prepared.buildEnv },
    buildDirs: prepared.buildDirs,
    readOnlyExtra: prepared.seedReadOnlyDir ? [prepared.seedReadOnlyDir] : [],
  };
}

/** Prepared pre-push verify child sharing the shell build state. */
export interface PiVerifyChildBuild {
  verifyEnv: Record<string, string>;
  buildDirs: string[];
  runScript: RepoVerifyRunScript;
}

/**
 * Shared preparation for an eligible Pi pre-push verify child: same
 * job-private build env, seed and cache choices as the tool shell, plus
 * the sandboxed verify runner. Shares `preparePiBuildEnvironment` with the
 * tool-shell helper above so shell and child never diverge.
 */
export async function preparePiVerifyChild(opts: {
  workdir: string;
  scratchDir: string;
  shellHome: string;
  seedHome?: string;
  logger?: (message: string) => void;
}): Promise<PiVerifyChildBuild> {
  const prepared = await preparePiBuildEnvironment({
    workdir: opts.workdir,
    scratchDir: opts.scratchDir,
    shellHome: opts.shellHome,
    ...(opts.seedHome !== undefined ? { seedHome: opts.seedHome } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
  });
  return {
    verifyEnv: buildPiVerifyEnv({
      scratchDir: opts.scratchDir,
      shellHome: opts.shellHome,
      buildEnv: prepared.buildEnv,
    }),
    buildDirs: prepared.buildDirs,
    runScript: createPiVerifyRunScript({
      scratchDir: opts.scratchDir,
      buildDirs: prepared.buildDirs,
      ...(prepared.seedReadOnlyDir ? { seedReadOnlyDir: prepared.seedReadOnlyDir } : {}),
    }),
  };
}
