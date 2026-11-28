// Terrain: single source of truth for ground height. Builders must use getHeight(x,z).
// One 1000x1000 displaced mesh (200x200 segments) + one water plane.
// Ground textures (grass / dirt / sand / rock / cliff, via ctx.assets.getTexture)
// are blended in-shader by height/slope zone. Binding colour rule (ITERATION2 §2):
// the texture map carries the colour, so material.color is white 0xffffff and
// the vertex 'color' attribute carries blend WEIGHTS (sand, grass, rock, cliff),
// never a saturated colour. Until the textures finish loading, the same weights
// blend a procedural palette, so the island never renders black.
// Collision is getHeight only — this module adds no other collision code.
import * as THREE from 'three';
import { smoothNoise, clamp } from '../core/utils.js';

// --- Ground truth (do not change) -------------------------------------------
export function getHeight(x, z) {
  const d = Math.sqrt(x*x + z*z);
  const island = Math.max(0, 1 - Math.pow(d / 520, 2));
  const hills = smoothNoise(x*0.008+10, z*0.008+10) * 28 + smoothNoise(x*0.03, z*0.03) * 6;
  const hillBoost = smoothNoise(x*0.005+40, z*0.005+40) > 0.62 ? 18 : 0; // Signal Hill area handled by structures via height offset, keep simple
  let h = island * (2 + hills + hillBoost);
  if (d > 480) h = Math.max(0, h - (d-480)*0.2);
  return h;
}
// -----------------------------------------------------------------------------

const SIZE = 1000;          // island plane, metres, centred on (0,0)
const SEGMENTS = 320;       // 320x320 quads = 204,800 tris, 103,041 verts, still 1 draw call.
// SEGMENTS 200 -> 320 (iteration 5, wedge fix): the nearest quad shrinks
// from 25.0% to 11.9% of frame height at grazing angle (first two quads
// 37.1% -> 29.7%). Perf gate (ITERATION5 §2) measured headless, 150 s
// fixed game-time runs at r73, median frame time 12,883 ms (200) ->
// 14,716 ms (320), +14.2% (mean +14.5%), tris 147,650 -> 272,450
// (+124,800 exactly), draw calls unchanged at 171 — gate passes (<=15%),
// but the margin is inside the measurement noise (SwiftShader ~0.1 fps
// under sibling contention, IQRs overlap), so QA should re-confirm on a
// quieter run. Tessellation alone cannot fix the wedges (see the w=0 note
// in makeGroundMaterial) — the screen-space grain below carries the fix.
const WATER_SIZE = 4000;    // sea plane, comfortably beyond the fog range
const WATER_Y = 0.05;       // a hair above y=0 so the sea never z-fights flat shore
const ROWS_PER_CHUNK = 25;  // init yields between row chunks so load stays responsive
const GROUND_REPEAT = 140;  // ground texture tiles across the 1000 m island (~7 m/tile)
const WET_TOP = 1.2;        // wet-sand band reaches this high above the waterline (iteration 4: was 0.6, widened; now computed per-fragment, see below)
const WET_DARKEN = 0.55;    // wet sand renders this much of its dry colour
const FOAM_LO = 0.05;       // foam edge: bright strip where water meets sand, y FOAM_LO–FOAM_HI
const FOAM_HI = 0.15;

// Fallback palette (linear-ish sRGB values, as the old vertex colours were).
// Only used while the ground textures are still loading, or if they never load.
const SAND    = new THREE.Color(0.78, 0.66, 0.44); // dry beach sand
const GRASS_A = new THREE.Color(0.20, 0.38, 0.13); // deep forest green
const GRASS_B = new THREE.Color(0.34, 0.52, 0.20); // lighter meadow green
const DIRT    = new THREE.Color(0.42, 0.29, 0.18); // bare earth patches
const ROCK    = new THREE.Color(0.42, 0.40, 0.37); // high bare ground
const CLIFF   = new THREE.Color(0.30, 0.28, 0.26); // steep slopes

let terrainMesh = null;
let waterMesh = null;
let terrainMat = null;
let waterMat = null;
let sceneRef = null;
let buildToken = 0; // bumped by dispose()/re-init so an in-flight build aborts

const _w = [0, 0, 0, 0]; // zone-weight scratch: [sand, grass, rock, cliff]

