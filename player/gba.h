// gba.h — registres et définitions matérielles minimales de la Game Boy Advance.
#pragma once

typedef unsigned char u8;   typedef signed char s8;
typedef unsigned short u16; typedef signed short s16;
typedef unsigned int u32;   typedef signed int s32;
typedef volatile u8 vu8;    typedef volatile u16 vu16; typedef volatile u32 vu32;

#define IWRAM_CODE __attribute__((section(".iwram_code"), target("arm"), long_call, noinline))
#define IWRAM_DATA __attribute__((section(".iwram_data")))
#define EWRAM_BSS  __attribute__((section(".ewram_bss")))
#define ALIGN4     __attribute__((aligned(4)))

#define REG(a)        (*(vu16 *)(a))
#define REG32(a)      (*(vu32 *)(a))

// Affichage
#define REG_DISPCNT   REG(0x04000000)
#define REG_DISPSTAT  REG(0x04000004)
#define REG_VCOUNT    REG(0x04000006)
#define REG_BG2PA     REG(0x04000020)
#define REG_BG2PB     REG(0x04000022)
#define REG_BG2PC     REG(0x04000024)
#define REG_BG2PD     REG(0x04000026)
#define REG_BG2X      REG32(0x04000028)
#define REG_BG2Y      REG32(0x0400002C)
#define REG_WIN0H     REG(0x04000040)
#define REG_WIN1H     REG(0x04000042)
#define REG_WIN0V     REG(0x04000044)
#define REG_WIN1V     REG(0x04000046)
#define REG_WININ     REG(0x04000048)
#define REG_WINOUT    REG(0x0400004A)
#define REG_BLDCNT    REG(0x04000050)
#define REG_BLDY      REG(0x04000054)

#define DCNT_MODE5    0x0005
#define DCNT_PAGE     0x0010
#define DCNT_OBJ_1D   0x0040
#define DCNT_BG2      0x0400
#define DCNT_OBJ      0x1000
#define DCNT_WIN0     0x2000
#define DCNT_WIN1     0x4000

// Son
#define REG_SOUNDCNT_L REG(0x04000080)
#define REG_SOUNDCNT_H REG(0x04000082)
#define REG_SOUNDCNT_X REG(0x04000084)
#define REG_FIFO_A     0x040000A0

// DMA
#define REG_DMA1SAD   REG32(0x040000BC)
#define REG_DMA1DAD   REG32(0x040000C0)
#define REG_DMA1CNT_H REG(0x040000C6)
#define REG_DMA3SAD   REG32(0x040000D4)
#define REG_DMA3DAD   REG32(0x040000D8)
#define REG_DMA3CNT   REG32(0x040000DC)

// Timers
#define REG_TM0CNT_L  REG(0x04000100)
#define REG_TM0CNT_H  REG(0x04000102)

// Entrées
#define REG_KEYINPUT  REG(0x04000130)
#define KEY_A      0x0001
#define KEY_B      0x0002
#define KEY_SELECT 0x0004
#define KEY_START  0x0008
#define KEY_RIGHT  0x0010
#define KEY_LEFT   0x0020
#define KEY_UP     0x0040
#define KEY_DOWN   0x0080
#define KEY_R      0x0100
#define KEY_L      0x0200

// Interruptions
#define REG_IE        REG(0x04000200)
#define REG_IF        REG(0x04000202)
#define REG_WAITCNT   REG(0x04000204)
#define REG_IME       REG(0x04000208)
#define IRQ_VBLANK    0x0001
#define BIOS_IF       (*(vu16 *)0x03007FF8)
#define IRQ_HANDLER   (*(void (**)(void))0x03007FFC)

// Mémoire
#define PAL_BG    ((vu16 *)0x05000000)
#define PAL_OBJ   ((vu16 *)0x05000200)
#define VRAM      0x06000000
#define PAGE0     ((u32 *)0x06000000)
#define PAGE1     ((u32 *)0x0600A000)
#define OBJ_TILES ((vu32 *)0x06010000)   // tuile n à OBJ_TILES + n*8 (4 bpp)
#define OAM       ((vu16 *)0x07000000)

static inline void vblank_wait(void) { __asm__ volatile("swi 0x05" ::: "r0", "r1", "r2", "r3"); }
