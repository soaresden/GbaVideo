// app.js — interface : choix de la vidéo, réglages, estimation de la place, conversion,
// aperçu GBA et export des ROMs (une ou plusieurs cartouches).
import {
  chooseSize, buildContainer, buildRom, makeTitleBlob, audioRate, findContainer, estimateSize, GbavDecoder,
  VBLANK_HZ, MAX_ROM, TITLE_W, TITLE_H,
} from './gbav.js';
import { GbaPlayer, KEY } from './preview.js';
import { decodeAudioTrack } from './audio.js';
import { openVideoFast, decodeVideo, makeFrameGrabber } from './video.js';

const $ = (id) => document.getElementById(id);
const player = new GbaPlayer($('screen'));
const settings = { width: 120, mode: 'fit', fps: 15, quality: 5, spv: 224, key: 3, parts: 1 };
const QUALITY = ['', 'Minuscule', 'Très légère', 'Légère', 'Économe', 'Équilibrée', 'Soignée', 'Belle', 'Très belle', 'Superbe', 'Maximale'];
const SAFETY = 1.06;          // l'estimation de l'image sous-évalue de 0 à 6 % (mesuré)
const FIT_TARGET = MAX_ROM * 0.97;
const CLIP_N = 6, CLIP_LEN = 10;

let file = null;          // vidéo source
let srcURL = null;
let meta = null;          // { w, h, duration }
let roms = [];            // ROMs produites par la dernière conversion complète
let busy = false;
let audioCache = null;    // { file, rate, done, promise → {pcm, peak, start} }
let playerBin = null;
let warnings = [];        // avertissements de la dernière conversion (son illisible…)

// ───────────────────────── Réglages ─────────────────────────
document.querySelectorAll('.seg').forEach((seg) => {
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b || busy) return;
    const v = b.dataset.val;
    settings[seg.dataset.set] = isNaN(+v) ? v : +v;
    syncUI(); scheduleEstimate();
  });
});
$('quality').addEventListener('input', (e) => { settings.quality = +e.target.value; syncUI(); scheduleEstimate(); });
$('partsMinus').addEventListener('click', () => setParts(settings.parts - 1));
$('partsPlus').addEventListener('click', () => setParts(settings.parts + 1));
$('title').addEventListener('input', () => scheduleEstimate(800));
function setParts(n) { if (busy) return; settings.parts = Math.max(1, Math.min(20, n)); syncUI(); scheduleEstimate(); }

function syncUI() {
  document.querySelectorAll('.seg').forEach((seg) => {
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', String(settings[seg.dataset.set]) === b.dataset.val));
  });
  $('quality').value = settings.quality;
  $('qlabel').textContent = `${settings.quality} · ${QUALITY[settings.quality]}`;
  $('partsVal').textContent = settings.parts === 1 ? '1 cartouche' : `${settings.parts} cartouches`;
  setButtons();
}
syncUI();

document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.id === 'tab-' + b.dataset.tab));
}));

const current = () => ({ ...settings, normalize: $('normalize').checked, title: $('title').value.trim() });

/** Paramètres dérivés d'un jeu de réglages. */
function derive(s) {
  const size = chooseSize(meta.w, meta.h, s.width, s.mode);
  const vpf = Math.round(VBLANK_HZ / s.fps);
  return { size, vpf, fps: VBLANK_HZ / vpf, keyInterval: Math.max(1, Math.round(s.key * VBLANK_HZ / vpf)) };
}

// ───────────────────────── Choix du fichier ─────────────────────────
const drop = $('drop');
$('file').addEventListener('change', (e) => e.target.files[0] && openFile(e.target.files[0]));
['dragenter', 'dragover'].forEach((t) => document.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => document.addEventListener(t, (e) => { e.preventDefault(); if (t === 'drop' || e.target === document.documentElement) drop.classList.remove('over'); }));
document.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) openFile(f); });
$('change').addEventListener('click', () => $('file').click());

