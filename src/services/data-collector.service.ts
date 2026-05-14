/**
 * Data Collector Service
 *
 * Implements the data-pull operations for each connected integration.
 * Each pull function:
 *  1. Looks up the integration record for the given Business_Profile
 *  2. Decrypts the stored access token
 *  3. Fetches data from the third-party API
 *  4. Stores the raw response in `raw_data_pulls`
 *  5. Updates `integrations.last_pull_at` and `last_pull_status`
 *
 * On failure after all BullMQ retries, the caller (worker) is responsible
 * for marking `is_degraded = true` and notifying the Alert Engine.
 *
 * Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7
 */

import { query, withTransaction } from '../lib/db';
import { decrypt } from '../lib/crypto';
import { PullResult } from '../types/index';
import { PoolClient } from 'pg';

// ─── Types ────────────────────────────────────────────────────────────────────

interface IntegrationRow {
  id: string;
  encrypted_access_token: string | null;
  shop_domain: string | null;
  sheet_url: string | null;
  is_connected: boolean;
}

interface ShopifyOrdersResponse {
  orders: unknown[];
}

interface ShopifyProductsResponse {
  products: unknown[];
}

interface RazorpayPaymentsResponse {
  items: unknown[];
  count: number;
}

interface MetaAdAccountsResponse {
  data: unknown[];
}

// ─── Shopify Pull ─────────────────────────────────────────────────────────────

/**
 * Pull orders and product inventory from Shopify Admin API for the given
 * Business_Profile, then store the combined raw response in `raw_data_pulls`.
 *
 * @param businessProfileId - UUID of the Business_Profile to pull data for
 * @returns PullResult indicating success/failure and number of records stored
 * @throws Error if the integration is not found, not connected, or the API call fails
 *
 * Requirements: 2.1, 2.5, 2.6, 2.7
 */
export async function pullShopify(businessProfileId: string): Promise<PullResult> {
  const pullStartedAt = new Date();

  // ── 1. Look up the integration record ──────────────────────────────────────
  const integrationResult = await query<IntegrationRow>(
    `SELECT id, encrypted_access_token, shop_domain, sheet_url, is_connected
     FROM integrations
     WHERE business_profile_id = $1
       AND source = 'shopify'
     LIMIT 1`,
    [businessProfileId],
  );

  if (!integrationResult.rowCount || integrationResult.rowCount === 0) {
    throw new Error(
      `No Shopify integration found for business profile: ${businessProfileId}`,
    );
  }

  const integration = integrationResult.rows[0];

  if (!integration.is_connected) {
    throw new Error(
      `Shopify integration is not connected for business profile: ${businessProfileId}`,
    );
  }

  if (!integration.encrypted_access_token) {
    throw new Error(
      `Shopify integration has no access token for business profile: ${businessProfileId}`,
    );
  }

  if (!integration.shop_domain) {
    throw new Error(
      `Shopify integration has no shop domain for business profile: ${businessProfileId}`,
    );
  }

  // ── 2. Decrypt the access token ────────────────────────────────────────────
  const accessToken = decrypt(integration.encrypted_access_token);
  const shopDomain = integration.shop_domain;

  // ── 3. Fetch orders from Shopify Admin API ─────────────────────────────────
  const ordersUrl = `https://${shopDomain}/admin/api/2024-01/orders.json?status=any&limit=250`;
  const productsUrl = `https://${shopDomain}/admin/api/2024-01/products.json?limit=250`;

  const headers = {
    'X-Shopify-Access-Token': accessToken,
    'Content-Type': 'application/json',
  };

  let ordersData: ShopifyOrdersResponse;
  let productsData: ShopifyProductsResponse;

  const ordersResponse = await fetch(ordersUrl, { headers });
  if (!ordersResponse.ok) {
    throw new Error(
      `Shopify orders API returned ${ordersResponse.status} for shop ${shopDomain}`,
    );
  }
  ordersData = (await ordersResponse.json()) as ShopifyOrdersResponse;

  // ── 4. Fetch products/inventory from Shopify Admin API ─────────────────────
  const productsResponse = await fetch(productsUrl, { headers });
  if (!productsResponse.ok) {
    throw new Error(
      `Shopify products API returned ${productsResponse.status} for shop ${shopDomain}`,
    );
  }
  productsData = (await productsResponse.json()) as ShopifyProductsResponse;

  // ── 5 & 6. Store raw response and update integration status ────────────────
  const orders = ordersData.orders ?? [];
  const products = productsData.products ?? [];
  const recordCount = orders.length + products.length;

  const combinedData = {
    orders,
    products,
    pulledAt: pullStartedAt.toISOString(),
  };

  await withTransaction(async (client: PoolClient) => {
    // Store raw data pull
    await client.query(
      `INSERT INTO raw_data_pulls
         (business_profile_id, source, pulled_at, data, record_count)
       VALUES ($1, 'shopify', $2, $3, $4)`,
      [businessProfileId, pullStartedAt, JSON.stringify(combinedData), recordCount],
    );

    // Update integration last_pull_at and last_pull_status
    await client.query(
      `UPDATE integrations
       SET last_pull_at = NOW(),
           last_pull_status = 'success',
           is_degraded = FALSE,
           updated_at = NOW()
       WHERE business_profile_id = $1
         AND source = 'shopify'`,
      [businessProfileId],
    );
  });

  return {
    success: true,
    recordsStored: recordCount,
    failedAfterRetries: false,
    source: 'shopify',
    timestamp: pullStartedAt,
  };
}

