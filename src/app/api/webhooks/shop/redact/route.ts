/**
 * POST /api/webhooks/shop/redact
 *
 * Shopify's mandatory GDPR webhook: fired 48 hours after a shop uninstalls the
 * app, asking it to erase that shop's data.
 *
 * Auth:     HMAC signature verification via verifyShopifyWebhook() against the
 *           raw request body and the X-Shopify-Hmac-Sha256 header (no session/bearer auth)
 * Body:     Shopify's shop/redact payload — `shop_domain` is read from the raw JSON body
 * Returns:  200 "OK" on success; 401 "Unauthorized" if the HMAC check fails;
 *           400 "Bad payload" if the body isn't valid JSON
 *
 * Flow: read raw body -> verify HMAC -> parse shop_domain -> look up the
 * store -> deleteStoreData() (see src/lib/store-lifecycle.ts — shared with
 * the dashboard's own merchant-initiated "Remove store" action) -> respond
 * 200.
 */
import { NextRequest, NextResponse } from 'next/server'
import { verifyShopifyWebhook } from '@/lib/shopify-webhook'
import { createClient as createSupabaseAdmin } from '@supabase/supabase-js'
import { deleteStoreData } from '@/lib/store-lifecycle'

export const runtime = 'nodejs'

export async function POST(request: NextRequest) {
  const rawBody = await request.text()
  const hmac = request.headers.get('x-shopify-hmac-sha256')

  if (!verifyShopifyWebhook(rawBody, hmac)) {
    return new NextResponse('Unauthorized', { status: 401 })
  }

  let shopDomain: string | undefined
  try {
    shopDomain = JSON.parse(rawBody)?.shop_domain
  } catch {
    return new NextResponse('Bad payload', { status: 400 })
  }

  if (shopDomain) {
    const admin = createSupabaseAdmin(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )

    const { data: store } = await admin
      .from('stores')
      .select('id')
      .eq('shop_domain', shopDomain)
      .maybeSingle()

    if (store) {
      await deleteStoreData(store.id, admin)
    }
  }

  return new NextResponse('OK', { status: 200 })
}