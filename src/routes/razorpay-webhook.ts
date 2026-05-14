/**
 * Razorpay Webhook Handler
 *
 * Handles incoming Razorpay subscription webhook events.
 *
 * Endpoint: POST /webhooks/razorpay
 *
 * Security:
 *   - Verifies the X-Razorpay-Signature header using HMAC-SHA256 of the raw
 *     request body with RAZORPAY_WEBHOOK_SECRET. Rejects with 400 on failure.
 *
 * Supported events:
 *   - subscription.charged       → reactivateProfile (within 5 minutes per Req 8.4)
 *   - subscription.charged.failed → startGracePeriod (3-day grace period per Req 8.7)
 *
 * The handler responds 200 immediately after signature verification and
 * processes the event asynchronously to meet the 5-minute reactivation SLA.
 *
 * Environment variables required:
 *   RAZORPAY_WEBHOOK_SECRET — secret used to verify Razorpay webhook signatures
 *
 * Requirements: 8.4, 8.7
 */

import { Router, Request, Response } from 'express';
import { createHmac, timingSafeEqual } from 'crypto';
import {
  reactivateProfile,
  startGracePeriod,
  getProfileByRazorpaySubscriptionId,
  ProfileNotFoundError,
} from '../services/subscription-manager.service';

const router = Router();

// ─── Signature verification ───────────────────────────────────────────────────

/**
 * Verify a Razorpay webhook signature.
 *
 * Razorpay signs the raw request body with HMAC-SHA256 using the webhook secret
 * and sends the hex digest in the X-Razorpay-Signature header.
 *
 * Uses timing-safe comparison to prevent timing attacks.
 *
 * @param rawBody   - The raw request body buffer
 * @param signature - The value of the X-Razorpay-Signature header
 * @param secret    - The RAZORPAY_WEBHOOK_SECRET
 * @returns true if the signature is valid, false otherwise
 */
export function verifyRazorpaySignature(
  rawBody: Buffer,
  signature: string,
  secret: string,
): boolean {
  const expectedHmac = createHmac('sha256', secret).update(rawBody).digest('hex');

  // Use timing-safe comparison to prevent timing attacks
  try {
    const expectedBuf = Buffer.from(expectedHmac, 'utf8');
    const receivedBuf = Buffer.from(signature, 'utf8');

    if (expectedBuf.length !== receivedBuf.length) {
      return false;
    }

    return timingSafeEqual(expectedBuf, receivedBuf);
  } catch {
    return false;
  }
}

// ─── Razorpay event payload types ─────────────────────────────────────────────

interface RazorpaySubscriptionEntity {
  id: string; // Razorpay subscription ID (sub_xxx)
  [key: string]: unknown;
}

interface RazorpayWebhookPayload {
  event: string;
  payload?: {
    subscription?: {
      entity?: RazorpaySubscriptionEntity;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

// ─── POST /webhooks/razorpay ──────────────────────────────────────────────────

/**
 * Razorpay subscription webhook endpoint.
 *
 * Processing steps:
 *  1. Verify X-Razorpay-Signature — reject with 400 if invalid
 *  2. Parse the JSON body
 *  3. Respond 200 immediately (Razorpay expects a fast acknowledgement)
 *  4. Process the event asynchronously
 *
 * Requirements: 8.4, 8.7
 */
router.post('/', async (req: Request, res: Response): Promise<void> => {
  // ── Step 1: Signature verification ────────────────────────────────────────
  const signature = req.headers['x-razorpay-signature'];

  if (typeof signature !== 'string') {
    res.status(400).json({ error: 'Missing X-Razorpay-Signature header' });
    return;
  }

  const rawBody = req.rawBody;
  if (!rawBody) {
    res.status(400).json({ error: 'Missing request body' });
    return;
  }

  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!webhookSecret) {
    // eslint-disable-next-line no-console
    console.error('RAZORPAY_WEBHOOK_SECRET is not configured');
    res.status(500).json({ error: 'Webhook secret not configured' });
    return;
  }

  if (!verifyRazorpaySignature(rawBody, signature, webhookSecret)) {
    res.status(400).json({ error: 'Invalid signature' });
    return;
  }

  // ── Step 2: Parse JSON body ────────────────────────────────────────────────
  let body: RazorpayWebhookPayload;
  try {
    body = JSON.parse(rawBody.toString('utf8')) as RazorpayWebhookPayload;
  } catch {
    res.status(400).json({ error: 'Invalid JSON body' });
    return;
  }

  // ── Step 3: Respond 200 immediately ───────────────────────────────────────
  // Razorpay requires a fast acknowledgement. We respond before processing
  // to ensure we meet the response time requirement.
  res.status(200).json({ status: 'ok' });

  // ── Step 4: Process the event asynchronously ──────────────────────────────
  const event = body.event;
  const razorpaySubscriptionId = body.payload?.subscription?.entity?.id;

  if (!razorpaySubscriptionId) {
    // eslint-disable-next-line no-console
    console.warn(`Razorpay webhook: no subscription ID in payload for event "${event}"`);
    return;
  }

  try {
    if (event === 'subscription.charged') {
      // Payment succeeded — reactivate the profile (Requirement 8.4)
      const businessProfileId = await getProfileByRazorpaySubscriptionId(razorpaySubscriptionId);
      await reactivateProfile(businessProfileId);
      // eslint-disable-next-line no-console
      console.log(
        `Razorpay webhook: reactivated profile ${businessProfileId} for subscription ${razorpaySubscriptionId}`,
      );
    } else if (event === 'subscription.charged.failed') {
      // Payment failed — start grace period (Requirement 8.7)
      const businessProfileId = await getProfileByRazorpaySubscriptionId(razorpaySubscriptionId);
      await startGracePeriod(businessProfileId);
      // eslint-disable-next-line no-console
      console.log(
        `Razorpay webhook: started grace period for profile ${businessProfileId} for subscription ${razorpaySubscriptionId}`,
      );
    } else {
      // Unhandled event type — log and ignore
      // eslint-disable-next-line no-console
      console.log(`Razorpay webhook: unhandled event type "${event}"`);
    }
  } catch (err) {
    if (err instanceof ProfileNotFoundError) {
      // eslint-disable-next-line no-console
      console.error(
        `Razorpay webhook: profile not found for subscription ${razorpaySubscriptionId}:`,
        err.message,
      );
    } else {
      // eslint-disable-next-line no-console
      console.error(`Razorpay webhook: error processing event "${event}":`, err);
    }
  }
});

export default router;
