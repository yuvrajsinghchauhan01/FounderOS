/**
 * Dashboard router — mounts at /api/dashboard
 *
 * All routes require JWT authentication via the authenticateJWT middleware.
 *
 * Endpoints:
 *  GET  /api/dashboard/integrations                    — integration connection statuses
 *  POST /api/dashboard/integrations/:source/disconnect — disconnect an integration
 *  GET  /api/dashboard/subscription                    — subscription status and dates
 *  GET  /api/dashboard/conversations                   — last 30 days of messages
 *  GET  /api/dashboard/overview                        — 7-day business metrics
 *
 * Requirements: 9.1, 9.2, 9.3, 9.4, 9.5
 */

import { Router, Request, Response } from 'express';
import { authenticateJWT } from '../middleware/auth.middleware';
import { query, withTransaction } from '../lib/db';
import type { IntegrationSource } from '../types';
import { PoolClient } from 'pg';

const router = Router();

// Apply JWT authentication to all dashboard routes
router.use(authenticateJWT);

const VALID_SOURCES: IntegrationSource[] = ['shopify', 'razorpay', 'meta_ads', 'google_sheets'];

/**
 * GET /api/dashboard/integrations
 *
 * Returns connection status for all four integration sources.
 *
 * Response:
 *   200  { integrations: Array<{ source, isConnected, isDegraded, lastPullAt, lastPullStatus }> }
 *
 * Requirements: 9.1
 */