async function openFile(f) {
  if (busy) return;
  if (/\.gba$/i.test(f.name)) return openRom(f);
  file = f; meta = null; estimate = exact = null; setButtons();
  if (srcURL) URL.revokeObjectURL(srcURL);
  srcURL = URL.createObjectURL(f);
  const v = $('srcvideo');
  v.src = srcURL;
  try { await once(v, 'loadedmetadata', 15000); } catch {
    status('❌ Ce format vidéo n\'est pas lisible par le navigateur (essaie un MP4 ou utilise tools/convert.mjs)', 0);
    return;
  }
  meta = { w: v.videoWidth, h: v.videoHeight, duration: v.duration };
  $('source').hidden = false; drop.hidden = true;
  $('srcname').textContent = '🎞️ ' + f.name;
  $('srcinfo').textContent = `${meta.w}×${meta.h} · ${fmtDur(meta.duration)} · ${(f.size / 1048576).toFixed(1)} Mo`;
  $('title').value = f.name.replace(/\.[^.]+$/, '').replace(/[_.]+/g, ' ').slice(0, 40);
  audioCache = null; roms = []; renderDownloads();
  resetEstimator();
  setButtons();
  status('✅ Vidéo prête — lance ⚡ Aperçu 10 s pour voir le rendu GBA', 0);
  overlay('⚡ Lance un aperçu de 10 s pour voir le rendu sur GBA');
  scheduleEstimate(0);
}

async function openRom(f) {
  const bytes = new Uint8Array(await f.arrayBuffer());
  if (findContainer(bytes) < 0) { status('❌ Cette ROM ne contient pas de vidéo GBA Vidéo', 0); return; }
  overlay(null);
  player.load(bytes);
  exact = romSizes([bytes]);
  renderGauge(); setStats(null);
  status(`📼 ${f.name} chargée — utilise les boutons de la console`, 100);
}

// ───────────────────────── Estimation de la place ─────────────────────────
// Six extraits de 10 images répartis dans la vidéo sont encodés à part pour mesurer le coût
// d'une image clé et d'une image ordinaire ; le son se calcule exactement.
let estWorker = null, estSeq = 0, estCalls = new Map();
let sentClips = new Set(), measureCache = new Map();
let sampleVideo = null, clipLock = Promise.resolve();
let estimate = null, estPending = false, estToken = 0, estTimer = 0;
let exact = null;         // tailles réelles après une conversion complète

function resetEstimator() {
  estWorker?.terminate();
  estWorker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  estWorker.onmessage = (e) => {
    const m = e.data, cb = estCalls.get(m.id);
    if (!cb) return;
    estCalls.delete(m.id);
    m.type === 'error' ? cb.reject(new Error(m.message)) : cb.resolve(m);
  };
  estCalls.clear(); sentClips = new Set(); measureCache = new Map();
  sampleVideo = null; estimate = null; exact = null;
}
function callEst(msg) {
  return new Promise((resolve, reject) => { const id = ++estSeq; estCalls.set(id, { resolve, reject }); estWorker.postMessage({ ...msg, id }); });
}
function locked(fn) { const p = clipLock.then(fn); clipLock = p.catch(() => {}); return p; }

async function getSampleVideo() {
  if (sampleVideo) return sampleVideo;
  const v = document.createElement('video');
  v.muted = true; v.preload = 'auto'; v.src = srcURL;
  await once(v, 'loadeddata', 20000);
  return (sampleVideo = v);
}

function ensureClips(s) {
  const { size, vpf, fps } = derive(s);
  const key = `${size.width}x${size.height}|${s.mode}|${vpf}`;
  return locked(async () => {
    if (sentClips.has(key)) return key;
    const v = await getSampleVideo();
    const grab = makeGrabber(v, size);
    const clips = [];
    for (let j = 0; j < CLIP_N; j++) {
      const t0 = Math.max(0, Math.min(meta.duration - CLIP_LEN / fps - 0.05, meta.duration * (j + 0.5) / CLIP_N));
      const clip = [];
      for (let i = 0; i < CLIP_LEN; i++) {
        v.currentTime = t0 + i / fps + 0.001;
        await once(v, 'seeked', 15000);
        clip.push(new Uint8ClampedArray(grab()).buffer);
      }
      clips.push(clip);
    }
    estWorker.postMessage({ type: 'clips', key, clips }, clips.flat());
    sentClips.add(key);
    return key;
  });
}

async function measure(s) {
  const { size, vpf } = derive(s);
  const mkey = `${size.width}x${size.height}|${s.mode}|${vpf}|q${s.quality}`;
  if (measureCache.has(mkey)) return measureCache.get(mkey);
  for (let attempt = 0; attempt < 2; attempt++) {
    const key = await ensureClips(s);
    const r = await callEst({ type: 'measure', key, opts: { width: size.width, height: size.height, vblanksPerFrame: vpf, quality: s.quality } });
    if (r.missing) { sentClips.delete(key); continue; }
    const m = { keyBytes: r.keyBytes * SAFETY, pBytes: r.pBytes * SAFETY };
    measureCache.set(mkey, m);
    return m;
  }
  throw new Error('mesure impossible');
}

