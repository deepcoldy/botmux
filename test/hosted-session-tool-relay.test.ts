import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startOutboxWatcher } from '../src/adapters/backend/sandbox.js';
import { writeWorkerSendCred } from '../src/adapters/cli/read-isolation.js';
import { protectedSessionToolRelayOptions } from '../src/services/protected-session-tool-read.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const APP = 'cli_hosted_history';
const SID = 'hosted-history-session';
const CHAT = 'oc_hosted_history';
const TURN = 'om_hosted_turn';
const CAP = 'c'.repeat(64);
const roots: string[] = [];
const watchers: Array<() => void> = [];

afterEach(() => {
  for (const stop of watchers.splice(0)) stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(options: { hosted?: boolean; authorized?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-hosted-history-'));
  roots.push(root);
  const dataDir = join(root, '.botmux', 'data');
  const outbox = join(dataDir, 'sandboxes', SID, 'outbox');
  mkdirSync(outbox, { recursive: true });
  writeFileSync(join(root, '.botmux', 'bots.json'), '[]');
  writeFileSync(join(outbox, '.botmux-origin-capability.json'), JSON.stringify({
    sessionId: SID, capability: CAP,
  }), { mode: 0o600 });
  const hosted = options.hosted !== false;
  if (hosted) writeWorkerSendCred(dataDir, { larkAppId: APP, larkHosted: true });
  const env = {
    ...process.env, HOME: root, BOTS_CONFIG: join(root, '.botmux', 'bots.json'), SESSION_DATA_DIR: dataDir,
    BOTMUX_SESSION_ID: SID, BOTMUX_LARK_APP_ID: APP, BOTMUX_CHAT_ID: CHAT,
    BOTMUX_LARK_HOSTED: hosted ? '1' : '', BOTMUX_READ_ISOLATION: '1',
    BOTMUX_HOST_RELAY_AUTHORIZED: '', BOTMUX_ORIGIN_CHANNEL_ID: '',
    BOTMUX_SEND_RELAY: outbox,
  };
  // Only the external host reader is a fixture; the CLI, capability selection,
  // watcher, host re-exec, response transport and attachment transfer are real.
  const fixture = join(root, 'host-reader.mjs');
  writeFileSync(fixture, `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const argv = process.argv.slice(2);
    const result = {
      argv, sessionId: process.env.BOTMUX_SESSION_ID, chatId: process.env.BOTMUX_CHAT_ID,
      turnId: process.env.BOTMUX_TURN_ID,
      authorized: process.env.BOTMUX_HOST_RELAY_AUTHORIZED === '1',
      protectedRead: process.env.BOTMUX_PROTECTED_SESSION_TOOL_READ === '1',
      relayOnHost: !!process.env.BOTMUX_SEND_RELAY,
    };
    if (argv[0] === 'quoted') {
      const path = join(process.env.BOTMUX_ATTACHMENTS_ROOT, 'quoted.png');
      writeFileSync(path, 'HOST-IMAGE');
      result.attachments = [{ path, name: 'quoted.png', type: 'image' }];
    }
    console.log(JSON.stringify(result));
  `);
  const cfg = { chatId: CHAT, larkHosted: hosted };
  const start = () => {
    const stop = startOutboxWatcher(outbox, env, SID, {
      cliPath: fixture,
      authorize: claim => options.authorized !== false && claim.capability === CAP
        ? { ok: true, origin: { turnId: TURN } }
        : { ok: false, error: 'synthetic unauthorized origin' },
      ...protectedSessionToolRelayOptions(cfg, async () => {
        throw new Error('ordinary hosted reads must not acquire protected-result authority');
      }),
    });
    watchers.push(stop);
    return stop;
  };
  start();
  return { root, env, outbox, start };
}

function run(args: string[], fixture: ReturnType<typeof setup>) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawnTsScript(join(__dirname, '..', 'src', 'cli.ts'), args, {
      env: fixture.env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

describe('hosted history and quoted through the authenticated host watcher', () => {
  it.each([
    { name: 'history', args: ['history', '--limit', '7'], hostArgs: ['history', '--limit', '7', '--session-id', SID] },
    { name: 'quoted', args: ['quoted', 'om_quoted'],
      hostArgs: ['quoted', 'om_quoted', '--remote-runner-session-tool', '--session-id', SID] },
  ])('serves $name without requiring either optional protection flag', async ({ args, hostArgs, name }) => {
    const fixture = setup();
    const result = await run(args, fixture);
    expect(result.code, result.stderr).toBe(0);
    const response = JSON.parse(result.stdout);
    expect(response).toMatchObject({
      argv: hostArgs, sessionId: SID, chatId: CHAT, turnId: TURN,
      authorized: true, protectedRead: false, relayOnHost: false,
    });
    if (name === 'quoted') {
      const attachment = response.attachments[0].path as string;
      expect(attachment.startsWith(`${fixture.outbox}/`)).toBe(true);
      expect(readFileSync(attachment, 'utf8')).toBe('HOST-IMAGE');
    }
  });

  it('serves history again after the host watcher is replaced for a surviving pane', async () => {
    const fixture = setup();
    const first = await run(['history', '--limit', '1'], fixture);
    expect(first.code, first.stderr).toBe(0);
    watchers.pop()!();
    fixture.start();
    const second = await run(['history', '--limit', '2'], fixture);
    expect(second.code, second.stderr).toBe(0);
    expect(JSON.parse(second.stdout).argv).toEqual(['history', '--limit', '2', '--session-id', SID]);
  });

  it('still refuses a hosted read without an authorized origin', async () => {
    const fixture = setup({ authorized: false });
    const result = await run(['quoted', 'om_quoted'], fixture);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    expect(existsSync(join(fixture.outbox, '..', 'relay-attachments', 'quoted.png'))).toBe(false);
  });

  it('does not enable host reads for an ordinary direct sandbox', () => {
    const fixture = setup({ hosted: false });
    expect(existsSync(join(fixture.outbox, '.botmux-session-tools'))).toBe(false);
  });
});
