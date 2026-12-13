/**
 * Claude Code 实时模型目录（`cache/model-catalog/published-*.json`）。
 *
 * CLI 没有模型枚举子命令，但会把签名目录缓存到自己的数据根下，`/model`
 * 选择器就按它渲染。这里守住两件事：缓存里的 id 按选择器顺序原样取出，
 * 以及任何坏输入都 fail-soft 回 null（调用方回退静态快照）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claudeConfigIdentity,
  detectClaudeModels,
  detectModelsViaEndpoint,
  endpointTarget,
  parseClaudeModelCapabilities,
  parseClaudeModelCatalog,
  parseClaudeModelPicker,
  parseEndpointModelsJson,
  readClaudeModelCatalogFromRoot,
} from '../src/adapters/cli/claude-model-catalog.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';

const tempRoots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'botmux-claude-catalog-'));
  tempRoots.push(root);
  return root;
}

/** 在数据根下写一份 published-*.json。 */
function writeCatalog(root: string, name: string, body: unknown): string {
  const dir = join(root, 'cache', 'model-catalog');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(body));
  return path;
}

/** 与真实缓存同形的目录文档。 */
function catalogDocument(models: { id: string; section?: string }[]): unknown {
  return {
    $schema: 'https://downloads.claude.ai/model-catalog/v1/schema.json',
    schema_version: 1,
    version: 1,
    surfaces: {
      cc: {
        model_selector_config: [
          { id: 'cc', models: models.map(m => ({ id: m.id, name: m.id, section: m.section ?? 'main' })) },
        ],
      },
    },
  };
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('parseClaudeModelCatalog', () => {
  it('按选择器顺序取 cc surface 的模型 id，并去重', () => {
    const doc = catalogDocument([
      { id: 'claude-opus-5-5' },
      { id: 'claude-sonnet-5-5' },
      { id: 'claude-opus-5-5' },
      { id: 'claude-haiku-4-5-20251001', section: 'overflow' },
    ]);
    expect(parseClaudeModelCatalog(doc)).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-4-5-20251001',
    ]);
  });

  it('接受缓存外壳（document 为对象）', () => {
    const envelope = { version: 2, etag: '"x"', document: catalogDocument([{ id: 'claude-sonnet-5-5' }]) };
    expect(parseClaudeModelCatalog(envelope)).toEqual(['claude-sonnet-5-5']);
  });

  it('接受 document 被落盘成 JSON 字符串的外壳', () => {
    const envelope = { version: 2, document: JSON.stringify(catalogDocument([{ id: 'claude-opus-5-5' }])) };
    expect(parseClaudeModelCatalog(envelope)).toEqual(['claude-opus-5-5']);
  });

  it('cc surface 缺失时退回所有 surface 的并集', () => {
    const doc = {
      surfaces: {
        chat: { model_selector_config: [{ models: [{ id: 'claude-fable-5-2' }] }] },
        cowork: { model_selector_config: [{ models: [{ id: 'claude-opus-5-5' }] }] },
      },
    };
    expect(parseClaudeModelCatalog(doc)).toEqual(['claude-fable-5-2', 'claude-opus-5-5']);
  });

  it('忽略没有 id 的条目与非法结构', () => {
    const doc = {
      surfaces: {
        cc: {
          model_selector_config: [
            { models: [{ name: 'no id' }, { id: '   ' }, { id: 'claude-sonnet-5-5' }] },
            { models: 'not-an-array' },
            null,
          ],
        },
      },
    };
    expect(parseClaudeModelCatalog(doc)).toEqual(['claude-sonnet-5-5']);
  });

  it('没有可用模型时返回 null', () => {
    expect(parseClaudeModelCatalog(null)).toBeNull();
    expect(parseClaudeModelCatalog({})).toBeNull();
    expect(parseClaudeModelCatalog({ surfaces: {} })).toBeNull();
    expect(parseClaudeModelCatalog({ surfaces: { cc: { model_selector_config: [] } } })).toBeNull();
  });
});

describe('readClaudeModelCatalogFromRoot', () => {
  it('读 published-*.json；同一数据根有多份时取 mtime 最新的', () => {
    const root = tempRoot();
    writeCatalog(root, 'published-old.json', catalogDocument([{ id: 'claude-opus-5' }]));
    // 让后写的文件 mtime 严格更大（同毫秒内写入时 utimes 更可靠）
    const newer = writeCatalog(root, 'published-new.json', catalogDocument([{ id: 'claude-opus-5-5' }]));
    const future = new Date(Date.now() + 60_000);
    utimesSync(newer, future, future);

    expect(readClaudeModelCatalogFromRoot(root)).toEqual(['claude-opus-5-5']);
  });

  it('缓存目录缺失或 JSON 损坏时返回 null，不抛异常', () => {
    const root = tempRoot();
    expect(readClaudeModelCatalogFromRoot(root)).toBeNull();

    const dir = join(root, 'cache', 'model-catalog');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'published-broken.json'), '{not json');
    expect(readClaudeModelCatalogFromRoot(root)).toBeNull();
  });
});