/** Taille estimée d'UNE cartouche (la plus longue partie) pour ces réglages. */
function sizeOf(s, m) {
  const { vpf, keyInterval } = derive(s);
  const parts = Math.max(1, s.parts || 1);
  const e = estimateSize({ duration: meta.duration / parts, vpf, spv: s.spv, keyInterval, keyBytes: m.keyBytes, pBytes: m.pBytes, title: !!s.title, playerBytes: playerBin?.length ?? 13312 });
  return { ...e, parts, perPart: meta.duration / parts };
}
const partsNeeded = (s, m) => { for (let n = 1; n <= 40; n++) if (sizeOf({ ...s, parts: n }, m).total <= FIT_TARGET) return n; return 40; };

function scheduleEstimate(delay = 350) {
  if (!file || !meta) return;   // vidéo pas encore chargée : l'estimation partira à la fin du chargement
  exact = null;
  clearTimeout(estTimer);
  estPending = true; renderGauge();
  estTimer = setTimeout(refreshEstimate, delay);
}
async function refreshEstimate() {
  const tok = ++estToken;
  const s = current();
  try {
    await getPlayer();
    const m = await measure(s);
    if (tok !== estToken) return;
    estimate = { s, m, ...sizeOf(s, m), need: partsNeeded({ ...s, parts: 1 }, m) };
  } catch (err) { console.warn('estimation', err); }
  finally { if (tok === estToken) { estPending = false; renderGauge(); } }
}

/** Tailles réelles de ROMs produites. */
function romSizes(list) {
  const sizes = list.map((r) => {
    const c = findContainer(r);
    const d = new GbavDecoder(r, c + new DataView(r.buffer, r.byteOffset + c).getUint32(8, true));
    return { total: r.length, audio: d.audioBytes, player: c, video: r.length - d.audioBytes - c, duration: d.duration };
  });
  const big = sizes.reduce((a, b) => (b.total > a.total ? b : a));
  return { ...big, parts: list.length, all: sizes, bytesPerSec: (big.video + big.audio) / big.duration };
}

const MB = (b) => `${(b / 1048576).toFixed(1).replace('.', ',')} Mo`;
const dot = (c) => `<i class="dot" style="background:${c}"></i>`;

function renderGauge() {
  const g = $('gauge');
  if (!file && !exact) { g.hidden = true; return; }
  g.hidden = false;
  let d = exact || estimate;
  const pending = !exact && estPending;
  if (!d && !meta) { g.hidden = true; return; }
  if (!d && file) {
    // pas encore d'estimation : on montre déjà le son, exact
    const s = current(), { vpf, keyInterval } = derive(s);
    d = { ...estimateSize({ duration: meta.duration / s.parts, vpf, spv: s.spv, keyInterval, keyBytes: 0, pBytes: 0, playerBytes: 13312 }), parts: s.parts, perPart: meta.duration / s.parts, unknown: true };
  }
  const over = !d.unknown && d.total > MAX_ROM;
  g.classList.toggle('over', over && !pending);
  const scale = Math.max(MAX_ROM, d.total);
  const pct = (b) => `${(b / scale) * 100}%`;
  $('gv').style.width = d.unknown ? '12%' : pct(d.video);
  $('gv').classList.toggle('pending', pending);
  $('ga').style.width = pct(d.audio);
  $('gp').style.width = pct(d.player);
  $('glimit').hidden = !over;
  if (over) $('glimit').style.left = `calc(${(MAX_ROM / scale) * 100}% - 1px)`;
  const approx = exact ? '' : '≈ ';
  $('gtext').textContent = d.unknown ? '🔍 calcul…' : `${over ? '⚠️ ' : exact ? '✅ ' : ''}${approx}${MB(d.total)} / 32 Mo${d.parts > 1 ? ` · ×${d.parts}` : ''}`;
  const cap = d.unknown ? null : (MAX_ROM - d.player) / d.bytesPerSec;
  $('glegend').innerHTML = [
    `<span>${dot('#ff9a1f')}Image <b>${d.unknown ? '…' : approx + MB(d.video)}</b></span>`,
    `<span>${dot('#8f6bff')}Son <b>${MB(d.audio)}</b></span>`,
    d.unknown ? '' : over ? `<span>🚫 dépasse de <b>${MB(d.total - MAX_ROM)}</b></span>` : `<span>${dot('rgba(255,255,255,.25)')}Libre <b>${MB(MAX_ROM - d.total)}</b></span>`,
    d.parts > 1 ? `<span>✂️ <b>${d.parts} cartouches</b> de ${fmtDur(d.perPart ?? d.duration)}</span>` : '',
    cap ? `<span>⏱️ jusqu'à <b>${fmtDur(cap)}</b> par cartouche avec ces réglages</span>` : '',
  ].filter(Boolean).join('');
  $('gfix').hidden = !file;
  const showSplit = !exact && !pending && estimate && over;
  $('split').hidden = !showSplit;
  if (showSplit) $('splitn').textContent = estimate.need;
}

