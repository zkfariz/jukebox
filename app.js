/* Personal Jukebox — own files + Audius + Jamendo */
'use strict';
{
const APP_NAME = 'PersonalJukebox';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = s => { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

function toast(msg, ms = 2600) {
  const t = $('toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('on'), ms);
}

/* ---------- storage (IndexedDB) ---------- */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('jukebox', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('songs', { keyPath: 'id' });     // own files (with audio blob)
        d.createObjectStore('favs', { keyPath: 'key' });     // online favourites (details only)
        d.createObjectStore('lists', { keyPath: 'id' });     // playlists
        d.createObjectStore('kv');                           // settings, queue, caches
        d.createObjectStore('offline');                      // saved online audio blobs, key = track key
      };
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  tx(store, mode, fn) {
    return new Promise((res, rej) => {
      const t = this.db.transaction(store, mode), s = t.objectStore(store);
      let out; const r = fn(s); if (r) r.onsuccess = () => { out = r.result; };
      t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  },
  get: (s, k) => DB.tx(s, 'readonly', st => st.get(k)),
  all: s => DB.tx(s, 'readonly', st => st.getAll()),
  keys: s => DB.tx(s, 'readonly', st => st.getAllKeys()),
  put: (s, v, k) => DB.tx(s, 'readwrite', st => k === undefined ? st.put(v) : st.put(v, k)),
  del: (s, k) => DB.tx(s, 'readwrite', st => st.delete(k)),
  clear: s => DB.tx(s, 'readwrite', st => st.clear()),
};

/* ---------- state ---------- */
const S = {
  settings: { jamendoId: '', audiusKey: '', requeue: true, wifiOnly: true },
  songs: [],          // own files (without blobs in memory)
  favs: [],
  lists: [],
  offlineKeys: new Set(),
  queue: [],          // array of track objects
  cur: -1,            // index into queue
  shuffle: false,
  repeat: 'off',      // off | all | one
  filter: 'all',
  libTab: 'mine',
};

/* A track: {key,type,id,title,artist,album,art,duration,link,canSave,src,snippet,tags} */
const localTrack = s => ({ key: 'local:' + s.id, type: 'local', id: s.id, title: s.title, artist: s.artist, album: s.album || '',
  art: null, hasArt: !!s.art, duration: s.duration || 0, snippet: s.snippet || '', tags: s.tags || '' });

/* ---------- ID3 tag reader (MP3) ---------- */
async function readTags(file) {
  const out = { title: '', artist: '', album: '', art: null };
  try {
    const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
    if (head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return out;
    const ver = head[3];
    const size = (head[6] & 127) << 21 | (head[7] & 127) << 14 | (head[8] & 127) << 7 | (head[9] & 127);
    if (ver < 3 || size > 20e6) return out;
    const buf = new Uint8Array(await file.slice(10, 10 + size).arrayBuffer());
    const dec = (enc, b) => {
      try {
        if (enc === 0) return new TextDecoder('latin1').decode(b);
        if (enc === 1) return new TextDecoder('utf-16').decode(b);
        if (enc === 2) return new TextDecoder('utf-16be').decode(b);
        return new TextDecoder('utf-8').decode(b);
      } catch { return ''; }
    };
    const clean = s => s.replace(/\0+$/g, '').replace(/\0/g, ' / ').trim();
    let p = 0;
    if (head[5] & 0x40) { // extended header
      const es = ver === 4 ? ((buf[0] & 127) << 21 | (buf[1] & 127) << 14 | (buf[2] & 127) << 7 | (buf[3] & 127)) : (buf[0] << 24 | buf[1] << 16 | buf[2] << 8 | buf[3]) + 4;
      p = es;
    }
    while (p + 10 < buf.length) {
      const id = String.fromCharCode(buf[p], buf[p + 1], buf[p + 2], buf[p + 3]);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const fs = ver === 4 ? ((buf[p + 4] & 127) << 21 | (buf[p + 5] & 127) << 14 | (buf[p + 6] & 127) << 7 | (buf[p + 7] & 127))
                           : (buf[p + 4] << 24 | buf[p + 5] << 16 | buf[p + 6] << 8 | buf[p + 7]) >>> 0;
      const body = buf.subarray(p + 10, p + 10 + fs);
      if (id === 'TIT2') out.title = clean(dec(body[0], body.subarray(1)));
      else if (id === 'TPE1') out.artist = clean(dec(body[0], body.subarray(1)));
      else if (id === 'TALB') out.album = clean(dec(body[0], body.subarray(1)));
      else if (id === 'APIC' && !out.art) {
        const enc = body[0]; let i = 1;
        let mEnd = body.indexOf(0, i); const mime = new TextDecoder('latin1').decode(body.subarray(i, mEnd)) || 'image/jpeg';
        i = mEnd + 2; // skip null + picture type
        if (enc === 1 || enc === 2) { while (i + 1 < body.length && !(body[i] === 0 && body[i + 1] === 0)) i += 2; i += 2; }
        else { while (i < body.length && body[i] !== 0) i++; i++; }
        if (i < body.length) out.art = new Blob([body.slice(i)], { type: mime.includes('/') ? mime : 'image/' + mime.toLowerCase() });
      }
      p += 10 + fs;
    }
  } catch (e) { /* unreadable tags: fall back to file name */ }
  return out;
}

function fromName(name) {
  const base = name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').replace(/^\d+[\s.\-]+/, '').trim();
  const m = base.split(/\s+-\s+/);
  return m.length >= 2 ? { artist: m[0].trim(), title: m.slice(1).join(' - ').trim() } : { artist: '', title: base };
}

function audioDuration(blob) {
  return new Promise(res => {
    const a = new Audio(); const u = URL.createObjectURL(blob);
    const done = d => { URL.revokeObjectURL(u); res(isFinite(d) ? d : 0); };
    a.preload = 'metadata'; a.onloadedmetadata = () => done(a.duration); a.onerror = () => done(0);
    setTimeout(() => done(0), 8000); a.src = u;
  });
}

async function addFiles(files) {
  let n = 0; const total = files.length;
  for (const f of files) {
    toast(`Adding ${++n} of ${total}…`, 60000);
    const tags = await readTags(f), fn = fromName(f.name);
    const s = { id: uid(), title: tags.title || fn.title, artist: tags.artist || fn.artist || 'Unknown artist', album: tags.album,
      tags: '', snippet: '', file: f.name, added: Date.now(), duration: await audioDuration(f), blob: f, art: tags.art };
    try { await DB.put('songs', s); } catch (e) { toast('Phone storage is full. Stopped at ' + (n - 1) + ' songs.'); break; }
    const { blob, art, ...lite } = s; S.songs.push({ ...lite, art: !!art });
  }
  toast(`Added ${n} song${n === 1 ? '' : 's'}.`);
  renderLib(); runSearch(); showStorage();
}

/* object URL caches */
const artURL = new Map();
async function localArt(id) {
  if (artURL.has(id)) return artURL.get(id);
  const s = await DB.get('songs', id); const u = s && s.art ? URL.createObjectURL(s.art) : null;
  artURL.set(id, u); return u;
}

/* ---------- online sources ---------- */
const memCache = new Map();
async function cachedJSON(url, ttl = 864e5) {
  const k = 'c:' + url;
  if (memCache.has(k)) return memCache.get(k);
  try { const c = await DB.get('kv', k); if (c && Date.now() - c.t < ttl) { memCache.set(k, c.v); return c.v; } } catch {}
  const r = await fetch(url); if (!r.ok) throw new Error('HTTP ' + r.status);
  const v = await r.json(); memCache.set(k, v); DB.put('kv', { t: Date.now(), v }, k).catch(() => {});
  return v;
}

const Audius = {
  base: 'https://api.audius.co/v1',
  q(extra = '') { const k = S.settings.audiusKey ? '&api_key=' + encodeURIComponent(S.settings.audiusKey) : ''; return 'app_name=' + APP_NAME + k + extra; },
  async search(q) {
    const j = await cachedJSON(`${this.base}/tracks/search?query=${encodeURIComponent(q)}&${this.q('&limit=20')}`);
    return (j.data || []).filter(t => (t.is_streamable ?? t.isStreamable) !== false).map(t => this.track(t));
  },
  track(t) {
    const art = t.artwork || {};
    const permalink = t.permalink || '';
    return { key: 'audius:' + t.id, type: 'audius', id: String(t.id), title: t.title, artist: (t.user && t.user.name) || '',
      album: '', art: art['480x480'] || art['150x150'] || null, duration: t.duration || 0,
      link: permalink.startsWith('http') ? permalink : 'https://audius.co' + permalink,
      canSave: !!(t.is_downloadable ?? t.isDownloadable),
      src: `${this.base}/tracks/${encodeURIComponent(t.id)}/stream?${this.q()}`, tags: t.genre || '' };
  }
};

const Jamendo = {
  async search(q) {
    const id = S.settings.jamendoId; if (!id) return null;
    const url = `https://api.jamendo.com/v3.0/tracks/?client_id=${encodeURIComponent(id)}&format=json&limit=20&audioformat=mp32&search=${encodeURIComponent(q)}`;
    const j = await cachedJSON(url);
    if (j.headers && j.headers.status === 'failed') throw new Error(j.headers.error_message || 'Jamendo error');
    return (j.results || []).map(t => ({ key: 'jamendo:' + t.id, type: 'jamendo', id: String(t.id), title: t.name, artist: t.artist_name,
      album: t.album_name || '', art: t.image || t.album_image || null, duration: t.duration || 0, link: t.shareurl || 'https://www.jamendo.com',
      canSave: !!t.audiodownload_allowed, src: t.audio, dl: t.audiodownload || t.audio, tags: '' }));
  }
};

/* ---------- local search ---------- */
function lev1(a, b) { // true if edit distance <= 1 (a swap of two letters counts as one)
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) { const d = []; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d.push(i);
    if (d.length === 2 && d[1] === d[0] + 1 && a[d[0]] === b[d[1]] && a[d[1]] === b[d[0]]) return true; }
  let i = 0, j = 0, e = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++e > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return e + (a.length - i) + (b.length - j) <= 1;
}
function localSearch(q, items) {
  const toks = norm(q).split(' ').filter(Boolean); if (!toks.length) return [];
  const out = [];
  for (const t of items) {
    const fields = { title: norm(t.title), artist: norm(t.artist), album: norm(t.album), tags: norm(t.tags), snippet: norm(t.snippet) };
    const words = Object.values(fields).join(' ').split(' ');
    let score = 0, ok = true, hitSnip = false;
    for (const k of toks) {
      let best = 0;
      if (fields.title.includes(k)) best = 5; else if (fields.artist.includes(k)) best = 4;
      else if (fields.album.includes(k) || fields.tags.includes(k)) best = 2;
      else if (fields.snippet.includes(k)) { best = 3; hitSnip = true; }
      else if (k.length >= 4 && words.some(w => lev1(k, w) || (w.length > k.length && lev1(k, w.slice(0, k.length))))) best = 1;
      if (!best) { ok = false; break; }
      score += best;
    }
    if (ok) {
      if (fields.title.startsWith(toks.join(' '))) score += 4;
      if (hitSnip && t.snippet && norm(t.snippet).includes(norm(q))) score += 3;
      out.push({ t, score, why: hitSnip ? '“' + t.snippet + '”' : '' });
    }
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 50);
}

/* ---------- rendering ---------- */
const artStyle = url => url ? ` style="background-image:url('${esc(url)}')"` : '';
const srcBadge = t => t.type === 'local' ? '' : `<i class="badge">${t.type === 'audius' ? 'Audius' : 'Jamendo'}</i> `;
const isFav = key => S.favs.some(f => f.key === key);
const trackReg = new Map(); // key -> track, for buttons

function rowHTML(t, opts = {}) {
  trackReg.set(t.key, t);
  const off = S.offlineKeys.has(t.key) ? '<i class="badge">saved</i> ' : '';
  const art = t.type === 'local' ? (t.hasArt ? `<div class="art" data-lart="${esc(t.id)}">♪</div>` : '<div class="art">♪</div>') : `<div class="art"${artStyle(t.art)}>${t.art ? '' : '♪'}</div>`;
  const acts = opts.acts || `<button class="play" data-a="play" aria-label="Play now">▶</button><button data-a="queue" aria-label="Add to queue">+</button><button data-a="more" aria-label="More">⋯</button>`;
  return `<div class="row${opts.cur ? ' cur' : ''}" data-k="${esc(t.key)}"${opts.idx !== undefined ? ` data-i="${opts.idx}"` : ''}>${art}
    <div class="meta"><b>${esc(t.title)}</b><span>${srcBadge(t)}${off}${esc(t.artist)}${t.duration ? ' · ' + fmt(t.duration) : ''}</span>${opts.why ? `<em>${esc(opts.why)}</em>` : ''}</div>
    <div class="acts">${acts}</div></div>`;
}
async function fillArt(root) {
  for (const el of root.querySelectorAll('[data-lart]')) {
    const u = await localArt(el.dataset.lart);
    if (u) { el.style.backgroundImage = `url('${u}')`; el.textContent = ''; }
  }
}

let searchSeq = 0, searchTimer;
function runSearch() {
  const q = $('q').value.trim(); const box = $('results');
  clearTimeout(searchTimer);
  if (!q) { box.innerHTML = '<div class="empty">Search your own music, Audius and Jamendo at once.<br><br>Add your songs in <b>Library</b>.</div>'; return; }
  const seq = ++searchSeq;
  const groups = { local: null, audius: null, jamendo: null };
  const localItems = [...S.songs.map(localTrack), ...S.favs];
  groups.local = localSearch(q, localItems);
  const draw = () => {
    if (seq !== searchSeq) return;
    const f = S.filter; let h = '';
    const sec = (name, key, body) => { if (f === 'all' || f === key) h += `<div class="grp"><span>${name}</span></div>` + body; };
    sec('My music & favourites', 'local', groups.local.length ? groups.local.map(r => rowHTML(r.t, { why: r.why })).join('') : '<div class="empty">Nothing in your library matches.</div>');
    const online = (g, label) => g === null ? '<div class="empty">Searching…</div>' : g.error ? `<div class="empty">${esc(g.error)}</div>` : g.length ? g.map(t => rowHTML(t)).join('') : `<div class="empty">No ${label} songs found.</div>`;
    sec('Audius', 'audius', online(groups.audius, 'Audius'));
    sec('Jamendo', 'jamendo', online(groups.jamendo, 'Jamendo'));
    box.innerHTML = h; fillArt(box);
  };
  draw();
  searchTimer = setTimeout(() => {
    if (!navigator.onLine) { groups.audius = groups.jamendo = { error: 'You’re offline. Only your own music and saved songs can play.' }; draw(); return; }
    Audius.search(q).then(r => { groups.audius = r; }).catch(e => { groups.audius = { error: 'Audius didn’t answer (' + e.message + '). Try again in a moment.' }; }).finally(draw);
    Jamendo.search(q).then(r => { groups.jamendo = r === null ? { error: 'Add your Jamendo client ID in Settings to search Jamendo.' } : r; })
      .catch(e => { groups.jamendo = { error: 'Jamendo didn’t answer (' + e.message + '). Check your client ID in Settings.' }; }).finally(draw);
  }, 400);
}

function renderQueue() {
  const el = $('queueList');
  if (!S.queue.length) { el.innerHTML = '<div class="empty">The queue is empty. Tap <b>+</b> on any song to add it.</div>'; return; }
  el.innerHTML = S.queue.map((t, i) => rowHTML(t, { idx: i, cur: i === S.cur,
    acts: `<button data-q="up" aria-label="Move up">↑</button><button data-q="down" aria-label="Move down">↓</button><button data-q="rm" aria-label="Remove">✕</button>` })).join('');
  fillArt(el);
}

function renderLists() {
  const el = $('plList');
  if (!S.lists.length) { el.innerHTML = '<div class="empty">No playlists yet. Make one with <b>+ New</b>, or save your queue.</div>'; return; }
  el.innerHTML = S.lists.map(p => `<div class="row" data-pl="${esc(p.id)}"><div class="art">☰</div><div class="meta"><b>${esc(p.name)}</b><span>${p.items.length} song${p.items.length === 1 ? '' : 's'}</span></div>
    <div class="acts"><button class="play" data-p="play" aria-label="Play playlist">▶</button><button data-p="open">Open</button></div></div>`).join('');
}

function renderLib() {
  const el = $('libList');
  if (S.libTab === 'mine') {
    if (!S.songs.length) { el.innerHTML = '<div class="empty">No songs yet. Tap <b>+ Add music</b> and pick songs from your phone.</div>'; return; }
    const list = [...S.songs].sort((a, b) => (a.artist + a.title).localeCompare(b.artist + b.title));
    el.innerHTML = `<div class="grp"><span>${list.length} song${list.length === 1 ? '' : 's'}</span><button class="chip" id="playAllMine">▶ Play all</button></div>` + list.map(s => rowHTML(localTrack(s))).join('');
  } else {
    if (!S.favs.length) { el.innerHTML = '<div class="empty">Tap ⋯ then ♥ on any Audius or Jamendo song to keep it here.</div>'; return; }
    el.innerHTML = S.favs.map(t => rowHTML(t)).join('');
  }
  fillArt(el);
}

/* ---------- player ---------- */
const au = $('au');
let curURL = null;

async function resolveSrc(t) {
  if (t.type === 'local') { const s = await DB.get('songs', t.id); if (!s) throw new Error('This song was removed from your library.'); return URL.createObjectURL(s.blob); }
  if (S.offlineKeys.has(t.key)) { const b = await DB.get('offline', t.key); if (b) return URL.createObjectURL(b); }
  if (!navigator.onLine) throw new Error('Offline: this song needs internet.');
  if (t.type === 'audius') return Audius.track({ id: t.id, title: t.title, user: { name: t.artist }, permalink: '', duration: t.duration }).src;
  return t.src;
}

async function playIndex(i, autoplay = true) {
  if (i < 0 || i >= S.queue.length) return;
  S.cur = i; const t = S.queue[i];
  if (curURL) { URL.revokeObjectURL(curURL); curURL = null; }
  try {
    const src = await resolveSrc(t);
    if (src.startsWith('blob:')) curURL = src;
    au.src = src;
    if (autoplay) await au.play().catch(e => { if (e.name !== 'AbortError') throw e; });
  } catch (e) {
    toast(`Can’t play “${t.title}”: ${e.message} Skipping.`);
    saveQueue(); updateNow();
    if (i + 1 < S.queue.length) return playIndex(i + 1, autoplay);
    return;
  }
  saveQueue(); updateNow(); renderQueue();
}

function playNow(t) {
  const playing = S.cur >= 0 && S.queue[S.cur] && !au.paused;
  if (S.cur < 0) { S.queue.push(t); return playIndex(S.queue.length - 1); }
  const at = S.cur + 1;
  S.queue.splice(at, 0, t);
  if (S.settings.requeue && playing) {
    const old = S.queue[S.cur];
    S.queue.splice(at + 1, 0, { ...old, resumeAt: au.currentTime });
  }
  playIndex(at);
}
function addQueue(t, next = false) {
  if (next && S.cur >= 0) S.queue.splice(S.cur + 1, 0, t); else S.queue.push(t);
  saveQueue(); renderQueue();
  toast(next ? `Playing next: ${t.title}` : `Added to queue: ${t.title}`);
  if (S.cur < 0) playIndex(S.queue.length - 1);
}
function next(auto = false) {
  if (!S.queue.length) return;
  if (auto && S.repeat === 'one') { au.currentTime = 0; au.play(); return; }
  let i;
  if (S.shuffle && S.queue.length > 1) { do i = Math.floor(Math.random() * S.queue.length); while (i === S.cur); }
  else i = S.cur + 1;
  if (i >= S.queue.length) { if (S.repeat === 'all') i = 0; else { au.pause(); return; } }
  playIndex(i);
}
function prev() {
  if (au.currentTime > 4 || S.cur <= 0) { au.currentTime = 0; return; }
  playIndex(S.cur - 1);
}

au.addEventListener('loadedmetadata', () => {
  const t = S.queue[S.cur];
  if (t && t.resumeAt) { au.currentTime = t.resumeAt; delete t.resumeAt; }
});
au.addEventListener('ended', () => next(true));
au.addEventListener('play', updatePlayBtns);
au.addEventListener('pause', () => { updatePlayBtns(); saveQueue(); });
au.addEventListener('error', () => {
  const t = S.queue[S.cur]; if (!t || !au.src) return;
  toast(`Couldn’t load “${t.title}”. Skipping.`); setTimeout(() => next(), 600);
});
let lastPosSave = 0;
au.addEventListener('timeupdate', () => {
  const d = au.duration || 0, c = au.currentTime;
  $('prog').firstElementChild.style.width = d ? (c / d * 100) + '%' : '0';
  if (!seeking) $('seek').value = d ? Math.round(c / d * 1000) : 0;
  $('tCur').textContent = fmt(c); $('tDur').textContent = fmt(d);
  if (Date.now() - lastPosSave > 5000) { lastPosSave = Date.now(); saveQueue(); }
  if ('mediaSession' in navigator && d && isFinite(d)) { try { navigator.mediaSession.setPositionState({ duration: d, position: Math.min(c, d), playbackRate: 1 }); } catch {} }
});
let seeking = false;
$('seek').addEventListener('input', () => { seeking = true; const d = au.duration || 0; $('tCur').textContent = fmt($('seek').value / 1000 * d); });
$('seek').addEventListener('change', () => { const d = au.duration || 0; if (d) au.currentTime = $('seek').value / 1000 * d; seeking = false; });

function togglePlay() {
  if (!au.src) { if (S.queue.length) playIndex(Math.max(0, S.cur)); return; }
  if (au.paused) au.play().catch(e => toast('Couldn’t start playback: ' + e.message)); else au.pause();
}
function updatePlayBtns() { const s = au.paused ? '▶' : '❚❚'; $('play').textContent = s; $('miniPlay').textContent = s; }

async function updateNow() {
  const t = S.queue[S.cur];
  $('mini').classList.toggle('on', !!t);
  if (!t) return;
  let art = t.type === 'local' ? (t.hasArt ? await localArt(t.id) : null) : t.art;
  $('miniTitle').textContent = t.title; $('miniArtist').textContent = t.artist;
  $('npTitle').textContent = t.title; $('npArtist').textContent = t.artist + (t.album ? ' · ' + t.album : '');
  for (const el of [$('miniArt'), $('npArt')]) { el.style.backgroundImage = art ? `url('${art}')` : ''; el.textContent = art ? '' : '♪'; }
  $('npSrc').innerHTML = t.type === 'local' ? '<span class="dim">My music</span>' : `<a href="${esc(t.link)}" target="_blank" rel="noopener">On ${t.type === 'audius' ? 'Audius' : 'Jamendo'} ↗</a>`;
  $('npSnip').textContent = t.snippet ? '“' + t.snippet + '”' : '';
  document.title = t.title + ' · Jukebox';
  if ('mediaSession' in navigator) {
    let artwork = [];
    if (art) artwork = [{ src: art, sizes: '480x480', type: 'image/jpeg' }];
    navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.album || (t.type === 'local' ? 'My music' : t.type), artwork });
  }
}
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  const h = (a, f) => { try { ms.setActionHandler(a, f); } catch {} };
  h('play', () => au.play()); h('pause', () => au.pause());
  h('nexttrack', () => next()); h('previoustrack', () => prev());
  h('seekto', d => { if (d.seekTime != null) au.currentTime = d.seekTime; });
  h('seekbackward', d => { au.currentTime = Math.max(0, au.currentTime - (d.seekOffset || 10)); });
  h('seekforward', d => { au.currentTime = Math.min(au.duration || 0, au.currentTime + (d.seekOffset || 10)); });
}

const slim = t => { const { src, dl, ...r } = t; return t.type === 'jamendo' ? { ...r, src, dl } : r; };
function saveQueue() {
  DB.put('kv', { q: S.queue.map(slim), cur: S.cur, pos: au.currentTime || 0, shuffle: S.shuffle, repeat: S.repeat }, 'queue').catch(() => {});
}

/* ---------- offline saving of online songs ---------- */
async function saveOffline(t) {
  if (!t.canSave) { toast('The artist hasn’t allowed downloads of this song, so it can only stream.'); return; }
  if (S.settings.wifiOnly && navigator.connection && navigator.connection.type && !['wifi', 'ethernet'].includes(navigator.connection.type)) {
    toast('You’re on mobile data. Connect to Wi-Fi, or turn off “Wi-Fi only” in Settings.'); return;
  }
  toast('Saving “' + t.title + '” for offline…', 60000);
  try {
    const url = t.type === 'jamendo' ? (t.dl || t.src) : `${Audius.base}/tracks/${encodeURIComponent(t.id)}/download?${Audius.q()}`;
    const r = await fetch(url); if (!r.ok) throw new Error('HTTP ' + r.status);
    const b = await r.blob();
    await DB.put('offline', b, t.key); S.offlineKeys.add(t.key);
    if (!isFav(t.key)) await toggleFav(t, true);
    toast('Saved for offline: ' + t.title); showStorage(); refreshViews();
  } catch (e) { toast('Couldn’t save this song (' + e.message + '). It will still stream online.'); }
}
async function removeOffline(t) { await DB.del('offline', t.key); S.offlineKeys.delete(t.key); toast('Removed saved copy.'); showStorage(); refreshViews(); }

/* ---------- favourites & playlists ---------- */
async function toggleFav(t, quiet) {
  if (isFav(t.key)) { S.favs = S.favs.filter(f => f.key !== t.key); await DB.del('favs', t.key); if (!quiet) toast('Removed from favourites.'); }
  else { const f = slim({ ...t }); delete f.resumeAt; S.favs.push(f); await DB.put('favs', f); if (!quiet) toast('♥ Added to favourites.'); }
  refreshViews();
}
async function saveList(p) { await DB.put('lists', p); const i = S.lists.findIndex(x => x.id === p.id); if (i < 0) S.lists.push(p); else S.lists[i] = p; renderLists(); }

/* ---------- dialogs ---------- */
function openDlg(html) { $('dlgBox').innerHTML = html; $('dlg').classList.add('on'); }
function closeDlg() { $('dlg').classList.remove('on'); $('dlgBox').innerHTML = ''; }
$('dlg').addEventListener('click', e => { if (e.target.id === 'dlg') closeDlg(); });

function askText(title, value, okLabel) {
  return new Promise(res => {
    openDlg(`<h2>${esc(title)}</h2><input type="text" id="dlgIn" value="${esc(value || '')}"><div class="btns"><button class="pri" id="dlgOk">${esc(okLabel || 'OK')}</button><button id="dlgNo">Cancel</button></div>`);
    const i = $('dlgIn'); setTimeout(() => i.focus(), 50);
    const done = v => { closeDlg(); res(v); };
    $('dlgOk').onclick = () => done(i.value.trim()); $('dlgNo').onclick = () => done(null);
    i.onkeydown = e => { if (e.key === 'Enter') done(i.value.trim()); };
  });
}
function confirmDlg(msg, okLabel) {
  return new Promise(res => {
    openDlg(`<h2>${esc(msg)}</h2><div class="btns"><button class="pri" id="dlgOk">${esc(okLabel)}</button><button id="dlgNo">Cancel</button></div>`);
    $('dlgOk').onclick = () => { closeDlg(); res(true); }; $('dlgNo').onclick = () => { closeDlg(); res(false); };
  });
}

function trackMenu(t, ctx = {}) {
  const fav = isFav(t.key), off = S.offlineKeys.has(t.key);
  const items = [
    ['play', '▶ Play now'], ['next', '⤴ Play next'], ['queue', '+ Add to queue'], ['addpl', '☰ Add to playlist…'],
    t.type !== 'local' ? ['fav', fav ? '♡ Remove from favourites' : '♥ Add to favourites'] : null,
    t.type !== 'local' ? (off ? ['unsave', '✕ Remove offline copy'] : ['save', '⬇ Save for offline']) : null,
    t.type === 'local' || fav ? ['edit', '✎ Edit details & lyric line'] : null,
    t.type === 'local' ? ['delete', '🗑 Remove from library'] : null,
    t.link ? ['link', `↗ Open on ${t.type === 'audius' ? 'Audius' : 'Jamendo'}`] : null,
    ctx.plId ? ['plrm', '✕ Remove from this playlist'] : null,
  ].filter(Boolean);
  openDlg(`<h2>${esc(t.title)}</h2><p class="dim" style="margin-top:-4px">${esc(t.artist)}</p><div class="menu">${items.map(([k, l]) =>
    k === 'link' ? `<a href="${esc(t.link)}" target="_blank" rel="noopener"><button>${esc(l)}</button></a>` : `<button data-m="${k}">${esc(l)}</button>`).join('')}</div>`);
  $('dlgBox').onclick = async e => {
    const b = e.target.closest('[data-m]'); if (!b) { if (e.target.closest('a')) closeDlg(); return; }
    const m = b.dataset.m; closeDlg();
    if (m === 'play') playNow({ ...t });
    else if (m === 'next') addQueue({ ...t }, true);
    else if (m === 'queue') addQueue({ ...t });
    else if (m === 'addpl') pickPlaylist([t]);
    else if (m === 'fav') toggleFav(t);
    else if (m === 'save') saveOffline(t);
    else if (m === 'unsave') removeOffline(t);
    else if (m === 'edit') editTrack(t);
    else if (m === 'delete') {
      if (await confirmDlg(`Remove “${t.title}” from your library? The file on your phone is not touched.`, 'Remove')) {
        await DB.del('songs', t.id); S.songs = S.songs.filter(s => s.id !== t.id); toast('Removed.'); refreshViews(); showStorage();
      }
    } else if (m === 'plrm') {
      const p = S.lists.find(x => x.id === ctx.plId); p.items.splice(ctx.idx, 1); await saveList(p); openList(p.id);
    }
  };
}

function pickPlaylist(tracks) {
  openDlg(`<h2>Add to playlist</h2><div class="menu"><button data-n="1">+ New playlist…</button>${S.lists.map(p => `<button data-id="${esc(p.id)}">${esc(p.name)}</button>`).join('')}</div>`);
  $('dlgBox').onclick = async e => {
    const b = e.target.closest('button'); if (!b) return;
    let p;
    if (b.dataset.n) { closeDlg(); const name = await askText('New playlist name', '', 'Create'); if (!name) return; p = { id: uid(), name, items: [] }; }
    else { p = S.lists.find(x => x.id === b.dataset.id); closeDlg(); }
    p.items.push(...tracks.map(t => { const s = slim({ ...t }); delete s.resumeAt; return s; }));
    await saveList(p); toast(`Added to “${p.name}”.`);
  };
}

async function editTrack(t) {
  const isLocal = t.type === 'local';
  const rec = isLocal ? S.songs.find(s => s.id === t.id) : S.favs.find(f => f.key === t.key);
  if (!rec) return;
  openDlg(`<h2>Edit song</h2>
    ${isLocal ? `<div class="field"><label for="eT">Title</label><input type="text" id="eT" value="${esc(rec.title)}"></div>
    <div class="field"><label for="eA">Singer</label><input type="text" id="eA" value="${esc(rec.artist)}"></div>
    <div class="field"><label for="eAl">Album</label><input type="text" id="eAl" value="${esc(rec.album || '')}"></div>` : ''}
    <div class="field"><label for="eS">A lyric line you remember (for searching)</label><textarea id="eS" rows="2">${esc(rec.snippet || '')}</textarea></div>
    <div class="field"><label for="eG">Tags (e.g. malay, 90s, road)</label><input type="text" id="eG" value="${esc(rec.tags || '')}"></div>
    <div class="btns"><button class="pri" id="eOk">Save</button><button id="eNo">Cancel</button></div>`);
  $('eNo').onclick = closeDlg;
  $('eOk').onclick = async () => {
    if (isLocal) { rec.title = $('eT').value.trim() || rec.title; rec.artist = $('eA').value.trim() || rec.artist; rec.album = $('eAl').value.trim(); }
    rec.snippet = $('eS').value.trim(); rec.tags = $('eG').value.trim();
    if (isLocal) { const full = await DB.get('songs', rec.id); Object.assign(full, { title: rec.title, artist: rec.artist, album: rec.album, snippet: rec.snippet, tags: rec.tags }); await DB.put('songs', full); }
    else await DB.put('favs', rec);
    for (const q of S.queue) if (q.key === t.key) Object.assign(q, { title: rec.title, artist: rec.artist, album: rec.album, snippet: rec.snippet, tags: rec.tags });
    closeDlg(); toast('Saved.'); refreshViews(); updateNow();
  };
}

function openList(id) {
  const p = S.lists.find(x => x.id === id); if (!p) return;
  openDlg(`<h2>${esc(p.name)}</h2><div class="btns" style="margin-bottom:12px"><button class="pri" data-pa="play">▶ Play</button><button data-pa="queue">+ Queue all</button><button data-pa="shuffle">⤮ Shuffle</button><button data-pa="rename">Rename</button><button data-pa="del">Delete</button></div>
    <div id="plItems">${p.items.length ? p.items.map((t, i) => rowHTML(t, { idx: i, acts: `<button data-pi="up" aria-label="Move up">↑</button><button data-pi="down" aria-label="Move down">↓</button><button data-pi="more" aria-label="More">⋯</button>` })).join('') : '<div class="empty">Empty. Add songs from Search with ⋯ → Add to playlist.</div>'}</div>`);
  fillArt($('dlgBox'));
  $('dlgBox').onclick = async e => {
    const a = e.target.closest('[data-pa]');
    if (a) {
      const k = a.dataset.pa;
      if (k === 'play' || k === 'shuffle') { closeDlg(); loadTracks(p.items, k === 'shuffle'); }
      else if (k === 'queue') { closeDlg(); p.items.forEach(t => S.queue.push({ ...t })); saveQueue(); renderQueue(); toast(`Queued ${p.items.length} songs.`); if (S.cur < 0 && S.queue.length) playIndex(0); }
      else if (k === 'rename') { const n = await askText('Rename playlist', p.name, 'Save'); if (n) { p.name = n; await saveList(p); } openList(p.id); }
      else if (k === 'del') { if (await confirmDlg(`Delete playlist “${p.name}”? The songs stay in your library.`, 'Delete')) { await DB.del('lists', p.id); S.lists = S.lists.filter(x => x.id !== p.id); renderLists(); } }
      return;
    }
    const b = e.target.closest('[data-pi]'); if (!b) return;
    const i = +b.closest('.row').dataset.i;
    if (b.dataset.pi === 'more') { trackMenu(p.items[i], { plId: p.id, idx: i }); return; }
    const j = b.dataset.pi === 'up' ? i - 1 : i + 1; if (j < 0 || j >= p.items.length) return;
    [p.items[i], p.items[j]] = [p.items[j], p.items[i]]; await saveList(p); openList(p.id);
  };
}

function loadTracks(list, shuffle) {
  const items = list.map(t => ({ ...t }));
  if (shuffle) for (let i = items.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [items[i], items[j]] = [items[j], items[i]]; }
  S.queue = items; S.cur = -1; renderQueue();
  if (items.length) playIndex(0);
}

/* ---------- events ---------- */
function rowAction(e, scopeList) {
  const b = e.target.closest('[data-a]'); const row = e.target.closest('.row[data-k]');
  if (!row) return;
  const t = trackReg.get(row.dataset.k); if (!t) return;
  if (!b) return;
  const a = b.dataset.a;
  if (a === 'play') playNow({ ...t });
  else if (a === 'queue') addQueue({ ...t });
  else if (a === 'more') trackMenu(t);
}
$('results').addEventListener('click', rowAction);
$('libList').addEventListener('click', e => {
  if (e.target.id === 'playAllMine') { loadTracks(S.songs.map(localTrack)); return; }
  rowAction(e);
});
$('queueList').addEventListener('click', e => {
  const b = e.target.closest('[data-q]'); const row = e.target.closest('.row'); if (!row) return;
  const i = +row.dataset.i;
  if (!b) { playIndex(i); return; }
  const k = b.dataset.q;
  if (k === 'rm') {
    S.queue.splice(i, 1);
    if (i === S.cur) { au.pause(); au.removeAttribute('src'); au.load(); if (S.queue.length) playIndex(Math.min(i, S.queue.length - 1)); else S.cur = -1; }
    else if (i < S.cur) S.cur--;
  } else {
    const j = k === 'up' ? i - 1 : i + 1; if (j < 0 || j >= S.queue.length) return;
    [S.queue[i], S.queue[j]] = [S.queue[j], S.queue[i]];
    if (S.cur === i) S.cur = j; else if (S.cur === j) S.cur = i;
  }
  saveQueue(); renderQueue(); updateNow();
});
$('qClear').onclick = async () => {
  if (!S.queue.length) return;
  if (await confirmDlg('Clear the whole queue?', 'Clear')) { au.pause(); au.removeAttribute('src'); au.load(); S.queue = []; S.cur = -1; saveQueue(); renderQueue(); updateNow(); }
};
$('qSave').onclick = async () => {
  if (!S.queue.length) { toast('The queue is empty.'); return; }
  const name = await askText('Name this playlist', 'My playlist', 'Save'); if (!name) return;
  await saveList({ id: uid(), name, items: S.queue.map(t => { const s = slim({ ...t }); delete s.resumeAt; return s; }) });
  toast(`Saved “${name}”.`);
};
$('plNew').onclick = async () => { const name = await askText('New playlist name', '', 'Create'); if (name) { await saveList({ id: uid(), name, items: [] }); } };
$('plList').addEventListener('click', e => {
  const row = e.target.closest('[data-pl]'); if (!row) return;
  const b = e.target.closest('[data-p]'); const p = S.lists.find(x => x.id === row.dataset.pl);
  if (b && b.dataset.p === 'play') { if (!p.items.length) toast('This playlist is empty.'); else loadTracks(p.items); }
  else openList(p.id);
});

$('q').addEventListener('input', runSearch);
$('chips').addEventListener('click', e => {
  const b = e.target.closest('[data-f]'); if (!b) return;
  S.filter = b.dataset.f; for (const c of $('chips').children) c.classList.toggle('on', c === b); runSearch();
});
$('libChips').addEventListener('click', e => {
  const b = e.target.closest('[data-l]'); if (!b) return;
  S.libTab = b.dataset.l; for (const c of $('libChips').children) c.classList.toggle('on', c === b); renderLib();
});
$('addMusic').onclick = () => $('fileIn').click();
$('fileIn').onchange = e => { const f = [...e.target.files]; e.target.value = ''; if (f.length) addFiles(f); };

document.querySelector('nav').addEventListener('click', e => {
  const b = e.target.closest('[data-v]'); if (!b) return; showView(b.dataset.v);
});
function showView(v) {
  for (const b of document.querySelectorAll('nav [data-v]')) b.classList.toggle('on', b.dataset.v === v);
  for (const s of document.querySelectorAll('.view')) s.classList.toggle('on', s.id === 'v-' + v);
  if (v === 'queue') renderQueue(); if (v === 'lists') renderLists(); if (v === 'lib') renderLib(); if (v === 'set') showStorage();
  document.querySelector('main').scrollTop = 0;
}
function refreshViews() { renderLib(); renderQueue(); renderLists(); if ($('q').value.trim()) runSearch(); }

$('miniPlay').onclick = togglePlay; $('play').onclick = togglePlay;
$('miniNext').onclick = () => next(); $('next').onclick = () => next(); $('prev').onclick = prev;
$('miniMeta').onclick = $('miniArt').onclick = () => $('np').classList.add('on');
$('npClose').onclick = () => $('np').classList.remove('on');
$('npMore').onclick = () => { const t = S.queue[S.cur]; if (t) trackMenu(t); };
$('shuf').onclick = () => { S.shuffle = !S.shuffle; $('shuf').classList.toggle('on', S.shuffle); toast(S.shuffle ? 'Shuffle on' : 'Shuffle off'); saveQueue(); };
$('rep').onclick = () => {
  S.repeat = { off: 'all', all: 'one', one: 'off' }[S.repeat];
  $('rep').classList.toggle('on', S.repeat !== 'off'); $('rep').textContent = S.repeat === 'one' ? '↻1' : '↻';
  toast({ off: 'Repeat off', all: 'Repeat all', one: 'Repeat this song' }[S.repeat]); saveQueue();
};

/* settings */
async function saveSettings() { await DB.put('kv', S.settings, 'settings'); }
$('saveKeys').onclick = async () => {
  S.settings.jamendoId = $('jamId').value.trim(); S.settings.audiusKey = $('audKey').value.trim();
  memCache.clear(); await saveSettings(); toast('Saved.'); if ($('q').value.trim()) runSearch();
};
$('optRequeue').onchange = e => { S.settings.requeue = e.target.checked; saveSettings(); };
$('optWifi').onchange = e => { S.settings.wifiOnly = e.target.checked; saveSettings(); };
$('clearSaved').onclick = async () => {
  if (!S.offlineKeys.size) { toast('No saved online songs.'); return; }
  if (await confirmDlg(`Delete ${S.offlineKeys.size} saved online song(s) from this phone? They can still stream.`, 'Delete')) {
    await DB.clear('offline'); S.offlineKeys.clear(); showStorage(); refreshViews(); toast('Cleared.');
  }
};
async function showStorage() {
  let h = `${S.songs.length} of your own songs · ${S.favs.length} favourites · ${S.offlineKeys.size} saved online songs · ${S.lists.length} playlists`;
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const { usage, quota } = await navigator.storage.estimate();
      const mb = x => (x / 1048576).toFixed(0) + ' MB';
      h += `<div class="bar"><i style="width:${Math.min(100, usage / quota * 100).toFixed(1)}%"></i></div>${mb(usage)} used of about ${mb(quota)} available to this app`;
    }
  } catch {}
  $('storeInfo').innerHTML = h;
}

