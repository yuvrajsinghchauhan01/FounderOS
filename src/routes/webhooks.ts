/**
 * Webhooks router — mounts at /webhooks
 *
 * Endpoints implemented:
 *  GET  /webhooks/whatsapp  — Meta webhook verification challenge
 *  POST /webhooks/whatsapp  — Inbound WhatsApp message webhook
 *
 * The POST endpoint verifies the X-Hub-Signature-256 HMAC against the raw
 * request body. The raw body is captured by the global express.json() verify
 * callback in app.ts and attached to req.rawBody.
 *
 * Environment variables required:
 *   WHATSAPP_APP_SECRET           — Meta app secret for signature verification
 *   WHATSAPP_WEBHOOK_VERIFY_TOKEN — token for Meta webhook subscription verification
 *
 * Requirements: 4.1
 */

import { Router, Request, Response } from 'express';
import { verifyWebhookSignature, parseInboundMessage } from '../services/whatsapp.service';
import { inboundMessageQueue } from '../lib/queues';

const router = Router();

// ─── GET /webhooks/whatsapp ───────────────────────────────────────────────────

/**
 * Meta webhook verification challenge.
 *
 * When you register a webhook URL in the Meta Developer Console, Meta sends a
 * GET request with three query parameters:
 *   hub.mode         — always "subscribe"
 *   hub.verify_token — the token you configured in the console
 *   hub.challenge    — a random string Meta expects you to echo back
 *
 * If the verify_token matches our WHATSAPP_WEBHOOK_VERIFY_TOKEN env var,
 * respond with hub.challenge (plain text, 200). Otherwise respond 403.
 *
 * Requirements: 4.1
 */
router.get('/whatsapp', (req: Request, res: Response): void => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const verifyToken = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;

  if (mode === 'subscribe' && token === verifyToken) {
    // Echo the challenge back to Meta
    res.status(200).send(challenge);
    return;
  }

  res.status(403).json({ error: 'Forbidden' });
});

// ─── POST /webhooks/whatsapp ──────────────────────────────────────────────────

/**
 * Inbound WhatsApp message webhook.
 *
 * Meta POSTs every incoming message (and status update) to this endpoint.
 * Processing steps:
 *  1. Verify X-Hub-Signature-256 — reject with 403 if invalid
 *  2. Parse the JSON body (raw body was captured by the middleware above)
 *  3. Extract the InboundMessage from the payload
 *  4. Enqueue the message for async processing
 *  5. Respond HTTP 200 immediately (Meta requires a fast acknowledgement)
 *
 * Non-text messages (status updates, reactions, etc.) are acknowledged with
 * 200 but not enqueued — they are silently ignored for now.
 *
 * Requirements: 4.1
 */
router.post('/whatsapp', async (req: Request, res: Response): Promise<void> => {
  // ── Step 1: Signature verification ────────────────────────────────────────
  const signature = req.headers['x-hub-signature-256'];

  if (typeof signature !== 'string') {
    res.status(403).json({ error: 'Missing X-Hub-Signature-256 header' });
    return;
  }

  // Use the raw body buffer for HMAC verification
  const rawBody = req.rawBody;
  if (!rawBody) {
    res.status(400).json({ error: 'Missing request body' });
    return;
  }

  if (!verifyWebhookSignature(rawBody, signature)) {
    res.status(403).json({ error: 'Invalid signature' });
    return;
  }

  // ── Step 2: Parse JSON body ────────────────────────────────────────────────
  let body: unknown;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch {
    res.status(400).json({ error: 'Invalid JSON body' });
    return;
  }

  // ── Step 3: Parse inbound message ─────────────────────────────────────────
  const message = parseInboundMessage(body);

  // ── Step 4: Enqueue for async processing ──────────────────────────────────
  if (message !== null) {
    try {
      await inboundMessageQueue.add(
        'process-inbound-message',
        {
          messageId: message.messageId,
          senderNumber: message.senderNumber,
          text: message.text,
          timestamp: message.timestamp.toISOString(),
        },
        {
          // Use messageId as job ID to prevent duplicate processing if Meta
          // retries the webhook delivery
          jobId: `whatsapp-inbound-${message.messageId}`,
        },
      );
    } catch (err) {
      // Log the error but still return 200 to Meta — we don't want Meta to
      // retry indefinitely due to a transient queue error
      // eslint-disable-next-line no-console
      console.error('Failed to enqueue inbound WhatsApp message:', err);
    }
  }

  // ── Step 5: Acknowledge immediately ───────────────────────────────────────
  // Meta requires a 200 response within a few seconds. Always return 200 for
  // valid (signature-verified) payloads, even if the message was not a text
  // message we handle (e.g. status updates).
  res.status(200).json({ status: 'ok' });
});

export default router;
