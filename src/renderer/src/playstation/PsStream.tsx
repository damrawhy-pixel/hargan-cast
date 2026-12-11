import { useEffect, useRef, useState } from 'react'
import type { PsConsole, PsGame } from '../../../shared/types'
import { StreamShell, type PadStats, type StreamQueue, type StreamStats } from '../components/StreamShell'
import { fitFor, pictureActive, pictureLabel, pictureOptionsFor } from '../lib/picture'
import { startVideoSurface, videoSurfaceSupported } from '../lib/videoSurface'
import { MAC, MOBILE } from '../lib/platform'
import { FEEDBACK, feedbackOutput, sendToDualSense } from '../lib/dsOutput'
import { routeDualSenseSpeaker } from '../lib/speaker'
import { getSettings } from '../lib/useSettings'
import { settingsFor } from '../../../shared/settings'
import { t } from '../../../shared/i18n'
import { rumble, startInput } from './input'
import { psQuit, psStage, reconnectable, videoRefused } from './stages'
import { lowerStep, nothingLowered, rememberedPicture, rememberPicture, type Asked, type Lowered } from './pictureRetry'
import type { View, WorkerCommand, WorkerEvent } from './stream.worker'

const HEVC = { codec: 'hev1.1.6.L153.B0', hardwareAcceleration: 'prefer-hardware' } as const
// HEVC Main 10, the profile HDR comes in.
const HEVC_10 = { codec: 'hev1.2.4.L153.B0', hardwareAcceleration: 'prefer-hardware' } as const

// A stream that drops after it was playing is started again, with longer waits
// between tries; a fourth drop in a row ends it.
const RECONNECT_DELAYS_MS = [2000, 5000, 10000]
// A console that cannot start the picture is asked again with less: no HDR, 1080p, H.264, then 720p.
// It holds on to the refused session for 10 to 15 seconds, answering "in use" until then.
const LOWER_PICTURE_DELAY_MS = 6000
const BUSY_RETRY_MS = 4000
const BUSY_TRIES = 4
// The shown delay is the median of this many pings: one late answer is not the network.
const PING_WINDOW = 5
// The worker's words for the core going away under it, which a new session can fix.
const MEDIA_LOST = 'PlayStation bağlantısı beklenmedik şekilde kesildi'

async function playable(config: VideoDecoderConfig) {
  try {
    return (await VideoDecoder.isConfigSupported(config)).supported === true
  } catch {
    return false
  }
}

const VOICE: MediaTrackConstraints = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
// A wired DualSense shows up as an audio device with its own microphone (Bluetooth has none on Windows).
const CONTROLLER_MIC = /dualsense|wireless controller/i

/**
 * The microphone for Remote Play: the controller's own when one is plugged in, as
 * on the console, otherwise the system's. Labels are only readable once any
 * microphone has been allowed, so the system's is opened first and swapped.
 */
async function openMicrophone() {
  const first = await navigator.mediaDevices.getUserMedia({ audio: VOICE })
  try {
    const pad = (await navigator.mediaDevices.enumerateDevices()).find((d) => d.kind === 'audioinput' && CONTROLLER_MIC.test(d.label))
    if (!pad || first.getAudioTracks()[0]?.getSettings().deviceId === pad.deviceId) return first
    const own = await navigator.mediaDevices.getUserMedia({ audio: { ...VOICE, deviceId: { exact: pad.deviceId } } })
    for (const track of first.getTracks()) track.stop()
    return own
  } catch {
    return first
  }
}

/** The screen is in HDR mode right now (Windows' "Use HDR" switch). */
const hdrScreen = () => matchMedia('(dynamic-range: high)').matches

const online = () =>
  navigator.onLine
    ? Promise.resolve()
    : new Promise<void>((resolve) => window.addEventListener('online', () => resolve(), { once: true }))

interface Props {
  /** A cloud game, or else `console`: Remote Play from the user's own console. */
  game?: PsGame
  console?: PsConsole
  onExit(error?: string): void
}

