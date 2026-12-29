// Split from `pi_jobs.ts` to keep the file-size ratchet green: Pi prompt
// builders for reviews and workers live here.

import { buildPiWorkerTaskBlock } from "./pi_task_brief.ts";
import type { Pull } from "./ports.ts";
import { CI_RESULTS_GUIDANCE, formatCiResults, type PROpenedPromptOptions, REVIEW_RUBRIC } from "./prompt.ts";

/**
 * Pi-only grounding addition (jumi#1470): a live Pi reviewer explains the
 * basis of each bug/risk and does not object to explicitly requested
 * wording on preference alone. Deliberately outside the shared
 * `REVIEW_RUBRIC`, so legacy prompts and the comparison eval keep the
 * ordinary rubric; it rides every live Pi review prompt (first and
 * re-review, both forges) alongside that rubric.
 */
const PI_REVIEW_GROUNDING_GUIDANCE = `Ground each 🔴 bug or 🟡 risk in the finding itself: name what the change violates or puts at risk — the applicable requirement, invariant, required test, or repository review rule — or describe a concrete adverse outcome reachable through an actual caller. Keep the real-trigger rule above: name the source in this deployment that produces the failing input or state and why it can occur, in the existing finding format and typed proof fields.
Do not raise an objection based solely on a preference, or on ambiguity in wording or behavior, when the change implements that wording or behavior as explicitly requested in the available task context (PR title, PR body, or supplied working-issue scope). Assess other uses of the same change independently, including correctness, security, rollout, and data-loss risks through other callers, and follow each applicable repository review rule at its stated evidence threshold, including an upstream-cited security-boundary doubt on a covered dependency update.
Check each supplied, PR-verifiable acceptance item against the whole PR: a demonstrably missing required test still warrants an ordinary 🟡 quoting that item and explaining the omission, subject to the existing explicit-deferral and maintainer-only exceptions. When progress needs a genuine maintainer decision, present the options through the existing question tool with needs_maintainer: true.
Apply this with whatever context is available. Missing PR body, unavailable working-issue scope, or absent base rules create no new error, retry, or inferred requirement; independently reachable defects can still qualify.`;

const PI_REVIEW_RECENT_CHANGES_GUIDANCE = `First look at the diff summary of the whole pull request against its target in the checkout, then use the recent changes and earlier findings to decide where to look closely. Assess the entire pull request and its acceptance items before giving a verdict. Report real defects in earlier changes of the pull request under the same severity and proof rules; leave out existing behaviour the pull request does not change. Failures it exposes or makes worse, and unmet acceptance items, are still reported. Check a change against the pull request's own diff before attributing it to the pull request, especially after a base merge.`;

export function piReviewPrompt(
  pr: Pull,
  headSha: string,
  files: readonly { filename: string }[],
  noCiNote?: string,
  ciResults?: PROpenedPromptOptions["ciResults"],
  recentChangesSummary?: string
): string {
  const names = files.map((file) => file.filename).slice(0, 200);
  // The checks the job already inspected on this head, in the same
  // `<ci_results>` block (escaping, ordering, caps, `required="false"`)
  // the legacy reviewer receives. No checks render no block; the no-CI
  // note above covers that case. Job logs never enter this prompt.
  const ciBlock = ciResults ? formatCiResults(ciResults.headSha, ciResults.checks, ciResults.pendingOptional) : "";
  const recentBlock = recentChangesSummary
    ? `\nRecent changes since the last Jumi review (optional hint; it may be incomplete and after a base merge may include base-branch edits):\n${recentChangesSummary}\n${PI_REVIEW_RECENT_CHANGES_GUIDANCE}\n`
    : "";
  return (
    `Review pull request #${pr.number} "${pr.title}" at head ${headSha}.\n` +
    `Base: ${pr.base.ref}, head branch: ${pr.head.ref}.\n` +
    `PR body:\n${(pr.body ?? "").slice(0, 4000)}\n` +
    `Changed files (${names.length}):\n${names.join("\n")}\n` +
    `The checkout holds the whole pull request against its target: start from the diff summary of the whole pull request against its target in the checkout (for example \`git diff --stat jumi/target...HEAD\`), and assess the entire pull request and its acceptance items before giving a verdict.\n` +
    (noCiNote ? `${noCiNote}\n` : "") +
    (ciBlock ? `${ciBlock}\n${CI_RESULTS_GUIDANCE}\n` : "") +
    recentBlock +
    `Record one finding per issue through jumi_add_finding (path must be a changed file, line in the diff hunks) ` +
    `and exactly one verdict through jumi_set_verdict. Do not write files to record the verdict.\n` +
    `<review-rubric>\n${REVIEW_RUBRIC}\n</review-rubric>\n` +
    `<pi-review-grounding>\n${PI_REVIEW_GROUNDING_GUIDANCE}\n</pi-review-grounding>`
  );
}

