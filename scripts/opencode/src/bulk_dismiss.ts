import { isUniqueViolation, type KickLogRecord, type ReviewJobStore } from "./review_jobs.ts";
import type { RouterSitRecord, RouterSitStore } from "./router_sits.ts";
import { errorMessage } from "./util/error.ts";

/**
 * Operator board dismissal-only snapshot clear.
 *
 * Separate from bulk requeue: this operation only removes sits whose board
 * action is to remove themselves (`not-labeled`, `no-closer`,
 * `no-write-access`, `foreign-branch`) from one forge, from an explicit
 * snapshot of visible coordinates and decision timestamps. It never queues a
 * job, never clears a skip latch, never dismisses a push confirmation, and
 * never touches the forge. Only the owning factory may delete rows, and only
 * by the store's conditional delete matching coordinates, reason, and
 * decision timestamp.
 */

export const BOARD_DISMISS_PATH = "/api/board/kick/bulk-dismiss";
export const BOARD_DISMISSAL_PATH = BOARD_DISMISS_PATH;

/** Accepted route spellings. The canonical path is forwarded over the peer hop. */
export const BOARD_DISMISS_PATHS: ReadonlySet<string> = new Set([
  BOARD_DISMISS_PATH,
  "/api/board/kick/dismiss",
  "/api/board/kick/bulk-dismissal",
  "/api/board/kick/dismiss-snapshot",
  "/api/board/kick/dismiss/bulk",
  "/api/board/kick/clear-dismissal",
  "/api/board/kick/bulk-clear",
  "/api/board/bulk-dismiss",
  "/api/board/dismiss-snapshot",
  "/api/board/dismiss",
  "/api/board/dismissal",
]);

export function isBoardDismissPath(pathname: string): boolean {
  const normalized = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return BOARD_DISMISS_PATHS.has(normalized);
}

/** Bounded batch size: a dismissal request carries at most this many snapshot rows. */
export const BOARD_DISMISS_MAX_ITEMS = 20;
export const BOARD_BULK_DISMISS_MAX_ITEMS = BOARD_DISMISS_MAX_ITEMS;
export const BOARD_DISMISSAL_MAX_ITEMS = BOARD_DISMISS_MAX_ITEMS;

/** Peer forge name. Mirrors board.ts PEER_FORGE without importing it. */
const DISMISS_PEER_FORGE = "github";

/** Peer dismissal hop budget: a slow peer must not hang the homelab clear. */
const DISMISS_PEER_TIMEOUT_MS = 15_000;

/** Peer dismissal response cap: a compromised peer must not spike memory per batch. */
const DISMISS_PEER_MAX_BYTES = 1_048_576;

/** Catalog fragment so the board page invalidates when dismissal rules change. */
export const DISMISS_CATALOG_SUFFIX = `dismiss-v1:${BOARD_DISMISS_MAX_ITEMS}:${DISMISS_PEER_FORGE}`;
export const BULK_DISMISS_CATALOG_SUFFIX = DISMISS_CATALOG_SUFFIX;
export const DISMISSAL_CATALOG_SUFFIX = DISMISS_CATALOG_SUFFIX;

export const BOARD_DISMISSAL_REASONS = ["foreign-branch", "no-closer", "no-write-access", "not-labeled"] as const;

export type BoardDismissalReason = (typeof BOARD_DISMISSAL_REASONS)[number];

const DISMISSAL_REASON_SET = new Set<string>(BOARD_DISMISSAL_REASONS);

/** True only for the four row-removal sits. Unknown, stuck, push, and review reasons fail closed. */
export function isDismissalSitReason(reason: string | null | undefined): reason is BoardDismissalReason {
  return typeof reason === "string" && DISMISSAL_REASON_SET.has(reason);
}

export const DISMISSAL_REASON_LABELS: Record<BoardDismissalReason, string> = {
  "foreign-branch": "foreign branch",
  "no-closer": "no closer",
  "no-write-access": "no write access",
  "not-labeled": "not labeled",
};

