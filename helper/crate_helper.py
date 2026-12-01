"""
Crate helper — runs on your PC in the background and does the heavy work the
Chrome extension can't: finding each Spotify song on YouTube, downloading it as
MP3, tagging it with Spotify's metadata and cover art, and laying everything out
in folders that mirror your Spotify library (folders > playlists > songs in order).

Listens on http://127.0.0.1:8765 and only accepts commands from the Crate extension.
"""

import hashlib
import json
import os
import re
import shutil
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

VERSION = "1.8.0"
PORT = int(os.environ.get("CRATE_PORT", "8765"))
IS_WIN = os.name == "nt"

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

def refresh_path():
    """
    Programs installed after Chrome (or this window) opened aren't on our PATH yet.
    Re-read PATH from the registry and add winget's shortcut folder, so newly
    installed ffmpeg / Deno are found without restarting Chrome or Windows.
    """
    if os.name != "nt":
        return
    parts = os.environ.get("PATH", "").split(os.pathsep)
    try:
        import winreg
        for root, key in ((winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"),
                          (winreg.HKEY_CURRENT_USER, r"Environment")):
            try:
                with winreg.OpenKey(root, key) as k:
                    val, _ = winreg.QueryValueEx(k, "Path")
                    parts += os.path.expandvars(val).split(os.pathsep)
            except OSError:
                pass
    except Exception:
        pass
    local = os.environ.get("LOCALAPPDATA", "")
    parts += [os.path.join(local, "Microsoft", "WinGet", "Links"),
              os.path.join(os.environ.get("USERPROFILE", ""), ".deno", "bin")]
    # winget "portable" packages live in their own folders; add any with deno/ffmpeg inside
    pkgs = Path(local) / "Microsoft" / "WinGet" / "Packages"
    if pkgs.is_dir():
        for exe in ("deno.exe", "ffmpeg.exe"):
            for hit in list(pkgs.glob(f"*/{exe}")) + list(pkgs.glob(f"*/*/bin/{exe}")):
                parts.append(str(hit.parent))
    seen, clean = set(), []
    for p in parts:
        if p and p.lower() not in seen:
            seen.add(p.lower())
            clean.append(p)
    os.environ["PATH"] = os.pathsep.join(clean)


refresh_path()

APP_DIR = Path(os.environ.get("APPDATA") or Path.home() / ".config") / "Crate"
CONFIG_PATH = APP_DIR / "config.json"
COOKIE_DIR = APP_DIR / "cookies"
STATE_PATH = APP_DIR / "job.json"
LOG_PATH = APP_DIR / "helper.log"

DEFAULT_CONFIG = {
    "outputDir": str(Path.home() / "Music" / "Crate"),
    "quality": "320",          # "320" CBR, or "0" = best VBR (V0)
    "linkMode": "hardlink",    # "hardlink" (no extra disk space) or "copy"
    "saveSongCovers": True,    # also save each song's cover as a .jpg next to the playlist
    "writeM3U": True,
    "ffmpegPath": "",
    "parallel": "auto",        # "auto" (based on your CPU) or 1-6 songs at once
    "coverSize": "max",        # "max" = Spotify's original artwork (often 1400-2000px), "640" = standard
    "embedSize": 1400,         # cover size built into each MP3 (sharp even full screen in Da Barre; saved .jpg stays full size)
    "downloadMp3": True,       # False = "info only": song info, order and covers, no YouTube downloads
    "savePlaylistCovers": True,
    "daBarre": False,          # also send the result to Da Barre (Exportify-style zip in Downloads + crate-library.json)
}

MAX_PARALLEL = 20


def parallel_count():
    v = CONFIG.get("parallel", "auto")
    if str(v).isdigit():
        return max(1, min(MAX_PARALLEL, int(v)))
    cores = os.cpu_count() or 2
    # Downloads are mostly network-bound; ffmpeg encoding uses ~1 core per song.
    return max(1, min(4, cores // 2))

LIKED_COVER = "https://misc.scdn.co/liked-songs/liked-songs-640.png"

APP_DIR.mkdir(parents=True, exist_ok=True)
COOKIE_DIR.mkdir(parents=True, exist_ok=True)

_log_lock = threading.Lock()


def log(msg):
    line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}"
    with _log_lock:
        try:
            print(line, flush=True)
        except Exception:
            pass
        try:
            with open(LOG_PATH, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except Exception:
            pass


# ---------------------------------------------------------------- config ----
CONFIG_VERSION = 2


def load_config():
    cfg = dict(DEFAULT_CONFIG)
    saved = {}
    try:
        saved = json.loads(CONFIG_PATH.read_text("utf-8"))
        cfg.update(saved)
    except Exception:
        pass
    # Settings saved by older versions stored the old 1000px default for the cover inside
    # each MP3 even if it was never picked; move that to the new sharper default once.
    if saved and saved.get("configVersion", 1) < 2 and saved.get("embedSize") == 1000:
        cfg["embedSize"] = DEFAULT_CONFIG["embedSize"]
    cfg["configVersion"] = CONFIG_VERSION
    return cfg


def save_config(cfg):
    CONFIG_PATH.write_text(json.dumps(cfg, indent=2), "utf-8")


CONFIG = load_config()


# ------------------------------------------------------------- filenames ----
_RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}


def safe_name(s, max_len=110):
    s = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(s or "")).strip()
    s = re.sub(r"\s+", " ", s).rstrip(". ")
    if not s:
        s = "_"
    if s.split(".")[0].upper() in _RESERVED:
        s = "_" + s
    if len(s) > max_len:
        s = s[:max_len].rstrip(". ")
    return s


def lp(path):
    """Long-path-safe string for Windows (deep playlist folders can pass 260 chars)."""
    p = os.path.abspath(str(path))
    if IS_WIN and not p.startswith("\\\\?\\"):
        p = "\\\\?\\" + p
    return p


def mkdirs(path):
    os.makedirs(lp(path), exist_ok=True)


def exists(path):
    return os.path.exists(lp(path))


def place_file(src, dst, mode):
    """Put src at dst as a hardlink (falls back to copy)."""
    if exists(dst):
        try:
            if os.path.samefile(lp(src), lp(dst)):
                return
        except Exception:
            pass
        os.remove(lp(dst))
    if mode == "hardlink":
        try:
            os.link(lp(src), lp(dst))
            return
        except Exception:
            pass
    shutil.copy2(lp(src), lp(dst))


def track_id(t):
    if t.get("id"):
        return t["id"]
    key = f"{'|'.join(t.get('artists') or [])}|{t.get('name', '')}|{t.get('durationMs', '')}"
    return "local_" + hashlib.sha1(key.encode("utf-8")).hexdigest()[:16]


# ---------------------------------------------------------------- images ----
_img_lock = threading.Lock()


def fetch_image(url, cache_dir):
    """Downloads an image once and caches it by URL. Returns path or None."""
    if not url:
        return None
    mkdirs(cache_dir)
    name = hashlib.sha1(url.encode()).hexdigest()[:20] + ".jpg"
    path = Path(cache_dir) / name
    with _img_lock:
        if exists(path) and os.path.getsize(lp(path)) > 0:
            return path
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 Crate"})
            with urllib.request.urlopen(req, timeout=20) as r:
                data = r.read()
            if not data:
                raise ValueError("empty image")
            tmp = f"{path}.{threading.get_ident()}.part"
            with open(lp(tmp), "wb") as f:
                f.write(data)
            os.replace(lp(tmp), lp(path))
            return path
        except urllib.error.HTTPError as e:
            if e.code in (400, 403, 404):
                return None  # this size doesn't exist; caller falls back
            if attempt == 2:
                log(f"Image download failed {url}: {e}")
        except Exception as e:
            if attempt == 2:
                log(f"Image download failed {url}: {e}")
        time.sleep(1 + attempt)
    return None


# Spotify image IDs start with a type + size code, e.g. ab67616d 0000b273 = album art 640px.
# ab67616d 000082c1 is the original upload (usually 1400-2000px).
_ALBUM_SIZE = re.compile(r"ab67616d0000[0-9a-f]{4}")
_IMG_ID = re.compile(r"ab67616d0000[0-9a-f]{4}[0-9a-f]{24}")


def _hires(url):
    return _ALBUM_SIZE.sub("ab67616d000082c1", url) if "i.scdn.co/image/" in url else url


def _mosaic_hires(url, cache_dir):
    """
    Auto-generated playlist covers are a 2x2 mosaic of 4 album covers, capped at 640px.
    Rebuild it from the 4 full-size album covers instead (up to 2000px).
    """
    ids = _IMG_ID.findall(url)
    if len(ids) != 4:
        return None
    try:
        from PIL import Image
    except Exception:
        return None
    key = hashlib.sha1(("mosaic:" + "".join(ids)).encode()).hexdigest()[:20]
    out = Path(cache_dir) / f"{key}_mosaic.jpg"
    if exists(out):
        return out
    tiles = []
    for i in ids:
        p = fetch_image(_hires("https://i.scdn.co/image/" + i), cache_dir) or \
            fetch_image("https://i.scdn.co/image/" + i, cache_dir)
        if not p:
            return None
        tiles.append(Image.open(lp(p)).convert("RGB"))
    side = min(min(t.size) for t in tiles)
    side = max(320, min(side, 1000))
    canvas = Image.new("RGB", (side * 2, side * 2))
    for n, t in enumerate(tiles):
        canvas.paste(t.resize((side, side), Image.LANCZOS), ((n % 2) * side, (n // 2) * side))
    canvas.save(lp(out), "JPEG", quality=93)
    return out


def fetch_cover(url, cache_dir):
    """Best available version of a Spotify cover; falls back to the original URL."""
    if not url:
        return None
    if CONFIG.get("coverSize", "max") == "max":
        if "mosaic.scdn.co" in url:
            p = _mosaic_hires(url, cache_dir)
            if p:
                return p
        big = _hires(url)
        if big != url:
            p = fetch_image(big, cache_dir)
            if p:
                return p
    return fetch_image(url, cache_dir)


def embed_bytes(cover_path):
    """Cover for inside the MP3: resized to embedSize so files stay small and every player can read it."""
    with open(lp(cover_path), "rb") as f:
        data = f.read()
    limit = int(CONFIG.get("embedSize") or 0)
    if not limit:
        return data
    try:
        import io
        from PIL import Image
        im = Image.open(io.BytesIO(data))
        if max(im.size) <= limit and im.format == "JPEG":
            return data
        im = im.convert("RGB")
        im.thumbnail((limit, limit), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=92)
        return buf.getvalue()
    except Exception:
        return data


# --------------------------------------------------------------- tagging ----
def tag_mp3(path, t, cover_path, match):
    from mutagen.id3 import (APIC, COMM, ID3, TALB, TDRC, TIT2, TPE1, TPE2, TPOS,
                             TRCK, TSRC, TXXX, ID3NoHeaderError)
    try:
        tags = ID3(lp(path))
    except ID3NoHeaderError:
        tags = ID3()
    tags.clear()
    artists = t.get("artists") or []
    tags.add(TIT2(encoding=3, text=t.get("name", "")))
    if artists:
        tags.add(TPE1(encoding=3, text="; ".join(artists)))
    if t.get("album"):
        tags.add(TALB(encoding=3, text=t["album"]))
    if t.get("albumArtist"):
        tags.add(TPE2(encoding=3, text=t["albumArtist"]))
    if t.get("trackNumber"):
        total = t.get("albumTotalTracks")
        tags.add(TRCK(encoding=3, text=f"{t['trackNumber']}/{total}" if total else str(t["trackNumber"])))
    if t.get("discNumber"):
        tags.add(TPOS(encoding=3, text=str(t["discNumber"])))
    if t.get("releaseDate"):
        tags.add(TDRC(encoding=3, text=str(t["releaseDate"])[:10]))
    if t.get("isrc"):
        tags.add(TSRC(encoding=3, text=t["isrc"]))
    if t.get("uri"):
        tags.add(TXXX(encoding=3, desc="SPOTIFY_URI", text=t["uri"]))
    if match:
        tags.add(TXXX(encoding=3, desc="SOURCE_URL", text=match.get("url", "")))
        tags.add(COMM(encoding=3, lang="eng", desc="Crate",
                      text=f"Matched from YouTube ({match.get('source')}, score {match.get('score')})"))
    if cover_path and exists(cover_path):
        data = embed_bytes(cover_path)
        mime = "image/png" if data[:8] == b"\x89PNG\r\n\x1a\n" else "image/jpeg"
        tags.add(APIC(encoding=3, mime=mime, type=3, desc="Cover", data=data))
    tags.save(lp(path), v2_version=3)


# ------------------------------------------------------------ downloading ----
def cookie_file_for_download():
    """Merge the YouTube and YouTube Music cookie files into one for yt-dlp."""
    parts = []
    for site in ("youtube", "ytmusic"):
        p = COOKIE_DIR / f"{site}.txt"
        if p.exists():
            body = p.read_text("utf-8").splitlines()
            parts.extend(l for l in body if l.strip() and not l.startswith("# "))
    if not parts:
        return None
    seen, lines = set(), ["# Netscape HTTP Cookie File"]
    for l in parts:
        if l.startswith("# Netscape"):
            continue
        cols = l.split("\t")
        key = (cols[0], cols[5]) if len(cols) >= 7 else l
        if key in seen:
            continue
        seen.add(key)
        lines.append(l)
    merged = COOKIE_DIR / "_merged.txt"
    merged.write_text("\n".join(lines) + "\n", "utf-8")
    return str(merged)


def download_audio(url, out_base, quality, progress_cb):
    import yt_dlp

    def hook(d):
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            if total:
                progress_cb(min(99, int(d.get("downloaded_bytes", 0) * 100 / total)))

    opts = {
        "format": "bestaudio/best",
        "outtmpl": str(out_base) + ".%(ext)s",
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "retries": 5,
        "fragment_retries": 5,
        "overwrites": True,
        "progress_hooks": [hook],
        "postprocessors": [{"key": "FFmpegExtractAudio", "preferredcodec": "mp3", "preferredquality": quality}],
    }
    if CONFIG.get("ffmpegPath"):
        opts["ffmpeg_location"] = CONFIG["ffmpegPath"]
    cf = cookie_file_for_download()
    if cf:
        opts["cookiefile"] = cf
    with yt_dlp.YoutubeDL(opts) as ydl:
        ydl.download([url])
    mp3 = Path(str(out_base) + ".mp3")
    if not mp3.exists():
        raise RuntimeError("yt-dlp finished but no MP3 was produced (is ffmpeg installed?)")
    return mp3


# --------------------------------------------------------- info-only layout ----
RUN_KEYS = ("downloadMp3", "saveSongCovers", "savePlaylistCovers", "daBarre")


def opt(key):
    """A run's own choice (saved with the run), falling back to the current settings."""
    o = JOB.options if "JOB" in globals() else {}
    return o[key] if key in o else CONFIG.get(key, DEFAULT_CONFIG.get(key))


def compact():
    """Info only (no MP3s): one crate-library.json + one covers folder, no per-playlist folders."""
    return not opt("downloadMp3")


def cover_file_name(url):
    last = url.rstrip("/").rsplit("/", 1)[-1]
    clean = re.sub(r"[^A-Za-z0-9]", "", last)
    if not clean or len(clean) > 48:  # mosaics are 4 IDs glued together
        clean = hashlib.sha1(url.encode()).hexdigest()[:24]
    return clean + ".jpg"


# -------------------------------------------------------------------- eta ----
class Eta:
    """
    Time-left estimate from the speed you're actually getting right now.

    - Speed = finished work in the recent window (last ~4 min or last 80 items, whichever
      is shorter), measured from just before the window to now, so a pause or a burst of
      parallel finishes shows up quickly but one odd song doesn't swing it.
    - Work already in progress counts (a song 60% downloaded is 0.6 done).
    - The shown estimate is smoothed so it doesn't jump around every second.
    """

    def __init__(self):
        from collections import deque
        self.done = deque(maxlen=400)   # timestamps of finished items
        self.durations = deque(maxlen=60)  # how long recent songs took, start to finish
        self.started = None
        self.shown = None
        self.shown_at = None

    def reset(self):
        self.done.clear()
        self.started = time.time()
        self.shown = None
        self.shown_at = None

    def smooth(self, raw):
        now = time.time()
        if self.shown is None or abs(raw - self.shown) > 0.25 * max(self.shown, 5):
            self.shown = raw
        else:
            dt = now - (self.shown_at or now)
            k = min(1.0, dt / 5.0)
            self.shown = (1 - k) * max(0.0, self.shown - dt) + k * raw
        self.shown_at = now
        return self.shown

    def typical(self):
        """typical seconds per song (trimmed mean of the recent ones), or None"""
        d = sorted(self.durations)
        if len(d) < 3:
            return None
        cut = len(d) // 10
        d = d[cut:len(d) - cut] or d
        return sum(d) / len(d)

    def tick(self, n=1):
        now = time.time()
        for _ in range(n):
            self.done.append(now)

    def rate(self):
        """items per second, or None until there's enough to measure"""
        now = time.time()
        recent = [t for t in self.done if now - t <= 240][-80:]
        if len(recent) < 3:
            return None
        idx = len(self.done) - len(recent)
        if idx > 0:
            start = self.done[idx - 1]
        else:
            # No finish before the window: don't count the warm-up when nothing could finish yet.
            # Start one typical gap before the first finish instead.
            gap = (recent[-1] - recent[0]) / (len(recent) - 1)
            start = recent[0] - gap
        span = max(now - start, 1.0)
        return len(recent) / span

    def estimate(self, remaining, partial=0.0):
        r = self.rate()
        if r is None or remaining <= 0:
            self.shown = None if remaining > 0 else 0
            return self.shown, r
        raw = max(0.0, (remaining - partial) / r)
        now = time.time()
        if self.shown is None or abs(raw - self.shown) > 0.25 * max(self.shown, 5):
            self.shown = raw            # big change (e.g. paused, slots changed): follow at once
        else:
            # smooth over ~5 s of wall time, and count down between updates
            dt = now - (self.shown_at or now)
            k = min(1.0, dt / 5.0)
            self.shown = (1 - k) * max(0.0, self.shown - dt) + k * raw
        self.shown_at = now
        return self.shown, r


# -------------------------------------------------------------------- job ----
class Job:
    """
    One job holds any number of collections (playlists / liked songs / albums).
    A song that appears in several playlists is downloaded once into _library and
    hard-linked into each playlist folder with that playlist's track number.
    """

    def __init__(self):
        self.lock = threading.RLock()
        self.status = "idle"   # idle | running | paused | done | cancelled
        self.collections = []  # [{key, type, name, folderPath, coverUrl, tracks:[{id, position}]}]
        self.tracks = {}       # id -> track dict (+ state, match, error, progress)
        self.order = []        # ids in processing order
        self.events = []       # recent log lines for the UI
        self.active = {}       # songs being worked on right now (parallel)
        self.refs = {}         # track id -> [(collection, slot)]: where each song goes, built once
        self.cursor = 0        # where to look for the next pending song
        self.eta = Eta()       # songs
        self.stage = None      # {"name", "done", "total", "eta": Eta} for batch steps (covers)
        self.options = {}      # this run's choices: MP3s, covers, Da Barre (saved with the run)
        self.gen = 0           # bumps when a new run replaces the old one
        self.started_at = None
        self.finished_at = None
        self._dirty = False
        self._last_save = 0

    # -- persistence
    def to_dict(self):
        with self.lock:
            return {"status": self.status, "options": self.options, "gen": self.gen, "collections": self.collections, "tracks": self.tracks,
                    "order": self.order, "startedAt": self.started_at, "finishedAt": self.finished_at}

    def save(self, force=False):
        if not force and time.time() - self._last_save < 3:
            self._dirty = True
            return
        try:
            with self.lock:  # parallel workers update tracks; snapshot under the lock
                for _ in range(3):
                    try:
                        text = json.dumps(self.to_dict())
                        break
                    except RuntimeError:
                        time.sleep(0.05)
                else:
                    return
                tmp = str(STATE_PATH) + ".tmp"
                with open(tmp, "w", encoding="utf-8") as f:
                    f.write(text)
                os.replace(tmp, STATE_PATH)
            self._last_save = time.time()
            self._dirty = False
        except Exception as e:
            log(f"Could not save job state: {e}")

    def load(self):
        try:
            d = json.loads(STATE_PATH.read_text("utf-8"))
        except Exception:
            return
        self.collections = d.get("collections", [])
        self.tracks = d.get("tracks", {})
        self.order = d.get("order", [])
        self.started_at = d.get("startedAt")
        self.finished_at = d.get("finishedAt")
        st = d.get("status", "idle")
        for t in self.tracks.values():
            if t.get("state") in ("matching", "downloading", "tagging"):
                t["state"] = "pending"
        self.rebuild_refs()
        # Pick up where we left off after a reboot
        self.options = d.get("options", {})
        # Never pick a run back up on our own after a restart: you choose (Resume or Clear).
        self.status = "paused" if st == "running" else st
        if st == "running":
            self.event("The helper restarted in the middle of a run. Click Resume to continue it, or Clear to drop it.")

    def event(self, msg):
        with self.lock:
            self.events.append({"t": time.time(), "msg": msg})
            self.events = self.events[-80:]
        log(msg)

    # -- building
    def add(self, payload):
        with self.lock:
            # A new run replaces whatever was there (including a paused or unfinished run).
            # Songs already downloaded stay in _library and are reused.
            if not payload.get("append") or self.status in ("done", "cancelled", "idle"):
                self.collections, self.tracks, self.order = [], {}, []
                self.events = []
                self.started_at, self.finished_at = time.time(), None
                self.gen += 1
                self.options = {k: CONFIG.get(k, DEFAULT_CONFIG.get(k)) for k in RUN_KEYS}
            for k in RUN_KEYS:
                if k in (payload.get("options") or {}):
                    self.options[k] = bool(payload["options"][k])
            for c in payload.get("collections", []):
                key = c.get("key") or f"{c.get('type')}:{c.get('name')}"
                refs = []
                for t in c.get("tracks", []):
                    tid = track_id(t)
                    if tid not in self.tracks:
                        rec = {k: v for k, v in t.items() if k != "position"}
                        rec.update({"id": tid, "state": "pending", "match": None, "error": None, "progress": 0})
                        self.tracks[tid] = rec
                        self.order.append(tid)
                    elif self.tracks[tid]["state"] in ("failed", "skipped"):
                        self.tracks[tid]["state"] = "pending"
                    refs.append({"id": tid, "position": t.get("position") or len(refs) + 1})
                coll = {
                    "key": key, "type": c.get("type", "playlist"), "name": c.get("name", "Untitled"),
                    "folderPath": c.get("folderPath") or [], "coverUrl": c.get("coverUrl"),
                    "description": c.get("description"), "owner": c.get("owner"),
                    "spotifyUrl": c.get("spotifyUrl"), "totalInSpotify": c.get("totalInSpotify"),
                    "tracks": refs,
                }
                self.collections = [x for x in self.collections if x["key"] != key] + [coll]
            self.status = "running"
            self.rebuild_refs()
            self.save(force=True)

    def rebuild_refs(self):
        refs = {}
        for c in self.collections:
            for ref in c["tracks"]:
                refs.setdefault(ref["id"], []).append((c, ref))
        self.refs = refs
        self.cursor = 0

    # -- paths
    def out_dir(self):
        return Path(CONFIG["outputDir"])

    def lib_dir(self):
        return self.out_dir() / "_library"

    def collection_dir(self, c):
        parts = [safe_name(p, 80) for p in c["folderPath"]] + [safe_name(c["name"], 90)]
        return self.out_dir().joinpath(*parts)

    def track_filename(self, c, ref):
        t = self.tracks[ref["id"]]
        width = max(2, len(str(len(c["tracks"]) or 1)), len(str(ref["position"])))
        artist = (t.get("artists") or ["Unknown Artist"])[0]
        return f"{str(ref['position']).zfill(width)} - {safe_name(artist, 50)} - {safe_name(t.get('name'), 80)}"

    # -- summary for the UI
    def summary(self, full=False):
        with self.lock:
            counts = {}
            for t in self.tracks.values():
                counts[t["state"]] = counts.get(t["state"], 0) + 1
            total = len(self.tracks)
            finished = counts.get("done", 0) + counts.get("failed", 0) + counts.get("skipped", 0)
            out = {
                "status": self.status, "total": total, "counts": counts,
                "percent": round(finished * 100 / total, 1) if total else 0,
                **self._eta_fields(total - finished),
                "current": next(iter(self.active.values()), None), "active": list(self.active.values()),
                "parallel": parallel_count(), "events": self.events[-40:],
                "collections": [{"key": c["key"], "name": c["name"], "folderPath": c["folderPath"],
                                 "count": len(c["tracks"])} for c in self.collections],
                "startedAt": self.started_at, "finishedAt": self.finished_at,
                "lowConfidence": [self._public(t) for t in self.tracks.values()
                                  if (t.get("match") or {}).get("confidence") == "low" and t["state"] == "done"][:200],
                "failed": [self._public(t) for t in self.tracks.values() if t["state"] == "failed"][:200],
            }
            if full:
                out["tracks"] = [self._public(self.tracks[i]) for i in self.order]
            return out

    def _eta_fields(self, remaining):
        """Seconds left + speed, for the whole job or the current batch step."""
        if self.status != "running":
            return {"eta": None, "speed": None, "speedUnit": None}
        if self.stage:
            st = self.stage
            secs, r = st["eta"].estimate(st["total"] - st["done"])
            return {"eta": secs, "speed": r * 60 if r else None, "speedUnit": st["unit"], "stage": st["name"],
                    "stageDone": st["done"], "stageTotal": st["total"]}
        weights = {"matching": 0.1, "tagging": 0.92}
        now = time.time()
        songs = [a for a in self.active.values() if not a.get("id", "").startswith("_")]
        fracs = []
        for a in songs:
            stage = (self.tracks.get(a["id"]) or {}).get("state")
            fracs.append((0.1 + 0.8 * (a.get("progress", 0) / 100) if stage == "downloading" else weights.get(stage, 0),
                          now - a.get("t0", now)))
        r = self.eta.rate()
        partial = sum(f for f, _ in fracs)
        if r is None:  # still measuring
            return {"eta": None, "speed": None, "speedUnit": "songs"}
        slots = max(1, parallel_count())
        # 1) overall speed: what's left / songs per second right now
        thr = max(0.0, (remaining - partial) / r)
        # 2) the finish: the last songs can't use all the slots, so lay what's left onto
        #    the slots with a typical song time taken from the real speed (slots / speed)
        import heapq
        avg = max(slots / r, self.eta.typical() or 0)
        free = [avg * (1 - f) for f, _ in fracs][:slots]
        free += [0.0] * (slots - len(free))
        queued = max(0, remaining - len(fracs))
        if queued > 5000:
            sched = queued * avg / slots + sum(free) / slots
        else:
            heapq.heapify(free)
            for _ in range(queued):
                heapq.heappush(free, heapq.heappop(free) + avg)
            sched = max(free) if free else 0.0
        raw = max(thr, sched)
        return {"eta": self.eta.smooth(raw), "speed": r * 60, "speedUnit": "songs"}

    @staticmethod
    def _public(t):
        m = t.get("match") or {}
        return {"id": t["id"], "name": t.get("name"), "artists": t.get("artists"), "album": t.get("album"),
                "state": t["state"], "error": t.get("error"), "progress": t.get("progress", 0),
                "match": {k: m.get(k) for k in ("url", "title", "channel", "score", "confidence", "source")} if m else None,
                "alternatives": t.get("alternatives") or []}


JOB = Job()


# ----------------------------------------------------------------- worker ----
class Worker(threading.Thread):
    daemon = True

    def __init__(self):
        super().__init__(name="crate-worker")
        self.wake = threading.Event()
        self.local = threading.local()

    def run(self):
        while True:
            self.wake.wait(timeout=2)
            self.wake.clear()
            try:
                if JOB.status == "running":
                    self.process()
            except Exception:
                log("Worker crashed:\n" + traceback.format_exc())
                time.sleep(3)

    def _matcher(self):
        if getattr(self.local, "matcher", None) is None:
            from matcher import Matcher
            self.local.matcher = Matcher(log=log)
        return self.local.matcher

    def claim(self):
        with JOB.lock:
            order, n = JOB.order, len(JOB.order)
            for _ in range(2):  # from the cursor to the end, then once more from the top
                while JOB.cursor < n:
                    tid = order[JOB.cursor]
                    JOB.cursor += 1
                    if JOB.tracks[tid]["state"] == "pending":
                        JOB.tracks[tid]["state"] = "matching"
                        return tid
                JOB.cursor = 0
                if not any(t["state"] == "pending" for t in JOB.tracks.values()):
                    break
            return None

    def process(self):
        JOB.eta.reset()
        self.prepare_collections()
        if not opt("downloadMp3"):
            self.info_only_batch()
        n = parallel_count()
        if opt("downloadMp3"):
            JOB.event(f"Downloading {n} song{'s' if n > 1 else ''} at a time.")
        gen = JOB.gen
        with ThreadPoolExecutor(max_workers=MAX_PARALLEL, thread_name_prefix="crate-dl") as pool:
            running = set()
            while True:
                n = parallel_count()  # picks up setting changes mid-job
                while JOB.status == "running" and JOB.gen == gen and len(running) < n:
                    tid = self.claim()
                    if tid is None:
                        break
                    running.add(pool.submit(self.do_track, tid))
                if not running:
                    break
                _, running = wait(running, timeout=1, return_when=FIRST_COMPLETED)
        if JOB.gen != gen:  # a new run replaced this one while songs were finishing
            return self.process() if JOB.status == "running" else None
        with JOB.lock:
            still_pending = any(t["state"] == "pending" for t in JOB.tracks.values())
        if JOB.status == "running" and still_pending:
            return self.process()  # songs were re-queued (e.g. a fix) while finishing
        if JOB.status == "running":
            self.finish_collections()
            with JOB.lock:
                JOB.status = "done"
                JOB.finished_at = time.time()
                JOB.active.clear()
            c = JOB.summary()["counts"]
            JOB.event(f"All done — {c.get('done', 0)} downloaded, {c.get('failed', 0)} failed.")
            JOB.save(force=True)
        elif JOB.status == "cancelled":
            self.finish_collections()
            JOB.active.clear()
            JOB.save(force=True)

    def prepare_collections(self):
        """Make every playlist folder and fetch the playlist covers, many at once."""
        small = compact()
        art_dir = (APP_DIR / "art") if small else JOB.lib_dir() / "_art"
        colls = list(JOB.collections)
        if not small:
            for c in colls:
                mkdirs(JOB.collection_dir(c))
        if not opt("savePlaylistCovers"):
            return
        out_covers = JOB.out_dir() / "covers" / "playlists"
        if small:
            mkdirs(out_covers)

        def one(c):
            url = c.get("coverUrl") or (LIKED_COVER if c["type"] == "liked" else None)
            img = fetch_cover(url, art_dir) if url else None
            if img and small:
                cid = c["key"].split(":")[-1]
                name = f"{safe_name(c['type'], 20)}-{safe_name(cid, 60)}.jpg"
                place_file(img, out_covers / name, "hardlink")
                c["coverFile"] = f"covers/playlists/{name}"
            elif img:
                place_file(img, JOB.collection_dir(c) / "cover.jpg", "copy")
            with JOB.lock:
                JOB.stage["done"] += 1
            JOB.stage["eta"].tick()

        e = Eta(); e.reset()
        JOB.stage = {"name": "Playlist covers", "unit": "covers", "done": 0, "total": len(colls), "eta": e}
        try:
            with ThreadPoolExecutor(max_workers=max(12, parallel_count()), thread_name_prefix="crate-pc") as pool:
                list(pool.map(one, colls))
        finally:
            JOB.stage = None

    def info_only_batch(self):
        """
        Info only (no MP3s): nothing to download per song, so do everything in one pass:
        fetch each album cover once (many at a time), put it in covers/songs once, finalize once.
        """
        with JOB.lock:
            todo = [i for i in JOB.order if JOB.tracks[i]["state"] == "pending" and not JOB.tracks[i].get("forceRedownload")]
        if not todo:
            return
        small = compact()
        art = (APP_DIR / "art") if small else JOB.lib_dir() / "_art"
        want_covers = opt("saveSongCovers")
        placed = {}
        if want_covers:
            urls = list({JOB.tracks[i]["albumImage"]: 1 for i in todo if JOB.tracks[i].get("albumImage")})
            songs_dir = JOB.out_dir() / "covers" / "songs"
            if small:
                mkdirs(songs_dir)
            e = Eta(); e.reset()
            JOB.stage = {"name": "Song covers", "unit": "covers", "done": 0, "total": len(urls), "eta": e}

            def one(u):
                img = fetch_cover(u, art)
                if img and small:
                    name = cover_file_name(u)
                    place_file(img, songs_dir / name, "hardlink")
                    placed[u] = f"covers/songs/{name}"
                with JOB.lock:
                    JOB.stage["done"] += 1
                e.tick()

            try:
                with ThreadPoolExecutor(max_workers=max(16, parallel_count()), thread_name_prefix="crate-cv") as pool:
                    for _ in pool.map(one, urls):
                        if JOB.status != "running":
                            break
            finally:
                JOB.stage = None
            if JOB.status != "running":
                return
        with JOB.lock:
            for i in todo:
                t = JOB.tracks[i]
                t["state"], t["error"] = "done", None
                if t.get("albumImage") in placed:
                    t["coverFile"] = placed[t["albumImage"]]
        if want_covers and not small:
            for i in todo:
                self.link_everywhere(i)
        JOB.eta.tick(len(todo))
        JOB.event(f"Saved info for {len(todo)} songs{f' and {len(placed)} covers' if placed else ''}.")
        JOB.save(force=True)

    def do_track(self, tid):
        started_at = time.time()
        gen = JOB.gen  # if a new run replaces this one, drop this song quietly
        t = JOB.tracks[tid]
        label = f"{(t.get('artists') or ['?'])[0]} — {t.get('name')}"
        lib = JOB.lib_dir()
        mkdirs(lib)
        mp3 = lib / f"{safe_name(tid)}.mp3"
        try:
            # "Info only": no YouTube, just the song's info, its place in each playlist, and its cover
            if not opt("downloadMp3") and not t.get("forceRedownload"):
                with JOB.lock:
                    JOB.active[tid] = {"id": tid, "label": label, "stage": "Saving info", "progress": 50}
                if opt("saveSongCovers") and t.get("albumImage"):
                    fetch_cover(t["albumImage"], lib / "_art")
                t["state"] = "done"
                t["error"] = None
                JOB.gen == gen and self.link_everywhere(tid)
                return
            # Already downloaded in an earlier run? Re-use it.
            if exists(mp3) and t.get("match") and not t.get("forceRedownload"):
                t["state"] = "done"
                JOB.gen == gen and self.link_everywhere(tid)
                return

            cur = {"id": tid, "label": label, "stage": "Finding on YouTube", "progress": 0, "t0": time.time()}
            with JOB.lock:
                JOB.active[tid] = cur
            t["state"] = "matching"
            if t.get("overrideUrl"):
                match = {"url": t["overrideUrl"], "title": "(picked by you)", "source": "manual",
                         "score": 100, "confidence": "good"}
                alts = []
            else:
                match, alts = self._matcher().find(t)
            t["alternatives"] = [{k: a.get(k) for k in ("url", "title", "channel", "duration", "score")} for a in alts]
            if not match:
                t["state"] = "failed"
                t["error"] = "No close match on YouTube"
                JOB.event(f"✗ No good match: {label}")
                return
            t["match"] = {k: match.get(k) for k in ("url", "videoId", "title", "channel", "duration",
                                                    "score", "confidence", "source")}

            if JOB.status != "running":
                t["state"] = "pending"
                return

            t["state"] = "downloading"
            cur.update(stage="Downloading", progress=0)

            def prog(p):
                if JOB.gen != gen or JOB.status == "cancelled":
                    from yt_dlp.utils import DownloadCancelled
                    raise DownloadCancelled("run replaced or cancelled")
                t["progress"] = p
                cur["progress"] = p

            tmp_base = lib / "_tmp" / safe_name(tid)
            mkdirs(tmp_base.parent)
            got = download_audio(match["url"], tmp_base, CONFIG.get("quality", "320"), prog)

            t["state"] = "tagging"
            cur.update(stage="Tagging", progress=100)
            cover = fetch_cover(t.get("albumImage"), lib / "_art")
            tag_mp3(got, t, cover, t["match"])
            os.replace(lp(got), lp(mp3))
            t.pop("forceRedownload", None)
            t["state"] = "done"
            t["error"] = None
            t["progress"] = 100
            flag = " (low confidence — check it)" if match.get("confidence") == "low" else ""
            JOB.event(f"✓ {label}{flag}")
            JOB.gen == gen and self.link_everywhere(tid)
        except Exception as e:
            if JOB.gen != gen:
                return
            t["state"] = "failed"
            t["error"] = str(e).splitlines()[0][:300] if str(e) else e.__class__.__name__
            JOB.event(f"✗ {label}: {t['error']}")
            log(traceback.format_exc())
        finally:
            with JOB.lock:
                JOB.active.pop(tid, None)
            if t.get("state") in ("done", "failed"):
                JOB.eta.tick()
                if t.get("state") == "done" and started_at:
                    JOB.eta.durations.append(time.time() - started_at)
            JOB.save()

    def link_everywhere(self, tid):
        """Place a finished song (and its cover) into every playlist/album folder that has it."""
        t = JOB.tracks.get(tid)
        if not t:
            return
        src = JOB.lib_dir() / f"{safe_name(tid)}.mp3"
        have_mp3 = exists(src)
        mode = CONFIG.get("linkMode", "hardlink")
        img = None
        if opt("saveSongCovers") and t.get("albumImage"):
            img = fetch_cover(t["albumImage"], JOB.lib_dir() / "_art")
        for c, ref in JOB.refs.get(tid, []):
            d = JOB.collection_dir(c)
            name = JOB.track_filename(c, ref)
            if have_mp3:
                self._mkdir_once(d)
                place_file(src, d / f"{name}.mp3", mode)
            if img:
                self._mkdir_once(d / "covers")
                place_file(img, d / "covers" / f"{name}.jpg", mode)

    def _mkdir_once(self, d):
        made = self.__dict__.setdefault("_made", set())
        key = str(d)
        if key not in made:
            mkdirs(d)
            made.add(key)

    def finish_collections(self):
        """
        Write, for every playlist/album: an ordered .m3u8, playlist.json (full song info in order),
        and at the top of the output folder library.json (index) + crate-library.json (everything,
        with folders, order, cover paths). Optionally hands the result to Da Barre.
        """
        if compact():
            return self.finish_compact()
        out = JOB.out_dir()
        index, full = [], []
        for c in JOB.collections:
            d = JOB.collection_dir(c)
            mkdirs(d)
            rel_dir = os.path.relpath(str(d), str(out)).replace("\\", "/")
            entries, manifest = [], []

            def listing(folder):
                try:
                    return {e.name for e in os.scandir(lp(folder))}
                except OSError:
                    return set()
            here, here_covers = listing(d), listing(d / "covers")
            for ref in sorted(c["tracks"], key=lambda r: r["position"]):
                t = JOB.tracks.get(ref["id"], {})
                name = JOB.track_filename(c, ref)
                has_mp3 = f"{name}.mp3" in here
                has_cover = f"{name}.jpg" in here_covers
                manifest.append({
                    "position": ref["position"],
                    "title": t.get("name"), "artists": t.get("artists"), "album": t.get("album"),
                    "albumArtist": t.get("albumArtist"), "durationMs": t.get("durationMs"),
                    "trackNumber": t.get("trackNumber"), "discNumber": t.get("discNumber"),
                    "releaseDate": t.get("releaseDate"), "explicit": t.get("explicit"),
                    "isrc": t.get("isrc"), "spotifyUri": t.get("uri"), "addedAt": t.get("addedAt"),
                    "isLocal": t.get("isLocal"),
                    "file": f"{name}.mp3" if has_mp3 else None,
                    "cover": f"covers/{name}.jpg" if has_cover else None,
                    "coverUrl": _hires(t["albumImage"]) if t.get("albumImage") else None,
                    "status": t.get("state"), "error": t.get("error"),
                    "youtube": (t.get("match") or {}).get("url"),
                    "matchScore": (t.get("match") or {}).get("score"),
                })
                if has_mp3:
                    secs = int((t.get("durationMs") or 0) / 1000) or -1
                    entries.append(f"#EXTINF:{secs},{', '.join(t.get('artists') or [])} - {t.get('name')}\n{name}.mp3")
            if CONFIG.get("writeM3U", True) and entries:
                with open(lp(d / f"{safe_name(c['name'], 90)}.m3u8"), "w", encoding="utf-8") as f:
                    f.write("#EXTM3U\n#PLAYLIST:" + c["name"] + "\n" + "\n".join(entries) + "\n")
            info = {k: c.get(k) for k in ("key", "name", "type", "folderPath", "description", "owner",
                                          "spotifyUrl", "coverUrl", "totalInSpotify")}
            info["cover"] = "cover.jpg" if exists(d / "cover.jpg") else None
            info["tracks"] = manifest
            with open(lp(d / "playlist.json"), "w", encoding="utf-8") as f:
                json.dump(info, f, indent=2, ensure_ascii=False)
            index.append({"name": c["name"], "type": c["type"], "folderPath": c["folderPath"],
                          "path": rel_dir, "tracks": len(c["tracks"])})
            # same info with paths relative to the top folder, for apps like Da Barre
            fi = dict(info, path=rel_dir, cover=f"{rel_dir}/cover.jpg" if info["cover"] else None,
                      tracks=[dict(m, file=f"{rel_dir}/{m['file']}" if m["file"] else None,
                                   cover=f"{rel_dir}/{m['cover']}" if m["cover"] else None) for m in manifest])
            full.append(fi)

        # Merge with earlier runs so separate runs build one library map
        def merge(path, new_items, key):
            try:
                old = json.loads(Path(path).read_text("utf-8")).get("collections", [])
            except Exception:
                old = []
            keys = {key(i) for i in new_items}
            return [o for o in old if key(o) not in keys] + new_items

        stamp = time.strftime("%Y-%m-%d %H:%M:%S")
        idx = merge(out / "library.json", index, lambda i: (i.get("type"), i.get("path")))
        with open(lp(out / "library.json"), "w", encoding="utf-8") as f:
            json.dump({"generatedBy": f"Crate {VERSION}", "updated": stamp, "collections": idx}, f, indent=2, ensure_ascii=False)
        lib_path = out / "crate-library.json"
        coll = merge(lib_path, full, lambda i: i.get("key") or (i.get("type"), i.get("path")))
        crate_lib = {
            "format": "crate-library", "version": 1, "generatedBy": f"Crate {VERSION}", "updated": stamp,
            "root": str(out), "includes": {"mp3": bool(opt("downloadMp3")),
                                           "songCovers": bool(opt("saveSongCovers")),
                                           "playlistCovers": bool(opt("savePlaylistCovers"))},
            "collections": coll,
        }
        with open(lp(lib_path), "w", encoding="utf-8") as f:
            json.dump(crate_lib, f, indent=2, ensure_ascii=False)
        if opt("daBarre"):
            try:
                send_to_dabarre(crate_lib, lib_path)
            except Exception as e:
                JOB.event(f"Couldn't send to Da Barre: {e}")


    def finish_compact(self):
        """Info only: write everything into one crate-library.json next to the covers folder."""
        out = JOB.out_dir()
        mkdirs(out)
        full = []
        for c in JOB.collections:
            tracks = []
            for ref in sorted(c["tracks"], key=lambda r: r["position"]):
                t = JOB.tracks.get(ref["id"], {})
                tracks.append({
                    "position": ref["position"],
                    "title": t.get("name"), "artists": t.get("artists"), "album": t.get("album"),
                    "albumArtist": t.get("albumArtist"), "durationMs": t.get("durationMs"),
                    "trackNumber": t.get("trackNumber"), "discNumber": t.get("discNumber"),
                    "releaseDate": t.get("releaseDate"), "explicit": t.get("explicit"),
                    "isrc": t.get("isrc"), "spotifyUri": t.get("uri"), "addedAt": t.get("addedAt"),
                    "isLocal": t.get("isLocal"), "file": None,
                    "cover": t.get("coverFile"),
                    "coverUrl": _hires(t["albumImage"]) if t.get("albumImage") else None,
                    "status": t.get("state"),
                })
            info = {k: c.get(k) for k in ("key", "name", "type", "folderPath", "description", "owner",
                                          "spotifyUrl", "coverUrl", "totalInSpotify")}
            info.update(path=None, cover=c.get("coverFile"), tracks=tracks)
            full.append(info)
        lib_path = out / "crate-library.json"
        try:
            old = json.loads(Path(lib_path).read_text("utf-8")).get("collections", [])
        except Exception:
            old = []
        keys = {c["key"] for c in full}
        coll = [o for o in old if o.get("key") not in keys] + full
        crate_lib = {
            "format": "crate-library", "version": 1, "layout": "single-file",
            "generatedBy": f"Crate {VERSION}", "updated": time.strftime("%Y-%m-%d %H:%M:%S"), "root": str(out),
            "includes": {"mp3": False, "songCovers": bool(opt("saveSongCovers")),
                         "playlistCovers": bool(opt("savePlaylistCovers"))},
            "collections": coll,
        }
        tmp = Path(str(lib_path) + ".tmp")
        with open(lp(tmp), "w", encoding="utf-8") as f:
            json.dump(crate_lib, f, ensure_ascii=False, separators=(",", ":"))
        os.replace(lp(tmp), lp(lib_path))
        if opt("daBarre"):
            try:
                send_to_dabarre(crate_lib, lib_path)
            except Exception as e:
                JOB.event(f"Couldn't send to Da Barre: {e}")


# ------------------------------------------------------------- Da Barre ----
EXPORTIFY_COLS = ["Track URI", "Track Name", "Artist Name(s)", "Album Name", "Album Artist Name(s)",
                  "Album Release Date", "Album Image URL", "Disc Number", "Track Number",
                  "Track Duration (ms)", "Explicit", "ISRC", "Added At"]


def downloads_dir():
    if IS_WIN:
        try:
            import ctypes
            from ctypes import wintypes
            class GUID(ctypes.Structure):
                _fields_ = [("a", wintypes.DWORD), ("b", wintypes.WORD), ("c", wintypes.WORD), ("d", ctypes.c_ubyte * 8)]
            g = GUID(0x374DE290, 0x123F, 0x4565, (ctypes.c_ubyte * 8)(0x91, 0x64, 0x39, 0xC4, 0x92, 0x5E, 0x46, 0x7B))
            ptr = ctypes.c_wchar_p()
            if ctypes.windll.shell32.SHGetKnownFolderPath(ctypes.byref(g), 0, None, ctypes.byref(ptr)) == 0:
                path = ptr.value
                ctypes.windll.ole32.CoTaskMemFree(ptr)
                return Path(path)
        except Exception:
            pass
    return Path.home() / "Downloads"


def collection_csv(c):
    import csv
    import io
    buf = io.StringIO()
    w = csv.writer(buf, quoting=csv.QUOTE_ALL, lineterminator="\n")
    w.writerow(EXPORTIFY_COLS)
    for t in sorted(c["tracks"], key=lambda m: m["position"]):  # Spotify's order
        w.writerow([t.get("spotifyUri") or "", t.get("title") or "", ",".join(t.get("artists") or []),
                    t.get("album") or "", t.get("albumArtist") or "", t.get("releaseDate") or "",
                    t.get("coverUrl") or "", t.get("discNumber") or "", t.get("trackNumber") or "",
                    t.get("durationMs") or "", "true" if t.get("explicit") else "false",
                    t.get("isrc") or "", t.get("addedAt") or ""])
    return "\ufeff" + buf.getvalue()


def send_to_dabarre(crate_lib, lib_path):
    """
    1. A zip of Exportify-style CSVs (one per playlist, in Spotify order) in Downloads: Da Barre's
       "Import from Spotify" already watches Downloads and picks it up.
    2. crate-library.json inside the zip too (folders, covers, order) for Da Barre's Crate import.
    3. %APPDATA%\\Crate\\dabarre.json pointing at the library, so Da Barre can find Crate directly.
    """
    import zipfile
    dl = downloads_dir()
    dl.mkdir(parents=True, exist_ok=True)
    zpath = dl / f"Crate for Da Barre - {time.strftime('%Y-%m-%d %H%M')}.zip"
    used = set()
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
        for c in crate_lib["collections"]:
            name = "Liked Songs" if c.get("type") == "liked" else safe_name(c.get("name"), 90)
            folder = "/".join(safe_name(p, 60) for p in (c.get("folderPath") or []))
            arc = f"{folder}/{name}.csv" if folder else f"{name}.csv"
            n = 2
            while arc.lower() in used:
                arc = arc[:-4] + f" ({n}).csv"
                n += 1
            used.add(arc.lower())
            z.writestr(arc, collection_csv(c))
            c["csv"] = arc  # lets Da Barre pair each CSV with its folders/covers below
        z.writestr("crate-library.json", json.dumps(crate_lib, ensure_ascii=False))
    link = {"app": "Crate", "version": VERSION, "updated": crate_lib["updated"], "library": str(lib_path),
            "outputDir": crate_lib["root"], "zip": str(zpath), "includes": crate_lib["includes"]}
    APP_DIR.mkdir(parents=True, exist_ok=True)
    (APP_DIR / "dabarre.json").write_text(json.dumps(link, indent=2), "utf-8")
    JOB.event(f"Sent to Da Barre: {zpath.name} (in Downloads)")


WORKER = Worker()


# ------------------------------------------------------------ environment ----
def environment():
    refresh_path()
    def has_mod(m):
        try:
            __import__(m)
            return True
        except Exception:
            return False

    ytdlp_ver = None
    try:
        import yt_dlp.version
        ytdlp_ver = yt_dlp.version.__version__
    except Exception:
        pass
    ffmpeg = CONFIG.get("ffmpegPath") or shutil.which("ffmpeg")
    return {
        "ok": True, "version": VERSION, "platform": sys.platform,
        "ffmpeg": bool(ffmpeg), "deno": bool(shutil.which("deno")),
        "ytdlp": ytdlp_ver, "ytmusicapi": has_mod("ytmusicapi"), "mutagen": has_mod("mutagen"),
        "outputDir": CONFIG["outputDir"],
        "cookies": {s: (COOKIE_DIR / f"{s}.txt").exists() for s in ("youtube", "ytmusic")},
    }


# ------------------------------------------------------------------- http ----
class Handler(BaseHTTPRequestHandler):
    server_version = "CrateHelper/" + VERSION

    def log_message(self, *a):
        pass

    def _origin_ok(self):
        origin = self.headers.get("Origin")
        return origin is None or origin.startswith("chrome-extension://") or origin.startswith("moz-extension://")

    def _send(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        origin = self.headers.get("Origin")
        if origin and self._origin_ok():
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 200 * 1024 * 1024:
            raise ValueError("Request too large")
        raw = self.rfile.read(n) if n else b"{}"
        return json.loads(raw or b"{}")

    def do_OPTIONS(self):
        if not self._origin_ok():
            return self._send(403, {"error": "forbidden"})
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", self.headers.get("Origin", "*"))
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "600")
        self.end_headers()

    def do_GET(self):
        if not self._origin_ok():
            return self._send(403, {"error": "forbidden"})
        path = self.path.split("?")[0]
        if path == "/status":
            return self._send(200, environment())
        if path == "/settings":
            return self._send(200, CONFIG)
        if path == "/job":
            return self._send(200, JOB.summary(full="full=1" in self.path))
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        # POSTs must come from the extension: a normal web page can't fake this header.
        origin = self.headers.get("Origin") or ""
        if not (origin.startswith("chrome-extension://") or origin.startswith("moz-extension://")):
            return self._send(403, {"error": "Only the Crate extension can control the helper"})
        try:
            body = self._body()
        except Exception as e:
            return self._send(400, {"error": str(e)})
        path = self.path.split("?")[0]
        try:
            return self._route(path, body)
        except Exception as e:
            log(traceback.format_exc())
            return self._send(500, {"error": str(e)})

    def _route(self, path, body):
        if path == "/settings":
            for k in DEFAULT_CONFIG:
                if k in body:
                    CONFIG[k] = body[k]
            CONFIG["configVersion"] = CONFIG_VERSION
            CONFIG["quality"] = "0" if str(CONFIG.get("quality")) == "0" else "320"
            save_config(CONFIG)
            return self._send(200, CONFIG)

        if path == "/cookies":
            site = body.get("site")
            if site not in ("youtube", "ytmusic"):
                return self._send(400, {"error": "site must be youtube or ytmusic"})
            p = COOKIE_DIR / f"{site}.txt"
            text = body.get("text") or ""
            if not text.strip():
                p.unlink(missing_ok=True)
                return self._send(200, {"ok": True, "cleared": True})
            if "\t" not in text:
                return self._send(400, {"error": "Expected Netscape cookies.txt format"})
            p.write_text(text if text.startswith("# Netscape") else "# Netscape HTTP Cookie File\n" + text, "utf-8")
            return self._send(200, {"ok": True, "lines": text.count("\n")})

        if path == "/job":
            if not body.get("collections"):
                return self._send(400, {"error": "Nothing selected"})
            if body.get("outputDir"):
                CONFIG["outputDir"] = body["outputDir"]
                save_config(CONFIG)
            JOB.add(body)
            n = sum(len(c.get("tracks", [])) for c in body["collections"])
            JOB.event(f"Queued {len(body['collections'])} collection(s), {n} song slots.")
            WORKER.wake.set()
            return self._send(200, JOB.summary())

        if path == "/job/pause":
            with JOB.lock:
                if JOB.status == "running":
                    JOB.status = "paused"
            JOB.event("Paused.")
            JOB.save(force=True)
            return self._send(200, JOB.summary())

        if path == "/job/resume":
            with JOB.lock:
                if JOB.status in ("paused", "cancelled", "done"):
                    JOB.status = "running"
            WORKER.wake.set()
            JOB.event("Resumed.")
            return self._send(200, JOB.summary())

        if path == "/job/cancel":
            with JOB.lock:
                JOB.status = "cancelled"
                for t in JOB.tracks.values():
                    if t["state"] == "pending":
                        t["state"] = "skipped"
            JOB.event("Cancelled. Finished songs are kept.")
            WORKER.wake.set()
            JOB.save(force=True)
            return self._send(200, JOB.summary())

        if path == "/job/retry-failed":
            with JOB.lock:
                for t in JOB.tracks.values():
                    if t["state"] in ("failed", "skipped"):
                        t["state"], t["error"] = "pending", None
                JOB.cursor = 0
                JOB.status = "running"
            WORKER.wake.set()
            return self._send(200, JOB.summary())

        if path == "/job/override":
            tid, url = body.get("id"), (body.get("url") or "").strip()
            if tid not in JOB.tracks:
                return self._send(404, {"error": "Unknown track"})
            if not re.match(r"^https?://(www\.|music\.|m\.)?(youtube\.com|youtu\.be)/", url):
                return self._send(400, {"error": "Paste a YouTube or YouTube Music link"})
            with JOB.lock:
                t = JOB.tracks[tid]
                t.update(overrideUrl=url, forceRedownload=True, state="pending", error=None)
                JOB.cursor = 0
                if JOB.status in ("done", "cancelled", "paused", "idle"):
                    JOB.status = "running"
            WORKER.wake.set()
            return self._send(200, {"ok": True})

        if path == "/job/clear":
            # Wipe the progress area: stop anything still going, forget the last run.
            # Files already saved stay where they are.
            lock = JOB.lock
            with lock:
                gen = JOB.gen + 1
                JOB.__init__()
                JOB.lock, JOB.gen = lock, gen  # keep the same lock so busy threads stay in step
            JOB.save(force=True)
            return self._send(200, JOB.summary())

        if path == "/shutdown":
            JOB.save(force=True)
            self._send(200, {"ok": True})
            threading.Timer(0.5, lambda: os._exit(0)).start()
            return

        if path == "/open-folder":
            target = Path(CONFIG["outputDir"])
            mkdirs(target)
            if IS_WIN:
                os.startfile(str(target))  # noqa
            elif sys.platform == "darwin":
                os.system(f'open "{target}"')
            else:
                os.system(f'xdg-open "{target}" >/dev/null 2>&1 &')
            return self._send(200, {"ok": True})

        return self._send(404, {"error": "not found"})


def main():
    JOB.load()
    WORKER.start()
    if JOB.status == "running":
        WORKER.wake.set()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    log(f"Crate helper {VERSION} listening on http://127.0.0.1:{PORT}  (output: {CONFIG['outputDir']})")
    env = environment()
    if not env["ffmpeg"]:
        log("WARNING: ffmpeg not found — MP3 conversion will fail. Run setup.bat.")
    if not env["deno"]:
        log("WARNING: Deno not found — recent yt-dlp versions need it for YouTube. Run setup.bat.")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        JOB.save(force=True)


if __name__ == "__main__":
    main()
