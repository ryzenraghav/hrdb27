import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

// Vite = the tool that runs our app while we code (npm run dev) and builds it for production.
// Plugins: react() understands JSX, tailwindcss() turns Tailwind class names into real CSS.
export default defineConfig({
  plugins: [react(), tailwindcss()],
})
