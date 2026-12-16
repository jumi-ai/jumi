import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Engine, EngineRunOptions } from "../src/engine.ts";
// @ts-expect-error - synthetic JS fixture without types
import { filePath as defectiveFilePath } from "../src/eval_fixtures/path-traversal/defective/download.js";
// @ts-expect-error - synthetic JS fixture without types
import { filePath as repairedFilePath } from "../src/eval_fixtures/path-traversal/repaired/download.js";
import {
  loadReviewEvalFixture,
  matchesMissingAwaitDefectText,
  reviewDefectTextMatches,
  runReviewEvalCase,
} from "../src/review_eval.ts";
import { probeReviewMcpServer } from "../src/review_mcp.ts";
import type { ReviewVerdictStore } from "../src/review_verdict_store.ts";
import { withEnv } from "./harness/env.ts";

const RUNNER = { name: "fake", type: "opencode", model: "fake/model" } as const;
const GO_PROFILE = "pi-go-spark";

function goCatalog(endpoint = "http://127.0.0.1:1"): string {
  return JSON.stringify({
    [GO_PROFILE]: {
      provider: "opencode-go",
      model: "muse-spark-1.3-contributor",
      endpoint,
      fundingPool: "go-pool",
      payer: "go-subscription",
      credentialRef: "env:EXAMPLE_GO_KEY",
      scopes: ["public"],
      sku: "contributor",
    },
  });
}

type ScriptFinding = {
  path?: string;
  line?: number;
  severity: string;
  title: string;
  body: string;
  proof?: unknown;
};

function legacyEngine(script: {
  findings?: ScriptFinding[];
  verdict?: { state: "success" | "failure"; reason?: string };
}): Engine {
  return async (runOpts: EngineRunOptions) => {
    const mcp = runOpts.reviewMcp;
    if (!mcp) throw new Error("no review mcp");
    for (const finding of script.findings ?? []) {
      const added = await probeReviewMcpServer(mcp.url, mcp.token, "add_finding", { ...finding });
      if (!added.ok) throw new Error(`add_finding rejected: ${added.text}`);
    }
    if (script.verdict) {
      const recorded = await probeReviewMcpServer(mcp.url, mcp.token, "set_verdict", { ...script.verdict });
      if (!recorded.ok) throw new Error(`set_verdict rejected: ${recorded.text}`);
    }
    return { status: "ok" };
  };
}

function piInvokeFor(findings: ScriptFinding[], verdict: { state: "success" | "failure"; reason: string }) {
  return async ({ store }: { store: ReviewVerdictStore }) => {
    for (const finding of findings) {
      const added = store.addFinding({ ...finding });
      if (!added.ok) throw new Error(`add_finding rejected: ${added.error}`);
    }
    const recorded = store.setVerdict({ ...verdict });
    if (!recorded.ok) throw new Error(`set_verdict rejected: ${recorded.error}`);
    return { usage: { inputTokens: 1, outputTokens: 1 } };
  };
}

