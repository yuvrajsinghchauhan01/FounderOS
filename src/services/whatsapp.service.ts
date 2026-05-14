/**
 * WhatsApp Service
 *
 * Provides utilities for the WhatsApp Gateway:
 *  - verifyWebhookSignature: validates X-Hub-Signature-256 from Meta
 *  - parseInboundMessage: extracts structured data from the WhatsApp webhook payload
 *  - sendMessage: sends a plain-text WhatsApp message via the Cloud API
 *  - sendTemplateMessage: sends an approved template message via the Cloud API
 *
 * Environment variables required:
 *   WHATSAPP_APP_SECRET           — Meta app secret for HMAC-SHA256 signature verification
 *   WHATSAPP_WEBHOOK_VERIFY_TOKEN — token used to verify the Meta webhook subscription
 *   WHATSAPP_PHONE_NUMBER_ID      — Meta phone number ID for outbound messages
 *   WHATSAPP_ACCESS_TOKEN         — Meta access token for outbound messages
 *
 * Requirements: 4.1, 7.1, 8.3
 */

import { createHmac, timingSafeEqual } from 'crypto';

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Structured representation of an inbound WhatsApp text message.
 */
export interface InboundMessage {
  /** The WhatsApp message ID (e.g. "wamid.xxx") */
  messageId: string;
  /** The sender's phone number in E.164 format (e.g. "919876543210") */
  senderNumber: string;
  /** The plain-text body of the message */
  text: string;
  /** Message timestamp as a Date object */
  timestamp: Date;
}

// ─── Webhook signature verification ──────────────────────────────────────────

/**
 * Verify the X-Hub-Signature-256 header sent by Meta on every webhook POST.
 *
 * Meta computes: `sha256=` + HMAC-SHA256(appSecret, rawBody)
 *
 * @param payload   The raw request body as a Buffer (must be the exact bytes Meta signed)
 * @param signature The value of the X-Hub-Signature-256 header (e.g. "sha256=abc123...")
 * @returns true if the signature is valid, false otherwise
 */
export function verifyWebhookSignature(payload: Buffer, signature: string): boolean {
  const appSecret = process.env.WHATSAPP_APP_SECRET;

  if (!appSecret) {
    // Cannot verify without the secret — treat as invalid
    return false;
  }

  if (!signature || !signature.startsWith('sha256=')) {
    return false;
  }

  const receivedHex = signature.slice('sha256='.length);

  // Compute expected HMAC
  const expectedHmac = createHmac('sha256', appSecret).update(payload).digest('hex');

  // Use timing-safe comparison to prevent timing attacks
  try {
    const receivedBuf = Buffer.from(receivedHex, 'hex');
    const expectedBuf = Buffer.from(expectedHmac, 'hex');

    if (receivedBuf.length !== expectedBuf.length) {
      return false;
    }

    return timingSafeEqual(receivedBuf, expectedBuf);
  } catch {
    return false;
  }
}

// ─── Payload parsing ──────────────────────────────────────────────────────────

/**
 * Parse a WhatsApp Cloud API webhook payload and extract the first inbound
 * text message.
 *
 * Only processes payloads where:
 *  - `object` is "whatsapp_business_account"
 *  - The change field is "messages"
 *  - The message type is "text"
 *
 * Returns null if the payload does not contain a parseable text message
 * (e.g. status updates, non-text messages, malformed payloads).
 *
 * @param body The parsed JSON body from the webhook POST request
 * @returns An InboundMessage or null
 */
export function parseInboundMessage(body: unknown): InboundMessage | null {
  // Validate top-level structure
  if (!body || typeof body !== 'object') {
    return null;
  }

  const payload = body as Record<string, unknown>;

  // Must be a whatsapp_business_account event
  if (payload['object'] !== 'whatsapp_business_account') {
    return null;
  }

  // Navigate: entry[0].changes[0].value
  const entry = payload['entry'];
  if (!Array.isArray(entry) || entry.length === 0) {
    return null;
  }

  const firstEntry = entry[0] as Record<string, unknown>;
  const changes = firstEntry['changes'];
  if (!Array.isArray(changes) || changes.length === 0) {
    return null;
  }

  const firstChange = changes[0] as Record<string, unknown>;

  // Only process "messages" field changes
  if (firstChange['field'] !== 'messages') {
    return null;
  }

  const value = firstChange['value'];
  if (!value || typeof value !== 'object') {
    return null;
  }

  const valueObj = value as Record<string, unknown>;

  // Extract messages array
  const messages = valueObj['messages'];
  if (!Array.isArray(messages) || messages.length === 0) {
    return null;
  }

  const firstMessage = messages[0] as Record<string, unknown>;

  // Only handle text messages
  if (firstMessage['type'] !== 'text') {
    return null;
  }

  // Extract required fields
  const from = firstMessage['from'];
  const id = firstMessage['id'];
  const timestamp = firstMessage['timestamp'];
  const textObj = firstMessage['text'];

  if (
    typeof from !== 'string' ||
    from.trim() === '' ||
    typeof id !== 'string' ||
    id.trim() === '' ||
    typeof timestamp !== 'string' ||
    timestamp.trim() === '' ||
    !textObj ||
    typeof textObj !== 'object'
  ) {
    return null;
  }

  const textBody = (textObj as Record<string, unknown>)['body'];
  if (typeof textBody !== 'string') {
    return null;
  }

  // Parse Unix timestamp (Meta sends it as a string of seconds since epoch)
  const timestampMs = parseInt(timestamp, 10) * 1000;
  if (isNaN(timestampMs)) {
    return null;
  }

  return {
    messageId: id.trim(),
    senderNumber: from.trim(),
    text: textBody,
    timestamp: new Date(timestampMs),
  };
}

