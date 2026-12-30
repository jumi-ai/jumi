import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCandidates } from "../src/nightly_release.ts";
import {
  advertisedNextVersion,
  buildReleaseBody,
  candidateIdentifierForSha,
  classifyBump,
  computeRelease,
  computeReleaseForSha,
  contractEnvIssues,
  findReleasableSha,
  formatContractEnvIssue,
  gitOpsLoaderEnv,
  nextVersionFrom,
  parseContract,
  parseSemVerTag,
  peeledCommitForTag,
  publishGitHubRelease,
  releaseBodyFromAllocationBase,
  runPublishGitHub,
  shouldSkipImageBuild,
  touchesGitHubWorkflows,
  verifyPublishedGitHubRelease,
  workflowRebuildsOnTag,
} from "../src/release.ts";
import { allocateReleaseVersion, describeCandidateIdentifier, strongestBump } from "../src/release_allocation.ts";
import type { BindingStep, ShaBindingDeps } from "../src/release_binding.ts";
import { allocateShaVersion, assertSingleOwner, describeShaBinding } from "../src/release_binding.ts";
import {
  formatReleaseTagMessage,
  highestPublishedReleaseVersion,
  listPublishedReleaseVersions,
  parseReleaseTagTuple,
} from "../src/release_publication.ts";
import { ANTIGRAVITY_HOMELAB_CONSTRAINT } from "../src/runners.ts";

const repoRoot = join(process.cwd(), "../..");

const BASE_CONTRACT = `# Deploy contract

## GitOps

### reviewer

#### required env
- \`GITEA_URL\`
- \`GITEA_BOT_TOKEN\`
- \`GITEA_WEBHOOK_SECRET\`

#### gitops env

#### optional env

#### ports
- \`3000\`

#### runAs
- \`10001:10001\`

#### probes
- \`GET /healthz port 3000\`

#### command
- \`bun run src/server.ts\`

#### image target
- \`runtime\`

#### volumes
- \`/data\`
- \`/work\`

### worker

#### required env
- \`GITEA_URL\`
- \`GITEA_BOT_TOKEN\`
- \`GITEA_WEBHOOK_SECRET\`

#### gitops env

#### optional env

#### ports
- \`3000\`

#### runAs
- \`10001:10001\`

#### probes
- \`GET /healthz port 3000\`

#### command
- \`bun run src/worker_server.ts\`

#### image target
- \`worker\`

#### volumes
- \`/data\`
- \`/work\`
`;

function addListItem(contract: string, image: "reviewer" | "worker", heading: string, value: string): string {
  const headingIdx = contract.indexOf(`#### ${heading}`, contract.indexOf(`### ${image}`));
  const insertAt = contract.indexOf("\n", headingIdx) + 1;
  return `${contract.slice(0, insertAt)}- \`${value}\`\n${contract.slice(insertAt)}`;
}

function addRequiredEnv(contract: string, image: "reviewer" | "worker", key: string): string {
  return addListItem(contract, image, "required env", key);
}

function removeRequiredEnv(contract: string, key: string): string {
  return contract.replace(`- \`${key}\`\n`, "");
}

function git(args: string[], cwd: string): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`);
  }
}

async function withRepo(setup: (dir: string) => Promise<void>, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "jumi-release-"));
  try {
    git(["init", "-b", "main"], dir);
    git(["config", "user.email", "jumi@example.com"], dir);
    git(["config", "user.name", "jumi"], dir);
    git(["config", "commit.gpgsign", "false"], dir);
    await setup(dir);
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("version bump", () => {
  test("no tag → v1.0.0 and GitOps none", () => {
    expect(classifyBump(null, BASE_CONTRACT)).toBe("initial");
    expect(nextVersionFrom(null, "initial")).toBe("v1.0.0");
    const body = buildReleaseBody({
      previousContract: null,
      currentContract: BASE_CONTRACT,
      changes: ["abc1234 baseline"],
    });
    expect(body).toContain("## GitOps\nnone\n");
    expect(body).toContain("## Breaking\nnone\n");
    expect(body).toContain("## Changes\n- abc1234 baseline\n");
  });

  test("unchanged contract → patch", () => {
    expect(classifyBump(BASE_CONTRACT, BASE_CONTRACT)).toBe("patch");
    expect(nextVersionFrom("v1.2.3", "patch")).toBe("v1.2.4");
    const body = buildReleaseBody({
      previousContract: BASE_CONTRACT,
      currentContract: BASE_CONTRACT,
      changes: ["def5678 fix queue"],
    });
    expect(body).toMatch(/^## GitOps\nnone\n\n## Breaking\nnone\n\n## Changes\n/m);
    expect(body).toContain("- def5678 fix queue");
  });

  test("additive required env → major with namespaced GitOps bullets", () => {
    const next = addRequiredEnv(BASE_CONTRACT, "reviewer", "FOO");
    expect(classifyBump(BASE_CONTRACT, next)).toBe("major");
    expect(nextVersionFrom("v1.0.0", "major")).toBe("v2.0.0");
    const body = buildReleaseBody({
      previousContract: BASE_CONTRACT,
      currentContract: next,
      changes: ["aaa1111 add FOO"],
    });
    expect(body).toContain(
      "## GitOps\n### reviewer\n- **requires** `FOO` (new; missing → crash)\n### worker\n- none\n"
    );
    expect(body).toContain("## Breaking\nnone\n");
  });

  test("additive optional volume → minor", () => {
    const next = addListItem(BASE_CONTRACT, "worker", "volumes", "/var/cache");
    expect(classifyBump(BASE_CONTRACT, next)).toBe("minor");
    expect(nextVersionFrom("v1.0.0", "minor")).toBe("v1.1.0");
    const body = buildReleaseBody({
      previousContract: BASE_CONTRACT,
      currentContract: next,
      changes: ["ddd4444 add cache volume"],
    });
    expect(body).toContain("### worker\n- **volume** `/var/cache` (new)\n");
    expect(body).toContain("## Breaking\nnone\n");
  });

  test("additive optional env → minor with GitOps bullets", () => {
    const next = addListItem(BASE_CONTRACT, "worker", "optional env", "MAX_FOLLOWUP_ROUNDS");
    expect(classifyBump(BASE_CONTRACT, next)).toBe("minor");
    expect(nextVersionFrom("v1.0.0", "minor")).toBe("v1.1.0");
    const body = buildReleaseBody({
      previousContract: BASE_CONTRACT,
      currentContract: next,
      changes: ["hhh8888 follow-up cap env"],
    });
    expect(body).toContain("### worker\n- **optional env** `MAX_FOLLOWUP_ROUNDS` (new)\n");
    expect(body).toContain("## Breaking\nnone\n");
  });

  test("additive port → major", () => {
    const next = addListItem(BASE_CONTRACT, "reviewer", "ports", "9090");
    expect(classifyBump(BASE_CONTRACT, next)).toBe("major");
    const body = buildReleaseBody({
      previousContract: BASE_CONTRACT,
      currentContract: next,
      changes: ["eee5555 add metrics port"],
    });
    expect(body).toContain("**port** `9090` (new)");
    expect(body).toContain("## Breaking\nnone\n");
  });

  test("removed required key → major", () => {
    const next = removeRequiredEnv(BASE_CONTRACT, "GITEA_WEBHOOK_SECRET");
    expect(classifyBump(BASE_CONTRACT, next)).toBe("major");
    expect(nextVersionFrom("v1.4.2", "major")).toBe("v2.0.0");
    const body = buildReleaseBody({
      previousContract: BASE_CONTRACT,
      currentContract: next,
      changes: ["bbb2222 drop webhook secret"],
    });
    expect(body).toContain("**removed** `GITEA_WEBHOOK_SECRET`");
    expect(body).toContain("removed required env GITEA_WEBHOOK_SECRET");
  });

  test("required constraint add or removal → major", () => {
    const heading = "#### required constraints\n- `Antigravity refused unless FORGE=github`\n\n";
    const withReviewer = BASE_CONTRACT.replace("### reviewer\n", `### reviewer\n${heading}`);
    expect(classifyBump(BASE_CONTRACT, withReviewer)).toBe("major");
    const added = buildReleaseBody({
      previousContract: BASE_CONTRACT,
      currentContract: withReviewer,
      changes: ["agy1111 refuse homelab antigravity"],
    });
    expect(added).toContain("**constraint** `Antigravity refused unless FORGE=github`");
    expect(added).toContain("## Breaking\nnone\n");

    const removed = buildReleaseBody({
      previousContract: withReviewer,
      currentContract: BASE_CONTRACT,
      changes: ["agy2222 drop constraint"],
    });
    expect(classifyBump(withReviewer, BASE_CONTRACT)).toBe("major");
    expect(removed).toContain("**removed constraint** `Antigravity refused unless FORGE=github`");
    expect(removed).toContain("reviewer: removed required constraint Antigravity refused unless FORGE=github");
  });

  test("BREAKING marker → major even without key removal", () => {
    const next = `${BASE_CONTRACT}\n## BREAKING\n- app protocol change\n`;
    expect(classifyBump(BASE_CONTRACT, next)).toBe("major");
    const body = buildReleaseBody({
      previousContract: BASE_CONTRACT,
      currentContract: next,
      changes: ["ccc3333 break api"],
    });
    expect(body).toContain("## GitOps\nnone\n");
    expect(body).toContain("- BREAKING marker in deploy/contract.md");
  });

  test("reviewer and worker share one version", () => {
    const reviewerOnly = addRequiredEnv(BASE_CONTRACT, "reviewer", "FOO");
    const workerOnly = addRequiredEnv(BASE_CONTRACT, "worker", "BAR");
    const volumeOnly = addListItem(BASE_CONTRACT, "worker", "volumes", "/var/cache");
    expect(nextVersionFrom("v1.0.0", classifyBump(BASE_CONTRACT, reviewerOnly))).toBe("v2.0.0");
    expect(nextVersionFrom("v1.0.0", classifyBump(BASE_CONTRACT, workerOnly))).toBe("v2.0.0");
    expect(nextVersionFrom("v1.0.0", classifyBump(BASE_CONTRACT, volumeOnly))).toBe("v1.1.0");
    expect(nextVersionFrom("v1.0.0", classifyBump(BASE_CONTRACT, BASE_CONTRACT))).toBe("v1.0.1");
  });

  test("gitops env is GitOps-required (major) but does not claim crash", () => {
    const next = addListItem(BASE_CONTRACT, "worker", "gitops env", "DATABASE_URL");
    expect(classifyBump(BASE_CONTRACT, next)).toBe("major");
    const body = buildReleaseBody({
      previousContract: BASE_CONTRACT,
      currentContract: next,
      changes: ["fff6666 worker DATABASE_URL"],
    });
    expect(body).toContain(
      "### worker\n- **requires** `DATABASE_URL` (new; GitOps must set; unset → local/dev, no crash)\n"
    );
    expect(body).not.toContain("(new; missing → crash)");
    expect(body).toContain("## Breaking\nnone\n");
  });

  test("moving env between required and gitops env is patch; chart still sets it", () => {
    const required = addRequiredEnv(BASE_CONTRACT, "worker", "DATABASE_URL");
    const gitOps = addListItem(BASE_CONTRACT, "worker", "gitops env", "DATABASE_URL");
    expect(classifyBump(required, gitOps)).toBe("patch");
    expect(classifyBump(gitOps, required)).toBe("patch");
    const relaxed = buildReleaseBody({ previousContract: required, currentContract: gitOps, changes: ["x"] });
    expect(relaxed).toContain(
      "### worker\n- **process start** `DATABASE_URL` no longer fails when unset (GitOps must still set it)\n"
    );
    expect(relaxed).toContain("## Breaking\nnone\n");
    const tightened = buildReleaseBody({ previousContract: gitOps, currentContract: required, changes: ["x"] });
    expect(tightened).toContain(
      "### worker\n- **process start** `DATABASE_URL` now fails when unset (was GitOps-only)\n"
    );
  });

  test("removed gitops env → major and Breaking", () => {
    const gitOps = addListItem(BASE_CONTRACT, "worker", "gitops env", "DATABASE_URL");
    expect(classifyBump(gitOps, BASE_CONTRACT)).toBe("major");
    const body = buildReleaseBody({ previousContract: gitOps, currentContract: BASE_CONTRACT, changes: ["x"] });
    expect(body).toContain("- worker: removed required env DATABASE_URL");
  });

  test("prose-only contract notes stay patch with GitOps none", () => {
    const next = `${BASE_CONTRACT}\nNotes changed without keys.\n`;
    expect(classifyBump(BASE_CONTRACT, next)).toBe("patch");
    const body = buildReleaseBody({
      previousContract: BASE_CONTRACT,
      currentContract: next,
      changes: ["ggg7777 notes"],
    });
    expect(body).toContain("## GitOps\nnone\n");
    expect(body).toContain("## Breaking\nnone\n");
  });
});

