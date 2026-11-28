// src/systems/survival.js — Survival stats loop (health / hunger / thirst / stamina / temp).
// Owned by the Survival builder. See docs/GAME_DESIGN.md for the numbers.
// Talks to other modules ONLY via state (src/core/gameState.js) and the event bus.
// Never touches the DOM (HUD owns it) and never imports another gameplay module.
//
// --- Rules implemented (GAME_DESIGN numbers, exact where the design gives them) ---
// Health 100. Hunger 100, drains 1 per 10s (0.1/s), 1.5x while sprinting.
// Thirst 100, drains 1 per 8s (0.125/s). Stamina 100, owned ONLY by Player
// (sprint drain + regen 10/s); Survival only reads stamina to detect sprinting.
// Temp 36.5C. Cold: temp drifts down at night / away from fire; below 35C = -1 health per 3s.
//   Warmth rule (iteration 3): the campfire warms a radius around its position
//   (state.world.campfirePos, set by Inventory when the fire is crafted).
//   Warmth factor is 1 at the fire, falling linearly to 0 at WARMTH_RADIUS (12 m);
//   the temp target blends from the ambient target up to WARMTH_TARGET (37.5C).
//   hasCampfire with no campfirePos (legacy save) counts as at the fire.
//   Cold away from the fire is a real threat: night target 34.5C is below the
//   35C cold threshold, so an unsheltered night costs health.
//   Weather (iteration 3, §6): rain/storm drops the ambient target 2C, overcast
//   0.5C. Weather touches temperature only here — visibility/fog is Sky's,
//   rendering is untouched.
//   Temp recovers toward 36.5 during the day / near a fire.
// Hunger 0 = -1 health per 2s. Thirst 0 = -2 health per 2s. Stats clamped 0-100, temp 30-40.
// Death: health 0 -> state.player.alive = false (once), bus 'death' emitted, all drain stops.
// Health damage is applied by accumulator timers (every 2s / 3s), never per-frame subtraction.
// Sleep (iteration 3, §4): sleeping in a crafted shelter advances the clock to
//   the next dawn (06:00) at a hunger/thirst cost per hour slept — a choice,
//   not a free skip. Triggered by bus 'sleepRequest' (HUD calls it; HUD owns
//   the button/visibility, this module owns the mechanic). Night only
//   (19:00-06:00); a daytime request is ignored. Emits 'sleep' {day, hoursSlept}.
//   Guarded while paused, like every other handler here.
// Shelter tiers (iteration 4, §10): flags.shelterTier 0 = none, 1 = lean-to,
//   2 = cabin. The sleep cost is per tier — tier 1 keeps the exact
//   iteration-3 numbers (hunger 3, thirst 3.5 per game-hour), tier 2 sleeps
//   better (hunger 2, thirst 2.5). Any tier < 2 defaults to the tier-1 cost.
//   Rain exposure: if the weather is 'rain' when sleep STARTS and the tier
//   is 1 (lean-to), the player wakes 1C colder — the lean-to does not fully
//   shelter from rain. Tier 2 (cabin) shelters fully: no temp drop. If the
//   weather is not rain, no change at either tier.
// Rescue (iteration 5, §7a — CONTRACTS §3, binding): Survival is the SOLE
//   writer of flags.rescued. It is set when a Day-3-or-later dawn (06:00)
//   arrives with flags.signalLit true. The check is a CROSSING check, not a
//   level check (see checkRescue): the clock advances via Sky's per-frame
//   advance, via sleep (trySleep jumps state.time to 06:00) and via harness
//   clock jumps, and a jump can skip hour 6 entirely (e.g. 05:00 -> 08:00),
//   so Survival tracks the previous total game-minutes and fires when a
//   06:00 boundary on Day >= 3 is crossed with signalLit true.
//   - Day 1 / Day 2 dawns never rescue, even with signalLit true (lighting
//     the signal early still means waiting until Day 3 dawn).
//   - signalLit false at the dawn -> no rescue, however late the day.
//   - Idempotent: fires once; rescued stays true afterwards.
//   - Late lighter (documented rule): a player who lights the signal DURING
//     Day 3 after 06:00 has passed does NOT rescue immediately — rescue
//     happens at the NEXT dawn (Day 4 06:00), the first 06:00 boundary on or
//     after Day 3 where signalLit is true. This matches the fiction
//     ("rescue at dawn"): the rescue boat/plane comes at dawn, not the
//     moment the fire is lit. No new event or state field; rescued already
//     exists (default in gameState.js, serialised by Save, read by HUD).
//   - Paused ticks never advance it: update() early-returns on dt <= 0
//     before checkRescue runs, so a crossing is only observed on a live tick.
//   - A dead player is never rescued: update() early-returns when
//     !player.alive, and trySleep guards alive too.
//   - A backward time jump (e.g. a load to an earlier time) only re-syncs
//     the tracker; it never fires. A forward load jump across a Day >= 3
//     dawn with signalLit true fires on the next live tick, per the
//     crossing rule.
// HUD reads state.player fields directly; this module keeps them current every tick.
//
// --- Bus events (new names — to be logged in CONTRACTS.md section 4 by the lead) ---
// Listened:  'damage' {amount, source}  — external damage (e.g. wolf bite, 15). Applied here, not re-emitted.
//            'eat'    {type}            — 'berries' (+10 hunger, +5 thirst), 'cookedMeat' (+35 hunger).
//            'drink'  {type}            — 'water' (+25 thirst).
//            'craft'  {item}            — 'bandage' restores health (+25; value chosen here — GAME_DESIGN
//                                          does not specify a bandage number).
//            'sleepRequest' {}          — sleep in the shelter until dawn (night only, needs
//                                          flags.hasShelter, player alive, not paused). Emits 'sleep'.
// Emitted:   'death'  {cause}           — once, when health reaches 0. cause: 'starvation' |
//                                          'dehydration' | 'cold' | 'damage' | 'unknown'.
//            'warning' {stat, value}    — throttled: when a stat first drops below 25; re-arms above 30.
//            'sleep'  {day, hoursSlept} — after a successful sleep, with the new day.
// Eating/drinking do NOT auto-consume on gather: they only happen when Inventory/HUD emits
// 'eat'/'drink'. Each consumption needs 1 of the item in state.inventory (decremented on use);
// an 'eat'/'drink' for an item with count 0 is ignored.

