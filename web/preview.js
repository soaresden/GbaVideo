// preview.js — simulateur du lecteur GBA dans le navigateur.
// Reproduit player/main.c : même décodeur, mêmes règles de navigation, même HUD en sprites.
import { GbavDecoder, findContainer, computeAffine, VBLANK_HZ, SCREEN_W, SCREEN_H, FONT } from './gbav.js';

export const KEY = { A: 1, B: 2, SELECT: 4, START: 8, RIGHT: 16, LEFT: 32, UP: 64, DOWN: 128, R: 256, L: 512 };
const T_BAR = 512, T_KNOB = 540, T_GLYPH = 541, T_BIGPAUSE = 560, T_BIGPLAY = 576, T_TITLE = 592;
const C_WHITE = 1, C_SHADOW = 2, C_ACCENT = 3, C_TRACK = 4, C_DISC = 6;
const BAR_X = 8, BAR_Y = 150, BAR_W = 224;
const G_COLON = 10, G_SLASH = 11, G_PLAY = 12, G_PAUSE = 13, G_SPEAKER = 14, G_MINUS = 15;
const DCNT_OBJ = 0x1000, DCNT_WIN0 = 0x2000, DCNT_WIN1 = 0x4000;
const SIZES = { '0,0': [8, 8], '0,2': [32, 32], '1,1': [32, 8], '1,2': [32, 16] };

const to8 = (v) => (v << 3) | (v >> 2);

export class GbaPlayer {
  constructor(canvas) {
    this.cv = canvas;
    this.ctx = canvas.getContext('2d');
    this.img = this.ctx.createImageData(SCREEN_W, SCREEN_H);
    this.screen = new Uint16Array(SCREEN_W * SCREEN_H);
    this.tiles = new Uint8Array(1024 * 64);
    this.objPal = new Uint16Array(32);
    this.keys = 0;
    this.dec = null;
    this.onState = null;   // rappel (état) pour l'interface
    this._loop = this._loop.bind(this);
  }

  // ───── chargement ─────
  load(rom) {
    const c = findContainer(rom);
    if (c < 0) throw new Error('Aucune vidéo trouvée dans cette ROM');
    const dv = new DataView(rom.buffer, rom.byteOffset + c);
    this.dec = new GbavDecoder(rom, c + dv.getUint32(8, true));
    const d = this.dec;
    Object.assign(this, {
      playing: false, ready: -1, shown: 0, tick: 0, page: 0, ended: false, prev: 0, vol: 7,
      hudTimer: 150, volTimer: 0, iconTimer: 0, pinned: false,
      holdDir: 0, holdTime: 0, scrubbing: false, scrubKey: 0, scrubPx: 0, barFill: -1,
      lastFrame: d.frameCount > 1 ? d.frameCount - 1 : 1,
      f10: Math.floor((597 + (d.vpf >> 1)) / d.vpf), f60: Math.floor((3584 + (d.vpf >> 1)) / d.vpf),
    });
    d.pages[0].fill(0); d.pages[1].fill(0);
    this._hudInit();
    this._audioPrepare();
    this._seekKey(0);
    this.playing = true;
    this.audioSync = true;
    this.start();
  }

  start() { if (!this.raf) { this.last = performance.now(); this.acc = 0; this.raf = requestAnimationFrame(this._loop); } }
  stop() { cancelAnimationFrame(this.raf); this.raf = null; this._audioStop(); }

  press(k) { this.keys |= k; }
  release(k) { this.keys &= ~k; }

  /** Affiche une image brute (aperçu en direct pendant l'encodage). */
  showRaw(pix, w, h) {
    this.stop();
    const a = computeAffine(w, h);
    for (let y = 0; y < SCREEN_H; y++) {
      const ty = (a.bgy + a.pd * y) >> 8;
      for (let x = 0; x < SCREEN_W; x++) {
        const tx = (a.bgx + a.pa * x) >> 8;
        this.screen[y * SCREEN_W + x] = (tx >= 0 && tx < w && ty >= 0 && ty < h) ? pix[ty * w + tx] : 0;
      }
    }
    this._blit();
  }

