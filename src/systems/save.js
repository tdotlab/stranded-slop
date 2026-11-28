// save.js — Save/Load system for Stranded.
//
// Persists the live game state (src/core/gameState.js) plus built-structure
// positions to localStorage under key 'stranded-save-v1'. No server, no
// extra files. All localStorage access is guarded with try/catch: if storage
// is unavailable (private mode, quota, disabled) the game keeps running and
// the failure is logged, never thrown.
//
// ── Save payload format (JSON, localStorage key 'stranded-save-v1') ────────
// {
//   version: 1,                 // payload schema version; load rejects != 1
//   savedAt: 1730000000000,     // Date.now() ms at save time
//   state: { ... },             // deep copy of the live gameState object:
//                               //   time {day, hour, minute, timeScale},
//                               //   player {pos {x, z}, health, hunger,
//                               //     thirst, stamina, temp, alive},
//                               //   inventory {wood, stone, fiber, berries,
//                               //     meat, cookedMeat, water},
//                               //   flags {hasAxe, hasCampfire, hasShelter,
//                               //     signalLit, rescued},
//                               //   world {seed, weather, wolvesActive},
//                               //   settings {quality, volume, sensitivity}
//   structures: [               // built structures (NOT in gameState.js;
//                               // kept here so gameState.js stays untouched)
//     { type: 'campfire' | 'shelter' | 'signalFire', pos: { x, z } }
//   ]
// }
// One entry per structure type: re-crafting the same type moves it to the
// new position (this matches the boolean flags hasCampfire / hasShelter /
// signalLit, which can only say "exists", not "how many").
//
// ── Bus events ────────────────────────────────────────────────────────────
// Listens:  'craft'  {item} — records a built structure at the player's
//             current pos and triggers a throttled save (see below).
//             Payloads with restored:true are ignored (they are our own
//             load-time restores, not new builds).
//           'gather' {type, amount, pos} — triggers a throttled save.
// Emits:    'save'   {savedAt} — after every successful save (HUD: "Saved").
//           'load'   {savedAt} — after every successful load.
//           'craft'  {item, pos, restored:true} — once per saved structure
//             during load, so Structures/Inventory can rebuild it in the
//             world. The restored:true flag tells listeners this is a
//             restore, NOT a new craft: they must rebuild the object without
//             consuming inventory materials or re-granting anything.
//
// ── When saves happen ─────────────────────────────────────────────────────
// * Automatically every 30 s (accumulated in update()).
// * On 'craft' / 'gather' bus events, throttled to at most once per 5 s.
// * Manually: export saveGame() / loadGame(), and pressing P in-game
//   triggers a manual save. F5 is NOT hijacked (browser reload).
//
// ── Load / validation ─────────────────────────────────────────────────────
// init() loads if a save exists. Corrupt JSON, wrong version, or a payload
// missing state/time/player/inventory is rejected with a console warning
// and the game starts fresh — never a crash. Numeric fields are clamped to
// sane ranges on load (health/hunger/thirst/stamina 0–100, day >= 1,
// hour 0–23, minute 0–59, inventory counts >= 0, player pos inside the
// 1000×1000 m island) so a corrupt or hand-edited save cannot break the
// game. Values are copied back into the live state object IN PLACE — the
// state reference is never replaced (other modules hold it).
//
// Known limits:
// * localStorage only (~5 MB typical quota); a save is a few KB, fine.
// * No cloud sync, no multiple save slots, no autosave on page close
//   (beforeunload is deliberately not hooked — a 30 s interval plus
//   event saves is the contract).
// * Structure positions are x/z only; terrain height is re-derived by
//   the Structures module at restore time.
// * This module was NOT browser-verified (no live browser in this env);
//   verify by the steps in the handoff report.

import { clamp } from '../core/utils.js';

const SAVE_KEY = 'stranded-save-v1';
const SAVE_VERSION = 1;
const AUTO_SAVE_INTERVAL = 30; // seconds between automatic saves
const EVENT_SAVE_THROTTLE = 5; // seconds minimum between event saves
const ISLAND_HALF = 500; // island is 1000x1000 m centred on (0,0)

const STRUCTURE_TYPES = ['campfire', 'shelter', 'signalFire', 'snare', 'spikeTrap', 'collector', 'rack', 'spikeWall'];
// Single-instance structures (one entry per type); traps may have many.
const MULTI_ENTRY_TYPES = ['snare', 'spikeTrap', 'collector', 'rack', 'spikeWall'];

