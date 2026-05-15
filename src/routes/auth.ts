/**
 * Auth router — mounts at /api/auth
 *
 * Endpoints:
 *  POST /api/auth/otp/request  — generate and send OTP via WhatsApp
 *  POST /api/auth/otp/verify   — verify OTP and issue JWT
 *
 * Requirements: 9.6, 10.6
 */

import { Router, Request, Response } from 'express';
import { createHash, randomInt, randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import redis, { otpKey, dashboardSessionKey, TTL } from '../lib/redis';
import { query } from '../lib/db';
import { sendMessage } from '../services/whatsapp.service';

const router = Router();

// ─── Rate limiters ────────────────────────────────────────────────────────────

/** Max 5 OTP requests per phone per 15 minutes — prevents SMS spam */
const otpRequestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  // Rate-limit by WhatsApp number (primary) or IP (fallback).
  // IPv6-mapped IPv4 addresses are normalised to prevent bypass.
  keyGenerator: (req) => {
    const num = (req.body as Record<string, unknown>)?.whatsappNumber;
    if (typeof num === 'string' && num.trim()) return num.trim();
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    return ip.replace(/^::ffff:/, '');
  },
  message: { error: 'Too many OTP requests. Please wait 15 minutes before trying again.' },
  standardHeaders: true,
  legacyHeaders: false,
  // We handle IPv6 normalisation manually above — suppress the library warning
  validate: { xForwardedForHeader: false, keyGeneratorIpFallback: false },
});

/** Max 10 OTP verify attempts per phone per 15 minutes — prevents brute-force */
const otpVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => {
    const num = (req.body as Record<string, unknown>)?.whatsappNumber;
    if (typeof num === 'string' && num.trim()) return num.trim();
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    return ip.replace(/^::ffff:/, '');
  },
  message: { error: 'Too many verification attempts. Please wait 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false, keyGeneratorIpFallback: false },
});

/**
 * Generate a 6-digit OTP as a zero-padded string
 */
function generateOTP(): string {
  const otp = randomInt(0, 1_000_000);
  return otp.toString().padStart(6, '0');
}

/**
 * Hash an OTP using SHA-256
 */
function hashOTP(otp: string): string {
  return createHash('sha256').update(otp).digest('hex');
}

/**
 * Log an authentication event to the auth_events table
 */
async function logAuthEvent(
  businessProfileId: string | null,
  whatsappNumber: string | null,
  eventType: string,
  ipAddress: string | undefined,
): Promise<void> {
  try {
    await query(
      `INSERT INTO auth_events (business_profile_id, whatsapp_number, event_type, ip_address)
       VALUES ($1, $2, $3, $4)`,
      [businessProfileId, whatsappNumber, eventType, ipAddress || null],
    );
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Failed to log auth event:', err);
  }
}

/**
 * POST /api/auth/otp/request
 *
 * Body (JSON):
 *   whatsappNumber  string  required  — registered WhatsApp number
 *
 * Responses:
 *   200  { message: 'OTP sent' }         — OTP generated and sent
 *   400  { error }                        — missing or invalid whatsappNumber
 *   404  { error }                        — WhatsApp number not registered
 *   500  { error }                        — unexpected server error
 */
