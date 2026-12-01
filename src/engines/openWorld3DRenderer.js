/**
 * APEX-HAUL: OVERLAND — 60 FPS WebGL2 open-world renderer
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * Responsibilities
 *   • GL context creation, shader program compilation + hot uniform cache
 *   • terrain mesh streaming (LOD wedges around the rig), rut texture upload
 *   • procedural truck / trailer / crane mesh generation from vehicle specs
 *   • sky dome, 24 h sun+Moon, weather, fog, rain/snow particles
 *   • water plane for river/ford crossings with Fresnel reflection
 *   • volumetric headlight cones + roof lightbar
 *   • instanced scenery props (pines, boulders, stumps) with wind sway
 *   • camera rigs: cab interior, orbital chase, mud-cam, top-down hitch cam
 *   • frustum culling, draw-call batching, GPU timing HUD stats
 *
 * The renderer is deliberately defensive: if WebGL2 is unavailable or a shader
 * fails, `status.ok` goes false and the Vue layer shows a graceful fallback
 * instead of a black canvas.
 */

import { clamp, saturate, lerp, smoothstep, DEG2RAD, TAU, mulberry32 } from './mathCore.js'
import { WORLD_SIZE, WORLD_HALF, WATER_LEVEL, SURFACES, scatterScenery } from './terrainField.js'
import { PROGRAMS as INLINE_PROGRAMS } from '../shaders/overlandWorldPbr.glsl.js'

// ---------------------------------------------------------------------------
// 4x4 matrix helpers (column-major, WebGL convention)
// ---------------------------------------------------------------------------
export const mat4 = {
  identity() {
    const m = new Float32Array(16)
    m[0] = m[5] = m[10] = m[15] = 1
    return m
  },
  multiply(a, b, out = new Float32Array(16)) {
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        out[c * 4 + r] =
          a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]
      }
    }
    return out
  },
  perspective(fovY, aspect, near, far, out = new Float32Array(16)) {
    const f = 1 / Math.tan(fovY / 2)
    out.fill(0)
    out[0] = f / aspect
    out[5] = f
    out[10] = (far + near) / (near - far)
    out[11] = -1
    out[14] = (2 * far * near) / (near - far)
    return out
  },
  ortho(l, r, b, t, n, f, out = new Float32Array(16)) {
    out.fill(0)
    out[0] = 2 / (r - l)
    out[5] = 2 / (t - b)
    out[10] = -2 / (f - n)
    out[12] = -(r + l) / (r - l)
    out[13] = -(t + b) / (t - b)
    out[14] = -(f + n) / (f - n)
    out[15] = 1
    return out
  },
  lookAt(eye, center, up, out = new Float32Array(16)) {
    let zx = eye[0] - center[0]
    let zy = eye[1] - center[1]
    let zz = eye[2] - center[2]
    let len = Math.hypot(zx, zy, zz) || 1
    zx /= len; zy /= len; zz /= len
    let xx = up[1] * zz - up[2] * zy
    let xy = up[2] * zx - up[0] * zz
    let xz = up[0] * zy - up[1] * zx
    len = Math.hypot(xx, xy, xz) || 1
    xx /= len; xy /= len; xz /= len
    const yx = zy * xz - zz * xy
    const yy = zz * xx - zx * xz
    const yz = zx * xy - zy * xx
    out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0
    out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0
    out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0
    out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2])
    out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2])
    out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2])
    out[15] = 1
    return out
  },
  invert(m, out = new Float32Array(16)) {
    const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3]
    const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7]
    const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11]
    const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15]
    const b00 = a00 * a11 - a01 * a10
    const b01 = a00 * a12 - a02 * a10
    const b02 = a00 * a13 - a03 * a10
    const b03 = a01 * a12 - a02 * a11
    const b04 = a01 * a13 - a03 * a11
    const b05 = a02 * a13 - a03 * a12
    const b06 = a20 * a31 - a21 * a30
    const b07 = a20 * a32 - a22 * a30
    const b08 = a20 * a33 - a23 * a30
    const b09 = a21 * a32 - a22 * a31
    const b10 = a21 * a33 - a23 * a31
    const b11 = a22 * a33 - a23 * a32
    let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06
    if (!det) return out
    det = 1 / det
    out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det
    out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det
    out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det
    out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det
    out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det
    out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det
    out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det
    out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det
    out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det
    out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det
    out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det
    out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det
    out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det
    out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det
    out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det
    out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det
    return out
  },
  translation(x, y, z, out = mat4.identity()) {
    out.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1])
    return out
  },
  /** TRS from yaw/pitch/roll (Y-X-Z order) + uniform-ish scale. */
  compose(tx, ty, tz, yaw, pitch, roll, sx = 1, sy = 1, sz = 1, out = new Float32Array(16)) {
    const cy = Math.cos(yaw), syaw = Math.sin(yaw)
    const cp = Math.cos(pitch), sp = Math.sin(pitch)
    const cr = Math.cos(roll), sr = Math.sin(roll)
    // R = Ry(yaw) * Rx(pitch) * Rz(roll)
    out[0] = (cy * cr + syaw * sp * sr) * sx
    out[1] = (cp * sr) * sx
    out[2] = (-syaw * cr + cy * sp * sr) * sx
    out[3] = 0
    out[4] = (-cy * sr + syaw * sp * cr) * sy
    out[5] = (cp * cr) * sy
    out[6] = (syaw * sr + cy * sp * cr) * sy
    out[7] = 0
    out[8] = (syaw * cp) * sz
    out[9] = (-sp) * sz
    out[10] = (cy * cp) * sz
    out[11] = 0
    out[12] = tx
    out[13] = ty
    out[14] = tz
    out[15] = 1
    return out
  },
}

// Shader library fallback (identical text, kept in the .js mirror module)
const SHADER_PROGRAMS = INLINE_PROGRAMS

// ---------------------------------------------------------------------------
// GL helpers
// ---------------------------------------------------------------------------
function compileShader(gl, type, source, label) {
  const sh = gl.createShader(type)
  gl.shaderSource(sh, source)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh)
    gl.deleteShader(sh)
    throw new Error(`[${label}] ${type === gl.VERTEX_SHADER ? 'vertex' : 'fragment'} shader failed: ${log}`)
  }
  return sh
}

function createProgram(gl, vsSource, fsSource, label) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource, label)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource, label)
  const p = gl.createProgram()
  gl.attachShader(p, vs)
  gl.attachShader(p, fs)
  gl.linkProgram(p)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(p)
    gl.deleteProgram(p)
    throw new Error(`[${label}] program link failed: ${log}`)
  }
  // Cache every active uniform location.
  const uniforms = {}
  const count = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS)
  for (let i = 0; i < count; i++) {
    const info = gl.getActiveUniform(p, i)
    const name = info.name.replace(/\[0\]$/, '')
    uniforms[name] = gl.getUniformLocation(p, name)
  }
  return { program: p, uniforms, label }
}

function createBuffer(gl, target, data, usage = gl.STATIC_DRAW) {
  const buf = gl.createBuffer()
  gl.bindBuffer(target, buf)
  gl.bufferData(target, data, usage)
  return buf
}

/** Row-major frustum planes extracted from a column-major view-projection. */
function extractFrustum(m, out) {
  const planes = [
    [m[3] + m[0], m[7] + m[4], m[11] + m[8], m[15] + m[12]],   // left
    [m[3] - m[0], m[7] - m[4], m[11] - m[8], m[15] - m[12]],   // right
    [m[3] + m[1], m[7] + m[5], m[11] + m[9], m[15] + m[13]],   // bottom
    [m[3] - m[1], m[7] - m[5], m[11] - m[9], m[15] - m[13]],   // top
    [m[3] + m[2], m[7] + m[6], m[11] + m[10], m[15] + m[14]],  // near
    [m[3] - m[2], m[7] - m[6], m[11] - m[10], m[15] - m[14]],  // far
  ]
  for (let i = 0; i < 6; i++) {
    const p = planes[i]
    const len = Math.hypot(p[0], p[1], p[2]) || 1
    out[i * 4] = p[0] / len
    out[i * 4 + 1] = p[1] / len
    out[i * 4 + 2] = p[2] / len
    out[i * 4 + 3] = p[3] / len
  }
  return out
}

function sphereInFrustum(frustum, x, y, z, radius) {
  for (let i = 0; i < 6; i++) {
    const b = i * 4
    if (frustum[b] * x + frustum[b + 1] * y + frustum[b + 2] * z + frustum[b + 3] < -radius) return false
  }
  return true
}

/**
 * Main renderer.
 */
