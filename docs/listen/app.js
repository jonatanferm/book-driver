/*
 * Book Driver web player.
 *
 * Reads the library (library.json, cover-<id>.img) and listening progress (progress.json)
 * that the Android app keeps in the user's hidden Drive app folder, plays books through
 * sw.js (which adds the Drive auth to the audio element's Range requests), and writes
 * progress back the same way the app does: newest change per book wins.
 *
 * No server: Google sign-in in the browser, Drive straight from the page.
 */
'use strict';

const BD = (() => {
  const CLIENT_ID = '1007063070283-jcrvnps2mf5inu5gd5bd5fktnm86fh8f.apps.googleusercontent.com';
  // The audiobooks folder needs drive.readonly, a restricted scope that's waiting on Google's
  // verification. Until then it's off, and books are added by picking files (drive.file).
  const FOLDER_SYNC = false;
  const SCOPES = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata' +
    (FOLDER_SYNC ? ' https://www.googleapis.com/auth/drive.readonly' : '');
  // Google Picker for "Add books": a browser API key (restricted to this site and the Picker
  // API, so it's fine in public code) and the Cloud project number, which makes picked files
  // available to Book Driver, the app included.
  const PICKER_API_KEY = 'AIzaSyBOQpSIiVjdilcQ-BNUGTPvXVMeVnpnois';
  const PROJECT_NUMBER = '1007063070283';
  const API = 'https://www.googleapis.com/drive/v3';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
  const SAVE_EVERY_MS = 30_000;
  const SPEEDS = [0.8, 1.0, 1.2, 1.5, 1.8, 2.0];
  const SLEEPS = [[15, '15 min'], [30, '30 min'], [45, '45 min'], [60, '1 hour'], ['chapter', 'End of chapter'], [0, 'Off']];
  const PALETTE = ['#C2410C', '#2F5D8A', '#6B3FA0', '#2E7D5B', '#7A2E3A', '#8A6A12', '#1F6F7A'];

  const $ = (id) => document.getElementById(id);
  const audio = $('audio');
  const store = {
    get(k, d) { try { const v = localStorage.getItem('bd.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('bd.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
    del(k) { try { localStorage.removeItem('bd.' + k); } catch { /* ignore */ } },
  };

  // ---- state -------------------------------------------------------------------------
  let token = null, tokenExp = 0, tokenAt = 0, tokenClient = null, pendingToken = null;
  let canReadDrive = false; // granted "see your Drive files" (for the audiobooks folder)
  let unsynced = false;     // progress we couldn't write to Drive yet (session expired)
  let lastPullAt = 0;
  const knownAt = {};       // bookId -> updatedAt of the progress the loaded position reflects
  let recorded = null;      // {bookId, track, pos}: where this tab last loaded, saved or followed
  let email = store.get('email', null);
  let books = [];           // ready books from library.json
  let progress = {};        // bookId -> {trackIndex, positionMs, updatedAt, lastPlayedAt, finished}
  let files = {};           // appData file name -> id
  const covers = {};        // bookId -> Promise<objectURL|null>
  let cur = null;           // { book, track }
  let pendingSeek = null;   // seconds to seek to once the track's metadata is in
  let speed = store.get('speed', 1.0);
  let filter = 'all';
  let sleep = { mode: 'off', remaining: 0, chapterEnd: 0 };
  let pausedAt = 0, lastSaved = 0, lastTick = 0, dragging = false, view = 'welcome';
  let retryTimer = null, retries = 0, retryWindow = 0;
  function cancelRetry() { if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } }

  // ---- helpers -----------------------------------------------------------------------
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  function clock(ms) {
    const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`;
  }
  function duration(ms) {
    if (ms <= 0) return '—';
    const min = Math.floor(ms / 60000), h = Math.floor(min / 60);
    return h ? `${h}h ${min % 60}m` : `${min % 60}m`;
  }
  const prettyTrackName = (name, i) =>
    name.replace(/\.[A-Za-z0-9]{2,4}$/, '').replace(/^\s*\d+[\s._-]*/, '').trim() || `Part ${i + 1}`;
  function toast(msg, ms = 3500) {
    const t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toast.timer); toast.timer = setTimeout(() => { t.hidden = true; }, ms);
  }
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  async function mapPool(items, concurrency, fn) {
    const out = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
    });
    await Promise.all(workers);
    return out;
  }

  // ---- book maths (mirrors the app's Book model, cached per book object) -------------
  const metricsCache = new WeakMap();
  function metricsOf(b) {
    let m = metricsCache.get(b);
    if (m) return m;
    const offsets = new Array(b.tracks.length + 1);
    let sum = 0;
    for (let i = 0; i < b.tracks.length; i++) { offsets[i] = sum; sum += b.tracks[i].durationMs || 0; }
    offsets[b.tracks.length] = sum;
    const chs = (b.chapters && b.chapters.length) ? b.chapters
      : b.tracks.map((t, i) => ({ title: prettyTrackName(t.name, i), trackIndex: i, startMs: 0 }));
    const starts = chs.map((c) => offsets[Math.min(Math.max(0, c.trackIndex), b.tracks.length)] + c.startMs);
    m = { offsets, durationMs: sum, chs, starts };
    metricsCache.set(b, m);
    return m;
  }
  const trackOffset = (b, i) => metricsOf(b).offsets[Math.min(Math.max(0, i), b.tracks.length)];
  const bookDuration = (b) => metricsOf(b).durationMs;
  const chaptersOf = (b) => metricsOf(b).chs;
  const chapterStart = (b, i) => metricsOf(b).starts[i] ?? 0;
  const chapterEnd = (b, i) => { const m = metricsOf(b); return i + 1 < m.starts.length ? m.starts[i + 1] : m.durationMs; };
  function chapterAt(b, g) {
    const starts = metricsOf(b).starts;
    if (!starts.length) return 0;
    const target = g + 250;
    let lo = 0, hi = starts.length - 1, found = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= target) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found;
  }
  function locate(b, g) {
    let rest = Math.max(0, g);
    for (let i = 0; i < b.tracks.length; i++) {
      const d = b.tracks[i].durationMs || 0;
      if (d <= 0 || rest < d || i === b.tracks.length - 1) return [i, d > 0 ? Math.min(rest, d) : rest];
      rest -= d;
    }
    return [0, 0];
  }
  const globalNow = () => cur ? trackOffset(cur.book, cur.track) + (pendingSeek != null ? pendingSeek : audio.currentTime) * 1000 : 0;
  const progressOf = (b) => {
    const p = progress[b.id]; const d = bookDuration(b);
    if (!p || d <= 0) return 0; if (p.finished) return 1;
    return clamp((trackOffset(b, p.trackIndex) + p.positionMs) / d, 0, 1);
  };
  const subtitle = (b) => [b.author, b.series && (b.series + (b.seriesIndex ? `, Book ${b.seriesIndex}` : ''))].filter(Boolean).join(' · ');

  // ---- covers ------------------------------------------------------------------------
  function javaHash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0; return h; }
  function paletteIndex(key, n) {
    let x = javaHash(key);
    x ^= x >>> 16; x = Math.imul(x, 0x45d9f3b); x ^= x >>> 16; x = Math.imul(x, 0x45d9f3b); x ^= x >>> 16;
    return ((x % n) + n) % n;
  }
  function soften(hex) {
    const n = parseInt(hex.slice(1), 16), mix = (c) => Math.round(c + (255 - c) * 0.78);
    return `rgb(${mix(n >> 16)}, ${mix((n >> 8) & 255)}, ${mix(n & 255)})`;
  }
  function generatedCover(b) {
    const bg = PALETTE[paletteIndex(b.title.toLowerCase() + '|' + (b.seriesIndex || ''), PALETTE.length)];
    const g = el('div', 'gen'); g.style.background = bg;
    const idx = b.seriesIndex ? String(b.seriesIndex).padStart(2, '0') : null;
    const label = b.series ? b.series.toUpperCase() + (idx ? ' · ' + idx : '') : idx ? 'BOOK ' + idx : (b.author || '').toUpperCase();
    const l = el('div', 'lbl', label); l.style.color = soften(bg);
    const t = el('div', 'ttl', b.title.toUpperCase());
    g.append(l, t);
    requestAnimationFrame(() => fitTitle(g, t));
    return g;
  }
  function fitTitle(box, t) {
    // Largest size where no word breaks mid-word and the title fits (binary search to minimize reflows).
    const w = box.clientWidth; if (!w) return;
    const maxH = box.clientHeight * 0.75;
    let lo = w * 0.055, hi = w * 0.17;
    t.style.fontSize = hi + 'px';
    if (t.scrollWidth <= t.clientWidth + 1 && t.scrollHeight <= maxH) return;
    for (let i = 0; i < 6; i++) {
      const mid = (lo + hi) * 0.5;
      t.style.fontSize = mid + 'px';
      if (t.scrollWidth <= t.clientWidth + 1 && t.scrollHeight <= maxH) lo = mid; else hi = mid;
    }
    t.style.fontSize = lo + 'px';
  }
  const COVER_CACHE = 'bd-covers-v1';
  function coverEl(b) {
    const c = el('div', 'cover');
    c.append(generatedCover(b));
    coverUrl(b).then((url) => {
      if (!url) return;
      const img = new Image(); img.alt = ''; img.decoding = 'async'; img.loading = 'lazy'; img.src = url;
      img.onload = () => { c.replaceChildren(img); };
    });
    return c;
  }
  function coverUrl(b) {
    if (covers[b.id]) return covers[b.id];
    const id = files[`cover-${b.id}.img`];
    if (!id) return Promise.resolve(null);
    covers[b.id] = (async () => {
      const cacheKey = `${location.origin}/__bd_cover__/${encodeURIComponent(id)}`;
      try {
        if ('caches' in window) {
          const cache = await caches.open(COVER_CACHE);
          const hit = await cache.match(cacheKey);
          if (hit) return URL.createObjectURL(await hit.blob());
          const r = await api(`/files/${id}?alt=media`);
          const blob = await r.blob();
          cache.put(cacheKey, new Response(blob, { headers: { 'Content-Type': blob.type || 'image/jpeg' } })).catch(() => {});
          return URL.createObjectURL(blob);
        }
        const r = await api(`/files/${id}?alt=media`);
        return URL.createObjectURL(await r.blob());
      } catch {
        delete covers[b.id];
        return null;
      }
    })();
    return covers[b.id];
  }

  // ---- Google sign-in ----------------------------------------------------------------
  function gsiLoaded() {
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: CLIENT_ID, scope: SCOPES,
      callback: (resp) => {
        const p = pendingToken; pendingToken = null;
        if (resp.error) { p && p.reject(new Error(resp.error)); return; }
        // Google lets people untick single permissions. The library needs the first two; the
        // third only matters for the audiobooks folder, which asks for it when you use it.
        const [fileScope, appScope] = SCOPES.split(' ');
        const readScope = 'https://www.googleapis.com/auth/drive.readonly';
        if (![fileScope, appScope].every((s) => google.accounts.oauth2.hasGrantedAllScopes(resp, s))) {
          p && p.reject(new Error('Book Driver needs its Drive permissions to find your library.'));
          return;
        }
        canReadDrive = google.accounts.oauth2.hasGrantedAllScopes(resp, readScope);
        token = resp.access_token;
        tokenAt = Date.now();
        tokenExp = tokenAt + resp.expires_in * 1000;
        toWorker({ type: 'token', token });
        setSyncWarning(false);
        lastPullAt = 0; // couldn't check Drive while signed out: do it before the next resume
        if (unsynced && cur) saveProgress(); // send what we couldn't while signed out
        p && p.resolve(token);
      },
      error_callback: (err) => { const p = pendingToken; pendingToken = null; p && p.reject(new Error(err && err.type === 'popup_closed' ? 'Sign-in was closed.' : 'Sign-in popup was blocked.')); },
    });
    if (email) $('signin').textContent = 'Continue as ' + email;
  }
  function gsiFailed() { $('welcomeNote').textContent = 'Couldn’t load Google sign-in. An ad blocker or privacy extension may be blocking accounts.google.com.'; }

  function requestToken() {
    return new Promise((resolve, reject) => {
      if (!tokenClient) { reject(new Error('Google sign-in is still loading.')); return; }
      pendingToken = { resolve, reject };
      tokenClient.requestAccessToken({ prompt: '', login_hint: email || undefined });
    });
  }
  /** Fresh token, refreshing when it's close to expiring. Call at the start of a click (popups need one). */
  function ensureToken() {
    if (token && Date.now() < tokenExp - 10 * 60_000) return Promise.resolve(token);
    return requestToken();
  }

  // Google's browser sign-in lasts an hour and can only be renewed from a tap or key press
  // (it may open a popup). So renew on any interaction once the token is half an hour old,
  // which keeps a listening session syncing as long as you touch the page now and then.
  function renewOnInteraction() {
    if (!email || !tokenClient || pendingToken) return;
    if (token && Date.now() - tokenAt < 30 * 60_000) return;
    requestToken().catch(() => {});
  }
  document.addEventListener('pointerdown', renewOnInteraction, true);
  document.addEventListener('keydown', renewOnInteraction, true);

  function setSyncWarning(on) {
    const s = $('pStatus');
    if (on) {
      s.textContent = 'Not syncing: your Google sign-in expired. Tap anywhere to reconnect, or your phone won’t see where you are.';
      s.hidden = false;
      $('miniSub').dataset.warn = '1';
      document.title = '⚠ Not syncing · Book Driver';
    } else {
      if (s.textContent.startsWith('Not syncing')) { s.textContent = ''; s.hidden = true; }
      delete $('miniSub').dataset.warn;
      if (cur) document.title = cur.book.title + ' · Book Driver';
    }
    if (cur) tick(true);
  }

  class AuthError extends Error {}
  async function api(path, opts = {}) {
    if (!token) throw new AuthError('signed out');
    const r = await fetch((opts.upload ? UPLOAD : API) + path, {
      method: opts.method || 'GET',
      headers: { Authorization: 'Bearer ' + token, ...(opts.headers || {}) },
      body: opts.body, keepalive: !!opts.keepalive,
      cache: opts.fresh ? 'no-store' : 'default', // never a stale cached copy of the library or progress
    });
    if (r.status === 401) { token = null; throw new AuthError('expired'); }
    if (!r.ok) throw new Error(`Drive ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r;
  }

  // ---- service worker ----------------------------------------------------------------
  const swReady = ('serviceWorker' in navigator)
    ? navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.ready).catch(() => null)
    : Promise.resolve(null);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      const m = e.data || {};
      if (m.type === 'need-token' && e.ports[0]) e.ports[0].postMessage({ token });
      if (m.type === 'auth-expired') { token = null; setSyncWarning(true); }
    });
  }
  async function toWorker(msg) {
    const reg = await swReady; if (!reg) return;
    (navigator.serviceWorker.controller || reg.active)?.postMessage(msg);
  }

  // ---- loading & syncing -------------------------------------------------------------
  function mergeProgress(a, b) {
    const out = { ...a };
    for (const [id, p] of Object.entries(b || {})) {
      if (id.startsWith('folder:')) continue;
      if (!out[id] || (p.updatedAt || 0) > (out[id].updatedAt || 0)) out[id] = p;
    }
    for (const id of Object.keys(out)) if (id.startsWith('folder:')) delete out[id];
    return out;
  }

  let librarySavedAt = null; // when library.json was last written
  let libraryEntries = {};   // library.json as stored: id -> {book|null, updatedAt}
  let settings = {};         // settings.json: { libraryFolder: {id, name}, updatedAt }

  function applyLibraryEntries(entries) {
    libraryEntries = entries || {};
    books = Object.values(libraryEntries).map((e) => e && e.book).filter((b) => b && b.status === 'READY' && b.tracks && b.tracks.length);
  }

  let pendingLoad = null;
  function loadAll() {
    if (pendingLoad) return pendingLoad;
    pendingLoad = (async () => {
      const list = await (await api('/files?spaces=appDataFolder&pageSize=1000&orderBy=modifiedTime&fields=files(id,name,modifiedTime)', { fresh: true })).json();
      // If a file ever exists twice, use the newest copy (the app does the same).
      files = {}; const modified = {};
      for (const f of list.files) {
        if (!files[f.name] || f.modifiedTime > modified[f.name]) { files[f.name] = f.id; modified[f.name] = f.modifiedTime; }
      }
      librarySavedAt = modified['library.json'] ? new Date(modified['library.json']) : null;
      const getJson = (name) => files[name] ? api(`/files/${files[name]}?alt=media`, { fresh: true }).then((r) => r.json()) : null;
      const [lib, prog, set] = await Promise.all([getJson('library.json'), Promise.resolve(getJson('progress.json')).catch(() => null),
        Promise.resolve(getJson('settings.json')).catch(() => null)]);
      applyLibraryEntries(lib && lib.books);
      settings = set || {};
      progress = mergeProgress(progress, prog && prog.books);
      lastPullAt = Date.now();
      store.set('progress', progress);
      store.set('library', libraryEntries);
      store.set('files', files);
      return { hasLibrary: !!lib };
    })().finally(() => { pendingLoad = null; });
    return pendingLoad;
  }

  /** Fast progress-only check using the cached progress.json id (1 request instead of full loadAll). */
  async function pullProgress() {
    if (!token || Date.now() > tokenExp - 60_000) return;
    if (!files['progress.json']) return pull();
    try {
      const prog = await (await api(`/files/${files['progress.json']}?alt=media`, { fresh: true })).json();
      progress = mergeProgress(progress, prog && prog.books);
      store.set('progress', progress);
      lastPullAt = Date.now();
      followNewer();
    } catch (e) { if (!(e instanceof AuthError)) console.warn('progress pull failed', e); }
  }

  function ago(d) {
    const s = Math.max(0, (Date.now() - d.getTime()) / 1000);
    if (s < 90) return 'just now';
    if (s < 5400) return Math.round(s / 60) + ' min ago';
    if (s < 129600) return Math.round(s / 3600) + ' h ago';
    return d.toLocaleDateString();
  }

  /** Pull progress from Drive; if the loaded book is paused and another device got further, follow it. */
  async function pull() {
    if (!token || Date.now() > tokenExp - 60_000) return;
    try {
      await loadAll();
      lastPullAt = Date.now();
      renderLibrary();
      followNewer();
    } catch (e) { if (!(e instanceof AuthError)) console.warn('pull failed', e); }
  }

  /** If the loaded book is paused and another device listened since this tab last knew, go there. */
  function followNewer() {
    if (!cur || !audio.paused) return;
    const id = cur.book.id, p = progress[id];
    if (!p || p.finished || p.updatedAt <= (knownAt[id] ?? Infinity)) return;
    knownAt[id] = p.updatedAt;
    const there = trackOffset(cur.book, p.trackIndex) + p.positionMs;
    recorded = { bookId: id, track: p.trackIndex, pos: p.positionMs };
    if (Math.abs(there - globalNow()) > 2000) {
      seekGlobal(there, false, false);
      pausedAt = 0; // continue exactly there, no smart rewind
      toast('Picked up where you left off on another device');
    }
  }

  /** Before resuming or opening a book: check Drive progress if we haven't lately (gives up after 2 s). */
  async function freshen() {
    if (!token || Date.now() > tokenExp - 60_000) return;
    if (pendingLoad) { await Promise.race([pendingLoad.catch(() => {}), new Promise((r) => setTimeout(r, 2000))]); return; }
    if (Date.now() - lastPullAt < 15_000) return;
    await Promise.race([pullProgress(), new Promise((r) => setTimeout(r, 2000))]);
  }

  /**
   * Note this tab's position as new listening, but only if it moved since it was last loaded,
   * saved or synced. A paused, stale tab must never stamp its old position as the newest.
   */
  function recordPosition() {
    const id = cur.book.id, [track, pos] = locate(cur.book, globalNow());
    if (recorded && recorded.bookId === id && recorded.track === track && Math.abs(recorded.pos - pos) < 1500) return false;
    const t = Date.now();
    progress[id] = { trackIndex: track, positionMs: Math.round(pos), updatedAt: t, lastPlayedAt: t, finished: false };
    knownAt[id] = t;
    recorded = { bookId: id, track, pos };
    store.set('progress', progress);
    unsynced = true; // owed to Drive until a save succeeds
    return true;
  }

  async function saveProgress({ keepalive = false, force = false } = {}) {
    if (!cur) return;
    const moved = force || recordPosition();
    lastSaved = Date.now();
    if (!moved && !unsynced) return; // nothing new to tell Drive
    if (!token || Date.now() > tokenExp) {
      // Keep it locally (stamped with when you actually listened) and send it after reconnecting.
      unsynced = true; token = null;
      setSyncWarning(true);
      return;
    }
    try {
      // Merge with Drive first so a book another device saved meanwhile isn't overwritten.
      // (On page close there's no time for that; we merge with what we last saw.)
      if (!keepalive && files['progress.json']) {
        const remote = await (await api(`/files/${files['progress.json']}?alt=media`, { fresh: true })).json();
        progress = mergeProgress(progress, remote.books);
      }
      const body = JSON.stringify({ version: 2, books: progress });
      if (files['progress.json']) {
        await api(`/files/${files['progress.json']}?uploadType=media`, { upload: true, method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body, keepalive });
      } else {
        const boundary = 'bd' + Math.random().toString(36).slice(2);
        const multipart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
          JSON.stringify({ name: 'progress.json', parents: ['appDataFolder'] }) +
          `\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
        const r = await api('/files?uploadType=multipart&fields=id', { upload: true, method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart });
        files['progress.json'] = (await r.json()).id;
      }
      unsynced = false;
    } catch (e) {
      unsynced = true;
      if (e instanceof AuthError || !token) setSyncWarning(true);
      console.warn('save failed', e);
    }
  }

  // ---- lazy-loaded book importer (only fetched when adding books or scanning a folder) -
  let importerLoaded = null;
  function ensureImporter() {
    if (window.BDImport) return Promise.resolve(window.BDImport);
    if (!importerLoaded) importerLoaded = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'importer.js';
      s.onload = () => resolve(window.BDImport);
      s.onerror = () => { importerLoaded = null; reject(new Error('Couldn’t load the book importer.')); };
      document.head.append(s);
    });
    return importerLoaded;
  }

  // ---- audiobooks folder: books you put in Drive show up by themselves ---------------
  const FOLDER_MIME = 'application/vnd.google-apps.folder';
  let scanning = null, lastScanAt = 0, scanStatus = '';

  async function listChildren(folderId, foldersOnly) {
    const out = []; let pageToken = '';
    do {
      const q = encodeURIComponent(`'${folderId}' in parents and trashed = false${foldersOnly ? ` and mimeType = '${FOLDER_MIME}'` : ''}`);
      const r = await (await api(`/files?q=${q}&pageSize=1000&orderBy=name&fields=nextPageToken,files(id,name,mimeType,size,parents)${pageToken ? '&pageToken=' + pageToken : ''}`, { fresh: true })).json();
      out.push(...r.files); pageToken = r.nextPageToken || '';
    } while (pageToken);
    return out;
  }

  async function saveSettings(change) {
    // Re-read so another device's change isn't lost; settings are tiny and rarely written.
    let current = {};
    if (files['settings.json']) current = await (await api(`/files/${files['settings.json']}?alt=media`, { fresh: true })).json().catch(() => ({}));
    settings = { ...current, ...change, version: 1, updatedAt: Date.now() };
    await writeAppDataJson('settings.json', settings);
  }

  async function writeAppDataJson(name, obj) {
    const body = JSON.stringify(obj);
    if (files[name]) {
      await api(`/files/${files[name]}?uploadType=media`, { upload: true, method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body });
    } else {
      files[name] = await createAppDataFile(name, new Blob([body], { type: 'application/json' }));
    }
  }

  async function createAppDataFile(name, blob) {
    const boundary = 'bd' + Math.random().toString(36).slice(2);
    const meta = JSON.stringify({ name, parents: ['appDataFolder'] });
    const body = new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`,
      blob, `\r\n--${boundary}--`]);
    const r = await api('/files?uploadType=multipart&fields=id', { upload: true, method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
    return (await r.json()).id;
  }

  function openSource(file) {
    return new BDImport.RangeSource(async (offset, length) => {
      const r = await api(`/files/${encodeURIComponent(file.id)}?alt=media`, { headers: { Range: `bytes=${offset}-${offset + length - 1}` }, fresh: true });
      const buf = new Uint8Array(await r.arrayBuffer());
      // A server that ignores Range sends the whole file: cut out what we asked for.
      return r.status === 206 ? buf : buf.slice(offset, offset + length);
    }, Number(file.size) || 0);
  }

  /** Walk the folder and its subfolders for audio files. */
  async function walk(rootId, rootName) {
    const audio = [], names = { [rootId]: rootName };
    let queue = [rootId], folders = 0;
    for (let depth = 0; depth < 8 && queue.length; depth++) {
      const batch = queue.slice(0, Math.max(0, 400 - folders));
      if (!batch.length) break;
      folders += batch.length;
      const lists = await mapPool(batch, 4, (id) => listChildren(id, false));
      const next = [];
      for (const kids of lists) {
        for (const f of kids) {
          if (f.mimeType === FOLDER_MIME) { names[f.id] = f.name; next.push(f.id); }
          else if (BDImport.isAudio(f)) audio.push(f);
        }
      }
      queue = next;
    }
    return { audio, names };
  }

  function setScanStatus(text) { scanStatus = text; renderFolderBar(); }

  /**
   * Find audio files in the audiobooks folder that aren't in the library yet, read their
   * chapters/tags/covers and add them to library.json, where the app picks them up too.
   * Returns how many books were added.
   */
  function scanFolder({ force = false } = {}) {
    if (scanning) return scanning;
    const folder = settings.libraryFolder;
    if (!FOLDER_SYNC || !folder || !token || !canReadDrive || (!force && Date.now() - lastScanAt < 120_000)) { renderFolderBar(); return Promise.resolve(0); }
    scanning = (async () => {
      let added = 0;
      try {
        await ensureImporter();
        setScanStatus('Checking for new books…');
        const { audio, names } = await walk(folder.id, folder.name);
        const known = new Set();
        for (const e of Object.values(libraryEntries)) if (e && e.book) e.book.tracks.forEach((t) => known.add(t.fileId));
        const removed = new Set(Object.keys(libraryEntries).filter((id) => libraryEntries[id] && !libraryEntries[id].book));
        // Same grouping as the app, so a book gets the same id whichever side adds it. A book
        // you removed stays removed even though its files are still in the folder.
        const groups = BDImport.groupFiles(audio.filter((f) => !known.has(f.id))).filter((g) => !removed.has(g[0].id));
        for (const [i, g] of groups.entries()) {
          setScanStatus(`Adding ${groups.length} new book${groups.length === 1 ? '' : 's'} from “${folder.name}” (${i + 1}/${groups.length})…`);
          try {
            // A book's folder name doubles as its series, except for the audiobooks folder itself.
            const parent = g[0].parents && g[0].parents[0];
            const { book, cover } = await BDImport.buildBook(g, openSource, parent === folder.id ? null : names[parent]);
            if (cover && !files[`cover-${book.id}.img`]) {
              files[`cover-${book.id}.img`] = await createAppDataFile(`cover-${book.id}.img`, new Blob([cover], { type: 'image/jpeg' }));
            }
            await addToLibrary(book);
            added++;
            renderLibrary();
          } catch (e) { console.warn('could not add', g.map((f) => f.name), e); }
        }
        lastScanAt = Date.now();
        setScanStatus(added ? `Added ${added} book${added === 1 ? '' : 's'} from “${folder.name}”` : '');
      } catch (e) {
        setScanStatus('');
        if (!(e instanceof AuthError)) toast('Couldn’t check your audiobooks folder: ' + (e.message || e), 6000);
      } finally { scanning = null; }
      return added;
    })();
    return scanning;
  }

  /** Read-merge-write library.json so books the app added in the meantime aren't lost. */
  async function addToLibrary(book) {
    let remote = {};
    if (files['library.json']) remote = ((await (await api(`/files/${files['library.json']}?alt=media`, { fresh: true })).json()).books) || {};
    const { merged } = BDImport.mergeLibrary({ [book.id]: { book, updatedAt: book.updatedAt } }, remote);
    await writeAppDataJson('library.json', { version: 1, books: merged });
    applyLibraryEntries(merged);
    librarySavedAt = new Date();
    store.set('library', libraryEntries);
    store.set('files', files);
  }

  function renderFolderBar() {
    const bar = $('folderBar'); bar.replaceChildren();
    if (!FOLDER_SYNC) {
      const line = el('div', 'folder-line');
      const add = el('button', 'btn primary add-btn', '+ Add books');
      add.onclick = () => act(addBooks);
      line.append(add);
      if (scanStatus) line.append(el('span', null, scanStatus));
      bar.append(line);
      return;
    }
    const folder = settings.libraryFolder;
    if (folder && !canReadDrive && token) {
      const card = el('div', 'folder-card');
      const p = el('p'); p.append(el('b', null, `Watching “${folder.name}” needs one more permission`),
        document.createTextNode('Allow Book Driver to see your Drive files so books you put in that folder show up.'));
      const btn = el('button', 'btn primary', 'Allow');
      btn.onclick = () => act(async () => { await requestToken(); if (canReadDrive) scanFolder({ force: true }); });
      card.append(p, btn); bar.append(card);
      return;
    }
    if (!folder) {
      const card = el('div', 'folder-card');
      const p = el('p'); p.append(el('b', null, 'Choose your audiobooks folder'),
        document.createTextNode('Books you put in that Drive folder (subfolders too) show up here and in the app by themselves.'));
      const btn = el('button', 'btn primary', 'Choose folder');
      btn.onclick = () => act(openPicker);
      card.append(p, btn); bar.append(card);
      return;
    }
    const line = el('div', 'folder-line');
    line.append(document.createTextNode('Audiobooks folder:'), el('b', null, folder.name));
    const change = el('button', 'linkish', 'Change'); change.onclick = () => act(openPicker);
    line.append(change);
    if (scanStatus) line.append(el('span', null, '· ' + scanStatus));
    bar.append(line);
  }

  // Folder picker: browse My Drive, pick one folder.
  let pickerPath = [];
  async function openPicker() {
    $('menu').hidden = true;
    if (!canReadDrive) {
      // Ask again for the permission that was left unticked (this runs inside a click).
      await requestToken().catch(() => {});
      if (!canReadDrive) { toast('To use a folder, allow Book Driver to see your Drive files when Google asks.', 7000); return; }
    }
    pickerPath = [{ id: 'root', name: 'My Drive' }];
    $('folderPicker').hidden = false;
    await renderPicker();
  }
  async function renderPicker() {
    const here = pickerPath[pickerPath.length - 1];
    const crumbs = $('fpCrumbs'); crumbs.replaceChildren();
    pickerPath.forEach((p, i) => {
      if (i) crumbs.append(document.createTextNode('›'));
      if (i === pickerPath.length - 1) crumbs.append(el('span', null, p.name));
      else { const b = el('button', null, p.name); b.onclick = () => { pickerPath = pickerPath.slice(0, i + 1); renderPicker(); }; crumbs.append(b); }
    });
    const list = $('fpList'); list.replaceChildren(el('li', 'none', 'Loading…'));
    $('fpUse').disabled = here.id === 'root';
    $('fpUse').textContent = here.id === 'root' ? 'Open a folder to choose it' : `Use “${here.name}”`;
    try {
      const [, kids] = await Promise.all([ensureImporter(), listChildren(here.id, false)]);
      if (pickerPath[pickerPath.length - 1] !== here) return; // navigated away meanwhile
      const folders = kids.filter((f) => f.mimeType === FOLDER_MIME);
      const audioHere = kids.filter((f) => BDImport.isAudio(f)).length;
      list.replaceChildren();
      for (const f of folders) {
        const li = el('li'), b = el('button');
        b.innerHTML = '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
        b.append(document.createTextNode(f.name));
        b.onclick = () => { pickerPath.push({ id: f.id, name: f.name }); renderPicker(); };
        li.append(b); list.append(li);
      }
      if (!folders.length) list.append(el('li', 'none', 'No folders in here.'));
      $('fpHere').textContent = here.id === 'root' ? '' : audioHere ? `${audioHere} audio file${audioHere === 1 ? '' : 's'} directly in this folder (plus any in subfolders).` : 'No audio files directly in this folder; subfolders are checked too.';
    } catch (e) {
      list.replaceChildren(el('li', 'none', 'Couldn’t list folders: ' + (e.message || e)));
    }
  }
  $('fpCancel').onclick = () => { $('folderPicker').hidden = true; };
  $('folderPicker').onclick = (e) => { if (e.target === $('folderPicker')) $('folderPicker').hidden = true; };
  $('fpUse').onclick = () => act(async () => {
    const here = pickerPath[pickerPath.length - 1];
    if (here.id === 'root') return;
    $('folderPicker').hidden = true;
    try {
      await saveSettings({ libraryFolder: { id: here.id, name: here.name } });
      renderFolderBar();
      const added = await scanFolder({ force: true });
      toast(added ? `Added ${added} book${added === 1 ? '' : 's'} from “${here.name}”` : `Watching “${here.name}”. New books you put there will show up here and in the app.`, 6000);
    } catch (e) { toast('Couldn’t save the folder: ' + (e.message || e), 6000); }
  });
  $('chooseFolder').onclick = () => act(openPicker);
  $('chooseFolder').hidden = !FOLDER_SYNC;

  // ---- "Add books": Google's Drive picker, files one by one ----------------------------
  let pickerLoaded = null;
  function loadPicker() {
    if (!pickerLoaded) pickerLoaded = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://apis.google.com/js/api.js';
      s.onload = () => gapi.load('picker', { callback: resolve, onerror: () => reject(new Error('Couldn’t load Google’s file picker.')) });
      s.onerror = () => { pickerLoaded = null; reject(new Error('Couldn’t load Google’s file picker. An ad blocker may be blocking apis.google.com.')); };
      document.head.append(s);
    });
    return pickerLoaded;
  }

  async function addBooks() {
    if (!PICKER_API_KEY) { toast('Adding books here isn’t set up yet (the picker needs its API key). Add them in the app for now.', 7000); return; }
    await Promise.all([loadPicker(), ensureImporter()]);
    const view = new google.picker.DocsView(google.picker.ViewId.DOCS)
      .setIncludeFolders(true).setSelectFolderEnabled(false).setMode(google.picker.DocsViewMode.LIST);
    new google.picker.PickerBuilder()
      .addView(view)
      .enableFeature(google.picker.Feature.MULTISELECT_ENABLED)
      .setOAuthToken(token).setDeveloperKey(PICKER_API_KEY).setAppId(PROJECT_NUMBER)
      .setTitle('Pick audiobook files (.m4b, or the MP3s of a book)')
      .setCallback((data) => {
        if (data.action === google.picker.Action.PICKED) importPicked(data.docs.map((d) => d.id));
      })
      .build().setVisible(true);
  }

  /** Same as picking files in the app: each .m4b is a book; other files from one folder make one book. */
  async function importPicked(ids) {
    let added = 0, already = 0, notAudio = 0;
    try {
      await ensureImporter();
      setScanStatus('Reading the files you picked…');
      const metas = await mapPool(ids, 4, (id) =>
        api(`/files/${encodeURIComponent(id)}?fields=id,name,mimeType,size,parents&supportsAllDrives=true`, { fresh: true }).then((r) => r.json())
      );
      const picked = [];
      for (const f of metas) if (!BDImport.isAudio(f)) notAudio++; else picked.push(f);
      await loadAll(); // freshest library, so a book the app just added isn't added twice
      const known = new Set();
      for (const e of Object.values(libraryEntries)) if (e && e.book) e.book.tracks.forEach((t) => known.add(t.fileId));
      const fresh = picked.filter((f) => !known.has(f.id));
      already = picked.length - fresh.length;
      const groups = BDImport.groupFiles(fresh);
      const parentNames = {};
      for (const [i, g] of groups.entries()) {
        setScanStatus(`Adding ${groups.length} book${groups.length === 1 ? '' : 's'} (${i + 1}/${groups.length})…`);
        try {
          // Like the app: the folder name can be the series. (Only readable if Drive lets us.)
          const parent = g[0].parents && g[0].parents[0];
          if (parent && !(parent in parentNames)) {
            parentNames[parent] = await api(`/files/${encodeURIComponent(parent)}?fields=name`, { fresh: true })
              .then((r) => r.json()).then((j) => j.name).catch(() => null);
          }
          const { book, cover } = await BDImport.buildBook(g, openSource, parent ? parentNames[parent] : null);
          if (cover && !files[`cover-${book.id}.img`]) {
            files[`cover-${book.id}.img`] = await createAppDataFile(`cover-${book.id}.img`, new Blob([cover], { type: 'image/jpeg' }));
          }
          await addToLibrary(book);
          added++;
          renderLibrary();
        } catch (e) { console.warn('could not add', g.map((f) => f.name), e); }
      }
    } catch (e) {
      toast('Couldn’t add those files: ' + (e.message || e), 7000);
    } finally { setScanStatus(''); }
    const parts = [];
    if (added) parts.push(`Added ${added} book${added === 1 ? '' : 's'}`);
    if (already) parts.push(`${already} file${already === 1 ? ' was' : 's were'} already in your library`);
    if (notAudio) parts.push(`skipped ${notAudio} that ${notAudio === 1 ? 'isn’t' : 'aren’t'} audio`);
    if (parts.length) toast(parts.join(' · '), 6000);
  }

  // ---- views -------------------------------------------------------------------------
  function show(v) {
    view = v;
    for (const id of ['welcome', 'library', 'player', 'chapters']) $(id).hidden = id !== v;
    $('mini').hidden = !(cur && v === 'library');
    $('account').hidden = v === 'welcome';
    if (v === 'chapters') renderChapters();
    if (cur && (v === 'player' || v === 'library')) tick(true);
    window.scrollTo(0, 0);
    // Covers rendered while their view was hidden had no size to fit the title to.
    requestAnimationFrame(() => $(v).querySelectorAll('.gen').forEach((g) => fitTitle(g, g.querySelector('.ttl'))));
  }

  function renderLibrary() {
    renderFolderBar();
    const sorted = [...books].sort((a, b) => (progress[b.id]?.lastPlayedAt || b.addedAt || 0) - (progress[a.id]?.lastPlayedAt || a.addedAt || 0));
    const cont = sorted.find((b) => { const p = progress[b.id]; return p && !p.finished && p.lastPlayedAt > 0; });
    const box = $('continue'); box.replaceChildren();
    if (cont) {
      const p = progress[cont.id], g = trackOffset(cont, p.trackIndex) + p.positionMs;
      const card = el('div', 'continue'); card.tabIndex = 0;
      const body = el('div', 'c-body');
      const row = el('div', 'c-row');
      const line = el('div', 'bar-line'); line.style.flex = '1'; const fill = el('i'); fill.style.width = (progressOf(cont) * 100) + '%'; line.append(fill);
      const btn = el('button', 'round-play'); btn.setAttribute('aria-label', 'Play ' + cont.title);
      btn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" class="fill"/></svg>';
      row.append(line, btn);
      body.append(el('span', 'c-over', 'Continue'), el('h2', null, cont.title),
        el('span', 'c-sub', `${chaptersOf(cont)[chapterAt(cont, g)]?.title || ''} · ${duration(bookDuration(cont) - g)} left`), row);
      card.append(coverEl(cont), body);
      card.onclick = () => act(() => openBook(cont, true));
      box.append(card);
    }
    const grid = $('grid');
    const shown = sorted.filter((b) => {
      const p = progress[b.id], started = p && (p.positionMs > 0 || p.trackIndex > 0);
      return filter === 'all' || (filter === 'finished' && p?.finished) || (filter === 'progress' && started && !p.finished) || (filter === 'new' && !started && !p?.finished);
    });
    const frag = document.createDocumentFragment();
    for (const b of shown) {
      const tile = el('button', 'tile-book'); const p = progress[b.id];
      tile.append(coverEl(b), el('span', 't', b.title));
      if (p?.finished) tile.append(el('span', 'done', '✓ Finished'));
      else if (!p || (p.positionMs === 0 && p.trackIndex === 0)) tile.append(el('span', 'new', 'NEW'));
      else { const line = el('div', 'bar-line'); const f = el('i'); f.style.width = (progressOf(b) * 100) + '%'; line.append(f); tile.append(line); }
      tile.onclick = () => act(() => openBook(b, true));
      frag.append(tile);
    }
    grid.replaceChildren(frag);
    $('empty').hidden = shown.length > 0;
    if (!shown.length) $('empty').textContent = books.length ? 'Nothing here yet.' : (FOLDER_SYNC ? 'No books yet. Choose your audiobooks folder above, or add books in the app.' : 'No books yet. Tap “Add books” to pick audiobooks from your Drive.');
  }

  function renderPlayerStatic() {
    const b = cur.book;
    $('pCover').replaceChildren(coverEl(b));
    $('pTitle').textContent = b.title;
    $('pSub').textContent = subtitle(b);
    $('miniCover').replaceChildren(coverEl(b));
    $('miniTitle').textContent = b.title;
    document.title = b.title + ' · Book Driver';
    if ('mediaSession' in navigator) {
      coverUrl(b).then((url) => {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: b.title, artist: b.author || '', album: b.series || '',
          artwork: url ? [{ src: url, sizes: '512x512' }] : [{ src: '../images/icon.png', sizes: '160x160', type: 'image/png' }],
        });
      });
    }
  }

  function renderChapters() {
    if (!cur) return;
    const b = cur.book, chs = chaptersOf(b), g = globalNow(), at = chapterAt(b, g);
    $('chSub').textContent = `${b.title} · ${chs.length} chapters · ${duration(bookDuration(b))}`;
    const list = $('chList');
    const frag = document.createDocumentFragment();
    let curLi = null;
    chs.forEach((c, i) => {
      const li = el('li', i < at ? 'past' : i === at ? 'cur' : '');
      const len = chapterEnd(b, i) - chapterStart(b, i);
      li.append(el('span', 'n', String(i + 1)), el('span', 'ttl', c.title),
        el('span', 'd', i === at ? '-' + clock(chapterEnd(b, i) - g) : clock(len)));
      li.onclick = () => act(() => { seekGlobal(chapterStart(b, i), true); if (audio.paused) play(); show('player'); });
      frag.append(li);
      if (i === at) curLi = li;
    });
    list.replaceChildren(frag);
    if (curLi) requestAnimationFrame(() => curLi.scrollIntoView({ block: 'center' }));
  }

  function showStatus(msg) {
    if (!msg && $('miniSub').dataset.warn) return; // keep the "not syncing" notice until reconnected
    const s = $('pStatus'); s.textContent = msg || ''; s.hidden = !msg;
  }

  // ---- playback ----------------------------------------------------------------------
  async function openBook(b, autoplay) {
    if (cur && cur.book.id === b.id) { if (autoplay && audio.paused) play(); show('player'); return; }
    if (cur) saveProgress();
    await freshen();
    const p = progress[b.id];
    const start = p && !p.finished ? [clamp(p.trackIndex, 0, b.tracks.length - 1), p.positionMs] : [0, 0];
    if (p && p.finished) progress[b.id] = { ...p, finished: false, trackIndex: 0, positionMs: 0 };
    cur = { book: b, track: -1 };
    knownAt[b.id] = p ? p.updatedAt : 0;
    recorded = { bookId: b.id, track: start[0], pos: start[1] };
    pausedAt = 0;
    sleepOff();
    renderPlayerStatic();
    loadTrack(start[0], start[1], autoplay);
    show('player');
  }

  function loadTrack(i, posMs, autoplay) {
    cancelRetry();
    const t = cur.book.tracks[i];
    cur.track = i;
    pendingSeek = posMs / 1000;
    showStatus('');
    audio.src = `stream/${encodeURIComponent(t.fileId)}?size=${t.size || 0}`;
    audio.defaultPlaybackRate = speed;
    audio.playbackRate = speed;
    if (autoplay) audio.play().catch((e) => {
      if (e.name === 'NotAllowedError') showStatus('Tap play to resume.');
      else if (e.name !== 'AbortError') showStatus('Couldn’t start playback: ' + e.message);
    });
    else audio.load();
    tick(true);
  }

  async function play() {
    if (!cur) return;
    await freshen(); // another device may have got further: continue from there
    if (!audio.paused) return;
    // Smart rewind, like the app: back a little after a pause, more after a long break.
    if (pausedAt) {
      const gap = Date.now() - pausedAt;
      const back = gap < 5000 ? 0 : gap < 60_000 ? 3000 : gap < 3_600_000 ? 10_000 : 20_000;
      if (back) audio.currentTime = Math.max(0, audio.currentTime - back / 1000);
      pausedAt = 0;
    }
    if (audio.error || !audio.src) { const g = globalNow(); const [ti, pos] = locate(cur.book, g); loadTrack(ti, pos, true); return; }
    audio.play().catch((e) => {
      if (e.name === 'NotAllowedError') showStatus('Tap play again to start.');
      else if (e.name !== 'AbortError') showStatus('Couldn’t start playback: ' + e.message);
    });
  }
  const pause = () => { cancelRetry(); audio.pause(); };
  const togglePlay = () => (audio.paused ? play() : pause());

  function seekGlobal(g, keepPlaying, fromUser = true) {
    const b = cur.book;
    g = clamp(g, 0, Math.max(0, bookDuration(b) - 500));
    const [ti, pos] = locate(b, g);
    if (ti === cur.track && pendingSeek == null && audio.readyState >= 1) audio.currentTime = pos / 1000;
    else if (ti === cur.track) pendingSeek = pos / 1000;
    else loadTrack(ti, pos, keepPlaying ?? !audio.paused);
    // A seek you made is new listening position: it beats older progress from elsewhere.
    if (fromUser) recordPosition();
    tick(true);
  }
  const skip = (ms) => cur && seekGlobal(globalNow() + ms);
  function nextChapter() {
    if (!cur) return;
    const i = chapterAt(cur.book, globalNow());
    if (i + 1 < chaptersOf(cur.book).length) seekGlobal(chapterStart(cur.book, i + 1));
  }
  function prevChapter() {
    if (!cur) return;
    const g = globalNow(), i = chapterAt(cur.book, g), start = chapterStart(cur.book, i);
    seekGlobal(g - start > 3000 || i === 0 ? start : chapterStart(cur.book, i - 1));
  }

  audio.addEventListener('loadedmetadata', () => {
    audio.playbackRate = speed;
    if (pendingSeek != null) { audio.currentTime = pendingSeek; pendingSeek = null; }
    tick(true);
  });
  audio.addEventListener('play', () => { startTicker(); updatePlayIcons(); if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing'; });
  audio.addEventListener('playing', () => { cancelRetry(); startTicker(); updatePlayIcons(); showStatus(''); tick(true); });
  audio.addEventListener('waiting', updatePlayIcons);
  audio.addEventListener('pause', () => {
    stopTicker();
    pausedAt = Date.now();
    updatePlayIcons();
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    tick(true);
    saveProgress();
  });
  audio.addEventListener('ended', () => {
    stopTicker();
    if (cur && cur.track + 1 < cur.book.tracks.length) { loadTrack(cur.track + 1, 0, true); return; }
    if (cur) {
      const t = Date.now();
      progress[cur.book.id] = { trackIndex: 0, positionMs: 0, updatedAt: t, lastPlayedAt: t, finished: true };
      knownAt[cur.book.id] = t;
      saveProgress({ force: true }).then(renderLibrary);
      toast('Finished “' + cur.book.title + '”');
    }
  });
  audio.addEventListener('error', () => {
    stopTicker();
    if (!cur) return;
    if (!token) {
      cancelRetry();
      showStatus('Your Google session expired. Tap play to continue.');
      updatePlayIcons();
      return;
    }
    const now = Date.now();
    if (now - retryWindow > 120_000) { retryWindow = now; retries = 0; }
    if (retries < 3) {
      retries++;
      const pos = globalNow();
      showStatus('Reconnecting…');
      updatePlayIcons();
      cancelRetry();
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!cur || !token) return;
        const [ti, ms] = locate(cur.book, pos);
        loadTrack(ti, ms, true);
      }, 1500 * retries);
      return;
    }
    showStatus('Playback stopped (couldn’t read the file). Tap play to try again.');
    updatePlayIcons();
  });

  function updatePlayIcons() {
    const playing = !audio.paused;
    const loading = playing && audio.readyState < 3;
    const icon = playing
      ? '<path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" class="fill"/>'
      : '<path d="M8 5v14l11-7z" class="fill"/>';
    $('playIcon').innerHTML = loading ? '<path d="M12 3a9 9 0 1 0 9 9"/>' : icon;
    $('playBtn').classList.toggle('loading', loading);
    $('playBtn').setAttribute('aria-label', playing ? 'Pause' : 'Play');
    $('miniIcon').innerHTML = icon;
    $('miniPlay').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  }

  // ---- the 4×/s tick (runs only while playing): UI, sleep timer, autosave ------------
  const uiNodes = {
    seek: $('seek'), tIn: $('tIn'), tLeft: $('tLeft'), tBook: $('tBook'),
    pChapterSpan: $('pChapter').querySelector('span'), chVal: $('chVal'),
    miniSub: $('miniSub'), sleepVal: $('sleepVal'),
  };
  let tickTimer = null;
  function startTicker() {
    if (tickTimer) return;
    lastTick = Date.now();
    tickTimer = setInterval(tick, 250);
  }
  function stopTicker() {
    if (!tickTimer) return;
    clearInterval(tickTimer);
    tickTimer = null;
    lastTick = 0;
  }
  function setText(node, text) { if (node.textContent !== text) node.textContent = text; }

  function tick(force) {
    const now = Date.now(), dt = lastTick ? now - lastTick : 0; lastTick = now;
    if (!cur) return;
    const b = cur.book, g = globalNow(), i = chapterAt(b, g), chs = chaptersOf(b);
    const s = chapterStart(b, i), e = chapterEnd(b, i), len = Math.max(1, e - s);
    if (force || view === 'player') {
      if (!dragging) {
        const v = String(Math.round(((g - s) / len) * 1000));
        if (uiNodes.seek.value !== v) uiNodes.seek.value = v;
      }
      setText(uiNodes.tIn, clock(g - s));
      setText(uiNodes.tLeft, '-' + clock(e - g));
      const total = bookDuration(b);
      setText(uiNodes.tBook, `Book: ${duration(g)} of ${duration(total)} · ${total ? Math.floor(g * 100 / total) : 0}%`);
      setText(uiNodes.pChapterSpan, chs[i]?.title || '');
      setText(uiNodes.chVal, `${i + 1}/${chs.length}`);
    }
    if (force || view === 'library') {
      setText(uiNodes.miniSub, uiNodes.miniSub.dataset.warn ? 'Not syncing · tap to reconnect' : `${chs[i]?.title || ''} · ${clock(g)}`);
    }
    if (view === 'chapters' && force) renderChapters();

    // Sleep timer counts only while playing, fades over the last 10 s.
    if (!audio.paused && sleep.mode === 'minutes' && dt) {
      sleep.remaining -= dt;
      audio.volume = clamp(sleep.remaining / 10_000, 0, 1);
      if (sleep.remaining <= 0) { pause(); sleepOff(); toast('Sleep timer: paused'); }
    }
    if (!audio.paused && sleep.mode === 'chapter' && g >= sleep.chapterEnd - 300) { pause(); sleepOff(); toast('Sleep timer: end of chapter'); }
    if (force || sleep.mode !== 'off') renderSleepTile();

    if (!audio.paused && now - lastSaved > SAVE_EVERY_MS) saveProgress();
    if ('mediaSession' in navigator && audio.duration && isFinite(audio.duration) && (force || now % 5000 < 300)) {
      try { navigator.mediaSession.setPositionState({ duration: audio.duration, position: Math.min(audio.currentTime, audio.duration), playbackRate: audio.playbackRate }); } catch { /* ignore */ }
    }
  }

  // ---- speed & sleep -----------------------------------------------------------------
  function setSpeed(v) {
    speed = Math.round(clamp(v, 0.5, 3) * 20) / 20;
    audio.playbackRate = speed; audio.defaultPlaybackRate = speed;
    store.set('speed', speed);
    renderSheet();
  }
  const speedText = (v) => (Number.isInteger(v) ? v.toFixed(1) : String(v)) + '×';
  function sleepOff() { sleep = { mode: 'off', remaining: 0, chapterEnd: 0 }; audio.volume = 1; renderSheet(); }
  function setSleep(v) {
    if (v === 0) sleepOff();
    else if (v === 'chapter') { sleep = { mode: 'chapter', remaining: 0, chapterEnd: cur ? chapterEnd(cur.book, chapterAt(cur.book, globalNow())) : 0, chosen: v }; audio.volume = 1; }
    else { sleep = { mode: 'minutes', remaining: v * 60_000, chosen: v }; audio.volume = 1; }
    renderSheet();
  }
  function renderSleepTile() {
    const v = uiNodes.sleepVal;
    setText(v, sleep.mode === 'minutes' ? clock(sleep.remaining) : sleep.mode === 'chapter' ? 'Chapter' : 'Off');
    v.classList.toggle('on', sleep.mode !== 'off');
  }
  function renderSheet() {
    $('speedVal').textContent = speedText(speed);
    $('spBig').textContent = speed.toFixed(2) + '×';
    const pre = $('spPresets'); pre.replaceChildren();
    for (const s of SPEEDS) { const b = el('button', Math.abs(s - speed) < 0.001 ? 'on' : '', s.toFixed(1)); b.onclick = () => setSpeed(s); pre.append(b); }
    const so = $('sleepOpts'); so.replaceChildren();
    for (const [v, label] of SLEEPS) {
      const on = (v === 0 && sleep.mode === 'off') || (v !== 0 && sleep.chosen === v && sleep.mode !== 'off');
      const b = el('button', on ? 'on' : '', label); b.onclick = () => setSleep(v); so.append(b);
    }
    renderSleepTile();
  }

  // ---- wiring ------------------------------------------------------------------------
  /** Run a user action with a fresh token (refreshing inside the click, where popups are allowed). */
  function act(fn) {
    ensureToken().then(() => fn()).catch((e) => toast(e.message || String(e)));
  }

  async function signIn() {
    try {
      await requestToken();
      const aboutP = !email
        ? api('/about?fields=user(emailAddress)').then((r) => r.json()).then((me) => {
            email = me.user.emailAddress; store.set('email', email);
            $('account').textContent = (email || '?')[0].toUpperCase();
            $('menuEmail').textContent = email;
          })
        : Promise.resolve();
      if (email) {
        $('account').textContent = (email || '?')[0].toUpperCase();
        $('menuEmail').textContent = email;
      }
      progress = mergeProgress(store.get('progress', {}), {});
      // Render cached library immediately (stale-while-revalidate) so repeat visits open in ~0 ms.
      const cachedFiles = store.get('files', null);
      if (cachedFiles && typeof cachedFiles === 'object') files = cachedFiles;
      const cachedLib = store.get('library', null);
      if (cachedLib && typeof cachedLib === 'object') {
        applyLibraryEntries(cachedLib);
        if (books.length) { renderLibrary(); show('library'); }
      }
      await Promise.all([aboutP, loadAll()]);
      renderLibrary();
      if (view === 'welcome') show('library');
      scanFolder();
    } catch (e) { toast(e.message || String(e), 6000); }
  }

  function signOut() {
    // Forget the session in this browser only. Revoking would also cut off the app.
    stopTicker();
    cancelRetry();
    if (cur) saveProgress({ keepalive: true });
    audio.pause(); audio.removeAttribute('src'); audio.load();
    for (const id of Object.keys(covers)) {
      covers[id].then((url) => { if (url) URL.revokeObjectURL(url); }).catch(() => {});
      delete covers[id];
    }
    if ('caches' in window) caches.delete(COVER_CACHE).catch(() => {});
    token = null; tokenExp = 0; cur = null; books = []; progress = {}; files = {}; libraryEntries = {};
    toWorker({ type: 'signout' });
    store.del('email'); store.del('progress'); store.del('library'); store.del('files'); email = null;
    $('signin').textContent = 'Sign in with Google';
    $('menu').hidden = true;
    show('welcome');
  }

  $('signin').onclick = signIn;
  $('account').onclick = (e) => { e.stopPropagation(); $('menu').hidden = !$('menu').hidden; };
  document.addEventListener('click', (e) => { if (!$('menu').hidden && !$('menu').contains(e.target)) $('menu').hidden = true; });
  $('refresh').onclick = () => act(async () => {
    $('menu').hidden = true;
    try {
      await loadAll();
      renderLibrary();
      const added = await scanFolder({ force: true });
      toast(FOLDER_SYNC && settings.libraryFolder
        ? `${books.length} book${books.length === 1 ? '' : 's'}${added ? ` · ${added} new from “${settings.libraryFolder.name}”` : ` · nothing new in “${settings.libraryFolder.name}”`}`
        : `${books.length} book${books.length === 1 ? '' : 's'} in your library`, 6000);
    } catch (e) { toast('Couldn’t refresh: ' + (e.message || e), 8000); }
  });
  $('signout').onclick = signOut;
  document.querySelectorAll('.chip').forEach((c) => c.onclick = () => {
    filter = c.dataset.filter;
    document.querySelectorAll('.chip').forEach((x) => x.classList.toggle('on', x === c));
    renderLibrary();
  });

  $('closePlayer').onclick = () => { show('library'); renderLibrary(); };
  $('playBtn').onclick = () => act(togglePlay);
  $('miniPlay').onclick = () => act(togglePlay);
  $('miniOpen').onclick = () => show('player');
  $('back10').onclick = () => act(() => skip(-10_000));
  $('fwd30').onclick = () => act(() => skip(30_000));
  $('prevCh').onclick = () => act(prevChapter);
  $('nextCh').onclick = () => act(nextChapter);
  $('pChapter').onclick = () => show('chapters');
  $('chTile').onclick = () => show('chapters');
  $('closeChapters').onclick = () => show('player');
  $('speedTile').onclick = $('sleepTile').onclick = () => { renderSheet(); $('sheet').hidden = false; };
  $('sheetDone').onclick = () => { $('sheet').hidden = true; };
  $('sheet').onclick = (e) => { if (e.target === $('sheet')) $('sheet').hidden = true; };
  $('spDown').onclick = () => setSpeed(speed - 0.05);
  $('spUp').onclick = () => setSpeed(speed + 0.05);

  const seek = $('seek');
  seek.addEventListener('input', () => {
    if (!cur) return; dragging = true;
    const b = cur.book, i = chapterAt(b, globalNow()), s = chapterStart(b, i), e = chapterEnd(b, i);
    $('tIn').textContent = clock((e - s) * seek.value / 1000);
  });
  seek.addEventListener('change', () => act(() => {
    const b = cur.book, i = chapterAt(b, globalNow()), s = chapterStart(b, i), e = chapterEnd(b, i);
    dragging = false;
    seekGlobal(s + (e - s) * seek.value / 1000);
  }));

  document.addEventListener('keydown', (e) => {
    if (!cur || e.target.matches('input, textarea, button') || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.code === 'Space') { e.preventDefault(); act(togglePlay); }
    if (e.code === 'ArrowLeft') act(() => skip(-10_000));
    if (e.code === 'ArrowRight') act(() => skip(30_000));
  });

  if ('mediaSession' in navigator) {
    const ms = navigator.mediaSession;
    const set = (a, f) => { try { ms.setActionHandler(a, f); } catch { /* unsupported */ } };
    set('play', () => play());
    set('pause', () => pause());
    set('seekbackward', () => skip(-10_000));
    set('seekforward', () => skip(30_000));
    set('previoustrack', prevChapter);
    set('nexttrack', nextChapter);
    set('seekto', (d) => { if (cur && d.seekTime != null) seekGlobal(trackOffset(cur.book, cur.track) + d.seekTime * 1000); });
  }

  // Save when the tab is hidden or closed; pick up other devices' progress when it's back.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { if (cur && (!audio.paused || Date.now() - lastSaved > 2000)) saveProgress({ keepalive: true }); }
    else pull();
  });
  window.addEventListener('pagehide', () => { if (cur && !audio.paused) saveProgress({ keepalive: true }); });
  window.addEventListener('focus', () => { pull().then(() => scanFolder()); });

  renderSheet();
  const api_ = { gsiLoaded, gsiFailed };
  // Hooks for the local end-to-end test only.
  if (location.hostname === 'localhost') api_.__test = { expireToken() { tokenExp = Date.now() - 1; tokenAt -= 3_600_000; }, save: () => saveProgress() };
  return api_;
})();
