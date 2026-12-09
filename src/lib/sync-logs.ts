/**
 * @module sync-logs
 *
 * Small, dependency-light helpers over the sync_logs table. Kept separate
 * from shopify-sync.ts (which transitively imports shopify.ts's
 * https-proxy-agent, an ESM-only package Jest can't load under this
 * project's CommonJS transform) so this logic stays unit-testable in
 * isolation.
 */
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * True if this store already has a 'pending' or 'running' sync_logs row.
 * Used by the cron sync route to skip re-queuing a store whose previous run
 * hasn't finished yet — without this, a cron schedule tighter than a store's
 * actual sync duration would stack up overlapping full syncs for the same
 * store, which claimPendingSyncs' concurrency has no per-store dedup against.
 */
export async function hasPendingOrRunningSync(
  storeId: string,
  supabase: SupabaseClient
): Promise<boolean> {
  const { data, error } = await supabase
    .from('sync_logs')
    .select('id')
    .eq('store_id', storeId)
    .in('status', ['pending', 'running'])
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(error.message)
  return data != null
}
