import { execSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'

/**
 * Makes the app's LLM chain, loaded after this call, run on Vertex alone, with the caller's own
 * token (VERTEX_ACCESS_TOKEN, else `gcloud auth print-access-token`), billed to
 * GOOGLE_VERTEX_PROJECT_ID. Call it before the first import from `src/`.
 */
export function runOnVertexOnly(): void {
  if (!process.env.GOOGLE_VERTEX_PROJECT_ID) throw new Error('set GOOGLE_VERTEX_PROJECT_ID (the Vertex project to bill)')
  process.env.SKIP_ENV_VALIDATION = '1'
  process.env.LOG_LEVEL ??= 'silent'
  for (const k of ['GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'OLLAMA_BASE_URL', 'ORACLE_URL', 'ORACLE_API_KEY', 'LLM_STAGE_MODELS', 'TELEGRAM_BOT_TOKEN']) {
    delete process.env[k]
  }
  process.env.GOOGLE_VERTEX_CLIENT_EMAIL = 'eval@local.invalid'
  process.env.GOOGLE_VERTEX_PRIVATE_KEY = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey
  process.env.GOOGLE_VERTEX_LOCATION = 'global'

  const token = process.env.VERTEX_ACCESS_TOKEN
    || execSync('gcloud auth print-access-token', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: token, expires_in: 3000 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return realFetch(input, init)
  }) as typeof fetch
}
