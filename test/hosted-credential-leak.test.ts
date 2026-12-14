import { describe, expect, it } from 'vitest';
import { findHostedCredentialLeaks } from './helpers/hosted-credential-leak.js';

describe('hosted credential leak detector', () => {
  it('the issue #5218 collision id really contains hbt, yet is not a credential leak', () => {
    // 正对照：这个 ID 正是 CI 误报里的随机 job id。旧断言
    // `expect(text).not.toContain('hbt')` 在它上面必然失败，证明风险真实存在。
    const collisionId = 'bot_5pq6t1bohbt_mxmfxz9l';
    expect(collisionId).toContain('hbt');

    // 同一个 ID 放进真实草稿形状（snapshot.id），结构检测器必须放行。
    const draft = {
      version: 1,
      jobs: [
        {
          snapshot: {
            id: collisionId,
            status: 'needs_hosted_enrollment',
            appId: 'cli_tspunbound',
            error: 'platform_not_bound',
          },
          bot: {
            larkAppId: 'cli_tspunbound',
            larkAppSecret: '',
            allowedUsers: ['creator@corp.com'],
          },
        },
      ],
    };
    expect(findHostedCredentialLeaks(draft)).toEqual([]);
  });

  it.each([
    'bot_5pq6t1bohbt_mxmfxz9l', // hbt 落在随机段尾部（issue 原例）
    'bot_hbt3k9x2a7q_mxmfxz9l', // hbt 落在随机段开头
    'bot_abc9hbt2_mxmfxz9l', // hbt 夹在随机段中间
    'bot_mxmfxz9l_hbt3k9x2a7q', // hbt 落在时间段
    'botperm_7hbt4k2p_q8x',
  ])('tolerates the hbt substring anywhere in random id %s', id => {
    expect(findHostedCredentialLeaks({ id })).toEqual([]);
    expect(findHostedCredentialLeaks([{ snapshot: { id } }])).toEqual([]);
  });

  it('never flags non-secret hosted identity or credentialRef path fields', () => {
    const projection = {
      transportMode: 'hosted',
      hostedBotId: 'hb_dashboard',
      hostedPlatformUrl: 'https://platform.example.com',
      credentialRef: '/private/hosted-creds/cli_tsp.json',
    };
    expect(findHostedCredentialLeaks(projection)).toEqual([]);
  });

  it('catches the canonical hbt credential field at any nesting depth', () => {
    const realisticToken = `hbt_hosted_contract_${'a'.repeat(40)}`;
    const leaks = findHostedCredentialLeaks({
      version: 1,
      jobs: [
        {
          snapshot: { id: 'bot_1' },
          bot: {
            larkTransport: {
              mode: 'hosted',
              hostedBotId: 'hb_dashboard',
              hbt: realisticToken,
            },
          },
        },
      ],
    });
    expect(leaks).toHaveLength(1);
    expect(leaks[0]).toMatchObject({ kind: 'credential-key' });
    expect(leaks[0]?.path).toContain('hbt');
  });

  it('catches an hbt-prefixed token value even when stored under a neutral key', () => {
    const token = `hbt_hosted_contract_${'a'.repeat(40)}`;
    const leaks = findHostedCredentialLeaks({ nested: { note: token } });
    expect(leaks).toEqual([
      { path: '$.nested.note', kind: 'credential-value' },
    ]);
  });

  it.each(['hbt-dashboard', 'hbt-canary', 'hbt-runtime-canary', 'hbt_cli_canary', 'hbt'])(
    'catches the suite canary token value %s as a standalone value',
    canary => {
      expect(findHostedCredentialLeaks({ token: canary })).toEqual([
        { path: '$.token', kind: 'credential-value' },
      ]);
    },
  );

  it.each([
    ['short underscore token', 'hbt_x'],
    ['short hyphen token', 'hbt-old'],
    ['bare marker', 'hbt'],
  ])('catches the short token %s even without the long contract suffix', (_label, token) => {
    // normalizeHostedCredential only requires a non-empty whitespace-free value;
    // the old raw substring assertion caught these too. The detector must not
    // regress to a minimum-length / anchored token shape.
    expect(findHostedCredentialLeaks({ note: token })).toEqual([
      { path: '$.note', kind: 'credential-value' },
    ]);
  });

  it('catches an hbt token embedded inside surrounding error/debug text', () => {
    const text = `prefix hbt_hosted_contract_${'a'.repeat(40)} suffix`;
    expect(findHostedCredentialLeaks({ error: text })).toEqual([
      { path: '$.error', kind: 'credential-value' },
    ]);
  });

  it('still tolerates a collision id embedded inside an ordinary message', () => {
    const message = 'job bot_5pq6t1bohbt_mxmfxz9l finished';
    expect(findHostedCredentialLeaks({ message })).toEqual([]);
  });

  it('reports array indices in leak paths without duplicating the key value', () => {
    expect(findHostedCredentialLeaks([{ ok: true }, { hbt: 'hbt_x' }])).toEqual([
      { path: '$[1].hbt', kind: 'credential-key' },
    ]);
  });

  it('stays clean across many ids generated with the production id shape', () => {
    // 生产 ID 形如 `bot_${base36 随机段}_${base36 时间段}`（bot-onboarding.ts）。
    // 无论随机段是否恰好含 hbt，形状豁免都不应误伤完整 ID。
    for (let i = 0; i < 2000; i += 1) {
      const id = `bot_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
      expect(findHostedCredentialLeaks({ id })).toEqual([]);
    }
  });
});
