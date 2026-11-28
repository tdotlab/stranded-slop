// HUD / Menus — Stranded island survival.
// Owns the DOM only (per CONTRACTS.md: only src/ui/hud.js touches document.body).
// Talks to the rest of the game through `state` and `bus` only — no imports of
// other gameplay modules, no crafting logic here (the Systems inventory module
// owns that; this file only displays state and emits 'craftRequest').
//
// Exports (CONTRACTS.md section 2):
//   init(ctx)    ctx = { scene, camera, renderer, state, bus, assets, clock }
//   update(dt, ctx)
//   dispose()

// ---------------------------------------------------------------------------
// Recipes shown in the crafting menu. FALLBACK ONLY: the panel renders from
// the Inventory 'recipes' snapshot whenever it has arrived (CONTRACTS §4,
// iteration 3). Costs MUST match the inventory module's RECIPES
// (src/systems/inventory.js) exactly — the panel used to show different
// costs (axe 3+2 vs the real 2+1) and a Pickaxe the inventory has no
// recipe for, so every click failed. This static list is used ONLY if the
// snapshot never arrives. Never implement crafting here; the button emits
// 'craftRequest' and Inventory owns it.
// ---------------------------------------------------------------------------
const FALLBACK_RECIPES = [
  { item: 'axe',        label: 'Axe',         cost: { wood: 2, stone: 1 } },
  { item: 'bow',        label: 'Bow',         cost: { wood: 3, fiber: 1 } },
  { item: 'campfire',   label: 'Campfire',    cost: { stone: 5, wood: 3 } },
  { item: 'shelter',    label: 'Shelter',     cost: { wood: 10, fiber: 5 } },
  { item: 'torch',      label: 'Torch',       cost: { wood: 1, fiber: 1 } },
  { item: 'bandage',    label: 'Bandage',     cost: { fiber: 1 } },
  { item: 'cookedMeat', label: 'Cooked Meat', cost: { meat: 1 } },
  { item: 'signalFire', label: 'Signal Fire', cost: { wood: 5 } },
];

// Build menu (ITERATION3 §4): placeable structures, not just flags. Costs
// come from the recipes snapshot when present; the item keys are what
// 'craftRequest' carries, and Inventory owns the placement logic. NOTE:
// 'snare' / 'spikeTrap' have no recipe in phase-0 inventory.js — their
// costs appear only once the Inventory snapshot includes them (Systems
// builder); until then the row shows the cost as unknown and the click
// still goes to Inventory, which decides (craftFailed toast if no recipe).
const PLACEABLES = [
  { item: 'shelter',   label: 'Shelter' },
  { item: 'snare',     label: 'Snare' },
  { item: 'spikeTrap', label: 'Spike Trap' },
  { item: 'campfire',  label: 'Campfire' },
];

const WEATHER_LABELS = { clear: 'Clear', overcast: 'Overcast', rain: 'Rain', storm: 'Storm' };

// Shelter tiers (ITERATION4 §10; flag added by Rocky in gameState.js,
// default 0 — older saves may not have it, so read it defensively).
// 0 = none, 1 = lean-to, 2 = cabin.
const SHELTER_TIER_LABELS = { 0: 'none', 1: 'Lean-to', 2: 'Cabin' };
const SHELTER_TIER_SLEEP_BENEFIT = {
  1: 'less hunger/thirst loss',
  2: 'much less hunger/thirst loss, sheltered from rain',
};

function getShelterTier(state) {
  const n = state && state.flags ? Number(state.flags.shelterTier) : NaN;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}
function shelterTierLabel(tier) {
  if (Object.prototype.hasOwnProperty.call(SHELTER_TIER_LABELS, tier)) return SHELTER_TIER_LABELS[tier];
  return `Tier ${tier}`;
}

const INVENTORY_LABELS = [
  ['wood', 'Wood'],
  ['stone', 'Stone'],
  ['fiber', 'Fiber'],
  ['berries', 'Berries'],
  ['meat', 'Meat'],
  ['cookedMeat', 'Cooked Meat'],
  ['water', 'Water'],
];

// Hotbar: slot 1 is the axe, slots 2-5 are the four countable resources.
const HOTBAR_ITEMS = [
  { key: 'axe', label: 'Axe' },
  { key: 'wood', label: 'Wood' },
  { key: 'stone', label: 'Stone' },
  { key: 'berries', label: 'Berries' },
  { key: 'water', label: 'Water' },
];

const clamp01 = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : n > 100 ? 100 : n;
};
const pad2 = (n) => String(n).padStart(2, '0');
const title = (s) => String(s).replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()).trim();
const costText = (cost) => Object.entries(cost).map(([k, v]) => `${v} ${k}`).join(' + ');
const canAfford = (inv, cost) => Object.entries(cost).every(([k, v]) => (inv[k] || 0) >= v);

// Item keys arrive in more than one spelling ('spikeTrap' vs 'spiketrap');
// compare them normalised so a snapshot entry still matches its build row.
const normKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// ---------------------------------------------------------------------------
// Recipes snapshot (CONTRACTS §4, iteration 3). Inventory emits 'recipes'
// {recipes}; HUD renders the panel from it, never from its own table.
// The snapshot may arrive as an array of {item, label, cost} or as an
// object map in inventory-RECIPES shape {item: {ingredients, description,
// ...}}. Either shape is normalised to [{item, label, cost, description}];
// anything malformed is dropped, never rendered as a lie. Returns null
// when the payload carries no usable recipe at all, so the caller keeps
// the previous snapshot (or the static fallback if none ever arrived).
// ---------------------------------------------------------------------------
function normaliseRecipes(payload) {
  if (!payload) return null;
  const rows = [];
  const pushRow = (item, label, cost, description, placeable) => {
    if (typeof item !== 'string' || !item) return;
    if (!cost || typeof cost !== 'object' || Array.isArray(cost)) return;
    const clean = {};
    let any = false;
    for (const [k, v] of Object.entries(cost)) {
      const n = Number(v);
      if (typeof k === 'string' && k && Number.isFinite(n) && n >= 0) { clean[k] = n; any = true; }
    }
    if (!any) return;
    rows.push({
      item,
      label: (typeof label === 'string' && label) ? label : title(item),
      cost: clean,
      description: (typeof description === 'string') ? description : '',
      // Passed through, never invented: a recipe may carry a 'placeable'
      // flag (snare / spikeTrap, and iteration-4 structures such as a
      // rain collector or drying rack). The grid renders every row the
      // same way; Inventory owns what the flag means.
      placeable: (typeof placeable === 'string' && placeable) ? placeable : null,
    });
  };
  if (Array.isArray(payload)) {
    for (const r of payload) {
      if (!r || typeof r !== 'object') continue;
      // Array entries carry `cost`; accept `ingredients` as the same thing.
      pushRow(r.item, r.label, r.cost || r.ingredients, r.description, r.placeable);
    }
  } else if (typeof payload === 'object') {
    for (const [item, r] of Object.entries(payload)) {
      if (!r || typeof r !== 'object') continue;
      if (r.ingredients && typeof r.ingredients === 'object') {
        pushRow(item, r.label, r.ingredients, r.description, r.placeable);
      } else if (r.cost && typeof r.cost === 'object' && !Array.isArray(r.cost)) {
        // Object-map entry carrying `cost` instead of `ingredients`
        // (a shape the iteration-4 Inventory snapshot may use).
        pushRow(item, r.label, r.cost, r.description, r.placeable);
      } else {
        // Bare cost map: {axe: {wood: 2, stone: 1}}.
        pushRow(item, r.label, r, r.description, r.placeable);
      }
    }
  }
  return rows.length ? rows : null;
}

