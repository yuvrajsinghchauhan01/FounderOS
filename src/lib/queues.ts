/**
 * BullMQ queue definitions for FounderOS Pilot.
 *
 * This module exports shared Queue instances backed by the Redis connection.
 * Workers are registered separately in src/workers/.
 *
 * Currently defined queues:
 *  - welcomeMessageQueue  — enqueues outbound welcome WhatsApp messages for
 *                           newly registered founders (Task 3.1 stub; the
 *                           actual WhatsApp Gateway worker is implemented in
 *                           Task 4).
 *  - inboundMessageQueue  — enqueues inbound WhatsApp messages received via
 *                           the webhook for async processing by the AI
 *                           Response Engine (Task 4.1).
 *  - shopifyPullQueue     — enqueues Shopify data-pull jobs for the Data
 *                           Collector (Task 5.1). Retries up to 3 times with
 *                           exponential backoff (1s, 2s, 4s).
 *  - razorpayPullQueue    — enqueues Razorpay data-pull jobs (Task 5.3).
 *  - metaPullQueue        — enqueues Meta Ads data-pull jobs (Task 5.4).
 *  - sheetsPullQueue      — enqueues Google Sheets data-pull jobs (Task 5.5).
 *  - dailyBriefingQueue   — enqueues daily briefing generation jobs for each
 *                           active Business_Profile (Task 11.1).
 *  - alertEvaluationQueue — enqueues alert evaluation jobs triggered after
 *                           each data collection cycle (Task 11.3).
 */

import { Queue } from 'bullmq';
import { bullmqConnection } from './redis';

// ─── Queue names ─────────────────────────────────────────────────────────────

export const QUEUE_NAMES = {
  WELCOME_MESSAGE: 'welcome-message',
  INBOUND_MESSAGE: 'inbound-message',
  SHOPIFY_PULL: 'shopify-pull',
  RAZORPAY_PULL: 'razorpay-pull',
  META_PULL: 'meta-pull',
  SHEETS_PULL: 'sheets-pull',
  DAILY_BRIEFING: 'daily-briefing',
  ALERT_EVALUATION: 'alert-evaluation',
} as const;

// ─── Job payload types ────────────────────────────────────────────────────────

export interface WelcomeMessageJobData {
  businessProfileId: string;
  whatsappNumber: string;
  founderName: string;
}

export interface InboundMessageJobData {
  /** The WhatsApp message ID (e.g. "wamid.xxx") */
  messageId: string;
  /** The sender's phone number in E.164 format */
  senderNumber: string;
  /** The plain-text body of the message */
  text: string;
  /** ISO 8601 timestamp string of when the message was sent */
  timestamp: string;
}

export interface ShopifyPullJobData {
  /** UUID of the Business_Profile to pull Shopify data for */
  businessProfileId: string;
}

export interface RazorpayPullJobData {
  /** UUID of the Business_Profile to pull Razorpay data for */
  businessProfileId: string;
}

export interface MetaPullJobData {
  /** UUID of the Business_Profile to pull Meta Ads data for */
  businessProfileId: string;
}

export interface SheetsPullJobData {
  /** UUID of the Business_Profile to pull Google Sheets data for */
  businessProfileId: string;
}

export interface DailyBriefingJobData {
  /** UUID of the Business_Profile to generate a daily briefing for */
  businessProfileId: string;
}

export interface AlertEvaluationJobData {
  /** UUID of the Business_Profile to evaluate alerts for */
  businessProfileId: string;
}

// ─── Queue instances ──────────────────────────────────────────────────────────

/**
 * Queue for sending welcome WhatsApp messages to newly registered founders.
 * Processed by the WhatsApp Gateway worker (Task 4).
 */
export const welcomeMessageQueue = new Queue<WelcomeMessageJobData>(
  QUEUE_NAMES.WELCOME_MESSAGE,
  {
    connection: bullmqConnection,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 1_000,
      },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 50 },
    },
  },
);

/**
 * Queue for processing inbound WhatsApp messages received via the webhook.
 * Messages are enqueued immediately after the webhook responds HTTP 200,
 * then processed asynchronously by the AI Response Engine worker (Task 4).
 *
 * Requirements: 4.1
 */
