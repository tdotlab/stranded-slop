// Vegetation — instanced trees, palms, bushes, grass and rocks.
// Owned by the Vegetation builder (docs/OWNERS.md). Procedural Three.js
// geometry, plus optional GLB hero models (see below). All placement uses
// the seeded RNG (seed 1337) and terrain.getHeight — never a hard-coded
// ground Y.
//
// Iteration 2 — textures + GLB models (docs/ITERATION2.md §2–§3):
// * Colour rule (binding): when a texture map is applied, exactly one
//   factor carries colour — the map. material.color is white (0xffffff)
//   and instanceColor is near-white jitter ONLY (0.85–1.0 per channel,
//   never a saturated hue). Iteration 1's bug was material.color ×
//   instanceColor × map all green → near-black. The flat-colour look is
//   the fallback until each map loads; when a map lands, that material's
//   instance colours are rewritten to near-white (applyMapToMaterial).
// * GLB hero models: tree/rock GLBs (assets/models/*.glb, built by the
//   Blender-models builder) are consumed via ctx.assets.getModel(name)
//   and instanced from merged GLTF geometry — one InstancedMesh per
//   model, no net draw-call increase (the primitive mesh it replaces is
//   hidden). No GLB exists yet and the loader is not wired in this
//   branch, so the primitive builders below are the live path; the GLB
//   upgrade is attempted once, asynchronously, after init, and any
//   failure leaves the primitives in place.
//
// Draw calls: 8 primitive InstancedMeshes (trunk, pine canopy, broadleaf
// canopy, palm trunk, palm canopy, bush, grass, rock). Fully swapped to
// GLB: 6 (pine, broadleaf, palm, rock, bush, grass).
//
// Iteration 3 — loose-stone nodes (docs/ITERATION3.md §2, binding):
// mineable rocks near spawn, placed as ROCK instances in the shared rock
// InstancedMesh — zero net draw calls on any quality. Exposed via
// `stoneNodes` / `nearestStoneNode(x, z, maxDist=4)` /
// `removeStoneNodeAt(x, z, maxDist=3)`, mirroring the tree API. This
// module never emits 'gather' for stone; Inventory owns the gather rule
// and consumes via these exports (one E press = exactly one gather).
//
// Iteration 3 — distant trees (docs/ITERATION3.md §5, stretch): the leaf
// map is dark (avg RGB 52,78,33; 27% of pixels luminance < 40) and with
// anisotropy 1 the GPU picks an over-coarse mip at grazing angles, so
// distant canopies average darker. Textures are applied through
// anisoTexture(), which clones the shared texture with anisotropy
// raised (mirroring terrain.js) — a sampler hint only, it cannot darken.
// No LOD system: a 6–8 m tree at 80 m is ~40–50 px tall at 720p and
// reads as a block regardless of shading (see report).
//
// Harvest hook (Systems owns the harvest system): this module only exposes
// placement data — `treePositions` (module-level export), `nearestTree(x, z)`
// and `removeTreeAt(x, z)` which hides a chopped tree by zero-scaling its
// instances, plus the stone-node equivalents above. It does NOT emit
// 'gather' itself; the caller emits it.

import * as THREE from 'three';
import { mulberry32, WORLD_SEED } from '../core/seed.js';
import { smoothNoise } from '../core/utils.js';
import { getHeight as terrainGetHeight } from './terrain.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// ---------------------------------------------------------------------------
// Binding colour rule (docs/ITERATION2.md §2)
// ---------------------------------------------------------------------------
// Near-white instance-colour jitter range. A value below 0.85 or a
// saturated hue here would reintroduce the iteration-1 near-black bug
// once a map is applied (material.color × instanceColor × map).
const NEAR_WHITE_MIN = 0.85;
const NEAR_WHITE_MAX = 1.0;

// Texture names that exist in assets/textures/manifest.json (v1) and are
// rewired onto vegetation materials. 'palm-leaf' was pruned from the
// manifest, so palm canopies stay flat-coloured (no map ⇒ the material
// colour may carry the colour).
const TEXTURED_NAMES = new Set(['bark', 'leaves', 'rock']);

// ---------------------------------------------------------------------------
// Iteration 5 §4 — canopy light floor (docs/ITERATION5.md §4, CONTRACTS §5
// amendment). Downward-facing canopy faces get no sun (MeshLambertMaterial,
// FrontSide) and only the dim hemisphere ground light, so undersides
// render ~5/255 (Phase-0 tight sample of shot 115: mean RGB (4,7,2)).
// A flat emissive floor on the leaf materials lifts them to ~30–35/255
// at noon (measured 20.7 with the first value #16280e — the renderer's
// ACES filmic tone mapping compresses the dark end, so the floor had to
// be roughly doubled from the naive sRGB prediction) without touching
// material.color (stays white), instanceColor (near-white jitter only)
// or any other material — contained, vegetation-only. It is a floor,
// not a glow: the value is dark leaf green (#1e3a16, linear luminance
// ~0.034; the shaded underside stays ~4× darker than sunlit leaf
// tops in the same frame), and update() scales emissiveIntensity by
// the daylight factor, so it vanishes at night. It is deliberately not
// weather-scaled (see leafFloorFactor): the §4 gate has to hold at noon
// in whatever weather the seeded cycle delivers. DoubleSide alone does
// NOT fix this — three.js flips normals for backfaces only, and these are
// front faces pointing down.
// ---------------------------------------------------------------------------
const LEAF_EMISSIVE_HEX = 0x1e3a16;
// Leaf materials carrying the floor (primitives + GLB 'leaves' parts).
// Bark / trunk / rock materials are never in this list.
const leafMaterials = [];

// ---------------------------------------------------------------------------
// GLB hero models (docs/ITERATION2.md §3)
// ---------------------------------------------------------------------------
// Loader contract (Rocky's src/core/modelLoader.js):
// ctx.assets.getModel(name) returns a Promise resolving to a THREE.Group
// clone of assets/models/<name>.glb, or null when the manifest entry /
// file is missing. The loader is NOT present in this branch yet and no
// GLB exists yet — see tryUpgradeToModels.
const USE_GLB_MODELS = true; // false = primitives only, no GLB attempt
const GLB_TREE_MODELS = { pine: 'tree-pine', broadleaf: 'tree-broadleaf', palm: 'tree-palm' };
const GLB_ROCK_MODELS = ['rock-1', 'rock-2', 'rock-3', 'rock']; // first available wins

// ---------------------------------------------------------------------------
// Placement data exposed for Systems (harvest / collision).
// { x, y, z, type: 'pine' | 'broadleaf' | 'palm', radius }
// `y` is ground height at placement time. Entries are removed by removeTreeAt.
// ---------------------------------------------------------------------------
export const treePositions = [];

// ---------------------------------------------------------------------------
// Loose-stone nodes (iteration 3 §2). Placement data exposed for Systems
// (Inventory's gather rule). { x, y, z, radius } — `y` is ground height
// at placement time. Entries are removed by removeStoneNodeAt. Nodes are
// rock instances in the shared rock InstancedMesh (see init); the
// internal records below carry the mesh slots needed to hide one.
// ---------------------------------------------------------------------------
export const stoneNodes = [];

