# FounderOS

A WhatsApp-first AI business operating system for Indian D2C founders. Founders interact entirely through WhatsApp — asking questions about their business, receiving a daily morning briefing, and getting proactive alerts — without needing to open a dashboard.

---

## What is this?

FounderOS connects to a founder's existing tools (Shopify, Razorpay, Meta Ads, Google Sheets), pulls data automatically every hour, and surfaces insights through two channels:

- **WhatsApp AI chat** — founders ask questions in plain English or Hinglish and get concise, data-backed answers powered by Groq (Llama 3.3 70B)
- **Daily briefing at 9 AM IST** — an AI-generated morning summary with revenue, orders, ad spend, best-selling product, and a suggested action
- **Proactive alerts** — automatic WhatsApp notifications when revenue drops >20%, ROAS drops >25%, stock runs low (<3 days), or repeat customer rate declines

A web dashboard (JWT-authenticated) lets founders view metrics, manage integrations, and read conversation history.

---

## Architecture

```
WhatsApp (Meta Cloud API)
    │
    ▼
POST /webhooks/whatsapp          ← signature-verified webhook
    │
    ▼
inbound-message queue (BullMQ / Redis)
    │
    ▼
inbound-message.worker           ← looks up profile, calls Groq, sends reply

Cron (node-cron, Asia/Kolkata)
    ├── 9:00 AM  → daily-briefing queue → daily-briefing.worker → Groq → WhatsApp
    ├── Every 1h → shopify/razorpay/meta/sheets pull queues → workers → raw_data_pulls
    │              └── alert-evaluation queue (5 min delay) → alert-engine → WhatsApp
    ├── 12:00 AM → subscription check (suspend expired trials / grace periods)
    └── 2:00 AM  → conversation cleanup (delete messages >30 days)

Express API (port 3000)
    ├── POST /api/onboarding/register
    ├── GET  /api/onboarding/{shopify,razorpay,meta}/connect  → OAuth redirect
    ├── GET  /api/onboarding/{shopify,razorpay,meta}/callback → token exchange
    ├── POST /api/onboarding/google-sheets/connect
    ├── POST /api/auth/otp/request   → OTP via WhatsApp
    ├── POST /api/auth/otp/verify    → JWT
    ├── GET  /api/dashboard/overview
    ├── GET  /api/dashboard/integrations
    ├── POST /api/dashboard/integrations/:source/disconnect
    ├── GET  /api/dashboard/subscription
    ├── GET  /api/dashboard/conversations
    ├── DELETE /api/dashboard/profile
    ├── POST /webhooks/razorpay      ← subscription payment events
    └── POST /api/debug/*            ← dev-only pipeline test endpoints
```

**Stack:** Node.js 20 · TypeScript · Express · PostgreSQL · Redis · BullMQ · Groq SDK · node-cron

---

## What has been built

### Core modules

| Module | Status | Notes |
|---|---|---|
| Founder registration | ✅ Done | Validation, duplicate check, trial subscription created atomically |
| Shopify OAuth | ✅ Done | HMAC-verified callback, AES-256-GCM token storage |
| Razorpay OAuth | ✅ Done | Token exchange via Razorpay SDK |
| Meta Ads OAuth | ✅ Done | Graph API token exchange |
| Google Sheets connect | ✅ Done | URL validation, public sheet access check |
| Data collection | ✅ Done | Hourly pulls for all 4 sources, retry with exponential backoff, degradation marking |
| Insight engine | ✅ Done | Daily metrics computation, inventory forecasting, alert condition evaluation |
| AI response engine | ✅ Done | Groq (Llama 3.3 70B), session management (60 min), Hinglish detection, respectful pronouns, 150-word limit |
| Daily briefing | ✅ Done | 9 AM IST cron, Groq-generated, 300-word limit, template fallback |
| Alert engine | ✅ Done | Revenue decline, ROAS decline, low stock, retention decline — rate-limited (5/day), deduplicated (6h) |
| WhatsApp webhook | ✅ Done | X-Hub-Signature-256 verification, inbound message queuing |
| Razorpay webhook | ✅ Done | Subscription charged / failed events, 5-min reactivation SLA |
| Auth (OTP + JWT) | ✅ Done | 6-digit OTP via WhatsApp, SHA-256 hashed in Redis, JWT with 30-min inactivity session |
| Dashboard API | ✅ Done | Overview, integrations, subscription, conversations, profile delete |
| Subscription lifecycle | ✅ Done | trial → active → grace_period → suspended → cancelled state machine |
| Scheduler | ✅ Done | All 4 cron jobs running at startup with IST timezone |
| Encryption | ✅ Done | AES-256-GCM for all OAuth tokens at rest |
| Security | ✅ Done | Helmet, HTTPS redirect (prod), timing-safe HMAC comparisons, parameterised queries |

