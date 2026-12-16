/**
 * Untrusted-text sanitizers shared by the board proxies
 * (`board_device_login.ts`, `board_sol_signin.ts`) and control's Sol sign-in
 * handler (`sol_signin.ts`).
 *
 * Dependency-free so both the router and control bundles can import it. One
 * implementation of the control-character scan, code, URL, and loopback
 * checks leaves one edit site for the next validation change.
 */

export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Trimmed, non-empty text without control characters, capped at `max` characters. */
export function asSafeString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || hasControlChars(trimmed)) return undefined;
  return trimmed.slice(0, max);
}

const SAFE_CODE_PATTERN = /^[a-z0-9_]{1,64}$/;
const USER_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const HTTP_URL_PATTERN = /^https?:\/\/[^\s"'<>]+$/i;
const LOOPBACK_REDIRECT_PATTERN = /^http:\/\/127\.0\.0\.1:(\d+)\/auth\/callback$/;

function asCode(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length > 64 || !pattern.test(trimmed)) return undefined;
  return trimmed;
}

/** Lowercase snake_case refusal/state code from control. */
export function asSafeCode(value: unknown): string | undefined {
  return asCode(value, SAFE_CODE_PATTERN);
}

/** Device-login user code (`CODE-1234`): alphanumeric with hyphens. */
export function asUserCode(value: unknown): string | undefined {
  return asCode(value, USER_CODE_PATTERN);
}

/** Trimmed http(s) URL with no control characters and a parseable protocol. */
export function asSafeUrl(value: unknown): string | undefined {
  const trimmed = asSafeString(value, 2048);
  if (!trimmed || !HTTP_URL_PATTERN.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  return trimmed;
}

/** Exact `http://127.0.0.1:<port>/auth/callback` redirect chosen for one attempt. */
export function asLoopbackRedirect(value: unknown): string | undefined {
  const trimmed = asSafeString(value, 2048);
  if (!trimmed) return undefined;
  const port = LOOPBACK_REDIRECT_PATTERN.exec(trimmed)?.[1];
  if (!port) return undefined;
  const parsedPort = Number.parseInt(port, 10);
  if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65_535) return undefined;
  return trimmed;
}
