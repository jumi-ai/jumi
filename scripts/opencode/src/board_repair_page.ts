/**
 * Operator board repair-recovery page script.
 *
 * Injected after the main board script in the same page scope. It shares the
 * page's global lexical bindings (`state`, `load`, `$`) and adds the
 * per-forge "Clear closed" control for the recovery repair endpoint.
 *
 * Rules enforced here (server re-validates everything):
 * - the confirm names the exact forge and says the action only hides cards
 *   whose issue or PR is confirmed closed, and queues nothing;
 * - success shows `checked` / `suppressed` / `skipped` and refreshes;
 * - failure shows the server error.
 */

export const BOARD_REPAIR_SCRIPT = `
const repairButton = $("repair-recovery");
const repairNoteEl = $("repair-note");
if (repairButton && repairNoteEl) {
repairButton.addEventListener("click", async () => {
  const forge = state.forge || "gitea";
  const note = repairNoteEl;
  if (state.stale) { note.textContent = "Data is stale — refresh before confirming."; return; }
  const ok = window.confirm("Clear closed on " + forge + "? This only hides cards whose issue or PR is confirmed closed, and queues nothing.");
  if (!ok) return;
  note.textContent = "Working…";
  try {
    const res = await fetch("/api/board/repair-recovery", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ forge })
    });
    if (res.ok) {
      let data = null;
      try { data = await res.json(); } catch {}
      const checked = data && typeof data.checked === "number" ? data.checked : "?";
      const suppressed = data && typeof data.suppressed === "number" ? data.suppressed : "?";
      const skipped = data && typeof data.skipped === "number" ? data.skipped : "?";
      note.textContent = "checked " + checked + " suppressed " + suppressed + " skipped " + skipped;
      await load();
    } else {
      let detail = "";
      try {
        const data = await res.json();
        if (data && typeof data.error === "string" && data.error.trim() !== "") detail = data.error.trim();
      } catch {}
      if (detail !== "") {
        note.textContent = detail;
      } else if (res.status === 401) {
        note.textContent = "Sign in via the edge proxy, then try again.";
      } else if (res.status === 403) {
        note.textContent = "Forbidden origin.";
      } else if (res.status === 503) {
        note.textContent = "Peer unavailable. Close and confirm again to try once more.";
      } else {
        note.textContent = "Clear closed did not land (" + res.status + "). Close and confirm again to try once more.";
      }
    }
  } catch (err) {
    note.textContent = "Clear closed did not land. Close and confirm again to try once more.";
  }
});
}
`;
