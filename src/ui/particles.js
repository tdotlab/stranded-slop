// Particles / VFX — src/ui/particles.js
// Pooled THREE.Points systems. No per-frame allocation: all buffers are
// pre-allocated Float32Arrays, dead particles are recycled in place, and
// update() reuses module-level temps only. No DOM, no external assets —
// the soft-dot sprite is generated on an offscreen canvas in-code.
// No cross-module imports: world state is read only via ctx.state / ctx.bus.
//
// Systems (5 draw calls total, one Points object each):
//   bursts  (512) — event bursts: wood/stone chips, leaf puffs, hit sparks, craft sparkles
//   fire    (256) — campfire flames (rising orange/yellow, flicker)
//   smoke   (128) — campfire smoke (grey, slow rise + drift, grows as it rises)
//   signal  (256) — signal-fire column (taller, faster, larger than campfire fire)
//   splashes(256) — rain/storm ground splashes near the player
//
// KNOWN LIMITS (approximations forced by the no-cross-module-import rule):
//   * Campfire position: read from state.world.campfirePos when present
//     (Inventory records it at craft time), falling back to anchoring at
//     the player position when the flag first turns on. If neither is
//     available the fire stays at the old anchor.
//   * Ground height: no terrain.getHeight() access, and main.js ctx carries
//     no terrain handle (ctx is { scene, camera, renderer, state, bus,
//     assets, clock }), so rain splashes and the fire base use
//     camera.y - 1.6 as the ground level. Correct on flat ground near the
//     player, wrong on steep slopes / hills.
import * as THREE from 'three';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const POOL = { bursts: 512, fire: 256, smoke: 128, signal: 256, splashes: 256 };
const GRAVITY = 9.8;
const HIDDEN_Y = -999; // dead particles park here (never removed from the buffer)

// ---------------------------------------------------------------------------
// Module state (allocated once in init, never in update)
// ---------------------------------------------------------------------------
let scene = null;
let camera = null;
let state = null;
let bus = null;
let unsubs = [];
let spriteTex = null;
let systems = null; // { bursts, fire, smoke, signal, splashes }
let fireAnchor = null; // { x, y, z } captured when hasCampfire first becomes true
let signalAnchor = null; // { x, y, z } captured when signalLit first becomes true
let hadCampfire = false;
let hadSignal = false;
let elapsed = 0;
// Spawn-rate accumulators (fractional spawns carried across frames).
let fireAcc = 0;
let smokeAcc = 0;
let signalAcc = 0;
let splashAcc = 0;
// Module-level temps — the only scratch values update() may use.
const tmpColor = { r: 1, g: 1, b: 1 };
const tmpOrigin = { x: 0, y: 0, z: 0 };

// ---------------------------------------------------------------------------
// Soft-dot sprite (procedural, generated once on an offscreen canvas)
// ---------------------------------------------------------------------------
function makeSpriteTexture() {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.4, 'rgba(255,255,255,0.8)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  return tex;
}

// ---------------------------------------------------------------------------
// One pooled Points system
// ---------------------------------------------------------------------------
function createSystem(count, blending) {
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const alphas = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    positions[i * 3 + 1] = HIDDEN_Y;
    alphas[i] = 0;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
  geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  geo.setAttribute('aAlpha', new THREE.BufferAttribute(alphas, 1));
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 1000);
  const mat = new THREE.ShaderMaterial({
    uniforms: { map: { value: spriteTex } },
    vertexShader: [
      'attribute vec3 aColor;',
      'attribute float aSize;',
      'attribute float aAlpha;',
      'varying vec3 vColor;',
      'varying float vAlpha;',
      'void main() {',
      '  vColor = aColor;',
      '  vAlpha = aAlpha;',
      '  vec4 mv = modelViewMatrix * vec4(position, 1.0);',
      '  gl_PointSize = aSize * (240.0 / max(0.1, -mv.z));',
      '  gl_Position = projectionMatrix * mv;',
      '}'
    ].join('\n'),
    fragmentShader: [
      'uniform sampler2D map;',
      'varying vec3 vColor;',
      'varying float vAlpha;',
      'void main() {',
      '  vec4 tex = texture2D(map, gl_PointCoord);',
      '  gl_FragColor = vec4(vColor, tex.a * vAlpha);',
      '  if (gl_FragColor.a < 0.01) discard;',
      '}'
    ].join('\n'),
    transparent: true,
    depthWrite: false,
    blending: blending || THREE.NormalBlending
  });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false; // positions move; bounding sphere is set wide instead
  return {
    points, geo, mat, count,
    positions, colors, sizes, alphas,
    vel: new Float32Array(count * 3),
    life: new Float32Array(count),
    maxLife: new Float32Array(count),
    baseSize: new Float32Array(count),
    grav: new Float32Array(count), // per-particle gravity multiplier
    drag: new Float32Array(count),
    phase: new Float32Array(count), // flicker phase
    cursor: 0,
    live: 0
  };
}

