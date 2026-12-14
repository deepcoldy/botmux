import { describe, expect, it } from 'vitest';
import { findHostedCredentialLeaks } from './helpers/hosted-credential-leak.js';

// The exact CI collision id from issue #5218; in the real test this is the
// value returned by the trusted job handle (`job.id`).
const COLLISION_ID = 'bot_5pq6t1bohbt_mxmfxz9l';
const allowJobId = { allowedIdentifiers: [COLLISION_ID] } as const;

describe('hosted credential leak detector', () => {
  it('the issue #5218 collision id really contains hbt', () => {
    // 正对照：这个 ID 正是 CI 误报里的随机 job id，旧整文本断言在它上面必挂。
    expect(COLLISION_ID).toContain('hbt');
    // 没有可信 ID 白名单时，检测器按裸标记把它报为泄漏——证明检测确实看得到。
    expect(findHostedCredentialLeaks({ id: COLLISION_ID })).toHaveLength(1);
  });

  it('allows the concrete trusted job id in a realistic draft shape', () => {
    const draft = {
      version: 1,
      jobs: [
        {
          snapshot: {
            id: COLLISION_ID,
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
    expect(findHostedCredentialLeaks(draft, allowJobId)).toEqual([]);
  });

  it.each([
    'bot_5pq6t1bohbt_mxmfxz9l', // hbt 落在随机段尾部（issue 原例）
    'bot_hbt3k9x2a7q_mxmfxz9l', // hbt 落在随机段开头
    'bot_abc9hbt2_mxmfxz9l', // hbt 夹在随机段中间
    'bot_mxmfxz9l_hbt3k9x2a7q', // hbt 落在时间段
    'botperm_7hbt4k2p_q8x',
  ])('tolerates hbt in the exact trusted id %s only when that id is allowed', id => {
    const allow = { allowedIdentifiers: [id] };
    expect(findHostedCredentialLeaks({ id }, allow)).toEqual([]);
    expect(findHostedCredentialLeaks([{ snapshot: { id } }], allow)).toEqual([]);
    // 同一个字符串若未被确认为可信 ID，仍是标记泄漏（不能靠形状豁免）。
    expect(findHostedCredentialLeaks({ id })).toHaveLength(1);
  });

  it('catches id-shaped credential values that are not the trusted id', () => {
    // normalizeHostedCredential 不禁止 bot_ 前缀；这些值即使长得像 ID，
    // 只要不是调用方从可信 ID 字段取出的实际 job id，就必须拦截。
    expect(findHostedCredentialLeaks({ note: 'bot_hbt_x' }, allowJobId)).toEqual([
      { path: '$.note', kind: 'credential-value' },
    ]);
    expect(findHostedCredentialLeaks({ message: 'bot_x_yhbt' }, allowJobId)).toEqual([
      { path: '$.message', kind: 'credential-value' },
    ]);
  });

  it('catches hbt markers inside key names, not only the exact hbt key', () => {
    expect(findHostedCredentialLeaks({ hbtToken: 'opaque-secret' }, allowJobId)).toEqual([
      { path: '$.hbtToken', kind: 'credential-key' },
    ]);
  });

  it('masks only exact occurrences of the trusted id, even embedded in text', () => {
    const message = `job ${COLLISION_ID} finished`;
    expect(findHostedCredentialLeaks({ message }, allowJobId)).toEqual([]);
    // 与可信 ID 不同、但同样含 hbt 的拼接串不被中和。
    expect(findHostedCredentialLeaks({ message: 'bot_x_y' + 'hbt' }, allowJobId)).toHaveLength(1);
  });

  it('does not let masking bridge surrounding letters into a new hbt marker', () => {
    // 用一个本身不含 hbt 的可信 id：空串删除会把边界的 h / bt 拼成原本不存在
    // 的 `hbt`；占位符替换保留分隔，不应误报。
    const benignId = 'bot_abc123_xyz';
    const bridged = `h${benignId}bt`;
    expect(bridged).not.toContain('hbt');
    expect(findHostedCredentialLeaks({ note: bridged }, { allowedIdentifiers: [benignId] })).toEqual([]);
  });

  it('never flags non-secret hosted identity or credentialRef path fields', () => {
    const projection = {
      transportMode: 'hosted',
      hostedBotId: 'hb_dashboard',
      hostedPlatformUrl: 'https://platform.example.com',
      credentialRef: '/private/hosted-creds/cli_tsp.json',
    };
    expect(findHostedCredentialLeaks(projection, allowJobId)).toEqual([]);
  });

  it('catches the canonical hbt credential field at any nesting depth', () => {
    const realisticToken = `hbt_hosted_contract_${'a'.repeat(40)}`;
    const leaks = findHostedCredentialLeaks(
      {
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
      },
      allowJobId,
    );
    expect(leaks).toHaveLength(1);
    expect(leaks[0]).toMatchObject({ kind: 'credential-key' });
    expect(leaks[0]?.path).toContain('hbt');
  });

  it('catches an hbt-prefixed token value even when stored under a neutral key', () => {
    const token = `hbt_hosted_contract_${'a'.repeat(40)}`;
    const leaks = findHostedCredentialLeaks({ nested: { note: token } }, allowJobId);
    expect(leaks).toEqual([{ path: '$.nested.note', kind: 'credential-value' }]);
  });

  it.each(['hbt-dashboard', 'hbt-canary', 'hbt-runtime-canary', 'hbt_cli_canary', 'hbt'])(
    'catches the suite canary token value %s as a standalone value',
    canary => {
      expect(findHostedCredentialLeaks({ token: canary }, allowJobId)).toEqual([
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
    // the old raw substring assertion caught these too.
    expect(findHostedCredentialLeaks({ note: token }, allowJobId)).toEqual([
      { path: '$.note', kind: 'credential-value' },
    ]);
  });

  it('catches an hbt token embedded inside surrounding error/debug text', () => {
    const text = `prefix hbt_hosted_contract_${'a'.repeat(40)} suffix`;
    expect(findHostedCredentialLeaks({ error: text }, allowJobId)).toEqual([
      { path: '$.error', kind: 'credential-value' },
    ]);
  });

  it('reports array indices in leak paths without duplicating the key value', () => {
    expect(findHostedCredentialLeaks([{ ok: true }, { hbt: 'hbt_x' }])).toEqual([
      { path: '$[1].hbt', kind: 'credential-key' },
    ]);
  });

  it('stays clean across many ids generated with the production id shape when each is trusted', () => {
    // 生产 ID 形如 `bot_${base36 随机段}_${base36 时间段}`（bot-onboarding.ts）。
    // 调用方把当前 job 的真实 id 作为可信 ID 传入后，无论随机段是否含 hbt 都放行。
    for (let i = 0; i < 2000; i += 1) {
      const id = `bot_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
      expect(findHostedCredentialLeaks({ id }, { allowedIdentifiers: [id] })).toEqual([]);
    }
  });
});
