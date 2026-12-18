import { describe } from 'vitest';
import { registerTraexStartupReadinessScenarios } from './helpers/worker-traex-startup-readiness.js';

describe('TraeX startup footer variants', () => {
  registerTraexStartupReadinessScenarios([
    'shortcut-only-footer',
    'bare-hint-two-row-footer',
    'truncated-cwd-footer',
    'warning-hint-footer',
    'initialized-single-hint-fresh',
    'initialized-single-hint-resume',
  ]);
});
