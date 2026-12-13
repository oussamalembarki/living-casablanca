import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import './style.css';
import { LANDMARKS, MAX_PIXEL_RATIO, PRESETS, WORLD_HALF, type CameraPreset } from './config';
import { flatPolygonGeometry } from './geo';
import { buildBuildingGeometry, createBuildingMaterial, createZoneRings } from './layers/buildings';
import { createHeroLandmarks, buildCranes } from './layers/landmarks';
import { createLineLayer, linePx } from './layers/lines';
import { buildTrees } from './layers/trees';
import { createOcean } from './layers/ocean';
import { buildWater } from './layers/water';
import { toLocal, toLonLat } from './projection';
import type { GeoCollection } from './types';

const BG = '#070b12';
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// ---------------------------------------------------------------- renderer / scene
const canvas = document.getElementById('scene') as HTMLCanvasElement;
const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: true,
  powerPreference: 'high-performance',
  // No logarithmic depth buffer: it forces gl_FragDepth writes, which disables early-Z for every
  // building fragment. Z-fighting is handled instead by an adaptive near plane (see fitClipPlanes)
  // plus polygon offsets on the ground-level layers.
});
let pixelRatio = Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO);
renderer.setPixelRatio(pixelRatio);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;

const scene = new THREE.Scene();
scene.background = new THREE.Color(BG);
scene.fog = new THREE.Fog(BG, 9_000, 42_000);

const CAM_FOV = 48;
const camera = new THREE.PerspectiveCamera(CAM_FOV, 1, 2, 110_000);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.07;
controls.screenSpacePanning = false;
controls.maxPolarAngle = Math.PI * 0.495;
controls.minDistance = 60;
controls.maxDistance = 38_000;

// ---------------------------------------------------------------- lighting
const SUN_POS = new THREE.Vector3(-6_000, 8_500, 4_500);
const sun = new THREE.DirectionalLight('#ffe9cc', 2.0);
sun.position.copy(SUN_POS);
scene.add(sun);
scene.add(new THREE.HemisphereLight('#b4c8e8', '#1b2231', 0.95));

// ---------------------------------------------------------------- layer groups
const layers = {
  buildings: new THREE.Group(),
  water: new THREE.Group(),
  roads: new THREE.Group(),
  transit: new THREE.Group(),
  trees: new THREE.Group(),
  landmarks: new THREE.Group(),
};
Object.values(layers).forEach((g) => scene.add(g));

const ocean = createOcean(SUN_POS);
layers.water.add(ocean.mesh);

// ---------------------------------------------------------------- UI helpers
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const stepsEl = $('loader-steps');
const steps = new Map<string, HTMLLIElement>();
function step(id: string, text: string) {
  const li = document.createElement('li');
  li.textContent = text;
  stepsEl.appendChild(li);
  steps.set(id, li);
}
const mark = (id: string, cls: 'done' | 'fail') => steps.get(id)?.classList.add(cls);

