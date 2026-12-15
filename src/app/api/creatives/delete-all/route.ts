import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getAdminClient } from '@/lib/generation-queue'
import { deleteAllCreatives } from '@/lib/creatives'
import { refreshStoreStats } from '@/lib/store-stats'

/**
 * POST /api/creatives/delete-all
 *
 * Deletes every generated_creatives row for one store (all placements —
 * catalog/feed/story/reel), plus their Cloudinary assets. Rows disappear
 * from the feed as a side effect of the delete — the feed route reads
 * generated_creatives live, nothing else to clean up there.
 *
 * Auth:    Supabase session cookie; ownership verified via a direct store
 *          row lookup (store_id must belong to this user)
 * Body:    { storeId: string }
 * Returns: { success: true, deleted: number }
 *
 * Flow: authenticate -> verify store ownership -> deleteAllCreatives()
 *       (admin client — bulk operation, not scoped per-row like the single
 *       DELETE route) -> refresh store_stats
 */
export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { storeId } = await request.json()
  if (!storeId) return NextResponse.json({ error: 'storeId required' }, { status: 400 })

  const { data: store } = await supabase
    .from('stores').select('id').eq('id', storeId).eq('user_id', user.id).single()
  if (!store) return NextResponse.json({ error: 'Store not found' }, { status: 404 })

  const adminSupabase = getAdminClient()

  try {
    const { deleted } = await deleteAllCreatives(storeId, adminSupabase)
    await refreshStoreStats(storeId, adminSupabase)
    return NextResponse.json({ success: true, deleted })
  } catch (err: any) {
    return NextResponse.json({ error: err.message || 'Delete failed' }, { status: 500 })
  }
}
