/**
 * APEX-HAUL: OVERLAND — overlandWorldPbr.glsl
 * GLSL ES 3.00 shader library for the 60 FPS WebGL2 open-world renderer.
 *
 * This is the shader the Vite `glsl-inline` plugin consumes: every block after a
 * `#pragma PROGRAM <name>` / `#pragma STAGE <vertex|fragment>` pair becomes a
 * shader stage. The identical sources are also exported from
 * src/shaders/overlandWorldPbr.glsl.js so the renderer works under any bundler.
 *
 * COVERAGE
 *   terrain   512² heightfield, triplanar PBR, mud/snow blend, rut deformation,
 *             planar water, height fog, volumetric dual headlight cones
 *   sky       Rayleigh/Mie atmospheric scattering, 24 h sun/moon, stars, storms
 *   water     river/ford water: Fresnel reflection, wave normals, rain rings
 *   vehicle   cast-iron PBR body panels, glass, chrome, mud splatter, lamps
 *   lamps     volumetric headlight / lightbar cones
 *   particles rooster tails, exhaust smoke, snow spray (point sprites)
 *   props     instanced pines / boulders / stumps with wind sway + snow caps
 *   shadow    cascaded sun shadow depth pass
 */

#pragma PROGRAM terrain
#pragma STAGE vertex
precision highp float;
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec3 a_color;
layout(location = 3) in vec3 a_aux;

uniform mat4 u_view;
uniform mat4 u_proj;
uniform sampler2D u_rutTex;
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

#pragma STAGE fragment
precision highp float;
in vec3 v_worldPos;
in vec3 v_normal;
in vec3 v_color;
in vec3 v_aux;
in float v_rutDepth;
in float v_rutWet;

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
uniform float u_wetness;
uniform vec3 u_headlightPos;
uniform vec3 u_headlightDir;
uniform float u_headlightPower;

out vec4 fragColor;
const float PI = 3.14159265359;

float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p) { float s = 0.0; float a = 0.5; for (int i = 0; i < 5; i++) { s += a * vnoise(p); p *= 2.03; a *= 0.5; } return s; }
float distributionGGX(vec3 N, vec3 H, float rough) {
  float a = rough * rough; float a2 = a * a;
  float NdotH = max(dot(N, H), 0.0);
  return a2 / (PI * pow(NdotH * NdotH * (a2 - 1.0) + 1.0, 2.0));
}
float geometrySmith(vec3 N, vec3 V, vec3 L, float rough) {
  float NdotV = max(dot(N, V), 0.0); float NdotL = max(dot(N, L), 0.0);
  float k = (rough + 1.0) * (rough + 1.0) / 8.0;
  return (NdotV / (NdotV * (1.0 - k) + k)) * (NdotL / (NdotL * (1.0 - k) + k));
}
vec3 fresnelSchlick(float c, vec3 F0) { return F0 + (1.0 - F0) * pow(clamp(1.0 - c, 0.0, 1.0), 5.0); }
vec3 acesTonemap(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }

