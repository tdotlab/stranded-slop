// Animals — deer, rabbits, wolves, fish. Procedural low-poly only, no textures.
// GLB hero models (deer/rabbit/wolf) are consumed via ctx.assets.getModel
// (ITERATION3 §3) and extracted PER MATERIAL into InstancedMeshes — one
// InstancedMesh per material, same pattern Vegetation landed in iteration 2
// (extractMergedGeometries / makeGlbInstancedMeshes), so fur/belly/eye
// materials survive. The swap is gated by USE_GLB_MODELS below: it stays
// false (primitives render) until the GLB versions are browser-verified
// (verify-iteration3.py check 2), then the lead flips it. getModel resolves
// null when a manifest entry / file is missing, so a missing model simply
// leaves the primitives in place — never delete the working game to make
// room for models that are not there yet.
//
// GLB AUTHORING CONTRACT (for the Blender/World stream — read before
// changing the models, not the code):
//   * Model the animal facing -Y in Blender (Blender forward). The glTF
//     exporter maps that to +Z, and GLB_YAW_OFFSET below rotates +Z onto
//     +X, the forward the primitive builders and the AI heading use. If a
//     model is authored facing a different axis, change that ONE constant.
//   * White base colour; the texture map carries the colour (CONTRACTS §5).
//     A part with no map keeps its authored flat colour.
//   * Keep materials few: fur / belly / eye (<= 3). The swap never creates
//     more InstancedMeshes across deer+rabbit+wolf than the 9 primitive
//     meshes they replace (shared budget — a kind may use slack another
//     kind saved, e.g. deer GLB 3 < prim 4 frees one for rabbit's 3).
//     Extra materials are folded into the largest part with a warning,
//     so the draw-call budget holds.
//   * Uniform scale is derived from the model's bounding-box height vs
//     GLB_TARGET_HEIGHT, so proportions are preserved; only the height
//     is matched to the primitive footprint.
//   * A GLB animal is one rigid body per material: there is no separate
//     head/leg articulation. Grazing is a whole-body pitch (see
//     writeAnimalInstances), hopping is a whole-body bounce. Antlers, if
//     the model has them, show on every deer — the per-deer stag/does
//     distinction exists only on the primitive path.
//
// COUNTS (fixed, seeded — see spawn section below)
//   deer 8 | rabbits 12 | wolves 4 | fish 10  (= 34 animals)
//
// DRAW CALLS: one InstancedMesh per body part, not per animal:
//   deer body/head/legs/antlers (4) + rabbit body/ears (2) +
//   wolf body/head/legs (3) + fish body (1) = 10 draw calls total.
//   Antlers are 2 instances per deer (16 slots); does get a zero-scale matrix.
//   Ears are 2 instances per rabbit (24 slots).
//   Swapped to GLB: deer+rabbit+wolf <= 9 total (shared budget, see
//   glbMeshAllowance), fish still 1 — total stays <= 10 on every
//   quality. No net draw calls added on low.
//
// SPAWNING (seeded, never Math.random)
//   Spawn RNG: mulberry32(1337 + speciesOffset) — deer +11, rabbit +22,
//   wolf +33, fish +44. Runtime AI decisions use mulberry32(1337 + 999).
//   Every land animal is placed with getHeight(x, z) from terrain.js:
//     deer   forest/meadow, height 2–25, radius <= 420
//     rabbit meadow,        height 2–15, radius <= 420
//     wolf   rocky hills, one pack den (height >= 18) with members
//            within ~30 m (height >= 12), radius <= 420
//     fish   sea shallows,  ring radius 488–500 where getHeight is ~0–0.5,
//            y = -0.35 (just below sea level y=0). There is no inland pond
//            in terrain.js, so fish live only in the shore shallows.
//   Each spawn tries up to 60 seeded candidates and keeps the best one
//   (closest to the target band), so init never blocks on a heavy loop.
//
// AI — simple state machine per animal, no pathfinding:
//   deer   idle / graze (head lowers) / wander / flee (player < 18 m, 5.5 m/s)
//          / alert (stands and watches the player after a flee, 1.5–3 s)
//   rabbit idle / wander (hopping) / flee (player < 8 m, 4.5 m/s, hop via sine)
//   wolf   day: idle / wander near its hill den (height >= 12), never chases
//          night: chase player in range 60 m at 4.8 m/s, bite at < 1.8 m
//          night, in a pack: a wolf that sees the player rallies pack-mates
//          within 45 m, and the pack rings the player on flank offsets
//          instead of stacking on one point
//          night, near firelight: wolves will not enter the campfire light
//          radius (12 m around state.world.campfirePos). If the player is
//          inside the light the pack prowls the edge of the circle; a wolf
//          whose chase would carry it into the light peels off and prowls
//          tangentially instead. Prowling wolves never bite.
//   fish   swim (small circular loops around an orbit centre) / flee slowly
//          (player < 6 m, 1.5 m/s, stays in the shallows ring)
//   Land animals probe the terrain 2.5 m ahead each move: if the ground
//   ahead is sea (h < 0.8), too high (h > 32) or too steep (|dh| > 4 m)
//   they turn away instead of walking into it. Every frame each animal's
//   y is reset to getHeight(x, z) + body offset, so none fall through ground.
//
// WOLVES / NIGHT (GAME_DESIGN: wolf bite = 15 damage)
//   Night is hour >= 19 or hour < 6 (from state.time.hour). update() sets
//   state.world.wolvesActive = isNight every frame. Wolves chase and bite
//   ONLY at night. Bite: bus.emit('damage', { amount: 15, source: 'wolf' })
//   with a per-wolf cooldown of 1.5 s between bites. That payload has no
//   `target` field, so it is player-directed and this module's own damage
//   listener ignores it (see below).
//
// SNARES (ITERATION3 §4 — trap logic lives in Inventory/Combat, not here)
//   This module exposes what a snare needs via state/bus only:
//   * The 'animals' snapshot already carries every rabbit's live position,
//     state and alive flag — Inventory watches it to decide when a rabbit
//     is at a snare.
//   * To claim a catch, Inventory/Combat emits bus 'trap'
//     { type: 'snare', id: '<rabbit id>' }. This module catches only
//     rabbits, only if alive, and only while unpaused; the rabbit dies
//     through the normal kill path — WITHOUT a 'gather' emit (iteration 4:
//     a snare kill grants no meat at kill time; the snare's meat comes
//     only from Inventory's collect gather, so a snared rabbit yields
//     exactly 1 meat, never 2) — and the catch is confirmed with bus
//     'animalDied' { id, kind: 'rabbit', cause: 'snare' } so Inventory
//     can resolve its trap result. Placement-time 'trap' events carry no
//     animal id and are ignored here.
//   * ONE KILL PER ARMING (iteration 5, ITERATION5.md §3): Inventory
//     emits 'trap' {type:'snare'} for every lifecycle step — 'placed',
//     'caught', 'collected' — and onTrap used to kill the nearest live
//     rabbit on EVERY one of them (iteration-4 check 10: one snare
//     killed two rabbits). A snare is a single loop of fibre; it holds
//     one animal. onTrap now acts ONLY on result === 'caught' (the
//     position claim) — 'placed' and 'collected' kill nothing — so one
//     arming kills exactly one rabbit. The directed id claim above is a
//     single animal by construction and is likewise gated to a 'caught'
//     result (a result-less id claim is the legacy directed shape).
//   * A bow kill already works the same way via 'damage'
//     { target: 'animal', id, amount } — no snare-specific code needed
//     on the Combat side beyond emitting the 'trap' claim above.
//
// HOW COMBAT FINDS ANIMALS (no import of this module, no gameState.js edit)
//   1. `ctx.animals` — init() assigns the module's live snapshot array to
//      the shared ctx object that main.js passes to every module's update().
//      Combat can read ctx.animals in its own update(). It is the SAME
//      array object every frame, mutated in place (no per-frame allocation):
//      [{ id, kind, x, z, y, alive, state, hp }, ...] — x/z/y are current
//      positions, `state` is the AI state string, `hp` the remaining health.
//      An animal's id is e.g. 'deer-3', 'rabbit-7', 'wolf-1', 'fish-5'.
//      New states in iteration 3: 'alert' (deer, post-flee watch) and
//      'prowl' (wolf circling outside firelight). The shape is unchanged.
//   2. NEW bus event 'animals' — emitted (throttled, every 0.5 s) with that
//      same live snapshot array as payload. Combat / HUD can
//      bus.on('animals', list => ...) and must copy it if they keep it,
//      because the objects are mutated in place afterwards.
//      NOTE: 'animals' is a new event name — CONTRACTS.md section 4 needs
//      one line added for it (Systems Lead / Rocky to edit CONTRACTS.md;
//      this module may not edit docs).
//
// RAYCAST TAGGING (Combat mechanism B — combat.js header)
//   Every animal InstancedMesh carries userData.animal = { type, kind,
//   ids } where ids[instanceId] is that slot's animal id ('deer-3').
//   One mesh holds all animals of a kind, so a single static { id }
//   cannot name the instance a ray hit — Combat must resolve the id via
//   the raycast hit's instanceId (tag.ids[hit.instanceId]). Until Combat
//   does that one-line change, the tag carries no `id` field, so Combat
//   treats animal meshes as blocking geometry and falls through to the
//   bus-cone fallback, which still hits the right animal. A static `id`
//   would name the wrong animal (always the first of the kind) and a
//   static `health` would go stale — both are deliberately absent.
//
// HERO PATH (ITERATION4 §9 — one nearest deer + one nearest wolf as
// full GLTF groups with AnimationMixer; all other animals stay instanced;
// off on low quality — see the hero-path code section below).
//   * ANIMATIONS API GAP: ctx.assets.getModel(name) returns only a cloned
//     THREE.Group — the GLTF clips are lost. Rocky was asked to add
//     ctx.assets.getModelFull(name) -> { group, animations } to
//     modelLoader.js (Rocky-owned core file). This module codes
//     DEFENSIVELY against that API: getModelFull is used only when
//     typeof ctx.assets.getModelFull === 'function'; when it is absent
//     the hero path stays OFF and the instanced path renders (exactly
//     like the missing-model fallback — the game never breaks for a
//     missing API). The node harness mocks getModelFull, so the mixer
//     logic is testable without Rocky's edit.
//   * If getModelFull exists but the returned group has no skinned meshes
//     or the animations array is empty, the kind falls back to instanced
//     (console.warn once per kind, like the swap-failure path). That is
//     the live state with the CURRENT GLBs (TOOLTESTS §5: deer/wolf have
//     0 skins, 0 animations) — the hero path activates only once the
//     Blender rework (§9) ships skinned, animated GLBs.
//   * Selection: nearest ALIVE deer / wolf to the player, re-evaluated
//     at most every 2 s. When the hero changes, the old hero's group is
//     re-tagged to the new animal. While an animal is the hero, its
//     instanced slot renders ZERO-SCALE (writeAnimalInstances zeroes it,
//     the same way dead animals are hidden) and is restored when it
//     stops being the hero. A dead hero hides its group immediately
//     (killAnimal) and triggers re-selection.
//   * Mixers: one THREE.AnimationMixer per hero (2 max). mixer.update(dt)
//     runs in update() AFTER the pause guard (paused -> no advance, same
//     as everything else). Clip by behaviour state, matched
//     case-insensitively by name substring: deer graze -> 'graze', deer
//     moving (wander/flee) -> 'walk', deer idle/alert -> 'idle'; wolf
//     chase -> 'run' (fallback 'walk'), wolf wander/prowl -> 'walk',
//     wolf idle -> 'idle'. A missing wanted clip keeps the currently
//     playing action (never crash, never stop the mixer). Switches use
//     a 0.2 s fade-in/out when the action API supports it.
//   * RAYCAST TAGGING (Combat integration — combat.js resolveAnimalTag):
//     EVERY mesh in a hero group carries userData.animal = { type: kind,
//     kind, id: heroAnimal.id }. A hero group renders exactly ONE animal,
//     so a static id is CORRECT here (unlike on InstancedMesh, where the
//     tag carries per-instance ids instead). Re-tagged whenever the hero
//     changes. Without this, Combat's raycast would treat the hero's
//     body as blocking geometry and melee/arrows could not hit it by ray
//     (only the bus-cone fallback would work).
//   * DRAW CALLS (honest numbers, CONTRACTS §6 "+8 on high maximum"):
//     the shipped GLBs have deer 18 meshes / wolf 15 meshes (iteration-5
//     rework; the wolf was 14 in iteration 4) — two raw hero groups
//     would be 33 draw calls, over the +8 budget if rendered
//     mesh-per-mesh. Skinned meshes are NOT merged (that breaks
//     skinning). The path is implemented generically and the mesh counts
//     are reported (harness prints them from the GLB files;
//     getHeroDebug() exposes them live); the World/Blender rework may
//     reduce mesh counts, and QA measures the final number via
//     renderer.info — the traverse counter is degenerate (it returns 0
//     even when hero groups exist) and must never be used as the proxy.
//     No meshes are hidden to fake the budget.
//   * Hero groups are added to the scene with frustumCulled = false
//     (they roam the island, same as the instanced meshes) and are
//     removed + mixer-disposed in dispose(). The existing GLB instanced
//     swap (USE_GLB_MODELS) is untouched — the hero path sits on top
//     of it: the hero animal's instanced slot is zeroed, every other
//     animal of the kind renders instanced as today.
//   * Debug getter: getHeroDebug() -> per kind { animalId, clipName,
//     meshCount, visible, inScene } (null when no hero group) — for
//     the harness and QA's traverse checks.
//
// NIGHT / WOLF OBSERVABILITY (ITERATION4 §10 — new bus events; the
// CONTRACTS §4 logging for them is Rocky's job, already requested).
//   * 'howl' { x, z } — emitted once per nightfall, when the clock
//     CROSSES into night (prev hour < 19, current hour >= 19),
//     positioned at the wolf den. A crossing test, not an equality
//     test, so a clock jump 18 → 20 still howls. Consumed by Experience
//     (HUD/audio howl cue). NOTE (integration): Experience currently
//     listens for 'combat' {event:'rally'} / 'warning' {type:'rally'},
//     NOT 'howl' / 'packRally' — Rocky must pick the canonical names
//     at integration; these two events are the Systems side's.
//   * 'packRally' { x, z, count } — emitted when the per-frame
//     packHunting computation transitions false -> true at night
//     (x/z = the rallying wolf's position, count = number of alive
//     wolves). Re-arms only when packHunting goes false again (one emit
//     per rally, not per frame). Consumed by Experience (HUD warning).
//   * Debug getter: getWolfDen() -> a copy { x, z } of the den, or null
//     (same pattern as Vegetation's getLooseStoneNodes) — QA's fallback
//     for the deterministic wolf shot.
//
// DEATH / REMOVAL — integration point with Combat (payload shape defined here)
//   This module listens for bus 'damage' payloads shaped:
//     { target: 'animal', id: '<animal id>', amount: <number> }
//   (player damage is { amount, source } with NO target field, so it is
//   ignored here.) On a hit the animal loses hp (deer 30, rabbit 10,
//   wolf 50, fish 10). At hp <= 0 it is hidden, marked not alive, and:
//     bus.emit('gather', { type: 'meat', amount, pos: { x, z } })
//     with amount deer 3, rabbit 1, wolf 2, fish 1 — EXCEPT when cause is
//     'snare' (iteration 4, TOOLTESTS §7): a snare kill emits NO 'gather';
//     the snare's meat comes only from Inventory's collect gather.
//     bus.emit('animalDied', { id, kind, type: kind, cause })
//     with cause 'hunt' (bow/damage) or 'snare' — Combat listens for this
//     to prune its snapshot.
//   The animal respawns after 60 s at a new seeded location with full hp.
//   If Combat's real payload differs from { target, id, amount }, Combat
//   must be adapted to emit this shape — that is the open integration point.
//   Hunting/kill logic itself lives in Combat; this module only reacts to
//   the damage event and reports the meat. Fish are also ambient only
//   beyond that hook: Combat can kill a fish the same way (id 'fish-N')
//   for 1 meat; there is no separate fishing mechanic in this module.
//
// PERFORMANCE (CONTRACTS section 6)
//   10 instanced draw calls, shared geometries/materials, MeshLambertMaterial
//   (cheap, flat colours, no textures). update() reuses module-level temp
//   Vector3/Quaternion/Matrix4/Euler objects — no per-frame allocations.
//   dt is clamped to 0.05 s. init() spawns 34 animals with bounded
//   (<= 60 tries each) sampling — no island-wide loops.
import * as THREE from 'three';
import { getHeight } from '../world/terrain.js';
import { mulberry32, WORLD_SEED } from '../core/seed.js';
import { clamp, lerp } from '../core/utils.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// ---------------------------------------------------------------- constants
const DEER_COUNT = 8;
const RABBIT_COUNT = 12;
const WOLF_COUNT = 4;
const FISH_COUNT = 10;
const ANIMAL_COUNT = { deer: DEER_COUNT, rabbit: RABBIT_COUNT, wolf: WOLF_COUNT, fish: FISH_COUNT };

