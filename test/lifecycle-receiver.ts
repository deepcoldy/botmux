// Real receiver capacity handler, real Node HTTP and receiver-owned SQLite.
import { createServer } from 'node:http';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { createExecutionCapacityIpcHandler } from '../src/workflows/v3/execution-capacity-ipc.js';
import { generateWorkflowDaemonBootInstanceId } from '../src/workflows/v3/daemon-ipc-auth.js';
const app = process.env.PROBE_RECEIVER!, secret = process.env.PROBE_SECRET!, baseDir = process.env.PROBE_BASE_DIR!;
registerBot({ larkAppId: app, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 10 } });
store.init(app);
let boot = generateWorkflowDaemonBootInstanceId();
const authority = () => ({ receiverBot: app, bootInstanceId: boot, baseDir, secret: () => secret });
let handler = createExecutionCapacityIpcHandler(authority());
const server = createServer((req, res) => {
  const pieces: Buffer[] = []; req.on('data', piece => pieces.push(Buffer.from(piece)));
  res.on('finish', () => appendFileSync(process.env.PROBE_WIRE_TRACE_PATH!, JSON.stringify({ at: Date.now(), boot, path: req.url, status: res.statusCode, body: Buffer.concat(pieces).toString() }) + '\n'));
  void handler(req, res).catch(error => { res.statusCode = 500; res.end(String(error)); });
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as any).port;
function descriptor() {
  const value = { larkAppId: app, ipcPort: port, bootInstanceId: boot, executionCapacityIpcProtocol: 'v1', pid: process.pid, lastHeartbeat: Date.now() };
  mkdirSync(join(config.session.dataDir, 'dashboard-daemons'), { recursive: true });
  writeFileSync(join(config.session.dataDir, 'dashboard-daemons', `${app}.json`), JSON.stringify(value)); return value;
}
process.on('message', async (message: any) => {
  try {
    let value: unknown;
    if (message.command === 'ready') value = descriptor();
    if (message.command === 'snapshot') value = { owned: store.executionCapacityOwnedBotId(), state: store.readExecutionCapacityState(app), pid: process.pid };
    if (message.command === 'turnover') { store.init(app); boot = generateWorkflowDaemonBootInstanceId(); handler = createExecutionCapacityIpcHandler(authority()); value = descriptor(); }
    if (message.command === 'finish') { await new Promise<void>(resolve => server.close(() => resolve())); process.send?.({ command: message.command, value: true }); process.exit(0); }
    process.send?.({ command: message.command, value });
  } catch (error) { process.send?.({ command: message.command, error: String(error) }); }
});
// Eager readiness avoids losing an IPC query during top-level imports/listen.
process.send?.({ command: 'ready', value: descriptor() });
