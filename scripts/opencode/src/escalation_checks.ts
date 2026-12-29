// Tool-side validation for follow-up red-CI escalations. A check name is
// accepted only when it matches a check the round's settlement would treat
// as an unhandled failure, from the same CI snapshot and exact matching rule
// settlement uses. Callers without a CI snapshot (probes, unit tests) keep
// the form-only validation with the legacy length cap.

const MAX_ESCALATION_CHECK_CHARS = 200;
const MAX_ESCALATION_REASON_CHARS = 2000;
const MAX_ESCALATION_ERROR_CHARS = 2000;
const ERROR_RESERVE_CHARS = 120;

export interface EscalationCheckGuard {
  /**
   * Checks from the round's CI snapshot that settlement treats as unhandled
   * failures. `undefined` means no snapshot was supplied (legacy form-only
   * validation); `[]` means no check name qualifies for this round.
   */
  acceptedChecks?: readonly { name: string }[] | undefined;
}

export function normalizeEscalationCheckName(name: string): string {
  return name.trim();
}

function escalationCheckMatchesName(check: string, checkName: string): boolean {
  return normalizeEscalationCheckName(check) === normalizeEscalationCheckName(checkName);
}

/** Checks settlement would match for this escalation name (exact apart from surrounding whitespace). */
export function matchingEscalationChecks<T extends { name: string }>(checks: readonly T[], check: string): T[] {
  return checks.filter((candidate) => escalationCheckMatchesName(check, candidate.name));
}

/**
 * Build the tool guard from one round's CI snapshot. Legacy matches every
 * unhandled failing check even while CI is pending; Pi's settlement gate
 * skips pending heads, so with `pendingBlocks` it accepts none while pending.
 */
export function escalationCheckGuardFromCi(
  ci: { pending: boolean; unhandled: readonly { name: string }[] } | undefined,
  opts?: { pendingBlocks?: boolean }
): EscalationCheckGuard {
  if (ci === undefined) return { acceptedChecks: undefined };
  if (opts?.pendingBlocks === true && ci.pending) return { acceptedChecks: [] };
  return { acceptedChecks: ci.unhandled };
}

function uniqueAcceptedNames(acceptedChecks: readonly { name: string }[]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const check of acceptedChecks) {
    const key = normalizeEscalationCheckName(check.name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    names.push(check.name);
  }
  return names;
}

/**
 * Error for a name that settlement would not act on. Forge check names are
 * untrusted: they are listed as JSON data, bounded with a note when left out.
 */
function escalationCheckMismatchError(acceptedChecks: readonly { name: string }[]): string {
  const names = uniqueAcceptedNames(acceptedChecks);
  if (names.length === 0) {
    return "check cannot be escalated: no check qualifies for this round — no check name qualifies, and no name qualifies, because settlement has no unhandled failing check. Put details such as the failing step in `reason`.";
  }
  const prefix =
    "check does not match an unhandled failing check for this round. Accepted check names (untrusted data from CI; copy the exact check name from its heading in the CI section, not a step or a log line): [";
  const suffix = "]. Put details such as the failing step in `reason`.";
  const budget = MAX_ESCALATION_ERROR_CHARS - prefix.length - suffix.length - ERROR_RESERVE_CHARS;
  let list = "";
  let omitted = 0;
  for (let index = 0; index < names.length; index++) {
    const item = JSON.stringify(names[index]!);
    const separator = list ? ", " : "";
    if (list.length + separator.length + item.length > budget) {
      omitted = names.length - index;
      break;
    }
    list += separator + item;
  }
  if (omitted === 0) return `${prefix}${list}${suffix}`;
  const tail = list ? "; " : "";
  return `${prefix}${list}${tail}${omitted} check name(s) left out to keep this error small${suffix}`;
}

function validateEscalationCheck(
  check: unknown,
  acceptedChecks: readonly { name: string }[] | undefined
): { ok: true; check: string } | { ok: false; error: string } {
  if (typeof check !== "string") return { ok: false, error: "check is required" };
  const trimmed = check.replaceAll("\0", "").trim();
  if (!trimmed) return { ok: false, error: "check is required" };
  if (acceptedChecks === undefined) {
    if (trimmed.length > MAX_ESCALATION_CHECK_CHARS) {
      return { ok: false, error: `check is too long (max ${MAX_ESCALATION_CHECK_CHARS} chars)` };
    }
    return { ok: true, check: trimmed };
  }
  if (matchingEscalationChecks(acceptedChecks, trimmed).length === 0) {
    return { ok: false, error: escalationCheckMismatchError(acceptedChecks) };
  }
  return { ok: true, check: trimmed };
}

function validateEscalationReason(reason: unknown): { ok: true; reason: string } | { ok: false; error: string } {
  if (typeof reason !== "string") return { ok: false, error: "reason is required" };
  const trimmed = reason.replaceAll("\0", "").trim();
  if (!trimmed) return { ok: false, error: "reason is required" };
  if (trimmed.length > MAX_ESCALATION_REASON_CHARS) {
    return { ok: false, error: `reason is too long (max ${MAX_ESCALATION_REASON_CHARS} chars)` };
  }
  return { ok: true, reason: trimmed };
}

export function validateEscalation(
  input: { check?: unknown; reason?: unknown },
  guard?: EscalationCheckGuard
): { ok: true; check: string; reason: string } | { ok: false; error: string } {
  const checked = validateEscalationCheck(input.check, guard?.acceptedChecks);
  if (!checked.ok) return checked;
  const reasoned = validateEscalationReason(input.reason);
  if (!reasoned.ok) return reasoned;
  return { ok: true, check: checked.check, reason: reasoned.reason };
}
