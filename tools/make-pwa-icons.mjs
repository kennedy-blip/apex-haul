#!/usr/bin/env node
/**
 * make-pwa-icons.mjs — rasterise the app mark into the PNG icons the web app
 * manifest needs, with no image library.
 *
 * The site has always carried its logo as an inline SVG data URI (a dark rounded
 * square, an amber truck silhouette, two cyan wheels). Browsers accept that for
 * `<link rel="icon">`, but an installable PWA manifest requires real PNG files at
 * declared sizes — Android also wants a *maskable* variant whose artwork stays
 * inside the safe zone (the inner 80% circle) so launchers can crop to their own
 * shape without clipping the truck.
 *
 * So this renders the same artwork twice, analytically: no canvas, no sharp, no
 * cairosvg. Everything is filled by coverage sampling (4x4 supersampling per
 * pixel), then encoded as a PNG by hand with `zlib.deflateSync`, which is the one
 * compressor every Node build ships with.
 *
 * Usage: node tools/make-pwa-icons.mjs
 * Writes: public/icons/icon-192.png, icon-512.png, icon-maskable-512.png
 */

import { deflateSync } from 'node:zlib'
import { promises as fs } from 'node:fs'
import path from 'node:path'

const OUT_DIR = 'public/icons'

/* ----------------------------------------------------------------- palette */
const BG = [0x07, 0x0b, 0x14]
const AMBER = [0xf5, 0x9e, 0x0b]
const CYAN = [0x00, 0xf0, 0xff]
const ROSE = [0xf4, 0x3f, 0x5e]

/* -------------------------------------------------------------- geometry */
// All shapes are declared in the 64x64 space of the original SVG, then scaled.
// `safe` shrinks everything toward the centre for the maskable variant so the
// launcher's crop circle never eats the wheels.
const svg = [
  // truck body: M9 39 h34 l7-14 h-9 l-5 8 H20 l-6 6 z
  {
    fill: AMBER,
    poly: [
      [9, 39], [43, 39], [50, 25], [41, 25], [36, 33], [20, 33], [14, 39],
    ],
  },
  // exhaust flame: M50 21 l6 4 -6 4 z
  { fill: ROSE, poly: [[50, 21], [56, 25], [50, 29]] },
]

const wheels = [
  { cx: 21, cy: 43, r: 6, fill: CYAN },
  { cx: 43, cy: 43, r: 6, fill: CYAN },
]

/* --------------------------------------------------------------- raster */
function pointInPoly(x, y, poly) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function inShape(x, y, shape) {
  if (shape.poly) return pointInPoly(x, y, shape.poly)
  if (shape.r !== undefined) return Math.hypot(x - shape.cx, y - shape.cy) <= shape.r
  return false
}

/**
 * @param {number} size      output edge length
 * @param {boolean} maskable keep artwork inside the launcher safe zone
 * @param {boolean} rounded  paint the rounded-square plate (non-maskable only)
 */
function render(size, { maskable, rounded }) {
  const SS = 4 // 4x4 samples per pixel
  const px = Buffer.alloc(size * size * 4)

  // Maskable icons are cropped to a circle by the launcher, so the plate must
  // cover the full square and the artwork shrinks to ~72% (Android's safe zone
  // is a circle of diameter 80% centred on the icon; 72% leaves a margin).
  const artScale = maskable ? 0.72 : 1
  const toSvg = (v) => 32 + (v - 32) * artScale // scale about the 64-unit centre

  for (let py = 0; py < size; py++) {
    for (let pxx = 0; pxx < size; pxx++) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0

      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          // sample in 64-unit design space
          const dx = ((pxx + (sx + 0.5) / SS) / size) * 64
          const dy = ((py + (sy + 0.5) / SS) / size) * 64

          // plate: rounded rect (radius 14/64) or full square when maskable
          let rgb = null
          const plate = maskable ? true : insideRounded(dx, dy, 64, 14)
          if (plate) rgb = BG

          // artwork is authored in un-scaled space; map the sample back through
          // the (inverse) scale so the shapes shrink about the centre
          const ax = 32 + (dx - 32) / artScale
          const ay = 32 + (dy - 32) / artScale
          for (const shape of svg) {
            if (inShape(ax, ay, shape)) {
              rgb = shape.fill
              break
            }
          }
          for (const wheel of wheels) {
            if (inShape(ax, ay, wheel)) {
              rgb = wheel.fill
              break
            }
          }

          if (rgb) {
            r += rgb[0]
            g += rgb[1]
            b += rgb[2]
            a += 255
          }
        }
      }

      const n = SS * SS
      const o = (py * size + pxx) * 4
      const cov = a / n
      // premultiplied average, un-premultiplied for straight-alpha PNG
      if (cov > 0) {
        px[o] = Math.round(r / (cov / 255) / n) || 0
        px[o + 1] = Math.round(g / (cov / 255) / n) || 0
        px[o + 2] = Math.round(b / (cov / 255) / n) || 0
      }
      px[o + 3] = Math.round(cov)
    }
  }
  return px
}

function insideRounded(x, y, size, radius) {
  const r = radius
  if (x < 0 || y < 0 || x > size || y > size) return false
  const cx = Math.min(Math.max(x, r), size - r)
  const cy = Math.min(Math.max(y, r), size - r)
  return Math.hypot(x - cx, y - cy) <= r
}

/* ------------------------------------------------------------------ PNG */
function crc32(buf) {
  let c
  const table = crc32.table ?? (crc32.table = (() => {
    const t = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      t[n] = c
    }
    return t
  })())
  let crc = -1
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff]
  return (crc ^ -1) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(typed), 0)
  return Buffer.concat([len, typed, crc])
}

function encodePng(rgba, size) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // colour type: RGBA
  ihdr[10] = 0 // deflate
  ihdr[11] = 0 // adaptive filtering
  ihdr[12] = 0 // no interlace

  // one filter byte (0 = None) per scanline
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/* ----------------------------------------------------------------- main */
await fs.mkdir(OUT_DIR, { recursive: true })

const jobs = [
  { file: 'icon-192.png', size: 192, maskable: false, rounded: true },
  { file: 'icon-512.png', size: 512, maskable: false, rounded: true },
  { file: 'icon-maskable-512.png', size: 512, maskable: true, rounded: false },
]

for (const job of jobs) {
  const rgba = render(job.size, job)
  const png = encodePng(rgba, job.size)
  const out = path.join(OUT_DIR, job.file)
  await fs.writeFile(out, png)
  console.log(`✔ ${out}  ${job.size}x${job.size}  ${(png.length / 1024).toFixed(1)} kB`)
}
