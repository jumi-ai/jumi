import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validateEvalSkipOverride, withOverrideNote } from "./nightly_release.ts";
import { describeCandidateIdentifier } from "./release_allocation.ts";
import {
  assertAllocatedGateTarget,
  gateVersionOutsidePlan,
  runCheckGateTargetCli,
} from "./release_allocation_check.ts";
import { describeShaBinding } from "./release_binding.ts";
import { publishGitHubRelease, verifyPublishedGitHubRelease } from "./release_publication.ts";

export { publishGitHubRelease, verifyPublishedGitHubRelease } from "./release_publication.ts";

export const CONTRACT_PATH = "deploy/contract.md";
export const REVIEWER_LOADER_PATH = "scripts/opencode/src/config.ts";
export const WORKER_LOADER_PATH = "scripts/opencode/src/worker_config.ts";
const SEMVER_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
/** Env helpers the loaders call; their own declarations read the caller's `name`, not an env name. */
const ENV_HELPERS = ["requireEnv", "requirePem", "optionalEnv", "intEnv", "csvEnv"];
/** Call site of an env helper; the arguments are split by a paren scan, not by the regex. */
const LOADER_ENV_HELPER_RE = new RegExp(`\\b(${ENV_HELPERS.join("|")})\\s*\\(`, "g");
const LOADER_ENV_PROP_RE = /\b(?:resolved|env)\.([A-Z][A-Z0-9_]*)\b/g;
const LOADER_ENV_INDEX_RE = /\b(?:resolved|env)\[\s*([^\]]+?)\s*\]/g;
/** Helpers that throw when the variable is unset. */
const REQUIRING_HELPERS = new Set(["requireEnv", "requirePem"]);
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const CONST_ENV_NAME_RE = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*"([A-Za-z_][A-Za-z0-9_]*)"/g;
const CONST_ENV_MAP_RE = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*\{([^}]*)\}/g;
const CONST_ENV_MAP_ENTRY_RE = /([A-Za-z_$][\w$]*)\s*:\s*"([A-Za-z_][A-Za-z0-9_]*)"/g;
const CONST_ENV_LIST_RE = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*\[([^\]]*)\]/g;
const CONST_ENV_LIST_ENTRY_RE = /"([A-Za-z_][A-Za-z0-9_]*)"/g;
const FOR_OF_CONST_RE = /\bfor\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s+([A-Za-z_$][\w$]*)\s*\)/g;
/** Shared forge bind the worker loader delegates to; its env belongs to both images. */
const FORGE_BIND_FN = "loadForgeBind";
/** Shared secrets overlay the worker loader delegates to; its env belongs to both images. */
const SECRETS_OVERLAY_FN = "overlaySecretsFromFile";
/** Guard whose branch is reached only when `FORGE=github`: an `if` block or a ternary. */
const FORGE_GITHUB_GUARD_RE = /\b(?:\w+\.)?forge\s*===\s*"github"/g;
/** A `/` right after one of these (or at the start of the file) opens a regex literal, not a division. */
const REGEX_PREFIX_RE = /^[(,=:[!&|?{};+\-*%^~<>]?$/;

export type BumpKind = "major" | "minor" | "patch" | "initial";
export type VersionDecision = BumpKind | "reuse";
export type ImageName = "reviewer" | "worker" | "control" | "job";

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
}

export interface ImageContract {
  /** Loader fails process start when unset under the default `FORGE` (`requireEnv` / `requirePem`). */
  requiredEnv: string[];
  /** GitOps must set it, but the loader tolerates unset (local/dev mode, or another `FORGE`). */
  gitOpsEnv: string[];
  optionalEnv: string[];
  /** Process-start rules. Adding or removing one is a required GitOps change (major). */
  requiredConstraints: string[];
  ports: string[];
  runAs: string;
  probes: string[];
  command: string;
  imageTarget: string;
  volumes: string[];
}

export type ContractEnvIssueKind =
  | "missing"
  | "extra"
  | "required_as_optional"
  | "optional_as_required"
  | "forge_conditional_as_required"
  | "forge_conditional_as_optional"
  | "unresolved_env_ref"
  | "duplicate";

export interface ContractEnvIssue {
  image: ImageName;
  name: string;
  kind: ContractEnvIssueKind;
}

export interface DeployContract {
  reviewer: ImageContract;
  worker: ImageContract;
  control: ImageContract;
  job: ImageContract;
}

export interface ReleasePlan {
  version: string;
  bump: VersionDecision;
  body: string;
}

export function parseSemVerTag(tag: string): SemVer | null {
  const match = SEMVER_TAG.exec(tag.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function formatSemVerTag(version: SemVer): string {
  return `v${version.major}.${version.minor}.${version.patch}`;
}

export function compareSemVer(a: SemVer, b: SemVer): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

function emptyImage(): ImageContract {
  return {
    requiredEnv: [],
    gitOpsEnv: [],
    optionalEnv: [],
    requiredConstraints: [],
    ports: [],
    runAs: "",
    probes: [],
    command: "",
    imageTarget: "",
    volumes: [],
  };
}

function headingSection(markdown: string, level: number, title: string): string {
  const re = new RegExp(`^#{${level}}\\s+${title}\\s*$`, "im");
  const match = re.exec(markdown);
  if (!match || match.index === undefined) return "";
  const start = match.index + match[0].length;
  const rest = markdown.slice(start);
  const next = new RegExp(`^#{1,${level}}\\s+`, "m").exec(rest);
  return (next ? rest.slice(0, next.index) : rest).trim();
}

function listValues(sectionText: string): string[] {
  return sectionText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) =>
      line
        .slice(2)
        .trim()
        .replace(/^`([^`]+)`$/, "$1")
    );
}

function firstValue(values: string[]): string {
  return values[0] ?? "";
}

function parseImage(section: string): ImageContract {
  return {
    requiredEnv: listValues(headingSection(section, 4, "required env")),
    gitOpsEnv: listValues(headingSection(section, 4, "gitops env")),
    optionalEnv: listValues(headingSection(section, 4, "optional env")),
    requiredConstraints: listValues(headingSection(section, 4, "required constraints")),
    ports: listValues(headingSection(section, 4, "ports")),
    runAs: firstValue(listValues(headingSection(section, 4, "runAs"))),
    probes: listValues(headingSection(section, 4, "probes")),
    command: firstValue(listValues(headingSection(section, 4, "command"))),
    imageTarget: firstValue(listValues(headingSection(section, 4, "image target"))),
    volumes: listValues(headingSection(section, 4, "volumes")),
  };
}

/**
 * Env names behind constants: `const X = "NAME"`, `const M = { key: "NAME" }` (`M.key`), and
 * `const L = ["A", "B"]`. A `for (const k of L)` binding is not one of these — it is scoped to its
 * own loop body, so `forOfScopes` keeps it out of this file-global map.
 */
function constEnvNames(source: string): Map<string, string[]> {
  const consts = new Map<string, string[]>();
  const add = (ref: string, name: string): void => {
    if (!ENV_NAME_RE.test(name)) return;
    const names = consts.get(ref);
    if (!names) consts.set(ref, [name]);
    else if (!names.includes(name)) names.push(name);
  };
  for (const match of source.matchAll(CONST_ENV_NAME_RE)) add(match[1], match[2]);
  for (const match of source.matchAll(CONST_ENV_MAP_RE)) {
    for (const entry of match[2].matchAll(CONST_ENV_MAP_ENTRY_RE)) add(`${match[1]}.${entry[1]}`, entry[2]);
  }
  for (const match of source.matchAll(CONST_ENV_LIST_RE)) {
    for (const entry of match[2].matchAll(CONST_ENV_LIST_ENTRY_RE)) add(match[1], entry[1]);
  }
  return consts;
}

/** Empty for refs with no env name behind them: helper definitions (`env[name]`), computed keys. */
function resolveEnvRef(ref: string, consts: Map<string, string[]>): string[] {
  const trimmed = ref.trim();
  const literal = /^"([A-Za-z_][A-Za-z0-9_]*)"$/.exec(trimmed);
  if (literal) return ENV_NAME_RE.test(literal[1]) ? [literal[1]] : [];
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?$/.test(trimmed)) return consts.get(trimmed) ?? [];
  return [];
}

/**
 * The source with string, template, regex, and comment bodies blanked, length and newlines kept, so
 * brace, ternary, and env-read scans see code only: a `"}"` in a message no longer moves a range,
 * and a comment that spells `env[name]` is not a read. Indices still line up with the original, so
 * the ref text is recovered from `source` at the same offsets.
 */
function maskLiterals(source: string): string {
  const out = source.split("");
  const blank = (start: number, stop: number): number => {
    const end = Math.min(stop, source.length);
    for (let i = start; i < end; i++) {
      if (out[i] !== "\n") out[i] = " ";
    }
    return end;
  };
  const stringEnd = (open: number): number => {
    const quote = source[open];
    let braces = 0;
    for (let i = open + 1; i < source.length; i++) {
      const ch = source[i];
      if (ch === "\\") i++;
      else if (quote === "`" && ch === "$" && source[i + 1] === "{") {
        braces++;
        i++;
      } else if (braces > 0) {
        if (ch === "{") braces++;
        else if (ch === "}") braces--;
      } else if (ch === quote) return i + 1;
      else if (quote !== "`" && ch === "\n") return i;
    }
    return source.length;
  };
  const regexEnd = (open: number): number => {
    let inClass = false;
    for (let i = open + 1; i < source.length; i++) {
      const ch = source[i];
      if (ch === "\\") i++;
      else if (ch === "\n") return i;
      else if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (ch === "/" && !inClass) return i + 1;
    }
    return source.length;
  };
  let previous = "";
  let cursor = 0;
  while (cursor < source.length) {
    const ch = source[cursor];
    const pair = source.slice(cursor, cursor + 2);
    if (pair === "//") {
      const newline = source.indexOf("\n", cursor);
      cursor = blank(cursor, newline < 0 ? source.length : newline);
    } else if (pair === "/*") {
      const close = source.indexOf("*/", cursor + 2);
      cursor = blank(cursor, close < 0 ? source.length : close + 2);
    } else if (ch === '"' || ch === "'" || ch === "`") {
      cursor = blank(cursor, stringEnd(cursor));
    } else if (ch === "/" && REGEX_PREFIX_RE.test(previous)) {
      cursor = blank(cursor, regexEnd(cursor));
    } else {
      if (ch.trim()) previous = ch;
      cursor++;
    }
  }
  return out.join("");
}

