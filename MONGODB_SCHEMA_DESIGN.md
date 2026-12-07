# Craftify — MongoDB Atlas Schema Design (Proposal)

> Status: **DESIGN ONLY — nothing in the running application has been changed.**
> This document is the output of a read-only analysis of the current Supabase/
> PostgreSQL schema and codebase, produced to support a decision on whether to
> migrate to MongoDB Atlas. No code, migration, or config in this repo was
> touched to produce it.
>
> Analyzed against: `supabase/001` through `008` + `performance-indexes.sql`,
> and every query/join site in `src/lib/`, `src/app/api/`, `src/app/dashboard/`,
> `src/workers/catalog-worker.ts` as of 2026-08-19.

---

## 1. Current Supabase schema summary

Craftify is a Shopify catalog creative-automation app. One Supabase/Postgres
database serves every tenant (store); isolation is enforced entirely at the
row level via RLS, not by separate databases/schemas per tenant. There is no
migration-tracking table — `supabase/*.sql` files, applied by hand in numeric
order, are the only record of schema history.

### 1.1 Active tables (in real use today)

| Table | Rows are... | Notes |
|---|---|---|
| `stores` | one per connected Shopify store | Root tenant entity. Carries Shopify OAuth tokens. |
| `products` | one per Shopify product | `option1_name/2/3_name` added in 008; four DEPRECATED variant[0]-mirror columns (`price`, `sku`, `inventory_quantity`, `compare_at_price`) kept for legacy readers. |
| `product_variants` | one per Shopify variant | The v2 core entity — added in migration 002. `is_sold_out` is a **Postgres STORED GENERATED column**. |
| `product_images` | one per Shopify product image | `variant_ids text[]` (GIN-indexed) maps an image to the variants it's shown for; empty array = shown for all variants (the common case). |
| `templates` | one per user-authored canvas template | `canvas_data jsonb` holds the entire layer tree. |
| `template_categories` | user-defined grouping labels for templates | Simple lookup table, scoped by `user_id` + `store_id`. |
| `template_rules` | one per rule mapping products→template | Dual model: legacy single-condition triple (`rule_type/rule_operator/rule_value`, nullable since 007) **and** v2 `conditions jsonb` array + `condition_mode`. Both are evaluated; `conditions` wins if non-empty. |
| `generation_jobs` | one per (variant, image) render task | The job queue. Also the audit trail — nothing deletes a completed job. |
| `generated_creatives` | one per (variant, image, template) rendered result | v2 output table — what the UI, ZIP export, and feed all read. Unique on `(variant_id, image_id, template_id)`, partial (`where variant_id is not null`). |
| `generated_images` | one per (product, template, creative_type) rendered result | **Legacy** output table, superseded by `generated_creatives` but still dual-written for backward compatibility. No `store_id` or `variant_id` column — ownership routes through `products`. |
| `sync_logs` | one per Shopify sync run | Audit trail: status, counts, error, timestamps. |
| `bg_removal_cache` | one per (source image, AI provider) background-removal result | Keyed by a source-URL hash; `store_id` nullable (rows with no store are service-role-only). |
| `image_extend_cache` | one per (source image, target W×H\[, offset\]) AI Generative Fill result | Same caching shape as above, keyed by a composite `cache_key` hash. |
| `background_reconstruction_cache` | one per (source, transparent) AI-reconstructed background result | Same shape again — three near-identical cache tables for three related AI derivative types. |
| `profiles` | Supabase Auth user metadata | 1:1 with `auth.users`. |

### 1.2 Tables that exist but are dead/vestigial

Found by reading `003-fresh-start-wipe.sql`'s delete list and cross-checking
every table name against the codebase for any live reader/writer:

| Table | Status |
|---|---|
| `catalog_imports`, `catalog_import_rows` | Belonged to the removed Google-Drive/folder-import flow. Not dropped, zero live code path references them. |
| `adaptation_images`, `adaptation_jobs` | Belonged to the removed "Template Adaptation" (AI image-editing) feature. Same — dead, not dropped. |
| `activities`, `insights`, `feeds`, `meta_catalogs` | Belonged to the removed manual Meta-integration section (pre-v2). Dead. |

**These are intentionally excluded from the MongoDB design below.** A
migration is the natural point to stop carrying dead schema forward — do not
recreate them as empty collections "just in case."

### 1.3 Key non-obvious column facts

- **`product_variants.is_sold_out`** is not application-maintained: `boolean
  generated always as (inventory_quantity <= 0 and inventory_policy = 'deny')
  stored`. Postgres recomputes it on every write to `inventory_quantity` or
  `inventory_policy`, so it can never drift out of sync. This is the load-bearing
  fact behind the entire "In-Stock Only" feed rule (§9).
- **`generated_creatives`'s uniqueness is a partial index**, not a table
  constraint: `unique (variant_id, image_id, template_id) where variant_id is
  not null`. `recordCreative()` in `src/lib/creatives.ts` therefore writes via
  **delete-then-insert**, not `ON CONFLICT` — PostgREST/Postgres `ON CONFLICT`
  cannot target a partial index directly from the client library used here.
- **`template_rules.priority` is evaluated ascending** (lowest number = highest
  priority) — the opposite of the pre-v2 single-condition model's convention.
- **`stores.access_token` is stored in plaintext** — known, accepted debt, not
  fixed in the current schema.
- Two RLS leaks (migrations 001, 004) were found and closed only by **testing
  with real rows present** — an empty table returning 0 rows to the anon key
  proved nothing. This matters directly for §8 below: MongoDB has no
  row-level-security equivalent, so tenant isolation must be enforced entirely
  in application code, and that code needs the same kind of adversarial,
  data-present testing this bug class required in Postgres.

---

## 2. Current relationships / dependencies

```
auth.users 1───1 profiles
auth.users 1───N stores

stores 1───N products
stores 1───N product_variants        (denormalized store_id, not just via products)
stores 1───N templates
stores 1───N template_categories
stores 1───N template_rules
stores 1───N generation_jobs         (denormalized store_id)
stores 1───N generated_creatives     (denormalized store_id)
stores 1───N sync_logs
stores 1───N bg_removal_cache / image_extend_cache / background_reconstruction_cache (nullable store_id)

products 1───N product_variants
products 1───N product_images
products 1───N generated_images      (legacy — no store_id, ownership via this FK)

product_variants 1───N generation_jobs      (nullable — legacy jobs predate variants)
product_variants 1───N generated_creatives  (nullable — same reason)

product_images   1───N generation_jobs      (nullable)
product_images   1───N generated_creatives  (nullable)
product_images  N───N product_variants      (via product_images.variant_ids text[] — NOT a join table; an
                                              array of Shopify variant ID *strings*, not a FK, and not
                                              indexed as a relation — GIN-indexed for containment queries)

templates 1───N template_rules
templates 1───N generation_jobs
templates 1───N generated_creatives
templates N───1 template_categories  (nullable category_id)

generation_jobs 1───1 generated_creatives  (via generated_creatives.job_id, nullable, best-effort link —
                                             not authoritative; the real identity is variant_id+image_id+template_id)
generation_jobs N───1 batch_id             (a bare uuid grouping label, not a foreign key to any table —
                                             there is no `batches` table; a "batch" is just every
                                             generation_jobs row sharing one batch_id value)
```

### Load-bearing query/join patterns

These are the shapes that any replacement data model must serve efficiently
— they are the actual read paths in production, not hypothetical:

1. **Feed generation** (`/api/feed/[storeId]`, streamed, paginated 500/page):
   `product_variants` **inner**-joined to `products` (status filter) with
   nested `product_images` and `generated_creatives` embedded per product —
   one round trip per page of *variants*, carrying the parent product and all
   its images/creatives along. Filtered `where store_id = ? and is_sold_out =
   false and products.status = 'active'`.
