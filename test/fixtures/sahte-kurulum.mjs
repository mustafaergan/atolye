// Testler için sahte "kurulum komutu": verilen yola sahte ACP ajanını başlatan bir dosya yazar ve kaç kez
// çalıştığını sayaç dosyasına ekler. Kullanım: node sahte-kurulum.mjs <hedef> <sayac> <node> <ajan.mjs>
import fs from 'node:fs';
import path from 'node:path';

const [hedef, sayac, node, ajan] = process.argv.slice(2);
fs.mkdirSync(path.dirname(hedef), { recursive: true });
fs.appendFileSync(sayac, 'x');
const text = process.platform === 'win32'
  ? `@"${node}" "${ajan}" --acp %*\r\n`
  : `#!/bin/sh\nexec "${node}" "${ajan}" --acp "$@"\n`;
fs.writeFileSync(hedef, text, { mode: 0o755 });
