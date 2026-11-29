import type { PullFile, ReviewApi } from "./ports.ts";
import { DEFAULT_MAX_REVIEW_MD_BYTES, loadReviewMdSectionsFromBase, selectReviewMdSections } from "./review_md.ts";
import { runGit } from "./workspace.ts";

/**
 * Format the selected base-commit review rules as the trusted instructions
 * the Pi reviewer receives. The exact base SHA and the truncation flag stay
 * in the header so a long file's selected tail is still marked as cut to the
 * review budget.
 */
function formatPiReviewBaseInstructions(selection: { text: string; truncated: boolean }, baseSha: string): string {
  const suffix = selection.truncated
    ? " It was truncated to fit the review budget; check the change against the pasted rules."
    : "";
  return (
    `Repository review instructions (base commit ${baseSha}, truncated="${selection.truncated}"):${suffix}\n` +
    selection.text
  );
}

/**
 * Repo rules for the Pi reviewer, from the exact base commit the PR targets
 * (`pr.base.sha`), never the default branch, the branch tip, or the head.
 * The parent selects the repo-wide plus matching path sections within the
 * review budget, so a rule near the end of a long file still reaches the
 * reviewer when the selection fits. Missing, non-regular, unreadable, or an
 * invalid ref means no repo rules (never a fallback to another ref), even
 * when the head adds `REVIEW.md`.
 *
 * Reads through the checked-out workspace first (read-only git, worktree
 * and porcelain untouched), then through the forge at the same base SHA for
 * checkouts without git objects. Both paths keep the read/selection limits
 * and the truncation indication.
 */
export async function loadPiReviewBaseInstructions(opts: {
  cwd: string;
  baseSha: string;
  files: PullFile[];
  api: ReviewApi;
  owner: string;
  repo: string;
}): Promise<string | undefined> {
  try {
    const selection = await loadReviewMdSectionsFromBase({
      git: runGit,
      cwd: opts.cwd,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        LANG: process.env.LANG,
        LC_ALL: process.env.LC_ALL,
        GIT_TERMINAL_PROMPT: "0",
      },
      baseRef: opts.baseSha,
      files: opts.files,
      maxBytes: DEFAULT_MAX_REVIEW_MD_BYTES,
    });
    if (selection) return formatPiReviewBaseInstructions(selection, opts.baseSha);
  } catch {
    // A git read failure falls through to the same-SHA forge read below;
    // never to another ref.
  }
  try {
    if (!/^[0-9a-f]{7,40}$/i.test(opts.baseSha)) return undefined;
    const getFile = opts.api.getRepoFile;
    if (typeof getFile !== "function") return undefined;
    const file = await getFile.call(opts.api, opts.owner, opts.repo, "REVIEW.md", opts.baseSha);
    if (file.found !== true || typeof file.content !== "string" || !file.content.trim()) return undefined;
    let selection: ReturnType<typeof selectReviewMdSections>;
    try {
      selection = selectReviewMdSections(file.content, opts.files, DEFAULT_MAX_REVIEW_MD_BYTES);
    } catch {
      return undefined;
    }
    if (!selection.text) return undefined;
    return formatPiReviewBaseInstructions(selection, opts.baseSha);
  } catch {
    return undefined;
  }
}
