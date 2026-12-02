// build-player.mjs — compile le lecteur (via WSL sous Windows), corrige l'en-tête
// et copie le résultat dans web/player.gba (utilisé par la page et par convert.mjs).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gbafix } from './gbafix.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'player', 'build.sh');
let r;
if (process.platform === 'win32') {
  const drive = root[0].toLowerCase();
  const wslPath = `/mnt/${drive}${root.slice(2).replace(/\\/g, '/')}/player/build.sh`;
  r = spawnSync('wsl', ['bash', wslPath], { stdio: 'inherit', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
} else {
  r = spawnSync('bash', [script], { stdio: 'inherit' });
}
if (r.status !== 0) { console.error('❌ compilation échouée'); process.exit(1); }
const rom = gbafix(fs.readFileSync(path.join(root, 'player', 'build', 'player.gba')), 'GBA VIDEO');
fs.writeFileSync(path.join(root, 'web', 'player.gba'), rom);
console.log(`✅ web/player.gba (${rom.length} octets)`);
