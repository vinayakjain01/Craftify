# Products Page In-Stock Flag Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the Products page's live, join-and-dedupe computation of "which products have an in-stock variant" with a denormalized `products.has_in_stock_variant` column, maintained at sync time, so the "In Stock" view becomes a plain single-table filtered query instead of fetching every in-stock variant row on every page load/search/page-click.

**Architecture:** (No separate spec file — folded in here per explicit instruction.) `fetchInStockProductIds` (products/page.tsx) currently filters via `product_variants!inner(is_sold_out)`, a real SQL join that returns one row per matching VARIANT, not per product — on this catalog (~36,500 in-stock variants) that's dozens of parallel 1000-row pages fetched and deduped in JS on every single page view, just to find 10 product ids. The fix: add `has_in_stock_variant boolean` to `products`, written once per sync (when the worker already has every variant's fresh `is_sold_out` value) via a new small helper module, `src/lib/product-stock-flag.ts`, mirroring the testing/trigger-point pattern already used for `store_stats` (migration 011) earlier this session. The Products page then does a plain `.eq('has_in_stock_variant', true)` filter — no join, no fan-out, no JS dedup — the same shape query the "All Products" branch already uses.

**Tech Stack:** Next.js App Router, Supabase/Postgres, the existing `fetchAllPagesParallel`/`chunkArray` helpers, Jest.

**Spec:** None — this plan's Architecture section above is the design; no separate doc was written for this change.

## Global Constraints

