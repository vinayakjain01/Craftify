import { createClient } from '@/lib/supabase/server'
import { getUser } from '@/lib/supabase/get-user'
import { getActiveStore } from '@/lib/active-store'
import { TemplateBuilderClient } from '@/components/builder/template-builder-client'

export default async function NewTemplatePage() {
  const [supabase, user] = await Promise.all([createClient(), getUser()])

  const [{ data: categories }, { activeStoreId }] = await Promise.all([
    supabase
      .from('template_categories')
      .select('*')
      .eq('user_id', user!.id)
      .order('name'),
    getActiveStore(), // React-cached getUser() internally — no extra round-trip
  ])

  let previewProducts: any[] = []

  if (activeStoreId) {
    const { data } = await supabase
      .from('products')
      .select(`
        id, title, price, compare_at_price, vendor, product_type,
        product_images(src, is_primary)
      `)
      .eq('store_id', activeStoreId)
      // Creative generation is an internal tool, not the storefront — a
      // draft/unpublished product still needs a preview image while its
      // creatives are being built. Archived is the one status excluded,
      // since those products are retired, not pending publish.
      .neq('status', 'archived')
      // In-stock only — previewing an overlay against a sold-out product
      // isn't useful, and it was crowding out in-stock products from this
      // capped initial list. A merchant can still reach any in-stock
      // product beyond this page via search (see preview-search/route.ts).
      .eq('has_in_stock_variant', true)
      .order('updated_at', { ascending: false })
      .limit(100)

    previewProducts = data ?? []
  }

  return (
    <TemplateBuilderClient
      categories={categories ?? []}
      previewProducts={previewProducts}
      storeId={activeStoreId}
    />
  )
}