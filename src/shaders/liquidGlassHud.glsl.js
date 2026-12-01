/**
 * APEX-HAUL: OVERLAND — liquidGlassHud.glsl.js
 * 100 % synchronized pure-JS mirror of liquidGlassHud.glsl.
 * GLSL ES 3.00. Zero TypeScript.
 *
 * Why this file exists: the Vercel build uses Vite + the local `glsl-inline`
 * plugin which can read .glsl directly. Some downstream bundlers (the
 * Capacitor Gradle web-asset step, esbuild-only tooling, shader unit tests)
 * cannot, so every stage is also exported here as a template literal.
 * `parseShaderLibrary()` in vite.config.js produces byte-identical stages from
 * the .glsl source — tests assert the parity on every `npm run smoke`.
 *
 * Programs:
 *   glass      frosted glass panel: 22 px blur, 185 % saturation, fresnel rim,
 *              pointer specular sweep, premultiplied output
 *   grain      feTurbulence film grain + vignette + scanlines + lens dirt
 *   metaball   gooey threshold field for the liquid nav dock
 *   gauge      dial arc with swept gradient, tick ring and redline sector
 *   needle     spring-driven needle with motion-blur trail
 *   sweep      radar / winch-radius sweep
 *   vignette   wheel-cam chromatic aberration, lens dirt, impact flash
 */

/** Shared prelude prepended to every fragment stage (hash / noise / SDF). */
export const HUD_COMMON_GLSL = /* glsl */ `precision highp float;
const float PI = 3.14159265359;

// Hash without sine — stable across GPUs; basis of the feTurbulence chain.
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// feTurbulence: 4-octave fractal Brownian motion, the SVG primitive.
float turbulence(vec2 uv, float seed) {
  float sum = 0.0;
  float amp = 0.5;
  vec2 p = uv + seed * 17.13;
  for (int i = 0; i < 4; i++) {
    sum += amp * valueNoise(p);
    p *= 2.03;
    amp *= 0.5;
  }
  return sum;
}

// Signed distance to a rounded rectangle (negative inside).
float sdRoundRect(vec2 p, vec2 halfSize, float r) {
  vec2 q = abs(p) - halfSize + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

// Point-to-segment distance for the gauge needle body.
float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
  return length(pa - ba * h);
}`

export const GLASS_VERT = /* glsl */ `precision highp float;
layout(location = 0) in vec2 a_position;
out vec2 v_uv;
out vec2 v_clip;
uniform vec2 u_resolution;
uniform vec2 u_panelOrigin;
uniform vec2 u_panelSize;
uniform float u_radius;
uniform float u_pixelRatio;
void main() {
  v_uv = a_position * 0.5 + 0.5;
  vec2 px = u_panelOrigin + v_uv * u_panelSize;
  v_clip = vec2(px.x / u_resolution.x, 1.0 - px.y / u_resolution.y) * 2.0 - 1.0;
  gl_Position = vec4(v_clip, 0.0, 1.0);
}`

