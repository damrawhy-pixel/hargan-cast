import { app, BrowserWindow, net, session } from 'electron'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { settingsFor, type AppSettings } from '../../shared/settings'
import type { GameInfo, NatReport, PsCatalog, PsDatacenter, PsEvent, PsGame, PsStatus, PsStreamOptions, PsStreamStarted } from '../../shared/types'
import { t } from '../../shared/i18n'
import { log, safeUrl } from '../log'
import SecureStore from '../secureStore'
import {
  catalogWarning,
  DEFAULT_CONTEXT,
  sessionExpired,
  SESSION_URL,
  SIGN_IN_PAGE_HOST,
  catalogContext,
  datacentersKey,
  extractNpsso,
  friendlyError,
  parseDatacenters,
  parseStorePage,
  signInUrl,
  storePageHasDetails,
  storePages,
  fetchCatalogAdditions,
  streamArgs,
  type CatalogContext,
} from './common'
import { HttpBridge } from './httpBridge'
import { Consoles } from './consoles'
import { onCable } from '../network'
import { AccountShelf } from '../accounts'

const PARTITION = 'persist:playstation'
const SIGN_IN_POLL_MS = 1500
const CORE_LOG_LINES = 300
const CORE_LOG_ON_EXIT = 20
// Which audio streams a console sends (a controller speaker would be a new one).
// and why Sony turned the session down for the game list.
const CORE_LOG_NOW = /audio stream type 0x|auth error; prompting re-login/
const CORE_HELLO_MS = 15_000
const CATALOG_TIMEOUT_MS = 180_000
const QUICK_TIMEOUT_MS = 20_000

interface Pending {
  resolve(value: any): void
  reject(error: Error): void
}

export default class PlayStationService {
  private vault = new SecureStore('playstation')
  private http = new HttpBridge()
  private core?: ChildProcessWithoutNullStreams
  private media?: { port: number; token: string }
  private ready?: Promise<void>
  private pending = new Map<number, Pending>()
  private nextId = 1
  private coreLog: string[] = []
  private context: CatalogContext = DEFAULT_CONTEXT
  private infoCache = new Map<string, GameInfo>()
  private signInWindow?: BrowserWindow
  private _status: PsStatus

  constructor(
    private notify: (status: PsStatus) => void,
    private push: (event: PsEvent) => void,
    private settings: () => AppSettings,
  ) {
    this._status = { state: this.npsso() ? 'signedIn' : 'signedOut' }
  }

  private npsso() {
    return this.vault.get<string>('npsso', '')
  }

  private setStatus(status: PsStatus) {
    this._status = status
    this.notify(status)
  }

  status() {
    return this._status
  }

  // --- account -------------------------------------------------------------

  signIn() {
    if (this.signInWindow) {
      this.signInWindow.focus()
      return
    }
    const partition = session.fromPartition(PARTITION)
    const win = new BrowserWindow({
      width: 520,
      height: 720,
      title: t('PlayStation hesabı'),
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: { partition: PARTITION, sandbox: true },
    })
    this.signInWindow = win
    this.setStatus({ state: 'signingIn' })

    const capture = async () => {
      const [cookie] = await partition.cookies.get({ name: 'npsso' })
      if (cookie?.value) {
        log('ps sign-in: session captured from cookie')
        this.acceptToken(cookie.value)
      }
    }
    // Once Sony has left its sign-in page the session exists even if the cookie
    // is not visible to us yet, and Sony will hand it over from this endpoint.
    const askSony = async (url: string) => {
      if (win.isDestroyed() || new URL(url).host === SIGN_IN_PAGE_HOST) return
      const response = await partition.fetch(SESSION_URL, { credentials: 'include' }).catch(() => undefined)
      log(`ps sign-in: session endpoint answered ${response?.status ?? 'nothing'}`)
      const token = response?.ok ? (await response.json().catch(() => undefined))?.npsso : undefined
      if (typeof token === 'string' && token.length > 0) this.acceptToken(token)
    }
    const onNavigate = (_e: unknown, url: string) => {
      log(`ps sign-in: ${safeUrl(url)}`)
      void capture().then(() => askSony(url).catch(() => {}))
    }
    const onCookie = (_e: unknown, cookie: Electron.Cookie, _cause: string, removed: boolean) => {
      if (cookie.name === 'npsso' && !removed) this.acceptToken(cookie.value)
    }
    partition.cookies.on('changed', onCookie)
    win.webContents.on('did-navigate', onNavigate)
    win.webContents.on('did-navigate-in-page', onNavigate)
    win.webContents.on('did-redirect-navigation', (_e, url) => onNavigate(_e, url))
    win.webContents.on('did-fail-load', (_e, code, description, url) => log(`ps sign-in failed load ${code} ${description} ${safeUrl(url)}`))
    const poll = setInterval(() => void capture(), SIGN_IN_POLL_MS)

    win.on('closed', () => {
      clearInterval(poll)
      partition.cookies.off('changed', onCookie)
      this.signInWindow = undefined
      if (this._status.state === 'signingIn') this.setStatus({ state: 'signedOut' })
    })

    win.loadURL(signInUrl(crypto.randomUUID())).catch(() => {
      this.setStatus({ state: 'signedOut', error: t('Sony giriş sayfasına ulaşılamadı. Ağ bağlantını kontrol et.') })
      win.destroy()
    })
  }

