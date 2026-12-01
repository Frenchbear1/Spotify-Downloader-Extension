import { Spotify } from "./lib/spotify.js";
import { parseCookieFile, toNetscape, filterDomain, installIntoChrome, chromeCookiesFor } from "./lib/cookies.js";

const HELPER = "http://127.0.0.1:8765";
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function fmtLeft(sec) {
  if (sec == null) return "estimating…";
  sec = Math.max(0, Math.round(sec));
  if (sec < 10) return "a few seconds left";
  if (sec < 60) return `${sec}s left`;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s2 = sec % 60;
  if (h) return `${h}h ${m}m left`;
  return m < 10 ? `${m}m ${String(s2).padStart(2, "0")}s left` : `${m}m left`;
}
function fmtFinish(sec) {
  if (sec == null || sec < 60) return "";
  const d = new Date(Date.now() + sec * 1000);
  return ` · done around ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}
const fmtDur = (ms) => { const s = Math.round((ms || 0) / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

const sp = new Spotify();
const state = {
  helperOnline: false,
  settingsLoaded: false,
  spotifyOk: false,
  nodes: new Map(),        // key -> collection node {key,type,name,image,total,folderPath,...}
  folders: new Map(),      // folder key -> {name, childKeys:[collection keys, recursive]}
  tracks: new Map(),       // key -> loaded tracks
  sel: new Map(),          // key -> {all:true} | {pos:Set<number>}
  loading: new Map(),      // key -> promise
};

// ------------------------------------------------------------- helper API ---
async function helper(path, body) {
  const res = await fetch(HELPER + path, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Helper error ${res.status}`);
  return data;
}

async function pollStatus() {
  try {
    const s = await helper("/status");
    state.helperOnline = true;
    $("#helperPill").textContent = `Helper running · v${s.version}`;
    const mine = chrome.runtime.getManifest().version;
    state.helperOutdated = s.version !== mine;
    $("#helperOld").classList.toggle("hidden", !state.helperOutdated);
    $("#helperOldVer").textContent = `v${s.version}, extension is v${mine}`;
    $("#helperPill").className = "pill on";
    $("#helperHelp").classList.add("hidden");
    const miss = [];
    if (!s.ffmpeg) miss.push("ffmpeg");
    if (!s.deno) miss.push("Deno");
    if (!s.ytdlp) miss.push("yt-dlp");
    if (!s.ytmusicapi) miss.push("ytmusicapi");
    if (!s.mutagen) miss.push("mutagen");
    $("#envWarn").classList.toggle("hidden", !miss.length);
    if (miss.length) $("#envWarn").innerHTML = `<b>Helper is missing: ${miss.join(", ")}.</b> Run <code>setup.bat</code> in the helper folder again, then restart the helper.`;
    setConn("youtube", s.cookies.youtube, s.cookies.youtube ? "Cookies saved in the helper" : "Not connected — public videos still work");
    setConn("ytmusic", s.cookies.ytmusic, s.cookies.ytmusic ? "Cookies saved in the helper" : "Not connected — Premium gets higher-quality audio");
    if (!state.settingsLoaded) loadSettings();
  } catch {
    state.helperOnline = false;
    $("#helperPill").textContent = "Helper not running";
    $("#helperPill").className = "pill off";
    $("#helperHelp").classList.remove("hidden");
    showHelperBanner();
  }
  updateStartButton();
}

// ------------------------------------------------- launcher (native host) ---
// After setup.bat has run once, Chrome is allowed to start the helper for us.
const HOST = "com.crate.helper";
function launcher(cmd, extra = {}) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendNativeMessage(HOST, { cmd, ...extra }, (res) => {
        if (chrome.runtime.lastError) resolve({ ok: false, missing: true, error: chrome.runtime.lastError.message });
        else resolve(res || { ok: false, error: "No answer from launcher" });
      });
    } catch (e) { resolve({ ok: false, missing: true, error: e.message }); }
  });
}

state.launcher = null; // null = unknown, true = installed, false = needs setup.bat
state.starting = false;
function showHelperBanner() {
  $("#helperOff").classList.toggle("hidden", state.starting || state.launcher !== true);
  $("#helperSetup").classList.toggle("hidden", state.starting || state.launcher !== false);
  $("#helperStarting").classList.toggle("hidden", !state.starting);
}

