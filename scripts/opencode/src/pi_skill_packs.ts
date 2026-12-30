/**
 * Deployment-owned Pi review and worker skill packs (jumi#1522, jumi#1609).
 *
 * A deployer mounts a read-only JSON catalog (`JUMI_PI_SKILL_PACKS_FILE`)
 * and one read-only directory per pack, outside every checkout, writable
 * job path, agent directory, and shell home. Production Pi review and worker
 * sessions (including one-shot jobs) load only the packs whose `repos` name
 * the job's `owner/repo` exactly and whose `roles` include the session role
 * (`review` or `worker`); legacy runners, evals, and probes never read this
 * module's loader. Each selected pack is inspected once per job attempt,
 * after model-free skips and before the first model-run admission, and the
 * verified bytes are handed to the session as an in-memory snapshot: later
 * catalog or mount changes never alter a running attempt, a route handoff
 * inside it, or a worker verify repair turn.
 *
 * A valid pack is text only: a root `plugin.json` validated offline
 * against the Agent Plugins 1.0.0 schema (only `$schema` and `name` are
 * required; unknown keys such as `skills`, hooks, MCP servers, and
 * scripts are rejected, and an `extensions` object is accepted but inert),
 * an optional root `LICENSE`, and `skills/<name>/SKILL.md` files with
 * Markdown references beside them. Skill frontmatter values take the
 * meaning the installed Pi SDK parser gives them.
 * Kubernetes ConfigMap projections (file and directory links into the
 * `..data` timestamp storage) are read as their logical files; the backing
 * storage itself is never a logical file. The SHA-256 pin covers every
 * logical file in fixed relative-path order, each path and each file's
 * original bytes prefixed with their 8-byte big-endian lengths.
 *
 * Failures are terminal for the review or worker job and carry only a safe
 * pack name (or "catalog") and a short fixed reason: raw file contents and
 * parser errors never reach a log or the forge.
 */

import { createHash } from "node:crypto";
import { lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

/** Deployment-owned Pi skill pack catalog file. Unset leaves Pi reviews and workers unchanged. */
export const PI_SKILL_PACKS_FILE_ENV = "JUMI_PI_SKILL_PACKS_FILE" as const;

/** Catalog entry roles that may select a pack. */
export type PiSkillPackRole = "review" | "worker";

/** Markdown files in a pack may carry at most this many UTF-16 code units. */
export const PI_SKILL_PACK_MAX_MARKDOWN_UNITS = 8000;

const MAX_CATALOG_BYTES = 4_000_000;
const MAX_PACK_FILE_BYTES = 1_000_000;
const AGENT_PLUGINS_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const SAFE_PACK_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPO_PART_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const DIGEST_RE = /^(?:sha256:)?([0-9a-fA-F]{64})$/;
const MANIFEST_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const TIMESTAMP_DIR_RE = /^\.\.\d/;

/** Terminal skill-pack failure with a safe, publishable message. */
export class PiSkillPackError extends Error {
  readonly packName: string | null;
  readonly reason: string;

  constructor(packName: string | null, reason: string) {
    super(packName ? `pi skill pack ${packName} invalid: ${reason}` : `pi skill pack catalog invalid: ${reason}`);
    this.name = "PiSkillPackError";
    this.packName = packName;
    this.reason = reason;
  }
}

function catalogError(reason: string): PiSkillPackError {
  return new PiSkillPackError(null, reason);
}

export interface PiSkillPackCatalogEntry {
  name: string;
  mount: string;
  /** Normalized `sha256:<lowercase hex>` pin. */
  digest: string;
  roles: PiSkillPackRole[];
  repos: string[];
}

interface PiSkillPackSkillListing {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
}

export interface VerifiedPiSkillPack {
  name: string;
  digest: string;
  mount: string;
  skills: PiSkillPackSkillListing[];
  /** Logical relative path (posix) to verified UTF-8 text, in sorted order. */
  files: ReadonlyMap<string, string>;
}

/**
 * The pack digest: SHA-256 over every logical file in bytewise relative
 * path order, each path's UTF-8 bytes and each file's original bytes
 * prefixed with their lengths as 8-byte big-endian integers.
 */
export function piSkillPackDigest(files: ReadonlyArray<readonly [string, Uint8Array]>): string {
  const sorted = [...files].sort((a, b) => Buffer.compare(Buffer.from(a[0], "utf8"), Buffer.from(b[0], "utf8")));
  const hash = createHash("sha256");
  const prefix = (length: number): Buffer => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64BE(BigInt(length));
    return bytes;
  };
  for (const [path, bytes] of sorted) {
    const pathBytes = Buffer.from(path, "utf8");
    hash.update(prefix(pathBytes.length));
    hash.update(pathBytes);
    hash.update(prefix(bytes.length));
    hash.update(bytes);
  }
  return `sha256:${hash.digest("hex")}`;
}

