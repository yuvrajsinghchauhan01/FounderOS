/**
 * Google Sheets Connection Service
 *
 * Implements the Google Sheets integration for the FounderOS pilot.
 * For the pilot, we accept publicly shareable Google Sheets links and
 * validate read access using the Google Sheets API with an API key.
 *
 * Flow:
 *  1. POST /api/onboarding/google-sheets/connect
 *     - Accepts `businessProfileId` and `sheetUrl` in the request body
 *     - Validates the URL format (must be a valid Google Sheets URL)
 *     - Extracts the spreadsheet ID from the URL
 *     - Validates read access by fetching sheet metadata via the Sheets API
 *     - Stores the sheet URL in the `integrations` table
 *     - Sets `is_active = true` on the Business_Profile
 *
 * Environment variables required:
 *   GOOGLE_API_KEY  — Google API key with Sheets API access enabled
 *                     (used for reading publicly shared sheets without OAuth)
 *
 * Note: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are available for future
 * OAuth-based flows but are not required for the pilot's public-link approach.
 *
 * Requirements: 1.6, 1.7
 */

import { withTransaction } from '../lib/db';
import { PoolClient } from 'pg';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface GoogleSheetsConnectParams {
  /** The Business_Profile ID to associate this integration with */
  businessProfileId: string;
  /** The shareable Google Sheets URL */
  sheetUrl: string;
}

export interface GoogleSheetsConnectResult {
  /** The Business_Profile ID that was connected */
  businessProfileId: string;
}

// ─── Custom error types ───────────────────────────────────────────────────────

export class GoogleSheetsError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'GoogleSheetsError';
  }
}

// ─── URL validation ───────────────────────────────────────────────────────────

/**
 * Google Sheets URL pattern.
 * Matches URLs of the form:
 *   https://docs.google.com/spreadsheets/d/{spreadsheetId}/...
 */
const SHEETS_URL_PATTERN =
  /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]+)(\/.*)?$/;

/**
 * Validate that a URL is a valid Google Sheets shareable link and extract
 * the spreadsheet ID.
 *
 * @returns The spreadsheet ID if valid
 * @throws GoogleSheetsError if the URL is not a valid Google Sheets URL
 */
export function extractSpreadsheetId(sheetUrl: string): string {
  const match = SHEETS_URL_PATTERN.exec(sheetUrl);
  if (!match) {
    throw new GoogleSheetsError(
      `Invalid Google Sheets URL: "${sheetUrl}". ` +
        'URL must match the pattern: https://docs.google.com/spreadsheets/d/{spreadsheetId}/...',
      'INVALID_URL',
    );
  }
  return match[1];
}

// ─── Sheet access validation ──────────────────────────────────────────────────

/**
 * Validate that the Google Sheet is publicly readable by attempting to fetch
 * its metadata using the Google Sheets API.
 *
 * For the pilot, sheets must be shared with "Anyone with the link can view"
 * access. We use an API key (no OAuth required) to read public sheets.
 *
 * @throws GoogleSheetsError if the sheet is not accessible or the API key is missing
 */
export async function validateSheetReadAccess(spreadsheetId: string): Promise<void> {
  const apiKey = process.env.GOOGLE_API_KEY;

  if (!apiKey) {
    throw new GoogleSheetsError(
      'GOOGLE_API_KEY environment variable is not set',
      'MISSING_CONFIG',
    );
  }

  // Lazy-load googleapis to avoid loading the heavy library at module init time.
  // This also makes the dependency injectable for testing via moduleNameMapper.
  const { google } = await import('googleapis');
  const sheets = google.sheets({ version: 'v4', auth: apiKey });

  try {
    await sheets.spreadsheets.get({
      spreadsheetId,
      fields: 'spreadsheetId,properties.title',
    });
  } catch (err: unknown) {
    // Inspect the error to determine the appropriate response
    const error = err as { code?: number; status?: number; message?: string };
    const statusCode = error.code ?? error.status;

    if (statusCode === 403 || statusCode === 401) {
      throw new GoogleSheetsError(
        'The Google Sheet is not publicly accessible. ' +
          'Please share the sheet with "Anyone with the link can view" access and try again.',
        'NOT_ACCESSIBLE',
      );
    }

    if (statusCode === 404) {
      throw new GoogleSheetsError(
        'The Google Sheet was not found. Please check the URL and try again.',
        'NOT_FOUND',
      );
    }

    throw new GoogleSheetsError(
      `Failed to validate Google Sheet access: ${error.message ?? String(err)}`,
      'VALIDATION_FAILED',
    );
  }
}

// ─── Database operations ──────────────────────────────────────────────────────

/**
 * Upsert the Google Sheets integration record and activate the Business_Profile.
 *
 * Runs inside a transaction to ensure atomicity:
 *  1. Verify the business profile exists
 *  2. Upsert `integrations` row with sheet URL
 *  3. Set `is_active = true` on `business_profiles` (Requirement 1.7)
 */
async function storeGoogleSheetsIntegration(
  businessProfileId: string,
  sheetUrl: string,
): Promise<void> {
  await withTransaction(async (client: PoolClient) => {
    // Verify the business profile exists
    const profileCheck = await client.query<{ id: string }>(
      'SELECT id FROM business_profiles WHERE id = $1 LIMIT 1',
      [businessProfileId],
    );

    if (!profileCheck.rowCount || profileCheck.rowCount === 0) {
      throw new GoogleSheetsError(
        `Business profile not found: ${businessProfileId}`,
        'PROFILE_NOT_FOUND',
      );
    }

    // Upsert the integration row
    await client.query(
      `INSERT INTO integrations
         (business_profile_id, source, is_connected, sheet_url, updated_at)
       VALUES ($1, 'google_sheets', TRUE, $2, NOW())
       ON CONFLICT (business_profile_id, source)
       DO UPDATE SET
         is_connected = TRUE,
         sheet_url = EXCLUDED.sheet_url,
         is_degraded = FALSE,
         updated_at = NOW()`,
      [businessProfileId, sheetUrl],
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

// ─── Main connect handler ─────────────────────────────────────────────────────

/**
 * Connect a Google Sheet to a Business_Profile.
 *
 * 1. Validates the sheet URL format and extracts the spreadsheet ID
 * 2. Validates read access by fetching sheet metadata via the Sheets API
 * 3. Stores the sheet URL in the `integrations` table
 * 4. Sets `is_active = true` on the Business_Profile
 *
 * @throws GoogleSheetsError on any validation or storage failure
 */
export async function connectGoogleSheet(
  params: GoogleSheetsConnectParams,
): Promise<GoogleSheetsConnectResult> {
  const { businessProfileId, sheetUrl } = params;

  // Validate URL format and extract spreadsheet ID
  const spreadsheetId = extractSpreadsheetId(sheetUrl);

  // Validate read access via the Sheets API
  await validateSheetReadAccess(spreadsheetId);

  // Store the integration and activate the Business_Profile
  await storeGoogleSheetsIntegration(businessProfileId, sheetUrl);

  return { businessProfileId };
}