// Rebuild the crafting grid from the given rows (snapshot, or the static
// fallback when no snapshot has arrived). Buttons emit 'craftRequest';
// Inventory owns the logic.
function buildCraftGrid(rows) {
  if (!craftGrid) return;
  craftGrid.innerHTML = '';
  recipeButtons = [];
  for (const r of rows) {
    const button = document.createElement('button');
    button.type = 'button';
    button.style.cssText = 'background:#e8a33d;color:#111;border:0;padding:10px 8px;border-radius:8px;'
      + 'cursor:pointer;font-size:13px;text-align:left;';
    const name = document.createElement('div');
    name.textContent = r.label;
    name.style.cssText = 'font-weight:700;';
    const costEl = document.createElement('div');
    costEl.textContent = costText(r.cost);
    costEl.style.cssText = 'font-size:11px;opacity:.8;';
    button.appendChild(name);
    button.appendChild(costEl);
    button.addEventListener('click', () => {
      if (ctxRef.bus && typeof ctxRef.bus.emit === 'function') ctxRef.bus.emit('craftRequest', { item: r.item });
    });
    craftGrid.appendChild(button);
    recipeButtons.push({ item: r.item, label: r.label, cost: r.cost, button, costEl });
  }
  if (craftNote) {
    craftNote.textContent = snapshotRecipes
      ? 'Click a recipe to request it. Costs come from the Inventory — the game decides if you have enough.'
      : 'Click a recipe to request it. Costs are shown; the game decides if you have enough. (Recipe list from Inventory not received yet — showing built-in list.)';
  }
}

// Apply a newly arrived 'recipes' snapshot: normalise, store, re-render the
// panel (crafting grid + build-menu costs). A payload with no usable recipe
// is ignored, so a bad emit can never blank the panel.
function applyRecipesSnapshot(payload) {
  const rows = normaliseRecipes(payload);
  if (!rows) return;
  snapshotRecipes = rows;
  buildCraftGrid(rows);
  refreshBuildMenu();
  if (inventoryOpen) refreshInventoryPanel();
}

// ---------------------------------------------------------------------------
// Build menu positions. Read-only: HUD never invents gameState fields.
// It probes, in order: a built-structure positions list if one exists
// (state.world.built / state.builtStructures / state.world.builtStructures,
// entries {type|item, x, z} or {item, pos:{x,z}}), then the phase-0
// campfirePos, then the hasShelter/hasCampfire flags (built, position
// unknown). Returns a display string, or null when not built.
// ---------------------------------------------------------------------------
function findBuiltPosition(state, item) {
  if (!state) return null;
  const want = normKey(item);
  const lists = [];
  if (state.world) {
    if (Array.isArray(state.world.built)) lists.push(state.world.built);
    if (Array.isArray(state.world.builtStructures)) lists.push(state.world.builtStructures);
  }
  if (Array.isArray(state.builtStructures)) lists.push(state.builtStructures);
  for (const list of lists) {
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const kind = normKey(entry.type || entry.item || entry.name);
      if (kind !== want) continue;
      const p = entry.pos || entry.position || entry;
      if (p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.z))) {
        return `(${Math.round(Number(p.x))}, ${Math.round(Number(p.z))})`;
      }
      return 'Built';
    }
  }
  // Phase-0 campfire position (gameState.js: world.campfirePos).
  if (want === 'campfire' && state.world && state.world.campfirePos) {
    const p = state.world.campfirePos;
    if (Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.z))) {
      return `(${Math.round(Number(p.x))}, ${Math.round(Number(p.z))})`;
    }
    return 'Built';
  }
  // Flags only say built / not built, never where.
  if (state.flags) {
    if (want === 'shelter' && state.flags.hasShelter) return 'Built';
    if (want === 'campfire' && state.flags.hasCampfire) return 'Built';
  }
  return null;
}