export const GLASS_FRAG = /* glsl */ `precision highp float;
const float PI = 3.14159265359;

// Hash without sine — stable across GPUs; basis of the feTurbulence chain.
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// feTurbulence: 4-octave fractal Brownian motion, the SVG primitive.
float turbulence(vec2 uv, float seed) {
  float sum = 0.0;
  float amp = 0.5;
  vec2 p = uv + seed * 17.13;
  for (int i = 0; i < 4; i++) {
    sum += amp * valueNoise(p);
    p *= 2.03;
    amp *= 0.5;
  }
  return sum;
}

// Signed distance to a rounded rectangle (negative inside).
float sdRoundRect(vec2 p, vec2 halfSize, float r) {
  vec2 q = abs(p) - halfSize + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

// Point-to-segment distance for the gauge needle body.
float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
  return length(pa - ba * h);
}

in vec2 v_uv;
in vec2 v_clip;
out vec4 fragColor;
uniform sampler2D u_backdrop;
uniform sampler2D u_hudBackdrop;
uniform vec2  u_resolution;
uniform vec2  u_panelOrigin;
uniform vec2  u_panelSize;
uniform float u_radius;
uniform float u_blurPx;
uniform float u_saturation;
uniform float u_brightness;
uniform float u_tintStrength;
uniform vec3  u_tintColor;
uniform vec3  u_edgeColor;
uniform float u_borderPx;
uniform float u_time;
uniform float u_openProgress;
uniform vec2  u_pointer;
uniform float u_pixelRatio;

// 9-tap Gaussian in UV space; blur radius converted from CSS pixels.
vec3 blurredBackdrop(vec2 uv, float radiusPx) {
  vec2 texel = 1.0 / u_resolution;
  vec2 stepUv = texel * radiusPx * 0.5;
  vec3 sum = texture(u_hudBackdrop, uv).rgb * 0.2270270270;
  sum += texture(u_hudBackdrop, uv + vec2(stepUv.x, 0.0)).rgb * 0.1945945946;
  sum += texture(u_hudBackdrop, uv - vec2(stepUv.x, 0.0)).rgb * 0.1945945946;
  sum += texture(u_hudBackdrop, uv + vec2(0.0, stepUv.y)).rgb * 0.1216216216;
  sum += texture(u_hudBackdrop, uv - vec2(0.0, stepUv.y)).rgb * 0.1216216216;
  sum += texture(u_hudBackdrop, uv + stepUv * vec2(1.0, 1.0)).rgb * 0.0540540541;
  sum += texture(u_hudBackdrop, uv - stepUv * vec2(1.0, 1.0)).rgb * 0.0540540541;
  sum += texture(u_hudBackdrop, uv + stepUv * vec2(1.0, -1.0)).rgb * 0.0162162162;
  sum += texture(u_hudBackdrop, uv - stepUv * vec2(1.0, -1.0)).rgb * 0.0162162162;
  return sum;
}

void main() {
  vec2 panelPx = (v_uv - 0.5) * u_panelSize;
  vec2 halfSize = u_panelSize * 0.5;
  float d = sdRoundRect(panelPx, halfSize, u_radius);

  // Liquid-glass corner lens distortion grows toward the panel edges.
  vec2 edge = abs(panelPx) / max(halfSize, vec2(1.0));
  vec2 lens = panelPx * 0.012 * edge * edge;
  vec2 screenUv = (u_panelOrigin + (v_uv - 0.5) * u_panelSize + lens) / u_resolution;
  screenUv.y = 1.0 - screenUv.y;

  vec3 blur = blurredBackdrop(screenUv, u_blurPx);
  vec3 sharp = texture(u_backdrop, screenUv).rgb;
  vec3 scene = mix(blur, sharp, 0.08);

  // CSS backdrop-filter: saturate(185%) brightness(102%)
  float luma = dot(scene, vec3(0.2126, 0.7152, 0.0722));
  scene = mix(vec3(luma), scene, u_saturation);
  scene *= u_brightness;

  // Theme tint + top-down sheen so panels float above the trail.
  float sheen = smoothstep(0.0, 1.0, 1.0 - v_uv.y);
  scene = mix(scene, u_tintColor, u_tintStrength * (0.35 + 0.45 * sheen));
  scene += vec3(0.045) * sheen;

  // Fresnel rim: brighter where the glass turns away from the viewer.
  float fresnel = pow(1.0 - smoothstep(0.0, 1.0, dot(normalize(vec3(panelPx / halfSize, 1.2)), vec3(0.0, 0.0, 1.0))), 2.2);
  vec3 color = scene + u_edgeColor * fresnel * 0.18;

  // Animated specular sweep that follows the pointer.
  vec2 pointerPanel = u_pointer - u_panelOrigin;
  float distToPointer = length(panelPx - (pointerPanel - halfSize)) / max(u_panelSize.x, u_panelSize.y);
  float spec = pow(clamp(1.0 - distToPointer, 0.0, 1.0), 6.0) * 0.16;
  color += u_edgeColor * spec;

  // 1 px inner border + outer glow, matching the CSS box-shadow recipe.
  float aa = max(fwidth(d), 1e-4);
  float border = 1.0 - smoothstep(u_borderPx - aa, u_borderPx + aa, abs(d));
  color = mix(color, u_edgeColor, border * 0.42);

  float alpha = (1.0 - smoothstep(-aa, aa, d)) * u_openProgress;
  alpha *= 0.62 + 0.10 * sheen;
  float glow = exp(-max(d, 0.0) / (u_pixelRatio * 9.0)) * (1.0 - alpha) * 0.35;
  color += u_edgeColor * glow * 0.4;
  alpha = max(alpha, glow * 0.5);

  // Premultiplied output for the HUD compositor.
  fragColor = vec4(color * alpha, alpha);
}`

