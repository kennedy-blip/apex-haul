/**
 * APEX-HAUL: OVERLAND — thermodynamic powertrain + 100 % procedural diesel audio
 * Pure ES2024 JavaScript. Zero TypeScript.
 *
 * Everything you hear is synthesised at runtime with the Web Audio API — there
 * are zero MP3/WAV assets in this project.
 *
 *   • Cylinder-firing pulse train:  f0 = (RPM / 60) · (N_cyl / 2)
 *   • Chebyshev harmonic waveshaper for the crankcase bark
 *   • Twin cabinet formants at 110 Hz (exhaust stack) + 240 Hz (block)
 *   • VGT turbo whine 3.2 kHz → 7.8 kHz, pitch-tracked to boost pressure
 *   • Jake-brake compression retarder staccato
 *   • Pneumatic air-brake release hiss + governor cut-out
 *   • Twin-trumpet air horn, reverse safety beeper, mud/water splash
 *
 * The module degrades gracefully: if `AudioContext` is unavailable (SSR, tests,
 * locked autoplay) every method is a no-op and `ready` stays false.
 */

import { clamp, saturate, lerp, smoothstep } from './mathCore.js'

export class DieselAudioEngine {
  constructor() {
    this.ctx = null
    this.ready = false
    this.muted = false
    this.master = null
    this.started = false
    this.noiseBuffer = null
    this.nodes = {}
    this.measuredRms = 0
    this.analyser = null
    this.pendingEvents = []
    this.lastGearClunk = 0
    this.firingHz = 0
    this.turboHz = 3200
    this.backfireCooldown = 0
  }

