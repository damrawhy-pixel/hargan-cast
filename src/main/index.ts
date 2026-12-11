import { app, BrowserWindow, crashReporter, desktopCapturer, ipcMain, net, powerSaveBlocker, protocol, session, shell, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { saveClip, saveScreenshot, showCapture } from './captures'
import { safeName } from './names'
import { preferHighPerformanceGpu } from './gpuPreference'
import { addToSteam } from './steam'
import { LAUNCH, PROTOCOL, launchTarget } from './launch'
import { DISCORD_CLIENT_ID, setPresence } from './discord'
import { exportDiagnostics } from './diagnostics'
import { environmentLabel, GAME_MODE, UNDER_WINE } from './environment'
import { networkTest, onCable } from './network'
import { log } from './log'
import { resolveLanguage, setLanguage, t } from '../shared/i18n'
import type { AppSettings } from '../shared/settings'
import PlayStationService from './playstation/service'
import SettingsStore, { readBootSettings } from './settings'
import { applyUpdateChannel, startUpdates } from './updates'
import XboxService from './xbox/service'

// file:// has an opaque origin, which blocks module workers and audio worklets.
// The renderer gets a real secure origin of its own instead.
const APP_SCHEME = 'hargan'
// The page itself talks only to the app and to the PlayStation core on loopback;
// every service request goes through this process. Pictures come from the stores'
// image hosts only.
const IMAGE_HOSTS = ['https://*.s-microsoft.com', 'https://*.xboxlive.com', 'https://*.playstation.com', 'https://*.playstation.net']
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "worker-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: ${IMAGE_HOSTS.join(' ')}`,
  "media-src 'self' blob:",
  "connect-src 'self' ws://127.0.0.1:*",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-src 'none'",
].join('; ')

// What the interface may ask the browser for: the microphone for Xbox party chat,
// pointer and keyboard lock for mouse-and-keyboard games, full screen and the
// audio output picker, and its own window for the replay buffer. Sign-in windows get nothing.
const RENDERER_PERMISSIONS = new Set(['media', 'display-capture', 'pointerLock', 'keyboardLock', 'fullscreen', 'speaker-selection'])

protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
])

// The ported Xbox layer logs freely; nothing it says may land in a user's log capture.
if (app.isPackaged) console.log = console.warn = console.error = () => {}

// Crashes of any of the app's processes leave a minidump in the crashDumps folder.
// Nothing is uploaded; the diagnostics file lists them so a user can choose to send one.
crashReporter.start({ uploadToServer: false, compress: true })

// A stray throw in a callback must leave a trace, not a silent half-working app.
process.on('uncaughtException', (e) => log(`main uncaught: ${e.stack ?? e}`))
process.on('unhandledRejection', (reason) => log(`main unhandled rejection: ${(reason as Error)?.stack ?? reason}`))

// Tests run the unpackaged app against a throwaway profile, never the user's
// accounts. A packaged build ignores this.
if (!app.isPackaged && process.env.HC_USER_DATA) app.setPath('userData', process.env.HC_USER_DATA)

const boot = readBootSettings()

// Chromium's OS sandbox needs Windows kernel features Wine does not have; without
// this switch every page crashes at start under Proton. Page isolation
// (contextIsolation, no Node in the page, the CSP) still applies.
if (UNDER_WINE) app.commandLine.appendSwitch('no-sandbox')

