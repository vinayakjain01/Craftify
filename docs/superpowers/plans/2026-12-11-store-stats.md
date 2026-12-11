# Precomputed Store Stats Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the Dashboard's live, full-catalog-scan computation of Feed Coverage ("N/M in stock" + %) with a single O(1) read of a precomputed `store_stats` row, refreshed at the points that actually change it (sync finishing, a generation batch finishing, a creative being deleted or singly generated) instead of on every page load.

**Architecture:** One new table (`store_stats`, one row per store) plus one Postgres function (`refresh_store_stats`) that does the expensive anti-join once and upserts the row. A small, dependency-light TS module (`src/lib/store-stats.ts`) wraps the RPC call so every trigger site calls the same tested, error-swallowing helper. Five call sites trigger a refresh; the dashboard reads the row instead of scanning.

**Tech Stack:** Next.js App Router, Supabase/Postgres (plpgsql function + RPC), existing BullMQ + DB-poll worker (`catalog-worker.ts`), Jest.

**Spec:** `docs/superpowers/specs/2026-12-11-store-stats-design.md`

## Global Constraints

- Migrations are applied by hand in the Supabase SQL editor, in numeric order — no migration runner. The migration in this plan must be run before any code that calls `refresh_store_stats` deploys (same rule as migration 010 earlier this session).
- `store_stats.store_id` has `references stores(id) on delete cascade` — never add a trigger point that refreshes a store's row as part of deleting that same store.
- Every refresh call site must swallow and log its own errors — a stats-refresh failure must never fail or roll back the action that triggered it (a sync, a generation job, a delete, a single-creative generation).
- `findUncoveredInStockVariants` (generation-queue.ts) is NOT touched or removed — "Generate N missing" still needs the actual list of uncovered variant ids, not just a count.

## Testing approach for this plan (read before Task 1)

Not every task gets a new Jest test. This codebase's existing precedent (confirmed by the complete absence of tests for `shopify-sync.ts`'s call sites, `processBatch`, `processGenerationJob`'s `runJob` path, and every `page.tsx`/API route) draws the unit-test boundary at pure/extractable logic, not at the heavy integration points themselves (Shopify's proxy-agent-dependent client, the image compositor, Cloudinary, Next.js Server Components). This plan follows that same boundary:

- **Fully unit tested (TDD, RED→GREEN):** Task 2 (`store-stats.ts` — all the actual new decision logic: dedup, upsert-call shape, error swallowing) and the one piece of Task 4 that doesn't require running `runJob` (the "not claimable" branch's `storeId: null`).
- **Verified by full suite + manual/log check, no new test file:** every task that only adds a one-line call to an already-tested helper at an existing, heavy integration point (Tasks 3, 5, 6, 7), plus Task 4's BullMQ wiring and Task 8's dashboard read swap. Each such task's steps spell out exactly what to run and look for (reusing the SSH + worker-log + direct-DB-read method already used earlier in this session), so "manual" still means a specific, repeatable check — not "looks right."
- **Task 1 (SQL migration):** verified by a documented SQL query run by hand against Supabase, matching the `-- Verify` convention every migration in `supabase/*.sql` already uses.

## Review Focus

