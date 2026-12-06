// What the game asks of a DualSense, written to the controller through WebHID.
// On Windows the PlayStation core drives the controller itself; on the Mac it runs
// the phone apps' core, which has no controller driver and hands its feedback to
// the app instead (sidecar.c, "dsFeedback"). The report layout follows the Windows
// core's native/ps-core/src/dualsense_report.c. Rumble needs none of this: the
// browser plays it through the Gamepad API.

const SONY = 0x054c
const DUALSENSE = [0x0ce6, 0x0df2] // DualSense, DualSense Edge

const USB_ID = 0x02
const BT_ID = 0x31
const BT_TAG = 0x10
// Bluetooth reports carry a CRC-32 seeded with the HID transaction header.
const BT_CRC_SEED = 0xa2
const USB_SIZE = 48 // with the report id
const BT_SIZE = 78
const TRIGGER_PARAMS = 10

const SPEAKER_VOLUME = 0x64
const SPEAKER_PATH = 0x30
const SPEAKER_PREAMP = 0x02

/** Which parts of a report the controller applies; the rest it leaves as they are. */
export const OUT = { RUMBLE: 1, TRIGGERS: 2, LED: 4, LIGHTBAR_SETUP: 32, SPEAKER: 64 } as const

export interface DsOutput {
  fields: number
  rumbleLeft?: number
  rumbleRight?: number
  triggerLeftMode?: number
  triggerLeft?: ArrayLike<number>
  triggerRightMode?: number
  triggerRight?: ArrayLike<number>
  led?: ArrayLike<number>
  /** High nibble triggers, low nibble rumble; 0 is full strength. */
  intensity?: number
}

/** Kinds of feedback, as HC_FEEDBACK_* in native/ps-core/mobile/hargan_ps.h. */
export const FEEDBACK = { RESET: 0, RUMBLE: 1, TRIGGERS: 2, LIGHT: 3 } as const

export function crc32(seed: number, data: ArrayLike<number>) {
  let crc = seed >>> 0
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i]
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return crc >>> 0
}

// The part both transports share, from the first flags byte on.
function writeCommon(o: DsOutput, c: Uint8Array) {
  if (o.fields & OUT.RUMBLE) {
    c[0] |= 0x03
    c[2] = o.rumbleRight ?? 0
    c[3] = o.rumbleLeft ?? 0
  }
  if (o.fields & OUT.TRIGGERS) {
    c[0] |= 0x0c
    c[10] = o.triggerRightMode ?? 0
    c.set(Array.from(o.triggerRight ?? []).slice(0, TRIGGER_PARAMS), 11)
    c[21] = o.triggerLeftMode ?? 0
    c.set(Array.from(o.triggerLeft ?? []).slice(0, TRIGGER_PARAMS), 22)
    c[1] |= 0x40
    c[36] = o.intensity ?? 0
  }
  if (o.fields & OUT.LED) {
    c[1] |= 0x04
    c.set(Array.from(o.led ?? []).slice(0, 3), 44)
  }
  if (o.fields & OUT.LIGHTBAR_SETUP) {
    // Releases the bar from the pairing animation so colours take effect.
    c[38] |= 0x02
    c[41] = 0x02
  }
  if (o.fields & OUT.SPEAKER) {
    // Without this the controller's audio goes to its headset jack and the speaker stays silent.
    c[0] |= 0xa0
    c[1] |= 0x80
    c[5] = SPEAKER_VOLUME
    c[7] = SPEAKER_PATH
    c[37] = SPEAKER_PREAMP
  }
}

/** A whole output report: its id, and the bytes after the id as WebHID's sendReport takes them. */
export function buildOutput(o: DsOutput, bluetooth: boolean, sequence = 0): { reportId: number; data: Uint8Array<ArrayBuffer> } {
  if (!bluetooth) {
    const data = new Uint8Array(USB_SIZE - 1)
    writeCommon(o, data)
    return { reportId: USB_ID, data }
  }
  const report = new Uint8Array(BT_SIZE)
  report[0] = BT_ID
  report[1] = (sequence & 0x0f) << 4
  report[2] = BT_TAG
  writeCommon(o, report.subarray(3))
  const crc = ~crc32(crc32(0xffffffff, [BT_CRC_SEED]), report.subarray(0, BT_SIZE - 4)) >>> 0
  new DataView(report.buffer).setUint32(BT_SIZE - 4, crc, true)
  return { reportId: BT_ID, data: report.slice(1) }
}

/** The report for one piece of the core's feedback; undefined for what the browser plays itself. */
export function feedbackOutput(kind: number, data: ArrayLike<number>): DsOutput | undefined {
  if (kind === FEEDBACK.TRIGGERS && data.length >= 22) {
    const bytes = Array.from(data)
    return {
      fields: OUT.TRIGGERS,
      triggerLeftMode: bytes[0],
      triggerLeft: bytes.slice(1, 11),
      triggerRightMode: bytes[11],
      triggerRight: bytes.slice(12, 22),
    }
  }
  if (kind === FEEDBACK.LIGHT && data.length >= 3) return { fields: OUT.LED, led: Array.from(data).slice(0, 3) }
  // The stream ended: triggers free and the light bar dark, as the Windows core leaves them.
  if (kind === FEEDBACK.RESET) return { fields: OUT.TRIGGERS | OUT.LED, led: [0, 0, 0] }
  return undefined
}

interface HidCollection {
  outputReports?: { reportId: number }[]
}
interface HidDevice {
  vendorId: number
  productId: number
  opened: boolean
  collections: HidCollection[]
  open(): Promise<void>
  sendReport(id: number, data: BufferSource): Promise<void>
}

const hid = () => (navigator as Navigator & { hid?: { getDevices(): Promise<HidDevice[]> } }).hid

// The main process grants DualSense controllers to the app (index.ts), so no prompt is needed.
async function controller() {
  const devices = (await hid()?.getDevices().catch(() => [] as HidDevice[])) ?? []
  const device = devices.find((d) => d.vendorId === SONY && DUALSENSE.includes(d.productId))
  if (!device) return undefined
  if (!device.opened) await device.open()
  // Over Bluetooth the controller's descriptor lists report 0x31 for output; over USB, 0x02.
  const bluetooth = device.collections.some((c) => c.outputReports?.some((r) => r.reportId === BT_ID))
  return { device, bluetooth }
}

let sequence = 0
let lightbarReleased = false

/** Writes one report to the first DualSense; false when there is none or it refused. */
export async function sendToDualSense(output: DsOutput): Promise<boolean> {
  try {
    const found = await controller()
    if (!found) return false
    if (!lightbarReleased) {
      lightbarReleased = true
      output = { ...output, fields: output.fields | OUT.LIGHTBAR_SETUP }
    }
    const { reportId, data } = buildOutput(output, found.bluetooth, sequence++)
    await found.device.sendReport(reportId, data)
    return true
  } catch {
    return false
  }
}

/** Sends the controller's sound to its speaker. Its audio device exists over USB only. */
export async function routeDualSenseSpeakerHid(): Promise<boolean> {
  const found = await controller().catch(() => undefined)
  if (!found || found.bluetooth) return false
  return sendToDualSense({ fields: OUT.SPEAKER })
}
