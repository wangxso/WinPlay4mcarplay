/**
 * hid — CarPlay multitouch HID device + report encoding.
 *
 * The accessory declares a touchscreen digitizer in /info's hidDevices and
 * delivers touch to the phone as HID reports wrapped in a "hidSendReport"
 * command over the event connection. The descriptor declares two Finger logical
 * collections, each carrying an
 * 8-bit Transducer Index, a 1-bit Touch (+7 pad), and absolute 16-bit X/Y. The
 * transducer index is the fixed slot number (0, 1); the phone tracks a finger by
 * the slot it consistently reports in. Report per finger: [index][touch][X LE][Y LE].
 */

import type { PlistValue } from './bplist'

/** Stable identifiers for our HID devices (hex, matches the "uuid" cmd field). */
export const TOUCH_HID_UID = 0x2a2a2a2a
export const KNOB_HID_UID = 0x2a2a2a2b
export const MEDIA_HID_UID = 0x2a2a2a2c
export const TELEPHONY_HID_UID = 0x2a2a2a2d

/** Number of simultaneous contacts (2 covers pinch-zoom and rotate). */
export const TOUCH_CONTACTS = 2

/** Bytes per finger in the input report: index, touch(+pad), X(16), Y(16). */
const BYTES_PER_FINGER = 6

/** One Finger logical collection. */
function fingerCollection(xMax: number, yMax: number): number[] {
  return [
    0x05,
    0x0d, //   Usage Page (Digitizers)
    0x09,
    0x22, //   Usage (Finger)
    0xa1,
    0x02, //   Collection (Logical)
    0x09,
    0x38, //     Usage (Transducer Index)
    0x75,
    0x08, //     Report Size (8)
    0x95,
    0x01, //     Report Count (1)
    0x81,
    0x02, //     Input (Data,Var,Abs)
    0x15,
    0x00, //     Logical Minimum (0)
    0x25,
    0x01, //     Logical Maximum (1)
    0x09,
    0x33, //     Usage (Touch)
    0x75,
    0x01, //     Report Size (1)
    0x95,
    0x01, //     Report Count (1)
    0x81,
    0x02, //     Input (Data,Var,Abs)
    0x95,
    0x07, //     Report Count (7)
    0x81,
    0x03, //     Input (Cnst,Var,Abs) — padding
    0x05,
    0x01, //     Usage Page (Generic Desktop)
    0x26,
    xMax & 0xff,
    (xMax >> 8) & 0xff, // Logical Maximum (xMax)
    0x09,
    0x30, //     Usage (X)
    0x75,
    0x10, //     Report Size (16)
    0x95,
    0x01, //     Report Count (1)
    0x81,
    0x02, //     Input (Data,Var,Abs)
    0x26,
    yMax & 0xff,
    (yMax >> 8) & 0xff, // Logical Maximum (yMax)
    0x09,
    0x31, //     Usage (Y)
    0x81,
    0x02, //     Input (Data,Var,Abs)
    0xc0 //   End Collection
  ]
}

function multitouchDescriptor(xMax: number, yMax: number, contacts = TOUCH_CONTACTS): Buffer {
  const bytes: number[] = [
    0x05,
    0x0d, // Usage Page (Digitizers)
    0x09,
    0x04, // Usage (Touch Screen)
    0xa1,
    0x01 // Collection (Application)
  ]
  for (let i = 0; i < contacts; i++) bytes.push(...fingerCollection(xMax, yMax))
  bytes.push(0xc0) // End Collection
  return Buffer.from(bytes)
}

/** The hidDevices entry for /info, sized to the display and linked to its UUID. */
export function touchHidDevice(xMax: number, yMax: number, displayUuid: string, contacts = TOUCH_CONTACTS): PlistValue {
  return {
    hidProductID: 1,
    hidVendorID: 2,
    hidCountryCode: 0,
    uuid: TOUCH_HID_UID.toString(16),
    name: 'WinPlay Touchscreen',
    displayUUID: displayUuid,
    hidDescriptor: multitouchDescriptor(xMax, yMax, contacts)
  }
}

