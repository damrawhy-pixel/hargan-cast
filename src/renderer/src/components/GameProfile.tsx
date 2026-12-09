import { PROFILE_FIELDS, settingsFor, type AppSettings, type GameProfile as Profile } from '../../../shared/settings'
import { t } from '../../../shared/i18n'
import type { HubItem } from '../lib/items'
import { updateSettings, useSettings } from '../lib/useSettings'
import { videoSurfaceSupported } from '../lib/videoSurface'
import { LayoutEditor, type LayoutValue } from './LayoutEditor'
import type { PsConsole } from '../../../shared/types'
import { RESOLUTIONS, psBitrates, remoteFrameRates, remoteResolutions, scalers, videoFormats, xboxBitrates, xboxResolutions } from './SettingsPage'

type Field = (typeof PROFILE_FIELDS)[number]

// One select per setting; the first choice leaves it to the general setting.
function ProfileChoice<K extends Field>({ field, label, options, profile, onChange }: {
  field: K
  label: string
  options: [AppSettings[K], string][]
  profile: Profile
  onChange(field: K, value: AppSettings[K] | undefined): void
}) {
  const value = profile[field]
  return (
    <label className="profile-row">
      <span>{label}</span>
      <select
        data-nav
        aria-label={label}
        value={value === undefined ? '' : `v:${String(value)}`}
        onChange={(e) => {
          const picked = options.find(([v]) => `v:${String(v)}` === e.target.value)
          onChange(field, picked?.[0])
        }}
      >
        <option value="">{t('Genel ayar')}</option>
        {options.map(([v, text]) => <option key={String(v)} value={`v:${String(v)}`}>{text}</option>)}
      </select>
    </label>
  )
}

const ON_OFF = (): [boolean, string][] => [[true, t('Açık')], [false, t('Kapalı')]]
const SHARPNESS: [number, string][] = Array.from({ length: 11 }, (_, n) => [n, String(n)])

