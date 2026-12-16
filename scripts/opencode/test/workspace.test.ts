import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  checkoutPullRequestWorkspace,
  createReviewWorkspace,
  GIT_ABORT_GRACE_MS,
  GITHUB_GIT_USERNAME,
  type GitRunner,
  gitConfigArgs,
  gitEnv,
  prepareGradleSeed,
  redactGitSecrets,
  removeReviewWorkspace,
  reviewMirrorPath,
  runGit,
  validateCloneUrl,
  workerOpenCodeChildEnv,
  workerOpenCodeChildEnvWithGradleSeed,
} from "../src/workspace.ts";
import { makeBranch, makeJob, makePR, makeRepo, makeUser } from "./fixtures.ts";
import { fakeBin, withFakeBins } from "./harness/bins.ts";
import { withEnv } from "./harness/env.ts";
import { withTempDirs, withWorkspace } from "./harness/temp.ts";

function makeCheckoutFixture() {
  const repo = makeRepo({
    name: "housing_app",
    full_name: "personal/housing_app",
    clone_url: "https://gitea.kirmanak.stream/personal/housing_app.git",
    owner: makeUser({ login: "personal" }),
  });
  const pr = makePR({
    number: 48,
    head: makeBranch({ ref: "feature/release", sha: "a".repeat(40), repo }),
    base: makeBranch({ ref: "main", sha: "b".repeat(40), repo }),
  });
  return { repo, pr };
}

function stripGitConfigArgs(args: string[]): string[] {
  const result = [...args];
  while (result[0] === "-c") result.splice(0, 2);
  return result;
}

async function markBareMirror(path: string): Promise<void> {
  await mkdir(join(path, "objects"), { recursive: true });
  await mkdir(join(path, "refs"), { recursive: true });
  await writeFile(join(path, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(path, "config"), "[core]\n\tbare = true\n");
}

async function stageBareClone(args: string[]): Promise<void> {
  const gitArgs = stripGitConfigArgs(args);
  if (gitArgs[0] === "clone" && gitArgs[1] === "--bare") await markBareMirror(gitArgs.at(-1) ?? "");
}

function gitConfigValues(args: string[], key: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] !== "-c") continue;
    const config = args[index + 1];
    const prefix = `${key}=`;
    if (config.startsWith(prefix)) values.push(config.slice(prefix.length));
    index += 1;
  }
  return values;
}

describe("clone URL origin allowlist", () => {
  test("accepts github.com when forge URL is github.com and rejects a Gitea clone URL", () => {
    expect(validateCloneUrl("https://github.com/kirmanak/jumi.git", "https://github.com")).toBe(
      "https://github.com/kirmanak/jumi.git"
    );
    expect(() => validateCloneUrl("https://gitea.kirmanak.stream/kirmanak/jumi.git", "https://github.com")).toThrow(
      "Clone URL origin does not match configured forge URL"
    );
  });

  test("accepts Gitea when forge URL is Gitea and rejects github.com", () => {
    expect(validateCloneUrl("https://gitea.kirmanak.stream/kirmanak/jumi.git", "https://gitea.kirmanak.stream")).toBe(
      "https://gitea.kirmanak.stream/kirmanak/jumi.git"
    );
    expect(() => validateCloneUrl("https://github.com/kirmanak/jumi.git", "https://gitea.kirmanak.stream")).toThrow(
      "Clone URL origin does not match configured forge URL"
    );
  });
});

describe("redactGitSecrets", () => {
  test("redacts URL passwords and explicit tokens", () => {
    expect(redactGitSecrets("https://x-access-token:ghs_secret@github.com/kirmanak/jumi.git", ["ghs_secret"])).toBe(
      "https://x-access-token:***@github.com/kirmanak/jumi.git"
    );
    expect(redactGitSecrets("token=ghs_secret in stderr", ["ghs_secret"])).toBe("token=*** in stderr");
  });

  test("redacts the credential-helper command, not only the token", async () => {
    await withWorkspace(async (dir) => {
      // GIT_DIR pins git to a repository that does not exist, so the command fails wherever tmpdir lives.
      const failure = await runGit([...gitConfigArgs(), "fetch", "origin"], {
        cwd: dir,
        env: { PATH: process.env.PATH, GIT_DIR: join(dir, "missing.git"), GIT_AUTH_TOKEN: "ghs_secret" },
      }).then(
        () => "",
        (err: Error) => err.message
      );
      expect(failure).toContain("credential.helper=***");
      expect(failure).not.toContain("GIT_AUTH_TOKEN");
      expect(failure).not.toContain("!f()");
      const comment = redactGitSecrets(`Jumi failed: git -c credential.helper=${gitConfigArgs()[3]} fetch`);
      expect(comment).not.toContain("GIT_AUTH_TOKEN");
      expect(comment).not.toContain("printf");
    });
  });
});

describe("git author identity", () => {
  const auth = { giteaUrl: "https://gitea.example.test", username: "jumi", token: "bot-token" };

  test("JUMI_GIT_EMAIL set is used for author and committer; unset uses the neutral default", () => {
    const prevEmail = process.env.JUMI_GIT_EMAIL;
    const prevName = process.env.JUMI_GIT_NAME;
    try {
      delete process.env.JUMI_GIT_EMAIL;
      delete process.env.JUMI_GIT_NAME;
      const unset = gitEnv(auth);
      expect(unset.GIT_AUTHOR_NAME).toBe("jumi");
      expect(unset.GIT_AUTHOR_EMAIL).toBe("jumi@localhost");
      expect(unset.GIT_COMMITTER_NAME).toBe("jumi");
      expect(unset.GIT_COMMITTER_EMAIL).toBe("jumi@localhost");

      process.env.JUMI_GIT_EMAIL = "custom@example.test";
      process.env.JUMI_GIT_NAME = "custom-bot";
      const set = gitEnv(auth);
      expect(set.GIT_AUTHOR_NAME).toBe("custom-bot");
      expect(set.GIT_AUTHOR_EMAIL).toBe("custom@example.test");
      expect(set.GIT_COMMITTER_NAME).toBe("custom-bot");
      expect(set.GIT_COMMITTER_EMAIL).toBe("custom@example.test");
    } finally {
      if (prevEmail === undefined) delete process.env.JUMI_GIT_EMAIL;
      else process.env.JUMI_GIT_EMAIL = prevEmail;
      if (prevName === undefined) delete process.env.JUMI_GIT_NAME;
      else process.env.JUMI_GIT_NAME = prevName;
    }
  });

  test("an auth.authorEmail set by the forge auth still wins", () => {
    const prevEmail = process.env.JUMI_GIT_EMAIL;
    try {
      process.env.JUMI_GIT_EMAIL = "custom@example.test";
      const env = gitEnv({ ...auth, authorName: "forge-bot", authorEmail: "forge@example.test" });
      expect(env.GIT_AUTHOR_NAME).toBe("forge-bot");
      expect(env.GIT_AUTHOR_EMAIL).toBe("forge@example.test");
    } finally {
      if (prevEmail === undefined) delete process.env.JUMI_GIT_EMAIL;
      else process.env.JUMI_GIT_EMAIL = prevEmail;
    }
  });
});

