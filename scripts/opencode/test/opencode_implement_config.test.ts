import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { forgeDenyHost, forgeHostFromUrl, forgePermissions } from "../src/forge_webfetch.ts";
import { buildImplementPrompt } from "../src/git.ts";

type Effect = "allow" | "ask" | "deny";

interface OpenCodeImplementConfig {
  automations?: unknown;
  experimental?: { todo?: boolean; subagent_depth?: number };
  skills?: string[];
  websearch?: unknown;
  permissions: { action: string; resource: string; effect: Effect }[];
}

function resourceRules(rules: { resource: string; effect: Effect }[]): Record<string, Effect> {
  return Object.fromEntries(rules.map((rule) => [rule.resource, rule.effect]));
}

function webfetchRules(host: string): Record<string, Effect> {
  return resourceRules(forgePermissions(host));
}

function lastMatch(rules: Record<string, Effect>, command: string): Effect {
  const normalized = command.replaceAll("\\", "/");
  let decision: Effect = "ask";
  for (const [pattern, action] of Object.entries(rules)) {
    let escaped = pattern
      .replaceAll("\\", "/")
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    if (escaped.endsWith(" .*")) escaped = `${escaped.slice(0, -3)}( .*)?`;
    if (new RegExp(`^${escaped}$`, "s").test(normalized)) decision = action;
  }
  return decision;
}

