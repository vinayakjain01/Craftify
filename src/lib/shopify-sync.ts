/**
 * @module shopify-sync
 *
 * Full product/variant/image sync from Shopify into Supabase. Fetches every
 * product via the GraphQL Admin client (src/lib/shopify.ts), upserts
 * products/variants/images, reconciles deletions for rows Shopify no longer
 * has, and — when auto-enqueue is on — kicks off creative generation for
 * products that changed and for variants that just came back in stock.
 *
 * RESPONSIBILITIES:
 *   - syncStoreProducts — top-level entry point: loads the store, runs the sync, records a sync_logs row, flags needs_reauth on 401/403
 *
 * DEPENDENCIES: shopify.ts (GraphQL Admin client), generation-queue.ts
 * (enqueueGeneration, findUncoveredInStockVariants — this module auto-enqueues
 * generation for changed/restocked variants), shopify-token.ts (offline token
 * refresh, lazily imported to avoid a require cycle).
 */

import { SupabaseClient } from '@supabase/supabase-js'
import { randomUUID } from 'crypto'
import { chunkArray, withRetry, serializeError } from '@/lib/concurrency'
import { logPerf, measureAsync } from '@/lib/perf'
import { createShopifyClient, ShopifyProduct } from '@/lib/shopify'
import { enqueueGeneration, findUncoveredInStockVariants } from '@/lib/generation-queue'
import { decryptToken, encryptToken } from '@/lib/token-encryption'
import { upsertProducts } from '@/lib/mongodb/products'
import { isMongoConfigured } from '@/lib/mongodb/client'
import { hasPendingOrRunningSync } from '@/lib/sync-logs'
import { refreshStoreStats } from '@/lib/store-stats'
import { refreshHasInStockFlags } from '@/lib/product-stock-flag'

type StoreRow = {
  id: string
  shop_domain: string
  access_token: string
  last_synced_at?: string | null
  token_expires_at?: string | null
  refresh_token?: string | null
}

/** Refresh this many ms before expiry, so a long sync can't outlive its token. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000

/**
 * Return a usable access token for the store, refreshing it first if needed.
 *
 * Expiring offline tokens last only 1 hour, and this runs from the cron sync and
 * the worker where no browser session exists to re-trigger token exchange. The
 * stored refresh token is the only way those paths stay authenticated.
 *
 * Best-effort: if the refresh fails we return the existing token and let the
 * real API call produce the authoritative error, rather than masking a working
 * token behind a refresh hiccup.
 */
async function ensureFreshToken(
  store: StoreRow,
  supabase: SupabaseClient
): Promise<string> {
  // stores.access_token/refresh_token are encrypted at rest (see
  // src/lib/token-encryption.ts) — decrypt once here, the single point every
  // sync/worker call funnels through, rather than at each of the two
  // call sites below.
  const accessToken = decryptToken(store.access_token)
  const refreshToken = decryptToken(store.refresh_token)

  // decryptToken returns null both for "nothing stored" and "failed to
  // decrypt" — only the latter is a real problem here. Sending the raw
  // ciphertext to Shopify as a bearer token (the old behavior) produces a
  // generic 401 that gets misclassified below as an expired/invalid Shopify
  // token, prompting a pointless reconnect that can't actually fix a
  // TOKEN_ENCRYPTION_KEY mismatch between environments.
  if (store.access_token && !accessToken) {
    throw new Error(
      'Stored Shopify credentials failed to decrypt — verify TOKEN_ENCRYPTION_KEY matches between Vercel and the worker process'
    )
  }

  const expiresAt = store.token_expires_at ? Date.parse(store.token_expires_at) : null

  // No expiry recorded means a legacy non-expiring token — nothing to refresh,
  // and the Admin API will reject it with a clear message of its own.
  if (!expiresAt || !refreshToken) return accessToken ?? store.access_token
  if (Date.now() < expiresAt - TOKEN_REFRESH_MARGIN_MS) return accessToken ?? store.access_token

  try {
    const { refreshOfflineToken } = await import('@/lib/shopify-token')
    const refreshed = await refreshOfflineToken(store.shop_domain, refreshToken)

    await supabase
      .from('stores')
      .update({
        access_token: encryptToken(refreshed.access_token),
        token_expires_at: refreshed.expires_in
          ? new Date(Date.now() + refreshed.expires_in * 1000).toISOString()
          : null,
        // Shopify invalidates the old refresh token immediately, so the new one
        // must land in the same write.
        ...(refreshed.refresh_token ? { refresh_token: encryptToken(refreshed.refresh_token) } : {}),
        ...(refreshed.refresh_token_expires_in
          ? {
              refresh_token_expires_at: new Date(
                Date.now() + refreshed.refresh_token_expires_in * 1000
              ).toISOString(),
            }
          : {}),
        needs_reauth: false,
      })
      .eq('id', store.id)

    console.log(`[sync] refreshed access token for ${store.shop_domain}`)
    return refreshed.access_token
  } catch (err: any) {
    console.error(`[sync] token refresh failed for ${store.shop_domain}:`, err?.message)
    return accessToken ?? store.access_token
  }
}

