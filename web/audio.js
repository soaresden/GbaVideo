// audio.js — extraction du son d'une vidéo sans la charger entièrement en mémoire.
// MP4 / MOV / M4V : on lit les tables de la piste son, on envoie les paquets un par un
// au décodeur du navigateur (WebCodecs) et on rééchantillonne au fil de l'eau.
// Autres formats (WebM, MKV…) : repli sur decodeAudioData si le fichier n'est pas trop gros.

const FALLBACK_MAX = 400 * 1024 * 1024;

/**
 * Décode la piste son de `file` en mono 16 bits à `rate` Hz.
 * `range` ({ from, to } en secondes) : ne décode que ce passage (aperçu).
 * @returns {Promise<{pcm: Int16Array, peak: number, start: number}>}
 *   peak : 0..1 (normalisation) · start : instant (s) du premier échantillon de pcm
 */
export async function decodeAudioTrack(file, rate, onProgress = () => {}, range = null) {
  let track = tracks.get(file);
  if (track === undefined) {
    try { track = await readMp4AudioTrack(file); } catch (err) { console.warn('démultiplexage MP4 impossible :', err.message); track = null; }
    tracks.set(file, track);
  }
  if (track === 'none') throw new Error('pas de piste son');
  if (track && typeof AudioDecoder !== 'undefined') {
    const cfg = { codec: track.codec, sampleRate: track.sampleRate, numberOfChannels: track.channels };
    if (track.description) cfg.description = track.description;
    const sup = await AudioDecoder.isConfigSupported(cfg).catch(() => ({ supported: false }));
    if (sup.supported) return decodeWithWebCodecs(file, track, cfg, rate, onProgress, range);
    console.warn('codec son non pris en charge par WebCodecs :', track.codec);
  }
  if (file.size > FALLBACK_MAX) throw new Error('son illisible dans le navigateur pour un fichier aussi gros (utilise tools/convert.mjs)');
  return { ...(await decodeWithAudioContext(file, rate)), start: 0 };
}
const tracks = new WeakMap();   // fichier → description de la piste son (lue une seule fois)

// ───────────────────────── MP4 : lecture des boîtes ─────────────────────────
async function readBytes(file, start, end) { return new Uint8Array(await file.slice(start, end).arrayBuffer()); }

/** Trouve la boîte « moov » au premier niveau (elle peut être au début ou à la fin du fichier). */
async function findMoov(file) {
  let pos = 0;
  while (pos + 8 <= file.size) {
    const h = await readBytes(file, pos, Math.min(file.size, pos + 16));
    const dv = new DataView(h.buffer);
    let size = dv.getUint32(0);
    const type = String.fromCharCode(h[4], h[5], h[6], h[7]);
    let hdr = 8;
    if (size === 1) { size = Number(dv.getBigUint64(8)); hdr = 16; } else if (size === 0) size = file.size - pos;
    if (size < hdr) throw new Error('boîte invalide');
    if (pos === 0 && type !== 'ftyp' && type !== 'moov' && type !== 'wide' && type !== 'free' && type !== 'mdat' && type !== 'skip') throw new Error('pas un MP4');
    if (type === 'moov') return readBytes(file, pos + hdr, pos + size);
    pos += size;
  }
  throw new Error('pas de boîte moov');
}

function* boxes(b, start = 0, end = b.length) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p), hdr = 8;
    const type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
    if (size === 1) { size = Number(dv.getBigUint64(p + 8)); hdr = 16; } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) return;
    yield { type, start: p + hdr, end: p + size };
    p += size;
  }
}
const child = (b, box, type) => { for (const c of boxes(b, box.start, box.end)) if (c.type === type) return c; return null; };
const path = (b, box, ...types) => { let x = box; for (const t of types) { x = x && child(b, x, t); } return x; };

