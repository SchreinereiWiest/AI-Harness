import { crc32 } from 'node:zlib'
import { inflateSync } from 'node:zlib'
import { ApiError } from '../../http/errors.js'

export const maxImageBytes = 4 * 1024 * 1024
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const invalid = () => new ApiError(400, 'ARTIFACT_IMAGE_INVALID', 'The file is not a supported bounded PNG image.')

export function checkedPng(raw: Buffer) {
  if (raw.length < 45 || raw.length > maxImageBytes || !raw.subarray(0, 8).equals(signature)) throw invalid()
  let offset = 8
  let width = 0
  let height = 0
  let bytesPerPixel = 0
  let palette = false
  let bitDepth = 0
  let color = -1
  let idatClosed = false
  let completed = false
  let chunkCount = 0
  const retained: Buffer[] = [signature]
  const compressed: Buffer[] = []

  while (offset + 12 <= raw.length && !completed) {
    const length = raw.readUInt32BE(offset)
    const end = offset + length + 12
    if (end > raw.length || ++chunkCount > 2048) throw invalid()
    const name = raw.toString('latin1', offset + 4, offset + 8)
    const body = raw.subarray(offset + 8, end - 4)
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(name) ||
        crc32(raw.subarray(offset + 4, end - 4)) !== raw.readUInt32BE(end - 4)) throw invalid()
    if (offset === 8 && name !== 'IHDR') throw invalid()
    if (compressed.length && name !== 'IDAT') idatClosed = true

    switch (name) {
      case 'IHDR':
        if (offset !== 8 || length !== 13) throw invalid()
        width = body.readUInt32BE(0)
        height = body.readUInt32BE(4)
        bitDepth = body[8]!
        color = body[9]!
        bytesPerPixel = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[color] ?? 0
        if (!width || !height || width > 2048 || height > 2048 || width * height > 4_000_000 ||
            bitDepth !== 8 || !bytesPerPixel || body[10] || body[11] || body[12]) throw invalid()
        break
      case 'PLTE':
        if (palette || compressed.length || color === 0 || color === 4 || !length || length > 768 || length % 3) throw invalid()
        palette = true
        break
      case 'IDAT':
        if (idatClosed || color === 3 && !palette) throw invalid()
        compressed.push(body)
        break
      case 'IEND':
        if (length || !compressed.length || end !== raw.length) throw invalid()
        completed = true
        break
      case 'tRNS':
        if (compressed.length || retained.some(chunk => chunk.toString('latin1', 4, 8) === 'tRNS') ||
            !(color === 3 && palette && length > 0 && length <= 256 || color === 0 && length === 2 || color === 2 && length === 6)) throw invalid()
        break
      default:
        if (name[0] === name[0]?.toUpperCase() || name === 'acTL' || name === 'fcTL' || name === 'fdAT') throw invalid()
    }
    if (['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS'].includes(name)) retained.push(raw.subarray(offset, end))
    offset = end
  }

  if (!completed) throw invalid()
  const stride = width * bytesPerPixel + 1
  const decoded = (() => {
    try {
      return inflateSync(Buffer.concat(compressed), { maxOutputLength: stride * height })
    } catch { throw invalid() }
  })()
  if (decoded.length !== stride * height) throw invalid()
  for (let cursor = 0; cursor < decoded.length; cursor += stride) if (decoded[cursor]! > 4) throw invalid()
  return { bytes: Buffer.concat(retained), width, height }
}
