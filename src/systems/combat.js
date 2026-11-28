// Combat — melee axe swing (primary), unarmed swing, bow (secondary).
// Owner: Combat builder. CONTRACTS.md section 2 interface: init(ctx) /
// update(dt, ctx) / dispose(). Talks to other modules ONLY via state + bus.
// NEVER imports animals.js or any other src/systems|world|ui module.
//
// ===========================================================================
// INTEGRATION CONTRACT — read this before wiring Animals / Inventory / HUD.
// ===========================================================================
// TUNING (documented, single place to change):
//   AXE_DAMAGE = 25, UNARMED_DAMAGE = 5, BOW_DAMAGE = 30
//   MELEE_RANGE = 2.5 m (raycast from camera centre), BOW_RANGE = 60 m
//   ATTACK_COOLDOWN = 0.5 s between swings, SWING_DURATION = 0.28 s,
//   swing impact (hit test) lands at SWING_HIT_AT = 0.12 s into the swing.
//   Stamina costs: axe 8, unarmed 4, bow 6. Combat CHECKS stamina and
//   refuses the swing if stamina < cost, and DRAINS it directly from
//   state.player.stamina (integration fix 2026-11-27: Player owns sprint
//   drain/regen, Combat owns attack cost, Survival owns neither).
//
// INPUT:
//   Left mouse (button 0) on the renderer canvas, ONLY while pointer locked
//   (document.pointerLockElement === renderer.domElement; main.js requests
//   the lock on Play). Left click = axe/unarmed swing, or loose an arrow
//   while aiming with the bow. Right mouse hold (button 2) = aim bow
//   (only if the player has a bow — see below). contextmenu is suppressed
//   on the canvas so right-click aiming works.
//
// AXE / BOW OWNERSHIP (assumptions — Inventory owns recipes):
//   Axe:  state.flags.hasAxe (exists in gameState.js). No axe -> the player
//         still gets a weak UNARMED swing (5 dmg, shorter reach feel via
//         the same 2.5 m raycast) so combat is never a dead input.
//   Bow:  state.flags.hasBow (in gameState.js since integration fix
//         2026-11-27; Combat still falls back to `state.inventory.bow > 0`).
//         If neither is set, right-click does
//         nothing and no arrow is fired. This is an open integration point.
//
// ANIMAL TARGETING — BOTH mechanisms implemented (main integration point):
//   (A) BUS LIST (preferred): Animals emits, throttled every 0.5s,
//       bus.emit('animals', [{ id, kind, x, z, y, alive, state, hp }, ...])
//       Combat normalises that in onAnimals() to the canonical shape
//       { id, type, x, y, z, health, alive } (kind->type, hp->health) and
//       keeps the latest snapshot and
//       uses it as a cone check (range + angle to camera forward) as a
//       fallback when the raycast misses, and to resolve the arrow's
//       proximity hit. Iteration 3: the hit checks prefer the LIVE list
//       ctx.animals (same array Animals mutates in place every frame,
//       shared via main.js's single ctx) over the throttled snapshot,
//       because a fleeing animal moves ~2.75 m between bus emits and a
//       shot must not wait for the next emit. Raw entries are read
//       inline (kind/type, hp/health) — the normalisation is unchanged.
//       Animals should also emit
//       bus.emit('animalDied', { id, type }) so the snapshot can be pruned.
//       NOTE: as of this commit Animals is still a stub and emits nothing —
//       mechanism (A) is implemented and waiting; mechanism (B) works today
//       against any meshes that follow the userData convention below.
//   (B) SCENE RAYCAST (fallback, works now): on swing impact Combat raycasts
//       from the camera centre against scene.children (recursive) and takes
//       the nearest hit whose object — or any ancestor up to 4 levels up —
//       carries  mesh.userData.animal = { id, type, health }.
//       Animals MUST set userData.animal on every animal mesh (ideally on
//       the group root AND each child mesh, so instanced/merged parts hit).
//       `id` must be stable per animal; `type` e.g. 'deer' | 'wolf' | 'boar'.
//       Hits are resolved raycast-first, bus-cone second; the first hit in
//       either path wins. Non-animal geometry in the ray path blocks the
//       swing (raycast returns the nearest object, animal or not) —
//       intentional: you cannot hit a deer through a tree.
//
// EMITS (exact payload shapes):
//   bus.emit('damage', { amount, source: 'player', target: 'animal',
//                        id, type, weapon: 'axe'|'unarmed'|'bow',
//                        pos: { x, y, z } })   // hit point in world coords
//       Animals listens and applies health loss. Combat NEVER mutates an
//       animal object directly. Damage numbers: axe 25, unarmed 5, bow 30.
//   bus.emit('hit', { pos: { x, y, z }, amount, weapon, id, type })
//       Particles / HUD listen for impact VFX + floating damage numbers.
//   bus.emit('combat', { event: 'swing'|'shoot'|'miss'|'hurt',
//                        weapon, staminaCost?, amount?, source? })
//       'swing'/'shoot' fire on every attempted attack (Survival: drain
//       staminaCost here; Audio: swing whoosh). 'miss' fires when a swing
//       or arrow hits nothing. 'hurt' fires when the player is bitten (below).
//   bus.emit('playerHurt', { amount, source })  // HUD: red flash / shake cue.
//       Emitted when Combat hears a wolf bite (below). HUD owns the DOM;
//       Combat never touches document.body.
//
// ITERATION 3 (Combat):
//   - BOW VS ANIMALS: the 'damage' emit above already reaches Animals,
//     which applies hp loss and on kill emits 'gather' {type:'meat'} —
//     Inventory adds it, so a bow kill feeds the cooking loop (meat ->
//     cookedMeat at a campfire) with no new event. What iteration 3
//     FIXED in this file is the hit itself: the arrow's bus-snapshot
//     fallback used a point check (0.6 m radius) against a 45 m/s arrow
//     stepping 2.25 m/frame, so most shots tunnelled past the animal,
//     and the raycast path can never fire because Animals sets no
//     userData.animal on its InstancedMeshes (reported to the lead —
//     Animals-owned). The fallback is now a segment check: closest
//     approach of this frame's arrow segment to the animal's body
//     column (vertical segment, half-height 0.7 m, centred on the
//     snapshot y), so a level shot from eye height (1.7 m) connects
//     with a deer/wolf body instead of sailing 0.8 m over it.
//   - SPIKE TRAPS: Combat learns trap positions ONLY from the bus —
//     'craft' {item:'spikeTrap'} (Inventory's craft emit; position is
//     the player's position at craft time, the same pattern Save uses)
//     and 'craft' {item, pos, restored:true} (Save's load-restore
//     emit, which carries the saved position). No import of Inventory
//     or Save, no invented state. Each update, a live wolf within
//     TRAP_RADIUS of a ready trap takes SPIKE_TRAP_DAMAGE via the same
//     'damage' {target:'animal'} shape Animals already handles, plus
//     'hit' (VFX) and the new 'trap' {type:'spiketrap', result:'hit'}
//     event (CONTRACTS §4, iteration 3). A trap re-triggers after
//     TRAP_RETRIGGER seconds. Traps damage wolves only (ITERATION3 §4).
//     CROSS-FILE NEEDS (not this file): Inventory must add the
//     spikeTrap recipe, and Save must add 'spikeTrap' to
//     STRUCTURE_TYPES, or traps neither craft nor persist — Combat's
//     listener is ready and waiting for both.
//   - SURVIVAL BUG (pre-existing, NOT this file): Survival's 'damage'
//     listener applies health loss for EVERY 'damage' event with no
//     target/source filter, so every animal-directed hit this module
//     emits (axe/bow/trap) also damages the PLAYER by the same amount.
//     The fix is one filter in survival.js (ignore target:'animal') —
//     reported to the lead, not edited here.
//
//   UPDATE (iteration 5, observed on this branch): survival.js NOW
//   has that filter (`if (target === 'animal') return;` in its
//   'damage' handler), so the bug is fixed at the source. The i5
//   harness asserts it: player health is unchanged after a bow kill.
//
// ITERATION 5 (Combat):
//   - BOW AIM, SCRIPTED LIVE SHOT (§7b): the only way to loose an
//     arrow in the browser is onMouseDown, which needs pointer lock
//     (headless cannot grant it), so bow aim was "untestable headless"
//     for four iterations. The fix is `debugShoot(ctx)` (exported
//     below, HARNESS-ONLY — no DOM path calls it): it runs exactly
//     tryShoot's path (hasBow check, stamina cost, cooldown, arrow
//     spawn from the camera, 'combat' {event:'shoot'}), so the arrow
//     flight + segment check + 'damage' {target:'animal'} run for
//     real in node. The DOM mouse path (pointer lock -> mousedown ->
//     tryShoot) is the ONLY untested link and stays browser-only.
//   - SPIKE-WALL BARRICADE (§10, base defence): a placeable built
//     structure that damages wolves pushing through it, reusing the
//     spike-trap damage path — NOT a new one. Positions come ONLY
//     from the bus ('craft' {item:'spikeWall'} fresh, 'craft'
//     {item, pos, restored:true} on load), into a SEPARATE
//     spikeWalls list (never merged into spikeTraps: different
//     radius/cooldown). Per-frame check reuses updateSpikeTraps'
//     shape: one wolf per wall per trigger, per-wall cooldown,
//     'damage' {source:'trap', target:'animal', weapon:'spikewall'}
//     + 'hit' + 'trap' {type:'spikewall', result:'hit'}.
//     "Blocks approach" (wolves steering around wall positions) is
//     ANIMALS' movement code, NOT this file — this module is only
//     the damage-through path. If Animals has not implemented the
//     block by merge time, that is an open item, not a Combat gap.
//     CROSS-FILE NEEDS (not this file): Inventory must add the
//     'spikeWall' recipe (then its generic _placeTrap emits 'craft'
//     {item, pos} + 'trap' {type:'spikeWall', result:'placed'}
//     for free), and Save must add 'spikeWall' to STRUCTURE_TYPES
//     (and, like spikeTrap, to MULTI_ENTRY_TYPES, or only one wall
//     persists) — Combat's listener already handles the restore
//     shape, so the Save side is a one-line (per list) integration.
//   - PACK-HUNT / FIRELIGHT DETERRENCE (§7d support): the rally +
//     firelight logic lives in Animals; Combat's part is only to be
//     wired into the same node scenario (it hears wolf bites as
//     'playerHurt' / 'combat' {event:'hurt'} feedback) and to NOT
//     interfere — see scripts/harness-i5-combat.mjs, which stages
//     the night + campfire + rally scenario and proves 0 bites
//     inside the 12 m light and bites resuming outside it.
//
// LISTENS:
//   bus.on('damage', ...) — ONLY for source === 'wolf' (Animals attacking
//       the player). Expected payload: { amount, source: 'wolf',
//       target?: 'player', id?, type?: 'wolf' }. On receipt Combat does
//       HIT FEEDBACK ONLY: a brief camera/viewmodel shake + 'playerHurt'
//       + 'combat' {event:'hurt'} emits. It does NOT apply health damage —
//       Survival owns player health. (Wolf bite damage is 15 by design;
//       Combat reads amount from the payload and never hard-codes it.)
//   bus.on('animals', ...) / bus.on('animalDied', ...) — see (A) above.
//   Own 'damage' emits (source 'player') are ignored by this listener.
//
// FEEDBACK (no DOM access — HUD owns document.body):
//   - Procedural axe viewmodel (primitives, attached to the camera) swings
//     on every attack; bow viewmodel raises while aiming.
//   - Tiny camera shake on player-hit and on being bitten. This is an
//     ADDITIVE rotation offset applied in update() AFTER Player's update
//     (registry order: player runs before combat) and relies on Player
//     setting the camera rotation absolutely each frame, so the offset is
//     transient and never accumulates. Amplitude <= 0.02 rad, decays in
//     ~0.15 s. If Player ever switches to incremental rotation, remove the
//     camera shake and keep the viewmodel kick only.
//   - Bow aiming narrows camera FOV 75 -> 58 while aiming (restored on
//     release). Assumes no other module drives camera.fov per frame.
//
// PERFORMANCE: no per-frame allocations in update() — one Raycaster and a
//   handful of module-level temp Vector3s are reused. Raycasts happen only
//   on swing impact and while an arrow is flying (max 8 arrows), never
//   every frame when idle. No guns, no external models, procedural only.
//   init() builds a ~6-primitive viewmodel; it does not block.
//
// KNOWN LIMITS (see report): no block/parry, no spear, arrows are simple
//   straight-ish projectiles (slight gravity drop), no arrow pickup, no
//   hit-stop, melee cannot hit through walls/trees by design.

