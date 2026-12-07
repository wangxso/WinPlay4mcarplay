/**
 * nalu — read CarPlay's VideoConfig atom.
 *
 * The config arrives as an avcC/hvcC record (sometimes wrapped in a box or an
 * hvc1/avc1 sample entry). It is handed to the pipeline as codec_data so the parser
 * reads the parameter sets; frames stay length-prefixed and are never decoded or
 * rewritten here.
 */

/** An avcC atom starts [1][profile][compat][level][fc|len][e0|numSPS][spsLen][SPS…]; the SPS NAL type is 7. */
function looksLikeAvcC(a: Buffer): boolean {
  if (a.length < 9) return false
  if ((a[5] & 0x1f) < 1) return false // numOfSPS
  const spsLen = a.readUInt16BE(6)
  if (8 + spsLen > a.length) return false
  return (a[8] & 0x1f) === 7 // H.264 SPS NAL unit type
}

/**
 * Locate the avcC/hvcC record in a VideoConfig payload and return it verbatim as the
 * decoder's codec_data, with the detected codec (the phone may pick H.264 even when H.265
 * is offered). The payload is either a bare record, a direct box ([size]['avcC'|'hvcC']
 * [record]), or an 'hvc1'/'avc1' sample entry with the box nested inside; the record starts
 * right after the avcC/hvcC fourcc wherever it sits.
 */
export function configToCodecData(payload: Buffer): { codec: 'h264' | 'h265'; codecData: Buffer } {
  for (let i = 4; i + 4 <= payload.length; i++) {
    const cc = payload.toString('ascii', i, i + 4)
    if (cc === 'hvcC') return { codec: 'h265', codecData: payload.subarray(i + 4) }
    if (cc === 'avcC') return { codec: 'h264', codecData: payload.subarray(i + 4) }
  }
  if (looksLikeAvcC(payload)) return { codec: 'h264', codecData: payload }
  return { codec: 'h265', codecData: payload }
}

type H264Info = { width?: number; height?: number; containsBFrame: boolean; isIdr: boolean; hasSpsBeforeIdr: boolean; hasPpsBeforeIdr: boolean }

function nalUnits(data: Buffer, lengthSize = 4): Buffer[] {
  const units: Buffer[] = []
  // The receiver uses length-prefixed AVC access units. Keep Annex-B support for
  // captured fixtures and hand-written protocol samples.
  let startCode = -1
  for (let i = 0; i + 3 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) { startCode = i; break }
    if (i + 4 < data.length && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) { startCode = i; break }
  }
  if (startCode >= 0) {
    let offset = startCode
    while (offset < data.length) {
      let prefix = 3
      if (data[offset] === 0 && data[offset + 1] === 0 && data[offset + 2] === 0 && data[offset + 3] === 1) prefix = 4
      else if (!(data[offset] === 0 && data[offset + 1] === 0 && data[offset + 2] === 1)) { offset++; continue }
      const begin = offset + prefix
      let end = begin
      while (end + 3 < data.length && !(data[end] === 0 && data[end + 1] === 0 && (data[end + 2] === 1 || (data[end + 2] === 0 && data[end + 3] === 1)))) end++
      if (end + 3 >= data.length) end = data.length
      if (end > begin) units.push(data.subarray(begin, end))
      offset = end
    }
    if (units.length) return units
  }
  for (let offset = 0; offset + lengthSize <= data.length;) {
    let size = 0
    for (let i = 0; i < lengthSize; i++) size = size * 256 + data[offset + i]
    offset += lengthSize
    if (size < 1 || offset + size > data.length) return []
    units.push(data.subarray(offset, offset + size))
    offset += size
  }
  return units
}

function rbsp(nal: Buffer): Buffer {
  const out: number[] = []
  let zeros = 0
  for (const byte of nal.subarray(1)) {
    if (zeros >= 2 && byte === 3) { zeros = 0; continue }
    out.push(byte)
    zeros = byte === 0 ? zeros + 1 : 0
  }
  return Buffer.from(out)
}

