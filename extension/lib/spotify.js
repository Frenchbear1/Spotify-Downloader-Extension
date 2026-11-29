// Reads your Spotify library using the web player's own sign-in.
// No Spotify developer account / Client ID is needed.

const API = "https://api.spotify.com/v1";
const MIN_GAP_MS = 400; // official API: at most ~2.5 requests per second
const PF_GAP_MS = 120;  // web player requests
const PF_ENDPOINT = "https://api-partner.spotify.com/pathfinder/v2/query";
// Variables each web player request expects (anything learned live overrides these)
const DEFAULT_VARS = {
  fetchPlaylist: { enableWatchFeedEntrypoint: false },
  fetchPlaylistContents: {},
  fetchPlaylistMetadata: { enableWatchFeedEntrypoint: false },
  getAlbum: { locale: "" },
  queryAlbumTracks: {},
  profileAttributes: {},
  fetchLibraryTracks: {},
  libraryV3: { filters: [], order: null, textFilter: "", features: ["LIKED_SONGS", "YOUR_EPISODES"], flatten: false,
    expandedFolders: [], folderUri: null, includeFoldersWhenFlattening: true },
};
const LIKED_FALLBACK_URI = "spotify:playlist:37i9dQZF1F5p3rmiWPIYgZ";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class SpotifyError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

export function bestImage(images) {
  if (!images?.length) return null;
  return [...images].sort((a, b) => (b.width || 0) - (a.width || 0))[0].url;
}

export function normalizeTrack(t, extra = {}) {
  if (!t || !t.name || t.type === "episode") return null;
  const album = extra.album || t.album || {};
  return {
    id: t.id || null,
    uri: t.uri || null,
    name: t.name,
    artists: (t.artists || []).map((a) => a?.name).filter(Boolean),
    album: album.name || null,
    albumArtist: album.artists?.[0]?.name || null,
    albumImage: bestImage(album.images),
    albumTotalTracks: album.total_tracks || null,
    releaseDate: album.release_date || null,
    durationMs: t.duration_ms || 0,
    trackNumber: t.track_number || null,
    discNumber: t.disc_number || null,
    isrc: t.external_ids?.isrc || null,
    explicit: !!t.explicit,
    isLocal: !!t.is_local,
    addedAt: extra.addedAt || null,
  };
}

// Turns Spotify's internal "rootlist" (your sidebar, including folders) into a tree.
// ---- parsing the web player's responses ------------------------------------------
// Spotify's internal shapes change now and then, so these look for fields by
// meaning instead of exact paths.
export function findObj(root, pred, maxNodes = 20000) {
  const q = [root];
  let n = 0;
  while (q.length && n++ < maxNodes) {
    const o = q.shift();
    if (!o || typeof o !== "object") continue;
    if (!Array.isArray(o) && pred(o)) return o;
    for (const v of Array.isArray(o) ? o : Object.values(o)) if (v && typeof v === "object") q.push(v);
  }
  return null;
}

export function findContent(d) {
  return findObj(d, (o) => Array.isArray(o.items) && typeof o.totalCount === "number" &&
    (o.items.length === 0 ? "pagingInfo" in o : o.items.some((it) => it && (it.itemV2 || it.track || it.item || it.addedAt || it.uid))));
}

export function bestSource(sources) {
  if (!sources?.length) return null;
  return [...sources].sort((a, b) => (b.width || b.maxWidth || 0) - (a.width || a.maxWidth || 0))[0].url;
}

const uniq = (a) => [...new Set(a.filter(Boolean))];

