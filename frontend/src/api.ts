export interface GraphApiConfig {
  /** Base URL for the graph API (e.g. `/apps/graph` or `''` for standalone). */
  baseUrl?: string
  /** Returns a bearer token for authenticated backends, or `null` when unauthenticated. */
  getToken?: () => Promise<string | null>
  /** Optional hook invoked when the API returns 401 or 403. */
  onAuthError?: (status: number) => void
}

let apiConfig: GraphApiConfig = {}

/** Configure base URL, token provider, and auth-error callback for graph API requests. */
export function configureGraphApi(config: GraphApiConfig): void {
  if (config.baseUrl !== undefined) apiConfig.baseUrl = config.baseUrl
  if (config.getToken !== undefined) apiConfig.getToken = config.getToken
  if (config.onAuthError !== undefined) apiConfig.onAuthError = config.onAuthError
}

export function apiUrl(path: string, params?: Record<string, string>): string {
  const clean = path.replace(/^\/+/, '')
  const base = apiConfig.baseUrl
    ? new URL(apiConfig.baseUrl.replace(/\/+$/, '') + '/', location.origin)
    : new URL(document.baseURI)
  const url = new URL(clean, base)
  for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v)
  return url.href
}

/** Fetch a graph API endpoint with optional bearer token and auth-error notification. */
export async function apiFetch(
  path: string,
  params?: Record<string, string>,
  init?: RequestInit,
): Promise<Response> {
  const headers = new Headers(init?.headers)
  const token = await apiConfig.getToken?.()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(apiUrl(path, params), { ...init, headers })
  if (res.status === 401 || res.status === 403) {
    apiConfig.onAuthError?.(res.status)
  }
  return res
}