// ───────────────────────── 🪄 Faire tenir / ✂️ découper ─────────────────────────
$('split').addEventListener('click', () => { if (estimate) setParts(estimate.need); });
$('fit').addEventListener('click', autoFit);

/** Profils du plus beau au plus économe ; pour chacun, qualité minimale acceptable. */
const PROFILES = [
  { width: 160, fps: 30, spv: 304, qmin: 8 },
  { width: 160, fps: 20, spv: 304, qmin: 6 },
  { width: 160, fps: 15, spv: 224, qmin: 6 },
  { width: 120, fps: 15, spv: 224, qmin: 4 },
  { width: 120, fps: 12, spv: 224, qmin: 3 },
  { width: 120, fps: 10, spv: 176, qmin: 1 },
];
const SPV_LABEL = { 0: 'son coupé', 176: 'son 10 kHz', 224: 'son 13 kHz', 304: 'son 18 kHz' };

/** 🪄 Cherche les plus beaux réglages qui remplissent au mieux une cartouche (vers le haut comme vers le bas). */
async function autoFit() {
  if (busy || !file) return;
  busy = true; setButtons();
  const base = { ...current(), parts: 1 };
  let tests = 0;
  const fits = async (s) => {
    tests++;
    status(`🪄 Recherche des plus beaux réglages pour 32 Mo… (essai ${tests})`, Math.min(95, tests * 7));
    return sizeOf(s, await measure(s)).total <= FIT_TARGET;
  };
  let found = null;
  try {
    for (const p of PROFILES) {
      // on garde le cadrage, la précision des sauts et le choix « muet » de l'utilisateur
      const s = { ...base, width: p.width, fps: p.fps, spv: base.spv ? p.spv : 0 };
      if (!(await fits({ ...s, quality: p.qmin }))) continue;
      let lo = p.qmin, hi = 10;   // lo tient toujours : on cherche la qualité la plus haute qui tient
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (await fits({ ...s, quality: mid })) lo = mid; else hi = mid - 1;
      }
      found = { ...s, quality: lo };
      break;
    }
  } catch (err) { console.warn(err); }
  busy = false; setButtons();
  if (found) {
    const before = JSON.stringify([base.width, base.fps, base.spv, base.quality]);
    Object.assign(settings, { width: found.width, fps: found.fps, spv: found.spv, quality: found.quality, parts: 1 });
    syncUI(); scheduleEstimate(0);
    const same = before === JSON.stringify([found.width, found.fps, found.spv, found.quality]);
    const desc = `${found.width === 160 ? '🔍 détaillée' : '🧱 compacte'}, ${found.fps} i/s, ${SPV_LABEL[found.spv]}, qualité ${QUALITY[found.quality].toLowerCase()} (${found.quality})`;
    status(same ? `🪄 Tes réglages étaient déjà les meilleurs : ${desc}` : `🪄 Réglages optimisés ! ${desc}`, 100);
    if (!same) celebrate();
  } else {
    // même au minimum ça ne tient pas : on découpe avec un profil équilibré
    const p = PROFILES[3];
    const s = { ...base, width: p.width, fps: p.fps, spv: base.spv ? p.spv : 0, quality: 5 };
    Object.assign(settings, { width: s.width, fps: s.fps, spv: s.spv, quality: s.quality });
    syncUI();
    setParts(partsNeeded(s, await measure(s)));
    status(`✂️ Trop long pour une seule cartouche, même au minimum : découpage en ${settings.parts} cartouches de ${fmtDur(meta.duration / settings.parts)}`, 100);
  }
}

// ───────────────────────── Conversion ─────────────────────────
$('quick').addEventListener('click', () => convert(true));
$('full').addEventListener('click', () => convert(false));
$('download').addEventListener('click', () => roms[0] && downloadRom(roms[0], 0));

