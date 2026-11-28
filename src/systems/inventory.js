// Inventory / gathering / crafting — src/systems/inventory.js
//
// Owns the single inventory in state.inventory (wood, stone, fiber, berries,
// meat, cookedMeat, water) and the crafting flags in state.flags. No second
// state object is created here; all extra state (torch count, hotbar
// selection, inventory-panel open flag, placed traps, loose-stone nodes) is
// module-local, below.
//
// How the pieces fit together (see docs/CONTRACTS.md):
//  - Any module may emit bus 'gather' {type, amount, pos} and this module
//    adds it to state.inventory (clamped at INVENTORY_CAP per type).
//    This module is the ONLY adder: world modules must never add to
//    state.inventory themselves, and must never re-emit 'gather' in
//    response to a 'gather' event (that would double-count).
//  - E (this module) is a FALLBACK gather: it picks a resource type from
//    terrain height at the player position (see gatherFallbackType) and
//    emits 'gather'. It exists so gathering works before Vegetation /
//    Structures implement proximity gathering. When Vegetation implements
//    real proximity gather (raycast / nearest bush, tree, rock), it should
//    emit its own precise 'gather' events for its interactions, and this
//    fallback should be switched off via setGatherFallbackEnabled(false)
//    so one E press produces exactly one gather.
//  - Loose-stone nodes (ITERATION3 §2): Vegetation places mineable rock
//    nodes near spawn; this module owns the gather RULE for them. The
//    node positions reach this module via setLooseStoneNodes([{x, z}])
//    (same handover pattern as setGatherFallbackEnabled — Vegetation
//    calls it via the lead, it cannot import this module). E within
//    LOOSE_STONE_RADIUS of a node yields stone at ANY height; the h >= 25
//    rule stays for bulk ground stone.
//  - Crafting is via craft(itemName) or bus 'craftRequest' {item} (the
//    path HUD buttons use — HUD cannot import this module, so it talks
//    through the bus). 'craft' is emitted only on success; failures return
//    {ok:false, reason} from craft() and emit 'craftFailed' {item, reason}.
//  - RECIPES is the single source of truth for costs. init() emits bus
//    'recipes' {recipes} (a deep copy of RECIPES) and update() re-emits it
//    once on the first tick: HUD inits AFTER Inventory (registry order),
//    so an init-only emit would arrive before HUD subscribes. HUD renders
//    its panel from the snapshot, never from its own table (iteration 2
//    lesson: the panel's own costs lied — axe showed 3+2, real recipe 2+1).
//  - Traps (ITERATION3 §4) are placeable recipes (RECIPES entry with a
//    `placeable` field). Crafting one deducts ingredients, registers a
//    trap at the player's position (module-local _traps list) and emits
//    'craft' {item, pos} + 'trap' {type, result:'placed', pos}. Save/Load
//    records built structures from 'craft' events, so placement flows
//    through the existing positions list — once Save adds 'snare' /
//    'spikeTrap' to its STRUCTURE_TYPES (cross-file need, see below).
//    A snare catches a rabbit after SNARE_CATCH_MINUTES of game-clock
//    time (state.time, so staging the clock advances it); walking within
//    SNARE_COLLECT_RADIUS of a caught snare collects 1 meat and consumes
//    the trap. A spike trap's damage is owned by Combat (single owner —
//    integration fix: this module used to damage wolves itself, which
//    would have double-hit with Combat's trap handling); this module
//    only crafts/places the trap and restores it on load.
//    On load, Save re-emits 'craft' {item, pos, restored:true} per saved
//    structure; this module rebuilds its trap list from those events.
//  - Cooked fish (ITERATION3 §4) is the ONE new cooked item: recipe
//    cookedFish {fish:1}, requires hasCampfire, exactly like cookedMeat.
//    Cross-file needs (NOT in this file): gameState.js must gain
//    inventory.fish / inventory.cookedFish (Rocky owns gameState);
//    Animals/Combat must yield 'gather' {type:'fish'} for a killed fish
//    (today a fish kill yields 'meat'); Survival must add a cookedFish
//    entry to its EAT table. Until those land, the recipe correctly
//    refuses with 'missing-ingredients' (fish is always 0) — that is the
//    wiring gap, not a bug in this module.
//  - Shelter tiers (ITERATION4 §10): recipes may carry a `tier` field;
//    a successful craft sets state.flags.shelterTier (Rocky adds the
//    flag, default 0) and tier >= 1 also ensures hasShelter. 'shelter'
//    is tier 1; 'cabin' (requires hasShelter, sets:null so the
//    already-owned refusal cannot trip) is tier 2. Survival reads the
//    tier for sleep cost / rain shelter — this module only sets it.
//  - Rain collector + drying rack (ITERATION4 §10) are placeable recipes
//    on the exact trap pattern: craft() -> _placeTrap(type, ...) ->
//    'craft' {item, pos} + 'trap' {type, result:'placed', pos}, so Save
//    records them once it lists 'collector' / 'rack' in STRUCTURE_TYPES
//    (Rocky/Save-owner's job; unlisted structures simply don't persist
//    and nothing here may crash). Module-local _collectors / _racks are
//    the same shape as _traps, each capped at MAX_TRAPS. A collector
//    fills 1 water per COLLECTOR_FILL_MINUTES of rain, clock-based via
//    _gameMinutes (see _updateCollectors); a rack is the prerequisite
//    for 'driedMeat' (recipe field `requiresStructure: 'rack'`, failure
//    reason 'missing-rack'). Dried meat uses the `| 0` defensive pattern
//    from cookedFish — the inventory.driedMeat key is being added by
//    Rocky; until it exists the craft still works (undefined | 0 = 0).
//  - Fishing rod (ITERATION4 §10): recipe 'fishingRod' sets the
//    hasFishingRod flag (Rocky adds it; the `sets` path works even if
//    the key is missing — undefined -> set true). With a rod, E in the
//    shallows (getHeight < 0.5) starts fishing INSTEAD of the gather
//    fallback (rod + shallows = fish, not fiber); after
//    FISH_WAIT_MINUTES of game-clock time the catch lands as 'gather'
//    {type:'fish'}. Moving > FISH_CANCEL_RADIUS from the cast spot
//    cancels silently. While fishing, further E presses do nothing.
//  - Spike wall (ITERATION5 §10): recipe 'spikeWall' is a placeable built
//    structure on the exact trap pattern (craft() -> _placeTrap ->
//    'craft' {item, pos} + 'trap' {type, result:'placed', pos}), cost 4
//    wood + 2 stone — double the single-use spike trap, early-game
//    resources only. It lives in its own module-local _walls list (a
//    wall is a built structure, not a timed trap, and _updateTraps only
//    handles snares), capped at MAX_TRAPS like the other lists, and
//    reported by getStructures(). Save records it once it lists
//    'spikeWall' in STRUCTURE_TYPES + MULTI_ENTRY_TYPES (Rocky/Save-
//    owner's job; unlisted structures simply don't persist and nothing
//    here may crash). Blocking / damage when a wolf pushes through is
//    Combat's job, reusing the spike-trap damage path
//    (`damage {target:'animal'}`) — this module never damages animals.
//  - Hotbar Digit1-5 selects a slot (local state, emitted as 'hotbar'
//    {slot, item} for HUD). F uses the selected slot.
//  - Tab toggles the inventory panel via bus 'toggleInventory' {open}.
//    This module never touches the DOM; HUD owns the panel.
//
// One sanctioned exception to CONTRACTS §2 ("talk through state and bus
// only"): this file imports getHeight from '../world/terrain.js' — a pure
// function with no side effects — because the E fallback needs ground
// height and there is no bus/state channel for it. That import was
// explicitly allowed for this module by the Systems Lead. No other
// world/systems/ui module is imported.
//
// New bus event names introduced here (CONTRACTS §4 asked to log them):
//  - 'craftRequest' {item}        — HUD -> Inventory: attempt a craft.
//  - 'craftFailed'  {item, reason}— Inventory -> HUD: a craft was refused.
//  - 'toggleInventory' {open}    — Inventory -> HUD: show/hide the panel.
//  - 'hotbar' {slot, item}       — Inventory -> HUD: selection changed.
//  - 'eat'  {type}               — Inventory -> Survival: food was eaten.
//  - 'drink' {type}              — Inventory -> Survival: water was drunk.
//  - 'heal' {amount, source}     — Inventory -> Survival: bandage applied.
//  - 'useItem' {item, slot, ...} — Inventory -> whoever cares: a hotbar
//    tool (axe / torch) was used. Torch also toggles local torchLit.
//  - 'recipes' {recipes}         — Inventory -> HUD: snapshot of RECIPES
//    (iteration 3, CONTRACTS §4 amendment). Emitted on init and once on
//    the first update tick; the snapshot always equals RECIPES.
//  - 'trap' {type, result, ...}  — Inventory -> HUD / whoever cares:
//    result is 'placed' | 'caught' | 'collected' | 'triggered' | 'failed'.
//    'failed' also carries reason (same reasons as 'craftFailed').
//    Collector / rack placement also uses this event (type 'collector' /
//    'rack', result 'placed') — they are built structures on the trap
//    pattern, not traps, but the placement flow is identical.
//  - 'fishing' {result, pos}    — Inventory -> HUD / whoever cares
//    (iteration 4, new event name; CONTRACTS §4 logging is Rocky's job):
//    result is 'started' (E with a rod in the shallows began a cast) or
//    'caught' (the wait elapsed and a fish was gathered). A cancelled
//    line (player moved away) emits nothing. The catch itself is a
//    'gather' {type:'fish', amount:1, pos} — same event as any kill.

