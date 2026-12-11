import dns from 'node:dns'
import { Worker, ConnectionOptions } from 'bullmq'
import { closeRedisConnection, getRedisConnection } from '@/lib/redis'
import { QUEUE_NAMES, closeCatalogQueues } from '@/lib/queues'
import {
  getAdminClient, processGenerationJob, processBatch, createJobContext,
} from '@/lib/generation-queue'
import type { JobContext } from '@/lib/generation-queue'
import { syncStoreProducts, claimPendingSyncs, queueActiveStoreSyncs } from '@/lib/shopify-sync'
import { refreshStoreStats } from '@/lib/store-stats'
import { logPerf } from '@/lib/perf'
import { serializeError } from '@/lib/concurrency'

// On a dual-stack (IPv6-enabled) host, Node's default DNS result order can
// route outbound Shopify calls over IPv6 — an address Shopify's per-app IP
// allowlist doesn't recognize, producing a 403 the retry logic can't fix.
// NODE_OPTIONS=--dns-result-order isn't honored by this runtime, so it must
// be set here in code to reliably force IPv4 egress on every host.
dns.setDefaultResultOrder('ipv4first')

const connection = getRedisConnection()

if (!connection) {
  console.error('REDIS_URL is required to run catalog workers.')
  process.exit(1)
}

// Each generation job decodes several full-resolution images (original,
// transparent cutout, background plate) and holds multi-megapixel canvas
// buffers in memory — concurrency=4 reliably OOM-kills a 1GB worker host.
// Default to 1 and let bigger hosts opt into more via the env var.
const generationConcurrency = parseInt(process.env.WORKER_GENERATION_CONCURRENCY || '2', 10)
const syncConcurrency = parseInt(process.env.WORKER_SYNC_CONCURRENCY || '2', 10)
const DB_POLL_INTERVAL_MS = parseInt(process.env.DB_POLL_INTERVAL_MS || '3000', 10)
// Vercel Hobby's cron is capped at once daily — unset (0) by default so
// behavior doesn't change unless this is explicitly opted into. Set to e.g.
// 8 for 3x/day, 12 for 2x/day. Runs in-process here instead of needing a
// paid Vercel plan or a separate system cron hitting /api/cron/sync.
const SYNC_SCHEDULE_INTERVAL_MS =
  parseFloat(process.env.SYNC_SCHEDULE_INTERVAL_HOURS || '0') * 60 * 60 * 1000

const admin = getAdminClient()

// ─────────────────────────────────────────────────────────────────────────────
// Shared JobContext for the BullMQ generation Worker below.
//
// processBatch() (the DB-poll path) already creates ONE JobContext per batch
// and shares it across every job in that batch — that part was already
// correct. This BullMQ Worker is the OTHER path into the same runJob(), and
// BullMQ invokes its processor once per job with no batch boundary we
// control, so there is no single call site to create a context "per batch"
// the way processBatch does. Without sharing, a burst of jobs from one
// enqueue (e.g. 739 jobs from one Generate click) each created and
// immediately discarded their own JobContext — re-fetching the same store's
// rules and the same templates up to 739 times.
//
// Refreshed on a timer rather than kept for the worker's whole lifetime: a
// worker-lifetime cache would mean a rule or template edited mid-session
// stays stale until the process restarts. Reusing DB_POLL_INTERVAL_MS bounds
// staleness to the same window processBatch's own per-tick cache already has,
// so this isn't a new class of risk — jobs processed within the same few
// seconds share one fetch; jobs further apart get a fresh one.
// ─────────────────────────────────────────────────────────────────────────────
let sharedGenerationContext: JobContext = createJobContext()
let sharedGenerationContextAt = Date.now()

function getSharedGenerationContext(): JobContext {
  if (Date.now() - sharedGenerationContextAt > DB_POLL_INTERVAL_MS) {
    sharedGenerationContext = createJobContext()
    sharedGenerationContextAt = Date.now()
  }
  return sharedGenerationContext
}

