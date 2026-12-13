import * as THREE from 'three';
import { LANDMARKS } from '../config';
import { isCCWOnMap, num, PolyGrid, polygonsOf, projectCoords, triangulate, type Pt } from '../geo';
import { toLocal } from '../projection';
import type { GeoCollection } from '../types';

export interface BuildingStats {
  polygons: number;
  skipped: number;
  /** Footprints dropped because a hand-built hero landmark replaces them. */
  cleared: number;
  tiles: number;
  vertices: number;
  triangles: number;
  fromHeight: number;
  fromLevels: number;
  fromDefault: number;
  windowed: number;
}

const DEFAULT_HEIGHT = 9;
const LEVEL_HEIGHT = 3.5;
/** Buildings taller than this get procedural lit-window bands. */
const WINDOW_MIN_HEIGHT = 18;
/** Square tile size (m) used to split the city into separately frustum-culled meshes. */
const TILE = 2500;

// "White City" ramp: limestone slate-white (#cbd5e1) up to off-white (#f1f5f9).
const RAMP: [number, THREE.Color][] = [
  [0, new THREE.Color('#cbd5e1')],
  [20, new THREE.Color('#d3dbe5')],
  [50, new THREE.Color('#dfe5ec')],
  [100, new THREE.Color('#e9eef5')],
  [200, new THREE.Color('#f1f5f9')],
];
/** Warm limestone cast, multiplied over the ramp so the walls read cream rather than cold grey. */
const WARM = new THREE.Color(1.0, 0.95, 0.86);

function rampColor(h: number, out: THREE.Color): THREE.Color {
  if (h <= RAMP[0][0]) return out.copy(RAMP[0][1]);
  for (let i = 1; i < RAMP.length; i++) {
    if (h <= RAMP[i][0]) {
      const [h0, c0] = RAMP[i - 1];
      const [h1, c1] = RAMP[i];
      return out.copy(c0).lerp(c1, (h - h0) / (h1 - h0));
    }
  }
  return out.copy(RAMP[RAMP.length - 1][1]);
}

interface Zone {
  x: number;
  z: number;
  r: number;
  clear: number;
  color: THREE.Color;
}
const ZONES: Zone[] = LANDMARKS.map((l) => {
  const [x, z] = toLocal(l.lon, l.lat);
  return { x, z, r: l.radius, clear: l.clearRadius, color: new THREE.Color(l.color) };
});

function resolveHeight(p: Record<string, unknown>, stats: BuildingStats): number {
  const hm = num(p.height_m);
  if (hm > 0) {
    stats.fromHeight++;
    return Math.min(hm, 450);
  }
  const lv = num(p.levels);
  if (lv > 0) {
    stats.fromLevels++;
    return Math.min(lv * LEVEL_HEIGHT, 450);
  }
  stats.fromDefault++;
  return DEFAULT_HEIGHT;
}

