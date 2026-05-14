/**
 * Subscription Manager Service
 *
 * Implements the subscription lifecycle state machine for FounderOS.
 *
 * States:
 *   trial → active | suspended | grace_period | cancelled
 *
 * Transitions:
 *   - activateSubscription: any → active (payment success)
 *   - startGracePeriod:     active → grace_period (payment failure)
 *   - suspendProfile:       grace_period | trial → suspended (grace period expired / trial expired)
 *   - reactivateProfile:    suspended | grace_period → active (payment confirmed)
 *   - cancelSubscription:   any → cancelled
 *
 * All transitions update the `subscriptions` table with timestamps.
 * suspendProfile / reactivateProfile also update `business_profiles.is_suspended`.
 *
 * Requirements: 8.1–8.7
 */

import { query, withTransaction } from '../lib/db';
import { PoolClient } from 'pg';
import { SubscriptionStatus, SubscriptionPlan } from '../types/index';

// ─── Custom error types ───────────────────────────────────────────────────────

export class SubscriptionNotFoundError extends Error {
  constructor(businessProfileId: string) {
    super(`No subscription found for business profile: ${businessProfileId}`);
    this.name = 'SubscriptionNotFoundError';
  }
}

export class ProfileNotFoundError extends Error {
  constructor(identifier: string) {
    super(`Business profile not found: ${identifier}`);
    this.name = 'ProfileNotFoundError';
  }
}

// ─── Result types ─────────────────────────────────────────────────────────────

export interface SubscriptionUpdateResult {
  businessProfileId: string;
  status: SubscriptionStatus;
  updatedAt: Date;
}

// ─── State machine functions ──────────────────────────────────────────────────

/**
 * Transition a subscription to `active` status.
 *
 * Called when a founder completes a subscription payment.
 * Creates or updates the subscription record with the Razorpay subscription ID,
 * plan type, and amount. Also clears any suspension on the business profile.
 *
 * Requirements: 8.4
 */
export async function activateSubscription(
  businessProfileId: string,
  razorpaySubscriptionId: string,
  planType: SubscriptionPlan,
  amountPaise: number,
): Promise<SubscriptionUpdateResult> {
  return withTransaction(async (client: PoolClient) => {
    // Verify the business profile exists
    const profileCheck = await client.query<{ id: string }>(
      'SELECT id FROM business_profiles WHERE id = $1 LIMIT 1',
      [businessProfileId],
    );

    if (!profileCheck.rowCount || profileCheck.rowCount === 0) {
      throw new ProfileNotFoundError(businessProfileId);
    }

    // Upsert the subscription record
    const result = await client.query<{
      business_profile_id: string;
      status: SubscriptionStatus;
      updated_at: Date;
    }>(
      `INSERT INTO subscriptions
         (business_profile_id, plan_type, status, amount_paise, razorpay_subscription_id,
          current_period_start, current_period_end, grace_period_end, updated_at)
       VALUES ($1, $2, 'active', $3, $4, NOW(), NOW() + INTERVAL '30 days', NULL, NOW())
       ON CONFLICT (business_profile_id)
       DO UPDATE SET
         plan_type = EXCLUDED.plan_type,
         status = 'active',
         amount_paise = EXCLUDED.amount_paise,
         razorpay_subscription_id = EXCLUDED.razorpay_subscription_id,
         current_period_start = NOW(),
         current_period_end = NOW() + INTERVAL '30 days',
         grace_period_end = NULL,
         updated_at = NOW()
       RETURNING business_profile_id, status, updated_at`,
      [businessProfileId, planType, amountPaise, razorpaySubscriptionId],
    );

    // Clear suspension on the business profile
    await client.query(
      `UPDATE business_profiles
       SET is_suspended = FALSE, updated_at = NOW()
       WHERE id = $1`,
      [businessProfileId],
    );

    const row = result.rows[0];
    return {
      businessProfileId: row.business_profile_id,
      status: row.status,
      updatedAt: row.updated_at,
    };
  });
}

/**
 * Transition a subscription to `grace_period` status.
 *
 * Called when a subscription payment fails on the renewal date.
 * Sets `grace_period_end = NOW() + 3 days`.
 *
 * Requirements: 8.7
 */
export async function startGracePeriod(
  businessProfileId: string,
): Promise<SubscriptionUpdateResult> {
  return withTransaction(async (client: PoolClient) => {
    const result = await client.query<{
      business_profile_id: string;
      status: SubscriptionStatus;
      updated_at: Date;
    }>(
      `UPDATE subscriptions
       SET status = 'grace_period',
           grace_period_end = NOW() + INTERVAL '3 days',
           updated_at = NOW()
       WHERE business_profile_id = $1
       RETURNING business_profile_id, status, updated_at`,
      [businessProfileId],
    );

    if (!result.rowCount || result.rowCount === 0) {
      throw new SubscriptionNotFoundError(businessProfileId);
    }

    const row = result.rows[0];
    return {
      businessProfileId: row.business_profile_id,
      status: row.status,
      updatedAt: row.updated_at,
    };
  });
}

