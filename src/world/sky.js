// Sky / Weather — src/world/sky.js
// Owns: day/night clock, scene background + fog, sun, moon, stars, clouds, rain.
// Does NOT own lights: Lighting (src/world/lighting.js) owns the light rig and
// reads state.time.hour itself. The sun/moon position formula below is the shared
// contract — Lighting must use the same formula so light direction agrees with
// the visible sun. Keep both in sync.
//
// Shared sun-path formula (Lighting uses this too):
//   dayFrac = (hour - 6) / 13            // 0 at dawn (06:00), 1 at dusk (19:00)
//   theta   = PI * dayFrac               // azimuth sweep, east -> west
//   elev    = sin(theta) * 65 degrees    // 0 at the horizon, 65 deg at noon
//   pos = R * ( cos(elev) * cos(theta), sin(elev), 0.5 * cos(elev) * sin(theta) )
// Moon: same formula with nightFrac = ((hour - 19 + 24) % 24) / 11
// (night runs 19:00 -> 06:00, 11 hours).
//
// Ground truth: 1 full day = 10 real minutes (600 s), dawn 06:00, dusk 19:00,
// start Day 1 09:00. Weather is read from state.world.weather ('clear' /
// 'overcast' / 'rain' / 'storm') — this module never invents a second weather
// state. The bus 'weather' {weather} event, when emitted, is a fast-path hint
// (see init); state is re-read every frame and always wins.
// Weather visuals blend toward their target over WEATHER_BLEND_TAU seconds
// so a front rolls in instead of snapping: overcast dims the sun disc/glow
// and greys the clouds, rain adds fog density and the rain Points.
// Scope guard (ITERATION3 §6): visibility/temperature presentation only —
// no flooding, no terrain changes, no lightning. The light rig itself is
// Lighting's (src/world/lighting.js reads hour only, not weather); this
// module dims only what it owns — sun/moon discs, glows, sky, fog, clouds.
//
// Performance: no per-frame allocation in update(). All temp objects, colours
// and vectors are module-level and reused. Geometries/materials are created
// once in init() and disposed in dispose().

import * as THREE from 'three';

// ---------------------------------------------------------------- constants
const DAY_LENGTH_S = 600;                 // 10 real minutes per 24 game hours
const MINUTES_PER_SECOND = 1440 / DAY_LENGTH_S; // 2.4 game-minutes per real second
const DAWN_HOUR = 6;
const DUSK_HOUR = 19;
const DAY_HOURS = DUSK_HOUR - DAWN_HOUR;  // 13
const NIGHT_HOURS = 24 - DAY_HOURS;       // 11
const MAX_ELEV_RAD = (65 * Math.PI) / 180;
const DOME_RADIUS = 900;                  // sun/moon/stars sit just inside far plane (2000)
const STAR_COUNT = 900;
const CLOUD_COUNT = 6;                  // cloud *clusters* (ITERATION4 §3)
const CLOUD_SPRITES_PER_CLUSTER = 3;    // 2-3 sprites per cluster, staggered
const CLOUD_TOTAL_SPRITES = CLOUD_COUNT * CLOUD_SPRITES_PER_CLUSTER; // 18, the cap
const CLOUD_VARIANTS = 3;             // procedural puff textures, shared
const RAIN_MAX = 1500;                    // storm uses all, rain uses RAIN_COUNT
const RAIN_COUNT = 900;
const RAIN_BOX = 120;                     // rain volume, centred on the camera
const RAIN_HEIGHT = 60;
const WEATHER_BLEND_TAU = 4;              // seconds for a weather front to roll in

// Sky keyframes: [hour, hex colour]. Lerped between neighbours.
const SKY_KEYS = [
  [0, 0x070d1f], [5, 0x0a1226], [6, 0xe8906b], [7, 0xf7c98b],
  [9, 0x87b5d6], [12, 0x7fb2e0], [16, 0x8fb8dd], [18, 0xf2a35e],
  [19, 0xc96a4e], [20, 0x1a2340], [22, 0x0a1226], [24, 0x070d1f],
];
const SKY_COLORS = SKY_KEYS.map(([h, hex]) => ({ hour: h, color: new THREE.Color(hex) }));