2. **Product detail page**: one `products` row with nested
   `product_variants`, `product_images`, `generated_creatives` all embedded —
   the entire "product + everything about it" fetched in one query.
3. **Products list page**: paginated `products` with nested first-primary
   `product_images` and full `product_variants` (for the stock-summary/price-range
   rollup computed client-side) — plus, for the "In Stock" toggle, a **separate**
   id-resolution query that inner-joins `product_variants!inner(is_sold_out)`
   back onto `products` purely to filter which *parent* rows qualify.
4. **Generation fan-out** (`computeGenerationRows`): `product_variants`
   filtered by `store_id in (...)` + `is_sold_out = false`, then `product_images`
   filtered by the same product id list — two large, chunked, paginated reads
   that get cross-joined **in application memory**, not in SQL.
5. **Restock detection / Feed Coverage stat** (`findUncoveredInStockVariants`):
   fetch all in-stock `product_variants` ids for a store, fetch all
   `generated_creatives.variant_id` for the same store, **diff the two sets in
   JS** — explicitly because Postgres/PostgREST has no anti-join the client
   library can express directly.
6. **Job claiming** (`processBatch`): `select ... where status = 'pending'
   order by created_at limit N`, then an atomic `update ... where status =
   'pending'` (optimistic-claim pattern) to avoid two workers double-processing
   one row.
7. **Dashboard stats**: several independent `count(*)` head-queries per store,
   run in parallel, no joins.

---

## 3. Proposed MongoDB collections

Twelve collections, one clear owner-tenant field on every one of them, and a
deliberate move away from the current model's "join everything at read time"
default toward "embed what's read together, reference what's written/scaled
independently."

| # | Collection | Replaces | Shape |
|---|---|---|---|
| 1 | `stores` | `stores` | Standalone document per tenant |
| 2 | `products` | `products` **+ embedded `product_variants` + embedded `product_images`** | The biggest structural change — see §4.2 |
| 3 | `templates` | `templates` **+ embedded `template_categories` reference** | Standalone, `canvas_data` becomes a native nested object instead of opaque JSON string |
| 4 | `templateCategories` | `template_categories` | Standalone (small, reference-only) |
| 5 | `templateRules` | `template_rules` | Standalone (queried/sorted independently of templates) |
| 6 | `generationJobs` | `generation_jobs` | Standalone — this is a queue, must stay a queue |
| 7 | `generatedCreatives` | `generated_creatives` (+ absorbs `generated_images`) | Standalone — see §6.3 on retiring the legacy table |
| 8 | `syncLogs` | `sync_logs` | Standalone, TTL-expired — see §7 |
| 9 | `aiDerivativeCache` | `bg_removal_cache` + `image_extend_cache` + `background_reconstruction_cache` | **Merged into one collection** — see §4.6 |
| 10 | `users` / `profiles` | `auth.users` + `profiles` | Only if leaving Supabase Auth entirely (see §13) |
| 11 | *(none — batches are not a collection)* | — | A "batch" stays a denormalized field, not a table/collection — see §9 |
| 12 | *(none — variants/images are not collections)* | `product_variants`, `product_images` | Embedded in `products` — see §4.2 |

**What is explicitly NOT carried forward**: `catalog_imports`,
`catalog_import_rows`, `adaptation_images`, `adaptation_jobs`, `activities`,
`insights`, `feeds`, `meta_catalogs` (§1.2 — all dead in Postgres today).

---

## 4. Complete schema per collection

Field types are BSON types. `ObjectId` fields that reference another
collection are named `xId` (not `x_id`) to keep the reference explicit and
avoid confusion with Mongo's own `_id`.

### 4.1 `stores`

```
{
  _id:                    ObjectId,
  userId:                 ObjectId,          // owner — indexed, RLS-equivalent (see §8)
  shopDomain:             string,            // "vinayak-test-store.myshopify.com" — UNIQUE
  shopName:               string,
  currency:               string,            // "INR"
  isActive:               bool,
  syncStatus:             string,            // enum: 'idle' | 'syncing' | 'failed'
  needsReauth:            bool,
  feedToken:              string (UUID),     // UNIQUE — public, read-only feed auth
  lastSyncedAt:           Date | null,

  // Shopify OAuth — same plaintext-storage caveat as today; a migration is a
  // reasonable point to move this to a secrets manager / envelope encryption
  // instead, see §14
  shopify: {
    accessToken:              string,
    scope:                    string | null,
    tokenExpiresAt:           Date | null,      // null = legacy non-expiring token
    refreshToken:             string | null,
    refreshTokenExpiresAt:    Date | null,
  },

  metaFeed: {
    lastSyncAt:  Date | null,
    status:      string | null,
  },

  createdAt:  Date,
  updatedAt:  Date,
}
```

### 4.2 `products` — variants and images EMBEDDED (the central design decision)

```
{
  _id:          ObjectId,
  storeId:      ObjectId,          // indexed, tenant key
  shopifyId:    string,            // Shopify product GID, numeric-as-string
  title:        string,
  handle:       string,
  vendor:       string | null,
  productType:  string | null,
  tags:         [string],          // was Postgres text[]
  description:  string | null,
  status:       string,            // 'active' | 'draft' | 'archived'

  optionNames: {                    // was option1_name/2/3_name
    option1: string | null,
    option2: string | null,
    option3: string | null,
  },

  variants: [                       // EMBEDDED array — see rationale below
    {
      _id:               ObjectId,       // stable id, referenced by generationJobs/generatedCreatives
      shopifyVariantId:  string,
      title:             string | null,
      sku:               string | null,
      barcode:           string | null,
      price:             Decimal128,
      compareAtPrice:    Decimal128 | null,
      inventoryQuantity: int,
      inventoryPolicy:   string,          // 'deny' | 'continue'
      isSoldOut:         bool,            // COMPUTED AT WRITE TIME — see §4.2.1, this is the one place
                                           //   MongoDB cannot replicate a Postgres generated column
      option1:           string | null,
      option2:           string | null,
      option3:           string | null,
      position:          int,
      weight:            Decimal128 | null,
      weightUnit:        string | null,
    }
  ],

  images: [                          // EMBEDDED array
    {
      _id:              ObjectId,
      shopifyImageId:   string,
      src:              string,
      cloudinaryUrl:    string | null,
      cloudinaryId:     string | null,
      isPrimary:        bool,
      position:         int,
      width:            int | null,
      height:           int | null,
      variantIds:       [string],       // Shopify variant id STRINGS this image is shown for; [] = all
    }
  ],

  createdAt:  Date,
  updatedAt:  Date,      // indexed — drives "changed since last sync" diffing
}
```

#### 4.2.1 Why embed variants and images (and the one thing it costs you)

**Embed, don't reference**, because every one of the load-bearing read paths
in §2 reads a product together with its full variant and image set in the
same request — the product detail page, the products list, the feed
generation loop, and the generation fan-out all load "a product and
everything about it" as one unit. In Postgres this costs 2–3 joins per
product; in MongoDB, embedding collapses it to a single document read with
**zero joins**, which is the single biggest performance win available in this
migration.

A product realistically has single-digit-to-low-hundreds of variants (the
one real store audited this session tops out at 22 variants on its largest
product) and a handful to a few dozen images — both comfortably inside
MongoDB's 16MB document limit with enormous headroom, and inside the
"embed if the bounded array is queried/read together with the parent"
rule of thumb.

**The cost**: `is_sold_out` is a Postgres *generated* column — the database
itself guarantees it can never disagree with `inventoryQuantity`/
`inventoryPolicy`. MongoDB has no server-side generated-field equivalent for
an update. Two options, and this design recommends **(a)**:

- **(a) Compute it in application code on every write path that touches
  inventory** (the Shopify sync upsert, and nowhere else — inventory changes
  in this app come from exactly one place, the sync), and treat `isSoldOut`
  as a plain stored field. This is a *contract*, not a guarantee: the
  invariant is enforced by discipline in `shopify-sync.ts`'s write path, not
  by the database. Document this loudly at the top of that file.
