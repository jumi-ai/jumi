/**
 * Board page per-factory grouping helpers (#1529).
 *
 * Split from `board.ts` so the board file-size ratchet stays green and the
 * per-forge logic lives with the other injected page modules
 * (`board_runner_page.ts`, `board_bulk_page.ts`, `board_attention_page.ts`).
 * Injected into the same page scope; all functions are plain declarations
 * so they hoist regardless of injection point. `groupsOf` records each
 * factory's own availability and overflow in `byForge` (an unavailable peer
 * is unknown, not empty); `forgeInfo`/`unknownNote` let the renderers show
 * counts for the selected factory only, never another factory's overflow.
 */
export const BOARD_FORGE_SCRIPT = `
function groupsOf(data) {
  const inProgress = [...(data.in_progress || data.inProgress || [])];
  const needsKick = [...(data.needs_kick || data.needsKick || [])];
  const sitting = [...(data.sitting || data.sitting_on_purpose || [])];
  const byForge = {};
  byForge[data.forge || "gitea"] = { available: true, needsKickOverflow: data.needs_kick_overflow || data.needsKickOverflow || 0, inProgressOverflow: data.in_progress_overflow || data.inProgressOverflow || 0 };
  const peers = data.peers && typeof data.peers === "object" ? Object.entries(data.peers) : [];
  let peerAvailable = true;
  let peerNote = "";
  for (const [peerKey, p] of peers) {
    if (!p || typeof p !== "object") continue;
    const peerForge = peerKey || p.forge || "github";
    if (!p.available) {
      peerAvailable = false; peerNote = "Peer (" + peerForge + ") unavailable — showing local rows only.";
      byForge[peerForge] = { available: false, needsKickOverflow: 0, inProgressOverflow: 0 };
      continue;
    }
    byForge[peerForge] = { available: true, needsKickOverflow: p.needs_kick_overflow || p.needsKickOverflow || 0, inProgressOverflow: p.in_progress_overflow || p.inProgressOverflow || 0 };
    inProgress.push(...(p.in_progress || p.inProgress || []));
    needsKick.push(...(p.needs_kick || p.needsKick || []));
    sitting.push(...(p.sitting || p.sitting_on_purpose || []));
    peerNote = "";
  }
  return { inProgress, needsKick, sitting, byForge, peerAvailable, peerNote };
}
function forgeInfo(groups, data, forge) {
  const info = groups.byForge && groups.byForge[forge];
  if (info) return info;
  return { available: forge === (data.forge || "gitea"), needsKickOverflow: 0, inProgressOverflow: 0 };
}
function unknownNote(forge) { return "Unavailable — " + forge + " factory unavailable; counts unknown."; }
`;
