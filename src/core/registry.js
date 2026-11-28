// Module registry. Leads add ONE line per module here. No other edits.
// Each entry: { name, init, update, dispose } matching CONTRACTS.md section 2.
import * as terrain from '../world/terrain.js';
import * as vegetation from '../world/vegetation.js';
import * as sky from '../world/sky.js';
import * as structures from '../world/structures.js';
import * as lighting from '../world/lighting.js';
import * as player from '../systems/player.js';
import * as survival from '../systems/survival.js';
import * as inventory from '../systems/inventory.js';
import * as animals from '../systems/animals.js';
import * as combat from '../systems/combat.js';
import * as weather from '../systems/weather.js';
import * as save from '../systems/save.js';
import * as hud from '../ui/hud.js';
import * as audio from '../ui/audio.js';
import * as textures from '../ui/textures.js';
import * as particles from '../ui/particles.js';
import * as performance from '../ui/performance.js';

export const modules = [
  terrain, vegetation, sky, structures, lighting,
  player, survival, inventory, animals, combat, weather, save,
  hud, audio, textures, particles, performance,
];

// Cross-module wiring (Rocky only, called by main.js after every module
// has init'ed). Modules may not import each other, so the registry — the
// one file that holds them all — makes the introductions.
// Iteration 3: Vegetation places the loose-stone nodes (seeded, in init);
// Inventory owns the gather rule and needs their positions via
// setLooseStoneNodes. The copy is safe because nodes are inexhaustible
// for now (gathering never removes one); if removal ever lands, re-wire
// here after the removal.
export function wireCrossModule() {
  if (inventory && typeof inventory.setLooseStoneNodes === 'function'
    && vegetation && Array.isArray(vegetation.stoneNodes)) {
    inventory.setLooseStoneNodes(vegetation.stoneNodes);
  }
}
