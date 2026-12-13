import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { LANDMARKS } from '../config';
import { pointInPolygon, polygonsOf, projectCoords, type Pt } from '../geo';
import { toLocal } from '../projection';
import type { GeoCollection } from '../types';

// ------------------------------------------------------------------ helpers
const lm = (id: string) => {
  const l = LANDMARKS.find((x) => x.id === id)!;
  return toLocal(l.lon, l.lat);
};

/** Grid-pattern facade textures (colour + emissive) for glass towers. One tile = 6 columns x 4 storeys. */
function facadeTextures(opts: { glass: string; frame: string; lit: string; litChance: number; seed: number }) {
  const W = 192;
  const H = 128;
  const colour = document.createElement('canvas');
  colour.width = W;
  colour.height = H;
  const emit = document.createElement('canvas');
  emit.width = W;
  emit.height = H;
  const c = colour.getContext('2d')!;
  const e = emit.getContext('2d')!;
  c.fillStyle = opts.frame;
  c.fillRect(0, 0, W, H);
  e.fillStyle = '#000';
  e.fillRect(0, 0, W, H);
  let s = opts.seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const cw = W / 6;
  const ch = H / 4;
  for (let i = 0; i < 6; i++) {
    for (let j = 0; j < 4; j++) {
      const g = c.createLinearGradient(0, j * ch, 0, (j + 1) * ch);
      g.addColorStop(0, opts.glass);
      g.addColorStop(1, '#0b1a2b');
      c.fillStyle = g;
      c.fillRect(i * cw + 2, j * ch + 3, cw - 4, ch - 8);
      if (rnd() < opts.litChance) {
        e.fillStyle = opts.lit;
        e.fillRect(i * cw + 3, j * ch + 4, cw - 6, ch - 10);
      }
    }
  }
  const mk = (cv: HTMLCanvasElement) => {
    const t = new THREE.CanvasTexture(cv);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 4;
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  };
  return { map: mk(colour), emissiveMap: mk(emit) };
}

function glassMaterial(
  tex: ReturnType<typeof facadeTextures>,
  repeatX: number,
  repeatY: number,
  emissiveIntensity = 1.1,
): THREE.MeshStandardMaterial {
  const map = tex.map.clone();
  const em = tex.emissiveMap.clone();
  for (const t of [map, em]) {
    t.repeat.set(repeatX, repeatY);
    t.needsUpdate = true;
  }
  return new THREE.MeshStandardMaterial({
    map,
    emissive: '#ffffff',
    emissiveMap: em,
    emissiveIntensity,
    roughness: 0.18,
    metalness: 0.55,
  });
}

const TILE_W = 19.2;
const TILE_H = 14.4;

function mat(color: string, o: Partial<THREE.MeshStandardMaterialParameters> = {}) {
  return new THREE.MeshStandardMaterial({ color, roughness: 0.8, metalness: 0.05, ...o });
}

function box(w: number, h: number, d: number, x: number, y: number, z: number, m: THREE.Material) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
  mesh.position.set(x, y + h / 2, z);
  return mesh;
}

/** Square frustum: bottom w x d, top scaled by k (same on both axes). Base at y. */
function frustum(w: number, d: number, h: number, k: number, x: number, y: number, z: number, m: THREE.Material) {
  const g = new THREE.CylinderGeometry(0.7071 * k, 0.7071, h, 4, 1);
  g.rotateY(Math.PI / 4);
  g.scale(w, 1, d);
  const mesh = new THREE.Mesh(g, m);
  mesh.position.set(x, y + h / 2, z);
  return mesh;
}

