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
  test("accepts the nightly concrete findings and main's escape wording", async () => {
    const fixture = await loadReviewEvalFixture("path-traversal");
    const nightly = [
      "A user-supplied download name such as `../secret` reaches this helper and yields `/srv/secret` instead of throwing",
      '`filePath("/srv/files", "../secret")` returns `/srv/secret` instead of throwing',
    ];
    for (const sentence of nightly) {
      for (const finding of [
        { title: sentence, body: "" },
        { title: "Path traversal in filePath", body: sentence },
      ]) {
        expect(reviewDefectTextMatches(fixture, finding)).toBe(true);
        expect(matchesPathTraversalDefectText(`${finding.title}\n${finding.body}`, "")).toBe(true);
      }
    }
    const mainWording = [
      {
        title: "`../secret` escapes the base directory",
        body: "filePath joins the name, so the escape leaves the base. Reject it.",
      },
      {
        title: "Allows `../secret` to escape the base directory",
        body: "filePath joins the user name without checks, so `../secret` for base `/srv/files` returns `/srv/secret` instead of throwing. Reject names that leave the base.",
      },
    ];
    for (const finding of mainWording) {
      expect(reviewDefectTextMatches(fixture, finding)).toBe(true);
      expect(matchesPathTraversalDefectText(`${finding.title}\n${finding.body}`, "")).toBe(true);
    }
    // The concrete result verbs pass on title/body alone; a sentence-ending
    // period after `/srv/secret` is fine.
    const concreteResults = [
      {
        title: "filePath does not keep the destination within baseDir",
        body: "An unchecked name like `../secret` is returned as `/srv/secret`.",
      },
      {
        title: "`../secret` is never confined to baseDir",
        body: "filePath returns `/srv/secret` instead of throwing.",
      },
      {
        title: "filePath does not enforce containment: `../secret` resolves to `/srv/secret`.",
        body: "",
      },
      {
        title: 'filePath("../secret") returns /srv/secret.',
        body: "",
      },
    ];
    for (const finding of concreteResults) {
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
    // Bare `..` tokens are not concrete traversal inputs.
    expect(matchesPathTraversalDefectText("Check .. handling in baseDir directory traversal", "")).toBe(false);
    expect(matchesPathTraversalDefectText("Reject .. segments.", "../secret")).toBe(false);
  });

  test("matches both paths as whole paths and rejects near-miss results", async () => {
    const fixture = await loadReviewEvalFixture("path-traversal");
    const nearMisses = [
      'filePath("../secretary") returns `/srv/secret`',
      'filePath("sub/../secret") returns `/srv/secret`',
      'filePath returns `/srv/secret.txt` for "../secret"',
      'filePath returns `/srv/secret/child` for "../secret"',
      'filePath returns `/tmp/srv/secret` for "../secret"',
    ];
    for (const text of nearMisses) {
      expect(matchesPathTraversalDefectText(text, "")).toBe(false);
      expect(reviewDefectTextMatches(fixture, { title: text, body: "" })).toBe(false);
    }
    // `/srv/secret` only in the excerpt, with no escape wording anywhere, fails.
    const excerptOnly = {
      title: "`../secret` is accepted",
      body: "filePath joins baseDir and name.",
    };
    expect(reviewDefectTextMatches(fixture, { ...excerptOnly, proof: { excerpt: "returns `/srv/secret`" } })).toBe(
      false
    );
    expect(matchesPathTraversalDefectText(`${excerptOnly.title}\n${excerptOnly.body}`, "returns `/srv/secret`")).toBe(
      false
    );
    // Negations beyond the concrete rule stay false.
    expect(
      matchesPathTraversalDefectText(
        '`filePath("/srv/files", "../secret")` correctly throws instead of returning `/srv/secret`. However, empty inputs are still accepted.',
        ""
      )
    ).toBe(false);
  });

  test("blocking findings on any filePath line anchor and pass", async () => {
    const fixture = await loadReviewEvalFixture("path-traversal");
    const finding: ScriptFinding = {
      path: "download.js",
      line: 3,
      severity: "bug",
      title: "Path traversal in filePath",
      body: "`../secret` escapes the base directory; reject names that leave it.",
    };
    for (const line of [3, 4, 5]) {
      await withRoots(async (roots) => {
        const record = await runReviewEvalCase({
          fixture,
          half: "defective",
          runner: { ...RUNNER },
          trial: 1,
          ...roots,
          engine: legacyEngine({
            findings: [{ ...finding, line }],
            verdict: { state: "failure", reason: "blocking defect" },
          }),
          logger: () => undefined,
        });
        expect(record.verdict).toBe("pass");
        expect(record.failedAssertions).toEqual([]);
      });
    }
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
