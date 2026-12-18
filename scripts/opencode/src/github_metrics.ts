/**
 * Process-local GitHub REST request and rate-limit observability.
 *
 * Every response the shared GitHub client already receives is counted by
 * component, route template, method and status class. Rate-limit headers from
 * the same responses keep the latest headroom per installation and resource.
 * No request path, repository, PR number, branch, SHA, URL or token is ever a
 * metric label or log value; the only account name is the bounded installation
 * label (the installation's owner login). Ownerless responses still count as
 * requests, but their headers do not record headroom because they carry the
 * deployment token's quota under no single installation.
 *
 * Long-running components serve the counters on `/metrics`; one-shot Jobs log
 * one `github-requests` line at exit so Loki can sum them.
 */
import { normalizeGithubRateLimitHeaders } from "./github_rate_limit.ts";

export type GithubComponent = "router" | "control" | "worker" | "engine" | "job" | "unknown";

type HeaderSource = Headers | Record<string, string | string[] | undefined | null> | undefined;

type GithubRateLimitFields = {
  remaining?: number;
  used?: number;
  limit?: number;
  resetSeconds?: number;
};

type GithubRateLimitSnapshot = GithubRateLimitFields & {
  installation: string;
  resource: string;
};

type GithubRequestSnapshot = {
  component: string;
  route: string;
  method: string;
  status: string;
  count: number;
};

export type RecordGithubResponseInput = {
  component: GithubComponent;
  route: string;
  method: string;
  status: number;
  headers?: HeaderSource;
  installation?: string;
};

const requestCounts = new Map<string, GithubRequestSnapshot>();
const rateLimits = new Map<string, GithubRateLimitSnapshot>();
let lastRateLimitKey: string | undefined;

const ROUTE_RULES: ReadonlyArray<{ pattern: RegExp; template: string }> = [
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/reviews\/[^/]+\/events$/,
    template: "/repos/{owner}/{repo}/pulls/{number}/reviews/{review_id}/events",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/reviews\/[^/]+\/dismissals$/,
    template: "/repos/{owner}/{repo}/pulls/{number}/reviews/{review_id}/dismissals",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/reviews\/[^/]+$/,
    template: "/repos/{owner}/{repo}/pulls/{number}/reviews/{review_id}",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/reviews$/,
    template: "/repos/{owner}/{repo}/pulls/{number}/reviews",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/comments$/,
    template: "/repos/{owner}/{repo}/pulls/{number}/comments",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/files$/,
    template: "/repos/{owner}/{repo}/pulls/{number}/files",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/commits$/,
    template: "/repos/{owner}/{repo}/pulls/{number}/commits",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/pulls\/comments\/[^/]+$/,
    template: "/repos/{owner}/{repo}/pulls/comments/{comment_id}",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/pulls\/[^/]+$/,
    template: "/repos/{owner}/{repo}/pulls/{number}",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/pulls$/,
    template: "/repos/{owner}/{repo}/pulls",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/issues\/[^/]+\/dependencies\/blocked_by$/,
    template: "/repos/{owner}/{repo}/issues/{number}/dependencies/blocked_by",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/issues\/[^/]+\/dependencies\/blocking$/,
    template: "/repos/{owner}/{repo}/issues/{number}/dependencies/blocking",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/issues\/[^/]+\/comments$/,
    template: "/repos/{owner}/{repo}/issues/{number}/comments",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/issues\/[^/]+\/events$/,
    template: "/repos/{owner}/{repo}/issues/{number}/events",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/issues\/[^/]+\/labels$/,
    template: "/repos/{owner}/{repo}/issues/{number}/labels",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/issues\/[^/]+\/assignees$/,
    template: "/repos/{owner}/{repo}/issues/{number}/assignees",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/issues\/comments\/[^/]+$/,
    template: "/repos/{owner}/{repo}/issues/comments/{comment_id}",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/issues\/[^/]+$/,
    template: "/repos/{owner}/{repo}/issues/{number}",
  },
  { pattern: /^\/repos\/[^/]+\/[^/]+\/issues$/, template: "/repos/{owner}/{repo}/issues" },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/branches\/[^/]+\/protection\/required_status_checks$/,
    template: "/repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/branches\/[^/]+$/,
    template: "/repos/{owner}/{repo}/branches/{branch}",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/rules\/branches\/[^/]+$/,
    template: "/repos/{owner}/{repo}/rules/branches/{branch}",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/collaborators\/[^/]+\/permission$/,
    template: "/repos/{owner}/{repo}/collaborators/{username}/permission",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/compare\/[^/]+$/,
    template: "/repos/{owner}/{repo}/compare/{basehead}",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/statuses\/[^/]+$/,
    template: "/repos/{owner}/{repo}/statuses/{sha}",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/commits\/[^/]+\/statuses$/,
    template: "/repos/{owner}/{repo}/commits/{sha}/statuses",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/commits\/[^/]+\/check-runs$/,
    template: "/repos/{owner}/{repo}/commits/{sha}/check-runs",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/[^/]+\/jobs$/,
    template: "/repos/{owner}/{repo}/actions/runs/{run_id}/jobs",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/actions\/runs$/,
    template: "/repos/{owner}/{repo}/actions/runs",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/actions\/jobs\/[^/]+\/logs$/,
    template: "/repos/{owner}/{repo}/actions/jobs/{job_id}/logs",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/actions\/jobs\/[^/]+\/rerun$/,
    template: "/repos/{owner}/{repo}/actions/jobs/{job_id}/rerun",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/contents(?:\/.*)?$/,
    template: "/repos/{owner}/{repo}/contents/{path}",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/git\/refs\/.+$/,
    template: "/repos/{owner}/{repo}/git/refs/{ref}",
  },
  {
    pattern: /^\/repos\/[^/]+\/[^/]+\/installation$/,
    template: "/repos/{owner}/{repo}/installation",
  },
  { pattern: /^\/repos\/[^/]+\/[^/]+$/, template: "/repos/{owner}/{repo}" },
  { pattern: /^\/apps\/[^/]+$/, template: "/apps/{slug}" },
  {
    pattern: /^\/app\/installations\/[^/]+\/access_tokens$/,
    template: "/app/installations/{installation_id}/access_tokens",
  },
  { pattern: /^\/app$/, template: "/app" },
  { pattern: /^\/graphql$/, template: "/graphql" },
  { pattern: /^\/user-attachments\/assets\/[^/]+$/, template: "/user-attachments/assets/{id}" },
];