// Refresh the build-menu rows: cost from the snapshot when it covers the
// item (otherwise 'cost unknown'), position from state (read-only probe).
function refreshBuildMenu() {
  const state = ctxRef && ctxRef.state;
  for (const row of buildMenuRows) {
    const snap = snapshotRecipes && snapshotRecipes.find((r) => normKey(r.item) === normKey(row.item));
    if (row.costEl) {
      row.costEl.textContent = snap ? costText(snap.cost) : 'cost unknown';
    }
    if (row.posEl) {
      const pos = findBuiltPosition(state, row.item);
      row.posEl.textContent = pos ? `at ${pos}` : 'Not built';
    }
    if (row.button) {
      const afford = snap && state && state.inventory ? canAfford(state.inventory, snap.cost) : true;
      row.button.style.opacity = afford ? '1' : '0.55';
      row.button.title = snap
        ? (afford ? `Place ${row.label}` : `Need: ${costText(snap.cost)}`)
        : `Place ${row.label} (cost from Inventory not received yet)`;
    }
  }
  // Shelter tier display (iteration 4 §10): current tier in the build
  // menu area, read defensively (older saves have no shelterTier flag).
  if (shelterTierEl) {
    shelterTierEl.textContent = `Shelter: ${shelterTierLabel(getShelterTier(state))}`;
  }
  // Sleep button: only usable once a shelter is built (Survival enforces
  // the same rule; the button just reflects it). The title names the
  // tier benefit when a tier exists.
  if (sleepBtn) {
    const hasShelter = !!(state && state.flags && state.flags.hasShelter);
    const tier = getShelterTier(state);
    sleepBtn.disabled = !hasShelter;
    sleepBtn.style.opacity = hasShelter ? '1' : '0.55';
    if (!hasShelter) {
      sleepBtn.title = 'Build a shelter first';
    } else if (tier >= 1) {
      const benefit = SHELTER_TIER_SLEEP_BENEFIT[tier] || 'less hunger/thirst loss';
      sleepBtn.title = `Sleep until dawn — ${shelterTierLabel(tier).toLowerCase()}: ${benefit}`;
    } else {
      sleepBtn.title = 'Sleep until dawn';
    }
  }
}

// Forecast parsing (iteration 4 §1, confirmed by CONTRACTS §3/§4 in
// iteration 5): read ONLY supplied values, from either a 'weather' event
// payload or the state object. Confirmed shapes:
//   'weather' payload: { weather, next, minutesUntilChange }
//   state.world: { weatherNext, minutesUntilChange }
// The extra spellings below are defensive aliases for the same data.
// Returns { next: string|null, minutes: number|null }, or null when the
// source carries no forecast data at all.
function parseForecast(source) {
  if (!source || typeof source !== 'object') return null;
  let next = null;
  let minutes = null;
  const pickNext = (v) => (typeof v === 'string' && v ? v : null);
  next = pickNext(source.next) || pickNext(source.nextWeather) || pickNext(source.weatherNext);
  if (!next && source.forecast !== undefined && source.forecast !== null) {
    if (typeof source.forecast === 'string') {
      next = pickNext(source.forecast);
    } else if (typeof source.forecast === 'object') {
      const inner = parseForecast(source.forecast);
      if (inner) { next = inner.next; minutes = inner.minutes; }
    }
  }
  for (const key of ['minutesUntilChange', 'minutesToChange', 'minutesUntilNext', 'weatherMinutesUntilChange', 'changeInMinutes', 'minutes']) {
    const n = Number(source[key]);
    if (Number.isFinite(n) && n >= 0) { minutes = Math.round(n); break; }
  }
  // The gameState default is weatherNext: null + minutesUntilChange: 0
  // (CONTRACTS §3) — a zero minutes value with no next weather is that
  // default, not a forecast. It must not render as "changing in ~0 min",
  // and it must not overwrite an event-supplied hint when update()
  // re-polls state. A minutes value of 0 WITH a next weather is real
  // (a transition is imminent), so only the no-next + zero case is null.
  if (!next && (minutes === null || minutes === 0)) return null;
  return { next, minutes };
}

function forecastSig(fc) {
  if (!fc) return '';
  return `${fc.next || ''}|${fc.minutes === null || fc.minutes === undefined ? '' : fc.minutes}`;
}

function refreshWeatherText() {
  if (!weatherEl) return;
  const label = currentWeather ? (WEATHER_LABELS[currentWeather] || title(currentWeather)) : 'Clear';
  let text = `Weather: ${label}`;
  // Forecast hint, only from supplied values (see parseForecast): if the
  // Weather module exposes no forecast, this stays current-weather only —
  // no placeholder text, no invented values.
  if (currentForecast) {
    const nextLabel = currentForecast.next
      ? (WEATHER_LABELS[currentForecast.next] || title(currentForecast.next))
      : null;
    const mins = currentForecast.minutes;
    if (nextLabel && mins !== null && mins !== undefined) {
      text += currentForecast.next === 'clear'
        ? ` — clearing in ~${mins} min`
        : ` — ${nextLabel} in ~${mins} min`;
    } else if (nextLabel) {
      text += ` — next: ${nextLabel}`;
    } else if (mins !== null && mins !== undefined) {
      text += ` — changing in ~${mins} min`;
    }
  }
  weatherEl.textContent = text;
}

function setWeather(next, forecastSource) {
  if (typeof next !== 'string' || !next) return;
  currentWeather = next;
  // A supplied forecast source (a 'weather' event payload, or the state
  // object) replaces the forecast; no source means keep the last one.
  // A source with no forecast fields clears it, so a stale hint can
  // never outlive the data it came from.
  if (forecastSource !== undefined) {
    currentForecast = parseForecast(forecastSource);
    last.forecast = forecastSig(currentForecast);
  }
  refreshWeatherText();
  last.weather = next;
}

// ---------------------------------------------------------------------------
// Wolf rally warning (ITERATION4 §10). The rally trigger is owned by
// Combat (Systems stream, parallel) and no rally event exists yet —
// Combat today emits 'combat' {event:'swing'|'shoot'|'miss'|'hurt'} and
// 'playerHurt' only. So listen defensively for BOTH candidate forms, and
// fall back to state.world.wolvesActive in update(). Nothing here invents
// a bus event; these are listeners only.
// ---------------------------------------------------------------------------
function showRallyWarning(source, withToast) {
  if (rallyWarningShown) return;
  rallyWarningShown = true;
  rallyWarningSource = source || 'event';
  if (rallyEl) rallyEl.style.display = 'block';
  if (withToast) showToast('The wolves are rallying…');
}

function clearRallyWarning() {
  if (!rallyWarningShown) return;
  rallyWarningShown = false;
  rallyWarningSource = null;
  if (rallyEl) rallyEl.style.display = 'none';
}

// ---------------------------------------------------------------------------
// Module state (all of it is torn down in dispose()).
// ---------------------------------------------------------------------------
let ctxRef = null;
let els = null;            // cached pre-existing HUD elements from index.html
let hotbarSlots = [];      // cached #hotbar child divs
let unsubs = [];           // bus unsubscribe functions
let toastTimer = null;
let paused = false;
let inventoryOpen = false;
let ended = null;          // 'dead' | 'rescued' | null
let hadPointerLock = false;
let compassAccum = 0;

