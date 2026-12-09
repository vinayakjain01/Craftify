/**
 * @module paginate
 *
 * Pages through a Supabase query's full result set in parallel instead of one
 * page at a time. The pattern it replaces — `for (let from = 0; ; from +=
 * PAGE) { await page }` — turns a store's catalog size directly into a
 * sequential round-trip count: a 12,000-row result set at 1,000 rows/page is
 * 12+ round trips to Supabase, one after another, before the caller gets
 * anything back. Fetching the total count once and firing every page
 * request at once cuts that to ~2 round trips regardless of catalog size —
 * this is what made the Dashboard and Products pages slow to render past the
 * initial skeleton once the catalog grew past a few hundred rows.
 */

export interface PageResult<T> {
  data: T[] | null
  error: { message: string } | null
}

export interface CountResult {
  count: number | null
  error: { message: string } | null
}

export async function fetchAllPagesParallel<T>(
  countQuery: PromiseLike<CountResult>,
  pageQuery: (from: number, to: number) => PromiseLike<PageResult<T>>,
  pageSize: number,
  label: string
): Promise<T[]> {
  const { count, error: countError } = await countQuery
  if (countError) throw new Error(`[${label}] count failed: ${countError.message}`)
  const total = count ?? 0
  if (total <= 0) return []

  const pageCount = Math.ceil(total / pageSize)
  const pages = await Promise.all(
    Array.from({ length: pageCount }, (_, i) => pageQuery(i * pageSize, i * pageSize + pageSize - 1))
  )

  const rows: T[] = []
  for (const { data, error } of pages) {
    if (error) throw new Error(`[${label}] page failed: ${error.message}`)
    rows.push(...(data ?? []))
  }
  return rows
}
