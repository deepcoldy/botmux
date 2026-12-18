import { describe } from 'vitest';
import { registerTraexStartupReadinessScenarios } from './helpers/worker-traex-startup-readiness.js';

describe('TraeX startup provisional threads and Web protocol', () => {
  registerTraexStartupReadinessScenarios([
    'provisional-thread-start',
    'provisional-thread-resume',
    'web-protocol-replies',
    'web-protocol-missing-resume',
    'web-color-query-heartbeat',
  ]);
});
