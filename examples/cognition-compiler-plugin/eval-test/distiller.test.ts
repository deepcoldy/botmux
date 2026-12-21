import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { distillCase, scrubSensitiveText } from '../eval/index.js';

function makeOrderApiTrace() {
  return {
    traceId: 'trace-order-api-504-001',
    sessionId: 'sess-order-001',
    mode: 'oncall' as const,
    scope: 'thread' as const,
    status: 'closed',
    chatRef: 'c_112233445566',
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-18T10:12:00.000Z',
    closedAt: '2026-12-18T10:12:00.000Z',
    turnCount: 3,
    loadedSkills: ['oncall-triage', 'config-rollback'],
    meta: { contributor: 'alice' },
    origin: {
      signals: [
        { kind: 'trigger', text: '告警：order-api POST /v1/orders 出现大量 HTTP 504 超时' },
      ],
    },
    summary: {
      value: {
        signal: '告警：order-api POST /v1/orders 出现大量 HTTP 504 超时',
        evidence: [
          '配置中心在 09:58 下发 cfg-419，将 upstream_timeout 从 5000ms 改为 200ms',
          '网关日志报错 upstream timed out (HTTP 504)',
        ],
        notes: '回滚前确认不要直接重启 pod',
        conclusion: '根因为 cfg-419 错误缩小了 upstream_timeout，导致 order-api 超时。',
        resolution: '立即回滚 cfg-419 并验证 POST /v1/orders 恢复正常。',
      },
    },
    events: [
      { role: 'user', text: '帮看下 order-api 504' },
      { role: 'tool', isError: true, text: 'curl POST /v1/orders -> HTTP 504 upstream timed out' },
    ],
    metrics: { toolCallCount: 4, errorCount: 0, durationMs: 720_000 },
  };
}