type SyncOptions = {
  storeId: string
  syncType: 'manual' | 'cron'
  autoEnqueueChanged?: boolean
  incremental?: boolean
  supabase: SupabaseClient
  // Set by the worker when it claims a queued sync_logs row (see
  // requestSync/claimPendingSyncs) — reuses that row instead of inserting a
  // fresh 'running' one, so the request-to-completion lifecycle stays one row.
  syncLogId?: string
}

/**
 * Queue a sync instead of running it inline — inserts a 'pending' sync_logs
 * row and returns immediately. The catalog worker's poll loop
 * (claimPendingSyncs) picks it up with no request-lifetime limit, which is
 * what a Vercel route calling syncStoreProducts directly doesn't have: large
 * catalogs routinely outlive Vercel's actual function timeout, silently
 * truncating the sync mid-way (see catalog-worker.ts).
 */
export async function requestSync(
  storeId: string,
  syncType: 'manual' | 'cron',
  supabase: SupabaseClient
) {
  const { data, error } = await supabase
    .from('sync_logs')
    .insert({ store_id: storeId, sync_type: syncType, status: 'pending' })
    .select()
    .single()
  if (error) throw new Error(error.message)
  return data
}

export { hasPendingOrRunningSync } from './sync-logs'

export interface QueueSyncResult {
  store: string
  queued?: true
  skipped?: string
  error?: string
}

/**
 * Queue a full sync for every active store, skipping any store that already
 * has a pending/running sync_logs row. Shared by /api/cron/sync (Vercel's own
 * cron, capped at once daily on Hobby) and the worker's in-process scheduler
 * (src/workers/catalog-worker.ts's SYNC_SCHEDULE_INTERVAL_HOURS loop, which
 * is how this project gets more-than-daily sync without needing a paid Vercel
 * plan) — both must agree on exactly what "due for a sync" means.
 */
export async function queueActiveStoreSyncs(supabase: SupabaseClient): Promise<QueueSyncResult[]> {
  const { data: stores } = await supabase
    .from('stores')
    .select('id, shop_domain')
    .eq('is_active', true)

  if (!stores || stores.length === 0) return []

  const results: QueueSyncResult[] = []
  for (const store of stores as Array<{ id: string; shop_domain: string }>) {
    try {
      if (await hasPendingOrRunningSync(store.id, supabase)) {
        results.push({ store: store.shop_domain, skipped: 'sync already in progress' })
        continue
      }
      await requestSync(store.id, 'cron', supabase)
      results.push({ store: store.shop_domain, queued: true })
    } catch (err: any) {
      results.push({ store: store.shop_domain, error: err.message })
    }
  }
  return results
}

/**
 * Atomically claim up to `limit` pending sync_logs rows (oldest first),
 * flipping each to 'running' one at a time so two worker ticks (or two worker
 * processes) can never both pick up the same row.
 */
export async function claimPendingSyncs(
  supabase: SupabaseClient,
  limit: number
): Promise<Array<{ id: string; store_id: string; sync_type: 'manual' | 'cron' }>> {
  const { data: pending } = await supabase
    .from('sync_logs')
    .select('id, store_id, sync_type')
    .eq('status', 'pending')
    .order('started_at', { ascending: true })
    .limit(limit)

  if (!pending || pending.length === 0) return []

  const claimed: Array<{ id: string; store_id: string; sync_type: 'manual' | 'cron' }> = []
  for (const row of pending as any[]) {
    const { data } = await supabase
      .from('sync_logs')
      .update({ status: 'running' })
      .eq('id', row.id)
      .eq('status', 'pending')
      .select('id, store_id, sync_type')
      .maybeSingle()
    if (data) claimed.push(data as any)
  }
  return claimed
}