/** Lit la description de la première piste son et l'emplacement de chacun de ses paquets. */
async function readMp4AudioTrack(file) {
  const m = await findMoov(file);
  const dv = new DataView(m.buffer, m.byteOffset, m.byteLength);
  const root = { start: 0, end: m.length };
  let any = false;
  for (const trak of boxes(m)) {
    if (trak.type !== 'trak') continue;
    any = true;
    const mdia = child(m, trak, 'mdia');
    const hdlr = mdia && child(m, mdia, 'hdlr');
    if (!hdlr || String.fromCharCode(...m.subarray(hdlr.start + 8, hdlr.start + 12)) !== 'soun') continue;
    const mdhd = child(m, mdia, 'mdhd');
    const timescale = m[mdhd.start] === 1 ? dv.getUint32(mdhd.start + 20) : dv.getUint32(mdhd.start + 12);
    const stbl = path(m, mdia, 'minf', 'stbl');
    const stsd = child(m, stbl, 'stsd');
    // première entrée de description
    const e0 = stsd.start + 8;
    const fmt = String.fromCharCode(m[e0 + 4], m[e0 + 5], m[e0 + 6], m[e0 + 7]);
    const body = e0 + 8;
    const ver = dv.getUint16(body + 8);
    let channels = dv.getUint16(body + 16);
    let sampleRate = dv.getUint32(body + 24) >>> 16;
    let ext = body + 28;
    if (ver === 1) ext += 16;
    else if (ver === 2) { ext += 36; sampleRate = Math.round(dv.getFloat64(body + 32)); channels = dv.getUint32(body + 40); }
    const entryEnd = e0 + dv.getUint32(e0);
    let codec = null, description = null;
    if (fmt === 'mp4a') {
      let esds = null;
      for (const c of boxes(m, ext, entryEnd)) if (c.type === 'esds') esds = c;
      if (!esds) for (const c of boxes(m, ext, entryEnd)) if (c.type === 'wave') esds = child(m, c, 'esds');
      if (!esds) throw new Error('esds absent');
      const es = parseEsds(m.subarray(esds.start + 4, esds.end));
      if (es.oti === 0x40 || es.oti === 0x66 || es.oti === 0x67) {
        description = es.asc;
        const aot = es.asc ? (es.asc[0] >> 3) : 2;
        codec = `mp4a.40.${aot === 31 ? 2 : aot}`;
        if (es.asc) { // vraie fréquence / nombre de canaux d'après l'AudioSpecificConfig
          const sfi = ((es.asc[0] & 7) << 1) | (es.asc[1] >> 7);
          const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
          if (rates[sfi]) sampleRate = rates[sfi];
          const ch = (es.asc[1] >> 3) & 15;
          if (ch >= 1 && ch <= 2) channels = ch;
        }
      } else if (es.oti === 0x69 || es.oti === 0x6B) codec = 'mp3';
      else throw new Error('codec mp4a inconnu ' + es.oti);
    } else if (fmt === '.mp3') codec = 'mp3';
    else if (fmt === 'Opus') {
      const dops = [...boxes(m, ext, entryEnd)].find((c) => c.type === 'dOps');
      codec = 'opus';
      if (dops) description = opusHead(m.subarray(dops.start, dops.end));
      sampleRate = 48000;
    } else throw new Error('format son ' + fmt + ' non géré');

    // tables d'échantillons
    const stsz = child(m, stbl, 'stsz'), stsc = child(m, stbl, 'stsc');
    const stco = child(m, stbl, 'stco'), co64 = child(m, stbl, 'co64'), stts = child(m, stbl, 'stts');
    if (!stsz || !stsc || (!stco && !co64)) throw new Error('tables absentes (MP4 fragmenté ?)');
    const n = dv.getUint32(stsz.start + 8), fixed = dv.getUint32(stsz.start + 4);
    const sizes = new Uint32Array(n);
    for (let i = 0; i < n; i++) sizes[i] = fixed || dv.getUint32(stsz.start + 12 + i * 4);
    const nChunks = dv.getUint32((stco || co64).start + 4);
    const chunkOff = new Float64Array(nChunks);
    for (let i = 0; i < nChunks; i++) chunkOff[i] = stco ? dv.getUint32(stco.start + 8 + i * 4) : Number(dv.getBigUint64(co64.start + 8 + i * 8));
    const ns = dv.getUint32(stsc.start + 4);
    const offsets = new Float64Array(n);
    let s = 0;
    for (let k = 0; k < ns; k++) {
      const first = dv.getUint32(stsc.start + 8 + k * 12) - 1, per = dv.getUint32(stsc.start + 12 + k * 12);
      const last = k + 1 < ns ? dv.getUint32(stsc.start + 8 + (k + 1) * 12) - 1 : nChunks;
      for (let c = first; c < last && s < n; c++) {
        let o = chunkOff[c];
        for (let j = 0; j < per && s < n; j++) { offsets[s] = o; o += sizes[s]; s++; }
      }
    }
    // durées (stts) → horodatage de chaque paquet
    const times = new Float64Array(n);
    if (stts) {
      const ne = dv.getUint32(stts.start + 4); let t = 0, i = 0;
      for (let k = 0; k < ne; k++) {
        const cnt = dv.getUint32(stts.start + 8 + k * 8), d = dv.getUint32(stts.start + 12 + k * 8);
        for (let j = 0; j < cnt && i < n; j++) { times[i++] = t; t += d; }
      }
    }
    // liste d'édition : début réel du son (saute le « préchauffage » de l'encodeur)
    let skip = 0;
    const elst = path(m, trak, 'edts', 'elst');
    if (elst) {
      const v = m[elst.start], cnt = dv.getUint32(elst.start + 4);
      for (let k = 0; k < cnt; k++) {
        const mt = v === 1 ? Number(dv.getBigInt64(elst.start + 8 + k * 20 + 8)) : dv.getInt32(elst.start + 8 + k * 12 + 4);
        if (mt >= 0) { skip = mt / timescale; break; }
      }
    }
    return { codec, description, sampleRate, channels: Math.max(1, Math.min(8, channels)), timescale, sizes, offsets, times, skip };
  }
  if (any) return 'none';
  throw new Error('aucune piste');
}

