// mp4.js — lecture des tables d'un fichier MP4 / MOV / M4V, sans le charger en mémoire.
// On ne lit que la boîte « moov » (l'index du fichier) : elle dit où se trouve chaque paquet
// de son et d'image. Le reste du fichier est lu à la demande, paquet par paquet.

export async function readBytes(file, start, end) { return new Uint8Array(await file.slice(start, end).arrayBuffer()); }

const cache = new WeakMap();   // fichier → pistes (lues une seule fois)

/**
 * Décrit la première piste son et la première piste image du fichier.
 * @returns {Promise<{audio: object|null, video: object|null}>}  (exception si ce n'est pas un MP4 lisible)
 */
export function readMp4(file) {
  if (!cache.has(file)) {
    const p = parse(file);
    p.catch(() => {});
    cache.set(file, p);
  }
  return cache.get(file);
}

/** Regroupe les paquets [i0, i1) en lectures contiguës : petits trous tolérés, 4 Mo au plus par lecture. */
export function readPlan(t, i0, i1) {
  const runs = [];
  let r = null;
  for (let k = i0; k < i1; k++) {
    const o = t.offsets[k], e = o + t.sizes[k];
    // on prolonge la lecture si le trou jusqu'au paquet suivant est petit (moins cher que relancer
    // une lecture), sans dépasser 4 Mo ; les grands trous (l'autre piste) ne sont jamais lus
    if (r && o >= r.end && o - r.end <= 131072 && e - r.start <= 4194304) { r.end = e; r.last = k + 1; }
    else { r = { start: o, end: e, first: k, last: k + 1 }; runs.push(r); }
  }
  return runs;
}

/** Lit les paquets [i0, i1) en avance (4 lectures en vol) ; `each(bytes, run)` pour chaque lecture. */
export async function readRuns(file, t, i0, i1, each) {
  const runs = readPlan(t, i0, i1);
  const AHEAD = 4, pending = [];
  let next = 0;
  const fill = () => { while (pending.length < AHEAD && next < runs.length) { const r = runs[next++]; pending.push(readBytes(file, r.start, r.end)); } };
  fill();
  for (const r of runs) {
    const bytes = await pending.shift();
    fill();
    if ((await each(bytes, r)) === false) break;
  }
}

// ───────────────────────── Boîtes ─────────────────────────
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
    if (pos === 0 && !['ftyp', 'moov', 'wide', 'free', 'mdat', 'skip'].includes(type)) throw new Error('pas un MP4');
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

async function parse(file) {
  const m = await findMoov(file);
  const dv = new DataView(m.buffer, m.byteOffset, m.byteLength);
  let audio = null, video = null, any = false;
  for (const trak of boxes(m)) {
    if (trak.type !== 'trak') continue;
    any = true;
    const mdia = child(m, trak, 'mdia');
    const hdlr = mdia && child(m, mdia, 'hdlr');
    if (!hdlr) continue;
    const kind = String.fromCharCode(...m.subarray(hdlr.start + 8, hdlr.start + 12));
    if ((kind !== 'soun' || audio) && (kind !== 'vide' || video)) continue;
    try {
      const mdhd = child(m, mdia, 'mdhd');
      const timescale = m[mdhd.start] === 1 ? dv.getUint32(mdhd.start + 20) : dv.getUint32(mdhd.start + 12);
      const stbl = path(m, mdia, 'minf', 'stbl');
      const desc = kind === 'soun' ? audioEntry(m, dv, stbl) : videoEntry(m, dv, stbl);
      const t = { ...desc, timescale, ...tables(m, dv, trak, stbl, timescale) };
      if (kind === 'soun') audio = t; else video = t;
    } catch (err) {
      console.warn(`piste ${kind} illisible :`, err.message);
      if (kind === 'soun') audio = { error: err.message }; else video = { error: err.message };
    }
  }
  if (!any) throw new Error('aucune piste');
  return { audio: audio?.error ? null : audio, video: video?.error ? null : video, audioError: audio?.error, videoError: video?.error };
}