// Spawn one particle into a system, recycling the next slot (ring cursor).
// Finds a dead slot first; if the pool is full it overwrites the oldest slot.
function spawn(sys, x, y, z, vx, vy, vz, life, size, r, g, b, grav, drag) {
  let idx = -1;
  for (let n = 0; n < sys.count; n++) {
    const i = (sys.cursor + n) % sys.count;
    if (sys.life[i] <= 0) { idx = i; break; }
  }
  if (idx < 0) idx = sys.cursor; // pool full: steal the oldest slot
  sys.cursor = (idx + 1) % sys.count;
  const i3 = idx * 3;
  sys.positions[i3] = x;
  sys.positions[i3 + 1] = y;
  sys.positions[i3 + 2] = z;
  sys.vel[i3] = vx;
  sys.vel[i3 + 1] = vy;
  sys.vel[i3 + 2] = vz;
  sys.colors[i3] = r;
  sys.colors[i3 + 1] = g;
  sys.colors[i3 + 2] = b;
  sys.life[idx] = life;
  sys.maxLife[idx] = life;
  sys.baseSize[idx] = size;
  sys.sizes[idx] = size;
  sys.alphas[idx] = 1;
  sys.grav[idx] = grav;
  sys.drag[idx] = drag;
  sys.phase[idx] = Math.random() * 6.283;
  sys.live++;
}

// Burst of n particles from one origin with randomised directions.
function spawnBurst(sys, x, y, z, n, speed, up, life, size, r, g, b, grav, drag, jitter) {
  for (let k = 0; k < n; k++) {
    const a = Math.random() * 6.283;
    const sp = speed * (0.4 + Math.random() * 0.8);
    const vx = Math.cos(a) * sp;
    const vz = Math.sin(a) * sp;
    const vy = up * (0.5 + Math.random());
    const j = jitter || 0;
    spawn(sys, x, y, z,
      vx, vy, vz,
      life * (0.6 + Math.random() * 0.7),
      size * (0.7 + Math.random() * 0.6),
      Math.min(1, r + (Math.random() - 0.5) * j),
      Math.min(1, g + (Math.random() - 0.5) * j),
      Math.min(1, b + (Math.random() - 0.5) * j),
      grav, drag);
  }
}

// Player position helpers (fall back to camera when state is unavailable).
function playerPos(out) {
  if (state && state.player && state.player.pos) {
    out.x = state.player.pos.x;
    out.z = state.player.pos.z;
  } else if (camera) {
    out.x = camera.position.x;
    out.z = camera.position.z;
  } else {
    out.x = 0;
    out.z = 0;
  }
  return out;
}
function groundY() {
  // Approximation: eye height is ~1.6 m above the ground. See KNOWN LIMITS.
  return camera ? camera.position.y - 1.6 : 0;
}

// Pause detection (iteration 2): the single pause flag is state.paused,
// enforced in main.js as dt = 0 — but this module must also freeze when it
// can see the pause directly, so it stays correct even if that enforcement
// has not landed yet. HUD today signals pause via timeScale = 0 (it sets
// state.time.timeScale in setPaused), so both signals count as paused.
function isPaused() {
  if (!state) return false;
  if (state.paused === true) return true;
  return !!(state.time && state.time.timeScale === 0);
}

