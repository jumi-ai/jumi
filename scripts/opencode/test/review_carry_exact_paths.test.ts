import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgePreset } from "../src/forge_fake.ts";
import { type PiCarryCi, tryPublishPiCarry } from "../src/pi_review_carry.ts";
import type { PullFile, ReviewApi } from "../src/ports.ts";
import { tryCarryReview } from "../src/review_carry.ts";
import { parseExactNameStatusList, parseExactPathList, usablePullFilenames } from "../src/review_carry_paths.ts";
import { type GitRunner, runGit } from "../src/workspace.ts";
import { type ForgePreset, makeReviewApi } from "./fakes/forge.ts";
import { makeBranch, makeComment, makePR, makeRepo } from "./fixtures.ts";
import { git, gitTestEnv } from "./harness/git.ts";

const MARKER = "<!-- jumi-review:o/r#7 -->";
const BOM = "\uFEFF";

function stickyBody(sha: string, prose = "All good.", checkLine = "<!-- jumi-check: success -->"): string {
  return `${MARKER}\n### Jumi review\n\nReviewed commit: \`${sha}\`\n\n${prose}\n\n${checkLine}`;
}

async function withRepo<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "jumi-carry-exact-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function commitAll(dir: string, message: string): string {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

async function initRepo(dir: string): Promise<void> {
  git(process.cwd(), ["init", "-q", dir]);
  git(dir, ["branch", "-M", "main"]);
}

interface SeedOpts {
  prPath?: string;
  mergePath?: string;
  emptyTargetCommit?: boolean;
  targetRenameFrom?: string;
  targetRenameTo?: string;
  invalidTargetFilename?: boolean;
}

async function seedMerge(dir: string, opts: SeedOpts = {}): Promise<{ p1: string; targetTip: string; head: string }> {
  const prPath = opts.prPath ?? "src-pr.ts";
  const mergePath = opts.mergePath ?? prPath;
  await initRepo(dir);
  const baseContent = "line1\nline2\nline3\nline4\nline5\n";
  await writeFile(join(dir, prPath), baseContent);
  if (mergePath !== prPath) await writeFile(join(dir, mergePath), baseContent);
  if (opts.targetRenameFrom) await writeFile(join(dir, opts.targetRenameFrom), "rename base\n");
  await commitAll(dir, "base");
  git(dir, ["checkout", "-qb", "feature"]);
  await writeFile(join(dir, prPath), "line1-pr\nline2\nline3\nline4\nline5\n");
  const p1 = commitAll(dir, "pr change");
  git(dir, ["checkout", "-q", "main"]);
  if (opts.emptyTargetCommit) {
    git(dir, ["commit", "-q", "--allow-empty", "-m", "empty target"]);
  } else if (opts.targetRenameFrom && opts.targetRenameTo) {
    git(dir, ["mv", opts.targetRenameFrom, opts.targetRenameTo]);
    git(dir, ["commit", "-qm", "target rename"]);
  } else if (opts.invalidTargetFilename) {
    const invalidPath = Buffer.concat([
      Buffer.from(`${dir}/`),
      Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74, 0x78, 0x74]),
    ]);
    await writeFile(invalidPath as unknown as string, "invalid name\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "invalid target name"]);
  } else if (mergePath !== prPath) {
    await writeFile(join(dir, mergePath), "line1\nline2\nline3\nline4\nline5-target\n");
    git(dir, ["commit", "-qam", "target change"]);
  } else {
    await writeFile(join(dir, prPath), "line1-pr\nline2\nline3\nline4\nline5-target\n");
    git(dir, ["commit", "-qam", "target change"]);
  }
  const targetTip = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["checkout", "-q", "feature"]);
  git(dir, ["merge", "--no-ff", "-m", "merge main", "main"]);
  const head = git(dir, ["rev-parse", "HEAD"]);
  return { p1, targetTip, head };
}

async function runLegacyCarry(opts: {
  dir: string;
  p1: string;
  head: string;
  pullFilenames: unknown;
  git?: GitRunner;
}): Promise<{ result: unknown; published: string[]; persisted: string[] }> {
  const published: string[] = [];
  const persisted: string[] = [];
  const result = await tryCarryReview({
    settingsEnabled: true,
    comments: [makeComment({ id: 50, body: stickyBody(opts.p1) })],
    reviews: [],
    inlines: [],
    botUsername: "jumi",
    marker: MARKER,
    headSha: opts.head,
    targetBranch: "main",
    pullFilenames: opts.pullFilenames as readonly string[],
    git: opts.git ?? runGit,
    cwd: opts.dir,
    env: gitTestEnv(),
    log: () => undefined,
    reviewLabel: "o/r#7",
    persist: async (markdown) => {
      persisted.push(markdown);
    },
    publish: async (markdown) => {
      published.push(markdown);
      return "posted" as const;
    },
  });
  return { result, published, persisted };
}

