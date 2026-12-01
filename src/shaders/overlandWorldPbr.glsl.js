/**
 * APEX-HAUL: OVERLAND — main WebGL2 PBR world shader library
 * GLSL ES 3.00. Zero TypeScript.
 *
 * Programs (see #pragma PROGRAM markers, split by the Vite glsl-inline plugin):
 *   terrain      — 512² heightfield, triplanar PBR, mud/snow blend, rut
 *                  deformation texture, planar water reflections, fog
 *   sky          — Rayleigh/Mie atmospheric scattering, sun, moon, stars, storm
 *   water        — animated river/ford water with Fresnel reflection
 *   vehicle      — cast-iron PBR body, glass, emissive lights
 *   lamps        — volumetric dual headlight + lightbar cones
 *   particles    — rooster tails, exhaust smoke, snow spray
 *   props        — instanced pines, boulders, stumps with wind sway
 *   shadow       — cascaded depth-map pass
 */

export const COMMON_UNIFORMS_GLSL = /* glsl */ `
uniform mat4 u_view;
uniform mat4 u_proj;
uniform vec3 u_camPos;
uniform float u_time;
`

export const TERRAIN_VERT = /* glsl */ `
precision highp float;
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec3 a_color;
layout(location = 3) in vec3 a_aux;

uniform mat4 u_view;
uniform mat4 u_proj;
uniform mat4 u_rutView;
uniform sampler2D u_rutTex;
uniform float u_rutTexel;
uniform vec3 u_rutOrigin;
uniform float u_rutWindow;
uniform float u_waterLevel;

out vec3 v_worldPos;
out vec3 v_normal;
out vec3 v_color;
out vec3 v_aux;
out float v_rutDepth;
out float v_rutWet;
out float v_waterDepth;

void main() {
  vec3 p = a_position;
  // Floating-window rut deformation lookup.
  vec2 rutUv = (p.xz - u_rutOrigin) / u_rutWindow;
  vec4 rut = vec4(0.0);
  if (all(greaterThan(rutUv, vec2(0.0))) && all(lessThan(rutUv, vec2(1.0)))) {
    rut = texture(u_rutTex, rutUv);
  }
  p.y -= rut.r;
  v_rutDepth = rut.r;
  v_rutWet = rut.g;
  v_waterDepth = max(0.0, u_waterLevel - p.y);
  v_worldPos = p;
  v_normal = a_normal;
  v_color = a_color;
  v_aux = a_aux;
  gl_Position = u_proj * u_view * vec4(p, 1.0);
}
`