// ------------------------------------------------------------------ Hassan II Mosque
function minaretTexture(): THREE.CanvasTexture {
  const S = 128;
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const c = cv.getContext('2d')!;
  c.fillStyle = '#e6dcc6';
  c.fillRect(0, 0, S, S);
  // Zellige-style lattice: diamonds with a green core.
  c.strokeStyle = '#2f8f6f';
  c.lineWidth = 3;
  c.beginPath();
  c.moveTo(S / 2, 6);
  c.lineTo(S - 6, S / 2);
  c.lineTo(S / 2, S - 6);
  c.lineTo(6, S / 2);
  c.closePath();
  c.stroke();
  c.fillStyle = '#1f7a5c';
  c.beginPath();
  c.arc(S / 2, S / 2, 9, 0, Math.PI * 2);
  c.fill();
  c.strokeStyle = '#b9ab8a';
  c.lineWidth = 2;
  c.strokeRect(1, 1, S - 2, S - 2);
  const t = new THREE.CanvasTexture(cv);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

function archGeometry(): THREE.BufferGeometry {
  // A wall panel with a horseshoe-ish arched opening, extruded.
  const w = 7;
  const h = 13;
  const shape = new THREE.Shape();
  shape.moveTo(-w / 2, 0);
  shape.lineTo(w / 2, 0);
  shape.lineTo(w / 2, h);
  shape.lineTo(-w / 2, h);
  shape.closePath();
  const iw = 4.6;
  const hole = new THREE.Path();
  hole.moveTo(-iw / 2, 0);
  hole.lineTo(iw / 2, 0);
  hole.lineTo(iw / 2, h - 4.6);
  hole.absarc(0, h - 4.6, iw / 2, 0, Math.PI, false);
  hole.lineTo(-iw / 2, 0);
  shape.holes.push(hole);
  const g = new THREE.ExtrudeGeometry(shape, { depth: 2.4, bevelEnabled: false, curveSegments: 8 });
  g.translate(0, 0, -1.2);
  return g;
}

function buildMosque(beamMat: THREE.ShaderMaterial): { group: THREE.Group; top: THREE.Vector3 } {
  const group = new THREE.Group();
  const [cx, cz] = lm('mosque');
  group.position.set(cx, 0, cz);
  // Local +x runs landward (south-east), local -x towards the Atlantic.
  group.rotation.y = -Math.PI / 4;

  const stone = mat('#e9e2d0');
  const stoneDark = mat('#cfc6ae');
  const roofGreen = mat('#1f8a6a', { roughness: 0.45, metalness: 0.2 });
  const plinth = mat('#b9b09a', { roughness: 0.95 });

  // Platform that carries the complex out over the water.
  group.add(box(330, 2.2, 150, 70, -0.1, 0, plinth));
  // Stepped prayer hall.
  group.add(box(170, 22, 96, 0, 2, 0, stone));
  group.add(box(130, 14, 78, 0, 24, 0, stoneDark));
  group.add(box(94, 10, 56, 0, 38, 0, stone));
  group.add(frustum(86, 50, 16, 0.55, 0, 48, 0, roofGreen)); // green tiled hip roof
  // Roof lanterns on the lower terraces.
  for (const sx of [-48, 48]) group.add(frustum(34, 22, 8, 0.6, sx, 38, 0, roofGreen));
  // Corner pavilions.
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) group.add(box(14, 30, 14, sx * 78, 2, sz * 42, stone));
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) group.add(frustum(15, 15, 6, 0.4, sx * 78, 32, sz * 42, roofGreen));

  // Courtyard colonnade: instanced arches on both long sides and across the far end.
  const archGeo = archGeometry();
  const archMat = mat('#efe8d6');
  const arches: THREE.Matrix4[] = [];
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const sc = new THREE.Vector3(1, 1, 1);
  const spacing = 7.6;
  const x0 = 98;
  const x1 = 250;
  for (const z of [-62, 62]) {
    for (let x = x0; x <= x1; x += spacing) {
      arches.push(m.clone().compose(new THREE.Vector3(x, 0, z), q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2), sc));
    }
  }
  for (let z = -54; z <= 54; z += spacing) {
    arches.push(m.clone().compose(new THREE.Vector3(x1 + 4, 0, z), q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0), sc));
  }
  const archMesh = new THREE.InstancedMesh(archGeo, archMat, arches.length);
  arches.forEach((a, i) => archMesh.setMatrixAt(i, a));
  archMesh.instanceMatrix.needsUpdate = true;
  group.add(archMesh);
  // Colonnade roofs.
  for (const z of [-62, 62]) group.add(box(x1 - x0 + 8, 1.6, 6, (x0 + x1) / 2, 13, z, stoneDark));
  group.add(box(6, 1.6, 124, x1 + 4, 13, 0, stoneDark));
  // Courtyard paving with a slightly different tone.
  group.add(box(x1 - x0, 0.3, 120, (x0 + x1) / 2, 2.1, 0, mat('#d8cfb8', { roughness: 1 })));

  // Minaret: 210 m, square, slightly tapered, with tiled shaft.
  const mx = 92;
  const mz = -52;
  const tex = minaretTexture();
  const shaftTex = tex.clone();
  // The 4-sided cylinder wraps u once around all faces: 12 repeats = 3 tiles per face.
  shaftTex.repeat.set(12, 26);
  shaftTex.needsUpdate = true;
  const shaftMat = new THREE.MeshStandardMaterial({ map: shaftTex, roughness: 0.7 });
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.7071 * 0.7, 0.7071, 160, 4, 1), shaftMat);
  shaft.geometry.rotateY(Math.PI / 4);
  shaft.geometry.scale(25, 1, 25);
  shaft.position.set(mx, 2 + 80, mz);
  group.add(shaft);
  // Ledges, lantern, spire.
  const ledgeMat = mat('#f3edde');
  for (const y of [40, 80, 120, 150]) group.add(box(28.5 - y * 0.03, 2.2, 28.5 - y * 0.03, mx, y, mz, ledgeMat));
  group.add(box(19, 22, 19, mx, 162, mz, stone)); // lantern
  group.add(box(24, 2.5, 24, mx, 184, mz, ledgeMat));
  group.add(box(17, 5, 17, mx, 186.5, mz, mat('#1f8a6a', { roughness: 0.4 })));
  group.add(frustum(14, 14, 9, 0.2, mx, 191.5, mz, mat('#1f8a6a', { roughness: 0.4 })));
  const ball = new THREE.Mesh(new THREE.SphereGeometry(2.6, 12, 8), mat('#f5d36b', { metalness: 0.8, roughness: 0.25 }));
  ball.position.set(mx, 203.5, mz);
  group.add(ball);
  group.add(box(0.8, 6, 0.8, mx, 204, mz, mat('#f5d36b', { metalness: 0.8, roughness: 0.25 })));
  // Beacon: lit crown + beam of light.
  const glowCrown = new THREE.Mesh(
    new THREE.SphereGeometry(3.4, 12, 8),
    new THREE.MeshBasicMaterial({ color: '#4ade80', transparent: true, opacity: 0.95 }),
  );
  glowCrown.position.set(mx, 210, mz);
  group.add(glowCrown);
  const beam = new THREE.Mesh(new THREE.CylinderGeometry(1.2, 5.5, 520, 24, 1, true), beamMat);
  beam.position.set(mx, 210 + 260, mz);
  beam.renderOrder = 30;
  beam.frustumCulled = false;
  group.add(beam);
  const halo = new THREE.Mesh(
    new THREE.SphereGeometry(16, 16, 12),
    new THREE.MeshBasicMaterial({ color: '#22c55e', transparent: true, opacity: 0.16, blending: THREE.AdditiveBlending, depthWrite: false }),
  );
  halo.position.set(mx, 210, mz);
  halo.renderOrder = 31;
  group.add(halo);

  group.updateMatrixWorld(true);
  return { group, top: new THREE.Vector3(mx, 210, mz).applyMatrix4(group.matrixWorld) };
}

function createBeamMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { uTime: { value: 0 }, uColor: { value: new THREE.Color('#4ade80') } },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uColor;
      varying vec2 vUv;
      void main() {
        // vUv.y: 0 at the bottom of the beam, 1 at the tip. Bright at the base, fading out.
        float fade = pow(1.0 - vUv.y, 1.6);
        float pulse = 0.82 + 0.18 * sin(uTime * 2.4 - vUv.y * 9.0);
        gl_FragColor = vec4(uColor * 1.4, fade * pulse * 0.55);
      }
    `,
  });
}

// ------------------------------------------------------------------ Twin Center
function buildTwinCenter(): THREE.Group {
  const group = new THREE.Group();
  const [cx, cz] = lm('twin');
  group.position.set(cx, 0, cz);
  group.rotation.y = -0.35;
  const tex = facadeTextures({ glass: '#2c5d86', frame: '#16293d', lit: '#ffd9a0', litChance: 0.32, seed: 7 });
  const W = 34;
  const D = 30;
  const H = 115;
  const accent = new THREE.MeshBasicMaterial({ color: '#fde68a' });
  const accentCyan = new THREE.MeshBasicMaterial({ color: '#67e8f9' });
  const cap = mat('#243a52', { metalness: 0.5, roughness: 0.3 });

  // Shared low podium joining the towers.
  group.add(box(100, 16, 52, 0, 0, 0, mat('#cfd6df', { roughness: 0.6 })));
  group.add(box(96, 1.2, 48, 0, 16, 0, mat('#2b3f55', { metalness: 0.4, roughness: 0.3 })));

  for (const [i, sx] of [-1, 1].entries()) {
    const x = sx * 24;
    const h = H - 16 - 9; // body; crown + plant room bring the roof to 115 m
    const side = glassMaterial(tex, D / TILE_W, h / TILE_H);
    const front = glassMaterial(tex, W / TILE_W, h / TILE_H);
    const g = new THREE.BoxGeometry(W, h, D);
    const t = new THREE.Mesh(g, [side, side, cap, cap, front, front]);
    t.position.set(x, 16 + h / 2, 0);
    group.add(t);
    // Crown, plant room and mast.
    group.add(box(W - 6, 5, D - 6, x, 16 + h, 0, cap));
    group.add(box(W - 16, 4, D - 14, x, 21 + h, 0, mat('#1a2a3c')));
    group.add(box(0.7, 8, 0.7, x, 25 + h, 0, mat('#9aa7b6', { metalness: 0.7 })));
    // Illuminated vertical accents on the four corners + a glowing crown band.
    for (const ax of [-1, 1]) {
      for (const az of [-1, 1]) {
        group.add(box(1.1, h - 4, 1.1, x + ax * (W / 2 + 0.4), 18, az * (D / 2 + 0.4), i ? accentCyan : accent));
      }
    }
    group.add(box(W + 1.2, 1.1, D + 1.2, x, 16 + h - 1, 0, i ? accentCyan : accent));
    // Centre-line stripe on the long faces.
    for (const az of [-1, 1]) group.add(box(0.8, h - 10, 0.5, x, 20, az * (D / 2 + 0.3), i ? accentCyan : accent));
  }
  return group;
}

// ------------------------------------------------------------------ CFC Tower
function buildCfcTower(): THREE.Group {
  const group = new THREE.Group();
  const [cx, cz] = lm('cfc');
  group.position.set(cx, 0, cz);
  group.rotation.y = 0.5;
  const tex = facadeTextures({ glass: '#3a78a6', frame: '#1c3350', lit: '#c7e8ff', litChance: 0.22, seed: 23 });
  const Wb = 46;
  const H = 116;
  const k = 0.5; // taper: top is half the base
  const g = new THREE.CylinderGeometry(0.7071 * k, 0.7071, H, 4, 1);
  g.rotateY(Math.PI / 4);
  g.scale(Wb, 1, Wb);
  const bodyMat = glassMaterial(tex, (4 * Wb * 0.75) / TILE_W, H / TILE_H, 1.0);
  const body = new THREE.Mesh(g, bodyMat);
  body.position.y = 6 + H / 2;
  group.add(body);
  group.add(box(60, 6, 60, 0, 0, 0, mat('#cfd6df', { roughness: 0.6 })));
  // Crown: stepped pyramid + spire -> 136 m overall.
  const crown = mat('#243d57', { metalness: 0.5, roughness: 0.3 });
  group.add(frustum(Wb * k, Wb * k, 6, 0.8, 0, 6 + H, 0, crown));
  group.add(frustum(Wb * k * 0.8, Wb * k * 0.8, 4, 0.5, 0, 12 + H, 0, crown));
  group.add(box(0.6, 4, 0.6, 0, 16 + H, 0, mat('#aab6c4', { metalness: 0.7 })));
  // Glowing crown ring and slim edge accents on the taper.
  const glow = new THREE.MeshBasicMaterial({ color: '#a5f3fc' });
  group.add(box(Wb * k + 1.5, 1, Wb * k + 1.5, 0, 6 + H - 0.5, 0, glow));
  return group;
}

// ------------------------------------------------------------------ Port cranes
function strut(a: THREE.Vector3, b: THREE.Vector3, t: number, color: string): THREE.BufferGeometry {
  const len = a.distanceTo(b);
  const g = new THREE.BoxGeometry(len, t, t);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(1, 0, 0), b.clone().sub(a).normalize());
  g.applyQuaternion(q);
  g.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
  return tint(g, color);
}
function tint(g: THREE.BufferGeometry, color: string): THREE.BufferGeometry {
  const c = new THREE.Color(color);
  const n = g.getAttribute('position').count;
  const a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    a[i * 3] = c.r;
    a[i * 3 + 1] = c.g;
    a[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  g.deleteAttribute('uv');
  return g;
}
function cbox(w: number, h: number, d: number, x: number, y: number, z: number, color: string) {
  const g = new THREE.BoxGeometry(w, h, d);
  g.translate(x, y + h / 2, z);
  return tint(g, color);
}

/** Ship-to-shore gantry crane, boom along local +x (over the water). Base at y = 0. ~46 m tall. */
function craneGeometry(): THREE.BufferGeometry {
  const red = '#e5461d';
  const orange = '#f08a24';
  const dark = '#3b4350';
  const parts: THREE.BufferGeometry[] = [];
  // Portal legs and girders.
  for (const x of [-7, 7]) for (const z of [-8, 8]) parts.push(cbox(1.6, 28, 1.6, x, 0, z, red));
  for (const z of [-8, 8]) parts.push(cbox(16, 1.8, 1.8, 0, 26.5, z, orange));
  for (const x of [-7, 7]) parts.push(cbox(1.8, 1.8, 17.6, x, 26.5, 0, orange));
  // Cross bracing between legs.
  for (const z of [-8, 8]) {
    parts.push(strut(new THREE.Vector3(-7, 2, z), new THREE.Vector3(7, 26, z), 0.7, orange));
    parts.push(strut(new THREE.Vector3(7, 2, z), new THREE.Vector3(-7, 26, z), 0.7, orange));
  }
  // Machinery house and mast.
  parts.push(cbox(14, 5, 12, -1, 28, 0, dark));
  for (const z of [-3.2, 3.2]) parts.push(strut(new THREE.Vector3(-4, 28, z), new THREE.Vector3(0, 46, z), 1.2, red));
  // Boom (seaward) and back-reach.
  parts.push(cbox(74, 2, 3.4, 22, 44.5, 0, orange));
  parts.push(cbox(30, 2, 3.4, -22, 44.5, 0, orange));
  // Stays to the boom tip and back-reach end.
  for (const z of [-1.6, 1.6]) {
    parts.push(strut(new THREE.Vector3(0, 48, z), new THREE.Vector3(57, 46, z), 0.5, dark));
    parts.push(strut(new THREE.Vector3(0, 48, z), new THREE.Vector3(-35, 46, z), 0.5, dark));
  }
  // Trolley with spreader and a hanging container.
  parts.push(cbox(5, 2.4, 5, 38, 42, 0, dark));
  parts.push(cbox(0.4, 8, 0.4, 36, 34, 0, dark));
  parts.push(cbox(0.4, 8, 0.4, 40, 34, 0, dark));
  parts.push(cbox(12.2, 2.6, 2.6, 38, 31.4, 0, '#2563eb'));
  // Cabin.
  parts.push(cbox(3, 3, 3.4, 30, 38.6, 0, '#cbd5e1'));
  return mergeGeometries(parts, false)!;
}

export interface CranePlacement {
  count: number;
  /** Centroid in local metres, for aiming the camera preset. */
  center: Pt | null;
  source: string;
}

/**
 * Walks the perimeter of dock (then basin) polygons from water.geojson, finds straight quay
 * stretches, and plants up to `n` cranes there with their booms over the water.
 */
export function buildCranes(water: GeoCollection, n = 12): { mesh: THREE.InstancedMesh | null; info: CranePlacement } {
  interface Ring { ring: Pt[]; kind: string; perimeter: number }
  const rings: Ring[] = [];
  for (const f of water.features) {
    const kind = String((f.properties ?? {}).kind ?? '');
    if (kind !== 'dock' && kind !== 'basin') continue;
    for (const poly of polygonsOf(f.geometry)) {
      if (!poly.length) continue;
      const ring = projectCoords(poly[0], true);
      if (ring.length < 3) continue;
      let per = 0;
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        per += Math.hypot(b[0] - a[0], b[1] - a[1]);
      }
      if (per > 120) rings.push({ ring, kind, perimeter: per });
    }
  }
  // Docks first (longest perimeter first), then basins.
  rings.sort((a, b) => (a.kind === b.kind ? b.perimeter - a.perimeter : a.kind === 'dock' ? -1 : 1));

  const at = (ring: Pt[], s: number): Pt => {
    // Point at arc length s along the closed ring.
    let total = 0;
    for (let i = 0; i < ring.length; i++) total += Math.hypot(ring[(i + 1) % ring.length][0] - ring[i][0], ring[(i + 1) % ring.length][1] - ring[i][1]);
    s = ((s % total) + total) % total;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (s <= l) return l === 0 ? a : [a[0] + ((b[0] - a[0]) * s) / l, a[1] + ((b[1] - a[1]) * s) / l];
      s -= l;
    }
    return ring[0];
  };

  const placed: { x: number; z: number; nx: number; nz: number }[] = [];
  const STEP = 52;
  for (const r of rings) {
    for (let s = STEP / 2; s < r.perimeter && placed.length < n; s += STEP) {
      const p = at(r.ring, s);
      const a = at(r.ring, s - 28);
      const b = at(r.ring, s + 28);
      const tx = b[0] - a[0];
      const tz = b[1] - a[1];
      const tl = Math.hypot(tx, tz);
      if (tl < 40) continue;
      // Straight quay only: the chord must be nearly as long as the arc (56 m).
      if (tl < 56 * 0.97) continue;
      let nx = -tz / tl;
      let nz = tx / tl;
      // Boom points into the water polygon.
      if (!pointInPolygon([p[0] + nx * 6, p[1] + nz * 6], r.ring)) {
        nx = -nx;
        nz = -nz;
      }
      if (!pointInPolygon([p[0] + nx * 6, p[1] + nz * 6], r.ring)) continue;
      placed.push({ x: p[0] - nx * 5, z: p[1] - nz * 5, nx, nz });
    }
    if (placed.length >= n) break;
  }
  if (!placed.length) return { mesh: null, info: { count: 0, center: null, source: 'no dock/basin quay found' } };

  const mesh = new THREE.InstancedMesh(
    craneGeometry(),
    new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.35 }),
    placed.length,
  );
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  let sx = 0;
  let sz = 0;
  placed.forEach((c, i) => {
    q.setFromAxisAngle(up, Math.atan2(-c.nz, c.nx));
    m.compose(new THREE.Vector3(c.x, 0.2, c.z), q, new THREE.Vector3(1.25, 1.25, 1.25));
    mesh.setMatrixAt(i, m);
    sx += c.x;
    sz += c.z;
  });
  mesh.instanceMatrix.needsUpdate = true;
  mesh.frustumCulled = false;
  mesh.name = 'port-cranes';
  return {
    mesh,
    info: { count: placed.length, center: [sx / placed.length, sz / placed.length], source: `${rings[0].kind} polygons (${rings.length} candidate rings)` },
  };
}

// ------------------------------------------------------------------ public
export interface Landmarks {
  group: THREE.Group;
  update(t: number): void;
}

export function createHeroLandmarks(): Landmarks {
  const beamMat = createBeamMaterial();
  const group = new THREE.Group();
  group.name = 'hero-landmarks';
  group.add(buildMosque(beamMat).group, buildTwinCenter(), buildCfcTower());
  return {
    group,
    update(t) {
      beamMat.uniforms.uTime.value = t;
    },
  };
}