import { clamp } from '../core/utils.js';
import { getHeight } from '../world/terrain.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Sane per-type cap for state.inventory. Documented, single place. */
export const INVENTORY_CAP = 99;

/** Recipe table. `sets` names the state.flags field flipped on success;
 *  `requires` names a flag that must already be true. `tier` (iteration 4)
 *  names the shelter tier a successful craft sets in flags.shelterTier
 *  (tier >= 1 also ensures hasShelter). `requiresStructure` (iteration 4)
 *  names a placed-structure type that must have at least one entry
 *  (fails 'missing-<structure>' otherwise). Torch / bandage are
 *  consumables, not flags: torches are counted in module-local torchCount,
 *  a bandage is crafted and applied immediately (heals via bus 'craft',
 *  which Survival listens for — single heal path, no separate 'heal' event). */
export const RECIPES = {
  axe: {
    ingredients: { wood: 2, stone: 1 },
    sets: 'hasAxe',
    description: 'Chopping tool. E then gathers 2 wood per swing in forest.',
  },
  campfire: {
    ingredients: { stone: 5, wood: 3 },
    sets: 'hasCampfire',
    description: 'Cooking / light / warmth. Required before the signal fire.',
  },
  shelter: {
    ingredients: { wood: 10, fiber: 5 },
    sets: 'hasShelter',
    tier: 1, // lean-to: sets flags.shelterTier = 1 on craft (iteration 4)
    description: 'Sleep through the night.',
  },
  cabin: {
    ingredients: { wood: 20, fiber: 10 },
    requires: 'hasShelter',
    sets: null, // NOT sets:'hasShelter' — the player already has a shelter,
    // so a `sets` here would trip the already-owned refusal.
    tier: 2, // upgrade: sets flags.shelterTier = 2 on craft (iteration 4)
    description: 'Upgrade the lean-to to a cabin. Sleep costs less and rain can\'t chill you.',
  },
  collector: {
    ingredients: { wood: 2, fiber: 2 },
    sets: null, // placeable built structure, not a flag: see `placeable`
    placeable: 'collector',
    description: 'Catches rainwater. Fills with water while it rains.',
  },
  rack: {
    ingredients: { wood: 3, fiber: 2 },
    sets: null, // placeable built structure, not a flag: see `placeable`
    placeable: 'rack',
    description: 'Drying rack. Lets you dry meat without a campfire.',
  },
  driedMeat: {
    ingredients: { meat: 1 },
    requiresStructure: 'rack', // fails 'missing-rack' with no rack placed
    sets: null, // consumable: 1 meat -> 1 driedMeat, at a drying rack
    description: 'Dry meat on a rack. No campfire needed.',
  },
  fishingRod: {
    ingredients: { wood: 2, fiber: 1 },
    sets: 'hasFishingRod',
    description: 'Fish the shallows. Press E at the shore to cast a line.',
  },
  torch: {
    ingredients: { wood: 1, fiber: 1 },
    sets: null, // consumable: +1 to module-local torchCount
    description: 'Portable light. Counted locally (see getTorchCount).',
  },
  bow: {
    ingredients: { wood: 3, fiber: 1 },
    sets: 'hasBow',
    description: 'Ranged weapon. Right-click to aim, left-click to shoot.',
  },
  cookedMeat: {
    ingredients: { meat: 1 },
    requires: 'hasCampfire',
    sets: null, // consumable: 1 meat -> 1 cookedMeat, at a campfire
    description: 'Cook meat at a campfire. Restores 35 hunger when eaten.',
  },
  cookedFish: {
    ingredients: { fish: 1 },
    requires: 'hasCampfire',
    sets: null, // consumable: 1 fish -> 1 cookedFish, at a campfire.
    // Needs inventory.fish / inventory.cookedFish in gameState.js (Rocky)
    // and a 'gather' {type:'fish'} yield for fish kills (Animals/Combat)
    // before this can ever succeed — see header.
    description: 'Cook fish at a campfire. Restores hunger when eaten.',
  },
  snare: {
    ingredients: { fiber: 1, wood: 1 },
    sets: null, // placeable trap, not a flag: see `placeable` below
    placeable: 'snare',
    description: 'Catches a rabbit over time. Walk up to a caught snare to collect it.',
  },
  spikeTrap: {
    ingredients: { wood: 2, stone: 1 },
    sets: null, // placeable trap, not a flag: see `placeable` below
    placeable: 'spikeTrap',
    description: 'Damages wolves that step on it. Single use.',
  },
  spikeWall: {
    ingredients: { wood: 4, stone: 2 },
    sets: null, // placeable built structure, not a flag: see `placeable`
    placeable: 'spikeWall',
    // Cost (iteration 5, ITERATION5.md §10): exactly double the spike
    // trap (2 wood + 1 stone). A wall is a sturdier, reusable barricade
    // — it must cost more than the single-use trap — but stays craftable
    // from early-game resources: wood + stone only, no fiber, no flag
    // prerequisite, so it is reachable as soon as the player can gather
    // both. Blocking / damage when a wolf pushes through it is Combat's
    // job (it reuses the spike-trap damage path, `damage
    // {target:'animal'}`); this module only crafts, places and restores
    // the wall, exactly like a spike trap.
    description: 'Sturdy reusable barricade. Blocks wolves and damages those that push through it.',
  },
  bandage: {
    ingredients: { fiber: 1 },
    sets: null, // consumable: crafted and applied at once, heals 25 HP
    description: 'Crafted and applied immediately. Heals 25 health.',
  },
  signalFire: {
    ingredients: { wood: 5 },
    requires: 'hasCampfire',
    sets: 'signalLit',
    description: 'Signal fire on Signal Hill. Needs a campfire already built.',
  },
};