/** Picture settings for this one game, or for Remote Play from this one console, on top of the general ones. */
export function GameProfile({ item, console: target }: { item?: HubItem; console?: PsConsole }) {
  const settings = useSettings()
  // Remote Play reads a console's own settings under this key (PsStream, consoles.ts).
  const key = item ? item.key : `console:${target!.id}`
  const profile: Profile = settings.gameProfiles[key] ?? {}
  const custom = Object.keys(profile).length

  const save = (next: Profile) => {
    const all = { ...settings.gameProfiles }
    if (Object.keys(next).length) all[key] = next
    else delete all[key]
    void updateSettings({ gameProfiles: all })
  }
  const change = <K extends Field>(field: K, value: AppSettings[K] | undefined) => {
    const next: Profile = { ...profile }
    if (value === undefined) delete next[field]
    else next[field] = value
    save(next)
  }
  const row = { profile, onChange: change }

  // The controller layout goes as one piece: own layout or the general one.
  const ownLayout = profile.buttonMap !== undefined || profile.swapSticks !== undefined || profile.invertY !== undefined
  const layout: LayoutValue = {
    buttonMap: profile.buttonMap ?? settings.buttonMap,
    swapSticks: profile.swapSticks ?? settings.swapSticks,
    invertY: profile.invertY ?? settings.invertY,
  }
  const toggleLayout = () => {
    const next: Profile = { ...profile }
    if (ownLayout) {
      delete next.buttonMap
      delete next.swapSticks
      delete next.invertY
    } else Object.assign(next, layout)
    save(next)
  }

  const ps = item?.ps
  // The app's shaders only run when it does the scaling itself.
  // (PlayStation falls back to them where the browser cannot feed a <video>.)
  const shaders = settingsFor(settings, key).upscaler === 'shader' || ((Boolean(ps) || Boolean(target)) && !videoSurfaceSupported)
  const cloud = ps?.streamServiceType === 'pscloud'
  return (
    <details className="profile">
      <summary data-nav>
        {target ? t('Bu konsola özel ayarlar') : t('Bu oyuna özel ayarlar')}
        {custom > 0 && <small>{t('{n} ayar değiştirildi', { n: custom })}</small>}
      </summary>
      <div className="profile-body">
        {target || ps ? (
          <>
            {target ? (
              <>
                <ProfileChoice field="psRemoteResolution" label={t('Çözünürlük')} options={remoteResolutions()} {...row} />
                <ProfileChoice field="psRemoteBitrate" label={t('Bit hızı')} options={psBitrates()} {...row} />
                <ProfileChoice field="psRemoteFps" label={t('Kare hızı')} options={remoteFrameRates()} {...row} />
                {target.ps5 && <ProfileChoice field="psHdr" label={t('HDR')} options={ON_OFF()} {...row} />}
              </>
            ) : (
              <>
                <ProfileChoice field={cloud ? 'psCloudResolution' : 'psNowResolution'} label={t('Çözünürlük')} options={RESOLUTIONS} {...row} />
                <ProfileChoice field={cloud ? 'psCloudBitrate' : 'psNowBitrate'} label={t('Bit hızı')} options={psBitrates()} {...row} />
              </>
            )}
            {shaders && <ProfileChoice field="psFsr" label={t('Büyütme ve keskinleştirme')} options={ON_OFF()} {...row} />}
            {shaders && <ProfileChoice field="psScaler" label={t('Büyütme yöntemi')} options={scalers()} {...row} />}
            {shaders && <ProfileChoice field="psFsrSharpness" label={t('Keskinlik')} options={SHARPNESS} {...row} />}
            {shaders && <ProfileChoice field="psDenoise" label={t('Sıkıştırma izlerini azalt')} options={ON_OFF()} {...row} />}
            {shaders && <ProfileChoice field="psDeband" label={t('Bant giderme')} options={ON_OFF()} {...row} />}
          </>
        ) : (
          <>
            <ProfileChoice field="xboxResolution" label={t('Çözünürlük')} options={xboxResolutions()} {...row} />
            <ProfileChoice field="xboxBitrate" label={t('Bit hızı sınırı')} options={xboxBitrates()} {...row} />
            {shaders && <ProfileChoice field="xboxFsr" label={t('Büyütme ve keskinleştirme')} options={ON_OFF()} {...row} />}
            {shaders && <ProfileChoice field="xboxScaler" label={t('Büyütme yöntemi')} options={scalers()} {...row} />}
            {shaders && <ProfileChoice field="xboxFsrSharpness" label={t('Keskinlik')} options={SHARPNESS} {...row} />}
            {shaders && <ProfileChoice field="xboxDenoise" label={t('Sıkıştırma izlerini azalt')} options={ON_OFF()} {...row} />}
            {shaders && <ProfileChoice field="xboxDeband" label={t('Bant giderme')} options={ON_OFF()} {...row} />}
          </>
        )}
        <ProfileChoice field="upscaler" label={t('Büyütme')} options={[['shader', t('Uygulama (FSR)')], ['system', t('Ekran kartı (RTX Video / VSR)')]]} {...row} />
        <ProfileChoice field="framePacing" label={t('Kare zamanlaması')} options={[['latency', t('En düşük gecikme')], ['smooth', t('En akıcı görüntü')]]} {...row} />
        <ProfileChoice field="videoFormat" label={t('Görüntü biçimi')} options={videoFormats()} {...row} />
        <div className="profile-row">
          <span>{target ? t('Bu konsola özel kol düzeni') : t('Bu oyuna özel kol düzeni')}</span>
          <button role="switch" aria-checked={ownLayout} aria-label={target ? t('Bu konsola özel kol düzeni') : t('Bu oyuna özel kol düzeni')} className="switch" data-nav onClick={toggleLayout}>
            <span />
          </button>
        </div>
        {ownLayout && <LayoutEditor value={layout} onChange={(patch) => save({ ...profile, ...layout, ...patch })} />}
        {custom > 0 && (
          <button className="ghost" data-nav onClick={() => void updateSettings({ gameProfiles: Object.fromEntries(Object.entries(settings.gameProfiles).filter(([k]) => k !== key)) })}>
            {t('Genel ayarlara dön')}
          </button>
        )}
      </div>
    </details>
  )
}
