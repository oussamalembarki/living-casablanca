/** Shared constants for the Casablanca viewer. */
export const ORIGIN_LAT = 33.6085;
export const ORIGIN_LON = -7.6327;

/** Half-size (m) of the ground/ocean world. Fog hides the edge. */
export const WORLD_HALF = 40_000;

export interface Landmark {
  id: string;
  name: string;
  lat: number;
  lon: number;
  /** Radius (m) of the accent zone around the landmark. */
  radius: number;
  /** Accent colour (sRGB hex). */
  color: string;
  /** OSM footprints (and trees) within this radius (m) are dropped: a hand-built hero mesh replaces them. */
  clearRadius: number;
}

/** Renderer pixel-ratio ceiling. The adaptive governor in main.ts never goes above this. */
export const MAX_PIXEL_RATIO = 1.5;

export const LANDMARKS: Landmark[] = [
  { id: 'mosque', name: 'Hassan II Mosque', lat: 33.6085, lon: -7.6327, radius: 380, color: '#2dd4bf', clearRadius: 190 },
  { id: 'twin', name: 'Twin Center', lat: 33.5867, lon: -7.6321, radius: 450, color: '#fbbf24', clearRadius: 60 },
  { id: 'cfc', name: 'Casablanca Finance City', lat: 33.5535, lon: -7.663, radius: 700, color: '#a78bfa', clearRadius: 55 },
];

export interface CameraPreset {
  id: string;
  label: string;
  lat: number;
  lon: number;
  /** Distance from target (m). */
  distance: number;
  /** Compass bearing from the target towards the camera, degrees (0 = N, 90 = E). */
  bearing: number;
  /** Elevation angle above the horizon, degrees. */
  pitch: number;
}

export const PRESETS: CameraPreset[] = [
  { id: 'overview', label: 'Overview', lat: 33.585, lon: -7.62, distance: 13_000, bearing: 140, pitch: 38 },
  { id: 'port', label: 'Port of Casablanca', lat: 33.6025, lon: -7.61, distance: 1_500, bearing: 165, pitch: 30 },
  { id: 'mosque', label: 'Hassan II Mosque', lat: 33.6085, lon: -7.6327, distance: 900, bearing: 160, pitch: 22 },
  { id: 'twin', label: 'Downtown / Twin Center', lat: 33.5867, lon: -7.6321, distance: 800, bearing: 200, pitch: 20 },
  { id: 'cfc', label: 'CFC', lat: 33.5535, lon: -7.663, distance: 700, bearing: 150, pitch: 22 },
];

/** A point known to be on land (Twin Center) used to sanity-check the coastline polygon. */
export const LAND_CHECK = { lat: 33.5867, lon: -7.6321 };