const WOLF_BITE_DAMAGE = 15; // GAME_DESIGN
const WOLF_BITE_COOLDOWN = 1.5; // seconds between bites, per wolf
const RESPAWN_DELAY = 60; // seconds before a killed animal respawns
const SNAPSHOT_INTERVAL = 0.5; // seconds between 'animals' bus events
const NIGHT_START = 19; // wolves active from 19:00
const NIGHT_END = 6; // ... until 06:00

const MEAT_YIELD = { deer: 3, rabbit: 1, wolf: 2, fish: 1 };
const MAX_HP = { deer: 30, rabbit: 10, wolf: 50, fish: 10 };
// body centre height above ground (fish: fixed y below sea level instead)
const BODY_Y = { deer: 0.9, rabbit: 0.22, wolf: 0.62, fish: -0.35 };
const WANDER_SPEED = { deer: 1.6, rabbit: 1.2, wolf: 1.4, fish: 0.8 };
const FLEE_SPEED = { deer: 5.5, rabbit: 4.5, wolf: 4.8, fish: 1.5 };
const FLEE_RADIUS = { deer: 18, rabbit: 8, wolf: 60, fish: 6 }; // wolf: chase radius

// Iteration 3 — wolf pack + firelight (see header AI section).
const PACK_RALLY_RADIUS = 45; // a wolf that sees the player rallies pack-mates this close
const PACK_FLANK_DIST = 2.5; // pack-mates ring the player at this offset, not on one point
const CAMPFIRE_LIGHT_RADIUS = 12; // metres around state.world.campfirePos wolves will not enter
const PROWL_SPEED = 2.2; // wolves circling outside the firelight
const PROWL_CIRCLE_SPEED = 0.25; // rad/s drift around the fire while prowling

// Iteration 3 — GLB swap (see header). USE_GLB_MODELS stays false until
// browser-verified; flipped to true by the iteration-3 Holdfast
// verification (retest-i3) once the traverse + close-up checks pass.
// the GLB versions are browser-verified; flipping it is the lead's call,
// one line, no other change. While false, getModel is never called.
export const USE_GLB_MODELS = true; // exported so the harness can assert it
const GLB_MODEL_NAMES = { deer: 'deer', rabbit: 'rabbit', wolf: 'wolf' };
// Primitive InstancedMesh count per kind — the GLB swap never exceeds it.
const PRIM_MESH_COUNT = { deer: 4, rabbit: 2, wolf: 3 };
// Blender -Y forward exports to glTF +Z; rotate +Z onto +X (primitive
// forward). If a model is authored facing a different axis, change this
// ONE constant — do not touch the placement code.
const GLB_YAW_OFFSET = Math.PI / 2;
// Total model height (m) the uniform GLB scale matches, per kind.
const GLB_TARGET_HEIGHT = { deer: 1.25, rabbit: 0.5, wolf: 0.95 };
// Whole-body graze pitch for GLB deer (radians, nose-down), scaled by graze.
const GLB_GRAZE_PITCH = -0.22;

// ------------------------------------------------------------ module state
let sceneRef = null;
let stateRef = null;
let busRef = null;
let ctxRef = null;
let initialized = false;
let unsubDamage = null;
let unsubTrap = null;

// Seeded RNGs: spawn (one per species, fixed offsets) + one runtime RNG
// for ongoing AI decisions. Never Math.random() for world layout / AI.
const spawnRng = {
  deer: mulberry32(WORLD_SEED + 11),
  rabbit: mulberry32(WORLD_SEED + 22),
  wolf: mulberry32(WORLD_SEED + 33),
  fish: mulberry32(WORLD_SEED + 44),
};
const aiRng = mulberry32(WORLD_SEED + 999);

const animals = []; // per-animal AI records (module-local)
const snapshot = []; // live positions, exposed as ctx.animals + 'animals' event
const meshes = []; // InstancedMeshes we created
const disposables = []; // geometries + materials we created
let emitTimer = 0;

// GLB model status, per kind: 'unchecked' | 'loaded' | 'missing'.
// 'missing' also covers "loader absent" and "swap failed, primitives kept".
const modelStatus = { deer: 'unchecked', rabbit: 'unchecked', wolf: 'unchecked' };
// Per-kind GLB InstancedMeshes (one per material) once swapped, else null.
let glbMeshes = { deer: null, rabbit: null, wolf: null };
// Per-kind uniform GLB scale (from bounding-box height), set by the swap.
const glbScale = {};
const swappedKinds = new Set();
let glbAttempted = false;
let initGeneration = 0; // guards the async GLB upgrade against re-init
let wolfDen = null; // seeded pack-den spot (hills, h >= 18); respawns return to it
// Resolved GLB groups waiting to be swapped in on the next update() —
// swaps land on the main update path only, never mid-pause (update()
// early-returns while paused) and never inside a promise continuation.
const pendingGlbSwaps = [];

// ------------------------------------------------------- hero path (i4 §9)
// One nearest deer + one nearest wolf render as full GLTF groups with an
// AnimationMixer; every other animal stays on the instanced path. See the
// HERO PATH header docs for the contract.
// Per-kind hero slot, or null while the kind has no live group:
// { animal, group, mixer, animations, currentAction, currentClip,
//   currentClipName, scale, meshCount }
const heroSlots = { deer: null, wolf: null };
const HERO_KINDS = ['deer', 'wolf'];
const HERO_REEVAL_INTERVAL = 2; // seconds between nearest-hero re-selections
const HERO_FADE = 0.2; // seconds crossfade when a hero switches clips
// Per-kind setup state: 'idle' (not attempted) | 'pending' | 'ready' | 'failed'.
const heroSetupState = { deer: 'idle', wolf: 'idle' };
// Resolved { kind, group, animations } waiting to be built into a hero
// slot on the next update() — same pause-safe queueing as pendingGlbSwaps.
const pendingHeroGroups = [];
// True once we have learned getModelFull is absent: the hero path stays
// off and the instanced path renders (see ensureHeroSetup).
let heroApiMissing = false;
// Warned-once flags for the per-kind fallback (missing API / no skinned
// meshes / no animations), so a broken hero model does not spam the log.
const heroWarned = { deer: false, wolf: false };
let heroTimer = 0; // counts down to the next hero re-selection
// Night observability (i4 §10): previous hour / pack state for edge detection.
let prevHour = null;
let prevPackHunting = false;