// Dual-GPU laptops and desktops must decode on the discrete card.
app.commandLine.appendSwitch('force_high_performance_gpu')
if (boot.ignoreGpuBlocklist) app.commandLine.appendSwitch('ignore-gpu-blocklist')
app.commandLine.appendSwitch('enable-gpu-rasterization')
app.commandLine.appendSwitch('enable-zero-copy')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
// Chromium drops smooth scrolling when Windows animation effects are off; the
// launcher and rails glide regardless, and the app's own setting governs the rest.
app.commandLine.appendSwitch('enable-smooth-scrolling')
// The last three are Chromium's hooks for the graphics drivers' own video upscaling
// and SDR-to-HDR (NVIDIA RTX Video, Intel VSR). They act on <video> elements only,
// and only when the user has turned the feature on in the driver's control panel.
const features = ['PlatformHEVCDecoderSupport', 'D3D11VideoDecoder', 'NvidiaVpSuperResolution', 'NvidiaVpTrueHDR', 'IntelVpSuperResolution']
if (boot.useVulkan) {
  app.commandLine.appendSwitch('use-vulkan')
  features.push('Vulkan', 'VulkanFromANGLE', 'DefaultANGLEVulkan')
}
app.commandLine.appendSwitch('enable-features', features.join(','))

// Sign-in pages get a plain Chromium identity.
app.userAgentFallback = app.userAgentFallback.replace(/\s*(Electron|hargan-cast|Hargan ?Cast)\/\S+/gi, '')

// electron-vite's dev server, in development only; an empty value counts as unset.
const DEV_RENDERER_URL = (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) || undefined

let win: BrowserWindow | undefined
let xbox: XboxService
let ps: PlayStationService
let settings: SettingsStore
let sleepBlocker: number | undefined
let rendererRestarts: number[] = []
let gpuCrashes = 0
const RENDERER_RESTART_WINDOW_MS = 5 * 60_000
const MAX_RENDERER_RESTARTS = 3
const GPU_CRASHES_BEFORE_SAFE_MODE = 3
let streaming = false

const send = (channel: string, payload: unknown) => win?.webContents.send(channel, payload)

const BASE_FONT_PX = 15

// Errors and notices from this process are worded in the interface language too.
const applyLanguage = (current: AppSettings) => setLanguage(resolveLanguage(current.language, app.getLocale()))

// Only an installed copy registers itself; a dev or folder build would leave a
// stale entry pointing at a path that moves.
function applyLoginItem(on: boolean) {
  if (!app.isPackaged) return
  if (app.getLoginItemSettings().openAtLogin !== on) app.setLoginItemSettings({ openAtLogin: on })
}

function applyWindowSettings() {
  const current = settings.get()
  applyLanguage(current)
  win?.webContents.setZoomFactor(current.fontSize / BASE_FONT_PX)
  win?.webContents.setBackgroundThrottling(!current.backgroundKeepalive && !streaming)
}

function createWindow() {
  win = new BrowserWindow({
    fullscreen: settings.get().startFullscreen || GAME_MODE,
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    title: 'Hargan Cast',
    icon: path.join(__dirname, '../renderer/logo-256.png'),
    backgroundColor: '#05070d',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    // Windows draws its buttons over the top bar's right end; a Mac's sit at the left,
    // centred in the bar, with room left for them in the page (styles.css, data-os).
    ...(process.platform === 'darwin'
      ? { trafficLightPosition: { x: 22, y: 25 } }
      : { titleBarOverlay: { color: '#00000000', symbolColor: '#ffffff', height: 60 } }),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true,
      // Under Proton the Windows Steam the app sees is a stub; adding games there does nothing.
      additionalArguments: [...(UNDER_WINE ? ['--hc-under-wine'] : []), ...(DISCORD_CLIENT_ID ? ['--hc-discord'] : []), ...(GAME_MODE ? ['--hc-game-mode'] : [])],
    },
  })

  win.once('ready-to-show', () => {
    win?.show()
    // Since the process started: the number to watch when startup work is added.
    log(`startup: window shown after ${Math.round(performance.now())} ms`)
  })
  win.webContents.on('did-finish-load', applyWindowSettings)
  win.on('closed', () => (win = undefined))
  win.on('unresponsive', () => log('window unresponsive'))
  win.on('responsive', () => log('window responsive again'))
  // The interface process can die (driver fault, out of memory). Bring it back a
  // few times; after that, leave the crash visible rather than looping.
  win.webContents.on('render-process-gone', (_e, details) => {
    log(`renderer gone: ${details.reason} (exit ${details.exitCode})`)
    if (details.reason === 'clean-exit' || !win) return
    const now = Date.now()
    rendererRestarts = rendererRestarts.filter((t) => now - t < RENDERER_RESTART_WINDOW_MS)
    if (rendererRestarts.length >= MAX_RENDERER_RESTARTS) return log('renderer keeps crashing; not reloading again')
    rendererRestarts.push(now)
    // The page that owned a stream is gone; nothing will stop it otherwise.
    void ps.stop()
    void xbox.stopActive()
    streaming = false
    if (sleepBlocker !== undefined) powerSaveBlocker.stop(sleepBlocker)
    sleepBlocker = undefined
    win.webContents.reload()
  })

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && (input.key === 'F11' || (input.alt && input.key === 'Enter'))) {
      win?.setFullScreen(!win.isFullScreen())
      e.preventDefault()
    }
  })

  win.loadURL(DEV_RENDERER_URL ?? `${APP_SCHEME}://app/index.html`)
}