// Created DOM nodes (removed in dispose(); pre-existing index.html ids are
// never removed).
let fpsEl = null;
let weatherEl = null;
let rallyEl = null;      // persistent wolf-rally warning line (iteration 4 §10)
let shelterTierEl = null; // "Shelter: Lean-to / Cabin / none" line in the build menu (iteration 4 §10)
let compassCanvas = null;
let compassCtx2d = null;
let inventoryPanel = null;
let inventoryListEl = null;
let craftGrid = null;
let craftNote = null;
let recipeButtons = [];    // [{ item, button, costEl }]
let buildMenuRows = [];    // [{ item, costEl, posEl, button }]
let sleepBtn = null;       // Sleep button (iteration 3): emits 'sleepRequest'
let snapshotRecipes = null; // normalised [{item,label,cost,description}] from bus 'recipes'; null until it arrives
let currentWeather = null;  // last weather string shown
let currentForecast = null; // {next, minutes} from parseForecast(), or null when no forecast data exists
let rallyWarningShown = false; // wolf rally warning currently displayed
let rallyWarningSource = null; // 'event' | 'fallback' — how the warning was raised
let lastWolvesActive = false;  // previous state.world.wolvesActive, for edge detection
let lastDay = null;            // previous state.time.day, for dawn detection
let pauseOverlay = null;
let deathOverlay = null;
let winOverlay = null;

// Last-written values, so update() only touches the DOM when something changed.
let last = {
  health: -1, hunger: -1, thirst: -1, stamina: -1,
  clock: '', hotbar: '', inventorySig: '', compass: -1, weather: '', forecast: '', shelterTier: -1,
};

// Minimal Vector3-shaped target for camera.getWorldDirection() (it only needs
// .set() and .negate()); falls back to camera.rotation.y if that throws.
const dirTarget = {
  x: 0, y: 0, z: -1,
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; },
  negate() { this.x = -this.x; this.y = -this.y; this.z = -this.z; return this; },
};

function el(id) { return document.getElementById(id); }

function makeOverlay(titleText, bodyText, hintText) {
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;display:none;align-items:center;justify-content:center;'
    + 'background:rgba(5,15,20,.85);z-index:20;text-align:center;color:#e8f0e8;'
    + 'font-family:system-ui,sans-serif;pointer-events:auto;';
  const card = document.createElement('div');
  card.style.cssText = 'max-width:560px;padding:32px;';
  const h = document.createElement('h1');
  h.textContent = titleText;
  h.style.cssText = 'font-size:42px;margin:0 0 8px;letter-spacing:2px;';
  const p = document.createElement('p');
  p.textContent = bodyText;
  const hint = document.createElement('p');
  hint.textContent = hintText;
  hint.style.cssText = 'font-size:13px;opacity:.8;';
  card.appendChild(h);
  card.appendChild(p);
  card.appendChild(hint);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
  return { overlay, card };
}

function showToast(text) {
  if (!els || !els.toast || !text) return;
  els.toast.textContent = text;
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastTimer = null;
    if (els && els.toast) els.toast.textContent = '';
  }, 3000);
}

function setPaused(next, ctx) {
  if (ended) return; // death / win screens own the end state; don't fight them
  const wasPaused = paused;
  paused = next;
  const state = (ctx && ctx.state) || (ctxRef && ctxRef.state);
  if (state) {
    // Single pause flag (ITERATION2 §1): main.js enforces it by passing
    // dt = 0 to every module. gameState.js owns the default (false);
    // init() creates the field if this state object predates it.
    state.paused = next;
    if (state.time) state.time.timeScale = next ? 0 : 1;
  }
  if (pauseOverlay) pauseOverlay.style.display = next ? 'flex' : 'none';
  if (wasPaused !== next) {
    const bus = (ctx && ctx.bus) || (ctxRef && ctxRef.bus);
    if (bus && typeof bus.emit === 'function') bus.emit(next ? 'pause' : 'resume');
  }
  if (!next && ctxRef && ctxRef.renderer && ctxRef.renderer.domElement) {
    // Re-acquire the mouse on resume; Esc exiting pointer lock is expected.
    try { ctxRef.renderer.domElement.requestPointerLock(); } catch (e) { /* ignore */ }
  }
}

function togglePause(ctx) { setPaused(!paused, ctx); }

function setInventoryOpen(next) {
  inventoryOpen = next;
  if (inventoryPanel) inventoryPanel.style.display = next ? 'block' : 'none';
  if (next) refreshInventoryPanel(); // show fresh counts immediately
}

function refreshInventoryPanel() {
  const state = ctxRef && ctxRef.state;
  if (!inventoryPanel || !state) return;
  // Signature covers inventory, flags, and built-structure positions, so
  // the build menu re-renders when a structure is placed.
  const builtSig = PLACEABLES.map((p) => findBuiltPosition(state, p.item) || '-').join(',');
  const sig = JSON.stringify(state.inventory) + '|' + JSON.stringify(state.flags) + '|' + builtSig;
  if (sig === last.inventorySig) return;
  last.inventorySig = sig;
  if (inventoryListEl) {
    inventoryListEl.innerHTML = INVENTORY_LABELS.map(([key, label]) => {
      const n = (state.inventory && state.inventory[key]) || 0;
      return `<li style="display:flex;justify-content:space-between;padding:2px 0;">`
        + `<span>${label}</span><span>${n}</span></li>`;
    }).join('') + `<li style="display:flex;justify-content:space-between;padding:2px 0;">`
      + `<span>Axe</span><span>${state.flags && state.flags.hasAxe ? 'Owned' : '—'}</span></li>`;
  }
  for (const r of recipeButtons) {
    const afford = canAfford(state.inventory || {}, r.cost);
    r.button.style.opacity = afford ? '1' : '0.55';
    r.button.title = afford ? `Craft ${r.label}` : `Need: ${costText(r.cost)}`;
  }
  refreshBuildMenu();
}

