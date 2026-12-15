jest.mock('@/lib/cloudinary', () => ({ deleteImages: jest.fn().mockResolvedValue(undefined) }))

import type { SupabaseClient } from '@supabase/supabase-js'
import { deleteAllCreatives } from '@/lib/creatives'
import { deleteImages } from '@/lib/cloudinary'

/** One page of generated_creatives rows, keyed by store_id, served in order. */
function makeMockSupabase(rowsByStore: Record<string, Array<{ cloudinary_id: string | null }>>) {
  const calls: Array<{ method: string; args: unknown[] }> = []
  let deletedStoreId: string | null = null

  const supabase = {
    from: (table: string) => ({
      select: (...selectArgs: unknown[]) => {
        calls.push({ method: `${table}.select`, args: selectArgs })
        let storeId: string | undefined
        const builder = {
          eq(col: string, val: string) {
            if (col === 'store_id') storeId = val
            calls.push({ method: 'eq', args: [col, val] })
            return builder
          },
          async range(from: number, to: number) {
            calls.push({ method: 'range', args: [from, to] })
            const rows = (storeId ? rowsByStore[storeId] : undefined) ?? []
            return { data: rows.slice(from, to + 1), error: null }
          },
        }
        return builder
      },
      delete: () => ({
        eq: async (col: string, val: string) => {
          if (col === 'store_id') deletedStoreId = val
          calls.push({ method: `${table}.delete.eq`, args: [col, val] })
          return { error: null }
        },
      }),
    }),
  } as unknown as SupabaseClient

  return { supabase, calls, getDeletedStoreId: () => deletedStoreId }
}

describe('deleteAllCreatives', () => {
  beforeEach(() => jest.clearAllMocks())

  it('deletes the Cloudinary assets for every row and returns the count', async () => {
    const { supabase, getDeletedStoreId } = makeMockSupabase({
      'store-a': [{ cloudinary_id: 'pub_1' }, { cloudinary_id: 'pub_2' }, { cloudinary_id: null }],
    })

    const result = await deleteAllCreatives('store-a', supabase)

    expect(deleteImages).toHaveBeenCalledWith(['pub_1', 'pub_2'])
    expect(result).toEqual({ deleted: 3 })
    expect(getDeletedStoreId()).toBe('store-a')
  })

  it('never touches another store\'s rows', async () => {
    const { supabase } = makeMockSupabase({
      'store-a': [{ cloudinary_id: 'pub_a' }],
      'store-b': [{ cloudinary_id: 'pub_b' }],
    })

    await deleteAllCreatives('store-a', supabase)

    expect(deleteImages).toHaveBeenCalledWith(['pub_a'])
    expect(deleteImages).not.toHaveBeenCalledWith(['pub_b'])
  })

  it('does nothing and returns zero when the store has no creatives', async () => {
    const { supabase } = makeMockSupabase({ 'store-a': [] })

    const result = await deleteAllCreatives('store-a', supabase)

    expect(deleteImages).not.toHaveBeenCalled()
    expect(result).toEqual({ deleted: 0 })
  })

  it('throws instead of silently swallowing a read error', async () => {
    const supabase = {
      from: () => ({
        select: () => ({
          eq: function (this: any) { return this },
          range: async () => ({ data: null, error: { message: 'boom' } }),
        }),
      }),
    } as unknown as SupabaseClient

    await expect(deleteAllCreatives('store-a', supabase)).rejects.toThrow('boom')
  })
})