### Testing & tooling

| Tool | Status |
|---|---|
| Unit tests (Jest + ts-jest) | ✅ 15 test files covering all services |
| Smoke tests (`npm run smoke`) | ✅ 6 HTTP checks against live server |
| Full module test (`npm run test:modules`) | ✅ 28 checks — register, auth, dashboard, webhooks, cleanup |
| Demo seed (`npm run seed:demo`) | ✅ CrunchBox Snacks — full snacking brand dataset |
| Dev debug endpoints (`/api/debug/*`) | ✅ Test briefing, AI query, alerts without WhatsApp |

---

## Prerequisites

- Node.js ≥ 20
- PostgreSQL 14+
- Redis 6+

---

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
```

Edit `.env` — the minimum required to run locally:

```env
DATABASE_URL=postgresql://postgres:password@localhost:5432/founder_os
REDIS_URL=redis://localhost:6379
ENCRYPTION_KEY=<64 hex chars — generate with: openssl rand -hex 32>
JWT_SECRET=<any random string>
NODE_ENV=development
PORT=3000

# Required for AI features
GROQ_API_KEY=<your Groq API key from console.groq.com>
```

### 3. Apply database schema

```bash
psql $DATABASE_URL -f src/migrations/001_initial_schema.sql
```

### 4. Seed demo data (optional but recommended)

Creates a fully-populated CrunchBox Snacks demo account with 14 days of realistic data across all 4 integrations:

```bash
npm run seed:demo
```

This prints a ready-to-use JWT and curl commands for every endpoint.

To remove the demo user:

```bash
npm run seed:demo -- --clean
```

### 5. Start the server

```bash
npm run dev        # development (ts-node)
npm run build      # compile TypeScript
npm start          # run compiled dist/
```

---

## Testing

```bash
# Unit tests (all mocked — no DB/Redis needed)
npm test

# Unit tests only
npm run test:unit

# Smoke tests (requires running server)
npm run smoke

# Full module test (requires running server + DB + Redis)
npm run test:modules
```

---

## Dev debug endpoints

Only available when `NODE_ENV !== 'production'`. Test the AI pipeline without real WhatsApp credentials.

```bash
# Trigger daily briefing (Groq AI, no WhatsApp send)
curl -X POST http://localhost:3000/api/debug/daily-briefing \
  -H "Content-Type: application/json" \
  -d '{"businessProfileId":"<id>"}'

# Send an AI query inline (no queue, no WhatsApp)
curl -X POST http://localhost:3000/api/debug/founder-query \
  -H "Content-Type: application/json" \
  -d '{"businessProfileId":"<id>","whatsappNumber":"919876543210","message":"Mera ROAS kaisa hai?"}'

# Evaluate alert conditions (returns what would be sent, no WhatsApp)
curl -X POST http://localhost:3000/api/debug/alert-evaluation \
  -H "Content-Type: application/json" \
  -d '{"businessProfileId":"<id>"}'
