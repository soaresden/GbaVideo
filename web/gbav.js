// gbav.js — GBA Vidéo : format de fichier, encodeur et décodeur.
// Module partagé entre la page web (navigateur + worker) et l'outil en ligne de commande (Node).
// Toute modification du format doit être répercutée dans player/main.c.

// ───────────────────────── Constantes matérielles ─────────────────────────
export const CPU_HZ = 16777216;
export const VBLANK_CYCLES = 280896;               // 1 image écran GBA
export const VBLANK_HZ = CPU_HZ / VBLANK_CYCLES;   // ≈ 59,7275 Hz
export const MAX_ROM = 32 * 1024 * 1024;           // cartouche maximale
export const PAGE_W = 160, PAGE_H = 128;           // page bitmap du mode 5
export const SCREEN_W = 240, SCREEN_H = 160;
export const HEADER_SIZE = 64;
export const TITLE_W = 256, TITLE_H = 16;          // bandeau titre (8 sprites 32×16)
export const TITLE_BYTES = 32 + (TITLE_W / 8) * (TITLE_H / 8) * 32;

/** Échantillons audio par VBlank possibles (doivent diviser 280896 et être pairs). */
export const AUDIO_SPV = [176, 224, 304];          // 10,5 kHz · 13,4 kHz · 18,2 kHz
export const audioRate = (spv) => spv * VBLANK_HZ;

/** Qualité (1..10) → poids débit/distorsion. */
export const lambdaFor = (q) => 6 * Math.pow(2, (5 - q) / 1.6);

// Poids perceptifs des canaux (on travaille dans l'espace pondéré √w·c).
const SW = [1.0, Math.sqrt(1.3), Math.sqrt(0.6)];

// Types de blocs 4×4
export const BLK_SKIP = 0, BLK_V1 = 1, BLK_V4 = 2, BLK_FILL = 3;
const BLK_BITS = [2, 10, 34, 18];

// ───────────────────────── Police du HUD (5×7) ─────────────────────────
// Partagée avec player/font.h : même ordre, mêmes motifs.
export const GLYPHS = '0123456789:/>|*-';  // > lecture, | pause, * haut-parleur
export const FONT = [
  [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E], // 0
  [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E], // 1
  [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F], // 2
  [0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E], // 3
  [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02], // 4
  [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E], // 5
  [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E], // 6
  [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08], // 7
  [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E], // 8
  [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C], // 9
  [0x00, 0x0C, 0x0C, 0x00, 0x0C, 0x0C, 0x00], // :
  [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10], // /
  [0x10, 0x18, 0x1C, 0x1E, 0x1C, 0x18, 0x10], // ▶
  [0x1B, 0x1B, 0x1B, 0x1B, 0x1B, 0x1B, 0x1B], // ❚❚
  [0x02, 0x06, 0x1E, 0x1E, 0x1E, 0x06, 0x02], // 🔈
  [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00], // -
];

// ───────────────────────── Utilitaires ─────────────────────────
export const rgb555 = (r, g, b) => r | (g << 5) | (b << 10);

class ByteWriter {
  constructor(cap = 1 << 16) { this.buf = new Uint8Array(cap); this.len = 0; }
  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let c = this.buf.length * 2;
    while (c < this.len + n) c *= 2;
    const b = new Uint8Array(c); b.set(this.buf.subarray(0, this.len)); this.buf = b;
  }
  u8(v) { this.ensure(1); this.buf[this.len++] = v & 255; }
  u16(v) { this.ensure(2); this.buf[this.len++] = v & 255; this.buf[this.len++] = (v >> 8) & 255; }
  u32(v) { this.u16(v & 0xFFFF); this.u16((v >>> 16) & 0xFFFF); }
  bytes(a) { this.ensure(a.length); this.buf.set(a, this.len); this.len += a.length; }
  align(n) { while (this.len % n) this.u8(0); }
  out() { return this.buf.slice(0, this.len); }
}

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Calcule l'affichage (mise à l'échelle affine du fond BG2) pour une vidéo W×H. */
export function computeAffine(w, h) {
  const s = Math.min(SCREEN_W / w, SCREEN_H / h);
  const pa = Math.round(256 / s), pd = pa;
  const x0 = Math.floor((SCREEN_W - w * s) / 2), y0 = Math.floor((SCREEN_H - h * s) / 2);
  return { pa, pd, bgx: -x0 * pa, bgy: -y0 * pd, scale: s };
}

