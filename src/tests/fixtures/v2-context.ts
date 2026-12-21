/**
 * In-memory stand-in for the OpenCode V2 plugin context, modelling the parts of
 * core this plugin relies on (from `@opencode/core` 2.4.5):
 *
 * - credentials per integration; the active one is listed first, then newest;
 *   creating a credential activates it,
 * - `connection.resolve` refreshes an OAuth credential through its method's
 *   `refresh` when it expires within 5 minutes, and persists the result,
 * - OAuth attempts (`oauth.connect`) for "auto" methods settle by creating a
 *   credential labeled `input.label ?? method.label(credential)`,
 * - session hooks, model transforms, plugin storage.
 */
import { mock } from 'bun:test'

type OAuthValue = {
  type: 'oauth'
  methodID: string
  refresh: string
  access: string
  expires: number
  metadata?: Record<string, unknown>
}
type KeyValue = { type: 'key'; key: string }
type Value = OAuthValue | KeyValue

export type FakeCredential = {
  id: string
  label: string
  value: Value
  active: boolean
  created: number
}

type MethodRegistration = {
  integrationID: string
  method: { id?: string; type: string; label?: string }
  authorize?: (answer: unknown) => Promise<any>
  refresh?: (credential: OAuthValue) => Promise<OAuthValue>
  label?: (credential: OAuthValue) => string | undefined
}

export type FakeModel = {
  providerID: string
  id: string
  cost: unknown[]
}

let nextID = 0

