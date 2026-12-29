import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { type AttachmentDownloadOptions, usableListedFetchUrl } from "./attachment_download.ts";
import { isAttachmentByteBudgetError } from "./attachment_transfer.ts";
import { ATTACHMENTS_DIR } from "./engine_scratch.ts";
import { errorMessage, isEnoent } from "./util/error.ts";

export { ATTACHMENTS_DIR };
export const ATTACHMENTS_MANIFEST = "JUMI_ATTACHMENTS.md";
const ATTACHMENTS_EXCLUDE = `${ATTACHMENTS_DIR}/`;

/** Caps keep one issue from exhausting the worktree or the child context. */
const MAX_ATTACHMENT_FILES = 10;
const MAX_ATTACHMENT_BYTES_PER_FILE = 2 * 1024 * 1024;
const MAX_ATTACHMENT_TOTAL_BYTES = 5 * 1024 * 1024;

interface ForgeAttachment {
  id?: number;
  uuid?: string;
  name: string;
  size: number;
  browser_download_url: string;
}

export interface AttachmentRecord {
  name: string;
  size: number;
  sha256?: string;
  url: string;
  staged: boolean;
  reason?: string;
  source?: string;
}

export interface AttachmentApi {
  /** Successful listing is evidence only for the exact `browser_download_url` values returned; missing, empty or failed lists grant no authority. GitHub returns `[]`. */
  listIssueAttachments?(owner: string, repo: string, index: number): Promise<ForgeAttachment[]>;
  /** Comment attachment listing; same listed-asset evidence rules as issue assets. */
  listIssueCommentAttachments?(owner: string, repo: string, commentId: number): Promise<ForgeAttachment[]>;
  /** Defaults to anonymous; pass `{ listed: true }` only for an exact fetch URL from a successful listing for this work. Gitea checks the configured origin; GitHub ignores it. */
  downloadAttachmentBytes?(url: string, maxBytes?: number, options?: AttachmentDownloadOptions): Promise<Uint8Array>;
  listIssueComments?(owner: string, repo: string, index: number): Promise<Array<{ id: number; body: string }>>;
}

function sanitizeBase(name: string): string {
  const base = name.split(/[\\/]/).pop()?.trim() ?? "";
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 128);
  const trimmed = cleaned.replace(/^[._]+/, "").replace(/[. ]+$/, "");
  return trimmed || "attachment";
}

export function sanitizeAttachmentName(raw: string, used: Set<string>): string {
  const name = sanitizeBase(raw);
  if (!used.has(name)) {
    used.add(name);
    return name;
  }
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${stem}-${i}${ext}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  const fallback = `attachment-${used.size + 1}`;
  used.add(fallback);
  return fallback;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n)) return "unknown bytes";
  return `${n} bytes`;
}

/**
 * Extract body links (GitHub user-attachments and `/attachments/` URLs) for
 * anonymous download. Limitation: body-only links are never listed-asset
 * evidence, even on the forge origin, so a private one fails to stage; with
 * no download API they stay NOT STAGED as `github user-attachments not supported`.
 */
export function extractBodyAttachmentUrls(bodies: readonly (string | null | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const patterns = [
    /https?:\/\/[^\s)"'\]]*user-attachments[^\s)"'\]]*/g,
    /https?:\/\/[^\s)"'\]]*\/attachments\/[^\s)"'\]]*/g,
  ];
  for (const body of bodies) {
    if (!body) continue;
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      for (const match of body.matchAll(pattern)) {
        const url = match[0].replace(/[.,;]+$/, "");
        if (url && !seen.has(url)) {
          seen.add(url);
          out.push(url);
        }
      }
    }
  }
  return out;
}

function pickBodyUrl(bodies: readonly (string | null | undefined)[], fallback: string, keys: string[]): string {
  for (const body of bodies) {
    if (!body) continue;
    if (fallback && body.includes(fallback)) return fallback;
    for (const key of keys) {
      if (!key) continue;
      const at = body.indexOf(key);
      if (at < 0) continue;
      const urlMatch = /https?:\/\/[^\s)"'\]]+/.exec(body.slice(Math.max(0, at - 200), at + 300));
      if (urlMatch) return urlMatch[0];
    }
  }
  return fallback;
}

