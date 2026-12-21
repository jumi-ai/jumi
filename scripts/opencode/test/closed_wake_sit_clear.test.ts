import { describe, expect, test } from "bun:test";
import { buildBoardGroups } from "../src/board.ts";
import { githubWebhookPolicy, handleGithubWebhookEvent } from "../src/github_webhook.ts";
import { TOO_MANY_FOLLOWUP_ROUNDS } from "../src/handover.ts";
import { MemoryReviewJobStore, QueueUnavailableError } from "../src/review_jobs.ts";
import { MemoryRouterSitStore } from "../src/router_sits.ts";
import type { IssueJob } from "../src/types.ts";
import { createWorkerFetchHandler } from "../src/worker_server.ts";
import {
  encodeJson,
  makeIssue,
  makeIssuePayload,
  makeLinkedIssue,
  makeRepo,
  makeUser,
  makeWorkerConfig,
  responseJson,
} from "./fixtures.ts";
import { workerIssuesRequest } from "./harness/webhook.ts";

type ProbeVariant = "succeeds" | "throws" | "returns nothing" | "returns a different number";

const PROBE_VARIANTS: ProbeVariant[] = ["succeeds", "throws", "returns nothing", "returns a different number"];

// A sit-clear outage must stay retryable: the forge gets 503 instead of an
// ack behind a stale card.
class ClearOutageSits extends MemoryRouterSitStore {
  override async clear(_owner: string, _repo: string, _number: number): Promise<void> {
    throw new QueueUnavailableError("down");
  }
}

