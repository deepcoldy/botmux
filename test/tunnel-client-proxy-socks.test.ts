import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/platform/client-defaults.js', () => ({ applyPlatformClientDefaults: vi.fn() }));
vi.mock('../src/platform/binding.js', () => ({ setPlatformTeams: vi.fn(), removePlatformBinding: vi.fn() }));

import { startPlatformTunnelClient } from '../src/platform/tunnel-client.js';

const proxyKeys = [
  'http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY',
  'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY',
  'npm_config_http_proxy', 'npm_config_https_proxy', 'npm_config_proxy',
  'npm_config_no_proxy',
];

describe('platform tunnel proxy integration', () => {
  let directServer: net.Server | undefined;
  let socksServer: net.Server | undefined;
  let socksSockets: Set<net.Socket>;
  let handle: ReturnType<typeof startPlatformTunnelClient> | undefined;

  beforeEach(() => {
    for (const key of proxyKeys) vi.stubEnv(key, '');
    socksSockets = new Set();
  });

  afterEach(async () => {
    handle?.stop();
    for (const socket of socksSockets) socket.destroy();
    await new Promise<void>((resolve) => socksServer?.close(() => resolve()));
    await new Promise<void>((resolve) => directServer?.close(() => resolve()));
    vi.unstubAllEnvs();
  });

  it('does not dial a silent SOCKS proxy when the HTTP CONNECT-only fallback cannot cancel it', async () => {
    directServer = net.createServer(socket => socket.destroy());
    await new Promise<void>((resolve) => directServer.listen(0, '127.0.0.1', resolve));
    const directPort = (directServer.address() as net.AddressInfo).port;

    socksServer = net.createServer((socket) => {
      socksSockets.add(socket);
      let greeted = false;
      socket.on('data', () => {
        if (!greeted) {
          greeted = true;
          socket.write(Buffer.from([0x05, 0x00]));
        }
      });
      socket.on('error', () => { /* test teardown */ });
      socket.on('close', () => socksSockets.delete(socket));
    });
    await new Promise<void>((resolve) => socksServer.listen(0, '127.0.0.1', resolve));
    const socksPort = (socksServer.address() as net.AddressInfo).port;
    vi.stubEnv('HTTPS_PROXY', `socks5://127.0.0.1:${socksPort}`);

    const log = vi.fn();
    handle = startPlatformTunnelClient({
      binding: {
        platformUrl: `https://127.0.0.1:${directPort}`,
        machineId: 'm',
        machineToken: 't',
      },
      getDashboardPort: () => 7891,
      getDashboardToken: () => 'd',
      getVersion: () => 'test',
      log,
    });

    // Wait for the direct round to fail and reach proxy selection. The SOCKS
    // server accepts TCP and answers the greeting, but never answers CONNECT.
    await new Promise((resolve) => setTimeout(resolve, 1_000));

    expect(socksSockets.size).toBe(0);
    expect(log).toHaveBeenCalledWith(
      '隧道代理仅支持 HTTP CONNECT，跳过该代理并保持直连',
      expect.objectContaining({ proxy: `socks5://127.0.0.1:${socksPort}` }),
    );
  }, 10_000);
});
