/**
 * AI Response Engine Service
 *
 * Handles natural language queries from founders and generates AI-powered content
 * using the Groq API (llama-3.3-70b-versatile).
 *
 * Functions:
 *  - getOrCreateSession       — session management (Task 10.1)
 *  - persistMessage           — persist message to conversation_messages table
 *  - handleFounderQuery       — answer founder queries via Groq (Task 10.3)
 *  - generateDailyBriefing    — generate morning briefing (Task 10.5)
 *  - generateMarketingContent — generate marketing content (Task 10.6)
 *  - detectMissingIntegration — detect queries needing disconnected integrations (Task 10.7)
 *
 * Requirements: 3.4, 3.6, 3.7, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8,
 *               5.1-5.6, 7.2, 7.3, 7.4, 7.5, 7.6
 */

import Groq from 'groq-sdk';
import { query } from '../lib/db';
import redis, { sessionKey, TTL } from '../lib/redis';
import { DailyMetrics, MarketingContentType } from '../types/index';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const GROQ_MODEL = 'llama-3.3-70b-versatile';

const FALLBACK_RESPONSE =
  "I'm having trouble accessing your data right now. Please try again in a few minutes.";

const MAX_CHAT_WORDS = 150;
const MAX_BRIEFING_WORDS = 300;

/** Redis key for tracking the active session ID per profile */
const activeSessionKey = (profileId: string): string =>
  `active_session:${profileId}`;

/** Common Hinglish words used for language detection */
const HINGLISH_WORDS = new Set([
  'yaar', 'bhai', 'kya', 'hai', 'nahi', 'nahin', 'haan', 'acha', 'accha',
  'theek', 'thik', 'kal', 'aaj', 'abhi', 'karo', 'karo', 'bata', 'batao',
  'kitna', 'kitne', 'kaisa', 'kaisi', 'kaise', 'mera', 'meri', 'mere',
  'tera', 'teri', 'tere', 'apna', 'apni', 'apne', 'hum', 'tum', 'aap',
  'woh', 'yeh', 'ye', 'wo', 'matlab', 'samjha', 'samjhe', 'dekho', 'dekh',
  'suno', 'sun', 'bol', 'bolo', 'kar', 'karo', 'raha', 'rahi', 'rahe',
  'hua', 'hui', 'hue', 'tha', 'thi', 'the', 'hoga', 'hogi', 'honge',
  'chahiye', 'chahie', 'lagta', 'lagti', 'lage', 'pata', 'malum', 'maloom',
]);

/** Devanagari Unicode range regex */
const DEVANAGARI_REGEX = /[\u0900-\u097F]/;

// ---------------------------------------------------------------------------
// Groq client (lazy-initialised to avoid errors when env var is missing in tests)
// ---------------------------------------------------------------------------

let _groqClient: Groq | null = null;

function getGroqClient(): Groq {
  if (!_groqClient) {
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
      throw new Error('GROQ_API_KEY environment variable is required');
    }
    _groqClient = new Groq({ apiKey });
  }
  return _groqClient;
}

/**
 * Reset the cached Groq client. Used in tests to ensure a fresh client
 * is created after mocks are reset.
 * @internal
 */
export function _resetGeminiClientForTesting(): void {
  _groqClient = null;
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface SessionMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface BusinessContext {
  founderName: string;
  businessName: string;
  businessCategory: string;
  bestSellingProduct: string | null;
  revenue: number | null;
  adSpend: number | null;
  orderCount: number | null;
}

interface IntegrationStatus {
  source: string;
  isConnected: boolean;
}

// ---------------------------------------------------------------------------
// Language detection
// ---------------------------------------------------------------------------

/**
 * Detect whether a message is in Hinglish (Hindi-English mix) or English.
 * Returns 'hinglish' if Devanagari characters or common Hinglish words are found.
 */
export function detectLanguage(message: string): 'english' | 'hinglish' {
  if (DEVANAGARI_REGEX.test(message)) {
    return 'hinglish';
  }
  const words = message.toLowerCase().split(/\s+/);
  for (const word of words) {
    const clean = word.replace(/[^a-z]/g, '');
    if (HINGLISH_WORDS.has(clean)) {
      return 'hinglish';
    }
  }
  return 'english';
}

// ---------------------------------------------------------------------------
// Word limit enforcement
// ---------------------------------------------------------------------------

/**
 * Truncate text to at most `maxWords` words, splitting at the nearest sentence
 * boundary (`.`, `!`, `?`) before or at the word limit.
 *
 * If no sentence boundary is found before the limit, truncates at the word limit.
 */
export function truncateToWordLimit(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/);
  if (words.length <= maxWords) {
    return text.trim();
  }

  // Take the first maxWords words and find the last sentence boundary
  const truncated = words.slice(0, maxWords).join(' ');

  // Find the last sentence-ending punctuation
  const lastSentenceEnd = Math.max(
    truncated.lastIndexOf('.'),
    truncated.lastIndexOf('!'),
    truncated.lastIndexOf('?'),
  );

  if (lastSentenceEnd > 0) {
    return truncated.slice(0, lastSentenceEnd + 1).trim();
  }

  // No sentence boundary found — return at word limit
  return truncated.trim();
}

