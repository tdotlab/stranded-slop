// Lighting — the game's single light rig (CONTRACTS section 6: one
// directional light only, 2048 shadow map on high, 1024 on medium,
// shadows off on low). Owned by the Lighting builder (docs/OWNERS.md).
//
// Sun convention (Sky owns the visible sun/moon meshes and must use the
// SAME arc so mesh and light agree — sky.js was still a stub when this
// was written, so this module defines the arc):
//   * One continuous east -> west arc, parametrised by the hour.
//     Dawn 06:00 = east horizon, noon = high and slightly south,
//     dusk 19:00 = west horizon. South is +Z, east is +X, Y is up.
//   * Day (06:00-19:00): t = (hour - 6) / 13, arc angle phi = PI * t,
//     max elevation 65 deg.
//   * Night (19:00-06:00): the moon uses the SAME east->west arc as
//     the sun (phi = PI * ((hour - 19 + 24) % 24) / 11, max elevation
//     40 deg), matching Sky's moon mesh exactly. Integration fix
//     2026-11-27: Sky wins the night convention; the old continuing-arc
//     version made the light disagree with the visible moon.
//   * Direction from phi and elevation el:
//       x = cos(phi), y = sin(el), z = cos(el) * sin(phi) * 0.55
//     (the 0.55 tilts the arc so noon sun sits slightly south).
//
// Everything is driven from state.time.hour ONLY. Targets are computed
// per frame and the live values are exponentially smoothed toward them,
// so a jump in the clock (sleep, save/load) fades instead of snapping.
// No per-frame allocation: all temps are module-level.
//
// Exports per CONTRACTS section 2: init(ctx), update(dt, ctx), dispose().
// ctx = { scene, camera, renderer, state, bus, assets, clock }.
// Talks via state only; never touches scene.background / fog (Sky owns
// those) and never creates a second light, renderer, or camera.

import * as THREE from 'three';

const DAWN_HOUR = 6;
const DUSK_HOUR = 19;
const DAY_HOURS = DUSK_HOUR - DAWN_HOUR; // 13
const NIGHT_HOURS = 24 - DAY_HOURS; // 11
const MAX_ELEV_DAY = (65 * Math.PI) / 180;
const MAX_ELEV_NIGHT = (40 * Math.PI) / 180;
const SUN_DISTANCE = 260; // light sits this far from its target, along dir
const SHADOW_HALF = 90; // ortho shadow camera half-extent (m) around camera
const SHADOW_SNAP = 4; // snap shadow target to this grid (m) to cut shimmer
const SMOOTH_RATE = 2.0; // 1/s exponential smoothing toward targets

const SHADOW_SIZE = { high: 2048, medium: 1024, low: 0 };

// --- module state (created in init, cleared in dispose) ---
let sun = null; // THREE.DirectionalLight
let hemi = null; // THREE.HemisphereLight
let sceneRef = null;
let rendererRef = null;
let appliedQuality = null; // quality string last applied to the shadow map
let initialised = false;

// --- smoothed live values (what the lights actually show) ---
const curDir = new THREE.Vector3(0, 1, 0);
let curSunIntensity = 0;
let curHemiIntensity = 0;
const curSunColor = new THREE.Color(0xffffff);
const curSkyColor = new THREE.Color(0xffffff);
const curGroundColor = new THREE.Color(0xffffff);

// --- per-frame targets / scratch (never allocated in update) ---
const targetDir = new THREE.Vector3();
const targetSunColor = new THREE.Color();
const targetSkyColor = new THREE.Color();
const targetGroundColor = new THREE.Color();
const anchor = new THREE.Vector3();
const lightPos = new THREE.Vector3();