/**
 * Mark the Shopify integration as degraded after all retries have been exhausted.
 * Sets `is_degraded = true` and `last_pull_status = 'failed'` on the integration row.
 *
 * Requirements: 2.7
 */
export async function markShopifyDegraded(businessProfileId: string): Promise<void> {
  await query(
    `UPDATE integrations
     SET is_degraded = TRUE,
         last_pull_status = 'failed',
         updated_at = NOW()
     WHERE business_profile_id = $1
       AND source = 'shopify'`,
    [businessProfileId],
  );
}

// ─── Razorpay Pull ────────────────────────────────────────────────────────────

/**
 * Pull payment transactions from the Razorpay API for the given
 * Business_Profile, then store the raw response in `raw_data_pulls`.
 *
 * Uses the stored encrypted access token (per-profile OAuth token) for
 * authentication via Basic auth: `token:` (empty password).
 *
 * @param businessProfileId - UUID of the Business_Profile to pull data for
 * @returns PullResult indicating success/failure and number of records stored
 * @throws Error if the integration is not found, not connected, or the API call fails
 *
 * Requirements: 2.2, 2.5, 2.6, 2.7
 */
export async function pullRazorpay(businessProfileId: string): Promise<PullResult> {
  const pullStartedAt = new Date();

  // ── 1. Look up the integration record ──────────────────────────────────────
  const integrationResult = await query<IntegrationRow>(
    `SELECT id, encrypted_access_token, shop_domain, sheet_url, is_connected
     FROM integrations
     WHERE business_profile_id = $1
       AND source = 'razorpay'
     LIMIT 1`,
    [businessProfileId],
  );

  if (!integrationResult.rowCount || integrationResult.rowCount === 0) {
    throw new Error(
      `No Razorpay integration found for business profile: ${businessProfileId}`,
    );
  }

  const integration = integrationResult.rows[0];

  if (!integration.is_connected) {
    throw new Error(
      `Razorpay integration is not connected for business profile: ${businessProfileId}`,
    );
  }

  if (!integration.encrypted_access_token) {
    throw new Error(
      `Razorpay integration has no access token for business profile: ${businessProfileId}`,
    );
  }

  // ── 2. Decrypt the access token ────────────────────────────────────────────
  const accessToken = decrypt(integration.encrypted_access_token);

  // ── 3. Fetch payments from Razorpay API ────────────────────────────────────
  // Use a 24-hour lookback window (unix timestamp from 24h ago)
  const fromTimestamp = Math.floor((Date.now() - 24 * 60 * 60 * 1000) / 1000);
  const paymentsUrl = `https://api.razorpay.com/v1/payments?count=100&from=${fromTimestamp}`;

  // Basic auth: access_token as username, empty password
  const credentials = Buffer.from(`${accessToken}:`).toString('base64');

  const paymentsResponse = await fetch(paymentsUrl, {
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/json',
    },
  });

  if (!paymentsResponse.ok) {
    throw new Error(
      `Razorpay payments API returned ${paymentsResponse.status} for profile ${businessProfileId}`,
    );
  }

  const paymentsData = (await paymentsResponse.json()) as RazorpayPaymentsResponse;

  // ── 4. Store raw response and update integration status ────────────────────
  const payments = paymentsData.items ?? [];
  const recordCount = payments.length;

  const combinedData = {
    payments,
    count: paymentsData.count ?? recordCount,
    pulledAt: pullStartedAt.toISOString(),
  };

  await withTransaction(async (client: PoolClient) => {
    // Store raw data pull
    await client.query(
      `INSERT INTO raw_data_pulls
         (business_profile_id, source, pulled_at, data, record_count)
       VALUES ($1, 'razorpay', $2, $3, $4)`,
      [businessProfileId, pullStartedAt, JSON.stringify(combinedData), recordCount],
    );

    // Update integration last_pull_at and last_pull_status
    await client.query(
      `UPDATE integrations
       SET last_pull_at = NOW(),
           last_pull_status = 'success',
           is_degraded = FALSE,
           updated_at = NOW()
       WHERE business_profile_id = $1
         AND source = 'razorpay'`,
      [businessProfileId],
    );
  });

  return {
    success: true,
    recordsStored: recordCount,
    failedAfterRetries: false,
    source: 'razorpay',
    timestamp: pullStartedAt,
  };
}