/** Takes masked source: see `maskLiterals`. */
function matchingBrace(masked: string, open: number): number {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === "{") depth++;
    else if (masked[i] === "}" && --depth === 0) return i;
  }
  return -1;
}

/**
 * `[start, end)` of each top-level argument of the call whose `(` sits at `open`, or `null` when the
 * parentheses never close. A scan rather than a regex, so an argument may be any expression — a
 * call, a member access, an object — instead of the bare identifier a regex can spell. Takes masked
 * source, so a comma inside a string does not split an argument.
 */
function callArguments(masked: string, open: number): Array<[number, number]> | null {
  const args: Array<[number, number]> = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (--depth > 0) continue;
      args.push([start, i]);
      return args;
    } else if (ch === "," && depth === 1) {
      args.push([start, i]);
      start = i + 1;
    }
  }
  return null;
}

/** `[start, end)` of the body a `for (…)` header ending at `from` covers. Takes masked source. */
function loopBodyRange(masked: string, from: number): [number, number] | null {
  let start = from;
  while (start < masked.length && !masked[start].trim()) start++;
  if (start >= masked.length) return null;
  if (masked[start] === "{") {
    const end = matchingBrace(masked, start);
    return end < 0 ? null : [start, end + 1];
  }
  let depth = 0;
  for (let i = start; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === ";" && depth === 0) return [start, i + 1];
  }
  return null;
}

/** A `for (const k of LIST)` binding, together with the loop body it stands for the list inside. */
interface EnvScope {
  binding: string;
  names: string[];
  start: number;
  end: number;
}

/**
 * Loop bindings over a const list: inside the body, `env[k]` names every entry of the list. Scoped
 * to the body rather than added to the file-global consts, so two loops binding the same name do not
 * union their lists and a binding over a runtime value stays unresolved instead of borrowing one.
 */
function forOfScopes(masked: string, consts: Map<string, string[]>): EnvScope[] {
  const scopes: EnvScope[] = [];
  for (const match of masked.matchAll(FOR_OF_CONST_RE)) {
    const names = consts.get(match[2]);
    if (!names) continue;
    const body = loopBodyRange(masked, match.index + match[0].length);
    if (body) scopes.push({ binding: match[1], names, start: body[0], end: body[1] });
  }
  return scopes;
}

/**
 * Index of the `{` opening the body of a function whose parameter list closes at `close`, or `-1`.
 * A return-type annotation brings braces of its own — `: { forge: string }`, `: Promise<{ … }>` —
 * so the scan skips any `{…}` that follows a token a type can continue from (`:`, `|`, `&`, `,`,
 * `<`, `(`, `=>`) and stops at the first `{` that follows a complete type. Takes masked source.
 */
function bodyBrace(masked: string, close: number): number {
  let complete = true;
  let previous = "";
  for (let i = close + 1; i < masked.length; i++) {
    const ch = masked[i];
    if (!ch.trim()) continue;
    if (ch === "{") {
      if (complete) return i;
      const end = matchingBrace(masked, i);
      if (end < 0) return -1;
      i = end;
      complete = true;
    } else {
      complete = !("|&,<(=?:".includes(ch) || (ch === ">" && previous === "="));
    }
    previous = masked[i];
  }
  return -1;
}

/** `[start, end)` of `function <name>(...) { ... }`, or `null` when the source does not declare it. */
function functionRange(source: string, name: string, masked = maskLiterals(source)): [number, number] | null {
  const decl = new RegExp(`function\\s+${name}\\s*\\(`).exec(masked);
  if (!decl) return null;
  let cursor = decl.index + decl[0].length - 1;
  let depth = 0;
  for (; cursor < masked.length; cursor++) {
    if (masked[cursor] === "(") depth++;
    else if (masked[cursor] === ")" && --depth === 0) break;
  }
  const open = bodyBrace(masked, cursor);
  if (open < 0) return null;
  const end = matchingBrace(masked, open);
  return end < 0 ? null : [decl.index, end + 1];
}

/** Text of `function <name>(...) { ... }`, or `""` when the source does not declare it. */
function functionBlock(source: string, name: string): string {
  const range = functionRange(source, name);
  return range ? source.slice(range[0], range[1]) : "";
}

/** A loader that calls the shared forge bind reads its env too, even across files. */
function withSharedForgeBind(source: string, shared: string): string {
  let out = source;
  for (const name of [FORGE_BIND_FN, SECRETS_OVERLAY_FN]) {
    if (!new RegExp(`\\b${name}\\s*\\(`).test(out)) continue;
    if (new RegExp(`function\\s+${name}\\b`).test(out)) continue;
    const block = functionBlock(shared, name);
    if (block) out = `${out}\n${block}`;
  }
  return out;
}

/** Index of the `:` closing the true branch of the ternary whose `?` sits at `open`, else `-1`. */
function ternaryBranchEnd(masked: string, open: number): number {
  let depth = 0;
  let nested = 0;
  for (let i = open + 1; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (--depth < 0) return -1;
    } else if (depth > 0) continue;
    else if (ch === "?") {
      if (masked[i + 1] === "?") i++;
      else if (masked[i + 1] !== ".") nested++;
    } else if (ch === ":") {
      if (nested === 0) return i;
      nested--;
    }
  }
  return -1;
}

/** Branches reached only when `FORGE=github`: `if (forge === "github") { … }` and the ternary form. */
function forgeGithubRanges(source: string): Array<[number, number]> {
  const masked = maskLiterals(source);
  const nextCode = (from: number): number => {
    for (let i = from; i < masked.length; i++) {
      if (masked[i].trim()) return i;
    }
    return -1;
  };
  const ranges: Array<[number, number]> = [];
  for (const match of source.matchAll(FORGE_GITHUB_GUARD_RE)) {
    let open = nextCode(match.index + match[0].length);
    if (open >= 0 && masked[open] === ")") open = nextCode(open + 1);
    if (open < 0) continue;
    if (masked[open] !== "{" && masked[open] !== "?") continue;
    const end = masked[open] === "{" ? matchingBrace(masked, open) : ternaryBranchEnd(masked, open);
    if (end > open) ranges.push([open, end]);
  }
  return ranges;
}

interface EnvRead {
  /** The resolved env name, or the raw ref text when `resolved` is false. */
  name: string;
  /** The read throws when the variable is unset. */
  requiring: boolean;
  /** The ref resolved to an env name; unresolved refs are reported, never classified. */
  resolved: boolean;
  index: number;
}

