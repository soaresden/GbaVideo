// worker.js — encode la vidéo en arrière-plan (un GOP à la fois ; la page en lance plusieurs en parallèle).
// Sert aussi à l'estimation de taille : garde des extraits en mémoire et mesure leur coût.
import { GbavEncoder, measureClips } from './gbav.js';

const clipStore = new Map();   // clé → extraits (tableaux d'images RGBA)

self.onmessage = (e) => {
  const m = e.data;
  try {
    if (m.type === 'gop') {
      // un groupe d'images (GOP) encodé isolément : plusieurs workers travaillent en parallèle
      const r = new GbavEncoder(m.opts).encodeGop(m.frames.map((b) => new Uint8ClampedArray(b)), m.index);
      const bufs = r.frames.map((f) => f.buffer.byteLength === f.length ? f.buffer : f.slice().buffer);
      self.postMessage({ type: 'gopDone', index: m.index, frames: bufs, stats: r.stats, recon: r.recon }, [...bufs, r.recon.buffer]);
    } else if (m.type === 'assemble') {
      const video = GbavEncoder.assemble(m.opts, m.frames.map((b) => new Uint8Array(b)), m.stats, {
        audio: m.audio ? new Int16Array(m.audio) : null,
        spv: m.spv,
        title: m.title ? new Uint8Array(m.title) : null,
      });
      self.postMessage({ type: 'done', video: video.buffer }, [video.buffer]);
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
