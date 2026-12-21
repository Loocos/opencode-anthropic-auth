import { createHash } from 'node:crypto'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import type { Plugin } from '@opencode/plugin'
import type { ProviderEditor } from '@opencode/plugin/promise/provider'
import { findProjectAuthPath } from '../project-auth.ts'
import { chatGPTMethod, OPENAI_RESOURCE } from './chatgpt.ts'
import type { DeadRefreshTokens } from './cooldowns.ts'
import { claudeProMaxMethod } from './credentials.ts'

const providers = ['anthropic', 'openai'] as const
type Provider = (typeof providers)[number]

// V2's active credential is global *per integration*. A method on `openai`
// or `anthropic` would immediately activate a project login everywhere.
// Key by worktree path, not Git history (two companies can clone one repo).
export function projectScope(
  location: Plugin.Context['location'],
  roots: unknown,
) {
  const directory = resolve(location.project.directory)
  const key = process.platform === 'win32' ? directory.toLowerCase() : directory
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 24)
  const required =
    Array.isArray(roots) &&
    roots.some((root) => {
      if (typeof root !== 'string' || !isAbsolute(root)) return false
      return [location.directory, directory, location.project.canonical].some(
        (path) => {
          if (!path) return false
          const child = relative(root, path)
          return (
            !isAbsolute(child) &&
            child !== '..' &&
            !child.startsWith(`..${sep}`)
          )
        },
      )
    })
  return {
    directory,
    required,
    anthropic: `anthropic-project-${hash}`,
    openai: `openai-project-${hash}`,
  }
}

function bindProvider(
  editor: ProviderEditor,
  id: Provider,
  integrationID: string,
) {
  const source = editor.get(id)
  if (!source || source.provider.activation === 'disabled') return
  // The built-in ChatGPT catalog may be bound to the global login. Drop
  // that binding along with its account headers and Codex endpoint.
  const info = source.provider
  editor.add({
    info: {
      ...info,
      activation: 'auto',
      integrationID: integrationID as typeof info.integrationID,
      headers: {},
      settings:
        id === 'openai'
          ? {
              baseURL: OPENAI_RESOURCE,
              transport: 'http',
              encoding: 'zstd',
              compaction: { type: 'summary' },
            }
          : { baseURL: 'https://api.anthropic.com/v1' },
    },
    models: [...source.models.values()],
  })
}

export async function registerProjectLogins(
  ctx: Plugin.Context,
  deadTokens: DeadRefreshTokens,
  signal: AbortSignal,
) {
  const scope = projectScope(ctx.location, ctx.options.projectOnlyRoots)
  const label = basename(scope.directory)
  await ctx.integration.transform((editor) => {
    editor.method.update(claudeProMaxMethod(ctx, deadTokens, scope.anthropic))
    editor.method.update(chatGPTMethod(scope.openai, ctx.storage, signal))
    editor.update(scope.anthropic, (entry) => {
      entry.name = `Claude Pro/Max (this project only) — ${label}`
    })
    editor.update(scope.openai, (entry) => {
      entry.name = `ChatGPT (this project only) — ${label}`
    })
    if (scope.required) {
      // Remove the shared login choices from this location's picker only.
      for (const id of providers) editor.remove(id)
      // Claude Agent uses the separate machine-wide Claude Code login.
      editor.remove('claude-agent')
    }
  })

  // A legacy pin must not silently revert to global billing after upgrading.
  const legacy = findProjectAuthPath({
    directory: ctx.location.directory,
    worktree: scope.directory,
  })
  const pinned = {
    anthropic: scope.required || !!legacy,
    openai: scope.required,
  }
  async function sync(id: Provider) {
    const active = await ctx.integration.connection.active(scope[id])
    const next = scope.required || !!active || (id === 'anthropic' && !!legacy)
    if (pinned[id] === next) return false
    pinned[id] = next
    return true
  }
  await Promise.all(providers.map(sync))
  await ctx.provider.transform((editor) => {
    if (scope.required) editor.remove('claude-agent')
    for (const id of providers) {
      if (pinned[id]) bindProvider(editor, id, scope[id])
    }
  })
  await ctx.session.hook(
    'model.request',
    async (event) => {
      // A login can finish between model resolution and the event-driven
      // provider reload. Never send a request resolved with the old binding.
      const local = await ctx.integration.connection.active(scope.openai)
      if (!pinned.openai && !local) return
      if (
        !pinned.openai ||
        local?.type !== 'credential' ||
        local.method !== 'oauth'
      ) {
        throw new Error('Connect ChatGPT (this project only) and retry.')
      }
      event.baseURL = OPENAI_RESOURCE
      for (const key of Object.keys(event.headers)) {
        if (key.toLowerCase() === 'chatgpt-account-id')
          delete event.headers[key]
      }
      event.headers['session-id'] = event.sessionID
      event.headers['thread-id'] = event.sessionID
      event.headers['x-client-request-id'] = event.sessionID
    },
    { providerID: 'openai' },
  )

  return {
    pinned,
    scope,
    async changed(integrationID: string) {
      const id = providers.find((key) => scope[key] === integrationID)
      if (id && (await sync(id))) await ctx.provider.reload()
    },
  }
}
