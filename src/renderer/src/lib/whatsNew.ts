// What each version brought, shown once after an update (WhatsNew.tsx). Newest
// first; the words are interface messages, so they follow the chosen language.
import type { Message } from '../../../shared/i18n'

export const RELEASES: { version: string; items: Message[] }[] = [
  {
    version: '1.3.2',
    items: [
      'Akış istatistiklerinde kolun pili görünür; pil azalınca bir kez uyarılırsın.',
      'Remote Play’de kolun sessiz düğmesi mikrofonu açıp kapatır, ışığı da buna uyar.',
      'Kablolu bağlı DualSense’in kendi mikrofonu kullanılır.',
      'DualSense Edge arka düğmeleri istediğin tuşa atanabilir.',
      'Deneysel: Bluetooth’taki kola gerçek dokunsal geri bildirim (Ayarlar > PlayStation).',
      'Tailscale gibi bir VPN üzerinden ulaşılan konsol da bulunur ve oynanabilir.',
    ],
  },
  {
    version: '1.3.1',
    items: [
      'Kendi PS5’inden Remote Play gerçek konsolda çalışıyor; resmi uygulamadaki gibi 360p ile 1080p arası.',
      'Konsolunu PlayStation girişi yapmadan da bağlayıp evde oynayabilirsin.',
      'Konsol dinlenme modundaysa Oyna önce onu uyandırır.',
      'Kablolu bağlantıda Remote Play iki kat bit hızıyla, daha net akar.',
      'Konsol bir görüntü ayarını açamazsa akış daha düşük ayarla kendiliğinden başlar ve bunu hatırlar.',
      'Akış istatistiklerinde konsola olan gecikme görünür; her konsolun kendi ayarları var.',
    ],
  },
  {
    version: '1.3.0',
    items: ["Xbox Game Pass'e ve PS Plus kataloğuna son eklenen oyunlar için yeni bölümler."],
  },
  {
    version: '1.2.2',
    items: ['Arayüz sadeleşti: düz yüzeyler, tek düğme düzeni, daha sakin hareketler ve kısa açılış ekranı.'],
  },
  {
    version: '1.2.1',
    items: [
      "Mac'te uyarlanabilir tetikler, ışık çubuğu ve kol hoparlörü çalışır.",
      "Mac'te pencere düğmeleri artık logonun üstüne binmiyor.",
      "Mac ve telefonlarda Windows'a özgü metinler kalktı.",
      'PlayStation çekirdeği kimlik bilgisi taşıyor; antivirüslerin onu yanlışlıkla silmesi azalır.',
      'PlayStation çekirdeğini bir antivirüs silerse uygulama bunu açıkça söyler.',
    ],
  },
  {
    version: '1.2.0',
    items: [
      'Akış sırasında Wi-Fi taraması durur; Wi-Fi takılmaları azalır.',
      'Akış paketleri ses ve görüntü önceliğiyle gönderilir.',
      'Dizüstülerde güçlü ekran kartı kullanılır.',
      'Görüntü süzgeçlerinin ekran kartındaki süresi ölçülür; yetişemezse en ağırı kapanır.',
      'Oyun sayfasında, son akışlara göre bit hızı önerisi.',
      'Ayarlar > Ağ: ev dışından konsola bağlanma testi.',
      "Xbox oyunlarının tetik titreşimi DualSense'in tetiklerinde.",
      'Dokunmatik düğmeler taşınıp boyutlandırılabilir.',
      'Oturma odası görünümü: TV ve Steam Deck için daha büyük arayüz.',
      'Yeni diller: Almanca ve Arapça.',
      "iPhone ve iPad'de doğrudan görüntü (VideoToolbox).",
      'Mac için ilk sürüm (Apple silikon).',
    ],
  },
]

const parts = (v: string) => v.split('-')[0].split('.').map(Number)

export function newer(a: string, b: string) {
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
  return false
}

/** What came after `seen`, up to and including `current`. */
export const changesSince = (seen: string, current: string) => RELEASES.filter((r) => newer(r.version, seen) && !newer(r.version, current))
