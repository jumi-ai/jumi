import { describe, expect, test } from "bun:test";
import { toTask as giteaToTask } from "../src/api.ts";
import { AUTOMERGE_REFUSED_MARKER, scheduleAutomergeForNewPr } from "../src/automerge.ts";
import {
  parseIssueLabelsEvidence,
  sameOverrideNames,
  unverifiedIssueOptOutNote,
  unverifiedIssuePreferenceNote,
} from "../src/automerge_open.ts";
import { JUMI_REVIEW_CONTEXT } from "../src/ci.ts";
import { toTask as githubToTask } from "../src/github_api.ts";
import { makeIssueApi } from "./fakes/forge.ts";
import { makeComment, makePR } from "./fixtures.ts";

type ForgePreset = "gitea" | "github";

interface OpeningOptions {
  forge?: ForgePreset;
  settings?: string | null | Array<string | null | Error>;
  ownerSettings?: string | null;
  issue?: unknown;
  issueError?: Error;
  copyMode?: "visible" | "delayed" | "fail";
  timeline?: unknown;
  failNote?: boolean;
  automergeEnabled?: boolean;
  automergeRepos?: readonly string[];
  trustedSenderLogins?: readonly string[];
}

interface OpeningHarness {
  calls: string[];
  scheduled: number[];
  notes: string[];
  addedLabels: string[];
  logs: string[];
  noteAttempts: number;
  schedule: () => Promise<{ scheduled: boolean }>;
}

function openingHarness(opts: OpeningOptions = {}): OpeningHarness {
  const forge = opts.forge ?? "gitea";
  const calls: string[] = [];
  const scheduled: number[] = [];
  const notes: string[] = [];
  const addedLabels: string[] = [];
  const logs: string[] = [];
  const state = {
    prLabels: [] as string[],
    settingsReads: 0,
    noteAttempts: 0,
  };
  const settingsQueue = Array.isArray(opts.settings) ? [...opts.settings] : undefined;
  const issueForTimeline = opts.issue;
  const issueLabelsForTimeline = (): string[] => {
    if (!issueForTimeline || typeof issueForTimeline !== "object") return [];
    const labels = (issueForTimeline as { labels?: unknown }).labels;
    if (!Array.isArray(labels)) return [];
    return labels
      .map((entry) =>
        typeof entry === "string"
          ? entry
          : entry && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string"
            ? (entry as { name: string }).name
            : ""
      )
      .filter((name) => name.trim().length > 0);
  };
  const base = makeIssueApi({
    getRepo: async (_owner: string, _repo: string) =>
      ({
        name: "demo",
        full_name: "kirmanak/demo",
        html_url: `https://${forge}.example.test/kirmanak/demo`,
        clone_url: `https://${forge}.example.test/kirmanak/demo.git`,
        default_branch: "main",
        owner: { login: "kirmanak" },
        private: false,
        ...(forge === "github"
          ? { allowAutoMerge: true, allowMergeCommit: true }
          : { defaultMergeStyle: "merge" as const }),
      }) as never,
    getIssue: async () => {
      calls.push("getIssue");
      if (opts.issueError) throw opts.issueError;
      return (opts.issue ?? { number: 12, labels: [] }) as never;
    },
    getPR: async (_owner: string, _repo: string, number: number) => {
      calls.push("getPR");
      return makePR({ number, labels: [...state.prLabels] as never });
    },
    getRepoFile: async (_owner: string, repo: string) => {
      calls.push("getRepoFile");
      if (repo === ".jumi" || repo === "jumi-config") {
        if (opts.ownerSettings !== undefined && opts.ownerSettings !== null) {
          return { found: true, content: opts.ownerSettings };
        }
        return { found: false };
      }
      if (settingsQueue) {
        state.settingsReads += 1;
        const next = settingsQueue.length > 1 ? settingsQueue.shift() : settingsQueue[0];
        if (next instanceof Error) throw next;
        if (next === null || next === undefined) return { found: false };
        return { found: true, content: next };
      }
      if (opts.settings === undefined || opts.settings === null) return { found: false };
      return { found: true, content: opts.settings as string };
    },
    getBranch: async () => ({
      protected: true,
      enableStatusCheck: true,
      requiredContexts: [JUMI_REVIEW_CONTEXT],
    }),
    scheduleAutoMerge: async (_owner: string, _repo: string, prNumber: number) => {
      calls.push("scheduleAutoMerge");
      scheduled.push(prNumber);
    },
    cancelAutoMerge: async () => false,
    findStickyIssueComment: async () => undefined,
    createIssueComment: async (_owner: string, _repo: string, _index: number, body: string) => {
      state.noteAttempts += 1;
      if (opts.failNote) throw new Error("comment write failed");
      notes.push(body);
      return makeComment({ body });
    },
    updateIssueComment: async (_owner: string, _repo: string, id: number, body: string) => {
      state.noteAttempts += 1;
      if (opts.failNote) throw new Error("comment write failed");
      notes.push(body);
      return makeComment({ id, body });
    },
    addIssueLabel: async (_owner: string, _repo: string, _number: number, label: string) => {
      calls.push("addIssueLabel");
      addedLabels.push(label);
      if (opts.copyMode === "fail") throw new Error("POST labels → 503: unavailable");
      if (opts.copyMode !== "delayed") state.prLabels.push(label);
      return {};
    },
    getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
  });
  const anyApi = base as unknown as Record<string, unknown>;
  anyApi["getPRFiles"] = async () => [];
  anyApi["listIssueTimeline"] = async () => {
    calls.push("listIssueTimeline");
    if (opts.timeline !== undefined) return opts.timeline as never;
    return issueLabelsForTimeline().map((name) => ({
      event: "labeled",
      label: { name },
      actor: { login: "alice" },
    })) as never;
  };
  if (opts.copyMode === undefined) {
    // Default to a visible copy: the forge returns the label after the POST.
    anyApi["addIssueLabel"] = async (_owner: string, _repo: string, _number: number, label: string) => {
      calls.push("addIssueLabel");
      addedLabels.push(label);
      state.prLabels.push(label);
      return {};
    };
  }
  const logsArray = logs;
  const harness: OpeningHarness = {
    calls,
    scheduled,
    notes,
    addedLabels,
    logs,
    get noteAttempts() {
      return state.noteAttempts;
    },
    schedule: async () => {
      const result = await scheduleAutomergeForNewPr({
        api: base as never,
        forgeKind: forge,
        owner: "kirmanak",
        repo: "demo",
        prNumber: 3,
        baseBranch: "main",
        automergeRepos: opts.automergeRepos,
        automergeEnabled: opts.automergeEnabled ?? true,
        trustedSenderLogins: opts.trustedSenderLogins ?? ["alice"],
        issueNumber: 12,
        botUsername: "jumi",
        log: (message: string) => logsArray.push(message),
      });
      return result;
    },
  };
  return harness;
}

