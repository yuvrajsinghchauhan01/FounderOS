/**
 * Onboarding router — mounts at /api/onboarding
 *
 * Endpoints implemented:
 *  POST /api/onboarding/register
 *  GET  /api/onboarding/shopify/connect
 *  GET  /api/onboarding/shopify/callback
 *  GET  /api/onboarding/razorpay/connect
 *  GET  /api/onboarding/razorpay/callback
 *  GET  /api/onboarding/meta/connect
 *  GET  /api/onboarding/meta/callback
 *  POST /api/onboarding/google-sheets/connect
 *
 * Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 8.1
 */

import { Router, Request, Response } from 'express';
import {
  registerFounder,
  DuplicateWhatsAppError,
  ValidationFailedError,
} from '../services/onboarding.service';
import {
  initiateShopifyOAuth,
  handleShopifyCallback,
  ShopifyOAuthError,
} from '../services/shopify.service';
import {
  initiateRazorpayOAuth,
  handleRazorpayCallback,
  RazorpayOAuthError,
} from '../services/razorpay.service';
import {
  initiateMetaOAuth,
  handleMetaCallback,
  MetaOAuthError,
} from '../services/meta.service';
import {
  connectGoogleSheet,
  GoogleSheetsError,
} from '../services/google-sheets.service';

const router = Router();

/**
 * POST /api/onboarding/register
 *
 * Body (JSON):
 *   founderName      string  required
 *   whatsappNumber   string  required
 *   businessName     string  required
 *   businessCategory string  required
 *
 * Responses:
 *   201  { businessProfile }          — registration successful
 *   400  { error, details? }          — validation failure
 *   409  { error }                    — duplicate WhatsApp number
 *   500  { error }                    — unexpected server error
 */