// Reused temps — update() must not allocate per frame.
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _s = new THREE.Vector3();
const _zero = new THREE.Matrix4().makeScale(0, 0, 0);

// ------------------------------------------------------------ spawn helpers
function sampleLand(rng, minH, maxH, maxR) {
  // Up to 60 seeded candidates; keep the one closest to the target band.
  let best = null;
  let bestScore = Infinity;
  for (let i = 0; i < 60; i++) {
    const a = rng() * Math.PI * 2;
    const r = Math.sqrt(rng()) * maxR;
    const x = Math.cos(a) * r;
    const z = Math.sin(a) * r;
    const h = getHeight(x, z);
    const mid = (minH + maxH) / 2;
    const score = h < minH ? minH - h : h > maxH ? (h - maxH) * 2 : Math.abs(h - mid) * 0.1;
    if (score < bestScore) { bestScore = score; best = { x, z, h }; }
    if (h >= minH && h <= maxH) return { x, z, h };
  }
  return best;
}

function sampleHill(rng, minH, maxR) {
  // Wolves: prefer the highest ground found (terrain tops out near ~30).
  let best = null;
  for (let i = 0; i < 60; i++) {
    const a = rng() * Math.PI * 2;
    const r = Math.sqrt(rng()) * maxR;
    const x = Math.cos(a) * r;
    const z = Math.sin(a) * r;
    const h = getHeight(x, z);
    if (!best || h > best.h) best = { x, z, h };
    if (h >= minH) return { x, z, h };
  }
  return best;
}

function sampleShallows(rng) {
  // Fish: ring r 488-500, where getHeight is ~0-0.5 (shore shallows).
  let best = null;
  for (let i = 0; i < 60; i++) {
    const a = rng() * Math.PI * 2;
    const r = 488 + rng() * 12;
    const x = clamp(Math.cos(a) * r, -495, 495);
    const z = clamp(Math.sin(a) * r, -495, 495);
    const h = getHeight(x, z);
    if (!best || h < best.h) best = { x, z, h };
    if (h < 0.5) return { x, z, h };
  }
  return best;
}

// Wolf pack den: all wolves spawn clustered around one seeded hill den
// (within ~30 m), so the pack is a real mechanic, not dead code. Wolves
// scattered across the whole hills band almost never meet — in the seed,
// pack-mate distances ran 158–516 m, far outside the 45 m rally radius,
// so the night rally below would never fire. Every member is still
// placed in the hills (height >= 12; the den itself is >= 18), and
// homeX/homeZ is the den area, so daytime wolves stay near it.
function sampleNearDen(rng, den, radius) {
  let best = null;
  for (let i = 0; i < 60; i++) {
    const a = rng() * Math.PI * 2;
    const r = 3 + Math.sqrt(rng()) * radius;
    const x = den.x + Math.cos(a) * r;
    const z = den.z + Math.sin(a) * r;
    const h = getHeight(x, z);
    if (h >= 12) return { x, z, h };
    if (!best || h > best.h) best = { x, z, h };
  }
  return best || den;
}

function makeAnimal(kind, index, spot) {
  const id = kind + '-' + index;
  const a = {
    id, kind, index,
    x: spot.x, z: spot.z,
    homeX: spot.x, homeZ: spot.z, // wolf den / fish orbit centre
    heading: aiRng() * Math.PI * 2,
    state: 'idle',
    timer: 1 + aiRng() * 2,
    targetX: spot.x, targetZ: spot.z,
    speed: 0,
    hopPhase: aiRng() * Math.PI * 2,
    hopY: 0,
    graze: 0, // 0 = head up, 1 = head down (deer grazing)
    biteTimer: 0,
    hp: MAX_HP[kind],
    alive: true,
    respawnTimer: 0,
    hasAntlers: kind === 'deer' ? aiRng() < 0.5 : false, // ~half the deer are stags
    orbitAngle: aiRng() * Math.PI * 2, // fish swim loop
    orbitRadius: 4 + aiRng() * 8,
    orbitDir: aiRng() < 0.5 ? 1 : -1,
    prowlAngle: 0, // wolf circling the campfire: angle around the fire
  };
  // Fish orbit centre is the spawn point (in the shallows ring).
  return a;
}

// ------------------------------------------------------- instanced geometry
function track(geoOrMat) { disposables.push(geoOrMat); return geoOrMat; }

function makeInstanced(geo, mat, count) {
  const mesh = new THREE.InstancedMesh(geo, mat, count);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.frustumCulled = false; // instances roam the whole island
  for (let i = 0; i < count; i++) mesh.setMatrixAt(i, _zero);
  mesh.instanceMatrix.needsUpdate = true;
  meshes.push(mesh);
  if (sceneRef) sceneRef.add(mesh);
  return mesh;
}

// Raycast tag (Combat mechanism B — see combat.js header): every animal
// InstancedMesh carries userData.animal so Combat's raycast can identify
// what it hit. One mesh holds ALL animals of a kind, so a single static
// { id } cannot name the instance that was hit — the tag instead carries
// the kind and the per-instance id list, indexed by the raycast hit's
// instanceId (tag.ids[hit.instanceId] === 'deer-3'). Combat must resolve
// the id that way (one-line change in its raycastAnimal: use
// hit.instanceId); until it does, a tag with no `id` field makes Combat
// treat the mesh as blocking geometry and fall through to the bus-cone
// fallback, which still hits the right animal — so this never
// misattributes damage. Deliberately NO static `id` (it would name the
// wrong animal — always the first of the kind) and NO static `health`
// (per-instance hp changes every hit; Combat reads it from the bus
// snapshot). `instancesPerAnimal` is 2 for antlers/ears (two slots per
// animal), 1 otherwise.
function tagAnimalMesh(mesh, kind, instancesPerAnimal) {
  const ids = new Array(mesh.count);
  for (let i = 0; i < mesh.count; i++) {
    ids[i] = kind + '-' + Math.floor(i / instancesPerAnimal);
  }
  mesh.userData.animal = { type: kind, kind, ids };
}

let deerBody, deerHead, deerLegs, deerAntler;
let rabbitBody, rabbitEar;
let wolfBody, wolfHead, wolfLegs;
let fishBody;
// Primitive meshes per kind, so the GLB swap can hide exactly the ones
// the kind replaces (a hidden InstancedMesh costs no draw call).
let primMeshes = { deer: [], rabbit: [], wolf: [], fish: [] };

function buildMeshes() {
  const lambert = (color) => track(new THREE.MeshLambertMaterial({ color }));
  // Deer: body 1.3 long (X = forward), head box, leg slab, antler cones.
  deerBody = makeInstanced(track(new THREE.BoxGeometry(1.3, 0.65, 0.55)), lambert(0x8a6b48), DEER_COUNT);
  tagAnimalMesh(deerBody, 'deer', 1);
  deerHead = makeInstanced(track(new THREE.BoxGeometry(0.45, 0.3, 0.28)), lambert(0x7d5f3e), DEER_COUNT);
  tagAnimalMesh(deerHead, 'deer', 1);
  deerLegs = makeInstanced(track(new THREE.BoxGeometry(0.9, 0.55, 0.4)), lambert(0x5d4630), DEER_COUNT);
  tagAnimalMesh(deerLegs, 'deer', 1);
  deerAntler = makeInstanced(track(new THREE.ConeGeometry(0.06, 0.5, 5)), lambert(0xd8cdb8), DEER_COUNT * 2);
  tagAnimalMesh(deerAntler, 'deer', 2);
  // Rabbit: squashed sphere body + 2 upright ear cones each.
  rabbitBody = makeInstanced(track(new THREE.SphereGeometry(0.28, 7, 5)), lambert(0x9a8f80), RABBIT_COUNT);
  tagAnimalMesh(rabbitBody, 'rabbit', 1);
  rabbitEar = makeInstanced(track(new THREE.ConeGeometry(0.06, 0.35, 4)), lambert(0x8a7f70), RABBIT_COUNT * 2);
  tagAnimalMesh(rabbitEar, 'rabbit', 2);
  // Wolf: grey body/head/leg slab, same layout as deer, smaller.
  wolfBody = makeInstanced(track(new THREE.BoxGeometry(1.15, 0.5, 0.45)), lambert(0x6f7076), WOLF_COUNT);
  tagAnimalMesh(wolfBody, 'wolf', 1);
  wolfHead = makeInstanced(track(new THREE.BoxGeometry(0.4, 0.28, 0.3)), lambert(0x606166), WOLF_COUNT);
  tagAnimalMesh(wolfHead, 'wolf', 1);
  wolfLegs = makeInstanced(track(new THREE.BoxGeometry(0.8, 0.45, 0.32)), lambert(0x54555c), WOLF_COUNT);
  tagAnimalMesh(wolfLegs, 'wolf', 1);
  // Fish: cone rotated at build time so its tip points +X (forward).
  const fishGeo = track(new THREE.ConeGeometry(0.18, 0.6, 5));
  fishGeo.rotateX(Math.PI / 2);
  fishGeo.rotateY(Math.PI / 2);
  fishBody = makeInstanced(fishGeo, lambert(0xe08a3c), FISH_COUNT);
  tagAnimalMesh(fishBody, 'fish', 1);
  primMeshes = {
    deer: [deerBody, deerHead, deerLegs, deerAntler],
    rabbit: [rabbitBody, rabbitEar],
    wolf: [wolfBody, wolfHead, wolfLegs],
    fish: [fishBody],
  };
}

// ------------------------------------------------------- GLB model swap
// Merge a loaded GLB group into ONE BufferGeometry PER MATERIAL, with each
// part's world transform baked in, so each feeds one InstancedMesh (one
// draw call per material). Grouping by material is required: animals have
// two or three materials (fur + belly + eye, different maps) and a single
// merged geometry would keep only the first map and lose the distinction.
// Only position/normal/uv are kept — mixed extra attributes would make
// the merge fail. All geometries are re-centred (x/z) and re-based
// (min y = 0) by the SAME overall offset, so instance placement is
// "position = ground point" for every material mesh, like the primitives.
// Returns [{ geometry, map, color }] — color is the authored flat colour,
// used only when the part has no map (with a map, white carries the rule:
// the map carries the colour). Same pattern as vegetation.js
// extractMergedGeometries, adapted: animals keep the authored colour for
// untextured parts and do not touch instance colours.
function extractMergedGeometries(group) {
  group.updateMatrixWorld(true);
  const byMaterial = new Map(); // material object -> { parts, map, color }
  group.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry) return;
    const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
    let entry = byMaterial.get(mat);
    if (!entry) {
      entry = {
        parts: [],
        map: mat && mat.map ? mat.map : null,
        color: mat && mat.color ? mat.color.getHex() : 0xffffff,
      };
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
  for (const entry of byMaterial.values()) {
    const merged = mergeGeometries(entry.parts, false);
    for (const g of entry.parts) g.dispose();
    if (!merged) throw new Error('mergeGeometries failed (incompatible GLB part attributes)');
    merged.computeBoundingBox();
    out.push({ geometry: merged, map: entry.map, color: entry.color });
  }
  // One shared re-centre/re-base from the union of all material geometries.
  let minX = Infinity, maxX = -Infinity, minY = Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const { geometry } of out) {
    const bb = geometry.boundingBox;
    minX = Math.min(minX, bb.min.x); maxX = Math.max(maxX, bb.max.x);
    minY = Math.min(minY, bb.min.y);
    minZ = Math.min(minZ, bb.min.z); maxZ = Math.max(maxZ, bb.max.z);
  }
  const cx = (minX + maxX) / 2;
  const cz = (minZ + maxZ) / 2;
  for (const { geometry } of out) {
    geometry.translate(-cx, -minY, -cz);
    geometry.computeBoundingBox();
  }
  return out;
}