// Internal per-node records. `rockIndex` is the slot in the primitive
// rock InstancedMesh; `placementIndex` is the index into rockPlacements,
// which is also the slot in the GLB rock InstancedMesh after a swap.
const stoneNodeRecs = [];

// Internal per-tree records (instance slots, for removal). Not exported
// as state — Systems should use treePositions / nearestTree / removeTreeAt.
// `rotY` / `height` / `tiltX` / `tiltZ` are the placement transform of the
// whole tree, kept so a GLB swap can reuse the exact same placement.
// `glbMesh` / `glbIndex` are set only when the tree was swapped to a GLB.
const trees = [];

let sceneRef = null;
let ctxRef = null;
let meshes = [];      // all InstancedMeshes created here (for dispose)
let materials = [];   // all materials created here (for dispose)
let geometries = [];  // all geometries created here (for dispose)
let texturesApplied = false;
let textureRetryTime = 0;

// Primitive meshes, by role (for the GLB swap to hide). Set in init().
let primMeshes = {};
// Tree types fully swapped to GLB ('pine' | 'broadleaf' | 'palm').
const swappedTypes = new Set();
let rockSwapped = false;
// Per-rock placements ({ x, y, z, rotY, tiltX, tiltZ, sx, sy, sz }) so a
// GLB rock can reuse the exact same placements. `y` is ground height.
// Loose-stone nodes (iteration 3 §2) are flagged here with
// `stoneNode: true` and `removed: false`; removeStoneNodeAt flips
// `removed` so a GLB swap landing afterwards does not resurrect a
// gathered node.
const rockPlacements = [];
let glbAttempted = false;
let initGeneration = 0; // guards the async GLB upgrade against re-init
// Resolved GLB groups waiting to be swapped in on the next update() —
// swaps land on the main update path only, never mid-pause (update()
// early-returns while paused) and never inside a promise continuation.
// Mirrors animals.js pendingGlbSwaps (ITERATION4 §8.3): this is the real
// fix for the iteration-3 try_pause false positive (394 px changed,
// fraction 0.000428 over the 0.0002 tolerance — tree/rock swaps landing
// mid-pause). A queued swap carries the init generation it resolved
// under, so a stale swap from a superseded init is dropped at drain.
const pendingGlbSwaps = []; // { kind: 'tree' | 'rock', type?, group, generation }
// InstancedMeshes from the rock GLB swap (for stone-node removal); the
// meshes themselves are owned by `meshes` (dispose removes them).
let glbRockMeshes = [];

// Reused temp objects — no per-frame allocation in update().
const dummy = new THREE.Object3D();
const tmpColor = new THREE.Color();
const ZERO_SCALE = new THREE.Matrix4().makeScale(0, 0, 0);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function makeRng() {
  return mulberry32(WORLD_SEED + 101);
}

function getHeightFn(ctx) {
  if (ctx && ctx.assets && typeof ctx.assets.getHeight === 'function') {
    return ctx.assets.getHeight;
  }
  return terrainGetHeight;
}

function qualityCounts(ctx) {
  const q = ctx && ctx.state && ctx.state.settings
    ? ctx.state.settings.quality : 'high';
  if (q === 'low') {
    return { pine: 90, broadleaf: 80, palm: 30, bush: 120, grass: 1000, rock: 90 };
  }
  if (q === 'medium') {
    return { pine: 140, broadleaf: 130, palm: 50, bush: 200, grass: 2000, rock: 140 };
  }
  return { pine: 190, broadleaf: 180, palm: 70, bush: 280, grass: 3200, rock: 200 };
}

// Forest clustering noise: 0..1, dense forest where it is high.
function forestNoise(x, z) {
  return smoothNoise(x * 0.01 + 7, z * 0.01 + 3);
}

function meadowNoise(x, z) {
  return smoothNoise(x * 0.015 + 31, z * 0.015 + 17);
}