/**
 * Every env read the loader makes. The scans run over the masked source, so a comment or a message
 * that mentions `env.X` or spells a `requireEnv` call is text, not a read; the ref text is recovered
 * from the original at the same offsets, because masking keeps lengths.
 */
function envReads(source: string, consts: Map<string, string[]>): EnvRead[] {
  const masked = maskLiterals(source);
  // The helper declarations pass the caller's `name` around (`requireEnv(env, name)` inside
  // `requirePem`, `env[name]`): no env name lives there, so their bodies are not scanned.
  const helpers = ENV_HELPERS.map((helper) => functionRange(source, helper, masked)).filter((range) => range !== null);
  const declared = (index: number): boolean => helpers.some(([start, end]) => index >= start && index < end);
  const scopes = forOfScopes(masked, consts);
  const reads: EnvRead[] = [];
  // An unresolvable ref is recorded whatever the helper: a gitops variable reaches the loader
  // through `optionalEnv` or a plain index read just as often as through a throwing helper.
  const push = (ref: string, requiring: boolean, index: number): void => {
    const trimmed = ref.trim();
    const scope = scopes.filter((s) => s.binding === trimmed && index > s.start && index < s.end).pop();
    const names = scope ? scope.names : resolveEnvRef(trimmed, consts);
    if (names.length === 0) reads.push({ name: trimmed, requiring, resolved: false, index });
    for (const name of names) reads.push({ name, requiring, resolved: true, index });
  };
  // The env argument of a helper call, or the call text when it has no readable name argument: a
  // call the scan cannot read still reads env under some name, so it is reported, never dropped.
  const callRef = (call: number, open: number): string => {
    const args = callArguments(masked, open);
    const named = args?.[1];
    if (named && source.slice(named[0], named[1]).trim()) return source.slice(named[0], named[1]);
    return source.slice(call, args ? args[args.length - 1][1] + 1 : open + 1);
  };
  for (const match of masked.matchAll(LOADER_ENV_HELPER_RE)) {
    if (declared(match.index)) continue;
    const open = match.index + match[0].length - 1;
    push(callRef(match.index, open), REQUIRING_HELPERS.has(match[1]), match.index);
  }
  for (const match of masked.matchAll(LOADER_ENV_PROP_RE)) {
    if (declared(match.index)) continue;
    reads.push({ name: match[1], requiring: false, resolved: true, index: match.index });
  }
  for (const match of masked.matchAll(LOADER_ENV_INDEX_RE)) {
    if (declared(match.index)) continue;
    const start = match.index + match[0].indexOf("[") + 1;
    push(source.slice(start, match.index + match[0].length - 1), false, match.index);
  }
  return reads;
}

/**
 * Process-start env as the loader sees it: `requireEnv`/`requirePem` → required, the same call
 * reached only under `FORGE=github` → gitOps (forge-conditional), every other read → optional.
 * `unresolved` holds refs that are neither literal nor constant, from any read: the scanner cannot
 * name that variable, so it is reported instead of silently dropped.
 */
export function gitOpsLoaderEnv(
  source: string,
  sharedSource = ""
): { required: string[]; gitOps: string[]; optional: string[]; unresolved: string[] } {
  const scanned = withSharedForgeBind(source, sharedSource);
  const consts = constEnvNames(`${source}\n${sharedSource}`);
  const reads = envReads(scanned, consts);
  const named = reads.filter((read) => read.resolved);
  const ranges = forgeGithubRanges(scanned);
  const forgeOnly = (index: number): boolean => ranges.some(([start, end]) => index > start && index < end);
  const required: string[] = [];
  const gitOps: string[] = [];
  const optional: string[] = [];
  for (const name of [...new Set(named.map((read) => read.name))].sort()) {
    const requiring = named.filter((read) => read.name === name && read.requiring);
    if (requiring.some((read) => !forgeOnly(read.index))) required.push(name);
    else if (requiring.length > 0) gitOps.push(name);
    else optional.push(name);
  }
  const unresolved = [...new Set(reads.filter((read) => !read.resolved).map((read) => read.name))].sort();
  return { required, gitOps, optional, unresolved };
}

export function formatContractEnvIssue(issue: ContractEnvIssue): string {
  if (issue.kind === "missing") {
    return `${issue.image} loader env \`${issue.name}\` is missing from deploy/contract.md required/gitops/optional env`;
  }
  if (issue.kind === "extra") {
    return `${issue.image} contract env \`${issue.name}\` is not read by the loader`;
  }
  if (issue.kind === "required_as_optional") {
    return `${issue.image} env \`${issue.name}\` fails process start when unset but is not listed as required env`;
  }
  if (issue.kind === "optional_as_required") {
    return `${issue.image} env \`${issue.name}\` does not fail process start when unset but is listed as required env (use gitops env if GitOps must set it)`;
  }
  if (issue.kind === "forge_conditional_as_required") {
    return `${issue.image} env \`${issue.name}\` only fails process start when \`FORGE=github\` but is listed as required env (use gitops env)`;
  }
  if (issue.kind === "forge_conditional_as_optional") {
    return `${issue.image} env \`${issue.name}\` fails process start when \`FORGE=github\` but is listed as optional env (use gitops env)`;
  }
  if (issue.kind === "unresolved_env_ref") {
    return `${issue.image} loader reads env named by \`${issue.name}\`, which is neither a string literal nor a constant: deploy/contract.md cannot be checked against it (use a literal or a \`const\`)`;
  }
  return `${issue.image} env \`${issue.name}\` is listed under more than one of required/gitops/optional env`;
}

/** Control runs both loaders: pass control_config.ts + codex_control.ts concatenated as controlSrc. */
export function contractEnvIssues(
  contract: DeployContract,
  reviewerSrc: string,
  workerSrc: string,
  controlSrc = ""
): ContractEnvIssue[] {
  const issues: ContractEnvIssue[] = [];
  for (const image of ["reviewer", "worker", "control"] as const) {
    const expected =
      image === "reviewer"
        ? gitOpsLoaderEnv(reviewerSrc)
        : image === "worker"
          ? gitOpsLoaderEnv(workerSrc, reviewerSrc)
          : controlSrc
            ? gitOpsLoaderEnv(controlSrc, reviewerSrc)
            : { required: [], gitOps: [], optional: [], unresolved: [] };
    const listedRequired = contract[image].requiredEnv;
    const listedGitOps = contract[image].gitOpsEnv;
    const listedOptional = contract[image].optionalEnv;
    const requiredSet = new Set(listedRequired);
    const gitOpsSet = new Set(listedGitOps);
    const optionalSet = new Set([...listedGitOps, ...listedOptional]);
    const listed = new Set([...listedRequired, ...listedGitOps, ...listedOptional]);
    const expectedNames = new Set([...expected.required, ...expected.gitOps, ...expected.optional]);
    for (const ref of expected.unresolved) {
      issues.push({ image, name: ref, kind: "unresolved_env_ref" });
    }
    const seen = new Set<string>();
    for (const name of [...listedRequired, ...listedGitOps, ...listedOptional]) {
      if (seen.has(name)) issues.push({ image, name, kind: "duplicate" });
      seen.add(name);
    }
    for (const name of expectedNames) {
      if (!listed.has(name)) issues.push({ image, name, kind: "missing" });
    }
    for (const name of listed) {
      if (!expectedNames.has(name)) issues.push({ image, name, kind: "extra" });
    }
    for (const name of expected.required) {
      if (optionalSet.has(name) && !requiredSet.has(name)) {
        issues.push({ image, name, kind: "required_as_optional" });
      }
    }
    for (const name of expected.optional) {
      if (requiredSet.has(name) && !optionalSet.has(name)) {
        issues.push({ image, name, kind: "optional_as_required" });
      }
    }
    for (const name of expected.gitOps) {
      if (!listed.has(name) || gitOpsSet.has(name)) continue;
      issues.push({
        image,
        name,
        kind: requiredSet.has(name) ? "forge_conditional_as_required" : "forge_conditional_as_optional",
      });
    }
  }
  return issues;
}

export function parseContract(markdown: string): DeployContract {
  if (!markdown.trim()) {
    return { reviewer: emptyImage(), worker: emptyImage(), control: emptyImage(), job: emptyImage() };
  }
  const reviewer = headingSection(markdown, 3, "reviewer");
  const worker = headingSection(markdown, 3, "worker");
  if (!reviewer || !worker) {
    throw new Error("deploy/contract.md must contain ### reviewer and ### worker");
  }
  const controlSection = headingSection(markdown, 3, "control");
  const jobSection = headingSection(markdown, 3, "job");
  return {
    reviewer: parseImage(reviewer),
    worker: parseImage(worker),
    control: controlSection ? parseImage(controlSection) : emptyImage(),
    job: jobSection ? parseImage(jobSection) : emptyImage(),
  };
}