/** Absolute logical path to verified text for every file of every pack. */
export function piSkillPackReadFiles(packs: readonly VerifiedPiSkillPack[]): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const pack of packs) {
    for (const [rel, text] of pack.files) out.set(join(pack.mount, rel), text);
  }
  return out;
}

/** Safe session-start log line naming each verified pack and its digest. */
export function piSkillPackLogLine(packs: readonly VerifiedPiSkillPack[]): string {
  return `pi skill packs: ${packs.map((pack) => `${pack.name}=${pack.digest}`).join(", ")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function rootPrefix(root: string): string {
  return root.endsWith(sep) ? root : `${root}${sep}`;
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(rootPrefix(b)) || b.startsWith(rootPrefix(a));
}

function insideRoot(root: string, path: string): boolean {
  return path === root || path.startsWith(rootPrefix(root));
}

/**
 * Parse and shape-check one catalog. Throws a safe `PiSkillPackError`
 * (never parser text) on any malformed catalog or entry, including
 * duplicate names and equal or nested mounts.
 */
export function parsePiSkillPackCatalog(text: string): PiSkillPackCatalogEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw catalogError("invalid JSON");
  }
  if (!isRecord(parsed) || !exactKeys(parsed, ["packs"])) throw catalogError("invalid catalog");
  const rawPacks = parsed.packs;
  if (!Array.isArray(rawPacks) || rawPacks.length === 0) throw catalogError("invalid catalog");
  const entries: PiSkillPackCatalogEntry[] = [];
  const names = new Set<string>();
  const mounts: string[] = [];
  for (const raw of rawPacks) {
    if (!isRecord(raw)) throw catalogError("invalid catalog entry");
    const name = raw.name;
    if (typeof name !== "string" || !SAFE_PACK_NAME_RE.test(name)) throw catalogError("invalid pack name");
    const fail = (reason: string): PiSkillPackError => new PiSkillPackError(name, reason);
    if (names.has(name)) throw catalogError("duplicate pack name");
    names.add(name);
    if (!exactKeys(raw, ["name", "mount", "digest", "roles", "repos"])) throw fail("invalid catalog entry");
    const mount = raw.mount;
    if (typeof mount !== "string" || !mount.trim() || !isAbsolute(mount)) throw fail("mount must be absolute");
    const digestText = typeof raw.digest === "string" ? raw.digest.trim() : "";
    const digestMatch = DIGEST_RE.exec(digestText);
    if (!digestMatch?.[1]) throw fail("invalid digest");
    const roles = raw.roles;
    if (
      !Array.isArray(roles) ||
      roles.length === 0 ||
      roles.some((role) => role !== "review" && role !== "worker") ||
      new Set(roles).size !== roles.length
    ) {
      throw fail("roles must be a nonempty review/worker list");
    }
    const repos = raw.repos;
    if (!Array.isArray(repos) || repos.length === 0) throw fail("repos must be a nonempty exact list");
    const seenRepos = new Set<string>();
    for (const repo of repos) {
      if (typeof repo !== "string" || repo.includes("*") || /\s/.test(repo)) {
        throw fail("repos must be a nonempty exact list");
      }
      const parts = repo.split("/");
      if (
        parts.length !== 2 ||
        !REPO_PART_RE.test(parts[0] ?? "") ||
        !REPO_PART_RE.test(parts[1] ?? "") ||
        seenRepos.has(repo.toLowerCase())
      ) {
        throw fail("repos must be a nonempty exact list");
      }
      seenRepos.add(repo.toLowerCase());
    }
    entries.push({
      name,
      mount: resolve(mount),
      digest: `sha256:${(digestMatch[1] as string).toLowerCase()}`,
      roles: [...(roles as PiSkillPackRole[])],
      repos: [...(repos as string[])],
    });
    mounts.push(resolve(mount));
  }
  for (let i = 0; i < mounts.length; i++) {
    for (let j = i + 1; j < mounts.length; j++) {
      if (pathsOverlap(mounts[i]!, mounts[j]!)) throw catalogError("overlapping mounts");
    }
  }
  return entries;
}

function decodeUtf8(bytes: Buffer, fail: (reason: string) => PiSkillPackError): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw fail("invalid UTF-8");
  }
}

/**
 * Whether the text carries the delimited frontmatter block Pi's parser
 * extracts: after BOM removal and newline normalization it must start
 * with `---` and contain a following `\n---`. Mirrors the delimiter
 * detection of the installed SDK's own frontmatter extractor; the SDK
 * parser below decides every value.
 */
function hasDelimitedFrontmatter(text: string): boolean {
  const stripped = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const normalized = stripped.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return normalized.startsWith("---") && normalized.indexOf("\n---", 3) !== -1;
}

/**
 * Parse SKILL.md frontmatter with the installed Pi SDK parser so folded
 * and literal text, quoted scalars, tags, aliases, BOMs, and CRLF mean
 * exactly what Pi gives them. The YAML logger the SDK parser uses
 * reports warnings through `process.emitWarning` (or `console.warn`),
 * which prints the source line to stderr; muffle both for this
 * synchronous call so parser text never reaches stderr, and any parse
 * failure surfaces only as the fixed safe reason.
 */
function parseSkillFrontmatter(text: string, fail: (reason: string) => PiSkillPackError): Record<string, unknown> {
  if (!hasDelimitedFrontmatter(text)) throw fail("invalid skill frontmatter");
  const originalEmitWarning = process.emitWarning;
  const originalWarn = console.warn;
  process.emitWarning = (() => {}) as typeof process.emitWarning;
  console.warn = () => {};
  let frontmatter: unknown;
  try {
    frontmatter = parseFrontmatter(text).frontmatter;
  } catch {
    throw fail("invalid skill frontmatter");
  } finally {
    process.emitWarning = originalEmitWarning;
    console.warn = originalWarn;
  }
  if (!isRecord(frontmatter)) throw fail("invalid skill frontmatter");
  return frontmatter;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Validate `plugin.json` offline against the Agent Plugins 1.0.0 schema:
 * only `$schema` and `name` are required, every other schema field is
 * optional, unknown keys are rejected, and `extensions` — an object
 * whose entries are objects — is accepted but has no effect here.
 */
function validatePluginManifest(parsed: unknown, fail: (reason: string) => PiSkillPackError): void {
  const invalid = (): never => {
    throw fail("invalid plugin.json");
  };
  if (!isRecord(parsed)) invalid();
  const record = parsed as Record<string, unknown>;
  const allowed = new Set([
    "$schema",
    "name",
    "version",
    "description",
    "author",
    "license",
    "homepage",
    "repository",
    "keywords",
    "extensions",
  ]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) invalid();
  }
  if (record.$schema !== AGENT_PLUGINS_SCHEMA) invalid();
  if (typeof record.name !== "string" || record.name.length > 64 || !MANIFEST_NAME_RE.test(record.name)) {
    invalid();
  }
  if ("version" in record && (typeof record.version !== "string" || !SEMVER_RE.test(record.version))) invalid();
  if ("description" in record && !isNonEmptyString(record.description)) invalid();
  if ("author" in record) {
    const author = record.author;
    if (isRecord(author)) {
      // Every author field is optional in the schema, so `{}` is valid;
      // any field that is present must be a nonempty string.
      for (const key of Object.keys(author)) {
        if (!["name", "email", "url"].includes(key)) invalid();
        if (!isNonEmptyString(author[key])) invalid();
      }
    } else invalid();
  }
  if ("license" in record && (!isNonEmptyString(record.license) || !/^[A-Za-z0-9.+\-() ]+$/.test(record.license))) {
    invalid();
  }
  if ("homepage" in record && !isNonEmptyString(record.homepage)) invalid();
  if ("repository" in record) {
    const repository = record.repository;
    if (typeof repository === "string") {
      if (!repository.trim()) invalid();
    } else if (isRecord(repository)) {
      if (!isNonEmptyString(repository.url)) invalid();
      for (const key of Object.keys(repository)) {
        if (!["type", "url", "directory"].includes(key)) invalid();
        if (!isNonEmptyString(repository[key])) invalid();
      }
    } else invalid();
  }
  if ("keywords" in record) {
    const keywords = record.keywords;
    if (!Array.isArray(keywords) || keywords.some((keyword) => !isNonEmptyString(keyword))) invalid();
  }
  if ("extensions" in record) {
    const extensions = record.extensions;
    if (isRecord(extensions)) {
      for (const value of Object.values(extensions)) {
        if (!isRecord(value)) invalid();
      }
    } else invalid();
  }
}

async function loadVerifiedPack(
  entry: PiSkillPackCatalogEntry,
  forbidden: readonly string[]
): Promise<VerifiedPiSkillPack> {
  const fail = (reason: string): PiSkillPackError => new PiSkillPackError(entry.name, reason);
  const mount = resolve(entry.mount);
  for (const root of forbidden) {
    if (pathsOverlap(mount, root)) throw fail("mount path not allowed");
  }
  let realRoot: string;
  try {
    realRoot = await realpath(mount);
  } catch {
    throw fail("mount missing");
  }
  for (const root of forbidden) {
    if (pathsOverlap(realRoot, root) || pathsOverlap(mount, root)) throw fail("mount path not allowed");
  }
  let rootStat: Awaited<ReturnType<typeof stat>>;
  try {
    rootStat = await stat(realRoot);
  } catch {
    throw fail("mount missing");
  }
  if (!rootStat.isDirectory()) throw fail("mount is not a directory");

  const files = new Map<string, Buffer>();
  const seenRealFiles = new Set<string>();
  const dirs = new Set<string>();
  const visitedRealDirs = new Set<string>([realRoot]);

  const recordFile = async (rel: string, fsPath: string, realPath: string, size: number): Promise<void> => {
    if (seenRealFiles.has(realPath)) throw fail("duplicate pack file link");
    seenRealFiles.add(realPath);
    if (size > MAX_PACK_FILE_BYTES) throw fail("pack file too large");
    let bytes: Buffer;
    try {
      bytes = await readFile(fsPath);
    } catch {
      throw fail("unreadable pack file");
    }
    files.set(rel, bytes);
  };

  const walk = async (logicalDir: string, fsDir: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(fsDir);
    } catch {
      throw fail("unreadable pack directory");
    }
    names.sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
    for (const name of names) {
      if (!name || name === "." || name === "..") throw fail("invalid pack entry");
      if (logicalDir === "" && (name === "..data" || TIMESTAMP_DIR_RE.test(name))) continue;
      const rel = logicalDir ? `${logicalDir}/${name}` : name;
      const fsPath = join(fsDir, name);
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(fsPath);
      } catch {
        throw fail("unreadable pack entry");
      }
      if (info.isSymbolicLink()) {
        let realTarget: string;
        try {
          await readlink(fsPath);
          realTarget = await realpath(fsPath);
        } catch {
          throw fail("broken pack link");
        }
        if (!insideRoot(realRoot, realTarget)) throw fail("pack link escapes mount");
        let targetStat: Awaited<ReturnType<typeof stat>>;
        try {
          targetStat = await stat(realTarget);
        } catch {
          throw fail("broken pack link");
        }
        if (targetStat.isDirectory()) {
          if (visitedRealDirs.has(realTarget)) throw fail("cyclic pack link");
          visitedRealDirs.add(realTarget);
          dirs.add(rel);
          await walk(rel, realTarget);
        } else if (targetStat.isFile()) {
          await recordFile(rel, realTarget, realTarget, targetStat.size);
        } else {
          throw fail("non-regular pack content");
        }
      } else if (info.isDirectory()) {
        let realDir: string;
        try {
          realDir = await realpath(fsPath);
        } catch {
          throw fail("unreadable pack entry");
        }
        if (visitedRealDirs.has(realDir)) throw fail("cyclic pack link");
        visitedRealDirs.add(realDir);
        dirs.add(rel);
        await walk(rel, realDir);
      } else if (info.isFile()) {
        await recordFile(rel, fsPath, fsPath, info.size);
      } else {
        throw fail("non-regular pack content");
      }
    }
  };
  await walk("", realRoot);

  for (const dir of dirs) {
    const parts = dir.split("/");
    if (parts[0] !== "skills") throw fail("unexpected pack directory");
  }
  for (const rel of files.keys()) {
    if (rel === "plugin.json" || rel === "LICENSE") continue;
    const parts = rel.split("/");
    const allowed =
      parts.length >= 3 &&
      parts[0] === "skills" &&
      (parts[1] ?? "").length > 0 &&
      rel.endsWith(".md") &&
      parts.every((part) => part.length > 0 && part !== "." && part !== "..");
    if (!allowed) throw fail("unexpected pack file");
  }
  if (!files.has("plugin.json")) throw fail("missing plugin.json");

  const skillNames = new Set<string>();
  for (const rel of files.keys()) {
    const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(rel);
    if (match?.[1]) skillNames.add(match[1]);
  }
  for (const dir of dirs) {
    const match = /^skills\/([^/]+)$/.exec(dir);
    if (match?.[1] && !files.has(`skills/${match[1]}/SKILL.md`)) throw fail("missing SKILL.md");
  }
  if (skillNames.size === 0) throw fail("no skills in pack");

  const texts = new Map<string, string>();
  // The Markdown size limit is enforced here, before the manifest or any
  // frontmatter is parsed below.
  for (const rel of [...files.keys()].sort()) {
    const text = decodeUtf8(files.get(rel)!, fail);
    if (rel.endsWith(".md")) {
      if (text.length > PI_SKILL_PACK_MAX_MARKDOWN_UNITS) throw fail("markdown too large");
    } else if (text.includes("\0")) {
      throw fail("invalid pack text file");
    }
    texts.set(rel, text);
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(texts.get("plugin.json")!);
  } catch {
    throw fail("invalid plugin.json");
  }
  validatePluginManifest(manifest, fail);

  const skills: PiSkillPackSkillListing[] = [];
  for (const skillName of [...skillNames].sort()) {
    if (skillName.length > 64 || !SKILL_NAME_RE.test(skillName)) throw fail("invalid skill name");
    const rel = `skills/${skillName}/SKILL.md`;
    const frontmatter = parseSkillFrontmatter(texts.get(rel)!, fail);
    if (typeof frontmatter.name !== "string" || frontmatter.name !== skillName) throw fail("skill name mismatch");
    const description = frontmatter.description;
    if (typeof description !== "string" || !description.trim()) throw fail("missing skill description");
    if (frontmatter["disable-model-invocation"] === true) throw fail("model invocation disabled");
    skills.push({
      name: skillName,
      // Listed with its parsed whitespace, exactly as Pi gives it.
      description,
      filePath: join(mount, rel),
      baseDir: join(mount, "skills", skillName),
    });
  }

  const digest = piSkillPackDigest([...files.entries()]);
  if (digest !== entry.digest) throw fail("digest mismatch");

  return { name: entry.name, digest, mount, skills, files: texts };
}

/**
 * Load the verified packs selected for `owner/repo`. An unset catalog file
 * returns no packs without touching the filesystem. A set catalog is read
 * once; only selected mounts are inspected.
 */
export async function loadPiSkillPacksForRepo(opts: {
  file?: string | null;
  owner: string;
  repo: string;
  /** Session role selecting `review`, `worker`, or both; defaults to `review`. */
  role?: PiSkillPackRole;
  forbiddenRoots?: readonly string[];
}): Promise<VerifiedPiSkillPack[]> {
  const file = (opts.file ?? "").trim();
  if (!file) return [];
  if (!isAbsolute(file)) throw catalogError("catalog path must be absolute");
  const catalogPath = resolve(file);
  const forbiddenLexical = [
    ...new Set(
      (opts.forbiddenRoots ?? [])
        .map((root) => root.trim())
        .filter(Boolean)
        .map((root) => resolve(root))
    ),
  ];
  for (const root of forbiddenLexical) {
    if (pathsOverlap(catalogPath, root)) throw catalogError("catalog path not allowed");
  }
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(catalogPath);
  } catch {
    throw catalogError("catalog unreadable");
  }
  if (!info.isFile()) throw catalogError("catalog unreadable");
  if (info.size > MAX_CATALOG_BYTES) throw catalogError("catalog too large");
  let realCatalog: string;
  try {
    realCatalog = await realpath(catalogPath);
  } catch {
    throw catalogError("catalog unreadable");
  }
  const forbiddenReal: string[] = [];
  for (const root of forbiddenLexical) {
    forbiddenReal.push(await realpath(root).catch(() => root));
  }
  const forbidden = [...forbiddenLexical, ...forbiddenReal];
  for (const root of forbidden) {
    if (pathsOverlap(realCatalog, root)) throw catalogError("catalog path not allowed");
  }
  let bytes: Buffer;
  try {
    bytes = await readFile(realCatalog);
  } catch {
    throw catalogError("catalog unreadable");
  }
  const entries = parsePiSkillPackCatalog(decodeUtf8(bytes, () => catalogError("invalid catalog encoding")));
  for (const entry of entries) {
    if (pathsOverlap(catalogPath, entry.mount) || pathsOverlap(realCatalog, entry.mount)) {
      throw catalogError("catalog inside a pack mount");
    }
  }
  const repoKey = `${opts.owner}/${opts.repo}`.toLowerCase();
  const role: PiSkillPackRole = opts.role ?? "review";
  const selected = entries.filter(
    (entry) => entry.roles.includes(role) && entry.repos.some((repo) => repo.toLowerCase() === repoKey)
  );
  const packs: VerifiedPiSkillPack[] = [];
  const seenSkills = new Map<string, string>();
  for (const entry of selected) {
    const pack = await loadVerifiedPack(entry, forbidden);
    for (const skill of pack.skills) {
      if (seenSkills.has(skill.name)) throw new PiSkillPackError(entry.name, "duplicate skill name");
      seenSkills.set(skill.name, entry.name);
    }
    packs.push(pack);
  }
  return packs;
}
