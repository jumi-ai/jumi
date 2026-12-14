import { describe, expect, test } from "bun:test";
import { jumiPrBodyRegion, PR_BODY_FENCE_END, PR_BODY_FENCE_START } from "../src/implement.ts";
import { buildPiFirstPrBody, refreshPiWorkerPrBody } from "../src/pi_pr_body.ts";
import type { IssueApi } from "../src/ports.ts";
import { makeBranch, makePR, makeRepo } from "./fixtures.ts";

const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const INFRA_NOTE = "Verify: not run (infrastructure error running `sh check.sh`)";
const PASS_NOTE = "Verify: passed (`sh check.sh`)";
const FAIL_NOTE = "Verify: failed after 2 attempts (`sh check.sh`)";

function countReceipts(text: string): number {
  return text.split("\n").filter((line) => /^Verify:\s+(passed\b|failed\b|not run\b)/.test(line.trim())).length;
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

function fakeApi(initialBody: string | null, opts?: { getError?: Error; updateError?: Error }) {
  const pr = makePR({ number: 127, body: initialBody as never });
  const live = {
    ...pr,
    head: makeBranch({ sha: HEAD, repo: makeRepo() }),
    updated_at: "2026-09-11T01:02:03Z",
  };
  let body: unknown = initialBody;
  const updated: string[] = [];
  let gets = 0;
  const api = {
    getPR: async () => {
      gets++;
      if (opts?.getError) throw opts.getError;
      return { ...live, body };
    },
    updatePullRequestBody: async (_o: string, _r: string, _n: number, next: string) => {
      if (opts?.updateError) throw opts.updateError;
      body = next;
      updated.push(next);
      return { ...live, body };
    },
    getGets: () => gets,
    getLiveBody: () => (typeof body === "string" ? body : ""),
  } as unknown as IssueApi & { getGets: () => number; getLiveBody: () => string };
  return { api, updated, live: api as unknown as { getGets: () => number; getLiveBody: () => string } };
}

describe("pi parent verification receipt inside the owned region", () => {
  test("open with infra then receipt-only refresh keeps exactly one owned receipt", async () => {
    const opening = buildPiFirstPrBody({
      issueNumber: 12,
      description: "fix the app",
      runner: { type: "pi", model: "test-model" },
      secrets: [],
      verifyNote: INFRA_NOTE,
    });
    // Saved opening body matches the create payload: the posted body itself carries the receipt.
    expect(countReceipts(regionOf(opening))).toBe(1);
    expect(regionOf(opening)).toContain(INFRA_NOTE);
    expect(countReceipts(exteriorOf(opening))).toBe(0);

    const { api, updated } = fakeApi(opening);
    const refreshed = await refreshPiWorkerPrBody({
      api,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      issueNumber: 12,
      description: null,
      runner: { type: "pi", model: "test-model" },
      secrets: [],
      verifyNote: PASS_NOTE,
      log: () => undefined,
    });
    expect(refreshed.changed).toBe(true);
    expect(updated).toHaveLength(1);
    const payload = updated[0]!;
    expect(countReceipts(regionOf(payload))).toBe(1);
    expect(regionOf(payload)).toContain(PASS_NOTE);
    expect(regionOf(payload)).not.toContain("infrastructure error");
    expect(countReceipts(exteriorOf(payload))).toBe(0);
  });

  test("#1251-style body refresh replaces the owned receipt and preserves exterior bytes", async () => {
    const maintainer = "Maintainer note: please rebase.";
    const legacyExterior = INFRA_NOTE;
    const oldRegion = `Old writeup.\n\nFixes #12\n\n_Jumi \u00b7 pi \u00b7 test-model_\n\n${PASS_NOTE}`;
    const liveBody = `${maintainer}\n\n${PR_BODY_FENCE_START}\n${oldRegion}\n${PR_BODY_FENCE_END}\n\n${legacyExterior}\n`;
    const { api, updated } = fakeApi(liveBody);
    const logs: string[] = [];
    const refreshed = await refreshPiWorkerPrBody({
      api,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      issueNumber: 12,
      description: "addressed feedback",
      runner: { type: "pi", model: "test-model" },
      secrets: [],
      verifyNote: FAIL_NOTE,
      log: (m) => logs.push(m),
    });
    expect(refreshed.changed).toBe(true);
    expect(updated).toHaveLength(1);
    const payload = updated[0]!;
    expect(countReceipts(regionOf(payload))).toBe(1);
    expect(regionOf(payload)).toContain(FAIL_NOTE);
    expect(regionOf(payload)).not.toContain(PASS_NOTE);
    // Exterior bytes survive byte-for-byte, including the legacy receipt and maintainer text.
    expect(exteriorOf(payload)).toBe(exteriorOf(liveBody));
    expect(exteriorOf(payload)).toContain(maintainer);
    expect(exteriorOf(payload)).toContain(legacyExterior);
  });

  test("copied seed receipt is not a new result and prose without result omits the receipt", async () => {
    const seedRegion = `fix the app\n\nFixes #12\n\n_Jumi \u00b7 pi \u00b7 test-model_\n\n${PASS_NOTE}`;
    const liveBody = `${PR_BODY_FENCE_START}\n${seedRegion}\n${PR_BODY_FENCE_END}`;
    // Worker copies the seed line into its prose but supplies no fresh result.
    const { api, updated } = fakeApi(liveBody);
    const refreshed = await refreshPiWorkerPrBody({
      api,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      issueNumber: 12,
      description: `fix the app\n\n${PASS_NOTE}`,
      runner: { type: "pi", model: "test-model" },
      secrets: [],
      log: () => undefined,
    });
    expect(refreshed.changed).toBe(true);
    const payload = updated[0]!;
    expect(countReceipts(regionOf(payload))).toBe(0);

    // With neither prose nor result the write is skipped.
    const { api: emptyApi, updated: emptyUpdated } = fakeApi(liveBody);
    const logs: string[] = [];
    const skipped = await refreshPiWorkerPrBody({
      api: emptyApi,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      issueNumber: 12,
      description: null,
      runner: { type: "pi", model: "test-model" },
      secrets: [],
      log: (m) => logs.push(m),
    });
    expect(skipped.changed).toBe(false);
    expect(emptyUpdated).toHaveLength(0);
    expect(logs.length).toBeGreaterThan(0);
  });

  test("read and write failures keep the settled result with no confirmed change", async () => {
    const liveBody = `${PR_BODY_FENCE_START}\nOld writeup.\n\nFixes #12\n\n_Jumi \u00b7 pi \u00b7 test-model_\n${PR_BODY_FENCE_END}`;
    // Read error: skip the write, log, report no confirmed change.
    const readLogs: string[] = [];
    const { api: readApi } = fakeApi(liveBody, { getError: new Error("forge down") });
    const readFailed = await refreshPiWorkerPrBody({
      api: readApi,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      issueNumber: 12,
      description: "addressed feedback",
      runner: { type: "pi", model: "test-model" },
      secrets: [],
      verifyNote: PASS_NOTE,
      fallbackHeadSha: HEAD,
      log: (m) => readLogs.push(m),
    });
    expect(readFailed).toEqual({ changed: false, headSha: HEAD });
    expect(readLogs.length).toBeGreaterThan(0);

    // Write error: same failure contract.
    const writeLogs: string[] = [];
    const { api: writeApi, updated: writeUpdated } = fakeApi(liveBody, {
      updateError: new Error("update failed"),
    });
    const writeFailed = await refreshPiWorkerPrBody({
      api: writeApi,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      issueNumber: 12,
      description: "addressed feedback",
      runner: { type: "pi", model: "test-model" },
      secrets: [],
      verifyNote: PASS_NOTE,
      fallbackHeadSha: HEAD,
      log: (m) => writeLogs.push(m),
    });
    expect(writeFailed.changed).toBe(false);
    expect(writeUpdated).toHaveLength(0);
    expect(writeLogs.length).toBeGreaterThan(0);

    // The next independently eligible refresh reads the live body fresh and uses its own result.
    let reads = 0;
    const pr = makePR({ number: 127, body: liveBody });
    const live = {
      ...pr,
      head: makeBranch({ sha: HEAD, repo: makeRepo() }),
      updated_at: "2026-09-11T01:02:03Z",
    };
    let stored: string = liveBody;
    const freshApi = {
      getPR: async () => {
        reads++;
        return { ...live, body: stored };
      },
      updatePullRequestBody: async (_o: string, _r: string, _n: number, next: string) => {
        stored = next;
        return { ...live, body: stored };
      },
    } as unknown as IssueApi;
    const fresh = await refreshPiWorkerPrBody({
      api: freshApi,
      owner: "kirmanak",
      repo: "demo",
      prNumber: 127,
      issueNumber: 12,
      description: "addressed feedback",
      runner: { type: "pi", model: "test-model" },
      secrets: [],
      verifyNote: PASS_NOTE,
      log: () => undefined,
    });
    expect(fresh.changed).toBe(true);
    expect(reads).toBe(1);
    expect(countReceipts(regionOf(stored))).toBe(1);
  });
});
