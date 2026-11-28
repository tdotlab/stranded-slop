import * as THREE from 'three';
import { state } from './core/gameState.js';
import { bus } from './core/eventBus.js';
import { modules, wireCrossModule } from './core/registry.js';
import { initModelLoader } from './core/modelLoader.js';

const app = document.getElementById('app');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.outputColorSpace = THREE.SRGBColorSpace;
app.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x87b5d6);
scene.fog = new THREE.Fog(0x9fc3d8, 120, 700);

const camera = new THREE.PerspectiveCamera(75, innerWidth / innerHeight, 0.1, 2000);
camera.position.set(0, 8, 130);

const ctx = { scene, camera, renderer, state, bus, assets: {}, clock: new THREE.Clock() };
initModelLoader(ctx);
window.__STRANDED__ = { state, bus, scene, THREE, renderer };

let started = false;
document.getElementById('playBtn').addEventListener('click', async () => {
  if (started) return;
  started = true;
  document.getElementById('menu').style.display = 'none';
  document.getElementById('loadStatus').textContent = '';
  try {
    for (const m of modules) { if (m.init) await m.init(ctx); }
    wireCrossModule(); // loose-stone nodes: Vegetation -> Inventory (iteration 3)
    try { const r = renderer.domElement.requestPointerLock?.(); if (r && r.catch) r.catch(() => {}); } catch (e) { /* pointer lock needs a real user gesture; headless auto-click has none */ }
    animate();
  } catch (e) {
    console.error(e);
    document.getElementById('menu').style.display = 'flex';
    document.getElementById('loadStatus').textContent = 'Load error: ' + e.message;
    started = false;
  }
});

function animate() {
  requestAnimationFrame(animate);
  // Iteration 2 pause enforcement (CONTRACTS §3): one flag, one place.
  // When paused, every module gets dt = 0, so no movement, no drains and no
  // timers advance; rendering continues so the held frame stays static.
  // Keep timeScale in sync so the save format does not change shape.
  // getDelta() is called every frame so paused time never accumulates into dt.
  const dt = state.paused ? 0 : Math.min(ctx.clock.getDelta(), 0.05);
  if (state.paused) ctx.clock.getDelta();
  for (const m of modules) { if (m.update) m.update(dt, ctx); }
  renderer.render(scene, camera);
}

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});
