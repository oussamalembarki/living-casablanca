import * as THREE from 'three';
import { linesOf, projectCoords, type Pt } from '../geo';
import type { GeoCollection } from '../types';

export interface LineStyle {
  color: string;
  /** Real-world ribbon width in metres (what you see when zoomed in). */
  meters: number;
  /** Floor width in CSS pixels so the line never vanishes when zoomed out. */
  minPx: number;
  opacity?: number;
  /** Optional additive glow drawn underneath the core. */
  halo?: { meters: number; minPx: number; opacity: number };
}

export interface LineLayer {
  group: THREE.Group;
  counts: Record<string, number>;
}

/**
 * Shared by every ribbon material: metres-per-pixel per unit of view depth
 * (2 * tan(fov / 2) / viewportHeight). main.ts updates it on resize.
 */
export const linePx = { value: 0.001 };

const vertexShader = /* glsl */ `
  #include <common>
  #include <fog_pars_vertex>
  #include <logdepthbuf_pars_vertex>
  attribute vec2 aN;
  attribute float aSide;
  uniform float uMeters;
  uniform float uMinPx;
  uniform float uPxScale;
  varying float vSide;
  void main() {
    float depth = -(modelViewMatrix * vec4(position, 1.0)).z;
    float w = max(uMeters, uMinPx * uPxScale * depth);
    vec3 p = position + vec3(aN.x, 0.0, aN.y) * (aSide * 0.5 * w);
    vSide = aSide;
    vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    #include <logdepthbuf_vertex>
    #include <fog_vertex>
  }
`;

const fragmentShader = /* glsl */ `
  #include <common>
  #include <fog_pars_fragment>
  #include <logdepthbuf_pars_fragment>
  uniform vec3 uColor;
  uniform float uOpacity;
  uniform float uGlow;
  varying float vSide;
  void main() {
    #include <logdepthbuf_fragment>
    float a = abs(vSide);
    float alpha = uGlow > 0.5 ? exp(-3.4 * a * a) * uOpacity : (1.0 - smoothstep(0.5, 1.0, a)) * uOpacity;
    gl_FragColor = vec4(uColor, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }
`;

class Ribbon {
  pos: number[] = [];
  n: number[] = [];
  side: number[] = [];
  idx: number[] = [];
  empty() {
    return this.idx.length === 0;
  }
  add(raw: Pt[], y: number) {
    const pts: Pt[] = [];
    for (const p of raw) {
      const q = pts[pts.length - 1];
      if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.05) pts.push(p);
    }
    const m = pts.length;
    if (m < 2) return;
    const sn: Pt[] = [];
    for (let i = 0; i < m - 1; i++) {
      const dx = pts[i + 1][0] - pts[i][0];
      const dz = pts[i + 1][1] - pts[i][1];
      const l = Math.hypot(dx, dz) || 1;
      sn.push([-dz / l, dx / l]);
    }
    const base = this.pos.length / 3;
    for (let i = 0; i < m; i++) {
      let nx: number;
      let nz: number;
      if (i === 0) [nx, nz] = sn[0];
      else if (i === m - 1) [nx, nz] = sn[m - 2];
      else {
        const a = sn[i - 1];
        const b = sn[i];
        let ax = a[0] + b[0];
        let az = a[1] + b[1];
        const l = Math.hypot(ax, az) || 1;
        ax /= l;
        az /= l;
        const k = 1 / Math.max(ax * a[0] + az * a[1], 0.45); // miter, clamped on sharp turns
        nx = ax * k;
        nz = az * k;
      }
      for (const s of [-1, 1]) {
        this.pos.push(pts[i][0], y, pts[i][1]);
        this.n.push(nx, nz);
        this.side.push(s);
      }
    }
    for (let i = 0; i < m - 1; i++) {
      const a = base + i * 2;
      this.idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this.pos), 3));
    g.setAttribute('aN', new THREE.BufferAttribute(new Float32Array(this.n), 2));
    g.setAttribute('aSide', new THREE.BufferAttribute(new Float32Array(this.side), 1));
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(this.idx), 1));
    g.computeBoundingSphere();
    return g;
  }
}

function makeMaterial(color: string, meters: number, minPx: number, opacity: number, glow: boolean) {
  const uniforms = THREE.UniformsUtils.merge([
    THREE.UniformsLib.fog,
    {
      uColor: { value: new THREE.Color(color) },
      uOpacity: { value: opacity },
      uGlow: { value: glow ? 1 : 0 },
      uMeters: { value: meters },
      uMinPx: { value: minPx },
    },
  ]);
  uniforms.uPxScale = linePx;
  return new THREE.ShaderMaterial({
    uniforms,
    vertexShader,
    fragmentShader,
    fog: true,
    transparent: true,
    depthWrite: false,
    blending: glow ? THREE.AdditiveBlending : THREE.NormalBlending,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  });
}

/**
 * Draws features as flat ground ribbons: ONE mesh (one draw call) per class, plus one more for
 * its glow. Ribbon width is `meters` when close and widens in the vertex shader so it never
 * drops below `minPx` pixels. Much cheaper than screen-space fat lines (which spawn a quad
 * per segment through a heavy shader, twice when a halo is on).
 * `classify` returns a key present in `styles`, or null to skip the feature.
 */
export function createLineLayer(
  fc: GeoCollection,
  y: number,
  classify: (props: Record<string, unknown>) => string | null,
  styles: Record<string, LineStyle>,
  /** Set when coordinates are already local metres [x, z] rather than [lon, lat]. */
  alreadyLocal = false,
): LineLayer {
  const ribbons: Record<string, Ribbon> = {};
  const counts: Record<string, number> = {};
  for (const k of Object.keys(styles)) {
    ribbons[k] = new Ribbon();
    counts[k] = 0;
  }

  for (const f of fc.features) {
    const cls = classify((f.properties ?? {}) as Record<string, unknown>);
    if (!cls || !ribbons[cls]) continue;
    const before = ribbons[cls].idx.length;
    for (const line of linesOf(f.geometry)) {
      ribbons[cls].add(alreadyLocal ? (line as Pt[]) : projectCoords(line, false), y);
    }
    if (ribbons[cls].idx.length > before) counts[cls]++;
  }

  const group = new THREE.Group();
  // Lower-priority classes first so major roads sit on top.
  Object.keys(styles).forEach((k, i) => {
    const r = ribbons[k];
    if (r.empty()) return;
    const s = styles[k];
    const geo = r.geometry();
    if (s.halo) {
      const h = new THREE.Mesh(geo, makeMaterial(s.color, s.halo.meters, s.halo.minPx, s.halo.opacity, true));
      h.renderOrder = 1 + i;
      h.frustumCulled = false;
      group.add(h);
    }
    const core = new THREE.Mesh(geo, makeMaterial(s.color, s.meters, s.minPx, s.opacity ?? 1, false));
    core.renderOrder = 10 + i;
    core.frustumCulled = false;
    group.add(core);
  });
  return { group, counts };
}