describe('claude-code adapter', () => {
  it('把构造时的 configDir 透传给目录读取，而不是恒读 ~/.claude', async () => {
    const root = tempRoot();
    writeCatalog(root, 'published-a.json', catalogDocument([{ id: 'profile-model' }]));

    const adapter = createClaudeCodeAdapter('/usr/local/bin/claude', root);
    // env 里没有 base URL，探测只能落到 configDir 指向的目录。
    expect(await adapter.detectModels!({ env: {} })).toEqual(['profile-model']);
  });
});

describe('parseEndpointModelsJson', () => {
  it('取 OpenAI/Anthropic 的 data[].id', () => {
    expect(parseEndpointModelsJson({
      data: [{ id: 'gpt/gpt-6-astra' }, { id: 'coding-plan/glm-5.3' }, { id: 'gpt/gpt-6-astra' }],
    })).toEqual(['gpt/gpt-6-astra', 'coding-plan/glm-5.3']);
  });

  it('兼容裸 models 数组与纯字符串条目', () => {
    expect(parseEndpointModelsJson({ models: ['a', { id: 'b' }, { name: 'no-id' }] })).toEqual(['a', 'b']);
  });

  it('形状不认识或为空时返回 null', () => {
    expect(parseEndpointModelsJson(null)).toBeNull();
    expect(parseEndpointModelsJson({ data: [] })).toBeNull();
    expect(parseEndpointModelsJson({ nope: 1 })).toBeNull();
  });
});

describe('endpointTarget', () => {
  it('需要 base URL 与凭据同时存在', () => {
    expect(endpointTarget(undefined)).toBeNull();
    expect(endpointTarget({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' })).toBeNull();
    expect(endpointTarget({ ANTHROPIC_AUTH_TOKEN: 't' })).toBeNull();
    expect(endpointTarget({ ANTHROPIC_BASE_URL: 'not a url', ANTHROPIC_AUTH_TOKEN: 't' })).toBeNull();
    expect(endpointTarget({ ANTHROPIC_BASE_URL: 'ftp://x', ANTHROPIC_AUTH_TOKEN: 't' })).toBeNull();
  });

  it('去掉尾部斜杠，API key 也可当凭据', () => {
    expect(endpointTarget({ ANTHROPIC_BASE_URL: 'https://gw.example.com/', ANTHROPIC_API_KEY: 'k' }))
      .toEqual({ base: 'https://gw.example.com', token: 'k' });
  });
});

describe('detectModelsViaEndpoint', () => {
  const env = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'tok' };

  it('打 <base>/v1/models 并带上凭据', async () => {
    const calls: { url: string; headers: Record<string, string>; redirect?: RequestRedirect }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string>, redirect: init.redirect });
      return { ok: true, text: async () => JSON.stringify({ data: [{ id: 'coding-plan/glm-5.3' }] }) };
    }) as unknown as typeof fetch;

    expect(await detectModelsViaEndpoint(env, fetchImpl)).toEqual(['coding-plan/glm-5.3']);
    expect(calls[0]!.url).toBe('http://127.0.0.1:3425/v1/models');
    expect(calls[0]!.headers.authorization).toBe('Bearer tok');
    // 请求携带网关凭据，不允许 Fetch 把它转发到重定向目标。
    expect(calls[0]!.redirect).toBe('error');
  });

  it('非 2xx / 抛错 / 空清单都返回 null', async () => {
    // 非 2xx 的响应体故意放一份合法清单：没有 ok 守卫时它会被当成功返回。
    const status = (code: number, body = '{}') => (async () => ({
      ok: code >= 200 && code < 300,
      text: async () => body,
    })) as unknown as typeof fetch;
    expect(await detectModelsViaEndpoint(env, status(401, JSON.stringify({ data: [{ id: 'unauthorized-model' }] })))).toBeNull();
    expect(await detectModelsViaEndpoint(env, (async () => { throw new Error('boom'); }) as unknown as typeof fetch)).toBeNull();
    expect(await detectModelsViaEndpoint(env, status(200))).toBeNull();
  });

  it('没有 base override 时不发请求', async () => {
    let called = 0;
    const fetchImpl = (async () => { called++; return { ok: true, text: async () => '{}' }; }) as unknown as typeof fetch;
    expect(await detectModelsViaEndpoint(undefined, fetchImpl)).toBeNull();
    expect(called).toBe(0);
  });

  it('按 has_more/last_id 有界翻页，保序合并并去重', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      const after = new URL(url).searchParams.get('after_id');
      const firstPage = Array.from({ length: 20 }, (_, i) => ({ id: `model-${i + 1}` }));
      return {
        ok: true,
        text: async () => JSON.stringify(after ? {
          data: [{ id: 'model-20' }, { id: 'model-21' }],
          has_more: false,
          last_id: 'model-21',
        } : {
          data: firstPage,
          has_more: true,
          last_id: 'model-20',
        }),
      } as Response;
    }) as unknown as typeof fetch;

    const models = await detectModelsViaEndpoint(env, fetchImpl);
    expect(models).toHaveLength(21);
    expect(models?.at(-1)).toBe('model-21');
    expect(calls).toHaveLength(2);
    expect(new URL(calls[1]!).searchParams.get('after_id')).toBe('model-20');
  });

  it('游标重复或后续页失败时返回 null，不把部分目录当权威结果', async () => {
    let repeatedCalls = 0;
    const repeated = (async () => {
      repeatedCalls++;
      return {
        ok: true,
        text: async () => JSON.stringify({
          data: [{ id: 'only-model' }], has_more: true, last_id: 'same-cursor',
        }),
      } as Response;
    }) as unknown as typeof fetch;
    expect(await detectModelsViaEndpoint(env, repeated)).toBeNull();
    expect(repeatedCalls).toBe(2);

    const secondPageFails = (async (url: string) => ({
      ok: !new URL(url).searchParams.has('after_id'),
      text: async () => JSON.stringify({
        data: [{ id: 'partial-model' }], has_more: true, last_id: 'next',
      }),
    }) as Response) as unknown as typeof fetch;
    expect(await detectModelsViaEndpoint(env, secondPageFails)).toBeNull();
  });

  it('Content-Length 已超限时不读响应体', async () => {
    let readBody = false;
    const fetchImpl = (async () => ({
      ok: true,
      headers: { get: (name: string) => (name === 'content-length' ? '2000000' : null) },
      body: null,
      text: async () => { readBody = true; return '{}'; },
    })) as unknown as typeof fetch;

    expect(await detectModelsViaEndpoint(env, fetchImpl)).toBeNull();
    expect(readBody).toBe(false);
  });

  it('流式响应超限时中途放弃，不把整包读进内存', async () => {
    const chunk = new Uint8Array(64 * 1024);
    // 总量远超任何合理上限：只要读到底就说明没有提前放弃。
    const offered = 1024;
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls >= offered) { controller.close(); return; }
        controller.enqueue(chunk);
      },
    });
    const fetchImpl = (async () => ({
      ok: true,
      headers: { get: () => null },
      body,
      // 整读路径会拿到一份合法清单；一旦走 text() 就会「成功」，测试因此咬得住。
      text: async () => JSON.stringify({ data: [{ id: 'should-not-be-used' }] }),
    })) as unknown as typeof fetch;

    expect(await detectModelsViaEndpoint(env, fetchImpl)).toBeNull();
    // 关系断言：必须在上限处停下，而不是把 offered 块全读完再判。
    expect(pulls).toBeGreaterThan(0);
    expect(pulls).toBeLessThan(offered);
  });
});

