# Casablanca 3D viewer

Vite + TypeScript + Three.js. Reads `../data/*.geojson` (made by `fetch_casa_data.py`).

```
npm install
npm run dev        # http://localhost:5173
npm run build      # outputs dist/ (data copied to dist/data/)
npm run preview
```

`vite.config.ts` serves `../data/*.geojson` at `/data/*` in dev and preview, and copies them into `dist/data/` on build.

## What's in the scene

- **White City buildings**: warm limestone ramp (#cbd5e1 to #f1f5f9), procedural lit-window bands on anything over 18 m, split into 2.5 km tiles so off-screen districts are culled.
- **Hero landmarks** (`src/layers/landmarks.ts`): Hassan II Mosque (stepped hall, instanced arcade, 210 m minaret, green beacon), Twin Center (2 x 115 m), CFC Tower (136 m tapered), 12 instanced port cranes placed on the quays of the `dock` polygons (falling back to `basin`). OSM footprints inside each landmark's `clearRadius` (`config.ts`) are dropped.
- **Trees** (`src/layers/trees.ts`): ~8,000 in one InstancedMesh, along primary/secondary/trunk avenues and the coastal promenade. Drop an optional `data/parks.geojson` (leisure=park/garden polygons) next to the other files and parks get trees too.
- **Performance**: no logarithmic depth buffer (adaptive near plane instead), pixel ratio capped at 1.5 with an adaptive governor (steps down to 1.0 if fps < 42), roads/rail drawn as flat ribbon meshes (one draw call per class) instead of screen-space fat lines.

Open the browser console after loading: it logs the landmass/coastline result, building stats, crane placement and tree counts.
