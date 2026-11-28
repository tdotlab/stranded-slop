// Player: first-person controller — WASD + pointer-lock mouse look,
// Shift sprint (stamina), Space jump (gravity, terrain landing),
// swim/slow in water, terrain-grounded camera at eye height 1.7 m.
// Talks to other modules ONLY via state + bus. No other module imports.
// Owned by the Player builder (docs/OWNERS.md).
import { getHeight } from '../world/terrain.js';
import { clamp } from '../core/utils.js';

// ---- Tuning (metres / seconds) ----
const EYE_HEIGHT = 1.7;        // camera above feet on land
const SWIM_EYE_HEIGHT = 0.45;  // camera above sea level while swimming
const SEA_LEVEL = 0;
const WALK_SPEED = 4;          // m/s
const SPRINT_SPEED = 7;        // m/s
const SWIM_SPEED = 2;          // m/s in water
const WADE_SPEED = 2.2;        // m/s in shallows (ground 0..0.6 m)
const WADE_DEPTH = 0.6;        // ground height below this counts as wading
const JUMP_VELOCITY = 4.6;     // m/s initial vertical velocity
const GRAVITY = 12;            // m/s^2
const STAMINA_DRAIN = 12;      // per second while sprinting
const STAMINA_REGEN = 10;      // per second while not sprinting
const BOUND = 500;             // island bounds, x/z clamped to [-500, 500]
const PITCH_LIMIT = 1.553;     // ~89 degrees
const LOOK_SPEED = 0.0022;     // radians per pixel at sensitivity 1.0
const STEP_DISTANCE = 2.2;     // metres travelled per footstep event

// ---- Module state (reused, no per-frame allocation) ----
let ctxRef = null;
let yaw = 0;                   // radians, 0 = facing -Z (spawn looks inland)
let pitch = 0;                 // radians, clamped to +/-89 deg
let vy = 0;                    // vertical velocity (jump)
let yOff = 0;                  // feet height above terrain (jump arc)
let airborne = false;
let stepAccum = 0;             // distance since last footstep event
const keys = Object.create(null);
const _move = { x: 0, z: 0 };  // reused wish-direction (world space)
const _footstepPayload = { pos: { x: 0, z: 0 } };

// Pause flag (ITERATION2 §1): Rocky adds `state.paused` (default false)
// to gameState.js; main.js passes dt=0 to every module while paused.
// Guard tolerates the flag not existing yet (undefined = not paused).
function isPaused() {
  return !!(ctxRef && ctxRef.state && ctxRef.state.paused);
}

function onKeyDown(e) {
  if (e.code === 'Space') e.preventDefault(); // don't scroll the page
  // Pause guard: never record input while paused. A Space press queued
  // during pause must not fire a jump on resume.
  if (isPaused()) return;
  keys[e.code] = true;
}
function onKeyUp(e) {
  keys[e.code] = false;
}
function onMouseMove(e) {
  // Pause guard: no look rotation while paused (event-driven, not dt-based,
  // so the update() dt guard below cannot cover it).
  if (isPaused()) return;
  // Pointer lock is requested on canvas click / Play flow in main.js.
  // Only rotate while the pointer is locked to this document.
  if (!document.pointerLockElement) return;
  const sens = (ctxRef && ctxRef.state.settings.sensitivity) || 1;
  yaw -= e.movementX * LOOK_SPEED * sens;
  pitch = clamp(pitch - e.movementY * LOOK_SPEED * sens, -PITCH_LIMIT, PITCH_LIMIT);
}

export function init(ctx) {
  ctxRef = ctx;
  // Spawn: respect state.player.pos (0, z=138, 18m south of the wreck). Face inland (-Z).
  yaw = 0;
  pitch = 0;
  vy = 0;
  yOff = 0;
  airborne = false;
  stepAccum = 0;
  for (const k in keys) keys[k] = false;

  ctx.camera.rotation.order = 'YXZ';
  const p = ctx.state.player.pos;
  const groundY = getHeight(p.x, p.z);
  ctx.camera.position.set(p.x, groundY + EYE_HEIGHT, p.z);
  ctx.camera.rotation.set(pitch, yaw, 0);

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  document.addEventListener('mousemove', onMouseMove);
}