// Module state (no per-frame allocations in update()).
let ctxRef = null;
let structures = []; // [{type, pos:{x,z}}], one entry per type
let autoSaveTimer = 0;
let lastEventSaveAt = 0; // Date.now() ms of last event-triggered save
let unsubscribers = [];
let keyHandler = null;

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function clampInt(v, min, max, fallback) {
  if (!isFiniteNumber(v)) return fallback;
  return Math.round(clamp(v, min, max));
}

// Deep-copy the state. structuredClone when available, JSON fallback
// (state is plain data — no functions, Dates, or cycles — so both work).
function deepCopy(value) {
  if (typeof structuredClone === 'function') {
    try { return structuredClone(value); } catch (e) { /* fall through */ }
  }
  return JSON.parse(JSON.stringify(value));
}

// ── localStorage guards ────────────────────────────────────────────────────
// Every access wrapped: localStorage can throw (private mode, disabled,
// quota exceeded) and may not exist at all (non-browser env).
function storageGet() {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(SAVE_KEY);
  } catch (e) {
    console.warn('[save] localStorage read failed:', e);
    return null;
  }
}

function storageSet(text) {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(SAVE_KEY, text);
    return true;
  } catch (e) {
    console.warn('[save] localStorage write failed (save lost):', e);
    return false;
  }
}

// ── Validation / clamping on load ──────────────────────────────────────────
// Mutates the parsed payload's state in place, clamping every numeric field
// to a sane range. Returns false if the payload is structurally unusable.
function validatePayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.version !== SAVE_VERSION) {
    console.warn('[save] rejecting save: unsupported version', payload.version);
    return false;
  }
  const s = payload.state;
  if (!s || typeof s !== 'object') return false;
  if (!s.time || typeof s.time !== 'object') return false;
  if (!s.player || typeof s.player !== 'object') return false;
  if (!s.inventory || typeof s.inventory !== 'object') return false;
  return true;
}

function clampLoadedState(s) {
  // time
  s.time.day = clampInt(s.time.day, 1, 9999, 1);
  s.time.hour = clampInt(s.time.hour, 0, 23, 9);
  s.time.minute = clampInt(s.time.minute, 0, 59, 0);
  s.time.timeScale = isFiniteNumber(s.time.timeScale)
    ? clamp(s.time.timeScale, 0, 10) : 1;
  // player
  const p = s.player;
  if (!p.pos || typeof p.pos !== 'object') p.pos = { x: 0, z: 138 };
  p.pos.x = isFiniteNumber(p.pos.x) ? clamp(p.pos.x, -ISLAND_HALF, ISLAND_HALF) : 0;
  p.pos.z = isFiniteNumber(p.pos.z) ? clamp(p.pos.z, -ISLAND_HALF, ISLAND_HALF) : 120;
  p.health = clampInt(p.health, 0, 100, 100);
  p.hunger = clampInt(p.hunger, 0, 100, 100);
  p.thirst = clampInt(p.thirst, 0, 100, 100);
  p.stamina = clampInt(p.stamina, 0, 100, 100);
  p.temp = isFiniteNumber(p.temp) ? clamp(p.temp, 20, 45) : 36.5;
  p.alive = p.alive !== false; // dead stays dead only if explicitly false
  // inventory: every known item clamped to >= 0 integers
  const inv = s.inventory;
  const invKeys = ['wood', 'stone', 'fiber', 'berries', 'meat', 'cookedMeat', 'water'];
  for (let i = 0; i < invKeys.length; i++) {
    const k = invKeys[i];
    inv[k] = clampInt(inv[k], 0, 9999, 0);
  }
  // flags: coerce to booleans
  if (!s.flags || typeof s.flags !== 'object') s.flags = {};
  const flagKeys = ['hasAxe', 'hasCampfire', 'hasShelter', 'signalLit', 'rescued'];
  for (let i = 0; i < flagKeys.length; i++) {
    s.flags[flagKeys[i]] = s.flags[flagKeys[i]] === true;
  }
  // world
  if (!s.world || typeof s.world !== 'object') s.world = {};
  s.world.seed = isFiniteNumber(s.world.seed) ? Math.round(s.world.seed) : 1337;
  if (s.world.seed !== 1337) {
    console.warn('[save] save seed', s.world.seed, '!= 1337; keeping saved seed');
  }
  s.world.weather = typeof s.world.weather === 'string' ? s.world.weather : 'clear';
  s.world.wolvesActive = s.world.wolvesActive === true;
  // settings
  if (!s.settings || typeof s.settings !== 'object') s.settings = {};
  s.settings.quality = typeof s.settings.quality === 'string' ? s.settings.quality : 'high';
  s.settings.volume = isFiniteNumber(s.settings.volume) ? clamp(s.settings.volume, 0, 1) : 0.8;
  s.settings.sensitivity = isFiniteNumber(s.settings.sensitivity)
    ? clamp(s.settings.sensitivity, 0.1, 5) : 1.0;
}

