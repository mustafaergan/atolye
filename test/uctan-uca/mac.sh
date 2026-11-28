#!/usr/bin/env bash
# macOS uçtan uca denemesi (GitHub Actions macos-latest'te çalışır: .github/workflows/gecis-mac.yml). Her şey yalıtılmış:
# sahte HOME, yerel "GitHub" (çıplak git deposu + 127.0.0.1:3292), ayrı kurulum klasörleri, port 3291.
#   a) Dağıtım paketinden kurulum (zip'i çıkar, Kur.command'ın yaptığı: bash atolye.sh kur)
#   b) Git kurulumu: 0.51 → 0.52 (0.51'in güncelleyicisiyle) → 1.0.0 (otomatik) → geri dönüş → çöken 1.0.1'den dönüş
#   c) Arşiv (git'siz) kurulumu: 0.52 → 1.0.0 (otomatik) → geri dönüş (.onceki-surum)
set -u
S="$(cd "$(dirname "$0")" && pwd)"
SRC="$(cd "$S/../.." && pwd)"
E="${ATOLYE_E2E_DIR:-$(mktemp -d)/atolye-uctan-uca}"
mkdir -p "$E/uzak"
export ATOLYE_E2E_DIR="$E"
export HOME="$E/ev" ATOLYE_APPS_DIR="$E/ev/Applications" ATOLYE_AGENTS_DIR="$E/ev/LaunchAgents"
export ATOLYE_KABUL=1 ATOLYE_SORMA=1 ATOLYE_JOBS=0 ATOLYE_UPDATE_URL='http://127.0.0.1:3292/package.json'
mkdir -p "$HOME" "$ATOLYE_APPS_DIR" "$ATOLYE_AGENTS_DIR"
git config --global user.email deneme@example.com 2>/dev/null; git config --global user.name deneme 2>/dev/null
API=http://127.0.0.1:3291
sonuc=0
alan() { sed -n "s/.*\"$1\":\"\{0,1\}\([^\",}]*\)\"\{0,1\}.*/\1/p"; }
bekle() { # $1 açıklama, $2 süre (sn), $3 koşul ($J = /api/guncelleme yanıtı)
  local i J
  for ((i = 0; i < $2; i += 2)); do
    J="$(curl -s -m 2 "$API/api/guncelleme" || true)"
    if eval "$3"; then echo "  ✓ $1 ($i sn)"; return 0; fi
    sleep 2
  done
  echo "  ✗ $1: $2 sn içinde olmadı. Son yanıt: $J"; sonuc=1; return 1
}
surum() { curl -s -m 2 "$API/api/guncelleme" | alan current; }
kayit() { echo "  --- $1 son satırlar"; tail -25 "$1" 2>/dev/null | sed 's/^/    /'; }

node "$S/uzak-sunucu.mjs" > "$E/uzak-sunucu.log" 2>&1 &
UZAK=$!
trap 'kill $UZAK 2>/dev/null' EXIT
sleep 1

# Yerel "GitHub": main = 0.51; surum-1 = 0.52 + 1.0.0 (otomatik)
git init -q --bare "$E/depo.git"
git -C "$E/depo.git" symbolic-ref HEAD refs/heads/main
git -C "$SRC" push -q "$E/depo.git" 591c177:refs/heads/main HEAD:refs/heads/surum-1-taban
git clone -q "$E/depo.git" "$E/calisma"
git -C "$E/calisma" checkout -q -b surum-1 origin/surum-1-taban
node -e "const fs=require('fs');const f=process.argv[1];const p=JSON.parse(fs.readFileSync(f,'utf8'));p.version='1.0.0';p.guncelleme={dal:'surum-1',otomatik:true};fs.writeFileSync(f,JSON.stringify(p,null,2)+'\n');" "$E/calisma/package.json"
git -C "$E/calisma" commit -qam 'Deneme 1.0.0 (otomatik)'
git -C "$E/calisma" push -q origin surum-1
cp "$E/calisma/package.json" "$E/uzak/package.json"

