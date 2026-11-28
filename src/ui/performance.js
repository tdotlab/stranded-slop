// Performance — quality presets, FPS meter, auto quality scaling.
// Owns src/ui/performance.js only. No DOM, no per-frame allocation,
// no imports of other gameplay modules (state/bus come via ctx).
// Emits bus 'fps' { fps, quality } once per second for the HUD.
// See docs/CONTRACTS.md section 6 for the budgets this enforces.
//
// Quality presets (CONTRACTS.md §6):
//   high   pixelRatio min(dpr, 2),   shadows on  2048, fog far 700
//   medium pixelRatio min(dpr, 1.5), shadows on  1024, fog far 500
//   low    pixelRatio 1,              shadows off,      fog far 350
// Auto-scaling: fps < 25 sustained 5 s steps down one level (never
// below low); fps > 50 sustained 10 s steps back up one level, never
// above the quality the player started with.

// --- Presets: plain data, no allocation at runtime. ---
const ORDER = ['low', 'medium', 'high'];
const PRESETS = {
  high: { pixelRatioCap: 2, shadowMapSize: 2048, shadows: true, fogFar: 700 },
  medium: { pixelRatioCap: 1.5, shadowMapSize: 1024, shadows: true, fogFar: 500 },
  low: { pixelRatioCap: 1, shadowMapSize: 0, shadows: false, fogFar: 350 },
};

// --- Module state: module-level primitives only, reused every frame. ---
let renderer = null;
let scene = null;
let state = null;
let bus = null;
let dirLight = null; // cached single directional light, found once in init
let appliedQuality = null; // quality actually applied to the renderer
let startingQuality = 'high'; // ceiling for auto-raise; recorded in init
let disposed = false;
let frameCount = 0; // frames since last 1 s report
let reportAcc = 0; // seconds since last 1 s report
let lastFps = 0; // most recent measured fps (0 = not measured yet)
let lowTime = 0; // seconds fps has been continuously < 25
let highTime = 0; // seconds fps has been continuously > 50
let lightRetryAcc = 0; // seconds since last lazy light lookup

function isValidQuality(q) {
  return q === 'high' || q === 'medium' || q === 'low';
}

function qualityIndex(q) {
  // ORDER is ['low','medium','high']; indexOf on a 3-item array is fine
  // and allocates nothing.
  for (let i = 0; i < ORDER.length; i++) if (ORDER[i] === q) return i;
  return 2;
}

// Find the single directional light, once. Never throws: returns null
// when the scene has no such light yet (lighting module may still be a
// stub, or may init after us in a future registry order).
function findDirLight() {
  if (!scene || typeof scene.traverse !== 'function') return null;
  let found = null;
  try {
    scene.traverse(function (obj) {
      if (found) return;
      if (obj && (obj.isDirectionalLight === true || obj.type === 'DirectionalLight')) found = obj;
    });
  } catch (e) {
    console.warn('[perf] light lookup failed', e);
    return null;
  }
  return found;
}

// Apply a quality preset to the renderer / scene. Idempotent: a repeat
// call for the already-applied quality is a no-op (except re-applying
// the shadow size if the light has only just been found — see below).
// Never throws if the light is absent.
function applyQuality(quality) {
  if (!isValidQuality(quality)) quality = 'high';
  const preset = PRESETS[quality];
  const lightJustFound = !dirLight && findDirLight();
  if (lightJustFound) dirLight = lightJustFound;
  // Skip redundant work, but not when the light has just appeared and
  // still needs its shadow settings applied for this quality.
  if (quality === appliedQuality && !lightJustFound) return;

  if (renderer) {
    try {
      const dpr = (typeof globalThis !== 'undefined' && globalThis.devicePixelRatio) || 1;
      renderer.setPixelRatio(Math.min(dpr, preset.pixelRatioCap));
    } catch (e) {
      console.warn('[perf] setPixelRatio failed', e);
    }
    try {
      renderer.shadowMap.enabled = preset.shadows;
      if (renderer.shadowMap) renderer.shadowMap.needsUpdate = true;
    } catch (e) {
      console.warn('[perf] shadowMap toggle failed', e);
    }
  }

  if (dirLight) {
    try {
      dirLight.castShadow = preset.shadows;
      if (preset.shadows) {
        dirLight.shadow.mapSize.set(preset.shadowMapSize, preset.shadowMapSize);
        // Drop the old shadow map so the new size actually takes effect.
        if (dirLight.shadow.map) {
          dirLight.shadow.map.dispose();
          dirLight.shadow.map = null;
        }
      } else if (dirLight.shadow.map) {
        dirLight.shadow.map.dispose();
        dirLight.shadow.map = null;
      }
    } catch (e) {
      console.warn('[perf] light shadow setup failed', e);
    }
  }

  if (scene && scene.fog) {
    try {
      scene.fog.far = preset.fogFar; // near stays at main.js value (120)
    } catch (e) {
      console.warn('[perf] fog setup failed', e);
    }
  }

  appliedQuality = quality;
  if (state && state.settings) state.settings.quality = quality;
  console.log(
    '[perf] quality=' + quality +
    ' pixelRatioCap=' + preset.pixelRatioCap +
    ' shadows=' + (preset.shadows ? preset.shadowMapSize : 'off') +
    ' fogFar=' + preset.fogFar +
    (dirLight ? '' : ' (no directional light found yet)')
  );
}

