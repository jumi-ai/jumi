import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GiteaAPI } from "../src/api.ts";
import { makeReviewApi } from "../src/forge_fake.ts";
import { type PiJobSeams, runPiReviewJob } from "../src/pi_jobs.ts";
import { loadPiReviewScope, type PiScopeInput } from "../src/pi_jobs_scope.ts";
import type { ReviewApi } from "../src/ports.ts";
import { withEnv } from "./harness/env.ts";
import { git } from "./harness/git.ts";
import { contextText, type LoopbackStep, makeLoopback } from "./harness/loopback.ts";

const GO_ENDPOINT = "https://opencode.ai/zen/go/v1";
const OWNER = "o";
const REPO = "r";
const PR_NUMBER = 20;
const ISSUE_NUMBER = 19;
const ISSUE_BRANCH = "jumi/issue-19-limit-input";
const ISSUE_TITLE = "LIMIT-INPUT-TITLE-7c1f";
const ISSUE_BODY = "## Acceptance\n- LOWER-BOUND-ACCEPTANCE-9d2e";
const ISSUE_ACCEPTANCE = "LOWER-BOUND-ACCEPTANCE-9d2e";
const PR_TITLE = "Unrelated pull request title 4b2e";
const PR_BODY = "Unrelated PR body text 8f3a.";
const CANDIDATE_AUTHOR = "driver";
const CANDIDATE_PR_TITLE = "CANDIDATE-PR-TITLE-5e6f";
const CANDIDATE_PR_BODY = "CANDIDATE-PR-BODY-1a2b";
const EXPECTED_ISSUE_URL = `https://gitea.example/api/v1/repos/${OWNER}/${REPO}/issues/${ISSUE_NUMBER}`;

function piDeployment() {
  return {
    mode: "pi" as const,
    catalog: {
      "pi-go-spark": {
        provider: "pi-go-spark",
        model: "loopback-1",
        effort: "high",
        endpoint: GO_ENDPOINT,
        fundingPool: "go-pool",
        payer: "go-subscription",
        credentialRef: "env:EXAMPLE_GO_KEY",
        scopes: ["public"],
        sku: "contributor",
      },
    } as never,
    allowlist: ["pi-go-spark"],
  };
}

let loopbackSeq = 0;
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function issuePayload(overrides: Record<string, unknown> = {}) {
  return {
    number: ISSUE_NUMBER,
    title: ISSUE_TITLE,
    body: ISSUE_BODY,
    state: "open",
    html_url: `https://gitea.example/${OWNER}/${REPO}/issues/${ISSUE_NUMBER}`,
    user: { login: CANDIDATE_AUTHOR },
    assignee: null,
    assignees: [],
    updated_at: "2026-12-25T00:00:00Z",
    created_at: "2026-12-25T00:00:00Z",
    ...overrides,
  };
}

function prShapePayload() {
  return {
    ...issuePayload(),
    title: CANDIDATE_PR_TITLE,
    body: CANDIDATE_PR_BODY,
    pull_request: {
      merged: false,
      merged_at: null,
      draft: false,
      html_url: `https://forge.example/${OWNER}/${REPO}/pulls/${ISSUE_NUMBER}`,
    },
  };
}

function taskFromIssuePayload(payload: Record<string, unknown>) {
  return {
    number: payload.number as number,
    title: payload.title as string,
    body: payload.body as string,
    state: "open" as const,
    html_url: payload.html_url as string,
    user: payload.user as { login: string },
    updated_at: payload.updated_at as string,
    created_at: payload.created_at as string,
    ...("pull_request" in payload ? { pull_request: payload.pull_request } : {}),
    ...("is_pull" in payload ? { is_pull: payload.is_pull } : {}),
  };
}

function scriptedFetch(issueResponse: { status: number; body: unknown }) {
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    const href = String(url);
    if (href === EXPECTED_ISSUE_URL) {
      expect(init?.method ?? "GET").toBe("GET");
      expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe("token gitea-token");
      if (issueResponse.status !== 200) {
        return new Response(JSON.stringify({ message: "issue not found" }), {
          status: issueResponse.status,
          headers: { "Content-Type": "application/json" },
        });
      }
      return Response.json(issueResponse.body);
    }
    throw new Error(`unexpected HTTP request: ${href}`);
  }) as unknown as typeof fetch;
}