async function runPiCarry(opts: {
  preset: ForgePreset;
  dir: string;
  p1: string;
  targetTip: string;
  head: string;
  pullFiles: unknown;
  git?: GitRunner;
  ci?: PiCarryCi;
}): Promise<{
  result: unknown;
  published: string[];
  persisted: string[];
  statuses: Array<{ state?: string; description?: string }>;
}> {
  const published: string[] = [];
  const persisted: string[] = [];
  const statuses: Array<{ state?: string; description?: string }> = [];
  const api = makeReviewApi({
    capabilities: opts.preset.capabilities,
    getPR: async () =>
      makePR({
        head: makeBranch({ sha: opts.head }),
        base: makeBranch({ ref: "main", sha: opts.targetTip }),
      }),
    getRepo: async () => makeRepo({ default_branch: "main" }),
    getPRFiles: async () => opts.pullFiles as PullFile[],
    listIssueComments: async () => [makeComment({ id: 50, body: stickyBody(opts.p1) })],
    listPullReviews: async () => [],
    listPullReviewComments: async () => [],
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
    listCheckRuns: async () => [],
    listActionJobs: async () => [],
    getRepoFile: async () => ({ found: false }),
    createCommitStatus: async (...args) => {
      const status = args[3] as { state?: string; description?: string };
      statuses.push(status);
      return status as never;
    },
    createPullReview: async (...args) => {
      const review = args[3] as { body?: string };
      published.push(review.body ?? "");
      return { id: 1 };
    },
    createIssueComment: async (...args) => {
      const body = args[3] as string;
      published.push(body);
      return makeComment({ id: 1, body });
    },
  }) as unknown as ReviewApi;
  const result = await tryPublishPiCarry({
    api,
    owner: "o",
    repo: "r",
    prNumber: 7,
    headSha: opts.head,
    targetBranch: "main",
    targetTipSha: opts.targetTip,
    pullFiles: opts.pullFiles as PullFile[],
    workspace: opts.dir,
    ci: opts.ci ?? { hasChecks: true, hasFailed: false, hasNoCiNote: false, hasEscalationBypass: false },
    botUsername: "jumi",
    giteaUrl: "https://gitea.example",
    home: opts.dir,
    ...(opts.git ? { git: opts.git } : {}),
    persistMarkdown: async (markdown) => {
      persisted.push(markdown);
    },
    log: () => undefined,
  });
  return { result, published, persisted, statuses };
}

function pullFile(name: string, preset: ForgePreset, overrides: Partial<PullFile> = {}): PullFile {
  return { ...preset.pullFile(name), ...overrides };
}

function expectsCarried(markdowns: readonly string[], p1: string): void {
  const text = markdowns.join("\n");
  expect(text).toContain(p1);
  expect(text.toLowerCase()).toContain("carried");
}

function diffFailureGit(): GitRunner {
  return (async (args, runOpts) => {
    if (args[0] === "diff") throw new Error("injected diff failure");
    return runGit(args, runOpts);
  }) as GitRunner;
}

function malformedNameListGit(raw: string): GitRunner {
  return (async (args, runOpts) => {
    if (args[0] === "diff" && args.includes("--name-only")) return raw;
    return runGit(args, runOpts);
  }) as GitRunner;
}

function malformedStatusGit(raw: string): GitRunner {
  return (async (args, runOpts) => {
    if (args[0] === "diff" && args.includes("--name-status")) return raw;
    return runGit(args, runOpts);
  }) as GitRunner;
}