export function init(ctx) {
  disposed = false;
  if (ctx) {
    renderer = ctx.renderer || null;
    scene = ctx.scene || null;
    state = ctx.state || null;
    bus = ctx.bus || null;
  }
  frameCount = 0;
  reportAcc = 0;
  lastFps = 0;
  lowTime = 0;
  highTime = 0;
  lightRetryAcc = 0;
  dirLight = null;
  appliedQuality = null;

  const requested = state && state.settings && state.settings.quality;
  startingQuality = isValidQuality(requested) ? requested : 'high';
  dirLight = findDirLight();
  applyQuality(startingQuality);
}

export function update(dt, ctx) {
  if (disposed || !renderer) return;
  // Refresh refs if a fresh ctx is passed (same objects in practice).
  if (ctx) {
    if (ctx.renderer) renderer = ctx.renderer;
    if (ctx.scene) scene = ctx.scene;
    if (ctx.state) state = ctx.state;
    if (ctx.bus) bus = ctx.bus;
  }
  if (typeof dt !== 'number' || !(dt > 0)) dt = 0;

  // Lazy light lookup: at most once per second, only until found.
  // Lighting may init after us, or still be a stub — never traverse
  // every frame and never throw if it is absent.
  if (!dirLight) {
    lightRetryAcc += dt;
    if (lightRetryAcc >= 1) {
      lightRetryAcc = 0;
      const found = findDirLight();
      if (found) {
        dirLight = found;
        // Re-apply so the newly found light gets this quality's shadows.
        const current = appliedQuality;
        appliedQuality = null;
        applyQuality(current || startingQuality);
      }
    }
  }

  // External quality change (e.g. a settings menu writing
  // state.settings.quality): pick it up and apply it. This also moves
  // the auto-raise ceiling only if the player raised it themselves —
  // no: the ceiling stays at the starting quality, per the task.
  const requested = state && state.settings && state.settings.quality;
  if (isValidQuality(requested) && requested !== appliedQuality) {
    applyQuality(requested);
    lowTime = 0;
    highTime = 0;
  }

  // --- FPS meter: accumulator only, no per-frame allocation. ---
  frameCount += 1;
  reportAcc += dt;

  // Sustained-fps timers run off the last measured fps, not the
  // in-progress second, so a single bad second cannot trigger a drop.
  if (lastFps > 0 && lastFps < 25) {
    lowTime += dt;
    highTime = 0;
  } else if (lastFps > 50) {
    highTime += dt;
    lowTime = 0;
  } else if (lastFps > 0) {
    lowTime = 0;
    highTime = 0;
  }

  if (lowTime >= 5) {
    const idx = qualityIndex(appliedQuality);
    if (idx > 0) {
      const next = ORDER[idx - 1];
      console.log('[perf] auto quality drop: ' + appliedQuality + ' -> ' + next +
        ' (fps=' + lastFps + ' sustained 5s)');
      applyQuality(next);
    }
    lowTime = 0;
    highTime = 0;
  } else if (highTime >= 10) {
    const idx = qualityIndex(appliedQuality);
    const ceiling = qualityIndex(startingQuality);
    if (idx < ceiling) {
      const next = ORDER[idx + 1];
      console.log('[perf] auto quality raise: ' + appliedQuality + ' -> ' + next +
        ' (fps=' + lastFps + ' sustained 10s)');
      applyQuality(next);
    }
    lowTime = 0;
    highTime = 0;
  }

  // --- Once-per-second report. ---
  if (reportAcc >= 1) {
    const interval = reportAcc;
    const fps = Math.round(frameCount / interval);
    lastFps = fps;
    let calls = 0;
    let tris = 0;
    try {
      if (renderer.info && renderer.info.render) {
        calls = renderer.info.render.calls || 0;
        tris = renderer.info.render.triangles || 0;
      }
    } catch (e) {
      // renderer.info is best-effort telemetry; never break the loop.
    }
    console.log('[perf] fps=' + fps + ' calls=' + calls + ' tris=' + tris +
      ' quality=' + appliedQuality);
    // One object literal per second (not per frame) for the HUD event.
    if (bus && typeof bus.emit === 'function') {
      bus.emit('fps', { fps: fps, quality: appliedQuality });
    }
    frameCount = 0;
    reportAcc -= 1;
    if (reportAcc < 0) reportAcc = 0;
  }
}

export function dispose() {
  // Stop measuring only. Leave the renderer in its last applied state
  // (do not restore pixelRatio / shadows — another owner may rely on
  // them, and there is nothing destructive to undo). No listeners or
  // timers were registered, so there is nothing to unsubscribe.
  disposed = true;
  renderer = null;
  scene = null;
  state = null;
  bus = null;
  dirLight = null;
}
