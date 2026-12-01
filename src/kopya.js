// Klasör kopyalama. fs.cpSync bilerek kullanılmaz: bazı Node sürümleri (ör. 24.14) Windows'ta ASCII olmayan yollarda
// (kullanıcı adı "Özgür" gibi) hedefi bozuk adla oluşturuyor; kaynak da öyleyse süreci, yakalanamayan bir hatayla
// kapatıyor. Burada yalnızca klasör oluşturma ve dosya kopyalama çağrıları kullanılır.
import fs from 'node:fs';
import path from 'node:path';

/**
 * kaynak klasörünü (ya da dosyasını) hedefe kopyalar; var olan dosyaların üzerine yazar. filter(kaynakYolu) false
 * dönerse o dosya ya da klasör (içindekilerle) atlanır. Bağlantılar (symlink, junction) hedefleriyle birlikte kopyalanır.
 */
export function klasorKopyala(kaynak, hedef, { filter = () => true } = {}, derinlik = 0) {
  if (derinlik > 40 || !filter(kaynak)) return;
  const st = fs.statSync(kaynak);
  if (st.isDirectory()) {
    fs.mkdirSync(hedef, { recursive: true });
    for (const ad of fs.readdirSync(kaynak)) klasorKopyala(path.join(kaynak, ad), path.join(hedef, ad), { filter }, derinlik + 1);
  } else if (st.isFile()) {
    fs.mkdirSync(path.dirname(hedef), { recursive: true });
    fs.copyFileSync(kaynak, hedef);
  }
}
