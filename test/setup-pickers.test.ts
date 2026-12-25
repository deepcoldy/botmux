import { describe, expect, it, vi } from 'vitest';

const iconRender = vi.hoisted(() => ({
  override: undefined as undefined | typeof import('../src/services/bot-app-icon.js').renderBotAppIconPng,
}));
vi.mock('../src/services/bot-app-icon.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/bot-app-icon.js')>();
  return {
    ...actual,
    renderBotAppIconPng: (...args: Parameters<typeof actual.renderBotAppIconPng>) =>
      iconRender.override ? iconRender.override(...args) : actual.renderBotAppIconPng(...args),
  };
});

import { BOTMUX_APP_ICON_BASE64 } from '../src/setup/app-icon-data.js';
import { validateAvatarPng } from '../src/services/open-platform-rename.js';
import { computeViewportTop, matchesSelectItem, pickChoice, truncateToWidth } from '../src/setup/interactive-select.js';
import {
  createOpenPlatformAppWithClient,
  listOpenPlatformApps,
  fetchOpenPlatformAppSecret,
  probeOpenPlatformAppCredential,
  nextAppVersion,
  OpenPlatformApiError,
  type OpenPlatformApiClient,
} from '../src/setup/open-platform-automation.js';

/** 假 readline：按队列吐答案，队列空了回空串（模拟 stdin 关闭 / EIO 兜底）。 */
function fakeRl(answers: string[]) {
  return {
    question(_q: string, cb: (answer: string) => void) {
      cb(answers.shift() ?? '');
    },
  } as any;
}

// vitest 进程的 stdin/stdout 不是 TTY，pickChoice 走「序号文本输入」回退分支。
describe('pickChoice non-TTY fallback', () => {
  const ITEMS = [{ label: '甲' }, { label: '乙', hint: 'b' }, { label: '丙' }];

  it('returns the default index on empty input', async () => {
    expect(await pickChoice(fakeRl(['']), { title: 't', items: ITEMS, defaultIndex: 1 })).toBe(1);
  });

  it('returns null on empty input without a default', async () => {
    expect(await pickChoice(fakeRl(['']), { title: 't', items: ITEMS })).toBe(null);
  });

  it('parses a 1-based number into a 0-based index', async () => {
    expect(await pickChoice(fakeRl(['3']), { title: 't', items: ITEMS, defaultIndex: 0 })).toBe(2);
  });

  it('re-asks on invalid input until a valid pick, and falls back to default when input dries up', async () => {
    expect(await pickChoice(fakeRl(['9', 'abc', '2']), { title: 't', items: ITEMS, defaultIndex: 0 })).toBe(1);
    // 无效输入后 stdin 干涸（后续恒空串）→ 回默认值而不是死循环
    expect(await pickChoice(fakeRl(['9']), { title: 't', items: ITEMS, defaultIndex: 2 })).toBe(2);
  });

  it('returns null for an empty item list', async () => {
    expect(await pickChoice(fakeRl(['1']), { title: 't', items: [] })).toBe(null);
  });

  it('toggles language on "l" or "L" when allowLangToggle is true', async () => {
    const { getDefaultLocale, setDefaultLocale } = await import('../src/i18n/index.js');
    setDefaultLocale('zh');
    let callCount = 0;
    const factory = () => {
      callCount++;
      return {
        title: getDefaultLocale() === 'zh' ? '中文标题' : 'English Title',
        items: ITEMS,
        defaultIndex: 0,
      };
    };
    const res = await pickChoice(fakeRl(['L', '2']), factory, { allowLangToggle: true });
    expect(res).toBe(1);
    expect(getDefaultLocale()).toBe('en');
    expect(callCount).toBeGreaterThanOrEqual(2);
    setDefaultLocale('zh');
  });
});

