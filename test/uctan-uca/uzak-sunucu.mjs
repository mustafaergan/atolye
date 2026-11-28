// "GitHub" yerine yerel sunucu (127.0.0.1:3292): uçtan uca denemede güncelleme denetimi ve zip indirme buradan yapılır.
//   /package.json  → <deneme klasörü>/uzak/package.json   (depodaki son sürüm bilgisi)
//   /paket.zip     → <deneme klasörü>/uzak/paket.zip      (zip kurulumunun indireceği sürüm)
// Dosyalar her istekte yeniden okunur: deneme betiği "yayınlanan" sürümü dosyayı değiştirerek belirler.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = path.join(process.env.ATOLYE_E2E_DIR || path.join(os.tmpdir(), 'atolye-uctan-uca'), 'uzak');
http.createServer((req, res) => {
  const zip = req.url.startsWith('/paket.zip');
  try {
    const body = fs.readFileSync(path.join(dir, zip ? 'paket.zip' : 'package.json'));
    res.writeHead(200, { 'content-type': zip ? 'application/zip' : 'application/json', 'content-length': body.length });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
}).listen(3292, '127.0.0.1', () => console.log(`uzak sunucu 3292 (${dir})`));