import { clamp } from '../core/utils.js';

// --- Rates (per second unless noted) ---
const HUNGER_DRAIN = 1 / 10;        // 1 per 10s
const HUNGER_SPRINT_MULT = 1.5;     // while sprinting
const THIRST_DRAIN = 1 / 8;         // 1 per 8s
const TEMP_DRIFT = 0.05;            // degC per second toward the target temp
const TEMP_NIGHT_TARGET = 34.5;     // night, no campfire: drifts below 35C -> cold damage
const TEMP_DAY_TARGET = 36.5;
const WARMTH_RADIUS = 12;           // metres from the campfire: warmth falls linearly to 0
const WARMTH_TARGET = 37.5;         // temp target at the fire itself (no overheat mechanic)
const RAIN_TEMP_DROP = 2.0;         // rain/storm drops the ambient temp target
const OVERCAST_TEMP_DROP = 0.5;     // overcast drops it slightly (visibility is Sky's, not ours)
const TEMP_MIN = 30, TEMP_MAX = 40;
// Sleep cost per game-hour slept, by shelter tier (iteration 4, §10).
// Tier 1 (lean-to) keeps the EXACT iteration-3 numbers — the verified
// regression baseline. Tier 2 (cabin) sleeps better. Any tier < 2 defaults
// to the tier-1 cost. Passive drain is 2.5 hunger / 3.125 thirst per
// game-hour (1 game-hour = 25 real seconds at 10 real min/day), so sleep
// costs slightly more than idling through the same hours — the night is
// skipped, the body still pays.
const SLEEP_COST_BY_TIER = {
  1: { hunger: 3, thirst: 3.5 },
  2: { hunger: 2, thirst: 2.5 },
};
const DAWN_HOUR = 6;                // sleep advances the clock to 06:00
const RESCUE_DAY = 3;               // earliest dawn that can rescue (iteration 5)
const DAWN_MINUTES = DAWN_HOUR * 60; // 360 — dawn's offset within a day
const MINUTES_PER_DAY = 1440;
const COLD_THRESHOLD = 35;          // below this: cold damage
const COLD_DAMAGE = 1, COLD_INTERVAL = 3;       // -1 health per 3s
const STARVE_DAMAGE = 1, STARVE_INTERVAL = 2;   // hunger 0: -1 health per 2s
const DEHYDRATE_DAMAGE = 2, DEHYDRATE_INTERVAL = 2; // thirst 0: -2 health per 2s
const WARNING_LOW = 25, WARNING_CLEAR = 30;