  private acceptToken(token: string) {
    this.vault.set('npsso', token)
    this.setStatus({ state: 'signedIn' })
    this.signInWindow?.destroy()
  }

  // Sony sometimes refuses embedded logins; the token page in a normal browser
  // is the documented way out. Accepts the raw value or the page's JSON.
  signInWithToken(input: string) {
    this.acceptToken(extractNpsso(input))
  }

  async signOut() {
    this.vault.clear()
    await session.fromPartition(PARTITION).clearStorageData()
    fs.rmSync(this.cacheDir(), { recursive: true, force: true })
    this.setStatus({ state: 'signedOut' })
  }

  // --- sidecar -------------------------------------------------------------

  // Windows runs the desktop core; macOS the phone apps' core behind the same contract.
  private corePath() {
    // Not hargan-ps-core.exe any more: antivirus programs that quarantined that file keep its path locked.
    const name = process.platform === 'win32' ? 'hargan-cast-core.exe' : 'hargan-cast-core'
    return app.isPackaged ? path.join(process.resourcesPath, name) : path.join(app.getAppPath(), 'native', 'bin', name)
  }

  private ensureCore() {
    if (this.ready) return this.ready
    // Antivirus programs quarantine the unsigned core now and then; say so instead of "spawn ENOENT".
    if (!fs.existsSync(this.corePath())) {
      log(`ps core: missing at ${this.corePath()}`)
      return Promise.reject(new Error(t('PlayStation çekirdeği bulunamadı. Bir antivirüs programı karantinaya almış olabilir: karantinadan geri yükleyip Hargan Cast klasörünü istisnalara ekle ya da uygulamayı yeniden kur.')))
    }
    this.ready = new Promise<void>((resolve, reject) => {
      // A crash leaves a small minidump next to the app's own (see crash_dump.c).
      const core = spawn(this.corePath(), [], {
        windowsHide: true,
        env: { ...process.env, HC_DUMP_DIR: app.getPath('crashDumps'), HC_CACHE_DIR: path.join(app.getPath('userData'), 'ps-core') },
      })
      this.core = core
      const helloTimer = setTimeout(() => {
        log('ps core: no hello in time')
        core.kill()
      }, CORE_HELLO_MS)

      core.on('error', (e) => {
        clearTimeout(helloTimer)
        if (this.core === core) this.ready = undefined
        reject(new Error(t('PlayStation çekirdeği başlatılamadı: {reason}', { reason: e.message })))
      })
      // A core that dies while a line is being written must not take the app with it.
      core.stdin.on('error', (e) => log(`ps core stdin: ${e.message}`))
      core.on('exit', (code, signal) => {
        clearTimeout(helloTimer)
        log(`ps core exited (code ${code ?? '-'}, signal ${signal ?? '-'})`)
        for (const line of this.coreLog.slice(-CORE_LOG_ON_EXIT)) log(`ps core: ${line}`)
        // Rejecting is a no-op once hello has resolved it; before that it ends the wait.
        reject(new Error(t('PlayStation çekirdeği beklenmedik şekilde kapandı')))
        if (this.core !== core) return
        this.core = undefined
        this.media = undefined
        this.ready = undefined
        const orphaned = [...this.pending.values()]
        this.pending.clear()
        orphaned.forEach((p) => p.reject(new Error(t('PlayStation çekirdeği beklenmedik şekilde kapandı'))))
      })

      readline.createInterface({ input: core.stderr }).on('line', (line) => {
        // The few lines that answer an open question go to the app's log at once.
        if (CORE_LOG_NOW.test(line)) log(`ps core: ${line}`)
        this.coreLog.push(line)
        if (this.coreLog.length > CORE_LOG_LINES) this.coreLog.shift()
      })
      readline.createInterface({ input: core.stdout, crlfDelay: Infinity }).on('line', (line) => {
        let msg: any
        try {
          msg = JSON.parse(line)
        } catch {
          // Something in the core printed to stdout; keep it with the core's own log.
          this.coreLog.push(`[stdout] ${line.slice(0, 200)}`)
          return
        }
        if (msg.ev === 'hello') {
          clearTimeout(helloTimer)
          this.media = { port: msg.port, token: msg.token }
          resolve()
        } else if (msg.ev === 'http') {
          this.http
            .perform(msg)
            .catch((e: Error) => ({ rid: msg.rid, status: 0, error: e.message }))
            .then((reply) => this.write(core, { cmd: 'httpReply', ...reply }))
        } else if (msg.ev) this.push(msg)
        else {
          const waiter = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          if (msg.ok) waiter?.resolve(msg)
          else {
            if (msg.error === 'AUTHORIZATION_FAILED') this.expire()
            waiter?.reject(new Error(friendlyError(msg.error)))
          }
        }
      })
    })
    return this.ready
  }

