import { useEffect, useState, type ReactNode } from 'react'
import { XBOX_REGIONS, type AppSettings } from '../../../shared/settings'
import type { NatReport, NetworkProbe, NetworkReport, PsDatacenter, PsStatus, SavedAccounts, XboxStatus } from '../../../shared/types'
import { MOBILE, WINDOWS } from '../lib/platform'
import { videoSurfaceSupported } from '../lib/videoSurface'
import { suggestedPsBitrate } from '../lib/bitrate'
import { LayoutEditor } from './LayoutEditor'
import { BUTTON_COUNT, buttonName } from '../lib/remap'
import { StreamHistory } from './StreamHistory'
import { AutoTune } from './AutoTune'
import { TouchEditor } from './TouchEditor'
import { testDualSenseSpeaker } from '../lib/speaker'
import { resetSettings, updateSettings, useSettings } from '../lib/useSettings'
import { LANGUAGE_NAMES, LANGUAGES as INTERFACE_LANGUAGES, t, type LanguageSetting, type Message } from '../../../shared/i18n'

const LANGUAGES: [string, string][] = [
  ['tr-TR', 'Türkçe'], ['en-US', 'English (US)'], ['en-GB', 'English (UK)'], ['de-DE', 'Deutsch'], ['fr-FR', 'Français'],
  ['es-ES', 'Español (España)'], ['es-MX', 'Español (México)'], ['it-IT', 'Italiano'], ['pt-BR', 'Português (Brasil)'],
  ['pt-PT', 'Português (Portugal)'], ['ru-RU', 'Русский'], ['pl-PL', 'Polski'], ['nl-NL', 'Nederlands'], ['sv-SE', 'Svenska'],
  ['nb-NO', 'Norsk'], ['da-DK', 'Dansk'], ['fi-FI', 'Suomi'], ['cs-CZ', 'Čeština'], ['sk-SK', 'Slovenčina'], ['hu-HU', 'Magyar'],
  ['el-GR', 'Ελληνικά'], ['he-IL', 'עברית'], ['ar-SA', 'العربية'], ['ja-JP', '日本語'], ['ko-KR', '한국어'],
  ['zh-CN', '简体中文'], ['zh-TW', '繁體中文'],
]
export const xboxResolutions = (): [number, string][] => [[720, '720p'], [1080, t('Yüksek')], [1081, t('En yüksek')]]
export const videoFormats = (): [AppSettings['videoFormat'], string][] => [['', t('En boy oranını koru')], ['Stretch', t('Esnet')], ['Zoom', t('Yakınlaştır')], ['16:10', '16:10'], ['18:9', '18:9'], ['21:9', '21:9'], ['4:3', '4:3']]
/** A DualSense Edge's two back buttons, each assignable to any button; the Windows core reads them. */
function EdgeBackButtons() {
  const { psEdgeBack } = useSettings()
  const [left, right] = psEdgeBack ? psEdgeBack.split(',').map(Number) : [-1, -1]
  const set = (side: 0 | 1, value: number) => {
    const next = side === 0 ? [value, right] : [left, value]
    void updateSettings({ psEdgeBack: next.every((n) => n < 0) ? '' : next.join(',') })
  }
  const options = [[-1, t('Atanmamış')] as const, ...Array.from({ length: BUTTON_COUNT }, (_, i) => [i, buttonName(i)] as const)]
  const row = (side: 0 | 1, label: string, value: number, hint?: string) => (
    <Row label={label} hint={hint}>
      <select data-nav aria-label={label} value={value} onChange={(e) => set(side, Number(e.target.value))}>
        {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      </select>
    </Row>
  )
  return (
    <>
      {row(0, t('DualSense Edge sol arka düğme'), left, t('Arka düğmeye basınca seçtiğin düğmeye basılmış olur. Kolun kendi profilleri de çalışmaya devam eder.'))}
      {row(1, t('DualSense Edge sağ arka düğme'), right)}
    </>
  )
}

export const RESOLUTIONS: [number, string][] = [[720, '720p'], [1080, '1080p'], [1440, '1440p'], [2160, '4K']]
// The official Remote Play app's steps; a console sends nothing above 1080p.
export const remoteFrameRates = (): [number, string][] => [[60, t('Yüksek (60 kare/sn)')], [30, t('Standart (30 kare/sn)')]]
export const remoteResolutions = (): [number, string][] => [[1080, t('1080p (en yüksek)')], [720, t('720p (yüksek)')], [540, t('540p (standart)')], [360, t('360p (düşük)')]]
// Built per render: the words follow the interface language.
export const psBitrates = (): [number, string][] => [[0, t('Otomatik')], ...[5000, 10000, 15000, 20000, 30000, 40000, 50000, 75000, 100000].map((b): [number, string] => [b, t('{n} Mb/sn', { n: b / 1000 })])]
const psBitrateHint = () => t('Otomatik, çözünürlüğe göre seçer: 1080p için 20, 4K için 40 Mb/sn.')
const fsrHint = () => t('Görüntüyü ekran boyutuna büyütür ve keskinleştirir. Görüntü ekrandan küçükse en çok fark eder.')
export const scalers = (): [AppSettings['psScaler'], string][] => [['fsr', t('FSR (keskin kenarlar)')], ['lanczos', t('Lanczos (doğal görüntü)')]]
const scalerHint = () => t('FSR, oyunlardaki kenarları ve yazıları keskin tutar. Lanczos daha doğal, film gibi bir görüntü verir ve kenarlarda hale bırakmaz.')
const denoiseHint = () => t('Düşük bit hızında kenarlarda beliren karıncalanmayı ve düz alanlardaki blokları yumuşatır, kenarları korur. Çok ince dokuları biraz yumuşatabilir.')
const debandHint = () => t('Koyu ve düz renk geçişlerinde sıkıştırmanın bıraktığı basamakları yumuşatır.')
// Microsoft sends at most about 27 Mb/s, so a higher cap would change nothing.
export const xboxBitrates = (): [number, string][] => [[0, t('Sınırsız')], ...[5, 10, 15, 20].map((b): [number, string] => [b, t('En fazla {n} Mb/sn', { n: b })])]
const POLL_RATES: [number, string][] = [250, 83.33, 62.5, 50, 41.67, 35.71, 31.25, 27.78, 25, 22.73, 20.83, 19.23, 17.86, 16.67].map((r) => [r, `${r} Hz`])

const SECTIONS = [
  ['general', 'Genel'], ['picture', 'Görüntü'], ['sound', 'Ses'], ['touch', 'Dokunmatik'], ['playstation', 'PlayStation'],
  ['dualsense', 'DualSense'], ['xbox', 'Xbox'], ['xboxInput', 'Xbox kol ve giriş'], ['layout', 'Kol düzeni'], ['history', 'Akış geçmişi'], ['network', 'Ağ'], ['accounts', 'Hesaplar'],
] as const satisfies readonly (readonly [string, Message])[]
type Section = (typeof SECTIONS)[number][0]

// Phones and tablets hand the controller, the window and the audio device to the OS,
// so the desktop-only settings would do nothing there and are left out; the
// on-screen controls exist only there.
const VISIBLE_SECTIONS = SECTIONS.filter(([id]) => (MOBILE ? id !== 'dualsense' && (id !== 'network' || Boolean(window.hc.platform.networkTest)) : id !== 'touch'))

const clean = (e: Error) => e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

// Cloud play wants a round trip under about 40 ms and a steady one; jitter
// shows up as stutter long before raw latency does.
function verdict(probe: NetworkProbe) {
  if (probe.failed || probe.rttMs === undefined) return t('Ulaşılamadı')
  const steady = (probe.jitterMs ?? 0) <= 8
  if (probe.rttMs <= 40 && steady) return t('İyi')
  if (probe.rttMs <= 80 && steady) return t('Orta')
  return steady ? t('Yüksek gecikme') : t('Dalgalı')
}

// Whether PSN's broker can join this network to a console outside it, and what to do if not.
function NatTest() {
  const [report, setReport] = useState<NatReport>()
  const [running, setRunning] = useState(false)
  if (!window.hc.ps.natTest) return null
  const run = async () => {
    setRunning(true)
    setReport(await window.hc.ps.natTest!().catch(() => undefined))
    setRunning(false)
  }
  const verdict = !report
    ? t('Ev dışından kendi konsoluna PSN üzerinden bağlanıp bağlanamayacağını ölçer.')
    : report.nat === 'cone'
      ? t('Uygun: ağın dışarıdan bağlantıya izin veriyor; PSN üzerinden oynama büyük olasılıkla çalışır.')
      : report.nat === 'symmetric'
        ? report.upnp
          ? t("Olabilir: modem her bağlantıda port değiştiriyor ama UPnP açık; çoğu durumda çalışır.")
          : t("Zor: modem her bağlantıda port değiştiriyor ve UPnP kapalı. Modemde UPnP'yi aç ya da evden oyna.")
        : report.nat === 'blocked'
          ? t('UDP engellenmiş görünüyor (kurumsal ağ ya da güvenlik duvarı); PSN üzerinden oynama çalışmaz.')
          : t('Kesin sonuç alınamadı; yine de denenebilir.')
  return (
    <Row label={t('Ev dışından bağlantı testi')} hint={verdict}>
      <button className="ghost" data-nav disabled={running} onClick={() => void run()}>{running ? t('Ölçülüyor') : t('Testi başlat')}</button>
    </Row>
  )
}

function TouchLayoutRow() {
  const [editing, setEditing] = useState(false)
  return (
    <>
      <Row label={t('Düğmelerin yeri ve boyutu')} hint={t('Her konsol için ayrı: grupları sürükleyip boyutlarını değiştir.')}>
        <button className="ghost" data-nav onClick={() => setEditing(true)}>{t('Düzenle')}</button>
      </Row>
      {editing && <TouchEditor onClose={() => setEditing(false)} />}
    </>
  )
}

function QuietWifi() {
  return !WINDOWS ? null : <Toggle field="quietWifi" label={t('Akışta Wi-Fi taramasını durdur')} hint={t("Windows bağlıyken de birkaç saniyede bir çevredeki ağları tarar; her tarama Wi-Fi'da kısa bir takılma yapar. Akış sürerken taramalar durur, akış bitince Windows kendi ayarına döner.")} />
}

function NetworkTest() {
  const [report, setReport] = useState<NetworkReport>()
  const [running, setRunning] = useState(false)
  const run = async () => {
    setRunning(true)
    setReport(await window.hc.platform.networkTest?.().catch(() => undefined))
    setRunning(false)
  }
  const adapter = report?.adapter
  const suggested = report?.downloadMbps ? suggestedPsBitrate(report.downloadMbps) : 0
  const settings = useSettings()
  const applied = suggested > 0 && settings.psCloudBitrate === suggested && settings.psNowBitrate === suggested
  return (
    <>
      <Row label={t('Bağlantı testi')} hint={t('Hizmetlerin ne kadar hızlı ve ne kadar düzenli yanıt verdiğini ölçer. Birkaç saniye sürer.')}>
        <button className="ghost" data-nav disabled={running} onClick={() => void run()}>{running ? t('Ölçülüyor') : t('Testi başlat')}</button>
      </Row>
      {adapter && (
        <Row
          label={adapter.kind === 'wired' ? t('Kablolu bağlantı') : adapter.kind === 'wifi' ? t('Wi-Fi bağlantısı') : t('Ağ bağlantısı')}
          hint={adapter.kind === 'wifi' ? t('Kablosuz bağlantıda takılma çok daha olasıdır. Mümkünse kablo kullan; olmazsa 5 GHz ağa bağlan.') : adapter.name}
        >
          {adapter.linkSpeed && <output>{adapter.linkSpeed}</output>}
        </Row>
      )}
      {report && (
        <Row
          label={t('İndirme hızı')}
          hint={report.downloadMbps === undefined ? t('Ölçülemedi.') : suggested ? t('PlayStation için önerilen bit hızı: {n} Mb/sn. Kalite, ağ dalgalansa da kayıp başlamadan alabileceğin en yüksek düzeyde olur.', { n: suggested / 1000 }) : t('Bu hız akış için düşük; en düşük bit hızı bile takılabilir.')}
        >
          {report.downloadMbps !== undefined && <output>{report.downloadMbps} Mb/sn</output>}
          {suggested > 0 && (
            <button className="ghost" data-nav disabled={applied} onClick={() => void updateSettings({ psCloudBitrate: suggested, psNowBitrate: suggested })}>
              {applied ? t('Uygulandı') : t('Uygula')}
            </button>
          )}
        </Row>
      )}
      {report?.probes.map((probe) => (
        <Row
          key={probe.host}
          label={probe.name}
          hint={probe.failed ? probe.host : t('{rtt} ms gecikme, {jitter} ms dalgalanma · {host}', { rtt: probe.rttMs ?? '-', jitter: probe.jitterMs ?? '-', host: probe.host })}
        >
          <output>{verdict(probe)}</output>
        </Row>
      ))}
    </>
  )
}

function Row({ label, hint, children }: { label: string; hint?: string; children?: ReactNode }) {
  return (
    <div className="setting">
      <div className="setting-text">
        <span>{label}</span>
        {hint && <small>{hint}</small>}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  )
}

// Phones: whether the device's own decoder takes the stream, tried on a short clip.
function NativeVideoTest() {
  const [note, setNote] = useState(() => t('Bu telefonun kod çözücüsünü kısa bir kayıtla dener.'))
  const [running, setRunning] = useState(false)
  const run = async () => {
    setRunning(true)
    try {
      const r = await window.hc.ps.nativeVideo!.test()
      setNote(r.decoded > 0 && !r.error ? t('Çalışıyor: {decoder}, {kind}.', { decoder: r.decoder, kind: r.hardware === false ? t('yazılımla') : t('donanımla') }) : t('Bu telefonda çalışmadı ({error}).', { error: r.error ?? r.decoder }))
    } catch (e) {
      setNote(clean(e as Error))
    }
    setRunning(false)
  }
  return (
    <Row label={t('Doğrudan görüntüyü dene')} hint={note}>
      <button className="ghost" data-nav disabled={running} onClick={() => void run()}>{running ? t('Deneniyor') : t('Dene')}</button>
    </Row>
  )
}

function HapticTest() {
  const [state, setState] = useState<'idle' | 'playing'>('idle')
  const [note, setNote] = useState(() => t('Kol USB ile bağlıyken titreşim sol tutamaktan sağa geçer.'))

  const run = async () => {
    setState('playing')
    try {
      const played = await window.hc.ps.testHaptics()
      setNote(played ? t('Çalındı. Sol ve sağ tutamakta hissetmen gerekiyor.') : t('Kol bulunamadı. Dokunsal geri bildirim yalnızca USB bağlantısında çalışır.'))
    } catch (e) {
      setNote(clean(e as Error))
    }
    setState('idle')
  }

  return (
    <Row label={t('Titreşimi dene')} hint={note}>
      <button className="ghost" data-nav disabled={state === 'playing'} onClick={() => void run()}>{state === 'playing' ? t('Çalıyor') : t('Dene')}</button>
    </Row>
  )
}

function SpeakerTest() {
  const [playing, setPlaying] = useState(false)
  const [note, setNote] = useState(() => (WINDOWS ? t('Windows ses düzeyi kısıksa duyulmaz.') : t('Sistem ses düzeyi kısıksa duyulmaz.')))

  const run = async () => {
    setPlaying(true)
    try {
      setNote((await testDualSenseSpeaker()) ? t('Çalındı. Sesi koldan duyman gerekiyor.') : t('Kol bulunamadı. Hoparlör yalnızca USB bağlantısında çalışır.'))
    } catch (e) {
      setNote(clean(e as Error))
    }
    setPlaying(false)
  }

  return (
    <Row label={t('Hoparlörü dene')} hint={note}>
      <button className="ghost" data-nav disabled={playing} onClick={() => void run()}>{playing ? t('Çalıyor') : t('Dene')}</button>
    </Row>
  )
}

function Toggle({ field, label, hint }: { field: keyof AppSettings; label: string; hint?: string }) {
  const settings = useSettings()
  const on = settings[field] as boolean
  return (
    <Row label={label} hint={hint}>
      <button role="switch" aria-checked={on} aria-label={label} className="switch" data-nav onClick={() => void updateSettings({ [field]: !on })}>
        <span />
      </button>
    </Row>
  )
}

function Choice<K extends keyof AppSettings>({ field, label, hint, options }: { field: K; label: string; hint?: string; options: [AppSettings[K], string][] }) {
  const settings = useSettings()
  return (
    <Row label={label} hint={hint}>
      <select
        data-nav
        aria-label={label}
        value={String(settings[field])}
        onChange={(e) => {
          const picked = options.find(([v]) => String(v) === e.target.value)
          if (picked) void updateSettings({ [field]: picked[0] } as Partial<AppSettings>)
        }}
      >
        {options.map(([value, text]) => <option key={String(value)} value={String(value)}>{text}</option>)}
      </select>
    </Row>
  )
}

function Slider({ field, label, hint, min, max, step, unit }: { field: keyof AppSettings; label: string; hint?: string; min: number; max: number; step: number; unit: string }) {
  const settings = useSettings()
  const [value, setValue] = useState(settings[field] as number)
  useEffect(() => setValue(settings[field] as number), [settings, field])
  return (
    <Row label={label} hint={hint}>
      <input
        type="range"
        data-nav
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => setValue(Number(e.target.value))}
        onPointerUp={() => void updateSettings({ [field]: value })}
        onKeyUp={() => void updateSettings({ [field]: value })}
      />
      <output>{value}{unit}</output>
    </Row>
  )
}