function triCount(geo) {
  return geo && geo.attributes && geo.attributes.position
    ? geo.attributes.position.count / 3 : 0;
}

// GLB mesh allowance for one kind under the shared budget: deer+rabbit+
// wolf GLB meshes together must stay <= the 9 primitive meshes they
// replace (CONTRACTS §6 — no net draw calls). Each kind's allowance
// reserves the not-yet-swapped kinds' primitive counts, so a kind may
// use slack another kind saved (deer GLB 3 < prim 4 frees one for
// rabbit's fur/belly/eye) without the total ever exceeding 9. A per-kind
// cap would have eaten the rabbit's eye material (3 materials, 2 prim
// meshes) even though the deer swap saves a mesh — found by the harness.
function glbMeshAllowance(kind) {
  let used = 0;
  for (const k of ['deer', 'rabbit', 'wolf']) {
    if (glbMeshes[k]) used += glbMeshes[k].length;
  }
  let reserved = 0;
  for (const k of ['deer', 'rabbit', 'wolf']) {
    if (k !== kind && !glbMeshes[k]) reserved += PRIM_MESH_COUNT[k];
  }
  return Math.max(1, 9 - used - reserved);
}

// InstancedMeshes for a loaded GLB group — one per material (see above).
// Each material is white with the GLB's own base-colour map if it has one
// (Blender authors models with a white base colour, same rule as §5);
// otherwise the authored flat colour. Returns the array of meshes;
// callers set the same instance matrices on every mesh in the array.
// Draw-call guard: deer+rabbit+wolf GLB meshes together never exceed the
// 9 primitive meshes they replace (shared budget, see
// glbMeshAllowance). If a model ships more materials than its allowance,
// the smallest parts are folded into the largest part's material (with a
// warning). The specified models (fur/belly/eye, <= 3 materials) fit:
// deer 3 < prim 4 frees one for rabbit's 3, wolf 3 — total 9.
function makeGlbInstancedMeshes(kind, group, count) {
  const parts = extractMergedGeometries(group);
  const cap = glbMeshAllowance(kind);
  while (parts.length > cap) {
    parts.sort((p, q) => triCount(p.geometry) - triCount(q.geometry));
    const small = parts.shift();
    const big = parts[parts.length - 1];
    const merged = mergeGeometries([big.geometry, small.geometry], false);
    if (merged) {
      big.geometry.dispose();
      big.geometry = merged;
      big.geometry.computeBoundingBox();
    }
    small.geometry.dispose();
    console.warn(`[animals] ${kind} GLB has more materials than the ${cap}-mesh budget; folded a part into the largest material`);
  }
  const made = [];
  for (const { geometry, map, color } of parts) {
    track(geometry);
    // Colour rule: with a map, white — the map carries the colour.
    // Without a map, the authored flat colour is the only carrier.
    const mat = track(new THREE.MeshLambertMaterial({ color: map ? 0xffffff : color, map: map || null }));
    const mesh = new THREE.InstancedMesh(geometry, mat, count);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false; // instances roam the whole island
    tagAnimalMesh(mesh, kind, 1); // raycast tag (see tagAnimalMesh)
    for (let i = 0; i < count; i++) mesh.setMatrixAt(i, _zero);
    mesh.instanceMatrix.needsUpdate = true;
    meshes.push(mesh);
    if (sceneRef) sceneRef.add(mesh);
    made.push(mesh);
  }
  return made;
}

// Swap one kind's primitive instances for its GLB InstancedMeshes, reusing
// the animals' live positions. The primitive meshes are hidden (a hidden
// mesh costs no draw call), so the swap never adds net draw calls: across
// deer+rabbit+wolf the GLB meshes stay <= the 9 primitives they replace
// (shared budget, see glbMeshAllowance). Returns true when the swap landed.
function swapKindToGlb(kind, group) {
  if (glbMeshes[kind] || !group) return false;
  const made = makeGlbInstancedMeshes(kind, group, ANIMAL_COUNT[kind]);
  if (made.length === 0) return false;
  // Uniform scale from the union bounding-box height so the model keeps
  // its proportions; only the height is matched to the primitive footprint.
  let minY = Infinity, maxY = -Infinity;
  for (const m of made) {
    const bb = m.geometry.boundingBox;
    if (!bb) continue;
    minY = Math.min(minY, bb.min.y);
    maxY = Math.max(maxY, bb.max.y);
  }
  glbScale[kind] = GLB_TARGET_HEIGHT[kind] / Math.max(maxY - minY, 0.001);
  glbMeshes[kind] = made;
  // Rewrite every animal of this kind from its live state (dead ones stay
  // hidden — zero-scale, as hideAnimal does).
  for (let i = 0; i < animals.length; i++) {
    const a = animals[i];
    if (a.kind !== kind) continue;
    if (!a.alive) {
      for (const m of made) m.setMatrixAt(a.index, _zero);
      continue;
    }
    const groundY = getHeight(a.x, a.z);
    writeAnimalInstances(a, groundY + BODY_Y[kind] + a.hopY, groundY);
  }
  for (const m of (primMeshes[kind] || [])) m.visible = false;
  markMatricesDirty();
  modelStatus[kind] = 'loaded';
  swappedKinds.add(kind);
  return true;
}

// Attempt the GLB upgrade once, asynchronously, after the primitives are
// built. Any failure (loader missing, manifest empty, file missing,
// geometry merge failure) leaves the primitives in place. Resolved groups
// are queued for the next update() — never swapped inside a promise
// continuation, so a swap can never land mid-pause. Gated by
// USE_GLB_MODELS: while false this no-ops entirely.
async function tryUpgradeToModels(ctx) {
  if (!USE_GLB_MODELS || glbAttempted) return;
  glbAttempted = true;
  const gen = initGeneration;
  try {
    const getModel = ctx && ctx.assets && ctx.assets.getModel;
    if (typeof getModel !== 'function') {
      for (const kind of ['deer', 'rabbit', 'wolf']) modelStatus[kind] = 'missing';
      return;
    }
    for (const kind of ['deer', 'rabbit', 'wolf']) {
      if (gen !== initGeneration || !sceneRef) return; // re-init raced us
      let group = null;
      try { group = await getModel(GLB_MODEL_NAMES[kind]); } catch (e) { group = null; }
      if (!group) { modelStatus[kind] = 'missing'; continue; } // primitives stay
      pendingGlbSwaps.push({ kind, group });
    }
  } catch (e) {
    console.warn('[animals] GLB upgrade aborted, keeping primitives:', e);
  }
}

// ------------------------------------------------------------- hero path
// Defensive getModelFull access (ITERATION4 §9 ANIMATIONS API GAP):
// ctx.assets.getModel(name) returns only a cloned Group — the GLTF clips
// are lost. Rocky was asked to add getModelFull(name) -> { group,
// animations }. Until it exists, the hero path stays off and the
// instanced path renders (exactly like the missing-model fallback).
function heroGetModelFull() {
  const assets = ctxRef && ctxRef.assets;
  return assets && typeof assets.getModelFull === 'function' ? assets.getModelFull : null;
}

function warnHeroOnce(kind, msg) {
  if (heroWarned[kind]) return;
  heroWarned[kind] = true;
  console.warn(`[animals] hero ${kind}: ${msg} — instanced fallback`);
}

// Attempt the hero setup for one kind, once. Resolved groups are queued
// for the next update() (pause-safe, same pattern as the GLB swap).
async function ensureHeroSetup(kind) {
  if (heroSetupState[kind] !== 'idle') return;
  const getModelFull = heroGetModelFull();
  if (!getModelFull) {
    // API absent (Rocky's modelLoader edit not landed yet): hero path off
    // for both kinds, for the rest of the session, no error — the game
    // plays exactly as before on the instanced path.
    heroApiMissing = true;
    heroSetupState.deer = 'failed';
    heroSetupState.wolf = 'failed';
    warnHeroOnce(kind, 'getModelFull not available');
    return;
  }
  heroSetupState[kind] = 'pending';
  const gen = initGeneration;
  try {
    const res = await getModelFull(GLB_MODEL_NAMES[kind]);
    if (gen !== initGeneration || !sceneRef) return; // re-init raced us
    const group = res && res.group;
    const animations = res && res.animations;
    let skinned = false;
    if (group && typeof group.traverse === 'function') {
      group.traverse((o) => { if (o.isSkinnedMesh) skinned = true; });
    }
    if (!group || !skinned) {
      heroSetupState[kind] = 'failed';
      warnHeroOnce(kind, 'hero group has no skinned meshes');
      return;
    }
    if (!Array.isArray(animations) || animations.length === 0) {
      heroSetupState[kind] = 'failed';
      warnHeroOnce(kind, 'hero group has no animations');
      return;
    }
    pendingHeroGroups.push({ kind, group, animations });
  } catch (e) {
    if (gen !== initGeneration) return;
    heroSetupState[kind] = 'failed';
    warnHeroOnce(kind, 'getModelFull failed (' + (e && e.message ? e.message : e) + ')');
  }
}

// Build a hero slot from a queued resolved group. Runs on the main update
// path only (pause-safe). The group starts hidden until selectHeroes
// picks an animal for it.
function buildHeroSlot(kind, group, animations) {
  if (heroSlots[kind]) return; // already built (re-init guarded by dispose)
  let meshCount = 0;
  group.traverse((o) => { if (o.isMesh) meshCount++; });
  let height = 0;
  try {
    const box = new THREE.Box3().setFromObject(group);
    height = box.max.y - box.min.y;
  } catch (e) { height = 0; } // unbound skinned meshes: scale falls back to 1
  const scale = height > 0.001 ? GLB_TARGET_HEIGHT[kind] / height : 1;
  group.scale.setScalar(scale);
  group.traverse((o) => { o.frustumCulled = false; });
  group.userData.heroKind = kind;
  group.visible = false;
  if (sceneRef) sceneRef.add(group);
  const mixer = new THREE.AnimationMixer(group);
  heroSlots[kind] = {
    animal: null, group, mixer, animations,
    currentAction: null, currentClip: null, currentClipName: null,
    scale, meshCount,
  };
  heroSetupState[kind] = 'ready';
  heroTimer = 0; // re-select immediately so the hero appears this frame
}

// Tag EVERY mesh in a hero group with the hero animal's static id.
// A hero group renders exactly ONE animal, so — unlike InstancedMesh —
// a static id is CORRECT here. Combat's raycast resolves it via
// resolveAnimalTag (tag.id is returned as-is); without this, Combat
// would treat the hero's body as blocking geometry and melee/arrows
// could not hit it by ray (only the bus-cone fallback would work).
function tagHeroGroup(kind, animal) {
  const slot = heroSlots[kind];
  if (!slot) return;
  slot.group.traverse((o) => {
    if (o.isMesh) o.userData.animal = { type: kind, kind, id: animal.id };
  });
  slot.group.userData.animal = { type: kind, kind, id: animal.id };
}

function isHeroAnimal(a) {
  const slot = heroSlots[a.kind];
  return !!(slot && slot.animal === a);
}