function serveRenderer() {
  const root = path.join(__dirname, '../renderer')
  protocol.handle(APP_SCHEME, async (request) => {
    const file = path.normalize(path.join(root, decodeURIComponent(new URL(request.url).pathname)))
    if (!file.startsWith(root + path.sep)) return new Response(null, { status: 403 })
    const response = await net.fetch(pathToFileURL(file).toString())
    const headers = new Headers(response.headers)
    headers.set('Content-Security-Policy', CONTENT_SECURITY_POLICY)
    return new Response(response.body, { status: response.status, headers })
  })
}

// Only the app's own page may call into this process; a frame from anywhere else
// (a sign-in page, an injected iframe) is refused and logged.
let pendingLaunch = launchTarget(process.argv)

const fromApp = (url: string) => url.startsWith(`${APP_SCHEME}://app/`) || (DEV_RENDERER_URL !== undefined && url.startsWith(DEV_RENDERER_URL))

function trusted(e: IpcMainEvent | IpcMainInvokeEvent) {
  const url = e.senderFrame?.url ?? ''
  const ok = e.sender === win?.webContents && fromApp(url)
  if (!ok) log(`ipc refused from ${url.split('?')[0] || 'unknown frame'}`)
  return ok
}

const listen = (channel: string, handler: (...args: any[]) => void) =>
  ipcMain.on(channel, (e, ...args) => {
    if (trusted(e)) handler(...args)
  })

const handle = (channel: string, handler: (...args: any[]) => unknown) =>
  ipcMain.handle(channel, (e, ...args) => {
    if (!trusted(e)) throw new Error('Not allowed')
    return handler(...args)
  })

// Both services stream at 60 frames a second.
const STREAM_FPS = 60

function matchDisplay(on: boolean) {
  if (process.platform !== 'win32') return
  // Wi-Fi first: it matters on every stream, the refresh rate only when asked for.
  if (!on || settings.get().quietWifi)
    ps.quietWifi(on)
      .then((n) => on && n && log(`wifi: background scans off on ${n} adapter(s) while streaming`))
      .catch((e: Error) => log(`wifi: ${e.message}`))
  if (!on) return void ps.restoreDisplay()
  if (!win || !settings.get().matchRefreshRate) return
  const hwnd = win.getNativeWindowHandle().readBigUInt64LE().toString()
  ps.matchDisplay(hwnd, STREAM_FPS)
    .then((r) => r.changed && log(`display: ${r.from} Hz -> ${r.to} Hz while streaming`))
    .catch((e: Error) => log(`display: ${e.message}`))
}

