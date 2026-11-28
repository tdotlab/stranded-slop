// Structures — points of interest for Stranded (seed 1337, 1 unit = 1 m).
// Owned by the Structures builder (docs/OWNERS.md). Every structure sits on
// terrain.getHeight(x, z); never hard-coded ground Y (sea plane y=0 aside).
//
// POIs:
//   - Plane wreck    (0, 120)      start location, beach
//   - Lighthouse ruin (-5, -355)   coastal high point, height > 10
//   - Cave           (-375, -115)  hillside rock arch, dark opening
//   - Abandoned camp (-35, 235)    forest / meadow
//   - Signal Hill    (scanned)     highest point on the island, win location
//     Runtime 25 m scan finds (125, 0), height ~31.4 m.
//
// Iteration 2 — Blender GLTF hero models (docs/ITERATION2.md §3):
//   init() builds the primitive structures first (the working game), then
//   tries to load GLBs via ctx.assets.getModel(name) and swaps each one in
//   over its primitive group when it resolves. The primitive builders stay
//   behind the USE_GLTF flag / fallback path until the GLTF versions are
//   browser-verified — do not delete them. If the loader is absent (it is
//   Rocky-owned, src/core/modelLoader.js, wired in main.js) or a GLB /
//   manifest entry is missing, getModel resolves null and the primitive
//   version simply stays. Smoke above the wreck is NOT part of the wreck
//   group, so it survives a GLB swap.
//   Expected manifest keys (assets/models/manifest.json, Blender builder
//   owns the names): 'wreck', 'lighthouse', 'cave', and 'camp' for the camp
//   props (alternates 'camp-props', 'camp-tent' are also probed, first
//   non-null wins). One-off static models may be single meshes; debris
//   should be merged in Blender where possible.
//
// Iteration 2 — texture colour rule (docs/ITERATION2.md §2, binding):
//   when a texture map is applied, the TEXTURE carries the colour:
//   material.color must be white (0xffffff), instanceColor near-white only.
//   makeMat() already does this when a texture is available at creation.
//   Because structures init() runs before the Textures module installs
//   ctx.assets.getTexture, materials created with a flat fallback are
//   re-applied lazily on the first update() once getTexture exists
//   (applyPendingTextures). Wreck metalness stays LOW — iteration 1 fix
//   was rust 0.55->0.15, rustDark 0.5->0.12, darkMetal 0.6->0.2,
//   glass 0.4->0.1. Do NOT reintroduce a black wreck: the same clamp is
//   applied to any loaded wreck GLB (metalness capped at 0.20).
//
// Iteration 3 — world polish (docs/ITERATION3.md §5):
//   * Wreck rust stripy: default cylinder UVs map the whole rusted-metal
//     texture once around a ~9.4 m circumference, stretching the rust
//     streaks into wide vertical bands. Both the primitive wreck
//     materials and the loaded wreck GLB get the texture cloned with
//     repeat (3,2) — ~3.1 m around, ~3.5 m along, roughly square tiles
//     near the texture's authored scale. The shared cache texture is
//     never mutated (textures.js). Visual A/B is QA's job.
//   * Crate-wood untextured: 'crate-wood' never existed in the manifest,
//     so crates rendered flat brown. They now reuse 'wood-planks'
//     (manifest, 1024) — one texture, not two — with a procedural plank
//     canvas as the fallback map, so crates are never flat brown again,
//     even before the manifest texture loads. No new manifest entry.
//   * Cave sink: NOT done here. The −1.3 m is baked into cave.glb by the
//     Blender builder (single source of truth); a placeGltf sink is the
//     fallback only if that re-export does not land (World Lead confirms).
//
// Interface (CONTRACTS section 2): init(ctx), update(dt, ctx), dispose().
// ctx = { scene, camera, renderer, state, bus, assets, clock }.
// Talks via state and bus only; no imports of other gameplay modules.
// The one allowed import is terrain.getHeight, for placement only.
import * as THREE from 'three';
import { getHeight as terrainGetHeight } from './terrain.js';

// ---------------------------------------------------------------------------
// Local deterministic RNG (mulberry32, seed 1337) for debris scatter.
// Kept local so this module imports nothing from src/core/*.
// ---------------------------------------------------------------------------
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Module state (no per-frame allocation: temps reused in update).
// ---------------------------------------------------------------------------
let group = null;          // THREE.Group holding every structure
let getH = terrainGetHeight; // ground height fn, resolved in init
let ctxRef = null;
let smokeTime = 0;         // accumulated seconds, drives the smoke loop
const geometries = new Set();
const materials = new Set();
const smokePuffs = [];     // { mesh, baseY, phase } — animated in update
const pois = [];           // { x, z, text, fired } — objective triggers
const pendingTexMats = []; // { mat, texName, texRepeat } — flat fallback, awaiting getTexture
let texturePassDone = false;
let textureRetryTime = 0;  // seconds spent retrying pending textures (cap: 15 s)
let crateProceduralTex = null; // procedural plank fallback for the crates (disposed in dispose())
let smokeTex = null; // soft radial-gradient puff for the wreck smoke sprites (disposed in dispose())
const SMOKE_BASE = 3.4; // sprite world size (m) at the bottom of the rise; grows with t in update()
const poiGroups = {};      // poiKey -> THREE.Group (primitive build, swapped out by GLB)
const gltfGroups = [];     // swapped-in GLB groups (loader-owned resources: never disposed here)
const gltfActive = {};     // poiKey -> true once its GLB is live
let loadGeneration = 0;    // invalidates in-flight GLB loads across dispose()/re-init
// Resolved GLB groups waiting to be swapped in on the next update() —
// swaps land on the main update path only, never mid-pause (update()
// early-returns while paused) and never inside a promise continuation.
// Mirrors animals.js pendingGlbSwaps (ITERATION4 §8.3): this is the real
// fix for the iteration-3 try_pause false positive (394 px changed,
// fraction 0.000428 over the 0.0002 tolerance — tree/rock swaps landing
// mid-pause). A queued swap carries the load generation it resolved
// under, so a stale swap from a superseded init is dropped at drain.
const pendingGlbSwaps = []; // { poiKey, model, generation }