void main() {
  vec3 N = normalize(v_normal);
  vec3 V = normalize(u_camPos - v_worldPos);
  float snowMask = smoothstep(0.42, 0.72, v_aux.y);
  float mudMask = smoothstep(0.30, 0.68, v_aux.x);
  float rutMask = smoothstep(0.008, 0.11, v_rutDepth);

  float grain = vnoise(v_worldPos.xz * 0.55) * 0.5 + fbm(v_worldPos.xz * 0.07) * 0.6;
  vec3 base = v_color * (0.82 + 0.36 * grain);
  base = mix(base, vec3(0.135, 0.098, 0.062) * (0.8 + 0.4 * grain), mudMask * 0.85);
  base = mix(base, vec3(0.86, 0.9, 0.96), snowMask);
  base = mix(base, mix(vec3(0.09, 0.066, 0.045), vec3(0.03, 0.045, 0.055), v_rutWet), rutMask * 0.85);

  float roughness = mix(0.92, 0.42, snowMask);
  roughness = mix(roughness, 0.28, rutMask * 0.5);
  roughness = mix(roughness, 0.08, v_rutWet * rutMask * 0.9);
  roughness = mix(roughness, 0.16, u_wetness * 0.55);
  roughness = clamp(roughness + u_roughnessBias, 0.05, 1.0);

  vec3 F0 = vec3(0.04);
  vec3 L = normalize(u_sunDir);
  vec3 H = normalize(L + V);
  float NdotL = max(dot(N, L), 0.0);
  vec3 F = fresnelSchlick(max(dot(H, V), 0.0), F0);
  vec3 specular = (distributionGGX(N, H, roughness) * geometrySmith(N, V, L, roughness) * F) /
                  max(4.0 * max(dot(N, V), 0.0) * NdotL, 0.001);
  vec3 kD = vec3(1.0) - F;
  vec3 direct = (kD * base / PI + specular) * u_sunColor * NdotL;
  direct += vec3(0.7, 0.8, 0.95) * snowMask * (dot(N, L) * 0.5 + 0.5) * 0.18;

  float hemi = 0.5 + 0.5 * N.y;
  vec3 ambient = mix(u_ambientGround, u_ambientSky, hemi) * base * 0.85;

  vec3 toLight = u_headlightPos - v_worldPos;
  float headDist = length(toLight);
  vec3 headL = normalize(toLight);
  float beam = smoothstep(0.72, 0.999, dot(-headL, normalize(u_headlightDir)));
  float atten = u_headlightPower * 42.0 / (1.0 + headDist * headDist * 0.35);
  vec3 headContribution = (base * beam * atten * NdotL * 0.95 + (distributionGGX(N, H, roughness) * geometrySmith(N, V, L, roughness) * F) * beam * atten) * vec3(1.0, 0.95, 0.82);

  vec3 color = ambient + direct + headContribution;
  float depth = distance(u_camPos, v_worldPos);
  float fog = 1.0 - exp(-pow(depth * u_fogDensity, 1.45));
  float heightFog = exp(-max(v_worldPos.y, 0.0) * 0.012) * 0.24;
  fog = clamp(fog + heightFog * (1.0 - fog), 0.0, 0.99);
  color = mix(color, u_fogColor, fog);
  color += u_rain * 0.05 * vec3(0.6, 0.72, 0.9) * pow(1.0 - N.y, 3.0);
  color = pow(acesTonemap(color * 1.08), vec3(1.0 / 2.2));
  fragColor = vec4(color, 1.0);
}

#pragma PROGRAM sky
#pragma STAGE vertex
precision highp float;
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.9999, 1.0);
}

#pragma STAGE fragment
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
out vec4 fragColor;

float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float hash3(vec3 p) { p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419)); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float fbm(vec2 p) { float s = 0.0; float a = 0.5; for (int i = 0; i < 6; i++) { s += a * hash(floor(p)); p *= 2.02; a *= 0.5; } return s; }

vec3 atmosphere(vec3 dir, vec3 sunDir) {
  float cosTheta = dot(dir, sunDir);
  float rayleigh = 3.0 / (16.0 * 3.14159) * (1.0 + cosTheta * cosTheta);
  float g = 0.76;
  float mie = 4.0 / (3.14159 * 3.14159) * ((1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * cosTheta, 1.5));
  vec3 betaR = vec3(5.5e-6, 13.0e-6, 22.4e-6);
  float zenith = max(dir.y, 0.0);
  vec3 transmittance = exp(-betaR * (1.0 / (zenith + 0.08)) * 440.0);
  vec3 sunScatter = transmittance * u_sunColor * (rayleigh * betaR * 40000.0 + mie * 0.0012);
  vec3 sky = mix(u_horizon, u_zenith, pow(zenith, 0.42)) + sunScatter;
  return sky;
}