describe('computeViewportTop (长列表视口滚动)', () => {
  it('keeps everything at 0 when the list fits', () => {
    expect(computeViewportTop(5, 0, 8, 10)).toBe(0);
    expect(computeViewportTop(7, 3, 8, 10)).toBe(0);
  });

  it('scrolls down to keep the cursor visible and clamps at the end', () => {
    expect(computeViewportTop(0, 0, 40, 10)).toBe(0);
    expect(computeViewportTop(10, 0, 40, 10)).toBe(1);   // 光标越过窗口底部 → 下移一行
    expect(computeViewportTop(39, 25, 40, 10)).toBe(30); // 尾部 clamp
  });

  it('scrolls up when the cursor wraps back above the window', () => {
    expect(computeViewportTop(0, 30, 40, 10)).toBe(0);   // 底部 wrap 回顶部
    expect(computeViewportTop(29, 30, 40, 10)).toBe(29);
  });
});

describe('truncateToWidth', () => {
  it('keeps short strings and truncates long ones with an ellipsis', () => {
    expect(truncateToWidth('abc', 10)).toBe('abc');
    expect(truncateToWidth('abcdefghij', 6)).toBe('abcde…');
  });

  it('counts CJK as double width', () => {
    expect(truncateToWidth('机器人列表', 10)).toBe('机器人列表'); // 宽 10 恰好放下
    expect(truncateToWidth('机器人列表很长', 8)).toBe('机器人…');
  });
});

describe('matchesSelectItem', () => {
  it('matches hidden search text used by cascaded CLI groups', () => {
    const item = { label: 'TRAE CLI', submenu: true, searchText: 'traex TRAE CLI 2.0 coco TRAE CLI 1.0' };
    expect(matchesSelectItem(item, 'TRAE')).toBe(true);
    expect(matchesSelectItem(item, 'traex')).toBe(true);
    expect(matchesSelectItem(item, 'codex')).toBe(false);
  });
});

function stubClient(responses: unknown[] | ((path: string, body: unknown) => unknown)): OpenPlatformApiClient & { calls: Array<{ path: string; body: unknown }> } {
  const calls: Array<{ path: string; body: unknown }> = [];
  const queue = Array.isArray(responses) ? [...responses] : null;
  // 镜像真实 client:业务错误码(code!==0)会抛 OpenPlatformApiError,而不是把
  // 错误响应当正常返回值——否则 catch 分支永远测不到。
  const throwIfError = (resp: unknown) => {
    if (resp instanceof Error) throw resp;
    const r = resp as { code?: unknown; msg?: unknown };
    if (r && typeof r === 'object' && typeof r.code === 'number' && r.code !== 0) {
      throw new OpenPlatformApiError(`code=${r.code} msg=${r.msg ?? ''}`, resp);
    }
    return resp;
  };
  return {
    apiOrigin: 'https://open.feishu.cn',
    calls,
    async postJson(path: string, body?: unknown) {
      calls.push({ path, body });
      return throwIfError(queue ? queue.shift() : (responses as (p: string, b: unknown) => unknown)(path, body));
    },
    // 语义幂等的 POST（robot/event switch、读 Secret）走这条；stub 里与 postJson
    // 同构记账，好让「调用了哪些 path」的既有断言不受实现分流影响。
    async postJsonIdempotent(path: string, body?: unknown) {
      calls.push({ path, body });
      return throwIfError(queue ? queue.shift() : (responses as (p: string, b: unknown) => unknown)(path, body));
    },
    async postForm(path: string, body: FormData) {
      calls.push({ path, body });
      return throwIfError(queue ? queue.shift() : (responses as (p: string, b: unknown) => unknown)(path, body));
    },
  };
}