- (b) Recompute it lazily on every read instead of storing it. Rejected: it
  is filtered and indexed on (§9 — the In-Stock Only feed rule depends on an
  index over exactly this field), and computing it per-read defeats that.

### 4.3 `templates`

```
{
  _id:              ObjectId,
  storeId:          ObjectId,     // indexed
  userId:           ObjectId,
  categoryId:       ObjectId | null,   // references templateCategories
  name:             string,
  description:      string | null,
  canvasWidth:       int,               // default 1200
  canvasHeight:      int,               // default 1200
  version:          int,
  thumbnailUrl:     string | null,

  canvasData: {                         // was opaque jsonb — see §4.3.1
    templateMode: string,               // 'standard' | 'ai_product' | 'product_zoom'
    layers: [ { /* discriminated union by `type` — text | image | rectangle | badge */ } ],
    productLayerSettings: { /* ... */ } | null,
    backgroundSettings:   { /* ... */ } | null,
  },

  createdAt:  Date,
  updatedAt:  Date,
}
```

#### 4.3.1 `canvas_data` jsonb → native BSON, not a re-embedded string

Postgres stores this as `jsonb` — already a binary, queryable JSON
representation, not a plain string. **Do not store it as a JSON string in
Mongo** (a common, avoidable mistake in this kind of migration) — store it as
a native BSON sub-document. It buys nothing to serialize it, and it loses the
ability to project/query into specific layer fields later (e.g., "find every
template using a badge layer") without loading and re-parsing the whole blob
in application code, which is exactly the situation `jsonb` already avoided
in Postgres.

### 4.4 `templateCategories`

```
{
  _id:       ObjectId,
  storeId:   ObjectId,   // indexed
  userId:    ObjectId,
  name:      string,
  createdAt: Date,
}
```

Kept as its own collection, not embedded into `templates`, because
categories are created/renamed/listed independently of any specific
template (the category picker needs the full list before a template even
exists) — a classic reference case, not an embed case.

### 4.5 `templateRules`

```
{
  _id:            ObjectId,
  storeId:        ObjectId,        // indexed
  templateId:     ObjectId,        // indexed
  name:           string | null,
  priority:       int,             // ASCENDING = higher priority, see §1.3
  isActive:       bool,
  conditionMode:  string,          // 'all' | 'any'
  conditions: [
    { field: string, operator: string, value: string }
  ],

  // Legacy single-condition model — kept ONLY if a real migration script
  // needs to read pre-conditions-model rows during a phased cutover (§14).
  // Do not carry this forward into new rule creation.
  legacy: {
    ruleType:     string | null,
    ruleOperator: string | null,
    ruleValue:    string | null,
  } | null,

  createdAt:  Date,
  updatedAt:  Date,
}
```

Kept as its own collection, not embedded into `templates`, because rules are
**read independently of their template** on every single generation job (the
resolver loads "every active rule for this store," not "the rules on this
one template"), and are reordered/toggled far more often than templates
themselves change — a write-pattern mismatch that would make embedding
actively harmful (embedding would mean loading and rewriting a whole
template document just to flip one rule's `isActive`).

### 4.6 `aiDerivativeCache` — three Postgres tables merged into one

`bg_removal_cache`, `image_extend_cache`, and `background_reconstruction_cache`
are structurally identical: `cache_key` (hash) → derived URL, keyed by
provider and dimensions, with a nullable `store_id`. Merging them removes
three near-duplicate schemas and three near-duplicate index sets for zero
loss of information — a `kind` discriminator field replaces "which table."

```
{
  _id:            ObjectId,
  cacheKey:       string,        // sha256 hex — UNIQUE
  kind:           string,        // 'bg_removal' | 'image_extend' | 'background_reconstruction'
  storeId:        ObjectId | null,
  sourceUrl:      string,
  provider:       string,        // 'cloudinary' | 'clipdrop' | 'fal' | 'removebg'
  resultUrl:      string,        // was transparent_url / extended_url / background_url depending on kind
  cloudinaryId:   string | null,
  width:          int | null,
  height:         int | null,
  fitMode:        string | null,  // image_extend only: 'ai_extend'
  createdAt:      Date,           // TTL candidate — see §7
}
```

### 4.7 `generationJobs`

```
{
  _id:              ObjectId,
  storeId:          ObjectId,       // indexed
  productId:        ObjectId,       // indexed
  variantId:        ObjectId | null,   // null = legacy product-level job
  imageId:          ObjectId | null,   // null = legacy; worker falls back to primary image
  templateId:       ObjectId | null,   // resolved at claim time, may be null before then
  batchId:          string (UUID),  // indexed — NOT a foreign key, see §9
  creativeType:     string,          // default 'default'

  status:           string,          // 'pending' | 'processing' | 'completed' | 'failed' | 'skipped' | 'cancelled'
  attempts:         int,
  maxAttempts:      int,
  error:            string | null,
  lockedAt:         Date | null,

  bgRemovalStatus:  string | null,   // 'skipped' | 'cached' | 'done' | 'failed' — ai_product mode only
  transparentUrl:   string | null,

  createdAt:  Date,
  updatedAt:  Date,
}
```

### 4.8 `generatedCreatives`

```
{
  _id:            ObjectId,
  storeId:        ObjectId,          // indexed
  productId:      ObjectId,          // indexed
  variantId:      ObjectId | null,
  imageId:        ObjectId | null,
  templateId:     ObjectId | null,
  jobId:          ObjectId | null,   // best-effort link, not authoritative — see §2

  url:            string,
  cloudinaryId:   string | null,
  width:          int | null,
  height:         int | null,

  createdAt:  Date,
  updatedAt:  Date,
}
```

The legacy `generated_images` table (product+template+creative_type keyed,
no variant/image dimension) is **not** carried forward as a separate
collection — see §6.3 for why, and how existing rows fold into this one.

### 4.9 `syncLogs`

```
{
  _id:              ObjectId,
  storeId:          ObjectId,     // indexed
  syncType:         string,       // 'manual' | 'cron'
  status:           string,       // 'running' | 'completed' | 'failed'
  productsSynced:   int | null,
  errorMessage:     string | null,
  startedAt:        Date,
  completedAt:      Date | null,
}
```

### 4.10 `users` (only if leaving Supabase Auth — see §13)

If Supabase Auth is retained (recommended, §13) this collection does not
exist at all — `stores.userId` continues to reference a Supabase
`auth.users` UUID, just stored as a plain string/UUID field rather than an
`ObjectId`, since it points outside MongoDB entirely.

---

## 5. Field names + BSON types — quick reference

| Postgres type | BSON type | Note |
|---|---|---|
| `uuid` (primary key) | `ObjectId` (Mongo-native docs) or kept as string UUID | See §11 |
| `uuid` (foreign key) | `ObjectId` matching the referenced collection's `_id` type |
| `text` / `varchar` | `string` |
| `text[]` | `array` of `string` |
| `jsonb` | native BSON sub-document/array (never a stringified blob — §4.3.1) |
| `numeric` (price/money) | `Decimal128` — **not** `double`, to avoid floating-point cents/currency drift |
| `integer` | `int` (32-bit; every counter/quantity field here fits) |
| `boolean` | `bool` |
| `timestamptz` | `Date` (BSON stores UTC internally; render in the store's timezone at read time, same as today) |
| generated column (`is_sold_out`) | plain `bool`, computed at write time — §4.2.1 |
| partial unique index | Mongo **partial unique index** — directly supported, see §6 |

---

## 6. Embedded vs referenced — decision per relationship

| Relationship | Decision | Why |
|---|---|---|
| `store → products` | **Reference** | Grows unboundedly (hundreds to thousands per store); read independently of the store document constantly. |
| `product → variants` | **Embed** | Bounded (single/low-double digits typically, tested up to 22), always read together with the product. See §4.2.1. |
| `product → images` | **Embed** | Same reasoning — bounded, always read with the product. |
| `product_images.variant_ids ↔ variants` | **Embedded array of variant `_id` strings inside each embedded image** | Already a loose array-of-ids relationship in Postgres (not a real FK, not a join table) — stays exactly that shape, just inside the same document instead of a separate GIN-indexed column. |
| `store → templates` | **Reference** | Independent lifecycle (authored/edited/deleted by a human, not synced), grows without a natural bound tied to product count. |
| `template → templateCategories` | **Reference** | Category list must be readable/listable before any template referencing it exists — classic many-to-one lookup. |
| `store → templateRules` | **Reference** | Read independently of any one template (the resolver loads "every active rule," not "this template's rules"); reordered/toggled far more often than templates change. |
| `store → generationJobs` | **Reference** | This is a queue — see §9. Must never be embedded in anything. |
| `store/product/variant/image/template → generatedCreatives` | **Reference (from all five sides)** | Read by variant, by product, by store, and by template independently (feed, product page, dashboard stats, ZIP export) — no single natural parent to embed under. |
| `generationJob → generatedCreative` | **Reference (nullable, best-effort)** | Same as today — not the authoritative identity link, kept for traceability only. |
| `store → syncLogs` | **Reference** | Append-only audit log, unbounded growth, TTL-managed (§7) — never embedded. |
| Three AI derivative caches → `store` | **Reference (nullable)** | Cache rows outlive/predate any specific read context; global-ish by cache key, only loosely store-scoped. |

**Rule of thumb actually applied**: embed when (a) the child is read together
with the parent in the hot path, AND (b) the child collection is bounded and
doesn't grow independently of the parent's own lifecycle. Reference
everything else — especially anything that is itself a queue, a log, or
independently paginated/searched.

---

## 7. Indexes

### 7.1 Unique indexes

```js
db.stores.createIndex({ shopDomain: 1 }, { unique: true })
db.stores.createIndex({ feedToken: 1 }, { unique: true })

db.products.createIndex({ storeId: 1, shopifyId: 1 }, { unique: true })
// Was UNIQUE(store_id, shopify_variant_id) on product_variants — now enforced
// on the embedded array. MongoDB CANNOT express a uniqueness constraint
// across an embedded array the way Postgres can across a whole table — see
// the explicit caveat in §7.4.

db.templateCategories.createIndex({ storeId: 1, name: 1 }, { unique: true })

db.generatedCreatives.createIndex(
  { variantId: 1, imageId: 1, templateId: 1 },
  { unique: true, partialFilterExpression: { variantId: { $ne: null } } }
)
// Direct equivalent of migration 008's partial unique index — MongoDB
// partial unique indexes support exactly this "unique only when a field is
// non-null" shape natively.

db.aiDerivativeCache.createIndex({ cacheKey: 1 }, { unique: true })
```

### 7.2 Tenant-scoped compound indexes (the "every query starts with storeId" pattern)

Every hot-path query in the current codebase filters by `store_id` first —
these compound indexes must all lead with `storeId`/`shopDomain` ownership,
mirroring what RLS enforced implicitly in Postgres and what application code
must now enforce explicitly (§8):

```js
// products
db.products.createIndex({ storeId: 1, status: 1, updatedAt: -1 })   // list page, default sort
db.products.createIndex({ storeId: 1, vendor: 1 })
db.products.createIndex({ storeId: 1, productType: 1 })
db.products.createIndex({ storeId: 1, tags: 1 })                    // multikey on the tags array
db.products.createIndex({ storeId: 1, title: "text" })              // was ILIKE %search% — see §7.5 caveat
db.products.createIndex({ storeId: 1, "variants.isSoldOut": 1 })    // multikey — drives the In-Stock toggle
db.products.createIndex({ storeId: 1, "variants.shopifyVariantId": 1 })

// templates / rules
db.templates.createIndex({ storeId: 1, createdAt: -1 })
db.templateRules.createIndex({ storeId: 1, isActive: 1, priority: 1 })  // ASCENDING priority, see §1.3

// generatedCreatives
db.generatedCreatives.createIndex({ storeId: 1 })
db.generatedCreatives.createIndex({ storeId: 1, variantId: 1, createdAt: -1 })  // feed's hot path
db.generatedCreatives.createIndex({ productId: 1 })
db.generatedCreatives.createIndex({ variantId: 1 })
db.generatedCreatives.createIndex({ templateId: 1 })

// syncLogs
db.syncLogs.createIndex({ storeId: 1, startedAt: -1 })

// aiDerivativeCache
db.aiDerivativeCache.createIndex({ storeId: 1, kind: 1 })
```

### 7.3 Job/queue-related indexes (`generationJobs`)

This is the single most latency-sensitive collection in the system — every
worker tick and every batch-progress poll hits it. The current Postgres
indexes map directly:

```js
db.generationJobs.createIndex({ status: 1, lockedAt: 1, createdAt: 1 })
// The claim query: "select pending jobs, oldest first" — was
// idx_generation_jobs_status_locked_created.

db.generationJobs.createIndex({ storeId: 1, status: 1 })
// Per-store pending-count checks (rate limiting, priority calculation,
// dashboard progress) — was idx_generation_jobs_store_status.

db.generationJobs.createIndex({ batchId: 1 })
// Batch-progress polling (`GET /api/generate/enqueue?batchId=`) — was
// idx_generation_jobs_batch.

db.generationJobs.createIndex({ variantId: 1 })
// Restock-coverage diffing (findUncoveredInStockVariants) and the
// in-flight-job dedupe check in the sync's auto-generate path.
```

**Claim pattern**: Postgres used `update ... where status = 'pending' returning
*` as an atomic claim. MongoDB's direct equivalent is
`findOneAndUpdate({ status: 'pending' }, { $set: { status: 'processing',
lockedAt: new Date() } }, { sort: { createdAt: 1 } })` — this is atomic
per-document in MongoDB by design (a single `findOneAndUpdate` cannot be
raced by two workers the way a naive read-then-write could), so the
optimistic-claim pattern this app already relies on ports over with **no
architecture change**, just a different API call.

### 7.4 The one uniqueness constraint MongoDB cannot express directly

`unique (store_id, shopify_variant_id)` was a whole-table constraint in
Postgres because `product_variants` was its own table. Once variants are
embedded arrays inside `products` documents (§4.2), MongoDB has no native way
to guarantee "no two embedded array elements across the *whole collection*
share a value" — a unique index can enforce uniqueness of a field *within*
one document's array, or across top-level document fields, but not across
elements nested in different documents' arrays.

In practice this constraint's only real job is **the sync's upsert key** —
`shopify-sync.ts` needs to find "the variant with this `shopifyVariantId`"
reliably, not reject a genuine duplicate (Shopify itself guarantees variant
ID uniqueness upstream). The correct mitigation is **not** a database
constraint here — it's making the sync's upsert logic use
`shopifyVariantId` as its match key when updating the embedded array (an
`arrayFilters` update, or a full document read-modify-write per product),
and treating a same-store duplicate as a sync bug to alert on, not something
the database prevents. Document this gap explicitly for whoever builds the
sync rewrite — it is the one place this design trades a hard guarantee for
performance, and it should be a deliberate, written-down trade, not a
surprise found in production.

### 7.5 Search caveat

Postgres used `ilike '%search%'` for the product title search box — a
substring match anywhere in the string. MongoDB's `$text` index only
supports *word*-boundary text search (like Postgres's own `to_tsvector`
would), not arbitrary substring matching. If exact "contains this substring
anywhere, including mid-word" behavior must be preserved, use `$regex`
(unindexed, or indexed only for prefix matches) instead of `$text`, and
expect it to be slower at large `products` counts than the Postgres
`ilike` — this is a real behavior/performance trade-off to flag to
stakeholders before committing to `$text`, not a drop-in swap.

### 7.6 TTL indexes

```js
db.aiDerivativeCache.createIndex({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 180 })
// 180 days: these are pure derived-data caches (a Cloudinary URL,
// recomputable on demand) — nothing reads createdAt for any purpose other
// than staleness today, so a TTL here is a pure win with no behavior change
// other than "occasionally re-pay an AI credit for a very old, rarely-used
// source image." Confirm the exact retention window with whoever owns the
// AI-provider cost budget before setting this live.

db.syncLogs.createIndex({ startedAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 90 })
// 90 days of sync history is generous for an audit trail nobody currently
// queries beyond "the last few runs" (src/app/api/shopify/sync/status/route.ts
// only ever reads the most recent rows). No TTL exists in Postgres today —
// this is a deliberate improvement, not a like-for-like port, and should be
// called out as such when reviewing this design.
```

**No TTL on `generationJobs`.** It is explicitly the audit trail as well as
the queue — nothing in the current app deletes a completed/failed job, and a
TTL here would silently destroy history that support/debugging relies on
(the whole `status: 'skipped'` distinction in §1.3 exists specifically
*because* job history was being inspected after the fact).

---

## 8. Tenant isolation strategy

This is the highest-risk part of the migration, and deserves the most blunt
treatment in this document.

**Today**: RLS makes tenant isolation a database-enforced invariant. Every
session-authenticated query, from any code path, anywhere in the app, is
automatically scoped to `auth.uid()`'s own stores — a bug that *forgets* to
filter by store still cannot leak another tenant's rows, because Postgres
itself refuses to return them. This was strong enough that when a leak did
happen (twice — migrations 001, 004), it was a *policy* bug (a legacy
permissive policy that needed enumerating and dropping), not an
*application-code* bug — the failure mode was contained to the database
layer.

**MongoDB Atlas has no equivalent server-enforced row-level security.**
Atlas has field-level and collection-level access control at the
database-user/role level, but nothing that expresses "this authenticated
end-user may only read documents where `storeId` matches their own store" —
that check has to live in every single query, in application code, with
zero help from the database if a developer forgets it.

### Recommended isolation strategy

1. **Every collection except `templateCategories` (already covered by its
   parent pattern) carries `storeId` as an explicit top-level field**, and
   **every single query from a session-authenticated code path must
   include it as a filter** — no exceptions, including internal
   helper functions. This is exactly the discipline the current codebase
   already has to apply manually for every query built with the
   **admin/service-role** Supabase client (which also bypasses RLS) — the
   `getAdminClient()` call sites in `generation-queue.ts`, the cron routes,
   and the worker are the parts of the *current* codebase that already work
   exactly the way *all* Mongo queries would have to work. That is a
   meaningful amount of prior art to build the discipline from, not a
   from-scratch problem.
2. **A single, mandatory data-access layer** (a thin repository/query
   module per collection) that *requires* a `storeId` argument on every
   read/write function, with no lower-level "just query the collection
   directly" escape hatch available to route handlers. This is a structural
   substitute for RLS: it can't be *forgotten* per-query if the only way to
   query is through a function that demands the tenant key as a parameter.
3. **Resolve `storeId` from the session, never from client-supplied input**,
   the same way `getActiveStore()` and the various `stores.user_id ===
   user.id` ownership checks work today — a request must never be trusted to
   say "give me store X's data" without independently verifying the
   authenticated user owns store X. Every current API route already does this
   ownership check explicitly; that pattern must be preserved 1:1, not
   loosened because "the query already filters by storeId" — a client could
   still pass an arbitrary storeId it doesn't own.
4. **Test the same way the two real RLS leaks were caught**: seed multiple
   tenants with real data and assert cross-tenant reads return zero results,
   as an integration test that runs in CI — not just at migration time, but
   as a standing regression test, since the safety net that used to be "the
   database will refuse this regardless of the code" no longer exists.
5. **Consider MongoDB's Client-Side Field Level Encryption or Atlas's
   built-in Data API scoping only if there's appetite for the added
   operational complexity** — they can add defense-in-depth, but neither
   replaces the mandatory-`storeId`-filter discipline above; they're
   additive, not a substitute.

**Bottom line for whoever approves this migration**: tenant isolation moves
from "the database guarantees it" to "the application must guarantee it,
correctly, in every code path, forever." That is the single biggest
qualitative risk increase in this entire migration, independent of any
schema-shape decision above. It should be weighed accordingly in §15.

---

## 9. Generation batch/job data model

**A "batch" is not, and should not become, its own collection or document.**
Today, `batch_id` is a bare UUID with no owning table — a batch *is* simply
"every `generation_jobs` row that shares this UUID," computed on demand by a
`GROUP BY`/aggregation over the jobs collection. This is already the correct
shape and should be preserved exactly:

```js
// "batch progress" — was `SELECT status, COUNT(*) FROM generation_jobs WHERE batch_id = ? GROUP BY status`
db.generationJobs.aggregate([
  { $match: { batchId } },
  { $group: { _id: "$status", count: { $sum: 1 } } }
])
```

Introducing a `batches` collection would require writing a batch-summary
document in lockstep with every job insert/update — a second source of
truth to keep consistent for a value that's already trivially and correctly
derivable on read. Do not add it.

### Job lifecycle (unchanged from today, mapped 1:1)

```
enqueue         → insert N generationJobs docs, status: 'pending', shared batchId
claim (worker)  → findOneAndUpdate({status:'pending'}, {$set:{status:'processing', lockedAt}})
render          → application code (unchanged — MongoDB is not in this critical path at all)
re-check        → re-read the job's status before the Cloudinary upload and again before the
                  final write, exactly as today — this defends against the Stop button racing
                  a job that's already mid-render, and that race exists regardless of database
success         → updateOne({_id, status:'processing'}, {$set:{status:'completed'}})
                  — the `status:'processing'` filter in the update is what stops a cancelled
                  job from being overwritten back to 'completed'; keep this guard exactly
failure/retry   → updateOne({_id}, {$set:{status: attempts<max ? 'pending' : 'failed', ...}})
no rule matched → updateOne({_id}, {$set:{status:'skipped'}})   — NOT 'completed', see §1.3
```

### Fairness / priority

Today, `basePriority` is computed as "this store's current pending-job
count + 1" and pushed to BullMQ as a job priority — MongoDB plays no role in
that calculation change at all (it's a read of `generationJobs` count,
identical query shape, different driver). BullMQ/Redis remains the
recommended job-priority mechanism regardless of the underlying database —
**this migration is orthogonal to the queue technology.** Nothing about
moving to MongoDB requires or benefits from also replacing BullMQ.

### Transactions

MongoDB multi-document ACID transactions exist and work on Atlas (replica
set/sharded cluster, not a standalone), but **this codebase's actual write
patterns barely need them**:

- **Enqueue** (`insertMany` of N job documents) needs no transaction — a
  partial insert is already handled today by the app treating "some rows
  landed" as a valid outcome; there's no atomicity requirement here that
  Postgres itself provided either (`enqueueGeneration`'s single
  `.insert(rows)` call is not wrapped in an explicit transaction today, and
  a partial failure mid-batch was never a case the code specifically guards
  against beyond the DB insert's own atomicity for that one call).
- **Job claim** is a single-document `findOneAndUpdate` — atomic by
  construction, no transaction needed.
- **`recordCreative`'s delete-then-insert** (§1.3) is the one place a
  transaction is genuinely worth adding that Postgres's version *didn't*
  have (it ran as two separate statements too) — wrapping the delete and
  insert in a MongoDB session transaction removes a small window where a
  concurrent read could see neither the old nor the new creative. Recommended,
  not required — the current behavior without it matches today's Postgres
  behavior exactly, so this is a strict improvement, not a regression to fix.
- **Sync's variant upsert** (read-modify-write on an embedded array, per
  §7.4) is the one place a transaction is closer to necessary than optional:
  reading a product document, computing the new `variants` array, and
  writing it back is a classic read-modify-write race if two sync runs for
  the same store ever overlapped. Wrap that specific operation in a
  transaction (or use an atomic `arrayFilters` update instead of a full
  document rewrite, which avoids needing a transaction at all and is the
  better first choice here).

---

## 10. Shopify sync data model

The sync's actual job — full product/variant/image upsert, changed-product
diffing, and stale-variant reconciliation — maps onto the new schema as
follows:

1. **Fetch** the full product+variant+image set from Shopify GraphQL
   (unchanged — this step has nothing to do with the database).
2. **Diff for auto-enqueue**: today, `variantFingerprint()` hashes each
   product's variant set (id/price/compare_at/inventory/policy) and compares
   against a value computed fresh from the *previous* state, read from
   `product_variants` **before** it gets overwritten. In the embedded model,
   this becomes: read the current `products` document (or just its
   `variants` array projection) before applying the update, compute the same
   fingerprint from the embedded array, compare, then decide whether to
   auto-enqueue. Same algorithm, same order of operations, different query
   shape (one document read instead of a joined table scan).
3. **Upsert**: `updateOne({storeId, shopifyId}, {$set: {...productFields,
   variants: [...], images: [...]}}, {upsert: true})` — a single call
   replaces what was previously three separate table upserts
   (`products`, `product_variants`, `product_images`), because all three are
   now one document.
4. **Stale-variant/image reconciliation**: today this is "fetch existing
   rows, diff against what Shopify just returned, delete the ones no longer
   present" — a separate read+diff+delete against a real table. In the
   embedded model, this collapses into step 3 entirely: replacing the whole
   `variants`/`images` array with exactly what Shopify returned **is** the
   reconciliation — anything not in the new array is implicitly gone. This
   is a genuine simplification, not just a reshaping — the entire
   `replaceProductVariants`/reconciliation code path (chunked lookup, diff,
   chunked delete — including the row-cap pagination bug this project hit
   and fixed today) disappears, because "replace the array" is atomic and
   complete by construction.
5. **Restock detection** (`autoGenerateRestockedVariants`): unchanged in
   spirit — needs "in-stock variants with no `generatedCreatives` row and no
   in-flight job." In the embedded model this becomes an aggregation that
   unwinds `products.variants`, filters `isSoldOut: false`, and left-joins
   (`$lookup`) against `generatedCreatives` and `generationJobs` by
   `variantId` to find the uncovered set — the same "fetch both sides,
   diff" shape as today's JS-side diff (§2.5), just expressible as a single
   aggregation pipeline instead of two round trips plus a JS `Set` diff.
   Either approach works; the aggregation pipeline is likely faster at scale
   since it avoids pulling every id into application memory.
6. **Token refresh** (`ensureFreshToken`): pure `stores` document read +
   conditional update, unchanged in shape from today's Postgres version.

---

## 11. Recommended ID strategy

**Use native MongoDB `ObjectId` for every collection's `_id` and for every
internal reference field**, with one deliberate carve-out:

- **`stores.userId`**: if Supabase Auth is retained (§13, recommended),
  this field stores the **Supabase `auth.users` UUID as a plain string** —
  it references a user that does not live in MongoDB at all, so it cannot
  be an `ObjectId`. Index it as a string.
- **`generationJobs.batchId`**: stays a **UUID string**, not an `ObjectId` —
  it was never a foreign key to a real row (§9), it's a grouping label
  generated client-side (`randomUUID()`) before any job document exists, and
  changing that to require a Mongo-generated `ObjectId` would force an extra
  round trip (or a client-generated `ObjectId`, which is unusual and buys
  nothing here) for no benefit.
- **`stores.feedToken`**: stays a UUID string — it is deliberately public
  (embedded in a URL Meta's crawler calls) and unrelated to any document
  identity; `ObjectId`'s structure (embedded timestamp + machine/process
  bits) also leaks slightly more information about *when* a token was
  created than a random UUID does, which is a minor but real reason to
  prefer a UUID for anything handed to an external, unauthenticated party.
- **Shopify's own IDs** (`shopifyId`, `shopifyVariantId`, `shopifyImageId`)
  stay **strings**, exactly as they are stored today (Postgres also keeps
  them as `text`, not `bigint`, specifically because Shopify's GraphQL GIDs
  don't fit cleanly into a numeric column without a lossy conversion step)
  — never coerce these to `ObjectId` or a numeric type.

Everything else — every reference from one Craftify-owned document to
another (`productId`, `variantId` as an embedded-array element `_id`,
`templateId`, `storeId`, etc.) — is a native `ObjectId`, giving smaller index
entries and faster comparisons than string UUIDs at scale, with no
compatibility reason not to.

---

## 12. Example MongoDB documents

### `stores`
```json
{
  "_id": { "$oid": "66b1f0000000000000000001" },
  "userId": "6a1c9e2e-2222-4b3b-9b1a-000000000001",
  "shopDomain": "vinayak-test-store.myshopify.com",
  "shopName": "Vinayak Test Store",
  "currency": "INR",
  "isActive": true,
  "syncStatus": "idle",
  "needsReauth": false,
  "feedToken": "fe06ff3a-1111-4c2d-9e3f-000000000002",
  "lastSyncedAt": { "$date": "2026-08-19T02:00:14.000Z" },
  "shopify": {
    "accessToken": "shpat_***redacted***",
    "scope": "read_products,write_products",
    "tokenExpiresAt": { "$date": "2026-08-19T15:04:00.000Z" },
    "refreshToken": "***redacted***",
    "refreshTokenExpiresAt": { "$date": "2026-11-17T15:04:00.000Z" }
  },
  "metaFeed": { "lastSyncAt": { "$date": "2026-08-19T09:12:00.000Z" }, "status": "active" },
  "createdAt": { "$date": "2026-06-01T10:00:00.000Z" },
  "updatedAt": { "$date": "2026-08-19T02:00:14.000Z" }
}
```

### `products` (with embedded variants + images)
```json
{
  "_id": { "$oid": "66b1f0000000000000000010" },
  "storeId": { "$oid": "66b1f0000000000000000001" },
  "shopifyId": "10419116343595",
  "title": "Zoya - Purple Short Kurta With Dhoti",
  "handle": "zoya-purple-short-kurta-with-dhoti",
  "vendor": "Sheetal Batra",
  "productType": "Kurta Set",
  "tags": ["Kurta Set", "Made to Order", "SB-J14"],
  "description": "<p>Hand-embroidered...</p>",
  "status": "active",
  "optionNames": { "option1": "Size", "option2": "Dupatta", "option3": null },
  "variants": [
    {
      "_id": { "$oid": "66b1f0000000000000000101" },
      "shopifyVariantId": "44123456789012",
      "title": "6XL / Without Dupatta",
      "sku": "Zoya_Purple_WOD_6XL",
      "barcode": null,
      "price": { "$numberDecimal": "345.00" },
      "compareAtPrice": null,
      "inventoryQuantity": 2,
      "inventoryPolicy": "deny",
      "isSoldOut": false,
      "option1": "6XL",
      "option2": "Without Dupatta",
      "option3": null,
      "position": 21,
      "weight": null,
      "weightUnit": null
    }
  ],
  "images": [
    {
      "_id": { "$oid": "66b1f0000000000000000201" },
      "shopifyImageId": "33111222333",
      "src": "https://cdn.shopify.com/s/files/1/.../zoya-1.jpg",
      "cloudinaryUrl": "https://res.cloudinary.com/.../zoya-1.jpg",
      "cloudinaryId": "products/zoya-1",
      "isPrimary": true,
      "position": 0,
      "width": 1600,
      "height": 2000,
      "variantIds": []
    }
  ],
  "createdAt": { "$date": "2026-06-02T08:00:00.000Z" },
  "updatedAt": { "$date": "2026-08-19T02:00:14.000Z" }
}
```

### `generationJobs`
```json
{
  "_id": { "$oid": "66b1f0000000000000000501" },
  "storeId": { "$oid": "66b1f0000000000000000001" },
  "productId": { "$oid": "66b1f0000000000000000010" },
  "variantId": { "$oid": "66b1f0000000000000000101" },
  "imageId": { "$oid": "66b1f0000000000000000201" },
  "templateId": { "$oid": "66b1f0000000000000000301" },
  "batchId": "9f6a3b2e-restock-4d21-8e11-000000000009",
  "creativeType": "default",
  "status": "completed",
  "attempts": 1,
  "maxAttempts": 3,
  "error": null,
  "lockedAt": { "$date": "2026-08-19T02:05:00.000Z" },
  "bgRemovalStatus": "skipped",
  "transparentUrl": null,
  "createdAt": { "$date": "2026-08-19T02:04:58.000Z" },
  "updatedAt": { "$date": "2026-08-19T02:05:12.000Z" }
}
```

### `generatedCreatives`
```json
{
  "_id": { "$oid": "66b1f0000000000000000701" },
  "storeId": { "$oid": "66b1f0000000000000000001" },
  "productId": { "$oid": "66b1f0000000000000000010" },
  "variantId": { "$oid": "66b1f0000000000000000101" },
  "imageId": { "$oid": "66b1f0000000000000000201" },
  "templateId": { "$oid": "66b1f0000000000000000301" },
  "jobId": { "$oid": "66b1f0000000000000000501" },
  "url": "https://res.cloudinary.com/.../creative_9f6a3b2e.jpg",
  "cloudinaryId": "creatives/9f6a3b2e",
  "width": 1080,
  "height": 1080,
  "createdAt": { "$date": "2026-08-19T02:05:11.000Z" },
  "updatedAt": { "$date": "2026-08-19T02:05:11.000Z" }
}
```

---

## 13. PostgreSQL → MongoDB mapping table

| PostgreSQL | MongoDB | Change type |
|---|---|---|
| `stores` | `stores` | 1:1, flattened Shopify-token fields into a `shopify` sub-object |
| `products` | `products` (base fields) | 1:1 for scalar fields |
| `product_variants` | `products.variants[]` | **Structural — table → embedded array** |
| `product_images` | `products.images[]` | **Structural — table → embedded array** |
| `templates` | `templates` | 1:1, `canvas_data` jsonb → native BSON sub-doc |
| `template_categories` | `templateCategories` | 1:1 |
| `template_rules` | `templateRules` | 1:1, `conditions` jsonb → native BSON array |
| `generation_jobs` | `generationJobs` | 1:1 |
| `generated_creatives` | `generatedCreatives` | 1:1 |
| `generated_images` (legacy) | *(absorbed into `generatedCreatives`)* | **Retired — see §14** |
| `sync_logs` | `syncLogs` | 1:1, gains a TTL index |
| `bg_removal_cache` | `aiDerivativeCache` (`kind: 'bg_removal'`) | **Merged** |
| `image_extend_cache` | `aiDerivativeCache` (`kind: 'image_extend'`) | **Merged** |
| `background_reconstruction_cache` | `aiDerivativeCache` (`kind: 'background_reconstruction'`) | **Merged** |
| `auth.users` + `profiles` | *(unchanged — stays in Supabase Auth)* | **Not migrated** — see §14 |
| `catalog_imports`, `catalog_import_rows`, `adaptation_images`, `adaptation_jobs`, `activities`, `insights`, `feeds`, `meta_catalogs` | *(none)* | **Dropped, not migrated** — dead in Postgres today (§1.2) |
| RLS policies (`stores.user_id = auth.uid()` pattern, ~15 policies across 001/002/004) | Application-layer `storeId` filtering, enforced by a mandatory data-access layer | **Structural — moves from DB-enforced to app-enforced** (§8) |
| `is_sold_out` generated column | `variants[].isSoldOut`, computed at write time in the sync's upsert path | **Structural — DB-enforced invariant becomes an app-code contract** (§4.2.1) |
| Partial unique index on `generated_creatives` | Partial unique index on `generatedCreatives` | 1:1 — Mongo supports this directly |
| `UNIQUE(store_id, shopify_variant_id)` on `product_variants` | *(no direct equivalent — mitigated via upsert-key discipline)* | **Gap — see §7.4** |

---

## 14. Migration considerations

1. **Do not attempt a live cutover in one step.** Given three independently
   deployed systems already exist today (Vercel, the DigitalOcean worker,
   and Supabase — see the app's own `ARCHITECTURE.md` §2), a phased,
   dual-write approach is the realistic path:
   - Phase 1: stand up MongoDB Atlas, build the new data-access layer, and
     **dual-write** every mutation to both Postgres and MongoDB while all
     reads still come from Postgres. This validates the write-side mapping
     (especially the sync's embedded-array upsert logic, §10) against real
     traffic with zero read-path risk.
   - Phase 2: backfill MongoDB from a Postgres export for all *existing*
     data (one-time script — the embedding of variants/images into
     `products` documents happens here, driven by the same join logic
     described in §2's "product detail page" read pattern).
   - Phase 3: shadow-read — read from both, compare, log mismatches, serve
     from Postgres still. This is where §4.2.1's `isSoldOut`-consistency
     contract and §7.4's variant-uniqueness gap get caught in practice if
     the application code has a bug, before either can affect a real
     merchant.
   - Phase 4: flip reads to MongoDB per-route (start with the lowest-risk,
     lowest-traffic routes — e.g., `syncLogs`/dashboard stats — not the
     public feed or the generation pipeline), keep dual-writing.
   - Phase 5: stop writing to Postgres once every read path has been on
     MongoDB, error-free, for a defined soak period. Decommission Postgres
     tables last, not first.
2. **Supabase Auth should very likely stay put**, regardless of what happens
   to the rest of the database. Auth/session/RLS-adjacent concerns (OAuth,
   email/password, magic links, the App Bridge session-token exchange
   described in the app's `ARCHITECTURE.md` §8) are a large, working,
   security-sensitive subsystem with no upside to rebuilding on a different
   provider as *part of* this migration. Keep `stores.userId` as a foreign
   reference to Supabase's `auth.users`, exactly as recommended in §11.
3. **The three-way deployment split gets more complex, not less.** Today,
   deploying schema changes means running one more `.sql` file by hand.
   Post-migration, both the Vercel app and the DigitalOcean worker need
   updated MongoDB driver code and connection strings deployed in the same
   window — there is no equivalent of "the migration file is the single
   source of truth, applied once" for a document-shape change that touches
   both. Plan the same manual, ordered-deployment discipline the project's
   own `ARCHITECTURE.md` already documents for Postgres migrations, adapted
   for "both runtimes must agree on the document shape before either reads
   it."
4. **Retire `generated_images` (the legacy table) during the migration, not
   after.** It is already dual-written defensively and explicitly
   documented as superseded (§1.1). Migrating it as a live collection
   would mean carrying forward known-obsolete schema into a brand-new
   database for no reason — fold its historical rows into `generatedCreatives`
   documents where a `productId`+`templateId` match can be established
   (accepting that pre-variant creatives will have `variantId: null`, which
   the schema already supports), and stop dual-writing it going forward.
5. **`stores.access_token`/`refreshToken` plaintext storage** (§1.3) is an
   existing, accepted risk in Postgres. A migration is a natural, low-cost
   point to fix it (MongoDB client-side field-level encryption, or moving
   secrets to a dedicated secrets manager and storing only a reference) —
   this is optional relative to the schema migration itself, but worth
   deciding on explicitly rather than silently re-creating the same
   plaintext risk in a new database.
6. **Load-test the embedded-array write path before committing to it.**
   §7.4's upsert-key gap and the read-modify-write race in §9 are both
   theoretical risks until they're exercised against a real sync of a
   700+-product store with concurrent job claims in flight — exactly the
   kind of "worked at small scale, broke at real scale" bug class this
   project already hit once this session (the chunked-query row-cap bug
   documented in its own `ARCHITECTURE.md` §10). Do not assume the embedded
   model is safe at scale without testing it at the scale it will actually
   run at.

---

## 15. Scalability considerations for 100 → 1,000 → 10,000+ stores

| Dimension | 100 stores | 1,000 stores | 10,000+ stores |
|---|---|---|---|
| **`products` collection size** | Low tens of thousands of documents (assuming ~100–700 products/store, per the one real store profiled this session). Embedded variants/images keep this a single, cheap read per product regardless of tier. | Low millions of documents. Compound `{storeId, ...}` indexes (§7.2) keep per-store queries fast; the collection itself needs sharding consideration on `storeId` as the shard key once index size stops fitting comfortably in working memory. | Tens of millions of documents. `storeId` as a shard key is close to mandatory here — it keeps every one of this app's queries (which, per §2, are *always* store-scoped) routed to a single shard, avoiding the scatter-gather pattern that would otherwise hurt every read. |
| **`generationJobs` throughput** | Trivial — today's single-worker, concurrency-2 setup (documented in the app's own `ARCHITECTURE.md` §14) already exceeds what 100 stores generate. MongoDB is not the bottleneck at this tier; the render worker is, identically to today. | The claim-query pattern (§7.3) scales linearly with worker count, not stores — this is unchanged from the current BullMQ+Postgres setup, and remains true on MongoDB. The real lever at this tier is more worker processes claiming from the same collection, not a database change. | At this tier, `generationJobs` becomes a genuinely large, high-churn collection (jobs are created and completed constantly). Consider a capped-growth strategy: keep `status: pending/processing` jobs in the hot collection, and move `completed/failed/skipped/cancelled` jobs older than N days to a separate `generationJobsArchive` collection (or apply a TTL there specifically) — mirroring the same "hot vs. audit" split recommended for `syncLogs` in §7.6, but for jobs specifically only past this scale. |
| **`generatedCreatives` growth** | Grows roughly 1:1 with variants × poses generated — bounded, unremarkable. | Tens of millions of documents plausible at high "all poses" adoption. The `{storeId, variantId, createdAt}` feed index (§7.2) is the one that must stay healthy — this is the collection the public feed endpoint streams from, per store, continuously. | Sharding on `storeId` here too, for the same scatter-gather-avoidance reason as `products`. |
| **Tenant isolation enforcement (§8)** | Manageable to audit by hand — a small number of query call sites. | Requires the mandatory data-access-layer discipline from §8 to already be in place and enforced by code review/lint rules, not tribal knowledge — at this scale, "someone remembered to filter by storeId" stops being a credible safety story. | Requires it to be enforced by **automated testing** (§8's multi-tenant seed-and-assert pattern) running in CI on every change, not just code review — this is the point where a single missed `storeId` filter in one query has blast radius across thousands of tenants' data instead of a handful. |
| **Sync cron scalability** | The current app's own sync cron already loops stores **sequentially** in one function call (documented as a real, current limitation in the app's `ARCHITECTURE.md` §10) — this is a pre-existing bottleneck, not something the database migration changes either way. | This limitation becomes a hard blocker well before 1,000 stores regardless of database choice — it needs parallelizing (e.g., one queued sync job per store instead of one function looping all of them) as a prerequisite for this tier, independent of the MongoDB decision. | Same as 1,000 — flagged here only because "is it scalable" cannot be answered honestly about the database layer alone while this specific, already-documented bottleneck exists one layer up in the sync architecture. |
| **Atlas operational tier** | M10/M20-class cluster, single region, no sharding needed. | M30–M50-class, still likely unsharded if indexes are healthy; start monitoring index-to-RAM ratio. | Sharded cluster, `storeId`-based shard key on the three big collections (`products`, `generationJobs`, `generatedCreatives`), dedicated read replicas for the public feed endpoint's read traffic (which is Meta's crawler, hitting every active store's feed on its own schedule — a workload pattern worth isolating from interactive dashboard traffic at this tier). |

---

## 16. Risks / trade-offs and recommended approach

### What this migration would genuinely improve
- **Fewer round trips on every hot read path** (§2, §4.2.1) — product
  detail, product list, and the feed generator all currently pay 2–3 joins
  per product; embedding collapses that to one document read.
- **The sync's stale-variant/image reconciliation logic disappears
  entirely** (§10.4) — "replace the array" is atomic and complete by
  construction, removing an entire class of chunked-diff-delete code
  (including the exact row-cap pagination bug class this project already
  had to find and fix once in the current Postgres codebase).
- **Natural home for `canvas_data`** — jsonb was already the "we need
  flexible nested structure" escape hatch in Postgres; MongoDB's document
  model is a more native fit for a canvas layer tree than a JSON blob
  bolted onto a relational table.

### What this migration would genuinely cost or risk
- **Tenant isolation loses its database-enforced backstop** (§8) — this is
  the largest, least automatically-mitigated risk in the whole proposal, and
  the one item on this list that isn't primarily a schema-design problem;
  it's an organizational-discipline problem that the schema design can only
  make easier or harder to get right, not solve outright.
- **The `(store_id, shopify_variant_id)` uniqueness guarantee has no direct
  equivalent** (§7.4) — mitigated by upsert-key discipline in the sync, not
  eliminated.
- **`is_sold_out` stops being a database-guaranteed invariant** (§4.2.1) —
  becomes a write-path contract instead, and the entire "In-Stock Only" feed
  feature (a real, recently-shipped, business-visible feature per this
  project's own `ARCHITECTURE.md` §9) is built directly on top of that
  invariant holding. Any bug in the sync's write path that lets this drift
  has an immediate, customer-visible consequence: sold-out items appearing
  in the live Meta feed, or in-stock items wrongly excluded from it.
- **The migration touches all three independently-deployed systems at
  once** (§14.3) — this project's own architecture doc is explicit that its
  worst historical incidents came from exactly this kind of
  multi-system-deploy mismatch (a stale worker silently under-generating for
  weeks). A database migration is categorically the highest-blast-radius
  kind of change this codebase can make, because unlike an application-logic
  bug fix, it cannot be partially rolled back per-route without the
  dual-write/shadow-read phasing in §14.1.
- **Full-text substring search behavior changes** (§7.5) — a real,
  user-visible product-search behavior difference, not just an internal
  implementation detail.

### Recommended approach

**Proceed only if there is a concrete, current pain point that MongoDB
specifically solves better than tuning the existing Postgres schema would.**
Nothing in this analysis surfaced a load, latency, or feature limitation in
the *current* Postgres schema that isn't addressable with less risk by:
adding the compound indexes in `performance-indexes.sql`'s own pattern for
any newly-slow query, parallelizing the sync cron (§15, independent of
database choice), and/or introducing table partitioning on `generation_jobs`/
`generated_creatives` by `store_id` range if and when a single Postgres
instance's write throughput genuinely becomes the bottleneck — all
lower-risk, incremental changes that don't require touching all three
deployed systems simultaneously or giving up RLS's database-enforced tenant
isolation.

**If the decision to migrate is made anyway** (e.g., for reasons outside
this document's scope — team expertise, a broader platform consolidation,
a specific MongoDB Atlas feature like its native full-text search or
Atlas Search facets that Postgres genuinely lacks) — the design in §3
through §13 above, executed via the phased dual-write/shadow-read plan in
§14.1, with the tenant-isolation testing discipline in §8 treated as a
release-blocking requirement rather than a nice-to-have, is the recommended
shape for it.
