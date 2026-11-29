// Crate background service worker
//  - Picks up the Spotify web player's sign-in token (no developer account needed)
//  - Keeps the toolbar badge updated with download progress from the helper
//  - Opens the dashboard when the toolbar icon is clicked

const HELPER = "http://127.0.0.1:8765";
const TOKEN_MAX_AGE = 45 * 60 * 1000; // web player tokens last ~1 hour

// ---- Spotify token capture -------------------------------------------------
// The Spotify web player sends "Authorization: Bearer ..." and "client-token"
// headers on its own API calls. We read them (read-only) so Crate can make the
// same calls on your behalf. Two sources feed record():
//   1. webRequest: sees the headers on requests to any *.spotify.com server
//   2. spotify-hook.js: runs inside open.spotify.com and reports the headers
//      the page itself sets (backup in case webRequest misses them)
let lastWrite = { token: "", at: 0 };

async function record({ token, clientToken, host }) {
  if (!token || token.length < 20) return;
  const now = Date.now();
  const isSpclient = !!host && host.includes("spclient");
  // Same token seen moments ago and nothing new to add? Skip the write.
  if (token === lastWrite.token && now - lastWrite.at < 5000 && !clientToken && !isSpclient) return;
  lastWrite = { token, at: now };
  const { spotifyAuth = {} } = await chrome.storage.local.get("spotifyAuth");
  const next = { ...spotifyAuth, token, capturedAt: now, seenOn: host || "page" }; // capturedAt = last time we saw it in use
  if (clientToken) next.clientToken = clientToken;
  if (isSpclient) next.spclientHost = host;
  await chrome.storage.local.set({ spotifyAuth: next });
}

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.initiator && details.initiator.startsWith("chrome-extension://")) return;
    const headers = details.requestHeaders || [];
    const get = (n) => headers.find((h) => h.name.toLowerCase() === n)?.value;
    const auth = get("authorization");
    if (!auth || !auth.toLowerCase().startsWith("bearer ")) return;
    record({ token: auth.slice(7).trim(), clientToken: get("client-token"), host: new URL(details.url).host });
  },
  { urls: ["https://*.spotify.com/*"] },
  ["requestHeaders", "extraHeaders"]
);

// ---- Learn the web player's own data requests ("pathfinder") ------------------
// Spotify's official API rate-limits the web player's login, so Crate reads your
// library the same way the web player does. These requests use "persisted query"
// IDs that change when Spotify updates the player, so we learn them by watching.
const PF_SKIP = new Set(["cookie", "user-agent", "origin", "referer", "host", "content-length",
  "accept-encoding", "connection", "content-type", "authorization", "client-token"]);

async function mergeStore(key, patch) {
  const cur = (await chrome.storage.local.get(key))[key] || {};
  await chrome.storage.local.set({ [key]: { ...cur, ...patch } });
}

chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    try {
      const u = new URL(d.url);
      let op, hash, variables;
      if (d.method === "POST" && d.requestBody?.raw?.[0]?.bytes) {
        const body = JSON.parse(new TextDecoder().decode(d.requestBody.raw[0].bytes));
        op = body.operationName;
        hash = body.extensions?.persistedQuery?.sha256Hash;
        variables = body.variables;
      } else {
        op = u.searchParams.get("operationName");
        hash = JSON.parse(u.searchParams.get("extensions") || "{}").persistedQuery?.sha256Hash;
        variables = JSON.parse(u.searchParams.get("variables") || "{}");
      }
      if (op && hash) {
        mergeStore("pathfinderOps", { [op]: { hash, method: d.method, endpoint: u.origin + u.pathname, variables: variables || {}, at: Date.now() } });
      }
    } catch {}
  },
  { urls: ["https://api-partner.spotify.com/pathfinder/*"] },
  ["requestBody"]
);

chrome.webRequest.onSendHeaders.addListener(
  (d) => {
    if (d.initiator?.startsWith("chrome-extension://")) return;
    const m = d.url.match(/\/playlist\/v2\/user\/([^/]+)\/rootlist/);
    if (m) chrome.storage.local.set({ spotifyUser: decodeURIComponent(m[1]) });
    if (!d.url.includes("/pathfinder/")) return;
    const keep = {};
    for (const h of d.requestHeaders || []) {
      const n = h.name.toLowerCase();
      if (!PF_SKIP.has(n) && !n.startsWith("sec-")) keep[n] = h.value;
    }
    chrome.storage.local.set({ pathfinderHeaders: keep });
  },
  { urls: ["https://*.spotify.com/*"] },
  ["requestHeaders", "extraHeaders"]
);