describe('listOpenPlatformApps', () => {
  it('parses apps with lenient field names and drops non-cli_ entries', async () => {
    const client = stubClient([{
      code: 0,
      data: {
        apps: [
          { clientId: 'cli_a', name: 'Bot A', description: 'desc' },
          { appId: 'cli_b', appName: 'Bot B' },
          { clientId: 'xx_bad', name: 'nope' },
          { name: 'no-id' },
        ],
        totalCount: 4,
      },
    }]);
    const apps = await listOpenPlatformApps(client);
    expect(apps).toEqual([
      { clientId: 'cli_a', name: 'Bot A', description: 'desc' },
      { clientId: 'cli_b', name: 'Bot B' },
    ]);
    expect(client.calls[0]).toEqual({
      path: '/developers/v1/app/list',
      body: { Count: 100, Cursor: 0, QueryFilter: {} },
    });
  });

  it('pages with Cursor until totalCount is covered', async () => {
    const client = stubClient([
      { code: 0, data: { apps: [{ clientId: 'cli_1', name: '1' }, { clientId: 'cli_2', name: '2' }], totalCount: 3 } },
      { code: 0, data: { apps: [{ clientId: 'cli_3', name: '3' }], totalCount: 3 } },
    ]);
    const apps = await listOpenPlatformApps(client, { pageSize: 2 });
    expect(apps.map(a => a.clientId)).toEqual(['cli_1', 'cli_2', 'cli_3']);
    expect(client.calls.map(c => (c.body as any).Cursor)).toEqual([0, 2]);
  });

  it('stops on a short page even without totalCount', async () => {
    const client = stubClient([
      { code: 0, data: { apps: [{ clientId: 'cli_1', name: '1' }] } },
    ]);
    const apps = await listOpenPlatformApps(client, { pageSize: 2 });
    expect(apps).toHaveLength(1);
    expect(client.calls).toHaveLength(1);
  });
});

describe('fetchOpenPlatformAppSecret', () => {
  it('reads data.secret via the read-only secret endpoint', async () => {
    const client = stubClient([{ code: 0, data: { secret: 's3cret' } }]);
    await expect(fetchOpenPlatformAppSecret(client, 'cli_a')).resolves.toBe('s3cret');
    expect(client.calls[0].path).toBe('/developers/v1/secret/cli_a');
  });

  it('classifies the observed code=0 response without a secret as enforced keyless TSP', async () => {
    const client = stubClient([{ code: 0, data: {} }]);
    await expect(probeOpenPlatformAppCredential(client, 'cli_a')).resolves.toMatchObject({
      kind: 'keyless_tsp_enforced',
    });
    await expect(fetchOpenPlatformAppSecret(stubClient([{ code: 0, data: {} }]), 'cli_a'))
      .rejects.toThrow(/无密钥/);
  });

  it('recognizes an explicit keyless business error without swallowing other API errors', async () => {
    const keyless = new OpenPlatformApiError('disabled', {
      code: 40001, msg: '当前已启用无密钥认证，应用无需携带 App Secret 即可完成鉴权',
    }, 200);
    await expect(probeOpenPlatformAppCredential(stubClient([keyless]), 'cli_a'))
      .resolves.toMatchObject({ kind: 'keyless_tsp_enforced' });

    const unauthorized = new OpenPlatformApiError('HTTP 401', { code: 99991641, msg: '已启用无密钥认证；please log in again' }, 401);
    await expect(probeOpenPlatformAppCredential(stubClient([unauthorized]), 'cli_a'))
      .rejects.toBe(unauthorized);
  });

  it('propagates network failures and rejects ambiguous successful-shaped payloads', async () => {
    const network = new TypeError('fetch failed');
    await expect(probeOpenPlatformAppCredential(stubClient([network]), 'cli_a')).rejects.toBe(network);
    await expect(probeOpenPlatformAppCredential(stubClient([{ data: {} }]), 'cli_a'))
      .rejects.toThrow(/未明确确认无密钥/);
  });
});

