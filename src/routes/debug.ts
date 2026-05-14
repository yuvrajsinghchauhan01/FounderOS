/**
 * Debug / dev-only routes — mounted at /api/debug
 *
 * ONLY active when NODE_ENV !== 'production'.
 * These routes let you test internal pipeline steps (briefing, AI query,
 * alert evaluation) without needing real WhatsApp or a BullMQ worker running.
 *
 * Endpoints:
 *  POST /api/debug/daily-briefing   — run the full briefing pipeline for a profile
 *  POST /api/debug/founder-query    — run a WhatsApp AI query inline
 *  POST /api/debug/alert-evaluation — run alert evaluation for a profile
 */

import { Router, Request, Response } from 'express';
import { computeDailyMetrics } from '../services/insight-engine.service';
import { generateDailyBriefing, handleFounderQuery } from '../services/ai-response-engine.service';

const router = Router();

/**
 * POST /api/debug/daily-briefing
 *
 * Runs the full daily briefing pipeline for a given businessProfileId:
 *   1. computeDailyMetrics  (reads raw_data_pulls or falls back to daily_metrics)
 *   2. generateDailyBriefing (calls Groq)
 *
 * Body: { businessProfileId: string, date?: string (YYYY-MM-DD, default today) }
 *
 * Response:
 *   200 { briefing, metrics }
 *   400 { error }  — missing businessProfileId
 *   500 { error }  — pipeline error
 */
router.post('/daily-briefing', async (req: Request, res: Response): Promise<void> => {
  const { businessProfileId, date } = req.body as Record<string, unknown>;

  if (!businessProfileId || typeof businessProfileId !== 'string') {
    res.status(400).json({ error: 'Missing required field: businessProfileId' });
    return;
  }

  try {
    const targetDate = date && typeof date === 'string' ? new Date(date) : new Date();

    // Step 1: compute metrics
    const metrics = await computeDailyMetrics(businessProfileId, targetDate);

    // Step 2: generate briefing text via Groq
    const briefing = await generateDailyBriefing(businessProfileId, metrics);

    res.status(200).json({ briefing, metrics });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[debug] daily-briefing error:', message);
    res.status(500).json({ error: message });
  }
});

/**
 * POST /api/debug/founder-query
 *
 * Runs a WhatsApp AI query inline (no queue, no WhatsApp send).
 *
 * Body: { businessProfileId: string, whatsappNumber: string, message: string }
 *
 * Response:
 *   200 { response }
 *   400 { error }
 *   500 { error }
 */
router.post('/founder-query', async (req: Request, res: Response): Promise<void> => {
  const { businessProfileId, whatsappNumber, message } = req.body as Record<string, unknown>;

  if (!businessProfileId || typeof businessProfileId !== 'string') {
    res.status(400).json({ error: 'Missing required field: businessProfileId' });
    return;
  }
  if (!whatsappNumber || typeof whatsappNumber !== 'string') {
    res.status(400).json({ error: 'Missing required field: whatsappNumber' });
    return;
  }
  if (!message || typeof message !== 'string') {
    res.status(400).json({ error: 'Missing required field: message' });
    return;
  }

  try {
    const response = await handleFounderQuery(businessProfileId, message, whatsappNumber);
    res.status(200).json({ response });
  } catch (err) {
    const errMessage = err instanceof Error ? err.message : String(err);
    console.error('[debug] founder-query error:', errMessage);
    res.status(500).json({ error: errMessage });
  }
});

/**
 * POST /api/debug/alert-evaluation
 *
 * Evaluates alert conditions for a given businessProfileId and returns what
 * alerts would be dispatched — without actually sending WhatsApp messages.
 * Uses the insight engine directly so it works without WhatsApp credentials.
 *
 * Body: { businessProfileId: string }
 *
 * Response:
 *   200 { alertCount, alerts: AlertCondition[] }
 *   400 { error }
 *   500 { error }
 */
router.post('/alert-evaluation', async (req: Request, res: Response): Promise<void> => {
  const { businessProfileId } = req.body as Record<string, unknown>;

  if (!businessProfileId || typeof businessProfileId !== 'string') {
    res.status(400).json({ error: 'Missing required field: businessProfileId' });
    return;
  }

  try {
    // Import insight engine directly — avoids the WhatsApp send in evaluateAndDispatch
    const { computeAlertConditions } = await import('../services/insight-engine.service');
    const alerts = await computeAlertConditions(businessProfileId);
    res.status(200).json({
      alertCount: alerts.length,
      alerts,
      note: alerts.length > 0
        ? 'These alerts would be sent via WhatsApp when WHATSAPP_ACCESS_TOKEN is configured.'
        : 'No alert conditions triggered for this profile.',
    });
  } catch (err) {
    const errMessage = err instanceof Error ? err.message : String(err);
    console.error('[debug] alert-evaluation error:', errMessage);
    res.status(500).json({ error: errMessage });
  }
});

export default router;