export const TERRAIN_FRAG = /* glsl */ `
precision highp float;
in vec3 v_worldPos;
in vec3 v_normal;
in vec3 v_color;
in vec3 v_aux;
in float v_rutDepth;
in float v_rutWet;
in float v_waterDepth;

uniform vec3 u_camPos;
uniform float u_time;
uniform vec3 u_sunDir;
uniform vec3 u_sunColor;
uniform vec3 u_ambientSky;
uniform vec3 u_ambientGround;
uniform float u_roughnessBias;
uniform float u_fogDensity;
uniform vec3 u_fogColor;
uniform float u_rain;
uniform float u_snow;
uniform float u_wetness;
uniform sampler2D u_rutTex;
uniform vec3 u_rutOrigin;
uniform float u_rutWindow;
uniform vec3 u_headlightPos;
uniform vec3 u_headlightDir;
uniform float u_headlightPower;
uniform vec4 u_hitMark;      // xyz = centre, w = radius (skid marks)
uniform vec3 u_roadNormal;

out vec4 fragColor;

const float PI = 3.14159265359;

// ---------- noise ----------
float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p) {
  float s = 0.0;
  float a = 0.5;
  for (int i = 0; i < 5; i++) {
    s += a * vnoise(p);
    p *= 2.03;
    a *= 0.5;
  }
  return s;
}

// ---------- PBR ----------
float distributionGGX(vec3 N, vec3 H, float rough) {
  float a = rough * rough;
  float a2 = a * a;
  float NdotH = max(dot(N, H), 0.0);
  float denom = (NdotH * NdotH * (a2 - 1.0) + 1.0);
  return a2 / (PI * denom * denom);
}
float geometrySmith(vec3 N, vec3 V, vec3 L, float rough) {
  float NdotV = max(dot(N, V), 0.0);
  float NdotL = max(dot(N, L), 0.0);
  float k = (rough + 1.0) * (rough + 1.0) / 8.0;
  return (NdotV / (NdotV * (1.0 - k) + k)) * (NdotL / (NdotL * (1.0 - k) + k));
}
vec3 fresnelSchlick(float cosTheta, vec3 F0) {
  return F0 + (1.0 - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}
vec3 acesTonemap(vec3 x) {
  const float a = 2.51; const float b = 0.03; const float c = 2.43;
  const float d = 0.59; const float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

void main() {
  vec3 N = normalize(v_normal);
  vec3 V = normalize(u_camPos - v_worldPos);

  float snowMask = smoothstep(0.42, 0.72, v_aux.y);
  float mudMask = smoothstep(0.30, 0.68, v_aux.x);
  float rutMask = smoothstep(0.008, 0.11, v_rutDepth);

  // ---- procedural detail -------------------------------------------------
  vec2 p1 = v_worldPos.xz * 0.55;
  vec2 p2 = v_worldPos.xz * 0.07;
  float grain = vnoise(p1) * 0.5 + vnoise(p1 * 3.3) * 0.25 + fbm(p2) * 0.6;
  float lug = fbm(v_worldPos.xz * 0.9 + vec2(0.0, u_time * 0.01));

  vec3 base = v_color;
  // logging-road wheel tracks are visibly polished
  base *= 0.82 + 0.36 * grain;

  // ---- mud layer ---------------------------------------------------------
  vec3 mudColor = vec3(0.135, 0.098, 0.062) * (0.8 + 0.4 * lug);
  vec3 snowColor = vec3(0.86, 0.9, 0.96) * (0.92 + 0.1 * grain);
  float mudBlend = clamp(mudMask * (0.55 + 0.45 * grain), 0.0, 1.0);
  base = mix(base, mudColor, mudBlend);
  base = mix(base, snowColor, snowMask);

  // rut interiors fill with glossy water and churned mud
  vec3 rutColor = mix(vec3(0.09, 0.066, 0.045), vec3(0.03, 0.045, 0.055), v_rutWet);
  base = mix(base, rutColor, rutMask * 0.85);

  // ---- material response -------------------------------------------------
  float roughness = mix(0.92, 0.42, snowMask);
  roughness = mix(roughness, 0.28, rutMask * 0.5);
  roughness = mix(roughness, 0.62, mudBlend * 0.7);
  roughness = clamp(roughness + u_roughnessBias, 0.05, 1.0);
  roughness = mix(roughness, 0.08, v_rutWet * rutMask * 0.9);   // water pooling
  roughness = mix(roughness, 0.16, u_wetness * 0.55);
  float metallic = 0.0;
  vec3 F0 = mix(vec3(0.04), base, metallic);

  // ---- lighting ----------------------------------------------------------
  vec3 L = normalize(u_sunDir);
  vec3 H = normalize(L + V);
  float NdotL = max(dot(N, L), 0.0);
  float NDF = distributionGGX(N, H, roughness);
  float G = geometrySmith(N, V, L, roughness);
  vec3 F = fresnelSchlick(max(dot(H, V), 0.0), F0);
  vec3 specular = (NDF * G * F) / max(4.0 * max(dot(N, V), 0.0) * NdotL, 0.001);
  vec3 kD = (vec3(1.0) - F) * (1.0 - metallic);
  vec3 diffuse = kD * base / PI;
  vec3 direct = (diffuse + specular) * u_sunColor * NdotL;

  // tweak: snow subsurface glow
  float sss = snowMask * max(dot(N, L) * 0.5 + 0.5, 0.0) * 0.18;
  direct += vec3(0.7, 0.8, 0.95) * sss;

  // hemispheric ambient (sky/ground bounce)
  float hemi = 0.5 + 0.5 * N.y;
  vec3 ambient = mix(u_ambientGround, u_ambientSky, hemi) * base * 0.85;

  // ---- headlight cones ---------------------------------------------------
  vec3 toLight = u_headlightPos - v_worldPos;
  float headDist = length(toLight);
  vec3 headL = normalize(toLight);
  float beam = smoothstep(0.72, 0.999, dot(-headL, normalize(u_headlightDir)));
  float atten = u_headlightPower * 42.0 / (1.0 + headDist * headDist * 0.35);
  vec3 headSpec = (NDF * G * F) * atten * 0.9;
  vec3 headContribution = (base * beam * atten * NdotL * 0.95 + headSpec * beam) * vec3(1.0, 0.95, 0.82);

  // skid mark darkening
  float hit = smoothstep(u_hitMark.w, u_hitMark.w * 0.25, distance(v_worldPos.xz, u_hitMark.xz));
  base *= 1.0 - hit * 0.55;

  vec3 color = ambient + direct + headContribution;
  color = mix(color, color * vec3(0.86, 0.9, 1.05), u_snow * 0.35);

  // ---- atmospheric fog ---------------------------------------------------
  float depth = distance(u_camPos, v_worldPos);
  float fog = 1.0 - exp(-pow(depth * u_fogDensity, 1.45));
  fog = clamp(fog, 0.0, 0.98);
  // height fog hugs the valleys
  float heightFog = exp(-max(v_worldPos.y, 0.0) * 0.012) * 0.24;
  fog = clamp(fog + heightFog * (1.0 - fog), 0.0, 0.99);
  color = mix(color, u_fogColor, fog);

  // rain sheen streaks
  color += u_rain * 0.05 * vec3(0.6, 0.72, 0.9) * pow(1.0 - N.y, 3.0);

  color = acesTonemap(color * 1.08);
  color = pow(color, vec3(1.0 / 2.2));
  fragColor = vec4(color, 1.0);
}
`

