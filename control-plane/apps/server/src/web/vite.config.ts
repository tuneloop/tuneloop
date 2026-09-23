import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url))

/**
 * The dev server's copy of the server's SPA fallback (`app.ts`'s not-found
 * handler). The app's routes are `/routing`, `/publish`, ... with no `/client/`
 * prefix, so a reload or a pasted link on one of them asks Vite for a path
 * outside `base` -- and Vite answers with its "did you mean /client/..." page.
 * Any page request outside `/client/` and `/api` gets index.html instead,
 * exactly as it does in production.
 */
function spaFallback(): Plugin {
  return {
    name: 'tuneloop-spa-fallback',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const url = req.url ?? '/'
        const isPage = req.method === 'GET' && (req.headers.accept ?? '').includes('text/html')
        if (isPage && !url.startsWith('/client/') && !url.startsWith('/api/')) {
          const query = url.indexOf('?')
          req.url = '/client/' + (query === -1 ? '' : url.slice(query))
        }
        next()
      })
    },
  }
}

export default defineConfig({
  root: r('.'),
  // The server mounts the bundle under /client/, so every asset URL has to
  // carry that prefix. `index.html` itself is served from `/` by the SPA
  // fallback, which works because the references inside it are absolute.
  base: '/client/',
  plugins: [react(), tailwindcss(), spaFallback()],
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