// ─── Outbound messaging ───────────────────────────────────────────────────────

/** WhatsApp Cloud API base URL */
const WA_API_BASE = 'https://graph.facebook.com/v18.0';

/** Maximum number of send attempts (1 initial + 2 retries = 3 total) */
const MAX_ATTEMPTS = 3;

/** Exponential backoff delays in milliseconds: 1s, 2s, 4s */
const BACKOFF_DELAYS_MS = [1000, 2000, 4000];

/**
 * Custom error thrown when all retry attempts to send a WhatsApp message fail.
 */
export class WhatsAppSendError extends Error {
  constructor(
    message: string,
    public readonly to: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'WhatsAppSendError';
  }
}

/**
 * Sleep for the given number of milliseconds.
 * Exported for testability (can be replaced in tests).
 */
export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Internal helper: POST a message body to the WhatsApp Cloud API with retry logic.
 *
 * Retries up to MAX_ATTEMPTS times with exponential backoff.
 * On final failure, logs the error via console.error (CloudWatch stub) and throws
 * a WhatsAppSendError.
 *
 * @param to          Recipient phone number in E.164 format
 * @param messageBody The JSON body to POST to the messages endpoint
 * @param sleepFn     Sleep function (injectable for testing; defaults to real sleep)
 */
async function postWithRetry(
  to: string,
  messageBody: Record<string, unknown>,
  sleepFn: (ms: number) => Promise<void> = sleep,
): Promise<void> {
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;

  if (!phoneNumberId || !accessToken) {
    throw new WhatsAppSendError(
      'Missing WHATSAPP_PHONE_NUMBER_ID or WHATSAPP_ACCESS_TOKEN environment variables',
      to,
    );
  }

  const url = `${WA_API_BASE}/${phoneNumberId}/messages`;
  let lastError: unknown;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(messageBody),
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => '<unreadable>');
        throw new Error(`WhatsApp API responded with ${response.status}: ${errorText}`);
      }

      // Success — return immediately
      return;
    } catch (err) {
      lastError = err;

      if (attempt < MAX_ATTEMPTS - 1) {
        // Wait before the next retry
        await sleepFn(BACKOFF_DELAYS_MS[attempt] ?? 1000);
      }
    }
  }

  // All attempts exhausted — log and throw
  console.error('[WhatsApp] Failed to deliver message after all retries', {
    to,
    messageBody,
    error: lastError instanceof Error ? lastError.message : String(lastError),
  });

  throw new WhatsAppSendError(
    `Failed to send WhatsApp message to ${to} after ${MAX_ATTEMPTS} attempts`,
    to,
    lastError,
  );
}

/**
 * Send a plain-text WhatsApp message to the given recipient.
 *
 * Uses the WhatsApp Cloud API `messages` endpoint with type "text".
 * Retries up to 3 times with exponential backoff on failure.
 *
 * @param to      Recipient phone number in E.164 format (e.g. "919876543210")
 * @param body    The plain-text message body
 * @param sleepFn Optional sleep function (injectable for testing)
 * @throws WhatsAppSendError if all retry attempts fail
 *
 * Requirements: 7.1
 */
export async function sendMessage(
  to: string,
  body: string,
  sleepFn?: (ms: number) => Promise<void>,
): Promise<void> {
  await postWithRetry(
    to,
    {
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body },
    },
    sleepFn,
  );
}

/**
 * Send an approved WhatsApp template message to the given recipient.
 *
 * Uses the WhatsApp Cloud API `messages` endpoint with type "template".
 * All outbound-initiated messages (briefings, alerts, subscription notices)
 * must use pre-approved Meta message templates.
 *
 * Retries up to 3 times with exponential backoff on failure.
 *
 * @param to           Recipient phone number in E.164 format (e.g. "919876543210")
 * @param templateName The name of the approved Meta message template
 * @param params       Ordered list of parameter strings to substitute into the template body
 * @param sleepFn      Optional sleep function (injectable for testing)
 * @throws WhatsAppSendError if all retry attempts fail
 *
 * Requirements: 8.3
 */
export async function sendTemplateMessage(
  to: string,
  templateName: string,
  params: string[],
  sleepFn?: (ms: number) => Promise<void>,
): Promise<void> {
  await postWithRetry(
    to,
    {
      messaging_product: 'whatsapp',
      to,
      type: 'template',
      template: {
        name: templateName,
        language: { code: 'en' },
        components: [
          {
            type: 'body',
            parameters: params.map((p) => ({ type: 'text', text: p })),
          },
        ],
      },
    },
    sleepFn,
  );
}