// Crossed-plane grass tuft: 3 vertical quads rotated 60 degrees apart,
// merged into one non-indexed geometry. Origin at the base.
function makeGrassGeometry() {
  const positions = [];
  const normals = [];
  const uvs = [];
  const w = 0.55;
  const h = 0.7;
  for (let i = 0; i < 3; i++) {
    const plane = new THREE.PlaneGeometry(w, h);
    plane.translate(0, h / 2, 0);
    plane.rotateY((i * Math.PI) / 3);
    const nonIndexed = plane.toNonIndexed();
    positions.push(...nonIndexed.attributes.position.array);
    normals.push(...nonIndexed.attributes.normal.array);
    uvs.push(...nonIndexed.attributes.uv.array);
    plane.dispose();
    nonIndexed.dispose();
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  return geo;
}

function makeMaterial(opts, texName, ctx) {
  // Binding colour rule (ITERATION2.md §2): a material that will carry a
  // texture map starts WHITE — the map carries the colour. Its instance
  // colours start as the flat fallback hues (so the game reads correctly
  // before the map loads) and are rewritten to near-white the moment the
  // map lands (applyMapToMaterial). A material with no map keeps its flat
  // colour: with no map, material.color is the only colour carrier.
  const textured = TEXTURED_NAMES.has(texName);
  const mat = textured
    ? new THREE.MeshLambertMaterial({ ...opts, color: 0xffffff, map: null })
    : new THREE.MeshLambertMaterial({ ...opts, map: null });
  mat.userData.texName = textured ? texName : null;
  mat.userData.flatHex = opts.color;
  mat.userData.textured = false;
  mat.userData.meshes = [];
  // Iteration 5 §4: a material created with an emissive option is a leaf
  // material and carries the canopy light floor (see LEAF_EMISSIVE_HEX).
  if (opts.emissive !== undefined) leafMaterials.push(mat);
  materials.push(mat);
  return mat;
}

function makeInstancedMesh(geo, mat, count, castShadow) {
  const mesh = new THREE.InstancedMesh(geo, mat, count);
  mesh.castShadow = castShadow;
  mesh.receiveShadow = false;
  // Instances are scattered over the whole island; the auto-computed
  // bounding sphere would be wrong / culling would pop whole forests.
  mesh.frustumCulled = false;
  mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  mesh.userData.meshIndex = meshes.length;
  if (mat && mat.userData.meshes) mat.userData.meshes.push(mesh);
  geometries.push(geo);
  meshes.push(mesh);
  sceneRef.add(mesh);
  return mesh;
}

function setInstance(mesh, index, x, y, z, rotY, tiltX, tiltZ, sx, sy, sz) {
  dummy.position.set(x, y, z);
  dummy.rotation.set(tiltX, rotY, tiltZ);
  dummy.scale.set(sx, sy, sz);
  dummy.updateMatrix();
  mesh.setMatrixAt(index, dummy.matrix);
}

function setColor(mesh, index, hex, rng, jitter) {
  tmpColor.setHex(hex);
  const j = 1 + (rng() * 2 - 1) * jitter;
  tmpColor.multiplyScalar(j);
  mesh.setColorAt(index, tmpColor);
}

// Near-white instance colour, per the binding rule: every channel in
// [0.85, 1.0]. Never a saturated hue — with a map applied, a saturated
// instance colour would multiply the map dark again.
function setNearWhite(mesh, index, rng) {
  tmpColor.setRGB(
    NEAR_WHITE_MIN + rng() * (NEAR_WHITE_MAX - NEAR_WHITE_MIN),
    NEAR_WHITE_MIN + rng() * (NEAR_WHITE_MAX - NEAR_WHITE_MIN),
    NEAR_WHITE_MIN + rng() * (NEAR_WHITE_MAX - NEAR_WHITE_MIN),
  );
  mesh.setColorAt(index, tmpColor);
}

// Anisotropic-clone cache (iteration 3 §5 distant-tree investigation).
const anisoClones = new Map();

// At 50–100 m a leaf map minifies through coarse mip levels; with
// anisotropy 1 the GPU picks an over-coarse mip at grazing angles and
// the already-dark leaf map averages darker still. Return a clone of the
// texture with anisotropy raised (mirroring terrain.js, which does the
// same for the ground textures) — never mutate the shared cache entry,
// and never the texture's repeat/offset. The clone shares the image, so
// it is cheap; one clone per source texture, shared by every material
// that uses it. A sampler hint only: it sharpens distant sampling, it
// cannot darken, and it does nothing about the size half of the problem
// (a 6–8 m tree at 80 m is ~40–50 px tall at 720p).
function anisoTexture(tex) {
  if (!tex) return tex;
  const maxAniso = ctxRef && ctxRef.renderer && ctxRef.renderer.capabilities
    && typeof ctxRef.renderer.capabilities.getMaxAnisotropy === 'function'
    ? ctxRef.renderer.capabilities.getMaxAnisotropy() : 1;
  if (maxAniso <= 1) return tex;
  if (!anisoClones.has(tex)) {
    const t = tex.clone();
    t.anisotropy = Math.min(8, maxAniso);
    t.needsUpdate = true;
    anisoClones.set(tex, t);
  }
  return anisoClones.get(tex);
}

// A texture map has loaded for this material: attach it, force the base
// colour white (the map carries the colour now), and rewrite every
// instance colour on every mesh using this material to near-white jitter.
// The rewrite uses a deterministic per-mesh seed so it is stable across
// loads. Berry-bush note: bushes share the leaves material, so the
// reddish berry tint exists only in the flat fallback; under the texture
// all bushes read from the leaves map, per the rule.
function applyMapToMaterial(mat, tex) {
  mat.map = anisoTexture(tex);
  mat.color.setHex(0xffffff);
  mat.needsUpdate = true;
  mat.userData.textured = true;
  for (const mesh of mat.userData.meshes) {
    const rng = mulberry32(WORLD_SEED + 5000 + mesh.userData.meshIndex * 101);
    for (let i = 0; i < mesh.count; i++) setNearWhite(mesh, i, rng);
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }
}

// Iteration 5 §4 — daylight factor for the leaf emissive floor. Mirrors
// lighting.js's day arc 06:00–19:00 (sin curve, 1 at noon, 0 at the
// horizons), 0 at night, so the floor tracks the sun and never glows
// after dark. Deliberately NOT scaled by weather: the seeded cycle puts
// Day-1 12:00 in rain (clear 09:00–10:32, overcast to 11:22, rain to
// 12:12), and the §4 gate (≥ 25/255 at noon) has to hold in whatever
// weather noon lands in. The floor is small enough that it stays a
// floor in bad weather too — measured: at rain noon the underside went
// 3.0 → 18.3 with the first floor value (#16280e), against sunlit leaf
// tops ~90/255 in the same frame, i.e. still clearly the shaded side,
// never the brightest thing in the frame. Pure scalar arithmetic — no
// allocation.
function leafFloorFactor(c) {
  const st = c && c.state ? c.state : null;
  if (!st || !st.time) return 1;
  const hour = st.time.hour;
  if (hour >= 6 && hour < 19) {
    return Math.sin((Math.PI * (hour - 6)) / 13);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// GLB model consumption (ITERATION2.md §3)
// ---------------------------------------------------------------------------
// Merge a loaded GLB group into ONE BufferGeometry PER MATERIAL, with
// each part's world transform baked in, so each feeds one InstancedMesh
// (one draw call per material). Grouping by material is required:
// trees have two materials (bark + leaves, different maps) and a single
// merged geometry would keep only the first map and lose the distinction.
// Only position/normal/uv are kept — mixed extra attributes would make
// the merge fail. All geometries are re-centred (x/z) and re-based
// (min y = 0) by the SAME overall offset, so instance placement is
// "position = ground point" for every material mesh, like the primitives.
// Returns [{ geometry, map }] (map may be null for an untextured part).
function extractMergedGeometries(group) {
  group.updateMatrixWorld(true);
  const byMaterial = new Map(); // material object -> { parts, map }
  group.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry) return;
    const mat = obj.material || null;
    let entry = byMaterial.get(mat);
    if (!entry) {
      entry = { parts: [], map: mat && mat.map ? mat.map : null };
      byMaterial.set(mat, entry);
    }
    const g = obj.geometry.clone();
    g.applyMatrix4(obj.matrixWorld);
    for (const name of Object.keys(g.attributes)) {
      if (name !== 'position' && name !== 'normal' && name !== 'uv') g.deleteAttribute(name);
    }
    if (!g.attributes.normal) g.computeVertexNormals();
    if (!g.attributes.uv) {
      const n = g.attributes.position.count;
      g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
    }
    const final = g.index ? g.toNonIndexed() : g;
    if (final !== g) g.dispose();
    entry.parts.push(final);
  });
  if (byMaterial.size === 0) throw new Error('GLB group contains no mesh geometry');
  const out = [];
  for (const [mat, entry] of byMaterial.entries()) {
    const merged = mergeGeometries(entry.parts, false);
    for (const g of entry.parts) g.dispose();
    if (!merged) throw new Error('mergeGeometries failed (incompatible GLB part attributes)');
    merged.computeBoundingBox();
    // Iteration 5 §4: keep the source material name so the GLB path can
    // tell leaf parts ('leaves') from bark/rock — only leaf parts carry
    // the canopy emissive floor (see makeGlbInstancedMeshes).
    out.push({ geometry: merged, map: entry.map, matName: mat ? mat.name : null });
  }
  // One shared re-centre/re-base from the union of all material geometries.
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxZ = Infinity, minZ = Infinity, maxZv = -Infinity;
  for (const { geometry } of out) {
    const bb = geometry.boundingBox;
    minX = Math.min(minX, bb.min.x); maxX = Math.max(maxX, bb.max.x);
    minY = Math.min(minY, bb.min.y);
    minZ = Math.min(minZ, bb.min.z); maxZv = Math.max(maxZv, bb.max.z);
  }
  const cx = (minX + maxX) / 2;
  const cz = (minZ + maxZv) / 2;
  for (const { geometry } of out) {
    geometry.translate(-cx, -minY, -cz);
    geometry.computeBoundingBox();
  }
  return out;
}