export const GRAIN_VERT = /* glsl */ `precision highp float;
layout(location = 0) in vec2 a_position;
out vec2 v_uv;
void main() {
  v_uv = a_position * 0.5 + 0.5;
  gl_Position = vec4(a_position, 0.0, 1.0);
}`

export const GRAIN_FRAG = /* glsl */ `precision highp float;
const float PI = 3.14159265359;

// Hash without sine — stable across GPUs; basis of the feTurbulence chain.
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// feTurbulence: 4-octave fractal Brownian motion, the SVG primitive.
float turbulence(vec2 uv, float seed) {
  float sum = 0.0;
  float amp = 0.5;
  vec2 p = uv + seed * 17.13;
  for (int i = 0; i < 4; i++) {
    sum += amp * valueNoise(p);
    p *= 2.03;
    amp *= 0.5;
  }
  return sum;
}

// Signed distance to a rounded rectangle (negative inside).
float sdRoundRect(vec2 p, vec2 halfSize, float r) {
  vec2 q = abs(p) - halfSize + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

// Point-to-segment distance for the gauge needle body.
float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
  return length(pa - ba * h);
}

in vec2 v_uv;
out vec4 fragColor;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_seed;
uniform float u_grainAmount;
uniform float u_vignette;
uniform float u_scanline;
uniform float u_aberration;
uniform float u_dirt;
uniform float u_flicker;

void main() {
  vec2 uv = v_uv;
  vec2 centered = uv - 0.5;
  float aspect = u_resolution.x / max(u_resolution.y, 1.0);

  // Chromatic split at the screen edges sells the glass thickness.
  vec2 split = centered * u_aberration * (0.4 + dot(centered, centered) * 4.0);
  float r = turbulence(uv * u_resolution / 220.0 + split, u_seed);
  float g = turbulence(uv * u_resolution / 220.0, u_seed + 0.37);
  float b = turbulence(uv * u_resolution / 220.0 - split, u_seed + 0.71);
  float grain = (r + g + b) / 3.0 - 0.5;
  vec3 color = vec3(grain) * u_grainAmount;

  float vig = smoothstep(0.82, 0.18, length(centered * vec2(aspect, 1.0)));
  color *= mix(1.0, vig, u_vignette);
  float alpha = mix(0.0, 0.55, u_vignette) * (1.0 - vig) + abs(grain) * 2.2;

  // Horizontal scanlines at 3 device px, visible only as faint texture.
  float scan = sin(uv.y * u_resolution.y * 2.0944) * 0.5 + 0.5;
  color += vec3(scan - 0.5) * u_scanline;
  alpha += abs(scan - 0.5) * u_scanline * 0.25;

  // Mud / dust spots stuck on the camera glass (wheel-cam flavour).
  float spots = smoothstep(0.70, 0.94, turbulence(uv * vec2(aspect, 1.0) * 5.5 + 3.1, u_seed * 0.5));
  color += vec3(0.30, 0.25, 0.18) * spots * u_dirt * 0.30;
  alpha += spots * u_dirt * 0.32;

  // Sub-pixel flicker keeps the grain alive without visible strobing.
  float flick = 1.0 + (hash21(vec2(floor(u_time * 415.0), u_seed)) - 0.5) * 0.06 * u_flicker;
  fragColor = vec4(max(color, 0.0) * flick, clamp(alpha, 0.0, 0.9));
}`

export const METABALL_VERT = /* glsl */ `precision highp float;
layout(location = 0) in vec2 a_position;
out vec2 v_uv;
void main() {
  v_uv = a_position * 0.5 + 0.5;
  gl_Position = vec4(a_position, 0.0, 1.0);
}`

