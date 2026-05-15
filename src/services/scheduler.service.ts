/**
 * Scheduler Service
 *
 * Registers repeatable BullMQ jobs for all four data-pull integrations
 * (Shopify, Razorpay, Meta Ads, Google Sheets) for a given Business_Profile,
 * and manages node-cron jobs for time-based scheduled tasks.
 *
 * Cron jobs:
 *  - startDailyBriefingCron      — fires at 09:00 IST (03:30 UTC) daily
 *  - startDataCollectionCron     — fires every 60 minutes
 *  - startSubscriptionCheckCron  — fires at 00:00 IST (18:30 UTC prev day) daily
 *  - startConversationCleanupCron — fires at 02:00 IST (20:30 UTC prev day) nightly
 *  - startAllCronJobs            — starts all four cron jobs
 *
 * Requirements: 2.1, 2.2, 2.3, 2.4, 3.1, 3.8, 4.5, 8.2, 8.3, 8.7
 */

import cron, { ScheduledTask } from 'node-cron';
import {
  shopifyPullQueue,
  razorpayPullQueue,
  metaPullQueue,
  // sheetsPullQueue — disabled until Google Sheets processing is implemented
  dailyBriefingQueue,
  alertEvaluationQueue,
} from '../lib/queues';
import { query, withTransaction } from '../lib/db';
import { sendTemplateMessage } from './whatsapp.service';

// ─── Constants ────────────────────────────────────────────────────────────────

/** Polling interval in milliseconds: 60 minutes */
const POLL_INTERVAL_MS = 60 * 60 * 1000;

/** Payment link sent in subscription expiry notifications */
const PAYMENT_LINK = process.env.PAYMENT_LINK ?? 'https://founderos.in/subscribe';

// ─── schedulePolling ──────────────────────────────────────────────────────────

/**
 * Register repeatable pull jobs for all four integrations for the given
 * Business_Profile.
 *
 * Uses BullMQ's `repeat: { every: POLL_INTERVAL_MS }` option so that each
 * job fires at most once per 60-minute window. The `jobId` is set to a
 * deterministic pattern (`{source}-{businessProfileId}`) so that calling
 * `schedulePolling` multiple times for the same profile is idempotent —
 * BullMQ will update the existing repeatable job rather than creating a
 * duplicate.
 *
 * @param businessProfileId - UUID of the Business_Profile to schedule polling for
 *
 * Requirements: 2.1, 2.2, 2.3, 2.4
 */
export async function schedulePolling(businessProfileId: string): Promise<void> {
  const repeatOptions = {
    every: POLL_INTERVAL_MS,
  };

  // ── Shopify pull ───────────────────────────────────────────────────────────
  await shopifyPullQueue.add(
    'shopify-pull',
    { businessProfileId },
    {
      repeat: repeatOptions,
      jobId: `shopify-${businessProfileId}`,
    },
  );

  // ── Razorpay pull ──────────────────────────────────────────────────────────
  await razorpayPullQueue.add(
    'razorpay-pull',
    { businessProfileId },
    {
      repeat: repeatOptions,
      jobId: `razorpay-${businessProfileId}`,
    },
  );

  // ── Meta Ads pull ──────────────────────────────────────────────────────────
  await metaPullQueue.add(
    'meta-pull',
    { businessProfileId },
    {
      repeat: repeatOptions,
      jobId: `meta_ads-${businessProfileId}`,
    },
  );

  // ── Google Sheets pull — disabled until Sheets processing is implemented ──
  // await sheetsPullQueue.add(
  //   'sheets-pull',
  //   { businessProfileId },
  //   { repeat: repeatOptions, jobId: `google_sheets-${businessProfileId}` },
  // );

  // eslint-disable-next-line no-console
  console.info(
    `[scheduler] Registered 60-minute polling jobs for Shopify, Razorpay, Meta Ads ` +
      `for profile ${businessProfileId}`,
  );
}

// ─── startDailyBriefingCron ───────────────────────────────────────────────────

/**
 * Start the daily briefing cron job.
 *
 * Fires at 09:00 IST (03:30 UTC) every day. Queries all active, non-suspended
 * Business_Profiles and enqueues a `daily-briefing` job for each one.
 *
 * Uses `Asia/Kolkata` timezone so the cron expression is expressed in IST.
 *
 * @returns The scheduled cron task (can be stopped with task.stop())
 *
 * Requirements: 3.1, 3.8, 8.2
 */
