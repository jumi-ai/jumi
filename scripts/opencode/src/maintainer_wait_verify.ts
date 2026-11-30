import { JUMI_REVIEW_CONTEXT, latestStatuses } from "./ci.ts";

/**
 * Bounded, read-only verification for a legacy board wait.
 *
 * One forge `getPR` read plus one `listCommitStatuses` read, no writes, no
 * polling, no per-render calls. Used out-of-band to decide whether an
 * already-stale legacy `waiting-maintainer` row (no explicit PR identity)
 * can be retired with the narrowly scoped sit-clear kick. Ambiguous or
 * unverified rows stay visible; this helper never mutates the ledger.
 */
export interface LegacyWaitVerifyApi {
  getPR?: (
    owner: string,
    repo: string,
    number: number
  ) => Promise<{ state?: string; merged?: boolean } | undefined | null>;
  listCommitStatuses?: (
    owner: string,
    repo: string,
    sha: string
  ) => Promise<Array<{ context?: string; state?: string; status?: string; description?: string }>>;
}

export type LegacyWaitVerdict =
  | { stale: true; reason: "closed" | "merged" | "status-success" }
  | { stale: false; reason: "open" | "ambiguous" | "unverified" };

export async function verifyLegacyMaintainerWait(
  api: LegacyWaitVerifyApi | undefined,
  owner: string,
  repo: string,
  number: number,
  opts?: { headSha?: string }
): Promise<LegacyWaitVerdict> {
  if (!api || typeof api.getPR !== "function") return { stale: false, reason: "unverified" };
  let pr: { state?: string; merged?: boolean } | undefined | null;
  try {
    pr = await api.getPR(owner, repo, number);
  } catch {
    return { stale: false, reason: "unverified" };
  }
  if (!pr) return { stale: false, reason: "unverified" };
  if (pr.merged === true) return { stale: true, reason: "merged" };
  const state = (pr.state ?? "").toLowerCase();
  if (state !== "" && state !== "open") return { stale: true, reason: "closed" };
  const headSha = (opts?.headSha ?? "").trim();
  if (!headSha || typeof api.listCommitStatuses !== "function") {
    return state === "open" ? { stale: false, reason: "open" } : { stale: false, reason: "ambiguous" };
  }
  try {
    const statuses = await api.listCommitStatuses(owner, repo, headSha);
    const ours = (Array.isArray(statuses) ? statuses : []).filter((s) => (s.context ?? "") === JUMI_REVIEW_CONTEXT);
    if (ours.length === 0) return { stale: false, reason: "ambiguous" };
    const newest = latestStatuses(ours as never[])[0] ?? ours[0]!;
    const newestState = (newest.state ?? newest.status ?? "").toLowerCase();
    if (newestState === "success") return { stale: true, reason: "status-success" };
    if (newestState === "pending") return { stale: false, reason: "open" };
    return { stale: false, reason: "ambiguous" };
  } catch {
    return { stale: false, reason: "unverified" };
  }
}
