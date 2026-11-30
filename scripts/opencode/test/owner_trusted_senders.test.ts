import { describe, expect, test } from "bun:test";
import { isAutomergeLabelAdmitted } from "../src/automerge.ts";
import { requireSenderPush } from "../src/followup_webhook.ts";
import { effectiveGithubPolicyForRepo } from "../src/github_webhook.ts";
import { maybeTakeoverPr } from "../src/takeover.ts";
import { effectiveWorkerPolicyForRepo } from "../src/worker_webhook.ts";

type Scenario = {
  name: string;
  repoYaml: string | undefined | { throw: Error };
  ownerYaml: string | undefined | { throw: Error } | "missing-repo";
  env: readonly string[] | undefined;
  expected: string[];
  expectLookups: number | "per-candidate";
};

const CANDIDATES = ["alice", "bob", "carol"];
const WRITE_SET = new Set(["dave"]);

function yamlList(key: string, logins: string[]): string {
  return `${key}:\n${logins.map((l) => `  - ${l}`).join("\n")}\n`;
}

function repoYamlWith(trusted: string[] | undefined, extra = ""): string {
  let out = "";
  if (trusted !== undefined) out += yamlList("trusted_senders", trusted);
  if (extra) out += extra;
  if (!out) out = "mode: full\n";
  return out;
}

function makeApi(scenario: Scenario, opts?: { takeoverAuthors?: string[] }) {
  let lookups = 0;
  const repoEntry = scenario.repoYaml;
  const ownerEntry = scenario.ownerYaml;
  const takeoverAuthors = opts?.takeoverAuthors;
  const api = {
    getRepo: async (owner: string, repo: string) => {
      if (repo === "jumi-config" || repo === ".jumi") {
        if (ownerEntry === "missing-repo") {
          throw new Error("GitHub API GET https://example.test/repos/o/jumi-config → 404: not found");
        }
      }
      return { default_branch: "main" } as never;
    },
    getRepoFile: async (owner: string, repo: string, _path: string, _ref: string) => {
      if (repo === "jumi-config" || repo === ".jumi") {
        if (ownerEntry === undefined || ownerEntry === "missing-repo") return { found: false } as never;
        if (typeof ownerEntry === "object" && "throw" in ownerEntry) throw (ownerEntry as { throw: Error }).throw;
        return { found: true, content: ownerEntry as string } as never;
      }
      if (repoEntry === undefined) return { found: false } as never;
      if (typeof repoEntry === "object" && "throw" in repoEntry) throw (repoEntry as { throw: Error }).throw;
      let content = repoEntry as string;
      if (takeoverAuthors !== undefined) {
        // Ensure the takeover list is present for takeover tests without
        // changing the trusted_senders under test (unless the file is invalid).
        if (!content.includes("takeover_authors") && !content.includes("trusted_senders: nope")) {
          content += yamlList("takeover_authors", takeoverAuthors);
        }
      }
      return { found: true, content } as never;
    },
    getCollaboratorPermission: async (_o: string, _r: string, username: string) => {
      lookups += 1;
      const key = username.toLowerCase();
      if ([...WRITE_SET].some((w) => w.toLowerCase() === key)) {
        return { permission: "write", role_name: "write" } as never;
      }
      return { permission: "read", role_name: "read" } as never;
    },
    addIssueLabel: async () => undefined as never,
    addIssueAssignees: async () => undefined as never,
    listIssueTimeline: async (_o: string, _r: string, _n: number) => [] as never,
    getLookups: () => lookups,
    resetLookups: () => {
      lookups = 0;
    },
  };
  return api;
}

