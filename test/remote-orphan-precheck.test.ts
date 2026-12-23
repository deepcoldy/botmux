import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REMOTE_ORPHAN_PRECHECK_ENV,
  parseRemoteOrphanPrecheckOutput,
  remoteOrphanPrecheckEnabled,
  remoteOrphanPrecheckEnv,
  runRemoteOrphanPrecheck,
} from '../src/services/remote-orphan-precheck.js';
import type { Session } from '../src/types.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('remote orphan precheck', () => {
  it('enables only when explicitly opted in and parses strict JSON verdicts', () => {
    expect(remoteOrphanPrecheckEnabled({})).toBe(false);
    expect(remoteOrphanPrecheckEnabled({ [REMOTE_ORPHAN_PRECHECK_ENV]: 'off' })).toBe(false);
    expect(remoteOrphanPrecheckEnabled({ [REMOTE_ORPHAN_PRECHECK_ENV]: 'on' })).toBe(true);

    expect(parseRemoteOrphanPrecheckOutput('{"verdict":"not_orphan","reason":"remote_resumable"}\n')).toEqual({
      verdict: 'not_orphan',
      reason: 'remote_resumable',
    });
    expect(parseRemoteOrphanPrecheckOutput('{"verdict":"not_orphan","reason":"remote_resumable","extra":1}\n')).toEqual({
      verdict: 'unknown',
      detail: 'output_invalid',
    });
    expect(parseRemoteOrphanPrecheckOutput('{"verdict":"unknown","detail":"state_live"}\n')).toEqual({
      verdict: 'unknown',
      detail: 'state_live',
    });
    expect(parseRemoteOrphanPrecheckOutput('not-json')).toEqual({
      verdict: 'unknown',
      detail: 'output_invalid',
    });
  });

  it.each([undefined, { mode: 'strict' } as const])('freezes the exact session owner after env merging (policy=%o)', envPolicy => {
    const base = {
      PATH: process.env.PATH,
      BOTMUX_OWNER_OPEN_ID: 'ou_stale',
      __OWNER_OPEN_ID: 'ou_stale',
    };
    const botEnv = { BOTMUX_OWNER_OPEN_ID: 'ou_bot_config', __OWNER_OPEN_ID: 'ou_bot_config' };
    const owned = remoteOrphanPrecheckEnv({
      base,
      session: {
        sessionId: 'sess-owner', chatId: 'oc_chat', rootMessageId: 'om_root', larkAppId: 'cli_app', ownerOpenId: 'ou_actual',
      } as Session,
      botEnv,
      envPolicy,
    });
    expect(owned.BOTMUX_OWNER_OPEN_ID).toBe('ou_actual');
    expect(owned.__OWNER_OPEN_ID).toBe('ou_actual');

    const ownerless = remoteOrphanPrecheckEnv({
      base,
      session: {
        sessionId: 'sess-ownerless', chatId: 'oc_chat', rootMessageId: 'om_rootless', larkAppId: 'cli_app',
      } as Session,
      botEnv,
      envPolicy,
    });
    expect(ownerless.BOTMUX_OWNER_OPEN_ID).toBeUndefined();
    expect(ownerless.__OWNER_OPEN_ID).toBeUndefined();
  });

  it('builds session routing env and runs provider --orphan-precheck with fail-open fallbacks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-orphan-precheck-'));
    dirs.push(dir);
    const okBin = join(dir, 'ok-provider.mjs');
    writeFileSync(okBin, `#!/usr/bin/env node
let raw = '';
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  const input = JSON.parse(raw);
  if (process.argv.includes('--orphan-precheck') && input.sessionId === 'sess-1' && process.env.BOTMUX_SESSION_ID === 'sess-1') {
    process.stdout.write(JSON.stringify({ verdict: 'not_orphan', reason: 'remote_resumable' }) + '\\n');
  } else {
    process.exit(2);
  }
});
`);
    chmodSync(okBin, 0o755);

    const session = {
      sessionId: 'sess-1',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      larkAppId: 'cli_app',
      scope: 'thread',
      status: 'active',
    } as Session;
    const env = remoteOrphanPrecheckEnv({ base: process.env, session });
    expect(env.BOTMUX_SESSION_SCOPE).toBe('thread');
    expect(env.BOTMUX_ROOT_MESSAGE_ID).toBe('om_root');

    const ok = await runRemoteOrphanPrecheck({
      bin: okBin,
      env,
      sessionId: 'sess-1',
      cwd: '/',
      state: { version: 1, provider: 'demo', generation: 2, remoteSessionId: 'rs-2' },
    });
    expect(ok).toEqual({ verdict: 'not_orphan', reason: 'remote_resumable' });

    const relativeRejected = await runRemoteOrphanPrecheck({
      bin: 'relative-bin',
      env,
      sessionId: 'sess-1',
      cwd: '/',
      state: { version: 1, provider: 'demo', generation: 2, remoteSessionId: 'rs-2' },
    });
    expect(relativeRejected).toEqual({ verdict: 'unknown', detail: 'provider_unavailable' });

    const failBin = join(dir, 'fail-provider.mjs');
    writeFileSync(failBin, '#!/usr/bin/env node\nprocess.exit(1);\n');
    chmodSync(failBin, 0o755);
    const failed = await runRemoteOrphanPrecheck({
      bin: failBin,
      env,
      sessionId: 'sess-1',
      cwd: '/',
      state: { version: 1, provider: 'demo', generation: 2, remoteSessionId: 'rs-2' },
    });
    expect(failed).toEqual({ verdict: 'unknown', detail: 'exit_nonzero' });
  });
});
