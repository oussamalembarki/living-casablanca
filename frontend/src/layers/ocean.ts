import * as THREE from 'three';
import { WORLD_HALF } from '../config';

const vertexShader = /* glsl */ `
  #include <common>
  #include <fog_pars_vertex>
  #include <logdepthbuf_pars_vertex>
  varying vec3 vWorld;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorld = wp.xyz;
    vec4 mvPosition = viewMatrix * wp;
    gl_Position = projectionMatrix * mvPosition;
    #include <logdepthbuf_vertex>
    #include <fog_vertex>
  }
`;

const fragmentShader = /* glsl */ `
  #include <common>
  #include <fog_pars_fragment>
  #include <logdepthbuf_pars_fragment>
  uniform float uTime;
  uniform vec3 uSunDir;
  uniform vec3 uDeep;
  uniform vec3 uSky;
  varying vec3 vWorld;

  // Sum of travelling sines -> surface slope (dx, dz). Wavelengths in metres.
  vec2 slope(vec2 p, float t, float fade) {
    vec2 s = vec2(0.0);
    vec2 d0 = normalize(vec2(0.8, 0.6));   float w0 = 6.2831853 / 70.0;
    vec2 d1 = normalize(vec2(0.3, 0.95));  float w1 = 6.2831853 / 38.0;
    vec2 d2 = normalize(vec2(-0.6, 0.8));  float w2 = 6.2831853 / 19.0;
    vec2 d3 = normalize(vec2(0.95, -0.2)); float w3 = 6.2831853 / 9.0;
    s += d0 * cos(dot(d0, p) * w0 + t * 0.9) * w0 * 1.6;
    s += d1 * cos(dot(d1, p) * w1 + t * 1.2) * w1 * 1.0;
    s += d2 * cos(dot(d2, p) * w2 + t * 1.7) * w2 * 0.55 * fade;
    s += d3 * cos(dot(d3, p) * w3 + t * 2.3) * w3 * 0.3 * fade;
    return s;
  }

  void main() {
    #include <logdepthbuf_fragment>
    float dist = length(cameraPosition - vWorld);
    float fade = 1.0 - smoothstep(600.0, 4500.0, dist);
    vec2 sl = slope(vWorld.xz, uTime, fade) * mix(0.35, 1.0, fade);
    vec3 n = normalize(vec3(-sl.x, 1.0, -sl.y));
    vec3 V = normalize(cameraPosition - vWorld);
    float ndv = clamp(dot(n, V), 0.0, 1.0);
    float fres = pow(1.0 - ndv, 4.0);
    vec3 col = mix(uDeep, uSky, clamp(fres * 0.85, 0.0, 1.0));
    col += uDeep * 0.25 * max(dot(n, uSunDir), 0.0);
    vec3 R = reflect(-uSunDir, n);
    float spec = pow(max(dot(R, V), 0.0), 140.0);
    col += vec3(1.0, 0.93, 0.78) * spec * 0.9;
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }
`;

export interface Ocean {
  mesh: THREE.Mesh;
  update(timeSeconds: number): void;
}

export function createOcean(sunDir: THREE.Vector3): Ocean {
  const uniforms = THREE.UniformsUtils.merge([
    THREE.UniformsLib.fog,
    {
      uTime: { value: 0 },
      uSunDir: { value: sunDir.clone().normalize() },
      uDeep: { value: new THREE.Color('#06263f') },
      uSky: { value: new THREE.Color('#3f6f94') },
    },
  ]);
  const material = new THREE.ShaderMaterial({ uniforms, vertexShader, fragmentShader, fog: true });
  const geometry = new THREE.PlaneGeometry(WORLD_HALF * 2, WORLD_HALF * 2, 1, 1);
  geometry.rotateX(-Math.PI / 2);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.y = -0.3;
  mesh.name = 'ocean';
  return {
    mesh,
    update(t) {
      uniforms.uTime.value = t;
    },
  };
}
