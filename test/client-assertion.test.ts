import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn: spawnMock }));

vi.mock('@byted/tsp-creds-provider', () => ({
  LarkCredentialsProvider: {
    createWithSD: vi.fn(async () => ({ retrieveToken: vi.fn(async () => ({ value: 'in-process-token' })) })),
  },
}));

function makeChild(stdout: string, stderr = '', code: number | null = 0) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    stderr: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter() as EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
  child.stderr = new EventEmitter() as EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
  child.stdout.setEncoding = vi.fn();
  child.stderr.setEncoding = vi.fn();
  child.kill = vi.fn();
  setImmediate(() => {
    if (stdout) child.stdout.emit('data', stdout);
    if (stderr) child.stderr.emit('data', stderr);
    child.emit('exit', code, null);
  });
  return child;
}

describe('lark clientAssertion provider', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    spawnMock.mockReset();
  });

  it('normalizes external-node TSP options without affecting appSecret configs', async () => {
    const { normalizeLarkClientAssertionConfig, larkCredentialParams } = await import('../src/im/lark/client-assertion.js');

    expect(normalizeLarkClientAssertionConfig({
      tsp: {
        psm: 'test.service.psm',
        mode: 'external-node',
        env: 'BOE',
        runtimeEnv: 'ByteDance',
        doas: { env: 'boe', type: 'zti', extraArgs: ['--proxy-from-env'] },
        helperCwd: '/repo',
        timeoutMs: 15_000,
      },
    })).toEqual({
      tsp: {
        psm: 'test.service.psm',
        mode: 'external-node',
        env: 'BOE',
        runtimeEnv: 'ByteDance',
        doas: { env: 'boe', type: 'zti', extraArgs: ['--proxy-from-env'] },
        helperCwd: '/repo',
        timeoutMs: 15_000,
      },
    });

    expect(normalizeLarkClientAssertionConfig({ tsp: { psm: 'x', mode: 'bad' } })).toBeUndefined();
    expect(larkCredentialParams({ larkAppSecret: 'secret' })).toEqual({ appSecret: 'secret' });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('keeps the in-process provider path for TSP in Node runtime', async () => {
    const tspMod = await import('@byted/tsp-creds-provider');
    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const provider = createLarkClientAssertionProvider({ tsp: { psm: 'psm.node', env: 'BOE', runtimeEnv: 'ByteDance', mode: 'in-process' } });

    await expect(provider.retrieveToken('accounts.feishu.cn')).resolves.toEqual({ value: 'in-process-token' });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(tspMod.LarkCredentialsProvider.createWithSD).toHaveBeenCalledWith({ psm: 'psm.node', env: 'BOE', runtimeEnv: 'ByteDance' });
  });

  it('spawns the external TSP helper with env, audience and helperCwd on the direct node path', async () => {
    spawnMock.mockImplementation(() => makeChild('{"value":"external-token"}\n'));
    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const provider = createLarkClientAssertionProvider({
      tsp: {
        psm: 'test.service.psm',
        mode: 'external-node',
        env: 'BOE',
        runtimeEnv: 'ByteDance',
        nodeBin: '/usr/bin/node',
        helperCwd: '/opt/botmux',
      },
    });

    await expect(provider.retrieveToken('open.feishu.cn')).resolves.toEqual({ value: 'external-token' });
    expect(spawnMock).toHaveBeenCalledOnce();
    const [command, args, options] = spawnMock.mock.calls[0];
    expect(command).toBe('/usr/bin/node');
    expect(args).toEqual(expect.arrayContaining(['--input-type=module', '--eval']));
    expect(options.cwd).toBe('/opt/botmux');
    expect(options.env).toMatchObject({
      TSP_ENV: 'BOE',
      TSP_RUNTIME_ENV: 'ByteDance',
      TSP_PSM: 'test.service.psm',
      BOTMUX_LARK_CLIENT_ASSERTION_AUD: 'open.feishu.cn',
    });
  });

  it('spawns doas with shell cd for external TSP helper when doas is configured', async () => {
    spawnMock.mockImplementation(() => makeChild('{"value":"doas-token"}\n'));
    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const provider = createLarkClientAssertionProvider({
      tsp: {
        psm: 'test.service.psm',
        mode: 'external-node',
        env: 'BOE',
        runtimeEnv: 'ByteDance',
        nodeBin: 'node',
        helperCwd: '/opt/botmux',
        doas: { env: 'boe', type: 'zti', extraArgs: ['--proxy-from-env'] },
      },
    });

    await expect(provider.retrieveToken('accounts.feishu.cn')).resolves.toEqual({ value: 'doas-token' });
    const [command, args, options] = spawnMock.mock.calls[0];
    expect(command).toBe('doas');
    expect(args).toEqual(expect.arrayContaining(['--psm', 'test.service.psm', '--type', 'zti', '--env', 'boe', '--proxy-from-env', '--shell-execute']));
    expect(args.at(-1)).toContain('cd "$BOTMUX_TSP_HELPER_CWD"');
    expect(options.cwd).toBeUndefined();
    expect(options.env).toMatchObject({ BOTMUX_TSP_HELPER_CWD: '/opt/botmux' });
  });

  it.each([
    ['{"client_assertion":"json-token"}\n', 'json-token'],
    ['{"assertion":"assertion-token"}\n', 'assertion-token'],
    ['raw-token\n', 'raw-token'],
  ])('parses provider output %#', async (stdout, expected) => {
    spawnMock.mockImplementation(() => makeChild(stdout));
    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const provider = createLarkClientAssertionProvider({ command: 'provider' });
    await expect(provider.retrieveToken('aud')).resolves.toEqual({ value: expected });
  });

  it('rejects empty provider output', async () => {
    spawnMock.mockImplementation(() => makeChild(''));
    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const provider = createLarkClientAssertionProvider({ command: 'provider' });
    await expect(provider.retrieveToken('aud')).rejects.toThrow('client assertion provider returned empty output');
  });

  it('surfaces non-zero provider exit with stderr detail', async () => {
    spawnMock.mockImplementation(() => makeChild('', 'first line\nlast error\n', 7));
    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const provider = createLarkClientAssertionProvider({ command: 'provider' });
    await expect(provider.retrieveToken('aud')).rejects.toThrow('client assertion provider exited with code 7: last error');
  });

  it('terminates and rejects timed out provider commands', async () => {
    vi.useFakeTimers();
    const child = makeChild('', '', 0);
    // Override the scheduled exit from makeChild: create a never-exiting child.
    const stuck = new EventEmitter() as typeof child;
    stuck.stdout = new EventEmitter() as typeof child.stdout;
    stuck.stderr = new EventEmitter() as typeof child.stderr;
    stuck.stdout.setEncoding = vi.fn();
    stuck.stderr.setEncoding = vi.fn();
    stuck.kill = vi.fn();
    spawnMock.mockReturnValue(stuck);
    const { createLarkClientAssertionProvider } = await import('../src/im/lark/client-assertion.js');
    const provider = createLarkClientAssertionProvider({ command: 'provider', timeoutMs: 50 });
    const promise = expect(provider.retrieveToken('aud')).rejects.toThrow('client assertion provider timed out after 50ms');
    await vi.advanceTimersByTimeAsync(50);
    await promise;
    expect(stuck.kill).toHaveBeenCalledWith('SIGTERM');
  });
});