// One row of a track list -> Crate's track format
export function pfTrackFromItem(it, extra = {}) {
  const wrap = it?.itemV2 || it?.track || it?.item || it;
  const d = wrap?.data || wrap;
  if (!d || typeof d !== "object") return null;
  const type = d.__typename;
  if (type && !/Track/.test(type)) return null; // episodes, unavailable items
  const uri = d.uri || wrap?._uri || wrap?.uri || null;
  const name = d.name;
  if (!name) return null;
  const artists = uniq([...(d.firstArtist?.items || []), ...(d.otherArtists?.items || []), ...(d.artists?.items || [])]
    .map((a) => a?.profile?.name || a?.name));
  if (!artists.length && d.artist?.name) artists.push(d.artist.name); // local files
  const al = extra.album || d.albumOfTrack || d.album || {};
  const ms = d.trackDuration?.totalMilliseconds ?? d.duration?.totalMilliseconds ?? d.localTrackDuration?.totalMilliseconds ?? d.duration_ms ?? 0;
  return {
    id: uri?.startsWith("spotify:track:") ? uri.split(":")[2] : null,
    uri,
    name,
    artists,
    album: al.name || null,
    albumArtist: al.artists?.items?.[0]?.profile?.name || extra.albumArtist || artists[0] || null,
    albumImage: bestSource(al.coverArt?.sources) || extra.albumImage || null,
    albumTotalTracks: al.tracks?.totalCount || al.tracksV2?.totalCount || null,
    releaseDate: (al.date?.isoString || "").slice(0, 10) || extra.releaseDate || null,
    durationMs: ms,
    trackNumber: d.trackNumber || null,
    discNumber: d.discNumber || null,
    isrc: null,
    explicit: d.contentRating?.label === "EXPLICIT",
    isLocal: !!uri?.startsWith("spotify:local:") || type === "LocalTrack",
    addedAt: it?.addedAt?.isoString || null,
  };
}

export function parseRootlist(json) {
  const items = json?.contents?.items || [];
  const metas = json?.contents?.metaItems || [];
  const useMeta = metas.length === items.length;
  const root = { type: "folder", name: "", children: [] };
  const stack = [root];
  items.forEach((it, i) => {
    const uri = it.uri || "";
    if (uri.startsWith("spotify:start-group:")) {
      const rest = uri.slice("spotify:start-group:".length);
      const cut = rest.indexOf(":");
      const id = cut < 0 ? rest : rest.slice(0, cut);
      let name = cut < 0 ? "Folder" : rest.slice(cut + 1);
      try { name = decodeURIComponent(name.replace(/\+/g, " ")); } catch {}
      const f = { type: "folder", id, name, children: [] };
      stack.at(-1).children.push(f);
      stack.push(f);
    } else if (uri.startsWith("spotify:end-group:")) {
      if (stack.length > 1) stack.pop();
    } else if (uri.startsWith("spotify:playlist:")) {
      const m = useMeta ? metas[i] || {} : {};
      stack.at(-1).children.push({
        type: "playlist",
        id: uri.split(":")[2],
        name: m.attributes?.name || null,
        total: m.length ?? null,
        owner: m.ownerUsername || null,
      });
    }
  });
  return root.children;
}

export class Spotify {
  constructor() { this.auth = null; this.user = null; this.notes = []; }

  note(msg) {
    this.notes.push(`${new Date().toLocaleTimeString()} ${msg}`);
    this.notes = this.notes.slice(-40);
    console.warn("[Crate]", msg);
  }

  async init(force = false) {
    const r = await chrome.runtime.sendMessage({ type: "ensureSpotifyAuth", force });
    if (!r?.ok) throw new SpotifyError(401, r?.error || "Not signed in to Spotify");
    this.auth = r.auth;
    this.user = await this.whoAmI();
    if (!this.user) {
      if (!force) return this.init(true);
      throw new SpotifyError(401, "Spotify is open but not signed in. Log in at open.spotify.com.");
    }
    return this.user;
  }

