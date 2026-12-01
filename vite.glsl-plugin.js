/**
 * APEX-HAUL: OVERLAND — Vite `glsl-inline` plugin (extracted so test harnesses
 * and the APK bundler can reuse the exact same parser).
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const GLSL_LIB_RE = /#pragma\s+PROGRAM\s+([A-Za-z0-9_]+)/g

/**
 * Split a GLSL shader library into named vertex/fragment programs.
 * Source layout:
 *   #pragma PROGRAM sky
 *   #pragma STAGE vertex
 *   ...glsl...
 *   #pragma STAGE fragment
 *   ...glsl...
 * @param {string} source
 * @returns {Record<string, {vertex:string, fragment:string}>}
 */
export function parseShaderLibrary(source) {
  const out = {}
  const marks = []
  let m
  GLSL_LIB_RE.lastIndex = 0
  while ((m = GLSL_LIB_RE.exec(source))) {
    marks.push({ name: m[1], index: m.index, end: GLSL_LIB_RE.lastIndex })
  }
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i]
    const body = source.slice(mark.end, i + 1 < marks.length ? marks[i + 1].index : source.length)
    const stages = { vertex: '', fragment: '' }
    const re = /#pragma\s+STAGE\s+(vertex|fragment)/g
    const stageMarks = []
    let sm
    while ((sm = re.exec(body))) stageMarks.push({ stage: sm[1], index: sm.index, end: re.lastIndex })
    for (let s = 0; s < stageMarks.length; s++) {
      const st = stageMarks[s]
      const chunk = body.slice(st.end, s + 1 < stageMarks.length ? stageMarks[s + 1].index : body.length)
      stages[st.stage] = chunk.trim() + '\n'
    }
    out[mark.name] = stages
  }
  return out
}

export function glslInline() {
  return {
    name: 'apex-haul:glsl-inline',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('.glsl')) return null
      const source = readFileSync(id, 'utf8')
      const programs = parseShaderLibrary(source)
      const hash = createHash('sha1').update(source).digest('hex').slice(0, 10)
      return {
        code:
          `const __glslSource = ${JSON.stringify(source)};\n` +
          `export const shaderHash = ${JSON.stringify(hash)};\n` +
          `export const programs = ${JSON.stringify(programs)};\n` +
          `export default __glslSource;\n`,
        map: null,
      }
    },
  }
}