describe('detectClaudeModels（优先级：端点 → 目录 → null）', () => {
  it('端点环境按 bot overlay > 用户 settings env > 继承 env 叠层（经生产入口）', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'https://from-settings', ANTHROPIC_AUTH_TOKEN: 's-token' },
    }));
    const seen: { url?: string; authorization?: string } = {};
    const fetchImpl = vi.fn(async (url: unknown, init?: { headers?: Record<string, string> }) => {
      seen.url = String(url);
      seen.authorization = init?.headers?.authorization;
      return { ok: true, text: async () => JSON.stringify({ data: [{ id: 'endpoint-model' }] }) };
    }) as unknown as typeof fetch;

    const models = await detectClaudeModels({
      env: { ANTHROPIC_BASE_URL: 'https://inherited', ANTHROPIC_AUTH_TOKEN: 'i-token' },
      configDir: root,
      settingsEnv: { ANTHROPIC_BASE_URL: 'https://from-bot', ANTHROPIC_AUTH_TOKEN: 'b-token' },
      fetchImpl,
    });

    expect(models).toEqual(['endpoint-model']);
    expect(seen.url).toBe('https://from-bot/v1/models');
    expect(seen.authorization).toBe('Bearer b-token');
  });

  it('无 bot overlay 时用户 settings env 覆盖继承 env（生产入口 fetch 断言）', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'https://from-settings', ANTHROPIC_AUTH_TOKEN: 's-token' },
    }));
    const seen: { url?: string; authorization?: string } = {};
    const fetchImpl = vi.fn(async (url: unknown, init?: { headers?: Record<string, string> }) => {
      seen.url = String(url);
      seen.authorization = init?.headers?.authorization;
      return { ok: true, text: async () => JSON.stringify({ data: [{ id: 'endpoint-model' }] }) };
    }) as unknown as typeof fetch;

    const models = await detectClaudeModels({
      env: { ANTHROPIC_BASE_URL: 'https://inherited', ANTHROPIC_AUTH_TOKEN: 'i-token' },
      configDir: root,
      fetchImpl,
    });

    expect(models).toEqual(['endpoint-model']);
    expect(seen.url).toBe('https://from-settings/v1/models');
    expect(seen.authorization).toBe('Bearer s-token');
  });

  it('端点成功时优先用端点，不读目录', async () => {
    const root = tempRoot();
    writeCatalog(root, 'published-a.json', catalogDocument([{ id: 'claude-opus-5-5' }]));
    const fetchImpl = (async () => ({
      ok: true,
      text: async () => JSON.stringify({ data: [{ id: 'coding-plan/deepseek-v4.1-flash' }] }),
    })) as unknown as typeof fetch;

    expect(await detectClaudeModels({
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'tok' },
      configDir: root,
      fetchImpl,
    })).toEqual(['coding-plan/deepseek-v4.1-flash']);
  });

  it('base-only overlay 能搭配 settings token 完成端点探测', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_AUTH_TOKEN: 'settings-token' },
    }));
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      text: async () => JSON.stringify({ data: [{ id: 'gateway-only-model' }] }),
    })) as unknown as typeof fetch;
    const overlay = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' };

    expect(await detectClaudeModels({
      env: overlay,
      settingsEnv: overlay,
      configDir: root,
      fetchImpl,
    })).toEqual(['gateway-only-model']);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('官方账户（无 base override）直接读磁盘目录', async () => {
    const root = tempRoot();
    writeCatalog(root, 'published-a.json', catalogDocument([{ id: 'claude-sonnet-5-5' }]));
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    expect(await detectClaudeModels({ env: {}, configDir: root, fetchImpl }))
      .toEqual(['claude-sonnet-5-5']);
    // 没有 base URL 就不该发请求。
    expect((fetchImpl as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(0);
  });

  it('bot 注入 base URL 时，端点失败不回退官方磁盘目录', async () => {
    const root = tempRoot();
    writeCatalog(root, 'published-a.json', catalogDocument([{ id: 'claude-sonnet-5-5' }]));
    const fetchImpl = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;

    // 网关 bot 的可选集合只有网关知道；官方目录里的 id 它根本跑不到。
    expect(await detectClaudeModels({
      env: { ANTHROPIC_BASE_URL: 'https://gw.example.com', ANTHROPIC_AUTH_TOKEN: 'tok' },
      configDir: root,
      fetchImpl,
    })).toBeNull();
  });

  it('base URL 来自用户 settings.json 时，端点失败仍可回退磁盘目录', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'from-settings' },
    }));
    writeCatalog(root, 'published-a.json', catalogDocument([{ id: 'claude-sonnet-5-5' }]));
    const fetchImpl = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;

    expect(await detectClaudeModels({ env: {}, configDir: root, fetchImpl }))
      .toEqual(['claude-sonnet-5-5']);
  });

  it('端点与目录都不可用时返回 null（调用方回退静态表）', async () => {
    const root = tempRoot();
    const fetchImpl = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect(await detectClaudeModels({ configDir: root, fetchImpl })).toBeNull();
  });
});