/* backup */
$('exportBtn').onclick = () => {
  const data = { app: 'jukebox', v: 1, at: new Date().toISOString(), settings: S.settings,
    songs: S.songs.map(({ art, ...s }) => s), favs: S.favs, lists: S.lists };
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  const d = new Date(); a.download = `jukebox-backup-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.json`;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};
$('importBtn').onclick = () => $('importIn').click();
$('importIn').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const d = JSON.parse(await f.text()); if (d.app !== 'jukebox') throw new Error('not a jukebox backup');
    if (d.settings) { Object.assign(S.settings, d.settings); await saveSettings(); loadSettingsUI(); }
    for (const fv of d.favs || []) { await DB.put('favs', fv); if (!isFav(fv.key)) S.favs.push(fv); }
    for (const p of d.lists || []) await saveList(p);
    // own songs: restore details onto songs already added with the same file name
    let matched = 0;
    for (const s of d.songs || []) {
      const mine = S.songs.find(x => x.file === s.file);
      if (mine) { const full = await DB.get('songs', mine.id); Object.assign(full, { title: s.title, artist: s.artist, album: s.album, snippet: s.snippet, tags: s.tags }); await DB.put('songs', full); Object.assign(mine, { title: s.title, artist: s.artist, album: s.album, snippet: s.snippet, tags: s.tags }); matched++; }
    }
    toast(`Backup restored. ${matched} of your own songs matched${(d.songs || []).length > matched ? '; re-add the rest from Library' : ''}.`, 5000);
    refreshViews();
  } catch (err) { toast('Couldn’t read that file: ' + err.message); }
};