// ---------------------------------------------------------------------------
// Bus event handlers
// ---------------------------------------------------------------------------
function onGather(payload) {
  if (!systems || isPaused()) return; // never spawn bursts while paused
  const p = payload || {};
  const origin = tmpOrigin;
  if (p.pos && typeof p.pos.x === 'number' && typeof p.pos.z === 'number') {
    origin.x = p.pos.x;
    origin.z = p.pos.z;
    origin.y = typeof p.pos.y === 'number' ? p.pos.y : groundY() + 1.0;
  } else {
    playerPos(origin);
    origin.y = groundY() + 1.0;
  }
  const low = state && state.settings && state.settings.quality === 'low';
  const scale = low ? 0.5 : 1;
  switch (p.type) {
    case 'wood':
      // Brown wood chips, arcing out and falling.
      spawnBurst(systems.bursts, origin.x, origin.y, origin.z,
        Math.round(22 * scale), 2.6, 2.2, 0.9, 0.55, 0.45, 0.28, 0.12, GRAVITY, 0.4, 0.15);
      break;
    case 'stone':
      // Grey stone chips, faster and shorter-lived.
      spawnBurst(systems.bursts, origin.x, origin.y, origin.z,
        Math.round(18 * scale), 3.2, 1.8, 0.7, 0.45, 0.55, 0.55, 0.58, GRAVITY, 0.3, 0.1);
      break;
    case 'fiber':
    case 'berries':
      // Green leaf puff, light and drifty (low gravity, high drag).
      spawnBurst(systems.bursts, origin.x, origin.y, origin.z,
        Math.round(16 * scale), 1.2, 1.0, 1.2, 0.7, 0.35, 0.65, 0.25, GRAVITY * 0.25, 1.6, 0.2);
      break;
    default:
      // Unknown gather type: small neutral puff rather than nothing.
      spawnBurst(systems.bursts, origin.x, origin.y, origin.z,
        Math.round(10 * scale), 1.5, 1.2, 0.8, 0.5, 0.8, 0.75, 0.6, GRAVITY * 0.5, 0.8, 0.1);
      break;
  }
}

function onDamage(payload) {
  if (!systems || isPaused()) return; // never spawn bursts while paused
  const origin = tmpOrigin;
  playerPos(origin);
  origin.y = groundY() + 1.2;
  const low = state && state.settings && state.settings.quality === 'low';
  // Red hit sparks bursting outward from the player.
  spawnBurst(systems.bursts, origin.x, origin.y, origin.z,
    low ? 12 : 24, 3.0, 1.5, 0.6, 0.5, 1.0, 0.15, 0.1, GRAVITY * 0.6, 0.2, 0.2);
}

function onCraft(payload) {
  if (!systems || isPaused()) return; // never spawn bursts while paused
  const origin = tmpOrigin;
  playerPos(origin);
  origin.y = groundY() + 1.0;
  const low = state && state.settings && state.settings.quality === 'low';
  // Small amber sparkle rising gently around the player.
  spawnBurst(systems.bursts, origin.x, origin.y, origin.z,
    low ? 8 : 16, 0.8, 1.6, 1.0, 0.45, 1.0, 0.7, 0.25, -GRAVITY * 0.15, 0.6, 0.15);
}

// Combat hit: bright impact sparks at the hit position, reusing the bursts
// system. Payload is { pos: { x, y, z }, amount, weapon, id, type }.
function onHit(payload) {
  if (!systems || isPaused()) return; // never spawn bursts while paused
  const p = payload || {};
  const origin = tmpOrigin;
  if (p.pos && typeof p.pos.x === 'number' && typeof p.pos.z === 'number') {
    origin.x = p.pos.x;
    origin.z = p.pos.z;
    origin.y = typeof p.pos.y === 'number' ? p.pos.y : groundY() + 1.2;
  } else {
    playerPos(origin);
    origin.y = groundY() + 1.2;
  }
  const low = state && state.settings && state.settings.quality === 'low';
  // Amber-white impact sparks, short-lived.
  spawnBurst(systems.bursts, origin.x, origin.y, origin.z,
    low ? 10 : 20, 3.5, 2.0, 0.5, 0.5, 1.0, 0.75, 0.3, GRAVITY * 0.5, 0.2, 0.2);
}

// ---------------------------------------------------------------------------
// Module interface (CONTRACTS.md section 2)
// ---------------------------------------------------------------------------
export function init(ctx) {
  scene = ctx.scene;
  camera = ctx.camera;
  state = ctx.state;
  bus = ctx.bus;
  spriteTex = makeSpriteTexture();
  systems = {
    bursts: createSystem(POOL.bursts, THREE.AdditiveBlending),
    fire: createSystem(POOL.fire, THREE.AdditiveBlending),
    smoke: createSystem(POOL.smoke, THREE.NormalBlending),
    signal: createSystem(POOL.signal, THREE.AdditiveBlending),
    splashes: createSystem(POOL.splashes, THREE.NormalBlending)
  };
  for (const key in systems) scene.add(systems[key].points);
  if (bus) {
    unsubs.push(bus.on('gather', onGather));
    unsubs.push(bus.on('damage', onDamage));
    unsubs.push(bus.on('craft', onCraft));
    unsubs.push(bus.on('hit', onHit));
  }
}

