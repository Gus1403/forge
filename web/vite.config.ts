import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The API lives in server/. For development and verification it is the mock in mock/server.mjs.
const api = `http://127.0.0.1:${process.env.FORJA_API_PORT || process.env.MOCK_PORT || 8787}`;
const proxy = {
  '/api': { target: api, changeOrigin: false },
  '/ws': { target: api, ws: true, changeOrigin: false },
};

export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', port: Number(process.env.PORT || 5173), proxy },
  preview: { host: '127.0.0.1', port: Number(process.env.PORT || 4173), proxy },
  build: { target: 'es2022', sourcemap: false },
});
