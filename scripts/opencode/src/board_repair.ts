/**
 * Recovery-board repair hop (operator "Clear closed").
 *
 * Split from `board.ts` to keep the file-size ratchet green: the homelab
 * board forwards a GitHub-forge repair to the peer over the same bearer hop
 * as kicks, and the peer builds its own snapshot server-side. This module is
 * self-contained (its own JSON/origin/cap helpers) and takes the board's
 * group loader plus origin check as callbacks so there is no import cycle
 * back into `board.ts`.
 */

import {
  type RecoveryForge,
  type RepairRecoveryInput,
  type RepairRecoverySnapshot,
  repairRecoveryBoardSnapshot,
} from "./board_recovery_closure.ts";
import { errorMessage } from "./util/error.ts";

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

function repairJson(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function repairForgeFieldOf(body: unknown): string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "";
  const rec = body as Record<string, unknown>;
  const value = rec.forge;
  return typeof value === "string" ? value.trim() : "";
}

function repairUrlOf(peerUrl: string, repairPath: string): string | undefined {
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
    return new URL(repairPath, parsed.toString()).toString();
  } catch {
    return undefined;
  }
}

async function readCappedRepairBody(
  response: Response,
  maxBytes: number
): Promise<{ text: string; tooLarge: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) {
    try {
      const text = await response.text();
      if (text.length > maxBytes) return { text: "", tooLarge: true };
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
    if (seen > maxBytes) {
      await reader.cancel().catch(() => undefined);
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

export interface RepairHopOpts {
  actor: string;
  localForge: string;
  scope?: unknown;
  peerUrl?: string;
  peerToken?: string;
  fetchFn?: FetchFn;
  peerTimeoutMs?: number;
  peerForge?: string;
  repairPath?: string;
  maxBytes?: number;
  loadGroups: (store: unknown, forge: string, scope: unknown) => Promise<RepairRecoverySnapshot>;
  isOriginAllowed: (request: Request) => boolean;
}

/** Local repair shared by the HTTP route and the MCP tool. Visibility-only. */
export async function runLocalRepair(
  store: unknown,
  logger: (m: string) => void,
  forgeApi: RecoveryForge | undefined,
  opts: { actor: string; localForge: string; scope?: unknown; loadGroups: RepairHopOpts["loadGroups"] }
): Promise<Response> {
  if (!forgeApi) {
    logger(`recovery repair unavailable actor=${opts.actor} forge=${opts.localForge}: forge unavailable`);
    return repairJson(503, { error: "forge unavailable" });
  }
  const groups = await opts.loadGroups(store, opts.localForge, opts.scope ?? null).catch((err: unknown) => {
    logger(`recovery repair unavailable actor=${opts.actor}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  });
  if (!groups) return repairJson(503, { error: "queue unavailable" });
  try {
    const input: RepairRecoveryInput = {
      sits: (store as { sits: unknown }).sits,
      forge: forgeApi,
      snapshot: { sitting: groups.sitting, needs_kick: groups.needs_kick },
      localForge: opts.localForge,
    };
    const result = await repairRecoveryBoardSnapshot(input);
    logger(
      `recovery repair actor=${opts.actor} forge=${opts.localForge} checked=${result.checked} suppressed=${result.suppressed} skipped=${result.skipped}`
    );
    return repairJson(200, { ok: true, forge: opts.localForge, ...result });
  } catch (err) {
    logger(`recovery repair unavailable actor=${opts.actor}: ${err instanceof Error ? err.message : String(err)}`);
    return repairJson(503, { error: "queue unavailable" });
  }
}

async function forwardRepair(
  logger: (message: string) => void,
  opts: {
    actor: string;
    peerUrl: string;
    peerToken: string;
    fetchFn: FetchFn;
    peerTimeoutMs: number;
    peerForge: string;
    repairPath: string;
    maxBytes: number;
  }
): Promise<Response> {
  const { actor, peerUrl, peerToken, fetchFn, peerTimeoutMs, peerForge, repairPath, maxBytes } = opts;
  const repairUrl = repairUrlOf(peerUrl, repairPath);
  const token = peerToken.trim();
  if (!repairUrl || token === "") {
    logger(`recovery repair forward unavailable actor=${actor} forge=${peerForge}: peer unavailable`);
    return repairJson(503, { error: "peer unavailable" });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), peerTimeoutMs);
  let peerResponse: Response;
  try {
    peerResponse = await fetchFn(repairUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ forge: peerForge }),
      signal: controller.signal,
      redirect: "error",
    });
  } catch (err) {
    logger(`recovery repair forward unavailable actor=${actor} forge=${peerForge}: ${errorMessage(err)}`);
    return repairJson(503, { error: "peer unavailable" });
  } finally {
    clearTimeout(timer);
  }
  if (peerResponse.status === 401 || peerResponse.status === 403) {
    logger(
      `recovery repair forward unavailable actor=${actor} forge=${peerForge}: peer rejected hop (${peerResponse.status})`
    );
    return repairJson(503, { error: "peer unavailable" });
  }
  const { text, tooLarge } = await readCappedRepairBody(peerResponse, maxBytes).catch(() => ({
    text: "",
    tooLarge: true as const,
  }));
  if (tooLarge) {
    logger(`recovery repair forward unavailable actor=${actor} forge=${peerForge}: peer response too large`);
    return repairJson(503, { error: "peer unavailable" });
  }
  let peerBody: unknown;
  try {
    peerBody = text.trim() === "" ? {} : (JSON.parse(text) as unknown);
  } catch {
    logger(`recovery repair forward unavailable actor=${actor} forge=${peerForge}: peer returned invalid JSON`);
    return repairJson(503, { error: "peer unavailable" });
  }
  const status = peerResponse.status;
  if (status >= 200 && status < 300) {
    const rec = (peerBody ?? {}) as Record<string, unknown>;
    const checked = typeof rec.checked === "number" ? rec.checked : "?";
    const suppressed = typeof rec.suppressed === "number" ? rec.suppressed : "?";
    const skipped = typeof rec.skipped === "number" ? rec.skipped : "?";
    logger(
      `recovery repair forward ok actor=${actor} forge=${peerForge} checked=${checked} suppressed=${suppressed} skipped=${skipped}`
    );
  } else {
    logger(`recovery repair forward pass-through actor=${actor} forge=${peerForge} status=${status}`);
  }
  return repairJson(status, peerBody);
}

/** HTTP entry point: local repair, or a peer-forge forward on the homelab board. */
export async function handleBoardRecoveryRepair(
  request: Request,
  store: unknown,
  logger: (m: string) => void,
  forgeApi: RecoveryForge | undefined,
  opts: RepairHopOpts
): Promise<Response> {
  if (request.method !== "POST") return repairJson(405, { error: "method not allowed" });
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    return repairJson(400, { error: "invalid repair payload" });
  if (!opts.isOriginAllowed(request)) return repairJson(403, { error: "forbidden" });
  let body: unknown = {};
  try {
    const text = await request.text();
    body = text.trim() === "" ? {} : (JSON.parse(text) as unknown);
  } catch {
    return repairJson(400, { error: "invalid JSON" });
  }
  const peerForge = (opts.peerForge ?? "github").trim() || "github";
  const repairPath = opts.repairPath ?? "/api/board/repair-recovery";
  const homelab = (opts.localForge ?? "gitea") !== peerForge;
  if (homelab && repairForgeFieldOf(body) === peerForge) {
    return forwardRepair(logger, {
      actor: opts.actor,
      peerUrl: opts.peerUrl ?? "",
      peerToken: opts.peerToken ?? "",
      fetchFn: opts.fetchFn ?? fetch,
      peerTimeoutMs: opts.peerTimeoutMs ?? 5_000,
      peerForge,
      repairPath,
      maxBytes: opts.maxBytes ?? 1_048_576,
    });
  }
  return runLocalRepair(store, logger, forgeApi, {
    actor: opts.actor,
    localForge: opts.localForge,
    scope: opts.scope,
    loadGroups: opts.loadGroups,
  });
}
