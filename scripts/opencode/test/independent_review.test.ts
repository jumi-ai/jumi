import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  INDEPENDENT_REVIEW_FALLBACK_LINE,
  INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX,
  PROVENANCE_UNKNOWN_DIAGNOSTIC,
  resolveIndependentReviewers,
  stripIndependentFallbackLine,
  withIndependentFallbackLine,
} from "../src/independent_review.ts";
import { MemoryProvenanceStore } from "../src/provenance.ts";
import { QUOTA_MESSAGE } from "../src/quota.ts";
import { isTerminalSkipReason, type ReviewApi, reviewPullRequest } from "../src/review.ts";
import { RunnerCooldownStore } from "../src/runner_cooldown.ts";
import { type NamedRunner, parseRunnersCatalog } from "../src/runners.ts";
import { makeReviewApi } from "./fakes/forge.ts";
import { makeBranch, makeFile, makePR } from "./fixtures.ts";
import { frozenGit } from "./harness/git.ts";
import { withWorkspace } from "./harness/temp.ts";

const OPUS_CLAUDE = { type: "claude", model: "claude-opus-5", effort: "high" };
const OPUS_OPENCODE_ALIAS = { type: "opencode", model: "anthropic/claude-opus-5", variant: "high" };
const GROK_OPENCODE = { type: "opencode", model: "xai/grok-4.6", variant: "high" };
const GROK_CLAUDE_ALIAS = { type: "claude", model: "xai/grok-4.6", effort: "high" };

function policy() {
  return {
    enabled: true,
    groups: {
      opus: [
        { type: "claude", model: "claude-opus-5" },
        { type: "opencode", model: "anthropic/claude-opus-5" },
      ],
      grok: [
        { type: "opencode", model: "xai/grok-4.6" },
        { type: "claude", model: "xai/grok-4.6" },
      ],
    },
  };
}

function chain() {
  return [
    { name: "opus-review", type: "claude" as const, model: "claude-opus-5", effort: "high" },
    { name: "grok-review", type: "opencode" as const, model: "xai/grok-4.6", variant: "high" },
  ];
}

function knownProvenance(contributors: import("../src/runners.ts").RunnerStamp[]) {
  return {
    status: "known" as const,
    forge: "gitea",
    owner: "kirmanak",
    repo: "demo",
    prNumber: 7,
    branch: "jumi/issue-12-a",
    headSha: "head1",
    contributors,
    publisher: contributors[contributors.length - 1] ?? null,
  };
}

describe("parseRunnersCatalog independentReview", () => {
  test("absent policy preserves today's behavior", () => {
    const catalog = parseRunnersCatalog({
      runners: { a: { type: "opencode", model: "m" } },
      chain: ["a"],
    });
    expect(catalog.independentReview).toBeUndefined();
  });

  test("disabled flag preserves behavior", () => {
    const catalog = parseRunnersCatalog({
      runners: { a: { type: "opencode", model: "m" } },
      chain: ["a"],
      independentReview: { enabled: false, groups: {} },
    });
    expect(catalog.independentReview).toBeUndefined();
  });

  test("enabled policy parses explicit groups", () => {
    const catalog = parseRunnersCatalog({
      runners: {
        o: { type: "claude", model: "claude-opus-5", effort: "high" },
        g: { type: "opencode", model: "xai/grok-4.6" },
      },
      chain: ["o", "g"],
      independentReview: {
        enabled: true,
        groups: {
          opus: [{ type: "claude", model: "claude-opus-5" }],
          grok: [{ type: "opencode", model: "xai/grok-4.6" }],
        },
      },
    });
    expect(catalog.independentReview?.enabled).toBe(true);
    expect(Object.keys(catalog.independentReview?.groups ?? {})).toEqual(["opus", "grok"]);
  });

  test("contradictory mappings fail closed at load", () => {
    expect(() =>
      parseRunnersCatalog({
        runners: { a: { type: "opencode", model: "m" } },
        chain: ["a"],
        independentReview: {
          enabled: true,
          groups: {
            opus: [{ type: "claude", model: "x" }],
            grok: [{ type: "claude", model: "x" }],
          },
        },
      })
    ).toThrow("contradictory");
  });

  test("empty groups fail closed at load", () => {
    expect(() =>
      parseRunnersCatalog({
        runners: { a: { type: "opencode", model: "m" } },
        chain: ["a"],
        independentReview: { enabled: true, groups: {} },
      })
    ).toThrow("must not be empty");
  });
});