async function startHelper() {
  state.starting = true;
  showHelperBanner();
  const r = await launcher("start");
  state.starting = false;
  if (r.missing) state.launcher = false;
  else if (!r.ok) alert(r.error);
  await pollStatus();
  showHelperBanner();
}
$("#startHelper").addEventListener("click", startHelper);

$("#stopHelper").addEventListener("click", async () => {
  if (!confirm("Stop the helper? Downloads pause until it's started again.")) return;
  try { await helper("/shutdown", {}); } catch {}
  setTimeout(pollStatus, 1200);
});
async function restartHelper() {
  const b = $("#restartHelper");
  b.disabled = true; b.textContent = "Restarting…";
  try { await helper("/shutdown", {}); } catch {}
  for (let i = 0; i < 20 && state.helperOnline; i++) { await new Promise((r) => setTimeout(r, 300)); await pollStatus(); }
  const r = await launcher("start");
  if (r.missing) alert("Couldn't start it automatically. Run setup.bat once, or start the helper yourself.");
  else if (!r.ok) alert(r.error);
  await pollStatus();
  b.disabled = false; b.textContent = "Restart helper";
}
$("#restartHelper").addEventListener("click", restartHelper);

$("#clearJob").addEventListener("click", async () => {
  try {
    const s = await helper("/job");
    if (["running", "paused"].includes(s.status) &&
        !confirm("A run is still going. Clear it? It stops now; songs already saved stay in your folder.")) return;
    await helper("/job/clear", {});
    lastIssuesSig = "";
    $("#events").innerHTML = "";
    $("#issues").innerHTML = "";
    $("#current").innerHTML = "";
    $("#barFill").style.width = "0%";
    pollJob();
  } catch (e) { alert(e.message); }
});

$("#updateTools").addEventListener("click", async () => {
  const r = await launcher("update");
  if (r.missing) return alert("Run setup.bat once first.");
  alert(r.ok ? "Updating in the background (about a minute). Restart the helper afterwards: Stop helper, then Start helper." : r.error);
});
$("#startupToggle").addEventListener("change", async (e) => {
  const r = await launcher("startup", { enabled: e.target.checked });
  if (!r.ok) { e.target.checked = !e.target.checked; alert(r.missing ? "Run setup.bat once first." : r.error); }
});

async function initLauncher() {
  const r = await launcher("ping");
  state.launcher = !r.missing;
  $("#startupToggle").checked = !!r.startup;
  $("#startupToggle").disabled = $("#updateTools").disabled = !state.launcher;
  showHelperBanner();
  if (state.launcher && !r.running) startHelper(); // open the dashboard = helper starts
}

// --------------------------------------------------------------- settings ---
async function loadSettings() {
  try {
    const c = await helper("/settings");
    $("#outDir").value = c.outputDir;
    $("#quality").value = c.quality;
    $("#linkMode").value = c.linkMode;
    $("#saveSongCovers").checked = !!c.saveSongCovers;
    $("#parallel").value = String(c.parallel ?? "auto");
    $("#coverSize").value = c.coverSize || "max";
    $("#embedSize").value = String(c.embedSize ?? 1400);
    $("#downloadMp3").checked = c.downloadMp3 !== false;
    $("#savePlaylistCovers").checked = c.savePlaylistCovers !== false;
    $("#daBarre").checked = !!c.daBarre;
    syncModeUi();
    state.settingsLoaded = true;
  } catch {}
}
function syncModeUi() {
  const mp3 = $("#downloadMp3").checked;
  for (const id of ["quality", "embedSize"]) $("#" + id).disabled = !mp3;
  $("#start").textContent = mp3 ? "Start downloading" : "Save song info";
}
for (const id of ["outDir", "quality", "linkMode", "saveSongCovers", "parallel", "coverSize", "embedSize", "downloadMp3", "savePlaylistCovers", "daBarre"]) {
  $("#" + id).addEventListener("change", () => helper("/settings", {
    outputDir: $("#outDir").value.trim(),
    quality: $("#quality").value,
    linkMode: $("#linkMode").value,
    saveSongCovers: $("#saveSongCovers").checked,
    parallel: $("#parallel").value === "auto" ? "auto" : Number($("#parallel").value),
    coverSize: $("#coverSize").value,
    embedSize: Number($("#embedSize").value),
    downloadMp3: $("#downloadMp3").checked,
    savePlaylistCovers: $("#savePlaylistCovers").checked,
    daBarre: $("#daBarre").checked,
  }).then(syncModeUi).catch((e) => alert(e.message)));
}

