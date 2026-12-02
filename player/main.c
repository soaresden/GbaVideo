// main.c — lecteur vidéo Game Boy Advance.
// Lit le conteneur « GBAV » ajouté après la ROM (voir web/gbav.js pour le format),
// affiche la vidéo en mode 5 (double page, agrandie par le fond affine BG2),
// joue le son ADPCM par DMA et dessine un HUD (temps, barre de progression, icônes) en sprites.
//
// Commandes : A / Start lecture-pause · ◀ ▶ ±10 s (maintenu : sélecteur dans la barre)
//             L / R ±1 min · ▲ ▼ volume · Select HUD toujours visible · B masquer le HUD
#include "gba.h"

// ───────────────────────── Format ─────────────────────────
typedef struct {
    u32 magic;
    u16 width, height;
    u8  vpf, flags;
    u16 spv, timerReload, keyInterval;
    u32 frameCount, keyCount, frameTableOff, keyTableOff, audioOff, audioBytes;
    s16 pa, pd;
    s32 bgx, bgy;
    u32 titleOff;
    u32 reserved[2];
} VideoHeader;

typedef struct { u32 frame; s16 pred; u8 idx, pad; } KeyEntry;

// ───────────────────────── libc minimale ─────────────────────────
void *memset(void *d, int c, unsigned n) { u8 *p = d; while (n--) *p++ = (u8)c; return d; }
void *memcpy(void *d, const void *s, unsigned n) { u8 *p = d; const u8 *q = s; while (n--) *p++ = *q++; return d; }

extern const u8 __rom_end[];

// ───────────────────────── État partagé avec l'interruption ─────────────────────────
static const VideoHeader *V;
static const u8 *VB;
static const u32 *frameTable;
static const KeyEntry *keys;
static int bw, bh;

static volatile int g_playing;
static volatile int g_ready = -1;      // image décodée en attente d'affichage
static volatile int g_shown;           // image affichée
static volatile u32 g_tick;            // VBlanks écoulés dans la vidéo
static volatile int g_page;            // page affichée (0/1)
static volatile u16 g_hudbits;         // bits DISPCNT ajoutés par le HUD
static int g_vpf, g_spv, g_hasAudio;

static const u8 *volatile a_ptr;
static volatile int a_pred, a_idx;
static volatile int a_vol = 7;
static s8 abuf[2][320] ALIGN4;
static int a_cur;

static inline u32 *page_ptr(int p) { return p ? PAGE1 : PAGE0; }

// ───────────────────────── Son : ADPCM IMA ─────────────────────────
IWRAM_DATA static s16 ima_step[89] = {
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60,
    66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494,
    544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024,
    3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289,
    16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767 };
IWRAM_DATA static s8 ima_idx[16] = { -1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8 };

IWRAM_CODE static void audio_fill(s8 *out, int n) {
    const u8 *p = a_ptr;
    int pred = a_pred, idx = a_idx, vol = a_vol;
    for (int i = 0; i < n; i++) {
        u32 nib = (i & 1) ? (*p++ >> 4) : (*p & 15);
        int step = ima_step[idx];
        int d = step >> 3;
        if (nib & 4) d += step;
        if (nib & 2) d += step >> 1;
        if (nib & 1) d += step >> 2;
        if (nib & 8) pred -= d; else pred += d;
        if (pred > 32767) pred = 32767; else if (pred < -32768) pred = -32768;
        idx += ima_idx[nib];
        if (idx < 0) idx = 0; else if (idx > 88) idx = 88;
        out[i] = (s8)((pred * vol) >> 11);
    }
    a_ptr = p; a_pred = pred; a_idx = idx;
}