// Validate the saved structures list; returns a clean array.
function clampLoadedStructures(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') continue;
    if (STRUCTURE_TYPES.indexOf(entry.type) === -1) continue;
    if (!entry.pos || !isFiniteNumber(entry.pos.x) || !isFiniteNumber(entry.pos.z)) continue;
    // Single-instance types: one entry per type, later entries overwrite
    // earlier ones. Multi-entry types (snare, spikeTrap, collector, rack,
    // spikeWall): every placed structure persists — dedupe only exact
    // (type, pos) duplicates (iteration 5: the old per-type dedupe
    // collapsed multiple snares/traps at different positions to one on
    // load, while recordStructure correctly kept them all).
    const x = clamp(entry.pos.x, -ISLAND_HALF, ISLAND_HALF);
    const z = clamp(entry.pos.z, -ISLAND_HALF, ISLAND_HALF);
    let found = null;
    for (let j = 0; j < out.length; j++) {
      if (out[j].type !== entry.type) continue;
      if (MULTI_ENTRY_TYPES.indexOf(entry.type) === -1) { found = out[j]; break; }
      if (out[j].pos.x === x && out[j].pos.z === z) { found = out[j]; break; }
    }
    if (found) { found.pos.x = x; found.pos.z = z; }
    else out.push({ type: entry.type, pos: { x, z } });
  }
  return out;
}

// Copy the validated loaded state into the live state object IN PLACE.
// The state reference must never be replaced — other modules hold it.
function applyStateInPlace(live, loaded) {
  // Top-level sections: replace each section object wholesale via
  // Object.assign on the live section (keeps live section refs intact too).
  const sections = ['time', 'player', 'inventory', 'flags', 'world', 'settings'];
  for (let i = 0; i < sections.length; i++) {
    const key = sections[i];
    if (loaded[key] && typeof loaded[key] === 'object') {
      if (!live[key] || typeof live[key] !== 'object') live[key] = {};
      if (key === 'player') {
        // pos is nested: update its fields in place so the pos object
        // reference (which other modules may hold) is never replaced.
        const loadedPos = loaded.player.pos;
        if (loadedPos && typeof loadedPos === 'object') {
          if (!live.player.pos) live.player.pos = { x: 0, z: 138 };
          live.player.pos.x = loadedPos.x;
          live.player.pos.z = loadedPos.z;
        }
        const rest = {};
        const pKeys = Object.keys(loaded.player);
        for (let j = 0; j < pKeys.length; j++) {
          if (pKeys[j] !== 'pos') rest[pKeys[j]] = loaded.player[pKeys[j]];
        }
        Object.assign(live.player, rest);
      } else {
        Object.assign(live[key], loaded[key]);
      }
    }
  }
}

// ── Structure bookkeeping ──────────────────────────────────────────────────
function recordStructure(type, pos) {
  if (STRUCTURE_TYPES.indexOf(type) === -1) return;
  const x = clamp(pos.x, -ISLAND_HALF, ISLAND_HALF);
  const z = clamp(pos.z, -ISLAND_HALF, ISLAND_HALF);
  // Traps are multi-entry: every placed snare / spike trap persists, so
  // only the last one would survive if we deduped per type (iteration 3
  // integration fix). Single-instance structures keep the old behaviour.
  if (MULTI_ENTRY_TYPES.indexOf(type) === -1) {
    for (let i = 0; i < structures.length; i++) {
      if (structures[i].type === type) {
        structures[i].pos.x = x;
        structures[i].pos.z = z;
        return;
      }
    }
  }
  structures.push({ type, pos: { x, z } });
}

// If flags say a structure exists but we have no recorded position for it
// (e.g. an older save, or flags set without a craft event), synthesise an
// entry at the player's current position so the structure is not lost.
function syncStructuresFromFlags(state) {
  if (!state || !state.flags || !state.player || !state.player.pos) return;
  const pos = state.player.pos;
  const map = { hasCampfire: 'campfire', hasShelter: 'shelter', signalLit: 'signalFire' };
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length; i++) {
    if (state.flags[keys[i]] === true) recordStructure(map[keys[i]], pos);
  }
}

function buildPayload(state) {
  syncStructuresFromFlags(state);
  return {
    version: SAVE_VERSION,
    savedAt: Date.now(),
    state: deepCopy(state),
    structures: deepCopy(structures)
  };
}

