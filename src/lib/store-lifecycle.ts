/**
 * @module store-lifecycle
 *
 * Freezing a store — shared by the `app/uninstalled` webhook (Shopify told
 * us the merchant uninstalled) and the dashboard's "Disconnect" action
 * (the merchant chose to disconnect from inside Craftify). Both cases stop
 * sync/generation and clear the now-unusable tokens, but never delete
 * catalog data — reconnecting restores everything exactly as it was.
 *
 * deleteStoreData(), below, is the opposite of that: permanent erasure,
 * shared by the `shop/redact` GDPR webhook and the dashboard's own
 * merchant-initiated "Remove store" action.
 */

import { SupabaseClient } from '@supabase/supabase-js'
import { deleteImages } from './cloudinary'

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

// Tables keyed by store_id that do NOT have a foreign key cascading from
// stores (they're derived caches, added at different points in this app's
// history) — deleted explicitly so a store delete actually erases them
// instead of leaving orphaned rows once the store row itself is gone.
const STORE_SCOPED_TABLES_WITHOUT_CASCADE = [
  'bg_removal_cache',
  'image_extend_cache',
  'background_reconstruction_cache',
  'sync_logs',
] as const

/**
 * Permanently erase a store and everything derived from it — irreversible.
 *
 * Deletes Cloudinary creatives by their exact public_id (never by folder
 * prefix — every placement folder is shared across every store in this
 * Cloudinary account, see deleteImages()'s own doc comment), cleans up the
 * cache tables that don't cascade from `stores`, then deletes the store row
 * itself, which cascades to products/variants/images/templates/rules/
 * generation_jobs/generated_creatives via their store_id foreign keys.
 */
export async function deleteStoreData(storeId: string, supabase: SupabaseClient): Promise<void> {
  // Paginated, since a large catalog can have thousands of creative rows.
  const PAGE = 1000
  for (let from = 0; ; from += PAGE) {
    const { data: creatives, error } = await supabase
      .from('generated_creatives')
      .select('cloudinary_id')
      .eq('store_id', storeId)
      .not('cloudinary_id', 'is', null)
      .range(from, from + PAGE - 1)
    if (error || !creatives || creatives.length === 0) break

    const ids = creatives.map(c => c.cloudinary_id).filter(Boolean) as string[]
    if (ids.length > 0) await deleteImages(ids)
    if (creatives.length < PAGE) break
  }

  for (const table of STORE_SCOPED_TABLES_WITHOUT_CASCADE) {
    await supabase.from(table).delete().eq('store_id', storeId).then(
      () => {},
      err => console.error(`[deleteStoreData] ${table} cleanup failed:`, err)
    )
  }

  await supabase.from('stores').delete().eq('id', storeId)
}