// ───────────────────────── Interruption VBlank ─────────────────────────
IWRAM_CODE void isr(void) {
    u16 f = REG_IF;
    if (f & IRQ_VBLANK) {
        if (g_hasAudio) {
            REG_DMA1CNT_H = 0;
            REG_DMA1SAD = (u32)abuf[a_cur];
            REG_DMA1CNT_H = 0xB640;            // répétition, 32 bits, FIFO, destination fixe
            a_cur ^= 1;
            if (g_playing) audio_fill(abuf[a_cur], g_spv);
            else { u32 *z = (u32 *)abuf[a_cur]; for (int i = 0; i < 80; i++) z[i] = 0; }
        }
        if (g_playing) g_tick++;
        if (g_ready >= 0 && g_tick >= (u32)g_ready * g_vpf) {
            g_page ^= 1; g_shown = g_ready; g_ready = -1;
        }
        u16 hb = g_hudbits;
        REG_DISPCNT = DCNT_MODE5 | DCNT_BG2 | DCNT_OBJ_1D | hb | (g_page ? DCNT_PAGE : 0);
        REG_BLDCNT = (hb & DCNT_WIN0) ? 0x00C4 : 0;   // sans fenêtre, l'effet couvrirait tout l'écran
        BIOS_IF |= IRQ_VBLANK;
    }
    REG_IF = f;
}

// ───────────────────────── Décodeur vidéo ─────────────────────────
IWRAM_DATA static u32 cbV4[256 * 2];   // mot 2×2 : ligne haute, ligne basse
IWRAM_DATA static u32 cbV1[256 * 4];   // mot 2×2 agrandi : aa, bb, cc, dd

IWRAM_CODE void decode_frame(const u8 *src, u32 *dst, const u32 *ref) {
    const u16 *h = (const u16 *)src;
    u32 flags = *h++;
    if (flags & 1) {
        u32 n = *h++; u32 *c = cbV4;
        for (u32 i = 0; i < n; i++, h += 4, c += 2) { c[0] = h[0] | (h[1] << 16); c[1] = h[2] | (h[3] << 16); }
    }
    if (flags & 2) {
        u32 n = *h++; u32 *c = cbV1;
        for (u32 i = 0; i < n; i++, h += 4, c += 4) {
            c[0] = h[0] | (h[0] << 16); c[1] = h[1] | (h[1] << 16);
            c[2] = h[2] | (h[2] << 16); c[3] = h[3] | (h[3] << 16);
        }
    }
    const u8 *tm = (const u8 *)h;
    const u8 *p = tm + ((bw * bh + 3) >> 2);
    u32 bits = 0; int cnt = 0;
    for (int by = 0; by < bh; by++) {
        u32 *row = dst + by * 320;              // 4 lignes × 80 mots
        const u32 *rrow = ref + by * 320;
        for (int bx = 0; bx < bw; bx++) {
            if (!cnt) { bits = *tm++; cnt = 4; }
            u32 t = bits & 3; bits >>= 2; cnt--;
            u32 *d = row + bx * 2;
            switch (t) {
            case 0: {
                const u32 *r = rrow + bx * 2;
                d[0] = r[0]; d[1] = r[1]; d[80] = r[80]; d[81] = r[81];
                d[160] = r[160]; d[161] = r[161]; d[240] = r[240]; d[241] = r[241];
                break;
            }
            case 1: {
                const u32 *c = cbV1 + (*p++) * 4;
                u32 a = c[0], b = c[1];
                d[0] = a; d[1] = b; d[80] = a; d[81] = b;
                a = c[2]; b = c[3];
                d[160] = a; d[161] = b; d[240] = a; d[241] = b;
                break;
            }
            case 2: {
                const u32 *c0 = cbV4 + p[0] * 2, *c1 = cbV4 + p[1] * 2;
                const u32 *c2 = cbV4 + p[2] * 2, *c3 = cbV4 + p[3] * 2;
                p += 4;
                d[0] = c0[0]; d[1] = c1[0]; d[80] = c0[1]; d[81] = c1[1];
                d[160] = c2[0]; d[161] = c3[0]; d[240] = c2[1]; d[241] = c3[1];
                break;
            }
            default: {
                u32 col = p[0] | (p[1] << 8); p += 2;
                col |= col << 16;
                d[0] = col; d[1] = col; d[80] = col; d[81] = col;
                d[160] = col; d[161] = col; d[240] = col; d[241] = col;
                break;
            }
            }
        }
    }
}