function repoFixture() {
  return {
    name: REPO,
    full_name: `${OWNER}/${REPO}`,
    html_url: `https://gitea.example/${OWNER}/${REPO}`,
    clone_url: `https://gitea.example/${OWNER}/${REPO}.git`,
    default_branch: "main",
    owner: { login: OWNER },
    private: false,
  };
}

function pullFixture(headSha: string, baseSha: string) {
  return {
    number: PR_NUMBER,
    title: PR_TITLE,
    body: PR_BODY,
    state: "open" as const,
    html_url: `https://gitea.example/${OWNER}/${REPO}/pulls/${PR_NUMBER}`,
    user: { login: CANDIDATE_AUTHOR },
    head: {
      ref: ISSUE_BRANCH,
      sha: headSha,
      repo: { full_name: `${OWNER}/${REPO}`, clone_url: `https://gitea.example/${OWNER}/${REPO}.git` },
    },
    base: { ref: "main", sha: baseSha },
    merged: false,
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
  };
}

/** Review API whose getIssue runs the real GiteaAPI mapping over scripted HTTP. */
function giteaIssueApi(issueResponse: { status: number; body: unknown }): ReviewApi {
  globalThis.fetch = scriptedFetch(issueResponse);
  const gitea = new GiteaAPI("https://gitea.example", "gitea-token");
  return makeReviewApi({
    getIssue: (owner, repo, index) => gitea.getIssue(owner, repo, index),
  }) as unknown as ReviewApi;
}

function firstUserMessageText(context: unknown): string {
  if (context && typeof context === "object") {
    const messages = (context as { messages?: unknown }).messages;
    if (Array.isArray(messages)) {
      for (const message of messages) {
        if (message && typeof message === "object" && (message as { role?: unknown }).role === "user") {
          return contextText(message);
        }
      }
    }
  }
  return contextText(context);
}