router.post('/register', async (req: Request, res: Response): Promise<void> => {
  try {
    const { founderName, whatsappNumber, businessName, businessCategory } = req.body as Record<
      string,
      unknown
    >;

    const result = await registerFounder({
      founderName: typeof founderName === 'string' ? founderName : undefined,
      whatsappNumber: typeof whatsappNumber === 'string' ? whatsappNumber : undefined,
      businessName: typeof businessName === 'string' ? businessName : undefined,
      businessCategory: typeof businessCategory === 'string' ? businessCategory : undefined,
    });

    res.status(201).json({ businessProfile: result.businessProfile });
  } catch (err) {
    if (err instanceof ValidationFailedError) {
      res.status(400).json({ error: 'Validation failed', details: err.errors });
      return;
    }

    if (err instanceof DuplicateWhatsAppError) {
      res.status(409).json({ error: 'WhatsApp number already registered' });
      return;
    }

    // eslint-disable-next-line no-console
    console.error('Unexpected error in POST /api/onboarding/register:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/onboarding/shopify/connect
 *
 * Initiates the Shopify OAuth flow.
 *
 * Query params:
 *   shop              string  required  — myshopify.com domain (e.g. "my-store.myshopify.com")
 *   businessProfileId string  required  — the Business_Profile to associate the integration with
 *
 * Responses:
 *   302  Redirect to Shopify OAuth authorization URL
 *   400  { error }  — missing or invalid query params
 *   500  { error }  — unexpected server error
 */
router.get('/shopify/connect', (req: Request, res: Response): void => {
  try {
    const { shop, businessProfileId } = req.query as Record<string, unknown>;

    if (!shop || typeof shop !== 'string' || shop.trim() === '') {
      res.status(400).json({ error: 'Missing required query parameter: shop' });
      return;
    }

    if (
      !businessProfileId ||
      typeof businessProfileId !== 'string' ||
      businessProfileId.trim() === ''
    ) {
      res.status(400).json({ error: 'Missing required query parameter: businessProfileId' });
      return;
    }

    const { authorizationUrl } = initiateShopifyOAuth({
      shop: shop.trim(),
      businessProfileId: businessProfileId.trim(),
    });

    res.redirect(authorizationUrl);
  } catch (err) {
    if (err instanceof ShopifyOAuthError) {
      if (err.code === 'INVALID_SHOP') {
        res.status(400).json({ error: err.message });
        return;
      }
      if (err.code === 'MISSING_CONFIG') {
        // eslint-disable-next-line no-console
        console.error('Shopify OAuth configuration error:', err.message);
        res.status(500).json({ error: 'Shopify integration is not configured' });
        return;
      }
    }

    // eslint-disable-next-line no-console
    console.error('Unexpected error in GET /api/onboarding/shopify/connect:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/onboarding/shopify/callback
 *
 * Handles the Shopify OAuth callback after the founder authorizes the app.
 * Shopify redirects here with `shop`, `code`, `state`, `hmac`, and `timestamp`.
 *
 * Query params (provided by Shopify):
 *   shop       string  required  — myshopify.com domain
 *   code       string  required  — authorization code to exchange for access token
 *   state      string  required  — state token we sent in /connect (for CSRF protection)
 *   hmac       string  optional  — HMAC signature for request validation
 *   timestamp  string  optional  — Unix timestamp from Shopify
 *
 * Responses:
 *   200  { success: true, businessProfileId, shopDomain }  — connection successful
 *   400  { error }  — invalid state, HMAC failure, or missing params
 *   500  { error }  — unexpected server error
 */
router.get('/shopify/callback', async (req: Request, res: Response): Promise<void> => {
  try {
    const { shop, code, state, hmac, timestamp } = req.query as Record<string, unknown>;

    // Validate required parameters
    if (!shop || typeof shop !== 'string' || shop.trim() === '') {
      res.status(400).json({ error: 'Missing required query parameter: shop' });
      return;
    }

    if (!code || typeof code !== 'string' || code.trim() === '') {
      res.status(400).json({ error: 'Missing required query parameter: code' });
      return;
    }

    if (!state || typeof state !== 'string' || state.trim() === '') {
      res.status(400).json({ error: 'Missing required query parameter: state' });
      return;
    }

    const result = await handleShopifyCallback({
      shop: shop.trim(),
      code: code.trim(),
      state: state.trim(),
      hmac: typeof hmac === 'string' ? hmac.trim() : undefined,
      timestamp: typeof timestamp === 'string' ? timestamp.trim() : undefined,
    });

    // Redirect back to the connect page with success indicator
    res.redirect(
      `/connect?profileId=${encodeURIComponent(result.businessProfileId)}&connected=shopify`,
    );
  } catch (err) {
    if (err instanceof ShopifyOAuthError) {
      switch (err.code) {
        case 'INVALID_STATE':
        case 'EXPIRED_STATE':
        case 'SHOP_MISMATCH':
        case 'INVALID_HMAC':
        case 'INVALID_SHOP':
          res.status(400).json({ error: err.message });
          return;

        case 'PROFILE_NOT_FOUND':
          res.status(404).json({ error: err.message });
          return;

        case 'MISSING_CONFIG':
          // eslint-disable-next-line no-console
          console.error('Shopify OAuth configuration error:', err.message);
          res.status(500).json({ error: 'Shopify integration is not configured' });
          return;

        case 'TOKEN_EXCHANGE_FAILED':
        case 'NETWORK_ERROR':
        case 'INVALID_RESPONSE':
        case 'MISSING_TOKEN':
          // eslint-disable-next-line no-console
          console.error('Shopify token exchange error:', err.message);
          res.status(502).json({ error: 'Failed to complete Shopify authorization' });
          return;
      }
    }

    // eslint-disable-next-line no-console
    console.error('Unexpected error in GET /api/onboarding/shopify/callback:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/onboarding/razorpay/connect
 *
 * Initiates the Razorpay OAuth flow.
 *
 * Query params:
 *   businessProfileId string  required  — the Business_Profile to associate the integration with
 *
 * Responses:
 *   302  Redirect to Razorpay OAuth authorization URL
 *   400  { error }  — missing or invalid query params
 *   500  { error }  — unexpected server error
 */
router.get('/razorpay/connect', (req: Request, res: Response): void => {
  try {
    const { businessProfileId } = req.query as Record<string, unknown>;

    if (
      !businessProfileId ||
      typeof businessProfileId !== 'string' ||
      businessProfileId.trim() === ''
    ) {
      res.status(400).json({ error: 'Missing required query parameter: businessProfileId' });
      return;
    }

    const { authorizationUrl } = initiateRazorpayOAuth({
      businessProfileId: businessProfileId.trim(),
    });

    res.redirect(authorizationUrl);
  } catch (err) {
    if (err instanceof RazorpayOAuthError) {
      if (err.code === 'MISSING_CONFIG') {
        // eslint-disable-next-line no-console
        console.error('Razorpay OAuth configuration error:', err.message);
        res.status(500).json({ error: 'Razorpay integration is not configured' });
        return;
      }
    }

    // eslint-disable-next-line no-console
    console.error('Unexpected error in GET /api/onboarding/razorpay/connect:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/onboarding/razorpay/callback
 *
 * Handles the Razorpay OAuth callback after the founder authorizes the app.
 * Razorpay redirects here with `code` and `state`.
 *
 * Query params (provided by Razorpay):
 *   code   string  required  — authorization code to exchange for access token
 *   state  string  required  — state token we sent in /connect (for CSRF protection)
 *
 * Responses:
 *   200  { success: true, businessProfileId }  — connection successful
 *   400  { error }  — invalid state, or missing params
 *   404  { error }  — business profile not found
 *   500  { error }  — unexpected server error
 *   502  { error }  — token exchange with Razorpay failed
 */
router.get('/razorpay/callback', async (req: Request, res: Response): Promise<void> => {
  try {
    const { code, state } = req.query as Record<string, unknown>;

    // Validate required parameters
    if (!code || typeof code !== 'string' || code.trim() === '') {
      res.status(400).json({ error: 'Missing required query parameter: code' });
      return;
    }

    if (!state || typeof state !== 'string' || state.trim() === '') {
      res.status(400).json({ error: 'Missing required query parameter: state' });
      return;
    }

    const result = await handleRazorpayCallback({
      code: code.trim(),
      state: state.trim(),
    });

    res.redirect(
      `/connect?profileId=${encodeURIComponent(result.businessProfileId)}&connected=razorpay`,
    );
  } catch (err) {
    if (err instanceof RazorpayOAuthError) {
      switch (err.code) {
        case 'INVALID_STATE':
        case 'EXPIRED_STATE':
          res.status(400).json({ error: err.message });
          return;

        case 'PROFILE_NOT_FOUND':
          res.status(404).json({ error: err.message });
          return;

        case 'MISSING_CONFIG':
          // eslint-disable-next-line no-console
          console.error('Razorpay OAuth configuration error:', err.message);
          res.status(500).json({ error: 'Razorpay integration is not configured' });
          return;

        case 'TOKEN_EXCHANGE_FAILED':
        case 'MISSING_TOKEN':
          // eslint-disable-next-line no-console
          console.error('Razorpay token exchange error:', err.message);
          res.status(502).json({ error: 'Failed to complete Razorpay authorization' });
          return;
      }
    }

    // eslint-disable-next-line no-console
    console.error('Unexpected error in GET /api/onboarding/razorpay/callback:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/onboarding/meta/connect
 *
 * Initiates the Meta Ads OAuth flow.
 *
 * Query params:
 *   businessProfileId string  required  — the Business_Profile to associate the integration with
 *
 * Responses:
 *   302  Redirect to Meta OAuth dialog URL
 *   400  { error }  — missing or invalid query params
 *   500  { error }  — unexpected server error
 */
router.get('/meta/connect', (req: Request, res: Response): void => {
  try {
    const { businessProfileId } = req.query as Record<string, unknown>;

    if (
      !businessProfileId ||
      typeof businessProfileId !== 'string' ||
      businessProfileId.trim() === ''
    ) {
      res.status(400).json({ error: 'Missing required query parameter: businessProfileId' });
      return;
    }

    const { authorizationUrl } = initiateMetaOAuth({
      businessProfileId: businessProfileId.trim(),
    });

    res.redirect(authorizationUrl);
  } catch (err) {
    if (err instanceof MetaOAuthError) {
      if (err.code === 'MISSING_CONFIG') {
        // eslint-disable-next-line no-console
        console.error('Meta OAuth configuration error:', err.message);
        res.status(500).json({ error: 'Meta Ads integration is not configured' });
        return;
      }
    }

    // eslint-disable-next-line no-console
    console.error('Unexpected error in GET /api/onboarding/meta/connect:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/onboarding/meta/callback
 *
 * Handles the Meta OAuth callback after the founder authorizes the app.
 * Meta redirects here with `code` and `state`.
 *
 * Query params (provided by Meta):
 *   code   string  required  — authorization code to exchange for access token
 *   state  string  required  — state token we sent in /connect (for CSRF protection)
 *
 * Responses:
 *   200  { success: true, businessProfileId }  — connection successful
 *   400  { error }  — invalid state, or missing params
 *   404  { error }  — business profile not found
 *   500  { error }  — unexpected server error
 *   502  { error }  — token exchange with Meta failed
 */
router.get('/meta/callback', async (req: Request, res: Response): Promise<void> => {
  try {
    const { code, state } = req.query as Record<string, unknown>;

    // Validate required parameters
    if (!code || typeof code !== 'string' || code.trim() === '') {
      res.status(400).json({ error: 'Missing required query parameter: code' });
      return;
    }

    if (!state || typeof state !== 'string' || state.trim() === '') {
      res.status(400).json({ error: 'Missing required query parameter: state' });
      return;
    }

    const result = await handleMetaCallback({
      code: code.trim(),
      state: state.trim(),
    });

    res.redirect(
      `/connect?profileId=${encodeURIComponent(result.businessProfileId)}&connected=meta_ads`,
    );
  } catch (err) {
    if (err instanceof MetaOAuthError) {
      switch (err.code) {
        case 'INVALID_STATE':
        case 'EXPIRED_STATE':
          res.status(400).json({ error: err.message });
          return;

        case 'PROFILE_NOT_FOUND':
          res.status(404).json({ error: err.message });
          return;

        case 'MISSING_CONFIG':
          // eslint-disable-next-line no-console
          console.error('Meta OAuth configuration error:', err.message);
          res.status(500).json({ error: 'Meta Ads integration is not configured' });
          return;

        case 'TOKEN_EXCHANGE_FAILED':
        case 'NETWORK_ERROR':
        case 'INVALID_RESPONSE':
        case 'MISSING_TOKEN':
          // eslint-disable-next-line no-console
          console.error('Meta token exchange error:', err.message);
          res.status(502).json({ error: 'Failed to complete Meta Ads authorization' });
          return;
      }
    }

    // eslint-disable-next-line no-console
    console.error('Unexpected error in GET /api/onboarding/meta/callback:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * POST /api/onboarding/google-sheets/connect
 *
 * Connects a publicly shareable Google Sheet to a Business_Profile.
 * For the pilot, sheets must be shared with "Anyone with the link can view" access.
 *
 * Body (JSON):
 *   businessProfileId  string  required  — the Business_Profile to associate the sheet with
 *   sheetUrl           string  required  — the shareable Google Sheets URL
 *
 * Responses:
 *   200  { success: true, businessProfileId }  — connection successful
 *   400  { error }  — missing fields or invalid URL format
 *   403  { error }  — sheet is not publicly accessible
 *   404  { error }  — business profile not found
 *   500  { error }  — unexpected server error
 *
 * Requirements: 1.6, 1.7
 */
router.post('/google-sheets/connect', async (req: Request, res: Response): Promise<void> => {
  try {
    const { businessProfileId, sheetUrl } = req.body as Record<string, unknown>;

    // Validate required fields
    if (!businessProfileId || typeof businessProfileId !== 'string' || businessProfileId.trim() === '') {
      res.status(400).json({ error: 'Missing required field: businessProfileId' });
      return;
    }

    if (!sheetUrl || typeof sheetUrl !== 'string' || sheetUrl.trim() === '') {
      res.status(400).json({ error: 'Missing required field: sheetUrl' });
      return;
    }

    const result = await connectGoogleSheet({
      businessProfileId: businessProfileId.trim(),
      sheetUrl: sheetUrl.trim(),
    });

    res.status(200).json({
      success: true,
      businessProfileId: result.businessProfileId,
    });
  } catch (err) {
    if (err instanceof GoogleSheetsError) {
      switch (err.code) {
        case 'INVALID_URL':
          res.status(400).json({ error: err.message });
          return;

        case 'NOT_ACCESSIBLE':
          res.status(403).json({ error: err.message });
          return;

        case 'NOT_FOUND':
          res.status(400).json({ error: err.message });
          return;

        case 'PROFILE_NOT_FOUND':
          res.status(404).json({ error: err.message });
          return;

        case 'MISSING_CONFIG':
          // eslint-disable-next-line no-console
          console.error('Google Sheets configuration error:', err.message);
          res.status(500).json({ error: 'Google Sheets integration is not configured' });
          return;

        case 'VALIDATION_FAILED':
          // eslint-disable-next-line no-console
          console.error('Google Sheets validation error:', err.message);
          res.status(500).json({ error: 'Failed to validate Google Sheet access' });
          return;
      }
    }

    // eslint-disable-next-line no-console
    console.error('Unexpected error in POST /api/onboarding/google-sheets/connect:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