void main() {
  vec4 ndc = vec4(v_uv * 2.0 - 1.0, 1.0, 1.0);
  vec4 world = u_invViewProj * ndc;
  vec3 dir = normalize(world.xyz / world.w - u_camPos);
  vec3 sunDir = normalize(u_sunDir);
  vec3 color = atmosphere(dir, sunDir);

  float sunDisc = smoothstep(0.9994, 0.99965, dot(dir, sunDir));
  color += u_sunColor * sunDisc * 24.0;
  vec3 moonDir = normalize(-sunDir + vec3(0.06, 0.1, -0.03));
  color += vec3(0.72, 0.8, 0.98) * smoothstep(0.99955, 0.9998, dot(dir, moonDir)) * 3.2 * u_night;

  vec3 starGrid = floor(dir * 320.0);
  float star = step(0.9975, hash3(starGrid)) * u_night * smoothstep(0.0, 0.35, dir.y);
  color += vec3(star * (0.6 + 0.4 * sin(u_time * 3.0 + hash3(starGrid) * 40.0)) * 1.4);

  vec2 cloudUv = dir.xz / max(dir.y + 0.28, 0.08) * 0.6 + vec2(u_time * 0.0025, u_time * 0.0012);
  float clouds = smoothstep(0.42, 0.95, fbm(cloudUv * 2.4));
  vec3 cloudColor = mix(vec3(0.32, 0.34, 0.38), vec3(0.9, 0.92, 0.95), 1.0 - u_storm);
  color = mix(color, cloudColor * (0.22 + u_night * 0.1), clamp(clouds * (0.28 + u_storm * 0.72), 0.0, 1.0));

  fragColor = vec4(pow(clamp(color, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
}

#pragma PROGRAM water
#pragma STAGE vertex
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

#pragma STAGE fragment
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
    sin(p.x * 0.42 + t * 1.15) * 0.5 + sin(p.y * 0.71 - t * 0.83) * 0.32,
    cos(p.y * 0.39 - t * 1.02) * 0.5 + cos(p.x * 0.63 + t * 0.91) * 0.3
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
  vec3 color = mix(mix(vec3(0.028, 0.086, 0.115), vec3(0.11, 0.085, 0.055), u_muddy), skyRefl, 0.28 + fres * 0.66);
  color += u_sunColor * pow(max(dot(reflect(-L, N), V), 0.0), 220.0) * 3.4;
  float rings = sin(length(p) * 9.0 - u_time * 8.0) * 0.5 + 0.5;
  color += vec3(0.7, 0.85, 0.95) * u_rain * rings * 0.05;
  float fog = 1.0 - exp(-pow(distance(u_camPos, v_worldPos) * u_fogDensity, 1.45));
  color = mix(color, u_fogColor, clamp(fog, 0.0, 0.95));
  fragColor = vec4(pow(clamp(color, 0.0, 1.0), vec3(1.0 / 2.2)), mix(0.72, 0.96, fres));
}

#pragma PROGRAM vehicle
#pragma STAGE vertex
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

#pragma STAGE fragment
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
uniform float u_fogDensity;
uniform vec3 u_fogColor;
uniform vec3 u_headlightPos;
uniform vec3 u_headlightDir;
uniform float u_headlightPower;
uniform float u_mud;
uniform float u_damage;
uniform float u_brakeLight;
out vec4 fragColor;

const float PI = 3.14159265359;
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float ggx(vec3 N, vec3 H, float r) {
  float a = r * r; float NdotH = max(dot(N, H), 0.0);
  return a * a / (PI * pow(NdotH * NdotH * (a * a - 1.0) + 1.0, 2.0));
}
vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }

void main() {
  vec3 N = normalize(v_normal);
  vec3 V = normalize(u_camPos - v_worldPos);
  vec3 base = v_color;
  float isGlass = step(0.72, v_color.b) * step(v_color.r, 0.32) * step(0.3, v_color.g);
  float isChrome = step(0.7, v_color.r) * step(0.7, v_color.g) * step(0.7, v_color.b);
  float isLight = step(0.9, v_color.r) * step(0.55, v_color.g);
  float rough = mix(0.42, 0.06, max(isGlass, isChrome));
  float metallic = isChrome * 0.96 + 0.82 * (1.0 - isChrome) * (1.0 - isGlass);

  float mudMask = clamp(u_mud * (0.35 + 0.65 * vnoise(v_worldPos.xz * 5.0 + v_worldPos.y * 2.0)), 0.0, 1.0);
  base = mix(base, vec3(0.15, 0.115, 0.075), mudMask * 0.8);
  rough = mix(rough, 0.86, mudMask * 0.7);
  base = mix(base, vec3(0.28, 0.27, 0.26), smoothstep(0.72, 0.86, vnoise(v_localPos.xz * 40.0)) * u_damage * 0.5);

  vec3 F0 = mix(vec3(0.04), base, metallic);
  vec3 L = normalize(u_sunDir);
  vec3 H = normalize(L + V);
  float NdotL = max(dot(N, L), 0.0);
  vec3 F = F0 + (1.0 - F0) * pow(clamp(1.0 - max(dot(H, V), 0.0), 0.0, 1.0), 5.0);
  vec3 color = ((vec3(1.0) - F) * (1.0 - metallic) * base / PI + ggx(N, H, rough) * F * 0.25) * u_sunColor * NdotL;

  vec3 toL = u_headlightPos - v_worldPos;
  float hd = length(toL);
  vec3 hl = normalize(toL);
  color += base * smoothstep(0.55, 1.0, dot(-hl, normalize(u_headlightDir))) * u_headlightPower * 9.0 / (1.0 + hd * hd * 0.4);
  color += vec3(1.0, 0.88, 0.68) * isLight * 1.7;
  color += vec3(1.0, 0.12, 0.06) * step(0.85, v_color.r) * step(v_color.g, 0.25) * step(v_color.b, 0.25) * (0.25 + u_brakeLight * 3.4);

  color += mix(u_ambientGround, u_ambientSky, 0.5 + 0.5 * N.y) * base * 0.55;
  float fog = 1.0 - exp(-pow(distance(u_camPos, v_worldPos) * u_fogDensity, 1.45));
  fragColor = vec4(pow(aces(mix(color, u_fogColor, clamp(fog, 0.0, 0.96)) * 1.1), vec3(1.0 / 2.2)), 1.0);
}

#pragma PROGRAM lamps
#pragma STAGE vertex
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

#pragma STAGE fragment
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
  float axial = clamp(1.0 - length(v_localPos.xyz) / 26.0, 0.0, 1.0);
  float edge = pow(abs(dot(normalize(v_normal), V)), 1.6);
  float flicker = 0.94 + 0.06 * sin(u_time * 21.0) * sin(u_time * 7.3);
  float a = axial * axial * edge * u_intensity * flicker * 0.34;
  fragColor = vec4(u_color * a * 1.8, a);
}