describe("review workspace", () => {
  test("creates a unique empty workspace under the configured root", async () => {
    await withWorkspace(async (root) => {
      const workspace = await createReviewWorkspace(
        root,
        makeJob({ owner: "personal", repo: "housing_app", prNumber: 48 })
      );
      expect(workspace.startsWith(join(root, "jumi-personal-housing_app-48-"))).toBe(true);
    });
  });

  test("clones the base repository, fetches target and PR refs, and checks out PR head", async () => {
    await withWorkspace(async (root) => {
      const workdir = join(root, "review-48");
      const { repo, pr } = makeCheckoutFixture();
      const mirror = reviewMirrorPath(workdir, "personal", "housing_app");
      const url = "https://gitea.kirmanak.stream/personal/housing_app.git";
      const calls: Array<{ args: string[]; cwd: string; env: Record<string, string | undefined> }> = [];
      const gitRunner: GitRunner = async (args, opts) => {
        await stageBareClone(args);
        const gitArgs = stripGitConfigArgs(args);
        calls.push({ args, cwd: opts.cwd, env: opts.env });
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "HEAD") return "a".repeat(40);
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "jumi/target") return "b".repeat(40);
        return "";
      };

      await checkoutPullRequestWorkspace({
        workdir,
        repo,
        pr,
        giteaUrl: "https://gitea.kirmanak.stream",
        username: "jumi",
        token: "bot-token",
        gitRunner,
      });

      expect(calls.map((call) => stripGitConfigArgs(call.args))).toEqual([
        ["clone", "--bare", url, `${mirror}.incoming`],
        ["config", "gc.auto", "0"],
        ["fetch", "origin", "+refs/heads/*:refs/remotes/origin/*"],
        ["clone", "--reference", mirror, "--dissociate", url, workdir],
        ["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"],
        ["branch", "--force", "jumi/target", "b".repeat(40)],
        ["fetch", "origin", "+refs/pull/48/head:refs/remotes/origin/pr/48/head"],
        ["checkout", "--force", "-B", "jumi/pr-48", "a".repeat(40)],
        ["rev-parse", "HEAD"],
        ["rev-parse", "jumi/target"],
      ]);
      expect(mirror).toBe(join(root, "_review-mirrors", "personal", "housing_app.git"));
      expect(calls[0].cwd).toBe(dirname(mirror));
      expect(calls[2].cwd).toBe(mirror);
      expect(calls[3].cwd).toBe(root);
      expect(gitConfigValues(calls[0].args, "gc.auto")).toEqual(["0"]);
      expect(gitConfigValues(calls[2].args, "gc.auto")).toEqual(["0"]);
      expect(calls.some((call) => call.args.includes("--depth") || call.args.includes("--shared"))).toBe(false);
      expect(calls.some((call) => `${call.cwd} ${call.args.join(" ")}`.includes(`${sep}_cache${sep}`))).toBe(false);
      expect(calls[0].env.GIT_TERMINAL_PROMPT).toBe("0");
      expect(calls[0].env.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(calls[0].env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
      expect(calls[0].env.GIT_LFS_SKIP_SMUDGE).toBe("1");
      expect(calls[0].env.GIT_AUTHOR_NAME).toBe("jumi");
      expect(calls[0].env.GIT_AUTHOR_EMAIL).toBe("jumi@localhost");
      expect(calls[0].env.GIT_COMMITTER_NAME).toBe("jumi");
      expect(calls[0].env.GIT_COMMITTER_EMAIL).toBe("jumi@localhost");
      expect(calls[0].env.GIT_CONFIG_COUNT).toBeUndefined();
      expect(calls[0].env.GIT_AUTH_USERNAME).toBe("jumi");
      expect(calls[0].env.GIT_AUTH_TOKEN).toBe("bot-token");
      expect(calls[0].env.GIT_AUTH_HOST).toBe("gitea.kirmanak.stream");
      expect(gitConfigValues(calls[0].args, "core.hooksPath")).toEqual(["/dev/null"]);
      expect(gitConfigValues(calls[0].args, "core.symlinks")).toEqual(["false"]);
      expect(gitConfigValues(calls[0].args, "credential.helper")).toContain("");
      expect(
        gitConfigValues(calls[0].args, "credential.helper").some((helper) => helper.includes("GIT_AUTH_TOKEN"))
      ).toBe(true);
      expect(gitConfigValues(calls[0].args, "credential.helper").join("\n")).not.toContain("bot-token");
      expect(JSON.stringify(calls.map((call) => call.args))).not.toContain("bot-token");
    });
  });

  test("reuses an existing review mirror instead of cloning it again", async () => {
    await withWorkspace(async (root) => {
      const workdir = join(root, "review-48");
      const { repo, pr } = makeCheckoutFixture();
      const mirror = reviewMirrorPath(workdir, "personal", "housing_app");
      await markBareMirror(mirror);
      const calls: string[][] = [];
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        calls.push(gitArgs);
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "HEAD") return "a".repeat(40);
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "jumi/target") return "b".repeat(40);
        return "";
      };

      await checkoutPullRequestWorkspace({
        workdir,
        repo,
        pr,
        giteaUrl: "https://gitea.kirmanak.stream",
        username: "jumi",
        token: "bot-token",
        gitRunner,
      });

      expect(calls[0]).toEqual(["config", "gc.auto", "0"]);
      expect(calls[1]).toEqual(["fetch", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
      expect(calls.some((args) => args[0] === "clone" && args[1] === "--bare")).toBe(false);
      expect(calls[2]).toEqual([
        "clone",
        "--reference",
        mirror,
        "--dissociate",
        "https://gitea.kirmanak.stream/personal/housing_app.git",
        workdir,
      ]);
    });
  });

  test("replaces a symlinked mirror instead of fetching through it", async () => {
    await withWorkspace(async (root) => {
      const workdir = join(root, "review-48");
      const { repo, pr } = makeCheckoutFixture();
      const mirror = reviewMirrorPath(workdir, "personal", "housing_app");
      const elsewhere = join(root, "elsewhere.git");
      await mkdir(elsewhere, { recursive: true });
      await mkdir(dirname(mirror), { recursive: true });
      await symlink(elsewhere, mirror);
      const calls: string[][] = [];
      const gitRunner: GitRunner = async (args) => {
        await stageBareClone(args);
        const gitArgs = stripGitConfigArgs(args);
        calls.push(gitArgs);
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "HEAD") return "a".repeat(40);
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "jumi/target") return "b".repeat(40);
        return "";
      };

      await checkoutPullRequestWorkspace({
        workdir,
        repo,
        pr,
        giteaUrl: "https://gitea.kirmanak.stream",
        username: "jumi",
        token: "bot-token",
        gitRunner,
      });

      expect(calls[0]?.slice(0, 2)).toEqual(["clone", "--bare"]);
      expect(calls[0]?.at(-1)).toBe(`${mirror}.incoming`);
      expect((await lstat(mirror)).isDirectory()).toBe(true);
      expect((await lstat(mirror)).isSymbolicLink()).toBe(false);
      expect((await lstat(elsewhere)).isDirectory()).toBe(true);
    });
  });

  test("reclones when the mirror directory is not a bare repository", async () => {
    await withWorkspace(async (root) => {
      const workdir = join(root, "review-48");
      const { repo, pr } = makeCheckoutFixture();
      const mirror = reviewMirrorPath(workdir, "personal", "housing_app");
      await mkdir(mirror, { recursive: true });
      await writeFile(join(mirror, "LEFTOVER"), "partial");
      const calls: string[][] = [];
      const gitRunner: GitRunner = async (args) => {
        await stageBareClone(args);
        const gitArgs = stripGitConfigArgs(args);
        calls.push(gitArgs);
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "HEAD") return "a".repeat(40);
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "jumi/target") return "b".repeat(40);
        return "";
      };

      await checkoutPullRequestWorkspace({
        workdir,
        repo,
        pr,
        giteaUrl: "https://gitea.kirmanak.stream",
        username: "jumi",
        token: "bot-token",
        gitRunner,
      });

      expect(calls[0]?.slice(0, 2)).toEqual(["clone", "--bare"]);
      expect(calls[0]?.at(-1)).toBe(`${mirror}.incoming`);
      expect(await readFile(join(mirror, "HEAD"), "utf8")).toContain("ref:");
      await expect(readFile(join(mirror, "LEFTOVER"))).rejects.toThrow();
    });
  });

  test("replaces a symlinked owner directory instead of borrowing the cache behind it", async () => {
    await withWorkspace(async (root) => {
      const workdir = join(root, "review-48");
      const { repo, pr } = makeCheckoutFixture();
      const mirror = reviewMirrorPath(workdir, "personal", "housing_app");
      const cacheOwner = join(root, "_cache", "personal");
      await mkdir(join(root, "_review-mirrors"), { recursive: true });
      await markBareMirror(join(cacheOwner, "housing_app.git"));
      await writeFile(join(cacheOwner, "KEEP"), "cache");
      await symlink(cacheOwner, dirname(mirror));
      const calls: string[][] = [];
      const gitRunner: GitRunner = async (args) => {
        await stageBareClone(args);
        const gitArgs = stripGitConfigArgs(args);
        calls.push(gitArgs);
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "HEAD") return "a".repeat(40);
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "jumi/target") return "b".repeat(40);
        return "";
      };

      await checkoutPullRequestWorkspace({
        workdir,
        repo,
        pr,
        giteaUrl: "https://gitea.kirmanak.stream",
        username: "jumi",
        token: "bot-token",
        gitRunner,
      });

      expect(calls[0]?.slice(0, 2)).toEqual(["clone", "--bare"]);
      expect(calls.some((args) => args.join(" ").includes(`${sep}_cache${sep}`))).toBe(false);
      expect((await lstat(dirname(mirror))).isSymbolicLink()).toBe(false);
      expect(await realpath(dirname(mirror))).not.toBe(await realpath(cacheOwner));
      expect(await readFile(join(cacheOwner, "KEEP"), "utf8")).toBe("cache");
      expect(await readFile(join(cacheOwner, "housing_app.git", "config"), "utf8")).toContain("bare = true");
    });
  });

  test("replaces a symlinked mirror root instead of borrowing the cache behind it", async () => {
    await withWorkspace(async (root) => {
      const workdir = join(root, "review-48");
      const { repo, pr } = makeCheckoutFixture();
      const mirror = reviewMirrorPath(workdir, "personal", "housing_app");
      const cacheRoot = join(root, "_cache");
      await markBareMirror(join(cacheRoot, "personal", "housing_app.git"));
      await writeFile(join(cacheRoot, "KEEP"), "cache");
      await symlink(cacheRoot, join(root, "_review-mirrors"));
      const calls: string[][] = [];
      const gitRunner: GitRunner = async (args) => {
        await stageBareClone(args);
        const gitArgs = stripGitConfigArgs(args);
        calls.push(gitArgs);
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "HEAD") return "a".repeat(40);
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "jumi/target") return "b".repeat(40);
        return "";
      };

      await checkoutPullRequestWorkspace({
        workdir,
        repo,
        pr,
        giteaUrl: "https://gitea.kirmanak.stream",
        username: "jumi",
        token: "bot-token",
        gitRunner,
      });

      expect(calls[0]?.slice(0, 2)).toEqual(["clone", "--bare"]);
      expect(calls[0]?.at(-1)).toBe(`${mirror}.incoming`);
      expect(calls.some((args) => args.join(" ").includes(`${sep}_cache${sep}`))).toBe(false);
      expect((await lstat(join(root, "_review-mirrors"))).isSymbolicLink()).toBe(false);
      expect(await realpath(join(root, "_review-mirrors"))).not.toBe(await realpath(cacheRoot));
      expect(await readFile(join(cacheRoot, "KEEP"), "utf8")).toBe("cache");
      expect(await readFile(join(cacheRoot, "personal", "housing_app.git", "config"), "utf8")).toContain("bare = true");
    });
  });

  test("serializes mirror updates for one repository", async () => {
    await withWorkspace(async (root) => {
      const workdir = join(root, "review-48");
      const { repo, pr } = makeCheckoutFixture();
      let releaseFirst: () => void = () => {};
      const hold = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let markFirst: () => void = () => {};
      const firstFetchEntered = new Promise<void>((resolve) => {
        markFirst = resolve;
      });
      let fetches = 0;
      let bareClones = 0;
      const gitRunner: GitRunner = async (args) => {
        const gitArgs = stripGitConfigArgs(args);
        if (gitArgs[0] === "clone" && gitArgs[1] === "--bare") {
          bareClones += 1;
          await markBareMirror(gitArgs.at(-1) ?? "");
        }
        if (gitArgs[0] === "fetch" && gitArgs[2] === "+refs/heads/*:refs/remotes/origin/*") {
          fetches += 1;
          if (fetches === 1) {
            markFirst();
            await hold;
          }
        }
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "HEAD") return "a".repeat(40);
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "jumi/target") return "b".repeat(40);
        return "";
      };
      const opts = {
        workdir,
        repo,
        pr,
        giteaUrl: "https://gitea.kirmanak.stream",
        username: "jumi",
        token: "bot-token",
        gitRunner,
      };
      const first = checkoutPullRequestWorkspace(opts);
      const second = checkoutPullRequestWorkspace(opts);
      await firstFetchEntered;
      expect(fetches).toBe(1);
      expect(bareClones).toBe(1);
      releaseFirst();
      await Promise.all([first, second]);
      expect(fetches).toBe(2);
      expect(bareClones).toBe(1);
    });
  });

  test("rejects an owner or repo that would escape the mirror directory", async () => {
    const { pr } = makeCheckoutFixture();
    const calls: string[][] = [];
    const gitRunner: GitRunner = async (args) => {
      calls.push(args);
      return "";
    };
    const escaped = makeRepo({
      name: "housing_app",
      full_name: "personal/housing_app",
      clone_url: "https://gitea.kirmanak.stream/personal/housing_app.git",
      owner: makeUser({ login: "../personal" }),
    });
    await expect(
      checkoutPullRequestWorkspace({
        workdir: join(tmpdir(), "review-48"),
        repo: escaped,
        pr,
        giteaUrl: "https://gitea.kirmanak.stream",
        username: "jumi",
        token: "bot-token",
        gitRunner,
      })
    ).rejects.toThrow("Invalid owner");
    expect(calls).toHaveLength(0);
  });

  test("falls back to the source repository when the base repository lacks the PR ref", async () => {
    await withWorkspace(async (root) => {
      const workdir = join(root, "review-48");
      const { repo, pr } = makeCheckoutFixture();
      const calls: string[][] = [];
      const gitRunner: GitRunner = async (args) => {
        await stageBareClone(args);
        const gitArgs = stripGitConfigArgs(args);
        calls.push(args);
        if (gitArgs[0] === "fetch" && gitArgs[1] === "origin" && gitArgs[2].startsWith("+refs/pull/")) {
          throw new Error("missing pull ref");
        }
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "HEAD") return "a".repeat(40);
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "jumi/target") return "b".repeat(40);
        return "";
      };

      await checkoutPullRequestWorkspace({
        workdir,
        repo,
        pr,
        giteaUrl: "https://gitea.kirmanak.stream",
        username: "jumi",
        token: "bot-token",
        gitRunner,
      });

      expect(calls.map(stripGitConfigArgs)).toContainEqual([
        "clone",
        "--reference",
        reviewMirrorPath(workdir, "personal", "housing_app"),
        "--dissociate",
        "https://gitea.kirmanak.stream/personal/housing_app.git",
        workdir,
      ]);
      expect(calls.map(stripGitConfigArgs)).toContainEqual([
        "remote",
        "add",
        "pr-head",
        "https://gitea.kirmanak.stream/personal/housing_app.git",
      ]);
      expect(calls.map(stripGitConfigArgs)).toContainEqual([
        "fetch",
        "pr-head",
        "+refs/heads/feature/release:refs/remotes/pr-head/feature/release",
      ]);
      expect(calls.map(stripGitConfigArgs)).toContainEqual(["checkout", "--force", "-B", "jumi/pr-48", "a".repeat(40)]);
      expect(stripGitConfigArgs(calls.at(-2) ?? [])).toEqual(["rev-parse", "HEAD"]);
      expect(stripGitConfigArgs(calls.at(-1) ?? [])).toEqual(["rev-parse", "jumi/target"]);
    });
  });

  test("clones GitHub with x-access-token URL and does not log the token", async () => {
    await withWorkspace(async (root) => {
      const workdir = join(root, "review-48");
      const repo = makeRepo({
        name: "jumi",
        full_name: "kirmanak/jumi",
        clone_url: "https://github.com/kirmanak/jumi.git",
        owner: makeUser({ login: "kirmanak" }),
      });
      const pr = makePR({
        number: 48,
        head: makeBranch({ ref: "feature/release", sha: "a".repeat(40), repo }),
        base: makeBranch({ ref: "main", sha: "b".repeat(40), repo }),
      });
      const mirror = reviewMirrorPath(workdir, "kirmanak", "jumi");
      const clean = "https://github.com/kirmanak/jumi.git";
      const tokenUrl = "https://x-access-token:ghs_install@github.com/kirmanak/jumi.git";
      const logs: string[] = [];
      const calls: Array<{ args: string[]; env: Record<string, string | undefined> }> = [];
      const gitRunner: GitRunner = async (args, opts) => {
        await stageBareClone(args);
        const gitArgs = stripGitConfigArgs(args);
        calls.push({ args, env: opts.env });
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "HEAD") return "a".repeat(40);
        if (gitArgs[0] === "rev-parse" && gitArgs[1] === "jumi/target") return "b".repeat(40);
        return "";
      };

      await checkoutPullRequestWorkspace({
        workdir,
        repo,
        pr,
        giteaUrl: "https://github.com",
        username: GITHUB_GIT_USERNAME,
        token: "ghs_install",
        embedTokenInUrl: true,
        authorName: "kirmanak-jumi[bot]",
        authorEmail: "123+kirmanak-jumi[bot]@users.noreply.github.com",
        gitRunner,
        logger: (message) => logs.push(message),
      });

      expect(calls.map((call) => stripGitConfigArgs(call.args))).toEqual([
        ["clone", "--bare", tokenUrl, `${mirror}.incoming`],
        ["remote", "set-url", "origin", clean],
        ["config", "gc.auto", "0"],
        ["fetch", "origin", "+refs/heads/*:refs/remotes/origin/*"],
        ["clone", "--reference", mirror, "--dissociate", tokenUrl, workdir],
        ["remote", "set-url", "origin", clean],
        ["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"],
        ["branch", "--force", "jumi/target", "b".repeat(40)],
        ["fetch", "origin", "+refs/pull/48/head:refs/remotes/origin/pr/48/head"],
        ["checkout", "--force", "-B", "jumi/pr-48", "a".repeat(40)],
        ["rev-parse", "HEAD"],
        ["rev-parse", "jumi/target"],
      ]);
      expect(mirror).not.toContain("ghs_install");
      expect(calls[0].env.GIT_AUTH_USERNAME).toBe("x-access-token");
      expect(calls[0].env.GIT_AUTH_TOKEN).toBe("ghs_install");
      expect(calls[0].env.GIT_AUTHOR_NAME).toBe("kirmanak-jumi[bot]");
      expect(calls[0].env.GIT_AUTHOR_EMAIL).toBe("123+kirmanak-jumi[bot]@users.noreply.github.com");
      expect(calls[0].env.GIT_COMMITTER_NAME).toBe("kirmanak-jumi[bot]");
      expect(calls[0].env.GIT_COMMITTER_EMAIL).toBe("123+kirmanak-jumi[bot]@users.noreply.github.com");
      expect(logs.join("\n")).not.toContain("ghs_install");
    });
  });
});

function seedGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

async function seedServedRepo(originRoot: string): Promise<{ base: string; head: string }> {
  const src = join(originRoot, "src");
  await mkdir(src, { recursive: true });
  seedGit(src, ["init", "-q", "-b", "main"]);
  await writeFile(join(src, "README.md"), "a\n");
  seedGit(src, ["add", "README.md"]);
  seedGit(src, ["commit", "-qm", "base-commit"]);
  const base = seedGit(src, ["rev-parse", "HEAD"]);
  await writeFile(join(src, "README.md"), "b\n");
  seedGit(src, ["commit", "-qam", "head-commit"]);
  const head = seedGit(src, ["rev-parse", "HEAD"]);
  const bare = join(originRoot, "personal", "housing_app.git");
  await mkdir(dirname(bare), { recursive: true });
  seedGit(originRoot, ["clone", "--bare", src, bare]);
  seedGit(bare, ["update-ref", "refs/heads/main", base]);
  seedGit(bare, ["update-ref", "refs/pull/48/head", head]);
  seedGit(bare, ["update-server-info"]);
  return { base, head };
}

function startOrigin(originRoot: string): { port: number; stop: () => void } {
  const root = resolve(originRoot);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("no", { status: 405 });
      const rel = decodeURIComponent(url.pathname);
      const file = resolve(root, `.${rel}`);
      if (file !== root && !file.startsWith(`${root}${sep}`)) return new Response("no", { status: 404 });
      const info = await lstat(file).catch(() => undefined);
      if (!info?.isFile()) return new Response("missing", { status: 404 });
      const data = await readFile(file);
      const contentType = file.endsWith(".pack")
        ? "application/x-git-packed-objects"
        : file.endsWith(".idx")
          ? "application/x-git-packed-objects-toc"
          : "text/plain";
      return new Response(request.method === "HEAD" ? null : data, {
        status: 200,
        headers: { "Content-Type": contentType, "Content-Length": String(data.byteLength) },
      });
    },
  });
  if (!server.port) throw new Error("origin server did not bind a port");
  return { port: server.port, stop: () => server.stop(true) };
}