// Fixed POI anchor coordinates (ground Y always from getHeight at init).
const WRECK = { x: 0, z: 120 };
const LIGHTHOUSE = { x: -5, z: -355 };
const CAVE = { x: -375, z: -115 };
const CAMP = { x: -35, z: 235 };
const POI_RADIUS = 15;     // objective trigger distance (m)
const POI_RADIUS_SQ = POI_RADIUS * POI_RADIUS;

// ---------------------------------------------------------------------------
// Iteration 2 GLTF config
// ---------------------------------------------------------------------------
// Set false to force the primitive builders (e.g. while a GLB is unverified).
const USE_GLTF = true;
// Manifest keys probed per POI, in order; first non-null getModel() wins.
// 'camp' is the preferred key — the Blender builder should export the whole
// camp (tent, crates, fire ring) under it; the alternates are fallbacks.
const MODEL_NAMES = {
  wreck: ['wreck'],
  lighthouse: ['lighthouse'],
  cave: ['cave'],
  camp: ['camp', 'camp-props', 'camp-tent'],
};
// GLB placement: same anchors / headings as the primitive builds.
const GLTF_ANCHORS = {
  wreck: { x: WRECK.x, z: WRECK.z, rotY: -0.55 },
  lighthouse: { x: LIGHTHOUSE.x, z: LIGHTHOUSE.z, rotY: 0 },
  cave: { x: CAVE.x, z: CAVE.z, rotY: 0 }, // rotY computed at placement (faces centre)
  camp: { x: CAMP.x, z: CAMP.z, rotY: 0.7 },
};
// Wreck metalness cap — the iteration 1 black-wreck fix, enforced on GLBs too.
const WRECK_METALNESS_MAX = 0.2;
// Wreck rust repeat (iteration 3 §5): fuselage radius ~1.5 m, circumference
// ~9.4 m, length 7 m. Repeat (3,2) tiles the texture ~3.1 m around and
// ~3.5 m along — roughly square tiles near the authored scale, instead of
// one stretched wrap that turns rust streaks into wide vertical bands.
const WRECK_RUST_REPEAT = [3, 2];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function trackGeo(geo) { geometries.add(geo); return geo; }
function trackMat(mat) { materials.add(mat); return mat; }