function registerIpc() {
  listen('app:fullscreen', (on: boolean) => win?.setFullScreen(on === true))
  listen('app:streaming', (on: boolean) => {
    if (on !== streaming) matchDisplay(on)
    streaming = on
    applyWindowSettings()
    if (on && sleepBlocker === undefined) sleepBlocker = powerSaveBlocker.start('prevent-display-sleep')
    if (!on && sleepBlocker !== undefined) {
      powerSaveBlocker.stop(sleepBlocker)
      sleepBlocker = undefined
    }
  })
  listen('app:toggleFullscreen', () => win?.setFullScreen(!win.isFullScreen()))
  listen('app:licenses', () => {
    const base = app.isPackaged ? process.resourcesPath : app.getAppPath()
    void shell.openPath(path.join(base, 'NOTICE.md'))
  })
  listen('app:external', (url: unknown) => {
    if (typeof url === 'string' && url.startsWith('https://')) void shell.openExternal(url)
  })
  listen('app:log', (text: unknown) => log(String(text).slice(0, 1000)))
  listen('app:dsTriggers', (left: unknown, right: unknown) => {
    if (process.platform === 'win32' && typeof left === 'number' && typeof right === 'number' && settings.get().xboxDualSenseTriggers) ps.dsTriggers(left, right)
  })
  listen('app:presence', (title: unknown, service: unknown) => {
    if (!settings.get().discordPresence || typeof title !== 'string' || !title) return void setPresence(undefined)
    void setPresence({ title, service: String(service), since: Date.now() })
  })
  handle('app:takeLaunch', () => {
    const target = pendingLaunch
    pendingLaunch = undefined
    return target
  })
  handle('app:createShortcut', (key: unknown, name: unknown) => {
    if (typeof key !== 'string' || !LAUNCH.test(key) || process.platform !== 'win32') throw new Error(t('Kısayol oluşturulamadı'))
    const file = path.join(app.getPath('desktop'), `${safeName(String(name))}.lnk`)
    const ok = shell.writeShortcutLink(file, 'create', { target: process.execPath, args: `--play=${key}`, description: String(name), icon: process.execPath, iconIndex: 0 })
    if (!ok) throw new Error(t('Kısayol oluşturulamadı'))
    return file
  })
  handle('app:addToSteam', async (key: unknown, name: unknown) => {
    if (typeof key !== 'string' || !LAUNCH.test(key)) throw new Error(t("Steam'e eklenemedi"))
    try {
      return await addToSteam({ name: safeName(String(name)), exe: process.execPath, launchOptions: `--play=${key}`, icon: process.execPath })
    } catch {
      throw new Error(t('Steam bulunamadı ya da kütüphanesine yazılamadı'))
    }
  })
  handle('app:screenshot', (title: unknown) => (win ? saveScreenshot(win, title) : undefined))
  handle('app:saveClip', (title: unknown, data: unknown) => saveClip(title, data))
  listen('app:showCapture', (file: unknown) => showCapture(file))
  listen('app:error', (text: unknown) => log(`renderer: ${String(text).slice(0, 4000)}`))
  handle('app:diagnostics', () => exportDiagnostics(win, settings.get()))
  handle('app:networkTest', async () => {
    // Sony's stream servers are only known once a stream has measured them; until
    // then its account server stands in for the route to Sony.
    const targets: [string, string][] = [[t('PlayStation hesap sunucusu'), 'https://ca.account.sony.com/']]
    const region = xbox.regionUrl()
    if (region) targets.unshift([t('Xbox bulut bölgesi'), region])
    const report = await networkTest(targets)
    const measured = [...ps.datacenters('pscloud'), ...ps.datacenters('psnow')].filter((d) => d.rttMs !== undefined).slice(0, 3)
    for (const d of measured) report.probes.push({ name: t('PlayStation veri merkezi (son akış)'), host: d.name, rttMs: d.rttMs })
    return report
  })

  const routes: Record<string, (...args: any[]) => unknown> = {
    'xbox:status': () => xbox.status(),
    'xbox:signIn': () => xbox.signIn(),
    'xbox:signOut': () => xbox.signOut(),
    'xbox:titles': () => xbox.titles(),
    'xbox:library': () => xbox.library(),
    'xbox:recentlyAdded': () => xbox.recentlyAdded(),
    'xbox:info': (productId) => xbox.info(productId),
    'xbox:startStream': (id) => xbox.startStream(id),
    'xbox:consoles': () => xbox.consoles(),
    'xbox:achievements': (productId, titleId) => xbox.achievements(productId, titleId),
    'xbox:friends': () => xbox.friends(),
    'xbox:startHomeStream': (serverId) => xbox.startHomeStream(serverId),
    'xbox:activeSessions': () => xbox.activeSessions(),
    'xbox:adoptSession': (id, titleId) => xbox.adoptSession(id, titleId),
    'xbox:endSession': (id, titleId) => xbox.endSession(id, titleId),
    'xbox:session': (id) => xbox.session(id),
    'xbox:stopStream': (id) => xbox.stopStream(id),
    'xbox:sendSdp': (id, sdp) => xbox.sendSdp(id, sdp),
    'xbox:sendChatSdp': (id, sdp) => xbox.sendChatSdp(id, sdp),
    'xbox:sendIce': (id, ice) => xbox.sendIce(id, ice),
    'xbox:keepalive': (id) => xbox.keepalive(id),
    'ps:status': () => ps.status(),
    'ps:signIn': () => ps.signIn(),
    'ps:signInWithToken': (token) => ps.signInWithToken(token),
    'ps:signOut': () => ps.signOut(),
    'settings:get': () => settings.get(),
    'settings:set': (patch) => {
      const next = settings.update(patch)
      xbox.applySettings(next)
      applyUpdateChannel(next.betaUpdates)
      applyLoginItem(next.launchAtLogin)
      applyWindowSettings()
      return next
    },
    'settings:reset': () => {
      const next = settings.reset()
      xbox.applySettings(next)
      applyUpdateChannel(next.betaUpdates)
      applyLoginItem(next.launchAtLogin)
      applyWindowSettings()
      return next
    },
    'ps:catalog': (force) => ps.catalog(force),
    'ps:datacenters': (service) => ps.datacenters(service),
    'ps:stream': (game, opts) => ps.stream(game, opts),
    'ps:stop': () => ps.stop(),
    'ps:testHaptics': () => ps.testHaptics(),
    'ps:info': (game) => ps.info(game),
    'ps:catalogAdditions': () => ps.catalogAdditions(),
    'ps:routeSpeaker': () => ps.routeSpeaker(),
    'ps:micLed': (on) => ps.micLed(Boolean(on)),
    'ps:natTest': () => ps.natTest(),
    'ps:accounts': () => ps.accounts(),
    'ps:addAccount': (label) => ps.addAccount(label),
    'ps:switchAccount': (id, label) => ps.switchAccount(id, label),
    'ps:forgetAccount': (id) => ps.forgetAccount(id),
    'ps:renameAccount': (label) => ps.renameAccount(label),
    'xbox:accounts': () => xbox.accounts(),
    'xbox:addAccount': () => xbox.addAccount(),
    'xbox:switchAccount': (id) => xbox.switchAccount(id),
    'xbox:forgetAccount': (id) => xbox.forgetAccount(id),
    'ps:consoles': () => ps.consoles.list(),
    'ps:discoverConsoles': (host) => ps.consoles.discover(host),
    'ps:registerConsole': (found, pin, accountId) => ps.consoles.register(found, pin, accountId),
    'ps:forgetConsole': (id) => ps.consoles.forget(id),
    'ps:consoleMoved': (id, address) => ps.consoles.moved(id, address),
    'ps:wakeConsole': (id) => ps.consoles.wake(id),
    'ps:remoteStream': (id, opts) => ps.consoles.stream(id, opts),
  }
  for (const [channel, handler] of Object.entries(routes)) handle(channel, handler)
}

