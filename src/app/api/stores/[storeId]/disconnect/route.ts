/**
 * POST /api/stores/[storeId]/disconnect
 *
 * Merchant-initiated disconnect from inside Craftify's dashboard. Freezes the
 * store exactly like the app/uninstalled webhook does (same shared
 * disconnectStore() function) — stops syncing and generation, clears the
 * now-unusable tokens — but never deletes catalog data. Reconnecting (via the
 * existing Reconnect flow) restores everything.
 *
 * Craftify cannot force-uninstall itself from the merchant's Shopify admin —
 * Shopify gives apps no such capability. This only stops Craftify from
 * touching the store; removing the app itself is still a Shopify-side action.
 *
 * Auth:     Supabase session cookie (supabase.auth.getUser()) plus a check
 *           that the store's user_id matches the session user
 * Returns:  { success: true } on success; 401 if not signed in; 404 if the
 *           store doesn't exist or isn't owned by this user
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createClient as createSupabaseAdmin } from '@supabase/supabase-js'
import { disconnectStore } from '@/lib/store-lifecycle'

function getAdminClient() {
  return createSupabaseAdmin(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ storeId: string }> }
) {
  const { storeId } = await params

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { data: store } = await supabase
    .from('stores')
    .select('id')
    .eq('id', storeId)
    .eq('user_id', user.id)
    .single()

  if (!store) {
    return NextResponse.json({ error: 'Store not found' }, { status: 404 })
  }

  await disconnectStore(storeId, getAdminClient())

  return NextResponse.json({ success: true })
}