// Soft smoke-puff texture: one radial-gradient puff on a transparent
// canvas, white with alpha — tint comes from the SpriteMaterial colour
// (CONTRACTS §5 colour rule). Iteration 4: the smoke used to be three
// flat-grey SphereGeometry meshes (0x555555, opacity 0.32); against the
// sky they read as a row of hard-edged grey discs in the spawn view —
// the "grey discs" the iteration-3 retest blamed on the clouds. Soft
// sprites with falloff edges read as smoke instead.
function makeSmokeTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const g = canvas.getContext('2d');
  // Two overlapping puffs: a dense core and a wider faint halo, so the
  // silhouette is irregular, not a perfect disc.
  const puffs = [
    { cx: 64, cy: 66, r: 52, a: 0.85 },
    { cx: 84, cy: 48, r: 34, a: 0.5 },
    { cx: 46, cy: 52, r: 30, a: 0.45 },
  ];
  for (const p of puffs) {
    const grad = g.createRadialGradient(p.cx, p.cy, 0, p.cx, p.cy, p.r);
    grad.addColorStop(0, `rgba(255,255,255,${p.a})`);
    grad.addColorStop(0.6, `rgba(255,255,255,${(p.a * 0.5).toFixed(3)})`);
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(p.cx - p.r, p.cy - p.r, p.r * 2, p.r * 2);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// Clone a shared manifest texture with a repeat (iteration 3 §5, wreck
// rust). Never mutate .repeat / .offset on the shared cache entry —
// textures.js. A clone shares the image, so it is cheap; it needs
// needsUpdate to upload. Without a repeat the source texture is returned
// untouched.
function repeatTexture(tex, texRepeat) {
  if (!texRepeat) return tex;
  const t = tex.clone();
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(texRepeat[0], texRepeat[1]);
  t.needsUpdate = true;
  return t;
}

// Procedural plank texture for the crates (iteration 3 §5): a 256 px
// canvas of horizontal boards with grain streaks, gaps and nail dots,
// seeded (mulberry32 1337+77) so it is identical every load. Used as the
// crate material's map until the 'wood-planks' manifest texture arrives
// (applyPendingTextures upgrades it); crates therefore never render flat
// brown, even if the manifest texture never loads.
function makeProceduralPlankTexture() {
  const prng = mulberry32(1337 + 77);
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext('2d');
  const tones = ['#8a6a42', '#9c7c50', '#755736', '#a3865a'];
  const plankH = size / 4;
  for (let p = 0; p < 4; p++) {
    g.fillStyle = tones[p % tones.length];
    g.fillRect(0, p * plankH, size, plankH);
    // Grain streaks along the board.
    for (let i = 0; i < 26; i++) {
      g.globalAlpha = 0.08 + prng() * 0.18;
      g.fillStyle = prng() < 0.5 ? '#5d4526' : '#b59368';
      const y = p * plankH + prng() * plankH;
      g.fillRect(0, y, size, 1 + prng() * 2);
    }
    g.globalAlpha = 1;
    // Board gap + nail dots at both ends.
    g.fillStyle = '#4a3520';
    g.fillRect(0, p * plankH, size, 2);
    g.fillStyle = '#3a2a18';
    g.beginPath(); g.arc(14, p * plankH + plankH / 2, 3, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.arc(size - 14, p * plankH + plankH / 2, 3, 0, Math.PI * 2); g.fill();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  crateProceduralTex = tex;
  return tex;
}

// Material from a manifest texture when available, flat colour otherwise.
// getTexture(name) returns a THREE.Texture or null (textures.js).
// Binding colour rule (ITERATION2 §2): when a map is present, colour is
// white 0xffffff so the texture alone carries the colour. When no texture
// is available yet, the flat fallback colour is used AND the material is
// recorded for the lazy re-apply in update() once getTexture exists.
// Options (in addition to the MeshStandardMaterial params):
//   texRepeat: [u, v] — clone the texture with this repeat (wreck rust).
//   proceduralMap: a canvas texture to use as the map until the manifest
//     texture arrives (crates) — the material is still recorded pending
//     so the real texture upgrades it later.
// A manifest texture object exists immediately but renders black until
// its image arrives, so an unloaded texture counts as absent here.
function makeMat(texName, fallbackColor, opts = {}) {
  let tex = null;
  if (ctxRef && ctxRef.assets && typeof ctxRef.assets.getTexture === 'function') {
    try { tex = ctxRef.assets.getTexture(texName); } catch (e) { tex = null; }
  }
  const texLoaded = !!(tex && tex.image && tex.image.width);
  const { texRepeat, proceduralMap, ...params } = opts;
  if (texLoaded) { params.map = repeatTexture(tex, texRepeat); params.color = 0xffffff; }
  else if (proceduralMap) { params.map = proceduralMap; params.color = 0xffffff; }
  else { params.color = fallbackColor; }
  const mat = trackMat(new THREE.MeshStandardMaterial(params));
  if (!texLoaded && texName) pendingTexMats.push({ mat, texName, texRepeat });
  return mat;
}

// Lazy texture re-apply: structures init() runs before the Textures module
// installs ctx.assets.getTexture, so textured materials start life with a
// flat fallback colour (or a procedural map, e.g. the crates). On each
// update() where getTexture exists, give each pending material its map
// and reset its colour to white per the binding rule — but only once the
// texture's image has actually arrived, or the material would render
// black until the load finishes. Entries whose texture never arrives keep
// their flat / procedural fallback; the retry is abandoned after 15 s.
function applyPendingTextures(dt) {
  if (texturePassDone || pendingTexMats.length === 0) return;
  if (!ctxRef || !ctxRef.assets || typeof ctxRef.assets.getTexture !== 'function') return;
  textureRetryTime += dt || 0;
  for (let i = pendingTexMats.length - 1; i >= 0; i--) {
    const entry = pendingTexMats[i];
    let tex = null;
    try { tex = ctxRef.assets.getTexture(entry.texName); } catch (e) { tex = null; }
    if (tex && tex.image && tex.image.width) {
      entry.mat.map = repeatTexture(tex, entry.texRepeat);
      entry.mat.color.set(0xffffff);
      entry.mat.needsUpdate = true;
      pendingTexMats.splice(i, 1);
    }
  }
  if (pendingTexMats.length === 0) texturePassDone = true;
  else if (textureRetryTime > 15) {
    texturePassDone = true;
    pendingTexMats.length = 0;
  }
}

function addMesh(parent, geo, mat, x, y, z, rx = 0, ry = 0, rz = 0) {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.rotation.set(rx, ry, rz);
  m.castShadow = true;
  m.receiveShadow = true;
  parent.add(m);
  return m;
}

// Flat-topped box helper (used for slabs / platforms, no shadow casting cost worry).
function addSlab(parent, geo, mat, x, y, z, ry = 0) {
  const m = addMesh(parent, geo, mat, x, y, z, 0, ry, 0);
  return m;
}

function registerPoi(x, z, text) {
  pois.push({ x, z, text, fired: false });
}

// Dispose a primitive subtree's geometries/materials and drop them from the
// module tracking sets. Only ever called on primitive builds — GLB clones
// share geometry/material with the loader cache and must NOT be disposed.
function disposeSubtree(root) {
  root.traverse((obj) => {
    if (obj.geometry) {
      geometries.delete(obj.geometry);
      obj.geometry.dispose();
    }
    const mats = Array.isArray(obj.material) ? obj.material : (obj.material ? [obj.material] : []);
    for (const mat of mats) {
      materials.delete(mat);
      if (mat.map) mat.map = null;
      mat.dispose();
    }
  });
}

// ---------------------------------------------------------------------------
// GLTF loading — swap each primitive POI group for its Blender model.
// Runs async after init() so a missing loader / manifest entry / file never
// blocks startup or breaks the game; the primitive build simply stays.
// ---------------------------------------------------------------------------
async function tryLoadOneModel(names) {
  const getModel = ctxRef && ctxRef.assets && ctxRef.assets.getModel;
  if (typeof getModel !== 'function') return null;
  for (const name of names) {
    try {
      const model = await getModel(name);
      if (model) return model;
    } catch (e) {
      // getModel is specified to resolve null, not throw — be safe anyway.
    }
  }
  return null;
}

function placeGltf(poiKey, model) {
  if (!group || !model) return;
  if (gltfActive[poiKey]) return; // already swapped (e.g. duplicate queue entry)
  const anchor = GLTF_ANCHORS[poiKey];
  if (!anchor) return;
  const rotY = poiKey === 'cave'
    ? Math.atan2(0 - CAVE.x, 0 - CAVE.z)
    : anchor.rotY;
  // Iteration 3 §5, cave: NO sink is applied here. The −1.3 m is baked
  // into cave.glb by the Blender builder (single source of truth); a
  // one-line placeGltf sink is the fallback ONLY if that re-export does
  // not land (World Lead confirms). Do not add one unilaterally.
  model.position.set(anchor.x, getH(anchor.x, anchor.z), anchor.z);
  model.rotation.set(0, rotY, 0);
  // Wreck rust repeat (iteration 3 §5): clone each mapped wreck
  // material's texture once per material — the shared loader-cache
  // texture itself is never mutated (same reason as the metalness cap
  // below, which also touches these shared materials).
  const wreckClonedMaps = poiKey === 'wreck' ? new Map() : null; // material -> cloned map
  model.traverse((obj) => {
    if (obj.isMesh) {
      obj.castShadow = true;
      obj.receiveShadow = true;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!mat) continue;
        // Binding colour rule: a mapped material carries colour in the map.
        if (mat.map) mat.color.set(0xffffff);
        // Wreck metalness cap — never reintroduce the black wreck.
        if (poiKey === 'wreck' && typeof mat.metalness === 'number') {
          mat.metalness = Math.min(mat.metalness, WRECK_METALNESS_MAX);
        }
        // Wreck rust stripy: the Blender fuselage cylinders use default
        // UVs (whole texture once around a ~9.4 m circumference), so the
        // rust streaks stretch into wide bands. Same (3,2) repeat as the
        // primitive build, on a clone of the packed map.
        if (wreckClonedMaps && mat.map) {
          if (!wreckClonedMaps.has(mat)) {
            wreckClonedMaps.set(mat, repeatTexture(mat.map, WRECK_RUST_REPEAT));
          }
          mat.map = wreckClonedMaps.get(mat);
        }
      }
    }
  });
  // Remove the primitive build for this POI (smoke is not in it — it stays).
  const prim = poiGroups[poiKey];
  if (prim) {
    if (prim.parent) prim.parent.remove(prim);
    disposeSubtree(prim);
    delete poiGroups[poiKey];
  }
  group.add(model);
  gltfGroups.push(model);
  gltfActive[poiKey] = true;
}

async function tryLoadGltfModels() {
  if (!USE_GLTF) return;
  if (!ctxRef || !ctxRef.assets || typeof ctxRef.assets.getModel !== 'function') return;
  const generation = loadGeneration;
  const keys = Object.keys(MODEL_NAMES);
  const results = await Promise.all(keys.map((k) => tryLoadOneModel(MODEL_NAMES[k])));
  // init()/dispose() may have run while loading — never swap into a dead group.
  if (generation !== loadGeneration || !group) return;
  // Iteration 4 §8.3 (swap queueing, mirroring animals.js): resolved
  // models are QUEUED here and drained in update() after the pause guard
  // — a swap is never applied inside this async continuation, so a swap
  // can never land mid-pause.
  for (let i = 0; i < keys.length; i++) {
    if (results[i]) pendingGlbSwaps.push({ poiKey: keys[i], model: results[i], generation });
  }
}

// Drain queued GLB swaps on the main update path only. Called from
// update() after the pause guard and the dt <= 0 guard, so this point is
// never reached while paused. A failed swap keeps the primitives; a swap
// whose generation no longer matches (re-init raced the load) is dropped
// instead of landing in a superseded scene.
function drainPendingGlbSwaps() {
  while (pendingGlbSwaps.length > 0) {
    const pending = pendingGlbSwaps.shift();
    if (pending.generation !== loadGeneration || !group) continue;
    try {
      placeGltf(pending.poiKey, pending.model);
    } catch (e) {
      console.warn(`[structures] GLB swap failed for ${pending.poiKey}, keeping primitives:`, e);
    }
  }
}

// ---------------------------------------------------------------------------
// Builders — each places its group at (x, getHeight(x, z), z) and returns it.
// ---------------------------------------------------------------------------

function buildPlaneWreck(parent, rng) {
  const root = new THREE.Group(); // wrapper: wreck group + debris group
  parent.add(root);
  const g = new THREE.Group();
  const gy = getH(WRECK.x, WRECK.z);
  g.position.set(WRECK.x, gy, WRECK.z);
  g.rotation.y = -0.55; // wreck heading: nose pointing roughly north-east
  root.add(g);

  // Metalness LOW (iteration 1 fix: rust 0.55->0.15, rustDark 0.5->0.12,
  // darkMetal 0.6->0.2, glass 0.4->0.1). Do not raise these.
  // Iteration 3 §5: texRepeat (3,2) — the default cylinder UV wraps the
  // whole rusted-metal texture once around a ~9.4 m circumference, which
  // stretches the rust streaks into wide vertical bands.
  const rust = makeMat('rusted-metal', 0x8a4a28, { roughness: 0.85, metalness: 0.15, texRepeat: [3, 2] });
  const rustDark = makeMat('rusted-metal', 0x5f3a26, { roughness: 0.9, metalness: 0.12, texRepeat: [3, 2] });
  const darkMetal = new THREE.MeshStandardMaterial({ color: 0x2e2a28, roughness: 0.7, metalness: 0.2 });
  materials.add(darkMetal);
  const glassMat = new THREE.MeshStandardMaterial({ color: 0x1a2f3a, roughness: 0.15, metalness: 0.1 });
  materials.add(glassMat);

  // Broken fuselage: three cylinder sections, progressively tilted / sunk,
  // nose cone crushed into the sand, tail section snapped upward.
  const fuselage = addMesh(g, trackGeo(new THREE.CylinderGeometry(1.5, 1.5, 7, 12)),
    rust, 0, 1.6, 0, Math.PI / 2, 0, 0.06);
  fuselage.scale.set(1, 1, 1);
  // Nose section, tilted down into the sand.
  addMesh(g, trackGeo(new THREE.CylinderGeometry(1.1, 1.5, 3.2, 12)),
    rustDark, 0, 1.15, 4.9, Math.PI / 2, 0, -0.28);
  // Crushed nose cone.
  addMesh(g, trackGeo(new THREE.ConeGeometry(1.1, 2.2, 12)),
    rustDark, 0, 0.55, 7.4, Math.PI / 2 + 0.28, 0, 0);
  // Tail section, snapped up at a broken angle.
  addMesh(g, trackGeo(new THREE.CylinderGeometry(1.5, 0.9, 3.4, 12)),
    rust, 0, 2.3, -4.6, Math.PI / 2, 0, 0.45);
  // Tail cone + vertical stabiliser.
  addMesh(g, trackGeo(new THREE.ConeGeometry(0.9, 1.8, 10)),
    rustDark, 0, 3.15, -6.6, Math.PI / 2 - 0.45, 0, 0);
  const fin = addMesh(g, trackGeo(new THREE.BoxGeometry(0.25, 3.2, 2.4)),
    rust, 0, 4.4, -5.6, 0, 0, 0.5);
  fin.rotation.z = -0.35;
  // Cockpit windows (dark glass band, cracked look via flat dark panels).
  addMesh(g, trackGeo(new THREE.BoxGeometry(2.2, 0.7, 1.4)),
    glassMat, 0, 2.35, 4.2, 0, 0, -0.28);
  // Torn wing: one long flattened box, tilted, half-buried at the tip.
  const wing = addMesh(g, trackGeo(new THREE.BoxGeometry(11, 0.28, 2.6)),
    rust, 0.8, 1.1, 1.2, 0, 0.12, 0.22);
  wing.rotation.x = 0.05;
  // Second wing stub — snapped off short.
  addMesh(g, trackGeo(new THREE.BoxGeometry(2.6, 0.26, 2.2)),
    rustDark, -2.2, 1.0, 0.6, 0, -0.3, -0.5);
  // Exposed engine / spar under the wing root.
  addMesh(g, trackGeo(new THREE.CylinderGeometry(0.55, 0.55, 1.6, 10)),
    darkMetal, 2.6, 0.9, 1.6, Math.PI / 2, 0, 0);

  // Scattered debris: panels, struts and crates around the wreck, each on
  // the terrain at its own position (seeded, deterministic). Kept in its own
  // subgroup (world-aligned, no wreck rotation) so a wreck-GLB swap removes
  // wreck + debris together.
  const debrisGroup = new THREE.Group();
  debrisGroup.position.set(WRECK.x, 0, WRECK.z);
  root.add(debrisGroup);
  const debrisGeos = [
    trackGeo(new THREE.BoxGeometry(1.6, 0.12, 1.1)),
    trackGeo(new THREE.BoxGeometry(0.9, 0.9, 0.9)),
    trackGeo(new THREE.CylinderGeometry(0.35, 0.35, 2.4, 8)),
    trackGeo(new THREE.BoxGeometry(2.2, 0.15, 0.8)),
  ];
  for (let i = 0; i < 12; i++) {
    const a = rng() * Math.PI * 2;
    const r = 4 + rng() * 10;
    const dx = Math.cos(a) * r;
    const dz = Math.sin(a) * r;
    const mat = rng() < 0.6 ? rust : rustDark;
    const geo = debrisGeos[i % debrisGeos.length];
    const piece = new THREE.Mesh(geo, mat);
    piece.position.set(dx, getH(WRECK.x + dx, WRECK.z + dz) + 0.25, dz);
    piece.rotation.set(rng() * 0.6 - 0.3, rng() * Math.PI * 2, rng() * 0.6 - 0.3);
    piece.castShadow = true;
    piece.receiveShadow = true;
    debrisGroup.add(piece);
  }

  // Smoke marker: three translucent puffs rising above the wreck, looped in
  // update(). Sprites (not spheres) with a soft radial-gradient texture, so
  // the column reads as smoke, not hard-edged discs. SpriteMaterial so the
  // smoke reads even in flat light. Added to `parent` (not the wreck group)
  // so smoke survives a GLB swap.
  if (!smokeTex) smokeTex = makeSmokeTexture();
  for (let i = 0; i < 3; i++) {
    const puffMat = trackMat(new THREE.SpriteMaterial({
      map: smokeTex, color: 0x8a8a8a, transparent: true, opacity: 0.32, depthWrite: false,
    }));
    const puff = new THREE.Sprite(puffMat);
    puff.position.set(WRECK.x + 1.5, gy + 5 + i * 2.2, WRECK.z - 2);
    puff.scale.set(SMOKE_BASE, SMOKE_BASE, 1);
    parent.add(puff);
    smokePuffs.push({ mesh: puff, baseY: gy + 5 + i * 2.2, phase: i * 2.2 });
  }

  registerPoi(WRECK.x, WRECK.z, 'Plane wreck — search for supplies');
  return root;
}

function buildLighthouse(parent) {
  const g = new THREE.Group();
  const gy = getH(LIGHTHOUSE.x, LIGHTHOUSE.z);
  g.position.set(LIGHTHOUSE.x, gy, LIGHTHOUSE.z);
  parent.add(g);

  const stone = makeMat('stone-wall', 0x9a938a, { roughness: 0.95, metalness: 0.0 });
  const stoneDark = makeMat('stone-wall', 0x6f6a62, { roughness: 0.95, metalness: 0.0 });
  const black = new THREE.MeshStandardMaterial({ color: 0x0a0a0a, roughness: 1 });
  materials.add(black);

  // Round stone base plinth.
  addMesh(g, trackGeo(new THREE.CylinderGeometry(4.2, 4.8, 1.2, 14)),
    stoneDark, 0, 0.6, 0, 0, 0, 0);
  // Tower: stone cylinder, 14 m tall, slightly tapered.
  addMesh(g, trackGeo(new THREE.CylinderGeometry(2.2, 3.0, 14, 16)),
    stone, 0, 8.2, 0, 0, 0, 0);
  // Broken top: jagged masonry — uneven blocks around the rim so the tower
  // reads as ruined, not cleanly cut. Hollow dark disc caps the ruin.
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * Math.PI * 2;
    const hgt = 0.6 + ((i * 37) % 10) / 10 * 1.1; // deterministic uneven rim
    addMesh(g, trackGeo(new THREE.BoxGeometry(1.1, hgt, 0.9)),
      i % 2 ? stoneDark : stone,
      Math.cos(a) * 2.1, 15.2 + hgt / 2, Math.sin(a) * 2.1, 0, -a, 0);
  }
  const cap = addMesh(g, trackGeo(new THREE.CircleGeometry(2.1, 16)),
    black, 0, 15.15, 0, -Math.PI / 2, 0, 0);
  cap.castShadow = false;
  // Door opening (dark inset panel on the seaward side) + two window slits.
  addMesh(g, trackGeo(new THREE.BoxGeometry(1.4, 2.4, 0.3)),
    black, 0, 2.4, 2.85, 0, 0, 0);
  addMesh(g, trackGeo(new THREE.BoxGeometry(0.5, 1.0, 0.3)),
    black, 0.6, 8.5, 2.75, 0, 0, 0);
  addMesh(g, trackGeo(new THREE.BoxGeometry(0.5, 1.0, 0.3)),
    black, -0.8, 11.5, 2.55, 0, 0, 0);
  // Collapsed rubble ring at the base.
  const rubbleGeo = trackGeo(new THREE.DodecahedronGeometry(0.7));
  for (let i = 0; i < 9; i++) {
    const a = (i / 9) * Math.PI * 2 + 0.3;
    const r = 4.6 + (i % 3) * 0.7;
    addMesh(g, rubbleGeo, i % 2 ? stoneDark : stone,
      Math.cos(a) * r, 0.45, Math.sin(a) * r,
      (i % 4) * 0.4, a, (i % 3) * 0.5);
  }

  registerPoi(LIGHTHOUSE.x, LIGHTHOUSE.z, 'Lighthouse ruin — an old landmark. Nothing left but stone.');
  return g;
}

