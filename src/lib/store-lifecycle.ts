/**
 * @module store-lifecycle
 *
 * Freezing a store — shared by the `app/uninstalled` webhook (Shopify told
 * us the merchant uninstalled) and the dashboard's "Disconnect" action
 * (the merchant chose to disconnect from inside Craftify). Both cases stop
 * sync/generation and clear the now-unusable tokens, but never delete
 * catalog data — reconnecting restores everything exactly as it was.
 */

import { SupabaseClient } from '@supabase/supabase-js'

export async function disconnectStore(storeId: string, supabase: SupabaseClient): Promise<void> {
  await supabase
    .from('stores')
    .update({
      is_active: false,
      needs_reauth: true,
      access_token: null,
      refresh_token: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', storeId)

  // Cancel work that hasn't started yet — no point generating creatives for
  // a store that's no longer connected.
  await supabase
    .from('generation_jobs')
    .delete()
    .eq('store_id', storeId)
    .eq('status', 'pending')
}
