// Stranded — Audio (src/ui/audio.js)
//
// Procedural WebAudio ONLY: no external audio files, no fetch, no DOM.
// init() runs from the Play-button click handler, so creating/resuming an
// AudioContext there is a user gesture and allowed by autoplay policy.
//
// Ambience (all kept subtle, low gain, under the master volume):
//   wind     — looped filtered noise, swells in rain/storms
//   rain     — looped bandpassed noise, rain/storm only (silent in clear)
//   thunder  — low rumble on storm entry + occasional rumbles while storming
//   waves    — slow filtered-noise swell, louder near the beach (island edge)
//   birds    — daytime only (06:00-19:00), occasional chirps, never constant
//   crickets — night only, quiet pulsing chirps
//   wolf howls — rare, low, only at night when state.world.wolvesActive;
//     plus a louder 3-howl volley the moment the pack rallies (dusk cue,
//     iteration 4: driven by Combat's rally signal — 'combat'
//     {event:'rally'} or 'warning' {type:'rally' | kind:'wolves'} —
//     whichever the Systems stream lands; the ambient howl is untouched)
//   campfire crackle — bed gain + pop rate follow distance to
//     state.world.campfirePos (falls back to a modest ambient level when the
//     fire exists but no position is recorded, e.g. an older save)
//   animal cues — deer call / rabbit squeak / wolf howl, driven defensively
//     off the 'animals' snapshot (flee/chase/death transitions near the
//     player) and 'animalDied'; also exported as playDeerCall /
//     playRabbitSqueak / playWolfHowl for the lead to wire later.
// One-shots via the event bus: gather (wood/stone thock), craft (knock+click),
// damage (low thud + dissonant blip), objective (UI click).
// Footsteps in update(): camera-position delta, cadence follows movement.
//
// No per-frame allocations in update(): plain numbers and reused state only.
// Animal snapshot handling allocates one small record per animal id, at most
// once per 'animals' event (0.5s cadence), never per frame.

let ac = null;          // AudioContext (created in init)
let master = null;      // master GainNode, follows state.settings.volume
let noiseBuf = null;    // one shared 2s white-noise buffer for all noise sources
let loopSrcs = [];      // looping BufferSources to stop on dispose
let unsubs = [];        // bus unsubscribe fns

// Looping ambience gains (setTargetAtTime'd from update).
let windGain = null;
let waveGain = null;
let fireGain = null;
let rainGain = null;

// Timers / accumulators (seconds).
let birdTimer = 2;
let cricketTimer = 0.3;
let howlTimer = 45;
let rallyVolleyAt = -1e9; // ac.currentTime when the current rally volley started (-1e9 = none yet)
let popTimer = 0.2;
let thunderTimer = 30;  // next rumble while a storm lasts
let animalCueTimer = 0; // min gap between animal cues (snapshot-driven)
let slowTimer = 0;      // 0.5s cadence for cheap gain retargeting
let elapsed = 0;
let lastResumeTry = -10;

// Weather / campfire proximity, refreshed in the slow block.
let lastWeather = 'clear';
let fireLevel = 0;      // 0..1 campfire audibility (1 at the fire, 0 at 25 m)

// Last-seen animal snapshot entries, by id: { alive, state, kind }.
// Used to detect flee/chase/death transitions. One small record per animal;
// animals number in the dozens, so this stays bounded.
let animalSeen = {};

// Day/night crossfade factor: 1 = full day, 0 = full night. Eased in update.
let dayFactor = 1;

// Footsteps: last camera position (plain numbers, no allocation).
let lastX = 0;
let lastY = 0;
let lastZ = 0;
let haveLastPos = false;
let stepAcc = 0;        // metres travelled since last step sound

let lastVolume = -1;
let disposed = false;
let stateRef = null; // latest ctx.state (set in init, refreshed in update)