/** Optional dataset (e.g. parks.geojson): null if it isn't there. */
async function loadOptional(name: string): Promise<GeoCollection | null> {
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}data/${name}.geojson`);
    if (!res.ok) return null;
    return (await res.json()) as GeoCollection;
  } catch {
    return null;
  }
}

async function loadJson(name: string): Promise<GeoCollection> {
  const res = await fetch(`${import.meta.env.BASE_URL}data/${name}.geojson`);
  if (!res.ok) throw new Error(`${name}.geojson: HTTP ${res.status}\n${(await res.text()).slice(0, 300)}`);
  const json = (await res.json()) as GeoCollection;
  mark(`load-${name}`, 'done');
  return json;
}

let heroUpdate: ((t: number) => void) | null = null;
let readyAt = Infinity;

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

// ---------------------------------------------------------------- build
async function init() {
  for (const n of ['water', 'buildings', 'roads', 'transit']) step(`load-${n}`, `Loading ${n}.geojson`);
  step('build', 'Extruding buildings and ground');
  step('extras', 'Raising landmarks, cranes and trees');

  let water: GeoCollection, buildings: GeoCollection, roads: GeoCollection, transit: GeoCollection;
  try {
    [water, buildings, roads, transit] = await Promise.all([
      loadJson('water'),
      loadJson('buildings'),
      loadJson('roads'),
      loadJson('transit'),
    ]);
  } catch (e) {
    for (const [id, li] of steps) if (!li.classList.contains('done') && id.startsWith('load-')) li.classList.add('fail');
    const err = $('loader-error');
    err.hidden = false;
    err.textContent = `${(e as Error).message}\n\nRun fetch_casa_data.py so ../data contains the four .geojson files.`;
    return;
  }
  await nextFrame(); // let the loader repaint before the heavy synchronous work

  // --- water, ground, ocean
  const w = buildWater(water);
  layers.water.add(w.polygons);

  const groundMat = new THREE.MeshStandardMaterial({
    color: '#151c28',
    roughness: 1,
    metalness: 0,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 2,
  });
  if (w.land) {
    for (const ring of w.land.polygons) {
      const geo = flatPolygonGeometry(ring, [], 0);
      if (geo) scene.add(new THREE.Mesh(geo, groundMat));
    }
    console.info('[land]', w.land.note);
  } else {
    const geo = new THREE.PlaneGeometry(WORLD_HALF * 2, WORLD_HALF * 2).rotateX(-Math.PI / 2);
    scene.add(new THREE.Mesh(geo, groundMat));
    console.warn('[land] Could not build a landmass polygon from the coastline; using a full ground plane.');
    if (w.coastLines.length === 0) console.warn('[land] water.geojson has no kind="coastline" features.');
  }

  const coastLayer = createLineLayer(
    {
      type: 'FeatureCollection',
      features: w.coastLines.map((l) => ({ geometry: { type: 'LineString', coordinates: l }, properties: {} })),
    },
    0.07,
    () => 'coast',
    { coast: { color: '#7dd3fc', meters: 3, minPx: 1.3, opacity: 0.85, halo: { meters: 14, minPx: 6, opacity: 0.18 } } },
    true,
  );
  layers.water.add(coastLayer.group);

  // --- buildings
  const t0 = performance.now();
  const { tiles, stats, footprints } = buildBuildingGeometry(buildings);
  const buildingMat = createBuildingMaterial();
  for (const g of tiles) layers.buildings.add(new THREE.Mesh(g, buildingMat));
  layers.buildings.add(createZoneRings());
  console.info(
    `[buildings] ${stats.polygons} polygons in ${stats.tiles} tiles -> ${stats.vertices.toLocaleString()} vertices, ${stats.triangles.toLocaleString()} triangles in ${(performance.now() - t0).toFixed(0)} ms ` +
      `(height_m: ${stats.fromHeight}, levels: ${stats.fromLevels}, default 9 m: ${stats.fromDefault}, skipped: ${stats.skipped}, ` +
      `windowed >18 m: ${stats.windowed}, footprints replaced by hero landmarks: ${stats.cleared})`,
  );

  // --- roads
  const roadLayer = createLineLayer(
    roads,
    0.1,
    (p) => String(p.highway ?? '').replace('_link', '') || null,
    {
      secondary: { color: '#6b7280', meters: 7, minPx: 1.2 },
      primary: { color: '#b8924f', meters: 9, minPx: 1.6, halo: { meters: 26, minPx: 5, opacity: 0.1 } },
      trunk: { color: '#f0a62e', meters: 12, minPx: 2.0, halo: { meters: 32, minPx: 7, opacity: 0.16 } },
      motorway: { color: '#ffbe3d', meters: 14, minPx: 2.4, halo: { meters: 40, minPx: 9, opacity: 0.2 } },
    },
  );
  layers.roads.add(roadLayer.group);

  // --- transit
  const railLayer = createLineLayer(
    transit,
    0.18,
    (p) => (p.railway === 'rail' ? 'rail' : null),
    { rail: { color: '#38bdf8', meters: 4.5, minPx: 1.7, halo: { meters: 16, minPx: 6, opacity: 0.22 } } },
  );
  const tramLayer = createLineLayer(
    transit,
    0.2,
    (p) => (p.railway === 'tram' ? 'tram' : null),
    { tram: { color: '#ff4d4d', meters: 5, minPx: 2.3, halo: { meters: 18, minPx: 8, opacity: 0.28 } } },
  );
  layers.transit.add(railLayer.group, tramLayer.group);

  console.info('[roads]', roadLayer.counts, '[transit]', { rail: railLayer.counts.rail, tram: tramLayer.counts.tram });

  $('meta').textContent =
    `${stats.polygons.toLocaleString()} buildings, ${roads.features.length.toLocaleString()} road segments, ${transit.features.length} rail and tram lines`;
  mark('build', 'done');

  // --- hero landmarks, port cranes, trees
  await nextFrame();
  const heroes = createHeroLandmarks();
  heroUpdate = heroes.update;
  layers.landmarks.add(heroes.group);
  const cranes = buildCranes(water, 12);
  if (cranes.mesh) layers.landmarks.add(cranes.mesh);
  console.info('[cranes]', cranes.info.count, 'placed from', cranes.info.source);
  if (cranes.info.center) {
    // Aim the Port preset at the container-crane row we actually found.
    const [lon, lat] = toLonLat(cranes.info.center[0], cranes.info.center[1]);
    const port = PRESETS.find((p) => p.id === 'port');
    if (port) {
      port.lon = lon;
      port.lat = lat;
    }
  }
  const parks = await loadOptional('parks');
  const t1 = performance.now();
  const trees = buildTrees({
    roads,
    coastLines: w.coastLines,
    footprints,
    waterRings: w.rings,
    land: w.land ? w.land.polygons[0] : null,
    parks,
  });
  layers.trees.add(trees.mesh);
  console.info(
    `[trees] ${trees.placed} instanced in ${(performance.now() - t1).toFixed(0)} ms`,
    trees.breakdown,
    parks ? '' : '(no parks.geojson: no park trees)',
  );
  mark('extras', 'done');

  resize();
  setupHud();
  setupLabels();
  flyTo(PRESETS[0], true);
  $('hud').hidden = false;
  $('loader').classList.add('done');
  readyAt = performance.now();
}

// ---------------------------------------------------------------- camera presets
let tween: { t0: number; dur: number; fromPos: THREE.Vector3; toPos: THREE.Vector3; fromTgt: THREE.Vector3; toTgt: THREE.Vector3 } | null = null;
let activePreset: string | null = null;
const presetButtons = new Map<string, HTMLButtonElement>();

function presetPose(p: CameraPreset) {
  const [x, z] = toLocal(p.lon, p.lat);
  const target = new THREE.Vector3(x, 10, z);
  const b = THREE.MathUtils.degToRad(p.bearing);
  const e = THREE.MathUtils.degToRad(p.pitch);
  const pos = new THREE.Vector3(
    x + p.distance * Math.cos(e) * Math.sin(b),
    10 + p.distance * Math.sin(e),
    z - p.distance * Math.cos(e) * Math.cos(b),
  );
  return { pos, target };
}

function setActive(id: string | null) {
  activePreset = id;
  for (const [pid, btn] of presetButtons) btn.setAttribute('aria-pressed', String(pid === id));
}

function flyTo(p: CameraPreset, instant = false) {
  const { pos, target } = presetPose(p);
  setActive(p.id);
  if (instant || reducedMotion) {
    camera.position.copy(pos);
    controls.target.copy(target);
    tween = null;
    controls.update();
    return;
  }
  tween = {
    t0: performance.now(),
    dur: 1800,
    fromPos: camera.position.clone(),
    toPos: pos,
    fromTgt: controls.target.clone(),
    toTgt: target,
  };
}
controls.addEventListener('start', () => {
  tween = null;
  if (activePreset) setActive(null);
});

function stepTween(now: number) {
  if (!tween) return;
  const k = Math.min((now - tween.t0) / tween.dur, 1);
  const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
  camera.position.lerpVectors(tween.fromPos, tween.toPos, e);
  controls.target.lerpVectors(tween.fromTgt, tween.toTgt, e);
  if (k >= 1) tween = null;
}

// ---------------------------------------------------------------- HUD
function setupHud() {
  const host = $('presets');
  for (const p of PRESETS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = p.label;
    b.setAttribute('aria-pressed', String(p.id === activePreset));
    b.addEventListener('click', () => flyTo(p));
    host.appendChild(b);
    presetButtons.set(p.id, b);
  }
  document.querySelectorAll<HTMLInputElement>('input[data-layer]').forEach((input) => {
    const key = input.dataset.layer as keyof typeof layers;
    input.addEventListener('change', () => {
      layers[key].visible = input.checked;
    });
  });
}

// ---------------------------------------------------------------- landmark labels
const labelEls: { el: HTMLDivElement; pos: THREE.Vector3 }[] = [];
function setupLabels() {
  const host = $('labels');
  for (const l of LANDMARKS) {
    const el = document.createElement('div');
    el.className = 'landmark';
    el.style.setProperty('--c', l.color);
    el.textContent = l.name;
    host.appendChild(el);
    const [x, z] = toLocal(l.lon, l.lat);
    labelEls.push({ el, pos: new THREE.Vector3(x, 60, z) });
  }
}
const tmp = new THREE.Vector3();
function updateLabels() {
  for (const { el, pos } of labelEls) {
    const d = camera.position.distanceTo(pos);
    tmp.copy(pos).project(camera);
    const visible = tmp.z < 1 && Math.abs(tmp.x) < 1.1 && Math.abs(tmp.y) < 1.1 && d < 7_000 && layers.buildings.visible;
    el.style.display = visible ? 'block' : 'none';
    if (visible) {
      const sx = (tmp.x * 0.5 + 0.5) * innerWidth;
      const sy = (-tmp.y * 0.5 + 0.5) * innerHeight;
      el.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) translate(-50%, -140%)`;
    }
  }
}

