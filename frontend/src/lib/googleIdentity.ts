// Google Identity Services (GIS): Google's own sign-in library, loaded from Google as a script
// only when the sign-in page needs it. No npm package is involved.
// GIS hands the page an ID token ("credential"); we pass it straight to POST /auth/google and
// never store it.

const GSI_SRC = 'https://accounts.google.com/gsi/client'

interface CredentialResponse {
  credential?: string
}

interface IdConfiguration {
  client_id: string
  callback: (response: CredentialResponse) => void
  auto_select?: boolean
  cancel_on_tap_outside?: boolean
  ux_mode?: 'popup' | 'redirect'
  context?: 'signin' | 'signup' | 'use'
  itp_support?: boolean
}

export interface GoogleButtonOptions {
  type?: 'standard' | 'icon'
  theme?: 'outline' | 'filled_blue' | 'filled_black'
  size?: 'large' | 'medium' | 'small'
  text?: 'signin_with' | 'signup_with' | 'continue_with' | 'signin'
  shape?: 'rectangular' | 'pill' | 'circle' | 'square'
  logo_alignment?: 'left' | 'center'
  width?: number
}

interface GoogleAccountsId {
  initialize(config: IdConfiguration): void
  renderButton(parent: HTMLElement, options: GoogleButtonOptions): void
  disableAutoSelect(): void
}

declare global {
  interface Window {
    google?: { accounts?: { id?: GoogleAccountsId } }
  }
}

function loadedApi(): GoogleAccountsId | undefined {
  return window.google?.accounts?.id
}

let loading: Promise<GoogleAccountsId> | null = null

/** Load the GIS script once. A failed load can be retried. */
function loadGoogleIdentity(): Promise<GoogleAccountsId> {
  const ready = loadedApi()
  if (ready) return Promise.resolve(ready)
  if (loading) return loading

  const script = document.createElement('script')
  script.src = GSI_SRC
  script.async = true
  loading = new Promise<GoogleAccountsId>((resolve, reject) => {
    script.onload = () => {
      const api = loadedApi()
      if (api) resolve(api)
      else reject(new Error('Google Sign-In did not start.'))
    }
    script.onerror = () => reject(new Error('Could not load Google Sign-In. Check your connection and try again.'))
    document.head.appendChild(script)
  }).catch((e: unknown) => {
    loading = null
    script.remove()
    throw e
  })
  return loading
}

// GIS should be initialised once per page; the current sign-in page's handler is swapped in.
let initializedFor: string | null = null
let currentHandler: ((credential: string | undefined) => void) | null = null

/** Load GIS, initialise it for this client id and draw Google's button into `parent`. */
export async function renderGoogleSignInButton(
  parent: HTMLElement,
  clientId: string,
  onCredential: (credential: string | undefined) => void,
  options: GoogleButtonOptions,
): Promise<void> {
  const api = await loadGoogleIdentity()
  currentHandler = onCredential
  if (initializedFor !== clientId) {
    api.initialize({
      client_id: clientId,
      callback: (response) => currentHandler?.(response.credential),
      auto_select: false,
      ux_mode: 'popup',
      context: 'signin',
      itp_support: true,
    })
    initializedFor = clientId
  }
  api.renderButton(parent, options)
}

/** Stop delivering credentials to a sign-in page that has gone away. */
export function releaseGoogleSignIn(onCredential: (credential: string | undefined) => void): void {
  if (currentHandler === onCredential) currentHandler = null
}

/** After signing out, stop Google from picking the same account automatically. */
export function disableGoogleAutoSelect(): void {
  loadedApi()?.disableAutoSelect()
}