/** Choisit la taille de la vidéo GBA (multiples de 4). mode: 'fit' (bandes noires) ou 'fill' (rogné). */
export function chooseSize(srcW, srcH, width, mode = 'fit') {
  const aspect = mode === 'fill' ? 1.5 : srcW / srcH;
  let w = Math.min(PAGE_W, width);
  let h = Math.round(w / aspect / 4) * 4;
  if (h > PAGE_H) { h = PAGE_H; w = Math.max(8, Math.min(w, Math.round(h * aspect / 4) * 4)); }
  h = Math.max(8, h);
  // rectangle source à prélever
  let sx = 0, sy = 0, sw = srcW, sh = srcH;
  const target = w / h;
  if (srcW / srcH > target + 1e-6) { sw = srcH * target; sx = (srcW - sw) / 2; }
  else if (srcW / srcH < target - 1e-6) { sh = srcW / target; sy = (srcH - sh) / 2; }
  return { width: w, height: h, crop: { sx, sy, sw, sh } };
}

// ───────────────────────── ADPCM IMA (4 bits, mono) ─────────────────────────
const IMA_STEP = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60,
  66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494,
  544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024,
  3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289,
  16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767];
const IMA_IDX = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

/** Encode des échantillons 16 bits ; renvoie aussi l'état du décodeur aux positions demandées (triées). */
export function adpcmEncode(samples, positions = []) {
  const n = samples.length & ~1;
  const out = new Uint8Array(n >> 1);
  const states = [];
  let pred = 0, idx = 0, pi = 0;
  for (let i = 0; i < n; i++) {
    while (pi < positions.length && positions[pi] <= i) { states.push({ pred, idx }); pi++; }
    const step = IMA_STEP[idx];
    let diff = samples[i] - pred, nib = 0;
    if (diff < 0) { nib = 8; diff = -diff; }
    if (diff >= step) { nib |= 4; diff -= step; }
    if (diff >= step >> 1) { nib |= 2; diff -= step >> 1; }
    if (diff >= step >> 2) nib |= 1;
    let d = step >> 3;
    if (nib & 4) d += step;
    if (nib & 2) d += step >> 1;
    if (nib & 1) d += step >> 2;
    pred += (nib & 8) ? -d : d;
    if (pred > 32767) pred = 32767; else if (pred < -32768) pred = -32768;
    idx += IMA_IDX[nib];
    if (idx < 0) idx = 0; else if (idx > 88) idx = 88;
    if (i & 1) out[i >> 1] |= nib << 4; else out[i >> 1] = nib;
  }
  while (pi++ < positions.length) states.push({ pred, idx });
  return { data: out, states };
}

/** Décode comme la GBA : sortie 8 bits signée (pred >> 8), renvoyée en flottants -1..1. */
export function adpcmDecode(data, offset, count, state, out, outOff = 0) {
  let pred = state.pred, idx = state.idx;
  for (let i = 0; i < count; i++) {
    const b = data[offset + (i >> 1)];
    const nib = (i & 1) ? b >> 4 : b & 15;
    const step = IMA_STEP[idx];
    let d = step >> 3;
    if (nib & 4) d += step;
    if (nib & 2) d += step >> 1;
    if (nib & 1) d += step >> 2;
    pred += (nib & 8) ? -d : d;
    if (pred > 32767) pred = 32767; else if (pred < -32768) pred = -32768;
    idx += IMA_IDX[nib];
    if (idx < 0) idx = 0; else if (idx > 88) idx = 88;
    out[outOff + i] = (pred >> 8) / 128;
  }
  state.pred = pred; state.idx = idx;
}

// ───────────────────────── Quantification vectorielle ─────────────────────────
const D = 12; // 4 pixels × RGB

function nearest(cb, k, v, vo) {
  let best = 0, bd = Infinity;
  for (let j = 0, o = 0; j < k; j++, o += D) {
    let d = 0;
    for (let t = 0; t < D; t++) {
      const e = v[vo + t] - cb[o + t]; d += e * e;
      if (d >= bd) break;
    }
    if (d < bd) { bd = d; best = j; }
  }
  NEAREST_DIST = bd;
  return best;
}
let NEAREST_DIST = 0;

