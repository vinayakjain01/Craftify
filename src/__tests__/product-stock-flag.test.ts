jest.mock('@/lib/paginate', () => ({ fetchAllPagesParallel: jest.fn() }))

import { fetchAllPagesParallel } from '@/lib/paginate'
import { refreshHasInStockFlags } from '@/lib/product-stock-flag'

function mockSupabaseUpdates() {
  const calls: Array<{ value: boolean; ids: string[] }> = []
  const supabase = {
    from: (table: string) => {
      if (table === 'products') {
        return {
          update: (patch: { has_in_stock_variant: boolean }) => ({
            in: async (_col: string, ids: string[]) => {
              calls.push({ value: patch.has_in_stock_variant, ids })
              return { error: null }
            },
          }),
        }
      }
      return { select: () => ({ in: () => ({ eq: () => ({}) }) }) }
    },
  } as any
  return { supabase, calls }
}

describe('refreshHasInStockFlags', () => {
  beforeEach(() => jest.clearAllMocks())

  it('marks products with an in-stock variant true and the rest false', async () => {
    ;(fetchAllPagesParallel as jest.Mock).mockResolvedValue([{ product_id: 'p1' }, { product_id: 'p2' }])
    const { supabase, calls } = mockSupabaseUpdates()
    await refreshHasInStockFlags(['p1', 'p2', 'p3'], supabase)
    expect(calls).toContainEqual({ value: true, ids: ['p1', 'p2'] })
    expect(calls).toContainEqual({ value: false, ids: ['p3'] })
  })

  it('does nothing for an empty product id list', async () => {
    const { supabase, calls } = mockSupabaseUpdates()
    await refreshHasInStockFlags([], supabase)
    expect(fetchAllPagesParallel).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })

  it('swallows an error instead of throwing', async () => {
    ;(fetchAllPagesParallel as jest.Mock).mockRejectedValue(new Error('boom'))
    const { supabase } = mockSupabaseUpdates()
    await expect(refreshHasInStockFlags(['p1'], supabase)).resolves.toBeUndefined()
  })

  it('logs when an update call returns an error, instead of ignoring it', async () => {
    ;(fetchAllPagesParallel as jest.Mock).mockResolvedValue([{ product_id: 'p1' }])
    const supabase = {
      from: (table: string) => {
        if (table === 'products') {
          return { update: () => ({ in: async () => ({ error: { message: 'column does not exist' } }) }) }
        }
        return { select: () => ({ in: () => ({ eq: () => ({}) }) }) }
      },
    } as any
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    await expect(refreshHasInStockFlags(['p1'], supabase)).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('update failed'),
      expect.anything()
    )
    errorSpy.mockRestore()
  })
})
