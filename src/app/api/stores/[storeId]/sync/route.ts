/**
 * POST /api/stores/[storeId]/sync
 *
 * Queues a full Shopify catalog sync for one store — inserts a 'pending'
 * sync_logs row and returns immediately. The catalog worker's DB-poll loop
 * (src/workers/catalog-worker.ts) picks it up and does the actual work with
 * no request-lifetime limit. Running the sync inline in this route used to
 * mean large catalogs silently got cut off mid-way by Vercel's real function
 * timeout (well under the 300s this route used to request), leaving a chunk
 * of products with no variants/images synced and no error surfaced anywhere.
 *
 * Callable both by an authenticated user (manual re-sync from the UI) and
 * internally (e.g. an OAuth callback or cron job) via a shared secret header.
 *
 * Auth:     either (a) x-internal-secret header matching process.env.CRON_SECRET,
 *           or (b) a Supabase session cookie (supabase.auth.getUser()) plus a
 *           check that the store's user_id matches the session user
 * Returns:  { success: true, queued: true } once the request is recorded;
 *           actual progress/result is available from GET /api/shopify/sync/status
 *
 * Flow: internal-secret path -> requestSync() and return
 *       user path -> verify session -> verify store ownership -> requestSync() -> return
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createClient as createSupabaseAdmin } from '@supabase/supabase-js'
import { requestSync } from '@/lib/shopify-sync'

export const dynamic = 'force-dynamic'

function getAdminClient() {
  return createSupabaseAdmin(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
}

// Called by the user from the UI (authenticated)
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ storeId: string }> }
) {
  const { storeId } = await params

  // Allow internal calls (from callback or cron) via secret header
  const internalSecret = request.headers.get('x-internal-secret')
  if (internalSecret === process.env.CRON_SECRET) {
    try {
      await requestSync(storeId, 'manual', getAdminClient())
      return NextResponse.json({ success: true, queued: true })
    } catch (err: any) {
      return NextResponse.json({ error: err?.message ?? 'Failed to queue sync' }, { status: 500 })
    }
  }

  // Normal user-authenticated call
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // Verify the store belongs to this user
  const { data: store } = await supabase
    .from('stores')
    .select('id')
    .eq('id', storeId)
    .eq('user_id', user.id)
    .single()

  if (!store) {
    return NextResponse.json({ error: 'Store not found' }, { status: 404 })
  }

  try {
    await requestSync(storeId, 'manual', getAdminClient())
    return NextResponse.json({ success: true, queued: true })
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? 'Failed to queue sync' }, { status: 500 })
  }
}