function kmeans(data, n, k, iters, rng) {
  const cb = new Float32Array(k * D);
  // initialisation : points tirés au hasard
  for (let j = 0; j < k; j++) {
    const s = Math.floor(rng() * n) * D;
    for (let t = 0; t < D; t++) cb[j * D + t] = data[s + t];
  }
  const sums = new Float64Array(k * D), cnt = new Uint32Array(k);
  const assign = new Uint16Array(n), dist = new Float32Array(n);
  for (let it = 0; it < iters; it++) {
    sums.fill(0); cnt.fill(0);
    for (let i = 0, o = 0; i < n; i++, o += D) {
      const j = nearest(cb, k, data, o);
      assign[i] = j; dist[i] = NEAREST_DIST; cnt[j]++;
      const so = j * D;
      for (let t = 0; t < D; t++) sums[so + t] += data[o + t];
    }
    for (let j = 0; j < k; j++) {
      if (cnt[j]) {
        for (let t = 0; t < D; t++) cb[j * D + t] = sums[j * D + t] / cnt[j];
      } else {
        // cellule vide : on la replace sur le point le plus mal représenté
        let worst = 0;
        for (let i = 1; i < n; i++) if (dist[i] > dist[worst]) worst = i;
        dist[worst] = 0;
        for (let t = 0; t < D; t++) cb[j * D + t] = data[worst * D + t];
      }
    }
  }
  return cb;
}

/** Arrondit un dictionnaire pondéré vers RGB555 ; renvoie {w: flottants pondérés, q: entiers 0..31}. */
function quantizeCodebook(cb, k) {
  const q = new Uint8Array(k * D), w = new Float32Array(k * D);
  for (let i = 0; i < k * D; i++) {
    const c = i % 3;
    const v = Math.max(0, Math.min(31, Math.round(cb[i] / SW[c])));
    q[i] = v; w[i] = v * SW[c];
  }
  return { q, w, k };
}

class Reservoir {
  constructor(max, rng) { this.max = max; this.data = new Float32Array(max * D); this.n = 0; this.seen = 0; this.rng = rng; }
  slot() {
    this.seen++;
    if (this.n < this.max) return (this.n++) * D;
    const j = Math.floor(this.rng() * this.seen);
    return j < this.max ? j * D : -1;
  }
}

// ───────────────────────── Encodeur vidéo ─────────────────────────
export class GbavEncoder {
  /**
   * @param {object} o width, height (multiples de 4, ≤160×128), vblanksPerFrame (2..6),
   *   keyInterval (images entre deux images clés), quality (1..10), maxTrain, iters
   */
  constructor(o) {
    this.w = o.width; this.h = o.height;
    if (this.w % 4 || this.h % 4 || this.w > PAGE_W || this.h > PAGE_H) throw new Error('Taille vidéo invalide');
    this.bw = this.w >> 2; this.bh = this.h >> 2;
    this.vpf = o.vblanksPerFrame ?? 4;
    this.keyInterval = o.keyInterval ?? 45;
    this.lambda = lambdaFor(o.quality ?? 5);
    this.maxTrain = o.maxTrain ?? 8192;
    this.iters = o.iters ?? 7;
    this.gopIndex = 0;         // n° du prochain groupe d'images (GOP) : sert de graine au hasard
    this.gop = [];
    this.frames = [];          // octets de chaque image encodée
    this.prevSrc = null;
    this.recon = new Float32Array(this.w * this.h * 3);
    this.stats = { blocks: [0, 0, 0, 0], videoBytes: 0, sse: 0, px: 0 };
    this.onRecon = null;       // rappel (frameIndex, reconRGB555 Uint16Array) pour l'aperçu en direct
  }

  get frameCount() { return this.frames.length + this.gop.length; }

  /** Ajoute une image RGBA (Uint8ClampedArray w*h*4) ou RGB (w*h*3). */
  pushFrame(px) {
    this.gop.push(this.toWorking(px));
    if (this.gop.length >= this.keyInterval) this.flushGop();
  }

  /** RGBA/RGB 8 bits → RGB pondéré en flottants (espace de travail de l'encodeur). */
  toWorking(px) {
    const n = this.w * this.h, stride = px.length === n * 4 ? 4 : 3;
    const f = new Float32Array(n * 3);
    const k = 31 / 255;
    for (let i = 0, s = 0, o = 0; i < n; i++, s += stride, o += 3) {
      f[o] = px[s] * k * SW[0]; f[o + 1] = px[s + 1] * k * SW[1]; f[o + 2] = px[s + 2] * k * SW[2];
    }
    return f;
  }

