import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { Plugin } from '@opencode/plugin'
import type { IntegrationOAuthMethodRegistration } from '@opencode/plugin/promise/integration'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { credentialEmail, type OAuthCredential } from './credentials.ts'

// OpenCode 2.6's ChatGPT token-sharing flow (not the legacy Codex API).
// The built-in method cannot be delegated to: OpenCode would store its result
// under the shared `openai` integration before the plugin could scope it.
const issuer = 'https://auth.openai.com'
export const OPENAI_RESOURCE = 'https://api.openai.com/v1'
const scope = 'chatgpt.tokens.use.direct'
const methodID = 'chatgpt-token-sharing'
const keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`))

async function tokenRequest(params: Record<string, string>) {
  const response = await fetch(`${issuer}/api/accounts/oauth/token`, {
    method: 'POST',
    body: new URLSearchParams({ ...params, resource: OPENAI_RESOURCE }),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok)
    throw new Error(`ChatGPT token request failed (${response.status})`)
  const tokens = (await response.json()) as {
    access_token: string
    refresh_token?: string
    expires_in?: number
    id_token?: string
    scope?: string
  }
  if (
    !tokens.access_token ||
    (tokens.scope && !tokens.scope.split(' ').includes(scope))
  ) {
    throw new Error('ChatGPT did not grant subscription access. Sign in again.')
  }
  return tokens
}

function credential(
  tokens: Awaited<ReturnType<typeof tokenRequest>>,
  clientID: string,
  email?: string,
  previous?: string,
): OAuthCredential {
  const refresh = tokens.refresh_token ?? previous
  if (!refresh) throw new Error('ChatGPT did not return a refresh token')
  return {
    type: 'oauth',
    methodID: methodID as OAuthCredential['methodID'],
    access: tokens.access_token,
    refresh,
    expires: Math.floor(Date.now() + (tokens.expires_in ?? 3600) * 1000),
    metadata: { clientID, ...(email ? { email } : {}) },
  }
}

function clientIDOf(value: OAuthCredential) {
  const id = value.metadata?.clientID
  if (!id || typeof id !== 'string')
    throw new Error('Reconnect ChatGPT for this project')
  return id
}

async function authorize(hostID: string, signal: AbortSignal) {
  const random = () => randomBytes(32).toString('base64url')
  const verifier = random()
  const state = random()
  const nonce = random()
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Could not start ChatGPT sign-in')
  const redirect = `http://127.0.0.1:${address.port}/auth/callback`
  const expiresAt = Date.now() + 5 * 60_000
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)])
  const received = new Promise<URLSearchParams>((resolve, reject) => {
    const abort = () =>
      reject(new Error('ChatGPT sign-in cancelled or timed out'))
    if (timeout.aborted) return abort()
    timeout.addEventListener('abort', abort, { once: true })
    server.on('request', (req, res) => {
      const url = URL.parse(req.url ?? '', redirect)
      if (
        req.method !== 'GET' ||
        url?.pathname !== '/auth/callback' ||
        url.searchParams.get('state') !== state
      ) {
        res.writeHead(400).end('Invalid ChatGPT callback')
        return
      }
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Cache-Control': 'no-store',
      })
      res.end('Return to OpenCode to check the sign-in result.')
      resolve(url.searchParams)
    })
  })
  const callback = received
    .finally(() => server.close())
    .then(async (params) => {
      const clientID = params.get('client_id')
      const code = params.get('code')
      if (!clientID || !code || params.has('error'))
        throw new Error('ChatGPT sign-in was not completed')
      const tokens = await tokenRequest({
        grant_type: 'authorization_code',
        client_id: clientID,
        code,
        code_verifier: verifier,
        redirect_uri: redirect,
      })
      if (!tokens.id_token || !tokens.scope?.split(' ').includes(scope)) {
        throw new Error('Sign in again and allow ChatGPT token sharing')
      }
      const { payload } = await jwtVerify(tokens.id_token, keys, {
        issuer,
        audience: clientID,
        algorithms: ['RS256'],
        requiredClaims: ['exp', 'nonce', 'sub'],
      })
      if (payload.nonce !== nonce || !payload.sub?.trim())
        throw new Error('Invalid ChatGPT identity')
      return credential(
        tokens,
        clientID,
        typeof payload.email === 'string' ? payload.email : undefined,
      )
    })
  const query = new URLSearchParams({
    client_id: 'dynamic_agent_client',
    agent_name_hint: 'OpenCode',
    ext_agent_host_id: hostID,
    response_type: 'code',
    redirect_uri: redirect,
    scope: `openid profile email offline_access resource.invoke ${scope}`,
    resource: OPENAI_RESOURCE,
    state,
    nonce,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  })
  return {
    mode: 'auto' as const,
    url: `${issuer}/api/accounts/authorize?${query}`,
    instructions:
      'In your browser, select the ChatGPT account for this project.',
    expiresAt,
    callback,
  }
}

export function chatGPTMethod(
  integrationID: string,
  storage: Plugin.Context['storage'],
  signal: AbortSignal,
): IntegrationOAuthMethodRegistration {
  return {
    integrationID,
    method: {
      id: methodID,
      type: 'oauth',
      label: 'Sign in with ChatGPT (this project only)',
    },
    label: credentialEmail,
    authorize: async () => {
      const key = `host:${integrationID}`
      const saved = await storage.get(key)
      const hostID =
        typeof saved === 'string' ? saved : `urn:uuid:${randomUUID()}`
      if (!saved) await storage.set(key, hostID)
      return authorize(hostID, signal)
    },
    refresh: async (value) => {
      const clientID = clientIDOf(value)
      const tokens = await tokenRequest({
        grant_type: 'refresh_token',
        client_id: clientID,
        refresh_token: value.refresh,
      })
      return credential(tokens, clientID, credentialEmail(value), value.refresh)
    },
    revoke: async (value) => {
      const response = await fetch(`${issuer}/api/accounts/oauth/revoke`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        body: new URLSearchParams({
          client_id: clientIDOf(value),
          token: value.refresh,
          token_type_hint: 'refresh_token',
        }),
      })
      if (!response.ok)
        throw new Error(`ChatGPT logout failed (${response.status})`)
    },
  }
}