describe('parseClaudeModelPicker', () => {
  it('提取 modelPicker.options 中的非空 model 并保序去重，忽略非法项', () => {
    expect(parseClaudeModelPicker({
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [
          { model: ' agent-plan:0:doubao-seed-2-1-pro-260915 ', label: 'Seed 2.1 Pro' },
          null,
          'bare-string',
          42,
          {},
          { model: '   ' },
          { model: 123 },
          { model: 'team-plan:62:gpt-6-2-sol', label: '[apm] GPT-6.2 Sol' },
          { model: 'agent-plan:0:doubao-seed-2-1-pro-260915', label: 'Duplicate' },
        ],
      },
    })).toEqual({
      models: ['agent-plan:0:doubao-seed-2-1-pro-260915', 'team-plan:62:gpt-6-2-sol'],
      replaceBuiltInOptions: true,
    });
  });

  it('replaceBuiltInOptions 仅严格布尔 true 为开启；options 缺失、空或全非法时返回 null', () => {
    expect(parseClaudeModelPicker({
      modelPicker: {
        replaceBuiltInOptions: 'true',
        options: [{ model: 'team-plan:62:gpt-6-2-sol' }],
      },
    })).toEqual({
      models: ['team-plan:62:gpt-6-2-sol'],
      replaceBuiltInOptions: false,
    });

    expect(parseClaudeModelPicker(null)).toBeNull();
    expect(parseClaudeModelPicker({})).toBeNull();
    expect(parseClaudeModelPicker({ modelPicker: { replaceBuiltInOptions: true, options: [] } })).toBeNull();
    expect(parseClaudeModelPicker({
      modelPicker: { replaceBuiltInOptions: true, options: [null, {}, { model: '  ' }, { model: 9 }] },
    })).toBeNull();
    expect(parseClaudeModelPicker({ modelPicker: { options: 'not-an-array' } })).toBeNull();
  });
});