export const METABALL_FRAG = /* glsl */ `precision highp float;
const float PI = 3.14159265359;

// Hash without sine — stable across GPUs; basis of the feTurbulence chain.
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// feTurbulence: 4-octave fractal Brownian motion, the SVG primitive.
float turbulence(vec2 uv, float seed) {
  float sum = 0.0;
  float amp = 0.5;
  vec2 p = uv + seed * 17.13;
  for (int i = 0; i < 4; i++) {
    sum += amp * valueNoise(p);
    p *= 2.03;
    amp *= 0.5;
  }
  return sum;
}

// Signed distance to a rounded rectangle (negative inside).
float sdRoundRect(vec2 p, vec2 halfSize, float r) {
  vec2 q = abs(p) - halfSize + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

// Point-to-segment distance for the gauge needle body.
float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
  return length(pa - ba * h);
}

in vec2 v_uv;
out vec4 fragColor;
uniform vec2 u_resolution;
uniform vec2 u_blobs[8];
uniform float u_radii[8];
uniform int u_blobCount;
uniform float u_threshold;
uniform vec3 u_fill;
uniform vec3 u_edge;
uniform float u_time;

// Metaball influence: r^2 / d^2, summed and thresholded.
float fieldAt(vec2 p) {
  float f = 0.0;
  for (int i = 0; i < 8; i++) {
    if (i >= u_blobCount) break;
    vec2 d = p - u_blobs[i];
    float r = u_radii[i];
    f += (r * r) / max(dot(d, d), 1.0);
  }
  return f;
}

void main() {
  vec2 p = v_uv * u_resolution;
  p.y = u_resolution.y - p.y;
  float f = fieldAt(p);
  // Smoothstep-based threshold reproduces SVG blur + feColorMatrix gooeyness.
  float aa = 2.0;
  float inside = smoothstep(u_threshold - 0.06, u_threshold + 0.06, f);
  float grad = length(vec2(fieldAt(p + vec2(aa, 0.0)) - f, fieldAt(p + vec2(0.0, aa)) - f));
  float rim = smoothstep(0.0, 0.55, grad) * 0.35;
  float wobble = 0.5 + 0.5 * sin(u_time * 2.1 + p.x * 0.013 + p.y * 0.009);
  vec3 color = mix(u_fill, u_edge, rim + wobble * 0.10);
  float alpha = inside * (0.72 + 0.22 * wobble);
  fragColor = vec4(color * alpha, alpha);
}`

export const GAUGE_VERT = /* glsl */ `precision highp float;
layout(location = 0) in vec2 a_position;
out vec2 v_uv;
uniform vec2 u_size;
uniform vec2 u_origin;
uniform vec2 u_resolution;
void main() {
  v_uv = a_position * 0.5 + 0.5;
  vec2 px = u_origin + v_uv * u_size;
  gl_Position = vec4((px / u_resolution) * 2.0 - 1.0, 0.0, 1.0);
}`