export const SKY_VERT = /* glsl */ `
precision highp float;
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.9999, 1.0);
}
`

export const SKY_FRAG = /* glsl */ `
precision highp float;
in vec2 v_uv;
uniform mat4 u_invViewProj;
uniform vec3 u_sunDir;
uniform vec3 u_sunColor;
uniform vec3 u_camPos;
uniform float u_time;
uniform float u_night;
uniform float u_storm;
uniform vec3 u_zenith;
uniform vec3 u_horizon;
uniform float u_moonPhase;
out vec4 fragColor;

float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float hash3(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float fbm(vec2 p) {
  float s = 0.0; float a = 0.5;
  for (int i = 0; i < 6; i++) { s += a * hash(floor(p)); p *= 2.02; a *= 0.5; }
  return s;
}

// Rayleigh + Mie approximation (Preetham-style)
vec3 atmosphere(vec3 dir, vec3 sunDir) {
  float cosTheta = dot(dir, sunDir);
  float rayleigh = 3.0 / (16.0 * 3.14159) * (1.0 + cosTheta * cosTheta);
  float miePhase = 4.0 / (3.14159 * 3.14159);
  float g = 0.76;
  float mie = miePhase * ((1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * cosTheta, 1.5));
  vec3 betaR = vec3(5.5e-6, 13.0e-6, 22.4e-6);
  vec3 betaM = vec3(21e-6);
  float zenith = max(dir.y, 0.0);
  float opticalDepth = 1.0 / (zenith + 0.08);
  vec3 transmittance = exp(-(betaR * 800000.0 + betaM * 1200000.0) * opticalDepth * 0.0018);
  vec3 sunScatter = u_sunColor * (rayleigh * betaR * 800000.0 + mie * betaM * 400000.0);
  sunScatter = transmittance * sunScatter * 0.000018;
  float horizonGlow = pow(1.0 - zenith, 8.0) * 0.55;
  vec3 sky = mix(u_horizon, u_zenith, pow(zenith, 0.42));
  sky += sunScatter * (1.0 + horizonGlow * 6.0);
  return sky;
}

void main() {
  vec4 ndc = vec4(v_uv * 2.0 - 1.0, 1.0, 1.0);
  vec4 world = u_invViewProj * ndc;
  vec3 dir = normalize(world.xyz / world.w - u_camPos);
  vec3 sunDir = normalize(u_sunDir);

  vec3 color = atmosphere(dir, sunDir);

  // sun / moon disc
  float sunDisc = smoothstep(0.9994, 0.99965, dot(dir, sunDir));
  color += u_sunColor * sunDisc * 24.0;
  vec3 moonDir = -sunDir + vec3(0.06, 0.1, -0.03);
  float moonDisc = smoothstep(0.99955, 0.9998, dot(dir, normalize(moonDir)));
  color += vec3(0.72, 0.8, 0.98) * moonDisc * 3.2 * u_night;

  // stars (only at night, fade near horizon)
  vec3 starGrid = floor(dir * 320.0);
  float star = step(0.9975, hash3(starGrid)) * u_night * smoothstep(0.0, 0.35, dir.y);
  float twinkle = 0.6 + 0.4 * sin(u_time * 3.0 + hash3(starGrid) * 40.0);
  color += vec3(star * twinkle * 1.4);

  // storm clouds
  vec2 cloudUv = dir.xz / max(dir.y + 0.28, 0.08) * 0.6 + vec2(u_time * 0.0025, u_time * 0.0012);
  float clouds = fbm(cloudUv * 2.4);
  clouds = smoothstep(0.42, 0.95, clouds);
  vec3 cloudColor = mix(vec3(0.32, 0.34, 0.38), vec3(0.9, 0.92, 0.95), 1.0 - u_storm);
  cloudColor *= 0.35 + 0.65 * smoothstep(0.0, 0.4, dir.y);
  float cloudAmount = clamp(clouds * (0.28 + u_storm * 0.72), 0.0, 1.0);
  color = mix(color, cloudColor * (0.22 + u_night * 0.1), cloudAmount);

  color = pow(clamp(color, 0.0, 1.0), vec3(1.0 / 2.2));
  fragColor = vec4(color, 1.0);
}
`