  flushGop() {
    const gop = this.gop; if (!gop.length) return;
    this.gop = [];
    const { w, bw, bh } = this;
    // un hasard propre à chaque GOP : le résultat est le même qu'on encode les GOP
    // à la suite ou en parallèle sur plusieurs workers
    const rngT = mulberry32((0x6BA + Math.imul(this.gopIndex++, 0x9E3779B1)) >>> 0);
    const r4 = new Reservoir(this.maxTrain, rngT), r1 = new Reservoir(this.maxTrain, rngT);
    const trainT = 2.5 * 16;
    let prev = null;
    for (let fi = 0; fi < gop.length; fi++) {
      const f = gop[fi];
      for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
        if (prev && blockSSE(f, prev, w, bx, by) < trainT) continue;
        const s1 = r1.slot();
        if (s1 >= 0) blockAvgVec(f, w, bx, by, r1.data, s1);
        for (let q = 0; q < 4; q++) {
          const s4 = r4.slot();
          if (s4 >= 0) quadVec(f, w, bx * 4 + (q & 1) * 2, by * 4 + (q >> 1) * 2, r4.data, s4);
        }
      }
      prev = f;
    }
    const cb4 = quantizeCodebook(kmeans(r4.data, r4.n, Math.min(256, r4.n), this.iters, rngT), Math.min(256, r4.n));
    const cb1 = quantizeCodebook(kmeans(r1.data, r1.n, Math.min(256, r1.n), this.iters, rngT), Math.min(256, r1.n));
    for (let fi = 0; fi < gop.length; fi++) {
      this.frames.push(this.encodeFrame(gop[fi], fi === 0, cb4, cb1));
      if (this.onRecon) this.onRecon(this.frames.length - 1, this.reconToRGB555());
    }
    this.prevSrc = gop[gop.length - 1];
  }

  encodeFrame(f, key, cb4, cb1) {
    const { w, bw, bh, lambda, recon } = this;
    const out = new ByteWriter(4096 + bw * bh * 4);
    out.u16(key ? 3 : 0);
    if (key) {
      for (const cb of [cb4, cb1]) {
        out.u16(cb.k);
        for (let j = 0; j < cb.k; j++) for (let p = 0; p < 4; p++) {
          const o = j * D + p * 3;
          out.u16(rgb555(cb.q[o], cb.q[o + 1], cb.q[o + 2]));
        }
      }
    }
    const nb = bw * bh;
    const tmap = new Uint8Array((nb + 3) >> 2);
    const pay = new ByteWriter(nb * 4);
    const blk = new Float32Array(48), avg = new Float32Array(D), quad = new Float32Array(D);
    const qi = [0, 0, 0, 0];
    const st = this.stats.blocks;
    let bi = 0;
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++, bi++) {
      // lecture du bloc source (ordre ligne par ligne, 16 pixels)
      for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
        const s = ((by * 4 + y) * w + bx * 4 + x) * 3, o = (y * 4 + x) * 3;
        blk[o] = f[s]; blk[o + 1] = f[s + 1]; blk[o + 2] = f[s + 2];
      }
      // SKIP
      let bestT = BLK_SKIP, bestC = Infinity;
      if (!key) {
        let e = 0;
        for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
          const s = ((by * 4 + y) * w + bx * 4 + x) * 3, o = (y * 4 + x) * 3;
          const a = blk[o] - recon[s], b = blk[o + 1] - recon[s + 1], c = blk[o + 2] - recon[s + 2];
          e += a * a + b * b + c * c;
        }
        bestC = e + lambda * BLK_BITS[BLK_SKIP];
      }
      // V1 : moyenne de chaque quart → un mot du dictionnaire agrandi ×2
      for (let q = 0; q < 4; q++) {
        const qx = (q & 1) * 2, qy = (q >> 1) * 2;
        for (let c = 0; c < 3; c++) {
          avg[q * 3 + c] = (blk[(qy * 4 + qx) * 3 + c] + blk[(qy * 4 + qx + 1) * 3 + c]
            + blk[((qy + 1) * 4 + qx) * 3 + c] + blk[((qy + 1) * 4 + qx + 1) * 3 + c]) / 4;
        }
      }
      const i1 = nearest(cb1.w, cb1.k, avg, 0);
      let e1 = 0;
      for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
        const o = (y * 4 + x) * 3, co = i1 * D + ((y >> 1) * 2 + (x >> 1)) * 3;
        for (let c = 0; c < 3; c++) { const d = blk[o + c] - cb1.w[co + c]; e1 += d * d; }
      }
      const c1 = e1 + lambda * BLK_BITS[BLK_V1];
      if (c1 < bestC) { bestC = c1; bestT = BLK_V1; }
      // FILL : couleur unie
      const fc = [0, 0, 0];
      for (let c = 0; c < 3; c++) {
        let s = 0; for (let p = 0; p < 16; p++) s += blk[p * 3 + c];
        fc[c] = Math.max(0, Math.min(31, Math.round(s / 16 / SW[c])));
      }
      let ef = 0;
      for (let p = 0; p < 16; p++) for (let c = 0; c < 3; c++) { const d = blk[p * 3 + c] - fc[c] * SW[c]; ef += d * d; }
      const cf = ef + lambda * BLK_BITS[BLK_FILL];
      if (cf < bestC) { bestC = cf; bestT = BLK_FILL; }
      // V4 : quatre mots 2×2 (seulement si ça peut gagner)
      if (bestC > lambda * BLK_BITS[BLK_V4]) {
        let e4 = 0;
        for (let q = 0; q < 4; q++) {
          const qx = (q & 1) * 2, qy = (q >> 1) * 2;
          for (let p = 0; p < 4; p++) {
            const o = ((qy + (p >> 1)) * 4 + qx + (p & 1)) * 3;
            quad[p * 3] = blk[o]; quad[p * 3 + 1] = blk[o + 1]; quad[p * 3 + 2] = blk[o + 2];
          }
          qi[q] = nearest(cb4.w, cb4.k, quad, 0);
          e4 += NEAREST_DIST;
        }
        const c4 = e4 + lambda * BLK_BITS[BLK_V4];
        if (c4 < bestC) { bestC = c4; bestT = BLK_V4; }
      }
      // écriture + reconstruction
      tmap[bi >> 2] |= bestT << ((bi & 3) * 2);
      st[bestT]++;
      for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
        const s = ((by * 4 + y) * w + bx * 4 + x) * 3;
        if (bestT === BLK_V1) {
          const co = i1 * D + ((y >> 1) * 2 + (x >> 1)) * 3;
          recon[s] = cb1.w[co]; recon[s + 1] = cb1.w[co + 1]; recon[s + 2] = cb1.w[co + 2];
        } else if (bestT === BLK_FILL) {
          recon[s] = fc[0] * SW[0]; recon[s + 1] = fc[1] * SW[1]; recon[s + 2] = fc[2] * SW[2];
        } else if (bestT === BLK_V4) {
          const q = (y >> 1) * 2 + (x >> 1), co = qi[q] * D + ((y & 1) * 2 + (x & 1)) * 3;
          recon[s] = cb4.w[co]; recon[s + 1] = cb4.w[co + 1]; recon[s + 2] = cb4.w[co + 2];
        }
      }
      if (bestT === BLK_V1) pay.u8(i1);
      else if (bestT === BLK_V4) { pay.u8(qi[0]); pay.u8(qi[1]); pay.u8(qi[2]); pay.u8(qi[3]); }
      else if (bestT === BLK_FILL) pay.u16(rgb555(fc[0], fc[1], fc[2]));
    }
    out.bytes(tmap);
    out.bytes(pay.out());
    out.align(4);
    // statistiques de qualité (erreur en niveaux 5 bits, non pondérée)
    let sse = 0;
    for (let i = 0; i < f.length; i++) { const d = (f[i] - recon[i]) / SW[i % 3]; sse += d * d; }
    this.stats.sse += sse; this.stats.px += f.length;
    const bytes = out.out();
    this.stats.videoBytes += bytes.length;
    return bytes;
  }

  reconToRGB555() {
    const n = this.w * this.h, out = new Uint16Array(n), r = this.recon;
    for (let i = 0; i < n; i++) {
      out[i] = rgb555(Math.round(r[i * 3] / SW[0]), Math.round(r[i * 3 + 1] / SW[1]), Math.round(r[i * 3 + 2] / SW[2]));
    }
    return out;
  }

  /**
   * Encode un GOP isolé (encodage parallèle) : `frames` = images RGBA, `index` = n° du GOP.
   * @returns {{frames: Uint8Array[], stats: object, recon: Uint16Array}}
   */
  encodeGop(frames, index) {
    this.gopIndex = index;
    this.frames = []; this.stats = { blocks: [0, 0, 0, 0], videoBytes: 0, sse: 0, px: 0 };
    for (const f of frames) { this.gop.push(this.toWorking(f)); }
    this.flushGop();
    return { frames: this.frames, stats: this.stats, recon: this.reconToRGB555() };
  }

  /** Assemble une vidéo à partir d'images déjà encodées (GOP par GOP, dans l'ordre). */
  static assemble(opts, frames, stats, o) {
    const e = new GbavEncoder(opts);
    e.frames = frames; e.stats = stats;
    return e.finish(o);
  }

  /** PSNR moyen (dB) sur l'échelle 5 bits. */
  get psnr() { return this.stats.px ? 10 * Math.log10(31 * 31 / (this.stats.sse / this.stats.px)) : 0; }

  /**
   * Termine et assemble la vidéo.
   * @param {object} o audio: Int16Array mono déjà au bon débit (ou null), spv, title: Uint8Array(TITLE_BYTES) ou null
   */
  finish(o = {}) {
    this.flushGop();
    const nf = this.frames.length, vpf = this.vpf, ki = this.keyInterval;
    const keys = [];
    for (let f = 0; f < nf; f += ki) keys.push(f);
    const spv = o.audio ? (o.spv ?? 224) : 0;
    let audio = null, states = [];
    if (o.audio) {
      const need = nf * vpf * spv + spv * 4;         // marge de silence en fin
      const s = new Int16Array(need);
      s.set(o.audio.subarray(0, Math.min(o.audio.length, nf * vpf * spv)));
      const enc = adpcmEncode(s, keys.map((f) => f * vpf * spv));
      audio = enc.data; states = enc.states;
    }
    const aff = computeAffine(this.w, this.h);
    const wr = new ByteWriter(HEADER_SIZE + nf * 4 + keys.length * 8 + this.stats.videoBytes + (audio?.length ?? 0) + TITLE_BYTES + 64);
    // en-tête (64 octets)
    wr.bytes([0x56, 0x49, 0x44, 0x31]); // "VID1"
    wr.u16(this.w); wr.u16(this.h);
    wr.u8(vpf); wr.u8(audio ? 1 : 0);
    wr.u16(spv); wr.u16(spv ? 65536 - VBLANK_CYCLES / spv : 0);
    wr.u16(ki);
    wr.u32(nf); wr.u32(keys.length);
    const fixups = wr.len; // frameTableOff, keyTableOff, audioOff, audioBytes, (pa,pd), bgx, bgy, titleOff
    wr.u32(0); wr.u32(0); wr.u32(0); wr.u32(audio?.length ?? 0);
    wr.u16(aff.pa & 0xFFFF); wr.u16(aff.pd & 0xFFFF);
    wr.u32(aff.bgx >>> 0); wr.u32(aff.bgy >>> 0);
    wr.u32(0); wr.u32(0); wr.u32(0);
    if (wr.len !== HEADER_SIZE) throw new Error('en-tête ' + wr.len);
    const setU32 = (at, v) => { wr.buf[at] = v & 255; wr.buf[at + 1] = (v >> 8) & 255; wr.buf[at + 2] = (v >> 16) & 255; wr.buf[at + 3] = (v >>> 24) & 255; };
    // table des images clés
    setU32(fixups + 4, wr.len);
    keys.forEach((f, i) => { wr.u32(f); wr.u16((states[i]?.pred ?? 0) & 0xFFFF); wr.u8(states[i]?.idx ?? 0); wr.u8(0); });
    // titre
    if (o.title) { setU32(52, wr.len); wr.bytes(o.title); wr.align(4); }
    // table des images puis données
    const ft = wr.len; setU32(fixups, ft);
    for (let i = 0; i < nf; i++) wr.u32(0);
    for (let i = 0; i < nf; i++) { setU32(ft + i * 4, wr.len); wr.bytes(this.frames[i]); }
    if (audio) { setU32(fixups + 8, wr.len); wr.bytes(audio); wr.align(4); }
    return wr.out();
  }
}

