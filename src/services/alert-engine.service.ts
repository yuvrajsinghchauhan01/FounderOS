/**
 * Alert Engine Service
 *
 * Evaluates triggered alert conditions and dispatches proactive WhatsApp
 * notifications to founders.
 *
 * Functions:
 *  - evaluateAndDispatch — checks rate limits and dedup, then sends alerts
 *  - formatAlertMessage  — builds a human-readable WhatsApp message for an alert
 *
 * Requirements: 6.1–6.7, 7.5, 7.6
 */

import { query } from '../lib/db';
import redis, { alertDedupKey, alertCountKey, TTL } from '../lib/redis';
import { computeAlertConditions } from './insight-engine.service';
import { sendTemplateMessage } from './whatsapp.service';
import { AlertCondition, AlertType } from '../types/index';

// ─── Constants ────────────────────────────────────────────────────────────────

/** Maximum number of alerts dispatched per Business_Profile per 24-hour period */
const MAX_ALERTS_PER_DAY = 5;

// ─── evaluateAndDispatch ──────────────────────────────────────────────────────

/**
 * Evaluate all alert conditions for a Business_Profile and dispatch WhatsApp
 * notifications for triggered conditions, subject to rate limiting and
 * deduplication.
 *
 * Steps:
 *  1. Look up the business profile to get founder's first name and WhatsApp number
 *  2. Call computeAlertConditions to get triggered conditions
 *  3. Check daily rate-limit counter in Redis — skip all dispatches if count >= 5
 *  4. For each condition:
 *     a. Check deduplication key in Redis — skip if exists
 *     b. Format the alert message
 *     c. Send via WhatsApp template message
 *     d. Increment rate-limit counter (TTL 24h)
 *     e. Set deduplication key (TTL 6h)
 *     f. Insert row into alert_history
 *     g. Stop once daily count reaches 5
 *
 * @param businessProfileId - UUID of the Business_Profile
 *
 * Requirements: 6.1–6.7
 */
export async function evaluateAndDispatch(businessProfileId: string): Promise<void> {
  // ── 1. Look up the business profile ───────────────────────────────────────
  const profileResult = await query<{
    founder_name: string;
    whatsapp_number: string;
    is_suspended: boolean;
  }>(
    `SELECT founder_name, whatsapp_number, is_suspended
     FROM business_profiles
     WHERE id = $1`,
    [businessProfileId],
  );

  if (!profileResult.rows || profileResult.rows.length === 0) {
    // Profile not found — nothing to dispatch
    return;
  }

  const profile = profileResult.rows[0];

  // Skip suspended profiles (Requirement 8.2)
  if (profile.is_suspended) {
    return;
  }

  const founderFirstName = profile.founder_name.split(' ')[0];
  const whatsappNumber = profile.whatsapp_number;

  // ── 2. Compute alert conditions ────────────────────────────────────────────
  const conditions = await computeAlertConditions(businessProfileId);

  if (conditions.length === 0) {
    return;
  }

  // ── 3. Check daily rate-limit counter ─────────────────────────────────────
  const todayStr = new Date().toISOString().slice(0, 10); // 'YYYY-MM-DD'
  const countKey = alertCountKey(businessProfileId, todayStr);

  const currentCountStr = await redis.get(countKey);
  let currentCount = currentCountStr !== null ? parseInt(currentCountStr, 10) : 0;

  if (currentCount >= MAX_ALERTS_PER_DAY) {
    // Daily limit already reached — skip all dispatches
    return;
  }

  // ── 4. Process each condition ──────────────────────────────────────────────
  for (const condition of conditions) {
    // Stop once daily limit is reached
    if (currentCount >= MAX_ALERTS_PER_DAY) {
      break;
    }

    // a. Check deduplication key
    const dedupKey = alertDedupKey(businessProfileId, condition.type, condition.entityId);
    const dedupExists = await redis.exists(dedupKey);

    if (dedupExists) {
      // Already sent this alert within the dedup window — skip
      continue;
    }

    // b. Format the alert message
    const message = formatAlertMessage(founderFirstName, condition);

    // c. Send via WhatsApp template message
    await sendTemplateMessage(whatsappNumber, 'alert_notification', [message]);

    // d. Increment rate-limit counter with TTL 24h
    await redis.incr(countKey);
    await redis.expire(countKey, TTL.ALERT_COUNT);
    currentCount++;

    // e. Set deduplication key with TTL 6h
    await redis.set(dedupKey, String(Date.now()), 'EX', TTL.ALERT_DEDUP);

    // f. Insert row into alert_history
    await query(
      `INSERT INTO alert_history
         (business_profile_id, alert_type, entity_id, current_value, reference_value, sent_at)
       VALUES ($1, $2, $3, $4, $5, NOW())`,
      [
        businessProfileId,
        condition.type,
        condition.entityId,
        condition.currentValue,
        condition.referenceValue,
      ],
    );
  }
}