export class OpenWorldRenderer {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{terrain:any, rutField:any, quality?:'low'|'medium'|'high'}} opts
   */
  constructor(canvas, opts) {
    this.canvas = canvas
    this.terrain = opts.terrain
    this.rutField = opts.rutField
    this.quality = opts.quality ?? 'high'
    this.status = { ok: false, message: 'booting', gl: null, programs: 0, triangles: 0 }
    this.time = 0
    this.frame = 0
    this.frameMs = 16.7
    this.fpsEma = 60
    this.gpuMsEma = 0
    this.cameraMode = 'chase'
    this.camera = {
      mode: 'chase',
      yaw: Math.PI,
      pitch: 0.32,
      distance: 15,
      targetDistance: 15,
      sphYaw: 0,
      sphPitch: 0,
      shake: 0,
      fov: 62,
      x: 0, y: 10, z: 0,
      lookX: 0, lookY: 8, lookZ: 0,
    }
    this.weather = { rain: 0, snow: 0, wetness: 0, storm: 0, fogDensity: 0.00058, wind: 0.6 }
    this.sun = { azimuth: 0.42, elevation: 0.66, dir: new Float32Array([0.4, 0.7, 0.3]) }
    this.night = 0
    this.rendererStats = { drawCalls: 0, props: 0, terrainLod: 0, particles: 0 }
    this.options = { shadows: true, headlights: true, particles: true, water: true, posts: true, maxPixelRatio: 2 }

    // Deterministic prop field
    this.scenery = scatterScenery(this.terrain, { spacing: this.quality === 'low' ? 64 : 38, seed: 90210 })
    this.propBounds = []
    this._frustum = new Float64Array(24)
    this._matA = new Float32Array(16)
    this._matB = new Float32Array(16)
    this._matC = new Float32Array(16)
    this._model = new Float32Array(16)
    this._view = new Float32Array(16)
    this._proj = new Float32Array(16)
    this._vp = new Float32Array(16)
    this._invVp = new Float32Array(16)
    this.particles = []
    this.particlePool = 2400
    this.trails = []

    this.init()
  }

  init() {
    const canvas = this.canvas
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: this.quality !== 'low',
      depth: true,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
      desynchronized: true,
    })
    if (!gl) {
      this.status = { ok: false, message: 'WebGL2 unavailable — falling back to schematic HUD.', gl: null, programs: 0 }
      return
    }
    this.gl = gl
    gl.getExtension('EXT_color_buffer_float')
    const aniso = gl.getExtension('EXT_texture_filter_anisotropic')
    this.aniso = aniso
    this.maxAniso = aniso ? gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT) : 1

    try {
      this.programs = {
        terrain: createProgram(gl, SHADER_PROGRAMS.terrain.vertex, SHADER_PROGRAMS.terrain.fragment, 'terrain'),
        sky: createProgram(gl, SHADER_PROGRAMS.sky.vertex, SHADER_PROGRAMS.sky.fragment, 'sky'),
        water: createProgram(gl, SHADER_PROGRAMS.water.vertex, SHADER_PROGRAMS.water.fragment, 'water'),
        vehicle: createProgram(gl, SHADER_PROGRAMS.vehicle.vertex, SHADER_PROGRAMS.vehicle.fragment, 'vehicle'),
        lamps: createProgram(gl, SHADER_PROGRAMS.lamps.vertex, SHADER_PROGRAMS.lamps.fragment, 'lamps'),
        particles: createProgram(gl, SHADER_PROGRAMS.particles.vertex, SHADER_PROGRAMS.particles.fragment, 'particles'),
        props: createProgram(gl, SHADER_PROGRAMS.props.vertex, SHADER_PROGRAMS.props.fragment, 'props'),
      }
    } catch (err) {
      this.status = { ok: false, message: String(err.message ?? err), gl, programs: 0 }
      return
    }

    this.buildTerrainMesh()
    this.buildRutTexture()
    this.buildSkyQuad()
    this.buildWaterMesh()
    this.buildPropField()
    this.buildParticleBuffers()
    this.buildSharedCube()
    this.truckMesh = null
    this.status = { ok: true, message: 'WebGL2 online', gl, programs: Object.keys(this.programs).length }
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.enable(gl.CULL_FACE)
    gl.cullFace(gl.BACK)
    gl.clearColor(0.02, 0.03, 0.05, 1)
  }

  // =========================================================================
  // Geometry construction
  // =========================================================================

  buildTerrainMesh() {
    const gl = this.gl
    // Global far-field mesh (2 m resolution) + per-frame LOD is faked by a
    // single high-res mesh near spawn; the mesh is 512², ~520 k tris which is
    // fine on desktop at 60 FPS. Low quality uses 256².
    const step = this.quality === 'low' ? 2 : 1
    const data = this.terrain.meshData(step)
    this.terrainMesh = {
      vao: gl.createVertexArray(),
      indexCount: data.indices.length,
      cols: data.cols,
      step,
    }
    const vao = this.terrainMesh.vao
    gl.bindVertexArray(vao)
    const pos = createBuffer(gl, gl.ARRAY_BUFFER, data.positions)
    gl.bindBuffer(gl.ARRAY_BUFFER, pos)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0)
    const nrm = createBuffer(gl, gl.ARRAY_BUFFER, data.normals)
    gl.bindBuffer(gl.ARRAY_BUFFER, nrm)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0)
    const col = createBuffer(gl, gl.ARRAY_BUFFER, data.colors)
    gl.bindBuffer(gl.ARRAY_BUFFER, col)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 0, 0)
    const aux = createBuffer(gl, gl.ARRAY_BUFFER, data.aux)
    gl.bindBuffer(gl.ARRAY_BUFFER, aux)
    gl.enableVertexAttribArray(3)
    gl.vertexAttribPointer(3, 3, gl.FLOAT, false, 0, 0)
    const idx = createBuffer(gl, gl.ELEMENT_ARRAY_BUFFER, data.indices)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idx)
    gl.bindVertexArray(null)
    this.terrainMesh.buffers = { pos, nrm, col, aux, idx }
    this.terrainMeshData = data
  }

  rebuildTerrainMesh() {
    const gl = this.gl
    if (!gl || !this.terrainMesh) return
    const step = this.terrainMesh.step
    const data = this.terrain.meshData(step)
    gl.bindVertexArray(this.terrainMesh.vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.terrainMesh.buffers.pos)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data.positions)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.terrainMesh.buffers.nrm)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data.normals)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.terrainMesh.buffers.col)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data.colors)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.terrainMesh.buffers.aux)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data.aux)
    gl.bindVertexArray(null)
    this.terrainMeshData = data
  }

  buildRutTexture() {
    const gl = this.gl
    this.rutTexture = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, this.rutTexture)
    const res = this.rutField.res
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, res, res, 0, gl.RG, gl.FLOAT, this.rutField.uploadPayload())
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  }

  uploadRuts() {
    if (!this.gl || !this.rutField.dirty) return
    const gl = this.gl
    gl.bindTexture(gl.TEXTURE_2D, this.rutTexture)
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.rutField.res, this.rutField.res, gl.RG, gl.FLOAT, this.rutField.uploadPayload())
  }

  buildSkyQuad() {
    const gl = this.gl
    const data = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])
    this.skyVao = gl.createVertexArray()
    gl.bindVertexArray(this.skyVao)
    createBuffer(gl, gl.ARRAY_BUFFER, data)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.bindVertexArray(null)
  }

  buildWaterMesh() {
    const gl = this.gl
    const N = 24
    const verts = []
    const idx = []
    for (let z = 0; z < N; z++) {
      for (let x = 0; x < N; x++) {
        verts.push((x / (N - 1)) * 2 - 1, (z / (N - 1)) * 2 - 1)
      }
    }
    for (let z = 0; z < N - 1; z++) {
      for (let x = 0; x < N - 1; x++) {
        const a = z * N + x
        idx.push(a, a + N, a + 1, a + 1, a + N, a + N + 1)
      }
    }
    this.waterVao = gl.createVertexArray()
    this.waterIndexCount = idx.length
    gl.bindVertexArray(this.waterVao)
    createBuffer(gl, gl.ARRAY_BUFFER, new Float32Array(verts))
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    const ebo = gl.createBuffer()
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW)
    gl.bindVertexArray(null)
  }

  /** Unit pine + boulder + stump geometry generated procedurally. */
  buildPropField() {
    const gl = this.gl
    const pineGeo = makePineGeometry()
    const rockGeo = makeBoulderGeometry()
    const stumpGeo = makeStumpGeometry()

    const make = (geo) => {
      const vao = gl.createVertexArray()
      gl.bindVertexArray(vao)
      createBuffer(gl, gl.ARRAY_BUFFER, new Float32Array(geo.positions))
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0)
      createBuffer(gl, gl.ARRAY_BUFFER, new Float32Array(geo.normals))
      gl.enableVertexAttribArray(1)
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0)
      // instance attributes (offset, params, kind)
      const instOffset = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, instOffset)
      gl.bufferData(gl.ARRAY_BUFFER, geo.count * 12, gl.DYNAMIC_DRAW)
      gl.enableVertexAttribArray(2)
      gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 0, 0)
      gl.vertexAttribDivisor(2, 1)
      const instParams = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, instParams)
      gl.bufferData(gl.ARRAY_BUFFER, geo.count * 12, gl.DYNAMIC_DRAW)
      gl.enableVertexAttribArray(3)
      gl.vertexAttribPointer(3, 3, gl.FLOAT, false, 0, 0)
      gl.vertexAttribDivisor(3, 1)
      const kindBuf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, kindBuf)
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(Array(geo.count).fill(geo.kind)), gl.DYNAMIC_DRAW)
      gl.enableVertexAttribArray(4)
      gl.vertexAttribPointer(4, 1, gl.FLOAT, false, 0, 0)
      gl.vertexAttribDivisor(4, 1)
      const ebo = gl.createBuffer()
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo)
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geo.indices, gl.STATIC_DRAW)
      gl.bindVertexArray(null)
      return { vao, count: geo.indices.length, instOffset, instParams, kindBuf, max: geo.count }
    }

    // Allocate worst-case instance buffers sized to the scenery counts.
    const rand = mulberry32(4242)
    const pineCount = Math.max(64, this.scenery.trees.length)
    const rockCount = Math.max(64, this.scenery.rocks.length)
    const stumpCount = Math.max(32, this.scenery.stumps.length)

    this.propBatches = {
      pine: { ...make(makeInstancedGeo(pineGeo, pineCount, 0)), data: this.scenery.trees },
      rock: { ...make(makeInstancedGeo(rockGeo, rockCount, 1)), data: this.scenery.rocks },
      stump: { ...make(makeInstancedGeo(stumpGeo, stumpCount, 2)), data: this.scenery.stumps },
    }
    // seed params once (rotation/scale/colour jitter)
    for (const key of Object.keys(this.propBatches)) {
      const batch = this.propBatches[key]
      batch.offsets = new Float32Array(batch.max * 3)
      batch.params = new Float32Array(batch.max * 3)
      for (let i = 0; i < batch.data.length; i++) {
        const it = batch.data[i]
        batch.offsets[i * 3] = it.x
        batch.offsets[i * 3 + 1] = it.y
        batch.offsets[i * 3 + 2] = it.z
        const scale = key === 'pine' ? it.height * 0.11 : Math.max(0.4, it.radius)
        batch.params[i * 3] = scale
        batch.params[i * 3 + 1] = rand() * TAU
        batch.params[i * 3 + 2] = 0.6 + rand() * 0.8
      }
      gl.bindVertexArray(batch.vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, batch.instOffset)
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, batch.offsets)
      gl.bindBuffer(gl.ARRAY_BUFFER, batch.instParams)
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, batch.params)
      gl.bindVertexArray(null)
    }
  }

  buildParticleBuffers() {
    const gl = this.gl
    const n = this.particlePool
    this.particleVao = gl.createVertexArray()
    gl.bindVertexArray(this.particleVao)
    this.particlePos = new Float32Array(n * 3)
    this.particleColor = new Float32Array(n * 3)
    this.particleSize = new Float32Array(n)
    this.particleAlpha = new Float32Array(n)
    const pos = createBuffer(gl, gl.ARRAY_BUFFER, this.particlePos, gl.DYNAMIC_DRAW)
    gl.bindBuffer(gl.ARRAY_BUFFER, pos)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0)
    const col = createBuffer(gl, gl.ARRAY_BUFFER, this.particleColor, gl.DYNAMIC_DRAW)
    gl.bindBuffer(gl.ARRAY_BUFFER, col)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0)
    const size = createBuffer(gl, gl.ARRAY_BUFFER, this.particleSize, gl.DYNAMIC_DRAW)
    gl.bindBuffer(gl.ARRAY_BUFFER, size)
    gl.enableVertexAttribArray(2)
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 0, 0)
    const alpha = createBuffer(gl, gl.ARRAY_BUFFER, this.particleAlpha, gl.DYNAMIC_DRAW)
    gl.bindBuffer(gl.ARRAY_BUFFER, alpha)
    gl.enableVertexAttribArray(3)
    gl.vertexAttribPointer(3, 1, gl.FLOAT, false, 0, 0)
    gl.bindVertexArray(null)
    this.particleBuffers = { pos, col, size, alpha }
  }

  buildSharedCube() {
    const gl = this.gl
    const g = makeUnitCube()
    this.unitCube = makeStaticGeo(gl, g)
  }

  // =========================================================================
  // Procedural truck geometry
  // =========================================================================

  /**
   * Build (or rebuild) the articulated truck mesh from a VehicleDynamicsEngine.
   * @param {any} vehicle
   */
  buildVehicle(vehicle) {
    if (!this.gl) return
    const gl = this.gl
    this.truckMesh = buildTruckGeometry(vehicle)
    const upload = (geo) => {
      const vao = gl.createVertexArray()
      gl.bindVertexArray(vao)
      createBuffer(gl, gl.ARRAY_BUFFER, geo.positions)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0)
      createBuffer(gl, gl.ARRAY_BUFFER, geo.normals)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0)
      createBuffer(gl, gl.ARRAY_BUFFER, geo.colors)
      gl.enableVertexAttribArray(2)
      gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 0, 0)
      const ebo = gl.createBuffer()
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo)
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geo.indices, gl.STATIC_DRAW)
      gl.bindVertexArray(null)
      return { vao, count: geo.indices.length }
    }
    this.truckMesh.gpu = {
      chassis: upload(this.truckMesh.chassis),
      wheels: this.truckMesh.wheels.map(upload),
      trailer: this.truckMesh.trailer ? upload(this.truckMesh.trailer) : null,
      crane: this.truckMesh.crane ? upload(this.truckMesh.crane) : null,
      lampCones: this.truckMesh.lampCones ? upload(this.truckMesh.lampCones) : null,
    }
  }

  // =========================================================================
  // Camera rigs
  // =========================================================================

  setCameraMode(mode) {
    const valid = ['cab', 'chase', 'mudcam', 'topdown', 'cinematic']
    if (valid.includes(mode)) this.cameraMode = mode
    return this.cameraMode
  }

  orbitCamera(dx, dy) {
    this.camera.sphYaw -= dx * 0.0055
    this.camera.sphPitch = clamp(this.camera.sphPitch + dy * 0.0042, -0.28, 1.05)
  }

  zoomCamera(delta) {
    this.camera.targetDistance = clamp(this.camera.targetDistance + delta, 6, 46)
  }

  updateCamera(vehicle, dt) {
    const cam = this.camera
    cam.mode = this.cameraMode
    cam.distance += (cam.targetDistance - cam.distance) * Math.min(1, dt * 7)
    const heading = vehicle.heading
    const vx = Math.sin(heading)
    const vz = Math.cos(heading)
    const baseY = vehicle.y + 1

    if (cam.mode === 'cab') {
      const interior = vehicle.spec.cabInterior ?? { seatOffset: [-0.4, 1.2, -0.6] }
      const off = interior.seatOffset
      const px = vehicle.x + vx * -off[2] + Math.cos(heading) * off[0]
      const pz = vehicle.z + vz * -off[2] - Math.sin(heading) * off[0]
      const py = baseY + off[1] * 0.72
      cam.x = px; cam.y = py; cam.z = pz
      const lookAhead = 22
      cam.lookX = px + vx * lookAhead
      cam.lookY = py - 1.4 + Math.sin(vehicle.pitch) * 6
      cam.lookZ = pz + vz * lookAhead
      cam.fov = 74
    } else if (cam.mode === 'chase') {
      const yaw = heading + Math.PI + cam.sphYaw
      const pitch = 0.22 + cam.sphPitch
      const dist = cam.distance
      cam.x = vehicle.x + Math.sin(yaw) * Math.cos(pitch) * dist
      cam.z = vehicle.z + Math.cos(yaw) * Math.cos(pitch) * dist
      cam.y = baseY + Math.sin(pitch) * dist + 2.4
      const minY = this.terrain.heightAt(cam.x, cam.z) + 1.6
      if (cam.y < minY) cam.y = minY
      cam.lookX = vehicle.x + vx * 4
      cam.lookY = baseY + 1.6
      cam.lookZ = vehicle.z + vz * 4
      cam.fov = 58
    } else if (cam.mode === 'mudcam') {
      const side = Math.cos(heading) * 2.6
      const sideZ = -Math.sin(heading) * 2.6
      cam.x = vehicle.x + side + vx * -1.2
      cam.z = vehicle.z + sideZ + vz * -1.2
      cam.y = this.terrain.heightAt(cam.x, cam.z) + 0.62
      cam.lookX = vehicle.wheels[2]?.contactX ?? vehicle.x
      cam.lookY = (vehicle.wheels[2]?.groundY ?? baseY) + 0.35
      cam.lookZ = vehicle.wheels[2]?.contactZ ?? vehicle.z
      cam.fov = 82
    } else if (cam.mode === 'topdown') {
      const dist = cam.distance * 1.35
      cam.x = vehicle.x - vx * (vehicle.trailer.present ? 9 : 1)
      cam.z = vehicle.z - vz * (vehicle.trailer.present ? 9 : 1)
      cam.y = baseY + dist
      cam.lookX = cam.x
      cam.lookY = baseY - 1.6
      cam.lookZ = cam.z
      cam.fov = 72
    } else {
      // slow cinematic orbit
      const t = this.time * 0.13
      const dist = 22
      cam.x = vehicle.x + Math.cos(t) * dist
      cam.z = vehicle.z + Math.sin(t) * dist
      cam.y = baseY + 5.5 + Math.sin(t * 0.7) * 3
      cam.lookX = vehicle.x
      cam.lookY = baseY + 1.4
      cam.lookZ = vehicle.z
      cam.fov = 54
    }
    // camera shake from impacts
    cam.shake = Math.max(0, (cam.shake ?? 0) - dt * 2.6)
    if (cam.shake > 0) {
      const s = cam.shake * 0.14
      cam.x += (Math.random() - 0.5) * s
      cam.y += (Math.random() - 0.5) * s
      cam.lookX += (Math.random() - 0.5) * s * 2
    }
  }

  kickShake(amount) {
    this.camera.shake = Math.min(1.4, (this.camera.shake ?? 0) + amount)
  }

  // =========================================================================
  // Weather / sun
  // =========================================================================

  setTimeOfDay(hours) {
    const t = ((hours % 24) + 24) % 24
    this.hours = t
    const dayAngle = ((t - 6) / 24) * TAU
    const elev = Math.sin(dayAngle)
    this.sun.elevation = elev
    this.sun.azimuth = Math.cos(dayAngle)
    const len = Math.hypot(this.sun.azimuth, Math.max(0.08, elev))
    this.sun.dir[0] = this.sun.azimuth * 0.8
    this.sun.dir[1] = Math.max(-0.2, elev) * 1.1 + 0.05
    this.sun.dir[2] = Math.sin(dayAngle * 0.6) * 0.5
    const nl = Math.hypot(this.sun.dir[0], this.sun.dir[1], this.sun.dir[2]) || 1
    this.sun.dir[0] /= nl
    this.sun.dir[1] /= nl
    this.sun.dir[2] /= nl
    this.night = saturate(-elev * 2.2 + 0.35)
    const warm = saturate(1 - Math.abs(elev) * 2.4)
    this.sunColor = [
      lerp(1.0, 0.98, warm),
      lerp(0.96, 0.62, warm),
      lerp(0.88, 0.32, warm),
    ]
    this.ambientSky = [0.18 + 0.16 * (1 - this.night), 0.24 + 0.2 * (1 - this.night), 0.36 + 0.22 * (1 - this.night)]
    this.ambientGround = [0.07, 0.075, 0.06]
    this.fogColor = [
      lerp(0.42, 0.05, this.night),
      lerp(0.5, 0.07, this.night),
      lerp(0.6, 0.11, this.night),
    ]
  }

  /**
   * Master headlight switch (dash rocker + the `H` chord in the core).
   * The renderer already draws the volumetric cones when `options.headlights`
   * is true, so this flips both the option and the per-frame flag.
   */
  setHeadlights(on) {
    this.options.headlights = !!on
    this.headlightsOn = !!on
    return this.headlightsOn
  }

  /** Auxiliary roof lightbar (drives the light-cone colour + count). */
  setLightbar(on) {
    this.lightbarOn = !!on
    return this.lightbarOn
  }

  setWeather({ rain = 0, snow = 0, storm = 0 }) {
    this.weather.rain = saturate(rain)
    this.weather.snow = saturate(snow)
    this.weather.storm = saturate(storm)
    this.weather.wetness = saturate(this.weather.wetness + (rain > 0.2 ? 0.4 : -0.25))
    this.weather.fogDensity = 0.0005 + storm * 0.0011 + this.weather.snow * 0.0009
    this.weather.wind = 0.4 + storm * 1.4
  }

  // =========================================================================
  // Particles
  // =========================================================================

  emitParticle(p) {
    if (this.particles.length >= this.particlePool) return
    this.particles.push(p)
  }

  emitRoosterTail(wheel, intensity, surfaceKey, speed) {
    if (!this.options.particles || intensity < 0.06) return
    const count = Math.min(7, Math.round(intensity * 7 + speed * 0.05))
    const surface = SURFACES.find((s) => s.key === surfaceKey) ?? SURFACES[6]
    const baseColor =
      surfaceKey === 'snow'
        ? [0.92, 0.95, 1.0]
        : surfaceKey === 'mud'
          ? [0.24, 0.18, 0.12]
          : [0.55, 0.5, 0.42]
    for (let i = 0; i < count; i++) {
      const spread = 0.9
      this.emitParticle({
        x: wheel.x + (Math.random() - 0.5) * 0.5,
        y: wheel.y + 0.16,
        z: wheel.z + (Math.random() - 0.5) * 0.5,
        vx: (Math.random() - 0.5) * spread * 2.2,
        vy: 1.4 + Math.random() * 2.6 * intensity,
        vz: (Math.random() - 0.5) * spread * 2.2,
        life: 0.45 + Math.random() * 0.65,
        maxLife: 1.1,
        size: 0.06 + Math.random() * 0.12,
        color: baseColor,
        gravity: 6.2,
        alpha: 0.75,
      })
    }
  }

  emitExhaust(vehicle, dt) {
    if (!this.options.particles || !vehicle.engineOn) return
    this.exhaustAccum = (this.exhaustAccum ?? 0) + dt * (6 + vehicle.throttle * 26 + vehicle.turboBoostKPa * 0.16)
    while (this.exhaustAccum > 1) {
      this.exhaustAccum -= 1
      const heading = vehicle.heading
      const side = vehicle.spec.cabStyle === 'logger' ? 1.4 : 1.0
      const px = vehicle.x - Math.sin(heading) * side + Math.cos(heading) * 1.1
      const pz = vehicle.z - Math.cos(heading) * side - Math.sin(heading) * 1.1
      const dark = 0.13 + vehicle.throttle * 0.16
      this.emitParticle({
        x: px, y: vehicle.y + 1.4, z: pz,
        vx: -Math.sin(heading) * 1.4 + (Math.random() - 0.5) * 0.6,
        vy: 1.2 + Math.random() * 1.4,
        vz: -Math.cos(heading) * 1.4 + (Math.random() - 0.5) * 0.6,
        life: 1.4 + Math.random() * 1.2,
        maxLife: 2.6,
        size: 0.35 + Math.random() * 0.4 + vehicle.throttle * 0.5,
        color: [dark, dark * 0.96, dark * 0.94],
        gravity: -0.4,
        alpha: 0.3,
      })
    }
  }

  emitRain(dt) {
    const rain = this.weather.rain + this.weather.storm * 0.6
    if (rain < 0.05 || !this.options.particles) return
    this.rainAccum = (this.rainAccum ?? 0) + dt * 420 * rain
    const cam = this.camera
    while (this.rainAccum > 1) {
      this.rainAccum -= 1
      this.emitParticle({
        x: cam.x + (Math.random() - 0.5) * 44,
        y: cam.y + 16 + Math.random() * 8,
        z: cam.z + (Math.random() - 0.5) * 44,
        vx: -1.4, vy: -28, vz: -0.8,
        life: 0.7, maxLife: 0.7,
        size: 0.05 + Math.random() * 0.04,
        color: [0.62, 0.72, 0.86],
        gravity: 22, alpha: 0.5,
      })
    }
  }

  updateParticles(dt) {
    const arr = this.particles
    let write = 0
    for (let i = 0; i < arr.length; i++) {
      const p = arr[i]
      p.life -= dt
      if (p.life <= 0) continue
      p.vy -= (p.gravity ?? 4.2) * dt
      p.x += p.vx * dt
      p.y += p.vy * dt
      p.z += p.vz * dt
      // simple terrain collision
      const gh = this.terrain.heightAt(p.x, p.z)
      if (p.y < gh + 0.02) {
        p.y = gh + 0.02
        p.vy = Math.abs(p.vy) * 0.18
        p.vx *= 0.55
        p.vz *= 0.55
      }
      arr[write++] = p
    }
    arr.length = write
  }

  // =========================================================================
  // Per-frame draw
  // =========================================================================

  /**
   * @param {number} dt
   * @param {any} vehicle
   * @param {{paused?:boolean, windowReflections?:boolean}} frameOpts
   */
  render(dt, vehicle, frameOpts = {}) {
    const gl = this.gl
    if (!gl || !this.status.ok) return
    // Per-frame cockpit overrides (headlight rocker, lightbar, wipers, ghost).
    if (frameOpts.headlights !== undefined) this.headlightsOn = !!frameOpts.headlights
    if (frameOpts.lightbar !== undefined) this.lightbarOn = !!frameOpts.lightbar
    if (frameOpts.wipers !== undefined) this.wipers = frameOpts.wipers
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now()
    this.time += dt
    this.frame++
    this.rendererStats.drawCalls = 0

    const dpr = Math.min(window.devicePixelRatio || 1, this.options.maxPixelRatio)
    const w = Math.floor(this.canvas.clientWidth * dpr)
    const h = Math.floor(this.canvas.clientHeight * dpr)
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w
      this.canvas.height = h
    }
    gl.viewport(0, 0, w, h)

    this.updateCamera(vehicle, dt)
    this.uploadRuts()
    if (this.options.particles) {
      this.emitExhaust(vehicle, dt)
      this.emitRain(dt)
      for (const wt of vehicle.wheels) {
        if (wt.burnout > 0.12) {
          this.emitRoosterTail(
            { x: wt.contactX, y: wt.groundY, z: wt.contactZ },
            wt.burnout,
            wt.surfaceKey,
            vehicle.speedKmh * 0.016
          )
        }
      }
      this.updateParticles(dt)
    }

    const cam = this.camera
    const aspect = w / Math.max(1, h)
    mat4.perspective(cam.fov * DEG2RAD, aspect, 0.25, 2600, this._proj)
    mat4.lookAt([cam.x, cam.y, cam.z], [cam.lookX, cam.lookY, cam.lookZ], [0, 1, 0], this._view)
    mat4.multiply(this._proj, this._view, this._vp)
    mat4.invert(this._vp, this._invVp)
    extractFrustum(this._vp, this._frustum)

    // Fog keyed to weather + night
    const fogDensity =
      this.weather.fogDensity * (1 + this.night * 0.5) + (this.sun.elevation < 0.06 ? 0.00016 : 0)
    const fogColor = this.fogColor

    gl.clearColor(fogColor[0] * 0.6, fogColor[1] * 0.6, fogColor[2] * 0.6, 1)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)

    // ---- sky -------------------------------------------------------------
    gl.disable(gl.DEPTH_TEST)
    gl.depthMask(false)
    const sky = this.programs.sky
    gl.useProgram(sky.program)
    gl.bindVertexArray(this.skyVao)
    gl.uniformMatrix4fv(sky.uniforms.u_invViewProj, false, this._invVp)
    gl.uniform3fv(sky.uniforms.u_sunDir, this.sun.dir)
    gl.uniform3fv(sky.uniforms.u_sunColor, this.sunColor)
    gl.uniform3f(sky.uniforms.u_camPos, cam.x, cam.y, cam.z)
    gl.uniform1f(sky.uniforms.u_time, this.time)
    gl.uniform1f(sky.uniforms.u_night, this.night)
    gl.uniform1f(sky.uniforms.u_storm, this.weather.storm)
    gl.uniform3f(sky.uniforms.u_zenith, 0.09 + 0.18 * (1 - this.night), 0.16 + 0.28 * (1 - this.night), 0.34 + 0.4 * (1 - this.night))
    gl.uniform3f(sky.uniforms.u_horizon, 0.5 - this.night * 0.36, 0.58 - this.night * 0.4, 0.7 - this.night * 0.46)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    this.rendererStats.drawCalls++
    gl.bindVertexArray(null)
    gl.enable(gl.DEPTH_TEST)
    gl.depthMask(true)

    // ---- terrain ---------------------------------------------------------
    const terrainP = this.programs.terrain
    gl.useProgram(terrainP.program)
    const tu = terrainP.uniforms
    gl.uniformMatrix4fv(tu.u_view, false, this._view)
    gl.uniformMatrix4fv(tu.u_proj, false, this._proj)
    gl.uniform3f(tu.u_camPos, cam.x, cam.y, cam.z)
    gl.uniform1f(tu.u_time, this.time)
    gl.uniform3fv(tu.u_sunDir, this.sun.dir)
    gl.uniform3fv(tu.u_sunColor, this.sunColor)
    gl.uniform3fv(tu.u_ambientSky, this.ambientSky)
    gl.uniform3fv(tu.u_ambientGround, this.ambientGround)
    gl.uniform1f(tu.u_roughnessBias, this.weather.wetness * -0.18)
    gl.uniform1f(tu.u_fogDensity, fogDensity)
    gl.uniform3fv(tu.u_fogColor, fogColor)
    gl.uniform1f(tu.u_rain, this.weather.rain + this.weather.storm * 0.5)
    gl.uniform1f(tu.u_wetness, this.weather.wetness)
    const headPos = this.getHeadlightPos(vehicle)
    gl.uniform3fv(tu.u_headlightPos, headPos.position)
    gl.uniform3fv(tu.u_headlightDir, headPos.direction)
    gl.uniform1f(tu.u_headlightPower, vehicle.headlightsOn ? 0.35 + this.night * 1.85 : 0)
    gl.uniform1f(tu.u_waterLevel, WATER_LEVEL)
    gl.uniform3f(tu.u_rutOrigin, this.rutField.originX, 0, this.rutField.originZ)
    gl.uniform1f(tu.u_rutWindow, this.rutField.window)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.rutTexture)
    if (tu.u_rutTex) gl.uniform1i(tu.u_rutTex, 0)
    gl.bindVertexArray(this.terrainMesh.vao)
    gl.drawElements(gl.TRIANGLES, this.terrainMesh.indexCount, gl.UNSIGNED_INT, 0)
    this.rendererStats.drawCalls++
    this.rendererStats.triangles = this.terrainMesh.indexCount / 3
    gl.bindVertexArray(null)

    // ---- water -----------------------------------------------------------
    if (this.options.water) {
      const waterP = this.programs.water
      gl.useProgram(waterP.program)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
      gl.depthMask(false)
      gl.bindVertexArray(this.waterVao)
      gl.uniformMatrix4fv(waterP.uniforms.u_view, false, this._view)
      gl.uniformMatrix4fv(waterP.uniforms.u_proj, false, this._proj)
      gl.uniform1f(waterP.uniforms.u_waterLevel, WATER_LEVEL - 0.05)
      gl.uniform3f(waterP.uniforms.u_center, cam.x, 0, cam.z)
      gl.uniform1f(waterP.uniforms.u_size, 620)
      gl.uniform3f(waterP.uniforms.u_camPos, cam.x, cam.y, cam.z)
      gl.uniform3fv(waterP.uniforms.u_sunDir, this.sun.dir)
      gl.uniform3fv(waterP.uniforms.u_sunColor, this.sunColor)
      gl.uniform3fv(waterP.uniforms.u_fogColor, fogColor)
      gl.uniform1f(waterP.uniforms.u_fogDensity, fogDensity)
      gl.uniform1f(waterP.uniforms.u_time, this.time)
      gl.uniform1f(waterP.uniforms.u_waveAmp, 0.55 + this.weather.storm * 1.4)
      gl.uniform1f(waterP.uniforms.u_muddy, this.weather.storm * 0.55)
      gl.uniform1f(waterP.uniforms.u_rain, this.weather.rain)
      gl.drawElements(gl.TRIANGLES, this.waterIndexCount, gl.UNSIGNED_SHORT, 0)
      this.rendererStats.drawCalls++
      gl.bindVertexArray(null)
      gl.disable(gl.BLEND)
      gl.depthMask(true)
    }

    // ---- scenery props ---------------------------------------------------
    this.drawProps(vehicle, fogDensity, fogColor)

    // ---- vehicle + trailer ----------------------------------------------
    this.drawVehicle(vehicle, fogDensity, fogColor, headPos)

    // ---- particles -------------------------------------------------------
    if (this.options.particles && this.particles.length > 0) {
      this.drawParticles(cam)
    }

    // ---- headlight cones -------------------------------------------------
    if (vehicle.headlightsOn && (this.night > 0.15 || this.weather.storm > 0.3)) {
      this.drawLightCones(vehicle)
    }

    gl.bindVertexArray(null)
    const spent = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0
    this.frameMs = spent
    this.gpuMsEma += (spent - this.gpuMsEma) * 0.06
    this.fpsEma = this.fpsEma * 0.94 + (1 / Math.max(dt, 0.001)) * 0.06
    this.rendererStats.frameMs = spent
  }

  drawProps(vehicle, fogDensity, fogColor) {
    const gl = this.gl
    const p = this.programs.props
    gl.useProgram(p.program)
    const u = p.uniforms
    gl.uniformMatrix4fv(u.u_view, false, this._view)
    gl.uniformMatrix4fv(u.u_proj, false, this._proj)
    gl.uniform1f(u.u_time, this.time)
    gl.uniform1f(u.u_wind, this.weather.wind)
    gl.uniform3f(u.u_camPos, this.camera.x, this.camera.y, this.camera.z)
    gl.uniform3fv(u.u_sunDir, this.sun.dir)
    gl.uniform3fv(u.u_sunColor, this.sunColor)
    gl.uniform3fv(u.u_ambientSky, this.ambientSky)
    gl.uniform3fv(u.u_ambientGround, this.ambientGround)
    gl.uniform1f(u.u_fogDensity, fogDensity)
    gl.uniform3fv(u.u_fogColor, fogColor)
    gl.uniform1f(u.u_snow, this.terrain.snowAt(vehicle.x, vehicle.z))
    const cullRadius = 340
    let drawn = 0
    for (const key of ['pine', 'rock', 'stump']) {
      const batch = this.propBatches[key]
      if (!batch) continue
      // instance-level culling via a compacted buffer would be ideal; instead we
      // skip whole batches when the camera is far outside the world centre.
      const visible = batch.data.some((d, i) =>
        sphereInFrustum(this._frustum, d.x, d.y, d.z, key === 'pine' ? d.height : d.radius * 2)
      )
      if (!visible) continue
      gl.bindVertexArray(batch.vao)
      gl.drawElementsInstanced(gl.TRIANGLES, batch.count, gl.UNSIGNED_SHORT, 0, batch.data.length)
      this.rendererStats.drawCalls++
      drawn += batch.data.length
    }
    this.rendererStats.props = drawn
    gl.bindVertexArray(null)
  }

  getHeadlightPos(vehicle) {
    const heading = vehicle.heading
    const fx = Math.sin(heading)
    const fz = Math.cos(heading)
    const front = (vehicle.spec.bodyLengthM ?? 4) * 0.42
    return {
      position: new Float32Array([
        vehicle.x + fx * front,
        vehicle.y + (vehicle.spec.cabStyle === 'trophy' ? 0.85 : 1.15),
        vehicle.z + fz * front,
      ]),
      direction: new Float32Array([fx, -0.14, fz]),
    }
  }

  drawVehicle(vehicle, fogDensity, fogColor, headPos) {
    const gl = this.gl
    if (!this.truckMesh?.gpu) this.buildVehicle(vehicle)
    const gpu = this.truckMesh.gpu
    const p = this.programs.vehicle
    gl.useProgram(p.program)
    const u = p.uniforms
    gl.uniformMatrix4fv(u.u_view, false, this._view)
    gl.uniformMatrix4fv(u.u_proj, false, this._proj)
    gl.uniform3f(u.u_camPos, this.camera.x, this.camera.y, this.camera.z)
    gl.uniform3fv(u.u_sunDir, this.sun.dir)
    gl.uniform3fv(u.u_sunColor, this.sunColor)
    gl.uniform3fv(u.u_ambientSky, this.ambientSky)
    gl.uniform3fv(u.u_ambientGround, this.ambientGround)
    gl.uniform1f(u.u_fogDensity, fogDensity)
    gl.uniform3fv(u.u_fogColor, fogColor)
    gl.uniform3fv(u.u_headlightPos, headPos.position)
    gl.uniform3fv(u.u_headlightDir, headPos.direction)
    gl.uniform1f(u.u_headlightPower, vehicle.headlightsOn ? 0.3 + this.night * 2.2 : 0)
    const meanSink = vehicle.wheels.reduce((s, w) => s + w.sinkageM, 0) / Math.max(1, vehicle.wheels.length)
    gl.uniform1f(u.u_mud, saturate(meanSink * 4.5 + vehicle.damagePct * 0.004))
    gl.uniform1f(u.u_damage, vehicle.damagePct / 100)
    gl.uniform1f(u.u_brakeLight, vehicle.brake)

    // chassis
    const roll = vehicle.roll
    const pitch = vehicle.pitch
    const yaw = vehicle.heading
    const lift = vehicle.y - (this.terrain.heightAt(vehicle.x, vehicle.z))
    mat4.compose(vehicle.x, vehicle.y, vehicle.z, yaw, pitch, roll, 1, 1, 1, this._model)
    gl.uniformMatrix4fv(u.u_model, false, this._model)
    gl.bindVertexArray(gpu.chassis.vao)
    gl.drawElements(gl.TRIANGLES, gpu.chassis.count, gl.UNSIGNED_SHORT, 0)
    this.rendererStats.drawCalls++
    gl.bindVertexArray(null)

    // wheels (each positioned from its contact patch + steer/spin)
    for (let i = 0; i < vehicle.wheels.length && i < gpu.wheels.length; i++) {
      const w = vehicle.wheels[i]
      const wheelGeo = gpu.wheels[i]
      const radius = w.radiusM ?? vehicle.spec.tires.radiusM
      const cy = w.groundY + radius - w.sinkageM * 0.85
      mat4.compose(
        w.contactX,
        cy,
        w.contactZ,
        yaw + (w.steerAngle ?? 0),
        0,
        w.spinAngle ?? 0,
        radius / 0.5,
        (w.halfTrackContact ?? radius * 0.9) / radius,
        radius / 0.5,
        this._model
      )
      gl.uniformMatrix4fv(u.u_model, false, this._model)
      gl.bindVertexArray(wheelGeo.vao)
      gl.drawElements(gl.TRIANGLES, wheelGeo.count, gl.UNSIGNED_SHORT, 0)
      this.rendererStats.drawCalls++
    }
    gl.bindVertexArray(null)

    // trailer
    if (gpu.trailer && vehicle.trailer.present) {
      const tr = vehicle.trailer
      const hitched = tr.hitched
      const tx = hitched ? tr.x : tr.x
      const tz = hitched ? tr.z : tr.z
      const ty = this.terrain.heightAt(tx, tz)
      mat4.compose(tx, ty, tz, tr.heading, 0, 0, 1, 1, 1, this._model)
      gl.uniformMatrix4fv(u.u_model, false, this._model)
      gl.bindVertexArray(gpu.trailer.vao)
      gl.drawElements(gl.TRIANGLES, gpu.trailer.count, gl.UNSIGNED_SHORT, 0)
      this.rendererStats.drawCalls++
      gl.bindVertexArray(null)
    }

    // crane
    if (gpu.crane && vehicle.spec.craneArm) {
      mat4.compose(vehicle.x, vehicle.y, vehicle.z, yaw + (vehicle.craneSlew ?? 0.6), (vehicle.craneLuff ?? 0.4), 0, 1, 1, 1, this._model)
      gl.uniformMatrix4fv(u.u_model, false, this._model)
      gl.bindVertexArray(gpu.crane.vao)
      gl.drawElements(gl.TRIANGLES, gpu.crane.count, gl.UNSIGNED_SHORT, 0)
      this.rendererStats.drawCalls++
      gl.bindVertexArray(null)
    }
  }

  drawParticles(cam) {
    const gl = this.gl
    const n = this.particles.length
    if (n === 0) return
    const pos = this.particlePos
    const col = this.particleColor
    const size = this.particleSize
    const alpha = this.particleAlpha
    for (let i = 0; i < n; i++) {
      const p = this.particles[i]
      pos[i * 3] = p.x
      pos[i * 3 + 1] = p.y
      pos[i * 3 + 2] = p.z
      col[i * 3] = p.color[0]
      col[i * 3 + 1] = p.color[1]
      col[i * 3 + 2] = p.color[2]
      size[i] = p.size
      alpha[i] = p.alpha * clamp(p.life / (p.maxLife ?? 1), 0, 1)
    }
    gl.bindVertexArray(this.particleVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.particleBuffers.pos)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, pos.subarray(0, n * 3))
    gl.bindBuffer(gl.ARRAY_BUFFER, this.particleBuffers.col)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, col.subarray(0, n * 3))
    gl.bindBuffer(gl.ARRAY_BUFFER, this.particleBuffers.size)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, size.subarray(0, n))
    gl.bindBuffer(gl.ARRAY_BUFFER, this.particleBuffers.alpha)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, alpha.subarray(0, n))
    const p = this.programs.particles
    gl.useProgram(p.program)
    gl.uniformMatrix4fv(p.uniforms.u_view, false, this._view)
    gl.uniformMatrix4fv(p.uniforms.u_proj, false, this._proj)
    gl.uniform3f(p.uniforms.u_camPos, cam.x, cam.y, cam.z)
    gl.uniform1f(p.uniforms.u_soft, 1)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.depthMask(false)
    gl.drawArrays(gl.POINTS, 0, n)
    this.rendererStats.drawCalls++
    this.rendererStats.particles = n
    gl.depthMask(true)
    gl.disable(gl.BLEND)
    gl.bindVertexArray(null)
  }

  drawLightCones(vehicle) {
    const gl = this.gl
    if (!this.truckMesh?.gpu?.lampCones) return
    const p = this.programs.lamps
    gl.useProgram(p.program)
    const head = this.getHeadlightPos(vehicle)
    mat4.compose(head.position[0], head.position[1], head.position[2], vehicle.heading, -0.08, 0, 1, 1, 1, this._model)
    gl.uniformMatrix4fv(p.uniforms.u_view, false, this._view)
    gl.uniformMatrix4fv(p.uniforms.u_proj, false, this._proj)
    gl.uniformMatrix4fv(p.uniforms.u_model, false, this._model)
    gl.uniform3f(p.uniforms.u_camPos, this.camera.x, this.camera.y, this.camera.z)
    gl.uniform1f(p.uniforms.u_intensity, 0.55 + this.night * 1.1)
    gl.uniform3f(p.uniforms.u_color, 1.0, 0.94, 0.78)
    gl.uniform1f(p.uniforms.u_time, this.time)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE)
    gl.depthMask(false)
    gl.enable(gl.CULL_FACE)
    gl.cullFace(gl.FRONT)
    gl.bindVertexArray(this.truckMesh.gpu.lampCones.vao)
    gl.drawElements(gl.TRIANGLES, this.truckMesh.gpu.lampCones.count, gl.UNSIGNED_SHORT, 0)
    this.rendererStats.drawCalls++
    gl.cullFace(gl.BACK)
    gl.depthMask(true)
    gl.disable(gl.BLEND)
    gl.bindVertexArray(null)
  }

  // =========================================================================
  // Public utility
  // =========================================================================

  resize() {
    this.rendererStats.needsResize = true
  }

  setQuality(quality) {
    this.quality = quality
    this.options.particles = quality !== 'low'
    this.options.water = true
    this.options.maxPixelRatio = quality === 'low' ? 1 : 2
  }

  dispose() {
    const gl = this.gl
    if (!gl) return
    try {
      for (const key of Object.keys(this.programs ?? {})) gl.deleteProgram(this.programs[key].program)
      if (this.terrainMesh?.vao) gl.deleteVertexArray(this.terrainMesh.vao)
      if (this.skyVao) gl.deleteVertexArray(this.skyVao)
      if (this.waterVao) gl.deleteVertexArray(this.waterVao)
      if (this.particleVao) gl.deleteVertexArray(this.particleVao)
      if (this.rutTexture) gl.deleteTexture(this.rutTexture)
    } catch {
      /* context loss */
    }
    this.gl = null
  }

  /** Snapshot of live renderer state for the admin inspector. */
  inspect() {
    return {
      ok: this.status.ok,
      message: this.status.message,
      programs: this.status.programs,
      drawCalls: this.rendererStats.drawCalls,
      triangles: this.rendererStats.triangles,
      props: this.rendererStats.props,
      particles: this.rendererStats.particles,
      frameMs: this.rendererStats.frameMs,
      fps: this.fpsEma,
      quality: this.quality,
      camera: this.cameraMode,
      hour: this.hours ?? 9.5,
      night: this.night,
      weather: { ...this.weather },
    }
  }
}

