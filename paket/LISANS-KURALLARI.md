# Lisans ve mağaza kuralları (Store sürümü)

Kontrol tarihi: 2026-11-26. Kaynaklar aşağıda; kurallar değişebilir, **her Store gönderiminden önce yeniden kontrol et.**
Bu dosya hukuki görüş değildir; "kesin" diye yazılanlar kaynak metinde açıkça yazanlardır, belirsiz olanlar ayrıca işaretlidir.

## 0. Bu depodaki durum (2026-12-08)

Bu dosya, Store denemesinin yapıldığı ayrı depolardan (`atolye-store`, `atolye2`) Atölye 1.0 ağacına taşındı. Aşağıdaki
bölümler o günkü kararları anlatır; "yama", "bu depoda" gibi ifadeler o depolara aittir. 1.0'daki karşılıkları:

**Uygulanan (kod ve derleme denetler)**

- Pakette Anthropic bileşeni yok: `paket/derle.mjs` `node_modules/@anthropic-ai` bulursa durur; lisans denetimi
  (`paket/lisanslar.mjs`) izinli olmayan lisansta durur.
- Store kipi (`ATOLYE_DAGITIM=store`, `src/dagitim.js`): Atölye kendini güncellemez, başka program kurmaz (Copilot CLI ve
  Playwright MCP kurulum uçları, motorların kurulum komutu kapalı), kurulum betiği seçeneklerini sunmaz. Pakete
  `atolye.ps1`, `atolye.sh` ve `src/masaustu` girmez.
- Hazır ajan kataloğu (Ayarlar > Motorlar, `src/motor-katalogu.js`; 1.0.35 ile geldi): Store kipinde kurulum ve kaldırma
  kapalıdır, katalog yalnızca bu bilgisayarda bulunan programları listeler (bulunmayan önerilmez, kurulum sayfası ve
  kurulum komutu gösterilmez). Bulunan program motor olarak eklenebilir. Claude Code satırı Store kipinde hiç yer almaz
  (bölüm 1 madde 4; `storeDisi`). Ayarlar > Uygulama'daki "Güncellemeleri denetle" düğmesi Store kipinde yalnızca
  Store penceresinde görünür ve güncellemeyi Store'un kendi arayüzüne (`Windows.Services.Store`) yaptırır; Atölye dosya
  indirmez, onayı Windows sorar.
- Playwright MCP isteğe bağlı bağımlılık olarak pakettedir (Apache-2.0), ayrıca kurulmaz.

