/**
 * First-screen presentation for the operator board page.
 *
 * Injected into the board page script alongside the main board script. It
 * owns only presentation state that must be visible before the job lists:
 *
 * - the attention count for the selected forge (written by `render` from
 *   the needs-attention groups, so dismissal rows never count);
 * - sign-in alerts reported by the device-login mounts, the Sol card, and
 *   the board grant notice. Each alert carries a control that opens the
 *   collapsed runner sign-in panel at the matching local card.
 *
 * Alerts, the sign-in panel, and the grok/codex/sol sections stay hidden
 * on the GitHub forge view: the peer offers no local sign-in. This module
 * never fetches sign-in status itself and never invents an ordinal; the
 * Codex mount performs the one read-only status check on page load through
 * its existing status path.
 */

export const BOARD_FIRST_SCREEN_SCRIPT = `
var boardSigninAlertState = {};
var boardSigninAlertRenderKey = "";
function setBoardSigninAlert(provider, text) {
  if (!provider) return;
  boardSigninAlertState[provider] = text ? String(text) : null;
  renderBoardSigninAlerts();
}
function boardSigninIsGithubForge() {
  try {
    const data = state.data;
    const forge = (data && data.forge) || state.forge || "gitea";
    return forge === "github" || state.forge === "github";
  } catch (e) {
    return false;
  }
}
function revealBoardSigninCard(sectionId) {
  if (boardSigninIsGithubForge()) return;
  const panel = $("signin-panel");
  if (panel) {
    if (panel.style) panel.style.display = "";
    panel.open = true;
  }
  const target = sectionId ? $(sectionId) : panel;
  if (target && target.style) target.style.display = "";
  try {
    if (target && typeof target.scrollIntoView === "function") target.scrollIntoView();
    else if (panel && typeof panel.scrollIntoView === "function") panel.scrollIntoView();
  } catch (e) {}
}
function renderBoardSigninAlerts() {
  const box = $("signin-alerts");
  const panel = $("signin-panel");
  const isGithub = boardSigninIsGithubForge();
  if (panel && panel.style) panel.style.display = isGithub ? "none" : "";
  if (isGithub && panel) panel.open = false;
  const link = $("signin-link");
  if (link && link.style) link.style.display = isGithub ? "none" : "";
  for (const sectionId of ["grok", "codex", "sol"]) {
    const section = $(sectionId);
    if (section && section.style) section.style.display = isGithub ? "none" : "";
  }
  if (!box) return;
  const defs = [
    { key: "grant", section: "grok", show: "Show Grok sign-in" },
    { key: "grok", section: "grok", show: "Show Grok sign-in" },
    { key: "codex", section: "codex", show: "Show Codex sign-in" },
    { key: "sol", section: "sol", show: "Show Sol sign-in" },
  ];
  const entries = defs.filter((def) => boardSigninAlertState[def.key]);
  const renderKey = isGithub ? "github" : entries.map((def) => def.key + ":" + boardSigninAlertState[def.key]).join("|");
  if (renderKey === boardSigninAlertRenderKey) return;
  boardSigninAlertRenderKey = renderKey;
  if (isGithub) {
    box.hidden = true;
    box.textContent = "";
    if (box.style) box.style.display = "none";
    return;
  }
  if (box.style) box.style.display = "";
  box.textContent = "";
  let any = false;
  for (const def of entries) {
    const text = boardSigninAlertState[def.key];
    any = true;
    const row = document.createElement("div");
    row.className = "signin-alert";
    const label = document.createElement("span");
    label.textContent = text;
    row.appendChild(label);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "secondary";
    btn.textContent = def.show;
    btn.addEventListener("click", () => revealBoardSigninCard(def.section));
    row.appendChild(btn);
    box.appendChild(row);
  }
  box.hidden = !any;
}
function updateBoardAttentionSummary() {
  const box = $("attention-summary");
  if (!box) return;
  const data = state.data;
  const localForge = (data && data.forge) || "gitea";
  if (data && state.forge && state.forge !== localForge) {
    let unavailable = false;
    if (typeof forgeInfo === "function" && typeof groupsOf === "function") {
      try { unavailable = forgeInfo(groupsOf(data), data, state.forge).available === false; } catch (e) {}
    }
    if (unavailable) {
      box.textContent = "Attention count unavailable: the " + state.forge + " peer is unreachable.";
      return;
    }
  }
  const count = state.attentionCount;
  if (typeof count !== "number") {
    if (state.stale) box.textContent = "Attention count unavailable until fresh board data loads.";
    return;
  }
  box.textContent =
    count === 0
      ? "No items need attention on this forge."
      : count + (count === 1 ? " item needs attention on this forge." : " items need attention on this forge.");
}
function updateBoardFirstScreen() {
  updateBoardAttentionSummary();
  renderBoardSigninAlerts();
}
(function () {
  const link = $("signin-link");
  if (link) link.addEventListener("click", () => revealBoardSigninCard(null));
  // Anchors into the collapsed panel (runner-state sign-in links, a
  // bookmarked #grok/#codex/#sol, back/forward) only change the hash;
  // route those hashes through the same opener as the header link.
  function revealBoardSigninFromHash() {
    try {
      const loc = window.location;
      const id = loc && typeof loc.hash === "string" ? loc.hash.replace(/^#/, "") : "";
      if (id === "grok" || id === "codex" || id === "sol") revealBoardSigninCard(id);
      else if (id === "signin-panel") revealBoardSigninCard(null);
    } catch (e) {}
  }
  window.addEventListener("hashchange", revealBoardSigninFromHash);
  revealBoardSigninFromHash();
  const previousRender = render;
  render = function () {
    previousRender();
    updateBoardFirstScreen();
  };
  updateBoardFirstScreen();
})();
`;
