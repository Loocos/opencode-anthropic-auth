import { afterEach, describe, expect, mock, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import type { Plugin } from '@opencode/plugin'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { setupV2 } from '../v2/index.ts'
import { projectScope } from '../v2/project.ts'
import { createFakeContext, httpRequestEvent } from './fixtures/v2-context.ts'

const originalFetch = globalThis.fetch
const company = resolve('company')
const cleanups: Plugin.Cleanup[] = []
afterEach(async () => {
  globalThis.fetch = originalFetch
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function value(token: string) {
  return {
    type: 'oauth' as const,
    access: token,
    refresh: `refresh-${token}`,
    methodID: 'oauth',
    expires: Date.now() + 3600000,
  }
}

function project(root: string) {
  const fake = createFakeContext({
    projectOnlyRoots: [company],
    importV1Accounts: false,
  })
  const ctx = fake.ctx as unknown as Plugin.Context
  fake.ctx.location.project.directory = root
  fake.ctx.location.project.canonical = root
  fake.ctx.location.directory = join(root, 'src')
  const scope = projectScope(ctx.location, [company])
  const providers = new Map()
  return {
    ...fake,
    scope,
    async start() {
      cleanups.push(await setupV2(ctx))
      for (const transform of fake.providerTransforms) {
        transform({
          remove: (id: string) => providers.delete(id),
          get: (id: string) => ({
            provider: {
              id,
              headers: { 'chatgpt-account-id': 'global' },
              settings: { apiKey: 'global' },
            },
            models: new Map(),
            sourceConnection: { id: 'global' },
          }),
          add: (record: { info: { id: string } }) =>
            providers.set(record.info.id, record),
        })
      }
      return providers
    },
  }
}

describe('OpenCode V2 project subscriptions', () => {
  test('two worktrees with the same project ID get different login slots; subdirectories share the worktree slot', () => {
    const a = project(join(company, 'first'))
    const b = project(join(company, 'second'))
    expect(a.scope.required).toBe(true)
    expect(a.scope.openai).not.toBe(b.scope.openai)
    expect(a.scope.anthropic).not.toBe(b.scope.anthropic)
    a.ctx.location.directory = join(company, 'first', 'lib')
    expect(
      projectScope(a.ctx.location as Plugin.Context['location'], [company]),
    ).toEqual(a.scope)
    expect(project(`${company}-unrelated`).scope.required).toBe(false)
  })

  test('company roots do not use global keys before the first project login', async () => {
    const app = project(company)
    app.addCredential('anthropic', value('global'), 'global')
    app.addCredential('openai', value('global'), 'global')
    const providers = await app.start()
    for (const id of ['openai', 'anthropic'] as const) {
      const { info, sourceConnection } = providers.get(id)
      expect(info.integrationID).toBe(app.scope[id])
      expect(info.activation).toBe('auto')
      expect(info.settings.apiKey).toBeUndefined()
      expect(info.headers).toEqual({})
      expect(sourceConnection).toBeUndefined()
    }
    await expect(
      app.hooks.get('http.request')!(httpRequestEvent({})),
    ).rejects.toThrow('this project only')
    await expect(
      app.hooks.get('model.request')!({ headers: {} }),
    ).rejects.toThrow('this project only')
    expect(app.activate).not.toHaveBeenCalled()
  })

  test('a pinned Claude account cannot fail over or promote another company on HTTP 429', async () => {
    const app = project(resolve('personal'))
    app.addCredential('anthropic', value('global'), 'global')
    app.addCredential(app.scope.anthropic, value('project'), 'company')
    const providers = await app.start()
    expect(providers.get('anthropic').info.integrationID).toBe(
      app.scope.anthropic,
    )
    expect(providers.has('openai')).toBe(false)
    const sent: string[] = []
    globalThis.fetch = mock(async (_input, init: RequestInit) => {
      sent.push(new Headers(init.headers).get('authorization') ?? '')
      return new Response('limited', { status: 429 })
    }) as unknown as typeof fetch
    const event = httpRequestEvent({})
    await app.hooks.get('http.request')!(event)
    expect(event.response?.status).toBe(429)
    expect(sent).toEqual(['Bearer project'])
    expect(app.activate).not.toHaveBeenCalled()
  })

  test('project ChatGPT validates the loopback state, PKCE and signed identity, then refreshes its own login', async () => {
    const app = project(company)
    const global = app.addCredential('openai', value('global'), 'global')
    await app.start()
    const method = app.findMethod(app.scope.openai, 'chatgpt-token-sharing')!
    const auth = await method.authorize!({})
    const params = new URL(auth.url).searchParams
    const redirect = params.get('redirect_uri')!
    const { privateKey, publicKey } = await generateKeyPair('RS256')
    const jwk = await exportJWK(publicKey)
    const token = await new SignJWT({
      nonce: params.get('nonce'),
      email: 'project@example.com',
    })
      .setProtectedHeader({ alg: 'RS256' })
      .setAudience('client')
      .setIssuer('https://auth.openai.com')
      .setSubject('project')
      .setExpirationTime('1h')
      .sign(privateKey)
    globalThis.fetch = mock(async (input, init: RequestInit) => {
      if (String(input).endsWith('/.well-known/jwks.json'))
        return Response.json({ keys: [jwk] })
      expect(String(input)).toBe(
        'https://auth.openai.com/api/accounts/oauth/token',
      )
      const form = init.body as URLSearchParams
      expect(form.get('client_id')).toBe('client')
      if (form.get('grant_type') === 'refresh_token') {
        expect(form.get('refresh_token')).toBe('local-refresh')
        return Response.json({
          access_token: 'rotated',
          refresh_token: 'new-refresh',
        })
      }
      const challenge = createHash('sha256')
        .update(form.get('code_verifier')!)
        .digest('base64url')
      expect(challenge).toBe(params.get('code_challenge')!)
      return Response.json({
        access_token: 'local',
        refresh_token: 'local-refresh',
        id_token: token,
        scope: 'chatgpt.tokens.use.direct',
      })
    }) as unknown as typeof fetch
    const invalid = await originalFetch(
      `${redirect}?state=wrong&code=x&client_id=client`,
    )
    expect(invalid.status).toBe(400)
    await originalFetch(
      `${redirect}?state=${params.get('state')}&code=x&client_id=client`,
    )
    const credential = await auth.callback
    app.addCredential(app.scope.openai, credential, 'company')
    expect(method.label!(credential)).toBe('project@example.com')
    expect(await method.refresh!(credential)).toMatchObject({
      access: 'rotated',
      refresh: 'new-refresh',
    })
    expect(app.activeCredential('openai')).toBe(global)
    const request = {
      sessionID: 'session',
      baseURL: 'https://chatgpt.com/backend-api/codex',
      headers: { 'ChatGPT-Account-Id': 'other' },
    }
    await app.hooks.get('model.request')!(request)
    expect(request.baseURL).toBe('https://api.openai.com/v1')
    expect(request.headers).not.toHaveProperty('ChatGPT-Account-Id')
  })
})