type ExistingProduct = {
  id: string
  shopify_id: string
  price: number
  compare_at_price: number | null
  tags: string[] | null
  vendor: string | null
  product_type: string | null
}

const PRODUCT_BATCH_SIZE = 100
const IMAGE_BATCH_SIZE = 100

/**
 * Sync one store's full product/variant/image catalog from Shopify.
 * Records a sync_logs row for the run, updates stores.last_synced_at on
 * success, and flags stores.needs_reauth when the failure looks like an
 * invalid/expired access token (401/403).
 *
 * @param autoEnqueueChanged - when true, auto-enqueues generation for products
 *   that changed this sync and for variants newly back in stock
 * @param incremental - when true, only fetches products updated since the
 *   store's last sync instead of the whole catalog
 * @returns number of products synced
 */
export async function syncStoreProducts({
  storeId,
  syncType,
  autoEnqueueChanged = false,
  incremental = false,
  supabase,
  syncLogId,
}: SyncOptions): Promise<number> {
  const started = Date.now()
  const { data: store, error: storeError } = await supabase
    .from('stores')
    .select('*')
    .eq('id', storeId)
    .single()

  if (storeError || !store) throw new Error('Store not found')
  // Single authoritative guard: a disconnected store (user-initiated or via
  // app/uninstalled) must never be synced again, whether the caller is the
  // cron job, the manual route, the worker queue, or the OAuth callback.
  if (!store.is_active) throw new Error('Store is disconnected')

  const syncLog = syncLogId
    ? { id: syncLogId }
    : (
        await supabase
          .from('sync_logs')
          .insert({ store_id: storeId, sync_type: syncType, status: 'running' })
          .select()
          .single()
      ).data

  try {
    const synced = await syncProducts(store as StoreRow, {
      supabase,
      autoEnqueueChanged,
      incremental,
      syncLogId: syncLog?.id,
    })

    await supabase
      .from('stores')
      .update({ last_synced_at: new Date().toISOString(), needs_reauth: false })
      .eq('id', storeId)

    await supabase
      .from('sync_logs')
      .update({
        status: 'completed',
        products_synced: synced,
        completed_at: new Date().toISOString(),
      })
      .eq('id', syncLog?.id)

    // refreshStoreStats swallows its own errors — never lets a stats-refresh
    // failure fail a sync that otherwise completed successfully.
    await refreshStoreStats(storeId, supabase)

    logPerf('shopify.sync.total', Date.now() - started, {
      storeId,
      syncType,
      products: synced,
    })

    return synced
  } catch (err: any) {
    // A 403/401 means the stored token is invalid/expired (Shopify's
    // non-expiring-token deprecation). Flag the store so the UI prompts a
    // reconnect instead of silently failing every sync.
    const msg = String(err?.message || '')
    const isAuthError = msg.includes('403') || msg.includes('401') ||
      msg.toLowerCase().includes('access token')
    if (isAuthError) {
      await supabase
        .from('stores')
        .update({ needs_reauth: true })
        .eq('id', storeId)
    }

    // err.message alone is often a generic string ("fetch failed" carries no
    // code or reason) — serializeError captures every own property (cause,
    // code, errno, syscall) wherever Node actually put the real reason.
    await supabase
      .from('sync_logs')
      .update({
        status: 'failed',
        error_message: serializeError(err),
        completed_at: new Date().toISOString(),
      })
      .eq('id', syncLog?.id)
    throw err
  }
}