// InstancedMeshes for a loaded GLB group — one per material (see above).
// Each material is white with the GLB's own base-colour map if it has one
// (Blender authors models with a white base colour, same rule as §2);
// otherwise plain white. Returns the array of meshes; callers set the
// same instance matrices on every mesh in the array. Near-white instance
// colours are applied by applyMapToMaterial / the texture poll in
// update(), which iterate mat.userData.meshes.
function makeGlbInstancedMeshes(name, group, count) {
  const parts = extractMergedGeometries(group);
  const made = [];
  for (const { geometry, map, matName } of parts) {
    // Iteration 5 §4: GLB leaf parts (material named 'leaves' in the
    // shipped tree GLBs — verified in the files, bark/leaves/rock) carry
    // the same canopy emissive floor as the primitive leaf materials;
    // bark and rock parts do not.
    const isLeaf = typeof matName === 'string' && matName.toLowerCase() === 'leaves';
    const matOpts = { color: 0xffffff, map: anisoTexture(map) };
    if (isLeaf) matOpts.emissive = LEAF_EMISSIVE_HEX;
    const mat = new THREE.MeshLambertMaterial(matOpts);
    if (isLeaf) leafMaterials.push(mat);
    mat.userData.texName = null;
    mat.userData.meshes = [];
    materials.push(mat);
    const mesh = new THREE.InstancedMesh(geometry, mat, count);
    mesh.castShadow = true;
    mesh.receiveShadow = false;
    mesh.frustumCulled = false;
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    mesh.userData.meshIndex = meshes.length;
    mesh.userData.glbName = name;
    mat.userData.meshes.push(mesh);
    geometries.push(geometry);
    meshes.push(mesh);
    sceneRef.add(mesh);
    made.push(mesh);
  }
  return made;
}

// Swap one tree type's primitive instances for a single GLB InstancedMesh
// reusing the exact same placements. The primitive instances are
// zero-scaled and their meshes hidden (a hidden mesh costs no draw call),
// so the swap never adds net draw calls: pine hides pineMesh, broadleaf
// hides broadMesh, palm hides both palm meshes, and the shared trunk
// mesh hides only once both pine and broadleaf have swapped.
function swapTreesToGlb(type, group) {
  if (swappedTypes.has(type)) return; // already swapped (e.g. duplicate queue entry)
  const records = trees.filter((t) => t.type === type);
  if (records.length === 0) return;
  const glbMeshes = makeGlbInstancedMeshes(GLB_TREE_MODELS[type], group, records.length);
  // Union bounding box across the per-material meshes (same re-centre).
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const m of glbMeshes) {
    const bb = m.geometry.boundingBox;
    minX = Math.min(minX, bb.min.x); maxX = Math.max(maxX, bb.max.x);
    minY = Math.min(minY, bb.min.y); maxY = Math.max(maxY, bb.max.y);
    minZ = Math.min(minZ, bb.min.z); maxZ = Math.max(maxZ, bb.max.z);
  }
  const w = Math.max(maxX - minX, 0.001);
  const h = Math.max(maxY - minY, 0.001);
  const d = Math.max(maxZ - minZ, 0.001);
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    // Desired world footprint: canopy diameter across, intended height up.
    const sx = (2 * rec.radius) / w;
    const sy = rec.height / h;
    const sz = (2 * rec.radius) / d;
    for (const mesh of glbMeshes) setInstance(mesh, i, rec.x, rec.y, rec.z, rec.rotY, rec.tiltX || 0, rec.tiltZ || 0, sx, sy, sz);
    rec.glbMesh = glbMeshes[0];
    rec.glbMeshes = glbMeshes;
    rec.glbIndex = i;
    // Hide the primitive instances (zero-scale, as removeTreeAt does).
    const trunkMesh = rec.trunkMesh || primMeshes.trunk;
    if (trunkMesh) trunkMesh.setMatrixAt(rec.trunkIndex, ZERO_SCALE);
    if (rec.canopyMesh) rec.canopyMesh.setMatrixAt(rec.canopyIndex, ZERO_SCALE);
  }
  for (const mesh of glbMeshes) mesh.instanceMatrix.needsUpdate = true;
  for (const m of [primMeshes.trunk, primMeshes.pine, primMeshes.broad, primMeshes.palmTrunk, primMeshes.palm]) {
    if (m) m.instanceMatrix.needsUpdate = true;
  }
  swappedTypes.add(type);
  if (type === 'pine' && primMeshes.pine) primMeshes.pine.visible = false;
  if (type === 'broadleaf' && primMeshes.broad) primMeshes.broad.visible = false;
  if (type === 'palm') {
    if (primMeshes.palmTrunk) primMeshes.palmTrunk.visible = false;
    if (primMeshes.palm) primMeshes.palm.visible = false;
  }
  if (swappedTypes.has('pine') && swappedTypes.has('broadleaf') && primMeshes.trunk) {
    primMeshes.trunk.visible = false;
  }
}

// Swap rocks for a single GLB InstancedMesh (first available rock variant
// only — one mesh, so no net draw call is added). Reuses the exact same
// placements; the primitive rock mesh is hidden. Loose-stone nodes are
// rock placements too, so they swap along; a node gathered before the
// swap lands (placement.removed) is zero-scaled, not resurrected.
function swapRocksToGlb(group) {
  if (rockPlacements.length === 0 || rockSwapped) return;
  const glbMeshes = makeGlbInstancedMeshes('rock', group, rockPlacements.length);
  glbRockMeshes = glbMeshes;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const m of glbMeshes) {
    const bb = m.geometry.boundingBox;
    minX = Math.min(minX, bb.min.x); maxX = Math.max(maxX, bb.max.x);
    minY = Math.min(minY, bb.min.y); maxY = Math.max(maxY, bb.max.y);
    minZ = Math.min(minZ, bb.min.z); maxZ = Math.max(maxZ, bb.max.z);
  }
  const w = Math.max(maxX - minX, 0.001);
  const h = Math.max(maxY - minY, 0.001);
  const d = Math.max(maxZ - minZ, 0.001);
  for (let i = 0; i < rockPlacements.length; i++) {
    const p = rockPlacements[i];
    if (p.removed) {
      for (const mesh of glbMeshes) mesh.setMatrixAt(i, ZERO_SCALE);
      continue;
    }
    // Primitive rock geometry is a radius-1 dodecahedron: world size per
    // axis is ~2 * stored scale.
    for (const mesh of glbMeshes) {
      setInstance(mesh, i, p.x, p.y, p.z, p.rotY, p.tiltX, p.tiltZ,
        (2 * p.sx) / w, (2 * p.sy) / h, (2 * p.sz) / d);
    }
  }
  for (const mesh of glbMeshes) mesh.instanceMatrix.needsUpdate = true;
  rockSwapped = true;
  if (primMeshes.rock) primMeshes.rock.visible = false;
}

// Attempt the GLB upgrade once, asynchronously, after the primitives are
// built. Any failure (loader missing, manifest empty, file missing,
// geometry merge failure) leaves the primitives in place — never delete
// the working game to make room for models that are not there yet.
// If the loader or a manifest entry is missing, getModel resolves null
// and the game runs on primitives — never delete the working game to
// make room for models that are not there yet.
//
// Iteration 4 §8.3 (swap queueing, mirroring animals.js): resolved groups
// are QUEUED here and drained in update() after the pause guard — a swap
// is never applied inside this async continuation, so a swap can never
// land mid-pause.
async function tryUpgradeToModels(ctx) {
  if (!USE_GLB_MODELS || glbAttempted) return;
  glbAttempted = true;
  const gen = initGeneration;
  try {
    if (!ctx || !ctx.assets || typeof ctx.assets.getModel !== 'function') return;
    for (const type of ['pine', 'broadleaf', 'palm']) {
      if (gen !== initGeneration || !sceneRef) return; // re-init raced us
      let group = null;
      try { group = await ctx.assets.getModel(GLB_TREE_MODELS[type]); } catch (e) { group = null; }
      if (!group) continue; // no GLB for this type yet: primitives stay
      pendingGlbSwaps.push({ kind: 'tree', type, group, generation: gen });
    }
    if (gen !== initGeneration || !sceneRef) return;
    for (const name of GLB_ROCK_MODELS) {
      let group = null;
      try { group = await ctx.assets.getModel(name); } catch (e) { group = null; }
      if (!group) continue;
      pendingGlbSwaps.push({ kind: 'rock', group, generation: gen });
      break; // first available rock variant wins; one InstancedMesh only
    }
  } catch (e) {
    console.warn('[vegetation] GLB upgrade aborted, keeping primitives:', e);
  }
}