function Text({ field, label, hint, secret, placeholder }: { field: keyof AppSettings; label: string; hint?: string; secret?: boolean; placeholder?: string }) {
  const settings = useSettings()
  const saved = settings[field] as string
  const [value, setValue] = useState(saved)
  const [error, setError] = useState<string>()
  useEffect(() => setValue(saved), [saved])

  return (
    <Row label={label} hint={hint}>
      <form
        className="setting-inline"
        onSubmit={(e) => {
          e.preventDefault()
          setError(undefined)
          updateSettings({ [field]: value }).catch((err: Error) => setError(clean(err)))
        }}
      >
        <input data-nav aria-label={label} type={secret ? 'password' : 'text'} value={value} placeholder={placeholder} autoComplete="off" spellCheck={false} onChange={(e) => setValue(e.target.value)} />
        <button className="ghost" data-nav disabled={value === saved}>{t('Kaydet')}</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
    </Row>
  )
}

const CUSTOM_REGION = 'custom'

function XboxRegion() {
  const settings = useSettings()
  const known = XBOX_REGIONS.some(([ip]) => ip === settings.xboxRegionIp)
  const [custom, setCustom] = useState(!known)
  return (
    <>
      <Row label={t('Bölge')} hint={t("İsteğin seçilen bölgeden geliyormuş gibi Microsoft'a bildirilir. Kullanım koşullarına aykırı olabilir, hesap riski sana aittir.")}>
        <select
          data-nav
          aria-label={t('Bölge')}
          value={custom ? CUSTOM_REGION : settings.xboxRegionIp}
          onChange={(e) => {
            const isCustom = e.target.value === CUSTOM_REGION
            setCustom(isCustom)
            if (!isCustom) void updateSettings({ xboxRegionIp: e.target.value })
          }}
        >
          {XBOX_REGIONS.map(([ip, name]) => <option key={ip} value={ip}>{t(name)}</option>)}
          <option value={CUSTOM_REGION}>{t('Özel IP')}</option>
        </select>
      </Row>
      {custom && <Text field="xboxRegionIp" label={t('Özel IP')} placeholder="0.0.0.0" />}
    </>
  )
}