export function buildAttachmentsMarkdown(records: AttachmentRecord[], sources: string[]): string {
  const lines: string[] = [];
  lines.push("# Issue attachments");
  lines.push("");
  lines.push("Staged by the parent before the run. Files live under `.jumi-attachments/` (ignored, never committed).");
  lines.push("A task that needs to vendor a file copies it out explicitly.");
  if (sources.length > 0) lines.push(`Sources: ${sources.join(", ")}`);
  lines.push("");
  if (records.length === 0) {
    lines.push("No attachments.");
    lines.push("");
    return `${lines.join("\n")}`;
  }
  for (const record of records) {
    if (record.staged) {
      lines.push(
        `- ${record.name} — ${formatBytes(record.size)}${record.sha256 ? `, sha256:${record.sha256}` : ""} — ${record.url} → \`.jumi-attachments/${record.name}\``
      );
    } else {
      lines.push(`- ${record.name} — NOT STAGED: ${record.reason ?? "not staged"} — ${record.url}`);
    }
  }
  lines.push("");
  return `${lines.join("\n")}`;
}

async function attachmentsExcludePath(worktree: string): Promise<string | undefined> {
  const dotGit = join(worktree, ".git");
  try {
    const { lstat } = await import("node:fs/promises");
    const info = await lstat(dotGit).catch(() => undefined);
    if (!info) return undefined;
    if (info.isDirectory()) return join(dotGit, "info", "exclude");
    if (!info.isFile()) return undefined;
    const text = await readFile(dotGit, "utf8").catch(() => "");
    const gitdirRel = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
    if (!gitdirRel) return undefined;
    const gitdir = resolve(worktree, gitdirRel);
    let common = gitdir;
    const commondir = (await readFile(join(gitdir, "commondir"), "utf8").catch(() => "")).trim();
    if (commondir) common = resolve(gitdir, commondir);
    return join(common, "info", "exclude");
  } catch {
    return undefined;
  }
}

function excludeListsAttachments(text: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    return (
      trimmed === ATTACHMENTS_DIR ||
      trimmed === ATTACHMENTS_EXCLUDE ||
      trimmed === `/${ATTACHMENTS_DIR}` ||
      trimmed === `/${ATTACHMENTS_EXCLUDE}`
    );
  });
}

async function ensureAttachmentsIgnored(worktree: string): Promise<boolean> {
  const excludePath = await attachmentsExcludePath(worktree);
  if (!excludePath) return false;
  await mkdir(dirname(excludePath), { recursive: true });
  let existing = "";
  try {
    existing = await readFile(excludePath, "utf8");
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  if (excludeListsAttachments(existing)) return true;
  const prefix = existing.length === 0 || existing.endsWith("\n") ? existing : `${existing}\n`;
  await writeFile(excludePath, `${prefix}${ATTACHMENTS_EXCLUDE}\n`);
  return true;
}

export interface StageAttachmentsOptions {
  api: AttachmentApi;
  owner: string;
  repo: string;
  /** Issue index first, then PR index for follow-ups. Duplicates are merged by uuid/url. */
  indexes: number[];
  bodies?: readonly (string | null | undefined)[];
  worktree: string;
  log?: (message: string) => void;
  maxFiles?: number;
  maxBytesPerFile?: number;
  maxTotalBytes?: number;
}

export interface StageAttachmentsResult {
  records: AttachmentRecord[];
  /** Manifest markdown, or undefined when there was nothing to report. */
  manifest?: string;
  stagedCount: number;
}

async function listAllForgeAttachments(
  api: AttachmentApi,
  owner: string,
  repo: string,
  indexes: number[],
  log?: (message: string) => void
): Promise<ForgeAttachment[]> {
  const out: ForgeAttachment[] = [];
  const seen = new Set<string>();
  const push = (attachment: ForgeAttachment) => {
    if (!attachment || typeof attachment !== "object") return;
    const key = attachment.uuid || `${attachment.id ?? ""}:${attachment.browser_download_url}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(attachment);
  };
  for (const index of indexes) {
    if (typeof api.listIssueAttachments === "function") {
      try {
        const listed = await api.listIssueAttachments(owner, repo, index);
        for (const attachment of listed ?? []) push(attachment);
      } catch (err) {
        log?.(`attachments: list ${owner}/${repo}#${index} failed: ${errorMessage(err)}`);
      }
    }
    if (typeof api.listIssueComments !== "function" || typeof api.listIssueCommentAttachments !== "function") {
      continue;
    }
    try {
      const comments = await api.listIssueComments(owner, repo, index);
      for (const comment of comments ?? []) {
        if (typeof comment?.id !== "number") continue;
        try {
          const assets = await api.listIssueCommentAttachments(owner, repo, comment.id);
          for (const attachment of assets ?? []) push(attachment);
        } catch {}
      }
    } catch {}
  }
  return out;
}

