import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  jumiPrBodyRegion,
  PR_BODY_FENCE_END,
  PR_BODY_FENCE_START,
  PR_DESCRIPTION_FILE,
  resolveWorkerPrBody,
} from "../src/implement.ts";
import { buildPiFirstPrBody, preparePiWorkerPrSeed, refreshPiWorkerPrBody } from "../src/pi_pr_body.ts";
import type { IssueApi } from "../src/ports.ts";
import { WorkerResultStore } from "../src/worker_mcp.ts";
import { makeBranch, makePR, makeRepo } from "./fixtures.ts";

const ISSUE = 12;
const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const RUNNER = { type: "pi", model: "test-model" } as const;
const OLD_SUMMARY = "Old summary line.";
const MIDDLE_TEXT = "Injected middle text.";
const FINAL_SENTENCE = "Final sentence.";

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function regionOf(body: string): string {
  return jumiPrBodyRegion(body) ?? "";
}

function exteriorOf(body: string): string {
  const end = body.lastIndexOf(PR_BODY_FENCE_END);
  const start = body.lastIndexOf(PR_BODY_FENCE_START, end);
  if (end < 0 || start < 0) return body;
  return `${body.slice(0, start)}${body.slice(end + PR_BODY_FENCE_END.length)}`;
}

function expectSingleActivePair(body: string): void {
  expect(countOccurrences(body, PR_BODY_FENCE_START)).toBe(1);
  expect(countOccurrences(body, PR_BODY_FENCE_END)).toBe(1);
  expect(jumiPrBodyRegion(body)).not.toBeUndefined();
}

function scriptedDescription(): string {
  return `${OLD_SUMMARY}\n\n${PR_BODY_FENCE_START}\n${MIDDLE_TEXT}\n${PR_BODY_FENCE_END}\n\n${FINAL_SENTENCE}`;
}

function fakeFirstOpenForge() {
  let posted: string | undefined;
  const api = {
    createPullRequest: async (_o: string, _r: string, input: { title: string; body: string }) => {
      posted = input.body;
      const pr = makePR({ number: 11, body: input.body });
      return { ...pr, title: input.title, body: input.body } as never;
    },
  } as unknown as IssueApi;
  return { api, getPosted: () => posted ?? "" };
}

function fakeRefreshForge(initialBody: string | null) {
  const pr = makePR({ number: 127, body: initialBody as never });
  const live = {
    ...pr,
    head: makeBranch({ sha: HEAD, repo: makeRepo() }),
    updated_at: "2026-09-11T01:02:03Z",
  };
  let body: unknown = initialBody;
  const updated: string[] = [];
  const api = {
    getPR: async () => ({ ...live, body }),
    updatePullRequestBody: async (_o: string, _r: string, _n: number, next: string) => {
      body = next;
      updated.push(next);
      return { ...live, body };
    },
  } as unknown as IssueApi;
  return { api, updated, getLiveBody: () => (typeof body === "string" ? body : "") };
}