// Versions, graphics status, settings and the recent log in one file for a bug report.
function Diagnostics() {
  const [saved, setSaved] = useState<string>()
  const save = async () => {
    const file = await window.hc.platform.exportDiagnostics?.().catch(() => undefined)
    if (file) setSaved(file)
  }
  return (
    <Row label={t('Tanılama dosyası')} hint={saved ? t('Kaydedildi: {file}', { file: saved }) : t('Bir sorun bildirirken ekle. Hesap bilgisi ve şifre içermez.')}>
      <button className="ghost" data-nav onClick={() => void save()}>{t('Kaydet')}</button>
    </Row>
  )
}

// Other accounts of one service, kept on the side: switch to one, add one, forget one.
function OtherAccounts({ service, signedIn, currentName }: { service: 'ps' | 'xbox'; signedIn: boolean; currentName?: string }) {
  const api = window.hc[service].accounts
  const [saved, setSaved] = useState<SavedAccounts>()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    void api?.list().then((list) => {
      setSaved(list)
      setName(list.current)
    })
  }, [api, signedIn, currentName])
  if (!api || !saved) return null
  const ps = service === 'ps'
  const label = name.trim() || currentName || (ps ? 'PlayStation' : 'Xbox')
  const act = async (work: () => Promise<unknown>) => {
    setBusy(true)
    await work().catch(() => {})
    setSaved(await api.list())
    setBusy(false)
  }
  return (
    <>
      {ps && signedIn && (
        <Row label={t('Bu hesabın adı')} hint={t('Hesaplar arasında geçerken görünen ad.')}>
          <input
            data-nav
            value={name}
            maxLength={40}
            placeholder="PlayStation"
            aria-label={t('Bu hesabın adı')}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => void window.hc.ps.accounts?.rename(name.trim())}
          />
        </Row>
      )}
      {saved.others.map((a) => (
        <Row key={a.id} label={a.label} hint={t('Kayıtlı diğer hesap')}>
          <button className="ghost" data-nav disabled={busy} onClick={() => void act(() => api.switch(a.id, label))}>{t('Bu hesaba geç')}</button>
          <button className="ghost danger" data-nav disabled={busy} onClick={() => void act(() => api.forget(a.id))}>{t('Kaldır')}</button>
        </Row>
      ))}
      {signedIn && (
        <Row label={t('Başka hesap ekle')} hint={t('Bu hesap çıkış yapmadan kenara alınır; tek dokunuşla geri dönülür.')}>
          <button className="ghost" data-nav disabled={busy} onClick={() => void act(() => api.add(label))}>{t('Ekle')}</button>
        </Row>
      )}
    </>
  )
}