async function syncProducts(
  store: StoreRow,
  {
    supabase,
    autoEnqueueChanged,
    incremental,
    syncLogId,
  }: {
    supabase: SupabaseClient
    autoEnqueueChanged: boolean
    incremental: boolean
    syncLogId?: string
  }
) {
  const accessToken = await ensureFreshToken(store, supabase)
  const shopify = createShopifyClient(store.shop_domain, accessToken)
  const shopifyProducts = await withRetry(() => measureAsync(
    'shopify.products.fetch_all',
    () => shopify.getProducts({
      updatedAtMin: incremental ? store.last_synced_at || undefined : undefined,
    }),
    { storeId: store.id, incremental }
  ), { label: 'shopify.products.fetch_all' })

  console.log('Products fetched:', shopifyProducts.length, 'Store:', store.shop_domain)
  if (shopifyProducts.length === 0) return 0

  // Lets the UI show "X / Y products synced" instead of an opaque spinner —
  // total is known as soon as the Shopify fetch completes, well before the
  // slower write phase below.
  if (syncLogId) {
    // try/catch, not just an `error` check — a transient network blip makes
    // this call reject outright, and an uncaught rejection here would abort
    // the whole sync over a mere progress-bar update. Non-fatal — progress
    // reporting must never break the sync itself — but silent is how the
    // "total_products" column missing in prod would have gone unnoticed
    // indefinitely, hence the warn either way.
    try {
      const { error } = await supabase
        .from('sync_logs')
        .update({ total_products: shopifyProducts.length, products_synced: 0 })
        .eq('id', syncLogId)
      if (error) console.warn('[sync] progress update (total_products) failed:', error.message)
    } catch (err) {
      console.warn('[sync] progress update (total_products) threw:', serializeError(err))
    }
  }

  const existingByShopifyId = await loadExistingProducts(
    supabase,
    store.id,
    shopifyProducts.map(product => product.id.toString())
  )

  const productRows = shopifyProducts.map(sp => toProductRow(store.id, sp))
  const productIdByShopifyId = new Map<string, string>()
  const changedProductIds: string[] = []

  for (const batch of chunkArray(productRows, PRODUCT_BATCH_SIZE)) {
    const { data, error } = await withRetry(() => measureAsync(
      'supabase.products.batch_upsert',
      () => supabase
        .from('products')
        .upsert(batch, { onConflict: 'store_id,shopify_id' })
        .select('id, shopify_id'),
      { rows: batch.length, storeId: store.id }
    ), { label: 'supabase.products.batch_upsert' })
    if (error) throw new Error(error.message)

    for (const product of data || []) {
      productIdByShopifyId.set((product as any).shopify_id, (product as any).id)
    }

    if (syncLogId) {
      try {
        const { error: progressError } = await supabase
          .from('sync_logs')
          .update({ products_synced: productIdByShopifyId.size })
          .eq('id', syncLogId)
        if (progressError) console.warn('[sync] progress update (products_synced) failed:', progressError.message)
      } catch (err) {
        console.warn('[sync] progress update (products_synced) threw:', serializeError(err))
      }
    }
  }

  // Snapshot variant state BEFORE it is overwritten below — this is the only
  // window in which the previous prices/stock are still readable.
  const existingVariantPrints = await loadExistingVariantPrints(
    supabase,
    Array.from(productIdByShopifyId.values())
  )

  for (const row of productRows) {
    const productId = productIdByShopifyId.get(row.shopify_id)
    if (!productId) continue

    const existing = existingByShopifyId.get(row.shopify_id)
    const shopifyProduct = shopifyProducts.find(sp => sp.id.toString() === row.shopify_id)

    // Product-level fields, OR anything about the variant set. Checking only the
    // product row would miss a price change on the second variant, because
    // products.price mirrors variant[0] alone.
    const variantsChanged =
      existingVariantPrints.get(productId) !== variantFingerprint(shopifyProduct)

    if (!existing || productChanged(existing, row) || variantsChanged) {
      changedProductIds.push(productId)
    }
  }

  // Variants before images: image rows carry variant_ids, and a variant that
  // does not exist yet would make that association point at nothing.
  await replaceProductVariants(supabase, store.id, productIdByShopifyId, shopifyProducts)
  await refreshHasInStockFlags(Array.from(productIdByShopifyId.values()), supabase)
  await replaceProductImages(supabase, productIdByShopifyId, shopifyProducts)

  // Phase 1 dual-write (see MONGODB_SCHEMA_DESIGN.md) — Postgres above is
  // authoritative this phase. Runs last, after variants/images are
  // committed, so Mongo only ever mirrors fully-written Postgres state.
  // Skipped entirely (not just non-fatal) when MONGODB_URI isn't
  // configured, so a sync of a large catalog doesn't log one error per
  // product while this phase is deliberately not wired up yet.
  if (isMongoConfigured()) {
    const shopifyProductsById = new Map(shopifyProducts.map(sp => [sp.id.toString(), sp]))
    await upsertProducts(
      store.id,
      Array.from(productIdByShopifyId.entries())
        .map(([shopifyId, productId]) => {
          const sp = shopifyProductsById.get(shopifyId)
          return sp ? { productId, sp } : null
        })
        .filter((item): item is { productId: string; sp: ShopifyProduct } => item !== null)
    )
  }

  if (autoEnqueueChanged && changedProductIds.length > 0) {
    try {
      await enqueueGeneration({ storeId: store.id, productIds: changedProductIds }, supabase)
    } catch (err) {
      console.error('auto-enqueue failed:', err)
    }
  }

  // In-Stock Only: catches restocks that changedProductIds' fingerprint diff
  // misses — a product sold out since before this feature existed (never had
  // a creative, hasn't "changed" since) — as a backstop alongside the
  // change-driven enqueue above.
  if (autoEnqueueChanged) {
    await autoGenerateRestockedVariants(store.id, supabase)
  }

  return productRows.length
}