import * as THREE from 'three';
import { clamp } from '../core/utils.js';

// ---------------------------------------------------------------- tuning ---
const AXE_DAMAGE = 25;
const UNARMED_DAMAGE = 5;
const BOW_DAMAGE = 30;
const MELEE_RANGE = 2.5;      // metres, raycast from camera centre
const BOW_RANGE = 60;         // metres, max arrow flight
const ATTACK_COOLDOWN = 0.5;  // seconds between swings
// Float-noise floor for cooldowns: repeated dt subtractions leave a
// ~1 ulp (~1e-16) residue, so a cooldown of exactly 0.5 s stepped in
// 0.05 s frames reads ~5e-17 after 10 steps and refuses one more
// frame. Snapping anything below this epsilon to exactly 0 makes the
// boundary exact (a shot at t = 0.50 s is allowed, at t = 0.45 s is
// not); 1e-9 s is far below any real frame time.
const COOLDOWN_EPS = 1e-9;
const SWING_DURATION = 0.28;  // seconds, full swing animation
const SWING_HIT_AT = 0.12;    // seconds into the swing when the hit lands
const MELEE_CONE_COS = 0.82;  // ~35 deg half-angle for the bus-list fallback
const ARROW_SPEED = 45;       // m/s
const ARROW_DROP = 3.5;       // m/s^2 downward accel (slight, gamey drop)
const ARROW_MAX_LIFE = 4;     // seconds
const ARROW_HIT_RADIUS = 0.6; // metres, bus-list proximity check
const ARROW_BODY_HALF_H = 0.7; // animal body column half-height (m) for the
// arrow segment check: snapshot y is the body centre, the column spans
// y +/- 0.7 so a level shot from eye height 1.7 m still connects.
const MAX_ARROWS = 8;
// Spike traps (iteration 3, ITERATION3.md §4 — damages wolves that step
// on one). No GAME_DESIGN number exists for trap damage, so this is
// Combat-owned tuning, same status as AXE_DAMAGE: wolf 50 hp takes 3
// triggers, deer 30 takes 2, rabbit 10 takes 1 (traps only trigger on
// wolves, so the deer/rabbit numbers are moot unless the rule changes).
const SPIKE_TRAP_DAMAGE = 20;
const TRAP_RADIUS = 1.5;    // metres from the trap centre
const TRAP_RETRIGGER = 2.0; // seconds before the same trap can hurt again
const MAX_TRAPS = 16;       // cap on tracked trap positions
// Spike walls (iteration 5, ITERATION5.md §10 — base defence). A wall is
// a bigger, sturdier obstacle than a hidden trap, so all three numbers
// are deliberately larger / heavier than the trap's, for a documented
// reason each:
//   WALL_RADIUS 2.5 m (vs trap 1.5): a wall is a built section, not a
//     point — a wolf pushing anywhere along it is within ~2.5 m of the
//     wall's recorded centre. The radius is about the obstacle's size,
//     not about stealth.
//   WALL_DAMAGE 25 (vs trap 20): fixed, longer wall spikes driven into
//     a frame hit harder than a buried trap's. A wolf has 50 hp, so a
//     wall kills in 2 pushes where a trap takes 3 triggers.
//   WALL_RETRIGGER 4.0 s (vs trap 2.0): a wolf must back off and push
//     through again — the wall does not re-arm, the wolf re-approaches.
//     Net effect for a wolf that keeps pushing: dead in ~4 s either way
//     (wall 25+25, trap 20+20+20), but in two heavier hits with a longer
//     gap, so a wall is not a faster shredder than a trap, just a harder
//     one. One wolf per wall per trigger, same as traps.
const WALL_DAMAGE = 25;
const WALL_RADIUS = 2.5;    // metres from the wall centre
const WALL_RETRIGGER = 4.0; // seconds before the same wall can hurt again
const MAX_WALLS = 16;       // cap on tracked wall positions
const STAMINA_COST = { axe: 8, unarmed: 4, bow: 6 };
const SHAKE_DECAY = 0.15;     // seconds for camera shake to die out
const SHAKE_HIT = 0.012;      // rad, shake on landing a hit
const SHAKE_HURT = 0.02;      // rad, shake on being bitten
const FOV_NORMAL = 75;
const FOV_AIM = 58;

