"""
Finds the YouTube upload that best matches a Spotify track.

Search order (stops early once a confident match is found):
  1. YouTube Music "songs" search by ISRC      (exact official audio, when available)
  2. YouTube Music "songs" search by artist + title
  3. YouTube Music "videos" search by artist + title
  4. Plain YouTube search through yt-dlp       (fallback when ytmusicapi is missing or fails)

Every candidate gets a score. Duration is the strongest signal, then title, then artist.
Unwanted versions (live, remix, sped up, karaoke ...) are penalised unless the Spotify
title itself has that word.
"""

import difflib
import re
import unicodedata

try:
    from ytmusicapi import YTMusic
except Exception:  # pragma: no cover - optional dependency
    YTMusic = None

# Words that usually mean "not the studio version". Penalised only if the
# Spotify title doesn't contain them.
VERSION_WORDS = [
    "live", "remix", "cover", "karaoke", "instrumental", "sped up", "speed up",
    "slowed", "reverb", "nightcore", "8d", "acoustic", "piano version",
    "lyrics video", "bass boosted", "extended", "mashup", "reaction", "tutorial",
    "lesson", "1 hour", "10 hours", "loop",
]

NOISE_PATTERNS = [
    r"\((official|lyric|lyrics|audio|video|visualizer|hd|hq|4k|music video)[^)]*\)",
    r"\[(official|lyric|lyrics|audio|video|visualizer|hd|hq|4k|music video)[^\]]*\]",
    r"\bofficial (music )?(video|audio|lyric video|visualizer)\b",
    r"\blyrics?\b",
    r"\bhd\b|\bhq\b|\b4k\b",
]

CONFIDENT = 85     # stop searching once a candidate scores this high
MIN_ACCEPT = 35    # below this, the track is reported as "no good match"
LOW_CONFIDENCE = 60


def _strip_accents(s):
    return "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c))


