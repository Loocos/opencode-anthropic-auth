import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { AccountStore } from '../accounts'
import {
  CLAUDE_CODE_IDENTITY,
  CLIENT_ID,
  TOKEN_URL,
  USER_AGENT,
} from '../constants'
import * as entry from '../index'
import { TokenRefreshError } from '../refresh'
import { prefixToolNames } from '../transform'
import { Cooldowns } from '../v2/cooldowns'
import { DEAD_ACCOUNT_GRACE_MS, OAUTH_METHOD_ID } from '../v2/credentials'
import { IMPORT_STATE_KEY, importV1Accounts } from '../v2/import'
import { setupV2 } from '../v2/index'
import { orderCandidates } from '../v2/request'
import { createFakeContext, httpRequestEvent } from './fixtures/v2-context'

const originalFetch = globalThis.fetch
let storeDir: string
const originalAccountsPath = process.env.ANTHROPIC_ACCOUNTS_PATH

// Never touch the real V1 account pool.
beforeAll(() => {
  storeDir = mkdtempSync(join(tmpdir(), 'v2-accounts-'))
  process.env.ANTHROPIC_ACCOUNTS_PATH = join(storeDir, 'accounts.json')
})

beforeEach(() => {
  rmSync(join(storeDir, 'accounts.json'), { force: true })
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

afterAll(() => {
  if (originalAccountsPath === undefined) {
    delete process.env.ANTHROPIC_ACCOUNTS_PATH
  } else {
    process.env.ANTHROPIC_ACCOUNTS_PATH = originalAccountsPath
  }
  rmSync(storeDir, { recursive: true, force: true })
})

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function oauth(
  access: string,
  refresh: string,
  expiresIn = 3_600_000,
  email?: string,
) {
  return {
    type: 'oauth' as const,
    methodID: OAUTH_METHOD_ID,
    access,
    refresh,
    expires: Date.now() + expiresIn,
    ...(email ? { metadata: { email } } : {}),
  }
}

/** A fake V2 context with the plugin set up (no background V1 import). */
async function setup() {
  const fake = createFakeContext({ importV1Accounts: false })
  await setupV2(fake.ctx as any)
  const hook = fake.hooks.get('http.request')
  if (!hook) throw new Error('http.request hook not registered')
  return { ...fake, hook }
}

function sse(...events: string[]) {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(event))
      controller.close()
    },
  })
}

const REQUEST_BODY = {
  model: 'claude-sonnet-5-5',
  system: [
    {
      type: 'text',
      text: 'You are an AI agent running in OpenCode, a coding agent harness. Help the user accomplish their goals using the tools you have available.\n\n# Harness\n- Prefer parallelizing independent tool calls.',
    },
  ],
  tools: [{ name: 'bash', description: 'Run a command', input_schema: {} }],
  messages: [{ role: 'user', content: 'hi' }],
  stream: true,
}

describe('package entry (V1 + V2)', () => {
  test('default export is a V2 definition and a V1 module at once', () => {
    const plugin = entry.default
    expect(plugin.id).toBe('opencode-anthropic-auth-loocos')
    expect(plugin.setup).toBeFunction()
    expect(plugin.server).toBeFunction()
  })

  test('exposes no other exports (old V1 loaders call every export)', () => {
    expect(Object.keys(entry)).toEqual(['default'])
  })
})

