# MongoDB Dual-Write Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stand up a MongoDB connection, a mandatory tenant-scoped data-access layer, and dual-write (Postgres + MongoDB, Postgres remaining authoritative) for the two riskiest/most foundational collections — `stores` and `products` (with embedded variants/images) — so the hardest structural decision in the full migration (embedding) is validated against real sync traffic before any read path changes.

**Architecture:** Two new repository modules (`src/lib/mongodb/stores.ts`, `src/lib/mongodb/products.ts`) sit behind a single connection module (`src/lib/mongodb/client.ts`). Each repository function requires its tenant key explicitly — no caller may touch a raw collection handle. Existing Postgres write paths (`/api/shopify/callback`, `shopify-sync.ts`) call the matching repository function right after their own Postgres write succeeds; a MongoDB failure is logged and swallowed, never allowed to fail the request. This is Phase 1 of the 5-phase plan in the spec's §14 — dual-write only, all reads still come from Postgres, zero behavior change for users.

**Tech Stack:** `mongodb` (official Node driver), `mongodb-memory-server` (in-memory MongoDB for tests, devDependency), Jest (existing).

**Spec:** [MONGODB_SCHEMA_DESIGN.md](../../../MONGODB_SCHEMA_DESIGN.md) — this plan implements the `stores` (§4.1) and `products` (§4.2) collection designs, the tenant-isolation strategy (§8), and the Phase 1 dual-write step of the migration plan (§14.1).

## Global Constraints