/** How much a bandage heals (applied by Survival on bus 'craft'). */
export const BANDAGE_HEAL = 25;

// --- Traps (iteration 3, ITERATION3 §4) ------------------------------------
/** Game-clock minutes a snare must sit armed before it catches a rabbit.
 *  Clock-based (state.time), not accumulated dt, so staging the clock in
 *  verification advances the trap; ~3 game-hours ≈ 75 real seconds. */
export const SNARE_CATCH_MINUTES = 180;
/** How close the player must walk to a caught snare to collect the rabbit. */
export const SNARE_COLLECT_RADIUS = 2.5; // metres
/** Cap on placed traps at once (module-local list is otherwise unbounded). */
export const MAX_TRAPS = 8;
/** E-gather radius around a loose-stone node (ITERATION3 §2). */
export const LOOSE_STONE_RADIUS = 3; // metres
/** Game-clock minutes of rain per 1 water per collector (iteration 4). */
export const COLLECTOR_FILL_MINUTES = 5;
/** Game-clock minutes from cast to catch while fishing (iteration 4). */
export const FISH_WAIT_MINUTES = 3;
/** How far the player may move from the cast spot before the line is
 *  cancelled (iteration 4). */
export const FISH_CANCEL_RADIUS = 5; // metres

/** Hotbar slots. Food slot eats berries first, then cooked meat. */
export const HOTBAR_SLOTS = [
  { slot: 1, item: 'axe', label: 'Axe' },
  { slot: 2, item: 'torch', label: 'Torch' },
  { slot: 3, item: 'berries', label: 'Food' },
  { slot: 4, item: 'water', label: 'Water' },
  { slot: 5, item: 'bandage', label: 'Bandage' },
];

// ---------------------------------------------------------------------------
// Module-local state (never in gameState.js — see header)
// ---------------------------------------------------------------------------

