import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { buildBoardGroups, FOLLOWUP_REQUEUE_KICK_EFFECT } from "../src/board.ts";
import { classifyDuePullEligibility } from "../src/due_pull_eligibility.ts";
import { queueFailedFollowUpKick } from "../src/followup_kick.ts";
import { forgeRequestError } from "../src/forge_errors.ts";
import { makeReviewApi } from "../src/forge_fake.ts";
import { GithubAPI } from "../src/github_api.ts";
import {
  attachGithubPrReadEvidence,
  GITHUB_PR_DETAIL_TIMEOUT_MS,
  GITHUB_PR_READ_EXHAUSTED_REASON,
  GithubPrReadWaitError,
  githubPrReadEvidenceOf,
  githubPrReadWaitErrorFrom,
  isGithubPrDetailGet,
  isGithubPrReadWaitError,
  qualifyingGithubPrReadFailure,
  validateLivePrDetail,
  validateLivePrDetailForRetry,
} from "../src/github_pr_read.ts";
import { handleGithubPrReadTickError } from "../src/github_pr_read_tick.ts";
import { attachGithubRateLimitInfo, githubRateLimitInfoFromParts } from "../src/github_rate_limit.ts";
import { decideInfraRetry, encodeInfraMarker, INFRA_SPAWN_REASON } from "../src/infra.ts";
import { followUpKickWhy } from "../src/kick.ts";
import type { PiWorkerJobOptions } from "../src/pi_jobs.ts";
import {
  encodePiCreditDeferMarker,
  encodePiCreditHandoffRetryMarker,
  parseEffectiveInfraMarker,
} from "../src/pi_pool_hold.ts";
import { preparePiWorkerPrSeed } from "../src/pi_pr_body.ts";
import { guardAndPushPiWorkerBranch, PiClosedPrSkip } from "../src/pi_pr_close.ts";
import { prepareReviewPrVisibility } from "../src/pi_visibility_admission.ts";
import { preparePiWorkerCheckout } from "../src/pi_worker_checkout.ts";
import { MemoryReviewJobStore, RECLAIM_PUBLISH_MAX_FAILURES } from "../src/review_jobs.ts";
import { reclaimExpiredJobs } from "../src/server.ts";
import { makeConfig, makeIssueJob } from "./fixtures.ts";
import { git, startOrigin } from "./harness/git.ts";
import {
  followUpPrReadDueMovedHeadSkips,
  followUpPrReadExhaustsByTime,
  followUpPrReadReclaimedMalformedThenMovedSkips,
  followUpPrReadSeed503DefersThenRecovers,
  githubPrReadLostAckReconcilesQueued,
  githubPrReadRefusedRequeueRecoversThroughLease,
  githubPrReadUnreadableReconcileStops,
  reviewPrRead503DefersThenRecovers,
  reviewPrReadCancellationWins,
  reviewPrReadDueClosedSkipsWithoutInference,
  reviewPrReadDueMissingHeadFailsOrdinarily,
  reviewPrReadExhaustsAtCountEight,
  reviewPrReadExhaustsAtTwentyMinutes,
  reviewPrReadNonQualifyingNoWait,
  reviewPrReadRetryAfterRaisesFloor,
} from "./harness/pi_visibility_retry.ts";
import { withTempDirs } from "./harness/temp.ts";

const OWNER = "kirmanak";
const REPO = "demo";
const HEAD = "headsha";
const PR_URL = `https://api.github.com/repos/${OWNER}/${REPO}/pulls/7`;

function prDetailJson(number: number) {
  return {
    number,
    title: "t",
    body: "",
    state: "open",
    html_url: `https://github.com/${OWNER}/${REPO}/pull/${number}`,
    user: { login: "jumi" },
    head: { ref: "feature", sha: HEAD, repo: { full_name: `${OWNER}/${REPO}` } },
    base: { ref: "main", sha: "base" },
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
}

function evidenceError(status: number, extra: { method?: string; retryAfterMs?: number } = {}): Error {
  const err = forgeRequestError({
    service: "GitHub API",
    method: extra.method ?? "GET",
    url: PR_URL,
    status,
    body: "boom",
    secrets: [],
  });
  return attachGithubPrReadEvidence(err, {
    method: extra.method ?? "GET",
    status,
    ...(extra.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}),
  });
}

async function tickError(handler: () => Promise<unknown>): Promise<unknown> {
  try {
    await handler();
  } catch (err) {
    return err;
  }
  throw new Error("expected the client call to throw");
}

function stubFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): () => void {
  const previous = globalThis.fetch;
  globalThis.fetch = handler as never;
  return () => {
    globalThis.fetch = previous;
  };
}

