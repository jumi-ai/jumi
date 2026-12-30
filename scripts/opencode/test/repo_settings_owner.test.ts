import { describe, expect, test } from "bun:test";
import {
  effectiveCiGateWait,
  effectiveTimeoutMsForKind,
  hasRepoUnreadableMarker,
  isRepoUnreadableMergedLoad,
  isRetitleAdoptedPrsEnabled,
  isStrictBranchRefreshEnabled,
  loadRepoSettings,
  parseAndMergeOwnerRepoTexts,
  REPO_SETTINGS_REGISTRY,
} from "../src/repo_settings.ts";
import { invalidHeadSettingsFailure } from "../src/review.ts";

// One valid example per inheritable key (repo-only keys excluded from owner cases).
const examples: Record<string, { yaml: string; check: (s: any) => boolean }> = {
  allowed_runners: {
    yaml: "allowed_runners:\n  - primary\n",
    check: (s) => (s.allowedRunners ?? []).includes("primary"),
  },
  auto_rerun_flakes: { yaml: "auto_rerun_flakes: false\n", check: (s) => s.autoRerunFlakes === false },
  automerge: { yaml: "automerge: true\n", check: (s) => s.automerge === true },
  automerge_label: { yaml: "automerge_label: ship-it\n", check: (s) => s.automergeLabel === "ship-it" },
  automerge_method: { yaml: "automerge_method: squash\n", check: (s) => s.automergeMethod === "squash" },
  blocking_question_authors: {
    yaml: "blocking_question_authors:\n  - alice\n",
    check: (s) => (s.blockingQuestionAuthors ?? []).map((x: string) => x.toLowerCase()).includes("alice"),
  },
  blocking_risks: { yaml: "blocking_risks: false\n", check: (s) => s.blockingRisks === false },
  branch_prefix: { yaml: "branch_prefix: bot\n", check: (s) => s.branchPrefix === "bot" },
  ci_gate: { yaml: "ci_gate:\n  wait: all\n", check: (s) => s.ciGate?.wait === "all" },
  closing_keyword: { yaml: "closing_keyword: refs\n", check: (s) => s.closingKeyword === "refs" },
  commit_message: {
    yaml: 'commit_message: "chore: {title} (#{issue})"\n',
    check: (s) => typeof s.commitMessage === "string",
  },
  followup_ignore_logins: {
    yaml: "followup_ignore_logins:\n  - preview-bot\n",
    check: (s) => (s.followupIgnoreLogins ?? []).map((x: string) => x.toLowerCase()).includes("preview-bot"),
  },
  followup_on_risks: { yaml: "followup_on_risks: false\n", check: (s) => s.followupOnRisks === false },
  followup_on_suggestions: {
    yaml: "followup_on_suggestions: false\n",
    check: (s) => s.followupOnSuggestions === false,
  },
  ignore_conflicts_authors: {
    yaml: "ignore_conflicts_authors:\n  - alice\n",
    check: (s) => (s.ignoreConflictsAuthors ?? []).map((x: string) => x.toLowerCase()).includes("alice"),
  },
  ignore_conflicts_label: {
    yaml: "ignore_conflicts_label: skip-me\n",
    check: (s) => s.ignoreConflictsLabel === "skip-me",
  },
  maintainer_questions_hold_merge: {
    yaml: "maintainer_questions_hold_merge: false\n",
    check: (s) => s.maintainerQuestionsHoldMerge === false,
  },
  max_conflict_rounds: { yaml: "max_conflict_rounds: 3\n", check: (s) => s.maxConflictRounds === 3 },
  max_followup_rounds: { yaml: "max_followup_rounds: 3\n", check: (s) => s.maxFollowupRounds === 3 },
  max_new_issues_per_day: {
    yaml: "max_new_issues_per_day: 3\n",
    check: (s) => s.maxNewIssuesPerDay === 3,
  },
  max_open_prs: { yaml: "max_open_prs: 2\n", check: (s) => s.maxOpenPrs === 2 },
  max_suggestions: { yaml: "max_suggestions: 2\n", check: (s) => s.maxSuggestions === 2 },
  mode: { yaml: "mode: review-only\n", check: (s) => s.mode === "review-only" },
  no_automerge_label: { yaml: "no_automerge_label: hold-it\n", check: (s) => s.noAutomergeLabel === "hold-it" },
  pickup_label: { yaml: "pickup_label: pick-me\n", check: (s) => s.pickupLabel === "pick-me" },
  pr_title: { yaml: 'pr_title: "feat: {title}"\n', check: (s) => typeof s.prTitle === "string" },
  retitle_adopted_prs: { yaml: "retitle_adopted_prs: false\n", check: (s) => s.retitleAdoptedPrs === false },
  review_budget: {
    yaml: "review_budget:\n  max_files: 111\n",
    check: (s) => s.reviewBudget?.maxFiles === 111,
  },
  review_carry: { yaml: "review_carry: false\n", check: (s) => s.reviewCarry === false },
  review_drafts: { yaml: "review_drafts: true\n", check: (s) => s.reviewDrafts === true },
  review_last: { yaml: "review_last: true\n", check: (s) => s.reviewLast === true },
  strict_branch_refresh: {
    yaml: "strict_branch_refresh: true\n",
    check: (s) => s.strictBranchRefresh === true,
  },
  suggestions_hold_merge: {
    yaml: "suggestions_hold_merge: false\n",
    check: (s) => s.suggestionsHoldMerge === false,
  },
  takeover_authors: {
    yaml: "takeover_authors:\n  - alice\n",
    check: (s) => (s.takeoverAuthors ?? []).map((x: string) => x.toLowerCase()).includes("alice"),
  },
  timeouts: { yaml: "timeouts:\n  review: 11\n", check: (s) => s.timeouts?.review === 11 },
  trusted_senders: {
    yaml: "trusted_senders:\n  - alice\n",
    check: (s) => (s.trustedSenders ?? []).map((x: string) => x.toLowerCase()).includes("alice"),
  },
  worker_review_rules: { yaml: "worker_review_rules: false\n", check: (s) => s.workerReviewRules === false },
};