// Every web page the app opens, the interface and the sign-in windows alike: no
// pop-ups (an https link goes to the user's browser), no <webview>, no navigation
// off https, and no browser permissions beyond what the interface needs.
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (e) => e.preventDefault())
  contents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', (e, url) => {
    if (!url.startsWith('https://')) e.preventDefault()
  })
})

function restrictPermissions() {
  const allow = (contents: Electron.WebContents | null, permission: string) => contents === win?.webContents && RENDERER_PERMISSIONS.has(permission)
  for (const ses of [session.defaultSession, session.fromPartition('persist:xbox'), session.fromPartition('persist:playstation')]) {
    ses.setPermissionRequestHandler((contents, permission, callback) => callback(allow(contents, permission)))
  }
  // The app reads a DualSense's motion itself (gyro aiming); no other HID device, no picker.
  const isDualSense = (d: { vendorId?: number; productId?: number }) => d.vendorId === 0x054c && (d.productId === 0x0ce6 || d.productId === 0x0df2)
  session.defaultSession.setDevicePermissionHandler((details) => details.deviceType === 'hid' && fromApp(`${details.origin}/`) && isDualSense(details.device as { vendorId?: number; productId?: number }))
  session.defaultSession.on('select-hid-device', (event, details, callback) => {
    event.preventDefault()
    callback(details.deviceList.find(isDualSense)?.deviceId)
  })
  // The replay buffer may capture this window and the system's sound, and only when it is on.
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    if (!win || !fromApp(request.frame?.url ?? '') || !settings.get().replayBuffer) return callback({})
    const id = win.getMediaSourceId()
    desktopCapturer
      .getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } })
      .then((sources) => {
        const own = sources.find((s) => s.id === id)
        callback(own ? { video: own, audio: 'loopback' } : {})
      })
      .catch(() => callback({}))
  })
}

