import * as THREE from 'three';
// Texture loader: only files listed in assets/textures/manifest.json.
// Usage: ctx.assets.getTexture('grass') -> THREE.Texture or null (procedural fallback)
// If a manifest entry is missing, getTexture returns a small procedural canvas
// texture for that name so the game never breaks on a missing texture file.
//
// ---------------------------------------------------------------------------
// BINDING COLOUR RULE (Iteration 2, CONTRACTS §5 / ITERATION2.md §2) — READ THIS
// ---------------------------------------------------------------------------
// A textured surface multiplies material.color x instanceColor x map. In
// iteration 1 all three factors were green on vegetation, so canopies and
// grass rendered near-black. The rule, enforced by construction below, is:
// when a generated texture is applied, EXACTLY ONE factor carries colour —
// the texture map. material.color MUST be white (0xffffff) and instanceColor
// MUST be near-white only (0.85-1.0 jitter, never a saturated hue).
//
// This module enforces that by construction — consumers cannot get a coloured
// material.color AND a map out of it:
//   * createTexturedMaterial() / applyTextureToMaterial() force
//     material.color to 0xffffff whenever a map is set. A `color` passed in
//     the options is ignored while a map is present (it is only used as the
//     flat fallback colour when NO texture exists for the name).
//   * nearWhiteColor() / setNearWhiteInstanceColor() /
//     applyNearWhiteInstanceColors() only ever produce per-channel values in
//     [0.85, 1.0]. There is no helper here that produces a saturated
//     instance colour, so use these — do not hand-roll setColorAt() with a
//     hue (e.g. 0x3f9e4d) on a textured mesh.
//
// WHAT WORLD BUILDERS MUST DO TO CONSUME THIS REWIRE (terrain / vegetation /
// structures — those files are World-owned; this module does NOT re-enable
// textures in them, it only provides the safe helpers):
//   1. Vegetation: in makeMaterial(), build the material with
//      createTexturedMaterial(texName, { materialClass: THREE.MeshLambertMaterial,
//      fallbackColor: <current flat colour>, ... }) instead of a coloured
//      MeshLambertMaterial, and in tryApplyTextures() (or at build time)
//      call applyTextureToMaterial(mat, name) — it returns false while the
//      file texture is still loading, so keep retrying from update() as today.
//      THEN replace every saturated instance colour (setColor with a green /
//      brown hex) on textured meshes with setNearWhiteInstanceColor(mesh, i,
//      rng) — pass the module's SEEDED rng, never Math.random, for layout.
//      Until that step lands, the flat-colour fix stays in force: a textured
//      tree must read green from the IMAGE, not from the material.
//   2. Terrain: the ground mesh uses vertexColors, which are THEMSELVES a
//      colour factor — vertex colour x map multiplies too. Do NOT just add a
//      coloured grass map on top of saturated vertex colours (same bug, new
//      place). Either keep the map as a near-white/grey detail tile, or
//      desaturate the vertex colours towards white where the map carries the
//      colour. Same for the water plane: its teal material.color x water map
//      breaks the rule — use createTexturedMaterial('water', ...) (white base)
//      and let the texture carry the teal, or drop the map.
//   3. Structures: makeMat() already does the right thing (white when a map
//      is present, flat colour otherwise). Switch it to createTexturedMaterial()
//      to get the same guarantee from one place; behaviour is unchanged.
//   4. Never load a texture by raw path — only ctx.assets.getTexture(name)
//      (or the helpers above, which call it) with a name from manifest.json.
//   5. The cached texture is SHARED: do not change .repeat / .offset on it
//      in place if another consumer uses the same name — clone() it first
//      (a clone shares the image, so it is cheap).
// ---------------------------------------------------------------------------
let manifest = null;
const cache = new Map();

// The single colour a textured material is allowed to have.
export const TEXTURE_WHITE = 0xffffff;
// instanceColor jitter range for textured meshes: near-white only.
export const NEAR_WHITE_MIN = 0.85;
export const NEAR_WHITE_MAX = 1.0;