function blockSSE(a, b, w, bx, by) {
  let e = 0;
  for (let y = 0; y < 4; y++) {
    let s = ((by * 4 + y) * w + bx * 4) * 3;
    for (let t = 0; t < 12; t++, s++) { const d = a[s] - b[s]; e += d * d; }
  }
  return e;
}
function blockAvgVec(f, w, bx, by, out, o) {
  for (let q = 0; q < 4; q++) {
    const x0 = bx * 4 + (q & 1) * 2, y0 = by * 4 + (q >> 1) * 2;
    for (let c = 0; c < 3; c++) {
      out[o + q * 3 + c] = (f[(y0 * w + x0) * 3 + c] + f[(y0 * w + x0 + 1) * 3 + c]
        + f[((y0 + 1) * w + x0) * 3 + c] + f[((y0 + 1) * w + x0 + 1) * 3 + c]) / 4;
    }
  }
}
function quadVec(f, w, x0, y0, out, o) {
  for (let p = 0; p < 4; p++) {
    const s = ((y0 + (p >> 1)) * w + x0 + (p & 1)) * 3;
    out[o + p * 3] = f[s]; out[o + p * 3 + 1] = f[s + 1]; out[o + p * 3 + 2] = f[s + 2];
  }
}

// ───────────────────────── Estimation de la taille ─────────────────────────
/**
 * Mesure le coût moyen d'une image clé et d'une image ordinaire sur quelques extraits courts
 * (chaque extrait = images consécutives au bon rythme). opts = mêmes options que GbavEncoder.
 */
