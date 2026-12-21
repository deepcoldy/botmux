// Real receiving daemon fixture: signed loopback HTTP and receiver-owned SQLite.
// Only the attempt backend is a file-backed fake; capacity admission stays real.
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

async function main(): Promise<void> {
  if (process.env.BOTMUX_FENCED_RUN !== '1' || process.env.BOTMUX_NO_CLAIM !== '1') {
    throw new Error('capacity receiver fixture requires repository fences');
  }
  const [app, baseDir, secret, enabled] = process.argv.slice(2);
  if (!app || !baseDir || !secret || !['0', '1'].includes(enabled)) throw new Error('capacity receiver fixture arguments missing');
  const [{ registerBot }, store, { config }, { createExecutionCapacityIpcHandler }, { generateWorkflowDaemonBootInstanceId }, { nativeExternalLeaseProvider }] = await Promise.all([
    import('../../src/bot-registry.js'),
    import('../../src/services/session-store.js'),
    import('../../src/config.js'),
    import('../../src/workflows/v3/execution-capacity-ipc.js'),
    import('../../src/workflows/v3/daemon-ipc-auth.js'),
    import('./execution-capacity-v3-native-receiver.js'),
  ]);
  registerBot({ larkAppId: app, larkAppSecret: '', apiOnly: true, cliId: 'claude-code',
    executionConcurrency: { enabled: enabled === '1', totalPerBot: 1, defaultPerInitiator: 10 } });
  store.init(app);
  const bootInstanceId = generateWorkflowDaemonBootInstanceId();
  const handler = createExecutionCapacityIpcHandler({ receiverBot: app, bootInstanceId, baseDir,
    secret: () => secret, leaseProvider: nativeExternalLeaseProvider() });
  const server = createServer((req, res) => {
    void handler(req, res).catch(error => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('capacity receiver fixture has no loopback port');
  const descriptor = { larkAppId: app, ipcPort: address.port, bootInstanceId,
    executionCapacityIpcProtocol: 'v1' as const, pid: process.pid, lastHeartbeat: Date.now() };
  const registry = join(config.session.dataDir, 'dashboard-daemons');
  mkdirSync(registry, { recursive: true });
  writeFileSync(join(registry, `${app}.json`), JSON.stringify(descriptor));
  // Test-only slow-start hook: exercise the composed per-test timeout budget.
  const readyDelayMs = Number(process.env.READY_DELAY_MS ?? 0);
  if (Number.isFinite(readyDelayMs) && readyDelayMs > 0) await new Promise(r => setTimeout(r, readyDelayMs));
  process.send?.({ kind: 'ready', descriptor });
  process.on('message', async (message: unknown) => {
    const wire = message as { kind?: string };
    if (wire.kind === 'snapshot') {
      process.send?.({ kind: 'snapshot', state: store.readExecutionCapacityState(app) });
      return;
    }
    if (wire.kind !== 'stop') return;
    await new Promise<void>(resolve => server.close(() => resolve()));
    process.send?.({ kind: 'stopped' });
    process.exit(0);
  });
}

void main().catch(error => {
  console.error(error);
  process.exit(1);
});