describe("github PR-read evidence qualification", () => {
  test("500 and 599 GET evidence qualify; 4xx and POST evidence do not", () => {
    expect(qualifyingGithubPrReadFailure(evidenceError(500))?.status).toBe(500);
    expect(qualifyingGithubPrReadFailure(evidenceError(599))?.status).toBe(599);
    expect(qualifyingGithubPrReadFailure(evidenceError(503))?.status).toBe(503);
    expect(qualifyingGithubPrReadFailure(evidenceError(404))).toBeUndefined();
    expect(qualifyingGithubPrReadFailure(evidenceError(403))).toBeUndefined();
    expect(qualifyingGithubPrReadFailure(evidenceError(429))).toBeUndefined();
    expect(qualifyingGithubPrReadFailure(evidenceError(503, { method: "POST" }))).toBeUndefined();
    expect(
      qualifyingGithubPrReadFailure(attachGithubPrReadEvidence(new Error("boom"), { method: "POST", timeout: true }))
    ).toBeUndefined();
    expect(
      qualifyingGithubPrReadFailure(attachGithubPrReadEvidence(new Error("boom"), { method: "GET", timeout: true }))
        ?.timeout
    ).toBe(true);
  });

  test("message text alone never qualifies, provider-shaped text included", () => {
    const textOnly = forgeRequestError({
      service: "GitHub API",
      method: "GET",
      url: PR_URL,
      status: 503,
      body: "boom",
    });
    expect(qualifyingGithubPrReadFailure(textOnly)).toBeUndefined();
    expect(qualifyingGithubPrReadFailure(new Error("GitHub API GET https://x → 503: boom"))).toBeUndefined();
    expect(qualifyingGithubPrReadFailure(new Error("provider returned 503: service unavailable"))).toBeUndefined();
    expect(qualifyingGithubPrReadFailure(new Error("request timed out after 30s"))).toBeUndefined();
  });

  test("the client-attached rate-limit status counts as structured evidence", () => {
    const info = githubRateLimitInfoFromParts({ status: 503, headers: {}, body: "" });
    const err = attachGithubRateLimitInfo(
      forgeRequestError({ service: "GitHub API", method: "GET", url: PR_URL, status: 503, body: "boom" }),
      info
    );
    expect(qualifyingGithubPrReadFailure(err)?.status).toBe(503);
  });

  test("only client-attached GET timeout evidence qualifies; unattached timeouts do not", () => {
    // A typed/coded timeout with no client-attached evidence (for example
    // a token-fetch timeout, which happens before the request) never
    // qualifies, however timeout-shaped the error is.
    const domTimeout = new DOMException("timed out", "TimeoutError");
    expect(qualifyingGithubPrReadFailure(domTimeout)).toBeUndefined();
    expect(
      qualifyingGithubPrReadFailure(attachGithubPrReadEvidence(domTimeout, { method: "GET", timeout: true }))?.timeout
    ).toBe(true);
    const coded = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" }),
    });
    expect(qualifyingGithubPrReadFailure(coded)).toBeUndefined();
    expect(
      qualifyingGithubPrReadFailure(attachGithubPrReadEvidence(coded, { method: "GET", timeout: true }))?.timeout
    ).toBe(true);
    const timedOut = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
    expect(qualifyingGithubPrReadFailure(timedOut)).toBeUndefined();
    expect(
      qualifyingGithubPrReadFailure(attachGithubPrReadEvidence(timedOut, { method: "GET", timeout: true }))?.timeout
    ).toBe(true);
    // Attached timeout evidence without a GET method is not GET evidence.
    expect(
      qualifyingGithubPrReadFailure(attachGithubPrReadEvidence(new Error("boom"), { timeout: true }))
    ).toBeUndefined();
    expect(qualifyingGithubPrReadFailure(new DOMException("aborted", "AbortError"))).toBeUndefined();
    const abortedCoded = Object.assign(new Error("aborted"), { name: "AbortError" });
    expect(qualifyingGithubPrReadFailure(abortedCoded)).toBeUndefined();
    expect(
      qualifyingGithubPrReadFailure(
        attachGithubPrReadEvidence(new DOMException("aborted", "AbortError"), { method: "GET", timeout: true })
      )
    ).toBeUndefined();
  });

  test("retry-after floor: valid raises, oversized caps at 60s, missing uses ladder", () => {
    expect(decideInfraRetry(null, 1_000, 30_000)).toMatchObject({ action: "requeue", backoffMs: 30_000 });
    expect(decideInfraRetry(null, 1_000, 600_000)).toMatchObject({ action: "requeue", backoffMs: 60_000 });
    expect(decideInfraRetry(null, 1_000)).toMatchObject({ action: "requeue", backoffMs: 2_000 });
    expect(decideInfraRetry(null, 1_000, Number.NaN)).toMatchObject({ action: "requeue", backoffMs: 2_000 });
  });
});