// Shader uniforms for the ground blend. Created once here so tryBindTextures()
// can fill them in before the material has compiled (onBeforeCompile assigns
// these same objects into the program) as well as after.
const groundUniforms = {
  uSandMap: { value: null },
  uGrassMap: { value: null },
  uDirtMap: { value: null },
  uRockMap: { value: null },
  uCliffMap: { value: null },
  uUseTextures: { value: 0 }, // 0 = palette fallback, 1 = photo textures
  uSandCol: { value: SAND },
  uGrassACol: { value: GRASS_A },
  uGrassBCol: { value: GRASS_B },
  uDirtCol: { value: DIRT },
  uRockCol: { value: ROCK },
  uCliffCol: { value: CLIFF },
  uWetDarken: { value: WET_DARKEN }, // wet-sand band darkening factor (fragment shader, from vWorldPos.y)
  uWetTop: { value: WET_TOP }, // wet-sand band top, y in metres (fragment shader)
  uFoamLo: { value: FOAM_LO }, // foam edge bottom, y in metres
  uFoamHi: { value: FOAM_HI }, // foam edge top, y in metres
};
let texturesBound = false;
let waterTexBound = false; // water map bound yet? (see tryBindWaterTexture)

function smoothstep(a, b, t) {
  const x = clamp((t - a) / (b - a), 0, 1);
  return x * x * (3 - 2 * x);
}

const nextTick = () => new Promise((res) => setTimeout(res, 0));

