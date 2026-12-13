import * as THREE from 'three';
import { LAND_CHECK } from '../config';
import { flatPolygonGeometry, isCCWOnMap, linesOf, polygonsOf, projectCoords, shoelace, type Pt } from '../geo';
import { toLocal } from '../projection';
import type { GeoCollection } from '../types';
import { buildLand, type LandResult } from './land';

const KIND_STYLE: Record<string, { color: string; emissive: string }> = {
  basin: { color: '#0b3d7a', emissive: '#041b3a' },
  dock: { color: '#0e4a91', emissive: '#052350' },
  riverbank: { color: '#0b4a8c', emissive: '#052145' },
  water: { color: '#0c4684', emissive: '#041f40' },
};

/** Polygons bigger than this are open sea / bay outlines: the animated ocean already covers them. */
const MAX_FILL_AREA_M2 = 3_000_000;

export interface WaterResult {
  /** Port basins, docks and inland water, flat at y = 0.05. */
  polygons: THREE.Group;
  /** Coastline segments as [x,z] lines (for the shoreline glow). */
  coastLines: Pt[][];
  /** Outer rings of the fillable water polygons (basins, docks, inland water). */
  rings: Pt[][];
  land: LandResult | null;
  counts: Record<string, number>;
  skippedLarge: number;
}

export function buildWater(fc: GeoCollection): WaterResult {
  const group = new THREE.Group();
  const coastLines: Pt[][] = [];
  const counts: Record<string, number> = {};
  const materials = new Map<string, THREE.MeshStandardMaterial>();
  const buckets = new Map<string, THREE.BufferGeometry[]>();
  let skippedLarge = 0;
  const rings_: Pt[][] = [];

  for (const f of fc.features) {
    const kind = String((f.properties ?? {}).kind ?? 'water');
    if (kind === 'coastline') {
      for (const l of linesOf(f.geometry)) coastLines.push(projectCoords(l, false));
      counts.coastline = (counts.coastline ?? 0) + 1;
      continue;
    }
    for (const rings of polygonsOf(f.geometry)) {
      if (!rings.length) continue;
      const outer = projectCoords(rings[0], true);
      if (outer.length < 3) continue;
      if (Math.abs(shoelace(outer)) > MAX_FILL_AREA_M2) {
        skippedLarge++;
        continue;
      }
      rings_.push(outer);
      const holes: Pt[][] = [];
      for (let i = 1; i < rings.length; i++) {
        const h = projectCoords(rings[i], true);
        if (h.length >= 3) holes.push(isCCWOnMap(h) ? h.slice().reverse() : h);
      }
      const geo = flatPolygonGeometry(outer, holes, 0.05);
      if (!geo) continue;
      const key = kind in KIND_STYLE ? kind : 'water';
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key)!.push(geo);
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
  }

  for (const [key, geos] of buckets) {
    const merged = mergeGeometries(geos);
    const s = KIND_STYLE[key];
    let mat = materials.get(key);
    if (!mat) {
      mat = new THREE.MeshStandardMaterial({
        color: s.color,
        emissive: s.emissive,
        emissiveIntensity: 1,
        roughness: 0.22,
        metalness: 0.15,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      materials.set(key, mat);
    }
    const mesh = new THREE.Mesh(merged, mat);
    mesh.name = `water-${key}`;
    group.add(mesh);
  }

  const land = coastLines.length ? buildLand(coastLines, toLocal(LAND_CHECK.lon, LAND_CHECK.lat)) : null;
  return { polygons: group, coastLines, rings: rings_, land, counts, skippedLarge };
}

/** Minimal merge of indexed position+normal geometries (avoids pulling in BufferGeometryUtils). */
function mergeGeometries(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let vCount = 0;
  let iCount = 0;
  for (const g of geos) {
    vCount += g.getAttribute('position').count;
    iCount += g.getIndex()!.count;
  }
  const pos = new Float32Array(vCount * 3);
  const nor = new Float32Array(vCount * 3);
  const idx = new Uint32Array(iCount);
  let vo = 0;
  let io = 0;
  for (const g of geos) {
    const p = g.getAttribute('position').array as Float32Array;
    const n = g.getAttribute('normal').array as Float32Array;
    const ix = g.getIndex()!.array;
    pos.set(p, vo * 3);
    nor.set(n, vo * 3);
    for (let i = 0; i < ix.length; i++) idx[io + i] = ix[i] + vo;
    vo += p.length / 3;
    io += ix.length;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}