describe("deploy/contract.md", () => {
  test("parses live contract from origin/main intent", async () => {
    const markdown = await readFile(join(repoRoot, "deploy/contract.md"), "utf8");
    const parsed = parseContract(markdown);
    expect(parsed.reviewer.requiredEnv).toEqual([
      "GITEA_URL",
      "GITEA_BOT_TOKEN",
      "GITEA_WEBHOOK_SECRET",
      "JUMI_ROLE",
      "DATABASE_URL",
    ]);
    expect(parsed.reviewer.gitOpsEnv).toEqual([
      "FORGE_URL",
      "GITHUB_APP_ID",
      "GITHUB_APP_PRIVATE_KEY",
      "GITHUB_ALLOWED_ORGS",
      "GITHUB_WEBHOOK_SECRET",
      "CONTROL_ENGINE_JOB_TEMPLATE_FILE",
      "CONTROL_WORKER_JOB_TEMPLATE_FILE",
    ]);
    expect(parsed.reviewer.optionalEnv).toEqual([
      "HOST",
      "PORT",
      "FORGE",
      "GITEA_WEBHOOK_AUTH_TOKEN",
      "GITEA_ALLOWED_ORGS",
      "GITEA_ALLOWED_REPOS",
      "GITEA_DENIED_REPOS",
      "GITEA_SAME_REPO_ONLY",
      "JUMI_SAME_REPO_ONLY",
      "GITHUB_APP_INSTALLATION_ID",
      "GITHUB_ALLOWED_REPOS",
      "JUMI_SECRETS_FILE",
      "JUMI_SECRETS_DIR",
      "BOT_USERNAME",
      "JUMI_GIT_NAME",
      "JUMI_GIT_EMAIL",
      "FOLLOWUP_IGNORE_LOGINS",
      "TRUSTED_SENDER_LOGINS",
      "IGNORE_CONFLICTS_LABEL",
      "REVIEW_BLOCKING_QUESTION_AUTHORS",
      "JUMI_AUTOMERGE_ENABLED",
      "JUMI_AUTOMERGE_REPOS",
      "JUMI_CONFIG_REQUIRED_OWNERS",
      "OPENCODE_MODEL",
      "OPENCODE_VARIANT",
      "OPENCODE_FALLBACK_MODEL",
      "OPENCODE_FALLBACK_VARIANT",
      "JUMI_RUNNERS_FILE",
      "OPENCODE_CONFIG",
      "OPENCODE_WELLKNOWN_URL",
      "OPENCODE_WELLKNOWN_KEY",
      "OPENCODE_WELLKNOWN_TOKEN",
      "CODEX_AUTH_FILE",
      "JUMI_SEARXNG_URL",
      "JUMI_FORGE_IDENTITY",
      "HOME",
      "WORKDIR",
      "QUEUE_CONCURRENCY",
      "MAX_FILES",
      "MAX_FILES_MAX",
      "MAX_PATCH_BYTES",
      "MAX_PATCH_BYTES_MAX",
      "MAX_OUTPUT_BYTES",
      "MAX_WEBHOOK_BYTES",
      "OPENCODE_TIMEOUT_MS",
      "OPENCODE_TIMEOUT_MAX_MS",
      "SETUP_TIMEOUT_MAX_MS",
      "LEASE_MS",
      "MAX_JOB_ATTEMPTS",
      "MAX_API_KEY_USD_PER_MONTH",
      "MAX_MODEL_RUNS_PER_24H",
      "MAX_OPEN_PRS_PER_REPO",
      "MAX_NEW_ISSUES_PER_DAY",
      "MAX_QUOTA_PERCENT_5H",
      "MAX_QUOTA_PERCENT_WEEKLY",
      "MAX_FOLLOWUP_ROUNDS",
      "MAX_INCOMPLETE_RETRIES",
      "PHOENIX_OTLP_ENDPOINT",
      "PHOENIX_PUBLIC_HOST",
      "BOARD_PEER_URL",
      "BOARD_PEER_TOKEN",
      "BOARD_MCP_TOKEN",
      "BOARD_MCP_KICK_TOKEN",
      "JUMI_ALLOW_UNSANDBOXED_REVIEWS",
      "JUMI_HARNESS_MODE",
      "JUMI_PI_ALLOWED_ROUTES",
      "JUMI_PI_PROFILES_FILE",
      "JUMI_PI_WRITER_REVIEW_ROUTING",
      "JUMI_PI_SKILL_PACKS_FILE",
      "CHATGPT_OSS_ACCESS_FILE",
    ]);
    expect(parsed.worker.requiredEnv).toEqual(["GITEA_URL", "GITEA_BOT_TOKEN", "GITEA_WEBHOOK_SECRET"]);
    expect(parsed.worker.gitOpsEnv).toEqual([
      "DATABASE_URL",
      "FORGE_URL",
      "GITHUB_APP_ID",
      "GITHUB_APP_PRIVATE_KEY",
      "GITHUB_ALLOWED_ORGS",
      "GITHUB_WEBHOOK_SECRET",
    ]);
    expect(parsed.worker.optionalEnv).toEqual([
      "HOST",
      "PORT",
      "FORGE",
      "GITEA_WEBHOOK_AUTH_TOKEN",
      "GITEA_ALLOWED_ORGS",
      "GITEA_ALLOWED_REPOS",
      "GITEA_DENIED_REPOS",
      "GITEA_SAME_REPO_ONLY",
      "JUMI_SAME_REPO_ONLY",
      "GITHUB_APP_INSTALLATION_ID",
      "GITHUB_ALLOWED_REPOS",
      "JUMI_SECRETS_FILE",
      "JUMI_SECRETS_DIR",
      "BOT_USERNAME",
      "JUMI_FORGE_IDENTITY",
      "JUMI_GIT_NAME",
      "JUMI_GIT_EMAIL",
      "FOLLOWUP_IGNORE_LOGINS",
      "TRUSTED_SENDER_LOGINS",
      "IGNORE_CONFLICTS_LABEL",
      "REVIEW_BLOCKING_QUESTION_AUTHORS",
      "JUMI_AUTOMERGE_ENABLED",
      "JUMI_AUTOMERGE_REPOS",
      "JUMI_CONFIG_REQUIRED_OWNERS",
      "OPENCODE_MODEL",
      "OPENCODE_VARIANT",
      "OPENCODE_FALLBACK_MODEL",
      "OPENCODE_FALLBACK_VARIANT",
      "JUMI_RUNNERS_FILE",
      "OPENCODE_CONFIG",
      "OPENCODE_WELLKNOWN_URL",
      "OPENCODE_WELLKNOWN_KEY",
      "OPENCODE_WELLKNOWN_TOKEN",
      "CODEX_AUTH_FILE",
      "JUMI_SEARXNG_URL",
      "HOME",
      "WORKDIR",
      "GRADLE_SEED_HOME",
      "JUMI_CACHE_DIR",
      "QUEUE_CONCURRENCY",
      "MAX_OUTPUT_BYTES",
      "MAX_WEBHOOK_BYTES",
      "OPENCODE_TIMEOUT_MS",
      "FOLLOWUP_TIMEOUT_MS",
      "CONFLICT_TIMEOUT_MS",
      "OPENCODE_TIMEOUT_MAX_MS",
      "FOLLOWUP_TIMEOUT_MAX_MS",
      "CONFLICT_TIMEOUT_MAX_MS",
      "SETUP_TIMEOUT_MAX_MS",
      "JUMI_VERIFY_ENABLED",
      "JUMI_VERIFY_TIMEOUT_MAX_MS",
      "JUMI_VERIFY_ATTEMPTS_MAX",
      "MAX_FOLLOWUP_ROUNDS",
      "MAX_CONFLICT_ROUNDS",
      "LEASE_MS",
      "MAX_JOB_ATTEMPTS",
      "MAX_API_KEY_USD_PER_MONTH",
      "MAX_MODEL_RUNS_PER_24H",
      "MAX_OPEN_PRS_PER_REPO",
      "MAX_NEW_ISSUES_PER_DAY",
      "MAX_QUOTA_PERCENT_5H",
      "MAX_QUOTA_PERCENT_WEEKLY",
      "PHOENIX_OTLP_ENDPOINT",
      "PHOENIX_PUBLIC_HOST",
      "JUMI_CHECKPOINT_ENABLED",
      "JUMI_CHECKPOINT_INTERVAL_MS",
      "JUMI_CHECKPOINT_MAX_AGE_MS",
      "JUMI_HARNESS_MODE",
      "JUMI_PI_ALLOWED_ROUTES",
      "JUMI_PI_PROFILES_FILE",
      "JUMI_PI_WRITER_REVIEW_ROUTING",
      "JUMI_PI_SKILL_PACKS_FILE",
      "CHATGPT_OSS_ACCESS_FILE",
    ]);
    expect(parsed.reviewer.ports).toEqual(["3000", "3001", "3010"]);
    expect(parsed.worker.ports).toEqual(["3000", "3010"]);
    expect(parsed.control.ports).toEqual(["3000", "3010"]);
    expect(parsed.reviewer.runAs).toBe("10001:10001");
    expect(parsed.worker.runAs).toBe("10001:10001");
    expect(parsed.control.runAs).toBe("10001:10001");
    expect(parsed.reviewer.probes).toEqual(["GET /healthz port 3000"]);
    expect(parsed.worker.probes).toEqual(["GET /healthz port 3000"]);
    expect(parsed.control.probes).toEqual(["GET /healthz port 3000"]);
    expect(parsed.reviewer.command).toBe("bun run src/server.ts");
    expect(parsed.worker.command).toBe("bun run src/worker_server.ts");
    expect(parsed.control.command).toBe("bun run src/control.ts");
    expect(parsed.reviewer.imageTarget).toBe("runtime");
    expect(parsed.worker.imageTarget).toBe("worker");
    expect(parsed.control.imageTarget).toBe("runtime");
    expect(parsed.reviewer.volumes).toEqual(["/data", "/work"]);
    expect(parsed.worker.volumes).toEqual(["/data", "/work", "/gradle-seed", "/cache"]);
    expect(parsed.control.volumes).toEqual(["/data"]);
    expect(parsed.reviewer.requiredConstraints).toEqual([ANTIGRAVITY_HOMELAB_CONSTRAINT]);
    expect(parsed.worker.requiredConstraints).toEqual([ANTIGRAVITY_HOMELAB_CONSTRAINT]);
    expect(parsed.control.requiredConstraints).toEqual([]);
    expect(parsed.control.requiredEnv).toEqual(["JUMI_ROLE"]);
    expect(parsed.control.gitOpsEnv).toEqual([
      "CONTROL_SECRET_NAME",
      "CONTROL_SECRET_NAMESPACE",
      "DATABASE_URL",
      "CONTROL_ENGINE_MAX_JOBS",
      "CONTROL_WORKER_MAX_JOBS",
      "CONTROL_ENGINE_JOB_TEMPLATE_FILE",
      "CONTROL_WORKER_JOB_TEMPLATE_FILE",
    ]);
    expect(markdown).toContain("workflow_job");
  });

  test("loader env matches contract required, gitops, and optional headings", async () => {
    const markdown = await readFile(join(repoRoot, "deploy/contract.md"), "utf8");
    const parsed = parseContract(markdown);
    const reviewerSrc = await readFile(join(repoRoot, "scripts/opencode/src/config.ts"), "utf8");
    const workerSrc = await readFile(join(repoRoot, "scripts/opencode/src/worker_config.ts"), "utf8");
    const controlConfigSrc = await readFile(join(repoRoot, "scripts/opencode/src/control_config.ts"), "utf8");
    const codexControlSrc = await readFile(join(repoRoot, "scripts/opencode/src/codex_control.ts"), "utf8");
    const solControlSrc = await readFile(join(repoRoot, "scripts/opencode/src/sol_control.ts"), "utf8");
    const controlSrc = `${controlConfigSrc}
${codexControlSrc}
${solControlSrc}`;
    const reviewer = gitOpsLoaderEnv(reviewerSrc);
    const worker = gitOpsLoaderEnv(workerSrc, reviewerSrc);
    const control = gitOpsLoaderEnv(controlSrc, reviewerSrc);
    expect([...parsed.reviewer.requiredEnv].sort()).toEqual(reviewer.required);
    expect([...parsed.reviewer.gitOpsEnv, ...parsed.reviewer.optionalEnv].sort()).toEqual(
      [...reviewer.gitOps, ...reviewer.optional].sort()
    );
    expect([...parsed.worker.requiredEnv].sort()).toEqual(worker.required);
    expect([...parsed.worker.gitOpsEnv, ...parsed.worker.optionalEnv].sort()).toEqual(
      [...worker.gitOps, ...worker.optional].sort()
    );
    expect([...parsed.control.requiredEnv].sort()).toEqual(control.required);
    expect([...parsed.control.gitOpsEnv, ...parsed.control.optionalEnv].sort()).toEqual(
      [...control.gitOps, ...control.optional].sort()
    );
    expect(contractEnvIssues(parsed, reviewerSrc, workerSrc, controlSrc)).toEqual([]);
    // Every name the real loaders require resolves, so nothing is skipped by the scanner.
    expect(reviewer.unresolved).toEqual([]);
    expect(worker.unresolved).toEqual([]);
    expect(control.unresolved).toEqual([]);
    expect(reviewer.required).toContain("DATABASE_URL");
    expect(worker.optional).toContain("DATABASE_URL");
    expect(worker.required).not.toContain("DATABASE_URL");
    expect(control.required).toEqual(["JUMI_ROLE"]);
  });

  test("FORGE=github keys are forge-conditional gitops env on both images", async () => {
    const markdown = await readFile(join(repoRoot, "deploy/contract.md"), "utf8");
    const parsed = parseContract(markdown);
    const reviewerSrc = await readFile(join(repoRoot, "scripts/opencode/src/config.ts"), "utf8");
    const workerSrc = await readFile(join(repoRoot, "scripts/opencode/src/worker_config.ts"), "utf8");
    const controlConfigSrc = await readFile(join(repoRoot, "scripts/opencode/src/control_config.ts"), "utf8");
    const codexControlSrc = await readFile(join(repoRoot, "scripts/opencode/src/codex_control.ts"), "utf8");
    const solControlSrc = await readFile(join(repoRoot, "scripts/opencode/src/sol_control.ts"), "utf8");
    const controlSrc = `${controlConfigSrc}
${codexControlSrc}
${solControlSrc}`;
    const githubKeys = ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "FORGE_URL", "GITHUB_ALLOWED_ORGS"];
    const reviewer = gitOpsLoaderEnv(reviewerSrc);
    const worker = gitOpsLoaderEnv(workerSrc, reviewerSrc);
    for (const key of [...githubKeys, "GITHUB_WEBHOOK_SECRET"]) {
      // The worker reaches them through the reviewer loader's shared loadForgeBind.
      expect(reviewer.gitOps).toContain(key);
      expect(worker.gitOps).toContain(key);
      expect(parsed.reviewer.gitOpsEnv).toContain(key);
      expect(parsed.worker.gitOpsEnv).toContain(key);
      expect(reviewer.required).not.toContain(key);
      expect(worker.required).not.toContain(key);
    }
    // Siblings the loader tolerates unset under either forge stay optional.
    expect(reviewer.optional).toContain("GITHUB_APP_INSTALLATION_ID");
    expect(reviewer.optional).toContain("GITHUB_ALLOWED_REPOS");
    expect(worker.optional).toContain("GITHUB_APP_INSTALLATION_ID");

    // Dropping one from the contract fails the gate on both images.
    for (const key of githubKeys) {
      const dropped = parseContract(markdown.replaceAll(`- \`${key}\`\n`, ""));
      expect(contractEnvIssues(dropped, reviewerSrc, workerSrc, controlSrc)).toEqual([
        { image: "reviewer", name: key, kind: "missing" },
        { image: "worker", name: key, kind: "missing" },
      ]);
    }

    // Adding them to gitops env is a required-GitOps change: major.
    const withoutGithub = markdown
      .split("\n")
      .filter((line) => !githubKeys.some((key) => line === `- \`${key}\``))
      .join("\n");
    expect(classifyBump(withoutGithub, markdown)).toBe("major");
  });

  test("the gate sees env names behind a constant map and rejects the wrong heading", () => {
    const reviewerSrc = `const GITHUB_ENV = {
  appId: "GITHUB_APP_ID",
  url: "FORGE_URL",
} as const;
const JUMI_ROLE_ENV = "JUMI_ROLE";
export function loadForgeBind(env: Env, opts: { requireWebhookSecret: boolean }): ForgeBind {
  const forge = parseForge(env.FORGE);
  if (forge === "github") {
    requireEnv(env, GITHUB_ENV.appId);
    requireEnv(env, GITHUB_ENV.url);
    return { forge };
  }
  return { forge, giteaUrl: requireEnv(env, "GITEA_URL") };
}
requireEnv(resolved, JUMI_ROLE_ENV);
`;
    const workerSrc = `loadForgeBind(resolved, { requireWebhookSecret: true });
`;
    const reviewer = gitOpsLoaderEnv(reviewerSrc);
    expect(reviewer.required).toEqual(["GITEA_URL", "JUMI_ROLE"]);
    expect(reviewer.gitOps).toEqual(["FORGE_URL", "GITHUB_APP_ID"]);
    expect(reviewer.optional).toEqual(["FORGE"]);
    // The worker delegates to the shared bind, so it inherits the same forge env.
    expect(gitOpsLoaderEnv(workerSrc, reviewerSrc)).toEqual({
      required: ["GITEA_URL"],
      gitOps: ["FORGE_URL", "GITHUB_APP_ID"],
      optional: ["FORGE"],
      unresolved: [],
    });

    const wrongHeadings = parseContract(`# Deploy contract

## GitOps

### reviewer

#### required env
- \`GITEA_URL\`
- \`JUMI_ROLE\`
- \`GITHUB_APP_ID\`

#### optional env
- \`FORGE\`
- \`FORGE_URL\`

### worker

#### required env
- \`GITEA_URL\`

#### gitops env
- \`FORGE_URL\`
- \`GITHUB_APP_ID\`

#### optional env
- \`FORGE\`
`);
    expect(contractEnvIssues(wrongHeadings, reviewerSrc, workerSrc)).toEqual([
      { image: "reviewer", name: "FORGE_URL", kind: "forge_conditional_as_optional" },
      { image: "reviewer", name: "GITHUB_APP_ID", kind: "forge_conditional_as_required" },
    ]);
    expect(formatContractEnvIssue({ image: "worker", name: "GITHUB_APP_ID", kind: "missing" })).toContain(
      "missing from deploy/contract.md"
    );
  });

  test("a required env name the scanner cannot resolve fails the check instead of vanishing", () => {
    const reviewerSrc = `const KEYS = { appId: "GITHUB_APP_ID" } as const;
function requireEnv(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new Error("Missing required environment variable: " + name);
  return value;
}
function requirePem(env: Env, name: string): string {
  return requireEnv(env, name);
}
export function loadForgeBind(env: Env, opts: { kind: "appId" }): ForgeBind {
  const forge = parseForge(env.FORGE);
  if (forge === "github") {
    requireEnv(env, KEYS[opts.kind]);
    requirePem(env, pick("GITHUB_APP_PRIVATE_KEY"));
  }
  return { forge, giteaUrl: requireEnv(env, "GITEA_URL") };
}
`;
    const workerSrc = `loadForgeBind(resolved, { requireWebhookSecret: true });
`;
    const reviewer = gitOpsLoaderEnv(reviewerSrc);
    // The helper declarations forward their own `name`; only the loader's own calls are env reads.
    expect(reviewer.required).toEqual(["GITEA_URL"]);
    expect(reviewer.gitOps).toEqual([]);
    expect(reviewer.unresolved).toEqual(["KEYS[opts.kind]", 'pick("GITHUB_APP_PRIVATE_KEY")']);
    const contract = parseContract(`# Deploy contract

## GitOps

### reviewer

#### required env
- \`GITEA_URL\`

#### optional env
- \`FORGE\`

### worker

#### required env
- \`GITEA_URL\`

#### optional env
- \`FORGE\`
`);
    // Under-reporting would leave this empty and let an undocumented required env ship as a patch.
    expect(contractEnvIssues(contract, reviewerSrc, workerSrc)).toEqual([
      { image: "reviewer", name: "KEYS[opts.kind]", kind: "unresolved_env_ref" },
      { image: "reviewer", name: 'pick("GITHUB_APP_PRIVATE_KEY")', kind: "unresolved_env_ref" },
      { image: "worker", name: "KEYS[opts.kind]", kind: "unresolved_env_ref" },
      { image: "worker", name: 'pick("GITHUB_APP_PRIVATE_KEY")', kind: "unresolved_env_ref" },
    ]);
    expect(
      formatContractEnvIssue({ image: "reviewer", name: "KEYS[opts.kind]", kind: "unresolved_env_ref" })
    ).toContain("neither a string literal nor a constant");
  });

  test("a helper whose env argument is not a bare identifier still records the read", () => {
    const reviewerSrc = `export function loadConfig(env: Env): Config {
  const newKey = requireEnv(overlaySecretsFromFile(env), "BRAND_NEW_REQUIRED");
  return { url: requireEnv(ctx.env, "NEW_REQUIRED_KEY") };
}
`;
    const workerSrc = `export function loadWorkerConfig(env: Env): WorkerConfig {
  return { url: requireEnv(ctx.env, "NEW_REQUIRED_KEY") };
}
`;
    expect(gitOpsLoaderEnv(reviewerSrc)).toEqual({
      required: ["BRAND_NEW_REQUIRED", "NEW_REQUIRED_KEY"],
      gitOps: [],
      optional: [],
      unresolved: [],
    });
    expect(gitOpsLoaderEnv(workerSrc, reviewerSrc).required).toEqual(["NEW_REQUIRED_KEY"]);
    const contract = parseContract(`# Deploy contract

## GitOps

### reviewer

#### required env

### worker

#### required env
`);
    expect(contractEnvIssues(contract, reviewerSrc, workerSrc)).toEqual([
      { image: "reviewer", name: "BRAND_NEW_REQUIRED", kind: "missing" },
      { image: "reviewer", name: "NEW_REQUIRED_KEY", kind: "missing" },
      { image: "worker", name: "NEW_REQUIRED_KEY", kind: "missing" },
    ]);
  });

  test("comments and string bodies are not env reads", () => {
    const reviewerSrc = `/** Throws when env[name] is unset. */
function requireEnv(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new Error("Missing required environment variable: " + name);
  return value;
}
export function loadConfig(env: Env): Config {
  // env.LEGACY_TOKEN was the old name
  const hint = "call requireEnv(env, NAME) instead";
  return { url: requireEnv(env, "GITEA_URL") };
}
`;
    expect(gitOpsLoaderEnv(reviewerSrc)).toEqual({
      required: ["GITEA_URL"],
      gitOps: [],
      optional: [],
      unresolved: [],
    });
  });

  test("a computed name is reported whatever helper reads it, while a const list resolves", () => {
    // gitops env reaches the loader through non-throwing reads too, so hiding one behind a
    // computed key must not be a way to add a major-bump variable while the gate stays green.
    const reviewerSrc = `const SECRETS = ["GITEA_BOT_TOKEN", "GITHUB_WEBHOOK_SECRET"] as const;
export function loadForgeBind(env: Env, opts: { k: string }): ForgeBind {
  const forge = parseForge(env.FORGE);
  if (forge === "github") {
    optionalEnv(env, LOOKUP[opts.k]);
  }
  for (const key of SECRETS) {
    delete env[key];
  }
  return { forge, giteaUrl: requireEnv(env, "GITEA_URL") };
}
`;
    const workerSrc = 'loadForgeBind(resolved, { k: "appId" });\n';
    const reviewer = gitOpsLoaderEnv(reviewerSrc);
    expect(reviewer.unresolved).toEqual(["LOOKUP[opts.k]"]);
    // `for (const key of SECRETS)` binds every entry of the list, so `env[key]` names them all.
    expect(reviewer.optional).toEqual(["FORGE", "GITEA_BOT_TOKEN", "GITHUB_WEBHOOK_SECRET"]);
    expect(gitOpsLoaderEnv(workerSrc, reviewerSrc).unresolved).toEqual(["LOOKUP[opts.k]"]);
  });

  test("a for-of binding is scoped to its own loop body", () => {
    const reviewerSrc = `const SECRETS = ["GITEA_BOT_TOKEN"] as const;
const OTHER = ["GITEA_URL"] as const;
for (const key of SECRETS) { delete env[key]; }
for (const key of extra) { requireEnv(env, key); }
for (const key of OTHER) { requireEnv(env, key); }
`;
    expect(gitOpsLoaderEnv(reviewerSrc)).toEqual({
      required: ["GITEA_URL"],
      gitOps: [],
      optional: ["GITEA_BOT_TOKEN"],
      unresolved: ["key"],
    });
  });

  test("an inline return-type annotation does not truncate the shared forge bind", () => {
    // `masked.indexOf("{")` after the parameter list would take the annotation's brace as the
    // body, leaving `withSharedForgeBind` to append a signature with no env reads at all.
    const reviewerSrc = `export function loadForgeBind(env: Env): { forge: string; giteaUrl: string } {
  const forge = parseForge(env.FORGE);
  if (forge === "github") {
    return { forge, giteaUrl: requireEnv(env, "GITHUB_APP_ID") };
  }
  return { forge, giteaUrl: requireEnv(env, "GITEA_URL") };
}
`;
    const workerSrc = "loadForgeBind(resolved, { requireWebhookSecret: true });\n";
    const inherited = { required: ["GITEA_URL"], gitOps: ["GITHUB_APP_ID"], optional: ["FORGE"], unresolved: [] };
    expect(gitOpsLoaderEnv(reviewerSrc)).toEqual(inherited);
    expect(gitOpsLoaderEnv(workerSrc, reviewerSrc)).toEqual(inherited);
    // A generic wrapping an object type ends at the same body brace.
    const promiseSrc = reviewerSrc.replace(": { forge: string; giteaUrl: string }", ": Promise<{ forge: string }>");
    expect(gitOpsLoaderEnv(promiseSrc)).toEqual(inherited);
  });

  test("a ternary forge guard is forge-conditional, and braces or colons in text do not end a branch", () => {
    const ternarySrc = `export function loadForgeBind(env: Env): ForgeBind {
  const forge = parseForge(env.FORGE);
  return forge === "github"
    ? {
        forge,
        // a colon and a brace in text must not close the branch: "} :"
        label: "github: }",
        appId: requireEnv(env, "GITHUB_APP_ID"),
        giteaUrl: requireEnv(env, "FORGE_URL"),
      }
    : { forge, giteaUrl: requireEnv(env, "GITEA_URL") };
}
`;
    expect(gitOpsLoaderEnv(ternarySrc)).toEqual({
      required: ["GITEA_URL"],
      gitOps: ["FORGE_URL", "GITHUB_APP_ID"],
      optional: ["FORGE"],
      unresolved: [],
    });

    const bracedSrc = `export function loadForgeBind(env: Env): ForgeBind {
  const forge = parseForge(env.FORGE);
  if (forge === "github") {
    const closing = "}";
    return { forge, closing, appId: requireEnv(env, "GITHUB_APP_ID") };
  }
  return { forge, giteaUrl: requireEnv(env, "GITEA_URL") };
}
`;
    expect(gitOpsLoaderEnv(bracedSrc)).toEqual({
      required: ["GITEA_URL"],
      gitOps: ["GITHUB_APP_ID"],
      optional: ["FORGE"],
      unresolved: [],
    });
  });

  test("CI fails when a loader env is missing or in the wrong heading", () => {
    const reviewerSrc = `requireEnv(resolved, "GITEA_URL");
optionalEnv(resolved, "HOST");
intEnv(resolved, "PORT", 3000);
`;
    const workerSrc = `requireEnv(resolved, "GITEA_URL");
optionalEnv(resolved, "DATABASE_URL");
intEnv(resolved, "MAX_FOLLOWUP_ROUNDS", 3);
`;
    const contract = parseContract(BASE_CONTRACT);
    expect(contractEnvIssues(contract, reviewerSrc, workerSrc)).toEqual([
      { image: "reviewer", name: "HOST", kind: "missing" },
      { image: "reviewer", name: "PORT", kind: "missing" },
      { image: "reviewer", name: "GITEA_BOT_TOKEN", kind: "extra" },
      { image: "reviewer", name: "GITEA_WEBHOOK_SECRET", kind: "extra" },
      { image: "worker", name: "DATABASE_URL", kind: "missing" },
      { image: "worker", name: "MAX_FOLLOWUP_ROUNDS", kind: "missing" },
      { image: "worker", name: "GITEA_BOT_TOKEN", kind: "extra" },
      { image: "worker", name: "GITEA_WEBHOOK_SECRET", kind: "extra" },
    ]);
    const swapped = parseContract(`# Deploy contract

## GitOps

### reviewer

#### required env
- \`HOST\`

#### optional env
- \`GITEA_URL\`

### worker

#### required env
- \`GITEA_URL\`

#### optional env
- \`GITEA_URL\`
`);
    const matchingReviewer = `requireEnv(resolved, "GITEA_URL");
optionalEnv(resolved, "HOST");
`;
    const matchingWorker = `requireEnv(resolved, "GITEA_URL");
`;
    expect(contractEnvIssues(swapped, matchingReviewer, matchingWorker)).toEqual([
      { image: "reviewer", name: "GITEA_URL", kind: "required_as_optional" },
      { image: "reviewer", name: "HOST", kind: "optional_as_required" },
      { image: "worker", name: "GITEA_URL", kind: "duplicate" },
    ]);
    const databaseDrift = parseContract(`# Deploy contract

## GitOps

### reviewer

#### required env
- \`GITEA_URL\`

#### optional env
- \`DATABASE_URL\`

### worker

#### required env
- \`GITEA_URL\`
- \`DATABASE_URL\`

#### gitops env
- \`GITEA_URL\`
`);
    const reviewerWithDb = `${matchingReviewer.replace('optionalEnv(resolved, "HOST");\n', "")}requireEnv(resolved, "DATABASE_URL");
`;
    const workerWithDb = `${matchingWorker}optionalEnv(resolved, "DATABASE_URL");
`;
    expect(contractEnvIssues(databaseDrift, reviewerWithDb, workerWithDb)).toEqual([
      { image: "reviewer", name: "DATABASE_URL", kind: "required_as_optional" },
      { image: "worker", name: "GITEA_URL", kind: "duplicate" },
      { image: "worker", name: "DATABASE_URL", kind: "optional_as_required" },
    ]);
  });
});

