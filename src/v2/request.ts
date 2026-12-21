import * as zlib from 'node:zlib'
import type { Plugin } from '@opencode/plugin'
import type { SessionHttpRequest } from '@opencode/plugin/promise/session'
import { computeCooldownUntil } from '../accounts.ts'
import { debugLog, inspectStream, isFailoverStatus } from '../failover.ts'
import { isDeadRefreshToken } from '../refresh.ts'
import {
  createStrippedStream,
  isInsecure,
  rewriteRequestBody,
  rewriteUrl,
  setOAuthHeaders,
  stripOpenCodeHeaders,
} from '../transform.ts'
import type { Cooldowns, DeadRefreshTokens } from './cooldowns.ts'
import {
  activeOAuthConnection,
  type CredentialConnection,
  INTEGRATION_ID,
  listOAuthConnections,
} from './credentials.ts'
import type { registerProjectLogins } from './project.ts'

/** A dead refresh token won't recover soon: keep the account aside this long. */
const DEAD_ACCOUNT_COOLDOWN_MS = 60 * 60_000

export type RequestContext = Pick<Plugin.Context, 'integration' | 'credential'>

export type RequestState = {
  cooldowns: Cooldowns
  deadTokens: DeadRefreshTokens
  project: Awaited<ReturnType<typeof registerProjectLogins>>
}

/**
 * Order the accounts to try for one request:
 *   1. the active account, unless it is cooling down,
 *   2. the other accounts that are not cooling down (OpenCode's order),
 *   3. the cooling accounts as a LAST RESORT, soonest-available first — so the
 *      session never stalls on a possibly stale cooldown.
 * Multiple sign-ins of the same Claude account (same email label) share one
 * usage quota, so only the first of them is kept.
 */
export function orderCandidates(
  active: CredentialConnection,
  connections: readonly CredentialConnection[],
  cooldowns: Cooldowns,
  now: number = Date.now(),
): CredentialConnection[] {
  const all = [active, ...connections.filter((c) => c.id !== active.id)]

  const seenLabels = new Set<string>()
  const unique = all.filter((connection) => {
    // Sign-ins are labeled by email; generic labels ("OAuth", "Anthropic 2")
    // don't identify an account, so they're never merged.
    if (!connection.label.includes('@')) return true
    const key = connection.label.toLowerCase()
    if (seenLabels.has(key)) return false
    seenLabels.add(key)
    return true
  })

  const available = unique.filter((c) => !cooldowns.isCooling(c.id, now))
  const cooling = unique
    .filter((c) => cooldowns.isCooling(c.id, now))
    .sort(
      (a, b) =>
        (cooldowns.get(a.id, now)?.until ?? 0) -
        (cooldowns.get(b.id, now)?.until ?? 0),
    )
  return [...available, ...cooling]
}

/**
 * Read a request body once. JSON bodies are decoded (including a gzip/deflate/
 * brotli/zstd `content-encoding`) so they can be rewritten; anything that can't
 * be decoded is forwarded byte-for-byte.
 */
async function readBody(request: Request): Promise<{
  body: string | Uint8Array | undefined
  /** The body was decompressed, so `content-encoding` must be dropped. */
  decompressed: boolean
}> {
  if (!request.body) return { body: undefined, decompressed: false }
  const bytes = new Uint8Array(await request.arrayBuffer())
  const encoding = request.headers.get('content-encoding')?.trim().toLowerCase()

  let plain: Uint8Array | undefined = bytes
  if (encoding && encoding !== 'identity') {
    plain = decompress(bytes, encoding)
    if (!plain) return { body: bytes, decompressed: false }
  }

  const text = new TextDecoder().decode(plain)
  const rewritten = rewriteRequestBody(text)
  if (rewritten === text) {
    // Not JSON (rewrite is a no-op): send the original bytes untouched.
    return { body: bytes, decompressed: false }
  }
  return { body: rewritten, decompressed: plain !== bytes }
}