export const WATER_VERT = /* glsl */ `
precision highp float;
layout(location = 0) in vec2 a_plane;
uniform mat4 u_view;
uniform mat4 u_proj;
uniform float u_waterLevel;
uniform vec3 u_center;
uniform float u_size;
out vec3 v_worldPos;
void main() {
  vec3 p = vec3(u_center.x + a_plane.x * u_size, u_waterLevel, u_center.z + a_plane.y * u_size);
  v_worldPos = p;
  gl_Position = u_proj * u_view * vec4(p, 1.0);
}
`

export const WATER_FRAG = /* glsl */ `
precision highp float;
in vec3 v_worldPos;
uniform vec3 u_camPos;
uniform vec3 u_sunDir;
uniform vec3 u_sunColor;
uniform vec3 u_fogColor;
uniform float u_fogDensity;
uniform float u_time;
uniform float u_waveAmp;
uniform float u_muddy;
uniform float u_rain;
out vec4 fragColor;

vec2 wave(vec2 p, float t) {
  return vec2(
    sin(p.x * 0.42 + t * 1.15) * 0.5 + sin(p.y * 0.71 - t * 0.83) * 0.32 + sin((p.x + p.y) * 0.21 + t * 0.44) * 0.4,
    cos(p.y * 0.39 - t * 1.02) * 0.5 + cos(p.x * 0.63 + t * 0.91) * 0.3 + cos((p.x - p.y) * 0.18 - t * 0.51) * 0.36
  );
}

void main() {
  vec2 p = v_worldPos.xz;
  vec2 dir = wave(p, u_time) * u_waveAmp;
  vec3 N = normalize(vec3(-dir.x * 0.35, 1.0, -dir.y * 0.35));
  vec3 V = normalize(u_camPos - v_worldPos);
  vec3 L = normalize(u_sunDir);
  float fres = pow(1.0 - max(dot(N, V), 0.0), 4.0);
  vec3 R = reflect(-V, N);
  vec3 skyRefl = mix(vec3(0.32, 0.44, 0.52), vec3(0.7, 0.8, 0.9), clamp(R.y * 1.6, 0.0, 1.0));
  vec3 deep = mix(vec3(0.028, 0.086, 0.115), vec3(0.11, 0.085, 0.055), u_muddy);
  vec3 color = mix(deep, skyRefl, 0.28 + fres * 0.66);
  float spec = pow(max(dot(reflect(-L, N), V), 0.0), 220.0);
  color += u_sunColor * spec * 3.4;
  // rain rings
  float rings = sin(length(p - vec2(0.0)) * 9.0 - u_time * 8.0) * 0.5 + 0.5;
  color += vec3(0.7, 0.85, 0.95) * u_rain * rings * 0.05;
  float depth = distance(u_camPos, v_worldPos);
  float fog = 1.0 - exp(-pow(depth * u_fogDensity, 1.45));
  color = mix(color, u_fogColor, clamp(fog, 0.0, 0.95));
  color = pow(clamp(color, 0.0, 1.0), vec3(1.0 / 2.2));
  float alpha = mix(0.72, 0.96, fres);
  fragColor = vec4(color, alpha);
}
`