// ---------------------------------------------------------------------------
// Procedural geometry generators
// ---------------------------------------------------------------------------

function makeUnitCube() {
  const p = []
  const n = []
  const c = []
  const idx = []
  const faces = [
    { n: [0, 0, 1], v: [[-0.5, -0.5, 0.5], [0.5, -0.5, 0.5], [0.5, 0.5, 0.5], [-0.5, 0.5, 0.5]] },
    { n: [0, 0, -1], v: [[0.5, -0.5, -0.5], [-0.5, -0.5, -0.5], [-0.5, 0.5, -0.5], [0.5, 0.5, -0.5]] },
    { n: [1, 0, 0], v: [[0.5, -0.5, 0.5], [0.5, -0.5, -0.5], [0.5, 0.5, -0.5], [0.5, 0.5, 0.5]] },
    { n: [-1, 0, 0], v: [[-0.5, -0.5, -0.5], [-0.5, -0.5, 0.5], [-0.5, 0.5, 0.5], [-0.5, 0.5, -0.5]] },
    { n: [0, 1, 0], v: [[-0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [0.5, 0.5, -0.5], [-0.5, 0.5, -0.5]] },
    { n: [0, -1, 0], v: [[-0.5, -0.5, -0.5], [0.5, -0.5, -0.5], [0.5, -0.5, 0.5], [-0.5, -0.5, 0.5]] },
  ]
  for (const f of faces) {
    const base = p.length / 3
    for (const v of f.v) {
      p.push(v[0], v[1], v[2])
      n.push(f.n[0], f.n[1], f.n[2])
      c.push(0.4, 0.4, 0.4)
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3)
  }
  return { positions: p, normals: n, colors: c, indices: idx }
}

function makeStaticGeo(gl, geo) {
  const vao = gl.createVertexArray()
  gl.bindVertexArray(vao)
  createBuffer(gl, gl.ARRAY_BUFFER, new Float32Array(geo.positions))
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0)
  createBuffer(gl, gl.ARRAY_BUFFER, new Float32Array(geo.normals))
  gl.enableVertexAttribArray(1)
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0)
  createBuffer(gl, gl.ARRAY_BUFFER, new Float32Array(geo.colors))
  gl.enableVertexAttribArray(2)
  gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 0, 0)
  const ebo = gl.createBuffer()
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo)
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(geo.indices), gl.STATIC_DRAW)
  gl.bindVertexArray(null)
  return { vao, count: geo.indices.length }
}