- A store that has never been synced since this ships has no `store_stats` row — the dashboard must read this as "not computed yet" and fall back to a live compute, never as "0 in stock" (Task 8).
- A store with zero in-stock variants must not divide-by-zero computing coverage % on the new read path (Task 8 — the existing `totalInStock > 0 ? ... : 0` guard must survive the query swap).
- `refresh_store_stats` RPC failing (e.g. the store was deleted moments after a job for it completed) must never throw into the caller and block the sync/batch/delete/single-generate it was attached to (Task 2's error-swallowing tests cover the helper; Tasks 3/4/5/6/7 just need to call it correctly).
- The very first refresh for a store (no existing row) must INSERT correctly, not error on a missing row to UPDATE — the `on conflict (store_id) do update` must be exercised both fresh and repeated (Task 1's verify step).
- `processGenerationJob`'s "not claimable" branch (job already picked up by another worker) must return `storeId: null`, not a stale or undefined value that a careless caller might try to refresh anyway (Task 4).

---

### Task 1: `store_stats` table + `refresh_store_stats()` function

**Files:**
- Create: `supabase/011-store-stats.sql`

**Interfaces:**
- Produces: table `public.store_stats(store_id uuid primary key, total_in_stock integer, covered_count integer, uncovered_count integer, computed_at timestamptz)`.
- Produces: Postgres function `public.refresh_store_stats(p_store_id uuid) returns void`, callable as `supabase.rpc('refresh_store_stats', { p_store_id: storeId })`.

- [ ] **Step 1: Write the migration**

```sql
-- ============================================================================
-- 011 — precomputed store stats (Feed Coverage)
--
-- See docs/superpowers/specs/2026-12-11-store-stats-design.md for the full
-- design. One row per store; refreshed at the points that change it (a sync
-- finishing, a generation batch finishing, a creative deleted or singly
-- generated) instead of recomputed on every Dashboard load.
--
-- Run AFTER 010-inventory-tracked-stock.sql, in: Supabase dashboard → SQL Editor.
-- ============================================================================

begin;

create table if not exists public.store_stats (
  store_id        uuid primary key references public.stores(id) on delete cascade,
  total_in_stock  integer not null default 0,
  covered_count   integer not null default 0,
  uncovered_count integer not null default 0,
  computed_at     timestamptz not null default now()
);

comment on table public.store_stats is
  'One row per store — precomputed Feed Coverage numbers. Refreshed by refresh_store_stats(), never written to directly.';

alter table public.store_stats enable row level security;

drop policy if exists store_stats_owner_select on public.store_stats;
create policy store_stats_owner_select on public.store_stats
  for select to authenticated
  using (
    exists (
      select 1 from public.stores s
      where s.id = store_stats.store_id and s.user_id = auth.uid()
    )
  );

create or replace function public.refresh_store_stats(p_store_id uuid)
returns void
language plpgsql
as $$
declare
  v_total     integer;
  v_uncovered integer;
begin
  select count(*) into v_total
  from product_variants v
  join products p on p.id = v.product_id
  where v.store_id = p_store_id
    and v.is_sold_out = false
    and p.status = 'active';

  select count(*) into v_uncovered
  from product_variants v
  join products p on p.id = v.product_id
  where v.store_id = p_store_id
    and v.is_sold_out = false
    and p.status = 'active'
    and not exists (
      select 1 from generated_creatives gc where gc.variant_id = v.id
    );

  insert into store_stats (store_id, total_in_stock, covered_count, uncovered_count, computed_at)
  values (p_store_id, v_total, v_total - v_uncovered, v_uncovered, now())
  on conflict (store_id) do update set
    total_in_stock  = excluded.total_in_stock,
    covered_count   = excluded.covered_count,
    uncovered_count = excluded.uncovered_count,
    computed_at     = excluded.computed_at;
end;
$$;

commit;

-- ── Verify ──────────────────────────────────────────────────────────────────
--   -- Pick a real store_id from your stores table, then:
--   select refresh_store_stats('<store_id>');
--   select * from store_stats where store_id = '<store_id>';
--   -- Run it a second time with the SAME store_id to confirm it updates the
--   -- existing row rather than erroring or inserting a duplicate:
--   select refresh_store_stats('<store_id>');
--   select count(*) from store_stats where store_id = '<store_id>';  -- must be 1
```

- [ ] **Step 2: Verify**

Run the migration in the Supabase SQL editor, then run the `-- Verify` block's three queries by hand against a real store_id from your `stores` table.
Expected: `refresh_store_stats(...)` runs with no error both times; the row's `total_in_stock`/`covered_count`/`uncovered_count` match what you'd expect for that store (spot-check against the Products page's current "in stock" count); the final `count(*)` is exactly `1` (confirms the upsert path, not a duplicate insert).

- [ ] **Step 3: Commit**

```bash
git add supabase/011-store-stats.sql
git commit -m "feat(stats): add store_stats table and refresh_store_stats() function"
```

---

### Task 2: `refreshStoreStats()` / `refreshStatsForBatch()` helpers

**Files:**
- Create: `src/lib/store-stats.ts`
- Test: `src/__tests__/store-stats.test.ts`

**Interfaces:**
- Consumes: `supabase.rpc('refresh_store_stats', { p_store_id: string })` (Task 1).
- Produces: `refreshStoreStats(storeId: string, supabase: SupabaseClient): Promise<void>` — never throws; logs and swallows any RPC error.
- Produces: `refreshStatsForBatch(rows: Array<{ store_id: string }>, supabase: SupabaseClient): Promise<void>` — dedupes `rows` by `store_id` and calls `refreshStoreStats` once per distinct store, in parallel; never throws.

- [ ] **Step 1: Write the failing tests**

```ts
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx jest src/__tests__/store-stats.test.ts`
Expected: FAIL with "Cannot find module '@/lib/store-stats'".

- [ ] **Step 3: Implement `src/lib/store-stats.ts`**

```ts
import type { SupabaseClient } from '@supabase/supabase-js'

export async function refreshStoreStats(storeId: string, supabase: SupabaseClient): Promise<void> {
  // ...
}

export async function refreshStatsForBatch(
  rows: Array<{ store_id: string }>,
  supabase: SupabaseClient
): Promise<void> {
  // ...
}
```

`refreshStoreStats` calls the RPC inside a try/catch (covering both a thrown rejection and an `{ error }` result), logging via `console.error` on failure and always resolving. `refreshStatsForBatch` builds a `Set` of `rows.map(r => r.store_id)` and calls `refreshStoreStats` for each via `Promise.all`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx jest src/__tests__/store-stats.test.ts`
Expected: PASS, 5/5.

- [ ] **Step 5: Commit**

```bash
git add src/lib/store-stats.ts src/__tests__/store-stats.test.ts
git commit -m "feat(stats): add refreshStoreStats/refreshStatsForBatch helpers"
```

---

### Task 3: Wire the refresh into `processBatch()`

**Files:**
- Modify: `src/lib/generation-queue.ts` (`processBatch`, currently `export async function processBatch(` at line 801, returning `{ claimed: claimed.length, completed, failed }` at line 862 — add the import alongside the existing `@/lib/paginate` import at line 55)

**Interfaces:**
- Consumes: `refreshStatsForBatch` (Task 2).

- [ ] **Step 1: Add the call**

At the end of `processBatch`, after the `mapWithConcurrency(claimed, concurrency, ...)` loop and before the `return { claimed: claimed.length, completed, failed }` statement (line 862), add:

```ts
await refreshStatsForBatch(claimed, supabase)
```

Import `refreshStatsForBatch` from `@/lib/store-stats` at the top of the file. This one call covers both of `processBatch`'s callers — `catalog-worker.ts`'s `dbPollTick` (every 3s) and `/api/cron/generate`'s Vercel backstop — without duplicating the dedup logic at either call site.

- [ ] **Step 2: Verify**

Run: `npx jest` (full suite)
Expected: PASS, no regressions (there is no dedicated new test for this task — see "Testing approach" above; the dedup/call logic it relies on is already covered by Task 2).

Then, read the diff: confirm the call is placed after every claimed job has been processed (not before), and that `claimed` (not `pendingJobs`) is passed, since only `claimed` rows carry the full row including `store_id`.

- [ ] **Step 3: Commit**

```bash
git add src/lib/generation-queue.ts
git commit -m "feat(stats): refresh store stats once per batch in processBatch"
```

---

### Task 4: `processGenerationJob` returns `storeId`; wire the BullMQ worker

**Files:**
- Modify: `src/lib/generation-queue.ts` (the `processGenerationJob` function)
- Modify: `src/workers/catalog-worker.ts` (the BullMQ `Worker(QUEUE_NAMES.generation, ...)` processor)
- Test: `src/__tests__/generation-rule-filter.test.ts`'s sibling — add a new test file `src/__tests__/process-generation-job-storeid.test.ts` for the one branch covered below.

**Interfaces:**
- Consumes: `refreshStoreStats` (Task 2).
- Produces: `processGenerationJob(...): Promise<{ processed: boolean; completed: boolean; failed: boolean; storeId: string | null }>` — `storeId` is `null` only in the "not claimable" branch; otherwise it's the claimed job's `store_id`.

- [ ] **Step 1: Write the failing test (the one branch that doesn't require running `runJob`)**

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx jest src/__tests__/process-generation-job-storeid.test.ts`
Expected: FAIL — `storeId` missing from the returned object.

- [ ] **Step 3: Implement**

In `processGenerationJob` (generation-queue.ts): change the return type to include `storeId: string | null`; the "not claimable" early return becomes `{ processed: false, completed: false, failed: false, storeId: null }`; the "completed" and "failed" returns become `{ ..., storeId: job.store_id }`.

In `catalog-worker.ts`'s BullMQ `Worker(QUEUE_NAMES.generation, async job => { ... })` callback: after `const result = await processGenerationJob(...)`, if `result.completed && result.storeId`, call `await refreshStoreStats(result.storeId, admin)` (imported from `@/lib/store-stats`), wrapped so a refresh failure can't affect the BullMQ job's own completion/logging below it.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx jest src/__tests__/process-generation-job-storeid.test.ts`
Expected: PASS.

Then run: `npx jest` (full suite) — Expected: PASS, no regressions.

The "completed" branch's `storeId` pass-through and the `catalog-worker.ts` wiring itself are not covered by a Jest test (both require running `runJob` / a live BullMQ connection — outside this codebase's existing test boundary, see "Testing approach"). Verify manually: after deploying to the worker droplet, trigger one single-creative generation (a path that goes through BullMQ, not the DB-poll batch), tail `pm2 logs catalog-work`, and confirm a `refresh_store_stats` RPC call happens for that job's store right after its "BullMQ job done" log line — then confirm via a direct DB read (same method used earlier this session) that `store_stats.computed_at` for that store just advanced.

- [ ] **Step 5: Commit**

```bash
git add src/lib/generation-queue.ts src/workers/catalog-worker.ts src/__tests__/process-generation-job-storeid.test.ts
git commit -m "feat(stats): return storeId from processGenerationJob, refresh stats on BullMQ completion"
```

---

### Task 5: Wire the refresh into `syncStoreProducts()`

**Files:**
- Modify: `src/lib/shopify-sync.ts`

**Interfaces:**
- Consumes: `refreshStoreStats` (Task 2).

- [ ] **Step 1: Add the call**

Near the end of `syncStoreProducts()`, after variants and images are written (after the `replaceProductVariants`/`replaceProductImages` calls and the `autoGenerateRestockedVariants` call, at the same point the function is about to mark the sync `'completed'`), add a call to `refreshStoreStats(store.id, supabase)`, imported from `@/lib/store-stats`. Wrap it so a failure here logs and continues — it must never stop the sync from being marked completed.

- [ ] **Step 2: Verify**

Run: `npx jest` (full suite) — Expected: PASS, no regressions (`shopify-sync.ts` cannot be imported directly under Jest — see the existing ESM/`https-proxy-agent` note in this file's own history — so this task has no dedicated new test file; see "Testing approach").

Manual verification: run a manual sync for a real store (Settings → Sync Now, or the SSH method used earlier this session), tail `pm2 logs catalog-work` for the sync's completion line, then read `store_stats` for that store directly from the DB and confirm `computed_at` is newer than before the sync and the counts match the Products page's current "in stock" number.

- [ ] **Step 3: Commit**

```bash
git add src/lib/shopify-sync.ts
git commit -m "feat(stats): refresh store stats at the end of every sync"
```

---

### Task 6: Wire the refresh into the creative DELETE route

**Files:**
- Modify: `src/app/api/creatives/[creativeId]/route.ts`

**Interfaces:**
- Consumes: `refreshStoreStats` (Task 2).

- [ ] **Step 1: Add the call**

After the creative row (and its Cloudinary image) is successfully deleted, call `refreshStoreStats(storeId, supabase)` for that creative's store, imported from `@/lib/store-stats`. The route already loads the creative with `stores!inner(user_id)` for the ownership check — extend that select to also return `store_id` (or read it directly off the creative row if already present) so the store id is available without an extra query.

- [ ] **Step 2: Verify**

Run: `npx jest` (full suite) — Expected: PASS, no regressions (no API route in this codebase has a dedicated Jest test — see "Testing approach").

Manual verification: delete one creative from the Creatives page for a test product, then read `store_stats` for that store directly from the DB and confirm `uncovered_count` went up by 1 and `covered_count` went down by 1 (or wait for the next sync/batch refresh to converge — note which, based on how you wired Step 1).

- [ ] **Step 3: Commit**

```bash
git add src/app/api/creatives/[creativeId]/route.ts
git commit -m "feat(stats): refresh store stats after a creative is deleted"
```

---

### Task 7: Wire the refresh into `/api/generate/single`

**Files:**
- Modify: `src/app/api/generate/single/route.ts`

**Interfaces:**
- Consumes: `refreshStoreStats` (Task 2).

- [ ] **Step 1: Add the call**

After the new creative row is successfully inserted, call `refreshStoreStats(storeId, supabase)` for that request's store (the route already has the store id in scope from its existing auth/ownership checks).

- [ ] **Step 2: Verify**

Run: `npx jest` (full suite) — Expected: PASS, no regressions.

Manual verification: generate one creative via this route for a previously-uncovered in-stock variant, then read `store_stats` for that store and confirm `covered_count` went up by 1 and `uncovered_count` went down by 1.

- [ ] **Step 3: Commit**

```bash
git add src/app/api/generate/single/route.ts
git commit -m "feat(stats): refresh store stats after a single creative is generated"
```

---

### Task 8: Dashboard reads `store_stats` instead of scanning

**Files:**
- Modify: `src/app/dashboard/page.tsx`

**Interfaces:**
- Consumes: table `store_stats` (Task 1).

- [ ] **Step 1: Replace the queries**

Replace `totalInStockQuery` and `uncoveredQuery` (and the `uncoveredCount`/`totalInStock`/`coveredInStock` derivation that currently calls `findUncoveredInStockVariants`) with:

```ts
const storeStatsQuery = activeStoreId
  ? supabase.from('store_stats')
      .select('total_in_stock, covered_count, uncovered_count')
      .eq('store_id', activeStoreId)
      .maybeSingle()
  : Promise.resolve({ data: null })
```

If the returned row is `null` (store never synced since this shipped, or a refresh call site was missed), fall back inline to the old live computation for that one request — reuse `findUncoveredInStockVariants` and the old `totalInStockQuery` shape as the fallback path, not a new implementation. Keep the existing `totalInStock > 0 ? ... : 0` divide-by-zero guard on whichever path produced the numbers.

- [ ] **Step 2: Verify**

Run: `npx jest` (full suite) — Expected: PASS, no regressions (no existing test covers this page — see "Testing approach").

Manual verification: open the Dashboard for a store with an existing `store_stats` row (post Task 1-7) and confirm Feed Coverage matches what it showed before this change. Then, for a store with NO `store_stats` row (or temporarily delete its row to simulate this), confirm the dashboard still renders correct numbers via the fallback, not zeros.

- [ ] **Step 3: Commit**

```bash
git add src/app/dashboard/page.tsx
git commit -m "feat(stats): dashboard reads store_stats instead of scanning the catalog live"
```
