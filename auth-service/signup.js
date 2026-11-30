const $ = id => document.getElementById(id);
let sid = new URL(location.href).searchParams.get("session");
let twitchDone = false;
let twitchLogin = "";
let powerUpDone = false;
let selectedPowerUpId = "";
let playlistDone = false;
let secretUrl = "";
let managementToken = sessionStorage.getItem("cp-setup-management-token") || "";
const setupKey = localStorage.getItem("cp-setup-key") || Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
localStorage.setItem("cp-setup-key", setupKey);

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    cache: "no-store"
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 202) throw new Error(data.error || "Request failed");
  return { status: response.status, ...data };
}

function fail(error, complete = false) {
  $(complete ? "errorComplete" : "error").textContent = error.message || String(error);
}

function updateStatus() {
  $("twitchStatus").textContent = "Twitch: " + (twitchDone ? "connected as @" + twitchLogin : "not connected");
  $("twitch").textContent = twitchDone ? "Log out" : "Connect Twitch";
  $("twitch").disabled = false;
  $("finish").hidden = !(twitchDone && powerUpDone && playlistDone);
}

async function startSetup() {
  try {
    const data = await api("/api/signup", { method: "POST", body: JSON.stringify({ setupKey }) });
    sid = data.sessionId;
    $("steps").hidden = false;
  } catch (error) { fail(error); }
}

async function loadPowerUps() {
  const select = $("powerUp");
  $("powerUpSetup").hidden = false;
  select.disabled = true;
  select.replaceChildren(new Option("Loading your Power-ups…", ""));
  $("powerUpEmptyHelp").hidden = true;
  try {
    const data = await api("/api/" + sid + "/twitch/power-ups");
    select.replaceChildren(new Option("Choose a Power-up…", ""));
    let usable = 0;
    for (const powerUp of data.powerUps) {
      const reasons = [];
      if (!powerUp.isEnabled) reasons.push("disabled");
      if (powerUp.isPaused) reasons.push("paused");
      if (!powerUp.isInStock) reasons.push("out of stock");
      if (!powerUp.requiresInput) reasons.push("no text input");
      const option = new Option(powerUp.title + " — " + powerUp.bits + " Bits" + (reasons.length ? " (" + reasons.join(", ") + ")" : ""), powerUp.id);
      option.disabled = reasons.length > 0;
      select.add(option);
      if (!option.disabled) usable += 1;
    }
    select.disabled = usable === 0;
    $("powerUpStatus").textContent = usable ? "Select the Power-up used for song requests." : "No eligible Custom Power-ups were found.";
    $("powerUpEmptyHelp").hidden = usable > 0;
    $("powerUpCreateLink").href = "https://dashboard.twitch.tv/u/" + encodeURIComponent(twitchLogin) + "/viewer-rewards/channel-points/rewards";
    if (powerUpDone && selectedPowerUpId) select.value = selectedPowerUpId;
  } catch (error) {
    select.replaceChildren(new Option("Could not load Power-ups", ""));
    $("powerUpStatus").textContent = error.message;
    fail(error);
  } finally {
    if (Array.from(select.options).some(option => option.value && !option.disabled)) select.disabled = false;
  }
}

$("refreshPowerUps").addEventListener("click", loadPowerUps);
$("powerUp").addEventListener("change", async () => {
  const powerUpId = $("powerUp").value;
  powerUpDone = false;
  selectedPowerUpId = "";
  updateStatus();
  if (!powerUpId) return;
  $("powerUp").disabled = true;
  try {
    const data = await api("/api/" + sid + "/twitch/power-up", {
      method: "POST", body: JSON.stringify({ powerUpId })
    });
    powerUpDone = true;
    selectedPowerUpId = data.selected.id;
    $("powerUpStatus").textContent = "Selected: " + data.selected.title;
    updateStatus();
  } catch (error) {
    $("powerUpStatus").textContent = error.message;
    fail(error);
  } finally { $("powerUp").disabled = false; }
});

$("twitch").addEventListener("click", async () => {
  if (twitchDone) {
    $("twitch").disabled = true;
    try {
      const data = await api("/api/" + sid + "/twitch/logout", { method: "POST", body: "{}" });
      twitchDone = false;
      twitchLogin = "";
      powerUpDone = false;
      selectedPowerUpId = "";
      $("powerUpSetup").hidden = true;
      $("powerUp").replaceChildren(new Option("Connect Twitch to load Power-ups", ""));
      $("powerUpStatus").textContent = data.twitchRevoked ? "Twitch authorization revoked." : "Twitch credentials cleared; revocation needs attention: " + data.twitchError;
      updateStatus();
    } catch (error) { fail(error); $("twitch").disabled = false; }
    return;
  }
  $("twitch").disabled = true;
  try {
    const data = await api("/api/" + sid + "/twitch/start", { method: "POST", body: "{}" });
    location.assign(data.authorizeUrl);
  } catch (error) { $("twitch").disabled = false; fail(error); }
});