describe("github PR-read evidence from the real client", () => {
  test("GET 503 with Retry-After attaches status and header delay; GET 500/599 qualify", async () => {
    for (const status of [500, 503, 599]) {
      const restore = stubFetch(async () =>
        Promise.resolve(
          new Response(JSON.stringify({ message: "boom" }), {
            status,
            headers: { "retry-after": "120", "content-type": "application/json" },
          })
        )
      );
      try {
        const api = new GithubAPI({ token: "tok", apiUrl: "https://api.github.com" });
        const err = await tickError(() => api.getPR(OWNER, REPO, 7));
        expect(githubPrReadEvidenceOf(err)).toMatchObject({ method: "GET", status, retryAfterMs: 120_000 });
        expect(qualifyingGithubPrReadFailure(err)?.status).toBe(status);
      } finally {
        restore();
      }
    }
  });

  test("GET 404 attaches evidence that does not qualify; POST 503 carries POST method", async () => {
    const restore = stubFetch(async () =>
      Promise.resolve(new Response(JSON.stringify({ message: "nope" }), { status: 404 }))
    );
    try {
      const api = new GithubAPI({ token: "tok", apiUrl: "https://api.github.com" });
      const err = await tickError(() => api.getPR(OWNER, REPO, 7));
      expect(githubPrReadEvidenceOf(err)).toMatchObject({ method: "GET", status: 404 });
      expect(qualifyingGithubPrReadFailure(err)).toBeUndefined();
    } finally {
      restore();
    }
    const restorePost = stubFetch(async () =>
      Promise.resolve(new Response(JSON.stringify({ message: "boom" }), { status: 503 }))
    );
    try {
      const api = new GithubAPI({ token: "tok", apiUrl: "https://api.github.com" });
      const err = await tickError(() => api.createPullReview(OWNER, REPO, 7, { body: "x", event: "COMMENT" } as never));
      expect(githubPrReadEvidenceOf(err)).toMatchObject({ method: "POST", status: 503 });
      expect(qualifyingGithubPrReadFailure(err)).toBeUndefined();
    } finally {
      restorePost();
    }
  });

  test("fetch timeouts attach timeout evidence; aborts and token failures do not qualify", async () => {
    const restoreTimeout = stubFetch(async () => {
      throw new DOMException("timed out", "TimeoutError");
    });
    try {
      const api = new GithubAPI({ token: "tok", apiUrl: "https://api.github.com" });
      const err = await tickError(() => api.getPR(OWNER, REPO, 7));
      expect(githubPrReadEvidenceOf(err)).toMatchObject({ method: "GET", timeout: true });
      expect(qualifyingGithubPrReadFailure(err)?.timeout).toBe(true);
    } finally {
      restoreTimeout();
    }
    const restoreAbort = stubFetch(async () => {
      throw new DOMException("aborted", "AbortError");
    });
    try {
      const api = new GithubAPI({ token: "tok", apiUrl: "https://api.github.com" });
      const err = await tickError(() => api.getPR(OWNER, REPO, 7));
      expect(githubPrReadEvidenceOf(err)).toBeUndefined();
      expect(qualifyingGithubPrReadFailure(err)).toBeUndefined();
    } finally {
      restoreAbort();
    }
    const api = new GithubAPI({
      auth: {
        getInstallationToken: async () => {
          throw new Error("token boom");
        },
      },
      apiUrl: "https://api.github.com",
    });
    const err = await tickError(() => api.getPR(OWNER, REPO, 7));
    expect(githubPrReadEvidenceOf(err)).toBeUndefined();
    expect(qualifyingGithubPrReadFailure(err)).toBeUndefined();
    // Token-fetch timeouts run before the request and carry no attached
    // evidence, so they keep token-failure handling instead of becoming
    // PR-read deferrals on the infra ladder.
    for (const tokenError of [
      new DOMException("timed out", "TimeoutError"),
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" }),
      }),
      Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
    ]) {
      const tokenApi = new GithubAPI({
        auth: {
          getInstallationToken: async () => {
            throw tokenError;
          },
        },
        apiUrl: "https://api.github.com",
      });
      const tokenErr = await tickError(() => tokenApi.getPR(OWNER, REPO, 7));
      expect(githubPrReadEvidenceOf(tokenErr)).toBeUndefined();
      expect(qualifyingGithubPrReadFailure(tokenErr)).toBeUndefined();
      expect(githubPrReadWaitErrorFrom(tokenErr, true)).toBeUndefined();
    }
  });

  test("response-body timeouts attach GET timeout evidence; other body errors do not", async () => {
    const bodyTimeout = new DOMException("timed out", "TimeoutError");
    const restoreTimeout = stubFetch(
      async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => {
            throw bodyTimeout;
          },
        }) as unknown as Response
    );
    try {
      const api = new GithubAPI({ token: "tok", apiUrl: "https://api.github.com" });
      const err = await tickError(() => api.getPR(OWNER, REPO, 7));
      expect(githubPrReadEvidenceOf(err)).toMatchObject({ method: "GET", timeout: true });
      expect(qualifyingGithubPrReadFailure(err)?.timeout).toBe(true);
      expect(githubPrReadWaitErrorFrom(err, true)?.evidence.timeout).toBe(true);
    } finally {
      restoreTimeout();
    }
    const restoreBadBody = stubFetch(
      async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => {
            throw new SyntaxError("Unexpected token");
          },
        }) as unknown as Response
    );
    try {
      const api = new GithubAPI({ token: "tok", apiUrl: "https://api.github.com" });
      const err = await tickError(() => api.getPR(OWNER, REPO, 7));
      expect(githubPrReadEvidenceOf(err)).toBeUndefined();
      expect(qualifyingGithubPrReadFailure(err)).toBeUndefined();
    } finally {
      restoreBadBody();
    }
  });

  test("only the PR-detail GET carries a bounded timeout signal", async () => {
    expect(GITHUB_PR_DETAIL_TIMEOUT_MS).toBe(30_000);
    expect(isGithubPrDetailGet("GET", `/repos/${OWNER}/${REPO}/pulls/7`)).toBe(true);
    expect(isGithubPrDetailGet("PATCH", `/repos/${OWNER}/${REPO}/pulls/7`)).toBe(false);
    expect(isGithubPrDetailGet("GET", `/repos/${OWNER}/${REPO}/pulls/7/files`)).toBe(false);
    expect(isGithubPrDetailGet("GET", `/repos/${OWNER}/${REPO}/pulls?state=open`)).toBe(false);
    const inits: Array<RequestInit | undefined> = [];
    const restore = stubFetch(async (url, init) => {
      inits.push(init);
      return Promise.resolve(Response.json(String(url).includes("/files") ? [] : prDetailJson(7)));
    });
    try {
      const api = new GithubAPI({ token: "tok", apiUrl: "https://api.github.com" });
      await api.getPR(OWNER, REPO, 7);
      await api.updatePullRequestBody(OWNER, REPO, 7, "body");
      await api.getPRFiles(OWNER, REPO, 7);
      expect(inits).toHaveLength(3);
      expect(inits[0]?.signal).toBeInstanceOf(AbortSignal);
      expect(inits[0]?.signal?.aborted).toBe(false);
      // The PATCH of the same path and the files subroute are not the
      // PR-detail GET, so they keep their previous unbounded fetch.
      expect(inits[1]?.signal).toBeUndefined();
      expect(inits[2]?.signal).toBeUndefined();
    } finally {
      restore();
    }
  });

  test("a stalled PR-detail response times out through the real Bun fetch signal", async () => {
    // Loopback server, real global fetch: PR 8 stalls before headers and
    // PR 9 stalls mid-body. The bounded signal must surface Bun's own
    // `TimeoutError` DOMException on both paths (no hand-built error),
    // and the client must attach GET timeout evidence to it.
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/pulls/8")) return new Promise<Response>(() => undefined);
        if (path.endsWith("/pulls/9")) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"number":9,'));
              },
            }),
            { headers: { "content-type": "application/json" } }
          );
        }
        return Response.json(prDetailJson(7));
      },
    });
    try {
      const api = new GithubAPI({
        token: "tok",
        apiUrl: `http://127.0.0.1:${server.port}`,
        prDetailTimeoutMs: 75,
      });
      const ok = await api.getPR(OWNER, REPO, 7);
      expect(ok.number).toBe(7);
      for (const stalledPr of [8, 9]) {
        const err = await tickError(() => api.getPR(OWNER, REPO, stalledPr));
        expect((err as { name?: unknown }).name).toBe("TimeoutError");
        expect(githubPrReadEvidenceOf(err)).toMatchObject({ method: "GET", timeout: true });
        expect(qualifyingGithubPrReadFailure(err)?.timeout).toBe(true);
        expect(githubPrReadWaitErrorFrom(err, true)?.evidence.timeout).toBe(true);
      }
    } finally {
      server.stop(true);
    }
  });
});

