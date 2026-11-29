// Crate background service worker
//  - Picks up the Spotify web player's sign-in token (no developer account needed)
//  - Keeps the toolbar badge updated with download progress from the helper
//  - Opens the dashboard when the toolbar icon is clicked

const HELPER = "http://127.0.0.1:8765";
const TOKEN_MAX_AGE = 45 * 60 * 1000; // web player tokens last ~1 hour

// ---- Spotify token capture -------------------------------------------------
// The Spotify web player sends "Authorization: Bearer ..." and "client-token"
// headers on its own API calls. We read them (read-only) so Crate can make the
// same calls on your behalf.
let lastSaved = "";
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.initiator && details.initiator.startsWith("chrome-extension://")) return;
    const headers = details.requestHeaders || [];
    const get = (n) => headers.find((h) => h.name.toLowerCase() === n)?.value;
    const auth = get("authorization");
    if (!auth || !auth.toLowerCase().startsWith("bearer ")) return;
    const token = auth.slice(7).trim();
    const clientToken = get("client-token");
    const host = new URL(details.url).host;
    const isSpclient = host.includes("spclient");
    const sig = token + "|" + (clientToken || "") + "|" + (isSpclient ? host : "");
    if (sig === lastSaved) return;
    lastSaved = sig;
    chrome.storage.local.get("spotifyAuth").then(({ spotifyAuth = {} }) => {
      const next = {
        ...spotifyAuth,
        token,
        capturedAt: spotifyAuth.token === token ? spotifyAuth.capturedAt : Date.now(),
      };
      if (clientToken) next.clientToken = clientToken;
      if (isSpclient) next.spclientHost = host;
      chrome.storage.local.set({ spotifyAuth: next });
    });
  },
  {
    urls: [
      "https://api.spotify.com/*",
      "https://api-partner.spotify.com/*",
      "https://*.spclient.spotify.com/*",
      "https://spclient.wg.spotify.com/*",
    ],
  },
  ["requestHeaders", "extraHeaders"]
);

async function freshAuth() {
  const { spotifyAuth } = await chrome.storage.local.get("spotifyAuth");
  if (spotifyAuth?.token && Date.now() - spotifyAuth.capturedAt < TOKEN_MAX_AGE) return spotifyAuth;
  return null;
}

function waitForNewToken(since, timeoutMs) {
  return new Promise((resolve) => {
    const done = (v) => {
      clearTimeout(timer);
      chrome.storage.onChanged.removeListener(onChange);
      resolve(v);
    };
    const onChange = (changes) => {
      const v = changes.spotifyAuth?.newValue;
      if (v?.token && v.capturedAt >= since) {
        // give the player a moment to also make a spclient call (for client-token)
        setTimeout(async () => done((await chrome.storage.local.get("spotifyAuth")).spotifyAuth), 2500);
      }
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    chrome.storage.onChanged.addListener(onChange);
  });
}

let refreshing = null;
async function ensureSpotifyAuth(force) {
  if (!force) {
    const a = await freshAuth();
    if (a) return { ok: true, auth: a };
  }
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const since = Date.now();
    // Open the web player quietly in the background; it signs in with your cookies.
    const tab = await chrome.tabs.create({ url: "https://open.spotify.com/collection/playlists", active: false });
    const auth = await waitForNewToken(since, 30000);
    try { await chrome.tabs.remove(tab.id); } catch {}
    if (!auth) return { ok: false, error: "Couldn't get a Spotify sign-in. Open open.spotify.com, make sure you're logged in, then try again." };
    return { ok: true, auth };
  })();
  try { return await refreshing; } finally { refreshing = null; }
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === "ensureSpotifyAuth") {
    ensureSpotifyAuth(!!msg.force).then(reply);
    return true;
  }
  if (msg?.type === "clearSpotifyAuth") {
    chrome.storage.local.remove("spotifyAuth").then(() => reply({ ok: true }));
    return true;
  }
});

// ---- toolbar ---------------------------------------------------------------
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL("dashboard.html");
  const [existing] = await chrome.tabs.query({ url });
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
});

// ---- background progress badge ------------------------------------------------
chrome.runtime.onInstalled.addListener(() => chrome.alarms.create("poll", { periodInMinutes: 0.5 }));
chrome.runtime.onStartup.addListener(() => chrome.alarms.create("poll", { periodInMinutes: 0.5 }));

chrome.alarms.onAlarm.addListener(async (a) => {
  if (a.name !== "poll") return;
  try {
    const s = await (await fetch(HELPER + "/job")).json();
    if (s.status === "running") {
      chrome.action.setBadgeBackgroundColor({ color: "#1ed760" });
      chrome.action.setBadgeText({ text: `${Math.floor(s.percent)}%` });
    } else if (s.status === "paused") {
      chrome.action.setBadgeBackgroundColor({ color: "#f5a623" });
      chrome.action.setBadgeText({ text: "II" });
    } else if (s.status === "done") {
      chrome.action.setBadgeBackgroundColor({ color: "#1ed760" });
      chrome.action.setBadgeText({ text: "✓" });
      const { notifiedFor } = await chrome.storage.local.get("notifiedFor");
      if (s.finishedAt && notifiedFor !== s.finishedAt) {
        await chrome.storage.local.set({ notifiedFor: s.finishedAt });
        chrome.notifications.create({
          type: "basic",
          iconUrl: "icons/128.png",
          title: "Crate finished",
          message: `${s.counts.done || 0} songs ready${s.counts.failed ? `, ${s.counts.failed} need a look` : ""}.`,
        });
      }
    } else {
      chrome.action.setBadgeText({ text: "" });
    }
  } catch {
    chrome.action.setBadgeText({ text: "" }); // helper not running
  }
});