/**
 * Before-finish check against the actual task (jumi#1466). Part of the
 * first Pi worker prompt for implement jobs and follow-up runs admitted
 * with feedback work, even when no base review rules are supplied; the
 * feedback-specific rerun sentence joins only admitted feedback
 * follow-up, including the sibling-case check for a finding fixed in
 * code (jumi#1493). CI-only follow-up, conflict resolution, merge-only
 * refresh and parent verify-repair turns get none of it. The PR-body
 * sentence asks for a brief self-report of locally run checks and
 * leaves the parent-owned `Verify:` receipt to the parent.
 */
const PI_WORKER_TASK_CHECK =
  "Before finishing, match each locally checkable requirement in the full staged task and supplied feedback to evidence in the resulting tree. Trace the changed behavior through its real caller and check one relevant failure or competing case. Confirm that named tests exercise the requested path and that docs match any changed contract. Fix in-scope omissions.";
const PI_WORKER_FEEDBACK_FOLLOWUP_CHECK =
  "On feedback follow-up, make the smallest complete fix that preserves agreed behavior. After editing, recheck each supplied finding and rerun the affected acceptance and regression cases that can run locally. When fixing a supplied finding in code — a finding you decline or only answer needs no extra check — check directly similar branches and callers in the behavior this pull request adds or changes, including the fix being made now. Fix a reachable case of the same mistake in this round as part of the smallest complete fix; required tests, docs and parity still apply. Do not search the whole repository or add speculative hardening or unrelated repairs; a defect this pull request does not affect stays out even in a touched file, and if scope or reachability cannot be established, leave that candidate alone.";
const PI_WORKER_PR_BODY_CHECK_NOTE =
  "When writing PR prose via `jumi_set_pr_body`, briefly report the checks you ran, their results and any gaps. If nothing ran, say so. Leave the `Verify:` receipt to the parent.";

function piWorkerTaskCheckBlock(kind: "implement" | "follow-up" | "conflict", hasFeedbackWork: boolean): string {
  if (kind === "implement") return `${PI_WORKER_TASK_CHECK} ${PI_WORKER_PR_BODY_CHECK_NOTE}\n`;
  if (kind === "follow-up" && hasFeedbackWork)
    return `${PI_WORKER_TASK_CHECK} ${PI_WORKER_FEEDBACK_FOLLOWUP_CHECK} ${PI_WORKER_PR_BODY_CHECK_NOTE}\n`;
  return "";
}

export function piWorkerPrompt(
  kind: "implement" | "follow-up" | "conflict",
  opts: {
    owner: string;
    repo: string;
    issueNumber: number;
    prNumber?: number;
    headSha?: string;
    title?: string;
    body?: string;
  },
  feedbackMarkdown?: string,
  taskFile?: string | null,
  taskCheckOpts?: { hasFeedbackWork?: boolean }
): string {
  const header = `Repository ${opts.owner}/${opts.repo}, issue #${opts.issueNumber}.`;
  const task = buildPiWorkerTaskBlock(kind, opts, taskFile ?? null);
  const taskCheck = piWorkerTaskCheckBlock(kind, taskCheckOpts?.hasFeedbackWork === true);
  if (kind === "implement") {
    return (
      `${header} Implement the change described below in the worktree. ` +
      `Make the code change with the edit/write tools and verify it by running the repo's tests through bash. ` +
      `Do not commit, push, or open pulls; the parent owns releases. ` +
      `Record results only through the jumi_* tools.\n${taskCheck}${task}`
    );
  }
  if (kind === "follow-up") {
    const pr =
      opts.prNumber !== undefined ? ` Pull request #${opts.prNumber} at head ${opts.headSha ?? "unknown"}.` : "";
    const feedback =
      feedbackMarkdown && feedbackMarkdown.trim()
        ? `\nFeedback (same snapshot the legacy path stages in JUMI_FEEDBACK.md and JUMI_CI.md, already bounded):\n${feedbackMarkdown.slice(0, 24000)}\n`
        : `\nNo review comments staged (JUMI_FEEDBACK.md holds the full snapshot when present).\n`;
    return (
      `${header}${pr} Address the follow-up feedback below in the worktree. ` +
      `Do not commit, push, or open pulls; the parent owns releases. ` +
      `Use jumi_no_changes when the tree stays clean. When a failing check cannot be fixed in this repo without narrowing the PR, leave the tree unchanged and call jumi_escalate: copy the exact check name from its heading in the CI section, not a step or a log line. Some failures shown there are already handled, so the section is a guide to spelling, not the list of accepted names. Put details such as the failing step in reason with evidence and maintainer options, and call jumi_set_pr_body.\n${task}${feedback}${taskCheck}` +
      `JUMI_FEEDBACK.md in the worktree holds the same feedback when present; JUMI_CI.md holds the same failing-check log tail when CI is red; read them before editing.`
    );
  }
  const pr = opts.prNumber !== undefined ? ` Pull request #${opts.prNumber}.` : "";
  return (
    `${header}${pr} Resolve the merge conflict in the worktree. ` +
    `Do not commit, push, or open pulls; the parent owns releases.\n${task}`
  );
}
