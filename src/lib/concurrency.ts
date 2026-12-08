/**
 * @module concurrency
 *
 * Small, dependency-free concurrency helpers shared across the generation
 * pipeline.
 *
 * RESPONSIBILITIES:
 *   - mapWithConcurrency — runs an async mapper over a list with a bounded
 *     number of in-flight calls.
 *   - chunkArray — splits an array into fixed-size sub-arrays.
 *   - withRetry — retries a call a few times on transient network failures.
 */

/**
 * Map `items` through `mapper`, running at most `concurrency` calls at once.
 * Results preserve the original order regardless of completion order.
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []

  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<R>(items.length)
  let nextIndex = 0

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex++
      results[index] = await mapper(items[index], index)
    }
  }

  await Promise.all(Array.from({ length: limit }, worker))
  return results
}

/** Split `items` into consecutive sub-arrays of at most `size` elements each. */
export function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

// Thrown connection-level failures, not application errors a service returns
// as a normal `{ error }` result — retrying those would just fail the same way.
const TRANSIENT_ERROR_PATTERN = /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up/i

/**
 * Retry `fn` on a transient network failure, with exponential backoff.
 *
 * A large catalog sync makes dozens to hundreds of sequential network round
 * trips (Shopify pagination plus chunked Supabase reads/writes); on a small
 * droplet, one flaky connection anywhere in that chain used to abort the
 * entire multi-minute run with no way to resume mid-sync.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  { retries = 3, baseDelayMs = 500 }: { retries?: number; baseDelayMs?: number } = {}
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (err: any) {
      const msg = String(err?.message || err)
      if (attempt >= retries || !TRANSIENT_ERROR_PATTERN.test(msg)) throw err
      await new Promise(resolve => setTimeout(resolve, baseDelayMs * 2 ** attempt))
    }
  }
}
