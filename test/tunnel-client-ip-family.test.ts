// test/tunnel-client-ip-family.test.ts
// 隧道客户端不再强制单协议族：WebSocket 构造始终不传 family，
// 让 Node 内置 happy-eyeballs 自动选最优路径（IPv4/IPv6 谁先到用谁）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  FakeWebSocket,
  createWebSocketStream,
  netConnect,
  applyClientDefaults,
  setPlatformTeams,
  removePlatformBinding,
  setPlatformSubdomainSeparator,
} from './helpers/tunnel-client-ip-family-mocks.js';

vi.mock('ws', () => ({ WebSocket: FakeWebSocket, createWebSocketStream }));
vi.mock('../src/platform/client-defaults.js', () => ({ applyPlatformClientDefaults: applyClientDefaults }));
vi.mock('node:net', () => ({ default: { connect: netConnect } }));

vi.mock('../src/platform/binding.js', () => ({
  setPlatformTeams: (...args: unknown[]) => setPlatformTeams(...args),
  removePlatformBinding: (...args: unknown[]) => removePlatformBinding(...args),
  setPlatformSubdomainSeparator: (...args: unknown[]) => setPlatformSubdomainSeparator(...args),
}));

import { startPlatformTunnelClient } from '../src/platform/tunnel-client.js';

const CONTROL_DIAL_PARALLEL = 3;

function makeOpts(ipFamily?: 4 | 6) {
  return {
    binding: { platformUrl: 'https://platform.test', machineId: 'm-1', machineToken: 'tok', ipFamily },
    getDashboardPort: () => 7891,
    getDashboardToken: () => 'dt',
    getVersion: () => '0.0.0-test',
    log: vi.fn(),
  };
}