function Accounts({ onAbout }: { onAbout(): void }) {
  const [xbox, setXbox] = useState<XboxStatus>()
  const [ps, setPs] = useState<PsStatus>()
  useEffect(() => {
    void window.hc.xbox.status().then(setXbox)
    void window.hc.ps.status().then(setPs)
    const offXbox = window.hc.xbox.onStatus(setXbox)
    const offPs = window.hc.ps.onStatus(setPs)
    return () => {
      offXbox()
      offPs()
    }
  }, [])
  return (
    <>
      <Row label={t('PlayStation')} hint={ps?.state === 'signedIn' ? t('Bağlı') : t('Bağlı değil')}>
        {ps?.state === 'signedIn' && <button className="ghost" data-nav onClick={() => void window.hc.ps.signOut()}>{t('Çıkış yap')}</button>}
      </Row>
      <OtherAccounts service="ps" signedIn={ps?.state === 'signedIn'} />
      <Row label={t('Xbox')} hint={xbox?.state === 'signedIn' ? xbox.gamertag ?? t('Bağlı') : t('Bağlı değil')}>
        {xbox?.state === 'signedIn' && <button className="ghost" data-nav onClick={() => void window.hc.xbox.signOut()}>{t('Çıkış yap')}</button>}
      </Row>
      <OtherAccounts service="xbox" signedIn={xbox?.state === 'signedIn'} currentName={xbox?.gamertag} />
      <Row label={t('Hakkında')} hint={t('Sürüm, lisanslar ve yasal bildirimler')}><button className="ghost" data-nav onClick={onAbout}>{t('Aç')}</button></Row>
      <Row label={t('Varsayılanlara dön')} hint={t('Hesaplarına dokunmaz.')}><button className="ghost" data-nav onClick={() => void resetSettings()}>{t('Sıfırla')}</button></Row>
      {window.hc.platform.exportDiagnostics && <Diagnostics />}
    </>
  )
}

function datacenterOptions(list: PsDatacenter[]): [string, string][] {
  return [['Auto', t('Otomatik (en hızlısı)')], ...list.map((d): [string, string] => [d.name, d.rttMs ? `${d.name} · ${d.rttMs} ms` : d.name])]
}