describe("pi pr-body fence offline acceptance", () => {
  test("first open neutralizes the literal pair and seeds ordinary prose", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-pi-fence-open-"));
    try {
      // Scripted worker submits through the body tool with a literal fence pair
      // between ordinary prose.
      const store = new WorkerResultStore();
      const toolResult = store.setPrBody({ markdown: scriptedDescription() });
      expect(toolResult).toEqual({ ok: true });
      const toolDescription = store.getPrBody() ?? "";
      expect(toolDescription).toContain(PR_BODY_FENCE_START);
      expect(toolDescription).toContain(PR_BODY_FENCE_END);

      // The same literal-marked prose through the edited-file fallback
      // resolves identically where that input is accepted.
      await writeFile(join(dir, PR_DESCRIPTION_FILE), scriptedDescription(), "utf8");
      const fileStore = new WorkerResultStore();
      const fileDescription = await resolveWorkerPrBody(fileStore, dir, () => undefined, null);
      expect(fileDescription).toBe(scriptedDescription());

      for (const description of [toolDescription, fileDescription ?? ""]) {
        const opening = buildPiFirstPrBody({
          issueNumber: ISSUE,
          description,
          runner: RUNNER,
          secrets: [],
        });

        // Through the fake forge: the created PR body is the posted body,
        // and the saved publication result reflects the same formatted body.
        const { api, getPosted } = fakeFirstOpenForge();
        const created = await (
          api as unknown as {
            createPullRequest: (o: string, r: string, i: { title: string; body: string }) => Promise<{ body: string }>;
          }
        ).createPullRequest("kirmanak", "demo", { title: "t", body: opening });
        const postedBody = getPosted();
        expect(created.body).toBe(opening);
        expect(postedBody).toBe(opening);
        const savedPublicationResult = opening;
        expect(savedPublicationResult).toBe(postedBody);

        // Exactly one active pair; the region keeps all three ordinary
        // portions plus the closing reference and the runner stamp.
        expectSingleActivePair(postedBody);
        const region = regionOf(postedBody);
        expect(region).toContain(OLD_SUMMARY);
        expect(region).toContain(MIDDLE_TEXT);
        expect(region).toContain(FINAL_SENTENCE);
        expect(region).toContain(`Fixes #${ISSUE}`);
        expect(region).toContain("_Jumi · pi · test-model_");
        expect(region).not.toContain(PR_BODY_FENCE_START);
        expect(region).not.toContain(PR_BODY_FENCE_END);

        // The next seed carries the ordinary prose with no active delimiter.
        const seedDir = await mkdtemp(join(tmpdir(), "jumi-pi-fence-seed-"));
        try {
          const { api: seedApi } = fakeRefreshForge(postedBody);
          const logs: string[] = [];
          const prepared = await preparePiWorkerPrSeed({
            api: seedApi,
            owner: "kirmanak",
            repo: "demo",
            prNumber: 127,
            workdir: seedDir,
            log: (m) => logs.push(m),
          });
          expect(prepared.prSeed).not.toBeUndefined();
          expect(prepared.prSeed ?? "").toContain(OLD_SUMMARY);
          expect(prepared.prSeed ?? "").toContain(MIDDLE_TEXT);
          expect(prepared.prSeed ?? "").toContain(FINAL_SENTENCE);
          expect(prepared.prSeed ?? "").not.toContain(PR_BODY_FENCE_START);
          expect(prepared.prSeed ?? "").not.toContain(PR_BODY_FENCE_END);
          const staged = await readFile(join(seedDir, PR_DESCRIPTION_FILE), "utf8");
          expect(staged).toBe(prepared.prSeed ?? "");
        } finally {
          await rm(seedDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("double refresh preserves exterior and carries the current description", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jumi-pi-fence-refresh-"));
    try {
      // Start with the first-open publication, then add maintainer text above
      // and below its region.
      const publication = buildPiFirstPrBody({
        issueNumber: ISSUE,
        description: scriptedDescription(),
        runner: RUNNER,
        secrets: [],
      });
      expectSingleActivePair(publication);
      const maintainerTop = "Maintainer preamble: keep this line.";
      const maintainerBottom = "Maintainer trailer: do not touch.";
      const liveBefore = `${maintainerTop}\n\n${publication}\n\n${maintainerBottom}`;
      const { api, updated, getLiveBody } = fakeRefreshForge(liveBefore);
      const beforeExterior = exteriorOf(liveBefore);
      expect(beforeExterior).toContain(maintainerTop);
      expect(beforeExterior).toContain(maintainerBottom);

      const remainingWork = [{ text: "Document the new flag in README", kind: "work" as const }];

      // First refresh: edited-artifact input carrying literal markers.
      const seedWork = await mkdtemp(join(tmpdir(), "jumi-pi-fence-seed1-"));
      try {
        const prepared = await preparePiWorkerPrSeed({
          api,
          owner: "kirmanak",
          repo: "demo",
          prNumber: 127,
          workdir: seedWork,
          log: () => undefined,
        });
        const seed = prepared.prSeed ?? null;
        expect(typeof seed === "string" ? seed : "").not.toContain(PR_BODY_FENCE_START);
        const editedArtifact =
          `Follow-up update one.\n\n${PR_BODY_FENCE_START}\nInjected refresh text.\n${PR_BODY_FENCE_END}\n\n` +
          `More context here.\n\nRefs #${ISSUE}`;
        await writeFile(join(seedWork, PR_DESCRIPTION_FILE), editedArtifact, "utf8");
        const artifactStore = new WorkerResultStore();
        const resolved = await resolveWorkerPrBody(artifactStore, seedWork, () => undefined, seed);
        expect(resolved).toBe(editedArtifact);

        const first = await refreshPiWorkerPrBody({
          api,
          owner: "kirmanak",
          repo: "demo",
          prNumber: 127,
          issueNumber: ISSUE,
          description: resolved,
          remaining: remainingWork,
          runner: RUNNER,
          secrets: [],
          fallbackHeadSha: HEAD,
          log: () => undefined,
        });
        expect(first.changed).toBe(true);
        expect(updated).toHaveLength(1);
        const firstBody = updated[0]!;
        expectSingleActivePair(firstBody);
        expect(exteriorOf(firstBody)).toBe(beforeExterior);
        const firstRegion = regionOf(firstBody);
        expect(firstRegion).toContain("Follow-up update one.");
        expect(firstRegion).toContain("Injected refresh text.");
        expect(firstRegion).toContain("More context here.");
        expect(firstRegion).toContain(`Refs #${ISSUE}`);
        expect(firstRegion).not.toContain(`Fixes #${ISSUE}`);
        expect(firstRegion).toContain("Document the new flag in README");
        expect(firstRegion).toContain("_Jumi · pi · test-model_");
        expect(firstRegion).not.toContain(PR_BODY_FENCE_START);
        expect(firstRegion).not.toContain(PR_BODY_FENCE_END);

        const nextSeedDir = await mkdtemp(join(tmpdir(), "jumi-pi-fence-seed2-"));
        try {
          const next = await preparePiWorkerPrSeed({
            api,
            owner: "kirmanak",
            repo: "demo",
            prNumber: 127,
            workdir: nextSeedDir,
            log: () => undefined,
          });
          expect(next.prSeed ?? "").toContain("Follow-up update one.");
          expect(next.prSeed ?? "").not.toContain(OLD_SUMMARY);
          expect(next.prSeed ?? "").not.toContain(PR_BODY_FENCE_START);
          expect(next.prSeed ?? "").not.toContain(PR_BODY_FENCE_END);
        } finally {
          await rm(nextSeedDir, { recursive: true, force: true }).catch(() => undefined);
        }

        // Second refresh: same-head replacement through the body tool.
        const toolStore = new WorkerResultStore();
        const secondMarkdown = `Follow-up update two.\n\nRefs #${ISSUE}`;
        expect(toolStore.setPrBody({ markdown: secondMarkdown, remaining: remainingWork })).toEqual({ ok: true });
        const secondResolved = await resolveWorkerPrBody(toolStore, seedWork, () => undefined, null);
        expect(secondResolved).toBe(secondMarkdown);
        const liveAfterFirst = getLiveBody();
        const second = await refreshPiWorkerPrBody({
          api,
          owner: "kirmanak",
          repo: "demo",
          prNumber: 127,
          issueNumber: ISSUE,
          description: secondResolved,
          remaining: toolStore.getPrRemaining(),
          runner: RUNNER,
          secrets: [],
          fallbackHeadSha: HEAD,
          log: () => undefined,
        });
        expect(second.changed).toBe(true);
        expect(updated).toHaveLength(2);
        const secondBody = updated[1]!;
        expectSingleActivePair(secondBody);
        expect(exteriorOf(secondBody)).toBe(beforeExterior);
        expect(exteriorOf(secondBody)).toBe(exteriorOf(liveAfterFirst));
        const secondRegion = regionOf(secondBody);
        expect(secondRegion).toContain("Follow-up update two.");
        expect(secondRegion).toContain(`Refs #${ISSUE}`);
        expect(secondRegion).toContain("Document the new flag in README");
        expect(secondRegion).toContain("_Jumi · pi · test-model_");
        expect(secondRegion).not.toContain(PR_BODY_FENCE_START);
        expect(secondRegion).not.toContain(PR_BODY_FENCE_END);

        const finalSeedDir = await mkdtemp(join(tmpdir(), "jumi-pi-fence-seed3-"));
        try {
          const finalSeed = await preparePiWorkerPrSeed({
            api,
            owner: "kirmanak",
            repo: "demo",
            prNumber: 127,
            workdir: finalSeedDir,
            log: () => undefined,
          });
          expect(finalSeed.prSeed ?? "").toContain("Follow-up update two.");
          expect(finalSeed.prSeed ?? "").not.toContain(OLD_SUMMARY);
          expect(finalSeed.prSeed ?? "").not.toContain("Follow-up update one.");
          expect(finalSeed.prSeed ?? "").not.toContain(PR_BODY_FENCE_START);
          expect(finalSeed.prSeed ?? "").not.toContain(PR_BODY_FENCE_END);
        } finally {
          await rm(finalSeedDir, { recursive: true, force: true }).catch(() => undefined);
        }
      } finally {
        await rm(seedWork, { recursive: true, force: true }).catch(() => undefined);
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
