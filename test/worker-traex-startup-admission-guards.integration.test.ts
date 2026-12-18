import { describe } from 'vitest';
import { registerTraexStartupReadinessScenarios } from './helpers/worker-traex-startup-readiness.js';

describe('TraeX startup admission guards and native viewport', () => {
  registerTraexStartupReadinessScenarios([
    'blocked-screens',
    'hostile-first',
    'hostile-dialog',
    'session-lock',
    'native-viewport',
    'native-viewport-loading',
    'native-viewport-race',
    'native-viewport-retry',
  ]);
});