def normalize(s, drop_feat=True):
    s = _strip_accents((s or "").lower())
    s = s.replace("&", " and ").replace("’", "'")
    if drop_feat:
        s = re.sub(r"[\(\[][^)\]]*\b(feat|ft|with)\b[^)\]]*[\)\]]", " ", s)
        s = re.sub(r"\b(feat|ft)\.? .*$", " ", s)
    # Spotify suffixes like " - Remastered 2011" / " - Radio Edit"
    s = re.sub(r" - (\d{4} )?(remaster(ed)?|radio edit|single version|mono|stereo)( \d{4})?( version)?.*$", " ", s)
    for p in NOISE_PATTERNS:
        s = re.sub(p, " ", s)
    s = re.sub(r"[^a-z0-9' ]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def similarity(a, b):
    a, b = normalize(a), normalize(b)
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    ratio = difflib.SequenceMatcher(None, a, b).ratio()
    # YouTube titles often look like "Artist - Title": containment is a good sign
    if a in b or b in a:
        ratio = max(ratio, 0.85)
    tokens_a, tokens_b = set(a.split()), set(b.split())
    if tokens_a and tokens_a <= tokens_b:
        ratio = max(ratio, 0.8)
    return ratio


def score_candidate(track, cand):
    """track: normalized Spotify track dict. cand: {title, artists, channel, album, duration, source}"""
    score = 0.0
    notes = []

    sp_dur = (track.get("durationMs") or 0) / 1000.0
    dur = cand.get("duration")
    if dur and sp_dur:
        d = abs(dur - sp_dur)
        if d <= 2:
            score += 40
        elif d <= 5:
            score += 32
        elif d <= 10:
            score += 18
        elif d <= 20:
            score += 0
        elif d <= 45:
            score -= 20
        else:
            score -= 45
        notes.append(f"dur±{d:.0f}s")

    # Title: compare against the bare title, and against "artist - title" for video titles
    sp_title = track.get("name", "")
    artists = track.get("artists") or []
    cand_title = cand.get("title", "")
    title_sim = similarity(sp_title, cand_title)
    if artists:
        title_sim = max(title_sim, similarity(f"{artists[0]} {sp_title}", cand_title) * 0.97)
    score += title_sim * 35
    notes.append(f"title {title_sim:.2f}")

    # Artist
    hay = " ".join([normalize(a, False) for a in cand.get("artists") or []] +
                   [normalize(re.sub(r"\s*-\s*topic$", "", cand.get("channel") or "", flags=re.I), False),
                    normalize(cand_title, False)])
    hits = sum(1 for a in artists if normalize(a, False) and normalize(a, False) in hay)
    if hits:
        score += 20 if hits >= 1 else 0
        notes.append("artist ok")
    elif artists:
        score -= 5

    # Album
    if track.get("album") and cand.get("album") and similarity(track["album"], cand["album"]) > 0.8:
        score += 5

    # Source bonuses
    src = cand.get("source", "")
    if src == "ytm-isrc":
        score += 15
    elif src == "ytm-song":
        score += 10
    if (cand.get("channel") or "").lower().endswith("- topic"):
        score += 5

    # Unwanted versions
    sp_lower = _strip_accents(sp_title.lower() + " " + (track.get("album") or "").lower())
    c_lower = _strip_accents(cand_title.lower())
    for w in VERSION_WORDS:
        if re.search(r"\b" + re.escape(w) + r"\b", c_lower) and w not in sp_lower:
            score -= 25
            notes.append(f"-{w}")

    return round(score, 1), notes


class Matcher:
    def __init__(self, log=print):
        self.log = log
        self.ytm = None
        if YTMusic is not None:
            try:
                self.ytm = YTMusic()
            except Exception as e:  # network or version problems
                self.log(f"ytmusicapi unavailable, falling back to YouTube search: {e}")

    # ---- candidate sources -------------------------------------------------
    def _ytm_search(self, query, filt, source, limit=10):
        if not self.ytm:
            return []
        try:
            results = self.ytm.search(query, filter=filt, limit=limit) or []
        except Exception as e:
            self.log(f"YouTube Music search failed ({query!r}): {e}")
            return []
        out = []
        for r in results:
            vid = r.get("videoId")
            if not vid:
                continue
            out.append({
                "videoId": vid,
                "title": r.get("title") or "",
                "artists": [a.get("name", "") for a in (r.get("artists") or []) if a],
                "channel": ((r.get("artists") or [{}])[0] or {}).get("name", ""),
                "album": (r.get("album") or {}).get("name") if isinstance(r.get("album"), dict) else None,
                "duration": r.get("duration_seconds"),
                "source": source,
                "url": f"https://music.youtube.com/watch?v={vid}",
            })
        return out

    def _yt_search(self, query, limit=8):
        try:
            import yt_dlp
        except Exception:
            return []
        opts = {"quiet": True, "no_warnings": True, "extract_flat": True, "skip_download": True}
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(f"ytsearch{limit}:{query}", download=False)
        except Exception as e:
            self.log(f"YouTube search failed ({query!r}): {e}")
            return []
        out = []
        for e in (info or {}).get("entries") or []:
            if not e or not e.get("id"):
                continue
            out.append({
                "videoId": e["id"],
                "title": e.get("title") or "",
                "artists": [],
                "channel": e.get("channel") or e.get("uploader") or "",
                "album": None,
                "duration": e.get("duration"),
                "source": "yt-search",
                "url": f"https://www.youtube.com/watch?v={e['id']}",
            })
        return out

    # ---- main entry ---------------------------------------------------------
    def find(self, track):
        """Returns (best_candidate_with_score or None, all_scored_candidates)."""
        artists = track.get("artists") or []
        main_artist = artists[0] if artists else ""
        query = f"{main_artist} {track.get('name', '')}".strip()
        scored = []
        seen = set()

        def consider(cands):
            for c in cands:
                if c["videoId"] in seen:
                    continue
                seen.add(c["videoId"])
                s, notes = score_candidate(track, c)
                c["score"], c["notes"] = s, notes
                scored.append(c)
            scored.sort(key=lambda c: c["score"], reverse=True)
            return scored[0]["score"] if scored else -999

        steps = []
        if track.get("isrc"):
            steps.append(lambda: self._ytm_search(track["isrc"], "songs", "ytm-isrc", 5))
        steps.append(lambda: self._ytm_search(query, "songs", "ytm-song"))
        steps.append(lambda: self._ytm_search(query, "videos", "ytm-video"))
        steps.append(lambda: self._yt_search(query + " audio"))

        for step in steps:
            best = consider(step())
            if best >= CONFIDENT:
                break

        if not scored or scored[0]["score"] < MIN_ACCEPT:
            return None, scored[:5]
        best = dict(scored[0])
        best["confidence"] = "low" if best["score"] < LOW_CONFIDENCE else "good"
        return best, scored[:5]
