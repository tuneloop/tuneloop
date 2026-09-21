import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url))

export default defineConfig({
  root: r('.'),
  // The server mounts the bundle under /client/, so every asset URL has to
  // carry that prefix. `index.html` itself is served from `/` by the SPA
  // fallback, which works because the references inside it are absolute.
  base: '/client/',
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': r('./src') },
  },
  build: {
    outDir: r('../../dist/client'),
    emptyOutDir: true,
  },
  server: {
    // `pnpm dev:web` runs Vite for hot reload and proxies the API to the
    // Fastify process, so the two halves are developed together without a
    // build step between every edit.
    proxy: { '/api': 'http://127.0.0.1:4400' },
  },
})