/** Cap per sync cycle — avoids flooding the queue on a big restock event. */
const RESTOCK_ENQUEUE_LIMIT = 500

/**
 * Find in-stock variants with no generated creative AND no generation job
 * already in flight for them, then queue generation so they reach the feed as
 * soon as possible.
 */
async function autoGenerateRestockedVariants(
  storeId: string,
  supabase: SupabaseClient
): Promise<void> {
  let uncovered: Array<{ id: string; product_id: string }>
  try {
    uncovered = await findUncoveredInStockVariants(storeId, supabase)
  } catch (err: any) {
    console.error('[sync] restock check failed:', err.message)
    return
  }
  if (uncovered.length === 0) return

  // Exclude variants with a job already pending/processing — without this, a
  // restock queued today but not yet drained gets queued AGAIN by tomorrow's
  // sync, since it still has no generated_creatives row until the first job
  // actually completes.
  const { data: inFlight, error: inFlightError } = await supabase
    .from('generation_jobs')
    .select('variant_id')
    .eq('store_id', storeId)
    .in('status', ['pending', 'processing'])
    .not('variant_id', 'is', null)

  if (inFlightError) {
    console.error('[sync] restock check: in-flight job lookup failed:', inFlightError.message)
    return
  }

  const inFlightIds = new Set((inFlight ?? []).map((j: any) => j.variant_id))
  const stillUncovered = uncovered.filter(v => !inFlightIds.has(v.id))
  if (stillUncovered.length === 0) return

  const capped = stillUncovered.slice(0, RESTOCK_ENQUEUE_LIMIT)
  const productIds = [...new Set(capped.map(v => v.product_id))]

  console.log(
    `[sync] ${stillUncovered.length} in-stock variant(s) with no creative — ` +
    `queuing ${capped.length} across ${productIds.length} product(s)` +
    (stillUncovered.length > capped.length
      ? ` (${stillUncovered.length - capped.length} more will be picked up next sync)`
      : '')
  )

  try {
    await enqueueGeneration(
      {
        storeId,
        productIds,
        // batch_id is a uuid column — a "restock-" prefix made every insert
        // here fail with "invalid input syntax for type uuid".
        batchId: randomUUID(),
        imageScope: 'first',   // first pose only on auto-restock
        basePriority: 200,     // lower than user-triggered generates
      },
      supabase
    )
  } catch (err: any) {
    // Non-fatal — sync must not fail because generation is temporarily unavailable.
    console.error('[sync] restock generation enqueue failed:', err.message)
  }
}