const EAT_EFFECTS = {
  berries: { hunger: 10, thirst: 5 },
  cookedMeat: { hunger: 35 },
  cookedFish: { hunger: 25 }, // iteration 3: fish is smaller than deer meat's 35
  driedMeat: { hunger: 20 }, // iteration 4: drying-rack tier, no campfire needed
};
const DRINK_EFFECTS = {
  water: { thirst: 25 },
};
const BANDAGE_HEAL = 25; // chosen here; GAME_DESIGN does not specify a bandage number

let S = null;   // state (from init ctx)
let B = null;   // bus (from init ctx)
let unsubs = [];
// Rescue tracker (iteration 5): total game-minutes at the last live
// observation of the clock. Null until the first observation — the first
// tick after init / state adoption only syncs, it never fires, because a
// crossing before Survival started watching cannot be distinguished from
// the state the game simply started in.
let prevTotalMin = null;

// Accumulators — health damage is applied in whole ticks, never per frame.
let starveAcc = 0, dehydrateAcc = 0, coldAcc = 0;
let prevStamina = 100;
let warned = { hunger: false, thirst: false, health: false, stamina: false, temp: false };

function isNight() {
  const h = S.time.hour;
  return h >= 19 || h < 6;
}

// Campfire warmth: 1 at the fire, linear falloff to 0 at WARMTH_RADIUS.
// Reads only state.world.campfirePos (Inventory sets it when the fire is
// crafted) and state.player.pos. No campfire, or no position data, -> 0,
// except hasCampfire with a null campfirePos (legacy save): treat as at
// the fire, preserving the pre-iteration-3 behaviour for that case.
function fireWarmth() {
  if (!S.flags.hasCampfire) return 0;
  const fp = S.world && S.world.campfirePos;
  const pp = S.player && S.player.pos;
  if (!fp) return 1;
  if (!pp) return 0;
  const dx = pp.x - fp.x, dz = pp.z - fp.z;
  return clamp(1 - Math.sqrt(dx * dx + dz * dz) / WARMTH_RADIUS, 0, 1);
}

// Weather temperature effect (iteration 3 §6): rain/storm drops the ambient
// target, overcast drops it slightly. 'clear' and anything unknown: no effect.
// Temperature only — visibility/fog is Sky's, rendering is untouched.
function weatherTempDrop() {
  const w = S.world && S.world.weather;
  if (w === 'rain' || w === 'storm') return RAIN_TEMP_DROP;
  if (w === 'overcast') return OVERCAST_TEMP_DROP;
  return 0;
}

// Ambient temp target for the current hour/weather, before fire warmth.
function ambientTempTarget() {
  const base = isNight() ? TEMP_NIGHT_TARGET : TEMP_DAY_TARGET;
  return base - weatherTempDrop();
}

// Total game-minutes since Day 1 00:00. Day 3 dawn is 3240.
function totalMinutes() {
  const t = S.time;
  return ((t.day | 0) - 1) * MINUTES_PER_DAY + (t.hour | 0) * 60 + (t.minute | 0);
}