// ───────────────────────── HUD (sprites) ─────────────────────────
// Police 5×7 : même ordre que GLYPHS dans web/gbav.js « 0123456789:/>|*- »
static const u8 FONT[16][7] = {
    {0x0E,0x11,0x13,0x15,0x19,0x11,0x0E}, {0x04,0x0C,0x04,0x04,0x04,0x04,0x0E},
    {0x0E,0x11,0x01,0x02,0x04,0x08,0x1F}, {0x1F,0x02,0x04,0x02,0x01,0x11,0x0E},
    {0x02,0x06,0x0A,0x12,0x1F,0x02,0x02}, {0x1F,0x10,0x1E,0x01,0x01,0x11,0x0E},
    {0x06,0x08,0x10,0x1E,0x11,0x11,0x0E}, {0x1F,0x01,0x02,0x04,0x08,0x08,0x08},
    {0x0E,0x11,0x11,0x0E,0x11,0x11,0x0E}, {0x0E,0x11,0x11,0x0F,0x01,0x02,0x0C},
    {0x00,0x0C,0x0C,0x00,0x0C,0x0C,0x00}, {0x01,0x02,0x02,0x04,0x08,0x08,0x10},
    {0x10,0x18,0x1C,0x1E,0x1C,0x18,0x10}, {0x1B,0x1B,0x1B,0x1B,0x1B,0x1B,0x1B},
    {0x02,0x06,0x1E,0x1E,0x1E,0x06,0x02}, {0x00,0x00,0x00,0x1F,0x00,0x00,0x00},
};
enum { G_COLON = 10, G_SLASH, G_PLAY, G_PAUSE, G_SPEAKER, G_MINUS };

enum { T_BAR = 512, T_KNOB = 540, T_GLYPH = 541, T_BIGPAUSE = 560, T_BIGPLAY = 576, T_TITLE = 592 };
enum { C_WHITE = 1, C_SHADOW = 2, C_ACCENT = 3, C_TRACK = 4, C_DISC = 6 };
#define BAR_X 8
#define BAR_Y 150
#define BAR_W 224

static u16 oam[128 * 4] ALIGN4;
static int nobj;
static int bar_fill = -1;

static void spr_pset(int tile0, int wT, int x, int y, u32 c) {
    vu32 *p = OBJ_TILES + (tile0 + (y >> 3) * wT + (x >> 3)) * 8 + (y & 7);
    u32 sh = (x & 7) * 4;
    *p = (*p & ~(15u << sh)) | (c << sh);
}

static int glyph_on(int g, int x, int y) {
    return x >= 0 && x < 5 && y >= 0 && y < 7 && ((FONT[g][y] >> (4 - x)) & 1);
}

static void hud_init(void) {
    for (int i = T_BAR * 8; i < 1024 * 8; i++) OBJ_TILES[i] = 0;
    PAL_OBJ[1] = 0x7FFF; PAL_OBJ[2] = 0x0000; PAL_OBJ[3] = 0x0A5F;
    PAL_OBJ[4] = 0x41CE; PAL_OBJ[6] = 0x18A5;
    // glyphes avec ombre portée
    for (int g = 0; g < 16; g++)
        for (int y = 0; y < 8; y++)
            for (int x = 0; x < 8; x++) {
                u32 c = glyph_on(g, x - 1, y) ? C_WHITE : glyph_on(g, x - 2, y - 1) ? C_SHADOW : 0;
                if (c) spr_pset(T_GLYPH + g, 1, x, y, c);
            }
    // curseur rond
    for (int y = 0; y < 8; y++)
        for (int x = 0; x < 8; x++) {
            int dx = 2 * x - 7, dy = 2 * y - 7, d = dx * dx + dy * dy;
            if (d <= 32) spr_pset(T_KNOB, 1, x, y, C_WHITE);
            else if (d <= 52) spr_pset(T_KNOB, 1, x, y, C_SHADOW);
        }
    // grandes icônes 32×32 sur disque sombre
    for (int y = 0; y < 32; y++)
        for (int x = 0; x < 32; x++) {
            int dx = 2 * x - 31, dy = 2 * y - 31;
            if (dx * dx + dy * dy <= 30 * 30) { spr_pset(T_BIGPAUSE, 4, x, y, C_DISC); spr_pset(T_BIGPLAY, 4, x, y, C_DISC); }
            int bar = (y >= 9 && y <= 22) && ((x >= 10 && x <= 14) || (x >= 18 && x <= 22));
            if (bar) spr_pset(T_BIGPAUSE, 4, x, y, C_WHITE);
            int ay = 2 * y - 31; if (ay < 0) ay = -ay;
            if (x >= 12 && x <= 23 && ay * 12 <= (23 - x) * 15) spr_pset(T_BIGPLAY, 4, x, y, C_WHITE);
        }
    // bandeau titre
    if (V->titleOff) {
        const u16 *pal = (const u16 *)(VB + V->titleOff);
        for (int i = 1; i < 16; i++) PAL_OBJ[16 + i] = pal[i];
        const u32 *t = (const u32 *)(VB + V->titleOff + 32);
        for (int i = 0; i < 64 * 8; i++) OBJ_TILES[T_TITLE * 8 + i] = t[i];
    }
    for (int i = 0; i < 128; i++) oam[i * 4] = 0x0200;   // tous masqués
    // assombrissement sous le HUD (fenêtres 0 en bas, 1 en haut)
    REG_WIN0H = (0 << 8) | 240; REG_WIN0V = (132 << 8) | 160;
    REG_WIN1H = (0 << 8) | 240; REG_WIN1V = (0 << 8) | 20;
    REG_WININ = 0x3434;          // BG2 + OBJ + effets dans les deux fenêtres
    REG_WINOUT = 0x0014;         // BG2 + OBJ dehors
    REG_BLDY = 9;                // assombrissement de BG2 (activé par l'interruption avec le HUD)
}

