import { describe, expect, it } from 'vitest'
import { remoteStreamArgs } from '../../src/main/playstation/common'
import { isLowered, lowerStep, nothingLowered, rememberedPicture, rememberPicture } from '../../src/renderer/src/playstation/pictureRetry'
import { DEFAULT_SETTINGS, sanitizeSettings } from '../../src/shared/settings'

class MemoryStorage {
  private items = new Map<string, string>()
  getItem = (k: string) => this.items.get(k) ?? null
  setItem = (k: string, v: string) => void this.items.set(k, v)
  removeItem = (k: string) => void this.items.delete(k)
  clear = () => this.items.clear()
  key = () => null
  get length() {
    return this.items.size
  }
}
const storage = () => new MemoryStorage() as unknown as Storage
const ps5 = { address: '192.168.0.11', ps5: true }

describe('Remote Play picture retries', () => {
  it('gives up HDR, then HEVC, then 1080p, and then nothing more', () => {
    let lowered = nothingLowered()
    const steps: string[] = []
    const asked = () => ({ hdr: !lowered.hdr, hevc: !lowered.hevc, resolution: lowered.cap ?? 1080 })
    for (;;) {
      const next = lowerStep(asked(), lowered)
      if (!next) break
      steps.push(JSON.stringify(next))
      lowered = next
    }
    expect(steps).toEqual([
      JSON.stringify({ hdr: true, hevc: false }),
      JSON.stringify({ hdr: true, hevc: true }),
      JSON.stringify({ hdr: true, hevc: true, cap: 720 }),
    ])
  })

  it('only gives up what the last try asked for', () => {
    // No HDR screen: HDR was never asked, so HEVC is the first thing to go.
    expect(lowerStep({ hdr: false, hevc: true, resolution: 1080 }, nothingLowered())).toEqual({ hdr: false, hevc: true })
    expect(lowerStep({ hdr: false, hevc: false, resolution: 720 }, nothingLowered())).toBeUndefined()
  })

  it('remembers what a console took, for the same settings only', () => {
    const s = storage()
    const lowered = { hdr: true, hevc: false }
    rememberPicture('ps5-a', DEFAULT_SETTINGS, lowered, s)
    expect(rememberedPicture('ps5-a', DEFAULT_SETTINGS, s)).toEqual({ hdr: true, hevc: false, cap: undefined })
    expect(isLowered(rememberedPicture('ps5-b', DEFAULT_SETTINGS, s))).toBe(false)
    // Turning HDR off and on again in the settings asks the console afresh.
    expect(isLowered(rememberedPicture('ps5-a', { ...DEFAULT_SETTINGS, psHdr: false }, s))).toBe(false)
    // A stream that needed nothing lowered forgets the old step.
    rememberPicture('ps5-a', DEFAULT_SETTINGS, nothingLowered(), s)
    expect(isLowered(rememberedPicture('ps5-a', DEFAULT_SETTINGS, s))).toBe(false)
  })

  it('ignores a broken memory', () => {
    const s = storage()
    s.setItem('hc.ps.remotePicture', '{not json')
    expect(rememberedPicture('ps5-a', DEFAULT_SETTINGS, s)).toEqual(nothingLowered())
    s.setItem('hc.ps.remotePicture', JSON.stringify({ 'ps5-a': { settings: 'true|auto|1080', lowered: { hdr: 'yes', cap: 4000 } } }))
    expect(rememberedPicture('ps5-a', DEFAULT_SETTINGS, s)).toEqual({ hdr: false, hevc: false, cap: undefined })
  })
})

describe('Remote Play bit rate', () => {
  it('asks twice as much on a cable, unless the user set one', () => {
    expect(remoteStreamArgs(ps5, { hevc: true }, DEFAULT_SETTINGS).bitrate).toBe(15000)
    expect(remoteStreamArgs(ps5, { hevc: true }, DEFAULT_SETTINGS, true).bitrate).toBe(30000)
    expect(remoteStreamArgs(ps5, { hevc: true }, { ...DEFAULT_SETTINGS, psRemoteResolution: 720 }, true).bitrate).toBe(20000)
    expect(remoteStreamArgs(ps5, { hevc: true }, { ...DEFAULT_SETTINGS, psRemoteBitrate: 10000 }, true).bitrate).toBe(10000)
  })

  it('lets a console keep its own frame rate', () => {
    const clean = sanitizeSettings({ gameProfiles: { 'console:abc': { psRemoteFps: 30, psRemoteResolution: 540 } } })
    expect(clean.gameProfiles?.['console:abc']).toEqual({ psRemoteFps: 30, psRemoteResolution: 540 })
  })
})

describe('DualSense settings for the core', () => {
  it('accepts only two button indexes or none for the Edge back buttons', () => {
    expect(sanitizeSettings({ psEdgeBack: '0,-1' }).psEdgeBack).toBe('0,-1')
    expect(sanitizeSettings({ psEdgeBack: '17,16' }).psEdgeBack).toBe('17,16')
    expect(sanitizeSettings({ psEdgeBack: '' }).psEdgeBack).toBe('')
    expect(sanitizeSettings({ psEdgeBack: '18,0' }).psEdgeBack).toBeUndefined()
    expect(sanitizeSettings({ psEdgeBack: '1,2,3' }).psEdgeBack).toBeUndefined()
  })

  it('sends the Edge back buttons and the Bluetooth haptics choice with every stream', () => {
    const args = remoteStreamArgs(ps5, { hevc: true }, { ...DEFAULT_SETTINGS, psEdgeBack: '0,1', psBtHaptics: true })
    expect(args).toMatchObject({ edgeBack: '0,1', btHaptics: true })
    expect(remoteStreamArgs(ps5, { hevc: true }, DEFAULT_SETTINGS)).toMatchObject({ edgeBack: '', btHaptics: false })
  })
})