describe('tunnel-client 不强制协议族', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances.length = 0;
    createWebSocketStream.mockClear();
    netConnect.mockClear();
    applyClientDefaults.mockClear();
    setPlatformTeams.mockClear();
    removePlatformBinding.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('registered 控制帧转发可选 clientDefaults，缺省字段不触发清除', () => {
    const handle = startPlatformTunnelClient(makeOpts());
    const socket = FakeWebSocket.instances[0]!;
    socket.readyState = FakeWebSocket.OPEN;
    socket.emit('open');
    socket.emit('message', JSON.stringify({ type: 'registered', machineId: 'm-1' }));
    expect(applyClientDefaults).not.toHaveBeenCalled();
    const clientDefaults = { larkOpenApiBaseUrls: { feishu: 'https://open-api.example.com' } };
    socket.emit('message', JSON.stringify({ type: 'registered', machineId: 'm-1', clientDefaults }));
    expect(applyClientDefaults).toHaveBeenCalledExactlyOnceWith(clientDefaults, {
      platformUrl: 'https://platform.test', machineId: 'm-1',
    });
    handle.stop();
  });

  it('控制连接不传 family，让 happy-eyeballs 自动选路', () => {
    const handle = startPlatformTunnelClient(makeOpts());
    expect(FakeWebSocket.instances).toHaveLength(CONTROL_DIAL_PARALLEL);
    for (const inst of FakeWebSocket.instances) {
      expect(inst.opts.family).toBeUndefined();
    }
    handle.stop();
  });

  it('建连期 close 会计为失败并重连，重连时仍然不传 family', async () => {
    const handle = startPlatformTunnelClient(makeOpts());
    const inst = FakeWebSocket.instances;
    for (const sock of inst.slice(0, CONTROL_DIAL_PARALLEL)) {
      sock.emit('close');
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(inst).toHaveLength(CONTROL_DIAL_PARALLEL * 2);
    for (const sock of inst) {
      expect(sock.opts.family).toBeUndefined();
    }
    handle.stop();
  });

  it('数据流也不传 family', async () => {
    const handle = startPlatformTunnelClient(makeOpts());
    const inst = FakeWebSocket.instances;
    inst[0]!.readyState = FakeWebSocket.OPEN;
    inst[0]!.emit('open');
    inst[0]!.emit('message', JSON.stringify({ type: 'open-stream', streamId: 's-1' }));
    const dataDials = inst.slice(CONTROL_DIAL_PARALLEL);
    expect(dataDials.length).toBeGreaterThan(0);
    for (const d of dataDials) {
      expect(d.opts.family).toBeUndefined();
    }
    handle.stop();
  });

  it('数据连接在 1.2s 后握手成功时不会被提前终止', async () => {
    const handle = startPlatformTunnelClient(makeOpts());
    const inst = FakeWebSocket.instances;
    inst[0]!.readyState = FakeWebSocket.OPEN;
    inst[0]!.emit('open');
    inst[0]!.emit('message', JSON.stringify({ type: 'open-stream', streamId: 'slow-handshake' }));
    const dataDials = inst.slice(CONTROL_DIAL_PARALLEL);

    await vi.advanceTimersByTimeAsync(1_200);
    expect(dataDials).toHaveLength(3);
    expect(dataDials.every((dial) => dial.terminate.mock.calls.length === 0)).toBe(true);

    dataDials[0]!.readyState = FakeWebSocket.OPEN;
    dataDials[0]!.emit('open');
    expect(dataDials[0]!.terminate).not.toHaveBeenCalled();
    // The winning dial is bridged to the local dashboard. The bridge is now
    // hand-written event piping rather than createWebSocketStream() — that API
    // throws "Not supported yet in Bun", and the compiled binary runs on Bun, so
    // reaching for it made the platform-side Dashboard unreachable on every
    // binary install. Assert the observable outcome instead: a TCP connection to
    // the dashboard, and the winner wired for both directions.
    expect(netConnect).toHaveBeenCalledWith(7891, '127.0.0.1');
    expect(netConnect.mock.results[0]!.value.on).toHaveBeenCalledWith('data', expect.any(Function));
    // ...and the API that throws on Bun must NOT have been reached.
    expect(createWebSocketStream).not.toHaveBeenCalled();
    // 桥接到本机 dashboard 的裸 socket 必须关 Nagle：交互式终端分帧小包否则被
    // delayed-ACK 扣住(~40ms)→ Web 终端经隧道中转周期卡顿。锁住这条行为，删源码那行会红。
    expect(netConnect.mock.results[0]!.value.setNoDelay).toHaveBeenCalledWith(true);
    handle.stop();
  });

  it('绑定文件里有 ipFamily 也不影响（隧道忽略该字段）', () => {
    const handle = startPlatformTunnelClient(makeOpts(4));
    for (const inst of FakeWebSocket.instances) {
      expect(inst.opts.family).toBeUndefined();
    }
    handle.stop();
  });

  it('非主平台隧道不覆盖主平台 clientDefaults', () => {
    const handle = startPlatformTunnelClient({ ...makeOpts(), applyClientDefaults: false });
    const socket = FakeWebSocket.instances[0]!;
    socket.readyState = FakeWebSocket.OPEN;
    socket.emit('open');
    socket.emit('message', JSON.stringify({
      type: 'registered',
      machineId: 'm-1',
      clientDefaults: { larkOpenApiBaseUrls: { feishu: 'https://open-api.example.com' } },
    }));
    expect(applyClientDefaults).not.toHaveBeenCalled();
    handle.stop();
  });

  it('join-team 按来源 URL 与绑定身份回写 teams', () => {
    const handle = startPlatformTunnelClient(makeOpts());
    const socket = FakeWebSocket.instances[0]!;
    socket.readyState = FakeWebSocket.OPEN;
    socket.emit('open');
    socket.emit('message', JSON.stringify({ type: 'join-team', teamId: 'team-1', teamName: 'Team One' }));
    expect(setPlatformTeams).toHaveBeenCalledWith(
      [{ teamId: 'team-1', teamName: 'Team One' }],
      'https://platform.test',
      { machineId: 'm-1', machineToken: 'tok', bindingGeneration: 0 },
    );
    handle.stop();
  });

  it('stop 后旧 socket 的所有迟到控制帧都失去权限', () => {
    const onTeamSync = vi.fn();
    const handle = startPlatformTunnelClient({ ...makeOpts(), onTeamSync });
    const socket = FakeWebSocket.instances[0]!;
    socket.readyState = FakeWebSocket.OPEN;
    socket.emit('open');
    handle.stop();
    const socketCount = FakeWebSocket.instances.length;
    socket.emit('message', JSON.stringify({ type: 'team-sync', rev: 'stale', teams: [] }));
    socket.emit('message', JSON.stringify({ type: 'join-team', teamId: 'stale-team' }));
    socket.emit('message', JSON.stringify({ type: 'open-stream', streamId: 'stale-stream' }));
    expect(onTeamSync).not.toHaveBeenCalled();
    expect(setPlatformTeams).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(socketCount);
  });

  it('remote unbound 只删除当前 URL 对应的精确绑定身份', () => {
    const handle = startPlatformTunnelClient(makeOpts());
    const socket = FakeWebSocket.instances[0]!;
    socket.readyState = FakeWebSocket.OPEN;
    socket.emit('open');
    socket.emit('message', JSON.stringify({ type: 'unbound' }));
    expect(removePlatformBinding).toHaveBeenCalledExactlyOnceWith('https://platform.test', {
      machineId: 'm-1',
      machineToken: 'tok',
    });
    handle.stop();
  });
});