describe("opencode implement config", () => {
  const config = JSON.parse(
    readFileSync(join(process.cwd(), "../../.gitea/opencode-implement.json"), "utf8")
  ) as OpenCodeImplementConfig;
  const rulesFor = (action: string) => resourceRules(config.permissions.filter((rule) => rule.action === action));

  test("names a web search provider, because a headless run exits 1 without one", () => {
    expect(config.websearch).toEqual({ provider: "exa" });
  });

  test("allows skills, tasks, and edits for the implement worker", () => {
    expect(config.skills).toEqual(["/app/review-skills"]);
    expect(rulesFor("skill")).toEqual({ "*": "allow" });
    expect(rulesFor("subagent")).toEqual({ "*": "allow" });
    expect(rulesFor("todowrite")).toEqual({ "*": "allow" });
    expect(rulesFor("edit")).toEqual({ "*": "allow" });
    expect(rulesFor("webfetch")).toEqual({ "*": "allow" });
    expect(rulesFor("question")).toEqual({ "*": "deny" });
  });

  test("keeps the todo tool, which OpenCode 2 turns off unless opted in", () => {
    expect(config.experimental?.todo).toBe(true);
  });

  test("pins subagent nesting to 1, because OpenCode 2.6.0 defaults to 2", () => {
    expect(config.experimental?.subagent_depth).toBe(1);
  });

  test("denies session create and prompt, which would bypass the depth pin", () => {
    // OpenCode 2.6.0 enables local session create/message by default; a child
    // could otherwise delegate again through a peer session instead of subagent.
    expect(rulesFor("subagent")).toEqual({ "*": "allow" });
    expect(rulesFor("opencode_session_create")).toEqual({ "*": "deny" });
    expect(rulesFor("opencode_session_prompt")).toEqual({ "*": "deny" });
  });

  test("turns automations off and denies every automation tool in both configs", () => {
    // An automation runs its shell, Code Mode, or prompt action unattended and
    // outlives the depth-1 bound; neither the root nor a child may schedule one.
    expect(config.automations).toBe(false);
    for (const action of [
      "automation_create",
      "automation_list",
      "automation_get",
      "automation_pause",
      "automation_resume",
      "automation_run",
      "automation_update",
      "automation_delete",
    ]) {
      expect(rulesFor(action)).toEqual({ "*": "deny" });
    }
  });

  test("denies webfetch of the forge host for the worker, not just the reviewer", () => {
    // The JSON keeps one star allow; the last-match rules arrive as
    // `permissions` via OPENCODE_CONFIG_CONTENT on every spawn.
    const host = "gitea.example.test";
    const rules = webfetchRules(host);
    expect(Object.keys(rules)).toEqual(["*", `*${host}*`, "*github.com/search*"]);

    expect(lastMatch(rules, `https://gitea.${host}/personal/jumi/issues/79`)).toBe("deny");
    expect(lastMatch(rules, `https://gitea.${host}/api/v1/repos/personal/jumi/pulls`)).toBe("deny");
    expect(lastMatch(rules, `http://gitea.${host}/personal/jumi/actions`)).toBe("deny");
    expect(lastMatch(rules, `https://${host}/swagger`)).toBe("deny");
    expect(lastMatch(rules, "https://github.com/search?q=foo")).toBe("deny");

    expect(lastMatch(rules, "https://docs.gitea.com/installation")).toBe("allow");
    expect(lastMatch(rules, "https://bun.sh/docs/cli/test")).toBe("allow");

    expect(forgePermissions(host)).toEqual([
      { action: "webfetch", resource: "*", effect: "allow" },
      { action: "webfetch", resource: `*${host}*`, effect: "deny" },
      { action: "webfetch", resource: "*github.com/search*", effect: "deny" },
    ]);
  });

  test("denies the configured forge host, not a compile-time one", () => {
    // The GitHub factory hands the child GIT_AUTH_HOST=github.com plus a
    // write-capable token, so the deny follows the spawn, not the default.
    // The fallback comes from the configured forge URL for spawns without it.
    expect(forgeDenyHost({ GIT_AUTH_HOST: "github.com" })).toBe("github.com");
    expect(forgeDenyHost({ GIT_AUTH_HOST: "gitea.example.com:3000" })).toBe("gitea.example.com");
    expect(forgeDenyHost({}, "https://gitea.example.test")).toBe("gitea.example.test");
    expect(forgeDenyHost(undefined, "https://gitea.example.test")).toBe("gitea.example.test");
    expect(forgeDenyHost({ GIT_AUTH_URL: "https://gitea.example.test/" })).toBe("gitea.example.test");
    expect(forgeDenyHost({})).toBe("");
    expect(forgeDenyHost(undefined)).toBe("");
    expect(forgeHostFromUrl("https://gitea.example.test/")).toBe("gitea.example.test");
    expect(forgeHostFromUrl("https://github.com")).toBe("github.com");

    const rules = webfetchRules(forgeDenyHost({ GIT_AUTH_HOST: "github.com" }));
    expect(lastMatch(rules, "https://github.com/kirmanak/jumi/issues/79")).toBe("deny");
    expect(lastMatch(rules, "https://github.com/kirmanak/jumi/pulls")).toBe("deny");
    expect(lastMatch(rules, "https://github.com/kirmanak/jumi/actions")).toBe("deny");
    expect(lastMatch(rules, "https://api.github.com/repos/kirmanak/jumi/pulls/111")).toBe("deny");
    expect(lastMatch(rules, "https://bun.sh/docs/cli/test")).toBe("allow");

    // A ported forge URL is still covered once the port is dropped.
    const ported = webfetchRules(forgeDenyHost({ GIT_AUTH_HOST: "gitea.example.com:3000" }));
    expect(lastMatch(ported, "https://gitea.example.com:3000/personal/jumi/issues/1")).toBe("deny");
  });

  test("allows Read of baked review-skills after star deny (last-match)", () => {
    const rules = rulesFor("external_directory");
    expect(Object.entries(rules)).toEqual([
      ["*", "deny"],
      ["/app/review-skills/**", "allow"],
    ]);

    expect(lastMatch(rules, "/app/review-skills/gitea-pull-review/*")).toBe("allow");
    expect(lastMatch(rules, "/app/review-skills/review-proof/*")).toBe("allow");
    expect(lastMatch(rules, "/app/review-skills/*")).toBe("allow");
    expect(lastMatch(rules, "/app/*")).toBe("deny");
    expect(lastMatch(rules, "/app/.gitea/*")).toBe("deny");
    expect(lastMatch(rules, "/etc/*")).toBe("deny");
    expect(lastMatch(rules, "/data/*")).toBe("deny");
  });

  test("defaults shell to allow instead of a git-only cathedral", () => {
    const shell = rulesFor("shell");
    expect(shell).toEqual({ "*": "allow" });
    expect(lastMatch(shell, "git commit -m wip")).toBe("allow");
    expect(lastMatch(shell, "git push -u origin HEAD")).toBe("allow");
    expect(lastMatch(shell, "bun test")).toBe("allow");
    expect(lastMatch(shell, "rg -n foo | head")).toBe("allow");
  });
});

describe("implement prompt", () => {
  test("commits per logical step, never pushes, forbids force-push and questions", () => {
    const prompt = buildImplementPrompt();
    expect(prompt).toContain("Commit at each coherent logical step");
    expect(prompt).toContain("Do not push");
    expect(prompt).toContain("The parent pushes once after this run exits");
    expect(prompt).not.toContain("push as needed");
    expect(prompt).toContain("Do not force-push");
    expect(prompt).toContain("Do not amend or rebase commits already on the remote branch");
    expect(prompt).toContain("Do not ask questions");
    expect(prompt).not.toContain("Do not run git");
    expect(prompt).toContain("set_pr_body");
    expect(prompt).toContain("`skip`");
    expect(prompt).not.toContain("JUMI_PR.md");
    expect(prompt).not.toContain("JUMI_SKIP.md");
    expect(prompt).toContain("Do not open the pull request");
    expect(prompt).toContain("Stay in this clone");
    expect(prompt).toContain("Do not webfetch this Gitea host");
    expect(prompt).toContain("Do not call tea or the forge API");
  });
});