export function update(dt, ctx) {
  dt = Math.min(dt, 0.05); // contract: dt clamped to 0.05 max
  // Pause no-op (ITERATION2 §1): main.js passes dt=0 while paused.
  // Explicit early return — do not rely on dt=0 multiplying to zero.
  // Covers movement, sprint stamina drain/regen, jump latching, gravity,
  // and the footstep accumulator below, none of which may advance.
  // Also drops any Space held into the pause, so a jump queued while
  // paused (or held from before the pause) cannot fire on resume.
  // No wall clock is read anywhere in this module.
  if (dt <= 0) {
    keys.Space = false;
    return;
  }
  const player = ctx.state.player;
  if (!player.alive) return;

  const pos = player.pos;
  const groundY = getHeight(pos.x, pos.z);
  const inDeepWater = groundY < SEA_LEVEL;      // terrain below sea level
  const inWater = groundY < WADE_DEPTH;         // wading or swimming

  // ---- Wish direction from WASD, relative to yaw ----
  let ix = 0, iz = 0;
  if (keys.KeyW || keys.ArrowUp) iz -= 1;
  if (keys.KeyS || keys.ArrowDown) iz += 1;
  if (keys.KeyA || keys.ArrowLeft) ix -= 1;
  if (keys.KeyD || keys.ArrowRight) ix += 1;
  const moving = ix !== 0 || iz !== 0;
  if (moving) {
    const len = Math.hypot(ix, iz);
    ix /= len; iz /= len;
  }
  // Rotate input by yaw: forward (-Z at yaw 0) -> world space.
  // move = right * ix + forward * (-iz), right = (cos, -sin), forward = (-sin, -cos)
  const sin = Math.sin(yaw), cos = Math.cos(yaw);
  _move.x = ix * cos + iz * sin;
  _move.z = -ix * sin + iz * cos;

  // ---- Speed: sprint / walk / wade / swim ----
  const wantSprint = (keys.ShiftLeft || keys.ShiftRight) && moving && !inDeepWater;
  const sprinting = wantSprint && player.stamina > 0;
  let speed = WALK_SPEED;
  if (inDeepWater) speed = SWIM_SPEED;
  else if (inWater) speed = WADE_SPEED;
  else if (sprinting) speed = SPRINT_SPEED;

  // ---- Stamina: drain while sprinting, regen otherwise ----
  if (sprinting) {
    player.stamina = clamp(player.stamina - STAMINA_DRAIN * dt, 0, 100);
  } else {
    player.stamina = clamp(player.stamina + STAMINA_REGEN * dt, 0, 100);
  }

  // ---- Horizontal movement + island bounds ----
  if (moving) {
    pos.x = clamp(pos.x + _move.x * speed * dt, -BOUND, BOUND);
    pos.z = clamp(pos.z + _move.z * speed * dt, -BOUND, BOUND);
  }

  // ---- Jump / gravity / landing (no jumping out of deep water) ----
  // Water state re-checked at the post-move position.
  const newGroundY = getHeight(pos.x, pos.z);
  const deepWaterNow = newGroundY < SEA_LEVEL;
  if (!deepWaterNow && keys.Space && !airborne && yOff <= 0) {
    vy = JUMP_VELOCITY;
    airborne = true;
  }
  if (airborne) {
    vy -= GRAVITY * dt;
    yOff += vy * dt;
    if (yOff <= 0) {
      yOff = 0;
      vy = 0;
      airborne = false;
    }
  } else {
    yOff = 0;
  }
  // Swimming: feet stay in the water, camera just above the surface.
  // Never let the player fall through the terrain or below the seabed.
  if (deepWaterNow) {
    airborne = false;
    vy = 0;
    yOff = 0;
  }

  // ---- Camera: eye height above ground (or water surface when swimming) ----
  const camY = deepWaterNow
    ? SEA_LEVEL + SWIM_EYE_HEIGHT
    : newGroundY + yOff + EYE_HEIGHT;
  ctx.camera.position.set(pos.x, camY, pos.z);
  ctx.camera.rotation.set(pitch, yaw, 0);

  // ---- Footsteps: throttled by distance, ground only, not every frame ----
  if (moving && !airborne && !deepWaterNow) {
    stepAccum += speed * dt;
    if (stepAccum >= STEP_DISTANCE) {
      stepAccum = 0;
      _footstepPayload.pos.x = pos.x;
      _footstepPayload.pos.z = pos.z;
      ctx.bus.emit('footstep', _footstepPayload);
    }
  } else {
    stepAccum = 0;
  }
}

export function dispose() {
  window.removeEventListener('keydown', onKeyDown);
  window.removeEventListener('keyup', onKeyUp);
  document.removeEventListener('mousemove', onMouseMove);
  ctxRef = null;
}