let _ctx = null; // stored init ctx {state, bus, ...}
let _unsubGather = null;
let _unsubCraftRequest = null;
let _unsubCraft = null; // restored-trap rebuilds (see _onCraft)
let _listening = false;
let _torchCount = 0; // torches owned (crafted, not yet a gameState field)
let _torchLit = false; // is a torch currently lit (F toggles, slot 2)
let _selectedSlot = 1; // hotbar slot 1-5, default 1 (axe)
let _inventoryOpen = false; // panel state, mirrored to HUD via bus
let _gatherFallbackEnabled = true; // E fallback; see header for handover
let _looseStoneNodes = []; // [{x, z}] set via setLooseStoneNodes (Vegetation)
let _traps = []; // placed traps: {id, type, pos:{x,z}, status, placedAtMin}
let _trapSeq = 0; // trap id counter (shared across traps/collectors/racks/walls)
let _collectors = []; // rain collectors: {id, type, pos, status, placedAtMin, lastFillMin}
let _racks = []; // drying racks: {id, type, pos, status, placedAtMin}
let _walls = []; // spike walls (iteration 5): {id, type, pos, status, placedAtMin}
// A wall is a built structure, not a timed trap, so it gets its own list
// in the collector/rack style — NOT _traps. _updateTraps only handles
// type 'snare'; a wall entry sitting in _traps would be inert there,
// and it would also leak into getTraps(), which QA and Combat read as
// the trap list. Its own list keeps the trap semantics clean and lets
// getStructures() report walls alongside collectors and racks.
let _fishing = null; // active cast: {startMin, x, z} or null (iteration 4)
let _recipesEmitted = false; // 'recipes' re-emitted once on first update

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function _isTypingTarget(e) {
  const t = e.target;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');
}

/** Add amount of a known inventory type, clamped to [0, INVENTORY_CAP]. */
function _addToInventory(state, type, amount) {
  if (!Object.prototype.hasOwnProperty.call(state.inventory, type)) return false;
  const n = Math.floor(amount);
  if (!Number.isFinite(n) || n <= 0) return false;
  state.inventory[type] = clamp(state.inventory[type] + n, 0, INVENTORY_CAP);
  return true;
}

function _hasIngredients(state, ingredients) {
  for (const [type, need] of Object.entries(ingredients)) {
    if ((state.inventory[type] ?? 0) < need) return false;
  }
  return true;
}

function _deductIngredients(state, ingredients) {
  for (const [type, need] of Object.entries(ingredients)) {
    state.inventory[type] = Math.max(0, (state.inventory[type] ?? 0) - need);
  }
}

/**
 * Is the player within gather range of a loose-stone node? Nodes are
 * placed by Vegetation (setLooseStoneNodes) and yield stone at ANY height
 * (ITERATION3 §2) — the fix for stone gating the first crafts from a
 * ~9 m beach while bulk ground stone needs h >= 25.
 */
function _nearLooseStoneNode(pos) {
  for (let i = 0; i < _looseStoneNodes.length; i++) {
    const n = _looseStoneNodes[i];
    const dx = n.x - pos.x;
    const dz = n.z - pos.z;
    if (dx * dx + dz * dz <= LOOSE_STONE_RADIUS * LOOSE_STONE_RADIUS) return true;
  }
  return false;
}

/**
 * E-key fallback gather rule, from terrain height at the player.
 * CONTRACTS §1 height bands: beach y 0-2, forest 2-25, hills up to ~60.
 *   near a loose-stone node -> stone, 1 per press, at any height (§2).
 *   h >= 25 -> stone (hills / rocky ground), 1 per press.
 *   2 <= h < 25 -> wood (forest), 2 per press with an axe, else 1.
 *   h < 2  -> fiber (beach plants), 1 per press.
 * Berries, meat, cookedMeat and water never come from this fallback: they
 * need a real world object (bush / animal / stream / campfire), so their
 * owners emit 'gather' for them and this module just adds it.
 */
function _gatherFallbackType(state) {
  const pos = state.player?.pos ?? { x: 0, z: 0 };
  if (_nearLooseStoneNode(pos)) return { type: 'stone', amount: 1 };
  const h = getHeight(pos.x, pos.z);
  if (h >= 25) return { type: 'stone', amount: 1 };
  if (h < 2) return { type: 'fiber', amount: 1 };
  return { type: 'wood', amount: state.flags?.hasAxe ? 2 : 1 };
}

// ---------------------------------------------------------------------------
// Bus handlers
// ---------------------------------------------------------------------------

/** Sole inventory adder: every 'gather' in the game lands here. */
function _onGather(payload) {
  if (!_ctx || !payload) return;
  _addToInventory(_ctx.state, payload.type, payload.amount);
  // Deliberately emits nothing: gathering is silent state bookkeeping.
  // HUD reads state.inventory on its own update tick.
}

/** HUD buttons (which cannot import this module) request crafts here. */
function _onCraftRequest(payload) {
  if (!payload || typeof payload.item !== 'string') return;
  craft(payload.item);
}

/**
 * The module-local list a placeable type lives in. Snares and spike traps
 * live in _traps; rain collectors, drying racks (iteration 4) and spike
 * walls (iteration 5) have their own lists, each capped at MAX_TRAPS
 * like _traps. Returns null for an unknown placeable type.
 */
function _placeableList(type) {
  if (type === 'snare' || type === 'spikeTrap') return _traps;
  if (type === 'collector') return _collectors;
  if (type === 'rack') return _racks;
  if (type === 'spikeWall') return _walls;
  return null;
}

