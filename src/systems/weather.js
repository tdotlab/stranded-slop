// Weather — the seeded weather cycle (CONTRACTS §3, ITERATION4.md §1).
//
// Sole writer of state.world.weather, state.world.weatherNext and
// state.world.minutesUntilChange, and sole emitter of bus 'weather'
// {weather, next, minutesUntilChange}. Sky, Survival, audio, particles,
// and HUD read the values; nothing else writes them.
//
// Design (binding):
// - Seeded schedule, temporal stream only: mulberry32(1337 + 777), a
//   separate stream from the layout RNG (weather is temporal, layout is
//   spatial). Never Math.random().
// - Cycle: clear -> overcast -> rain -> clear. Durations in game-minutes
//   drawn per transition: clear 60-150, overcast 30-80, rain 20-60.
//   Day 1 09:00 starts clear. Storm is NEVER emitted by the cycle —
//   Sky/audio support a storm preset, but it stays manual/debug-only.
// - Advances off state.time ONLY (game-minutes elapsed since the last
//   read), never off wall clock or dt directly. This inherits
//   pause-safety: Sky's clock does not advance while paused, so Weather
//   never advances while paused either. update() also early-returns on
//   dt <= 0 (main.js passes dt = 0 while paused), so a paused tick
//   never processes anything.
// - Tolerates harness time jumps: one update that sees elapsed
//   game-minutes larger than the remaining duration consumes MULTIPLE
//   transitions in that update, emitting 'weather' once per transition
//   in order.
// - If elapsed is negative (clock went backwards, e.g. a save/load),
//   the baseline re-syncs to the current time with NO transition and
//   NO emit.
// - On change only: set state.world.weather AND emit
//   bus.emit('weather', { weather, next, minutesUntilChange }). No emit
//   when nothing changed.
// - Forecast (iteration 5, ITERATION5.md §6): Weather also exposes the
//   next weather and the minutes until it changes, on state.world
//   (weatherNext / minutesUntilChange — Weather is their sole writer,
//   CONTRACTS §4) AND in the 'weather' payload. Both come straight from
//   the schedule: NEXT[current] is the next weather and `remaining` is
//   the game-minutes left in the current weather, so it IS
//   minutesUntilChange. _syncForecast() pushes them onto state.world on
//   init and after every update that processes time — including the
//   silent backward-jump re-sync, where current/remaining are unchanged
//   but the fields must still be correct. For an unknown starting
//   weather (e.g. debug 'storm') the schedule runs from 'clear' while
//   state.world.weather is left alone until the first transition, so the
//   forecast describes the schedule, not the debug value.
// - init() reads the CURRENT state.world.weather as the starting
//   point (a loaded save may restore overcast/rain — do NOT force
//   'clear') and draws the first remaining duration for it from the
//   seeded RNG. Two fresh instances from the same start therefore
//   produce the identical transition schedule.

import { mulberry32 } from '../core/seed.js';

const WEATHER_SEED = 1337 + 777;

// Next weather in the cycle, keyed by current weather.
const NEXT = { clear: 'overcast', overcast: 'rain', rain: 'clear' };

// Duration range [min, max] in game-minutes, drawn per transition.
const DURATION = { clear: [60, 150], overcast: [30, 80], rain: [20, 60] };

const MINUTES_PER_DAY = 24 * 60;

// Module state. No per-frame allocations: update() only moves numbers
// until a transition fires (the emit payload is allocated on transition
// only, never per frame).
let stateRef = null;
let busRef = null;
let rng = null;
let current = 'clear'; // weather the schedule is currently counting down
let remaining = 0; // game-minutes left in the current weather
let lastTotal = 0; // total game-minutes at the last update

function totalMinutes(t) {
  return ((t.day - 1) * MINUTES_PER_DAY + t.hour * 60 + t.minute) | 0;
}

function isCycleWeather(w) {
  return w === 'clear' || w === 'overcast' || w === 'rain';
}

// Inclusive integer draw in [min, max] from the seeded stream.
function drawDuration(weather) {
  const d = DURATION[weather];
  return d[0] + Math.floor(rng() * (d[1] - d[0] + 1));
}

// Push the schedule's forecast onto state.world: the next weather in the
// cycle and the game-minutes until that transition. NEXT[current] is the
// next weather; `remaining` is the minutes left in the current weather,
// so it IS minutesUntilChange. See the header note for the edge cases
// (backward-jump re-sync, unknown starting weather).
function _syncForecast(st) {
  if (!st || !st.world) return;
  st.world.weatherNext = NEXT[current];
  st.world.minutesUntilChange = remaining;
}

export function init(ctx) {
  stateRef = ctx.state;
  busRef = ctx.bus;
  // Fresh seeded stream per init: determinism is per instance lifetime,
  // so two fresh instances from the same start draw the same schedule.
  rng = mulberry32(WEATHER_SEED);

  // Start from whatever the state already holds (a loaded save may
  // restore overcast/rain). An unknown string (e.g. a debug 'storm')
  // is not in the cycle: schedule from 'clear' but leave state alone
  // — the first transition will then set a cycle weather and emit.
  current = isCycleWeather(stateRef.world.weather) ? stateRef.world.weather : 'clear';
  remaining = drawDuration(current);
  lastTotal = totalMinutes(stateRef.time);
  // No emit on init: nothing changed. But the forecast fields are set
  // from the first drawn duration, so the HUD hint works immediately.
  _syncForecast(stateRef);
}

export function update(dt, ctx) {
  // Paused tick (main.js passes dt = 0 while paused): process nothing,
  // including the baseline — the clock does not move while paused, so
  // there is nothing to consume.
  if (dt <= 0) return;
  if (!stateRef) return;

  const st = (ctx && ctx.state) || stateRef;
  const now = totalMinutes(st.time);
  let elapsed = now - lastTotal;

  if (elapsed < 0) {
    // Clock went backwards (save/load): re-sync silently, no transition,
    // no emit. The schedule resumes from the new time. current/remaining
    // are unchanged, but the forecast fields are re-synced anyway so
    // they stay correct on this path too.
    lastTotal = now;
    _syncForecast(st);
    return;
  }
  if (elapsed === 0) return;

  lastTotal = now;

  // Consume transitions, possibly several in one update (harness time
  // jumps), emitting once per transition in order.
  while (elapsed >= remaining) {
    elapsed -= remaining;
    current = NEXT[current];
    remaining = drawDuration(current);
    st.world.weather = current;
    // The payload's minutesUntilChange is the freshly drawn duration
    // for the NEW weather — the minutes until the next transition after
    // this one. The leftover `elapsed` below only shortens the state's
    // copy (the jump already consumed part of this weather).
    if (busRef) busRef.emit('weather', { weather: current, next: NEXT[current], minutesUntilChange: remaining });
  }
  remaining -= elapsed;
  _syncForecast(st);
}

export function dispose() {
  // Nothing to unsubscribe: this module emits, it never listens.
  stateRef = null;
  busRef = null;
  rng = null;
}
