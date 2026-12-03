/**
 * Sol bearer resolution (split from `pi_sol.ts` for the file-size ratchet).
 * File bearer (`*_FILE`, first token) wins over env; a file bearer expires
 * via the token's own `exp` claim (opaque apart from that claim, signature
 * never verified) while `CHATGPT_OSS_EXPIRES_AT_MS` stays the expiry
 * override for an env-only bearer. Re-read on every model call so a
 * rotated file reaches the next call. Never logs the bearer value.
 */
import { readFileSync } from "node:fs";

/** Bearer env for one inference request (parent-delivered dummy in tests). */
export const PI_SOL_KEY_ENV = "CHATGPT_OSS_ACCESS" as const;

/** Bearer file for one inference request (`*_FILE` re-read wins over env). */
export const PI_SOL_KEY_FILE_ENV = "CHATGPT_OSS_ACCESS_FILE" as const;

/** Optional expiry (ms since epoch) the parent sets beside the bearer. */
export const PI_SOL_EXPIRES_AT_ENV = "CHATGPT_OSS_EXPIRES_AT_MS" as const;

export interface PiSolBearer {
  bearer: string | undefined;
  filePath: string | undefined;
  fileError: string | undefined;
  expiresAtMs: number | undefined;
}

function solBearerExpiresAtMs(bearer: string): number | undefined {
  const parts = bearer.trim().split(".");
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const payload = Buffer.from(parts[1], "base64url").toString("utf8");
    const data = JSON.parse(payload) as { exp?: unknown };
    if (typeof data.exp !== "number" || !Number.isFinite(data.exp)) return undefined;
    return data.exp * 1000;
  } catch {
    return undefined;
  }
}

export function resolvePiSolBearer(
  env: Record<string, string | undefined> = process.env,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8")
): PiSolBearer {
  const filePath = env[PI_SOL_KEY_FILE_ENV]?.trim() ? env[PI_SOL_KEY_FILE_ENV]!.trim() : undefined;
  let fileBearer: string | undefined;
  let fileError: string | undefined;
  if (filePath) {
    try {
      const text = readFile(filePath);
      fileBearer = text.trim() ? text.trim().split(/\s+/)[0] : undefined;
      if (!fileBearer) fileError = "empty";
    } catch (err) {
      fileError = (err instanceof Error ? err.message : String(err)).slice(0, 120);
    }
    if (fileBearer) {
      return { bearer: fileBearer, filePath, fileError: undefined, expiresAtMs: solBearerExpiresAtMs(fileBearer) };
    }
    if (fileError === undefined) fileError = "empty";
  }
  const envBearer = env[PI_SOL_KEY_ENV]?.trim() ? env[PI_SOL_KEY_ENV]!.trim() : undefined;
  return { bearer: envBearer, filePath, fileError, expiresAtMs: readSolExpiry(env) };
}

function readSolExpiry(env: Record<string, string | undefined>): number | undefined {
  const raw = env[PI_SOL_EXPIRES_AT_ENV]?.trim();
  if (!raw) return undefined;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Missing-bearer message. Never includes the bearer value. */
export function piSolMissingKeyMessage(filePath?: string, fileError?: string): string {
  if (filePath) {
    return (
      `${PI_SOL_KEY_FILE_ENV} is missing, unreadable, or empty (${filePath}` +
      `${fileError ? `: ${fileError.slice(0, 120)}` : ""}) and ${PI_SOL_KEY_ENV} is not set: ` +
      `refusing the Sol request (provider auth failure)`
    );
  }
  return `${PI_SOL_KEY_ENV} is not set: refusing the Sol request (provider auth failure)`;
}
