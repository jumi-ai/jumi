/**
 * Board page confirmation helpers: a confirmation the operator started
 * stays bound to the exact action that opened it (forge, coordinates,
 * kind, reason, commit/head, kick, effect, and expected latch reason and
 * generation) across refreshes, keeping its original idempotency key and
 * error only while that fingerprint is unchanged; a changed or vanished
 * target invalidates it. `kickActionOf` is the one canonical kick
 * payload: the fingerprint (plus kind/reason) and the POST body both
 * derive from it, so a new kick field cannot drift between them.
 * Injected into the page script in the same scope
 * as the confirm block and sheet builders; all functions are plain
 * declarations so they hoist regardless of injection point, like the
 * row-attention script.
 */
export const BOARD_CONFIRM_SCRIPT = `
function kickActionOf(item, data) {
  const kick = (item && item.kick) || {};
  const payload = { owner: item.owner, repo: item.repo, number: item.number, forge: forgeOf(item, data) };
  if (typeof item.commit === "string" && item.commit.trim() !== "") payload.commit = item.commit;
  else if (typeof item.headSha === "string" && item.headSha.trim() !== "") payload.commit = item.headSha;
  if (typeof kick.kick === "string" && kick.kick.trim() !== "") payload.kick = kick.kick.trim();
  if (typeof kick.effect === "string") payload.effect = kick.effect;
  if (typeof kick.expectedSkipReason === "string" && kick.expectedSkipReason.trim() !== "") payload.expectedSkipReason = kick.expectedSkipReason.trim();
  if (typeof kick.expectedGeneration === "number") payload.expectedGeneration = kick.expectedGeneration;
  return payload;
}
function confirmFingerprint(item, data) {
  return JSON.stringify([item.kind, item.reason, kickActionOf(item, data)]);
}
function newIdempotencyKey() {
  return window.crypto && window.crypto.randomUUID ? window.crypto.randomUUID() : String(Date.now()) + "-" + Math.floor(Math.random() * 1e9);
}
function confirmFor(item, data) {
  const fingerprint = confirmFingerprint(item, data);
  if (!state.confirm || state.confirm.fingerprint !== fingerprint) { state.confirm = { fingerprint, idempotencyKey: newIdempotencyKey(), error: "" }; }
  return state.confirm;
}
function validateConfirm() {
  if (!state.confirm) return;
  const item = selectedItem();
  if (!item || !state.data || confirmFingerprint(item, state.data) !== state.confirm.fingerprint) { state.confirm = null; if (sheetIsBoardConfirm()) closeConfirm(); }
}
function dismissConfirm() { state.confirm = null; closeConfirm(); }
function sheetIsBoardConfirm() {
  const sheet = $("sheet");
  if (!sheet) return false;
  if (sheet.dataset && sheet.dataset.boardConfirm) return true;
  const visit = (el) => { if (el.id === "sheet-confirm") return true; const kids = el.children || []; for (let i = 0; i < kids.length; i++) { if (visit(kids[i])) return true; } return false; };
  return visit(sheet);
}
function syncSheet() {
  const wrap = $("sheet-wrap");
  if (!wrap || wrap.hidden || !sheetIsBoardConfirm()) return;
  const item = selectedItem();
  if (!item || !state.data || !state.catalogOk || (state.confirm && confirmFingerprint(item, state.data) !== state.confirm.fingerprint)) { state.confirm = null; wrap.hidden = true; return; }
  buildSheet(item);
}
function openConfirm(item) {
  if (state.stale) { render(); return; }
  if (!narrow()) { render(); const btn = $("inspector").querySelector("button.primary, button.secondary"); if (btn) btn.focus(); return; }
  buildSheet(item);
  $("sheet-wrap").hidden = false;
}
function closeConfirm() { const wrap = $("sheet-wrap"); if (wrap) wrap.hidden = true; const sheet = $("sheet"); if (sheet && sheetIsBoardConfirm()) { sheet.textContent = ""; if (sheet.dataset) delete sheet.dataset.boardConfirm; } }
`;
