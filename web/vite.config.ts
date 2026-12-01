import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { readFileSync } from 'node:fs';

// The API lives in server/. For development and verification it is the mock in sample/server.mjs.
const api = `http://127.0.0.1:${process.env.FORJA_API_PORT || process.env.MOCK_PORT || 8787}`;
const proxy = {
  '/api': { target: api, changeOrigin: false },
  '/ws': { target: api, ws: true, changeOrigin: false },
  '/pages': { target: api, changeOrigin: false },
};

/**
 * `vite build --mode maqueta`: a static demo of the board served under /maqueta/. The API, the terminal
 * and the build watcher are replaced by in-browser fakes (src/maqueta/), and its data is generated at
 * build time from the JSON file named by MAQUETA_DATA (read-only, outside the repository). The
 * generated seed lands only in dist-maqueta/, which git ignores.
 */
function maqueta(): Plugin {
  const src = path.resolve(__dirname, 'src');
  const swap: Record<string, string> = {
    [path.join(src, 'api.ts')]: path.join(src, 'maqueta', 'api.ts'),
    [path.join(src, 'components', 'TerminalView.tsx')]: path.join(src, 'maqueta', 'TerminalView.tsx'),
  };
  return {
    name: 'forja-maqueta',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || importer.includes(`${path.sep}maqueta${path.sep}`)) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      const to = resolved && swap[resolved.id];
      return to ?? null;
    },
    async generateBundle() {
      const file = process.env.MAQUETA_DATA;
      if (!file) this.error('MAQUETA_DATA must name the data JSON (absolute path, outside the repository).');
      const { buildSeed } = await import('./scripts/maqueta-seed.mjs');
      const { seed, pages } = buildSeed(JSON.parse(readFileSync(file!, 'utf8')));
      this.emitFile({ type: 'asset', fileName: 'maqueta-seed.json', source: JSON.stringify(seed) });
      for (const [name, html] of Object.entries(pages as Record<string, string>)) this.emitFile({ type: 'asset', fileName: `pages/${name}`, source: html });
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), ...(mode === 'maqueta' ? [maqueta()] : [])],
  ...(mode === 'maqueta' ? { base: '/maqueta/' } : {}),
  server: { host: '127.0.0.1', port: Number(process.env.PORT || 5173), proxy },
  preview: { host: '127.0.0.1', port: Number(process.env.PORT || 4173), proxy },
  build: { target: 'es2022', sourcemap: false, ...(mode === 'maqueta' ? { outDir: 'dist-maqueta', emptyOutDir: true } : {}) },
}));
