import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __setLoopbackTransportForTests } from '../src/core/loopback-fetch.js';
import {
  evaluatePromptGate,
  filterMatches,
  forwardEmitToDaemon,
  loadHookConfigs,
  parseHookCommand,
  runHookCommandForTest,
  runJsonStdinCommand,
  waitForProcessGroupGone,
  type HookConfig,
} from '../src/services/hook-runner.js';

let tmpDir = '';

function writeScript(name: string, body: string): string {
  const scriptPath = join(tmpDir, name);
  writeFileSync(scriptPath, body);
  return `${process.execPath} ${scriptPath}`;
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'botmux-hook-hardening-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.BOTMUX_HOOKS_JSON;
  delete process.env.BOTMUX_HOOKS_FILE;
  if (tmpDir) {
    rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = '';
  }
});

describe('sync gate stdout truncation & exact stdoutLimit enforcement', () => {
  it('caps a single oversized stdout chunk to the exact stdoutLimit and marks stdoutTruncated', async () => {
    const command = writeScript(
      'big-chunk.mjs',
      `process.stdout.write('A'.repeat(20_000));`,
    );

    const result = await runHookCommandForTest(
      { event: 'prompt.submit', command },
      { event: 'prompt.submit' },
      { captureStdout: true, stdoutLimit: 128 },
    );

    expect(result.ok).toBe(true);
    expect(result.stdout).toHaveLength(128);
    expect(result.stdout).toBe('A'.repeat(128));
    expect(result.stdoutTruncated).toBe(true);
  });

  it('does not set stdoutTruncated when stdout fits exactly within stdoutLimit', async () => {
    const command = writeScript(
      'exact-chunk.mjs',
      `process.stdout.write('B'.repeat(64));`,
    );

    const result = await runHookCommandForTest(
      { event: 'prompt.submit', command },
      { event: 'prompt.submit' },
      { captureStdout: true, stdoutLimit: 64 },
    );

    expect(result.ok).toBe(true);
    expect(result.stdout).toHaveLength(64);
    expect(result.stdoutTruncated).toBeUndefined();
  });

  it('routes truncated oversized JSON deny verdict through onError instead of allowing on exit 0', async () => {
    const command = writeScript(
      'oversized-deny.mjs',
      `process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'X'.repeat(70_000) }));`,
    );

    process.env.BOTMUX_HOOKS_JSON = JSON.stringify([
      { event: 'prompt.submit', mode: 'sync', command, onError: 'deny' } satisfies HookConfig,
    ]);
    const closedDecision = await evaluatePromptGate('prompt.submit', { content: 'hi' });
    expect(closedDecision.allowed).toBe(false);
    expect(closedDecision.fromError).toBe(true);
    expect(closedDecision.matched).toBe(true);

    process.env.BOTMUX_HOOKS_JSON = JSON.stringify([
      { event: 'prompt.submit', mode: 'sync', command, onError: 'allow' } satisfies HookConfig,
    ]);
    const openDecision = await evaluatePromptGate('prompt.submit', { content: 'hi' });
    expect(openDecision.allowed).toBe(true);
    expect(openDecision.fromError).toBe(true);
    expect(openDecision.matched).toBe(true);
  });
});