describe("computeRelease git adapter", () => {
  test("no tag is v1.0.0 with GitOps none; unchanged contract patches; HEAD tag is reused", async () => {
    await withRepo(
      async (dir) => {
        await mkdir(join(dir, "deploy"));
        await writeFile(join(dir, "deploy/contract.md"), BASE_CONTRACT);
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "baseline"], dir);
      },
      async (dir) => {
        const first = computeRelease(dir);
        expect(first.version).toBe("v1.0.0");
        expect(first.bump).toBe("initial");
        expect(first.body).toContain("## GitOps\nnone\n");

        git(["tag", "-a", "v1.0.0", "-m", "v1.0.0"], dir);
        const reused = computeRelease(dir);
        expect(reused.version).toBe("v1.0.0");
        expect(reused.bump).toBe("reuse");

        await mkdir(join(dir, "src"), { recursive: true });
        await writeFile(join(dir, "src/app.ts"), "export {}\n");
        git(["add", "src/app.ts"], dir);
        git(["commit", "-m", "code only"], dir);
        const patch = computeRelease(dir);
        expect(patch.version).toBe("v1.0.1");
        expect(patch.bump).toBe("patch");
        expect(patch.body).toContain("## GitOps\nnone\n");

        await writeFile(
          join(dir, "deploy/contract.md"),
          addListItem(BASE_CONTRACT, "worker", "gitops env", "DATABASE_URL")
        );
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "require worker DATABASE_URL"], dir);
        const major = computeRelease(dir);
        expect(major.version).toBe("v2.0.0");
        expect(major.bump).toBe("major");
        expect(major.body).toContain("### worker\n- **requires** `DATABASE_URL` (new; GitOps must set;");
        expect(major.body).toContain("## Breaking\nnone\n");
        expect(major.body).not.toMatch(/^## GitOps\nnone\n/m);
      }
    );
  });

  test("workflow-only HEAD does not advertise a version publish-github will not mint", async () => {
    await withRepo(
      async (dir) => {
        await mkdir(join(dir, "deploy"));
        await writeFile(join(dir, "deploy/contract.md"), BASE_CONTRACT);
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "baseline"], dir);
        git(["tag", "-a", "v1.0.0", "-m", "v1.0.0"], dir);
        await mkdir(join(dir, ".github/workflows"), { recursive: true });
        await writeFile(join(dir, ".github/workflows/ci.yml"), "name: ci\non: push\n");
        git(["add", ".github/workflows/ci.yml"], dir);
        git(["commit", "-m", "workflow only"], dir);
      },
      async (dir) => {
        const plan = computeRelease(dir);
        expect(plan.version).toBe("v1.0.1");
        expect(plan.bump).toBe("patch");
        expect(touchesGitHubWorkflows(dir)).toBe(true);
        expect(advertisedNextVersion(dir)).toBeNull();
      }
    );
  });

  test("untagged code HEAD advertises a describe-style build identifier, not a semver", async () => {
    await withRepo(
      async (dir) => {
        await mkdir(join(dir, "deploy"));
        await writeFile(join(dir, "deploy/contract.md"), BASE_CONTRACT);
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "baseline"], dir);
        git(["tag", "-a", "v1.0.0", "-m", "v1.0.0"], dir);
        await mkdir(join(dir, "src"), { recursive: true });
        await writeFile(join(dir, "src/app.ts"), "export {}\n");
        git(["add", "src/app.ts"], dir);
        git(["commit", "-m", "code only"], dir);
      },
      async (dir) => {
        expect(touchesGitHubWorkflows(dir)).toBe(false);
        // The release version is assigned at release time; candidates only
        // carry a describe-style identifier that never becomes a tag.
        expect(computeReleaseForSha(dir, "HEAD")?.version).toBe("v1.0.1");
        expect(advertisedNextVersion(dir)).toMatch(/^v1\.0\.0-1-g[0-9a-f]{12}$/);
        expect(candidateIdentifierForSha(dir, "HEAD")).toBe(advertisedNextVersion(dir));
      }
    );
  });
});

