import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { LANDMARKS } from '../config';
import { linesOf, PolyGrid, polygonsOf, projectCoords, pointInPolygon, type Pt } from '../geo';
import { toLocal } from '../projection';
import type { GeoCollection } from '../types';

export interface TreeInputs {
  roads: GeoCollection;
  coastLines: Pt[][];
  /** Projected building footprints. */
  footprints: PolyGrid;
  /** Water polygons (basins, docks, inland water) as rings. */
  waterRings: Pt[][];
  /** Main landmass polygon, if the coastline could be closed. Trees are kept on it. */
  land: Pt[] | null;
  /** Optional parks.geojson (leisure=park / garden). Absent = no park trees. */
  parks: GeoCollection | null;
}

export interface TreeResult {
  mesh: THREE.InstancedMesh;
  placed: number;
  breakdown: Record<string, number>;
}

function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function tint(g: THREE.BufferGeometry, color: string, jitter = 0): THREE.BufferGeometry {
  const c = new THREE.Color(color);
  const n = g.getAttribute('position').count;
  const a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const j = 1 + (Math.sin(i * 12.9898) * 43758.5453 % 1) * jitter;
    a[i * 3] = c.r * j;
    a[i * 3 + 1] = c.g * j;
    a[i * 3 + 2] = c.b * j;
  }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  g.deleteAttribute('uv');
  return g;
}

/** ~45 triangles: trunk + two lumpy canopy blobs. Unit tree is 1 m tall-ish; scaled per instance. */
function treeGeometry(): THREE.BufferGeometry {
  const trunk = new THREE.CylinderGeometry(0.07, 0.11, 0.9, 5, 1);
  trunk.translate(0, 0.45, 0);
  tint(trunk, '#5b4630');
  const c1 = new THREE.IcosahedronGeometry(0.5, 0);
  c1.scale(1, 0.9, 1);
  c1.translate(0, 1.05, 0);
  tint(c1, '#3f7a45', 0.22);
  const c2 = new THREE.IcosahedronGeometry(0.34, 0);
  c2.translate(0.1, 1.5, -0.05);
  tint(c2, '#4d8f4f', 0.22);
  const merged = mergeGeometries([trunk, c1, c2].map((g) => (g.index ? g.toNonIndexed() : g)), false)!;
  return merged;
}

/**
 * Scatters low-poly trees as ONE InstancedMesh (one draw call): along primary/secondary/trunk
 * avenues (both sides), along the coastal promenade (a strip just inland of the coastline) and,
 * when parks.geojson is available, inside parks. Candidates inside buildings, water or the sea
 * are rejected.
 */