function drawCompass(ctx) {
  if (!compassCanvas || !compassCtx2d || !ctx || !ctx.camera) return;
  const camera = ctx.camera;
  let headingDeg = 0;
  try {
    if (typeof camera.getWorldDirection === 'function') {
      const d = camera.getWorldDirection(dirTarget);
      // North = -Z, East = +X.
      headingDeg = Math.atan2(d.x, -d.z) * 180 / Math.PI;
    } else {
      headingDeg = -camera.rotation.y * 180 / Math.PI;
    }
  } catch (e) {
    headingDeg = -camera.rotation.y * 180 / Math.PI;
  }
  headingDeg = ((headingDeg % 360) + 360) % 360;
  const rounded = Math.round(headingDeg);
  if (rounded === last.compass) return;
  last.compass = rounded;

  const w = compassCanvas.width;
  const h = compassCanvas.height;
  const c = compassCtx2d;
  const cx = w / 2;
  c.clearRect(0, 0, w, h);
  c.fillStyle = 'rgba(0,0,0,0.55)';
  c.beginPath();
  if (typeof c.roundRect === 'function') { c.roundRect(0, 0, w, h, 8); c.fill(); }
  else c.fillRect(0, 0, w, h);
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  // Show roughly +/-60 degrees around the current heading.
  const range = 60;
  const pxPerDeg = (w / 2) / range;
  const wrap = (d) => ((d + 180) % 360 + 360) % 360 - 180;
  for (let deg = 0; deg < 360; deg += 15) {
    const diff = wrap(deg - headingDeg);
    if (Math.abs(diff) > range) continue;
    const x = cx + diff * pxPerDeg;
    const isCardinal = deg % 90 === 0;
    c.strokeStyle = isCardinal ? '#e8a33d' : 'rgba(232,240,232,0.5)';
    c.beginPath();
    c.moveTo(x, isCardinal ? 4 : 10);
    c.lineTo(x, isCardinal ? 12 : 16);
    c.stroke();
    if (isCardinal) {
      c.fillStyle = '#e8f0e8';
      c.font = 'bold 12px system-ui,sans-serif';
      c.fillText(['N', 'E', 'S', 'W'][deg / 90], x, 22);
    }
  }
  // Centre marker.
  c.fillStyle = '#e8a33d';
  c.beginPath();
  c.moveTo(cx - 5, 0);
  c.lineTo(cx + 5, 0);
  c.lineTo(cx, 6);
  c.closePath();
  c.fill();
}

function onKeyDown(e) {
  if (!e) return;
  if (e.key === 'Tab') {
    e.preventDefault(); // keep focus in the game
    setInventoryOpen(!inventoryOpen);
  } else if (e.code === 'Backquote') {
    // Iteration 2 pause key: Backquote (`) is unbound anywhere else in the
    // game and is not reserved by the browser. P stays save; do not move it.
    e.preventDefault();
    togglePause(ctxRef);
  } else if (e.key === 'Escape') {
    // Secondary only: closes the inventory. Escape never toggles pause —
    // the browser reserves it to exit pointer lock, so the keydown may
    // never reach the page while locked; losing the lock auto-pauses
    // instead (onPointerLockChange below).
    if (inventoryOpen) setInventoryOpen(false);
  }
}

function onPointerLockChange() {
  const locked = !!document.pointerLockElement;
  if (locked) { hadPointerLock = true; return; }
  // Esc exits pointer lock in the browser; treat losing a held lock as pause.
  // (hadPointerLock guards against pausing before the lock was ever acquired.)
  if (hadPointerLock && !paused && !ended && !inventoryOpen) setPaused(true, ctxRef);
  hadPointerLock = false;
}