// Pause detection (iteration 2): the single pause flag is state.paused,
// enforced in main.js as dt = 0 — but this module must also freeze when it
// can see the pause directly, so it stays correct even if that enforcement
// has not landed yet. HUD today signals pause via timeScale = 0 (it sets
// state.time.timeScale in setPaused), so both signals count as paused.
function isPaused() {
  if (!stateRef) return false;
  if (stateRef.paused === true) return true;
  return !!(stateRef.time && stateRef.time.timeScale === 0);
}

// ---------------------------------------------------------------- helpers

function makeNoiseBuffer() {
  const len = ac.sampleRate * 2;
  const buf = ac.createBuffer(1, len, ac.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  return buf;
}

// Start a looped noise source through a filter into a gain node.
// Returns the gain node; the source is tracked for dispose().
function startNoiseLoop(filterType, freq, q, gainVal) {
  const src = ac.createBufferSource();
  src.buffer = noiseBuf;
  src.loop = true;
  const filter = ac.createBiquadFilter();
  filter.type = filterType;
  filter.frequency.value = freq;
  filter.Q.value = q;
  const gain = ac.createGain();
  gain.gain.value = gainVal;
  src.connect(filter);
  filter.connect(gain);
  gain.connect(master);
  src.start();
  loopSrcs.push(src);
  return gain;
}

// Short oscillator blip with an exponential decay envelope.
// slideTo (optional) glides the pitch; type is 'sine' | 'triangle' | 'square'.
function blip(freq, dur, type, gainVal, slideTo) {
  if (!ac || disposed) return;
  if (isPaused()) return; // no new scheduled sounds while paused (also drops
  // delayed setTimeout chirp/knock callbacks that land after pausing)
  const t = ac.currentTime;
  const osc = ac.createOscillator();
  osc.type = type || 'sine';
  osc.frequency.setValueAtTime(freq, t);
  if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t + dur);
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gainVal, t + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(g);
  g.connect(master);
  osc.start(t);
  osc.stop(t + dur + 0.05);
}

