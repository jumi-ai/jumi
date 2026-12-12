// Split from `pi_jobs.ts` to keep the file-size ratchet green: Pi prompt
// builders for reviews and workers live here.

import { buildPiWorkerTaskBlock } from "./pi_task_brief.ts";
import type { Pull } from "./ports.ts";
import { REVIEW_RUBRIC } from "./prompt.ts";

export function piReviewPrompt(
  pr: Pull,
  headSha: string,
  files: readonly { filename: string }[],
  noCiNote?: string
): string {
  const names = files.map((file) => file.filename).slice(0, 200);
  return (
    `Review pull request #${pr.number} "${pr.title}" at head ${headSha}.\n` +
    `Base: ${pr.base.ref}, head branch: ${pr.head.ref}.\n` +
    `PR body:\n${(pr.body ?? "").slice(0, 4000)}\n` +
    `Changed files (${names.length}):\n${names.join("\n")}\n` +
    (noCiNote ? `${noCiNote}\n` : "") +
    `Record one finding per issue through jumi_add_finding (path must be a changed file, line in the diff hunks) ` +
    `and exactly one verdict through jumi_set_verdict. Do not write files to record the verdict.\n` +
    `<review-rubric>\n${REVIEW_RUBRIC}\n</review-rubric>`
  );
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
  taskFile?: string | null
): string {
  const header = `Repository ${opts.owner}/${opts.repo}, issue #${opts.issueNumber}.`;
  const task = buildPiWorkerTaskBlock(kind, opts, taskFile ?? null);
  if (kind === "implement") {
    return (
      `${header} Implement the change described below in the worktree. ` +
      `Make the code change with the edit/write tools and verify it by running the repo's tests through bash. ` +
      `Do not commit, push, or open pulls; the parent owns releases. ` +
      `Record results only through the jumi_* tools.\n${task}`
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
      `Use jumi_no_changes when the tree stays clean. When a failing check cannot be fixed in this repo without narrowing the PR, leave the tree unchanged and call jumi_escalate with the check and a reason citing evidence and maintainer options, plus jumi_set_pr_body.\n${task}${feedback}` +
      `JUMI_FEEDBACK.md in the worktree holds the same feedback when present; JUMI_CI.md holds the same failing-check log tail when CI is red; read them before editing.`
    );
  }
  const pr = opts.prNumber !== undefined ? ` Pull request #${opts.prNumber}.` : "";
  return (
    `${header}${pr} Resolve the merge conflict in the worktree. ` +
    `Do not commit, push, or open pulls; the parent owns releases.\n${task}`
  );
}
