/**
 * Process-local remembered bodies and ETags for conditional GitHub GETs.
 *
 * `getRepo` and `getRepoFile` still ask GitHub on every call; when an earlier
 * identical read returned an `ETag`, the next read sends it as `If-None-Match`
 * and replays the remembered body only on a 304. An entry is keyed by the
 * request URL and the access token resolved for that request, so a rotated
 * installation token starts fresh. The token is never logged or exported.
 * Entries live only in memory, per `GithubAPI` instance, with no TTL: every
 * read still asks GitHub. The 200 most recently used entries are kept.
 */

export const GITHUB_CONDITIONAL_MAX_ENTRIES = 200;

type RememberedGithubResponse = {
  readonly etag: string;
  readonly body: unknown;
};

function entryKey(url: string, token: string): string {
  return `${url}\u0000${token}`;
}

export class GithubConditionalStore {
  private readonly entries = new Map<string, RememberedGithubResponse>();

  /**
   * The remembered response for this exact URL and access token, marked most
   * recently used, or undefined. The returned body is a copy so a caller that
   * mutates it cannot change a later replay.
   */
  lookup(url: string, token: string): RememberedGithubResponse | undefined {
    const key = entryKey(url, token);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { etag: entry.etag, body: structuredClone(entry.body) };
  }

  /** Remember a 200 response body and its ETag, evicting past the entry bound. */
  remember(url: string, token: string, etag: string, body: unknown): void {
    const trimmed = etag.trim();
    if (!trimmed) {
      this.forget(url, token);
      return;
    }
    const key = entryKey(url, token);
    this.entries.delete(key);
    this.entries.set(key, { etag: trimmed, body: structuredClone(body) });
    while (this.entries.size > GITHUB_CONDITIONAL_MAX_ENTRIES) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  /** Drop the entry for this URL and access token (a 200 without an ETag). */
  forget(url: string, token: string): void {
    this.entries.delete(entryKey(url, token));
  }
}
