/**
 * Zero-dependency pure Node.js icon generator for Meeting Relay.
 * Produces valid RGBA PNGs (512x512 app icon, 32x32 tray idle & recording icons)
 * and a multi-resolution Windows .ico (16, 32, 48, 64, 128, 256 px PNG-in-ICO).
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const RESOURCES_DIR = path.resolve(__dirname, '..', 'resources')

// --- CRC32 & PNG encoding ---
const crcTable = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  }
  crcTable[n] = c >>> 0
}

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace

  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0 // filter type None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const compressed = zlib.deflateSync(raw, { level: 9 })

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0))
  ])
}

function encodeIco(pngEntries) {
  // Vista+ ICO container with PNG payloads
  const count = pngEntries.length
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type = ICO
  header.writeUInt16LE(count, 4)

  const dirEntries = []
  let offset = 6 + count * 16
  for (const { size, buffer } of pngEntries) {
    const entry = Buffer.alloc(16)
    entry[0] = size >= 256 ? 0 : size
    entry[1] = size >= 256 ? 0 : size
    entry[2] = 0 // color palette
    entry[3] = 0 // reserved
    entry.writeUInt16LE(1, 4) // color planes
    entry.writeUInt16LE(32, 6) // bits per pixel
    entry.writeUInt32LE(buffer.length, 8)
    entry.writeUInt32LE(offset, 12)
    dirEntries.push(entry)
    offset += buffer.length
  }

  return Buffer.concat([header, ...dirEntries, ...pngEntries.map((e) => e.buffer)])
}

// --- Signed Distance Field Helpers (2x2 supersampled anti-aliasing) ---
function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v))
}

function lerp(a, b, t) {
  return a + (b - a) * t
}

function sdRoundedBox(px, py, cx, cy, hw, hh, r) {
  const dx = Math.abs(px - cx) - (hw - r)
  const dy = Math.abs(py - cy) - (hh - r)
  const outDist = Math.hypot(Math.max(dx, 0), Math.max(dy, 0))
  const inDist = Math.min(Math.max(dx, dy), 0)
  return outDist + inDist - r
}

function sdCircle(px, py, cx, cy, r) {
  return Math.hypot(px - cx, py - cy) - r
}

function blendOver(dst, src) {
  const sa = src[3] / 255
  const da = dst[3] / 255
  const outA = sa + da * (1 - sa)
  if (outA <= 0) return [0, 0, 0, 0]
  return [
    (src[0] * sa + dst[0] * da * (1 - sa)) / outA,
    (src[1] * sa + dst[1] * da * (1 - sa)) / outA,
    (src[2] * sa + dst[2] * da * (1 - sa)) / outA,
    outA * 255
  ]
}

function renderCanvas(size, sampleFn) {
  const rgba = Buffer.alloc(size * size * 4)
  const offsets = [0.25, 0.75]
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (const oy of offsets) {
        for (const ox of offsets) {
          const u = (x + ox) / size
          const v = (y + oy) / size
          const [sr, sg, sb, sa] = sampleFn(u, v, size)
          const alpha = sa / 255
          r += sr * alpha
          g += sg * alpha
          b += sb * alpha
          a += alpha
        }
      }
      const idx = (y * size + x) * 4
      if (a > 0) {
        rgba[idx] = Math.round(clamp(r / a, 0, 255))
        rgba[idx + 1] = Math.round(clamp(g / a, 0, 255))
        rgba[idx + 2] = Math.round(clamp(b / a, 0, 255))
        rgba[idx + 3] = Math.round(clamp((a / 4) * 255, 0, 255))
      }
    }
  }
  return rgba
}

function sampleAppIcon(u, v, size) {
  const px = u * 512
  const py = v * 512
  const aa = Math.max(1.2, 512 / size)
  let color = [0, 0, 0, 0]

  // Rounded squircle tile
  const bgDist = sdRoundedBox(px, py, 256, 256, 232, 232, 112)
  if (bgDist < aa) {
    const cov = clamp(0.5 - bgDist / aa, 0, 1)
    const t = clamp((u * 0.65 + v * 0.65) - 0.15, 0, 1)
    // Rich navy -> royal blue -> teal gradient
    let r, g, b
    if (t < 0.55) {
      const k = t / 0.55
      r = lerp(30, 29, k)
      g = lerp(58, 78, k)
      b = lerp(95, 216, k)
    } else {
      const k = (t - 0.55) / 0.45
      r = lerp(29, 13, k)
      g = lerp(78, 148, k)
      b = lerp(216, 136, k)
    }
    color = blendOver(color, [r, g, b, cov * 255])

    // Subtle inner rim highlight
    const rimDist = Math.abs(sdRoundedBox(px, py, 256, 256, 222, 222, 102)) - 2
    if (rimDist < aa) {
      const rimCov = clamp(0.5 - rimDist / aa, 0, 1) * cov
      color = blendOver(color, [255, 255, 255, rimCov * 42])
    }
  }

  // Subtle relay rings (top & bottom arcs)
  const ringTop = Math.abs(sdCircle(px, py, 256, 260, 166)) - 6
  if (ringTop < aa && py < 190 && px > 106 && px < 406) {
    const cov = clamp(0.5 - ringTop / aa, 0, 1)
    color = blendOver(color, [255, 255, 255, cov * 92])
  }
  const ringBot = Math.abs(sdCircle(px, py, 256, 252, 166)) - 6
  if (ringBot < aa && py > 322 && px > 106 && px < 406) {
    const cov = clamp(0.5 - ringBot / aa, 0, 1)
    color = blendOver(color, [153, 246, 228, cov * 105])
  }

  // Dual-track audio bars (Left 3 white bars = Mic, Right 3 mint bars = Remote)
  const bars = [
    { cx: 128, hh: 38, rgb: [255, 255, 255] },
    { cx: 178, hh: 88, rgb: [255, 255, 255] },
    { cx: 228, hh: 118, rgb: [255, 255, 255] },
    { cx: 284, hh: 100, rgb: [153, 246, 228] },
    { cx: 334, hh: 66, rgb: [153, 246, 228] },
    { cx: 384, hh: 36, rgb: [153, 246, 228] }
  ]

  for (const bar of bars) {
    const d = sdRoundedBox(px, py, bar.cx, 256, 15, bar.hh, 15)
    if (d < aa) {
      const cov = clamp(0.5 - d / aa, 0, 1)
      color = blendOver(color, [bar.rgb[0], bar.rgb[1], bar.rgb[2], cov * 255])
    }
  }

  return color
}

function sampleTrayIcon(u, v, size, recording) {
  const px = u * 64
  const py = v * 64
  const aa = Math.max(1.1, 64 / size)
  let color = [0, 0, 0, 0]

  // Rounded badge container for high legibility on both light & dark taskbars
  const bgDist = sdRoundedBox(px, py, 32, 32, 28, 28, 14)
  if (bgDist < aa) {
    const cov = clamp(0.5 - bgDist / aa, 0, 1)
    const bgRgb = recording ? [220, 38, 38] : [30, 64, 175]
    color = blendOver(color, [bgRgb[0], bgRgb[1], bgRgb[2], cov * 255])
  }

  // 4 clean audio wave bars inside tray icon
  const bars = [
    { cx: 17, hh: 8 },
    { cx: 27, hh: 16 },
    { cx: 37, hh: 13 },
    { cx: 47, hh: 7 }
  ]
  for (const bar of bars) {
    const d = sdRoundedBox(px, py, bar.cx, 32, 3.2, bar.hh, 3.2)
    if (d < aa) {
      const cov = clamp(0.5 - d / aa, 0, 1)
      color = blendOver(color, [255, 255, 255, cov * 255])
    }
  }

  // Bright recording indicator dot at top-right corner when recording
  if (recording) {
    const ring = sdCircle(px, py, 51, 13, 9.5)
    if (ring < aa) {
      const cov = clamp(0.5 - ring / aa, 0, 1)
      color = blendOver(color, [255, 255, 255, cov * 255])
    }
    const dot = sdCircle(px, py, 51, 13, 6.2)
    if (dot < aa) {
      const cov = clamp(0.5 - dot / aa, 0, 1)
      color = blendOver(color, [239, 68, 68, cov * 255])
    }
  }

  return color
}

function main() {
  fs.mkdirSync(RESOURCES_DIR, { recursive: true })

  // 1. Main app icon (512x512 PNG)
  const icon512 = encodePng(512, 512, renderCanvas(512, sampleAppIcon))
  fs.writeFileSync(path.join(RESOURCES_DIR, 'icon.png'), icon512)

  // 2. Multi-resolution Windows ICO (16, 32, 48, 64, 128, 256)
  const icoSizes = [16, 32, 48, 64, 128, 256]
  const icoEntries = icoSizes.map((size) => ({
    size,
    buffer: encodePng(size, size, renderCanvas(size, sampleAppIcon))
  }))
  const icoBuf = encodeIco(icoEntries)
  fs.writeFileSync(path.join(RESOURCES_DIR, 'icon.ico'), icoBuf)

  // 3. Tray icons (32x32 PNG)
  const trayIdle = encodePng(32, 32, renderCanvas(32, (u, v, s) => sampleTrayIcon(u, v, s, false)))
  fs.writeFileSync(path.join(RESOURCES_DIR, 'tray-idle.png'), trayIdle)

  const trayRec = encodePng(32, 32, renderCanvas(32, (u, v, s) => sampleTrayIcon(u, v, s, true)))
  fs.writeFileSync(path.join(RESOURCES_DIR, 'tray-recording.png'), trayRec)

  console.log('Generated icons in resources/:')
  for (const name of ['icon.png', 'icon.ico', 'tray-idle.png', 'tray-recording.png']) {
    const st = fs.statSync(path.join(RESOURCES_DIR, name))
    console.log(`  - ${name} (${st.size} bytes)`)
  }
}

main()
