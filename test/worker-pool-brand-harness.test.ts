import { describe, expect, it, vi } from 'vitest';

// Minimal bot-registry mock that deliberately omits getBotBrand (same shape as
// the older card/CoT suites). Accessing the missing ESM mock export throws even
// through `typeof`, so the sliced worker-pool harnesses must fall back safely.
vi.mock('../src/bot-registry.js', () => ({
  normalizeCostDisplay: () => 'off',
  resolveCostDisplay: () => 'off',
  DEFAULT_COST_DISPLAY: 'off',
  getBot: vi.fn(),
  getBotClient: vi.fn(),
  normalizeUsageDisplay: () => 'off',
}));

import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { resolvePoolDependency } from './helpers/worker-pool-function-harness.js';

describe('worker-pool harness brand binding under a partial bot-registry mock', () => {
  it('message harness injects a feishu default when the mock lacks getBotBrand', () => {
    const scope: Record<string, unknown> = {};
    expect(() => loadWorkerPoolMessageHandlers(['absorbed_reply'], scope, true)).not.toThrow();
    const getBrand = scope.getBotBrand as (larkAppId?: string) => string;
    expect(typeof getBrand).toBe('function');
    expect(getBrand('app_test')).toBe('feishu');
  });

  it('function harness dependency proxy resolves getBotBrand without a mock export', () => {
    const getBrand = resolvePoolDependency({}, 'getBotBrand') as (larkAppId?: string) => string;
    expect(typeof getBrand).toBe('function');
    expect(getBrand('app_test')).toBe('feishu');
  });
});
