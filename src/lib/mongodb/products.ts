/**
 * @module mongodb/products
 *
 * Phase 1 dual-write repository for the `products` collection (see
 * MONGODB_SCHEMA_DESIGN.md). Variants and images are embedded arrays —
 * the single biggest structural bet in the migration, collapsing what
 * are separate joined tables in Postgres into one document read.
 * Postgres remains the source of truth this phase.
 */

import { ObjectId } from 'mongodb'
import { getMongoDb } from './client'
import type { ShopifyProduct } from '@/lib/shopify'

export interface MongoProductVariant {
  _id: ObjectId
  shopifyVariantId: string
  title: string | null
  sku: string | null
  barcode: string | null
  price: number
  compareAtPrice: number | null
  inventoryQuantity: number
  inventoryPolicy: string
  inventoryTracked: boolean
  isSoldOut: boolean
  option1: string | null
  option2: string | null
  option3: string | null
  position: number
  weight: number | null
  weightUnit: string | null
}

export interface MongoProductImage {
  _id: ObjectId
  shopifyImageId: string
  src: string
  isPrimary: boolean
  position: number
  width: number | null
  height: number | null
  variantIds: string[]
}

export interface MongoProductDoc {
  _id: string
  storeId: string
  shopifyId: string
  title: string
  handle: string
  vendor: string | null
  productType: string | null
  tags: string[]
  description: string | null
  status: string
  optionNames: { option1: string | null; option2: string | null; option3: string | null }
  variants: MongoProductVariant[]
  images: MongoProductImage[]
  createdAt: Date
  updatedAt: Date
}

// Mirrors product_variants.is_sold_out (migration 010): draft/archived
// products are always sold out; an active product's variant is sold out
// only when its inventory is tracked, at zero, and overselling is blocked.
export function computeIsSoldOut(
  inventoryQuantity: number,
  inventoryPolicy: string,
  inventoryTracked: boolean,
  status: string
): boolean {
  return status !== 'active' || (inventoryTracked && inventoryQuantity <= 0 && inventoryPolicy === 'deny')
}

function mapShopifyProduct(sp: ShopifyProduct) {
  const tags = sp.tags
    ? sp.tags.split(',').map((tag: string) => tag.trim()).filter(Boolean)
    : []

  const variants: MongoProductVariant[] = sp.variants.map(v => ({
    _id: new ObjectId(),
    shopifyVariantId: v.id.toString(),
    title: v.title,
    sku: v.sku,
    barcode: v.barcode,
    price: parseFloat(v.price),
    compareAtPrice: v.compare_at_price ? parseFloat(v.compare_at_price) : null,
    inventoryQuantity: v.inventory_quantity,
    inventoryPolicy: v.inventory_policy,
    inventoryTracked: v.inventory_tracked,
    isSoldOut: computeIsSoldOut(v.inventory_quantity, v.inventory_policy, v.inventory_tracked, sp.status),
    option1: v.option1,
    option2: v.option2,
    option3: v.option3,
    position: v.position,
    weight: v.weight,
    weightUnit: v.weight_unit,
  }))

  const images: MongoProductImage[] = (sp.images ?? []).map((img, idx) => ({
    _id: new ObjectId(),
    shopifyImageId: img.id.toString(),
    src: img.src,
    isPrimary: idx === 0,
    position: img.position || idx,
    width: img.width,
    height: img.height,
    variantIds: img.variant_ids,
  }))

  return {
    shopifyId: sp.id.toString(),
    title: sp.title,
    handle: sp.handle,
    vendor: sp.vendor,
    productType: sp.product_type,
    tags,
    description: sp.description,
    status: sp.status,
    optionNames: {
      option1: sp.option_names[0] ?? null,
      option2: sp.option_names[1] ?? null,
      option3: sp.option_names[2] ?? null,
    },
    variants,
    images,
  }
}

export async function upsertProduct(
  productId: string,
  storeId: string,
  sp: ShopifyProduct
): Promise<void> {
  const db = await getMongoDb()
  const now = new Date()
  await db.collection<MongoProductDoc>('products').updateOne(
    { _id: productId },
    {
      $set: {
        storeId,
        ...mapShopifyProduct(sp),
        updatedAt: now,
      },
      $setOnInsert: {
        _id: productId,
        createdAt: now,
      },
    },
    { upsert: true }
  )
}

export async function findProductsByStore(storeId: string): Promise<MongoProductDoc[]> {
  const db = await getMongoDb()
  return db.collection<MongoProductDoc>('products').find({ storeId }).toArray()
}

/**
 * Upserts a whole sync batch concurrently rather than one `await` per
 * product in a loop — a serial loop multiplies any single slow/failed
 * write by the batch size, which can exhaust a sync's time budget during
 * a Mongo outage. One item's failure is logged and never stops the rest.
 */
export async function upsertProducts(
  storeId: string,
  items: Array<{ productId: string; sp: ShopifyProduct }>
): Promise<void> {
  await Promise.allSettled(
    items.map(async ({ productId, sp }) => {
      try {
        await upsertProduct(productId, storeId, sp)
      } catch (err: any) {
        console.error('[mongodb/products] upsertProducts failed for', productId, err?.message)
      }
    })
  )
}
