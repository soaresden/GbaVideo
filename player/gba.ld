/* gba.ld — carte mémoire de la cartouche */
OUTPUT_FORMAT("elf32-littlearm")
OUTPUT_ARCH(arm)
ENTRY(_start)

MEMORY {
  rom   (rx)  : ORIGIN = 0x08000000, LENGTH = 32M
  iwram (rwx) : ORIGIN = 0x03000000, LENGTH = 0x7B00   /* la pile occupe le haut */
  ewram (rwx) : ORIGIN = 0x02000000, LENGTH = 256K
}

SECTIONS {
  .text : {
    KEEP(*(.crt0))
    *(.text .text.*)
    *(.glue_7 .glue_7t .v4_bx .vfp11_veneer)
    *(.rodata .rodata.*)
    . = ALIGN(4);
  } > rom

  .ARM.exidx : { *(.ARM.exidx*) } > rom

  .iwram : {
    . = ALIGN(4);
    __iwram_start = .;
    *(.iwram_code .iwram_code.*)
    *(.iwram_data .iwram_data.*)
    *(.data .data.*)
    . = ALIGN(4);
    __iwram_end = .;
  } > iwram AT > rom
  __iwram_lma = LOADADDR(.iwram);

  .bss (NOLOAD) : {
    . = ALIGN(4);
    __bss_start = .;
    *(.bss .bss.* COMMON)
    . = ALIGN(4);
    __bss_end = .;
  } > iwram

  .ewram : {
    . = ALIGN(4);
    __ewram_start = .;
    *(.ewram .ewram.*)
    . = ALIGN(4);
    __ewram_end = .;
  } > ewram AT > rom
  __ewram_lma = LOADADDR(.ewram);

  .ewram_bss (NOLOAD) : {
    . = ALIGN(4);
    __ewram_bss_start = .;
    *(.ewram_bss .ewram_bss.*)
    . = ALIGN(4);
    __ewram_bss_end = .;
  } > ewram

  __rom_end = __ewram_lma + SIZEOF(.ewram);

  /DISCARD/ : { *(.comment) *(.note*) *(.ARM.attributes) }
}