// ------------------------------------------------------------ connections ---
function setConn(site, ok, text) {
  const el = $(`.conn[data-site="${site}"]`);
  el.classList.toggle("ok", !!ok);
  $(".conn-status", el).textContent = text;
}

let connecting = false;
async function connectSpotify(force) {
  if (connecting) return;
  connecting = true;
  const t0 = Date.now();
  let waitLeft = 0;
  sp.onWait = (left) => { waitLeft = left; };
  const tick = setInterval(() => {
    if (waitLeft > 0) setConn("spotify", false, `Spotify asked us to pause — continuing in ${waitLeft}s (this is normal, don't click again)`);
    else setConn("spotify", false, `Signing in through the Spotify web player… ${Math.round((Date.now() - t0) / 1000)}s`);
    waitLeft = 0;
  }, 1000);
  setConn("spotify", false, "Signing in through the Spotify web player…");
  try {
    const u = await sp.init(force);
    state.spotifyOk = true;
    setConn("spotify", true, `Signed in as ${u.display_name || u.id}${u.product ? ` · ${u.product}` : ""}`);
    $("#libStatus").textContent = "Ready. Click \u201cLoad my library\u201d.";
  } catch (e) {
    state.spotifyOk = false;
    const msg = e.status === 401 ? "Spotify says you're logged out. Click \u201cOpen Spotify\u201d and log in, then try again." : e.message;
    // Diagnostic line so we can tell which step failed
    const { spotifyAuth: a, pathfinderOps: ops = {} } = await chrome.storage.local.get(["spotifyAuth", "pathfinderOps"]);
    const seen = a?.token
      ? `sign-in seen ${Math.round((Date.now() - a.capturedAt) / 1000)}s ago on ${a.seenOn || "?"}, ${a.clientToken ? "with" : "no"} client token`
      : "no sign-in seen from the Spotify page";
    const learned = Object.keys(ops);
    setConn("spotify", false, `${msg} [Details: ${seen}${e.status ? `, check returned ${e.status}` : ""}, learned: ${learned.length ? learned.join("/") : "none"}]`);
  } finally {
    clearInterval(tick);
    connecting = false;
  }
}

$("#copyDiag").addEventListener("click", async () => {
  const st = await chrome.storage.local.get(null);
  const a = st.spotifyAuth || {};
  const diag = {
    version: chrome.runtime.getManifest().version,
    signIn: a.token ? { seenSecondsAgo: Math.round((Date.now() - a.capturedAt) / 1000), on: a.seenOn, clientToken: !!a.clientToken, spclient: a.spclientHost } : "none",
    user: sp.user, spotifyUser: st.spotifyUser || null, likedSource: st.likedSource || null,
    appVersion: st.spotifyAppVersion || null,
    pauseSecondsLeft: st.spotifyPause ? Math.max(0, Math.round((st.spotifyPause - Date.now()) / 1000)) : 0,
    learned: Object.fromEntries(Object.entries(st.pathfinderOps || {})
      .filter(([k]) => /playlist|library|album|profile|liked/i.test(k))
      .map(([k, v]) => [k, `${v.source || "live"}:${v.hash.slice(0, 8)}`])),
    learnedTotal: Object.keys(st.pathfinderOps || {}).length,
    headers: Object.keys(st.pathfinderHeaders || {}),
    notes: sp.notes,
    card: $('.conn[data-site="spotify"] .conn-status').textContent,
  };
  await navigator.clipboard.writeText(JSON.stringify(diag, null, 1));
  $("#copyDiag").textContent = "Copied ✓";
  setTimeout(() => ($("#copyDiag").textContent = "Copy diagnostics"), 2000);
});

$("#openSpotify").addEventListener("click", () => chrome.tabs.create({ url: "https://open.spotify.com/" }));

// If a Spotify sign-in shows up (e.g. you just logged in at open.spotify.com), connect automatically.
chrome.storage.onChanged.addListener((changes) => {
  if (changes.spotifyAuth?.newValue?.token && !state.spotifyOk && !connecting) connectSpotify(false);
});