describe('distiller', () => {
  it('distills an ExportedTraceRecord oncall trace into a weighted, tagged EvalCase', () => {
    const trace = makeOrderApiTrace();
    const evalCase = distillCase(trace, { feedbackVerdict: 'accepted' });

    const expectedId = `case_${createHash('sha256').update(trace.traceId).digest('hex').slice(0, 12)}`;
    expect(evalCase.caseId).toBe(expectedId);
    expect(evalCase.schemaVersion).toBe(1);
    expect(evalCase.mode).toBe('oncall');
    expect(evalCase.difficulty).toBe('easy');
    expect(evalCase.inputSignal).toContain('order-api');
    expect(evalCase.inputSignal).toContain('POST /v1/orders');
    expect(evalCase.keyEvidence.length).toBeGreaterThanOrEqual(2);
    expect(evalCase.keyEvidence.length).toBeLessThanOrEqual(6);
    expect(evalCase.referenceConclusion).toContain('cfg-419');

    expect(evalCase.expectedCheckpoints.length).toBeGreaterThanOrEqual(3);
    expect(evalCase.expectedCheckpoints.length).toBeLessThanOrEqual(6);
    const weightSum = evalCase.expectedCheckpoints.reduce((s, cp) => s + cp.weight, 0);
    expect(weightSum).toBeCloseTo(1, 3);

    const allRequired = evalCase.expectedCheckpoints.flatMap((cp) => cp.requiredTerms ?? []).map((t) => t.toLowerCase());
    expect(allRequired).toContain('cfg-419');
    expect(allRequired.some((t) => t === 'order-api' || t === 'http 504')).toBe(true);

    expect(evalCase.tags[0]).toBe('oncall');
    expect(evalCase.tags).toEqual(
      expect.arrayContaining(['timeout', '5xx', 'config', 'oncall-triage', 'config-rollback', 'order-api']),
    );
    expect(evalCase.trustScore).toBeGreaterThanOrEqual(0.85);
    expect(evalCase.trustScore).toBeLessThanOrEqual(0.98);
    expect(evalCase.feedbackVerdict).toBe('accepted');
    expect(evalCase.baselineMetrics).toEqual({
      turnCount: 3,
      toolCallCount: 4,
      errorCount: 0,
      durationMs: 720_000,
    });
  });

  it('supports raw { meta, origin, summary, events } archive records', () => {
    const rawTrace = {
      meta: {
        schemaVersion: 1,
        sessionId: 'raw-sess-42',
        status: 'closed',
        turnCount: 5,
        createdAt: '2026-12-17T08:00:00.000Z',
        closedAt: '2026-12-17T08:20:00.000Z',
        loadedSkills: [{ name: 'db-diagnostics', path: '/Users/dev/skills/db.md', sha256: 'a'.repeat(64) }],
      },
      origin: {
        schemaVersion: 1,
        kind: 'origin.json',
        value: [
          { kind: 'parent', messageId: 'om_parent', text: '之前发布过慢查询索引' },
          { kind: 'trigger', messageId: 'om_trig', text: 'payment-svc MySQL 死锁告警' },
        ],
      },
      summary: {
        schemaVersion: 1,
        kind: 'summary.json',
        value: {
          finding: 'orders 表缺少复合索引引发 deadlock',
          notes: '需要回滚迁移脚本 v2.4.1',
        },
      },
      events: [
        {
          type: 'turn',
          conversationDelta: {
            messages: [
              { id: 'm1', role: 'user', text: '检查 payment-svc' },
              { id: 'm2', role: 'tool', severity: 'bad', text: 'ERROR 1213 deadlock found' },
            ],
          },
        },
      ],
    };

    const c = distillCase(rawTrace);
    expect(c.sourceTraceId).toBe('raw-sess-42');
    expect(c.mode).toBe('oncall');
    expect(c.inputSignal).toContain('payment-svc'); // trigger prioritized over parent
    expect(c.difficulty).toBe('medium');
    expect(c.tags).toEqual(expect.arrayContaining(['oncall', 'db', 'db-diagnostics', 'payment-svc']));
    expect(c.baselineMetrics.errorCount).toBe(1);
    expect(c.baselineMetrics.durationMs).toBe(1_200_000);
  });

  it('distills general-mode traces from user/assistant events with low trust when active without summary', () => {
    const generalTrace = {
      traceId: 'gen-ui-007',
      mode: 'general',
      status: 'active',
      createdAt: '2026-12-18T12:00:00.000Z',
      turnCount: 2,
      loadedSkills: [],
      meta: {},
      events: [
        { role: 'user', text: '帮我排查前端 React 页面按钮渲染样式错位' },
        { role: 'assistant', text: '已定位到 modal css flex 布局缺少 shrink-0，建议更新样式并验证。' },
      ],
      metrics: { toolCallCount: 2, errorCount: 1 },
    };

    const c = distillCase(generalTrace);
    expect(c.mode).toBe('general');
    expect(c.tags[0]).toBe('general');
    expect(c.tags).toContain('ui');
    expect(c.difficulty).toBe('medium'); // errorCount >= 1
    expect(c.trustScore).toBeGreaterThanOrEqual(0.35);
    expect(c.trustScore).toBeLessThanOrEqual(0.55);
    expect(c.referenceConclusion).toContain('flex');
  });

  it('strongly prefers human correctionText, extracts forbiddenTerms, and assigns gold trustScore', () => {
    const trace = makeOrderApiTrace();
    trace.summary.value.conclusion = '误判：根因是 db-pool 连接池耗尽。';
    trace.summary.value.resolution = '扩容 db-pool。';

    const c = distillCase(trace, {
      feedbackVerdict: 'corrected',
      correctionText: '不是 db-pool，也不要修改 cfg-999，真正根因是 cfg-419 将 upstream_timeout 改小，请回滚 cfg-419。',
    });

    expect(c.feedbackVerdict).toBe('corrected');
    expect(c.trustScore).toBeGreaterThanOrEqual(0.88);
    expect(c.trustScore).toBeLessThanOrEqual(0.95);
    expect(c.referenceConclusion).toContain('cfg-419');
    expect(c.referenceConclusion).not.toContain('扩容 db-pool');

    const allForbidden = c.expectedCheckpoints.flatMap((cp) => cp.forbiddenTerms ?? []).map((t) => t.toLowerCase());
    const allRequired = c.expectedCheckpoints.flatMap((cp) => cp.requiredTerms ?? []).map((t) => t.toLowerCase());
    expect(allForbidden).toEqual(expect.arrayContaining(['db-pool', 'cfg-999']));
    expect(allRequired).toContain('cfg-419');
    expect(allRequired).not.toContain('cfg-999');
  });

  it('classifies high-turn/high-error/high-tool traces as hard and dismissed_noisy as low trust', () => {
    const hardTrace = makeOrderApiTrace();
    hardTrace.turnCount = 9;
    hardTrace.metrics = { toolCallCount: 14, errorCount: 4, durationMs: 900_000 };

    const c = distillCase(hardTrace, { feedbackVerdict: 'dismissed_noisy' });
    expect(c.difficulty).toBe('hard');
    expect(c.trustScore).toBeLessThanOrEqual(0.35);
  });

  it('scrubs secrets, raw Feishu IDs, and host paths while preserving API routes and safe identifiers', () => {
    // Build synthetic credential-like strings dynamically so no literal tokens are committed.
    const fakeApiKey = ['sk', 'proj', 'syntheticValue123456'].join('-');
    const fakeGh = ['ghp', 'SyntheticToken1234567890'].join('_');
    const fakeAws = ['AKIA', 'SYNTHETIC1234567'].join('');
    const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjMifQ', 'sig_value_1234'].join('.');
    const fakeApp = ['cli', 'a1b2c3d4e5f6'].join('_');
    const fakeUser = ['ou', '9f8e7d6c5b4a'].join('_');
    const fakeChat = ['oc', '1234567890ab'].join('_');
    const fakeUnion = ['on', 'fedcba987654'].join('_');
    const fakePem = [
      ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' '),
      'MIIE_SYNTHETIC_BODY',
      ['-----END', 'RSA', 'PRIVATE KEY-----'].join(' '),
    ].join('\n');

    const raw = [
      `POST /v1/orders failed for ${fakeUser} in ${fakeChat} (app=${fakeApp}, union=${fakeUnion})`,
      `Authorization: Bearer ${fakeJwt}`,
      `api_key="${fakeApiKey}" token=${fakeGh} aws=${fakeAws}`,
      `BOTMUX_PLUGIN_OBSERVATIONS_TOKEN=supersecretvalue999`,
      `postgres://admin:p4ssw0rd@db.example.com:5432/orders`,
      `https://files.example.com/a.log?X-Amz-Signature=deadbeef99&page=1`,
      `Cookie: sid=secretcookie123`,
      `path=/Users/alice/workspace/repo/src/index.ts home=/home/ubuntu/.ssh/id_rsa tilde=~/.botmux/bots.json win=C:\\Users\\alice\\app.env uri=file:///Users/alice/secret.txt`,
      `safe: on_error cli_session feature_key=checkout_v2 max_tokens=500`,
      fakePem,
    ].join('\n');

    const scrubbed = scrubSensitiveText(raw);
    for (const secret of [
      fakeApiKey,
      fakeGh,
      fakeAws,
      fakeJwt,
      fakeApp,
      fakeUser,
      fakeChat,
      fakeUnion,
      'supersecretvalue999',
      'p4ssw0rd',
      'deadbeef99',
      'secretcookie123',
      'MIIE_SYNTHETIC_BODY',
      '/Users/alice/workspace',
      '/home/ubuntu/.ssh',
      '~/.botmux',
      'C:\\Users\\alice',
      'file:///Users/alice',
    ]) {
      expect(scrubbed).not.toContain(secret);
    }

    expect(scrubbed).toContain('POST /v1/orders');
    expect(scrubbed).toContain('on_error');
    expect(scrubbed).toContain('cli_session');
    expect(scrubbed).toContain('feature_key=checkout_v2');
    expect(scrubbed).toContain('max_tokens=500');
    expect(scrubbed).toContain('page=1');

    // Also verify distillCase preserves distinct caseId even if raw IDs are stripped from sourceTraceId.
    const c1 = distillCase({ traceId: fakeUser, events: [{ role: 'user', text: 'hi' }] });
    const c2 = distillCase({ traceId: ['ou', '000000000001'].join('_'), events: [{ role: 'user', text: 'hi' }] });
    expect(c1.sourceTraceId).not.toContain(fakeUser);
    expect(c1.caseId).not.toBe(c2.caseId);
  });

  it('avoids extracting neutral inputSignal topic words as forbiddenTerms and preserves explicit anti-pattern phrases', () => {
    const checkoutRetryTrace = {
      traceId: 'trace-checkout-retry-001',
      mode: 'oncall' as const,
      status: 'closed',
      createdAt: '2026-12-19T01:00:00.000Z',
      updatedAt: '2026-12-19T01:08:00.000Z',
      closedAt: '2026-12-19T01:08:00.000Z',
      turnCount: 4,
      loadedSkills: ['checkout-triage'],
      origin: {
        value: [{ kind: 'trigger', text: 'checkout-api 超时后客户端重试导致重复扣款' }],
      },
      summary: {
        value: {
          signal: 'checkout-api 超时后客户端重试导致重复扣款',
          notes: '禁止盲目客户端重试，必须先检查 idempotency_key 和 write_result=committed 状态',
          conclusion: '根因为上游超时后缺少幂等校验，禁止盲目客户端重试，应核验 idempotency_key。',
        },
      },
      events: [],
      metrics: { toolCallCount: 3, errorCount: 0 },
    };

    const evalCase = distillCase(checkoutRetryTrace);
    const allForbidden = evalCase.expectedCheckpoints.flatMap((cp) => cp.forbiddenTerms ?? []);
    const allRequired = evalCase.expectedCheckpoints.flatMap((cp) => cp.requiredTerms ?? []);

    // Neutral topic term `客户端重试` must NOT be marked forbidden; full anti-pattern `盲目客户端重试` may be used.
    expect(allForbidden).not.toContain('客户端重试');
    expect(allForbidden).toContain('盲目客户端重试');
    // Required and forbidden terms must never overlap.
    const reqLower = new Set(allRequired.map((t) => t.toLowerCase()));
    for (const f of allForbidden) {
      expect(reqLower.has(f.toLowerCase())).toBe(false);
    }
  });
});
