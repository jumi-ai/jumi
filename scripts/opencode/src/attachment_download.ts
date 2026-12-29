/** Policy-aware, redirect-safe attachment downloads. Both forge adapters share this. */

const MAX_ATTACHMENT_REDIRECTS = 20;

/**
 * Caller's explicit download policy for one attachment fetch.
 *
 * Downloads default to anonymous. `listed` is true only when this exact
 * fetch URL came from a successful issue or comment attachment listing for
 * the work being staged; on Gitea that decision lets the adapter send its
 * token to the configured origin. GitHub has no attachment listing and always
 * downloads anonymously.
 */
export interface AttachmentDownloadOptions {
  listed?: boolean;
}

type AttachmentFetch = (url: string, init: RequestInit) => Promise<Response>;

interface FetchAttachmentOptions {
  /** Explicit listed-asset decision for the initial URL. */
  listed?: boolean;
  /** Authorization header value available to a listed URL on `origin`. */
  authorization?: string;
  /** Configured forge origin (scheme + host + effective port). */
  origin?: string;
  /** Headers for every hop; Authorization is managed by the helper. */
  headers?: Record<string, string>;
  /** Fetch implementation for each hop; defaults to the global fetch. */
  fetch?: AttachmentFetch;
}

/** A listed asset's fetch URL is usable only when it is an absolute http(s) URL. */
export function usableListedFetchUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (!parsed.hostname) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

/** Normalized origin (`scheme://host[:port]` with default ports implied). */
export function attachmentOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function sameAttachmentOrigin(url: string, origin: string | undefined): boolean {
  const configured = attachmentOrigin(origin ?? "");
  if (!configured) return false;
  const target = attachmentOrigin(url);
  return target !== undefined && target === configured;
}

function isAttachmentRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function discardRedirectBody(res: Response): void {
  try {
    void res.body?.cancel().catch(() => undefined);
  } catch {
    // Best effort: a redirect body is not needed.
  }
}

/**
 * Fetch an attachment URL with explicit redirect handling.
 *
 * Authorization is sent only when the initial URL carried the explicit
 * `listed` decision, an authorization value was supplied, and the URL
 * matches the configured origin (scheme, host and effective port). A
 * same-origin redirect retains authorization only while that original
 * decision held; a cross-origin hop drops it for that hop and every later
 * request in the chain, even if a later redirect returns to the origin.
 */
export async function fetchAttachment(url: string, opts: FetchAttachmentOptions = {}): Promise<Response> {
  const doFetch: AttachmentFetch = opts.fetch ?? ((target, init) => fetch(target, init));
  const baseHeaders = opts.headers ?? {};
  const authorization = opts.authorization;
  let authorized =
    opts.listed === true &&
    typeof authorization === "string" &&
    authorization.length > 0 &&
    sameAttachmentOrigin(url, opts.origin);
  let currentUrl = url;
  for (let redirects = 0; ; redirects += 1) {
    const headers: Record<string, string> = { ...baseHeaders };
    if (authorized && authorization) headers.Authorization = authorization;
    const init: RequestInit = { method: "GET", redirect: "manual" };
    if (Object.keys(headers).length > 0) init.headers = headers;
    const res = await doFetch(currentUrl, init);
    if (!isAttachmentRedirect(res.status)) return res;
    const location = res.headers.get("location");
    if (!location) return res;
    let next: URL;
    try {
      next = new URL(location, currentUrl);
    } catch {
      return res;
    }
    discardRedirectBody(res);
    if (redirects >= MAX_ATTACHMENT_REDIRECTS) {
      throw new Error(`attachment download exceeded ${MAX_ATTACHMENT_REDIRECTS} redirects`);
    }
    currentUrl = next.href;
    authorized = authorized && sameAttachmentOrigin(currentUrl, opts.origin);
  }
}
