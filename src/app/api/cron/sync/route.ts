/**
 * GET /api/cron/sync
 *
 * Scheduled full Shopify sync for every active store — queues one 'pending'
 * sync_logs row per store and returns immediately. The catalog worker's
 * DB-poll loop (src/workers/catalog-worker.ts) does the actual sync with no
 * request-lifetime limit. Running every active store's full sync inline in
 * this one request used to mean the real work (and this route's own
 * maxDuration) could get cut off by Vercel's enforced function timeout well
 * before every store finished — the later stores in the loop, or the later
 * chunks of a big store's catalog, silently never got synced.
 *
 * Full (non-incremental) sync is still what gets queued for each store,
 * because inventory can change (e.g. a POS sale) without touching
 * product.updated_at, which an incremental sync would miss. Auto-enqueuing
 * generation for restocked in-stock variants (autoEnqueueChanged) happens
 * inside the worker's sync run, same as before.
 *
 * Called more than once a day (e.g. a crontab on the DigitalOcean worker box
 * hitting this route every few hours, since Vercel Hobby's cron is capped at
 * once daily) — so a store already mid-sync from the previous firing is
 * skipped rather than queued again; claimPendingSyncs has no per-store dedup
 * against two overlapping full syncs for the same store.
 *
 * Auth:    CRON_SECRET bearer token (Authorization: Bearer <CRON_SECRET>), set by Vercel Cron
 * Returns: { results: Array<{ store, queued: true } | { store, skipped: string } | { store, error }> }, or
 *          { message: 'No active stores' }
 *
 * Flow: verify bearer token -> load active stores -> per store, skip if already pending/running else requestSync('cron') -> collect results
 */

import { NextRequest, NextResponse } from 'next/server'
import { createClient as createSupabaseAdmin } from '@supabase/supabase-js'
import { requestSync } from '@/lib/shopify-sync'
import { hasPendingOrRunningSync } from '@/lib/sync-logs'

export const dynamic = 'force-dynamic'

function getAdminClient() {
  return createSupabaseAdmin(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
}

export async function GET(request: NextRequest) {
  const authHeader = request.headers.get('authorization')
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const supabase = getAdminClient()
  const { data: stores } = await supabase
    .from('stores')
    .select('*')
    .eq('is_active', true)

  if (!stores || stores.length === 0) {
    return NextResponse.json({ message: 'No active stores' })
  }

  const results = []

  for (const store of stores) {
    try {
      if (await hasPendingOrRunningSync(store.id, supabase)) {
        results.push({ store: store.shop_domain, skipped: 'sync already in progress' })
        continue
      }
      await requestSync(store.id, 'cron', supabase)
      results.push({ store: store.shop_domain, queued: true })
    } catch (err: any) {
      results.push({ store: store.shop_domain, error: err.message })
    }
  }

  return NextResponse.json({ results })
}