- Every MongoDB collection carries an explicit tenant key, and every repository function that reads a specific store's or user's data takes that key as a required parameter — no function may query a collection without one (spec §8.1–§8.2).
- `storeId`/ownership is always resolved from the authenticated session or an already-trusted Postgres row — never taken as client-supplied input and trusted directly (spec §8.3).
- **Phase 1 only — Postgres remains the single source of truth.** A MongoDB write failure must be caught and logged; it must never throw up and fail the calling Postgres-backed request (install, sync) (spec §14.1).
- **Deviation from spec §11:** every MongoDB document's `_id`, and every cross-collection reference field (e.g. a product's `storeId`), is set to the *exact same UUID string* as the corresponding Postgres row's primary key — not a freshly generated `ObjectId`. Spec §11 recommends native `ObjectId` for the migration's end state, but that assumes Mongo is already the source of truth; during dual-write, reusing the Postgres UUID means both databases can be cross-referenced with zero mapping table. Revisit at the backfill/cutover phase, not before.
- `isSoldOut` on each embedded variant is computed in application code at write time — `inventoryQuantity <= 0 && inventoryPolicy === 'deny'` — mirroring Postgres's `is_sold_out` generated column exactly (spec §4.2.1).
- **Deviation from spec §5:** price/compare-at-price fields are plain `number` in this phase, matching how the rest of this codebase already handles Shopify prices (`parseFloat`, see `shopify-sync.ts`'s `toProductRow`) — not `Decimal128` as the spec's end-state schema recommends. Only revisit once MongoDB is an actual read path.
- No file outside `src/lib/mongodb/*.ts` may import a MongoDB collection handle directly — only the exported repository functions.

## Review Focus

- A store the authenticated user does not own is requested by id — the repository must return `null`, not another user's data. (Most severe: direct tenant-isolation leak.)
- A second store's products must never appear in a query scoped to an unrelated store. (Same severity class, the structurally riskier collection.)
- A variant with `inventoryQuantity: 0` and `inventoryPolicy: 'continue'` must **not** be marked sold out — `continue` ≠ `deny` is an easy inversion bug that would wrongly hide in-stock items from the feed once Mongo becomes a read path.
- Re-syncing the same product a second time must update the existing document, not create a duplicate — confirms the upsert path, not an insert-only path.
- `MONGODB_URI` missing/unset must raise a clear, immediate error on first use, not a silent hang or an unrelated downstream failure three calls later.

---

### Task 1: MongoDB connection module

**Files:**
- Create: `src/lib/mongodb/client.ts`
- Modify: `package.json` (add `mongodb` dependency, `mongodb-memory-server` devDependency)
- Modify: `ARCHITECTURE.md` (document `MONGODB_URI` env var and the dual-write phase)
- Test: `src/__tests__/mongodb/client.test.ts`

**Interfaces:**
- Produces: `getMongoDb(): Promise<Db>` — the only way any later task touches MongoDB. `setMongoClientForTests(client: MongoClient | null): void` — test-only override used by every later test file in this plan.

- [ ] **Step 1 (manual, cannot be delegated to a coding agent): provision MongoDB Atlas**
  - Create a free (M0) Atlas cluster at mongodb.com, create a database user, and get its connection string.
  - Add `MONGODB_URI=<connection string>` to `.env.local` (and later to Vercel's and the worker's env vars once this phase is ready to run against production traffic — not required to complete this plan's tasks, which run against an in-memory test server).

- [ ] **Step 2: Add dependencies**

```bash
npm install mongodb
npm install --save-dev mongodb-memory-server
```

- [ ] **Step 3: Write the failing test**

```ts
// src/__tests__/mongodb/client.test.ts
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { getMongoDb, setMongoClientForTests } from '@/lib/mongodb/client'

describe('getMongoDb', () => {
  let mongod: MongoMemoryServer
  let client: MongoClient

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create()
    client = await new MongoClient(mongod.getUri()).connect()
    setMongoClientForTests(client)
  })

  afterAll(async () => {
    await client.close()
    await mongod.stop()
  })

  it('returns a Db that can ping the server', async () => {
    const db = await getMongoDb()
    const result = await db.command({ ping: 1 })
    expect(result.ok).toBe(1)
  })
})

describe('getMongoDb with no client configured', () => {
  beforeAll(() => setMongoClientForTests(null))

  it('throws a clear error when MONGODB_URI is unset', async () => {
    const saved = process.env.MONGODB_URI
    delete process.env.MONGODB_URI
    await expect(getMongoDb()).rejects.toThrow('MONGODB_URI')
    if (saved) process.env.MONGODB_URI = saved
  })
})
```

- [ ] **Step 4: Run test to verify it fails**

Run: `npm test -- client.test.ts`
Expected: FAIL — `Cannot find module '@/lib/mongodb/client'`

- [ ] **Step 5: Implement `src/lib/mongodb/client.ts`**

Export `getMongoClient(): Promise<MongoClient>` (lazily creates and connects a singleton `MongoClient` from `process.env.MONGODB_URI`, throwing an `Error` containing the string `MONGODB_URI` immediately if that env var is unset — do not let the driver's own connection attempt be the first failure), `getMongoDb(): Promise<Db>` (calls `getMongoClient()` then `.db()`, using the database name embedded in the URI), and `setMongoClientForTests(client: MongoClient | null): void` (overrides the module-level singleton promise for test use — `null` clears it back to the lazy-init path).

- [ ] **Step 6: Run test to verify it passes**

Run: `npm test -- client.test.ts`
Expected: PASS (both describe blocks)

- [ ] **Step 7: Append to `ARCHITECTURE.md`'s environment variables section**

Add a `# MongoDB (dual-write migration, see MONGODB_SCHEMA_DESIGN.md)` section with `MONGODB_URI=` and one line noting this is Phase 1 dual-write — Postgres is still authoritative.

- [ ] **Step 8: Commit**

```bash
git add package.json package-lock.json src/lib/mongodb/client.ts src/__tests__/mongodb/client.test.ts ARCHITECTURE.md
git commit -m "feat(mongodb): add connection module for dual-write migration"
```

---

### Task 2: `stores` dual-write repository

**Files:**
- Create: `src/lib/mongodb/stores.ts`
- Modify: `src/app/api/shopify/callback/route.ts` (around the existing `.from('stores').upsert(...)` call, currently lines 253–285)
- Test: `src/__tests__/mongodb/stores.test.ts`

**Interfaces:**
- Consumes: `getMongoDb()`, `setMongoClientForTests()` from Task 1.
- Produces: `upsertStore(input: UpsertStoreInput): Promise<void>`, `findStoreById(storeId: string, requestingUserId: string): Promise<MongoStoreDoc | null>` — `MongoStoreDoc` and `UpsertStoreInput` exported from this file for later tasks/tests to import.

- [ ] **Step 1: Write the failing tests**

```ts
// src/__tests__/mongodb/stores.test.ts
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { setMongoClientForTests } from '@/lib/mongodb/client'
import { upsertStore, findStoreById } from '@/lib/mongodb/stores'

const baseInput = {
  id: 'store-a',
  userId: 'user-a',
  shopDomain: 'store-a.myshopify.com',
  shopName: 'Store A',
  shopEmail: 'a@example.com',
  currency: 'INR',
  needsReauth: false,
  scope: 'read_products',
  accessToken: 'encrypted-token-a',
  tokenExpiresAt: null,
  refreshToken: null,
  refreshTokenExpiresAt: null,
  installedAt: new Date('2026-01-01'),
  feedToken: 'feed-token-a',
}

describe('stores repository', () => {
  let mongod: MongoMemoryServer
  let client: MongoClient

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create()
    client = await new MongoClient(mongod.getUri()).connect()
    setMongoClientForTests(client)
  })

  afterAll(async () => {
    await client.close()
    await mongod.stop()
  })

  it('upserts a store and finds it by id for its owning user', async () => {
    await upsertStore(baseInput)
    const found = await findStoreById('store-a', 'user-a')
    expect(found?.shopDomain).toBe('store-a.myshopify.com')
    expect(found?.feedToken).toBe('feed-token-a')
  })

  it('never returns a store to a user who does not own it', async () => {
    await upsertStore(baseInput)
    expect(await findStoreById('store-a', 'someone-else')).toBeNull()
  })

  it('re-running upsertStore updates the existing document instead of duplicating it', async () => {
    await upsertStore(baseInput)
    await upsertStore({ ...baseInput, shopName: 'Store A Renamed', feedToken: 'should-be-ignored' })
    const found = await findStoreById('store-a', 'user-a')
    expect(found?.shopName).toBe('Store A Renamed')
    // feedToken is only ever set on first insert, matching Postgres's DB-default semantics.
    expect(found?.feedToken).toBe('feed-token-a')
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- stores.test.ts`
Expected: FAIL — `Cannot find module '@/lib/mongodb/stores'`

- [ ] **Step 3: Implement `src/lib/mongodb/stores.ts`**

Export `interface MongoStoreDoc` with fields: `_id: string`, `userId: string`, `shopDomain: string`, `shopName: string`, `shopEmail: string`, `currency: string`, `isActive: boolean`, `needsReauth: boolean`, `feedToken: string`, `installedAt: Date`, `shopify: { accessToken: string; scope: string | null; tokenExpiresAt: Date | null; refreshToken: string | null; refreshTokenExpiresAt: Date | null }`, `createdAt: Date`, `updatedAt: Date`.

Export `interface UpsertStoreInput` matching the test fixture's shape above (`id` instead of `_id`; everything else the same, flattened — not nested under `shopify`).

Export `upsertStore(input)`: get the `stores` collection typed `<MongoStoreDoc>`, `updateOne({ _id: input.id }, { $set: { userId, shopDomain, shopName, shopEmail, currency, isActive: true, needsReauth, installedAt, shopify: { accessToken, scope, tokenExpiresAt, refreshToken, refreshTokenExpiresAt }, updatedAt: now }, $setOnInsert: { _id: input.id, feedToken: input.feedToken, createdAt: now } }, { upsert: true })`.

Export `findStoreById(storeId, requestingUserId)`: `collection.findOne({ _id: storeId, userId: requestingUserId })` — the ownership check is baked into the query itself, not a separate `if` after fetching, so a caller cannot skip it.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- stores.test.ts`
Expected: PASS (all three tests)

- [ ] **Step 5: Wire into the install/callback flow**

In `src/app/api/shopify/callback/route.ts`, immediately after the existing Postgres `stores` upsert succeeds (after the `if (storeError || !store) { ... }` guard, before the "Trigger first product sync" block), add a call to `upsertStore()` built from `store` (the just-returned Postgres row, which includes `feed_token`), `resolvedUserId`, `shopInfo`, and the already-encrypted `accessToken`/`refreshToken` values computed earlier in the handler. Wrap in `try { ... } catch (err) { console.error('[callback] Mongo dual-write failed (non-fatal):', err) }` — this must never affect the response the merchant's browser receives.

- [ ] **Step 6: Typecheck and build**

Run: `npx tsc --noEmit -p .`
Expected: no new errors

- [ ] **Step 7: Commit**

```bash
git add src/lib/mongodb/stores.ts src/__tests__/mongodb/stores.test.ts src/app/api/shopify/callback/route.ts
git commit -m "feat(mongodb): dual-write stores on install/callback"
```

---

### Task 3: `products` dual-write repository (embedded variants + images)

**Files:**
- Create: `src/lib/mongodb/products.ts`
- Modify: `src/lib/shopify-sync.ts` (inside `syncProducts()`, right after the `productIdByShopifyId` map is fully populated — currently the batch-upsert loop at lines 245–259)
- Test: `src/__tests__/mongodb/products.test.ts`

**Interfaces:**
- Consumes: `getMongoDb()`, `setMongoClientForTests()` from Task 1. `ShopifyProduct` type from `@/lib/shopify`.
- Produces: `computeIsSoldOut(inventoryQuantity: number, inventoryPolicy: string): boolean`, `upsertProduct(productId: string, storeId: string, sp: ShopifyProduct): Promise<void>`, `findProductsByStore(storeId: string): Promise<MongoProductDoc[]>`.

- [ ] **Step 1: Write the failing tests**

```ts
// src/__tests__/mongodb/products.test.ts
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { setMongoClientForTests } from '@/lib/mongodb/client'
import { computeIsSoldOut, upsertProduct, findProductsByStore } from '@/lib/mongodb/products'
import type { ShopifyProduct } from '@/lib/shopify'

function fakeProduct(overrides: Partial<ShopifyProduct> = {}): ShopifyProduct {
  return {
    id: 111,
    title: 'Test Product',
    handle: 'test-product',
    vendor: 'Acme',
    product_type: 'Widget',
    tags: 'a, b',
    status: 'active',
    description: 'desc',
    published_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    option_names: ['Size', null, null],
    variants: [{
      id: 222,
      title: 'Default',
      sku: 'SKU-1',
      barcode: null,
      price: '100.00',
      compare_at_price: null,
      inventory_quantity: 0,
      inventory_policy: 'continue',
      option1: 'M',
      option2: null,
      option3: null,
      position: 1,
      weight: null,
      weight_unit: null,
      image_id: null,
    }],
    images: [{
      id: 333,
      src: 'https://example.com/a.jpg',
      alt: null,
      position: 1,
      width: 800,
      height: 800,
      variant_ids: [],
    }],
    ...overrides,
  }
}

describe('computeIsSoldOut', () => {
  it('matches Postgres: quantity <= 0 AND policy = deny', () => {
    expect(computeIsSoldOut(0, 'deny')).toBe(true)
    expect(computeIsSoldOut(-1, 'deny')).toBe(true)
  })

  it('is NOT sold out when policy is continue, even at zero stock', () => {
    expect(computeIsSoldOut(0, 'continue')).toBe(false)
  })

  it('is NOT sold out when quantity is positive', () => {
    expect(computeIsSoldOut(5, 'deny')).toBe(false)
  })
})

describe('products repository', () => {
  let mongod: MongoMemoryServer
  let client: MongoClient

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create()
    client = await new MongoClient(mongod.getUri()).connect()
    setMongoClientForTests(client)
  })

  afterAll(async () => {
    await client.close()
    await mongod.stop()
  })

  it('upserts a product with embedded variants and images', async () => {
    await upsertProduct('product-a', 'store-a', fakeProduct())
    const [found] = await findProductsByStore('store-a')
    expect(found._id).toBe('product-a')
    expect(found.variants).toHaveLength(1)
    expect(found.variants[0].shopifyVariantId).toBe('222')
    expect(found.variants[0].isSoldOut).toBe(false) // policy is 'continue'
    expect(found.images).toHaveLength(1)
    expect(found.images[0].shopifyImageId).toBe('333')
  })

  it('re-syncing the same product updates it in place, not a duplicate', async () => {
    await upsertProduct('product-a', 'store-a', fakeProduct())
    await upsertProduct('product-a', 'store-a', fakeProduct({ title: 'Renamed' }))
    const results = await findProductsByStore('store-a')
    expect(results).toHaveLength(1)
    expect(results[0].title).toBe('Renamed')
  })

  it('never returns another store’s products', async () => {
    await upsertProduct('product-a', 'store-a', fakeProduct())
    await upsertProduct('product-b', 'store-b', fakeProduct({ id: 999 }))
    const results = await findProductsByStore('store-a')
    expect(results.map(p => p._id)).toEqual(['product-a'])
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- products.test.ts`
Expected: FAIL — `Cannot find module '@/lib/mongodb/products'`

- [ ] **Step 3: Implement `src/lib/mongodb/products.ts`**

Export `interface MongoProductVariant` (fields: `_id: ObjectId`, `shopifyVariantId: string`, `title: string | null`, `sku: string | null`, `barcode: string | null`, `price: number`, `compareAtPrice: number | null`, `inventoryQuantity: number`, `inventoryPolicy: string`, `isSoldOut: boolean`, `option1: string | null`, `option2: string | null`, `option3: string | null`, `position: number`, `weight: number | null`, `weightUnit: string | null`) and `interface MongoProductImage` (`_id: ObjectId`, `shopifyImageId: string`, `src: string`, `isPrimary: boolean`, `position: number`, `width: number | null`, `height: number | null`, `variantIds: string[]`).

Export `interface MongoProductDoc` (`_id: string`, `storeId: string`, `shopifyId: string`, `title: string`, `handle: string`, `vendor: string | null`, `productType: string | null`, `tags: string[]`, `description: string | null`, `status: string`, `optionNames: { option1: string | null; option2: string | null; option3: string | null }`, `variants: MongoProductVariant[]`, `images: MongoProductImage[]`, `createdAt: Date`, `updatedAt: Date`).

Export `computeIsSoldOut(inventoryQuantity: number, inventoryPolicy: string): boolean` — `inventoryQuantity <= 0 && inventoryPolicy === 'deny'`.

Implement (not exported) a mapper from `ShopifyProduct` to the embeddable fields: tags split/trimmed exactly like `shopify-sync.ts`'s `toProductRow` (split on `,`, trim, filter empty); `variants` mapped with a freshly generated `new ObjectId()` per element and `isSoldOut` via `computeIsSoldOut`; `images` mapped with a freshly generated `new ObjectId()` per element, `isPrimary: idx === 0`, `position: img.position || idx`.

Export `upsertProduct(productId, storeId, sp)`: `updateOne({ _id: productId }, { $set: { storeId, ...mappedFields, updatedAt: now }, $setOnInsert: { createdAt: now } }, { upsert: true })`.

Export `findProductsByStore(storeId)`: `collection.find({ storeId }).toArray()`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- products.test.ts`
Expected: PASS (all tests, including the three `computeIsSoldOut` cases)

- [ ] **Step 5: Wire into the sync pipeline**

In `src/lib/shopify-sync.ts`'s `syncProducts()`, right after the batch-upsert loop that populates `productIdByShopifyId` (currently ending around line 259), add:

```ts
const shopifyProductsById = new Map(shopifyProducts.map(sp => [sp.id.toString(), sp]))
for (const [shopifyId, productId] of productIdByShopifyId) {
  const sp = shopifyProductsById.get(shopifyId)
  if (!sp) continue
  try {
    await upsertProduct(productId, store.id, sp)
  } catch (err: any) {
    console.error('[sync] Mongo dual-write failed for product', shopifyId, err.message)
  }
}
```

Add the import: `import { upsertProduct } from '@/lib/mongodb/products'`.

- [ ] **Step 6: Typecheck and build**

Run: `npx tsc --noEmit -p .`
Expected: no new errors

- [ ] **Step 7: Commit**

```bash
git add src/lib/mongodb/products.ts src/__tests__/mongodb/products.test.ts src/lib/shopify-sync.ts
git commit -m "feat(mongodb): dual-write products with embedded variants/images"
```

---

### Task 4: Tenant-isolation regression suite

**Files:**
- Create: `src/__tests__/mongodb/tenant-isolation.test.ts`

**Interfaces:**
- Consumes: everything from Tasks 1–3 (`setMongoClientForTests`, `upsertStore`, `findStoreById`, `upsertProduct`, `findProductsByStore`).

This is the spec's §8 item 4 made concrete: a standing regression test that seeds multiple tenants with real data and asserts cross-tenant reads return zero — not just the single-assertion versions already embedded in Tasks 2 and 3, but one file whose explicit job is proving isolation holds across both collections together, so it reads as a release gate on its own rather than an incidental side effect of other tests.

- [ ] **Step 1: Write the test**

```ts
// src/__tests__/mongodb/tenant-isolation.test.ts
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { setMongoClientForTests } from '@/lib/mongodb/client'
import { upsertStore, findStoreById } from '@/lib/mongodb/stores'
import { upsertProduct, findProductsByStore } from '@/lib/mongodb/products'
import type { ShopifyProduct } from '@/lib/shopify'

function fakeProduct(id: number): ShopifyProduct {
  return {
    id, title: 'P', handle: 'p', vendor: null, product_type: null, tags: '',
    status: 'active', description: null, published_at: null,
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    option_names: [null, null, null], variants: [], images: [],
  }
}

describe('cross-tenant isolation (release gate)', () => {
  let mongod: MongoMemoryServer
  let client: MongoClient

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create()
    client = await new MongoClient(mongod.getUri()).connect()
    setMongoClientForTests(client)

    await upsertStore({
      id: 'tenant-a', userId: 'user-a', shopDomain: 'a.myshopify.com', shopName: 'A',
      shopEmail: 'a@x.com', currency: 'INR', needsReauth: false, scope: null,
      accessToken: 'tok-a', tokenExpiresAt: null, refreshToken: null,
      refreshTokenExpiresAt: null, installedAt: new Date(), feedToken: 'feed-a',
    })
    await upsertStore({
      id: 'tenant-b', userId: 'user-b', shopDomain: 'b.myshopify.com', shopName: 'B',
      shopEmail: 'b@x.com', currency: 'INR', needsReauth: false, scope: null,
      accessToken: 'tok-b', tokenExpiresAt: null, refreshToken: null,
      refreshTokenExpiresAt: null, installedAt: new Date(), feedToken: 'feed-b',
    })
    await upsertProduct('product-a', 'tenant-a', fakeProduct(1))
    await upsertProduct('product-b', 'tenant-b', fakeProduct(2))
  })

  afterAll(async () => {
    await client.close()
    await mongod.stop()
  })

  it('a user can never fetch another tenant’s store by id', async () => {
    expect(await findStoreById('tenant-b', 'user-a')).toBeNull()
    expect(await findStoreById('tenant-a', 'user-b')).toBeNull()
  })

  it('a store’s product query never returns another store’s products', async () => {
    const aResults = await findProductsByStore('tenant-a')
    const bResults = await findProductsByStore('tenant-b')
    expect(aResults.map(p => p._id)).toEqual(['product-a'])
    expect(bResults.map(p => p._id)).toEqual(['product-b'])
  })
})
```

- [ ] **Step 2: Run the test**

Run: `npm test -- tenant-isolation.test.ts`
Expected: PASS

- [ ] **Step 3: Run the full test suite to confirm nothing else broke**

Run: `npm test`
Expected: all suites PASS

- [ ] **Step 4: Commit**

```bash
git add src/__tests__/mongodb/tenant-isolation.test.ts
git commit -m "test(mongodb): cross-tenant isolation regression gate"
```