export function PsStream({ game, console: target, onExit }: Props) {
  const key = target ? `console:${target.id}` : `ps:${game!.productId}`
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const nativeRef = useRef<HTMLDivElement>(null)
  // Chosen once: the surface element cannot change during a stream.
  // HDR reaches the screen only on the graphics card's video path, so it takes that path.
  const [system] = useState(() => {
    const s = settingsFor(getSettings(), key)
    const wantsHdr = target ? target.ps5 && s.psHdr : game?.streamServiceType === 'pscloud' && s.psCloudHdr
    return videoSurfaceSupported && (s.upscaler === 'system' || Boolean(wantsHdr && hdrScreen()))
  })
  // Phones can decode with their own decoder straight to the screen (MediaCodec, VideoToolbox).
  const [native] = useState(() => (MOBILE && settingsFor(getSettings(), key).psNativeVideo ? window.hc.ps.nativeVideo : undefined))
  // A canvas hands itself to a worker only once, so each new session gets a new one.
  const [surfaceKey, setSurfaceKey] = useState(0)
  const [stage, setStage] = useState(() => t('Oturum hazırlanıyor'))
  const [live, setLive] = useState(false)
  const [stats, setStats] = useState<StreamStats>()
  const [queue, setQueue] = useState<StreamQueue>()
  const [controller, setController] = useState<string>()
  const dualsense = useRef<string>()
  // Remote Play's microphone: on once the stream has it, muted from the menu.
  const [micOn, setMicOn] = useState(false)
  const [micMuted, setMicMuted] = useState(false)
  const micMutedRef = useRef(false)
  const micOnRef = useRef(false)
  // The mute light follows the microphone, as on the console: lit while muted.
  useEffect(() => {
    micOnRef.current = micOn
    void window.hc.ps.micLed?.(micOn && micMuted).catch(() => {})
  }, [micOn, micMuted])
  const toggleMic = () => setMicMuted((micMutedRef.current = !micMutedRef.current))
  const exiting = useRef(false)

  useEffect(() => {
    const nativeDualSense = () => dualsense.current !== undefined
    let worker: Worker | undefined
    let stopInput: (() => void) | undefined
    let audio: AudioContext | undefined
    let resizer: ResizeObserver | undefined
    let surface: ReturnType<typeof startVideoSurface> | undefined
    let stopNative: (() => void) | undefined
    let stopMic: (() => void) | undefined
    let disposed = false
    let wasLive = false
    let attempts = 0
    let reconnecting = false
    // What the last Remote Play try asked for, and what has been given up since,
    // starting from what this console took last time.
    let asked: Asked = { hdr: false, hevc: false, resolution: 0 }
    let lower: Lowered = target ? rememberedPicture(target.id, settingsFor(getSettings(), key)) : nothingLowered()
    let busyTries = 0
    let generation = 0
    // Remote Play's pings to the console, newest last; the median of the last few is shown.
    const pings: number[] = []
    // The DualSense the core drives, as of its last report.
    let pad: PadStats | undefined
    const rtt = (fallback?: number) => (pings.length ? [...pings].sort((a, b) => a - b)[Math.floor(pings.length / 2)] : fallback)

    const leave = (error?: string) => {
      if (exiting.current) return
      exiting.current = true
      onExit(error)
    }

    // Everything one session owns; the stream itself (power, the core) outlives it.
    const teardown = () => {
      // Whatever a try still has in flight now belongs to a finished session.
      generation++
      resizer?.disconnect()
      stopInput?.()
      const old = worker
      old?.postMessage({ type: 'close' } satisfies WorkerCommand)
      setTimeout(() => old?.terminate(), 200)
      surface?.dispose()
      void audio?.close()
      stopNative?.()
      stopMic?.()
      stopMic = undefined
      if (native) {
        void native.stop().catch(() => {})
        document.documentElement.classList.remove('native-video')
      }
      worker = stopInput = audio = resizer = surface = stopNative = undefined
    }

    const reconnect = (why: string) => {
      if (disposed || reconnecting) return
      if (!wasLive || attempts >= RECONNECT_DELAYS_MS.length) return leave(why)
      reconnecting = true
      const delay = RECONNECT_DELAYS_MS[attempts++]
      teardown()
      setLive(false)
      setStats(undefined)
      setStage(t('Bağlantı koptu, yeniden bağlanılıyor ({n}/{max})', { n: attempts, max: RECONNECT_DELAYS_MS.length }))
      if (!system) setSurfaceKey((k) => k + 1)
      setTimeout(() => {
        void online().then(() => {
          if (disposed) return
          reconnecting = false
          start()
        })
      }, delay)
    }

    // A new try before any picture, once the console has let go of the last one.
    const tryAgain = (delay: number, stage: string) => {
      reconnecting = true
      teardown()
      setStats(undefined)
      setStage(stage)
      if (!system) setSurfaceKey((k) => k + 1)
      setTimeout(() => {
        if (disposed) return
        reconnecting = false
        start()
      }, delay)
    }

    // Before any picture only: gives up one thing at a time, and only what the last try asked for.
    const lowerPicture = () => {
      if (disposed || reconnecting || wasLive) return false
      const next = lowerStep(asked, lower)
      if (!next) return false
      lower = next
      busyTries = 0
      tryAgain(LOWER_PICTURE_DELAY_MS, t('Konsol bu görüntü ayarını açamadı, daha düşük ayarla deneniyor'))
      return true
    }

    // The console keeps a closed session's slot for 10 to 15 seconds: one this app just
    // refused, or one left by a stream that ended abruptly. Ask again until it lets go.
    const stillBusy = (reason: string) => {
      if (disposed || reconnecting || wasLive || !reason.includes('already in use') || busyTries >= BUSY_TRIES) return false
      busyTries++
      tryAgain(BUSY_RETRY_MS, t('Konsol önceki oturumu kapatıyor, bekleniyor ({n}/{max})', { n: busyTries, max: BUSY_TRIES }))
      return true
    }

    // The first picture: a later drop is reconnected, and this console's working settings are kept.
    const pictureShown = () => {
      setLive(true)
      wasLive = true
      attempts = 0
      if (target) rememberPicture(target.id, settingsFor(getSettings(), key), lower)
    }

    const failed = (e: Error) => {
      const message = e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
      // A try that fails while reconnecting (the network still down) counts as one.
      if (wasLive) reconnect(message)
      else leave(message)
    }

    const offEvents = window.hc.ps.onEvent((e) => {
      if (reconnecting) return
      if (e.ev === 'progress') {
        const { text, position } = psStage(e.stage)
        setStage(text)
        setQueue(position === undefined ? undefined : { position })
      } else if (e.ev === 'rtt') {
        pings.push(e.ms)
        if (pings.length > PING_WINDOW) pings.shift()
      } else if (e.ev === 'connected') {
        setStage(t('Görüntü bekleniyor'))
        setQueue(undefined)
      } else if (e.ev === 'quit') {
        if (e.error) window.hc.platform.log?.(`ps quit: ${e.reason}${e.detail ? ` (${e.detail})` : ''}`)
        if (!e.error) leave()
        else if (target && videoRefused(e.detail) && lowerPicture()) return
        else if (target && stillBusy(e.reason)) return
        else if (reconnectable(e.reason)) reconnect(psQuit(e.reason, e.detail))
        else leave(psQuit(e.reason, e.detail))
      } else if (e.ev === 'padStats') {
        const { haptics, triggers, rumbles, lights, audioHaptics, battery, charging } = e
        pad = { haptics, triggers, rumbles, lights, audioHaptics, battery, charging }
      } else if (e.ev === 'padButton') {
        // The mute button mutes the microphone the stream sends, if there is one.
        if (e.button === 'mute' && micOnRef.current) toggleMic()
      } else if (e.ev === 'dualsense') {
        dualsense.current = e.transport
        setController(e.transport === 'usb' ? 'DualSense · USB' : e.transport === 'bluetooth' ? 'DualSense · Bluetooth' : undefined)
      } else if (e.ev === 'dsFeedback' && MAC) {
        const output = feedbackOutput(e.kind, e.data)
        if (output) void sendToDualSense(output)
      }
    })

    const run = async () => {
      const mine = generation
      window.hc.platform.streaming(true)
      void routeDualSenseSpeaker().catch(() => {})
      const settings = settingsFor(getSettings(), key)
      const { psCodec, psVibration } = settings
      const wantsHevc = psCodec === 'h265' || (psCodec === 'auto' && (target ? target.ps5 : game!.streamServiceType === 'pscloud'))
      const hevc = wantsHevc && !lower.hevc && (await playable(HEVC))
      const wantsHdr = target ? target.ps5 && settings.psHdr : game!.streamServiceType === 'pscloud' && settings.psCloudHdr
      const hdr = wantsHdr && !lower.hdr && system && hevc && hdrScreen() && (await playable(HEVC_10))
      const maxResolution = lower.cap
      asked = { hdr, hevc, resolution: Math.min(settings.psRemoteResolution, maxResolution ?? Infinity) }
      const started = target ? await window.hc.ps.consoles!.stream(target.id, { hevc, hdr, outside: target.outside, maxResolution }) : await window.hc.ps.stream(game!, { hevc, hdr })
      if (disposed) return void window.hc.ps.stop()
      if (mine !== generation) return

      if (native) {
        // The picture comes up under the page, which turns transparent over it.
        document.documentElement.classList.add('native-video')
        stopNative = native.onStats((s) => {
          if (s.first) pictureShown()
          else setStats({ fps: s.fps, mbps: s.mbps, lost: 0, rttMs: rtt(started.rttMs), pad, decodeMs: s.decodeMs, size: `${s.width}×${s.height} · ${t('doğrudan görüntü')}` })
        })
        await native.start({ hevc: started.codec === 'h265', width: started.width, height: started.height })
      }

      const element: HTMLElement = native ? nativeRef.current! : system ? videoRef.current! : canvasRef.current!
      const fit = fitFor(settings.videoFormat)
      const box = element.getBoundingClientRect()
      const view: View = { width: Math.round(box.width * devicePixelRatio), height: Math.round(box.height * devicePixelRatio), fit }
      // The app's shaders run only on its own canvas; on the video path the graphics card scales.
      const options = pictureOptionsFor(settings, 'ps')
      const picture = !system && !native && pictureActive(options) ? options : undefined
      const offscreen = system || native ? undefined : canvasRef.current!.transferControlToOffscreen()
      if (system) surface = startVideoSurface(videoRef.current!, settings.framePacing)

      audio = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 })
      await audio.audioWorklet.addModule('./pcm-worklet.js')
      if (mine !== generation) return
      const player = new AudioWorkletNode(audio, 'pcm-player', { outputChannelCount: [2], processorOptions: { targetMs: settings.psAudioBufferMs } })
      const volume = audio.createGain()
      volume.gain.value = settings.audioVolume / 100
      player.connect(volume).connect(audio.destination)
      if (settings.audioOutputDevice) await (audio as any).setSinkId?.(settings.audioOutputDevice)?.catch?.(() => {})
      const channel = new MessageChannel()
      player.port.postMessage(channel.port1, [channel.port1])
      void audio.resume()

      const own = new Worker(new URL('./stream.worker.ts', import.meta.url), { type: 'module' })
      worker = own
      const command = (msg: WorkerCommand, transfer: Transferable[] = []) => own.postMessage(msg, transfer)

      own.onmessage = (e: MessageEvent<WorkerEvent>) => {
        const msg = e.data
        // A worker being closed for a reconnect may still talk; only the current one counts.
        if (worker !== own) {
          if (msg.type === 'frame') msg.frame.close()
          return
        }
        if (msg.type === 'frame') surface ? surface.push(msg.frame) : msg.frame.close()
        // With the native picture the worker carries sound and input only; the picture's news comes from the phone.
        else if (native && (msg.type === 'firstFrame' || msg.type === 'stats')) return
        else if (msg.type === 'firstFrame') pictureShown()
        else if (msg.type === 'stats') {
          const scaling = system ? t('ekran kartı büyütmesi') : msg.options ? pictureLabel(msg.options) : ''
          setStats({ fps: msg.fps, mbps: msg.mbps, lost: msg.lost, rttMs: rtt(started.rttMs), pad, decodeMs: msg.decodeMs, waitMs: msg.waitMs, gpuMs: msg.gpuMs, lightened: msg.lightened, jitterMs: msg.jitterMs, skipped: msg.skipped + (surface?.dropped() ?? 0), size: scaling ? `${msg.size} · ${scaling}` : msg.size })
        }
        // On phones the app rumbles the paired controller itself, straight from the session.
        else if (msg.type === 'rumble') psVibration && !MOBILE && rumble(msg.left, msg.right, nativeDualSense)
        else if (msg.type === 'ended') {
          if (!reconnecting) leave()
        } else if (msg.type === 'error') {
          if (msg.message === MEDIA_LOST) reconnect(t(msg.message))
          else leave(t(msg.message))
        }
      }

      command(
        { type: 'init', url: started.url, canvas: offscreen, pacing: settings.framePacing, codec: started.codec, audio: channel.port2, decoder: settings.videoDecoder, view, picture },
        offscreen ? [offscreen, channel.port2] : [channel.port2],
      )
      // The microphone goes to the console in 10 ms frames over the same socket as the controller.
      if (target && settings.psMicrophone && typeof navigator.mediaDevices?.getUserMedia === 'function') {
        try {
          const mic = await openMicrophone()
          await audio.audioWorklet.addModule('./mic-worklet.js')
          const source = audio.createMediaStreamSource(mic)
          const capture = new AudioWorkletNode(audio, 'mic-capture', { numberOfOutputs: 1, outputChannelCount: [1] })
          // Pulled through a silent gain: a node nobody listens to is not run.
          const silent = audio.createGain()
          silent.gain.value = 0
          source.connect(capture).connect(silent).connect(audio.destination)
          capture.port.onmessage = (e: MessageEvent<ArrayBuffer>) => {
            if (!micMutedRef.current) command({ type: 'input', report: e.data }, [e.data])
          }
          stopMic = () => {
            capture.port.onmessage = null
            source.disconnect()
            for (const track of mic.getTracks()) track.stop()
            setMicOn(false)
          }
          setMicOn(true)
        } catch {
          // No microphone, or permission refused: the stream goes on without one.
        }
      }

      resizer = new ResizeObserver(([entry]) => {
        // Safari reports CSS pixels only; scale those to the screen's own.
        const exact = entry.devicePixelContentBoxSize?.[0]
        const css = entry.contentBoxSize?.[0]
        const size = exact ?? (css && { inlineSize: Math.round(css.inlineSize * devicePixelRatio), blockSize: Math.round(css.blockSize * devicePixelRatio) })
        if (size) command({ type: 'view', view: { width: size.inlineSize, height: size.blockSize, fit } })
      })
      try {
        resizer.observe(element, { box: 'device-pixel-content-box' })
      } catch {
        resizer.observe(element)
      }
      stopInput = startInput((report) => command({ type: 'input', report }, [report]), nativeDualSense, {
        deadZone: settings.psDeadZone / 100,
        keyboard: settings.psKeyboard,
        buttonsByPosition: settings.psButtonsByPosition,
      })
    }

    // A try's failure counts only while it is the current one; a torn-down try fails quietly.
    function start() {
      const mine = generation
      run().catch((e: Error) => {
        if (mine === generation) failed(e)
      })
    }

    start()

    return () => {
      disposed = true
      offEvents()
      teardown()
      // The core's own reset may come after this page stopped listening: free the triggers here.
      if (MAC) void sendToDualSense(feedbackOutput(FEEDBACK.RESET, [])!)
      void window.hc.ps.stop()
      window.hc.platform.streaming(false)
    }
    // A stream lives exactly as long as this component.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <StreamShell
      platform="playstation"
      microphone={micOn ? { muted: micMuted, toggle: toggleMic } : undefined}
      profileKey={key} title={target ? target.name : game!.name} stage={stage} live={live} stats={stats} queue={queue} controller={controller} image={target ? undefined : game!.imageUrl || game!.landscapeImageUrl} onExit={() => onExit()}>
      {native ? <div ref={nativeRef} className="stream-surface stream-native" /> : system ? <video ref={videoRef} className="stream-surface" muted playsInline /> : <canvas key={surfaceKey} ref={canvasRef} className="stream-surface" />}
    </StreamShell>
  )
}