// Drain queued GLB swaps on the main update path only. Called from
// update() after the pause guard and the dt <= 0 guard, so this point is
// never reached while paused. A failed swap keeps the primitives; a swap
// whose generation no longer matches init (re-init raced the load) is
// dropped instead of landing in a superseded scene.
function drainPendingGlbSwaps() {
  while (pendingGlbSwaps.length > 0) {
    const pending = pendingGlbSwaps.shift();
    if (pending.generation !== initGeneration || !sceneRef) continue;
    try {
      if (pending.kind === 'rock') swapRocksToGlb(pending.group);
      else swapTreesToGlb(pending.type, pending.group);
    } catch (e) {
      console.warn(`[vegetation] GLB swap failed for ${pending.kind === 'rock' ? 'rock' : pending.type}, keeping primitives:`, e);
    }
  }
}

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------
export function init(ctx) {
  dispose();
  initGeneration++;
  ctxRef = ctx;
  sceneRef = ctx.scene;
  const rng = makeRng();
  const getHeight = getHeightFn(ctx);
  const counts = qualityCounts(ctx);

  const rand = (a, b) => a + rng() * (b - a);
  const SPAWN = { x: 0, z: 138 }; // player start, 18m south of the wreck: keep a clearing here

  // --- Materials (white base where a texture map will carry the colour;
  // flat colour where no map exists) ---
  // Iteration 5 §4: the five leaf materials carry the canopy emissive
  // floor (emissive option ⇒ tracked in leafMaterials, intensity driven
  // by update()). Bark / trunk / rock do not.
  const barkMat = makeMaterial({ color: 0x6b4a2f, flatShading: true }, 'bark', ctx);
  const pineMat = makeMaterial({ color: 0x2e6b34, flatShading: true, emissive: LEAF_EMISSIVE_HEX }, 'leaves', ctx);
  const broadMat = makeMaterial({ color: 0x4a8f3c, flatShading: true, emissive: LEAF_EMISSIVE_HEX }, 'leaves', ctx);
  const palmTrunkMat = makeMaterial({ color: 0x8a6f4d, flatShading: true }, 'bark', ctx);
  const palmLeafMat = makeMaterial({ color: 0x3f9e4d, flatShading: true, side: THREE.DoubleSide, emissive: LEAF_EMISSIVE_HEX }, 'palm-leaf', ctx);
  const bushMat = makeMaterial({ color: 0x3d7d33, flatShading: true, emissive: LEAF_EMISSIVE_HEX }, 'leaves', ctx);
  const grassMat = makeMaterial({ color: 0x6fae4a, side: THREE.DoubleSide, emissive: LEAF_EMISSIVE_HEX }, 'leaves', ctx);
  const rockMat = makeMaterial({ color: 0x8a8d90, flatShading: true }, 'rock', ctx);

  // --- Geometries (origin at base, unit height where scaled) ---
  const trunkGeo = new THREE.CylinderGeometry(0.13, 0.24, 1, 6);
  trunkGeo.translate(0, 0.5, 0);
  const pineGeo = new THREE.ConeGeometry(1, 1, 7);
  pineGeo.translate(0, 0.5, 0);
  const broadGeo = new THREE.IcosahedronGeometry(1, 0);
  const palmTrunkGeo = new THREE.CylinderGeometry(0.09, 0.17, 1, 6);
  palmTrunkGeo.translate(0, 0.5, 0);
  const palmGeo = new THREE.ConeGeometry(1, 1, 6);
  palmGeo.translate(0, 0.5, 0);
  const bushGeo = new THREE.IcosahedronGeometry(1, 0);
  const grassGeo = makeGrassGeometry();
  const rockGeo = new THREE.DodecahedronGeometry(1, 0);

  // --- Instanced meshes: 8 draw calls total ---
  const trunkCount = counts.pine + counts.broadleaf;
  const trunkMesh = makeInstancedMesh(trunkGeo, barkMat, trunkCount, true);
  const pineMesh = makeInstancedMesh(pineGeo, pineMat, counts.pine, true);
  const broadMesh = makeInstancedMesh(broadGeo, broadMat, counts.broadleaf, true);
  const palmTrunkMesh = makeInstancedMesh(palmTrunkGeo, palmTrunkMat, counts.palm, true);
  const palmMesh = makeInstancedMesh(palmGeo, palmLeafMat, counts.palm, true);
  const bushMesh = makeInstancedMesh(bushGeo, bushMat, counts.bush, true);
  const grassMesh = makeInstancedMesh(grassGeo, grassMat, counts.grass, false);
  const rockMesh = makeInstancedMesh(rockGeo, rockMat, counts.rock, true);
  primMeshes = {
    trunk: trunkMesh, pine: pineMesh, broad: broadMesh,
    palmTrunk: palmTrunkMesh, palm: palmMesh,
    bush: bushMesh, grass: grassMesh, rock: rockMesh,
  };

  // --- Tree spacing grid (6 m cells) so canopies don't stack ---
  const cell = 6;
  const occupied = new Map();
  const cellKey = (x, z) => `${Math.floor(x / cell)},${Math.floor(z / cell)}`;
  function tooClose(x, z, minDist) {
    const cx = Math.floor(x / cell);
    const cz = Math.floor(z / cell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = occupied.get(`${cx + dx},${cz + dz}`);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const p = list[i];
          const ddx = p.x - x;
          const ddz = p.z - z;
          if (ddx * ddx + ddz * ddz < minDist * minDist) return true;
        }
      }
    }
    return false;
  }
  function occupy(x, z) {
    const k = cellKey(x, z);
    if (!occupied.has(k)) occupied.set(k, []);
    occupied.get(k).push({ x, z });
  }
  function clearOfSpawn(x, z, r) {
    const dx = x - SPAWN.x;
    const dz = z - SPAWN.z;
    return dx * dx + dz * dz > r * r;
  }

  function addTree(type, x, z, y) {
    const trunkIndex = trees.length; // trunk slots are shared pine+broadleaf, in order
    const record = {
      type, x, y, z, trunkIndex, canopyIndex: -1, canopyMesh: null, radius: 2,
      rotY: 0, height: 1, tiltX: 0, tiltZ: 0, glbMesh: null, glbIndex: -1,
    };
    if (type === 'pine') {
      const trunkH = rand(3.5, 5.5);
      const girth = rand(0.9, 1.5);
      const canopyR = rand(1.6, 2.6);
      const canopyH = rand(5, 8);
      const i = trees.filter((t) => t.type === 'pine').length;
      const trunkRotY = rand(0, Math.PI * 2);
      setInstance(trunkMesh, trunkIndex, x, y, z, trunkRotY, 0, 0, girth, trunkH, girth);
      setColor(trunkMesh, trunkIndex, 0x6b4a2f, rng, 0.15);
      const canopyRotY = rand(0, Math.PI * 2);
      setInstance(pineMesh, i, x, y + trunkH * 0.75, z, canopyRotY, 0, 0, canopyR, canopyH, canopyR);
      setColor(pineMesh, i, 0x2e6b34, rng, 0.2);
      record.canopyIndex = i;
      record.canopyMesh = pineMesh;
      record.radius = canopyR;
      record.rotY = trunkRotY;
      record.height = trunkH * 0.75 + canopyH;
    } else if (type === 'broadleaf') {
      const trunkH = rand(2.5, 4);
      const girth = rand(1, 1.7);
      const canopyR = rand(1.8, 3.0);
      const i = trees.filter((t) => t.type === 'broadleaf').length;
      const trunkRotY = rand(0, Math.PI * 2);
      setInstance(trunkMesh, trunkIndex, x, y, z, trunkRotY, 0, 0, girth, trunkH, girth);
      setColor(trunkMesh, trunkIndex, 0x5d4128, rng, 0.15);
      const canopyRotY = rand(0, Math.PI * 2);
      setInstance(broadMesh, i, x, y + trunkH + canopyR * 0.55, z, canopyRotY, 0, 0,
        canopyR, canopyR * 0.85, canopyR);
      // Broadleaf greens drift yellow-green for variety (flat fallback only;
      // under the leaves map this is rewritten to near-white, per the rule).
      setColor(broadMesh, i, rng() < 0.3 ? 0x6a9e3f : 0x4a8f3c, rng, 0.2);
      record.canopyIndex = i;
      record.canopyMesh = broadMesh;
      record.radius = canopyR;
      record.rotY = trunkRotY;
      record.height = trunkH + canopyR * 0.55 + canopyR * 0.85;
    } else { // palm — trunk/canopy live in their own meshes
      const trunkH = rand(5, 8);
      const i = trees.filter((t) => t.type === 'palm').length;
      const tilt = rand(0.03, 0.16);
      const tiltDir = rand(0, Math.PI * 2);
      const tiltX = Math.sin(tiltDir) * tilt;
      const tiltZ = Math.cos(tiltDir) * tilt;
      const trunkRotY = rand(0, Math.PI * 2);
      setInstance(palmTrunkMesh, i, x, y, z, trunkRotY, tiltX, tiltZ, 1, trunkH, 1);
      setColor(palmTrunkMesh, i, 0x8a6f4d, rng, 0.15);
      const crownR = rand(2.2, 3.0);
      const canopyRotY = rand(0, Math.PI * 2);
      setInstance(palmMesh, i, x + Math.sin(tiltDir) * tilt * trunkH * 0.5,
        y + trunkH - 0.2, z + Math.cos(tiltDir) * tilt * trunkH * 0.5,
        canopyRotY, 0, 0, crownR, rand(0.9, 1.3), crownR);
      setColor(palmMesh, i, 0x3f9e4d, rng, 0.15);
      record.trunkIndex = i;
      record.canopyIndex = i;
      record.canopyMesh = palmMesh;
      record.trunkMesh = palmTrunkMesh;
      record.radius = crownR;
      record.rotY = trunkRotY;
      record.height = trunkH;
      record.tiltX = tiltX;
      record.tiltZ = tiltZ;
    }
    trees.push(record);
    treePositions.push({ x, y, z, type, radius: record.radius });
    occupy(x, z);
  }

  // --- Pines: forest, height 2-25, denser where forest noise is high ---
  let placed = 0;
  let attempts = 0;
  while (placed < counts.pine && attempts < 6000) {
    attempts++;
    const x = rand(-480, 480);
    const z = rand(-480, 480);
    const y = getHeight(x, z);
    if (y < 2 || y > 25) continue;
    if (forestNoise(x, z) < 0.5) continue;
    if (!clearOfSpawn(x, z, 18)) continue;
    if (tooClose(x, z, 4.5)) continue;
    addTree('pine', x, z, y);
    placed++;
  }

  // --- Broadleaf: forest/meadow edge, height 2-25 ---
  placed = 0;
  attempts = 0;
  while (placed < counts.broadleaf && attempts < 6000) {
    attempts++;
    const x = rand(-480, 480);
    const z = rand(-480, 480);
    const y = getHeight(x, z);
    if (y < 2 || y > 25) continue;
    if (forestNoise(x, z) < 0.42 && meadowNoise(x, z) < 0.5) continue;
    if (!clearOfSpawn(x, z, 18)) continue;
    if (tooClose(x, z, 5)) continue;
    addTree('broadleaf', x, z, y);
    placed++;
  }

  // --- Palms: beach only, height 0.3-2.2 ---
  placed = 0;
  attempts = 0;
  while (placed < counts.palm && attempts < 6000) {
    attempts++;
    const x = rand(-480, 480);
    const z = rand(-480, 480);
    const y = getHeight(x, z);
    if (y < 0.3 || y > 2.2) continue;
    if (!clearOfSpawn(x, z, 14)) continue;
    if (tooClose(x, z, 6)) continue;
    addTree('palm', x, z, y);
    placed++;
  }

  // Fill any unplaced tree slots with zero-scale matrices so no stray
  // unit instance renders at the origin.
  for (let i = 0; i < trunkCount; i++) {
    if (!trees.some((t) => t.type !== 'palm' && t.trunkIndex === i)) {
      trunkMesh.setMatrixAt(i, ZERO_SCALE);
    }
  }
  const pinePlaced = trees.filter((t) => t.type === 'pine').length;
  for (let i = pinePlaced; i < counts.pine; i++) pineMesh.setMatrixAt(i, ZERO_SCALE);
  const broadPlaced = trees.filter((t) => t.type === 'broadleaf').length;
  for (let i = broadPlaced; i < counts.broadleaf; i++) broadMesh.setMatrixAt(i, ZERO_SCALE);
  const palmPlaced = trees.filter((t) => t.type === 'palm').length;
  for (let i = palmPlaced; i < counts.palm; i++) {
    palmTrunkMesh.setMatrixAt(i, ZERO_SCALE);
    palmMesh.setMatrixAt(i, ZERO_SCALE);
  }

  // --- Bushes: forest and meadow, height 1.5-25 ---
  placed = 0;
  attempts = 0;
  while (placed < counts.bush && attempts < 5000) {
    attempts++;
    const x = rand(-480, 480);
    const z = rand(-480, 480);
    const y = getHeight(x, z);
    if (y < 1.5 || y > 25) continue;
    if (forestNoise(x, z) < 0.45 && meadowNoise(x, z) < 0.45) continue;
    if (!clearOfSpawn(x, z, 12)) continue;
    const sx = rand(0.6, 1.4);
    const sy = rand(0.4, 0.8);
    setInstance(bushMesh, placed, x, y + sy * 0.5, z, rand(0, Math.PI * 2), 0, 0, sx, sy, sx);
    // ~15% berry bushes: reddish tint (flat fallback only; under the
    // leaves map this is rewritten to near-white, per the rule).
    setColor(bushMesh, placed, rng() < 0.15 ? 0x7d4a3d : 0x3d7d33, rng, 0.2);
    placed++;
  }
  for (let i = placed; i < counts.bush; i++) bushMesh.setMatrixAt(i, ZERO_SCALE);

  // --- Grass tufts: within ~300 m of centre or along forest, height 0.5-28 ---
  placed = 0;
  attempts = 0;
  while (placed < counts.grass && attempts < 25000) {
    attempts++;
    const x = rand(-320, 320);
    const z = rand(-320, 320);
    const y = getHeight(x, z);
    if (y < 0.5 || y > 28) continue;
    if (forestNoise(x, z) < 0.35 && meadowNoise(x, z) < 0.4) continue;
    const s = rand(0.7, 1.6);
    setInstance(grassMesh, placed, x, y, z, rand(0, Math.PI * 2), 0, 0, s, s * rand(0.8, 1.3), s);
    setColor(grassMesh, placed, rng() < 0.25 ? 0x8fbf4a : 0x6fae4a, rng, 0.2);
    placed++;
  }
  for (let i = placed; i < counts.grass; i++) grassMesh.setMatrixAt(i, ZERO_SCALE);

  // --- Loose-stone nodes (iteration 3 §2) + rocks, sharing ONE InstancedMesh ---
  // Spawn (0,138) is a ~9 m beach, but the bulk-stone gather rule needs
  // ground height >= 25 m, so a new player cannot craft anything without
  // a long trek. These nodes yield stone via E at any height (Inventory
  // owns the gather rule and consumes nearestStoneNode/removeStoneNodeAt;
  // this module never emits 'gather'). They are ROCK instances in the
  // shared rock mesh — zero net draw calls on any quality — flagged in
  // rockPlacements so the rock GLB swap carries them along. Seeded (same
  // rng stream as the rest of init, placed after the trees/bushes/grass)
  // — never Math.random for layout. Near ring: 6 nodes 12–45 m from
  // spawn, so the first stone is a short walk. Far band: 18 nodes
  // 45–150 m out, forest/beach heights only (0.3–25 m), clear of the
  // wreck (0,120) and of tree trunks.
  const WRECK_POS = { x: 0, z: 120 };
  const STONE_NODE_NEAR = 6;
  const STONE_NODE_FAR = 18;
  function placeStoneNode(x, z, y, meshIndex) {
    const s = rand(0.8, 1.3);
    const rotY = rand(0, Math.PI * 2);
    const tiltX = rand(-0.15, 0.15);
    const tiltZ = rand(-0.15, 0.15);
    const rsx = s * rand(0.9, 1.3);
    const rsy = s * rand(0.5, 0.8);
    const rsz = s * rand(0.9, 1.3);
    setInstance(rockMesh, meshIndex, x, y + s * 0.15, z, rotY, tiltX, tiltZ, rsx, rsy, rsz);
    setColor(rockMesh, meshIndex, 0x8a8d90, rng, 0.18);
    const placementIndex = rockPlacements.length;
    rockPlacements.push({
      x, y, z, rotY, tiltX, tiltZ, sx: rsx, sy: rsy, sz: rsz,
      stoneNode: true, removed: false,
    });
    stoneNodes.push({ x, y, z, radius: s });
    stoneNodeRecs.push({ x, z, rockIndex: meshIndex, placementIndex });
    occupy(x, z);
  }
  function tryPlaceStoneNode(minR, maxR) {
    const a = rng() * Math.PI * 2;
    const r = minR + rng() * (maxR - minR);
    const x = SPAWN.x + Math.cos(a) * r;
    const z = SPAWN.z + Math.sin(a) * r;
    const y = getHeight(x, z);
    if (y < 0.3 || y > 25) return false;
    if (tooClose(x, z, 3)) return false;
    const wdx = x - WRECK_POS.x;
    const wdz = z - WRECK_POS.z;
    if (wdx * wdx + wdz * wdz < 10 * 10) return false; // keep off the wreck
    placeStoneNode(x, z, y, stoneNodeRecs.length);
    return true;
  }
  let nodePlaced = 0;
  attempts = 0;
  while (nodePlaced < STONE_NODE_NEAR && attempts < 2000) {
    attempts++;
    if (tryPlaceStoneNode(12, 45)) nodePlaced++;
  }
  attempts = 0;
  while (nodePlaced < STONE_NODE_NEAR + STONE_NODE_FAR && attempts < 4000) {
    attempts++;
    if (tryPlaceStoneNode(45, 150)) nodePlaced++;
  }

  // --- Rocks: hills (height > 18) and beach (height < 2), a few anywhere ---
  // Fill the rock-mesh slots the stone nodes did not take, so the mesh
  // stays exactly counts.rock instances on every quality.
  placed = nodePlaced;
  attempts = 0;
  while (placed < counts.rock && attempts < 4000) {
    attempts++;
    const x = rand(-480, 480);
    const z = rand(-480, 480);
    const y = getHeight(x, z);
    const onHill = y > 18;
    const onBeach = y < 2;
    if (!onHill && !onBeach && rng() > 0.2) continue;
    if (y > 60) continue;
    if (!clearOfSpawn(x, z, 10)) continue;
    const s = onBeach ? rand(0.3, 1.2) : rand(0.5, 2.5);
    const rotY = rand(0, Math.PI * 2);
    const tiltX = rand(-0.2, 0.2);
    const tiltZ = rand(-0.2, 0.2);
    const rsx = s * rand(0.8, 1.4);
    const rsy = s * rand(0.5, 0.9);
    const rsz = s * rand(0.8, 1.4);
    setInstance(rockMesh, placed, x, y + s * 0.15, z, rotY, tiltX, tiltZ, rsx, rsy, rsz);
    setColor(rockMesh, placed, 0x8a8d90, rng, 0.18);
    rockPlacements.push({ x, y, z, rotY, tiltX, tiltZ, sx: rsx, sy: rsy, sz: rsz });
    placed++;
  }
  for (let i = placed; i < counts.rock; i++) rockMesh.setMatrixAt(i, ZERO_SCALE);

  // Flag instance buffers for upload (incl. colours).
  for (const mesh of meshes) {
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  // Textures module initialises after vegetation in the registry, so
  // getTexture() is usually unavailable here; update() picks textures up
  // lazily (flat colours until then).
  texturesApplied = tryApplyTextures(ctx);
  textureRetryTime = 0;

  // GLB hero models, if the loader and files exist by now: fire-and-forget
  // async upgrade; primitives stay live until (and unless) a swap lands.
  tryUpgradeToModels(ctx).catch(() => {});
}

