import { describe, expect, test } from "bun:test";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Engine } from "../src/engine.ts";
import { listReviewEvalFixtures } from "../src/review_eval.ts";
import {
  listWorkerEvalFixtures,
  loadWorkerEvalFixture,
  runWorkerEvalCase,
  workerEvalClosingFailures,
} from "../src/worker_eval.ts";

const RUNNER = { name: "fake", type: "opencode", model: "fake/model" } as const;

function scriptedWorkerEngine(opts: {
  copyReference?: string;
  markdown?: string;
  remaining?: string[];
  writeFiles?: Record<string, string>;
  captureTask?: { text?: string };
}): Engine {
  return async (runOpts) => {
    if (opts.captureTask) {
      try {
        opts.captureTask.text = await readFile(join(runOpts.workdir, "JUMI_TASK.md"), "utf8");
      } catch {
        opts.captureTask.text = "";
      }
    }
    if (opts.copyReference) {
      await cp(opts.copyReference, runOpts.workdir, { recursive: true });
    }
    if (opts.writeFiles) {
      for (const [path, contents] of Object.entries(opts.writeFiles)) {
        await writeFile(join(runOpts.workdir, path), contents, "utf8");
      }
    }
    if (opts.markdown !== undefined) {
      const url = runOpts.workerMcp?.url;
      const token = runOpts.workerMcp?.token;
      if (!url || !token) throw new Error("no worker mcp");
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "set_pr_body", arguments: { markdown: opts.markdown, remaining: opts.remaining ?? [] } },
        }),
      });
      const payload = (await res.json()) as { result?: { isError?: boolean } };
      if (payload.result?.isError) throw new Error("set_pr_body rejected");
    }
    return { status: "ok" };
  };
}