/** Cheap stable hash -> [0,1) so neighbouring buildings differ a little in tone. */
function hash01(i: number): number {
  let h = Math.imul(i + 1, 0x9e3779b1);
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

class Tile {
  pos: number[] = [];
  nor: number[] = [];
  col: number[] = [];
  acc: number[] = [];
  /** (distance along wall in m, building id, window flag) */
  win: number[] = [];
  idx: number[] = [];
}

export interface BuildingBuild {
  tiles: THREE.BufferGeometry[];
  stats: BuildingStats;
  /** Footprint index (projected outer rings) used to keep trees out of buildings. */
  footprints: PolyGrid;
}

/**
 * Extrudes every polygon into a handful of tile geometries (one per 2.5 km square, so the GPU
 * can frustum-cull them): roofs (earcut) + walls, vertex colours by height, an `accent`
 * attribute (emissive tint) for landmark zones and a `win` attribute that drives the
 * procedural lit-window bands in the fragment shader.
 */
export function buildBuildingGeometry(fc: GeoCollection): BuildingBuild {
  const stats: BuildingStats = {
    polygons: 0,
    skipped: 0,
    cleared: 0,
    tiles: 0,
    vertices: 0,
    triangles: 0,
    fromHeight: 0,
    fromLevels: 0,
    fromDefault: 0,
    windowed: 0,
  };
  const tiles = new Map<number, Tile>();
  const footprints = new PolyGrid(64);

  const base = new THREE.Color();
  const roof = new THREE.Color();
  const wallTop = new THREE.Color();
  const wallBot = new THREE.Color();
  const emissive = new THREE.Color();

  fc.features.forEach((f, fi) => {
    const props = (f.properties ?? {}) as Record<string, unknown>;
    const polys = polygonsOf(f.geometry);
    if (!polys.length) {
      stats.skipped++;
      return;
    }
    const h = resolveHeight(props, stats);
    const windowed = h > WINDOW_MIN_HEIGHT ? 1 : 0;

    for (const rings of polys) {
      if (!rings.length) continue;
      let outer = projectCoords(rings[0], true);
      if (outer.length < 3) {
        stats.skipped++;
        continue;
      }
      // Normalise orientation on the map: outer CCW, holes CW.
      if (!isCCWOnMap(outer)) outer = outer.slice().reverse();
      const holes: Pt[][] = [];
      for (let r = 1; r < rings.length; r++) {
        let hole = projectCoords(rings[r], true);
        if (hole.length < 3) continue;
        if (isCCWOnMap(hole)) hole = hole.slice().reverse();
        holes.push(hole);
      }

      let cx = 0;
      let cz = 0;
      for (const p of outer) {
        cx += p[0];
        cz += p[1];
      }
      cx /= outer.length;
      cz /= outer.length;

      // Hero landmarks replace the OSM footprints underneath them.
      let cleared = false;
      let s = 0;
      let zoneColor: THREE.Color | null = null;
      for (const z of ZONES) {
        const d = Math.hypot(cx - z.x, cz - z.z);
        if (d < z.clear) cleared = true;
        const t = 1 - d / z.r;
        if (t > s) {
          s = t;
          zoneColor = z.color;
        }
      }
      if (cleared) {
        stats.cleared++;
        continue;
      }
      s = s * s * (3 - 2 * s); // smoothstep falloff (0 when outside)
      footprints.add(outer);

      const tk = (Math.floor(cx / TILE) + 512) * 1024 + (Math.floor(cz / TILE) + 512);
      let T = tiles.get(tk);
      if (!T) tiles.set(tk, (T = new Tile()));
      const { pos, nor, col, acc, win, idx } = T;
      const pushVertex = (
        x: number, y: number, z: number,
        nx: number, ny: number, nz: number,
        c: THREE.Color, u: number, on: number,
      ) => {
        pos.push(x, y, z);
        nor.push(nx, ny, nz);
        col.push(c.r, c.g, c.b);
        acc.push(emissive.r, emissive.g, emissive.b);
        win.push(u, fi, on);
      };

      rampColor(h, base);
      base.multiply(WARM).multiplyScalar(0.93 + 0.14 * hash01(fi));
      if (zoneColor && s > 0) {
        base.lerp(zoneColor, 0.22 * s);
        emissive.copy(zoneColor).multiplyScalar(0.16 * s);
      } else {
        emissive.setRGB(0, 0, 0);
      }
      roof.copy(base).multiplyScalar(1.08);
      wallTop.copy(base).multiplyScalar(0.92);
      wallBot.copy(base).multiplyScalar(0.7);

      // Roof
      const { pts, faces } = triangulate(outer, holes);
      const roofBase = pos.length / 3;
      for (const p of pts) pushVertex(p.x, h, p.y, 0, 1, 0, roof, 0, 0);
      for (const [a, b, c] of faces) {
        const ux = pts[b].x - pts[a].x;
        const uz = pts[b].y - pts[a].y;
        const vx = pts[c].x - pts[a].x;
        const vz = pts[c].y - pts[a].y;
        if (uz * vx - ux * vz >= 0) idx.push(roofBase + a, roofBase + b, roofBase + c);
        else idx.push(roofBase + a, roofBase + c, roofBase + b);
        stats.triangles++;
      }

      // Walls (outward normal = right-hand side of an outer CCW / hole CW ring)
      for (const ring of [outer, ...holes]) {
        let u = 0;
        for (let i = 0; i < ring.length; i++) {
          const p = ring[i];
          const q = ring[(i + 1) % ring.length];
          const dx = q[0] - p[0];
          const dz = q[1] - p[1];
          const len = Math.hypot(dx, dz);
          if (len < 0.05) continue;
          const nx = -dz / len;
          const nz = dx / len;
          const v = pos.length / 3;
          pushVertex(p[0], 0, p[1], nx, 0, nz, wallBot, u, windowed);
          pushVertex(q[0], 0, q[1], nx, 0, nz, wallBot, u + len, windowed);
          pushVertex(q[0], h, q[1], nx, 0, nz, wallTop, u + len, windowed);
          pushVertex(p[0], h, p[1], nx, 0, nz, wallTop, u, windowed);
          u += len;
          idx.push(v, v + 1, v + 2, v, v + 2, v + 3);
          stats.triangles += 2;
        }
      }
      stats.polygons++;
      stats.windowed += windowed;
    }
  });

  const out: THREE.BufferGeometry[] = [];
  for (const T of tiles.values()) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(T.pos), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(T.nor), 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(T.col), 3));
    g.setAttribute('accent', new THREE.BufferAttribute(new Float32Array(T.acc), 3));
    g.setAttribute('win', new THREE.BufferAttribute(new Float32Array(T.win), 3));
    const n = T.pos.length / 3;
    g.setIndex(new THREE.BufferAttribute(n > 65535 ? new Uint32Array(T.idx) : new Uint16Array(T.idx), 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    stats.vertices += n;
    out.push(g);
  }
  stats.tiles = out.length;
  return { tiles: out, stats, footprints };
}

