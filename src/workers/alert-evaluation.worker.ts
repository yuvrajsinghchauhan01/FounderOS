/**
 * Alert Evaluation Worker
 *
 * Processes jobs from the `alert-evaluation` BullMQ queue.
 *
 * For each job, calls `evaluateAndDispatch` from the Alert Engine service,
 * which evaluates all alert conditions for the given Business_Profile and
 * dispatches WhatsApp notifications for any triggered conditions (subject to
 * rate limiting and deduplication).
 *
 * Requirements: 2.1–2.4, 6.1–6.7
 */

import { Worker, Job } from 'bullmq';
import { bullmqConnection } from '../lib/redis';
import { QUEUE_NAMES, AlertEvaluationJobData } from '../lib/queues';
import { evaluateAndDispatch } from '../services/alert-engine.service';

// ─── Worker processor ─────────────────────────────────────────────────────────

/**
 * Process a single alert-evaluation job.
 *
 * @param job - BullMQ job containing { businessProfileId }
 */
async function processAlertEvaluationJob(
  job: Job<AlertEvaluationJobData>,
): Promise<void> {
  const { businessProfileId } = job.data;

  // eslint-disable-next-line no-console
  console.info(`[alert-evaluation] Evaluating alerts for profile: ${businessProfileId}`);

  await evaluateAndDispatch(businessProfileId);

  // eslint-disable-next-line no-console
  console.info(
    `[alert-evaluation] Alert evaluation complete for profile: ${businessProfileId}`,
  );
}

// ─── Worker instance ──────────────────────────────────────────────────────────

/**
 * BullMQ Worker that processes alert-evaluation jobs.
 * Exported for use in the main application entry point.
 */
export const alertEvaluationWorker = new Worker<AlertEvaluationJobData>(
  QUEUE_NAMES.ALERT_EVALUATION,
  processAlertEvaluationJob,
  {
    connection: bullmqConnection,
    concurrency: 5,
  },
);

alertEvaluationWorker.on('failed', (job, err) => {
  // eslint-disable-next-line no-console
  console.error(
    `[alert-evaluation] Job ${job?.id ?? 'unknown'} failed:`,
    err.message,
  );
});
