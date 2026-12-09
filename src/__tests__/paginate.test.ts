import { fetchAllPagesParallel } from '@/lib/paginate'

describe('fetchAllPagesParallel', () => {
  test('splits the total count into pages with correct from/to ranges', async () => {
    const TOTAL = 2500
    const pageQuery = jest.fn((from: number, to: number) =>
      Promise.resolve({
        data: Array.from(
          { length: Math.max(0, Math.min(to, TOTAL - 1) - from + 1) },
          (_, i) => from + i
        ),
        error: null,
      })
    )

    const result = await fetchAllPagesParallel(
      Promise.resolve({ count: 2500, error: null }),
      pageQuery,
      1000,
      'test'
    )

    expect(pageQuery).toHaveBeenCalledTimes(3)
    expect(pageQuery.mock.calls).toEqual([[0, 999], [1000, 1999], [2000, 2999]])
    expect(result).toHaveLength(2500)
  })

  test('starts every page request before waiting on any of them', async () => {
    const deferreds: Array<(value: unknown) => void> = []
    const pageQuery = jest.fn((from: number) =>
      new Promise(resolve => { deferreds.push(resolve) })
        .then(() => ({ data: [from], error: null }))
    )

    const promise = fetchAllPagesParallel(
      Promise.resolve({ count: 3000, error: null }),
      pageQuery,
      1000,
      'test'
    )

    // Let microtasks run without resolving any page — if pages were awaited
    // one at a time, only the first page's deferred would exist yet.
    await Promise.resolve()
    await Promise.resolve()
    expect(deferreds).toHaveLength(3)

    deferreds.forEach(resolve => resolve(undefined))
    await promise
  })

  test('returns an empty array without calling pageQuery when count is zero', async () => {
    const pageQuery = jest.fn()
    const result = await fetchAllPagesParallel(
      Promise.resolve({ count: 0, error: null }),
      pageQuery,
      1000,
      'test'
    )
    expect(result).toEqual([])
    expect(pageQuery).not.toHaveBeenCalled()
  })

  test('throws a labeled error when the count query fails', async () => {
    await expect(
      fetchAllPagesParallel(
        Promise.resolve({ count: null, error: { message: 'boom' } }),
        jest.fn(),
        1000,
        'my-query'
      )
    ).rejects.toThrow('[my-query] count failed: boom')
  })

  test('throws a labeled error when a page query fails', async () => {
    await expect(
      fetchAllPagesParallel(
        Promise.resolve({ count: 1000, error: null }),
        () => Promise.resolve({ data: null, error: { message: 'page boom' } }),
        1000,
        'my-query'
      )
    ).rejects.toThrow('[my-query] page failed: page boom')
  })
})
