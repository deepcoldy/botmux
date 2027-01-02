import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSyncTsEvalWithRepoImports, tsRunnerPrefix, tsEvalArgs } from './helpers/ts-runner.js';
import { __setLoopbackTransportForTests } from '../src/core/loopback-fetch.js';
import { logger } from '../src/utils/logger.js';

import {
  filterMatches,
  emitHookEvent,
  emitHookEventLocal,
  evaluateOutboundGate,
  evaluatePromptGate,
  hasOutboundHook,
  forwardEmitToDaemon,
  loadHookConfigs,
  parseHookCommand,
  prepareHookPayload,
  runHookCommandForTest,
  runGroupJoinCommand,
  type HookConfig,
} from '../src/services/hook-runner.js';

let tmpDir = '';

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'botmux-hooks-'));
});

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = '';
});

describe('parseHookCommand', () => {
  it('splits command strings without invoking a shell', () => {
    expect(parseHookCommand('/usr/bin/env node "two words"')).toEqual({
      file: '/usr/bin/env',
      args: ['node', 'two words'],
    });
  });

  it('rejects empty or malformed command strings', () => {
    expect(() => parseHookCommand('')).toThrow(/empty/i);
    expect(() => parseHookCommand('node "unterminated')).toThrow(/unterminated/i);
  });
});

describe('managed hook forwarding', () => {
  it('uses only the frozen protected port and exact original tuple', async () => {
    // The forwarder deliberately uses the proxy-immune loopback transport (node:http),
    // so stubbing `globalThis.fetch` no longer intercepts it — that stub made the
    // test open a REAL connection to port 4310 and record zero calls. Inject the
    // transport seam instead; the assertions below are unchanged.
    const fetchMock = vi.fn(async () => new Response(null, { status: 202 }));
    const originalTransport = __setLoopbackTransportForTests(fetchMock as never);
    try {
      await forwardEmitToDaemon(
        'outbound.send',
        { event: 'outbound.send', content: 'old payload' },
        'poisoned-discovery-app',
        {
          ipcPort: 4310,
          sessionId: 'sid-original',
          capability: 'ab'.repeat(32),
          turnId: 'turn-original',
          dispatchAttempt: 3,
        },
      );
    } finally {
      __setLoopbackTransportForTests(originalTransport);
    }

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('http://127.0.0.1:4310/api/hooks/emit');
    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({
      sessionId: 'sid-original',
      originCapability: 'ab'.repeat(32),
      originTurnId: 'turn-original',
      originDispatchAttempt: 3,
    });
  });

  it('forwards managed origin even when session env is blank instead of running local hooks', async () => {
    const marker = join(tmpDir, 'must-not-run-local');
    const oldSession = process.env.BOTMUX_SESSION_ID;
    const oldApp = process.env.BOTMUX_LARK_APP_ID;
    const oldHooks = process.env.BOTMUX_HOOKS_JSON;
    const fetchMock = vi.fn(async () => new Response(null, { status: 202 }));
    process.env.BOTMUX_SESSION_ID = '';
    process.env.BOTMUX_LARK_APP_ID = '';
    process.env.BOTMUX_HOOKS_JSON = JSON.stringify([
      { event: 'outbound.send', command: `/usr/bin/touch ${marker}` },
    ]);
    // Same reason as above: intercept the loopback transport, not globalThis.fetch.
    const originalTransport = __setLoopbackTransportForTests(fetchMock as never);
    try {
      emitHookEvent('outbound.send', { content: 'managed' }, {
        managedOrigin: {
          ipcPort: 4311,
          sessionId: 'sid-managed',
          capability: 'cd'.repeat(32),
          turnId: 'turn-managed',
        },
      });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(existsSync(marker)).toBe(false);
    } finally {
      __setLoopbackTransportForTests(originalTransport);
      if (oldSession === undefined) delete process.env.BOTMUX_SESSION_ID;
      else process.env.BOTMUX_SESSION_ID = oldSession;
      if (oldApp === undefined) delete process.env.BOTMUX_LARK_APP_ID;
      else process.env.BOTMUX_LARK_APP_ID = oldApp;
      if (oldHooks === undefined) delete process.env.BOTMUX_HOOKS_JSON;
      else process.env.BOTMUX_HOOKS_JSON = oldHooks;
    }
  });
});

describe('loadHookConfigs', () => {
  it('loads hooks from hooks.json under the data dir', () => {
    const hooks: HookConfig[] = [
      { event: 'topic.new', command: '/bin/echo topic', timeoutMs: 1000 },
    ];
    writeFileSync(join(tmpDir, 'hooks.json'), JSON.stringify(hooks));

    expect(loadHookConfigs({ dataDir: tmpDir, env: {} })).toEqual(hooks);
  });

  it('lets BOTMUX_HOOKS_JSON override hooks.json', () => {
    writeFileSync(join(tmpDir, 'hooks.json'), JSON.stringify([
      { event: 'topic.new', command: '/bin/echo file' },
    ]));

    expect(loadHookConfigs({
      dataDir: tmpDir,
      env: {
        BOTMUX_HOOKS_JSON: JSON.stringify([
          { event: 'thread.reply', command: '/bin/echo env' },
        ]),
      },
    })).toEqual([{ event: 'thread.reply', command: '/bin/echo env' }]);
  });

  it('drops invalid entries and keeps valid ones', () => {
    writeFileSync(join(tmpDir, 'hooks.json'), JSON.stringify([
      { event: 'unknown', command: '/bin/echo no' },
      { event: 'outbound.send', command: '' },
      { event: 'outbound.reply', command: '/bin/echo ok', timeoutMs: -1 },
    ]));

    expect(loadHookConfigs({ dataDir: tmpDir, env: {} })).toEqual([
      { event: 'outbound.reply', command: '/bin/echo ok', timeoutMs: -1 },
    ]);
  });

  it('normalizes redact full-content allowlist entries', () => {
    writeFileSync(join(tmpDir, 'hooks.json'), JSON.stringify([
      {
        event: 'session.requires_attention',
        command: '/bin/echo attention',
        redact: { fullContentEvents: ['session.requires_attention', 'unknown'] },
      },
    ]));

    expect(loadHookConfigs({ dataDir: tmpDir, env: {} })).toEqual([
      {
        event: 'session.requires_attention',
        command: '/bin/echo attention',
        redact: { fullContentEvents: ['session.requires_attention'] },
      },
    ]);
  });
});

