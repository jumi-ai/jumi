import { createGithubAppJwt, GITHUB_API_URL } from "./github_auth.ts";
import { type GithubComponent, githubRouteTemplate, recordGithubResponse } from "./github_metrics.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Single source of truth for the GitHub App webhook subscriptions the
 * router acts on. Each entry names the App event, the App permission that
 * gates its checkbox, and the behaviour that stops when the subscription
 * is missing. `README.md` renders this same list; `test/github_app_events`
 * fails when the two drift.
 *
 * Permission mapping follows the upstream webhook reference ("Webhook
 * events and payloads"): each event page names the minimum repository
 * permission a GitHub App needs to subscribe to that event.
 */
export type GithubAppEventRequirement = {
  event: string;
  permission: string;
  effect: string;
};

export const GITHUB_REQUIRED_APP_EVENTS: readonly GithubAppEventRequirement[] = [
  {
    event: "issues",
    permission: "Issues (read)",
    effect: "first-run implement pickup and cancel will not fire",
  },
  {
    event: "issue_comment",
    permission: "Issues (read)",
    effect: "follow-up wake on issue comments will not fire",
  },
  {
    event: "pull_request",
    permission: "Pull requests (read)",
    effect: "review enqueue, pickup-label handover and automerge label handling will not fire",
  },
  {
    event: "pull_request_review",
    permission: "Pull requests (read)",
    effect: "follow-up wake on pull request reviews will not fire",
  },
  {
    event: "pull_request_review_comment",
    permission: "Pull requests (read)",
    effect: "follow-up wake on review comments will not fire",
  },
  {
    event: "push",
    permission: "Contents (read)",
    effect: "conflict, shared-waiter and strict-refresh wakes on push will not fire",
  },
  {
    event: "workflow_job",
    permission: "Actions (read)",
    effect: "Actions CI review wake will not fire",
  },
  {
    event: "workflow_run",
    permission: "Actions (read)",
    effect: "Actions CI review wake on workflow runs will not fire",
  },
  {
    event: "status",
    permission: "Commit statuses (read)",
    effect: "review-green strict-refresh wake and non-Actions sibling-check wake will not fire",
  },
  {
    event: "check_run",
    permission: "Checks (read)",
    effect: "review-green strict-refresh wake and Checks sibling-check wake will not fire",
  },
  {
    event: "issue_dependencies",
    permission: "Issues (read)",
    effect: "blocked-issue re-enqueue on dependency removal will not fire",
  },
];

export function githubAppWarningFor(event: string, effect: string): string {
  return `github app not subscribed to "${event}": ${effect}`;
}

export function missingGithubAppWarnings(subscribed: readonly string[]): string[] {
  const have = new Set(subscribed.map((name) => name.toLowerCase()));
  const warnings: string[] = [];
  for (const required of GITHUB_REQUIRED_APP_EVENTS) {
    if (!have.has(required.event.toLowerCase())) {
      warnings.push(githubAppWarningFor(required.event, required.effect));
    }
  }
  return warnings;
}

export type GithubAppSubscriptionStatus = {
  subscribed: string[];
  missing: string[];
  warnings: string[];
};

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Default ceiling for the startup `GET /app` metadata read. The router
 * awaits this check before binding, so an unbounded wait would delay
 * serving (webhooks, health probes) on a hung api.github.com. The default
 * keeps the existing fail-open contract: a stall logs the same one-line
 * `unreadable` warning as a failure and the router keeps starting.
 */
export const GITHUB_APP_SUBSCRIPTIONS_TIMEOUT_MS = 10_000;

function parseGithubAppEvents(body: unknown): string[] | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const events = (body as { events?: unknown }).events;
  if (!Array.isArray(events)) return undefined;
  const names: string[] = [];
  for (const entry of events) {
    if (typeof entry === "string" && entry.trim()) names.push(entry.trim());
  }
  return names;
}

/**
 * Read the App's own subscribed events once (`GET /app` with the App JWT)
 * and log one line per missing required event. Fail-open: an unreadable
 * response logs one line and still resolves so the router keeps starting.
 */
export async function checkGithubAppSubscriptions(opts: {
  appId: string;
  privateKey: string;
  apiUrl?: string;
  fetchImpl?: FetchLike;
  log?: (message: string) => void;
  /** Ceiling for the `GET /app` read. Defaults to GITHUB_APP_SUBSCRIPTIONS_TIMEOUT_MS. */
  timeoutMs?: number;
  component?: GithubComponent;
}): Promise<GithubAppSubscriptionStatus> {
  const log = opts.log ?? ((message: string) => console.log(message));
  const base = (opts.apiUrl ?? GITHUB_API_URL).replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? GITHUB_APP_SUBSCRIPTIONS_TIMEOUT_MS;
  let subscribed: string[] = [];
  let fetchTimer: ReturnType<typeof setTimeout> | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const jwt = createGithubAppJwt({ appId: opts.appId, privateKey: opts.privateKey });
    const fetchImpl = opts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    const controller = new AbortController();
    fetchTimer = setTimeout(() => controller.abort(), timeoutMs);
    const timeout = new Promise<never>((_, reject) => {
      timeoutTimer = setTimeout(() => reject(new Error(`GET /app timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    // Swallow the loser's late rejection: after the fetch wins the race the
    // timeout timer still fires until the `finally` below clears it.
    timeout.catch(() => undefined);
    const { res, text } = await Promise.race([
      (async () => {
        const url = `${base}/app`;
        const res = await fetchImpl(url, {
          method: "GET",
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${jwt}`,
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "jumi",
          },
          signal: controller.signal,
        });
        recordGithubResponse({
          component: opts.component ?? "unknown",
          route: githubRouteTemplate(url),
          method: "GET",
          status: res.status,
        });
        const text = await res.text().catch(() => "");
        return { res, text };
      })(),
      timeout,
    ]);
    if (!res.ok) throw new Error(`GET /app → ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("GitHub app response is not JSON");
    }
    const events = parseGithubAppEvents(parsed);
    if (!events) throw new Error("GitHub app response has no events list");
    subscribed = events;
  } catch (err) {
    const line = `github app subscriptions unreadable: ${errorMessage(err)}`;
    log(line);
    return { subscribed: [], missing: [], warnings: [line] };
  } finally {
    if (fetchTimer !== undefined) clearTimeout(fetchTimer);
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
  }
  const warnings = missingGithubAppWarnings(subscribed);
  for (const line of warnings) log(line);
  const have = new Set(subscribed.map((name) => name.toLowerCase()));
  const missing = GITHUB_REQUIRED_APP_EVENTS.filter((required) => !have.has(required.event.toLowerCase())).map(
    (required) => required.event
  );
  return { subscribed: [...subscribed], missing, warnings };
}