$("savePlaylist").addEventListener("click", async () => {
  const button = $("savePlaylist");
  button.disabled = true;
  playlistDone = false;
  updateStatus();
  try {
    const data = await api("/api/" + sid + "/playlist", {
      method: "POST", body: JSON.stringify({ playlistUrl: $("playlistUrl").value })
    });
    $("playlistUrl").value = data.playlistUrl;
    $("playlistStatus").textContent = "Playlist saved. " + data.playlistId;
    playlistDone = true;
    updateStatus();
  } catch (error) {
    $("playlistStatus").textContent = error.message;
    fail(error);
  } finally { button.disabled = false; }
});

$("finish").addEventListener("click", async () => {
  $("finish").disabled = true;
  try {
    const data = await api("/api/" + sid + "/provision", { method: "POST", body: "{}" });
    secretUrl = data.overlayUrl;
    managementToken = data.managementToken;
    sessionStorage.setItem("cp-setup-management-token", managementToken);
    $("steps").hidden = true;
    $("complete").hidden = false;
    history.replaceState({}, document.title, location.pathname);
  } catch (error) { $("finish").disabled = false; fail(error); }
});

$("debugUrl").addEventListener("change", () => {
  $("copy").textContent = $("debugUrl").checked ? "Copy debug URL" : "Copy OBS URL";
});
$("copy").addEventListener("click", async () => {
  try {
    const copyUrl = new URL(secretUrl);
    if ($("debugUrl").checked) copyUrl.searchParams.set("debug", "true");
    else copyUrl.searchParams.delete("debug");
    await navigator.clipboard.writeText(copyUrl.toString());
    $("copyStatus").textContent = $("debugUrl").checked
      ? "Debug URL copied. Diagnostics will be posted to broadcaster chat."
      : "Copied. Keep this URL private.";
  } catch {
    $("copyStatus").textContent = "Clipboard unavailable. Open this page over HTTPS and retry.";
  }
});

$("revoke").addEventListener("click", async () => {
  if (!managementToken) { fail(new Error("This setup page no longer has its revoke authorization."), true); return; }
  if (!confirm("Revoke this Minty's Easy Song Requests setup? Twitch access will be revoked and stored credentials removed.")) return;
  $("revoke").disabled = true;
  $("revokeStatus").textContent = "Revoking Twitch access and deleting stored credentials…";
  try {
    const data = await api("/api/revoke", { method: "POST", body: JSON.stringify({ managementToken }) });
    managementToken = "";
    secretUrl = "";
    sessionStorage.removeItem("cp-setup-management-token");
    $("complete").hidden = true;
    $("steps").hidden = false;
    sid = null;
    twitchDone = false;
    powerUpDone = false;
    playlistDone = false;
    selectedPowerUpId = "";
    await startSetup();
    $("revokeStatus").textContent = data.twitchRevoked
      ? "Twitch access revoked and stored credentials deleted."
      : "Stored credentials deleted. Twitch revocation needs attention: " + data.twitchError;
    updateStatus();
  } catch (error) {
    fail(error, true);
    $("revoke").disabled = false;
  }
});

async function restoreSession() {
  try {
    let data;
    try { data = await api("/api/" + sid + "/status"); }
    catch {
      sid = null;
      history.replaceState({}, document.title, location.pathname);
      await startSetup();
      if (!sid) return;
      data = await api("/api/" + sid + "/status");
    }
    twitchDone = data.twitchComplete;
    twitchLogin = data.twitchLogin || "";
    powerUpDone = data.powerUpComplete;
    selectedPowerUpId = data.powerUpId || "";
    playlistDone = data.playlistComplete;
    $("playlistUrl").value = data.playlistUrl || "";
    $("playlistStatus").textContent = playlistDone ? "Playlist saved." : "Playlist: not configured";
    updateStatus();
    if (twitchDone) await loadPowerUps();
    if (powerUpDone && selectedPowerUpId) $("powerUp").value = selectedPowerUpId;
  } catch (error) { fail(error); }
}

if (sid) {
  $("steps").hidden = false;
  restoreSession();
} else if (managementToken) {
  $("complete").hidden = false;
  $("copy").hidden = true;
  $("debugUrl").disabled = true;
  $("copyStatus").textContent = "The OBS URL is not retained after leaving the completion step. You can still revoke this setup here.";
} else {
  $("steps").hidden = false;
  startSetup();
}

const oauthError = new URL(location.href).searchParams.get("oauth_error");
if (oauthError) {
  const messages = {
    twitch_state: "Twitch authorization could not be matched to this setup session. Start Connect Twitch again.",
    twitch_denied: "Twitch authorization was cancelled or denied. Retry Connect Twitch and approve the requested permissions.",
    twitch_exchange: "Twitch returned to the setup page, but its authorization code could not be exchanged or validated. Check the auth-service logs, then retry."
  };
  fail(new Error(messages[oauthError] || "Twitch authorization did not complete. Please retry."));
} else if (new URL(location.href).searchParams.has("error")) {
  fail(new Error("Authorization did not complete. Please retry."));
}