export const GAUGE_FRAG = /* glsl */ `precision highp float;
const float PI = 3.14159265359;

// Hash without sine — stable across GPUs; basis of the feTurbulence chain.
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// feTurbulence: 4-octave fractal Brownian motion, the SVG primitive.
float turbulence(vec2 uv, float seed) {
  float sum = 0.0;
  float amp = 0.5;
  vec2 p = uv + seed * 17.13;
  for (int i = 0; i < 4; i++) {
    sum += amp * valueNoise(p);
    p *= 2.03;
    amp *= 0.5;
  }
  return sum;
}

// Signed distance to a rounded rectangle (negative inside).
float sdRoundRect(vec2 p, vec2 halfSize, float r) {
  vec2 q = abs(p) - halfSize + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

// Point-to-segment distance for the gauge needle body.
float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
  return length(pa - ba * h);
}

in vec2 v_uv;
out vec4 fragColor;
uniform vec2 u_size;
uniform float u_startAngle;
uniform float u_sweepAngle;
uniform float u_value;
uniform float u_redline;
uniform float u_thickness;
uniform vec3 u_trackColor;
uniform vec3 u_fillStart;
uniform vec3 u_fillEnd;
uniform vec3 u_redlineColor;
uniform float u_tickCount;
uniform float u_time;
uniform float u_glow;

void main() {
  vec2 p = (v_uv - 0.5) * u_size;
  float r = length(p);
  float outer = min(u_size.x, u_size.y) * 0.5;
  float inner = outer - u_thickness;
  // Screen y is inverted relative to maths, so negate it.
  float angle = atan(-p.x, -p.y);
  float norm = mod(angle - u_startAngle, 2.0 * PI) / u_sweepAngle;
  float onArc = step(0.0, norm) * step(norm, 1.0);
  float ring = smoothstep(outer, outer - 1.5, r) * smoothstep(inner - 1.5, inner, r);

  vec3 color = u_trackColor;
  float alpha = ring * onArc * 0.45;

  // Filled portion with a gradient from green-ish to the theme accent.
  float filled = step(norm, u_value);
  vec3 fill = mix(u_fillStart, u_fillEnd, clamp(norm, 0.0, 1.0));
  color = mix(color, fill, filled);
  alpha = mix(alpha, ring * onArc * 0.95, filled);

  // Redline sector pulses.
  float inRed = step(u_redline, norm);
  vec3 red = u_redlineColor * (0.75 + 0.25 * sin(u_time * 9.0));
  color = mix(color, red, inRed * (0.35 + 0.65 * filled));
  alpha = mix(alpha, ring * onArc * (0.5 + 0.45 * filled), inRed);

  // Tick ring: a smooth pulse every 1/u_tickCount of the sweep.
  float tickPhase = fract(norm * u_tickCount);
  float tick = smoothstep(0.0, 0.06, tickPhase) * smoothstep(0.16, 0.10, tickPhase);
  float tickBand = smoothstep(outer - u_thickness * 0.35, outer - u_thickness * 0.5, r);
  color = mix(color, u_fillEnd, tick * tickBand * 0.8);
  alpha = max(alpha, tick * tickBand * onArc * 0.9);

  // Outer bloom that pulses on the redline.
  float bloom = exp(-max(r - outer, 0.0) / 3.0) * 0.20 * (1.0 + u_glow * inRed);
  color += u_fillEnd * bloom;
  alpha += bloom * 0.5;

  fragColor = vec4(color * alpha, alpha);
}`

export const NEEDLE_VERT = /* glsl */ `precision highp float;
layout(location = 0) in vec2 a_position;
out vec2 v_local;
uniform vec2 u_size;
uniform vec2 u_origin;
uniform vec2 u_resolution;
void main() {
  v_local = a_position;
  vec2 px = u_origin + (a_position * 0.5 + 0.5) * u_size;
  gl_Position = vec4((px / u_resolution) * 2.0 - 1.0, 0.0, 1.0);
}`

export const NEEDLE_FRAG = /* glsl */ `precision highp float;
const float PI = 3.14159265359;

// Hash without sine — stable across GPUs; basis of the feTurbulence chain.
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// feTurbulence: 4-octave fractal Brownian motion, the SVG primitive.
float turbulence(vec2 uv, float seed) {
  float sum = 0.0;
  float amp = 0.5;
  vec2 p = uv + seed * 17.13;
  for (int i = 0; i < 4; i++) {
    sum += amp * valueNoise(p);
    p *= 2.03;
    amp *= 0.5;
  }
  return sum;
}

// Signed distance to a rounded rectangle (negative inside).
float sdRoundRect(vec2 p, vec2 halfSize, float r) {
  vec2 q = abs(p) - halfSize + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

// Point-to-segment distance for the gauge needle body.
float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
  return length(pa - ba * h);
}

in vec2 v_local;
out vec4 fragColor;
uniform vec2 u_size;
uniform float u_angles[6];
uniform int u_angleCount;
uniform float u_lengthPx;
uniform float u_widthPx;
uniform vec3 u_color;
uniform vec3 u_tipColor;
uniform float u_trail;
uniform float u_time;

void main() {
  vec2 p = v_local * u_size * 0.5;
  float best = 0.0;
  float trailMix = 0.0;
  for (int i = 0; i < 6; i++) {
    if (i >= u_angleCount) break;
    float a = u_angles[i];
    vec2 dir = vec2(sin(a), cos(a));
    float len = u_lengthPx * (1.0 - float(i) * 0.06);
    float d = sdSegment(p, vec2(0.0), dir * len);
    float w = u_widthPx * (1.0 - float(i) * 0.16);
    float cov = smoothstep(w, w - 1.0, d) * (i == 0 ? 1.0 : (1.0 - float(i) * 0.14));
    if (cov > best) { best = cov; trailMix = float(i) / 6.0; }
  }
  float hub = smoothstep(u_widthPx * 3.2, u_widthPx * 2.2, length(p));
  vec3 color = mix(u_color, u_tipColor, clamp(trailMix + 0.35 * hub, 0.0, 1.0));
  float alpha = max(best, hub * 0.92);
  // Motion-blur trail only where u_trail is enabled (needles, not the wheel).
  alpha *= mix(1.0, 0.85, u_trail);
  fragColor = vec4(color * alpha, alpha);
}`

