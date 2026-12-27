/**
 * Sol sign-in card (board page markup + client script).
 *
 * Split from `board.ts` so the operator page stays readable and the file-size
 * ratchet stays green. The card lives under Runner sign-in on the homelab
 * board only; the GitHub peer hides it with the other sign-in sections.
 */

export const SOL_SIGNIN_CARD_HTML = `
<style>
#sol { border-top: 1px solid #8884; }
#sol .sol-controls { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
#sol input { font: inherit; padding: 6px 8px; border-radius: 6px; border: 1px solid #8888; background: transparent; max-width: 100%; width: 26rem; }
#sol .sol-link { display: inline-block; padding: 10px 12px; margin-top: 8px; }
#sol .sol-expiry { font-size: 13px; opacity: 0.85; margin-top: 6px; }
#sol .sol-state { font-size: 13px; margin-top: 6px; }
</style>
<section class="list" aria-label="Sol sign-in" id="sol">
<h2>Sol sign-in</h2>
<div class="sub">Open the authorization page, authorize ChatGPT in your browser, then paste the callback URL here. If the browser shows a connection error, copy the URL from the address bar and paste that.</div>
<div class="sub">Continue with ChatGPT replaces control's Sol grant and authorizes eligible jobs to use the operator's ChatGPT plan. Codex sign-in cannot authorize Sol.</div>
<div class="sol-controls">
<button id="sol-start" class="primary" type="button">Continue with ChatGPT</button>
<button id="sol-cancel" class="secondary" type="button">Cancel sign-in</button>
</div>
<div id="sol-grant-state" class="sub"></div>
<div id="sol-publish-state" class="sub"></div>
<div id="sol-state" class="sol-state"></div>
<div id="sol-note" class="sub" aria-live="polite"></div>
<div id="sol-result" hidden>
<a id="sol-link" class="sol-link" href="#" rel="noopener" target="_blank">Open ChatGPT authorization page</a>
<div id="sol-redirect" class="sub"></div>
<div id="sol-expiry" class="sol-expiry"></div>
<label>Callback URL <input id="sol-callback" type="password" autocomplete="off" spellcheck="false" placeholder="Paste the full callback URL" aria-label="Callback URL"></label>
<button id="sol-submit" class="primary" type="button">Finish sign-in</button>
</div>
</section>`;