function stopHeroAction(kind) {
  const slot = heroSlots[kind];
  if (!slot) return;
  if (slot.currentAction) {
    try { slot.currentAction.stop(); } catch (e) { /* never break the game for a mixer */ }
    slot.currentAction = null;
  }
  slot.currentClip = null;
  slot.currentClipName = null;
}

// Clear the hero animal for a kind (deselected, dead, or none alive):
// hide the group, stop its action. The instanced slot restores on the
// next writeAnimalInstances because isHeroAnimal() is then false.
function clearHero(kind) {
  const slot = heroSlots[kind];
  if (!slot || !slot.animal) return;
  slot.animal = null;
  slot.group.visible = false;
  stopHeroAction(kind);
}

// Nearest ALIVE animal of a kind to the player, or null.
function nearestAnimal(kind, px, pz) {
  let best = null;
  let bestD2 = Infinity;
  for (let i = 0; i < animals.length; i++) {
    const a = animals[i];
    if (a.kind !== kind || !a.alive) continue;
    const dx = a.x - px;
    const dz = a.z - pz;
    const d2 = dx * dx + dz * dz;
    if (d2 < bestD2) { best = a; bestD2 = d2; }
  }
  return best;
}

// Re-evaluate the heroes (at most every HERO_REEVAL_INTERVAL seconds).
// Off on low quality: slots keep their groups (hidden) but no animal is
// assigned, so every animal renders instanced.
function selectHeroes(px, pz) {
  const quality = stateRef && stateRef.settings ? stateRef.settings.quality : undefined;
  if (quality === 'low') {
    for (const kind of HERO_KINDS) clearHero(kind);
    return;
  }
  for (const kind of HERO_KINDS) {
    if (heroSetupState[kind] === 'idle') { ensureHeroSetup(kind); continue; }
    if (heroSetupState[kind] !== 'ready') {
      if (heroSetupState[kind] === 'failed') clearHero(kind);
      continue;
    }
    const slot = heroSlots[kind];
    if (!slot) continue;
    const found = nearestAnimal(kind, px, pz);
    if (!found) { clearHero(kind); continue; }
    if (slot.animal === found) continue; // hero unchanged
    if (slot.animal) stopHeroAction(kind); // new hero: fresh clip choice
    slot.animal = found;
    slot.group.visible = true;
    tagHeroGroup(kind, found);
  }
}

// Wanted clip for a hero's behaviour state (matched case-insensitively
// by substring against the GLB's clip names). Wolf chase prefers 'run'
// and falls back to 'walk' when the rig has no run clip.
//   SHIPPED RIGS (iteration 5, read from the GLB files): deer carries
//   idle/walk/graze and wolf carries idle/walk/graze — NEITHER rig has
//   a run/flee clip. So 'walk' IS the flee clip for deer and the chase
//   clip for wolf (via the run -> walk fallback), by design, not by
//   accident. If a future Blender re-export adds a run/flee clip, the
//   deer flee mapping should prefer it with 'walk' as fallback, the way
//   wolf chase already does.
function wantedHeroClip(kind, state) {
  if (kind === 'deer') {
    if (state === 'graze') return { name: 'graze', fallbacks: [] };
    if (state === 'wander' || state === 'flee') return { name: 'walk', fallbacks: [] };
    return { name: 'idle', fallbacks: [] };
  }
  // wolf
  if (state === 'chase') return { name: 'run', fallbacks: ['walk'] };
  if (state === 'wander' || state === 'prowl') return { name: 'walk', fallbacks: [] };
  return { name: 'idle', fallbacks: [] };
}

function findHeroClip(animations, wanted) {
  if (!Array.isArray(animations)) return null;
  const names = [wanted.name].concat(wanted.fallbacks);
  for (let n = 0; n < names.length; n++) {
    const needle = names[n].toLowerCase();
    for (let c = 0; c < animations.length; c++) {
      const clip = animations[c];
      if (clip && typeof clip.name === 'string' && clip.name.toLowerCase().indexOf(needle) !== -1) return clip;
    }
  }
  return null;
}

// Switch a hero's mixer to the clip for its current behaviour state.
// Missing wanted clip: keep the currently playing action (never crash,
// never stop the mixer). Fade 0.2 s when the action API supports it.
function updateHeroClip(a) {
  const slot = heroSlots[a.kind];
  if (!slot || slot.animal !== a) return;
  const wanted = wantedHeroClip(a.kind, a.state);
  const clip = findHeroClip(slot.animations, wanted);
  if (!clip || clip === slot.currentClip) return;
  const prev = slot.currentAction;
  if (prev) {
    if (typeof prev.fadeOut === 'function') prev.fadeOut(HERO_FADE);
    else prev.stop();
  }
  let action = null;
  try {
    action = slot.mixer.clipAction(clip);
  } catch (e) { action = null; }
  if (!action) return; // keep the previous action playing
  action.reset();
  if (typeof action.fadeIn === 'function') action.fadeIn(HERO_FADE);
  action.play();
  slot.currentAction = action;
  slot.currentClip = clip;
  slot.currentClipName = clip.name;
}

// Position a hero group on its animal (same yaw+pitch composition as the
// instanced GLB path) and advance its mixer. Called once per frame for
// each hero, from the update loop after writeAnimalInstances.
function updateHero(a, groundY, dt) {
  const slot = heroSlots[a.kind];
  if (!slot || slot.animal !== a) return;
  const pitch = a.kind === 'deer' ? GLB_GRAZE_PITCH * a.graze : 0;
  _e.set(0, a.heading + GLB_YAW_OFFSET, 0);
  _q.setFromEuler(_e);
  _q2.setFromEuler(_e.set(0, 0, pitch));
  _q.multiply(_q2); // yaw * pitch
  slot.group.quaternion.copy(_q);
  slot.group.position.set(a.x, groundY + a.hopY, a.z);
  updateHeroClip(a);
  slot.mixer.update(dt);
}

// ------------------------------------------------------------- matrix write
// Compose one instance matrix from position + heading (+ optional pitch
// about local Z and scale). All temps are module-level: no allocation.
function setInstance(mesh, i, x, y, z, heading, pitch, sx, sy, sz) {
  _e.set(0, heading, pitch);
  _q.setFromEuler(_e);
  _v.set(x, y, z);
  _s.set(sx, sy, sz);
  _m.compose(_v, _q, _s);
  mesh.setMatrixAt(i, _m);
}

// GLB instance matrix: yaw (+ GLB_YAW_OFFSET, so the model's +Z forward
// lands on the primitive +X forward) then a local-Z pitch, uniform scale.
// The GLB geometry is re-based (min y = 0), so y is ground level.
function setGlbInstance(mesh, i, x, y, z, heading, pitch, s) {
  _e.set(0, heading, 0);
  _q.setFromEuler(_e);
  _q2.setFromEuler(_e.set(0, 0, pitch));
  _q.multiply(_q2); // yaw * pitch
  _v.set(x, y, z);
  _s.set(s, s, s);
  _m.compose(_v, _q, _s);
  mesh.setMatrixAt(i, _m);
}

// Head (deer/wolf): offset forward/up from the body centre, in body space.
function setHeadInstance(mesh, i, a, bodyY, fwd, up, pitch) {
  // Body quaternion (yaw only) -> rotate the local offset into world space.
  _e.set(0, a.heading, 0);
  _q.setFromEuler(_e);
  _v2.set(fwd, up, 0).applyQuaternion(_q);
  _v.set(a.x + _v2.x, bodyY + _v2.y, a.z + _v2.z);
  _q2.setFromEuler(_e.set(0, 0, pitch)); // pitch about local Z (forward = X)
  _q.multiply(_q2); // yaw * pitch
  _s.set(1, 1, 1);
  _m.compose(_v, _q, _s);
  mesh.setMatrixAt(i, _m);
}

// Write one animal's instances for its current state — GLB path when the
// kind has swapped (same matrix on every per-material mesh), primitive
// path otherwise. bodyY/groundY are computed by the caller (update loop
// or the swap). A GLB animal is one rigid body per material: grazing is a
// whole-body pitch, hopping is a whole-body bounce.
function writeAnimalInstances(a, bodyY, groundY) {
  // Hero animals render as their GLTF group, never as instances: zero
  // the instanced slot (the same way dead animals are hidden) so the
  // animal is not drawn twice. Restored automatically when the animal
  // stops being the hero (isHeroAnimal false -> normal path below).
  if (isHeroAnimal(a)) { hideAnimal(a); return; }
  const glb = glbMeshes[a.kind];
  if (glb) {
    const s = glbScale[a.kind] || 1;
    const pitch = a.kind === 'deer' ? GLB_GRAZE_PITCH * a.graze : 0;
    for (let k = 0; k < glb.length; k++) {
      setGlbInstance(glb[k], a.index, a.x, groundY + a.hopY, a.z,
        a.heading + GLB_YAW_OFFSET, pitch, s);
    }
    return;
  }
  if (a.kind === 'deer') {
    setInstance(deerBody, a.index, a.x, bodyY, a.z, a.heading, 0, 1, 1, 1);
    setInstance(deerLegs, a.index, a.x, groundY + 0.35, a.z, a.heading, 0, 1, 1, 1);
    const headUp = lerp(0.45, -0.1, a.graze);
    const headPitch = -0.9 * a.graze;
    setHeadInstance(deerHead, a.index, a, bodyY, 0.75, headUp, headPitch);
    if (a.hasAntlers) {
      // Antlers ride on the head: forward + up from the head position.
      _e.set(0, a.heading, headPitch);
      _q.setFromEuler(_e);
      _v2.set(0.95, headUp + 0.3, 0).applyQuaternion(_q);
      for (let k = 0; k < 2; k++) {
        _v.set(a.x + _v2.x, bodyY + _v2.y, a.z + _v2.z);
        _v2.set(0, 0, k === 0 ? -0.14 : 0.14).applyQuaternion(_q);
        _v.x += _v2.x; _v.z += _v2.z;
        _s.set(1, 1, 1);
        _m.compose(_v, _q, _s);
        deerAntler.setMatrixAt(a.index * 2 + k, _m);
      }
    } else {
      deerAntler.setMatrixAt(a.index * 2, _zero);
      deerAntler.setMatrixAt(a.index * 2 + 1, _zero);
    }
  } else if (a.kind === 'rabbit') {
    setInstance(rabbitBody, a.index, a.x, bodyY, a.z, a.heading, 0, 1.3, 0.9, 0.9);
    _e.set(0, a.heading, -0.2);
    _q.setFromEuler(_e);
    for (let k = 0; k < 2; k++) {
      _v2.set(0.12, 0.32, k === 0 ? -0.08 : 0.08).applyQuaternion(_q);
      _v.set(a.x + _v2.x, bodyY + _v2.y, a.z + _v2.z);
      _s.set(1, 1, 1);
      _m.compose(_v, _q, _s);
      rabbitEar.setMatrixAt(a.index * 2 + k, _m);
    }
  } else if (a.kind === 'wolf') {
    setInstance(wolfBody, a.index, a.x, bodyY, a.z, a.heading, 0, 1, 1, 1);
    setInstance(wolfLegs, a.index, a.x, groundY + 0.25, a.z, a.heading, 0, 1, 1, 1);
    setHeadInstance(wolfHead, a.index, a, bodyY, 0.65, 0.25, 0);
  } else { // fish — no GLB kind, primitives only
    setInstance(fishBody, a.index, a.x, bodyY, a.z, a.heading, 0, 1, 0.7, 1.2);
  }
}

