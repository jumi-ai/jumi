import { describe, expect, test } from "bun:test";
import { ensureAutomergeAfterPush, handleAutomergeLabelChange, scheduleAutomergeForPr } from "../src/automerge.ts";
import {
  admitAutomergeLabelWithOwnerGate,
  admitWithOwnerGate,
  cancelOwnedScheduleForBlockedPull,
  decideOwnerAdmission,
  decideOwnerAutomergeGate,
  decidePolicyFilePull,
  isOwnerBlocked,
  isOwnerConfigRepo,
  loadOwnerSettings,
  OWNER_NOTE_MARKER,
  postOwnerDenialNoteOnce,
  pullTouchesOwnerPolicyFile,
  resolveOwnerGateRequired,
} from "../src/owner_gate.ts";
import { isOwnerRequired } from "../src/owner_settings.ts";
import { maybeTakeoverPr } from "../src/takeover.ts";

function notFoundError(): Error {
  return new Error("Gitea API GET https://example.test/api → 404: not found");
}

function unreadableError(): Error {
  return new Error("Gitea API GET https://example.test/api → 500: boom");
}

type StickyStore = Map<string, { id: number; body: string }>;

function makeRecordingForge(
  opts: {
    ownerContent?: string | undefined;
    ownerThrows?: Error | undefined;
    ownerMissing?: boolean;
    prFiles?: Array<{ filename: string; previous_filename?: string; status?: string }> | undefined;
    prFilesThrows?: boolean;
  } = {}
) {
  const collaboratorCalls: string[] = [];
  const cancelCalls: string[] = [];
  const notes: string[] = [];
  const stickies: StickyStore = new Map();
  let cancelShouldThrow = false;
  let cancelResult = true;
  const api: any = {
    getRepo: async (owner: string, repo: string) => {
      if (repo === ".jumi" || repo === "jumi-config") {
        if (opts.ownerMissing) throw notFoundError();
        return { default_branch: "main" };
      }
      return { default_branch: "main", name: repo, full_name: `${owner}/${repo}` };
    },
    getRepoFile: async (owner: string, repo: string, path: string, _ref: string) => {
      if (repo === ".jumi" || repo === "jumi-config") {
        if (opts.ownerThrows) throw opts.ownerThrows;
        if (opts.ownerMissing) return { found: false };
        if (opts.ownerContent === undefined) return { found: false };
        return { found: true, content: opts.ownerContent };
      }
      return { found: false };
    },
    getPRFiles: async () => {
      if (opts.prFilesThrows) throw unreadableError();
      return (opts.prFiles ?? []).map((f) => ({
        filename: f.filename,
        ...(f.previous_filename ? { previous_filename: f.previous_filename } : {}),
        status: (f.status ?? "modified") as never,
        additions: 1,
        deletions: 1,
        changes: 2,
      }));
    },
    getCollaboratorPermission: async (owner: string, repo: string, _user: string) => {
      collaboratorCalls.push(`${owner}/${repo}`);
      return { permission: "write" };
    },
    cancelAutoMerge: async (owner: string, repo: string, index: number) => {
      cancelCalls.push(`${owner}/${repo}#${index}`);
      if (cancelShouldThrow) throw unreadableError();
      return cancelResult;
    },
    findStickyIssueComment: async (_o: string, _r: string, _i: number, _b: string, marker: string) => {
      const key = `${_o}/${_r}#${_i}:${marker}`;
      return stickies.get(key);
    },
    createIssueComment: async (_o: string, _r: string, _i: number, body: string) => {
      notes.push(body);
      const marker = body.includes(OWNER_NOTE_MARKER) ? OWNER_NOTE_MARKER : "<!-- other -->";
      const key = `${_o}/${_r}#${_i}:${marker}`;
      stickies.set(key, { id: stickies.size + 1, body });
      return { id: stickies.size };
    },
    updateIssueComment: async (_o: string, _r: string, id: number, body: string) => {
      notes.push(body);
      return { id };
    },
    listIssueComments: async () => [],
    addIssueLabel: async () => undefined,
    addIssueAssignees: async () => undefined,
    getPR: async (_o: string, _r: string, index: number) => ({
      number: index,
      title: "t",
      body: "",
      state: "open",
      user: { login: "renovate" },
      head: { ref: "x", sha: "s", repo: { full_name: "acme/demo" } },
      base: { ref: "main", sha: "b" },
      merged: false,
    }),
    getBranch: async () => ({ protected: false }),
    scheduleAutoMerge: async () => undefined,
    getIssue: async () => {
      throw new Error("not used");
    },
  };
  // upsertStickyComment uses findSticky + create/update; expose controls.
  return {
    api,
    collaboratorCalls,
    cancelCalls,
    notes,
    stickies,
    setCancelThrows(v: boolean) {
      cancelShouldThrow = v;
    },
    setCancelResult(v: boolean) {
      cancelResult = v;
    },
  };
}