export const BOARD_SOL_SIGNIN_SCRIPT = `
function mountSolSignIn() {
  const client = { status: null, pollTimer: 0, starting: false, submitting: false, savedRechecked: false };
  function els() {
    return {
      section: $("sol"),
      start: $("sol-start"),
      cancel: $("sol-cancel"),
      note: $("sol-note"),
      grantState: $("sol-grant-state"),
      publishState: $("sol-publish-state"),
      state: $("sol-state"),
      result: $("sol-result"),
      link: $("sol-link"),
      redirect: $("sol-redirect"),
      expiry: $("sol-expiry"),
      callback: $("sol-callback"),
      submit: $("sol-submit"),
    };
  }
  const box = els();
  if (!box.start) return;
  function note(text) {
    if (box.note) box.note.textContent = text;
  }
  function reportAlert(text) {
    if (typeof setBoardSigninAlert === "function") setBoardSigninAlert("sol", text || null);
  }
  function stopPoll() {
    if (client.pollTimer) {
      clearTimeout(client.pollTimer);
      client.pollTimer = 0;
    }
  }
  function schedulePoll() {
    stopPoll();
    client.pollTimer = setTimeout(function () { fetchStatus(false); }, 4000);
  }
  function startErrorMessage(status, code) {
    if (status === 401) return "Sign in via the edge proxy, then try again.";
    if (status === 403) return "Forbidden origin.";
    if (code === "disabled") return "Sol sign-in is disabled on control (CONTROL_SOL_SECRET_NAME is unset).";
    if (code === "busy") return "Sol sign-in is busy for another operator. Only its owner can see the link or cancel it.";
    if (code === "finishing") return "Sol sign-in is finishing; wait for the result.";
    if (code === "manual_reimport_required") return "Control holds a legacy Sol grant without a trusted subject; reimport it manually before signing in.";
    if (code === "host_id_conflict") return "Control's saved Sol host ID conflicts with the grant. Fix it before signing in.";
    if (code === "storage_error") return "Control Sol storage error; fix storage and try again.";
    if (status === 502) return "Control unavailable.";
    return "Sign-in did not start (" + status + ").";
  }
  function finishErrorMessage(status, code) {
    if (status === 401) return "Sign in via the edge proxy, then try again.";
    if (status === 403) return "Forbidden origin.";
    if (code === "invalid_callback") return "Callback URL does not match this sign-in's loopback redirect.";
    if (code === "duplicate_parameter") return "Callback URL repeats a parameter; copy the full URL once.";
    if (code === "state_mismatch") return "State did not match this sign-in link; paste the callback URL from this attempt.";
    if (code === "busy") return "Sol sign-in is busy for another operator.";
    if (code === "finishing") return "That callback was already claimed; wait for the result.";
    if (code === "expired") return "Sol sign-in expired; start again.";
    if (code === "no_attempt") return "No waiting Sol sign-in.";
    if (code === "disabled") return "Sol sign-in is disabled on control (CONTROL_SOL_SECRET_NAME is unset).";
    if (code === "missing_code") return "Callback URL has no authorization code; start again.";
    if (code === "missing_client") return "Callback URL did not include an issued client; start again.";
    if (code === "changed_client") return "Callback returned a different client; start again.";
    if (code === "oauth_denied") return "ChatGPT authorization was denied.";
    if (code === "oauth_error") return "ChatGPT authorization failed; start again.";
    if (code === "invalid_grant") return "ChatGPT rejected the authorization code; start again.";
    if (code === "storage_error") return "Control Sol storage error; fix storage and try again.";
    if (status === 502) return "Control unavailable.";
    return "Callback was not accepted (" + status + ").";
  }
  function renderUnavailable(message) {
    // Keep rechecking: a transient control restart must clear this alert
    // (and restore Start/Cancel) once control answers again.
    schedulePoll();
    reportAlert(message);
    note(message);
    if (box.start) { box.start.style.display = "none"; box.start.disabled = true; }
    if (box.cancel) box.cancel.style.display = "none";
    if (box.result) box.result.hidden = true;
    if (box.state) box.state.textContent = "";
  }
  function renderStatus(status) {
    client.status = status || null;
    const s = status || {};
    const grant = s.grant || {};
    const attempt = s.attempt || { state: "idle" };
    if (s.available === false) {
      renderUnavailable("Control unavailable.");
      return;
    }
    if (grant.state === "reauthorization_required") {
      const why = grant.reason === "manual_reimport_required" ? "manual import required" : grant.reason || "reauthorization required";
      reportAlert("Sol grant: reauthorization required (" + why + ") — open Sol sign-in to authorize again.");
    } else {
      reportAlert(null);
    }
    if (s.enabled === false) {
      note("Sol sign-in is disabled on control (CONTROL_SOL_SECRET_NAME is unset).");
    } else if (s.startBlockedReason === "manual_reimport_required") {
      note("Control holds a legacy Sol grant without a trusted subject; reimport it manually before signing in.");
    } else if (s.startBlockedReason === "host_id_conflict") {
      note("Control's saved Sol host ID conflicts with the grant. Fix it before signing in.");
    } else if (attempt.state === "busy") {
      note("Sol sign-in is busy for another operator. Only its owner can see the link or cancel it.");
    } else if (attempt.state === "finishing") {
      note("Finishing sign-in on control; waiting for the result.");
    } else if (attempt.state === "waiting") {
      note("Open the link in a separate tab, then paste the final callback URL below. Loopback may show a connection error; copy the URL from the address bar if it does.");
    } else if (s.startBlockedReason === undefined) {
      note("");
    }
    if (box.grantState) {
      if (grant.state === "missing") box.grantState.textContent = "Sol grant: missing";
      else if (grant.state === "reauthorization_required") {
        const why = grant.reason === "manual_reimport_required" ? "manual import required" : (grant.reason || "reauthorization required");
        box.grantState.textContent = "Sol grant: reauthorization required (" + why + ")";
      } else box.grantState.textContent = "Sol grant: saved";
    }
    if (box.publishState) {
      if (!grant.saved) box.publishState.textContent = "Published bearer: none";
      else if (grant.bearerPublished) box.publishState.textContent = "Published bearer: current";
      else box.publishState.textContent = "Published bearer: pending (control tick publishes the saved grant)";
    }
    if (box.state) {
      if (attempt.state === "saved" || attempt.state === "failed" || attempt.state === "denied" || attempt.state === "expired" || attempt.state === "cancelled") {
        box.state.textContent = "Sign-in: " + attempt.state + (attempt.code ? " (" + attempt.code + ")" : "") + (attempt.message ? " — " + attempt.message : "");
      } else {
        box.state.textContent = "Sign-in: " + attempt.state;
      }
    }
    const waiting = attempt.state === "waiting" && typeof attempt.url === "string" && attempt.url !== "";
    if (box.result) box.result.hidden = !waiting;
    if (box.link) {
      if (waiting) {
        box.link.style.display = "";
        box.link.href = attempt.url;
        box.link.textContent = "Open ChatGPT authorization page";
      } else {
        box.link.style.display = "none";
      }
    }
    if (box.expiry) box.expiry.textContent = waiting && typeof attempt.expiresAt === "number" ? "Link expires " + new Date(attempt.expiresAt).toLocaleTimeString() : "";
    if (box.redirect) box.redirect.textContent = waiting && attempt.redirectUri ? "Expected callback: " + attempt.redirectUri : "";
    if (box.callback) {
      box.callback.style.display = waiting ? "" : "none";
      if (!waiting) box.callback.value = "";
    }
    if (box.submit) box.submit.style.display = waiting ? "" : "none";
    if (box.cancel) box.cancel.style.display = waiting ? "" : "none";
    if (box.start) {
      box.start.style.display = s.canStart === true ? "" : "none";
      box.start.disabled = !(s.canStart === true);
    }
    if (waiting || attempt.state === "finishing") {
      client.savedRechecked = false;
      schedulePoll();
    } else if (attempt.state === "saved" && grant.state === "reauthorization_required" && !client.savedRechecked) {
      // A just-saved sign-in can be reported before control reconsiders the
      // old grant's death. One confirming recheck lets the alert and card
      // clear together with "Sign-in: saved" instead of stranding both.
      client.savedRechecked = true;
      schedulePoll();
    } else stopPoll();
  }
  async function fetchStatus(showErrors) {
    try {
      const res = await fetch("/api/board/sol-signin/status", { cache: "no-store", credentials: "same-origin", headers: { Accept: "application/json" } });
      if (res.status === 401) {
        if (showErrors) renderUnavailable("Sign in via the edge proxy, then check again.");
        return null;
      }
      if (res.status === 500) {
        renderUnavailable("Control Sol storage error; fix storage and try again.");
        return null;
      }
      if (!res.ok) {
        renderUnavailable("Control unavailable (" + res.status + ").");
        return null;
      }
      const status = await res.json();
      renderStatus(status);
      return status;
    } catch (err) {
      renderUnavailable("Control unavailable.");
      return null;
    }
  }
  function openConfirm() {
    const wrap = $("sheet-wrap");
    const sheet = $("sheet");
    if (!wrap || !sheet) return;
    sheet.textContent = "";
    const title = document.createElement("h2");
    title.textContent = "Continue with ChatGPT on control?";
    sheet.appendChild(title);
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent = "control role · Sol grant";
    sheet.appendChild(sub);
    const consequence = document.createElement("p");
    consequence.className = "consequence";
    consequence.textContent = "This will: replace control's Sol grant and authorize eligible jobs to use the operator's ChatGPT plan.";
    sheet.appendChild(consequence);
    const primary = document.createElement("button");
    primary.type = "button";
    primary.className = "primary";
    primary.textContent = "Continue with ChatGPT";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "secondary";
    close.textContent = "Close";
    const msg = document.createElement("div");
    msg.className = "sub";
    close.addEventListener("click", function () { wrap.hidden = true; });
    primary.addEventListener("click", async function () {
      if (client.starting) return;
      client.starting = true;
      primary.disabled = true;
      msg.textContent = "Working…";
      try {
        const res = await fetch("/api/board/sol-signin/start", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({})
        });
        if (res.ok) {
          const started = await res.json();
          wrap.hidden = true;
          renderStatus({
            available: true,
            enabled: true,
            grant: (client.status && client.status.grant) || {},
            attempt: { state: started.state || "waiting", url: started.url, expiresAt: started.expiresAt, redirectUri: started.redirectUri },
            canStart: false
          });
        } else {
          let body = {};
          try { body = await res.json(); } catch (err) {}
          msg.textContent = startErrorMessage(res.status, body && body.code);
        }
      } catch (err) {
        msg.textContent = "Sign-in did not start.";
      } finally {
        client.starting = false;
        primary.disabled = false;
      }
    });
    sheet.appendChild(msg);
    sheet.appendChild(primary);
    sheet.appendChild(close);
    wrap.hidden = false;
  }
  async function submitCallback() {
    if (client.submitting) return;
    const raw = box.callback ? box.callback.value : "";
    if (box.callback) box.callback.value = "";
    if (!raw || !raw.trim()) {
      note("Paste the callback URL first.");
      return;
    }
    client.submitting = true;
    if (box.submit) box.submit.disabled = true;
    try {
      const res = await fetch("/api/board/sol-signin/finish", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ url: raw })
      });
      let body = {};
      try { body = await res.json(); } catch (err) {}
      let feedback = "";
      if (res.status === 202 || res.ok) {
        feedback = "Callback submitted; waiting for control to finish.";
      } else if (res.status === 500) {
        feedback = "Control Sol storage error; fix storage and try again.";
      } else if (res.status === 400 || res.status === 403 || res.status === 409) {
        feedback = finishErrorMessage(res.status, body && body.code);
      } else {
        feedback = "Control unavailable.";
      }
      await fetchStatus(false);
      if (feedback) note(feedback);
    } catch (err) {
      await fetchStatus(false);
      note("Callback response lost; checking status. Resubmit only if control still shows waiting.");
    } finally {
      client.submitting = false;
      if (box.submit) box.submit.disabled = false;
    }
  }
  async function cancel() {
    try {
      const res = await fetch("/api/board/sol-signin/cancel", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({})
      });
      if (res.ok) {
        stopPoll();
        note("Sign-in cancelled.");
        await fetchStatus(false);
        return;
      }
      let body = {};
      try { body = await res.json(); } catch (err) {}
      if (res.status === 401) note("Sign in via the edge proxy, then try again.");
      else if (res.status === 403) note("Forbidden origin.");
      else if (res.status === 500) note("Control Sol storage error; fix storage and try again.");
      else if (body && body.code === "busy") note("Only the operator who started it can cancel this sign-in.");
      else if (body && body.code === "finishing") note("Sign-in is already finishing; wait for the result.");
      else if (body && body.code === "stale") note("No waiting Sol sign-in to cancel.");
      else note("Control unavailable.");
    } catch (err) {
      note("Cancel did not land.");
    }
  }
  box.start.addEventListener("click", openConfirm);
  if (box.submit) box.submit.addEventListener("click", submitCallback);
  if (box.cancel) box.cancel.addEventListener("click", cancel);
  const switchEl = $("forge-switch");
  function updateVisibility() {
    if (box.section) box.section.style.display = boardSigninIsGithubForge() ? "none" : "";
  }
  if (switchEl) switchEl.addEventListener("change", updateVisibility);
  const previousRender = render;
  render = function () { previousRender(); updateVisibility(); };
  updateVisibility();
  fetchStatus(false);
}
mountSolSignIn();
`;
