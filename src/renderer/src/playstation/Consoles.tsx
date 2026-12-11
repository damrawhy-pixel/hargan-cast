import { useCallback, useEffect, useState } from 'react'
import type { PsConsole, PsFoundConsole } from '../../../shared/types'
import { t } from '../../../shared/i18n'
import { GameProfile } from '../components/GameProfile'

const clean = (e: Error) => e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
// After a wake the console takes a while to come up; look for it this often, this long.
const WAKE_POLL_MS = 3000
const WAKE_WAIT_MS = 45_000

const kind = (ps5: boolean) => (ps5 ? 'PS5' : 'PS4')

function stateText(found?: PsFoundConsole) {
  if (!found) return t('Ağda görünmüyor')
  if (found.state === 'ready') return found.runningApp ? t('Açık · {app}', { app: found.runningApp }) : t('Açık')
  if (found.state === 'standby') return t('Dinlenme modunda')
  return t('Durumu bilinmiyor')
}

function LinkPanel({ found, signedIn, onLinked, onCancel }: { found: PsFoundConsole; signedIn: boolean; onLinked(c: PsConsole): void; onCancel(): void }) {
  const [pin, setPin] = useState('')
  const [account, setAccount] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const link = async () => {
    setBusy(true)
    setError(undefined)
    try {
      onLinked(await window.hc.ps.consoles!.register(found, pin, account || undefined))
    } catch (e) {
      setError(clean(e as Error))
    }
    setBusy(false)
  }
  return (
    <form
      className="console-link glass"
      onSubmit={(e) => {
        e.preventDefault()
        void link()
      }}
    >
      <h3>{t('{name} ile bağla', { name: found.name || kind(found.ps5) })}</h3>
      <ol>
        <li>{found.ps5 ? t('Konsolda Ayarlar > Sistem > Uzaktan Oynatma > Cihaz Bağla seçeneğini aç.') : t('Konsolda Ayarlar > Uzaktan Oynatma Bağlantı Ayarları > Cihaz Ekle seçeneğini aç.')}</li>
        <li>{t('Ekranda görünen 8 haneli PIN’i buraya yaz.')}</li>
      </ol>
      <input inputMode="numeric" autoComplete="off" maxLength={9} value={pin} onChange={(e) => setPin(e.target.value)} placeholder="1234 5678" aria-label="PIN" data-nav autoFocus />
      {/* Without a sign-in the account id cannot be looked up, so it is asked for up front. */}
      <details open={!signedIn || undefined}>
        <summary>{t('Gelişmiş')}</summary>
        <label className="profile-row">
          <span>{t('PSN hesap kimliği (base64)')}</span>
          <input autoComplete="off" value={account} onChange={(e) => setAccount(e.target.value)} placeholder={signedIn ? t('Boş bırakılırsa girişten alınır') : t('PlayStation girişi yoksa gerekli')} data-nav />
        </label>
      </details>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="console-actions">
        <button className="primary" data-nav disabled={busy || pin.replace(/\D/g, '').length !== 8}>{busy ? t('Bağlanıyor') : t('Bağla')}</button>
        <button type="button" className="ghost" data-nav onClick={onCancel}>{t('Vazgeç')}</button>
      </div>
    </form>
  )
}

/**
 * The user's own consoles: linked ones to play, wake or remove, and the ones on
 * the network that can be linked with the PIN the console shows.
 */