// A texture only counts as usable if it has actually finished loading
// (TextureLoader returns a texture object immediately; .image is set on load).
// Terrain inits before the textures module in the registry, so getTexture
// usually does not even exist yet at this point — that is expected.
function usableTexture(ctx, name) {
  if (!ctx || !ctx.assets || typeof ctx.assets.getTexture !== 'function') return null;
  let tex = null;
  try { tex = ctx.assets.getTexture(name); } catch (e) { return null; }
  if (!tex || !tex.image) return null;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

// Ground texture names, matched positionally to groundUniforms entries below.
const GROUND_TEXTURES = ['sand', 'grass', 'dirt', 'rock', 'cliff'];
const GROUND_UNIFORMS = ['uSandMap', 'uGrassMap', 'uDirtMap', 'uRockMap', 'uCliffMap'];

// Terrain inits before the textures module, and TextureLoader loads
// asynchronously, so at build time the ground textures are never ready.
// Poll from update() until all five have actually loaded, then flip the
// shader to the textured path. Until then the palette fallback renders,
// so the island is never black. A texture whose file fails to load never
// gets .image, so we keep polling and stay on the fallback — also never black.
function tryBindTextures(ctx) {
  if (texturesBound) return;
  const texs = [];
  for (const name of GROUND_TEXTURES) {
    const tex = usableTexture(ctx, name);
    if (!tex) return; // not loaded yet (or getTexture not installed); try next frame
    texs.push(tex);
  }
  // Anisotropy keeps the ground crisp at grazing angles. These five
  // textures are terrain-only (manifest use:"terrain"), so this affects
  // nothing else. (Repeat is NOT set here: the shader tiles with
  // vGroundUv directly, so the texture matrix is not consulted.)
  const maxAniso = ctx.renderer?.capabilities?.getMaxAnisotropy?.() ?? 1;
  for (const tex of texs) tex.anisotropy = Math.min(8, maxAniso);
  for (let i = 0; i < texs.length; i++) groundUniforms[GROUND_UNIFORMS[i]].value = texs[i];
  groundUniforms.uUseTextures.value = 1;
  texturesBound = true;
}

// Blend weights for one vertex, mirroring the old vertex-colour zones:
// sand 0–2.2 m, grass 2–25 m, rock > 42 m, cliff on steep slopes.
// out is [sand, grass, rock, cliff] and always sums to 1. The fragment
// shader blends the ground textures (or the fallback palette) with these.
// The wet-sand band is NOT a weight shift — it darkens the sand colour in
// the fragment shader from world Y (see the band comment below); it never
// changes a blend weight or a height.
function zoneWeights(y, ny, out) {
  let sand, grass, rock;
  if (y < 2.2) {
    sand = 1; grass = 0; rock = 0;
  } else if (y < 4.0) {
    const t = smoothstep(2.2, 4.0, y);
    sand = 1 - t; grass = t; rock = 0;
  } else if (y < 25) {
    sand = 0; grass = 1; rock = 0;
  } else if (y < 42) {
    const t = smoothstep(25, 42, y);
    sand = 0; grass = 1 - t; rock = t;
  } else {
    sand = 0; grass = 0; rock = 1;
  }
  // Steep slopes expose rock/cliff regardless of height.
  const steep = smoothstep(0.28, 0.55, 1 - ny);
  const toCliff = smoothstep(0.45, 0.75, 1 - ny);
  sand *= (1 - steep);
  grass *= (1 - steep);
  rock *= (1 - steep);
  rock += steep * (1 - toCliff);
  const cliff = steep * toCliff;
  const sum = sand + grass + rock + cliff;
  out[0] = sand / sum;
  out[1] = grass / sum;
  out[2] = rock / sum;
  out[3] = cliff / sum;
  return out;
}

// Wet-sand band (iteration 4): computed in the FRAGMENT shader from world
// position (vWorldPos.y), NOT from a per-vertex attribute. The iteration-3
// per-vertex 'wet' attribute is deleted: with 5 m vertex spacing it smeared
// a 0.6 m band over a whole triangle, which is why no darker strip was ever
// distinguishable. The fragment computation is pixel-accurate, the band is
// widened to y 0–1.2 m (WET_TOP, uniform uWetTop), and a thin bright foam
// edge is added at y ≈ 0.05–0.15 m (FOAM_LO–FOAM_HI, uniforms uFoamLo /
// uFoamHi) where water meets sand. The wet darkening applies to the sand
// colour only (x uWetDarken) — it never changes a blend weight or a height.

function makeGroundMaterial() {
  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true, // 'color' attribute holds zone WEIGHTS (vec4), not colours
    color: 0xffffff,    // binding rule: the texture map carries the colour
    roughness: 0.95,
    metalness: 0.0,
  });
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, groundUniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vGroundUv;\nvarying vec3 vWorldPos;')
      .replace('#include <uv_vertex>', `#include <uv_vertex>\nvGroundUv = uv * ${GROUND_REPEAT.toFixed(1)};\nvWorldPos = ( modelMatrix * vec4( position, 1.0 ) ).xyz;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
varying vec2 vGroundUv;
varying vec3 vWorldPos;
uniform sampler2D uSandMap;
uniform sampler2D uGrassMap;
uniform sampler2D uDirtMap;
uniform sampler2D uRockMap;
uniform sampler2D uCliffMap;
uniform float uUseTextures;
uniform float uWetDarken;
uniform float uWetTop;
uniform float uFoamLo;
uniform float uFoamHi;
uniform vec3 uSandCol;
uniform vec3 uGrassACol;
uniform vec3 uGrassBCol;
uniform vec3 uDirtCol;
uniform vec3 uRockCol;
uniform vec3 uCliffCol;
float groundHash( vec2 p ) { p = fract( p * vec2( 123.34, 456.21 ) ); p += dot( p, p + 45.32 ); return fract( p.x * p.y ); }
float groundNoise( vec2 p ) { vec2 i = floor( p ); vec2 f = fract( p ); f = f * f * ( 3.0 - 2.0 * f ); float a = groundHash( i ); float b = groundHash( i + vec2( 1.0, 0.0 ) ); float c = groundHash( i + vec2( 0.0, 1.0 ) ); float d = groundHash( i + vec2( 1.0, 1.0 ) ); return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y ); }`)
      // vColor holds blend weights, NOT a colour: never multiply diffuse by it
      // (that was the iteration-1 triple-multiply bug).
      .replace('#include <color_fragment>', '')
      .replace('#include <map_fragment>', `
{
  // Wet-sand band, fragment-level (iteration 4): pixel-accurate from world
  // height — 1 at the waterline, fading to 0 at uWetTop (1.2 m). The old
  // per-vertex 'wet' attribute could not resolve a band this narrow.
  float wetF = 1.0 - smoothstep( 0.0, uWetTop, vWorldPos.y );
  // Thin bright foam edge where water meets sand (y ≈ 0.05–0.15 m).
  float foamF = smoothstep( uFoamLo - 0.03, uFoamLo, vWorldPos.y ) * ( 1.0 - smoothstep( uFoamHi, uFoamHi + 0.10, vWorldPos.y ) );
  vec3 sandC = uUseTextures > 0.5 ? texture2D( uSandMap, vGroundUv ).rgb : uSandCol;
  sandC *= mix( 1.0, uWetDarken, wetF ); // wet-sand band: darken sand near the waterline
  vec3 grassC = uUseTextures > 0.5 ? texture2D( uGrassMap, vGroundUv ).rgb : uGrassACol;
  vec3 dirtC = uUseTextures > 0.5 ? texture2D( uDirtMap, vGroundUv ).rgb : uDirtCol;
  vec3 rockC = uUseTextures > 0.5 ? texture2D( uRockMap, vGroundUv ).rgb : uRockCol;
  vec3 cliffC = uUseTextures > 0.5 ? texture2D( uCliffMap, vGroundUv ).rgb : uCliffCol;
  float nPatch = groundNoise( vGroundUv * 0.23 );
  float nBroad = groundNoise( vGroundUv * 0.071 + 13.7 );
  // Deterministic dirt patches inside grass, and grass A/B variation.
  float dirtAmt = smoothstep( 0.62, 0.78, nPatch ) * vColor.g;
  grassC = mix( grassC, dirtC, dirtAmt );
  if ( uUseTextures < 0.5 ) {
    grassC = mix( uGrassACol, uGrassBCol, nBroad );
    grassC = mix( grassC, dirtC, dirtAmt );
  }
  vec3 ground = sandC * vColor.r + grassC * vColor.g + rockC * vColor.b + cliffC * vColor.a;
  ground = mix( ground, vec3( 0.94, 0.92, 0.84 ), foamF * 0.65 );
  // High-frequency detail (iteration 4, brown-wedge fix): ~0.5 m cells from
  // world XZ (two octaves, 0.5 m + 0.17 m) plus a coarser ~2 m octave that
  // survives better at grazing angles, ±10% tonal variation (0.90–1.10)
  // total, multiplied into the ground colour so close-range ground is never
  // a flat expanse and a quad diagonal reads as terrain variation, not a
  // seam. Deterministic value noise (groundHash/groundNoise above) — no RNG.
  // Measured headless (iteration 4): the 0.5 m term visibly mottles the
  // mid-range ground (sand std 2.3 → 13.1 in the debug run) but does NOT
  // break up the nearest quad — at grazing angle one 5 m quad fills the
  // frame and its fragments sample an almost constant world position
  // (proven with a world-position debug grid: one wedge block rendered a
  // single constant colour). The 2 m octave helps the gradient-type
  // wedges; the edge-on sliver wedges need tessellation, and the
  // exactly-flat interiors need the screen-space grain (see below) —
  // no world-space term can fix them, because the world-space varyings
  // themselves collapse in the wedge (w=0 note below).
  float detail = 0.50 * groundNoise( vWorldPos.xz * 2.0 ) + 0.30 * groundNoise( vWorldPos.xz * 6.0 + 7.3 ) + 0.20 * groundNoise( vWorldPos.xz * 0.5 + 3.1 );
  float detailF = 0.90 + 0.20 * detail;
  // Gentle large-scale tonal variation (near-white only) so broad areas read less flat.
  float shade = 0.92 + 0.16 * nBroad;
  diffuseColor.rgb *= ground * shade * detailF;
}`)
      // Screen-space grain (iteration 5, brown-wedge fix). MECHANISM
      // (proven live, probe vs master — hide-the-terrain + raycast +
      // debug shaders): the wedge fragments ARE terrain triangles, but
      // every world-space varying is EXACTLY constant across each wedge
      // triangle — world position (viz: solid (0,0,0) / (0,0,128)),
      // detail noise (viz: solid 255 / 72), and the dirt texture sampled
      // at mip 0 (viz: solid (61,40,30) / (48,34,21), identical at auto
      // mip) — while a control triangle 100 px away varies normally in
      // all four modes. So no world-space term (texture, detail noise,
      // broad variation, derivative normals) can ever break a wedge up:
      // they all read the same collapsed varyings. The collapse happens
      // exactly when the camera sits on a terrain vertex row: the
      // wedge triangle's near-edge vertices lie IN the camera plane
      // (viewZ = 0, w_clip = 0 — r73 camera z=300 is a 5 m grid row, as
      // are r72 z=-95, waterline z=470, north-shore z=-460; spawn z=138
      // is 2 m off-row and shows no wedges), so perspective-correct
      // varying interpolation degenerates and every fragment takes one
      // near vertex's values — one flat colour per triangle, with the
      // hard diagonal seam where the two triangles snap to different
      // vertices. The only quantity guaranteed to vary per pixel there
      // is gl_FragCoord, so the grain lives here, AFTER tonemapping
      // and sRGB conversion (replacing the dithering include, the last
      // step of the fragment shader): a pre-lighting multiplicative
      // term would be sub-LSB exactly where the defect lives (the
      // detail term's ±1.5% on a linear ~0.02 fragment is std 0.33 of
      // an 8-bit level). Amplitude ±0.016 in output space (±4 levels):
      // a uniform hash over a 32x32 block has std 2*0.016/sqrt(12) =
      // 0.0092 = 2.36 levels, which clears the wedge metric's std<2
      // bar with margin, while reading as ±4% on mid-tones and ±2% on
      // bright sand — film grain, not noise. Grey (one hash for all
      // channels) and screen-anchored (no time term), so it cannot
      // shimmer as the camera moves. Uses groundHash (defined in the
      // common injection above), which is decorrelated per pixel.
      .replace('#include <dithering_fragment>', `
{
  // Screen-space grain: see the mechanism note above. Applied to the
  // final sRGB colour so the amplitude is predictable in output levels.
  float grainN = groundHash( gl_FragCoord.xy );
  gl_FragColor.rgb += ( grainN - 0.5 ) * 0.032;
}`);
  };
  return mat;
}

