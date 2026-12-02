// serve.mjs — petit serveur statique pour la page (les modules et le worker exigent http://).
// Usage : node tools/serve.mjs [port] [--extra dossier]   (dossier servi sous /_extra/)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const args = process.argv.slice(2);
const xi = args.indexOf('--extra');
const extra = xi >= 0 ? path.resolve(args.splice(xi, 2)[1]) : null;
const port = +(args[0] ?? 8642);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.gba': 'application/octet-stream', '.mp4': 'video/mp4', '.webm': 'video/webm', '.png': 'image/png', '.svg': 'image/svg+xml',
};

http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let base = root;
  if (extra && p.startsWith('/_extra/')) { base = extra; p = p.slice(7); }
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(base, path.normalize(p));
  if (!f.startsWith(base) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end('404'); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(f).pipe(res);
}).listen(port, () => console.log(`📼 GBA Vidéo : http://localhost:${port}/`));
