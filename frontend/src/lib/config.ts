// Public build-time settings. Vite copies VITE_* variables into the browser bundle, so only
// values that are safe to publish belong here. Server settings (backend/.env) never do.

/**
 * The OAuth client id Google Sign-In runs under (public by design). Must be the same client id
 * the backend verifies tokens against (its GOOGLE_CLIENT_ID). Set it in frontend/.env.local.
 * null when missing, so the sign-in page can say so instead of showing a broken button.
 */
export const GOOGLE_CLIENT_ID: string | null = readString(import.meta.env.VITE_GOOGLE_CLIENT_ID)

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}
