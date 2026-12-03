import { describe, expect, it, vi } from 'vitest';

const spawnMock = vi.fn();
vi.mock('node:child_process', () => ({ spawn: spawnMock }));

vi.mock('@byted/tsp-creds-provider', () => ({
  LarkCredentialsProvider: {
    createWithSD: vi.fn(async () => ({ retrieveToken: vi.fn(async () => ({ value: 'in-process-token' })) })),
  },
}));

describe('lark clientAssertion provider', () => {
  it('normalizes external-node TSP options without affecting appSecret configs', async () => {
    const { normalizeLarkClientAssertionConfig, larkCredentialParams } = await import('../src/im/lark/client-assertion.js');

    expect(normalizeLarkClientAssertionConfig({
      tsp: {
        psm: 'oec.wms_smart.strategy_inspection_faas',
        mode: 'external-node',
        env: 'BOE',
        runtimeEnv: 'ByteDance',
        doas: { env: 'boe', type: 'zti', extraArgs: ['--proxy-from-env'] },
        helperCwd: '/repo',
        timeoutMs: 15_000,
      },
    })).toEqual({
      tsp: {
        psm: 'oec.wms_smart.strategy_inspection_faas',
        mode: 'external-node',
        env: 'BOE',
        runtimeEnv: 'ByteDance',
        doas: { env: 'boe', type: 'zti', extraArgs: ['--proxy-from-env'] },
        helperCwd: '/repo',
        timeoutMs: 15_000,
      },
    });

    expect(larkCredentialParams({ larkAppSecret: 'secret' })).toEqual({ appSecret: 'secret' });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('keeps the in-process provider path for TSP in Node runtime', async () => {
    const tspMod = await import('@byted/tsp-creds-provider');
    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const provider = createLarkClientAssertionProvider({ tsp: { psm: 'psm.node', env: 'BOE', runtimeEnv: 'ByteDance' } });

    await expect(provider.retrieveToken('accounts.feishu.cn')).resolves.toEqual({ value: 'in-process-token' });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(tspMod.LarkCredentialsProvider.createWithSD).toHaveBeenCalledWith({ psm: 'psm.node', env: 'BOE', runtimeEnv: 'ByteDance' });
  });
});