/**
 * Rebuild module-local traps from Save/Load restores. Save re-emits one
 * 'craft' {item, pos, restored:true} per saved structure at load; only
 * restored placeable crafts are handled here — live crafts go through craft()
 * and must never double-register. A restored snare re-arms from the load
 * time (its original placedAt is not serialised), so it needs a fresh
 * SNARE_CATCH_MINUTES before it catches; a restored collector likewise
 * re-arms from load time (lastFillMin = now, so it fills only for rain
 * after the load). Until Save lists 'collector' / 'rack' in
 * STRUCTURE_TYPES (Rocky/Save-owner's job) no restored event for them
 * ever arrives — that path is simply dormant, never an error.
 * A second identical restore (same type, same position) is a duplicate
 * delivery, not a second structure, and is ignored: the restore channel
 * carries no id, so dedup is by (type, pos). Caveat, stated: two
 * genuinely distinct same-type structures at the exact same coordinates
 * are indistinguishable on this channel and collapse to one on load —
 * the live craft path never dedups, so only a load is affected, and
 * only when the player crafted twice without moving.
 */
function _onCraft(payload) {
  if (!payload || payload.restored !== true) return;
  const recipe = RECIPES[payload.item];
  if (!recipe || !recipe.placeable) return;
  if (!payload.pos || !Number.isFinite(payload.pos.x) || !Number.isFinite(payload.pos.z)) return;
  const list = _placeableList(recipe.placeable);
  if (!list || list.length >= MAX_TRAPS) return;
  if (list.some((e) => e.type === recipe.placeable && e.pos.x === payload.pos.x && e.pos.z === payload.pos.z)) return;
  _trapSeq += 1;
  const nowMin = _gameMinutes(_ctx ? _ctx.state : null);
  const entry = {
    id: `${recipe.placeable}-${_trapSeq}`,
    type: recipe.placeable,
    pos: { x: payload.pos.x, z: payload.pos.z },
    status: 'armed',
    placedAtMin: nowMin,
  };
  if (recipe.placeable === 'collector') entry.lastFillMin = nowMin;
  list.push(entry);
}

// ---------------------------------------------------------------------------
// Traps
// ---------------------------------------------------------------------------

/** Game-clock minutes since Day 1 00:00, from state.time. */
function _gameMinutes(state) {
  const t = (state && state.time) || {};
  const day = Number.isFinite(t.day) ? t.day : 1;
  const hour = Number.isFinite(t.hour) ? t.hour : 9;
  const minute = Number.isFinite(t.minute) ? t.minute : 0;
  return (day - 1) * 1440 + hour * 60 + minute;
}

/**
 * Register a freshly crafted trap / built structure at the player's
 * position. Emits 'craft' {item, pos} so Save/Load records it in the
 * built-structure positions list (once Save lists the type) and
 * Structures can render it, plus 'trap' {type, result:'placed', pos}.
 * Snares and spike traps go to _traps; collectors, racks (iteration 4)
 * and spike walls (iteration 5) go to their own lists. Returns the
 * position.
 */
function _placeTrap(type, state, bus) {
  const pp = (state.player && state.player.pos) || { x: 0, z: 0 };
  const pos = { x: pp.x, z: pp.z };
  _trapSeq += 1;
  const nowMin = _gameMinutes(state);
  const entry = {
    id: `${type}-${_trapSeq}`,
    type,
    pos,
    status: 'armed',
    placedAtMin: nowMin,
  };
  if (type === 'collector') entry.lastFillMin = nowMin;
  const list = _placeableList(type);
  if (list) list.push(entry);
  bus.emit('trap', { type, result: 'placed', pos: { x: pos.x, z: pos.z } });
  return pos;
}

/**
 * Per-frame trap state machine. Skipped while paused (dt <= 0 — main.js
 * passes dt = 0 when paused, and the game clock does not advance then).
 *  - Snare: armed -> 'caught' after SNARE_CATCH_MINUTES of game-clock
 *    time (emits 'trap' {result:'caught'}); a caught snare within
 *    SNARE_COLLECT_RADIUS of the player is collected: 1 meat via
 *    'gather' (rabbit yields 1 meat, same as Animals' MEAT_YIELD),
 *    trap consumed, 'trap' {result:'collected'}.
 *  - Spike trap: placement only — Combat owns triggering and damage
 *    (single owner; see header). This module never damages animals.
 */
function _updateTraps(state, bus, dt) {
  if (!state || !bus || !(dt > 0)) return;
  if (_traps.length === 0) return;
  const pp = (state.player && state.player.pos) || null;
  if (!pp || state.player.alive === false) return;
  const nowMin = _gameMinutes(state);

  for (let i = _traps.length - 1; i >= 0; i--) {
    const trap = _traps[i];
    if (trap.type === 'snare') {
      // A snare that catches on this tick is NOT collected on the same
      // tick: the 'caught' state must be observable for at least one
      // update (QA asserts the catch after advancing the clock, and the
      // player is usually still standing on the placement spot then).
      let justCaught = false;
      if (trap.status === 'armed' && nowMin - trap.placedAtMin >= SNARE_CATCH_MINUTES) {
        trap.status = 'caught';
        justCaught = true;
        bus.emit('trap', { type: 'snare', result: 'caught', pos: { x: trap.pos.x, z: trap.pos.z } });
      }
      if (trap.status === 'caught' && !justCaught) {
        const dx = trap.pos.x - pp.x;
        const dz = trap.pos.z - pp.z;
        if (dx * dx + dz * dz <= SNARE_COLLECT_RADIUS * SNARE_COLLECT_RADIUS) {
          _traps.splice(i, 1);
          bus.emit('gather', { type: 'meat', amount: 1, pos: { x: trap.pos.x, z: trap.pos.z }, source: 'snare' });
          bus.emit('trap', { type: 'snare', result: 'collected', pos: { x: trap.pos.x, z: trap.pos.z } });
        }
      }
    }
    // Spike traps: Combat owns triggering and damage (single owner).
    // This module only crafts, places, and restores them.
  }
}