async function loadExistingProducts(
  supabase: SupabaseClient,
  storeId: string,
  shopifyIds: string[]
) {
  const existingByShopifyId = new Map<string, ExistingProduct>()

  // A GET request's .in() filter puts every id in the URL's query string —
  // at 1000 ids (this store's shopify_id values run 13-14 digits) that URL
  // crosses undici's internal header-size limit and the request never
  // leaves the client: a hard UND_ERR_HEADERS_OVERFLOW that supabase-js
  // collapses into a bare, causeless "TypeError: fetch failed" with no
  // retry-visible detail. Measured failing around 970 ids (~13.8KB query
  // string); 400 leaves a solid margin regardless of id digit count.
  for (const ids of chunkArray(shopifyIds, 400)) {
    const { data, error } = await withRetry(() => measureAsync(
      'supabase.products.existing_lookup',
      () => supabase
        .from('products')
        .select('id, shopify_id, price, compare_at_price, tags, vendor, product_type')
        .eq('store_id', storeId)
        .in('shopify_id', ids),
      { rows: ids.length, storeId }
    ), { label: 'supabase.products.existing_lookup' })
    if (error) throw new Error(error.message)
    for (const row of data || []) {
      existingByShopifyId.set((row as ExistingProduct).shopify_id, row as ExistingProduct)
    }
  }

  return existingByShopifyId
}

function toProductRow(storeId: string, sp: ShopifyProduct) {
  const primaryVariant = sp.variants[0]
  const price = primaryVariant ? parseFloat(primaryVariant.price) : 0
  const compareAtPrice = primaryVariant?.compare_at_price
    ? parseFloat(primaryVariant.compare_at_price)
    : null
  const tags = sp.tags
    ? sp.tags.split(',').map((tag: string) => tag.trim()).filter(Boolean)
    : []

  return {
    store_id: storeId,
    shopify_id: sp.id.toString(),
    title: sp.title,
    handle: sp.handle,
    vendor: sp.vendor || null,
    product_type: sp.product_type || null,
    tags,
    description: sp.description || null,
    status: sp.status,
    // DEPRECATED variant[0] mirror. The authoritative values now live in
    // product_variants; these columns stay populated only so the pages and
    // rules that still read products.price keep working until they migrate.
    price,
    compare_at_price: compareAtPrice,
    inventory_quantity: primaryVariant?.inventory_quantity || 0,
    // products.sku is deliberately NOT written. A leftover UNIQUE(store_id, sku)
    // constraint from the removed folder-import flow (where filename doubled as
    // the dedup key) makes it fatal here: real catalogs reuse a SKU across
    // products, so syncing 741 products died on
    //   duplicate key value violates unique constraint "products_store_id_sku_key"
    // In v2 the SKU belongs to the variant, which is uniquely keyed on
    // (store_id, shopify_variant_id). Migration 006 drops the stale constraint.
    //
    // Option NAMES (as opposed to option1/2/3's values, already on
    // product_variants) — lets "Generate creatives" filter by e.g. Size: M
    // instead of an unlabelled position. Null for stores synced before
    // migration 008; the generation-queue falls back to checking every
    // position's value in that case.
    option1_name: sp.option_names[0] || null,
    option2_name: sp.option_names[1] || null,
    option3_name: sp.option_names[2] || null,
    updated_at: new Date().toISOString(),
  }
}

function toVariantRows(storeId: string, productId: string, sp: ShopifyProduct) {
  return sp.variants.map(v => ({
    product_id: productId,
    store_id: storeId,
    shopify_variant_id: v.id.toString(),
    title: v.title || null,
    sku: v.sku,
    barcode: v.barcode,
    price: v.price ? parseFloat(v.price) : 0,
    compare_at_price: v.compare_at_price ? parseFloat(v.compare_at_price) : null,
    inventory_quantity: v.inventory_quantity,
    inventory_policy: v.inventory_policy,
    inventory_tracked: v.inventory_tracked,
    // Denormalized from the parent product (sp.status): a generated column
    // can only reference columns on its own row, and is_sold_out (migration
    // 010) needs to know "draft/archived -> always sold out" alongside the
    // per-variant inventory fields. Always written from the same
    // ShopifyProduct as toProductRow's status, so it can't drift.
    status: sp.status,
    option1: v.option1,
    option2: v.option2,
    option3: v.option3,
    position: v.position,
    weight: v.weight,
    weight_unit: v.weight_unit,
    updated_at: new Date().toISOString(),
    // is_sold_out is a generated column — never written here.
  }))
}

/**
 * Upsert every variant, then remove the ones Shopify no longer has.
 *
 * Deletes are scoped to the products in THIS sync batch, so an incremental sync
 * (which only fetches recently-updated products) cannot wipe the variants of
 * products it never looked at.
 */