function hideAnimal(a) {
  const i = a.index;
  const glb = glbMeshes[a.kind];
  if (glb) {
    for (let k = 0; k < glb.length; k++) glb[k].setMatrixAt(i, _zero);
    return;
  }
  if (a.kind === 'deer') {
    deerBody.setMatrixAt(i, _zero); deerHead.setMatrixAt(i, _zero);
    deerLegs.setMatrixAt(i, _zero);
    deerAntler.setMatrixAt(i * 2, _zero); deerAntler.setMatrixAt(i * 2 + 1, _zero);
  } else if (a.kind === 'rabbit') {
    rabbitBody.setMatrixAt(i, _zero);
    rabbitEar.setMatrixAt(i * 2, _zero); rabbitEar.setMatrixAt(i * 2 + 1, _zero);
  } else if (a.kind === 'wolf') {
    wolfBody.setMatrixAt(i, _zero); wolfHead.setMatrixAt(i, _zero); wolfLegs.setMatrixAt(i, _zero);
  } else {
    fishBody.setMatrixAt(i, _zero);
  }
}

function markMatricesDirty() {
  for (let k = 0; k < meshes.length; k++) meshes[k].instanceMatrix.needsUpdate = true;
}

// ------------------------------------------------------------------- AI bits
function wrapAngle(a) { return Math.atan2(Math.sin(a), Math.cos(a)); }

// Turn heading toward desiredHeading at turnRate rad/s; returns true if
// roughly facing it.
function turnToward(a, desired, turnRate, dt) {
  const diff = wrapAngle(desired - a.heading);
  const step = clamp(diff, -turnRate * dt, turnRate * dt);
  a.heading = wrapAngle(a.heading + step);
  return Math.abs(diff) < 0.2;
}

function headingTo(a, tx, tz) {
  return Math.atan2(-(tz - a.z), tx - a.x); // forward = (cos h, -sin h) in xz
}

function distToPlayer(a, p) {
  const dx = a.x - p.x;
  const dz = a.z - p.z;
  return Math.sqrt(dx * dx + dz * dz);
}

// Campfire position from state (set by Inventory when a campfire is
// crafted/placed; null when there is none). Wolves read this, never a
// second copy: the light radius means something to them only through it.
function campfirePos() {
  const st = stateRef;
  return (st && st.world && st.world.campfirePos) || null;
}

function distToFire(x, z) {
  const fire = campfirePos();
  if (!fire) return Infinity;
  const dx = x - fire.x;
  const dz = z - fire.z;
  return Math.sqrt(dx * dx + dz * dz);
}

// Would a step along the current heading at `speed` carry the animal
// inside the campfire light radius? Wolves refuse that step.
function wouldEnterFire(a, speed, dt) {
  const fire = campfirePos();
  if (!fire) return false;
  const nx = a.x + Math.cos(a.heading) * speed * dt;
  const nz = a.z - Math.sin(a.heading) * speed * dt;
  const dx = nx - fire.x;
  const dz = nz - fire.z;
  return dx * dx + dz * dz < CAMPFIRE_LIGHT_RADIUS * CAMPFIRE_LIGHT_RADIUS;
}

// Wolf step that can never enter the campfire light radius: if the step
// along the current heading would cross into the light, snap the heading
// to the tangent — a tangential step only ever increases the distance
// from the fire — and step along that instead. (A gradual turn toward a
// tangential target still steps partly inward for several frames, which
// is how wolves dipped to 11.4 m in the harness.)
function moveWolfGuarded(a, speed, dt) {
  const fire = campfirePos();
  if (fire && wouldEnterFire(a, speed, dt)) {
    const wAng = Math.atan2(-(a.z - fire.z), a.x - fire.x);
    a.heading = wAng + (a.index % 2 === 0 ? Math.PI / 2 : -Math.PI / 2);
  }
  moveForward(a, speed, dt);
}

function pickWanderTarget(a, radius, minH, maxH) {
  // Up to 8 seeded tries for a reachable target in the height band; else
  // fall back to a plain nearby point (slope steering will sort it out).
  for (let i = 0; i < 8; i++) {
    const ang = aiRng() * Math.PI * 2;
    const r = 5 + aiRng() * radius;
    const tx = a.x + Math.cos(ang) * r;
    const tz = a.z + Math.sin(ang) * r;
    const h = getHeight(tx, tz);
    if (h >= minH && h <= maxH) { a.targetX = tx; a.targetZ = tz; return; }
  }
  const ang = aiRng() * Math.PI * 2;
  a.targetX = a.x + Math.cos(ang) * 10;
  a.targetZ = a.z + Math.sin(ang) * 10;
}

function moveForward(a, speed, dt) {
  // Probe the ground 2.5 m ahead: refuse sea / cliffs / too-steep slopes.
  const nx = a.x + Math.cos(a.heading) * 2.5;
  const nz = a.z - Math.sin(a.heading) * 2.5;
  const ahead = getHeight(nx, nz);
  const here = getHeight(a.x, a.z);
  if (ahead < 0.8 || ahead > 32 || Math.abs(ahead - here) > 4) {
    a.heading = wrapAngle(a.heading + (aiRng() < 0.5 ? 1.6 : -1.6));
    return;
  }
  a.x += Math.cos(a.heading) * speed * dt;
  a.z -= Math.sin(a.heading) * speed * dt;
  // Stay on the island: steer back toward the centre past r = 480.
  const d = Math.sqrt(a.x * a.x + a.z * a.z);
  if (d > 480) {
    a.heading = headingTo(a, 0, 0);
    a.x = (a.x / d) * 480;
    a.z = (a.z / d) * 480;
  }
}

function chooseIdleBehaviour(a, dt) {
  // Called when a land animal's timer expires and it is not fleeing/chasing.
  a.timer -= dt;
  if (a.timer > 0) return;
  const roll = aiRng();
  if (a.kind === 'deer') {
    if (roll < 0.4) { a.state = 'graze'; a.timer = 2 + aiRng() * 3; }
    else if (roll < 0.7) { a.state = 'idle'; a.timer = 1 + aiRng() * 2; }
    else { a.state = 'wander'; pickWanderTarget(a, 30, 2, 25); a.timer = 3 + aiRng() * 3; }
  } else if (a.kind === 'rabbit') {
    if (roll < 0.5) { a.state = 'idle'; a.timer = 1 + aiRng() * 2; }
    else { a.state = 'wander'; pickWanderTarget(a, 20, 2, 15); a.timer = 2 + aiRng() * 3; }
  } else { // wolf, daytime
    if (roll < 0.7) { a.state = 'idle'; a.timer = 2 + aiRng() * 3; }
    else {
      a.state = 'wander';
      // Stay near the den / high ground: target within 20 m of home.
      const ang = aiRng() * Math.PI * 2;
      const r = 5 + aiRng() * 20;
      a.targetX = a.homeX + Math.cos(ang) * r;
      a.targetZ = a.homeZ + Math.sin(ang) * r;
      a.timer = 3 + aiRng() * 3;
    }
  }
}

function killAnimal(a, cause) {
  a.alive = false;
  a.hp = 0;
  a.respawnTimer = RESPAWN_DELAY;
  a.state = 'dead';
  // Sync the live snapshot immediately (not just on the next update frame),
  // so Combat reading ctx.animals / the 'animals' event never sees a
  // dead animal as alive.
  if (a.snap) { a.snap.alive = false; a.snap.state = 'dead'; a.snap.hp = 0; }
  hideAnimal(a);
  // A dead hero hides its group immediately and triggers re-selection.
  if (isHeroAnimal(a)) { clearHero(a.kind); heroTimer = 0; }
  markMatricesDirty();
  if (busRef) {
    // A killed fish yields fish, not meat — cooked fish needs it
    // (iteration 3 integration fix; Inventory/Survival charge 'fish').
    // Iteration 4 (TOOLTESTS §7 double-meat bug): NO 'gather' when
    // cause === 'snare' — the snare's meat comes from collecting the
    // trap (Inventory's collect gather), never from the kill. A snared
    // rabbit would otherwise grant 2 meat. Bow/damage kills ('hunt')
    // and fish kills keep the gather emit exactly as before.
    if (cause !== 'snare') {
      busRef.emit('gather', {
        type: a.kind === 'fish' ? 'fish' : 'meat',
        amount: MEAT_YIELD[a.kind] || 1,
        pos: { x: a.x, z: a.z },
      });
    }
    // Combat prunes its snapshot on this (see combat.js onAnimalDied);
    // `cause` is 'hunt' for a bow/damage kill, 'snare' for a trap catch.
    busRef.emit('animalDied', { id: a.id, kind: a.kind, type: a.kind, cause: cause || 'hunt' });
  }
}

function respawnAnimal(a) {
  let spot;
  if (a.kind === 'deer') spot = sampleLand(spawnRng.deer, 2, 25, 420);
  else if (a.kind === 'rabbit') spot = sampleLand(spawnRng.rabbit, 2, 15, 420);
  else if (a.kind === 'wolf') spot = wolfDen ? sampleNearDen(spawnRng.wolf, wolfDen, 30) : sampleHill(spawnRng.wolf, 18, 420);
  else spot = sampleShallows(spawnRng.fish);
  a.x = spot.x; a.z = spot.z;
  a.homeX = spot.x; a.homeZ = spot.z;
  a.heading = aiRng() * Math.PI * 2;
  a.hp = MAX_HP[a.kind];
  a.alive = true;
  a.state = 'idle';
  a.timer = 1 + aiRng() * 2;
  a.biteTimer = 0;
  a.hopY = 0;
  a.graze = 0;
}

function onDamage(payload) {
  // Pause guard (ITERATION2 §1): damage is event-driven, not dt-driven,
  // so the dt <= 0 guard in update() cannot stop it. While paused, drop
  // animal-targeted damage instead of killing / granting meat / starting
  // a respawn timer — no game state may advance while the game is held.
  // stateRef.paused is undefined (falsy) on branches without the pause
  // flag, so this is a no-op there. Combat also gets dt = 0 while paused,
  // so in practice no such event should arrive; this is defence in depth.
  if (stateRef && stateRef.paused) return;
  // Only animal-targeted damage: { target: 'animal', id, amount }.
  // Player damage ({ amount, source }) has no target and is ignored here.
  if (!payload || payload.target !== 'animal' || payload.id == null) return;
  for (let i = 0; i < animals.length; i++) {
    const a = animals[i];
    // NOTE: `continue`, not `return` — an early return here only ever
    // applied damage to animals[0] (deer-0) and silently dropped every
    // other hit (found by the Combat builder's harness, 2026-11-27).
    if (a.id !== payload.id || !a.alive) continue;
    a.hp -= typeof payload.amount === 'number' ? payload.amount : 1;
    if (a.hp <= 0) killAnimal(a, 'hunt');
    return;
  }
}

// How far from a snare a rabbit must be to count as having wandered
// into it when Inventory reports a catch by position (no id).
// 120 m (iteration 4, was 15): a snare sits armed for 180 game-minutes
// and rabbits wander at 1.2 m/s across a meadow of radius 420 m — the
// snare catches a rabbit that crossed it during the armed period, not
// one standing next to it when the timer fires. 120 m is the honest
// middle: a rabbit that could plausibly have passed the snare, not any
// rabbit on the island.
const SNARE_CATCH_RADIUS = 120;