function buildCave(parent) {
  const g = new THREE.Group();
  const gy = getH(CAVE.x, CAVE.z);
  g.position.set(CAVE.x, gy, CAVE.z);
  // Face the opening toward the island centre.
  g.rotation.y = Math.atan2(0 - CAVE.x, 0 - CAVE.z);
  parent.add(g);

  const rock = makeMat('stone-wall', 0x6b6258, { roughness: 1.0, metalness: 0.0 });
  const rockDark = makeMat('stone-wall', 0x4a443c, { roughness: 1.0, metalness: 0.0 });
  const black = new THREE.MeshStandardMaterial({ color: 0x050505, roughness: 1 });
  materials.add(black);

  // Hillside mound: clustered, squashed spheres forming a rock arch mass.
  const moundGeo = trackGeo(new THREE.SphereGeometry(1, 12, 10));
  const mound = [
    [0, 1.6, -1.2, 4.2, 2.6, 3.4],
    [-3.2, 1.2, -0.6, 3.0, 2.0, 2.8],
    [3.2, 1.2, -0.6, 3.0, 2.0, 2.8],
    [0, 3.4, -1.4, 3.4, 1.8, 2.6],
    [-1.8, 0.8, 1.2, 2.2, 1.4, 1.8],
    [1.8, 0.8, 1.2, 2.2, 1.4, 1.8],
    [0, 0.9, -3.4, 3.6, 2.2, 2.4],
  ];
  for (let i = 0; i < mound.length; i++) {
    const [mx, my, mz, sx, sy, sz] = mound[i];
    const boulder = addMesh(g, moundGeo, i % 2 ? rockDark : rock, mx, my, mz, 0, 0, 0);
    boulder.scale.set(sx, sy, sz);
  }
  // Lintel boulder spanning the opening.
  const lintel = addMesh(g, trackGeo(new THREE.BoxGeometry(4.6, 1.1, 1.6)),
    rockDark, 0, 3.1, 1.0, 0, 0, 0.08);
  lintel.scale.set(1, 1, 1);
  // Dark interior recess: black box sunk into the mound behind the opening.
  addMesh(g, trackGeo(new THREE.BoxGeometry(2.6, 2.6, 3.2)),
    black, 0, 1.3, -0.6, 0, 0, 0).castShadow = false;
  // Opening frame: two jamb boulders flanking the mouth.
  addMesh(g, trackGeo(new THREE.DodecahedronGeometry(0.9)),
    rock, -1.9, 0.8, 1.4, 0.4, 0.8, 0.2);
  addMesh(g, trackGeo(new THREE.DodecahedronGeometry(0.9)),
    rockDark, 1.9, 0.8, 1.4, 0.2, 1.4, 0.6);

  registerPoi(CAVE.x, CAVE.z, 'Cave — shelter from the night, but something may live here');
  return g;
}

