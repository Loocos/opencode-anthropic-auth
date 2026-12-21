import type { Credential, Plugin } from '@opencode/plugin'
import type { IntegrationOAuthMethodRegistration } from '@opencode/plugin/promise/integration'
import { authorize, exchange } from '../auth.ts'
import { debugLog } from '../failover.ts'
import { fetchAccountProfile } from '../profile.ts'
import { isDeadRefreshToken, refreshAccessToken } from '../refresh.ts'
import type { DeadRefreshTokens } from './cooldowns.ts'

/** OpenCode V2 integration and provider IDs for Anthropic. */
export const INTEGRATION_ID = 'anthropic'
export const PROVIDER_ID = 'anthropic'

/**
 * Method ID of the "Claude Pro/Max" sign-in. It is deliberately `oauth`: when
 * OpenCode V2 migrates a V1 `auth.json`, it stores the old Anthropic OAuth
 * login with this method ID, so the migrated credential keeps refreshing
 * through this plugin without a new sign-in.
 */
export const OAUTH_METHOD_ID = 'oauth'

/**
 * While a dead account still has other Claude accounts to fall back on, its
 * refresh hands back a placeholder valid for this long instead of failing the
 * request before the failover hook can run (OpenCode refreshes tokens that
 * expire within 5 minutes, so this must stay comfortably above that).
 */
export const DEAD_ACCOUNT_GRACE_MS = 10 * 60_000

export type OAuthCredential = Credential.OAuth

/** The slice of the V2 plugin context the credential helpers use. */
export type IntegrationContext = Pick<Plugin.Context, 'integration'>

type ConnectionInfo = NonNullable<
  Awaited<ReturnType<Plugin.Context['integration']['connection']['active']>>
>
/** A stored credential connection (as opposed to an environment variable). */
export type CredentialConnection = Extract<
  ConnectionInfo,
  { type: 'credential' }
>

/**
 * The Anthropic OAuth credentials OpenCode knows about, active first, then
 * newest first (OpenCode's own order). Never throws.
 */
export async function listOAuthConnections(
  ctx: IntegrationContext,
): Promise<CredentialConnection[]> {
  try {
    const result = await ctx.integration.get({ integrationID: INTEGRATION_ID })
    return result.data.connections.filter(
      (connection): connection is CredentialConnection =>
        connection.type === 'credential' && connection.method === 'oauth',
    )
  } catch {
    return []
  }
}

/** The active Anthropic connection when it is an OAuth sign-in. Never throws. */
export async function activeOAuthConnection(
  ctx: IntegrationContext,
): Promise<CredentialConnection | undefined> {
  try {
    const connection = await ctx.integration.connection.active(INTEGRATION_ID)
    if (connection?.type === 'credential' && connection.method === 'oauth') {
      return connection
    }
  } catch {
    // Fall through.
  }
  return undefined
}

/** The account email recorded on a credential at sign-in/import, if any. */
export function credentialEmail(
  credential: Pick<OAuthCredential, 'metadata'>,
): string | undefined {
  const email = credential.metadata?.email
  return typeof email === 'string' && email ? email : undefined
}

/** Build a V2 OAuth credential from a token set. */
export function toCredential(
  tokens: { refresh: string; access: string; expires: number },
  email?: string,
): OAuthCredential {
  return {
    type: 'oauth',
    methodID: OAUTH_METHOD_ID as OAuthCredential['methodID'],
    refresh: tokens.refresh,
    access: tokens.access,
    // Credential.OAuth requires a non-negative integer.
    expires: Math.max(0, Math.floor(tokens.expires)),
    ...(email ? { metadata: { email } } : {}),
  }
}

/**
 * Refresh a Claude OAuth credential for OpenCode.
 *
 * OpenCode V2 calls this before it uses a credential whose access token is
 * about to expire (and coordinates concurrent refreshes itself). When the
 * refresh token is dead (revoked, or rotated by another client) and the user
 * has other Claude accounts, this does NOT fail: it returns the credential
 * with a short placeholder expiry so the request reaches the failover hook,
 * which skips this account and promotes a healthy one. With no other account
 * the real error is surfaced.
 */
export async function refreshCredential(
  ctx: IntegrationContext,
  credential: OAuthCredential,
  deadTokens: DeadRefreshTokens,
): Promise<OAuthCredential> {
  let failure = deadTokens.get(credential.refresh)
  if (!failure) {
    try {
      const tokens = await refreshAccessToken(credential.refresh)
      return {
        ...toCredential(tokens),
        // Keep the method and any metadata (email) recorded at sign-in.
        methodID: credential.methodID,
        ...(credential.metadata ? { metadata: credential.metadata } : {}),
      }
    } catch (error) {
      if (!isDeadRefreshToken(error)) throw error
      deadTokens.mark(credential.refresh, error)
      failure = deadTokens.get(credential.refresh)
      debugLog(
        `account ${credentialEmail(credential) ?? '(unlabeled)'}: refresh token rejected →`,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  const others = await listOAuthConnections(ctx)
  if (others.length <= 1) throw failure
  return { ...credential, expires: Date.now() + DEAD_ACCOUNT_GRACE_MS }
}

/**
 * The "Claude Pro/Max" sign-in for OpenCode V2. Each sign-in adds a separate
 * credential (labeled by the account's email) and becomes the active one, so
 * signing in with several Claude accounts builds the failover pool.
 */
export function claudeProMaxMethod(
  ctx: IntegrationContext,
  deadTokens: DeadRefreshTokens,
  integrationID = INTEGRATION_ID,
): IntegrationOAuthMethodRegistration {
  const project = integrationID !== INTEGRATION_ID
  return {
    integrationID,
    method: {
      id: OAUTH_METHOD_ID,
      type: 'oauth',
      label: project ? 'Claude Pro/Max (this project only)' : 'Claude Pro/Max',
    },
    authorize: async () => {
      const result = await authorize('max')
      return {
        mode: 'code',
        url: result.url,
        instructions: 'Paste the authorization code here:',
        callback: async (code: string) => {
          const credentials = await exchange(
            code,
            result.verifier,
            result.redirectUri,
            result.state,
          )
          if (credentials.type === 'failed') {
            throw new Error(
              'Claude sign-in failed: the authorization code was rejected. Start the sign-in again and paste the whole code.',
            )
          }
          // Label by email: from the token response, else the profile endpoint.
          const email =
            credentials.email ??
            (await fetchAccountProfile(credentials.access))?.email
          return toCredential(credentials, email)
        },
      }
    },
    // Project credentials must never get the global pool's grace period:
    // report a rejected refresh directly instead of attempting failover.
    refresh: async (credential) => {
      if (!project) return refreshCredential(ctx, credential, deadTokens)
      const tokens = await refreshAccessToken(credential.refresh)
      return toCredential(tokens, credentialEmail(credential))
    },
    label: (credential) => credentialEmail(credential),
  }
}