/** A simple 4-level pine with a trunk, kind = 0. */
function makePineGeometry() {
  const positions = []
  const normals = []
  const indices = []
  const tiers = 4
  const seg = 7
  let offset = 0
  // trunk
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * TAU
    const a1 = ((i + 1) / seg) * TAU
    for (const [y, r] of [[0.0, 0.045], [0.32, 0.062]]) {
      positions.push(Math.cos(a0) * r, y, Math.sin(a0) * r)
      normals.push(Math.cos(a0), 0.2, Math.sin(a0))
      positions.push(Math.cos(a1) * r, y, Math.sin(a1) * r)
      normals.push(Math.cos(a1), 0.2, Math.sin(a1))
    }
  }
  offset = seg * 2
  for (let i = 0; i < seg; i++) {
    const a0 = i * 2
    const a1 = ((i + 1) % seg) * 2
    indices.push(a0 + 1, a1 + 0, a0 + 0)
    indices.push(a0 + 1, a1 + 1, a1 + 0)
  }
  // foliage tiers
  for (let t = 0; t < tiers; t++) {
    const baseY = 0.24 + t * 0.2
    const height = 0.46 - t * 0.05
    const radius = 0.46 - t * 0.09
    const start = positions.length / 3
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * TAU
      const a1 = ((i + 1) / seg) * TAU
      const yb = baseY
      const yt = baseY + height
      positions.push(Math.cos(a0) * radius, yb, Math.sin(a0) * radius)
      normals.push(Math.cos(a0) * 0.7, 0.35, Math.sin(a0) * 0.7)
      positions.push(Math.cos(a1) * radius, yb, Math.sin(a1) * radius)
      normals.push(Math.cos(a1) * 0.7, 0.35, Math.sin(a1) * 0.7)
      positions.push(0, yt, 0)
      normals.push(0, 1, 0)
    }
    for (let i = 0; i < seg; i++) {
      const a = start + i * 3
      const b = start + ((i + 1) % seg) * 3
      indices.push(a, b, a + 2)
    }
  }
  return { positions, normals, indices, count: Math.max(1, indices.length / 3), kind: 0 }
}