#pragma PROGRAM particles
#pragma STAGE vertex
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
  gl_Position = u_proj * u_view * vec4(a_position, 1.0);
  gl_PointSize = clamp(a_size * 480.0 / max(length(a_position - u_camPos), 1.0), 1.0, 42.0);
  v_color = a_color;
  v_alpha = a_alpha;
}

#pragma STAGE fragment
precision highp float;
in vec3 v_color;
in float v_alpha;
uniform float u_soft;
out vec4 fragColor;
void main() {
  float r = length(gl_PointCoord - 0.5);
  if (r > 0.5) discard;
  fragColor = vec4(v_color, v_alpha * smoothstep(0.5, mix(0.06, 0.34, u_soft), r));
}

#pragma PROGRAM props
#pragma STAGE vertex
precision highp float;
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec3 a_offset;
layout(location = 3) in vec3 a_params;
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
  float cosR = cos(rot); float sinR = sin(rot);
  vec3 p = a_position;
  float h = clamp(p.y, 0.0, 1.0);
  float sway = sin(u_time * 1.35 + a_offset.x * 0.7 + a_offset.z * 0.5) * 0.045 * u_wind;
  p.x += sway * h * h * s;
  p.z += sway * 0.6 * h * h * s;
  vec3 world = a_offset + vec3(p.x * cosR - p.z * sinR, p.y, p.x * sinR + p.z * cosR) * s;
  v_worldPos = world;
  v_normal = normalize(vec3(a_normal.x * cosR - a_normal.z * sinR, a_normal.y, a_normal.x * sinR + a_normal.z * cosR));
  v_tint = a_params;
  v_height = h;
  v_kind = a_kind;
  gl_Position = u_proj * u_view * vec4(world, 1.0);
}

#pragma STAGE fragment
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
  vec3 base;
  if (v_kind < 0.5) base = mix(vec3(0.052, 0.115, 0.062), vec3(0.115, 0.215, 0.115), v_height) * (0.7 + 0.6 * v_tint.z);
  else if (v_kind < 1.5) base = mix(vec3(0.155, 0.14, 0.125), vec3(0.30, 0.29, 0.28), v_height);
  else base = vec3(0.19, 0.135, 0.085);
  base = mix(base, vec3(0.85, 0.9, 0.95), smoothstep(0.55, 0.95, v_height) * u_snow * 0.85);
  vec3 color = base * (u_sunColor * max(dot(N, normalize(u_sunDir)), 0.0) + mix(u_ambientGround, u_ambientSky, 0.5 + 0.5 * N.y)) * 0.9;
  float fog = 1.0 - exp(-pow(distance(u_camPos, v_worldPos) * u_fogDensity, 1.45));
  fragColor = vec4(pow(clamp(mix(color, u_fogColor, clamp(fog, 0.0, 0.97)), 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
}

#pragma PROGRAM shadow
#pragma STAGE vertex
precision highp float;
layout(location = 0) in vec3 a_position;
uniform mat4 u_lightViewProj;
uniform mat4 u_model;
void main() { gl_Position = u_lightViewProj * u_model * vec4(a_position, 1.0); }

#pragma STAGE fragment
precision highp float;
void main() { gl_FragDepth = gl_FragCoord.z; }
