import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createBoardFetchHandler } from "../src/board.ts";
import {
  checkGithubAppSubscriptions,
  GITHUB_REQUIRED_APP_EVENTS,
  type GithubAppEventRequirement,
  type GithubAppSubscriptionStatus,
  githubAppWarningFor,
  missingGithubAppWarnings,
} from "../src/github_app_events.ts";
import { MemoryReviewJobStore } from "../src/review_jobs.ts";

function testPrivateKey(): string {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

function appResponse(events: string[]): Response {
  return new Response(JSON.stringify({ events }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("github app subscriptions (#1010)", () => {
  test("warning helper formats the documented line", () => {
    const requirement: GithubAppEventRequirement = GITHUB_REQUIRED_APP_EVENTS.find(
      (required) => required.event === "status"
    ) as GithubAppEventRequirement;
    const status: GithubAppSubscriptionStatus = { subscribed: [], missing: ["status"], warnings: [] };
    expect(status.missing).toEqual(["status"]);
    expect(githubAppWarningFor(requirement.event, requirement.effect)).toBe(
      'github app not subscribed to "status": review-green strict-refresh wake and non-Actions sibling-check wake will not fire'
    );
  });

  test("missing status produces exactly the expected warning line", async () => {
    const all = GITHUB_REQUIRED_APP_EVENTS.map((required) => required.event);
    const withoutStatus = all.filter((event) => event !== "status");
    const logs: string[] = [];
    const status = await checkGithubAppSubscriptions({
      appId: "123",
      privateKey: testPrivateKey(),
      fetchImpl: async () => appResponse(withoutStatus),
      log: (message) => {
        logs.push(message);
      },
    });
    const expected =
      'github app not subscribed to "status": review-green strict-refresh wake and non-Actions sibling-check wake will not fire';
    expect(status.warnings).toEqual([expected]);
    expect(logs).toEqual([expected]);
    expect(status.missing).toEqual(["status"]);
  });

  test("every required event produces no warning", async () => {
    const logs: string[] = [];
    const status = await checkGithubAppSubscriptions({
      appId: "123",
      privateKey: testPrivateKey(),
      fetchImpl: async () => appResponse(GITHUB_REQUIRED_APP_EVENTS.map((required) => required.event)),
      log: (message) => {
        logs.push(message);
      },
    });
    expect(status.warnings).toEqual([]);
    expect(status.missing).toEqual([]);
    expect(logs).toEqual([]);
  });

  test("failed GET /app logs one unreadable line and still resolves", async () => {
    const logs: string[] = [];
    const status = await checkGithubAppSubscriptions({
      appId: "123",
      privateKey: testPrivateKey(),
      fetchImpl: async () => new Response("nope", { status: 500 }),
      log: (message) => {
        logs.push(message);
      },
    });
    expect(status.warnings).toHaveLength(1);
    expect(logs).toHaveLength(1);
    expect(status.warnings[0]).toMatch(/unreadable/);
    expect(logs[0]).toBe(status.warnings[0]);
  });

  test("missing issue_dependencies produces exactly the expected warning line", async () => {
    const all = GITHUB_REQUIRED_APP_EVENTS.map((required) => required.event);
    const withoutDeps = all.filter((event) => event !== "issue_dependencies");
    const logs: string[] = [];
    const status = await checkGithubAppSubscriptions({
      appId: "123",
      privateKey: testPrivateKey(),
      fetchImpl: async () => appResponse(withoutDeps),
      log: (message) => {
        logs.push(message);
      },
    });
    const expected =
      'github app not subscribed to "issue_dependencies": blocked-issue re-enqueue on dependency removal will not fire';
    expect(status.warnings).toEqual([expected]);
    expect(logs).toEqual([expected]);
    expect(status.missing).toEqual(["issue_dependencies"]);
  });

  test("hung GET /app times out with one unreadable line and still resolves", async () => {
    const logs: string[] = [];
    const startedAt = Date.now();
    const status = await checkGithubAppSubscriptions({
      appId: "123",
      privateKey: testPrivateKey(),
      fetchImpl: () => new Promise<Response>(() => {}),
      timeoutMs: 50,
      log: (message) => {
        logs.push(message);
      },
    });
    expect(Date.now() - startedAt).toBeLessThan(5000);
    expect(status.warnings).toHaveLength(1);
    expect(logs).toHaveLength(1);
    expect(status.warnings[0]).toMatch(/unreadable/);
    expect(logs[0]).toBe(status.warnings[0]);
  });

  test("missing helper is case-insensitive", () => {
    const warnings = missingGithubAppWarnings(["STATUS", "Check_Run"]);
    expect(warnings.some((line) => line.includes('"status"'))).toBe(false);
    expect(warnings.some((line) => line.includes('"check_run"'))).toBe(false);
    expect(warnings.length).toBe(GITHUB_REQUIRED_APP_EVENTS.length - 2);
  });

  test("runners result carries the same warning lines", async () => {
    const warnings = missingGithubAppWarnings(
      GITHUB_REQUIRED_APP_EVENTS.map((required) => required.event).filter((event) => event !== "status")
    );
    expect(warnings).toHaveLength(1);
    const store = new MemoryReviewJobStore();
    const handler = createBoardFetchHandler({
      store,
      getGrantNotice: () => undefined,
      logger: () => {},
      forge: "github",
      mcpToken: "mcp-secret-token",
      githubAppWarnings: warnings,
    });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
        requestInit: { headers: { Authorization: "Bearer mcp-secret-token" } },
      });
      const client = new Client({ name: "github-app-events-test", version: "1.0.0" });
      await client.connect(transport);
      const result = await client.callTool({ name: "runners", arguments: {} });
      expect(result.isError).toBeFalsy();
      const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      const payload = JSON.parse(text) as { githubAppWarnings: string[] };
      expect(payload.githubAppWarnings).toEqual(warnings);
      await client.close();
    } finally {
      server.stop(true);
    }
  });

  test("README GitHub event and permission list matches the in-code required list", () => {
    const readme = readFileSync(join(process.cwd(), "..", "..", "README.md"), "utf8");
    const marker = "<!-- readme-drift: github-app-events -->";
    const start = readme.indexOf(marker);
    expect(start).toBeGreaterThanOrEqual(0);
    const section = readme.slice(start, start + 8000);
    const rows = [...section.matchAll(/^\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/gm)];
    expect(rows.length).toBe(GITHUB_REQUIRED_APP_EVENTS.length);
    const byEvent = new Map(GITHUB_REQUIRED_APP_EVENTS.map((required) => [required.event, required]));
    expect(rows.length).toBe(byEvent.size);
    for (const row of rows) {
      const event = row[1] ?? "";
      const permission = (row[2] ?? "").trim();
      const effect = (row[3] ?? "").trim();
      const required = byEvent.get(event);
      expect(required).toBeDefined();
      if (!required) throw new Error(`unexpected README event row: ${event}`);
      expect(permission).toBe(required.permission);
      expect(effect).toBe(required.effect);
      byEvent.delete(event);
    }
    expect([...byEvent.keys()]).toEqual([]);
  });
});