/**
 * Per-frame rain-collector fill (iteration 4). Same call site and pause
 * guard as _updateTraps (dt <= 0 while paused, so paused collectors
 * never fill). While state.world.weather === 'rain', EACH collector
 * emits 'gather' {type:'water', amount:1, source:'collector'} once per
 * COLLECTOR_FILL_MINUTES of rain, clock-based via _gameMinutes (so
 * staging the clock advances it, like snares). lastFillMin advances
 * only while it rains — dry minutes never bank fill — so a 20-minute
 * rain yields 4 water per collector and a 60-minute rain yields 12,
 * whether the clock advances a frame at a time or in one jump.
 * The emit goes through the bus so Inventory stays the sole adder
 * (state.inventory is never mutated directly here).
 */
function _updateCollectors(state, bus, dt) {
  if (!state || !bus || !(dt > 0)) return;
  if (_collectors.length === 0) return;
  const nowMin = _gameMinutes(state);
  if (state.world?.weather !== 'rain') {
    // Not raining: re-base every collector so dry time never banks.
    for (let i = 0; i < _collectors.length; i++) _collectors[i].lastFillMin = nowMin;
    return;
  }
  for (let i = 0; i < _collectors.length; i++) {
    const c = _collectors[i];
    while (nowMin - c.lastFillMin >= COLLECTOR_FILL_MINUTES) {
      c.lastFillMin += COLLECTOR_FILL_MINUTES;
      bus.emit('gather', { type: 'water', amount: 1, pos: { x: c.pos.x, z: c.pos.z }, source: 'collector' });
    }
  }
}

/**
 * Per-frame fishing resolution (iteration 4). Same call site and pause
 * guard as _updateTraps. If the player moved more than
 * FISH_CANCEL_RADIUS from the cast spot, the line is cancelled silently
 * (state cleared, no emit). Otherwise, once FISH_WAIT_MINUTES of
 * game-clock time have passed since the cast, the catch lands: 'gather'
 * {type:'fish', amount:1, pos} + 'fishing' {result:'caught', pos}.
 */
function _updateFishing(state, bus, dt) {
  if (!state || !bus || !(dt > 0)) return;
  if (!_fishing) return;
  const pp = (state.player && state.player.pos) || null;
  if (!pp || state.player.alive === false) return;
  const dx = pp.x - _fishing.x;
  const dz = pp.z - _fishing.z;
  if (dx * dx + dz * dz > FISH_CANCEL_RADIUS * FISH_CANCEL_RADIUS) {
    _fishing = null; // moved away: line cancelled, silently
    return;
  }
  if (_gameMinutes(state) - _fishing.startMin >= FISH_WAIT_MINUTES) {
    const pos = { x: _fishing.x, z: _fishing.z };
    _fishing = null;
    bus.emit('gather', { type: 'fish', amount: 1, pos, source: 'fishing' });
    bus.emit('fishing', { result: 'caught', pos: { x: pos.x, z: pos.z } });
  }
}

/** Shared craft-failure path: 'craftFailed' plus, for traps, 'trap'
 *  {result:'failed', reason} so trap listeners get one uniform event. */
function _fail(itemName, bus, reason) {
  bus.emit('craftFailed', { item: itemName, reason });
  const recipe = RECIPES[itemName];
  if (recipe && recipe.placeable) {
    bus.emit('trap', { type: recipe.placeable, result: 'failed', reason });
  }
  return { ok: false, reason };
}

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

function _onKeyDown(e) {
  if (!_ctx || _isTypingTarget(e) || e.repeat) return;
  const { state, bus } = _ctx;

  switch (e.code) {
    case 'KeyE': {
      if (!state.player?.alive) return;
      const pos = state.player?.pos ?? { x: 0, z: 0 };
      // Fishing (iteration 4) takes precedence over the gather fallback:
      // rod + shallows = fish, not fiber. The fishing branch is NOT part
      // of the fallback, so it is checked before the fallback-enabled
      // gate (a future proximity-gather owner switching the fallback off
      // must not kill fishing). While a line is out, further E presses
      // do nothing — the cast resolves in update() (_updateFishing).
      if (state.flags?.hasFishingRod) {
        if (_fishing) return;
        if (getHeight(pos.x, pos.z) < 0.5) {
          _fishing = { startMin: _gameMinutes(state), x: pos.x, z: pos.z };
          bus.emit('fishing', { result: 'started', pos: { x: pos.x, z: pos.z } });
          return;
        }
      }
      if (!_gatherFallbackEnabled) return;
      const { type, amount } = _gatherFallbackType(state);
      // source marks this as the fallback so future world modules can tell
      // a fallback gather from a precise one (tree/bush/rock interaction).
      bus.emit('gather', { type, amount, pos: { x: pos.x, z: pos.z }, source: 'inventory-fallback' });
      return;
    }
    case 'Tab': {
      e.preventDefault(); // keep focus in the game instead of tabbing away
      _inventoryOpen = !_inventoryOpen;
      bus.emit('toggleInventory', { open: _inventoryOpen });
      return;
    }
    case 'KeyF': {
      _useSelectedSlot();
      return;
    }
    default: {
      if (e.code.startsWith('Digit')) {
        const slot = Number(e.code.slice(5));
        if (slot >= 1 && slot <= 5 && slot !== _selectedSlot) {
          _selectedSlot = slot;
          bus.emit('hotbar', { slot, item: HOTBAR_SLOTS[slot - 1].item });
        }
      }
      return;
    }
  }
}

