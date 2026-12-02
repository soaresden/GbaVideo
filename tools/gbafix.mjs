// gbafix.mjs — complète l'en-tête d'une ROM GBA (logo de démarrage + somme de contrôle),
// indispensable pour démarrer sur une vraie console.
// Usage : node tools/gbafix.mjs rom.gba [TITRE]
import fs from 'node:fs';

// Logo de démarrage standard attendu par le BIOS (identique dans toutes les ROMs).
const LOGO = Buffer.from(
  'JP+uUWmaoiE9hIIKhOQJrREki5jAgX8ho1K+GZMJziAQRkpK+Ccx7FjH6DOC486/hfTflM5LCcGUVorAE3Kn/J+ETXOjypphWJejJ/wDmHYjHcdhAwSuVr84hABApw79/1L+A2+VMPGX+8CFYNaAJaljvgMBTjji+aI0/7s+A0R4AJDLiBE6lGXAfGOH8Dyv1iXkizgKrHIh1PgH',
  'base64');

export function gbafix(rom, title) {
  LOGO.copy(rom, 4);
  if (title) {
    const t = Buffer.alloc(12); t.write(title.toUpperCase().slice(0, 12), 'latin1');
    t.copy(rom, 0xA0);
  }
  rom[0xB2] = 0x96;
  let c = 0;
  for (let i = 0xA0; i <= 0xBC; i++) c = (c - rom[i]) & 0xFF;
  rom[0xBD] = (c - 0x19) & 0xFF;
  return rom;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  const f = process.argv[2];
  const rom = fs.readFileSync(f);
  fs.writeFileSync(f, gbafix(rom, process.argv[3]));
  console.log(`✅ en-tête corrigé : ${f}`);
}
