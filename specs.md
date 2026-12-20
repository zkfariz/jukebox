# Personal Jukebox — Specification (v1.0)

> A free, personal, web-based jukebox for an Android phone. No subscriptions.
> Items marked **[VERIFY]** are checked while building, not decisions for the owner.

## 0. Decisions

| Topic | Decision |
|---|---|
| Users | Owner only |
| Main device | Android phone (Chrome), installed to the home screen as an app (PWA) |
| Song sources | **1. Own music files** on the phone · **2. Audius** (free) · **3. Jamendo** (free) |
| Not used | YouTube, Spotify (background play or the API need a paid plan) |
| Background / screen-off play | **Required.** All three sources are plain audio, so they keep playing with the screen locked |
| Lyric search | Own snippets first, then online lookup |
| Hosting | Free web page (no home server) |
| Builder | Claude builds it; owner uses it |
| Cost | **Free.** No subscriptions, no paid APIs |

## 1. Overview

One search box that finds songs across all three sources at once. Each result can be played now or queued. The queue can be saved as a playlist. Playlists and the song list are stored on the phone. Own files and saved songs can play offline.

## 2. Song sources

| Source | What it is | Search | Playback | Offline |
|---|---|---|---|---|
| **Own files** | MP3/M4A/OGG/FLAC picked from the phone | Local index (title, artist, album, tags, snippets) | Plays from the phone | Yes |
| **Audius** | Free open music streaming network, mostly independent artists. Free API, no key needed for basic use | Audius search API | Streams in the jukebox's own audio player | Only songs the owner saves (see §4.6) [VERIFY API terms] |
| **Jamendo** | Free Creative Commons music, mostly independent artists. Free API for non-commercial apps | Jamendo search API | Streams in the jukebox's own audio player | Only songs the owner saves (see §4.6) [VERIFY per-track download permission] |

**Jamendo setup (one-off, owner):** register on Jamendo's developer site for a free **client ID** and paste it into Settings. Claude can't create the account. Until then, Jamendo is switched off and the other two sources work normally.

**Credit:** each result and the Now Playing screen show the artist name and source, with a link to the song's page (required by Audius and good practice for Jamendo).

## 3. Functional requirements

### 3.1 Library (own files)
- Add songs with **Add music → pick files or a folder**. Title, artist, album, cover art and duration are read from the file's tags. If a file has no tags, the file name is used.
- Edit title, artist, tags and lyric snippet; delete songs.
- Files are copied into the browser's storage on the phone so they stay available (a storage meter shows space used).
- **Favourites from Audius/Jamendo:** a ♥ on any online song adds it to the library, so it shows up in local search instantly, even offline (details only; audio is saved separately, §4.6).

### 3.2 Search
- One search box. Results appear as you type, grouped as **My music · Audius · Jamendo** (filter chips to show one source only).
- Local search covers title, artist, album, tags and lyric snippets, with small typos allowed (fuzzy).
- Online searches start after a short pause in typing (about 0.4 s) to save mobile data. Results are cached for 24 hours.
- Each result: cover, title, artist, source badge, the matched text (e.g. a lyric line), **▶ Play now**, **+ Queue**, ⋯ menu (Play next, Add to playlist, ♥).
- Offline: online sources are greyed out with a note; local search still works.

### 3.3 Lyric-phrase search
1. **Own snippets:** any song in the library can hold a short lyric line typed by the owner. Searched like any other field.
2. **Online lookup:** if a phrase finds nothing locally, look it up in a free lyrics database (LRCLIB is the candidate) [VERIFY coverage and API], then match the returned title/artist against the library and the online sources.
- Lyrics themselves are not stored in bulk; only the owner's own snippets.

### 3.4 Playback
- **Play now:** plays the song immediately; the interrupted song goes back to the top of the queue (setting: on/off).
- **+ Queue:** adds to the end. **Play next:** inserts after the current song.
- Controls: play/pause, next, previous, seek, shuffle, repeat (off / one / all).
- **Screen off / lock screen:** keeps playing; lock-screen and notification controls with cover art (Media Session API).
- If an online song fails (no signal), skip to the next song and show a short notice.
- Queue and position survive closing the app.

### 3.5 Queue
- List with drag to reorder, swipe to remove, Clear all.
- **Save queue as playlist.**

### 3.6 Playlists
- Create, rename, delete; add songs from search or the queue; reorder and remove songs.
- Playlists can mix all three sources.
- **Play** (replaces queue) or **Add to queue**.

### 3.7 Backup
- Export library details, playlists and settings to one JSON file; import it back. (Audio files are not included; own files are re-added from the phone.)

## 4. Caching

| What | How |
|---|---|
| App itself | Saved by a service worker, so the app opens with no internet |
| Song list, playlists, queue, settings | Stored on the phone (IndexedDB). Works offline |
| Online search results | Cached 24 hours |
| Own music files | Stored on the phone. Always offline |
| **Audius / Jamendo audio** | **"Save for offline"** per song or per playlist, only where the source allows it [VERIFY]. Otherwise the song shows a cloud icon and needs internet |

- Settings show storage used per source, with **Clear saved songs**.
- Option: **Save only on Wi-Fi** (on by default, to save mobile data).

## 5. Screens
1. **Search (home):** search box, filter chips, results
2. **Now Playing:** cover, title, artist, source and link, controls, lyric snippet
3. **Queue**
4. **Playlists** → playlist detail
5. **Library:** my music and favourites, Add music, edit song
6. **Settings:** Jamendo client ID, Play-now behaviour, offline saving, Wi-Fi-only, storage, backup/restore, dark mode (default)

Design: dark theme, large buttons and text for one-hand use, a mini player bar on every screen.

## 6. Non-functional
- **Free:** no paid services anywhere.
- **Performance:** opens in under 2 s on 4G; local search under 100 ms for up to ~10,000 songs.
- **Data-light:** debounced searches, cached results, Wi-Fi-only saving.
- **Privacy:** no tracking or analytics. Everything stays on the phone except the search requests sent to Audius, Jamendo and the lyrics service.

## 7. Technical design
- Single-page web app: plain HTML, CSS and JavaScript, no build step.
- Search: in-browser index (MiniSearch or similar).
- Storage: IndexedDB for data and own audio files; Cache Storage for the app and saved online songs.
- Audio: one HTML5 `<audio>` player for all three sources; Media Session API for lock-screen controls.
- File tags: read in the browser (jsmediatags or similar).
- APIs: Audius REST API; Jamendo API v3 (client ID); lyrics lookup service [VERIFY].
- Hosting: a free web page (HTTPS, needed for install and offline) [VERIFY that the chosen host lets the page call the Audius and Jamendo APIs].

## 8. Milestones
1. **M1 (first usable version):** own files + Audius search, Play now, queue, lock-screen playback
2. **M2:** playlists, favourites, backup/restore
3. **M3:** Jamendo, install to home screen, offline app, Save for offline
4. **M4:** lyric lookup, filters, polish

## 9. Out of scope
- YouTube, Spotify and other paid or subscription sources
- Downloading from services that don't allow it
- Multiple users, sharing, recommendations