function descLen(b, p) { let len = 0, i = 0; for (; i < 4; i++) { const c = b[p + i]; len = (len << 7) | (c & 0x7F); if (!(c & 0x80)) break; } return { len, hdr: i + 1 }; }
function parseEsds(b) {
  let p = 0, oti = 0, asc = null;
  if (b[p] !== 0x03) throw new Error('esds');
  let l = descLen(b, p + 1); p += 1 + l.hdr;
  const flags = b[p + 2]; p += 3;
  if (flags & 0x80) p += 2;
  if (flags & 0x40) p += 1 + b[p];
  if (flags & 0x20) p += 2;
  if (b[p] === 0x04) {
    l = descLen(b, p + 1); const dcd = p + 1 + l.hdr, dend = dcd + l.len;
    oti = b[dcd];
    let q = dcd + 13;
    if (q < dend && b[q] === 0x05) { const l5 = descLen(b, q + 1); asc = b.slice(q + 1 + l5.hdr, q + 1 + l5.hdr + l5.len); }
  }
  return { oti, asc };
}
function opusHead(d) {
  // dOps (gros-boutiste) → en-tête OpusHead (petit-boutiste) attendu par WebCodecs
  const h = new Uint8Array(19 + (d[10] ? 2 + d[1] : 0));
  h.set([79, 112, 117, 115, 72, 101, 97, 100, 1, d[1]]);
  h[10] = d[3]; h[11] = d[2];
  h[12] = d[7]; h[13] = d[6]; h[14] = d[5]; h[15] = d[4];
  h[16] = d[9]; h[17] = d[8]; h[18] = d[10];
  if (d[10]) h.set(d.subarray(11, 13 + d[1]), 19);
  return h;
}

// ───────────────────────── Décodage + rééchantillonnage en continu ─────────────────────────
class Resampler {
  /** Filtre « boîte » centré : moyenne des échantillons source couverts par chaque échantillon de sortie. */
  constructor(src, dst, expected) {
    this.ratio = src / dst; this.half = Math.max(0.5, this.ratio / 2);
    this.buf = new Float32Array(0); this.base = 0;   // index source du premier élément de buf
    this.out = new Int16Array(Math.max(1024, Math.ceil(expected * 1.02)));
    this.n = 0; this.peak = 0;
  }
  push(x) {
    const b = new Float32Array(this.buf.length + x.length); b.set(this.buf); b.set(x, this.buf.length);
    this.buf = b;
    this.drain(false);
  }
  drain(final) {
    const end = this.base + this.buf.length;
    for (;;) {
      const c = this.n * this.ratio, lo = Math.ceil(c - this.half), hi = Math.floor(c + this.half);
      if (hi >= end && !final) break;
      if (lo >= end) break;
      let s = 0, k = 0;
      for (let i = Math.max(lo, this.base); i <= Math.min(hi, end - 1); i++) { s += this.buf[i - this.base]; k++; }
      const v = k ? s / k : 0;
      this.peak = Math.max(this.peak, Math.abs(v));
      if (this.n >= this.out.length) { const o = new Int16Array(this.out.length * 1.5 | 0); o.set(this.out); this.out = o; }
      this.out[this.n++] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    }
    const keep = Math.max(0, Math.floor(this.n * this.ratio - this.half) - this.base);
    if (keep > 0) { this.buf = this.buf.slice(keep); this.base += keep; }
  }
  result() { this.drain(true); return { pcm: this.out.slice(0, this.n), peak: this.peak }; }
}