// ------------------------------------------------------------- module state ---
let ctxRef = null;          // ctx saved at init
let canvas = null;
let cooldown = 0;           // seconds until next swing allowed
let swingT = -1;            // <0 idle; else seconds since swing started
let swingHitDone = false;   // hit test already resolved for this swing
let swingWeapon = 'axe';    // weapon of the swing in progress
let aiming = false;         // right mouse held with a bow
let shakeT = 0;             // shake time remaining
let shakeAmp = 0;           // shake amplitude (rad)
// PAUSE (iteration 2, ITERATION2.md §1): main.js passes dt = 0 to every
// module while state.paused is true. Combat honours that in exactly two
// ways, and nothing else changes:
//   - update(dt) returns immediately on dt <= 0: no cooldown advance, no
//     swing progress, no hit resolution, no arrow flight, no shake, no FOV
//     lerp, no stamina drain. A mid-swing pause freezes and resumes.
//   - Event-driven paths that carry no dt (mouse input, wolf-bite bus
//     events) check isPaused(): an attack pressed while paused is dropped,
//     never queued to fire on resume; a bite arriving while paused gives
//     no shake and emits nothing. isPaused() uses the last dt seen in
//     update() AND state.paused, so both windows are covered (the frame
//     before the next update, and the toggle-to-next-frame gap).
// Combat never reads the wall clock (no Date.now / setTimeout), so there
// is no timer to freeze beyond dt.
let paused = false;         // true while the last update() saw dt <= 0
let elapsed = 0;            // total time, for idle viewmodel sway
let unsubs = [];            // bus unsubscribe fns
let animalSnapshot = [];    // latest 'animals' payload (mechanism A)
let arrows = [];            // active arrow projectiles
let spikeTraps = [];        // [{x, z, cooldown}] learned from 'craft' bus
let spikeWalls = [];        // [{x, z, cooldown}] spike-wall barricades,
// learned from the same 'craft' bus, kept SEPARATE from spikeTraps:
// different radius (2.5 vs 1.5), damage (25 vs 20) and retrigger (4 s
// vs 2 s). Merging the lists would silently apply one set of numbers
// to both structures (iteration 5 §10).
// events only (iteration 3); positions come from the payload's pos on
// load-restore, else the player's position at craft time (Save's pattern).

// Viewmodel (built in init, attached to the camera).
let viewmodel = null;       // THREE.Group holding axe / bow meshes
let axeGroup = null;
let bowGroup = null;
let axeMats = [];
let axeGeos = [];
let bowMats = [];
let bowGeos = [];
let arrowMats = [];
let arrowGeos = [];

// Reused temps — no per-frame allocations.
const raycaster = new THREE.Raycaster();
const tmpDir = new THREE.Vector3();
const tmpPos = new THREE.Vector3();
const tmpHit = new THREE.Vector3();
const tmpForward = new THREE.Vector3();
const tmpToAnimal = new THREE.Vector3();
const tmpPrev = new THREE.Vector3();
const tmpVel = new THREE.Vector3();
const CENTER_NDC = new THREE.Vector2(0, 0); // camera centre