describe("automerge opening decision", () => {
  for (const forge of ["gitea", "github"] as const) {
    test(`${forge}: readable issue with no overrides enables once on a repository opt-in`, async () => {
      const h = openingHarness({ forge, settings: "automerge: true\n", issue: { labels: ["jumi"] } });
      expect(await h.schedule()).toEqual({ scheduled: true });
      expect(h.scheduled).toEqual([3]);
      expect(h.notes).toEqual([]);
    });

    test(`${forge}: visible issue opt-in copies and schedules`, async () => {
      const h = openingHarness({
        forge,
        settings: "automerge: false\n",
        issue: { labels: ["AUTOMERGE"] },
        copyMode: "visible",
      });
      expect(await h.schedule()).toEqual({ scheduled: true });
      expect(h.addedLabels).toEqual(["automerge"]);
      expect(h.scheduled).toEqual([3]);
    });

    test(`${forge}: delayed issue opt-in copy still schedules`, async () => {
      const h = openingHarness({
        forge,
        settings: "automerge: false\n",
        issue: { labels: ["automerge"] },
        copyMode: "delayed",
      });
      expect(await h.schedule()).toEqual({ scheduled: true });
      expect(h.addedLabels).toEqual(["automerge"]);
      expect(h.scheduled).toEqual([3]);
    });

    test(`${forge}: confirmed issue opt-out copies and skips silently`, async () => {
      const h = openingHarness({
        forge,
        settings: "automerge: true\n",
        issue: { labels: ["no-automerge"] },
        copyMode: "visible",
      });
      expect(await h.schedule()).toEqual({ scheduled: false });
      expect(h.addedLabels).toEqual(["no-automerge"]);
      expect(h.scheduled).toEqual([]);
      expect(h.notes).toEqual([]);
    });

    for (const copyMode of ["delayed", "fail"] as const) {
      test(`${forge}: issue opt-out with ${copyMode} copy vetoes and posts one verification note`, async () => {
        const h = openingHarness({
          forge,
          settings: "automerge: true\n",
          issue: { labels: ["no-automerge"] },
          copyMode,
        });
        expect(await h.schedule()).toEqual({ scheduled: false });
        expect(h.scheduled).toEqual([]);
        expect(h.notes).toHaveLength(1);
        expect(h.notes[0]).toContain("could not be verified");
        expect(h.notes[0]).toContain("check the PR");
        expect(h.notes[0]).not.toContain(AUTOMERGE_REFUSED_MARKER);
      });
    }

    test(`${forge}: both issue override labels conflict with one note even when copy fails`, async () => {
      const h = openingHarness({
        forge,
        settings: "automerge: true\n",
        issue: { labels: ["automerge", "no-automerge"] },
        copyMode: "fail",
      });
      expect(await h.schedule()).toEqual({ scheduled: false });
      expect(h.scheduled).toEqual([]);
      expect(h.notes).toHaveLength(1);
      expect(h.notes[0]).toContain("both");
      expect(h.notes[0]).toContain("automerge");
      expect(h.notes[0]).toContain("no-automerge");
    });

    for (const issue of [
      { number: 12 },
      { number: 12, labels: null },
      { number: 12, labels: "automerge" },
      { number: 12, labels: [""] },
      { number: 12, labels: [{ name: "  " }] },
      { number: 12, labels: [null] },
      { number: 12, labels: [42] },
    ]) {
      test(`${forge}: malformed or missing issue labels fail closed with one verification note`, async () => {
        const h = openingHarness({ forge, settings: "automerge: true\n", issue });
        expect(await h.schedule()).toEqual({ scheduled: false });
        expect(h.scheduled).toEqual([]);
        expect(h.notes).toHaveLength(1);
        expect(h.notes[0]).toContain("could not be verified");
        expect(h.notes[0]).toContain("check the PR");
      });
    }

    test(`${forge}: unreadable issue read hides the preference and fails closed with one note`, async () => {
      const h = openingHarness({
        forge,
        settings: "automerge: true\n",
        issueError: new Error("GET /issues/12 → 503: unavailable"),
      });
      expect(await h.schedule()).toEqual({ scheduled: false });
      expect(h.scheduled).toEqual([]);
      expect(h.notes).toHaveLength(1);
      expect(h.notes[0]).toContain("could not be verified");
      expect(h.notes[0]).toContain("check the PR");
    });

    test(`${forge}: owner default override names apply and the repository name wins`, async () => {
      const ownerNames = "automerge: false\nautomerge_label: ship-it\nno_automerge_label: hold\n";
      const inherited = openingHarness({
        forge,
        ownerSettings: ownerNames,
        settings: null,
        issue: { labels: ["ship-it"] },
        copyMode: "visible",
      });
      expect(await inherited.schedule()).toEqual({ scheduled: true });
      expect(inherited.addedLabels).toEqual(["ship-it"]);

      const overridden = openingHarness({
        forge,
        ownerSettings: ownerNames,
        settings: "automerge: true\nno_automerge_label: stop\n",
        issue: { labels: ["hold"] },
        copyMode: "visible",
      });
      expect(await overridden.schedule()).toEqual({ scheduled: true });
      expect(overridden.addedLabels).toEqual([]);
    });

    test(`${forge}: unreadable settings hiding a custom name leave auto-merge off`, async () => {
      const h = openingHarness({
        forge,
        settings: [
          new Error("Gitea API GET contents/.jumi.yml → 503: unavailable"),
          "automerge: true\nno_automerge_label: hold\n",
        ],
        issue: { labels: ["hold"] },
        copyMode: "visible",
      });
      expect(await h.schedule()).toEqual({ scheduled: false });
      expect(h.scheduled).toEqual([]);
      expect(h.addedLabels).toEqual([]);
      expect(h.notes).toHaveLength(1);
      expect(h.notes[0]).toContain("could not be verified");
    });

    test(`${forge}: guarded owner-only fallback cannot establish names or schedule`, async () => {
      const h = openingHarness({
        forge,
        ownerSettings: "automerge: true\nautomerge_label: ship-it\nno_automerge_label: hold\n",
        settings: [new Error("Gitea API GET contents/.jumi.yml → 500: repository read failed")],
        issue: { labels: ["ship-it"] },
        copyMode: "visible",
      });
      expect(await h.schedule()).toEqual({ scheduled: false });
      expect(h.scheduled).toEqual([]);
      expect(h.notes).toHaveLength(1);
      expect(h.notes[0]).toContain("repository settings file could not be read");
    });

    test(`${forge}: changed override names between reads leave auto-merge off with one note`, async () => {
      const h = openingHarness({
        forge,
        settings: [
          "automerge: true\nautomerge_label: ship-it\nno_automerge_label: hold\n",
          "automerge: true\nautomerge_label: launch\nno_automerge_label: stop\n",
        ],
        issue: { labels: ["ship-it"] },
        copyMode: "visible",
      });
      expect(await h.schedule()).toEqual({ scheduled: false });
      expect(h.scheduled).toEqual([]);
      expect(h.addedLabels).toEqual(["ship-it"]);
      expect(h.notes).toHaveLength(1);
      expect(h.notes[0]).toContain("could not be verified");
    });

    test(`${forge}: note failure only logs and still leaves auto-merge off`, async () => {
      const h = openingHarness({
        forge,
        settings: "automerge: true\n",
        issue: { labels: ["no-automerge"] },
        copyMode: "delayed",
        failNote: true,
      });
      expect(await h.schedule()).toEqual({ scheduled: false });
      expect(h.scheduled).toEqual([]);
      expect(h.noteAttempts).toBe(1);
      expect(h.logs.some((line) => line.includes("automerge note failed"))).toBe(true);
    });

    test(`${forge}: missing optional settings with trusted default opt-in work`, async () => {
      const h = openingHarness({
        forge,
        settings: null,
        issue: { labels: ["automerge"] },
        copyMode: "delayed",
      });
      expect(await h.schedule()).toEqual({ scheduled: true });
      expect(h.scheduled).toEqual([3]);
    });

    test(`${forge}: disabled deployment stays disabled with a positive issue label`, async () => {
      const h = openingHarness({
        forge,
        settings: "automerge: true\n",
        issue: { labels: ["automerge"] },
        copyMode: "visible",
        automergeEnabled: false,
      });
      expect(await h.schedule()).toEqual({ scheduled: false });
      expect(h.scheduled).toEqual([]);
      expect(h.notes).toHaveLength(1);
      expect(h.notes[0]).toContain("JUMI_AUTOMERGE_ENABLED");
    });

    test(`${forge}: unset deployment list adds no restriction`, async () => {
      const h = openingHarness({
        forge,
        settings: "automerge: true\n",
        issue: { labels: [] },
        automergeRepos: undefined,
      });
      expect(await h.schedule()).toEqual({ scheduled: true });
      expect(h.scheduled).toEqual([3]);
    });
  }

  test("eligible opening leaves the existing empty-array labels accepted", async () => {
    const h = openingHarness({ settings: "automerge: true\n", issue: { labels: [] } });
    expect(await h.schedule()).toEqual({ scheduled: true });
    expect(h.scheduled).toEqual([3]);
  });
});