export function measureClips(clips, opts) {
  let kSum = 0, pSum = 0, pN = 0;
  for (const clip of clips) {
    const e = new GbavEncoder({ ...opts, keyInterval: clip.length });
    for (const f of clip) e.pushFrame(f);
    e.flushGop();
    kSum += e.frames[0].length;
    for (let i = 1; i < e.frames.length; i++) { pSum += e.frames[i].length; pN++; }
  }
  const keyBytes = kSum / clips.length;
  return { keyBytes, pBytes: pN ? pSum / pN : keyBytes };
}

/** Taille de la ROM pour une durée donnée, à partir des coûts mesurés (la partie son est exacte). */
export function estimateSize({ duration, vpf, spv, keyInterval, keyBytes, pBytes, title = true, playerBytes = 0 }) {
  const nf = Math.max(1, Math.floor(duration * VBLANK_HZ / vpf));
  const keys = Math.ceil(nf / keyInterval);
  const video = keys * keyBytes + (nf - keys) * pBytes + nf * 4 + keys * 8 + HEADER_SIZE + (title ? TITLE_BYTES : 0) + 512;
  const audio = spv ? Math.ceil((nf * vpf * spv + spv * 4) / 2) : 0;
  const player = Math.ceil(playerBytes / 256) * 256;
  return { frames: nf, video, audio, player, total: video + audio + player, bytesPerSec: (video + audio) / duration };
}