export function init(ctx) {
  // Re-init safe: tear down any previous run first.
  dispose();
  ctxRef = ctx || {};
  const state = ctxRef.state;
  const bus = ctxRef.bus;

  // Iteration 2 pause flag (ITERATION2 §1 / CONTRACTS §3): gameState.js owns
  // the default (false). Initialise it here if this state object predates
  // the field, so setPaused() never writes to an undefined flag. There is
  // exactly one state object; HUD never invents a second one.
  if (state && typeof state.paused === 'undefined') state.paused = false;

  els = {
    healthBar: el('healthBar'),
    hungerBar: el('hungerBar'),
    thirstBar: el('thirstBar'),
    staminaBar: el('staminaBar'),
    clock: el('clock'),
    objective: el('objective'),
    hotbar: el('hotbar'),
    toast: el('toast'),
    menu: el('menu'),
  };
  hotbarSlots = els.hotbar ? Array.from(els.hotbar.children) : [];
  last = { health: -1, hunger: -1, thirst: -1, stamina: -1, clock: '', hotbar: '', inventorySig: '', compass: -1, weather: '', forecast: '', shelterTier: -1 };
  snapshotRecipes = null;
  currentWeather = null;
  currentForecast = null;
  rallyWarningShown = false;
  rallyWarningSource = null;
  lastWolvesActive = !!(state && state.world && state.world.wolvesActive);
  lastDay = (state && state.time && typeof state.time.day === 'number') ? state.time.day : null;
  buildMenuRows = [];
  sleepBtn = null;

  // --- Bus subscriptions (toast + objective + fps) ---
  if (bus && typeof bus.on === 'function') {
    unsubs.push(bus.on('objective', (p) => {
      if (els && els.objective && p && p.text) els.objective.textContent = p.text;
    }));
    unsubs.push(bus.on('gather', (p) => {
      if (p) showToast(`+${p.amount || 1} ${title(p.type || 'item')}`);
    }));
    unsubs.push(bus.on('craft', (p) => {
      if (p && p.item) showToast(`Crafted ${title(p.item)}`);
    }));
    unsubs.push(bus.on('craftFailed', (p) => {
      if (p && p.item) showToast(`Can't craft ${title(p.item)} — ${p.reason || 'failed'}`);
    }));
    unsubs.push(bus.on('damage', (p) => {
      if (p) showToast(`-${p.amount || 0} HP${p.source ? ` — ${p.source}` : ''}`);
    }));
    // 'fps' is emitted by the Performance module if present; show it if it arrives.
    unsubs.push(bus.on('fps', (p) => {
      if (fpsEl && p && typeof p.fps === 'number') {
        fpsEl.textContent = `${Math.round(p.fps)} FPS${p.quality ? ` · ${p.quality}` : ''}`;
      }
    }));
    // Iteration 3: Inventory's recipe snapshot is the single source for
    // panel costs (CONTRACTS §4). Re-renders the crafting grid and the
    // build-menu costs when it arrives.
    unsubs.push(bus.on('recipes', (p) => {
      if (p) applyRecipesSnapshot(p.recipes !== undefined ? p.recipes : p);
    }));
    // Iteration 3: weather indicator, from the Weather module's event.
    // Iteration 4: the payload may also carry a forecast (see
    // parseForecast) — pass the whole payload through; setWeather only
    // uses forecast fields that are actually present.
    unsubs.push(bus.on('weather', (p) => {
      if (p && p.weather) setWeather(p.weather, p);
    }));
    // Iteration 4 §10: wolf rally warning. No rally event exists yet
    // (Combat emits 'combat' swing/shoot/miss/hurt only), so listen for
    // BOTH candidate forms the Systems stream may land, plus the
    // rally-end signals that clear the warning. No event is invented
    // here — these are listeners only.
    // Integration (iteration 4): Animals emits 'packRally' {x, z, count}
    // as the canonical rally event — this is the primary listener now;
    // the 'combat'/'warning' forms below stay as defensive fallbacks.
    unsubs.push(bus.on('packRally', (p) => {
      if (!p || typeof p !== 'object') return;
      showRallyWarning('event', true);
    }));
    unsubs.push(bus.on('combat', (p) => {
      if (!p || typeof p !== 'object') return;
      if (p.event === 'rally') showRallyWarning('event', true);
      else if (p.event === 'rallyEnd') clearRallyWarning();
    }));
    unsubs.push(bus.on('warning', (p) => {
      if (!p || typeof p !== 'object') return;
      const kind = p.type || p.kind || p.event;
      if (kind === 'rally' || kind === 'wolves') showRallyWarning('event', true);
      else if (kind === 'rallyEnd') clearRallyWarning();
    }));
    // Dawn clears the rally warning: the 'time' event carries {day, hour}.
    unsubs.push(bus.on('time', (p) => {
      if (!p || typeof p.day !== 'number') return;
      if (lastDay !== null && p.day !== lastDay) clearRallyWarning();
      lastDay = p.day;
    }));
  }

  // --- FPS readout (small, top-right; only written when an 'fps' event arrives) ---
  fpsEl = document.createElement('div');
  fpsEl.style.cssText = 'position:absolute;top:14px;right:14px;background:rgba(0,0,0,.55);'
    + 'padding:4px 8px;border-radius:6px;font-size:11px;color:#e8f0e8;pointer-events:none;';
  fpsEl.textContent = '';
  (el('hud') || document.body).appendChild(fpsEl);

  // --- Weather indicator (iteration 3; top-left). Also updated from
  // state.world.weather in update(), so it is right even if the 'weather'
  // bus event never fires.
  weatherEl = document.createElement('div');
  weatherEl.style.cssText = 'position:absolute;top:14px;left:14px;background:rgba(0,0,0,.55);'
    + 'padding:4px 8px;border-radius:6px;font-size:11px;color:#e8f0e8;pointer-events:none;';
  weatherEl.textContent = 'Weather: Clear';
  (el('hud') || document.body).appendChild(weatherEl);
  // Pass the state object too: if the Weather module puts its forecast
  // on state (e.g. state.world.weatherNext) rather than in the event
  // payload, the hint is picked up from here (and re-polled in update()).
  if (state && state.world && state.world.weather) setWeather(state.world.weather, state.world);

  // --- Wolf rally warning line (iteration 4 §10): persistent, near the
  // top under the compass, hidden until a rally is signalled. Cleared on
  // dawn or a rally-end signal (see subscriptions + update()).
  rallyEl = document.createElement('div');
  rallyEl.style.cssText = 'position:absolute;top:88px;left:50%;transform:translateX(-50%);'
    + 'background:rgba(120,20,10,.88);padding:5px 12px;border-radius:6px;font-size:13px;'
    + 'font-weight:700;color:#ffd9d0;pointer-events:none;display:none;white-space:nowrap;';
  rallyEl.textContent = '⚠ Wolves rallying — stay near firelight';
  (el('hud') || document.body).appendChild(rallyEl);

  // --- Compass strip (canvas, top centre under the objective; ~4x/sec) ---
  compassCanvas = document.createElement('canvas');
  compassCanvas.width = 260;
  compassCanvas.height = 30;
  compassCanvas.style.cssText = 'position:absolute;top:52px;left:50%;transform:translateX(-50%);pointer-events:none;';
  (el('hud') || document.body).appendChild(compassCanvas);
  compassCtx2d = compassCanvas.getContext('2d');

  // --- Inventory + crafting panel (Tab; built in JS, index.html untouched) ---
  inventoryPanel = document.createElement('div');
  inventoryPanel.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);'
    + 'width:min(420px,92vw);max-height:80vh;overflow:auto;display:none;'
    + 'background:rgba(5,15,20,.94);border:1px solid rgba(232,163,61,.5);border-radius:12px;'
    + 'padding:18px 20px;z-index:15;color:#e8f0e8;font-family:system-ui,sans-serif;pointer-events:auto;';
  const invTitle = document.createElement('h2');
  invTitle.textContent = 'Inventory — Tab to close';
  invTitle.style.cssText = 'margin:0 0 8px;font-size:18px;letter-spacing:1px;';
  inventoryListEl = document.createElement('ul');
  inventoryListEl.style.cssText = 'list-style:none;margin:0 0 14px;padding:0;font-size:14px;';
  const craftTitle = document.createElement('h3');
  craftTitle.textContent = 'Crafting';
  craftTitle.style.cssText = 'margin:0 0 8px;font-size:15px;color:#e8a33d;';
  craftNote = document.createElement('p');
  craftNote.textContent = 'Click a recipe to request it. Costs are shown; the game decides if you have enough.';
  craftNote.style.cssText = 'margin:0 0 10px;font-size:12px;opacity:.75;';
  craftGrid = document.createElement('div');
  craftGrid.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:8px;';
  // Static list is the fallback only — replaced by the Inventory snapshot
  // the moment 'recipes' arrives (see buildCraftGrid / applyRecipesSnapshot).
  buildCraftGrid(FALLBACK_RECIPES);
  // --- Build menu (iteration 3 §4): shelter, snare, spike trap, campfire
  // as placeable items with positions. Same 'craftRequest' wiring as the
  // crafting grid; Inventory owns placement and the costs.
  const buildTitle = document.createElement('h3');
  buildTitle.textContent = 'Build';
  buildTitle.style.cssText = 'margin:14px 0 8px;font-size:15px;color:#e8a33d;';
  const buildNote = document.createElement('p');
  buildNote.textContent = 'Placeable structures. Click to place at your position — costs and placement are decided by the game.';
  buildNote.style.cssText = 'margin:0 0 10px;font-size:12px;opacity:.75;';
  // Shelter tier line (iteration 4 §10): current tier, updated by
  // refreshBuildMenu() from flags.shelterTier (0 = none, 1 = lean-to,
  // 2 = cabin). New recipes (rain collector, drying rack, fishing rod)
  // arrive via the 'recipes' snapshot and render in the crafting grid
  // above — they are never hard-coded here.
  shelterTierEl = document.createElement('div');
  shelterTierEl.textContent = 'Shelter: none';
  shelterTierEl.style.cssText = 'margin:0 0 10px;font-size:13px;font-weight:700;color:#e8a33d;';
  const buildGrid = document.createElement('div');
  buildGrid.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:8px;';
  buildMenuRows = PLACEABLES.map((p) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.style.cssText = 'background:#3d6e8a;color:#e8f0e8;border:0;padding:10px 8px;border-radius:8px;'
      + 'cursor:pointer;font-size:13px;text-align:left;';
    const name = document.createElement('div');
    name.textContent = p.label;
    name.style.cssText = 'font-weight:700;';
    const costEl = document.createElement('div');
    costEl.textContent = 'cost unknown';
    costEl.style.cssText = 'font-size:11px;opacity:.8;';
    const posEl = document.createElement('div');
    posEl.textContent = 'Not built';
    posEl.style.cssText = 'font-size:11px;opacity:.8;';
    button.appendChild(name);
    button.appendChild(costEl);
    button.appendChild(posEl);
    button.addEventListener('click', () => {
      if (ctxRef.bus && typeof ctxRef.bus.emit === 'function') ctxRef.bus.emit('craftRequest', { item: p.item });
    });
    buildGrid.appendChild(button);
    return { item: p.item, label: p.label, costEl, posEl, button };
  });
  inventoryPanel.appendChild(invTitle);
  inventoryPanel.appendChild(inventoryListEl);
  inventoryPanel.appendChild(craftTitle);
  inventoryPanel.appendChild(craftNote);
  inventoryPanel.appendChild(craftGrid);
  // --- Sleep button (iteration 3 §4): shelter + sleep skips the night.
  // Emits 'sleepRequest'; Survival owns the rule (night-only, needs
  // shelter, hunger/thirst cost) and answers with 'sleep'. Disabled
  // until a shelter exists so it never promises what it can't do.
  sleepBtn = document.createElement('button');
  sleepBtn.type = 'button';
  sleepBtn.textContent = 'Sleep until dawn';
  sleepBtn.style.cssText = 'background:#3d6e8a;color:#e8f0e8;border:0;padding:10px 8px;border-radius:8px;'
    + 'cursor:pointer;font-size:13px;width:100%;margin-top:10px;';
  sleepBtn.addEventListener('click', () => {
    if (ctxRef.bus && typeof ctxRef.bus.emit === 'function') ctxRef.bus.emit('sleepRequest', {});
  });
  inventoryPanel.appendChild(buildTitle);
  inventoryPanel.appendChild(buildNote);
  inventoryPanel.appendChild(shelterTierEl);
  inventoryPanel.appendChild(buildGrid);
  inventoryPanel.appendChild(sleepBtn);
  document.body.appendChild(inventoryPanel);
  refreshBuildMenu();

  // --- Pause overlay (Backquote) ---
  const pause = makeOverlay('PAUSED', 'Take a breath. The island will wait.', 'Press ` to resume · Tab for inventory');
  pauseOverlay = pause.overlay;
  const resumeBtn = document.createElement('button');
  resumeBtn.textContent = 'Resume';
  resumeBtn.style.cssText = 'background:#e8a33d;color:#111;border:0;padding:12px 28px;font-size:16px;border-radius:8px;cursor:pointer;margin-top:16px;';
  resumeBtn.addEventListener('click', () => setPaused(false, ctxRef));
  pause.card.appendChild(resumeBtn);

  // --- Death overlay ---
  const death = makeOverlay(
    'YOU DID NOT SURVIVE',
    'The island claims another. Your health reached zero.',
    'Refresh the page to try again.'
  );
  deathOverlay = death.overlay;

  // --- Win overlay ---
  const win = makeOverlay(
    'RESCUED!',
    'The signal fire was seen. At dawn on Day 3, rescue arrives — you made it off the island.',
    'Refresh the page to play again.'
  );
  winOverlay = win.overlay;

  // --- Keyboard + pointer-lock listeners ---
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('pointerlockchange', onPointerLockChange);

  // Paint the first frame immediately so nothing shows stale defaults.
  if (state) update(0, ctxRef);
}