describe('createOpenPlatformAppWithClient', () => {
  it('propagates cancellation through upload and prevents every later create/switch write', async () => {
    const calls: string[] = [];
    let releaseUpload!: () => void;
    let uploadStarted!: () => void;
    let uploadSignal: AbortSignal | undefined;
    const started = new Promise<void>(resolve => { uploadStarted = resolve; });
    const controller = new AbortController();
    const client: OpenPlatformApiClient = {
      apiOrigin: 'https://open.feishu.cn',
      postJson: async path => { calls.push(path); return { code: 0, data: {} }; },
      postJsonIdempotent: async path => { calls.push(path); return { code: 0, data: {} }; },
      postForm: async (path, _body, options) => {
        calls.push(path);
        uploadSignal = options?.signal;
        uploadStarted();
        await new Promise<void>(resolve => { releaseUpload = resolve; });
        return { code: 0, data: { url: 'https://cdn.example/botmux.png' } };
      },
    };

    const pending = createOpenPlatformAppWithClient(client, {
      name: 'botmux-cancel',
      creatorUserId: 'u_creator',
      signal: controller.signal,
    });
    await started;
    controller.abort(new Error('user cancelled'));
    releaseUpload();

    await expect(pending).rejects.toMatchObject({ reason: 'aborted' });
    expect(uploadSignal).toBe(controller.signal);
    expect(calls).toEqual(['/developers/v1/app/upload/image']);
    expect(calls.some(path => path.includes('upsert_by_template') || path.includes('/switch/'))).toBe(false);
  });

  it('uploads the icon, creates via template, publishes an enabling version, then reads its secret', async () => {
    const client = stubClient([
      { code: 0, data: { url: 'https://cdn.example/botmux.png' } }, // upload/image
      { code: 0, data: { ClientID: 'cli_new' } },                  // upsert_by_template
      { code: 0 },                                                 // robot/switch
      { code: 0 },                                                 // event/switch
      { code: 0, data: { privileges: [], scopeBiz: [] } },         // privilege/all（数据范围收窄，无待收窄项）
      { code: 0, data: { versionId: 'v-init' } },                  // app_version/create（启用发布）
      { code: 0, data: { nodes: [] } },                            // approval_nodes/get（预判自动通过）
      { code: 0 },                                                 // publish/commit
      { code: 0, data: { secret: 'new-secret' } },                 // secret
    ]);

    await expect(createOpenPlatformAppWithClient(client, { name: 'botmux-2', creatorUserId: 'u_creator' })).resolves.toEqual({
      appId: 'cli_new',
      appSecret: 'new-secret',
    });

    expect(client.calls.map(call => call.path)).toEqual([
      '/developers/v1/app/upload/image',
      '/developers/v1/manifest/upsert_by_template',
      '/developers/v1/robot/switch/cli_new',
      '/developers/v1/event/switch/cli_new',
      // 模板建出的应用数据范围默认是 mode:'all'（「全部」），必须在**这一版发布之前**
      // 收窄，否则第一个版本仍带「全部」进审批。
      '/developers/v1/privilege/all/cli_new',
      '/developers/v1/app_version/create/cli_new',
      '/developers/v1/approval_nodes/get/cli_new',
      '/developers/v1/publish/commit/cli_new/v-init',
      '/developers/v1/secret/cli_new',
    ]);
    const upload = client.calls[0].body as FormData;
    expect(upload.get('uploadType')).toBe('4');
    expect(upload.get('isIsv')).toBe('false');
    expect(upload.get('scale')).toBe(JSON.stringify({ width: 512, height: 512 }));
    // 默认图标沿用会话群头像：渐变底色 + logo 现渲染成 512×512，而不是纯 favicon。
    const icon = Buffer.from(await (upload.get('file') as Blob).arrayBuffer());
    expect(validateAvatarPng(icon)).toEqual({ ok: true });
    expect(icon.equals(Buffer.from(BOTMUX_APP_ICON_BASE64, 'base64'))).toBe(false);
    expect(client.calls[1].body).toMatchObject({
      appManifestTemplateID: 'developer_console',
      createAppUserCustomField: {
        i18n: { zh_cn: { name: 'botmux-2' } },
        avatar: 'https://cdn.example/botmux.png',
        primaryLang: 'zh_cn',
      },
    });
    expect(client.calls[2].body).toEqual({ clientId: 'cli_new', enable: true });
    expect(client.calls[3].body).toEqual({ clientId: 'cli_new', eventMode: 4 });
    // 启用发布用极简版本 payload,可见成员含创建者(否则发布后不自动上架启用)。
    // ⚠️ 按**路径**取而不是按下标：这条链路中间插过步骤（数据范围收窄），写死下标会让
    // 任何后续插入都变成一堆看不出所以然的失败。
    const bodyOf = (needle: string) => client.calls.find(call => call.path.includes(needle))?.body as any;
    expect(bodyOf('/app_version/create/')).toMatchObject({
      appVersion: '1.0.0',
      visibleSuggest: { members: ['u_creator'], isAll: 0 },
      pcDefaultAbility: 'bot',
      mobileDefaultAbility: 'bot',
    });
    expect(bodyOf('/app_version/create/')).not.toHaveProperty('applyReasonConfig');
    expect(bodyOf('/publish/commit/')).toEqual({ clientId: 'cli_new' });
  });

  it('returns a successful keyless result after publishing instead of orphaning the new app', async () => {
    const client = stubClient([
      { code: 0, data: { url: 'https://cdn.example/botmux.png' } },
      { code: 0, data: { ClientID: 'cli_tsp' } },
      { code: 0 },
      { code: 0 },
      { code: 0, data: { privileges: [], scopeBiz: [] } },
      { code: 0, data: { versionId: 'v-init' } },
      { code: 0, data: { nodes: [] } },
      { code: 0 },
      { code: 0, data: {} },
    ]);
    await expect(createOpenPlatformAppWithClient(client, {
      name: 'botmux-tsp', creatorUserId: 'u_creator', iconFilePath: undefined,
    })).resolves.toMatchObject({
      appId: 'cli_tsp', appSecret: '', authMode: 'keyless_tsp', keylessTspRequired: true,
    });
  });

  it('falls back to the plain favicon when the gradient icon cannot be rendered', async () => {
    iconRender.override = () => { throw new Error('render exploded'); };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const client = stubClient([
        { code: 0, data: { url: 'https://cdn.example/botmux.png' } },
        { code: 0, data: { ClientID: 'cli_fallback_icon' } },
        { code: 0 },
        { code: 0 },
        { code: 0, data: { privileges: [], scopeBiz: [] } },
        { code: 0, data: { versionId: 'v-init' } },
        { code: 0, data: { nodes: [] } },
        { code: 0 },
        { code: 0, data: { secret: 'new-secret' } },
      ]);
      await expect(createOpenPlatformAppWithClient(client, { name: 'botmux-fb', creatorUserId: 'u_creator' }))
        .resolves.toEqual({ appId: 'cli_fallback_icon', appSecret: 'new-secret' });
      const upload = client.calls[0].body as FormData;
      const icon = Buffer.from(await (upload.get('file') as Blob).arrayBuffer());
      expect(icon.equals(Buffer.from(BOTMUX_APP_ICON_BASE64, 'base64'))).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('render exploded'));
    } finally {
      warn.mockRestore();
      iconRender.override = undefined;
    }
  });

  it('fails closed (with appId) when the enabling publish commit fails — no silent orphan', async () => {
    const client = stubClient([
      { code: 0, data: { url: 'https://cdn.example/botmux.png' } },
      { code: 0, data: { ClientID: 'cli_commit_fail' } },
      { code: 0 },
      { code: 0 },
      { code: 0, data: { privileges: [], scopeBiz: [] } }, // privilege/all（数据范围收窄）
      { code: 0, data: { versionId: 'v-init' } }, // 版本创建成功
      { code: 0, data: { nodes: [] } }, // approval_nodes/get（预判自动通过）
      { code: 1, msg: 'publish commit rejected' }, // commit 失败 → 抛
    ]);
    await expect(createOpenPlatformAppWithClient(client, { name: 'botmux-cf', creatorUserId: 'u_creator' }))
      .rejects.toMatchObject({ appId: 'cli_commit_fail' });
    // 不再有 soft 兜底:走到 publish/commit 就抛,不读 secret
    expect(client.calls.map(c => c.path)).toEqual([
      '/developers/v1/app/upload/image',
      '/developers/v1/manifest/upsert_by_template',
      '/developers/v1/robot/switch/cli_commit_fail',
      '/developers/v1/event/switch/cli_commit_fail',
      '/developers/v1/privilege/all/cli_commit_fail',
      '/developers/v1/app_version/create/cli_commit_fail',
      '/developers/v1/approval_nodes/get/cli_commit_fail',
      '/developers/v1/publish/commit/cli_commit_fail/v-init',
    ]);
  });

  it('fails closed (with appId) when the enabling version create returns no versionId (outcome unknown)', async () => {
    const client = stubClient([
      { code: 0, data: { url: 'https://cdn.example/botmux.png' } },
      { code: 0, data: { ClientID: 'cli_noverid' } },
      { code: 0 },
      { code: 0 },
      { code: 0, data: { privileges: [], scopeBiz: [] } }, // privilege/all（数据范围收窄）
      { code: 0, data: {} }, // code=0 但没 versionId → 可能留下未发布草稿
    ]);
    await expect(createOpenPlatformAppWithClient(client, { name: 'botmux-nv', creatorUserId: 'u_creator' }))
      .rejects.toMatchObject({ appId: 'cli_noverid' });
    // 没 versionId → 不 commit、不读 secret
    expect(client.calls.some(c => c.path.includes('/publish/commit/'))).toBe(false);
    expect(client.calls.some(c => c.path.includes('/secret/'))).toBe(false);
  });

  it('retains the created app id in the error when secret reading fails', async () => {
    const client = stubClient([
      { code: 0, data: { url: 'https://cdn.example/botmux.png' } },
      { code: 0, data: { ClientID: 'cli_orphan_guard' } },
      { code: 0 },
      { code: 0 },
      { code: 0, data: { privileges: [], scopeBiz: [] } }, // privilege/all（数据范围收窄）
      { code: 0, data: { versionId: 'v-init' } },
      { code: 0, data: { nodes: [] } }, // approval_nodes/get
      { code: 0 },
      new TypeError('fetch failed'), // 传输失败仍结果未知，保留 appId；code=0 无 secret 则属于正常 TSP 结果
    ]);
    await expect(createOpenPlatformAppWithClient(client, { name: 'botmux-3', creatorUserId: 'u_creator' }))
      .rejects.toThrow(/cli_orphan_guard.*AppSecret/);
  });
});

describe('nextAppVersion', () => {
  it('increments the patch of the highest PUBLISHED version', () => {
    expect(nextAppVersion({ data: { versions: [
      { appVersion: '1.0.0', versionStatus: 2 },
      { appVersion: '1.0.1', versionStatus: 2 },
    ] } })).toBe('1.0.2');
  });

  it('starts at 0.0.1 when there are no versions', () => {
    expect(nextAppVersion({ data: { versions: [] } })).toBe('0.0.1');
  });

  it('accounts for UNPUBLISHED draft versions so the next number never collides', () => {
    // 上架启用发布若留下未发布草稿 1.0.0(status 1),二次发版必须算 1.0.1 而非
    // 0.0.1——否则平台按「版本号未递增」拒掉,应用永远停在未启用。
    expect(nextAppVersion({ data: { versions: [
      { appVersion: '1.0.0', versionStatus: 1 },
    ] } })).toBe('1.0.1');
    expect(nextAppVersion({ data: { versions: [
      { appVersion: '2.3.4', versionStatus: 1 },
      { appVersion: '1.0.0', versionStatus: 2 },
    ] } })).toBe('2.3.5');
  });
});