describe("live PR detail validation for due retries", () => {
  const base = { number: 7, state: "open", merged: false, head: { sha: HEAD } };

  test("open unmerged matching head passes, including both merge fields absent", () => {
    expect(validateLivePrDetailForRetry(base, HEAD, 7)).toEqual({ status: "ok" });
    expect(validateLivePrDetailForRetry({ number: 7, state: "open", head: { sha: HEAD } }, HEAD, 7)).toEqual({
      status: "ok",
    });
    expect(
      validateLivePrDetailForRetry(
        { number: 7, state: "open", merged: null, merged_at: null, head: { sha: HEAD } },
        HEAD,
        7
      )
    ).toEqual({ status: "ok" });
  });

  test("closed, merged and moved detail is obsolete with the existing reasons", () => {
    expect(validateLivePrDetailForRetry({ ...base, state: "closed" }, HEAD, 7)).toEqual({
      status: "obsolete",
      reason: "PR is closed",
    });
    expect(validateLivePrDetailForRetry({ ...base, merged: true }, HEAD, 7)).toEqual({
      status: "obsolete",
      reason: "PR is already merged",
    });
    expect(validateLivePrDetailForRetry({ ...base, merged_at: "2026-01-01T00:00:00Z" }, HEAD, 7)).toEqual({
      status: "obsolete",
      reason: "PR is already merged",
    });
    expect(validateLivePrDetailForRetry({ ...base, head: { sha: "moved" } }, HEAD, 7)).toEqual({
      status: "obsolete",
      reason: `PR head changed from ${HEAD} to moved`,
    });
  });

  test("missing or malformed detail is malformed", () => {
    expect(validateLivePrDetailForRetry(undefined, HEAD, 7).status).toBe("malformed");
    expect(validateLivePrDetailForRetry({ ...base, state: undefined }, HEAD, 7).status).toBe("malformed");
    expect(validateLivePrDetailForRetry({ ...base, head: { sha: "" } }, HEAD, 7).status).toBe("malformed");
    expect(validateLivePrDetailForRetry({ ...base, head: {} }, HEAD, 7).status).toBe("malformed");
    expect(validateLivePrDetailForRetry({ ...base, merged: "yes" }, HEAD, 7).status).toBe("malformed");
    expect(validateLivePrDetailForRetry(base, "", 7).status).toBe("malformed");
    expect(validateLivePrDetailForRetry(base, HEAD, 9).status).toBe("malformed");
    expect(validateLivePrDetail({ state: "open", merged: false, head: { sha: HEAD } }, HEAD)).toEqual({
      status: "malformed",
      reason: "PR number missing",
    });
  });

  test("head SHA comparison is case-insensitive, matching due-pull eligibility", () => {
    expect(validateLivePrDetailForRetry({ ...base, head: { sha: HEAD.toUpperCase() } }, HEAD, 7)).toEqual({
      status: "ok",
    });
    expect(validateLivePrDetail({ ...base, head: { sha: HEAD } }, HEAD.toUpperCase(), 7)).toEqual({ status: "ok" });
  });

  test("due-pull eligibility maps the shared validator: obsolete retires, malformed retains", async () => {
    const reviewApi = (pr: unknown) => ({
      getPR: async () => pr,
      getCollaboratorPermission: async () => ({ permission: "write" }),
    });
    const classify = (pr: unknown, headSha: string = HEAD) =>
      classifyDuePullEligibility({
        api: reviewApi(pr),
        owner: OWNER,
        repo: REPO,
        prNumber: 7,
        headSha,
        mode: "review",
        policy: { botUsername: "jumi[bot]" },
      });
    const head = { sha: HEAD.toUpperCase(), ref: "feature", repo: { full_name: `${OWNER}/${REPO}` } };
    // Both merge fields absent reads as unmerged (the Pull mapping
    // default), and the uppercase head SHA still matches the stored head.
    const eligible = await classify({ number: 7, state: "open", head, user: { login: "someone" } });
    expect(eligible.status).toBe("eligible");
    expect(await classify({ ...base, state: "closed" })).toEqual({ status: "retire", reason: "PR is closed" });
    expect(await classify({ ...base, merged: true })).toEqual({
      status: "retire",
      reason: "PR is already merged",
    });
    expect(await classify({ ...base, head: { sha: "moved" } })).toEqual({
      status: "retire",
      reason: `PR head changed from ${HEAD} to moved`,
    });
    expect(await classify({ ...base, state: undefined })).toEqual({
      status: "retain",
      reason: "PR state missing",
    });
    expect(await classify({ ...base, merged: "yes" })).toEqual({
      status: "retain",
      reason: "PR merged state malformed",
    });
    expect(await classify({ ...base, number: 9 })).toEqual({
      status: "retain",
      reason: "PR detail number does not match the queued pull request",
    });
  });

  test("effective infra marker unwraps credit waits, including handoff retries", () => {
    const firstFailAt = 1_800_000_000_000;
    const carried = encodeInfraMarker(2, firstFailAt);
    expect(parseEffectiveInfraMarker(carried)).toEqual({ count: 2, firstFailAt });
    expect(
      parseEffectiveInfraMarker(
        encodePiCreditDeferMarker({ untilMs: firstFailAt + 1000, pool: "pool-a", carriedMarker: carried })
      )
    ).toEqual({ count: 2, firstFailAt });
    expect(
      parseEffectiveInfraMarker(
        encodePiCreditHandoffRetryMarker({ pool: "pool-a", carriedMarker: encodeInfraMarker(3, firstFailAt) })
      )
    ).toEqual({ count: 3, firstFailAt });
    // A credit wait carrying no (or a non-infra) marker is not a due infra retry.
    expect(
      parseEffectiveInfraMarker(encodePiCreditDeferMarker({ untilMs: firstFailAt + 1000, pool: "pool-a" }))
    ).toBeUndefined();
    expect(
      parseEffectiveInfraMarker(
        encodePiCreditDeferMarker({
          untilMs: firstFailAt + 1000,
          pool: "pool-a",
          carriedMarker: "quota-retry:1:2",
        })
      )
    ).toBeUndefined();
    expect(parseEffectiveInfraMarker(null)).toBeUndefined();
    expect(parseEffectiveInfraMarker(undefined)).toBeUndefined();
  });
});

describe("github PR-read deferral against the ledger (memory)", () => {
  test("review 503 defers on the infra ladder and recovers without a webhook", async () => {
    await reviewPrRead503DefersThenRecovers(new MemoryReviewJobStore());
  });
  test("valid Retry-After raises the floor", async () => {
    await reviewPrReadRetryAfterRaisesFloor(new MemoryReviewJobStore(), 30_000, 30_000);
  });
  test("oversized Retry-After caps at 60 seconds", async () => {
    await reviewPrReadRetryAfterRaisesFloor(new MemoryReviewJobStore(), 600_000, 60_000);
  });
  test("review exhausts at count eight with the exact reason", async () => {
    await reviewPrReadExhaustsAtCountEight(new MemoryReviewJobStore());
  });
  test("review exhausts at twenty minutes", async () => {
    await reviewPrReadExhaustsAtTwentyMinutes(new MemoryReviewJobStore());
  });
  test("follow-up seed 503 defers, preserves pending wakes, then recovers", async () => {
    await followUpPrReadSeed503DefersThenRecovers(new MemoryReviewJobStore());
  });
  test("follow-up exhausts by time into the exact failed reason", async () => {
    await followUpPrReadExhaustsByTime(new MemoryReviewJobStore());
  });
  for (const variant of ["404", "403", "429", "plain-text-503"] as const) {
    test(`non-qualifying ${variant} takes no pr-read wait`, async () => {
      await reviewPrReadNonQualifyingNoWait(new MemoryReviewJobStore(), variant);
    });
  }
  test("cancellation wins over a qualifying failure", async () => {
    await reviewPrReadCancellationWins(new MemoryReviewJobStore());
  });
  test("due closed review skips without inference", async () => {
    await reviewPrReadDueClosedSkipsWithoutInference(new MemoryReviewJobStore());
  });
  test("due moved follow-up skips without inference", async () => {
    await followUpPrReadDueMovedHeadSkips(new MemoryReviewJobStore());
  });
  test("reclaimed follow-up repeats fresh checks: malformed fails, moved skips", async () => {
    await followUpPrReadReclaimedMalformedThenMovedSkips(new MemoryReviewJobStore());
  });
  test("due missing head fails ordinarily without a wait", async () => {
    await reviewPrReadDueMissingHeadFailsOrdinarily(new MemoryReviewJobStore());
  });
  test("refused requeue recovers through lease expiry", async () => {
    await githubPrReadRefusedRequeueRecoversThroughLease(new MemoryReviewJobStore());
  });
  test("lost acknowledgement reconciles the queued write once", async () => {
    await githubPrReadLostAckReconcilesQueued(new MemoryReviewJobStore());
  });
  test("unreadable reconciliation stopswithout claiming an outcome", async () => {
    await githubPrReadUnreadableReconcileStops(new MemoryReviewJobStore());
  });
});