export function update(dt, ctx) {
  const c = ctx || ctxRef;
  if (!c || !c.state) return;
  const state = c.state;

  // --- Vital bars: write the DOM only when the rounded value changed ---
  const bars = [
    ['healthBar', state.player.health],
    ['hungerBar', state.player.hunger],
    ['thirstBar', state.player.thirst],
    ['staminaBar', state.player.stamina],
  ];
  for (const [id, value] of bars) {
    const v = Math.round(clamp01(value));
    const key = id.replace('Bar', '');
    if (last[key] !== v) {
      last[key] = v;
      if (els && els[id]) els[id].style.width = `${v}%`;
    }
  }

  // --- Clock: `Day ${day} — ${HH:MM}` ---
  const clockText = `Day ${state.time.day} — ${pad2(state.time.hour)}:${pad2(state.time.minute)}`;
  if (last.clock !== clockText) {
    last.clock = clockText;
    if (els && els.clock) els.clock.textContent = clockText;
  }

  // --- Weather indicator: from state.world.weather, so it stays right
  // even if the 'weather' bus event never fires (e.g. state restored
  // from a save). setWeather() is a no-op for a missing/unchanged value.
  if (state.world && state.world.weather && state.world.weather !== last.weather) {
    setWeather(state.world.weather);
  }
  // --- Weather forecast hint (iteration 4 §1): re-poll state in case
  // the Weather module exposes its forecast on state rather than in the
  // 'weather' event payload. Only re-renders when the forecast actually
  // changed; with no forecast data the indicator stays current-only.
  if (state.world) {
    const fc = parseForecast(state.world);
    // Only a state object that actually carries forecast fields may
    // replace the forecast: a null parse means "no data here", not
    // "no forecast" — an event-supplied forecast must not be wiped by
    // a state object that simply never had the fields.
    if (fc) {
      const sig = forecastSig(fc);
      if (sig !== last.forecast) {
        last.forecast = sig;
        currentForecast = fc;
        refreshWeatherText();
      }
    }
  }

  // --- Dawn clears the rally warning (day change in state, in case the
  // 'time' bus event never fires). Checked BEFORE the wolvesActive
  // fallback below, so a stale day value can never clear a warning
  // raised in the same tick.
  if (state.time && typeof state.time.day === 'number') {
    if (lastDay !== null && state.time.day !== lastDay) clearRallyWarning();
    lastDay = state.time.day;
  }

  // --- Wolf rally warning, state fallback (iteration 4 §10): if
  // wolvesActive flips true and no warning is shown, show it. A warning
  // raised this way clears when wolvesActive flips false (dawn); one
  // raised by a rally event clears only on a rally-end signal or a day
  // change, so an event-driven warning is never cut short by this poll.
  if (state.world) {
    const wolves = state.world.wolvesActive === true;
    if (wolves && !rallyWarningShown) showRallyWarning('fallback', true);
    else if (!wolves && rallyWarningShown && rallyWarningSource === 'fallback') clearRallyWarning();
    lastWolvesActive = wolves;
  }

  // --- Shelter tier: refresh the build menu (tier line + Sleep title)
  // when the tier changes, even while the inventory panel is closed.
  const tier = getShelterTier(state);
  if (tier !== last.shelterTier) {
    last.shelterTier = tier;
    refreshBuildMenu();
  }

  // --- Hotbar: slot 1 Axe (if owned), slots 2-5 resource counts ---
  const hotbarText = HOTBAR_ITEMS.map((slot, i) => {
    if (slot.key === 'axe') return `${i + 1}|${state.flags && state.flags.hasAxe ? 'Axe' : '—'}`;
    const n = (state.inventory && state.inventory[slot.key]) || 0;
    return `${i + 1}|${slot.label} ${n}`;
  }).join(';');
  if (last.hotbar !== hotbarText) {
    last.hotbar = hotbarText;
    HOTBAR_ITEMS.forEach((slot, i) => {
      const slotEl = hotbarSlots[i];
      if (!slotEl) return;
      if (slot.key === 'axe') {
        slotEl.innerHTML = `${i + 1}<br>${state.flags && state.flags.hasAxe ? 'Axe' : '—'}`;
      } else {
        const n = (state.inventory && state.inventory[slot.key]) || 0;
        slotEl.innerHTML = `${i + 1}<br>${slot.label} ${n}`;
      }
    });
  }

  // --- Inventory panel counts (only while open, only on change) ---
  if (inventoryOpen) refreshInventoryPanel();

  // --- Compass: ~4x/sec, not every frame ---
  compassAccum += dt || 0;
  if (compassAccum >= 0.25) {
    compassAccum = 0;
    drawCompass(c);
  }

  // --- End states (shown once; they own the screen from here on) ---
  const dead = !state.player.alive || state.player.health <= 0;
  if (dead && ended !== 'dead') {
    ended = 'dead';
    if (state.time) state.time.timeScale = 0;
    if (deathOverlay) deathOverlay.style.display = 'flex';
    if (inventoryOpen) setInventoryOpen(false);
    if (paused) { paused = false; state.paused = false; if (pauseOverlay) pauseOverlay.style.display = 'none'; }
    try { document.exitPointerLock(); } catch (e) { /* ignore */ }
  } else if (!dead && state.flags && state.flags.rescued && ended !== 'rescued') {
    ended = 'rescued';
    if (state.time) state.time.timeScale = 0;
    if (winOverlay) winOverlay.style.display = 'flex';
    if (inventoryOpen) setInventoryOpen(false);
    if (paused) { paused = false; state.paused = false; if (pauseOverlay) pauseOverlay.style.display = 'none'; }
    try { document.exitPointerLock(); } catch (e) { /* ignore */ }
  }
}

