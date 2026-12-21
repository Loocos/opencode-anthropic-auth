/**
 * OpenCode V2 implementation (`@opencode/plugin` API).
 *
 * V2 replaced V1's `auth` loader + custom `fetch` with first-class
 * integrations, stored credentials and session hooks. The plugin maps onto
 * them like this:
 *
 * - "Claude Pro/Max" is an OAuth method on the `anthropic` integration. Each
 *   sign-in is its own OpenCode credential (labeled by email), so the
 *   multi-account pool is simply the user's Anthropic sign-ins — visible,
 *   switchable and removable in OpenCode itself. OpenCode refreshes tokens
 *   through this plugin and coordinates concurrent refreshes.
 * - The `http.request` session hook rewrites each Anthropic request to look
 *   like Claude Code and performs the multi-account failover, promoting the
 *   working account with `credential.activate`.
 * - A model transform zeroes Anthropic model costs while a subscription
 *   sign-in is active (V1 did this in the auth loader).
 * - Accounts from the V1 pool (`accounts.json`) are imported once.
 */
import type { Plugin } from '@opencode/plugin'
import { debugLog } from '../failover.ts'
import { Cooldowns, DeadRefreshTokens } from './cooldowns.ts'
import {
  activeOAuthConnection,
  claudeProMaxMethod,
  INTEGRATION_ID,
  PROVIDER_ID,
} from './credentials.ts'
import { importV1Accounts } from './import.ts'
import { registerProjectLogins } from './project.ts'
import { createRequestHandler } from './request.ts'

export async function setupV2(ctx: Plugin.Context): Promise<Plugin.Cleanup> {
  const cooldowns = new Cooldowns(ctx.storage)
  await cooldowns.load()
  const deadTokens = new DeadRefreshTokens()

  // 1) "Claude Pro/Max" sign-in (+ token refresh) on the anthropic integration.
  await ctx.integration.transform((editor) => {
    editor.method.update(claudeProMaxMethod(ctx, deadTokens))
  })
  const controller = new AbortController()
  const project = await registerProjectLogins(
    ctx,
    deadTokens,
    controller.signal,
  )

  // 2) Subscription usage isn't billed per token: zero Anthropic costs while a
  // Claude sign-in is the active connection.
  const subscriptionActive = async () =>
    project.pinned.anthropic || (await activeOAuthConnection(ctx)) !== undefined
  const billing = { subscription: await subscriptionActive() }
  await ctx.model.transform((editor) => {
    if (project.pinned.openai) {
      for (const model of editor.list('openai')) {
        editor.update(model.providerID, model.id, (draft) => {
          draft.cost = []
          draft.settings = {
            ...draft.settings,
            compaction: { type: 'summary' },
          }
        })
      }
    }
    if (!billing.subscription) return
    for (const model of editor.list(PROVIDER_ID)) {
      editor.update(model.providerID, model.id, (draft) => {
        draft.cost = []
      })
    }
  })

  void (async () => {
    for await (const event of ctx.event.subscribe({
      types: ['credential.switched', 'credential.updated'],
      signal: controller.signal,
    })) {
      await project.changed(event.data.integrationID)
      if (
        event.data.integrationID !== INTEGRATION_ID &&
        event.data.integrationID !== project.scope.anthropic
      )
        continue
      const subscription = await subscriptionActive()
      if (subscription === billing.subscription) continue
      billing.subscription = subscription
      await ctx.model.reload()
    }
  })().catch((error) => {
    if (!controller.signal.aborted)
      debugLog('credential watcher stopped:', error)
  })

  // 3) Claude Code request shape + multi-account failover.
  await ctx.session.hook(
    'http.request',
    createRequestHandler(ctx, { cooldowns, deadTokens, project }),
    {
      providerID: PROVIDER_ID,
    },
  )

  // 4) One-time import of the V1 account pool, in the background so it never
  // delays OpenCode's startup.
  setTimeout(() => {
    if (!controller.signal.aborted && !project.pinned.anthropic)
      void importV1Accounts(ctx)
  }, 0)

  return () => controller.abort()
}