const SCENARIOS: Scenario[] = [
  {
    name: "owner list only",
    repoYaml: undefined,
    ownerYaml: yamlList("trusted_senders", ["alice", "bob"]),
    env: undefined,
    expected: ["alice", "bob"],
    expectLookups: 0,
  },
  {
    name: "repository replaces owner (wider)",
    repoYaml: repoYamlWith(["alice", "bob"]),
    ownerYaml: yamlList("trusted_senders", ["alice"]),
    env: undefined,
    expected: ["alice", "bob"],
    expectLookups: 0,
  },
  {
    name: "repository replaces owner (narrower)",
    repoYaml: repoYamlWith(["alice"]),
    ownerYaml: yamlList("trusted_senders", ["alice", "bob"]),
    env: undefined,
    expected: ["alice"],
    expectLookups: 0,
  },
  {
    name: "neither file nor env uses write access",
    repoYaml: undefined,
    ownerYaml: undefined,
    env: undefined,
    expected: ["dave"],
    expectLookups: "per-candidate",
  },
  {
    name: "env only",
    repoYaml: undefined,
    ownerYaml: undefined,
    env: ["alice", "bob"],
    expected: ["alice", "bob"],
    expectLookups: 0,
  },
  {
    name: "env plus owner (intersection)",
    repoYaml: undefined,
    ownerYaml: yamlList("trusted_senders", ["alice", "bob"]),
    env: ["alice", "bob", "carol"],
    expected: ["alice", "bob"],
    expectLookups: 0,
  },
  {
    name: "env plus repository (intersection)",
    repoYaml: repoYamlWith(["bob", "carol"]),
    ownerYaml: undefined,
    env: ["alice", "bob", "carol"],
    expected: ["bob", "carol"],
    expectLookups: 0,
  },
  {
    name: "disjoint env and owner admits nobody without lookup",
    repoYaml: undefined,
    ownerYaml: yamlList("trusted_senders", ["bob"]),
    env: ["alice"],
    expected: [],
    expectLookups: 0,
  },
  {
    name: "disjoint env and repository admits nobody without lookup",
    repoYaml: repoYamlWith(["bob"]),
    ownerYaml: undefined,
    env: ["alice"],
    expected: [],
    expectLookups: 0,
  },
  {
    name: "blank env treated as unset (owner applies)",
    repoYaml: undefined,
    ownerYaml: yamlList("trusted_senders", ["alice"]),
    env: [" ", ""],
    expected: ["alice"],
    expectLookups: 0,
  },
  {
    name: "blank env with neither file uses write access",
    repoYaml: undefined,
    ownerYaml: undefined,
    env: [" ", ""],
    expected: ["dave"],
    expectLookups: "per-candidate",
  },
  {
    name: "invalid repository falls back to valid owner",
    repoYaml: "trusted_senders: nope\n",
    ownerYaml: yamlList("trusted_senders", ["alice", "bob"]),
    env: undefined,
    expected: ["alice", "bob"],
    expectLookups: 0,
  },
  {
    name: "unreadable repository falls back to valid owner",
    repoYaml: { throw: new Error("GitHub API GET https://example.test/read → 500: boom") },
    ownerYaml: yamlList("trusted_senders", ["alice"]),
    env: undefined,
    expected: ["alice"],
    expectLookups: 0,
  },
  {
    name: "invalid repository plus owner plus env caps to intersection",
    repoYaml: "trusted_senders: nope\n",
    ownerYaml: yamlList("trusted_senders", ["alice", "bob"]),
    env: ["alice", "carol"],
    expected: ["alice"],
    expectLookups: 0,
  },
  {
    name: "owner file with forbidden additions key is invalid (write access)",
    repoYaml: undefined,
    ownerYaml: yamlList("trusted_senders", ["alice", "bob"]) + yamlList("additional_trusted_senders", ["alice"]),
    env: undefined,
    expected: ["dave"],
    expectLookups: "per-candidate",
  },
  {
    name: "owner file with forbidden setup key is invalid (write access)",
    repoYaml: undefined,
    ownerYaml: yamlList("trusted_senders", ["alice"]) + "setup:\n  run: make foo\n",
    env: undefined,
    expected: ["dave"],
    expectLookups: "per-candidate",
  },
  {
    name: "case-insensitive matching",
    repoYaml: undefined,
    ownerYaml: yamlList("trusted_senders", ["Alice"]),
    env: ["ALICE", "BOB"],
    expected: ["alice", "ALICE", "Alice"],
    expectLookups: 0,
  },
];

function admittedOf(expected: string[], login: string): boolean {
  return expected.some((e) => e.toLowerCase() === login.toLowerCase());
}