router.post('/otp/request', otpRequestLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const { whatsappNumber } = req.body as Record<string, unknown>;

    if (!whatsappNumber || typeof whatsappNumber !== 'string' || whatsappNumber.trim() === '') {
      res.status(400).json({ error: 'Missing required field: whatsappNumber' });
      return;
    }

    const number = whatsappNumber.trim();

    // Look up the business profile by WhatsApp number
    const profileResult = await query<{
      id: string;
      founder_name: string;
    }>(
      `SELECT id, founder_name FROM business_profiles WHERE whatsapp_number = $1 LIMIT 1`,
      [number],
    );

    if (profileResult.rowCount === 0 || profileResult.rows.length === 0) {
      res.status(404).json({ error: 'WhatsApp number not registered' });
      return;
    }

    const profile = profileResult.rows[0];

    // Generate 6-digit OTP and hash it
    const otp = generateOTP();
    const hashedOTP = hashOTP(otp);

    // Store hashed OTP in Redis with 10-minute TTL
    await redis.setex(otpKey(number), TTL.OTP, hashedOTP);

    // Send OTP via WhatsApp
    const message = `Your FounderOS login code is: ${otp}\n\nThis code expires in 10 minutes. Do not share it with anyone.`;
    await sendMessage(number, message);

    // Log otp_generated event
    await logAuthEvent(profile.id, number, 'otp_generated', req.ip);

    res.status(200).json({ message: 'OTP sent' });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Unexpected error in POST /api/auth/otp/request:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * POST /api/auth/otp/verify
 *
 * Body (JSON):
 *   whatsappNumber  string  required  — registered WhatsApp number
 *   otp             string  required  — 6-digit OTP received via WhatsApp
 *
 * Responses:
 *   200  { token }                    — JWT issued
 *   400  { error }                    — missing fields
 *   401  { error }                    — invalid or expired OTP
 *   404  { error }                    — WhatsApp number not registered
 *   500  { error }                    — unexpected server error
 */
router.post('/otp/verify', otpVerifyLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const { whatsappNumber, otp } = req.body as Record<string, unknown>;

    if (!whatsappNumber || typeof whatsappNumber !== 'string' || whatsappNumber.trim() === '') {
      res.status(400).json({ error: 'Missing required field: whatsappNumber' });
      return;
    }

    if (!otp || typeof otp !== 'string' || otp.trim() === '') {
      res.status(400).json({ error: 'Missing required field: otp' });
      return;
    }

    const number = whatsappNumber.trim();
    const otpValue = otp.trim();

    // Look up the business profile by WhatsApp number
    const profileResult = await query<{
      id: string;
      whatsapp_number: string;
    }>(
      `SELECT id, whatsapp_number FROM business_profiles WHERE whatsapp_number = $1 LIMIT 1`,
      [number],
    );

    if (profileResult.rowCount === 0 || profileResult.rows.length === 0) {
      res.status(404).json({ error: 'WhatsApp number not registered' });
      return;
    }

    const profile = profileResult.rows[0];

    // Retrieve stored hashed OTP from Redis
    const storedHash = await redis.get(otpKey(number));

    if (!storedHash) {
      res.status(401).json({ error: 'OTP expired or not requested' });
      return;
    }

    // Hash the provided OTP and compare
    const providedHash = hashOTP(otpValue);
    if (providedHash !== storedHash) {
      res.status(401).json({ error: 'Invalid OTP' });
      return;
    }

    // OTP is valid — delete it from Redis (single-use)
    await redis.del(otpKey(number));

    // Issue JWT
    const jwtSecret = process.env.JWT_SECRET;
    if (!jwtSecret) {
      // eslint-disable-next-line no-console
      console.error('JWT_SECRET environment variable is not set');
      res.status(500).json({ error: 'Internal server error' });
      return;
    }

    const expiryMinutes = parseInt(process.env.JWT_EXPIRY_MINUTES ?? '30', 10);
    const jti = randomUUID();

    const token = jwt.sign(
      {
        sub: profile.id,
        whatsappNumber: number,
        jti,
      },
      jwtSecret,
      { expiresIn: expiryMinutes * 60 },
    );

    // Store session in Redis with last-activity timestamp
    await redis.setex(dashboardSessionKey(jti), TTL.DASHBOARD_SESSION, Date.now().toString());

    // Log otp_verified and login events
    await logAuthEvent(profile.id, number, 'otp_verified', req.ip);
    await logAuthEvent(profile.id, number, 'login', req.ip);

    res.status(200).json({ token });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Unexpected error in POST /api/auth/otp/verify:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
