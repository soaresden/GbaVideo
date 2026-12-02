// video.js — décodage rapide des images d'un MP4 avec le décodeur du navigateur (WebCodecs).
// Contrairement à la lecture par <video>, rien n'est lié au temps réel : on décode aussi vite
// que la machine le permet, en ne lisant que les paquets d'image utiles.
import { readMp4, readRuns } from './mp4.js';

/**
 * Prépare le décodage rapide de `file`, ou renvoie null s'il n'est pas possible
 * (pas un MP4, codec non pris en charge…) : on se rabat alors sur la lecture par <video>.
 */
export async function openVideo(file) {
  if (typeof VideoDecoder === 'undefined') return null;
  let info;
  try { info = await readMp4(file); } catch { return null; }
  const t = info.video;
  if (!t || !t.sizes.length) return null;
  const cfg = { codec: t.codec, codedWidth: t.width, codedHeight: t.height };
  if (t.description) cfg.description = t.description;
  const sup = await VideoDecoder.isConfigSupported(cfg).catch(() => ({ supported: false }));
  if (!sup.supported) { console.warn('décodage rapide impossible pour', t.codec); return null; }
  return { track: t, cfg, codec: t.codec };
}

/**
 * Décode les images couvrant [from, to] (secondes) et les passe à `onFrame(frame, t)` dans l'ordre
 * d'affichage. `onFrame` devient propriétaire de la VideoFrame (il doit la fermer) et renvoie
 * false pour arrêter. Il peut être asynchrone : le décodage attend.
 */
export async function decodeVideo(file, v, from, to, onFrame) {
  const t = v.track, n = t.sizes.length;
  const sec = (k) => (t.times[k] + t.comp[k]) / t.timescale - t.skip;   // instant d'affichage
  const dts = (k) => t.times[k] / t.timescale - t.skip;                 // instant de décodage
  const isKey = (k) => !t.sync || t.sync[k] === 1;
  // on part de la dernière image clé affichée avant `from`
  let i0 = 0;
  for (let k = 0; k < n; k++) { if (dts(k) > from + 1) break; if (isKey(k) && sec(k) <= from + 1e-3) i0 = k; }
  let i1 = i0;
  while (i1 < n && dts(i1) <= to + 1) i1++;   // marge d'une seconde pour les images réordonnées

  const queue = [];
  let failure = null, wake = null, stop = false;
  const dec = new VideoDecoder({
    output: (f) => { if (stop) f.close(); else queue.push(f); wake?.(); },
    error: (e) => { failure = e; wake?.(); },
  });
  dec.configure(v.cfg);
  // attend une image décodée ou une place libre dans le décodeur (événements : pas de minuterie,
  // donc pas de ralentissement quand l'onglet est en arrière-plan)
  const nap = () => new Promise((r) => { wake = r; dec.addEventListener('dequeue', r, { once: true }); }).then(() => { wake = null; });

  // vide la file d'images décodées
  const drain = async () => {
    while (queue.length) {
      const f = queue.shift();
      if (stop) { f.close(); continue; }
      if ((await onFrame(f, f.timestamp / 1e6)) === false) stop = true;
    }
  };
  try {
    await readRuns(file, t, i0, i1, async (bytes, r) => {
      for (let k = r.first; k < r.last; k++) {
        if (failure) throw failure;
        if (stop) return false;
        const o = t.offsets[k] - r.start;
        dec.decode(new EncodedVideoChunk({
          type: isKey(k) ? 'key' : 'delta',
          timestamp: Math.round(sec(k) * 1e6),
          duration: Math.round(t.durs[k] / t.timescale * 1e6),
          data: bytes.subarray(o, o + t.sizes[k]),
        }));
        // on n'avance que si le décodeur et la file suivent (le décodeur matériel a peu d'images en réserve)
        while (!stop && (dec.decodeQueueSize > 6 || queue.length > 2)) {
          await drain();
          if (dec.decodeQueueSize > 6) await nap();
        }
      }
    });
    if (!stop && !failure) await dec.flush();
    await drain();
    if (failure) throw failure;
  } finally {
    stop = true;
    while (queue.length) queue.shift().close();
    if (dec.state !== 'closed') dec.close();
  }
}

/**
 * Capture d'une VideoFrame à la taille GBA : `size` = { width, height, crop } (crop en pixels d'affichage).
 * Images 8 bits I420 / NV12 en mémoire (décodage logiciel) : copie directe puis moyenne par zone
 * en JavaScript — bien plus rapide que de relire un canvas. Sinon : passage par un canvas.
 * @returns {(frame: VideoFrame) => Promise<Uint8ClampedArray>}  RGBA width×height
 */