describe('detectClaudeModels — settings.json modelPicker 探测与隔离', () => {
  it('replaceBuiltInOptions=true 且 options 非空时优先返回自定义列表，不混入官方缓存且不等待失效端点', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'bridge-tok' },
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [
          { model: 'agent-plan:0:doubao-seed-evolving-latest-version', label: 'Seed Evolving' },
          { model: 'team-plan:62:gpt-6-2-sol', label: 'GPT-6.2 Sol' },
          { model: 'team-plan:62:gpt-6-2-sol', label: 'Duplicate' },
        ],
      },
    }));
    writeCatalog(root, 'published-a.json', catalogDocument([
      { id: 'claude-opus-5-5' },
      { id: 'claude-sonnet-5-5' },
    ]));
    const fetchImpl = vi.fn(async () => { throw new Error('offline'); }) as unknown as typeof fetch;

    const models = await detectClaudeModels({ env: {}, configDir: root, fetchImpl });
    expect(models).toEqual([
      'agent-plan:0:doubao-seed-evolving-latest-version',
      'team-plan:62:gpt-6-2-sol',
    ]);
    expect(models).not.toContain('claude-opus-5-5');
    expect(models).not.toContain('claude-sonnet-5-5');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('replaceBuiltInOptions 未开启时将自定义项与端点或缓存探测结果保序合并去重', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'bridge-tok' },
      modelPicker: {
        replaceBuiltInOptions: false,
        options: [
          { model: 'team-plan:62:gpt-6-2-sol' },
          { model: 'shared-model' },
        ],
      },
    }));
    writeCatalog(root, 'published-a.json', catalogDocument([
      { id: 'shared-model' },
      { id: 'claude-sonnet-5-5' },
    ]));

    // 端点可用时：自定义项在前，合并端点结果并去重
    const okFetch = (async () => ({
      ok: true,
      text: async () => JSON.stringify({ data: [{ id: 'shared-model' }, { id: 'endpoint-only' }] }),
    })) as unknown as typeof fetch;
    expect(await detectClaudeModels({ env: {}, configDir: root, fetchImpl: okFetch })).toEqual([
      'team-plan:62:gpt-6-2-sol',
      'shared-model',
      'endpoint-only',
    ]);

    // 端点不可用时：自定义项在前，合并官方缓存目录并去重
    const failFetch = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect(await detectClaudeModels({ env: {}, configDir: root, fetchImpl: failFetch })).toEqual([
      'team-plan:62:gpt-6-2-sol',
      'shared-model',
      'claude-sonnet-5-5',
    ]);

    // 端点与官方缓存都缺失时：append 语义下自定义项在前，并保留静态内置候选
    // （非空自定义 live 不能被当成完整目录而丢掉内置模型）。
    const pickerOnlyRoot = tempRoot();
    writeFileSync(join(pickerOnlyRoot, 'settings.json'), JSON.stringify({
      modelPicker: {
        options: [{ model: 'agent-plan:0:glm-5-4-261123' }],
      },
    }));
    expect(await detectClaudeModels({ env: {}, configDir: pickerOnlyRoot, fetchImpl: failFetch })).toEqual([
      'agent-plan:0:glm-5-4-261123',
      'fable', 'opus', 'sonnet', 'haiku',
      'claude-fable-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5-20251001',
    ]);
  });

  it('CLAUDE_CONFIG_DIR 指向的数据根也会读取其 settings.json modelPicker', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [{ model: 'team-plan:62:gpt-6-2-sol' }],
      },
    }));
    expect(await detectClaudeModels({ env: { CLAUDE_CONFIG_DIR: root } })).toEqual([
      'team-plan:62:gpt-6-2-sol',
    ]);
  });

  it('显式 configDir 严格隔离：不回退读取默认 ~/.claude/settings.json 或 CLAUDE_CONFIG_DIR', async () => {
    const homeClaudeDir = join(homedir(), '.claude');
    mkdirSync(homeClaudeDir, { recursive: true });
    const homeSettingsPath = join(homeClaudeDir, 'settings.json');
    writeFileSync(homeSettingsPath, JSON.stringify({
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [{ model: 'host-home-model' }],
      },
    }));
    const envRoot = tempRoot();
    writeFileSync(join(envRoot, 'settings.json'), JSON.stringify({
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [{ model: 'env-root-model' }],
      },
    }));
    const explicitEmpty = tempRoot();
    const explicitOwn = tempRoot();
    writeFileSync(join(explicitOwn, 'settings.json'), JSON.stringify({
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [{ model: 'explicit-profile-model' }],
      },
    }));

    try {
      // 显式空 profile 目录绝不读取 ~/.claude 或 CLAUDE_CONFIG_DIR 的 settings.json
      expect(await detectClaudeModels({ configDir: explicitEmpty, env: { CLAUDE_CONFIG_DIR: envRoot } }))
        .toBeNull();
      // 显式有配置的 profile 目录只读自己的 settings.json
      expect(await detectClaudeModels({ configDir: explicitOwn, env: { CLAUDE_CONFIG_DIR: envRoot } }))
        .toEqual(['explicit-profile-model']);
      // allowImplicitConfigRoot=false 时禁止读取隐式 ~/.claude/settings.json，但显式 configDir 仍可用
      expect(await detectClaudeModels({ env: {}, allowImplicitConfigRoot: false })).toBeNull();
      expect(await detectClaudeModels({ configDir: explicitOwn, allowImplicitConfigRoot: false }))
        .toEqual(['explicit-profile-model']);
    } finally {
      rmSync(homeSettingsPath, { force: true });
    }
  });

  it('settings.json 损坏或 modelPicker.options 含全非法项时 fail-soft 回退既有逻辑', async () => {
    const brokenRoot = tempRoot();
    writeFileSync(join(brokenRoot, 'settings.json'), '{broken');
    writeCatalog(brokenRoot, 'published-a.json', catalogDocument([{ id: 'claude-sonnet-5-5' }]));
    expect(await detectClaudeModels({ env: {}, configDir: brokenRoot })).toEqual(['claude-sonnet-5-5']);

    // replaceBuiltInOptions=true 但 options 全非法时，不应返回空列表，必须回退既有目录
    const invalidPickerRoot = tempRoot();
    writeFileSync(join(invalidPickerRoot, 'settings.json'), JSON.stringify({
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [null, {}, { model: '' }, { model: '   ' }, { model: 123 }],
      },
    }));
    writeCatalog(invalidPickerRoot, 'published-a.json', catalogDocument([{ id: 'claude-opus-5-5' }]));
    expect(await detectClaudeModels({ env: {}, configDir: invalidPickerRoot })).toEqual(['claude-opus-5-5']);
  });

  it('bot 显式覆盖 ANTHROPIC_BASE_URL 时保持端点权威，不被配置根的 modelPicker 劫持', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [{ model: 'host-picker-model' }],
      },
    }));
    const okFetch = (async () => ({
      ok: true,
      text: async () => JSON.stringify({ data: [{ id: 'bot-gateway-model' }] }),
    })) as unknown as typeof fetch;
    const overlay = { ANTHROPIC_BASE_URL: 'https://gw.example.com', ANTHROPIC_AUTH_TOKEN: 'gw-tok' };
    expect(await detectClaudeModels({
      env: overlay,
      settingsEnv: overlay,
      configDir: root,
      fetchImpl: okFetch,
    })).toEqual(['bot-gateway-model']);

    const failFetch = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect(await detectClaudeModels({
      env: overlay,
      settingsEnv: overlay,
      configDir: root,
      fetchImpl: failFetch,
    })).toBeNull();
  });

  it('claudeConfigIdentity 按配置根跟踪 settings.json 变更且隔离不同目录', () => {
    const rootA = tempRoot();
    const rootB = tempRoot();
    const absentA = claudeConfigIdentity({}, rootA);
    const absentB = claudeConfigIdentity({}, rootB);
    expect(absentA).not.toBe(absentB);

    const fileA = join(rootA, 'settings.json');
    writeFileSync(fileA, JSON.stringify({ modelPicker: { options: [{ model: 'a' }] } }));
    const firstA = claudeConfigIdentity({}, rootA);
    expect(firstA).not.toBe(absentA);

    writeFileSync(fileA, JSON.stringify({ modelPicker: { options: [{ model: 'a' }, { model: 'b' }] } }));
    const future = new Date(Date.now() + 60_000);
    utimesSync(fileA, future, future);
    expect(claudeConfigIdentity({}, rootA)).not.toBe(firstA);
  });

  it('claudeConfigIdentity 对同长内容替换且恢复 mtime 的修改仍能区分（内容哈希）', () => {
    const root = tempRoot();
    const file = join(root, 'settings.json');
    // 固定秒级时间戳：两次写入后 size 相同、mtimeMs 完全相同，模拟保留时间戳的复制/部署。
    const fixedTime = 1_700_000_000;
    writeFileSync(file, JSON.stringify({ modelPicker: { options: [{ model: 'model-a' }] } }));
    utimesSync(file, fixedTime, fixedTime);
    const sizeBefore = statSync(file).size;
    const identityBefore = claudeConfigIdentity({}, root);

    writeFileSync(file, JSON.stringify({ modelPicker: { options: [{ model: 'model-b' }] } }));
    utimesSync(file, fixedTime, fixedTime);
    expect(statSync(file).size).toBe(sizeBefore);
    expect(statSync(file).mtimeMs).toBe(fixedTime * 1000);

    // 仅 root:size:mtimeMs 的指纹会保持不变；内容哈希必须让身份变化以触发缓存失效。
    expect(claudeConfigIdentity({}, root)).not.toBe(identityBefore);
  });
});