  // Who's signed in — without the rate-limited official API when possible.
  async whoAmI() {
    try {
      const d = await this.pf(["profileAttributes"], {}, "/");
      const p = findObj(d, (o) => typeof o.username === "string");
      if (p?.username) return { id: p.username, display_name: p.name || p.username };
    } catch (e) { this.note(`profileAttributes: ${e.message}`); }
    const { spotifyUser } = await chrome.storage.local.get("spotifyUser");
    if (spotifyUser) return { id: spotifyUser, display_name: spotifyUser };
    try { return await this.api("/me"); } catch (e) {
      if (e.status === 401) return null;
      this.note(`/me: ${e.message}`);
    }
    // We do have a working sign-in; we just don't know the username. Folders then come from libraryV3.
    return { id: null, display_name: "your Spotify account" };
  }

  // ---- web player ("pathfinder") requests --------------------------------------
  async pf(opNames, vars, discoverPath, attempt = 0) {
    if (!Spotify.bundleTried) {
      Spotify.bundleTried = true;
      const r = await chrome.runtime.sendMessage({ type: "learnBundle" });
      if (!r?.ok) this.note(`bundle: ${r?.error}`);
    }
    let { pathfinderOps: ops = {}, pathfinderHeaders: hdrs = {}, spotifyAppVersion } =
      await chrome.storage.local.get(["pathfinderOps", "pathfinderHeaders", "spotifyAppVersion"]);
    let name = opNames.find((n) => ops[n]);
    if (!name && discoverPath) {
      const r = await chrome.runtime.sendMessage({ type: "discover", path: discoverPath, ops: opNames });
      if (!r?.ok) throw new SpotifyError(0, r?.error || "web player request not available");
      ({ pathfinderOps: ops = {}, pathfinderHeaders: hdrs = {} } = await chrome.storage.local.get(["pathfinderOps", "pathfinderHeaders"]));
      name = opNames.find((n) => ops[n]);
    }
    if (!name) throw new SpotifyError(0, `web player request ${opNames[0]} not learned yet`);
    const op = ops[name];
    const variables = { ...(DEFAULT_VARS[name] || {}), ...(op.variables || {}), ...vars };
    const headers = { "app-platform": "WebPlayer", ...(spotifyAppVersion ? { "spotify-app-version": spotifyAppVersion } : {}),
      ...hdrs, authorization: "Bearer " + this.auth.token, accept: "application/json" };
    if (this.auth.clientToken) headers["client-token"] = this.auth.clientToken;
    const extensions = { persistedQuery: { version: 1, sha256Hash: op.hash } };
    await this.pace(PF_GAP_MS);
    let res;
    if (op.method === "POST") {
      res = await fetch(op.endpoint || PF_ENDPOINT, { method: "POST", headers: { ...headers, "content-type": "application/json;charset=UTF-8" },
        body: JSON.stringify({ variables, operationName: name, extensions }) });
    } else {
      const q = new URLSearchParams({ operationName: name, variables: JSON.stringify(variables), extensions: JSON.stringify(extensions) });
      res = await fetch(`${op.endpoint}?${q}`, { headers });
    }
    if (res.status === 429 && attempt < 4) {
      const ra = Number(res.headers.get("Retry-After")) || 5 * (attempt + 1);
      await chrome.storage.local.set({ spotifyPause: Date.now() + (ra + 1) * 1000 });
      return this.pf(opNames, vars, discoverPath, attempt + 1);
    }
    if (res.status === 401 && attempt < 1) {
      const r = await chrome.runtime.sendMessage({ type: "ensureSpotifyAuth", force: true });
      if (r?.ok) { this.auth = r.auth; return this.pf(opNames, vars, discoverPath, attempt + 1); }
    }
    const body = await res.json().catch(() => null);
    const stale = (body?.errors || []).some((e) => /persisted/i.test(e.message || "") || /PERSISTED/i.test(e.extensions?.code || ""));
    if ((stale || res.status === 400 || res.status === 404) && attempt < 1) {
      // Spotify updated the web player: re-read the request codes and retry once.
      this.note(`${name}: ${res.status} ${stale ? "(outdated code)" : ""} -> relearning`);
      await chrome.runtime.sendMessage({ type: "forgetOp", op: name });
      await chrome.runtime.sendMessage({ type: "learnBundle", force: true });
      return this.pf(opNames, vars, discoverPath, attempt + 1);
    }
    if (!res.ok || !body?.data) {
      this.note(`${name}: failed ${res.status} ${JSON.stringify(body?.errors || "").slice(0, 160)}`);
      throw new SpotifyError(res.status, `web player request ${name} failed (${res.status})`);
    }
    return body.data;
  }

