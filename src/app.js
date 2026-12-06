// Wires the pieces together. Everything that needs time, storage or the language
// model receives it through this one object, which is what makes the app testable
// with a fixed clock, a temporary database and a deterministic model adapter.

import { createWorker } from './jobs.js';
import { createGrader } from './review.js';
import { createTitleFetcher } from './titles.js';
import { createDisabledClient, createLiteLlmClient } from './llm/client.js';
import { createDemoAdapter } from './llm/demo-adapter.js';

export function buildLlm(config, { redact, fetchImpl } = {}) {
  if (config.llm.mode === 'demo') return createDemoAdapter();
  if (config.llm.mode === 'off') return createDisabledClient();
  return createLiteLlmClient(config.llm, { redact, fetchImpl });
}

export function createApp({ config, db, clock, llm, log, fetchImpl }) {
  // answerWaitMs: how long an answer request waits for model grading before it
  // returns "still checking" (the page then polls). generateWaitMs: the same for
  // "Retry now" / "Regenerate" on a card.
  const app = { config, db, clock, llm, log, retryDelayMs: 1500, answerWaitMs: 20_000, generateWaitMs: 3_000 };
  app.worker = createWorker(app);
  app.grader = createGrader(app);
  app.titles = createTitleFetcher(app, { fetchImpl });
  /** Called after notes were saved: start card generation and look up missing titles. */
  app.afterCapture = (videoIds = []) => {
    app.worker.kick();
    for (const videoId of videoIds) if (videoId) app.titles.request(videoId);
  };
  return app;
}