async function youtubeFromChrome(site) {
  const urls = site === "ytmusic" ? ["https://music.youtube.com/"] : ["https://www.youtube.com/"];
  const cookies = await chromeCookiesFor(...urls);
  if (!cookies.length) throw new Error("No cookies found. Open the site in Chrome and sign in first.");
  const signedIn = cookies.some((c) => ["LOGIN_INFO", "SAPISID", "__Secure-3PAPISID"].includes(c.name));
  await helper("/cookies", { site, text: toNetscape(cookies) });
  if (!signedIn) alert("Saved, but it looks like you're not signed in on that site in Chrome. Public videos will still work.");
}

for (const conn of document.querySelectorAll(".conn")) {
  const site = conn.dataset.site;
  conn.querySelector('[data-act="chrome"]').addEventListener("click", async () => {
    try {
      if (site === "spotify") return connectSpotify(true);
      await youtubeFromChrome(site);
      pollStatus();
    } catch (e) { alert(e.message); }
  });
  conn.querySelector('[data-act="upload"]').addEventListener("change", async (ev) => {
    const file = ev.target.files[0];
    ev.target.value = "";
    if (!file) return;
    try {
      const all = parseCookieFile(await file.text());
      if (site === "spotify") {
        const mine = filterDomain(all, "spotify.com");
        if (!mine.length) throw new Error("That file has no spotify.com cookies.");
        if (!mine.some((c) => c.name === "sp_dc")) alert("Heads up: no sp_dc cookie found — that's the one that keeps you signed in.");
        const r = await installIntoChrome(mine);
        setConn("spotify", false, `Loaded ${r.ok} cookies${r.failed ? ` (${r.failed} skipped)` : ""}. Signing in…`);
        await chrome.runtime.sendMessage({ type: "clearSpotifyAuth" });
        await connectSpotify(true);
      } else {
        const mine = filterDomain(all, "youtube.com", "google.com");
        if (!mine.length) throw new Error("That file has no youtube.com cookies.");
        await helper("/cookies", { site, text: toNetscape(mine) });
        pollStatus();
      }
    } catch (e) { alert("Couldn't use that cookie file: " + e.message); }
  });
  conn.querySelector('[data-act="clear"]')?.addEventListener("click", async () => {
    try { await helper("/cookies", { site, text: "" }); pollStatus(); } catch (e) { alert(e.message); }
  });
}

// ---------------------------------------------------------------- library ---
$("#loadLib").addEventListener("click", loadLibrary);

async function loadLibrary() {
  const btn = $("#loadLib");
  btn.disabled = true;
  try {
    if (!state.spotifyOk) await connectSpotify(false);
    if (!state.spotifyOk) throw new Error("Connect Spotify first.");
    sp.onWait = (s) => ($("#libStatus").textContent = `Spotify asked us to pause — continuing in ${s}s (this is normal)…`);
    $("#libStatus").textContent = "Reading your playlists and folders…";
    const { tree, foldersOk } = await sp.libraryTree((n, t) => ($("#libStatus").textContent = `Reading playlists… ${n}${t ? "/" + t : ""}`));
    $("#libStatus").textContent = "Reading Liked Songs and saved albums…";
    let likedTotal = null, albums = [];
    try { likedTotal = await sp.likedCount(); } catch {}
    try { albums = await sp.savedAlbums(); } catch (e) { console.warn(e); }
    buildIndex(tree, likedTotal, albums);
    renderTree(tree, likedTotal, albums);
    const nPl = [...state.nodes.values()].filter((n) => n.type === "playlist").length;
    $("#libStatus").textContent = `${nPl} playlists, ${albums.length} saved albums${likedTotal != null ? `, ${likedTotal} liked songs` : ""}.` +
      (foldersOk ? "" : " (Couldn't read your playlist folders, so playlists are listed without them.)");
    $("#libTools").classList.remove("hidden");
  } catch (e) {
    $("#libStatus").textContent = "Couldn't load library: " + e.message;
  } finally {
    btn.disabled = false;
    updateSummary();
  }
}

