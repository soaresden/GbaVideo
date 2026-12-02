#!/bin/bash
# Compile le lecteur GBA (à lancer sous Linux / WSL). Variable ARMGCC = préfixe de la chaîne arm-none-eabi.
set -e
cd "$(dirname "$0")"
TC=${ARMGCC:-$HOME/opt/armgcc/root/usr}
P=$TC/bin/arm-none-eabi-
FLAGS="-mcpu=arm7tdmi -mthumb -mthumb-interwork -O2 -Wall -Wextra -Wno-unused-parameter \
  -ffreestanding -fno-builtin -fno-tree-loop-distribute-patterns -fno-exceptions \
  -fno-unwind-tables -fno-asynchronous-unwind-tables -fomit-frame-pointer"
mkdir -p build
${P}gcc $FLAGS -c crt0.s -o build/crt0.o
${P}gcc $FLAGS -c main.c -o build/main.o
${P}gcc $FLAGS -nostartfiles -nostdlib -T gba.ld -Wl,-Map,build/player.map -Wl,--no-warn-rwx-segments \
  -o build/player.elf build/crt0.o build/main.o -lgcc
${P}objcopy -O binary build/player.elf build/player.gba
${P}size build/player.elf
