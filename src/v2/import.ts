import type { Plugin } from '@opencode/plugin'
import { type Account, AccountStore } from '../accounts.ts'
import { debugLog } from '../failover.ts'
import {
  activeOAuthConnection,
  credentialEmail,
  INTEGRATION_ID,
  listOAuthConnections,
  toCredential,
} from './credentials.ts'

/** Plugin-storage key recording that the V1 pool was imported. */
export const IMPORT_STATE_KEY = 'v1-accounts-import'

/**
 * Temporary sign-in method used only while importing: each "sign-in" resolves
 * immediately with a stored V1 account. It is removed as soon as the import
 * finishes. (Plugins can't write OAuth credentials directly; completing an
 * OAuth attempt is the supported way to create one.)
 */
const IMPORT_METHOD_ID = 'claude-pro-max-v1-import'

/** Label OpenCode V2 gives the Anthropic login it migrates from V1 auth.json. */
const LEGACY_MIGRATED_LABEL = 'OAuth'

/** A claimed-but-unfinished import older than this is considered abandoned. */
const STALE_CLAIM_MS = 10 * 60_000

export type ImportContext = Pick<
  Plugin.Context,
  'integration' | 'credential' | 'storage' | 'options'
>

export type ImportResult = {
  imported: number
  skipped?: 'disabled' | 'done' | 'in-progress' | 'empty'
}

type ImportState = { done: boolean; at: number; imported?: number }

function readState(value: unknown): ImportState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const v = value as Record<string, unknown>
  if (typeof v.done !== 'boolean' || typeof v.at !== 'number') return
  return { done: v.done, at: v.at }
}

let running: Promise<ImportResult> | undefined

/**
 * Bring the V1 multi-account pool (`accounts.json`) into OpenCode V2.
 *
 * In V1 the plugin kept extra Claude accounts in its own file; in V2 every
 * account is a regular OpenCode credential (visible, switchable and removable
 * in OpenCode). OpenCode's own migration only carries over the single active
 * V1 login, so this copies the rest — once. Afterwards the original active
 * credential is re-activated. Opt out with the plugin option
 * `{ "importV1Accounts": false }`. Never throws.
 */
export function importV1Accounts(
  ctx: ImportContext,
  store: AccountStore = new AccountStore(),
): Promise<ImportResult> {
  // One import per process, even with several plugin instances (locations).
  running ??= run(ctx, store)
    .catch((error) => {
      debugLog('V1 account import failed:', error)
      return { imported: 0 }
    })
    .finally(() => {
      running = undefined
    })
  return running
}

async function run(
  ctx: ImportContext,
  store: AccountStore,
): Promise<ImportResult> {
  if (ctx.options?.importV1Accounts === false)
    return { imported: 0, skipped: 'disabled' }

  const previous = readState(await ctx.storage.get(IMPORT_STATE_KEY))
  if (previous?.done) return { imported: 0, skipped: 'done' }
  if (previous && Date.now() - previous.at < STALE_CLAIM_MS) {
    return { imported: 0, skipped: 'in-progress' }
  }

  const accounts = store.list()
  if (accounts.length === 0) {
    await ctx.storage.set(IMPORT_STATE_KEY, {
      done: true,
      at: Date.now(),
      imported: 0,
    })
    return { imported: 0, skipped: 'empty' }
  }

  // Claim before importing so a second process doesn't import too.
  await ctx.storage.set(IMPORT_STATE_KEY, { done: false, at: Date.now() })

  const pending = await selectAccounts(ctx, accounts)
  if (pending.length === 0) {
    await ctx.storage.set(IMPORT_STATE_KEY, {
      done: true,
      at: Date.now(),
      imported: 0,
    })
    return { imported: 0 }
  }

  const originalActive = await activeOAuthConnection(ctx)
  const queue = [...pending]
  const registration = await ctx.integration.transform((editor) => {
    editor.method.update({
      integrationID: INTEGRATION_ID,
      method: {
        id: IMPORT_METHOD_ID,
        type: 'oauth',
        label: 'Import Claude accounts (V1)',
      },
      authorize: async () => {
        const account = queue.shift()
        if (!account) throw new Error('No V1 account left to import')
        return {
          mode: 'auto',
          url: 'https://claude.ai/',
          instructions: 'Importing Claude accounts from OpenCode V1…',
          callback: Promise.resolve(toCredential(account, account.email)),
        }
      },
    })
  })

  let imported = 0
  try {
    for (const account of pending) {
      const label = account.email ?? account.label
      const attempt = await ctx.integration.oauth.connect({
        integrationID: INTEGRATION_ID,
        methodID: IMPORT_METHOD_ID,
        ...(label ? { label } : {}),
      })
      if (await settled(ctx, attempt.data.attemptID)) imported++
      else debugLog(`V1 import: ${label} was not imported`)
    }
  } finally {
    await registration.dispose().catch(() => {})
  }

  // Creating a credential activates it; restore the account that was active.
  if (originalActive) {
    await ctx.credential
      .activate({ credentialID: originalActive.id })
      .catch(() => {})
  }

  await ctx.storage.set(IMPORT_STATE_KEY, {
    done: true,
    at: Date.now(),
    imported,
  })
  debugLog(`V1 import: ${imported}/${pending.length} account(s) imported`)
  return { imported }
}

/**
 * The V1 accounts OpenCode doesn't know yet, deduplicated by email and refresh
 * token. The V1 primary is the login OpenCode V2 already migrated from
 * auth.json, so it's skipped when that migrated credential is present. The
 * primary (if imported at all) goes last so it ends up active.
 */
async function selectAccounts(
  ctx: ImportContext,
  accounts: Account[],
): Promise<Account[]> {
  const connections = await listOAuthConnections(ctx)
  const knownRefresh = new Set<string>()
  const knownEmails = new Set<string>()
  for (const connection of connections) {
    if (connection.label.includes('@'))
      knownEmails.add(connection.label.toLowerCase())
    try {
      const credential = await ctx.integration.connection.resolve(connection)
      if (credential?.type !== 'oauth') continue
      knownRefresh.add(credential.refresh)
      const email = credentialEmail(credential)
      if (email) knownEmails.add(email.toLowerCase())
    } catch {
      // A dead credential can't be compared; its label still counts.
    }
  }
  const legacyMigrated = connections.some(
    (c) => c.label === LEGACY_MIGRATED_LABEL,
  )

  const selected: Account[] = []
  for (const account of accounts) {
    if (!account.refresh || knownRefresh.has(account.refresh)) continue
    const email = account.email?.toLowerCase()
    if (email && knownEmails.has(email)) continue
    if (account.primary && legacyMigrated) continue
    if (email) knownEmails.add(email)
    knownRefresh.add(account.refresh)
    selected.push(account)
  }
  return selected.sort((a, b) => Number(!!a.primary) - Number(!!b.primary))
}

/** Wait for an import attempt to settle. True when the credential was stored. */
async function settled(
  ctx: ImportContext,
  attemptID: string,
): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    try {
      const status = await ctx.integration.oauth.status({
        integrationID: INTEGRATION_ID,
        attemptID,
      })
      if (status.data.status === 'complete') return true
      if (status.data.status !== 'pending') return false
    } catch {
      return false
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}
