/**
 * Onboarding Service — business logic for founder registration.
 *
 * Responsibilities:
 *  - Validate required registration fields
 *  - Reject duplicate WhatsApp numbers (409)
 *  - Atomically create a `business_profiles` row and an initial `subscriptions`
 *    row (trial, 30-day window) inside a single transaction
 *  - Enqueue a welcome WhatsApp message via the welcomeMessageQueue stub
 *
 * Requirements: 1.1, 1.2, 1.8, 1.9, 8.1
 */

import { PoolClient } from 'pg';
import { withTransaction } from '../lib/db';
import { welcomeMessageQueue } from '../lib/queues';
import { BusinessProfile } from '../types/index';

// ─── Input / Output types ─────────────────────────────────────────────────────

export interface RegisterInput {
  founderName: string;
  whatsappNumber: string;
  businessName: string;
  businessCategory: string;
}

export interface RegisterResult {
  businessProfile: BusinessProfile;
}

// ─── Validation ───────────────────────────────────────────────────────────────

export interface ValidationError {
  field: string;
  message: string;
}

/**
 * Validate the registration payload.
 * Returns an array of validation errors; empty array means valid.
 */
export function validateRegisterInput(input: Partial<RegisterInput>): ValidationError[] {
  const errors: ValidationError[] = [];

  if (!input.founderName || input.founderName.trim() === '') {
    errors.push({ field: 'founderName', message: 'Founder name is required' });
  }

  if (!input.whatsappNumber || input.whatsappNumber.trim() === '') {
    errors.push({ field: 'whatsappNumber', message: 'WhatsApp number is required' });
  } else if (!/^\+?[1-9]\d{6,14}$/.test(input.whatsappNumber.trim())) {
    errors.push({
      field: 'whatsappNumber',
      message: 'WhatsApp number must be a valid international phone number',
    });
  }

  if (!input.businessName || input.businessName.trim() === '') {
    errors.push({ field: 'businessName', message: 'Business name is required' });
  }

  if (!input.businessCategory || input.businessCategory.trim() === '') {
    errors.push({ field: 'businessCategory', message: 'Business category is required' });
  }

  return errors;
}

// ─── Custom error types ───────────────────────────────────────────────────────

export class DuplicateWhatsAppError extends Error {
  constructor(whatsappNumber: string) {
    super(`WhatsApp number already registered: ${whatsappNumber}`);
    this.name = 'DuplicateWhatsAppError';
  }
}

export class ValidationFailedError extends Error {
  public readonly errors: ValidationError[];

  constructor(errors: ValidationError[]) {
    super('Validation failed');
    this.name = 'ValidationFailedError';
    this.errors = errors;
  }
}

// ─── Row types returned from the DB ──────────────────────────────────────────

interface BusinessProfileRow {
  id: string;
  founder_name: string;
  whatsapp_number: string;
  business_name: string;
  business_category: string;
  is_active: boolean;
  is_suspended: boolean;
  trial_start_date: Date | null;
  trial_end_date: Date | null;
  created_at: Date;
  updated_at: Date;
}

// ─── Service function ─────────────────────────────────────────────────────────

/**
 * Register a new founder.
 *
 * 1. Validates the input fields.
 * 2. Checks for a duplicate WhatsApp number.
 * 3. Atomically inserts `business_profiles` + `subscriptions` rows.
 * 4. Enqueues a welcome WhatsApp message.
 *
 * Throws:
 *  - `ValidationFailedError`  when required fields are missing or invalid
 *  - `DuplicateWhatsAppError` when the WhatsApp number is already registered
 */
export async function registerFounder(input: Partial<RegisterInput>): Promise<RegisterResult> {
  // 1. Validate input
  const errors = validateRegisterInput(input);
  if (errors.length > 0) {
    throw new ValidationFailedError(errors);
  }

  // Safe to cast — validation guarantees all fields are present and non-empty
  const safeInput = input as RegisterInput;
  const founderName = safeInput.founderName.trim();
  const whatsappNumber = safeInput.whatsappNumber.trim();
  const businessName = safeInput.businessName.trim();
  const businessCategory = safeInput.businessCategory.trim();

  const result = await withTransaction(async (client: PoolClient) => {
    // 2. Check for duplicate WhatsApp number
    const dupCheck = await client.query<{ id: string }>(
      'SELECT id FROM business_profiles WHERE whatsapp_number = $1 LIMIT 1',
      [whatsappNumber],
    );
    if (dupCheck.rowCount && dupCheck.rowCount > 0) {
      throw new DuplicateWhatsAppError(whatsappNumber);
    }

    // 3a. Insert business_profiles row
    const trialStartDate = new Date();
    const trialEndDate = new Date(trialStartDate);
    trialEndDate.setDate(trialEndDate.getDate() + 30);

    const profileResult = await client.query<BusinessProfileRow>(
      `INSERT INTO business_profiles
         (founder_name, whatsapp_number, business_name, business_category,
          is_active, is_suspended, trial_start_date, trial_end_date)
       VALUES ($1, $2, $3, $4, FALSE, FALSE, $5, $6)
       RETURNING *`,
      [founderName, whatsappNumber, businessName, businessCategory, trialStartDate, trialEndDate],
    );

    const row = profileResult.rows[0];

    // 3b. Insert initial subscriptions row (trial, 30-day window)
    await client.query(
      `INSERT INTO subscriptions
         (business_profile_id, plan_type, status, amount_paise,
          current_period_start, current_period_end)
       VALUES ($1, 'trial', 'active', NULL, $2, $3)`,
      [row.id, trialStartDate, trialEndDate],
    );

    return row;
  });

  // Map DB row → BusinessProfile interface
  const businessProfile: BusinessProfile = {
    id: result.id,
    founderName: result.founder_name,
    whatsappNumber: result.whatsapp_number,
    businessName: result.business_name,
    businessCategory: result.business_category,
    isActive: result.is_active,
    isSuspended: result.is_suspended,
    trialStartDate: result.trial_start_date,
    trialEndDate: result.trial_end_date,
    createdAt: result.created_at,
    updatedAt: result.updated_at,
  };

  // 4. Enqueue welcome WhatsApp message (stub — processed by Task 4 worker)
  await welcomeMessageQueue.add('send-welcome', {
    businessProfileId: businessProfile.id,
    whatsappNumber: businessProfile.whatsappNumber,
    founderName: businessProfile.founderName,
  });

  return { businessProfile };
}