async function seedRepo(): Promise<{ seed: string; baseSha: string; headSha: string }> {
  const seed = await mkdtemp(join(tmpdir(), "jumi-pi-gitea-scope-"));
  git(process.cwd(), ["init", "-q", seed]);
  await writeFile(join(seed, "a.txt"), "seed\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "root"]);
  git(seed, ["branch", "-M", "main"]);
  await writeFile(join(seed, "a.txt"), "base\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "base"]);
  const baseSha = git(seed, ["rev-parse", "HEAD"]);
  git(seed, ["checkout", "-qb", ISSUE_BRANCH, baseSha]);
  await writeFile(join(seed, "src-limit.ts"), "export const limit = 1;\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-qm", "head"]);
  const headSha = git(seed, ["rev-parse", "HEAD"]);
  return { seed, baseSha, headSha };
}

async function runPromptReviewForIssueResponse(issueResponse: {
  status: number;
  body: unknown;
}): Promise<{ prompt: string; status: string }> {
  const { seed, baseSha, headSha } = await seedRepo();
  try {
    return await withEnv({ JUMI_ALLOW_UNSANDBOXED_REVIEWS: "1" }, async () => {
      const captured: { prompt?: string } = {};
      const steps: LoopbackStep[] = [{ tool: "jumi_set_verdict", args: { state: "success" } }];
      const seams: PiJobSeams = {
        sandboxAvailable: true,
        sessionDepsFor: async () => {
          const { runtime, model } = await makeLoopback(`jumi-pi-gitea-scope-loopback-${++loopbackSeq}`, steps, {
            onContext: (context) => {
              if (captured.prompt === undefined) captured.prompt = firstUserMessageText(context);
            },
          });
          return { modelRuntime: runtime, model, allowedFetchHosts: ["127.0.0.1"] };
        },
        workdirForReview: seed,
      };
      globalThis.fetch = scriptedFetch(issueResponse);
      const gitea = new GiteaAPI("https://gitea.example", "gitea-token");
      const api = makeReviewApi({
        getRepo: async () => repoFixture(),
        getPR: async () => pullFixture(headSha, baseSha),
        getPRFiles: async () => [
          {
            filename: "src-limit.ts",
            status: "modified",
            additions: 1,
            deletions: 1,
            changes: 2,
            patch: "@@ -1 +1 @@\n-old\n+new",
          },
        ],
        listCommitStatuses: async () => [{ id: 1, context: "build", status: "success" }],
        getIssue: (owner, repo, index) => gitea.getIssue(owner, repo, index),
      }) as unknown as ReviewApi;
      const result = await runPiReviewJob({
        owner: OWNER,
        repo: REPO,
        prNumber: PR_NUMBER,
        headSha,
        config: {
          workdir: seed,
          home: seed,
          giteaUrl: "https://gitea.example",
          giteaToken: "gitea-token",
          botUsername: "jumi",
          trustedSenderLogins: [CANDIDATE_AUTHOR],
        },
        api,
        logger: () => undefined,
        deployment: piDeployment(),
        forgeKind: "gitea",
        persist: async () => undefined,
        seams,
      });
      return { prompt: captured.prompt ?? "", status: result.status };
    });
  } finally {
    await rm(seed, { recursive: true, force: true });
  }
}

function scopeInput(api: ReviewApi, overrides: Partial<PiScopeInput> = {}): PiScopeInput {
  return {
    api: api as never,
    owner: OWNER,
    repo: REPO,
    prNumber: PR_NUMBER,
    pr: {
      number: PR_NUMBER,
      title: PR_TITLE,
      body: PR_BODY,
      state: "open",
      html_url: `https://gitea.example/${OWNER}/${REPO}/pulls/${PR_NUMBER}`,
      user: { login: CANDIDATE_AUTHOR },
      head: {
        ref: ISSUE_BRANCH,
        sha: "headsha",
        repo: { full_name: `${OWNER}/${REPO}` },
      },
      base: { ref: "main", sha: "basesha" },
      merged: false,
      created_at: "2026-12-25T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
    } as never,
    forgeKind: "gitea",
    botUsername: "jumi",
    deployerTrusted: [CANDIDATE_AUTHOR],
    defaultBranch: "main",
    prComments: [],
    ...overrides,
  };
}

function directGiteaApi(issue: Record<string, unknown>): ReviewApi {
  return makeReviewApi({
    getIssue: async () => taskFromIssuePayload(issue) as never,
  }) as unknown as ReviewApi;
}

describe("pi Gitea working-issue scope (#1556)", () => {
  test("ordinary null marker and omitted marker both deliver the issue block through real GiteaAPI.getIssue in runPiReviewJob", async () => {
    for (const payload of [issuePayload({ pull_request: null }), issuePayload()]) {
      const { prompt, status } = await runPromptReviewForIssueResponse({ status: 200, body: payload });
      expect(status).not.toBe("skipped");
      expect(prompt).toContain(`<working_issue number="${ISSUE_NUMBER}"`);
      expect(prompt).toContain(`<title>${ISSUE_TITLE}</title>`);
      expect(prompt).toContain(ISSUE_ACCEPTANCE);
      expect(prompt).not.toContain("Working issue scope unavailable");
    }
  });

  test("PR shape returned for the same branch starts the session with unavailable reason and withholds candidate title and body", async () => {
    const { prompt, status } = await runPromptReviewForIssueResponse({ status: 200, body: prShapePayload() });
    expect(status).not.toBe("skipped");
    expect(prompt).toContain("working-issue candidate is not an issue");
    expect(prompt).not.toContain(CANDIDATE_PR_TITLE);
    expect(prompt).not.toContain(CANDIDATE_PR_BODY);
    expect(prompt).not.toContain("<working_issue");
  });

  test("is_pull wins over null and omission, 404 is unreadable, and an unlisted author is denied, each withholding candidate text", async () => {
    for (const issue of [issuePayload({ pull_request: null, is_pull: true }), issuePayload({ is_pull: true })]) {
      const result = await loadPiReviewScope(scopeInput(directGiteaApi(issue)));
      expect(result.workingIssue).toBe(ISSUE_NUMBER);
      expect(result.addition).toContain("working-issue candidate is not an issue");
      expect(result.addition).not.toContain(ISSUE_TITLE);
      expect(result.addition).not.toContain(ISSUE_ACCEPTANCE);
      expect(result.addition).not.toContain("<working_issue");
    }

    const notFoundApi = giteaIssueApi({ status: 404, body: { message: "not found" } });
    const notFound = await loadPiReviewScope(scopeInput(notFoundApi));
    expect(notFound.addition).toContain("working issue unreadable");
    expect(notFound.addition).not.toContain(ISSUE_TITLE);
    expect(notFound.addition).not.toContain(ISSUE_ACCEPTANCE);
    expect(notFound.addition).not.toContain("<working_issue");

    const unauthorized = await loadPiReviewScope(
      scopeInput(directGiteaApi(issuePayload({ pull_request: null, user: { login: "outsider" } })), {
        deployerTrusted: [CANDIDATE_AUTHOR],
      })
    );
    expect(unauthorized.addition).toContain("working-issue author not authorized");
    expect(unauthorized.addition).not.toContain(ISSUE_TITLE);
    expect(unauthorized.addition).not.toContain(ISSUE_ACCEPTANCE);
    expect(unauthorized.addition).not.toContain("<working_issue");
  });

  test("a configured list and the no-list write-permission fallback both still decide authorization", async () => {
    const writeFallback = makeReviewApi({
      getIssue: async () => taskFromIssuePayload(issuePayload({ pull_request: null })) as never,
      getCollaboratorPermission: async () => ({ permission: "write", role_name: "write" }),
    }) as unknown as ReviewApi;
    const allowed = await loadPiReviewScope(scopeInput(writeFallback, { deployerTrusted: undefined }));
    expect(allowed.addition).toContain(ISSUE_TITLE);
    expect(allowed.addition).toContain(ISSUE_ACCEPTANCE);

    const readOnlyFallback = makeReviewApi({
      getIssue: async () => taskFromIssuePayload(issuePayload({ pull_request: null })) as never,
      getCollaboratorPermission: async () => ({ permission: "read", role_name: "read" }),
    }) as unknown as ReviewApi;
    const denied = await loadPiReviewScope(scopeInput(readOnlyFallback, { deployerTrusted: undefined }));
    expect(denied.addition).toContain("working-issue author not authorized");
    expect(denied.addition).not.toContain(ISSUE_TITLE);
    expect(denied.addition).not.toContain(ISSUE_ACCEPTANCE);
  });

  test("GitHub keeps omission passing and explicit null rejected; a later review reads changed evidence", async () => {
    const omittedApi = directGiteaApi(issuePayload());
    const githubOmitted = await loadPiReviewScope(scopeInput(omittedApi, { forgeKind: "github" }));
    expect(githubOmitted.addition).toContain(ISSUE_TITLE);
    expect(githubOmitted.addition).toContain(ISSUE_ACCEPTANCE);

    const nullApi = directGiteaApi(issuePayload({ pull_request: null }));
    const githubNull = await loadPiReviewScope(scopeInput(nullApi, { forgeKind: "github" }));
    expect(githubNull.addition).toContain("working-issue candidate is not an issue");
    expect(githubNull.addition).not.toContain(ISSUE_TITLE);
    expect(githubNull.addition).not.toContain(ISSUE_ACCEPTANCE);
    expect(githubNull.addition).not.toContain("<working_issue");

    let current = issuePayload({ pull_request: null });
    const mutableApi = makeReviewApi({
      getIssue: async () => taskFromIssuePayload(current) as never,
    }) as unknown as ReviewApi;
    const first = await loadPiReviewScope(scopeInput(mutableApi));
    expect(first.addition).toContain(ISSUE_TITLE);
    current = prShapePayload();
    const second = await loadPiReviewScope(scopeInput(mutableApi));
    expect(second.addition).toContain("working-issue candidate is not an issue");
    expect(second.addition).not.toContain(ISSUE_TITLE);
    expect(second.addition).not.toContain(ISSUE_ACCEPTANCE);
  });
});