// --- palette (constant colours, lerped between, never mutated) ---
const SUN_NOON = new THREE.Color(0xffe9c4); // warm bright midday
const SUN_GOLDEN = new THREE.Color(0xff9a3d); // low orange golden-hour sun
const MOON_COLOR = new THREE.Color(0x8fb4dd); // dim cool moonlight
const SKY_NOON = new THREE.Color(0x9cc8e8);
const SKY_GOLDEN = new THREE.Color(0xffc98a);
const SKY_NIGHT = new THREE.Color(0x2a3d55);
const GROUND_DAY = new THREE.Color(0x51603c); // darker than the sky: bounce
const GROUND_NIGHT = new THREE.Color(0x141a20);

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// Arc direction for a given hour. Writes into `out`, returns it.
// Also returns the golden-hour factor (1 at the horizon, 0 once the sun
// is well up) and the daylight factor via `outInfo`.
function sunDirection(hour, out) {
  const isDay = hour >= DAWN_HOUR && hour < DUSK_HOUR;
  let t;
  let phi;
  let maxElev;
  if (isDay) {
    t = (hour - DAWN_HOUR) / DAY_HOURS;
    phi = Math.PI * t;
    maxElev = MAX_ELEV_DAY;
  } else {
    t = (((hour - DUSK_HOUR) % 24) + 24) % 24 / NIGHT_HOURS;
    phi = Math.PI * t;
    maxElev = MAX_ELEV_NIGHT;
  }
  const s = Math.sin(Math.PI * t); // 0 at horizon, 1 at mid-arc
  const el = maxElev * s;
  const cosEl = Math.cos(el);
  out.set(Math.cos(phi), Math.sin(el), cosEl * Math.sin(phi) * 0.55);
  out.normalize();
  return { isDay, daylight: s, golden: isDay ? clamp01((30 - (el * 180) / Math.PI) / 30) : 0 };
}

// Apply the quality setting to the shadow map. Only does work when the
// quality string changed since the last call (checked every update, so a
// settings change mid-game takes effect without a reload).
function applyQuality(ctx) {
  if (!sun || !rendererRef || !ctx || !ctx.state) return;
  const quality = ctx.state.settings ? ctx.state.settings.quality : 'high';
  if (quality === appliedQuality) return;

  const prevEnabled = rendererRef.shadowMap.enabled;
  const size = SHADOW_SIZE[quality] !== undefined ? SHADOW_SIZE[quality] : SHADOW_SIZE.high;
  const enabled = size > 0;

  if (enabled && sun.shadow.mapSize.x !== size) {
    // Force a fresh shadow map at the new resolution.
    if (sun.shadow.map) {
      sun.shadow.map.dispose();
      sun.shadow.map = null;
    }
    sun.shadow.mapSize.set(size, size);
  }
  sun.castShadow = enabled;
  rendererRef.shadowMap.enabled = enabled;

  // Toggling shadowMap.enabled changes the shader programs, so materials
  // must recompile. Only on a real toggle, never per frame.
  if (enabled !== prevEnabled && sceneRef) {
    sceneRef.traverse((obj) => {
      const mats = obj.material;
      if (!mats) return;
      if (Array.isArray(mats)) {
        for (let i = 0; i < mats.length; i++) mats[i].needsUpdate = true;
      } else {
        mats.needsUpdate = true;
      }
    });
  }
  appliedQuality = quality;
}

export function init(ctx) {
  if (!ctx || !ctx.scene || !ctx.renderer) return;
  sceneRef = ctx.scene;
  rendererRef = ctx.renderer;

  sun = new THREE.DirectionalLight(0xffe9c4, 2.8);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -SHADOW_HALF;
  sun.shadow.camera.right = SHADOW_HALF;
  sun.shadow.camera.top = SHADOW_HALF;
  sun.shadow.camera.bottom = -SHADOW_HALF;
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = SUN_DISTANCE + SHADOW_HALF * 2;
  sun.shadow.bias = -0.0002;
  sun.shadow.normalBias = 2.0; // terrain-friendly: kills acne on slopes
  sceneRef.add(sun);
  sceneRef.add(sun.target); // target must be in the scene to move

  hemi = new THREE.HemisphereLight(0x9cc8e8, 0x51603c, 0.8);
  sceneRef.add(hemi);

  appliedQuality = null;
  initialised = false;
  applyQuality(ctx);
  // Snap straight to the correct values for the starting hour (09:00),
  // so the first rendered frame is already correctly lit.
  update(0, ctx);
}