// ------------------------------------------------------------------ helpers ---
function hasAxe(state) {
  return !!(state && state.flags && state.flags.hasAxe);
}

function hasBow(state) {
  // Integration point: prefer flags.hasBow (to be added by Inventory /
  // gameState owner); fall back to an inventory 'bow' count if present.
  if (!state) return false;
  if (state.flags && state.flags.hasBow) return true;
  return !!(state.inventory && state.inventory.bow > 0);
}

function playerAlive(state) {
  return !!(state && state.player && state.player.alive !== false);
}

// Pause check for event-driven paths (input, bus) that carry no dt.
// `paused` is the last dt seen by update(); state.paused is the flag
// main.js enforces (added by Rocky, CONTRACTS §3). Either one being true
// means paused. Safe when state.paused does not exist yet (undefined).
function isPaused(state) {
  if (paused) return true;
  return !!(state && state.paused === true);
}

function pointerLocked() {
  return !!canvas && document.pointerLockElement === canvas;
}

function currentWeapon(state) {
  return hasAxe(state) ? 'axe' : 'unarmed';
}

function weaponDamage(weapon) {
  if (weapon === 'axe') return AXE_DAMAGE;
  if (weapon === 'bow') return BOW_DAMAGE;
  return UNARMED_DAMAGE;
}

// Live animal list for hit checks: ctx.animals (the same array Animals
// mutates in place every frame — fresh positions, no 0.5 s bus staleness)
// when present, else the throttled bus snapshot. Entries may be raw
// ({kind, hp}) or normalised ({type, health}); callers normalise inline
// with (a.type || a.kind). Iteration 3: the arrow/trap/cone checks all
// prefer this list — a fleeing deer moves ~2.75 m between bus emits,
// and a shot must not depend on a throttled event having fired yet.
function liveAnimals(ctx) {
  if (ctx && Array.isArray(ctx.animals) && ctx.animals.length > 0) return ctx.animals;
  return animalSnapshot;
}
function animalTagOf(obj) {
  let o = obj;
  for (let i = 0; i < 5 && o; i++) {
    if (o.userData && o.userData.animal) return o.userData.animal;
    o = o.parent;
  }
  return null;
}

// Integration fix (iteration 3): Animals tags InstancedMeshes with
// {type, kind, ids} — ids[instanceId] resolves to the animal id, since
// a static `id` would name the wrong animal. Resolve the per-instance
// id here so the raycast paths name the hit animal; returns a tag with
// `id` set, or null when the instance cannot be resolved.
function resolveAnimalTag(tag, instanceId) {
  if (!tag) return null;
  if (tag.id !== undefined) return tag;
  if (Array.isArray(tag.ids) && typeof instanceId === 'number') {
    const id = tag.ids[instanceId];
    if (id !== undefined) return { ...tag, id };
  }
  return null;
}

// ------------------------------------------------------------ viewmodel build ---
function buildAxeViewmodel() {
  // Procedural axe from primitives: wooden handle + steel head + edge.
  const group = new THREE.Group();
  const wood = new THREE.MeshStandardMaterial({ color: 0x8a5a2b, roughness: 0.9 });
  const steel = new THREE.MeshStandardMaterial({ color: 0x9aa4ad, roughness: 0.35, metalness: 0.8 });
  const edge = new THREE.MeshStandardMaterial({ color: 0xd7dee3, roughness: 0.2, metalness: 0.9 });
  axeMats = [wood, steel, edge];

  const handleGeo = new THREE.CylinderGeometry(0.022, 0.028, 0.55, 8);
  const headGeo = new THREE.BoxGeometry(0.05, 0.16, 0.22);
  const edgeGeo = new THREE.BoxGeometry(0.02, 0.17, 0.06);
  const pommelGeo = new THREE.SphereGeometry(0.03, 8, 6);
  axeGeos = [handleGeo, headGeo, edgeGeo, pommelGeo];

  const handle = new THREE.Mesh(handleGeo, wood);
  const head = new THREE.Mesh(headGeo, steel);
  head.position.set(0, 0.26, 0.08);
  const blade = new THREE.Mesh(edgeGeo, edge);
  blade.position.set(0, 0.26, 0.2);
  const pommel = new THREE.Mesh(pommelGeo, wood);
  pommel.position.set(0, -0.28, 0);

  group.add(handle, head, blade, pommel);
  group.position.set(0.34, -0.32, -0.55);
  group.rotation.set(0.15, 0, -0.25);
  return group;
}

function buildBowViewmodel() {
  // Simple recurve bow silhouette: curved limb (torus arc) + string.
  const group = new THREE.Group();
  const limbMat = new THREE.MeshStandardMaterial({ color: 0x6b4423, roughness: 0.85 });
  const stringMat = new THREE.MeshBasicMaterial({ color: 0xe8e0cc });
  bowMats = [limbMat, stringMat];

  const limbGeo = new THREE.TorusGeometry(0.28, 0.018, 6, 24, Math.PI * 1.1);
  const stringGeo = new THREE.CylinderGeometry(0.002, 0.002, 0.5, 4);
  bowGeos = [limbGeo, stringGeo];

  const limb = new THREE.Mesh(limbGeo, limbMat);
  limb.rotation.z = Math.PI / 2 - (Math.PI * 1.1) / 2;
  const string = new THREE.Mesh(stringGeo, stringMat);
  string.position.set(-0.24, 0, 0);
  group.add(limb, string);
  group.position.set(0.3, -0.3, -0.55);
  group.rotation.set(0, 0.35, 0);
  group.visible = false;
  return group;
}

function buildArrowMesh() {
  const group = new THREE.Group();
  const shaftMat = new THREE.MeshStandardMaterial({ color: 0x7a5230, roughness: 0.9 });
  const tipMat = new THREE.MeshStandardMaterial({ color: 0x9aa4ad, roughness: 0.3, metalness: 0.8 });
  const fletchMat = new THREE.MeshStandardMaterial({ color: 0xd8cfc0, roughness: 0.9 });
  arrowMats.push(shaftMat, tipMat, fletchMat);
  const shaftGeo = new THREE.CylinderGeometry(0.012, 0.012, 0.7, 6);
  const tipGeo = new THREE.ConeGeometry(0.02, 0.08, 6);
  const fletchGeo = new THREE.BoxGeometry(0.005, 0.09, 0.12);
  arrowGeos.push(shaftGeo, tipGeo, fletchGeo);

  const shaft = new THREE.Mesh(shaftGeo, shaftMat);
  shaft.rotation.x = Math.PI / 2; // align along +Z of the group
  const tip = new THREE.Mesh(tipGeo, tipMat);
  tip.rotation.x = Math.PI / 2;
  tip.position.z = 0.38;
  const fletch = new THREE.Mesh(fletchGeo, fletchMat);
  fletch.position.z = -0.3;
  group.add(shaft, tip, fletch);
  return group;
}

