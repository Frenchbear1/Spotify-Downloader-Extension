// Reads your Spotify library using the web player's own sign-in.
// No Spotify developer account / Client ID is needed.

const API = "https://api.spotify.com/v1";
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
  constructor() { this.auth = null; this.user = null; }

  async init(force = false) {
    const r = await chrome.runtime.sendMessage({ type: "ensureSpotifyAuth", force });
    if (!r?.ok) throw new SpotifyError(401, r?.error || "Not signed in to Spotify");
    this.auth = r.auth;
    try {
      this.user = await this.api("/me", 0, { fast: true });
    } catch (e) {
      if (e.status === 401 && !force) return this.init(true);
      throw e;
    }
    if (!this.user?.id) throw new SpotifyError(401, "Spotify is open but not signed in. Log in at open.spotify.com.");
    return this.user;
  }

  async api(url, attempt = 0, opts = {}) {
    const full = url.startsWith("http") ? url : API + url;
    const headers = { Authorization: "Bearer " + this.auth.token, Accept: "application/json" };
    if (full.includes("spclient")) {
      if (this.auth.clientToken) headers["client-token"] = this.auth.clientToken;
      headers["app-platform"] = "WebPlayer";
    }
    let res;
    try { res = await fetch(full, { headers }); }
    catch (e) {
      if (attempt < 3) { await sleep(1500 * (attempt + 1)); return this.api(url, attempt + 1); }
      throw e;
    }
    if (opts.fast && res.status === 429) {
      const ra = Number(res.headers.get("Retry-After")) || 0;
      throw new SpotifyError(429, `Spotify is rate-limiting this sign-in${ra ? ` (it says wait ${ra > 120 ? Math.round(ra / 60) + " min" : ra + "s"})` : ""}.`);
    }
    if (res.status === 429 && attempt < 8) {
      const wait = Math.min(60, Number(res.headers.get("Retry-After")) || 3 * (attempt + 1));
      this.onWait?.(wait);
      await sleep(wait * 1000);
      return this.api(url, attempt + 1);
    }
    if (res.status === 401 && attempt < 1 && !opts.fast) {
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
  async playlistsFlat(onProgress) {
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
  async libraryTree(onProgress) {
    const flat = await this.playlistsFlat(onProgress);
    const byId = new Map(flat.map((p) => [p.id, p]));
    let tree, foldersOk = true;
    try {
      tree = await this.rootlist();
      const placed = new Set();
      const fill = (nodes) => nodes.forEach((n) => {
        if (n.type === "folder") return fill(n.children);
        placed.add(n.id);
        Object.assign(n, { ...n, ...(byId.get(n.id) || {}), name: byId.get(n.id)?.name || n.name || "Untitled playlist" });
      });
      fill(tree);
      for (const p of flat) if (!placed.has(p.id)) tree.push(p);
      if (!tree.length && flat.length) throw new Error("empty rootlist");
    } catch (e) {
      console.warn("Folder list unavailable, using flat playlist list", e);
      tree = flat;
      foldersOk = false;
    }
    return { tree, foldersOk };
  }

  async playlistDetails(id) {
    const p = await this.api(`/playlists/${id}?fields=id,name,description,images,owner(display_name,id),external_urls`);
    return { name: p.name, image: bestImage(p.images), description: p.description, owner: p.owner?.display_name || p.owner?.id, url: p.external_urls?.spotify };
  }

  async playlistTracks(id, onProgress) {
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

  async likedCount() {
    return (await this.api("/me/tracks?limit=1")).total ?? null;
  }

  async likedTracks(onProgress) {
    const items = await this.paged("/me/tracks?limit=50", onProgress);
    const out = [];
    items.forEach((it, i) => {
      const t = normalizeTrack(it?.track || it?.item, { addedAt: it?.added_at });
      if (t) out.push({ ...t, position: i + 1 });
    });
    return out;
  }

  async savedAlbums(onProgress) {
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

  async albumTracks(albumNode) {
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
}
