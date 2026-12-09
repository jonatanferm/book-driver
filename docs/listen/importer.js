/*
 * Book Driver importer for the web player: turns audio files in Drive into books, the same
 * way the Android app does (drive/LibraryScanner.kt, media/Mp4Parser.kt, media/Mp3Probe.kt,
 * data/Models.kt). Keep the two in step: book ids, titles and chapters must come out the
 * same on both sides, or the app and the website would disagree about which book is which.
 *
 * Works in the browser (window.BDImport) and in Node (module.exports) for tests.
 */
'use strict';

(function (root) {
  // ---- byte helpers ------------------------------------------------------------------
  const u8 = (b, i) => b[i];
  const u16 = (b, i) => (b[i] << 8) | b[i + 1];
  const u32 = (b, i) => ((b[i] * 0x1000000) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]));
  const u64 = (b, i) => u32(b, i) * 0x100000000 + u32(b, i + 4);
  const fourcc = (b, i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
  const UTF8_DEC = new TextDecoder('utf-8');
  const UTF16BE_DEC = new TextDecoder('utf-16be');
  const UTF16LE_DEC = new TextDecoder('utf-16le');
  const utf8 = (b, s, e) => UTF8_DEC.decode(b.subarray(s, e));

  async function mapPool(items, concurrency, fn) {
    const out = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    });
    await Promise.all(workers);
    return out;
  }

  /** Random access over a file with a small block cache, like the app's RangeSource. */
  class RangeSource {
    constructor(fetchRange, size) {
      this.fetchRange = fetchRange; // (offset, length) => Promise<Uint8Array>
      this.size = size;
      this.blocks = new Map();
      this.requests = 0;
    }
    async read(offset, length) {
      if (offset >= this.size || length <= 0) return new Uint8Array(0);
      const len = Math.min(length, this.size - offset);
      if (len > BIG_READ) { this.requests++; return this.fetchRange(offset, len); }
      const out = new Uint8Array(len);
      let pos = 0;
      while (pos < len) {
        const abs = offset + pos;
        const start = abs - (abs % BLOCK);
        let block = this.blocks.get(start);
        if (!block) {
          this.requests++;
          block = await this.fetchRange(start, Math.min(BLOCK, this.size - start));
          this.blocks.set(start, block);
          if (this.blocks.size > MAX_BLOCKS) this.blocks.delete(this.blocks.keys().next().value);
        }
        const inBlock = abs - start;
        const n = Math.min(len - pos, block.length - inBlock);
        if (n <= 0) break;
        out.set(block.subarray(inBlock, inBlock + n), pos);
        pos += n;
      }
      return pos === len ? out : out.slice(0, pos);
    }
  }
  const BLOCK = 64 * 1024, BIG_READ = 256 * 1024, MAX_BLOCKS = 32;

  // ---- MP4 / M4B -------------------------------------------------------------------
  const MAX_UDTA = 16 * 1024 * 1024, MAX_TABLE = 512 * 1024, MAX_SPAN = 2 * 1024 * 1024;

  async function parseMp4(src) {
    async function header(off, limit) {
      if (off + 8 > limit) return null;
      const h = await src.read(off, 16);
      if (h.length < 8) return null;
      let size = u32(h, 0); const type = fourcc(h, 4); let hl = 8;
      if (size === 1) { if (h.length < 16) return null; size = u64(h, 8); hl = 16; } else if (size === 0) size = limit - off;
      if (size < hl || off + size > limit + 8) return null;
      return { type, start: off, hl, size, payload: off + hl, end: off + size, payloadSize: size - hl };
    }
    async function children(start, end) {
      const out = []; let off = start;
      while (off < end) { const b = await header(off, end); if (!b) break; out.push(b); off = b.end; if (out.length > 10000) break; }
      return out;
    }
    const read = (b, max) => src.read(b.payload, Math.min(b.payloadSize, max));
    function forEachBox(b, start, end, fn) {
      let i = start;
      while (i + 8 <= end) {
        let size = u32(b, i), hl = 8;
        if (size === 1 && i + 16 <= end) { size = u64(b, i + 8); hl = 16; }
        if (size === 0) size = end - i;
        if (size < hl || i + size > end) break;
        fn(fourcc(b, i + 4), i + hl, size - hl);
        i += size;
      }
    }

    const top = await children(0, src.size);
    const moov = top.find((b) => b.type === 'moov');
    if (!moov) throw new Error('Not an MP4 file (no moov box)');
    const kids = await children(moov.payload, moov.end);

    let durationMs = 0;
    const mvhd = kids.find((b) => b.type === 'mvhd');
    if (mvhd) {
      const p = await read(mvhd, 64); const v1 = p[0] === 1;
      const ts = v1 ? u32(p, 20) : u32(p, 12), d = v1 ? u64(p, 24) : u32(p, 16);
      if (ts > 0) durationMs = Math.floor(d * 1000 / ts);
    }

    let chapters = []; const tags = {}; let cover = null;
    const udta = kids.find((b) => b.type === 'udta');
    if (udta && udta.payloadSize < MAX_UDTA) {
      const bytes = await src.read(udta.payload, udta.payloadSize);
      forEachBox(bytes, 0, bytes.length, (type, s, l) => {
        if (type === 'chpl') chapters = parseChpl(bytes, s, l);
        if (type === 'meta') parseMeta(bytes, s, l);
      });
    }
    function parseChpl(b, start, len) {
      const end = start + len; let i = start;
      const version = b[i]; i += 4; if (version !== 0) i += 4;
      const count = b[i]; i += 1;
      const out = [];
      for (let k = 0; k < count; k++) {
        if (i + 9 > end) break;
        const t = u64(b, i); i += 8; const n = b[i]; i += 1;
        if (i + n > end) break;
        out.push([Math.floor(t / 10000), utf8(b, i, i + n).trim()]); i += n;
      }
      return out;
    }
    function parseMeta(b, start, len) {
      const off = (start + 8 <= b.length && fourcc(b, start + 4) === 'hdlr') ? 0 : 4;
      forEachBox(b, start + off, start + len, (type, s, l) => {
        if (type !== 'ilst') return;
        forEachBox(b, s, s + l, (key, is, il) => {
          forEachBox(b, is, is + il, (dt, ds, dl) => {
            if (dt !== 'data' || dl < 8) return;
            const kind = u32(b, ds) & 0xFFFFFF, vs = ds + 8, vl = dl - 8;
            if (key === '©nam' || key === '©alb' || key === '©ART' || key === 'aART' || key === '©grp' || key === 'covr') {
              if (key === 'covr') { if (vl > 0) cover = b.slice(vs, vs + vl); }
              else if (kind === 1 && vl > 0) tags[key] = utf8(b, vs, vs + vl).trim();
            }
          });
        });
      });
    }

    if (!chapters.length) chapters = await quickTimeChapters().catch(() => []);
    async function quickTimeChapters() {
      const traks = [];
      for (const t of kids.filter((b) => b.type === 'trak')) { const s = await shallowTrak(t); if (s) traks.push(s); }
      const chapIds = new Set(traks.flatMap((t) => t.chapRefs));
      const text = traks.find((t) => chapIds.has(t.id));
      if (!text || !text.stbl || text.timescale <= 0) return [];
      const tables = {}; for (const b of await children(text.stbl.payload, text.stbl.end)) tables[b.type] = b;
      if (!tables.stts || !tables.stsz || !tables.stsc || !(tables.stco || tables.co64)) return [];
      const stts = await read(tables.stts, MAX_TABLE), stsz = await read(tables.stsz, MAX_TABLE), stsc = await read(tables.stsc, MAX_TABLE);
      const co64 = !!tables.co64, stco = await read(tables.stco || tables.co64, MAX_TABLE);
      const starts = []; let t = 0;
      for (let e = 0; e < u32(stts, 4); e++) { const n = u32(stts, 8 + e * 8), delta = u32(stts, 12 + e * 8); for (let k = 0; k < n; k++) { starts.push(t); t += delta; } }
      const count = starts.length;
      if (count === 0 || count > 2000) return [];
      const fixed = u32(stsz, 4);
      const sizes = Array.from({ length: count }, (_, i) => fixed !== 0 ? fixed : u32(stsz, 12 + i * 4));
      const chunks = u32(stco, 4);
      const chunkOff = Array.from({ length: chunks }, (_, i) => co64 ? u64(stco, 8 + i * 8) : u32(stco, 8 + i * 4));
      const runs = Array.from({ length: u32(stsc, 4) }, (_, e) => [u32(stsc, 8 + e * 12), u32(stsc, 12 + e * 12)]);
      const offsets = new Array(count); let sample = 0;
      for (let c = 0; c < chunks; c++) {
        let per = 1; for (const r of runs) if (r[0] <= c + 1) per = r[1];
        let off = chunkOff[c];
        for (let k = 0; k < per && sample < count; k++) { offsets[sample] = off; off += sizes[sample]; sample++; }
      }
      const lo = Math.min(...offsets), hi = Math.max(...offsets.map((o, i) => o + sizes[i]));
      const span = hi - lo <= MAX_SPAN ? await src.read(lo, hi - lo) : null;
      const out = [];
      for (let i = 0; i < count; i++) {
        const bytes = span ? span.slice(offsets[i] - lo, Math.min(span.length, offsets[i] - lo + sizes[i]))
          : await src.read(offsets[i], Math.min(sizes[i], 4096));
        out.push([Math.floor(starts[i] * 1000 / text.timescale), decodeTextSample(bytes, i)]);
      }
      return out;
    }
    function decodeTextSample(b, i) {
      if (b.length < 2) return `Chapter ${i + 1}`;
      const n = Math.min(u16(b, 0), b.length - 2);
      if (n <= 0) return `Chapter ${i + 1}`;
      const s = (n >= 2 && b[2] === 0xFE && b[3] === 0xFF)
        ? UTF16BE_DEC.decode(b.subarray(4, 2 + n)) : utf8(b, 2, 2 + n);
      return s.trim() || `Chapter ${i + 1}`;
    }
    async function shallowTrak(trak) {
      const k = await children(trak.payload, trak.end);
      const tkhdBox = k.find((b) => b.type === 'tkhd'); if (!tkhdBox) return null;
      const tkhd = await read(tkhdBox, 128);
      const id = tkhd[0] === 1 ? u32(tkhd, 20) : u32(tkhd, 12);
      const chapRefs = [];
      const tref = k.find((b) => b.type === 'tref');
      if (tref) for (const ref of await children(tref.payload, tref.end)) {
        if (ref.type !== 'chap') continue;
        const p = await read(ref, 1024); for (let i = 0; i < Math.floor(p.length / 4); i++) chapRefs.push(u32(p, i * 4));
      }
      let timescale = 0, stbl = null;
      const mdia = k.find((b) => b.type === 'mdia');
      if (mdia) for (const b of await children(mdia.payload, mdia.end)) {
        if (b.type === 'mdhd') { const p = await read(b, 64); timescale = p[0] === 1 ? u32(p, 20) : u32(p, 12); }
        if (b.type === 'minf') stbl = (await children(b.payload, b.end)).find((x) => x.type === 'stbl') || null;
      }
      return { id, timescale, chapRefs, stbl };
    }

    return {
      durationMs, title: tags['©nam'] || null, album: tags['©alb'] || null, artist: tags['©ART'] || null,
      albumArtist: tags.aART || null, grouping: tags['©grp'] || null,
      chapters: chapters.sort((a, b) => a[0] - b[0]), cover,
    };
  }

  // ---- MP3 -------------------------------------------------------------------------
  const BITRATE_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const BITRATE_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
  const SR = { 3: [44100, 48000, 32000, 0], 2: [22050, 24000, 16000, 0], 0: [11025, 12000, 8000, 0] };
  const TEXT_FRAMES = new Set(['TIT2', 'TALB', 'TPE1', 'TPE2', 'TRCK']);
  const syncsafe = (b, i) => (b[i] << 21) | (b[i + 1] << 14) | (b[i + 2] << 7) | b[i + 3];

  function decodeId3Text(b, start, len) {
    if (len < 2) return null;
    const enc = b[start], raw = b.subarray(start + 1, start + len);
    let s;
    if (enc === 0) s = Array.from(raw, (c) => String.fromCharCode(c)).join('');
    else if (enc === 1) {
      const le = raw[0] === 0xFF && raw[1] === 0xFE;
      const body = (raw[0] === 0xFF && raw[1] === 0xFE) || (raw[0] === 0xFE && raw[1] === 0xFF) ? raw.subarray(2) : raw;
      s = (le ? UTF16LE_DEC : UTF16BE_DEC).decode(body);
    } else if (enc === 2) s = UTF16BE_DEC.decode(raw);
    else s = UTF8_DEC.decode(raw);
    s = s.replace(/^[\u0000 ]+|[\u0000 ]+$/g, '').split('\u0000')[0];
    return s.trim() ? s : null;
  }
  function apicData(b, start, len) {
    const end = start + len, enc = b[start]; let i = start + 1;
    while (i < end && b[i] !== 0) i++;
    i += 2;
    if (enc === 1 || enc === 2) { while (i + 1 < end && !(b[i] === 0 && b[i + 1] === 0)) i += 2; i += 2; }
    else { while (i < end && b[i] !== 0) i++; i += 1; }
    return i < end ? b.slice(i, end) : null;
  }
  async function probeMp3(src, wantCover) {
    const head = await src.read(0, 10);
    let audioStart = 0; const tags = {}; let cover = null;
    if (head.length >= 10 && fourcc(head, 0).startsWith('ID3')) {
      const major = head[3], flags = head[5], tagSize = syncsafe(head, 6);
      audioStart = 10 + tagSize + ((flags & 0x10) ? 10 : 0);
      if (major === 3 || major === 4) {
        const tag = await src.read(10, wantCover ? Math.min(tagSize, 4 * 1024 * 1024) : Math.min(tagSize, 64 * 1024));
        let i = 0;
        while (i + 10 <= tag.length) {
          const id = fourcc(tag, i);
          if (id.charCodeAt(0) === 0) break;
          const size = major === 4 ? syncsafe(tag, i + 4) : u32(tag, i + 4);
          const s = i + 10;
          if (size <= 0 || s + size > tag.length) break;
          if (TEXT_FRAMES.has(id)) { const v = decodeId3Text(tag, s, size); if (v != null) tags[id] = v; }
          else if (id === 'APIC' && wantCover) { const c = apicData(tag, s, size); if (c) cover = c; }
          i = s + size;
        }
      }
    }
    let durationMs = 0;
    try { durationMs = await mp3Duration(src, audioStart); } catch { durationMs = 0; }
    return { durationMs, title: tags.TIT2 || null, album: tags.TALB || null, artist: tags.TPE1 || null, albumArtist: tags.TPE2 || null, cover };
  }
  async function mp3Duration(src, audioStart) {
    const buf = await src.read(audioStart, 8192);
    const valid = (i) => { const b1 = buf[i + 1], b2 = buf[i + 2]; return ((b1 >> 1) & 3) === 1 && ((b1 >> 3) & 3) !== 1 && ((b2 >> 4) & 0xF) >= 1 && ((b2 >> 4) & 0xF) <= 14 && ((b2 >> 2) & 3) !== 3; };
    let f = -1;
    for (let i = 0; i < buf.length - 4; i++) if (buf[i] === 0xFF && (buf[i + 1] & 0xE0) === 0xE0 && valid(i)) { f = i; break; }
    if (f < 0) return 0;
    const b1 = buf[f + 1], b2 = buf[f + 2], b3 = buf[f + 3];
    const vb = (b1 >> 3) & 3, mpeg1 = vb === 3;
    const kbps = (mpeg1 ? BITRATE_V1 : BITRATE_V2)[(b2 >> 4) & 0xF];
    const sr = SR[vb][(b2 >> 2) & 3];
    const mono = ((b3 >> 6) & 3) === 3, spf = mpeg1 ? 1152 : 576;
    const side = mpeg1 ? (mono ? 17 : 32) : (mono ? 9 : 17);
    const x = f + 4 + side;
    if (x + 12 <= buf.length && (fourcc(buf, x) === 'Xing' || fourcc(buf, x) === 'Info') && (u32(buf, x + 4) & 1)) {
      const frames = u32(buf, x + 8); if (frames > 0) return Math.floor(frames * spf * 1000 / sr);
    }
    const v = f + 36;
    if (v + 18 <= buf.length && fourcc(buf, v) === 'VBRI') { const frames = u32(buf, v + 14); if (frames > 0) return Math.floor(frames * spf * 1000 / sr); }
    if (kbps <= 0) return 0;
    return Math.floor((src.size - audioStart - f) * 8 / kbps);
  }

  // ---- naming rules (data/Models.kt Library) ---------------------------------------
  const stripExtension = (n) => n.replace(/\.[A-Za-z0-9]{2,4}$/, '');
  const prettyTrackName = (n, i) => stripExtension(n).replace(/^\s*\d+[\s._-]*/, '').trim() || `Part ${i + 1}`;
  const BOOK_N = /^(.*?)[\s,:–-]*\(?\b(?:Book|Bok|Volume|Vol\.?)\s*(\d+(?:\.\d+)?)\)?\s*$/i;
  function splitSeriesIndex(title) {
    const t = title.trim(), m = BOOK_N.exec(t);
    if (!m) return [t, null];
    const clean = m[1].trim().replace(/[,:\-–]+$/, '').trim();
    return [clean || t, m[2]];
  }
  function stripSeriesSuffix(title, series) {
    if (!series || !series.trim()) return title;
    for (const sep of [' - ', ' – ', ': ', ' — ', ', ']) {
      const suffix = sep + series;
      if (title.length > suffix.length + 1 && title.toLowerCase().endsWith(suffix.toLowerCase())) return title.slice(0, -suffix.length).trim();
    }
    return title;
  }
  /** "Chapter 2" < "Chapter 10" (drive/LibraryScanner.kt NaturalOrder). */
  function naturalCompare(a, b) {
    const ca = a.toLowerCase().match(/\d+|\D+/g) || [], cb = b.toLowerCase().match(/\d+|\D+/g) || [];
    for (let i = 0; i < Math.min(ca.length, cb.length); i++) {
      const x = ca[i], y = cb[i];
      let c;
      if (/\d/.test(x[0]) && /\d/.test(y[0])) {
        const nx = x.replace(/^0+/, ''), ny = y.replace(/^0+/, '');
        c = nx.length !== ny.length ? nx.length - ny.length : (nx < ny ? -1 : nx > ny ? 1 : 0);
      } else c = x < y ? -1 : x > y ? 1 : 0;
      if (c !== 0) return c;
    }
    return ca.length - cb.length;
  }

  // ---- which files, which books -----------------------------------------------------
  const AUDIO_EXT = ['.mp3', '.m4a', '.m4b', '.aac', '.ogg', '.opus', '.flac', '.wav'];
  const hasAudioExt = (f) => AUDIO_EXT.some((e) => f.name.toLowerCase().endsWith(e));
  const isAudio = (f) => (f.mimeType || '').startsWith('audio/') || f.mimeType === 'video/mp4' || hasAudioExt(f);
  const isStandalone = (f) => f.name.toLowerCase().endsWith('.m4b') || ['audio/x-m4b', 'audio/m4b'].includes(f.mimeType) ||
    (!hasAudioExt(f) && ['audio/mp4', 'video/mp4', 'audio/x-m4a'].includes(f.mimeType));
  const isMp4Name = (t) => /\.(m4b|m4a|mp4)$/i.test(t.name) || ['audio/mp4', 'audio/x-m4b', 'audio/m4b', 'audio/x-m4a', 'video/mp4'].includes(t.mimeType);

  /** Every .m4b is its own book; other audio files in the same folder make one book. */
  function groupFiles(files) {
    const byParent = new Map();
    for (const f of files) { const k = (f.parents && f.parents[0]) || ''; if (!byParent.has(k)) byParent.set(k, []); byParent.get(k).push(f); }
    const out = [];
    for (const inFolder of byParent.values()) {
      const rest = [];
      for (const f of inFolder) (isStandalone(f) ? out.push([f]) : rest.push(f));
      if (rest.length) out.push(rest.sort((a, b) => naturalCompare(a.name, b.name)));
    }
    return out;
  }

  /**
   * Probe a group of files and build the book exactly like BookImporter.probe does.
   * `openSource(file)` returns a RangeSource; `parentName` is the folder the files are in.
   */
  async function buildBook(group, openSource, parentName, now = Date.now()) {
    const first = group[0];
    const [phTitle, phIndex] = splitSeriesIndex(group.length === 1 ? stripExtension(first.name) : prettyTrackName(first.name, 0));
    const probed = await mapPool(group, 4, async (f, i) => {
      const src = openSource(f);
      const t = { fileId: f.id, name: f.name, mimeType: f.mimeType, size: Number(f.size) || 0, durationMs: 0 };
      const head = await src.read(0, 12);
      const mp4 = head.length >= 8 ? fourcc(head, 4) === 'ftyp' : isMp4Name(t);
      if (mp4) {
        const info = await parseMp4(src);
        t.durationMs = info.durationMs;
        return {
          track: t,
          chapters: info.chapters.map(([start, name]) => ({ title: name, trackIndex: i, startMs: start })),
          meta: i === 0 ? info : null,
        };
      } else {
        const info = await probeMp3(src, i === 0);
        t.durationMs = info.durationMs;
        return { track: t, chapters: [], meta: i === 0 ? info : null };
      }
    });
    const tracks = probed.map((r) => r.track);
    const chapters = probed.flatMap((r) => r.chapters);
    const meta = probed[0] && probed[0].meta;
    const title = meta ? meta.title : null;
    const album = meta ? meta.album : null;
    const artist = meta ? (meta.artist || meta.albumArtist) : null;
    const grouping = meta ? (meta.grouping || null) : null;
    const cover = meta ? meta.cover : null;
    const pName = parentName && parentName !== 'My Drive' ? parentName : null;
    const single = tracks.length === 1;
    const raw = ((single ? (title || album) : (album || pName)) || '').trim() ? (single ? (title || album) : (album || pName)) : null;
    const [cleanTitle, idx] = raw ? splitSeriesIndex(raw) : [phTitle, phIndex];
    const series = grouping || (pName && single && pName.toLowerCase() !== cleanTitle.toLowerCase() ? pName : null);
    const hasCover = !!(cover && cover.length > 1024);
    return {
      book: {
        id: first.id,
        title: stripSeriesSuffix(cleanTitle, series),
        author: artist || null,
        series: series || null,
        seriesIndex: idx || phIndex || null,
        tracks, chapters,
        coverFile: hasCover ? `${first.id}.img` : null,
        addedAt: now, status: 'READY', error: null, updatedAt: now,
      },
      cover: hasCover ? cover : null,
    };
  }

  /** Newest entry per book id wins (drive/LibrarySync.kt mergeLibrary). */
  function mergeLibrary(local, remote) {
    const merged = {}, remoteWins = [];
    for (const id of new Set([...Object.keys(local), ...Object.keys(remote)])) {
      const l = local[id], r = remote[id];
      if (!r) merged[id] = l;
      else if (!l) { if (r.book) remoteWins.push(id); merged[id] = r; }
      else if (r.updatedAt > l.updatedAt) { remoteWins.push(id); merged[id] = r; }
      else merged[id] = l;
    }
    return { merged, remoteWins };
  }

  const api = { RangeSource, parseMp4, probeMp3, splitSeriesIndex, stripSeriesSuffix, prettyTrackName, stripExtension,
    naturalCompare, isAudio, isStandalone, groupFiles, buildBook, mergeLibrary };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.BDImport = api;
})(typeof window !== 'undefined' ? window : globalThis);
