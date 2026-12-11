# Precomputed Store Stats — Design

## Intent and why

The Dashboard's "Feed coverage" card recomputes live on every page load:
`findUncoveredInStockVariants` (generation-queue.ts) pages through every
in-stock variant id for the store AND every covered variant id, then diffs
them in Node. On a catalog like GAIA by Archie's (~1,697 in-stock products,
several variants each), that's thousands of rows crossing the wire just to
produce two numbers — on every single dashboard visit. This is the single
biggest remaining driver of Dashboard load latency after the earlier
pagination fix.

The fix: a one-row-per-store `store_stats` table holding the Feed Coverage
numbers, refreshed at the few points that actually change them (a sync
finishing, a generation batch finishing, a creative being deleted) instead
of on every page load. The dashboard then does a single indexed row read.

## Goals

- Dashboard's Feed Coverage numbers come from a single O(1) row read, not a
  live scan over the catalog.
- Numbers stay correct — no permanent drift between what's stored and
  what's actually true.
- A future code path that forgets to trigger a refresh degrades to
  "momentarily stale, corrected at the next sync/generation," never to
  "permanently wrong."

## Non-goals

- Product / template / creative / rule *counts* on the dashboard — these
  are already O(1) indexed `count(*)` queries (`head: true`). No problem
  exists there to solve.
- The Generation Queue widget (pending / processing / failed). These are
  meant to be live as jobs process; precomputing them at sync/generation
  checkpoints would make them visibly wrong mid-batch. (Separately, that
  widget currently fetches every job row just to count 3 buckets in JS —
  worth switching to 3 `head: true` counts, but that's an unrelated, much
  smaller fix, not part of this design.)
- A general-purpose caching layer. This is scoped to the one computation
  that is actually expensive: Feed Coverage.

## Anti-goals

- A dashboard that shows high coverage while products obviously have no
  creative, because some write path forgot to refresh the row.
- A new background scheduler. This reuses points that already exist in the
  sync and generation pipelines — it doesn't invent a new one.

## Constraints

- Supabase/Postgres; PostgREST from the app, plus `supabase.rpc(...)` for
  the compute function.
- Two runtimes write to the same Postgres: the Vercel app and the
  DigitalOcean worker. A refresh trigger can live on either side.
- Migrations are applied by hand (pasted into the Supabase SQL editor, in
  numeric order) — no migration runner. See `supabase/0xx-*.sql`.

## Approaches considered

1. **Fix the SQL, keep it live (no new table).** Replace the fetch-and-diff
   in Node with a single Postgres anti-join query, called once instead of
   today's two paginated scans. Always accurate, nothing to maintain, but
   still a live scan on every dashboard load — cheaper, not free, and
   doesn't help as the catalog keeps growing.
2. **A stats table, updated by every write site.** Every place touching
   products/variants/creatives increments or decrements counters directly.
   Fastest possible read, but every future code path that mutates this data
   has to remember to keep the counters in sync — the classic way these
   numbers drift in SaaS dashboards, and a drift bug is silent until
   someone notices the dashboard is lying.
3. **A stats table, refreshed at the points that actually change it
   (chosen).** Same table as #2, but instead of scattering increments,
   recompute the whole row — using #1's efficient SQL — once, at the small
   number of points where sync or generation actually finish. Gets #2's
   read speed without #2's drift risk: the recompute logic lives in one
   function, triggered from a handful of well-known completion points.

Chosen: **#3**, for the reasons above.

## Design

### Schema — `store_stats`

One row per store. Holds only the Feed Coverage numbers — the one thing
this design exists to make cheap to read.

```sql
create table if not exists public.store_stats (
  store_id        uuid primary key references public.stores(id) on delete cascade,
  total_in_stock  integer not null default 0,
  covered_count   integer not null default 0,
  uncovered_count integer not null default 0,
  computed_at     timestamptz not null default now()
);
```

### Compute — `refresh_store_stats(p_store_id uuid)`

A single Postgres function that does the anti-join directly in the
database (reusing the existing `idx_product_variants_sold_out` and
`idx_generated_creatives_variant` indexes) and upserts the one row:

```sql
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
```

Called from the app/worker as `supabase.rpc('refresh_store_stats', { p_store_id: storeId })`.

### Refresh trigger points

Each of these calls `refresh_store_stats` for the one store it just
affected. None of them should let a refresh failure fail the triggering
action — log and swallow, matching this codebase's existing pattern for
non-critical side effects (e.g. `deleteImages`'s per-chunk `.catch`).

1. **End of `syncStoreProducts()`** in `shopify-sync.ts` — after variants
   and images are written, before the sync is marked `'completed'`. This is
   what picks up `total_in_stock` changes from stock/status changes.
2. **Inside `processBatch()` itself** (`generation-queue.ts`), right after
   its `mapWithConcurrency` loop, once per *distinct* `store_id` among the
   batch's `claimed` rows (already available — `claimed` is `select('*')`)
   — not once per job. `processBatch()` has two callers: `catalog-worker.ts`'s
   `dbPollTick` (every 3s, the normal path) and `/api/cron/generate`'s
   Vercel cron backstop (used specifically when the worker droplet is
   down — see ARCHITECTURE.md §10). Putting the hook inside the shared
   function, rather than bolting it onto `catalog-worker.ts` alone, means
   both callers get it without duplicating the per-batch dedup logic —
   and means the backstop path (exactly when staleness would otherwise
   hide for up to a day, until the next sync) stays covered too.
3. **The BullMQ job-completion path**, if it is actually live in this
   deployment (ARCHITECTURE.md documents DB-poll as the primary execution
   path, with BullMQ as secondary) — same treatment, per completed job's
   store, debounced the same way if call volume warrants it.
4. **Manual creative delete — `creatives/[creativeId]/route.ts` (DELETE)
   only.** This is the sole creative-delete surface in the app today; no
   bulk-delete route exists (confirmed by search). `deleteStoreData()` in
   `store-lifecycle.ts` deletes the whole store, which cascades away the
   `store_stats` row itself (its own `on delete cascade`) along with
   everything else — refreshing it there would mean refreshing a row
   moments before it's deleted, so it is deliberately *not* a trigger
   point.
5. **`/api/generate/single/route.ts`** — the one path that creates a
   creative synchronously, outside the job queue, and so isn't caught by
   trigger #2 or #3.

### Dashboard read side

`dashboard/page.tsx`'s `totalInStockQuery` and `uncoveredQuery` are
replaced by a single read:

```ts
supabase.from('store_stats')
  .select('total_in_stock, covered_count, uncovered_count')
  .eq('store_id', activeStoreId)
  .maybeSingle()
```

`findUncoveredInStockVariants` itself is untouched — the "Generate N
missing" button still needs the actual list of uncovered variant ids to
act on, not just the count. Only the dashboard's own count display stops
calling it.

### Resilience / fallback

If no `store_stats` row exists yet for a store (not synced since this
shipped, or a refresh call site was missed), the dashboard falls back
inline to today's live computation for that one request. An absent row
must never be read as "zero" — it means "not computed yet," not "nothing
in stock."

### Left to the builder

- Exact placement of the refresh call within `syncStoreProducts()`.
- Whether the BullMQ job-completion path (trigger #3) is live code in this
  deployment; if it's dead, skip wiring it and say so rather than wiring a
  path nothing calls.
- Migration file numbering (next available `supabase/0NN-*.sql`).
- RLS policy for `store_stats` (owner-via-store `select`, matching the
  existing pattern on `product_variants` / `generated_creatives` in
  migration 002); service role bypasses as usual.