  /** Must be called from a user gesture (autoplay policy). */
  async ensureContext() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') await this.ctx.resume()
      return true
    }
    const AC = typeof window !== 'undefined' ? window.AudioContext || window.webkitAudioContext : null
    if (!AC) return false
    try {
      this.ctx = new AC({ latencyHint: 'interactive' })
    } catch {
      return false
    }
    this.buildGraph()
    this.ready = true
    return true
  }

  /** Build the permanent audio graph. */
  buildGraph() {
    const ctx = this.ctx
    this.master = ctx.createGain()
    this.master.gain.value = this.muted ? 0 : 0.34
    const comp = ctx.createDynamicsCompressor()
    comp.threshold.value = -14
    comp.knee.value = 18
    comp.ratio.value = 7
    comp.attack.value = 0.004
    comp.release.value = 0.22
    this.master.connect(comp).connect(ctx.destination)
    this.analyser = ctx.createAnalyser()
    this.analyser.fftSize = 512
    comp.connect(this.analyser)

    // ---- pink-ish noise buffer (shared) --------------------------------
    const seconds = 3
    const buffer = ctx.createBuffer(1, ctx.sampleRate * seconds, ctx.sampleRate)
    const data = buffer.getChannelData(0)
    let b0 = 0, b1 = 0, b2 = 0
    for (let i = 0; i < data.length; i++) {
      const white = Math.random() * 2 - 1
      b0 = 0.99765 * b0 + white * 0.0990460
      b1 = 0.96300 * b1 + white * 0.2965164
      b2 = 0.57000 * b2 + white * 1.0526913
      data[i] = (b0 + b1 + b2 + white * 0.1848) * 0.16
    }
    this.noiseBuffer = buffer

    // ---- engine firing pulse -------------------------------------------
    // A sawtooth at the firing frequency, waveshaped for cylinder bark.
    const engineOsc = ctx.createOscillator()
    engineOsc.type = 'sawtooth'
    engineOsc.frequency.value = 40
    const engineShape = ctx.createWaveShaper()
    engineShape.curve = chebyshevCurve([0, 0.85, 0.42, 0.24, 0.12, 0.07, 0.04])
    engineShape.oversample = '4x'
    const engineGain = ctx.createGain()
    engineGain.gain.value = 0
    // exhaust cabinet formant @110 Hz
    const exhaustFormant = ctx.createBiquadFilter()
    exhaustFormant.type = 'peaking'
    exhaustFormant.frequency.value = 110
    exhaustFormant.Q.value = 2.6
    exhaustFormant.gain.value = 11
    // block resonance @240 Hz
    const blockFormant = ctx.createBiquadFilter()
    blockFormant.type = 'peaking'
    blockFormant.frequency.value = 240
    blockFormant.Q.value = 3.4
    blockFormant.gain.value = 8
    const engineLow = ctx.createBiquadFilter()
    engineLow.type = 'lowpass'
    engineLow.frequency.value = 900
    engineLow.Q.value = 0.7
    engineOsc.connect(engineShape).connect(engineGain).connect(exhaustFormant).connect(blockFormant).connect(engineLow).connect(this.master)
    engineOsc.start()

    // sub-bass rumble (the "you feel it in your chest" layer)
    const subOsc = ctx.createOscillator()
    subOsc.type = 'sine'
    subOsc.frequency.value = 28
    const subGain = ctx.createGain()
    subGain.gain.value = 0
    subOsc.connect(subGain).connect(this.master)
    subOsc.start()

    // ---- combustion noise bed ------------------------------------------
    const noiseSrc = ctx.createBufferSource()
    noiseSrc.buffer = buffer
    noiseSrc.loop = true
    const noiseBand = ctx.createBiquadFilter()
    noiseBand.type = 'bandpass'
    noiseBand.frequency.value = 180
    noiseBand.Q.value = 0.6
    const noiseGain = ctx.createGain()
    noiseGain.gain.value = 0
    noiseSrc.connect(noiseBand).connect(noiseGain).connect(this.master)
    noiseSrc.start()

    // ---- VGT turbo whine -----------------------------------------------
    const turboOsc = ctx.createOscillator()
    turboOsc.type = 'sine'
    turboOsc.frequency.value = 3200
    const turboGain = ctx.createGain()
    turboGain.gain.value = 0
    const turboPan = ctx.createStereoPanner ? ctx.createStereoPanner() : null
    if (turboPan) {
      turboPan.pan.value = 0.42
      turboOsc.connect(turboGain).connect(turboPan).connect(this.master)
    } else {
      turboOsc.connect(turboGain).connect(this.master)
    }
    turboOsc.start()

    // ---- turbo compressor whistle (band-passed noise) -------------------
    const whistleSrc = ctx.createBufferSource()
    whistleSrc.buffer = buffer
    whistleSrc.loop = true
    const whistle = ctx.createBiquadFilter()
    whistle.type = 'bandpass'
    whistle.frequency.value = 4200
    whistle.Q.value = 9
    const whistleGain = ctx.createGain()
    whistleGain.gain.value = 0
    whistleSrc.connect(whistle).connect(whistleGain).connect(this.master)
    whistleSrc.start()

    this.nodes = {
      engineOsc, engineGain, subOsc, subGain, noiseSrc, noiseBand, noiseGain,
      turboOsc, turboGain, whistle, whistleGain, engineLow, whipserSrc: whistleSrc,
    }
  }

  setMuted(muted) {
    this.muted = muted
    if (this.master) this.master.gain.setTargetAtTime(muted ? 0 : 0.34, this.ctx.currentTime, 0.04)
  }

  setMasterVolume(v) {
    if (!this.master) return
    const g = clamp(v, 0, 1) * 0.5
    this.master.gain.setTargetAtTime(this.muted ? 0 : g, this.ctx.currentTime, 0.05)
  }

  /**
   * Per-frame mix update driven straight from the vehicle telemetry.
   * @param {any} v the VehicleDynamicsEngine
   * @param {{load?:number, surface?:string, underwater?:boolean}} opts
   */
  update(v, opts = {}) {
    if (!this.ready || !this.ctx) return
    const t = this.ctx.currentTime
    const eng = v.spec.engine
    const cylinders = eng.cylinders ?? 6
    // 4-stroke: one power pulse every 2 revolutions
    const firingHz = Math.max(6, (v.engineRpm / 60) * (cylinders / 2))
    this.firingHz = firingHz
    const running = v.engineOn && !v.hydrolocked
    const load = v.throttle
    const N = this.nodes

    N.engineOsc.frequency.setTargetAtTime(running ? firingHz : firingHz * 0.55, t, 0.03)
    const engineTarget = running ? 0.20 + load * 0.16 + v.turboBoostKPa * 0.00035 : 0
    N.engineGain.gain.setTargetAtTime(engineTarget, t, 0.05)
    N.subOsc.frequency.setTargetAtTime(running ? Math.max(22, firingHz * 0.5) : 18, t, 0.08)
    N.subGain.gain.setTargetAtTime(running ? 0.10 + load * 0.14 : 0, t, 0.06)
    N.noiseBand.frequency.setTargetAtTime(120 + firingHz * 1.4, t, 0.1)
    N.noiseGain.gain.setTargetAtTime(running ? 0.035 + load * 0.05 : 0, t, 0.08)

    const boostNorm = saturate(v.turboBoostKPa / Math.max(1, eng.turboMaxKPa))
    this.turboHz = lerp(3200, 7800, boostNorm)
    N.turboOsc.frequency.setTargetAtTime(this.turboHz, t, 0.06)
    N.turboGain.gain.setTargetAtTime(running ? boostNorm * 0.032 : 0, t, 0.09)
    N.whistle.frequency.setTargetAtTime(this.turboHz * 1.28, t, 0.07)
    N.whistleGain.gain.setTargetAtTime(running ? boostNorm * 0.022 : 0, t, 0.1)

    // Jake brake staccato: fast amplitude modulation of the exhaust
    if (v.jakeBrake && v.engineRpm > 900 && running) {
      const wobble = 0.5 + 0.5 * Math.sin(t * 42)
      N.engineGain.gain.setTargetAtTime(0.1 + wobble * 0.06, t, 0.012)
    }

    // gear clunk one-shot
    if (v.shiftClunk > 0.5 && t - this.lastGearClunk > 0.28) {
      this.lastGearClunk = t
      this.playGearClunk()
    }
    // gurgle / splash when deep in water
    if (v.waterDepthAtBody > 0.35 && Math.random() < 0.06) this.playSplash()
    // tyre howl in the mud
    if (Math.abs(v.telemetry?.meanSlipRatio ?? 0) > 0.4 && Math.random() < 0.04) this.playMudSquelch()
  }

  /** Reading of the master analyser for the HUD VU meter. */
  getLevel() {
    if (!this.analyser) return 0
    const buf = new Uint8Array(this.analyser.frequencyBinCount)
    this.analyser.getByteTimeDomainData(buf)
    let sum = 0
    for (let i = 0; i < buf.length; i++) {
      const x = (buf[i] - 128) / 128
      sum += x * x
    }
    this.measuredRms = Math.sqrt(sum / buf.length)
    return this.measuredRms
  }

  // ---- one-shot SFX -----------------------------------------------------

  noiseBurst({ duration = 0.35, filterType = 'bandpass', freq = 1200, q = 1.2, gain = 0.2, sweep = 0 }) {
    if (!this.ready) return
    const ctx = this.ctx
    const t = ctx.currentTime
    const src = ctx.createBufferSource()
    src.buffer = this.noiseBuffer
    src.loop = true
    const f = ctx.createBiquadFilter()
    f.type = filterType
    f.frequency.setValueAtTime(freq, t)
    if (sweep) f.frequency.exponentialRampToValueAtTime(Math.max(60, freq + sweep), t + duration)
    f.Q.value = q
    const g = ctx.createGain()
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + 0.012)
    g.gain.exponentialRampToValueAtTime(0.0001, t + duration)
    src.connect(f).connect(g).connect(this.master)
    src.start(t)
    src.stop(t + duration + 0.02)
  }

  tone({ freq = 220, duration = 0.3, type = 'sine', gain = 0.14, sweepTo = null, delay = 0 }) {
    if (!this.ready) return
    const ctx = this.ctx
    const t = ctx.currentTime + delay
    const osc = ctx.createOscillator()
    osc.type = type
    osc.frequency.setValueAtTime(freq, t)
    if (sweepTo) osc.frequency.exponentialRampToValueAtTime(Math.max(20, sweepTo), t + duration)
    const g = ctx.createGain()
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + 0.008)
    g.gain.exponentialRampToValueAtTime(0.0001, t + duration)
    osc.connect(g).connect(this.master)
    osc.start(t)
    osc.stop(t + duration + 0.02)
  }

  /** Pneumatic air-brake application / release hiss. */
  playAirHiss(strength = 0.8) {
    this.noiseBurst({ duration: 0.6 + strength * 0.5, filterType: 'highpass', freq: 2400, q: 0.4, gain: 0.10 + strength * 0.12, sweep: -1800 })
    this.tone({ freq: 74, duration: 0.22, type: 'triangle', gain: 0.05 })
  }

  /** Twin-trumpet pneumatic air horn. */
  playAirHorn() {
    if (!this.ready) return
    const ctx = this.ctx
    const t = ctx.currentTime
    const chord = [311.1, 369.9, 466.2]
    chord.forEach((f, i) => {
      const osc = ctx.createOscillator()
      osc.type = 'sawtooth'
      osc.frequency.setValueAtTime(f * 0.94, t)
      osc.frequency.linearRampToValueAtTime(f, t + 0.06)
      const formant = ctx.createBiquadFilter()
      formant.type = 'bandpass'
      formant.frequency.value = f * 2.4
      formant.Q.value = 1.4
      const g = ctx.createGain()
      g.gain.setValueAtTime(0.0001, t)
      g.gain.exponentialRampToValueAtTime(0.09 / (i + 1), t + 0.04)
      g.gain.setValueAtTime(0.09 / (i + 1), t + 0.52)
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.78)
      osc.connect(formant).connect(g).connect(this.master)
      osc.start(t)
      osc.stop(t + 0.8)
    })
    this.noiseBurst({ duration: 0.8, filterType: 'highpass', freq: 1800, q: 0.5, gain: 0.06 })
  }

  /** Reverse safety beeper (truck loader style). */
  playReverseBeep() {
    this.tone({ freq: 1046, duration: 0.16, type: 'square', gain: 0.045 })
  }

  /** Gear-shift clunk: mechanical thud + slight metallic ring. */
  playGearClunk() {
    this.tone({ freq: 92, duration: 0.16, type: 'triangle', gain: 0.12, sweepTo: 58 })
    this.noiseBurst({ duration: 0.09, filterType: 'bandpass', freq: 760, q: 2.2, gain: 0.08 })
    this.tone({ freq: 2100, duration: 0.05, type: 'sine', gain: 0.02 })
  }

  /** Exhaust brake / blow-off "psst". */
  playBlowOff() {
    this.noiseBurst({ duration: 0.28, filterType: 'bandpass', freq: 3200, q: 2.4, gain: 0.07, sweep: -2200 })
  }

  /** Mud / water squelch under the tyres. */
  playMudSquelch() {
    this.noiseBurst({ duration: 0.22, filterType: 'lowpass', freq: 520, q: 1.8, gain: 0.05, sweep: 260 })
  }

  playSplash() {
    this.noiseBurst({ duration: 0.4, filterType: 'highpass', freq: 900, q: 0.8, gain: 0.07, sweep: 1600 })
  }

  /** Winch motor whine (continuous while spooling). */
  startWinchMotor() {
    if (!this.ready || this.winchOsc) return
    const ctx = this.ctx
    const osc = ctx.createOscillator()
    osc.type = 'sawtooth'
    osc.frequency.value = 138
    const lp = ctx.createBiquadFilter()
    lp.type = 'lowpass'
    lp.frequency.value = 900
    const g = ctx.createGain()
    g.gain.value = 0.0001
    g.gain.setTargetAtTime(0.05, ctx.currentTime, 0.08)
    osc.connect(lp).connect(g).connect(this.master)
    osc.start()
    this.winchOsc = { osc, g, lp }
  }

  stopWinchMotor() {
    if (!this.winchOsc) return
    const { osc, g } = this.winchOsc
    g.gain.setTargetAtTime(0.0001, this.ctx.currentTime, 0.1)
    setTimeout(() => {
      try { osc.stop() } catch { /* already stopped */ }
    }, 350)
    this.winchOsc = null
  }

  /** CB-radio squelch + "roger" beep for voice command acknowledgement. */
  playCbChirp() {
    this.noiseBurst({ duration: 0.12, filterType: 'bandpass', freq: 2100, q: 5, gain: 0.05 })
    this.tone({ freq: 880, duration: 0.06, type: 'sine', gain: 0.035, delay: 0.1 })
    this.tone({ freq: 1320, duration: 0.05, type: 'sine', gain: 0.03, delay: 0.18 })
  }

  /** Contract completion sting. */
  playPayout() {
    this.tone({ freq: 523.25, duration: 0.12, type: 'triangle', gain: 0.07 })
    this.tone({ freq: 659.25, duration: 0.12, type: 'triangle', gain: 0.07, delay: 0.1 })
    this.tone({ freq: 783.99, duration: 0.2, type: 'triangle', gain: 0.08, delay: 0.2 })
  }

  /** Dispatch alarm / jackknife warning. */
  playWarning() {
    this.tone({ freq: 660, duration: 0.18, type: 'square', gain: 0.05 })
    this.tone({ freq: 440, duration: 0.18, type: 'square', gain: 0.05, delay: 0.2 })
  }

  async suspend() {
    if (this.ctx && this.ctx.state === 'running') await this.ctx.suspend()
  }

  async resume() {
    if (this.ctx && this.ctx.state === 'suspended') await this.ctx.resume()
  }

  dispose() {
    try {
      this.ctx?.close()
    } catch {
      /* ignore */
    }
    this.ctx = null
    this.ready = false
  }
}

/**
 * Build a WaveShaper curve from harmonic amplitudes (Chebyshev-ish additive
 * synthesis sampled over one period).
 */
function chebyshevCurve(harmonics, samples = 2048) {
  const curve = new Float32Array(samples)
  for (let i = 0; i < samples; i++) {
    const x = (i / samples) * 2 - 1
    let y = 0
    for (let h = 0; h < harmonics.length; h++) {
      y += harmonics[h] * Math.sin(Math.PI * (h + 1) * x)
    }
    curve[i] = clamp(y, -1, 1)
  }
  return curve
}

/** Exported for the Powertrain Garage dyno readout. */
export const AUDIO_SYNTH_SPEC = Object.freeze({
  firingFormula: 'f0 = (RPM / 60) * (Ncyl / 2)',
  formantsHz: [110, 240],
  turboRangeHz: [3200, 7800],
  harmonics: 7,
  assets: 0,
})

export function createDieselAudio() {
  return new DieselAudioEngine()
}