describe("github PR-read tick fences", () => {
  async function leasedFollowUp(store: MemoryReviewJobStore) {
    await store.enqueueIssue(
      makeIssueJob({
        delivery: "pr-read-tick-fence",
        owner: OWNER,
        repo: REPO,
        issueNumber: 12,
        mode: "follow-up",
        prNumber: 7,
        headSha: HEAD,
      })
    );
    const leased = await store.lease("worker-x", 60_000, new Date(), ["follow-up"]);
    if (!leased) throw new Error("expected a follow-up lease");
    return leased;
  }

  const waitErr = () => new GithubPrReadWaitError({ method: "GET", status: 503 }, new Error("boom"));

  test("stale generation authorizes no settlement write", async () => {
    const store = new MemoryReviewJobStore();
    const leased = await leasedFollowUp(store);
    const rows = (store as unknown as { rows: Array<{ payload: Record<string, unknown> }> }).rows;
    rows[0]!.payload = { ...(rows[0]!.payload ?? {}), generation: 99 };
    let settled = 0;
    const handled = await handleGithubPrReadTickError(
      {
        store,
        row: leased,
        leasedBy: "worker-x",
        nowMs: Date.now(),
        role: "worker",
        logger: () => undefined,
        settle: async () => {
          settled += 1;
        },
      },
      waitErr()
    );
    expect(handled).toBe(true);
    expect(settled).toBe(0);
    const row = await store.get(leased.id);
    expect(row?.error).toBeNull();
    expect(row?.resultReason).toBeNull();
  });

  test("lost ownership authorizes no settlement write", async () => {
    const store = new MemoryReviewJobStore();
    const leased = await leasedFollowUp(store);
    await store.expireLease(leased.id, "worker-x", new Date());
    await store.reclaimExpired(5, new Date(Date.now() + 1_000), 1_000, ["follow-up"]);
    const other = await store.lease("other", 60_000, new Date(), ["follow-up"]);
    expect(other?.leasedBy).toBe("other");
    let settled = 0;
    const handled = await handleGithubPrReadTickError(
      {
        store,
        row: leased,
        leasedBy: "worker-x",
        nowMs: Date.now(),
        role: "worker",
        logger: () => undefined,
        settle: async () => {
          settled += 1;
        },
      },
      waitErr()
    );
    expect(handled).toBe(true);
    expect(settled).toBe(0);
    expect((await store.get(leased.id))?.leasedBy).toBe("other");
  });

  test("non pr-read errors are not handled", async () => {
    const store = new MemoryReviewJobStore();
    const leased = await leasedFollowUp(store);
    const handled = await handleGithubPrReadTickError(
      {
        store,
        row: leased,
        leasedBy: "worker-x",
        nowMs: Date.now(),
        role: "worker",
        logger: () => undefined,
        settle: async () => undefined,
      },
      new Error("boom")
    );
    expect(handled).toBe(false);
  });
});

