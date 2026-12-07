/**
 * @module mongodb/client
 *
 * Phase 1 dual-write migration (see MONGODB_SCHEMA_DESIGN.md) — the single
 * connection point every repository module in src/lib/mongodb/*.ts goes
 * through. Postgres remains the source of truth this phase; this module
 * exists so dual-write calls have somewhere to land.
 */

import { MongoClient, Db } from 'mongodb'

let clientPromise: Promise<MongoClient> | null = null

// Keeps a Mongo outage from stalling callers behind the driver's 30s
// default — a serverless function or the OAuth callback would rather fail
// this write quickly than burn its whole time budget waiting on it.
const CONNECT_TIMEOUT_MS = 5000

/** True when MONGODB_URI is configured — callers use this to skip dual-write
 * entirely (rather than calling getMongoDb() and logging its rejection)
 * when Mongo is intentionally not wired up yet. */
export function isMongoConfigured(): boolean {
  return !!process.env.MONGODB_URI
}

/**
 * Lazily creates and connects a singleton MongoClient from MONGODB_URI.
 * Throws immediately if the env var is unset, rather than letting the
 * driver's own connection attempt surface a less obvious failure first.
 * A failed attempt is not cached — the next call retries instead of
 * returning the same rejected promise until the process restarts.
 */
export function getMongoClient(): Promise<MongoClient> {
  if (!clientPromise) {
    const uri = process.env.MONGODB_URI
    if (!uri) {
      return Promise.reject(new Error('MONGODB_URI is not set'))
    }
    clientPromise = new MongoClient(uri, {
      serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS,
      connectTimeoutMS: CONNECT_TIMEOUT_MS,
    })
      .connect()
      .catch(err => {
        clientPromise = null
        throw err
      })
  }
  return clientPromise
}

/** The database named in MONGODB_URI, ready for use by a repository module. */
export async function getMongoDb(): Promise<Db> {
  const client = await getMongoClient()
  return client.db()
}

/**
 * Test-only override for the module-level singleton. Pass a connected
 * MongoClient (e.g. one pointed at mongodb-memory-server) to make every
 * subsequent getMongoDb() call use it; pass null to clear the override and
 * fall back to the lazy MONGODB_URI-based init path.
 */
export function setMongoClientForTests(client: MongoClient | null): void {
  clientPromise = client ? Promise.resolve(client) : null
}