export const VEHICLE_VERT = /* glsl */ `
precision highp float;
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec3 a_color;
uniform mat4 u_view;
uniform mat4 u_proj;
uniform mat4 u_model;
out vec3 v_worldPos;
out vec3 v_normal;
out vec3 v_color;
out vec3 v_localPos;
void main() {
  vec4 world = u_model * vec4(a_position, 1.0);
  v_worldPos = world.xyz;
  v_normal = normalize(mat3(u_model) * a_normal);
  v_color = a_color;
  v_localPos = a_position;
  gl_Position = u_proj * u_view * world;
}
`

export const VEHICLE_FRAG = /* glsl */ `
precision highp float;
in vec3 v_worldPos;
in vec3 v_normal;
in vec3 v_color;
in vec3 v_localPos;
uniform vec3 u_camPos;
uniform vec3 u_sunDir;
uniform vec3 u_sunColor;
uniform vec3 u_ambientSky;
uniform vec3 u_ambientGround;
uniform float u_time;
uniform float u_fogDensity;
uniform vec3 u_fogColor;
uniform vec3 u_headlightPos;
uniform vec3 u_headlightDir;
uniform float u_headlightPower;
uniform float u_mud;       // 0..1 mud splatter from wheels
uniform float u_damage;    // 0..1 dents
uniform float u_brakeLight;
uniform float u_emissiveBoost;
out vec4 fragColor;

const float PI = 3.14159265359;
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float distributionGGX(vec3 N, vec3 H, float rough) {
  float a = rough * rough; float a2 = a * a;
  float NdotH = max(dot(N, H), 0.0);
  float denom = (NdotH * NdotH * (a2 - 1.0) + 1.0);
  return a2 / (PI * denom * denom);
}
float geometrySmith(vec3 N, vec3 V, vec3 L, float rough) {
  float NdotV = max(dot(N, V), 0.0);
  float NdotL = max(dot(N, L), 0.0);
  float k = (rough + 1.0) * (rough + 1.0) / 8.0;
  return (NdotV / (NdotV * (1.0 - k) + k)) * (NdotL / (NdotL * (1.0 - k) + k));
}
vec3 fresnelSchlick(float c, vec3 F0) { return F0 + (1.0 - F0) * pow(clamp(1.0 - c, 0.0, 1.0), 5.0); }
vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }

void main() {
  vec3 N = normalize(v_normal);
  vec3 V = normalize(u_camPos - v_worldPos);
  vec3 base = v_color;

  // distinction: glass, chrome, paint, rubber, light
  float isGlass = step(0.72, v_color.b) * step(v_color.r, 0.32) * step(0.3, v_color.g);
  float isChrome = step(0.7, v_color.r) * step(0.7, v_color.g) * step(0.7, v_color.b);
  float isLight = step(0.9, v_color.r) * step(0.55, v_color.g);
  float isRubber = step(v_color.r, 0.045) * step(v_color.g, 0.045);

  float rough = mix(0.42, 0.62, vnoise(v_localPos.xz * 22.0));
  rough = mix(rough, 0.06, isGlass);
  rough = mix(rough, 0.08, isChrome);
  rough = mix(rough, 0.94, isRubber);
  float metallic = mix(0.82, 1.0, isChrome);
  metallic = mix(metallic, 0.0, isGlass);
  metallic = mix(metallic, 0.0, isRubber);

  // mud splatter on the lower body + behind wheels
  float lower = smoothstep(0.9, 0.1, v_worldPos.y - (v_localPos.y - v_localPos.y));
  float splatter = vnoise(v_worldPos.xz * 5.0 + v_worldPos.y * 2.0) * 0.65 + vnoise(v_worldPos.xy * 7.0) * 0.35;
  float mudAmount = clamp(u_mud * (0.35 + 0.65 * splatter), 0.0, 1.0);
  vec3 mudColor = vec3(0.15, 0.115, 0.075);
  base = mix(base, mudColor, mudAmount * step(0.35, vnoise(v_worldPos.xz * 3.0)) * 0.8);
  rough = mix(rough, 0.86, mudAmount * 0.7);

  // dents / scratches with damage
  float scratch = smoothstep(0.72, 0.86, vnoise(v_localPos.xz * 40.0)) * u_damage;
  base = mix(base, vec3(0.28, 0.27, 0.26), scratch * 0.5);

  vec3 F0 = mix(vec3(0.04), base, metallic);
  vec3 L = normalize(u_sunDir);
  vec3 H = normalize(L + V);
  float NdotL = max(dot(N, L), 0.0);
  vec3 F = fresnelSchlick(max(dot(H, V), 0.0), F0);
  vec3 spec = (distributionGGX(N, H, rough) * geometrySmith(N, V, L, rough) * F) /
              max(4.0 * max(dot(N, V), 0.0) * NdotL, 0.001);
  vec3 kD = (vec3(1.0) - F) * (1.0 - metallic);
  vec3 color = (kD * base / PI + spec) * u_sunColor * NdotL;

  // headlight rim light
  vec3 toL = u_headlightPos - v_worldPos;
  float hd = length(toL);
  vec3 hl = normalize(toL);
  float rim = smoothstep(0.55, 1.0, dot(-hl, normalize(u_headlightDir)));
  color += base * rim * u_headlightPower * 9.0 / (1.0 + hd * hd * 0.4);

  // wheel & tail lights
  vec3 emissive = vec3(0.0);
  if (isLight > 0.5) {
    emissive = vec3(1.0, 0.88, 0.68) * (1.7 + u_emissiveBoost);
  }
  if (step(0.85, v_color.r) * step(v_color.g, 0.25) * step(v_color.b, 0.25) > 0.5) {
    emissive = vec3(1.0, 0.12, 0.06) * (0.25 + u_brakeLight * 3.4);
  }
  color += emissive;

  float hemi = 0.5 + 0.5 * N.y;
  color += mix(u_ambientGround, u_ambientSky, hemi) * base * 0.55;

  float depth = distance(u_camPos, v_worldPos);
  float fog = 1.0 - exp(-pow(depth * u_fogDensity, 1.45));
  color = mix(color, u_fogColor, clamp(fog, 0.0, 0.96));
  color = pow(aces(color * 1.1), vec3(1.0 / 2.2));
  fragColor = vec4(color, 1.0);
}
`