function advanceSystem(sys, dt, opts) {
  // opts: { rise, grow, flicker, fadeIn } — behaviour flags for this system.
  const pos = sys.positions;
  const vel = sys.vel;
  const life = sys.life;
  const maxLife = sys.maxLife;
  const sizes = sys.sizes;
  const alphas = sys.alphas;
  const baseSize = sys.baseSize;
  const grav = sys.grav;
  const drag = sys.drag;
  const phase = sys.phase;
  let live = 0;
  for (let i = 0; i < sys.count; i++) {
    if (life[i] <= 0) continue;
    life[i] -= dt;
    const i3 = i * 3;
    if (life[i] <= 0) {
      pos[i3 + 1] = HIDDEN_Y;
      alphas[i] = 0;
      sizes[i] = 0;
      continue;
    }
    live++;
    // Drag then gravity, then integrate.
    const d = 1 - drag[i] * dt;
    vel[i3] *= d;
    vel[i3 + 2] *= d;
    vel[i3 + 1] -= grav[i] * dt;
    if (opts && opts.rise) vel[i3 + 1] += opts.rise * dt; // buoyant lift (fire/smoke)
    pos[i3] += vel[i3] * dt;
    pos[i3 + 1] += vel[i3 + 1] * dt;
    pos[i3 + 2] += vel[i3 + 2] * dt;
    // Fade over life: quick fade-in, long fade-out.
    const t = 1 - life[i] / maxLife[i]; // 0 at birth, 1 at death
    let a = t < 0.15 ? t / 0.15 : 1 - (t - 0.15) / 0.85;
    // Flicker: size/opacity noise so flames shimmer instead of pulsing evenly.
    let s = baseSize[i];
    if (opts && opts.flicker) {
      const w = Math.sin(elapsed * 11 + phase[i]) * 0.5 + Math.sin(elapsed * 23 + phase[i] * 2.7) * 0.5;
      s = baseSize[i] * (1 + w * 0.25);
      a *= 0.75 + w * 0.25;
    }
    if (opts && opts.grow) s = baseSize[i] * (1 + t * 2.2); // smoke expands as it rises
    sizes[i] = s;
    alphas[i] = a < 0 ? 0 : a > 1 ? 1 : a;
  }
  sys.live = live;
  sys.geo.attributes.position.needsUpdate = true;
  sys.geo.attributes.aColor.needsUpdate = true;
  sys.geo.attributes.aSize.needsUpdate = true;
  sys.geo.attributes.aAlpha.needsUpdate = true;
}