// Try to attach manifest textures to materials that have one. Returns true
// once every material that wants a texture has one (or has none available).
function tryApplyTextures(ctx) {
  if (!ctx || !ctx.assets || typeof ctx.assets.getTexture !== 'function') return false;
  let allDone = true;
  for (const mat of materials) {
    const name = mat.userData.texName;
    if (!name) continue;
    if (mat.map) continue;
    let tex = null;
    try { tex = ctx.assets.getTexture(name); } catch (e) { tex = null; }
    if (!tex) {
      // No texture for this name: flat colour is the intentional fallback,
      // do not block on it.
      continue;
    }
    if (!tex.image || !tex.image.width) {
      // Texture not loaded yet: assigning it now would render black
      // (1x1 placeholder) until the image arrives. Keep flat colour
      // and retry next frame.
      allDone = false;
      continue;
    }
    applyMapToMaterial(mat, tex);
  }
  return allDone;
}

// ---------------------------------------------------------------------------
// Harvest hook helpers (Systems owns the harvest system).
// ---------------------------------------------------------------------------
export function nearestTree(x, z, maxDist = 4) {
  let best = null;
  let bestD2 = maxDist * maxDist;
  for (let i = 0; i < treePositions.length; i++) {
    const t = treePositions[i];
    const dx = t.x - x;
    const dz = t.z - z;
    const d2 = dx * dx + dz * dz;
    if (d2 < bestD2) {
      bestD2 = d2;
      best = t;
    }
  }
  return best;
}