describe('V2 setup', () => {
  test('registers the Claude Pro/Max sign-in on the anthropic integration', async () => {
    const { methods, hookOptions } = await setup()
    const method = methods.find((m) => m.method.id === OAUTH_METHOD_ID)
    expect(method?.integrationID).toBe('anthropic')
    expect(method?.method).toEqual({
      id: 'oauth',
      type: 'oauth',
      label: 'Claude Pro/Max',
    })
    expect(method?.refresh).toBeFunction()
    expect(hookOptions.get('http.request')).toEqual({ providerID: 'anthropic' })
  })

  test('sign-in uses the claude.ai code flow and stores the account email', async () => {
    const { findMethod } = await setup()
    const method = findMethod('anthropic', OAUTH_METHOD_ID)
    const authorization = await method!.authorize!({})
    expect(authorization.mode).toBe('code')
    const url = new URL(authorization.url)
    expect(url.origin).toBe('https://claude.ai')
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID)

    globalThis.fetch = mock((input: any) => {
      expect(urlOf(input)).toBe(TOKEN_URL)
      return Promise.resolve(
        new Response(
          JSON.stringify({
            access_token: 'new-access',
            refresh_token: 'new-refresh',
            expires_in: 28_800.5,
            account: { email_address: 'me@example.com' },
          }),
        ),
      )
    }) as unknown as typeof fetch

    const state = url.searchParams.get('state')
    const credential = await authorization.callback(`the-code#${state}`)
    expect(credential).toMatchObject({
      type: 'oauth',
      methodID: 'oauth',
      access: 'new-access',
      refresh: 'new-refresh',
      metadata: { email: 'me@example.com' },
    })
    // Credential.OAuth requires an integer expiry.
    expect(Number.isInteger(credential.expires)).toBe(true)
    expect(method!.label!(credential)).toBe('me@example.com')
  })

  test('sign-in rejects a code the token endpoint refuses', async () => {
    const { findMethod } = await setup()
    const authorization = await findMethod('anthropic', OAUTH_METHOD_ID)!
      .authorize!({})
    globalThis.fetch = mock(() =>
      Promise.resolve(new Response('bad', { status: 400 })),
    ) as unknown as typeof fetch
    const state = new URL(authorization.url).searchParams.get('state')
    await expect(authorization.callback(`bad#${state}`)).rejects.toThrow(
      'Claude sign-in failed',
    )
  })

  test('refresh rotates tokens and keeps the method and email', async () => {
    const { findMethod } = await setup()
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            access_token: 'rotated-access',
            refresh_token: 'rotated-refresh',
            expires_in: 3600,
          }),
        ),
      ),
    ) as unknown as typeof fetch
    const refreshed = await findMethod('anthropic', OAUTH_METHOD_ID)!.refresh!(
      oauth('old', 'old-refresh', -1000, 'me@example.com'),
    )
    expect(refreshed).toMatchObject({
      methodID: 'oauth',
      access: 'rotated-access',
      refresh: 'rotated-refresh',
      metadata: { email: 'me@example.com' },
    })
    expect(Number.isInteger(refreshed.expires)).toBe(true)
  })

  test('a dead refresh token fails only when there is no other account', async () => {
    const { findMethod, addCredential } = await setup()
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response('{"error":"invalid_grant"}', { status: 400 }),
      ),
    ) as unknown as typeof fetch
    const refresh = findMethod('anthropic', OAUTH_METHOD_ID)!.refresh!

    addCredential(
      'anthropic',
      oauth('a', 'dead-refresh', -1000),
      'a@example.com',
    )
    await expect(
      refresh(oauth('a', 'dead-refresh', -1000)),
    ).rejects.toBeInstanceOf(TokenRefreshError)

    // With a second account, the request must reach the failover hook instead.
    addCredential('anthropic', oauth('b', 'b-refresh'), 'b@example.com', false)
    const before = Date.now()
    const placeholder = await refresh(oauth('a', 'dead-refresh', -1000))
    expect(placeholder.refresh).toBe('dead-refresh')
    expect(placeholder.expires).toBeGreaterThanOrEqual(
      before + DEAD_ACCOUNT_GRACE_MS,
    )
  })

  test('zeroes Anthropic costs while a Claude sign-in is active', async () => {
    const fake = createFakeContext({ importV1Accounts: false })
    fake.addCredential('anthropic', oauth('a', 'r'), 'me@example.com')
    await setupV2(fake.ctx as any)
    const models = fake.applyModelTransforms([
      {
        providerID: 'anthropic',
        id: 'claude-sonnet-5-5',
        cost: [{ input: 3 }],
      },
      { providerID: 'openai', id: 'gpt', cost: [{ input: 1 }] },
    ])
    expect(models[0]?.cost).toEqual([])
    expect(models[1]?.cost).toEqual([{ input: 1 }])
  })

  test('keeps costs with an API key connection', async () => {
    const fake = createFakeContext({ importV1Accounts: false })
    fake.addCredential('anthropic', { type: 'key', key: 'sk-ant' }, 'API key')
    await setupV2(fake.ctx as any)
    const models = fake.applyModelTransforms([
      {
        providerID: 'anthropic',
        id: 'claude-sonnet-5-5',
        cost: [{ input: 3 }],
      },
    ])
    expect(models[0]?.cost).toEqual([{ input: 3 }])
  })
})