app.setAppUserModelId('app.hargan.cast')

// Two copies would fight over the vault files and the controller.
if (!app.requestSingleInstanceLock()) app.exit(0)
app.on('second-instance', (_e, argv) => {
  if (win?.isMinimized()) win.restore()
  win?.focus()
  const target = launchTarget(argv)
  if (target && !streaming) win?.webContents.send('app:launch', target)
})

// Installed builds open hargancast:// links; the installer registers it too.
if (app.isPackaged) app.setAsDefaultProtocolClient(PROTOCOL)

app.whenReady().then(() => {
  serveRenderer()
  restrictPermissions()
  // Remote Play's automatic bit rate asks whether the PC is on a cable; the first answer takes a second or two.
  void onCable()

  settings = new SettingsStore()
  if (UNDER_WINE) log(`running on ${environmentLabel()}`)
  if (app.isPackaged && !UNDER_WINE && settings.get().highPerformanceGpu) void preferHighPerformanceGpu(process.execPath)
  applyLanguage(settings.get())
  xbox = new XboxService((s) => send('xbox:statusChanged', s), settings.get())
  ps = new PlayStationService(
    (s) => send('ps:statusChanged', s),
    (e) => send('ps:event', e),
    () => settings.get(),
  )
  registerIpc()
  createWindow()
  startUpdates(settings.get().betaUpdates)
  applyLoginItem(settings.get().launchAtLogin)
})

// A GPU process that keeps dying usually means a driver that dislikes the
// switches the user opted into; the next start goes without them.
app.on('child-process-gone', (_e, details) => {
  log(`${details.type} process gone: ${details.reason} (exit ${details.exitCode})`)
  if (details.type !== 'GPU' || details.reason === 'clean-exit') return
  const current = settings?.get()
  if (++gpuCrashes < GPU_CRASHES_BEFORE_SAFE_MODE || !current || (!current.useVulkan && !current.ignoreGpuBlocklist)) return
  settings.update({ useVulkan: false, ignoreGpuBlocklist: false })
  log('graphics keeps crashing: Vulkan and the GPU blocklist override are off from the next start')
})

app.on('window-all-closed', () => app.quit())
// Closing mid-stream must not leave a session running on Microsoft's side.
const QUIT_GRACE_MS = 3000
let quitting = false
app.on('before-quit', (e) => {
  ps?.shutdown()
  const pending = xbox?.stopActive()
  if (quitting || !pending) return
  e.preventDefault()
  quitting = true
  void Promise.race([pending, new Promise((r) => setTimeout(r, QUIT_GRACE_MS))]).finally(() => app.quit())
})