describe('prepareHookPayload', () => {
  it('truncates content-like fields by default and preserves length metadata', () => {
    const longContent = 'x'.repeat(650);

    const payload = prepareHookPayload(
      { event: 'session.idle', command: '/bin/echo idle' },
      {
        event: 'session.idle',
        content: longContent,
        message: 'm'.repeat(601),
        description: 'short',
      },
    );

    expect(payload.content).toHaveLength(600);
    expect(payload.contentLength).toBe(650);
    expect(payload.contentTruncated).toBe(true);
    expect(payload.message).toHaveLength(600);
    expect(payload.messageLength).toBe(601);
    expect(payload.messageTruncated).toBe(true);
    expect(payload.description).toBe('short');
    expect(payload.descriptionLength).toBe(5);
    expect(payload.descriptionTruncated).toBe(false);
  });

  it('truncates long text/label in nested options array', () => {
    const longText = 'o'.repeat(700);
    const payload = prepareHookPayload(
      { event: 'session.requires_attention', command: '/bin/echo' },
      {
        event: 'session.requires_attention',
        options: [
          { text: longText, selected: false },
          { label: longText, value: 'x' },
          { text: 'short', selected: true },
        ],
      },
    );

    const opts = payload['options'] as Array<Record<string, unknown>>;
    expect((opts[0].text as string).length).toBe(600);
    expect((opts[1].label as string).length).toBe(600);
    expect(opts[2].text).toBe('short');
  });

  it('truncates long text/label in the real optionsPreview field too', () => {
    // Mirror the shape the retired worker-pool.ts tui_prompt path emitted
    // (`optionsPreview: ...`) — the previous fix only covered the synthetic
    // `options` alias, leaving the production emit shape unredacted.
    const longText = 'p'.repeat(700);
    const payload = prepareHookPayload(
      { event: 'session.requires_attention', command: '/bin/echo' },
      {
        event: 'session.requires_attention',
        optionsPreview: [
          { text: longText, selected: false },
          { label: longText, type: 'choice' },
          { text: 'fine', selected: true },
        ],
      },
    );

    const opts = payload['optionsPreview'] as Array<Record<string, unknown>>;
    expect((opts[0].text as string).length).toBe(600);
    expect((opts[1].label as string).length).toBe(600);
    expect(opts[2].text).toBe('fine');
  });

  it('keeps full content for allowlisted events', () => {
    const longContent = 'x'.repeat(650);

    const payload = prepareHookPayload(
      {
        event: 'session.requires_attention',
        command: '/bin/echo attention',
        redact: { fullContentEvents: ['session.requires_attention'] },
      },
      {
        event: 'session.requires_attention',
        content: longContent,
        message: 'm'.repeat(601),
      },
    );

    expect(payload.content).toBe(longContent);
    expect(payload.contentLength).toBe(650);
    expect(payload.contentTruncated).toBe(false);
    expect(payload.message).toBe('m'.repeat(601));
    expect(payload.messageLength).toBe(601);
    expect(payload.messageTruncated).toBe(false);
  });
});

describe('filterMatches', () => {
  it('matches chatId and senderOpenId filters', () => {
    const payload = { event: 'thread.reply' as const, chatId: 'oc_1', senderOpenId: 'ou_1' };

    expect(filterMatches({ chatId: 'oc_1', senderOpenId: 'ou_1' }, payload)).toBe(true);
    expect(filterMatches({ chatId: ['oc_2', 'oc_1'] }, payload)).toBe(true);
    expect(filterMatches({ senderOpenId: ['ou_2'] }, payload)).toBe(false);
    expect(filterMatches({ chatId: 'oc_2' }, payload)).toBe(false);
  });

  it('treats absent filters as a match', () => {
    expect(filterMatches(undefined, { event: 'schedule.fired', chatId: 'oc_1' })).toBe(true);
  });
});