async function replaceProductVariants(
  supabase: SupabaseClient,
  storeId: string,
  productIdByShopifyId: Map<string, string>,
  shopifyProducts: ShopifyProduct[]
) {
  const variantRows: ReturnType<typeof toVariantRows> = []
  const seenByProductId = new Map<string, string[]>()

  for (const sp of shopifyProducts) {
    const productId = productIdByShopifyId.get(sp.id.toString())
    if (!productId) continue

    const rows = toVariantRows(storeId, productId, sp)
    variantRows.push(...rows)
    seenByProductId.set(productId, rows.map(r => r.shopify_variant_id))
  }

  for (const batch of chunkArray(variantRows, PRODUCT_BATCH_SIZE)) {
    const { error } = await withRetry(() => measureAsync(
      'supabase.product_variants.batch_upsert',
      () => supabase
        .from('product_variants')
        .upsert(batch, { onConflict: 'store_id,shopify_variant_id' }),
      { rows: batch.length, storeId }
    ), { label: 'supabase.product_variants.batch_upsert' })
    if (error) throw new Error(error.message)
  }

  // Reconcile deletions — a variant removed in Shopify must stop appearing in
  // the products list and the feed. Upserting alone would leave it orphaned.
  //
  // Done as one read plus one delete of just the stale ids. The obvious version
  // — a scoped DELETE per product — is O(products) sequential round-trips: on
  // this catalog that was 741 of them, which exhausted the function's time
  // budget before image syncing ever ran, leaving product_images empty and
  // last_synced_at unset. Deleting by id also avoids a `not.in` list carrying
  // ~9.5k variant ids in a URL.
  const productIds = Array.from(seenByProductId.keys())
  const staleIds: string[] = []

  for (const chunk of chunkArray(productIds, 200)) {
    // Paginated within the chunk, not just one call: Supabase caps rows
    // returned per request (project default 1,000) regardless of how the
    // `.in()` list was chunked, and a 200-product chunk can easily carry more
    // variant rows than that on a catalog with 10+ variants/product. An
    // unpaginated read here would silently see only part of "existing" and
    // under-reconcile — some genuinely stale variants just never get deleted.
    for (let from = 0; ; from += 1000) {
      const { data: existing, error } = await withRetry(() => measureAsync(
        'supabase.product_variants.reconcile_lookup',
        () => supabase
          .from('product_variants')
          .select('id, product_id, shopify_variant_id')
          .in('product_id', chunk)
          .order('id', { ascending: true })
          .range(from, from + 1000 - 1),
        { rows: chunk.length, storeId }
      ), { label: 'supabase.product_variants.reconcile_lookup' })
      if (error) throw new Error(error.message)

      for (const row of existing ?? []) {
        const keep = seenByProductId.get((row as any).product_id)
        if (keep && !keep.includes(String((row as any).shopify_variant_id))) {
          staleIds.push((row as any).id)
        }
      }

      if (!existing || existing.length < 1000) break
    }
  }

  for (const chunk of chunkArray(staleIds, 200)) {
    const { error } = await withRetry(
      async () => supabase.from('product_variants').delete().in('id', chunk),
      { label: 'supabase.product_variants.stale_delete' }
    )
    if (error) throw new Error(error.message)
  }

  if (staleIds.length > 0) {
    console.log(`[sync] removed ${staleIds.length} variants no longer in Shopify`)
  }
}

function productChanged(existing: ExistingProduct, next: ReturnType<typeof toProductRow>) {
  return fingerprint(existing) !== fingerprint(next)
}

/**
 * Stable signature of a product's variant set — the fields whose change should
 * force a creative to be regenerated (price, sale price, stock, availability).
 * Sorted by variant id so Shopify's ordering can't produce a false positive.
 */
