# Hargan Cast

PlayStation ve Xbox bulut oyun servislerini tek uygulamada, birbirinden tamamen ayrı iki alan olarak sunan istemci: Windows, Mac (Apple silikon, ilk sürüm), Android ve iOS. Arayüz Türkçe, İngilizce, Almanca ve Arapça; Arapçada sayfa sağdan sola döner, akış ekranı ve dokunmatik düğmeler kolun yönünü korur.

## Mimari

```
Electron ana süreç
├─ Xbox alanı: giriş ve oturum (src/main/xbox)     → WebRTC, Chromium içinde
└─ PlayStation alanı: giriş, sidecar yönetimi      → hargan-cast-core.exe
                                                        │ loopback WebSocket
Renderer: React arayüzü + stream.worker (WebCodecs) ◄───┘
```

- **Hesap ayrımı:** her servis kendi tarayıcı bölümünü (`persist:xbox`, `persist:playstation`) ve kendi DPAPI ile şifreli kasasını kullanır. Birinden çıkmak diğerine dokunmaz.
- **PlayStation yolu:** protokol kütüphanesi ayrı bir süreçte çalışır, çökmesi arayüzü düşürmez. H.264/H.265 kareleri GPU'da WebCodecs ile çözülür, ses AudioWorklet ile çalınır.
- **HTTP:** Windows çekirdeğinin tüm istekleri `src/main/playstation/httpBridge.ts` ile Chromium ağ katmanından geçer.
- **Mac:** masaüstü çekirdeği Windows'a bağlı olduğundan Mac'te telefonların çekirdeği (`native/ps-core/mobile`) aynı stdin/stdout sözleşmesiyle çalışır (`sidecar.c`); isteklerini macOS'un kendi TLS'iyle kendisi yapar. DualSense'in uyarlanabilir tetikleri, ışık çubuğu ve hoparlörü Mac'te uygulamadan WebHID ile sürülür (`src/renderer/src/lib/dsOutput.ts`, Windows çekirdeğiyle aynı rapor biçimi). Dokunsal geri bildirim, ekran yenileme hızını uydurma, Wi-Fi taraması, ağ önceliği, NAT testi, Xbox oyunlarının tetik titreşimi, masaüstü kısayolu ve Steam girişi şimdilik yalnızca Windows'ta.
- **Xbox yolu:** WebRTC oynatıcısı üzerinden, yalnızca akış başlarken yüklenir.

## DualSense

PlayStation akışında kol doğrudan HID üzerinden okunur (`native/ps-core/src/dualsense.c`), girdi JavaScript'ten geçmez.

| Özellik | USB | Bluetooth |
| --- | --- | --- |
| Düğmeler, çubuklar, tetikler | Var | Var |
| Jiroskop ve ivmeölçer | Var | Var |
| Dokunmatik yüzey | Var | Var |
| Uyarlanabilir tetikler | Var | Var |
| Işık çubuğu, oyuncu ışıkları | Var | Var |
| Gerçek dokunsal geri bildirim | Var (kolun ses aygıtından) | Motorlarla yaklaşık |

Windows'ta kolun ses aygıtı 4 kanal olmalıdır. Bluetooth üzerinden dokunsal ses Windows'ta sunulmadığı için motorlara çevrilir.

## Geliştirme

