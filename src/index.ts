import 'dotenv/config';
import app from './app';
import { closePool } from './lib/db';
import { closeRedis } from './lib/redis';
import { startAllCronJobs } from './services/scheduler.service';

// ─── Workers ──────────────────────────────────────────────────────────────────
import { inboundMessageWorker } from './workers/inbound-message.worker';
import { dailyBriefingWorker } from './workers/daily-briefing.worker';
import { alertEvaluationWorker } from './workers/alert-evaluation.worker';
import { shopifyPullWorker } from './workers/shopify-pull.worker';
import { razorpayPullWorker } from './workers/razorpay-pull.worker';
import { metaPullWorker } from './workers/meta-pull.worker';
import { sheetsPullWorker } from './workers/sheets-pull.worker';

const PORT = parseInt(process.env.PORT ?? '3000', 10);

const server = app.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.info(`FounderOS server listening on port ${PORT} (${process.env.NODE_ENV ?? 'development'})`);
});

// ─── Start cron jobs ──────────────────────────────────────────────────────────
const cronJobs = startAllCronJobs();

// ─── Graceful shutdown ────────────────────────────────────────────────────────
async function shutdown(signal: string): Promise<void> {
  // eslint-disable-next-line no-console
  console.info(`Received ${signal}. Shutting down gracefully…`);

  // Stop cron jobs
  cronJobs.dailyBriefing.stop();
  cronJobs.dataCollection.stop();
  cronJobs.subscriptionCheck.stop();
  cronJobs.conversationCleanup.stop();

  server.close(async () => {
    try {
      // Close all BullMQ workers
      await Promise.all([
        inboundMessageWorker.close(),
        dailyBriefingWorker.close(),
        alertEvaluationWorker.close(),
        shopifyPullWorker.close(),
        razorpayPullWorker.close(),
        metaPullWorker.close(),
        sheetsPullWorker.close(),
      ]);

      await Promise.all([closePool(), closeRedis()]);
      // eslint-disable-next-line no-console
      console.info('All connections closed. Exiting.');
      process.exit(0);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('Error during shutdown:', err);
      process.exit(1);
    }
  });

  // Force exit after 10 seconds if graceful shutdown stalls
  setTimeout(() => {
    // eslint-disable-next-line no-console
    console.error('Forced shutdown after timeout.');
    process.exit(1);
  }, 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export default server;