export function startDailyBriefingCron(): ScheduledTask {
  // "30 3 * * *" in UTC = 09:00 IST; using timezone option for clarity
  const task = cron.schedule(
    '0 9 * * *',
    async () => {
      // eslint-disable-next-line no-console
      console.info('[scheduler] Running daily-briefing cron');

      try {
        const result = await query<{ id: string }>(
          `SELECT id
           FROM business_profiles
           WHERE is_active = true
             AND is_suspended = false`,
        );

        const profiles = result.rows;
        // eslint-disable-next-line no-console
        console.info(`[scheduler] Enqueuing briefing jobs for ${profiles.length} profiles`);

        for (const profile of profiles) {
          await dailyBriefingQueue.add(
            'daily-briefing',
            { businessProfileId: profile.id },
            { jobId: `daily-briefing-${profile.id}-${new Date().toISOString().slice(0, 10)}` },
          );
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[scheduler] daily-briefing cron error:', err);
      }
    },
    { timezone: 'Asia/Kolkata' },
  );

  return task;
}

// ─── startDataCollectionCron ──────────────────────────────────────────────────

/**
 * Start the data collection cron job.
 *
 * Fires every 60 minutes. For each active, non-suspended Business_Profile,
 * enqueues all four pull jobs (Shopify, Razorpay, Meta Ads, Google Sheets)
 * and then enqueues an `alert-evaluation` job.
 *
 * @returns The scheduled cron task
 *
 * Requirements: 2.1–2.4
 */
export function startDataCollectionCron(): ScheduledTask {
  const task = cron.schedule(
    '0 * * * *',
    async () => {
      // eslint-disable-next-line no-console
      console.info('[scheduler] Running data-collection cron');

      try {
        const result = await query<{ id: string }>(
          `SELECT id
           FROM business_profiles
           WHERE is_active = true
             AND is_suspended = false`,
        );

        const profiles = result.rows;
        // eslint-disable-next-line no-console
        console.info(
          `[scheduler] Enqueuing data-collection jobs for ${profiles.length} profiles`,
        );

        for (const profile of profiles) {
          const { id } = profile;
          const timestamp = Date.now();

          // Enqueue all four pull jobs
          await shopifyPullQueue.add(
            'shopify-pull',
            { businessProfileId: id },
            { jobId: `shopify-cron-${id}-${timestamp}` },
          );
          await razorpayPullQueue.add(
            'razorpay-pull',
            { businessProfileId: id },
            { jobId: `razorpay-cron-${id}-${timestamp}` },
          );
          await metaPullQueue.add(
            'meta-pull',
            { businessProfileId: id },
            { jobId: `meta-cron-${id}-${timestamp}` },
          );
          // Google Sheets pull disabled until processing is implemented
          // await sheetsPullQueue.add(
          //   'sheets-pull',
          //   { businessProfileId: id },
          //   { jobId: `sheets-cron-${id}-${timestamp}` },
          // );

          // Trigger alert evaluation after data collection
          await alertEvaluationQueue.add(
            'alert-evaluation',
            { businessProfileId: id },
            { jobId: `alert-eval-${id}-${timestamp}`, delay: 5 * 60 * 1000 },
          );
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[scheduler] data-collection cron error:', err);
      }
    },
    { timezone: 'Asia/Kolkata' },
  );

  return task;
}

// ─── startSubscriptionCheckCron ───────────────────────────────────────────────

/**
 * Start the subscription check cron job.
 *
 * Fires at 00:00 IST (18:30 UTC previous day) every day.
 *
 * Handles two cases:
 *  1. Trials where `current_period_end <= NOW()` and `status = 'active'` and
 *     `plan_type = 'trial'` — suspend and notify with payment link.
 *  2. Grace-period profiles where `status = 'grace_period'` and
 *     `grace_period_end <= NOW()` — suspend and notify.
 *
 * @returns The scheduled cron task
 *
 * Requirements: 8.2, 8.3, 8.7
 */
export function startSubscriptionCheckCron(): ScheduledTask {
  const task = cron.schedule(
    '0 0 * * *',
    async () => {
      // eslint-disable-next-line no-console
      console.info('[scheduler] Running subscription-check cron');

      try {
        // ── 1. Expired trials ──────────────────────────────────────────────
        const expiredTrialsResult = await query<{
          subscription_id: string;
          business_profile_id: string;
          whatsapp_number: string;
          founder_name: string;
        }>(
          `SELECT s.id AS subscription_id,
                  s.business_profile_id,
                  bp.whatsapp_number,
                  bp.founder_name
           FROM subscriptions s
           JOIN business_profiles bp ON bp.id = s.business_profile_id
           WHERE s.status = 'active'
             AND s.plan_type = 'trial'
             AND s.current_period_end <= NOW()
             AND bp.is_suspended = false`,
        );

        for (const row of expiredTrialsResult.rows) {
          await withTransaction(async (client) => {
            // Suspend the subscription
            await client.query(
              `UPDATE subscriptions
               SET status = 'suspended', updated_at = NOW()
               WHERE id = $1`,
              [row.subscription_id],
            );
            // Suspend the business profile
            await client.query(
              `UPDATE business_profiles
               SET is_suspended = true, updated_at = NOW()
               WHERE id = $1`,
              [row.business_profile_id],
            );
          });

          // Send WhatsApp notification
          const founderFirstName = row.founder_name.split(' ')[0];
          try {
            await sendTemplateMessage(row.whatsapp_number, 'subscription_expired', [
              founderFirstName,
              PAYMENT_LINK,
            ]);
          } catch (err) {
            // eslint-disable-next-line no-console
            console.error(
              `[scheduler] Failed to send subscription_expired notification to ${row.whatsapp_number}:`,
              err,
            );
          }

          // eslint-disable-next-line no-console
          console.info(
            `[scheduler] Suspended expired trial for profile: ${row.business_profile_id}`,
          );
        }

        // ── 2. Grace-period profiles past grace_period_end ─────────────────
        const gracePeriodResult = await query<{
          subscription_id: string;
          business_profile_id: string;
          whatsapp_number: string;
          founder_name: string;
        }>(
          `SELECT s.id AS subscription_id,
                  s.business_profile_id,
                  bp.whatsapp_number,
                  bp.founder_name
           FROM subscriptions s
           JOIN business_profiles bp ON bp.id = s.business_profile_id
           WHERE s.status = 'grace_period'
             AND s.grace_period_end <= NOW()
             AND bp.is_suspended = false`,
        );

        for (const row of gracePeriodResult.rows) {
          await withTransaction(async (client) => {
            // Suspend the subscription
            await client.query(
              `UPDATE subscriptions
               SET status = 'suspended', updated_at = NOW()
               WHERE id = $1`,
              [row.subscription_id],
            );
            // Suspend the business profile
            await client.query(
              `UPDATE business_profiles
               SET is_suspended = true, updated_at = NOW()
               WHERE id = $1`,
              [row.business_profile_id],
            );
          });

          // Send WhatsApp notification
          const founderFirstName = row.founder_name.split(' ')[0];
          try {
            await sendTemplateMessage(row.whatsapp_number, 'subscription_expired', [
              founderFirstName,
              PAYMENT_LINK,
            ]);
          } catch (err) {
            // eslint-disable-next-line no-console
            console.error(
              `[scheduler] Failed to send subscription_expired notification to ${row.whatsapp_number}:`,
              err,
            );
          }

          // eslint-disable-next-line no-console
          console.info(
            `[scheduler] Suspended grace-period profile: ${row.business_profile_id}`,
          );
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[scheduler] subscription-check cron error:', err);
      }
    },
    { timezone: 'Asia/Kolkata' },
  );

  return task;
}

// ─── startConversationCleanupCron ─────────────────────────────────────────────

/**
 * Start the conversation cleanup cron job.
 *
 * Fires nightly at 02:00 IST (20:30 UTC previous day). Deletes all rows in
 * `conversation_messages` older than 30 days across all profiles.
 *
 * @returns The scheduled cron task
 *
 * Requirements: 4.5
 */
export function startConversationCleanupCron(): ScheduledTask {
  const task = cron.schedule(
    '0 2 * * *',
    async () => {
      // eslint-disable-next-line no-console
      console.info('[scheduler] Running conversation-cleanup cron');

      try {
        const result = await query(
          `DELETE FROM conversation_messages
           WHERE created_at < NOW() - INTERVAL '30 days'`,
        );

        // eslint-disable-next-line no-console
        console.info(
          `[scheduler] Deleted ${result.rowCount ?? 0} old conversation messages`,
        );
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[scheduler] conversation-cleanup cron error:', err);
      }
    },
    { timezone: 'Asia/Kolkata' },
  );

  return task;
}

// ─── startAllCronJobs ─────────────────────────────────────────────────────────

/**
 * Start all four cron jobs.
 *
 * Call this once during application startup to activate the full scheduler.
 *
 * @returns An object containing all four scheduled tasks (for lifecycle management)
 */
export function startAllCronJobs(): {
  dailyBriefing: ScheduledTask;
  dataCollection: ScheduledTask;
  subscriptionCheck: ScheduledTask;
  conversationCleanup: ScheduledTask;
} {
  const dailyBriefing = startDailyBriefingCron();
  const dataCollection = startDataCollectionCron();
  const subscriptionCheck = startSubscriptionCheckCron();
  const conversationCleanup = startConversationCleanupCron();

  // eslint-disable-next-line no-console
  console.info('[scheduler] All cron jobs started');

  return { dailyBriefing, dataCollection, subscriptionCheck, conversationCleanup };
}
