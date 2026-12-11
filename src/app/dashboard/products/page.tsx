import Link from 'next/link'
import { Suspense } from 'react'
import { createClient } from '@/lib/supabase/server'
import { getActiveStore } from '@/lib/active-store'
import { Button } from '@/components/ui/button'
import { Store, Package } from 'lucide-react'
import { EmptyState } from '@/components/ui/empty-state'
import { ProductsTable } from '@/components/products/products-table'
import { ProductsPagination } from '@/components/products/products-pagination'
import { ProductsSearch } from '@/components/products/products-search'
import { StockToggle } from '@/components/products/stock-toggle'

// 10 per page: each row loads a Cloudinary thumbnail, so a smaller page means
// fewer image requests per navigation and a faster first paint.
const PAGE_SIZE = 10

const PRODUCT_COLUMNS = `
  id, title, vendor, product_type, tags, status, updated_at,
  product_images(src, is_primary),
  product_variants(id, price, compare_at_price, inventory_quantity, is_sold_out)
`

export default async function ProductsPage({
  searchParams,
}: {
  searchParams: Promise<{ search?: string; tag?: string; page?: string; stock?: string }>
}) {

  const supabase = await createClient()
  const { search, tag, page, stock: stockParam } = await searchParams
  // In Stock is the default view (no ?stock= param) — merchants land on what
  // they can actually sell first; "All Products" is an explicit opt-in.
  const stock = stockParam === 'all' ? 'all' : 'in_stock'

  const currentPage = Math.max(1, parseInt(page || '1', 10) || 1)
  const from = (currentPage - 1) * PAGE_SIZE
  const to = from + PAGE_SIZE - 1

  // Active store only — never aggregate across stores.
  const { activeStoreId } = await getActiveStore()

  if (!activeStoreId) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold">Products</h1>
        <EmptyState
          icon={Store}
          title="Connect your Shopify store"
          description="Sync your catalog to bring products, variants and images into Craftify."
          action={
            <Button size="lg" asChild>
              <Link href="/dashboard/settings">
                <Store className="h-4 w-4" />
                Connect store
              </Link>
            </Button>
          }
        />
      </div>
    )
  }

  // Runs alongside the products query below, rather than blocking on it first.
  const storePromise = supabase
    .from('stores').select('currency').eq('id', activeStoreId).single()

  // One query shape for both views — "In Stock" differs only by the added
  // has_in_stock_variant filter (a plain indexed column, see migration 012),
  // not by a join/dedupe dance the way this used to work.
  let countQuery = supabase
    .from('products')
    .select('id', { count: 'exact', head: true })
    .eq('store_id', activeStoreId)

  let query = supabase
    .from('products')
    .select(PRODUCT_COLUMNS)
    .eq('store_id', activeStoreId)
    .eq('product_images.is_primary', true)
    // id as a tiebreaker: a bulk sync writes the same updated_at timestamp to
    // hundreds of rows at once, and ORDER BY updated_at alone is ambiguous
    // among ties — without this, separate paginated requests can return the
    // same product on two pages or skip it on both.
    .order('updated_at', { ascending: false })
    .order('id', { ascending: true })
    .range(from, to)

  if (stock === 'in_stock') {
    countQuery = countQuery.eq('has_in_stock_variant', true)
    query = query.eq('has_in_stock_variant', true)
  }
  if (search) {
    countQuery = countQuery.ilike('title', `%${search}%`)
    query = query.ilike('title', `%${search}%`)
  }
  if (tag) {
    countQuery = countQuery.contains('tags', [tag])
    query = query.contains('tags', [tag])
  }

  const [{ count }, { data }] = await Promise.all([countQuery, query])
  const totalCount = count || 0
  const products = data || []

  const { data: store } = await storePromise
  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE))

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-semibold">Products</h1>
            {/* Suspense is required: StockToggle reads useSearchParams(), and
                Next bails a Client Component using it to client-only
                rendering up to the nearest Suspense boundary during
                prerendering checks — same reason ProductsSearch below needs it. */}
            <Suspense fallback={<div className="h-7 w-40 animate-pulse rounded-full bg-muted" />}>
              <StockToggle current={stock} />
            </Suspense>
          </div>
          <p className="text-muted-foreground text-sm mt-1">
            {totalCount || 0} product{totalCount === 1 ? '' : 's'}
            {stock === 'in_stock' ? ' in stock' : ' total'}
            {search ? ` — showing results for "${search}"` : ''}
          </p>
        </div>

        <Suspense fallback={<div className="h-9 w-72 animate-pulse rounded-md bg-muted" />}>
          <ProductsSearch defaultValue={search} />
        </Suspense>
      </div>
      {(products?.length ?? 0) === 0 ? (
        <EmptyState
          icon={Package}
          title={
            search || tag ? 'No products match those filters'
              : stock === 'in_stock' ? 'No in-stock products'
              : 'Sync your catalog'
          }
          description={
            search || tag
              ? 'Try a different search term, or clear the filter to see everything.'
              : stock === 'in_stock'
                ? 'Every synced product is currently sold out. Switch to "All Products" to see them.'
                : 'Run a sync from Settings to pull your Shopify products and variants in.'
          }
          action={
            stock === 'in_stock' && !search && !tag ? undefined : (
              <Button size="lg" asChild>
                <Link href="/dashboard/settings">Go to Settings</Link>
              </Button>
            )
          }
        />
      ) : (
        <ProductsTable products={products || []} currency={store?.currency || 'USD'} />
      )}
      <ProductsPagination
        currentPage={currentPage}
        totalPages={totalPages}
        totalCount={totalCount || 0}
        pageSize={PAGE_SIZE}
      />
    </div>
  )
}