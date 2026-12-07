import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { getMongoDb, getMongoClient, isMongoConfigured, setMongoClientForTests } from '@/lib/mongodb/client'

describe('getMongoDb', () => {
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

describe('getMongoClient failure recovery', () => {
  afterEach(() => {
    setMongoClientForTests(null)
    delete process.env.MONGODB_URI
  })

  it('retries after a failed connection attempt instead of caching the rejection forever', async () => {
    // Nothing listens on this port — connection is refused immediately.
    process.env.MONGODB_URI = 'mongodb://127.0.0.1:1/doesnotexist'
    await expect(getMongoClient()).rejects.toThrow()

    const mongod = await MongoMemoryServer.create()
    try {
      process.env.MONGODB_URI = mongod.getUri()
      const client = await getMongoClient()
      const result = await client.db().command({ ping: 1 })
      expect(result.ok).toBe(1)
      await client.close()
    } finally {
      await mongod.stop()
    }
  }, 20000)
})

describe('isMongoConfigured', () => {
  afterEach(() => delete process.env.MONGODB_URI)

  it('is false when MONGODB_URI is unset', () => {
    delete process.env.MONGODB_URI
    expect(isMongoConfigured()).toBe(false)
  })

  it('is true when MONGODB_URI is set', () => {
    process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/x'
    expect(isMongoConfigured()).toBe(true)
  })
})