/**
 * Split a text into parts of at most `maxWords` words each, splitting at
 * sentence boundaries where possible.
 *
 * Returns an array of message parts.
 */
export function splitIntoMessageParts(text: string, maxWords: number): string[] {
  const words = text.trim().split(/\s+/);
  if (words.length <= maxWords) {
    return [text.trim()];
  }

  const parts: string[] = [];
  let remaining = text.trim();

  while (remaining.length > 0) {
    const remainingWords = remaining.split(/\s+/);
    if (remainingWords.length <= maxWords) {
      parts.push(remaining);
      break;
    }

    const chunk = remainingWords.slice(0, maxWords).join(' ');
    const lastSentenceEnd = Math.max(
      chunk.lastIndexOf('.'),
      chunk.lastIndexOf('!'),
      chunk.lastIndexOf('?'),
    );

    let part: string;
    if (lastSentenceEnd > 0) {
      part = chunk.slice(0, lastSentenceEnd + 1).trim();
    } else {
      part = chunk.trim();
    }

    parts.push(part);
    remaining = remaining.slice(part.length).trim();
  }

  return parts.filter((p) => p.length > 0);
}


// ---------------------------------------------------------------------------
// Session management (Task 10.1)
// ---------------------------------------------------------------------------

/**
 * Determine the session ID for an inbound message.
 *
 * Uses `active_session:{profileId}` in Redis (TTL 60 min) to track the current
 * session. If the key exists, reuses that session ID. Otherwise creates a new
 * UUID and stores it.
 *
 * Requirements: 4.4
 */
export async function getOrCreateSession(profileId: string): Promise<string> {
  const activeKey = activeSessionKey(profileId);
  const existingSessionId = await redis.get(activeKey);

  if (existingSessionId) {
    // Refresh TTL on both the active session pointer and the session messages
    await redis.expire(activeKey, TTL.SESSION);
    const msgKey = sessionKey(profileId, existingSessionId);
    await redis.expire(msgKey, TTL.SESSION);
    return existingSessionId;
  }

  // Create a new session
  const newSessionId = crypto.randomUUID();
  await redis.set(activeKey, newSessionId, 'EX', TTL.SESSION);
  // Initialise empty session messages array
  const msgKey = sessionKey(profileId, newSessionId);
  await redis.set(msgKey, JSON.stringify([]), 'EX', TTL.SESSION);
  return newSessionId;
}

/**
 * Retrieve the current session messages from Redis.
 * Returns an empty array if the session does not exist.
 */
export async function getSessionMessages(
  profileId: string,
  sessionId: string,
): Promise<SessionMessage[]> {
  const msgKey = sessionKey(profileId, sessionId);
  const raw = await redis.get(msgKey);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as SessionMessage[];
  } catch {
    return [];
  }
}

/**
 * Append a message to the session in Redis and reset the TTL.
 */
export async function appendSessionMessage(
  profileId: string,
  sessionId: string,
  message: SessionMessage,
): Promise<void> {
  const msgKey = sessionKey(profileId, sessionId);
  const messages = await getSessionMessages(profileId, sessionId);
  messages.push(message);
  await redis.set(msgKey, JSON.stringify(messages), 'EX', TTL.SESSION);
}

/**
 * Persist a message to the `conversation_messages` table.
 * Requirements: 4.5
 */