// Short burst of filtered noise (thock / rustle / step / pop).
function noiseBurst(dur, filterType, freq, gainVal, q) {
  if (!ac || disposed) return;
  if (isPaused()) return; // no new scheduled sounds while paused
  const t = ac.currentTime;
  const src = ac.createBufferSource();
  src.buffer = noiseBuf;
  // Random start offset so repeated bursts don't sound identical.
  src.playbackRate.value = 0.9 + Math.random() * 0.2;
  const filter = ac.createBiquadFilter();
  filter.type = filterType;
  filter.frequency.value = freq;
  filter.Q.value = q || 1;
  const g = ac.createGain();
  g.gain.setValueAtTime(gainVal, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(filter);
  filter.connect(g);
  g.connect(master);
  src.start(t);
  src.stop(t + dur + 0.05);
}

// Tiny UI click (used on 'craft' and 'objective').
function click() {
  blip(1250, 0.05, 'sine', 0.05);
}

// ---------------------------------------------------------------- one-shots

function onGather(payload) {
  if (!ac || isPaused()) return;
  const type = payload && payload.type;
  if (type === 'wood') {
    // Chop thock: low woody knock + a touch of noise.
    blip(170, 0.09, 'triangle', 0.16, 90);
    noiseBurst(0.07, 'lowpass', 700, 0.10);
  } else if (type === 'stone') {
    // Mine tick: brighter, metallic ping + grit.
    blip(920, 0.07, 'triangle', 0.10, 620);
    noiseBurst(0.05, 'highpass', 1800, 0.07);
  } else {
    // Fiber / berries / other: soft rustle.
    noiseBurst(0.12, 'bandpass', 2400, 0.06, 0.8);
  }
}

function onCraft() {
  if (!ac || isPaused()) return; // also prevents arming the 90ms knock setTimeout
  // Wood knock: two short knocks, then the UI click.
  blip(230, 0.07, 'triangle', 0.12, 140);
  setTimeout(() => blip(190, 0.06, 'triangle', 0.09, 120), 90);
  click();
}

function onDamage() {
  if (!ac || isPaused()) return;
  // Low thud + short dissonant blip (two detuned saws, kept quiet).
  blip(70, 0.22, 'sine', 0.28, 45);
  noiseBurst(0.12, 'lowpass', 300, 0.14);
  blip(110, 0.18, 'sawtooth', 0.035, 104);
  blip(117, 0.18, 'sawtooth', 0.035, 110);
}

function onObjective() {
  if (!ac || isPaused()) return;
  click();
}

// ---------------------------------------------------------------- ambience

function playBirdChirp() {
  // 2-4 quick descending blips, like a small songbird. Quiet by design.
  const base = 2400 + Math.random() * 1600;
  const n = 2 + Math.floor(Math.random() * 3);
  const g = 0.028 * (0.5 + dayFactor * 0.5);
  for (let i = 0; i < n; i++) {
    setTimeout(() => {
      const f = base * (1 - i * 0.08) + Math.random() * 200;
      blip(f, 0.09, 'sine', g, f * 0.75);
    }, i * 110);
  }
}

function playCricketPulse() {
  // One faint high pulse; update() fires these in a loose rhythm at night.
  const f = 4000 + Math.random() * 600;
  blip(f, 0.05, 'sine', 0.012 * (1 - dayFactor * 0.7));
}

export function playWolfHowl(scale) {
  // Distant howl: slow sine glide up then down, ~2.5s, very quiet.
  // scale (optional, default 1) raises the gain for a closer/louder howl
  // — the rally volley passes ~2.2; the ambient random howl passes nothing.
  const s = (typeof scale === 'number' && scale > 0) ? scale : 1;
  blip(280, 2.4, 'sine', 0.045 * s, 520);
  setTimeout(() => blip(520, 1.2, 'sine', 0.03 * s, 260), 1200);
}

// Dusk rally cue (iteration 4): a short volley of 3 louder, closer howls
// when the wolf pack rallies. Staggered ~2.8s apart so each ~2.4s howl
// finishes before the next starts. Deliberately NOT routed through
// animalCue() — the rally is a one-off event cue, not a snapshot cue, and
// must not be swallowed by the 8s animal-cue throttle. Delayed howls go
// through blip(), which drops them if paused/disposed by then.
// Volley guard (iteration 5): a volley lasts ~8s (5.6s stagger + 2.4s
// howl). If one is already in flight, a second packRally — a fast
// re-arm when the player steps in/out of the 60 m rally radius, or the
// same rally arriving again through a defensive 'combat'/'warning'
// fallback — must not stack a second volley on top of it. Returns false
// when suppressed, so onRally() does not reset the ambient timer either.
function playRallyHowl() {
  if (!ac || disposed || isPaused()) return false;
  if (ac.state !== 'running') return false;
  if (ac.currentTime - rallyVolleyAt < 8) return false;
  rallyVolleyAt = ac.currentTime;
  playWolfHowl(2.2);
  setTimeout(() => playWolfHowl(2.2), 2800);
  setTimeout(() => playWolfHowl(2.2), 5600);
  return true;
}

// Rally entry point: play the volley immediately and reset the ambient
// howlTimer (same 40–120s range as the ambient reset) so a random howl
// does not double the rally cue. The timer resets only if the volley
// actually started — a rally that arrived while suspended/paused must
// not silently push the next ambient howl back.
function onRally() {
  if (!ac || disposed || isPaused()) return;
  if (playRallyHowl()) howlTimer = 40 + Math.random() * 80;
}

// Defensive rally listeners — Combat owns the rally trigger (Systems
// stream, parallel) and has not landed an event yet, so listen for BOTH
// forms it may take. No event name is invented here: 'combat' and
// 'warning' are both CONTRACTS §4 events, and 'rally' is Combat's
// documented event value / warning type. The 'warning' guard is narrow
// on purpose: Survival's low-stat warnings are {stat, value} and match
// neither shape, so they can never trigger a howl.
// Integration (iteration 4): Animals emits 'packRally' {x, z, count} and
// 'howl' {x, z} as the canonical events — those listeners below are
// primary now; the 'combat'/'warning' forms stay as defensive fallbacks.
function onPackRally(payload) {
  if (payload && typeof payload === 'object') onRally();
}
function onHowl(payload) {
  // Animals' nightfall howl is a single distant howl, not a rally volley:
  // play one quiet howl (scale 1) and reset the ambient timer so it does
  // not double up. The rally volley stays on 'packRally' only.
  // Same-tick guard (iteration 5): Animals emits 'howl' at the 19:00
  // crossing BEFORE it evaluates the rally in the same update tick
  // (animals.js: the dusk-howl emit precedes the packRally emit), so when
  // the player is within 60 m of a wolf at nightfall both events fire
  // together. A single howl played immediately would overlap the volley's
  // first howl. The single howl is therefore deferred 250 ms and dropped
  // if a rally volley started in the meantime; the ambient-timer reset
  // happens immediately either way, so the ambient howl cannot double it.
  if (!payload || typeof payload !== 'object') return;
  if (!ac || disposed || isPaused()) return;
  howlTimer = 40 + Math.random() * 80;
  setTimeout(() => {
    if (!ac || disposed || isPaused()) return;
    if (ac.currentTime - rallyVolleyAt < 8) return;
    playWolfHowl(1);
  }, 250);
}
function onCombatRally(payload) {
  if (payload && payload.event === 'rally') onRally();
}
function onWarningRally(payload) {
  if (payload && (payload.type === 'rally' || payload.kind === 'wolves')) onRally();
}

export function playDeerCall() {
  if (!ac || disposed) return;
  // Deer alarm bark: two short harsh descending blips + a breathy snort.
  blip(640, 0.16, 'sawtooth', 0.035, 380);
  setTimeout(() => blip(600, 0.14, 'sawtooth', 0.03, 360), 180);
  noiseBurst(0.15, 'bandpass', 900, 0.03, 1.5);
}

export function playRabbitSqueak() {
  if (!ac || disposed) return;
  // Rabbit distress squeak: one short high rising blip.
  blip(1900, 0.12, 'sine', 0.035, 2600);
}

function playThunder() {
  if (!ac || disposed || isPaused()) return;
  // Distant rumble: long low noise burst + a softer secondary crack,
  // plus a sub-bass swell underneath.
  noiseBurst(2.8, 'lowpass', 140, 0.20);
  blip(55, 1.8, 'sine', 0.10, 38);
  setTimeout(() => noiseBurst(0.6, 'lowpass', 420, 0.10), 350);
}

function playFirePop(level) {
  // Randomised short crackle pop while the campfire is lit. level is the
  // 0..1 proximity factor: closer fires pop louder.
  const l = typeof level === 'number' ? level : 1;
  const g = (0.02 + Math.random() * 0.03) * (0.3 + 0.7 * l);
  noiseBurst(0.03 + Math.random() * 0.04, 'bandpass', 900 + Math.random() * 1400, g, 2);
}

// 0..1 campfire audibility: 1 at the fire, 0 at 25 m. Falls back to a modest
// ambient level when the fire exists but no position is recorded (older
// save): the crackle is quiet but present, as iteration 2 had it.
function campfireLevel() {
  const st = stateRef || {};
  const flags = st.flags || {};
  if (!flags.hasCampfire) return 0;
  const cp = st.world && st.world.campfirePos;
  const p = st.player && st.player.pos;
  if (cp && typeof cp.x === 'number' && typeof cp.z === 'number' &&
      p && typeof p.x === 'number' && typeof p.z === 'number') {
    const dx = cp.x - p.x;
    const dz = cp.z - p.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    return d >= 25 ? 0 : 1 - d / 25;
  }
  return 0.7;
}

function distToPlayerXZ(x, z) {
  const p = stateRef && stateRef.player && stateRef.player.pos;
  if (!p || typeof p.x !== 'number' || typeof p.z !== 'number') return Infinity;
  const dx = x - p.x;
  const dz = z - p.z;
  return Math.sqrt(dx * dx + dz * dz);
}

// One cue per animal kind; the global throttle keeps snapshot-driven cues
// from stacking (a fleeing herd is one call, not five).
function animalCue(kind) {
  if (!ac || disposed || isPaused()) return;
  if (animalCueTimer > 0) return;
  if (ac.state !== 'running') return;
  // A wolf starting to chase is the same moment the pack rallies, so a
  // snapshot chase cue would land on top of the rally volley. Suppress
  // wolf cues while a volley is in flight (the throttle is NOT set here,
  // so a chase cue after the volley ends is still allowed).
  if (kind === 'wolf' && ac.currentTime - rallyVolleyAt < 8) return;
  if (kind === 'deer') playDeerCall();
  else if (kind === 'rabbit') playRabbitSqueak();
  else if (kind === 'wolf') playWolfHowl();
  else return;
  animalCueTimer = 8;
}

// Defensive 'animals' handler: the snapshot arrives every 0.5s as
// [{ id, kind, x, z, y, alive, state, hp }]. Only transitions cue a sound —
// a deer/rabbit starting to flee near the player, a wolf starting to chase
// near the player, or any animal dying — and the global throttle caps the
// rate. Nothing here invents an event name.
function onAnimals(snapshot) {
  if (!ac || disposed || isPaused()) return;
  if (!Array.isArray(snapshot)) return;
  for (let i = 0; i < snapshot.length; i++) {
    const a = snapshot[i];
    if (!a || (typeof a.id !== 'number' && typeof a.id !== 'string')) continue;
    const kind = a.kind || a.type;
    const alive = a.alive !== false;
    const prev = animalSeen[a.id];
    if (prev) {
      if (prev.alive && !alive) {
        animalCue(kind); // death cue for the kind that just died
      } else if (alive && prev.state !== a.state) {
        const near = typeof a.x === 'number' && typeof a.z === 'number' &&
          distToPlayerXZ(a.x, a.z) < 30;
        if (near && (kind === 'deer' || kind === 'rabbit') && a.state === 'flee') {
          animalCue(kind);
        } else if (near && kind === 'wolf' && a.state === 'chase') {
          animalCue(kind);
        }
      }
      prev.alive = alive;
      prev.state = a.state;
      prev.kind = kind;
    } else {
      animalSeen[a.id] = { alive: alive, state: a.state, kind: kind };
    }
  }
}

// Defensive 'animalDied' handler ({ id, type }): CONTRACTS lists the event
// but nothing emits it yet in phase 0, so this is future-proofing —
// the 'animals' snapshot path above already covers deaths today.
function onAnimalDied(payload) {
  if (!ac || disposed || isPaused()) return;
  const kind = payload && (payload.type || payload.kind);
  if (kind) animalCue(kind);
}

// Rain gain retarget, called from the slow block and the 'weather' event.
function retargetRain(weather) {
  if (!rainGain || !ac) return;
  let target = 0;
  if (weather === 'rain') target = 0.085;
  else if (weather === 'storm') target = 0.15;
  rainGain.gain.setTargetAtTime(target, ac.currentTime, 0.8);
}

// Called whenever the weather is (re)read. Thunder fires only on the
// transition into a storm, never on every read.
function noteWeather(weather) {
  if (!weather) weather = 'clear';
  if (weather === 'storm' && lastWeather !== 'storm') {
    playThunder();
    thunderTimer = 25 + Math.random() * 35;
  }
  lastWeather = weather;
  retargetRain(weather);
}

// Weather wiring (iteration 4): every weather read in this module goes
// through state.world.weather or this 'weather' event — there is no
// manual/debug flag that can override it. The event path retargets the
// rain loop immediately (not only on the next 0.5s slow-block tick);
// the slow block re-reads state.world.weather as a backstop, and
// noteWeather's lastWeather is only a storm-entry transition detector,
// updated on every read, so a stale value can never keep rain playing
// after the weather changed.
function onWeather(payload) {
  if (!ac || disposed) return;
  noteWeather(payload && payload.weather);
}

function playStep(speed) {
  // Soft filtered-noise step. Gain follows speed: slow walk is quieter.
  // speed is m/s; walking ~3-4 m/s, sprinting ~7 m/s.
  const g = 0.05 + Math.min(0.09, Math.max(0, speed - 1) * 0.02);
  noiseBurst(0.09, 'lowpass', 420 + Math.random() * 120, g);
}

// ---------------------------------------------------------------- module API

export function init(ctx) {
  disposed = false;
  const AC = (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) || null;
  if (!AC) return; // No WebAudio available: stay silent, never throw.
  if (ac) return;  // Already initialised (e.g. re-init after a failed start).

  ac = new AC();
  if (ac.resume) ac.resume().catch(() => {});

  const st = (ctx && ctx.state) || {};
  stateRef = ctx && ctx.state ? ctx.state : null;
  const settings = st.settings || {};
  lastVolume = typeof settings.volume === 'number' ? settings.volume : 0.8;

  master = ac.createGain();
  master.gain.value = lastVolume;
  master.connect(ac.destination);

  noiseBuf = makeNoiseBuffer();

  // Wind: looped noise through a low lowpass; gain retargeted in update()
  // (stronger in rain/storms). Base level is deliberately low.
  windGain = startNoiseLoop('lowpass', 380, 0.6, 0.035);
  // Waves: slow swell, lowpass noise; gain retargeted in update() by beach
  // proximity. Constant low floor so the sea is always faintly present.
  waveGain = startNoiseLoop('lowpass', 320, 0.5, 0.03);
  // Campfire: bandpassed noise crackle bed; silent until hasCampfire.
  fireGain = startNoiseLoop('bandpass', 1100, 1.2, 0);
  // Rain: bandpassed noise patter; silent in clear/overcast, retargeted in
  // update() (and immediately on the 'weather' bus event).
  rainGain = startNoiseLoop('bandpass', 1600, 0.4, 0);

  // Day/night starting point from the clock (start is Day 1 09:00 = day).
  const hour = st.time && typeof st.time.hour === 'number' ? st.time.hour : 9;
  dayFactor = (hour >= 6 && hour < 19) ? 1 : 0;

  // Weather starting point, so the first storm entry still thunders.
  // Retarget the rain loop immediately: a save loaded into rain must not
  // wait for the first 0.5s slow-block tick to start pattering.
  lastWeather = (st.world && st.world.weather) || 'clear';
  retargetRain(lastWeather);

  const bus = ctx && ctx.bus;
  if (bus && bus.on) {
    unsubs.push(bus.on('gather', onGather));
    unsubs.push(bus.on('craft', onCraft));
    unsubs.push(bus.on('damage', onDamage));
    unsubs.push(bus.on('objective', onObjective));
    unsubs.push(bus.on('weather', onWeather));
    unsubs.push(bus.on('animals', onAnimals));
    unsubs.push(bus.on('animalDied', onAnimalDied));
    // Wolf rally (iteration 4, §10): both candidate forms — see
    // onCombatRally / onWarningRally. Both unsubscribe via unsubs in
    // dispose(), like every other subscription here.
    unsubs.push(bus.on('combat', onCombatRally));
    unsubs.push(bus.on('warning', onWarningRally));
    unsubs.push(bus.on('packRally', onPackRally));
    unsubs.push(bus.on('howl', onHowl));
  }
}

export function update(dt, ctx) {
  if (!ac || disposed) return;
  if (ctx && ctx.state) stateRef = ctx.state;
  // Pause freeze (iteration 2): no timers, scheduling, footsteps or
  // AudioContext resume attempts while paused. This covers both the future
  // main.js dt = 0 enforcement and a directly visible pause (state.paused
  // or timeScale = 0) if that enforcement has not landed yet. Already
  // playing loop sources (wind / waves / fire bed) are left running — they
  // are continuous ambience, not scheduled events — and keep their gains.
  if (isPaused()) return;
  // dt = 0 alone must also freeze: without this the slow block would still
  // retarget gains and the footstep math would divide by a clamped dt.
  if (!(dt > 0)) return;
  elapsed += dt;

  // Autoplay policy: try to resume at most once every 5s, never throw.
  // Resuming every frame spams the console while suspended (headless /
  // no-gesture) and achieves nothing; a real click resumes it.
  if (ac.state === 'suspended' && ac.resume && elapsed - lastResumeTry > 5) {
    lastResumeTry = elapsed;
    ac.resume().catch(() => {});
  }

  const st = (ctx && ctx.state) || {};
  const t = ac.currentTime;

  // --- master volume follows settings (only touch the node on change).
  const settings = st.settings || {};
  const vol = typeof settings.volume === 'number' ? settings.volume : lastVolume;
  if (vol !== lastVolume) {
    lastVolume = vol;
    master.gain.setTargetAtTime(Math.max(0, Math.min(1, vol)), t, 0.1);
  }

  // --- day/night crossfade (birds vs crickets), eased slowly.
  const time = st.time || {};
  const hour = typeof time.hour === 'number' ? time.hour : 9;
  const isDay = hour >= 6 && hour < 19;
  const targetDay = isDay ? 1 : 0;
  dayFactor += (targetDay - dayFactor) * Math.min(1, dt * 0.15);

  // --- birds (day only, occasional chirps, never constant).
  birdTimer -= dt;
  if (birdTimer <= 0) {
    birdTimer = 3 + Math.random() * 9;
    if (isDay && dayFactor > 0.3 && ac.state === 'running') playBirdChirp();
  }

  // --- crickets (night only, loose pulsing rhythm).
  cricketTimer -= dt;
  if (cricketTimer <= 0) {
    cricketTimer = 0.22 + Math.random() * 0.35;
    if (!isDay && dayFactor < 0.7 && ac.state === 'running') playCricketPulse();
  }

  // --- distant wolf howls: rare, low, only at night while wolves hunt.
  const world = st.world || {};
  howlTimer -= dt;
  if (howlTimer <= 0) {
    howlTimer = 40 + Math.random() * 80;
    if (world.wolvesActive && !isDay && ac.state === 'running') playWolfHowl();
  }

  // --- thunder rumbles while a storm lasts (entry rumble is in noteWeather).
  if ((world.weather || 'clear') === 'storm') {
    thunderTimer -= dt;
    if (thunderTimer <= 0) {
      thunderTimer = 25 + Math.random() * 35;
      if (ac.state === 'running') playThunder();
    }
  }

  // --- animal cue throttle.
  if (animalCueTimer > 0) animalCueTimer -= dt;

  // --- campfire crackle pops (bed gain handled in the slow block below).
  // Pop rate and loudness follow proximity: no pops beyond 25 m.
  const flags = st.flags || {};
  if (flags.hasCampfire && fireLevel > 0.05 && ac.state === 'running') {
    popTimer -= dt;
    if (popTimer <= 0) {
      popTimer = (0.08 + Math.random() * 0.5) / Math.max(0.25, fireLevel);
      playFirePop(fireLevel);
    }
  }

  // --- footsteps: camera-position delta, cadence follows movement speed.
  const cam = ctx && ctx.camera;
  if (cam && cam.position) {
    const px = cam.position.x;
    const py = cam.position.y;
    const pz = cam.position.z;
    if (!haveLastPos) {
      lastX = px; lastY = py; lastZ = pz;
      haveLastPos = true;
    } else {
      const dx = px - lastX;
      const dy = py - lastY;
      const dz = pz - lastZ;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      lastX = px; lastY = py; lastZ = pz;
      if (dist > 0.0005) {
        const speed = dist / Math.max(dt, 0.001); // m/s
        stepAcc += dist;
        // ~2.1 m stride; faster movement naturally steps more often.
        if (stepAcc >= 2.1) {
          stepAcc = 0;
          if (ac.state === 'running') playStep(speed);
        }
      } else {
        stepAcc = 0;
      }
    }
  }

  // --- slow block (every ~0.5s): wind / waves / fire gain retargeting.
  // Cheap on purpose: no per-frame setTargetAtTime churn.
  slowTimer -= dt;
  if (slowTimer <= 0) {
    slowTimer = 0.5;
    if (ac.state !== 'running') return;

    // Wind swells with weather; gentle breathing on top so it never sits flat.
    const weather = world.weather || 'clear';
    let windTarget = 0.035;
    if (weather === 'rain') windTarget = 0.085;
    else if (weather === 'storm') windTarget = 0.16;
    windTarget *= 0.85 + 0.3 * (0.5 + 0.5 * Math.sin(elapsed * 0.35));
    windGain.gain.setTargetAtTime(windTarget, t, 0.8);

    // Rain loop + storm-entry thunder (noteWeather retargets rainGain and
    // thunders only on the clear/rain -> storm transition).
    noteWeather(weather);

    // Waves louder near the beach: distance from player to the island edge.
    // Island is 1000x1000 centred at (0,0); edge at |x| or |z| = 500.
    const pos = (st.player && st.player.pos) || (cam && cam.position) || { x: 0, z: 0 };
    const edgeDist = 500 - Math.max(Math.abs(pos.x || 0), Math.abs(pos.z || 0));
    const beach = Math.max(0, Math.min(1, 1 - edgeDist / 150));
    const waveTarget = 0.02 + beach * 0.10;
    waveGain.gain.setTargetAtTime(waveTarget, t, 1.0);

    // Campfire bed: follows distance to state.world.campfirePos (1 at the
    // fire, 0 at 25 m); a modest ambient level when the fire exists but no
    // position is recorded. Silent with no campfire.
    fireLevel = campfireLevel();
    fireGain.gain.setTargetAtTime(fireLevel * 0.05, t, 0.5);
  }
}

export function dispose() {
  disposed = true;
  for (let i = 0; i < unsubs.length; i++) {
    try { unsubs[i](); } catch (e) { /* ignore */ }
  }
  unsubs = [];
  for (let i = 0; i < loopSrcs.length; i++) {
    try { loopSrcs[i].stop(); } catch (e) { /* already stopped */ }
    try { loopSrcs[i].disconnect(); } catch (e) { /* ignore */ }
  }
  loopSrcs = [];
  if (windGain) { try { windGain.disconnect(); } catch (e) {} }
  if (waveGain) { try { waveGain.disconnect(); } catch (e) {} }
  if (fireGain) { try { fireGain.disconnect(); } catch (e) {} }
  if (rainGain) { try { rainGain.disconnect(); } catch (e) {} }
  windGain = null;
  waveGain = null;
  fireGain = null;
  rainGain = null;
  animalSeen = {};
  fireLevel = 0;
  rallyVolleyAt = -1e9; // new AudioContext restarts currentTime at 0 — a stale value would suppress the first rally after re-init
  lastWeather = 'clear';
  if (master) { try { master.disconnect(); } catch (e) {} }
  master = null;
  if (ac) {
    const ctxToClose = ac;
    ac = null;
    noiseBuf = null;
    ctxToClose.close().catch(() => {});
  }
  haveLastPos = false;
  stepAcc = 0;
  lastVolume = -1;
  stateRef = null;
}
