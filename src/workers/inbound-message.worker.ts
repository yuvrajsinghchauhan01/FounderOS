/**
 * Inbound Message Worker
 *
 * Processes jobs from the `inbound-message` BullMQ queue.
 *
 * For each job:
 *  1. Look up the Business_Profile by the sender's WhatsApp number
 *  2. If the profile is not found or is suspended, send a polite "not registered" message
 *  3. Otherwise, call `handleFounderQuery` from the AI Response Engine
 *  4. Send the AI response back via `sendMessage`
 *
 * Requirements: 4.1, 4.2, 4.3
 */

import { Worker, Job } from 'bullmq';
import { bullmqConnection } from '../lib/redis';
import { QUEUE_NAMES, InboundMessageJobData } from '../lib/queues';
import { query } from '../lib/db';
import { handleFounderQuery } from '../services/ai-response-engine.service';
import { sendMessage } from '../services/whatsapp.service';

// ─── Constants ────────────────────────────────────────────────────────────────

/**
 * Message sent when the sender's WhatsApp number is not registered in FounderOS.
 * Requirements: 4.1
 */
const NOT_REGISTERED_MESSAGE =
  "Hi! It looks like your number isn't registered with FounderOS yet. " +
  'To get started, please visit https://founderos.in/register and sign up for your free trial.';

/**
 * Message sent when the sender's account is suspended (e.g. trial expired).
 * Requirements: 4.1
 */
const SUSPENDED_MESSAGE =
  "Hi! Your FounderOS account is currently suspended. " +
  'To reactivate your account, please visit https://founderos.in/subscribe and complete your payment.';

// ─── Worker processor ─────────────────────────────────────────────────────────

/**
 * Process a single inbound-message job.
 *
 * @param job - BullMQ job containing { messageId, senderNumber, text, timestamp }
 */
async function processInboundMessageJob(
  job: Job<InboundMessageJobData>,
): Promise<void> {
  const { senderNumber, text, messageId } = job.data;

  // eslint-disable-next-line no-console
  console.info(
    `[inbound-message] Processing message ${messageId} from ${senderNumber}`,
  );

  // ── Step 1: Look up the Business_Profile by WhatsApp number ───────────────
  const profileResult = await query<{
    id: string;
    is_suspended: boolean;
    is_active: boolean;
  }>(
    `SELECT id, is_suspended, is_active
     FROM business_profiles
     WHERE whatsapp_number = $1
     LIMIT 1`,
    [senderNumber],
  );

  // ── Step 2: Handle unknown or suspended profiles ───────────────────────────
  if (!profileResult.rows || profileResult.rows.length === 0) {
    // eslint-disable-next-line no-console
    console.info(
      `[inbound-message] No profile found for WhatsApp number: ${senderNumber}`,
    );
    await sendMessage(senderNumber, NOT_REGISTERED_MESSAGE);
    return;
  }

  const profile = profileResult.rows[0];

  if (profile.is_suspended) {
    // eslint-disable-next-line no-console
    console.info(
      `[inbound-message] Profile ${profile.id} is suspended — sending suspension notice`,
    );
    await sendMessage(senderNumber, SUSPENDED_MESSAGE);
    return;
  }

  // ── Step 3: Call the AI Response Engine ───────────────────────────────────
  // eslint-disable-next-line no-console
  console.info(
    `[inbound-message] Routing message to AI Response Engine for profile: ${profile.id}`,
  );

  let responseText: string;
  try {
    responseText = await handleFounderQuery(profile.id, text, senderNumber);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      `[inbound-message] handleFounderQuery failed for profile ${profile.id}:`,
      err,
    );
    responseText =
      "I'm having trouble accessing your data right now. Please try again in a few minutes.";
  }

  // ── Step 4: Send the response via WhatsApp ────────────────────────────────
  await sendMessage(senderNumber, responseText);

  // eslint-disable-next-line no-console
  console.info(
    `[inbound-message] Response sent for message ${messageId} to ${senderNumber}`,
  );
}

// ─── Worker instance ──────────────────────────────────────────────────────────

/**
 * BullMQ Worker that processes inbound-message jobs.
 * Exported for use in the main application entry point.
 */
export const inboundMessageWorker = new Worker<InboundMessageJobData>(
  QUEUE_NAMES.INBOUND_MESSAGE,
  processInboundMessageJob,
  {
    connection: bullmqConnection,
    concurrency: 10,
  },
);

inboundMessageWorker.on('failed', (job, err) => {
  // eslint-disable-next-line no-console
  console.error(
    `[inbound-message] Job ${job?.id ?? 'unknown'} failed:`,
    err.message,
  );
});

inboundMessageWorker.on('error', (err) => {
  // eslint-disable-next-line no-console
  console.error('[inbound-message] Worker error:', err);
});
