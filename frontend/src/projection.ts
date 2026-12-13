import { ORIGIN_LAT, ORIGIN_LON } from './config';

const M_PER_DEG_LON = 111320 * Math.cos((ORIGIN_LAT * Math.PI) / 180);
const M_PER_DEG_LAT = 110540;

/** Equirectangular local-meter projection. Returns [x (east), z (south)] for three.js. */
export function toLocal(lon: number, lat: number): [number, number] {
  return [(lon - ORIGIN_LON) * M_PER_DEG_LON, -(lat - ORIGIN_LAT) * M_PER_DEG_LAT];
}

/** Inverse of toLocal: local metres [x, z] back to [lon, lat]. */
export function toLonLat(x: number, z: number): [number, number] {
  return [ORIGIN_LON + x / M_PER_DEG_LON, ORIGIN_LAT - z / M_PER_DEG_LAT];
}
