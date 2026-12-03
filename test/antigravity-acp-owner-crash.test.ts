/** Run through the repository Vitest unit project; all native processes own private groups. */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { runAntigravityAcp, type AntigravityAcpOptions } from '../src/services/antigravity-acp.js';
import { antigravityAcpStateDir } from '../src/services/antigravity-acp-state.js';
import { spawnTsEvalWithRepoImports, tsRunnerPrefix } from './helpers/ts-runner.js';

const roots: string[] = [];
const nativePids: number[] = [];
afterEach(() => {
  for (const pid of nativePids.splice(0)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already reaped */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function until(check: () => boolean, description: string): Promise<void> {
  const deadline = performance.now() + 8_000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise(resolveWait => setTimeout(resolveWait, 10));
  }
}
function isRunning(pid: number): boolean {
  if (process.platform === 'linux') {
    try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] !== 'Z'; }
    catch { return false; }
  }
  try { process.kill(pid, 0); return true; } catch { return false; }
}
interface Receipt { role: string; pid: number; event: string; previousStillRunning: boolean }
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agy-crash-lease-')); roots.push(root);
  const receipt = join(root, 'receipts.jsonl'); writeFileSync(receipt, '');
  const peer = join(root, 'peer.mjs');
  writeFileSync(peer, `import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';
const role = process.env.PROBE_ROLE;
const running = pid => {
  if (!pid) return false;
  if (process.platform === 'linux') { try { return readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ')[1]?.[0] !== 'Z'; } catch { return false; } }
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const record = event => appendFileSync(process.env.PROBE_RECEIPT, JSON.stringify({ role, pid: process.pid, event,
  previousStillRunning: running(Number(process.env.PROBE_PREVIOUS_PID)) }) + '\\n');
if (role === 'stubborn') { process.on('SIGTERM', () => record('ignored-SIGTERM')); setInterval(() => {}, 100); }
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line); record(request.method);
  if (request.method === 'initialize') send(request.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (request.method === 'session/load') send(request.id, { sessionId: request.params.sessionId });
  if (request.method === 'session/prompt' && role === 'replacement') send(request.id, { stopReason: 'end_turn' });
});\n`);
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const executable = join(root, 'agy');
  const runner = tsRunnerPrefix();
  writeFileSync(executable, `#!/bin/sh\nexec ${[runner.command, peer].map(quote).join(' ')} "$@"\n`, { mode: 0o700 });
  const saved = join(antigravityAcpStateDir('same-topic', root), 'conversations'); mkdirSync(saved, { recursive: true });
  // The protocol peer models native persistence. Preparation must keep this exact saved identity.
  writeFileSync(join(saved, 'native-crash.db'), 'test peer saved conversation');
  const options: AntigravityAcpOptions = { executable, cwd: root, nativeSessionId: 'native-crash', content: 'test prompt',
    env: { ...process.env, HOME: root, BOTMUX_SESSION_ID: 'same-topic', PROBE_RECEIPT: receipt }, onSession() {} };
  const calls = (): Receipt[] => readFileSync(receipt, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { root, options, calls };
}

describe.skipIf(!['linux', 'darwin'].includes(process.platform))('Antigravity topic native-process lease', () => {
  it('waits for a killed runner’s SIGTERM-ignoring native to stop before a replacement restores the topic', async () => {
    const f = fixture();
    const { env: _env, onSession: _onSession, ...serializable } = f.options;
    const owner = spawnTsEvalWithRepoImports(`import { runAntigravityAcp } from './src/services/antigravity-acp.js';
await runAntigravityAcp({ ...${JSON.stringify(serializable)}, env: process.env, onSession() {} }, new AbortController().signal);`,
    { cwd: resolve('.'), env: { ...f.options.env, PROBE_ROLE: 'stubborn' }, stdio: ['ignore', 'ignore', 'pipe'] });
    let ownerError = ''; owner.stderr?.on('data', chunk => { ownerError += chunk; });
    try {
      await until(() => f.calls().some(call => call.event === 'session/prompt'), 'first native prompt receipt');
      const previousPid = f.calls()[0].pid; nativePids.push(previousPid);
      expect(isRunning(previousPid)).toBe(true);
      const ownerClosed = new Promise<void>(resolveClose => owner.once('close', () => resolveClose()));
      owner.kill('SIGKILL'); await ownerClosed;
      await runAntigravityAcp({ ...f.options, env: { ...f.options.env, PROBE_ROLE: 'replacement', PROBE_PREVIOUS_PID: String(previousPid) } }, new AbortController().signal);
      const calls = f.calls();
      expect(calls.some(call => call.role === 'stubborn' && call.event === 'ignored-SIGTERM')).toBe(true);
      const replacement = calls.filter(call => call.role === 'replacement');
      expect(replacement.map(call => call.event)).toContain('session/prompt');
      expect(replacement.every(call => !call.previousStillRunning)).toBe(true);
      expect(isRunning(previousPid)).toBe(false);
      expect(existsSync(join(antigravityAcpStateDir('same-topic', f.root), 'native-owner.json'))).toBe(false);
      expect(ownerError).toBe('');
    } finally { owner.kill('SIGKILL'); }
  });

  it('restores default SIGTERM handling in the gated native process', async () => {
    const f = fixture(); const abort = new AbortController();
    const turn = runAntigravityAcp({ ...f.options, env: { ...f.options.env, PROBE_ROLE: 'default-term' } }, abort.signal).catch(error => error);
    try {
      await until(() => f.calls().some(call => call.event === 'session/prompt'), 'native prompt receipt');
      const pid = f.calls()[0].pid; nativePids.push(pid);
      const cancelledAt = performance.now(); abort.abort();
      await until(() => !isRunning(pid), 'native default SIGTERM exit');
      // The guard's forced kill waits 1s. Default TERM must stop the native first.
      expect(performance.now() - cancelledAt).toBeLessThan(700);
      expect(await turn).toBeInstanceOf(Error);
    } finally { abort.abort(); await turn; }
  });
});