const WHITE = new THREE.Color(0xffffff);
const CLOUD_WHITE = new THREE.Color(0xffffff);
const CLOUD_GREY = new THREE.Color(0x8a939e);
const CLOUD_NIGHT = new THREE.Color(0x3a4356);
const WEATHER_GREY = new THREE.Color(0x565e68);
const SUN_DISC = new THREE.Color(0xffd76a);
const SUN_DIMMED = new THREE.Color(0xd8dce2); // pale grey disc under cloud

// Weather visual presets — the target applySky blends toward. darken is how
// far the sky lerps to grey; fogNear/fogFar are the daytime values (clear /
// overcast shrink at night, rain/storm are already short-range); sunDim
// scales the sun disc/glow (1 = full sun); rain is 0/1 and rainCount the
// drop count at full strength. The cycle (CONTRACTS §3) is
// clear -> overcast -> rain -> clear; 'storm' is kept for manual use.
const WEATHER_PRESETS = {
  clear: { darken: 0, fogNear: 120, fogFar: 700, cloudOpacity: 0.55, cloudScale: 1.0, sunDim: 1.0, rain: 0, rainCount: 0 },
  overcast: { darken: 0.28, fogNear: 90, fogFar: 450, cloudOpacity: 0.85, cloudScale: 1.3, sunDim: 0.35, rain: 0, rainCount: 0 },
  rain: { darken: 0.45, fogNear: 40, fogFar: 220, cloudOpacity: 0.9, cloudScale: 1.45, sunDim: 0.15, rain: 1, rainCount: RAIN_COUNT },
  storm: { darken: 0.6, fogNear: 25, fogFar: 140, cloudOpacity: 0.95, cloudScale: 1.5, sunDim: 0.08, rain: 1, rainCount: RAIN_MAX },
};

// ------------------------------------------------------------------- state
let scene = null;
let camera = null;
let sun = null;        // Mesh (sphere)
let sunGlow = null;    // Sprite
let moon = null;
let moonGlow = null;
let stars = null;      // THREE.Points
let starMat = null;
let cloudMats = [];   // one SpriteMaterial per cloud sprite (18): per-sprite
  // opacity needs per-sprite materials — a shared material cannot carry
  // the staggered opacities that give a cluster vertical structure.
  // All use fog:false (ITERATION4 §3: fogged white puffs read as grey
  // discs; sun/moon/glow sprites already use fog:false).
let cloudTexs = [];   // procedural puff textures (see makeCloudTexture)
let clouds = [];      // cloud clusters: { speed, cx, sprites: [{ sprite,
  //   baseW, baseH, flip, dx, opacityFactor }] } — sprites in a cluster
  //   share one drift speed and wrap together, so the cluster never splits.
let weatherTarget = 'clear'; // from state.world.weather (bus event is a hint)
let unsubWeather = null;
// Current blended weather visuals — lerped toward WEATHER_PRESETS[weatherTarget].
const curWx = {
  darken: 0, fogNear: 120, fogFar: 700, cloudOpacity: 0.55,
  cloudScale: 1, sunDim: 1, rain: 0, rainCount: 0,
};
let rain = null;       // THREE.Points
let rainGeo = null;
let rainMat = null;
let rainPos = null;    // Float32Array, reused
let rainSpeed = null;  // Float32Array, reused
let rainGroup = null;
let rainRng = null;    // seeded stream for rain respawn (no Math.random())
let lastHour = -1;
let fracMin = 0; // fractional game-minutes carried between frames (see update)
let disposed = false;

// Reused temps — never allocate in update().
const _v = new THREE.Vector3();
const _sky = new THREE.Color();
const _fog = new THREE.Color();
const _c = new THREE.Color();

// Deterministic RNG for layout (seed 1337, same as src/core/seed.js).
// Inlined so this module imports no other gameplay/core module.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 0 at full day, 1 at full night, smooth fades 05:00-07:00 and 18:00-20:00.
function nightFactor(hour) {
  if (hour >= 20 || hour < 5) return 1;
  if (hour >= 5 && hour < 7) return (7 - hour) / 2;
  if (hour >= 18 && hour < 20) return (hour - 18) / 2;
  return 0;
}