// ------------------------------------------------------------- hit resolution ---
// Raycast from camera centre; returns { tag, point } of nearest animal hit,
// or null. Non-animal geometry in the way blocks the swing (by design).
function raycastAnimal(camera, scene, range) {
  raycaster.setFromCamera(CENTER_NDC, camera);
  raycaster.far = range;
  raycaster.near = 0.1;
  const hits = raycaster.intersectObjects(scene.children, true);
  for (let i = 0; i < hits.length; i++) {
    const tag = resolveAnimalTag(animalTagOf(hits[i].object), hits[i].instanceId);
    if (tag && tag.id !== undefined) {
      tmpHit.copy(hits[i].point);
      return { tag, point: tmpHit };
    }
    // First non-animal hit blocks the line of sight — stop here.
    return null;
  }
  return null;
}

// Bus-list fallback (mechanism A): nearest live animal inside MELEE_RANGE
// and within the forward cone. Returns { id, type, pos } or null. `list`
// is liveAnimals(ctx) — raw or normalised entries, kind/type read inline.
function coneAnimal(camera, range, list) {
  if (!list || list.length === 0) return null;
  camera.getWorldDirection(tmpForward);
  camera.getWorldPosition(tmpPos);
  let best = null;
  let bestDist = range;
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a || a.alive === false) continue;
    tmpToAnimal.set(a.x - tmpPos.x, (a.y ?? tmpPos.y) - tmpPos.y, a.z - tmpPos.z);
    const dist = tmpToAnimal.length();
    if (dist > range || dist < 0.05) continue;
    tmpToAnimal.multiplyScalar(1 / dist);
    if (tmpForward.dot(tmpToAnimal) < MELEE_CONE_COS) continue;
    if (dist < bestDist) {
      bestDist = dist;
      best = a;
    }
  }
  if (!best) return null;
  return { id: best.id, type: best.type || best.kind, pos: { x: best.x, y: best.y ?? 0, z: best.z } };
}

// Resolve one melee hit: raycast first, bus cone second. Emits 'damage'
// + 'hit' on success, 'combat' {event:'miss'} otherwise. Returns true on hit.
function resolveMeleeHit(ctx, weapon) {
  const { camera, scene, bus, state } = ctx;
  if (!camera || !scene) return false;
  const damage = weaponDamage(weapon);

  const ray = raycastAnimal(camera, scene, MELEE_RANGE);
  if (ray) {
    emitPlayerDamage(bus, damage, weapon, ray.tag.id, ray.tag.type, ray.point);
    return true;
  }
  const cone = coneAnimal(camera, MELEE_RANGE + 0.5, liveAnimals(ctx));
  if (cone) {
    emitPlayerDamage(bus, damage, weapon, cone.id, cone.type, cone.pos);
    return true;
  }
  bus.emit('combat', { event: 'miss', weapon });
  return false;
}

function emitPlayerDamage(bus, amount, weapon, id, type, pos) {
  const p = { x: pos.x, y: pos.y, z: pos.z };
  bus.emit('damage', {
    amount, source: 'player', target: 'animal', id, type, weapon, pos: p,
  });
  bus.emit('hit', { pos: p, amount, weapon, id, type });
  shakeAmp = Math.max(shakeAmp, SHAKE_HIT);
  shakeT = SHAKE_DECAY;
}

// ------------------------------------------------------------------- attacks ---
function trySwing(ctx) {
  const { state, bus } = ctx;
  if (isPaused(state)) return; // paused: drop the input, never queue it
  if (!playerAlive(state)) return;
  if (cooldown > 0 || swingT >= 0) return; // still cooling down / mid-swing
  const weapon = currentWeapon(state);
  const cost = STAMINA_COST[weapon];
  if (state.player.stamina !== undefined && state.player.stamina < cost) return;
  if (state.player.stamina !== undefined) state.player.stamina = Math.max(0, state.player.stamina - cost);
  swingWeapon = weapon;
  swingT = 0;
  swingHitDone = false;
  cooldown = ATTACK_COOLDOWN;
  bus.emit('combat', { event: 'swing', weapon, staminaCost: cost });
}

function tryShoot(ctx) {
  const { state, bus, camera, scene } = ctx;
  if (isPaused(state)) return; // paused: drop the input, never queue it
  if (!playerAlive(state)) return;
  if (!hasBow(state)) return;
  if (cooldown > 0) return;
  if (arrows.length >= MAX_ARROWS) return;
  const cost = STAMINA_COST.bow;
  if (state.player.stamina !== undefined && state.player.stamina < cost) return;
  if (state.player.stamina !== undefined) state.player.stamina = Math.max(0, state.player.stamina - cost);
  if (!camera || !scene) return;

  const mesh = buildArrowMesh();
  camera.getWorldPosition(tmpPos);
  camera.getWorldDirection(tmpDir);
  mesh.position.copy(tmpPos).addScaledVector(tmpDir, 0.6);
  mesh.lookAt(tmpPos.clone().add(tmpDir)); // one-off spawn allocation only
  tmpVel.copy(tmpDir).multiplyScalar(ARROW_SPEED);
  scene.add(mesh);
  arrows.push({ mesh, vel: tmpVel.clone(), life: 0 });
  cooldown = ATTACK_COOLDOWN;
  aiming = false;
  bus.emit('combat', { event: 'shoot', weapon: 'bow', staminaCost: cost });
}

// Closest approach of this frame's arrow segment (segA -> segB) to an
// animal's body column: a vertical segment centred on (an.x, an.y, an.z)
// with half-height ARROW_BODY_HALF_H. True when the approach is inside
// ARROW_HIT_RADIUS. Pure scalars — no allocation. Iteration 3: a point
// check against a 45 m/s arrow stepping 2.25 m/frame let most shots
// tunnel past the animal; the segment check cannot miss a crossing, and
// the body column (instead of a point at the body centre) means a level
// shot from eye height 1.7 m connects with a deer (centre 0.9 m) or wolf
// (centre 0.62 m) instead of passing ~0.8 m over it.
function segmentHitsBody(segA, segB, an) {
  const ay0 = an.y ?? 0;
  const abx = segB.x - segA.x, aby = segB.y - segA.y, abz = segB.z - segA.z;
  const apx = an.x - segA.x, apy = ay0 - segA.y, apz = an.z - segA.z;
  const len2 = abx * abx + aby * aby + abz * abz;
  let t = len2 > 0 ? (apx * abx + apy * aby + apz * abz) / len2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const cx = segA.x + abx * t, cy = segA.y + aby * t, cz = segA.z + abz * t;
  const top = ay0 + ARROW_BODY_HALF_H;
  const bot = ay0 - ARROW_BODY_HALF_H;
  const dyGap = cy < bot ? bot - cy : (cy > top ? cy - top : 0);
  const dx = cx - an.x, dz = cz - an.z;
  return dx * dx + dz * dz + dyGap * dyGap < ARROW_HIT_RADIUS * ARROW_HIT_RADIUS;
}