export async function persistMessage(
  profileId: string,
  sessionId: string,
  role: 'user' | 'assistant',
  content: string,
): Promise<void> {
  await query(
    `INSERT INTO conversation_messages
       (business_profile_id, session_id, role, content, created_at)
     VALUES ($1, $2, $3, $4, NOW())`,
    [profileId, sessionId, role, content],
  );
}

// ---------------------------------------------------------------------------
// Business context helpers
// ---------------------------------------------------------------------------

/**
 * Fetch business context for a profile from the database.
 */
async function getBusinessContext(profileId: string): Promise<BusinessContext | null> {
  const profileResult = await query<{
    founder_name: string;
    business_name: string;
    business_category: string;
  }>(
    `SELECT founder_name, business_name, business_category
     FROM business_profiles
     WHERE id = $1`,
    [profileId],
  );

  if (!profileResult.rows || profileResult.rows.length === 0) {
    return null;
  }

  const profile = profileResult.rows[0];

  // Fetch most recent daily metrics for context
  const metricsResult = await query<{
    revenue: string | null;
    ad_spend: string | null;
    order_count: string | null;
    best_selling_product: string | null;
  }>(
    `SELECT revenue, ad_spend, order_count, best_selling_product
     FROM daily_metrics
     WHERE business_profile_id = $1
     ORDER BY metric_date DESC
     LIMIT 1`,
    [profileId],
  );

  const metrics = metricsResult.rows[0] ?? null;

  return {
    founderName: profile.founder_name,
    businessName: profile.business_name,
    businessCategory: profile.business_category,
    bestSellingProduct: metrics?.best_selling_product ?? null,
    revenue: metrics?.revenue != null ? parseFloat(metrics.revenue) : null,
    adSpend: metrics?.ad_spend != null ? parseFloat(metrics.ad_spend) : null,
    orderCount: metrics?.order_count != null ? parseInt(metrics.order_count, 10) : null,
  };
}

/**
 * Fetch integration connection statuses for a profile.
 */
async function getIntegrationStatuses(profileId: string): Promise<IntegrationStatus[]> {
  const result = await query<{ source: string; is_connected: boolean }>(
    `SELECT source, is_connected
     FROM integrations
     WHERE business_profile_id = $1`,
    [profileId],
  );
  return result.rows.map((r) => ({ source: r.source, isConnected: r.is_connected }));
}


// ---------------------------------------------------------------------------
// Missing integration detection (Task 10.7)
// ---------------------------------------------------------------------------

/** Keywords that indicate a query requires a specific integration */
const INTEGRATION_KEYWORDS: Record<string, string[]> = {
  shopify: [
    'order', 'orders', 'product', 'products', 'inventory', 'stock',
    'sales', 'revenue', 'customer', 'customers', 'shopify',
  ],
  razorpay: [
    'payment', 'payments', 'transaction', 'transactions', 'refund', 'refunds',
    'razorpay', 'payout', 'payouts', 'settlement', 'settlements',
  ],
  meta_ads: [
    'ad', 'ads', 'campaign', 'campaigns', 'roas', 'spend', 'impression',
    'impressions', 'meta', 'facebook', 'instagram ad', 'advertising',
  ],
  google_sheets: [
    'sheet', 'sheets', 'spreadsheet', 'google sheets', 'manual data',
  ],
};

const INTEGRATION_DISPLAY_NAMES: Record<string, string> = {
  shopify: 'Shopify',
  razorpay: 'Razorpay',
  meta_ads: 'Meta Ads',
  google_sheets: 'Google Sheets',
};

const INTEGRATION_CONNECT_INSTRUCTIONS: Record<string, string> = {
  shopify:
    'To connect Shopify, visit your FounderOS dashboard and click "Connect Shopify". You will be redirected to authorise the connection.',
  razorpay:
    'To connect Razorpay, visit your FounderOS dashboard and click "Connect Razorpay". You will be redirected to authorise the connection.',
  meta_ads:
    'To connect Meta Ads, visit your FounderOS dashboard and click "Connect Meta Ads". You will be redirected to authorise the connection.',
  google_sheets:
    'To connect Google Sheets, visit your FounderOS dashboard and paste your shareable Google Sheet link.',
};

/**
 * Detect if a query requires data from a disconnected integration.
 *
 * Returns a response string if a missing integration is detected, or null
 * if all required integrations are connected (or the query doesn't require one).
 *
 * Requirements: 4.6
 */
