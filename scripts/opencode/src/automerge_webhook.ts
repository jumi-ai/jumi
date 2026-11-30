import { handleAutomergeLabelChange } from "./automerge.ts";
import { automergeCauseId, requestAutomergeAdmission, settleAutomergeAdmission } from "./automerge_admission.ts";
import type { AutomergeApi } from "./automerge_decision.ts";
import type { AutomergeReconcileStore } from "./automerge_reconcile.ts";
import { isJumiPrIdentity } from "./gitea_issues.ts";
import { fallbackPolicyDeployment, resolveRepoPolicy } from "./repo_policy.ts";
import { DEFAULT_AUTOMERGE_LABEL, DEFAULT_NO_AUTOMERGE_LABEL } from "./repo_settings.ts";
import { loginEquals } from "./util/login.ts";
import { assertRepositoryPolicy, type WebhookPolicy } from "./webhook.ts";

export type AutomergeWebhookPolicy = WebhookPolicy & {
  botUsername: string;
  automergeRepos?: readonly string[];
  automergeEnabled?: boolean;
  trustedSenderLogins?: readonly string[];
  forgeKind?: string;
};

type AutomergeWebhookApi = Pick<AutomergeApi, "getRepo"> & Partial<Omit<AutomergeApi, "getRepo">>;

interface ParsedLabelEvent {
  owner: string;
  repo: string;
  number: number;
  action: string;
  labelName: string;
  senderLogin?: string;
  baseBranch?: string;
  htmlUrl?: string;
  cloneUrl?: string;
  /** Gitea `label_updated`/`label_cleared`: no single label, re-read PR labels. */
  giteaResync?: boolean;
}

/**
 * Best-effort parse of a Gitea or GitHub label webhook. GitHub sends
 * `labeled` / `unlabeled` with a single `label.name`. Gitea sends
 * `pull_request_label` / `issue_label` with `label_updated` /
 * `label_cleared` and the full `pull_request.labels` list (no single
 * `label`). Supports `issue` (with or without `pull_request`) and
 * `pull_request` payloads. Returns undefined when the body is not a label
 * event.
 */
export function parseAutomergeLabelEvent(rawBody: Uint8Array): ParsedLabelEvent | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  const action = typeof record.action === "string" ? (record.action as string) : "";
  const isGithubAction = action === "labeled" || action === "unlabeled";
  const isGiteaAction = action === "label_updated" || action === "label_cleared";
  if (!isGithubAction && !isGiteaAction) return undefined;
  const repository = record.repository as
    | { full_name?: string; default_branch?: string; html_url?: string; clone_url?: string }
    | undefined;
  const fullName = typeof repository?.full_name === "string" ? repository.full_name : "";
  const [owner, repo] = fullName.split("/");
  if (!owner || !repo) return undefined;
  const sender = record.sender as { login?: string } | undefined;
  const htmlUrl = typeof repository?.html_url === "string" ? repository.html_url : undefined;
  const cloneUrl = typeof repository?.clone_url === "string" ? repository.clone_url : undefined;
  const baseBranch = typeof repository?.default_branch === "string" ? repository.default_branch : undefined;
  const extras = {
    ...(htmlUrl ? { htmlUrl } : {}),
    ...(cloneUrl ? { cloneUrl } : {}),
  };
  // Gitea `pull_request_label` / `issue_label`: full label list in the
  // payload, no single `label`. Re-read the PR's current labels downstream.
  if (isGiteaAction) {
    const pr = record.pull_request as { number?: number } | undefined;
    if (typeof pr?.number === "number") {
      return {
        owner,
        repo,
        number: pr.number,
        action,
        labelName: "",
        senderLogin: sender?.login,
        baseBranch,
        ...extras,
        giteaResync: true,
      };
    }
    const issue = record.issue as { number?: number; pull_request?: unknown; is_pull?: boolean } | undefined;
    if (typeof issue?.number === "number") {
      const isPr = issue.pull_request != null || issue.is_pull === true;
      if (!isPr) return undefined;
      return {
        owner,
        repo,
        number: issue.number,
        action,
        labelName: "",
        senderLogin: sender?.login,
        baseBranch,
        ...extras,
        giteaResync: true,
      };
    }
    return undefined;
  }
  const label = record.label as { name?: string } | string | undefined;
  const labelName = typeof label === "string" ? label : (label?.name ?? "");
  if (!labelName.trim()) return undefined;
  // PR number: prefer pull_request.number, else issue.number when it is a PR.
  const pr = record.pull_request as { number?: number } | undefined;
  if (typeof pr?.number === "number") {
    return {
      owner,
      repo,
      number: pr.number,
      action,
      labelName,
      senderLogin: sender?.login,
      baseBranch,
      ...extras,
    };
  }
  const issue = record.issue as { number?: number; pull_request?: unknown; is_pull?: boolean } | undefined;
  if (typeof issue?.number === "number") {
    const isPr = issue.pull_request != null || issue.is_pull === true;
    if (!isPr) return undefined;
    return {
      owner,
      repo,
      number: issue.number,
      action,
      labelName,
      senderLogin: sender?.login,
      baseBranch,
      ...extras,
    };
  }
  return undefined;
}

