/**
 * Shopify OAuth Service
 *
 * Implements the Shopify OAuth 2.0 flow using direct HTTP calls to Shopify's
 * OAuth endpoints (no SDK dependency required).
 *
 * Flow:
 *  1. GET /api/onboarding/shopify/connect
 *     - Accepts `shop` (myshopify.com domain) and `businessProfileId` as query params
 *     - Generates a random `state` token that encodes the businessProfileId
 *     - Redirects to Shopify's OAuth authorization URL
 *
 *  2. GET /api/onboarding/shopify/callback
 *     - Validates the `state` parameter
 *     - Exchanges the `code` for an access token via POST to Shopify
 *     - Encrypts the access token using AES-256-GCM
 *     - Upserts a row in the `integrations` table
 *     - Sets `is_active = true` on the `business_profiles` row
 *
 * Environment variables required:
 *   SHOPIFY_API_KEY     — Shopify app client ID
 *   SHOPIFY_API_SECRET  — Shopify app client secret
 *   SHOPIFY_SCOPES      — comma-separated OAuth scopes (e.g. "read_orders,read_products")
 *   APP_BASE_URL        — base URL of this application (e.g. "https://app.founderos.com")
 *
 * Requirements: 1.3, 1.7
 */

import { randomBytes, createHmac, timingSafeEqual } from 'crypto';
import { withTransaction } from '../lib/db';
import { encrypt } from '../lib/crypto';
import { PoolClient } from 'pg';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ShopifyConnectParams {
  /** The myshopify.com domain of the shop (e.g. "my-store.myshopify.com") */
  shop: string;
  /** The Business_Profile ID to associate this integration with */
  businessProfileId: string;
}

export interface ShopifyConnectResult {
  /** The URL to redirect the founder to for Shopify OAuth authorization */
  authorizationUrl: string;
  /** The state token stored for later validation */
  state: string;
}

export interface ShopifyCallbackParams {
  /** The shop domain returned by Shopify */
  shop: string;
  /** The authorization code returned by Shopify */
  code: string;
  /** The state token returned by Shopify (must match what we sent) */
  state: string;
  /** HMAC signature from Shopify for request validation */
  hmac?: string;
  /** Timestamp from Shopify */
  timestamp?: string;
}

export interface ShopifyCallbackResult {
  /** The Business_Profile ID that was connected */
  businessProfileId: string;
  /** The shop domain that was connected */
  shopDomain: string;
}

// ─── Custom error types ───────────────────────────────────────────────────────

export class ShopifyOAuthError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'ShopifyOAuthError';
  }
}

// ─── State management ─────────────────────────────────────────────────────────

/**
 * In-memory state store for OAuth state tokens.
 * Maps state token → { businessProfileId, shop, createdAt }
 *
 * For production, this should be stored in Redis with a TTL.
 * For the pilot scale (10–20 founders), in-memory is acceptable.
 */
const oauthStateStore = new Map<
  string,
  { businessProfileId: string; shop: string; createdAt: Date }
>();

/** State tokens expire after 10 minutes */
const STATE_TTL_MS = 10 * 60 * 1000;

/**
 * Generate a cryptographically random state token and store it.
 */
function generateAndStoreState(businessProfileId: string, shop: string): string {
  const state = randomBytes(32).toString('hex');
  oauthStateStore.set(state, { businessProfileId, shop, createdAt: new Date() });
  return state;
}

/**
 * Validate and consume a state token.
 * Returns the stored data if valid, throws ShopifyOAuthError if invalid or expired.
 */
function validateAndConsumeState(
  state: string,
  shop: string,
): { businessProfileId: string; shop: string } {
  const stored = oauthStateStore.get(state);

  if (!stored) {
    throw new ShopifyOAuthError('Invalid or unknown OAuth state token', 'INVALID_STATE');
  }

  // Remove the state token immediately (one-time use)
  oauthStateStore.delete(state);

  // Check expiry
  const ageMs = Date.now() - stored.createdAt.getTime();
  if (ageMs > STATE_TTL_MS) {
    throw new ShopifyOAuthError('OAuth state token has expired', 'EXPIRED_STATE');
  }

  // Validate that the shop matches what we stored
  if (stored.shop !== shop) {
    throw new ShopifyOAuthError(
      'Shop domain does not match the OAuth state token',
      'SHOP_MISMATCH',
    );
  }

  return { businessProfileId: stored.businessProfileId, shop: stored.shop };
}

// ─── Shop domain validation ───────────────────────────────────────────────────

/**
 * Validate that a shop domain is a valid myshopify.com domain.
 * Prevents open redirect attacks.
 */
export function isValidShopDomain(shop: string): boolean {
  // Must match: <subdomain>.myshopify.com
  // Subdomain: alphanumeric and hyphens, 1–60 chars, cannot start/end with hyphen
  return /^[a-zA-Z0-9][a-zA-Z0-9-]{0,58}[a-zA-Z0-9]\.myshopify\.com$/.test(shop) ||
    /^[a-zA-Z0-9]\.myshopify\.com$/.test(shop);
}