Gereken: Node.js 22+, CMake, Ninja, llvm-mingw (`clang` PATH'te).

```bash
npm install
```

```bash
npm run native
```

```bash
npm run dev
```

Mac'te `npm run native` aynı komutla Mac çekirdeğini derler (Xcode komut satırı araçları ve CMake gerekir); DMG için `npm run dist:mac`. İmzasız (ad-hoc) olduğu için ilk açılışta Finder'da sağ tık > Aç gerekir.

Dağıtım klasörü: `npm run dist`. Tüm denetimler: `npm run check`. Arayüz testleri: `npm run test:ui`. Kol biçimi testleri, kol gerekmeden: `npm run test:native`. Ayrıntılar ve kurallar [CONTRIBUTING.md](CONTRIBUTING.md), güvenlik modeli [SECURITY.md](SECURITY.md) dosyasında.

## Görüntü kalitesi

Bulut akışı sıkıştırılmış gelir; uygulama sunucudan en iyisini ister ve onu bozmadan ekrana getirir. En çok fark yaratan ayarlar:

- **Görüntü > Büyütme:** *Ekran kartı* seçiliyse görüntü bir video katmanı olarak doğrudan ekrana gider ve NVIDIA RTX Video ya da Intel VSR sürücüde açıksa onları kullanır; *Uygulama* seçiliyse AMD FSR ya da halesiz Lanczos büyütme, gürültüye duyarlı keskinleştirme, sıkıştırma izi azaltma ve bant giderme çalışır.
- **Görüntü > Kare zamanlaması:** *En akıcı görüntü*, kareleri ekranın yenilenmesine hizalar ve ağ dalgalanmasının takılma olarak görünmesini önler. **Ekran yenileme hızını akışa uydur**, akış sürerken 144 Hz gibi ekranları 60'ın katı bir hıza (120 Hz) geçirir; her kare eşit süre görünür.
- **Renk ve HDR:** kod çözücü akışın kendi parametrelerinden (profil, bit derinliği, renk alanı) kurulur; renk bilgisi göndermeyen akış BT.709 olarak gösterilir. Kendi PS5'inden oynarken, Windows'ta HDR açıksa akış HDR10 olarak gelir.
- **Ağ > Bağlantı testi:** gecikmeyi, dalgalanmayı ve indirme hızını ölçer; hattının kaldırdığı en yüksek PlayStation bit hızını tek dokunuşla uygular.
- **Bu oyuna özel ayarlar** (oyunun sayfasında): çözünürlük, bit hızı, büyütme ve kare zamanlamasını oyun başına ayarlar.

Akış sırasında sunucu çözünürlüğü düşürürse ekranda kısa bir bildirim çıkar; F3 ile açılan istatistikler çözme süresini, dalgalanmayı ve atlanan kareleri gösterir.

## Steam Deck

Windows sürümü Proton ile Deck'te çalışır; kurulum ve önerilen ayarlar [docs/STEAM_DECK.md](docs/STEAM_DECK.md) dosyasında.

## Kısayollar

| Tuş | İşlev |
| --- | --- |
| F11 / Alt+Enter | Tam ekran |
| Esc | Akış menüsü |
| F3 | İstatistikler (ağ, tampon, çözme ve ekran sırası gecikmesi ile toplamı) |
| F12 | Ekran görüntüsü (Resimler > Hargan Cast) |
| F10 | An kaydı açıksa son saniyeleri MP4 olarak kaydet (Videolar > Hargan Cast) |
| Kol: LB / RB | Alanlar arasında geçiş |
| Kol: D-pad, sol çubuk, A | Kitaplıkta gezinme ve başlatma |

Bir oyun doğrudan da açılabilir: `HarganCast.exe --play=xbox:<titleId>` ya da `hargancast://play/ps:<productId>`. Oyun sayfasındaki **Masaüstü kısayolu** ve **Steam'e ekle** bunu kendisi yazar. Kol düzeni (tuş atama, çubuk değiştirme, ters dikey) **Ayarlar > Kol düzeni**'nde ve oyun başına oyunun sayfasındadır.

PlayStation klavye eşlemesi: Z ✕, X ○, A □, S △, Q L1, E R1, C L2, V R2, Enter Options, Backspace Share, T dokunmatik, Home PS.

## Arayüz

Ana sayfa iki servisi tek hub'da toplar: seçili oyuna göre değişen sahne, son oynananlar ve raflar. Veriler `src/renderer/src/lib/store.ts` içinde toplanır, Xbox bulut kataloğu ile hesap kütüphanesi isimle eşleştirilir. Animasyonlar yalnızca `transform` ve `opacity` kullanır, Windows'ta hareket azaltma tercih edilmişse kapanır.

## Ayarlar

Tüm ayarlar **Ayarlar** sekmesindedir ve şifreli olarak `vault/settings.bin` dosyasında tutulur. Tanı günlüğü `logs/hargan.log` dosyasındadır, token içermez.

## Sınırlar

Kendi PS5/PS4'ünden Uzaktan Oynatma masaüstünde ve telefonlarda var (PlayStation alanı > Konsolların): evde doğrudan, ev dışında "İnternet üzerinden oyna" ile PSN aracılığıyla. Kendi konsolunda mikrofon sesli sohbete gider. iPhone'da ağda arama Apple'ın çok noktaya yayın iznine bağlı; adresi elle girmek her zaman çalışır. Xbox ev akışı Microsoft'un aktarımıyla her yerden çalışır.

Diğer: Xbox oyunlarında DualSense jiroskopla nişan (Ayarlar > Xbox kol ve giriş), kolla yazılabilen ekran klavyesi, her akışın ölçüm geçmişi (Ayarlar > Akış geçmişi), "Bu bilgisayara göre ayarla", hesap başına ayrı oturumlarla birden çok hesap (Ayarlar > Hesaplar) ve telefonlarda doğrudan görüntü (Android'de MediaCodec, iPhone ve iPad'de VideoToolbox; deneysel). Android uygulaması her değişiklikte GitHub Actions'ta bir emülatörde Playwright ile, iOS uygulaması bir simülatörde açılış testiyle, Mac uygulaması da arayüz testleriyle denenir.

## Sorun giderme

Sony veya Xbox hostlarında `ERR_SSL_PROTOCOL_ERROR`, TLS zaman aşımı ya da boş katalog görülüyorsa TLS paketlerine dokunan araçları kapat (GoodbyeDPI, zapret, antivirüs TLS taraması).

## Lisans

AGPL-3.0. Telif ve üçüncü taraf bildirimleri `NOTICE.md` dosyasındadır; uygulamayı başkasına verirsen bu dosyalar ve kaynak kodu onunla birlikte sunulmalıdır.
