// Atölye'nin kullanıcı verisi klasörü: ~/.atolye (ATOLYE_VERI ile değişir; yalıtılmış denemeler için).
// ATOLYE_STATE_FILE verilmişse bazı modüller onun klasörünü öne alır (testlerin yalıtma değişkeni).
import os from 'node:os';
import path from 'node:path';

export const VERI_ADI = '.atolye';
export const veriKlasoru = (env = process.env) => env.ATOLYE_VERI || path.join(os.homedir(), VERI_ADI);