describe('forwardEmitToDaemon port validation & managedOrigin fence', () => {
  it.each([
    ['authority-injection string', '4310@evil.example:80' as unknown as number],
    ['zero port', 0],
    ['negative port', -1],
    ['above 65535', 70_000],
    ['non-integer port', 4310.5],
    ['NaN port', Number.NaN],
    ['Infinity port', Number.POSITIVE_INFINITY],
  ])('drops forwarding without contacting loopback transport for %s', async (_label, badPort) => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 202 }));
    const previousTransport = __setLoopbackTransportForTests(fetchMock as never);
    try {
      await forwardEmitToDaemon(
        'outbound.send',
        { event: 'outbound.send', content: 'secret' },
        'cli_app',
        {
          ipcPort: badPort,
          sessionId: 'sid-1',
          capability: 'ab'.repeat(32),
          turnId: 'turn-1',
        },
      );
    } finally {
      __setLoopbackTransportForTests(previousTransport);
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('freezes managedOrigin fields and never inherits ambient BOTMUX_* env when optional fields are omitted', async () => {
    const prevAttempt = process.env.BOTMUX_DISPATCH_ATTEMPT;
    const prevSession = process.env.BOTMUX_SESSION_ID;
    const prevTurn = process.env.BOTMUX_TURN_ID;
    process.env.BOTMUX_DISPATCH_ATTEMPT = '99';
    process.env.BOTMUX_SESSION_ID = 'sid-ambient-leak';
    process.env.BOTMUX_TURN_ID = 'turn-ambient-leak';

    const fetchMock = vi.fn(async () => new Response(null, { status: 202 }));
    const previousTransport = __setLoopbackTransportForTests(fetchMock as never);
    try {
      await forwardEmitToDaemon(
        'outbound.send',
        { event: 'outbound.send', content: 'managed' },
        'cli_app',
        {
          ipcPort: 4312,
          sessionId: 'sid-frozen',
          capability: 'ef'.repeat(32),
          turnId: 'turn-frozen',
        },
      );
    } finally {
      __setLoopbackTransportForTests(previousTransport);
      if (prevAttempt === undefined) delete process.env.BOTMUX_DISPATCH_ATTEMPT;
      else process.env.BOTMUX_DISPATCH_ATTEMPT = prevAttempt;
      if (prevSession === undefined) delete process.env.BOTMUX_SESSION_ID;
      else process.env.BOTMUX_SESSION_ID = prevSession;
      if (prevTurn === undefined) delete process.env.BOTMUX_TURN_ID;
      else process.env.BOTMUX_TURN_ID = prevTurn;
    }

    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse(String((init as RequestInit).body));
    expect(body.sessionId).toBe('sid-frozen');
    expect(body.originCapability).toBe('ef'.repeat(32));
    expect(body.originTurnId).toBe('turn-frozen');
    expect(body.originDispatchAttempt).toBeUndefined();
    expect('originDispatchAttempt' in body).toBe(false);
  });
});

