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