describe('V2 http.request hook', () => {
  test('leaves API key connections untouched', async () => {
    const { hook, addCredential } = await setup()
    addCredential('anthropic', { type: 'key', key: 'sk-ant' }, 'API key')
    const fetchMock = mock(() => Promise.resolve(new Response('{}')))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const event = httpRequestEvent(REQUEST_BODY)
    await hook(event)
    expect(event.response).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('sends the request as Claude Code and strips the tool prefix from the reply', async () => {
    const { hook, addCredential } = await setup()
    addCredential('anthropic', oauth('acc-1', 'ref-1'), 'me@example.com')

    let sent: { url: string; headers: Headers; body: any } | undefined
    globalThis.fetch = mock((input: any, init: any) => {
      sent = {
        url: urlOf(input),
        headers: init.headers as Headers,
        body: JSON.parse(init.body as string),
      }
      return Promise.resolve(
        new Response(
          sse(
            'event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"tool_use","name":"mcp_Bash"}}\n\n',
          ),
          {
            headers: {
              'content-type': 'text/event-stream',
              'content-length': '123',
            },
          },
        ),
      )
    }) as unknown as typeof fetch

    const event = httpRequestEvent(REQUEST_BODY)
    await hook(event)

    expect(sent?.url).toBe('https://api.anthropic.com/v1/messages?beta=true')
    expect(sent?.headers.get('authorization')).toBe('Bearer acc-1')
    expect(sent?.headers.get('anthropic-beta')).toContain('oauth-2025-04-20')
    expect(sent?.headers.get('user-agent')).toBe(USER_AGENT)
    expect(sent?.headers.get('x-api-key')).toBeNull()
    expect(sent?.headers.get('x-opencode-session-id')).toBeNull()
    expect(sent?.headers.get('x-opencode-project')).toBeNull()
    expect(sent?.headers.get('x-session-affinity')).toBeNull()

    const system = sent?.body.system as Array<{ text: string }>
    expect(system.some((block) => block.text === CLAUDE_CODE_IDENTITY)).toBe(
      true,
    )
    // V2's OpenCode identity paragraph is removed; the rest is kept.
    const joined = system.map((block) => block.text).join('\n')
    expect(joined).not.toContain('running in OpenCode')
    expect(joined).toContain('# Harness')
    expect(sent?.body.tools[0].name).toBe('mcp_Bash')

    expect(event.response).toBeDefined()
    expect(event.response?.headers.get('content-length')).toBeNull()
    const text = await event.response!.text()
    expect(text).toContain('"name": "bash"')
    expect(text).not.toContain('mcp_Bash')
  })

  test('fails over to the next account on 429, cools it down and promotes the working one', async () => {
    const { hook, addCredential, activate, activeCredential } = await setup()
    const second = addCredential(
      'anthropic',
      oauth('acc-2', 'ref-2'),
      'two@example.com',
    )
    const first = addCredential(
      'anthropic',
      oauth('acc-1', 'ref-1'),
      'one@example.com',
    )

    const tried: string[] = []
    globalThis.fetch = mock((_input: any, init: any) => {
      const auth = (init.headers as Headers).get('authorization') ?? ''
      tried.push(auth)
      if (auth === 'Bearer acc-1') {
        return Promise.resolve(
          new Response('{"type":"error"}', {
            status: 429,
            headers: { 'retry-after': '120' },
          }),
        )
      }
      return Promise.resolve(new Response('{"ok":true}'))
    }) as unknown as typeof fetch

    const event = httpRequestEvent(REQUEST_BODY)
    await hook(event)

    expect(tried).toEqual(['Bearer acc-1', 'Bearer acc-2'])
    expect(event.response?.status).toBe(200)
    expect(activate).toHaveBeenCalledWith({ credentialID: second.id })
    expect(activeCredential()?.id).toBe(second.id)

    // Next request: the cooling account is no longer tried first.
    tried.length = 0
    const next = httpRequestEvent(REQUEST_BODY)
    await hook(next)
    expect(tried).toEqual(['Bearer acc-2'])
    expect(first.active).toBe(false)
  })

  test('returns the genuine error when every account is exhausted', async () => {
    const { hook, addCredential } = await setup()
    addCredential('anthropic', oauth('acc-2', 'ref-2'), 'two@example.com')
    addCredential('anthropic', oauth('acc-1', 'ref-1'), 'one@example.com')
    globalThis.fetch = mock(() =>
      Promise.resolve(new Response('{"type":"error"}', { status: 429 })),
    ) as unknown as typeof fetch

    const event = httpRequestEvent(REQUEST_BODY)
    await hook(event)
    expect(event.response?.status).toBe(429)
    expect(await event.response?.text()).toBe('{"type":"error"}')
  })

  test('fails over when a 200 stream opens with a usage-limit error event', async () => {
    const { hook, addCredential } = await setup()
    addCredential('anthropic', oauth('acc-2', 'ref-2'), 'two@example.com')
    addCredential('anthropic', oauth('acc-1', 'ref-1'), 'one@example.com')
    globalThis.fetch = mock((_input: any, init: any) => {
      const auth = (init.headers as Headers).get('authorization')
      const body =
        auth === 'Bearer acc-1'
          ? 'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"usage limit exceeded"}}\n\n'
          : 'event: message_start\ndata: {"type":"message_start"}\n\nevent: content_block_start\ndata: {"type":"content_block_start"}\n\n'
      return Promise.resolve(
        new Response(sse(body), {
          headers: { 'content-type': 'text/event-stream' },
        }),
      )
    }) as unknown as typeof fetch

    const event = httpRequestEvent(REQUEST_BODY)
    await hook(event)
    const text = await event.response!.text()
    expect(text).toContain('message_start')
    expect(text).not.toContain('rate_limit_error')
  })

  test('uses the token OpenCode refreshes through the plugin', async () => {
    const { hook, addCredential, credentials } = await setup()
    addCredential(
      'anthropic',
      oauth('expired', 'ref-1', -1000),
      'one@example.com',
    )
    const auths: string[] = []
    globalThis.fetch = mock((input: any, init: any) => {
      if (urlOf(input) === TOKEN_URL) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              access_token: 'fresh',
              refresh_token: 'ref-2',
              expires_in: 3600,
            }),
          ),
        )
      }
      auths.push((init.headers as Headers).get('authorization') ?? '')
      return Promise.resolve(new Response('{}'))
    }) as unknown as typeof fetch

    await hook(httpRequestEvent(REQUEST_BODY))
    expect(auths).toEqual(['Bearer fresh'])
    expect(credentials[0]?.value).toMatchObject({
      access: 'fresh',
      refresh: 'ref-2',
    })
  })

  test('skips an account whose refresh token is dead and flags it for sign-in', async () => {
    const { hook, addCredential, activate, statuses } = await setup()
    const healthy = addCredential(
      'anthropic',
      oauth('acc-2', 'ref-2'),
      'two@example.com',
    )
    const dead = addCredential(
      'anthropic',
      oauth('old', 'dead-ref', -1000),
      'one@example.com',
    )

    const auths: string[] = []
    globalThis.fetch = mock((input: any, init: any) => {
      if (urlOf(input) === TOKEN_URL) {
        return Promise.resolve(
          new Response('{"error":"invalid_grant"}', { status: 400 }),
        )
      }
      auths.push((init.headers as Headers).get('authorization') ?? '')
      return Promise.resolve(new Response('{}'))
    }) as unknown as typeof fetch

    const event = httpRequestEvent(REQUEST_BODY)
    await hook(event)

    expect(auths).toEqual(['Bearer acc-2'])
    expect(event.response?.status).toBe(200)
    expect(activate).toHaveBeenCalledWith({ credentialID: healthy.id })
    await Bun.sleep(0)
    expect(statuses.some((s) => s.id === dead.id && s.status)).toBe(true)
  })

  test('tries each Claude account once even if it was signed in twice', async () => {
    const { hook, addCredential } = await setup()
    addCredential('anthropic', oauth('dup-old', 'r1'), 'same@example.com')
    addCredential('anthropic', oauth('dup-new', 'r2'), 'same@example.com')
    const auths: string[] = []
    globalThis.fetch = mock((_input: any, init: any) => {
      auths.push((init.headers as Headers).get('authorization') ?? '')
      return Promise.resolve(new Response('{}', { status: 429 }))
    }) as unknown as typeof fetch

    await hook(httpRequestEvent(REQUEST_BODY))
    expect(auths).toEqual(['Bearer dup-new'])
  })

  test('decodes a compressed request body before rewriting it', async () => {
    const { hook, addCredential } = await setup()
    addCredential('anthropic', oauth('acc-1', 'ref-1'), 'me@example.com')
    let sent: { headers: Headers; body: string } | undefined
    globalThis.fetch = mock((_input: any, init: any) => {
      sent = { headers: init.headers as Headers, body: init.body as string }
      return Promise.resolve(new Response('{}'))
    }) as unknown as typeof fetch

    const event = httpRequestEvent(undefined, {
      headers: { 'content-encoding': 'gzip' },
      raw: gzipSync(JSON.stringify(REQUEST_BODY)),
    })
    await hook(event)
    expect(sent?.headers.get('content-encoding')).toBeNull()
    expect(JSON.parse(sent!.body).tools[0].name).toBe('mcp_Bash')
  })

  test('throws the last error when every account fails before a response', async () => {
    const { hook, addCredential } = await setup()
    addCredential('anthropic', oauth('acc-1', 'ref-1'), 'me@example.com')
    globalThis.fetch = mock(() =>
      Promise.reject(new Error('fetch failed')),
    ) as unknown as typeof fetch
    await expect(hook(httpRequestEvent(REQUEST_BODY))).rejects.toThrow(
      'fetch failed',
    )
  })
})