describe('runGroupJoinCommand', () => {
  it('passes the join payload on stdin and BOTMUX_JOIN_* env without leaking secrets', async () => {
    const script = join(tmpDir, 'join-writer.js');
    const output = join(tmpDir, 'join.json');
    writeFileSync(script, `
      import { writeFileSync } from 'node:fs';
      let input = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => { input += chunk; });
      process.stdin.on('end', () => writeFileSync(process.argv[2], JSON.stringify({ input: JSON.parse(input), env: process.env })));
    `);
    process.env.LARK_APP_SECRET = 'super-secret';
    try {
      runGroupJoinCommand(`${process.execPath} ${script} ${output}`, {
        larkAppId: 'cli_app', chatId: 'oc_join', operatorOpenId: 'ou_op',
      });
      const deadline = Date.now() + 10_000;
      while (!existsSync(output) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
      await new Promise(r => setTimeout(r, 50));
      const got = JSON.parse(readFileSync(output, 'utf-8'));
      expect(got.input).toMatchObject({ event: 'chat.bot_added', larkAppId: 'cli_app', chatId: 'oc_join', operatorOpenId: 'ou_op' });
      expect(got.env).toMatchObject({
        BOTMUX_HOOK_EVENT: 'chat.bot_added',
        BOTMUX_JOIN_CHAT_ID: 'oc_join',
        BOTMUX_JOIN_LARK_APP_ID: 'cli_app',
        BOTMUX_JOIN_OPERATOR_OPEN_ID: 'ou_op',
      });
      expect(got.env.LARK_APP_SECRET).toBeUndefined();
      expect(got.env.BOTMUX_SESSION_ID).toBeUndefined();
    } finally {
      delete process.env.LARK_APP_SECRET;
    }
  });

  it('never throws on an unparsable command', () => {
    expect(() => runGroupJoinCommand('bash "unterminated', { larkAppId: 'a', chatId: 'oc_x' })).not.toThrow();
  });
});

describe('runHookCommandForTest', () => {
  it('writes the JSON payload to stdin and resolves without shell expansion', async () => {
    const script = join(tmpDir, 'stdin-writer.js');
    const output = join(tmpDir, 'payload.json');
    writeFileSync(script, `
      import { writeFileSync } from 'node:fs';
      let input = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => { input += chunk; });
      process.stdin.on('end', () => writeFileSync(process.argv[2], input));
    `);

    const result = await runHookCommandForTest(
      { event: 'outbound.send', command: `${process.execPath} ${script} ${output}` },
      { event: 'outbound.send', chatId: 'oc_1', messageId: 'om_1' },
    );

    expect(result.ok).toBe(true);
    expect(JSON.parse(readFileSync(output, 'utf-8'))).toMatchObject({
      event: 'outbound.send',
      chatId: 'oc_1',
      messageId: 'om_1',
    });
  });

  it('does not leak parent secrets into hook env', async () => {
    const script = join(tmpDir, 'env-dump.js');
    const output = join(tmpDir, 'env.json');
    writeFileSync(script, `
      import { writeFileSync } from 'node:fs';
      writeFileSync(process.argv[2], JSON.stringify(process.env));
    `);

    process.env.LARK_APP_SECRET = 'super-secret';
    process.env.GITHUB_TOKEN = 'ghp_secret';

    await runHookCommandForTest(
      { event: 'outbound.send', command: `${process.execPath} ${script} ${output}` },
      { event: 'outbound.send' },
    );

    const env = JSON.parse(readFileSync(output, 'utf-8')) as Record<string, string>;
    expect(env.LARK_APP_SECRET).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.BOTMUX_HOOK_EVENT).toBe('outbound.send');
    expect(env.PATH).toBeDefined();

    delete process.env.LARK_APP_SECRET;
    delete process.env.GITHUB_TOKEN;
  });

  it('reports spawn failures without throwing', async () => {
    const result = await runHookCommandForTest(
      { event: 'topic.new', command: '/definitely/not/a/command' },
      { event: 'topic.new' },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/spawn/i);
  });

  it('kills timed-out hook processes', async () => {
    const script = join(tmpDir, 'hang.js');
    writeFileSync(script, 'setInterval(() => {}, 1000);');

    const started = Date.now();
    const result = await runHookCommandForTest(
      { event: 'schedule.fired', command: `${process.execPath} ${script}`, timeoutMs: 50 },
      { event: 'schedule.fired', status: 'ok' },
    );

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('does not keep CLI-style emitHookEvent processes alive for running hooks', async () => {
    // Only release the hook after the CLI exits. Its acknowledgement proves it
    // actually ran and outlived the CLI, regardless of runtime/import latency.
    const script = join(tmpDir, 'wait-for-cli.mjs');
    const release = join(tmpDir, 'cli-exited');
    const ack = join(tmpDir, 'hook-ack');
    writeFileSync(script, `
      import { existsSync, renameSync } from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      const release = ${JSON.stringify(release)};
      // The CLI's own hook timeout stops working once it exits.
      const watchdog = setTimeout(() => process.exit(1), 5000);
      while (!existsSync(release)) await delay(20);
      clearTimeout(watchdog);
      renameSync(release, ${JSON.stringify(ack)});
    `);

    const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    const result = spawnSyncTsEvalWithRepoImports(
      `
        const { emitHookEvent } = await import('./src/services/hook-runner.ts');
        emitHookEvent('outbound.send', { content: 'hello' });
      `,
      {
        env: {
          ...process.env,
          BOTMUX_SESSION_ID: '',
          BOTMUX_LARK_APP_ID: '',
          BOTMUX_HOOKS_JSON: JSON.stringify([
            { event: 'outbound.send', command, timeoutMs: 5000 },
          ]),
        },
        // Bound a hung child, including a cold tsx import, within the unit test budget.
        timeout: 20_000,
      },
    );

    expect(result.error, 'CLI failed to start or exit').toBeUndefined();
    expect(result.status, result.stderr?.toString()).toBe(0);
    writeFileSync(release, '');
    await vi.waitFor(() => {
      expect(existsSync(ack), 'hook did not acknowledge CLI exit').toBe(true);
    }, { timeout: 5000 });
  });

  it('emitHookEventLocal spawns locally even when session env leaked into the process', async () => {
    // Regression guard for the daemon self-forward storm: the daemon's
    // /api/hooks/emit handler runs hooks via emitHookEventLocal, which must
    // execute locally and never re-enter the CLI forward gate — even when
    // session-scoped env leaked into the process (e.g. pm2 startOrRestart
    // injecting the caller's environment after an in-session `botmux restart`).
    const marker = join(tmpDir, 'daemon-local-spawn-touched');
    const { command, prefixArgs } = tsRunnerPrefix();
    const result = spawnSync(
      command,
      [
        ...prefixArgs,
        ...tsEvalArgs(
          [
            "const { emitHookEventLocal } = await import('./src/services/hook-runner.ts');",
            "emitHookEventLocal('outbound.send', { content: 'hi' });",
          ].join('\n'),
        ).args,
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: {
          ...process.env,
          BOTMUX_SESSION_ID: 'sid-leaked-into-daemon',
          BOTMUX_LARK_APP_ID: 'cli_leaked_into_daemon',
          BOTMUX_HOOKS_JSON: JSON.stringify([
            { event: 'outbound.send', command: `/usr/bin/touch ${marker}`, timeoutMs: 5000 },
          ]),
        },
        timeout: 5000,
      },
    );

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    // fireAndForget lets the emitting process exit before the hook child
    // finishes — poll briefly for the marker instead of asserting instantly.
    const deadline = Date.now() + 3000;
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(existsSync(marker)).toBe(true);
  });

  it('CLI context forwards to daemon instead of spawning locally', () => {
    // Behavioural proof of the daemon-supervised path: when BOTMUX_SESSION_ID
    // and BOTMUX_LARK_APP_ID are set (CLI session), emitHookEvent forwards to
    // the daemon and does NOT spawn the hook locally. Here no daemon is
    // running, so findOnlineDaemon returns null and the forward silently
    // drops — the local-spawn marker file therefore must not appear.
    const marker = join(tmpDir, 'local-spawn-touched');
    const { command, prefixArgs } = tsRunnerPrefix();
    const result = spawnSync(
      command,
      [
        ...prefixArgs,
        ...tsEvalArgs(
          [
            "const { emitHookEvent } = await import('./src/services/hook-runner.ts');",
            "emitHookEvent('outbound.send', { content: 'hi' });",
          ].join('\n'),
        ).args,
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: {
          ...process.env,
          BOTMUX_SESSION_ID: 'sid-forward-test',
          BOTMUX_LARK_APP_ID: 'cli_no_such_daemon',
          BOTMUX_HOOKS_JSON: JSON.stringify([
            { event: 'outbound.send', command: `/usr/bin/touch ${marker}`, timeoutMs: 5000 },
          ]),
        },
        timeout: 5000,
      },
    );

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    // Give any (unintended) spawned hook child a moment to land its file.
    expect(existsSync(marker)).toBe(false);
  });
});

// ─── 同步前置校验闸（sync gate hooks） ──────────────────────────────────────

describe('sync gate hooks', () => {
  /** 写一个按参数决定行为的 hook 脚本，返回可直接放进 command 的路径。 */
  function writeHook(name: string, body: string, dir = tmpDir): string {
    const script = join(dir, name);
    writeFileSync(script, body);
    return `${process.execPath} ${script}`;
  }

  function gateHooks(hooks: HookConfig[]): void {
    process.env.BOTMUX_HOOKS_JSON = JSON.stringify(hooks);
  }

  // async(通知型) hook 是 fire-and-forget 且句柄被 unref，它落盘的时刻**不在**本
  // 用例的 await 链上。两件事因此不能沿用 suite 的 `tmpDir`：
  //   • `afterEach` 会在子进程 exec 到脚本之前就把 tmpDir（**连脚本一起**）删掉。
  //     Bun 下实测 ENOENT——unref 的子进程比 Node 起得慢一步，红的是清理竞态而
  //     不是被测行为。
  //   • 固定 sleep 在负载高的机器上同样不稳。
  // 所以：自己的目录（脚本和产物都放这里）、自己负责删、用轮询等落盘。
  const observerDirs: string[] = [];
  function observerDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-hook-observer-'));
    observerDirs.push(dir);
    return dir;
  }
  async function waitForFile(path: string, timeoutMs = 5_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(path)) return true;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return false;
  }
  afterEach(() => {
    for (const dir of observerDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  afterEach(() => {
    delete process.env.BOTMUX_HOOKS_JSON;
  });

  it('allows when no sync hook is configured (zero spawn)', async () => {
    gateHooks([{ event: 'prompt.submit', command: '/bin/false', mode: 'async' }]);
    const decision = await evaluatePromptGate('prompt.submit', { content: 'hi' });
    expect(decision.allowed).toBe(true);
  });

  it('reports whether a matching sync hook actually adjudicated the event', async () => {
    gateHooks([{
      event: 'chat.bot_added',
      mode: 'sync',
      command: writeHook('allow-join.js', `console.log(JSON.stringify({ decision: 'allow' }));`),
      filter: { larkAppId: 'cli_target' },
    }]);
    const unmatched = await evaluatePromptGate('chat.bot_added', { larkAppId: 'cli_other' });
    expect(unmatched).toMatchObject({ allowed: true });
    expect(unmatched.matched).not.toBe(true);

    const matched = await evaluatePromptGate('chat.bot_added', { larkAppId: 'cli_target' });
    expect(matched).toMatchObject({ allowed: true, matched: true });
  });

  it('honours larkAppId compatibility filters for per-bot lifecycle gates', async () => {
    gateHooks([{
      event: 'chat.bot_added',
      mode: 'sync',
      command: writeHook('deny-target-join.js', `console.log(JSON.stringify({ decision: 'deny' }));`),
      filter: { lark_app_id: 'cli_target' },
    }]);
    expect((await evaluatePromptGate('chat.bot_added', { larkAppId: 'cli_other' })).allowed).toBe(true);
    expect((await evaluatePromptGate('chat.bot_added', { larkAppId: 'cli_target' })).allowed).toBe(false);
  });

  it('denies on a JSON verdict and surfaces the reason to the caller', async () => {
    gateHooks([{
      event: 'prompt.submit',
      mode: 'sync',
      command: writeHook('deny.js', `
        console.log(JSON.stringify({ decision: 'deny', reason: 'not on the allowlist' }));
      `),
    }]);
    const decision = await evaluatePromptGate('prompt.submit', { content: 'hi' });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('not on the allowlist');
  });

  it('carries handled:true from an explicit deny verdict', async () => {
    gateHooks([{
      event: 'prompt.submit',
      mode: 'sync',
      command: writeHook('handled.js', `
        console.log(JSON.stringify({ decision: 'deny', handled: true, reason: 'forwarded' }));
      `),
    }]);
    const decision = await evaluatePromptGate('prompt.submit', { content: 'hi' });
    expect(decision).toMatchObject({ allowed: false, handled: true, reason: 'forwarded', matched: true });
  });

  it('never treats a broken hook, an allow, or a non-boolean flag as handled', async () => {
    const cases: Array<[string, string, Record<string, unknown>, boolean]> = [
      ['allow', `console.log(JSON.stringify({ decision: 'allow', handled: true }));`, {}, true],
      ['string', `console.log(JSON.stringify({ decision: 'deny', handled: 'true' }));`, {}, false],
      ['number', `console.log(JSON.stringify({ decision: 'deny', handled: 1 }));`, {}, false],
      ['exit-code', `console.error('handled'); process.exit(1);`, {}, false],
      ['timeout', `setTimeout(() => {}, 5000);`, { timeoutMs: 50, onError: 'deny' }, false],
    ];
    for (const [name, body, extra, allowed] of cases) {
      gateHooks([{ event: 'prompt.submit', mode: 'sync', command: writeHook(`not-handled-${name}.js`, body), ...extra }]);
      const decision = await evaluatePromptGate('prompt.submit', { content: 'hi' });
      expect(decision.allowed, name).toBe(allowed);
      expect(decision.handled, name).toBeUndefined();
    }
  });

  it('keeps JSON precedence for handled on an ordinary non-zero exit', async () => {
    gateHooks([{
      event: 'prompt.submit',
      mode: 'sync',
      command: writeHook('handled-nonzero.js', `
        console.log(JSON.stringify({ decision: 'deny', handled: true, reason: 'forwarded' }));
        process.exit(1);
      `),
    }]);
    const decision = await evaluatePromptGate('prompt.submit', { content: 'hi' });
    expect(decision).toMatchObject({ allowed: false, handled: true, reason: 'forwarded', matched: true });
  });

  it('drops handled when a deny verdict is followed by timeout or signal termination', async () => {
    const verdict = JSON.stringify({ decision: 'deny', handled: true, reason: 'forwarded' });
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ['timeout', `console.log(${JSON.stringify(verdict)}); setTimeout(() => {}, 5000);`, { timeoutMs: 1000, onError: 'deny' }],
      ['signal', `process.stdout.write(${JSON.stringify(`${verdict}\n`)}, () => process.kill(process.pid, 'SIGKILL'));`, { onError: 'deny' }],
    ];
    for (const [name, body, extra] of cases) {
      gateHooks([{ event: 'prompt.submit', mode: 'sync', command: writeHook(`handled-then-${name}.js`, body), ...extra }]);
      const decision = await evaluatePromptGate('prompt.submit', { content: 'hi' });
      expect(decision, name).toMatchObject({ allowed: false, reason: 'forwarded', matched: true });
      expect(decision.handled, name).toBeUndefined();
      expect(decision.fromError, name).toBeUndefined();
    }
  });

  it('allows on a JSON allow verdict', async () => {
    gateHooks([{
      event: 'prompt.submit',
      mode: 'sync',
      command: writeHook('allow.js', `console.log(JSON.stringify({ decision: 'allow' }));`),
    }]);
    expect((await evaluatePromptGate('prompt.submit', {})).allowed).toBe(true);
  });

  it('receives the prompt payload on stdin', async () => {
    const output = join(tmpDir, 'seen-payload.json');
    gateHooks([{
      event: 'prompt.submit',
      mode: 'sync',
      command: writeHook('capture.js', `
        import { writeFileSync } from 'node:fs';
        let input = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', c => { input += c; });
        process.stdin.on('end', () => {
          writeFileSync(${JSON.stringify(output)}, input);
          console.log(JSON.stringify({ decision: 'allow' }));
        });
      `),
    }]);
    await evaluatePromptGate('prompt.submit', { content: 'review this', senderOpenId: 'ou_x' });
    expect(JSON.parse(readFileSync(output, 'utf-8'))).toMatchObject({
      event: 'prompt.submit',
      content: 'review this',
      senderOpenId: 'ou_x',
    });
  });

  it('falls back to the exit code when stdout carries no verdict', async () => {
    gateHooks([{
      event: 'prompt.submit',
      mode: 'sync',
      command: writeHook('exit1.js', `process.exit(1);`),
    }]);
    expect((await evaluatePromptGate('prompt.submit', {})).allowed).toBe(false);

    gateHooks([{
      event: 'prompt.submit',
      mode: 'sync',
      command: writeHook('exit0.js', `process.exit(0);`),
    }]);
    expect((await evaluatePromptGate('prompt.submit', {})).allowed).toBe(true);
  });

  it('gives a sync gate the FULL content, so padding cannot hide past the preview limit', async () => {
    // Regression: prepareHookPayload truncates content at 600 chars for
    // notification hooks. Reusing that for a gate made it structurally blind —
    // an attacker pads 600 chars and hides the payload behind them. Verified
    // pre-fix: a grep gate allowed 'A'.repeat(700) + ' rm -rf /'.
    const seen = join(tmpDir, 'gate-content.json');
    gateHooks([{
      event: 'prompt.submit',
      mode: 'sync',
      command: writeHook('content-gate.js', `
        import { writeFileSync } from 'node:fs';
        let input = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', c => { input += c; });
        process.stdin.on('end', () => {
          const p = JSON.parse(input);
          writeFileSync(${JSON.stringify(seen)}, JSON.stringify({
            len: p.content.length,
            truncated: p.contentTruncated,
            sawTail: p.content.includes('SENTINEL_TAIL'),
          }));
          console.log(JSON.stringify({
            decision: p.content.includes('SENTINEL_TAIL') ? 'deny' : 'allow',
          }));
        });
      `),
    }]);

    const padded = `${'A'.repeat(700)} SENTINEL_TAIL`;
    const decision = await evaluatePromptGate('prompt.submit', { content: padded });

    expect(JSON.parse(readFileSync(seen, 'utf-8'))).toMatchObject({
      len: padded.length,
      truncated: false,
      sawTail: true,
    });
    expect(decision.allowed).toBe(false);
  });

  it('still truncates content for async hooks, including on the gate event', () => {
    const long = 'B'.repeat(900);
    const asyncOnGateEvent = prepareHookPayload(
      { event: 'prompt.submit', command: '/bin/true', mode: 'async' },
      { event: 'prompt.submit', content: long },
    );
    expect(asyncOnGateEvent.content).toHaveLength(600);
    expect(asyncOnGateEvent.contentTruncated).toBe(true);

    // `sync` on a non-gate event is degraded to async at load time, but guard
    // the raw shape too: full content must follow the GATE event, not the flag.
    const syncOnNonGateEvent = prepareHookPayload(
      { event: 'session.idle', command: '/bin/true', mode: 'sync' },
      { event: 'session.idle', content: long },
    );
    expect(syncOnNonGateEvent.content).toHaveLength(600);
    expect(syncOnNonGateEvent.contentTruncated).toBe(true);
  });

  it('lets a stdout verdict win over a conflicting exit code (documented precedence)', async () => {
    // A checker that prints "allow" and then dies in its own cleanup still meant
    // allow. Documented in hooks.md as "stdout JSON takes precedence".
    gateHooks([{
      event: 'prompt.submit',
      mode: 'sync',
      command: writeHook('allow-then-crash.js', `
        console.log(JSON.stringify({ decision: 'allow' }));
        process.exit(3);
      `),
    }]);
    expect((await evaluatePromptGate('prompt.submit', {})).allowed).toBe(true);

    // ...and the reverse: exit 0 but an explicit deny on stdout still denies.
    gateHooks([{
      event: 'prompt.submit',
      mode: 'sync',
      command: writeHook('deny-then-ok.js', `
        console.log(JSON.stringify({ decision: 'deny', reason: 'policy' }));
        process.exit(0);
      `),
    }]);
    const denied = await evaluatePromptGate('prompt.submit', {});
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe('policy');
  });

  it('ignores non-JSON chatter on stdout and uses the exit code', async () => {
    gateHooks([{
      event: 'prompt.submit',
      mode: 'sync',
      command: writeHook('chatty.js', `
        console.log('checking permissions...');
        process.exit(0);
      `),
    }]);
    expect((await evaluatePromptGate('prompt.submit', {})).allowed).toBe(true);
  });

  it('fails open on timeout by default, and closed when onError is deny', async () => {
    const hang = writeHook('hang.js', `setTimeout(() => {}, 60000);`);

    gateHooks([{ event: 'prompt.submit', mode: 'sync', command: hang, timeoutMs: 300 }]);
    const openDecision = await evaluatePromptGate('prompt.submit', {});
    expect(openDecision.allowed).toBe(true);
    expect(openDecision.fromError).toBe(true);

    gateHooks([{ event: 'prompt.submit', mode: 'sync', command: hang, timeoutMs: 300, onError: 'deny' }]);
    const closedDecision = await evaluatePromptGate('prompt.submit', {});
    expect(closedDecision.allowed).toBe(false);
    expect(closedDecision.fromError).toBe(true);
  });

  it('fails open when the hook binary does not exist', async () => {
    gateHooks([{
      event: 'prompt.submit',
      mode: 'sync',
      command: join(tmpDir, 'definitely-not-here'),
    }]);
    const decision = await evaluatePromptGate('prompt.submit', {});
    expect(decision.allowed).toBe(true);
    expect(decision.fromError).toBe(true);
  });

  it('ANDs multiple sync hooks and short-circuits after the first deny', async () => {
    const secondRan = join(tmpDir, 'second-ran');
    gateHooks([
      {
        event: 'prompt.submit',
        mode: 'sync',
        command: writeHook('first-deny.js', `console.log(JSON.stringify({ decision: 'deny', reason: 'first' }));`),
      },
      {
        event: 'prompt.submit',
        mode: 'sync',
        command: writeHook('second.js', `
          import { writeFileSync } from 'node:fs';
          writeFileSync(${JSON.stringify(secondRan)}, 'ran');
          console.log(JSON.stringify({ decision: 'allow' }));
        `),
      },
    ]);
    const decision = await evaluatePromptGate('prompt.submit', {});
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('first');
    expect(existsSync(secondRan)).toBe(false);
  });

  it('requires every sync hook to allow', async () => {
    gateHooks([
      {
        event: 'prompt.submit',
        mode: 'sync',
        command: writeHook('ok.js', `console.log(JSON.stringify({ decision: 'allow' }));`),
      },
      {
        event: 'prompt.submit',
        mode: 'sync',
        command: writeHook('nope.js', `console.log(JSON.stringify({ decision: 'deny', reason: 'second' }));`),
      },
    ]);
    const decision = await evaluatePromptGate('prompt.submit', {});
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('second');
  });

  it('honours filters, so an unmatched sender is not adjudicated', async () => {
    gateHooks([{
      event: 'prompt.submit',
      mode: 'sync',
      command: writeHook('deny-all.js', `console.log(JSON.stringify({ decision: 'deny' }));`),
      filter: { senderOpenId: 'ou_someone_else' },
    }]);
    expect((await evaluatePromptGate('prompt.submit', { senderOpenId: 'ou_me' })).allowed).toBe(true);
    expect((await evaluatePromptGate('prompt.submit', { senderOpenId: 'ou_someone_else' })).allowed).toBe(false);
  });

  it('degrades mode:sync to async on non-gate events instead of pretending to block', () => {
    const hooks = loadHookConfigs({
      env: {
        BOTMUX_HOOKS_JSON: JSON.stringify([
          { event: 'session.start', command: '/bin/true', mode: 'sync' },
          { event: 'prompt.submit', command: '/bin/true', mode: 'sync' },
          { event: 'chat.bot_added', command: '/bin/true', mode: 'sync' },
        ]),
      },
    });
    expect(hooks.find(h => h.event === 'session.start')?.mode).toBe('async');
    expect(hooks.find(h => h.event === 'prompt.submit')?.mode).toBe('sync');
    expect(hooks.find(h => h.event === 'chat.bot_added')?.mode).toBe('sync');
  });

  it('never runs a sync gate hook a second time as a fire-and-forget notification', async () => {
    // emitHookEventLocal, NOT emitHookEvent: this test process inherits
    // BOTMUX_SESSION_ID/BOTMUX_LARK_APP_ID from the botmux session running it,
    // so emitHookEvent takes the forward-to-daemon branch and spawns nothing
    // locally — the assertion would pass no matter what the dedup filter did.
    // (Verified: mutating away `hook.mode !== 'sync'` left the old version green.)
    const marker = join(tmpDir, 'notify-ran');
    const dup = `${marker}.dup`;
    gateHooks([{
      event: 'prompt.submit',
      mode: 'sync',
      command: writeHook('gate-once.js', `
        import { writeFileSync, existsSync } from 'node:fs';
        writeFileSync(existsSync(${JSON.stringify(marker)}) ? ${JSON.stringify(dup)} : ${JSON.stringify(marker)}, 'x');
        console.log(JSON.stringify({ decision: 'allow' }));
      `),
    }]);
    await evaluatePromptGate('prompt.submit', {});
    expect(existsSync(marker)).toBe(true);

    emitHookEventLocal('prompt.submit', {});
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(existsSync(dup)).toBe(false);
  });

  // 生产中 gate 事件**没有任何 emitHookEvent 发射点**（grep 全 src/ 为 0），唯一
  // 产出它的地方就是 evaluatePromptGate。所以「async hook 会不会跑」必须从
  // evaluatePromptGate 进去验；用 emitHookEventLocal 手工发射等于自造一条生产
  // 不存在的路径，那样断言无论实现怎样都会绿。
  it('runs async hooks on a gate event through the gate itself (no emit site exists)', async () => {
    const dir = observerDir();
    const ran = join(dir, 'async-on-gate-event');
    gateHooks([{
      event: 'prompt.submit',
      // 不写 mode —— 运维照事件表配置时最自然的写法，语义即 async。
      command: writeHook('async-notify.js', `
        import { writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(ran)}, 'x');
      `, dir),
    }]);
    const decision = await evaluatePromptGate('prompt.submit', { content: 'hi' });
    // 通知型 hook 不参与裁决：它跑了，但不影响放行。
    expect(decision.allowed).toBe(true);
    expect(await waitForFile(ran)).toBe(true);
  });

  it('runs async observers alongside a sync gate without weakening the verdict', async () => {
    const dir = observerDir();
    const observed = join(dir, 'observer-ran');
    gateHooks([
      {
        event: 'prompt.submit',
        command: writeHook('observer.js', `
          import { writeFileSync } from 'node:fs';
          writeFileSync(${JSON.stringify(observed)}, 'x');
        `, dir),
      },
      {
        event: 'prompt.submit',
        mode: 'sync',
        command: writeHook('verdict.js', `console.log(JSON.stringify({ decision: 'deny', reason: 'blocked' }));`),
      },
    ]);
    const decision = await evaluatePromptGate('prompt.submit', {});
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('blocked');
    // 被拒也要通知：「这条消息被拦了」正是审计类 hook 想知道的事实，
    // 不能被 deny 的短路吞掉（通知在短路之前就已投递）。
    expect(await waitForFile(observed)).toBe(true);
  });

  it('keeps async observers on the truncated payload even on a gate event', async () => {
    // 全文豁免只给做裁决的 sync hook。通知型 hook 不该因为「恰好订阅了 gate 事件」
    // 就拿到完整正文——那会把隐私边界悄悄放宽。
    const dir = observerDir();
    const seen = join(dir, 'observer-payload.json');
    gateHooks([{
      event: 'prompt.submit',
      command: writeHook('observer-payload.js', `
        import { writeFileSync, renameSync } from 'node:fs';
        let input = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', c => { input += c; });
        process.stdin.on('end', () => {
          // Existence is the completion signal read by the parent. Publish only
          // after the entire payload is written, not at open/truncate time.
          writeFileSync(${JSON.stringify(seen + '.tmp')}, input);
          renameSync(${JSON.stringify(seen + '.tmp')}, ${JSON.stringify(seen)});
        });
      `, dir),
    }]);
    await evaluatePromptGate('prompt.submit', { content: 'Z'.repeat(900) });
    expect(await waitForFile(seen)).toBe(true);
    const payload = JSON.parse(readFileSync(seen, 'utf-8'));
    expect(payload.content).toHaveLength(600);
    expect(payload.contentTruncated).toBe(true);
  });

  // 钉住的是：**坏掉的 observer 不能影响裁决**（变异实测：把 observer 也算进
  // 裁决集合 ⟹ 本例转红）。
  //
  // ⚠️ 这条**不能**证明 `runHooksFireAndForget` 里那个 `.catch()` 有效：
  // `runHookCommand` 是 `new Promise((resolve) => …)`，**根本不会 reject**，
  // 所以 `.catch()` 只在 `.then()` 回调自身抛错时才可达（那里只有 logger 调用）。
  // 实测删掉那个 `.catch()`，本用例仍全绿。它是纵深防御 —— 保留的理由是
  // #1224 的阻断项正是「fire-and-forget 少 .catch() ⟹ unhandledRejection ⟹
  // daemon 无 handler ⟹ Node v22 终止进程」，而 `.then()` 回调将来一旦加入
  // 会抛的代码，它就是唯一的兜底。别因为「测试删了也绿」就把它删掉。
  it('survives a broken async observer without affecting the verdict or leaking a rejection', async () => {
    const dir = observerDir();
    const rejections: unknown[] = [];
    const onRejection = (err: unknown) => { rejections.push(err); };
    process.on('unhandledRejection', onRejection);
    try {
      gateHooks([
        // spawn 不到（ENOENT）
        { event: 'prompt.submit', command: join(dir, 'does-not-exist') },
        // 跑起来了但非 0 退出
        { event: 'prompt.submit', command: writeHook('boom.js', 'process.exit(7);', dir) },
        { event: 'prompt.submit', mode: 'sync', command: writeHook('verdict.js', `console.log(JSON.stringify({ decision: 'deny', reason: 'still-works' }));`, dir) },
      ]);
      const decision = await evaluatePromptGate('prompt.submit', { content: 'x' });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('still-works');
      // 给 fire-and-forget 的失败回调跑完的机会，再断言没有漏出去的 rejection。
      await new Promise(resolve => setTimeout(resolve, 800));
      expect(rejections).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  it('warns that timeoutMs:0 on a sync gate is an instant timeout, not "no timeout"', () => {
    const warnings: string[] = [];
    const original = logger.warn;
    (logger as any).warn = (msg: string) => { warnings.push(String(msg)); };
    try {
      loadHookConfigs({
        env: {
          BOTMUX_HOOKS_JSON: JSON.stringify([
            { event: 'prompt.submit', mode: 'sync', command: '/bin/true', timeoutMs: 0 },
          ]),
        },
      });
    } finally {
      (logger as any).warn = original;
    }
    expect(warnings.some(w => /timeoutMs:0/.test(w) && /INSTANT timeout/.test(w))).toBe(true);
  });

  it('does not warn about timeoutMs:0 for a plain async hook (only sync gates are affected)', () => {
    const warnings: string[] = [];
    const original = logger.warn;
    (logger as any).warn = (msg: string) => { warnings.push(String(msg)); };
    try {
      loadHookConfigs({
        env: {
          BOTMUX_HOOKS_JSON: JSON.stringify([
            { event: 'session.start', command: '/bin/true', timeoutMs: 0 },
          ]),
        },
      });
    } finally {
      (logger as any).warn = original;
    }
    expect(warnings.some(w => /timeoutMs:0/.test(w))).toBe(false);
  });

  describe('outbound.submit', () => {
    const body = { outputKind: 'final' as const, content: 'one', larkAppId: 'cli_a', sessionId: 'sid', chatId: 'oc_a', turnId: 'om_a' };
    const append = (word: string) => writeHook(`append-${word}.js`, `
      let raw = ''; process.stdin.on('data', d => raw += d).on('end', () =>
        console.log(JSON.stringify({ decision: 'allow', content: JSON.parse(raw).content + ' ${word}' })));
    `);

    it('hands each replacement to the next hook and stops at the first deny', async () => {
      const hooks: HookConfig[] = [append('two'), append('three')].map(command => ({ event: 'outbound.submit', mode: 'sync', command }));
      gateHooks(hooks);
      expect(await evaluateOutboundGate(body)).toEqual({ allowed: true, content: 'one two three' });

      const marker = join(tmpDir, 'after-deny');
      gateHooks([
        { ...hooks[0], command: writeHook('deny-out.js', `console.log(JSON.stringify({ decision: 'deny' }));`) },
        { ...hooks[0], command: writeHook('after.js', `require('fs').writeFileSync(${JSON.stringify(marker)}, '');`) },
      ]);
      expect(await evaluateOutboundGate(body)).toEqual({ allowed: false });
      expect(existsSync(marker)).toBe(false);
    });

    it('returns a replacement larger than the ordinary verdict limit intact', async () => {
      gateHooks([{ event: 'outbound.submit', mode: 'sync',
        command: writeHook('long.js', `console.log(JSON.stringify({ decision: 'allow', content: '长'.repeat(300_000) }));`) }]);
      expect(await evaluateOutboundGate(body)).toEqual({ allowed: true, content: '长'.repeat(300_000) });
    });

    it('accepts a maximally JSON-escaped 8 MiB replacement intact', async () => {
      const content = '\0'.repeat(8 * 1024 * 1024);
      gateHooks([{ event: 'outbound.submit', mode: 'sync', timeoutMs: 14_000, onError: 'deny',
        command: writeHook('largest.js', `
          let raw = ''; process.stdin.on('data', d => raw += d).on('end', () => {
            const body = JSON.parse(raw);
            process.stdout.write(JSON.stringify({ decision: 'allow', content: body.content }));
          });
        `) }]);
      const decision = await evaluateOutboundGate({ ...body, content });
      expect(decision.allowed).toBe(true);
      if (decision.allowed) expect(decision.content === content).toBe(true);
    }, 20_000);

    it.each([
      ['allow', 'deny', { allowed: false }],
      ['deny', 'allow', { allowed: true, content: 'one' }],
    ] as const)('applies onError when a %s verdict is left in a timed-out hook', async (decision, onError, expected) => {
      gateHooks([{ event: 'outbound.submit', mode: 'sync', timeoutMs: 100, onError,
        command: writeHook(`timeout-${decision}.js`, `
          console.log(JSON.stringify({ decision: ${JSON.stringify(decision)}, content: 'partial replacement' }));
          setTimeout(() => {}, 60_000);
        `) }]);
      expect(await evaluateOutboundGate(body)).toEqual(expected);
    });

    it('spends one time budget across all hooks', async () => {
      const hang = (name: string) => ({ event: 'outbound.submit' as const, mode: 'sync' as const, timeoutMs: 12_000,
        command: writeHook(name, `setTimeout(() => {}, 60_000);`) });
      gateHooks([hang('hang-1.js'), hang('hang-2.js'), { ...hang('hang-3.js'), onError: 'deny' }]);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const decision = vi.fn();
        void evaluateOutboundGate(body).then(decision);
        await vi.advanceTimersByTimeAsync(20_000); // the graceful-shutdown wait for a reply being sent
        expect(decision).toHaveBeenCalledExactlyOnceWith({ allowed: false }); // the hook that got no time follows onError
      } finally { vi.useRealTimers(); }
    });

    it('keeps the stderr of a failing notification hook out of the log', async () => {
      const lines: string[] = [];
      vi.spyOn(logger, 'warn').mockImplementation(line => { lines.push(String(line)); });
      try {
        gateHooks([{ event: 'outbound.submit', command: writeHook('noisy.js', `console.error('quoted-body'); process.exit(3);`, observerDir()) }]);
        await evaluateOutboundGate(body);
        await vi.waitFor(() => expect(lines.join()).toContain('exit code 3'), { timeout: 5_000 });
        expect(lines.join()).not.toContain('quoted-body');
      } finally { vi.restoreAllMocks(); }
    });

    it('still notifies async hooks when nothing gates the event', async () => {
      const dir = observerDir();
      const seen = join(dir, 'seen');
      gateHooks([{ event: 'outbound.submit', command: writeHook('observe.js', `require('fs').writeFileSync(${JSON.stringify(seen)}, 'x');`, dir) }]);
      expect(hasOutboundHook(body)).toBe(true);
      expect(await evaluateOutboundGate(body)).toEqual({ allowed: true, content: 'one' });
      expect(await waitForFile(seen)).toBe(true);
    });
  });

  it('captures stdout only for sync hooks', async () => {
    const talker: HookConfig = {
      event: 'prompt.submit',
      command: writeHook('talker.js', `console.log('some output'); process.exit(0);`),
    };
    const captured = await runHookCommandForTest(talker, { event: 'prompt.submit' }, { captureStdout: true });
    expect(captured.stdout).toContain('some output');

    const ignored = await runHookCommandForTest(talker, { event: 'prompt.submit' });
    expect(ignored.stdout ?? '').toBe('');
  });
});

describe('timed-out hooks that ignore SIGTERM', () => {
  let dir = '';
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'botmux-hook-sigterm-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  /** 忽略 SIGTERM（`trap ''` 会被 sleep 继承）、睡 1.5s 后写文件的 hook；pid 先落盘。 */
  function stubbornHook(): { command: string; pidFile: string; doneFile: string } {
    const script = join(dir, 'stubborn.sh');
    const pidFile = join(dir, 'pid');
    const doneFile = join(dir, 'done');
    writeFileSync(script, `echo $$ > '${pidFile}'\ntrap '' TERM\nsleep 1.5\necho late > '${doneFile}'\n`);
    return { command: `sh ${script}`, pidFile, doneFile };
  }

  function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }

  it('SIGKILLs the process group after the grace period, so it never finishes its work', async () => {
    const hook = stubbornHook();
    const result = await runHookCommandForTest(
      { event: 'schedule.fired', command: hook.command, timeoutMs: 200 },
      { event: 'schedule.fired' },
    );
    expect(result.timedOut).toBe(true);
    await new Promise(r => setTimeout(r, 2_000));
    expect(existsSync(hook.doneFile)).toBe(false);
  });

  /** 外层 sh 不 trap（SIGTERM 即死），里层 sh `trap '' TERM` 后睡 1.5s 再写文件；里层 stdio 全部重定向，
   *  不占着外层的管道，所以外层一死 'close' 就会来。 */
  function wrappedHook(): { command: string; innerPidFile: string; doneFile: string } {
    const inner = join(dir, 'inner.sh');
    const outer = join(dir, 'outer.sh');
    const innerPidFile = join(dir, 'inner-pid');
    const doneFile = join(dir, 'inner-done');
    writeFileSync(inner, `echo $$ > '${innerPidFile}'\ntrap '' TERM\nsleep 1.5\necho late > '${doneFile}'\n`);
    writeFileSync(outer, `sh '${inner}' </dev/null >/dev/null 2>&1 &\nwait\n`);
    return { command: `sh ${outer}`, innerPidFile, doneFile };
  }

  it('SIGKILLs a SIGTERM-trapping child even when the wrapper shell already died', async () => {
    const hook = wrappedHook();
    const result = await runHookCommandForTest(
      { event: 'schedule.fired', command: hook.command, timeoutMs: 300 },
      { event: 'schedule.fired' },
    );
    expect(result.timedOut).toBe(true);
    await new Promise(r => setTimeout(r, 2_000));
    expect(existsSync(hook.innerPidFile)).toBe(true);
    expect(existsSync(hook.doneFile)).toBe(false);
  });

  it('settleAfterExit waits for the whole process group, not just the wrapper', async () => {
    const hook = wrappedHook();
    const started = Date.now();
    const result = await runHookCommandForTest(
      { event: 'schedule.fired', command: hook.command, timeoutMs: 300 },
      { event: 'schedule.fired' },
      { settleAfterExit: true },
    );
    expect(result.timedOut).toBe(true);
    expect(alive(Number(readFileSync(hook.innerPidFile, 'utf8').trim()))).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_400);
  });

  it('settleAfterExit resolves only once the timed-out process is gone', async () => {
    const hook = stubbornHook();
    const started = Date.now();
    const result = await runHookCommandForTest(
      { event: 'schedule.fired', command: hook.command, timeoutMs: 200 },
      { event: 'schedule.fired' },
      { settleAfterExit: true },
    );
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(alive(Number(readFileSync(hook.pidFile, 'utf8').trim()))).toBe(false);
    // 超时 + SIGKILL 宽限，远早于 hook 自己睡醒的 1.5s。
    expect(Date.now() - started).toBeLessThan(1_400);
  });
});

describe('timed-out hook whose group is already gone', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('sends no later SIGKILL once SIGTERM emptied the process group (pgid may be reused)', async () => {
    const kill = vi.spyOn(process, 'kill');
    const result = await runHookCommandForTest(
      { event: 'schedule.fired', command: '/bin/sleep 5', timeoutMs: 100 },
      { event: 'schedule.fired' },
      { settleAfterExit: true },
    );
    expect(result.timedOut).toBe(true);
    await new Promise(r => setTimeout(r, 600));
    const sigkills = kill.mock.calls.filter(([, sig]) => sig === 'SIGKILL');
    expect(kill.mock.calls.some(([, sig]) => sig === 'SIGTERM')).toBe(true);
    expect(sigkills).toEqual([]);
  });
});

describe('group-gone latch against pgid reuse', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('once the group was seen empty at exit, a later "alive" probe (reused pgid) gets no SIGKILL', async () => {
    const realKill = process.kill.bind(process);
    let pgid: number | undefined;
    let reused = false;
    const sigkills: number[] = [];
    vi.spyOn(process, 'kill').mockImplementation(((pid: number, sig?: string | number) => {
      if (sig === 'SIGTERM' && pid < 0 && pgid === undefined) pgid = -pid;
      if (pgid !== undefined && pid === -pgid && reused) {
        if (sig === 'SIGKILL') sigkills.push(pid);
        return true; // 模拟：这个 pgid 已被别的进程组复用，探测会显示「还活着」
      }
      return realKill(pid, sig as any);
    }) as typeof process.kill);
    const result = await runHookCommandForTest(
      { event: 'schedule.fired', command: '/bin/sleep 5', timeoutMs: 100 },
      { event: 'schedule.fired' },
    );
    expect(result.timedOut).toBe(true);
    await new Promise(r => setTimeout(r, 120)); // SIGTERM 已杀掉 sleep、'exit' 已到
    reused = true;
    await new Promise(r => setTimeout(r, 400)); // 越过 250ms 的 SIGKILL 宽限
    expect(pgid).toBeDefined();
    expect(sigkills).toEqual([]);
  });
});