interface DismissItem {
  owner: string;
  repo: string;
  number: number;
  decidedAt: number;
}

type SnapshotEntry =
  | { ok: true; item: DismissItem }
  | { ok: false; owner: string; repo: string; number: number; decidedAt?: number; error: string };

interface ParsedDismissBody {
  forge: string;
  reason: BoardDismissalReason;
  idempotencyKey: string;
  entries: SnapshotEntry[];
}

function strField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numField(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return undefined;
}

function timestampField(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    if (Number.isSafeInteger(n)) return n;
  }
  return undefined;
}

function malformed(owner: string, repo: string, number: number, error: string, decidedAt?: number): SnapshotEntry {
  return { ok: false, owner, repo, number, ...(decidedAt !== undefined ? { decidedAt } : {}), error };
}

function parseSnapshotEntry(value: unknown, effectiveForge: string, reason: BoardDismissalReason): SnapshotEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return malformed("", "", 0, "malformed snapshot entry: expected an object");
  }
  const rec = value as Record<string, unknown>;
  const owner = strField(rec.owner).trim();
  const repo = strField(rec.repo).trim();
  const number =
    numField(rec.number) ??
    numField(rec.prNumber) ??
    numField(rec.pr_number) ??
    numField(rec.issueNumber) ??
    numField(rec.issue_number);
  const n = number ?? 0;
  const rawDecidedAt = rec.decidedAt ?? rec.decided_at ?? rec.decisionTimestamp ?? rec.decision_timestamp;
  const decidedAt = timestampField(rawDecidedAt);
  const rawReason = rec.reason;
  if (rawReason !== undefined && rawReason !== null && rawReason !== "") {
    if (typeof rawReason !== "string" || rawReason.trim() !== reason) {
      return malformed(owner, repo, n, `item reason does not match the confirmed reason ${reason}`, decidedAt);
    }
  }
  const rawForge = rec.forge;
  if (rawForge !== undefined && rawForge !== null && rawForge !== "") {
    if (typeof rawForge !== "string") return malformed(owner, repo, n, "item forge is malformed", decidedAt);
    const itemForge = rawForge.trim().toLowerCase();
    if (itemForge !== effectiveForge.toLowerCase()) {
      return malformed(owner, repo, n, "item forge does not match the confirmed forge", decidedAt);
    }
  }
  const rawKick = rec.kick;
  if (rawKick !== undefined && rawKick !== null && rawKick !== "") {
    let kickId = "";
    if (typeof rawKick === "string") kickId = rawKick.trim();
    else if (typeof rawKick === "object" && !Array.isArray(rawKick)) {
      const nested = (rawKick as Record<string, unknown>).kick;
      if (typeof nested === "string") kickId = nested.trim();
      else return malformed(owner, repo, n, "item kick is malformed", decidedAt);
    } else return malformed(owner, repo, n, "item kick is malformed", decidedAt);
    if (kickId !== "sit-clear") {
      return malformed(owner, repo, n, "item kick is not the dismissal-only sit clear", decidedAt);
    }
  }
  const rawKind = rec.kind;
  if (rawKind !== undefined && rawKind !== null && rawKind !== "") {
    if (typeof rawKind !== "string" || rawKind.trim().toLowerCase() !== "sit") {
      return malformed(owner, repo, n, "item kind is not a sit", decidedAt);
    }
  }
  if (!owner) return malformed(owner, repo, n, "missing owner", decidedAt);
  if (!repo) return malformed(owner, repo, n, "missing repo", decidedAt);
  if (number === undefined) return malformed(owner, repo, n, "missing number", decidedAt);
  if (decidedAt === undefined) return malformed(owner, repo, number, "missing or invalid decidedAt");
  return { ok: true, item: { owner, repo, number, decidedAt } };
}

