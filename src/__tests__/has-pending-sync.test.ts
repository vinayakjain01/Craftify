/**
 * hasPendingOrRunningSync() (src/lib/shopify-sync.ts) is what lets the cron
 * sync route fire more than once a day without stacking up overlapping full
 * syncs for the same store. Verified against a mock Supabase client — the
 * same chainable-builder-mock pattern as tenant-isolation.test.ts — rather
 * than a real database.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { hasPendingOrRunningSync } from '@/lib/sync-logs'

function makeMockSupabase(result: { data: unknown; error: { message: string } | null }) {
  const calls: Array<{ method: string; args: unknown[] }> = []

  const builder: any = {
    eq(...args: unknown[]) { calls.push({ method: 'eq', args }); return builder },
    in(...args: unknown[]) { calls.push({ method: 'in', args }); return builder },
    limit(...args: unknown[]) { calls.push({ method: 'limit', args }); return builder },
    maybeSingle() { calls.push({ method: 'maybeSingle', args: [] }); return Promise.resolve(result) },
  }

  const supabase = {
    from(table: string) {
      calls.push({ method: `from(${table})`, args: [] })
      return { select: (...args: unknown[]) => { calls.push({ method: 'select', args }); return builder } }
    },
  } as unknown as SupabaseClient

  return { supabase, calls }
}

describe('hasPendingOrRunningSync', () => {
  test('returns true when a pending/running row exists, filtered to this store', async () => {
    const { supabase, calls } = makeMockSupabase({ data: { id: 'sync-1' }, error: null })

    const result = await hasPendingOrRunningSync('store-1', supabase)

    expect(result).toBe(true)
    expect(calls).toContainEqual({ method: 'from(sync_logs)', args: [] })
    expect(calls).toContainEqual({ method: 'eq', args: ['store_id', 'store-1'] })
    expect(calls).toContainEqual({ method: 'in', args: ['status', ['pending', 'running']] })
  })

  test('returns false when no matching row exists', async () => {
    const { supabase } = makeMockSupabase({ data: null, error: null })
    const result = await hasPendingOrRunningSync('store-1', supabase)
    expect(result).toBe(false)
  })

  test('throws on a query error', async () => {
    const { supabase } = makeMockSupabase({ data: null, error: { message: 'db down' } })
    await expect(hasPendingOrRunningSync('store-1', supabase)).rejects.toThrow('db down')
  })
})
