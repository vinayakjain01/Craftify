/**
 * GET /api/products/preview-search?storeId=&q=
 *
 * Live search over a store's full in-stock catalog for the template editor's
 * "Preview with product" picker (src/components/builder/product-preview-selector.tsx).
 *
 * That picker's initial list (passed down from the edit page as a server-side
 * prop) is capped at 100 products, newest-updated first — fine as a default,
 * but it meant a store with more than 100 products (or whose first 100 by
 * updated_at happen to skew toward one category) could never preview a
 * product outside that slice, no matter what the merchant typed into search.
 * This endpoint searches the merchant's ENTIRE in-stock catalog instead, so
 * search actually finds any in-stock product, not just the preloaded page.
 *
 * Auth:    Supabase session cookie; storeId must belong to the signed-in user.
 * Query:   storeId (required), q (required, min 1 char)
 * Returns: { products: Product[] } — up to 50 in-stock matches, same shape
 *          the edit page's initial previewProducts prop already uses.
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const storeId = request.nextUrl.searchParams.get('storeId')
  const q = (request.nextUrl.searchParams.get('q') || '').trim()
  if (!storeId) return NextResponse.json({ error: 'storeId required' }, { status: 400 })
  if (!q) return NextResponse.json({ products: [] })

  const { data: store } = await supabase
    .from('stores').select('id').eq('id', storeId).eq('user_id', user.id).single()
  if (!store) return NextResponse.json({ error: 'Store not found' }, { status: 404 })

  const { data, error } = await supabase
    .from('products')
    .select(`
      id, title, price, compare_at_price, vendor, product_type,
      product_images(src, is_primary)
    `)
    .eq('store_id', storeId)
    .eq('has_in_stock_variant', true)
    .ilike('title', `%${q}%`)
    .order('updated_at', { ascending: false })
    .limit(50)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ products: data ?? [] })
}