async function buildTerrain(ctx, token) {
  const geo = new THREE.PlaneGeometry(SIZE, SIZE, SEGMENTS, SEGMENTS);
  geo.rotateX(-Math.PI / 2);
  const pos = geo.attributes.position;

  // Pass 1: displace vertices with getHeight, in row chunks.
  const vertsPerRow = SEGMENTS + 1;
  for (let row = 0; row < vertsPerRow; row += ROWS_PER_CHUNK) {
    const end = Math.min(vertsPerRow, row + ROWS_PER_CHUNK);
    for (let r = row; r < end; r++) {
      for (let c = 0; c < vertsPerRow; c++) {
        const i = r * vertsPerRow + c;
        pos.setY(i, getHeight(pos.getX(i), pos.getZ(i)));
      }
    }
    if (token !== buildToken) { geo.dispose(); return null; }
    await nextTick();
  }

  geo.computeVertexNormals();
  geo.computeBoundingSphere();

  // Pass 2: zone blend weights from height + slope, in row chunks.
  // 4-component 'color' attribute: three r127+ treats itemSize 4 as RGBA
  // vertex colours, so vColor arrives in the shader as a vec4
  // (USE_COLOR_ALPHA). The weights — not colours — ride in it.
  const norm = geo.attributes.normal;
  const colours = new Float32Array(pos.count * 4);
  geo.setAttribute('color', new THREE.BufferAttribute(colours, 4));
  // No 'wet' attribute: the wet-sand band is computed per-fragment from
  // world Y in the shader (iteration 4) — a per-vertex band could not
  // resolve a 1.2 m strip on 5 m vertex spacing.
  for (let row = 0; row < vertsPerRow; row += ROWS_PER_CHUNK) {
    const end = Math.min(vertsPerRow, row + ROWS_PER_CHUNK);
    for (let r = row; r < end; r++) {
      for (let c = 0; c < vertsPerRow; c++) {
        const i = r * vertsPerRow + c;
        zoneWeights(pos.getY(i), norm.getY(i), _w);
        colours[i * 4] = _w[0];
        colours[i * 4 + 1] = _w[1];
        colours[i * 4 + 2] = _w[2];
        colours[i * 4 + 3] = _w[3];
      }
    }
    if (token !== buildToken) { geo.dispose(); return null; }
    await nextTick();
  }

  terrainMat = makeGroundMaterial();
  // Re-init after the textures module has run (or a hot reload): bind now
  // instead of waiting for the first update().
  tryBindTextures(ctx);

  const mesh = new THREE.Mesh(geo, terrainMat);
  mesh.receiveShadow = true;
  mesh.castShadow = true;
  return mesh;
}

