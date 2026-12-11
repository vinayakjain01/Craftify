-- ============================================================================
-- 010 — stock = status + tracked inventory, not raw quantity
--
-- Migration 002's is_sold_out was:
--   inventory_quantity <= 0 and inventory_policy = 'deny'
--
-- A variant that never had Shopify's "Track quantity" toggle turned on always
-- reports inventory_quantity = 0, so that formula counted every untracked
-- variant as sold out — even though Shopify itself never blocks its
-- purchase. New rule, matching how the merchant actually manages stock:
--
--   - product status != 'active' (set to draft in Shopify admin)  -> sold out
--   - otherwise, sold out only when inventory IS tracked, quantity <= 0,
--     and the policy blocks overselling ('deny')
--   - an untracked variant on an active product is always in stock
--
-- `status` can't be read off `products` directly inside a generated column —
-- Postgres only allows referencing columns on the same row — so it's
-- mirrored onto product_variants. shopify-sync.ts writes both from the same
-- ShopifyProduct in the same upsert, so the copy can't drift.
--
-- Run AFTER 002-v2-variants-schema.sql, in: Supabase dashboard → SQL Editor.
-- ============================================================================

begin;

alter table public.product_variants add column if not exists inventory_tracked boolean not null default true;
alter table public.product_variants add column if not exists status text not null default 'active';

-- Postgres can't ALTER a generated column's expression in place — drop and
-- recreate it. CASCADE takes the old sold-out index with it; recreated below.
alter table public.product_variants drop column if exists is_sold_out cascade;

alter table public.product_variants add column is_sold_out boolean generated always as (
  status <> 'active'
  or (inventory_tracked and inventory_quantity <= 0 and inventory_policy = 'deny')
) stored;

create index if not exists idx_product_variants_sold_out on public.product_variants (store_id, is_sold_out);

commit;

-- ── Verify ──────────────────────────────────────────────────────────────────
--   select column_name, data_type, is_generated
--   from information_schema.columns
--   where table_name = 'product_variants' order by ordinal_position;
--
--   -- is_sold_out must report is_generated = ALWAYS
--
-- Existing rows default to inventory_tracked = true, status = 'active' until
-- the next sync backfills the real values per variant — same effective
-- behaviour as the old formula until then, so this is safe to run before a
-- sync, not just after one.