export interface Contact {
  id: number
  x: number
  y: number
  down: boolean
}

/**
 * Encode a multitouch input report: TOUCH_CONTACTS finger slots, absolute pixels.
 * Each slot writes its fixed transducer index (the slot number) then the touch
 * bit and X/Y.
 */
export function touchReport(contacts: Contact[]): Buffer {
  const r = Buffer.alloc(BYTES_PER_FINGER * TOUCH_CONTACTS)
  for (let i = 0; i < TOUCH_CONTACTS; i++) {
    const c = contacts[i]
    const off = i * BYTES_PER_FINGER
    r[off] = i // transducer index = fixed slot number
    if (!c) continue
    r[off + 1] = c.down ? 0x01 : 0x00
    r.writeUInt16LE(Math.max(0, Math.round(c.x)), off + 2)
    r.writeUInt16LE(Math.max(0, Math.round(c.y)), off + 4)
  }
  return r
}

const knobDescriptor = Buffer.from([
  0x05,
  0x01, // Usage Page (Generic Desktop)
  0x09,
  0x08, // Usage (MultiAxisController)
  0xa1,
  0x01, // Collection (Application)
  0x05,
  0x09, // Usage Page (Button)
  0x09,
  0x01, // Usage (Button 1 — primary/trigger)
  0x15,
  0x00, // Logical Minimum (0)
  0x25,
  0x01, // Logical Maximum (1)
  0x75,
  0x01, // Report Size (1)
  0x95,
  0x01, // Report Count (1)
  0x81,
  0x02, // Input (Data,Var,Abs) — bit0 Select
  0x05,
  0x0c, // Usage Page (Consumer)
  0x0a,
  0x23,
  0x02, // Usage (AC Home)
  0x0a,
  0x24,
  0x02, // Usage (AC Back)
  0x95,
  0x02, // Report Count (2)
  0x81,
  0x02, // Input (Data,Var,Abs) — bit1 Home, bit2 Back
  0x95,
  0x05, // Report Count (5)
  0x81,
  0x01, // Input (Constant) — pad bits 3-7
  0x05,
  0x01, // Usage Page (Generic Desktop)
  0x09,
  0x01, // Usage (Pointer)
  0xa1,
  0x00, // Collection (Physical)
  0x09,
  0x30, // Usage (X)
  0x09,
  0x31, // Usage (Y)
  0x15,
  0x81, // Logical Minimum (-127)
  0x25,
  0x7f, // Logical Maximum (127)
  0x75,
  0x08, // Report Size (8)
  0x95,
  0x02, // Report Count (2)
  0x81,
  0x02, // Input (Data,Var,Abs) — X, Y
  0xc0, // End Collection
  0x09,
  0x38, // Usage (Wheel)
  0x15,
  0x81, // Logical Minimum (-127)
  0x25,
  0x7f, // Logical Maximum (127)
  0x75,
  0x08, // Report Size (8)
  0x95,
  0x01, // Report Count (1)
  0x81,
  0x06, // Input (Data,Var,Rel) — Wheel
  0xc0 // End Collection
])

const mediaDescriptor = Buffer.from([
  0x05,
  0x0c, // Usage Page (Consumer)
  0x09,
  0x01, // Usage (Consumer Control)
  0xa1,
  0x01, // Collection (Application)
  0x15,
  0x00, // Logical Minimum (0)
  0x25,
  0x06, // Logical Maximum (6)
  0x05,
  0x0c, // Usage Page (Consumer)
  0x0a,
  0x00,
  0x00, // Usage (Unassigned) — index 0
  0x0a,
  0xb0,
  0x00, // Usage (Play) — 1
  0x0a,
  0xb1,
  0x00, // Usage (Pause) — 2
  0x0a,
  0xcd,
  0x00, // Usage (Play/Pause) — 3
  0x0a,
  0xb5,
  0x00, // Usage (Scan Next Track) — 4
  0x0a,
  0xb6,
  0x00, // Usage (Scan Previous Track) — 5
  0x0a,
  0x9e,
  0x02, // Usage (AC Navigation Guidance) — 6
  0x75,
  0x08, // Report Size (8)
  0x95,
  0x01, // Report Count (1)
  0x81,
  0x00, // Input (Data,Array,Abs)
  0xc0 // End Collection
])