// Base colours for the procedural canvas fallback (one per known texture name).
const FALLBACK_COLORS = {
  'grass': ['#4a7c2e', '#5d8f3a', '#3d6b26'],
  'dirt': ['#6b4a2f', '#7d5a3a', '#54371f'],
  'sand': ['#d9c08a', '#cbb27a', '#e6d09a'],
  'rock': ['#7a756e', '#8a857e', '#655f58'],
  'cliff': ['#6e6258', '#7d7268', '#5a5049'],
  'bark': ['#5a4230', '#6b4f38', '#483322'],
  'leaves': ['#2f6b2a', '#3d7f33', '#245420'],
  'wood-planks': ['#8a6a42', '#9c7c50', '#755736'],
  'stone-wall': ['#8d8d88', '#9c9c96', '#767670'],
  'rusted-metal': ['#8a4a28', '#a35a30', '#6e3a1e'],
  'thatch': ['#c2a35e', '#d1b26e', '#a98f4c'],
  'canvas': ['#d8d2c0', '#c9c2ae', '#e6e0cf'],
  'water': ['#1e7a7a', '#2a8f8f', '#166666'],
};

function hashName(name) {
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) { h ^= name.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

function makeProcedural(name) {
  const colors = FALLBACK_COLORS[name];
  if (!colors) return null;
  let seed = hashName(name);
  const rand = () => {
    seed = (seed + 0x6D2B79F5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext('2d');
  g.fillStyle = colors[0];
  g.fillRect(0, 0, size, size);
  // Blotches, then speckles: deterministic per name, wraps acceptably at 256px.
  for (let i = 0; i < 90; i++) {
    g.fillStyle = colors[1 + Math.floor(rand() * (colors.length - 1))];
    g.globalAlpha = 0.12 + rand() * 0.25;
    const r = 6 + rand() * 26;
    g.beginPath();
    g.arc(rand() * size, rand() * size, r, 0, Math.PI * 2);
    g.fill();
  }
  g.globalAlpha = 1;
  for (let i = 0; i < 2500; i++) {
    g.fillStyle = colors[Math.floor(rand() * colors.length)];
    g.globalAlpha = 0.15 + rand() * 0.45;
    g.fillRect(rand() * size, rand() * size, 1 + rand() * 3, 1 + rand() * 3);
  }
  g.globalAlpha = 1;
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// Manifest-only texture lookup. Never load a texture by raw path: every
// texture comes through here, keyed by a name in manifest.json.
function getTexture(name) {
  if (cache.has(name)) return cache.get(name);
  const entry = manifest?.textures?.[name];
  if (!entry) {
    const fallback = makeProcedural(name);
    if (fallback) cache.set(name, fallback);
    return fallback;
  }
  const tex = new THREE.TextureLoader().load('./assets/textures/' + entry.file);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  cache.set(name, tex);
  return tex;
}

// True once a texture's image has actually arrived. A TextureLoader texture
// exists immediately but renders black until .image is set — check this
// before assigning a map to an InstancedMesh (see applyTextureToMaterial).
export function isTextureLoaded(tex) {
  return !!(tex && tex.image && tex.image.width > 0);
}

// Shared scratch colour for the near-white helpers (setColorAt copies the
// values, so reuse is safe and avoids a per-instance allocation).
const _nearWhite = new THREE.Color();

// Near-white instance colour: every channel in [0.85, 1.0]. Pass the caller's
// SEEDED rng for world layout (CONTRACTS §1: never Math.random() for layout);
// the Math.random default is only for non-layout use. Never use a saturated
// hue here — that is the factor that blackened vegetation in iteration 1.
export function nearWhiteColor(rand = Math.random) {
  const span = NEAR_WHITE_MAX - NEAR_WHITE_MIN;
  return new THREE.Color(
    NEAR_WHITE_MIN + rand() * span,
    NEAR_WHITE_MIN + rand() * span,
    NEAR_WHITE_MIN + rand() * span
  );
}

// Set one instance of an InstancedMesh to a near-white jitter colour.
export function setNearWhiteInstanceColor(mesh, index, rand = Math.random) {
  const span = NEAR_WHITE_MAX - NEAR_WHITE_MIN;
  _nearWhite.setRGB(
    NEAR_WHITE_MIN + rand() * span,
    NEAR_WHITE_MIN + rand() * span,
    NEAR_WHITE_MIN + rand() * span
  );
  mesh.setColorAt(index, _nearWhite);
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  return _nearWhite;
}

// Set every instance of an InstancedMesh to near-white jitter colours.
export function applyNearWhiteInstanceColors(mesh, count, rand = Math.random) {
  for (let i = 0; i < count; i++) setNearWhiteInstanceColor(mesh, i, rand);
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
}

// Build a material with a manifest texture, enforcing the colour rule by
// construction: whenever a map is set, material.color is forced to white —
// any `color` in options is ignored in that case. Only when NO texture
// exists for `name` does the material fall back to a flat colour
// (options.color, else options.fallbackColor, else mid-grey), with
// userData.texName kept so a later applyTextureToMaterial() can upgrade it.
// options: { materialClass (default MeshStandardMaterial), fallbackColor,
// color, roughness, metalness, flatShading, side, transparent, opacity, ... }
// — every other option is passed straight to the material constructor.
export function createTexturedMaterial(name, options = {}) {
  const {
    materialClass = THREE.MeshStandardMaterial,
    fallbackColor = 0x888888,
    color: flatColor,
    ...params
  } = options;
  const tex = getTexture(name);
  if (tex) {
    // Texture carries the colour: white base, no exceptions.
    const mat = new materialClass({ ...params, map: tex, color: TEXTURE_WHITE });
    mat.userData.texName = name;
    return mat;
  }
  const mat = new materialClass({ ...params, color: flatColor !== undefined ? flatColor : fallbackColor });
  mat.userData.texName = name;
  return mat;
}

// Attach a manifest texture to an EXISTING material, enforcing the rule:
// on success the map is set and material.color is forced white. Returns
// false (leaving the material untouched) when there is no texture for the
// name or the file texture has not finished loading yet — the caller should
// keep the flat colour and retry later (e.g. from update()). Use this for
// InstancedMesh materials, where assigning a not-yet-loaded map renders
// black; for plain meshes createTexturedMaterial() is the simpler path.
export function applyTextureToMaterial(material, name) {
  const tex = getTexture(name);
  if (!tex || !isTextureLoaded(tex)) return false;
  material.map = tex;
  material.color.setHex(TEXTURE_WHITE);
  material.userData.texName = name;
  material.needsUpdate = true;
  return true;
}

// Self-check for QA / World builders: a material breaks the rule iff it has
// a map AND a non-white colour. Returns { ok, reason }.
export function validateTexturedMaterial(material) {
  if (!material) return { ok: false, reason: 'no material' };
  if (!material.map) return { ok: true, reason: 'no map: flat colour is fine' };
  const c = material.color;
  const white = c.r === 1 && c.g === 1 && c.b === 1;
  return white
    ? { ok: true, reason: 'map + white base: texture carries the colour' }
    : { ok: false, reason: `map + coloured base (${c.getHexString()}): breaks the colour rule — set color to 0xffffff` };
}

export async function init(ctx) {
  try {
    const res = await fetch('./assets/textures/manifest.json');
    manifest = await res.json();
  } catch (e) { manifest = { textures: {} }; }
  ctx.assets.getTexture = getTexture;
  // Rule-enforcing helpers, exposed via ctx.assets (modules never import
  // each other directly — CONTRACTS §2 — so consumers reach them this way).
  ctx.assets.createTexturedMaterial = createTexturedMaterial;
  ctx.assets.applyTextureToMaterial = applyTextureToMaterial;
  ctx.assets.nearWhiteColor = nearWhiteColor;
  ctx.assets.setNearWhiteInstanceColor = setNearWhiteInstanceColor;
  ctx.assets.applyNearWhiteInstanceColors = applyNearWhiteInstanceColors;
  ctx.assets.validateTexturedMaterial = validateTexturedMaterial;
  ctx.assets.isTextureLoaded = isTextureLoaded;
  ctx.assets.manifest = manifest;
}
export function update(dt, ctx) {}
export function dispose() {
  for (const tex of cache.values()) { if (tex && tex.dispose) tex.dispose(); }
  cache.clear();
}