describe("exact path records through the production Git runner", () => {
  test("round-trips exact path records with and without a signal", async () => {
    await withRepo(async (dir) => {
      await initRepo(dir);
      const names = [" leading.ts", "trailing.ts ", "tab\tname.ts", "line\nbreak.ts", `${BOM}bom.ts`, "café.ts"];
      for (const name of names) await writeFile(join(dir, name), "base\n");
      const base = commitAll(dir, "base");
      for (const name of names) await writeFile(join(dir, name), "changed\n");
      const head = commitAll(dir, "change");
      const env = gitTestEnv();
      const args = ["diff", "--name-only", "-z", base, head];

      for (const run of [
        (argsToRun: string[], exactPaths = false) =>
          runGit(argsToRun, { cwd: dir, env, ...(exactPaths ? { exactPaths: true } : {}) }),
        (argsToRun: string[], exactPaths = false) =>
          runGit(argsToRun, {
            cwd: dir,
            env,
            signal: new AbortController().signal,
            ...(exactPaths ? { exactPaths: true } : {}),
          }),
      ]) {
        const raw = await run(args, true);
        expect(raw.endsWith("\0")).toBe(true);
        const records = raw.slice(0, -1).split("\0");
        expect(new Set(records)).toEqual(new Set(names));
        expect(records).toContain(`${BOM}bom.ts`);
        expect(records).toContain(" leading.ts");
        expect(records).toContain("trailing.ts ");

        expect(await run(["diff", "--name-only", "-z", head, head], true)).toBe("");
      }

      // Ordinary text commands keep the trimmed stdout contract.
      const normal = await runGit(["rev-parse", "HEAD"], { cwd: dir, env });
      expect(normal).toBe(head);
      expect(normal).not.toContain("\n");
      const display = await runGit(["diff", "--name-only", base, head], { cwd: dir, env });
      expect(display).toBe(display.trim());
      expect(display).not.toContain("\0");
    });
  });

  test("rejects undecodable bytes and failed diffs with and without a signal", async () => {
    await withRepo(async (dir) => {
      await initRepo(dir);
      await writeFile(join(dir, "ok.ts"), "base\n");
      const base = commitAll(dir, "base");
      const invalidPath = Buffer.concat([
        Buffer.from(`${dir}/`),
        Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74, 0x78, 0x74]),
      ]);
      await writeFile(invalidPath as unknown as string, "invalid\n");
      const head = commitAll(dir, "invalid name");
      const env = gitTestEnv();
      for (const signal of [undefined, new AbortController().signal]) {
        const exactOpts = signal ? { cwd: dir, env, signal, exactPaths: true } : { cwd: dir, env, exactPaths: true };
        await expect(runGit(["diff", "--name-only", "-z", base, head], exactOpts)).rejects.toThrow(/losslessly/);
        await expect(runGit(["diff", "--name-only", "-z", "no-such-ref", "HEAD"], exactOpts)).rejects.toThrow(
          /failed with exit code/
        );
        // Without the explicit option, ordinary `-z` text callers keep the trimmed, lossy contract.
        const textOpts = signal ? { cwd: dir, env, signal } : { cwd: dir, env };
        const lossy = await runGit(["diff", "--name-only", "-z", base, head], textOpts);
        expect(lossy).toContain("\uFFFD");
      }
    });
  });
});

describe("exact path record parsing", () => {
  test("accepts empty output, significant whitespace and BOM; rejects incomplete or lossy records", () => {
    expect(parseExactPathList("")).toEqual([]);
    expect(parseExactPathList(` ${BOM}a \0b\nc\0`)).toEqual([` ${BOM}a `, "b\nc"]);
    expect(parseExactPathList("a\0b")).toBeUndefined();
    expect(parseExactPathList("\0")).toBeUndefined();
    expect(parseExactPathList("a\0\0")).toBeUndefined();
    expect(parseExactPathList("a\ud800\0")).toBeUndefined();
    expect(parseExactPathList("a\nb\n")).toBeUndefined();

    expect(parseExactNameStatusList("")).toEqual([]);
    expect(parseExactNameStatusList("M\0a b\0R100\0old name\0new name\0")).toEqual([
      { status: "M", paths: ["a b"] },
      { status: "R100", paths: ["old name", "new name"] },
    ]);
    expect(parseExactNameStatusList("M\0a")).toBeUndefined();
    expect(parseExactNameStatusList("M\0")).toBeUndefined();
    expect(parseExactNameStatusList("R100\0old\0")).toBeUndefined();
    expect(parseExactNameStatusList("R100\0old\0\0")).toBeUndefined();
    expect(parseExactNameStatusList("??\0a\0")).toBeUndefined();
    expect(parseExactNameStatusList("M\tname\n")).toBeUndefined();

    expect(usablePullFilenames(undefined)).toBeUndefined();
    expect(usablePullFilenames([])).toBeUndefined();
    expect(usablePullFilenames([" "])).toEqual([" "]);
    expect(usablePullFilenames([undefined])).toBeUndefined();
    expect(usablePullFilenames([""])).toBeUndefined();
    expect(usablePullFilenames(["a\0b"])).toBeUndefined();
    expect(usablePullFilenames(["a\ud800"])).toBeUndefined();
  });
});

const SHARED_PATHS = ["café shared.ts", " leading shared.ts", "trailing shared.ts ", `${BOM}shared.ts`];
const SPACE_DIFFS = [
  [" shared.ts", "shared.ts"],
  ["shared.ts", " shared.ts"],
] as const;

