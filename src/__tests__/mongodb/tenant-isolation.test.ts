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
  }, 30000)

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