// ─────────────────────────────────────────────────────────────────────────────
// On startup: reset any rows stuck in 'processing' state back to 'pending'.
// These are jobs that were claimed by a previous worker process that crashed
// or was restarted before completing. Without this they stay stuck forever.
// ─────────────────────────────────────────────────────────────────────────────
async function resetStuckJobs() {
  // Permanently fail jobs that have exhausted their retries (attempts >= max_attempts)
  // so they never loop forever on OOM-crashing jobs.
  const { data: exhausted } = await admin
    .from('generation_jobs')
    .update({
      status:    'failed',
      locked_at: null,
      error:     'Max attempts reached — permanently failed (likely OOM or repeated crash)',
      updated_at: new Date().toISOString(),
    })
    .eq('status', 'processing')
    .gte('attempts', 3)   // default max_attempts = 3
    .select('id')

  if (exhausted && exhausted.length > 0) {
    console.warn(`[worker:startup] Permanently failed ${exhausted.length} exhausted jobs`)
  }

  // Reset remaining stuck jobs (still have retries left) back to pending
  const { data, error } = await admin
    .from('generation_jobs')
    .update({
      status:    'pending',
      locked_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq('status', 'processing')
    .select('id')

  if (error) {
    console.error('[worker:startup] Failed to reset stuck jobs:', error.message)
  } else {
    const count = data?.length ?? 0
    if (count > 0) {
      console.log(`[worker:startup] Reset ${count} stuck processing jobs back to pending`)
    } else {
      console.log('[worker:startup] No stuck jobs found — clean start')
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// sync_logs has no equivalent of generation_jobs' retry-on-restart — a sync
// that gets SIGKILL'd by the OOM killer mid-run never reaches its own catch
// block, so the row stays at status 'running' forever. The status route reads
// the newest row for a store, so a stuck one makes the Settings UI show an
// endless "Syncing…" for a run that in fact died a while ago. Mark it failed
// on boot instead of leaving it to confuse every future status check.
// ─────────────────────────────────────────────────────────────────────────────
async function resetStuckSyncs() {
  const { data, error } = await admin
    .from('sync_logs')
    .update({
      status: 'failed',
      error_message: 'Worker restarted mid-sync — the previous process crashed or was killed before it could record a result',
      completed_at: new Date().toISOString(),
    })
    .eq('status', 'running')
    .select('id')

  if (error) {
    console.error('[worker:startup] Failed to reset stuck syncs:', error.message)
  } else {
    const count = data?.length ?? 0
    if (count > 0) {
      console.warn(`[worker:startup] Marked ${count} stuck 'running' sync(s) as failed`)
    } else {
      console.log('[worker:startup] No stuck syncs found — clean start')
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// BullMQ workers (Redis path — used when Vercel can reach Valkey)
// ─────────────────────────────────────────────────────────────────────────────
const workers = [
  new Worker(
    QUEUE_NAMES.generation,
    async job => {
      const started = Date.now()
      const jobId = String(job.data.jobId || '')
      if (!jobId) throw new Error('jobId is required')
      console.log(`[worker:generation] BullMQ job received bullId=${job.id} dbJobId=${jobId}`)
      const result = await processGenerationJob(jobId, admin, getSharedGenerationContext())
      const elapsed = Date.now() - started
      console.log(`[worker:generation] BullMQ job done bullId=${job.id} dbJobId=${jobId} completed=${result.completed} failed=${result.failed} ms=${elapsed}`)
      if (result.completed && result.storeId) {
        await refreshStoreStats(result.storeId, admin)
      }
      logPerf('worker.generation.job', elapsed, {
        bullJobId: String(job.id),
        dbJobId: jobId,
        processed: result.processed,
        completed: result.completed,
        failed: result.failed,
      })
      return result
    },
    { connection: connection as unknown as ConnectionOptions, concurrency: generationConcurrency }
  ),
]

for (const worker of workers) {
  worker.on('completed', job => {
    console.log(`[worker] ${worker.name} completed BullMQ job ${job.id}`)
  })
  worker.on('failed', (job, err) => {
    console.error(`[worker] ${worker.name} failed BullMQ job ${job?.id}:`, err.message)
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// DB-poll loop — polls generation_jobs every 3s for pending rows.
// This is the primary execution path because Vercel (AWS) cannot reach
// DigitalOcean Valkey over VPC. Jobs are written to Supabase by Vercel,
// and this loop claims and processes them directly — no Redis push needed.
// ─────────────────────────────────────────────────────────────────────────────
let dbPollRunning = false
let dbPollActive = true

async function dbPollTick() {
  if (!dbPollActive || dbPollRunning) return
  dbPollRunning = true
  try {
    const result = await processBatch(generationConcurrency, generationConcurrency, admin)
    if (result.claimed > 0) {
      console.log(`[worker:db-poll] claimed=${result.claimed} completed=${result.completed} failed=${result.failed}`)
    }
  } catch (err: any) {
    console.error('[worker:db-poll] Error:', err.message)
  } finally {
    dbPollRunning = false
    if (dbPollActive) setTimeout(dbPollTick, DB_POLL_INTERVAL_MS)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Sync poll loop — polls sync_logs every DB_POLL_INTERVAL_MS for 'pending'
// rows (queued by requestSync() from the manual Sync Now route and the cron
// route) and runs each one's full syncStoreProducts() here, with no
// Vercel-function time limit. This is what replaced running the sync inline
// in those routes, which silently truncated large catalogs when Vercel killed
// the request mid-way.
// ─────────────────────────────────────────────────────────────────────────────
let syncPollRunning = false

async function syncPollTick() {
  if (!dbPollActive || syncPollRunning) return
  syncPollRunning = true
  try {
    const claimed = await claimPendingSyncs(admin, syncConcurrency)
    if (claimed.length > 0) {
      console.log(`[worker:sync-poll] claimed ${claimed.length} pending sync(s)`)
    }
    await Promise.allSettled(
      claimed.map(async row => {
        const started = Date.now()
        try {
          const synced = await syncStoreProducts({
            storeId: row.store_id,
            syncType: row.sync_type,
            autoEnqueueChanged: true,
            incremental: false,
            supabase: admin,
            syncLogId: row.id,
          })
          const elapsed = Date.now() - started
          console.log(`[worker:sync-poll] store=${row.store_id} synced=${synced} ms=${elapsed}`)
          logPerf('worker.product_sync.job', elapsed, { storeId: row.store_id, synced })
        } catch (err: any) {
          // err.message alone was a generic string with no further clue —
          // serializeError captures every own property (cause, code, errno,
          // syscall) wherever Node actually attached the real reason.
          console.error(`[worker:sync-poll] store=${row.store_id} failed:`, serializeError(err))
        }
      })
    )
  } catch (err: any) {
    console.error('[worker:sync-poll] Error:', err.message)
  } finally {
    syncPollRunning = false
    if (dbPollActive) setTimeout(syncPollTick, DB_POLL_INTERVAL_MS)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Scheduled sync — queues a full sync for every active store on a fixed
// interval (SYNC_SCHEDULE_INTERVAL_MS), independent of Vercel's cron. Reuses
// queueActiveStoreSyncs() so this agrees exactly with /api/cron/sync about
// what "due for a sync" means and never double-queues a store still mid-run.
// ─────────────────────────────────────────────────────────────────────────────
async function scheduledSyncTick() {
  try {
    const results = await queueActiveStoreSyncs(admin)
    const queued = results.filter(r => r.queued).length
    if (queued > 0) {
      console.log(`[worker:scheduled-sync] queued ${queued}/${results.length} store sync(s)`)
    }
  } catch (err: any) {
    console.error('[worker:scheduled-sync] Error:', err.message)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Shutdown
// ─────────────────────────────────────────────────────────────────────────────
async function shutdown() {
  console.log('[worker] Shutting down…')
  dbPollActive = false
  await Promise.all(workers.map(w => w.close()))
  await closeCatalogQueues()
  await closeRedisConnection()
  console.log('[worker] Shutdown complete')
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

// ─────────────────────────────────────────────────────────────────────────────
// Boot sequence
// ─────────────────────────────────────────────────────────────────────────────
console.log('[worker] catalog workers starting…', {
  generationConcurrency,
  syncConcurrency,
  dbPollIntervalMs: DB_POLL_INTERVAL_MS,
  queues: QUEUE_NAMES,
})

Promise.all([resetStuckJobs(), resetStuckSyncs()]).then(() => {
  console.log(`[worker:db-poll] Starting DB poll loop every ${DB_POLL_INTERVAL_MS}ms`)
  dbPollTick()
  syncPollTick()

  if (SYNC_SCHEDULE_INTERVAL_MS > 0) {
    console.log(`[worker:scheduled-sync] Queuing a sync for every active store every ${SYNC_SCHEDULE_INTERVAL_MS / 3_600_000}h`)
    scheduledSyncTick()
    setInterval(scheduledSyncTick, SYNC_SCHEDULE_INTERVAL_MS)
  }
})