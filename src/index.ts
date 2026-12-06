/**
 * Package entrypoint, compatible with both OpenCode generations:
 *
 * - OpenCode V2 loads the default export as a plugin definition and calls
 *   `setup(ctx)` (`@opencode/plugin`, see `v2/index.ts`).
 * - OpenCode V1 recognises the same default export as a V1 plugin module and
 *   calls `server(input, options)` (`@opencode-ai/plugin`, see `v1.ts`).
 *
 * Only the default export is exposed on purpose: older V1 loaders call every
 * exported function as a plugin, so a named export would register twice.
 */

import type { Plugin as V2Plugin } from '@opencode/plugin'
import type { PluginModule as V1PluginModule } from '@opencode-ai/plugin'
import { AnthropicAuthPlugin } from './v1.ts'
import { setupV2 } from './v2/index.ts'

const plugin = {
  /** Stable plugin ID: V2 scopes plugin storage (cooldowns, import state) by it. */
  id: 'opencode-anthropic-auth-loocos',
  setup: setupV2,
  server: AnthropicAuthPlugin,
} satisfies V2Plugin.Plugin & V1PluginModule

export default plugin
