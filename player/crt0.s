@ crt0.s — démarrage de la cartouche : en-tête, piles, copie des sections en RAM, appel de main().
    .section .crt0, "ax"
    .arm
    .global _start
_start:
    b       rom_start
    .fill   156, 1, 0               @ logo (rempli par tools/gbafix.mjs)
    .ascii  "GBA VIDEO   "          @ titre (12)
    .ascii  "GVDF"                  @ code jeu
    .ascii  "00"                    @ éditeur
    .byte   0x96                    @ valeur fixe
    .byte   0                       @ unité
    .byte   0                       @ type
    .fill   7, 1, 0
    .byte   0                       @ version
    .byte   0                       @ somme de contrôle (gbafix)
    .fill   2, 1, 0

rom_start:
    mov     r0, #0x12               @ mode IRQ
    msr     cpsr_c, r0
    ldr     sp, =0x03007FA0
    mov     r0, #0x1F               @ mode système
    msr     cpsr_c, r0
    ldr     sp, =0x03007F00

    ldr     r0, =__iwram_lma        @ code + données IWRAM
    ldr     r1, =__iwram_start
    ldr     r2, =__iwram_end
    bl      copy_words
    ldr     r0, =__ewram_lma        @ données EWRAM
    ldr     r1, =__ewram_start
    ldr     r2, =__ewram_end
    bl      copy_words

    mov     r3, #0                  @ remise à zéro des .bss
    ldr     r1, =__bss_start
    ldr     r2, =__bss_end
1:  cmp     r1, r2
    strlo   r3, [r1], #4
    blo     1b
    ldr     r1, =__ewram_bss_start
    ldr     r2, =__ewram_bss_end
2:  cmp     r1, r2
    strlo   r3, [r1], #4
    blo     2b

    ldr     r0, =main
    mov     lr, pc
    bx      r0
    b       .

copy_words:
    cmp     r1, r2
    ldrlo   r3, [r0], #4
    strlo   r3, [r1], #4
    blo     copy_words
    bx      lr
    .pool