// Hide a chopped tree (zero-scale its trunk + canopy instances, and its GLB
// instance if it was swapped) and drop it from the placement data. Returns
// the removed record, or null if none is within maxDist. Does NOT emit
// 'gather' — the caller does that.
export function removeTreeAt(x, z, maxDist = 3) {
  const found = nearestTree(x, z, maxDist);
  if (!found) return null;
  const idx = treePositions.indexOf(found);
  if (idx !== -1) treePositions.splice(idx, 1);
  const recIdx = trees.findIndex((t) => t.x === found.x && t.z === found.z && t.type === found.type);
  if (recIdx !== -1) {
    const rec = trees[recIdx];
    const trunkMesh = rec.trunkMesh || meshes[0];
    if (trunkMesh) trunkMesh.setMatrixAt(rec.trunkIndex, ZERO_SCALE);
    if (rec.canopyMesh) rec.canopyMesh.setMatrixAt(rec.canopyIndex, ZERO_SCALE);
    if (trunkMesh) trunkMesh.instanceMatrix.needsUpdate = true;
    if (rec.canopyMesh) rec.canopyMesh.instanceMatrix.needsUpdate = true;
    // Zero-scale every per-material GLB mesh for this tree (bark + leaves).
    for (const m of (rec.glbMeshes || (rec.glbMesh ? [rec.glbMesh] : []))) {
      m.setMatrixAt(rec.glbIndex, ZERO_SCALE);
      m.instanceMatrix.needsUpdate = true;
    }
    trees.splice(recIdx, 1);
  }
  return found;
}