/**
 * Suspend a business profile.
 *
 * Called when a trial expires or a grace period ends without payment.
 * Sets subscription status to `suspended` and `business_profiles.is_suspended = true`.
 *
 * Requirements: 8.2, 8.3
 */
export async function suspendProfile(
  businessProfileId: string,
): Promise<SubscriptionUpdateResult> {
  return withTransaction(async (client: PoolClient) => {
    // Update subscription status
    const result = await client.query<{
      business_profile_id: string;
      status: SubscriptionStatus;
      updated_at: Date;
    }>(
      `UPDATE subscriptions
       SET status = 'suspended',
           updated_at = NOW()
       WHERE business_profile_id = $1
       RETURNING business_profile_id, status, updated_at`,
      [businessProfileId],
    );

    if (!result.rowCount || result.rowCount === 0) {
      throw new SubscriptionNotFoundError(businessProfileId);
    }

    // Set is_suspended = true on the business profile
    await client.query(
      `UPDATE business_profiles
       SET is_suspended = TRUE, updated_at = NOW()
       WHERE id = $1`,
      [businessProfileId],
    );

    const row = result.rows[0];
    return {
      businessProfileId: row.business_profile_id,
      status: row.status,
      updatedAt: row.updated_at,
    };
  });
}

/**
 * Reactivate a suspended or grace-period business profile.
 *
 * Called when a payment is confirmed (e.g. via Razorpay webhook).
 * Sets subscription status to `active` and `business_profiles.is_suspended = false`.
 * Must complete within 5 minutes of payment confirmation (Requirement 8.4).
 *
 * Requirements: 8.4
 */
export async function reactivateProfile(
  businessProfileId: string,
): Promise<SubscriptionUpdateResult> {
  return withTransaction(async (client: PoolClient) => {
    // Update subscription status
    const result = await client.query<{
      business_profile_id: string;
      status: SubscriptionStatus;
      updated_at: Date;
    }>(
      `UPDATE subscriptions
       SET status = 'active',
           grace_period_end = NULL,
           current_period_start = NOW(),
           current_period_end = NOW() + INTERVAL '30 days',
           updated_at = NOW()
       WHERE business_profile_id = $1
       RETURNING business_profile_id, status, updated_at`,
      [businessProfileId],
    );

    if (!result.rowCount || result.rowCount === 0) {
      throw new SubscriptionNotFoundError(businessProfileId);
    }

    // Clear suspension on the business profile
    await client.query(
      `UPDATE business_profiles
       SET is_suspended = FALSE, updated_at = NOW()
       WHERE id = $1`,
      [businessProfileId],
    );

    const row = result.rows[0];
    return {
      businessProfileId: row.business_profile_id,
      status: row.status,
      updatedAt: row.updated_at,
    };
  });
}

/**
 * Cancel a subscription.
 *
 * Sets subscription status to `cancelled`.
 *
 * Requirements: 8.6
 */
export async function cancelSubscription(
  businessProfileId: string,
): Promise<SubscriptionUpdateResult> {
  const result = await query<{
    business_profile_id: string;
    status: SubscriptionStatus;
    updated_at: Date;
  }>(
    `UPDATE subscriptions
     SET status = 'cancelled',
         updated_at = NOW()
     WHERE business_profile_id = $1
     RETURNING business_profile_id, status, updated_at`,
    [businessProfileId],
  );

  if (!result.rowCount || result.rowCount === 0) {
    throw new SubscriptionNotFoundError(businessProfileId);
  }

  const row = result.rows[0];
  return {
    businessProfileId: row.business_profile_id,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

/**
 * Look up a business profile ID by Razorpay subscription ID.
 *
 * Used by the webhook handler to map an incoming Razorpay event to a profile.
 *
 * @throws ProfileNotFoundError if no subscription with that Razorpay ID exists
 */
export async function getProfileByRazorpaySubscriptionId(
  razorpaySubscriptionId: string,
): Promise<string> {
  const result = await query<{ business_profile_id: string }>(
    `SELECT business_profile_id
     FROM subscriptions
     WHERE razorpay_subscription_id = $1
     LIMIT 1`,
    [razorpaySubscriptionId],
  );

  if (!result.rowCount || result.rowCount === 0) {
    throw new ProfileNotFoundError(`razorpay_subscription_id=${razorpaySubscriptionId}`);
  }

  return result.rows[0].business_profile_id;
}