function parseDismissBody(
  body: unknown,
  headerIdempotencyKey: string,
  localForge: string
): ParsedDismissBody | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "expected a JSON object" };
  const rec = body as Record<string, unknown>;
  const rawForge = rec.forge;
  if (rawForge !== undefined && rawForge !== null && typeof rawForge !== "string") {
    return { error: "invalid forge" };
  }
  const forge = typeof rawForge === "string" ? rawForge.trim().toLowerCase() : "";
  const rawReason = rec.reason;
  if (typeof rawReason !== "string" || rawReason.trim() === "") return { error: "missing reason" };
  const reason = rawReason.trim();
  if (!isDismissalSitReason(reason)) {
    return { error: `reason ${JSON.stringify(reason)} is not a dismissal-only reason` };
  }
  const rawItems = rec.items ?? rec.snapshot ?? rec.candidates ?? rec.rows;
  if (!Array.isArray(rawItems)) return { error: "missing items" };
  if (rawItems.length === 0) return { error: "missing items" };
  if (rawItems.length > BOARD_DISMISS_MAX_ITEMS) {
    return { error: `too many items (max ${BOARD_DISMISS_MAX_ITEMS})` };
  }
  const effectiveForge = forge !== "" ? forge : localForge || "gitea";
  const entries = rawItems.map((entry) => parseSnapshotEntry(entry, effectiveForge, reason));
  // A structurally malformed payload with no usable entry is a client error,
  // never a partial snapshot. A mixed payload with some valid rows still
  // refuses the bad entry in its result without deleting a different group.
  if (!entries.some((entry) => entry.ok)) {
    const first = entries.find((entry): entry is Extract<SnapshotEntry, { ok: false }> => !entry.ok);
    return { error: first?.error ?? "malformed snapshot entry" };
  }
  const idempotencyKey = (
    headerIdempotencyKey ||
    strField(rec.idempotencyKey) ||
    strField(rec.idempotency_key) ||
    strField(rec["idempotency-key"])
  ).trim();
  if (idempotencyKey === "") return { error: "missing idempotencyKey" };
  return { forge, reason, idempotencyKey, entries };
}

function snapshotFingerprint(forge: string, reason: string, entries: SnapshotEntry[]): string {
  const parts = entries.map((entry) =>
    entry.ok
      ? [entry.item.owner.toLowerCase(), entry.item.repo.toLowerCase(), entry.item.number, entry.item.decidedAt].join(
          "/"
        )
      : ["invalid", entry.owner.toLowerCase(), entry.repo.toLowerCase(), entry.number, entry.error].join("/")
  );
  return JSON.stringify([forge.toLowerCase(), reason, parts]);
}

type DismissResultStatus = "removed" | "refused" | "remaining" | "unknown";

interface DismissRowResult {
  owner: string;
  repo: string;
  number: number;
  decidedAt?: number;
  status: DismissResultStatus;
  code: string;
  reason: string;
}

interface DismissRefusal {
  owner: string;
  repo: string;
  number: number;
  decidedAt?: number;
  code: string;
  reason: string;
}

const DISMISS_REPLAY_PREFIX = "dismiss-v1:";

function dismissJson(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

type DismissFetchFn = (input: string, init?: RequestInit) => Promise<Response>;

function dismissPeerUrlOf(peerUrl: string, forwardPath: string): string | undefined {
  const trimmed = peerUrl.trim();
  if (trimmed === "") return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  try {
    const path = isBoardDismissPath(forwardPath) ? forwardPath : BOARD_DISMISS_PATH;
    return new URL(path, parsed.toString()).toString();
  } catch {
    return undefined;
  }
}

async function readCappedDismissBody(response: Response): Promise<{ text: string; tooLarge: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) {
    try {
      const text = await response.text();
      if (text.length > DISMISS_PEER_MAX_BYTES) return { text: "", tooLarge: true };
      return { text, tooLarge: false };
    } catch {
      return { text: "", tooLarge: true };
    }
  }
  const chunks: Uint8Array[] = [];
  let seen = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    seen += value.byteLength;
    if (seen > DISMISS_PEER_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return { text: "", tooLarge: true };
    }
    chunks.push(value);
  }
  try {
    return { text: new TextDecoder().decode(Buffer.concat(chunks)), tooLarge: false };
  } catch {
    return { text: "", tooLarge: true };
  }
}