export function update(dt, ctx) {
  if (!sun || !hemi || !ctx || !ctx.state) return;
  applyQuality(ctx);

  const hour = ctx.state.time ? ctx.state.time.hour : 9;
  const info = sunDirection(hour, targetDir);

  // --- weather factor (iteration 3 integration fix) ---
  // Sky dims its own discs/glows/fog, but the light rig comes from the
  // hour only — without this, overcast/rain would look identical to
  // clear. Matches Sky's WEATHER_PRESETS (overcast sun x0.35, rain x0.15).
  const weather = ctx.state.world ? ctx.state.world.weather : 'clear';
  const weatherFactor = weather === 'rain' ? 0.15 : weather === 'overcast' ? 0.35 : 1;

  // --- targets from the hour only ---
  let targetSunIntensity;
  let targetHemiIntensity;
  if (info.isDay) {
    const lift = Math.pow(info.daylight, 0.6); // 0 at horizon, 1 at noon
    targetSunIntensity = 0.15 + 2.65 * lift; // 0.15 at dawn/dusk, 2.8 noon
    targetHemiIntensity = 0.12 + 0.7 * lift; // 0.12 at dawn/dusk, 0.82 noon
    targetSunColor.lerpColors(SUN_GOLDEN, SUN_NOON, 1 - info.golden);
    targetSkyColor.lerpColors(SKY_GOLDEN, SKY_NOON, 1 - info.golden);
    targetGroundColor.copy(GROUND_DAY);
  } else {
    targetSunIntensity = 0.15; // very dim cool moonlight
    targetHemiIntensity = 0.1;
    targetSunColor.copy(MOON_COLOR);
    targetSkyColor.copy(SKY_NIGHT);
    targetGroundColor.copy(GROUND_NIGHT);
  }
  // Weather dims the rig in step with Sky (night stays night).
  targetSunIntensity *= weatherFactor;
  targetHemiIntensity *= weatherFactor;

  // --- smooth toward targets (snap on the very first update) ---
  if (!initialised || !(dt > 0)) {
    curDir.copy(targetDir);
    curSunIntensity = targetSunIntensity;
    curHemiIntensity = targetHemiIntensity;
    curSunColor.copy(targetSunColor);
    curSkyColor.copy(targetSkyColor);
    curGroundColor.copy(targetGroundColor);
    initialised = true;
  } else {
    const k = 1 - Math.exp(-SMOOTH_RATE * dt);
    curDir.lerp(targetDir, k);
    if (curDir.lengthSq() < 1e-6) curDir.copy(targetDir); // opposite dirs
    curDir.normalize();
    curSunIntensity += (targetSunIntensity - curSunIntensity) * k;
    curHemiIntensity += (targetHemiIntensity - curHemiIntensity) * k;
    curSunColor.lerp(targetSunColor, k);
    curSkyColor.lerp(targetSkyColor, k);
    curGroundColor.lerp(targetGroundColor, k);
  }

  // --- shadow camera follows the camera (player view), snapped to a
  // coarse grid so the shadow map does not shimmer while walking ---
  if (ctx.camera) {
    anchor.copy(ctx.camera.position);
  } else if (ctx.state.player && ctx.state.player.pos) {
    anchor.set(ctx.state.player.pos.x, 0, ctx.state.player.pos.z);
  } else {
    anchor.set(0, 0, 0);
  }
  anchor.x = Math.round(anchor.x / SHADOW_SNAP) * SHADOW_SNAP;
  anchor.z = Math.round(anchor.z / SHADOW_SNAP) * SHADOW_SNAP;
  anchor.y = 0;

  lightPos.copy(anchor).addScaledVector(curDir, SUN_DISTANCE);
  sun.position.copy(lightPos);
  sun.target.position.copy(anchor);

  sun.intensity = curSunIntensity;
  sun.color.copy(curSunColor);
  hemi.intensity = curHemiIntensity;
  hemi.color.copy(curSkyColor);
  hemi.groundColor.copy(curGroundColor);
}

export function dispose() {
  if (sceneRef) {
    if (sun) {
      sceneRef.remove(sun);
      sceneRef.remove(sun.target);
    }
    if (hemi) sceneRef.remove(hemi);
  }
  if (sun && sun.shadow.map) {
    sun.shadow.map.dispose();
    sun.shadow.map = null;
  }
  sun = null;
  hemi = null;
  sceneRef = null;
  rendererRef = null;
  appliedQuality = null;
  initialised = false;
}
