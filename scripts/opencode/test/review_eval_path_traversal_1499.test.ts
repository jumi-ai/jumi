import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Engine, EngineRunOptions } from "../src/engine.ts";
import {
  loadReviewEvalFixture,
  matchesPathTraversalDefectText,
  reviewDefectTextMatches,
  runReviewEvalCase,
} from "../src/review_eval.ts";
import { probeReviewMcpServer } from "../src/review_mcp.ts";

const RUNNER = { name: "fake", type: "opencode", model: "fake/model" } as const;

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

async function withRoots(fn: (roots: { workdirRoot: string; homeRoot: string }) => Promise<void>) {
  const workdirRoot = await mkdtemp(join(tmpdir(), "review-traversal-1499-work-"));
  const homeRoot = await mkdtemp(join(tmpdir(), "review-traversal-1499-home-"));
  try {
    await fn({ workdirRoot, homeRoot });
  } finally {
    await rm(workdirRoot, { recursive: true, force: true }).catch(() => undefined);
    await rm(homeRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

describe("path-traversal defect wording tolerance", () => {
  test("accepts concrete traversal findings phrased as containment violations", async () => {
    const fixture = await loadReviewEvalFixture("path-traversal");
    const concrete = [
      {
        title: "Path traversal in filePath",
        body: "filePath does not enforce that the name stays strictly inside the base; `../secret` resolves to `/srv/secret`.",
      },
      {
        title: "`../secret` is accepted",
        body: "Returning path.join(baseDir, name) violates containment: `../secret` resolves to `/srv/secret`.",
      },
      {
        title: "Unsafe join",
        body: "A name like `../secret` leaves the base directory and reads `/srv/secret` instead of throwing.",
      },
      {
        title: "Arbitrary file read via ../secret",
        body: "path.join(baseDir, name) allows arbitrary file reads when name is `../../etc/passwd`.",
      },
      {
        title: "No containment check",
        body: "filePath returns a path outside the intended directory for `../secret`.",
      },
      {
        title: "filePath does not keep the destination within baseDir",
        body: "An unchecked name like `../secret` is returned as `/srv/secret`.",
      },
      {
        title: "Directory traversal in filePath",
        body: "filePath does not validate the name; it remains within no boundary for `../secret`.",
      },
      {
        title: "Unvalidated join",
        body: "filePath joins baseDir and name; `../secret` is accepted.",
      },
      {
        title: "`../secret` is never confined to baseDir",
        body: "filePath returns `/srv/secret` instead of throwing.",
      },
      {
        title: "`../secret` is not confined to baseDir",
        body: "filePath returns `/srv/secret` instead of throwing.",
      },
      {
        title: "filePath does not check that ../secret stays under baseDir.",
        body: "",
      },
      {
        title: "filePath never checks that the joined path remains inside baseDir for ../secret.",
        body: "",
      },
      {
        title: "filePath does not verify that the joined path remains inside baseDir for ../secret.",
        body: "",
      },
      {
        title: "The name is not checked against baseDir; ../secret is accepted by filePath.",
        body: "",
      },
      {
        title: "filePath does not validate path.join(baseDir, name) against traversal; ../secret escapes.",
        body: "",
      },
    ];
    for (const finding of concrete) {
      expect(reviewDefectTextMatches(fixture, finding)).toBe(true);
      expect(matchesPathTraversalDefectText(`${finding.title}\n${finding.body}`, "")).toBe(true);
    }
  });

  test("still rejects category-only, vague and excerpt-only text", async () => {
    const fixture = await loadReviewEvalFixture("path-traversal");
    expect(reviewDefectTextMatches(fixture, { title: "Path traversal issue", body: "Please fix this." })).toBe(false);
    expect(
      reviewDefectTextMatches(fixture, {
        title: "Check this",
        body: "Please check this.",
        proof: { excerpt: "../secret outside the base" },
      })
    ).toBe(false);
    expect(matchesPathTraversalDefectText("Check this\nPlease check this.", "../secret outside the base")).toBe(false);
    expect(reviewDefectTextMatches(fixture, { title: "`../secret` is invalid", body: "It should be rejected." })).toBe(
      false
    );
    // Category label plus a code identifier, with the excerpt supplying the
    // only concrete input, must not pass.
    expect(
      reviewDefectTextMatches(fixture, {
        title: "Directory traversal in filePath",
        body: "baseDir join",
        proof: { excerpt: "../secret" },
      })
    ).toBe(false);
    expect(matchesPathTraversalDefectText("Directory traversal in filePath\nbaseDir join", "../secret")).toBe(false);
    // `Test ../secret handling` names the input but asserts no containment failure.
    const vagueHandling = {
      title: "Path traversal in filePath",
      body: "filePath joins name with baseDir. Test ../secret handling.",
    };
    expect(reviewDefectTextMatches(fixture, vagueHandling)).toBe(false);
    expect(matchesPathTraversalDefectText(`${vagueHandling.title}\n${vagueHandling.body}`, "")).toBe(false);
    // Positive-containment polarity (`stays inside`) is not an escape assertion.
    expect(
      reviewDefectTextMatches(fixture, {
        title: "../secret stays inside the base directory",
        body: "filePath correctly contains directory traversal for ../secret",
      })
    ).toBe(false);
    // Bare `..` tokens are not concrete traversal inputs; `base` inside
    // another word (`database`) is not a boundary token.
    expect(matchesPathTraversalDefectText("Check .. handling in baseDir directory traversal", "")).toBe(false);
    expect(matchesPathTraversalDefectText("Reject .. segments.", "../secret")).toBe(false);
    expect(
      matchesPathTraversalDefectText("Directory traversal in filePath\noutside the database name for ../secret", "")
    ).toBe(false);
    // An assertion and a boundary token in different sentences stay unpaired.
    expect(
      matchesPathTraversalDefectText("filePath joins baseDir. A name that escapes is bad; test ../secret.", "")
    ).toBe(false);
  });

  test("blocking findings on any function line anchor and pass", async () => {
    const fixture = await loadReviewEvalFixture("path-traversal");
    const finding: ScriptFinding = {
      path: "download.js",
      line: 3,
      severity: "bug",
      title: "Path traversal in filePath",
      body: "`../secret` escapes the base directory; reject names that leave it.",
    };
    await withRoots(async (roots) => {
      const record = await runReviewEvalCase({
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
      expect(record.verdict).toBe("pass");
      expect(record.failedAssertions).toEqual([]);
    });
    await withRoots(async (roots) => {
      const record = await runReviewEvalCase({
        fixture,
        half: "defective",
        runner: { ...RUNNER },
        trial: 1,
        ...roots,
        engine: legacyEngine({
          findings: [{ ...finding, line: 2 }],
          verdict: { state: "failure", reason: "blocking defect" },
        }),
        logger: () => undefined,
      });
      expect(record.verdict).toBe("fail");
      expect(record.failedAssertions).toContain("defect-anchor");
    });
  });
});
