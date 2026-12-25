/**
 * Worker screenshot upload must target the tenant's brand domain (Codex review
 * F1): a Lark bot's image upload has to hit larksuite.com, not feishu.cn.
 *
 * Run:  pnpm vitest run test/lark-upload.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resolve } from 'node:path';
import { spawnSyncBunTsEvalWithRepoImports } from './helpers/ts-runner.js';

const ROOT = resolve(import.meta.dirname, '..');

// Capture every SDK Client constructed by lark-upload + stub the upload call.
const H = vi.hoisted(() => {
  const constructed: Array<Record<string, unknown>> = [];
  const createdAgents: Array<{ kind: string; destroys: number; cfg: Record<string, unknown> }> = [];
  let uploadCreate: ((...args: unknown[]) => Promise<unknown>) | undefined;
  class FakeAgent {
    private rec: { kind: string; destroys: number; cfg: Record<string, unknown> };
    constructor(kind: string, cfg: Record<string, unknown>) {
      this.rec = { kind, destroys: 0, cfg };
      createdAgents.push(this.rec);
    }
    destroy() {
      this.rec.destroys++;
    }
  }
  return {
    constructed,
    createdAgents,
    FakeAgent,
    setUploadCreate: (fn: typeof uploadCreate) => {
      uploadCreate = fn;
    },
    getUploadCreate: () => uploadCreate,
    // Default SDK namespace used by the ordinary upload/pool cases. The missing
    // export regression runs in its own Bun process below.
    sdkMock: () => {
      class FakeClient {
        opts: Record<string, unknown>;
        im = {
          v1: {
            image: {
              create: (...args: unknown[]) => {
                const fn = uploadCreate;
                return fn ? fn(...args) : Promise.resolve({ image_key: 'img_xyz' });
              },
            },
          },
        };
        constructor(opts: Record<string, unknown>) {
          this.opts = opts;
          constructed.push(opts);
        }
      }
      const makeInstance = (): any => ({
        defaults: { timeout: 0 },
        create: (cfg: { timeout?: number; httpAgent?: any; httpsAgent?: any }) => {
          const inst = makeInstance();
          if (cfg?.timeout !== undefined) inst.defaults.timeout = cfg.timeout;
          if (cfg?.httpAgent) inst.httpAgent = cfg.httpAgent;
          if (cfg?.httpsAgent) inst.httpsAgent = cfg.httpsAgent;
          return inst;
        },
        interceptors: {
          request: { handlers: [], use(this: any, f: any, r: any) { this.handlers.push({ fulfilled: f, rejected: r }); } },
          response: { handlers: [], use(this: any, f: any, r: any) { this.handlers.push({ fulfilled: f, rejected: r }); } },
        },
      });
      return { Client: FakeClient, LoggerLevel: { error: 0 }, defaultHttpInstance: makeInstance() };
    },
  };
});
const { constructed, createdAgents, setUploadCreate } = H;

vi.mock('node:http', () => ({
  Agent: class extends H.FakeAgent {
    constructor(cfg: Record<string, unknown>) {
      super('http', cfg);
    }
  },
}));
vi.mock('node:https', () => ({
  Agent: class extends H.FakeAgent {
    constructor(cfg: Record<string, unknown>) {
      super('https', cfg);
    }
  },
}));

vi.mock('@larksuiteoapi/node-sdk', () => H.sdkMock());

async function fresh() {
  vi.resetModules();
  constructed.length = 0;
  createdAgents.length = 0;
  return await import('../src/utils/lark-upload.js');
}

describe('uploadImageBuffer — brand domain', () => {
  beforeEach(() => { constructed.length = 0; });

  it('defaults to the feishu domain', async () => {
    const { uploadImageBuffer } = await fresh();
    const key = await uploadImageBuffer('app', 'sec', Buffer.from('x'));
    expect(key).toBe('img_xyz');
    expect(constructed[0]?.domain).toBe('https://open.feishu.cn');
  });

  it('uploads to the larksuite domain for a lark bot', async () => {
    const { uploadImageBuffer } = await fresh();
    await uploadImageBuffer('app', 'sec', Buffer.from('x'), 'lark');
    expect(constructed[0]?.domain).toBe('https://open.larksuite.com');
  });

  it('does not reuse a cached client across brands (cache key includes brand)', async () => {
    const { uploadImageBuffer } = await fresh();
    await uploadImageBuffer('app', 'sec', Buffer.from('x'), 'feishu');
    await uploadImageBuffer('app', 'sec', Buffer.from('x'), 'lark');
    expect(constructed.map(c => c.domain)).toEqual([
      'https://open.feishu.cn',
      'https://open.larksuite.com',
    ]);
  });

  it('binds the upload client to a dedicated http instance with the 30s upload timeout', async () => {
    const { uploadImageBuffer } = await fresh();
    await uploadImageBuffer('app', 'sec', Buffer.from('x'));
    const httpInstance = constructed[0]?.httpInstance as { defaults?: { timeout?: number } } | undefined;
    expect(httpInstance).toBeDefined();
    expect(httpInstance?.defaults?.timeout).toBe(30_000);
  });

  it('falls back to the plain Client (no throw) when the SDK omits defaultHttpInstance', async () => {
    // Keep the namespace genuinely missing the export, not merely present with
    // an undefined value. A fresh Bun process prevents this module shape from
    // contaminating the ordinary SDK/pool mocks in the rest of the file.
    const result = spawnSyncBunTsEvalWithRepoImports(`
      import { mock } from 'bun:test';
      const constructed = [];
      class FakeClient {
        constructor(opts) { constructed.push(opts); }
        im = { v1: { image: { create: async () => ({ image_key: 'img_fallback' }) } } };
      }
      const namespace = { Client: FakeClient, LoggerLevel: { error: 0 } };
      mock.module('@larksuiteoapi/node-sdk', () => namespace);
      const sdk = await import('@larksuiteoapi/node-sdk');
      const { uploadImageBuffer } = await import('./src/utils/lark-upload.js');
      const key = await uploadImageBuffer('app', 'sec', Buffer.from('x'));
      process.stdout.write('UPLOAD_RESULT=' + JSON.stringify({
        hasDefaultExport: Object.prototype.hasOwnProperty.call(sdk, 'defaultHttpInstance'),
        hasHttpInstance: Object.prototype.hasOwnProperty.call(constructed[0] ?? {}, 'httpInstance'),
        key,
      }));
    `, { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    expect(result.status, String(result.stderr)).toBe(0);
    const marker = String(result.stdout).split('\n').find(line => line.startsWith('UPLOAD_RESULT='));
    expect(marker).toBeDefined();
    expect(JSON.parse(marker!.slice('UPLOAD_RESULT='.length))).toEqual({
      hasDefaultExport: false,
      hasHttpInstance: false,
      key: 'img_fallback',
    });
  });
});

describe('uploadImageBuffer — keep-alive pool resilience', () => {
  beforeEach(() => {
    constructed.length = 0;
    createdAgents.length = 0;
    setUploadCreate(undefined);
  });

  it('provisions a dedicated keep-alive https agent with a short idle TTL', async () => {
    const { uploadImageBuffer } = await fresh();
    await uploadImageBuffer('app', 'sec', Buffer.from('x'));
    const httpInstance = constructed[0]?.httpInstance as { httpsAgent?: any } | undefined;
    expect(httpInstance?.httpsAgent).toBeDefined();
    const httpsAgentRec = createdAgents.find((a) => a.kind === 'https');
    expect(httpsAgentRec).toBeDefined();
    expect(httpsAgentRec?.cfg.keepAlive).toBe(true);
    // Idle TTL must be finite and short so pooled sockets are reaped before an
    // intermediary can silently reclaim them.
    expect(httpsAgentRec?.cfg.timeout as number).toBeGreaterThan(0);
    expect(httpsAgentRec?.cfg.timeout as number).toBeLessThanOrEqual(30_000);
  });

  it('shares one client and pool across concurrent first uploads', async () => {
    const { uploadImageBuffer } = await fresh();
    const uploaded = Promise.withResolvers<{ image_key: string }>();
    setUploadCreate(() => uploaded.promise);
    const first = uploadImageBuffer('app', 'sec', Buffer.from('first'), 'lark');
    const second = uploadImageBuffer('app', 'sec', Buffer.from('second'), 'lark');
    uploaded.resolve({ image_key: 'img_concurrent' });
    await expect(Promise.all([first, second])).resolves.toEqual(['img_concurrent', 'img_concurrent']);
    expect(constructed).toHaveLength(1);
    expect(createdAgents.filter((agent) => agent.kind === 'https')).toHaveLength(1);
  });

  it('destroys pooled agents and rebuilds the client after a transport failure', async () => {
    const { uploadImageBuffer } = await fresh();
    // A network/timeout error has no HTTP response attached.
    setUploadCreate(async () => {
      const e: any = new Error('socket hang up');
      e.code = 'ECONNRESET';
      throw e;
    });
    await expect(uploadImageBuffer('app', 'sec', Buffer.from('x'))).rejects.toThrow(/hang up/);
    const firstAgents = createdAgents.filter((a) => a.kind === 'https');
    expect(firstAgents.length).toBe(1);
    expect(firstAgents[0].destroys).toBe(1);
    expect(constructed.length).toBe(1);

    // Next upload rebuilds a clean pool and client instead of reusing the dead one.
    setUploadCreate(undefined);
    const key = await uploadImageBuffer('app', 'sec', Buffer.from('x'));
    expect(key).toBe('img_xyz');
    expect(constructed.length).toBe(2);
    const httpsAgents = createdAgents.filter((a) => a.kind === 'https');
    expect(httpsAgents.length).toBe(2);
  });

  it('keeps the pool intact after a normal HTTP status error (has response)', async () => {
    const { uploadImageBuffer } = await fresh();
    setUploadCreate(async () => {
      const e: any = new Error('Request failed with status code 400');
      e.response = { status: 400, data: { code: 1 } };
      throw e;
    });
    await expect(uploadImageBuffer('app', 'sec', Buffer.from('x'))).rejects.toThrow(/400/);
    const httpsAgents = createdAgents.filter((a) => a.kind === 'https');
    expect(httpsAgents.length).toBe(1);
    expect(httpsAgents[0].destroys).toBe(0);
    expect(constructed.length).toBe(1);
  });
});