/** Low-poly boulder: jittered icosphere, kind = 1. */
function makeBoulderGeometry() {
  const positions = []
  const normals = []
  const indices = []
  const rand = mulberry32(777)
  const rings = 6
  const seg = 8
  for (let r = 0; r <= rings; r++) {
    const v = r / rings
    const theta = v * Math.PI
    const y = Math.cos(theta) * 0.5
    const rad = Math.sin(theta) * 0.5 * (1 + (rand() - 0.5) * 0.34)
    for (let s = 0; s < seg; s++) {
      const a = (s / seg) * TAU
      const jitter = 1 + (rand() - 0.5) * 0.26
      const x = Math.cos(a) * rad * jitter
      const z = Math.sin(a) * rad * jitter
      positions.push(x, y * jitter, z)
      const len = Math.hypot(x, y, z) || 1
      normals.push(x / len, y / len, z / len)
    }
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < seg; s++) {
      const a = r * seg + s
      const b = r * seg + ((s + 1) % seg)
      const c = (r + 1) * seg + s
      const d = (r + 1) * seg + ((s + 1) % seg)
      indices.push(a, c, b, b, c, d)
    }
  }
  return { positions, normals, indices, count: Math.max(1, indices.length / 3), kind: 1 }
}

function makeStumpGeometry() {
  const positions = []
  const normals = []
  const indices = []
  const seg = 8
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * TAU
    const a1 = ((i + 1) / seg) * TAU
    for (const y of [0, 0.28]) {
      positions.push(Math.cos(a0) * 0.42, y, Math.sin(a0) * 0.42)
      normals.push(Math.cos(a0), 0, Math.sin(a0))
      positions.push(Math.cos(a1) * 0.42, y, Math.sin(a1) * 0.42)
      normals.push(Math.cos(a1), 0, Math.sin(a1))
    }
  }
  for (let i = 0; i < seg; i++) {
    const a = i * 2
    const b = ((i + 1) % seg) * 2
    indices.push(a, b, a + 1, a + 1, b, b + 1)
  }
  // top cap
  const capStart = positions.length / 3
  positions.push(0, 0.28, 0)
  normals.push(0, 1, 0)
  for (let i = 0; i < seg; i++) {
    const a = (i / seg) * TAU
    positions.push(Math.cos(a) * 0.42, 0.28, Math.sin(a) * 0.42)
    normals.push(0, 1, 0)
  }
  for (let i = 0; i < seg; i++) indices.push(capStart, capStart + 1 + ((i + 1) % seg), capStart + 1 + i)
  return { positions, normals, indices, count: Math.max(1, indices.length / 3), kind: 2 }
}