describe("review mirror checkout", () => {
  test("borrows the mirror for history and keeps a pull-only commit reachable", async () => {
    const root = await mkdtemp(join(tmpdir(), "jumi-review-mirror-"));
    const originRoot = join(root, "origin");
    let stop = () => {};
    try {
      const { base, head } = await seedServedRepo(originRoot);
      const server = startOrigin(originRoot);
      stop = server.stop;
      const origin = `http://127.0.0.1:${server.port}`;
      const repo = makeRepo({
        name: "housing_app",
        full_name: "personal/housing_app",
        clone_url: `${origin}/personal/housing_app.git`,
        html_url: `${origin}/personal/housing_app`,
        owner: makeUser({ login: "personal" }),
      });
      const pr = makePR({
        number: 48,
        head: makeBranch({ ref: "feature/release", sha: head, repo }),
        base: makeBranch({ ref: "main", sha: base, repo }),
      });
      const seen: string[][] = [];
      const logs: string[] = [];
      const gitRunner: GitRunner = async (args, opts) => {
        seen.push(stripGitConfigArgs(args));
        return runGit(args, opts);
      };
      const workdir = join(root, "review-a");
      await mkdir(workdir);
      await checkoutPullRequestWorkspace({
        workdir,
        repo,
        pr,
        giteaUrl: `${origin}/`,
        username: "jumi",
        token: "s3cret-token",
        embedTokenInUrl: true,
        gitRunner,
        logger: (message) => logs.push(message),
      });

      const mirror = reviewMirrorPath(workdir, "personal", "housing_app");
      expect(mirror).toBe(join(root, "_review-mirrors", "personal", "housing_app.git"));
      expect(mirror.includes(`${sep}_cache${sep}`)).toBe(false);
      expect(seen.filter((args) => args[0] === "clone" && args[1] === "--bare")).toHaveLength(1);
      const referenced = seen.filter((args) => args[0] === "clone" && args.includes("--reference"));
      expect(referenced).toHaveLength(1);
      expect(referenced[0]?.slice(0, 4)).toEqual(["clone", "--reference", mirror, "--dissociate"]);
      expect(referenced[0]?.[2]).not.toContain("s3cret-token");
      expect(referenced[0]?.[4]).toContain("s3cret-token");
      expect(referenced[0]?.[5]).toBe(workdir);
      expect(
        seen.some((args) => args.includes("--depth") || args.includes("--filter") || args.includes("--shared"))
      ).toBe(false);
      // `--dissociate` copies borrowed objects locally and drops the alternates:
      // the checkout is self-contained, so a sandboxed shell needs no grant to
      // the sibling mirror to read the pinned base.
      await expect(readFile(join(workdir, ".git", "objects", "info", "alternates"), "utf8")).rejects.toThrow();
      expect(seedGit(workdir, ["rev-parse", "--is-shallow-repository"])).toBe("false");
      expect(seedGit(workdir, ["merge-base", "--is-ancestor", base, "HEAD"])).toBe("");
      expect(seedGit(workdir, ["log", "--format=%s", `${base}..HEAD`])).toBe("head-commit");
      expect(seedGit(workdir, ["rev-parse", "--git-common-dir"])).not.toContain("_review-mirrors");
      expect(seedGit(mirror, ["config", "--get", "gc.auto"])).toBe("0");
      expect(seedGit(mirror, ["remote", "get-url", "origin"])).toBe(`${origin}/personal/housing_app.git`);
      expect(seedGit(workdir, ["remote", "get-url", "origin"])).toBe(`${origin}/personal/housing_app.git`);
      expect(await readFile(join(mirror, "config"), "utf8")).not.toContain("s3cret-token");
      expect(await readFile(join(workdir, ".git", "config"), "utf8")).not.toContain("s3cret-token");
      expect(logs.join("\n")).not.toContain("s3cret-token");

      const workdir2 = join(root, "review-b");
      await mkdir(workdir2);
      await checkoutPullRequestWorkspace({
        workdir: workdir2,
        repo,
        pr,
        giteaUrl: `${origin}/`,
        username: "jumi",
        token: "s3cret-token",
        embedTokenInUrl: true,
        gitRunner,
        logger: (message) => logs.push(message),
      });
      expect(seen.filter((args) => args[0] === "clone" && args[1] === "--bare")).toHaveLength(1);
      expect(seen.filter((args) => args[0] === "clone" && args.includes("--reference"))).toHaveLength(2);
      expect(seen.filter((args) => args[0] === "clone" && args.includes("--dissociate"))).toHaveLength(2);
      expect(seedGit(workdir2, ["log", "--format=%s", `${base}..HEAD`])).toBe("head-commit");
      expect(seedGit(workdir2, ["rev-parse", "HEAD"])).toBe(head);

      await removeReviewWorkspace(workdir);
      expect(await readFile(join(mirror, "HEAD"), "utf8")).toContain("ref:");
      expect(seedGit(workdir2, ["rev-parse", "HEAD"])).toBe(head);
    } finally {
      stop();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("workerOpenCodeChildEnv", () => {
  const auth = {
    giteaUrl: "https://gitea.kirmanak.stream",
    username: "jumi",
    token: "bot-token",
  };

  test("passes git auth plus JDK/Gradle env under /work, not HOME", async () => {
    await withEnv(
      { JAVA_HOME: undefined, WORKDIR: undefined, HOME: "/work/.home-test-unused", JUMI_CACHE_DIR: undefined },
      async () => {
        const env = workerOpenCodeChildEnv(auth, "/work/kirmanak/demo/12", {
          home: "/work/kirmanak/demo/12/.jumi-tmp/probe-home",
          workRoot: "/work",
        });
        expect(env.GIT_AUTH_TOKEN).toBe("bot-token");
        expect(env.JAVA_HOME).toBe("/opt/java/openjdk");
        expect(env.PATH.startsWith("/opt/java/openjdk/bin:")).toBe(true);
        expect(env.JAVA_TOOL_OPTIONS).toContain("-Djava.io.tmpdir=/work/kirmanak/demo/12/.jumi-tmp/scratch");
        expect(env.TMPDIR).toBe("/work/kirmanak/demo/12/.jumi-tmp/scratch");
        expect(env.GRADLE_USER_HOME).toBe("/work/.gradle");
        expect(env.GRADLE_OPTS).toBe("-Dorg.gradle.daemon=false");
      }
    );
  });

  test("forwards image JAVA_HOME and WORKDIR", async () => {
    await withEnv({ JAVA_HOME: "/opt/custom-jdk", WORKDIR: "/work", JUMI_CACHE_DIR: undefined }, async () => {
      const env = workerOpenCodeChildEnv(auth, "/work/owner/repo/1", {
        home: "/work/.home-test-forward",
        workRoot: "/work",
      });
      expect(env.JAVA_HOME).toBe("/opt/custom-jdk");
      expect(env.PATH.startsWith("/opt/custom-jdk/bin:")).toBe(true);
      expect(env.GRADLE_USER_HOME).toBe("/work/.gradle");
    });
  });

  test("worker child env sets -Duser.home from HOME and keeps java.io.tmpdir", async () => {
    await withTempDirs(["jumi-home-", "jumi-work-"], async (home, workRoot) => {
      await withEnv({ HOME: home, WORKDIR: workRoot, JUMI_CACHE_DIR: undefined }, async () => {
        const workdir = join(workRoot, "acme", "api", "1");
        const env = workerOpenCodeChildEnv(auth, workdir);
        const scratch = join(workdir, ".jumi-tmp", "scratch");
        expect(env.HOME).toBe(home);
        expect(env.JAVA_TOOL_OPTIONS).toContain(`-Djava.io.tmpdir=${scratch}`);
        expect(env.JAVA_TOOL_OPTIONS).toContain(`-Duser.home=${home}`);
        expect(env.JAVA_TOOL_OPTIONS.match(/-Duser\.home=/g)?.length).toBe(1);
        expect(env.JAVA_TOOL_OPTIONS.match(/-Djava\.io\.tmpdir=/g)?.length).toBe(1);
      });
    });
  });

  test("unwritable HOME falls back to WORKDIR/.home and logs once", async () => {
    const workRoot = await mkdtemp(join(tmpdir(), "jumi-work-"));
    const originalHome = process.env.HOME;
    const originalWorkdir = process.env.WORKDIR;
    const originalCache = process.env.JUMI_CACHE_DIR;
    process.env.HOME = join(workRoot, "does-not-exist");
    process.env.WORKDIR = workRoot;
    delete process.env.JUMI_CACHE_DIR;
    const logged: string[] = [];
    try {
      const workdir = join(workRoot, "acme", "api", "1");
      const env = workerOpenCodeChildEnv(auth, workdir, { logger: (m) => logged.push(m) });
      expect(env.HOME).toBe(join(workRoot, ".home"));
      expect(env.JAVA_TOOL_OPTIONS).toContain(`-Duser.home=${join(workRoot, ".home")}`);
      expect(logged.length).toBe(1);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalWorkdir === undefined) delete process.env.WORKDIR;
      else process.env.WORKDIR = originalWorkdir;
      if (originalCache === undefined) delete process.env.JUMI_CACHE_DIR;
      else process.env.JUMI_CACHE_DIR = originalCache;
      await rm(workRoot, { recursive: true, force: true });
    }
  });

  test("cache env vars are per-repository under JUMI_CACHE_DIR", async () => {
    await withTempDirs(["jumi-home-", "jumi-work-", "jumi-cache-"], async (home, workRoot, cache) => {
      await withEnv({ HOME: home, WORKDIR: workRoot, JUMI_CACHE_DIR: cache }, async () => {
        const workdir = join(workRoot, "acme", "api", "1");
        const env = workerOpenCodeChildEnv(auth, workdir, { owner: "acme", repo: "api" });
        const base = join(cache, "acme", "api");
        expect(env.GRADLE_USER_HOME).toBe(join(base, "gradle"));
        expect(env.ANDROID_USER_HOME).toBe(join(base, "android"));
        expect(env.KONAN_DATA_DIR).toBe(join(base, "konan"));
        expect(env.npm_config_cache).toBe(join(base, "npm"));
        expect(env.BUN_INSTALL_CACHE_DIR).toBe(join(base, "bun"));
        expect(env.UV_CACHE_DIR).toBe(join(base, "uv"));
        expect(env.PIP_CACHE_DIR).toBe(join(base, "pip"));
        expect(env.XDG_CACHE_HOME).toBe(join(base, "xdg"));
        expect(env.JAVA_TOOL_OPTIONS).toContain(`-Dmaven.repo.local=${join(base, "maven")}`);
      });
    });
  });

  test("cache path rejects owner or repo with traversal segments", async () => {
    await withTempDirs(["jumi-cache-"], async (cache) => {
      await withEnv({ JUMI_CACHE_DIR: cache }, async () => {
        expect(() => workerOpenCodeChildEnv(auth, "/work/acme/api/1", { owner: "../evil", repo: "api" })).toThrow(
          "Invalid owner"
        );
        expect(() => workerOpenCodeChildEnv(auth, "/work/acme/api/1", { owner: "acme", repo: ".." })).toThrow(
          "Invalid repo"
        );
        expect(() => workerOpenCodeChildEnv(auth, "/work/acme/api/1", { owner: "a/b", repo: "api" })).toThrow(
          "Invalid owner"
        );
      });
    });
  });

  test("no cache env path is inside the worktree", async () => {
    await withTempDirs(["jumi-home-", "jumi-work-", "jumi-cache-"], async (home, workRoot, cache) => {
      await withEnv({ HOME: home, WORKDIR: workRoot, JUMI_CACHE_DIR: cache }, async () => {
        const workdir = join(workRoot, "acme", "api", "1");
        const env = workerOpenCodeChildEnv(auth, workdir, { owner: "acme", repo: "api" });
        const prefix = `${workdir}${sep}`;
        for (const key of [
          "GRADLE_USER_HOME",
          "ANDROID_USER_HOME",
          "KONAN_DATA_DIR",
          "npm_config_cache",
          "BUN_INSTALL_CACHE_DIR",
          "UV_CACHE_DIR",
          "PIP_CACHE_DIR",
          "XDG_CACHE_HOME",
          "HOME",
        ]) {
          const value = env[key];
          expect(value.startsWith(prefix) || value === workdir).toBe(false);
        }
      });
    });
  });

  test("unset JUMI_CACHE_DIR leaves GRADLE_USER_HOME under WORKDIR and adds no volume requirement", async () => {
    await withTempDirs(["jumi-home-", "jumi-work-"], async (home, workRoot) => {
      await withEnv({ HOME: home, WORKDIR: workRoot, JUMI_CACHE_DIR: undefined }, async () => {
        const workdir = join(workRoot, "acme", "api", "1");
        const env = workerOpenCodeChildEnv(auth, workdir, { owner: "acme", repo: "api" });
        expect(env.GRADLE_USER_HOME).toBe(join(workRoot, ".gradle"));
        expect(env.GRADLE_USER_HOME.startsWith(`${workRoot}${sep}`)).toBe(true);
        for (const key of [
          "GRADLE_USER_HOME",
          "ANDROID_USER_HOME",
          "KONAN_DATA_DIR",
          "npm_config_cache",
          "BUN_INSTALL_CACHE_DIR",
          "UV_CACHE_DIR",
          "PIP_CACHE_DIR",
          "XDG_CACHE_HOME",
        ]) {
          expect(env[key].startsWith(`${workRoot}${sep}`)).toBe(true);
        }
      });
    });
  });
});

describe("prepareGradleSeed", () => {
  const auth = {
    giteaUrl: "https://gitea.kirmanak.stream",
    username: "jumi",
    token: "bot-token",
  };

  async function makeTempDir(prefix: string): Promise<string> {
    return mkdtemp(join(tmpdir(), prefix));
  }

  test("unset seed means today's behaviour exactly", async () => {
    const original = process.env.GRADLE_SEED_HOME;
    delete process.env.GRADLE_SEED_HOME;
    const logged: string[] = [];
    try {
      const gradleUserHome = join(tmpdir(), `jumi-gradle-unset-${Date.now()}`);
      const seedEnv = await prepareGradleSeed(gradleUserHome, { logger: (m) => logged.push(m) });
      expect(seedEnv).toEqual({});
      expect(logged).toEqual([]);
      const withSeed = await workerOpenCodeChildEnvWithGradleSeed(auth, "/work/owner/repo/1", (m) => logged.push(m));
      const base = workerOpenCodeChildEnv(auth, "/work/owner/repo/1");
      expect(withSeed).toEqual(base);
      expect(withSeed.GRADLE_RO_DEP_CACHE).toBeUndefined();
      expect((withSeed as Record<string, string>).GRADLE_SEED_HOME).toBeUndefined();
      expect(logged).toEqual([]);
    } finally {
      if (original === undefined) delete process.env.GRADLE_SEED_HOME;
      else process.env.GRADLE_SEED_HOME = original;
    }
  });

  test("set seed returns RO cache and copies wrapper dists", async () => {
    const original = process.env.GRADLE_SEED_HOME;
    const originalWorkdir = process.env.WORKDIR;
    const seed = await makeTempDir("jumi-gradle-seed-");
    const gradleUserHome = await makeTempDir("jumi-gradle-home-");
    const workRoot = await makeTempDir("jumi-gradle-work-");
    const logged: string[] = [];
    try {
      await mkdir(join(seed, "caches", "modules-2"), { recursive: true });
      await writeFile(join(seed, "caches", "modules-2", "metadata.bin"), "deps");
      await mkdir(join(seed, "wrapper", "dists", "gradle-8.10-bin"), { recursive: true });
      await writeFile(join(seed, "wrapper", "dists", "gradle-8.10-bin", "gradle.zip"), "zip");
      process.env.GRADLE_SEED_HOME = seed;
      // Pin WORKDIR so workerOpenCodeChildEnvWithGradleSeed copies into a
      // writable temp GRADLE_USER_HOME instead of the host's /work/.gradle
      // (unwritable for the CI runner user, which failed the copy and went cold).
      process.env.WORKDIR = workRoot;
      const seedEnv = await prepareGradleSeed(gradleUserHome, { logger: (m) => logged.push(m) });
      expect(seedEnv).toEqual({ GRADLE_RO_DEP_CACHE: join(seed, "caches") });
      expect(logged).toEqual([]);
      const copied = await readFile(join(gradleUserHome, "wrapper", "dists", "gradle-8.10-bin", "gradle.zip"), "utf8");
      expect(copied).toBe("zip");
      const info = await lstat(join(gradleUserHome, "wrapper", "dists", "gradle-8.10-bin", "gradle.zip"));
      expect(info.isSymbolicLink()).toBe(false);
      const withSeed = await workerOpenCodeChildEnvWithGradleSeed(auth, "/work/owner/repo/1", (m) => logged.push(m));
      expect(withSeed.GRADLE_USER_HOME).toBe(join(workRoot, ".gradle"));
      expect(withSeed.GRADLE_RO_DEP_CACHE).toBe(join(seed, "caches"));
      expect((withSeed as Record<string, string>).GRADLE_SEED_HOME).toBeUndefined();
      const copiedViaWorkdir = await readFile(
        join(workRoot, ".gradle", "wrapper", "dists", "gradle-8.10-bin", "gradle.zip"),
        "utf8"
      );
      expect(copiedViaWorkdir).toBe("zip");
    } finally {
      if (original === undefined) delete process.env.GRADLE_SEED_HOME;
      else process.env.GRADLE_SEED_HOME = original;
      if (originalWorkdir === undefined) delete process.env.WORKDIR;
      else process.env.WORKDIR = originalWorkdir;
      await rm(seed, { recursive: true, force: true });
      await rm(gradleUserHome, { recursive: true, force: true });
      await rm(workRoot, { recursive: true, force: true });
    }
  });

  test("missing seed directory continues cold with one log", async () => {
    const gradleUserHome = await makeTempDir("jumi-gradle-home-");
    const logged: string[] = [];
    try {
      const missing = join(gradleUserHome, "does-not-exist");
      const seedEnv = await prepareGradleSeed(gradleUserHome, {
        seedHome: missing,
        logger: (m) => logged.push(m),
      });
      expect(seedEnv).toEqual({});
      expect(logged.length).toBe(1);
    } finally {
      await rm(gradleUserHome, { recursive: true, force: true });
    }
  });

  test("empty seed continues cold with one log", async () => {
    const seed = await makeTempDir("jumi-gradle-empty-");
    const gradleUserHome = await makeTempDir("jumi-gradle-home-");
    const logged: string[] = [];
    try {
      const seedEnv = await prepareGradleSeed(gradleUserHome, {
        seedHome: seed,
        logger: (m) => logged.push(m),
      });
      expect(seedEnv).toEqual({});
      expect(logged.length).toBe(1);
    } finally {
      await rm(seed, { recursive: true, force: true });
      await rm(gradleUserHome, { recursive: true, force: true });
    }
  });

  test("copy failure continues cold with one log", async () => {
    const seed = await makeTempDir("jumi-gradle-seed-");
    const gradleUserHome = await makeTempDir("jumi-gradle-home-");
    const logged: string[] = [];
    try {
      await mkdir(join(seed, "caches", "modules-2"), { recursive: true });
      await writeFile(join(seed, "caches", "modules-2", "metadata.bin"), "deps");
      await mkdir(join(seed, "wrapper", "dists", "gradle-8.10-bin"), { recursive: true });
      await writeFile(join(seed, "wrapper", "dists", "gradle-8.10-bin", "gradle.zip"), "zip");
      // Block the destination: a file where `wrapper/` must be keeps mkdir/cp from succeeding.
      await writeFile(join(gradleUserHome, "wrapper"), "blocking file");
      const seedEnv = await prepareGradleSeed(gradleUserHome, {
        seedHome: seed,
        logger: (m) => logged.push(m),
      });
      expect(seedEnv).toEqual({});
      expect(logged.length).toBe(1);
      await expect(lstat(join(gradleUserHome, "wrapper", "dists"))).rejects.toThrow();
    } finally {
      await rm(seed, { recursive: true, force: true });
      await rm(gradleUserHome, { recursive: true, force: true });
    }
  });

  test("copy failure preserves a pre-existing destination tree", async () => {
    const seed = await makeTempDir("jumi-gradle-seed-");
    const gradleUserHome = await makeTempDir("jumi-gradle-home-");
    const logged: string[] = [];
    try {
      await mkdir(join(seed, "caches", "modules-2"), { recursive: true });
      await writeFile(join(seed, "caches", "modules-2", "metadata.bin"), "deps");
      await mkdir(join(seed, "wrapper", "dists", "gradle-8.10-bin"), { recursive: true });
      await writeFile(join(seed, "wrapper", "dists", "gradle-8.10-bin", "gradle.zip"), "zip");
      // A stale file where the destination directory must be makes `cp(dir, file)`
      // fail; the destination pre-exists (shared GRADLE_USER_HOME may hold a live
      // tree another concurrent job populated), so the failed copy must leave it
      // alone rather than delete it.
      const dest = join(gradleUserHome, "wrapper", "dists");
      await mkdir(join(gradleUserHome, "wrapper"), { recursive: true });
      await writeFile(dest, "stale");
      const seedEnv = await prepareGradleSeed(gradleUserHome, {
        seedHome: seed,
        logger: (m) => logged.push(m),
      });
      expect(seedEnv).toEqual({});
      expect(logged.length).toBe(1);
      expect(await readFile(dest, "utf8")).toBe("stale");
      // Staging must be cleaned: only the live file remains, no temp siblings.
      expect(await readdir(join(gradleUserHome, "wrapper"))).toEqual(["dists"]);
    } finally {
      await rm(seed, { recursive: true, force: true });
      await rm(gradleUserHome, { recursive: true, force: true });
    }
  });

  test("concurrent cold-start copies share one live tree with no staging leftovers", async () => {
    const seed = await makeTempDir("jumi-gradle-seed-");
    const gradleUserHome = await makeTempDir("jumi-gradle-home-");
    const logged: string[] = [];
    try {
      await mkdir(join(seed, "caches", "modules-2"), { recursive: true });
      await writeFile(join(seed, "caches", "modules-2", "metadata.bin"), "deps");
      await mkdir(join(seed, "wrapper", "dists", "gradle-8.10-bin"), { recursive: true });
      await writeFile(join(seed, "wrapper", "dists", "gradle-8.10-bin", "gradle.zip"), "zip");
      // Two worker jobs starting cold share GRADLE_USER_HOME. Both must succeed
      // and the failed-copy path must never delete the tree the other populated:
      // the copy is staged off-tree, so only staging dirs are ever removed.
      const [first, second] = await Promise.all([
        prepareGradleSeed(gradleUserHome, { seedHome: seed, logger: (m) => logged.push(m) }),
        prepareGradleSeed(gradleUserHome, { seedHome: seed, logger: (m) => logged.push(m) }),
      ]);
      expect(first).toEqual({ GRADLE_RO_DEP_CACHE: join(seed, "caches") });
      expect(second).toEqual({ GRADLE_RO_DEP_CACHE: join(seed, "caches") });
      expect(logged).toEqual([]);
      expect(await readFile(join(gradleUserHome, "wrapper", "dists", "gradle-8.10-bin", "gradle.zip"), "utf8")).toBe(
        "zip"
      );
      expect(await readdir(join(gradleUserHome, "wrapper"))).toEqual(["dists"]);
    } finally {
      await rm(seed, { recursive: true, force: true });
      await rm(gradleUserHome, { recursive: true, force: true });
    }
  });

  test("seed without modules-2 keeps the wrapper copy but stays cold", async () => {
    const seed = await makeTempDir("jumi-gradle-seed-");
    const gradleUserHome = await makeTempDir("jumi-gradle-home-");
    const logged: string[] = [];
    try {
      await mkdir(join(seed, "wrapper", "dists", "gradle-8.10-bin"), { recursive: true });
      await writeFile(join(seed, "wrapper", "dists", "gradle-8.10-bin", "gradle.zip"), "zip");
      const seedEnv = await prepareGradleSeed(gradleUserHome, {
        seedHome: seed,
        logger: (m) => logged.push(m),
      });
      expect(seedEnv).toEqual({});
      expect(logged.length).toBe(1);
      expect(await readFile(join(gradleUserHome, "wrapper", "dists", "gradle-8.10-bin", "gradle.zip"), "utf8")).toBe(
        "zip"
      );
    } finally {
      await rm(seed, { recursive: true, force: true });
      await rm(gradleUserHome, { recursive: true, force: true });
    }
  });

  test("copied wrapper tree is owner-writable", async () => {
    const seed = await makeTempDir("jumi-gradle-seed-");
    const gradleUserHome = await makeTempDir("jumi-gradle-home-");
    const logged: string[] = [];
    try {
      await mkdir(join(seed, "caches", "modules-2"), { recursive: true });
      await writeFile(join(seed, "caches", "modules-2", "metadata.bin"), "deps");
      const seedDist = join(seed, "wrapper", "dists", "gradle-8.10-bin");
      await mkdir(seedDist, { recursive: true });
      const seedFile = join(seedDist, "gradle.zip");
      await writeFile(seedFile, "zip");
      await chmod(seedFile, 0o444);
      await chmod(seedDist, 0o555);
      await chmod(join(seed, "wrapper", "dists"), 0o555);
      const seedEnv = await prepareGradleSeed(gradleUserHome, {
        seedHome: seed,
        logger: (m) => logged.push(m),
      });
      expect(seedEnv).toEqual({ GRADLE_RO_DEP_CACHE: join(seed, "caches") });
      expect(logged).toEqual([]);
      const destFile = join(gradleUserHome, "wrapper", "dists", "gradle-8.10-bin", "gradle.zip");
      const destDist = join(gradleUserHome, "wrapper", "dists", "gradle-8.10-bin");
      expect(((await stat(destFile)).mode & 0o200) !== 0).toBe(true);
      expect(((await stat(destDist)).mode & 0o200) !== 0).toBe(true);
      expect(((await stat(join(gradleUserHome, "wrapper", "dists"))).mode & 0o200) !== 0).toBe(true);
      await writeFile(join(destDist, "lock-writes-work"), "ok");
    } finally {
      const seedFilePath = join(seed, "wrapper", "dists", "gradle-8.10-bin", "gradle.zip");
      const seedDistPath = join(seed, "wrapper", "dists", "gradle-8.10-bin");
      await chmod(seedFilePath, 0o644).catch(() => {});
      await chmod(seedDistPath, 0o755).catch(() => {});
      await chmod(join(seed, "wrapper", "dists"), 0o755).catch(() => {});
      await rm(seed, { recursive: true, force: true });
      await rm(gradleUserHome, { recursive: true, force: true });
    }
  });

  test("GRADLE_SEED_HOME still copies wrapper dists into the per-repository GRADLE_USER_HOME", async () => {
    const home = await makeTempDir("jumi-home-");
    const workRoot = await makeTempDir("jumi-work-");
    const cache = await makeTempDir("jumi-cache-");
    const seed = await makeTempDir("jumi-gradle-seed-");
    const originalHome = process.env.HOME;
    const originalWorkdir = process.env.WORKDIR;
    const originalCache = process.env.JUMI_CACHE_DIR;
    const originalSeed = process.env.GRADLE_SEED_HOME;
    process.env.HOME = home;
    process.env.WORKDIR = workRoot;
    process.env.JUMI_CACHE_DIR = cache;
    process.env.GRADLE_SEED_HOME = seed;
    const logged: string[] = [];
    try {
      await mkdir(join(seed, "caches", "modules-2"), { recursive: true });
      await writeFile(join(seed, "caches", "modules-2", "metadata.bin"), "deps");
      await mkdir(join(seed, "wrapper", "dists", "gradle-8.10-bin"), { recursive: true });
      await writeFile(join(seed, "wrapper", "dists", "gradle-8.10-bin", "gradle.zip"), "zip");
      const workdir = join(workRoot, "acme", "api", "1");
      const env = await workerOpenCodeChildEnvWithGradleSeed(auth, workdir, {
        owner: "acme",
        repo: "api",
        logger: (m) => logged.push(m),
      });
      expect(env.GRADLE_USER_HOME).toBe(join(cache, "acme", "api", "gradle"));
      expect(env.GRADLE_RO_DEP_CACHE).toBe(join(seed, "caches"));
      expect(
        await readFile(join(env.GRADLE_USER_HOME, "wrapper", "dists", "gradle-8.10-bin", "gradle.zip"), "utf8")
      ).toBe("zip");
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalWorkdir === undefined) delete process.env.WORKDIR;
      else process.env.WORKDIR = originalWorkdir;
      if (originalCache === undefined) delete process.env.JUMI_CACHE_DIR;
      else process.env.JUMI_CACHE_DIR = originalCache;
      if (originalSeed === undefined) delete process.env.GRADLE_SEED_HOME;
      else process.env.GRADLE_SEED_HOME = originalSeed;
      await rm(home, { recursive: true, force: true });
      await rm(workRoot, { recursive: true, force: true });
      await rm(cache, { recursive: true, force: true });
      await rm(seed, { recursive: true, force: true });
    }
  });
});

const hasSetsidForGitAbort = Boolean(Bun.which("setsid"));
const itSetsidForGitAbort = hasSetsidForGitAbort ? test : test.skip;

async function readPidLog(path: string): Promise<number[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  const pids = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map(Number)
    .filter((pid) => Number.isFinite(pid) && pid > 0);
  return [...new Set(pids)];
}

/**
 * A reaped zombie still answers `kill(pid, 0)` but holds no pipes and runs no
 * code, so the abort tests treat `Z`/`X` (or a vanished `/proc` entry) as gone.
 */
async function pidIsLive(pid: number): Promise<boolean> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const state = stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/)[0];
    return state !== "Z" && state !== "X" && state !== "x";
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}

async function waitForPids(path: string, count: number, timeoutMs = 5000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let pids: number[] = [];
  while (Date.now() < deadline) {
    pids = await readPidLog(path);
    if (pids.length >= count) return pids;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return pids;
}

/**
 * A SIGKILLed orphan can still sample as `R` for a scheduler tick after the
 * abort rejects; it is already dying and settles to `Z`/gone almost
 * immediately. Poll briefly so the "leaves none running" check does not race
 * teardown, and return any pids still live past the timeout.
 */
async function waitForAllGone(pids: number[], timeoutMs = 3000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let live: number[] = [];
  do {
    live = [];
    for (const pid of pids) {
      if (await pidIsLive(pid)) live.push(pid);
    }
    if (live.length === 0) return [];
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  return live;
}

describe("runGit abort", () => {
  test("grace constant bounds the abort wait", () => {
    expect(GIT_ABORT_GRACE_MS).toBe(5000);
  });

  test("pre-aborted signal rejects AbortError without spawning", async () => {
    await withFakeBins({ git: fakeBin("git", "exit 0") }, async ({ workdir, argsLog }) => {
      const err = await runGit(["status"], {
        cwd: workdir,
        env: { PATH: process.env.PATH, ARGS_LOG: argsLog },
        signal: AbortSignal.abort(),
      }).then(
        () => null,
        (caught: unknown) => caught
      );
      expect(err instanceof Error && err.name).toBe("AbortError");
      expect(await readFile(argsLog, "utf8").catch(() => "")).toBe("");
    });
  });

  test("missing setsid rejects with an explicit error before spawning", async () => {
    await withFakeBins({ git: fakeBin("git", "exit 0") }, async ({ workdir, argsLog }) => {
      const err = await runGit(["status"], {
        cwd: workdir,
        env: { PATH: "/nonexistent-dir-for-jumi-git-abort-test", ARGS_LOG: argsLog },
        signal: new AbortController().signal,
      }).then(
        () => null,
        (caught: unknown) => caught
      );
      expect(err instanceof Error && err.message).toContain("setsid");
      expect(await readFile(argsLog, "utf8").catch(() => "")).toBe("");
    });
  });

  itSetsidForGitAbort(
    "TERM-ignoring child and grandchild are killed, rejects AbortError within grace plus margin",
    async () => {
      await withFakeBins(
        {
          git: fakeBin(
            "git",
            `trap '' TERM
echo $$ >> "$PIDS_LOG"
sleep 60 &
echo $! >> "$PIDS_LOG"
sh -c 'trap "" TERM; echo $$ >> "$PIDS_LOG"; sleep 60 & echo $! >> "$PIDS_LOG"; wait' &
echo $! >> "$PIDS_LOG"
wait`
          ),
        },
        async ({ workdir, argsLog }) => {
          const pidsLog = `${argsLog}.pids`;
          const controller = new AbortController();
          const pending = runGit(["clone", "https://forge.example.test/owner/repo.git"], {
            cwd: workdir,
            env: { PATH: process.env.PATH, ARGS_LOG: argsLog, PIDS_LOG: pidsLog },
            signal: controller.signal,
          });
          const pids = await waitForPids(pidsLog, 4);
          expect(pids.length).toBeGreaterThanOrEqual(4);
          const abortAt = Date.now();
          controller.abort();
          const err = await pending.then(
            () => null,
            (caught: unknown) => caught
          );
          expect(err instanceof Error && err.name).toBe("AbortError");
          expect(Date.now() - abortAt).toBeLessThan(GIT_ABORT_GRACE_MS + 3000);
          expect(await waitForAllGone(pids)).toEqual([]);
        }
      );
    },
    15_000
  );

  itSetsidForGitAbort(
    "helper holding pipes open is killed without waiting for EOF",
    async () => {
      await withFakeBins(
        {
          git: fakeBin(
            "git",
            `echo $$ >> "$PIDS_LOG"
sh -c 'trap "" TERM; echo $$ >> "$PIDS_LOG"; sleep 60' &
echo $! >> "$PIDS_LOG"
trap 'exit 0' TERM
sleep 60`
          ),
        },
        async ({ workdir, argsLog }) => {
          const pidsLog = `${argsLog}.pids`;
          const controller = new AbortController();
          const pending = runGit(["fetch", "origin"], {
            cwd: workdir,
            env: { PATH: process.env.PATH, ARGS_LOG: argsLog, PIDS_LOG: pidsLog },
            signal: controller.signal,
          });
          const pids = await waitForPids(pidsLog, 2);
          expect(pids.length).toBeGreaterThanOrEqual(2);
          const abortAt = Date.now();
          controller.abort();
          const err = await pending.then(
            () => null,
            (caught: unknown) => caught
          );
          expect(err instanceof Error && err.name).toBe("AbortError");
          expect(Date.now() - abortAt).toBeLessThan(GIT_ABORT_GRACE_MS + 3000);
          expect(await waitForAllGone(pids)).toEqual([]);
        }
      );
    },
    15_000
  );

  itSetsidForGitAbort(
    "fake that exits on SIGTERM returns before the grace elapses",
    async () => {
      await withFakeBins(
        { git: fakeBin("git", `echo $$ >> "$PIDS_LOG"\nexec sleep 60`) },
        async ({ workdir, argsLog }) => {
          const pidsLog = `${argsLog}.pids`;
          const controller = new AbortController();
          const pending = runGit(["clone", "https://forge.example.test/owner/repo.git"], {
            cwd: workdir,
            env: { PATH: process.env.PATH, ARGS_LOG: argsLog, PIDS_LOG: pidsLog },
            signal: controller.signal,
          });
          const pids = await waitForPids(pidsLog, 1);
          expect(pids.length).toBeGreaterThanOrEqual(1);
          const abortAt = Date.now();
          controller.abort();
          const err = await pending.then(
            () => null,
            (caught: unknown) => caught
          );
          expect(err instanceof Error && err.name).toBe("AbortError");
          expect(Date.now() - abortAt).toBeLessThan(GIT_ABORT_GRACE_MS);
          expect(await waitForAllGone(pids)).toEqual([]);
        }
      );
    },
    15_000
  );

  itSetsidForGitAbort(
    "signal path still redacts secrets on failure",
    async () => {
      await withFakeBins(
        { git: fakeBin("git", `printf 'fatal: auth %s\\n' "$GIT_AUTH_TOKEN" >&2\nexit 128`) },
        async ({ workdir, argsLog }) => {
          const err = await runGit(["fetch", "origin"], {
            cwd: workdir,
            env: { PATH: process.env.PATH, ARGS_LOG: argsLog, GIT_AUTH_TOKEN: "ghs_secret" },
            signal: new AbortController().signal,
          }).then(
            () => null,
            (caught: unknown) => caught
          );
          expect(err).toBeInstanceOf(Error);
          expect((err as Error).message).toContain("128");
          expect((err as Error).message).not.toContain("ghs_secret");
        }
      );
    },
    15_000
  );
});
