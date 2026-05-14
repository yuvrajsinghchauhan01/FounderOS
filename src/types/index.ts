/**
 * Shared TypeScript interfaces and enums for FounderOS Pilot
 *
 * Requirements: 1.1, 2.1, 3.2, 6.1–6.5
 */

// ---------------------------------------------------------------------------
// Enums / Union Types
// ---------------------------------------------------------------------------

/** Supported third-party integration sources */
export type IntegrationSource = 'shopify' | 'razorpay' | 'meta_ads' | 'google_sheets';

/** Alert types emitted by the Alert Engine */
export type AlertType = 'revenue_decline' | 'roas_decline' | 'low_stock' | 'retention_decline';

/** Marketing content types the AI Response Engine can generate */
export type MarketingContentType = 'instagram_caption' | 'reel_ideas' | 'ad_copy';

/** Subscription plan tiers */
export type SubscriptionPlan = 'trial' | 'standard' | 'founding_member';

/** Subscription lifecycle states */
export type SubscriptionStatus = 'active' | 'suspended' | 'grace_period' | 'cancelled';

/** Conversation message roles */
export type MessageRole = 'user' | 'assistant';

/** Authentication event types */
export type AuthEventType =
  | 'otp_generated'
  | 'otp_verified'
  | 'login'
  | 'session_expired'
  | 'logout';

/** Integration last-pull status */
export type PullStatus = 'success' | 'failed';

// ---------------------------------------------------------------------------
// Core Domain Interfaces
// ---------------------------------------------------------------------------

/**
 * Represents a founder's business profile.
 * Maps to the `business_profiles` table.
 */
export interface BusinessProfile {
  id: string;
  founderName: string;
  whatsappNumber: string;
  businessName: string;
  businessCategory: string;
  isActive: boolean;
  isSuspended: boolean;
  trialStartDate: Date | null;
  trialEndDate: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Represents a connected (or pending) third-party integration.
 * Maps to the `integrations` table.
 */
export interface Integration {
  id: string;
  businessProfileId: string;
  source: IntegrationSource;
  isConnected: boolean;
  encryptedAccessToken: string | null;
  encryptedRefreshToken: string | null;
  tokenExpiresAt: Date | null;
  /** Shopify-specific: the shop's myshopify.com domain */
  shopDomain: string | null;
  /** Google Sheets-specific: the shareable sheet URL */
  sheetUrl: string | null;
  isDegraded: boolean;
  lastPullAt: Date | null;
  lastPullStatus: PullStatus | null;
  createdAt: Date;
  updatedAt: Date;
}

// ---------------------------------------------------------------------------
// Data Collector
// ---------------------------------------------------------------------------

/**
 * Result returned by each data-pull operation in the Data Collector.
 * Requirements: 2.1–2.7
 */
export interface PullResult {
  success: boolean;
  recordsStored: number;
  failedAfterRetries: boolean;
  source: IntegrationSource;
  timestamp: Date;
}

// ---------------------------------------------------------------------------
// Insight Engine
// ---------------------------------------------------------------------------

/**
 * Computed daily business metrics for a Business_Profile.
 * Null values indicate insufficient data; the field name is listed in
 * `insufficientDataFields`.
 * Requirements: 3.2, 3.7
 */
export interface DailyMetrics {
  businessProfileId: string;
  date: Date;
  revenue: number | null;
  revenueChangePercent: number | null;
  orderCount: number | null;
  bestSellingProduct: string | null;
  adSpend: number | null;
  repeatCustomerPercent: number | null;
  /** Field names omitted from the briefing due to insufficient data */
  insufficientDataFields: string[];
}

/**
 * Inventory depletion forecast for a single product.
 * Requirements: 3.3, 6.3
 */
export interface InventoryForecast {
  productName: string;
  /** Estimated days of stock remaining at current sales velocity */
  daysRemaining: number;
  currentStock: number;
  /** Average units sold per day over the measurement window */
  dailyVelocity: number;
}

// ---------------------------------------------------------------------------
// Alert Engine
// ---------------------------------------------------------------------------

/**
 * A triggered alert condition produced by the Insight Engine.
 * Requirements: 6.1–6.5
 */
export interface AlertCondition {
  type: AlertType;
  /** Product ID (low_stock) or campaign ID (roas_decline), or profile-level identifier */
  entityId: string;
  currentValue: number;
  referenceValue: number;
  suggestedAction: string;
}

/**
 * Current and reference metric values used when formatting an alert message.
 * Provides the Alert Engine with the data needed to build a human-readable
 * notification that includes the triggering metric, current value, reference
 * value, and a suggested action (Requirements 6.5).
 */
export interface AlertMetrics {
  alertType: AlertType;
  metricLabel: string;
  currentValue: number;
  referenceValue: number;
  unit: string;
}

// ---------------------------------------------------------------------------
// Subscription Manager
// ---------------------------------------------------------------------------

/**
 * Represents a founder's subscription record.
 * Maps to the `subscriptions` table.
 * Requirements: 8.1–8.7
 */
export interface Subscription {
  id: string;
  businessProfileId: string;
  planType: SubscriptionPlan;
  status: SubscriptionStatus;
  /** Amount in paise (₹1499 = 149900, ₹999 = 99900); null for trial */
  amountPaise: number | null;
  razorpaySubscriptionId: string | null;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  gracePeriodEnd: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

// ---------------------------------------------------------------------------
// Memory Layer / Conversation
// ---------------------------------------------------------------------------

/**
 * A single message in a founder's conversation history.
 * Maps to the `conversation_messages` table.
 * Requirements: 4.4, 4.5
 */
export interface ConversationMessage {
  id: string;
  businessProfileId: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  createdAt: Date;
}

// ---------------------------------------------------------------------------
// Authentication / Audit
// ---------------------------------------------------------------------------

/**
 * An authentication audit event.
 * Maps to the `auth_events` table.
 * Requirements: 10.6
 */
export interface AuthEvent {
  id: string;
  businessProfileId: string | null;
  whatsappNumber: string | null;
  eventType: AuthEventType;
  ipAddress: string | null;
  createdAt: Date;
}
