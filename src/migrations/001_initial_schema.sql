-- FounderOS Pilot — Initial Schema Migration
-- Migration: 001_initial_schema
-- Description: Creates all core tables for the FounderOS pilot application

-- Enable pgcrypto for gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ─── Core business profile ───────────────────────────────────────────────────
CREATE TABLE business_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  founder_name VARCHAR(255) NOT NULL,
  whatsapp_number VARCHAR(20) UNIQUE NOT NULL,
  business_name VARCHAR(255) NOT NULL,
  business_category VARCHAR(100) NOT NULL,
  is_active BOOLEAN DEFAULT FALSE,
  is_suspended BOOLEAN DEFAULT FALSE,
  trial_start_date TIMESTAMPTZ,
  trial_end_date TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ─── Integration credentials (tokens encrypted at application layer with AES-256) ─
CREATE TABLE integrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_profile_id UUID NOT NULL REFERENCES business_profiles(id) ON DELETE CASCADE,
  source VARCHAR(50) NOT NULL, -- 'shopify' | 'razorpay' | 'meta_ads' | 'google_sheets'
  is_connected BOOLEAN DEFAULT FALSE,
  encrypted_access_token TEXT,
  encrypted_refresh_token TEXT,
  token_expires_at TIMESTAMPTZ,
  shop_domain VARCHAR(255), -- Shopify-specific
  sheet_url TEXT,           -- Google Sheets-specific
  is_degraded BOOLEAN DEFAULT FALSE,
  last_pull_at TIMESTAMPTZ,
  last_pull_status VARCHAR(20), -- 'success' | 'failed'
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(business_profile_id, source)
);

-- ─── Raw data pulled from integrations (JSONB for flexibility) ───────────────
CREATE TABLE raw_data_pulls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_profile_id UUID NOT NULL REFERENCES business_profiles(id) ON DELETE CASCADE,
  source VARCHAR(50) NOT NULL,
  pulled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  data JSONB NOT NULL,
  record_count INTEGER DEFAULT 0
);
CREATE INDEX idx_raw_data_pulls_profile_source ON raw_data_pulls(business_profile_id, source, pulled_at DESC);

-- ─── Computed daily metrics ──────────────────────────────────────────────────
CREATE TABLE daily_metrics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_profile_id UUID NOT NULL REFERENCES business_profiles(id) ON DELETE CASCADE,
  metric_date DATE NOT NULL,
  revenue NUMERIC(12,2),
  revenue_change_percent NUMERIC(6,2),
  order_count INTEGER,
  best_selling_product VARCHAR(255),
  ad_spend NUMERIC(12,2),
  repeat_customer_percent NUMERIC(5,2),
  insufficient_data_fields TEXT[], -- fields omitted due to insufficient data
  computed_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(business_profile_id, metric_date)
);

-- ─── Conversation messages (30-day retention) ────────────────────────────────
CREATE TABLE conversation_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_profile_id UUID NOT NULL REFERENCES business_profiles(id) ON DELETE CASCADE,
  session_id VARCHAR(100) NOT NULL,
  role VARCHAR(20) NOT NULL, -- 'user' | 'assistant'
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_conversation_messages_profile ON conversation_messages(business_profile_id, created_at DESC);

-- ─── Alert history (for deduplication and rate limiting) ─────────────────────
CREATE TABLE alert_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_profile_id UUID NOT NULL REFERENCES business_profiles(id) ON DELETE CASCADE,
  alert_type VARCHAR(50) NOT NULL, -- 'revenue_decline' | 'roas_decline' | 'low_stock' | 'retention_decline'
  entity_id VARCHAR(255),          -- product ID or campaign ID
  current_value NUMERIC(12,4),
  reference_value NUMERIC(12,4),
  sent_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_alert_history_profile ON alert_history(business_profile_id, sent_at DESC);

-- ─── Subscriptions ───────────────────────────────────────────────────────────
CREATE TABLE subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_profile_id UUID NOT NULL REFERENCES business_profiles(id) ON DELETE CASCADE,
  plan_type VARCHAR(50) NOT NULL,  -- 'trial' | 'standard' | 'founding_member'
  status VARCHAR(50) NOT NULL,     -- 'active' | 'suspended' | 'grace_period' | 'cancelled'
  amount_paise INTEGER,            -- amount in paise (₹1499 = 149900, ₹999 = 99900)
  razorpay_subscription_id VARCHAR(255),
  current_period_start TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  grace_period_end TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ─── Authentication events (audit log) ───────────────────────────────────────
CREATE TABLE auth_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_profile_id UUID REFERENCES business_profiles(id) ON DELETE SET NULL,
  whatsapp_number VARCHAR(20),
  event_type VARCHAR(50) NOT NULL, -- 'otp_generated' | 'otp_verified' | 'login' | 'session_expired' | 'logout'
  ip_address INET,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