class BitReader {
  private bit = 0
  constructor(private readonly bytes: Buffer) {}
  read(count: number): number {
    if (count < 0 || count > 32 || this.bit + count > this.bytes.length * 8) throw new Error('truncated H.264 syntax')
    let value = 0
    for (let i = 0; i < count; i++, this.bit++) value = (value * 2) + ((this.bytes[this.bit >> 3] >> (7 - (this.bit & 7))) & 1)
    return value
  }
  ue(): number {
    let zeros = 0
    while (this.read(1) === 0) { if (++zeros > 31) throw new Error('invalid H.264 Exp-Golomb value') }
    return zeros ? (2 ** zeros - 1) + this.read(zeros) : 0
  }
  se(): number { const code = this.ue(); return code & 1 ? (code + 1) >> 1 : -(code >> 1) }
}

function parseSpsDimensions(nal: Buffer): { width: number; height: number } | undefined {
  try {
    const bits = new BitReader(rbsp(nal))
    const profile = bits.read(8)
    bits.read(8); bits.read(8); bits.ue()
    let chromaFormat = 1
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
      chromaFormat = bits.ue()
      if (chromaFormat === 3) bits.read(1)
      bits.ue(); bits.ue(); bits.read(1)
      if (bits.read(1)) {
        const count = chromaFormat === 3 ? 12 : 8
        for (let i = 0; i < count; i++) if (bits.read(1)) {
          let last = 8, next = 8
          const size = i < 6 ? 16 : 64
          for (let j = 0; j < size; j++) { if (next !== 0) next = (last + bits.se() + 256) % 256; last = next === 0 ? last : next }
        }
      }
    }
    bits.ue()
    const picOrder = bits.ue()
    if (picOrder === 0) bits.ue()
    else if (picOrder === 1) { bits.read(1); bits.se(); bits.se(); const n = bits.ue(); for (let i = 0; i < n; i++) bits.se() }
    bits.ue(); bits.read(1)
    const widthMbs = bits.ue() + 1
    const heightMap = bits.ue() + 1
    const frameOnly = bits.read(1)
    if (!frameOnly) bits.read(1)
    bits.read(1)
    let cropLeft = 0, cropRight = 0, cropTop = 0, cropBottom = 0
    if (bits.read(1)) { cropLeft = bits.ue(); cropRight = bits.ue(); cropTop = bits.ue(); cropBottom = bits.ue() }
    const subWidth = chromaFormat === 0 || chromaFormat === 3 ? 1 : 2
    const subHeight = chromaFormat === 1 ? 2 : 1
    const cropX = chromaFormat === 0 ? 1 : subWidth
    const cropY = chromaFormat === 0 ? (2 - frameOnly) : subHeight * (2 - frameOnly)
    return { width: widthMbs * 16 - (cropLeft + cropRight) * cropX, height: heightMap * 16 * (2 - frameOnly) - (cropTop + cropBottom) * cropY }
  } catch { return undefined }
}

/** Extract dimensions from avcC SPS and validate per-access-unit H.264 rules. */
export function inspectH264Config(codecData: Buffer): { width?: number; height?: number; lengthSize?: number } {
  if (codecData.length < 7 || codecData[0] !== 1) return {}
  const lengthSize = (codecData[4] & 3) + 1
  let offset = 6
  const spsCount = codecData[5] & 0x1f
  for (let i = 0; i < spsCount; i++) {
    if (offset + 2 > codecData.length) return {}
    const size = codecData.readUInt16BE(offset); offset += 2
    if (!size || offset + size > codecData.length) return {}
    const dimensions = parseSpsDimensions(codecData.subarray(offset, offset + size))
    if (dimensions) return { ...dimensions, lengthSize }
    offset += size
  }
  return { lengthSize }
}

export function inspectH264AccessUnit(data: Buffer, lengthSize = 4): H264Info {
  let hasSps = false, hasPps = false, hasSpsBeforeIdr = false, hasPpsBeforeIdr = false, isIdr = false, containsBFrame = false
  for (const nal of nalUnits(data, lengthSize)) {
    const type = nal[0] & 0x1f
    if (type === 7) hasSps = true
    if (type === 8) hasPps = true
    if (type === 5) { isIdr = true; hasSpsBeforeIdr ||= hasSps; hasPpsBeforeIdr ||= hasPps }
    if (type === 1 || type === 5) {
      try { const bits = new BitReader(rbsp(nal)); bits.ue(); const sliceType = bits.ue() % 5; if (sliceType === 1) containsBFrame = true } catch { /* truncated or nonconforming NALs are left to the decoder */ }
    }
  }
  return { containsBFrame, isIdr, hasSpsBeforeIdr, hasPpsBeforeIdr }
}
