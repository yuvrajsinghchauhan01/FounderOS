/**
 * Meta Ads OAuth Service
 *
 * Implements the Meta (Facebook) OAuth 2.0 flow for connecting Meta Ads.
 * Uses the `facebook-nodejs-business-sdk` for the token exchange step.
 *
 * Flow:
 *  1. GET /api/onboarding/meta/connect
 *     - Accepts `businessProfileId` as a query param
 *     - Generates a random `state` token that encodes the businessProfileId
 *     - Redirects to Meta's OAuth dialog URL
 *
 *  2. GET /api/onboarding/meta/callback
 *     - Validates the `state` parameter
 *     - Exchanges the `code` for a long-lived access token via the Graph API
 *     - Encrypts the access token using AES-256-GCM
 *     - Upserts a row in the `integrations` table
 *     - Sets `is_active = true` on the `business_profiles` row
 *
 * Environment variables required:
 *   META_APP_ID      — Meta app client ID
 *   META_APP_SECRET  — Meta app client secret
 *   APP_BASE_URL     — base URL of this application (e.g. "https://app.founderos.com")
 *
 * Requirements: 1.5, 1.7
 */

import { randomBytes } from 'crypto';
import { withTransaction } from '../lib/db';
import { encrypt } from '../lib/crypto';
import { PoolClient } from 'pg';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface MetaConnectParams {
  /** The Business_Profile ID to associate this integration with */
  businessProfileId: string;
}

export interface MetaConnectResult {
  /** The URL to redirect the founder to for Meta OAuth authorization */
  authorizationUrl: string;
  /** The state token stored for later validation */
  state: string;
}

export interface MetaCallbackParams {
  /** The authorization code returned by Meta */
  code: string;
  /** The state token returned by Meta (must match what we sent) */
  state: string;
}

export interface MetaCallbackResult {
  /** The Business_Profile ID that was connected */
  businessProfileId: string;
}

// ─── Custom error types ───────────────────────────────────────────────────────

export class MetaOAuthError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'MetaOAuthError';
  }
}

// ─── State management ─────────────────────────────────────────────────────────

/**
 * In-memory state store for OAuth state tokens.
 * Maps state token → { businessProfileId, createdAt }
 *
 * For production, this should be stored in Redis with a TTL.
 * For the pilot scale (10–20 founders), in-memory is acceptable.
 */
const oauthStateStore = new Map<string, { businessProfileId: string; createdAt: Date }>();

/** State tokens expire after 10 minutes */
const STATE_TTL_MS = 10 * 60 * 1000;

/**
 * Generate a cryptographically random state token and store it.
 */
function generateAndStoreState(businessProfileId: string): string {
  const state = randomBytes(32).toString('hex');
  oauthStateStore.set(state, { businessProfileId, createdAt: new Date() });
  return state;
}

/**
 * Validate and consume a state token.
 * Returns the stored data if valid, throws MetaOAuthError if invalid or expired.
 */
function validateAndConsumeState(state: string): { businessProfileId: string } {
  const stored = oauthStateStore.get(state);

  if (!stored) {
    throw new MetaOAuthError('Invalid or unknown OAuth state token', 'INVALID_STATE');
  }

  // Remove the state token immediately (one-time use)
  oauthStateStore.delete(state);

  // Check expiry
  const ageMs = Date.now() - stored.createdAt.getTime();
  if (ageMs > STATE_TTL_MS) {
    throw new MetaOAuthError('OAuth state token has expired', 'EXPIRED_STATE');
  }

  return { businessProfileId: stored.businessProfileId };
}

// ─── OAuth flow ───────────────────────────────────────────────────────────────

/** Meta Graph API version used for OAuth endpoints */
const META_API_VERSION = 'v18.0';

/** OAuth scopes required for Meta Ads data access */
const META_SCOPES = 'ads_read,ads_management';

/**
 * Initiate the Meta Ads OAuth flow.
 *
 * Generates a state token, stores it, and returns the Meta OAuth dialog URL
 * to redirect the founder to.
 *
 * @throws MetaOAuthError if required environment variables are missing
 */
export function initiateMetaOAuth(params: MetaConnectParams): MetaConnectResult {
  const { businessProfileId } = params;

  // Validate required env vars
  const appId = process.env.META_APP_ID;
  const appBaseUrl = process.env.APP_BASE_URL;

  if (!appId) {
    throw new MetaOAuthError(
      'META_APP_ID environment variable is not set',
      'MISSING_CONFIG',
    );
  }
  if (!appBaseUrl) {
    throw new MetaOAuthError(
      'APP_BASE_URL environment variable is not set',
      'MISSING_CONFIG',
    );
  }

  // Generate and store state token
  const state = generateAndStoreState(businessProfileId);

  // Build the redirect URI
  const redirectUri = `${appBaseUrl}/api/onboarding/meta/callback`;

  // Build the Meta OAuth dialog URL
  // https://www.facebook.com/v18.0/dialog/oauth?client_id=...&redirect_uri=...&scope=...&state=...
  const authorizationUrl =
    `https://www.facebook.com/${META_API_VERSION}/dialog/oauth` +
    `?client_id=${encodeURIComponent(appId)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&scope=${encodeURIComponent(META_SCOPES)}` +
    `&state=${encodeURIComponent(state)}`;

  return { authorizationUrl, state };
}

