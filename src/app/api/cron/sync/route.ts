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
 * This is the once-daily baseline (Vercel Hobby's cron is capped at once
 * daily). More-frequent syncing comes from the worker's own in-process
 * scheduler (src/workers/catalog-worker.ts's SYNC_SCHEDULE_INTERVAL_HOURS),
 * which calls the same queueActiveStoreSyncs() this route does — both skip a
 * store already mid-sync from a previous firing rather than queuing it again,
 * since claimPendingSyncs has no per-store dedup against two overlapping full
 * syncs for the same store.
 *
 * Auth:    CRON_SECRET bearer token (Authorization: Bearer <CRON_SECRET>), set by Vercel Cron
 * Returns: { results: Array<{ store, queued: true } | { store, skipped: string } | { store, error }> }, or
 *          { message: 'No active stores' }
 *
 * Flow: verify bearer token -> queueActiveStoreSyncs() -> return its results
 */

import { NextRequest, NextResponse } from 'next/server'
import { createClient as createSupabaseAdmin } from '@supabase/supabase-js'
import { queueActiveStoreSyncs } from '@/lib/shopify-sync'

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

  const results = await queueActiveStoreSyncs(getAdminClient())
  if (results.length === 0) {
    return NextResponse.json({ message: 'No active stores' })
  }
  return NextResponse.json({ results })
}