describe("sha-pinned version binding", () => {
  const stepsFor = (shas: string[], touches = false): BindingStep[] =>
    shas.map((sha) => ({ sha, bump: "patch" as const, touchesWorkflows: touches }));

  test("mocked tags/refs: release-time single allocation; overlapping runs agree", () => {
    const firstView = { baseVersion: "v1.2.3", taken: ["v1.2.3"] as string[] };
    const runA = (): string | null =>
      allocateShaVersion({
        reuseVersion: null,
        ...firstView,
        steps: stepsFor(["aaa"]),
        targetSha: "aaa",
        nextVersion: nextVersionFrom,
      });
    expect(runA()).toBe("v1.2.4");
    expect(runA()).toBe("v1.2.4");
    // Commits between the base and the target allocate nothing: the child
    // computes the same release version until the parent is tagged.
    const childView = allocateShaVersion({
      reuseVersion: null,
      ...firstView,
      steps: stepsFor(["aaa", "bbb"]),
      targetSha: "bbb",
      nextVersion: nextVersionFrom,
    });
    expect(childView).toBe("v1.2.4");
    expect(childView).toBe(runA());
    const retryA = allocateShaVersion({
      reuseVersion: "v1.2.4",
      ...firstView,
      taken: ["v1.2.3", "v1.2.4"],
      steps: [],
      targetSha: "aaa",
      nextVersion: nextVersionFrom,
    });
    expect(retryA).toBe("v1.2.4");
    const childAfterTag = allocateShaVersion({
      reuseVersion: null,
      baseVersion: "v1.2.4",
      taken: ["v1.2.3", "v1.2.4"],
      steps: stepsFor(["bbb"]),
      targetSha: "bbb",
      nextVersion: nextVersionFrom,
    });
    expect(childAfterTag).toBe("v1.2.5");
    assertSingleOwner([
      ["v1.2.4", "aaa"],
      [childAfterTag!, "bbb"],
    ]);
    expect(() =>
      assertSingleOwner([
        ["v1.2.4", "aaa"],
        ["v1.2.4", "bbb"],
      ])
    ).toThrow("two SHAs");
  });

  test("strongest bump wins; workflow steps count toward the range bump", () => {
    expect(strongestBump(["patch", "minor", "patch"])).toBe("minor");
    expect(strongestBump(["patch", "major", "minor"])).toBe("major");
    expect(strongestBump([])).toBeNull();
    // A workflow-touching step still contributes its bump; only the target
    // being workflow-touching binds null.
    expect(
      allocateShaVersion({
        reuseVersion: null,
        baseVersion: "v1.0.0",
        taken: ["v1.0.0"],
        steps: [
          { sha: "wf", bump: "major", touchesWorkflows: true },
          { sha: "aaa", bump: "patch", touchesWorkflows: false },
        ],
        targetSha: "aaa",
        nextVersion: nextVersionFrom,
      })
    ).toBe("v2.0.0");
    expect(
      allocateReleaseVersion({
        baseVersion: "v1.0.0",
        bump: "minor",
        taken: ["v1.0.0", "v1.1.0"],
        nextVersion: nextVersionFrom,
      })
    ).toBe("v1.1.1");
    expect(describeCandidateIdentifier("v1.2.3", 7, "ABCDEF1234567890")).toBe("v1.2.3-7-gabcdef123456");
    expect(describeCandidateIdentifier(null, 3, "ABCDEF1234567890")).toBe("v0.0.0-3-gabcdef123456");
  });

  test("mocked tags/refs: taken candidates bump patch; workflow SHAs bind null", () => {
    expect(
      allocateShaVersion({
        reuseVersion: null,
        baseVersion: "v1.0.0",
        taken: ["v1.0.0", "v1.0.1"],
        steps: stepsFor(["aaa"]),
        targetSha: "aaa",
        nextVersion: nextVersionFrom,
      })
    ).toBe("v1.0.2");
    expect(
      allocateShaVersion({
        reuseVersion: null,
        baseVersion: "v1.0.0",
        taken: ["v1.0.0"],
        steps: stepsFor(["aaa"], true),
        targetSha: "aaa",
        nextVersion: nextVersionFrom,
      })
    ).toBeNull();
    expect(
      allocateShaVersion({
        reuseVersion: null,
        baseVersion: "v1.0.0",
        taken: ["v1.0.0"],
        steps: [{ sha: "wf", bump: "patch", touchesWorkflows: true }, ...stepsFor(["aaa"])],
        targetSha: "aaa",
        nextVersion: nextVersionFrom,
      })
    ).toBe("v1.0.1");
  });

  test("mocked deps: reuse wins, otherwise the walk allocates, workflow binds null", () => {
    const deps: ShaBindingDeps = {
      listTags: () => ["v1.0.0"],
      peeledCommit: (tag) => (tag === "v1.0.0" ? "base-sha" : null),
      isAncestor: () => true,
      commitsInRange: () => ["new-sha"],
      contractAt: () => BASE_CONTRACT,
      touchesWorkflows: () => false,
      classify: () => "patch",
      nextVersion: nextVersionFrom,
      compareMax: () => 1,
    };
    expect(describeShaBinding("new-sha", deps).version).toBe("v1.0.1");
    expect(describeShaBinding("new-sha", deps).bump).toBe("patch");
    expect(describeShaBinding("new-sha", { ...deps, touchesWorkflows: () => true }).version).toBeNull();
    const reuse = describeShaBinding("new-sha", {
      ...deps,
      listTags: () => ["v1.0.0", "v1.0.1"],
      peeledCommit: (tag) => (tag === "v1.0.1" ? "new-sha" : "base-sha"),
    });
    expect(reuse).toEqual({ version: "v1.0.1", reuse: "v1.0.1", base: null, bump: null });
  });

  test("git walk binds each commit to one version; retries reuse; no publish calls", async () => {
    let shaA = "";
    let shaB = "";
    const revParse = (dir: string, ref: string): string => {
      const result = spawnSync("git", ["rev-parse", ref], { cwd: dir, encoding: "utf8" });
      if (result.status !== 0) throw new Error(`git rev-parse ${ref} failed`);
      return String(result.stdout).trim();
    };
    await withRepo(
      async (dir) => {
        await mkdir(join(dir, "deploy"));
        await writeFile(join(dir, "deploy/contract.md"), BASE_CONTRACT);
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "baseline"], dir);
        git(["tag", "-a", "v1.0.0", "-m", "v1.0.0"], dir);
        await writeFile(join(dir, "a.txt"), "a\n");
        git(["add", "a.txt"], dir);
        git(["commit", "-m", "A"], dir);
        shaA = revParse(dir, "HEAD");
        await writeFile(join(dir, "b.txt"), "b\n");
        git(["add", "b.txt"], dir);
        git(["commit", "-m", "B"], dir);
        shaB = revParse(dir, "HEAD");
      },
      async (dir) => {
        // Release time assigns one version: both untagged commits share it.
        expect(computeReleaseForSha(dir, shaA)?.version).toBe("v1.0.1");
        expect(computeReleaseForSha(dir, shaB)?.version).toBe("v1.0.1");
        expect(computeReleaseForSha(dir, shaB)?.bump).toBe("patch");
        expect(advertisedNextVersion(dir, shaA)).toMatch(/^v1\.0\.0-1-g[0-9a-f]{12}$/);
        expect(advertisedNextVersion(dir, shaA)).toBe(advertisedNextVersion(dir, shaA));
        expect(advertisedNextVersion(dir, shaB)).toMatch(/^v1\.0\.0-2-g[0-9a-f]{12}$/);
        git(["tag", "-a", "v1.0.1", "-m", "v1.0.1", shaA], dir);
        expect(computeReleaseForSha(dir, shaA)?.version).toBe("v1.0.1");
        expect(computeReleaseForSha(dir, shaA)?.bump).toBe("reuse");
        expect(computeReleaseForSha(dir, shaB)?.version).toBe("v1.0.2");
        expect(peeledCommitForTag(dir, "v1.0.1")).toBe(shaA);
      }
    );
  });

  test("resumed body rebuilds from the allocation base, not the semver-previous tag", async () => {
    let target = "";
    await withRepo(
      async (dir) => {
        await mkdir(join(dir, "deploy"));
        await writeFile(join(dir, "deploy/contract.md"), BASE_CONTRACT);
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "baseline"], dir);
        git(["tag", "-a", "v1.0.0", "-m", "v1.0.0"], dir);
        // Intervening semver tag on a side commit whose contract differs:
        // it is the semver-previous tag of the reserved version but is
        // not an ancestor of the target.
        git(["checkout", "-b", "side"], dir);
        await writeFile(
          join(dir, "deploy/contract.md"),
          addListItem(BASE_CONTRACT, "worker", "optional env", "SIDE_ONLY")
        );
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "side contract"], dir);
        git(["tag", "-a", "v1.0.1", "-m", "v1.0.1"], dir);
        git(["checkout", "main"], dir);
        await writeFile(join(dir, "fix.txt"), "fix\n");
        git(["add", "fix.txt"], dir);
        git(["commit", "-m", "target fix"], dir);
        target = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
      },
      async (dir) => {
        // Before the reservation tag existed, the plan allocated v1.0.2
        // (patch past the occupied v1.0.1) from base v1.0.0.
        const before = computeReleaseForSha(dir, target);
        expect(before?.version).toBe("v1.0.2");
        if (!before) throw new Error("expected a release plan before the reserved tag existed");
        git(["tag", "-a", "v1.0.2", "-m", "v1.0.2", target], dir);
        const reuse = computeReleaseForSha(dir, target);
        expect(reuse?.bump).toBe("reuse");
        expect(reuse?.body).toContain("SIDE_ONLY");
        // The resumed notes must equal the original allocation body,
        // not the reuse body diffed against the side commit.
        const resumed = releaseBodyFromAllocationBase(dir, target, "v1.0.2");
        expect(resumed).toBe(before.body);
        expect(resumed).not.toContain("SIDE_ONLY");
        expect(resumed).toContain("target fix");
      }
    );
  });

  test("git walk: workflow-only commits bind null without publishing", async () => {
    await withRepo(
      async (dir) => {
        await mkdir(join(dir, "deploy"));
        await writeFile(join(dir, "deploy/contract.md"), BASE_CONTRACT);
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "baseline"], dir);
        git(["tag", "-a", "v1.0.0", "-m", "v1.0.0"], dir);
        await mkdir(join(dir, ".github/workflows"), { recursive: true });
        await writeFile(join(dir, ".github/workflows/ci.yml"), "name: ci\non: push\n");
        git(["add", ".github/workflows/ci.yml"], dir);
        git(["commit", "-m", "workflow only"], dir);
      },
      async (dir) => {
        expect(advertisedNextVersion(dir, "HEAD")).toBeNull();
        expect(computeReleaseForSha(dir, "HEAD")).toBeNull();
      }
    );
  });

  test("BREAKING added then removed in one night still releases major", async () => {
    await withRepo(
      async (dir) => {
        await mkdir(join(dir, "deploy"));
        await writeFile(join(dir, "deploy/contract.md"), BASE_CONTRACT);
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "baseline"], dir);
        git(["tag", "-a", "v1.0.0", "-m", "v1.0.0"], dir);
        await writeFile(join(dir, "deploy/contract.md"), `${BASE_CONTRACT}\n## BREAKING change\n`);
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "breaking"], dir);
        await writeFile(join(dir, "deploy/contract.md"), BASE_CONTRACT);
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "revert breaking"], dir);
      },
      async (dir) => {
        // A single base-to-target diff would be patch; the strongest
        // per-commit diff is major.
        expect(classifyBump(BASE_CONTRACT, BASE_CONTRACT)).toBe("patch");
        const plan = computeReleaseForSha(dir, "HEAD");
        expect(plan?.bump).toBe("major");
        expect(plan?.version).toBe("v2.0.0");
      }
    );
  });

  test("contract change in a workflow-touching commit ships with the next target", async () => {
    await withRepo(
      async (dir) => {
        await mkdir(join(dir, "deploy"));
        await writeFile(join(dir, "deploy/contract.md"), BASE_CONTRACT);
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "baseline"], dir);
        git(["tag", "-a", "v1.0.0", "-m", "v1.0.0"], dir);
        await mkdir(join(dir, ".github/workflows"), { recursive: true });
        await writeFile(join(dir, ".github/workflows/ci.yml"), "name: ci\non: push\n");
        await writeFile(
          join(dir, "deploy/contract.md"),
          addListItem(BASE_CONTRACT, "worker", "optional env", "NEW_OPTIONAL")
        );
        git(["add", ".github/workflows/ci.yml", "deploy/contract.md"], dir);
        git(["commit", "-m", "workflow and code"], dir);
        await writeFile(join(dir, "a.txt"), "a\n");
        git(["add", "a.txt"], dir);
        git(["commit", "-m", "code only"], dir);
      },
      async (dir) => {
        const plan = computeReleaseForSha(dir, "HEAD");
        expect(plan?.bump).toBe("minor");
        expect(plan?.version).toBe("v1.1.0");
        expect(candidateIdentifierForSha(dir, "HEAD")).toMatch(/^v1\.0\.0-2-g[0-9a-f]{12}$/);
      }
    );
  });

  test("candidate identifier counts base..sha and falls back to v0.0.0", async () => {
    await withRepo(
      async (dir) => {
        await mkdir(join(dir, "deploy"));
        await writeFile(join(dir, "deploy/contract.md"), BASE_CONTRACT);
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "baseline"], dir);
      },
      async (dir) => {
        expect(candidateIdentifierForSha(dir, "HEAD")).toMatch(/^v0\.0\.0-1-g[0-9a-f]{12}$/);
        expect(computeReleaseForSha(dir, "HEAD")?.version).toBe("v1.0.0");
      }
    );
  });
});