export function SettingsPage({ active, onAbout }: { active: boolean; onAbout(): void }) {
  const [section, setSection] = useState<Section>('general')
  const settings = useSettings()
  const [servers, setServers] = useState<string[]>([])
  const [datacenters, setDatacenters] = useState<{ cloud: PsDatacenter[]; now: PsDatacenter[] }>({ cloud: [], now: [] })
  const [outputs, setOutputs] = useState<[string, string][]>([])

  useEffect(() => {
    void window.hc.xbox.status().then((s) => setServers(s.servers ?? []))
    return window.hc.xbox.onStatus((s) => setServers(s.servers ?? []))
  }, [])

  useEffect(() => {
    if (!active) return
    void Promise.all([window.hc.ps.datacenters('pscloud'), window.hc.ps.datacenters('psnow')]).then(([cloud, now]) => setDatacenters({ cloud, now }))
    // Phones route sound themselves, and some of their web views have no mediaDevices.
    if (MOBILE || !navigator.mediaDevices?.enumerateDevices) return
    void navigator.mediaDevices.enumerateDevices().then((devices) =>
      setOutputs(devices.filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'default' && d.deviceId !== 'communications').map((d, i) => [d.deviceId, d.label || t('Hoparlör {n}', { n: i + 1 })])),
    )
  }, [active])

  const dcHint = (list: PsDatacenter[]) => (list.length ? undefined : t('Sony listeyi ilk akışta verir, o zamana kadar otomatik seçilir.'))

  return (
    <div className="settings">
      <nav className="settings-nav" aria-label={t('Ayar bölümleri')}>
        {VISIBLE_SECTIONS.map(([id, label]) => <button key={id} data-nav aria-current={section === id} onClick={() => setSection(id)}>{t(label)}</button>)}
      </nav>

      <div className="settings-body">
        {section === 'general' && (
          <section>
            <h2>{t('Genel')}</h2>
            <AutoTune />
            <Choice field="language" label={t('Dil')} options={[['', t('Sistem diline göre')], ...INTERFACE_LANGUAGES.map((l): [LanguageSetting, string] => [l, LANGUAGE_NAMES[l]])]} />
            <Slider field="fontSize" label={t('Yazı boyutu')} min={12} max={20} step={1} unit=" px" />
            <Choice field="livingRoom" label={t('Oturma odası görünümü')} hint={t("Uzaktan, kolla kullanmak için her şey daha büyük ve odak daha belirgin. Otomatik: TV'de ve Steam Deck oyun modunda açılır.")} options={[['auto', t('Otomatik')], ['on', t('Açık')], ['off', t('Kapalı')]]} />
            <Choice field="motion" label={t('Animasyonlar')} hint={WINDOWS ? t("Windows'ta animasyon efektleri kapalı olsa da uygulamadakiler çalışır; istersen Windows'a uydurabilirsin.") : t('Sistemde hareketi azaltma açık olsa da uygulamadakiler çalışır; istersen sisteme uydurabilirsin.')} options={[['on', t('Açık')], ['system', WINDOWS ? t("Windows'a göre") : t('Sisteme göre')], ['off', t('Kapalı')]]} />
            {!MOBILE && (
              <>
                <Toggle field="startFullscreen" label={t('Tam ekran başlat')} hint={t('Uygulama açılırken tam ekrana geçer.')} />
                <Toggle field="fullscreenOnStream" label={t('Akışta tam ekran')} />
                <Toggle field="doubleClickFullscreen" label={t('Çift tıkla tam ekran')} />
                <Toggle field="hideCursor" label={t('İmleci gizle')} hint={t('Akışta fare hareketsiz kalınca.')} />
              </>
            )}
            <Toggle field="showGameImage" label={t('Yüklenirken oyun görselini göster')} />
            {!MOBILE && (
              <>
                <Toggle field="backgroundKeepalive" label={t('Arka planda canlı tut')} hint={t('Pencere arkadayken de akış yavaşlatılmaz.')} />
                <Toggle field="useVulkan" label={t('Vulkan')} hint={t('Sorun yaşarsan kapat. Uygulama yeniden başlayınca geçerli olur.')} />
                <Toggle field="launchAtLogin" label={WINDOWS ? t('Windows açılışında başlat') : t('Oturum açılınca başlat')} hint={t("Tam ekran başlatma ile birlikte, bilgisayarı kolla açıp doğrudan oyunlara geçebilirsin.")} />
                <Toggle field="betaUpdates" label={t('Beta sürümleri al')} hint={t('Yeni sürümleri herkesten önce alırsın; arada hata çıkabilir. Kapatınca bir sonraki kararlı sürüme kadar beta sürümde kalırsın.')} />
                {WINDOWS && <Toggle field="highPerformanceGpu" label={t('Güçlü ekran kartını kullan')} hint={t('İki ekran kartlı dizüstülerde akış güçlü karttan geçer. Windows grafik ayarlarında bu uygulama için kendi seçimin varsa ona dokunulmaz. Uygulama yeniden açılınca geçerli olur.')} />}
                <Toggle field="ignoreGpuBlocklist" label={t('Ekran kartı kara listesini yok say')} hint={t("Chromium'un sorunlu saydığı sürücülerde de donanım hızlandırmayı zorlar. Çökme yaşarsan kapat. Uygulama yeniden başlayınca geçerli olur.")} />
              </>
            )}
            <h3>{t('İstatistikler')}</h3>
            <Toggle field="showStats" label={t('İstatistikleri göster')} hint={t('Akışta F3 ile de açılıp kapanır.')} />
            <Toggle field="statsVertical" label={t('Dikey düzen')} />
          </section>
        )}

        {section === 'picture' && (
          <section>
            <h2>{t('Görüntü')}</h2>
            <Choice field="videoFormat" label={t('Görüntü biçimi')} options={[['', t('En boy oranını koru')], ['Stretch', t('Esnet')], ['Zoom', t('Yakınlaştır')], ['16:10', t('16:10')], ['18:9', t('18:9')], ['21:9', t('21:9')], ['4:3', t('4:3')]]} />
            <Slider field="brightness" label={t('Parlaklık')} min={50} max={150} step={1} unit="%" />
            <Slider field="contrast" label={t('Kontrast')} min={50} max={150} step={1} unit="%" />
            <Slider field="saturation" label={t('Doygunluk')} min={0} max={200} step={1} unit="%" />
            {settings.upscaler === 'system' && <small className="setting-note">{t('Parlaklık, kontrast ve doygunluk %100 dışındayken görüntü uygulamanın katmanından geçer; ekran kartı büyütmesi o zaman çalışmayabilir.')}</small>}
            <Choice field="videoDecoder" label={t('PlayStation video çözücü')} options={[['prefer-hardware', t('Donanım')], ['prefer-software', t('Yazılım')], ['no-preference', t('Otomatik')]]} />
            <Choice field="colorAssist" label={t('Renk körlüğü düzeltmesi')} hint={t('Ayırt edilemeyen renk farklarını görülebilen renklere taşır. Görüntüyü ayrı bir katmandan geçirir.')} options={[['off', t('Kapalı')], ['protan', t('Protanopi (kırmızı)')], ['deutan', t('Döteranopi (yeşil)')], ['tritan', t('Tritanopi (mavi)')]]} />
            <Choice field="upscaler" label={t('Büyütme')} hint={t('Ekran kartı: NVIDIA RTX Video ve Intel VSR gibi sürücü büyütmeleri, açıksa görüntüye uygulanır ve görüntü ekrana en kısa yoldan gider. Uygulama: FSR, keskinlik ve bant giderme.')} options={[['shader', t('Uygulama (FSR)')], ['system', t('Ekran kartı (RTX Video / VSR)')]]} />
            {window.hc.platform.discord && <Toggle field="discordPresence" label={t("Discord'da oynadığını göster")} hint={t("Akış sırasında Discord'daki durumuna oyunun adı yazılır.")} />}
            {!MOBILE && <Toggle field="replayBuffer" label={t('An kaydı')} hint={t('Akışın son saniyelerini ekran kartıyla kodlayıp bellekte tutar; F10 ya da akış menüsü bunları Videolar > Hargan Cast klasörüne MP4 olarak kaydeder. Ekran görüntüsü (F12) her zaman açıktır.')} />}
            {!MOBILE && settings.replayBuffer && <Choice field="replaySeconds" label={t('Kayıt uzunluğu')} options={[[15, t('{n} saniye', { n: 15 })], [30, t('{n} saniye', { n: 30 })], [60, t('1 dakika')], [120, t('2 dakika')]]} />}
            {WINDOWS && <Toggle field="matchRefreshRate" label={t('Ekran yenileme hızını akışa uydur')} hint={t("Akış sırasında ekranı 60'ın katı bir hıza geçirir (örneğin 144 Hz yerine 120 Hz); her kare ekranda eşit süre kalır, takılma hissi kaybolur. Akış bitince eski hıza döner. G-Sync veya FreeSync açıksa gerekmez.")} />}
            <Choice field="framePacing" label={t('Kare zamanlaması')} hint={t('Akıcı: kareler ekranın yenilenmesine hizalanır, ağdaki dalgalanma takılma olarak görünmez; bir iki kare gecikme ekler.')} options={[['latency', t('En düşük gecikme')], ['smooth', t('En akıcı görüntü')]]} />
          </section>
        )}

        {section === 'sound' && (
          <section>
            <h2>{t('Ses')}</h2>
            <Toggle field="uiSounds" label={t('Arayüz sesleri')} hint={t('Menüde gezinirken ve seçim yaparken kısa sesler çalar.')} />
            {!MOBILE && <Choice field="audioOutputDevice" label={t('Çıkış aygıtı')} options={[['', WINDOWS ? t('Windows varsayılanı') : t('Sistem varsayılanı')], ...outputs]} />}
            <Slider field="audioVolume" label={t('Akış sesi')} min={0} max={100} step={1} unit="%" />
            <Slider field="psAudioBufferMs" label={t('PlayStation ses tamponu')} hint={t('Düşük değer daha az gecikme, yüksek değer daha az cızırtı demektir.')} min={10} max={100} step={5} unit=" ms" />
            <Toggle field="xboxAudioRumble" label={t('Xbox sesten titreşim')} hint={t('Oyun sesinin bas kısmını kola titreşim olarak verir.')} />
            <Slider field="xboxAudioRumbleThreshold" label={t('Sesten titreşim eşiği')} min={0.01} max={0.5} step={0.01} unit="" />
          </section>
        )}

        {section === 'touch' && (
          <section>
            <h2>{t('Dokunmatik kontroller')}</h2>
            <Choice field="touchControls" label={t('Ekran kontrolleri')} hint={t('Otomatik: bir kol kullanmaya başlayınca kendiliğinden gizlenir.')} options={[['auto', t('Otomatik')], ['on', t('Her zaman göster')], ['off', t('Kapalı')]]} />
            <Slider field="touchOpacity" label={t('Görünürlük')} min={15} max={100} step={5} unit="%" />
            <TouchLayoutRow />
            <Slider field="touchSize" label={t('Boyut')} min={70} max={140} step={5} unit="%" />
            <Toggle field="touchVibrate" label={t('Dokununca titret')} hint={t("Düğmeye basınca telefon kısaca titrer. iPhone'da bu özellik yok.")} />
            <small className="setting-note">{t('Çubuklar parmağın değdiği yerde belirir. Çubuğa hızlıca iki kez dokunup basılı tutmak L3/R3 düğmesine basar.')}</small>
          </section>
        )}

        {section === 'playstation' && (
          <section data-theme="playstation">
            <h2>{t('PlayStation')}</h2>
            <Toggle field="psPremium" label={t('PS Plus Premium aboneliğim var')} hint={t("Açıkken katalogdaki akış oyunları Sahip olduklarım'a dahil olur. Sony aboneliği yalnızca akış başlarken bildirir.")} />
            <h3>{t('PS5 oyunları')}</h3>
            <Choice field="psCloudResolution" label={t('Çözünürlük')} options={RESOLUTIONS} />
            <Choice field="psCloudBitrate" label={t('Bit hızı')} hint={psBitrateHint()} options={psBitrates()} />
            <Toggle field="psCloudHdr" label={t('HDR (deneysel)')} hint={WINDOWS ? t("Windows'ta HDR açıkken Sony'den HDR ister. Sony bu oyun ya da hesap için kabul etmezse akış SDR olarak başlar; açılış birkaç saniye uzayabilir.") : t("Ekran HDR gösterirken Sony'den HDR ister. Sony bu oyun ya da hesap için kabul etmezse akış SDR olarak başlar; açılış birkaç saniye uzayabilir.")} />
            <Choice field="psCloudDatacenter" label={t('Veri merkezi')} hint={dcHint(datacenters.cloud)} options={datacenterOptions(datacenters.cloud)} />
            <h3>{t('PS3 ve PS4 oyunları')}</h3>
            <Choice field="psNowResolution" label={t('Çözünürlük')} options={RESOLUTIONS} />
            <Choice field="psNowBitrate" label={t('Bit hızı')} hint={psBitrateHint()} options={psBitrates()} />
            <Choice field="psNowDatacenter" label={t('Veri merkezi')} hint={dcHint(datacenters.now)} options={datacenterOptions(datacenters.now)} />
            {/* Phones play their own consoles too, so they get the same choices; the microphone is the desktop core's alone. */}
            <h3>{t('Kendi konsolun')}</h3>
            <Choice field="psRemoteResolution" label={t('Çözünürlük')} hint={t('Konsollar en fazla 1080p gönderir. PS4 en fazla 720p, PS4 Pro ve PS5 1080p. Bağlantı zayıfsa 540p ya da 360p seç.')} options={remoteResolutions()} />
            <Choice field="psRemoteBitrate" label={t('Bit hızı')} hint={WINDOWS ? t('Otomatik, çözünürlüğe ve bağlantıya göre seçer: 1080p için kabloda 30, Wi-Fi’da 15 Mb/sn.') : t('Otomatik, çözünürlüğe göre seçer: 1080p için 15, 720p için 10, 540p için 6, 360p için 2 Mb/sn.')} options={psBitrates()} />
            <Choice field="psRemoteFps" label={t('Kare hızı')} options={remoteFrameRates()} />
            {!MOBILE && <Toggle field="psMicrophone" label={t('Mikrofon')} hint={t('Kendi konsolundan oynarken sesli sohbet için mikrofonun konsola gider. İlk akışta mikrofon izni istenir; akış menüsünden susturulabilir.')} />}
            <Toggle field="psHdr" label={t('HDR')} hint={WINDOWS ? t("PS5'te, Windows'ta HDR açıkken ve ekran kartı HEVC 10 bit çözebiliyorsa çalışır. HDR akışı ekran kartının video yolundan gösterilir. Konsol reddederse akış HDR'siz açılır ve bu konsolda bir daha istenmez.") : t("PS5'te, ekran HDR gösterirken ve cihaz HEVC 10 bit çözebiliyorsa çalışır. Konsol reddederse akış HDR'siz açılır ve bu konsolda bir daha istenmez.")} />
            <small className="setting-note">{t('Her konsolun kendi ayarları, Konsolların bölümündeki kartında.')}</small>
            <h3>{t('Akış')}</h3>
            {window.hc.ps.nativeVideo && (
              <>
                <Toggle field="psNativeVideo" label={t('Doğrudan görüntü')} hint={t('Görüntüyü telefonun kendi kod çözücüsü doğrudan ekrana çizer; gecikme ve pil tüketimi düşer. Uygulamanın görüntü süzgeçleri bu yolda çalışmaz. Sonraki akışta geçerli olur.')} />
                <NativeVideoTest />
              </>
            )}
            <Choice field="psCodec" label={t('Kodek')} hint={t('Otomatik, ekran kartının desteğine göre seçer.')} options={[['auto', t('Otomatik')], ['h265', t('H.265')], ['h264', t('H.264')]]} />
            {settings.upscaler === 'shader' || !videoSurfaceSupported ? (<>
            <Toggle field="psFsr" label={t('Büyütme ve keskinleştirme')} hint={fsrHint()} />
            {settings.psFsr && <Choice field="psScaler" label={t('Büyütme yöntemi')} hint={scalerHint()} options={scalers()} />}
            {settings.psFsr && <Slider field="psFsrSharpness" label={t('Keskinlik')} hint={t('0 kapalı, 10 en keskin.')} min={0} max={10} step={1} unit="" />}
            <Toggle field="psDenoise" label={t('Sıkıştırma izlerini azalt')} hint={denoiseHint()} />
            <Toggle field="psDeband" label={t('Bant giderme')} hint={debandHint()} />
            </>) : <small className="setting-note">{t('Uygulamanın görüntü süzgeçleri, Görüntü > Büyütme "Uygulama" iken çalışır.')}</small>}
            <Choice field="psGameLanguage" label={t('Oyun dili')} hint={t('Yalnızca o dili sunan veri merkezlerinde geçerlidir.')} options={[['', t('Hesaba göre')], ...LANGUAGES]} />
            <Slider field="psPacketLossMax" label={t('Paket kaybı sınırı')} hint={t('Aşılınca akış kalitesi düşürülür.')} min={1} max={30} step={1} unit="%" />
            <h3>{t('Giriş')}</h3>
            <Toggle field="psKeyboard" label={t('Klavye girişi')} />
            <Slider field="psDeadZone" label={t('Çubuk ölü bölgesi')} hint={t('DualSense dışındaki kollar için.')} min={0} max={30} step={1} unit="%" />
            {WINDOWS && <EdgeBackButtons />}
            <Toggle field="psButtonsByPosition" label={t('Düğmeleri konuma göre eşle')} hint={t("Nintendo düzenli kollarda A/B ve X/Y'yi değiştirir.")} />
            <Toggle field="psOptionsShareForPs" label={t('Options + Share ile PS düğmesi')} hint={t('İkisine 2 saniye basılı tutunca PS düğmesi gönderilir.')} />
            {MOBILE && (
              <>
                <Toggle field="psVibration" label={t('Titreşim')} />
                <Toggle field="psTriggers" label={t('Uyarlanabilir tetikler')} hint={t("iPhone ve iPad'de DualSense ile çalışır; Android uygulamalara tetiklere erişim vermiyor.")} />
              </>
            )}
          </section>
        )}

        {section === 'dualsense' && (
          <section data-theme="playstation">
            <h2>{t('DualSense')}</h2>
            {WINDOWS && <Toggle field="psNativeDualSense" label={t('Doğrudan bağlantı')} hint={t('Jiroskop, dokunmatik yüzey ve uyarlanabilir tetikler için gerekir. Sonraki akışta geçerli olur.')} />}
            <Toggle field="psTriggers" label={t('Uyarlanabilir tetikler')} />
            {WINDOWS && <Slider field="psHapticStrength" label={t('Dokunsal geri bildirim gücü')} hint={t('0, kapalı demektir.')} min={0} max={100} step={5} unit="%" />}
            {WINDOWS && <Toggle field="psBtHaptics" label={t('Bluetooth’ta gerçek dokunsal geri bildirim (deneysel)')} hint={t('Kol Bluetooth ile bağlıyken oyunun dokunsal efektlerini titreşime çevirmek yerine kola olduğu gibi gönderir. Kol kabul etmezse akış kendiliğinden titreşime döner. USB’de etkisi yok; orada zaten tam çalışır.')} />}
            {WINDOWS && <HapticTest />}
            <Toggle field="dualSenseSpeaker" label={t('Tüm oyun sesini koldan çal')} hint={t('Ses çıkışı DualSense ise akışın bütün sesi kolun hoparlörüne gider. Oyunların kola özel efektlerini ayırmaz.')} />
            <SpeakerTest />
            <Toggle field="psVibration" label={t('Titreşim')} />
          </section>
        )}

        {section === 'xbox' && (
          <section data-theme="xbox">
            <h2>{t('Xbox')}</h2>
            <h3>{t('Görüntü')}</h3>
            <Choice field="xboxResolution" label={t('Çözünürlük')} hint={t("Üst sınırı Microsoft belirler: Ultimate hesapta 720p dışındaki seçenekler 1440p'ye çıkabilir.")} options={[[720, t('720p')], [1080, t('Yüksek')], [1081, t('En yüksek')]]} />
            <Choice field="xboxBitrate" label={t('Bit hızı sınırı')} hint={t("Yalnızca düşürür: yavaş bağlantıda takılmayı azaltır. Kaliteyi Microsoft'un verdiğinin üstüne çıkarmaz.")} options={xboxBitrates()} />
            <Choice field="xboxCodec" label={t('Kodek')} hint={t('Microsoft yalnızca H.264 gönderiyor; en iyi görüntüyü Main profili verir.')} options={[['high', t('En iyi (H.264 Main)')], ['main', t('Orta (H.264 Constrained Baseline)')], ['baseline', t('Düşük (H.264 Baseline)')]]} />
            {settings.upscaler === 'shader' ? (<>
            <Toggle field="xboxFsr" label={t('Büyütme ve keskinleştirme')} hint={`${fsrHint()} ${t('Kapalıyken görüntü, ekran kartının kendi video yolundan geçer.')}`} />
            {settings.xboxFsr && <Choice field="xboxScaler" label={t('Büyütme yöntemi')} hint={scalerHint()} options={scalers()} />}
            {settings.xboxFsr && <Slider field="xboxFsrSharpness" label={t('Keskinlik')} hint={t('0 kapalı, 10 en keskin.')} min={0} max={10} step={1} unit="" />}
            <Toggle field="xboxDenoise" label={t('Sıkıştırma izlerini azalt')} hint={`${denoiseHint()} ${t('Görüntüyü ayrı bir katmandan geçirir.')}`} />
            <Toggle field="xboxDeband" label={t('Bant giderme')} hint={`${debandHint()} ${t('FSR gibi görüntüyü ayrı bir katmandan geçirir; tepkiye bir kare kadar gecikme ekleyebilir.')}`} />
            </>) : <small className="setting-note">{t('Uygulamanın görüntü süzgeçleri, Görüntü > Büyütme "Uygulama" iken çalışır.')}</small>}
            <Choice field="xboxGameLanguage" label={t('Oyun dili')} options={[['', t('Varsayılan')], ...LANGUAGES]} />
            <h3>{t('Bağlantı')}</h3>
            {/* Not offered on phones; see src/mobile/settings.ts. */}
            {!MOBILE && <XboxRegion />}
            <Choice field="xboxSignalServer" label={t('Sinyal sunucusu')} hint={servers.length ? t('Bağlanamıyorsan farklı bir sunucu dene.') : t('Microsoft listeyi bulut erişimi verince gönderir, şu an boş.')} options={[['', t('Otomatik')], ...servers.map((s): [string, string] => [s, s])]} />
            <Toggle field="xboxIpv6" label={t("IPv6'yı tercih et")} />
            <h3>{t('TURN sunucusu')}</h3>
            <Text field="xboxTurnUrl" label={t('Adres')} hint={t('Doğrudan bağlantı kurulamıyorsa kendi TURN sunucunu kullan.')} placeholder={t('turn:adres:3478')} />
            <Text field="xboxTurnUsername" label={t('Kullanıcı adı')} />
            <Text field="xboxTurnCredential" label={t('Parola')} secret />
          </section>
        )}

        {section === 'history' && (
          <section>
            <h2>{t('Akış geçmişi')}</h2>
            <StreamHistory />
          </section>
        )}

        {section === 'layout' && (
          <section>
            <h2>{t('Kol düzeni')}</h2>
            <small className="setting-note">{t('PlayStation ve Xbox akışlarında, bütün kollarda geçerlidir. Bir oyuna ayrı düzen, oyunun sayfasındaki özel ayarlardan verilir.')}</small>
            <LayoutEditor value={settings} onChange={(patch) => void updateSettings(patch)} />
          </section>
        )}

        {section === 'xboxInput' && (
          <section data-theme="xbox">
            <h2>{t('Xbox kol ve giriş')}</h2>
            <Choice field="xboxGamepadIndex" label={t('Kol seçimi')} options={[[-1, t('Otomatik')], [0, t('1. kol')], [1, t('2. kol')], [2, t('3. kol')], [3, t('4. kol')]]} />
            <Toggle field="xboxGamepadMix" label={t('Kolları birleştir')} hint={t('Tüm bağlı kollar tek kol gibi davranır.')} />
            <Toggle field="xboxCoop" label={t('Co-op')} hint={t('Bağlı kolları ayrı oyuncular olarak gönderir.')} />
            <Choice field="xboxPollingRate" label={t('Yoklama hızı')} hint={t('Kol girdisinin sunucuya gönderilme sıklığı.')} options={POLL_RATES} />
            <Slider field="xboxDeadZone" label={t('Çubuk ölü bölgesi')} min={0} max={90} step={1} unit="%" />
            <Toggle field="xboxVibration" label={t('Titreşim')} />
            <Choice field="xboxTriggerRumble" label={t('Tetik titreşimi')} options={[['', t('Kapalı')], ['all', t('İki tetik')], ['left', t('Sol tetik')], ['right', t('Sağ tetik')]]} />
            <Toggle field="xboxSwapTriggerRumble" label={t('Tetik titreşimini değiştir')} />
            <h3>{t('Fare ve klavye')}</h3>
            {!MOBILE && (
              <>
                {window.hc.platform.dualSenseTriggers && <Toggle field="xboxDualSenseTriggers" label={t('DualSense tetiklerinde Xbox tetik titreşimi')} hint={t("Xbox oyunlarının tetik titreşimi DualSense'in tetiklerinde hissedilir. Kol USB ya da Bluetooth ile bağlı olmalı.")} />}
                <Choice field="xboxGyro" label={t('DualSense jiroskopla nişan')} hint={t('Kolu çevirmek sağ çubuğu hareket ettirir. "Nişan alırken" yalnızca LT basılıyken çalışır. Kol USB ya da Bluetooth ile bağlı olmalı.')} options={[['off', t('Kapalı')], ['aim', t('Nişan alırken (LT)')], ['always', t('Her zaman')]]} />
                {settings.xboxGyro !== 'off' && (
                  <>
                    <Slider field="xboxGyroSensitivity" label={t('Jiroskop hassasiyeti')} min={0.2} max={4} step={0.1} unit="" />
                    <Toggle field="xboxGyroInvertX" label={t('Jiroskop yatayını ters çevir')} />
                    <Toggle field="xboxGyroInvertY" label={t('Jiroskop dikeyini ters çevir')} />
                  </>
                )}
              </>
            )}
            <Toggle field="xboxMouseKeyboard" label={t('Yerel fare ve klavye')} hint={t('Yalnızca destekleyen oyunlarda çalışır.')} />
            <Slider field="xboxMouseSensitivity" label={t('Fare hassasiyeti')} min={0.1} max={5} step={0.1} unit="" />
          </section>
        )}

        {section === 'network' && (
          <section>
            <h2>{t('Ağ')}</h2>
            <NetworkTest />
            <QuietWifi />
            <NatTest />
          </section>
        )}

        {section === 'accounts' && (
          <section>
            <h2>{t('Hesaplar ve uygulama')}</h2>
            <Accounts onAbout={onAbout} />
          </section>
        )}
      </div>
    </div>
  )
}
