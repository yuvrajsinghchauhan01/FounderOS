/**
 * Shopify Pull Worker
 *
 * BullMQ Worker that processes `shopify-pull` jobs.
 *
 * Each job payload contains a `businessProfileId`. The worker:
 *  1. Calls `pullShopify(businessProfileId)` from the Data Collector service
 *  2. On success: logs the result
 *  3. On final failure (after all retries): marks the integration as degraded
 *     and notifies the Alert Engine (stubbed for now)
 *
 * Retry configuration: 3 attempts, exponential backoff (1s, 2s, 4s)
 * This is set on the queue's defaultJobOptions in src/lib/queues.ts.
 *
 * Requirements: 2.1, 2.5, 2.6, 2.7
 */

import { Worker, Job, UnrecoverableError } from 'bullmq';
import { bullmqConnection } from '../lib/redis';
import { pullShopify, markShopifyDegraded } from '../services/data-collector.service';
import { QUEUE_NAMES } from '../lib/queues';

// ─── Job payload type ─────────────────────────────────────────────────────────

export interface ShopifyPullJobData {
  /** UUID of the Business_Profile to pull Shopify data for */
  businessProfileId: string;
}

// ─── Degraded notification ────────────────────────────────────────────────────

/**
 * Notify the founder via WhatsApp when their Shopify integration fails
 * after all retries, so they can reconnect it from the dashboard.
 */
async function notifyFounderDegraded(businessProfileId: string): Promise<void> {
  try {
    const { query } = await import('../lib/db');
    const { sendMessage } = await import('../services/whatsapp.service');
    const result = await query<{ whatsapp_number: string; founder_name: string }>(
      `SELECT whatsapp_number, founder_name FROM business_profiles WHERE id = $1`,
      [businessProfileId],
    );
    if (!result.rows.length) return;
    const { whatsapp_number, founder_name } = result.rows[0];
    const firstName = founder_name.split(' ')[0];
    await sendMessage(
      whatsapp_number,
      `Hi ${firstName}! ⚠️ FounderOS is having trouble pulling your Shopify data. ` +
      `Please reconnect Shopify from your dashboard: ${process.env.APP_BASE_URL ?? ''}/connect.html`,
    );
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[shopify-pull] Failed to send degraded notification:', err);
  }
}

// ─── Worker processor ─────────────────────────────────────────────────────────

/**
 * Process a single `shopify-pull` job.
 *
 * BullMQ will automatically retry this function up to the configured number
 * of attempts (3) with exponential backoff. On the final failed attempt,
 * BullMQ moves the job to the failed queue and calls the `failed` event.
 */
async function processShopifyPullJob(job: Job<ShopifyPullJobData>): Promise<void> {
  const { businessProfileId } = job.data;

  // eslint-disable-next-line no-console
  console.info(
    `[shopify-pull] Processing job ${job.id} for profile ${businessProfileId} ` +
      `(attempt ${job.attemptsMade + 1})`,
  );

  await pullShopify(businessProfileId);

  // eslint-disable-next-line no-console
  console.info(
    `[shopify-pull] Job ${job.id} completed successfully for profile ${businessProfileId}`,
  );
}

// ─── Worker instance ──────────────────────────────────────────────────────────

/**
 * The BullMQ Worker for the `shopify-pull` queue.
 *
 * Exported so it can be started from `src/index.ts` and gracefully shut down.
 */
export const shopifyPullWorker = new Worker<ShopifyPullJobData>(
  QUEUE_NAMES.SHOPIFY_PULL,
  processShopifyPullJob,
  {
    connection: bullmqConnection,
    // Process one job at a time per worker instance to avoid overwhelming
    // the Shopify API rate limits (40 requests/second per store)
    concurrency: 1,
  },
);

// ─── Worker event handlers ────────────────────────────────────────────────────

shopifyPullWorker.on('completed', (job) => {
  // eslint-disable-next-line no-console
  console.info(`[shopify-pull] Job ${job.id} completed`);
});

/**
 * On final failure (after all retries exhausted):
 *  1. Mark the integration as degraded in the database
 *  2. Notify the Alert Engine (stub)
 *
 * Requirements: 2.7
 */
shopifyPullWorker.on('failed', async (job, err) => {
  if (!job) return;

  const { businessProfileId } = job.data;
  const maxAttempts = job.opts.attempts ?? 3;
  const isFinalFailure = job.attemptsMade >= maxAttempts;

  // eslint-disable-next-line no-console
  console.error(
    `[shopify-pull] Job ${job.id} failed for profile ${businessProfileId} ` +
      `(attempt ${job.attemptsMade}/${maxAttempts}): ${err.message}`,
  );

  if (isFinalFailure) {
    try {
      await markShopifyDegraded(businessProfileId);
      await notifyFounderDegraded(businessProfileId);
      // eslint-disable-next-line no-console
      console.error(
        `[shopify-pull] Integration marked degraded for profile ${businessProfileId}`,
      );
    } catch (degradeErr) {
      // eslint-disable-next-line no-console
      console.error(
        `[shopify-pull] Failed to mark integration as degraded for profile ${businessProfileId}:`,
        degradeErr,
      );
    }
  }
});

shopifyPullWorker.on('error', (err) => {
  // eslint-disable-next-line no-console
  console.error('[shopify-pull] Worker error:', err);
});

export { UnrecoverableError };