describe("automerge opening evidence helpers", () => {
  test("both forge adapters pass issue labels through to Task unchanged", () => {
    const base = {
      id: 1,
      number: 12,
      title: "Fix the thing",
      body: "body",
      state: "open",
      html_url: "https://forge.example.test/kirmanak/demo/issues/12",
      user: { login: "alice" },
      assignee: null,
      assignees: [],
      updated_at: "2026-05-23T00:00:00Z",
      created_at: "2026-05-23T00:00:00Z",
    };
    const cases: Array<Array<string | { name?: string }> | null | undefined> = [
      [],
      ["automerge"],
      [{ name: "no-automerge" }],
      null,
      undefined,
    ];
    for (const labels of cases) {
      expect(giteaToTask({ ...base, labels } as never).labels).toEqual(labels);
      expect(githubToTask({ ...base, labels } as never).labels).toEqual(labels);
    }
  });
  test("issue label parser accepts port strings, objects and an empty array", () => {
    expect(parseIssueLabelsEvidence([])).toEqual({ state: "known", labels: [] });
    expect(parseIssueLabelsEvidence(["automerge", { name: " ship-it " }])).toEqual({
      state: "known",
      labels: ["automerge", "ship-it"],
    });
  });

  test("issue label parser treats missing, null, malformed and blank evidence as unknown", () => {
    for (const raw of [undefined, null, "automerge", [""], ["  "], [{}], [{ name: "" }], [null], [1]]) {
      expect(parseIssueLabelsEvidence(raw).state).toBe("unknown");
    }
  });

  test("effective override names compare case-insensitively and require both names", () => {
    expect(
      sameOverrideNames(
        { automergeLabel: "Automerge", noAutomergeLabel: "No-Automerge" },
        { automergeLabel: "automerge", noAutomergeLabel: "no-automerge" }
      )
    ).toBe(true);
    expect(
      sameOverrideNames(
        { automergeLabel: "ship-it", noAutomergeLabel: "hold" },
        { automergeLabel: "ship-it", noAutomergeLabel: "stop" }
      )
    ).toBe(false);
    expect(sameOverrideNames(undefined, { automergeLabel: "automerge", noAutomergeLabel: "no-automerge" })).toBe(false);
  });

  test("verification notes are ordinary notes that tell a person to check the PR", () => {
    for (const note of [unverifiedIssuePreferenceNote(), unverifiedIssueOptOutNote("no-automerge")]) {
      expect(note).toContain("could not be verified");
      expect(note).toContain("check the PR");
      expect(note).not.toContain(AUTOMERGE_REFUSED_MARKER);
    }
  });
});
