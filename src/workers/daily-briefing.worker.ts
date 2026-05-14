/**
 * Daily Briefing Worker
 *
 * Processes jobs from the `daily-briefing` BullMQ queue.
 *
 * For each job:
 *  1. Compute daily metrics via the Insight Engine
 *  2. Generate the briefing text via the AI Response Engine
 *  3. Look up the founder's WhatsApp number
 *  4. Send the briefing via WhatsApp template message
 *
 * Requirements: 3.1, 3.8, 8.2
 */

import { Worker, Job } from 'bullmq';
import { bullmqConnection } from '../lib/redis';
import { QUEUE_NAMES, DailyBriefingJobData } from '../lib/queues';
import { query } from '../lib/db';
import { computeDailyMetrics } from '../services/insight-engine.service';
import { generateDailyBriefing } from '../services/ai-response-engine.service';
import { sendTemplateMessage } from '../services/whatsapp.service';

// ─── Worker processor ─────────────────────────────────────────────────────────

/**
 * Process a single daily-briefing job.
 *
 * @param job - BullMQ job containing { businessProfileId }
 */
async function processDailyBriefingJob(job: Job<DailyBriefingJobData>): Promise<void> {
  const { businessProfileId } = job.data;

  // 1. Look up the founder's WhatsApp number
  const profileResult = await query<{
    whatsapp_number: string;
    is_suspended: boolean;
    is_active: boolean;
  }>(
    `SELECT whatsapp_number, is_suspended, is_active
     FROM business_profiles
     WHERE id = $1`,
    [businessProfileId],
  );

  if (!profileResult.rows || profileResult.rows.length === 0) {
    // eslint-disable-next-line no-console
    console.warn(`[daily-briefing] Profile not found: ${businessProfileId}`);
    return;
  }

  const profile = profileResult.rows[0];

  // Skip suspended or inactive profiles (Requirement 8.2)
  if (profile.is_suspended || !profile.is_active) {
    // eslint-disable-next-line no-console
    console.info(
      `[daily-briefing] Skipping suspended/inactive profile: ${businessProfileId}`,
    );
    return;
  }

  // 2. Compute daily metrics for today
  const today = new Date();
  const metrics = await computeDailyMetrics(businessProfileId, today);

  // 3. Generate the briefing text
  const briefingText = await generateDailyBriefing(businessProfileId, metrics);

  // 4. Send via WhatsApp template message
  await sendTemplateMessage(profile.whatsapp_number, 'daily_briefing', [briefingText]);

  // eslint-disable-next-line no-console
  console.info(`[daily-briefing] Briefing sent for profile: ${businessProfileId}`);
}

// ─── Worker instance ──────────────────────────────────────────────────────────

/**
 * BullMQ Worker that processes daily-briefing jobs.
 * Exported for use in the main application entry point.
 */
export const dailyBriefingWorker = new Worker<DailyBriefingJobData>(
  QUEUE_NAMES.DAILY_BRIEFING,
  processDailyBriefingJob,
  {
    connection: bullmqConnection,
    concurrency: 5,
  },
);

dailyBriefingWorker.on('failed', (job, err) => {
  // eslint-disable-next-line no-console
  console.error(
    `[daily-briefing] Job ${job?.id ?? 'unknown'} failed:`,
    err.message,
  );
});