// ─── HMAC validation ──────────────────────────────────────────────────────────

/**
 * Validate the HMAC signature on the Shopify callback request.
 * Shopify signs the callback query parameters using the app secret.
 *
 * @param queryParams - All query parameters from the callback request (excluding `hmac`)
 * @param hmac        - The HMAC value from the callback request
 */
export function validateShopifyHmac(
  queryParams: Record<string, string>,
  hmac: string,
): boolean {
  const secret = process.env.SHOPIFY_API_SECRET;
  if (!secret) {
    throw new ShopifyOAuthError(
      'SHOPIFY_API_SECRET environment variable is not set',
      'MISSING_CONFIG',
    );
  }

  // Build the message: sort params alphabetically, exclude `hmac`, join as key=value&key=value
  const message = Object.keys(queryParams)
    .filter((key) => key !== 'hmac')
    .sort()
    .map((key) => `${key}=${queryParams[key]}`)
    .join('&');

  const expectedHmac = createHmac('sha256', secret).update(message).digest('hex');

  // Use timing-safe comparison to prevent timing attacks
  try {
    return timingSafeEqual(Buffer.from(expectedHmac, 'hex'), Buffer.from(hmac, 'hex'));
  } catch {
    // Buffer lengths differ — invalid HMAC
    return false;
  }
}

// ─── OAuth flow ───────────────────────────────────────────────────────────────

/**
 * Initiate the Shopify OAuth flow.
 *
 * Generates a state token, stores it, and returns the Shopify authorization URL
 * to redirect the founder to.
 *
 * @throws ShopifyOAuthError if required environment variables are missing or shop domain is invalid
 */
export function initiateShopifyOAuth(params: ShopifyConnectParams): ShopifyConnectResult {
  const { shop, businessProfileId } = params;

  // Validate required env vars
  const apiKey = process.env.SHOPIFY_API_KEY;
  const scopes = process.env.SHOPIFY_SCOPES;
  const appBaseUrl = process.env.APP_BASE_URL;

  if (!apiKey) {
    throw new ShopifyOAuthError(
      'SHOPIFY_API_KEY environment variable is not set',
      'MISSING_CONFIG',
    );
  }
  if (!scopes) {
    throw new ShopifyOAuthError(
      'SHOPIFY_SCOPES environment variable is not set',
      'MISSING_CONFIG',
    );
  }
  if (!appBaseUrl) {
    throw new ShopifyOAuthError(
      'APP_BASE_URL environment variable is not set',
      'MISSING_CONFIG',
    );
  }

  // Validate shop domain to prevent open redirect attacks
  if (!isValidShopDomain(shop)) {
    throw new ShopifyOAuthError(
      `Invalid shop domain: "${shop}". Must be a valid myshopify.com domain.`,
      'INVALID_SHOP',
    );
  }

  // Generate and store state token
  const state = generateAndStoreState(businessProfileId, shop);

  // Build the redirect URI
  const redirectUri = `${appBaseUrl}/api/onboarding/shopify/callback`;

  // Build the Shopify authorization URL
  const authorizationUrl =
    `https://${shop}/admin/oauth/authorize` +
    `?client_id=${encodeURIComponent(apiKey)}` +
    `&scope=${encodeURIComponent(scopes)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&state=${encodeURIComponent(state)}`;

  return { authorizationUrl, state };
}

// ─── Token exchange ───────────────────────────────────────────────────────────

interface ShopifyTokenResponse {
  access_token: string;
  scope: string;
}

/**
 * Exchange an authorization code for a Shopify access token.
 * Makes a POST request to `https://{shop}/admin/oauth/access_token`.
 *
 * @throws ShopifyOAuthError if the token exchange fails
 */
async function exchangeCodeForToken(shop: string, code: string): Promise<string> {
  const apiKey = process.env.SHOPIFY_API_KEY;
  const apiSecret = process.env.SHOPIFY_API_SECRET;

  if (!apiKey || !apiSecret) {
    throw new ShopifyOAuthError(
      'SHOPIFY_API_KEY and SHOPIFY_API_SECRET environment variables are required',
      'MISSING_CONFIG',
    );
  }

  const tokenUrl = `https://${shop}/admin/oauth/access_token`;

  const body = JSON.stringify({
    client_id: apiKey,
    client_secret: apiSecret,
    code,
  });

  let response: Response;
  try {
    response = await fetch(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body,
    });
  } catch (err) {
    throw new ShopifyOAuthError(
      `Network error during token exchange: ${err instanceof Error ? err.message : String(err)}`,
      'NETWORK_ERROR',
    );
  }

  if (!response.ok) {
    const errorText = await response.text().catch(() => 'unknown error');
    throw new ShopifyOAuthError(
      `Shopify token exchange failed with status ${response.status}: ${errorText}`,
      'TOKEN_EXCHANGE_FAILED',
    );
  }

  let data: ShopifyTokenResponse;
  try {
    data = (await response.json()) as ShopifyTokenResponse;
  } catch {
    throw new ShopifyOAuthError(
      'Failed to parse Shopify token exchange response as JSON',
      'INVALID_RESPONSE',
    );
  }

  if (!data.access_token) {
    throw new ShopifyOAuthError(
      'Shopify token exchange response did not include an access_token',
      'MISSING_TOKEN',
    );
  }

  return data.access_token;
}

