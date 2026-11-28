export function createState() {
  return {
    paused: false,
    time: { day: 1, hour: 9, minute: 0, timeScale: 1 },
    player: { pos: { x: 0, z: 138 }, health: 100, hunger: 100, thirst: 100, stamina: 100, temp: 36.5, alive: true },
    inventory: { wood: 0, stone: 0, fiber: 0, berries: 0, meat: 0, cookedMeat: 0, water: 0, fish: 0, cookedFish: 0, driedMeat: 0 },
    flags: { hasAxe: false, hasBow: false, hasFishingRod: false, hasCampfire: false, hasShelter: false, shelterTier: 0, signalLit: false, rescued: false },
    world: { seed: 1337, weather: 'clear', weatherNext: null, minutesUntilChange: 0, wolvesActive: false, campfirePos: null },
    settings: { quality: 'high', volume: 0.8, sensitivity: 1.0 }
  };
}
export const state = createState();
