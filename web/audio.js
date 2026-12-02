// audio.js — extraction du son d'une vidéo sans la charger entièrement en mémoire.
// MP4 / MOV / M4V : on lit les tables de la piste son (mp4.js), on envoie les paquets un par un
// au décodeur du navigateur (WebCodecs) et on rééchantillonne au fil de l'eau.
// Autres formats (WebM, MKV…) : repli sur decodeAudioData si le fichier n'est pas trop gros.

import { readMp4, readRuns } from './mp4.js';

const FALLBACK_MAX = 400 * 1024 * 1024;

/**
 * Décode la piste son de `file` en mono 16 bits à `rate` Hz.
 * `range` ({ from, to } en secondes) : ne décode que ce passage (aperçu).
 * @returns {Promise<{pcm: Int16Array, peak: number, start: number}>}
 *   peak : 0..1 (normalisation) · start : instant (s) du premier échantillon de pcm
 */
export async function decodeAudioTrack(file, rate, onProgress = () => {}, range = null) {
  let info = null;
  try { info = await readMp4(file); } catch (err) { console.warn('démultiplexage MP4 impossible :', err.message); }
  if (info && !info.audio && !info.audioError) throw new Error('pas de piste son');
  const track = info?.audio;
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
  await readRuns(file, t, i0, i1, async (bytes, r) => {
    if (failure) throw failure;
    for (let k = r.first; k < r.last; k++) {
      const o = t.offsets[k] - r.start;
      dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(t.times[k] / t.timescale * 1e6), data: bytes.subarray(o, o + t.sizes[k]) }));
    }
    // attend que le décodeur se libère (événement, pas de minuterie : rien n'est ralenti si l'onglet est caché)
    while (dec.decodeQueueSize > 64 && !failure) await new Promise((res) => dec.addEventListener('dequeue', res, { once: true }));
    onProgress((r.last - i0) / Math.max(1, i1 - i0));
  });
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
