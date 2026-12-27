/**
 * Board page confirmation helpers: a confirmation the operator started
 * stays bound to the exact action that opened it (forge, coordinates,
 * kind, reason, commit/head, kick, effect, and expected latch reason and
 * generation) across refreshes, keeping its original idempotency key and
 * error only while that fingerprint is unchanged; a changed or vanished
 * target invalidates it. Injected into the page script in the same scope
 * as the confirm block and sheet builders; all functions are plain
 * declarations so they hoist regardless of injection point, like the
 * row-attention script.
 */
export const BOARD_CONFIRM_SCRIPT = `
function confirmFingerprint(item, data) {
  const kick = (item && item.kick) || {};
  const commit = typeof item.commit === "string" && item.commit.trim() !== "" ? item.commit : (typeof item.headSha === "string" ? item.headSha : "");
  return JSON.stringify([forgeOf(item, data), item.owner, item.repo, item.number, item.kind, item.reason, commit, typeof kick.kick === "string" ? kick.kick.trim() : "", typeof kick.effect === "string" ? kick.effect : "", typeof kick.expectedSkipReason === "string" ? kick.expectedSkipReason.trim() : "", typeof kick.expectedGeneration === "number" ? kick.expectedGeneration : null]);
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
