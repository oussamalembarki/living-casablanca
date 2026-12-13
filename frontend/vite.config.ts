import { defineConfig, type Plugin } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** GeoJSON produced by fetch_casa_data.py lives next to frontend/, in ../data */
const dataDir = path.resolve(here, '../data');

/**
 * Serves ../data/*.geojson at /data/* in `vite dev` and `vite preview`,
 * and copies them to dist/data/ on `vite build`. No duplicate copies in the repo.
 */
function serveDataDir(): Plugin {
  const handler = (
    req: { url?: string },
    res: import('node:http').ServerResponse,
    next: () => void,
  ) => {
    const url = (req.url ?? '').split('?')[0];
    if (!url.startsWith('/data/')) return next();
    const name = path.basename(decodeURIComponent(url.slice('/data/'.length)));
    if (!name.endsWith('.geojson')) return next();
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(`${name} not found in ${dataDir}. Run fetch_casa_data.py first.`);
      return;
    }
    res.setHeader('Content-Type', 'application/geo+json');
    res.setHeader('Cache-Control', 'no-cache');
    fs.createReadStream(file).pipe(res);
  };

  return {
    name: 'serve-data-dir',
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    },
    generateBundle() {
      if (!fs.existsSync(dataDir)) {
        this.warn(`Data folder not found: ${dataDir}`);
        return;
      }
      for (const f of fs.readdirSync(dataDir)) {
        if (!f.endsWith('.geojson')) continue;
        this.emitFile({
          type: 'asset',
          fileName: `data/${f}`,
          source: fs.readFileSync(path.join(dataDir, f)),
        });
      }
    },
  };
}

export default defineConfig({
  plugins: [serveDataDir()],
  build: { chunkSizeWarningLimit: 1200 },
});