  // Pages through a playlist / liked songs / album track list.
  async pfList(opNames, baseVars, discoverPath, pageSize, onProgress) {
    const out = [];
    let offset = 0, total = null, meta = null;
    for (let guard = 0; guard < 500; guard++) {
      const d = await this.pf(opNames, { ...baseVars, offset, limit: pageSize }, discoverPath);
      if (!meta) meta = d;
      const content = findContent(d);
      if (!content) break;
      total = content.totalCount ?? total;
      const items = content.items || [];
      items.forEach((it) => out.push(it));
      onProgress?.(out.length, total);
      offset += items.length;
      if (!items.length || (total != null && offset >= total)) break;
    }
    return { items: out, meta, total };
  }

  // Spotify limits requests over a rolling 30-second window and punishes rapid retries,
  // so every request goes through one queue: spaced out, and when Spotify says
  // "wait N seconds" we wait exactly that long (remembered across page reloads).
  async pace(minGap = MIN_GAP_MS) {
    const { spotifyPause = 0 } = await chrome.storage.local.get("spotifyPause");
    while (Date.now() < spotifyPause) {
      const left = Math.ceil((spotifyPause - Date.now()) / 1000);
      this.onWait?.(left);
      await sleep(Math.min(1000, spotifyPause - Date.now()));
    }
    const gap = minGap - (Date.now() - (Spotify.lastCall || 0));
    if (gap > 0) await sleep(gap);
    Spotify.lastCall = Date.now();
  }

