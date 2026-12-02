#!/usr/bin/env node
// Convertit une vidéo (MP4, MKV, AVI…) en ROM Game Boy Advance jouable.
// Usage : node tools/convert.mjs video.mp4 [-o sortie.gba] [options]
//   --width 120|160      largeur de la vidéo GBA (120 = ×2 net, 160 = ×1,5 détaillé)
//   --fps 30|20|15|12|10 images par seconde (défaut 15)
//   --quality 1..10      qualité (défaut 5)
//   --audio 0|176|224|304 échantillons par VBlank (0 = muet, 224 = 13,4 kHz par défaut)
//   --key 3              secondes entre deux images clés (précision des sauts)
//   --mode fit|fill      bandes noires ou recadrage plein écran
//   --title "…"          titre affiché dans le HUD (défaut : nom du fichier)
//   --start s --duration s   ne convertir qu'un extrait
//   --ffmpeg chemin      ffmpeg.exe (sinon variable FFMPEG, sinon PATH)
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GbavEncoder, chooseSize, buildContainer, buildRom, makeTitleBlob,
  VBLANK_HZ, audioRate, MAX_ROM, TITLE_W, TITLE_H, CPU_HZ, VBLANK_CYCLES,
} from '../web/gbav.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o') o.out = argv[++i];
    else if (a.startsWith('--')) {
      const k = a.slice(2);
      if (k.startsWith('no-')) o[k.slice(3)] = false;
      else o[k] = argv[++i];
    } else o._.push(a);
  }
  return o;
}

const args = parseArgs(process.argv.slice(2));
if (!args._[0]) {
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 14).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(1);
}
const input = args._[0];
const ffmpeg = args.ffmpeg || process.env.FFMPEG || 'ffmpeg';
const ffprobe = path.join(path.dirname(ffmpeg), path.basename(ffmpeg).replace(/ffmpeg/i, 'ffprobe'));
const width = +(args.width ?? 120);
const fps = +(args.fps ?? 15);
const vpf = Math.max(2, Math.min(6, Math.round(VBLANK_HZ / fps)));
const quality = +(args.quality ?? 5);
const spv = +(args.audio ?? 224);
const keySec = +(args.key ?? 3);
const mode = args.mode ?? 'fit';
const title = args.title ?? path.basename(input).replace(/\.[^.]+$/, '');
const out = args.out ?? input.replace(/\.[^.]+$/, '') + '.gba';
const seek = args.start != null ? ['-ss', String(args.start)] : [];
const limit = args.duration != null ? ['-t', String(args.duration)] : [];

// ── Analyse de la source ──
const probe = spawnSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', input], { encoding: 'utf8' });
if (probe.status !== 0) { console.error('ffprobe a échoué :', probe.stderr || probe.error); process.exit(1); }
const info = JSON.parse(probe.stdout);
const srcW = info.streams[0].width, srcH = info.streams[0].height;
const size = chooseSize(srcW, srcH, width, mode);
const { sx, sy, sw, sh } = size.crop;
const W = size.width, H = size.height;
const frameRate = `${CPU_HZ}/${VBLANK_CYCLES * vpf}`;
const keyInterval = Math.max(1, Math.round(keySec * VBLANK_HZ / vpf));
console.log(`🎬 ${path.basename(input)} ${srcW}×${srcH} → ${W}×${H} à ${(VBLANK_HZ / vpf).toFixed(2)} i/s, qualité ${quality}, son ${spv ? Math.round(audioRate(spv)) + ' Hz' : 'muet'}`);