describe("closing an issue that wakes a dependent clears the closed issue's sit", () => {
  const githubRepo = makeRepo({
    owner: makeUser({ login: "kirmanak" }),
    name: "demo",
    full_name: "kirmanak/demo",
    html_url: "https://github.com/kirmanak/demo",
    clone_url: "https://github.com/kirmanak/demo.git",
  });

  function githubIssue(overrides: Parameters<typeof makeIssue>[0] = {}) {
    return makeIssue({
      html_url: "https://github.com/kirmanak/demo/issues/12",
      assignee: null,
      assignees: [],
      labels: [{ name: "jumi" }],
      ...overrides,
    });
  }

  function githubPolicy() {
    return githubWebhookPolicy({
      webhookSecret: "webhook-secret",
      maxWebhookBytes: 1_048_576,
      allowedOrgs: ["kirmanak"],
      allowedRepos: [],
      botUsername: "kirmanak-jumi[bot]",
    });
  }

  function githubDeps(store: MemoryReviewJobStore, variant: ProbeVariant) {
    const closedNumber = 196;
    return {
      logger: (_message: string) => {},
      worker: {
        queue: { enqueue: (job: IssueJob) => store.enqueueIssue(job) },
        api: {
          getRepo: async () => githubRepo,
          listOpenPulls: async () => [],
          getCollaboratorPermission: async () => ({ permission: "write" }),
          listIssueBlocks: async (_owner: string, _repo: string, index: number) =>
            index === closedNumber
              ? [makeLinkedIssue({ number: 12, html_url: "https://github.com/kirmanak/demo/issues/12" })]
              : [],
          getIssue: async (_owner: string, _repo: string, index: number) => {
            if (index !== closedNumber) return githubIssue({ number: index, state: "open" });
            if (variant === "throws") throw new Error("forge down");
            if (variant === "returns nothing") return null as never;
            if (variant === "returns a different number")
              return githubIssue({ number: closedNumber + 1000, state: "closed" });
            return githubIssue({ number: closedNumber, state: "closed" });
          },
        },
        sits: store.sits,
      },
    };
  }

  function githubClosedBody() {
    return makeIssuePayload({
      action: "closed",
      issue: githubIssue({
        number: 196,
        html_url: "https://github.com/kirmanak/demo/issues/196",
        labels: [],
        state: "closed",
      }),
      repository: githubRepo,
      sender: makeUser({ login: "alice", type: "User" }),
    });
  }

  for (const variant of PROBE_VARIANTS) {
    test(`github: close wakes the dependent and clears the sit when the live re-read ${variant}`, async () => {
      const store = new MemoryReviewJobStore();
      await store.sits.remember("kirmanak", "demo", 196, "not-labeled");
      expect(await store.sits.get("kirmanak", "demo", 196)).toBeDefined();
      const response = await handleGithubWebhookEvent(
        encodeJson(githubClosedBody()),
        "issues",
        `github-close-wake-${variant}`,
        githubPolicy(),
        githubDeps(store, variant)
      );
      expect(response.status).toBe(202);
      expect(store.rows.some((row) => row.issueNumber === 12)).toBe(true);
      expect(store.rows.some((row) => row.issueNumber === 196)).toBe(false);
      expect(await store.sits.get("kirmanak", "demo", 196)).toBeUndefined();
    });
  }

  test("github: close with an unreadable probe records closure so board repair does not resurrect a latched sit", async () => {
    const store = new MemoryReviewJobStore();
    await store.setIssueSkipReason("kirmanak", "demo", 196, TOO_MANY_FOLLOWUP_ROUNDS);
    await store.sits.remember("kirmanak", "demo", 196, "implement-latch");
    const response = await handleGithubWebhookEvent(
      encodeJson(githubClosedBody()),
      "issues",
      "github-close-unreadable-latched",
      githubPolicy(),
      githubDeps(store, "throws")
    );
    expect(response.status).toBe(202);
    // The close handler clears the sit on the event; the closure marker is
    // recorded from the same event even though the live probe threw, so the
    // next board read's sit repair sees the closure and stays hands-off.
    expect(await store.sits.get("kirmanak", "demo", 196)).toBeUndefined();
    expect(await store.sits.isPullClosed?.("kirmanak", "demo", 196)).toBe(true);
    const groups = await buildBoardGroups(store, "github", null, { feedbackCeilingFor: async () => 3 });
    expect(await store.sits.get("kirmanak", "demo", 196)).toBeUndefined();
    expect(groups.needs_kick.some((entry) => entry.number === 196)).toBe(false);
    expect(groups.sitting.some((entry) => entry.number === 196)).toBe(false);
    expect(await store.readIssueSkipLatch("kirmanak", "demo", 196)).toMatchObject({
      skipReason: TOO_MANY_FOLLOWUP_ROUNDS,
    });
  });

  test("github: a sit-clear outage on a dependent-wake close answers 503", async () => {
    const store = new MemoryReviewJobStore();
    const sits = new ClearOutageSits();
    await sits.remember("kirmanak", "demo", 196, "not-labeled");
    const deps = githubDeps(store, "succeeds");
    const response = await handleGithubWebhookEvent(
      encodeJson(githubClosedBody()),
      "issues",
      "github-close-wake-clear-outage",
      githubPolicy(),
      { ...deps, worker: { ...deps.worker, sits: sits as never } }
    );
    expect(response.status).toBe(503);
    expect(await responseJson(response)).toEqual({ error: "queue unavailable" });
    expect(store.rows).toHaveLength(0);
    expect(await sits.get("kirmanak", "demo", 196)).toBeDefined();
  });

  function giteaApi(variant: ProbeVariant) {
    const closedNumber = 196;
    return {
      listOpenPulls: async () => [],
      getRepo: async () => makeRepo(),
      getCollaboratorPermission: async () => ({ permission: "write" }),
      listIssueBlocks: async (_owner: string, _repo: string, index: number) =>
        index === closedNumber
          ? [
              makeLinkedIssue({
                number: 206,
                title: "Slice two",
                html_url: "https://gitea.kirmanak.stream/kirmanak/demo/issues/206",
              }),
            ]
          : [],
      getIssue: async (_owner: string, _repo: string, index: number) => {
        if (index !== closedNumber) return makeIssue({ number: index });
        if (variant === "throws") throw new Error("forge down");
        if (variant === "returns nothing") return null as never;
        if (variant === "returns a different number")
          return makeIssue({ number: closedNumber + 1000, state: "closed" });
        return makeIssue({ number: closedNumber, state: "closed" });
      },
    };
  }

  for (const variant of PROBE_VARIANTS) {
    test(`gitea: close wakes the dependent and clears the sit when the live re-read ${variant}`, async () => {
      const store = new MemoryReviewJobStore();
      const handler = createWorkerFetchHandler(makeWorkerConfig(), {
        queue: { enqueue: (job: IssueJob) => store.enqueueIssue(job) },
        sits: store.sits,
        api: giteaApi(variant) as never,
      });
      await store.sits.remember("kirmanak", "demo", 196, "not-labeled");
      expect(await store.sits.get("kirmanak", "demo", 196)).toBeDefined();
      const response = await handler(
        await workerIssuesRequest(
          makeIssuePayload({ action: "closed", issue: makeIssue({ number: 196, state: "closed" }) }),
          {
            delivery: `gitea-close-wake-${variant}`,
          }
        )
      );
      expect(response.status).toBe(202);
      expect(store.rows.some((row) => row.issueNumber === 206)).toBe(true);
      expect(store.rows.some((row) => row.issueNumber === 196)).toBe(false);
      expect(await store.sits.get("kirmanak", "demo", 196)).toBeUndefined();
    });
  }

  test("gitea: a sit-clear outage on a dependent-wake close answers 503", async () => {
    const store = new MemoryReviewJobStore();
    const sits = new ClearOutageSits();
    await sits.remember("kirmanak", "demo", 196, "not-labeled");
    const handler = createWorkerFetchHandler(makeWorkerConfig(), {
      queue: { enqueue: (job: IssueJob) => store.enqueueIssue(job) },
      sits: sits as never,
      api: giteaApi("succeeds") as never,
    });
    const response = await handler(
      await workerIssuesRequest(
        makeIssuePayload({ action: "closed", issue: makeIssue({ number: 196, state: "closed" }) }),
        {
          delivery: "gitea-close-wake-clear-outage",
        }
      )
    );
    expect(response.status).toBe(503);
    expect(await responseJson(response)).toEqual({ error: "queue unavailable" });
    expect(store.rows).toHaveLength(0);
    expect(await sits.get("kirmanak", "demo", 196)).toBeDefined();
  });
});
