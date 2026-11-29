#!/usr/bin/env node
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createServer } from './server.js';
import fs from 'node:fs';
import { installLogCapture, recordUpdateLog } from './log.js';
import { startDailyCheck } from './update.js';
import { useSystemCA } from './ag.js';

// Şirket ağı: sistemin sertifika deposu (TLS denetimi yapan ağlarda şirketin kök sertifikası) bütün dış isteklere
useSystemCA();

installLogCapture(); // arayüzdeki "Kayıtlar" sayfası için

// Beklenmedik hata: nedeni her zaman kayda (atolye.log ve Kayıtlar) yazılır. Ağ kaynaklı hatalar (bağlantı koptu, proxy
// kapattı) ve yakalanmamış söz redleri sunucuyu kapatmaz: süren sohbetler kesilmesin. Başka türden bir hatada süreç
// kapanır (durumu bozulmuş olabilir); masaüstü penceresinin bekçisi onu yeniden başlatır.
const NET_ERROR = /^(ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENETDOWN|UND_ERR_|ERR_STREAM_PREMATURE_CLOSE|ERR_SSL_|ERR_TLS_|ABORT_ERR)/;
process.on('unhandledRejection', (err) => {
  console.error(`[hata] yakalanmamış söz reddi (sunucu çalışmaya devam ediyor): ${err?.stack || err}`);
});
process.on('uncaughtException', (err) => {
  const net = NET_ERROR.test(String(err?.code || '')) || err?.name === 'AbortError';
  console.error(`[hata] yakalanmamış hata${net ? ' (ağ; sunucu çalışmaya devam ediyor)' : ' (sunucu kapanıyor)'}: ${err?.stack || err}`);
  if (net) return;
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 300); // kayıt satırı dosyaya yazılabilsin
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Önce uygulama klasöründeki .env, sonra çalıştırılan klasördeki .env (varsa) okunur.
dotenv.config({ path: path.join(ROOT, '.env'), quiet: true });
dotenv.config({ quiet: true });

// Boş bırakılmış ya da örnek dosyadan kalmış değerler, ~/.claude/settings.json içindeki
// gerçek ayarların önüne geçmesin
for (const key of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
  const v = process.env[key];
  if (v !== undefined && (!v.trim() || /example\.(com|org)/i.test(v))) delete process.env[key];
}

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const port = Number(flag('--port') || process.env.ATOLYE_PORT || 3210);
const defaultCwd = path.resolve(flag('--cwd') || process.env.ATOLYE_CWD || process.cwd());
const noOpen = args.includes('--no-open') || process.env.ATOLYE_NO_OPEN === '1';

try {
  await createServer({ port, defaultCwd });
  startDailyCheck(); // açılışta ve her sabah 9'da güncelleme denetimi
} catch (err) {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${port} kullanımda. Başka bir port deneyin: atolye --port 3211`);
    process.exit(1);
  }
  throw err;
}

const url = `http://127.0.0.1:${port}`;
// Teşhis için: sürüm, Node ve kurulum türü; varsa son güncelleme denemesinin çıktısı
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  console.log(`[atölye] sürüm ${pkg.version}, Node ${process.version}, ${process.platform}, kurulum: ${fs.existsSync(path.join(ROOT, '.git')) ? 'git' : 'paket'}`);
} catch { /* yoksay */ }
recordUpdateLog(path.join(ROOT, 'atolye-guncelle.log'), fs.readFileSync);
console.log(`\n  Atölye çalışıyor → ${url}`);
console.log(`  Varsayılan klasör: ${defaultCwd}`);
if (process.env.ANTHROPIC_BASE_URL) console.log(`  Gateway: ${process.env.ANTHROPIC_BASE_URL}`);
console.log('  Durdurmak için Ctrl+C\n');

if (!noOpen) openBrowser(url);

function openBrowser(target) {
  const cmd =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '', target]]
    : process.platform === 'darwin' ? ['open', [target]]
    : ['xdg-open', [target]];
  try {
    spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).unref();
  } catch {
    /* tarayıcı açılamazsa adres zaten konsolda */
  }
}