describe('orderCandidates', () => {
  const conn = (id: string, label: string) => ({
    type: 'credential' as const,
    id,
    label,
    method: 'oauth' as const,
  })

  test('active first, then available, then cooling soonest-first', () => {
    const cooldowns = new Cooldowns()
    const now = Date.now()
    cooldowns.mark('a', now + 60_000)
    cooldowns.mark('c', now + 120_000)
    cooldowns.mark('d', now + 30_000)
    const order = orderCandidates(
      conn('a', 'a@x.com'),
      [
        conn('a', 'a@x.com'),
        conn('b', 'b@x.com'),
        conn('c', 'c@x.com'),
        conn('d', 'd@x.com'),
      ],
      cooldowns,
      now,
    )
    expect(order.map((c) => c.id)).toEqual(['b', 'd', 'a', 'c'])
  })

  test('never merges accounts with generic labels', () => {
    const order = orderCandidates(
      conn('a', 'OAuth'),
      [conn('a', 'OAuth'), conn('b', 'Anthropic 2'), conn('c', 'Anthropic 2')],
      new Cooldowns(),
    )
    expect(order.map((c) => c.id)).toEqual(['a', 'b', 'c'])
  })
})

describe('Anthropic-defined tools', () => {
  test('keep their fixed names in definitions and history', () => {
    const body = JSON.parse(
      prefixToolNames({
        tools: [
          { name: 'read', input_schema: {} },
          { type: 'web_search_20250305', name: 'web_search' },
          { type: 'bash_20250124', name: 'bash' },
        ],
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', name: 'bash', id: '1', input: {} },
              { type: 'tool_use', name: 'read', id: '2', input: {} },
            ],
          },
        ],
      }),
    )
    expect(body.tools.map((t: { name: string }) => t.name)).toEqual([
      'mcp_Read',
      'web_search',
      'bash',
    ])
    expect(
      body.messages[0].content.map((b: { name: string }) => b.name),
    ).toEqual(['bash', 'mcp_Read'])
  })
})

