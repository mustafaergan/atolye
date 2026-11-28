// "raw.githubusercontent.com" yerine: uzak/package.json'u 127.0.0.1:3292'den verir (her istekte dosyadan okur)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
const file = path.join(process.env.ATOLYE_E2E_DIR || path.join(os.tmpdir(), 'atolye-uctan-uca'), 'uzak', 'package.json');
http.createServer((req, res) => {
  try { res.writeHead(200, { 'content-type': 'application/json' }); res.end(fs.readFileSync(file)); } catch { res.writeHead(404); res.end(); }
}).listen(3292, '127.0.0.1', () => console.log('uzak sunucu 3292'));