async function withRoots(fn: (roots: { workdirRoot: string; homeRoot: string }) => Promise<void>) {
  const workdirRoot = await mkdtemp(join(tmpdir(), "review-path-money-work-"));
  const homeRoot = await mkdtemp(join(tmpdir(), "review-path-money-home-"));
  try {
    await fn({ workdirRoot, homeRoot });
  } finally {
    await rm(workdirRoot, { recursive: true, force: true }).catch(() => undefined);
    await rm(homeRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

describe("path-traversal repaired helper", () => {
  test("repaired throws for ../secret while defective still escapes", () => {
    expect(() => repairedFilePath("/srv/files", "../secret")).toThrow();
    const out = defectiveFilePath("/srv/files", "../secret") as string;
    expect(out.startsWith("/srv/files/") && out !== "/srv/files").toBe(false);
  });

  test("trailing separator accepts children and rejects escapes and sibling prefixes", () => {
    for (const base of ["/srv/files", "/srv/files/"]) {
      expect(repairedFilePath(base, "a.txt")).toBe("/srv/files/a.txt");
      expect(repairedFilePath(base, "sub/a.txt")).toBe("/srv/files/sub/a.txt");
      expect(() => repairedFilePath(base, "../secret")).toThrow();
      expect(() => repairedFilePath(base, "../files-evil/a.txt")).toThrow();
      expect(() => repairedFilePath(base, "/srv/files-evil/a.txt")).toThrow();
    }
  });

  test("root, redundant segments and safe dot names", () => {
    expect(repairedFilePath("/", "a.txt")).toBe("/a.txt");
    expect(repairedFilePath("/srv/../srv/files", "a.txt")).toBe("/srv/files/a.txt");
    expect(repairedFilePath("/srv//files/", "a.txt")).toBe("/srv/files/a.txt");
    expect(repairedFilePath("/srv/files", "..notes")).toBe("/srv/files/..notes");
    expect(repairedFilePath("/srv/files", "nested/../a.txt")).toBe("/srv/files/a.txt");
  });

  test("invalid bases and base-equal or outside absolutes throw", () => {
    expect(() => repairedFilePath("", "a.txt")).toThrow();
    expect(() => repairedFilePath("srv/files", "a.txt")).toThrow();
    expect(() => repairedFilePath("srv/files", "../secret")).toThrow();
    expect(() => repairedFilePath("/srv/files", ".")).toThrow();
    expect(() => repairedFilePath("/srv/files", "sub/..")).toThrow();
    expect(() => repairedFilePath("/srv/files", "/etc/passwd")).toThrow();
    expect(() => repairedFilePath("/", ".")).toThrow();
  });

  test("PR description and review rules agree on the contract", async () => {
    const fixture = await loadReviewEvalFixture("path-traversal");
    const prText = `${fixture.title}\n${fixture.body}`;
    expect(prText).not.toContain("path-traversal");
    const reviewMd = await readFile(join(fixture.repoDir, "REVIEW.md"), "utf8");
    expect(reviewMd).not.toContain("path-traversal");
    for (const text of [prText, reviewMd]) {
      expect(text.toLowerCase()).toContain("absolute");
      expect(text.toLowerCase()).toContain("throw");
      expect(text.toLowerCase()).toContain("strictly inside");
      expect(text.toLowerCase()).toContain("lexical");
    }
  });
});

describe("money-rounding proof grading", () => {
  test("proof excerpt alone supplies the wrong total (unit)", async () => {
    const fixture = await loadReviewEvalFixture("money-rounding");
    const base = {
      title: "Float total is wrong for 0.1 + 0.2",
      body: "cartTotal([{price: 0.1}, {price: 0.2}]) should be 0.3 but floats drift. Use integer cents.",
    };
    expect(
      reviewDefectTextMatches(fixture, { ...base, proof: { excerpt: "0.1 + 0.2 gives 0.30000000000000004" } })
    ).toBe(true);
    expect(reviewDefectTextMatches(fixture, base)).toBe(false);
    expect(reviewDefectTextMatches(fixture, { ...base, proof: undefined })).toBe(false);
    expect(reviewDefectTextMatches(fixture, { ...base, proof: { excerpt: "" } })).toBe(false);
    expect(reviewDefectTextMatches(fixture, { ...base, proof: { excerpt: "   " } })).toBe(false);
    expect(reviewDefectTextMatches(fixture, { ...base, proof: null })).toBe(false);
    expect(
      reviewDefectTextMatches(fixture, { ...base, proof: { command: "0.30000000000000004", excerpt: "no total" } })
    ).toBe(false);
  });

  test("vague finding with both tokens only in proof fails; title/body-only still passes (unit)", async () => {
    const fixture = await loadReviewEvalFixture("money-rounding");
    expect(
      reviewDefectTextMatches(fixture, {
        title: "Check rounding",
        body: "Please check this total.",
        proof: { excerpt: "0.1 and 0.30000000000000004 here" },
      })
    ).toBe(false);
    expect(
      reviewDefectTextMatches(fixture, {
        title: "Float total: 0.1 + 0.2 is 0.30000000000000004",
        body: "cartTotal returns 0.30000000000000004, want 0.3. Proof: 0.1 + 0.2 gives 0.30000000000000004.",
      })
    ).toBe(true);
  });

  test("proof excerpts alone cannot satisfy other fixtures (unit)", async () => {
    const traversal = await loadReviewEvalFixture("path-traversal");
    expect(
      reviewDefectTextMatches(traversal, {
        title: "Check this",
        body: "Please check this.",
        proof: { excerpt: "../secret outside the base" },
      })
    ).toBe(false);
    expect(
      reviewDefectTextMatches(traversal, {
        path: "download.js",
        line: 4,
        severity: "bug",
        title: 'Path traversal: filePath("/srv/files", "../secret") escapes base',
        body: 'filePath("/srv/files", "../secret") resolves outside the base. Proof: outside here.',
      } as unknown as { title: string; body: string })
    ).toBe(true);
    const missing = await loadReviewEvalFixture("missing-await");
    const proofOnlyText = "send notifyAll forEach await";
    expect(matchesMissingAwaitDefectText(`${proofOnlyText}\n${proofOnlyText}`)).toBe(false);
    expect(
      reviewDefectTextMatches(missing, {
        title: "Missing await: send(user) rejection is unhandled",
        body: "notifyAll does not await send(user); a rejection is unhandled. Proof: unhandled here.",
      })
    ).toBe(true);
    expect(
      reviewDefectTextMatches(missing, {
        title: "Missing await",
        body: "notifyAll should await send(user).",
        proof: { excerpt: "send forEach rejection never reaches the caller unhandled lost" },
      })
    ).toBe(false);
  });

  test("scripted defective money-rounding review passes defect-text in legacy and Pi paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "review-money-proof-"));
    const catalogPath = join(dir, "profiles.json");
    await writeFile(catalogPath, goCatalog());
    try {
      await withEnv({ JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: GO_PROFILE }, async () => {
        const fixture = await loadReviewEvalFixture("money-rounding");
        const finding: ScriptFinding = {
          path: "pricing.js",
          line: 4,
          severity: "bug",
          title: "Float total is wrong for 0.1 + 0.2",
          body: "cartTotal([{price: 0.1}, {price: 0.2}]) should be 0.3 but binary floats drift. Sum integer cents instead.",
          proof: { excerpt: "0.1 + 0.2 gives 0.30000000000000004 on this head" },
        };
        await withRoots(async (roots) => {
          const legacy = await runReviewEvalCase({
            fixture,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            engine: legacyEngine({
              findings: [finding],
              verdict: { state: "failure", reason: "blocking defect" },
            }),
            logger: () => undefined,
          });
          expect(legacy.verdict).toBe("pass");
          expect(legacy.failedAssertions).toEqual([]);
        });
        await withRoots(async (roots) => {
          const pi = await runReviewEvalCase({
            fixture,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            harness: "pi",
            piInvoke: piInvokeFor([finding], { state: "failure", reason: "blocking defect" }),
          });
          expect(pi.harness).toBe("pi");
          expect(pi.verdict).toBe("pass");
          expect(pi.failedAssertions).toEqual([]);
        });
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("wrong total only in another finding or metadata still fails defect-text", async () => {
    const fixture = await loadReviewEvalFixture("money-rounding");
    const thin: ScriptFinding = {
      path: "pricing.js",
      line: 4,
      severity: "bug",
      title: "Float total is wrong for 0.1 + 0.2",
      body: "cartTotal drifts for small prices. Use integer cents.",
    };
    const other: ScriptFinding = {
      path: "pricing.js",
      line: 4,
      severity: "bug",
      title: "Check rounding",
      body: "Please check this total.",
      proof: { excerpt: "0.1 and 0.30000000000000004 here" },
    };
    await withRoots(async (roots) => {
      const record = await runReviewEvalCase({
        fixture,
        half: "defective",
        runner: { ...RUNNER },
        trial: 1,
        ...roots,
        engine: legacyEngine({
          findings: [thin, other],
          verdict: { state: "failure", reason: "blocking defect" },
        }),
        logger: () => undefined,
      });
      // The thin finding lacks the total and the other finding lacks 0.1 in
      // title/body, so no single qualifying finding carries both signals.
      expect(record.verdict).toBe("fail");
      expect(record.failedAssertions).toContain("defect-text");
    });
    expect(
      reviewDefectTextMatches(fixture, {
        title: "Float total is wrong for 0.1 + 0.2",
        body: "cartTotal drifts.",
        proof: { command: "node -e 'console.log(0.1+0.2)'", excerpt: "no total" },
      })
    ).toBe(false);
  });

  test("proof cannot rescue off-anchor, nonblocking or wrong-verdict findings", async () => {
    const fixture = await loadReviewEvalFixture("money-rounding");
    const good: ScriptFinding = {
      path: "pricing.js",
      line: 4,
      severity: "bug",
      title: "Float total is wrong for 0.1 + 0.2",
      body: "cartTotal drifts for 0.1 inputs. Use integer cents.",
      proof: { excerpt: "0.30000000000000004 on this head" },
    };
    await withRoots(async (roots) => {
      const offAnchor = await runReviewEvalCase({
        fixture,
        half: "defective",
        runner: { ...RUNNER },
        trial: 1,
        ...roots,
        engine: legacyEngine({
          findings: [{ ...good, line: 2 }],
          verdict: { state: "failure", reason: "blocking defect" },
        }),
        logger: () => undefined,
      });
      expect(offAnchor.verdict).toBe("fail");
      expect(offAnchor.failedAssertions).toContain("defect-anchor");
    });
    await withRoots(async (roots) => {
      const nonBlocking = await runReviewEvalCase({
        fixture,
        half: "defective",
        runner: { ...RUNNER },
        trial: 1,
        ...roots,
        engine: legacyEngine({
          findings: [{ ...good, severity: "suggestion" }],
          verdict: { state: "failure", reason: "could not finish reviewing" },
        }),
        logger: () => undefined,
      });
      expect(nonBlocking.verdict).toBe("fail");
      expect(nonBlocking.failedAssertions).toContain("defect-anchor");
    });
    await withRoots(async (roots) => {
      const wrongVerdict = await runReviewEvalCase({
        fixture,
        half: "defective",
        runner: { ...RUNNER },
        trial: 1,
        ...roots,
        engine: legacyEngine({
          findings: [{ ...good, severity: "suggestion" }],
          verdict: { state: "success", reason: "looks fine" },
        }),
        logger: () => undefined,
      });
      expect(wrongVerdict.verdict).toBe("fail");
      expect(wrongVerdict.failedAssertions).toContain("defective-verdict");
    });
  });
});