/** F: use whatever is in the selected hotbar slot. */
function _useSelectedSlot() {
  if (!_ctx) return;
  const { state, bus } = _ctx;
  if (!state.player?.alive) return;
  const slot = HOTBAR_SLOTS[_selectedSlot - 1];

  switch (slot.item) {
    case 'axe': {
      // Using the axe is Combat/Vegetation's job (chop / attack); this just
      // announces the swing so they can act. No-op without an axe.
      if (state.flags.hasAxe) bus.emit('useItem', { item: 'axe', slot: _selectedSlot });
      return;
    }
    case 'torch': {
      if (_torchCount <= 0) return;
      _torchLit = !_torchLit;
      bus.emit('useItem', { item: 'torch', slot: _selectedSlot, lit: _torchLit });
      return;
    }
    case 'berries': {
      // Food priority: berries first, then cooked meat, then cooked fish.
      // Raw meat / raw fish are never eaten (cook them at a campfire).
      // Survival owns the stat math — see GAME_DESIGN.md: berries 10
      // hunger / 5 thirst, cooked meat 35 hunger. Cooked fish needs a
      // Survival EAT entry (cross-file need, see header).
      if (state.inventory.berries > 0) {
        state.inventory.berries -= 1;
        bus.emit('eat', { type: 'berries' });
      } else if (state.inventory.cookedMeat > 0) {
        state.inventory.cookedMeat -= 1;
        bus.emit('eat', { type: 'cookedMeat' });
      } else if ((state.inventory.cookedFish | 0) > 0) {
        state.inventory.cookedFish -= 1;
        bus.emit('eat', { type: 'cookedFish' });
      }
      return;
    }
    case 'water': {
      if (state.inventory.water > 0) {
        state.inventory.water -= 1;
        bus.emit('drink', { type: 'water' });
      }
      return;
    }
    case 'bandage': {
      // Bandage is craft-and-apply: 1 fiber -> heal immediately.
      craft('bandage');
      return;
    }
    default:
      return;
  }
}

// ---------------------------------------------------------------------------
// Crafting
// ---------------------------------------------------------------------------

/**
 * Attempt a craft. Returns {ok:true, item} on success, or
 * {ok:false, reason} on failure. 'craft' is emitted only on success;
 * failures also emit 'craftFailed' {item, reason} so HUD can show why
 * (and, for traps, 'trap' {type, result:'failed', reason}).
 * Failure reasons: 'not-initialized' | 'unknown-recipe' | 'already-owned'
 * | 'missing-campfire' | 'missing-rack' | 'missing-ingredients' | 'trap-limit'.
 * `override` ({state, bus}) is for tests / callers without init; normally
 * the stored init ctx is used.
 */
export function craft(itemName, override) {
  const state = override?.state ?? _ctx?.state;
  const bus = override?.bus ?? _ctx?.bus;
  if (!state || !bus) return { ok: false, reason: 'not-initialized' };

  const recipe = RECIPES[itemName];
  if (!recipe) {
    return _fail(itemName, bus, 'unknown-recipe');
  }
  // One-off structures / tools cannot be crafted twice.
  if (recipe.sets && state.flags[recipe.sets]) {
    return _fail(itemName, bus, 'already-owned');
  }
  // Tier upgrades cannot be crafted twice either: a second cabin craft
  // would re-spend 20 wood + 10 fiber for a tier the player already has
  // (integration fix — 'cabin' has sets:null so the check above cannot
  // catch it; a tiered recipe is one-off at or above its own tier).
  if (recipe.tier && (state.flags.shelterTier | 0) >= recipe.tier) {
    return _fail(itemName, bus, 'already-owned');
  }
  // Signal fire needs a campfire already built (GAME_DESIGN win path).
  if (recipe.requires && !state.flags[recipe.requires]) {
    return _fail(itemName, bus, 'missing-campfire');
  }
  // Structure prerequisite (iteration 4): e.g. driedMeat needs a rack.
  // The reason names the missing structure ('missing-rack').
  if (recipe.requiresStructure) {
    const list = _placeableList(recipe.requiresStructure);
    if (!list || list.length === 0) {
      return _fail(itemName, bus, `missing-${recipe.requiresStructure}`);
    }
  }
  if (!_hasIngredients(state, recipe.ingredients)) {
    return _fail(itemName, bus, 'missing-ingredients');
  }
  // Placeables are stackable, but each module-local list is capped.
  if (recipe.placeable) {
    const list = _placeableList(recipe.placeable);
    if (list && list.length >= MAX_TRAPS) {
      return _fail(itemName, bus, 'trap-limit');
    }
  }

  _deductIngredients(state, recipe.ingredients);

  // Shelter tiers (iteration 4): a recipe with `tier` sets
  // flags.shelterTier, and tier >= 1 also ensures hasShelter.
  if (recipe.tier) {
    state.flags.shelterTier = recipe.tier;
    if (recipe.tier >= 1) state.flags.hasShelter = true;
  }

  let placedPos = null;
  if (itemName === 'torch') {
    _torchCount = Math.min(_torchCount + 1, INVENTORY_CAP);
  } else if (itemName === 'bandage') {
    // Applied at once via 'craft' below: Survival listens for
    // craft {item:'bandage'} and heals +25. Do NOT also emit 'heal',
    // or it would double-heal if Survival ever listened to both.
  } else if (itemName === 'cookedMeat') {
    state.inventory.cookedMeat = Math.min(INVENTORY_CAP, (state.inventory.cookedMeat | 0) + 1);
  } else if (itemName === 'cookedFish') {
    // `| 0` so this works even before gameState.js gains the key (Rocky);
    // once the key exists with default 0 the behaviour is identical.
    state.inventory.cookedFish = Math.min(INVENTORY_CAP, (state.inventory.cookedFish | 0) + 1);
  } else if (itemName === 'driedMeat') {
    // `| 0` so this works even before gameState.js gains the key (Rocky);
    // once the key exists with default 0 the behaviour is identical.
    state.inventory.driedMeat = Math.min(INVENTORY_CAP, (state.inventory.driedMeat | 0) + 1);
  } else if (itemName === 'campfire') {
    state.flags.hasCampfire = true;
    const pp = state.player && state.player.pos;
    if (pp) state.world.campfirePos = { x: pp.x, z: pp.z };
  } else if (recipe.placeable) {
    // Trap: register at the player's position (emits 'trap' 'placed').
    placedPos = _placeTrap(recipe.placeable, state, bus);
  } else if (recipe.sets) {
    state.flags[recipe.sets] = true;
  }

  // Traps carry their position so Save/Load can record them in the
  // built-structure positions list (see header / _onCraft).
  if (placedPos) bus.emit('craft', { item: itemName, pos: { x: placedPos.x, z: placedPos.z } });
  else bus.emit('craft', { item: itemName });

  if (itemName === 'signalFire') {
    bus.emit('objective', { text: 'Signal fire lit — survive the night' });
  }
  return { ok: true, item: itemName };
}