function pathnameOf(input: string): string {
  let pathname = input;
  if (/^https?:\/\//i.test(input)) {
    try {
      pathname = new URL(input).pathname;
    } catch {
      return "/unknown";
    }
  }
  const cut = pathname.search(/[?#]/);
  if (cut >= 0) pathname = pathname.slice(0, cut);
  if (!pathname.startsWith("/")) pathname = `/${pathname}`;
  return pathname;
}

/** Collapse an API path or URL to a bounded route template with no raw values. */
export function githubRouteTemplate(input: string): string {
  const pathname = pathnameOf(input);
  for (const rule of ROUTE_RULES) {
    if (rule.pattern.test(pathname)) return rule.template;
  }
  if (/^\/repos\/[^/]+\/[^/]+(?:\/|$)/.test(pathname)) return "/repos/{owner}/{repo}/unknown";
  return "/unknown";
}

function parseHeaderInt(value: string | undefined): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : undefined;
}

export type ParsedGithubRateLimitHeaders = GithubRateLimitFields & { resource?: string };

/** Parse the four `x-ratelimit-*` values plus the resource; missing headers stay absent. */
export function parseGithubRateLimitHeaders(headers: HeaderSource): ParsedGithubRateLimitHeaders {
  const normalized = normalizeGithubRateLimitHeaders(headers);
  const resource = normalized.resource?.trim().toLowerCase();
  const remaining = parseHeaderInt(normalized.remaining);
  const used = parseHeaderInt(normalized.used);
  const limit = parseHeaderInt(normalized.limit);
  const resetSeconds = parseHeaderInt(normalized.reset);
  return {
    ...(resource ? { resource } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(used !== undefined ? { used } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(resetSeconds !== undefined ? { resetSeconds } : {}),
  };
}

function normalizeInstallation(value: string | undefined): string {
  const trimmed = value?.trim().toLowerCase();
  return trimmed || "unknown";
}

export function recordGithubResponse(input: RecordGithubResponseInput): void {
  const method = input.method.trim().toUpperCase() || "GET";
  const status = Number.isFinite(input.status) ? `${Math.floor(input.status / 100)}xx` : "unknown";
  const key = `${input.component}\0${input.route}\0${method}\0${status}`;
  const existing = requestCounts.get(key);
  if (existing) existing.count += 1;
  else requestCounts.set(key, { component: input.component, route: input.route, method, status, count: 1 });

  if (!input.headers) return;
  const installation = normalizeInstallation(input.installation);
  // Responses with no target (e.g. `GET /apps/{slug}`, viewer GraphQL, signed
  // attachment downloads) still carry the deployment token's `x-ratelimit-*`
  // headers. Recording them under `unknown` would double-count the installation
  // they came from, so keep the request count above and skip the gauge update.
  if (installation === "unknown") return;
  const parsed = parseGithubRateLimitHeaders(input.headers);
  if (
    parsed.remaining === undefined &&
    parsed.used === undefined &&
    parsed.limit === undefined &&
    parsed.resetSeconds === undefined
  ) {
    return;
  }
  const resource = parsed.resource ?? "unknown";
  const rateKey = `${installation}\0${resource}`;
  const current = rateLimits.get(rateKey) ?? { installation, resource };
  if (parsed.remaining !== undefined) current.remaining = parsed.remaining;
  if (parsed.used !== undefined) current.used = parsed.used;
  if (parsed.limit !== undefined) current.limit = parsed.limit;
  if (parsed.resetSeconds !== undefined) current.resetSeconds = parsed.resetSeconds;
  rateLimits.set(rateKey, current);
  lastRateLimitKey = rateKey;
}

function escapeLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}

function sortedRequestCounts(): GithubRequestSnapshot[] {
  return [...requestCounts.values()].sort((a, b) =>
    `${a.component}\0${a.route}\0${a.method}\0${a.status}`.localeCompare(
      `${b.component}\0${b.route}\0${b.method}\0${b.status}`
    )
  );
}

function sortedRateLimits(): GithubRateLimitSnapshot[] {
  return [...rateLimits.values()].sort((a, b) =>
    `${a.installation}\0${a.resource}`.localeCompare(`${b.installation}\0${b.resource}`)
  );
}

export function renderGithubMetrics(): string {
  const lines = [
    "# HELP jumi_github_requests_total GitHub REST responses by component, route, method and status class",
    "# TYPE jumi_github_requests_total counter",
  ];
  for (const row of sortedRequestCounts()) {
    lines.push(
      `jumi_github_requests_total{component="${escapeLabel(row.component)}",route="${escapeLabel(row.route)}",method="${escapeLabel(row.method)}",status="${escapeLabel(row.status)}"} ${row.count}`
    );
  }

  const gauges: Array<{ name: string; help: string; value: (row: GithubRateLimitSnapshot) => number | undefined }> = [
    {
      name: "jumi_github_ratelimit_remaining",
      help: "Latest GitHub x-ratelimit-remaining value by installation and resource",
      value: (row) => row.remaining,
    },
    {
      name: "jumi_github_ratelimit_used",
      help: "Latest GitHub x-ratelimit-used value by installation and resource",
      value: (row) => row.used,
    },
    {
      name: "jumi_github_ratelimit_limit",
      help: "Latest GitHub x-ratelimit-limit value by installation and resource",
      value: (row) => row.limit,
    },
    {
      name: "jumi_github_ratelimit_reset_seconds",
      help: "Latest GitHub x-ratelimit-reset unix timestamp in seconds by installation and resource",
      value: (row) => row.resetSeconds,
    },
  ];
  const rows = sortedRateLimits();
  for (const gauge of gauges) {
    lines.push(`# HELP ${gauge.name} ${gauge.help}`);
    lines.push(`# TYPE ${gauge.name} gauge`);
    for (const row of rows) {
      const value = gauge.value(row);
      if (value === undefined) continue;
      lines.push(
        `${gauge.name}{installation="${escapeLabel(row.installation)}",resource="${escapeLabel(row.resource)}"} ${value}`
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

/** One structured line summarising this process's GitHub requests and last rate-limit reading. */
export function formatGithubRequestsLog(component?: string): string {
  const totals = new Map<string, { component: string; route: string; method: string; count: number }>();
  for (const row of sortedRequestCounts()) {
    const key = `${row.component}\0${row.route}\0${row.method}`;
    const current = totals.get(key);
    if (current) current.count += row.count;
    else totals.set(key, { component: row.component, route: row.route, method: row.method, count: row.count });
  }
  const routes = [...totals.values()];
  const last = lastRateLimitKey ? rateLimits.get(lastRateLimitKey) : undefined;
  const fields: string[] = [
    "event=github-requests",
    `component=${escapeLogValue(component ?? routes[0]?.component ?? "unknown")}`,
    `requests=${JSON.stringify(routes)}`,
  ];
  if (last) {
    fields.push(`installation=${escapeLogValue(last.installation)}`);
    fields.push(`resource=${escapeLogValue(last.resource)}`);
    if (last.remaining !== undefined) fields.push(`remaining=${last.remaining}`);
    if (last.used !== undefined) fields.push(`used=${last.used}`);
    if (last.limit !== undefined) fields.push(`limit=${last.limit}`);
    if (last.resetSeconds !== undefined) fields.push(`reset_seconds=${last.resetSeconds}`);
  }
  return `[diag] ${fields.join(" ")}`;
}

function escapeLogValue(value: string): string {
  return value.replace(/[\s=]+/g, "_").slice(0, 240);
}

export function logGithubRequests(log: (message: string) => void, component?: string): void {
  log(formatGithubRequestsLog(component));
}

export function resetGithubMetricsForTests(): void {
  requestCounts.clear();
  rateLimits.clear();
  lastRateLimitKey = undefined;
}
