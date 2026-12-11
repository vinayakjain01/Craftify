import { processGenerationJob } from '@/lib/generation-queue'

describe('processGenerationJob — not claimable', () => {
  it('returns storeId: null when the job cannot be claimed', async () => {
    const supabase = {
      from: () => ({
        update: () => ({ eq: () => ({ eq: () => ({ select: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }) }),
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { status: 'processing' }, error: null }) }) }),
      }),
    } as any

    const result = await processGenerationJob('job-1', supabase)
    expect(result).toEqual({ processed: false, completed: false, failed: false, storeId: null })
  })
})