// Rescue trigger (iteration 5, CONTRACTS §3 — Survival is the sole writer
// of flags.rescued). Fires when the clock crosses a 06:00 boundary on
// Day >= RESCUE_DAY with flags.signalLit true. A crossing check, not a
// level check: a jump that skips hour 6 (05:00 -> 08:00, or a sleep jump
// landing exactly on 06:00) still fires, because the boundary lies in
// (prevTotalMin, current]. Dawn totals are DAWN_MINUTES + 1440*n for
// n = 0, 1, ... (day n+1); the loop walks every boundary in the interval,
// so a multi-day jump fires at the first qualifying dawn, not a later one.
// Always re-syncs prevTotalMin — including when rescued is already set —
// so the tracker never goes stale. Never fires on a backward jump.
function checkRescue() {
  if (!S) return;
  const cur = totalMinutes();
  if (prevTotalMin === null || !Number.isFinite(prevTotalMin)) { prevTotalMin = cur; return; }
  if (cur <= prevTotalMin) { prevTotalMin = cur; return; } // no forward movement / backward jump: resync only
  if (!S.flags.rescued) {
    let n = Math.floor((prevTotalMin - DAWN_MINUTES) / MINUTES_PER_DAY) + 1; // first dawn index after prev
    let dawn = DAWN_MINUTES + n * MINUTES_PER_DAY;
    while (dawn <= cur) {
      if (n + 1 >= RESCUE_DAY && S.flags.signalLit) {
        S.flags.rescued = true;
        break;
      }
      n += 1;
      dawn += MINUTES_PER_DAY;
    }
  }
  prevTotalMin = cur;
}

// Sleep (iteration 3 §4): advance the clock to the next dawn (06:00) at a
// hunger/thirst cost per hour slept. Night only, needs a crafted shelter,
// player alive, not paused. Emits 'sleep' {day, hoursSlept} on success.
// Sky owns the per-frame clock advance; jumping state.time here is safe —
// Sky carries only a sub-minute fractional remainder (fracMin) and re-emits
// 'time' when it sees the hour change on its next update.
function trySleep() {
  if (!S || S.paused || !S.player.alive) return;
  if (!S.flags.hasShelter) return;
  if (!isNight()) return; // "sleep to skip night" — daytime sleep is not a mechanic
  const h = S.time.hour;
  const hoursSlept = h >= 19 ? (24 - h) + DAWN_HOUR : DAWN_HOUR - h;
  // Shelter tier (iteration 4): read defensively — the flag exists on the
  // base branch, but never crash if it is undefined. Tier < 2 -> tier-1 cost.
  const tier = (S.flags.shelterTier | 0);
  const cost = SLEEP_COST_BY_TIER[tier] || SLEEP_COST_BY_TIER[1];
  // Rain exposure is judged by the weather when sleep STARTS (iteration 4 §10).
  const rainAtSleepStart = S.world && S.world.weather === 'rain';
  if (h >= 19) S.time.day += 1;
  S.time.hour = DAWN_HOUR;
  S.time.minute = 0;
  // Iteration 5: the sleep jump lands exactly on the dawn boundary, so the
  // crossing check must see it here — update() would also see it on the
  // next tick, but the rescue belongs to the sleep that caused the dawn.
  checkRescue();
  const p = S.player;
  p.hunger = clamp(p.hunger - cost.hunger * hoursSlept, 0, 100);
  p.thirst = clamp(p.thirst - cost.thirst * hoursSlept, 0, 100);
  // Lean-to (tier 1) does not fully shelter from rain: wake 1C colder.
  // Cabin (tier 2) shelters fully: no temp drop. Non-rain: no change.
  if (rainAtSleepStart && tier === 1) {
    p.temp = clamp(p.temp - 1, TEMP_MIN, TEMP_MAX);
  }
  if (B) B.emit('sleep', { day: S.time.day, hoursSlept });
}