  private expire() {
    this.vault.delete('npsso')
    this.setStatus({ state: 'signedOut', error: sessionExpired() })
  }

  private write(core: ChildProcessWithoutNullStreams, message: Record<string, unknown>) {
    if (core.stdin.writable) core.stdin.write(`${JSON.stringify(message)}\n`)
  }

  /** Sends a command and waits for its reply; `timeoutMs` 0 waits as long as the core lives. */
  private call(cmd: string, args: Record<string, unknown>, timeoutMs = 0) {
    const core = this.core
    if (!core) return Promise.reject(new Error(t('PlayStation çekirdeği çalışmıyor. Tekrar dene.')))
    const id = this.nextId++
    return new Promise<any>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (!this.pending.delete(id)) return
              log(`ps core: ${cmd} timed out`)
              reject(new Error(t('PlayStation çekirdeği yanıt vermedi. Tekrar dene.')))
            }, timeoutMs)
          : undefined
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.write(core, { id, cmd, ...args })
    })
  }

  // --- catalog and streaming -----------------------------------------------

  private cacheDir() {
    return path.join(app.getPath('userData'), 'ps-catalog')
  }

  async catalog(force: boolean): Promise<PsCatalog> {
    await this.ensureCore()
    fs.mkdirSync(this.cacheDir(), { recursive: true })
    const { catalog } = await this.call('catalog', {
      npsso: this.npsso(),
      locale: this.vault.get('locale', app.getLocale().includes('-') ? app.getLocale() : 'en-US'),
      cacheDir: this.cacheDir(),
      force,
    }, CATALOG_TIMEOUT_MS)

    // The lib settles region and language; streaming must reuse them verbatim.
    if (catalog.settledLocale) this.vault.set('locale', catalog.settledLocale)
    this.context = catalogContext(catalog)
    const warning = catalog.warning ? catalogWarning() : ''
    // Whether a session was there at all tells a failed sign-in from one Sony refused; the token itself never goes in the log.
    if (warning) log(`ps catalog: session refused (${this.npsso() ? 'session present' : 'no session'}, native mode ${Boolean(catalog.nativeMode)})`)
    return { games: catalog.games ?? [], warning, nativeMode: catalog.nativeMode }
  }

  async stream(game: PsGame, opts: PsStreamOptions): Promise<PsStreamStarted> {
    await this.ensureCore()
    const key = datacentersKey(game.streamServiceType)
    const reply = await this.call(
      'stream',
      streamArgs(game, opts, settingsFor(this.settings(), `ps:${game.productId}`), this.context, {
        npsso: this.npsso(),
        locale: this.vault.get('locale', 'en-US'),
        attrPassed: this.vault.get('attrPassed', false),
        priorDatacenters: this.vault.get(key, '[]'),
      }),
    )
    this.vault.set('attrPassed', true)
    if (reply.datacenters) this.vault.set(key, reply.datacenters)
    const media = this.media
    if (!media) throw new Error(t('PlayStation çekirdeği beklenmedik şekilde kapandı'))
    return {
      url: `ws://127.0.0.1:${media.port}/${media.token}`,
      codec: reply.codec,
      width: reply.width,
      height: reply.height,
      rttMs: reply.rttMs || undefined,
    }
  }

  datacenters(service: 'pscloud' | 'psnow'): PsDatacenter[] {
    return parseDatacenters(this.vault.get(datacentersKey(service), '[]'))
  }

  /** What Sony lists as new to the PS Plus Game Catalog this month: page slugs. */
  async catalogAdditions(): Promise<string[]> {
    return fetchCatalogAdditions(this.context, async (url) => {
      const res = await net.fetch(url)
      return res.ok ? res.text() : undefined
    })
  }

  async info(game: PsGame): Promise<GameInfo> {
    const cached = this.infoCache.get(game.productId)
    if (cached) return cached
    const { locale, pages } = storePages(game, this.context)
    let html = ''
    for (const page of pages) {
      const res = await net.fetch(page, { headers: { 'Accept-Language': locale } }).catch(() => undefined)
      if (res?.ok) {
        html = await res.text()
        if (storePageHasDetails(html)) break
      }
    }
    const info = parseStorePage(html)
    this.infoCache.set(game.productId, info)
    return info
  }

  async testHaptics(): Promise<boolean> {
    await this.ensureCore()
    const { played } = await this.call('hapticTest', { strength: this.settings().psHapticStrength }, QUICK_TIMEOUT_MS)
    return played
  }

  async routeSpeaker(): Promise<boolean> {
    await this.ensureCore()
    const { routed } = await this.call('speakerRoute', {}, QUICK_TIMEOUT_MS)
    return routed
  }

  /** The DualSense's mute light; only while the core runs, which is whenever it holds the controller. */
  async micLed(on: boolean) {
    if (!this.core) return
    await this.call('micLed', { on }, QUICK_TIMEOUT_MS)
  }

  /** Fits the monitor's refresh rate to a stream for its duration; see display.c. */
  async matchDisplay(hwnd: string, fps: number): Promise<{ changed: boolean; from: number; to: number }> {
    await this.ensureCore()
    return this.call('display', { action: 'match', hwnd, fps }, QUICK_TIMEOUT_MS)
  }

  /** Xbox games' trigger rumble on a DualSense (0-255 each); negative ends it. Fire and forget. */
  dsTriggers(left: number, right: number) {
    const done = left < 0 || right < 0
    if (done && !this.core) return
    void this.ensureCore()
      .then(() => this.call('dsTriggers', { on: !done, left: Math.max(0, left), right: Math.max(0, right) }, QUICK_TIMEOUT_MS))
      .catch(() => {})
  }

  /** How the network looks from outside, for PSN's connection broker; see nat.c. */
  async natTest(): Promise<NatReport> {
    await this.ensureCore()
    const { report } = await this.call('console', { action: 'nat' }, QUICK_TIMEOUT_MS)
    return report
  }

  /** Background Wi-Fi scans off for a stream's length; see wifi.c. Returns the adapters quieted. */
  async quietWifi(on: boolean): Promise<number> {
    if (!on && !this.core) return 0
    await this.ensureCore()
    const { adapters } = await this.call('wifi', { quiet: on }, QUICK_TIMEOUT_MS)
    return adapters ?? 0
  }

  async restoreDisplay() {
    if (this.core) await this.call('display', { action: 'restore' }, QUICK_TIMEOUT_MS).catch(() => undefined)
  }

  // --- more than one account ------------------------------------------------

  private shelf = new AccountShelf(new SecureStore('accounts'), 'playstation', this.vault)

  accounts() {
    return { current: this.vault.get<string>('label', ''), others: this.shelf.list() }
  }

  /** The signed-in account steps aside under `label`; sign-in starts over for another. */
  async addAccount(label: string) {
    this.shelf.park(String(label || this.vault.get('label', '') || 'PlayStation').slice(0, 40))
    await this.afterSwitch()
  }

  async switchAccount(id: string, label: string) {
    if (this.shelf.swap(String(id), String(label || this.vault.get('label', '') || 'PlayStation').slice(0, 40))) await this.afterSwitch()
  }

  forgetAccount(id: string) {
    this.shelf.forget(String(id))
    return this.accounts()
  }

  renameAccount(label: string) {
    this.vault.set('label', String(label).slice(0, 40))
  }

  // Another account's catalog, store pages and sign-in cookies are not this one's.
  private async afterSwitch() {
    this.infoCache.clear()
    this.context = DEFAULT_CONTEXT
    fs.rmSync(this.cacheDir(), { recursive: true, force: true })
    await session.fromPartition(PARTITION).clearStorageData()
    this.setStatus({ state: 'restoring' })
    this.setStatus({ state: this.npsso() ? 'signedIn' : 'signedOut' })
  }

  // --- Remote Play with the user's own console -------------------------------

  /** Shared with the phones (consoles.ts); here the core is the sidecar and Sony's login runs in its own session. */
  readonly consoles = new Consoles({
    vault: this.vault,
    npsso: () => this.npsso(),
    settings: () => this.settings(),
    ensureCore: () => this.ensureCore(),
    call: (cmd, args, timeoutMs) => this.call(cmd, args, timeoutMs),
    mediaUrl: () => (this.media ? `ws://127.0.0.1:${this.media.port}/${this.media.token}` : undefined),
    sonyFetch: async (npsso) => {
      const ses = session.fromPartition('ps-account')
      await ses.cookies.set({ url: 'https://ca.account.sony.com', name: 'npsso', value: npsso, secure: true, httpOnly: true })
      return { fetch: (url, init) => ses.fetch(url, init), done: () => void ses.clearStorageData() }
    },
    log,
    randomHex: (bytes) => crypto.randomBytes(bytes).toString('hex'),
    onCable,
  })

  async stop() {
    if (this.core) this.write(this.core, { cmd: 'stop' })
  }

  shutdown() {
    this.core?.stdin.end()
  }
}