// ───────────────────────── Titre (bandeau 256×16, 4 bpp) ─────────────────────────
/** gray : Uint8Array 256×16 (0..255) → palette (16 gris) + 64 tuiles rangées en 8 sprites 32×16. */
export function makeTitleBlob(gray) {
  const out = new Uint8Array(TITLE_BYTES);
  for (let i = 0; i < 16; i++) { const v = Math.round(i * 31 / 15), c = rgb555(v, v, v); out[i * 2] = c & 255; out[i * 2 + 1] = c >> 8; }
  for (let y = 0; y < TITLE_H; y++) for (let x = 0; x < TITLE_W; x++) {
    const v = Math.round(gray[y * TITLE_W + x] / 255 * 15);
    const spr = x >> 5, tx = (x & 31) >> 3, ty = y >> 3;
    const tile = spr * 8 + ty * 4 + tx;
    const at = 32 + tile * 32 + (y & 7) * 4 + ((x & 7) >> 1);
    out[at] |= (x & 1) ? v << 4 : v;
  }
  return out;
}

// ───────────────────────── Conteneur / ROM ─────────────────────────
export function buildContainer(videos) {
  const wr = new ByteWriter();
  wr.bytes([0x47, 0x42, 0x41, 0x56]); // "GBAV"
  wr.u16(1); wr.u16(videos.length);
  const offs = wr.len;
  videos.forEach(() => wr.u32(0));
  wr.align(256);
  const pos = [];
  for (const v of videos) { pos.push(wr.len); wr.bytes(v); wr.align(256); }
  const out = wr.out();
  const dv = new DataView(out.buffer);
  pos.forEach((p, i) => dv.setUint32(offs + i * 4, p, true));
  return out;
}

export function buildRom(player, container) {
  const base = Math.ceil(player.length / 256) * 256;
  const rom = new Uint8Array(base + container.length);
  rom.set(player, 0); rom.set(container, base);
  return rom;
}

/** Retrouve le conteneur dans une ROM (même recherche que le lecteur GBA). */
export function findContainer(rom) {
  for (let p = 0; p + 4 <= rom.length; p += 256) {
    if (rom[p] === 0x47 && rom[p + 1] === 0x42 && rom[p + 2] === 0x41 && rom[p + 3] === 0x56) {
      // on ignore une éventuelle occurrence dans le code du lecteur : version 1 attendue
      if (rom[p + 4] === 1 && rom[p + 5] === 0) return p;
    }
  }
  return -1;
}