function variantFingerprint(sp: ShopifyProduct | undefined): string {
  if (!sp) return ''
  return JSON.stringify(
    sp.variants
      .map(v => [
        v.id.toString(),
        Number(v.price ?? 0),
        v.compare_at_price == null ? null : Number(v.compare_at_price),
        v.inventory_quantity,
        v.inventory_policy,
        v.inventory_tracked,
        sp.status,
      ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  )
}

/** Per-product variant fingerprints as currently stored. */
async function loadExistingVariantPrints(
  supabase: SupabaseClient,
  productIds: string[]
): Promise<Map<string, string>> {
  const byProduct = new Map<string, any[]>()

  // product_id here is a Postgres UUID (36 chars) rather than a short
  // numeric Shopify id, so this chunk size must stay well below the one in
  // loadExistingProducts above — 500 UUIDs alone is a larger query string
  // than the 1000-numeric-id case already proven to overflow undici's
  // header-size limit (see that comment for the measured threshold).
  for (const ids of chunkArray(productIds, 200)) {
    // Paginated within the chunk: product_variants returns many rows per
    // product_id, so even 200 products can carry well over Supabase's
    // per-request row cap (default 1,000). An unpaginated read here silently
    // drops some products from the map entirely, and a missing entry
    // compares as "changed" below — not incorrect, but it re-enqueues
    // generation for products that may not have actually changed.
    for (let from = 0; ; from += 1000) {
      const { data, error } = await withRetry(() => measureAsync(
        'supabase.product_variants.existing_lookup',
        () => supabase
          .from('product_variants')
          .select('id, product_id, shopify_variant_id, price, compare_at_price, inventory_quantity, inventory_policy, inventory_tracked, status')
          .in('product_id', ids)
          .order('product_id', { ascending: true })
          .order('id', { ascending: true })
          .range(from, from + 1000 - 1),
        { rows: ids.length }
      ), { label: 'supabase.product_variants.existing_lookup' })
      // A missing table (migration 002 not applied yet) must not break syncing —
      // change detection just falls back to the product-level comparison.
      if (error) {
        console.warn('[sync] variant fingerprint lookup skipped:', error.message)
        return new Map()
      }
      for (const row of data || []) {
        const list = byProduct.get((row as any).product_id) ?? []
        list.push(row)
        byProduct.set((row as any).product_id, list)
      }
      if (!data || data.length < 1000) break
    }
  }

  const prints = new Map<string, string>()
  for (const [productId, rows] of byProduct) {
    prints.set(
      productId,
      JSON.stringify(
        rows
          .map(r => [
            String(r.shopify_variant_id),
            Number(r.price ?? 0),
            r.compare_at_price == null ? null : Number(r.compare_at_price),
            r.inventory_quantity,
            r.inventory_policy,
            r.inventory_tracked,
            r.status,
          ])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
      )
    )
  }
  return prints
}

function fingerprint(value: {
  price: number
  compare_at_price: number | null
  tags: string[] | null
  vendor: string | null
  product_type: string | null
}) {
  return JSON.stringify([
    value.price,
    value.compare_at_price,
    [...(value.tags || [])].sort(),
    value.vendor,
    value.product_type,
  ])
}

async function replaceProductImages(
  supabase: SupabaseClient,
  productIdByShopifyId: Map<string, string>,
  shopifyProducts: ShopifyProduct[]
) {
  const imageRows = []
  const productIdsWithImages: string[] = []

  for (const sp of shopifyProducts) {
    const productId = productIdByShopifyId.get(sp.id.toString())
    if (!productId || !sp.images?.length) continue

    productIdsWithImages.push(productId)
    for (const [idx, img] of sp.images.entries()) {
      imageRows.push({
        product_id: productId,
        shopify_image_id: img.id.toString(),
        src: img.src,
        alt: img.alt || null,
        position: img.position || idx,
        is_primary: idx === 0,
        width: img.width,
        height: img.height,
        // Which variants display this image — drives the per-variant gallery.
        variant_ids: img.variant_ids,
      })
    }
  }

  for (const productIds of chunkArray(productIdsWithImages, IMAGE_BATCH_SIZE)) {
    const { error } = await withRetry(() => measureAsync(
      'supabase.product_images.batch_delete',
      () => supabase.from('product_images').delete().in('product_id', productIds),
      { rows: productIds.length }
    ), { label: 'supabase.product_images.batch_delete' })
    if (error) throw new Error(error.message)
  }

  for (const batch of chunkArray(imageRows, 1000)) {
    const { error } = await withRetry(() => measureAsync(
      'supabase.product_images.batch_insert',
      () => supabase.from('product_images').insert(batch),
      { rows: batch.length }
    ), { label: 'supabase.product_images.batch_insert' })
    if (error) throw new Error(error.message)
  }
}