const dismissLocks = new WeakMap<object, Map<string, Promise<void>>>();

async function withStoreKeyLock<T>(store: object, key: string, fn: () => Promise<T>): Promise<T> {
  if (!key) return fn();
  let locks = dismissLocks.get(store);
  if (!locks) {
    locks = new Map();
    dismissLocks.set(store, locks);
  }
  const prior = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prior.then(() => gate);
  locks.set(key, tail);
  await prior.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}

function replayDismissPrior(
  prior: KickLogRecord,
  expectedKick: string,
  expectedFingerprint: string
): { status: number; body: Record<string, unknown> } | undefined {
  if (prior.kick !== expectedKick || prior.commit !== expectedFingerprint) return undefined;
  if (!prior.result.startsWith(DISMISS_REPLAY_PREFIX)) return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(prior.result.slice(DISMISS_REPLAY_PREFIX.length));
  } catch {
    return undefined;
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return undefined;
  const rec = decoded as Record<string, unknown>;
  if (typeof rec.status !== "number" || !Number.isInteger(rec.status)) return undefined;
  if (!rec.body || typeof rec.body !== "object" || Array.isArray(rec.body)) return undefined;
  return { status: rec.status, body: { ...(rec.body as Record<string, unknown>), deduped: true } };
}

async function forwardDismissToPeer(
  parsed: ParsedDismissBody,
  opts: {
    actor: string;
    peerUrl: string;
    peerToken: string;
    fetchFn: DismissFetchFn;
    peerTimeoutMs: number;
    forwardPath: string;
    logger: (message: string) => void;
  }
): Promise<Response> {
  const { actor, logger } = opts;
  const forwardItems = parsed.entries.map((entry) =>
    entry.ok
      ? {
          owner: entry.item.owner,
          repo: entry.item.repo,
          number: entry.item.number,
          decidedAt: entry.item.decidedAt,
        }
      : undefined
  );
  if (forwardItems.some((item) => item === undefined)) {
    return dismissJson(400, { error: "malformed snapshot entry" });
  }
  const url = dismissPeerUrlOf(opts.peerUrl, opts.forwardPath);
  const token = opts.peerToken.trim();
  if (!url || token === "") {
    logger(
      `dismiss forward unavailable actor=${actor} forge=${DISMISS_PEER_FORGE} reason=${parsed.reason}: peer unavailable`
    );
    return dismissJson(503, { error: "peer unavailable" });
  }
  const forwardBody = {
    forge: DISMISS_PEER_FORGE,
    reason: parsed.reason,
    idempotencyKey: parsed.idempotencyKey,
    items: forwardItems,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.peerTimeoutMs);
  let response: Response;
  try {
    response = await opts.fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": parsed.idempotencyKey,
      },
      body: JSON.stringify(forwardBody),
      signal: controller.signal,
      redirect: "error",
    });
  } catch (err) {
    logger(
      `dismiss forward unavailable actor=${actor} forge=${DISMISS_PEER_FORGE} reason=${parsed.reason}: ${errorMessage(err)}`
    );
    return dismissJson(503, { error: "peer unavailable" });
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 401 || response.status === 403) {
    logger(
      `dismiss forward unavailable actor=${actor} forge=${DISMISS_PEER_FORGE} reason=${parsed.reason}: peer rejected hop`
    );
    return dismissJson(503, { error: "peer unavailable" });
  }
  if (response.status === 404) {
    logger(
      `dismiss forward unavailable actor=${actor} forge=${DISMISS_PEER_FORGE} reason=${parsed.reason}: peer has no dismiss path`
    );
    return dismissJson(503, { error: "dismiss unavailable for this forge" });
  }
  const { text, tooLarge } = await readCappedDismissBody(response).catch(() => ({
    text: "",
    tooLarge: true as const,
  }));
  if (tooLarge) {
    logger(
      `dismiss forward unavailable actor=${actor} forge=${DISMISS_PEER_FORGE} reason=${parsed.reason}: peer response too large`
    );
    return dismissJson(503, { error: "peer unavailable" });
  }
  let peerBody: unknown;
  try {
    peerBody = text.trim() === "" ? {} : (JSON.parse(text) as unknown);
  } catch {
    logger(
      `dismiss forward unavailable actor=${actor} forge=${DISMISS_PEER_FORGE} reason=${parsed.reason}: invalid JSON`
    );
    return dismissJson(503, { error: "peer unavailable" });
  }
  logger(
    `dismiss forward actor=${actor} forge=${DISMISS_PEER_FORGE} reason=${parsed.reason} items=${parsed.entries.length} status=${response.status}`
  );
  return dismissJson(response.status, peerBody);
}