function buildCamp(parent, rng) {
  const g = new THREE.Group();
  const gy = getH(CAMP.x, CAMP.z);
  g.position.set(CAMP.x, gy, CAMP.z);
  g.rotation.y = 0.7;
  parent.add(g);

  const canvas = makeMat('canvas', 0x9c8a6a, { roughness: 0.9, metalness: 0.0 });
  const wood = makeMat('wood-planks', 0x7a5a38, { roughness: 0.85, metalness: 0.0 });
  // Iteration 3 §5: 'crate-wood' never existed in the texture manifest,
  // so crates rendered flat brown (0x8a6b42, no map). Reuse 'wood-planks'
  // — one texture, not two — with a procedural plank canvas as the
  // fallback map, so crates are never flat brown again, even before the
  // manifest texture loads. No new manifest entry needed.
  const crateWood = makeMat('wood-planks', 0x8a6b42, {
    roughness: 0.9, metalness: 0.0, proceduralMap: makeProceduralPlankTexture(),
  });
  const stoneMat = makeMat('stone-wall', 0x7d766c, { roughness: 1.0, metalness: 0.0 });
  const thatch = makeMat('thatch', 0xc2a35e, { roughness: 0.95, metalness: 0.0 });
  const black = new THREE.MeshStandardMaterial({ color: 0x0a0a0a, roughness: 1 });
  materials.add(black);

  // Tent: triangular prism (extruded triangle), canvas, ridge along X.
  const tri = new THREE.Shape();
  tri.moveTo(-1.9, 0); tri.lineTo(1.9, 0); tri.lineTo(0, 1.9); tri.closePath();
  const tentGeo = trackGeo(new THREE.ExtrudeGeometry(tri, { depth: 4.0, bevelEnabled: false }));
  tentGeo.translate(0, 0, -2.0);
  addMesh(g, tentGeo, canvas, -2.2, 0, -1.5, 0, 0.35, 0);
  // Tent ridge pole + two guy poles.
  addMesh(g, trackGeo(new THREE.CylinderGeometry(0.07, 0.07, 4.4, 6)),
    wood, -2.2, 1.95, -1.5, Math.PI / 2, 0, 0.35);

  // Thatch lean-to: two angled poles holding a sloped thatch panel — the
  // camp's thatch rewire (ITERATION2 §2: map carries colour, white base).
  const leanX = -4.6, leanZ = 2.4;
  addMesh(g, trackGeo(new THREE.CylinderGeometry(0.07, 0.07, 2.4, 6)),
    wood, leanX - 1.1, 1.0, leanZ, 0, 0, 0.5);
  addMesh(g, trackGeo(new THREE.CylinderGeometry(0.07, 0.07, 2.4, 6)),
    wood, leanX + 1.1, 1.0, leanZ, 0, 0, -0.5);
  addMesh(g, trackGeo(new THREE.BoxGeometry(2.8, 0.12, 2.0)),
    thatch, leanX, 1.9, leanZ, -0.5, 0, 0);

  // Campfire: stone ring, charred centre, crossed logs (unlit).
  const fireX = 1.6, fireZ = 1.2;
  const stoneGeo = trackGeo(new THREE.DodecahedronGeometry(0.28));
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    addMesh(g, stoneGeo, stoneMat,
      fireX + Math.cos(a) * 1.1, 0.22, fireZ + Math.sin(a) * 1.1,
      (i % 3) * 0.5, a, (i % 2) * 0.4);
  }
  const pit = addMesh(g, trackGeo(new THREE.CircleGeometry(1.0, 14)),
    black, fireX, 0.06, fireZ, -Math.PI / 2, 0, 0);
  pit.castShadow = false;
  pit.receiveShadow = true;
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI;
    addMesh(g, trackGeo(new THREE.CylinderGeometry(0.09, 0.09, 1.4, 6)),
      wood, fireX, 0.22, fireZ, Math.PI / 2 - 0.35, a, 0);
  }

  // Crates: stacked boxes, slightly rotated, each on the terrain.
  const cratePositions = [
    [3.4, 0.55, -2.6, 0.4], [4.5, 0.5, -1.4, -0.2], [3.9, 1.5, -2.0, 0.9],
    [-0.4, 0.45, 3.4, 0.15], [0.7, 0.4, 3.9, -0.5],
  ];
  for (let i = 0; i < cratePositions.length; i++) {
    const [cx, cy, cz, ry] = cratePositions[i];
    const s = i === 2 ? 0.8 : 1.0; // top crate is smaller
    addMesh(g, trackGeo(new THREE.BoxGeometry(1.1 * s, 1.1 * s, 1.1 * s)),
      crateWood, cx, cy, cz, 0, ry, 0);
  }
  // A spare bedroll / log seat by the fire.
  addMesh(g, trackGeo(new THREE.CylinderGeometry(0.28, 0.28, 1.8, 8)),
    wood, 3.6, 0.28, 2.2, 0, 0, Math.PI / 2 - 0.1);

  // Keep rng referenced for future scatter (deterministic placement above).
  void rng;

  registerPoi(CAMP.x, CAMP.z, 'Abandoned camp — someone was here. Search the crates.');
  return g;
}

