import { describe } from 'vitest';
import { registerTraexStartupReadinessScenarios } from './helpers/worker-traex-startup-readiness.js';

describe('TraeX startup composer readiness', () => {
  registerTraexStartupReadinessScenarios([
    'fresh',
    'resume',
    'loaded-banner',
    'per-bot-home',
    'repository-notice',
    'resumed-repository-notice',
    'resumed-repository-notice-held-idle',
  ]);
});