// ─── Database operations ──────────────────────────────────────────────────────

interface IntegrationRow {
  id: string;
}

/**
 * Upsert the Shopify integration record and activate the Business_Profile.
 *
 * Runs inside a transaction to ensure atomicity:
 *  1. Upsert `integrations` row with encrypted token and shop domain
 *  2. Set `is_active = true` on `business_profiles`
 */
async function storeShopifyIntegration(
  businessProfileId: string,
  shopDomain: string,
  encryptedAccessToken: string,
): Promise<void> {
  await withTransaction(async (client: PoolClient) => {
    // Verify the business profile exists
    const profileCheck = await client.query<{ id: string }>(
      'SELECT id FROM business_profiles WHERE id = $1 LIMIT 1',
      [businessProfileId],
    );

    if (!profileCheck.rowCount || profileCheck.rowCount === 0) {
      throw new ShopifyOAuthError(
        `Business profile not found: ${businessProfileId}`,
        'PROFILE_NOT_FOUND',
      );
    }

    // Upsert the integration row
    await client.query<IntegrationRow>(
      `INSERT INTO integrations
         (business_profile_id, source, is_connected, encrypted_access_token, shop_domain, updated_at)
       VALUES ($1, 'shopify', TRUE, $2, $3, NOW())
       ON CONFLICT (business_profile_id, source)
       DO UPDATE SET
         is_connected = TRUE,
         encrypted_access_token = EXCLUDED.encrypted_access_token,
         shop_domain = EXCLUDED.shop_domain,
         is_degraded = FALSE,
         updated_at = NOW()`,
      [businessProfileId, encryptedAccessToken, shopDomain],
    );

    // Set is_active = true on the business profile (Requirement 1.7)
    await client.query(
      `UPDATE business_profiles
       SET is_active = TRUE, updated_at = NOW()
       WHERE id = $1`,
      [businessProfileId],
    );
  });
}

// ─── Main callback handler ────────────────────────────────────────────────────

/**
 * Handle the Shopify OAuth callback.
 *
 * 1. Validates the HMAC signature (if present)
 * 2. Validates and consumes the state token
 * 3. Exchanges the authorization code for an access token
 * 4. Encrypts the access token
 * 5. Upserts the integration record and activates the Business_Profile
 *
 * @throws ShopifyOAuthError on any validation or exchange failure
 */
export async function handleShopifyCallback(
  params: ShopifyCallbackParams,
): Promise<ShopifyCallbackResult> {
  const { shop, code, state, hmac, timestamp } = params;

  // Validate shop domain
  if (!isValidShopDomain(shop)) {
    throw new ShopifyOAuthError(
      `Invalid shop domain in callback: "${shop}"`,
      'INVALID_SHOP',
    );
  }

  // Validate HMAC signature if provided (Shopify always sends it)
  if (hmac) {
    const queryParamsForHmac: Record<string, string> = { shop, code, state };
    if (timestamp) {
      queryParamsForHmac.timestamp = timestamp;
    }

    const isValidHmac = validateShopifyHmac(queryParamsForHmac, hmac);
    if (!isValidHmac) {
      throw new ShopifyOAuthError(
        'HMAC validation failed — request may have been tampered with',
        'INVALID_HMAC',
      );
    }
  }

  // Validate and consume the state token
  const { businessProfileId } = validateAndConsumeState(state, shop);

  // Exchange the authorization code for an access token
  const accessToken = await exchangeCodeForToken(shop, code);

  // Encrypt the access token before storage (Requirement 10.2)
  const encryptedAccessToken = encrypt(accessToken);

  // Store the integration and activate the Business_Profile
  await storeShopifyIntegration(businessProfileId, shop, encryptedAccessToken);

  return { businessProfileId, shopDomain: shop };
}

// ─── Cleanup utility (for testing) ───────────────────────────────────────────

/**
 * Clear all stored OAuth state tokens.
 * Exported for use in tests only.
 */
export function _clearOAuthStateStore(): void {
  oauthStateStore.clear();
}

/**
 * Get the current size of the OAuth state store.
 * Exported for use in tests only.
 */
export function _getOAuthStateStoreSize(): number {
  return oauthStateStore.size;
}