router.get('/integrations', async (req: Request, res: Response): Promise<void> => {
  try {
    const businessProfileId = req.user!.businessProfileId;

    const result = await query<{
      source: string;
      is_connected: boolean;
      is_degraded: boolean;
      last_pull_at: Date | null;
      last_pull_status: string | null;
    }>(
      `SELECT source, is_connected, is_degraded, last_pull_at, last_pull_status
       FROM integrations
       WHERE business_profile_id = $1
       ORDER BY source`,
      [businessProfileId],
    );

    // Build a map of existing integrations
    const existingMap = new Map(result.rows.map((row) => [row.source, row]));

    // Return all four sources, defaulting to not connected if not in DB
    const integrations = VALID_SOURCES.map((source) => {
      const row = existingMap.get(source);
      return {
        source,
        isConnected: row?.is_connected ?? false,
        isDegraded: row?.is_degraded ?? false,
        lastPullAt: row?.last_pull_at ?? null,
        lastPullStatus: row?.last_pull_status ?? null,
      };
    });

    res.status(200).json({ integrations });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Unexpected error in GET /api/dashboard/integrations:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * POST /api/dashboard/integrations/:source/disconnect
 *
 * Revokes the integration token and sets is_connected = false.
 *
 * Params:
 *   source  string  required  — one of: shopify, razorpay, meta_ads, google_sheets
 *
 * Responses:
 *   200  { success: true }     — integration disconnected
 *   400  { error }             — invalid source
 *   404  { error }             — integration not found
 *   500  { error }             — unexpected server error
 *
 * Requirements: 9.2
 */
router.post('/integrations/:source/disconnect', async (req: Request, res: Response): Promise<void> => {
  try {
    const businessProfileId = req.user!.businessProfileId;
    const { source } = req.params;

    // Validate source
    if (!VALID_SOURCES.includes(source as IntegrationSource)) {
      res.status(400).json({
        error: `Invalid source. Must be one of: ${VALID_SOURCES.join(', ')}`,
      });
      return;
    }

    // Check integration exists
    const checkResult = await query<{ id: string }>(
      `SELECT id FROM integrations WHERE business_profile_id = $1 AND source = $2 LIMIT 1`,
      [businessProfileId, source],
    );

    if (checkResult.rowCount === 0 || checkResult.rows.length === 0) {
      res.status(404).json({ error: 'Integration not found' });
      return;
    }

    // Revoke token and disconnect
    await query(
      `UPDATE integrations
       SET is_connected = false,
           encrypted_access_token = NULL,
           encrypted_refresh_token = NULL,
           token_expires_at = NULL,
           updated_at = NOW()
       WHERE business_profile_id = $1 AND source = $2`,
      [businessProfileId, source],
    );

    res.status(200).json({ success: true });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Unexpected error in POST /api/dashboard/integrations/:source/disconnect:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/dashboard/subscription
 *
 * Returns subscription plan type, status, and trial/renewal dates.
 *
 * Response:
 *   200  { subscription: { planType, status, currentPeriodStart, currentPeriodEnd, gracePeriodEnd, trialEndDate } }
 *   404  { error }  — no subscription found
 *   500  { error }  — unexpected server error
 *
 * Requirements: 9.3
 */
router.get('/subscription', async (req: Request, res: Response): Promise<void> => {
  try {
    const businessProfileId = req.user!.businessProfileId;

    const result = await query<{
      plan_type: string;
      status: string;
      current_period_start: Date | null;
      current_period_end: Date | null;
      grace_period_end: Date | null;
    }>(
      `SELECT s.plan_type, s.status, s.current_period_start, s.current_period_end, s.grace_period_end,
              bp.trial_end_date
       FROM subscriptions s
       JOIN business_profiles bp ON bp.id = s.business_profile_id
       WHERE s.business_profile_id = $1
       ORDER BY s.created_at DESC
       LIMIT 1`,
      [businessProfileId],
    );

    if (result.rowCount === 0 || result.rows.length === 0) {
      res.status(404).json({ error: 'No subscription found' });
      return;
    }

    const row = result.rows[0] as typeof result.rows[0] & { trial_end_date: Date | null };

    res.status(200).json({
      subscription: {
        planType: row.plan_type,
        status: row.status,
        currentPeriodStart: row.current_period_start,
        currentPeriodEnd: row.current_period_end,
        gracePeriodEnd: row.grace_period_end,
        trialEndDate: row.trial_end_date,
      },
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Unexpected error in GET /api/dashboard/subscription:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/dashboard/conversations
 *
 * Returns last 30 days of conversation messages in chronological order.
 *
 * Response:
 *   200  { messages: Array<{ id, sessionId, role, content, createdAt }> }
 *   500  { error }  — unexpected server error
 *
 * Requirements: 9.4
 */
router.get('/conversations', async (req: Request, res: Response): Promise<void> => {
  try {
    const businessProfileId = req.user!.businessProfileId;

    const result = await query<{
      id: string;
      session_id: string;
      role: string;
      content: string;
      created_at: Date;
    }>(
      `SELECT id, session_id, role, content, created_at
       FROM conversation_messages
       WHERE business_profile_id = $1
         AND created_at >= NOW() - INTERVAL '30 days'
       ORDER BY created_at ASC`,
      [businessProfileId],
    );

    const messages = result.rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      role: row.role,
      content: row.content,
      createdAt: row.created_at,
    }));

    res.status(200).json({ messages });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Unexpected error in GET /api/dashboard/conversations:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/dashboard/overview
 *
 * Returns 7-day totals for revenue, orders, best-selling product, and ad spend
 * from the daily_metrics table.
 *
 * Response:
 *   200  { overview: { totalRevenue, totalOrders, bestSellingProduct, totalAdSpend, periodStart, periodEnd } }
 *   500  { error }  — unexpected server error
 *
 * Requirements: 9.5
 */
router.get('/overview', async (req: Request, res: Response): Promise<void> => {
  try {
    const businessProfileId = req.user!.businessProfileId;

    const result = await query<{
      total_revenue: string | null;
      total_orders: string | null;
      total_ad_spend: string | null;
      period_start: Date;
      period_end: Date;
    }>(
      `SELECT
         SUM(revenue) AS total_revenue,
         SUM(order_count) AS total_orders,
         SUM(ad_spend) AS total_ad_spend,
         MIN(metric_date) AS period_start,
         MAX(metric_date) AS period_end
       FROM daily_metrics
       WHERE business_profile_id = $1
         AND metric_date >= CURRENT_DATE - INTERVAL '6 days'
         AND metric_date <= CURRENT_DATE`,
      [businessProfileId],
    );

    // Get best-selling product over the 7-day window (most frequent or highest revenue)
    const bestProductResult = await query<{
      best_selling_product: string;
    }>(
      `SELECT best_selling_product
       FROM daily_metrics
       WHERE business_profile_id = $1
         AND metric_date >= CURRENT_DATE - INTERVAL '6 days'
         AND metric_date <= CURRENT_DATE
         AND best_selling_product IS NOT NULL
       GROUP BY best_selling_product
       ORDER BY COUNT(*) DESC, SUM(revenue) DESC NULLS LAST
       LIMIT 1`,
      [businessProfileId],
    );

    const row = result.rows[0];
    const bestSellingProduct = bestProductResult.rows[0]?.best_selling_product ?? null;

    res.status(200).json({
      overview: {
        totalRevenue: row?.total_revenue ? parseFloat(row.total_revenue) : null,
        totalOrders: row?.total_orders ? parseInt(row.total_orders, 10) : null,
        bestSellingProduct,
        totalAdSpend: row?.total_ad_spend ? parseFloat(row.total_ad_spend) : null,
        periodStart: row?.period_start ?? null,
        periodEnd: row?.period_end ?? null,
      },
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Unexpected error in GET /api/dashboard/overview:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * DELETE /api/dashboard/profile
 *
 * Cascade-deletes the authenticated Business_Profile and all associated rows
 * within a single database transaction.
 *
 * Deletion order (respects FK constraints):
 *   auth_events → alert_history → conversation_messages → daily_metrics →
 *   raw_data_pulls → subscriptions → integrations → business_profiles
 *
 * Response:
 *   200  { success: true }  — profile and all data deleted
 *   404  { error }          — profile not found
 *   500  { error }          — unexpected server error
 *
 * Requirements: 10.5
 */
router.delete('/profile', async (req: Request, res: Response): Promise<void> => {
  try {
    const businessProfileId = req.user!.businessProfileId;

    await withTransaction(async (client: PoolClient) => {
      // Verify the profile exists before attempting deletion
      const profileCheck = await client.query<{ id: string }>(
        `SELECT id FROM business_profiles WHERE id = $1 LIMIT 1`,
        [businessProfileId],
      );

      if (!profileCheck.rowCount || profileCheck.rowCount === 0) {
        // Throw a typed error so the catch block can return 404
        const err = new Error('Profile not found') as Error & { code: string };
        err.code = 'PROFILE_NOT_FOUND';
        throw err;
      }

      // Delete in FK-safe order (children before parent)
      await client.query(
        `DELETE FROM auth_events WHERE business_profile_id = $1`,
        [businessProfileId],
      );
      await client.query(
        `DELETE FROM alert_history WHERE business_profile_id = $1`,
        [businessProfileId],
      );
      await client.query(
        `DELETE FROM conversation_messages WHERE business_profile_id = $1`,
        [businessProfileId],
      );
      await client.query(
        `DELETE FROM daily_metrics WHERE business_profile_id = $1`,
        [businessProfileId],
      );
      await client.query(
        `DELETE FROM raw_data_pulls WHERE business_profile_id = $1`,
        [businessProfileId],
      );
      await client.query(
        `DELETE FROM subscriptions WHERE business_profile_id = $1`,
        [businessProfileId],
      );
      await client.query(
        `DELETE FROM integrations WHERE business_profile_id = $1`,
        [businessProfileId],
      );
      await client.query(
        `DELETE FROM business_profiles WHERE id = $1`,
        [businessProfileId],
      );
    });

    res.status(200).json({ success: true });
  } catch (err) {
    const typedErr = err as Error & { code?: string };
    if (typedErr.code === 'PROFILE_NOT_FOUND') {
      res.status(404).json({ error: 'Profile not found' });
      return;
    }
    // eslint-disable-next-line no-console
    console.error('Unexpected error in DELETE /api/dashboard/profile:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