function addedLines(previous: string, current: string): string[] {
  const prevLines = new Set(previous.split("\n"));
  return current.split("\n").filter((line) => !prevLines.has(line));
}

export function hasBreakingMarker(previous: string, current: string): boolean {
  return addedLines(previous, current).some((line) => {
    const trimmed = line.trim();
    return /^#{1,6}\s*BREAKING\b/i.test(trimmed) || /(^|\s)BREAKING(\s|:|$)/.test(trimmed);
  });
}

function removedItems(previous: string[], current: string[]): string[] {
  const next = new Set(current);
  return previous.filter((item) => !next.has(item));
}

function addedItems(previous: string[], current: string[]): string[] {
  const prev = new Set(previous);
  return current.filter((item) => !prev.has(item));
}

/** Env GitOps must set: fails process start (`required env`) or chart-only (`gitops env`). */
function gitOpsRequiredEnv(image: ImageContract): string[] {
  return [...image.requiredEnv, ...image.gitOpsEnv];
}

export function removedRequiredFields(previous: ImageContract, current: ImageContract): string[] {
  const removed: string[] = [];
  for (const key of removedItems(gitOpsRequiredEnv(previous), gitOpsRequiredEnv(current))) {
    removed.push(`env ${key}`);
  }
  for (const item of removedItems(previous.requiredConstraints, current.requiredConstraints)) {
    removed.push(`constraint ${item}`);
  }
  for (const port of removedItems(previous.ports, current.ports)) {
    removed.push(`port ${port}`);
  }
  if (previous.runAs && previous.runAs !== current.runAs) removed.push(`user ${previous.runAs}`);
  for (const probe of removedItems(previous.probes, current.probes)) {
    removed.push(`probe ${probe}`);
  }
  if (previous.command && previous.command !== current.command) removed.push(`command ${previous.command}`);
  if (previous.imageTarget && previous.imageTarget !== current.imageTarget) {
    removed.push(`target ${previous.imageTarget}`);
  }
  return removed;
}

function hasRequiredGitOpsChange(previous: ImageContract, current: ImageContract): boolean {
  return (
    addedItems(gitOpsRequiredEnv(previous), gitOpsRequiredEnv(current)).length > 0 ||
    removedItems(gitOpsRequiredEnv(previous), gitOpsRequiredEnv(current)).length > 0 ||
    addedItems(previous.requiredConstraints, current.requiredConstraints).length > 0 ||
    removedItems(previous.requiredConstraints, current.requiredConstraints).length > 0 ||
    addedItems(previous.ports, current.ports).length > 0 ||
    removedItems(previous.ports, current.ports).length > 0 ||
    previous.runAs !== current.runAs ||
    addedItems(previous.probes, current.probes).length > 0 ||
    removedItems(previous.probes, current.probes).length > 0 ||
    previous.command !== current.command ||
    previous.imageTarget !== current.imageTarget
  );
}

function hasOptionalGitOpsChange(previous: ImageContract, current: ImageContract): boolean {
  return (
    addedItems(previous.optionalEnv, current.optionalEnv).length > 0 ||
    removedItems(previous.optionalEnv, current.optionalEnv).length > 0 ||
    addedItems(previous.volumes, current.volumes).length > 0 ||
    removedItems(previous.volumes, current.volumes).length > 0
  );
}

export function classifyBump(previousMarkdown: string | null, currentMarkdown: string): BumpKind {
  if (previousMarkdown === null) return "initial";
  if (hasBreakingMarker(previousMarkdown, currentMarkdown)) return "major";
  const previous = parseContract(previousMarkdown);
  const current = parseContract(currentMarkdown);
  if (
    hasRequiredGitOpsChange(previous.reviewer, current.reviewer) ||
    hasRequiredGitOpsChange(previous.worker, current.worker) ||
    hasRequiredGitOpsChange(previous.control, current.control) ||
    hasRequiredGitOpsChange(previous.job, current.job)
  ) {
    return "major";
  }
  if (
    hasOptionalGitOpsChange(previous.reviewer, current.reviewer) ||
    hasOptionalGitOpsChange(previous.worker, current.worker) ||
    hasOptionalGitOpsChange(previous.control, current.control) ||
    hasOptionalGitOpsChange(previous.job, current.job)
  ) {
    return "minor";
  }
  return "patch";
}

export function nextVersionFrom(latestTag: string | null, bump: BumpKind): string {
  if (bump === "initial" || latestTag === null) return "v1.0.0";
  const parsed = parseSemVerTag(latestTag);
  if (!parsed) return "v1.0.0";
  if (bump === "major") return formatSemVerTag({ major: parsed.major + 1, minor: 0, patch: 0 });
  if (bump === "minor") return formatSemVerTag({ major: parsed.major, minor: parsed.minor + 1, patch: 0 });
  return formatSemVerTag({ major: parsed.major, minor: parsed.minor, patch: parsed.patch + 1 });
}

function requiresEnvBullet(current: ImageContract, key: string): string {
  if (current.requiredEnv.includes(key)) {
    return `- **requires** \`${key}\` (new; missing → crash)`;
  }
  return `- **requires** \`${key}\` (new; GitOps must set; unset → local/dev, no crash)`;
}

function gitOpsBullets(previous: ImageContract, current: ImageContract): string[] {
  const bullets: string[] = [];
  const prevGitOps = gitOpsRequiredEnv(previous);
  const nextGitOps = gitOpsRequiredEnv(current);
  for (const key of addedItems(prevGitOps, nextGitOps)) {
    bullets.push(requiresEnvBullet(current, key));
  }
  for (const key of removedItems(prevGitOps, nextGitOps)) {
    bullets.push(`- **removed** \`${key}\` (was required)`);
  }
  for (const key of addedItems(previous.requiredEnv, current.requiredEnv)) {
    if (previous.gitOpsEnv.includes(key)) {
      bullets.push(`- **process start** \`${key}\` now fails when unset (was GitOps-only)`);
    }
  }
  for (const key of addedItems(previous.gitOpsEnv, current.gitOpsEnv)) {
    if (previous.requiredEnv.includes(key)) {
      bullets.push(`- **process start** \`${key}\` no longer fails when unset (GitOps must still set it)`);
    }
  }
  for (const port of addedItems(previous.ports, current.ports)) {
    bullets.push(`- **port** \`${port}\` (new)`);
  }
  for (const port of removedItems(previous.ports, current.ports)) {
    bullets.push(`- **removed port** \`${port}\``);
  }
  if (previous.runAs !== current.runAs && (previous.runAs || current.runAs)) {
    bullets.push(`- **runAs** \`${previous.runAs || "none"}\` → \`${current.runAs || "none"}\``);
  }
  for (const probe of addedItems(previous.probes, current.probes)) {
    bullets.push(`- **probe** \`${probe}\` (new)`);
  }
  for (const probe of removedItems(previous.probes, current.probes)) {
    bullets.push(`- **removed probe** \`${probe}\``);
  }
  if (previous.command !== current.command && (previous.command || current.command)) {
    bullets.push(`- **command** \`${previous.command || "none"}\` → \`${current.command || "none"}\``);
  }
  if (previous.imageTarget !== current.imageTarget && (previous.imageTarget || current.imageTarget)) {
    bullets.push(`- **image target** \`${previous.imageTarget || "none"}\` → \`${current.imageTarget || "none"}\``);
  }
  for (const item of addedItems(previous.requiredConstraints, current.requiredConstraints)) {
    bullets.push(`- **constraint** \`${item}\` (new; process start fails closed)`);
  }
  for (const item of removedItems(previous.requiredConstraints, current.requiredConstraints)) {
    bullets.push(`- **removed constraint** \`${item}\``);
  }
  for (const key of addedItems(previous.optionalEnv, current.optionalEnv)) {
    bullets.push(`- **optional env** \`${key}\` (new)`);
  }
  for (const key of removedItems(previous.optionalEnv, current.optionalEnv)) {
    bullets.push(`- **removed optional env** \`${key}\``);
  }
  for (const volume of addedItems(previous.volumes, current.volumes)) {
    bullets.push(`- **volume** \`${volume}\` (new)`);
  }
  for (const volume of removedItems(previous.volumes, current.volumes)) {
    bullets.push(`- **removed volume** \`${volume}\``);
  }
  return bullets;
}

