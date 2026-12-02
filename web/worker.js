// worker.js — encode la vidéo en arrière-plan pour garder la page fluide.
// Sert aussi à l'estimation de taille : garde des extraits en mémoire et mesure leur coût.
import { GbavEncoder, measureClips } from './gbav.js';

let enc = null;
let lastRecon = -10;
const clipStore = new Map();   // clé → extraits (tableaux d'images RGBA)

self.onmessage = (e) => {
  const m = e.data;
  try {
    if (m.type === 'start') {
      enc = new GbavEncoder(m.opts);
      lastRecon = -10;
      enc.onRecon = (i, pix) => {
        if (i - lastRecon >= 2) { lastRecon = i; self.postMessage({ type: 'recon', i, pix }, [pix.buffer]); }
      };
    } else if (m.type === 'frame') {
      const before = enc.frames.length;
      enc.pushFrame(new Uint8ClampedArray(m.data));
      if (enc.frames.length !== before) self.postMessage({ type: 'progress', encoded: enc.frames.length });
    } else if (m.type === 'finish') {
      const video = enc.finish({
        audio: m.audio ? new Int16Array(m.audio) : null,
        spv: m.spv,
        title: m.title ? new Uint8Array(m.title) : null,
      });
      self.postMessage({
        type: 'done', video: video.buffer,
        stats: { blocks: enc.stats.blocks, psnr: enc.psnr, frames: enc.frames.length, videoBytes: enc.stats.videoBytes },
      }, [video.buffer]);
    } else if (m.type === 'clips') {
      clipStore.set(m.key, m.clips.map((c) => c.map((b) => new Uint8ClampedArray(b))));
      while (clipStore.size > 4) clipStore.delete(clipStore.keys().next().value);
    } else if (m.type === 'measure') {
      const clips = clipStore.get(m.key);
      if (!clips) { self.postMessage({ type: 'measured', id: m.id, missing: true }); return; }
      self.postMessage({ type: 'measured', id: m.id, ...measureClips(clips, m.opts) });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, message: String(err?.message || err) });
  }
};