export const LAMP_VERT = /* glsl */ `
precision highp float;
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec3 a_normal;
uniform mat4 u_view;
uniform mat4 u_proj;
uniform mat4 u_model;
out vec3 v_worldPos;
out vec3 v_normal;
out vec3 v_localPos;
void main() {
  vec4 w = u_model * vec4(a_position, 1.0);
  v_worldPos = w.xyz;
  v_normal = normalize(mat3(u_model) * a_normal);
  v_localPos = a_position;
  gl_Position = u_proj * u_view * w;
}
`

export const LAMP_FRAG = /* glsl */ `
precision highp float;
in vec3 v_worldPos;
in vec3 v_normal;
in vec3 v_localPos;
uniform vec3 u_camPos;
uniform float u_intensity;
uniform vec3 u_color;
uniform float u_time;
out vec4 fragColor;
void main() {
  vec3 V = normalize(u_camPos - v_worldPos);
  vec3 N = normalize(v_normal);
  // cone falloff: brightest at the emitter, fading with axial distance
  float axial = clamp(1.0 - length(v_localPos.xyz) / 26.0, 0.0, 1.0);
  float edge = pow(abs(dot(N, V)), 1.6);
  float flicker = 0.94 + 0.06 * sin(u_time * 21.0) * sin(u_time * 7.3);
  float a = axial * axial * edge * u_intensity * flicker * 0.34;
  fragColor = vec4(u_color * a * 1.8, a);
}
`