export function createBuildingMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.86,
    metalness: 0.02,
  });
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute vec3 accent;\nattribute vec3 win;\nvarying vec3 vAccent;\nvarying vec3 vWin;\nvarying float vY;',
      )
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvAccent = accent;\nvWin = win;\nvY = position.y;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        /* glsl */ `#include <common>
varying vec3 vAccent;
varying vec3 vWin;
varying float vY;
float h21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        /* glsl */ `#include <emissivemap_fragment>
totalEmissiveRadiance += vAccent;
if (vWin.z > 0.5) {
  // One window per 3 m of wall and per 3.5 m storey. Fades out with distance to avoid moire.
  float fadeW = 1.0 - smoothstep(1400.0, 4200.0, length(vViewPosition));
  vec2 g = vec2(vWin.x / 3.0, vY / 3.5);
  vec2 cell = floor(g);
  vec2 f = fract(g);
  float pane = step(0.18, f.x) * step(f.x, 0.82) * step(0.28, f.y) * step(f.y, 0.78) * step(3.5, vY);
  float winR = h21(cell + vWin.y * 17.0);
  float rowR = h21(vec2(cell.y, vWin.y));
  float lit = step(0.66, 0.55 * winR + 0.45 * rowR);
  diffuseColor.rgb *= 1.0 - pane * (1.0 - lit) * 0.34 * fadeW;
  totalEmissiveRadiance += vec3(1.0, 0.72, 0.38) * pane * lit * 0.85 * fadeW;
}`,
      );
  };
  return mat;
}

/** Soft ground rings that mark each landmark zone. */
export function createZoneRings(): THREE.Group {
  const g = new THREE.Group();
  for (const l of LANDMARKS) {
    const [x, z] = toLocal(l.lon, l.lat);
    const geo = new THREE.RingGeometry(l.radius - 5, l.radius, 128);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      color: l.color,
      transparent: true,
      opacity: 0.4,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, 0.12, z);
    g.add(m);
  }
  return g;
}