/**
 * Handle a label webhook for per-PR auto-merge override labels. Returns a
 * short reason when handled (scheduled/cancelled/none/bot/skip), or undefined
 * when the event is not an automerge label on a Jumi PR (caller falls through
 * to existing pickup logic).
 *
 * Only PRs Jumi opened are handled; takeovers and handoffs are left alone.
 * The bot's own copy event is ignored.
 */
export async function tryHandleAutomergeLabelEvent(opts: {
  rawBody: Uint8Array;
  policy: AutomergeWebhookPolicy;
  api?: AutomergeWebhookApi;
  log?: (message: string) => void;
  /**
   * Durable admission store (issue #839). Absent preserves today's inline
   * behavior exactly. When wired, a cancellation-verification obligation is
   * requested before any forge attempt or read, cancels run deferred in the
   * leased drainer, and only a decisive fresh non-cancel outcome settles.
   */
  automergeReconcile?: AutomergeReconcileStore;
  strictRefreshSlots?: import("./automerge_review_last.ts").ReviewLastSlotStore;
  /** Stable cause identity (the original forge delivery header when known). */
  causeId?: string;
}): Promise<{ handled: true; reason: string } | { handled: false }> {
  const log = opts.log ?? (() => undefined);
  const parsed = parseAutomergeLabelEvent(opts.rawBody);
  if (!parsed) return { handled: false };
  const policy = opts.policy;
  try {
    assertRepositoryPolicy(
      {
        full_name: `${parsed.owner}/${parsed.repo}`,
        ...(parsed.htmlUrl ? { html_url: parsed.htmlUrl } : {}),
        ...(parsed.cloneUrl ? { clone_url: parsed.cloneUrl } : {}),
      } as never,
      policy
    );
  } catch {
    return { handled: false };
  }
  if (loginEquals(parsed.senderLogin, policy.botUsername)) {
    log(`automerge label event ignored (sender is bot) for ${parsed.owner}/${parsed.repo}#${parsed.number}`);
    return { handled: true, reason: "sender is bot" };
  }
  // Durable admission: surviving candidates request a cancellation-verification
  // obligation before any forge attempt or read; the write settles inline
  // only on a decisive fresh non-cancel outcome.
  const automergeReconcile = opts.automergeReconcile;
  let admissionGeneration: number | undefined;
  if (automergeReconcile) {
    const admission = await requestAutomergeAdmission({
      store: automergeReconcile,
      owner: parsed.owner,
      repo: parsed.repo,
      prNumber: parsed.number,
      causeId: opts.causeId ?? automergeCauseId(opts.rawBody, policy.forgeKind ?? "gitea", null),
      action: parsed.action,
      log,
    });
    if (admission.status === "duplicate") return { handled: true, reason: admission.reason };
    admissionGeneration = admission.generation;
  }
  const api = opts.api;
  if (!api || typeof api.getPR !== "function" || typeof api.getRepo !== "function") return { handled: false };
  let pr: {
    user?: { login?: string } | null | undefined;
    head?: { ref?: string } | null | undefined;
    base?: { ref?: string } | null | undefined;
    merged?: boolean;
    state?: string;
    title?: string;
    body?: string;
  } & { number: number };
  try {
    pr = (await api.getPR(parsed.owner, parsed.repo, parsed.number)) as typeof pr;
  } catch {
    return { handled: false };
  }
  if (pr.merged || pr.state !== "open") return { handled: false };
  if (
    !isJumiPrIdentity(
      { user: pr.user ?? undefined, head: pr.head ?? undefined } as {
        user?: { login?: string };
        head?: { ref?: string };
      },
      policy.botUsername
    )
  ) {
    return { handled: false };
  }
  // Resolve the settings ref (default branch). Required-check validation
  // always uses the PR's actual base branch downstream, never this ref.
  let baseBranch = parsed.baseBranch?.trim() ? parsed.baseBranch : "";
  if (!baseBranch) {
    try {
      const info = await api.getRepo(parsed.owner, parsed.repo);
      baseBranch = typeof info.default_branch === "string" && info.default_branch ? info.default_branch : "main";
    } catch {
      return { handled: false };
    }
  }
  // Load label names to decide whether this event is even about auto-merge.
  // Invalid/unreadable files fall back to defaults for the match; the change
  // handler below posts the invalid note when it applies.
  let automergeLabel = DEFAULT_AUTOMERGE_LABEL;
  let noAutomergeLabel = DEFAULT_NO_AUTOMERGE_LABEL;
  try {
    const repoPolicy = await resolveRepoPolicy(
      { api, owner: parsed.owner, repo: parsed.repo, ref: baseBranch },
      fallbackPolicyDeployment({ trustedSenderLogins: policy.trustedSenderLogins }),
      { onUnreadable: "fallback" }
    );
    if (repoPolicy.status === "ok") {
      automergeLabel = repoPolicy.automergeLabel;
      noAutomergeLabel = repoPolicy.noAutomergeLabel;
    } else if (repoPolicy.status === "invalid") {
      // Still handle: the change handler posts the invalid note.
    }
  } catch {
    // Fall back to defaults for the match.
  }
  // Gitea carries no single label: the full list lives on the PR. Re-read
  // the PR's current labels via handleAutomergeLabelChange and run the same
  // schedule/cancel decision (automerge present → schedule with the timeline
  // labeller check, no-automerge present or automerge removed → cancel).
  if (!parsed.giteaResync) {
    const needle = parsed.labelName.trim().toLowerCase();
    if (needle !== automergeLabel.toLowerCase() && needle !== noAutomergeLabel.toLowerCase()) {
      return { handled: false };
    }
  } else {
    log(`automerge label ${parsed.action} for ${parsed.owner}/${parsed.repo}#${parsed.number}: re-reading PR labels`);
  }
  const { extractWorkingIssueNumber } = await import("./gitea_issues.ts");
  const issueNumber = extractWorkingIssueNumber({
    title: (pr as { title?: string }).title ?? "",
    body: (pr as { body?: string }).body ?? "",
    head: pr.head as { ref?: string },
  });
  const result = await handleAutomergeLabelChange({
    api,
    forgeKind: (policy.forgeKind as "gitea" | "github") ?? "gitea",
    owner: parsed.owner,
    repo: parsed.repo,
    prNumber: parsed.number,
    baseBranch,
    automergeRepos: policy.automergeRepos,
    automergeEnabled: policy.automergeEnabled,
    trustedSenderLogins: policy.trustedSenderLogins,
    botUsername: policy.botUsername,
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...(admissionGeneration !== undefined ? { deferCancel: true } : {}),
    strictRefreshSlots: opts.strictRefreshSlots,
    log,
  });
  if (admissionGeneration !== undefined && automergeReconcile) {
    await settleAutomergeAdmission({
      store: automergeReconcile,
      owner: parsed.owner,
      repo: parsed.repo,
      prNumber: parsed.number,
      generation: admissionGeneration,
      action: result.action,
      log,
    });
  }
  return { handled: true, reason: `automerge label ${parsed.action}: ${result.action}` };
}