function romName(i) {
  const base = ($('title').value.trim() || 'video').replace(/[\\/:*?"<>|]+/g, '').slice(0, 60);
  return roms.length > 1 ? `${base} (${i + 1} sur ${roms.length}).gba` : `${base}.gba`;
}
function downloadRom(r, i) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([r], { type: 'application/octet-stream' }));
  a.download = romName(i); a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function renderDownloads() {
  const box = $('downloads');
  box.querySelector('.parts')?.remove();
  $('download').hidden = roms.length > 1;
  $('download').disabled = busy || roms.length !== 1;
  if (roms.length > 1) {
    const g = document.createElement('div'); g.className = 'parts';
    roms.forEach((r, i) => {
      const b = document.createElement('button');
      b.className = 'btn success small';
      b.textContent = `💾 Partie ${i + 1} · ${MB(r.length)}`;
      b.title = 'Télécharger et revoir cette partie dans la console';
      b.addEventListener('click', () => { downloadRom(r, i); player.load(r); });
      g.appendChild(b);
    });
    box.appendChild(g);
  }
}

async function convert(quick) {
  if (busy || !file) return;
  busy = true; setButtons();
  player.stop();
  const s = current();
  const v = $('srcvideo');
  const t0 = performance.now();
  warnings = [];
  const warn = (msg) => (warnings.length ? `${msg} — ${[...new Set(warnings)].join(' · ')}` : msg);
  try {
    if (quick) {
      const start = Math.min(v.currentTime || 0, Math.max(0, meta.duration - 10));
      const r = await convertRange(s, start, Math.min(10, meta.duration - start), '⚡ Aperçu', true);
      player.load(r.rom);
      setStats(r, true);
      status(warn(`✅ Aperçu prêt en ${((performance.now() - t0) / 1000).toFixed(1)} s — joue avec les boutons de la console 🎮`), 100);
    } else {
      const n = Math.max(1, s.parts), len = meta.duration / n, out = [];
      let last = null;
      for (let i = 0; i < n; i++) {
        const start = i * len;
        const part = { ...s, title: n > 1 && s.title ? `${s.title} · ${i + 1}/${n}` : s.title };
        last = await convertRange(part, start, i === n - 1 ? meta.duration - start : len, n > 1 ? `🎬 Partie ${i + 1}/${n}` : '🎬 Conversion');
        out.push(last.rom);
      }
      roms = out;
      player.load(roms[0]);
      exact = romSizes(roms);
      renderGauge(); setStats(last, false);
      const secs = (performance.now() - t0) / 1000;
      status(warn(n > 1 ? `🎉 ${n} cartouches prêtes en ${fmtDur(secs)} !` : `🎉 Cartouche prête : ${MB(roms[0].length)} en ${fmtDur(secs)} !`), 100);
      celebrate();
      if (exact.total > MAX_ROM) status('⚠️ La ROM dépasse 32 Mo : elle marche dans un émulateur, pas sur une vraie cartouche', 100);
    }
  } catch (err) {
    console.error(err);
    status('❌ ' + err.message, 0);
  } finally {
    v.pause(); v.playbackRate = 1; v.controls = true;
    busy = false; setButtons(); renderDownloads();
  }
}

const POOL = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 2));   // workers d'encodage