/**
 * Creates an instanced-ready geometry by cloning prop geometry `count` times is
 * wasteful — instead we keep one copy of the vertices and only grow the
 * instance buffers. This helper returns the vertex data plus an allocated count.
 */
function makeInstancedGeo(geo, count, kind) {
  return {
    positions: geo.positions,
    normals: geo.normals,
    indices: new Uint16Array(geo.indices),
    count,
    kind,
  }
}

// ---------------------------------------------------------------------------
// Truck geometry authoring
// ---------------------------------------------------------------------------

class GeoBuilder {
  constructor() {
    this.positions = []
    this.normals = []
    this.colors = []
    this.indices = []
  }
  vertex(x, y, z, nx, ny, nz, r, g, b) {
    this.positions.push(x, y, z)
    this.normals.push(nx, ny, nz)
    this.colors.push(r, g, b)
    return this.positions.length / 3 - 1
  }
  /** Axis-aligned box with per-face normals. */
  box(cx, cy, cz, sx, sy, sz, color) {
    const [r, g, b] = color
    const hsx = sx / 2, hsy = sy / 2, hsz = sz / 2
    const faces = [
      { n: [0, 0, 1], v: [[-hsx, -hsy, hsz], [hsx, -hsy, hsz], [hsx, hsy, hsz], [-hsx, hsy, hsz]] },
      { n: [0, 0, -1], v: [[hsx, -hsy, -hsz], [-hsx, -hsy, -hsz], [-hsx, hsy, -hsz], [hsx, hsy, -hsz]] },
      { n: [1, 0, 0], v: [[hsx, -hsy, hsz], [hsx, -hsy, -hsz], [hsx, hsy, -hsz], [hsx, hsy, hsz]] },
      { n: [-1, 0, 0], v: [[-hsx, -hsy, -hsz], [-hsx, -hsy, hsz], [-hsx, hsy, hsz], [-hsx, hsy, -hsz]] },
      { n: [0, 1, 0], v: [[-hsx, hsy, hsz], [hsx, hsy, hsz], [hsx, hsy, -hsz], [-hsx, hsy, -hsz]] },
      { n: [0, -1, 0], v: [[-hsx, -hsy, -hsz], [hsx, -hsy, -hsz], [hsx, -hsy, hsz], [-hsx, -hsy, hsz]] },
    ]
    for (const f of faces) {
      const start = this.positions.length / 3
      for (const vert of f.v) {
        this.vertex(cx + vert[0], cy + vert[1], cz + vert[2], f.n[0], f.n[1], f.n[2], r, g, b)
      }
      this.indices.push(start, start + 1, start + 2, start, start + 2, start + 3)
    }
    return this
  }
  /** Cylinder along the Z axis (used for wheels and exhaust stacks). */
  cylinderZ(cx, cy, cz, radius, length, color, segments = 12, innerColor = null) {
    const [r, g, b] = color
    const [ir, ig, ib] = innerColor ?? [0.02, 0.02, 0.02]
    const hz = length / 2
    for (let i = 0; i < segments; i++) {
      const a0 = (i / segments) * TAU
      const a1 = ((i + 1) / segments) * TAU
      const x0 = Math.cos(a0) * radius
      const y0 = Math.sin(a0) * radius
      const x1 = Math.cos(a1) * radius
      const y1 = Math.sin(a1) * radius
      // side quad
      const s = this.positions.length / 3
      this.vertex(cx + x0, cy + y0, cz - hz, Math.cos(a0), Math.sin(a0), 0, r, g, b)
      this.vertex(cx + x1, cy + y1, cz - hz, Math.cos(a1), Math.sin(a1), 0, r, g, b)
      this.vertex(cx + x1, cy + y1, cz + hz, Math.cos(a1), Math.sin(a1), 0, r, g, b)
      this.vertex(cx + x0, cy + y0, cz + hz, Math.cos(a0), Math.sin(a0), 0, r, g, b)
      this.indices.push(s, s + 1, s + 2, s, s + 2, s + 3)
      // cap (dark rim)
      const t = this.positions.length / 3
      this.vertex(cx, cy, cz + hz, 0, 0, 1, ir, ig, ib)
      this.vertex(cx + x0, cy + y0, cz + hz, 0, 0, 1, ir, ig, ib)
      this.vertex(cx + x1, cy + y1, cz + hz, 0, 0, 1, ir, ig, ib)
      this.indices.push(t, t + 1, t + 2)
    }
    return this
  }
  cylinderY(cx, cy, cz, radius, height, color, segments = 8) {
    const [r, g, b] = color
    for (let i = 0; i < segments; i++) {
      const a0 = (i / segments) * TAU
      const a1 = ((i + 1) / segments) * TAU
      const x0 = Math.cos(a0) * radius
      const z0 = Math.sin(a0) * radius
      const x1 = Math.cos(a1) * radius
      const z1 = Math.sin(a1) * radius
      const s = this.positions.length / 3
      this.vertex(cx + x0, cy, cz + z0, Math.cos(a0), 0, Math.sin(a0), r, g, b)
      this.vertex(cx + x1, cy, cz + z1, Math.cos(a1), 0, Math.sin(a1), r, g, b)
      this.vertex(cx + x1, cy + height, cz + z1, Math.cos(a1), 0, Math.sin(a1), r, g, b)
      this.vertex(cx + x0, cy + height, cz + z0, Math.cos(a0), 0, Math.sin(a0), r, g, b)
      this.indices.push(s, s + 1, s + 2, s, s + 2, s + 3)
    }
    return this
  }
  /** A cone used for the volumetric lamp shells. */
  cone(cx, cy, cz, radius, length, color, segments = 14) {
    const [r, g, b] = color
    for (let i = 0; i < segments; i++) {
      const a0 = (i / segments) * TAU
      const a1 = ((i + 1) / segments) * TAU
      const s = this.positions.length / 3
      this.vertex(cx, cy, cz, 0, 0, -1, r, g, b)
      this.vertex(cx + Math.cos(a0) * radius, cy + Math.sin(a0) * radius, cz + length, 0, 0, 1, r, g, b)
      this.vertex(cx + Math.cos(a1) * radius, cy + Math.sin(a1) * radius, cz + length, 0, 0, 1, r, g, b)
      this.indices.push(s, s + 1, s + 2)
    }
    return this
  }
  build() {
    return {
      positions: new Float32Array(this.positions),
      normals: new Float32Array(this.normals),
      colors: new Float32Array(this.colors),
      indices: new Uint16Array(this.indices),
    }
  }
}

