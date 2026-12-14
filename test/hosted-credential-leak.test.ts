import { describe, expect, it } from 'vitest';
import { findHostedCredentialLeaks } from './helpers/hosted-credential-leak.js';

// The exact CI collision id from issue #5218.
const COLLISION_ID = 'bot_5pq6t1bohbt_mxmfxz9l';

function realisticDraft(id: string, extraBot: Record<string, unknown> = {}) {
  return {
    version: 1,
    jobs: [
      {
        snapshot: {
          id,
          status: 'needs_hosted_enrollment',
          appId: 'cli_tspunbound',
          error: 'platform_not_bound',
        },
        bot: {
          larkAppId: 'cli_tspunbound',
          larkAppSecret: '',
          allowedUsers: ['creator@corp.com'],
          ...extraBot,
        },
      },
    ],
  };
}

describe('hosted credential leak detector', () => {
  it('the issue #5218 collision id really contains hbt', () => {
    expect(COLLISION_ID).toContain('hbt');
  });

  it('exempts the collision id only at the trusted snapshot.id path', () => {
    expect(findHostedCredentialLeaks(realisticDraft(COLLISION_ID))).toEqual([]);
  });

  it.each([
    'bot_5pq6t1bohbt_mxmfxz9l', // hbt 落在随机段尾部（issue 原例）
    'bot_hbt3k9x2a7q_mxmfxz9l', // hbt 落在随机段开头
    'bot_abc9hbt2_mxmfxz9l', // hbt 夹在随机段中间
    'bot_mxmfxz9l_hbt3k9x2a7q', // hbt 落在时间段
    'botperm_7hbt4k2p_q8x',
  ])('tolerates hbt in the generated id %s at snapshot.id', id => {
    expect(findHostedCredentialLeaks(realisticDraft(id))).toEqual([]);
  });

  it('still scans the same id when it appears in a non-identity field', () => {
    // Kimi P2：按值全局豁免会让「泄漏值恰好等于 job.id」的凭证/错误文本漏报。
    const draft = realisticDraft(COLLISION_ID, { note: COLLISION_ID });
    expect(findHostedCredentialLeaks(draft)).toEqual([
      { path: '$.jobs[0].bot.note', kind: 'credential-value' },
    ]);
  });

  it('catches the id embedded inside error/message text even with the same value', () => {
    const draft = realisticDraft(COLLISION_ID);
    (draft.jobs[0].snapshot as Record<string, unknown>).error = `prefix ${COLLISION_ID} suffix`;
    const leaks = findHostedCredentialLeaks(draft);
    expect(leaks).toEqual([
      { path: '$.jobs[0].snapshot.error', kind: 'credential-value' },
    ]);
  });

  it('catches a credential equal to the trusted id under a neutral key', () => {
    // 生产 normalizeHostedCredential 接受任意非空无空白 token，包括这个 id 本身。
    expect(
      findHostedCredentialLeaks({ jobs: [{ snapshot: { id: COLLISION_ID }, bot: { hbt: COLLISION_ID } }] }),
    ).toEqual([{ path: '$.jobs[0].bot.hbt', kind: 'credential-key' }]);
  });

  it('exempts only the exact jobs[*].snapshot.id path, not a bare id field', () => {
    expect(findHostedCredentialLeaks({ id: COLLISION_ID })).toEqual([
      { path: '$.id', kind: 'credential-value' },
    ]);
    expect(findHostedCredentialLeaks({ jobs: [{ id: COLLISION_ID }] })).toEqual([
      { path: '$.jobs[0].id', kind: 'credential-value' },
    ]);
  });

  it('does not treat object-keyed jobs as the array id path', () => {
    // The wildcard must be a numeric array index; object keys "child" / "0"
    // are strings and must stay scanned even though the rendered shape looks alike.
    const secret = 'hbt_live_secret';
    expect(findHostedCredentialLeaks({ jobs: { child: { snapshot: { id: secret } } } })).toEqual([
      { path: '$.jobs.child.snapshot.id', kind: 'credential-value' },
    ]);
    expect(findHostedCredentialLeaks({ jobs: { '0': { snapshot: { id: secret } } } })).toEqual([
      { path: '$.jobs.0.snapshot.id', kind: 'credential-value' },
    ]);
  });

  it('scans recovery id fields even though they look like job ids', () => {
    // recoveryOfJobId is copied verbatim from the HTTP-supplied
    // predecessorJobId (dashboard.ts -> startPermissionRecovery), so it is not
    // generator-trusted and an hbt value must be caught. previousRecoveryJobId
    // is generator-derived but is outside the single exempt path.
    const draft = {
      jobs: [
        {
          snapshot: {
            id: 'bot_1',
            recoveryOfJobId: 'hbt_live_secret',
            previousRecoveryJobId: 'bot_prev8hbt_2',
          },
        },
      ],
    };
    expect(findHostedCredentialLeaks(draft)).toEqual([
      { path: '$.jobs[0].snapshot.recoveryOfJobId', kind: 'credential-value' },
      { path: '$.jobs[0].snapshot.previousRecoveryJobId', kind: 'credential-value' },
    ]);
  });

  it('does not exempt id-shaped credential values at non-identity paths', () => {
    expect(findHostedCredentialLeaks({ note: 'bot_hbt_x' })).toEqual([
      { path: '$.note', kind: 'credential-value' },
    ]);
    expect(findHostedCredentialLeaks({ message: 'bot_x_yhbt' })).toEqual([
      { path: '$.message', kind: 'credential-value' },
    ]);
  });

  it('catches hbt markers inside key names, not only the exact hbt key', () => {
    expect(findHostedCredentialLeaks({ hbtToken: 'opaque-secret' })).toEqual([
      { path: '$.hbtToken', kind: 'credential-key' },
    ]);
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
          bot: { larkTransport: { mode: 'hosted', hostedBotId: 'hb_dashboard', hbt: realisticToken } },
        },
      ],
    });
    expect(leaks).toHaveLength(1);
    expect(leaks[0]).toMatchObject({ kind: 'credential-key' });
    expect(leaks[0]?.path).toContain('hbt');
  });

  it('catches an hbt-prefixed token value even when stored under a neutral key', () => {
    const token = `hbt_hosted_contract_${'a'.repeat(40)}`;
    expect(findHostedCredentialLeaks({ nested: { note: token } })).toEqual([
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

  it('reports array indices in leak paths without duplicating the key value', () => {
    expect(findHostedCredentialLeaks([{ ok: true }, { hbt: 'hbt_x' }])).toEqual([
      { path: '$[1].hbt', kind: 'credential-key' },
    ]);
  });

  it('stays clean across many production-shaped ids placed at snapshot.id', () => {
    for (let i = 0; i < 2000; i += 1) {
      const id = `bot_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
      expect(findHostedCredentialLeaks(realisticDraft(id))).toEqual([]);
    }
  });
});