function applyDamage(amount, source) {
  if (!S || !S.player.alive || amount <= 0) return;
  const p = S.player;
  p.health = clamp(p.health - amount, 0, 100);
  if (p.health <= 0) die(source);
}

function die(cause) {
  const p = S.player;
  if (!p.alive) return;
  p.alive = false;
  p.health = 0;
  if (B) B.emit('death', { cause: cause || 'unknown' });
}

function consume(invKey, effects) {
  if (!S) return;
  const inv = S.inventory;
  if (!inv || (inv[invKey] | 0) <= 0) return; // nothing to consume
  inv[invKey] -= 1;
  const p = S.player;
  if (effects.hunger) p.hunger = clamp(p.hunger + effects.hunger, 0, 100);
  if (effects.thirst) p.thirst = clamp(p.thirst + effects.thirst, 0, 100);
  if (effects.health) p.health = clamp(p.health + effects.health, 0, 100);
}

function checkWarning(stat, value) {
  if (!B) return;
  if (!warned[stat] && value < WARNING_LOW) {
    warned[stat] = true;
    B.emit('warning', { stat, value });
  } else if (warned[stat] && value > WARNING_CLEAR) {
    warned[stat] = false;
  }
}

export function init(ctx) {
  S = (ctx && ctx.state) || null;
  B = (ctx && ctx.bus) || null;
  if (!S || !B) return;
  starveAcc = 0; dehydrateAcc = 0; coldAcc = 0;
  prevStamina = S.player.stamina;
  prevTotalMin = totalMinutes(); // rescue tracker starts at the current clock
  warned = { hunger: false, thirst: false, health: false, stamina: false, temp: false };

  // Pause safety (iteration 2/3): no handler mutates state while paused.
  // main.js passes dt = 0 while paused, but bus events are user-driven and
  // can arrive on a paused tick, so each handler guards S.paused itself.
  unsubs.push(B.on('damage', ({ amount, source, target } = {}) => {
    if (S.paused) return;
    // Integration fix (iteration 3): 'damage' is also the animal-damage
    // channel (Combat/Inventory emit target:'animal' for bow/trap hits).
    // Only player-targeted damage hurts the player — without this guard
    // shooting a deer dropped player health by the same amount.
    if (target === 'animal') return;
    applyDamage(typeof amount === 'number' ? amount : 0, source || 'unknown');
  }));
  unsubs.push(B.on('eat', ({ type } = {}) => {
    if (S.paused) return;
    const fx = EAT_EFFECTS[type];
    if (fx) consume(type, fx);
  }));
  unsubs.push(B.on('drink', ({ type } = {}) => {
    if (S.paused) return;
    const fx = DRINK_EFFECTS[type];
    if (fx) consume(type, fx);
  }));
  unsubs.push(B.on('craft', ({ item } = {}) => {
    if (S.paused) return;
    if (item === 'bandage') {
      // Crafting a bandage applies it immediately (no bandage inventory slot in state).
      const p = S.player;
      if (p.alive) p.health = clamp(p.health + BANDAGE_HEAL, 0, 100);
    }
  }));
  unsubs.push(B.on('sleepRequest', () => {
    // trySleep() re-checks paused/alive/shelter/night; the guard here keeps
    // the call itself pause-safe.
    trySleep();
  }));
}