export const PARTICLE_VERT = /* glsl */ `
precision highp float;
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec3 a_color;
layout(location = 2) in float a_size;
layout(location = 3) in float a_alpha;
uniform mat4 u_view;
uniform mat4 u_proj;
uniform vec3 u_camPos;
out vec3 v_color;
out float v_alpha;
void main() {
  vec4 clip = u_proj * u_view * vec4(a_position, 1.0);
  gl_Position = clip;
  float distToCam = length(a_position - u_camPos);
  gl_PointSize = clamp(a_size * 480.0 / max(distToCam, 1.0), 1.0, 42.0);
  v_color = a_color;
  v_alpha = a_alpha;
}
`

export const PARTICLE_FRAG = /* glsl */ `
precision highp float;
in vec3 v_color;
in float v_alpha;
uniform float u_soft;
out vec4 fragColor;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  float r = length(d);
  if (r > 0.5) discard;
  float soft = smoothstep(0.5, mix(0.06, 0.34, u_soft), r);
  fragColor = vec4(v_color, v_alpha * soft);
}
`

export const PROP_VERT = /* glsl */ `
precision highp float;
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec3 a_offset;
layout(location = 3) in vec3 a_params;   // scale, rotationY, tint
layout(location = 4) in float a_kind;
uniform mat4 u_view;
uniform mat4 u_proj;
uniform float u_time;
uniform float u_wind;
out vec3 v_worldPos;
out vec3 v_normal;
out vec3 v_tint;
out float v_height;
out float v_kind;
void main() {
  float s = a_params.x;
  float rot = a_params.y;
  float cosR = cos(rot);
  float sinR = sin(rot);
  vec3 p = a_position;
  // wind sway near the crown of the tree
  float sway = sin(u_time * 1.35 + a_offset.x * 0.7 + a_offset.z * 0.5) * 0.045 * u_wind;
  float h = clamp(p.y, 0.0, 1.0);
  p.x += sway * h * h * s;
  p.z += sway * 0.6 * h * h * s;
  vec3 rotated = vec3(p.x * cosR - p.z * sinR, p.y, p.x * sinR + p.z * cosR) * s;
  vec3 world = a_offset + rotated;
  v_worldPos = world;
  v_normal = normalize(vec3(a_normal.x * cosR - a_normal.z * sinR, a_normal.y, a_normal.x * sinR + a_normal.z * cosR));
  v_tint = vec3(a_params.z, a_kind, s);
  v_height = h;
  v_kind = a_kind;
  gl_Position = u_proj * u_view * vec4(world, 1.0);
}
`