```

---

## Scheduled jobs

All jobs run with `timezone: 'Asia/Kolkata'`.

| Job | Schedule | What it does |
|---|---|---|
| Daily briefing | **9:00 AM IST** | Groq briefing → WhatsApp for all active profiles |
| Data collection | **Every hour** | Pulls Shopify, Razorpay, Meta Ads, Sheets → alert evaluation 5 min later |
| Subscription check | **12:00 AM IST** | Suspends expired trials and grace-period accounts, sends WhatsApp notification |
| Conversation cleanup | **2:00 AM IST** | Deletes conversation messages older than 30 days |

---

## Data stored per integration

### Shopify (`raw_data_pulls.source = 'shopify'`)
```json
{
  "orders": [{
    "id", "order_number", "total_price", "financial_status", "fulfillment_status",
    "customer": { "id", "email" },
    "created_at",
    "line_items": [{ "product_id", "variant_id", "title", "quantity", "price", "sku" }],
    "shipping_address": { "city", "province", "country" }
  }],
  "products": [{ "id", "title", "variants": [{ "id", "inventory_quantity" }] }],
  "pulledAt": "ISO8601"
}
```

### Razorpay (`raw_data_pulls.source = 'razorpay'`)
```json
{
  "payments": [{
    "id", "amount", "currency", "status", "method",
    "order_id", "email", "contact", "created_at", "fee", "tax"
  }],
  "count": 42,
  "pulledAt": "ISO8601"
}
```

### Meta Ads (`raw_data_pulls.source = 'meta_ads'`)
```json
{
  "adAccounts": [{
    "id", "name",
    "insights": {
      "data": [{
        "spend", "impressions", "reach", "clicks", "ctr", "cpc",
        "actions": [{ "action_type", "value" }],
        "date_start", "date_stop"
      }]
    }
  }],
  "pulledAt": "ISO8601"
}
```

### Google Sheets (`raw_data_pulls.source = 'google_sheets'`)
```json
{
  "spreadsheetId": "...",
  "sheetTitle": "Sheet1",
  "rows": [["header1", "header2"], ["val1", "val2"]],
  "rowCount": 7,
  "pulledAt": "ISO8601"
}
```

---

## What is pending

### External credentials (not configured in dev)

These features are fully built — they just need real credentials added to `.env`:

| Feature | Missing env var | Impact without it |
|---|---|---|
| WhatsApp send (OTP, briefing, alerts) | `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` | OTP needs Redis seed workaround; briefing/alerts generate but don't send |
| WhatsApp webhook | `WHATSAPP_WEBHOOK_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET` | Webhook verify + inbound message tests skipped |
| Shopify OAuth | `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_SCOPES`, `APP_BASE_URL` | Connect flow returns 500 |
| Razorpay OAuth | `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | Connect flow returns 500 |
| Meta Ads OAuth | `META_APP_ID`, `META_APP_SECRET` | Connect flow returns 500 |
| Google Sheets pull | `GOOGLE_API_KEY` | Sheets pull worker fails |
| Razorpay webhook | `RAZORPAY_WEBHOOK_SECRET` | Signature verification skipped in tests |
| Subscription notifications | `PAYMENT_LINK` | Defaults to `https://founderos.in/subscribe` |

### Features not yet built

| Feature | Notes |
|---|---|
| WhatsApp template registration | Templates (`daily_briefing`, `alert_notification`, `subscription_expired`) must be approved in Meta Business Manager before `sendTemplateMessage` works in production |
| Marketing content HTTP endpoint | `generateMarketingContent` is implemented in the service but has no REST route — currently only reachable via WhatsApp chat |
| Inventory forecast dashboard endpoint | `forecastInventoryDepletion` is implemented but not exposed via the dashboard API |
| Pagination on `/api/dashboard/conversations` | Returns all 30 days at once — no `page`/`limit` params |
| Rate limiting on auth endpoints | No brute-force protection on `POST /api/auth/otp/request` |
| Redis-backed OAuth state store | OAuth state tokens are in-memory — lost on server restart. Fine for pilot scale, needs Redis for production |
| Integration tests | `tests/integration/` and `tests/property/` directories have been removed — write integration tests when adding real external credentials |
| Production deployment | No Dockerfile, no CI/CD pipeline, no AWS Secrets Manager wiring (`AWS_SECRETS_MANAGER_ARN` is defined in `.env.example` but not used) |
| Real-time Shopify orders | Currently polling every hour — no Shopify webhook handler for instant order events |
| Multi-language beyond Hinglish | Only English and Hinglish detected; Tamil, Telugu, Marathi etc. not handled |

---

## Project structure

