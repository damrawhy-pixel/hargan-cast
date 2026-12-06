import { describe, expect, it } from 'vitest'
import { buildOutput, crc32, FEEDBACK, feedbackOutput, OUT, type DsOutput } from '../../src/renderer/src/lib/dsOutput'

// Reports from the Windows core's own builder (native/ps-core/src/dualsense_report.c),
// printed by a small C program for these same inputs: the Mac path must write the
// controller exactly the bytes Windows does.
const C_REPORTS = {
  usb_triggers: '020c40000000000000000021a0a1a2a3a4a5a6a7a8a9260102030405060708090a000000000000000000000000000000',
  bt_triggers:
    '3150100c40000000000000000021a0a1a2a3a4a5a6a7a8a9260102030405060708090a00000000000000000000000000000000000000000000000000000000000000000000000000000077db42ad',
  usb_led: '020004000000000000000000000000000000000000000000000000000000000000000000000000020000020000102030',
  bt_led:
    '31f01000040000000000000000000000000000000000000000000000000000000000000000000000000200000200001020300000000000000000000000000000000000000000000000002c138249',
  usb_speaker: '02a080000000640030000000000000000000000000000000000000000000000000000000000002000000000000000000',
}

const hex = ({ reportId, data }: { reportId: number; data: Uint8Array }) =>
  [reportId, ...data].map((b) => b.toString(16).padStart(2, '0')).join('')

const triggers: DsOutput = {
  fields: OUT.TRIGGERS,
  triggerLeftMode: 0x26,
  triggerLeft: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  triggerRightMode: 0x21,
  triggerRight: [0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9],
}
const led: DsOutput = { fields: OUT.LED | OUT.LIGHTBAR_SETUP, led: [0x10, 0x20, 0x30] }

describe('DualSense output reports', () => {
  it('match the Windows core over USB', () => {
    expect(hex(buildOutput(triggers, false))).toBe(C_REPORTS.usb_triggers)
    expect(hex(buildOutput(led, false))).toBe(C_REPORTS.usb_led)
    expect(hex(buildOutput({ fields: OUT.SPEAKER }, false))).toBe(C_REPORTS.usb_speaker)
  })

  it('match the Windows core over Bluetooth, sequence and checksum included', () => {
    expect(hex(buildOutput(triggers, true, 5))).toBe(C_REPORTS.bt_triggers)
    expect(hex(buildOutput(led, true, 15))).toBe(C_REPORTS.bt_led)
  })

  it('checksum is the standard CRC-32 of the header and the report', () => {
    const { reportId, data } = buildOutput(led, true, 3)
    const body = [0xa2, reportId, ...data.slice(0, data.length - 4)]
    const stored = new DataView(data.buffer, data.byteOffset).getUint32(data.length - 4, true)
    expect(stored).toBe(~crc32(0xffffffff, body) >>> 0)
  })
})

describe('feedbackOutput', () => {
  it('turns the core trigger bytes into both triggers', () => {
    const bytes = [0x26, ...triggers.triggerLeft!, 0x21, ...triggers.triggerRight!]
    expect(hex(buildOutput(feedbackOutput(FEEDBACK.TRIGGERS, bytes)!, false))).toBe(C_REPORTS.usb_triggers)
  })

  it('sets the light bar and leaves rumble to the browser', () => {
    expect(feedbackOutput(FEEDBACK.LIGHT, [1, 2, 3])).toEqual({ fields: OUT.LED, led: [1, 2, 3] })
    expect(feedbackOutput(FEEDBACK.RUMBLE, [200, 100])).toBeUndefined()
  })

  it('frees the triggers and darkens the bar when the stream ends', () => {
    const { data } = buildOutput(feedbackOutput(FEEDBACK.RESET, [])!, false)
    expect(data[0] & 0x0c).toBe(0x0c)
    expect([...data.slice(10, 32)].every((b) => b === 0)).toBe(true)
    expect(data[1] & 0x04).toBe(0x04)
    expect([...data.slice(44, 47)]).toEqual([0, 0, 0])
  })
})