function decompress(
  bytes: Uint8Array,
  encoding: string,
): Uint8Array | undefined {
  try {
    switch (encoding) {
      case 'gzip':
      case 'x-gzip':
        return zlib.gunzipSync(bytes)
      case 'deflate':
        return zlib.inflateSync(bytes)
      case 'br':
        return zlib.brotliDecompressSync(bytes)
      case 'zstd': {
        const zstd = (
          zlib as unknown as {
            zstdDecompressSync?: (input: Uint8Array) => Uint8Array
          }
        ).zstdDecompressSync
        return zstd ? zstd(bytes) : undefined
      }
      default:
        return undefined
    }
  } catch {
    return undefined
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The `http.request` hook (scoped to the `anthropic` provider).
 *
 * When the active Anthropic connection is a Claude OAuth sign-in, this sends
 * the request itself — rewritten to look like Claude Code — and answers it via
 * `event.response`. If an account is rate-limited / out of usage / rejected,
 * it transparently retries the same request on the user's other Claude
 * accounts and promotes the one that works to be OpenCode's active credential.
 * API-key and environment connections are left completely untouched.
 */
export function createRequestHandler(
  ctx: RequestContext,
  state: RequestState,
): (event: SessionHttpRequest) => Promise<void> {
  const { cooldowns, deadTokens } = state

  /** Report a dead sign-in in OpenCode's UI (best-effort). */
  async function reportNeedsAuth(
    integrationID: string,
    connection: CredentialConnection,
    message: string,
  ) {
    try {
      await ctx.integration.connection.status({
        integrationID,
        connection,
        status: {
          status: 'needs_auth',
          message: `Claude rejected this sign-in (${message}). Sign in again with Claude Pro/Max.`,
        },
      })
    } catch {
      // Cosmetic.
    }
  }

  async function clearStatus(
    integrationID: string,
    connection: CredentialConnection,
  ) {
    if (!connection.status) return
    try {
      await ctx.integration.connection.status({
        integrationID,
        connection,
        status: undefined,
      })
    } catch {
      // Cosmetic.
    }
  }

  /**
   * Make a working account OpenCode's active credential so the next request
   * starts from it (self-heals a dead or exhausted active account). The
   * previous account keeps its cooldown and stays in the pool.
   */
  async function promote(connection: CredentialConnection) {
    try {
      await ctx.credential.activate({ credentialID: connection.id })
    } catch (error) {
      debugLog(`could not activate ${connection.label}:`, errorMessage(error))
    }
  }

  return async (event) => {
    const projectID = state.project.scope.anthropic
    const local = await ctx.integration.connection.active(projectID)
    const pinned = !!local || state.project.pinned.anthropic
    if (pinned && (local?.type !== 'credential' || local.method !== 'oauth')) {
      throw new Error(
        'Connect Claude Pro/Max (this project only) before using Claude here.',
      )
    }
    const integrationID = pinned ? projectID : INTEGRATION_ID
    const active =
      local?.type === 'credential' ? local : await activeOAuthConnection(ctx)
    // API key, environment variable, or nothing: not ours.
    if (!active) return

    const request = event.request
    const candidates = pinned
      ? [active]
      : orderCandidates(active, await listOAuthConnections(ctx), cooldowns)
    debugLog(
      `request (${event.kind}): ${candidates.length} candidate account(s)`,
      candidates.map((c) => c.label),
    )

    // The body is a one-shot stream: read and rewrite it once, then re-send
    // the same bytes for every candidate.
    const { body, decompressed } = await readBody(request)
    const url = rewriteUrl(request.url).url?.toString() ?? request.url
    const baseHeaders = stripOpenCodeHeaders(new Headers(request.headers))
    baseHeaders.delete('content-length')
    if (decompressed) baseHeaders.delete('content-encoding')

    let lastError: unknown

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]
      if (!candidate) continue
      const isLast = i === candidates.length - 1
      const isActive = candidate.id === active.id
      const tag = candidate.label

      // 1) A valid token. OpenCode refreshes it (through this plugin's
      // refresh) when it is about to expire. A failure is not surfaced: the
      // account is cooled down and the next one is tried.
      let access: string
      try {
        const credential = await ctx.integration.connection.resolve(candidate)
        if (credential?.type !== 'oauth') {
          debugLog(`account ${tag}: not an OAuth credential → skipped`)
          continue
        }
        const dead = deadTokens.get(credential.refresh)
        if (dead) throw dead
        access = credential.access
      } catch (error) {
        lastError = error
        const reason = errorMessage(error)
        cooldowns.mark(
          candidate.id,
          Date.now() + DEAD_ACCOUNT_COOLDOWN_MS,
          reason,
        )
        if (
          isDeadRefreshToken(error) ||
          /Token refresh failed: 4\d\d/.test(reason)
        ) {
          void reportNeedsAuth(integrationID, candidate, reason)
        }
        debugLog(
          `account ${tag}: token unavailable → ${reason}`,
          isLast ? '(last candidate)' : '→ next account',
        )
        continue
      }

      const headers = new Headers(baseHeaders)
      setOAuthHeaders(headers, access)

      // 2) Send. A network error also fails over.
      let response: Response
      try {
        response = await fetch(url, {
          method: request.method,
          headers,
          body,
          signal: request.signal,
          ...(isInsecure() && { tls: { rejectUnauthorized: false } }),
        })
      } catch (error) {
        lastError = error
        debugLog(`account ${tag}: network error → ${errorMessage(error)}`)
        continue
      }

      const onSuccess = async () => {
        cooldowns.clear(candidate.id)
        void clearStatus(integrationID, candidate)
        if (!isActive) {
          await promote(candidate)
          debugLog(`account ${tag}: OK → promoted to active`)
        } else {
          debugLog(`account ${tag}: OK`)
        }
      }

      // 3a) Hard failover status (429/401/403/529). The last candidate's
      // response is returned as-is so OpenCode sees the genuine error.
      if (isFailoverStatus(response.status)) {
        cooldowns.mark(
          candidate.id,
          computeCooldownUntil(response.headers.get('retry-after')),
          `HTTP ${response.status}`,
        )
        if (isLast) {
          debugLog(`account ${tag}: HTTP ${response.status} (no more accounts)`)
          event.response = createStrippedStream(response)
          return
        }
        debugLog(`account ${tag}: HTTP ${response.status} → next account`)
        lastError = new Error(`HTTP ${response.status}`)
        await response.body?.cancel().catch(() => {})
        continue
      }

      // 3b) A 200 event stream that opens with a rate/usage-limit `error`
      // event. Only inspected when another account could take over.
      const isEventStream =
        response.headers.get('content-type')?.includes('text/event-stream') ??
        false
      if (
        response.ok &&
        response.body &&
        isEventStream &&
        candidates.length > 1
      ) {
        const { isError, prefixText, stream } = await inspectStream(
          response.body,
        )
        const rebuilt = new Response(stream, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        })
        if (isError) {
          cooldowns.mark(
            candidate.id,
            computeCooldownUntil(response.headers.get('retry-after')),
            'stream error (rate/usage limit)',
          )
          if (isLast) {
            debugLog(
              `account ${tag}: stream error (no more accounts)`,
              prefixText.slice(0, 200),
            )
            event.response = createStrippedStream(rebuilt)
            return
          }
          debugLog(
            `account ${tag}: stream error → next account`,
            prefixText.slice(0, 200),
          )
          lastError = new Error('rate/usage limit (stream error)')
          await stream.cancel().catch(() => {})
          continue
        }
        await onSuccess()
        event.response = createStrippedStream(rebuilt)
        return
      }

      // Otherwise pass it through: a success, or a non-failover error.
      if (response.ok) {
        await onSuccess()
      } else {
        debugLog(`account ${tag}: HTTP ${response.status} (passthrough)`)
      }
      event.response = createStrippedStream(response)
      return
    }

    // Every candidate failed with an exception (each HTTP response returns
    // inside the loop): surface the last one.
    debugLog('all candidates exhausted → throwing last error')
    throw lastError ?? new Error('No usable Claude account')
  }
}