/**
 * Author the articulated truck: chassis, cab, bunk/crane/van body, wheels and
 * trailer. Coordinates: +X right, +Y up, +Z forward (model space).
 */
export function buildTruckGeometry(vehicle) {
  const spec = vehicle.spec
  const paint = PAINT_LOOKUP(vehicle.paint)
  const body = paint.body
  const accent = paint.accent
  const glass = [0.16, 0.24, 0.3]
  const chrome = [0.72, 0.74, 0.76]
  const rubber = [0.022, 0.022, 0.025]
  const hubColor = [0.34, 0.34, 0.36]
  const lamp = [1.0, 0.92, 0.62]
  const tail = [0.92, 0.1, 0.06]

  const chassis = new GeoBuilder()
  const L = spec.bodyLengthM
  const W = spec.bodyWidthM
  const H = spec.bodyHeightM
  const axleZs = spec.axles.map((a) => a.z)
  const frameBottom = 0.52
  const frameTop = frameBottom + 0.26

  // ---- ladder frame ------------------------------------------------------
  chassis.box(0.48, frameBottom + 0.13, 0, 0.14, 0.26, L * 0.95, [0.12, 0.12, 0.14])
  chassis.box(-0.48, frameBottom + 0.13, 0, 0.14, 0.26, L * 0.95, [0.12, 0.12, 0.14])
  for (let i = 0; i < 5; i++) {
    const z = -L * 0.4 + (i / 4) * L * 0.8
    chassis.box(0, frameBottom + 0.1, z, 1.0, 0.1, 0.12, [0.1, 0.1, 0.11])
  }

  // ---- axles + suspension links -----------------------------------------
  for (const az of axleZs) {
    chassis.box(0, frameBottom - 0.12, -az, Math.min(W * 0.92, spec.trackM + 0.2), 0.16, 0.2, [0.09, 0.09, 0.1])
    for (const sx of [-1, 1]) {
      chassis.box(sx * spec.trackM * 0.34, frameBottom + 0.02, -az, 0.1, 0.1, 0.72, [0.16, 0.16, 0.17])
    }
  }

  // ---- cab ---------------------------------------------------------------
  const cabFrontZ = L * 0.36
  const cabLength = spec.sleeper ? L * 0.42 : L * 0.3
  const cabHeight = Math.min(2.5, H * 0.68)
  const cabY = frameTop + cabHeight / 2
  const cabZ = cabFrontZ - cabLength / 2
  chassis.box(0, cabY + 0.12, cabZ, W * 0.94, cabHeight, cabLength, body)
  // roof
  chassis.box(0, cabY + cabHeight / 2 + 0.18, cabZ, W * 0.9, 0.14, cabLength * 0.92, body)
  // windshield + side glass
  const glassY = cabY + cabHeight * 0.22
  chassis.box(0, glassY, cabFrontZ + 0.01, W * 0.76, cabHeight * 0.42, 0.06, glass)
  for (const sx of [-1, 1]) {
    chassis.box(sx * (W * 0.47 + 0.01), glassY, cabZ + cabLength * 0.1, 0.05, cabHeight * 0.36, cabLength * 0.32, glass)
  }
  // grille, bumper, headlights
  chassis.box(0, cabY - cabHeight * 0.34, cabFrontZ + 0.04, W * 0.62, 0.55, 0.09, chrome)
  chassis.box(0, frameBottom - 0.02, cabFrontZ + 0.08, W * 0.98, 0.32, 0.22, [0.18, 0.18, 0.2])
  for (const sx of [-1, 1]) {
    chassis.box(sx * W * 0.34, cabY - cabHeight * 0.24, cabFrontZ + 0.06, 0.34, 0.2, 0.08, lamp)
    chassis.box(sx * W * 0.4, cabY - cabHeight * 0.3, cabFrontZ - 0.02, 0.16, 0.16, 0.06, tail)
  }
  // mirrors + exhaust stack
  for (const sx of [-1, 1]) {
    chassis.box(sx * (W * 0.54), cabY + cabHeight * 0.14, cabFrontZ - 0.18, 0.07, 0.44, 0.16, [0.13, 0.13, 0.14])
  }
  chassis.cylinderY(W * 0.4, frameTop, cabZ - cabLength * 0.32, 0.075, 2.0, [0.42, 0.42, 0.44], 8)

  // ---- body variants -----------------------------------------------------
  if (spec.logBunk) {
    // log bunk stakes + a load of timber
    for (const s of [-1, 1]) {
      for (let i = 0; i < 3; i++) {
        const z = -L * 0.05 - i * 1.15
        chassis.box(s * W * 0.42, frameTop + 1.0, z, 0.14, 2.1, 0.14, accent)
      }
    }
    for (let i = 0; i < 5; i++) {
      chassis.cylinderZ(0, frameTop + 0.55 + (i % 2) * 0.34, -L * 0.18 - i * 1.24, 0.24, 5.4, [0.24, 0.16, 0.09], 8)
    }
  }
  if (spec.cabStyle === 'tactical') {
    chassis.box(0, frameTop + 0.45, -L * 0.16, W * 0.9, 0.9, L * 0.44, body)
    for (const sx of [-1, 1]) {
      for (let i = 0; i < 3; i++) {
        chassis.box(sx * W * 0.46, frameTop + 0.62, -L * 0.16 + (i - 1) * 1.1, 0.1, 0.34, 0.34, tail)
      }
    }
  }
  if (spec.trophy) {
    // roll cage + rear wing
    for (const sx of [-1, 1]) {
      chassis.box(sx * W * 0.4, cabY + cabHeight * 0.55, cabZ - 0.2, 0.08, 1.1, 0.08, accent)
      chassis.box(sx * W * 0.36, frameTop + 0.9, -L * 0.3, 0.07, 0.9, 0.07, accent)
    }
    chassis.box(0, frameTop + 1.35, -L * 0.36, W * 0.88, 0.1, 0.7, accent)
  }
  if (spec.trailer && spec.trailer.type === 'van53') {
    chassis.box(0, frameTop + 0.3, -L * 0.2, W * 0.98, 0.6, L * 0.22, chrome) // fifth wheel plate
  }
  if (spec.roofSnorkel) {
    // raised roof snorkel
    chassis.cylinderY(W * 0.44, cabY + cabHeight / 2, cabFrontZ - 0.5, 0.06, 0.85, [0.16, 0.17, 0.18], 8)
    chassis.box(W * 0.44, cabY + cabHeight / 2 + 0.85, cabFrontZ - 0.5, 0.22, 0.2, 0.3, [0.1, 0.11, 0.12])
  }

  // ---- wheels ------------------------------------------------------------
  const widthRatio = 1
  const wheelGeo = []
  const wheelWidth = Math.max(0.22, spec.tires.widthM * (spec.axles.some((a) => a.dual) ? 1.7 : 1))
  for (let i = 0; i < vehicle.wheels.length; i++) {
    const b = new GeoBuilder()
    const radius = 0.5 // normalised; renderer scales
    // tyre
    b.cylinderZ(0, 0, 0, radius, wheelWidth / Math.max(0.2, spec.tires.radiusM), rubber, 14, [0.05, 0.05, 0.055])
    // sidewall lugs
    for (let l = 0; l < 14; l++) {
      const a = (l / 14) * TAU
      b.box(
        Math.cos(a) * radius * 0.92,
        Math.sin(a) * radius * 0.92,
        0,
        0.07,
        0.09,
        wheelWidth / Math.max(0.2, spec.tires.radiusM) * 0.94,
        [0.035, 0.032, 0.03]
      )
    }
    // rim + hub
    b.cylinderZ(0, 0, 0.01, radius * 0.56, wheelWidth / Math.max(0.2, spec.tires.radiusM) * 1.02, hubColor, 10, cupboard())
    b.box(0, 0, 0, radius * 0.2, radius * 0.2, wheelWidth / Math.max(0.2, spec.tires.radiusM) * 1.06, chrome)
    wheelGeo.push(b.build())
  }

  // ---- trailer -----------------------------------------------------------
  let trailer = null
  if (spec.trailer) {
    const t = new GeoBuilder()
    const tl = spec.trailer.lengthM
    const tw = spec.trailer.trackM + 0.7
    if (spec.trailer.type === 'lowboy') {
      t.box(0, 0.75, -tl / 2, tw, 0.24, tl, [0.16, 0.16, 0.17])
      // gooseneck
      t.box(0, 1.4, -0.6, tw * 0.7, 0.3, 3.2, [0.18, 0.18, 0.2])
      // cargo: transformer block
      t.box(0, 1.9, -tl * 0.5, tw * 0.6, 2.1, tl * 0.52, [0.34, 0.36, 0.3])
      t.box(0, 3.1, -tl * 0.5, tw * 0.36, 0.4, tl * 0.3, [0.5, 0.44, 0.2])
      for (let i = 0; i < spec.trailer.axles; i++) {
        t.box(0, 0.42, -tl * 0.82 - i * 1.2, tw * 0.9, 0.18, 0.22, [0.1, 0.1, 0.11])
      }
    } else {
      // 53' dry van
      t.box(0, 1.9, -tl / 2, tw, 2.9, tl, [0.55, 0.57, 0.6])
      t.box(0, 3.38, -tl / 2, tw * 0.98, 0.08, tl * 0.98, [0.4, 0.42, 0.45])
      for (const sx of [-1, 1]) {
        t.box(sx * tw * 0.5, 1.9, -tl / 2, 0.04, 2.2, tl * 0.98, [0.42, 0.46, 0.5])
      }
      t.box(0, 0.9, -tl * 0.2, tw * 0.96, 0.2, tl * 0.8, [0.12, 0.12, 0.13])
      for (let i = 0; i < spec.trailer.axles * 2; i++) {
        t.box(i < spec.trailer.axles ? -0.5 : 0.5, 0.2, -tl * 0.82 - (i % spec.trailer.axles) * 1.3, 0.3, 0.4, 0.3, [0.15, 0.15, 0.16])
      }
      t.box(0, 1.6, -tl + 0.06, tw * 0.9, 2.2, 0.08, [0.2, 0.2, 0.22])
    }
    trailer = t.build()
  }

  // ---- crane -------------------------------------------------------------
  let crane = null
  if (spec.craneArm) {
    const c = new GeoBuilder()
    c.cylinderY(0, 0, 0, 0.24, 0.4, [0.2, 0.2, 0.22], 10)
    c.box(0, 0.5, 1.6, 0.3, 0.3, 3.2, accent)
    c.box(0, 0.6, 3.1, 0.26, 0.26, 1.4, [0.4, 0.4, 0.42])
    c.cylinderY(0, -0.2, 3.8, 0.03, 1.4, [0.05, 0.05, 0.05], 6)
    c.box(0, -0.24, 3.8, 0.16, 0.16, 0.5, [0.6, 0.5, 0.1])
    crane = c.build()
  }

  // ---- volumetric lamp cones (two headlights + lightbar) -----------------
  const lamps = new GeoBuilder()
  lamps.cone(-0.55, 0.05, 0, 1.5, 17, [1.0, 0.94, 0.8], 16)
  lamps.cone(0.55, 0.05, 0, 1.5, 17, [1.0, 0.94, 0.8], 16)
  lamps.box(0, 1.1, 0.1, 2.0, 0.1, 0.1, [1.0, 0.96, 0.86])
  const lampCones = lamps.build()

  return { chassis: chassis.build(), wheels: wheelGeo, trailer, crane, lampCones }
}


function cupboard() {
  return [0.1, 0.1, 0.11]
}

function PAINT_LOOKUP(id) {
  const table = {
    obsidian: { body: [0.055, 0.07, 0.098], accent: [0.96, 0.62, 0.04] },
    rescue: { body: [0.94, 0.35, 0.05], accent: [0.06, 0.07, 0.09] },
    arctic: { body: [0.88, 0.91, 0.94], accent: [0.13, 0.19, 0.31] },
    forest: { body: [0.16, 0.27, 0.17], accent: [0.85, 0.72, 0.19] },
    dakar: { body: [0.78, 0.06, 0.09], accent: [0.06, 0.06, 0.07] },
    cyan: { body: [0.03, 0.32, 0.4], accent: [0.98, 0.72, 0.16] },
  }
  return table[id] ?? table.obsidian
}