export function Consoles({ onPlay, signedIn }: { onPlay(console: PsConsole): void; signedIn: boolean }) {
  const api = window.hc.ps.consoles
  const [linked, setLinked] = useState<PsConsole[]>([])
  const [found, setFound] = useState<PsFoundConsole[]>([])
  const [searching, setSearching] = useState(false)
  const [adding, setAdding] = useState(false)
  const [address, setAddress] = useState('')
  const [linking, setLinking] = useState<PsFoundConsole>()
  const [waking, setWaking] = useState<string>()
  const [error, setError] = useState<string>()

  const search = useCallback(
    async (host?: string) => {
      if (!api) return []
      setSearching(true)
      try {
        const list = await api.discover(host)
        const consoles = await api.list()
        // A broadcast stays on this network; a linked console reached through a VPN
        // (Tailscale, a router's own) is asked at its known address instead.
        if (!host)
          for (const c of consoles.filter((c) => !list.some((f) => f.hostId === c.id))) {
            const direct = await api.discover(c.address).catch(() => [])
            list.push(...direct.filter((d) => !list.some((f) => f.hostId === d.hostId)))
          }
        setFound((old) => (host ? [...old.filter((f) => !list.some((n) => n.hostId === f.hostId)), ...list] : list))
        // A linked console that turns up at a new address (DHCP moved it) follows it.
        for (const c of consoles) {
          const at = list.find((f) => f.hostId === c.id)
          if (at && at.address !== c.address) await api.moved(c.id, at.address)
        }
        setLinked(await api.list())
        return list
      } catch (e) {
        setError(clean(e as Error))
        return []
      } finally {
        setSearching(false)
      }
    },
    [api],
  )

  useEffect(() => {
    if (!api) return
    void api.list().then(setLinked)
    void search()
  }, [api, search])

  if (!api) return null

  /** Wakes the console and waits for it to come up; true once it is ready to play. */
  const wake = async (c: PsConsole) => {
    setWaking(c.id)
    setError(undefined)
    let ready = false
    try {
      await api.wake(c.id)
      const until = Date.now() + WAKE_WAIT_MS
      while (!ready && Date.now() < until) {
        await new Promise((r) => setTimeout(r, WAKE_POLL_MS))
        const list = await search()
        ready = list.find((f) => f.hostId === c.id)?.state === 'ready'
      }
      if (!ready) setError(t('Konsol uyanmadı. Dinlenme modunda internete bağlı kalma ve ağdan açılma ayarları açık mı?'))
    } catch (e) {
      setError(clean(e as Error))
    }
    setWaking(undefined)
    return ready
  }

  // As the official app: a console in rest mode is woken first, then played.
  const play = async (c: PsConsole, here?: PsFoundConsole) => {
    if (here?.state !== 'standby') return onPlay(c)
    if (await wake(c)) onPlay(c)
  }

  const forget = async (c: PsConsole) => setLinked(await api.forget(c.id))
  const unlinked = found.filter((f) => !linked.some((c) => c.id === f.hostId))

  return (
    <section className="consoles">
      <div className="shelf-head">
        <h2>{t('Konsolların')}</h2>
        <button className="ghost" data-nav disabled={searching} onClick={() => void search()}>{searching ? t('Aranıyor') : t('Ağda ara')}</button>
        <button className="ghost" data-nav onClick={() => setAdding((a) => !a)}>{t('Konsol ekle')}</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {linked.length === 0 && !adding && <p className="hint">{t('Kendi PS5 ya da PS4’ünü bağla; oyunlarını PS Plus olmadan, evdeki ağ hızında oyna.')}</p>}

      <div className="console-list">
        {linked.map((c) => {
          const here = found.find((f) => f.hostId === c.id)
          return (
            <div className="console-card glass" key={c.id}>
              <strong>{c.name}</strong>
              <small>{kind(c.ps5)} · {c.address} · {stateText(here)}</small>
              <div className="console-actions">
                {here ? (
                  <button className="primary" data-nav disabled={waking === c.id} onClick={() => void play(c, here)}>{waking === c.id ? t('Uyandırılıyor') : t('Oyna')}</button>
                ) : null}
                {/* Not on this network: PSN can still reach it, even from another house, but only with a sign-in. */}
                {signedIn && (
                  <button className={here ? 'ghost' : 'primary'} data-nav onClick={() => onPlay({ ...c, outside: true })}>{t('İnternet üzerinden oyna')}</button>
                )}
                {/* In rest mode Play wakes it; here only for a console the network does not show. */}
                {!here && (
                  <button className="ghost" data-nav disabled={waking === c.id} onClick={() => void wake(c)}>{waking === c.id ? t('Uyandırılıyor') : t('Uyandır')}</button>
                )}
                <button className="ghost danger" data-nav onClick={() => void forget(c)}>{t('Kaldır')}</button>
              </div>
              <GameProfile console={c} />
            </div>
          )
        })}
      </div>

      {adding && !linking && (
        <div className="console-add glass">
          <p>{t('Bilgisayarla aynı ağdaki konsollar:')}</p>
          {unlinked.length === 0 && <p className="hint">{searching ? t('Aranıyor') : t('Bulunamadı. Konsol açık mı ve Uzaktan Oynatma etkin mi?')}</p>}
          {unlinked.map((f) => (
            <button key={f.hostId || f.address} className="ghost" data-nav onClick={() => setLinking(f)}>
              {f.name || kind(f.ps5)} · {kind(f.ps5)} · {f.address}
            </button>
          ))}
          <form
            className="console-address"
            onSubmit={(e) => {
              e.preventDefault()
              void search(address).then((list) => {
                if (!list.length) setError(t('Bu adreste konsol yanıt vermedi.'))
              })
            }}
          >
            <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder={t('Adres, örneğin 192.168.1.20')} aria-label={t('Konsol adresi')} data-nav />
            <button className="ghost" data-nav disabled={!address.trim() || searching}>{t('Bu adreste ara')}</button>
          </form>
        </div>
      )}

      {linking && (
        <LinkPanel
          found={linking}
          signedIn={signedIn}
          onCancel={() => setLinking(undefined)}
          onLinked={(c) => {
            setLinking(undefined)
            setAdding(false)
            setLinked((old) => [...old.filter((o) => o.id !== c.id), c])
          }}
        />
      )}
    </section>
  )
}
