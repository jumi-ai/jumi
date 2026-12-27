/**
 * Operator board dismissal-only group action script.
 *
 * Injected after the main board script in the same page scope. It shares the
 * page's global lexical bindings (`state`, `render`, `groupsOf`, `load`) and
 * adds one group action per dismissal-only reason (`not-labeled`, `no-closer`,
 * `no-write-access`, `foreign-branch`) on the selected forge. The action
 * confirms the visible rows of that reason as one snapshot (naming the reason
 * in plain words, the count, and that no job is queued and no forge object is
 * changed), sends the confirmed snapshot in bounded batches of at most 20,
 * stops on refusal or an unknown outcome, never adds rows after a refresh,
 * and keeps the removed/remaining/refused result visible.
 */

export const BOARD_DISMISS_SCRIPT = `
(function () {
  var MAX = 20;
  var DISMISS_PATH = "/api/board/kick/bulk-dismiss";
  // Server aliases: /api/board/kick/dismiss, /api/board/kick/bulk-dismissal, /api/board/kick/dismiss-snapshot, /api/board/kick/dismiss/bulk, /api/board/kick/clear-dismissal, /api/board/kick/bulk-clear, /api/board/bulk-dismiss, /api/board/dismiss-snapshot, /api/board/dismiss, /api/board/dismissal
  var REASONS = ["foreign-branch", "no-closer", "no-write-access", "not-labeled"];
  var LABELS = {
    "foreign-branch": "foreign branch",
    "no-closer": "no closer",
    "no-write-access": "no write access",
    "not-labeled": "not labeled"
  };
  var busy = false;
  var pending = null;
  var results = {};

  function currentForge() { try { return state.forge || "gitea"; } catch (e) { return "gitea"; } }
  function isStale() { try { return state.stale === true; } catch (e) { return true; } }
  function catalogOk() { try { return state.catalogOk !== false; } catch (e) { return false; } }
  function dataGroups() { try { return groupsOf(state.data); } catch (e) { return null; } }
  function itemForge(item) { try { return item.forge || (state.data && state.data.forge) || "gitea"; } catch (e) { return "gitea"; } }
  function resultKey(forge, reason) { return forge + "|" + reason; }
  function newKey() {
    try {
      if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    } catch (e) {}
    return String(Date.now()) + "-" + Math.floor(Math.random() * 1e9);
  }
  function visibleFor(reason, forge) {
    var groups = dataGroups();
    if (!groups) return [];
    var all = (groups.needsKick || []).concat(groups.sitting || []);
    var out = [];
    var seen = {};
    for (var i = 0; i < all.length; i++) {
      var item = all[i];
      if (!item || item.kind !== "sit" || item.reason !== reason) continue;
      if (itemForge(item) !== forge) continue;
      if (typeof item.decidedAt !== "number" || !isFinite(item.decidedAt)) continue;
      var key = item.owner + "/" + item.repo + "#" + item.number;
      if (seen[key]) continue;
      seen[key] = 1;
      out.push(item);
    }
    return out;
  }
  function snapshotOf(items) {
    var out = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      out.push({
        key: it.owner + "/" + it.repo + "#" + it.number,
        owner: it.owner,
        repo: it.repo,
        number: it.number,
        decidedAt: it.decidedAt
      });
    }
    return out;
  }
  function clearPendingIfStale() {
    if (!pending) return;
    if (isStale() || !catalogOk() || currentForge() !== pending.forge) pending = null;
  }
  function appendRefused(root, row, prefix) {
    var line = document.createElement("div");
    line.className = "sub";
    line.textContent = prefix + " " + row.owner + "/" + row.repo + "#" + row.number + " — " + (row.reason || row.code || "refused");
    root.appendChild(line);
  }
  function renderGroupControls(box, reason, label) {
    var det = box.querySelector ? box.querySelector('[data-group="waiting-' + reason + '"]') : null;
    if (!det) return;
    var old = det.querySelector ? det.querySelector('[data-dismiss="controls"]') : null;
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var forge = currentForge();
    var items = visibleFor(reason, forge);
    if (items.length === 0) return;
    var root = document.createElement("div");
    root.className = "sub";
    root.dataset.dismiss = "controls";
    var act = document.createElement("button");
    act.type = "button";
    act.className = "secondary";
    act.textContent = "Clear all " + items.length + " " + label + (items.length === 1 ? " row" : " rows");
    act.disabled = busy || isStale() || !catalogOk();
    act.addEventListener("click", (function (r, l, list) {
      return function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        if (busy || isStale() || !catalogOk()) return;
        var snap = snapshotOf(list);
        pending = { forge: currentForge(), reason: r, label: l, items: snap, total: snap.length };
        render();
      };
    })(reason, label, items));
    root.appendChild(act);
    if (pending && pending.forge === forge && pending.reason === reason) {
      var panel = document.createElement("div");
      panel.className = "consequence";
      var count = pending.items.length;
      var msg = document.createElement("div");
      msg.textContent = "Remove " + count + " " + label + (count === 1 ? " row" : " rows") + " from " + pending.forge + "? This only removes the board row: no job is queued and no forge object is changed.";
      panel.appendChild(msg);
      if (count > MAX) {
        var bound = document.createElement("div");
        bound.className = "sub";
        bound.textContent = "This visible group is larger than the " + MAX + "-row request bound; the confirmed snapshot is sent in batches of at most " + MAX + " rows.";
        panel.appendChild(bound);
      }
      var confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "secondary";
      confirmBtn.textContent = busy ? "Working…" : "Confirm remove " + count;
      confirmBtn.disabled = busy || isStale() || !catalogOk();
      confirmBtn.addEventListener("click", function () { submitPending(); });
      panel.appendChild(confirmBtn);
      panel.appendChild(document.createTextNode(" "));
      var cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "secondary";
      cancelBtn.textContent = "Cancel";
      cancelBtn.disabled = busy;
      cancelBtn.addEventListener("click", function () { pending = null; render(); });
      panel.appendChild(cancelBtn);
      root.appendChild(panel);
    }
    det.appendChild(root);
  }
  function renderResults(box) {
    if (!box) return;
    var forge = currentForge();
    for (var r = 0; r < REASONS.length; r++) {
      var reason = REASONS[r];
      var res = results[resultKey(forge, reason)];
      if (!res) continue;
      var root = document.createElement("div");
      root.className = "sub";
      root.dataset.dismiss = "result";
      var head = document.createElement("div");
      head.textContent = "Dismiss " + LABELS[reason] + " on " + forge + ": removed " + res.removed + " · remaining " + res.remaining + (res.refused.length > 0 ? " · refused " + res.refused.length : "");
      root.appendChild(head);
      for (var i = 0; i < res.refused.length; i++) appendRefused(root, res.refused[i], "Refused");
      for (var j = 0; j < res.unknown.length; j++) appendRefused(root, res.unknown[j], "Outcome unknown");
      if (res.error) {
        var err = document.createElement("div");
        err.textContent = res.error;
        root.appendChild(err);
      }
      box.appendChild(root);
    }
  }
  async function submitPending() {
    if (!pending || busy) return;
    if (isStale() || !catalogOk()) return;
    var job = pending;
    pending = null;
    busy = true;
    render();
    var chunks = [];
    for (var i = 0; i < job.items.length; i += MAX) chunks.push(job.items.slice(i, i + MAX));
    var removed = 0;
    var refused = [];
    var unknown = [];
    var errorText = "";
    var stopped = false;
    for (var c = 0; c < chunks.length && !stopped; c++) {
      var chunk = chunks[c];
      var key = newKey();
      var payload = {
        forge: job.forge,
        reason: job.reason,
        idempotencyKey: key,
        items: chunk.map(function (it) {
          return { owner: it.owner, repo: it.repo, number: it.number, decidedAt: it.decidedAt };
        })
      };
      var controller = null;
      var timer = 0;
      try { controller = new AbortController(); } catch (e) { controller = null; }
      if (controller) timer = setTimeout(function () { try { controller.abort(); } catch (e) {} }, 30000);
      var res = null;
      var body = null;
      try {
        res = await fetch(DISMISS_PATH, {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "Idempotency-Key": key
          },
          body: JSON.stringify(payload),
          signal: controller ? controller.signal : undefined
        });
        try { body = await res.json(); } catch (e) { body = null; }
      } catch (err) {
        if (timer) clearTimeout(timer);
        stopped = true;
        var timedOut = (err && err.name === "AbortError") || /abort/i.test(String((err && err.message) || ""));
        errorText = timedOut ? "Request timed out; outcome unknown." : "Dismiss request failed; outcome unknown.";
        for (var u = c; u < job.items.length; u++) {
          unknown.push({ owner: job.items[u].owner, repo: job.items[u].repo, number: job.items[u].number, reason: errorText });
        }
        break;
      }
      if (timer) clearTimeout(timer);
      if (body && typeof body.removed === "number") removed += body.removed;
      if (body && Array.isArray(body.refused)) refused = refused.concat(body.refused);
      if (body && Array.isArray(body.unknown)) unknown = unknown.concat(body.unknown);
      var okBody = Boolean(res && res.ok && body && typeof body.removed === "number");
      if (!okBody) {
        stopped = true;
        errorText = (body && typeof body.error === "string" && body.error.trim() !== "")
          ? body.error.trim()
          : ("Dismiss did not land (" + (res ? res.status : "error") + ").");
        if (!body || typeof body.removed !== "number") {
          for (var k = c; k < job.items.length; k++) {
            unknown.push({ owner: job.items[k].owner, repo: job.items[k].repo, number: job.items[k].number, reason: errorText });
          }
        }
        break;
      }
      var chunkRemoved = body.removed;
      var chunkRefused = Array.isArray(body.refused) && body.refused.length > 0;
      var chunkUnknown = Array.isArray(body.unknown) && body.unknown.length > 0;
      var chunkRemaining = typeof body.remaining === "number" ? body.remaining : 0;
      if (chunkRefused || chunkUnknown || chunkRemaining > 0 || chunkRemoved < chunk.length) stopped = true;
    }
    results[resultKey(job.forge, job.reason)] = {
      removed: removed,
      remaining: Math.max(0, job.total - removed),
      refused: refused,
      unknown: unknown,
      error: errorText
    };
    busy = false;
    render();
    try { await load(); } catch (e) {}
  }
  function mountDismiss() {
    try {
      if (typeof render === "function" && !render.__dismissWrapped) {
        var prev = render;
        var wrapped = function () {
          prev();
          try {
            clearPendingIfStale();
            var box = document.getElementById("waiting-groups");
            if (!box) return;
            for (var r = 0; r < REASONS.length; r++) renderGroupControls(box, REASONS[r], LABELS[REASONS[r]]);
            renderResults(box);
          } catch (e) {}
        };
        wrapped.__dismissWrapped = true;
        render = wrapped;
      }
    } catch (e) {}
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountDismiss);
  } else {
    mountDismiss();
  }
  setTimeout(mountDismiss, 0);
})();
`;