const telephonyDescriptor = Buffer.from([
  0x05,
  0x0b, // Usage Page (Telephony)
  0x09,
  0x07, // Usage (Telephony Keypad)
  0xa1,
  0x01, // Collection (Application)
  0x15,
  0x00, // Logical Minimum (0)
  0x25,
  0x11, // Logical Maximum (17)
  0x05,
  0x0b, // Usage Page (Telephony)
  0x09,
  0x00, // Usage (Unassigned) — index 0
  0x09,
  0x20, // Usage (Hook Switch) — 1
  0x09,
  0x21, // Usage (Flash) — 2
  0x09,
  0x26, // Usage (Drop) — 3
  0x09,
  0x2f, // Usage (Mute) — 4
  0x09,
  0xb0, // Usage (Phone Key 0) — 5
  0x09,
  0xb1, // Usage (Phone Key 1) — 6
  0x09,
  0xb2, // Usage (Phone Key 2) — 7
  0x09,
  0xb3, // Usage (Phone Key 3) — 8
  0x09,
  0xb4, // Usage (Phone Key 4) — 9
  0x09,
  0xb5, // Usage (Phone Key 5) — 10
  0x09,
  0xb6, // Usage (Phone Key 6) — 11
  0x09,
  0xb7, // Usage (Phone Key 7) — 12
  0x09,
  0xb8, // Usage (Phone Key 8) — 13
  0x09,
  0xb9, // Usage (Phone Key 9) — 14
  0x09,
  0xba, // Usage (Phone Key Star) — 15
  0x09,
  0xbb, // Usage (Phone Key Pound) — 16
  0x05,
  0x07, // Usage Page (Keyboard/Keypad)
  0x09,
  0x2a, // Usage (Keyboard DELETE) — 17
  0x75,
  0x08, // Report Size (8)
  0x95,
  0x01, // Report Count (1)
  0x81,
  0x00, // Input (Data,Array,Abs)
  0xc0 // End Collection
])

function hidDeviceEntry(
  uid: number,
  name: string,
  descriptor: Buffer,
  displayUuid: string
): PlistValue {
  return {
    hidProductID: 1,
    hidVendorID: 2,
    hidCountryCode: 0,
    uuid: uid.toString(16),
    name,
    displayUUID: displayUuid,
    hidDescriptor: descriptor
  }
}

export function knobHidDevice(displayUuid: string): PlistValue {
  return hidDeviceEntry(KNOB_HID_UID, 'WinPlay Knob', knobDescriptor, displayUuid)
}

export function mediaHidDevice(displayUuid: string): PlistValue {
  return hidDeviceEntry(MEDIA_HID_UID, 'WinPlay Media', mediaDescriptor, displayUuid)
}

export function telephonyHidDevice(displayUuid: string): PlistValue {
  return hidDeviceEntry(TELEPHONY_HID_UID, 'WinPlay Telephony', telephonyDescriptor, displayUuid)
}

export interface KnobState {
  select?: boolean
  home?: boolean
  back?: boolean
  x?: number
  y?: number
  wheel?: number
}

function clampAxis(v: number): number {
  const n = Math.round(v)
  return n < -127 ? -127 : n > 127 ? 127 : n
}

export function knobReport(s: KnobState): Buffer {
  const r = Buffer.alloc(4)
  r[0] = (s.select ? 0x01 : 0) | (s.home ? 0x02 : 0) | (s.back ? 0x04 : 0)
  r.writeInt8(clampAxis(s.x ?? 0), 1)
  r.writeInt8(clampAxis(s.y ?? 0), 2)
  r.writeInt8(clampAxis(s.wheel ?? 0), 3)
  return r
}

