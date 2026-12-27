/**
 * Runner-state markup and page client for the operator board.
 *
 * Split from `board.ts` so the board file-size ratchet stays green. The page
 * renders each factory's own state (local and each peer), never merges
 * factories together, and keeps the no-state fixture quiet apart from the
 * existing empty-queue sentence.
 */

export const BOARD_RUNNER_STATE_SCRIPT = `
// Runner state: each factory's cooldowns, quota resets, bounded GitHub
// rate-limit summary, and standing subscription warnings; unknown stays unknown.
function runnerStateIsKnown(state) {
  if (!state || typeof state !== "object") return false;
  if (state.known === false || state.available === false || state.status === "unknown") return false;
  return true;
}
function runnerStateFactories(data) {
  const out = [];
  const localForge = data.forge || "gitea";
  const localState = data.runnerState || data.runner_state || data.runners || null;
  out.push({ forge: localForge, local: true, available: true, state: localState });
  const peers = data.peers && typeof data.peers === "object" ? data.peers : {};
  for (const key of Object.keys(peers)) {
    const peer = peers[key];
    if (!peer || typeof peer !== "object") continue;
    const forge = typeof peer.forge === "string" && peer.forge.trim() !== "" ? peer.forge : key;
    const available = peer.available !== false;
    const state = available ? (peer.runnerState || peer.runner_state || peer.runners || null) : null;
    out.push({ forge, local: false, available, state });
  }
  return out;
}
function runnerStateForFactory(data, forge) {
  const wanted = String(forge || "").toLowerCase();
  for (const info of runnerStateFactories(data)) {
    if (String(info.forge || "").toLowerCase() === wanted) return info;
  }
  return { forge, local: false, available: false, state: null };
}
function cooldownRemainingMs(cooldown) {
  if (typeof cooldown.untilMs === "number" && isFinite(cooldown.untilMs)) return cooldown.untilMs - Date.now();
  if (typeof cooldown.remainingMs === "number" && isFinite(cooldown.remainingMs)) return cooldown.remainingMs;
  return 0;
}
function quotaResetRemainingMs(row) {
  if (typeof row.resetAtMs === "number" && isFinite(row.resetAtMs)) return row.resetAtMs - Date.now();
  if (typeof row.resetAtSeconds === "number" && isFinite(row.resetAtSeconds)) return row.resetAtSeconds * 1000 - Date.now();
  if (typeof row.remainingMs === "number" && isFinite(row.remainingMs)) return row.remainingMs;
  return 0;
}
function runnerCooldownList(state) {
  const list = [];
  if (!state || !Array.isArray(state.cooldowns)) return list;
  for (const cooldown of state.cooldowns) {
    if (!cooldown || typeof cooldown !== "object") continue;
    if (cooldownRemainingMs(cooldown) > 0) list.push(cooldown);
  }
  return list;
}
function runnerQuotaResetList(state) {
  const list = [];
  if (!state || !Array.isArray(state.quotaResets)) return list;
  for (const row of state.quotaResets) {
    if (!row || typeof row !== "object") continue;
    if (quotaResetRemainingMs(row) > 0) list.push(row);
  }
  return list;
}
function runnerSubscriptionWarnings(state) {
  if (!state || typeof state !== "object") return [];
  if (Array.isArray(state.githubAppWarnings) && state.githubAppWarnings.length > 0) return state.githubAppWarnings;
  const subs = state.githubAppSubscriptions;
  if (subs && typeof subs === "object" && Array.isArray(subs.warnings)) return subs.warnings;
  return [];
}
function runnerStateActiveCount(state) {
  if (!runnerStateIsKnown(state)) return 0;
  let count = runnerCooldownList(state).length + runnerQuotaResetList(state).length;
  const summary = state.githubRateLimitWaits;
  if (summary && typeof summary === "object" && typeof summary.count === "number" && summary.count > 0) count += summary.count;
  count += runnerSubscriptionWarnings(state).length;
  return count;
}
function runnerStateSummaryText(data, forge) {
  const info = runnerStateForFactory(data, forge);
  if (!runnerStateIsKnown(info.state)) return "Runner state unknown";
  const state = info.state;
  const parts = [];
  const cooldowns = runnerCooldownList(state).length;
  const resets = runnerQuotaResetList(state).length;
  const summary = state.githubRateLimitWaits;
  const rateCount = summary && typeof summary === "object" && typeof summary.count === "number" ? summary.count : 0;
  const warnings = runnerSubscriptionWarnings(state).length;
  if (cooldowns > 0) parts.push("Runner cooldowns active: " + cooldowns);
  if (resets > 0) parts.push("Runner quota resets pending: " + resets);
  if (rateCount > 0) parts.push("GitHub rate-limit waits: " + rateCount);
  if (warnings > 0) parts.push("GitHub App notices: " + warnings);
  return parts.join(" · ");
}
function emptyRunSentence(groups, data, forge) {
  const info = runnerStateForFactory(data, forge);
  if (!runnerStateIsKnown(info.state)) {
    return groups.peerAvailable
      ? "None — nothing running or queued on this forge; runner state is unknown."
      : "None locally — peer unavailable, showing local rows only; runner state is unknown.";
  }
  if (runnerStateActiveCount(info.state) > 0) {
    return groups.peerAvailable
      ? "No jobs running or queued on this forge — runner waits or cooldowns are active; see Runner state."
      : "No local jobs running or queued — runner waits or cooldowns are active; see Runner state.";
  }
  return groups.peerAvailable
    ? "None — nothing running or queued on this forge."
    : "None locally — peer unavailable, showing local rows only.";
}
function runnerSignInHref(data, info, cooldown) {
  if (!info || !info.local) return "";
  const dataForge = String(data.forge || "gitea").toLowerCase();
  if (String(info.forge || "").toLowerCase() !== dataForge) return "";
  if (dataForge === "github") return "";
  if (typeof state !== "undefined" && state && String(state.forge || "").toLowerCase() === "github") return "";
  const runner = typeof cooldown.runner === "string" ? cooldown.runner : "";
  const anchors = data.signInAnchors || data.sign_in_anchors;
  if (anchors && typeof anchors === "object") {
    const mapped = anchors[runner];
    return typeof mapped === "string" && mapped.charAt(0) === "#" ? mapped : "";
  }
  const name = runner.toLowerCase();
  if (name.indexOf("codex") !== -1) return "#codex";
  if (name.indexOf("xai") !== -1 || name.indexOf("grok") !== -1 || name.indexOf("opencode") !== -1) return "#grok";
  return "";
}
function formatRunnerCooldown(cooldown) {
  const ms = cooldownRemainingMs(cooldown);
  if (!(ms > 0)) return "";
  const role = typeof cooldown.role === "string" && cooldown.role ? cooldown.role : "unknown";
  const runner = typeof cooldown.runner === "string" && cooldown.runner ? cooldown.runner : "unknown";
  const reason = typeof cooldown.reason === "string" && cooldown.reason ? cooldown.reason : "unknown";
  const source = typeof cooldown.source === "string" && cooldown.source ? cooldown.source : "unknown";
  const parts = [role + " " + reason + " cooldown — runner " + runner, ageText(ms) + " remaining", "source " + source];
  if (reason === "credit" || reason === "auth") parts.push("needs attention");
  else if (reason === "quota") parts.push("timed wait");
  return parts.join(" · ");
}
function formatQuotaReset(row) {
  const ms = quotaResetRemainingMs(row);
  if (!(ms > 0)) return "";
  const runner = typeof row.runner === "string" && row.runner ? row.runner : "unknown";
  const atMs = typeof row.resetAtMs === "number" ? row.resetAtMs : typeof row.resetAtSeconds === "number" ? row.resetAtSeconds * 1000 : 0;
  const at = atMs > 0 ? " (at " + new Date(atMs).toISOString() + ")" : "";
  return "quota reset — runner " + runner + " · " + ageText(ms) + " remaining" + at + " · timed wait";
}
function formatGithubRateLimitSummary(summary) {
  if (!summary || typeof summary !== "object") return "";
  const count = typeof summary.count === "number" && isFinite(summary.count) ? summary.count : 0;
  if (!(count > 0)) return "";
  let resetAt = null;
  if (typeof summary.resetAtMs === "number" && isFinite(summary.resetAtMs)) resetAt = summary.resetAtMs;
  else if (typeof summary.latestResetAtMs === "number" && isFinite(summary.latestResetAtMs)) resetAt = summary.latestResetAtMs;
  else if (typeof summary.resetAt === "string" && !isNaN(Date.parse(summary.resetAt))) resetAt = Date.parse(summary.resetAt);
  else if (typeof summary.latestResetAt === "string" && !isNaN(Date.parse(summary.latestResetAt))) resetAt = Date.parse(summary.latestResetAt);
  const unknown = summary.resetUnknown === true || summary.unknownReset === true || resetAt == null;
  let text = "GitHub rate-limit waits: " + count + " affected in the bounded in-flight snapshot (not exhaustive)";
  if (unknown) text += " · reset unknown";
  else text += " · latest known reset " + new Date(resetAt).toISOString();
  return text;
}
function appendRunnerLine(block, text, extraClass) {
  const line = document.createElement("div");
  line.className = extraClass ? "status-line " + extraClass : "status-line";
  line.appendChild(document.createTextNode(text));
  block.appendChild(line);
  return line;
}
function renderRunnerState(lists, data) {
  const factories = runnerStateFactories(data);
  for (const info of factories) {
    const state = info.state;
    const known = runnerStateIsKnown(state);
    const block = document.createElement("div");
    block.className = "runner-state-block";
    block.dataset.forge = info.forge;
    if (!known) {
      let why = info.available === false ? "peer unavailable" : "";
      if (!why && state && typeof state.reason === "string" && state.reason.trim() !== "") why = state.reason.trim();
      appendRunnerLine(block, (info.forge || "factory") + " runner state unknown" + (why ? " — " + why : ""), "attention");
      lists.appendChild(block);
      continue;
    }
    const cooldowns = runnerCooldownList(state);
    const resets = runnerQuotaResetList(state);
    const summaryText = formatGithubRateLimitSummary(state.githubRateLimitWaits);
    const warnings = runnerSubscriptionWarnings(state);
    const subs = state.githubAppSubscriptions && typeof state.githubAppSubscriptions === "object" ? state.githubAppSubscriptions : null;
    const unreadable = (subs && subs.status === "unreadable") || warnings.some((line) => /unreadable/i.test(String(line)));
    if (cooldowns.length === 0 && resets.length === 0 && summaryText === "" && warnings.length === 0) continue;
    const title = document.createElement("div");
    title.className = "sub";
    title.textContent = (info.forge || "factory") + (info.local ? " (local)" : " (peer)") + " runner state";
    block.appendChild(title);
    for (const cooldown of cooldowns) {
      const text = formatRunnerCooldown(cooldown);
      if (text === "") continue;
      const attention = cooldown.reason === "credit" || cooldown.reason === "auth";
      const line = appendRunnerLine(block, text, attention ? "attention" : "");
      if (attention) {
        const href = runnerSignInHref(data, info, cooldown);
        if (href !== "") {
          const link = document.createElement("a");
          link.className = "forge-link";
          link.href = href;
          link.textContent = "Runner sign-in";
          line.appendChild(document.createTextNode(" · "));
          line.appendChild(link);
        }
      }
    }
    for (const row of resets) {
      const text = formatQuotaReset(row);
      if (text !== "") appendRunnerLine(block, text, "");
    }
    if (summaryText !== "") appendRunnerLine(block, summaryText, "");
    if (unreadable) {
      appendRunnerLine(
        block,
        "GitHub App subscription check could not be read (unreadable) — required subscriptions are unknown; standing notice until a restart comes back clean.",
        "attention"
      );
    }
    for (const warning of warnings) {
      appendRunnerLine(block, "Subscription notice (standing notice until a restart comes back clean): " + String(warning), unreadable ? "attention" : "");
    }
    lists.appendChild(block);
  }
}
`;