function onTrap(payload) {
  // Snare catch claim from Inventory/Combat (ITERATION3 §4): the trap
  // logic lives there; this module only performs the catch. Same pause
  // guard as onDamage — a catch is game state advancing. Placement-time
  // 'trap' events carry no animal id and are ignored; so is a claim for
  // a non-rabbit or an already-dead animal.
  //
  // ONE KILL PER ARMING (iteration 5, ITERATION5.md §3): Inventory emits
  // 'trap' {type:'snare'} for EVERY lifecycle step of a snare — 'placed'
  // when it is armed, 'caught' when the timer fires, 'collected' when
  // the player picks it up — and the position claim below used to kill
  // the nearest live rabbit within SNARE_CATCH_RADIUS on EVERY one of
  // them (iteration-4 check 10: one snare killed two rabbits, placed +
  // caught; 'collected' would have been a third kill had a rabbit been
  // in range). A snare is a single loop of fibre; it holds one animal.
  // Only the 'caught' event is a catch: 'placed' and 'collected' must
  // kill nothing. The 'caught' kill itself emits NO 'gather' (see
  // killAnimal) — the meat comes only from Inventory's collect gather —
  // so one arming yields exactly one dead rabbit and exactly one meat.
  if (stateRef && stateRef.paused) return;
  if (!payload || payload.type !== 'snare') return;
  if (payload.id != null) {
    // Directed claim naming one animal: a single animal by construction,
    // so it can only ever kill one — but a lifecycle result other than
    // 'caught' is still not a catch. A result-less claim is the legacy
    // directed shape (see header) and counts as a catch.
    if (payload.result != null && payload.result !== 'caught') return;
    for (let i = 0; i < animals.length; i++) {
      const a = animals[i];
      // Same `continue`-not-`return` rule as onDamage (see there).
      if (a.id !== payload.id || !a.alive) continue;
      if (a.kind !== 'rabbit') return; // snares catch rabbits only
      killAnimal(a, 'snare');
      return;
    }
    return;
  }
  // Position claim (Inventory's shape: {type:'snare', result, pos}):
  // only a 'caught' result kills. 'placed' arms the snare and
  // 'collected' picks it up — neither is a catch.
  if (payload.result !== 'caught') return;
  // Integration fix: Inventory reports a catch by position, not by id
  // (it cannot see the animals). Kill the nearest live rabbit within
  // SNARE_CATCH_RADIUS of the snare — the rabbit that wandered into it.
  // If none is that close, no rabbit dies; Inventory's abstract catch
  // still yields its meat on collect (known edge case, documented).
  if (!payload.pos) return;
  let best = null;
  let bestD2 = SNARE_CATCH_RADIUS * SNARE_CATCH_RADIUS;
  for (let i = 0; i < animals.length; i++) {
    const a = animals[i];
    if (!a.alive || a.kind !== 'rabbit') continue;
    const dx = a.x - payload.pos.x;
    const dz = a.z - payload.pos.z;
    const d2 = dx * dx + dz * dz;
    if (d2 <= bestD2) { best = a; bestD2 = d2; }
  }
  if (best) killAnimal(best, 'snare');
}

// ------------------------------------------------------------------- exports
export function init(ctx) {
  if (initialized) dispose();
  ctxRef = ctx || {};
  sceneRef = ctxRef.scene || null;
  stateRef = ctxRef.state || null;
  busRef = ctxRef.bus || null;
  initGeneration++;

  buildMeshes();

  // Spawn: fixed counts, seeded RNG, terrain height bands (see header).
  for (let i = 0; i < DEER_COUNT; i++) {
    animals.push(makeAnimal('deer', i, sampleLand(spawnRng.deer, 2, 25, 420)));
  }
  for (let i = 0; i < RABBIT_COUNT; i++) {
    animals.push(makeAnimal('rabbit', i, sampleLand(spawnRng.rabbit, 2, 15, 420)));
  }
  // Wolves spawn as one pack around a seeded hill den (see sampleNearDen).
  const den = sampleHill(spawnRng.wolf, 18, 420);
  wolfDen = den;
  for (let i = 0; i < WOLF_COUNT; i++) {
    animals.push(makeAnimal('wolf', i, sampleNearDen(spawnRng.wolf, den, 30)));
  }
  for (let i = 0; i < FISH_COUNT; i++) {
    const a = makeAnimal('fish', i, sampleShallows(spawnRng.fish));
    a.state = 'swim';
    animals.push(a);
  }

  // Live snapshot: one plain object per animal, mutated in place each frame.
  for (let i = 0; i < animals.length; i++) {
    const a = animals[i];
    const snap = {
      id: a.id, kind: a.kind,
      x: a.x, z: a.z, y: BODY_Y[a.kind],
      alive: true, state: a.state, hp: a.hp,
    };
    a.snap = snap; // back-link so killAnimal() can sync it immediately
    snapshot.push(snap);
  }
  // Expose positions to Combat / other modules via the shared ctx object
  // (same array reference every frame — see header "HOW COMBAT FINDS ANIMALS").
  ctxRef.animals = snapshot;

  if (busRef) {
    unsubDamage = busRef.on('damage', onDamage);
    unsubTrap = busRef.on('trap', onTrap);
  }
  emitTimer = 0;
  // Hero path + night observability start fresh each init.
  heroTimer = 0;
  prevHour = stateRef && stateRef.time ? stateRef.time.hour : null;
  prevPackHunting = false;
  // GLB upgrade (no-op while USE_GLB_MODELS is false); primitives unaffected.
  tryUpgradeToModels(ctxRef).catch(() => {});
  initialized = true;
}

