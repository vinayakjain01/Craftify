# Plan Tiers & Usage Limits Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enforce the 5-tier pricing ladder (Trial/Starter/Growth/Scale/Enterprise) server-side — billing via Shopify's own Billing API, a 14-day trial for a store's first connection under an unpaid account, and hard caps on products, creatives/month, stores, sync frequency, and templates.

**Architecture:** Plan state lives entirely on `stores` (no new account table) — a payer store holds the real Shopify `AppSubscription`; other stores pooled under a multi-store tier link to it via `billing_group_id`. A single `getEffectivePlan()` resolves a store's tier, locked-state, and limits from that row plus `PLAN_LIMITS`, a fixed TypeScript constant. Usage is tracked in a new `usage_counters` table keyed by `billing_group_id`, incremented once per genuinely-new creative. Every enforcement point extends the existing `MAX_JOBS_PER_ENQUEUE`-style hard-limit pattern already in `generation-queue.ts`.

**Tech Stack:** Next.js API routes, Supabase (Postgres), Shopify Admin GraphQL (Billing API), Jest.

**Spec:** `docs/superpowers/specs/2026-12-17-plan-tiers-and-usage-limits-design.md`

## Global Constraints

- Trial length: 14 days, Growth-level limits, applies only to a store that is the first one connected under an account with no paying store yet.
- Plan limits (exact values from the spec's pricing table):
  - Starter: 500 products, 1,000 creatives/mo, 1 store, sync every 8h.
  - Growth: 5,000 products, 5,000 creatives/mo, 1 store, sync every 4h.
  - Scale: 25,000 products, 20,000 creatives/mo, up to 3 stores (pooled), sync hourly.
  - Enterprise: unlimited products, custom creatives/mo (via `plan_limits_override`), unlimited stores (pooled), sync on-demand.
  - Trial: same numbers as Growth.
- Scale and Enterprise pool "Products supported" and "Creatives/month" across every store sharing one `billing_group_id`. Starter/Growth never pool (always 1 store).
- Locked state (trial expired or no active paid subscription, and not covered by a pooled group): new creatives, new products, new templates, and new stores are all blocked; existing creatives, the public feed, and the dashboard stay fully working.
- Regenerating an existing (product, variant, template, asset_type) creative slot never increments the monthly creative counter — only a genuinely new slot does.
- A Shopify subscription status of `FROZEN` is treated identically to "no active subscription" (locked).
- Every new hard limit throws/returns the same shape of clear, actionable error the existing `MAX_JOBS_PER_ENQUEUE` check in `generation-queue.ts` uses — never a silent partial failure.

## Review Focus

- A store mid-trial that has its `trial_started_at` null or in the future (clock skew, bad data) must not be treated as permanently locked or permanently unlimited — `getEffectivePlan()` needs a defined answer for a missing/invalid `trial_started_at`, not a crash or an infinite trial.
- A second store connected under an account whose only other store is itself still on a trial (not yet paying) must not be treated as "joining a pooled plan" — pooling only applies once a store actually holds an **active paid** subscription, not merely because another store exists.
- Cancelling or downgrading a Scale subscription from 3 pooled stores to a tier that permits fewer must not delete or silently reassign the non-payer stores' data — they simply lose generation ability (locked) when the pool's `getEffectivePlan()` no longer covers them, same as any other locked store.
- Two stores attempting to connect under the same account at nearly the same moment (race) must not both pass the "stores included" cap check and both get created — the check-and-create needs to be atomic enough that a legitimate cap isn't bypassed by timing.
- A webhook delivery for a `shopify_subscription_id` that doesn't match any store (e.g. arrives after the store was disconnected, or a replay) must be a safe no-op, not a crash or a write to the wrong store.

---

## Task 1: Schema migration — plan/billing columns and usage counters

**Files:**
- Create: `supabase/migrations/20261218_plan_tiers.sql`
- Test: none (schema-only); verified by a manual query after applying

**Interfaces:**
- Produces: `stores.plan_tier` (text, nullable), `stores.trial_started_at` (timestamptz, nullable), `stores.shopify_subscription_id` (text, nullable), `stores.shopify_subscription_status` (text, nullable), `stores.billing_group_id` (uuid, nullable — defaults to the store's own `id` for a standalone/payer store), `stores.plan_limits_override` (jsonb, nullable), and a new `usage_counters` table: `id` (uuid pk), `billing_group_id` (uuid, not null), `cycle_start` (date, not null), `cycle_end` (date, not null), `creatives_count` (integer, not null, default 0), unique constraint on `(billing_group_id, cycle_start)`.

- [ ] **Step 1: Write the migration SQL**

```sql
alter table stores
  add column plan_tier text,
  add column trial_started_at timestamptz,
  add column shopify_subscription_id text,
  add column shopify_subscription_status text,
  add column billing_group_id uuid,
  add column plan_limits_override jsonb;

update stores set billing_group_id = id where billing_group_id is null;
alter table stores alter column billing_group_id set not null;

create table usage_counters (
  id uuid primary key default gen_random_uuid(),
  billing_group_id uuid not null,
  cycle_start date not null,
  cycle_end date not null,
  creatives_count integer not null default 0,
  unique (billing_group_id, cycle_start)
);
```

- [ ] **Step 2: Apply the migration to the Supabase project**

Confirm with the user before running against production — this is a schema
change on a live database. Apply via the Supabase SQL editor (no local
Supabase CLI/migration runner is configured in this repo today).

- [ ] **Step 3: Verify**

Query `select column_name from information_schema.columns where table_name = 'stores'` and confirm all six new columns are present; confirm `usage_counters` exists with the unique constraint.

- [ ] **Step 4: Commit**

```bash
git add supabase/migrations/20261218_plan_tiers.sql
git commit -m "add plan tiers schema: stores columns + usage_counters"
```

---

## Task 2: Plan limits and effective-plan resolution

**Files:**
- Create: `src/lib/plans.ts`
- Test: `src/__tests__/plans.test.ts`

**Interfaces:**
- Produces:
  - `type PlanTier = 'trial' | 'starter' | 'growth' | 'scale' | 'enterprise'`
  - `interface PlanLimits { products: number | null; creativesPerMonth: number | null; stores: number | null; syncIntervalMs: number; templates: number | null }` (`null` = unlimited)
  - `const PLAN_LIMITS: Record<PlanTier, PlanLimits>` with the exact values from Global Constraints.
  - `interface EffectivePlan { tier: PlanTier; limits: PlanLimits; locked: boolean; billingGroupId: string }`
  - `function getEffectivePlan(store: { id: string; billing_group_id: string; plan_tier: string | null; trial_started_at: string | null; shopify_subscription_status: string | null; plan_limits_override: unknown }): EffectivePlan`
- Consumes: nothing (pure function over a plain object — no Supabase client, so every later task can unit-test against it without mocking the database).

- [ ] **Step 1: Write the failing tests**

```typescript
import { getEffectivePlan, PLAN_LIMITS } from '@/lib/plans'

test('a store within its 14-day trial window resolves to trial (Growth-level) limits, unlocked', () => {
  const store = { id: 's1', billing_group_id: 's1', plan_tier: null, trial_started_at: new Date().toISOString(), shopify_subscription_status: null, plan_limits_override: null }
  const plan = getEffectivePlan(store)
  expect(plan.tier).toBe('trial')
  expect(plan.locked).toBe(false)
  expect(plan.limits).toEqual(PLAN_LIMITS.growth)
})

test('a store past its 14-day trial with no subscription is locked', () => {
  const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString()
  const store = { id: 's1', billing_group_id: 's1', plan_tier: null, trial_started_at: fifteenDaysAgo, shopify_subscription_status: null, plan_limits_override: null }
  expect(getEffectivePlan(store).locked).toBe(true)
})

test('a store with an active paid subscription resolves to that tier, unlocked, regardless of trial age', () => {
  const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString()
  const store = { id: 's1', billing_group_id: 's1', plan_tier: 'scale', trial_started_at: fifteenDaysAgo, shopify_subscription_status: 'ACTIVE', plan_limits_override: null }
  const plan = getEffectivePlan(store)
  expect(plan.tier).toBe('scale')
  expect(plan.locked).toBe(false)
})

test('a FROZEN subscription is treated as locked', () => {
  const store = { id: 's1', billing_group_id: 's1', plan_tier: 'growth', trial_started_at: null, shopify_subscription_status: 'FROZEN', plan_limits_override: null }
  expect(getEffectivePlan(store).locked).toBe(true)
})

test('a missing trial_started_at and no subscription is locked, not an infinite trial', () => {
  const store = { id: 's1', billing_group_id: 's1', plan_tier: null, trial_started_at: null, shopify_subscription_status: null, plan_limits_override: null }
  expect(getEffectivePlan(store).locked).toBe(true)
})

test('plan_limits_override replaces the enterprise tier limits for that store', () => {
  const store = { id: 's1', billing_group_id: 's1', plan_tier: 'enterprise', trial_started_at: null, shopify_subscription_status: 'ACTIVE', plan_limits_override: { creativesPerMonth: 50000 } }
  expect(getEffectivePlan(store).limits.creativesPerMonth).toBe(50000)
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx jest src/__tests__/plans.test.ts`
Expected: FAIL — `Cannot find module '@/lib/plans'`

- [ ] **Step 3: Implement `src/lib/plans.ts`**

`PLAN_LIMITS` values per Global Constraints above (use `null` for every "unlimited"/"-" cell, and `syncIntervalMs` as the millisecond equivalent of each tier's sync cadence — daily for locked/no-plan state). `getEffectivePlan()` logic, in order: (1) an active (`'ACTIVE'`) `shopify_subscription_status` with a `plan_tier` set wins outright — not locked, limits = `PLAN_LIMITS[plan_tier]` merged with any `plan_limits_override` keys present; (2) otherwise, if `trial_started_at` is a valid date less than 14 days old, tier is `'trial'`, not locked, limits = `PLAN_LIMITS.growth`; (3) otherwise, locked — tier reported as whatever `plan_tier` was (or `'trial'` if none), limits = `PLAN_LIMITS[tier that applies]` for display purposes, but `locked: true` is what every caller actually checks.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx jest src/__tests__/plans.test.ts`
Expected: PASS, all 6 tests

- [ ] **Step 5: Commit**

```bash
git add src/lib/plans.ts src/__tests__/plans.test.ts
git commit -m "add plan limits and effective-plan resolution"
```

---

## Task 3: Usage counter increments on new creatives

**Files:**
- Modify: `src/lib/creatives.ts` (`recordCreative`)
- Test: `src/__tests__/usage-counter.test.ts`

**Interfaces:**
- Consumes: `getEffectivePlan` is not needed here — only `billing_group_id`, read via a lookup on the store row already available to `recordCreative`'s caller context (pass `billingGroupId: string` as a new required field on `RecordCreativeArgs`, resolved by the caller from the store row it already has in hand).
- Produces: `recordCreative` now also upserts `usage_counters` — `incrementUsageCounter(billingGroupId: string, supabase: SupabaseClient): Promise<void>`, exported for Task 4 to reuse for its pre-flight check's cycle-window calculation.

- [ ] **Step 1: Write the failing test**

```typescript
test('recordCreative increments usage_counters only when the slot is genuinely new, not on replace', async () => {
  const supabase = makeMockSupabaseForCreatives() // delete-then-insert on generated_creatives; select/upsert on usage_counters
  await recordCreative({ ...baseArgs, billingGroupId: 'group-1' })
  await recordCreative({ ...baseArgs, billingGroupId: 'group-1' }) // same product/variant/template/assetType — a replace
  const { data } = await supabase.from('usage_counters').select('creatives_count').eq('billing_group_id', 'group-1').single()
  expect(data.creatives_count).toBe(1)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx jest src/__tests__/usage-counter.test.ts`
Expected: FAIL — count is 2 (or the column/call doesn't exist yet)

- [ ] **Step 3: Implement**

In `recordCreative`, the existing delete step already tells you whether a row existed (`delete().select()` returns the deleted rows, or check `deleteError`/row count before insert) — only call `incrementUsageCounter` when the delete affected zero rows (no prior slot existed). `incrementUsageCounter` computes the current calendar-month `cycle_start`/`cycle_end`, upserts a `usage_counters` row for `(billing_group_id, cycle_start)` with `onConflict`, incrementing `creatives_count` via a raw SQL increment (`creatives_count: current + 1` read-modify-write, or a Postgres `increment` RPC if the codebase already has one — otherwise a plain select-then-update is fine at this volume).

- [ ] **Step 4: Run test to verify it passes**

Run: `npx jest src/__tests__/usage-counter.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/lib/creatives.ts src/__tests__/usage-counter.test.ts
git commit -m "increment usage_counters only on genuinely new creative slots"
```

---

## Task 4: Enforce creatives/month in enqueueGeneration

**Files:**
- Modify: `src/lib/generation-queue.ts` (`enqueueGeneration`)
- Test: `src/__tests__/plan-limit-enforcement.test.ts`

**Interfaces:**
- Consumes: `getEffectivePlan` (Task 2), the store row's `billing_group_id`/`plan_tier`/etc. (fetch alongside the existing store lookup in whatever route calls `enqueueGeneration` — likely `/api/generate/enqueue/route.ts`'s existing store-ownership query already has every column needed, just add them to its `.select()`).
- Produces: `enqueueGeneration` throws `Error` with a message starting `"Trial ended — choose a plan to keep creating."` when the store is locked, and `Error` with a message starting `"This would use Nth of M creatives this month"` (mirroring `MAX_JOBS_PER_ENQUEUE`'s wording style) when `rows.length` plus the current cycle's `creatives_count` would exceed `limits.creativesPerMonth`.

- [ ] **Step 1: Write the failing tests**

```typescript
test('enqueueGeneration rejects when the store is locked', async () => {
  const supabase = makeMockSupabase({ ...fixtures, store: { plan_tier: null, trial_started_at: null, shopify_subscription_status: null, billing_group_id: 'g1' } })
  await expect(enqueueGeneration({ storeId: 's1', productIds: ['p1'] }, supabase))
    .rejects.toThrow('Trial ended')
})

test('enqueueGeneration rejects when the batch would exceed the remaining monthly creative allowance', async () => {
  const supabase = makeMockSupabase({ ...fixtures, usageCount: 999, planTier: 'starter' }) // starter cap: 1,000/mo
  await expect(enqueueGeneration({ storeId: 's1', productIds: /* resolves to 5 rows */ }, supabase))
    .rejects.toThrow(/creatives this month/)
})

test('enqueueGeneration proceeds when within the remaining allowance', async () => {
  const supabase = makeMockSupabase({ ...fixtures, usageCount: 10, planTier: 'starter' })
  await expect(enqueueGeneration({ storeId: 's1', productIds: /* resolves to 5 rows */ }, supabase)).resolves.toBeGreaterThan(0)
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx jest src/__tests__/plan-limit-enforcement.test.ts`
Expected: FAIL — no such check exists yet, all three currently resolve/reject differently than expected

- [ ] **Step 3: Implement**

After computing `rows` (existing `computeGenerationRows` call) and before the existing `MAX_JOBS_PER_ENQUEUE` check, fetch the store's plan columns, call `getEffectivePlan`, throw the locked-state error if `locked`. If `limits.creativesPerMonth` is not null, read this cycle's `usage_counters.creatives_count` for the store's `billing_group_id` (0 if no row yet) and throw if `current + rows.length > limits.creativesPerMonth`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx jest src/__tests__/plan-limit-enforcement.test.ts`
Expected: PASS, all 3 tests

- [ ] **Step 5: Commit**

```bash
git add src/lib/generation-queue.ts src/__tests__/plan-limit-enforcement.test.ts
git commit -m "enforce creatives/month and locked-state in enqueueGeneration"
```

---

## Task 5: Enforce products-supported cap during Shopify sync

**Files:**
- Modify: `src/lib/shopify-sync.ts`
- Test: `src/__tests__/products-cap.test.ts`

**Interfaces:**
- Consumes: `getEffectivePlan` (Task 2).
- Produces: the product-import step stops inserting new `products` rows once the `billing_group_id`'s total product count (summed across every store sharing that group) reaches `limits.products`; already-synced products keep updating normally (price/stock changes are never blocked, only net-new product rows are).

- [ ] **Step 1: Write the failing test**

```typescript
test('syncStoreProducts stops importing new products once the billing group hits its product cap', async () => {
  const supabase = makeMockSupabaseForSync({ existingProductCount: 500, planTier: 'starter' }) // starter cap: 500
  const result = await syncStoreProducts({ /* existing required args */ }, supabase) // fixture's Shopify payload has 10 new products
  expect(result.imported).toBe(0)
  expect(result.skippedOverCap).toBe(10)
})

test('syncStoreProducts keeps importing while under the cap', async () => {
  const supabase = makeMockSupabaseForSync({ existingProductCount: 490, planTier: 'starter' })
  const result = await syncStoreProducts({ /* existing required args */ }, supabase)
  expect(result.imported).toBe(10)
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx jest src/__tests__/products-cap.test.ts`
Expected: FAIL — no cap check exists, both import all 10

- [ ] **Step 3: Implement**

In `syncStoreProducts`, find the product-upsert loop that processes Shopify's paginated product list. Before upserting a batch of genuinely new (not-already-in-`products`) Shopify product IDs, compute the billing group's current product count (`count(*) from products where store_id in (select id from stores where billing_group_id = X)`) via `getEffectivePlan`'s limits, and trim the new-products batch to whatever fits under the cap — add a `skippedOverCap` field to `syncStoreProducts`'s existing return object.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx jest src/__tests__/products-cap.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/lib/shopify-sync.ts src/__tests__/products-cap.test.ts
git commit -m "cap product import at the billing group's plan limit"
```

---

## Task 6: Per-store sync frequency

**Files:**
- Modify: `src/workers/catalog-worker.ts`
- Test: `src/__tests__/sync-frequency.test.ts`

**Interfaces:**
- Consumes: `getEffectivePlan` (Task 2) — specifically `limits.syncIntervalMs`.
- Produces: `getSyncIntervalForStore(store): number`, extracted as its own exported function so the schedule loop's per-store cadence is independently testable without driving the whole worker loop.

- [ ] **Step 1: Write the failing test**

```typescript
test('getSyncIntervalForStore returns the hourly interval for a Scale store', () => {
  const store = { plan_tier: 'scale', shopify_subscription_status: 'ACTIVE', trial_started_at: null, billing_group_id: 'g1', plan_limits_override: null }
  expect(getSyncIntervalForStore(store)).toBe(60 * 60 * 1000)
})

test('getSyncIntervalForStore returns the daily interval for a locked store', () => {
  const store = { plan_tier: null, shopify_subscription_status: null, trial_started_at: null, billing_group_id: 'g1', plan_limits_override: null }
  expect(getSyncIntervalForStore(store)).toBe(24 * 60 * 60 * 1000)
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx jest src/__tests__/sync-frequency.test.ts`
Expected: FAIL — function doesn't exist

- [ ] **Step 3: Implement `getSyncIntervalForStore`, and use it in place of the existing global `SYNC_SCHEDULE_INTERVAL_MS` constant**

`return getEffectivePlan(store).limits.syncIntervalMs`. Replace the schedule loop's single global interval with a per-store lookup at each tick (read the store's current plan columns, not a cached value, so a plan change takes effect on the very next scheduling decision).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx jest src/__tests__/sync-frequency.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/workers/catalog-worker.ts src/__tests__/sync-frequency.test.ts
git commit -m "look up sync frequency per store from its effective plan"
```

---

## Task 7: Block template creation and new products/stores while locked

**Files:**
- Modify: `src/app/api/templates/route.ts` (POST)
- Test: `src/__tests__/templates-locked.test.ts`

**Interfaces:**
- Consumes: `getEffectivePlan` (Task 2).
- Produces: POST returns `{ error: 'Trial ended — choose a plan to keep creating.' }` with status 402 when the active store is locked; unchanged behavior otherwise. (Every plan tier's own template count is unlimited per Global Constraints — locked-state is the only template gate that exists.)

- [ ] **Step 1: Write the failing test**

```typescript
test('POST /api/templates rejects with 402 when the active store is locked', async () => {
  // mock getUser + getActiveStore + a locked store row
  const res = await POST(makeRequest({ name: 'x', canvas_data: {} }))
  expect(res.status).toBe(402)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx jest src/__tests__/templates-locked.test.ts`
Expected: FAIL — route currently allows it (status 200)

- [ ] **Step 3: Implement**

After resolving `activeStoreId` (existing code), fetch that store's plan columns, call `getEffectivePlan`, return the 402 before the existing `name`/`canvas_data` validation if `locked`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx jest src/__tests__/templates-locked.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/app/api/templates/route.ts src/__tests__/templates-locked.test.ts
git commit -m "block template creation while a store is locked"
```

---

## Task 8: Stores-included cap, trial start, and billing-group join on new store connection

**Files:**
- Modify: `src/app/api/shopify/callback/route.ts`
- Test: `src/__tests__/store-connect-plan.test.ts`

**Interfaces:**
- Consumes: `getEffectivePlan` (Task 2).
- Produces: `resolveNewStorePlanState(existingAccountStores: StoreRow[]): { trial_started_at: string | null; billing_group_id: string | null; plan_tier: string | null; shopify_subscription_status: string | null; plan_limits_override: unknown }` (`billing_group_id: null` meaning "use the new store's own id," resolved after insert) — exported so its account-wide-cap and pooling logic is unit-testable without the full OAuth callback flow.

- [ ] **Step 1: Write the failing tests**

```typescript
test('a first store on a brand-new account gets its own trial', () => {
  const result = resolveNewStorePlanState([])
  expect(result.billing_group_id).toBeNull()
  expect(result.trial_started_at).not.toBeNull()
})

test('connecting a second store is rejected when no existing store\'s tier allows more than 1', () => {
  const existing = [{ id: 's1', plan_tier: 'growth', shopify_subscription_status: 'ACTIVE', billing_group_id: 's1', trial_started_at: null, plan_limits_override: null }]
  expect(() => resolveNewStorePlanState(existing)).toThrow(/Stores included/)
})

test('connecting a second store under an active Scale subscription joins that store\'s billing group with no new trial', () => {
  const existing = [{ id: 's1', plan_tier: 'scale', shopify_subscription_status: 'ACTIVE', billing_group_id: 's1', trial_started_at: null, plan_limits_override: null }]
  const result = resolveNewStorePlanState(existing)
  expect(result.billing_group_id).toBe('s1')
  expect(result.trial_started_at).toBeNull()
})

test('connecting a second store while the only existing store is still mid-trial (not yet paying) is rejected, not pooled', () => {
  const existing = [{ id: 's1', plan_tier: null, shopify_subscription_status: null, billing_group_id: 's1', trial_started_at: new Date().toISOString(), plan_limits_override: null }]
  expect(() => resolveNewStorePlanState(existing)).toThrow(/Stores included/)
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx jest src/__tests__/store-connect-plan.test.ts`
Expected: FAIL — function doesn't exist

- [ ] **Step 3: Implement**

For each existing store, compute `getEffectivePlan(store)` and take the maximum `limits.stores` among them (an **unlocked, actively-paid** plan only — a locked or trial store never grants extra connection slots, addressing the Review Focus item above). If `existingAccountStores.length >= maxStoresAllowed`, throw `Error('Stores included on your current plan has been reached...')`. Otherwise: if any existing store has an unlocked paid tier with `limits.stores > 1` (Scale/Enterprise) — call it `payer` — return `{ billing_group_id: payer.billing_group_id, trial_started_at: null, plan_tier: payer.plan_tier, shopify_subscription_status: payer.shopify_subscription_status, plan_limits_override: payer.plan_limits_override }`; otherwise return `{ billing_group_id: null, trial_started_at: new Date().toISOString(), plan_tier: null, shopify_subscription_status: null, plan_limits_override: null }`.

**Why the new store also copies `plan_tier`/`shopify_subscription_status`/`plan_limits_override`, not just `billing_group_id`:** `getEffectivePlan` (Task 2) only ever looks at a single store's own columns — it has no way to "look up the payer" itself. Keeping every pooled store's plan columns as a denormalized copy of the payer's, kept in sync (see Task 10's corresponding fix), means `getEffectivePlan(store)` stays correct for every store with no special-casing, and a freshly-joined store is correct immediately rather than waiting for the next webhook delivery.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx jest src/__tests__/store-connect-plan.test.ts`
Expected: PASS, all 4 tests

- [ ] **Step 5: Wire into the callback route**

In `/api/shopify/callback/route.ts`, before the existing `stores.upsert(...)` call: if this `shop` doesn't already exist as a store (a genuinely new connection, not a re-auth — check first via a `select` on `shop_domain`), fetch every existing store for `resolvedUserId`, call `resolveNewStorePlanState`. On it throwing, redirect to `/dashboard/settings?error=stores_included_limit` instead of upserting. On success, include `trial_started_at` and `billing_group_id` (defaulting to the new store's own id once known — a two-step insert-then-update, since the id doesn't exist until the insert completes) in the upsert payload.

- [ ] **Step 6: Commit**

```bash
git add src/app/api/shopify/callback/route.ts src/__tests__/store-connect-plan.test.ts
git commit -m "enforce stores-included cap and assign trial/billing-group on connect"
```

---

## Task 9: Shopify Billing API — create a subscription

**Files:**
- Create: `src/lib/billing.ts`
- Create: `src/app/api/billing/subscribe/route.ts`
- Test: `src/__tests__/billing-subscribe.test.ts`

**Interfaces:**
- Produces: `createAppSubscription(shop: string, accessToken: string, planTier: 'starter' | 'growth' | 'scale', returnUrl: string): Promise<{ confirmationUrl: string; subscriptionId: string }>` — calls Shopify Admin GraphQL `appSubscriptionCreate` with the plan's name/price (from `PLAN_LIMITS`'s companion pricing, add a `PLAN_PRICES: Record<'starter' | 'growth' | 'scale', number>` constant to `src/lib/plans.ts` with 29/79/199) and `test: process.env.NODE_ENV !== 'production'`.
- `POST /api/billing/subscribe` — body `{ storeId: string, planTier: 'starter' | 'growth' | 'scale' }`, auth via `getUser()` + store-ownership check (same pattern as `/api/generate/cancel/route.ts`), calls `createAppSubscription`, returns `{ confirmationUrl }`.

- [ ] **Step 1: Write the failing test for `createAppSubscription`**

```typescript
test('createAppSubscription posts the correct GraphQL mutation and returns the confirmation URL', async () => {
  global.fetch = jest.fn().mockResolvedValue({
    json: async () => ({ data: { appSubscriptionCreate: { confirmationUrl: 'https://x/confirm', appSubscription: { id: 'gid://shopify/AppSubscription/1' }, userErrors: [] } } }),
  })
  const result = await createAppSubscription('shop.myshopify.com', 'token', 'growth', 'https://app/return')
  expect(result.confirmationUrl).toBe('https://x/confirm')
  expect(result.subscriptionId).toBe('gid://shopify/AppSubscription/1')
})

test('createAppSubscription throws on a Shopify userError', async () => {
  global.fetch = jest.fn().mockResolvedValue({
    json: async () => ({ data: { appSubscriptionCreate: { confirmationUrl: null, appSubscription: null, userErrors: [{ message: 'Invalid price' }] } } }),
  })
  await expect(createAppSubscription('shop.myshopify.com', 'token', 'growth', 'https://app/return')).rejects.toThrow('Invalid price')
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx jest src/__tests__/billing-subscribe.test.ts`
Expected: FAIL — module doesn't exist

- [ ] **Step 3: Implement `createAppSubscription`**

POST to `https://{shop}/admin/api/2026-04/graphql.json` (match `shopify.app.toml`'s `api_version`) with header `X-Shopify-Access-Token: {accessToken}`, mutation `appSubscriptionCreate(name: $name, returnUrl: $returnUrl, test: $test, lineItems: [{ plan: { appRecurringPricingDetails: { price: { amount: $price, currencyCode: USD }, interval: EVERY_30_DAYS } } }])`. Throw `new Error(userErrors[0].message)` when `userErrors` is non-empty.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx jest src/__tests__/billing-subscribe.test.ts`
Expected: PASS

- [ ] **Step 5: Implement `POST /api/billing/subscribe`**

Mirror the auth/ownership pattern in `/api/generate/cancel/route.ts` exactly (`createClient().auth.getUser()`, then a store row `select` filtered by `eq('user_id', user.id)`). Decrypt the store's `access_token` (reuse whatever helper `callback/route.ts`'s encryption counterpart already exposes — `token-encryption.ts`). Call `createAppSubscription`, return `{ confirmationUrl }` as JSON, or the thrown error's message with status 400.

- [ ] **Step 6: Commit**

```bash
git add src/lib/billing.ts src/app/api/billing/subscribe/route.ts src/__tests__/billing-subscribe.test.ts
git commit -m "add Shopify Billing API subscription creation"
```

---

## Task 10: Billing webhook — keep subscription status in sync

**Files:**
- Create: `src/app/api/webhooks/app-subscriptions/update/route.ts`
- Modify: `shopify.app.toml` (register the new webhook topic)
- Test: `src/__tests__/billing-webhook.test.ts`

**Interfaces:**
- Produces: `POST /api/webhooks/app-subscriptions/update` — HMAC-verified (reuse `verifyShopifyWebhook` from `@/lib/shopify-webhook`, identical pattern to `src/app/api/webhooks/app/uninstalled/route.ts`), parses Shopify's `app_subscriptions/update` payload (`{ app_subscription: { admin_graphql_api_id, name, status } }`), finds the payer store WHERE `shopify_subscription_id` matches, then updates `shopify_subscription_status` and `plan_tier` (parsed from `name`, e.g. `"Growth"` → `'growth'`) on **every store sharing that payer's `billing_group_id`** (the payer itself and any pooled stores — see Task 8's note on why pooled stores carry a denormalized copy) — a no-op (200 OK, no write) when no store matches the subscription id, per the Review Focus item on stale/replayed webhooks.

- [ ] **Step 1: Write the failing tests**

```typescript
test('updates the payer store and every pooled store sharing its billing_group_id', async () => {
  const supabase = makeMockSupabaseWithStore({ id: 'payer-1', billing_group_id: 'payer-1', shopify_subscription_id: 'gid://shopify/AppSubscription/1' })
  const req = makeSignedWebhookRequest({ app_subscription: { admin_graphql_api_id: 'gid://shopify/AppSubscription/1', name: 'Scale', status: 'ACTIVE' } })
  const res = await POST(req)
  expect(res.status).toBe(200)
  // assert the mock's update() was called with { plan_tier: 'scale', shopify_subscription_status: 'ACTIVE' } filtered by billing_group_id = 'payer-1', not just id = 'payer-1'
})

test('is a safe no-op when no store matches the subscription id', async () => {
  const supabase = makeMockSupabaseWithStore(null)
  const req = makeSignedWebhookRequest({ app_subscription: { admin_graphql_api_id: 'gid://shopify/AppSubscription/999', name: 'Growth', status: 'ACTIVE' } })
  const res = await POST(req)
  expect(res.status).toBe(200)
})

test('rejects an unsigned/invalid request with 401', async () => {
  const res = await POST(makeUnsignedRequest({}))
  expect(res.status).toBe(401)
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx jest src/__tests__/billing-webhook.test.ts`
Expected: FAIL — route doesn't exist

- [ ] **Step 3: Implement the route**

Follow `src/app/api/webhooks/app/uninstalled/route.ts`'s exact shape (raw body → `verifyShopifyWebhook` → parse → act → 200). Store name → tier mapping is a small local lowercase lookup (`'Starter' → 'starter'`, etc.) with an `.toLowerCase()` fallback for anything unrecognized. The update is `UPDATE stores SET plan_tier = X, shopify_subscription_status = Y WHERE billing_group_id = (SELECT billing_group_id FROM stores WHERE shopify_subscription_id = $1)` — two queries (find the payer's `billing_group_id`, then update everyone in it) since Supabase's JS client doesn't support a correlated subquery filter directly.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx jest src/__tests__/billing-webhook.test.ts`
Expected: PASS, all 3 tests

- [ ] **Step 5: Register the webhook in `shopify.app.toml`**

```toml
  [[webhooks.subscriptions]]
  uri = "/api/webhooks/app-subscriptions/update"
  topics = [ "app_subscriptions/update" ]
```

- [ ] **Step 6: Commit**

```bash
git add src/app/api/webhooks/app-subscriptions/update/route.ts shopify.app.toml src/__tests__/billing-webhook.test.ts
git commit -m "add app_subscriptions/update webhook to keep plan state current"
```

---

## Task 11: Paywall UI — surface locked state and the plan picker

**Files:**
- Modify: `src/components/creatives/creatives-client.tsx` (or wherever `generateDisabled` is currently computed — same file referenced throughout this codebase's generation UI)
- Create: `src/app/dashboard/billing/page.tsx` (plan picker — lists tiers, calls `/api/billing/subscribe`, redirects to the returned `confirmationUrl`)

**Interfaces:**
- Consumes: a new `GET /api/billing/status?storeId=` route (small addition alongside Task 9's file) returning `{ tier, locked, limits, usage: { creatives: number, cap: number | null } }` via `getEffectivePlan` + the current cycle's `usage_counters` row.

- [ ] **Step 1: Add `GET /api/billing/status` to `src/app/api/billing/subscribe/route.ts`'s file** (same route file, a second exported handler)

Returns the shape above for the requesting user's active store.

- [ ] **Step 2: Wire the Creatives page to show a locked banner**

When `/api/billing/status` reports `locked: true`, render a banner ("Trial ended — choose a plan to keep creating," linking to `/dashboard/billing`) in place of the Generate button, mirroring how `estimate?.overLimit` already disables generation and shows a message in this same file.

- [ ] **Step 3: Build the plan-picker page**

A simple table (price, limits, a "Choose this plan" button per tier) that POSTs to `/api/billing/subscribe` and does `window.location.href = confirmationUrl` on success. Exact layout/wording is left to the builder per the spec.

- [ ] **Step 4: Manual verification**

Since this task is UI-only with no new pure logic to unit-test (the data it renders is already covered by Tasks 2/4's tests), verify by hand: a locked test store shows the banner and Generate is disabled; clicking a plan on `/dashboard/billing` redirects to a real Shopify confirmation URL in a dev store.

- [ ] **Step 5: Commit**

```bash
git add src/app/api/billing/subscribe/route.ts src/components/creatives/creatives-client.tsx src/app/dashboard/billing/page.tsx
git commit -m "add locked-state banner and plan picker UI"
```