describe('fail-closed hook filters & snake_case compatibility', () => {
  it('preserves explicitly empty or invalid filters as fail-closed empty arrays in loadHookConfigs', () => {
    const hooks = loadHookConfigs({
      env: {
        BOTMUX_HOOKS_JSON: JSON.stringify([
          { event: 'prompt.submit', command: '/bin/true', filter: { senderOpenId: [] } },
          { event: 'prompt.submit', command: '/bin/true', filter: { chatId: '' } },
          { event: 'prompt.submit', command: '/bin/true', filter: { chat_id: '' } },
          { event: 'prompt.submit', command: '/bin/true', filter: { larkAppId: [''] } },
          { event: 'prompt.submit', command: '/bin/true', filter: { sender_open_id: 123 } },
        ]),
      },
    });

    expect(hooks).toHaveLength(5);
    const payload = {
      event: 'prompt.submit' as const,
      larkAppId: 'cli_1',
      chatId: 'oc_1',
      senderOpenId: 'ou_1',
    };
    for (const hook of hooks) {
      expect(hook.filter).toBeDefined();
      expect(filterMatches(hook.filter, payload)).toBe(false);
    }
  });

  it('normalizes filter.chat_id and never silently drops it into a wildcard', () => {
    const hooks = loadHookConfigs({
      env: {
        BOTMUX_HOOKS_JSON: JSON.stringify([
          { event: 'prompt.submit', command: '/bin/true', filter: { chat_id: 'oc_only' } },
        ]),
      },
    });

    expect(hooks).toHaveLength(1);
    expect(hooks[0]!.filter).toEqual({ chatId: ['oc_only'] });
    expect(filterMatches(hooks[0]!.filter, { event: 'prompt.submit', chatId: 'oc_only' })).toBe(true);
    expect(filterMatches(hooks[0]!.filter, { event: 'prompt.submit', chatId: 'oc_other' })).toBe(false);
  });

  it('treats direct empty-string and empty-array filterMatches inputs as fail-closed and supports snake_case payloads', () => {
    expect(filterMatches({ chatId: '' }, { event: 'prompt.submit', chatId: 'oc_1' })).toBe(false);
    expect(filterMatches({ chatId: '' }, { event: 'prompt.submit', chatId: '' })).toBe(false);
    expect(filterMatches({ senderOpenId: [] }, { event: 'prompt.submit', senderOpenId: 'ou_1' })).toBe(false);
    expect(filterMatches({ chat_id: 'oc_snake' }, { event: 'prompt.submit', chatId: '', chat_id: 'oc_snake' })).toBe(true);
    expect(
      filterMatches(
        { larkAppId: 'cli_snake', senderOpenId: 'ou_snake' },
        {
          event: 'prompt.submit',
          larkAppId: '',
          lark_app_id: 'cli_snake',
          senderOpenId: '',
          sender_open_id: 'ou_snake',
        },
      ),
    ).toBe(true);
  });

  it('does not invoke a sync gate whose filter has an empty allowlist', async () => {
    const marker = join(tmpDir, 'empty-filter-must-not-run');
    const command = writeScript(
      'deny-and-mark.mjs',
      `
        import { writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(marker)}, 'ran');
        console.log(JSON.stringify({ decision: 'deny', reason: 'blocked' }));
      `,
    );
    process.env.BOTMUX_HOOKS_JSON = JSON.stringify([
      { event: 'prompt.submit', mode: 'sync', command, filter: { senderOpenId: [] } },
    ]);

    const decision = await evaluatePromptGate('prompt.submit', { senderOpenId: 'ou_any' });
    expect(decision.allowed).toBe(true);
    expect(decision.matched).not.toBe(true);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('timer overflow clamping & unsafe pgid guards', () => {
  it('clamps timeouts above 32-bit signed max and non-finite timeouts instead of firing at 1ms', async () => {
    const command = writeScript(
      'short-work.mjs',
      `setTimeout(() => { process.stdout.write('ok'); }, 60);`,
    );

    const overflowRes = await runHookCommandForTest(
      { event: 'schedule.fired', command, timeoutMs: 3_000_000_000 },
      { event: 'schedule.fired' },
      { captureStdout: true },
    );
    expect(overflowRes.ok).toBe(true);
    expect(overflowRes.timedOut).toBe(false);
    expect(overflowRes.stdout).toBe('ok');

    const infRes = await runHookCommandForTest(
      { event: 'schedule.fired', command, timeoutMs: Number.POSITIVE_INFINITY },
      { event: 'schedule.fired' },
      { captureStdout: true },
    );
    expect(infRes.ok).toBe(true);
    expect(infRes.timedOut).toBe(false);
    expect(infRes.stdout).toBe('ok');
  });

  it('refuses to call process.kill when pgid is <= 1 or not a safe integer', async () => {
    const killSpy = vi.spyOn(process, 'kill');
    for (const badPgid of [0, 1, -1, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const gone = await waitForProcessGroupGone(badPgid, 80, 10);
      expect(gone).toBe(true);
    }
    expect(killSpy).not.toHaveBeenCalled();
  });
});

describe('payload serialization safety, command parsing & extraEnv isolation', () => {
  it('fails cleanly without rejecting or spawning on circular or BigInt payloads', async () => {
    const marker = join(tmpDir, 'should-not-spawn');
    const command = writeScript(
      'touch.mjs',
      `
        import { writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(marker)}, 'spawned');
      `,
    );

    const circular: Record<string, unknown> = { event: 'outbound.send' };
    circular.self = circular;
    const circularRes = await runHookCommandForTest(
      { event: 'outbound.send', command },
      circular as any,
    );
    expect(circularRes.ok).toBe(false);
    expect(circularRes.error).toMatch(/serialize/i);
    expect(existsSync(marker)).toBe(false);

    const bigintRes = await runJsonStdinCommand(command, {
      event: 'session.tag',
      count: 42n,
    });
    expect(bigintRes.ok).toBe(false);
    expect(bigintRes.error).toMatch(/serialize/i);
    expect(existsSync(marker)).toBe(false);
  });

  it('rejects NUL bytes and empty executables while preserving explicit empty quoted arguments', () => {
    expect(() => parseHookCommand('/bin/echo hello\0world')).toThrow(/nul/i);
    expect(() => parseHookCommand('"" arg1')).toThrow(/empty/i);
    expect(() => parseHookCommand("''")).toThrow(/empty/i);
    expect(parseHookCommand('cmd --prefix "" tail')).toEqual({
      file: 'cmd',
      args: ['--prefix', '', 'tail'],
    });
    expect(parseHookCommand("cmd '' \"\"")).toEqual({
      file: 'cmd',
      args: ['', ''],
    });
  });

  it('strips dangerous and baseline-overriding extraEnv variables while allowing safe ones', async () => {
    const output = join(tmpDir, 'env-out.json');
    const command = writeScript(
      'dump-env.mjs',
      `
        import { writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.env));
      `,
    );

    const result = await runHookCommandForTest(
      { event: 'outbound.send', command },
      { event: 'outbound.send' },
      {
        extraEnv: {
          PATH: '/evil/bin',
          HOME: '/evil/home',
          SHELL: '/evil/sh',
          LD_PRELOAD: '/evil/lib.so',
          DYLD_INSERT_LIBRARIES: '/evil/lib.dylib',
          NODE_OPTIONS: '--require /evil/preload.js',
          BASH_ENV: '/evil/bash_env',
          BOTMUX_SESSION_ID: 'hijack-session',
          BOTMUX_LARK_APP_ID: 'hijack-app',
          BOTMUX_HOOKS_JSON: '[]',
          BOTMUX_HOOKS_FILE: '/evil/hooks.json',
          BOTMUX_HOOK_EVENT: 'tampered.event',
          BOTMUX_JOIN_CHAT_ID: 'oc_safe',
          SAFE_CUSTOM: 'allowed-value',
        },
      },
    );

    expect(result.ok).toBe(true);
    const seenEnv = JSON.parse(readFileSync(output, 'utf8')) as Record<string, string | undefined>;
    expect(seenEnv.PATH).not.toBe('/evil/bin');
    expect(seenEnv.HOME).not.toBe('/evil/home');
    expect(seenEnv.SHELL).not.toBe('/evil/sh');
    expect(seenEnv.LD_PRELOAD).toBeUndefined();
    expect(seenEnv.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(seenEnv.NODE_OPTIONS).toBeUndefined();
    expect(seenEnv.BASH_ENV).toBeUndefined();
    expect(seenEnv.BOTMUX_SESSION_ID).toBeUndefined();
    expect(seenEnv.BOTMUX_LARK_APP_ID).toBeUndefined();
    expect(seenEnv.BOTMUX_HOOKS_JSON).toBeUndefined();
    expect(seenEnv.BOTMUX_HOOKS_FILE).toBeUndefined();
    expect(seenEnv.BOTMUX_HOOK_EVENT).toBe('outbound.send');
    expect(seenEnv.BOTMUX_JOIN_CHAT_ID).toBe('oc_safe');
    expect(seenEnv.SAFE_CUSTOM).toBe('allowed-value');
  });

  it('rejects extraEnv keys containing "=" or NUL bytes without spawning', async () => {
    const marker = join(tmpDir, 'bad-env-must-not-spawn');
    const command = writeScript(
      'mark-env.mjs',
      `
        import { writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(marker)}, 'spawned');
      `,
    );

    const eqRes = await runHookCommandForTest(
      { event: 'outbound.send', command },
      { event: 'outbound.send' },
      { extraEnv: { 'BAD=KEY': '1' } },
    );
    expect(eqRes.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);

    const nulValRes = await runHookCommandForTest(
      { event: 'outbound.send', command },
      { event: 'outbound.send' },
      { extraEnv: { SAFE_KEY: 'abc\0def' } },
    );
    expect(nulValRes.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('hook config size limits, file type checks & inode cache invalidation', () => {
  it('rejects oversized BOTMUX_HOOKS_JSON and oversized hooks.json (> 1 MiB)', () => {
    const oversized = JSON.stringify([
      { event: 'topic.new', command: `/bin/echo ${'a'.repeat(1024 * 1024 + 64)}` },
    ]);
    expect(loadHookConfigs({ env: { BOTMUX_HOOKS_JSON: oversized } })).toEqual([]);

    const hooksFile = join(tmpDir, 'oversized-hooks.json');
    writeFileSync(hooksFile, oversized);
    expect(loadHookConfigs({ env: { BOTMUX_HOOKS_FILE: hooksFile } })).toEqual([]);
  });

  it('rejects non-regular hook config paths such as a directory', () => {
    expect(loadHookConfigs({ env: { BOTMUX_HOOKS_FILE: tmpDir } })).toEqual([]);
  });

  it('invalidates file cache when an equal-size same-mtime file atomically replaces hooks.json (inode change)', () => {
    const hooksFile = join(tmpDir, 'hooks.json');
    const replacement = join(tmpDir, 'hooks.json.next');

    const v1 = JSON.stringify([{ event: 'topic.new', command: '/bin/echo policy-a', filter: { senderOpenId: 'ou_1111' } }]);
    const v2 = JSON.stringify([{ event: 'topic.new', command: '/bin/echo policy-b', filter: { senderOpenId: 'ou_2222' } }]);
    expect(Buffer.byteLength(v1, 'utf8')).toBe(Buffer.byteLength(v2, 'utf8'));

    const fixedTime = new Date(1_700_000_000_000);
    writeFileSync(hooksFile, v1);
    utimesSync(hooksFile, fixedTime, fixedTime);
    const statV1 = statSync(hooksFile);
    expect(loadHookConfigs({ env: { BOTMUX_HOOKS_FILE: hooksFile } })).toEqual([
      { event: 'topic.new', command: '/bin/echo policy-a', filter: { senderOpenId: ['ou_1111'] } },
    ]);

    writeFileSync(replacement, v2);
    utimesSync(replacement, fixedTime, fixedTime);
    renameSync(replacement, hooksFile);

    const statV2 = statSync(hooksFile);
    expect(statV2.size).toBe(statV1.size);
    expect(statV2.mtimeMs).toBe(statV1.mtimeMs);
    expect(statV2.ino).not.toBe(statV1.ino);

    expect(loadHookConfigs({ env: { BOTMUX_HOOKS_FILE: hooksFile } })).toEqual([
      { event: 'topic.new', command: '/bin/echo policy-b', filter: { senderOpenId: ['ou_2222'] } },
    ]);
  });

  it('clears cached hooks when hooks.json is deleted', () => {
    const hooksFile = join(tmpDir, 'deletable-hooks.json');
    writeFileSync(hooksFile, JSON.stringify([{ event: 'topic.new', command: '/bin/echo present' }]));
    expect(loadHookConfigs({ env: { BOTMUX_HOOKS_FILE: hooksFile } })).toEqual([
      { event: 'topic.new', command: '/bin/echo present' },
    ]);

    unlinkSync(hooksFile);
    expect(loadHookConfigs({ env: { BOTMUX_HOOKS_FILE: hooksFile } })).toEqual([]);
  });
});