/** Encode [start, start+dur] et renvoie { rom, stats, dur, audio }. */
async function convertRange(s, start, dur, label, quick = false) {
  const v = $('srcvideo');
  const { size, vpf, fps, keyInterval } = derive(s);
  const total = Math.max(1, Math.floor(dur * fps));
  const t0 = performance.now();
  const opts = { width: size.width, height: size.height, vblanksPerFrame: vpf, keyInterval, quality: s.quality };
  // plusieurs workers : chaque groupe d'images (GOP, ≈ 3 s) est indépendant et part dans le moins occupé
  const n = Math.min(POOL, Math.ceil(total / keyInterval));
  const workers = Array.from({ length: n }, () => new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }));
  const load = new Array(n).fill(0), results = [];
  let encoded = 0, sent = 0, inflight = 0, gi = 0, shown = -1, gop = [], waiters = [], failure = null;
  const wakeAll = () => { const w = waiters; waiters = []; w.forEach((f) => f()); };
  const fail = (err) => { failure = failure || err; wakeAll(); };
  workers.forEach((w, wi) => {
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'gopDone') {
        results[m.index] = m; load[wi]--; inflight--; encoded += m.frames.length;
        if (m.index > shown) { shown = m.index; overlay(null); player.showRaw(m.recon, size.width, size.height); }
        progress(); wakeAll();
      } else if (m.type === 'done') { w.resolveDone?.(m); }
      else if (m.type === 'error') fail(new Error(m.message));
    };
    w.onerror = (e) => fail(new Error(e.message || 'erreur du worker'));
  });
  const sendGop = () => {
    if (!gop.length) return;
    let wi = 0; for (let i = 1; i < n; i++) if (load[i] < load[wi]) wi = i;
    load[wi]++; inflight++;
    workers[wi].postMessage({ type: 'gop', opts, index: gi++, frames: gop }, gop);
    gop = [];
  };
  const waitFor = async (cond) => { while (!cond()) { if (failure) throw failure; await new Promise((r) => waiters.push(r)); } if (failure) throw failure; };
  const progress = () => {
    const p = (encoded + sent) / 2 / total;
    const el = (performance.now() - t0) / 1000;
    const eta = p > 0.02 ? Math.round(el / p - el) : null;
    status(`⏳ ${label} : ${Math.min(100, Math.round(p * 100))} %${eta != null ? ` · encore ≈ ${fmtDur(eta)}` : ''}`, p * 100);
  };
  try {
    let audioErr = null;
    const audioP = s.spv ? extractAudio(start, dur, s.spv, s.normalize, quick).catch((err) => { console.warn(err); audioErr = err; return null; }) : Promise.resolve(null);
    const sink = {
      ...size, fps, start, total,
      onFrame: (data) => { gop.push(data.buffer); sent++; if (gop.length === keyInterval) sendGop(); progress(); },
      // l'encodage est en retard : on attend qu'un worker se libère (la mémoire reste bornée)
      shouldWait: () => inflight >= n + 2,
      wait: () => waitFor(() => inflight < n + 2),
    };
    let fast = await openVideoFast(file);
    if (fast) {
      try { await extractFramesFast(fast, sink); } catch (err) {
        if (sent || failure) throw err;
        console.warn('décodage rapide en échec, lecture classique :', err); fast = null;   // rien d'envoyé : on peut se rabattre
      }
    }
    if (!fast) await extractFrames(v, sink);
    sendGop();
    await waitFor(() => inflight === 0);
    // le son se décode en parallèle des images ; on affiche où il en est s'il reste à attendre
    const tick = setInterval(() => {
      const p = audioProgress;
      status(`🔊 ${label} : préparation du son… ${Math.round(p * 100)} %`, 99);
    }, 250);
    let audio;
    try { audio = await audioP; } finally { clearInterval(tick); }
    if (s.spv && !audio) warnings.push(`🔇 son illisible (${audioErr?.message || 'format inconnu'}) : cartouche muette`);
    // assemblage (dans un worker : l'ADPCM d'un long son prend un moment)
    const frames = [], stats = { blocks: [0, 0, 0, 0], videoBytes: 0, sse: 0, px: 0 };
    for (const r of results) {
      frames.push(...r.frames);
      r.stats.blocks.forEach((b, i) => { stats.blocks[i] += b; });
      stats.videoBytes += r.stats.videoBytes; stats.sse += r.stats.sse; stats.px += r.stats.px;
    }
    const title = s.title ? renderTitle(s.title) : null;
    const done = new Promise((res) => { workers[0].resolveDone = res; });
    workers[0].postMessage({ type: 'assemble', opts, frames, stats, audio: audio?.buffer ?? null, spv: audio ? s.spv : 0, title: title?.buffer ?? null },
      [...frames, audio?.buffer, title?.buffer].filter(Boolean));
    const res = await Promise.race([done, waitFor(() => false)]);
    const bin = await getPlayer();
    const rom = buildRom(bin, buildContainer([new Uint8Array(res.video)]));
    const psnr = stats.px ? 10 * Math.log10(961 / (stats.sse / stats.px)) : 0;
    return { rom, stats: { blocks: stats.blocks, psnr }, dur, audio: !!audio, bytesPerSec: (rom.length - bin.length) / dur, fast: !!fast };
  } finally {
    workers.forEach((w) => w.terminate());
  }
}

function makeGrabber(v, size) {
  const { width: W, height: H, crop } = size;
  const big = document.createElement('canvas'); big.width = W * 4; big.height = H * 4;
  const small = document.createElement('canvas'); small.width = W; small.height = H;
  const bctx = big.getContext('2d'), sctx = small.getContext('2d', { willReadFrequently: true });
  bctx.imageSmoothingQuality = 'high'; sctx.imageSmoothingQuality = 'high';
  return () => {
    bctx.drawImage(v, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, W * 4, H * 4);
    sctx.drawImage(big, 0, 0, W, H);
    return sctx.getImageData(0, 0, W, H).data;
  };
}