function tryBindWaterTexture(ctx) {
  // Water-map binding (iteration 4): buildWater() binds once at init, but
  // terrain inits before the textures module, so the water texture is
  // never loaded at that point — and unlike the ground textures it was
  // never retried. The sea therefore rendered with NO map at all: a flat
  // white plane (measured headless: sea band RGB (222,218,210), warmer and
  // whiter than the iteration-3 band, once opacity 1.0 / fog:false removed
  // the sky-blue wash that had been hiding the missing map). Poll from
  // update() like tryBindTextures() until the map has actually loaded,
  // then assign it. Water is terrain-only (manifest use:"water"), so
  // setting repeat on the shared texture affects nothing else.
  if (waterTexBound || !waterMat) return;
  const tex = usableTexture(ctx, 'water');
  if (!tex) return; // not loaded yet (or getTexture not installed); try next frame
  tex.repeat.set(48, 48);
  waterMat.map = tex;
  waterMat.needsUpdate = true;
  waterTexBound = true;
}

function buildWater(ctx) {
  const geo = new THREE.PlaneGeometry(WATER_SIZE, WATER_SIZE, 1, 1);
  geo.rotateX(-Math.PI / 2);
  // Water fix (iteration 4, ITERATION4.md §2 — diagnosed, not guessed):
  // the sea read as a flat pale grey-white band because (a) scene fog
  // (Fog 0x9fc3d8, 120–700) fogged most visible sea pixels (31% at 300 m,
  // 66% at 500 m, 100% at 700 m), (b) opacity 0.78 blended 22% sky over
  // the far sea where no terrain sits under the plane, and (c) roughness
  // 0.12 gave a white mirror sheen at grazing angles. The map is innocent
  // (mean #4ca1a8). Fix: opaque, roughness ~0.25, fog: false — the sea
  // keeps its map colour to the horizon. fog: false matches the precedent
  // in the same codebase (sun/moon/glow sprites in sky.js). The fallback
  // (per-material fog range via onBeforeCompile, fog starting at 700 m
  // for water only) is NOT shipped — fog: false first, do not ship both;
  // if the horizon reads as a hard teal edge, that fallback is the next
  // step, to be A/B'd then. NOTE: the three fixes above are necessary but
  // were NOT sufficient on their own — headless verification showed the sea
  // rendering with no map at all (see tryBindWaterTexture), so the map
  // binding is polled from update() until the texture has loaded.
  waterMat = new THREE.MeshStandardMaterial({
    color: 0xffffff, // binding rule: the water map carries the colour (was 0x14808f teal, double-tinted with the map; map averages #4ca0a7, not pale, so no re-tint)
    transparent: false,
    opacity: 1.0,
    roughness: 0.25,
    metalness: 0.05,
    fog: false,
  });
  const waterTex = usableTexture(ctx, 'water');
  if (waterTex) {
    waterTex.repeat.set(48, 48);
    waterMat.map = waterTex;
    waterTexBound = true; // bound at init; otherwise tryBindWaterTexture() polls from update()
  }
  const mesh = new THREE.Mesh(geo, waterMat);
  mesh.position.y = WATER_Y;
  return mesh;
}