  // ───── boucle : un pas par VBlank simulé ─────
  _loop(now) {
    this.raf = requestAnimationFrame(this._loop);
    this.acc += (now - this.last) * VBLANK_HZ / 1000;
    this.last = now;
    let n = Math.min(10, Math.floor(this.acc));
    this.acc -= Math.floor(this.acc);
    while (n-- > 0) this._vblank();
    if (this.audioSync) { this.audioSync = false; this._audioRestart(); }
    if (this.gain) this.gain.gain.value = this.vol / 8;
    this._render();
    if (this.onState) this.onState(this);
  }

  _keyOf(f) { const k = Math.floor(f / this.dec.keyInterval); return Math.min(k, this.dec.keyCount - 1); }

  _seekKey(ki) {
    const d = this.dec;
    ki = Math.max(0, Math.min(ki, d.keyCount - 1));
    const k = d.key(ki);
    d.decodeFrame(k.frame, this.page ^ 1, this.page);
    this.tick = k.frame * d.vpf;
    this.ended = false;
    this.ready = k.frame;
    this.audioSync = true;
  }

  _jump(delta) {
    const d = this.dec, target = this.shown + delta;
    let ki = Math.floor((target + (d.keyInterval >> 1)) / d.keyInterval);
    if (target < 0) ki = 0;
    const cur = this._keyOf(this.shown);
    if (delta > 0 && ki <= cur) ki = cur + 1;
    if (delta < 0 && ki >= cur && this.shown - d.key(cur).frame < (d.keyInterval >> 1)) ki = cur - 1;
    this._seekKey(Math.min(ki, d.keyCount - 1));
  }

  _vblank() {
    const d = this.dec;
    // — interruption —
    if (this.playing) this.tick++;
    if (this.ready >= 0 && this.tick >= this.ready * d.vpf) { this.page ^= 1; this.shown = this.ready; this.ready = -1; }
    // — boucle principale —
    const k = this.keys, down = k & ~this.prev, up = ~k & this.prev;
    this.prev = k;
    if (down && !(down & KEY.B)) this.hudTimer = 150;
    if (down & (KEY.A | KEY.START)) {
      if (this.ended) { this._seekKey(0); this.playing = true; } else this.playing = !this.playing;
      if (this.playing) this.iconTimer = 30;
      this.audioSync = true;
    }
    if (down & KEY.B) { this.hudTimer = 0; this.pinned = false; }
    if (down & KEY.SELECT) this.pinned = !this.pinned;
    if (down & KEY.UP) { if (this.vol < 8) this.vol++; this.volTimer = 90; }
    if (down & KEY.DOWN) { if (this.vol > 0) this.vol--; this.volTimer = 90; }
    if (down & KEY.L) this._jump(-this.f60);
    if (down & KEY.R) this._jump(this.f60);
    if (down & (KEY.LEFT | KEY.RIGHT)) { this.holdDir = (down & KEY.LEFT) ? -1 : 1; this.holdTime = 0; this.scrubbing = false; }
    if (this.holdDir) {
      const hk = this.holdDir < 0 ? KEY.LEFT : KEY.RIGHT;
      if (k & hk) {
        this.holdTime++;
        if (this.holdTime === 15) { this.scrubbing = true; this.scrubPx = Math.floor(this.shown * BAR_W * 4 / this.lastFrame); }
        if (this.scrubbing) {
          this.scrubPx += this.holdDir * (this.holdTime < 75 ? 2 : this.holdTime < 150 ? 4 : 8);
          this.scrubPx = Math.max(0, Math.min(BAR_W * 4, this.scrubPx));
          const f = Math.floor(this.scrubPx * this.lastFrame / (BAR_W * 4));
          this.scrubKey = this._keyOf(f + (d.keyInterval >> 1));
          this.hudTimer = 150;
        }
      } else if (up & hk) {
        if (this.scrubbing) this._seekKey(this.scrubKey); else this._jump(this.holdDir * this.f10);
        this.holdDir = 0; this.scrubbing = false;
      }
    }
    if (this.playing && this.ready < 0 && this.shown >= d.frameCount - 1 && this.tick >= d.frameCount * d.vpf) {
      this.playing = false; this.ended = true; this.hudTimer = 150; this.audioSync = true;
    }
    if (this.hudTimer > 0 && this.playing && !this.pinned) this.hudTimer--;
    if (this.volTimer) this.volTimer--;
    if (this.iconTimer) this.iconTimer--;
    if (this.playing && this.ready < 0 && this.shown + 1 < d.frameCount) {
      d.decodeFrame(this.shown + 1, this.page ^ 1, this.page);
      this.ready = this.shown + 1;
    }
  }

