/**
 * Behavioral hardening tests for HcBackend:
 * - target terminal ownership & instance-binding isolation across subscribe/attach/snapshot/reconnect
 * - launch credential file, unadopted subscription/stream/client cleanup, and spawn() reentrancy guard
 * - UTF-8 first-paint status tail, bounded repaint degradation, decoder/carry reset, reconnect input queueing, and first-paint timeout
 * - non-retryable capability fast-fail, pane dimension validation, bounded input queues, release() boundary, and env NUL guard
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HcClient, HcError, type HcChannelClose, type HcChunkInfo } from '../src/adapters/backend/hc/client.js';
import { ensureHcCore } from '../src/adapters/backend/hc/core.js';
import { hcCallSync } from '../src/adapters/backend/hc/sync-rpc.js';
import type { HcEnd, HcEvent, HcSnapshot, HcTerminalRecord } from '../src/adapters/backend/hc/types.js';
import { HC_INSTANCE_LABEL, HcBackend, hcXdgRestoreArgv } from '../src/adapters/backend/hc-backend.js';
import type { SpawnOpts } from '../src/adapters/backend/types.js';

vi.mock('../src/adapters/backend/hc/sync-rpc.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/adapters/backend/hc/sync-rpc.js')>(),
  prepareHcSyncCore: vi.fn(() => ({ bin: '/fake/hc', env: {}, socket: '/tmp/fake-hc/herdr-core/botmux.sock' })),
  startHcCoreSync: vi.fn(() => ({ version: '0.1.19', pid: 1 })),
  hcCallSync: vi.fn(),
  sleepHcStartupRetry: vi.fn(),
}));
vi.mock('../src/adapters/backend/hc/client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/adapters/backend/hc/client.js')>(),
  HcClient: { connect: vi.fn() },
}));
vi.mock('../src/adapters/backend/hc/core.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/adapters/backend/hc/core.js')>(),
  ensureHcCore: vi.fn(),
}));
vi.mock('../src/adapters/backend/hc/cli-ops.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/adapters/backend/hc/cli-ops.js')>(),
  killHcTerminal: vi.fn(() => ({ result: 'killed', address: 't1' })),
}));

const SID = '0123abcd-0000-4000-8000-000000000001';
const OTHER_SID = '9999ffff-0000-4000-8000-000000000002';
const INSTANCE_A = 'a'.repeat(64);
const INSTANCE_B = 'b'.repeat(64);
const TARGET = {
  backendType: 'hc' as const,
  sessionName: 'bmx-0123abcd',
  hcSession: 'botmux',
  socket: '/tmp/fake-hc/herdr-core/botmux.sock',
};
const CORE = { pid: 1, id: 'core-1' };
const PAINT_HEAD = '\x18\x1b[!p\x1b[?2026l';
const LIVE: HcChunkInfo = { paint: false, firstPaint: false, paintDone: false };
const FIRST_PAINT_PART: HcChunkInfo = { paint: true, firstPaint: true, paintDone: false };
const FIRST_PAINT_DONE: HcChunkInfo = { paint: true, firstPaint: true, paintDone: true };
const REPAINT_PART: HcChunkInfo = { paint: true, firstPaint: false, paintDone: false };
const REPAINT_DONE: HcChunkInfo = { paint: true, firstPaint: false, paintDone: true };

const connectMock = vi.mocked(HcClient.connect);
const callSyncMock = vi.mocked(hcCallSync);
const ensureCoreMock = vi.mocked(ensureHcCore);

function record(over: Partial<HcTerminalRecord> = {}): HcTerminalRecord {
  return {
    address: 't1',
    name: TARGET.sessionName,
    labels: { botmux: '1', botmux_sid: SID },
    argv: [],
    cwd: '/tmp',
    keep: false,
    state: 'live',
    pid: 4242,
    exit_code: null,
    signal: null,
    reason: null,
    created_ms: 0,
    finished_ms: null,
    screen: 'exact',
    cols: 100,
    rows: 30,
    title: '',
    parent: null,
    ...over,
  };
}

class FakeStream {
  readonly written: string[] = [];
  readonly resized: Array<[number, number]> = [];
  closed = false;
  accepts = true;
  private dataCb: ((chunk: Buffer, info: HcChunkInfo) => void) | null = null;
  private closeCb: ((info: HcChannelClose) => void) | null = null;

  constructor(readonly terminal: HcTerminalRecord | undefined = record()) {}

  onData(cb: (chunk: Buffer, info: HcChunkInfo) => void): () => void {
    this.dataCb = cb;
    return () => {};
  }
  onClose(cb: (info: HcChannelClose) => void): () => void {
    this.closeCb = cb;
    return () => {};
  }
  writeAutomatic(bytes: string): boolean {
    if (this.closed || !this.accepts) return false;
    this.written.push(bytes);
    return true;
  }
  resize(cols: number, rows: number): boolean {
    this.resized.push([cols, rows]);
    return true;
  }
  close(): void {
    this.closed = true;
  }
  chunk(buf: Buffer, info: HcChunkInfo): void {
    this.dataCb!(buf, info);
  }
  paint(screen: string, trailer = ''): void {
    this.dataCb!(Buffer.from(`${PAINT_HEAD}${screen}\x1b[?9001l${trailer}`, 'utf8'), FIRST_PAINT_DONE);
  }
  repaint(screen: string, trailer = ''): void {
    this.dataCb!(Buffer.from(`${PAINT_HEAD}${screen}\x1b[?9001l${trailer}`, 'utf8'), REPAINT_DONE);
  }
  liveBuf(buf: Buffer): void {
    this.dataCb!(buf, LIVE);
  }
  live(text: string): void {
    this.dataCb!(Buffer.from(text, 'utf8'), LIVE);
  }
  end(end: HcEnd): void {
    this.closeCb!({ kind: 'ended', end });
  }
}

class FakeSub {
  closed = false;
  closedAtCall: number | null = null;
  eventCb: ((event: HcEvent) => void) | null = null;
  missedCb: ((snapshot: HcSnapshot) => void) | null = null;

  constructor(readonly snapshot: HcSnapshot, private readonly onCloseHook?: () => void) {}

  onEvent(cb: (event: HcEvent) => void): () => void {
    this.eventCb = cb;
    return () => {};
  }
  onMissed(cb: (snapshot: HcSnapshot) => void): () => void {
    this.missedCb = cb;
    return () => {};
  }
  onClose(): () => void {
    return () => {};
  }
  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.onCloseHook?.();
    }
  }
  emit(type: string, data: Record<string, unknown> | null): void {
    this.eventCb!({ type, terminal: 't1', data, seq: 1 });
  }
  emitMissed(terminals: HcTerminalRecord[], seq = 2): void {
    this.missedCb!({ seq, terminals });
  }
}

class FakeClient {
  readonly version = '0.1.19';
  closed = false;
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly events: string[] = [];
  attachParams: Record<string, unknown> | null = null;
  subscribeParams: Record<string, unknown> | null = null;
  readText = '';
  features = new Set<string>(['automatic_input']);
  serverStatusGate: Promise<void> | null = null;
  terminalGetGate: Promise<void> | null = null;
  attachError: Error | null = null;
  attachedTerminal: HcTerminalRecord | undefined;
  stream: FakeStream | null = null;
  sub: FakeSub | null = null;
  listed: HcTerminalRecord[] | null = null;
  private disconnectCb: ((info: { error: HcError }) => void) | null = null;

  constructor(
    public terminal: HcTerminalRecord | null = record(),
    readonly core: { pid: number; id: string } = CORE,
  ) {
    this.attachedTerminal = terminal ?? undefined;
  }

  hasFeature(name: string): boolean {
    return this.features.has(name);
  }

  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params });
    this.events.push(`call:${method}`);
    if (method === 'server.status') {
      if (this.serverStatusGate) await this.serverStatusGate;
      return { version: this.version, pid: this.core.pid, core: { id: this.core.id, name: 'host' } };
    }
    if (method === 'terminal.get') {
      if (this.terminalGetGate) await this.terminalGetGate;
      if (!this.terminal) throw new HcError('rpc', 'no such terminal', { kind: 'not_found' });
      return this.terminal;
    }
    if (method === 'terminal.read') return { text: this.readText, complete: true, how: 'history' };
    if (method === 'doc.get') return { version: 0, value: null };
    return {};
  }

  async subscribe(params: Record<string, unknown>): Promise<FakeSub> {
    this.subscribeParams = params;
    this.events.push('subscribe');
    this.sub = new FakeSub(
      { seq: 0, terminals: this.listed ?? (this.terminal ? [this.terminal] : []) },
      () => this.events.push('sub.close'),
    );
    return this.sub;
  }

  async attach(params: Record<string, unknown>): Promise<FakeStream> {
    this.attachParams = params;
    this.events.push('attach');
    if (this.attachError) throw this.attachError;
    this.stream = new FakeStream(this.attachedTerminal);
    return this.stream;
  }

  onDisconnect(cb: (info: { error: HcError }) => void): () => void {
    this.disconnectCb = cb;
    return () => {};
  }

  close(): void {
    this.closed = true;
    this.events.push('client.close');
  }

  async closeGracefully(): Promise<void> {
    this.closed = true;
    this.events.push('client.closeGracefully');
  }

  drop(): void {
    this.disconnectCb!({ error: new HcError('disconnected', 'core went away') });
  }

  methods(): string[] {
    return this.calls.map(c => c.method);
  }
}

let launchDir: string;
let clients: FakeClient[];
let syncCalls: Array<{ method: string; params: Record<string, unknown> }>;
let syncAnswers: Record<string, () => ReturnType<typeof hcCallSync>>;
const backends: HcBackend[] = [];

function backendFor(opts: ConstructorParameters<typeof HcBackend>[1]): HcBackend {
  const backend = new HcBackend(TARGET, opts);
  backends.push(backend);
  return backend;
}

function queueClient(client = new FakeClient()): FakeClient {
  clients.push(client);
  return client;
}

function spawnOpts(over: Partial<SpawnOpts> = {}): SpawnOpts {
  return {
    cwd: '/tmp',
    cols: 100,
    rows: 30,
    env: { PATH: '/usr/bin:/bin', HOME: '/root' },
    paneLaunchDir: launchDir,
    ...over,
  };
}

async function waitAttached(client: FakeClient): Promise<FakeStream> {
  await vi.waitFor(() => {
    if (!client.stream) throw new Error('not attached yet');
  });
  return client.stream!;
}

beforeEach(() => {
  vi.clearAllMocks();
  launchDir = mkdtempSync(join(tmpdir(), 'hc-backend-hardening-'));
  clients = [];
  syncCalls = [];
  syncAnswers = {
    'terminal.run': () => ({ ok: true, value: record() }),
    'terminal.get': () => ({ ok: true, value: record() }),
    'terminal.kill': () => ({ ok: true, value: record({ state: 'finished', reason: 'killed', signal: 1 }) }),
    'terminal.rm': () => ({ ok: true, value: {} }),
  };
  callSyncMock.mockImplementation((_core, method, params) => {
    syncCalls.push({ method, params: params as Record<string, unknown> });
    return syncAnswers[method]!();
  });
  connectMock.mockImplementation(async () => {
    const next = clients.shift();
    if (!next) throw new HcError('unreachable', 'no core');
    return next as unknown as HcClient;
  });
  ensureCoreMock.mockRejectedValue(new Error('no core'));
});

afterEach(() => {
  for (const backend of backends.splice(0)) backend.kill();
  vi.useRealTimers();
  rmSync(launchDir, { recursive: true, force: true });
});

describe('1. 目标终端归属与实例隔离（防 TOCTOU 跨会话挂载与误删）', () => {
  it('subscribe 快照返回他人的 live 终端时，拒绝 attach、拒绝 Herdr 写入且不删除他人终端', async () => {
    const client = queueClient(new FakeClient(record()));
    client.listed = [record({ labels: { botmux: '1', botmux_sid: OTHER_SID }, cwd: '/other' })];
    const backend = backendFor({ sessionId: SID, herdrTabTitle: 'Should Not Publish' });
    const exit = vi.fn();
    backend.onExit(exit);
    backend.spawn('/usr/bin/claude', [], spawnOpts());

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1, null));
    expect(client.attachParams).toBeNull();
    expect(client.methods()).not.toContain('doc.set');
    expect(client.methods()).not.toContain('terminal.read');
    expect(client.methods()).not.toContain('terminal.rm');
    expect(client.sub?.closed).toBe(true);
    expect(client.closed).toBe(true);
  });

  it('subscribe 快照返回他人的 finished 终端时，拒绝读取他人输出且拒绝删除他人终端', async () => {
    const client = queueClient(new FakeClient(record()));
    client.readText = 'SECRET_FROM_OTHER_SESSION';
    client.listed = [record({
      state: 'finished',
      reason: 'exited',
      exit_code: 0,
      labels: { botmux: '1', botmux_sid: OTHER_SID },
    })];
    const backend = backendFor({ sessionId: SID });
    const data: string[] = [];
    const exit = vi.fn();
    backend.onData(chunk => data.push(chunk));
    backend.onExit(exit);
    backend.spawn('/usr/bin/claude', [], spawnOpts());

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1, null));
    expect(data).toEqual([]);
    expect(client.attachParams).toBeNull();
    expect(client.methods()).not.toContain('terminal.read');
    expect(client.methods()).not.toContain('terminal.rm');
    expect(client.sub?.closed).toBe(true);
    expect(client.closed).toBe(true);
  });

  it('attach 返回的 stream.terminal 归属或实例绑定被替换时，关闭流与订阅并拒绝 adopt 与误删', async () => {
    const env = { PATH: '/usr/bin', BOTMUX_CODEX_INSTANCE_BINDING: INSTANCE_A };
    const ownRec = record({ labels: { botmux: '1', botmux_sid: SID, [HC_INSTANCE_LABEL]: INSTANCE_A } });
    syncAnswers['terminal.run'] = () => ({ ok: true, value: ownRec });

    const client = queueClient(new FakeClient(ownRec));
    client.attachedTerminal = record({
      labels: { botmux: '1', botmux_sid: SID, [HC_INSTANCE_LABEL]: INSTANCE_B },
    });
    const backend = backendFor({ sessionId: SID, herdrTabTitle: 'No Publish' });
    const exit = vi.fn();
    backend.onExit(exit);
    backend.spawn('/usr/bin/codex', [], spawnOpts({ env }));

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1, null));
    expect(client.stream?.closed).toBe(true);
    expect(client.sub?.closed).toBe(true);
    expect(client.closed).toBe(true);
    expect(client.methods()).not.toContain('terminal.read');
    expect(client.methods()).not.toContain('terminal.rm');
    expect(client.methods()).not.toContain('doc.set');
    expect(backend.write('stolen-input')).toBe(false);
  });

  it('断线重连后 verifyLive 强制校验已记录的 Codex 实例绑定，漂移时拒绝重连', async () => {
    const env = { PATH: '/usr/bin', BOTMUX_CODEX_INSTANCE_BINDING: INSTANCE_A };
    const ownRec = record({ labels: { botmux: '1', botmux_sid: SID, [HC_INSTANCE_LABEL]: INSTANCE_A } });
    syncAnswers['terminal.run'] = () => ({ ok: true, value: ownRec });

    const first = queueClient(new FakeClient(ownRec));
    const backend = backendFor({ sessionId: SID });
    const exit = vi.fn();
    backend.onExit(exit);
    backend.spawn('/usr/bin/codex', [], spawnOpts({ env }));
    (await waitAttached(first)).paint('ok');

    const driftedRec = record({ labels: { botmux: '1', botmux_sid: SID, [HC_INSTANCE_LABEL]: INSTANCE_B } });
    const second = queueClient(new FakeClient(driftedRec, CORE));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    first.drop();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1, null));
    stderr.mockRestore();

    expect(second.methods()).toEqual(['server.status', 'terminal.get']);
    expect(second.subscribeParams).toBeNull();
    expect(second.attachParams).toBeNull();
    expect(second.methods()).not.toContain('terminal.rm');
    expect(second.closed).toBe(true);
  });

  it('onSnapshot 遭遇地址复用到他人终端时，立即隔离退出且不采纳尺寸也不删除他人终端', async () => {
    const client = queueClient();
    const backend = backendFor({ sessionId: SID });
    const sizes = vi.fn();
    const exit = vi.fn();
    backend.onPaneSizeChange(sizes);
    backend.onExit(exit);
    backend.spawn('/usr/bin/claude', [], spawnOpts());
    (await waitAttached(client)).paint('mine');

    client.sub!.emitMissed([
      record({
        state: 'finished',
        reason: 'exited',
        exit_code: 0,
        cols: 200,
        rows: 50,
        labels: { botmux: '1', botmux_sid: OTHER_SID },
      }),
    ]);

    expect(exit).toHaveBeenCalledWith(1, null);
    expect(sizes).not.toHaveBeenCalled();
    expect(client.methods()).not.toContain('terminal.rm');
    expect(client.closed).toBe(true);
  });
});

describe('2. 启动凭据文件、未接管句柄清理与 spawn() 重入防护', () => {
  it('spawn() 不允许重入：活跃期与退出后再次调用均直接抛错且不破坏既有状态', async () => {
    const client = queueClient();
    const backend = backendFor({ sessionId: SID });
    backend.spawn('/usr/bin/claude', [], spawnOpts());
    const callsBefore = syncCalls.length;
    const filesBefore = readdirSync(launchDir);
    expect(filesBefore).toHaveLength(1);

    expect(() => backend.spawn('/usr/bin/claude', [], spawnOpts())).toThrow(/不可重复调用 spawn/);
    expect(syncCalls).toHaveLength(callsBefore);
    expect(readdirSync(launchDir)).toEqual(filesBefore);

    const stream = await waitAttached(client);
    stream.paint('running');
    backend.kill();
    expect(() => backend.spawn('/usr/bin/claude', [], spawnOpts())).toThrow(/不可重复调用 spawn/);
  });

  it('finish() 在正常退出与启动期崩溃后均自动删除含敏感环境的 launchFile', async () => {
    // 场景 A：正常退出
    const clientA = queueClient();
    const backendA = backendFor({ sessionId: SID });
    backendA.spawn('/usr/bin/claude', [], spawnOpts({ injectEnv: { SECRET_TOKEN: 's3cret-a' } }));
    expect(readdirSync(launchDir)).toHaveLength(1);
    const streamA = await waitAttached(clientA);
    streamA.paint('hello');
    streamA.end({ reason: 'exited', exit_code: 0, signal: null, finished_ms: 1 });
    expect(readdirSync(launchDir)).toEqual([]);

    // 场景 B：启动期崩溃（attach 前已 finished）
    const finishedRec = record({ state: 'finished', reason: 'exited', exit_code: 2, finished_ms: 1 });
    const clientB = queueClient(new FakeClient(finishedRec));
    clientB.readText = 'boot failed';
    const backendB = backendFor({ sessionId: SID });
    const exitB = vi.fn();
    backendB.onExit(exitB);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    backendB.spawn('/usr/bin/claude', [], spawnOpts({ injectEnv: { SECRET_TOKEN: 's3cret-b' } }));
    expect(readdirSync(launchDir)).toHaveLength(1);
    await vi.waitFor(() => expect(exitB).toHaveBeenCalledWith(2, null));
    stderr.mockRestore();
    expect(readdirSync(launchDir)).toEqual([]);
  });

  it('connect() 在 listed=finished 提前退出时先关闭未接管的 sub，再执行 deliverStartupOutput 与 terminal.rm', async () => {
    const client = queueClient(new FakeClient(record()));
    client.listed = [record({ state: 'finished', reason: 'exited', exit_code: 5, finished_ms: 1 })];
    client.readText = 'early crash';
    const backend = backendFor({ sessionId: SID });
    const exit = vi.fn();
    backend.onExit(exit);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    backend.spawn('/usr/bin/claude', [], spawnOpts());

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(5, null));
    await vi.waitFor(() => expect(client.closed).toBe(true));
    stderr.mockRestore();

    expect(client.sub?.closed).toBe(true);
    const subCloseIdx = client.events.indexOf('sub.close');
    const readIdx = client.events.indexOf('call:terminal.read');
    const rmIdx = client.events.indexOf('call:terminal.rm');
    expect(subCloseIdx).toBeGreaterThan(-1);
    expect(readIdx).toBeGreaterThan(subCloseIdx);
    expect(rmIdx).toBeGreaterThan(readIdx);
  });

  it('connect() 在 server.status 等待期间被 kill() 时立即短路并关闭 client，不再发 terminal.get/subscribe', async () => {
    const client = queueClient();
    let releaseStatus!: () => void;
    client.serverStatusGate = new Promise(resolve => { releaseStatus = resolve; });

    const backend = backendFor({ sessionId: SID });
    backend.spawn('/usr/bin/claude', [], spawnOpts());
    await vi.waitFor(() => expect(client.methods()).toEqual(['server.status']));

    backend.kill();
    releaseStatus();
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(client.methods()).toEqual(['server.status']);
    expect(client.subscribeParams).toBeNull();
    expect(client.attachParams).toBeNull();
    expect(client.closed).toBe(true);
  });
});

describe('3. 首屏 UTF-8 尾窗、有界重绘降级、解码器重置、重连输入排队与首屏超时', () => {
  it('首屏非 ASCII/emoji OSC 7501 跨 chunk 拆分仍正确 UTF-8 解码且与实时流去重', async () => {
    const client = queueClient();
    const backend = backendFor({ sessionId: SID });
    const data: string[] = [];
    backend.onData(chunk => data.push(chunk));
    backend.spawn('/usr/bin/claude', [], spawnOpts());
    const stream = await waitAttached(client);

    const status = '\x1b]7501;state=working:msg=正在编译🚀进度\x1b\\';
    const full = Buffer.from(`${PAINT_HEAD}hello\x1b[?9001l${status}`, 'utf8');
    // 故意从中文多字节 UTF-8 字符中间切开
    const splitAt = full.indexOf(Buffer.from('编译', 'utf8')) + 1;
    stream.chunk(full.subarray(0, splitAt), FIRST_PAINT_PART);
    stream.chunk(full.subarray(splitAt), FIRST_PAINT_DONE);

    expect(data.at(-1)).toBe(status);
    expect(data.join('')).not.toContain('\ufffd');

    // 重连首屏重复相同中文状态不应再重复下发
    data.length = 0;
    const next = queueClient();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    client.drop();
    const stream2 = await waitAttached(next);
    stream2.paint('hello', status);
    stderr.mockRestore();
    expect(data).toEqual([]);
  });

  it('超过 2 MiB 的 repaint 降级为 mirror resync 快照并保留末尾 7501 状态更新', async () => {
    const client = queueClient();
    const backend = backendFor({ sessionId: SID });
    const data: string[] = [];
    const resyncs: string[] = [];
    backend.onData(chunk => data.push(chunk));
    backend.onScreenResync(snapshot => resyncs.push(snapshot));
    backend.spawn('/usr/bin/claude', [], spawnOpts());
    const stream = await waitAttached(client);
    stream.paint('init', '\x1b]7501;state=working\x1b\\');
    data.length = 0;
    resyncs.length = 0;

    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const bigPad = Buffer.from('A'.repeat(1_200_000), 'utf8');
    stream.chunk(Buffer.from(PAINT_HEAD, 'utf8'), REPAINT_PART);
    stream.chunk(bigPad, REPAINT_PART);
    stream.chunk(bigPad, REPAINT_PART);
    stream.chunk(
      Buffer.from('\x1b[H\x1b[2Jafter-overflow\x1b[?9001l\x1b]7501;state=idle:msg=完成\x1b\\', 'utf8'),
      REPAINT_DONE,
    );
    stderr.mockRestore();

    expect(resyncs).toHaveLength(1);
    expect(resyncs[0]).toContain('after-overflow');
    expect(data).toEqual(['\x1b]7501;state=idle:msg=完成\x1b\\']);
  });

  it('repaint 前丢包遗留的残缺 UTF-8 字节与未闭合 7501 序列不会污染重绘结果', async () => {
    const client = queueClient();
    const backend = backendFor({ sessionId: SID });
    const data: string[] = [];
    backend.onData(chunk => data.push(chunk));
    backend.spawn('/usr/bin/claude', [], spawnOpts());
    const stream = await waitAttached(client);
    stream.paint('ok');
    data.length = 0;

    // 模拟丢包截断：半个 3 字节 UTF-8 中文（\xe4\xb8）+ 半条未闭合 7501
    stream.liveBuf(Buffer.from([0x1b, 0x5d, 0x37, 0x35, 0x30, 0x31, 0x3b, 0x73, 0x74, 0x61, 0x74, 0x65, 0x3d]));
    stream.liveBuf(Buffer.from([0xe4, 0xb8]));
    data.length = 0;

    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    stream.repaint('干净重绘', '\x1b]7501;state=idle\x1b\\');
    stderr.mockRestore();

    expect(data.join('')).toContain('干净重绘');
    expect(data.join('')).not.toContain('\ufffd');
    expect(data.at(-1)).toBe('\x1b]7501;state=idle\x1b\\');
  });

  it('断线重连后首屏未完成前，输入进入队列并在首屏完成后按新键盘/粘贴模式编码下发', async () => {
    const first = queueClient();
    const backend = backendFor({ sessionId: SID });
    backend.spawn('/usr/bin/claude', [], spawnOpts());
    const stream1 = await waitAttached(first);
    // 初始模式：非 applicationCursorKeys，非 bracketedPaste
    stream1.paint('initial');

    const second = queueClient();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    first.drop();
    // 尚未 adopt 前写入必须返回 false
    expect(backend.write('dropped-while-down')).toBe(false);

    const stream2 = await waitAttached(second);
    // 已 adopt 但新首屏未到达：输入暂存，不能按旧模式立刻发出去
    expect(backend.sendSpecialKeys('Up')).toBe(true);
    expect(backend.pasteText('line1\nline2')).toBe(true);
    expect(stream2.written).toEqual([]);

    // 新首屏恢复了 DECCKM (?1h) 和 bracketed paste (?2004h)
    stream2.paint('\x1b[?1h\x1b[?2004hreconnected');
    stderr.mockRestore();

    expect(stream2.written).toEqual(['\x1bOA', '\x1b[200~line1\rline2\x1b[201~']);
  });

  it('首屏长时间卡在 paintDone=false 时，到达超时窗口主动断开并触发重连恢复', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const first = queueClient();
    const second = queueClient();
    const backend = backendFor({ sessionId: SID });
    const resyncs: string[] = [];
    backend.onScreenResync(s => resyncs.push(s));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    backend.spawn('/usr/bin/claude', [], spawnOpts());
    await vi.advanceTimersByTimeAsync(0);
    expect(first.stream).not.toBeNull();
    // 只发半屏，永不发 paintDone=true
    first.stream!.chunk(Buffer.from(`${PAINT_HEAD}stuck`), FIRST_PAINT_PART);

    // 推进超过 FIRST_PAINT_TIMEOUT_MS (45s) + 重连退避 (250ms)
    await vi.advanceTimersByTimeAsync(46_000);
    expect(first.closed).toBe(true);
    expect(second.stream).not.toBeNull();

    second.stream!.paint('recovered-after-timeout');
    stderr.mockRestore();

    expect(resyncs).toHaveLength(1);
    expect(resyncs[0]).toContain('recovered-after-timeout');
    expect(backend.isPaneAlive()).toBe(true);
  });
});

describe('4. 能力不兼容快速失败、尺寸校验、输入队列上限、release 边界与 NUL 隔离', () => {
  it('core 不支持 automatic_input 时立刻终止，不重连、不误报 unreachable 且清理 launchFile', async () => {
    const unsupported = new FakeClient();
    unsupported.features.clear();
    queueClient(unsupported);

    const backend = backendFor({ sessionId: SID });
    const exit = vi.fn();
    backend.onExit(exit);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    backend.spawn('/usr/bin/claude', [], spawnOpts());

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1, null));
    stderr.mockRestore();

    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(unsupported.closed).toBe(true);
    expect(backend.exitedBecauseServerLost()).toBeUndefined();
    expect(backend.exitedBecauseServerReplaced()).toBe(false);
    expect(readdirSync(launchDir)).toEqual([]);
  });

  it('拒绝非法 pane 维度（spawn 抛错；resize、size 事件与 snapshot 静默忽略）', async () => {
    const badSpawn = backendFor({ sessionId: SID });
    expect(() => badSpawn.spawn('/usr/bin/claude', [], spawnOpts({ cols: 0, rows: 30 }))).toThrow(/非法 hc 终端尺寸/);
    expect(() => badSpawn.spawn('/usr/bin/claude', [], spawnOpts({ cols: 100, rows: Number.NaN }))).toThrow(/非法 hc 终端尺寸/);
    expect(() => badSpawn.spawn('/usr/bin/claude', [], spawnOpts({ cols: 1001, rows: 30 }))).toThrow(/非法 hc 终端尺寸/);

    const client = queueClient();
    const backend = backendFor({ sessionId: SID });
    const sizes = vi.fn();
    backend.onPaneSizeChange(sizes);
    backend.spawn('/usr/bin/claude', [], spawnOpts({ cols: 100, rows: 30 }));
    const stream = await waitAttached(client);
    stream.paint('ok');

    for (const [cols, rows] of [[0, 30], [-5, 30], [Number.NaN, 30], [Number.POSITIVE_INFINITY, 30], [1001, 30], [80.5, 24]] as const) {
      backend.resize(cols, rows);
      client.sub!.emit('size', { cols, rows });
      client.sub!.emitMissed([record({ cols, rows })]);
    }

    expect(backend.getPaneSize()).toEqual({ cols: 100, rows: 30 });
    expect(stream.resized).toEqual([]);
    expect(sizes).not.toHaveBeenCalled();
  });

  it('pendingInput 与 inputBarrier 队列达到上限（1024）时有界拒写且不写入半截 paste', async () => {
    const client = queueClient();
    const backend = backendFor({ sessionId: SID });
    backend.spawn('/usr/bin/claude', [], spawnOpts());

    for (let i = 0; i < 1023; i++) {
      expect(backend.write('a')).toBe(true);
    }
    // 仅剩 1 个空位：submitBracketedPaste 需要 2 槽，应原子拒绝
    expect(backend.submitBracketedPaste('half')).toBe(false);
    // 单条仍可占满最后一槽
    expect(backend.write('last')).toBe(true);
    // 满队列后拒写
    expect(backend.write('overflow')).toBe(false);

    const stream = await waitAttached(client);
    stream.paint('');
    expect(stream.written).toHaveLength(1024);
    expect(stream.written.at(-1)).toBe('last');

    // 验证 inputBarrier 队列上限
    let releaseBarrier!: () => void;
    client.terminalGetGate = new Promise(resolve => { releaseBarrier = resolve; });
    expect(backend.submitBracketedPaste('lead')).toBe(true);
    for (let i = 0; i < 1024; i++) {
      expect(backend.write('q')).toBe(true);
    }
    expect(backend.write('q-overflow')).toBe(false);
    expect(backend.submitBracketedPaste('q-paste-overflow')).toBe(false);
    releaseBarrier();
    await vi.waitFor(() => expect(stream.written.length).toBe(1024 + 1 + 1 + 1024));
  });

  it('writeInput 的 release 回调在流拒写或已关闭时立即停止 drain 后续排队输入', async () => {
    const client = queueClient();
    const backend = backendFor({ sessionId: SID });
    backend.spawn('/usr/bin/claude', [], spawnOpts());
    const stream = await waitAttached(client);
    stream.paint('');

    let releaseBarrier!: () => void;
    client.terminalGetGate = new Promise(resolve => { releaseBarrier = resolve; });
    expect(backend.submitBracketedPaste('payload')).toBe(true);
    expect(backend.write('must-not-send')).toBe(true);
    expect(stream.written).toEqual(['\x1b[200~payload\x1b[201~']);

    // 在 round-trip 完成前，底层流变为拒写（例如背压/半关闭）
    stream.accepts = false;
    releaseBarrier();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(stream.written).toEqual(['\x1b[200~payload\x1b[201~']);
  });

  it('hcXdgRestoreArgv 拒绝含 NUL 字节的 XDG 环境变量，并在 createTerminal 失败时清理 launchFile', () => {
    expect(hcXdgRestoreArgv({ XDG_CONFIG_HOME: '/home/u/.config' }))
      .toEqual(['/usr/bin/env', '-u', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME=/home/u/.config']);
    expect(() => hcXdgRestoreArgv({ XDG_CONFIG_HOME: '/bad\0path' })).toThrow(/NUL/);

    const backend = backendFor({ sessionId: SID });
    expect(() => backend.spawn('/usr/bin/claude', [], spawnOpts({
      env: { PATH: '/usr/bin', XDG_CONFIG_HOME: '/bad\0dir' },
    }))).toThrow(/NUL/);
    expect(readdirSync(launchDir)).toEqual([]);
  });
});