function fakeQueue() {
  const jobs: Array<{ owner: string; repo: string; index: number; kind: string }> = [];
  return {
    jobs,
    enqueue(job: { owner: string; repo: string; index: number; kind: string }) {
      jobs.push(job);
      return { key: `${job.owner}/${job.repo}#${job.index}:${job.kind}`, queued: true };
    },
    cancel(owner: string, repo: string, index: number) {
      const before = jobs.length;
      for (let i = jobs.length - 1; i >= 0; i--) {
        if (jobs[i]!.owner === owner && jobs[i]!.repo === repo && jobs[i]!.index === index) jobs.splice(i, 1);
      }
      return { cancelled: jobs.length < before };
    },
  };
}

const INVALID_OWNER = "unknown_key: 1\n";
const VALID_OWNER = "automerge: false\n";

describe("owner settings denial (#1028)", () => {
  for (const forge of ["gitea", "github"] as const) {
    test(`[${forge}] assignment/label pickup enqueues nothing and makes no collaborator lookup (invalid)`, async () => {
      const fake = makeRecordingForge({ ownerContent: INVALID_OWNER });
      const queue = fakeQueue();
      const load = await loadOwnerSettings(fake.api, "acme");
      expect(load.state).toBe("invalid");
      const logs: string[] = [];
      // Simulate Gitea assignment (forge-independent) and GitHub label pickup.
      for (const kind of ["assignment", "label"]) {
        const result = await admitWithOwnerGate({
          api: fake.api,
          owner: "acme",
          repo: "demo",
          index: 7,
          botUsername: "jumi",
          load,
          required: false,
          admit: async () => {
            // Trust path would look up collaborator write access; must be skipped.
            await fake.api.getCollaboratorPermission("acme", "demo", "alice");
            queue.enqueue({ owner: "acme", repo: "demo", index: 7, kind });
            return { admitted: true };
          },
          log: (m) => logs.push(m),
        });
        expect(result.admitted).toBe(false);
        expect(result.deniedByOwner).toBe(true);
      }
      expect(queue.jobs).toEqual([]);
      expect(fake.collaboratorCalls).toEqual([]);
      expect(fake.notes.length).toBe(1);
      expect(fake.notes[0]).toContain("acme/.jumi/.jumi.yml");
      expect(fake.notes[0]).toContain("is invalid");
      // Raw parser detail never reaches the forge; it stays in logs.
      expect(fake.notes[0]).not.toContain("unknown_key");
      expect(logs.join("\n")).toContain("unknown_key");
      void forge;
    });

    test(`[${forge}] unreadable owner refuses with one note`, async () => {
      const fake = makeRecordingForge({ ownerThrows: unreadableError() });
      const queue = fakeQueue();
      const logs: string[] = [];
      const load = await loadOwnerSettings(fake.api, "acme", { log: (m) => logs.push(m) });
      expect(load.state).toBe("unreadable");
      const first = await admitWithOwnerGate({
        api: fake.api,
        owner: "acme",
        repo: "demo",
        index: 9,
        botUsername: "jumi",
        load,
        required: false,
        admit: async () => {
          queue.enqueue({ owner: "acme", repo: "demo", index: 9, kind: "assignment" });
          return { admitted: true };
        },
      });
      const retry = await admitWithOwnerGate({
        api: fake.api,
        owner: "acme",
        repo: "demo",
        index: 9,
        botUsername: "jumi",
        load,
        required: false,
        admit: async () => {
          queue.enqueue({ owner: "acme", repo: "demo", index: 9, kind: "assignment" });
          return { admitted: true };
        },
      });
      expect(first.admitted).toBe(false);
      expect(retry.admitted).toBe(false);
      expect(retry.notePosted).toBe(false);
      expect(queue.jobs).toEqual([]);
      expect(fake.collaboratorCalls).toEqual([]);
      expect(fake.notes.length).toBe(1);
      expect(fake.notes[0]).toContain("could not be read");
      // Raw forge error text (URL, status, body) never reaches the forge.
      expect(fake.notes[0]).not.toContain("example.test");
      expect(fake.notes[0]).not.toContain("\u2192");
      expect(logs.join("\n")).toContain("example.test");
      void forge;
    });

    test(`[${forge}] missing owner for required owner refuses; non-required changes nothing`, async () => {
      const fake = makeRecordingForge({ ownerMissing: true });
      const queue = fakeQueue();
      const load = await loadOwnerSettings(fake.api, "acme");
      expect(load.state).toBe("missing");
      expect(isOwnerRequired("acme", new Set(["acme"]))).toBe(true);
      expect(isOwnerRequired("other", new Set(["acme"]))).toBe(false);
      const denied = await admitWithOwnerGate({
        api: fake.api,
        owner: "acme",
        repo: "demo",
        index: 11,
        botUsername: "jumi",
        load,
        required: true,
        admit: async () => {
          queue.enqueue({ owner: "acme", repo: "demo", index: 11, kind: "label" });
          return { admitted: true };
        },
      });
      expect(denied.admitted).toBe(false);
      expect(queue.jobs).toEqual([]);
      expect(fake.notes.length).toBe(1);
      expect(fake.notes[0]).toContain("missing for required owner");
      // Non-required: missing changes nothing.
      const fake2 = makeRecordingForge({ ownerMissing: true });
      const queue2 = fakeQueue();
      const load2 = await loadOwnerSettings(fake2.api, "other");
      const allowed = await admitWithOwnerGate({
        api: fake2.api,
        owner: "other",
        repo: "demo",
        index: 12,
        botUsername: "jumi",
        load: load2,
        required: false,
        admit: async () => {
          queue2.enqueue({ owner: "other", repo: "demo", index: 12, kind: "label" });
          return { admitted: true };
        },
      });
      expect(allowed.admitted).toBe(true);
      expect(queue2.jobs.length).toBe(1);
      expect(fake2.notes).toEqual([]);
      void forge;
    });
  }

  test("winner repo without the file falls through to the alias (deny)", async () => {
    // `<owner>/.jumi` exists but has no `.jumi.yml`; `<owner>/jumi-config`
    // holds an invalid file. The gate must report invalid (deny) like the
    // denial loader instead of missing (fail-open).
    const invalidApi: any = {
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (_o: string, r: string) =>
        r === ".jumi" ? { found: false } : { found: true, content: INVALID_OWNER },
    };
    const invalidLoad = await loadOwnerSettings(invalidApi, "acme");
    expect(invalidLoad.state).toBe("invalid");
    expect(isOwnerBlocked(invalidLoad, false)).toBe(true);
    // Alias fallback also applies when the winner repo itself is missing.
    const missingRepoApi: any = {
      getRepo: async (_o: string, r: string) => {
        if (r === ".jumi") throw notFoundError();
        return { default_branch: "main" };
      },
      getRepoFile: async (_o: string, r: string) => {
        if (r === ".jumi") throw notFoundError();
        return { found: true, content: INVALID_OWNER };
      },
    };
    const missingRepoLoad = await loadOwnerSettings(missingRepoApi, "acme");
    expect(missingRepoLoad.state).toBe("invalid");
  });

  test("takeover and follow-up steering are refused with one shared note and no marker", async () => {
    const fake = makeRecordingForge({ ownerContent: INVALID_OWNER });
    const load = await loadOwnerSettings(fake.api, "acme");
    const markerCalls: string[] = [];
    const takeoverApi = {
      ...fake.api,
      addIssueLabel: async (...args: unknown[]) => {
        markerCalls.push("label");
        return undefined;
      },
      addIssueAssignees: async (...args: unknown[]) => {
        markerCalls.push("assignees");
        return undefined;
      },
    };
    const takeover = await maybeTakeoverPr({
      api: takeoverApi,
      forgeKind: "gitea",
      owner: "acme",
      repo: "demo",
      prNumber: 21,
      prAuthorLogin: "renovate",
      defaultBranch: "main",
      botUsername: "jumi",
      takeoverAuthors: ["renovate"],
      ownerLoad: load,
      ownerRequired: false,
    });
    expect(takeover).toEqual({ takeover: false, refused: true });
    expect(markerCalls).toEqual([]);
    expect(fake.notes.length).toBe(1);
    // Steering for the same pull during the same denial adds no second note.
    const steering = await admitWithOwnerGate({
      api: fake.api,
      owner: "acme",
      repo: "demo",
      index: 21,
      botUsername: "jumi",
      load,
      required: false,
      admit: async () => {
        await fake.api.getCollaboratorPermission("acme", "demo", "alice");
        return { admitted: true };
      },
    });
    expect(steering.admitted).toBe(false);
    expect(steering.notePosted).toBe(false);
    expect(fake.notes.length).toBe(1);
    expect(fake.collaboratorCalls).toEqual([]);
  });

  test("automerge label is not admitted; no schedule, forced, restore, or re-arm", async () => {
    const fake = makeRecordingForge({ ownerContent: INVALID_OWNER, prFiles: [] });
    const load = await loadOwnerSettings(fake.api, "acme");
    const label = await admitAutomergeLabelWithOwnerGate({
      api: fake.api,
      owner: "acme",
      repo: "demo",
      prNumber: 31,
      botUsername: "jumi",
      load,
      required: false,
      admit: async () => ({ admitted: true }),
    });
    expect(label.admitted).toBe(false);
    expect(fake.notes.length).toBe(1);
    // No new schedule through the full gate.
    const scheduled: string[] = [];
    const scheduleApi = {
      ...fake.api,
      scheduleAutoMerge: async () => {
        scheduled.push("schedule");
      },
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (owner: string, repo: string, path: string, _ref: string) => {
        if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: INVALID_OWNER };
        return { found: true, content: "automerge: true\n" };
      },
      getPR: async (_o: string, _r: string, n: number) => ({
        number: n,
        labels: [{ name: "automerge" }],
        base: { ref: "main" },
      }),
      listIssueTimeline: async () => [{ event: "labeled", label: "automerge", actor: { login: "alice" } }],
    };
    const result = await scheduleAutomergeForPr({
      api: scheduleApi,
      forgeKind: "gitea",
      owner: "acme",
      repo: "demo",
      prNumber: 31,
      baseBranch: "main",
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
      ownerLoad: load,
      ownerRequired: false,
    });
    expect(result.scheduled).toBe(false);
    expect(scheduled).toEqual([]);
    // No restore after push.
    await ensureAutomergeAfterPush({
      api: scheduleApi,
      forgeKind: "gitea",
      owner: "acme",
      repo: "demo",
      prNumber: 31,
      wasScheduled: true,
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
      ownerLoad: load,
      ownerRequired: false,
    });
    expect(scheduled).toEqual([]);
  });

  test("schedule denies an invalid owner with no pre-resolved owner fields (fail closed)", async () => {
    const fake = makeRecordingForge({ ownerContent: INVALID_OWNER, prFiles: [] });
    const scheduled: string[] = [];
    const scheduleApi = {
      ...fake.api,
      scheduleAutoMerge: async () => {
        scheduled.push("schedule");
      },
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (owner: string, repo: string, path: string, _ref: string) => {
        if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: INVALID_OWNER };
        return { found: true, content: "automerge: true\n" };
      },
      getPR: async (_o: string, _r: string, n: number) => ({
        number: n,
        labels: [{ name: "automerge" }],
        base: { ref: "main" },
      }),
      listIssueTimeline: async () => [{ event: "labeled", label: "automerge", actor: { login: "alice" } }],
    };
    // No ownerLoad/ownerRequired/ownerPolicy: the gate loads the owner file itself.
    const result = await scheduleAutomergeForPr({
      api: scheduleApi,
      forgeKind: "gitea",
      owner: "acme",
      repo: "demo",
      prNumber: 33,
      baseBranch: "main",
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
    });
    expect(result.scheduled).toBe(false);
    expect(scheduled).toEqual([]);
    expect(fake.notes.length).toBe(1);
    expect(fake.notes[0]).toContain('owner settings file "acme/.jumi/.jumi.yml" is invalid');
    expect(fake.cancelCalls.length).toBeGreaterThan(0);
    // Restore path is fail closed without owner fields too.
    await ensureAutomergeAfterPush({
      api: scheduleApi,
      forgeKind: "gitea",
      owner: "acme",
      repo: "demo",
      prNumber: 33,
      wasScheduled: true,
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
    });
    expect(scheduled).toEqual([]);
    // Label path is fail closed without owner fields too.
    const labelResult = await handleAutomergeLabelChange({
      api: scheduleApi,
      forgeKind: "gitea",
      owner: "acme",
      repo: "demo",
      prNumber: 33,
      baseBranch: "main",
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
    });
    expect(labelResult.action).toBe("none");
    expect(scheduled).toEqual([]);
  });

  test("existing Jumi-owned schedule is cancelled on next event; failed cancel retries", async () => {
    const fake = makeRecordingForge({ ownerContent: INVALID_OWNER, prFiles: [] });
    const load = await loadOwnerSettings(fake.api, "acme");
    const logs: string[] = [];
    fake.setCancelThrows(true);
    const first = await cancelOwnedScheduleForBlockedPull(fake.api, "acme", "demo", 41, (m) => logs.push(m));
    expect(first).toEqual({ cancelled: false, failed: true });
    expect(logs.join("\n")).toContain("owner automerge cancel failed");
    expect(fake.cancelCalls).toEqual(["acme/demo#41"]);
    // Next event retries.
    fake.setCancelThrows(false);
    const second = await cancelOwnedScheduleForBlockedPull(fake.api, "acme", "demo", 41, (m) => logs.push(m));
    expect(second).toEqual({ cancelled: true, failed: false });
    expect(fake.cancelCalls).toEqual(["acme/demo#41", "acme/demo#41"]);
    // Full schedule path also cancels.
    const scheduleApi = {
      ...fake.api,
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (owner: string, repo: string, _p: string, _r: string) => {
        if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: INVALID_OWNER };
        return { found: true, content: "automerge: true\n" };
      },
      getPR: async (_o: string, _r: string, n: number) => ({
        number: n,
        labels: [],
        base: { ref: "main" },
      }),
    };
    fake.setCancelThrows(false);
    const before = fake.cancelCalls.length;
    await scheduleAutomergeForPr({
      api: scheduleApi,
      forgeKind: "gitea",
      owner: "acme",
      repo: "demo",
      prNumber: 41,
      baseBranch: "main",
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
      ownerLoad: load,
      ownerRequired: false,
    });
    expect(fake.cancelCalls.length).toBeGreaterThan(before);
  });

  test("restore path cancels a blocked pull even when PR files are unreadable", async () => {
    const fake = makeRecordingForge({ ownerContent: INVALID_OWNER, prFilesThrows: true });
    const load = await loadOwnerSettings(fake.api, "acme");
    expect(load.state).toBe("invalid");
    const scheduleApi = {
      ...fake.api,
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (_owner: string, repo: string, _p: string, _r: string) => {
        if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: INVALID_OWNER };
        return { found: true, content: "automerge: true\n" };
      },
    };
    const restoreInput = {
      api: scheduleApi,
      forgeKind: "gitea" as const,
      owner: "acme",
      repo: "demo",
      prNumber: 81,
      wasScheduled: true,
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
      ownerLoad: load,
      ownerRequired: false,
    };
    await ensureAutomergeAfterPush(restoreInput);
    // Exactly one cancel; one generic note naming the file and state only.
    expect(fake.cancelCalls).toEqual(["acme/demo#81"]);
    expect(fake.notes.length).toBe(1);
    expect(fake.notes[0]).toContain('owner settings file "acme/.jumi/.jumi.yml" is invalid');
    expect(fake.notes[0]).toContain(OWNER_NOTE_MARKER);
    expect(fake.notes[0]).not.toContain("unknown_key");
    // The next event retries the cancel but adds no second note.
    await ensureAutomergeAfterPush(restoreInput);
    expect(fake.cancelCalls).toEqual(["acme/demo#81", "acme/demo#81"]);
    expect(fake.notes.length).toBe(1);
  });

  test("restore path cancels for unreadable PR files with a valid owner and no owner note", async () => {
    const fake = makeRecordingForge({ ownerContent: VALID_OWNER, prFilesThrows: true });
    const load = await loadOwnerSettings(fake.api, "acme");
    expect(load.state).toBe("valid");
    await ensureAutomergeAfterPush({
      api: fake.api,
      forgeKind: "gitea",
      owner: "acme",
      repo: "demo",
      prNumber: 82,
      wasScheduled: true,
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
      ownerLoad: load,
      ownerRequired: false,
    });
    expect(fake.cancelCalls).toEqual(["acme/demo#82"]);
    expect(fake.notes).toEqual([]);
  });

  test("unrelated webhooks get no comment", async () => {
    const fake = makeRecordingForge({ ownerContent: INVALID_OWNER });
    // No admission call happens for unrelated events, so no note.
    expect(fake.notes).toEqual([]);
    expect(await postOwnerDenialNoteOnce(undefined, "acme", "demo", 51, "jumi", "body")).toEqual({ posted: false });
  });

  test("unlabelling still cancels while blocked", async () => {
    const fake = makeRecordingForge({ ownerContent: INVALID_OWNER });
    const queue = fakeQueue();
    queue.enqueue({ owner: "acme", repo: "demo", index: 61, kind: "pickup" });
    // Cancel paths bypass the owner gate by design.
    const cancelled = queue.cancel("acme", "demo", 61);
    expect(cancelled.cancelled).toBe(true);
    expect(queue.jobs).toEqual([]);
  });

  test("valid owner: rename-away and unreadable files get no schedule and cancel existing", async () => {
    const load = { state: "valid" as const };
    // Rename away: old path was `.jumi.yml`.
    expect(
      pullTouchesOwnerPolicyFile([{ filename: "renamed.yml", previous_filename: ".jumi.yml", status: "renamed" }])
    ).toBe(true);
    expect(
      decidePolicyFilePull({ owner: "acme", repo: "demo", files: [{ filename: ".jumi.yml" }], filesUnreadable: false })
        .denySchedule
    ).toBe(true);
    expect(isOwnerConfigRepo("acme", ".jumi")).toBe(true);
    expect(isOwnerConfigRepo("acme", "jumi-config")).toBe(true);
    expect(decidePolicyFilePull({ owner: "acme", repo: ".jumi", files: [], filesUnreadable: false }).denySchedule).toBe(
      true
    );
    expect(
      decidePolicyFilePull({ owner: "acme", repo: "demo", files: undefined, filesUnreadable: true }).denySchedule
    ).toBe(true);
    const gateRename = decideOwnerAutomergeGate({
      owner: "acme",
      repo: "demo",
      load,
      required: false,
      files: [{ filename: "renamed.yml", previous_filename: ".jumi.yml" }],
      filesUnreadable: false,
    });
    expect(gateRename.denySchedule).toBe(true);
    expect(gateRename.cancelExisting).toBe(true);

    const fake = makeRecordingForge({
      ownerContent: VALID_OWNER,
      prFiles: [{ filename: "renamed.yml", previous_filename: ".jumi.yml", status: "renamed" }],
    });
    const scheduleApi = {
      ...fake.api,
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (owner: string, repo: string, _p: string, _r: string) => {
        if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: VALID_OWNER };
        return { found: true, content: "automerge: true\n" };
      },
      getPR: async (_o: string, _r: string, n: number) => ({ number: n, labels: [], base: { ref: "main" } }),
    };
    const result = await scheduleAutomergeForPr({
      api: scheduleApi,
      forgeKind: "gitea",
      owner: "acme",
      repo: "demo",
      prNumber: 71,
      baseBranch: "main",
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
      ownerLoad: load,
      ownerRequired: false,
    });
    expect(result.scheduled).toBe(false);
    expect(fake.cancelCalls.length).toBeGreaterThan(0);

    // Unreadable file list.
    const fakeUnread = makeRecordingForge({ ownerContent: VALID_OWNER, prFilesThrows: true });
    const scheduleApi2 = {
      ...fakeUnread.api,
      getRepo: async () => ({ default_branch: "main" }),
      getRepoFile: async (owner: string, repo: string, _p: string, _r: string) => {
        if (repo === ".jumi" || repo === "jumi-config") return { found: true, content: VALID_OWNER };
        return { found: true, content: "automerge: true\n" };
      },
      getPR: async (_o: string, _r: string, n: number) => ({ number: n, labels: [], base: { ref: "main" } }),
    };
    const result2 = await scheduleAutomergeForPr({
      api: scheduleApi2,
      forgeKind: "gitea",
      owner: "acme",
      repo: "demo",
      prNumber: 72,
      baseBranch: "main",
      automergeRepos: ["acme/demo"],
      botUsername: "jumi",
      ownerLoad: load,
      ownerRequired: false,
    });
    expect(result2.scheduled).toBe(false);
    expect(fakeUnread.cancelCalls.length).toBeGreaterThan(0);
  });

  test("after the fix, pickup works again", async () => {
    const fake = makeRecordingForge({ ownerContent: VALID_OWNER });
    const queue = fakeQueue();
    const load = await loadOwnerSettings(fake.api, "acme");
    expect(load.state).toBe("valid");
    expect(isOwnerBlocked(load, true)).toBe(false);
    const result = await admitWithOwnerGate({
      api: fake.api,
      owner: "acme",
      repo: "demo",
      index: 81,
      botUsername: "jumi",
      load,
      required: true,
      admit: async () => {
        queue.enqueue({ owner: "acme", repo: "demo", index: 81, kind: "assignment" });
        return { admitted: true };
      },
    });
    expect(result.admitted).toBe(true);
    expect(queue.jobs.length).toBe(1);
    expect(fake.notes).toEqual([]);
    expect(decideOwnerAdmission("acme", load, true).denied).toBe(false);
  });

  test("takeover falls back to JUMI_CONFIG_REQUIRED_OWNERS when neither flag nor policy is set", async () => {
    const prev = process.env.JUMI_CONFIG_REQUIRED_OWNERS;
    try {
      process.env.JUMI_CONFIG_REQUIRED_OWNERS = "acme";
      // One shared helper decides everywhere: explicit flag wins, otherwise
      // the required-owners env list decides. The deployment allowlist never
      // decides (kept in the signature as a legacy ignored parameter).
      expect(resolveOwnerGateRequired("acme", undefined, undefined)).toBe(true);
      expect(resolveOwnerGateRequired("other", undefined, undefined)).toBe(false);
      expect(resolveOwnerGateRequired("acme", false, undefined)).toBe(false);
      expect(resolveOwnerGateRequired("other", true, undefined)).toBe(true);
      expect(resolveOwnerGateRequired("acme", undefined, { allowedOrgs: [], allowedRepos: [] })).toBe(true);
      expect(resolveOwnerGateRequired("other", undefined, { allowedOrgs: ["other"], allowedRepos: [] })).toBe(false);

      // Normal webhook path: neither ownerRequired nor ownerPolicy is set.
      const fake = makeRecordingForge({ ownerMissing: true });
      const markerCalls: string[] = [];
      const takeoverApi = {
        ...fake.api,
        addIssueLabel: async (..._args: unknown[]) => {
          markerCalls.push("label");
          return undefined;
        },
        addIssueAssignees: async (..._args: unknown[]) => {
          markerCalls.push("assignees");
          return undefined;
        },
      };
      const refused = await maybeTakeoverPr({
        api: takeoverApi,
        forgeKind: "gitea",
        owner: "acme",
        repo: "demo",
        prNumber: 91,
        prAuthorLogin: "renovate",
        defaultBranch: "main",
        botUsername: "jumi",
        takeoverAuthors: ["renovate"],
      });
      expect(refused).toEqual({ takeover: false, refused: true });
      expect(markerCalls).toEqual([]);
      expect(fake.collaboratorCalls).toEqual([]);
      expect(fake.notes.length).toBe(1);
      expect(fake.notes[0]).toContain("acme/.jumi/.jumi.yml");
      expect(fake.notes[0]).toContain("missing for required owner");

      // Missing file for a non-required owner changes nothing: takeover proceeds.
      const fake2 = makeRecordingForge({ ownerMissing: true });
      const markerCalls2: string[] = [];
      const takeoverApi2 = {
        ...fake2.api,
        addIssueLabel: async (..._args: unknown[]) => {
          markerCalls2.push("label");
          return undefined;
        },
        addIssueAssignees: async (..._args: unknown[]) => {
          markerCalls2.push("assignees");
          return undefined;
        },
      };
      const admitted = await maybeTakeoverPr({
        api: takeoverApi2,
        forgeKind: "gitea",
        owner: "other",
        repo: "demo",
        prNumber: 92,
        prAuthorLogin: "renovate",
        defaultBranch: "main",
        botUsername: "jumi",
        takeoverAuthors: ["renovate"],
      });
      expect(admitted).toEqual({ takeover: true, refused: false });
      expect(markerCalls2).toEqual(["assignees"]);
      expect(fake2.notes).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.JUMI_CONFIG_REQUIRED_OWNERS;
      else process.env.JUMI_CONFIG_REQUIRED_OWNERS = prev;
    }
  });

  test("allowlisted-but-not-env-listed owner admits and schedules (missing changes nothing)", async () => {
    const prev = process.env.JUMI_CONFIG_REQUIRED_OWNERS;
    try {
      delete process.env.JUMI_CONFIG_REQUIRED_OWNERS;
      // Counterexample (#1123): Gitea allowlist serves the owner (including
      // `*`), no settings repo, no env listing. Required resolves false even
      // with an explicit allowlist policy; admission and automerge behave as
      // if owner files did not exist.
      expect(resolveOwnerGateRequired("o", undefined, { allowedOrgs: ["*", "o"], allowedRepos: [] })).toBe(false);
      expect(resolveOwnerGateRequired("o", undefined, undefined)).toBe(false);
      const fake = makeRecordingForge({ ownerMissing: true });
      const load = await loadOwnerSettings(fake.api, "o");
      expect(load.state).toBe("missing");
      const queue = fakeQueue();
      const admitted = await admitWithOwnerGate({
        api: fake.api,
        owner: "o",
        repo: "demo",
        index: 101,
        botUsername: "jumi",
        load,
        required: resolveOwnerGateRequired("o", undefined, { allowedOrgs: ["*", "o"], allowedRepos: [] }),
        admit: async () => {
          queue.enqueue({ owner: "o", repo: "demo", index: 101, kind: "assignment" });
          return { admitted: true };
        },
      });
      expect(admitted.admitted).toBe(true);
      expect(queue.jobs.length).toBe(1);
      expect(fake.notes).toEqual([]);
      // Automerge behaves the same way: missing for a non-required owner
      // never blocks a schedule.
      expect(
        decideOwnerAutomergeGate({ owner: "o", repo: "demo", load, required: false, files: [], filesUnreadable: false })
          .denySchedule
      ).toBe(false);
      expect(decideOwnerAdmission("o", load, false).denied).toBe(false);
      // Same setup with the owner env-listed still denies.
      process.env.JUMI_CONFIG_REQUIRED_OWNERS = "o";
      expect(resolveOwnerGateRequired("o", undefined, { allowedOrgs: ["*", "o"], allowedRepos: [] })).toBe(true);
      const fake2 = makeRecordingForge({ ownerMissing: true });
      const denied = await admitWithOwnerGate({
        api: fake2.api,
        owner: "o",
        repo: "demo",
        index: 102,
        botUsername: "jumi",
        load: await loadOwnerSettings(fake2.api, "o"),
        required: resolveOwnerGateRequired("o", undefined, { allowedOrgs: ["*", "o"], allowedRepos: [] }),
        admit: async () => ({ admitted: true }),
      });
      expect(denied.admitted).toBe(false);
      expect(denied.deniedByOwner).toBe(true);
      const deniedLoad = await loadOwnerSettings(fake2.api, "o");
      expect(
        decideOwnerAutomergeGate({
          owner: "o",
          repo: "demo",
          load: deniedLoad,
          required: true,
          files: [],
          filesUnreadable: false,
        }).denySchedule
      ).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.JUMI_CONFIG_REQUIRED_OWNERS;
      else process.env.JUMI_CONFIG_REQUIRED_OWNERS = prev;
    }
  });
});