function buildIndex(tree, likedTotal, albums) {
  state.nodes.clear();
  state.folders.clear();
  state.nodes.set("liked", { key: "liked", type: "liked", name: "Liked Songs", total: likedTotal, folderPath: [] });
  const walk = (nodes, path, fkey) => {
    const keys = [];
    nodes.forEach((n, i) => {
      if (n.type === "folder") {
        const k = `${fkey}/f${i}`;
        const childKeys = walk(n.children, [...path, n.name], k);
        state.folders.set(k, { name: n.name, childKeys });
        n._key = k;
        keys.push(...childKeys);
      } else {
        const k = `pl:${n.id}`;
        n._key = k;
        if (!state.nodes.has(k)) state.nodes.set(k, { ...n, key: k, folderPath: ["Playlists", ...path] });
        keys.push(k);
      }
    });
    return keys;
  };
  state.folders.set("allPlaylists", { name: "Playlists", childKeys: walk(tree, [], "root") });
  for (const a of albums) state.nodes.set(`al:${a.id}`, { ...a, key: `al:${a.id}`, folderPath: ["Albums"] });
  state.folders.set("allAlbums", { name: "Saved albums", childKeys: albums.map((a) => `al:${a.id}`) });
}

function collectionRow(n) {
  const img = n.type === "liked" ? `<div class="ph liked"></div>` : n.image ? `<img src="${esc(n.image)}" loading="lazy" alt="">` : `<div class="ph"></div>`;
  const meta = [n.total != null ? `${n.total} songs` : null, n.owner].filter(Boolean).join(" · ");
  return `<div class="node" data-node="${esc(n.key)}">
    <div class="node-row">
      <span class="caret" data-expand="${esc(n.key)}" title="Pick individual songs">▸</span>
      <input type="checkbox" data-key="${esc(n.key)}">
      ${img}<span class="name">${esc(n.name)}</span><span class="meta">${esc(meta)}</span>
    </div>
    <div class="tracks hidden" data-tracks="${esc(n.key)}"></div>
  </div>`;
}

function folderBlock(fkey, name, inner, open = true) {
  return `<div class="node folder" data-folder-node="${esc(fkey)}" data-name="${esc(name.toLowerCase())}">
    <div class="node-row">
      <span class="caret" data-toggle="${esc(fkey)}">${open ? "▾" : "▸"}</span>
      <input type="checkbox" data-folder="${esc(fkey)}">
      <div class="ph folder">▣</div><span class="name">${esc(name)}</span>
      <span class="meta">${state.folders.get(fkey).childKeys.length} items</span>
    </div>
    <div class="children ${open ? "" : "hidden"}">${inner}</div>
  </div>`;
}

function renderTree(tree, likedTotal, albums) {
  const renderNodes = (nodes) => nodes.map((n) =>
    n.type === "folder" ? folderBlock(n._key, n.name, renderNodes(n.children), false) : collectionRow(state.nodes.get(n._key))
  ).join("");
  $("#tree").innerHTML =
    `<div class="section-label">Liked</div>${collectionRow(state.nodes.get("liked"))}` +
    `<div class="section-label">Playlists &amp; folders (your sidebar order)</div>${folderBlock("allPlaylists", "All playlists", renderNodes(tree), true)}` +
    (albums.length ? `<div class="section-label">Albums</div>${folderBlock("allAlbums", "Saved albums", albums.map((a) => collectionRow(state.nodes.get(`al:${a.id}`))).join(""), false)}` : "");
  refreshChecks();
}

// expand/collapse + checkbox handling (event delegation)
$("#tree").addEventListener("click", async (e) => {
  const tog = e.target.closest("[data-toggle]");
  if (tog) {
    const kids = tog.closest(".node").querySelector(":scope > .children");
    kids.classList.toggle("hidden");
    tog.textContent = kids.classList.contains("hidden") ? "▸" : "▾";
    return;
  }
  const exp = e.target.closest("[data-expand]");
  if (exp) {
    const key = exp.dataset.expand;
    const box = $(`[data-tracks="${CSS.escape(key)}"]`);
    if (!box.classList.contains("hidden")) { box.classList.add("hidden"); exp.textContent = "▸"; return; }
    box.classList.remove("hidden");
    exp.textContent = "▾";
    box.innerHTML = `<span class="muted">Loading songs…</span>`;
    try { renderTracks(key, await loadTracks(key)); }
    catch (err) { box.innerHTML = `<span class="muted">Couldn't load songs: ${esc(err.message)}</span>`; }
  }
});