/** Tables d'échantillons communes au son et à l'image. */
function tables(m, dv, trak, stbl, timescale) {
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
  // instants de décodage (stts) et durées
  const times = new Float64Array(n), durs = new Float64Array(n);
  if (stts) {
    const ne = dv.getUint32(stts.start + 4); let t = 0, i = 0;
    for (let k = 0; k < ne; k++) {
      const cnt = dv.getUint32(stts.start + 8 + k * 8), d = dv.getUint32(stts.start + 12 + k * 8);
      for (let j = 0; j < cnt && i < n; j++) { durs[i] = d; times[i++] = t; t += d; }
    }
  }
  // décalage d'affichage (ctts) : images B affichées après d'autres décodées plus tard
  const comp = new Float64Array(n);
  const ctts = child(m, stbl, 'ctts');
  if (ctts) {
    const v = m[ctts.start], ne = dv.getUint32(ctts.start + 4); let i = 0;
    for (let k = 0; k < ne; k++) {
      const cnt = dv.getUint32(ctts.start + 8 + k * 8);
      const off = v === 1 ? dv.getInt32(ctts.start + 12 + k * 8) : dv.getUint32(ctts.start + 12 + k * 8);
      for (let j = 0; j < cnt && i < n; j++) comp[i++] = off;
    }
  }
  // images clés (stss) : absentes = toutes les images sont des clés
  let sync = null;
  const stss = child(m, stbl, 'stss');
  if (stss) {
    sync = new Uint8Array(n);
    const ne = dv.getUint32(stss.start + 4);
    for (let k = 0; k < ne; k++) { const i = dv.getUint32(stss.start + 8 + k * 4) - 1; if (i < n) sync[i] = 1; }
  }
  // liste d'édition : début réel de la piste (saute le « préchauffage » de l'encodeur)
  let skip = 0;
  const elst = path(m, trak, 'edts', 'elst');
  if (elst) {
    const v = m[elst.start], cnt = dv.getUint32(elst.start + 4);
    for (let k = 0; k < cnt; k++) {
      const mt = v === 1 ? Number(dv.getBigInt64(elst.start + 8 + k * 20 + 8)) : dv.getInt32(elst.start + 8 + k * 12 + 4);
      if (mt >= 0) { skip = mt / timescale; break; }
    }
  }
  return { sizes, offsets, times, durs, comp, sync, skip };
}

// ───────────────────────── Description du son ─────────────────────────
function audioEntry(m, dv, stbl) {
  const stsd = child(m, stbl, 'stsd');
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
  return { codec, description, sampleRate, channels: Math.max(1, Math.min(8, channels)) };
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
    const q = dcd + 13;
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

// ───────────────────────── Description de l'image ─────────────────────────
const hex2 = (v) => v.toString(16).padStart(2, '0');
const dec2 = (v) => String(v).padStart(2, '0');

function videoEntry(m, dv, stbl) {
  const stsd = child(m, stbl, 'stsd');
  const e0 = stsd.start + 8;
  const fmt = String.fromCharCode(m[e0 + 4], m[e0 + 5], m[e0 + 6], m[e0 + 7]);
  const body = e0 + 8;
  const width = dv.getUint16(body + 24), height = dv.getUint16(body + 26);
  const entryEnd = e0 + dv.getUint32(e0);
  const kids = [...boxes(m, body + 78, entryEnd)];
  const box = (t) => kids.find((c) => c.type === t);
  let codec = null, description = null;
  if (fmt === 'avc1' || fmt === 'avc3') {
    const c = box('avcC'); if (!c) throw new Error('avcC absent');
    description = m.slice(c.start, c.end);
    codec = `${fmt}.${hex2(description[1])}${hex2(description[2])}${hex2(description[3])}`;
  } else if (fmt === 'hvc1' || fmt === 'hev1') {
    const c = box('hvcC'); if (!c) throw new Error('hvcC absent');
    const h = description = m.slice(c.start, c.end);
    const space = h[1] >> 6, tier = (h[1] >> 5) & 1, prof = h[1] & 31;
    let compat = ((h[2] << 24) | (h[3] << 16) | (h[4] << 8) | h[5]) >>> 0, rev = 0;
    for (let i = 0; i < 32; i++) { rev = (rev << 1) | (compat & 1); compat >>>= 1; }
    const cons = [...h.subarray(6, 12)];
    while (cons.length && cons.at(-1) === 0) cons.pop();
    codec = `${fmt}.${space ? 'ABC'[space - 1] : ''}${prof}.${(rev >>> 0).toString(16)}.${tier ? 'H' : 'L'}${h[12]}${cons.map((b) => '.' + b.toString(16).toUpperCase()).join('')}`;
  } else if (fmt === 'vp09') {
    const c = box('vpcC'); if (!c) throw new Error('vpcC absent');
    const p = c.start + 4;
    codec = `vp09.${dec2(m[p])}.${dec2(m[p + 1])}.${dec2(m[p + 2] >> 4)}`;
  } else if (fmt === 'av01') {
    const c = box('av1C'); if (!c) throw new Error('av1C absent');
    const a = m.subarray(c.start, c.end);
    const depth = (a[2] & 0x40) ? ((a[2] & 0x20) ? 12 : 10) : 8;
    codec = `av01.${a[1] >> 5}.${dec2(a[1] & 31)}${(a[2] & 0x80) ? 'H' : 'M'}.${dec2(depth)}`;
    description = m.slice(c.start, c.end);
  } else throw new Error('format image ' + fmt + ' non géré');
  return { codec, description, width, height };
}