// ---------------------------------------------------------------------------
// Loose-stone nodes (iteration 3 §2). Mirror of the tree API above:
// placement data only — no 'gather' emitted here. Inventory owns the
// gather rule and consumes via these exports; one E press must produce
// exactly one gather, so this module must never emit for stone itself.
// ---------------------------------------------------------------------------
export function nearestStoneNode(x, z, maxDist = 4) {
  let best = null;
  let bestD2 = maxDist * maxDist;
  for (let i = 0; i < stoneNodes.length; i++) {
    const n = stoneNodes[i];
    const dx = n.x - x;
    const dz = n.z - z;
    const d2 = dx * dx + dz * dz;
    if (d2 < bestD2) {
      bestD2 = d2;
      best = n;
    }
  }
  return best;
}

// Hide a gathered stone node (zero-scale its rock instance, primitive and
// GLB alike) and drop it from the placement data. Returns the removed
// record, or null if none is within maxDist. Does NOT emit 'gather' —
// the caller does that.
export function removeStoneNodeAt(x, z, maxDist = 3) {
  const found = nearestStoneNode(x, z, maxDist);
  if (!found) return null;
  const idx = stoneNodes.indexOf(found);
  if (idx !== -1) stoneNodes.splice(idx, 1);
  const recIdx = stoneNodeRecs.findIndex((r) => r.x === found.x && r.z === found.z);
  if (recIdx !== -1) {
    const rec = stoneNodeRecs[recIdx];
    if (primMeshes.rock) {
      primMeshes.rock.setMatrixAt(rec.rockIndex, ZERO_SCALE);
      primMeshes.rock.instanceMatrix.needsUpdate = true;
    }
    // Zero-scale the GLB instance too, if the rock swap has landed.
    for (const m of glbRockMeshes) {
      m.setMatrixAt(rec.placementIndex, ZERO_SCALE);
      m.instanceMatrix.needsUpdate = true;
    }
    // A GLB swap landing afterwards must not resurrect this node.
    const placement = rockPlacements[rec.placementIndex];
    if (placement) placement.removed = true;
    stoneNodeRecs.splice(recIdx, 1);
  }
  return found;
}

// ---------------------------------------------------------------------------
// update — the one-time lazy texture pickup (see init) plus the iteration-5
// leaf emissive floor, which follows daylight every frame.
// No wind sway: per-instance sway needs a shader patch and is not worth
// the load-gate risk here; canopies are static. No per-frame allocation.
// ---------------------------------------------------------------------------
export function update(dt, ctx) {
  // Pause guard (ITERATION4 §8.3, mirroring animals.js): main.js passes
  // dt = 0 when state.paused, and this explicit check is belt-and-braces
  // — even a non-zero dt from any other caller must not land a GLB swap
  // while paused. Checked before the dt guard so a paused frame never
  // drains the queue even if dt > 0 were passed in.
  const c = ctx || ctxRef;
  if (c && c.state && c.state.paused) return;
  dt = typeof dt === 'number' ? dt : 0;
  if (dt <= 0) return;
  // Drain queued GLB swaps on the main update path (pause-safe: this
  // point is never reached while paused). A failed swap keeps primitives.
  drainPendingGlbSwaps();
  // Iteration 5 §4: leaf emissive floor follows daylight — a floor, not a
  // glow (0 at night, full only at noon clear). Runs before
  // the texturesApplied early return so it applies every frame, and
  // after drainPendingGlbSwaps so a GLB leaf material swapped in on this
  // very frame gets its intensity immediately. Scalar writes on a
  // handful of materials; no allocation.
  const floor = leafFloorFactor(c);
  for (let i = 0; i < leafMaterials.length; i++) {
    leafMaterials[i].emissiveIntensity = floor;
  }
  if (texturesApplied) return;
  textureRetryTime += dt;
  if (textureRetryTime > 15) return; // manifest missing/broken: stay flat-coloured
  texturesApplied = tryApplyTextures(c);
}

// ---------------------------------------------------------------------------
// dispose
// ---------------------------------------------------------------------------
export function dispose() {
  if (sceneRef) {
    for (const mesh of meshes) sceneRef.remove(mesh);
  }
  for (const geo of geometries) geo.dispose();
  for (const mat of materials) mat.dispose();
  meshes = [];
  materials = [];
  geometries = [];
  leafMaterials.length = 0;
  trees.length = 0;
  treePositions.length = 0;
  stoneNodes.length = 0;
  stoneNodeRecs.length = 0;
  glbRockMeshes = [];
  pendingGlbSwaps.length = 0;
  anisoClones.clear();
  primMeshes = {};
  swappedTypes.clear();
  rockSwapped = false;
  rockPlacements.length = 0;
  glbAttempted = false;
  sceneRef = null;
  ctxRef = null;
  texturesApplied = false;
  textureRetryTime = 0;
}
