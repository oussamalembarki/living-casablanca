import * as THREE from 'three';
import { toLocal } from './projection';
import type { GeoGeometry } from './types';

/** [x, z] in local meters (three.js ground plane; north = -z). */
export type Pt = [number, number];

export function polygonsOf(g: GeoGeometry | null): number[][][][] {
  if (!g) return [];
  if (g.type === 'Polygon') return [g.coordinates];
  if (g.type === 'MultiPolygon') return g.coordinates;
  return [];
}

export function linesOf(g: GeoGeometry | null): number[][][] {
  if (!g) return [];
  if (g.type === 'LineString') return [g.coordinates];
  if (g.type === 'MultiLineString') return g.coordinates;
  return [];
}

/** Project a GeoJSON ring/line; drops the closing duplicate point of rings when `closed`. */
export function projectCoords(coords: number[][], closed: boolean): Pt[] {
  const pts: Pt[] = coords.map((c) => toLocal(c[0], c[1]));
  if (closed && pts.length > 1) {
    const a = pts[0];
    const b = pts[pts.length - 1];
    if (a[0] === b[0] && a[1] === b[1]) pts.pop();
  }
  return pts;
}

/** Shoelace sum in (x, z). Negative = counter-clockwise on the map (north up). */
export function shoelace(pts: Pt[]): number {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, z1] = pts[i];
    const [x2, z2] = pts[(i + 1) % pts.length];
    s += x1 * z2 - x2 * z1;
  }
  return s / 2;
}
export const isCCWOnMap = (pts: Pt[]): boolean => shoelace(pts) < 0;

export interface Triangulated {
  pts: THREE.Vector2[];
  faces: number[][];
}

/** Earcut triangulation (via three's ShapeUtils). Returned `pts` are the cleaned vertex list. */
export function triangulate(outer: Pt[], holes: Pt[][]): Triangulated {
  const c = outer.map((p) => new THREE.Vector2(p[0], p[1]));
  const h = holes.map((r) => r.map((p) => new THREE.Vector2(p[0], p[1])));
  const faces = THREE.ShapeUtils.triangulateShape(c, h);
  const pts = c.concat(...h); // arrays were cleaned in place by triangulateShape
  return { pts, faces };
}

/** Upward-facing flat polygon at height y. */
export function flatPolygonGeometry(outer: Pt[], holes: Pt[][], y: number): THREE.BufferGeometry | null {
  if (outer.length < 3) return null;
  const { pts, faces } = triangulate(outer, holes);
  const pos = new Float32Array(pts.length * 3);
  pts.forEach((p, i) => {
    pos[i * 3] = p.x;
    pos[i * 3 + 1] = y;
    pos[i * 3 + 2] = p.y;
  });
  const idx: number[] = [];
  for (const [a, b, c] of faces) {
    const ux = pts[b].x - pts[a].x;
    const uz = pts[b].y - pts[a].y;
    const vx = pts[c].x - pts[a].x;
    const vz = pts[c].y - pts[a].y;
    if (uz * vx - ux * vz >= 0) idx.push(a, b, c);
    else idx.push(a, c, b);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const normals = new Float32Array(pts.length * 3);
  for (let i = 0; i < pts.length; i++) normals[i * 3 + 1] = 1;
  g.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  g.setIndex(idx);
  return g;
}

export function pointInPolygon(p: Pt, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i];
    const [xj, zj] = poly[j];
    if (zi > p[1] !== zj > p[1] && p[0] < ((xj - xi) * (p[1] - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

export function num(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const n = parseFloat(v.replace(',', '.'));
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

/** Bounding-box grid over many rings for fast "is this point inside any of them?" tests. */
export class PolyGrid {
  private cells = new Map<number, { ring: Pt[]; x0: number; x1: number; z0: number; z1: number }[]>();
  constructor(private cell = 64) {}
  private key(cx: number, cz: number) {
    return (cx + 4096) * 8192 + (cz + 4096);
  }
  add(ring: Pt[]) {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const [x, z] of ring) {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (z < z0) z0 = z;
      if (z > z1) z1 = z;
    }
    const e = { ring, x0, x1, z0, z1 };
    const c = this.cell;
    for (let cx = Math.floor(x0 / c); cx <= Math.floor(x1 / c); cx++) {
      for (let cz = Math.floor(z0 / c); cz <= Math.floor(z1 / c); cz++) {
        const k = this.key(cx, cz);
        const a = this.cells.get(k);
        if (a) a.push(e);
        else this.cells.set(k, [e]);
      }
    }
  }
  contains(x: number, z: number): boolean {
    const list = this.cells.get(this.key(Math.floor(x / this.cell), Math.floor(z / this.cell)));
    if (!list) return false;
    for (const e of list) {
      if (x < e.x0 || x > e.x1 || z < e.z0 || z > e.z1) continue;
      if (pointInPolygon([x, z], e.ring)) return true;
    }
    return false;
  }
}