// ── Son ──
let audio = null;
if (spv) {
  const r = spawnSync(ffmpeg, ['-v', 'error', ...seek, ...limit, '-i', input, '-vn', '-ac', '1', '-ar', String(Math.round(audioRate(spv))), '-f', 's16le', '-'], { maxBuffer: 1 << 30 });
  if (r.status === 0 && r.stdout.length) {
    audio = new Int16Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + (r.stdout.length & ~1)));
    if (args.normalize !== false) {
      let peak = 1; for (const s of audio) peak = Math.max(peak, Math.abs(s));
      const g = Math.min(8, 30000 / peak);
      if (g > 1.05) for (let i = 0; i < audio.length; i++) audio[i] = Math.round(audio[i] * g);
    }
  } else console.warn('⚠️  pas de piste son exploitable, vidéo muette');
}

// ── Titre (rendu par ffmpeg drawtext) ──
function renderTitle(text) {
  try {
    const tmp = path.join(os.tmpdir(), `gbav-title-${process.pid}.txt`);
    fs.writeFileSync(tmp, text);
    const esc = (p) => p.replace(/\\/g, '/').replace(/:/g, '\\:');
    const fonts = ['C:/Windows/Fonts/segoeuib.ttf', 'C:/Windows/Fonts/arialbd.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'];
    const font = fonts.find((f) => fs.existsSync(f));
    const dt = `drawtext=${font ? `fontfile='${esc(font)}':` : ''}textfile='${esc(tmp)}':fontcolor=white:fontsize=12:x=4:y=(h-th)/2`;
    const r = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=black:s=${TITLE_W}x${TITLE_H}`, '-vf', dt, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    fs.rmSync(tmp, { force: true });
    if (r.status === 0 && r.stdout.length === TITLE_W * TITLE_H) return makeTitleBlob(new Uint8Array(r.stdout));
  } catch { /* pas de titre */ }
  return null;
}

// ── Vidéo ──
const enc = new GbavEncoder({ width: W, height: H, vblanksPerFrame: vpf, keyInterval, quality });
const vf = `fps=${frameRate},crop=${Math.round(sw)}:${Math.round(sh)}:${Math.round(sx)}:${Math.round(sy)},scale=${W}:${H}:flags=area`;
const proc = spawn(ffmpeg, ['-v', 'error', ...seek, ...limit, '-i', input, '-an', '-vf', vf, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { stdio: ['ignore', 'pipe', 'inherit'] });
const fsize = W * H * 3;
let pending = Buffer.alloc(0);
const t0 = Date.now();
const total = Math.floor((args.duration ?? +info.format.duration) * VBLANK_HZ / vpf);
for await (const chunk of proc.stdout) {
  pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
  while (pending.length >= fsize) {
    enc.pushFrame(pending.subarray(0, fsize));
    pending = pending.subarray(fsize);
    if (enc.frameCount % 150 === 0) {
      process.stdout.write(`\r⏳ ${enc.frameCount}/${total} images (${(enc.frameCount / Math.max(1, total) * 100).toFixed(0)} %)   `);
    }
  }
}
const rom = buildRom(fs.readFileSync(path.join(root, 'web', 'player.gba')),
  buildContainer([enc.finish({ audio, spv, title: renderTitle(title) })]));
fs.writeFileSync(out, rom);
const b = enc.stats.blocks, nb = b.reduce((a, c) => a + c, 0) || 1;
const dur = enc.frames.length * vpf / VBLANK_HZ;
console.log(`\r✅ ${out}  ${(rom.length / 1048576).toFixed(2)} Mo pour ${Math.floor(dur / 60)} min ${Math.round(dur % 60)} s`
  + `  (${(rom.length / 1024 / dur).toFixed(1)} Ko/s, PSNR ${enc.psnr.toFixed(1)} dB, ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
console.log(`   blocs : ⏭️ ${(b[0] / nb * 100).toFixed(0)} %  🟦 V1 ${(b[1] / nb * 100).toFixed(0)} %  🧩 V4 ${(b[2] / nb * 100).toFixed(0)} %  🎨 uni ${(b[3] / nb * 100).toFixed(0)} %`);
if (rom.length > MAX_ROM) console.warn(`⚠️  la ROM dépasse 32 Mo : baisse la qualité, les i/s ou la durée.`);