// Arrow flight: step, raycast the segment for animal hits, proximity-check
// the bus snapshot, remove on hit / expiry / ground / range.
function updateArrows(dt, ctx) {
  const { scene, bus } = ctx;
  for (let i = arrows.length - 1; i >= 0; i--) {
    const a = arrows[i];
    a.life += dt;
    tmpPrev.copy(a.mesh.position);
    a.vel.y -= ARROW_DROP * dt;
    a.mesh.position.addScaledVector(a.vel, dt);
    // Face along velocity.
    tmpDir.copy(a.mesh.position).add(a.vel);
    a.mesh.lookAt(tmpDir);

    let dead = false;
    if (a.life > ARROW_MAX_LIFE || a.mesh.position.y < 0.2) dead = true;

    if (!dead) {
      // Raycast along this frame's segment against animal meshes.
      tmpDir.copy(a.vel).normalize();
      const stepLen = a.vel.length() * dt;
      raycaster.set(tmpPrev, tmpDir);
      raycaster.far = stepLen + 0.15;
      raycaster.near = 0;
      const hits = raycaster.intersectObjects(scene.children, true);
      for (let h = 0; h < hits.length; h++) {
        const tag = resolveAnimalTag(animalTagOf(hits[h].object), hits[h].instanceId);
        if (tag && tag.id !== undefined) {
          emitPlayerDamage(bus, BOW_DAMAGE, 'bow', tag.id, tag.type, hits[h].point);
          dead = true;
          break;
        }
        break; // first non-animal hit blocks the arrow
      }
    }

    if (!dead) {
      // Live-list proximity fallback (mechanism A), segment-based —
      // see segmentHitsBody. tmpPrev is this frame's segment start.
      // Uses liveAnimals(ctx): the live ctx.animals array when present,
      // else the throttled bus snapshot. Raw entries carry kind/hp,
      // normalised ones type/health — read kind/type inline.
      const list = liveAnimals(ctx);
      for (let j = 0; j < list.length; j++) {
        const an = list[j];
        if (!an || an.alive === false) continue;
        if (segmentHitsBody(tmpPrev, a.mesh.position, an)) {
          emitPlayerDamage(bus, BOW_DAMAGE, 'bow', an.id, an.type || an.kind, {
            x: an.x, y: an.y ?? 0, z: an.z,
          });
          dead = true;
          break;
        }
      }
    }

    if (dead) {
      scene.remove(a.mesh);
      disposeGroup(a.mesh);
      arrows.splice(i, 1);
    }
  }
}

// Dispose geometries/materials of a small group (arrows only; viewmodel
// materials/geometries are tracked separately and freed in dispose()).
function disposeGroup(group) {
  group.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    if (o.material) {
      if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose());
      else o.material.dispose();
    }
  });
}

// --------------------------------------------------------------------- input ---
function onMouseDown(e) {
  if (!ctxRef || !pointerLocked()) return;
  if (isPaused(ctxRef.state)) return; // paused: no swing, no shot, no aim
  if (!playerAlive(ctxRef.state)) return;
  if (e.button === 0) {
    // Left click: shoot while aiming with the bow, otherwise swing.
    if (aiming && hasBow(ctxRef.state)) tryShoot(ctxRef);
    else trySwing(ctxRef);
  } else if (e.button === 2) {
    // Right hold: aim the bow (only if the player has one).
    if (hasBow(ctxRef.state)) aiming = true;
  }
}

function onMouseUp(e) {
  if (e.button === 2) aiming = false;
}

function onContextMenu(e) {
  e.preventDefault(); // keep right-click aiming from opening the menu
}

// ---------------------------------------------------------------- bus handlers ---
function onDamage(payload) {
  // Wolf bite -> hit feedback ONLY. Survival owns applying health damage.
  // Expected: { amount, source: 'wolf', target?: 'player', id?, type? }
  if (!payload || payload.source !== 'wolf') return;
  if (isPaused(ctxRef && ctxRef.state)) return; // paused: no shake, no emits
  const amount = typeof payload.amount === 'number' ? payload.amount : 15;
  shakeAmp = Math.max(shakeAmp, SHAKE_HURT);
  shakeT = SHAKE_DECAY;
  if (ctxRef && ctxRef.bus) {
    ctxRef.bus.emit('playerHurt', { amount, source: 'wolf' });
    ctxRef.bus.emit('combat', { event: 'hurt', source: 'wolf', amount });
  }
}

function onAnimals(payload) {
  // Canonical snapshot: { id, type, x, y, z, health, alive }.
  // Animals emits an array [{ id, kind, x, z, y, alive, state, hp }] (or
  // { animals: [...] }); normalise kind->type, hp->health here so cone /
  // arrow fallbacks never read undefined type/health. Raycast (B) still
  // needs userData.animal on meshes; Animals uses InstancedMesh, so the
  // cone fallback is the reliable path for animals.
  const raw = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.animals) ? payload.animals : null);
  if (!raw) return;
  animalSnapshot = raw.filter(Boolean).map((a) => ({
    id: a.id, type: a.type || a.kind, x: a.x, y: a.y ?? 0, z: a.z,
    health: typeof a.health === 'number' ? a.health : a.hp, alive: a.alive !== false,
  }));
}

function onAnimalDied(payload) {
  if (!payload) return;
  animalSnapshot = animalSnapshot.filter((a) => a && a.id !== payload.id);
}

// ---------------------------------------------------------------- spike traps ---
// Iteration 3 (ITERATION3.md §4): a spike trap damages wolves that step
// on it. Positions come ONLY from the bus — Combat never reads Inventory
// or Save state. Two sources, both 'craft' events:
//   - fresh craft: Inventory emits 'craft' {item} with no pos; the trap
//     is at the player's position at craft time (the same pattern Save
//     uses to record built structures).
//   - load restore: Save emits 'craft' {item, pos, restored:true} with
//     the saved position, once per saved structure.
// The item key is matched case/punctuation-insensitively ('spikeTrap',
// 'spiketrap', 'spike-trap') because Inventory has not landed the recipe
// yet on this branch and the exact key is the Inventory builder's call.
function isSpikeTrapItem(item) {
  if (typeof item !== 'string') return false;
  return item.toLowerCase().replace(/[-_ ]/g, '') === 'spiketrap';
}