describe('parseClaudeModelCapabilities', () => {
  it('按声明顺序解析分号分隔的 model=caps 条目并去重，保留带冒号模型 ID', () => {
    expect(parseClaudeModelCapabilities(
      ' agent-plan:0:doubao-seed-2-1-pro-260915 = tools,vision ; '
      + 'team-plan:62:gpt-6-2-sol=tools,thinking; '
      + 'agent-plan:0:doubao-seed-2-1-pro-260915=tools; '
      + 'team-plan:62:claude-opus=ctx=1m,tools;',
    )).toEqual([
      'agent-plan:0:doubao-seed-2-1-pro-260915',
      'team-plan:62:gpt-6-2-sol',
      'team-plan:62:claude-opus',
    ]);
  });

  it('忽略空白片段、缺少等号或空模型名的非法条目；无有效条目或非字符串返回 null', () => {
    expect(parseClaudeModelCapabilities(' ; invalid-entry ; =caps ;   =tools ; model-ok=tools ')).toEqual([
      'model-ok',
    ]);
    expect(parseClaudeModelCapabilities('')).toBeNull();
    expect(parseClaudeModelCapabilities('  ; ; invalid ; =only-caps ')).toBeNull();
    expect(parseClaudeModelCapabilities(null)).toBeNull();
    expect(parseClaudeModelCapabilities(undefined)).toBeNull();
    expect(parseClaudeModelCapabilities(123)).toBeNull();
    expect(parseClaudeModelCapabilities({})).toBeNull();
  });

  it('跳过带 * 的前缀/全局匹配键（能力匹配规则而非具体模型），只保留精确模型', () => {
    expect(parseClaudeModelCapabilities('claude-*=thinking;*=tools;claude-opus-5-5=tools')).toEqual([
      'claude-opus-5-5',
    ]);
    // 全部是通配/全局规则时没有可选项，返回 null 让上层继续回退磁盘目录。
    expect(parseClaudeModelCapabilities('claude-*=thinking;*=tools')).toBeNull();
  });
});