export function update(dt, ctx) {
  if (!initialized) return;
  // Pause guard (ITERATION2 §1): main.js passes dt = 0 when state.paused,
  // and the dt <= 0 guard below already no-ops that. This explicit check is
  // belt-and-braces — even a non-zero dt from any other caller must not
  // advance movement, bite/respawn/emit timers, AI state, or wolvesActive
  // while paused. state.paused is undefined (falsy) on branches without
  // the flag, so this is a no-op there. Checked before the dt clamp so a
  // paused frame never touches timers even if dt > 0 were passed in.
  const pausedState = (ctx && ctx.state) || stateRef;
  if (pausedState && pausedState.paused) return;
  dt = clamp(typeof dt === 'number' ? dt : 0, 0, 0.05);
  if (dt <= 0) return;
  if (ctx) { stateRef = ctx.state || stateRef; busRef = ctx.bus || busRef; }

  // Drain queued GLB swaps on the main update path (pause-safe: this
  // point is never reached while paused). A failed swap keeps primitives.
  while (pendingGlbSwaps.length > 0) {
    const pending = pendingGlbSwaps.shift();
    try {
      swapKindToGlb(pending.kind, pending.group);
    } catch (e) {
      console.warn(`[animals] GLB swap failed for ${pending.kind}, keeping primitives:`, e);
      modelStatus[pending.kind] = 'missing';
    }
  }

  // Drain queued hero groups on the main update path (pause-safe, same
  // pattern as the GLB swaps above). A failed build keeps instanced.
  while (pendingHeroGroups.length > 0) {
    const pending = pendingHeroGroups.shift();
    try {
      buildHeroSlot(pending.kind, pending.group, pending.animations);
    } catch (e) {
      console.warn(`[animals] hero group failed for ${pending.kind}, keeping instanced:`, e);
      heroSetupState[pending.kind] = 'failed';
    }
  }

  const st = stateRef;
  const px = st && st.player ? st.player.pos.x : 0;
  const pz = st && st.player ? st.player.pos.z : 0;
  const playerAlive = !!(st && st.player && st.player.alive);
  const hour = st && st.time ? st.time.hour : 9;
  const isNight = hour >= NIGHT_START || hour < NIGHT_END;
  // Wolves active at night — the flag other modules read.
  if (st && st.world) st.world.wolvesActive = isNight;

  // Dusk howl (iteration 4 §10): when the clock CROSSES into night
  // (prev hour < 19, current hour >= 19), emit 'howl' { x, z } once
  // per night, positioned at the wolf den. A crossing test, not an
  // equality test: a harness/clock jump 18 → 20 must still howl
  // (integration fix — the old `hour === 19` test skipped it entirely).
  if (prevHour !== null && prevHour < NIGHT_START && hour >= NIGHT_START && wolfDen && busRef) {
    busRef.emit('howl', { x: wolfDen.x, z: wolfDen.z });
  }
  prevHour = hour;

  // Night pack state, computed once per frame: the first wolf that can
  // see the player rallies the pack. (No allocation: plain arithmetic.)
  let packHunting = false;
  let packX = 0;
  let packZ = 0;
  if (isNight && playerAlive) {
    for (let w = 0; w < animals.length; w++) {
      const cand = animals[w];
      if (cand.kind !== 'wolf' || !cand.alive) continue;
      const dx = cand.x - px;
      const dz = cand.z - pz;
      if (dx * dx + dz * dz < FLEE_RADIUS.wolf * FLEE_RADIUS.wolf) {
        packHunting = true;
        packX = cand.x;
        packZ = cand.z;
        break;
      }
    }
  }

  // Pack rally warning (iteration 4 §10): when packHunting transitions
  // false -> true at night, emit 'packRally' { x, z, count } once per
  // rally (x/z = the rallying wolf's position, count = alive wolves).
  // Re-arms only when packHunting goes false again.
  if (packHunting && !prevPackHunting && busRef) {
    let aliveWolves = 0;
    for (let w = 0; w < animals.length; w++) {
      if (animals[w].kind === 'wolf' && animals[w].alive) aliveWolves++;
    }
    busRef.emit('packRally', { x: packX, z: packZ, count: aliveWolves });
  }
  prevPackHunting = packHunting;

  // Hero re-selection, at most every HERO_REEVAL_INTERVAL seconds.
  heroTimer -= dt;
  if (heroTimer <= 0) {
    selectHeroes(px, pz);
    heroTimer = HERO_REEVAL_INTERVAL;
  }

  const fire = campfirePos();
  const dFirePlayer = fire ? Math.hypot(px - fire.x, pz - fire.z) : Infinity;

  for (let i = 0; i < animals.length; i++) {
    const a = animals[i];
    const snap = snapshot[i];

    if (!a.alive) {
      a.respawnTimer -= dt;
      if (a.respawnTimer <= 0) respawnAnimal(a);
      else { snap.alive = false; snap.state = 'dead'; snap.hp = 0; continue; }
    }
    if (a.biteTimer > 0) a.biteTimer -= dt;

    const dPlayer = distToPlayer(a, { x: px, z: pz });
    const groundY = a.kind === 'fish' ? 0 : getHeight(a.x, a.z);

    if (a.kind === 'fish') {
      // Swim in small loops around the orbit centre; flee slowly if the
      // player wades very close. Always stays in the shallows ring.
      a.orbitAngle += a.orbitDir * (WANDER_SPEED.fish / a.orbitRadius) * dt;
      let tx = a.homeX + Math.cos(a.orbitAngle) * a.orbitRadius;
      let tz = a.homeZ + Math.sin(a.orbitAngle) * a.orbitRadius;
      let speed = WANDER_SPEED.fish;
      if (playerAlive && dPlayer < FLEE_RADIUS.fish) {
        a.state = 'flee';
        tx = a.x + (a.x - px);
        tz = a.z + (a.z - pz);
        speed = FLEE_SPEED.fish;
      } else {
        a.state = 'swim';
      }
      // Keep the orbit centre inside the shallows ring (r 470-500).
      const dc = Math.sqrt(a.homeX * a.homeX + a.homeZ * a.homeZ);
      if (dc < 470 || dc > 500) {
        const s = clamp(dc, 470, 500) / (dc || 1);
        a.homeX *= s; a.homeZ *= s;
      }
      turnToward(a, headingTo(a, tx, tz), 2.0, dt);
      a.x += Math.cos(a.heading) * speed * dt;
      a.z -= Math.sin(a.heading) * speed * dt;
      // Gentle vertical bob, always just below sea level.
      const y = BODY_Y.fish + Math.sin(a.orbitAngle * 2) * 0.08;
      writeAnimalInstances(a, y, groundY);
      snap.x = a.x; snap.z = a.z; snap.y = y; snap.state = a.state; snap.hp = a.hp;
      continue;
    }

    // ---- land animals: deer / rabbit / wolf ----
    if (a.kind === 'wolf' && isNight && playerAlive) {
      // Night hunt, in a pack: chase if this wolf sees the player, or if
      // a pack-mate that sees the player is rallying it from close by.
      const seesPlayer = dPlayer < FLEE_RADIUS.wolf;
      const pdx = a.x - packX;
      const pdz = a.z - packZ;
      const rallied = packHunting && (pdx * pdx + pdz * pdz) < PACK_RALLY_RADIUS * PACK_RALLY_RADIUS;
      if (seesPlayer || rallied) {
        // Face the chase target FIRST: the fire checks below must test the
        // heading the wolf will actually move along this frame.
        // Check-then-turn let a turn after the check step inside the light.
        const off = a.index * 1.7;
        const chaseTx = px + Math.cos(off) * PACK_FLANK_DIST;
        const chaseTz = pz + Math.sin(off) * PACK_FLANK_DIST;
        turnToward(a, headingTo(a, chaseTx, chaseTz), 3.0, dt);
        if (fire && distToFire(a.x, a.z) < CAMPFIRE_LIGHT_RADIUS) {
          // Caught inside the light (fire lit under it): about-face and
          // get out at once — a gradual turn would step deeper first.
          // No bite.
          a.state = 'prowl';
          a.heading = headingTo(a, a.x + (a.x - fire.x), a.z + (a.z - fire.z));
          moveForward(a, FLEE_SPEED.wolf, dt);
        } else if (fire && dFirePlayer < CAMPFIRE_LIGHT_RADIUS) {
          // The player is inside the light: the pack prowls the edge of
          // the circle, drifting around it — waiting, not closing in.
          // The circle is anchored to the wolf's own angle around the
          // fire on entry, so its path never cuts a chord across the
          // light. The step itself is fire-guarded (see moveWolfGuarded).
          if (a.state !== 'prowl') a.prowlAngle = Math.atan2(-(a.z - fire.z), a.x - fire.x);
          a.state = 'prowl';
          a.prowlAngle += dt * PROWL_CIRCLE_SPEED * (a.index % 2 === 0 ? 1 : -1);
          const tx = fire.x + Math.cos(a.prowlAngle) * (CAMPFIRE_LIGHT_RADIUS + 2);
          const tz = fire.z - Math.sin(a.prowlAngle) * (CAMPFIRE_LIGHT_RADIUS + 2);
          turnToward(a, headingTo(a, tx, tz), 2.5, dt);
          moveWolfGuarded(a, PROWL_SPEED, dt);
        } else if (fire && wouldEnterFire(a, FLEE_SPEED.wolf, dt)) {
          // The chase would carry this wolf into the light: peel off and
          // circle the edge instead of crossing it.
          a.state = 'prowl';
          moveWolfGuarded(a, PROWL_SPEED, dt);
        } else {
          // Open chase: flank offset per wolf so the pack rings the
          // player instead of stacking on a single point.
          a.state = 'chase';
          moveForward(a, FLEE_SPEED.wolf, dt);
          if (dPlayer < 1.8 && a.biteTimer <= 0) {
            a.biteTimer = WOLF_BITE_COOLDOWN;
            if (busRef) busRef.emit('damage', { amount: WOLF_BITE_DAMAGE, source: 'wolf' });
          }
        }
      } else {
        a.state = 'wander';
        turnToward(a, headingTo(a, a.targetX, a.targetZ), 2.0, dt);
        moveForward(a, WANDER_SPEED.wolf, dt);
        if (Math.abs(a.x - a.targetX) < 1.5 && Math.abs(a.z - a.targetZ) < 1.5) {
          pickWanderTarget(a, 40, 2, 30);
        }
      }
    } else if (a.kind === 'wolf' && isNight && !playerAlive) {
      chooseIdleBehaviour(a, dt);
    } else if ((a.kind === 'deer' && playerAlive && dPlayer < FLEE_RADIUS.deer) ||
               (a.kind === 'rabbit' && playerAlive && dPlayer < FLEE_RADIUS.rabbit)) {
      // Flee directly away from the player.
      a.state = 'flee';
      a.timer = 0.8;
      const away = Math.atan2(-(a.z - pz), a.x - px);
      turnToward(a, away, 4.0, dt);
      moveForward(a, FLEE_SPEED[a.kind], dt);
    } else if (a.state === 'flee') {
      // Keep running until clear, then settle: deer stand and watch the
      // player (alert) before grazing again; rabbits just stop.
      if (dPlayer > FLEE_RADIUS[a.kind] * 2.2 || a.timer <= 0) {
        if (a.kind === 'deer') { a.state = 'alert'; a.timer = 1.5 + aiRng() * 1.5; }
        else { a.state = 'idle'; a.timer = 0.5 + aiRng(); }
      } else {
        a.timer -= dt;
        const away = Math.atan2(-(a.z - pz), a.x - px);
        turnToward(a, away, 4.0, dt);
        moveForward(a, FLEE_SPEED[a.kind], dt);
      }
    } else if (a.state === 'wander') {
      a.timer -= dt;
      turnToward(a, headingTo(a, a.targetX, a.targetZ), 2.5, dt);
      moveForward(a, WANDER_SPEED[a.kind], dt);
      if ((Math.abs(a.x - a.targetX) < 1.5 && Math.abs(a.z - a.targetZ) < 1.5) || a.timer <= 0) {
        a.state = 'idle'; a.timer = 0.5 + aiRng();
      }
    } else {
      // idle / graze / alert / wolf daytime: pick the next behaviour.
      if (a.state === 'alert') {
        // Stand and watch the player, then settle back to idle/graze.
        a.timer -= dt;
        if (playerAlive) turnToward(a, headingTo(a, px, pz), 3.0, dt);
        if (a.timer <= 0) { a.state = 'idle'; a.timer = 0.5 + aiRng(); }
      } else {
        chooseIdleBehaviour(a, dt);
      }
    }

    // Daytime wolves that drifted downhill walk back toward their den.
    if (a.kind === 'wolf' && !isNight && groundY < 12) {
      a.state = 'wander';
      a.targetX = a.homeX; a.targetZ = a.homeZ;
      turnToward(a, headingTo(a, a.homeX, a.homeZ), 2.5, dt);
      moveForward(a, WANDER_SPEED.wolf, dt);
    }

    // Head pose: deer lower their head while grazing; rabbits/wolves keep it up.
    const grazeTarget = a.state === 'graze' ? 1 : 0;
    a.graze = clamp(a.graze + (grazeTarget - a.graze) * Math.min(1, dt * 3), 0, 1);

    // Rabbit hop: vertical sine bounce only while moving — faster when fleeing.
    if (a.kind === 'rabbit' && (a.state === 'wander' || a.state === 'flee')) {
      a.hopPhase += dt * (a.state === 'flee' ? 13 : 9);
      a.hopY = Math.abs(Math.sin(a.hopPhase)) * 0.22;
    } else {
      a.hopY = lerp(a.hopY, 0, Math.min(1, dt * 8));
    }

    // ---- write this animal's instances (y from terrain every frame) ----
    const bodyY = groundY + BODY_Y[a.kind] + a.hopY;
    writeAnimalInstances(a, bodyY, groundY);
    // Hero animals also drive their GLTF group + mixer (no-op unless hero).
    if (isHeroAnimal(a)) updateHero(a, groundY, dt);

    snap.x = a.x; snap.z = a.z; snap.y = bodyY; snap.alive = true;
    snap.state = a.state; snap.hp = a.hp;
  }

  markMatricesDirty();

  // Throttled position broadcast for Combat / HUD (same live array).
  emitTimer += dt;
  if (emitTimer >= SNAPSHOT_INTERVAL && busRef) {
    emitTimer = 0;
    busRef.emit('animals', snapshot);
  }
}

export function dispose() {
  if (unsubDamage) { unsubDamage(); unsubDamage = null; }
  if (unsubTrap) { unsubTrap(); unsubTrap = null; }
  for (let i = 0; i < meshes.length; i++) {
    if (sceneRef) sceneRef.remove(meshes[i]);
    meshes[i].dispose();
  }
  meshes.length = 0;
  // Hero groups + mixers (iteration 4 §9): remove the groups, stop and
  // uncache the mixers, reset setup state so a later init starts clean.
  for (const kind of HERO_KINDS) {
    const slot = heroSlots[kind];
    if (slot) {
      if (slot.mixer && typeof slot.mixer.stopAllAction === 'function') {
        try { slot.mixer.stopAllAction(); } catch (e) { /* ignore */ }
      }
      if (slot.mixer && typeof slot.mixer.uncacheRoot === 'function') {
        try { slot.mixer.uncacheRoot(slot.group); } catch (e) { /* ignore */ }
      }
      if (sceneRef) sceneRef.remove(slot.group);
      heroSlots[kind] = null;
    }
    heroSetupState[kind] = 'idle';
  }
  pendingHeroGroups.length = 0;
  heroApiMissing = false;
  heroWarned.deer = heroWarned.wolf = false;
  heroTimer = 0;
  prevHour = null;
  prevPackHunting = false;
  for (let i = 0; i < disposables.length; i++) disposables[i].dispose();
  disposables.length = 0;
  animals.length = 0;
  snapshot.length = 0; // ctx.animals still points here: now an empty array
  deerBody = deerHead = deerLegs = deerAntler = null;
  rabbitBody = rabbitEar = null;
  wolfBody = wolfHead = wolfLegs = null;
  fishBody = null;
  primMeshes = { deer: [], rabbit: [], wolf: [], fish: [] };
  glbMeshes = { deer: null, rabbit: null, wolf: null };
  for (const k of Object.keys(glbScale)) delete glbScale[k];
  swappedKinds.clear();
  pendingGlbSwaps.length = 0;
  glbAttempted = false;
  wolfDen = null;
  modelStatus.deer = modelStatus.rabbit = modelStatus.wolf = 'unchecked';
  sceneRef = null; stateRef = null; busRef = null; ctxRef = null;
  emitTimer = 0;
  initialized = false;
}

// Debug getter (iteration 4 §7): the seeded wolf den, or null before
// init / after dispose. Same pattern as Vegetation's getLooseStoneNodes.
// QA's fallback for the deterministic wolf shot: teleport to the den.
export function getWolfDen() {
  return wolfDen ? { x: wolfDen.x, z: wolfDen.z } : null;
}

// Debug getter for the hero path (harness / QA): per kind, the current
// hero animal id, the playing clip name, the mesh count of the hero
// group, the mixer time, and whether the group is visible and in the
// scene — or null when the kind has no hero group. Observability only;
// no game code null-guards on this.
export function getHeroDebug() {
  const out = {};
  for (const kind of HERO_KINDS) {
    const slot = heroSlots[kind];
    if (!slot) { out[kind] = null; continue; }
    out[kind] = {
      animalId: slot.animal ? slot.animal.id : null,
      clipName: slot.currentClipName,
      meshCount: slot.meshCount,
      mixerTime: slot.mixer ? slot.mixer.time : 0,
      visible: slot.group.visible,
      inScene: !!slot.group.parent,
    };
  }
  return out;
}