describe("image labels and no double-build", () => {
  test("Dockerfile and build scripts pass OCI source/version/revision", async () => {
    const dockerfile = await readFile(join(repoRoot, "Dockerfile"), "utf8");
    const reviewer = await readFile(join(repoRoot, ".gitea/scripts/build-reviewer-image.sh"), "utf8");
    const worker = await readFile(join(repoRoot, ".gitea/scripts/build-worker-image.sh"), "utf8");
    expect(dockerfile).toContain('org.opencontainers.image.source="https://gitea.kirmanak.stream/personal/jumi"');
    expect(dockerfile).toContain("org.opencontainers.image.version=");
    expect(dockerfile).toContain("org.opencontainers.image.revision=");
    expect(dockerfile).toContain("ARG VERSION=");
    expect(dockerfile).toContain("ARG REVISION=");
    expect(reviewer).toContain('--build-arg "VERSION=$' + '{VERSION}"');
    expect(reviewer).toContain('--build-arg "REVISION=$' + '{REVISION}"');
    expect(worker).toContain('--build-arg "VERSION=$' + '{VERSION}"');
    expect(worker).toContain('--build-arg "REVISION=$' + '{REVISION}"');
  });

  test("tag push does not start a second full image build", async () => {
    const reviewer = await readFile(join(repoRoot, ".github/workflows/jumi-reviewer-image.yml"), "utf8");
    const worker = await readFile(join(repoRoot, ".github/workflows/jumi-worker-image.yml"), "utf8");
    expect(workflowRebuildsOnTag(reviewer)).toBe(false);
    expect(workflowRebuildsOnTag(worker)).toBe(false);
    expect(shouldSkipImageBuild("tag")).toBe(true);
    expect(shouldSkipImageBuild("branch")).toBe(false);
    // Push workflows never promote: they probe the sha candidate, then
    // record a per-image candidate status. Only the nightly workflow
    // reserves versions, creates version refs, and moves `latest`.
    for (const [text, context] of [
      [reviewer, "jumi/candidate-reviewer"],
      [worker, "jumi/candidate-worker"],
    ] as const) {
      expect(text).toContain("- name: Record candidate status");
      expect(text).toContain(context);
      expect(text).toContain("$" + "{{ env.IMAGE }}:$" + "{{ env.CANDIDATE_TAG }}");
      expect(text).not.toContain("- name: Promote candidate to release tags");
      expect(text).not.toContain("imagetools create");
      expect(text).not.toContain("$" + "{IMAGE}:$" + "{VERSION}");
      expect(text).not.toContain("$" + "{IMAGE}:latest");
      expect(text).toContain("bun src/release.ts next-version");
      expect(text).toContain("if: $" + "{{ env.VERSION != '' }}");
      expect(text).toContain("branches: [main]");
      expect(text).not.toContain("type=sha");
      expect(text).not.toContain(":${{ github.sha");
    }
    expect(worker).toContain("target: worker");
    expect(worker).toContain("ghcr.io/jumi-ai/jumi-worker");
    expect(reviewer).toContain("target: runtime");
    expect(reviewer).toContain("ghcr.io/jumi-ai/jumi-reviewer");
    const nightly = await readFile(join(repoRoot, ".github/workflows/jumi-nightly-release.yml"), "utf8");
    expect(nightly).not.toContain("imagetools create");
    expect(nightly).toContain("reconcile-releases");
    expect(nightly).toContain("allocate-version");
    expect(nightly).toContain("reviewer-admission");
    expect(nightly).toContain("worker-admission");
    expect(nightly).not.toContain("${pair##*:}");
    expect(existsSync(join(repoRoot, ".github/workflows/jumi-release.yml"))).toBe(false);
    expect(existsSync(join(repoRoot, ".gitea/workflows/jumi-release.yml"))).toBe(false);
    expect(nightly).toContain("bun src/release.ts publish-github --target-sha");
    expect(nightly).toContain("contents: write");
    expect(nightly).not.toContain("/api/v1");
    expect(nightly).not.toContain("GITEA_TOKEN");
    expect(nightly).not.toMatch(/^\s*tags:/m);
  });
});

describe("publishGitHubRelease", () => {
  const baseOpts = {
    apiUrl: "https://api.github.com",
    token: "t",
    owner: "kirmanak",
    repo: "jumi",
    sha: "abc",
    version: "v1.0.0",
    body: "## GitOps\nnone\n",
  };

  test("peels annotated refs and omits target_commitish, generate_release_notes false, make_latest true", async () => {
    const calls: { method: string; url: string; body?: unknown }[] = [];
    const fetchImpl = async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/git/ref/tags/v1.0.0") && method === "GET") {
        return new Response(JSON.stringify({ object: { sha: "tagobj", type: "tag" } }), { status: 200 });
      }
      if (url.endsWith("/git/tags/tagobj") && method === "GET") {
        return new Response(JSON.stringify({ object: { sha: "abc", type: "commit" } }), { status: 200 });
      }
      if (url.endsWith("/releases/tags/v1.0.0") && method === "GET") {
        return new Response("Not Found", { status: 404 });
      }
      if (url.endsWith("/releases") && method === "POST") {
        return new Response("{}", { status: 201 });
      }
      return new Response("unexpected", { status: 500 });
    };
    const result = await publishGitHubRelease({ ...baseOpts, fetchImpl });
    expect(result).toEqual({ tagCreated: false, releaseCreated: true });
    const created = calls.find((call) => call.method === "POST" && call.url.endsWith("/releases"));
    expect(created?.body).toMatchObject({
      tag_name: "v1.0.0",
      generate_release_notes: false,
      make_latest: "true",
    });
    expect(created?.body).not.toHaveProperty("target_commitish");
  });

  test("creates tag object then ref when the tag is missing", async () => {
    const calls: { method: string; url: string; body?: unknown }[] = [];
    const fetchImpl = async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/git/ref/tags/v1.0.0") && method === "GET") {
        return new Response("Not Found", { status: 404 });
      }
      if (url.endsWith("/git/tags") && method === "POST") {
        return new Response(JSON.stringify({ sha: "tagobj" }), { status: 201 });
      }
      if (url.endsWith("/git/refs") && method === "POST") {
        return new Response("{}", { status: 201 });
      }
      if (url.endsWith("/releases/tags/v1.0.0") && method === "GET") {
        return new Response("Not Found", { status: 404 });
      }
      if (url.endsWith("/releases") && method === "POST") {
        return new Response("{}", { status: 201 });
      }
      return new Response("unexpected", { status: 500 });
    };
    const result = await publishGitHubRelease({ ...baseOpts, fetchImpl });
    expect(result).toEqual({ tagCreated: true, releaseCreated: true });
    const tagObj = calls.find((call) => call.method === "POST" && call.url.endsWith("/git/tags"));
    const ref = calls.find((call) => call.method === "POST" && call.url.endsWith("/git/refs"));
    expect(tagObj?.body).toMatchObject({ tag: "v1.0.0", object: "abc", type: "commit" });
    expect(ref?.body).toMatchObject({ ref: "refs/tags/v1.0.0", sha: "tagobj" });
    const tagIdx = calls.findIndex((call) => call.method === "POST" && call.url.endsWith("/git/tags"));
    const refIdx = calls.findIndex((call) => call.method === "POST" && call.url.endsWith("/git/refs"));
    expect(tagIdx).toBeGreaterThanOrEqual(0);
    expect(refIdx).toBeGreaterThan(tagIdx);
    const created = calls.find((call) => call.method === "POST" && call.url.endsWith("/releases"));
    expect(created?.body).toMatchObject({
      tag_name: "v1.0.0",
      target_commitish: "abc",
      generate_release_notes: false,
      make_latest: "true",
    });
  });

  test("refuses to move an immutable tag", async () => {
    const fetchImpl = async (input: string) => {
      const url = String(input);
      if (url.endsWith("/git/ref/tags/v1.0.0")) {
        return new Response(JSON.stringify({ object: { sha: "tagobj", type: "tag" } }), { status: 200 });
      }
      if (url.endsWith("/git/tags/tagobj")) {
        return new Response(JSON.stringify({ object: { sha: "old", type: "commit" } }), { status: 200 });
      }
      return new Response("no", { status: 500 });
    };
    await expect(publishGitHubRelease({ ...baseOpts, sha: "new", fetchImpl })).rejects.toThrow("immutable tag");
  });

  test("403 wording says do not add a PAT", async () => {
    const fetchImpl = async () => new Response("nope", { status: 403 });
    await expect(publishGitHubRelease({ ...baseOpts, fetchImpl })).rejects.toThrow("Do not add a PAT");
  });

  test("existing-tag backfill defaults make_latest true and POST /releases 404 fails the job", async () => {
    const calls: { method: string; url: string; body?: unknown }[] = [];
    const fetchImpl = async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/git/ref/tags/v1.0.0") && method === "GET") {
        return new Response(JSON.stringify({ object: { sha: "abc", type: "commit" } }), { status: 200 });
      }
      if (url.endsWith("/releases/tags/v1.0.0") && method === "GET") {
        return new Response("Not Found", { status: 404 });
      }
      if (url.endsWith("/releases") && method === "POST") {
        return new Response("Not Found", { status: 404 });
      }
      return new Response("unexpected", { status: 500 });
    };
    await expect(publishGitHubRelease({ ...baseOpts, fetchImpl })).rejects.toThrow("GitHub API POST /releases → 404");
    const created = calls.find((call) => call.method === "POST" && call.url.endsWith("/releases"));
    expect(created?.body).toMatchObject({
      generate_release_notes: false,
      make_latest: "true",
    });
    expect(created?.body).not.toHaveProperty("target_commitish");
  });

  test("makeLatest false is posted only when a newer version was published", async () => {
    const calls: { method: string; url: string; body?: unknown }[] = [];
    const fetchImpl = async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/git/ref/tags/v1.0.0") && method === "GET") {
        return new Response(JSON.stringify({ object: { sha: "abc", type: "commit" } }), { status: 200 });
      }
      if (url.endsWith("/releases/tags/v1.0.0") && method === "GET") {
        return new Response("Not Found", { status: 404 });
      }
      if (url.endsWith("/releases") && method === "POST") {
        return new Response("{}", { status: 201 });
      }
      return new Response("unexpected", { status: 500 });
    };
    const result = await publishGitHubRelease({
      ...baseOpts,
      makeLatest: false,
      fetchImpl,
    });
    expect(result).toEqual({ tagCreated: false, releaseCreated: true });
    const created = calls.find((call) => call.method === "POST" && call.url.endsWith("/releases"));
    expect(created?.body).toMatchObject({
      generate_release_notes: false,
      make_latest: "false",
    });
    expect(created?.body).not.toHaveProperty("target_commitish");
  });
});