// ── Save / load ────────────────────────────────────────────────────────────
// Writes the current live state to localStorage. Returns true on success.
export function saveGame() {
  if (!ctxRef || !ctxRef.state) {
    console.warn('[save] saveGame called before init; nothing to save');
    return false;
  }
  let text;
  try {
    text = JSON.stringify(buildPayload(ctxRef.state));
  } catch (e) {
    console.warn('[save] could not serialise state:', e);
    return false;
  }
  if (!storageSet(text)) return false;
  const savedAt = Date.now();
  if (ctxRef.bus) ctxRef.bus.emit('save', { savedAt });
  return true;
}

// Reads the save from localStorage, validates and clamps it, applies it to
// the live state in place, and restores built structures. Returns true if a
// valid save was loaded, false otherwise (no save / corrupt / rejected).
export function loadGame() {
  if (!ctxRef || !ctxRef.state) {
    console.warn('[save] loadGame called before init; nothing to load into');
    return false;
  }
  const raw = storageGet();
  if (raw === null || raw === undefined) return false; // no save yet
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (e) {
    console.warn('[save] rejecting save: corrupt JSON:', e);
    return false;
  }
  if (!validatePayload(payload)) return false;
  clampLoadedState(payload.state);
  applyStateInPlace(ctxRef.state, payload.state);
  structures = clampLoadedStructures(payload.structures);
  // A save whose flags claim structures but whose structures list is empty
  // (older/hand-made saves) still gets its structures rebuilt at the
  // player's position.
  syncStructuresFromFlags(ctxRef.state);
  // Restore built structures in the world: emit one 'craft' per structure
  // with restored:true (see header — listeners must not consume materials).
  if (ctxRef.bus) {
    for (let i = 0; i < structures.length; i++) {
      ctxRef.bus.emit('craft', {
        item: structures[i].type,
        pos: { x: structures[i].pos.x, z: structures[i].pos.z },
        restored: true
      });
    }
    ctxRef.bus.emit('load', { savedAt: payload.savedAt || Date.now() });
  }
  return true;
}

// Throttled save triggered by 'craft' / 'gather' events.
function onProgressEvent(payload) {
  // Our own load-time restores must not re-trigger a save loop.
  if (payload && payload.restored === true) return;
  const now = Date.now();
  if (now - lastEventSaveAt < EVENT_SAVE_THROTTLE * 1000) return;
  lastEventSaveAt = now;
  saveGame();
}

function onCraft(payload) {
  if (!payload || payload.restored === true) return;
  // Record the structure at the player's current position.
  if (payload.item && STRUCTURE_TYPES.indexOf(payload.item) !== -1) {
    const state = ctxRef && ctxRef.state;
    if (state && state.player && state.player.pos) {
      recordStructure(payload.item, state.player.pos);
    }
  }
  onProgressEvent(payload);
}

// ── CONTRACTS section 2 interface ──────────────────────────────────────────
export function init(ctx) {
  ctxRef = ctx || null;
  structures = [];
  autoSaveTimer = 0;
  lastEventSaveAt = 0;
  unsubscribers = [];

  if (!ctxRef || !ctxRef.state || !ctxRef.bus) {
    console.warn('[save] init called without state/bus in ctx; save/load disabled');
    return;
  }

  // Load any existing save (graceful no-op when none/corrupt).
  loadGame();

  // Event-triggered saves (throttled to 1 per 5 s).
  unsubscribers.push(ctxRef.bus.on('craft', onCraft));
  unsubscribers.push(ctxRef.bus.on('gather', onProgressEvent));

  // Manual save key: P. F5 is deliberately NOT hijacked (browser reload).
  keyHandler = function (e) {
    if (e && e.code === 'KeyP' && !e.repeat) saveGame();
  };
  try {
    window.addEventListener('keydown', keyHandler);
  } catch (err) {
    console.warn('[save] could not attach manual-save key listener:', err);
    keyHandler = null;
  }
}

export function update(dt, ctx) {
  if (!ctxRef || !ctxRef.state) return;
  if (ctx) ctxRef = ctx;
  // dt is clamped to 0.05 s max per the contract; accumulate wall-clock
  // game time and autosave at most once per 30 s. No allocations here.
  const clamped = dt > 0.05 ? 0.05 : dt;
  if (!(clamped > 0)) return;
  autoSaveTimer += clamped;
  if (autoSaveTimer >= AUTO_SAVE_INTERVAL) {
    autoSaveTimer = 0;
    saveGame();
  }
}

export function dispose() {
  for (let i = 0; i < unsubscribers.length; i++) {
    try { unsubscribers[i](); } catch (e) { /* already gone */ }
  }
  unsubscribers = [];
  if (keyHandler) {
    try { window.removeEventListener('keydown', keyHandler); } catch (e) { /* ignore */ }
    keyHandler = null;
  }
  ctxRef = null;
  structures = [];
  autoSaveTimer = 0;
}