describe("owner trusted_senders at the four uses", () => {
  for (const scenario of SCENARIOS) {
    test(`implement (issue pickup): ${scenario.name}`, async () => {
      const api = makeApi(scenario);
      const logs: string[] = [];
      const base = {
        giteaUrl: "https://example.test",
        allowedOrgs: ["o"],
        allowedRepos: [] as string[],
        botUsername: "jumi",
        trustedSenderLogins: scenario.env,
        followupIgnoreLogins: [] as string[],
        ignoreConflictsLabel: "ignore-conflicts",
      };
      const policy = await effectiveGithubPolicyForRepo(api as never, "o", "r", "main", base as never, (m) =>
        logs.push(m)
      );
      const probed =
        scenario.name === "case-insensitive matching" ? ["alice", "ALICE", "Alice", "bob"] : [...CANDIDATES, "dave"];
      const admitted: string[] = [];
      api.resetLookups();
      for (const login of probed) {
        const decision = await requireSenderPush(
          { type: "enqueue" as const, job: { owner: "o", repo: "r" } },
          api as never,
          login,
          policy.trustedSenderLogins
        );
        if (decision.type === "enqueue") admitted.push(login);
      }
      const lookups = api.getLookups();
      for (const login of probed) {
        expect(admitted.includes(login)).toBe(admittedOf(scenario.expected, login));
      }
      if (scenario.expectLookups === 0) expect(lookups).toBe(0);
      else expect(lookups).toBe(probed.length);
      if (
        scenario.repoYaml !== undefined &&
        typeof scenario.repoYaml === "string" &&
        scenario.repoYaml.includes("nope")
      ) {
        expect(logs.some((m) => m.includes("invalid"))).toBe(true);
      }
      if (scenario.repoYaml !== undefined && typeof scenario.repoYaml === "object") {
        expect(logs.some((m) => m.includes("unreadable"))).toBe(true);
      }
    });

    test(`follow-up steering: ${scenario.name}`, async () => {
      const api = makeApi(scenario);
      const base = {
        giteaUrl: "https://example.test",
        allowedOrgs: ["o"],
        allowedRepos: [] as string[],
        botUsername: "jumi",
        trustedSenderLogins: scenario.env,
        followupIgnoreLogins: [] as string[],
        ignoreConflictsLabel: "ignore-conflicts",
      };
      const policy = await effectiveWorkerPolicyForRepo(api as never, "o", "r", "main", base as never);
      const probed =
        scenario.name === "case-insensitive matching" ? ["alice", "ALICE", "Alice", "bob"] : [...CANDIDATES, "dave"];
      const admitted: string[] = [];
      api.resetLookups();
      for (const login of probed) {
        const decision = await requireSenderPush(
          { type: "enqueue" as const, job: { owner: "o", repo: "r" } },
          api as never,
          login,
          policy.trustedSenderLogins
        );
        if (decision.type === "enqueue") admitted.push(login);
      }
      const lookups = api.getLookups();
      for (const login of probed) {
        expect(admitted.includes(login)).toBe(admittedOf(scenario.expected, login));
      }
      if (scenario.expectLookups === 0) expect(lookups).toBe(0);
      else expect(lookups).toBe(probed.length);
    });

    test(`takeover admission: ${scenario.name}`, async () => {
      // The takeover list itself is preloaded so an invalid repository file
      // still exercises the trust fallback (its entries are discarded, the
      // valid owner list applies).
      const api = makeApi(scenario, { takeoverAuthors: [...CANDIDATES, "dave"] });
      const probed =
        scenario.name === "case-insensitive matching" ? ["alice", "ALICE", "Alice", "bob"] : [...CANDIDATES, "dave"];
      const admitted: string[] = [];
      api.resetLookups();
      // Resolve once per login to mirror per-delivery reads; lookups only
      // happen when the effective list is unconfigured.
      for (const login of probed) {
        const outcome = await maybeTakeoverPr({
          api: api as never,
          forgeKind: "github",
          owner: "o",
          repo: "r",
          prNumber: 7,
          prAuthorLogin: login,
          defaultBranch: "main",
          botUsername: "jumi",
          trustedSenderLogins: scenario.env as never,
          takeoverAuthors: [...CANDIDATES, "dave"],
          log: () => undefined,
        });
        if (outcome.takeover) admitted.push(login);
      }
      const lookups = api.getLookups();
      // #1028 owner gate denies takeover when the owner file itself is invalid
      // (forbidden keys), without the collaborator fallback: no one is admitted
      // and no lookup runs. Other uses test the trust list directly (no gate),
      // so they still fall back to write access.
      const ownerDenied = scenario.name.includes("forbidden setup");
      // Invalid repository files discard the authors read: skip the authors
      // assertion there and only check the trust outcome via the preloaded list.
      // (Our preloaded list keeps authors, so the check below still applies.)
      for (const login of probed) {
        const want = ownerDenied ? false : admittedOf(scenario.expected, login);
        expect(admitted.includes(login)).toBe(want);
      }
      if (ownerDenied || scenario.expectLookups === 0) expect(lookups).toBe(0);
      else expect(lookups).toBe(probed.length);
    });

    test(`automerge label admission: ${scenario.name}`, async () => {
      const api = makeApi(scenario);
      const base = {
        giteaUrl: "https://example.test",
        allowedOrgs: ["o"],
        allowedRepos: [] as string[],
        botUsername: "jumi",
        trustedSenderLogins: scenario.env,
        followupIgnoreLogins: [] as string[],
        ignoreConflictsLabel: "ignore-conflicts",
      };
      const policy = await effectiveGithubPolicyForRepo(api as never, "o", "r", "main", base as never);
      const probed =
        scenario.name === "case-insensitive matching" ? ["alice", "ALICE", "Alice", "bob"] : [...CANDIDATES, "dave"];
      const admitted: string[] = [];
      api.resetLookups();
      for (const login of probed) {
        const timelineApi = {
          ...api,
          listIssueTimeline: async () =>
            [{ event: "labeled", label: { name: "automerge" }, actor: { login } }] as never,
        };
        const verdict = await isAutomergeLabelAdmitted({
          api: timelineApi as never,
          owner: "o",
          repo: "r",
          prNumber: 7,
          automergeLabel: "automerge",
          botUsername: "jumi",
          trustedSenderLogins: policy.trustedSenderLogins,
        });
        if (verdict.admitted) admitted.push(login);
      }
      const lookups = api.getLookups();
      for (const login of probed) {
        expect(admitted.includes(login)).toBe(admittedOf(scenario.expected, login));
      }
      if (scenario.expectLookups === 0) expect(lookups).toBe(0);
      else expect(lookups).toBe(probed.length);
    });
  }
});
