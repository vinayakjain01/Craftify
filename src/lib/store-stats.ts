/**
 * @module store-stats
 *
 * Thin wrapper around the `refresh_store_stats` Postgres function (migration
 * 011) — see docs/superpowers/specs/2026-12-11-store-stats-design.md.
 *
 * A refresh failure must never fail or roll back the sync/batch/delete/
 * generate call that triggered it, so every call here swallows its own error.
 */
import type { SupabaseClient } from '@supabase/supabase-js'

export async function refreshStoreStats(storeId: string, supabase: SupabaseClient): Promise<void> {
  try {
    const { error } = await supabase.rpc('refresh_store_stats', { p_store_id: storeId })
    if (error) console.error(`[store-stats] refresh failed storeId=${storeId}:`, error.message)
  } catch (err: any) {
    console.error(`[store-stats] refresh threw storeId=${storeId}:`, err?.message ?? err)
  }
}

export async function refreshStatsForBatch(
  rows: Array<{ store_id: string }>,
  supabase: SupabaseClient
): Promise<void> {
  const storeIds = new Set(rows.map(r => r.store_id))
  await Promise.all(Array.from(storeIds, id => refreshStoreStats(id, supabase)))
}