/** Regroupe les paquets [i0, i1) en lectures contiguës : on ne lit que les octets du son, jamais ceux de l'image. */
function readPlan(t, i0, i1) {
  const runs = [];
  let r = null;
  for (let k = i0; k < i1; k++) {
    const o = t.offsets[k], e = o + t.sizes[k];
    // on prolonge la lecture si le trou jusqu'au paquet suivant est petit (moins cher que relancer
    // une lecture), sans dépasser 4 Mo ; les grands trous (l'image) ne sont jamais lus
    if (r && o >= r.end && o - r.end <= 131072 && e - r.start <= 4194304) { r.end = e; r.last = k + 1; }
    else { r = { start: o, end: e, first: k, last: k + 1 }; runs.push(r); }
  }
  return runs;
}

async function decodeWithWebCodecs(file, t, cfg, rate, onProgress, range) {
  const total = t.sizes.length;
  const sec = (k) => t.times[k] / t.timescale - t.skip;   // instant d'un paquet dans la vidéo
  let i0 = 0, i1 = total;
  if (range) {
    while (i0 + 1 < total && sec(i0 + 1) <= range.from) i0++;
    i0 = Math.max(0, i0 - 2);                       // deux paquets d'avance pour amorcer le décodeur
    i1 = i0;
    while (i1 < total && sec(i1) < range.to + 0.1) i1++;
    i1 = Math.min(total, i1 + 1);
  }
  const start = i0 === 0 ? 0 : sec(i0);
  const lastT = total ? (range ? range.to - start : sec(total - 1)) : 0;
  const rs = new Resampler(t.sampleRate, rate, (lastT + 1) * rate);
  let skipIn = i0 === 0 ? Math.round(t.skip * t.sampleRate) : 0;   // « préchauffage » de l'encodeur à jeter
  let failure = null;
  const dec = new AudioDecoder({
    output: (ad) => {
      const n = ad.numberOfFrames, ch = ad.numberOfChannels;
      const mono = new Float32Array(n), tmp = new Float32Array(n);
      const planar = ad.format?.endsWith('-planar');
      if (planar || ch === 1) {
        for (let c = 0; c < ch; c++) {
          ad.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
          for (let i = 0; i < n; i++) mono[i] += tmp[i] / ch;
        }
      } else {
        const inter = new Float32Array(n * ch);
        ad.copyTo(inter, { planeIndex: 0, format: 'f32' });
        for (let i = 0; i < n; i++) { let s = 0; for (let c = 0; c < ch; c++) s += inter[i * ch + c]; mono[i] = s / ch; }
      }
      ad.close();
      let x = mono;
      if (skipIn > 0) { const d = Math.min(skipIn, x.length); x = x.subarray(d); skipIn -= d; }
      if (x.length) rs.push(x);
    },
    error: (e) => { failure = e; },
  });
  dec.configure(cfg);
  const runs = readPlan(t, i0, i1);
  // lectures en avance (4 en vol) pendant que le décodeur travaille
  const AHEAD = 4, pending = [];
  let next = 0;
  const fill = () => { while (pending.length < AHEAD && next < runs.length) { const r = runs[next++]; pending.push(readBytes(file, r.start, r.end)); } };
  fill();
  for (const r of runs) {
    if (failure) throw failure;
    const bytes = await pending.shift();
    fill();
    for (let k = r.first; k < r.last; k++) {
      const o = t.offsets[k] - r.start;
      dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(t.times[k] / t.timescale * 1e6), data: bytes.subarray(o, o + t.sizes[k]) }));
    }
    while (dec.decodeQueueSize > 200) await new Promise((res) => setTimeout(res, 0));
    onProgress((r.last - i0) / Math.max(1, i1 - i0));
  }
  await dec.flush();
  dec.close();
  if (failure) throw failure;
  return { ...rs.result(), start };
}

async function decodeWithAudioContext(file, rate) {
  const ctx = new OfflineAudioContext(1, 1, rate);
  const b = await ctx.decodeAudioData(await file.arrayBuffer());
  const n = b.length, ch = [];
  for (let c = 0; c < b.numberOfChannels; c++) ch.push(b.getChannelData(c));
  const pcm = new Int16Array(n);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    let s = 0; for (const d of ch) s += d[i]; s /= ch.length;
    peak = Math.max(peak, Math.abs(s));
    pcm[i] = Math.max(-32768, Math.min(32767, Math.round(s * 32767)));
  }
  return { pcm, peak };
}
