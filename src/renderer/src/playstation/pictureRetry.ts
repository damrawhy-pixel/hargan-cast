// Remote Play: what to give up when a console cannot start the picture, and
// remembering, per console, what it took last time, so the next stream starts
// there instead of being refused again (each refusal costs about six seconds).

import type { AppSettings } from '../../../shared/settings'

/** What one try asked the console for. */
export interface Asked {
  hdr: boolean
  hevc: boolean
  resolution: number
}

/** What has been given up so far: HDR, HEVC, or a resolution cap. */
export interface Lowered {
  hdr: boolean
  hevc: boolean
  cap?: number
}

export const nothingLowered = (): Lowered => ({ hdr: false, hevc: false })

export const isLowered = (l: Lowered) => l.hdr || l.hevc || l.cap !== undefined

/**
 * One step down from what the last try asked for: HDR first, then anything above
 * 1080p, then HEVC, then 720p. Undefined when there is nothing left to give up.
 */
export function lowerStep(asked: Asked, lowered: Lowered): Lowered | undefined {
  if (asked.hdr) return { ...lowered, hdr: true }
  if (asked.resolution > 1080) return { ...lowered, cap: 1080 }
  if (asked.hevc) return { ...lowered, hevc: true }
  if (asked.resolution > 720) return { ...lowered, cap: 720 }
  return undefined
}

const STORE = 'hc.ps.remotePicture'

// The settings a remembered step answers to; change any of them and it no longer applies.
const signature = (s: AppSettings) => `${s.psHdr}|${s.psCodec}|${s.psRemoteResolution}`

type Memory = Record<string, { settings: string; lowered: Lowered }>

function read(storage: Storage): Memory {
  try {
    const parsed = JSON.parse(storage.getItem(STORE) ?? '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Memory) : {}
  } catch {
    return {}
  }
}

/** What this console took last time with these same settings, or nothing lowered. */
export function rememberedPicture(consoleId: string, settings: AppSettings, storage: Storage = localStorage): Lowered {
  const entry = read(storage)[consoleId]
  if (!entry || entry.settings !== signature(settings) || typeof entry.lowered !== 'object') return nothingLowered()
  const { hdr, hevc, cap } = entry.lowered
  return { hdr: hdr === true, hevc: hevc === true, cap: cap === 720 || cap === 1080 ? cap : undefined }
}

/** Called once a picture shows: keeps what worked, or forgets a step that was not needed. */
export function rememberPicture(consoleId: string, settings: AppSettings, lowered: Lowered, storage: Storage = localStorage) {
  const memory = read(storage)
  if (isLowered(lowered)) memory[consoleId] = { settings: signature(settings), lowered }
  else delete memory[consoleId]
  try {
    storage.setItem(STORE, JSON.stringify(memory))
  } catch {
    // A full storage only costs the next stream its few seconds.
  }
}
