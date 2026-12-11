import { refreshStoreStats, refreshStatsForBatch } from '@/lib/store-stats'

function mockSupabase(rpcImpl: (...args: any[]) => Promise<{ error: any }>) {
  return { rpc: jest.fn(rpcImpl) } as any
}

describe('refreshStoreStats', () => {
  it('calls the refresh_store_stats RPC with the given store id', async () => {
    const rpc = jest.fn().mockResolvedValue({ error: null })
    await refreshStoreStats('store-1', { rpc } as any)
    expect(rpc).toHaveBeenCalledWith('refresh_store_stats', { p_store_id: 'store-1' })
  })

  it('swallows an RPC error instead of throwing', async () => {
    const supabase = mockSupabase(async () => ({ error: { message: 'boom' } }))
    await expect(refreshStoreStats('store-1', supabase)).resolves.toBeUndefined()
  })

  it('swallows a thrown rejection instead of throwing', async () => {
    const supabase = { rpc: jest.fn().mockRejectedValue(new Error('network down')) } as any
    await expect(refreshStoreStats('store-1', supabase)).resolves.toBeUndefined()
  })
})

describe('refreshStatsForBatch', () => {
  it('calls refreshStoreStats once per distinct store_id', async () => {
    const rpc = jest.fn().mockResolvedValue({ error: null })
    const supabase = { rpc } as any
    await refreshStatsForBatch(
      [{ store_id: 'a' }, { store_id: 'b' }, { store_id: 'a' }],
      supabase
    )
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(rpc).toHaveBeenCalledWith('refresh_store_stats', { p_store_id: 'a' })
    expect(rpc).toHaveBeenCalledWith('refresh_store_stats', { p_store_id: 'b' })
  })

  it('does nothing for an empty batch', async () => {
    const rpc = jest.fn().mockResolvedValue({ error: null })
    await refreshStatsForBatch([], { rpc } as any)
    expect(rpc).not.toHaveBeenCalled()
  })
})