function buildSignalHill(parent) {
  // Highest point: coarse 25 m scan over the island (one-off, ~1.5k samples).
  let bestX = 0, bestZ = 0, bestH = -Infinity;
  for (let x = -475; x <= 475; x += 25) {
    for (let z = -475; z <= 475; z += 25) {
      const h = getH(x, z);
      if (h > bestH) { bestH = h; bestX = x; bestZ = z; }
    }
  }
  const g = new THREE.Group();
  g.position.set(bestX, bestH, bestZ);
  parent.add(g);

  const stone = makeMat('stone-wall', 0x8f8880, { roughness: 0.95, metalness: 0.0 });
  const stoneDark = makeMat('stone-wall', 0x6f6a62, { roughness: 0.95, metalness: 0.0 });
  const wood = makeMat('wood-planks', 0x7a5a38, { roughness: 0.85, metalness: 0.0 });
  const black = new THREE.MeshStandardMaterial({ color: 0x0a0a0a, roughness: 1 });
  materials.add(black);

  // Flat stone platform, 12 x 12 m, sunk slightly into the summit.
  addSlab(g, trackGeo(new THREE.BoxGeometry(12, 0.8, 12)), stone, 0, 0.1, 0);
  addSlab(g, trackGeo(new THREE.BoxGeometry(12.8, 0.4, 12.8)), stoneDark, 0, -0.15, 0);
  // Low stone border on three sides (open toward the view / approach).
  addSlab(g, trackGeo(new THREE.BoxGeometry(12, 0.7, 0.7)), stoneDark, 0, 0.85, -5.6);
  addSlab(g, trackGeo(new THREE.BoxGeometry(0.7, 0.7, 12), ), stoneDark, -5.6, 0.85, 0);
  addSlab(g, trackGeo(new THREE.BoxGeometry(0.7, 0.7, 12)), stoneDark, 5.6, 0.85, 0);
  // Four wooden corner posts (signal-frame uprights).
  const postGeo = trackGeo(new THREE.CylinderGeometry(0.14, 0.18, 3.4, 8));
  for (const [px, pz] of [[-5, -5], [5, -5], [-5, 5], [5, 5]]) {
    addMesh(g, postGeo, wood, px, 2.2, pz, 0, 0, 0);
  }
  // Crossbeam across the back posts.
  addMesh(g, trackGeo(new THREE.CylinderGeometry(0.12, 0.12, 10.6, 8)),
    wood, 0, 3.7, -5, 0, 0, Math.PI / 2);

  // Signal-fire pit in the centre: stone ring, log teepee (unlit — the
  // Survival / Inventory systems own lighting it; flags.signalLit in state).
  const pitX = 0, pitZ = 0;
  const pitStoneGeo = trackGeo(new THREE.DodecahedronGeometry(0.35));
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    addMesh(g, pitStoneGeo, stoneDark,
      pitX + Math.cos(a) * 1.9, 0.75, pitZ + Math.sin(a) * 1.9,
      (i % 3) * 0.5, a, (i % 2) * 0.4);
  }
  const pit = addMesh(g, trackGeo(new THREE.CircleGeometry(1.7, 16)),
    black, pitX, 0.52, pitZ, -Math.PI / 2, 0, 0);
  pit.castShadow = false;
  const logGeo = trackGeo(new THREE.CylinderGeometry(0.11, 0.13, 2.4, 6));
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2;
    const log = addMesh(g, logGeo, wood,
      pitX + Math.cos(a) * 0.55, 1.3, pitZ + Math.sin(a) * 0.55,
      0, 0, 0);
    log.rotation.set(Math.sin(a) * 0.6, 0, Math.cos(a) * 0.6);
  }

  registerPoi(bestX, bestZ, 'Signal Hill — build a signal fire here');
  return { x: bestX, z: bestZ, h: bestH };
}

