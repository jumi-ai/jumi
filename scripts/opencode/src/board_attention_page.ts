/**
 * Board page row/attention helpers for rows that need a person and for
 * display-only exhausted push-confirm detail. Injected into the page script
 * in the same scope as `attentionKind`/`rowItem`; all functions are plain
 * declarations so they hoist regardless of injection point.
 */
export const BOARD_ROW_ATTENTION_SCRIPT = `
function isNeedsPersonReason(reason) {
  var r = (reason || "").trim();
  return r === "strict-refresh-needs-kick" || r === "push-unregistered";
}
function hasUsableKick(item) {
  return Boolean(item && item.kick && typeof item.kick.effect === "string" && item.kick.effect.trim() !== "");
}
function pushDetailOf(item) {
  var source = item.pushConfirm && typeof item.pushConfirm === "object" ? item.pushConfirm : item;
  var expected = "";
  if (typeof source.expectedCommit === "string" && source.expectedCommit.trim() !== "") expected = source.expectedCommit.trim();
  else if (typeof source.expectedSha === "string" && source.expectedSha.trim() !== "") expected = source.expectedSha.trim();
  var branch = typeof source.branch === "string" ? source.branch.trim() : "";
  var lastError = typeof source.lastError === "string" ? source.lastError.trim() : "";
  return { expected: expected, branch: branch, lastError: lastError };
}
function rowDetailText(item) {
  if (!item || item.reason !== "push-unregistered") return "";
  var d = pushDetailOf(item);
  var parts = [];
  if (d.expected !== "") parts.push("expected commit " + d.expected);
  if (d.branch !== "") parts.push("branch " + d.branch);
  if (d.lastError !== "") parts.push("last error " + d.lastError);
  return parts.join(" · ");
}
function rowStatusLineText(item) {
  var reason = (item && item.reason ? String(item.reason) : "").trim();
  if (reason === "conflict-ignored") return "Left to author — no board action";
  if (reason === "strict-refresh-needs-kick") return "Strict refresh: retries are exhausted; the fix is outside the board.";
  if (reason === "push-unregistered") return "Needs a person — the forge may not have registered the commit.";
  if (isNeedsPersonReason(reason)) return "Needs a person — the fix is outside the board.";
  return "Waiting — no board action";
}
function rowHeadlineText(item) {
  if (typeof item.message === "string" && item.message.trim() !== "") return item.message;
  var reason = (item.reason || "").trim();
  if (reason === "conflict-ignored") return "conflicted, left to author (ignore label)";
  if (reason === "strict-refresh-needs-kick") return "Strict refresh retries are exhausted; the fix is outside the board.";
  if (reason === "push-unregistered") return "Jumi pushed a commit, but the forge may not have registered the commit.";
  return item.reason;
}
function needsPersonShortStatus(item) {
  var reason = (item.reason || "").trim();
  if (reason === "strict-refresh-needs-kick") return "Retries are exhausted — the fix is outside the board";
  if (reason === "push-unregistered") return "Needs a person — the forge may not have registered the commit";
  return "Needs a person";
}
`;