// ---------------------------------------------------------------- loop
function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  renderer.setPixelRatio(pixelRatio);
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  linePx.value = (2 * Math.tan(THREE.MathUtils.degToRad(CAM_FOV) / 2)) / h;
}
window.addEventListener('resize', resize);

/**
 * Near/far planes follow the camera so a plain 24-bit depth buffer keeps layers only a few
 * centimetres apart separate: close to the ground the near plane is tiny, high above the city
 * it grows to hundreds of metres.
 */
function fitClipPlanes() {
  const d = camera.position.distanceTo(controls.target);
  const near = THREE.MathUtils.clamp(Math.min(d * 0.03, Math.max(camera.position.y, 10) * 0.25), 2, 300);
  if (Math.abs(near - camera.near) / camera.near > 0.04) {
    camera.near = near;
    camera.updateProjectionMatrix();
  }
}

/** Adaptive resolution: step the pixel ratio down when the frame rate sags, back up when there is headroom. */
let slow = 0;
let fast = 0;
function governPixelRatio(fps: number, now: number) {
  if (now - readyAt < 2500) return;
  const cap = Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO);
  if (fps < 42 && pixelRatio > 1) {
    fast = 0;
    if (++slow >= 2) {
      pixelRatio = Math.max(1, pixelRatio - 0.25);
      slow = 0;
      resize();
    }
  } else if (fps >= 58 && pixelRatio < cap) {
    slow = 0;
    if (++fast >= 8) {
      pixelRatio = Math.min(cap, pixelRatio + 0.25);
      fast = 0;
      resize();
    }
  } else {
    slow = fast = 0;
  }
}

let frames = 0;
let lastFps = performance.now();
const fpsEl = $('fps');
const clock = new THREE.Clock();

function frame(now: number) {
  requestAnimationFrame(frame);
  stepTween(now);
  controls.update();
  fitClipPlanes();
  const t = clock.getElapsedTime();
  ocean.update(t * (reducedMotion ? 0.2 : 1));
  heroUpdate?.(t);
  renderer.render(scene, camera);
  updateLabels();
  frames++;
  if (now - lastFps >= 500) {
    const fps = (frames * 1000) / (now - lastFps);
    fpsEl.textContent = `${Math.round(fps)} fps`;
    governPixelRatio(fps, now);
    frames = 0;
    lastFps = now;
  }
}

resize();
camera.position.set(0, 9_000, 9_000);
requestAnimationFrame(frame);
void init();