// ---- Read the request codes straight from the web player's code ---------------
// The web player's JavaScript lists every request it can make with its current
// code (operation name + sha256). Reading it there means Crate doesn't have to
// wait for the player to happen to make a request.
const PF_ENDPOINT = "https://api-partner.spotify.com/pathfinder/v2/query";
let bundleLearned = 0;
async function learnFromBundle(force) {
  if (!force && Date.now() - bundleLearned < 6 * 3600 * 1000) return { ok: true, cached: true };
  const html = await (await fetch("https://open.spotify.com/", { credentials: "omit" })).text();
  const urls = [...new Set([...html.matchAll(/https:\/\/[a-z0-9.-]*spotifycdn\.com\/[^"'\s]+?\.js/g)].map((m) => m[0]))];
  const found = {};
  let version = null;
  for (const u of urls.slice(0, 12)) {
    let js;
    try { js = await (await fetch(u)).text(); } catch { continue; }
    for (const m of js.matchAll(/"([A-Za-z][A-Za-z0-9_]+)","(?:query|mutation)","([0-9a-f]{64})"/g)) found[m[1]] = m[2];
    version ||= (js.match(/clientVersion:"([0-9][^"]{3,60})"/) || js.match(/"spotify-app-version"\s*[:,]\s*"([^"]+)"/) || [])[1] || null;
  }
  if (!Object.keys(found).length) return { ok: false, error: "Couldn't read request codes from the web player" };
  const { pathfinderOps: cur = {} } = await chrome.storage.local.get("pathfinderOps");
  const next = { ...cur };
  for (const [op, hash] of Object.entries(found)) {
    // a request seen live (with its exact variables) wins unless its code is outdated
    if (!cur[op] || cur[op].hash !== hash) next[op] = { hash, method: "POST", endpoint: PF_ENDPOINT, variables: cur[op]?.hash === hash ? cur[op].variables : {}, source: "bundle", at: Date.now() };
  }
  await chrome.storage.local.set({ pathfinderOps: next, ...(version ? { spotifyAppVersion: version } : {}) });
  bundleLearned = Date.now();
  return { ok: true, count: Object.keys(found).length };
}

// Liked Songs: the web player loads them like a playlist with a special ID. Learn it
// by opening Liked Songs in a hidden tab and noting what the player asks for.
let likedWatch = null;
chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (!likedWatch || d.tabId !== likedWatch.tabId) return;
    try {
      let body = {};
      if (d.requestBody?.raw?.[0]?.bytes) body = JSON.parse(new TextDecoder().decode(d.requestBody.raw[0].bytes));
      else { const u = new URL(d.url); body = { operationName: u.searchParams.get("operationName"), variables: JSON.parse(u.searchParams.get("variables") || "{}") }; }
      const op = body.operationName || "";
      if (/^fetchPlaylist/.test(op) && body.variables?.uri) likedWatch.done({ uri: body.variables.uri, op });
      else if (op === "fetchLibraryTracks") likedWatch.done({ library: true, op });
    } catch {}
  },
  { urls: ["https://api-partner.spotify.com/pathfinder/*"] },
  ["requestBody"]
);

async function discoverLiked() {
  const { likedSource } = await chrome.storage.local.get("likedSource");
  if (likedSource) return { ok: true, ...likedSource };
  const tab = await chrome.tabs.create({ url: "https://open.spotify.com/collection/tracks", active: false });
  const res = await new Promise((resolve) => {
    const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 10000);
    const t = setTimeout(() => finish(null), 25000);
    function finish(v) { clearTimeout(t); clearInterval(keepAlive); likedWatch = null; resolve(v); }
    likedWatch = { tabId: tab.id, done: finish };
  });
  try { await chrome.tabs.remove(tab.id); } catch {}
  if (!res) return { ok: false, error: "Couldn't see how the web player loads Liked Songs" };
  await chrome.storage.local.set({ likedSource: res });
  return { ok: true, ...res };
}

// Visit a page in a hidden tab so the web player makes (and we learn) a request type.
let discovering = Promise.resolve();
function discover(path, ops, timeoutMs = 20000) {
  const run = async () => {
    const have = (await chrome.storage.local.get("pathfinderOps")).pathfinderOps || {};
    if (ops.some((o) => have[o])) return { ok: true };
    const tab = await chrome.tabs.create({ url: "https://open.spotify.com" + path, active: false });
    const found = await new Promise((resolve) => {
      const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 10000);
      const finish = (v) => { clearTimeout(t); clearInterval(keepAlive); chrome.storage.onChanged.removeListener(on); resolve(v); };
      const on = (c) => { const v = c.pathfinderOps?.newValue; if (v && ops.some((o) => v[o])) setTimeout(() => finish(true), 800); };
      const t = setTimeout(() => finish(false), timeoutMs);
      chrome.storage.onChanged.addListener(on);
    });
    try { await chrome.tabs.remove(tab.id); } catch {}
    return found ? { ok: true } : { ok: false, error: `Couldn't learn ${ops[0]} from the web player` };
  };
  const p = discovering.then(run, run);
  discovering = p.catch(() => {});
  return p;
}

async function freshAuth() {
  const { spotifyAuth } = await chrome.storage.local.get("spotifyAuth");
  if (spotifyAuth?.token && Date.now() - spotifyAuth.capturedAt < TOKEN_MAX_AGE) return spotifyAuth;
  return null;
}

function waitForNewToken(since, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false, grace = null;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(keepAlive);
      chrome.storage.onChanged.removeListener(onChange);
      resolve(v);
    };
    const onChange = (changes) => {
      const v = changes.spotifyAuth?.newValue;
      if (v?.token && v.capturedAt >= since && !grace) {
        // give the player a moment to also call spclient (for client-token + folders)
        grace = setTimeout(async () => done((await chrome.storage.local.get("spotifyAuth")).spotifyAuth), 3000);
      }
    };
    // keep the service worker awake while we wait
    const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 10000);
    const timer = setTimeout(async () => {
      // timed out — but use whatever arrived during the wait, if anything
      const { spotifyAuth } = await chrome.storage.local.get("spotifyAuth");
      done(spotifyAuth?.token && spotifyAuth.capturedAt >= since ? spotifyAuth : null);
    }, timeoutMs);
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
    // Reuse a Spotify tab you already have open (just reload it); otherwise open one quietly.
    const [existing] = await chrome.tabs.query({ url: "https://open.spotify.com/*" });
    let tab, opened = false;
    if (existing) {
      tab = existing;
      await chrome.tabs.reload(existing.id);
    } else {
      tab = await chrome.tabs.create({ url: "https://open.spotify.com/collection/tracks", active: false });
      opened = true;
    }
    const auth = await waitForNewToken(since, 25000);
    if (opened) { try { await chrome.tabs.remove(tab.id); } catch {} }
    if (!auth) return { ok: false, error: "Spotify didn't respond. Click \u201cOpen Spotify\u201d, make sure you're logged in, then click \u201cUse Chrome sign-in\u201d again." };
    return { ok: true, auth };
  })();
  try { return await refreshing; } finally { refreshing = null; }
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type === "ensureSpotifyAuth") {
    ensureSpotifyAuth(!!msg.force).then(reply, (e) => reply({ ok: false, error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === "learnBundle") {
    learnFromBundle(!!msg.force).then(reply, (e) => reply({ ok: false, error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === "discoverLiked") {
    discoverLiked().then(reply, (e) => reply({ ok: false, error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === "discover") {
    discover(msg.path, msg.ops, msg.timeout).then(reply, (e) => reply({ ok: false, error: String(e) }));
    return true;
  }
  if (msg?.type === "forgetOp") {
    chrome.storage.local.get("pathfinderOps").then(({ pathfinderOps = {} }) => {
      delete pathfinderOps[msg.op];
      chrome.storage.local.set({ pathfinderOps }).then(() => reply({ ok: true }));
    });
    return true;
  }
  if (msg?.type === "clearSpotifyAuth") {
    lastWrite = { token: "", at: 0 };
    chrome.storage.local.remove("spotifyAuth").then(() => reply({ ok: true }));
    return true;
  }
  if (msg?.type === "spotifyPageToken" && sender.url?.startsWith("https://open.spotify.com/")) {
    record(msg);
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
chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create("poll", { periodInMinutes: 0.5 });
  chrome.storage.local.remove(["spotifyPause", "likedSource"]); // fresh start after an update
});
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