/**
 * Stage issue/PR attachments for the work being staged. Downloads default
 * anonymous, so a body-only URL never gets authorization even on the forge
 * origin; a private one stays `NOT STAGED: download failed`. On Gitea the
 * listed-asset decision comes fresh from successful issue/comment listings
 * for these indexes and applies only to that asset's exact usable
 * `browser_download_url` on the configured origin (scheme, host, effective
 * port); body display URLs stay separate. GitHub downloads anonymously.
 */
export async function stageIssueAttachments(opts: StageAttachmentsOptions): Promise<StageAttachmentsResult> {
  const log = opts.log ?? (() => undefined);
  const maxFiles = opts.maxFiles ?? MAX_ATTACHMENT_FILES;
  const maxPerFile = opts.maxBytesPerFile ?? MAX_ATTACHMENT_BYTES_PER_FILE;
  const maxTotal = opts.maxTotalBytes ?? MAX_ATTACHMENT_TOTAL_BYTES;
  const bodies = opts.bodies ?? [];
  const dir = join(opts.worktree, ATTACHMENTS_DIR);
  const manifestPath = join(opts.worktree, ATTACHMENTS_MANIFEST);
  // Clear any pre-existing stage so a re-stage of a shrunk set cannot leave
  // stale files on disk that are absent from the fresh manifest.
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);

  const forgeAttachments = await listAllForgeAttachments(opts.api, opts.owner, opts.repo, opts.indexes, log);
  const bodyUrls = extractBodyAttachmentUrls(bodies);
  // Only a usable listed fetch URL can claim the body's exact URL, so a
  // missing or unusable listing field leaves any body link body-only
  // (anonymous) instead of inheriting listed authority.
  const listedUrls = new Set<string>();
  for (const attachment of forgeAttachments) {
    const fetchUrl = usableListedFetchUrl(attachment.browser_download_url);
    if (fetchUrl) listedUrls.add(fetchUrl);
  }
  const bodyOnlyUrls = bodyUrls.filter((url) => !listedUrls.has(url));

  const sources = opts.indexes.map((index) => `${opts.owner}/${opts.repo}#${index}`);
  const records: AttachmentRecord[] = [];
  const used = new Set<string>();
  let totalBytes = 0;
  let stagedFiles = 0;

  const noteUnstaged = (name: string, size: number, url: string, reason: string, source?: string) => {
    records.push({ name: sanitizeAttachmentName(name, used), size, url, staged: false, reason, source });
  };

  const canDownload = typeof opts.api.downloadAttachmentBytes === "function";
  const remainingBudget = (): number => Math.max(0, Math.min(maxPerFile, maxTotal - totalBytes));
  const budgetExceededNote = (): { size: number; reason: string } => {
    const budget = remainingBudget();
    if (maxTotal - totalBytes < maxPerFile) {
      return { size: budget + 1, reason: `exceeds total cap (max ${maxTotal} bytes)` };
    }
    return { size: budget + 1, reason: `exceeds per-file cap (over ${maxPerFile} bytes)` };
  };

  const stageBytes = async (params: {
    fetchUrl: string;
    displayUrl: string;
    nameHint: string;
    failureSize: number;
    listed: boolean;
    unsupportedReason: string;
    source?: string;
  }): Promise<void> => {
    if (!canDownload) {
      noteUnstaged(params.nameHint, params.failureSize, params.displayUrl, params.unsupportedReason, params.source);
      return;
    }
    try {
      const budget = remainingBudget();
      const bytes = params.listed
        ? await opts.api.downloadAttachmentBytes!(params.fetchUrl, budget, { listed: true })
        : await opts.api.downloadAttachmentBytes!(params.fetchUrl, budget);
      if (bytes.byteLength > maxPerFile) {
        noteUnstaged(
          params.nameHint,
          bytes.byteLength,
          params.displayUrl,
          `exceeds per-file cap (${bytes.byteLength} > ${maxPerFile} bytes)`,
          params.source
        );
        return;
      }
      if (totalBytes + bytes.byteLength > maxTotal) {
        noteUnstaged(
          params.nameHint,
          bytes.byteLength,
          params.displayUrl,
          `exceeds total cap (max ${maxTotal} bytes)`,
          params.source
        );
        return;
      }
      const name = sanitizeAttachmentName(params.nameHint, used);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, name), bytes);
      const sha256 = sha256Hex(bytes);
      totalBytes += bytes.byteLength;
      stagedFiles += 1;
      records.push({
        name,
        size: bytes.byteLength,
        sha256,
        url: params.displayUrl,
        staged: true,
        source: params.source,
      });
    } catch (err) {
      if (isAttachmentByteBudgetError(err)) {
        const note = budgetExceededNote();
        noteUnstaged(params.nameHint, note.size, params.displayUrl, note.reason, params.source);
        return;
      }
      noteUnstaged(
        params.nameHint,
        params.failureSize,
        params.displayUrl,
        `download failed: ${errorMessage(err)}`,
        params.source
      );
    }
  };

  let counted = 0;
  for (const attachment of forgeAttachments) {
    counted += 1;
    const assetName = typeof attachment.name === "string" ? attachment.name : "";
    const fetchUrl = usableListedFetchUrl(attachment.browser_download_url);
    const displayFallback =
      fetchUrl ?? (typeof attachment.browser_download_url === "string" ? attachment.browser_download_url : "");
    const displayUrl = pickBodyUrl(bodies, displayFallback, [attachment.uuid ?? "", assetName]);
    const nameHint = assetName || displayUrl.split(/[?#]/)[0]?.split("/").pop() || "attachment";
    if (counted > maxFiles) {
      noteUnstaged(nameHint, attachment.size, displayUrl, `exceeds count cap (max ${maxFiles} files)`, sources[0]);
      continue;
    }
    if (attachment.size > maxPerFile) {
      noteUnstaged(
        nameHint,
        attachment.size,
        displayUrl,
        `exceeds per-file cap (${attachment.size} > ${maxPerFile} bytes)`,
        sources[0]
      );
      continue;
    }
    if (totalBytes + attachment.size > maxTotal) {
      noteUnstaged(nameHint, attachment.size, displayUrl, `exceeds total cap (max ${maxTotal} bytes)`, sources[0]);
      continue;
    }
    if (!fetchUrl) {
      noteUnstaged(nameHint, attachment.size, displayUrl, "download failed: missing browser_download_url", sources[0]);
      continue;
    }
    await stageBytes({
      fetchUrl,
      displayUrl,
      nameHint,
      failureSize: attachment.size,
      listed: true,
      unsupportedReason: "forge download not supported",
      source: sources[0],
    });
  }

  for (const url of bodyOnlyUrls) {
    const fallback = url.split(/[?#]/)[0]?.split("/").pop() || "attachment";
    if (counted >= maxFiles) {
      noteUnstaged(fallback, 0, url, `exceeds count cap (max ${maxFiles} files)`, sources[0]);
      continue;
    }
    counted += 1;
    await stageBytes({
      fetchUrl: url,
      displayUrl: url,
      nameHint: fallback,
      failureSize: 0,
      listed: false,
      unsupportedReason: "github user-attachments not supported",
      source: sources[0],
    });
  }

  if (records.length === 0) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    await rm(manifestPath, { force: true }).catch(() => undefined);
    return { records, manifest: undefined, stagedCount: 0 };
  }

  const manifest = buildAttachmentsMarkdown(records, sources);
  await writeFile(manifestPath, manifest);
  await ensureAttachmentsIgnored(opts.worktree).catch(() => false);
  log(`attachments: staged ${stagedFiles}/${records.length} in ${ATTACHMENTS_DIR}`);
  return { records, manifest, stagedCount: stagedFiles };
}