// Iteration 5 (§10): the spike-wall barricade. Same normalisation as
// the trap matcher ('spikeWall' / 'spikewall' / 'spike-wall'); the
// Inventory builder owns the exact recipe key, Combat only consumes it.
function isSpikeWallItem(item) {
  if (typeof item !== 'string') return false;
  return item.toLowerCase().replace(/[-_ ]/g, '') === 'spikewall';
}

function onCraft(payload) {
  if (!payload) return;
  // Which structure is this craft for? Traps and walls share the 'craft'
  // event but live in separate lists (different radii/cooldowns) — an
  // unknown item is ignored, exactly as before.
  const isTrap = isSpikeTrapItem(payload.item);
  const isWall = !isTrap && isSpikeWallItem(payload.item);
  if (!isTrap && !isWall) return;
  // Paused: drop, never queue — same defence-in-depth as the 'damage'
  // handler in Animals (iteration 2): no game state advances while held.
  if (isPaused(ctxRef && ctxRef.state)) return;
  let x, z;
  if (payload.pos && typeof payload.pos.x === 'number' && typeof payload.pos.z === 'number') {
    x = payload.pos.x; z = payload.pos.z; // load-restore path
  } else {
    const pp = ctxRef && ctxRef.state && ctxRef.state.player && ctxRef.state.player.pos;
    if (!pp || typeof pp.x !== 'number' || typeof pp.z !== 'number') return;
    x = pp.x; z = pp.z; // fresh-craft path: structure is placed at the player
  }
  if (isWall) {
    spikeWalls.push({ x, z, cooldown: 0 });
    if (spikeWalls.length > MAX_WALLS) spikeWalls.shift(); // drop oldest
  } else {
    spikeTraps.push({ x, z, cooldown: 0 });
    if (spikeTraps.length > MAX_TRAPS) spikeTraps.shift(); // drop oldest
  }
}

// Per-frame trap check. Runs only from update(), so the dt <= 0 early
// return freezes it wholesale while paused: no trigger, no cooldown
// advance, no emits. Uses the live ctx.animals list when present (same
// array Animals mutates in place every frame), else the bus snapshot.
function updateSpikeTraps(dt, ctx) {
  if (spikeTraps.length === 0) return;
  const { bus } = ctx;
  if (!bus) return;
  const list = liveAnimals(ctx);
  for (let i = 0; i < spikeTraps.length; i++) {
    const trap = spikeTraps[i];
    if (trap.cooldown > 0) {
      trap.cooldown -= dt;
      if (trap.cooldown < COOLDOWN_EPS) trap.cooldown = 0;
      continue;
    }
    for (let j = 0; j < list.length; j++) {
      const a = list[j];
      if (!a || a.alive === false) continue;
      if ((a.type || a.kind) !== 'wolf') continue; // wolves only (ITERATION3 §4)
      const dx = a.x - trap.x, dz = a.z - trap.z;
      if (dx * dx + dz * dz > TRAP_RADIUS * TRAP_RADIUS) continue;
      const pos = { x: a.x, y: a.y ?? 0, z: a.z };
      bus.emit('damage', {
        amount: SPIKE_TRAP_DAMAGE, source: 'trap', target: 'animal',
        id: a.id, type: 'wolf', weapon: 'spiketrap', pos,
      });
      bus.emit('hit', { pos, amount: SPIKE_TRAP_DAMAGE, weapon: 'spiketrap', id: a.id, type: 'wolf' });
      bus.emit('trap', { type: 'spiketrap', result: 'hit', id: a.id, amount: SPIKE_TRAP_DAMAGE, pos });
      trap.cooldown = TRAP_RETRIGGER;
      break; // one wolf per trap per trigger
    }
  }
}

// Per-frame wall check (iteration 5, §10). Deliberately the same shape
// as updateSpikeTraps — same emit names, same one-wolf-per-wall-per-
// trigger rule, same live-list source — with the wall's own constants
// (WALL_RADIUS / WALL_DAMAGE / WALL_RETRIGGER, see the tuning block).
// This is the damage-through path only: whether a wolf can be steered
// around a wall at all is Animals' movement code, not this function —
// a wolf that never reaches a wall never triggers it, and a wolf that
// pushes through takes 25 per push. Runs only from update(), so the
// dt <= 0 early return freezes it wholesale while paused.
function updateSpikeWalls(dt, ctx) {
  if (spikeWalls.length === 0) return;
  const { bus } = ctx;
  if (!bus) return;
  const list = liveAnimals(ctx);
  for (let i = 0; i < spikeWalls.length; i++) {
    const wall = spikeWalls[i];
    if (wall.cooldown > 0) {
      wall.cooldown -= dt;
      if (wall.cooldown < COOLDOWN_EPS) wall.cooldown = 0;
      continue;
    }
    for (let j = 0; j < list.length; j++) {
      const a = list[j];
      if (!a || a.alive === false) continue;
      if ((a.type || a.kind) !== 'wolf') continue; // wolves only (ITERATION3 §4 rule, reused)
      const dx = a.x - wall.x, dz = a.z - wall.z;
      if (dx * dx + dz * dz > WALL_RADIUS * WALL_RADIUS) continue;
      const pos = { x: a.x, y: a.y ?? 0, z: a.z };
      bus.emit('damage', {
        amount: WALL_DAMAGE, source: 'trap', target: 'animal',
        id: a.id, type: 'wolf', weapon: 'spikewall', pos,
      });
      bus.emit('hit', { pos, amount: WALL_DAMAGE, weapon: 'spikewall', id: a.id, type: 'wolf' });
      bus.emit('trap', { type: 'spikewall', result: 'hit', id: a.id, amount: WALL_DAMAGE, pos });
      wall.cooldown = WALL_RETRIGGER;
      break; // one wolf per wall per trigger
    }
  }
}

// HARNESS-ONLY entry point (iteration 5, §7b) — NOT wired to any DOM
// input, and no browser code path calls it. It runs exactly tryShoot's
// path (hasBow check, stamina cost, cooldown, arrow spawn from the
// camera, 'combat' {event:'shoot'}), so a node harness can loose a real
// arrow through the real flight + segment-check + 'damage' emit without
// pointer lock, which headless Chromium cannot grant. The DOM mouse
// path (pointer lock -> mousedown -> tryShoot) is the ONLY untested
// link and must be verified in a real browser; this function proves
// everything downstream of the click, not the click itself.
export function debugShoot(ctx) {
  const c = ctx || ctxRef;
  if (!c) return;
  tryShoot(c);
}