export function dispose() {
  for (const unsub of unsubs) { try { unsub(); } catch (e) { /* ignore */ } }
  unsubs = [];
  document.removeEventListener('keydown', onKeyDown);
  document.removeEventListener('pointerlockchange', onPointerLockChange);
  if (toastTimer !== null) { clearTimeout(toastTimer); toastTimer = null; }
  // Remove only nodes this module created — never the pre-existing HUD ids.
  for (const node of [fpsEl, weatherEl, rallyEl, compassCanvas, inventoryPanel, pauseOverlay, deathOverlay, winOverlay]) {
    if (node && node.parentNode) node.parentNode.removeChild(node);
  }
  fpsEl = null;
  weatherEl = null;
  rallyEl = null;
  shelterTierEl = null;
  compassCanvas = null;
  compassCtx2d = null;
  inventoryPanel = null;
  inventoryListEl = null;
  craftGrid = null;
  craftNote = null;
  recipeButtons = [];
  buildMenuRows = [];
  snapshotRecipes = null;
  currentWeather = null;
  currentForecast = null;
  rallyWarningShown = false;
  rallyWarningSource = null;
  lastWolvesActive = false;
  lastDay = null;
  pauseOverlay = null;
  deathOverlay = null;
  winOverlay = null;
  // Un-pause the world if we were the one holding it paused or ended
  // (pause overlay, death, or win screen all set timeScale to 0).
  // Also clears the single pause flag, so a later init / main.js pass
  // never inherits a stale paused=true.
  if ((paused || ended) && ctxRef && ctxRef.state) {
    ctxRef.state.paused = false;
    if (ctxRef.state.time) ctxRef.state.time.timeScale = 1;
  }
  paused = false;
  inventoryOpen = false;
  ended = null;
  hadPointerLock = false;
  compassAccum = 0;
  els = null;
  hotbarSlots = [];
  ctxRef = null;
  last = { health: -1, hunger: -1, thirst: -1, stamina: -1, clock: '', hotbar: '', inventorySig: '', compass: -1, weather: '', forecast: '', shelterTier: -1 };
}
