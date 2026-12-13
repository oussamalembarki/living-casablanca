import { WORLD_HALF } from '../config';
import type { Pt } from '../geo';
import { pointInPolygon } from '../geo';

/** Work in map coordinates here: [x east, n north]. n = -z. */
type MP = [number, number];
const toMap = (p: Pt): MP => [p[0], -p[1]];
const toXZ = (p: MP): Pt => [p[0], -p[1]];
const dist = (a: MP, b: MP) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Join directed coastline pieces end-to-start. */
function stitch(lines: MP[][], tol = 3): MP[][] {
  const chains = lines.filter((l) => l.length >= 2).map((l) => l.slice());
  let merged = true;
  while (merged) {
    merged = false;
    search: for (let i = 0; i < chains.length; i++) {
      for (let j = 0; j < chains.length; j++) {
        if (i === j) continue;
        const a = chains[i];
        const b = chains[j];
        if (dist(a[a.length - 1], b[0]) <= tol) {
          chains[i] = a.concat(b.slice(1));
          chains.splice(j, 1);
          merged = true;
          break search;
        }
      }
    }
  }
  return chains;
}

const chainLength = (c: MP[]) => c.reduce((s, p, i) => (i ? s + dist(c[i - 1], p) : 0), 0);

function areaMap(poly: MP[]): number {
  let s = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2; // > 0 = counter-clockwise (north up)
}

function rayToRect(p: MP, d: MP, R: number): MP {
  let t = Infinity;
  if (d[0] > 1e-9) t = Math.min(t, (R - p[0]) / d[0]);
  else if (d[0] < -1e-9) t = Math.min(t, (-R - p[0]) / d[0]);
  if (d[1] > 1e-9) t = Math.min(t, (R - p[1]) / d[1]);
  else if (d[1] < -1e-9) t = Math.min(t, (-R - p[1]) / d[1]);
  if (!Number.isFinite(t)) return p;
  return [p[0] + d[0] * t, p[1] + d[1] * t];
}

function unitDir(from: MP, to: MP): MP {
  const dx = to[0] - from[0];
  const dn = to[1] - from[1];
  const l = Math.hypot(dx, dn) || 1;
  return [dx / l, dn / l];
}

/** Position along the rectangle perimeter, counter-clockwise from the SW corner. */
function perimT(p: MP, R: number): number {
  const dB = Math.abs(p[1] + R);
  const dR = Math.abs(p[0] - R);
  const dT = Math.abs(p[1] - R);
  const dL = Math.abs(p[0] + R);
  const m = Math.min(dB, dR, dT, dL);
  if (m === dB) return p[0] + R;
  if (m === dR) return 2 * R + (p[1] + R);
  if (m === dT) return 4 * R + (R - p[0]);
  return 6 * R + (R - p[1]);
}

const CORNERS = (R: number): MP[] => [
  [-R, -R],
  [R, -R],
  [R, R],
  [-R, R],
];

/** Close an open coastline (land on its left) into a land polygon using the world rectangle. */
function closeWithRect(chain: MP[], R: number): MP[] {
  const n = chain.length;
  // Outward directions at both ends (skip tiny segments).
  let iPrev = n - 2;
  while (iPrev > 0 && dist(chain[iPrev], chain[n - 1]) < 1) iPrev--;
  let iNext = 1;
  while (iNext < n - 1 && dist(chain[0], chain[iNext]) < 1) iNext++;
  const E = rayToRect(chain[n - 1], unitDir(chain[iPrev], chain[n - 1]), R);
  const S = rayToRect(chain[0], unitDir(chain[iNext], chain[0]), R);

  const poly: MP[] = [S, ...chain, E];
  const tE = perimT(E, R);
  let tS = perimT(S, R);
  if (tS <= tE) tS += 8 * R;
  const corners = CORNERS(R);
  for (let k = Math.floor(tE / (2 * R)) + 1; k * 2 * R < tS; k++) poly.push(corners[k % 4]);
  return poly;
}

export interface LandResult {
  /** Land polygons as [x, z] rings. */
  polygons: Pt[][];
  note: string;
}

/**
 * Builds the landmass polygon(s) from OSM coastline pieces (land is on the left of each way).
 * Returns null if the result fails the sanity check against a point that must be land.
 */
export function buildLand(coastlines: Pt[][], landCheck: Pt): LandResult | null {
  const lines = coastlines.map((l) => l.map(toMap));
  const chains = stitch(lines);
  if (!chains.length) return null;

  const R = WORLD_HALF;
  const closed = chains.filter((c) => dist(c[0], c[c.length - 1]) <= 3);
  const open = chains.filter((c) => dist(c[0], c[c.length - 1]) > 3);
  const checkXZ = landCheck;

  const islands: Pt[][] = [];
  for (const c of closed) {
    const ring = c.slice(0, -1);
    if (ring.length >= 3 && areaMap(ring) > 0) islands.push(ring.map(toXZ));
  }

  if (!open.length) {
    // No open chain: only islands. Land can't be derived reliably.
    return null;
  }
  open.sort((a, b) => chainLength(b) - chainLength(a));
  const main = open[0];

  for (const attempt of [main, main.slice().reverse()]) {
    const poly = closeWithRect(attempt, R).map(toXZ);
    if (pointInPolygon(checkXZ, poly)) {
      return {
        polygons: [poly, ...islands],
        note:
          `${chains.length} coastline chain(s) stitched, longest ${(chainLength(main) / 1000).toFixed(1)} km` +
          (attempt === main ? '' : ' (direction reversed)') +
          (open.length > 1 ? `; ${open.length - 1} shorter open chain(s) ignored` : ''),
      };
    }
  }
  return null;
}
