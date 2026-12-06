import type { Plugin } from '@opencode/plugin'

type Storage = Pick<Plugin.Context['storage'], 'get' | 'set'>

export type Cooldown = { until: number; reason?: string }

const STORAGE_KEY = 'cooldowns'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Per-account cooldowns for the V2 failover loop.
 *
 * Keyed by the V2 credential ID, which stays stable across refresh-token
 * rotation (V1 had to track accounts by refresh token, which is what caused its
 * stale-twin cooldown bugs). Held in memory for the request hot path and
 * mirrored to plugin storage (best-effort) so a restart doesn't immediately
 * retry an exhausted account first.
 */
export class Cooldowns {
  private readonly entries = new Map<string, Cooldown>()

  constructor(private readonly storage?: Storage) {}

  /** Load persisted, still-active cooldowns. Never throws. */
  async load(now: number = Date.now()): Promise<void> {
    if (!this.storage) return
    try {
      const raw = await this.storage.get(STORAGE_KEY)
      if (!isRecord(raw)) return
      for (const [id, value] of Object.entries(raw)) {
        if (!isRecord(value) || typeof value.until !== 'number') continue
        if (value.until <= now) continue
        this.entries.set(id, {
          until: value.until,
          ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
        })
      }
    } catch {
      // Storage is an optimization; start with no cooldowns.
    }
  }

  /** The active cooldown for an account, or undefined once it has lapsed. */
  get(id: string, now: number = Date.now()): Cooldown | undefined {
    const entry = this.entries.get(id)
    if (!entry) return undefined
    if (entry.until <= now) {
      this.entries.delete(id)
      return undefined
    }
    return entry
  }

  isCooling(id: string, now: number = Date.now()): boolean {
    return this.get(id, now) !== undefined
  }

  mark(id: string, until: number, reason?: string): void {
    this.entries.set(id, { until, ...(reason ? { reason } : {}) })
    void this.persist()
  }

  clear(id: string): void {
    if (this.entries.delete(id)) void this.persist()
  }

  private async persist(): Promise<void> {
    if (!this.storage) return
    const now = Date.now()
    const out: Record<string, { until: number; reason?: string }> = {}
    for (const [id, entry] of this.entries) {
      if (entry.until <= now) continue
      out[id] = {
        until: entry.until,
        ...(entry.reason ? { reason: entry.reason } : {}),
      }
    }
    try {
      await this.storage.set(STORAGE_KEY, out)
    } catch {
      // Best-effort.
    }
  }
}

/**
 * Refresh tokens the token endpoint rejected (revoked, or rotated by another
 * client). Remembered for a while so a dead account isn't re-refreshed on every
 * request — the failover loop skips it instead.
 */
export class DeadRefreshTokens {
  private readonly entries = new Map<string, { until: number; error: Error }>()

  constructor(private readonly ttlMs: number = 60 * 60_000) {}

  mark(refresh: string, error: unknown, now: number = Date.now()): void {
    if (!refresh) return
    this.entries.set(refresh, {
      until: now + this.ttlMs,
      error: error instanceof Error ? error : new Error(String(error)),
    })
  }

  /** The recorded refresh error while the token is still considered dead. */
  get(refresh: string, now: number = Date.now()): Error | undefined {
    const entry = this.entries.get(refresh)
    if (!entry) return undefined
    if (entry.until <= now) {
      this.entries.delete(refresh)
      return undefined
    }
    return entry.error
  }
}
