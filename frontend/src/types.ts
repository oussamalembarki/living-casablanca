export interface GeoGeometry {
  type: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  coordinates: any;
}
export interface GeoFeature {
  id?: string | number;
  geometry: GeoGeometry | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  properties: Record<string, any> | null;
}
export interface GeoCollection {
  type: 'FeatureCollection';
  features: GeoFeature[];
}
