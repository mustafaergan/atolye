// Motor seçicisinde bir motorun (eklenen ACP motoru ya da yerel model) görünüşü: simge ve renk.
// Yalnızca bu listelerdeki adlar saklanır (arayüz çizimi ve renk değerini kendisi bilir); boş ad varsayılandır
// (simgede adın baş harfi, renkte motor türünün rengi).
export const SIMGELER = ['', 'fis', 'robot', 'kivilcim', 'terminal', 'kod', 'simsek', 'yildiz', 'kure', 'cip'];
export const RENKLER = ['', 'mavi', 'yesil', 'turuncu', 'kirmizi', 'mor', 'pembe', 'camgobegi', 'sari'];
const pick = (list, v) => (list.includes(v) ? v : '');
/** { simge, renk } — geçersiz ya da boş değerler varsayılana ('') döner */
export const gorunus = (o = {}) => ({ simge: pick(SIMGELER, o?.simge), renk: pick(RENKLER, o?.renk) });