function makeGlowTexture(inner, outer) {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const g = canvas.getContext('2d');
  const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, inner);
  grad.addColorStop(0.35, outer);
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// Procedural cloud-puff texture: a cluster of overlapping radial-gradient
// puffs on a transparent canvas, so each sprite reads as a soft cloud with
// opacity falloff at the edges instead of a hard-edged blob. Chosen over a
// generated image texture: no generation round-trip, deterministic (seeded),
// and 3 variants cost one small canvas each. White with alpha — tint comes
// from the SpriteMaterial colour (day/night/weather), never the texture,
// per the CONTRACTS §5 colour rule (one factor carries colour).
function makeCloudTexture(seed) {
  const rng = mulberry32(seed);
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 128;
  const g = canvas.getContext('2d');
  // 6-8 large puffs along the horizontal axis: cores saturate toward
  // opaque white where they overlap, edges fall off to transparent.
  const puffs = 6 + Math.floor(rng() * 3);
  for (let i = 0; i < puffs; i++) {
    const cx = 34 + (188 * i) / (puffs - 1) + (rng() - 0.5) * 26;
    const cy = 62 + (rng() - 0.5) * 30;
    const r = 26 + rng() * 24;
    const a = 0.5 + rng() * 0.3;
    const grad = g.createRadialGradient(cx, cy, 0, cx, cy, r);
    grad.addColorStop(0, `rgba(255,255,255,${a.toFixed(3)})`);
    grad.addColorStop(0.55, `rgba(255,255,255,${(a * 0.55).toFixed(3)})`);
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(cx - r, cy - r, r * 2, r * 2);
  }
  // A few small puffs on top for an irregular silhouette.
  for (let i = 0; i < 4; i++) {
    const cx = 40 + rng() * 176;
    const cy = 34 + rng() * 26;
    const r = 12 + rng() * 12;
    const grad = g.createRadialGradient(cx, cy, 0, cx, cy, r);
    grad.addColorStop(0, 'rgba(255,255,255,0.45)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(cx - r, cy - r, r * 2, r * 2);
  }
  // Vertical gradient (ITERATION4 §3): brighter top, greyer base, so each
  // puff has internal shading instead of reading as a flat white disc.
  // 'source-atop' confines the gradient to pixels the puffs already drew
  // — transparent edges stay transparent. The top stop is near-clear so
  // the bright crown survives; the base stop is a low-alpha cool grey.
  g.globalCompositeOperation = 'source-atop';
  const shade = g.createLinearGradient(0, 0, 0, 128);
  shade.addColorStop(0, 'rgba(255,255,255,0)');
  shade.addColorStop(0.55, 'rgba(214,222,232,0.08)');
  shade.addColorStop(1, 'rgba(150,165,185,0.30)');
  g.fillStyle = shade;
  g.fillRect(0, 0, 256, 128);
  g.globalCompositeOperation = 'source-over';
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// Position _v on the dome arc for a given frac (0..1 across the up-period).
function arcPosition(frac, out) {
  const theta = Math.PI * frac;
  const elev = Math.sin(theta) * MAX_ELEV_RAD;
  const cosEl = Math.cos(elev);
  out.set(
    DOME_RADIUS * cosEl * Math.cos(theta),
    DOME_RADIUS * Math.sin(elev),
    DOME_RADIUS * cosEl * Math.sin(theta) * 0.5,
  );
  return out;
}

// --------------------------------------------------------------------- init
export function init(ctx) {
  scene = ctx.scene;
  camera = ctx.camera;
  disposed = false;

  const rng = mulberry32(1337);
  rainRng = mulberry32(1337 + 99); // separate stream: rain respawn positions

  // Make sure background / fog exist and are ours to drive (main.js sets
  // defaults; reuse the Color objects instead of replacing them).
  if (!(scene.background instanceof THREE.Color)) {
    scene.background = new THREE.Color(0x87b5d6);
  }
  if (!scene.fog) {
    scene.fog = new THREE.Fog(0x9fc3d8, 120, 700);
  }

  // --- Sun: solid disc + soft glow sprite.
  sun = new THREE.Mesh(
    new THREE.SphereGeometry(28, 24, 16),
    new THREE.MeshBasicMaterial({ color: 0xffd76a, fog: false }),
  );
  const sunGlowTex = makeGlowTexture('rgba(255, 214, 106, 1)', 'rgba(255, 170, 60, 0.45)');
  sunGlow = new THREE.Sprite(new THREE.SpriteMaterial({
    map: sunGlowTex, transparent: true, opacity: 0.9, fog: false, depthWrite: false,
  }));
  sunGlow.scale.set(260, 260, 1);
  scene.add(sun);
  scene.add(sunGlow);

  // --- Moon: pale disc + faint glow sprite.
  moon = new THREE.Mesh(
    new THREE.SphereGeometry(20, 24, 16),
    new THREE.MeshBasicMaterial({ color: 0xdfe6f2, fog: false }),
  );
  const moonGlowTex = makeGlowTexture('rgba(223, 230, 242, 0.9)', 'rgba(160, 180, 220, 0.25)');
  moonGlow = new THREE.Sprite(new THREE.SpriteMaterial({
    map: moonGlowTex, transparent: true, opacity: 0.6, fog: false, depthWrite: false,
  }));
  moonGlow.scale.set(140, 140, 1);
  scene.add(moon);
  scene.add(moonGlow);

  // --- Stars: one THREE.Points on the upper dome, faded in at night.
  {
    const pos = new Float32Array(STAR_COUNT * 3);
    for (let i = 0; i < STAR_COUNT; i++) {
      // Uniform-ish points on the upper hemisphere.
      const u = rng();
      const v = rng();
      const theta = 2 * Math.PI * u;
      const z = 0.05 + 0.95 * v; // cos(polar); keep above the horizon
      const r = Math.sqrt(1 - z * z);
      pos[i * 3] = DOME_RADIUS * 0.97 * r * Math.cos(theta);
      pos[i * 3 + 1] = DOME_RADIUS * 0.97 * z;
      pos[i * 3 + 2] = DOME_RADIUS * 0.97 * r * Math.sin(theta);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    starMat = new THREE.PointsMaterial({
      color: 0xcdd8ff, size: 1.8, sizeAttenuation: false,
      transparent: true, opacity: 0, fog: false, depthWrite: false,
    });
    stars = new THREE.Points(geo, starMat);
    stars.frustumCulled = false;
    scene.add(stars);
  }

  // --- Clouds: clusters of soft sprites from the procedural puff textures.
  // ITERATION4 §3: iteration 3 had one flat sprite per cloud, all in one
  // altitude band (130-210 m), with default fog:true — at 300-600 m away
  // the fog washed white puffs to grey discs. Now 6 clusters x 3 sprites
  // = 18 sprites total (the cap), each cluster at its own altitude across
  // 100-260 m, with its 3 sprites staggered in height (±15-30 m), scale
  // (±30%) and opacity, so each cloud has vertical structure and parallax
  // instead of one flat billboard. Every cloud material uses fog:false —
  // the same exception the sun/moon/glow sprites already use — so clouds
  // keep their white/grey tint from the material colour (weather tinting
  // via the CLOUD_GREY lerp in applySky is unchanged).
  {
    for (let v = 0; v < CLOUD_VARIANTS; v++) {
      cloudTexs.push(makeCloudTexture(1337 + v * 101));
    }
    for (let i = 0; i < CLOUD_COUNT; i++) {
      const cx = (rng() - 0.5) * 1200;
      const cz = (rng() - 0.5) * 1200;
      const baseY = 100 + rng() * 160;      // 100-260 m, not one band
      const clusterW = 60 + rng() * 90;     // 60-150 m wide (cluster base)
      const speed = 1.5 + rng() * 2.5;      // shared by the whole cluster
      const cluster = { speed, cx, sprites: [] };
      for (let k = 0; k < CLOUD_SPRITES_PER_CLUSTER; k++) {
        // Stagger: middle sprite on the cluster altitude, outer two
        // 15-30 m above / below it, so the cluster reads as a stack.
        const dy = (k - 1) * (18 + rng() * 12);
        const scaleF = 0.7 + rng() * 0.6;   // ±30% around the cluster size
        const w = clusterW * scaleF;
        const h = w * (0.28 + rng() * 0.14); // flattened, ~0.28-0.42 aspect
        const flip = rng() < 0.5 ? -1 : 1;  // mirror for variety
        const dx = (rng() - 0.5) * 70;      // horizontal spread in cluster
        const opacityFactor = 0.7 + rng() * 0.3; // 0.7-1.0, centre strongest
        const mat = new THREE.SpriteMaterial({
          map: cloudTexs[(i * CLOUD_SPRITES_PER_CLUSTER + k) % CLOUD_VARIANTS],
          transparent: true, opacity: 0.55, fog: false, depthWrite: false,
        });
        cloudMats.push(mat);
        const sprite = new THREE.Sprite(mat);
        sprite.scale.set(flip * w, h, 1);
        sprite.position.set(cx + dx, baseY + dy, cz + (rng() - 0.5) * 40);
        sprite.renderOrder = 1;
        cluster.sprites.push({
          sprite, baseW: w, baseH: h, flip, dx, opacityFactor,
        });
        scene.add(sprite);
      }
      clouds.push(cluster);
    }
  }

  // --- Rain: one THREE.Points cloud, recycled in a box above the camera.
  {
    rainPos = new Float32Array(RAIN_MAX * 3);
    rainSpeed = new Float32Array(RAIN_MAX);
    for (let i = 0; i < RAIN_MAX; i++) {
      rainPos[i * 3] = (rng() - 0.5) * RAIN_BOX;
      rainPos[i * 3 + 1] = rng() * RAIN_HEIGHT;
      rainPos[i * 3 + 2] = (rng() - 0.5) * RAIN_BOX;
      rainSpeed[i] = 45 + rng() * 25;
    }
    rainGeo = new THREE.BufferGeometry();
    rainGeo.setAttribute('position', new THREE.BufferAttribute(rainPos, 3));
    rainMat = new THREE.PointsMaterial({
      color: 0x9fb6cc, size: 0.55, sizeAttenuation: true,
      transparent: true, opacity: 0.6, depthWrite: false,
    });
    rain = new THREE.Points(rainGeo, rainMat);
    rain.frustumCulled = false;
    rain.visible = false;
    rainGroup = new THREE.Group();
    rainGroup.add(rain);
    scene.add(rainGroup);
  }

  lastHour = ctx.state.time.hour;
  fracMin = 0;

  // Weather event (CONTRACTS §4, 'weather' {weather}): a fast-path hint so
  // visuals start rolling in the same frame Systems announces the change.
  // update() re-reads state.world.weather every frame and always wins, so
  // a stale or missing event can never desync the visuals from state.
  if (ctx.bus && ctx.bus.on) {
    unsubWeather = ctx.bus.on('weather', (p) => {
      if (p && WEATHER_PRESETS[p.weather]) weatherTarget = p.weather;
    });
  }

  // Sync the target from state before the first (snapping) applySky, so a
  // loaded save that starts in rain/overcast does not flash clear first.
  weatherTarget = resolveWeather(ctx.state.world && ctx.state.world.weather);

  applySky(ctx.state, 0);
}

// Unknown weather strings fall back to 'clear'; state is the source of truth.
function resolveWeather(w) {
  return WEATHER_PRESETS[w] ? w : 'clear';
}

// ------------------------------------------------------- sky colour / fog
function applySky(state, dt) {
  const hour = state.time.hour + state.time.minute / 60;
  const night = nightFactor(state.time.hour);

  // Sky colour: lerp between the two surrounding keyframes.
  let i = 0;
  while (i < SKY_COLORS.length - 2 && hour >= SKY_COLORS[i + 1].hour) i++;
  const k0 = SKY_COLORS[i];
  const k1 = SKY_COLORS[i + 1];
  const t = Math.min(1, Math.max(0, (hour - k0.hour) / (k1.hour - k0.hour)));
  _sky.copy(k0.color).lerp(k1.color, t);

  // Weather: blend the current visuals toward the target preset so a front
  // rolls in over WEATHER_BLEND_TAU seconds instead of snapping. dt <= 0
  // (the init call) snaps straight to the target.
  const preset = WEATHER_PRESETS[weatherTarget] || WEATHER_PRESETS.clear;
  const k = dt > 0 ? 1 - Math.exp(-dt / WEATHER_BLEND_TAU) : 1;
  curWx.darken += (preset.darken - curWx.darken) * k;
  curWx.cloudOpacity += (preset.cloudOpacity - curWx.cloudOpacity) * k;
  curWx.cloudScale += (preset.cloudScale - curWx.cloudScale) * k;
  curWx.sunDim += (preset.sunDim - curWx.sunDim) * k;
  curWx.rain += (preset.rain - curWx.rain) * k;
  curWx.rainCount += (preset.rainCount - curWx.rainCount) * k;
  // Fog targets: clear/overcast shrink at night like before; rain/storm
  // are already short-range, so the night shrink does not apply to them.
  let fogNearT = preset.fogNear;
  let fogFarT = preset.fogFar;
  if (weatherTarget === 'clear' || weatherTarget === 'overcast') {
    fogNearT = preset.fogNear - 60 * night;
    fogFarT = preset.fogFar - 350 * night;
  }
  curWx.fogNear += (fogNearT - curWx.fogNear) * k;
  curWx.fogFar += (fogFarT - curWx.fogFar) * k;

  if (curWx.darken > 0) _sky.lerp(WEATHER_GREY, curWx.darken);

  if (scene.background instanceof THREE.Color) scene.background.copy(_sky);

  // Fog: slightly lifted version of the sky colour, denser at night / in rain.
  _fog.copy(_sky).lerp(WHITE, 0.15);
  scene.fog.color.copy(_fog);
  scene.fog.near = curWx.fogNear;
  scene.fog.far = curWx.fogFar;

  // Stars fade in at night only.
  starMat.opacity = night * 0.9;
  stars.visible = starMat.opacity > 0.01;

  // Clouds: bright by day, dark at night, greyer and thicker as the
  // weather worsens. Each sprite has its own material (see init), so the
  // shared tint/opacity is multiplied by the sprite's own opacityFactor
  // — the staggered opacities that give a cluster vertical structure.
  // Weather tinting stays in the material colour (CLOUD_GREY lerp by
  // darken); fog:false on the materials means fog never greys them.
  _c.copy(CLOUD_WHITE).lerp(CLOUD_NIGHT, night)
    .lerp(CLOUD_GREY, Math.min(0.85, curWx.darken * 1.4));
  const cloudOpacity = Math.min(0.95, Math.max(0.1, curWx.cloudOpacity - 0.35 * night));
  for (let j = 0; j < clouds.length; j++) {
    for (let s = 0; s < clouds[j].sprites.length; s++) {
      const sp = clouds[j].sprites[s];
      sp.sprite.material.color.copy(_c);
      sp.sprite.material.opacity = cloudOpacity * sp.opacityFactor;
    }
  }

  // Sun / moon on their arcs. Sun 06:00-19:00, moon the opposite 11 hours.
  // Night convention untouched: moon rises east, sets west on the same arc.
  // Overcast/rain dim only what Sky owns — the disc colour and the glow —
  // via curWx.sunDim; the light rig is Lighting's (see header).
  const sunUp = state.time.hour >= DAWN_HOUR && state.time.hour < DUSK_HOUR;
  if (sunUp) {
    const frac = (hour - DAWN_HOUR) / DAY_HOURS;
    arcPosition(frac, _v);
    sun.position.copy(_v);
    sunGlow.position.copy(_v);
    sun.material.color.copy(SUN_DISC).lerp(SUN_DIMMED, 1 - curWx.sunDim);
    // Glow fades as the sun nears the horizon, and under cloud.
    const elev01 = Math.sin(Math.PI * frac);
    sunGlow.material.opacity = (0.35 + 0.55 * elev01) * curWx.sunDim;
    sun.visible = true;
    sunGlow.visible = true;
  } else {
    sun.visible = false;
    sunGlow.visible = false;
  }

  const moonUp = !sunUp;
  if (moonUp) {
    const nightHour = ((hour - DUSK_HOUR + 24) % 24);
    const frac = nightHour / NIGHT_HOURS;
    arcPosition(frac, _v);
    moon.position.copy(_v);
    moonGlow.position.copy(_v);
    // Moon glow dims under cloud too, but never fully (floor 0.35).
    moonGlow.material.opacity = 0.6 * (0.35 + 0.65 * curWx.sunDim);
    moon.visible = true;
    moonGlow.visible = true;
  } else {
    moon.visible = false;
    moonGlow.visible = false;
  }

  // Clouds drift (dt may be 0 on the first applySky call from init) and
  // swell as the weather worsens, covering more sky under cloud. Drift
  // moves the whole cluster by its shared speed and wraps the cluster
  // centre, so a cluster's staggered sprites never split apart at the
  // wrap edge; each sprite keeps its dx offset from the centre.
  if (dt > 0) {
    for (let j = 0; j < clouds.length; j++) {
      const cl = clouds[j];
      cl.cx += cl.speed * dt;
      if (cl.cx > 650) cl.cx = -650;
      for (let s = 0; s < cl.sprites.length; s++) {
        const sp = cl.sprites[s];
        sp.sprite.position.x = cl.cx + sp.dx;
        sp.sprite.scale.set(
          sp.flip * sp.baseW * curWx.cloudScale,
          sp.baseH * curWx.cloudScale, 1,
        );
      }
    }
  }
}

// ------------------------------------------------------------------- update
export function update(dt, ctx) {
  if (!scene || disposed) return;
  const state = ctx.state;
  const t = state.time;

  // Advance the clock: 10 real minutes per 24 game hours, scaled.
  // state.time.minute is an integer, so fractional minutes must be carried
  // in fracMin — adding 0.12 min/frame straight to an integer minute would
  // be floored away every frame and time would never advance.
  const scale = t.timeScale || 0;
  if (scale !== 0 && dt > 0) {
    fracMin += dt * scale * MINUTES_PER_SECOND;
    const whole = Math.floor(fracMin);
    if (whole > 0) {
      fracMin -= whole;
      let total = t.hour * 60 + t.minute + whole;
      while (total >= 1440) {
        total -= 1440;
        t.day += 1;
      }
      t.hour = Math.floor(total / 60);
      t.minute = total % 60;
    }
  }

  // Emit 'time' on the hour (and therefore also on a day rollover).
  if (t.hour !== lastHour) {
    lastHour = t.hour;
    if (ctx.bus) ctx.bus.emit('time', { day: t.day, hour: t.hour });
  }

  // Weather target: state is the source of truth (unknown strings fall
  // back to 'clear'); the bus event only hints, and is overwritten here.
  weatherTarget = resolveWeather(state.world && state.world.weather);

  applySky(state, dt);

  // Rain: blended in/out with the weather — opacity and drop count fade
  // instead of popping — recycled in a box that follows the camera.
  // No allocation; respawn uses the seeded stream, not Math.random().
  const raining = curWx.rain > 0.02;
  rain.visible = raining;
  if (raining) {
    const count = Math.min(RAIN_MAX, Math.round(curWx.rainCount * curWx.rain));
    rainGeo.setDrawRange(0, count);
    rainMat.opacity = 0.6 * curWx.rain;
    rainGroup.position.set(camera.position.x, camera.position.y, camera.position.z);
    const wind = (weatherTarget === 'storm' ? 9 : 3) * curWx.rain;
    const half = RAIN_BOX / 2;
    for (let i = 0; i < count; i++) {
      let y = rainPos[i * 3 + 1] - rainSpeed[i] * dt;
      let x = rainPos[i * 3] + wind * dt;
      if (y < 0) {
        y = RAIN_HEIGHT;
        rainPos[i * 3] = (rainRng() - 0.5) * RAIN_BOX;
        rainPos[i * 3 + 2] = (rainRng() - 0.5) * RAIN_BOX;
      }
      if (x > half) x -= RAIN_BOX;
      rainPos[i * 3] = x;
      rainPos[i * 3 + 1] = y;
    }
    rainGeo.attributes.position.needsUpdate = true;
  }
}

// ------------------------------------------------------------------ dispose
export function dispose() {
  disposed = true;
  if (!scene) return;
  const remove = (obj) => {
    if (!obj) return;
    scene.remove(obj);
    if (obj.geometry) obj.geometry.dispose();
    if (obj.material) {
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (m.map) m.map.dispose();
        m.dispose();
      }
    }
  };
  remove(sun);
  remove(sunGlow);
  remove(moon);
  remove(moonGlow);
  remove(stars);
  // Sprites: each has its own geometry and its own material (18 total).
  for (const cl of clouds) {
    for (const sp of cl.sprites) {
      scene.remove(sp.sprite);
      sp.sprite.geometry.dispose();
    }
  }
  clouds = [];
  for (const m of cloudMats) {
    if (m.map) m.map.dispose();
    m.dispose();
  }
  cloudMats = [];
  cloudTexs = [];
  if (unsubWeather) {
    unsubWeather();
    unsubWeather = null;
  }
  if (rainGroup) {
    scene.remove(rainGroup);
    rainGeo.dispose();
    rainMat.dispose();
  }
  sun = sunGlow = moon = moonGlow = stars = starMat = null;
  rain = rainGeo = rainMat = rainPos = rainSpeed = rainGroup = rainRng = null;
  scene = camera = null;
}