export const inboundMessageQueue = new Queue<InboundMessageJobData>(
  QUEUE_NAMES.INBOUND_MESSAGE,
  {
    connection: bullmqConnection,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 1_000,
      },
      removeOnComplete: { count: 500 },
      removeOnFail: { count: 100 },
    },
  },
);

/**
 * Queue for pulling Shopify orders and product inventory for a Business_Profile.
 * Processed by the shopify-pull worker (Task 5.1).
 *
 * Retry strategy: 3 attempts, exponential backoff starting at 1s (1s, 2s, 4s).
 * On final failure, the worker marks the integration as degraded and notifies
 * the Alert Engine.
 *
 * Requirements: 2.1, 2.5, 2.6, 2.7
 */
export const shopifyPullQueue = new Queue<ShopifyPullJobData>(
  QUEUE_NAMES.SHOPIFY_PULL,
  {
    connection: bullmqConnection,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 1_000,
      },
      removeOnComplete: { count: 200 },
      removeOnFail: { count: 100 },
    },
  },
);

/**
 * Queue for pulling Razorpay payment transactions for a Business_Profile.
 * Processed by the razorpay-pull worker (Task 5.3).
 *
 * Retry strategy: 3 attempts, exponential backoff starting at 1s (1s, 2s, 4s).
 * On final failure, the worker marks the integration as degraded and notifies
 * the Alert Engine.
 *
 * Requirements: 2.2, 2.5, 2.6, 2.7
 */
export const razorpayPullQueue = new Queue<RazorpayPullJobData>(
  QUEUE_NAMES.RAZORPAY_PULL,
  {
    connection: bullmqConnection,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 1_000,
      },
      removeOnComplete: { count: 200 },
      removeOnFail: { count: 100 },
    },
  },
);

/**
 * Queue for pulling Meta Ads campaign data for a Business_Profile.
 * Processed by the meta-pull worker (Task 5.4).
 *
 * Retry strategy: 3 attempts, exponential backoff starting at 1s (1s, 2s, 4s).
 * On final failure, the worker marks the integration as degraded and notifies
 * the Alert Engine.
 *
 * Requirements: 2.3, 2.5, 2.6, 2.7
 */
export const metaPullQueue = new Queue<MetaPullJobData>(QUEUE_NAMES.META_PULL, {
  connection: bullmqConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1_000,
    },
    removeOnComplete: { count: 200 },
    removeOnFail: { count: 100 },
  },
});

/**
 * Queue for pulling Google Sheets rows for a Business_Profile.
 * Processed by the sheets-pull worker (Task 5.5).
 *
 * Retry strategy: 3 attempts, exponential backoff starting at 1s (1s, 2s, 4s).
 * On final failure, the worker marks the integration as degraded and notifies
 * the Alert Engine.
 *
 * Requirements: 2.4, 2.5, 2.6, 2.7
 */
export const sheetsPullQueue = new Queue<SheetsPullJobData>(QUEUE_NAMES.SHEETS_PULL, {
  connection: bullmqConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1_000,
    },
    removeOnComplete: { count: 200 },
    removeOnFail: { count: 100 },
  },
});

/**
 * Queue for generating daily briefings for each active Business_Profile.
 * Processed by the daily-briefing worker (Task 11.1).
 *
 * Jobs are enqueued by the daily-briefing cron at 09:00 IST.
 * Retry strategy: 3 attempts, exponential backoff starting at 1s.
 *
 * Requirements: 3.1, 3.8, 8.2
 */
export const dailyBriefingQueue = new Queue<DailyBriefingJobData>(
  QUEUE_NAMES.DAILY_BRIEFING,
  {
    connection: bullmqConnection,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 1_000,
      },
      removeOnComplete: { count: 200 },
      removeOnFail: { count: 100 },
    },
  },
);

/**
 * Queue for evaluating alert conditions after each data collection cycle.
 * Processed by the alert-evaluation worker (Task 11.3).
 *
 * Jobs are enqueued after each data-collection cron run completes.
 * Retry strategy: 3 attempts, exponential backoff starting at 1s.
 *
 * Requirements: 2.1–2.4
 */
export const alertEvaluationQueue = new Queue<AlertEvaluationJobData>(
  QUEUE_NAMES.ALERT_EVALUATION,
  {
    connection: bullmqConnection,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 1_000,
      },
      removeOnComplete: { count: 200 },
      removeOnFail: { count: 100 },
    },
  },
);