describe("release tag tuple and highest published release", () => {
  const tupleDigestA = `sha256:${"a".repeat(64)}`;
  const tupleDigestB = `sha256:${"b".repeat(64)}`;
  const tupleSha = "c".repeat(40);

  test("tuple round-trips through the tag message, overrides included", () => {
    const message = formatReleaseTagMessage({
      version: "v1.2.3",
      sha: tupleSha.toUpperCase(),
      reviewerDigest: tupleDigestA,
      workerDigest: tupleDigestB,
      runId: "12345",
      attempt: "2",
      overrideActor: "kirmanak",
      overrideReason: 'hotfix "urgent" now',
    });
    expect(parseReleaseTagTuple(message)).toEqual({
      version: "v1.2.3",
      sha: tupleSha,
      reviewerDigest: tupleDigestA,
      workerDigest: tupleDigestB,
      runId: "12345",
      attempt: "2",
      overrideActor: "kirmanak",
      overrideReason: 'hotfix "urgent" now',
    });
    expect(parseReleaseTagTuple("v1.2.3")).toBeNull();
    expect(parseReleaseTagTuple("v1.2.3\n\njumi-release-tuple: {not json}")).toBeNull();
    expect(parseReleaseTagTuple(null)).toBeNull();
  });

  test("highest published semver comes from the paginated list, drafts excluded", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ tag_name: `v0.0.${i}`, draft: false }));
    const page2 = [
      { tag_name: "v1.2.3", draft: false },
      { tag_name: "v1.10.0", draft: false },
      { tag_name: "v9.9.9", draft: true },
      { tag_name: "nightly", draft: false },
    ];
    const requested: string[] = [];
    const fetchImpl = async (input: string) => {
      const url = String(input);
      requested.push(url);
      const page = Number(new URL(url).searchParams.get("page") ?? "1");
      return new Response(JSON.stringify(page === 1 ? page1 : page2), { status: 200 });
    };
    const versions = await listPublishedReleaseVersions({
      apiUrl: "https://api.github.com",
      token: "t",
      owner: "jumi-ai",
      repo: "jumi",
      fetchImpl,
    });
    expect(requested).toHaveLength(2);
    expect(requested.every((url) => !url.includes("/releases/latest"))).toBe(true);
    expect(highestPublishedReleaseVersion(versions)).toBe("v1.10.0");
    expect(highestPublishedReleaseVersion([])).toBeNull();
  });

  test("a 200 HTML release-list body collapses to the fixed invalid-JSON wording", async () => {
    // A proxy/HTML 200 from the release-list endpoint: the thrown
    // SyntaxError would quote the body, so the error must be the
    // fixed wording only (this list feeds resumed-finish holds).
    const hostile = '<html>502 @evil $(touch pwned) "unbalanced</html>';
    const fetchImpl = async () => new Response(hostile, { status: 200, headers: { "content-type": "text/html" } });
    const error = await listPublishedReleaseVersions({
      apiUrl: "https://api.github.com",
      token: "t",
      owner: "jumi-ai",
      repo: "jumi",
      fetchImpl,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error("expected listPublishedReleaseVersions to throw");
    expect(error.message).toBe("GitHub release list returned invalid JSON");
    expect(error.message).not.toContain("<html>");
    expect(error.message).not.toContain("@evil");
    expect(error.message).not.toContain("touch");
    expect(error.message).not.toContain("unbalanced");
  });
});