describe("ordinary follow-up checkout and seed sites", () => {
  async function seedOrigin(root: string): Promise<{ origin: string; head: string; stop: () => void }> {
    const src = join(root, "src");
    await mkdir(src, { recursive: true });
    git(src, ["init", "-q", "-b", "main"]);
    git(src, ["config", "user.email", "test@example.com"]);
    git(src, ["config", "user.name", "test"]);
    await Bun.write(join(src, "app.txt"), "base\n");
    git(src, ["add", "-A"]);
    git(src, ["commit", "-qm", "base"]);
    git(src, ["checkout", "-qb", "feature"]);
    await Bun.write(join(src, "app.txt"), "head\n");
    git(src, ["commit", "-qam", "head"]);
    const head = git(src, ["rev-parse", "HEAD"]);
    const originRoot = join(root, "origin");
    const bare = join(originRoot, OWNER, `${REPO}.git`);
    await mkdir(join(originRoot, OWNER), { recursive: true });
    git(join(originRoot, OWNER), ["clone", "-q", "--bare", src, bare]);
    git(bare, ["update-server-info"]);
    const server = startOrigin(originRoot);
    return { origin: `http://127.0.0.1:${server.port}`, head, stop: () => server.stop() };
  }

  function checkoutApi(origin: string, getPR: () => Promise<unknown>) {
    return {
      getRepo: async () => ({
        name: REPO,
        full_name: `${OWNER}/${REPO}`,
        html_url: `https://github.com/${OWNER}/${REPO}`,
        clone_url: `${origin}/${OWNER}/${REPO}.git`,
        default_branch: "main",
        owner: { login: OWNER },
        private: false,
      }),
      getPR,
    };
  }

  function checkoutOpts(origin: string, api: unknown, extra: Record<string, unknown> = {}): PiWorkerJobOptions {
    return {
      kind: "follow-up",
      owner: OWNER,
      repo: REPO,
      issueNumber: 12,
      prNumber: 7,
      headSha: HEAD,
      forgeKind: "github",
      config: {
        workdir: "/tmp/jumi-pr-read-checkout",
        home: "/tmp/jumi-pr-read-home",
        giteaUrl: origin,
        giteaToken: "test-token",
        botUsername: "jumi",
      },
      api,
      deployment: { mode: "pi", catalog: {}, allowlist: [] },
      ...extra,
    } as unknown as PiWorkerJobOptions;
  }

  test("checkout 503 throws the wait error; healthy detail checks out", async () => {
    await withTempDirs(["jumi-pr-read-origin-", "jumi-pr-read-work-"], async (root, workRoot) => {
      const { origin, head, stop } = await seedOrigin(root!);
      const pr = {
        number: 7,
        title: "Fix",
        body: "",
        state: "open",
        html_url: "https://github.com/kirmanak/demo/pull/7",
        user: { login: "jumi" },
        head: {
          ref: "feature",
          sha: head,
          repo: { full_name: `${OWNER}/${REPO}`, clone_url: `${origin}/${OWNER}/${REPO}.git` },
        },
        base: { ref: "main", sha: "base" },
        merged: false,
        created_at: "",
        updated_at: "",
      };
      try {
        const failing = checkoutApi(origin, async () => {
          throw evidenceError(503);
        });
        const err = await tickError(() =>
          preparePiWorkerCheckout(checkoutOpts(origin, failing), join(workRoot!, "checkout"), () => undefined)
        );
        expect(isGithubPrReadWaitError(err)).toBe(true);
        expect(githubPrReadWaitErrorFrom(err, true)).toBeUndefined();

        const healthy = checkoutApi(origin, async () => pr);
        const done = await preparePiWorkerCheckout(
          checkoutOpts(origin, healthy, { headSha: head }),
          join(workRoot!, "checkout"),
          () => undefined
        );
        expect(done.branch).toBe("feature");
        expect(done.headSha).toBe(head);
        await done.cleanup();

        const moved = await tickError(() =>
          preparePiWorkerCheckout(
            checkoutOpts(origin, healthy, { headSha: HEAD, prevError: encodeInfraMarker(1, Date.now()) }),
            join(workRoot!, "checkout"),
            () => undefined
          )
        );
        expect(moved).toBeInstanceOf(PiClosedPrSkip);
        expect((moved as Error).message).toBe(`PR head changed from ${HEAD} to ${head}`);
      } finally {
        stop();
      }
    });
  });

  test("due-retry malformed checkout detail fails ordinarily, not as a closed-PR skip", async () => {
    await withTempDirs(["jumi-pr-read-origin-", "jumi-pr-read-work-"], async (root, workRoot) => {
      const { origin, head, stop } = await seedOrigin(root!);
      const basePr = {
        number: 7,
        title: "Fix",
        body: "",
        state: "open",
        html_url: "https://github.com/kirmanak/demo/pull/7",
        user: { login: "jumi" },
        head: {
          ref: "feature",
          sha: head,
          repo: { full_name: `${OWNER}/${REPO}`, clone_url: `${origin}/${OWNER}/${REPO}.git` },
        },
        base: { ref: "main", sha: "base" },
        merged: false,
        created_at: "",
        updated_at: "",
      };
      const dueOpts = { headSha: head, prevError: encodeInfraMarker(1, Date.now()) };
      try {
        // Healthy due-retry detail on the stored head still checks out.
        const healthyDue = await preparePiWorkerCheckout(
          checkoutOpts(
            origin,
            checkoutApi(origin, async () => basePr),
            dueOpts
          ),
          join(workRoot!, "checkout"),
          () => undefined
        );
        expect(healthyDue.branch).toBe("feature");
        expect(healthyDue.headSha).toBe(head);
        await healthyDue.cleanup();

        // Missing state must not become a terminal closed-PR skip: the
        // due-retry validator runs before the resolver's close check.
        const missingState = await tickError(() =>
          preparePiWorkerCheckout(
            checkoutOpts(
              origin,
              checkoutApi(origin, async () => ({ ...basePr, state: undefined })),
              dueOpts
            ),
            join(workRoot!, "checkout"),
            () => undefined
          )
        );
        expect(missingState).not.toBeInstanceOf(PiClosedPrSkip);
        expect(isGithubPrReadWaitError(missingState)).toBe(false);
        expect((missingState as Error).message).toContain("github PR detail malformed");
        expect((missingState as Error).message).toContain("PR state missing");

        // A truthy non-boolean merged flag is malformed, not merged work.
        const malformedMerged = await tickError(() =>
          preparePiWorkerCheckout(
            checkoutOpts(
              origin,
              checkoutApi(origin, async () => ({ ...basePr, merged: "yes" })),
              dueOpts
            ),
            join(workRoot!, "checkout"),
            () => undefined
          )
        );
        expect(malformedMerged).not.toBeInstanceOf(PiClosedPrSkip);
        expect(isGithubPrReadWaitError(malformedMerged)).toBe(false);
        expect((malformedMerged as Error).message).toContain("github PR detail malformed");
        expect((malformedMerged as Error).message).toContain("PR merged state malformed");

        // Confirmed obsolete detail keeps the existing skip settlement.
        const closed = await tickError(() =>
          preparePiWorkerCheckout(
            checkoutOpts(
              origin,
              checkoutApi(origin, async () => ({ ...basePr, state: "closed" })),
              dueOpts
            ),
            join(workRoot!, "checkout"),
            () => undefined
          )
        );
        expect(closed).toBeInstanceOf(PiClosedPrSkip);
        expect((closed as Error).message).toBe("PR is closed");
        const merged = await tickError(() =>
          preparePiWorkerCheckout(
            checkoutOpts(
              origin,
              checkoutApi(origin, async () => ({ ...basePr, merged: true })),
              dueOpts
            ),
            join(workRoot!, "checkout"),
            () => undefined
          )
        );
        expect(merged).toBeInstanceOf(PiClosedPrSkip);
        expect((merged as Error).message).toBe("PR is already merged");

        // Outside a due retry the resolver keeps its existing close skip.
        const notDue = await tickError(() =>
          preparePiWorkerCheckout(
            checkoutOpts(
              origin,
              checkoutApi(origin, async () => ({ ...basePr, state: undefined })),
              {
                headSha: head,
              }
            ),
            join(workRoot!, "checkout"),
            () => undefined
          )
        );
        expect(notDue).toBeInstanceOf(PiClosedPrSkip);
        expect((notDue as Error).message).toBe("PR is closed");
      } finally {
        stop();
      }
    });
  });

  test("credit-wrapped due-retry checkout still validates moved and malformed detail", async () => {
    await withTempDirs(["jumi-pr-read-origin-", "jumi-pr-read-work-"], async (root, workRoot) => {
      const { origin, head, stop } = await seedOrigin(root!);
      const basePr = {
        number: 7,
        title: "Fix",
        body: "",
        state: "open",
        html_url: "https://github.com/kirmanak/demo/pull/7",
        user: { login: "jumi" },
        head: {
          ref: "feature",
          sha: head,
          repo: { full_name: `${OWNER}/${REPO}`, clone_url: `${origin}/${OWNER}/${REPO}.git` },
        },
        base: { ref: "main", sha: "base" },
        merged: false,
        created_at: "",
        updated_at: "",
      };
      // A pool credit hold requeues the due lease carrying the infra marker
      // inside its credit-wait marker (jumi#1412/#1445): validation must
      // look through the wrapper, not at the raw previous error.
      const firstFailAt = Date.now();
      const wrapped = encodePiCreditDeferMarker({
        untilMs: firstFailAt + 60_000,
        pool: "pool-a",
        carriedMarker: encodeInfraMarker(1, firstFailAt),
      });
      try {
        // Healthy wrapped due-retry detail on the stored head still checks out.
        const healthyDue = await preparePiWorkerCheckout(
          checkoutOpts(
            origin,
            checkoutApi(origin, async () => basePr),
            { headSha: head, prevError: wrapped }
          ),
          join(workRoot!, "checkout"),
          () => undefined
        );
        expect(healthyDue.branch).toBe("feature");
        expect(healthyDue.headSha).toBe(head);
        await healthyDue.cleanup();

        // Moved head: the wrapped marker must not let the follow-up run on
        // a head the job was not triggered for.
        const moved = await tickError(() =>
          preparePiWorkerCheckout(
            checkoutOpts(
              origin,
              checkoutApi(origin, async () => basePr),
              { headSha: HEAD, prevError: wrapped }
            ),
            join(workRoot!, "checkout"),
            () => undefined
          )
        );
        expect(moved).toBeInstanceOf(PiClosedPrSkip);
        expect((moved as Error).message).toBe(`PR head changed from ${HEAD} to ${head}`);

        // Malformed detail fails ordinarily for reclaim, not as a terminal
        // closed-PR skip from the resolver's close check.
        const malformed = await tickError(() =>
          preparePiWorkerCheckout(
            checkoutOpts(
              origin,
              checkoutApi(origin, async () => ({ ...basePr, state: undefined })),
              { headSha: head, prevError: wrapped }
            ),
            join(workRoot!, "checkout"),
            () => undefined
          )
        );
        expect(malformed).not.toBeInstanceOf(PiClosedPrSkip);
        expect((malformed as Error).message).toContain("github PR detail malformed");
        expect((malformed as Error).message).toContain("PR state missing");
      } finally {
        stop();
      }
    });
  });

  test("credit-wrapped due-retry seed and review admission still validate detail", async () => {
    await withTempDirs(["jumi-pr-read-seed-"], async (root) => {
      const workdir = join(root!, "work");
      await mkdir(workdir, { recursive: true });
      const firstFailAt = Date.now();
      const wrapped = encodePiCreditDeferMarker({
        untilMs: firstFailAt + 60_000,
        pool: "pool-a",
        carriedMarker: encodeInfraMarker(1, firstFailAt),
      });
      const prDetail = (extra: Record<string, unknown>) => ({
        number: 7,
        title: "Fix",
        body: "",
        state: "open",
        html_url: "https://github.com/kirmanak/demo/pull/7",
        user: { login: "jumi" },
        head: { ref: "feature", sha: HEAD, repo: null },
        base: { ref: "main", sha: "base" },
        merged: false,
        ...extra,
      });
      const seedWith = (pr: unknown) =>
        preparePiWorkerPrSeed({
          api: { getPR: async () => pr } as never,
          owner: OWNER,
          repo: REPO,
          prNumber: 7,
          workdir,
          log: () => undefined,
          prReadRetry: { eligible: true, prevError: wrapped, headSha: HEAD },
        });

      const closed = await tickError(() => seedWith(prDetail({ state: "closed" })));
      expect(closed).toBeInstanceOf(PiClosedPrSkip);
      expect((closed as Error).message).toBe("PR is closed");

      const moved = await tickError(() => seedWith(prDetail({ head: { ref: "feature", sha: "moved", repo: null } })));
      expect(moved).toBeInstanceOf(PiClosedPrSkip);
      expect((moved as Error).message).toBe(`PR head changed from ${HEAD} to moved`);

      // Malformed seed detail keeps the fail-open undefined seed (the caller
      // then fails ordinarily) instead of proceeding blind on the live pull.
      const malformed = await seedWith(prDetail({ state: undefined }));
      expect(malformed.pr).toBeUndefined();

      // Ordinary review admission shares the same due-retry gate: malformed
      // detail throws before any result is persisted, healthy detail continues.
      const reviewJob = (pr: unknown) =>
        ({
          api: { getPR: async () => pr },
          owner: OWNER,
          repo: REPO,
          prNumber: 7,
          headSha: HEAD,
          prevError: wrapped,
          forgeKind: "github",
          deployment: { mode: "pi", catalog: {}, allowlist: [] },
          config: { botUsername: "jumi" },
          logger: () => undefined,
        }) as never;
      let persisted = false;
      const persist = async () => {
        persisted = true;
      };
      const malformedReview = await tickError(() =>
        prepareReviewPrVisibility(reviewJob(prDetail({ state: undefined })), persist)
      );
      expect(isGithubPrReadWaitError(malformedReview)).toBe(false);
      expect((malformedReview as Error).message).toContain("github PR detail malformed");
      expect((malformedReview as Error).message).toContain("PR state missing");
      expect(persisted).toBe(false);

      const healthyReview = await prepareReviewPrVisibility(reviewJob(prDetail({})), persist);
      expect(healthyReview.status).toBe("continue");
      if (healthyReview.status === "continue") expect(healthyReview.pr.number).toBe(7);
      expect(persisted).toBe(false);
    });
  });

  test("seed 503 keeps evidence only when eligible; closed due detail skips", async () => {
    await withTempDirs(["jumi-pr-read-seed-"], async (root) => {
      const workdir = join(root!, "work");
      await mkdir(workdir, { recursive: true });
      const failingApi = {
        getPR: async () => {
          throw evidenceError(503);
        },
      };
      const wait = await tickError(() =>
        preparePiWorkerPrSeed({
          api: failingApi as never,
          owner: OWNER,
          repo: REPO,
          prNumber: 7,
          workdir,
          log: () => undefined,
          prReadRetry: { eligible: true, prevError: null, headSha: HEAD },
        })
      );
      expect(isGithubPrReadWaitError(wait)).toBe(true);

      const ineligible = await preparePiWorkerPrSeed({
        api: failingApi as never,
        owner: OWNER,
        repo: REPO,
        prNumber: 7,
        workdir,
        log: () => undefined,
        prReadRetry: { eligible: false, prevError: null, headSha: HEAD },
      });
      expect(ineligible.pr).toBeUndefined();

      const closedApi = {
        getPR: async () => ({
          number: 7,
          title: "Fix",
          body: "",
          state: "closed",
          html_url: "https://github.com/kirmanak/demo/pull/7",
          user: { login: "jumi" },
          head: { ref: "feature", sha: HEAD, repo: null },
          base: { ref: "main", sha: "base" },
          merged: false,
        }),
      };
      const closed = await tickError(() =>
        preparePiWorkerPrSeed({
          api: closedApi as never,
          owner: OWNER,
          repo: REPO,
          prNumber: 7,
          workdir,
          log: () => undefined,
          prReadRetry: { eligible: true, prevError: encodeInfraMarker(1, Date.now()), headSha: HEAD },
        })
      );
      expect(closed).toBeInstanceOf(PiClosedPrSkip);
      expect((closed as Error).message).toBe("PR is closed");
    });
  });

  test("a post-push GET 503 is not converted into a pr-read wait", async () => {
    let pushed = false;
    const err = await tickError(() =>
      guardAndPushPiWorkerBranch({
        getPR: async () => {
          throw evidenceError(503);
        },
        owner: OWNER,
        repo: REPO,
        prNumber: 7,
        kind: "follow-up",
        jobHeadSha: HEAD,
        checkoutHeadSha: HEAD,
        log: () => undefined,
        run: async () => {
          pushed = true;
          return "";
        },
        workdir: "/tmp",
        branch: "feature",
        skipPush: false,
      })
    );
    expect(isGithubPrReadWaitError(err)).toBe(false);
    expect(qualifyingGithubPrReadFailure(err)?.status).toBe(503);
    expect(pushed).toBe(false);
  });
});