- Migrations are applied by hand in the Supabase SQL editor, in numeric order — no migration runner. This plan's migration (012) must run before the sync code that writes `has_in_stock_variant` deploys (same rule as every earlier migration this session).
- The new sync-time refresh must never fail or roll back the sync it's attached to — swallow and log, like `refreshStoreStats` (Task 1 of the earlier store_stats plan) already does.
- `product_variants.is_sold_out` is the single source of truth for "in stock" — `has_in_stock_variant` is read back from it after variants are upserted, never recomputed independently in JS, so the two can't drift apart.
- Only the products touched by a given sync batch get their flag refreshed (same scoping `replaceProductVariants`'s own reconciliation already uses) — a sync must never need to touch every product in the store to update a few.

## Testing approach for this plan

Same boundary as the store_stats plan: pure/extractable logic (Task 2) is unit tested; the heavy integration points (`shopify-sync.ts`'s wiring in Task 3, `products/page.tsx` in Task 4) are verified by the full Jest suite plus a manual check, since neither is importable/tested directly in this codebase today (`shopify-sync.ts`'s ESM `https-proxy-agent` dependency; no `page.tsx` in this app has ever had a direct test). Task 1 (SQL migration) is verified by a documented SQL check, matching every other migration's `-- Verify` convention.

## Review Focus

- A store that has never run a sync since this ships has every `has_in_stock_variant` row at its column default (`false`) until migration 012's backfill runs — the backfill must cover existing data, not just future syncs, or the "In Stock" view would show empty for every already-synced store (Task 1).
- A product whose last variant goes out of stock mid-sync must flip to `false`, not just stay `true` from a previous sync — the refresh must cover the "no longer in stock" direction too, not only "newly in stock" (Task 2 — the "marks the rest false" test).
- An incremental sync that only touches 50 of 7,364 products must only update those 50 products' flags — never silently reset or ignore the other ~7,300 untouched products' existing flags (Task 2/3 — scoping to the synced batch, not the whole store).
- The Products page's search/tag filters must keep working unchanged on the new column-based query (Task 4 — `ilike`/`contains` filters carry over exactly as the "All Products" branch already proves them).
- A `has_in_stock_variant` refresh failure (e.g. a transient DB error) must never fail the sync it's attached to, mirroring `refreshStoreStats`'s own error-swallowing contract (Task 2's error test).

---

### Task 1: `has_in_stock_variant` column + index + backfill

**Files:**
- Create: `supabase/012-products-in-stock-flag.sql`

**Interfaces:**
- Produces: column `public.products.has_in_stock_variant boolean not null default false`.
- Produces: index `idx_products_store_in_stock on products(store_id, has_in_stock_variant, updated_at desc)`.

- [ ] **Step 1: Write the migration**

```sql
-- ============================================================================
-- 012 — denormalized in-stock flag on products
--
-- fetchInStockProductIds (products/page.tsx) finds "products with an
-- in-stock variant" via a join on product_variants, which returns one row
-- per matching VARIANT — on a large catalog that means fetching every
-- in-stock variant's row on every single Products page view just to find 10
-- product ids. This column is written once per sync instead (see
-- src/lib/product-stock-flag.ts), so the Products page becomes a plain
-- single-table filter.
--
-- Run AFTER 011-store-stats.sql, in: Supabase dashboard → SQL Editor.
-- ============================================================================

begin;

alter table public.products add column if not exists has_in_stock_variant boolean not null default false;

create index if not exists idx_products_store_in_stock
  on public.products (store_id, has_in_stock_variant, updated_at desc);

commit;

-- One-time backfill for already-synced stores — without this, every
-- existing product starts at the column default (false) and the "In Stock"
-- view would show empty until each store's next full sync runs (today,
-- every 8h — see SYNC_SCHEDULE_INTERVAL_HOURS). Safe to re-run.
update public.products p
set has_in_stock_variant = exists (
  select 1 from public.product_variants v
  where v.product_id = p.id and v.is_sold_out = false
);

-- ── Verify ──────────────────────────────────────────────────────────────────
--   -- Pick a real store_id you know has in-stock products, then:
--   select count(*) from products where store_id = '<store_id>' and has_in_stock_variant = true;
--   -- Compare against the Products page's current "In Stock" count for that
--   -- store (or, more precisely, the distinct-product-count the old join
--   -- query would have produced) — they should match.
```

- [ ] **Step 2: Verify**

Run the migration in the Supabase SQL editor (including the backfill statement, which is outside the `begin/commit` block so it can be re-run independently if needed). Run the `-- Verify` query against a real store_id and compare against the Products page's current "In Stock" product count.
Expected: the counts match.

- [ ] **Step 3: Commit**

```bash
git add supabase/012-products-in-stock-flag.sql
git commit -m "feat(products): add has_in_stock_variant column, index, and backfill"
```

---

### Task 2: `refreshHasInStockFlags()` helper

**Files:**
- Create: `src/lib/product-stock-flag.ts`
- Test: `src/__tests__/product-stock-flag.test.ts`

**Interfaces:**
- Consumes: `fetchAllPagesParallel` (`@/lib/paginate`), `chunkArray` (`@/lib/concurrency`).
- Produces: `refreshHasInStockFlags(productIds: string[], supabase: SupabaseClient): Promise<void>` — for the given product ids, sets `has_in_stock_variant = true` on the ones with ≥1 `is_sold_out = false` variant and `= false` on the rest; never throws; no-ops on an empty array.

- [ ] **Step 1: Write the failing tests**

```ts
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
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx jest src/__tests__/product-stock-flag.test.ts`
Expected: FAIL with "Cannot find module '@/lib/product-stock-flag'".

- [ ] **Step 3: Implement `src/lib/product-stock-flag.ts`**

```ts
import type { SupabaseClient } from '@supabase/supabase-js'
import { chunkArray } from '@/lib/concurrency'
import { fetchAllPagesParallel } from '@/lib/paginate'

const CHUNK_SIZE = 200
const PAGE_SIZE = 1000

export async function refreshHasInStockFlags(productIds: string[], supabase: SupabaseClient): Promise<void> {
  if (productIds.length === 0) return
  try {
    // ...
  } catch (err: any) {
    console.error('[product-stock-flag] refresh failed:', err?.message ?? err)
  }
}
```

Inside the `try`: for each `chunkArray(productIds, CHUNK_SIZE)` chunk, call `fetchAllPagesParallel<{ product_id: string }>` with a count query and a page query that both do `supabase.from('product_variants').select('product_id'[, {count:'exact',head:true}]).in('product_id', chunk).eq('is_sold_out', false)` (the page query additionally `.order('product_id', {ascending:true}).range(from,to)`), `PAGE_SIZE`, and a label — collect every chunk's rows' `product_id` into one `Set<string>` (`inStockIds`). Then `outOfStockIds = productIds.filter(id => !inStockIds.has(id))`. Finally, for `chunkArray(Array.from(inStockIds), CHUNK_SIZE)` call `supabase.from('products').update({ has_in_stock_variant: true }).in('id', chunk)`, and the same for `outOfStockIds` with `false`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx jest src/__tests__/product-stock-flag.test.ts`
Expected: PASS, 3/3.

- [ ] **Step 5: Commit**

```bash
git add src/lib/product-stock-flag.ts src/__tests__/product-stock-flag.test.ts
git commit -m "feat(products): add refreshHasInStockFlags helper"
```

---

### Task 3: Wire the refresh into `syncStoreProducts()`

**Files:**
- Modify: `src/lib/shopify-sync.ts` (`syncProducts`, currently `await replaceProductVariants(...)` at line 455, `await replaceProductImages(...)` at line 456 — add the import alongside the existing `@/lib/store-stats` import at line 29)

**Interfaces:**
- Consumes: `refreshHasInStockFlags` (Task 2).

- [ ] **Step 1: Add the call**

Right after `await replaceProductVariants(supabase, store.id, productIdByShopifyId, shopifyProducts)` (line 455) — variants' `is_sold_out` values are only authoritative in the DB once that call returns — add:

```ts
await refreshHasInStockFlags(Array.from(productIdByShopifyId.values()), supabase)
```

Import `refreshHasInStockFlags` from `@/lib/product-stock-flag`. Scope is deliberately the same product id set `replaceProductVariants` was just given — the products touched by THIS sync, not the whole store.

- [ ] **Step 2: Verify**

Run: `npx jest` (full suite)
Expected: PASS, no regressions (no dedicated new test for this task — see "Testing approach"; the logic it calls is already covered by Task 2).

Then read the diff: confirm the call is placed after `replaceProductVariants` (not before, and not concurrently with it), and that it passes `productIdByShopifyId.values()` (the synced batch), not some other list.

Manual verification: run a manual sync for a real store, then read a few `products` rows directly from the DB (same method used earlier this session) and confirm `has_in_stock_variant` matches whether that product actually has an `is_sold_out = false` variant.

- [ ] **Step 3: Commit**

```bash
git add src/lib/shopify-sync.ts
git commit -m "feat(products): refresh has_in_stock_variant at the end of every sync"
```

---

### Task 4: Products page reads the new column

**Files:**
- Modify: `src/app/dashboard/products/page.tsx`

**Interfaces:**
- Consumes: column `products.has_in_stock_variant` (Task 1).

- [ ] **Step 1: Replace `fetchInStockProductIds` and the `stock === 'in_stock'` branch**

Delete `fetchInStockProductIds` (lines 39-75) entirely — it's no longer needed. Unify the `if (stock === 'in_stock') { ... } else { ... }` block (lines 124-169) into one path: build `countQuery`/`query` exactly as the current `else` branch already does (lines 147-165), but conditionally chain `.eq('has_in_stock_variant', true)` onto both when `stock === 'in_stock'`. This removes the two-step "fetch all matching ids, slice, then fetch the page's full rows" dance entirely — the single query now does the real pagination, the same way the "All Products" path always has.

Keep the `product_images`/`product_variants` embed (`PRODUCT_COLUMNS`) and the `.eq('product_images.is_primary', true)` filter unchanged — those aren't part of this fix.

- [ ] **Step 2: Verify**

Run: `npx jest` (full suite)
Expected: PASS, no regressions (no existing test covers this page — see "Testing approach").

Manual verification: open the Products page's "In Stock" view (default) and confirm it loads noticeably faster and shows the same products as before. Confirm search and tag filters still work on the "In Stock" view. Confirm "All Products" is unaffected (it already used this exact query shape). Confirm pagination (page 2, 3, ...) still returns the right slice.

- [ ] **Step 3: Commit**

```bash
git add src/app/dashboard/products/page.tsx
git commit -m "feat(products): read has_in_stock_variant instead of joining on every page load"
```