export const PROP_FRAG = /* glsl */ `
precision highp float;
in vec3 v_worldPos;
in vec3 v_normal;
in vec3 v_tint;
in float v_height;
in float v_kind;
uniform vec3 u_camPos;
uniform vec3 u_sunDir;
uniform vec3 u_sunColor;
uniform vec3 u_ambientSky;
uniform vec3 u_ambientGround;
uniform float u_fogDensity;
uniform vec3 u_fogColor;
uniform float u_snow;
out vec4 fragColor;

void main() {
  vec3 N = normalize(v_normal);
  float kind = v_kind;
  vec3 base;
  if (kind < 0.5) {
    // pine needles, darker toward the trunk
    base = mix(vec3(0.052, 0.115, 0.062), vec3(0.115, 0.215, 0.115), v_height);
    base *= 0.7 + 0.6 * v_tint.x;
  } else if (kind < 1.5) {
    base = mix(vec3(0.155, 0.14, 0.125), vec3(0.30, 0.29, 0.28), v_height);
    base *= 0.75 + 0.5 * fract(v_tint.y * 9.0);
  } else {
    base = vec3(0.19, 0.135, 0.085);
  }
  // snow caps on props
  float cap = smoothstep(0.55, 0.95, v_height) * u_snow * 0.85;
  base = mix(base, vec3(0.85, 0.9, 0.95), cap);

  vec3 L = normalize(u_sunDir);
  float NdotL = max(dot(N, L), 0.0);
  vec3 color = base * (u_sunColor * NdotL + mix(u_ambientGround, u_ambientSky, 0.5 + 0.5 * N.y)) * 0.9;
  float depth = distance(u_camPos, v_worldPos);
  float fog = 1.0 - exp(-pow(depth * u_fogDensity, 1.45));
  color = mix(color, u_fogColor, clamp(fog, 0.0, 0.97));
  color = pow(clamp(color, 0.0, 1.0), vec3(1.0 / 2.2));
  fragColor = vec4(color, 1.0);
}
`

export const SHADOW_VERT = /* glsl */ `
precision highp float;
layout(location = 0) in vec3 a_position;
uniform mat4 u_lightViewProj;
uniform mat4 u_model;
void main() {
  gl_Position = u_lightViewProj * u_model * vec4(a_position, 1.0);
}
`

export const SHADOW_FRAG = /* glsl */ `
precision highp float;
void main() { gl_FragDepth = gl_FragCoord.z; }
`

/** All programs in the shape the glsl-inline plugin produces. */
export const PROGRAMS = Object.freeze({
  terrain: { vertex: TERRAIN_VERT, fragment: TERRAIN_FRAG },
  sky: { vertex: SKY_VERT, fragment: SKY_FRAG },
  water: { vertex: WATER_VERT, fragment: WATER_FRAG },
  vehicle: { vertex: VEHICLE_VERT, fragment: VEHICLE_FRAG },
  lamps: { vertex: LAMP_VERT, fragment: LAMP_FRAG },
  particles: { vertex: PARTICLE_VERT, fragment: PARTICLE_FRAG },
  props: { vertex: PROP_VERT, fragment: PROP_FRAG },
  shadow: { vertex: SHADOW_VERT, fragment: SHADOW_FRAG },
})

export const SHADER_SOURCE = `overlandWorldPbr.glsl — ${Object.keys(PROGRAMS).length} programs, ${(
  Object.values(PROGRAMS).reduce((s, p) => s + p.vertex.length + p.fragment.length, 0) / 1024
).toFixed(1)} KiB GLSL`