static void bar_draw(int fill) {
    if (fill == bar_fill) return;
    bar_fill = fill;
    for (int t = 0; t < BAR_W / 8; t++) {
        u32 w = 0;
        for (int x = 0; x < 8; x++) w |= (u32)((t * 8 + x < fill) ? C_ACCENT : C_TRACK) << (x * 4);
        vu32 *p = OBJ_TILES + (T_BAR + t) * 8;
        p[3] = w; p[4] = w; p[5] = w;
        p[2] = 0; p[6] = 0;
    }
}

// shape : 0 carré, 1 large ; size selon la table matérielle
static void obj(int x, int y, int shape, int size, int tile, int pal) {
    if (nobj >= 128) return;
    u16 *o = oam + nobj++ * 4;
    o[0] = (y & 255) | (shape << 14);
    o[1] = (x & 511) | (size << 14);
    o[2] = tile | (pal << 12);
}

static void text(int x, int y, const char *s) {
    for (; *s; s++, x += 6) {
        int g = -1;
        if (*s >= '0' && *s <= '9') g = *s - '0';
        else if (*s == ':') g = G_COLON; else if (*s == '/') g = G_SLASH; else if (*s == '-') g = G_MINUS;
        if (g >= 0) obj(x, y, 0, 0, T_GLYPH + g, 0);
    }
}

static char *fmt_time(char *p, u32 frame) {
    u32 s = (frame * g_vpf * 4389u) >> 18;    // VBlanks → secondes
    u32 m = s / 60; s %= 60;
    if (m >= 100) m = 99;
    *p++ = '0' + m / 10; *p++ = '0' + m % 10; *p++ = ':';
    *p++ = '0' + s / 10; *p++ = '0' + s % 10;
    return p;
}

// ───────────────────────── Navigation ─────────────────────────
static int g_ended;

static int key_of(int frame) { int k = frame / V->keyInterval; return k >= (int)V->keyCount ? (int)V->keyCount - 1 : k; }

static void seek_key(int ki) {
    if (ki < 0) ki = 0;
    if (ki >= (int)V->keyCount) ki = V->keyCount - 1;
    int was = g_playing;
    g_playing = 0;
    g_ready = -1;
    const KeyEntry *k = &keys[ki];
    u32 f = k->frame;
    decode_frame(VB + frameTable[f], page_ptr(g_page ^ 1), page_ptr(g_page));
    if (g_hasAudio) {
        a_ptr = VB + V->audioOff + ((f * g_vpf * g_spv) >> 1);
        a_pred = k->pred; a_idx = k->idx;
    }
    g_tick = f * g_vpf;
    g_ended = 0;
    g_ready = f;               // affichée au prochain VBlank
    g_playing = was;
}