export const SWEEP_VERT = /* glsl */ `precision highp float;
layout(location = 0) in vec2 a_position;
out vec2 v_uv;
void main() {
  v_uv = a_position * 0.5 + 0.5;
  gl_Position = vec4(a_position, 0.0, 1.0);
}`

export const SWEEP_FRAG = /* glsl */ `precision highp float;
const float PI = 3.14159265359;

// Hash without sine — stable across GPUs; basis of the feTurbulence chain.
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// feTurbulence: 4-octave fractal Brownian motion, the SVG primitive.
float turbulence(vec2 uv, float seed) {
  float sum = 0.0;
  float amp = 0.5;
  vec2 p = uv + seed * 17.13;
  for (int i = 0; i < 4; i++) {
    sum += amp * valueNoise(p);
    p *= 2.03;
    amp *= 0.5;
  }
  return sum;
}

// Signed distance to a rounded rectangle (negative inside).
float sdRoundRect(vec2 p, vec2 halfSize, float r) {
  vec2 q = abs(p) - halfSize + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

// Point-to-segment distance for the gauge needle body.
float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
  return length(pa - ba * h);
}

in vec2 v_uv;
out vec4 fragColor;
uniform vec2 u_size;
uniform float u_sweepAngle;
uniform float u_range;
uniform vec3 u_color;
uniform vec3 u_gridColor;
uniform float u_time;
uniform float u_speed;

void main() {
  vec2 p = (v_uv - 0.5) * 2.0;
  float r = length(p);
  if (r > 1.0) discard;
  float angle = atan(p.y, p.x);

  // Radial grid every 0.25 of the range plus crosshair spokes.
  float rings = smoothstep(0.012, 0.0, abs(fract(r * 4.0) - 0.5) - 0.48);
  float spokes = smoothstep(0.006, 0.0, abs(fract(angle / (PI * 0.25) + 0.5) - 0.5) - 0.47);

  float delta = mod(u_sweepAngle - angle, 2.0 * PI);
  float sweep = exp(-delta * 2.6) * smoothstep(1.0, 0.0, delta / PI);
  float rangeRing = smoothstep(0.02, 0.0, abs(r - u_range));

  vec3 color = u_gridColor * (rings * 0.28 + spokes * 0.16);
  color += u_color * sweep * (0.55 + 0.45 * (1.0 - r));
  color += u_color * rangeRing * 0.7;

  float alpha = (rings * 0.3 + spokes * 0.2 + sweep * 0.9 + rangeRing * 0.8);
  alpha *= 1.0 - smoothstep(0.94, 1.0, r);
  alpha *= 0.55 + 0.045 * sin(u_time * u_speed);
  fragColor = vec4(color * alpha, alpha);
}`

export const VIGNETTE_VERT = /* glsl */ `precision highp float;
layout(location = 0) in vec2 a_position;
out vec2 v_uv;
void main() {
  v_uv = a_position * 0.5 + 0.5;
  gl_Position = vec4(a_position, 0.0, 1.0);
}`

