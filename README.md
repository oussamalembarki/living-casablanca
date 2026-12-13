# Living Casablanca

**A 3D geospatial visualization of Casablanca, Morocco.**

Living Casablanca is a project that uses OpenStreetMap data to build an interactive 3D representation of Casablanca.

It combines a Python-based data extraction pipeline with a renderer built using Three.js and TypeScript. The current implementation focuses on buildings, roads, rail infrastructure, the port, and selected architectural landmarks.

Inspired by [Living DC](https://github.com/ankitbadatala/living-dc) and [Living Boston](https://github.com/philanderson/living-boston).

## Features

### Geospatial data

The project includes a Python pipeline built with `pyosmium` to extract and process data from Geofabrik's Morocco OpenStreetMap extract.

Current dataset:
- 18,862 building footprints.
- 3,982 road segments.
- 642 rail geometries covering Casa Tramway and ONCF.
- Port basins and docks.

### 3D rendering

- Geographic coordinates converted into a local metric projection centered on Casablanca (`33.6085° N, -7.6327° W`).
- Buildings rendered as extruded geometries, divided into spatial tiles.
- Procedurally generated window grids.
- Custom models of the Hassan II Mosque, Twin Center, and CFC Tower.
- Instanced 3D trees and port container cranes.
- Shader-based rendering for roads and transit lines.
- Camera presets and an on-screen interface.

## Tech Stack

- **Frontend:** TypeScript, Three.js, Vite.
- **Data processing:** Python, pyosmium.
- **Geographic data:** OpenStreetMap, Geofabrik.
- **Rendering:** WebGL shaders, instanced geometry.

## Roadmap

- [x] Extract and process OpenStreetMap data.
- [x] Generate building, road, rail, and port datasets.
- [x] Build the Three.js renderer.
- [x] Add selected architectural landmarks and scene elements.
- [ ] Improve coastal geometry and landmass boundaries.
- [ ] Optimize rendering performance.
- [ ] Integrate external data sources:
  - AISStream.io for maritime vessel positions.
  - OpenSky Network for aircraft positions around Casablanca Mohammed V International Airport.
  - Open-Meteo for weather data.
  - Casa Tramway schedules for simulated vehicle positions.

The external data integrations listed above are planned and are not part of the current implementation.

## Getting Started

### Requirements

- Node.js and npm.
- Python 3.

### Clone the repository

```bash
git clone https://github.com/oussamalembarki/living-casablanca.git
cd living-casablanca
```

### Run the frontend

```bash
cd frontend
npm install
npm run dev
```

### Regenerate the geospatial data (optional)

Run these commands from the project root:

```bash
pip install osmium
python fetch_casa_data.py
```

## Data Sources and Acknowledgements

- Geographic data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright).
- OSM extracts provided by [Geofabrik](https://download.geofabrik.de/).
- Inspired by [Living Boston](https://github.com/philanderson/living-boston) and [Living DC](https://github.com/ankitbadatala/living-dc).