static void jump_frames(int delta) {
    int target = g_shown + delta;
    int ki = (target + V->keyInterval / 2) / (int)V->keyInterval;
    if (target < 0) ki = 0;
    int cur = key_of(g_shown);
    if (delta > 0 && ki <= cur) ki = cur + 1;
    if (delta < 0 && ki >= cur && g_shown - (int)keys[cur].frame < (int)V->keyInterval / 2) ki = cur - 1;
    if (ki >= (int)V->keyCount) ki = V->keyCount - 1;
    seek_key(ki);
}

// ───────────────────────── Programme principal ─────────────────────────
static const u8 *find_container(void) {
    u32 p = ((u32)__rom_end + 255) & ~255u;
    for (; p < 0x0A000000; p += 256) {
        const u32 *w = (const u32 *)p;
        if (w[0] == 0x56414247 && (w[1] & 0xFFFF) == 1) return (const u8 *)p;
    }
    return 0;
}

int main(void) {
    REG_WAITCNT = 0x4317;                       // ROM 3/1 + préchargement
    const u8 *C = find_container();
    if (!C || ((const u16 *)C)[3] == 0) {
        PAL_BG[0] = 0x001F;                     // écran rouge : aucune vidéo
        REG_DISPCNT = 0;
        for (;;) vblank_wait();
    }
    VB = C + ((const u32 *)C)[2];
    V = (const VideoHeader *)VB;
    frameTable = (const u32 *)(VB + V->frameTableOff);
    keys = (const KeyEntry *)(VB + V->keyTableOff);
    bw = V->width >> 2; bh = V->height >> 2;
    g_vpf = V->vpf; g_spv = V->spv; g_hasAudio = (V->flags & 1) && V->spv;

    // affichage
    REG_DISPCNT = DCNT_MODE5 | DCNT_BG2 | DCNT_OBJ_1D;
    for (u32 *p = PAGE0; p < (u32 *)0x06014000; p++) *p = 0;
    PAL_BG[0] = 0;
    REG_BG2PA = V->pa; REG_BG2PB = 0; REG_BG2PC = 0; REG_BG2PD = V->pd;
    REG_BG2X = V->bgx; REG_BG2Y = V->bgy;
    hud_init();

    // son : DMA1 → FIFO A, cadencé par le timer 0
    if (g_hasAudio) {
        REG_SOUNDCNT_X = 0x80;
        REG_SOUNDCNT_L = 0;
        REG_SOUNDCNT_H = 0x0B06;
        REG_DMA1DAD = REG_FIFO_A;
        REG_TM0CNT_H = 0;
        REG_TM0CNT_L = V->timerReload;
        REG_TM0CNT_H = 0x0080;
    }

    // interruptions
    IRQ_HANDLER = isr;
    REG_DISPSTAT = 0x0008;
    REG_IE = IRQ_VBLANK;
    REG_IME = 1;

    seek_key(0);
    g_playing = 1;

    const int f10 = (597 + g_vpf / 2) / g_vpf;      // 10 s en images
    const int f60 = (3584 + g_vpf / 2) / g_vpf;     // 1 min en images
    u16 prev = 0;
    int hudTimer = 150, volTimer = 0, iconTimer = 0, pinned = 0;
    int holdDir = 0, holdTime = 0, scrubbing = 0, scrubKey = 0, scrubPx = 0;   // scrubPx en 1/4 de pixel
    const int lastFrame = V->frameCount > 1 ? (int)V->frameCount - 1 : 1;

    for (;;) {
        vblank_wait();
        // OAM pendant le VBlank
        { vu32 *d = (vu32 *)OAM; const u32 *s = (const u32 *)oam; for (int i = 0; i < 256; i++) d[i] = s[i]; }

        u16 k = ~REG_KEYINPUT & 0x03FF;
        u16 down = k & ~prev, up = ~k & prev;
        prev = k;
        if (down && !(down & KEY_B)) hudTimer = 150;

        if (down & (KEY_A | KEY_START)) {
            if (g_ended) { seek_key(0); g_playing = 1; }
            else g_playing = !g_playing;
            if (g_playing) iconTimer = 30;
        }
        if (down & KEY_B) { hudTimer = 0; pinned = 0; }
        if (down & KEY_SELECT) pinned = !pinned;
        if (down & KEY_UP) { if (a_vol < 8) a_vol++; volTimer = 90; }
        if (down & KEY_DOWN) { if (a_vol > 0) a_vol--; volTimer = 90; }
        if (down & KEY_L) jump_frames(-f60);
        if (down & KEY_R) jump_frames(f60);

        // ◀ ▶ : appui court = ±10 s, maintenu = sélecteur dans la barre
        if (down & (KEY_LEFT | KEY_RIGHT)) { holdDir = (down & KEY_LEFT) ? -1 : 1; holdTime = 0; scrubbing = 0; }
        if (holdDir) {
            u16 hk = holdDir < 0 ? KEY_LEFT : KEY_RIGHT;
            if (k & hk) {
                holdTime++;
                if (holdTime == 15) { scrubbing = 1; scrubPx = (u32)g_shown * BAR_W * 4 / lastFrame; }
                if (scrubbing) {
                    // le curseur glisse sur la barre : ½ px puis 1, 2 px par VBlank
                    scrubPx += holdDir * (holdTime < 75 ? 2 : holdTime < 150 ? 4 : 8);
                    if (scrubPx < 0) scrubPx = 0;
                    if (scrubPx > BAR_W * 4) scrubPx = BAR_W * 4;
                    int f = scrubPx * lastFrame / (BAR_W * 4);
                    scrubKey = key_of(f + V->keyInterval / 2);
                    hudTimer = 150;
                }
            } else if (up & hk) {
                if (scrubbing) seek_key(scrubKey); else jump_frames(holdDir * f10);
                holdDir = 0; scrubbing = 0;
            }
        }

        // fin de la vidéo
        if (g_playing && g_ready < 0 && g_shown >= (int)V->frameCount - 1 && g_tick >= V->frameCount * g_vpf) {
            g_playing = 0; g_ended = 1; hudTimer = 150;
        }
        if (hudTimer > 0 && g_playing && !pinned) hudTimer--;
        if (volTimer) volTimer--;
        if (iconTimer) iconTimer--;

        // construction du HUD
        nobj = 0;
        int visible = pinned || hudTimer > 0 || !g_playing || scrubbing;
        u16 bits = 0;
        if (visible) {
            int cur = scrubbing ? (int)keys[scrubKey].frame : g_shown;
            char buf[16], *p = fmt_time(buf, cur);
            *p++ = ' '; *p++ = '/'; *p++ = ' ';
            p = fmt_time(p, V->frameCount); *p = 0;
            text(BAR_X, 138, buf);
            obj(224, 138, 0, 0, T_GLYPH + (g_playing ? G_PLAY : G_PAUSE), 0);
            if (volTimer) {
                obj(196, 138, 0, 0, T_GLYPH + G_SPEAKER, 0);
                obj(204, 138, 0, 0, T_GLYPH + a_vol, 0);
            }
            int fill = scrubbing ? scrubPx >> 2 : (int)((u32)cur * BAR_W / lastFrame);
            if (fill > BAR_W) fill = BAR_W;
            obj(BAR_X + fill - 4, BAR_Y - 2, 0, 0, T_KNOB, 0);
            for (int i = 0; i < BAR_W / 32; i++) obj(BAR_X + i * 32, BAR_Y - 2, 1, 1, T_BAR + i * 4, 0);
            bar_draw(fill);
            bits = DCNT_OBJ | DCNT_WIN0;
            if (V->titleOff) {
                for (int i = 0; i < 8; i++) obj(i * 32, 2, 1, 2, T_TITLE + i * 8, 1);
                bits |= DCNT_WIN1;
            }
        }
        if (!g_playing && !scrubbing && !g_ended) obj(104, 56, 0, 2, T_BIGPAUSE, 0), bits |= DCNT_OBJ;
        else if (g_ended) obj(104, 56, 0, 2, T_BIGPLAY, 0), bits |= DCNT_OBJ;
        else if (iconTimer) obj(104, 56, 0, 2, T_BIGPLAY, 0), bits |= DCNT_OBJ;
        for (int i = nobj; i < 128; i++) oam[i * 4] = 0x0200;
        g_hudbits = bits;

        // image suivante
        if (g_playing && g_ready < 0 && g_shown + 1 < (int)V->frameCount) {
            int f = g_shown + 1;
            decode_frame(VB + frameTable[f], page_ptr(g_page ^ 1), page_ptr(g_page));
            g_ready = f;
        }
    }
}
