/**
 * Razorpay OAuth Service
 *
 * Implements the Razorpay OAuth 2.0 flow using the official `razorpay` npm SDK.
 *
 * Flow:
 *  1. GET /api/onboarding/razorpay/connect
 *     - Accepts `businessProfileId` as a query param
 *     - Generates a random `state` token that encodes the businessProfileId
 *     - Redirects to Razorpay's OAuth authorization URL
 *
 *  2. GET /api/onboarding/razorpay/callback
 *     - Validates the `state` parameter
 *     - Exchanges the `code` for an access token via the Razorpay SDK
 *     - Encrypts the access token and refresh token using AES-256-GCM
 *     - Upserts a row in the `integrations` table
 *     - Sets `is_active = true` on the `business_profiles` row
 *
 * Environment variables required:
 *   RAZORPAY_KEY_ID      — Razorpay app client ID (partner key)
 *   RAZORPAY_KEY_SECRET  — Razorpay app client secret
 *   APP_BASE_URL         — base URL of this application (e.g. "https://app.founderos.com")
 *
 * Requirements: 1.4, 1.7
 */

import { randomBytes } from 'crypto';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const OAuthTokenClient = require('razorpay/dist/oAuthTokenClient');
import { withTransaction } from '../lib/db';
import { encrypt } from '../lib/crypto';
import { PoolClient } from 'pg';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface RazorpayConnectParams {
  /** The Business_Profile ID to associate this integration with */
  businessProfileId: string;
}

export interface RazorpayConnectResult {
  /** The URL to redirect the founder to for Razorpay OAuth authorization */
  authorizationUrl: string;
  /** The state token stored for later validation */
  state: string;
}

export interface RazorpayCallbackParams {
  /** The authorization code returned by Razorpay */
  code: string;
  /** The state token returned by Razorpay (must match what we sent) */
  state: string;
}

export interface RazorpayCallbackResult {
  /** The Business_Profile ID that was connected */
  businessProfileId: string;
}

// ─── Custom error types ───────────────────────────────────────────────────────

export class RazorpayOAuthError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'RazorpayOAuthError';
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
 * Returns the stored data if valid, throws RazorpayOAuthError if invalid or expired.
 */
function validateAndConsumeState(state: string): { businessProfileId: string } {
  const stored = oauthStateStore.get(state);

  if (!stored) {
    throw new RazorpayOAuthError('Invalid or unknown OAuth state token', 'INVALID_STATE');
  }

  // Remove the state token immediately (one-time use)
  oauthStateStore.delete(state);

  // Check expiry
  const ageMs = Date.now() - stored.createdAt.getTime();
  if (ageMs > STATE_TTL_MS) {
    throw new RazorpayOAuthError('OAuth state token has expired', 'EXPIRED_STATE');
  }

  return { businessProfileId: stored.businessProfileId };
}

// ─── OAuth flow ───────────────────────────────────────────────────────────────

/**
 * Initiate the Razorpay OAuth flow.
 *
 * Generates a state token, stores it, and returns the Razorpay authorization URL
 * to redirect the founder to.
 *
 * @throws RazorpayOAuthError if required environment variables are missing
 */
export function initiateRazorpayOAuth(params: RazorpayConnectParams): RazorpayConnectResult {
  const { businessProfileId } = params;

  // Validate required env vars
  const clientId = process.env.RAZORPAY_KEY_ID;
  const appBaseUrl = process.env.APP_BASE_URL;

  if (!clientId) {
    throw new RazorpayOAuthError(
      'RAZORPAY_KEY_ID environment variable is not set',
      'MISSING_CONFIG',
    );
  }
  if (!appBaseUrl) {
    throw new RazorpayOAuthError(
      'APP_BASE_URL environment variable is not set',
      'MISSING_CONFIG',
    );
  }

  // Generate and store state token
  const state = generateAndStoreState(businessProfileId);

  // Build the redirect URI
  const redirectUri = `${appBaseUrl}/api/onboarding/razorpay/callback`;

  // Use the Razorpay SDK's OAuthTokenClient to generate the authorization URL
  const oauthClient = new OAuthTokenClient();
  const authorizationUrl = oauthClient.generateAuthUrl({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'read_only',
    state,
  });

  return { authorizationUrl, state };
}

// ─── Token exchange ───────────────────────────────────────────────────────────

interface RazorpayTokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  public_token: string;
  razorpay_account_id: string;
}

/**
 * Exchange an authorization code for a Razorpay access token.
 * Uses the Razorpay SDK's OAuthTokenClient.
 *
 * @throws RazorpayOAuthError if the token exchange fails
 */
