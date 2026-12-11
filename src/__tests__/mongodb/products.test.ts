import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { setMongoClientForTests } from '@/lib/mongodb/client'
import { computeIsSoldOut, upsertProduct, upsertProducts, findProductsByStore } from '@/lib/mongodb/products'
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
      inventory_tracked: true,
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
  it('matches Postgres: tracked, quantity <= 0, policy = deny', () => {
    expect(computeIsSoldOut(0, 'deny', true, 'active')).toBe(true)
    expect(computeIsSoldOut(-1, 'deny', true, 'active')).toBe(true)
  })

  it('is NOT sold out when policy is continue, even at zero stock', () => {
    expect(computeIsSoldOut(0, 'continue', true, 'active')).toBe(false)
  })

  it('is NOT sold out when quantity is positive', () => {
    expect(computeIsSoldOut(5, 'deny', true, 'active')).toBe(false)
  })

  it('is NOT sold out when inventory is untracked, regardless of quantity', () => {
    expect(computeIsSoldOut(0, 'deny', false, 'active')).toBe(false)
  })

  it('is sold out when the product status is not active, even with stock', () => {
    expect(computeIsSoldOut(5, 'deny', true, 'draft')).toBe(true)
    expect(computeIsSoldOut(5, 'deny', true, 'archived')).toBe(true)
  })
})

describe('products repository', () => {
  let mongod: MongoMemoryServer
  let client: MongoClient

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create()
    client = await new MongoClient(mongod.getUri()).connect()
    setMongoClientForTests(client)
  }, 30000)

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

describe('upsertProducts (batch)', () => {
  let mongod: MongoMemoryServer
  let client: MongoClient

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create()
    client = await new MongoClient(mongod.getUri()).connect()
    setMongoClientForTests(client)
  }, 30000)

  afterAll(async () => {
    await client.close()
    await mongod.stop()
  })

  it('upserts every item in the batch', async () => {
    await upsertProducts('store-batch', [
      { productId: 'batch-a', sp: fakeProduct({ id: 1001 }) },
      { productId: 'batch-b', sp: fakeProduct({ id: 1002, title: 'Second' }) },
    ])
    const results = await findProductsByStore('store-batch')
    expect(results.map(p => p._id).sort()).toEqual(['batch-a', 'batch-b'])
    expect(results.find(p => p._id === 'batch-b')?.title).toBe('Second')
  })

  it('one failing item never blocks the rest of the batch', async () => {
    const bad: any = { productId: 'batch-bad', sp: null } // forces mapShopifyProduct to throw
    await upsertProducts('store-batch-2', [
      { productId: 'batch-ok', sp: fakeProduct({ id: 1003 }) },
      bad,
    ])
    const results = await findProductsByStore('store-batch-2')
    expect(results.map(p => p._id)).toEqual(['batch-ok'])
  })
})