/**
 * Mark the Razorpay integration as degraded after all retries have been exhausted.
 * Sets `is_degraded = true` and `last_pull_status = 'failed'` on the integration row.
 *
 * Requirements: 2.7
 */
export async function markRazorpayDegraded(businessProfileId: string): Promise<void> {
  await query(
    `UPDATE integrations
     SET is_degraded = TRUE,
         last_pull_status = 'failed',
         updated_at = NOW()
     WHERE business_profile_id = $1
       AND source = 'razorpay'`,
    [businessProfileId],
  );
}

// ─── Meta Ads Pull ────────────────────────────────────────────────────────────

/**
 * Pull campaign spend, impressions, and ROAS from the Meta Marketing API
 * for the given Business_Profile, then store the raw response in `raw_data_pulls`.
 *
 * @param businessProfileId - UUID of the Business_Profile to pull data for
 * @returns PullResult indicating success/failure and number of records stored
 * @throws Error if the integration is not found, not connected, or the API call fails
 *
 * Requirements: 2.3, 2.5, 2.6, 2.7
 */
export async function pullMetaAds(businessProfileId: string): Promise<PullResult> {
  const pullStartedAt = new Date();

  // ── 1. Look up the integration record ──────────────────────────────────────
  const integrationResult = await query<IntegrationRow>(
    `SELECT id, encrypted_access_token, shop_domain, sheet_url, is_connected
     FROM integrations
     WHERE business_profile_id = $1
       AND source = 'meta_ads'
     LIMIT 1`,
    [businessProfileId],
  );

  if (!integrationResult.rowCount || integrationResult.rowCount === 0) {
    throw new Error(
      `No Meta Ads integration found for business profile: ${businessProfileId}`,
    );
  }

  const integration = integrationResult.rows[0];

  if (!integration.is_connected) {
    throw new Error(
      `Meta Ads integration is not connected for business profile: ${businessProfileId}`,
    );
  }

  if (!integration.encrypted_access_token) {
    throw new Error(
      `Meta Ads integration has no access token for business profile: ${businessProfileId}`,
    );
  }

  // ── 2. Decrypt the access token ────────────────────────────────────────────
  const accessToken = decrypt(integration.encrypted_access_token);

  // ── 3. Fetch ad accounts and insights from Meta Marketing API ──────────────
  const metaApiUrl =
    `https://graph.facebook.com/v18.0/me/adaccounts` +
    `?fields=id,name,insights{spend,impressions,actions}` +
    `&access_token=${encodeURIComponent(accessToken)}`;

  const metaResponse = await fetch(metaApiUrl, {
    headers: {
      Accept: 'application/json',
    },
  });

  if (!metaResponse.ok) {
    throw new Error(
      `Meta Marketing API returned ${metaResponse.status} for profile ${businessProfileId}`,
    );
  }

  const metaData = (await metaResponse.json()) as MetaAdAccountsResponse;

  // ── 4. Store raw response and update integration status ────────────────────
  const adAccounts = metaData.data ?? [];
  const recordCount = adAccounts.length;

  const combinedData = {
    adAccounts,
    pulledAt: pullStartedAt.toISOString(),
  };

  await withTransaction(async (client: PoolClient) => {
    // Store raw data pull
    await client.query(
      `INSERT INTO raw_data_pulls
         (business_profile_id, source, pulled_at, data, record_count)
       VALUES ($1, 'meta_ads', $2, $3, $4)`,
      [businessProfileId, pullStartedAt, JSON.stringify(combinedData), recordCount],
    );

    // Update integration last_pull_at and last_pull_status
    await client.query(
      `UPDATE integrations
       SET last_pull_at = NOW(),
           last_pull_status = 'success',
           is_degraded = FALSE,
           updated_at = NOW()
       WHERE business_profile_id = $1
         AND source = 'meta_ads'`,
      [businessProfileId],
    );
  });

  return {
    success: true,
    recordsStored: recordCount,
    failedAfterRetries: false,
    source: 'meta_ads',
    timestamp: pullStartedAt,
  };
}

/**
 * Mark the Meta Ads integration as degraded after all retries have been exhausted.
 * Sets `is_degraded = true` and `last_pull_status = 'failed'` on the integration row.
 *
 * Requirements: 2.7
 */