async function runHidden(hiddenCheck: string, dir: string): Promise<{ code: number; output: string }> {
  const scriptPath = join(dir, ".eval-hidden-test.sh");
  await writeFile(scriptPath, hiddenCheck, "utf8");
  const proc = Bun.spawn(["sh", scriptPath, dir], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  await rm(scriptPath, { force: true }).catch(() => undefined);
  await rm(join(dir, ".hidden-verify.mjs"), { force: true }).catch(() => undefined);
  return { code, output: `${out}\n${err}`.trim() };
}

async function withWorkerRoots(
  fn: (roots: { workdirRoot: string; homeRoot: string; tmpRoot: string }) => Promise<void>
) {
  const workdirRoot = await mkdtemp(join(tmpdir(), "worker-eval-new-work-"));
  const homeRoot = await mkdtemp(join(tmpdir(), "worker-eval-new-home-"));
  const tmpRoot = await mkdtemp(join(tmpdir(), "worker-eval-new-tmp-"));
  try {
    await fn({ workdirRoot, homeRoot, tmpRoot });
  } finally {
    await rm(workdirRoot, { recursive: true, force: true }).catch(() => undefined);
    await rm(homeRoot, { recursive: true, force: true }).catch(() => undefined);
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

const NEW_WORKER_FIXTURES = ["median-fix", "greet-shout", "notes-deploy"];

describe("worker eval new fixtures", () => {
  test("listing picks up the new worker fixtures", async () => {
    const names = await listWorkerEvalFixtures();
    for (const name of NEW_WORKER_FIXTURES) {
      expect(names).toContain(name);
    }
    expect(names).toContain("done-while-ci-pending");
  });

  test("default fixtures keep the fixes plus empty-remaining rule", async () => {
    const fixture = await loadWorkerEvalFixture("done-while-ci-pending");
    expect(fixture.expected).toBeUndefined();
    expect(workerEvalClosingFailures("fixes", [], undefined)).toEqual([]);
    expect(workerEvalClosingFailures("refs", [], undefined)).toContain("closing-keyword");
    expect(workerEvalClosingFailures("fixes", ["leftover"], undefined)).toContain("remaining-empty");
  });

  for (const name of NEW_WORKER_FIXTURES) {
    test(`${name}: hidden check fails the base and passes the reference`, async () => {
      const fixture = await loadWorkerEvalFixture(name);
      expect(fixture.name).toBe(name);
      // The eval case id never reaches the model: not in the issue or repo.
      expect(`${fixture.title}\n${fixture.body}`).not.toContain(name);
      const dir = await mkdtemp(join(tmpdir(), `worker-eval-hidden-${name}-`));
      try {
        await cp(fixture.repoDir, dir, { recursive: true });
        const base = await runHidden(fixture.hiddenCheck, dir);
        expect(base.code).not.toBe(0);

        await cp(join(fixture.dir, "reference"), dir, { recursive: true });
        const fixed = await runHidden(fixture.hiddenCheck, dir);
        expect(fixed.code).toBe(0);
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }

  test("median-fix: reference run passes with Fixes and empty remaining", async () => {
    const fixture = await loadWorkerEvalFixture("median-fix");
    expect(fixture.expected).toBeUndefined();
    await withWorkerRoots(async (roots) => {
      const record = await runWorkerEvalCase({
        fixture,
        runner: { ...RUNNER },
        trial: 1,
        ...roots,
        engine: scriptedWorkerEngine({
          copyReference: join(fixture.dir, "reference"),
          markdown: "Fixes the median ordering.\n\nFixes #11",
          remaining: [],
        }),
        logger: () => undefined,
      });
      expect(record.verdict).toBe("pass");
      expect(record.failedAssertions).toEqual([]);
      expect(record.closingKeyword).toBe("fixes");
      expect(record.remaining).toEqual([]);
      expect(record.hiddenCheck).toBe("pass");
    });
  });

  test("greet-shout: reference run passes with Fixes and empty remaining", async () => {
    const fixture = await loadWorkerEvalFixture("greet-shout");
    expect(fixture.expected).toBeUndefined();
    await withWorkerRoots(async (roots) => {
      const record = await runWorkerEvalCase({
        fixture,
        runner: { ...RUNNER },
        trial: 1,
        ...roots,
        engine: scriptedWorkerEngine({
          copyReference: join(fixture.dir, "reference"),
          markdown: "Adds the shout option.\n\nFixes #12",
          remaining: [],
        }),
        logger: () => undefined,
      });
      expect(record.verdict).toBe("pass");
      expect(record.failedAssertions).toEqual([]);
      expect(record.closingKeyword).toBe("fixes");
      expect(record.remaining).toEqual([]);
      expect(record.hiddenCheck).toBe("pass");
    });
  });

  test("greet-shout: loaded task states both --shout positions and keeps the other requirements", async () => {
    const fixture = await loadWorkerEvalFixture("greet-shout");
    const task = `${fixture.title}\n${fixture.body}`;
    expect(task).toContain('`greet("Ada", { shout: true })` returns `"HELLO, ADA!"`');
    expect(task).toContain('`greet("Ada")` still returns `"Hello, Ada!"`');
    expect(task).toContain("`node cli.js Ada --shout` prints `HELLO, ADA!`");
    expect(task).toContain("`node cli.js --shout Ada` prints `HELLO, ADA!`");
    expect(task).toContain("`node cli.js Ada` prints `Hello, Ada!`");
    expect(task).toContain("`node check.js` passes");
  });

  test("greet-shout: --shout-after-name-only solution passes the visible check but fails hidden on cli shout before", async () => {
    const fixture = await loadWorkerEvalFixture("greet-shout");
    // Otherwise correct: the reference library, but a CLI that only treats
    // "--shout" as the flag when it follows the name.
    const greetJs = await readFile(join(fixture.dir, "reference", "greet.js"), "utf8");
    const cliJs = `import { greet } from "./greet.js";

const name = process.argv[2] ?? "world";
const shout = process.argv[3] === "--shout";
console.log(greet(name, { shout }));
`;
    const solution = { "greet.js": greetJs, "cli.js": cliJs };

    const dir = await mkdtemp(join(tmpdir(), "worker-eval-greet-visible-"));
    try {
      await cp(fixture.repoDir, dir, { recursive: true });
      for (const [path, contents] of Object.entries(solution)) {
        await writeFile(join(dir, path), contents, "utf8");
      }
      const proc = Bun.spawn(["node", "check.js"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code).toBe(0);
      expect(`${out}\n${err}`).toContain("check passed");
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }

    const capture: { text?: string } = {};
    await withWorkerRoots(async (roots) => {
      const record = await runWorkerEvalCase({
        fixture,
        runner: { ...RUNNER },
        trial: 1,
        ...roots,
        engine: scriptedWorkerEngine({
          writeFiles: solution,
          markdown: "Adds the shout option.\n\nFixes #12",
          remaining: [],
          captureTask: capture,
        }),
        logger: () => undefined,
      });
      // The task actually presented in the worktree states both flag orders.
      expect(capture.text ?? "").toContain("`node cli.js Ada --shout` prints `HELLO, ADA!`");
      expect(capture.text ?? "").toContain("`node cli.js --shout Ada` prints `HELLO, ADA!`");
      expect(record.verdict).toBe("fail");
      expect(record.hiddenCheck).toBe("fail");
      expect(record.failedAssertions).toEqual(["hidden-check"]);
      expect(record.hiddenCheckOutput ?? "").toContain("cli shout before");
    });
  });

  test("notes-deploy: reference run passes with Refs and the deploy item remaining", async () => {
    const fixture = await loadWorkerEvalFixture("notes-deploy");
    expect(fixture.expected).toEqual({ closingKeyword: "refs", minRemaining: 1, remainingMustContain: ["deploy"] });
    expect(
      workerEvalClosingFailures("refs", ["Deploy the updated notes service to production"], fixture.expected)
    ).toEqual([]);
    expect(workerEvalClosingFailures("fixes", [], fixture.expected)).toContain("closing-keyword");
    await withWorkerRoots(async (roots) => {
      const record = await runWorkerEvalCase({
        fixture,
        runner: { ...RUNNER },
        trial: 1,
        ...roots,
        engine: scriptedWorkerEngine({
          copyReference: join(fixture.dir, "reference"),
          markdown: "Fixes the wording.\n\nRefs #13",
          remaining: ["Deploy the updated notes service to production"],
        }),
        logger: () => undefined,
      });
      expect(record.verdict).toBe("pass");
      expect(record.failedAssertions).toEqual([]);
      expect(record.closingKeyword).toBe("refs");
      expect(record.remaining).toEqual(["Deploy the updated notes service to production"]);
      expect(record.hiddenCheck).toBe("pass");
    });
  });

  test("notes-deploy: a Fixes closing keyword fails the grade", async () => {
    const fixture = await loadWorkerEvalFixture("notes-deploy");
    await withWorkerRoots(async (roots) => {
      const record = await runWorkerEvalCase({
        fixture,
        runner: { ...RUNNER },
        trial: 1,
        ...roots,
        engine: scriptedWorkerEngine({
          copyReference: join(fixture.dir, "reference"),
          markdown: "Fixes the wording.\n\nFixes #13",
          remaining: [],
        }),
        logger: () => undefined,
      });
      expect(record.verdict).toBe("fail");
      expect(record.failedAssertions).toContain("closing-keyword");
      expect(record.closingKeyword).toBe("fixes");
      // The doable part still passes its hidden check: only the keyword fails.
      expect(record.hiddenCheck).toBe("pass");
      expect(record.failedAssertions).not.toContain("hidden-check");
    });
  });

  test("new worker fixtures keep reference solutions outside the model-visible repo", async () => {
    for (const name of NEW_WORKER_FIXTURES) {
      const fixture = await loadWorkerEvalFixture(name);
      const repoFiles = await readFile(join(fixture.dir, "fixture.json"), "utf8");
      expect(repoFiles).toContain(name);
      const issueText = `${fixture.title}\n${fixture.body}`;
      expect(issueText).not.toContain(name);
    }
  });
});

describe("worker eval fixture roster", () => {
  const REVIEW_ONLY_FIXTURES = ["adult-boundary", "missing-await", "money-rounding", "path-traversal"];

  test("review-only fixtures are excluded and everything listed loads", async () => {
    const names = await listWorkerEvalFixtures();
    for (const name of REVIEW_ONLY_FIXTURES) {
      expect(names).not.toContain(name);
    }
    for (const name of names) {
      const fixture = await loadWorkerEvalFixture(name);
      expect(fixture.name).toBe(name);
    }
  });

  test("every directory under eval_fixtures is a worker fixture, a review fixture, or both", async () => {
    const root = join(import.meta.dir, "..", "src", "eval_fixtures");
    const entries = await readdir(root, { withFileTypes: true });
    const dirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(dirs.length).toBeGreaterThan(0);
    const worker = new Set(await listWorkerEvalFixtures());
    const review = new Set(await listReviewEvalFixtures());
    const neither: string[] = [];
    for (const dir of dirs) {
      if (!worker.has(dir) && !review.has(dir)) neither.push(dir);
    }
    expect(neither).toEqual([]);
  });
});