describe('raceDeadline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the work value when it settles before the deadline', async () => {
    const { raceDeadline } = await import('../src/im/lark/client-assertion.js');
    await expect(raceDeadline(Promise.resolve('token-value'), 1_000, 'token')).resolves.toBe('token-value');
  });

  it('rejects with a deadline error when the work never settles', async () => {
    vi.useFakeTimers();
    const { raceDeadline } = await import('../src/im/lark/client-assertion.js');
    const work = new Promise<string>(() => {});
    // 先挂 rejection 期望，再推进定时器，避免拒绝在处理器挂载前变成 unhandled。
    const rejection = expect(raceDeadline(work, 8_000, 'client assertion token')).rejects.toThrow(
      'client assertion token 超过 8000ms 未返回',
    );
    await vi.advanceTimersByTimeAsync(8_000);
    await rejection;
  });

  it('clears the deadline timer once the work rejects first', async () => {
    vi.useFakeTimers();
    const { raceDeadline } = await import('../src/im/lark/client-assertion.js');
    await expect(raceDeadline(Promise.reject(new Error('upstream failure')), 8_000, 'token'))
      .rejects.toThrow('upstream failure');
    // 工作先结算后 deadline 定时器必须被清掉：再推进超过 deadline 也没有残留定时器。
    await vi.advanceTimersByTimeAsync(9_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
