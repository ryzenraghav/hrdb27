import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

// Vite = the tool that runs our app while we code (npm run dev) and builds it for production.
// Plugins: react() understands JSX, tailwindcss() turns Tailwind class names into real CSS.

// Where the HRDB backend listens in development: backend/src/config/env.ts defaults to
// HOST=127.0.0.1, PORT=3000. Set HRDB_BACKEND_ORIGIN to point somewhere else.
// 127.0.0.1 (not "localhost") because the backend binds IPv4 only.
const backend = process.env.HRDB_BACKEND_ORIGIN ?? 'http://127.0.0.1:3000'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // The backend only accepts POST/PATCH/DELETE from allowed origins; its development default is
    // http://localhost:5173 and http://127.0.0.1:5173. strictPort stops Vite from quietly moving to
    // another port, which would make every change request fail with origin_not_allowed.
    port: 5173,
    strictPort: true,
    // Same-origin proxy: the browser only ever talks to Vite, so the session cookie
    // (SameSite=Strict, HttpOnly) and the Origin header work without any CORS setup.
    // The Host header is left as the browser sent it (no changeOrigin).
    proxy: {
      '/api/': { target: backend },
      '/auth/': { target: backend },
    },
  },
})