**Henüz uygulanmayan (Store'a göndermeden önce karar ve iş gerekir)**

- Bölüm 1 madde 4 ve 5: 1.0'da Claude gateway kaydı, Claude ayarlarının okunması ve `~/.claude` sohbetlerini aktaran
  geçiş (`src/gecis`) vardır; Store kipinde bunlar kapatılmadı. İlk açılışta geçiş Store kipinde de çalışır.
- Bölüm 2: Copilot CLI pakete konmadı. Kullanıcı kendi kurduysa bulunur ve kullanılır.
- Bölüm 3: 11.16 "İçerik bildir" yolu, 10.5.1 gizlilik politikası sayfası, 10.3.1 inceleyici için deneme yolu, 10.2.4
  açıklama metni yok.
- Atölye'nin lisansı artık MIT değil, Atölye Kullanım Lisansı 1.0'dır (bölüm 2'deki "Atölye MIT olabilir" notu eskidi).

## 1. Claude (Anthropic): Store sürümünde yok

**Karar (kullanıcı, 2026-11-26):** Store sürümünde Claude komple çıkarıldı. Pakette Claude Agent SDK, Claude Code ya da
başka bir Anthropic bileşeni **bulunmaz**. Yerel LLM oturumları Claude Code yerine bu depoda yazılan **Atölye yerel
motoru** ile çalışır (`src/motor/`).

**Karar (kullanıcı, 2026-11-27): genel bağlantı, hazır Claude seçeneği yok.** Motor, kullanıcının Ayarlar > Yerel LLM'de
kendisinin eklediği ya da içe aktardığı herhangi bir Anthropic Messages / OpenAI uyumlu adrese bağlanan **genel bir
istemcidir**. Hiçbir adres engellenmez, hiçbir hizmet için hazır ayar, ad ya da giriş akışı sunulmaz. Bir kullanıcı kendi
isteğiyle bir bulut hizmetinin adresini ve kendi anahtarını girerse o hizmetin koşullarına kendi hesabıyla tabi olur; Atölye
yalnızca kullanıcının yazdığı adrese kullanıcının anahtarıyla istek gönderen bir araçtır (başka genel istemciler gibi).

Bu yüzden önceki taslakta bu bölümde duran Anthropic kuralları (Commercial Terms, Claude Code ikilisini değiştirmeme,
claude.ai girişi, abonelik kimlik bilgileri) ve Anthropic'ten yazılı teyit alma ön koşulu **Store sürümü için geçersizdir**.
Kaynaklar yine de not olarak: [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance),
[Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview).

**Kesin kurallar (derleme ve kod bunları denetler)**

1. **Pakete Anthropic bileşeni girmez.** Derleme `npm ci`'dan sonra `@anthropic-ai/claude-agent-sdk`'yı kopyadan kaldırır;
   `node_modules/@anthropic-ai` altında bir şey kalırsa durur. Lisans denetiminde Anthropic paketleri tescilli izin
   listesinde **yok**: pakette bulunursa derleme durur.
2. **Kodda SDK başvurusu kalmaz.** Yama aşamasından sonra Atölye kopyasının `src`, `public`, `test`, `scripts` klasörlerinde
   `@anthropic-ai/claude-agent-sdk` geçen satır kalırsa derleme durur.
3. **Kullanıcı tanımlamadıkça hiçbir yere bağlanılmaz; abonelik girişi yok.** Motor yalnızca kullanıcının tanımladığı
   bağlantıyla (`ATOLYE_YEREL_OTURUM=1` + adres) açılır. Hiçbir hizmetin giriş sayfası ("… ile giriş yap") sunulmaz;
   abonelik giriş bilgileri (`~/.claude/.credentials.json` vb.) ve başka programların anahtarları okunmaz, toplanmaz,
   saklanmaz. Anahtarı kullanıcı kendisi girer; istek doğrudan onun adresine gider, ücret onun hesabına yazılır; Atölye
   arada durmaz, kullanım satmaz. Motorun kodunda hiçbir hizmetin adresi geçmez (anahtar başlığı bile genel:
   önce `x-api-key` + `Bearer`, sunucu reddederse tek tek denenir).
4. **Ad ve logo:** "Claude", "Claude Code", "Anthropic" adları ve logoları uygulama adında, simgede, ekran görüntülerinde,
   açıklamada, arama terimlerinde ve arayüzde (hazır bağlantı seçeneği olarak da) kullanılmaz; Store açıklamasında "kendi
   model sunucunuz ya da OpenAI / Anthropic uyumlu bir uç nokta" gibi genel ifade kullanılır, belirli bir hizmet önerilmez. Arayüzde ve sunucu mesajlarında görünen Claude / `ANTHROPIC_*` /
   `~/.claude` ifadeleri `son-metin-*` yamalarıyla kaldırıldı (Türkçe ve İngilizce). Kaynakta kalan tek Claude metinleri,
   Store sürümünde hiç açılmayan eski Claude Ayarlar sekmesindedir.
5. **`~/.claude`'a dokunulmaz.** Store sürümü kendi ayarlarını `~/.atolye` altında tutar: bağlantılar
   `~/.atolye/baglantilar.json`, skill'ler `~/.atolye/skills`, kullanıcı yönergeleri `~/.atolye/AGENTS.md`, izin kuralları
   `~/.atolye/izinler.json` (`yol-atolye-*` yamaları ve `motor/sistem.js`). Yalıtılmış denemede `~/.claude*` hiç oluşmadı.
   Projedeki `AGENTS.md` (yoksa `CLAUDE.md`) ve `.mcp.json` projenin kendi dosyaları olarak okunur.

## 2. GitHub Copilot CLI

Kaynak: `@github/copilot` paketindeki `LICENSE.md` ("GitHub Copilot CLI License", 1.0.109 ile kontrol edildi), GitHub Terms of
Service ve GitHub Copilot koşulları.

**Kesin kurallar**

1. Yeniden dağıtım **izinli**, şu koşulların hepsiyle: yalnızca **değiştirilmemiş** hâliyle; yazılımın kendisinden fazlasını
   yapan bir uygulamanın **parçası olarak**; tek başına ya da asıl ürün olarak değil; **lisans metni ve telif/marka bildirimleri
   korunarak**; uygulamamız ayrı lisanslanarak (Atölye MIT olabilir).
2. Değiştirme, uyarlama, türev eser yok. GitHub markası ve logosu yalnızca yazılımı tanıtmak için gereken kadar kullanılır.
3. Lisans yalnızca yazılımı kapsar; Copilot hizmetini kullanmak için kullanıcının **kendi** GitHub hesabı ve Copilot hakkı gerekir.

**Atölye Store sürümünde uygulanışı**

- Copilot CLI pakete **değiştirilmeden** konur ve `LICENSE.md` dosyası korunur (gerekçe: bölüm 3, Store 10.2.3).
  Arayüzdeki "Copilot CLI kur" (`npm install -g @github/copilot`) Store sürümünde kapatılır.
- Kullanıcı Copilot'a kendi GitHub hesabıyla, Copilot'un kendi cihaz kodu akışıyla girer. Atölye GitHub token'ı toplamaz.

## 3. Microsoft Store politikaları

Kaynak: [Microsoft Store Policies](https://learn.microsoft.com/en-us/windows/apps/publish/store-policies), sürüm 7.20
(yayın 2026-09-15, yürürlük 2026-10-22).

| Madde | Kural | Atölye'de |
|---|---|---|
| 11.16 Canlı üretken yapay zekâ | Üretken yapay zekâ kullanımı metadata'da ve Partner Center'da belirtilir; üretilen içerik politikalara uyar; **kullanıcının uygunsuz içeriği geliştiriciye bildirebileceği bir yol** olur ve bildirimlere göre işlem yapılır | Başlatıcı menüsüne "İçerik bildir" (GitHub issue sayfası ya da e-posta); açıklamaya ve gönderim formuna yapay zekâ notu |
| 10.1.1 / 10.1.3 / 11.2 | Ad benzersiz, başka ürünlerin adı ve görseli kullanılmaz, izin yokken başka bir kuruluşa aitmiş gibi görünülmez; arama terimlerinde başkasının ürün adı yok | Ad "Atölye"; arama terimlerine "Claude", "Copilot" konmaz |
| 10.2.2 / 10.2.3 | Tanımlanan işlevi uzaktan kodla genişletmek yok; **başkasının geliştirdiği ikincil yazılımı kurmayı önermek yok** | Copilot CLI, Playwright MCP, MongoDB ve Kafka sürücüleri pakette; arayüzden `npm install -g` kurulumları Store sürümünde kapalı |
| 10.2.4 | Dış hizmete bağımlılık açıklamanın **başında** yazılır | "Çalışması için kendi yerel model sunucunuz (Ollama, LM Studio vb.) ya da GitHub Copilot hakkınız gerekir" ilk cümle |
| 10.2.7 | Temiz kaldırma | MSIX kaldırma; `~\.atolye` verisinin kaldığı açıklamada ve gizlilik politikasında yazılır |
| 10.3.1 / 10.3.2 | Giriş gerekiyorsa inceleme için **çalışan bir deneme hesabı** verilir; sunucu çalışır durumda olur | İnceleyiciye deneme yolu gerekir: yerel LLM ile deneme yönergesi (ör. Ollama + küçük bir model) ya da Copilot deneme hesabı. Karar kullanıcıda |
| 10.5.1 | Win32 / tam güven uygulamalarında **gizlilik politikası her zaman** zorunlu, adresi Partner Center'a girilir, güncel tutulur | Store sürümü için ayrı gizlilik politikası sayfası (bu depoda). Yazılacak: konuşmalar yalnızca kullanıcının tanımladığı model adresine gider; kullanıcı bir bulut hizmeti tanımlarsa veriler o hizmete gider ve o hizmetin koşulları geçerlidir |
| 10.6 | Bildirilen yetenekler işlevle ilgili olmalı | `runFullTrust` gerekçesi: yerel sunucu (Node.js), Copilot CLI, komut (PowerShell/bash), terminal bölmesi (kullanıcının kendi kabuğu) ve bağlantı (MCP) alt süreçleri |

## 4. Paketteki diğer bileşenler

- Node.js: MIT (+ içindeki üçüncü taraf lisansları); `LICENSE` pakette korunur.
- `node_modules`: her paketin lisansı korunur. Derleme betiği lisans listesini (`THIRD-PARTY-NOTICES.txt`) üretir; GPL/AGPL
  ya da "yeniden dağıtılamaz" lisans çıkarsa derleme durur. Tescilli izin listesinde yalnızca GitHub Copilot CLI var;
  listede ayrıca belirtilir.
- `src/gomulu` (depoyla gelen kütüphaneler: ws, DOMPurify, node-pty, xterm.js): hepsi MIT ya da MPL-2.0 / Apache-2.0;
  lisans dosyaları yanlarında durur ve aynı denetimden geçip `THIRD-PARTY-NOTICES.txt` içine yazılır. node-pty'nin
  derlenmiş dosyaları (`conpty.node`) npm paketindekiyle birebir aynıdır (`surumler.json` özetleri); macOS dosyaları
  Store paketine girmez.
- Atölye yerel motoru (`src/motor/`): bu depoda yazıldı, yalnızca Node.js yerleşik modüllerini kullanır.
- WebView2: Evergreen çalışma zamanı Windows 11'de var; SDK DLL'leri Microsoft'un yeniden dağıtım koşullarıyla pakete girer.

## 5. Mevcut Atölye için not

GitHub'dan dağıtılan mevcut Atölye Claude Agent SDK'yı kullanmaya devam eder; Anthropic'in claude.ai girişi kuralları
([Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)) onun için geçerli olabilir. Ayarlar metni şu
an "/login yazın" diye yönlendiriyor. Kullanıcı kararı gereği Atölye deposu değiştirilmez; bu not yalnızca bilgi içindir.