export async function detectMissingIntegration(
  profileId: string,
  message: string,
): Promise<string | null> {
  const integrations = await getIntegrationStatuses(profileId);
  const connectedSources = new Set(
    integrations.filter((i) => i.isConnected).map((i) => i.source),
  );

  const lowerMessage = message.toLowerCase();

  for (const [source, keywords] of Object.entries(INTEGRATION_KEYWORDS)) {
    const requiresSource = keywords.some((kw) => lowerMessage.includes(kw));
    if (requiresSource && !connectedSources.has(source)) {
      const displayName = INTEGRATION_DISPLAY_NAMES[source];
      const instructions = INTEGRATION_CONNECT_INSTRUCTIONS[source];
      return `To answer this question, I need access to your ${displayName} data, but ${displayName} is not connected yet. ${instructions}`;
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// handleFounderQuery (Task 10.3)
// ---------------------------------------------------------------------------

/**
 * Handle a founder's natural language query.
 *
 * Steps:
 *  1. Detect missing integration — return instructions if needed
 *  2. Get or create session
 *  3. Fetch business context and session history
 *  4. Build system prompt with persona + context
 *  5. Call Gemini API
 *  6. Enforce 150-word limit (split into parts if needed)
 *  7. Persist messages to Redis and PostgreSQL
 *  8. Return response (first part; caller sends subsequent parts)
 *
 * Requirements: 4.2, 4.3, 4.4, 4.6, 4.7, 4.8, 7.4, 7.6
 */
export async function handleFounderQuery(
  businessProfileId: string,
  message: string,
  _whatsappNumber: string,
): Promise<string> {
  // 1. Check for missing integration
  const missingIntegrationResponse = await detectMissingIntegration(
    businessProfileId,
    message,
  );
  if (missingIntegrationResponse) {
    return missingIntegrationResponse;
  }

  // 2. Get or create session
  const sessionId = await getOrCreateSession(businessProfileId);

  // 3. Fetch business context
  const context = await getBusinessContext(businessProfileId);
  const founderFirstName = context?.founderName.split(' ')[0] ?? 'there';

  // 4. Detect language
  const language = detectLanguage(message);

  // 5. Build system prompt
  const systemPrompt = buildChatSystemPrompt(context, language);

  // 6. Get session history
  const sessionMessages = await getSessionMessages(businessProfileId, sessionId);

  // 7. Persist user message
  await appendSessionMessage(businessProfileId, sessionId, {
    role: 'user',
    content: message,
  });
  await persistMessage(businessProfileId, sessionId, 'user', message);

  // 8. Call Groq API
  let responseText: string;
  try {
    responseText = await callGroq(systemPrompt, sessionMessages, message);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Groq API error:', err);
    responseText = FALLBACK_RESPONSE;
  }

  // 9. Enforce 150-word limit
  const parts = splitIntoMessageParts(responseText, MAX_CHAT_WORDS);
  const firstPart = parts[0] ?? responseText;

  // 10. Persist assistant response
  await appendSessionMessage(businessProfileId, sessionId, {
    role: 'assistant',
    content: firstPart,
  });
  await persistMessage(businessProfileId, sessionId, 'assistant', firstPart);

  // Address founder by first name if not already in response
  void founderFirstName; // used in system prompt

  return firstPart;
}

/**
 * Build the system prompt for chat queries.
 */
function buildChatSystemPrompt(
  context: BusinessContext | null,
  language: 'english' | 'hinglish',
): string {
  const languageInstruction =
    language === 'hinglish'
      ? 'Respond in Hinglish (a natural mix of Hindi and English). Always use respectful, formal Hindi pronouns — "aap", "aapka", "aapki", "aapke" — never casual forms like "tum", "tera", "tere", "tu". Keep the tone warm and professional, like a trusted business advisor.'
      : 'Respond in clear, simple English.';

  const basePrompt = `You are FounderOS, an AI business assistant for Indian D2C founders. Be concise, friendly, and actionable. Address the founder by their first name. Avoid technical jargon. ${languageInstruction}`;

  if (!context) {
    return basePrompt;
  }

  const firstName = context.founderName.split(' ')[0];
  const metricsContext = buildMetricsContext(context);

  return `${basePrompt}

Founder: ${firstName}
Business: ${context.businessName} (${context.businessCategory})
${metricsContext}`;
}

/**
 * Build a metrics context string from business context.
 */
function buildMetricsContext(context: BusinessContext): string {
  const lines: string[] = [];
  if (context.revenue !== null) {
    lines.push(`Recent revenue: ₹${context.revenue.toLocaleString('en-IN')}`);
  }
  if (context.orderCount !== null) {
    lines.push(`Recent orders: ${context.orderCount}`);
  }
  if (context.adSpend !== null) {
    lines.push(`Recent ad spend: ₹${context.adSpend.toLocaleString('en-IN')}`);
  }
  if (context.bestSellingProduct) {
    lines.push(`Best-selling product: ${context.bestSellingProduct}`);
  }
  return lines.length > 0 ? lines.join('\n') : '';
}

/**
 * Call the Groq API with a system prompt, conversation history, and new message.
 * Uses the OpenAI-compatible chat completions interface.
 */
async function callGroq(
  systemPrompt: string,
  history: SessionMessage[],
  newMessage: string,
): Promise<string> {
  const client = getGroqClient();

  const messages: Groq.Chat.ChatCompletionMessageParam[] = [
    { role: 'system', content: systemPrompt },
    ...history.map((msg) => ({
      role: msg.role as 'user' | 'assistant',
      content: msg.content,
    })),
    { role: 'user', content: newMessage },
  ];

  const completion = await client.chat.completions.create({
    model: GROQ_MODEL,
    messages,
    max_tokens: 300,
    temperature: 0.7,
  });

  return completion.choices[0]?.message?.content ?? FALLBACK_RESPONSE;
}


// ---------------------------------------------------------------------------
// generateDailyBriefing (Task 10.5)
// ---------------------------------------------------------------------------

/**
 * Generate a daily briefing message for a founder.
 *
 * Structure:
 *  1. Greeting with founder's first name
 *  2. Key metrics (omitting fields in insufficientDataFields)
 *  3. Active alerts (if any)
 *  4. Suggested action
 *
 * Enforces 300-word limit, truncating at nearest sentence boundary.
 * Includes a data-collection note for omitted metrics.
 *
 * Requirements: 3.4, 3.6, 3.7, 7.2, 7.3, 7.5
 */
export async function generateDailyBriefing(
  businessProfileId: string,
  metrics: DailyMetrics,
): Promise<string> {
  const context = await getBusinessContext(businessProfileId);
  const founderFirstName = context?.founderName.split(' ')[0] ?? 'there';
  const businessName = context?.businessName ?? 'your business';

  // Build the briefing prompt
  const prompt = buildBriefingPrompt(founderFirstName, businessName, metrics);

  let briefingText: string;
  try {
    const client = getGroqClient();
    const completion = await client.chat.completions.create({
      model: GROQ_MODEL,
      messages: [
        {
          role: 'system',
          content: 'You are FounderOS, an AI business assistant for Indian D2C founders. Generate a concise, friendly daily briefing. Address the founder by their first name. Use emoji sparingly. Be actionable. Structure: greeting → key metrics → alerts → suggested action. Keep it under 300 words.',
        },
        { role: 'user', content: prompt },
      ],
      max_tokens: 500,
      temperature: 0.7,
    });
    briefingText = completion.choices[0]?.message?.content ?? buildTemplateBriefing(founderFirstName, businessName, metrics);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Groq API error in generateDailyBriefing:', err);
    // Fall back to a template briefing
    briefingText = buildTemplateBriefing(founderFirstName, businessName, metrics);
  }

  // Enforce 300-word limit
  return truncateToWordLimit(briefingText, MAX_BRIEFING_WORDS);
}

/**
 * Build the prompt for daily briefing generation.
 */
function buildBriefingPrompt(
  founderFirstName: string,
  businessName: string,
  metrics: DailyMetrics,
): string {
  const lines: string[] = [
    `Generate a daily briefing for ${founderFirstName}, founder of ${businessName}.`,
    '',
    'Available metrics for today:',
  ];

  const insufficient = new Set(metrics.insufficientDataFields);

  if (!insufficient.has('revenue') && metrics.revenue !== null) {
    lines.push(`- Revenue: ₹${metrics.revenue.toLocaleString('en-IN')}`);
  }
  if (!insufficient.has('revenueChangePercent') && metrics.revenueChangePercent !== null) {
    const sign = metrics.revenueChangePercent >= 0 ? '+' : '';
    lines.push(`- Revenue change: ${sign}${metrics.revenueChangePercent.toFixed(1)}% vs yesterday`);
  }
  if (!insufficient.has('orderCount') && metrics.orderCount !== null) {
    lines.push(`- Orders: ${metrics.orderCount}`);
  }
  if (!insufficient.has('bestSellingProduct') && metrics.bestSellingProduct) {
    lines.push(`- Best-selling product: ${metrics.bestSellingProduct}`);
  }
  if (!insufficient.has('adSpend') && metrics.adSpend !== null) {
    lines.push(`- Ad spend: ₹${metrics.adSpend.toLocaleString('en-IN')}`);
  }
  if (!insufficient.has('repeatCustomerPercent') && metrics.repeatCustomerPercent !== null) {
    lines.push(`- Repeat customer rate: ${metrics.repeatCustomerPercent.toFixed(1)}%`);
  }

  if (insufficient.size > 0) {
    lines.push('');
    lines.push(
      `Note: Some metrics are still being collected (${[...insufficient].join(', ')}). Include a brief note that data is still being collected for these.`,
    );
  }

  lines.push('');
  lines.push(
    'Include a suggested action based on the metrics. Keep the briefing under 300 words.',
  );

  return lines.join('\n');
}

/**
 * Build a template briefing when Gemini is unavailable.
 */
function buildTemplateBriefing(
  founderFirstName: string,
  businessName: string,
  metrics: DailyMetrics,
): string {
  const insufficient = new Set(metrics.insufficientDataFields);
  const lines: string[] = [
    `Good morning, ${founderFirstName}! 👋 Here's your daily briefing for ${businessName}.`,
    '',
    '📊 *Key Metrics:*',
  ];

  if (!insufficient.has('revenue') && metrics.revenue !== null) {
    lines.push(`• Revenue: ₹${metrics.revenue.toLocaleString('en-IN')}`);
  }
  if (!insufficient.has('revenueChangePercent') && metrics.revenueChangePercent !== null) {
    const sign = metrics.revenueChangePercent >= 0 ? '+' : '';
    const emoji = metrics.revenueChangePercent >= 0 ? '📈' : '📉';
    lines.push(`• Revenue change: ${emoji} ${sign}${metrics.revenueChangePercent.toFixed(1)}% vs yesterday`);
  }
  if (!insufficient.has('orderCount') && metrics.orderCount !== null) {
    lines.push(`• Orders: ${metrics.orderCount}`);
  }
  if (!insufficient.has('bestSellingProduct') && metrics.bestSellingProduct) {
    lines.push(`• Best seller: ${metrics.bestSellingProduct}`);
  }
  if (!insufficient.has('adSpend') && metrics.adSpend !== null) {
    lines.push(`• Ad spend: ₹${metrics.adSpend.toLocaleString('en-IN')}`);
  }
  if (!insufficient.has('repeatCustomerPercent') && metrics.repeatCustomerPercent !== null) {
    lines.push(`• Repeat customers: ${metrics.repeatCustomerPercent.toFixed(1)}%`);
  }

  if (insufficient.size > 0) {
    lines.push('');
    lines.push(
      `ℹ️ Some data is still being collected: ${[...insufficient].join(', ')}. Check back soon!`,
    );
  }

  lines.push('');
  lines.push('💡 *Suggested Action:* Review your top-performing products and consider a targeted promotion to boost today\'s sales.');

  return lines.join('\n');
}


// ---------------------------------------------------------------------------
// generateMarketingContent (Task 10.6)
// ---------------------------------------------------------------------------

/**
 * Generate marketing content for a founder.
 *
 * Content types:
 *  - instagram_caption: hook + product benefit + CTA
 *  - reel_ideas: minimum 3 concepts with title, content angle, hook line
 *  - ad_copy: headline (≤40 chars), primary text (≤125 chars), CTA phrase
 *
 * Uses business name, category, and top products for personalisation.
 * Defaults to best-selling product when no topic is specified.
 *
 * Requirements: 5.1–5.6
 */
export async function generateMarketingContent(
  businessProfileId: string,
  contentType: MarketingContentType,
  topic?: string,
): Promise<string> {
  const context = await getBusinessContext(businessProfileId);
  if (!context) {
    return 'Unable to generate marketing content — business profile not found.';
  }

  const subject = topic ?? context.bestSellingProduct ?? 'your product';

  const prompt = buildMarketingPrompt(context, contentType, subject);

  const MARKETING_TIMEOUT_MS = 15_000;

  let content: string;
  try {
    const client = getGroqClient();

    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error('Marketing content generation timed out after 15 seconds')),
        MARKETING_TIMEOUT_MS,
      ),
    );

    const completionPromise = client.chat.completions.create({
      model: GROQ_MODEL,
      messages: [
        {
          role: 'system',
          content: 'You are FounderOS, an AI marketing assistant for Indian D2C founders. Generate compelling, concise marketing content. Use simple language. Be creative and actionable.',
        },
        { role: 'user', content: prompt },
      ],
      max_tokens: 500,
      temperature: 0.8,
    });

    const result = await Promise.race([completionPromise, timeoutPromise]);
    content = result.choices[0]?.message?.content ?? buildTemplateMarketingContent(context, contentType, subject);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Groq API error in generateMarketingContent:', err);
    content = buildTemplateMarketingContent(context, contentType, subject);
  }

  return content;
}