export function mediaReport(index: number): Buffer {
  return Buffer.from([index & 0xff])
}

export function telephonyReport(index: number): Buffer {
  return Buffer.from([index & 0xff])
}

export interface HidReportLayout {
  inputReportBytes: number
  inputReportBytesById: Record<number, number>
  contactCount: number
  xMaximum: number
  yMaximum: number
  usagePages: number[]
}

/** Parse short and long HID items to discover the input report sizes and touch axes. */
export function parseHidReportDescriptor(descriptor: Buffer): HidReportLayout {
  let offset = 0
  let usagePage = 0
  let logicalMinimum = 0
  let logicalMaximum = 0
  let reportSize = 0
  let reportCount = 0
  let reportId = 0
  let localUsages: number[] = []
  let usageMinimum: number | undefined
  const globalStack: Array<{ usagePage: number; logicalMinimum: number; logicalMaximum: number; reportSize: number; reportCount: number; reportId: number }> = []
  const bitsById = new Map<number, number>()
  const pages = new Set<number>()
  let contactCount = 0
  let xMaximum = 0
  let yMaximum = 0
  while (offset < descriptor.length) {
    const prefix = descriptor[offset++]
    if (prefix === 0xfe) {
      if (offset + 2 > descriptor.length) throw new Error('truncated HID long item')
      const length = descriptor[offset]
      offset += 2
      if (offset + length > descriptor.length) throw new Error('truncated HID long item payload')
      offset += length
      continue
    }
    const sizeCode = prefix & 0x03
    const size = sizeCode === 3 ? 4 : sizeCode
    const type = (prefix >> 2) & 0x03
    const tag = (prefix >> 4) & 0x0f
    if (offset + size > descriptor.length) throw new Error('truncated HID short item')
    let unsigned = 0
    for (let index = 0; index < size; index++) unsigned |= descriptor[offset + index] << (8 * index)
    offset += size
    const signed = size ? (unsigned & (1 << (size * 8 - 1)) ? unsigned - 2 ** (size * 8) : unsigned) : 0

    if (type === 1) {
      if (tag === 0) { usagePage = unsigned; pages.add(usagePage) }
      else if (tag === 1) logicalMinimum = signed
      else if (tag === 2) logicalMaximum = logicalMinimum < 0 ? signed : unsigned
      else if (tag === 7) reportSize = unsigned
      else if (tag === 8) reportId = unsigned
      else if (tag === 9) reportCount = unsigned
      else if (tag === 10) globalStack.push({ usagePage, logicalMinimum, logicalMaximum, reportSize, reportCount, reportId })
      else if (tag === 11) {
        const previous = globalStack.pop()
        if (previous) ({ usagePage, logicalMinimum, logicalMaximum, reportSize, reportCount, reportId } = previous)
      }
    } else if (type === 2) {
      if (tag === 0) localUsages.push(unsigned & 0xffff)
      else if (tag === 1) usageMinimum = unsigned & 0xffff
      else if (tag === 2) {
        const first = usageMinimum ?? (unsigned & 0xffff)
        const last = unsigned & 0xffff
        for (let usage = first; usage <= last && localUsages.length < 256; usage++) localUsages.push(usage)
        usageMinimum = undefined
      }
    } else if (type === 0) {
      if (tag === 10) {
        const collectionUsage = localUsages[0]
        if (usagePage === 0x0d && collectionUsage === 0x22) contactCount++
        localUsages = []
        usageMinimum = undefined
      } else if (tag === 8) {
        const bits = reportSize * reportCount
        bitsById.set(reportId, (bitsById.get(reportId) ?? 0) + bits)
        if (usagePage === 0x01 && localUsages.includes(0x30)) xMaximum = Math.max(xMaximum, logicalMaximum)
        if (usagePage === 0x01 && localUsages.includes(0x31)) yMaximum = Math.max(yMaximum, logicalMaximum)
        localUsages = []
        usageMinimum = undefined
      } else if (tag === 9 || tag === 11) {
        localUsages = []
        usageMinimum = undefined
      }
    }
  }
  if (!bitsById.size) throw new Error('HID descriptor declares no input report')
  const inputReportBytesById: Record<number, number> = {}
  let inputReportBytes = 0
  for (const [id, bits] of bitsById) {
    const bytes = Math.ceil(bits / 8) + (id === 0 ? 0 : 1)
    inputReportBytesById[id] = bytes
    inputReportBytes = Math.max(inputReportBytes, bytes)
  }
  return { inputReportBytes, inputReportBytesById, contactCount, xMaximum, yMaximum, usagePages: [...pages] }
}

