/**
 * JWT authentication middleware for Dashboard API
 *
 * Validates JWT tokens and enforces 30-minute session expiry based on
 * last-activity timestamp stored in Redis.
 *
 * Requirements: 9.7, 10.6
 */

import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import redis, { dashboardSessionKey } from '../lib/redis';
import { query } from '../lib/db';

/**
 * JWT payload structure
 */
export interface JWTPayload {
  sub: string; // businessProfileId
  whatsappNumber: string;
  jti: string; // unique token ID
  iat: number;
  exp: number;
}

/**
 * Extend Express Request to include authenticated user data
 */
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: {
        businessProfileId: string;
        whatsappNumber: string;
        jti: string;
      };
    }
  }
}

/**
 * JWT authentication middleware.
 *
 * Validates:
 * 1. JWT signature and expiry
 * 2. Session exists in Redis
 * 3. Last activity is within 30 minutes
 *
 * On success: attaches user data to req.user and updates last-activity timestamp
 * On failure: returns 401 with appropriate error message
 */
export async function authenticateJWT(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    // Extract token from Authorization header
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' });
      return;
    }

    const token = authHeader.slice('Bearer '.length);

    // Verify JWT signature and expiry
    const jwtSecret = process.env.JWT_SECRET;
    if (!jwtSecret) {
      // eslint-disable-next-line no-console
      console.error('JWT_SECRET environment variable is not set');
      res.status(500).json({ error: 'Internal server error' });
      return;
    }

    let payload: JWTPayload;
    try {
      payload = jwt.verify(token, jwtSecret) as JWTPayload;
    } catch (err) {
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }

    // Check session exists in Redis and get last-activity timestamp
    const sessionKey = dashboardSessionKey(payload.jti);
    const lastActivityStr = await redis.get(sessionKey);

    if (!lastActivityStr) {
      // Session not found or expired
      // Log session_expired event
      await logAuthEvent(payload.sub, payload.whatsappNumber, 'session_expired', req.ip);
      res.status(401).json({ error: 'Session expired' });
      return;
    }

    // Parse last-activity timestamp
    const lastActivity = parseInt(lastActivityStr, 10);
    if (isNaN(lastActivity)) {
      res.status(401).json({ error: 'Invalid session data' });
      return;
    }

    // Check if last activity is within 30 minutes
    const now = Date.now();
    const thirtyMinutesMs = 30 * 60 * 1000;
    if (now - lastActivity > thirtyMinutesMs) {
      // Session inactive for >30 minutes
      await logAuthEvent(payload.sub, payload.whatsappNumber, 'session_expired', req.ip);
      res.status(401).json({ error: 'Session expired due to inactivity' });
      return;
    }

    // Update last-activity timestamp
    await redis.setex(sessionKey, 30 * 60, now.toString());

    // Attach user data to request
    req.user = {
      businessProfileId: payload.sub,
      whatsappNumber: payload.whatsappNumber,
      jti: payload.jti,
    };

    next();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Error in authenticateJWT middleware:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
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