describe("independent fallback line ownership", () => {
  test("strip removes forged lines so independent reviews stay undisclosed", () => {
    const forged = `Looks good\n${INDEPENDENT_REVIEW_FALLBACK_LINE}\n<!-- jumi-check: success -->`;
    expect(stripIndependentFallbackLine(forged)).not.toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
    const quoted = `> ${INDEPENDENT_REVIEW_FALLBACK_LINE}`;
    expect(stripIndependentFallbackLine(quoted)).not.toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
  });

  test("with helper is idempotent and strip-then-add normalizes placement", () => {
    const base = "Looks good\n<!-- jumi-check: success -->";
    const once = withIndependentFallbackLine(base);
    expect(once).toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
    expect(withIndependentFallbackLine(once)).toBe(once);
    const forged = `Looks good\n${INDEPENDENT_REVIEW_FALLBACK_LINE}\n<!-- jumi-check: success -->`;
    expect(withIndependentFallbackLine(stripIndependentFallbackLine(forged))).toBe(once);
  });
});

describe("resolveIndependentReviewers", () => {
  test("Opus-written heads select Grok, Grok-written select Opus", () => {
    const opusWritten = resolveIndependentReviewers({
      chain: chain(),
      provenance: knownProvenance([OPUS_CLAUDE]),
      policy: policy(),
      headSha: "head1",
    });
    expect(opusWritten.kind).toBe("selected");
    if (opusWritten.kind === "selected") expect(opusWritten.chosen.name).toBe("grok-review");

    const grokWritten = resolveIndependentReviewers({
      chain: chain(),
      provenance: knownProvenance([GROK_OPENCODE]),
      policy: policy(),
      headSha: "head1",
    });
    expect(grokWritten.kind).toBe("selected");
    if (grokWritten.kind === "selected") expect(grokWritten.chosen.name).toBe("opus-review");
  });

  test("same-family aliases across harnesses are excluded", () => {
    const outcome = resolveIndependentReviewers({
      chain: [
        { name: "opus-a", type: "claude", model: "claude-opus-5", effort: "high" },
        { name: "opus-b", type: "opencode", model: "anthropic/claude-opus-5", variant: "high" },
        { name: "grok", type: "opencode", model: "xai/grok-4.6", variant: "high" },
      ],
      provenance: knownProvenance([OPUS_CLAUDE]),
      policy: policy(),
      headSha: "h",
    });
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") {
      expect(outcome.eligible.map((r) => r.name)).toEqual(["grok"]);
      expect(outcome.chosen.name).toBe("grok");
    }
  });

  test("effort levels do not change the family", () => {
    const outcome = resolveIndependentReviewers({
      chain: chain(),
      provenance: knownProvenance([{ type: "claude", model: "claude-opus-5", effort: "low" }]),
      policy: policy(),
      headSha: "h",
    });
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") expect(outcome.chosen.name).toBe("grok-review");
  });

  test("mixed known authorship excludes all its families", () => {
    const outcome = resolveIndependentReviewers({
      chain: [...chain(), { name: "third", type: "codex", model: "gpt-6", effort: "high" }],
      provenance: knownProvenance([OPUS_CLAUDE, GROK_OPENCODE]),
      policy: {
        enabled: true,
        groups: {
          ...policy().groups,
          gpt: [{ type: "codex", model: "gpt-6" }],
        },
      },
      headSha: "h",
    });
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") expect(outcome.chosen.name).toBe("third");
  });

  test("filtering to none falls back to the whole chain with a fallback diagnostic", () => {
    const outcome = resolveIndependentReviewers({
      chain: chain(),
      provenance: knownProvenance([OPUS_CLAUDE, GROK_OPENCODE]),
      policy: policy(),
      headSha: "headX",
    });
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") {
      expect(outcome.fallback).toBe(true);
      expect(outcome.eligible.map((r) => r.name)).toEqual(["opus-review", "grok-review"]);
      expect(outcome.diagnostics.fallback).toBe(true);
      expect(outcome.diagnostics.fallbackReason ?? outcome.diagnostics.reason ?? "").toContain("falling back");
      expect(outcome.diagnostics.reason?.startsWith(INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX) ?? false).toBe(false);
    }
  });

  test("unmapped writer reviews on the ordinary chain with a diagnostic", () => {
    const outcome = resolveIndependentReviewers({
      chain: chain(),
      provenance: knownProvenance([{ type: "opencode", model: "old/legacy-model" }]),
      policy: policy(),
      headSha: "oldhead",
    });
    expect(outcome.kind).toBe("unknown");
    if (outcome.kind === "unknown") {
      expect(outcome.eligible.map((r) => r.name)).toEqual(["opus-review", "grok-review"]);
      expect(outcome.diagnostics.reason ?? "").toContain("unmapped");
      expect(outcome.diagnostics.reason?.startsWith(INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX) ?? false).toBe(false);
    }
  });

  test("unmapped candidate reviews on the ordinary chain with a diagnostic", () => {
    const outcome = resolveIndependentReviewers({
      chain: [...chain(), { name: "new", type: "opencode", model: "new/model" }],
      provenance: knownProvenance([OPUS_CLAUDE]),
      policy: policy(),
      headSha: "h",
    });
    expect(outcome.kind).toBe("unknown");
    if (outcome.kind === "unknown") {
      expect(outcome.diagnostics.reason ?? "").toContain("reviewer lacks");
      expect(outcome.diagnostics.reason?.startsWith(INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX) ?? false).toBe(false);
    }
  });

  test("dormant catalog entries are never eligible", () => {
    // Dormant runner shares grok family but is not in the active chain.
    const outcome = resolveIndependentReviewers({
      chain: [{ name: "opus-review", type: "claude", model: "claude-opus-5", effort: "high" }],
      provenance: knownProvenance([OPUS_CLAUDE]),
      policy: policy(),
      headSha: "h",
    });
    // Only the active chain filters; the dormant grok runner cannot rescue it,
    // so the single-writer chain falls back to itself with a fallback diagnostic.
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") expect(outcome.fallback).toBe(true);
  });

  test("unknown external authorship follows the ordinary chain", () => {
    const outcome = resolveIndependentReviewers({
      chain: chain(),
      provenance: {
        status: "unknown",
        forge: "gitea",
        owner: "o",
        repo: "r",
        prNumber: 7,
        branch: "b",
        headSha: "ext",
        contributors: [],
        publisher: null,
      },
      policy: policy(),
      headSha: "ext",
    });
    expect(outcome.kind).toBe("unknown");
    if (outcome.kind === "unknown") {
      expect(outcome.eligible.map((r) => r.name)).toEqual(["opus-review", "grok-review"]);
      expect(outcome.diagnostics.reason).toBe(PROVENANCE_UNKNOWN_DIAGNOSTIC);
    }
  });

  test("pending and failed provenance review on the ordinary chain", () => {
    for (const status of ["pending", "failed"] as const) {
      const outcome = resolveIndependentReviewers({
        chain: chain(),
        provenance: {
          status,
          forge: "gitea",
          owner: "o",
          repo: "r",
          prNumber: 7,
          branch: "b",
          headSha: "h",
          contributors: [],
          publisher: null,
        },
        policy: policy(),
        headSha: "h",
      });
      expect(outcome.kind).toBe("unknown");
      if (outcome.kind === "unknown") {
        expect(outcome.eligible.map((r) => r.name)).toEqual(["opus-review", "grok-review"]);
        expect(outcome.diagnostics.reason?.startsWith(INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX) ?? false).toBe(false);
      }
    }
  });

  test("disabled policy preserves today's chain without lookup", () => {
    const outcome = resolveIndependentReviewers({
      chain: chain(),
      provenance: knownProvenance([OPUS_CLAUDE]),
      policy: undefined,
      headSha: "h",
    });
    expect(outcome.kind).toBe("disabled");
    if (outcome.kind === "disabled")
      expect(outcome.eligible.map((r) => r.name)).toEqual(["opus-review", "grok-review"]);
  });

  test("same-model cross-harness alias of the author is excluded", () => {
    const outcome = resolveIndependentReviewers({
      chain: [
        { name: "grok-opencode", type: "opencode", model: "xai/grok-4.6" },
        { name: "grok-claude", type: "claude", model: "xai/grok-4.6", effort: "high" },
        { name: "opus", type: "claude", model: "claude-opus-5", effort: "high" },
      ],
      provenance: knownProvenance([GROK_OPENCODE]),
      policy: policy(),
      headSha: "h",
    });
    expect(outcome.kind).toBe("selected");
    if (outcome.kind === "selected") {
      expect(outcome.eligible.map((r) => r.name)).toEqual(["opus"]);
    }
    void GROK_CLAUDE_ALIAS;
    void OPUS_OPENCODE_ALIAS;
  });
});

