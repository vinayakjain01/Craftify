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
--
-- MUST run before BOTH: (1) the worker code that writes this column
-- deploys, and (2) the Products page code that reads it deploys — the page
-- query silently ignores a missing-column error and just shows an empty "In
-- Stock" list rather than throwing (see products/page.tsx).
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
