/**
 * Regression test for a code-review finding: the DELETE route refreshed
 * store_stats using the request's session-bound Supabase client. That client
 * is RLS-scoped to `authenticated`, and migration 011 only grants `store_stats`
 * a SELECT policy for that role — so the refresh's INSERT/UPDATE was silently
 * rejected by RLS every time, and Feed Coverage never updated after a delete.
 */
jest.mock('@/lib/cloudinary', () => ({ deleteImage: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/lib/store-stats', () => ({ refreshStoreStats: jest.fn().mockResolvedValue(undefined) }))

const ADMIN_SENTINEL = { __kind: 'admin-client' }
jest.mock('@/lib/generation-queue', () => ({ getAdminClient: jest.fn(() => ADMIN_SENTINEL) }))

const SESSION_SENTINEL = { __kind: 'session-client' }
jest.mock('@/lib/supabase/server', () => ({
  createClient: jest.fn(async () => ({
    __kind: 'session-client',
    auth: { getUser: jest.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
    from: jest.fn((table: string) => {
      if (table === 'generated_creatives') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: {
                  cloudinary_id: null,
                  store_id: 'store-1',
                  stores: { user_id: 'user-1' },
                },
              }),
            }),
          }),
          delete: () => ({ eq: async () => ({ error: null }) }),
        }
      }
      throw new Error(`unexpected table: ${table}`)
    }),
  })),
}))

import { DELETE } from '@/app/api/creatives/[creativeId]/route'
import { refreshStoreStats } from '@/lib/store-stats'

describe('DELETE /api/creatives/:id — store_stats refresh client', () => {
  it('refreshes store_stats with the admin client, not the session client', async () => {
    await DELETE({} as any, { params: Promise.resolve({ creativeId: 'creative-1' }) })

    expect(refreshStoreStats).toHaveBeenCalledWith('store-1', ADMIN_SENTINEL)
    expect(refreshStoreStats).not.toHaveBeenCalledWith('store-1', SESSION_SENTINEL)
  })
})