echo 'a) Dağıtım paketinden kurulum (Kur.command yolu)'
(cd "$SRC" && node scripts/paket.mjs > /dev/null) || { echo '  ✗ paket hazırlanamadı'; sonuc=1; }
mkdir -p "$E/indirilen" && (cd "$E/indirilen" && unzip -q "$SRC/dist/Atolye-$(node -p "require('$SRC/package.json').version").zip")
if [ -f "$E/indirilen/Atolye/atolye.sh" ] && [ -f "$E/indirilen/Atolye/Kur.command" ]; then echo '  ✓ pakette atolye.sh ve Kur.command var'; else echo '  ✗ pakette Mac dosyaları yok'; sonuc=1; fi
P="$HOME/Library/Application Support/Atolye"
mkdir -p "$P" && printf 'ATOLYE_PORT=3291\n' > "$P/.env"   # ayarlar (.env) kurulum klasöründe durur; paket onu ezmez
ATOLYE_UPDATE_CHECK=0 bash "$E/indirilen/Atolye/atolye.sh" kur --tarayici-acma > "$E/paket-kur.txt" 2>&1
if [ -f "$P/.kurulu" ] && [ -f "$P/package.json" ] && curl -fsS -m 3 "$API/api/config" > /dev/null; then echo "  ✓ paketten ~/Library/Application Support/Atolye altına kuruldu ve çalışıyor"; else echo '  ✗ paketten kurulum olmadı'; kayit "$E/paket-kur.txt"; sonuc=1; fi
bash "$P/atolye.sh" kaldir --evet > /dev/null 2>&1
! curl -fsS -m 2 "$API/api/config" > /dev/null 2>&1 && echo '  ✓ kaldırıldı' || { echo '  ✗ kaldırılamadı'; sonuc=1; }

echo 'b) Git kurulumu: 0.51 → 0.52 → otomatik 1.0.0 → geri dönüş → çöken 1.0.1'
G="$E/kurulum-git"
git clone -q "$E/depo.git" "$G"
printf 'ATOLYE_PORT=3291\n' > "$G/.env"
(cd "$G" && npm install --no-audit --no-fund --loglevel=error > /dev/null 2>&1)
bash "$G/atolye.sh" baslat --tarayici-acma > /dev/null 2>&1
bekle '0.51 çalışıyor' 60 '[ "$(curl -s -m 2 $API/api/update | alan current)" = 0.51.0 ]'
git -C "$SRC" push -q "$E/depo.git" HEAD:refs/heads/main   # 0.52 yayınlandı
bash "$G/atolye.sh" guncelle > "$E/g-guncelle.txt" 2>&1
bekle '0.52 açıldı (0.51 kendi güncelleyicisiyle)' 90 '[ "$(echo "$J" | alan current)" = 0.52.0 ]' || kayit "$E/g-guncelle.txt"
bekle '0.52 → 1.0.0 kendiliğinden' 240 '[ "$(echo "$J" | alan current)" = 1.0.0 ]' || kayit "$G/atolye-guncelle.log"
[ "$(git -C "$G" rev-parse --abbrev-ref '@{u}')" = origin/surum-1 ] && echo '  ✓ surum-1 dalı izleniyor' || { echo '  ✗ izlenen dal yanlış'; sonuc=1; }
curl -s -m 5 -X POST "$API/api/update/rollback" > /dev/null
bekle '0.52.0a geri dönüldü' 120 '[ "$(echo "$J" | alan current)" = 0.52.0 ]' || kayit "$G/atolye-guncelle.log"
curl -s -m 3 $API/api/update | grep -q '"rolledBack":"1.0.0"' && echo '  ✓ 1.0.0 geri dönülen sürüm' || { echo '  ✗ geri dönüş işareti yok'; sonuc=1; }
node -e "const fs=require('fs');const d=process.argv[1];const p=JSON.parse(fs.readFileSync(d+'/package.json','utf8'));p.version='1.0.1';fs.writeFileSync(d+'/package.json',JSON.stringify(p,null,2)+'\n');let c=fs.readFileSync(d+'/src/cli.js','utf8');c=c.replace(/(import[^\n]*\n)(?![\s\S]*\nimport )/,'\$1console.error(\"[deneme] 1.0.1 açılışta çöküyor\");process.exit(1);\n');fs.writeFileSync(d+'/src/cli.js',c);" "$E/calisma"
git -C "$E/calisma" commit -qam 'Deneme 1.0.1: çöker' && git -C "$E/calisma" push -q origin surum-1
cp "$E/calisma/package.json" "$E/uzak/package.json"
bash "$G/atolye.sh" durdur > /dev/null 2>&1; bash "$G/atolye.sh" baslat --tarayici-acma > /dev/null 2>&1
bekle 'çöken 1.0.1 denendi, 0.52ye kendiliğinden dönüldü' 240 '[ "$(echo "$J" | alan current)" = 0.52.0 ] && echo "$J" | grep -q "\"durum\":\"basarisiz\""' || kayit "$G/atolye-guncelle.log"
# Güncelleyici asıl nedeni eski sürümü başlattıktan SONRA yazar; şerit onu birkaç saniye içinde okur
bekle 'şeritte asıl neden yazıyor' 30 'echo "$J" | grep -q "açılmadı"' || kayit "$G/atolye-guncelle.log"
echo "  neden: $(curl -s -m 3 $API/api/guncelleme | alan sonHata)"
bash "$G/atolye.sh" durdur > /dev/null 2>&1