for (const preset of [forgePreset("gitea"), forgePreset("github")]) {
  const suffix = `[${preset.name}]`;

  describe(`legacy carry exact paths ${suffix}`, () => {
    test("shared quoted, whitespace and BOM paths decline carry", async () => {
      for (const path of SHARED_PATHS) {
        await withRepo(async (dir) => {
          const { p1, head } = await seedMerge(dir, { prPath: path, mergePath: path });
          const run = await runLegacyCarry({ dir, p1, head, pullFilenames: [path] });
          expect(run.result).toBeUndefined();
          expect(run.published).toEqual([]);
          expect(run.persisted).toEqual([]);
        });
      }
    });

    test("disjoint quoted names, leading-space differences and an empty merge diff carry", async () => {
      await withRepo(async (dir) => {
        const prPath = "café pr.ts";
        const mergePath = "café target.ts";
        const { p1, head } = await seedMerge(dir, { prPath, mergePath });
        const run = await runLegacyCarry({ dir, p1, head, pullFilenames: [prPath] });
        expect(run.published).toHaveLength(1);
        expectsCarried(run.published, p1);
        expect(run.persisted).toHaveLength(1);
      });

      for (const [prPath, mergePath] of SPACE_DIFFS) {
        await withRepo(async (dir) => {
          const { p1, head } = await seedMerge(dir, { prPath, mergePath });
          const run = await runLegacyCarry({ dir, p1, head, pullFilenames: [prPath] });
          expect(run.published).toHaveLength(1);
          expectsCarried(run.published, p1);
        });
      }

      await withRepo(async (dir) => {
        const { p1, head } = await seedMerge(dir, { prPath: "src-pr.ts", emptyTargetCommit: true });
        const run = await runLegacyCarry({ dir, p1, head, pullFilenames: ["src-pr.ts"] });
        expect(run.published).toHaveLength(1);
        expectsCarried(run.published, p1);
      });
    });

    test("absent, empty, malformed, failed, undecodable or incomplete evidence declines carry", async () => {
      await withRepo(async (dir) => {
        const { p1, head } = await seedMerge(dir, { prPath: "src-pr.ts", mergePath: "target.ts" });
        for (const pullFilenames of [undefined, [], [undefined], [""], ["src-pr.ts\0"], [42]]) {
          const run = await runLegacyCarry({ dir, p1, head, pullFilenames });
          expect(run.result).toBeUndefined();
          expect(run.published).toEqual([]);
        }

        for (const gitRunner of [
          diffFailureGit(),
          malformedNameListGit("target.ts"),
          malformedNameListGit("target.ts\0\0"),
          malformedNameListGit("target.ts\ud800\0"),
        ]) {
          const run = await runLegacyCarry({ dir, p1, head, pullFilenames: ["src-pr.ts"], git: gitRunner });
          expect(run.result).toBeUndefined();
          expect(run.published).toEqual([]);
        }
      });

      await withRepo(async (dir) => {
        const { p1, head } = await seedMerge(dir, { prPath: "src-pr.ts", invalidTargetFilename: true });
        const run = await runLegacyCarry({ dir, p1, head, pullFilenames: ["src-pr.ts"] });
        expect(run.result).toBeUndefined();
        expect(run.published).toEqual([]);
      });
    });

    test("preserves legacy rename detection", async () => {
      await withRepo(async (dir) => {
        const { p1, head } = await seedMerge(dir, {
          prPath: "src-pr.ts",
          mergePath: "unused-target.ts",
          targetRenameFrom: "target-old.ts",
          targetRenameTo: "target-new.ts",
        });
        // With Git rename detection the merge names only the new target path;
        // naming the old path in the PR evidence stays disjoint.
        const run = await runLegacyCarry({
          dir,
          p1,
          head,
          pullFilenames: ["src-pr.ts", "target-old.ts"],
        });
        expect(run.published).toHaveLength(1);
        expectsCarried(run.published, p1);
      });
    });
  });

  describe(`pi carry exact paths ${suffix}`, () => {
    test("shared quoted, whitespace and BOM paths decline carry", async () => {
      for (const path of SHARED_PATHS) {
        await withRepo(async (dir) => {
          const { p1, targetTip, head } = await seedMerge(dir, { prPath: path, mergePath: path });
          const run = await runPiCarry({
            preset,
            dir,
            p1,
            targetTip,
            head,
            pullFiles: [pullFile(path, preset)],
          });
          expect(run.result).toBeUndefined();
          expect(run.published).toEqual([]);
          expect(run.persisted).toEqual([]);
          expect(run.statuses).toEqual([]);
        });
      }
    });

    test("disjoint quoted names, leading-space differences and an empty merge diff carry", async () => {
      await withRepo(async (dir) => {
        const prPath = "café pr.ts";
        const mergePath = "café target.ts";
        const { p1, targetTip, head } = await seedMerge(dir, { prPath, mergePath });
        const run = await runPiCarry({
          preset,
          dir,
          p1,
          targetTip,
          head,
          pullFiles: [pullFile(prPath, preset)],
        });
        expect(run.result).not.toBeUndefined();
        expectsCarried(run.published, p1);
        expect(run.persisted).toHaveLength(1);
      });

      for (const [prPath, mergePath] of SPACE_DIFFS) {
        await withRepo(async (dir) => {
          const { p1, targetTip, head } = await seedMerge(dir, { prPath, mergePath });
          const run = await runPiCarry({
            preset,
            dir,
            p1,
            targetTip,
            head,
            pullFiles: [pullFile(prPath, preset)],
          });
          expect(run.result).not.toBeUndefined();
          expectsCarried(run.published, p1);
        });
      }

      await withRepo(async (dir) => {
        const { p1, targetTip, head } = await seedMerge(dir, { prPath: "src-pr.ts", emptyTargetCommit: true });
        const run = await runPiCarry({
          preset,
          dir,
          p1,
          targetTip,
          head,
          pullFiles: [pullFile("src-pr.ts", preset)],
        });
        expect(run.result).not.toBeUndefined();
        expectsCarried(run.published, p1);
      });
    });

    test("absent, empty, malformed, failed, undecodable or incomplete evidence declines carry", async () => {
      await withRepo(async (dir) => {
        const { p1, targetTip, head } = await seedMerge(dir, { prPath: "src-pr.ts", mergePath: "target.ts" });
        for (const pullFiles of [
          undefined,
          [],
          [{ filename: undefined }],
          [{ filename: "" }],
          [{ filename: "src-pr.ts\0" }],
          [{ filename: 42 }],
          [null],
        ]) {
          const run = await runPiCarry({ preset, dir, p1, targetTip, head, pullFiles });
          expect(run.result).toBeUndefined();
          expect(run.published).toEqual([]);
        }

        for (const gitRunner of [
          diffFailureGit(),
          malformedNameListGit("target.ts"),
          malformedNameListGit("target.ts\0\0"),
          malformedNameListGit("target.ts\ud800\0"),
          malformedStatusGit("M\0"),
          malformedStatusGit("R100\0old\0"),
          malformedStatusGit("??\0target.ts\0"),
        ]) {
          const run = await runPiCarry({
            preset,
            dir,
            p1,
            targetTip,
            head,
            pullFiles: [pullFile("src-pr.ts", preset)],
            git: gitRunner,
          });
          expect(run.result).toBeUndefined();
          expect(run.published).toEqual([]);
          expect(run.persisted).toEqual([]);
        }
      });

      await withRepo(async (dir) => {
        const { p1, targetTip, head } = await seedMerge(dir, { prPath: "src-pr.ts", invalidTargetFilename: true });
        const run = await runPiCarry({
          preset,
          dir,
          p1,
          targetTip,
          head,
          pullFiles: [pullFile("src-pr.ts", preset)],
        });
        expect(run.result).toBeUndefined();
        expect(run.published).toEqual([]);
      });
    });

    test("refuses both PR and merge renames", async () => {
      await withRepo(async (dir) => {
        const { p1, targetTip, head } = await seedMerge(dir, { prPath: "src-pr.ts", mergePath: "target.ts" });
        const run = await runPiCarry({
          preset,
          dir,
          p1,
          targetTip,
          head,
          pullFiles: [
            pullFile("src-pr.ts", preset, {
              status: "renamed",
              previous_filename: "old-pr.ts",
            }),
          ],
        });
        expect(run.result).toBeUndefined();
        expect(run.published).toEqual([]);
      });

      await withRepo(async (dir) => {
        const { p1, targetTip, head } = await seedMerge(dir, {
          prPath: "src-pr.ts",
          mergePath: "unused-target.ts",
          targetRenameFrom: "target-old.ts",
          targetRenameTo: "target-new.ts",
        });
        const run = await runPiCarry({
          preset,
          dir,
          p1,
          targetTip,
          head,
          pullFiles: [pullFile("src-pr.ts", preset)],
        });
        expect(run.result).toBeUndefined();
        expect(run.published).toEqual([]);
      });
    });
  });
}