function formatGitOpsSection(previousMarkdown: string | null, currentMarkdown: string): string {
  if (previousMarkdown === null) return "none";
  const previous = parseContract(previousMarkdown);
  const current = parseContract(currentMarkdown);
  const reviewer = gitOpsBullets(previous.reviewer, current.reviewer);
  const worker = gitOpsBullets(previous.worker, current.worker);
  const control = gitOpsBullets(previous.control, current.control);
  const job = gitOpsBullets(previous.job, current.job);
  if (reviewer.length === 0 && worker.length === 0 && control.length === 0 && job.length === 0) return "none";
  const reviewerBlock = reviewer.length > 0 ? reviewer.join("\n") : "- none";
  const workerBlock = worker.length > 0 ? worker.join("\n") : "- none";
  const controlBlock = control.length > 0 ? control.join("\n") : "- none";
  const jobBlock = job.length > 0 ? job.join("\n") : "- none";
  return `### reviewer\n${reviewerBlock}\n### worker\n${workerBlock}\n### control\n${controlBlock}\n### job\n${jobBlock}`;
}

function formatBreakingSection(previousMarkdown: string | null, currentMarkdown: string): string {
  if (previousMarkdown === null) return "none";
  const bullets: string[] = [];
  if (hasBreakingMarker(previousMarkdown, currentMarkdown)) {
    bullets.push("- BREAKING marker in deploy/contract.md");
  }
  const previous = parseContract(previousMarkdown);
  const current = parseContract(currentMarkdown);
  for (const image of ["reviewer", "worker", "control", "job"] as const) {
    for (const field of removedRequiredFields(previous[image], current[image])) {
      bullets.push(`- ${image}: removed required ${field}`);
    }
  }
  return bullets.length > 0 ? bullets.join("\n") : "none";
}

export function buildReleaseBody(opts: {
  previousContract: string | null;
  currentContract: string;
  changes: string[];
}): string {
  const gitOps = formatGitOpsSection(opts.previousContract, opts.currentContract);
  const breaking = formatBreakingSection(opts.previousContract, opts.currentContract);
  const changes = opts.changes.length > 0 ? opts.changes.map((line) => `- ${line}`).join("\n") : "- none";
  return `## GitOps\n${gitOps}\n\n## Breaking\n${breaking}\n\n## Changes\n${changes}\n`;
}

export function workflowRebuildsOnTag(yaml: string): boolean {
  const hasTagTrigger = /tags:\s*\["v\*"\]/.test(yaml) || /tags:\s*\n\s*-\s*"v\*"/m.test(yaml);
  if (!hasTagTrigger) return false;
  if (/if:\s*\$\{\{\s*github\.ref_type\s*!=\s*'tag'\s*\}\}/.test(yaml)) return false;
  if (/if:\s*\$\{\{\s*github\.event_name\s*!=\s*'push'\s*\|\|\s*github\.ref_type\s*!=\s*'tag'/.test(yaml)) {
    return false;
  }
  return true;
}

export function shouldSkipImageBuild(refType: string): boolean {
  return refType === "tag";
}

function git(args: string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`);
  }
  return result.stdout.trim();
}

function gitAllowFail(args: string[], cwd: string): string | null {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) return null;
  return result.stdout;
}

export function listSemverTags(repoDir: string): string[] {
  const out = gitAllowFail(["tag", "--list", "v*"], repoDir) ?? "";
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter((tag) => parseSemVerTag(tag))
    .sort((a, b) => compareSemVer(parseSemVerTag(a)!, parseSemVerTag(b)!));
}

export function headSemverTag(repoDir: string): string | null {
  const pointed = gitAllowFail(["tag", "--points-at", "HEAD"], repoDir) ?? "";
  const tags = pointed
    .split("\n")
    .map((line) => line.trim())
    .filter((tag) => parseSemVerTag(tag))
    .sort((a, b) => compareSemVer(parseSemVerTag(a)!, parseSemVerTag(b)!));
  return tags.at(-1) ?? null;
}

export function latestSemverTag(repoDir: string): string | null {
  const tags = listSemverTags(repoDir);
  return tags.at(-1) ?? null;
}

export function contractAt(repoDir: string, ref: string): string | null {
  return gitAllowFail(["show", `${ref}:${CONTRACT_PATH}`], repoDir);
}

export function currentContract(repoDir: string): string {
  return readFileSync(join(repoDir, CONTRACT_PATH), "utf8");
}

export function changesSince(repoDir: string, tag: string | null): string[] {
  const range = tag ? `${tag}..HEAD` : "HEAD";
  const out = tag
    ? (gitAllowFail(["log", "--oneline", range], repoDir) ?? "")
    : (gitAllowFail(["log", "--oneline", "-1"], repoDir) ?? "");
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function computeRelease(repoDir: string): ReleasePlan {
  const current = currentContract(repoDir);
  const headTag = headSemverTag(repoDir);
  if (headTag) {
    const older = listSemverTags(repoDir).filter((tag) => tag !== headTag);
    const previousTag = older.at(-1) ?? null;
    const previous = previousTag ? (contractAt(repoDir, previousTag) ?? "") : null;
    return {
      version: headTag,
      bump: "reuse",
      body: buildReleaseBody({
        previousContract: previous,
        currentContract: current,
        changes: changesSince(repoDir, previousTag),
      }),
    };
  }
  const latest = latestSemverTag(repoDir);
  const previous = latest ? (contractAt(repoDir, latest) ?? "") : null;
  const bump = classifyBump(previous, current);
  return {
    version: nextVersionFrom(latest, bump),
    bump,
    body: buildReleaseBody({
      previousContract: previous,
      currentContract: current,
      changes: changesSince(repoDir, latest),
    }),
  };
}

function repoRoot(cwd = process.cwd()): string {
  return git(["rev-parse", "--show-toplevel"], cwd);
}

interface GiteaTag {
  name?: string;
  commit?: { sha?: string };
  id?: string;
}

export async function publishRelease(opts: {
  serverUrl: string;
  token: string;
  owner: string;
  repo: string;
  sha: string;
  version: string;
  body: string;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}): Promise<{ tagCreated: boolean; releaseCreated: boolean }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = `${opts.serverUrl.replace(/\/+$/, "")}/api/v1/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}`;
  const headers = {
    Authorization: `token ${opts.token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };

  async function request(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text().catch(() => "");
    if (res.status === 403) {
      throw new Error(
        `Gitea API 403 ${method} ${path}. The default Actions token cannot write tags/releases. Do not add a PAT; fix token permissions.`
      );
    }
    return { status: res.status, text };
  }

  const existingTag = await request("GET", `/tags/${encodeURIComponent(opts.version)}`);
  let tagCreated = false;
  if (existingTag.status === 200) {
    const parsed = JSON.parse(existingTag.text) as GiteaTag;
    const sha = parsed.commit?.sha ?? parsed.id ?? "";
    if (sha && sha !== opts.sha) {
      throw new Error(`Refusing to move immutable tag ${opts.version} from ${sha} to ${opts.sha}`);
    }
  } else if (existingTag.status === 404) {
    const created = await request("POST", "/tags", {
      tag_name: opts.version,
      target: opts.sha,
      message: opts.version,
    });
    if (created.status !== 200 && created.status !== 201) {
      throw new Error(`Gitea API POST /tags → ${created.status}: ${created.text}`);
    }
    tagCreated = true;
  } else {
    throw new Error(`Gitea API GET /tags/${opts.version} → ${existingTag.status}: ${existingTag.text}`);
  }

  const existingRelease = await request("GET", `/releases/tags/${encodeURIComponent(opts.version)}`);
  let releaseCreated = false;
  if (existingRelease.status === 200) {
    return { tagCreated, releaseCreated };
  }
  if (existingRelease.status !== 404) {
    throw new Error(
      `Gitea API GET /releases/tags/${opts.version} → ${existingRelease.status}: ${existingRelease.text}`
    );
  }
  const createdRelease = await request("POST", "/releases", {
    tag_name: opts.version,
    target_commitish: opts.sha,
    name: opts.version,
    body: opts.body,
    draft: false,
    prerelease: false,
  });
  if (createdRelease.status !== 200 && createdRelease.status !== 201) {
    throw new Error(`Gitea API POST /releases → ${createdRelease.status}: ${createdRelease.text}`);
  }
  releaseCreated = true;
  return { tagCreated, releaseCreated };
}

export function touchesGitHubWorkflows(repoDir: string, sha = "HEAD"): boolean {
  const out =
    gitAllowFail(
      ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha, "--", ".github/workflows"],
      repoDir
    ) ?? "";
  return (
    out
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean).length > 0
  );
}