/**
 * Décodage rapide (WebCodecs) : chaque image GBA reprend l'image source affichée à cet instant,
 * comme le ferait la lecture, mais sans attendre le temps réel.
 */
async function extractFramesFast(fast, o) {
  const { fps, start, total } = o;
  const grab = makeFrameGrabber(o);
  let next = 0, prev = null, prevPix = null;
  const emitPrev = async () => {
    if (!prevPix) prevPix = await grab(prev);
    o.onFrame(new Uint8ClampedArray(prevPix));
    next++;
    if (o.shouldWait()) await o.wait();
  };
  try {
    await decodeVideo(file, fast, start, start + total / fps, async (f, t) => {
      if (!prev) { prev = f; return true; }        // la toute première image vaut pour le début
      while (next < total && start + next / fps < t - 1e-4) await emitPrev();
      prev.close(); prev = f; prevPix = null;
      return next < total;
    });
    while (next < total && prev) await emitPrev();
    if (next < total) throw new Error('aucune image décodée');
  } finally {
    prev?.close();
  }
}

/** Lit la vidéo (accélérée, muette) et capture une image à chaque instant voulu. */
async function extractFrames(v, o) {
  const { fps, start, total } = o;
  const grab = makeGrabber(v, o);
  v.controls = false; v.pause();
  v.currentTime = start;
  await once(v, 'seeked', 20000);
  let next = 0, held = false;
  const emit = async (img) => {
    o.onFrame(new Uint8ClampedArray(img));
    next++;
    // l'encodeur est en retard : on met la lecture en pause le temps qu'il rattrape
    if (o.shouldWait() && !v.paused) { v.pause(); held = true; }
    while (o.shouldWait()) await o.wait();
  };

  if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype)) {
    // repli : une recherche par image (plus lent mais exact)
    while (next < total) {
      v.currentTime = start + next / fps + 0.001;
      await once(v, 'seeked', 20000);
      await emit(grab());
    }
    return;
  }

  let prev = grab();
  await new Promise((resolve, reject) => {
    let finished = false;
    const finish = async () => {
      if (finished) return; finished = true;
      v.pause();
      while (next < total) await emit(prev);
      resolve();
    };
    const onFrame = async (_now, md) => {
      if (finished) return;
      const t = md.mediaTime - start;
      while (next < total && next / fps < t - 1e-4) await emit(prev);
      if (next >= total) return finish();
      prev = grab();
      v.requestVideoFrameCallback(onFrame);
      if (held) { held = false; await v.play().catch(reject); }
    };
    v.requestVideoFrameCallback(onFrame);
    v.onended = finish;
    v.playbackRate = 2;
    v.play().catch(reject);
  });
  v.onended = null;
}

let audioProgress = 0;     // avancement (0..1) du décodage du son en cours

/** Décode (une seule fois par fichier et par débit) toute la piste son, en continu. */
function audioTrack(rate) {
  if (!audioCache || audioCache.file !== file || audioCache.rate !== rate) {
    const c = { file, rate, done: false, promise: null };
    c.promise = decodeAudioTrack(file, rate, (p) => { audioProgress = p; });
    c.promise.then(() => { c.done = true; }, () => {});
    audioCache = c;
  }
  return audioCache;
}

/**
 * Extrait [start, start+dur] du son au débit du lecteur, en mono 16 bits.
 * Aperçu : on ne décode que ce passage (sauf si toute la piste est déjà prête).
 */
async function extractAudio(start, dur, spv, normalize, quick) {
  const rate = Math.round(audioRate(spv));
  audioProgress = 0;
  const full = audioCache && audioCache.file === file && audioCache.rate === rate ? audioCache : null;
  let r;
  if (quick && !full) r = await decodeAudioTrack(file, rate, (p) => { audioProgress = p; }, { from: start, to: start + dur });
  else r = await audioTrack(rate).promise;
  // gain calculé sur toute la piste (conversion) : toutes les parties gardent le même volume
  const g = normalize && r.peak > 1e-4 ? Math.min(8, 0.92 / r.peak) : 1;
  const s0 = Math.round((start - r.start) * rate), n = Math.floor(dur * rate);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const v = r.pcm[s0 + i] ?? 0;
    out[i] = g === 1 ? v : Math.max(-32768, Math.min(32767, Math.round(v * g)));
  }
  return out;
}