// ---------------------------------------------------------------------------
// Module interface (CONTRACTS section 2)
// ---------------------------------------------------------------------------
export function init(ctx) {
  if (group) dispose();
  ctxRef = ctx || null;
  if (ctxRef && ctxRef.assets && typeof ctxRef.assets.getHeight === 'function') {
    getH = ctxRef.assets.getHeight;
  } else {
    getH = terrainGetHeight;
  }
  group = new THREE.Group();
  group.name = 'structures';
  const rng = mulberry32(1337);
  texturePassDone = false;
  textureRetryTime = 0;
  pendingTexMats.length = 0;
  for (const k of Object.keys(gltfActive)) delete gltfActive[k];

  // Primitive builds first — the working game, always present.
  poiGroups.wreck = buildPlaneWreck(group, rng);
  poiGroups.lighthouse = buildLighthouse(group);
  poiGroups.cave = buildCave(group);
  poiGroups.camp = buildCamp(group, rng);
  const hill = buildSignalHill(group);

  if (ctxRef && ctxRef.scene) ctxRef.scene.add(group);
  // GLB swap-in runs async and never blocks startup; missing loader / GLB
  // just leaves the primitives in place.
  loadGeneration++;
  void tryLoadGltfModels();
  return hill; // informational only; state is not extended (no new fields)
}

