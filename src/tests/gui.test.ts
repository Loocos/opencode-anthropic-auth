import { describe, expect, mock, test } from 'bun:test'
import { connectClaude } from '../../gui/claude.ts'

const project = {
  id: `anthropic-project-${'b'.repeat(24)}`,
  name: 'Claude Pro/Max (this project only) — example',
  methods: [{ type: 'oauth', id: 'oauth' }],
}
const shared = { ...project, id: 'anthropic' }
const scope = { directory: 'D:\\My Project', server: 'local' }
const path = `/api/integration/${project.id}/connect/oauth`
const url = 'https://claude.ai/oauth/authorize?state=example'

function fixture(entries = [shared, project]) {
  const attempt = { attemptID: 'attempt_1', mode: 'code', url }
  const location = { directory: scope.directory }
  const current = mock(() => scope)
  const calls: unknown[][] = []
  const host: Parameters<typeof connectClaude>[0] = {
    current,
    confirm: mock(async () => true),
    prompt: mock(async () => ' test-code '),
    request: async (method, route, body, options) => {
      calls.push([method, route, body, options])
      if (route === '/api/integration')
        return { ok: true, json: { location, data: entries } }
      if (route === path) return { ok: true, json: { location, data: attempt } }
      return { ok: true }
    },
  }
  return { host, calls, attempt, current, location }
}

describe('Desktop project sign-in', () => {
  test('uses the worktree integration throughout and only submits the code to its attempt', async () => {
    const { host, calls } = fixture()
    expect(await connectClaude(host)).toBe(true)
    expect(host.confirm).toHaveBeenCalledWith(project.name)
    expect(host.prompt).toHaveBeenCalledWith(url, project.name)
    expect(calls).toEqual([
      ['GET', '/api/integration', undefined, scope],
      ['POST', path, { methodID: 'oauth' }, scope],
      ['POST', `${path}/attempt_1/complete`, { code: 'test-code' }, scope],
    ])
  })

  test('rejects shared-only, ambiguous or incorrectly scoped catalogs', async () => {
    for (const entries of [[shared], [project, project], [project]]) {
      const { host, calls, location } = fixture(entries)
      if (entries.length === 1 && entries[0] === project)
        location.directory = 'another project'
      await expect(connectClaude(host)).rejects.toThrow()
      expect(host.confirm).not.toHaveBeenCalled()
      expect(calls).toHaveLength(1)
    }
  })

  test('declining confirmation never starts authorization', async () => {
    const { host, calls } = fixture()
    host.confirm = async () => false
    expect(await connectClaude(host)).toBe(false)
    expect(calls).toHaveLength(1)
  })

  test('cancelling the code dialog deletes only the pending attempt', async () => {
    const { host, calls } = fixture()
    host.prompt = async () => null
    expect(await connectClaude(host)).toBe(false)
    expect(calls.at(-1)).toEqual([
      'DELETE',
      `${path}/attempt_1`,
      undefined,
      scope,
    ])
  })

  test('switching project or server discards the code and cancels in the original scope', async () => {
    for (const change of [{ directory: 'elsewhere' }, { server: 'remote' }]) {
      const { host, calls, current } = fixture()
      host.prompt = async () => {
        current.mockReturnValue({ ...scope, ...change })
        return 'must-not-be-submitted'
      }
      await expect(connectClaude(host)).rejects.toThrow('Project changed')
      expect(calls).toHaveLength(3)
      expect(calls.at(-1)).toEqual([
        'DELETE',
        `${path}/attempt_1`,
        undefined,
        scope,
      ])
    }
  })

  test('never opens untrusted URLs or accepts a path as an attempt id', async () => {
    const { host, attempt, calls } = fixture()
    attempt.url = 'https://claude.ai.example.org/oauth/authorize?state=example'
    await expect(connectClaude(host)).rejects.toThrow('Unexpected')
    attempt.attemptID = '../other'
    await expect(connectClaude(host)).rejects.toThrow('Could not start')
    expect(host.prompt).not.toHaveBeenCalled()
    expect(calls).toHaveLength(5)
  })
})