export async function markMetaDegraded(businessProfileId: string): Promise<void> {
  await query(
    `UPDATE integrations
     SET is_degraded = TRUE,
         last_pull_status = 'failed',
         updated_at = NOW()
     WHERE business_profile_id = $1
       AND source = 'meta_ads'`,
    [businessProfileId],
  );
}

// ─── Google Sheets Pull ───────────────────────────────────────────────────────

/**
 * Pull rows from the linked Google Sheet for the given Business_Profile,
 * then store the raw response in `raw_data_pulls`.
 *
 * Uses the `googleapis` library with the `GOOGLE_API_KEY` env var for
 * authentication (public sheets only — no OAuth required for the pilot).
 *
 * @param businessProfileId - UUID of the Business_Profile to pull data for
 * @returns PullResult indicating success/failure and number of records stored
 * @throws Error if the integration is not found, not connected, or the API call fails
 *
 * Requirements: 2.4, 2.5, 2.6, 2.7
 */
export async function pullGoogleSheets(businessProfileId: string): Promise<PullResult> {
  const pullStartedAt = new Date();

  // ── 1. Look up the integration record ──────────────────────────────────────
  const integrationResult = await query<IntegrationRow>(
    `SELECT id, encrypted_access_token, shop_domain, sheet_url, is_connected
     FROM integrations
     WHERE business_profile_id = $1
       AND source = 'google_sheets'
     LIMIT 1`,
    [businessProfileId],
  );

  if (!integrationResult.rowCount || integrationResult.rowCount === 0) {
    throw new Error(
      `No Google Sheets integration found for business profile: ${businessProfileId}`,
    );
  }

  const integration = integrationResult.rows[0];

  if (!integration.is_connected) {
    throw new Error(
      `Google Sheets integration is not connected for business profile: ${businessProfileId}`,
    );
  }

  if (!integration.sheet_url) {
    throw new Error(
      `Google Sheets integration has no sheet URL for business profile: ${businessProfileId}`,
    );
  }

  // ── 2. Extract spreadsheet ID from the stored URL ──────────────────────────
  const sheetsUrlPattern =
    /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]+)(\/.*)?$/;
  const match = sheetsUrlPattern.exec(integration.sheet_url);
  if (!match) {
    throw new Error(
      `Invalid Google Sheets URL stored for business profile: ${businessProfileId}`,
    );
  }
  const spreadsheetId = match[1];

  // ── 3. Validate API key ────────────────────────────────────────────────────
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    throw new Error('GOOGLE_API_KEY environment variable is not set');
  }

  // ── 4. Fetch sheet data via googleapis ─────────────────────────────────────
  const { google } = await import('googleapis');
  const sheets = google.sheets({ version: 'v4', auth: apiKey });

  // First, get the spreadsheet metadata to find the first sheet name
  const spreadsheetMeta = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties.title',
  });

  const sheetTitle =
    spreadsheetMeta.data.sheets?.[0]?.properties?.title ?? 'Sheet1';

  // Fetch all rows from the first sheet
  const valuesResponse = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: sheetTitle,
  });

  const rows = valuesResponse.data.values ?? [];
  const recordCount = Math.max(0, rows.length - 1); // subtract header row

  const combinedData = {
    spreadsheetId,
    sheetTitle,
    rows,
    rowCount: rows.length,
    pulledAt: pullStartedAt.toISOString(),
  };

  // ── 5. Store raw response and update integration status ────────────────────
  await withTransaction(async (client: PoolClient) => {
    // Store raw data pull
    await client.query(
      `INSERT INTO raw_data_pulls
         (business_profile_id, source, pulled_at, data, record_count)
       VALUES ($1, 'google_sheets', $2, $3, $4)`,
      [businessProfileId, pullStartedAt, JSON.stringify(combinedData), recordCount],
    );

    // Update integration last_pull_at and last_pull_status
    await client.query(
      `UPDATE integrations
       SET last_pull_at = NOW(),
           last_pull_status = 'success',
           is_degraded = FALSE,
           updated_at = NOW()
       WHERE business_profile_id = $1
         AND source = 'google_sheets'`,
      [businessProfileId],
    );
  });

  return {
    success: true,
    recordsStored: recordCount,
    failedAfterRetries: false,
    source: 'google_sheets',
    timestamp: pullStartedAt,
  };
}

/**
 * Mark the Google Sheets integration as degraded after all retries have been exhausted.
 * Sets `is_degraded = true` and `last_pull_status = 'failed'` on the integration row.
 *
 * Requirements: 2.7
 */
export async function markSheetsDegraded(businessProfileId: string): Promise<void> {
  await query(
    `UPDATE integrations
     SET is_degraded = TRUE,
         last_pull_status = 'failed',
         updated_at = NOW()
     WHERE business_profile_id = $1
       AND source = 'google_sheets'`,
    [businessProfileId],
  );
}
