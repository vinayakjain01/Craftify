/**
 * @module product-stock-flag
 *
 * Maintains products.has_in_stock_variant — a denormalized flag written once
 * per sync so the Products page can filter "in stock" with a plain
 * single-table query instead of joining on product_variants.is_sold_out on
 * every page load. See supabase/012-products-in-stock-flag.sql.
 *
 * is_sold_out is the single source of truth; this only reads it back after
 * variants are upserted, never recomputes it independently.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { chunkArray } from '@/lib/concurrency'
import { fetchAllPagesParallel } from '@/lib/paginate'

const CHUNK_SIZE = 200
const PAGE_SIZE = 1000

export async function refreshHasInStockFlags(productIds: string[], supabase: SupabaseClient): Promise<void> {
  if (productIds.length === 0) return

  try {
    const inStockIds = new Set<string>()

    for (const chunk of chunkArray(productIds, CHUNK_SIZE)) {
      function filtered(q: any) {
        return q.in('product_id', chunk).eq('is_sold_out', false)
      }

      const rows = await fetchAllPagesParallel<{ product_id: string }>(
        filtered(supabase.from('product_variants').select('product_id', { count: 'exact', head: true })),
        (from, to) =>
          filtered(supabase.from('product_variants').select('product_id'))
            .order('product_id', { ascending: true })
            .range(from, to),
        PAGE_SIZE,
        'refreshHasInStockFlags'
      )
      for (const row of rows) inStockIds.add(row.product_id)
    }

    const outOfStockIds = productIds.filter(id => !inStockIds.has(id))

    for (const chunk of chunkArray(Array.from(inStockIds), CHUNK_SIZE)) {
      const { error } = await supabase.from('products').update({ has_in_stock_variant: true }).in('id', chunk)
      if (error) console.error('[product-stock-flag] update failed (true):', error.message)
    }
    for (const chunk of chunkArray(outOfStockIds, CHUNK_SIZE)) {
      const { error } = await supabase.from('products').update({ has_in_stock_variant: false }).in('id', chunk)
      if (error) console.error('[product-stock-flag] update failed (false):', error.message)
    }
  } catch (err: any) {
    console.error('[product-stock-flag] refresh failed:', err?.message ?? err)
  }
}