// ─── Token exchange ───────────────────────────────────────────────────────────

interface MetaTokenResponse {
  access_token: string;
  token_type: string;
}

/**
 * Exchange an authorization code for a Meta access token.
 * POSTs to `https://graph.facebook.com/v18.0/oauth/access_token`.
 *
 * @throws MetaOAuthError if the token exchange fails
 */
export async function exchangeCodeForToken(code: string): Promise<string> {
  const appId = process.env.META_APP_ID;
  const appSecret = process.env.META_APP_SECRET;
  const appBaseUrl = process.env.APP_BASE_URL;

  if (!appId || !appSecret) {
    throw new MetaOAuthError(
      'META_APP_ID and META_APP_SECRET environment variables are required',
      'MISSING_CONFIG',
    );
  }

  const redirectUri = `${appBaseUrl}/api/onboarding/meta/callback`;

  // Build the token exchange URL with query parameters
  const tokenUrl =
    `https://graph.facebook.com/${META_API_VERSION}/oauth/access_token` +
    `?client_id=${encodeURIComponent(appId)}` +
    `&client_secret=${encodeURIComponent(appSecret)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&code=${encodeURIComponent(code)}`;

  let response: Response;
  try {
    response = await fetch(tokenUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
    });
  } catch (err) {
    throw new MetaOAuthError(
      `Network error during Meta token exchange: ${err instanceof Error ? err.message : String(err)}`,
      'NETWORK_ERROR',
    );
  }

  if (!response.ok) {
    const errorText = await response.text().catch(() => 'unknown error');
    throw new MetaOAuthError(
      `Meta token exchange failed with status ${response.status}: ${errorText}`,
      'TOKEN_EXCHANGE_FAILED',
    );
  }

  let data: MetaTokenResponse;
  try {
    data = (await response.json()) as MetaTokenResponse;
  } catch {
    throw new MetaOAuthError(
      'Failed to parse Meta token exchange response as JSON',
      'INVALID_RESPONSE',
    );
  }

  if (!data.access_token) {
    throw new MetaOAuthError(
      'Meta token exchange response did not include an access_token',
      'MISSING_TOKEN',
    );
  }

  return data.access_token;
}

// ─── Database operations ──────────────────────────────────────────────────────

/**
 * Upsert the Meta Ads integration record and activate the Business_Profile.
 *
 * Runs inside a transaction to ensure atomicity:
 *  1. Upsert `integrations` row with encrypted token
 *  2. Set `is_active = true` on `business_profiles`
 */
async function storeMetaIntegration(
  businessProfileId: string,
  encryptedAccessToken: string,
): Promise<void> {
  await withTransaction(async (client: PoolClient) => {
    // Verify the business profile exists
    const profileCheck = await client.query<{ id: string }>(
      'SELECT id FROM business_profiles WHERE id = $1 LIMIT 1',
      [businessProfileId],
    );

    if (!profileCheck.rowCount || profileCheck.rowCount === 0) {
      throw new MetaOAuthError(
        `Business profile not found: ${businessProfileId}`,
        'PROFILE_NOT_FOUND',
      );
    }

    // Upsert the integration row
    await client.query(
      `INSERT INTO integrations
         (business_profile_id, source, is_connected, encrypted_access_token, updated_at)
       VALUES ($1, 'meta_ads', TRUE, $2, NOW())
       ON CONFLICT (business_profile_id, source)
       DO UPDATE SET
         is_connected = TRUE,
         encrypted_access_token = EXCLUDED.encrypted_access_token,
         is_degraded = FALSE,
         updated_at = NOW()`,
      [businessProfileId, encryptedAccessToken],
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
 * Handle the Meta OAuth callback.
 *
 * 1. Validates and consumes the state token
 * 2. Exchanges the authorization code for an access token via the Graph API
 * 3. Encrypts the access token
 * 4. Upserts the integration record and activates the Business_Profile
 *
 * @throws MetaOAuthError on any validation or exchange failure
 */
export async function handleMetaCallback(
  params: MetaCallbackParams,
): Promise<MetaCallbackResult> {
  const { code, state } = params;

  // Validate and consume the state token
  const { businessProfileId } = validateAndConsumeState(state);

  // Exchange the authorization code for an access token
  const accessToken = await exchangeCodeForToken(code);

  // Encrypt the access token before storage (Requirement 10.2)
  const encryptedAccessToken = encrypt(accessToken);

  // Store the integration and activate the Business_Profile
  await storeMetaIntegration(businessProfileId, encryptedAccessToken);

  return { businessProfileId };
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