async function handleDismissRequest(
  body: unknown,
  opts: {
    headerIdempotencyKey: string;
    store: ReviewJobStore;
    actor: string;
    localForge: string;
    peerUrl: string;
    peerToken: string;
    fetchFn: DismissFetchFn;
    peerTimeoutMs?: number;
    forwardPath?: string;
    logger: (message: string) => void;
  }
): Promise<Response> {
  const { store, actor, logger } = opts;
  const localForge = (opts.localForge ?? "").trim() || "gitea";
  const localLower = localForge.toLowerCase();
  const isPeerFactory = localLower === DISMISS_PEER_FORGE;
  const parsed = parseDismissBody(body, opts.headerIdempotencyKey, localForge);
  if ("error" in parsed) return dismissJson(400, { error: parsed.error });
  const requestedForge = parsed.forge;
  if (isPeerFactory) {
    if (requestedForge !== "" && requestedForge !== localLower) {
      return dismissJson(400, { error: "cross-forge dismissal is not allowed" });
    }
  } else if (requestedForge !== "" && requestedForge !== localLower && requestedForge !== DISMISS_PEER_FORGE) {
    return dismissJson(400, { error: `unknown forge ${JSON.stringify(requestedForge)}` });
  }
  if (!isPeerFactory && requestedForge === DISMISS_PEER_FORGE) {
    return await forwardDismissToPeer(parsed, {
      actor,
      peerUrl: opts.peerUrl,
      peerToken: opts.peerToken,
      fetchFn: opts.fetchFn,
      peerTimeoutMs: opts.peerTimeoutMs ?? DISMISS_PEER_TIMEOUT_MS,
      forwardPath: opts.forwardPath ?? BOARD_DISMISS_PATH,
      logger,
    });
  }
  if (requestedForge !== "" && requestedForge !== localLower) {
    return dismissJson(400, { error: "cross-forge dismissal is not allowed" });
  }
  const key = parsed.idempotencyKey;
  return await withStoreKeyLock(store, key, async () => {
    const sits: RouterSitStore | undefined = store.sits;
    const clearIfMatch = sits?.clearIfMatch;
    if (!sits || typeof clearIfMatch !== "function") {
      logger(`dismiss unavailable actor=${actor} forge=${localForge}: sit store missing conditional delete`);
      return dismissJson(503, { error: "queue unavailable" });
    }
    const kickLabel = `dismiss:${localLower}:${parsed.reason}`;
    const fingerprint = snapshotFingerprint(localLower, parsed.reason, parsed.entries);
    let prior: KickLogRecord | undefined;
    try {
      prior = await store.getKickByIdempotencyKey(key);
    } catch (err) {
      logger(`dismiss unavailable actor=${actor} forge=${localForge}: ${errorMessage(err)}`);
      return dismissJson(503, { error: "queue unavailable" });
    }
    if (prior) {
      const replay = replayDismissPrior(prior, kickLabel, fingerprint);
      if (replay) {
        logger(
          `dismiss replay actor=${actor} forge=${localForge} reason=${parsed.reason} items=${parsed.entries.length}`
        );
        return dismissJson(replay.status, replay.body);
      }
      return dismissJson(400, {
        error: "Idempotency key was already used for a different request; use a fresh key for another snapshot.",
        code: "bad-request",
      });
    }

    const results: DismissRowResult[] = [];
    let removed = 0;
    let stopped = false;
    let unknownOutcome = false;
    for (const entry of parsed.entries) {
      if (stopped) {
        if (entry.ok) {
          results.push({
            ...entry.item,
            status: "remaining",
            code: "not-attempted",
            reason: "Not attempted after an earlier refusal.",
          });
        } else {
          results.push({
            owner: entry.owner,
            repo: entry.repo,
            number: entry.number,
            ...(entry.decidedAt !== undefined ? { decidedAt: entry.decidedAt } : {}),
            status: "remaining",
            code: "not-attempted",
            reason: "Not attempted after an earlier refusal.",
          });
        }
        continue;
      }
      if (!entry.ok) {
        results.push({
          owner: entry.owner,
          repo: entry.repo,
          number: entry.number,
          ...(entry.decidedAt !== undefined ? { decidedAt: entry.decidedAt } : {}),
          status: "refused",
          code: "malformed",
          reason: entry.error,
        });
        stopped = true;
        continue;
      }
      const item = entry.item;
      let deleted = false;
      try {
        deleted = await clearIfMatch.call(sits, item.owner, item.repo, item.number, parsed.reason, item.decidedAt);
      } catch (err) {
        logger(`dismiss store error actor=${actor} forge=${localForge} reason=${parsed.reason}: ${errorMessage(err)}`);
        results.push({
          ...item,
          status: "unknown",
          code: "queue-unavailable",
          reason: "Sit store unavailable; outcome unknown.",
        });
        stopped = true;
        unknownOutcome = true;
        continue;
      }
      if (deleted) {
        removed++;
        results.push({ ...item, status: "removed", code: "ok", reason: "Removed." });
        continue;
      }
      let code = "changed";
      let why = "Sit changed since confirmation; refused.";
      try {
        const current: RouterSitRecord | undefined = await sits.get(item.owner, item.repo, item.number);
        if (!current) {
          code = "missing";
          why = "Sit is missing (already cleared); refused.";
        } else if (current.reason !== parsed.reason) {
          if (!isDismissalSitReason(current.reason)) {
            code = "ineligible";
            why = `Sit reason ${current.reason} is not eligible for dismissal; refused.`;
          } else {
            code = "changed";
            why = `Sit reason changed from ${parsed.reason} to ${current.reason} since confirmation; refused.`;
          }
        } else if (current.decidedAt !== item.decidedAt) {
          code = "changed";
          why = "Sit decision timestamp changed since confirmation; refused.";
        } else {
          code = "ineligible";
          why = "Sit is not eligible for this dismissal; refused.";
        }
      } catch {
        code = "changed";
        why = "Sit could not be verified after the conditional delete; refused.";
      }
      results.push({ ...item, status: "refused", code, reason: why });
      stopped = true;
    }
    const removedCount = removed;
    const remaining = parsed.entries.length - removedCount;
    const refused: DismissRefusal[] = results
      .filter((result) => result.status === "refused")
      .map((result) => ({
        owner: result.owner,
        repo: result.repo,
        number: result.number,
        ...(result.decidedAt !== undefined ? { decidedAt: result.decidedAt } : {}),
        code: result.code,
        reason: result.reason,
      }));
    const unknown = results
      .filter((result) => result.status === "unknown")
      .map((result) => ({
        owner: result.owner,
        repo: result.repo,
        number: result.number,
        ...(result.decidedAt !== undefined ? { decidedAt: result.decidedAt } : {}),
        code: result.code,
        reason: result.reason,
      }));
    const responseBody: Record<string, unknown> = {
      ok: !unknownOutcome,
      ...(unknownOutcome ? { error: "queue unavailable" } : {}),
      forge: localForge,
      reason: parsed.reason,
      batchKey: key,
      removed: removedCount,
      remaining,
      refused,
      ...(unknown.length > 0 ? { unknown } : {}),
      results,
      totals: { removed: removedCount, remaining, refused: refused.length },
    };
    const status = unknownOutcome ? 503 : 200;
    const firstValid = parsed.entries.find((entry) => entry.ok);
    const firstMalformed = parsed.entries.find((entry): entry is Extract<SnapshotEntry, { ok: false }> => !entry.ok);
    const logOwner = firstValid?.ok ? firstValid.item.owner : (firstMalformed?.owner ?? "");
    const logRepo = firstValid?.ok ? firstValid.item.repo : (firstMalformed?.repo ?? "");
    const logNumber = firstValid?.ok ? firstValid.item.number : (firstMalformed?.number ?? 0);
    try {
      await store.recordReopenKick({
        owner: logOwner,
        repo: logRepo,
        number: logNumber,
        commit: fingerprint,
        kick: kickLabel,
        actor,
        idempotencyKey: key,
        result: `${DISMISS_REPLAY_PREFIX}${JSON.stringify({ status, body: responseBody })}`,
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        try {
          const raced = await store.getKickByIdempotencyKey(key);
          if (raced) {
            const replay = replayDismissPrior(raced, kickLabel, fingerprint);
            if (replay) return dismissJson(replay.status, replay.body);
            return dismissJson(400, {
              error: "Idempotency key was already used for a different request; use a fresh key.",
              code: "bad-request",
            });
          }
        } catch {
          // Fall through to the unavailable response.
        }
      }
      logger(`dismiss unavailable actor=${actor} forge=${localForge}: ${errorMessage(err)}`);
      return dismissJson(503, { error: "queue unavailable" });
    }
    logger(
      `board dismiss actor=${actor} forge=${localForge} reason=${parsed.reason} items=${parsed.entries.length} removed=${removedCount} remaining=${remaining} refused=${refused.length}${unknownOutcome ? " unknown=1" : ""}`
    );
    return dismissJson(status, responseBody);
  });
}

export interface DismissHttpOpts {
  store: ReviewJobStore;
  actor: string;
  localForge: string;
  peerUrl: string;
  peerToken: string;
  fetchFn: DismissFetchFn;
  peerTimeoutMs?: number;
  logger: (message: string) => void;
  isOriginAllowed: boolean;
  headerKey: string;
}

/**
 * HTTP entry for the dismissal-only snapshot clear. Same write rules as the
 * single kick and bulk requeue: caller already checked edge identity
 * (homelab) or bearer (peer); this validates JSON/Origin/content-type,
 * parses the single forge/reason snapshot, forwards a peer-forge snapshot
 * over the bearer hop, and otherwise conditionally deletes each matching sit
 * sequentially from the snapshot only.
 */
export async function handleDismissHttpRequest(request: Request, opts: DismissHttpOpts): Promise<Response> {
  if (request.method !== "POST") return dismissJson(405, { error: "method not allowed" });
  const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") return dismissJson(400, { error: "invalid dismiss payload" });
  if (!opts.isOriginAllowed) return dismissJson(403, { error: "forbidden" });
  let body: unknown;
  try {
    const text = await request.text();
    body = text.trim() === "" ? {} : (JSON.parse(text) as unknown);
  } catch {
    return dismissJson(400, { error: "invalid JSON" });
  }
  let rawPath = "";
  try {
    rawPath = new URL(request.url).pathname;
  } catch {
    rawPath = BOARD_DISMISS_PATH;
  }
  const forwardPath = rawPath.length > 1 && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  return handleDismissRequest(body, {
    ...opts,
    headerIdempotencyKey: opts.headerKey,
    forwardPath,
  });
}

export const handleBulkDismissHttpRequest = handleDismissHttpRequest;
export const handleDismissalHttpRequest = handleDismissHttpRequest;