function independentApi(overrides: Partial<ReviewApi> = {}): ReviewApi {
  return makeReviewApi({
    getPRFiles: async () => [makeFile()],
    listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
    ...overrides,
  });
}

const baseOptions = {
  owner: "kirmanak",
  repo: "demo",
  prNumber: 7,
  model: "openai/gpt-5.5",
  workspace: "/work",
  giteaUrl: "https://gitea.kirmanak.stream",
  giteaToken: "bot-token",
  botUsername: "jumi",
  workspacePreparer: async () => undefined,
  logger: () => undefined,
  // File-artifact path: these harnesses stub the runner without wiring the
  // structured adapter, so they pin the legacy contract explicitly.
  verdictContract: "legacy" as const,
};

describe("reviewPullRequest independent selection", () => {
  test("Opus-written head runs Grok; Grok-written runs Opus (post-hop writer wins)", async () => {
    for (const [writer, expectedModel] of [
      [OPUS_CLAUDE, "xai/grok-4.6"],
      [GROK_OPENCODE, "claude-opus-5"],
    ] as const) {
      const store = new MemoryProvenanceStore();
      await store.confirmPublication({
        forge: "gitea",
        owner: "kirmanak",
        repo: "demo",
        prNumber: 7,
        branch: "feature",
        headSha: "head1",
        contributors: [{ ...writer }],
        publisher: { ...writer },
        jobId: 1,
        jobKey: "implement:kirmanak/demo#12",
        delivery: "d1",
        jobKind: "implement",
      });
      await withWorkspace(async (workspace) => {
        const seen: string[] = [];
        const result = await reviewPullRequest({
          ...baseOptions,
          workspace,
          gitRunner: frozenGit("head1"),
          api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) }),
          chain: chain(),
          independentReview: policy(),
          provenance: store,
          forgeKind: "gitea",
          engine: async (opts) => {
            seen.push(opts.model);
            await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
            return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
          },
        });
        expect(result).toEqual({ status: "posted" });
        expect(seen).toEqual([expectedModel]);
      });
    }
  });

  test("allowed hop never returns to the author family", async () => {
    const store = new MemoryProvenanceStore();
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "feature",
      headSha: "head1",
      contributors: [{ ...OPUS_CLAUDE }],
      publisher: { ...OPUS_CLAUDE },
      jobId: 1,
      jobKey: "k",
      delivery: "d",
      jobKind: "implement",
    });
    await withWorkspace(async (workspace) => {
      const seen: string[] = [];
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        gitRunner: frozenGit("head1"),
        api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) }),
        chain: [
          { name: "grok-a", type: "opencode", model: "xai/grok-4.6", variant: "high" },
          { name: "grok-b", type: "claude", model: "xai/grok-4.6", effort: "high" },
          { name: "opus", type: "claude", model: "claude-opus-5", effort: "high" },
        ],
        independentReview: policy(),
        provenance: store,
        forgeKind: "gitea",
        engine: async (opts) => {
          seen.push(opts.model);
          if (seen.length === 1) {
            return { status: "exit", exitCode: 1, message: "429 rate limit exceeded" };
          }
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
        },
      });
      expect(result).toEqual({ status: "posted" });
      // First eligible (grok-a) fails over to second eligible (grok-b), never to the opus author.
      expect(seen).toEqual(["xai/grok-4.6", "xai/grok-4.6"]);
    });
  });

  test("no eligible reviewer falls back with a fallback line and success status", async () => {
    const store = new MemoryProvenanceStore();
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "feature",
      headSha: "head1",
      contributors: [{ ...OPUS_CLAUDE }, { ...GROK_OPENCODE }],
      publisher: { ...GROK_OPENCODE },
      jobId: 1,
      jobKey: "k",
      delivery: "d",
      jobKind: "implement",
    });
    await withWorkspace(async (workspace) => {
      const statuses: Array<{ state: string; description?: string }> = [];
      let ran = 0;
      const persisted: Array<{ kind: string; reason?: string; markdown?: string }> = [];
      const logs: string[] = [];
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        gitRunner: frozenGit("head1"),
        api: independentApi({
          getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }),
          createCommitStatus: async (_o, _r, _s, status) => {
            statuses.push(status);
            return status;
          },
        }),
        chain: chain(),
        independentReview: policy(),
        provenance: store,
        forgeKind: "gitea",
        logger: (msg: string) => {
          logs.push(msg);
        },
        runnerSelection: "random-start",
        runnerRandom: () => 0,
        persistResult: async (value) => {
          persisted.push(value as { kind: string; reason?: string; markdown?: string });
        },
        engine: async (opts) => {
          ran++;
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
        },
      });
      expect(result).toEqual({ status: "posted" });
      expect(ran).toBe(1);
      expect(result.reason?.startsWith(INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX) ?? false).toBe(false);
      const markdown = persisted.find((p) => p.kind === "markdown")?.markdown ?? "";
      expect(markdown).toContain("Reviewer family also wrote this PR");
      expect(statuses.at(-1)?.state).not.toBe("failure");
    });
  });

  test("unknown external authorship uses the ordinary chain", async () => {
    const store = new MemoryProvenanceStore();
    await withWorkspace(async (workspace) => {
      const seen: string[] = [];
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        gitRunner: frozenGit("head1"),
        api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) }),
        chain: chain(),
        independentReview: policy(),
        provenance: store,
        forgeKind: "gitea",
        engine: async (opts) => {
          seen.push(opts.model);
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
        },
      });
      expect(result).toEqual({ status: "posted" });
      // Ordinary chain order preserved: first runner runs.
      expect(seen).toEqual(["claude-opus-5"]);
    });
  });

  test("pending provenance reviews on the ordinary chain without refusing", async () => {
    const store = new MemoryProvenanceStore();
    await store.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "feature",
      jobId: 9,
      jobKey: "k",
      jobKind: "implement",
      delivery: "d",
    });
    await withWorkspace(async (workspace) => {
      let ran = 0;
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        gitRunner: frozenGit("head1"),
        api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) }),
        chain: chain(),
        independentReview: policy(),
        provenance: store,
        forgeKind: "gitea",
        engine: async (opts) => {
          ran++;
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
        },
      });
      expect(result).toEqual({ status: "posted" });
      expect(ran).toBe(1);
      expect(result.reason?.startsWith(INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX) ?? false).toBe(false);
    });
  });

  test("provenance storage failure reviews on the ordinary chain when enabled", async () => {
    const failing = {
      lookupForReview: async () => {
        throw new Error("db down");
      },
    } as unknown as MemoryProvenanceStore;
    await withWorkspace(async (workspace) => {
      let ran = 0;
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        gitRunner: frozenGit("head1"),
        api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) }),
        chain: chain(),
        independentReview: policy(),
        provenance: failing,
        forgeKind: "gitea",
        engine: async (opts) => {
          ran++;
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
        },
      });
      expect(result).toEqual({ status: "posted" });
      expect(ran).toBe(1);
      expect(result.reason?.startsWith(INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX) ?? false).toBe(false);
    });
  });

  test("moved heads keep current-head guards; reclaimed same head is deterministic", async () => {
    const store = new MemoryProvenanceStore();
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "feature",
      headSha: "head1",
      contributors: [{ ...OPUS_CLAUDE }],
      publisher: { ...OPUS_CLAUDE },
      jobId: 1,
      jobKey: "k",
      delivery: "d",
      jobKind: "implement",
    });
    // Moved head: PR now at head2, expected head1.
    await withWorkspace(async (workspace) => {
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        expectedHeadSha: "head1",
        gitRunner: frozenGit("head1"),
        api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head2" }) }) }),
        chain: chain(),
        independentReview: policy(),
        provenance: store,
        forgeKind: "gitea",
        engine: async () => {
          throw new Error("must not run on moved head");
        },
      });
      expect(result).toEqual({ status: "skipped", reason: "PR head changed from head1 to head2" });
    });
    // Reclaimed: same exact head twice selects the same reviewer.
    for (let i = 0; i < 2; i++) {
      await withWorkspace(async (workspace) => {
        const seen: string[] = [];
        const result = await reviewPullRequest({
          ...baseOptions,
          workspace,
          gitRunner: frozenGit("head1"),
          api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) }),
          chain: chain(),
          independentReview: policy(),
          provenance: store,
          forgeKind: "gitea",
          engine: async (opts) => {
            seen.push(opts.model);
            await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
            return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
          },
        });
        expect(result).toEqual({ status: "posted" });
        expect(seen).toEqual(["xai/grok-4.6"]);
      });
    }
  });

  test("opt-out preserves behavior without provenance", async () => {
    await withWorkspace(async (workspace) => {
      const seen: string[] = [];
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        gitRunner: frozenGit("head1"),
        api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) }),
        engine: async (opts) => {
          seen.push(opts.model);
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok" };
        },
      });
      expect(result).toEqual({ status: "posted" });
      expect(seen).toEqual(["openai/gpt-5.5"]);
    });
  });

  test("preferred family reviews with no fallback line", async () => {
    const store = new MemoryProvenanceStore();
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "feature",
      headSha: "head1",
      contributors: [{ ...OPUS_CLAUDE }],
      publisher: { ...OPUS_CLAUDE },
      jobId: 1,
      jobKey: "k",
      delivery: "d",
      jobKind: "implement",
    });
    await withWorkspace(async (workspace) => {
      const seen: string[] = [];
      const persisted: Array<{ kind: string; markdown?: string }> = [];
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        gitRunner: frozenGit("head1"),
        api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) }),
        chain: [
          { name: "codex-review", type: "codex", model: "gpt-6", effort: "high" },
          { name: "opus-review", type: "claude", model: "claude-opus-5", effort: "high" },
        ],
        independentReview: {
          enabled: true,
          groups: {
            opus: [{ type: "claude", model: "claude-opus-5" }],
            codex: [{ type: "codex", model: "gpt-6" }],
          },
        },
        provenance: store,
        forgeKind: "gitea",
        persistResult: async (value) => {
          persisted.push(value as { kind: string; markdown?: string });
        },
        engine: async (opts) => {
          seen.push(opts.model);
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
        },
      });
      expect(result).toEqual({ status: "posted" });
      expect(seen).toEqual(["gpt-6"]);
      const markdown = persisted.find((p) => p.kind === "markdown")?.markdown ?? "";
      expect(markdown).not.toContain("Reviewer family also wrote this PR");
    });
  });

  test("quota hop into a writer family completes with the fallback line", async () => {
    const store = new MemoryProvenanceStore();
    const threePolicy = {
      enabled: true,
      groups: {
        opus: [{ type: "claude", model: "claude-opus-5" }],
        grok: [{ type: "opencode", model: "xai/grok-4.6" }],
        gpt: [{ type: "codex", model: "gpt-6" }],
      },
    };
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "feature",
      headSha: "head1",
      contributors: [{ ...OPUS_CLAUDE }, { ...GROK_OPENCODE }],
      publisher: { ...GROK_OPENCODE },
      jobId: 1,
      jobKey: "k",
      delivery: "d",
      jobKind: "implement",
    });
    await withWorkspace(async (workspace) => {
      const seen: string[] = [];
      const persisted: Array<{ kind: string; markdown?: string }> = [];
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        gitRunner: frozenGit("head1"),
        api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) }),
        chain: [
          { name: "gpt-review", type: "codex", model: "gpt-6", effort: "high" },
          { name: "opus-review", type: "claude", model: "claude-opus-5", effort: "high" },
          { name: "grok-review", type: "opencode", model: "xai/grok-4.6", variant: "high" },
        ],
        independentReview: threePolicy,
        provenance: store,
        forgeKind: "gitea",
        persistResult: async (value) => {
          persisted.push(value as { kind: string; markdown?: string });
        },
        engine: async (opts) => {
          seen.push(opts.model);
          if (seen.length === 1) {
            return { status: "exit", exitCode: 1, message: "429 rate limit exceeded" };
          }
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
        },
      });
      expect(result).toEqual({ status: "posted" });
      expect(seen.length).toBe(2);
      expect(seen[0]).toBe("gpt-6");
      const markdown = persisted.find((p) => p.kind === "markdown")?.markdown ?? "";
      expect(markdown).toContain("Reviewer family also wrote this PR");
    });
  });

  test("failed and unmapped provenance review on the ordinary chain", async () => {
    // failed intent
    const failedStore = new MemoryProvenanceStore();
    await failedStore.ensureIntent({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      issueNumber: 12,
      prNumber: 7,
      branch: "feature",
      jobId: 11,
      jobKey: "k",
      jobKind: "implement",
      delivery: "d",
    });
    await failedStore.markIntentFailed(11, "boom", "head1");
    for (const store of [failedStore]) {
      await withWorkspace(async (workspace) => {
        const result = await reviewPullRequest({
          ...baseOptions,
          workspace,
          gitRunner: frozenGit("head1"),
          api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) }),
          chain: chain(),
          independentReview: policy(),
          provenance: store,
          forgeKind: "gitea",
          engine: async (opts) => {
            await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
            return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
          },
        });
        expect(result).toEqual({ status: "posted" });
        expect(result.reason?.startsWith(INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX) ?? false).toBe(false);
      });
    }
    // unmapped writer
    const unmappedStore = new MemoryProvenanceStore();
    await unmappedStore.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "feature",
      headSha: "head1",
      contributors: [{ type: "opencode", model: "old/legacy-model" }],
      publisher: { type: "opencode", model: "old/legacy-model" },
      jobId: 2,
      jobKey: "k2",
      delivery: "d",
      jobKind: "implement",
    });
    await withWorkspace(async (workspace) => {
      const persisted: Array<{ kind: string; markdown?: string }> = [];
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        gitRunner: frozenGit("head1"),
        api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) }),
        chain: chain(),
        independentReview: policy(),
        provenance: unmappedStore,
        forgeKind: "gitea",
        persistResult: async (value) => {
          persisted.push(value as { kind: string; markdown?: string });
        },
        engine: async (opts) => {
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
        },
      });
      expect(result).toEqual({ status: "posted" });
      expect(result.reason?.startsWith(INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX) ?? false).toBe(false);
    });
    // unmapped reviewer candidate
    const unmappedCandidateStore = new MemoryProvenanceStore();
    await unmappedCandidateStore.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "feature",
      headSha: "head1",
      contributors: [{ ...OPUS_CLAUDE }],
      publisher: { ...OPUS_CLAUDE },
      jobId: 3,
      jobKey: "k3",
      delivery: "d",
      jobKind: "implement",
    });
    await withWorkspace(async (workspace) => {
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        gitRunner: frozenGit("head1"),
        api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) }),
        chain: [...chain(), { name: "new", type: "opencode", model: "new/model" }],
        independentReview: policy(),
        provenance: unmappedCandidateStore,
        forgeKind: "gitea",
        engine: async (opts) => {
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
        },
      });
      expect(result).toEqual({ status: "posted" });
      expect(result.reason?.startsWith(INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX) ?? false).toBe(false);
    });
  });

  test("old refusal stays kickable: same commit requeues into a real review", async () => {
    const legacyReason = `${INDEPENDENT_REVIEW_UNAVAILABLE_PREFIX} no eligible reviewer for head1 (writers: claude:claude-opus-5)`;
    expect(isTerminalSkipReason(legacyReason)).toBe(true);
    const store = new MemoryProvenanceStore();
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "feature",
      headSha: "head1",
      contributors: [{ ...OPUS_CLAUDE }, { ...GROK_OPENCODE }],
      publisher: { ...GROK_OPENCODE },
      jobId: 1,
      jobKey: "k",
      delivery: "d",
      jobKind: "implement",
    });
    await withWorkspace(async (workspace) => {
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        gitRunner: frozenGit("head1"),
        api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) }),
        chain: chain(),
        independentReview: policy(),
        provenance: store,
        forgeKind: "gitea",
        runnerSelection: "random-start",
        runnerRandom: () => 0,
        engine: async (opts) => {
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
        },
      });
      expect(result).toEqual({ status: "posted" });
    });
  });

  test("independent preference behaves the same on github", async () => {
    const store = new MemoryProvenanceStore();
    await store.confirmPublication({
      forge: "github",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "feature",
      headSha: "head1",
      contributors: [{ ...OPUS_CLAUDE }, { ...GROK_OPENCODE }],
      publisher: { ...GROK_OPENCODE },
      jobId: 1,
      jobKey: "k",
      delivery: "d",
      jobKind: "implement",
    });
    await withWorkspace(async (workspace) => {
      const persisted: Array<{ kind: string; markdown?: string }> = [];
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        gitRunner: frozenGit("head1"),
        api: independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) }),
        chain: chain(),
        independentReview: policy(),
        provenance: store,
        forgeKind: "github",
        runnerSelection: "random-start",
        runnerRandom: () => 0,
        persistResult: async (value) => {
          persisted.push(value as { kind: string; markdown?: string });
        },
        engine: async (opts) => {
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
        },
      });
      expect(result).toEqual({ status: "posted" });
      const markdown = persisted.find((p) => p.kind === "markdown")?.markdown ?? "";
      expect(markdown).toContain("Reviewer family also wrote this PR");
    });
  });
});