export function createFakeContext(options: Record<string, unknown> = {}) {
  const credentials: FakeCredential[] = []
  const methods: MethodRegistration[] = []
  const hooks = new Map<string, (event: any) => Promise<void> | void>()
  const hookOptions = new Map<string, unknown>()
  const modelTransforms: Array<(editor: any) => void> = []
  const providerTransforms: Array<(editor: any) => void> = []
  const storage = new Map<string, unknown>()
  const attempts = new Map<string, { status: string; message?: string }>()
  const statuses: Array<{ id: string; status: unknown }> = []
  let clock = 0

  const integrationCredentials = (integrationID: string) =>
    credentials.filter((c) => c.id.startsWith(`${integrationID}:`))

  /** Active first, then newest first — like core's resolveConnections. */
  const ordered = (integrationID: string) =>
    integrationCredentials(integrationID).sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1
      return b.created - a.created
    })

  const toConnection = (c: FakeCredential) => ({
    type: 'credential' as const,
    id: c.id,
    label: c.label,
    method: c.value.type,
  })

  function addCredential(
    integrationID: string,
    value: Value,
    label: string,
    activate = true,
  ): FakeCredential {
    if (activate) {
      for (const c of integrationCredentials(integrationID)) c.active = false
    }
    const credential: FakeCredential = {
      id: `${integrationID}:cred_${++nextID}`,
      label,
      value,
      active: activate || integrationCredentials(integrationID).length === 0,
      created: ++clock,
    }
    credentials.push(credential)
    return credential
  }

  function findMethod(integrationID: string, methodID: string) {
    return methods.find(
      (m) => m.integrationID === integrationID && m.method.id === methodID,
    )
  }

  const activate = mock(async ({ credentialID }: { credentialID: string }) => {
    const target = credentials.find((c) => c.id === credentialID)
    if (!target) throw new Error(`unknown credential ${credentialID}`)
    const integrationID = credentialID.split(':')[0] ?? ''
    for (const c of integrationCredentials(integrationID)) c.active = false
    target.active = true
  })

  const ctx = {
    app: { name: 'opencode', version: '2.4.5', channel: 'latest' },
    location: {
      directory: '/tmp/project',
      project: {
        id: 'p',
        directory: '/tmp/project',
        canonical: '/tmp/project',
      },
    },
    options,
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        storage.set(key, value)
      },
      remove: async (key: string) => {
        storage.delete(key)
      },
      scan: async () => ({ entries: [] }),
    },
    credential: { activate },
    integration: {
      transform: async (callback: (editor: any) => void) => {
        const added: MethodRegistration[] = []
        callback({
          method: {
            update: (registration: MethodRegistration) => {
              methods.push(registration)
              added.push(registration)
            },
            list: () => methods.map((m) => m.method),
            remove: () => {},
          },
          list: () => [],
          get: () => undefined,
          update: () => {},
          remove: () => {},
        })
        return {
          dispose: async () => {
            for (const registration of added) {
              const index = methods.indexOf(registration)
              if (index !== -1) methods.splice(index, 1)
            }
          },
        }
      },
      get: async ({ integrationID }: { integrationID: string }) => ({
        location: {},
        data: {
          id: integrationID,
          name: integrationID,
          methods: methods
            .filter((m) => m.integrationID === integrationID)
            .map((m) => m.method),
          connections: ordered(integrationID).map(toConnection),
        },
      }),
      connection: {
        active: async (integrationID: string) => {
          const first = ordered(integrationID)[0]
          return first ? toConnection(first) : undefined
        },
        resolve: async (connection: { id: string }) => {
          const credential = credentials.find((c) => c.id === connection.id)
          if (!credential) return undefined
          const value = credential.value
          if (value.type !== 'oauth') return value
          const integrationID = credential.id.split(':')[0] ?? ''
          const refresh = findMethod(integrationID, value.methodID)?.refresh
          if (!refresh || value.expires - 5 * 60_000 > Date.now()) return value
          const refreshed = await refresh(value)
          credential.value = refreshed
          return refreshed
        },
        status: mock(
          async (input: { connection: { id: string }; status: unknown }) => {
            statuses.push({ id: input.connection.id, status: input.status })
          },
        ),
      },
      oauth: {
        connect: async (input: {
          integrationID: string
          methodID: string
          label?: string
        }) => {
          const method = findMethod(input.integrationID, input.methodID)
          if (!method?.authorize) throw new Error('OAuth method not found')
          const authorization = await method.authorize({})
          const attemptID = `att_${++nextID}`
          attempts.set(attemptID, { status: 'pending' })
          if (authorization.mode === 'auto') {
            void Promise.resolve(authorization.callback).then(
              (value: OAuthValue) => {
                addCredential(
                  input.integrationID,
                  value,
                  input.label ?? method.label?.(value) ?? input.integrationID,
                )
                attempts.set(attemptID, { status: 'complete' })
              },
              (error: Error) =>
                attempts.set(attemptID, {
                  status: 'failed',
                  message: error.message,
                }),
            )
          }
          return { location: {}, data: { attemptID, mode: authorization.mode } }
        },
        status: async (input: { attemptID: string }) => ({
          location: {},
          data: attempts.get(input.attemptID) ?? { status: 'expired' },
        }),
      },
    },
    provider: {
      transform: async (callback: (editor: any) => void) => {
        providerTransforms.push(callback)
        return { dispose: async () => {} }
      },
      reload: mock(async () => {}),
    },
    model: {
      transform: async (callback: (editor: any) => void) => {
        modelTransforms.push(callback)
        return { dispose: async () => {} }
      },
      reload: mock(async () => {}),
    },
    session: {
      hook: async (
        name: string,
        callback: (event: any) => any,
        hookOpts?: unknown,
      ) => {
        hooks.set(name, callback)
        hookOptions.set(name, hookOpts)
        return { dispose: async () => {} }
      },
    },
    event: {
      subscribe: (opts?: { signal?: AbortSignal }) => ({
        [Symbol.asyncIterator]() {
          return {
            next: () =>
              new Promise<IteratorResult<any>>((resolve) => {
                opts?.signal?.addEventListener('abort', () =>
                  resolve({ done: true, value: undefined }),
                )
              }),
            return: async () => ({ done: true as const, value: undefined }),
          }
        },
      }),
    },
  }

  return {
    ctx,
    credentials,
    methods,
    hooks,
    hookOptions,
    storage,
    statuses,
    activate,
    findMethod,
    providerTransforms,
    addCredential,
    activeCredential: (integrationID = 'anthropic') =>
      ordered(integrationID)[0],
    /** Apply every registered model transform to a fresh model list. */
    applyModelTransforms(models: FakeModel[]) {
      const list = models.map((m) => ({ ...m, cost: [...m.cost] }))
      for (const transform of modelTransforms) {
        transform({
          list: (providerID?: string) =>
            list.filter((m) => !providerID || m.providerID === providerID),
          update: (
            providerID: string,
            modelID: string,
            update: (draft: any) => void,
          ) => {
            const model = list.find(
              (m) => m.providerID === providerID && m.id === modelID,
            )
            if (model) update(model)
          },
        })
      }
      return list
    },
  }
}

/** Build an `http.request` event the way OpenCode V2 does. */
export function httpRequestEvent(
  body: unknown,
  init: {
    headers?: Record<string, string>
    url?: string
    raw?: Uint8Array
  } = {},
) {
  return {
    sessionID: 'ses_test',
    agent: 'build',
    model: { providerID: 'anthropic', id: 'claude-sonnet-5-5' },
    kind: 'primary' as const,
    request: new Request(init.url ?? 'https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        authorization: 'Bearer opencode-resolved-token',
        'user-agent': 'opencode/2.4.5',
        'x-opencode-session-id': 'ses_test',
        'x-opencode-project': 'p',
        'x-session-affinity': 'abc',
        ...init.headers,
      },
      body: init.raw ?? JSON.stringify(body),
    }),
    response: undefined as Response | undefined,
  }
}