```
src/
├── app.ts                         Express app, middleware, route mounting
├── index.ts                       Server entry point, workers, graceful shutdown
├── lib/
│   ├── crypto.ts                  AES-256-GCM encrypt/decrypt
│   ├── db.ts                      PostgreSQL pool, query helper, withTransaction
│   ├── queues.ts                  BullMQ queue definitions + job payload types
│   └── redis.ts                   ioredis client, key helpers, TTL constants
├── middleware/
│   └── auth.middleware.ts         JWT validation + 30-min inactivity session
├── migrations/
│   └── 001_initial_schema.sql     Full DB schema
├── routes/
│   ├── auth.ts                    OTP request/verify
│   ├── dashboard.ts               All dashboard endpoints (JWT-protected)
│   ├── debug.ts                   Dev-only pipeline test endpoints
│   ├── onboarding.ts              Register + all 4 OAuth flows
│   ├── razorpay-webhook.ts        Razorpay subscription events
│   └── webhooks.ts                WhatsApp webhook (verify + inbound)
├── services/
│   ├── ai-response-engine.service.ts    Groq chat, daily briefing, marketing content
│   ├── alert-engine.service.ts          Alert evaluation + WhatsApp dispatch
│   ├── data-collector.service.ts        Shopify/Razorpay/Meta/Sheets pull functions
│   ├── google-sheets.service.ts         Google Sheets connect
│   ├── insight-engine.service.ts        Daily metrics, inventory forecast, alert conditions
│   ├── meta.service.ts                  Meta Ads OAuth
│   ├── onboarding.service.ts            Founder registration
│   ├── razorpay.service.ts              Razorpay OAuth
│   ├── scheduler.service.ts             All 4 cron jobs
│   ├── shopify.service.ts               Shopify OAuth
│   ├── subscription-manager.service.ts  Subscription state machine
│   └── whatsapp.service.ts              Send message, send template, verify signature
├── types/
│   └── index.ts                   All shared TypeScript interfaces and enums
└── workers/
    ├── alert-evaluation.worker.ts
    ├── daily-briefing.worker.ts
    ├── inbound-message.worker.ts
    ├── meta-pull.worker.ts
    ├── razorpay-pull.worker.ts
    ├── sheets-pull.worker.ts
    └── shopify-pull.worker.ts

scripts/
├── seed-demo.mjs          Full demo dataset — CrunchBox Snacks (D2C snacking brand)
├── smoke-api.mjs          Basic HTTP smoke checks
└── test-all-modules.mjs   End-to-end module health check (28 checks)

tests/
├── __mocks__/googleapis.ts
└── unit/                  15 test files covering all services
```

---

## Environment variables reference

| Variable | Required | Description |
|---|---|---|
| `DATABASE_URL` | ✅ | PostgreSQL connection string |
| `REDIS_URL` | ✅ | Redis connection string |
| `ENCRYPTION_KEY` | ✅ | 64 hex chars — `openssl rand -hex 32` |
| `JWT_SECRET` | ✅ | JWT signing secret |
| `GROQ_API_KEY` | ✅ | Groq API key — [console.groq.com](https://console.groq.com) |
| `NODE_ENV` | ✅ | `development` or `production` |
| `PORT` | — | HTTP port (default: 3000) |
| `JWT_EXPIRY_MINUTES` | — | JWT expiry (default: 30) |
| `WHATSAPP_PHONE_NUMBER_ID` | WhatsApp | Meta phone number ID |
| `WHATSAPP_ACCESS_TOKEN` | WhatsApp | Meta access token |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | WhatsApp | Webhook verification token |
| `WHATSAPP_APP_SECRET` | WhatsApp | For X-Hub-Signature-256 verification |
| `SHOPIFY_API_KEY` | Shopify | App client ID |
| `SHOPIFY_API_SECRET` | Shopify | App client secret |
| `SHOPIFY_SCOPES` | Shopify | e.g. `read_orders,read_products,read_inventory` |
| `RAZORPAY_KEY_ID` | Razorpay | Partner key ID |
| `RAZORPAY_KEY_SECRET` | Razorpay | Partner key secret |
| `RAZORPAY_WEBHOOK_SECRET` | Razorpay | Webhook signature secret |
| `META_APP_ID` | Meta Ads | App client ID |
| `META_APP_SECRET` | Meta Ads | App client secret |
| `GOOGLE_CLIENT_ID` | Google | OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | Google | OAuth client secret |
| `GOOGLE_REDIRECT_URI` | Google | OAuth redirect URI |
| `GOOGLE_API_KEY` | Google | API key for Sheets pull |
| `APP_BASE_URL` | OAuth | Base URL for OAuth redirect URIs (e.g. `https://app.founderos.in`) |
| `PAYMENT_LINK` | — | Subscription renewal URL (default: `https://founderos.in/subscribe`) |
