#!/usr/bin/env bash
# Yalıtılmış ortamda kurulumun kendi atolye.ps1'ini çalıştırır: bash ps.sh <komut> [seçenekler]
S="$(cd "$(dirname "$0")" && pwd)"
E="${ATOLYE_E2E_DIR:-$(node -p "require('os').tmpdir().split(String.fromCharCode(92)).join('/')")/atolye-uctan-uca}"; mkdir -p "$E"
W() { cygpath -w "$1"; }
export USERPROFILE="$(W "$E/ev")"
export ATOLYE_KLASOR="$(W "$E/${ATOLYE_E2E_KURULUM:-kurulum}")"
# Zip (paket) kurulumunun güncellemesi GitHub yerine yerel sunucudan iner
export ATOLYE_UPDATE_ZIP="http://127.0.0.1:3292/paket.zip"
export ATOLYE_STATE_FILE="$(W "$E/ev")\\.atolye\\durum.json"
export ATOLYE_UPDATE_URL='http://127.0.0.1:3292/package.json'
export ATOLYE_DESKTOP_DIR="$(W "$E/ev")\\Masaustu"
export ATOLYE_STARTUP_DIR="$(W "$E/ev")\\Baslangic"
export ATOLYE_PROGRAMS_DIR="$(W "$E/ev")\\Programlar"
export ATOLYE_SORMA=1 ATOLYE_JOBS=0
mkdir -p "$E/ev/Masaustu" "$E/ev/Baslangic" "$E/ev/Programlar"
powershell -NoProfile -ExecutionPolicy Bypass -File "$(W "$E/${ATOLYE_E2E_KURULUM:-kurulum}")\\atolye.ps1" "$@"
