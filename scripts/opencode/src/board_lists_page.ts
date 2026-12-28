/**
 * Operator board list, row, and detail page script.
 *
 * Injected into the main board page script; shares its lexical scope
 * (`state`, $, `forgeOf`, `forgeInfo`, `unknownNote`, `render`,
 * `selectedItem`, `shortStatus`, `headlineOf`, `ageText`, `attentionKind`,
 * `isActionable`, `isDismissal`, `kickLabelOf`, `confirmBlock`, `narrow`,
 * `keyOf`). The confirm script's syncSheet rebuilds an open phone sheet
 * through buildSheet below only when its signature changed. Keeps row
 * rendering, the attention and waiting groups, and the desktop/narrow
 * detail construction together so
 * both details show the same facts: full message, relative age, and a forge
 * link only when the base URL is usable and the object type is known.
 */

export const BOARD_LISTS_SCRIPT = `
function usableForgeBase(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().replace(/\\/+$/, "");
  if (!/^https?:\\/\\/[^/\\s]/i.test(trimmed)) return "";
  return trimmed;
}
function forgeBaseFor(item, data) {
  const forge = forgeOf(item, data);
  if (forge === (data.forge || "gitea")) return usableForgeBase(data.forgeUrl || "");
  const peer = data.peers && data.peers[forge];
  if (peer) return usableForgeBase(peer.forgeUrl);
  return "";
}
function objectTypeOf(item) {
  if (item.kind === "sit") {
    if (item.reason !== "waiting-maintainer" || item.unverified === true || item.isPull !== true) return "unknown";
    return "pull";
  }
  if (item.kind === "review") return "pull";
  if (item.reason === "follow-up failed") return "pull";
  if (item.reason === "strict-refresh-needs-kick") return "pull";
  if (item.kind === "implement") return "issue";
  return "unknown";
}
function forgeHref(item, data) {
  const base = forgeBaseFor(item, data);
  if (!base) return null;
  const type = objectTypeOf(item);
  if (type !== "pull" && type !== "issue") return null;
  const forge = forgeOf(item, data);
  const path = type === "issue" ? "issues" : (forge === "github" ? "pull" : "pulls");
  return base + "/" + encodeURIComponent(item.owner) + "/" + encodeURIComponent(item.repo) + "/" + path + "/" + item.number;
}
function rowLabelOf(item) { return item.owner + "/" + item.repo + "#" + item.number; }
function appendRowLabel(container, item, data, withStatus, linkId) {
  const label = rowLabelOf(item);
  const href = forgeHref(item, data);
  if (href) {
    const link = document.createElement("a");
    if (linkId) link.id = linkId;
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = label;
    link.addEventListener("click", (ev) => { ev.stopPropagation(); });
    link.addEventListener("keydown", (ev) => { ev.stopPropagation(); });
    container.appendChild(link);
  } else {
    container.appendChild(document.createTextNode(label));
  }
  if (withStatus) container.appendChild(document.createTextNode(" · " + shortStatus(item)));
}
function rowTimestamp(item) {
  if (typeof item.createdAt === "number" && Number.isFinite(item.createdAt)) return item.createdAt;
  if (typeof item.decidedAt === "number" && Number.isFinite(item.decidedAt)) return item.decidedAt;
  return null;
}
function rowAgeLabel(item) {
  const ts = rowTimestamp(item);
  if (ts === null) return "";
  const age = ageText(Date.now() - ts);
  return age === "" ? "" : age + " ago";
}
function noActionText(item) {
  const kind = attentionKind(item);
  if (kind === "running") return "Running — no board action";
  if (kind === "queued") return "Queued — no board action";
  if (kind === "implement-failure") return "Past failure — no board action";
  if (kind === "needs-person" || item.reason === "conflict-ignored") return rowStatusLineText(item);
  return "Waiting — no board action";
}
function showsNoAction(item) {
  if (isActionable(item)) return false;
  if (hasUsableKick(item)) return false;
  const kind = attentionKind(item);
  return kind === "dismissal" || kind === "needs-person" || kind === "waiting" || !item.kick;
}
function rowItem(item, opts) {
  const li = document.createElement("li");
  li.className = "row" + (state.selected === keyOf(item) ? " selected" : "");
  li.tabIndex = 0;
  li.dataset.key = keyOf(item);
  const head = document.createElement("div");
  head.className = "row-head";
  const h = document.createElement("p");
  h.className = "reason";
  appendRowLabel(h, item, state.data, true);
  head.appendChild(h);
  const age = rowAgeLabel(item);
  if (age !== "") {
    const ageEl = document.createElement("span");
    ageEl.className = "row-age";
    ageEl.textContent = age;
    head.appendChild(ageEl);
  }
  li.appendChild(head);
  const message = headlineOf(item);
  if (message !== "") {
    const msg = document.createElement("div");
    msg.className = "row-message";
    msg.textContent = message;
    msg.title = message;
    li.appendChild(msg);
  }
  const sub = document.createElement("div");
  sub.className = "sub";
  let subText = item.kind + " · " + forgeOf(item, state.data);
  if (item.commit) subText += " · " + String(item.commit).slice(0, 8);
  else if (item.headSha) subText += " · " + String(item.headSha).slice(0, 8);
  sub.textContent = subText;
  li.appendChild(sub);
  const detailText = rowDetailText(item);
  if (detailText !== "") {
    const detail = document.createElement("div");
    detail.className = "row-detail sub";
    detail.textContent = detailText;
    li.appendChild(detail);
  }
  const actionable = isActionable(item);
  if (actionable) {
    const actions = document.createElement("div");
    actions.className = "row-actions";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = kickLabelOf(item);
    btn.className = isPrimaryAction(item) ? "primary" : "secondary";
    if (state.stale || !state.catalogOk) btn.disabled = true;
    btn.addEventListener("click", (ev) => { ev.stopPropagation(); if (state.stale) return; state.selected = keyOf(item); render(); openConfirm(item); });
    actions.appendChild(btn);
    li.appendChild(actions);
  } else if (showsNoAction(item)) {
    const line = document.createElement("div");
    line.className = "status-line";
    line.textContent = noActionText(item);
    li.appendChild(line);
  }
  const activate = () => {
    state.selected = keyOf(item);
    render();
  };
  li.addEventListener("click", () => {
    activate();
    if (narrow()) openConfirm(item);
  });
  // Enter/Space on the row itself only selects it. On a nested control
  // (the row button, a bulk checkbox, the forge link) the key keeps its
  // native behaviour instead of being cancelled into a row activation, so
  // the control the operator is on is the one that fires.
  li.addEventListener("keydown", (ev) => {
    if ((ev.key === "Enter" || ev.key === " ") && (!ev.target || ev.target === li)) {
      ev.preventDefault();
      activate();
    }
  });
  return li;
}
function renderNeeds(groups, data, forge) {
  const box = $("needs-groups");
  box.textContent = "";
  const info = forgeInfo(groups, data, forge);
  if (!info.available) {
    const p = document.createElement("div");
    p.className = "sub";
    p.textContent = unknownNote(forge);
    box.appendChild(p);
    return 0;
  }
  const needs = groups.needsKick.filter((item) => forgeOf(item, data) === forge);
  const waitingMaintainer = groups.sitting.filter((item) => forgeOf(item, data) === forge && item.reason === "waiting-maintainer" && item.unverified !== true);
  const needsPerson = [...groups.needsKick, ...groups.sitting].filter((item) => forgeOf(item, data) === forge && attentionKind(item) === "needs-person");
  const defs = [
    { key: "exec-failure", title: "Review execution failed", why: "Requeue the same commit; prose stays in detail." },
    { key: "followup-failure", title: "Follow-up execution failed", why: "Queue follow-up again on the same commit; prose stays in detail." },
    { key: "implement-failure", title: "Implement execution failed", why: "Recent failed implement; this past failure has no board action." },
    { key: "verdict", title: "Published findings", why: "A failing verdict was published; requeue reruns the review on the same commit." },
    { key: "stuck-recovery", title: "Stuck recovery", why: "Clear the latch and queue follow-up or conflict resolution." },
    { key: "blocked", title: "Dependency wait", why: "Re-check dependencies and queue implement when unblocked." },
    { key: "answer-needed", title: "Needs maintainer answer", why: "A maintainer question is waiting on the forge." },
    { key: "needs-person", title: "Needs a person", why: "Retries are exhausted or the forge may not have registered the commit; the fix is outside the board." },
  ];
  let total = 0;
  for (const def of defs) {
    let items = [];
    if (def.key === "answer-needed") items = waitingMaintainer;
    else if (def.key === "exec-failure") items = needs.filter((i) => attentionKind(i) === "exec-failure");
    else if (def.key === "followup-failure") items = needs.filter((i) => attentionKind(i) === "followup-failure");
    else if (def.key === "implement-failure") items = needs.filter((i) => attentionKind(i) === "implement-failure");
    else if (def.key === "verdict") items = needs.filter((i) => attentionKind(i) === "verdict");
    else if (def.key === "stuck-recovery") items = needs.filter((i) => attentionKind(i) === "stuck-recovery");
    else if (def.key === "blocked") items = needs.filter((i) => attentionKind(i) === "blocked");
    else if (def.key === "needs-person") items = needsPerson;
    total += items.length;
    const det = document.createElement("details");
    det.className = "group";
    det.dataset.group = "needs-" + def.key;
    const wasOpen = state.openGroups["needs-" + def.key];
    det.open = items.length > 0 && wasOpen !== false;
    det.addEventListener("toggle", () => { state.openGroups["needs-" + def.key] = det.open; });
    const sum = document.createElement("summary");
    sum.appendChild(document.createTextNode(def.title + " (" + items.length + ")"));
    const why = document.createElement("span");
    why.className = "why";
    why.textContent = " — " + def.why;
    sum.appendChild(why);
    det.appendChild(sum);
    if (items.length > 0) {
      const ul = document.createElement("ul");
      ul.className = "rows";
      for (const item of items) ul.appendChild(rowItem(item, { section: "needs" }));
      det.appendChild(ul);
    }
    box.appendChild(det);
  }
  if (info.needsKickOverflow > 0) {
    const p = document.createElement("div");
    p.className = "sub";
    p.textContent = "Showing " + needs.length + " of " + (needs.length + info.needsKickOverflow) + " — capped, not exhaustive. Refresh shows the latest.";
    box.appendChild(p);
  }
  return total;
}
const WAITING_GROUP_LAST = { "terminal-result": 1, "no-changes": 1, "conflict-ignored": 1, "repo-mutex": 1 };
function waitingGroupRank(reason) { return WAITING_GROUP_LAST[reason] ? 1 : 0; }
function waitingGroupSentence(items) {
  for (const item of items || []) {
    const msg = typeof item.message === "string" ? item.message.trim() : "";
    if (msg !== "") return msg;
  }
  return "Sitting on purpose.";
}
function renderWaiting(groups, data, forge) {
  const box = $("waiting-groups");
  box.textContent = "";
  if (!forgeInfo(groups, data, forge).available) {
    const p = document.createElement("div");
    p.className = "sub";
    p.textContent = unknownNote(forge);
    box.appendChild(p);
    return;
  }
  const waiting = [...groups.sitting.filter((i) => (i.reason !== "waiting-maintainer" || i.unverified === true) && attentionKind(i) !== "needs-person"), ...groups.needsKick.filter((i) => attentionKind(i) === "dismissal" || attentionKind(i) === "waiting")];
  const filtered = waiting.filter((item) => forgeOf(item, data) === forge);
  const byReason = {};
  for (const item of filtered) {
    const r = item.reason;
    if (!byReason[r]) byReason[r] = [];
    byReason[r].push(item);
  }
  const reasons = Object.keys(byReason).sort((a, b) => {
    const rankA = waitingGroupRank(a);
    const rankB = waitingGroupRank(b);
    if (rankA !== rankB) return rankA - rankB;
    const titleA = waitingGroupSentence(byReason[a]);
    const titleB = waitingGroupSentence(byReason[b]);
    if (titleA !== titleB) return titleA < titleB ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  if (reasons.length === 0) {
    const p = document.createElement("div");
    p.className = "sub";
    p.textContent = "None — nothing waiting on this forge.";
    box.appendChild(p);
    return;
  }
  for (const reason of reasons) {
    const items = byReason[reason];
    const det = document.createElement("details");
    det.className = "group";
    det.dataset.group = "waiting-" + reason;
    const wasOpen = state.openGroups["waiting-" + reason];
    det.open = wasOpen === undefined ? false : wasOpen;
    det.addEventListener("toggle", () => { state.openGroups["waiting-" + reason] = det.open; });
    const dismissible = items.filter(isDismissal).length;
    const sum = document.createElement("summary");
    sum.appendChild(document.createTextNode(waitingGroupSentence(items) + " (" + items.length + ")"));
    if (dismissible > 0) {
      const why = document.createElement("span");
      why.className = "why";
      why.textContent = " — " + dismissible + " can remove from board";
      sum.appendChild(why);
    }
    det.appendChild(sum);
    const ul = document.createElement("ul");
    ul.className = "rows";
    for (const item of items) ul.appendChild(rowItem(item, { section: "waiting" }));
    det.appendChild(ul);
    box.appendChild(det);
  }
}
function detailMetaText(item, data) {
  let subText = rowLabelOf(item) + " · " + item.kind + " · " + forgeOf(item, data) + " · " + item.reason;
  if (item.commit) subText += " · " + item.commit;
  else if (item.headSha) subText += " · " + item.headSha;
  if (typeof item.decidedAt === "number") subText += " · decided " + new Date(item.decidedAt).toLocaleString();
  if (typeof item.createdAt === "number") subText += " · enqueued " + new Date(item.createdAt).toLocaleString();
  const age = rowAgeLabel(item);
  if (age !== "") subText += " · " + age;
  if (item.failingVerdict === true) subText += " · failing verdict";
  return subText;
}
function appendDetail(container, item, data, linkPrefix) {
  const title = document.createElement("h2");
  appendRowLabel(title, item, data, true, linkPrefix ? linkPrefix + "-forge-title-link" : "");
  container.appendChild(title);
  const msg = document.createElement("div");
  msg.className = "sub detail-message";
  msg.textContent = headlineOf(item);
  container.appendChild(msg);
  const sub = document.createElement("div");
  sub.className = "sub";
  sub.textContent = detailMetaText(item, data);
  container.appendChild(sub);
  const detailText = rowDetailText(item);
  if (detailText !== "") {
    const detail = document.createElement("div");
    detail.className = "sub";
    detail.textContent = detailText;
    container.appendChild(detail);
  }
  if (objectTypeOf(item) === "unknown") {
    const note = document.createElement("div");
    note.className = "sub unknown-object";
    note.textContent = "Object type unknown — this number may be an issue or a pull request, so no forge link is shown.";
    container.appendChild(note);
  }
  const href = forgeHref(item, data);
  if (href) {
    const link = document.createElement("a");
    link.className = "forge-link";
    if (linkPrefix) link.id = linkPrefix + "-forge-link";
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "Open in forge";
    container.appendChild(link);
  }
  if (showsNoAction(item) && item.reason !== "conflict-ignored" && item.reason !== "strict-refresh-needs-kick") {
    const line = document.createElement("div");
    line.className = "status-line";
    line.textContent = noActionText(item);
    container.appendChild(line);
  }
}
function renderInspector() {
  const box = $("inspector");
  box.textContent = "";
  const data = state.data;
  const item = selectedItem();
  if (!item || !data) { box.textContent = "Select a row to see detail."; return; }
  appendDetail(box, item, data, "insp");
  box.appendChild(confirmBlock(item, data, "insp"));
}
// The phone sheet is a board confirmation: the marker lives on this
// content wrapper (data-board-confirm), not on #sheet, so any other
// builder that replaces the sheet content (device/Sol sign-in,
// closeConfirm) drops the marker automatically and syncSheet leaves
// that sheet alone. The wrapper also carries the sheet signature the
// confirm script compares against on refresh to skip unchanged rebuilds.
function buildSheet(item) {
  const sheet = $("sheet");
  const data = state.data;
  sheet.textContent = "";
  const content = document.createElement("div");
  if (content.dataset) content.dataset.boardConfirm = "1";
  content._sheetSignature = sheetSignature(item, data);
  appendDetail(content, item, data, "sheet");
  content.appendChild(confirmBlock(item, data, "sheet"));
  sheet.appendChild(content);
}
function openConfirm(item) {
  if (!narrow()) { render(); const btn = $("inspector").querySelector("button.primary, button.secondary"); if (btn) btn.focus(); return; }
  const wrap = $("sheet-wrap");
  const sheet = $("sheet");
  if (!wrap || !sheet || !state.data) return;
  buildSheet(item);
  wrap.hidden = false;
}
`;