export function update(dt, ctx) {
  if (!systems) return;
  if (ctx) {
    if (ctx.state) state = ctx.state;
    if (ctx.camera) camera = ctx.camera;
  }
  if (!state) return;
  // Pause freeze (iteration 2): no positions, spawn timers, lifetimes or
  // the flicker clock advance while paused. This covers both the future
  // main.js dt = 0 enforcement and a directly visible pause (state.paused
  // or timeScale = 0) if that enforcement has not landed yet.
  if (isPaused()) return;
  if (!(dt > 0)) return;
  elapsed += dt;
  const low = state.settings && state.settings.quality === 'low';
  const rateScale = low ? 0.5 : 1;

  // --- Persistent emitters: campfire -------------------------------------
  const campfire = state.flags && state.flags.hasCampfire;
  const campfirePos = state.world && state.world.campfirePos;
  if (campfire && campfirePos &&
      typeof campfirePos.x === 'number' && typeof campfirePos.z === 'number') {
    // Preferred anchor: the position Inventory recorded at craft time.
    // Re-anchor if it moved (e.g. a fresh craft after a load).
    if (!fireAnchor) fireAnchor = { x: 0, y: 0, z: 0 };
    if (Math.abs(fireAnchor.x - campfirePos.x) > 0.5 ||
        Math.abs(fireAnchor.z - campfirePos.z) > 0.5) {
      fireAnchor.x = campfirePos.x;
      fireAnchor.z = campfirePos.z;
      fireAnchor.y = groundY();
    }
  } else if (campfire && !hadCampfire) {
    // Fallback (no position recorded, e.g. an older save): anchor at the
    // player position the first time the flag turns on.
    fireAnchor = { x: 0, y: 0, z: 0 };
    playerPos(fireAnchor);
    fireAnchor.y = groundY();
  }
  hadCampfire = !!campfire;
  if (campfire && fireAnchor) {
    fireAcc += dt * 70 * rateScale;
    while (fireAcc >= 1) {
      fireAcc -= 1;
      const a = Math.random() * 6.283;
      const r = Math.random() * 0.35;
      // Orange-yellow flame particle, rising fast, short life.
      tmpColor.r = 1.0;
      tmpColor.g = 0.45 + Math.random() * 0.4;
      tmpColor.b = 0.08;
      spawn(systems.fire,
        fireAnchor.x + Math.cos(a) * r, fireAnchor.y + 0.1, fireAnchor.z + Math.sin(a) * r,
        (Math.random() - 0.5) * 0.3, 1.6 + Math.random() * 1.2, (Math.random() - 0.5) * 0.3,
        0.5 + Math.random() * 0.5, 0.9 + Math.random() * 0.7,
        tmpColor.r, tmpColor.g, tmpColor.b, -GRAVITY * 0.12, 0.4);
    }
    smokeAcc += dt * 14 * rateScale;
    while (smokeAcc >= 1) {
      smokeAcc -= 1;
      const a = Math.random() * 6.283;
      tmpColor.r = 0.32;
      tmpColor.g = 0.32;
      tmpColor.b = 0.34;
      spawn(systems.smoke,
        fireAnchor.x + Math.cos(a) * 0.2, fireAnchor.y + 0.9, fireAnchor.z + Math.sin(a) * 0.2,
        (Math.random() - 0.5) * 0.4 + 0.25, 1.0 + Math.random() * 0.6, (Math.random() - 0.5) * 0.4,
        2.5 + Math.random() * 1.5, 0.8 + Math.random() * 0.5,
        tmpColor.r, tmpColor.g, tmpColor.b, -GRAVITY * 0.05, 0.15);
    }
  }

  // --- Persistent emitters: signal fire -----------------------------------
  const signal = state.flags && state.flags.signalLit;
  if (signal && !hadSignal) {
    signalAnchor = { x: 0, y: 0, z: 0 };
    if (fireAnchor) {
      signalAnchor.x = fireAnchor.x;
      signalAnchor.y = fireAnchor.y;
      signalAnchor.z = fireAnchor.z;
    } else {
      playerPos(signalAnchor);
      signalAnchor.y = groundY();
    }
  }
  hadSignal = !!signal;
  if (signal && signalAnchor) {
    signalAcc += dt * 130 * rateScale;
    while (signalAcc >= 1) {
      signalAcc -= 1;
      const a = Math.random() * 6.283;
      const r = Math.random() * 0.8;
      tmpColor.r = 1.0;
      tmpColor.g = 0.35 + Math.random() * 0.45;
      tmpColor.b = 0.05;
      spawn(systems.signal,
        signalAnchor.x + Math.cos(a) * r, signalAnchor.y + 0.1, signalAnchor.z + Math.sin(a) * r,
        (Math.random() - 0.5) * 0.5, 3.5 + Math.random() * 2.5, (Math.random() - 0.5) * 0.5,
        0.9 + Math.random() * 0.9, 1.6 + Math.random() * 1.2,
        tmpColor.r, tmpColor.g, tmpColor.b, -GRAVITY * 0.1, 0.25);
    }
  }

  // --- Rain / storm splashes ----------------------------------------------
  const weather = state.world && state.world.weather;
  const raining = weather === 'rain' || weather === 'storm';
  if (raining) {
    const origin = tmpOrigin;
    playerPos(origin);
    const gy = groundY();
    splashAcc += dt * (weather === 'storm' ? 26 : 14) * rateScale;
    while (splashAcc >= 1) {
      splashAcc -= 1;
      const a = Math.random() * 6.283;
      const r = 2 + Math.random() * 10;
      const sx = origin.x + Math.cos(a) * r;
      const sz = origin.z + Math.sin(a) * r;
      // Tiny upward spray of pale droplets at ground level.
      spawnBurst(systems.splashes, sx, gy + 0.05, sz,
        3, 0.5, 1.4, 0.35, 0.3, 0.75, 0.85, 0.95, GRAVITY, 0.2, 0.1);
    }
  }

  // --- Advance all systems --------------------------------------------------
  advanceSystem(systems.bursts, dt, null);
  advanceSystem(systems.fire, dt, { rise: 1.2, flicker: true });
  advanceSystem(systems.smoke, dt, { rise: 0.6, grow: true });
  advanceSystem(systems.signal, dt, { rise: 2.0, flicker: true });
  advanceSystem(systems.splashes, dt, null);
}

export function dispose() {
  for (let i = 0; i < unsubs.length; i++) {
    try { unsubs[i](); } catch (e) { /* already gone */ }
  }
  unsubs = [];
  if (systems && scene) {
    for (const key in systems) {
      const sys = systems[key];
      scene.remove(sys.points);
      sys.geo.dispose();
      sys.mat.dispose();
    }
  }
  if (spriteTex) spriteTex.dispose();
  systems = null;
  spriteTex = null;
  scene = null;
  camera = null;
  state = null;
  bus = null;
  fireAnchor = null;
  signalAnchor = null;
  hadCampfire = false;
  hadSignal = false;
  fireAcc = 0;
  smokeAcc = 0;
  signalAcc = 0;
  splashAcc = 0;
}
