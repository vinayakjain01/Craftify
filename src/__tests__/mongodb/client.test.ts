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