export function buildTrees(inp: TreeInputs, target = 8000): TreeResult {
  const rnd = mulberry32(20260613);
  const water = new PolyGrid(128);
  for (const r of inp.waterRings) water.add(r);
  const clear = LANDMARKS.map((l) => {
    const [x, z] = toLocal(l.lon, l.lat);
    return { x, z, r: l.clearRadius };
  });

  const ok = (x: number, z: number): boolean => {
    for (const c of clear) if (Math.hypot(x - c.x, z - c.z) < c.r) return false;
    if (water.contains(x, z)) return false;
    if (inp.land && !pointInPolygon([x, z], inp.land)) return false;
    // Keep a little distance from walls: test the point plus four neighbours.
    const m = 2.2;
    return !(
      inp.footprints.contains(x, z) ||
      inp.footprints.contains(x + m, z) ||
      inp.footprints.contains(x - m, z) ||
      inp.footprints.contains(x, z + m) ||
      inp.footprints.contains(x, z - m)
    );
  };

  type Cand = [number, number];
  const avenue: Cand[] = [];
  const promenade: Cand[] = [];
  const park: Cand[] = [];

  // --- avenues: both sides of primary / secondary / trunk at ~20 m spacing
  const cls = new Set(['primary', 'secondary', 'trunk']);
  for (const f of inp.roads.features) {
    const hw = String((f.properties ?? {}).highway ?? '').replace('_link', '');
    if (!cls.has(hw)) continue;
    const off = hw === 'secondary' ? 8.5 : 11;
    for (const line of linesOf(f.geometry)) {
      const pts = projectCoords(line, false);
      let carry = rnd() * 18;
      for (let i = 1; i < pts.length; i++) {
        const [x0, z0] = pts[i - 1];
        const [x1, z1] = pts[i];
        const len = Math.hypot(x1 - x0, z1 - z0);
        if (len < 0.5) continue;
        const nx = -(z1 - z0) / len;
        const nz = (x1 - x0) / len;
        let s = carry;
        for (; s < len; s += 18 + rnd() * 6) {
          const x = x0 + ((x1 - x0) * s) / len;
          const z = z0 + ((z1 - z0) * s) / len;
          const o = off + rnd() * 2.5;
          for (const side of [-1, 1]) {
            if (rnd() < 0.85) avenue.push([x + nx * o * side + (rnd() - 0.5) * 1.5, z + nz * o * side + (rnd() - 0.5) * 1.5]);
          }
        }
        carry = s - len;
      }
    }
  }

  // --- coastal promenade: strip 12-24 m inland (land is on the left of the coastline)
  for (const line of inp.coastLines) {
    for (let i = 1; i < line.length; i++) {
      const [x0, z0] = line[i - 1];
      const [x1, z1] = line[i];
      const len = Math.hypot(x1 - x0, z1 - z0);
      if (len < 0.5) continue;
      const lx = (z1 - z0) / len;
      const lz = -(x1 - x0) / len;
      for (let s = rnd() * 9; s < len; s += 9 + rnd() * 5) {
        const o = 12 + rnd() * 12;
        promenade.push([x0 + ((x1 - x0) * s) / len + lx * o, z0 + ((z1 - z0) * s) / len + lz * o]);
      }
    }
  }

  // --- parks (optional dataset): random points inside each polygon, ~1 per 160 m2
  if (inp.parks) {
    for (const f of inp.parks.features) {
      for (const rings of polygonsOf(f.geometry)) {
        if (!rings.length) continue;
        const outer = projectCoords(rings[0], true);
        if (outer.length < 3) continue;
        let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
        for (const [x, z] of outer) {
          x0 = Math.min(x0, x); x1 = Math.max(x1, x);
          z0 = Math.min(z0, z); z1 = Math.max(z1, z);
        }
        const tries = Math.min(400, Math.ceil(((x1 - x0) * (z1 - z0)) / 160));
        for (let t = 0; t < tries * 2 && tries > 0; t++) {
          const x = x0 + rnd() * (x1 - x0);
          const z = z0 + rnd() * (z1 - z0);
          if (pointInPolygon([x, z], outer)) park.push([x, z]);
        }
      }
    }
  }

  const shuffle = (a: Cand[]) => {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
  };
  [avenue, promenade, park].forEach(shuffle);

  // Quota: parks 30 %, promenade 20 %, avenues the rest; unused quota flows to avenues.
  const accepted: { x: number; z: number; k: string }[] = [];
  const take = (list: Cand[], quota: number, k: string) => {
    let n = 0;
    for (const [x, z] of list) {
      if (n >= quota) break;
      if (ok(x, z)) {
        accepted.push({ x, z, k });
        n++;
      }
    }
    return n;
  };
  const nPark = take(park, Math.round(target * 0.3), 'parks');
  const nProm = take(promenade, Math.round(target * 0.2), 'promenade');
  const nAve = take(avenue, target - nPark - nProm, 'avenues');
  // If avenues ran short, top up from whatever is left of the promenade.
  if (nPark + nProm + nAve < target) take(promenade.slice(nProm * 3), target - (nPark + nProm + nAve), 'promenade');

  const mesh = new THREE.InstancedMesh(
    treeGeometry(),
    new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0, flatShading: true }),
    accepted.length,
  );
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const col = new THREE.Color();
  const breakdown: Record<string, number> = {};
  accepted.forEach((t, i) => {
    const h = 6 + rnd() * 5; // metres
    const w = h * (0.7 + rnd() * 0.3);
    q.setFromAxisAngle(up, rnd() * Math.PI * 2);
    m.compose(new THREE.Vector3(t.x, 0.15, t.z), q, new THREE.Vector3(w, h, w));
    mesh.setMatrixAt(i, m);
    const b = 0.8 + rnd() * 0.4;
    col.setRGB(b, b * (0.95 + rnd() * 0.1), b * 0.95);
    mesh.setColorAt(i, col);
    breakdown[t.k] = (breakdown[t.k] ?? 0) + 1;
  });
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.computeBoundingSphere();
  mesh.name = 'trees';
  return { mesh, placed: accepted.length, breakdown };
}
