// GLTF hero-model loader (iteration 2, Rocky-owned).
// Models live only in assets/models/<name>.glb, listed in assets/models/manifest.json.
// Usage: ctx.assets.getModel('wreck') -> Promise<THREE.Group> (a fresh clone each call;
// the loaded scene itself is cached). If the manifest entry or file is missing,
// getModel resolves null so the caller falls back to its primitive builder.
// Model materials are authored in Blender with a white base colour; the colour
// rule in CONTRACTS §5 applies — the texture map carries the colour.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';

// Iteration 5 P0: clones MUST go through SkeletonUtils.clone(), not
// .clone(true). A plain clone shares the SkinnedMesh skeleton with the
// cached scene — the cloned bones still reference the original bones,
// which are never added to the render scene, so the hero renders
// nowhere (bones report origin-centred world positions while the
// meshes sit at the animal). SkeletonUtils.clone() rebinds the
// skeleton to the cloned bones. Proven in node against three
// 0.160.0 (TOOLTESTS-ITERATION5): buggy clone -> bones at
// (0,0,0)/(0,1,0); fixed -> bones at the den (-44.7, 23.8, -351.4).
// NOTE: three 0.160.0 exports ONLY { retarget, retargetClip, clone }
// from SkeletonUtils.js — there is no `SkeletonUtils` named export.
// Importing it is a hard module-graph load failure (the game never
// starts). Import `clone` directly (fixed 2026-11-27 after the
// Experience lead proved the break in the browser).
function cloneScene(scene) {
  return cloneSkinned(scene);
}

let manifest = null;
let manifestPromise = null;
const cache = new Map();
const cacheAnimations = new Map();
const loader = new GLTFLoader();

function loadManifest() {
  if (!manifestPromise) {
    manifestPromise = fetch('./assets/models/manifest.json')
      .then((res) => (res.ok ? res.json() : { models: {} }))
      .then((json) => { manifest = json; return manifest; })
      .catch(() => { manifest = { models: {} }; return manifest; });
  }
  return manifestPromise;
}

export async function getModel(name) {
  const man = await loadManifest();
  const entry = man?.models?.[name];
  if (!entry) return null;
  if (cache.has(name)) return cloneScene(cache.get(name));
  try {
    const gltf = await loader.loadAsync(`./assets/models/${entry.file}`);
    cache.set(name, gltf.scene);
    return cloneScene(gltf.scene);
  } catch (e) {
    console.warn(`[models] failed to load ${name}:`, e);
    return null;
  }
}

// Full GLTF load with animation clips (iteration 4, Rocky-owned).
// The hero-animal path (animals.js) needs the clips, not just the scene:
// getModelFull resolves { group, animations } — a fresh clone of the cached
// scene plus the cached clip array (clips are shared, never mutated).
// Resolves null when the manifest entry or file is missing, same as getModel.
export async function getModelFull(name) {
  const man = await loadManifest();
  const entry = man?.models?.[name];
  if (!entry) return null;
  if (cache.has(name)) {
    return { group: cloneScene(cache.get(name)), animations: cacheAnimations.get(name) || [] };
  }
  try {
    const gltf = await loader.loadAsync(`./assets/models/${entry.file}`);
    cache.set(name, gltf.scene);
    cacheAnimations.set(name, gltf.animations || []);
    return { group: cloneScene(gltf.scene), animations: gltf.animations || [] };
  } catch (e) {
    console.warn(`[models] failed to load ${name}:`, e);
    return null;
  }
}

// Wire onto ctx.assets (called from main.js before modules init).
export function initModelLoader(ctx) {
  ctx.assets.getModel = getModel;
  ctx.assets.getModelFull = getModelFull;
}