export function update(dt, ctx) {
  if (!S) {
    if (ctx && ctx.state) { S = ctx.state; B = ctx.bus || B; }
    else return;
  }
  const p = S.player;
  if (!p.alive) return; // dead: all drain stops; update() no-ops except death state

  dt = clamp(typeof dt === 'number' ? dt : 0, 0, 0.05);

  // --- Pause safety (iteration 2): main.js passes dt = 0 while paused.
  // Every drain, drift, damage timer and warning below is dt-scaled, so a
  // zero-dt tick is already arithmetically inert — but return early anyway
  // so the guarantee is structural, not arithmetic: no accumulator, timer,
  // sprint-detection state or warning may advance on a paused tick.
  // `!(dt > 0)` also catches NaN (clamp() passes NaN through). ---
  if (!(dt > 0)) return;

  // --- Sprint detection: Player owns sprint drain; if stamina fell since last
  // tick, the player is sprinting, so hunger drains 1.5x. ---
  const sprinting = p.stamina < prevStamina;
  prevStamina = p.stamina;

  // --- Hunger / thirst drain (smooth, dt-based) ---
  p.hunger = clamp(p.hunger - HUNGER_DRAIN * (sprinting ? HUNGER_SPRINT_MULT : 1) * dt, 0, 100);
  p.thirst = clamp(p.thirst - THIRST_DRAIN * dt, 0, 100);

  // --- Stamina: Player is the sole owner (drain + regen). Survival must
  // not regen or drain it here, or regen would double to 22/s.
  // (Integration fix 2026-11-27: removed the old 12/s regen here.)
  // --- Temperature: drift toward the ambient target (day/night + weather),
  // blended toward WARMTH_TARGET by campfire proximity. Near the fire at
  // night the target is warm (no cold damage); away from the fire on a
  // rainy night it is 32.5C — cold is a real threat. ---
  const ambient = ambientTempTarget();
  const warmth = fireWarmth();
  const target = ambient + (WARMTH_TARGET - ambient) * warmth;
  // Slow linear drift toward the target (~0.05 degC/s).
  const diff = target - p.temp;
  p.temp = clamp(p.temp + clamp(diff, -TEMP_DRIFT * dt, TEMP_DRIFT * dt), TEMP_MIN, TEMP_MAX);

  // --- Health damage via accumulator timers ---
  if (p.hunger <= 0) {
    starveAcc += dt;
    if (starveAcc >= STARVE_INTERVAL) {
      starveAcc -= STARVE_INTERVAL;
      applyDamage(STARVE_DAMAGE, 'starvation');
      if (!p.alive) return;
    }
  } else starveAcc = 0;

  if (p.thirst <= 0) {
    dehydrateAcc += dt;
    if (dehydrateAcc >= DEHYDRATE_INTERVAL) {
      dehydrateAcc -= DEHYDRATE_INTERVAL;
      applyDamage(DEHYDRATE_DAMAGE, 'dehydration');
      if (!p.alive) return;
    }
  } else dehydrateAcc = 0;

  if (p.temp < COLD_THRESHOLD) {
    coldAcc += dt;
    if (coldAcc >= COLD_INTERVAL) {
      coldAcc -= COLD_INTERVAL;
      applyDamage(COLD_DAMAGE, 'cold');
      if (!p.alive) return;
    }
  } else coldAcc = 0;

  // --- Throttled low-stat warnings (HUD can listen; state is the primary channel) ---
  checkWarning('hunger', p.hunger);
  checkWarning('thirst', p.thirst);
  checkWarning('health', p.health);
  checkWarning('stamina', p.stamina);
  // temp warning uses the cold threshold rather than 25 (temp is ~36.5, not 0-100)
  if (B) {
    if (!warned.temp && p.temp < COLD_THRESHOLD) { warned.temp = true; B.emit('warning', { stat: 'temp', value: p.temp }); }
    else if (warned.temp && p.temp >= COLD_THRESHOLD + 0.5) warned.temp = false;
  }
  // --- Rescue trigger (iteration 5): evaluated last, on a live tick only.
  // update() has already early-returned on dt <= 0 (paused) and on a dead
  // player, so neither a paused tick nor a dead player can rescue. A tick
  // that kills the player mid-update returns before this point, so a
  // player who dies at dawn is not rescued. ---
  checkRescue();
}

export function dispose() {
  for (const off of unsubs) { try { off(); } catch (e) { /* ignore */ } }
  unsubs = [];
  S = null;
  B = null;
  prevTotalMin = null;
}