describe('V1 account pool import', () => {
  function seedStore() {
    const store = new AccountStore()
    store.add({
      refresh: 'primary-ref',
      access: 'p',
      expires: Date.now() + 3_600_000,
      email: 'primary@example.com',
    })
    store.setPrimaryByRefresh('primary-ref')
    store.add({
      refresh: 'extra-ref',
      access: 'e',
      expires: Date.now() + 3_600_000,
      email: 'extra@example.com',
    })
    store.add({
      refresh: 'known-ref',
      access: 'k',
      expires: Date.now() + 3_600_000,
      email: 'known@example.com',
    })
    return store
  }

  // No setupV2 here: its background import would race with these explicit calls.
  test('imports the V1 pool once, without duplicating known accounts', async () => {
    const fake = createFakeContext()
    // What OpenCode V2 migrated from auth.json (the V1 primary) …
    const migrated = fake.addCredential(
      'anthropic',
      oauth('p', 'primary-ref'),
      'OAuth',
    )
    // … and an account the user already signed in again in V2.
    fake.addCredential(
      'anthropic',
      oauth('k2', 'known-ref-2', 3_600_000, 'known@example.com'),
      'known@example.com',
      false,
    )
    await fake.activate({ credentialID: migrated.id })

    const result = await importV1Accounts(fake.ctx as any, seedStore())
    expect(result.imported).toBe(1)

    const labels = fake.credentials.map((c) => c.label).sort()
    expect(labels).toEqual(['OAuth', 'extra@example.com', 'known@example.com'])
    const imported = fake.credentials.find(
      (c) => c.label === 'extra@example.com',
    )
    expect(imported?.value).toMatchObject({
      type: 'oauth',
      methodID: 'oauth',
      refresh: 'extra-ref',
      metadata: { email: 'extra@example.com' },
    })
    // The previously active account is active again, and the temporary
    // import method is gone.
    expect(fake.activeCredential()?.id).toBe(migrated.id)
    expect(fake.methods).toHaveLength(0)
    expect(fake.storage.get(IMPORT_STATE_KEY)).toMatchObject({
      done: true,
      imported: 1,
    })

    const again = await importV1Accounts(fake.ctx as any, seedStore())
    expect(again).toEqual({ imported: 0, skipped: 'done' })
    expect(fake.credentials).toHaveLength(3)
  })

  test('imports the primary too when OpenCode migrated nothing', async () => {
    const fake = createFakeContext()
    const result = await importV1Accounts(fake.ctx as any, seedStore())
    expect(result.imported).toBe(3)
    // The V1 primary is imported last, so it ends up active.
    expect(fake.activeCredential()?.label).toBe('primary@example.com')
  })

  test('can be disabled with the importV1Accounts option', async () => {
    const fake = createFakeContext({ importV1Accounts: false })
    const result = await importV1Accounts(fake.ctx as any, seedStore())
    expect(result).toEqual({ imported: 0, skipped: 'disabled' })
    expect(fake.credentials).toHaveLength(0)
  })
})
