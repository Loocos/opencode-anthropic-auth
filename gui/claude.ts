// Scope every request, including cancellation, to the original local project.
// The server owns the OAuth verifier, credential storage and model refresh.
type Scope = { directory: string; server: string }
type Integration = {
  id: string
  name: string
  methods: { id: string; type: string }[]
}
type Host = {
  current(): Scope | undefined
  request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body: unknown,
    scope: Scope,
  ): Promise<{
    ok: boolean
    json?: { location?: { directory: string }; data?: unknown }
  }>
  confirm(project: string): Promise<boolean>
  prompt(url: string, project: string): Promise<string | null>
}

export async function connectClaude(host: Host) {
  const scope = host.current()
  if (!scope) throw new Error('Open a local project first.')
  function checkProject() {
    const active = host.current()
    if (
      active?.server !== scope?.server ||
      active?.directory !== scope?.directory
    )
      throw new Error('Project changed. Start sign-in again.')
  }

  const list = await host.request('GET', '/api/integration', undefined, scope)
  const entries = list.json?.data
  if (
    !list.ok ||
    list.json?.location?.directory !== scope.directory ||
    !Array.isArray(entries)
  )
    throw new Error('Could not load integrations for this project.')
  const matches = entries.filter(
    (entry: Integration) =>
      /^anthropic-project-[a-f0-9]{24}$/.test(entry.id) &&
      entry.methods.some((m) => m.type === 'oauth' && m.id === 'oauth'),
  )
  if (matches.length !== 1)
    throw new Error(
      'Expected one project Claude login. Check that the server plugin is enabled.',
    )
  const project: Integration = matches[0]
  checkProject()
  if (!(await host.confirm(project.name))) return false
  checkProject()
  const path = `/api/integration/${project.id}/connect/oauth`
  const start = await host.request('POST', path, { methodID: 'oauth' }, scope)
  const attempt = start.json?.data as
    | { attemptID: string; mode: string; url: string }
    | undefined
  if (
    !start.ok ||
    start.json?.location?.directory !== scope.directory ||
    !attempt ||
    typeof attempt.attemptID !== 'string' ||
    !/^[a-zA-Z0-9_-]+$/.test(attempt.attemptID)
  )
    throw new Error('Could not start Claude sign-in.')

  const pending = `${path}/${attempt.attemptID}`
  let completed = false
  try {
    checkProject()
    if (
      attempt.mode !== 'code' ||
      !attempt.url.startsWith('https://claude.ai/oauth/authorize?')
    )
      throw new Error('Unexpected Claude authorization page.')
    const code = (await host.prompt(attempt.url, project.name))?.trim()
    if (!code) return false
    checkProject()
    const result = await host.request(
      'POST',
      `${pending}/complete`,
      { code },
      scope,
    )
    if (!result.ok)
      throw new Error('Sign-in failed or expired. Please start again.')
    completed = true
    return true
  } finally {
    if (!completed)
      await host.request('DELETE', pending, undefined, scope).catch(() => {})
  }
}