export function makeFrameGrabber(size) {
  const { width: W, height: H, crop } = size;
  const out = new Uint8ClampedArray(W * H * 4);
  let buf = null;
  const small = document.createElement('canvas'); small.width = W; small.height = H;
  const sctx = small.getContext('2d', { willReadFrequently: true }); sctx.imageSmoothingQuality = 'high';
  const viaCanvas = (f) => {
    sctx.drawImage(f, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, W, H);
    return sctx.getImageData(0, 0, W, H).data;
  };
  // bornes de chaque pixel de sortie dans l'image source (entiers, au moins 1 pixel)
  const ranges = (o0, len, n, step) => {
    const r = new Int32Array(n * 2);
    for (let i = 0; i < n; i++) {
      const a = Math.floor((o0 + (i * len) / n) / step), b = Math.floor((o0 + ((i + 1) * len) / n) / step);
      r[i * 2] = a; r[i * 2 + 1] = Math.max(a + 1, b);
    }
    return r;
  };
  let geo = null;
  return async (f) => {
    const fmt = f.format;
    if (fmt !== 'I420' && fmt !== 'NV12') return new Uint8ClampedArray(viaCanvas(f));
    const vr = f.visibleRect, kx = vr.width / f.displayWidth, ky = vr.height / f.displayHeight;
    const key = `${fmt}${f.codedWidth}x${f.codedHeight}${vr.x},${vr.y},${vr.width},${vr.height}`;
    if (!geo || geo.key !== key) {
      const x0 = vr.x + crop.sx * kx, y0 = vr.y + crop.sy * ky, cw = crop.sw * kx, ch = crop.sh * ky;
      geo = { key, lx: ranges(x0, cw, W, 1), ly: ranges(y0, ch, H, 1), cx: ranges(x0, cw, W, 2), cy: ranges(y0, ch, H, 2) };
    }
    const n = f.allocationSize();
    if (!buf || buf.length < n) buf = new Uint8Array(n);
    const layout = await f.copyTo(buf);
    const Y = layout[0], U = layout[1], V = layout[2];
    // couleurs : matrice et plage de la vidéo (BT.709 pour la HD, BT.601 sinon)
    const cs = f.colorSpace || {};
    const m709 = cs.matrix ? cs.matrix === 'bt709' : f.displayHeight >= 600;
    const full = cs.fullRange === true;
    const [kr, kb] = m709 ? [0.2126, 0.0722] : [0.299, 0.114];
    const kg = 1 - kr - kb;
    const ys = full ? 1 : 255 / 219, yo = full ? 0 : 16, cs2 = full ? 1 : 255 / 224;
    const rv = 2 * (1 - kr) * cs2, bu = 2 * (1 - kb) * cs2;
    const gu = -bu * kb / kg, gv = -rv * kr / kg;
    const { lx, ly, cx, cy } = geo;
    for (let oy = 0; oy < H; oy++) {
      const ya = ly[oy * 2], yb = ly[oy * 2 + 1], ca = cy[oy * 2], cb = cy[oy * 2 + 1];
      for (let ox = 0; ox < W; ox++) {
        const xa = lx[ox * 2], xb = lx[ox * 2 + 1];
        let s = 0;
        for (let y = ya; y < yb; y++) { let p = Y.offset + y * Y.stride + xa; for (let x = xa; x < xb; x++) s += buf[p++]; }
        const yv = s / ((yb - ya) * (xb - xa));
        const ua = cx[ox * 2], ub = cx[ox * 2 + 1];
        let su = 0, sv = 0;
        if (fmt === 'I420') {
          for (let y = ca; y < cb; y++) {
            let pu = U.offset + y * U.stride + ua, pv = V.offset + y * V.stride + ua;
            for (let x = ua; x < ub; x++) { su += buf[pu++]; sv += buf[pv++]; }
          }
        } else {
          for (let y = ca; y < cb; y++) {
            let p = U.offset + y * U.stride + ua * 2;
            for (let x = ua; x < ub; x++) { su += buf[p++]; sv += buf[p++]; }
          }
        }
        const cn = (cb - ca) * (ub - ua);
        const L = (yv - yo) * ys, u = su / cn - 128, v = sv / cn - 128;
        const o = (oy * W + ox) * 4;
        out[o] = L + rv * v; out[o + 1] = L + gu * u + gv * v; out[o + 2] = L + bu * u; out[o + 3] = 255;
      }
    }
    return out.slice();
  };
}

/** Variante d'ouverture qui préfère le décodage logiciel (images en mémoire, lecture rapide des pixels). */
export async function openVideoFast(file) {
  const v = await openVideo(file);
  if (!v) return null;
  const sw = { ...v.cfg, hardwareAcceleration: 'prefer-software' };
  if ((await VideoDecoder.isConfigSupported(sw).catch(() => ({}))).supported) v.cfg = sw;
  return v;
}
