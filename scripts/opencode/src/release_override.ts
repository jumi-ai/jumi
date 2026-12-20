/**
 * Manual eval-skip override rule for the nightly release: the allowlisted
 * actor check (`RELEASE_OVERRIDE_ACTORS`, default `kirmanak`, bots never),
 * the release-notes prefix, and the rolling-issue comment shape. Split out
 * of `nightly_release.ts` so the verdict provenance check in
 * `release_resume.ts` applies exactly today's rule when it resumes an
 * override reservation, without a circular import.
 */

/** Default allowlist for the manual eval-skip override (`RELEASE_OVERRIDE_ACTORS` repo variable). */
export const OVERRIDE_ACTORS_DEFAULT = "kirmanak";

/** Parse the `RELEASE_OVERRIDE_ACTORS` repo variable (comma-separated logins). */
export function parseOverrideActors(raw: string | undefined | null): string[] {
  return (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Allowlist in force: the variable, or the default when it is unset or empty. */
export function overrideActors(raw: string | undefined | null): string[] {
  const parsed = parseOverrideActors(raw);
  return parsed.length > 0 ? parsed : [OVERRIDE_ACTORS_DEFAULT];
}

/** Bots can never skip evals, whatever the allowlist says. */
export function isBotActor(actor: string, actorType?: string): boolean {
  if ((actorType ?? "").trim().toLowerCase() === "bot") return true;
  return /\[bot\]$/i.test(actor.trim());
}

/** Case-insensitive allowlist check; bots are refused before it is consulted. */
export function isOverrideActorAllowed(
  actor: string,
  allowlistRaw: string | undefined | null,
  actorType?: string
): boolean {
  const login = actor.trim();
  if (!login || isBotActor(login, actorType)) return false;
  const allowed = new Set(overrideActors(allowlistRaw).map((entry) => entry.toLowerCase()));
  return allowed.has(login.toLowerCase());
}

export type EvalSkipValidation =
  { ok: true; skipped: boolean; actor?: string; reason?: string } | { ok: false; message: string };

/**
 * Gate the manual eval skip: without `skip` the night runs as usual; with it
 * the actor must be allowlisted (never a bot) and the reason non-empty.
 * The workflow runs this before anything is tagged.
 */
export function validateEvalSkipOverride(opts: {
  skip: boolean;
  actor: string;
  actorType?: string;
  allowlistRaw?: string | null;
  reason?: string;
}): EvalSkipValidation {
  if (!opts.skip) return { ok: true, skipped: false };
  const actor = opts.actor.trim();
  const reason = opts.reason ?? "";
  if (!actor) return { ok: false, message: "eval skip refused: no actor" };
  if (isBotActor(actor, opts.actorType)) return { ok: false, message: `eval skip refused for bot actor ${actor}` };
  if (!reason.trim()) return { ok: false, message: "eval skip needs a non-empty reason" };
  if (!isOverrideActorAllowed(actor, opts.allowlistRaw, opts.actorType)) {
    return { ok: false, message: `eval skip refused for actor ${actor}: not in RELEASE_OVERRIDE_ACTORS` };
  }
  return { ok: true, skipped: true, actor, reason };
}

/** First line of an override release's notes: who skipped the evals and why, verbatim. */
export function buildOverrideReleasePrefix(actor: string, reason: string): string {
  return `Evals skipped by @${actor.trim()}: ${reason}`;
}

/** Override release notes: the skip line first, then the usual contract body. */
export function withOverrideNote(body: string, actor: string, reason: string): string {
  return `${buildOverrideReleasePrefix(actor, reason)}\n\n${body}`;
}

/** Override comment on the rolling issue: links the release, and the issue stays open. */
export function buildOverrideIssueComment(opts: {
  version: string;
  headSha: string;
  actor: string;
  reason: string;
  runUrl: string;
}): string {
  return (
    `Override release: ${opts.version} for ${opts.headSha.trim().toLowerCase()} ` +
    `by @${opts.actor.trim()}: ${opts.reason}\nrun: ${opts.runUrl.trim()}\n`
  );
}

/** An override never opens or closes the rolling issue: comment when one is open. */
export function decideOverrideIssueAction(existingOpen: boolean): "comment" | "none" {
  return existingOpen ? "comment" : "none";
}
