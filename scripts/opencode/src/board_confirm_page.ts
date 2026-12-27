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
 * row-attention script. Opening/building the sheet (`openConfirm`/
 * `buildSheet`, via `appendDetail`) lives in `board_lists_page.ts`;
 * `syncSheet` here rebuilds an open sheet through it on refresh only
 * when the sheet signature changed, so an unchanged refresh leaves the
 * sheet DOM (focus, scroll, in-flight taps) untouched.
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
function boardSheetWrap() {
  const sheet = $("sheet");
  if (!sheet) return null;
  const visit = (el) => { if (el.dataset && el.dataset.boardConfirm) return el; const kids = el.children || []; for (let i = 0; i < kids.length; i++) { const found = visit(kids[i]); if (found) return found; } return null; };
  return visit(sheet);
}
function sheetIsBoardConfirm() {
  if (boardSheetWrap()) return true;
  const sheet = $("sheet");
  if (!sheet) return false;
  const visit = (el) => { if (el.id === "sheet-confirm") return true; const kids = el.children || []; for (let i = 0; i < kids.length; i++) { if (visit(kids[i])) return true; } return false; };
  return visit(sheet);
}
// Everything the sheet DOM renders from, captured when buildSheet runs:
// the item itself (detail text, timestamps, kick, labels), the confirm
// fingerprint, the stale/catalog flags that gate the actions, and the
// forge base behind the links. The confirmation error and key are not
// part of it: setErr writes the error into the live message elements
// in place, and the key never renders, so neither needs a rebuild.
function sheetSignature(item, data) {
  const forge = forgeOf(item, data);
  const peer = data.peers && data.peers[forge];
  let itemJson = "";
  try { itemJson = JSON.stringify(item); } catch (e) { itemJson = ""; }
  return JSON.stringify([itemJson, confirmFingerprint(item, data), state.stale ? 1 : 0, state.catalogOk ? 1 : 0, forge === (data.forge || "gitea") ? (data.forgeUrl || "") : ((peer && peer.forgeUrl) || "")]);
}
function syncSheet() {
  const wrap = $("sheet-wrap");
  if (!wrap || wrap.hidden || !sheetIsBoardConfirm()) return;
  const item = selectedItem();
  if (!item || !state.data || !state.catalogOk || (state.confirm && confirmFingerprint(item, state.data) !== state.confirm.fingerprint)) { state.confirm = null; wrap.hidden = true; return; }
  const content = boardSheetWrap();
  if (content && content._sheetSignature === sheetSignature(item, state.data)) return;
  // The sheet must be rebuilt (a detail-only change, a stale/catalog
  // flip), so carry the scroll position and the focused control across:
  // the forge link has no id for render() to restore by, and clearing
  // the sheet would otherwise clamp the scroll and drop focus.
  const sheet = $("sheet");
  const scrollTop = sheet && typeof sheet.scrollTop === "number" ? sheet.scrollTop : 0;
  const focusables = () => (sheet && typeof sheet.querySelectorAll === "function" ? sheet.querySelectorAll("a,button,input") : []);
  let focusIndex = -1;
  const before = focusables();
  for (let i = 0; i < before.length; i++) { if (before[i] === document.activeElement) focusIndex = i; }
  buildSheet(item);
  if (sheet) {
    sheet.scrollTop = scrollTop;
    const target = focusables()[focusIndex];
    if (target && target.focus) { try { target.focus({ preventScroll: true }); } catch (e) { try { target.focus(); } catch (e2) {} } }
  }
}
function closeConfirm() { const wrap = $("sheet-wrap"); if (wrap) wrap.hidden = true; const sheet = $("sheet"); if (sheet && sheetIsBoardConfirm()) sheet.textContent = ""; }
`;