describe("gate-verified publish-github", () => {
  interface FakeRef {
    sha: string;
    type: string;
  }

  // GHCR manifest fixtures: tested digests are sha256 of the exact bytes
  // the fake registry serves (never invented constants), mirroring the
  // allocation suite in release_allocation_check.test.ts.
  const manifestJson = (seed: string): string =>
    JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: {
        mediaType: "application/vnd.oci.image.config.v1+json",
        digest: `sha256:${createHash("sha256").update(`config:${seed}`).digest("hex")}`,
        size: 2,
      },
      layers: [],
    });
  const digestOf = (body: string): string => `sha256:${createHash("sha256").update(body, "utf8").digest("hex")}`;
  const reviewerManifestBody = manifestJson("reviewer");
  const workerManifestBody = manifestJson("worker");
  const reviewerGateDigest = digestOf(reviewerManifestBody);
  const workerGateDigest = digestOf(workerManifestBody);
  const reviewerGateImage = "ghcr.io/jumi-ai/jumi-reviewer";
  const workerGateImage = "ghcr.io/jumi-ai/jumi-worker";
  const ghcrReleaseKey = (repo: string, ref: string): string => `${repo}@${ref}`;
  function defaultGhcrManifests(): Map<string, string> {
    const manifests = new Map<string, string>();
    for (const [repo, body, digest] of [
      ["jumi-ai/jumi-reviewer", reviewerManifestBody, reviewerGateDigest],
      ["jumi-ai/jumi-worker", workerManifestBody, workerGateDigest],
    ] as const) {
      manifests.set(ghcrReleaseKey(repo, digest), body);
      manifests.set(ghcrReleaseKey(repo, "v1.0.1"), body);
      manifests.set(ghcrReleaseKey(repo, "latest"), body);
    }
    return manifests;
  }

  function fakeGitHub(seed?: {
    refs?: Record<string, FakeRef>;
    tagObjects?: Record<string, string>;
    releases?: Record<string, { tag_name: string; draft: boolean; body?: string }>;
    /** GHCR manifests keyed `<repo>@<ref>`; null forces a definite miss. */
    ghcr?: Record<string, string | null>;
    /** GHCR ref keys whose GET fails with this status instead of serving. */
    ghcrStatus?: Record<string, number>;
    /** Annotated tag messages keyed by tag object sha. */
    tagMessages?: Record<string, string>;
  }) {
    const refs = new Map(Object.entries(seed?.refs ?? {}));
    const tagObjects = new Map(Object.entries(seed?.tagObjects ?? {}));
    const tagMessages = new Map(Object.entries(seed?.tagMessages ?? {}));
    const releases = new Map(Object.entries(seed?.releases ?? {}));
    const ghcrManifests = defaultGhcrManifests();
    for (const [key, body] of Object.entries(seed?.ghcr ?? {})) {
      if (body === null) ghcrManifests.delete(key);
      else ghcrManifests.set(key, body);
    }
    const ghcrStatus = new Map(Object.entries(seed?.ghcrStatus ?? {}));
    const calls: { method: string; url: string; body?: unknown }[] = [];
    let tagSeq = 0;
    const fetchImpl = async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const rawBody =
        init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : init?.body ? String(init.body) : "";
      let body: Record<string, string> | undefined;
      try {
        body = rawBody ? (JSON.parse(rawBody) as Record<string, string>) : undefined;
      } catch {
        body = undefined;
      }
      calls.push({ method, url, body: body ?? rawBody });
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url.startsWith("https://ghcr.io/token")) {
        return String(headers.Authorization ?? "").startsWith("Basic ")
          ? new Response(JSON.stringify({ token: "ghcr-pull-token" }), { status: 200 })
          : new Response(JSON.stringify({ errors: [{ code: "DENIED", message: "denied" }] }), { status: 401 });
      }
      const manifestMatch = /\/v2\/(.+)\/manifests\/(.+)$/.exec(url);
      if (manifestMatch && method === "PUT") {
        if (headers.Authorization !== "Bearer ghcr-pull-token") {
          return new Response(JSON.stringify({ errors: [{ code: "DENIED", message: "denied" }] }), { status: 401 });
        }
        const key = ghcrReleaseKey(decodeURIComponent(manifestMatch[1]!), decodeURIComponent(manifestMatch[2]!));
        ghcrManifests.set(key, rawBody);
        return new Response("", { status: 201, headers: { "docker-content-digest": digestOf(rawBody) } });
      }
      if (manifestMatch && method === "GET") {
        if (headers.Authorization !== "Bearer ghcr-pull-token") {
          return new Response(JSON.stringify({ errors: [{ code: "DENIED", message: "denied" }] }), { status: 401 });
        }
        const key = ghcrReleaseKey(decodeURIComponent(manifestMatch[1]!), decodeURIComponent(manifestMatch[2]!));
        const failStatus = ghcrStatus.get(key);
        if (failStatus !== undefined) return new Response("throttled", { status: failStatus });
        const manifestBody = ghcrManifests.get(key);
        if (!manifestBody) {
          return new Response(JSON.stringify({ errors: [{ code: "MANIFEST_UNKNOWN", message: "manifest unknown" }] }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(manifestBody, {
          status: 200,
          headers: {
            "content-type": "application/vnd.oci.image.manifest.v1+json",
            "docker-content-digest": digestOf(manifestBody),
          },
        });
      }
      if (url.includes("/tags?per_page=") && method === "GET") {
        // Like GitHub's tag list: commit.sha is already peeled.
        const search = new URL(url).searchParams;
        const perPage = Number(search.get("per_page") ?? "100");
        const page = Number(search.get("page") ?? "1");
        const entries = [...refs.entries()].map(([version, object]) => ({
          name: version,
          commit: { sha: object.type === "tag" ? (tagObjects.get(object.sha) ?? object.sha) : object.sha },
        }));
        return new Response(JSON.stringify(entries.slice((page - 1) * perPage, page * perPage)), { status: 200 });
      }
      if (/\/releases\?/.test(url) && method === "GET") {
        const search = new URL(url).searchParams;
        const perPage = Number(search.get("per_page") ?? "100");
        const page = Number(search.get("page") ?? "1");
        const entries = [...releases.values()];
        return new Response(JSON.stringify(entries.slice((page - 1) * perPage, page * perPage)), { status: 200 });
      }
      const refMatch = /\/git\/ref\/tags\/(.+)$/.exec(url);
      if (refMatch && method === "GET") {
        const ref = refs.get(decodeURIComponent(refMatch[1]!));
        return ref
          ? new Response(JSON.stringify({ object: ref }), { status: 200 })
          : new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      const tagObjMatch = /\/git\/tags\/(.+)$/.exec(url);
      if (tagObjMatch && method === "GET") {
        const objectSha = decodeURIComponent(tagObjMatch[1]!);
        const commit = tagObjects.get(objectSha);
        return commit
          ? new Response(
              JSON.stringify({
                sha: objectSha,
                message: tagMessages.get(objectSha) ?? "",
                object: { sha: commit, type: "commit" },
              }),
              { status: 200 }
            )
          : new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      if (url.endsWith("/git/tags") && method === "POST") {
        tagSeq += 1;
        const tagObjectSha = `tagobj-${body!.tag}-${tagSeq}`;
        tagObjects.set(tagObjectSha, body!.object);
        tagMessages.set(tagObjectSha, String(body!.message ?? ""));
        return new Response(JSON.stringify({ sha: tagObjectSha }), { status: 201 });
      }
      if (url.endsWith("/git/refs") && method === "POST") {
        const version = String(body!.ref).replace("refs/tags/", "");
        refs.set(version, { sha: body!.sha, type: "tag" });
        return new Response("{}", { status: 201 });
      }
      const releaseMatch = /\/releases\/tags\/(.+)$/.exec(url);
      if (releaseMatch && method === "GET") {
        const release = releases.get(decodeURIComponent(releaseMatch[1]!));
        return release
          ? new Response(JSON.stringify(release), { status: 200 })
          : new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      if (url.endsWith("/releases") && method === "POST") {
        releases.set(body!.tag_name, { tag_name: body!.tag_name, draft: false });
        return new Response(JSON.stringify({ tag_name: body!.tag_name }), { status: 201 });
      }
      return new Response("unexpected", { status: 500 });
    };
    return { calls, fetchImpl };
  }

  const revParse = (dir: string, ref: string): string =>
    spawnSync("git", ["rev-parse", ref], { cwd: dir, encoding: "utf8" }).stdout.trim();

  async function withGateRepo(
    run: (dir: string, ctx: { baseline: string; target: string; workflowHead: string }) => Promise<void>
  ): Promise<void> {
    await withRepo(
      async (dir) => {
        await mkdir(join(dir, "deploy"), { recursive: true });
        await writeFile(join(dir, "deploy/contract.md"), BASE_CONTRACT);
        git(["add", "deploy/contract.md"], dir);
        git(["commit", "-m", "baseline"], dir);
        git(["tag", "-a", "v1.0.0", "-m", "v1.0.0"], dir);
        await writeFile(join(dir, "fix.txt"), "hotfix\n");
        git(["add", "fix.txt"], dir);
        git(["commit", "-m", "code fix"], dir);
        await mkdir(join(dir, ".github/workflows"), { recursive: true });
        await writeFile(join(dir, ".github/workflows/ci.yml"), "name: ci\non: push\n");
        git(["add", ".github/workflows/ci.yml"], dir);
        git(["commit", "-m", "workflow only"], dir);
      },
      async (dir) => {
        await run(dir, {
          baseline: revParse(dir, "v1.0.0^{commit}"),
          target: revParse(dir, "HEAD~1"),
          workflowHead: revParse(dir, "HEAD"),
        });
      }
    );
  }

  const gateOpts = (dir: string, sha: string, fetchImpl: (input: string, init?: RequestInit) => Promise<Response>) => ({
    repoDir: dir,
    apiUrl: "https://api.github.com",
    token: "t",
    owner: "jumi-ai",
    repo: "jumi",
    reviewerDigest: reviewerGateDigest,
    workerDigest: workerGateDigest,
    reviewerImage: reviewerGateImage,
    workerImage: workerGateImage,
    sha,
    fetchImpl,
  });

  test("publishes the explicit target below workflow HEAD and readback follows creation", async () => {
    await withGateRepo(async (dir, { target, workflowHead }) => {
      const gh = fakeGitHub();
      const result = await runPublishGitHub({
        ...gateOpts(dir, target, gh.fetchImpl),
        expectedVersion: "v1.0.1",
      });
      expect(result).toEqual({
        outcome: "published",
        sha: target,
        version: "v1.0.1",
        tagCreated: true,
        releaseCreated: true,
        verified: true,
        versionRefs: [
          { side: "reviewer", image: reviewerGateImage, ref: "v1.0.1", action: "exact" },
          { side: "worker", image: workerGateImage, ref: "v1.0.1", action: "exact" },
        ],
        makeLatest: true,
        latestMoved: true,
        finalHighestPublishedVersion: "v1.0.1",
        blockingHigherVersion: null,
      });
      const tagPost = gh.calls.find((call) => call.method === "POST" && call.url.endsWith("/git/tags"));
      expect(tagPost?.body).toMatchObject({ tag: "v1.0.1", object: target });
      expect(tagPost?.body).not.toMatchObject({ object: workflowHead });
      expect(parseReleaseTagTuple(String(((tagPost?.body ?? {}) as { message?: string }).message ?? ""))).toMatchObject(
        {
          version: "v1.0.1",
          sha: target,
          reviewerDigest: reviewerGateDigest,
          workerDigest: workerGateDigest,
        }
      );
      const created = gh.calls.find((call) => call.method === "POST" && call.url.endsWith("/releases"));
      expect(created?.body).toMatchObject({ tag_name: "v1.0.1", make_latest: "true" });
      expect(created?.body).not.toHaveProperty("target_commitish");
      expect(String(((created?.body ?? {}) as { body?: string }).body ?? "")).toContain(reviewerGateDigest);
      expect(String(((created?.body ?? {}) as { body?: string }).body ?? "")).toContain(workerGateDigest);
      // Explicit publication attempts no unrelated backfill.
      expect(gh.calls.some((call) => call.url.includes("v1.0.0"))).toBe(false);
      const createIdx = gh.calls.findIndex((call) => call.method === "POST" && call.url.endsWith("/releases"));
      const refGetIdxs = gh.calls
        .map((call, index) => ({ call, index }))
        .filter(({ call }) => call.method === "GET" && call.url.endsWith("/git/ref/tags/v1.0.1"))
        .map(({ index }) => index);
      const releaseGetIdxs = gh.calls
        .map((call, index) => ({ call, index }))
        .filter(({ call }) => call.method === "GET" && call.url.endsWith("/releases/tags/v1.0.1"))
        .map(({ index }) => index);
      expect(refGetIdxs.length).toBeGreaterThanOrEqual(2);
      expect(refGetIdxs.at(-1)).toBeGreaterThan(createIdx);
      expect(releaseGetIdxs.at(-1)).toBeGreaterThan(createIdx);
    });
  });

  test("an already-existing matching tag and Release satisfies publication after verification", async () => {
    await withGateRepo(async (dir, { target }) => {
      const gh = fakeGitHub({
        refs: { "v1.0.1": { sha: "tagobj-existing", type: "tag" } },
        tagObjects: { "tagobj-existing": target },
        tagMessages: {
          "tagobj-existing": formatReleaseTagMessage({
            version: "v1.0.1",
            sha: target,
            reviewerDigest: reviewerGateDigest,
            workerDigest: workerGateDigest,
            runId: "previous-run",
            attempt: "1",
          }),
        },
        releases: {
          "v1.0.1": {
            tag_name: "v1.0.1",
            draft: false,
            body: `- reviewer: \`${reviewerGateImage}@${reviewerGateDigest}\`\n- worker: \`${workerGateImage}@${workerGateDigest}\`\n`,
          },
        },
      });
      const result = await runPublishGitHub({
        ...gateOpts(dir, target, gh.fetchImpl),
        expectedVersion: "v1.0.1",
      });
      expect(result).toEqual({
        outcome: "already-published",
        sha: target,
        version: "v1.0.1",
        tagCreated: false,
        releaseCreated: false,
        verified: true,
        versionRefs: [
          { side: "reviewer", image: reviewerGateImage, ref: "v1.0.1", action: "exact" },
          { side: "worker", image: workerGateImage, ref: "v1.0.1", action: "exact" },
        ],
        makeLatest: true,
        latestMoved: true,
        finalHighestPublishedVersion: "v1.0.1",
        blockingHigherVersion: null,
      });
      // No GitHub writes; both `latest` refs already exact, so the guarded
      // step-6 move writes nothing at all (no duplicate PUTs on a re-run).
      expect(gh.calls.every((call) => call.method !== "POST")).toBe(true);
      expect(gh.calls.filter((call) => call.method === "PUT")).toEqual([]);
    });
  });

  test("a substituted plausible version is vetoed by allocation before any write", async () => {
    await withGateRepo(async (dir, { target }) => {
      const gh = fakeGitHub();
      // v1.0.2 is a plausible patch advance from the plan, but allocation
      // recomputed from the plan slot selects the exact v1.0.1; a supplied
      // version alone confers no authority and cannot retarget the verdict.
      await expect(
        runPublishGitHub({ ...gateOpts(dir, target, gh.fetchImpl), expectedVersion: "v1.0.2" })
      ).rejects.toThrow(/gate allocation veto .*recomputed allocation selects v1\.0\.1, not the bound version/);
      expect(gh.calls.some((call) => call.method === "POST")).toBe(false);
    });
  });

  test("an allocated patch advance publishes and reads back the bound version, not the occupied plan slot", async () => {
    // Both version manifests already match the tested digests at v1.0.2, so
    // the allocated slot is on the ordinary forward path (no create hold).
    const exactV102 = {
      "jumi-ai/jumi-reviewer@v1.0.2": reviewerManifestBody,
      "jumi-ai/jumi-worker@v1.0.2": workerManifestBody,
    };
    const assertPublishesBoundAdvance = (
      gh: ReturnType<typeof fakeGitHub>,
      result: Awaited<ReturnType<typeof runPublishGitHub>>,
      target: string
    ) => {
      expect(result).toEqual({
        outcome: "published",
        sha: target,
        version: "v1.0.2",
        tagCreated: true,
        releaseCreated: true,
        verified: true,
        versionRefs: [
          { side: "reviewer", image: reviewerGateImage, ref: "v1.0.2", action: "exact" },
          { side: "worker", image: workerGateImage, ref: "v1.0.2", action: "exact" },
        ],
        makeLatest: true,
        latestMoved: true,
        finalHighestPublishedVersion: "v1.0.2",
        blockingHigherVersion: null,
      });
      const tagPost = gh.calls.find((call) => call.method === "POST" && call.url.endsWith("/git/tags"));
      expect(tagPost?.body).toMatchObject({ tag: "v1.0.2", object: target });
      const created = gh.calls.find((call) => call.method === "POST" && call.url.endsWith("/releases"));
      expect(created?.body).toMatchObject({ tag_name: "v1.0.2", make_latest: "true" });
      expect(created?.body).not.toHaveProperty("target_commitish");
      // No write ever targets the occupied plan slot v1.0.1.
      expect(
        gh.calls.some((call) => call.method === "POST" && JSON.stringify(call.body ?? "").includes("v1.0.1"))
      ).toBe(false);
      // Readback follows creation and reads back the bound v1.0.2.
      const createIdx = gh.calls.findIndex((call) => call.method === "POST" && call.url.endsWith("/releases"));
      const refGetAfter = gh.calls.some(
        (call, index) => index > createIdx && call.method === "GET" && call.url.endsWith("/git/ref/tags/v1.0.2")
      );
      const releaseGetAfter = gh.calls.some(
        (call, index) => index > createIdx && call.method === "GET" && call.url.endsWith("/releases/tags/v1.0.2")
      );
      expect(refGetAfter).toBe(true);
      expect(releaseGetAfter).toBe(true);
    };
    // The plan slot is occupied by another SHA's Git tag.
    await withGateRepo(async (dir, { baseline, target }) => {
      const gh = fakeGitHub({
        refs: { "v1.0.1": { sha: baseline, type: "commit" } },
        ghcr: exactV102,
      });
      const result = await runPublishGitHub({
        ...gateOpts(dir, target, gh.fetchImpl),
        expectedVersion: "v1.0.2",
      });
      assertPublishesBoundAdvance(gh, result, target);
    });
    // The plan slot is occupied only by a conflicting GHCR image (no tag).
    await withGateRepo(async (dir, { target }) => {
      const gh = fakeGitHub({
        ghcr: {
          ...exactV102,
          "jumi-ai/jumi-reviewer@v1.0.1": manifestJson("other-reviewer"),
        },
      });
      const result = await runPublishGitHub({
        ...gateOpts(dir, target, gh.fetchImpl),
        expectedVersion: "v1.0.2",
      });
      assertPublishesBoundAdvance(gh, result, target);
    });
  });

  test("a workflow-touching explicit target fails without the skip/backfill path", async () => {
    await withGateRepo(async (dir, { workflowHead }) => {
      const gh = fakeGitHub();
      await expect(
        runPublishGitHub({ ...gateOpts(dir, workflowHead, gh.fetchImpl), expectedVersion: "v1.0.1" })
      ).rejects.toThrow(/refusing gate publication .*workflow-touching or non-releasable/);
      expect(gh.calls).toEqual([]);
    });
  });

  test("a draft Release behind a matching tag vetoes allocation before any write", async () => {
    await withGateRepo(async (dir, { target }) => {
      const gh = fakeGitHub({
        refs: { "v1.0.1": { sha: target, type: "commit" } },
        releases: { "v1.0.1": { tag_name: "v1.0.1", draft: true } },
      });
      await expect(
        runPublishGitHub({ ...gateOpts(dir, target, gh.fetchImpl), expectedVersion: "v1.0.1" })
      ).rejects.toThrow(/gate allocation veto .*recomputed allocation selects v1\.0\.2, not the bound version/);
      expect(gh.calls.some((call) => call.method === "POST")).toBe(false);
    });
  });

  test("publication without the gate-bound tuple is refused before any request", async () => {
    await withGateRepo(async (dir, { workflowHead }) => {
      const gh = fakeGitHub();
      await expect(runPublishGitHub(gateOpts(dir, workflowHead, gh.fetchImpl))).rejects.toThrow(
        /requires the gate-bound tuple/
      );
      expect(gh.calls).toEqual([]);
    });
  });

  test("publish-github CLI without flags refuses and the old publish command is gone", async () => {
    await withGateRepo(async (dir) => {
      const script = join(repoRoot, "scripts/opencode/src/release.ts");
      const env = {
        ...process.env,
        GITHUB_TOKEN: "t",
        GITHUB_REPOSITORY: "jumi-ai/jumi",
        GITHUB_API_URL: "https://api.github.com",
      };
      const noFlags = spawnSync("bun", [script, "publish-github"], { cwd: dir, encoding: "utf8", env });
      expect(noFlags.status).not.toBe(0);
      expect(`${noFlags.stdout}\n${noFlags.stderr}`).toContain(
        "publish-github --target-sha <sha> and --version <vX.Y.Z> must be passed together"
      );
      const legacy = spawnSync("bun", [script, "publish"], { cwd: dir, encoding: "utf8", env });
      expect(legacy.status).not.toBe(0);
      expect(`${legacy.stdout}\n${legacy.stderr}`).toContain("Unknown command: publish");
    });
  });

  test("explicit publication keeps the authorized override and rejects others before any call", async () => {
    await withGateRepo(async (dir, { target }) => {
      const allowed = fakeGitHub();
      const result = await runPublishGitHub({
        ...gateOpts(dir, target, allowed.fetchImpl),
        expectedVersion: "v1.0.1",
        override: { actor: "kirmanak", reason: "hotfix for the outage" },
      });
      expect(result.outcome).toBe("published");
      const created = allowed.calls.find((call) => call.method === "POST" && call.url.endsWith("/releases"));
      const notes = String((created?.body as { body?: string } | undefined)?.body ?? "");
      expect(notes.startsWith("Evals skipped by @kirmanak: hotfix for the outage\n\n## GitOps")).toBe(true);

      const denied = fakeGitHub();
      await expect(
        runPublishGitHub({
          ...gateOpts(dir, target, denied.fetchImpl),
          expectedVersion: "v1.0.1",
          override: { actor: "mallory", reason: "hotfix for the outage" },
        })
      ).rejects.toThrow(/eval skip/);
      expect(denied.calls).toEqual([]);
    });
  });

  test("CLI flags win over a differing GITHUB_SHA and an unpaired flag fails", async () => {
    await withGateRepo(async (dir, { target, workflowHead }) => {
      const script = join(repoRoot, "scripts/opencode/src/release.ts");
      const env = {
        ...process.env,
        GITHUB_TOKEN: "t",
        GITHUB_REPOSITORY: "jumi-ai/jumi",
        GITHUB_API_URL: "https://api.github.com",
        GITHUB_SHA: target,
      };
      const refused = spawnSync(
        "bun",
        [script, "publish-github", "--target-sha", workflowHead, "--version", "v1.0.1"],
        { cwd: dir, encoding: "utf8", env }
      );
      expect(refused.status).not.toBe(0);
      expect(`${refused.stdout}\n${refused.stderr}`).toContain("refusing gate publication");
      const unpaired = spawnSync("bun", [script, "publish-github", "--target-sha", target], {
        cwd: dir,
        encoding: "utf8",
        env: { ...env, GITHUB_SHA: workflowHead },
      });
      expect(unpaired.status).not.toBe(0);
      expect(`${unpaired.stdout}\n${unpaired.stderr}`).toContain(
        "publish-github --target-sha <sha> and --version <vX.Y.Z> must be passed together"
      );
    });
  });

  test("check-gate-target CLI validates the actual plan before any write", async () => {
    await withGateRepo(async (dir, { target, workflowHead }) => {
      const script = join(repoRoot, "scripts/opencode/src/release.ts");
      const env = {
        ...process.env,
        GITHUB_TOKEN: "t",
        GITHUB_REPOSITORY: "jumi-ai/jumi",
        GITHUB_API_URL: "https://api.github.com",
      };
      const run = (args: string[]) => spawnSync("bun", [script, ...args], { cwd: dir, encoding: "utf8", env });
      // The remote allocation half of check-gate-target (exact tuple pass,
      // substituted-version veto, hold) is exercised over a local fake
      // GitHub/GHCR server in release_allocation_check.test.ts; here the
      // local plan half fails closed before any remote call.
      const noDigests = run(["check-gate-target", "--target-sha", target, "--version", "v1.0.1"]);
      expect(noDigests.status).not.toBe(0);
      expect(`${noDigests.stdout}\n${noDigests.stderr}`).toContain("a supplied version alone confers no authority");
      const outsideRange = run(["check-gate-target", "--target-sha", target, "--version", "v2.0.0"]);
      expect(outsideRange.status).not.toBe(0);
      expect(`${outsideRange.stdout}\n${outsideRange.stderr}`).toContain("version mismatch for gate target");
      const workflow = run(["check-gate-target", "--target-sha", workflowHead, "--version", "v1.0.1"]);
      expect(workflow.status).not.toBe(0);
      expect(`${workflow.stdout}\n${workflow.stderr}`).toContain("refusing gate publication");
      const malformed = run(["check-gate-target", "--target-sha", target, "--version", "1.0.1"]);
      expect(malformed.status).not.toBe(0);
      expect(`${malformed.stdout}\n${malformed.stderr}`).toContain("is not a vX.Y.Z tag");
      const unpaired = run(["check-gate-target", "--target-sha", target]);
      expect(unpaired.status).not.toBe(0);
      expect(`${unpaired.stdout}\n${unpaired.stderr}`).toContain("are both required");
    });
  });

  test("readback rejects an absent tag, a tag on another SHA, and absent/draft/misnamed Releases", async () => {
    const base = { apiUrl: "https://api.github.com", token: "t", owner: "jumi-ai", repo: "jumi", version: "v1.0.1" };
    await expect(
      verifyPublishedGitHubRelease({ ...base, sha: "abc", fetchImpl: fakeGitHub().fetchImpl })
    ).rejects.toThrow(/publication readback failed: GitHub ref tags\/v1\.0\.1 → 404/);
    await expect(
      verifyPublishedGitHubRelease({
        ...base,
        sha: "abc",
        fetchImpl: fakeGitHub({ refs: { "v1.0.1": { sha: "other", type: "commit" } } }).fetchImpl,
      })
      // Non-40-hex forge/caller SHAs echo only as the fixed placeholder:
      // a markup-bearing object.sha must never ride the diagnostic.
    ).rejects.toThrow(
      /publication readback mismatch: tag v1\.0\.1 resolves to \(invalid\), expected gate target \(invalid\)/
    );
    await expect(
      verifyPublishedGitHubRelease({
        ...base,
        sha: "abc",
        fetchImpl: fakeGitHub({ refs: { "v1.0.1": { sha: "abc", type: "commit" } } }).fetchImpl,
      })
    ).rejects.toThrow(/publication readback failed: GitHub Release for tag v1\.0\.1 → 404/);
    await expect(
      verifyPublishedGitHubRelease({
        ...base,
        sha: "abc",
        fetchImpl: fakeGitHub({
          refs: { "v1.0.1": { sha: "abc", type: "commit" } },
          releases: { "v1.0.1": { tag_name: "v9.9.9", draft: false } },
        }).fetchImpl,
      })
    ).rejects.toThrow(/publication readback mismatch: GitHub Release tag_name v9\.9\.9 != v1\.0\.1/);
    const annotated = fakeGitHub({
      refs: { "v1.0.1": { sha: "tagobj1", type: "tag" } },
      tagObjects: { tagobj1: "abc" },
      releases: { "v1.0.1": { tag_name: "v1.0.1", draft: false } },
    });
    await expect(
      verifyPublishedGitHubRelease({ ...base, sha: "ABC", fetchImpl: annotated.fetchImpl })
    ).resolves.toEqual({ version: "v1.0.1", sha: "abc", tagName: "v1.0.1" });
  });

  test("hostile forge object SHAs never echo into readback or tag-object errors", async () => {
    const base = { apiUrl: "https://api.github.com", token: "t", owner: "jumi-ai", repo: "jumi", version: "v1.0.1" };
    const hostileSha = "<img src=x onerror=alert(1)>";
    // A commit ref carrying markup in object.sha: the mismatch error
    // carries only the validated placeholder, never the markup.
    const mismatch = await verifyPublishedGitHubRelease({
      ...base,
      sha: "abc",
      fetchImpl: fakeGitHub({ refs: { "v1.0.1": { sha: hostileSha, type: "commit" } } }).fetchImpl,
    }).catch((error: unknown) => error);
    expect(mismatch).toBeInstanceOf(Error);
    const mismatchMessage = mismatch instanceof Error ? mismatch.message : "";
    expect(mismatchMessage).toContain("resolves to (invalid)");
    expect(mismatchMessage).not.toContain("<img");
    expect(mismatchMessage).not.toContain("onerror");
    // An annotated ref whose tag object cannot be peeled (empty peeled
    // sha) or cannot be fetched (hostile refSha in the path): both
    // diagnostics echo only the placeholder, and the request path is
    // percent-encoded so traversal text cannot escape /git/tags/.
    const missingPeeled = fakeGitHub({
      refs: { "v1.0.1": { sha: hostileSha, type: "tag" } },
      tagObjects: { [hostileSha]: "" },
    });
    const peeledError = await verifyPublishedGitHubRelease({
      ...base,
      sha: "abc",
      fetchImpl: missingPeeled.fetchImpl,
    }).catch((error: unknown) => error);
    const peeledMessage = peeledError instanceof Error ? peeledError.message : "";
    expect(peeledMessage).not.toContain("<img");
    expect(peeledMessage).not.toContain("onerror");
    expect(peeledMessage).toContain("(invalid)");
  });
});

describe("parseSemVerTag", () => {
  test("accepts vX.Y.Z only", () => {
    expect(parseSemVerTag("v1.0.0")).toEqual({ major: 1, minor: 0, patch: 0 });
    expect(parseSemVerTag("v1.0.0-rc.1")).toBeNull();
    expect(parseSemVerTag("1.0.0")).toBeNull();
  });
});

describe("releasable-sha target walk", () => {
  const revParse = (dir: string, ref: string): string => {
    const result = spawnSync("git", ["rev-parse", ref], { cwd: dir, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git rev-parse ${ref} failed`);
    return String(result.stdout).trim();
  };

  async function seedTaggedRepo(dir: string): Promise<void> {
    await mkdir(join(dir, "deploy"), { recursive: true });
    await writeFile(join(dir, "deploy/contract.md"), BASE_CONTRACT);
    git(["add", "deploy/contract.md"], dir);
    git(["commit", "-m", "baseline"], dir);
    git(["tag", "-a", "v1.0.0", "-m", "v1.0.0"], dir);
  }

  async function codeCommit(dir: string, name: string): Promise<string> {
    await writeFile(join(dir, `${name}.txt`), `${name}\n`);
    git(["add", `${name}.txt`], dir);
    git(["commit", "-m", `code ${name}`], dir);
    return revParse(dir, "HEAD");
  }

  async function workflowCommit(dir: string, name: string): Promise<string> {
    await mkdir(join(dir, ".github/workflows"), { recursive: true });
    await writeFile(join(dir, ".github/workflows", `${name}.yml`), `name: ${name}\non: push\n`);
    git(["add", `.github/workflows/${name}.yml`], dir);
    git(["commit", "-m", `workflow ${name}`], dir);
    return revParse(dir, "HEAD");
  }

  async function workflowAndCodeCommit(dir: string, name: string): Promise<string> {
    await mkdir(join(dir, ".github/workflows"), { recursive: true });
    await writeFile(join(dir, ".github/workflows", `${name}.yml`), `name: ${name}\non: push\n`);
    await writeFile(join(dir, `${name}.txt`), `${name}\n`);
    git(["add", `.github/workflows/${name}.yml`, `${name}.txt`], dir);
    git(["commit", "-m", `workflow and code ${name}`], dir);
    return revParse(dir, "HEAD");
  }

  test("workflow-only HEAD over an untagged code commit targets the code commit", async () => {
    await withRepo(
      async (dir) => {
        await seedTaggedRepo(dir);
        await codeCommit(dir, "a");
        await workflowCommit(dir, "b");
      },
      async (dir) => {
        const head = revParse(dir, "HEAD");
        const code = revParse(dir, "HEAD~1");
        for (const target of [findReleasableSha(dir, "HEAD"), findReleasableSha(dir)]) {
          expect(target?.sha).toBe(code);
          expect(target?.alreadyReleased).toBe(false);
          expect(target?.version).toBe(computeReleaseForSha(dir, code)?.version);
          expect(target?.skipped.map((entry) => entry.sha)).toEqual([head]);
          expect(target?.skipped[0]?.kind).toBe("workflow-only");
          expect(target?.skipped[0]?.subject).toBe("workflow b");
        }
      }
    );
  });

  test("workflow-only HEAD over the tagged commit is already released", async () => {
    await withRepo(
      async (dir) => {
        await seedTaggedRepo(dir);
        await workflowCommit(dir, "b");
      },
      async (dir) => {
        const head = revParse(dir, "HEAD");
        const tagged = revParse(dir, "HEAD~1");
        const target = findReleasableSha(dir, "HEAD");
        expect(target?.sha).toBe(tagged);
        expect(target?.alreadyReleased).toBe(true);
        expect(target?.version).toBe("v1.0.0");
        expect(target?.skipped.map((entry) => entry.sha)).toEqual([head]);
        expect(target?.skipped[0]?.kind).toBe("workflow-only");
      }
    );
  });

  test("code commit at HEAD targets HEAD with nothing skipped", async () => {
    await withRepo(
      async (dir) => {
        await seedTaggedRepo(dir);
        await codeCommit(dir, "a");
      },
      async (dir) => {
        const head = revParse(dir, "HEAD");
        const target = findReleasableSha(dir, "HEAD");
        expect(target?.sha).toBe(head);
        expect(target?.alreadyReleased).toBe(false);
        expect(target?.version).toBe(computeReleaseForSha(dir, head)?.version);
        expect(target?.skipped).toEqual([]);
      }
    );
  });

  test("code, workflow, code, workflow targets the second code commit only", async () => {
    await withRepo(
      async (dir) => {
        await seedTaggedRepo(dir);
        await codeCommit(dir, "a");
        await workflowCommit(dir, "b");
        await codeCommit(dir, "c");
        await workflowCommit(dir, "d");
      },
      async (dir) => {
        const secondCode = revParse(dir, "HEAD~1");
        const head = revParse(dir, "HEAD");
        const target = findReleasableSha(dir, "HEAD");
        expect(target?.sha).toBe(secondCode);
        expect(target?.alreadyReleased).toBe(false);
        expect(target?.version).toBe(computeReleaseForSha(dir, secondCode)?.version);
        expect(target?.skipped.map((entry) => entry.sha)).toEqual([head]);
      }
    );
  });

  test("a workflow-and-code commit at HEAD is skipped and reported with that kind", async () => {
    await withRepo(
      async (dir) => {
        await seedTaggedRepo(dir);
        await codeCommit(dir, "a");
        await workflowAndCodeCommit(dir, "b");
      },
      async (dir) => {
        const code = revParse(dir, "HEAD~1");
        const head = revParse(dir, "HEAD");
        const target = findReleasableSha(dir, "HEAD");
        expect(target?.sha).toBe(code);
        expect(target?.alreadyReleased).toBe(false);
        expect(target?.skipped.map((entry) => entry.sha)).toEqual([head]);
        expect(target?.skipped[0]?.kind).toBe("workflow-and-code");
        expect(target?.skipped[0]?.subject).toBe("workflow and code b");
      }
    );
  });

  test("a releasable HEAD with a missing candidate stays inconclusive, never falls back", async () => {
    await withRepo(
      async (dir) => {
        await seedTaggedRepo(dir);
        await codeCommit(dir, "a");
        await codeCommit(dir, "b");
      },
      async (dir) => {
        const older = revParse(dir, "HEAD~1");
        const head = revParse(dir, "HEAD");
        const target = findReleasableSha(dir, "HEAD");
        // The walk stops at HEAD: it never falls back to the older commit.
        expect(target?.sha).toBe(head);
        expect(target?.sha).not.toBe(older);
        const checked = checkCandidates({
          headSha: target!.sha,
          expectedVersion: target!.version,
          reviewer: null,
          worker: { digest: "sha256:bbb", version: target!.version, revision: target!.sha },
        });
        expect(checked.ok).toBe(false);
        if (!checked.ok) expect(checked.reason).toBe("missing-candidate");
      }
    );
  });

  test("no tag and only workflow commits has no releasable commit", async () => {
    await withRepo(
      async (dir) => {
        await mkdir(join(dir, ".github/workflows"), { recursive: true });
        await writeFile(join(dir, ".github/workflows/ci.yml"), "name: ci\non: push\n");
        git(["add", ".github/workflows/ci.yml"], dir);
        git(["commit", "-m", "workflow only"], dir);
      },
      async (dir) => {
        expect(findReleasableSha(dir, "HEAD")).toBeNull();
      }
    );
  });

  test("releasable-sha CLI prints the target JSON and exits 2 with no target", async () => {
    const script = join(repoRoot, "scripts", "opencode", "src", "release.ts");
    await withRepo(
      async (dir) => {
        await seedTaggedRepo(dir);
        await codeCommit(dir, "a");
        await workflowCommit(dir, "b");
      },
      async (dir) => {
        const head = revParse(dir, "HEAD");
        const code = revParse(dir, "HEAD~1");
        const ok = spawnSync("bun", [script, "releasable-sha", "HEAD"], { cwd: dir, encoding: "utf8" });
        expect(ok.status).toBe(0);
        const parsed = JSON.parse(String(ok.stdout)) as {
          sha: string;
          version: string;
          alreadyReleased: boolean;
          skipped: Array<{ sha: string; subject: string; kind: string }>;
        };
        expect(parsed.sha).toBe(code);
        expect(parsed.alreadyReleased).toBe(false);
        expect(parsed.skipped.map((entry) => entry.sha)).toEqual([head]);
        const missing = spawnSync("bun", [script, "releasable-sha", "HEAD~100"], { cwd: dir, encoding: "utf8" });
        expect(missing.status).not.toBe(0);
      }
    );
    await withRepo(
      async (dir) => {
        await mkdir(join(dir, ".github/workflows"), { recursive: true });
        await writeFile(join(dir, ".github/workflows/ci.yml"), "name: ci\non: push\n");
        git(["add", ".github/workflows/ci.yml"], dir);
        git(["commit", "-m", "workflow only"], dir);
      },
      async (dir) => {
        const missing = spawnSync("bun", [script, "releasable-sha"], { cwd: dir, encoding: "utf8" });
        expect(missing.status).toBe(2);
        expect(String(missing.stderr)).toContain("missing-case");
        expect(String(missing.stdout).trim()).toBe("");
      }
    );
  });
});