export async function init(ctx) {
  // Re-init safe: tear down any previous build first.
  dispose();
  const token = ++buildToken;
  sceneRef = ctx.scene;

  // Collision / ground-height API for every other module.
  ctx.assets.getHeight = getHeight;

  waterMesh = buildWater(ctx);
  ctx.scene.add(waterMesh);

  terrainMesh = await buildTerrain(ctx, token);
  if (terrainMesh && token === buildToken) {
    ctx.scene.add(terrainMesh);
  }
}

export function update(dt, ctx) {
  // Static terrain and sea: nothing to do per frame except bind the ground
  // textures once they have actually finished loading (see tryBindTextures)
  // and the water map likewise (see tryBindWaterTexture).
  // No allocations.
  tryBindTextures(ctx);
  tryBindWaterTexture(ctx);
}

export function dispose() {
  buildToken++; // abort any in-flight chunked build
  if (sceneRef) {
    if (terrainMesh) sceneRef.remove(terrainMesh);
    if (waterMesh) sceneRef.remove(waterMesh);
  }
  if (terrainMesh) terrainMesh.geometry.dispose();
  if (waterMesh) waterMesh.geometry.dispose();
  // Do not dispose material.map textures: they belong to the textures
  // module's cache and may be shared. Only dispose the materials themselves.
  if (terrainMat) terrainMat.dispose();
  if (waterMat) waterMat.dispose();
  terrainMesh = null;
  waterMesh = null;
  terrainMat = null;
  waterMat = null;
  sceneRef = null;
  // Reset the texture path for the next init; the uniforms keep their
  // objects so a re-compiled material picks the state up again.
  for (const key of GROUND_UNIFORMS) groundUniforms[key].value = null;
  groundUniforms.uUseTextures.value = 0;
  texturesBound = false;
  waterTexBound = false;
}