// ───────────────────────── Décodeur (aperçu fidèle) ─────────────────────────
export class GbavDecoder {
  constructor(bytes, offset = 0) {
    this.b = bytes; this.o = offset;
    const dv = this.dv = new DataView(bytes.buffer, bytes.byteOffset + offset);
    if (dv.getUint32(0, true) !== 0x31444956) throw new Error('Vidéo GBA invalide');
    this.width = dv.getUint16(4, true); this.height = dv.getUint16(6, true);
    this.vpf = dv.getUint8(8); this.hasAudio = !!(dv.getUint8(9) & 1);
    this.spv = dv.getUint16(10, true); this.keyInterval = dv.getUint16(14, true);
    this.frameCount = dv.getUint32(16, true); this.keyCount = dv.getUint32(20, true);
    this.frameTable = dv.getUint32(24, true); this.keyTable = dv.getUint32(28, true);
    this.audioOff = dv.getUint32(32, true); this.audioBytes = dv.getUint32(36, true);
    this.pa = dv.getInt16(40, true); this.pd = dv.getInt16(42, true);
    this.bgx = dv.getInt32(44, true); this.bgy = dv.getInt32(48, true);
    this.titleOff = dv.getUint32(52, true);
    this.pages = [new Uint16Array(PAGE_W * PAGE_H), new Uint16Array(PAGE_W * PAGE_H)];
    this.cb4 = new Uint16Array(256 * 4); this.cb1 = new Uint16Array(256 * 4);
  }
  get fps() { return VBLANK_HZ / this.vpf; }
  get duration() { return this.frameCount * this.vpf / VBLANK_HZ; }
  key(i) {
    const o = this.keyTable + i * 8;
    return { frame: this.dv.getUint32(o, true), pred: this.dv.getInt16(o + 4, true), idx: this.dv.getUint8(o + 6) };
  }
  frameOffset(i) { return this.dv.getUint32(this.frameTable + i * 4, true); }

  /** Décode l'image i dans pages[dst] en se référant à pages[ref] (mêmes règles que la GBA). */
  decodeFrame(i, dst, ref) {
    const dv = this.dv, d = this.pages[dst], r = this.pages[ref];
    let p = this.frameOffset(i);
    const flags = dv.getUint16(p, true); p += 2;
    if (flags & 1) { const n = dv.getUint16(p, true); p += 2; for (let j = 0; j < n * 4; j++, p += 2) this.cb4[j] = dv.getUint16(p, true); }
    if (flags & 2) { const n = dv.getUint16(p, true); p += 2; for (let j = 0; j < n * 4; j++, p += 2) this.cb1[j] = dv.getUint16(p, true); }
    const bw = this.width >> 2, bh = this.height >> 2, nb = bw * bh;
    const u8 = this.b, base = this.o;
    let tm = p, pay = p + ((nb + 3) >> 2), bi = 0;
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++, bi++) {
      const t = (u8[base + tm + (bi >> 2)] >> ((bi & 3) * 2)) & 3;
      const o = by * 4 * PAGE_W + bx * 4;
      if (t === BLK_SKIP) {
        for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) d[o + y * PAGE_W + x] = r[o + y * PAGE_W + x];
      } else if (t === BLK_V1) {
        const c = u8[base + pay++] * 4;
        for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) d[o + y * PAGE_W + x] = this.cb1[c + (y >> 1) * 2 + (x >> 1)];
      } else if (t === BLK_V4) {
        for (let q = 0; q < 4; q++) {
          const c = u8[base + pay++] * 4, qo = o + (q >> 1) * 2 * PAGE_W + (q & 1) * 2;
          d[qo] = this.cb4[c]; d[qo + 1] = this.cb4[c + 1]; d[qo + PAGE_W] = this.cb4[c + 2]; d[qo + PAGE_W + 1] = this.cb4[c + 3];
        }
      } else {
        const col = u8[base + pay] | (u8[base + pay + 1] << 8); pay += 2;
        for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) d[o + y * PAGE_W + x] = col;
      }
    }
  }

  /** Rend la page à l'écran 240×160 avec la transformation affine de BG2 (RGB555). */
  renderScreen(page, out /* Uint16Array 240*160 */) {
    const src = this.pages[page];
    for (let y = 0; y < SCREEN_H; y++) {
      const ty = (this.bgy + this.pd * y) >> 8;
      for (let x = 0; x < SCREEN_W; x++) {
        const tx = (this.bgx + this.pa * x) >> 8;
        out[y * SCREEN_W + x] = (tx >= 0 && tx < PAGE_W && ty >= 0 && ty < PAGE_H) ? src[ty * PAGE_W + tx] : 0;
      }
    }
  }

  /** Décode tout l'audio en flottants (8 bits simulés). */
  decodeAudio() {
    if (!this.hasAudio) return null;
    const n = this.frameCount * this.vpf * this.spv;
    const out = new Float32Array(n);
    adpcmDecode(this.b, this.o + this.audioOff, n, { pred: 0, idx: 0 }, out);
    return out;
  }

  title() { return this.titleOff ? this.b.subarray(this.o + this.titleOff, this.o + this.titleOff + TITLE_BYTES) : null; }
}