  // ───── son ─────
  _audioPrepare() {
    this._audioStop();
    this.abuf = null;
    const d = this.dec;
    if (!d.hasAudio) return;
    this.actx = this.actx || new AudioContext();
    const pcm = d.decodeAudio();
    this.abuf = this.actx.createBuffer(1, pcm.length, d.spv * VBLANK_HZ);
    this.abuf.copyToChannel(pcm, 0);
    this.gain = this.actx.createGain();
    this.gain.connect(this.actx.destination);
  }
  _audioStop() { if (this.src) { try { this.src.stop(); } catch { /* déjà arrêté */ } this.src = null; } }
  _audioRestart() {
    this._audioStop();
    if (!this.abuf || !this.playing) return;
    if (this.actx.state === 'suspended') this.actx.resume();
    this.src = this.actx.createBufferSource();
    this.src.buffer = this.abuf;
    this.src.connect(this.gain);
    this.src.start(0, Math.min(this.abuf.duration, this.tick / VBLANK_HZ));
  }

  // ───── HUD (copie de hud_init / main.c) ─────
  _pset(tile0, wT, x, y, c) { this.tiles[(tile0 + (y >> 3) * wT + (x >> 3)) * 64 + (y & 7) * 8 + (x & 7)] = c; }
  _hudInit() {
    this.tiles.fill(0);
    const P = this.objPal; P.fill(0);
    P[1] = 0x7FFF; P[2] = 0x0000; P[3] = 0x0A5F; P[4] = 0x41CE; P[6] = 0x18A5;
    const on = (g, x, y) => x >= 0 && x < 5 && y >= 0 && y < 7 && ((FONT[g][y] >> (4 - x)) & 1);
    for (let g = 0; g < 16; g++) for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      const c = on(g, x - 1, y) ? C_WHITE : on(g, x - 2, y - 1) ? C_SHADOW : 0;
      if (c) this._pset(T_GLYPH + g, 1, x, y, c);
    }
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      const dx = 2 * x - 7, dy = 2 * y - 7, dd = dx * dx + dy * dy;
      if (dd <= 32) this._pset(T_KNOB, 1, x, y, C_WHITE); else if (dd <= 52) this._pset(T_KNOB, 1, x, y, C_SHADOW);
    }
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
      const dx = 2 * x - 31, dy = 2 * y - 31;
      if (dx * dx + dy * dy <= 900) { this._pset(T_BIGPAUSE, 4, x, y, C_DISC); this._pset(T_BIGPLAY, 4, x, y, C_DISC); }
      if (y >= 9 && y <= 22 && ((x >= 10 && x <= 14) || (x >= 18 && x <= 22))) this._pset(T_BIGPAUSE, 4, x, y, C_WHITE);
      const ay = Math.abs(2 * y - 31);
      if (x >= 12 && x <= 23 && ay * 12 <= (23 - x) * 15) this._pset(T_BIGPLAY, 4, x, y, C_WHITE);
    }
    const t = this.dec.title();
    if (t) {
      for (let i = 1; i < 16; i++) P[16 + i] = t[i * 2] | (t[i * 2 + 1] << 8);
      for (let i = 0; i < 64 * 32; i++) {
        const b = t[32 + i], tile = T_TITLE + (i >> 5), o = i & 31;
        const y = o >> 2, x = (o & 3) * 2;
        this.tiles[tile * 64 + y * 8 + x] = b & 15; this.tiles[tile * 64 + y * 8 + x + 1] = b >> 4;
      }
    }
    this.barFill = -1;
  }
  _barDraw(fill) {
    if (fill === this.barFill) return;
    this.barFill = fill;
    for (let t = 0; t < BAR_W / 8; t++) for (let x = 0; x < 8; x++) {
      const c = t * 8 + x < fill ? C_ACCENT : C_TRACK, base = (T_BAR + t) * 64;
      this.tiles[base + 16 + x] = 0; this.tiles[base + 48 + x] = 0;
      this.tiles[base + 24 + x] = c; this.tiles[base + 32 + x] = c; this.tiles[base + 40 + x] = c;
    }
  }
  _fmt(frame) {
    let s = Math.floor((frame * this.dec.vpf * 4389) / 262144);
    const m = Math.min(99, Math.floor(s / 60)); s %= 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  _render() {
    const d = this.dec;
    d.renderScreen(this.page, this.screen);
    const objs = [];
    const obj = (x, y, shape, size, tile, pal) => { if (objs.length < 128) objs.push({ x, y, shape, size, tile, pal }); };
    const text = (x, y, s) => {
      for (const ch of s) {
        let g = -1;
        if (ch >= '0' && ch <= '9') g = ch.charCodeAt(0) - 48;
        else if (ch === ':') g = G_COLON; else if (ch === '/') g = G_SLASH; else if (ch === '-') g = G_MINUS;
        if (g >= 0) obj(x, y, 0, 0, T_GLYPH + g, 0);
        x += 6;
      }
    };
    const visible = this.pinned || this.hudTimer > 0 || !this.playing || this.scrubbing;
    let bits = 0;
    if (visible) {
      const cur = this.scrubbing ? d.key(this.scrubKey).frame : this.shown;
      text(BAR_X, 138, `${this._fmt(cur)} / ${this._fmt(d.frameCount)}`);
      obj(224, 138, 0, 0, T_GLYPH + (this.playing ? G_PLAY : G_PAUSE), 0);
      if (this.volTimer) { obj(196, 138, 0, 0, T_GLYPH + G_SPEAKER, 0); obj(204, 138, 0, 0, T_GLYPH + this.vol, 0); }
      let fill = this.scrubbing ? this.scrubPx >> 2 : Math.floor(cur * BAR_W / this.lastFrame);
      fill = Math.min(fill, BAR_W);
      obj(BAR_X + fill - 4, BAR_Y - 2, 0, 0, T_KNOB, 0);
      for (let i = 0; i < BAR_W / 32; i++) obj(BAR_X + i * 32, BAR_Y - 2, 1, 1, T_BAR + i * 4, 0);
      this._barDraw(fill);
      bits = DCNT_OBJ | DCNT_WIN0;
      if (d.titleOff) { for (let i = 0; i < 8; i++) obj(i * 32, 2, 1, 2, T_TITLE + i * 8, 1); bits |= DCNT_WIN1; }
    }
    if (!this.playing && !this.scrubbing && !this.ended) obj(104, 56, 0, 2, T_BIGPAUSE, 0);
    else if (this.ended || this.iconTimer) obj(104, 56, 0, 2, T_BIGPLAY, 0);
    // assombrissement dans les fenêtres (BLDY = 9)
    const dark = (y0, y1) => {
      for (let i = y0 * SCREEN_W; i < y1 * SCREEN_W; i++) {
        const c = this.screen[i];
        let r = c & 31, g = (c >> 5) & 31, b = (c >> 10) & 31;
        r -= (r * 9) >> 4; g -= (g * 9) >> 4; b -= (b * 9) >> 4;
        this.screen[i] = r | (g << 5) | (b << 10);
      }
    };
    if (bits & DCNT_WIN0) dark(132, 160);
    if (bits & DCNT_WIN1) dark(0, 20);
    // sprites : le premier de la liste passe devant
    for (let n = objs.length - 1; n >= 0; n--) {
      const o = objs[n], [w, h] = SIZES[`${o.shape},${o.size}`], wT = w >> 3;
      for (let y = 0; y < h; y++) {
        const sy = o.y + y; if (sy < 0 || sy >= SCREEN_H) continue;
        for (let x = 0; x < w; x++) {
          const sx = o.x + x; if (sx < 0 || sx >= SCREEN_W) continue;
          const p = this.tiles[(o.tile + (y >> 3) * wT + (x >> 3)) * 64 + (y & 7) * 8 + (x & 7)];
          if (p) this.screen[sy * SCREEN_W + sx] = this.objPal[o.pal * 16 + p];
        }
      }
    }
    this._blit();
  }

  _blit() {
    const px = this.img.data, s = this.screen;
    for (let i = 0, o = 0; i < s.length; i++, o += 4) {
      const c = s[i];
      px[o] = to8(c & 31); px[o + 1] = to8((c >> 5) & 31); px[o + 2] = to8((c >> 10) & 31); px[o + 3] = 255;
    }
    this.ctx.putImageData(this.img, 0, 0);
  }
}