$("#tree").addEventListener("change", (e) => {
  const t = e.target;
  if (t.dataset.key) {
    t.checked ? state.sel.set(t.dataset.key, { all: true }) : state.sel.delete(t.dataset.key);
  } else if (t.dataset.folder) {
    for (const k of state.folders.get(t.dataset.folder).childKeys) t.checked ? state.sel.set(k, { all: true }) : state.sel.delete(k);
  } else if (t.dataset.pos) {
    const key = t.dataset.coll, pos = Number(t.dataset.pos);
    const all = (state.tracks.get(key) || []).map((x) => x.position);
    const cur = state.sel.get(key);
    let set = cur?.all ? new Set(all) : new Set(cur?.pos || []);
    t.checked ? set.add(pos) : set.delete(pos);
    if (!set.size) state.sel.delete(key);
    else if (set.size === all.length) state.sel.set(key, { all: true });
    else state.sel.set(key, { pos: set });
  } else return;
  refreshChecks();
});

function selState(key) {
  const s = state.sel.get(key);
  if (!s) return "none";
  return s.all ? "all" : "some";
}

function refreshChecks() {
  document.querySelectorAll("#tree input[data-key]").forEach((cb) => {
    const st = selState(cb.dataset.key);
    cb.checked = st === "all";
    cb.indeterminate = st === "some";
  });
  document.querySelectorAll("#tree input[data-folder]").forEach((cb) => {
    const keys = state.folders.get(cb.dataset.folder).childKeys;
    const n = keys.filter((k) => selState(k) === "all").length;
    const any = keys.some((k) => selState(k) !== "none");
    cb.checked = keys.length > 0 && n === keys.length;
    cb.indeterminate = any && !cb.checked;
  });
  document.querySelectorAll("#tree input[data-pos]").forEach((cb) => {
    const s = state.sel.get(cb.dataset.coll);
    cb.checked = !!s && (s.all || s.pos.has(Number(cb.dataset.pos)));
  });
  updateSummary();
}

function renderTracks(key, tracks) {
  const box = $(`[data-tracks="${CSS.escape(key)}"]`);
  if (!tracks.length) { box.innerHTML = `<span class="muted">No songs.</span>`; return; }
  box.innerHTML = tracks.map((t) => `<label>
      <input type="checkbox" data-coll="${esc(key)}" data-pos="${t.position}">
      <span class="pos">${t.position}</span>
      <span>${esc(t.name)} <span class="ar">— ${esc(t.artists.join(", "))}</span>${t.isLocal ? ' <span class="muted">(local file)</span>' : ""}</span>
      <span class="dur">${fmtDur(t.durationMs)}</span></label>`).join("");
  refreshChecks();
}

function loadTracks(key) {
  if (state.tracks.has(key)) return Promise.resolve(state.tracks.get(key));
  if (state.loading.has(key)) return state.loading.get(key);
  const n = state.nodes.get(key);
  const p = (async () => {
    let tracks;
    if (n.type === "liked") tracks = await sp.likedTracks();
    else if (n.type === "album") tracks = await sp.albumTracks(n);
    else tracks = await sp.playlistTracks(n.id);
    state.tracks.set(key, tracks);
    return tracks;
  })().finally(() => state.loading.delete(key));
  state.loading.set(key, p);
  return p;
}

$("#filter").addEventListener("input", () => {
  const q = $("#filter").value.trim().toLowerCase();
  document.querySelectorAll("#tree .node[data-node]").forEach((el) => {
    const n = state.nodes.get(el.dataset.node);
    el.classList.toggle("hidden", !!q && !n.name.toLowerCase().includes(q));
  });
  // show folders that contain a visible match, and open them while filtering
  [...document.querySelectorAll("#tree .node.folder")].reverse().forEach((f) => {
    const visible = !!f.querySelector(".node[data-node]:not(.hidden)");
    f.classList.toggle("hidden", !!q && !visible && !f.dataset.name.includes(q));
    if (q && visible) f.querySelector(":scope > .children").classList.remove("hidden");
  });
});
$("#selAll").addEventListener("click", () => { for (const k of state.nodes.keys()) state.sel.set(k, { all: true }); refreshChecks(); });
$("#selNone").addEventListener("click", () => { state.sel.clear(); refreshChecks(); });