// ------------------------------------------------------------------- lifecycle ---
export function init(ctx) {
  if (ctxRef) return; // already initialised
  ctxRef = ctx || {};
  const { scene, camera, renderer, bus } = ctxRef;
  if (!scene || !camera || !renderer) return; // partial ctx (tests): stay inert

  canvas = renderer.domElement;
  canvas.addEventListener('mousedown', onMouseDown);
  canvas.addEventListener('mouseup', onMouseUp);
  canvas.addEventListener('contextmenu', onContextMenu);

  if (bus) {
    unsubs.push(bus.on('damage', onDamage));
    unsubs.push(bus.on('animals', onAnimals));
    unsubs.push(bus.on('animalDied', onAnimalDied));
    unsubs.push(bus.on('craft', onCraft)); // spike-trap positions (iter. 3)
  }

  // Procedural viewmodel attached to the camera (camera is added to the
  // scene by main.js's render loop via scene.add(camera) — if the camera
  // is not yet in the scene, adding children still renders once it is).
  viewmodel = new THREE.Group();
  axeGroup = buildAxeViewmodel();
  bowGroup = buildBowViewmodel();
  viewmodel.add(axeGroup, bowGroup);
  camera.add(viewmodel);
}

export function update(dt, ctx) {
  dt = clamp(dt || 0, 0, 0.05);
  // Paused (main.js passes dt = 0 while state.paused): freeze everything.
  // No cooldown advance, no swing progress or hit resolution, no arrow
  // flight, no spike-trap trigger or trap-cooldown advance, no camera
  // shake, no FOV lerp, no stamina drain, no elapsed.
  // A mid-swing pause resumes exactly where it stopped.
  if (dt <= 0) { paused = true; return; }
  paused = false;
  elapsed += dt;
  if (!ctxRef) return;
  const c = ctx || ctxRef;
  const { camera, state } = c;
  if (!camera) return;

  // Snap float residue to exactly 0 (see COOLDOWN_EPS): without it a
  // cooldown stepped in exact dt multiples reads ~1 ulp above 0 at the
  // boundary and refuses one frame too many.
  if (cooldown > 0) {
    cooldown -= dt;
    if (cooldown < COOLDOWN_EPS) cooldown = 0;
  }

  // Swing animation: quick diagonal chop, impact at SWING_HIT_AT.
  if (swingT >= 0) {
    swingT += dt;
    const t = clamp(swingT / SWING_DURATION, 0, 1);
    // Ease-out chop: rotate down-right then recover.
    const chop = Math.sin(t * Math.PI); // 0 -> 1 -> 0
    if (axeGroup) {
      const showAxe = swingWeapon === 'axe'; // unarmed swing: no viewmodel
      axeGroup.visible = showAxe && playerAlive(state);
      if (showAxe) {
        axeGroup.rotation.set(0.15 - chop * 0.9, 0 - chop * 0.25, -0.25 - chop * 0.85);
        axeGroup.position.set(0.34 - chop * 0.08, -0.32 + chop * 0.06, -0.55);
      }
    }
    if (!swingHitDone && swingT >= SWING_HIT_AT) {
      swingHitDone = true;
      resolveMeleeHit(c, swingWeapon);
    }
    if (t >= 1) {
      swingT = -1;
      if (axeGroup) {
        axeGroup.rotation.set(0.15, 0, -0.25);
        axeGroup.position.set(0.34, -0.32, -0.55);
      }
    }
  } else if (axeGroup) {
    // Idle: axe visible when the player has one (or unarmed hands = no
    // viewmodel), gentle sway; bow shown while aiming.
    const showAxe = hasAxe(state) && playerAlive(state);
    const showBow = aiming && hasBow(state) && playerAlive(state);
    axeGroup.visible = showAxe && !showBow;
    bowGroup.visible = showBow;
    if (showAxe) {
      axeGroup.rotation.set(
        0.15 + Math.sin(elapsed * 1.4) * 0.02,
        Math.sin(elapsed * 0.9) * 0.02,
        -0.25,
      );
    }
    if (showBow) {
      bowGroup.position.set(0.12, -0.26, -0.5);
    } else {
      bowGroup.position.set(0.3, -0.3, -0.55);
    }
  }

  // Bow aim: narrow FOV while aiming, restore on release.
  if (camera.fov !== undefined) {
    const target = aiming && hasBow(state) ? FOV_AIM : FOV_NORMAL;
    if (Math.abs(camera.fov - target) > 0.1) {
      camera.fov += (target - camera.fov) * Math.min(1, dt * 10);
      camera.updateProjectionMatrix();
    }
  }

  // Camera shake: additive, transient (Player sets rotation absolutely
  // each frame, so this never accumulates — see header).
  if (shakeT > 0) {
    shakeT -= dt;
    const k = clamp(shakeT / SHAKE_DECAY, 0, 1) * shakeAmp;
    camera.rotation.x += Math.sin(elapsed * 91) * k;
    camera.rotation.z += Math.cos(elapsed * 113) * k * 0.6;
    if (shakeT <= 0) shakeAmp = 0;
  }

  updateArrows(dt, c);
  updateSpikeTraps(dt, c);
  updateSpikeWalls(dt, c);
}

export function dispose() {
  if (canvas) {
    canvas.removeEventListener('mousedown', onMouseDown);
    canvas.removeEventListener('mouseup', onMouseUp);
    canvas.removeEventListener('contextmenu', onContextMenu);
    canvas = null;
  }
  for (const un of unsubs) { try { un(); } catch (e) { /* already gone */ } }
  unsubs = [];
  if (ctxRef && ctxRef.scene) {
    for (const a of arrows) {
      ctxRef.scene.remove(a.mesh);
      disposeGroup(a.mesh);
    }
  }
  arrows = [];
  animalSnapshot = [];
  spikeTraps = [];
  spikeWalls = [];
  if (viewmodel && ctxRef && ctxRef.camera) ctxRef.camera.remove(viewmodel);
  viewmodel = null;
  axeGroup = null;
  bowGroup = null;
  for (const g of axeGeos) g.dispose();
  for (const m of axeMats) m.dispose();
  for (const g of bowGeos) g.dispose();
  for (const m of bowMats) m.dispose();
  axeGeos = [];
  axeMats = [];
  bowGeos = [];
  bowMats = [];
  arrowGeos = [];
  arrowMats = [];
  cooldown = 0;
  swingT = -1;
  aiming = false;
  shakeT = 0;
  shakeAmp = 0;
  paused = false;
  ctxRef = null;
}
