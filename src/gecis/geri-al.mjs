// Kurulum betiği (atolye.ps1 / atolye.sh geri-don) 1.0'dan önceki bir sürüme dönerken, Atölye kapalıyken çalıştırır:
//   node src/gecis/geri-al.mjs <dönülecek sürüm>
// Dönülen sürüm 1.0 ya da sonrasıysa hiçbir şey yapmaz. Hata olsa da geri dönüşü durdurmaz (çıkış kodu 0); nedeni yazar.
import { compareVersions } from '../update.js';
import { undoMigration } from './gecis.js';

const target = process.argv[2] || '';
if (!target || compareVersions(target, '1.0.0') >= 0) process.exit(0);
try {
  const r = undoMigration();
  console.log(r.geriKonan ? `Geçiş öncesi ayarlar geri kondu (${r.geriKonan} dosya).` : `Geri konacak geçiş yedeği yok (${r.neden}).`);
} catch (err) {
  console.log(`Geçiş öncesi ayarlar geri konamadı: ${err.message}`);
}