export function update(dt, ctx) {
  if (!group) return;
  const c = ctx || ctxRef;
  // Pause guard (ITERATION4 §8.3, mirroring animals.js): main.js passes
  // dt = 0 when state.paused, and this explicit check is belt-and-braces
  // — even a non-zero dt from any other caller must not land a GLB swap
  // (or fire a POI objective) while paused. Checked before the dt guard
  // so a paused frame never drains the queue even if dt > 0 were passed in.
  if (c && c.state && c.state.paused) return;
  dt = typeof dt === 'number' ? dt : 0;
  if (dt <= 0) return;
  // Drain queued GLB swaps on the main update path (pause-safe: this
  // point is never reached while paused). A failed swap keeps primitives.
  drainPendingGlbSwaps();
  // Lazy texture re-apply (see applyPendingTextures): retries until every
  // pending material has its map, or 15 s elapse (then the flat /
  // procedural fallback stays).
  applyPendingTextures(dt);
  // Smoke: slow rise + loop, no allocation (reuses stored puff refs).
  if (smokePuffs.length > 0 && dt > 0) {
    smokeTime += dt;
    for (let i = 0; i < smokePuffs.length; i++) {
      const p = smokePuffs[i];
      const t = (p.phase + smokeTime * 0.45) % 6.6;
      p.mesh.position.y = p.baseY + t;
      const s = SMOKE_BASE * (1 + t * 0.35);
      p.mesh.scale.set(s, s, 1);
      p.mesh.material.opacity = 0.34 * (1 - t / 6.6) + 0.02;
    }
  }
  // Objective triggers: one cheap distance check per POI per frame, reused
  // locals only. Each POI fires its 'objective' event exactly once.
  if (!c || !c.state || !c.state.player || !c.state.player.pos || !c.bus) return;
  const px = c.state.player.pos.x;
  const pz = c.state.player.pos.z;
  for (let i = 0; i < pois.length; i++) {
    const poi = pois[i];
    if (poi.fired) continue;
    const dx = px - poi.x;
    const dz = pz - poi.z;
    if (dx * dx + dz * dz < POI_RADIUS_SQ) {
      poi.fired = true;
      c.bus.emit('objective', { text: poi.text });
    }
  }
}

export function dispose() {
  loadGeneration++; // invalidate any in-flight GLB loads
  if (group && group.parent) group.parent.remove(group);
  group = null;
  smokePuffs.length = 0;
  pois.length = 0;
  pendingTexMats.length = 0;
  texturePassDone = false;
  textureRetryTime = 0;
  if (crateProceduralTex) { crateProceduralTex.dispose(); crateProceduralTex = null; }
  if (smokeTex) { smokeTex.dispose(); smokeTex = null; }
  for (const k of Object.keys(poiGroups)) delete poiGroups[k];
  // GLB groups are loader-cache clones: remove only, never dispose their
  // shared geometry/material.
  gltfGroups.length = 0;
  pendingGlbSwaps.length = 0;
  for (const k of Object.keys(gltfActive)) delete gltfActive[k];
  smokeTime = 0;
  for (const geo of geometries) geo.dispose();
  geometries.clear();
  for (const mat of materials) mat.dispose();
  materials.clear();
  ctxRef = null;
  getH = terrainGetHeight;
}