/** Build the selected profile's descriptor bytes. Custom hex descriptors pass through untouched. */
export function profileHidDescriptor(device: { kind: string; maxContacts?: number; descriptorHex?: string }, width: number, height: number): Buffer {
  if (device.kind === 'multitouch' || device.kind === 'single-touch') {
    const contacts = device.kind === 'single-touch' ? 1 : Math.max(1, Math.min(10, device.maxContacts ?? TOUCH_CONTACTS))
    return multitouchDescriptor(Math.max(1, width - 1), Math.max(1, height - 1), contacts)
  }
  if (device.kind === 'rotary') return knobDescriptor
  if (device.kind === 'media') return mediaDescriptor
  if (device.kind === 'telephony') return telephonyDescriptor
  if (device.kind === 'custom' && device.descriptorHex) return Buffer.from(device.descriptorHex, 'hex')
  throw new Error(`unsupported HID descriptor kind '${device.kind}'`)
}

export function profileHidDeviceEntry(
  device: { uuid: string; name: string; kind: string; maxContacts?: number; descriptorHex?: string },
  displayUuid: string | undefined,
  width: number,
  height: number
): PlistValue {
  const descriptor = profileHidDescriptor(device, width, height)
  parseHidReportDescriptor(descriptor)
  return {
    hidProductID: 1,
    hidVendorID: 2,
    hidCountryCode: 0,
    uuid: device.uuid.toLowerCase(),
    name: device.name,
    ...(displayUuid ? { displayUUID: displayUuid } : {}),
    hidDescriptor: descriptor
  }
}

export function touchReportFromLayout(contacts: Contact[], layout: HidReportLayout): Buffer {
  const count = Math.max(1, Math.min(10, layout.contactCount || TOUCH_CONTACTS))
  const report = Buffer.alloc(count * BYTES_PER_FINGER)
  for (let index = 0; index < count; index++) {
    const contact = contacts[index]
    const offset = index * BYTES_PER_FINGER
    report[offset] = contact?.id ?? index
    report[offset + 1] = contact?.down ? 1 : 0
    const maxX = layout.xMaximum || 0xffff
    const maxY = layout.yMaximum || 0xffff
    const x = Math.min(maxX, Math.max(0, Math.round(contact?.x ?? 0)))
    const y = Math.min(maxY, Math.max(0, Math.round(contact?.y ?? 0)))
    report.writeUInt16LE(Math.min(0xffff, x), offset + 2)
    report.writeUInt16LE(Math.min(0xffff, y), offset + 4)
  }
  return report
}

export function mapNormalizedTouch(
  x: number,
  y: number,
  display: { widthPixels: number; heightPixels: number },
  insets?: { top: number; bottom: number; left: number; right: number }
): { x: number; y: number } {
  const area = insets ?? { top: 0, bottom: 0, left: 0, right: 0 }
  const width = display.widthPixels - area.left - area.right
  const height = display.heightPixels - area.top - area.bottom
  const nx = Math.min(1, Math.max(0, Number.isFinite(x) ? x : 0))
  const ny = Math.min(1, Math.max(0, Number.isFinite(y) ? y : 0))
  return {
    x: Math.round(area.left + nx * Math.max(0, width - 1)),
    y: Math.round(area.top + ny * Math.max(0, height - 1))
  }
}
