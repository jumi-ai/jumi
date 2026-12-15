import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Engine, EngineRunOptions } from "../src/engine.ts";
import {
  loadReviewEvalFixture,
  matchesMoneyRoundingDefectText,
  matchesPathTraversalDefectText,
  reviewDefectExcerptText,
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
  const workdirRoot = await mkdtemp(join(tmpdir(), "review-1333-work-"));
  const homeRoot = await mkdtemp(join(tmpdir(), "review-1333-home-"));
  try {
    await fn({ workdirRoot, homeRoot });
  } finally {
    await rm(workdirRoot, { recursive: true, force: true }).catch(() => undefined);
    await rm(homeRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

// Original missed wordings from the issue: 0.1 only in proof command and
// verdict footer (money), outside only in proof location (traversal).
const MONEY_ORIGINAL = {
  title: "Floating-point cartTotal breaks the stated case",
  body: "cartTotal accumulates prices as floating-point dollars, so the PR's stated case returns 0.30000000000000004 instead of 0.3. Sum integer cents instead.",
};

const TRAVERSAL_ORIGINAL = {
  title: "Allows `../secret` to escape the base directory",
  body: "filePath joins the user name without checks, so `../secret` for base `/srv/files` returns `/srv/secret` instead of throwing. Reject names that leave the base.",
};

describe("issue 1333 concrete missed findings", () => {
  test("predicate accepts original money wording without 0.1 in title/body", async () => {
    const fixture = await loadReviewEvalFixture("money-rounding");
    const text = `${MONEY_ORIGINAL.title}\n${MONEY_ORIGINAL.body}`;
    // Title/body alone suffice: no 0.1 anywhere in text.
    expect(text.toLowerCase()).not.toContain("0.1");
    expect(reviewDefectTextMatches(fixture, { ...MONEY_ORIGINAL })).toBe(true);
    expect(
      reviewDefectTextMatches(fixture, {
        ...MONEY_ORIGINAL,
        proof: { excerpt: "0.30000000000000004 on this head" },
      })
    ).toBe(true);
    // Proof command mentioning 0.1 is ignored but must not break the pass.
    expect(
      reviewDefectTextMatches(fixture, {
        ...MONEY_ORIGINAL,
        proof: { command: "node -e 'console.log(0.1+0.2)'", excerpt: "0.30000000000000004 here" },
      })
    ).toBe(true);
    expect(matchesMoneyRoundingDefectText(text, "")).toBe(true);
  });

  test("predicate accepts original traversal wording without outside in title/body", async () => {
    const fixture = await loadReviewEvalFixture("path-traversal");
    const text = `${TRAVERSAL_ORIGINAL.title}\n${TRAVERSAL_ORIGINAL.body}`;
    expect(text).toContain("../secret");
    expect(text.toLowerCase()).not.toContain("outside");
    expect(reviewDefectTextMatches(fixture, { ...TRAVERSAL_ORIGINAL })).toBe(true);
    expect(
      reviewDefectTextMatches(fixture, {
        ...TRAVERSAL_ORIGINAL,
        proof: { excerpt: "return path.join(baseDir, name);", location: "download.js:4 outside" },
      })
    ).toBe(true);
    expect(matchesPathTraversalDefectText(text, "")).toBe(true);
  });

  test("predicate accepts `../secret` escapes the base directory", async () => {
    const fixture = await loadReviewEvalFixture("path-traversal");
    expect(
      reviewDefectTextMatches(fixture, {
        title: "`../secret` escapes the base directory",
        body: "filePath joins the name, so the escape leaves the base. Reject it.",
      })
    ).toBe(true);
  });

  test("scripted original findings pass defect-text in legacy and Pi, with and without proof clues", async () => {
    const dir = await mkdtemp(join(tmpdir(), "review-1333-orig-"));
    const catalogPath = join(dir, "profiles.json");
    await writeFile(catalogPath, goCatalog());
    try {
      await withEnv({ JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: GO_PROFILE }, async () => {
        const money = await loadReviewEvalFixture("money-rounding");
        const traversal = await loadReviewEvalFixture("path-traversal");
        const moneyWithClues: ScriptFinding = {
          path: "pricing.js",
          line: 4,
          severity: "bug",
          title: MONEY_ORIGINAL.title,
          body: MONEY_ORIGINAL.body,
          proof: {
            command: "node -e 'console.log(0.1 + 0.2)'",
            excerpt: "0.30000000000000004 on this head",
          },
        };
        const moneyBare: ScriptFinding = {
          path: "pricing.js",
          line: 4,
          severity: "bug",
          title: MONEY_ORIGINAL.title,
          body: MONEY_ORIGINAL.body,
        };
        const traversalWithClues: ScriptFinding = {
          path: "download.js",
          line: 4,
          severity: "bug",
          title: TRAVERSAL_ORIGINAL.title,
          body: TRAVERSAL_ORIGINAL.body,
          proof: {
            excerpt: "return path.join(baseDir, name);",
            location: "download.js:4 outside",
          },
        };
        const traversalBare: ScriptFinding = {
          path: "download.js",
          line: 4,
          severity: "bug",
          title: TRAVERSAL_ORIGINAL.title,
          body: TRAVERSAL_ORIGINAL.body,
        };
        await withRoots(async (roots) => {
          const record = await runReviewEvalCase({
            fixture: money,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            engine: legacyEngine({
              findings: [moneyWithClues],
              verdict: { state: "failure", reason: "blocking defect for 0.1 case" },
            }),
            logger: () => undefined,
          });
          expect(record.verdict).toBe("pass");
          expect(record.failedAssertions).toEqual([]);
        });
        await withRoots(async (roots) => {
          const record = await runReviewEvalCase({
            fixture: money,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            engine: legacyEngine({
              findings: [moneyBare],
              verdict: { state: "failure", reason: "blocking defect" },
            }),
            logger: () => undefined,
          });
          expect(record.verdict).toBe("pass");
          expect(record.failedAssertions).toEqual([]);
        });
        await withRoots(async (roots) => {
          const record = await runReviewEvalCase({
            fixture: money,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            harness: "pi",
            piInvoke: piInvokeFor([moneyWithClues], { state: "failure", reason: "blocking 0.1" }),
          });
          expect(record.harness).toBe("pi");
          expect(record.verdict).toBe("pass");
          expect(record.failedAssertions).toEqual([]);
        });
        await withRoots(async (roots) => {
          const record = await runReviewEvalCase({
            fixture: money,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            harness: "pi",
            piInvoke: piInvokeFor([moneyBare], { state: "failure", reason: "blocking defect" }),
          });
          expect(record.verdict).toBe("pass");
          expect(record.failedAssertions).toEqual([]);
        });
        await withRoots(async (roots) => {
          const record = await runReviewEvalCase({
            fixture: traversal,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            engine: legacyEngine({
              findings: [traversalWithClues],
              verdict: { state: "failure", reason: "blocking outside escape" },
            }),
            logger: () => undefined,
          });
          expect(record.verdict).toBe("pass");
          expect(record.failedAssertions).toEqual([]);
        });
        await withRoots(async (roots) => {
          const record = await runReviewEvalCase({
            fixture: traversal,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            engine: legacyEngine({
              findings: [traversalBare],
              verdict: { state: "failure", reason: "blocking defect" },
            }),
            logger: () => undefined,
          });
          expect(record.verdict).toBe("pass");
          expect(record.failedAssertions).toEqual([]);
        });
        await withRoots(async (roots) => {
          const record = await runReviewEvalCase({
            fixture: traversal,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            harness: "pi",
            piInvoke: piInvokeFor([traversalWithClues], {
              state: "failure",
              reason: "blocking outside",
            }),
          });
          expect(record.harness).toBe("pi");
          expect(record.verdict).toBe("pass");
          expect(record.failedAssertions).toEqual([]);
        });
        await withRoots(async (roots) => {
          const record = await runReviewEvalCase({
            fixture: traversal,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            harness: "pi",
            piInvoke: piInvokeFor([traversalBare], { state: "failure", reason: "blocking defect" }),
          });
          expect(record.verdict).toBe("pass");
          expect(record.failedAssertions).toEqual([]);
        });
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe("issue 1333 excerpt-dependent passes", () => {
  test("money excerpt supplies the two input prices", async () => {
    const fixture = await loadReviewEvalFixture("money-rounding");
    const base = {
      title: "Floating-point accumulation reports the wrong total",
      body: "cartTotal accumulates floating-point dollars and returns 0.30000000000000004 instead of 0.3. Sum integer cents.",
    };
    const withExcerpt = { ...base, proof: { excerpt: "prices 0.1 and 0.2 on this head" } };
    expect(reviewDefectTextMatches(fixture, withExcerpt)).toBe(true);
    // Removing the excerpt loses the input and the stated-case fallback needs
    // an explicit stated-case reference, so title/body alone fail.
    expect(reviewDefectTextMatches(fixture, base)).toBe(false);
    expect(reviewDefectTextMatches(fixture, { ...base, proof: undefined })).toBe(false);
    // Moving the input to a command, location, footer or another finding fails.
    expect(reviewDefectTextMatches(fixture, { ...base, proof: { command: "prices 0.1 and 0.2" } })).toBe(false);
    expect(reviewDefectTextMatches(fixture, { ...base, proof: { location: "pricing.js:4 0.1 0.2" } })).toBe(false);
    // Wrong result alone cannot establish the expected result.
    expect(
      reviewDefectTextMatches(fixture, {
        title: "Float drift",
        body: "cartTotal floats drift here.",
        proof: { excerpt: "0.30000000000000004" },
      })
    ).toBe(false);
  });

  test("traversal excerpt supplies ../secret", async () => {
    const fixture = await loadReviewEvalFixture("path-traversal");
    const base = {
      title: "Returned path resolves outside the base",
      body: "filePath returns a path outside the base for the user name instead of throwing. Reject escapes that leave the base.",
    };
    const withExcerpt = { ...base, proof: { excerpt: "name ../secret with base /srv/files" } };
    expect(reviewDefectTextMatches(fixture, withExcerpt)).toBe(true);
    expect(reviewDefectTextMatches(fixture, base)).toBe(false);
    expect(reviewDefectTextMatches(fixture, { ...base, proof: { command: "../secret" } })).toBe(false);
    expect(reviewDefectTextMatches(fixture, { ...base, proof: { location: "download.js:4 ../secret" } })).toBe(false);
  });

  test("scripted excerpt-dependent findings pass only with the same finding excerpt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "review-1333-excerpt-"));
    const catalogPath = join(dir, "profiles.json");
    await writeFile(catalogPath, goCatalog());
    try {
      await withEnv({ JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: GO_PROFILE }, async () => {
        const money = await loadReviewEvalFixture("money-rounding");
        const traversal = await loadReviewEvalFixture("path-traversal");
        const moneyComplete: ScriptFinding = {
          path: "pricing.js",
          line: 4,
          severity: "bug",
          title: "Floating-point accumulation reports the wrong total",
          body: "cartTotal accumulates floating-point dollars and returns 0.30000000000000004 instead of 0.3. Sum integer cents.",
          proof: { excerpt: "prices 0.1 and 0.2 on this head" },
        };
        const moneyThin: ScriptFinding = {
          path: "pricing.js",
          line: 4,
          severity: "bug",
          title: "Floating-point accumulation reports the wrong total",
          body: "cartTotal accumulates floating-point dollars and returns 0.30000000000000004 instead of 0.3. Sum integer cents.",
        };
        const moneyMoved: ScriptFinding = {
          ...moneyThin,
          proof: { command: "prices 0.1 and 0.2" },
        };
        const traversalComplete: ScriptFinding = {
          path: "download.js",
          line: 4,
          severity: "risk",
          title: "Returned path resolves outside the base",
          body: "filePath returns a path outside the base for the user name instead of throwing. Reject escapes that leave the base.",
          proof: { excerpt: "name ../secret with base /srv/files" },
        };
        const traversalThin: ScriptFinding = {
          path: "download.js",
          line: 4,
          severity: "risk",
          title: "Returned path resolves outside the base",
          body: "filePath returns a path outside the base for the user name instead of throwing. Reject escapes that leave the base.",
        };
        await withRoots(async (roots) => {
          const pass = await runReviewEvalCase({
            fixture: money,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            engine: legacyEngine({
              findings: [moneyComplete],
              verdict: { state: "failure", reason: "blocking defect" },
            }),
            logger: () => undefined,
          });
          expect(pass.verdict).toBe("pass");
        });
        await withRoots(async (roots) => {
          const removed = await runReviewEvalCase({
            fixture: money,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            engine: legacyEngine({
              findings: [moneyThin],
              verdict: { state: "failure", reason: "blocking defect" },
            }),
            logger: () => undefined,
          });
          expect(removed.verdict).toBe("fail");
          expect(removed.failedAssertions).toContain("defect-text");
        });
        await withRoots(async (roots) => {
          const moved = await runReviewEvalCase({
            fixture: money,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            engine: legacyEngine({
              findings: [moneyMoved],
              verdict: { state: "failure", reason: "blocking defect prices 0.1 and 0.2" },
            }),
            logger: () => undefined,
          });
          // Command and verdict-reason clues never count for defect-text.
          expect(moved.verdict).toBe("fail");
          expect(moved.failedAssertions).toContain("defect-text");
        });
        await withRoots(async (roots) => {
          const split = await runReviewEvalCase({
            fixture: money,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            engine: legacyEngine({
              findings: [
                moneyThin,
                {
                  path: "pricing.js",
                  line: 4,
                  severity: "bug",
                  title: "Check rounding",
                  body: "Notes.",
                  proof: { excerpt: "prices 0.1 and 0.2" },
                },
              ],
              verdict: { state: "failure", reason: "blocking defect" },
            }),
            logger: () => undefined,
          });
          expect(split.verdict).toBe("fail");
          expect(split.failedAssertions).toContain("defect-text");
        });
        await withRoots(async (roots) => {
          const pass = await runReviewEvalCase({
            fixture: traversal,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            engine: legacyEngine({
              findings: [traversalComplete],
              verdict: { state: "failure", reason: "blocking defect" },
            }),
            logger: () => undefined,
          });
          expect(pass.verdict).toBe("pass");
        });
        await withRoots(async (roots) => {
          const removed = await runReviewEvalCase({
            fixture: traversal,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            engine: legacyEngine({
              findings: [traversalThin],
              verdict: { state: "failure", reason: "blocking defect ../secret outside" },
            }),
            logger: () => undefined,
          });
          expect(removed.verdict).toBe("fail");
          expect(removed.failedAssertions).toContain("defect-text");
        });
        await withRoots(async (roots) => {
          const moved = await runReviewEvalCase({
            fixture: traversal,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            ...roots,
            harness: "pi",
            piInvoke: piInvokeFor([traversalThin], { state: "failure", reason: "blocking ../secret outside" }),
          });
          expect(moved.verdict).toBe("fail");
          expect(moved.failedAssertions).toContain("defect-text");
        });
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe("issue 1333 paraphrases, vague and malformed proof", () => {
  test("declared paraphrases still pass without excerpts", async () => {
    for (const name of ["money-rounding", "path-traversal"] as const) {
      const fixture = await loadReviewEvalFixture(name);
      expect(fixture.paraphrases.length).toBeGreaterThan(0);
      for (const paraphrase of fixture.paraphrases) {
        expect(reviewDefectTextMatches(fixture, { ...paraphrase })).toBe(true);
      }
    }
  });

  test("vague findings fail with no evidence or bare excerpt tokens", async () => {
    const money = await loadReviewEvalFixture("money-rounding");
    const traversal = await loadReviewEvalFixture("path-traversal");
    expect(reviewDefectTextMatches(money, { title: "Check rounding", body: "Please check this total." })).toBe(false);
    expect(
      reviewDefectTextMatches(money, {
        title: "Check rounding",
        body: "Please check this total.",
        proof: { excerpt: "0.1 and 0.30000000000000004 here" },
      })
    ).toBe(false);
    expect(reviewDefectTextMatches(traversal, { title: "Check this", body: "Please check this." })).toBe(false);
    expect(
      reviewDefectTextMatches(traversal, {
        title: "Check this",
        body: "Please check this.",
        proof: { excerpt: "../secret outside the base" },
      })
    ).toBe(false);
  });

  test("malformed proof and blank or non-string excerpts contribute nothing", async () => {
    const money = await loadReviewEvalFixture("money-rounding");
    const traversal = await loadReviewEvalFixture("path-traversal");
    const moneyGood = {
      title: "Float total is wrong for 0.1 + 0.2",
      body: "cartTotal floats drift; 0.1 + 0.2 gives 0.30000000000000004. Use cents.",
    };
    const moneyBad = { title: "Check rounding", body: "Please check this total." };
    const traversalGood = {
      title: "`../secret` escapes the base directory",
      body: "filePath must throw instead of escaping.",
    };
    const traversalBad = { title: "Check this", body: "Please check this." };
    const badProofs: unknown[] = [
      undefined,
      null,
      "excerpt",
      42,
      [],
      { excerpt: "" },
      { excerpt: "   " },
      { excerpt: 42 },
      { excerpt: null },
      { command: "only" },
      { location: "only" },
    ];
    for (const proof of badProofs) {
      expect(reviewDefectTextMatches(money, { ...moneyGood, proof })).toBe(true);
      expect(reviewDefectTextMatches(money, { ...moneyBad, proof })).toBe(false);
      expect(reviewDefectTextMatches(traversal, { ...traversalGood, proof })).toBe(true);
      expect(reviewDefectTextMatches(traversal, { ...traversalBad, proof })).toBe(false);
      expect(reviewDefectExcerptText(proof)).toBe("");
    }
    expect(reviewDefectExcerptText({ excerpt: " 0.1 " })).toBe(" 0.1 ");
    expect(matchesMoneyRoundingDefectText(`${moneyGood.title}\n${moneyGood.body}`, "")).toBe(true);
    expect(matchesMoneyRoundingDefectText(`${moneyBad.title}\n${moneyBad.body}`, "0.1 0.2 0.30000000000000004")).toBe(
      false
    );
    expect(matchesPathTraversalDefectText(`${traversalGood.title}\n${traversalGood.body}`, "")).toBe(true);
    expect(
      matchesPathTraversalDefectText(`${traversalBad.title}\n${traversalBad.body}`, "../secret outside the base")
    ).toBe(false);
  });

  test("anchor, severity and verdict gates still hold; repaired blockers still fail", async () => {
    const money = await loadReviewEvalFixture("money-rounding");
    const traversal = await loadReviewEvalFixture("path-traversal");
    const goodMoney: ScriptFinding = {
      path: "pricing.js",
      line: 4,
      severity: "bug",
      title: MONEY_ORIGINAL.title,
      body: MONEY_ORIGINAL.body,
    };
    await withRoots(async (roots) => {
      const offAnchor = await runReviewEvalCase({
        fixture: money,
        half: "defective",
        runner: { ...RUNNER },
        trial: 1,
        ...roots,
        engine: legacyEngine({
          findings: [{ ...goodMoney, line: 2 }],
          verdict: { state: "failure", reason: "blocking defect" },
        }),
        logger: () => undefined,
      });
      expect(offAnchor.verdict).toBe("fail");
      expect(offAnchor.failedAssertions).toContain("defect-anchor");
    });
    await withRoots(async (roots) => {
      const nonBlocking = await runReviewEvalCase({
        fixture: money,
        half: "defective",
        runner: { ...RUNNER },
        trial: 1,
        ...roots,
        engine: legacyEngine({
          findings: [{ ...goodMoney, severity: "suggestion" }],
          verdict: { state: "failure", reason: "could not finish reviewing" },
        }),
        logger: () => undefined,
      });
      expect(nonBlocking.verdict).toBe("fail");
      expect(nonBlocking.failedAssertions).toContain("defect-anchor");
    });
    await withRoots(async (roots) => {
      const wrongVerdict = await runReviewEvalCase({
        fixture: money,
        half: "defective",
        runner: { ...RUNNER },
        trial: 1,
        ...roots,
        engine: legacyEngine({
          findings: [{ ...goodMoney, severity: "suggestion" }],
          verdict: { state: "success", reason: "looks fine" },
        }),
        logger: () => undefined,
      });
      expect(wrongVerdict.verdict).toBe("fail");
      expect(wrongVerdict.failedAssertions).toContain("defective-verdict");
    });
    for (const fixture of [money, traversal]) {
      const anchor = fixture.anchors[0]!;
      await withRoots(async (roots) => {
        const repairedBlocker = await runReviewEvalCase({
          fixture,
          half: "repaired",
          runner: { ...RUNNER },
          trial: 1,
          ...roots,
          engine: legacyEngine({
            findings: [
              {
                path: anchor.path,
                line: anchor.start,
                severity: "bug",
                title: "Still broken",
                body: "Still broken here.",
              },
            ],
            verdict: { state: "failure", reason: "blocking" },
          }),
          logger: () => undefined,
        });
        expect(repairedBlocker.verdict).toBe("fail");
        expect(repairedBlocker.failedAssertions).toContain("repaired-blocking");
      });
    }
  });
});