describe('detectClaudeModels — env.CLAUDE_CODE_MODEL_CAPABILITIES 兜底与隔离', () => {
  it('/v1/models 返回 404 且缺少 modelPicker.options 时，兜底返回 env.CLAUDE_CODE_MODEL_CAPABILITIES 模型列表', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        ANTHROPIC_AUTH_TOKEN: 'proxy-tok',
        CLAUDE_CODE_MODEL_CAPABILITIES:
          'agent-plan:0:doubao-seed-2-1-pro=tools,vision;team-plan:62:gpt-6-2-sol=tools,thinking',
      },
    }));
    writeCatalog(root, 'published-a.json', catalogDocument([
      { id: 'claude-opus-5-5' },
    ]));
    const notFoundFetch = vi.fn(async () => ({
      ok: false,
      status: 404,
      text: async () => 'Not Found',
    })) as unknown as typeof fetch;

    const models = await detectClaudeModels({ env: {}, configDir: root, fetchImpl: notFoundFetch });
    expect(models).toEqual([
      'agent-plan:0:doubao-seed-2-1-pro',
      'team-plan:62:gpt-6-2-sol',
    ]);
    expect(notFoundFetch).toHaveBeenCalledOnce();
  });

  it('/v1/models 成功时仍优先返回端点模型，不用 CLAUDE_CODE_MODEL_CAPABILITIES 覆盖', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        ANTHROPIC_AUTH_TOKEN: 'proxy-tok',
        CLAUDE_CODE_MODEL_CAPABILITIES: 'team-plan:62:gpt-6-2-sol=tools',
      },
    }));
    const okFetch = vi.fn(async () => ({
      ok: true,
      text: async () => JSON.stringify({ data: [{ id: 'live-endpoint-model' }] }),
    })) as unknown as typeof fetch;

    expect(await detectClaudeModels({ env: {}, configDir: root, fetchImpl: okFetch }))
      .toEqual(['live-endpoint-model']);
    expect(okFetch).toHaveBeenCalledOnce();
  });

  it('modelPicker.options 为空或全非法且端点 404 时，仍兜底使用 env.CLAUDE_CODE_MODEL_CAPABILITIES', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: { options: [] },
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        ANTHROPIC_AUTH_TOKEN: 'proxy-tok',
        CLAUDE_CODE_MODEL_CAPABILITIES: 'agent-plan:0:seed-pro=tools;team-plan:62:sol=tools',
      },
    }));
    const notFoundFetch = (async () => ({
      ok: false,
      status: 404,
      text: async () => 'Not Found',
    })) as unknown as typeof fetch;

    expect(await detectClaudeModels({ env: {}, configDir: root, fetchImpl: notFoundFetch }))
      .toEqual(['agent-plan:0:seed-pro', 'team-plan:62:sol']);
  });

  it('replaceBuiltInOptions=true 时在端点请求前短路，直接用 picker 而非 CAPABILITIES', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [{ model: 'picker-model-a' }],
      },
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        ANTHROPIC_AUTH_TOKEN: 'proxy-tok',
        CLAUDE_CODE_MODEL_CAPABILITIES: 'cap-only-model=tools',
      },
    }));
    const fetchSpy = vi.fn(async () => ({
      ok: false,
      status: 404,
      text: async () => 'Not Found',
    })) as unknown as typeof fetch;

    expect(await detectClaudeModels({ env: {}, configDir: root, fetchImpl: fetchSpy }))
      .toEqual(['picker-model-a']);
    // replace 短路发生在端点探测之前，不应发起任何 /v1/models 请求。
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('append 模式（replaceBuiltInOptions=false）端点 404 时合并 picker 与磁盘目录，不让 CAPABILITIES 独占', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      modelPicker: {
        replaceBuiltInOptions: false,
        options: [{ model: 'picker-model-a' }],
      },
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        ANTHROPIC_AUTH_TOKEN: 'proxy-tok',
        CLAUDE_CODE_MODEL_CAPABILITIES: 'cap-only-model=tools',
      },
    }));
    writeCatalog(root, 'published-a.json', catalogDocument([{ id: 'disk-model-x' }]));
    const notFoundFetch = vi.fn(async () => ({
      ok: false,
      status: 404,
      text: async () => 'Not Found',
    })) as unknown as typeof fetch;

    // append 语义：picker 自定义项在前，端点失败后接磁盘目录；CAPABILITIES 不参与
    // 这个分支，更不能把磁盘目录顶替掉（回归 Kimi P3：此前没有用例覆盖该分支）。
    expect(await detectClaudeModels({ env: {}, configDir: root, fetchImpl: notFoundFetch }))
      .toEqual(['picker-model-a', 'disk-model-x']);
    expect(notFoundFetch).toHaveBeenCalledOnce();
  });

  it('无端点目标（官方账户/本机 CLI）时，局部 CAPABILITIES 覆盖不得盖掉磁盘签名目录', async () => {
    const root = tempRoot();
    // 只有一条局部能力覆盖（还是前缀/精确匹配器），没有任何 ANTHROPIC_BASE_URL。
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      env: { CLAUDE_CODE_MODEL_CAPABILITIES: 'claude-sonnet-5=-thinking' },
    }));
    writeCatalog(root, 'published-a.json', catalogDocument([
      { id: 'claude-opus-5-5' },
      { id: 'claude-sonnet-5-5' },
      { id: 'claude-haiku-4-5' },
    ]));
    const fetchSpy = vi.fn(async () => ({ ok: true, text: async () => JSON.stringify({ data: [] }) })) as unknown as typeof fetch;

    expect(await detectClaudeModels({ env: {}, configDir: root, fetchImpl: fetchSpy }))
      .toEqual(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5']);
    // 没有端点目标 → 探测根本不应发起。
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('无端点目标且无磁盘目录时，CAPABILITIES 也不被当作目录，返回 null 交上层静态表', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      env: { CLAUDE_CODE_MODEL_CAPABILITIES: 'claude-sonnet-5=-thinking' },
    }));
    expect(await detectClaudeModels({ env: {}, configDir: root })).toBeNull();
  });

  it('只有 base URL 没有凭据时探测不会发起，CAPABILITIES 同样不启用，仍回退磁盘目录', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        CLAUDE_CODE_MODEL_CAPABILITIES: 'cap-only-model=tools',
      },
    }));
    writeCatalog(root, 'published-a.json', catalogDocument([{ id: 'disk-model-y' }]));
    const fetchSpy = vi.fn(async () => ({ ok: true, text: async () => JSON.stringify({ data: [] }) })) as unknown as typeof fetch;

    expect(await detectClaudeModels({ env: {}, configDir: root, fetchImpl: fetchSpy }))
      .toEqual(['disk-model-y']);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('显式 configDir 账号隔离：不串读 ~/.claude 或 CLAUDE_CONFIG_DIR 的 CLAUDE_CODE_MODEL_CAPABILITIES', async () => {
    const homeClaudeDir = join(homedir(), '.claude');
    mkdirSync(homeClaudeDir, { recursive: true });
    const homeSettingsPath = join(homeClaudeDir, 'settings.json');
    writeFileSync(homeSettingsPath, JSON.stringify({
      env: { CLAUDE_CODE_MODEL_CAPABILITIES: 'host-home-cap-model=tools' },
    }));
    const envRoot = tempRoot();
    writeFileSync(join(envRoot, 'settings.json'), JSON.stringify({
      env: { CLAUDE_CODE_MODEL_CAPABILITIES: 'env-root-cap-model=tools' },
    }));
    const explicitEmpty = tempRoot();

    try {
      expect(await detectClaudeModels({ configDir: explicitEmpty, env: { CLAUDE_CONFIG_DIR: envRoot } }))
        .toBeNull();
      expect(await detectClaudeModels({ env: {}, allowImplicitConfigRoot: false })).toBeNull();
    } finally {
      rmSync(homeSettingsPath, { force: true });
    }
  });

  it('显式覆盖 ANTHROPIC_BASE_URL 且端点失败时，不回退到配置根的 CLAUDE_CODE_MODEL_CAPABILITIES', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'settings.json'), JSON.stringify({
      env: { CLAUDE_CODE_MODEL_CAPABILITIES: 'host-cap-model=tools' },
    }));
    const notFoundFetch = (async () => ({
      ok: false,
      status: 404,
      text: async () => 'Not Found',
    })) as unknown as typeof fetch;
    const overlay = { ANTHROPIC_BASE_URL: 'https://gw.example.com', ANTHROPIC_AUTH_TOKEN: 'gw-tok' };

    expect(await detectClaudeModels({
      env: overlay,
      settingsEnv: overlay,
      configDir: root,
      fetchImpl: notFoundFetch,
    })).toBeNull();
  });

  it('CLAUDE_CODE_MODEL_CAPABILITIES 非法或为空时 fail-soft 回退到官方缓存目录或 null', async () => {
    const rootWithCatalog = tempRoot();
    writeFileSync(join(rootWithCatalog, 'settings.json'), JSON.stringify({
      env: { CLAUDE_CODE_MODEL_CAPABILITIES: 'not-valid;=empty;  ' },
    }));
    writeCatalog(rootWithCatalog, 'published-a.json', catalogDocument([{ id: 'claude-sonnet-5-5' }]));
    expect(await detectClaudeModels({ env: {}, configDir: rootWithCatalog })).toEqual(['claude-sonnet-5-5']);

    const rootWithoutCatalog = tempRoot();
    writeFileSync(join(rootWithoutCatalog, 'settings.json'), JSON.stringify({
      env: { CLAUDE_CODE_MODEL_CAPABILITIES: '   ' },
    }));
    expect(await detectClaudeModels({ env: {}, configDir: rootWithoutCatalog })).toBeNull();
  });
});
