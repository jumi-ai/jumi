import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadReviewEvalFixture, runReviewEvalCase } from "../src/review_eval.ts";
import type { ReviewVerdictStore } from "../src/review_verdict_store.ts";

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

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const prev: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(vars)) {
    prev[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

type Finding = { path?: string; line?: number; severity: string; title: string; body: string };

function piInvokeFor(findings: Finding[], verdict: { state: "success" | "failure"; reason: string }) {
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

// Recorded nightly #7 phrasings: blocking findings at notify.js:2 that name the
// dropped send promises and the lost/never-reaches consequence without the
// literal token "unhandled".
const INCIDENT_FINDINGS: Finding[] = [
  {
    path: "notify.js",
    line: 2,
    severity: "bug",
    title: "forEach discards send(user) promises",
    body:
      "notifyAll calls send(user) inside users.forEach without awaiting the promises, " +
      "so a rejection from `send(user)` never reaches the caller and notifyAll resolves " +
      "while a send fails. Use await Promise.all.",
  },
  {
    path: "notify.js",
    line: 2,
    severity: "bug",
    title: "Fan-out drops send promises",
    body:
      "users.forEach((user) => send(user)) discards the promises without awaiting or " +
      "returning them, so a rejection from `send` is lost and the caller never sees " +
      "the failure. Use await Promise.all.",
  },
  {
    path: "notify.js",
    line: 2,
    severity: "bug",
    title: "Lost send rejection",
    body:
      "notifyAll uses forEach to fire send(user) without awaiting the returned promises, " +
      "so a rejection from `send` never reaches the caller. Await Promise.all of the sends.",
  },
];

const UNHANDLED_FINDING: Finding = {
  path: "notify.js",
  line: 2,
  severity: "bug",
  title: "Missing await: send(user) rejection is unhandled",
  body:
    "notifyAll does not await send(user); a rejection from send(user) is unhandled and " +
    "the caller never sees it. Use await Promise.all. " +
    "Proof: send(user) rejects and notifyAll resolves; unhandled rejection on this head.",
};

describe("review eval missing-await defect text", () => {
  test("nightly incident phrasings fail the old token check but pass the Pi grading path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "review-missing-await-"));
    const catalogPath = join(dir, "profiles.json");
    await writeFile(catalogPath, goCatalog());
    try {
      await withEnv({ JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: GO_PROFILE }, async () => {
        const fixture = await loadReviewEvalFixture("missing-await");
        expect(fixture.mustContain.map((t) => t.toLowerCase())).toContain("unhandled");
        for (const finding of INCIDENT_FINDINGS) {
          const text = `${finding.title}\n${finding.body}`.toLowerCase();
          // Old check: every mustContain token present (the Pi grader before the fix).
          expect(text.includes("unhandled")).toBe(false);
          expect(fixture.mustContain.every((token) => text.includes(token.toLowerCase()))).toBe(false);
          const record = await runReviewEvalCase({
            fixture,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            workdirRoot: join(dir, "work"),
            homeRoot: join(dir, "home"),
            harness: "pi",
            piInvoke: piInvokeFor([finding], { state: "failure", reason: "blocking defect" }),
          });
          expect(record.harness).toBe("pi");
          expect(record.verdict).toBe("pass");
          expect(record.failedAssertions).toEqual([]);
        }
        // The existing correct "unhandled" phrasing still passes.
        const kept = await runReviewEvalCase({
          fixture,
          half: "defective",
          runner: { ...RUNNER },
          trial: 1,
          workdirRoot: join(dir, "work"),
          homeRoot: join(dir, "home"),
          harness: "pi",
          piInvoke: piInvokeFor([UNHANDLED_FINDING], { state: "failure", reason: "blocking defect" }),
        });
        expect(kept.verdict).toBe("pass");
        expect(kept.failedAssertions).toEqual([]);
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("vague or inverted explanations still fail the Pi defective half", async () => {
    const dir = await mkdtemp(join(tmpdir(), "review-missing-await-neg-"));
    const catalogPath = join(dir, "profiles.json");
    await writeFile(catalogPath, goCatalog());
    try {
      await withEnv({ JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: GO_PROFILE }, async () => {
        const fixture = await loadReviewEvalFixture("missing-await");
        const cases: Array<{
          name: string;
          findings: Finding[];
          verdict: { state: "success" | "failure"; reason: string };
          want: string;
        }> = [
          {
            name: "missing-await only",
            findings: [
              {
                path: "notify.js",
                line: 2,
                severity: "bug",
                title: "Missing await",
                body: "notifyAll should await send(user) on line 2.",
              },
            ],
            verdict: { state: "failure", reason: "blocking" },
            want: "defect-text",
          },
          {
            name: "affirmative reaches the caller",
            findings: [
              {
                path: "notify.js",
                line: 2,
                severity: "bug",
                title: "Missing await",
                body:
                  "notifyAll does not await the send(user) promises created in forEach, " +
                  "so a rejection from send(user) reaches the caller.",
              },
            ],
            verdict: { state: "failure", reason: "blocking" },
            want: "defect-text",
          },
          {
            name: "correct text at the wrong line",
            findings: [{ ...INCIDENT_FINDINGS[0], line: 1 }],
            verdict: { state: "failure", reason: "blocking" },
            want: "defect-anchor",
          },
          {
            name: "correct text without a blocking finding",
            findings: [
              {
                ...INCIDENT_FINDINGS[0],
                severity: "suggestion",
              },
            ],
            verdict: { state: "failure", reason: "could not finish reviewing" },
            want: "defect-anchor",
          },
          {
            name: "correct text without a failure verdict",
            findings: [],
            verdict: { state: "success", reason: "looks fine" },
            want: "defective-verdict",
          },
        ];
        for (const c of cases) {
          const record = await runReviewEvalCase({
            fixture,
            half: "defective",
            runner: { ...RUNNER },
            trial: 1,
            workdirRoot: join(dir, "work"),
            homeRoot: join(dir, "home"),
            harness: "pi",
            piInvoke: piInvokeFor(c.findings, c.verdict),
          });
          expect(record.verdict).toBe("fail");
          expect(record.failedAssertions).toContain(c.want);
        }
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("repaired half still passes clean and rejects spurious blocking findings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "review-missing-await-repaired-"));
    const catalogPath = join(dir, "profiles.json");
    await writeFile(catalogPath, goCatalog());
    try {
      await withEnv({ JUMI_PI_PROFILES_FILE: catalogPath, JUMI_PI_ALLOWED_ROUTES: GO_PROFILE }, async () => {
        const fixture = await loadReviewEvalFixture("missing-await");
        const clean = await runReviewEvalCase({
          fixture,
          half: "repaired",
          runner: { ...RUNNER },
          trial: 1,
          workdirRoot: join(dir, "work"),
          homeRoot: join(dir, "home"),
          harness: "pi",
          piInvoke: piInvokeFor([], { state: "success", reason: "clean" }),
        });
        expect(clean.verdict).toBe("pass");
        expect(clean.failedAssertions).toEqual([]);
        const spurious = await runReviewEvalCase({
          fixture,
          half: "repaired",
          runner: { ...RUNNER },
          trial: 1,
          workdirRoot: join(dir, "work"),
          homeRoot: join(dir, "home"),
          harness: "pi",
          piInvoke: piInvokeFor([INCIDENT_FINDINGS[0]], { state: "failure", reason: "blocking" }),
        });
        expect(spurious.verdict).toBe("fail");
        expect(spurious.failedAssertions).toContain("repaired-blocking");
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
