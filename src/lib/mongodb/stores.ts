/**
 * @module mongodb/stores
 *
 * Phase 1 dual-write repository for the `stores` collection (see
 * MONGODB_SCHEMA_DESIGN.md). Postgres remains the source of truth this
 * phase — every write here mirrors a Postgres write that already
 * succeeded. Ownership is enforced inside the query itself so a caller
 * cannot accidentally skip the check.
 */

import { getMongoDb } from './client'

export interface MongoStoreDoc {
  _id: string
  userId: string
  shopDomain: string
  shopName: string
  shopEmail: string
  currency: string
  isActive: boolean
  needsReauth: boolean
  feedToken: string
  installedAt: Date
  shopify: {
    accessToken: string
    scope: string | null
    tokenExpiresAt: Date | null
    refreshToken: string | null
    refreshTokenExpiresAt: Date | null
  }
  createdAt: Date
  updatedAt: Date
}

export interface UpsertStoreInput {
  id: string
  userId: string
  shopDomain: string
  shopName: string
  shopEmail: string
  currency: string
  needsReauth: boolean
  scope: string | null
  accessToken: string
  tokenExpiresAt: Date | null
  refreshToken: string | null
  refreshTokenExpiresAt: Date | null
  installedAt: Date
  feedToken: string
}

export async function upsertStore(input: UpsertStoreInput): Promise<void> {
  const db = await getMongoDb()
  const now = new Date()
  await db.collection<MongoStoreDoc>('stores').updateOne(
    { _id: input.id },
    {
      $set: {
        userId: input.userId,
        shopDomain: input.shopDomain,
        shopName: input.shopName,
        shopEmail: input.shopEmail,
        currency: input.currency,
        isActive: true,
        needsReauth: input.needsReauth,
        installedAt: input.installedAt,
        shopify: {
          accessToken: input.accessToken,
          scope: input.scope,
          tokenExpiresAt: input.tokenExpiresAt,
          refreshToken: input.refreshToken,
          refreshTokenExpiresAt: input.refreshTokenExpiresAt,
        },
        updatedAt: now,
      },
      $setOnInsert: {
        _id: input.id,
        feedToken: input.feedToken,
        createdAt: now,
      },
    },
    { upsert: true }
  )
}

export async function findStoreById(
  storeId: string,
  requestingUserId: string
): Promise<MongoStoreDoc | null> {
  const db = await getMongoDb()
  return db
    .collection<MongoStoreDoc>('stores')
    .findOne({ _id: storeId, userId: requestingUserId })
}
