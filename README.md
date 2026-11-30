# Crate — Spotify library → MP3 folders

Crate reads your whole Spotify library (Liked Songs, every playlist, your playlist **folders**, saved albums, the **song order**, and all the **cover art**), finds each song on YouTube Music / YouTube, and builds a matching MP3 library on your PC.

**No Spotify developer account needed.** Crate signs in using your normal Spotify login. You can use the login already in Chrome, or upload a cookies file.

It has two parts:

| Part | What it does |
|---|---|
| `extension/` (Chrome) | Spotify sign-in, cookie upload, the library picker, the progress screen |
| `helper/` (Windows, Python) | Finds songs on YouTube, downloads them, converts to MP3, tags them and puts them in folders. It runs in the background, so downloads keep going after you close Chrome. |

---

## Setup (one time)

1. **Load the extension:** open `chrome://extensions`, turn on **Developer mode** (top right), click **Load unpacked**, and pick the `extension` folder. Pin Crate.
2. **Run `helper\setup.bat` once (double-click it).** It installs Python (if needed), ffmpeg, Deno and the Python packages, and gives the Crate extension permission to start the helper. It also starts the helper.

That's it. You never need to open the `.bat` or `.vbs` files again:
- Opening the Crate dashboard starts the helper automatically. There's also a **Start helper** button if it's ever off.
- In **Options**, you can turn on **Start the helper when I sign in to Windows**, use **Update YouTube downloader** if downloads start failing, and **Stop helper**.

> Why the one double-click? Chrome doesn't let extensions run programs on your PC until a program on the PC gives that permission. `setup.bat` does that once.
> If you move the Crate folder, run `setup.bat` again.

Extra files in `helper\` for troubleshooting: `start.bat` runs the helper with a visible log window, and `stop.bat` stops it.

---

## Using it

1. **Connect accounts**
   - **Spotify (required):** click *Use Chrome sign-in* if you're logged in to open.spotify.com in Chrome. Crate briefly opens the web player in a background tab to pick up your sign-in. Or click *Upload cookies* and choose a `.txt` or `.json` cookie export (it must contain `sp_dc`).
   - **YouTube / YouTube Music (optional):** helps with age-restricted videos. With YouTube Music Premium you also get better source audio.
2. **Load my library.** Your sidebar appears with the same folders and order as in Spotify.
   - Tick a folder to select everything in it, tick single playlists, or click ▸ next to a playlist to choose individual songs.
   - *Select everything* grabs your whole library.
3. **Options:**
   - Save folder and MP3 quality (320 kbps or V0).
   - **Songs at once:** *Auto* picks from your CPU (half your cores, max 4). You can set up to 20 yourself, even mid-download. Above about 8, YouTube may start slowing you down.
   - **Cover art:** *Highest available* grabs Spotify's original artwork (usually 1400–2000 px) instead of the 640 px version. Auto-made playlist covers (the 2×2 grids) are rebuilt from the four full-size album covers.
   - **Cover inside each MP3:** 1000 px by default, so files stay small and every player can read it. The saved `.jpg` covers are always full size.
   - Songs that appear in several playlists are hard-linked (no extra disk space) or copied.
4. **Start downloading.** The progress bar shows time left, roughly when it'll be done, and songs per minute, all based on the speed you're getting right now. You can close the tab: the toolbar badge shows progress and you get a notification when it finishes.
5. **Needs a look:** songs that failed or had an unsure match are listed with other YouTube results. Click *Use this* or paste the right YouTube link to re-download that song.

---

## Pick what to pull

In **Options → What to pull**, turn on any mix of:
- **Songs (MP3):** finds each song on YouTube and downloads it. Turn it off for **info only**: no YouTube, and it finishes in seconds. Info only is saved as one `crate-library.json` plus a `covers` folder (`covers/songs` has each album cover once, `covers/playlists` has the playlist covers) instead of a folder per playlist. The JSON has every playlist, its Spotify folder, the exact song order, every song's details and where its cover is.
- **Song covers:** full-size album art (up to ~2000 px) as `.jpg`.
- **Playlist covers:** each playlist's cover, full size.
- **Song info & order:** always included. Titles, artists, albums, lengths, dates added, and the exact order of every playlist, Liked Songs and album.

## Send to Da Barre

Turn on **Send to Da Barre** in Options. When a run finishes, Crate drops `Crate for Da Barre - <date>.zip` in your Downloads folder. In Da Barre, open **Import from Spotify**; the file shows up under "Found in Downloads" on its own. You get the same playlists in the same order, Liked Songs (with the dates you liked them), and dates added.

- Pulled MP3s too? Add Crate's save folder as a music folder in Da Barre first, so it can match the songs.
- The zip also carries `crate-library.json`, a full map of your library: Spotify folders, playlist and song covers, and order. Da Barre can use it to rebuild your Spotify folders and playlist covers.
- `%APPDATA%\Crate\dabarre.json` always points at the latest library, so apps can find Crate without searching.



```
Music\Crate\
├─ Liked Songs\
│  ├─ cover.jpg                       ← playlist cover (full size)
│  ├─ 001 - Queen - Bohemian Rhapsody.mp3   ← numbered in Spotify order
│  ├─ covers\001 - Queen - Bohemian Rhapsody.jpg   ← song cover (full size, up to ~2000px)
│  ├─ Liked Songs.m3u8                ← ordered playlist file
│  └─ playlist.json                   ← full details: order, Spotify IDs, YouTube source, status
├─ Playlists\
│  └─ Driving\                        ← your Spotify folders
│     └─ Summer\
│        └─ Road Trip\ …same layout…
├─ Albums\
│  └─ The Beatles - Abbey Road\ …
├─ library.json                       ← index of every folder/playlist Crate has made
├─ crate-library.json                 ← everything: folders, order, song info, cover paths
└─ _library\                          ← one master copy of each song (don't delete)
```

Every MP3 is tagged with the title, artists, album, album artist, track/disc number, year, ISRC, the embedded album cover, and the Spotify URI plus the YouTube source link.

## How matching works
For each song Crate searches YouTube Music by **ISRC** (the exact official recording) first. Then it searches by artist + title among songs, then videos, then regular YouTube. Every result gets a score:
- **duration** matters most (within 2 s is best)
- then the title, artist and album
- live, remix, cover, sped-up, nightcore, karaoke, etc. lose points unless the Spotify title has those words too

Songs that already downloaded are reused, so you can stop and restart, or run new playlists later, without downloading them again.

## Troubleshooting
- **"Helper not running":** click **Start helper** on the dashboard. If it doesn't start, run `helper\start.bat` to see the error. The helper listens on `127.0.0.1:8765` and only accepts commands from the extension.
- **Spotify won't connect:** open open.spotify.com in Chrome, make sure you're logged in, and click *Use Chrome sign-in* again.
- **"Couldn't read your playlist folders":** Spotify changed its private endpoint. Your playlists still download; they just won't be sorted into folders.
- **Lots of YouTube failures:** click **Update YouTube downloader** (YouTube changes often), restart the helper, then *Retry failed*.
- **Log file:** `%APPDATA%\Crate\helper.log`.

> Note: downloading from YouTube is against YouTube's terms of service. Crate is meant for your own personal library.