describe("pr-read exhaustion kick eligibility", () => {
  async function seedFailedFollowUp(
    store: MemoryReviewJobStore,
    opts: { reason?: string; headSha?: string; delivery?: string; outcome?: "failed" | "succeeded" } = {}
  ): Promise<number> {
    const headSha = opts.headSha ?? HEAD;
    await store.enqueueIssue(
      makeIssueJob({
        delivery: opts.delivery ?? `pr-read-kick-${headSha.slice(0, 6)}-${opts.reason ?? "failed"}`,
        owner: OWNER,
        repo: REPO,
        issueNumber: 12,
        mode: "follow-up",
        prNumber: 7,
        headSha,
      })
    );
    const leased = await store.lease("worker", 60_000, new Date(), ["follow-up"]);
    if (!leased) throw new Error("expected a follow-up lease");
    if (opts.outcome === "succeeded") {
      await store.saveResult(leased.id, "worker", { kind: "markdown", markdown: "done" });
      await store.markPublished(leased.id, "worker", { state: "succeeded" });
    } else {
      const reason = opts.reason ?? GITHUB_PR_READ_EXHAUSTED_REASON;
      await store.saveResult(leased.id, "worker", { kind: "error", error: reason });
      await store.markPublished(leased.id, "worker", { state: "failed", reason });
    }
    return leased.id;
  }

  const kickInput = (key: string, extra: Record<string, unknown> = {}) => ({
    owner: OWNER,
    repo: REPO,
    prNumber: 7,
    headSha: HEAD,
    kick: GITHUB_PR_READ_EXHAUSTED_REASON,
    actor: "operator",
    idempotencyKey: key,
    delivery: `kick-${key}`,
    ...extra,
  });

  test("exact reason is kickable; generic infra/spawn stays ineligible", async () => {
    expect(followUpKickWhy(GITHUB_PR_READ_EXHAUSTED_REASON)).toBeUndefined();
    expect(followUpKickWhy(INFRA_SPAWN_REASON)).toContain("No kick");
    expect(followUpKickWhy("Jumi failed: max attempts exceeded")).toBeUndefined();

    const store = new MemoryReviewJobStore();
    await seedFailedFollowUp(store, {});
    const groups = await buildBoardGroups(store);
    const cards = groups.needs_kick.filter((item) => item.kind === "follow-up");
    expect(cards).toHaveLength(1);
    expect(cards[0]?.kick?.effect).toBe(FOLLOWUP_REQUEUE_KICK_EFFECT);
    expect(cards[0]?.kick?.kick).toBe(GITHUB_PR_READ_EXHAUSTED_REASON);

    const kicked = await store.requeueKick(kickInput("kick-1"));
    expect(kicked.status).toBe("ok");
    if (kicked.status === "ok") {
      expect(kicked.job.kind).toBe("follow-up");
      expect(kicked.job.headSha).toBe(HEAD);
      expect(kicked.job.state).toBe("queued");
    }
    const inflight = (await store.listInflight(20)).filter((row) => row.kind === "follow-up" && row.state === "queued");
    expect(inflight).toHaveLength(1);
    const again = await store.requeueKick(kickInput("kick-2"));
    expect(again.status).toBe("rejected");
    expect(
      (await store.listInflight(20)).filter((row) => row.kind === "follow-up" && row.state === "queued")
    ).toHaveLength(1);
  });

  test("generic infra/spawn gets no card and no kick", async () => {
    const store = new MemoryReviewJobStore();
    await seedFailedFollowUp(store, { reason: INFRA_SPAWN_REASON });
    const groups = await buildBoardGroups(store);
    expect(groups.needs_kick.filter((item) => item.kind === "follow-up")).toHaveLength(0);
    const kicked = await store.requeueKick(kickInput("kick-infra", { kick: INFRA_SPAWN_REASON, headSha: HEAD }));
    expect(kicked.status).toBe("rejected");
    expect((await store.listInflight(20)).filter((row) => row.kind === "follow-up")).toHaveLength(0);
  });

  test("moved head and in-flight work refuse the card and the kick", async () => {
    const movedStore = new MemoryReviewJobStore();
    await seedFailedFollowUp(movedStore, {});
    await seedFailedFollowUp(movedStore, {
      headSha: "movedhead",
      outcome: "succeeded",
      delivery: "pr-read-kick-moved",
    });
    const movedGroups = await buildBoardGroups(movedStore);
    expect(movedGroups.needs_kick.filter((item) => item.kind === "follow-up")).toHaveLength(0);

    const store = new MemoryReviewJobStore();
    await seedFailedFollowUp(store, {});
    const staleKick = await store.requeueKick(
      kickInput("kick-moved", { forge: { state: "open", merged: false, headSha: "movedhead" } })
    );
    expect(staleKick.status).toBe("rejected");
    if (staleKick.status === "rejected") expect(staleKick.code).toBe("stale-kick");

    await store.enqueueIssue(
      makeIssueJob({
        delivery: "pr-read-kick-inflight",
        owner: OWNER,
        repo: REPO,
        issueNumber: 12,
        mode: "follow-up",
        prNumber: 7,
        headSha: HEAD,
      })
    );
    const groups = await buildBoardGroups(store);
    expect(groups.needs_kick.filter((item) => item.kind === "follow-up")).toHaveLength(0);
    const conflictKick = await store.requeueKick(kickInput("kick-inflight"));
    expect(conflictKick.status).toBe("rejected");
    if (conflictKick.status === "rejected") expect(conflictKick.code).toBe("conflict");
  });

  test("a failed kick lookup queues nothing", async () => {
    let inserts = 0;
    const access = {
      findTerminal: async () => {
        throw new Error("ledger down");
      },
      isInFlight: async () => false,
      generationFor: async () => 0,
      insert: async () => {
        inserts += 1;
        return undefined;
      },
      clearSit: async () => undefined,
      recordKick: async () => ({ id: 1 }) as never,
    };
    await expect(queueFailedFollowUpKick(access, kickInput("kick-lookup") as never, false)).rejects.toThrow(
      "ledger down"
    );
    expect(inserts).toBe(0);
  });
});