function loadSettingsUI() {
  $('jamId').value = S.settings.jamendoId || ''; $('audKey').value = S.settings.audiusKey || '';
  $('optRequeue').checked = !!S.settings.requeue; $('optWifi').checked = !!S.settings.wifiOnly;
}

/* ---------- start ---------- */
async function start() {
  try { await DB.open(); } catch (e) { toast('This browser blocked storage, so nothing will be remembered.', 6000); return; }
  try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch {}
  const st = await DB.get('kv', 'settings'); if (st) Object.assign(S.settings, st);
  loadSettingsUI();
  const songs = await DB.all('songs');
  S.songs = songs.map(({ blob, art, ...s }) => ({ ...s, art: !!art }));
  S.favs = await DB.all('favs');
  S.lists = await DB.all('lists');
  S.offlineKeys = new Set(await DB.keys('offline'));
  const q = await DB.get('kv', 'queue');
  if (q && q.q) {
    S.queue = q.q; S.cur = Math.min(q.cur ?? -1, S.queue.length - 1); S.shuffle = !!q.shuffle; S.repeat = q.repeat || 'off';
    $('shuf').classList.toggle('on', S.shuffle); $('rep').classList.toggle('on', S.repeat !== 'off'); $('rep').textContent = S.repeat === 'one' ? '↻1' : '↻';
    if (S.cur >= 0) {
      const t = S.queue[S.cur]; if (q.pos) t.resumeAt = q.pos;
      try { const src = await resolveSrc(t); if (src.startsWith('blob:')) curURL = src; au.src = src; } catch {}
    }
  }
  updateNow(); updatePlayBtns(); renderLib(); renderLists(); renderQueue();
  addEventListener('online', () => { if ($('q').value.trim()) runSearch(); });
  addEventListener('offline', () => toast('You’re offline. Your own music and saved songs still play.'));
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}
start();
}