function updateSummary() {
  let colls = 0, songs = 0;
  for (const [k, s] of state.sel) {
    colls++;
    songs += s.all ? (state.tracks.get(k)?.length ?? state.nodes.get(k)?.total ?? 0) : s.pos.size;
  }
  $("#selSummary").textContent = colls ? `${colls} collection${colls > 1 ? "s" : ""} · about ${songs} songs` : "Nothing selected";
  updateStartButton();
}
function updateStartButton() {
  $("#start").disabled = !state.sel.size || !state.helperOnline || state.helperOutdated;
  $("#start").title = !state.helperOnline ? "Start the helper first" : state.helperOutdated ? "Restart the helper first (it's an older version)" : "";
}

// ------------------------------------------------------------------ start ---
$("#start").addEventListener("click", async () => {
  const btn = $("#start");
  btn.disabled = true;
  try {
    // Read the selected playlists from Spotify 4 at a time (Spotify's pacing still applies)
    const picked = [...state.sel.entries()];
    const collections = new Array(picked.length);
    let next = 0, finished = 0, songs = 0;
    const t0 = Date.now();
    const expected = picked.reduce((a, [k, sel]) => a + (sel.all ? (state.nodes.get(k)?.total || 0) : sel.pos.size), 0);
    const progress = () => {
      const el = (Date.now() - t0) / 1000;
      const left = songs > 50 && expected > songs ? ` · ${fmtLeft((expected - songs) * el / songs)}` : "";
      btn.textContent = `Reading from Spotify… ${finished} of ${picked.length} (${songs.toLocaleString()} songs)${left}`;
    };
    progress();
    const worker = async () => {
      while (next < picked.length) {
        const idx = next++;
        const [key, s] = picked[idx];
        const n = state.nodes.get(key);
        const all = await loadTracks(key);
        const tracks = s.all ? all : all.filter((t) => s.pos.has(t.position));
        let cover = n.image;
        if (n.type === "playlist" && !cover) { try { cover = (await sp.playlistDetails(n.id)).image; } catch {} }
        if (tracks.length) collections[idx] = {
          key, type: n.type, name: n.name, folderPath: n.folderPath, coverUrl: cover || null,
          description: n.description || null, owner: n.owner || null, spotifyUrl: n.url || null,
          totalInSpotify: all.length, tracks,
        };
        finished++;
        songs += tracks.length;
        progress();
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    const ready = collections.filter(Boolean); // keep your selection's order
    try {
      const cur = await helper("/job");
      const left = (cur.counts?.pending || 0) + (cur.counts?.matching || 0) + (cur.counts?.downloading || 0);
      if (["running", "paused"].includes(cur.status) && left &&
          !confirm(`The last run still has ${left} song${left > 1 ? "s" : ""} to go. Start this new run instead? (The old one stops; anything already saved stays.)`)) return;
    } catch {}
    btn.textContent = "Sending to helper…";
    await helper("/job", {
      options: {
        downloadMp3: $("#downloadMp3").checked,
        saveSongCovers: $("#saveSongCovers").checked,
        savePlaylistCovers: $("#savePlaylistCovers").checked,
        daBarre: $("#daBarre").checked,
      },
      collections: ready, outputDir: $("#outDir").value.trim() || undefined });
    $("#progressCard").scrollIntoView({ behavior: "smooth" });
    pollJob();
  } catch (e) {
    alert("Couldn't start: " + e.message);
  } finally {
    syncModeUi();
    updateStartButton();
  }
});

// --------------------------------------------------------------- progress ---
const ctl = (id, path) => $(id).addEventListener("click", () => helper(path, {}).then(pollJob).catch((e) => alert(e.message)));
ctl("#pause", "/job/pause");
ctl("#resume", "/job/resume");
ctl("#retry", "/job/retry-failed");
ctl("#openFolder", "/open-folder");
$("#cancel").addEventListener("click", () => {
  if (confirm("Stop downloading? Songs already finished stay in your folders.")) helper("/job/cancel", {}).then(pollJob).catch((e) => alert(e.message));
});

let lastIssuesSig = "";
async function pollJob() {
  if (!state.helperOnline) return;
  let s;
  try { s = await helper("/job"); } catch { return; }
  const c = s.counts || {};
  $("#barFill").style.width = `${s.percent || 0}%`;
  const labels = { idle: "Idle", running: $("#downloadMp3").checked ? "Downloading" : "Saving info", paused: "Paused", done: "Finished", cancelled: "Cancelled" };
  const timeLeft = s.status === "running"
    ? ` · ${s.stage ? `${s.stage} ${s.stageDone}/${s.stageTotal}: ` : ""}${fmtLeft(s.eta)}${fmtFinish(s.eta)}${s.speed ? ` · ${Math.round(s.speed).toLocaleString()} ${s.speedUnit || "songs"}/min` : ""}`
    : "";
  $("#progText").textContent = s.total
    ? `${labels[s.status] || s.status} · ${c.done || 0} done, ${c.failed || 0} failed, ${(c.pending || 0) + (c.matching || 0) + (c.downloading || 0) + (c.tagging || 0)} to go${timeLeft}`
    : "No downloads yet.";
  const active = s.active || (s.current ? [s.current] : []);
  $("#current").innerHTML = active.length && s.status !== "done"
    ? `<div class="muted small">${active.length} of ${s.parallel || active.length} slots busy</div>` +
      active.slice(0, 6).map((a) => `<div class="slot"><b>${esc(a.stage)}</b> ${esc(a.label)}${a.stage === "Downloading" ? `<span class="pct">${a.progress || 0}%</span>` : ""}
        <div class="mini"><div style="width:${a.stage === "Downloading" ? a.progress || 0 : a.stage === "Tagging" ? 100 : 5}%"></div></div></div>`).join("") +
      (active.length > 6 ? `<div class="muted small">+${active.length - 6} more working…</div>` : "")
    : "";
  $("#pause").disabled = s.status !== "running";
  $("#resume").disabled = !["paused", "cancelled"].includes(s.status);
  $("#retry").disabled = !(c.failed || c.skipped);
  $("#cancel").disabled = !["running", "paused"].includes(s.status);
  $("#events").innerHTML = [...(s.events || [])].reverse().map((e) =>
    `<li><span class="muted">${new Date(e.t * 1000).toLocaleTimeString()}</span> ${esc(e.msg)}</li>`).join("");

  const issues = [...(s.failed || []).map((t) => ({ ...t, bad: true })), ...(s.lowConfidence || [])];
  const sig = JSON.stringify(issues.map((t) => [t.id, t.state, t.match?.url]));
  if (sig === lastIssuesSig || document.activeElement?.closest?.("#issues")) return;
  lastIssuesSig = sig;
  $("#issues").innerHTML = issues.length ? issues.map((t) => `<li>
      <div><b>${esc(t.name)}</b> <span class="muted">— ${esc((t.artists || []).join(", "))}</span></div>
      <div class="why ${t.bad ? "bad" : ""}">${t.bad ? esc(t.error || "Failed") : `Low-confidence match (score ${t.match?.score})`}
        ${t.match?.url ? ` · <a href="${esc(t.match.url)}" target="_blank">what we used</a>` : ""}</div>
      ${(t.alternatives || []).filter((a) => a.url !== t.match?.url).slice(0, 3).map((a) =>
        `<div class="small"><a href="${esc(a.url)}" target="_blank">${esc(a.title)}</a> <span class="muted">${esc(a.channel || "")} · score ${a.score}</span>
         <button class="btn small" data-use="${esc(t.id)}" data-url="${esc(a.url)}">Use this</button></div>`).join("")}
      <div class="fix"><input type="text" placeholder="Paste the right YouTube link" data-fix-input="${esc(t.id)}"><button class="btn small" data-fix="${esc(t.id)}">Fix</button></div>
    </li>`).join("") : `<li class="muted">Nothing yet. Failed or unsure matches show up here.</li>`;
}

$("#issues").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-fix],[data-use]");
  if (!b) return;
  const id = b.dataset.fix || b.dataset.use;
  const url = b.dataset.url || $(`[data-fix-input="${CSS.escape(id)}"]`).value.trim();
  try {
    await helper("/job/override", { id, url });
    b.textContent = "Queued ✓";
    b.disabled = true;
    lastIssuesSig = "";
  } catch (err) { alert(err.message); }
});

// ------------------------------------------------------------------- boot ---
(async () => {
  await initLauncher();
  await pollStatus();
  setInterval(pollStatus, 5000);
  setInterval(pollJob, 1500);
  pollJob();
  // Reconnect silently if we already have a fresh Spotify sign-in
  const { spotifyAuth } = await chrome.storage.local.get("spotifyAuth");
  if (spotifyAuth?.token && Date.now() - spotifyAuth.capturedAt < 45 * 60 * 1000) connectSpotify(false);
})();