describe("pr-read reason through bounded reclaim publication", () => {
  test("failure-comment outages settle failed with the exact reason preserved", async () => {
    const store = new MemoryReviewJobStore();
    await store.enqueueIssue(
      makeIssueJob({
        delivery: "pr-read-reclaim",
        owner: OWNER,
        repo: REPO,
        issueNumber: 12,
        mode: "follow-up",
        prNumber: 7,
        headSha: HEAD,
      })
    );
    const leased = await store.lease("dead-worker", 1, new Date(Date.now() - 60_000), ["follow-up"]);
    if (!leased) throw new Error("expected a follow-up lease");
    await store.saveResult(leased.id, "dead-worker", {
      kind: "error",
      error: GITHUB_PR_READ_EXHAUSTED_REASON,
    });
    const api = makeReviewApi({
      createIssueComment: async () => {
        throw new Error(
          "Gitea API POST https://gitea.example.com/api/v1/repos/kirmanak/demo/issues/12/comments → 502: Bad Gateway"
        );
      },
      createPullReview: async () => {
        throw new Error(
          "Gitea API POST https://gitea.example.com/api/v1/repos/kirmanak/demo/issues/12/comments → 502: Bad Gateway"
        );
      },
    }) as never;
    for (let i = 0; i < RECLAIM_PUBLISH_MAX_FAILURES + 1; i++) {
      await reclaimExpiredJobs(store, api, makeConfig({ maxJobAttempts: 5 }), () => undefined);
    }
    const row = await store.get(leased.id);
    expect(row?.state).toBe("failed");
    expect(row?.resultReason).toBe(GITHUB_PR_READ_EXHAUSTED_REASON);
    expect(row?.error).toBe(GITHUB_PR_READ_EXHAUSTED_REASON);
  });
});
