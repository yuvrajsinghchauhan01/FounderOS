import Redis from 'ioredis';

if (!process.env.REDIS_URL) {
  throw new Error('REDIS_URL environment variable is required');
}

/**
 * Shared ioredis client for general use (sessions, OTP, rate limits).
 * Reads REDIS_URL from the environment.
 *
 * Used for:
 *  - Conversation session windows (TTL 60 min)
 *  - Alert deduplication keys (TTL 6 h)
 *  - Daily alert rate-limit counters (TTL 24 h)
 *  - Dashboard session tracking (TTL 30 min)
 *  - OTP storage (TTL 10 min)
 */
const redis = new Redis(process.env.REDIS_URL, {
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
  lazyConnect: false,
});

/**
 * Dedicated ioredis connection for BullMQ workers and queues.
 *
 * BullMQ requires `maxRetriesPerRequest: null` on connections used by
 * Workers (blocking commands like BRPOP need unlimited retries).
 * This is a separate connection from the general-purpose `redis` client.
 */
export const bullmqConnection = new Redis(process.env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  lazyConnect: false,
});

bullmqConnection.on('error', (err) => {
  // eslint-disable-next-line no-console
  console.error('BullMQ Redis connection error:', err);
});

redis.on('error', (err) => {
  // eslint-disable-next-line no-console
  console.error('Redis client error:', err);
});

redis.on('connect', () => {
  // eslint-disable-next-line no-console
  console.info('Redis client connected');
});

// ─── Key helpers ─────────────────────────────────────────────────────────────

/** Active conversation session: stores JSON array of messages */
export const sessionKey = (profileId: string, sessionId: string): string =>
  `session:${profileId}:${sessionId}`;

/** Alert deduplication: prevents re-sending the same alert within 6 hours */
export const alertDedupKey = (
  profileId: string,
  alertType: string,
  entityId: string,
): string => `alert:${profileId}:${alertType}:${entityId}`;

/** Daily alert rate-limit counter: max 5 alerts per profile per day */
export const alertCountKey = (profileId: string, date: string): string =>
  `alert_count:${profileId}:${date}`;

/** Dashboard session: tracks last-activity timestamp for 30-min expiry */
export const dashboardSessionKey = (jti: string): string =>
  `dashboard_session:${jti}`;

/** OTP storage: hashed OTP for WhatsApp-based authentication */
export const otpKey = (whatsappNumber: string): string =>
  `otp:${whatsappNumber}`;

// ─── TTL constants (in seconds) ──────────────────────────────────────────────
export const TTL = {
  SESSION: 60 * 60,          // 60 minutes
  ALERT_DEDUP: 6 * 60 * 60,  // 6 hours
  ALERT_COUNT: 24 * 60 * 60, // 24 hours
  DASHBOARD_SESSION: 30 * 60, // 30 minutes
  OTP: 10 * 60,              // 10 minutes
} as const;

/**
 * Gracefully close all Redis connections.
 * Call during application shutdown.
 */
export async function closeRedis(): Promise<void> {
  await Promise.all([redis.quit(), bullmqConnection.quit()]);
}

export default redis;