async function exchangeCodeForToken(code: string): Promise<RazorpayTokenResponse> {
  const clientId = process.env.RAZORPAY_KEY_ID;
  const clientSecret = process.env.RAZORPAY_KEY_SECRET;
  const appBaseUrl = process.env.APP_BASE_URL;

  if (!clientId || !clientSecret) {
    throw new RazorpayOAuthError(
      'RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET environment variables are required',
      'MISSING_CONFIG',
    );
  }

  const redirectUri = `${appBaseUrl}/api/onboarding/razorpay/callback`;

  const oauthClient = new OAuthTokenClient();

  let tokenResponse: RazorpayTokenResponse;
  try {
    tokenResponse = await oauthClient.getAccessToken({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
      code,
    });
  } catch (err) {
    throw new RazorpayOAuthError(
      `Razorpay token exchange failed: ${err instanceof Error ? err.message : String(err)}`,
      'TOKEN_EXCHANGE_FAILED',
    );
  }

  if (!tokenResponse.access_token) {
    throw new RazorpayOAuthError(
      'Razorpay token exchange response did not include an access_token',
      'MISSING_TOKEN',
    );
  }

  return tokenResponse;
}

// ─── Database operations ──────────────────────────────────────────────────────

/**
 * Upsert the Razorpay integration record and activate the Business_Profile.
 *
 * Runs inside a transaction to ensure atomicity:
 *  1. Upsert `integrations` row with encrypted tokens and expiry
 *  2. Set `is_active = true` on `business_profiles`
 */
async function storeRazorpayIntegration(
  businessProfileId: string,
  encryptedAccessToken: string,
  encryptedRefreshToken: string | null,
  tokenExpiresAt: Date | null,
): Promise<void> {
  await withTransaction(async (client: PoolClient) => {
    // Verify the business profile exists
    const profileCheck = await client.query<{ id: string }>(
      'SELECT id FROM business_profiles WHERE id = $1 LIMIT 1',
      [businessProfileId],
    );

    if (!profileCheck.rowCount || profileCheck.rowCount === 0) {
      throw new RazorpayOAuthError(
        `Business profile not found: ${businessProfileId}`,
        'PROFILE_NOT_FOUND',
      );
    }

    // Upsert the integration row
    await client.query(
      `INSERT INTO integrations
         (business_profile_id, source, is_connected, encrypted_access_token,
          encrypted_refresh_token, token_expires_at, updated_at)
       VALUES ($1, 'razorpay', TRUE, $2, $3, $4, NOW())
       ON CONFLICT (business_profile_id, source)
       DO UPDATE SET
         is_connected = TRUE,
         encrypted_access_token = EXCLUDED.encrypted_access_token,
         encrypted_refresh_token = EXCLUDED.encrypted_refresh_token,
         token_expires_at = EXCLUDED.token_expires_at,
         is_degraded = FALSE,
         updated_at = NOW()`,
      [businessProfileId, encryptedAccessToken, encryptedRefreshToken, tokenExpiresAt],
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
 * Handle the Razorpay OAuth callback.
 *
 * 1. Validates and consumes the state token
 * 2. Exchanges the authorization code for an access token
 * 3. Encrypts the access token and refresh token
 * 4. Upserts the integration record and activates the Business_Profile
 *
 * @throws RazorpayOAuthError on any validation or exchange failure
 */
export async function handleRazorpayCallback(
  params: RazorpayCallbackParams,
): Promise<RazorpayCallbackResult> {
  const { code, state } = params;

  // Validate and consume the state token
  const { businessProfileId } = validateAndConsumeState(state);

  // Exchange the authorization code for an access token
  const tokenResponse = await exchangeCodeForToken(code);

  // Encrypt the access token before storage (Requirement 10.2)
  const encryptedAccessToken = encrypt(tokenResponse.access_token);

  // Encrypt the refresh token if present
  const encryptedRefreshToken = tokenResponse.refresh_token
    ? encrypt(tokenResponse.refresh_token)
    : null;

  // Compute token expiry timestamp if expires_in is provided
  const tokenExpiresAt =
    tokenResponse.expires_in && tokenResponse.expires_in > 0
      ? new Date(Date.now() + tokenResponse.expires_in * 1000)
      : null;

  // Store the integration and activate the Business_Profile
  await storeRazorpayIntegration(
    businessProfileId,
    encryptedAccessToken,
    encryptedRefreshToken,
    tokenExpiresAt,
  );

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