/**
 * Build identifier for a candidate image: `<base>-<n>-g<12-hex sha>` where
 * `<n>` is the number of commits in `base..sha` (`v0.0.0` when there is no
 * ancestor tag). Workflow-touching commits bind null (the image job skips
 * the build). The value is only ever a label/status string; it is never
 * pushed as a registry tag.
 */
export function candidateIdentifierForSha(repoDir: string, sha: string): string | null {
  const full = gitAllowFail(["rev-parse", `${sha}^{commit}`], repoDir)?.trim() ?? sha;
  if (touchesGitHubWorkflows(repoDir, full)) return null;
  let base: string | null = null;
  for (const tag of listSemverTags(repoDir)) {
    const commit = peeledCommitForTag(repoDir, tag);
    if (!commit) continue;
    if (spawnSync("git", ["merge-base", "--is-ancestor", commit, full], { cwd: repoDir }).status !== 0) continue;
    if (!base || compareSemVer(parseSemVerTag(tag)!, parseSemVerTag(base)!) > 0) base = tag;
  }
  const commits = (gitAllowFail(["log", "--reverse", "--format=%H", base ? `${base}..${full}` : full], repoDir) ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return describeCandidateIdentifier(base, commits.length, full);
}

export function advertisedNextVersion(repoDir: string, sha = "HEAD"): string | null {
  return candidateIdentifierForSha(repoDir, sha);
}

/** Queries binding the SHA walk to this checkout (one version per commit SHA). */
function shaBindingDeps(repoDir: string) {
  return {
    listTags: () => listSemverTags(repoDir),
    peeledCommit: (tag: string) => peeledCommitForTag(repoDir, tag),
    isAncestor: (commit: string, sha: string) =>
      spawnSync("git", ["merge-base", "--is-ancestor", commit, sha], { cwd: repoDir }).status === 0,
    commitsInRange: (base: string | null, sha: string) =>
      (gitAllowFail(["log", "--reverse", "--format=%H", base ? `${base}..${sha}` : sha], repoDir) ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    contractAt: (ref: string) => contractAt(repoDir, ref),
    touchesWorkflows: (ref: string) => touchesGitHubWorkflows(repoDir, ref),
    classify: classifyBump,
    nextVersion: nextVersionFrom,
    compareMax: (a: string, b: string) => compareSemVer(parseSemVerTag(a)!, parseSemVerTag(b)!),
  };
}

/** Release version assigned at release time: one bump from the newest ancestor
 * semver tag (the base), using the strongest change of any commit in
 * `base..target`, then patch-until-free against all tags. Workflow SHAs bind
 * null, tags never move. */
export function computeReleaseForSha(repoDir: string, sha: string): ReleasePlan | null {
  const full = gitAllowFail(["rev-parse", `${sha}^{commit}`], repoDir)?.trim() ?? sha;
  const binding = describeShaBinding(full, shaBindingDeps(repoDir));
  if (!binding.version) return null;
  if (binding.reuse) {
    return { version: binding.version, bump: "reuse", body: releaseBodyForTag(repoDir, binding.version) };
  }
  const previous = binding.base ? (contractAt(repoDir, binding.base) ?? "") : null;
  const current = contractAt(repoDir, full) ?? currentContract(repoDir);
  const body = buildReleaseBody({
    previousContract: previous,
    currentContract: current,
    changes: changesBetween(repoDir, binding.base, full),
  });
  return {
    version: binding.version,
    bump: (binding.bump ?? classifyBump(previous, current)) as ReleasePlan["bump"],
    body,
  };
}

export function peeledCommitForTag(repoDir: string, tag: string): string | null {
  const out = gitAllowFail(["rev-parse", `${tag}^{commit}`], repoDir);
  const sha = out?.trim() ?? "";
  return sha || null;
}

export type ReleasableSkippedKind = "workflow-only" | "workflow-and-code";

export interface ReleasableSkipped {
  sha: string;
  subject: string;
  kind: ReleasableSkippedKind;
}

export interface ReleasableTarget {
  sha: string;
  version: string;
  alreadyReleased: boolean;
  skipped: ReleasableSkipped[];
}

function subjectForCommit(repoDir: string, sha: string): string {
  const out = gitAllowFail(["log", "-1", "--format=%s", sha], repoDir) ?? "";
  return out.split("\n")[0]?.trim() ?? "";
}

/**
 * A skipped commit touches `.github/workflows` (otherwise it would have a
 * version). It is `workflow-only` when every file it touches lives under
 * `.github/workflows`; any other file makes it `workflow-and-code`, whose
 * code ships with the next code-only commit.
 */
function kindForSkippedCommit(repoDir: string, sha: string): ReleasableSkippedKind {
  const out = gitAllowFail(["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha], repoDir) ?? "";
  const files = out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return files.every((file) => file === ".github/workflows" || file.startsWith(".github/workflows/"))
    ? "workflow-only"
    : "workflow-and-code";
}

/**
 * Newest releasable commit at or below `ref`: the first-parent walk from
 * `ref` back to the newest ancestor semver tag's commit (inclusive) whose
 * `computeReleaseForSha` is non-null. A tagged commit counts (reported via
 * `alreadyReleased`), so with an ancestor tag on the chain there is always a
 * target. Returns null only when nothing on the walk is releasable (no tag
 * and only workflow-touching commits), which the nightly gate reports as
 * `inconclusive` / `missing-case`. Never skips a releasable commit: the walk
 * stops at the first non-null binding, so a releasable target with missing
 * candidates stays `inconclusive` instead of falling back to older code.
 */
export function findReleasableSha(repoDir: string, ref = "HEAD"): ReleasableTarget | null {
  const resolved = gitAllowFail(["rev-parse", `${ref}^{commit}`], repoDir)?.trim();
  if (!resolved) return null;
  const firstParent = (gitAllowFail(["rev-list", "--first-parent", resolved], repoDir) ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (firstParent.length === 0) return null;
  let baseCommit: string | null = null;
  {
    let base: string | null = null;
    for (const tag of listSemverTags(repoDir)) {
      const commit = peeledCommitForTag(repoDir, tag);
      if (!commit) continue;
      if (spawnSync("git", ["merge-base", "--is-ancestor", commit, resolved], { cwd: repoDir }).status !== 0) {
        continue;
      }
      if (!base || compareSemVer(parseSemVerTag(tag)!, parseSemVerTag(base)!) > 0) base = tag;
    }
    baseCommit = base ? peeledCommitForTag(repoDir, base) : null;
  }
  const baseOnChain = baseCommit ? firstParent.includes(baseCommit) : false;
  const walk = baseOnChain && baseCommit ? firstParent.slice(0, firstParent.indexOf(baseCommit) + 1) : firstParent;
  for (let index = 0; index < walk.length; index++) {
    const sha = walk[index]!;
    const plan = computeReleaseForSha(repoDir, sha);
    if (!plan) continue;
    const skipped: ReleasableSkipped[] = walk.slice(0, index).map((skippedSha) => ({
      sha: skippedSha,
      subject: subjectForCommit(repoDir, skippedSha),
      kind: kindForSkippedCommit(repoDir, skippedSha),
    }));
    return { sha, version: plan.version, alreadyReleased: plan.bump === "reuse", skipped };
  }
  // The ancestor tag sits off the first-parent chain, so the walk above never
  // visits it; it is still released, so report it rather than going
  // inconclusive. The skipped list is the whole first-parent walk.
  if (baseCommit && !baseOnChain) {
    const plan = computeReleaseForSha(repoDir, baseCommit);
    if (plan) {
      const skipped: ReleasableSkipped[] = firstParent.map((skippedSha) => ({
        sha: skippedSha,
        subject: subjectForCommit(repoDir, skippedSha),
        kind: kindForSkippedCommit(repoDir, skippedSha),
      }));
      return { sha: baseCommit, version: plan.version, alreadyReleased: plan.bump === "reuse", skipped };
    }
  }
  return null;
}

function changesBetween(repoDir: string, fromTag: string | null, toRef: string): string[] {
  const out = fromTag
    ? (gitAllowFail(["log", "--oneline", `${fromTag}..${toRef}`], repoDir) ?? "")
    : (gitAllowFail(["log", "--oneline", "-1", toRef], repoDir) ?? "");
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function releaseBodyForTag(repoDir: string, tag: string): string {
  const tags = listSemverTags(repoDir);
  const idx = tags.indexOf(tag);
  const previousTag = idx > 0 ? tags[idx - 1] : null;
  const previousContract = previousTag ? (contractAt(repoDir, previousTag) ?? "") : null;
  const current = contractAt(repoDir, tag) ?? "";
  return buildReleaseBody({
    previousContract: previousContract,
    currentContract: current,
    changes: changesBetween(repoDir, previousTag, tag),
  });
}

export type PublishGitHubOutcome = "published" | "already-published" | "skipped";

export interface PublishGitHubResult {
  outcome: PublishGitHubOutcome;
  sha: string;
  /** Tag this call published, confirmed, or (on the legacy skip path) backfilled; null when none. */
  version: string | null;
  tagCreated: boolean;
  releaseCreated: boolean;
  /** True only on the explicit gate-target path, which read back tag + Release after publishing. */
  verified: boolean;
}

/**
 * Local gate-target check: the SHA resolves, does not touch workflows, and
 * `expectedVersion` is the plan version or a later patch in its
 * major/minor (a reuse plan binds exactly its tag). Alone this confers no
 * authority — publication also reruns the remote allocation.
 */
export function validateGateTargetBinding(
  repoDir: string,
  sha: string,
  expectedVersion: string
): { sha: string; plan: ReleasePlan } {
  const version = expectedVersion.trim();
  const parsedVersion = parseSemVerTag(version);
  if (!parsedVersion) {
    throw new Error(`gate version ${JSON.stringify(version)} is not a vX.Y.Z tag`);
  }
  const resolvedSha = gitAllowFail(["rev-parse", `${sha}^{commit}`], repoDir)?.trim() ?? "";
  if (!resolvedSha) throw new Error(`gate target SHA ${sha} does not resolve to a commit`);
  const plan = computeReleaseForSha(repoDir, resolvedSha);
  if (!plan || touchesGitHubWorkflows(repoDir, resolvedSha)) {
    throw new Error(
      `refusing gate publication for ${resolvedSha}: workflow-touching or non-releasable SHA binds no version (expected ${version}); no tag, Release, or backfill will be attempted for this target`
    );
  }
  if (gateVersionOutsidePlan(plan.version, plan.bump, version)) {
    const rangeNote =
      plan.bump === "reuse" ? "" : " (remote allocation may only advance by patch within that major/minor)";
    throw new Error(
      `version mismatch for gate target ${resolvedSha}: expected ${version}, release plan binds ${plan.version}${rangeNote}`
    );
  }
  return { sha: resolvedSha, plan };
}

export async function runPublishGitHub(opts: {
  repoDir: string;
  apiUrl: string;
  token: string;
  owner: string;
  repo: string;
  sha: string;
  /** Gate-verified version for `sha`. When set, publication is bound to this exact pair (see below). */
  expectedVersion?: string;
  /** Tested candidate digests/images the gate ran; required on the gate-verified path. */
  reviewerDigest?: string;
  workerDigest?: string;
  reviewerImage?: string;
  workerImage?: string;
  ghcrBaseUrl?: string;
  ghcrActor?: string;
  override?: { actor: string; actorType?: string; reason: string; allowlist?: string };
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  ghcrFetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}): Promise<PublishGitHubResult> {
  const { repoDir: root, apiUrl, token, owner, repo, sha, fetchImpl } = opts;
  // An override fails before anything is tagged: a disallowed or bot actor,
  // or a missing reason, throws here, ahead of every tag/release call.
  let overrideNote: { actor: string; reason: string } | null = null;
  if (opts.override) {
    const checked = validateEvalSkipOverride({
      skip: true,
      actor: opts.override.actor,
      actorType: opts.override.actorType,
      allowlistRaw: opts.override.allowlist,
      reason: opts.override.reason,
    });
    if (!checked.ok) throw new Error(checked.message);
    if (checked.skipped) overrideNote = { actor: checked.actor ?? "", reason: checked.reason ?? "" };
  }
  // Explicit gate-target publication (the nightly workflow): the caller passes
  // the gate-verified SHA and version as arguments, never via `GITHUB_SHA`
  // (GitHub overwrites that default variable, so it names the workflow
  // dispatch SHA, not the releasable target below HEAD). Any mismatch fails
  // before a single tag/Release/backfill call; a workflow-touching target is
  // a failure here, never the legacy skip+backfill. On success the exact tag
  // and Release are read back independently (even when both already existed)
  // before this returns, so the caller may only then advance `:latest`.
  const expectedVersion = opts.expectedVersion?.trim() ?? "";
  if (expectedVersion) {
    // Recheck before the first release write (override included): local
    // plan + fresh remote allocation must select exactly the bound tuple.
    const local = validateGateTargetBinding(root, sha, expectedVersion);
    const gatePlan = local.plan;
    const resolvedSha = local.sha;
    await assertAllocatedGateTarget({
      targetSha: resolvedSha,
      startVersion: gatePlan.version,
      expectedVersion,
      reviewerDigest: opts.reviewerDigest?.trim() ?? "",
      workerDigest: opts.workerDigest?.trim() ?? "",
      reviewerImage: opts.reviewerImage?.trim() ?? "",
      workerImage: opts.workerImage?.trim() ?? "",
      apiUrl,
      token,
      owner,
      repo,
      ghcrBaseUrl: opts.ghcrBaseUrl,
      ghcrActor: opts.ghcrActor,
      githubFetchImpl: fetchImpl,
      ghcrFetchImpl: opts.ghcrFetchImpl ?? fetchImpl,
    });
    // Publication is bound to the gate-allocated version, which may have
    // advanced by patch past the plan slot above (gatePlan.version). The
    // plan supplies only the bump and the release notes.
    const gateResult = await publishGitHubRelease({
      apiUrl,
      token,
      owner,
      repo,
      sha: resolvedSha,
      version: expectedVersion,
      body: overrideNote ? withOverrideNote(gatePlan.body, overrideNote.actor, overrideNote.reason) : gatePlan.body,
      fetchImpl,
    });
    const verified = await verifyPublishedGitHubRelease({
      apiUrl,
      token,
      owner,
      repo,
      sha: resolvedSha,
      version: expectedVersion,
      fetchImpl,
    });
    const outcome: PublishGitHubOutcome =
      gateResult.tagCreated || gateResult.releaseCreated ? "published" : "already-published";
    console.log(
      `${outcome === "published" ? "Published" : "Confirmed existing"} ${expectedVersion} bump=${gatePlan.bump}${overrideNote ? " override" : ""} tagCreated=${gateResult.tagCreated} releaseCreated=${gateResult.releaseCreated} verified=${verified.sha}`
    );
    return {
      outcome,
      sha: resolvedSha,
      version: expectedVersion,
      tagCreated: gateResult.tagCreated,
      releaseCreated: gateResult.releaseCreated,
      verified: true,
    };
  }
  const plan = computeReleaseForSha(root, sha);
  const latest = latestSemverTag(root);
  if (plan?.bump === "reuse") {
    const result = await publishGitHubRelease({
      apiUrl,
      token,
      owner,
      repo,
      sha,
      version: plan.version,
      body: plan.body,
      fetchImpl,
    });
    console.log(
      `Published ${plan.version} bump=reuse tagCreated=${result.tagCreated} releaseCreated=${result.releaseCreated}`
    );
    const older = listSemverTags(root).filter((tag) => tag !== plan.version);
    const previousLatest = older.at(-1) ?? null;
    if (previousLatest && previousLatest !== plan.version) {
      const tagCommit = peeledCommitForTag(root, previousLatest);
      if (tagCommit) {
        const backfill = await publishGitHubRelease({
          apiUrl,
          token,
          owner,
          repo,
          sha: tagCommit,
          version: previousLatest,
          body: releaseBodyForTag(root, previousLatest),
          makeLatest: false,
          skipMissingRelease: true,
          fetchImpl,
        });
        console.log(
          `Backfilled ${previousLatest} tagCreated=${backfill.tagCreated} releaseCreated=${backfill.releaseCreated}`
        );
      }
    }
    return {
      outcome: result.tagCreated || result.releaseCreated ? "published" : "already-published",
      sha,
      version: plan.version,
      tagCreated: result.tagCreated,
      releaseCreated: result.releaseCreated,
      verified: false,
    };
  }
  if (!plan || touchesGitHubWorkflows(root, sha)) {
    console.log(
      `Skipping ${plan ? `new version ${plan.version}` : "workflow-touching SHA"} on ${sha}; backfilling latest tag if needed`
    );
    let backfilledVersion: string | null = null;
    let backfillTagCreated = false;
    let backfillReleaseCreated = false;
    if (latest) {
      const tagCommit = peeledCommitForTag(root, latest);
      if (tagCommit) {
        const backfill = await publishGitHubRelease({
          apiUrl,
          token,
          owner,
          repo,
          sha: tagCommit,
          version: latest,
          body: releaseBodyForTag(root, latest),
          fetchImpl,
        });
        console.log(`Backfilled ${latest} tagCreated=${backfill.tagCreated} releaseCreated=${backfill.releaseCreated}`);
        backfilledVersion = latest;
        backfillTagCreated = backfill.tagCreated;
        backfillReleaseCreated = backfill.releaseCreated;
      }
    }
    return {
      outcome: "skipped",
      sha,
      version: backfilledVersion,
      tagCreated: backfillTagCreated,
      releaseCreated: backfillReleaseCreated,
      verified: false,
    };
  }
  const result = await publishGitHubRelease({
    apiUrl,
    token,
    owner,
    repo,
    sha,
    version: plan.version,
    body: overrideNote ? withOverrideNote(plan.body, overrideNote.actor, overrideNote.reason) : plan.body,
    fetchImpl,
  });
  console.log(
    `Published ${plan.version} bump=${plan.bump}${overrideNote ? " override" : ""} tagCreated=${result.tagCreated} releaseCreated=${result.releaseCreated}`
  );
  if (latest && latest !== plan.version) {
    const tagCommit = peeledCommitForTag(root, latest);
    if (tagCommit) {
      const backfill = await publishGitHubRelease({
        apiUrl,
        token,
        owner,
        repo,
        sha: tagCommit,
        version: latest,
        body: releaseBodyForTag(root, latest),
        makeLatest: false,
        fetchImpl,
      });
      console.log(`Backfilled ${latest} tagCreated=${backfill.tagCreated} releaseCreated=${backfill.releaseCreated}`);
    }
  }
  return {
    outcome: result.tagCreated || result.releaseCreated ? "published" : "already-published",
    sha,
    version: plan.version,
    tagCreated: result.tagCreated,
    releaseCreated: result.releaseCreated,
    verified: false,
  };
}

async function main(args: string[]): Promise<void> {
  const command = args[0] ?? "next-version";
  const root = repoRoot();
  const flagValue = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
  };
  // Note: `computeRelease` is the legacy HEAD-based derivation kept for the `release-body` /
  // `publish` CLI paths and their pinned tests. `next-version` prints the candidate build
  // identifier (`candidateIdentifierForSha`); `publish-github` and `releasable-sha` use the
  // release-time binding via `computeReleaseForSha`, so the HEAD plan is computed lazily
  // only where it is used.
  if (command === "next-version") {
    const sha = args[1] ?? process.env.GITHUB_SHA ?? "HEAD";
    const version = advertisedNextVersion(root, sha);
    process.stdout.write(`${version ?? ""}\n`);
    return;
  }
  if (command === "releasable-sha") {
    const ref = args[1] ?? "HEAD";
    const target = findReleasableSha(root, ref);
    if (!target) {
      process.stderr.write(`missing-case: no releasable commit at or below ${ref}\n`);
      process.exit(2);
    }
    process.stdout.write(`${JSON.stringify(target, null, 2)}\n`);
    return;
  }
  if (command === "release-body") {
    process.stdout.write(computeRelease(root).body);
    return;
  }
  if (command === "skip-build") {
    process.stdout.write(
      `${shouldSkipImageBuild(process.env.REF_TYPE ?? process.env.GITHUB_REF_TYPE ?? "") ? "yes" : "no"}\n`
    );
    return;
  }
  if (command === "publish") {
    const plan = computeRelease(root);
    const token = process.env.GITHUB_TOKEN || process.env.GITEA_TOKEN;
    const repository = process.env.GITHUB_REPOSITORY;
    const serverUrl = process.env.GITHUB_SERVER_URL || process.env.GITEA_URL;
    const sha = process.env.GITHUB_SHA;
    if (!token) throw new Error("GITHUB_TOKEN is required to publish a release");
    if (!repository?.includes("/")) throw new Error("GITHUB_REPOSITORY is required");
    if (!serverUrl) throw new Error("GITHUB_SERVER_URL is required");
    if (!sha) throw new Error("GITHUB_SHA is required");
    const [owner, repo] = repository.split("/");
    const result = await publishRelease({
      serverUrl,
      token,
      owner,
      repo,
      sha,
      version: plan.version,
      body: plan.body,
    });
    console.log(
      `Published ${plan.version} bump=${plan.bump} tagCreated=${result.tagCreated} releaseCreated=${result.releaseCreated}`
    );
    return;
  }
  if (command === "check-gate-target") {
    process.stdout.write(
      await runCheckGateTargetCli({
        args,
        env: process.env,
        validateLocal: (sha, version) => {
          const local = validateGateTargetBinding(root, sha, version);
          return { sha: local.sha, planVersion: local.plan.version, bump: local.plan.bump };
        },
      })
    );
    return;
  }
  if (command === "verify-github") {
    const token = process.env.GITHUB_TOKEN;
    const repository = process.env.GITHUB_REPOSITORY;
    const apiUrl = process.env.GITHUB_API_URL || "https://api.github.com";
    if (!token) throw new Error("GITHUB_TOKEN is required to verify a release");
    if (!repository?.includes("/")) throw new Error("GITHUB_REPOSITORY is required");
    const [owner, repo] = repository.split("/");
    const targetSha = flagValue("--target-sha") ?? flagValue("--sha");
    const version = flagValue("--version") ?? flagValue("--expected-version");
    if (!targetSha?.trim() || !version?.trim()) {
      throw new Error("verify-github --target-sha <sha> and --version <vX.Y.Z> are both required");
    }
    const verified = await verifyPublishedGitHubRelease({
      apiUrl,
      token,
      owner,
      repo,
      sha: targetSha,
      version,
    });
    console.log(`Verified ${verified.version} at ${verified.sha}`);
    return;
  }
  if (command === "publish-github") {
    const token = process.env.GITHUB_TOKEN;
    const repository = process.env.GITHUB_REPOSITORY;
    const apiUrl = process.env.GITHUB_API_URL || "https://api.github.com";
    if (!token) throw new Error("GITHUB_TOKEN is required to publish a release");
    if (!repository?.includes("/")) throw new Error("GITHUB_REPOSITORY is required");
    const [owner, repo] = repository.split("/");
    // The nightly gate passes its target explicitly: GitHub does not allow a
    // workflow to overwrite the default `GITHUB_SHA`, so that variable names
    // the workflow dispatch SHA even when a step tries to set it to the
    // releasable target below HEAD. Explicit flags win over it entirely.
    const targetSha = flagValue("--target-sha") ?? flagValue("--sha");
    const expectedVersion = flagValue("--version") ?? flagValue("--expected-version");
    if (
      (targetSha !== undefined || expectedVersion !== undefined) &&
      (!targetSha?.trim() || !expectedVersion?.trim())
    ) {
      throw new Error("publish-github --target-sha <sha> and --version <vX.Y.Z> must be passed together");
    }
    const sha = targetSha ?? process.env.GITHUB_SHA;
    if (!sha) throw new Error("GITHUB_SHA is required (or pass --target-sha and --version explicitly)");
    const overrideActor = flagValue("--override-actor");
    const overrideReason = flagValue("--override-reason");
    let override: { actor: string; actorType?: string; reason: string; allowlist?: string } | undefined;
    if (overrideActor !== undefined || overrideReason !== undefined) {
      if (!overrideActor || !overrideReason) {
        throw new Error(
          "publish-github --override-actor and --override-reason are both required for an override release"
        );
      }
      override = {
        actor: overrideActor,
        actorType: flagValue("--override-actor-type"),
        reason: overrideReason,
        allowlist: flagValue("--override-allowlist"),
      };
    }
    await runPublishGitHub({
      repoDir: root,
      apiUrl,
      token,
      owner,
      repo,
      sha,
      ...(targetSha !== undefined ? { expectedVersion } : {}),
      reviewerDigest: flagValue("--reviewer-digest"),
      workerDigest: flagValue("--worker-digest"),
      reviewerImage: flagValue("--reviewer-image") ?? process.env.REVIEWER_IMAGE,
      workerImage: flagValue("--worker-image") ?? process.env.WORKER_IMAGE,
      ghcrBaseUrl: process.env.GHCR_API_URL || undefined,
      ghcrActor: process.env.GITHUB_ACTOR || undefined,
      override,
    });
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