  async api(url, attempt = 0) {
    const full = url.startsWith("http") ? url : API + url;
    const headers = { Authorization: "Bearer " + this.auth.token, Accept: "application/json" };
    if (full.includes("spclient")) {
      if (this.auth.clientToken) headers["client-token"] = this.auth.clientToken;
      headers["app-platform"] = "WebPlayer";
    }
    await this.pace();
    let res;
    try { res = await fetch(full, { headers }); }
    catch (e) {
      if (attempt < 3) { await sleep(1500 * (attempt + 1)); return this.api(url, attempt + 1); }
      throw e;
    }
    if (res.status === 429) {
      const ra = Number(res.headers.get("Retry-After")) || 10 * (attempt + 1);
      // The official API often refuses web-player logins outright; don't sit in long waits for it.
      if (ra > 20 || attempt >= 2) {
        this.note(`official API 429 (wait ${ra}s) on ${url.slice(0, 60)}`);
        throw new SpotifyError(429, `Spotify's official API is refusing this request (asked to wait ${ra}s).`);
      }
      // +2s margin so we don't arrive a moment too early and restart the penalty
      await chrome.storage.local.set({ spotifyPause: Date.now() + (ra + 2) * 1000 });
      return this.api(url, attempt + 1);
    }
    if (res.status === 401 && attempt < 1 && !url.endsWith("/me")) {
      const r = await chrome.runtime.sendMessage({ type: "ensureSpotifyAuth", force: true });
      if (r?.ok) { this.auth = r.auth; return this.api(url, attempt + 1); }
    }
    if (res.status >= 500 && attempt < 3) { await sleep(2000 * (attempt + 1)); return this.api(url, attempt + 1); }
    if (!res.ok) throw new SpotifyError(res.status, `Spotify ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }

  async paged(url, onProgress) {
    const out = [];
    let next = url, total = null;
    while (next) {
      const d = await this.api(next);
      out.push(...(d.items || []));
      total = d.total ?? total;
      onProgress?.(out.length, total);
      next = d.next;
    }
    return out;
  }

  // ---- library structure ---------------------------------------------------
  async playlistsFlatV1(onProgress) {
    const items = await this.paged("/me/playlists?limit=50", onProgress);
    return items.filter(Boolean).map((p) => ({
      type: "playlist",
      id: p.id,
      name: p.name,
      image: bestImage(p.images),
      total: p.items?.total ?? p.tracks?.total ?? null,
      owner: p.owner?.display_name || p.owner?.id || null,
      description: p.description || "",
      url: p.external_urls?.spotify,
    }));
  }

  async rootlist() {
    const host = this.auth.spclientHost || "spclient.wg.spotify.com";
    const url = `https://${host}/playlist/v2/user/${encodeURIComponent(this.user.id)}/rootlist` +
      `?decorate=revision,length,attributes,timestamp,owner&from=0&length=10000`;
    return parseRootlist(await this.api(url));
  }

  // Returns { tree, foldersOk } where tree mirrors your sidebar (folders + playlists in order).
  // Returns { tree, foldersOk } where tree mirrors your sidebar (folders + playlists in order).
  async libraryTree(onProgress) {
    let tree = null, foldersOk = true;
    if (this.user?.id) {
      try { tree = await this.rootlist(); } // same list the Spotify apps use, in your order, with folders
      catch (e) { this.note(`rootlist: ${e.message}`); }
    }
    if (!tree || !tree.length) {
      try { tree = await this.libraryV3Tree(null, onProgress); } // the web player's sidebar list
      catch (e) { this.note(`libraryV3: ${e.message}`); }
    }
    if (!tree || !tree.length) {
      foldersOk = false;
      tree = await this.playlistsFlatV1(onProgress); // official API, last resort
      return { tree, foldersOk };
    }
    // Fill in names / covers / song counts from the web player, a few at a time
    const nodes = [];
    const walk = (ns) => ns.forEach((n) => (n.type === "folder" ? walk(n.children) : nodes.push(n)));
    walk(tree);
    let done = 0, firstError = null;
    const worker = async () => {
      while (nodes.length) {
        const n = nodes.shift();
        try {
          const m = await this.playlistMeta(n.id);
          Object.assign(n, { name: m.name || n.name, image: m.image, total: m.total ?? n.total, owner: m.owner || n.owner,
            description: m.description, url: m.url });
        } catch (e) { firstError ??= e; }
        if (!n.name) n.name = "Untitled playlist";
        onProgress?.(++done, done + nodes.length);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (firstError) console.warn("Some playlist details failed", firstError);
    return { tree, foldersOk };
  }

  async playlistDetailsV1(id) {
    const p = await this.api(`/playlists/${id}?fields=id,name,description,images,owner(display_name,id),external_urls`);
    return { name: p.name, image: bestImage(p.images), description: p.description, owner: p.owner?.display_name || p.owner?.id, url: p.external_urls?.spotify };
  }

  async playlistTracksV1(id, onProgress) {
    let items;
    try {
      items = await this.paged(`/playlists/${id}/items?limit=100&additional_types=track`, onProgress);
    } catch (e) {
      if (![403, 404].includes(e.status)) throw e;
      items = await this.paged(`/playlists/${id}/tracks?limit=100&additional_types=track`, onProgress);
    }
    const out = [];
    items.forEach((it, i) => {
      const t = normalizeTrack(it?.item || it?.track, { addedAt: it?.added_at });
      if (t) out.push({ ...t, position: i + 1 });
    });
    return out;
  }

  async likedCountV1() {
    return (await this.api("/me/tracks?limit=1")).total ?? null;
  }

  async likedTracksV1(onProgress) {
    const items = await this.paged("/me/tracks?limit=50", onProgress);
    const out = [];
    items.forEach((it, i) => {
      const t = normalizeTrack(it?.track || it?.item, { addedAt: it?.added_at });
      if (t) out.push({ ...t, position: i + 1 });
    });
    return out;
  }

  async savedAlbumsV1(onProgress) {
    const items = await this.paged("/me/albums?limit=50", onProgress);
    return items.filter((i) => i?.album).map(({ album }) => ({
      type: "album",
      id: album.id,
      name: `${album.artists?.map((a) => a.name).join(", ")} - ${album.name}`,
      albumName: album.name,
      image: bestImage(album.images),
      total: album.total_tracks,
      owner: album.artists?.[0]?.name,
      url: album.external_urls?.spotify,
      _raw: album,
    }));
  }

  async albumTracksV1(albumNode) {
    const album = albumNode._raw || (await this.api(`/albums/${albumNode.id}`));
    const items = [...(album.tracks?.items || [])];
    let next = album.tracks?.next;
    while (next) {
      const d = await this.api(next);
      items.push(...(d.items || []));
      next = d.next;
    }
    return items
      .map((t) => normalizeTrack(t, { album }))
      .filter(Boolean)
      .map((t, i) => ({ ...t, position: i + 1 })); // album order (works across multiple discs)
  }

  // ---- library (web player first, official API as backup) ---------------------
  async playlistsFlat(onProgress) {
    return this.playlistsFlatV1(onProgress);
  }

  async libraryV3Tree(folderUri, onProgress, depth = 0) {
    const out = [];
    for (let offset = 0; offset < 10000; offset += 50) {
      const d = await this.pf(["libraryV3"], { filters: ["Playlists"], folderUri, offset, limit: 50 }, "/collection/playlists");
      const lib = findObj(d, (o) => Array.isArray(o.items) && typeof o.totalCount === "number");
      for (const it of lib?.items || []) {
        const x = it?.item?.data || it?.item || {};
        const uri = it?.item?._uri || x.uri || "";
        if (x.__typename === "Folder" && depth < 8) {
          out.push({ type: "folder", id: uri, name: x.name || "Folder", children: await this.libraryV3Tree(uri, onProgress, depth + 1) });
        } else if (x.__typename === "Playlist" && uri.startsWith("spotify:playlist:")) {
          out.push({ type: "playlist", id: uri.split(":")[2], name: x.name, image: bestSource(x.images?.items?.[0]?.sources),
            owner: x.ownerV2?.data?.name || null, total: null });
        }
      }
      onProgress?.(out.length, lib?.totalCount);
      if (!lib?.items?.length || offset + 50 >= (lib.totalCount ?? 0)) break;
    }
    return out;
  }

  async playlistMeta(id) {
    const d = await this.pf(["fetchPlaylist", "fetchPlaylistMetadata", "fetchPlaylistContents"],
      { uri: `spotify:playlist:${id}`, offset: 0, limit: 1 }, `/playlist/${id}`);
    const p = d.playlistV2 || findObj(d, (o) => o.__typename === "Playlist") || {};
    return {
      name: p.name,
      image: bestSource(p.images?.items?.[0]?.sources),
      description: p.description || "",
      owner: p.ownerV2?.data?.name || p.ownerV2?.data?.username || null,
      total: p.content?.totalCount ?? findContent(d)?.totalCount ?? null,
      url: `https://open.spotify.com/playlist/${id}`,
    };
  }

  async playlistDetails(id) {
    try { return await this.playlistMeta(id); } catch (e) { console.warn(e); return this.playlistDetailsV1(id); }
  }

  async playlistTracks(id, onProgress) {
    try {
      const { items } = await this.pfList(["fetchPlaylist", "fetchPlaylistContents"], { uri: `spotify:playlist:${id}` },
        `/playlist/${id}`, 100, onProgress);
      return items.map((it) => pfTrackFromItem(it)).filter(Boolean).map((t, i) => ({ ...t, position: i + 1 }));
    } catch (e) {
      console.warn("web player playlist read failed, trying official API", e);
      return this.playlistTracksV1(id, onProgress);
    }
  }

  // The web player now loads Liked Songs like a playlist with a special ID.
  async likedSource() {
    if (this._liked) return this._liked;
    const r = await chrome.runtime.sendMessage({ type: "discoverLiked" });
    if (r?.ok) this._liked = r;
    else { this.note(`liked: ${r?.error}`); this._liked = { uri: LIKED_FALLBACK_URI, guessed: true }; }
    return this._liked;
  }

  async likedPage(offset, limit) {
    const src = await this.likedSource();
    if (src.library) return this.pf(["fetchLibraryTracks"], { offset, limit }, "/collection/tracks");
    return this.pf(["fetchPlaylistContents", "fetchPlaylist"], { uri: src.uri, offset, limit }, null);
  }

  async likedCount() {
    try { return findContent(await this.likedPage(0, 1))?.totalCount ?? null; }
    catch (e) { this.note(`liked count: ${e.message}`); return null; }
  }

  async likedTracks(onProgress) {
    const src = await this.likedSource();
    const ops = src.library ? ["fetchLibraryTracks"] : ["fetchPlaylistContents", "fetchPlaylist"];
    const vars = src.library ? {} : { uri: src.uri };
    const { items } = await this.pfList(ops, vars, null, src.library ? 50 : 100, onProgress);
    return items.map((it) => pfTrackFromItem(it)).filter(Boolean).map((t, i) => ({ ...t, position: i + 1 }));
  }

  async savedAlbums(onProgress) {
    try {
      const albums = [];
      for (let offset = 0; offset < 5000; offset += 50) {
        const d = await this.pf(["libraryV3"], { filters: ["Albums"], offset, limit: 50, textFilter: "", order: null, folderUri: null }, "/collection/playlists");
        const lib = findObj(d, (o) => Array.isArray(o.items) && typeof o.totalCount === "number");
        const found = (lib?.items || []).map((it) => it?.item?.data || it?.item || it).filter((a) => a?.__typename === "Album");
        for (const a of found) {
          const uri = a.uri || "";
          albums.push({
            type: "album", id: uri.split(":")[2], uri,
            name: `${uniq((a.artists?.items || []).map((x) => x?.profile?.name)).join(", ")} - ${a.name}`,
            albumName: a.name, image: bestSource(a.coverArt?.sources), total: null,
            owner: a.artists?.items?.[0]?.profile?.name || null, url: `https://open.spotify.com/album/${uri.split(":")[2]}`,
          });
        }
        onProgress?.(albums.length, lib?.totalCount);
        if (!lib || !lib.items?.length || offset + 50 >= (lib.totalCount ?? 0)) break;
      }
      return albums.filter((a) => a.id);
    } catch (e) {
      console.warn("web player albums failed, trying official API", e);
      return this.savedAlbumsV1(onProgress);
    }
  }

  async albumTracks(node) {
    if (node._raw) return this.albumTracksV1(node);
    try {
      const { items, meta } = await this.pfList(["getAlbum", "queryAlbumTracks"], { uri: `spotify:album:${node.id}`, locale: "" },
        `/album/${node.id}`, 50);
      const al = meta?.albumUnion || findObj(meta, (o) => o.__typename === "Album") || {};
      const extra = {
        album: { name: al.name || node.albumName, coverArt: al.coverArt, date: al.date, artists: al.artists,
          tracks: { totalCount: items.length } },
        albumImage: node.image,
      };
      return items.map((it) => pfTrackFromItem(it, extra)).filter(Boolean).map((t, i) => ({ ...t, position: i + 1 }));
    } catch (e) {
      console.warn("web player album read failed, trying official API", e);
      return this.albumTracksV1(node);
    }
  }
}