// ─── formatAlertMessage ───────────────────────────────────────────────────────

/**
 * Format a human-readable WhatsApp alert message for a triggered condition.
 *
 * Message templates (under 150 words, no jargon, founder addressed by first name):
 *  - revenue_decline:  "Hi {name}! 📉 Your revenue dropped to ₹{current} today (down {pct}% from ₹{reference} yesterday). {suggestedAction}"
 *  - roas_decline:     "Hi {name}! 📊 Your ad return (ROAS) dropped to {current:.2f}x (down from {reference:.2f}x 7-day average). {suggestedAction}"
 *  - low_stock:        "Hi {name}! ⚠️ {entityId} has only {current} day(s) of stock left at current sales pace. {suggestedAction}"
 *  - retention_decline:"Hi {name}! 👥 Your repeat customer rate dropped to {current:.1f}% (down from {reference:.1f}% last week). {suggestedAction}"
 *
 * @param founderFirstName - The founder's first name (no last name or internal ID)
 * @param condition        - The triggered AlertCondition
 * @returns Formatted alert message string
 *
 * Requirements: 6.5, 7.5, 7.6
 */
export function formatAlertMessage(
  founderFirstName: string,
  condition: AlertCondition,
): string {
  const { type, entityId, currentValue, referenceValue, suggestedAction } = condition;

  switch (type as AlertType) {
    case 'revenue_decline': {
      const pct = Math.round(((referenceValue - currentValue) / referenceValue) * 100);
      const current = formatCurrency(currentValue);
      const reference = formatCurrency(referenceValue);
      return `Hi ${founderFirstName}! 📉 Your revenue dropped to ₹${current} today (down ${pct}% from ₹${reference} yesterday). ${suggestedAction}`;
    }

    case 'roas_decline': {
      const current = currentValue.toFixed(2);
      const reference = referenceValue.toFixed(2);
      return `Hi ${founderFirstName}! 📊 Your ad return (ROAS) dropped to ${current}x (down from ${reference}x 7-day average). ${suggestedAction}`;
    }

    case 'low_stock': {
      const days = Math.ceil(currentValue);
      return `Hi ${founderFirstName}! ⚠️ ${entityId} has only ${days} day(s) of stock left at current sales pace. ${suggestedAction}`;
    }

    case 'retention_decline': {
      const current = currentValue.toFixed(1);
      const reference = referenceValue.toFixed(1);
      return `Hi ${founderFirstName}! 👥 Your repeat customer rate dropped to ${current}% (down from ${reference}% last week). ${suggestedAction}`;
    }

    default: {
      // Fallback for any future alert types
      return `Hi ${founderFirstName}! Your business metric "${type}" needs attention. Current: ${currentValue}, Reference: ${referenceValue}. ${suggestedAction}`;
    }
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Format a number as a currency string with commas (Indian number format).
 * e.g. 12345.67 → "12,345.67"
 */
function formatCurrency(value: number): string {
  return value.toLocaleString('en-IN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
}