const repoOnlyKeys = new Set([
  "setup",
  "verify",
  "conflict_regenerate",
  "review_exclude",
  "additional_trusted_senders",
]);

describe("owner inheritance registry", () => {
  test("every registry key is covered", () => {
    const keys = new Set(REPO_SETTINGS_REGISTRY.map((d) => d.key));
    for (const key of Object.keys(examples)) expect(keys.has(key)).toBe(true);
    for (const def of REPO_SETTINGS_REGISTRY) {
      if (repoOnlyKeys.has(def.key)) continue;
      expect(examples[def.key]).toBeDefined();
    }
  });

  test("owner only, repo only, both, neither", () => {
    for (const [, ex] of Object.entries(examples)) {
      // Owner only: owner value applies.
      const ownerOnly = parseAndMergeOwnerRepoTexts(ex.yaml, undefined);
      expect(ownerOnly.ok).toBe(true);
      if (ownerOnly.ok) expect(ex.check((ownerOnly as any).settings)).toBe(true);

      // Repo only: repo value applies.
      const repoOnly = parseAndMergeOwnerRepoTexts(undefined, ex.yaml);
      expect(repoOnly.ok).toBe(true);
      if (repoOnly.ok) expect(ex.check((repoOnly as any).settings)).toBe(true);

      // Neither: defaults (example value absent).
      const neither = parseAndMergeOwnerRepoTexts(undefined, undefined);
      expect(neither.ok).toBe(true);
      if (neither.ok) expect(ex.check((neither as any).settings)).toBe(false);

      // Both: repo wins when both set the same key (replace semantics).
      // For union keys both contribute; for trusted the repository replaces the owner.
      const both = parseAndMergeOwnerRepoTexts(ex.yaml, ex.yaml);
      expect(both.ok).toBe(true);
      if (both.ok) expect(ex.check((both as any).settings)).toBe(true);
    }
  });

  test("repository replaces whole (except merging mappings)", () => {
    const merged = parseAndMergeOwnerRepoTexts(
      "takeover_authors:\n  - alice\nbranch_prefix: ownerx\n",
      "takeover_authors:\n  - bob\nbranch_prefix: repox\n"
    );
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect((merged.settings as any).takeoverAuthors).toEqual(["bob"]);
      expect((merged.settings as any).branchPrefix).toBe("repox");
    }
  });

  test("explicit false, 0 and [] override the owner value", () => {
    const falses = parseAndMergeOwnerRepoTexts("automerge: true\n", "automerge: false\n");
    expect(falses.ok && (falses as any).settings.automerge).toBe(false);
    const zero = parseAndMergeOwnerRepoTexts("max_suggestions: 5\n", "max_suggestions: 0\n");
    expect(zero.ok && (zero as any).settings.maxSuggestions).toBe(0);
    const empty = parseAndMergeOwnerRepoTexts("takeover_authors:\n  - alice\n", "takeover_authors: []\n");
    // [] is valid for takeover_authors and clears the owner list.
    expect(empty.ok && (empty as any).settings.takeoverAuthors).toEqual([]);
  });

  test("{} on a merging mapping keeps the inherited sub-keys", () => {
    const timeouts = parseAndMergeOwnerRepoTexts("timeouts:\n  review: 11\n  implement: 22\n", "timeouts: {}\n");
    expect(timeouts.ok).toBe(true);
    if (timeouts.ok) {
      expect((timeouts.settings as any).timeouts).toEqual({ review: 11, implement: 22 });
    }
    const budget = parseAndMergeOwnerRepoTexts(
      "review_budget:\n  max_files: 111\n  max_patch_bytes: 222\n",
      "review_budget: {}\n"
    );
    expect(budget.ok).toBe(true);
    if (budget.ok) {
      expect((budget.settings as any).reviewBudget).toEqual({ maxFiles: 111, maxPatchBytes: 222 });
    }
    const gate = parseAndMergeOwnerRepoTexts("ci_gate:\n  wait: all\n", "ci_gate: {}\n");
    expect(gate.ok).toBe(true);
    if (gate.ok) {
      expect((gate.settings as any).ciGate).toEqual({ wait: "all" });
    }
  });

  test("merging mappings merge sub-key by sub-key", () => {
    const timeouts = parseAndMergeOwnerRepoTexts(
      "timeouts:\n  review: 11\n  implement: 22\n",
      "timeouts:\n  review: 5\n"
    );
    expect(timeouts.ok).toBe(true);
    if (timeouts.ok) {
      expect((timeouts.settings as any).timeouts).toEqual({ review: 5, implement: 22 });
    }
  });

  test("cross-field collision from two valid files invalidates only the affected repo", () => {
    // Each file alone is valid (labels differ from the defaults).
    const ownerAlone = parseAndMergeOwnerRepoTexts("automerge_label: same\n", undefined);
    expect(ownerAlone.ok).toBe(true);
    const repoAlone = parseAndMergeOwnerRepoTexts(undefined, "no_automerge_label: same\n");
    expect(repoAlone.ok).toBe(true);
    // Together they collide.
    const both = parseAndMergeOwnerRepoTexts("automerge_label: same\n", "no_automerge_label: same\n");
    expect(both.ok).toBe(false);
    if (!both.ok) {
      expect(both.error).toContain("automerge_label");
      expect(both.error).toContain("no_automerge_label");
      expect(both.error).toContain("owner file");
      expect(both.error).toContain("repository file");
    }
    // Another repository without the repo key still merges fine with the same owner.
    const other = parseAndMergeOwnerRepoTexts("automerge_label: same\n", "automerge: true\n");
    expect(other.ok).toBe(true);
  });

  test("owner/repo label collision never widens repository mode/trust", async () => {
    const api = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config") return { found: true, content: "automerge_label: same\n" };
        return { found: true, content: "mode: off\ntrusted_senders:\n  - alice\nno_automerge_label: same\n" };
      },
    };
    const load = await loadRepoSettings(api as any, "o", "r", "main");
    expect(load.state).toBe("invalid");
    if (load.state === "invalid") {
      expect(load.error).toContain("owner file");
      const { loadEffectiveTrustedSenderLogins, loadRepoMode, repoMode, effectiveTrustedSenderLogins } = await import(
        "../src/repo_settings.ts"
      );
      expect(repoMode(load)).toBe("off");
      expect(effectiveTrustedSenderLogins(["alice", "bob"], load)).toEqual([]);
      // Loader-level paths deny too: an owner collision must not re-enable
      // the repository's `mode: off` or widen its narrow trust list.
      expect(await loadRepoMode(api as any, "o", "r", "main")).toBe("off");
      expect(await loadEffectiveTrustedSenderLogins(api as any, "o", "r", "main", ["alice", "bob"])).toEqual([]);
    }
  });

  test("repository-only keys come only from the repository file", () => {
    for (const key of ["setup", "verify", "conflict_regenerate", "review_exclude"]) {
      const yaml =
        key === "setup"
          ? "setup:\n  run: make\n"
          : key === "verify"
            ? "verify:\n  run: make check\n"
            : key === "conflict_regenerate"
              ? "conflict_regenerate:\n  - file: pnpm-lock.yaml\n    run: pnpm install\n"
              : 'review_exclude:\n  - "**/gen/**"\n';
      const owner = parseAndMergeOwnerRepoTexts(yaml, undefined);
      expect(owner.ok).toBe(false);
      if (!owner.ok) expect(owner.error).toContain("owner file");
    }
    const repo = parseAndMergeOwnerRepoTexts(undefined, "setup:\n  run: make\n");
    expect(repo.ok).toBe(true);
    if (repo.ok) expect((repo.settings as any).setup?.run).toBe("make");
  });

  test("deployment caps win over a raised repository value", () => {
    const merged = parseAndMergeOwnerRepoTexts("timeouts:\n  review: 99\n", "timeouts:\n  review: 99\n");
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      const load = { state: "valid" as const, ...(merged.settings as any) };
      // Base 10min, max 15min: 99min clamps to 15min.
      expect(effectiveTimeoutMsForKind(load, "review", 10 * 60 * 1000, 15 * 60 * 1000)).toBe(15 * 60 * 1000);
    }
  });

  test("repository mode full overrides owner off", () => {
    const merged = parseAndMergeOwnerRepoTexts("mode: off\n", "mode: full\n");
    expect(merged.ok).toBe(true);
    if (merged.ok) expect((merged.settings as any).mode).toBe("full");
    const ownerOnly = parseAndMergeOwnerRepoTexts("mode: off\n", undefined);
    expect(ownerOnly.ok && (ownerOnly as any).settings.mode).toBe("off");
  });

  test("head validation checks the effective result against the owner file", async () => {
    const api = {
      getPRFiles: async () => [{ filename: ".jumi.yml" }],
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config") return { found: true, content: "automerge_label: same\n" };
        return { found: true, content: "no_automerge_label: same\n" };
      },
      getRepo: async () => ({ default_branch: "main" }),
      getBranch: async () => ({ enableStatusCheck: true, requiredContexts: ["jumi/opencode-review"] }),
    };
    const failure = await invalidHeadSettingsFailure({
      api: api as any,
      owner: "o",
      repo: "r",
      prNumber: 7,
      headSha: "abc",
      baseBranch: "main",
      log: () => {},
    });
    expect(failure).toContain(".jumi.yml is invalid");
    expect(failure).toContain("owner file");
    expect(failure).toContain("repository file");
  });

  test("identical owner and repository texts still merge as (owner, repo)", async () => {
    const distinctApi = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config") return { found: true, content: "automerge: true\n" };
        return { found: true, content: "branch_prefix: repox\n" };
      },
    };
    const distinct = await loadRepoSettings(distinctApi as any, "o", "r", "main");
    expect(distinct.state).toBe("valid");
    if (distinct.state === "valid") {
      expect(distinct.automerge).toBe(true);
      expect(distinct.branchPrefix).toBe("repox");
    }
    const same = "automerge: true\nbranch_prefix: repox\n";
    const identicalApi = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async () => ({ found: true, content: same }),
    };
    const identical = await loadRepoSettings(identicalApi as any, "o", "r", "main");
    expect(identical.state).toBe("valid");
    if (identical.state === "valid") {
      expect(identical.automerge).toBe(true);
      expect(identical.branchPrefix).toBe("repox");
    }
  });

  test("identical owner and repository texts do not skip owner repo-only validation", async () => {
    const text = "setup:\n  run: make\n";
    const api = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async () => ({ found: true, content: text }),
    };
    // The pure merge still reports the owner error (validation is not skipped).
    const merged = parseAndMergeOwnerRepoTexts(text, text);
    expect(merged.ok).toBe(false);
    // The runtime load ignores the invalid owner file so it never widens the
    // repository's own restrictions: the repository file applies alone.
    const load = await loadRepoSettings(api as any, "o", "r", "main");
    expect(load.state).toBe("valid");
    if (load.state === "valid") expect((load as any).setup?.run).toBe("make");
  });

  test("invalid owner file never widens the repository mode/trust", async () => {
    const api = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config") return { found: true, content: "not: [valid\n" };
        return { found: true, content: "mode: off\ntrusted_senders:\n  - alice\n" };
      },
    };
    const load = await loadRepoSettings(api as any, "o", "r", "main");
    expect(load.state).toBe("valid");
    if (load.state === "valid") {
      const { repoMode, effectiveTrustedSenderLogins } = await import("../src/repo_settings.ts");
      expect(repoMode(load)).toBe("off");
      expect(effectiveTrustedSenderLogins(["alice", "bob"], load)).toEqual(["alice"]);
    }
  });

  test("owner repository-only key never widens the repository mode/trust", async () => {
    const api = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config") return { found: true, content: "setup:\n  run: make\n" };
        return { found: true, content: "mode: off\ntrusted_senders:\n  - alice\n" };
      },
    };
    // The pure merge still reports the owner error.
    expect(parseAndMergeOwnerRepoTexts("setup:\n  run: make\n", "mode: off\n").ok).toBe(false);
    const load = await loadRepoSettings(api as any, "o", "r", "main");
    expect(load.state).toBe("valid");
    if (load.state === "valid") {
      const { repoMode, effectiveTrustedSenderLogins } = await import("../src/repo_settings.ts");
      expect(repoMode(load)).toBe("off");
      expect(effectiveTrustedSenderLogins(["alice", "bob"], load)).toEqual(["alice"]);
    }
  });

  test("owner validation error never widens the repository mode/trust", async () => {
    const api = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config") return { found: true, content: "mode: bogus\n" };
        return { found: true, content: "mode: off\ntrusted_senders:\n  - alice\n" };
      },
    };
    // The pure merge still reports the owner error.
    expect(parseAndMergeOwnerRepoTexts("mode: bogus\n", "mode: off\n").ok).toBe(false);
    const load = await loadRepoSettings(api as any, "o", "r", "main");
    expect(load.state).toBe("valid");
    if (load.state === "valid") {
      const { repoMode, effectiveTrustedSenderLogins } = await import("../src/repo_settings.ts");
      expect(repoMode(load)).toBe("off");
      expect(effectiveTrustedSenderLogins(["alice", "bob"], load)).toEqual(["alice"]);
    }
  });

  test("invalid owner and invalid repository surfaces the repository error", async () => {
    const api = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config") return { found: true, content: "mode: bogus\n" };
        return { found: true, content: "trusted_senders: nope\n" };
      },
    };
    // The pure merge still reports the owner error (validation is not skipped).
    expect(parseAndMergeOwnerRepoTexts("mode: bogus\n", "trusted_senders: nope\n").ok).toBe(false);
    // The runtime load ignores the invalid owner file: the repository
    // file's own error surfaces, so loaders fail open exactly as if there
    // were no owner file (no deny, no widening).
    const load = await loadRepoSettings(api as any, "o", "r", "main");
    expect(load.state).toBe("invalid");
    if (load.state === "invalid") {
      expect(load.error).not.toContain("owner file");
      const { loadEffectiveTrustedSenderLogins, loadRepoMode, repoMode, effectiveTrustedSenderLogins } = await import(
        "../src/repo_settings.ts"
      );
      expect(repoMode(load)).toBe("full");
      expect(effectiveTrustedSenderLogins(["alice", "bob"], load)).toEqual(["alice", "bob"]);
      expect(await loadRepoMode(api as any, "o", "r", "main")).toBe("full");
      expect(await loadEffectiveTrustedSenderLogins(api as any, "o", "r", "main", ["alice", "bob"])).toEqual([
        "alice",
        "bob",
      ]);
    }
  });

  test("invalid repository with valid owner fails closed instead of failing open to full", async () => {
    // Schema validation error in the repository file with a valid owner
    // default: the merge stays invalid and names the owner file so mode
    // and trust readers deny (`off`/nobody) instead of failing open to
    // `full` and dropping the owner default.
    const schemaBad = parseAndMergeOwnerRepoTexts("mode: off\n", "mode: bogus\n");
    expect(schemaBad.ok).toBe(false);
    if (!schemaBad.ok) {
      expect(schemaBad.error).toContain("repository file");
      expect(schemaBad.error).toContain("owner file");
    }
    // YAML syntax error in the repository file behaves the same way.
    const syntaxBad = parseAndMergeOwnerRepoTexts("mode: off\n", "not: [valid\n");
    expect(syntaxBad.ok).toBe(false);
    if (!syntaxBad.ok) {
      expect(syntaxBad.error).toContain("repository file");
      expect(syntaxBad.error).toContain("owner file");
    }
    // Without an owner file the same repository error stays fail-open (no owner default to keep).
    const alone = parseAndMergeOwnerRepoTexts(undefined, "mode: bogus\n");
    expect(alone.ok).toBe(false);
    if (!alone.ok) expect(alone.error).not.toContain("owner file");
    const api = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config" || r === ".jumi")
          return { found: true, content: "mode: off\ntrusted_senders:\n  - alice\n  - bob\n" };
        return { found: true, content: "mode: bogus\n" };
      },
    };
    const load = await loadRepoSettings(api as any, "o", "r", "main");
    expect(load.state).toBe("invalid");
    if (load.state === "invalid") {
      expect(load.error).toContain("owner file");
      const { loadRepoMode, repoMode } = await import("../src/repo_settings.ts");
      // Mode fails closed (`off`), keeping the valid owner default instead
      // of failing open to `full`.
      expect(repoMode(load)).toBe("off");
      expect(await loadRepoMode(api as any, "o", "r", "main")).toBe("off");
      // Trust still falls back to the valid owner list (capped by the
      // deployment list), matching the documented invalid-file fallback.
      const {
        effectiveTrustedSenderLoginsWithOwner,
        loadEffectiveTrustedSenderLogins: loadOwnerAwareTrustedSenders,
        resolveEffectiveTrustedSenderLogins,
      } = await import("../src/owner_trust.ts");
      expect(await loadOwnerAwareTrustedSenders(api as any, "o", "r", "main", undefined)).toEqual(["alice", "bob"]);
      expect(await loadOwnerAwareTrustedSenders(api as any, "o", "r", "main", ["alice", "carol"])).toEqual(["alice"]);
      expect(await resolveEffectiveTrustedSenderLogins(api as any, "o", "r", undefined, load)).toEqual([
        "alice",
        "bob",
      ]);
      expect(effectiveTrustedSenderLoginsWithOwner(["alice", "carol"], load, ["alice", "bob"])).toEqual(["alice"]);
    }
  });

  test("unreadable repository file keeps safeguards against contrary owner values", async () => {
    const api = {
      getRepo: async (_o: string, _r: string) => ({ default_branch: "main" }),
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config") {
          return {
            found: true,
            content:
              "automerge: true\nci_gate:\n  wait: none\nretitle_adopted_prs: true\nstrict_branch_refresh: true\n",
          };
        }
        throw new Error("forge boom");
      },
    };
    const load = await loadRepoSettings(api as any, "o", "r", "main");
    expect(load.state).toBe("valid");
    if (load.state === "valid") {
      expect(isRepoUnreadableMergedLoad(load)).toBe(true);
      expect(hasRepoUnreadableMarker(load)).toBe(true);
      // No automerge schedule: automerge off and labels unmatchable.
      expect(load.automerge).toBe(false);
      // No adopted-PR retitle.
      expect(isRetitleAdoptedPrsEnabled(load)).toBe(false);
      // Required CI wait wins over owner none.
      expect(effectiveCiGateWait(load)).toBe("required");
      // No strict branch refresh.
      expect(isStrictBranchRefreshEnabled(load)).toBe(false);
    }
  });

  test("unreadable repository file with invalid owner denies with the owner error", async () => {
    const api = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config") return { found: true, content: "mode: bogus\n" };
        throw new Error("forge boom");
      },
    };
    const load = await loadRepoSettings(api as any, "o", "r", "main");
    expect(load.state).toBe("invalid");
    if (load.state === "invalid") {
      expect(load.error).toContain("owner file");
      // Marked as built in the unreadable-repository branch so strict
      // recovery withholds instead of treating this like a readable
      // invalid repository file (jumi#1443). The shared non-strict
      // helper stays false for invalid loads, so callers that do not
      // check `invalid` first (ci_wait_recovery) keep the documented
      // invalid treatment (mode off) instead of deferring forever;
      // only the strict-only marker sees this branch.
      expect(isRepoUnreadableMergedLoad(load)).toBe(false);
      expect(hasRepoUnreadableMarker(load)).toBe(true);
      const { repoMode } = await import("../src/repo_settings.ts");
      expect(repoMode(load)).toBe("off");
    }
  });

  test("owner lookup error fails closed instead of dropping owner entries", async () => {
    const boom = new Error("Gitea API GET https://example.invalid/api/v1/repos/o/jumi-config → 500: boom");
    // Owner branch lookup throws: the read throws, it must not silently
    // apply repo-only values (trusted_senders intersection / author unions).
    const lookupApi = {
      getRepo: async (_o: string, r: string) => {
        if (r === "jumi-config" || r === ".jumi") throw boom;
        return { default_branch: "main" };
      },
      getRepoFile: async () => ({ found: true, content: "automerge: true\n" }),
    };
    await expect(loadRepoSettings(lookupApi as any, "o", "r", "main")).rejects.toBe(boom);
    // Owner file read throws (non-404): same fail-closed throw.
    const readApi = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config" || r === ".jumi") throw boom;
        return { found: true, content: "automerge: true\n" };
      },
    };
    await expect(loadRepoSettings(readApi as any, "o", "r", "main")).rejects.toBe(boom);
    // A 404 owner lookup stays missing: repo-only values apply.
    const notFound = new Error("Gitea API GET https://example.invalid/api/v1/repos/o/jumi-config → 404: not found");
    const missingApi = {
      getRepo: async (_o: string, r: string) => {
        if (r === "jumi-config") throw notFound;
        return { default_branch: "main" };
      },
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config") throw new Error("must not read owner file");
        return { found: true, content: "automerge: true\n" };
      },
    };
    const load = await loadRepoSettings(missingApi as any, "o", "r", "main");
    expect(load.state).toBe("valid");
    if (load.state === "valid") expect(load.automerge).toBe(true);
  });

  test("owner lookup error denies in fallback readers instead of failing open", async () => {
    const boom = new Error("Gitea API GET https://example.invalid/api/v1/repos/o/jumi-config → 500: boom");
    const api = {
      getRepo: async (_o: string, r: string) => {
        if (r === "jumi-config" || r === ".jumi") throw boom;
        return { default_branch: "main" };
      },
      getRepoFile: async () => ({ found: true, content: "automerge: true\n" }),
    };
    const settings = await import("../src/repo_settings.ts");
    expect(settings.isOwnerFileUnreadableError(boom)).toBe(false);
    await expect(loadRepoSettings(api as any, "o", "r", "main")).rejects.toBe(boom);
    expect(settings.isOwnerFileUnreadableError(boom)).toBe(true);
    // Fallback readers deny instead of widening access by dropping owner entries.
    expect(await settings.loadRepoMode(api as any, "o", "r", "main")).toBe("off");
    expect(await settings.loadEffectiveTrustedSenderLogins(api as any, "o", "r", "main", ["alice"])).toEqual([]);
    const trust = await import("../src/owner_trust.ts");
    expect(await trust.loadEffectiveTrustedSenderLogins(api as any, "o", "r", "main", ["alice"])).toEqual([]);
    // The standalone owner trust read fails closed too: a forge error (not a 404)
    // throws the marked owner error instead of returning no owner list.
    await expect(trust.loadOwnerTrustedSenders(api as any, "o")).rejects.toBe(boom);
    expect(
      await trust.resolveEffectiveTrustedSenderLogins(api as any, "o", "r", ["alice"], { state: "missing" } as any)
    ).toEqual([]);
    expect(
      await trust.resolveEffectiveTrustedSenderLogins(api as any, "o", "r", ["alice"], {
        state: "invalid",
        error: 'owner file ".jumi.yml" is invalid: boom',
      } as any)
    ).toEqual([]);
    const { fallbackPolicyDeployment, resolveRepoPolicy } = await import("../src/repo_policy.ts");
    const policy = await resolveRepoPolicy(
      { api: api as any, owner: "o", repo: "r", ref: "main" },
      fallbackPolicyDeployment({ trustedSenderLogins: ["alice"] }),
      { onUnreadable: "fallback" }
    );
    expect(policy.status).toBe("unreadable");
    expect(policy.mode).toBe("off");
    expect(policy.trustedSenderLogins).toEqual([]);
    // Webhook early branches (no repo read) deny on an owner lookup error too.
    const { effectiveGithubPolicyForRepo } = await import("../src/github_webhook.ts");
    const ghBase = {
      trustedSenderLogins: ["alice"],
      followupIgnoreLogins: [],
      ignoreConflictsLabel: "ignore-conflicts",
      blockingQuestionAuthors: [],
      maxFollowupRounds: 0,
      maxConflictRounds: 0,
    } as never;
    const ghPolicy = await effectiveGithubPolicyForRepo(api as never, "o", "r", "", ghBase);
    expect(ghPolicy.trustedSenderLogins).toEqual([]);
    const { effectiveWorkerPolicyForRepo } = await import("../src/worker_webhook.ts");
    const workerPolicy = await effectiveWorkerPolicyForRepo(api as never, "o", "r", "", ghBase as never);
    expect(workerPolicy.trustedSenderLogins).toEqual([]);
    // A repository-file error with no owner file still fails open (not tagged).
    const repoBoom = new Error("forge exploded");
    const notFound = new Error("Gitea API GET https://example.invalid/api/v1/repos/o/jumi-config → 404: nope");
    const repoApi = {
      getRepo: async (_o: string, r: string) => {
        if (r === "jumi-config") throw notFound;
        return { default_branch: "main" };
      },
      getRepoFile: async (_o: string, r: string) => {
        if (r === "jumi-config") throw new Error("must not read owner file");
        throw repoBoom;
      },
    };
    expect(settings.isOwnerFileUnreadableError(repoBoom)).toBe(false);
    expect(await settings.loadRepoMode(repoApi as any, "o", "r", "main")).toBe("full");
    expect(await settings.loadEffectiveTrustedSenderLogins(repoApi as any, "o", "r", "main", ["alice"])).toEqual([
      "alice",
    ]);
    // Deny details: snapshot and default-branch loads surface an owner-named
    // invalid load (mode off, nobody trusted, CI required, no retitle, no
    // strict refresh); the remaining effective readers rethrow instead of
    // falling back to deployment-only values.
    const denySnap = settings.failOpenLoadFromSnapshot({ state: "threw", error: boom });
    expect(denySnap.state).toBe("invalid");
    if (denySnap.state === "invalid") expect(denySnap.error).toContain("owner file");
    expect(settings.repoMode(denySnap)).toBe("off");
    expect(settings.effectiveCiGateWait(denySnap)).toBe("required");
    expect(settings.isRetitleAdoptedPrsEnabled(denySnap)).toBe(false);
    expect(settings.isStrictBranchRefreshEnabled(denySnap)).toBe(false);
    const branchLoad = await settings.loadDefaultBranchSettings(api as any, "o", "r", "main");
    expect(branchLoad.load.state).toBe("invalid");
    if (branchLoad.load.state === "invalid") expect(branchLoad.load.error).toContain("owner file");
    await expect(settings.loadReviewDraftsEnabled(api as any, "o", "r", "main")).rejects.toBe(boom);
    await expect(settings.loadEffectiveBlockingQuestionAuthors(api as any, "o", "r", "main", [])).rejects.toBe(boom);
    await expect(settings.loadEffectiveFollowupIgnoreLogins(api as any, "o", "r", "main", [])).rejects.toBe(boom);
    await expect(settings.loadEffectiveIgnoreConflictsLabel(api as any, "o", "r", "main", "lbl")).rejects.toBe(boom);
    await expect(settings.loadEffectivePickupLabel(api as any, "o", "r", "main")).rejects.toBe(boom);
    await expect(settings.loadRepoConventions(api as any, "o", "r", "main")).rejects.toBe(boom);
    expect(await settings.resolveRepoMode(api as any, "o", "r")).toBe("off");
    await expect(
      settings.applyRepoChain({
        api: api as any,
        owner: "o",
        repo: "r",
        defaultBranch: "main",
        chain: [{ name: "primary" }],
        publish: async () => {},
      })
    ).rejects.toBe(boom);
    // Worker review-rules and strict-refresh guards also fail closed instead
    // of dropping owner narrowing: rules rethrow, refresh stays left.
    const { loadImplementReviewRules } = await import("../src/worker_review_rules.ts");
    await expect(
      loadImplementReviewRules({ api: api as any, owner: "o", repo: "r", defaultBranch: "main" })
    ).rejects.toBe(boom);
    const { isStrictRefreshLeftToAuthor } = await import("../src/strict_refresh.ts");
    expect(
      await isStrictRefreshLeftToAuthor(
        api as any,
        "o",
        "r",
        { number: 7, state: "open", head: { sha: "abc", repo: { full_name: "o/r" } } } as any,
        { botUsername: "jumi", defaultBranch: "main" }
      )
    ).toBe(true);
    // Conflict pickup/push ignore-label paths also fail closed instead of
    // proceeding with the deployment label that drops an owner-narrowed label.
    const { conflictJobIfUnmergeable } = await import("../src/pickup.ts");
    const pickupApi = {
      ...api,
      getPR: async () => ({
        number: 7,
        merged: false,
        state: "open",
        mergeable: false,
        user: { login: "someone" },
        head: { sha: "abc" },
        labels: [],
      }),
    };
    expect(
      await conflictJobIfUnmergeable(
        pickupApi as any,
        { owner: "o", repo: "r", defaultBranch: "main" } as any,
        7,
        () => {},
        { botUsername: "jumi" }
      )
    ).toBe(undefined);
    const { shouldEnqueuePushConflicts, shouldEnqueueSharedWaiterMerges } = await import("../src/push_webhook.ts");
    const pushPayload = {
      ref: "refs/heads/main",
      after: "abc123",
      repository: {
        full_name: "o/r",
        default_branch: "main",
        clone_url: "https://example.invalid/o/r.git",
        html_url: "https://example.invalid/o/r",
      },
      pusher: { login: "someone" },
    } as any;
    const pushPolicy = {
      botUsername: "jumi",
      allowedOrgs: ["o"],
      allowedRepos: [],
      giteaUrl: "https://example.invalid",
    } as any;
    const pushApi = {
      ...api,
      listOpenPulls: async () => [],
    };
    const pushDecision = await shouldEnqueuePushConflicts(pushPayload, pushPolicy, pushApi as any);
    expect(pushDecision.type).toBe("skip");
    if (pushDecision.type === "skip") expect(pushDecision.reason).toContain("unreadable");
    expect(
      await shouldEnqueueSharedWaiterMerges(pushPayload, { botUsername: "jumi" } as any, pushApi as any, undefined)
    ).toEqual([]);
    // Head validation fails closed on an owner lookup error.
    const headFailure = await invalidHeadSettingsFailure({
      api: api as any,
      owner: "o",
      repo: "r",
      prNumber: 7,
      headSha: "main",
      baseBranch: "main",
      changedFiles: [{ filename: ".jumi.yml" }],
      log: () => {},
    } as any);
    expect(headFailure).toContain(".jumi.yml is invalid:");
    expect(headFailure).toContain("owner file");
  });

  test("missing getRepo fails closed instead of skipping owner inheritance", async () => {
    // A settings read without the owner branch lookup would silently drop
    // `<owner>/jumi-config` entries (widening `trusted_senders`, losing union
    // authors), so it throws instead of returning repo-only values.
    const api = {
      getRepoFile: async () => ({ found: true, content: "automerge: true\n" }),
    };
    await expect(loadRepoSettings(api as any, "o", "r", "main")).rejects.toThrow("requires getRepo");
  });
});
