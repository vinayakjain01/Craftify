import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { deleteImage } from '@/lib/cloudinary'
import { refreshStoreStats } from '@/lib/store-stats'
import { getAdminClient } from '@/lib/generation-queue'

/**
 * DELETE /api/creatives/:id
 *
 * Deletes one generated creative: its row plus its Cloudinary asset
 * (best-effort). Reads from `generated_creatives` (v2), not the legacy
 * `generated_images` — that table has no variant/image dimension, so once a
 * product's variants and images each get their own creative, it can only
 * ever represent the last one written. generated_creatives carries store_id
 * directly, so ownership is a plain join instead of going through products.
 *
 * Auth:    Supabase session cookie (supabase.auth.getUser()); ownership
 *          verified via a join to stores(user_id) on the creative's store
 * Returns: { success: true }
 *
 * Flow: authenticate -> load creative joined to stores(user_id) -> 404 if missing/not owned
 *       -> best-effort delete Cloudinary asset -> delete the row
 */
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ creativeId: string }> }
) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { creativeId } = await params

  const { data: creative } = await supabase
    .from('generated_creatives')
    .select('cloudinary_id, store_id, stores!inner(user_id)')
    .eq('id', creativeId)
    .single()

  if (!creative || (creative as any).stores?.user_id !== user.id) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  if (creative.cloudinary_id) {
    try { await deleteImage(creative.cloudinary_id) } catch { /* best-effort */ }
  }

  await supabase.from('generated_creatives').delete().eq('id', creativeId)
  // The session client is RLS-scoped to `authenticated`, which has no
  // insert/update policy on store_stats (SELECT only, see migration 011) —
  // refresh_store_stats's upsert needs the service-role client.
  await refreshStoreStats(creative.store_id, getAdminClient())
  return NextResponse.json({ success: true })
}