describe("reviewPullRequest independent selection with cooldowns", () => {
  const CODEX_COOLDOWN_RUNNER: NamedRunner = { name: "codex", type: "codex", model: "gpt-6", effort: "high" };
  const CLAUDE_API_COOLDOWN_RUNNER: NamedRunner = {
    name: "claude-api",
    type: "claude",
    model: "claude-opus-5",
    effort: "high",
  };
  const CLAUDE_COOLDOWN_RUNNER: NamedRunner = {
    name: "claude",
    type: "claude",
    model: "claude-opus-5",
    effort: "high",
  };
  const COOLDOWN_CHAIN = [CODEX_COOLDOWN_RUNNER, CLAUDE_API_COOLDOWN_RUNNER, CLAUDE_COOLDOWN_RUNNER];
  const COOLDOWN_POLICY = {
    enabled: true,
    groups: {
      claude: [{ type: "claude", model: "claude-opus-5" }],
      codex: [{ type: "codex", model: "gpt-6" }],
    },
  };
  const NOW = 1_700_000_000_000;

  async function claudeWrittenStore(): Promise<MemoryProvenanceStore> {
    const store = new MemoryProvenanceStore();
    await store.confirmPublication({
      forge: "gitea",
      owner: "kirmanak",
      repo: "demo",
      prNumber: 7,
      branch: "feature",
      headSha: "head1",
      contributors: [{ ...OPUS_CLAUDE }],
      publisher: { ...OPUS_CLAUDE },
      jobId: 1,
      jobKey: "k",
      delivery: "d",
      jobKind: "implement",
    });
    return store;
  }

  function reviewApi(): ReviewApi {
    return independentApi({ getPR: async () => makePR({ head: makeBranch({ ref: "feature", sha: "head1" }) }) });
  }

  test("cooled writer-family runner never pulls a writer ahead of a healthy independent reviewer", async () => {
    for (const draw of [0, 0.999999]) {
      const provenance = await claudeWrittenStore();
      const cooldowns = new RunnerCooldownStore();
      cooldowns.recordCredit("claude-api", { nowMs: NOW });
      await withWorkspace(async (workspace) => {
        const seen: string[] = [];
        const persisted: Array<{ kind: string; markdown?: string }> = [];
        const result = await reviewPullRequest({
          ...baseOptions,
          workspace,
          gitRunner: frozenGit("head1"),
          api: reviewApi(),
          chain: COOLDOWN_CHAIN,
          independentReview: COOLDOWN_POLICY,
          provenance,
          forgeKind: "gitea",
          runnerSelection: "random-start",
          runnerRandom: () => draw,
          runnerCooldowns: cooldowns,
          cooldownNowMs: () => NOW,
          persistResult: async (value) => {
            persisted.push(value as { kind: string; markdown?: string });
          },
          engine: async (opts) => {
            seen.push(opts.runnerName ?? opts.model);
            await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
            return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
          },
        });
        expect(result).toEqual({ status: "posted" });
        expect(seen).toEqual(["codex"]);
        const markdown = persisted.find((p) => p.kind === "markdown")?.markdown ?? "";
        expect(markdown).not.toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
      });
    }
  });

  test("cooled runner hop still reaches the writer family with the disclosure", async () => {
    const provenance = await claudeWrittenStore();
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordCredit("claude-api", { nowMs: NOW });
    await withWorkspace(async (workspace) => {
      const seen: string[] = [];
      const persisted: Array<{ kind: string; markdown?: string }> = [];
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        gitRunner: frozenGit("head1"),
        api: reviewApi(),
        chain: COOLDOWN_CHAIN,
        independentReview: COOLDOWN_POLICY,
        provenance,
        forgeKind: "gitea",
        runnerSelection: "random-start",
        runnerRandom: () => 0.999999,
        runnerCooldowns: cooldowns,
        cooldownNowMs: () => NOW,
        timeoutMs: 900_000,
        remainingLeaseMs: () => 900_000,
        persistResult: async (value) => {
          persisted.push(value as { kind: string; markdown?: string });
        },
        engine: async (opts) => {
          seen.push(opts.runnerName ?? opts.model);
          if (opts.runnerName === "codex") {
            return { status: "stuck", message: QUOTA_MESSAGE, quota: "resetting" };
          }
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
        },
      });
      expect(result).toEqual({ status: "posted" });
      expect(seen).toEqual(["codex", "claude"]);
      const markdown = persisted.find((p) => p.kind === "markdown")?.markdown ?? "";
      expect(markdown).toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
    });
  });

  test("only the independent reviewer cooled starts the first healthy writer-family runner", async () => {
    const provenance = await claudeWrittenStore();
    const cooldowns = new RunnerCooldownStore();
    cooldowns.recordCredit("codex", { nowMs: NOW });
    await withWorkspace(async (workspace) => {
      const seen: string[] = [];
      const persisted: Array<{ kind: string; markdown?: string }> = [];
      const result = await reviewPullRequest({
        ...baseOptions,
        workspace,
        gitRunner: frozenGit("head1"),
        api: reviewApi(),
        chain: COOLDOWN_CHAIN,
        independentReview: COOLDOWN_POLICY,
        provenance,
        forgeKind: "gitea",
        runnerSelection: "random-start",
        runnerRandom: () => 0.999999,
        runnerCooldowns: cooldowns,
        cooldownNowMs: () => NOW,
        persistResult: async (value) => {
          persisted.push(value as { kind: string; markdown?: string });
        },
        engine: async (opts) => {
          seen.push(opts.runnerName ?? opts.model);
          await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
          return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
        },
      });
      expect(result).toEqual({ status: "posted" });
      expect(seen).toEqual(["claude-api"]);
      const markdown = persisted.find((p) => p.kind === "markdown")?.markdown ?? "";
      expect(markdown).toContain(INDEPENDENT_REVIEW_FALLBACK_LINE);
    });
  });

  test("unknown writers still follow the random draw over healthy runners", async () => {
    for (const [draw, expected] of [
      [0, "codex"],
      [0.999999, "claude"],
    ] as const) {
      const cooldowns = new RunnerCooldownStore();
      cooldowns.recordCredit("claude-api", { nowMs: NOW });
      await withWorkspace(async (workspace) => {
        const seen: string[] = [];
        const result = await reviewPullRequest({
          ...baseOptions,
          workspace,
          gitRunner: frozenGit("head1"),
          api: reviewApi(),
          chain: COOLDOWN_CHAIN,
          independentReview: COOLDOWN_POLICY,
          provenance: new MemoryProvenanceStore(),
          forgeKind: "gitea",
          runnerSelection: "random-start",
          runnerRandom: () => draw,
          runnerCooldowns: cooldowns,
          cooldownNowMs: () => NOW,
          engine: async (opts) => {
            seen.push(opts.runnerName ?? opts.model);
            await writeFile(join(workspace, "JUMI_REVIEW.md"), "Looks good\n<!-- jumi-check: success -->");
            return { status: "ok", runner: { type: opts.type ?? "opencode", model: opts.model } };
          },
        });
        expect(result).toEqual({ status: "posted" });
        expect(seen).toEqual([expected]);
      });
    }
  });
});