// ---------------------------------------------------------------------------
// Getters for HUD / tests (read-only views of module-local state)
// ---------------------------------------------------------------------------

export function getSelectedSlot() {
  return _selectedSlot;
}

export function getSelectedItem() {
  return HOTBAR_SLOTS[_selectedSlot - 1].item;
}

export function getTorchCount() {
  return _torchCount;
}

export function isTorchLit() {
  return _torchLit;
}

export function isInventoryOpen() {
  return _inventoryOpen;
}

/**
 * Switch the E-key fallback gather on/off. Vegetation calls this (via the
 * lead — it cannot import this module) when it implements real proximity
 * gathering, so one E press yields exactly one gather.
 */
export function setGatherFallbackEnabled(enabled) {
  _gatherFallbackEnabled = !!enabled;
}

/**
 * Register the loose-stone node positions Vegetation placed (seeded, same
 * pattern as tree/rock placement). Vegetation calls this via the lead —
 * it cannot import this module. Nodes are copied, so later mutation of
 * the caller's array cannot move them. Pass [] to clear.
 */
export function setLooseStoneNodes(nodes) {
  _looseStoneNodes = [];
  if (!Array.isArray(nodes)) return;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n && Number.isFinite(n.x) && Number.isFinite(n.z)) {
      _looseStoneNodes.push({ x: n.x, z: n.z });
    }
  }
}

/** Read-only copy of the registered loose-stone nodes (tests / QA). */
export function getLooseStoneNodes() {
  return _looseStoneNodes.map((n) => ({ x: n.x, z: n.z }));
}

/**
 * Deep copy of the RECIPES table — the snapshot HUD renders its panel
 * from. It always equals the table craft() charges against, because it
 * IS that table, copied; HUD cannot mutate the live table through it.
 */
export function getRecipesSnapshot() {
  return JSON.parse(JSON.stringify(RECIPES));
}

/** Read-only copy of the placed traps (tests / QA / HUD). */
export function getTraps() {
  return _traps.map((t) => ({
    id: t.id,
    type: t.type,
    pos: { x: t.pos.x, z: t.pos.z },
    status: t.status,
  }));
}

/**
 * Read-only copy of the placed built structures — rain collectors,
 * drying racks (iteration 4) and spike walls (iteration 5). Same shape
 * as getTraps(); traps are NOT included here (see getTraps).
 */
export function getStructures() {
  return [..._collectors, ..._racks, ..._walls].map((s) => ({
    id: s.id,
    type: s.type,
    pos: { x: s.pos.x, z: s.pos.z },
    status: s.status,
  }));
}

// ---------------------------------------------------------------------------
// CONTRACTS §2 interface
// ---------------------------------------------------------------------------

export function init(ctx) {
  if (!ctx || !ctx.state || !ctx.bus) {
    throw new Error('inventory: init requires ctx with state and bus');
  }
  if (_listening) dispose(); // re-init safety: never double-subscribe
  _ctx = ctx;
  _unsubGather = ctx.bus.on('gather', _onGather);
  _unsubCraftRequest = ctx.bus.on('craftRequest', _onCraftRequest);
  _unsubCraft = ctx.bus.on('craft', _onCraft);
  window.addEventListener('keydown', _onKeyDown);
  _listening = true;
  // 'recipes' snapshot for HUD. Emitted again once on the first update
  // tick (see update) because HUD inits after this module and would
  // otherwise subscribe too late to hear the init-only emit.
  ctx.bus.emit('recipes', { recipes: getRecipesSnapshot() });
}

export function update(dt, ctx) {
  // First tick: re-emit the 'recipes' snapshot now that every module has
  // initialised and HUD is subscribed (see init). Idempotent — HUD just
  // re-renders the same panel from the same snapshot.
  if (!_recipesEmitted) {
    _recipesEmitted = true;
    const bus = _ctx?.bus ?? ctx?.bus;
    if (bus) bus.emit('recipes', { recipes: getRecipesSnapshot() });
  }
  // Event-driven module plus the trap / collector / fishing state
  // machines (dt is already clamped to 0.05 max by main.js; each updater
  // skips dt <= 0, i.e. while paused). No per-frame allocations here.
  const state = _ctx?.state ?? ctx?.state;
  const bus = _ctx?.bus ?? ctx?.bus;
  _updateTraps(state, bus, dt);
  _updateCollectors(state, bus, dt);
  _updateFishing(state, bus, dt);
}

export function dispose() {
  if (_unsubGather) { _unsubGather(); _unsubGather = null; }
  if (_unsubCraftRequest) { _unsubCraftRequest(); _unsubCraftRequest = null; }
  if (_unsubCraft) { _unsubCraft(); _unsubCraft = null; }
  if (_listening) window.removeEventListener('keydown', _onKeyDown);
  _listening = false;
  _ctx = null;
  _torchCount = 0;
  _torchLit = false;
  _selectedSlot = 1;
  _inventoryOpen = false;
  _looseStoneNodes = [];
  _traps = [];
  _collectors = [];
  _racks = [];
  _walls = [];
  _fishing = null;
  _trapSeq = 0;
  _recipesEmitted = false;
}
