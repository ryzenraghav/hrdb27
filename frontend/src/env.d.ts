/// <reference types="vite/client" />

// Public VITE_* variables this app reads (see src/lib/config.ts and .env.example).
interface ImportMetaEnv {
  readonly VITE_GOOGLE_CLIENT_ID?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
