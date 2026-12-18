# Plan Tiers & Usage Limits — Design

## Intent and why

Craftify currently has no monetization — every store gets unlimited products,
creatives, stores, and sync frequency, with no billing integration at all.
The business has settled on a 5-tier pricing ladder (see table below) and
wants it enforced, not just displayed. This document covers how plan state
is represented, how merchants pay (Shopify's own Billing API), and where
each limit is actually checked.

| Tier | Price/mo | Products | Creatives/mo | Stores | Sync | Templates | Support |
|---|---|---|---|---|---|---|---|
| Trial (replaces "Free") | $0, 14 days | Growth-level | Growth-level | Growth-level | Growth-level | Growth-level | Community |
| Starter | $29 | 500 | 1,000 | 1 | Every 8h | Unlimited | Email (48h) |
| Growth | $79 | 5,000 | 5,000 | 1 | Every 4h | Unlimited | Priority email (24h) |
| Scale | $199 | 25,000 | 20,000 | Up to 3 | Hourly | Unlimited + custom | Dedicated chat |
| Enterprise | $499, negotiated | Unlimited | Custom (negotiated) | Unlimited | On-demand/custom SLA | Unlimited + white-label | Dedicated CSM + SLA |

## Goals

- Every merchant gets a 14-day trial at Growth-level limits, no credit card.
- After the trial, generating new creatives requires an active paid plan
  (via Shopify's Billing API); everything already generated stays usable.
- Products, creatives/month, stores-per-account, sync frequency, and
  templates are enforced server-side, not just hidden in the UI.
- Plan state is driven by Shopify's `AppSubscription` object, kept current
  via webhook — never re-queried from Shopify live on every request.
- Enterprise is a manual, off-platform override, not a self-serve Shopify
  subscription line item.

## Non-goals

- Metered/usage-based billing (Shopify's `AppUsageRecord` API) — these are
  flat monthly fees with hard caps, not pay-per-unit.
- A Craftify-internal admin UI for managing plans in this pass — Enterprise
  overrides are applied directly in the database.
- Changing how sync works, only how *often* it's allowed to run per tier.

## Anti-goals

- A merchant already running live Meta ads off their feed must never have
  existing creatives, the feed, or their ads silently break because a
  trial lapsed or a cap was hit mid-batch.
- Hitting a cap produces one clear, actionable error — mirroring the
  existing `MAX_JOBS_PER_ENQUEUE` pattern in `generation-queue.ts` — never
  a silent partial failure.

## Constraints (confirmed by reading the codebase, not assumed)

- No billing/plan infrastructure exists anywhere in this codebase today —
  greenfield.
- No `profiles`/`users` table exists in the public schema; `stores.user_id`
  is the only link from a store to an account, and one account can already
  have multiple stores (confirmed: the test account has 2).
- Shopify's billing mutations (`appSubscriptionCreate`, `appSubscriptionCancel`)
  require no extra OAuth scope beyond the app being installed — current
  `stores.scope` (`read_products,read_inventory,read_locations`) should not
  need to change for billing itself, though this is worth a quick check
  against current Shopify docs during implementation, since policy details
  shift over time.
- Sync frequency is one global constant today
  (`SYNC_SCHEDULE_INTERVAL_MS` in `catalog-worker.ts`) — making it
  plan-aware means turning that into a per-store lookup.
- The existing hard-limit pattern (`MAX_JOBS_PER_ENQUEUE`,
  `MAX_PENDING_JOBS_PER_STORE` in `generation-queue.ts`) already throws a
  clear, user-facing error when a batch would exceed a cap — new limits
  should extend this pattern, not invent a new one.

## Approaches considered

### A. Where plan state lives

1. **A new `profiles` table keyed by `auth.users.id`** holding `plan_tier`,
   `trial_started_at`, `shopify_subscription_id/status`. Conceptually clean
   ("the plan belongs to the account"), but introduces a parallel concept
   this codebase has nowhere else — every other table (rules, templates,
   creatives) is `store_id`-scoped, never account-scoped, and the join to
   get from a store to its account already exists via `stores.user_id`.
2. **Plan columns directly on `stores`**, fully independent per store —
   each store has its own `plan_tier`, `trial_started_at`,
   `shopify_subscription_id/status`, and `usage_counters` row. No account-
   level resolution or pooling at all.

**Picked: 2, with pooling for multi-store tiers.** Final rule, confirmed
across several rounds:

- **Starter and Growth** only ever include 1 store, so their caps are
  simply that one store's own caps — pooling doesn't apply.
- **Scale** (up to 3 stores) and **Enterprise** (unlimited stores) **pool**
  "Products supported" and "Creatives/month" as one shared total across
  every store included under that account's paid plan — e.g. a Scale
  account's 25,000 products / 20,000 creatives is a combined ceiling
  across all 3 stores, not 25k/20k each.
- Exactly **one store is the payer** — it holds the real Shopify
  `AppSubscription` (Shopify's Billing API is inherently per-shop; one
  shop's subscription can never cover another shop's bill). Every other
  store "included" under that plan is linked to the payer via a new
  `billing_group_id` column (defaults to the store's own id when it's a
  standalone payer; points to the payer's store id when it's riding under
  that account's pooled plan). `usage_counters` and the product-count
  check are keyed by `billing_group_id`, not by the individual store, for
  pooled tiers — so a lookup for any store in the group returns the
  group's shared total.
- **The 14-day trial applies only to a store with no paying account
  behind it yet** — the first store on a brand-new account always starts
  its own independent trial at Growth-level limits. Once an account
  already has a paying Scale/Enterprise store, connecting an additional
  store (up to the "Stores included" cap) joins that store **immediately
  into the existing pooled plan** — no separate trial, no separate
  payment; it's already covered by what the account is paying for.
- "Stores included" is still the connection-count gate described below,
  checked against the best active tier among the account's stores — the
  only thing that's changed is what happens *after* a store is let in:
  it either starts its own trial (first store on the account) or joins
  the existing paid pool immediately (every subsequent store, once the
  account already pays for a multi-store tier).

### B. How "creatives generated this month" is tracked

1. **Count matching `generation_jobs` rows on every check.** No new table,
   but means scanning a growing table on every single Generate click —
   for a Scale-tier store nearing 20,000/month, this is a real scan, not
   a cheap one, if not carefully indexed.
2. **A dedicated `usage_counters` table** (`store_id`, `cycle_start`,
   `cycle_end`, `creatives_count`), incremented once per successful
   creative and reset when a new cycle starts.

**Picked: 2.** `recordCreative()` is already the single choke point every
successful creative passes through — incrementing a counter there is cheap,
and the enforcement check becomes an indexed row read instead of a scan.

## Decided design

**Billing.** Shopify's Billing API (`appSubscriptionCreate` GraphQL
mutation) for Starter/Growth/Scale. Choosing a plan hits a new
`/api/billing/subscribe` route, which creates the `AppSubscription` and
returns Shopify's `confirmationUrl` for the merchant to approve inside
their Shopify admin. A new `APP_SUBSCRIPTIONS_UPDATE` webhook registration
writes the resulting status (`ACTIVE`/`CANCELLED`/`FROZEN`/`EXPIRED`) and
`shopify_subscription_id` onto the paying store's row — this is the only
source of truth Craftify checks; Shopify is never re-queried live per
request.

**Trial.** Entirely Craftify's own logic, not Shopify's native
`trialDays` (that only applies *to* a paid subscription, and we want a
trial *before* any subscription exists). Applies only to **the first
store connected under an account with no paying store yet** —
`trial_started_at` is stamped on that store at install time, and for 14
days it resolves to Growth-level limits with no Shopify subscription
required. A second or third store connected under an account that
**already has** a paying Scale/Enterprise store skips the trial entirely
and joins that store's pooled plan immediately (via `billing_group_id`,
see Approach A above). After a trial's 14 days, without an active paid
subscription on that store (and no pooled group to join), it drops to a
**locked state** (settled, see below).

**Locked state (my call, settled — trial expired or subscription
cancelled/frozen, no active paid plan and no pooled group covering this
store):** `enqueueGeneration()` rejects new generation with a clear
"Trial ended — choose a plan to keep creating" error (same shape as the
existing `MAX_JOBS_PER_ENQUEUE` message). The dashboard, existing
creatives, and the public feed remain fully functional — nothing already
live on Meta breaks. The other four caps freeze at "whatever this store
already has, no further growth": sync stops importing net-new products
past the current count, no new templates can be created, sync frequency
falls back to the slowest (daily) cadence, and this store can't be the
reason a new store gets connected (see "Stores included" below). A
`FROZEN` Shopify subscription status (e.g. the shop itself was paused for
non-payment) is treated identically to locked for that billing group.

**Enterprise.** No self-serve Shopify subscription line item (price is
"custom, negotiated"). A manual `plan_tier = 'enterprise'` plus a nullable
`plan_limits_override` (jsonb) set directly on the paying store's row
after an off-platform sales conversation. `getEffectivePlan()` checks for
an override before falling back to the Shopify-subscription-derived tier.

**Limits enforced, and where:**

| Limit | Enforcement point |
|---|---|
| Creatives/month | `enqueueGeneration()` — pre-flight check against the store's `billing_group_id`'s `usage_counters` row (pooled across every store sharing that group on Scale/Enterprise; just that one store on Starter/Growth), same shape as the existing `MAX_JOBS_PER_ENQUEUE` check. Regenerating an existing product/variant/template/asset-type slot (a `recordCreative()` call that replaces a prior row rather than creating a new one) does **not** increment the counter again — only a genuinely new slot does (my call, settled: this is "creatives produced," not "render calls"). |
| Products supported | Shopify sync (`shopify-sync.ts`) — stop importing net-new products once the `billing_group_id`'s total (summed across every store in the group) hits the cap; dashboard shows "X / cap" per group |
| Stores included | The one truly account-level check: connecting a new store under a `user_id` is capped by the **best active tier among that account's already-connected stores** — e.g. having one store on Scale permits up to 3 total connected stores. The newly connected store either starts its own trial (if the account has no paying store yet) or joins the existing payer's `billing_group_id` immediately (if the account already pays for a multi-store tier) — see Trial above. |
| Sync frequency | `catalog-worker.ts`'s schedule loop — per-store interval looked up from that store's own tier (pooling doesn't change this — it's not a shared resource) |
| Templates | Template-creation route — reject past this store's own tier cap (only matters pre-Starter, since Starter and above are unlimited; not pooled — each store designs its own templates) |

**Plan limits table.** A single TypeScript
`const PLAN_LIMITS: Record<PlanTier, Limits>` constant, not a DB table —
these are fixed, business-defined tiers, not merchant-editable, so a
constant avoids needing an admin UI just to change a number. Enterprise's
`plan_limits_override` jsonb column is the one per-store exception.

## What's left to the builder

- Exact Shopify webhook registration mechanics (topic name, HMAC
  verification — reuse whatever existing webhook handling pattern this
  app already has, if any).
- Exact wording/UX of the paywall banner and the plan-selection page.
- Whether "Products supported" counts all synced products or only
  active/in-stock ones — proposed default: all synced products, since the
  cap is meant to bound Shopify-side catalog size, not stock status.
- Whether trial expiry is checked live (a date comparison on each relevant
  request) vs via a daily cron flipping a `locked` flag — proposed
  default: live, since it's one cheap comparison and needs no cron.
- The `returnUrl` destination page after a merchant approves billing in
  Shopify's admin.
