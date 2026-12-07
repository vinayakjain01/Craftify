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
  }, 30000)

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
