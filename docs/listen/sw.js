// Book Driver web player: streams audio from Google Drive for the page's <audio> element.
//
// A media element can't send an Authorization header, so <audio src="stream/<fileId>?size=N">
// is answered here instead: we forward the browser's Range request to Drive with the user's
// access token and hand back a 206 the element can seek in. The token lives only in memory.

const VERSION = 4;
const MEDIA_CACHE = 'bd-media-v1';
const MAX_CHUNKS = 40; // ~80 MB local cache so moov atoms & recent audio start instantly
const CHUNK = 2 * 1024 * 1024; // cap each Range response to 2 MB so the SW never holds a long-lived stream
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let token = null;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k.startsWith('bd-media-') && k !== MEDIA_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (e) => {
  const m = e.data || {};
  if (m.type === 'token') token = m.token;
  if (m.type === 'signout') { token = null; caches.delete(MEDIA_CACHE).catch(() => {}); }
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  const at = url.pathname.indexOf('/stream/');
  if (at < 0 || url.origin !== self.location.origin) return;
  const fileId = decodeURIComponent(url.pathname.slice(at + '/stream/'.length));
  const size = Number(url.searchParams.get('size')) || null;
  e.respondWith(stream(fileId, size, e.request, e));
});

async function askForToken() {
  // The worker may have been restarted and lost the token: ask an open page for it.
  const pages = await self.clients.matchAll({ type: 'window' });
  for (const page of pages) {
    const t = await new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = (ev) => resolve(ev.data && ev.data.token);
      page.postMessage({ type: 'need-token' }, [ch.port2]);
      setTimeout(() => resolve(null), 2000);
    });
    if (t) return t;
  }
  return null;
}

async function putChunk(key, res) {
  try {
    const cache = await caches.open(MEDIA_CACHE);
    await cache.put(key, res);
    const keys = await cache.keys();
    while (keys.length > MAX_CHUNKS) await cache.delete(keys.shift());
  } catch { /* aborted stream or quota full: ignore */ }
}

async function stream(fileId, size, request, event) {
  if (!token) token = await askForToken();
  if (!token) return new Response('Not signed in', { status: 401 });

  const m = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get('Range') || '');
  const start = m ? Number(m[1]) : 0;
  if (size && start >= size) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  }
  let end = m && m[2] ? Number(m[2]) : (size ? size - 1 : null);
  if (size) end = Math.min(end ?? size - 1, start + CHUNK - 1, size - 1);
  const range = end != null ? `bytes=${start}-${end}` : `bytes=${start}-`;

  const cacheKey = (size && end != null && (end - start + 1) <= CHUNK)
    ? new Request(`${self.location.origin}/__bd_chunk__/${encodeURIComponent(fileId)}/${start}-${end}`)
    : null;
  if (cacheKey) {
    try {
      const cache = await caches.open(MEDIA_CACHE);
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch { /* cache unavailable */ }
  }

  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
  let res;
  let refreshed = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (request.signal && request.signal.aborted) return new Response(null, { status: 499 });
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Range: range },
        signal: request.signal,
      });
    } catch (err) {
      if (request.signal && request.signal.aborted) return new Response(null, { status: 499 });
      if (attempt < 2) { await sleep(500 * (attempt + 1)); continue; }
      return new Response('Network error', { status: 503 });
    }
    if (res.status === 401 && !refreshed) {
      refreshed = true;
      const stale = token;
      const fresh = await askForToken();
      if (fresh && fresh !== stale) { token = fresh; attempt--; continue; }
      token = null;
      notifyPages({ type: 'auth-expired' });
      return new Response(await res.text(), { status: 401 });
    }
    if (RETRY_STATUS.has(res.status) && attempt < 2) {
      await sleep(500 * (attempt + 1));
      continue;
    }
    break;
  }
  if (!res || !res.ok) return new Response(res ? await res.text() : 'Network error', { status: res ? res.status : 503 });

  // Drive's CORS response doesn't expose Content-Range, so rebuild the headers we know.
  const headers = new Headers();
  headers.set('Content-Type', res.headers.get('Content-Type') || 'audio/mp4');
  headers.set('Accept-Ranges', 'bytes');
  if (res.status === 206 && size) {
    const last = end != null ? end : size - 1;
    headers.set('Content-Range', `bytes ${start}-${last}/${size}`);
    headers.set('Content-Length', String(last - start + 1));
  } else {
    const len = res.headers.get('Content-Length');
    if (len) headers.set('Content-Length', len);
  }
  const out = new Response(res.body, { status: res.status === 206 ? 206 : 200, headers });
  if (cacheKey && res.status === 206) event.waitUntil(putChunk(cacheKey, out.clone()));
  return out;
}

async function notifyPages(msg) {
  for (const page of await self.clients.matchAll({ type: 'window' })) page.postMessage(msg);
}
