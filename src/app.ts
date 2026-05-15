import express, { Application, Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import path from 'path';
import onboardingRouter from './routes/onboarding';
import webhookRouter from './routes/webhooks';
import razorpayWebhookRouter from './routes/razorpay-webhook';
import authRouter from './routes/auth';
import dashboardRouter from './routes/dashboard';
import debugRouter from './routes/debug';

// Extend Express Request to carry the raw body buffer for webhook signature verification
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      rawBody?: Buffer;
    }
  }
}

const app: Application = express();

// ─── Security headers (helmet) ────────────────────────────────────────────────
// Sets X-Content-Type-Options, X-Frame-Options, Strict-Transport-Security, etc.
app.use(helmet());

// ─── CORS ─────────────────────────────────────────────────────────────────────
// Allow requests from the frontend domain. In production set FRONTEND_URL to
// your actual domain (e.g. https://app.founderos.in).
app.use(cors({
  origin: process.env.FRONTEND_URL ?? 'http://localhost:3000',
  credentials: true,
}));

// ─── HTTPS enforcement (production only) ──────────────────────────────────────
// Redirect plain HTTP requests to HTTPS when running behind a TLS-terminating
// proxy (e.g. AWS ALB / CloudFront) that sets X-Forwarded-Proto.
if (process.env.NODE_ENV === 'production') {
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.headers['x-forwarded-proto'] !== 'https') {
      return res.redirect(301, `https://${req.headers.host}${req.url}`);
    }
    next();
  });
}

// ─── Body parsing ─────────────────────────────────────────────────────────────
// Capture the raw body buffer via the `verify` callback so that the WhatsApp
// webhook route can verify the X-Hub-Signature-256 HMAC against the exact
// bytes Meta signed, while still making the parsed JSON available on req.body.
app.use(
  express.json({
    limit: '1mb',
    verify: (req: Request, _res: Response, buf: Buffer) => {
      req.rawBody = buf;
    },
  }),
);
app.use(express.urlencoded({ extended: true }));

// ─── Static files ─────────────────────────────────────────────────────────────
// Serves public/connect.html at /connect for the integration setup page
app.use(express.static(path.join(__dirname, '..', 'public')));

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ─── Routes ───────────────────────────────────────────────────────────────────
app.use('/api/onboarding', onboardingRouter);
app.use('/webhooks', webhookRouter);
app.use('/webhooks/razorpay', razorpayWebhookRouter);
app.use('/api/auth', authRouter);
app.use('/api/dashboard', dashboardRouter);

// ─── Dev-only debug routes ────────────────────────────────────────────────────
// Exposes pipeline test endpoints (briefing, AI query, alerts) without needing
// a running BullMQ worker or real WhatsApp credentials.
// Disabled in production.
if (process.env.NODE_ENV !== 'production') {
  app.use('/api/debug', debugRouter);
}

// ─── 404 handler ─────────────────────────────────────────────────────────────
app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: 'Not found' });
});

// ─── Global error handler ─────────────────────────────────────────────────────
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  // eslint-disable-next-line no-console
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

export default app;