function renderTitle(text) {
  const c = document.createElement('canvas'); c.width = TITLE_W; c.height = TITLE_H;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.fillStyle = '#000'; x.fillRect(0, 0, TITLE_W, TITLE_H);
  x.fillStyle = '#fff'; x.font = 'bold 12px "Segoe UI", system-ui, sans-serif'; x.textBaseline = 'middle';
  x.fillText(text, 4, TITLE_H / 2 + 0.5);
  const d = x.getImageData(0, 0, TITLE_W, TITLE_H).data;
  const g = new Uint8Array(TITLE_W * TITLE_H);
  for (let i = 0; i < g.length; i++) g[i] = Math.round(d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11);
  return makeTitleBlob(g);
}

async function getPlayer() {
  if (!playerBin) playerBin = new Uint8Array(await (await fetch(new URL('./player.gba', import.meta.url))).arrayBuffer());
  return playerBin;
}

// ───────────────────────── Affichage ─────────────────────────
function status(text, pct) { $('ptext').textContent = text; $('pbar').style.width = `${Math.max(0, Math.min(100, pct))}%`; }
function overlay(text) { const o = $('overlay'); o.hidden = !text; if (text) o.firstElementChild.textContent = text; }
function setButtons() {
  $('quick').disabled = $('full').disabled = $('fit').disabled = $('split').disabled = busy || !file || !meta;
  $('quick').textContent = busy ? '⏳ …' : '⚡ Aperçu 10 s';
  $('full').textContent = settings.parts > 1 && !busy ? `🎬 Convertir en ${settings.parts} cartouches` : '🎬 Convertir tout';
  if (busy) $('download').disabled = true;
}

function setStats(r, quick) {
  if (!r) { $('stats').innerHTML = ''; return; }
  const b = r.stats.blocks, nb = b.reduce((a, c) => a + c, 0) || 1;
  $('stats').innerHTML = [
    quick ? '⚡ aperçu' : '🎬 rendu',
    `📈 <b>${(r.bytesPerSec / 1024).toFixed(1)} Ko/s</b>`,
    `🎯 netteté <b>${r.stats.psnr.toFixed(1)} dB</b>`,
    `⏭️ <b>${Math.round(b[0] / nb * 100)} %</b> repris`,
  ].map((s) => `<span>${s}</span>`).join('');
}

function celebrate() {
  const em = ['🎉', '✨', '📼', '🎮', '⭐', '🍿'];
  for (let i = 0; i < 28; i++) {
    const s = document.createElement('span');
    s.className = 'confetti';
    s.textContent = em[i % em.length];
    s.style.left = `${Math.random() * 100}vw`;
    s.style.animationDuration = `${1.6 + Math.random() * 1.6}s`;
    s.style.animationDelay = `${Math.random() * 0.4}s`;
    document.body.appendChild(s);
    setTimeout(() => s.remove(), 3800);
  }
}

// ───────────────────────── Commandes de la console ─────────────────────────
document.querySelectorAll('.console [data-k]').forEach((b) => {
  const k = KEY[b.dataset.k];
  b.addEventListener('pointerdown', (e) => { e.preventDefault(); b.setPointerCapture(e.pointerId); b.classList.add('pressed'); player.press(k); });
  const up = () => { b.classList.remove('pressed'); player.release(k); };
  b.addEventListener('pointerup', up);
  b.addEventListener('pointercancel', up);
});
const KEYMAP = { ' ': 'A', a: 'A', b: 'B', l: 'L', r: 'R', s: 'SELECT', Enter: 'START', ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT' };
const keyBtn = (name) => document.querySelector(`.console [data-k="${name}"]`);
for (const [type, fn] of [['keydown', 'press'], ['keyup', 'release']]) {
  document.addEventListener(type, (e) => {
    if (e.target.closest('input, textarea, video') || e.ctrlKey || e.metaKey || e.altKey) return;
    const name = KEYMAP[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (!name || !player.dec) return;
    e.preventDefault();
    if (e.repeat) return;
    player[fn](KEY[name]);
    keyBtn(name)?.classList.toggle('pressed', fn === 'press');
  });
}

// ───────────────────────── Utilitaires ─────────────────────────
function once(el, ev, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { el.removeEventListener(ev, h); reject(new Error(`délai dépassé (${ev})`)); }, timeout);
    const h = () => { clearTimeout(t); resolve(); };
    el.addEventListener(ev, h, { once: true });
  });
}
function fmtDur(s) {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h} h ${String(m).padStart(2, '0')}` : m ? `${m} min ${String(r).padStart(2, '0')} s` : `${r} s`;
}