/**
 * Build the prompt for marketing content generation.
 */
function buildMarketingPrompt(
  context: BusinessContext,
  contentType: MarketingContentType,
  subject: string,
): string {
  const businessName = context.businessName;
  const category = context.businessCategory;

  switch (contentType) {
    case 'instagram_caption':
      return `Generate an Instagram caption for ${businessName}, a ${category} brand. The post is about: ${subject}. Include a hook, product benefit, and call-to-action. Keep it under 150 words.`;

    case 'reel_ideas':
      return `Generate 3 Instagram Reel ideas for ${businessName}, a ${category} brand. Focus on: ${subject}. For each idea, provide: (1) Title, (2) Content angle, (3) Hook line. Be creative and engaging.`;

    case 'ad_copy':
      return `Generate Meta Ads copy for ${businessName}, a ${category} brand. The ad is about: ${subject}. Provide: (1) Headline (under 40 characters), (2) Primary text (under 125 characters), (3) Call-to-action phrase. Be concise and compelling.`;

    default:
      return `Generate marketing content for ${businessName} about ${subject}.`;
  }
}

/**
 * Build template marketing content when Gemini is unavailable.
 */
function buildTemplateMarketingContent(
  context: BusinessContext,
  contentType: MarketingContentType,
  subject: string,
): string {
  const businessName = context.businessName;

  switch (contentType) {
    case 'instagram_caption':
      return `✨ Introducing ${subject} from ${businessName}! 🎉\n\nExperience the perfect blend of quality and style. Whether you're looking to elevate your everyday or treat yourself to something special, ${subject} has you covered.\n\n👉 Shop now and discover why our customers love it! Link in bio. 💚\n\n#${businessName.replace(/\s+/g, '')} #${subject.replace(/\s+/g, '')} #ShopLocal #IndianBrand`;

    case 'reel_ideas':
      return `🎬 *Reel Idea 1: Behind the Scenes*\nTitle: "How We Make ${subject}"\nContent Angle: Show the craftsmanship and care that goes into creating ${subject}.\nHook Line: "Ever wondered what goes into making ${subject}? Here's a sneak peek!"\n\n🎬 *Reel Idea 2: Customer Testimonial*\nTitle: "Why Our Customers Love ${subject}"\nContent Angle: Feature real customer reviews and unboxing moments.\nHook Line: "Don't just take our word for it — hear what our customers have to say!"\n\n🎬 *Reel Idea 3: Product Demo*\nTitle: "3 Ways to Use ${subject}"\nContent Angle: Showcase versatile uses or styling tips for ${subject}.\nHook Line: "You've been using ${subject} wrong — here's how to get the most out of it!"`;

    case 'ad_copy':
      return `*Headline:* ${subject} — Shop Now!\n\n*Primary Text:* Discover ${subject} from ${businessName}. Quality you can trust, style you'll love. Limited stock — order today!\n\n*CTA:* Shop Now`;

    default:
      return `Marketing content for ${businessName} about ${subject}.`;
  }
}