echo 'c) Arşiv (git olmadan) kurulumu: 0.52 → otomatik 1.0.0 → geri dönüş'
A="$E/kurulum-arsiv"
mkdir -p "$A" && git -C "$SRC" archive HEAD | tar -x -C "$A"
date '+%Y-%m-%dT%H:%M:%S' > "$A/.kurulu"
printf 'ATOLYE_PORT=3291\n' > "$A/.env"
(cd "$A" && npm install --no-audit --no-fund --loglevel=error > /dev/null 2>&1)
git -C "$E/calisma" archive --format=tar.gz --prefix=atolye-surum/ -o "$E/uzak/arsiv-100.tar.gz" HEAD~1   # 1.0.0
node -e "const fs=require('fs');const f=process.argv[1];const p=JSON.parse(fs.readFileSync(f,'utf8'));p.version='1.0.0';fs.writeFileSync(f,JSON.stringify(p,null,2)+'\n');" "$E/uzak/package.json"
export ATOLYE_ARCHIVE_URL="file://$E/uzak/arsiv-100.tar.gz"
bash "$A/atolye.sh" baslat --tarayici-acma > /dev/null 2>&1
bekle '0.52 (arşiv) çalışıyor' 60 '[ "$(echo "$J" | alan current)" = 0.52.0 ]'
bekle '0.52 → 1.0.0 kendiliğinden (arşivden)' 240 '[ "$(echo "$J" | alan current)" = 1.0.0 ]' || kayit "$A/atolye-guncelle.log"
[ -d "$A/.onceki-surum/src" ] && echo '  ✓ önceki sürüm .onceki-surum altında' || { echo '  ✗ önceki sürüm saklanmadı'; sonuc=1; }
curl -s -m 5 -X POST "$API/api/update/rollback" > /dev/null
bekle '0.52.0a geri dönüldü (arşiv)' 120 '[ "$(echo "$J" | alan current)" = 0.52.0 ]' || kayit "$A/atolye-guncelle.log"
[ ! -e "$A/.onceki-surum" ] && echo '  ✓ .onceki-surum kullanıldı' || { echo '  ✗ .onceki-surum duruyor'; sonuc=1; }
bash "$A/atolye.sh" durdur > /dev/null 2>&1

[ "$sonuc" = 0 ] && echo 'SONUÇ: hepsi geçti' || { echo 'SONUÇ: başarısız adım var'; exit 1; }