export const VIGNETTE_FRAG = /* glsl */ `precision highp float;
const float PI = 3.14159265359;

// Hash without sine — stable across GPUs; basis of the feTurbulence chain.
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// feTurbulence: 4-octave fractal Brownian motion, the SVG primitive.
float turbulence(vec2 uv, float seed) {
  float sum = 0.0;
  float amp = 0.5;
  vec2 p = uv + seed * 17.13;
  for (int i = 0; i < 4; i++) {
    sum += amp * valueNoise(p);
    p *= 2.03;
    amp *= 0.5;
  }
  return sum;
}

// Signed distance to a rounded rectangle (negative inside).
float sdRoundRect(vec2 p, vec2 halfSize, float r) {
  vec2 q = abs(p) - halfSize + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

// Point-to-segment distance for the gauge needle body.
float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
  return length(pa - ba * h);
}

in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_scene;
uniform vec2 u_resolution;
uniform float u_strength;
uniform float u_aberration;
uniform float u_dirt;
uniform float u_seed;
uniform float u_time;
uniform vec3 u_flash;
uniform float u_flashAmount;

void main() {
  vec2 centered = v_uv - 0.5;
  float r2 = dot(centered, centered);
  vec2 dir = centered * u_aberration * (0.6 + r2 * 5.0);
  float cr = texture(u_scene, v_uv + dir).r;
  float cg = texture(u_scene, v_uv).g;
  float cb = texture(u_scene, v_uv - dir).b;
  vec3 color = vec3(cr, cg, cb);

  float vig = smoothstep(0.95, 0.15, length(centered) * 1.35);
  color *= mix(1.0, vig, u_strength);

  // Dust / water droplets smeared on the lens.
  vec2 dp = v_uv * vec2(u_resolution.x / max(u_resolution.y, 1.0), 1.0) * 6.0;
  float drop = smoothstep(0.78, 0.96, hash21(floor(dp * 3.0) + u_seed));
  float smear = smoothstep(0.6, 0.95, hash21(floor(dp * 1.5 + 7.0)));
  color += vec3(0.22, 0.24, 0.26) * drop * u_dirt * 0.35;
  color = mix(color, color * 1.15, smear * u_dirt * 0.25);

  color = mix(color, u_flash, clamp(u_flashAmount, 0.0, 1.0));
  fragColor = vec4(color, 1.0);
}`

/** All HUD programs in the shape the glsl-inline plugin produces. */
export const HUD_PROGRAMS = Object.freeze({
  glass: { vertex: GLASS_VERT, fragment: GLASS_FRAG },
  grain: { vertex: GRAIN_VERT, fragment: GRAIN_FRAG },
  metaball: { vertex: METABALL_VERT, fragment: METABALL_FRAG },
  gauge: { vertex: GAUGE_VERT, fragment: GAUGE_FRAG },
  needle: { vertex: NEEDLE_VERT, fragment: NEEDLE_FRAG },
  sweep: { vertex: SWEEP_VERT, fragment: SWEEP_FRAG },
  vignette: { vertex: VIGNETTE_VERT, fragment: VIGNETTE_FRAG },
})

/** Theme presets the HUD pass feeds into the glass program. */
export const GLASS_THEMES = Object.freeze({
  obsidian: {
    tint: [0.043, 0.098, 0.129],
    edge: [0.0, 0.94, 1.0],
    tintStrength: 0.34,
    blurPx: 22,
    saturation: 1.85,
    brightness: 1.02,
  },
  alpine: {
    tint: [0.80, 0.87, 0.94],
    edge: [0.42, 0.72, 0.94],
    tintStrength: 0.46,
    blurPx: 26,
    saturation: 1.30,
    brightness: 1.10,
  },
  cabdash: {
    tint: [0.10, 0.02, 0.01],
    edge: [1.0, 0.36, 0.06],
    tintStrength: 0.40,
    blurPx: 18,
    saturation: 1.55,
    brightness: 0.96,
  },
  ecoglass: {
    tint: [0.03, 0.11, 0.08],
    edge: [0.10, 1.0, 0.62],
    tintStrength: 0.30,
    blurPx: 14,
    saturation: 1.70,
    brightness: 1.04,
  },
})

/** CSS twin of the glass program — keeps DOM panels visually identical. */
export const GLASS_CSS_RECIPE = Object.freeze({
  backdropFilter: 'blur(22px) saturate(185%)',
  webkitBackdropFilter: 'blur(22px) saturate(185%)',
  background: 'linear-gradient(160deg, rgba(10,24,32,0.72), rgba(6,14,20,0.58))',
  border: '1px solid rgba(120,236,255,0.22)',
  boxShadow: '0 18px 48px -18px rgba(0,0,0,0.85), inset 0 1px 0 rgba(255,255,255,0.10)',
  borderRadius: '22px',
})

export const HUD_SHADER_SOURCE = `liquidGlassHud.glsl — ${Object.keys(HUD_PROGRAMS).length} programs, ${(
  Object.values(HUD_PROGRAMS).reduce((s, p) => s + p.vertex.length + p.fragment.length, 0) / 1024
).toFixed(1)} KiB GLSL`

export default HUD_PROGRAMS
