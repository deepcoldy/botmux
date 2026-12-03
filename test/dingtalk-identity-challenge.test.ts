import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  runDingtalkIdentityChallenge,
  type DingtalkIdentityChallengeOptions,
  type DingtalkIdentityStream,
} from '../src/im/dingtalk/protocol/identity-challenge.js';
import { DingtalkStream, type DingtalkStreamOptions } from '../src/im/dingtalk/protocol/transport.js';
import { ROBOT_TOPIC } from '../src/im/dingtalk/protocol/types.js';
import { runDingtalkIdentify, type DingtalkIdentifyDeps } from '../src/cli/dingtalk/identify.js';
import { withDingtalkInstanceLock } from '../src/im/dingtalk/config/instance-lock.js';
import { deferred, dingtalkMessage, dingtalkTemp, FakeDingtalkSocket, flushDingtalk } from './helpers/dingtalk.js';

function harness(drain?: Promise<void>) {
  let settings!: DingtalkStreamOptions;
  const lifetime = deferred<void>();
  const stopping = deferred<void>();
  const created = deferred<void>();
  let stops = 0;
  const createStream = (options: DingtalkStreamOptions): DingtalkIdentityStream => {
    settings = options;
    created.resolve();
    return {
      start: () => lifetime.promise,
      stop: async () => {
        stops++;
        stopping.resolve();
        await drain;
        lifetime.resolve();
      },
    };
  };
  const codes: string[] = [];
  const options: DingtalkIdentityChallengeOptions = {
    clientId: 'client-test', secret: () => 'private-test-secret', timeoutMs: 10_000,
    onChallenge: code => { codes.push(code); }, createStream,
  };
  const state = (value: Parameters<NonNullable<DingtalkStreamOptions['onState']>>[0]) => settings.onState?.(value);
  const message = (value: unknown) => settings.onMessage(value);
  return {
    options, codes, createStream, created: created.promise, lifetime, stopping: stopping.promise,
    state, message, stops: () => stops,
    answer: (overrides: Record<string, unknown> = {}) =>
      message(dingtalkMessage({ text: { content: codes[0] }, ...overrides })),
  };
}
async function display(f: ReturnType<typeof harness>) {
  await f.created;
  f.state('connected');
  await flushDingtalk();
  expect(f.codes).toHaveLength(1);
}
afterEach(() => { vi.useRealTimers(); });

describe('bounded memory-only DingTalk identity challenge', () => {
  it('waits for connected, not lifetime; accepts one exact private reply only after display and drain', async () => {
    const drain = deferred<void>();
    const f = harness(drain.promise);
    let returned = false;
    const job = runDingtalkIdentityChallenge(f.options).then(value => { returned = true; return value; });
    f.message(dingtalkMessage());
    await flushDingtalk();
    expect(f.codes).toEqual([]);
    await display(f);
    expect(f.codes[0]).toMatch(/^BOTMUX-ID-[a-f0-9]{32,}$/);
    f.state('connected');
    await flushDingtalk();
    expect(f.codes).toHaveLength(1);
    f.answer({ text: { content: ` \n${f.codes[0]}\t ` } });
    await f.stopping;
    expect(returned).toBe(false);
    f.answer({ senderStaffId: 'later-user' });
    drain.resolve();
    const identity = await job;
    expect(identity).toEqual({
      staffId: 'alice', corpId: 'corp-test', robotCode: 'robot-test',
      verifiedAt: expect.any(String),
    });
    expect(Number.isFinite(Date.parse(identity.verifiedAt))).toBe(true);
    expect(f.stops()).toBe(1);
  });

  it('silently ignores group/media/unknown identities and inexact challenges, enforcing optional enterprise/app pins', async () => {
    const f = harness();
    const job = runDingtalkIdentityChallenge({ ...f.options, corpId: 'corp-test', robotCode: 'robot-test' });
    await display(f);
    for (const body of [null, [], 'text', ...[
      { conversationType: '2', isInAtList: true }, { conversationType: '3' },
      { msgtype: 'image' }, { msgtype: undefined },
      { text: { content: `${f.codes[0]} suffix` } }, { text: { content: `prefix ${f.codes[0]}` } },
      { text: { content: f.codes[0].toUpperCase() } }, { text: { content: 'hello' } },
      { text: null }, { text: { content: 1 } }, { text: { content: ' '.repeat(70_000) + f.codes[0] } },
      { senderStaffId: undefined }, { senderStaffId: '' }, { senderStaffId: '*' },
      { senderStaffId: ' ' }, { senderStaffId: 'alice\n' }, { senderStaffId: 1 },
      { senderStaffId: 'x'.repeat(1025) }, { senderCorpId: 'foreign' }, { senderCorpId: null },
      { chatbotCorpId: undefined }, { chatbotCorpId: 'foreign', senderCorpId: 'foreign' },
      { robotCode: '' }, { robotCode: '*' }, { robotCode: 'other-robot' },
      { msgId: '' }, { conversationId: undefined },
    ].map(changes => dingtalkMessage({ text: { content: f.codes[0] }, ...changes }))]) {
      f.message(body);
      await flushDingtalk();
      expect(f.stops()).toBe(0);
    }
    f.answer({ senderCorpId: undefined });
    expect((await job).staffId).toBe('alice');
  });

  it('cannot grant from a reentrant reply during display, and generates fresh codes per attempt', async () => {
    const codes: string[] = [];
    for (let i = 0; i < 2; i++) {
      const f = harness();
      const job = runDingtalkIdentityChallenge({
        ...f.options,
        onChallenge: code => {
          f.codes.push(code);
          f.message(dingtalkMessage({ text: { content: code }, senderStaffId: 'too-early' }));
        },
      });
      await display(f);
      expect(f.stops()).toBe(0);
      codes.push(f.codes[0]);
      f.answer();
      expect((await job).staffId).toBe('alice');
    }
    expect(new Set(codes).size).toBe(2);
  });

  it('times out even if start never signals readiness or the displayed code is never answered', async () => {
    vi.useFakeTimers();
    for (const ready of [false, true]) {
      const f = harness();
      const job = runDingtalkIdentityChallenge({ ...f.options, timeoutMs: 120_000 });
      const outcome = job.catch(error => error);
      if (ready) await display(f);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await outcome).toMatchObject({ message: 'dingtalk_identify_timeout' });
      f.state('connected'); f.answer();
      expect(f.codes.length).toBe(ready ? 1 : 0);
      expect(f.stops()).toBe(1);
    }
  });

  it('bounds a pending display callback and checks the deadline even before delayed timers can fire', async () => {
    vi.useFakeTimers();
    const pending = deferred<void>();
    const f = harness();
    const job = runDingtalkIdentityChallenge({ ...f.options, onChallenge: () => pending.promise });
    const outcome = job.catch(error => error);
    f.state('connected');
    await flushDingtalk();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await outcome).toMatchObject({ message: 'dingtalk_identify_timeout' });
    pending.resolve();
    vi.useRealTimers();

    const late = harness();
    const lateJob = runDingtalkIdentityChallenge({ ...late.options, timeoutMs: 25 });
    const lateOutcome = lateJob.catch(error => error);
    await display(late);
    // A blocked event loop delays the timeout callback, but cannot extend proof validity.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 35);
    late.answer();
    expect(await lateOutcome).toMatchObject({ message: 'dingtalk_identify_timeout' });
  });

  it('cancels before start, while connecting, after display, and while a candidate is draining', async () => {
    for (const phase of ['before', 'connecting', 'displayed', 'draining']) {
      const abort = new AbortController();
      const drain = deferred<void>();
      const f = harness(drain.promise);
      if (phase === 'before') abort.abort('private reason');
      const job = runDingtalkIdentityChallenge({ ...f.options, signal: abort.signal });
      const outcome = job.catch(error => error);
      if (phase === 'displayed' || phase === 'draining') await display(f);
      if (phase === 'draining') { f.answer(); await f.stopping; }
      abort.abort('private reason');
      drain.resolve();
      expect(await outcome).toMatchObject({ message: 'dingtalk_identify_cancelled' });
      expect(f.stops()).toBe(phase === 'before' ? 0 : 1);
    }
  });

  it('deadline and lifetime failure outrank a candidate awaiting drain', async () => {
    vi.useFakeTimers();
    for (const terminal of ['timeout', 'failure']) {
      const drain = deferred<void>();
      const f = harness(drain.promise);
      const job = runDingtalkIdentityChallenge(f.options);
      const outcome = job.catch(error => error);
      await display(f);
      f.answer();
      await f.stopping;
      if (terminal === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
      else f.lifetime.reject(new Error('private secret and raw identifiers'));
      drain.resolve();
      expect(await outcome).toMatchObject({
        message: terminal === 'timeout' ? 'dingtalk_identify_timeout' : 'dingtalk_identify_connection_failed',
      });
    }
  });

  it('drains the lifetime even if stop returns early, and refuses a failed stop after a valid reply', async () => {
    for (const cleanupFails of [false, true]) {
      const lifetime = deferred<void>();
      const stopped = deferred<void>();
      let settings!: DingtalkStreamOptions;
      let code = '';
      let settled = false;
      const job = runDingtalkIdentityChallenge({
        clientId: 'client-test', secret: () => 'private-test-secret',
        onChallenge: value => { code = value; },
        createStream: options => {
          settings = options;
          return {
            start: () => { options.onState?.('connected'); return lifetime.promise; },
            stop: async () => {
              stopped.resolve();
              if (cleanupFails) throw new Error('private-test-secret');
            },
          };
        },
      });
      const outcome = job.then(
        value => { settled = true; return value; },
        error => { settled = true; return error; },
      );
      await flushDingtalk();
      settings.onMessage(dingtalkMessage({ text: { content: code } }));
      await stopped.promise;
      await flushDingtalk();
      expect(settled).toBe(false);
      lifetime.resolve();
      expect(await outcome).toMatchObject(cleanupFails
        ? { message: 'dingtalk_identify_cleanup_failed' } : { staffId: 'alice' });
    }
  });

  it('fails closed on termination before readiness and on disconnect after display without leaking raw errors', async () => {
    for (const terminal of ['resolve', 'reject', 'backoff', 'halted']) {
      const f = harness();
      const job = runDingtalkIdentityChallenge(f.options);
      const outcome = job.catch(error => error);
      if (terminal === 'resolve') f.lifetime.resolve();
      else if (terminal === 'reject') f.lifetime.reject(new Error('private-test-secret'));
      else { await display(f); f.state(terminal as 'backoff' | 'halted'); f.answer(); }
      expect(await outcome).toMatchObject({ message: 'dingtalk_identify_connection_failed' });
      expect(f.codes.length).toBe(['resolve', 'reject'].includes(terminal) ? 0 : 1);
      expect(f.stops()).toBe(1);
    }
  });

  it('bounds and sanitizes display/factory/start/cleanup failures', async () => {
    const f = harness();
    const displayFailed = runDingtalkIdentityChallenge({
      ...f.options, onChallenge: () => { throw new Error('private-test-secret'); },
    });
    f.state('connected');
    await expect(displayFailed).rejects.toThrow(/^dingtalk_identify_failed$/);
    expect(f.stops()).toBe(1);
    for (const phase of ['factory', 'start', 'stop']) {
      const job = runDingtalkIdentityChallenge({
        ...f.options,
        createStream: settings => {
          if (phase === 'factory') throw new Error('private-test-secret');
          return {
            start: () => {
              if (phase === 'start') throw new Error('private-test-secret');
              settings.onState?.('connected');
              return Promise.resolve();
            },
            stop: async () => { if (phase === 'stop') throw new Error('private-test-secret'); },
          };
        },
      });
      await expect(job).rejects.toThrow(/^dingtalk_identify_(failed|connection_failed|cleanup_failed)$/);
    }
  });

  it('rejects invalid draft pins and unbounded deadlines before constructing a Stream', async () => {
    let constructed = 0;
    const f = harness();
    for (const override of [
      { timeoutMs: 0 }, { timeoutMs: -1 }, { timeoutMs: 120_001 }, { timeoutMs: Infinity },
      { timeoutMs: NaN }, { timeoutMs: 0.5 }, { clientId: '' }, { corpId: '*' }, { robotCode: ' ' },
    ]) {
      await expect(runDingtalkIdentityChallenge({
        ...f.options, ...override,
        createStream: settings => { constructed++; return f.createStream(settings); },
      })).rejects.toThrow(/^dingtalk_identify_invalid_/);
    }
    expect(constructed).toBe(0);
  });

  it('works with the real authenticated Stream and stops its lifetime; bad credentials never display a code', async () => {
    for (const authenticated of [false, true]) {
      const socket = new FakeDingtalkSocket();
      const codes: string[] = [];
      let opened = 0;
      const job = runDingtalkIdentityChallenge({
        clientId: 'client-test', secret: () => 'private-test-secret', onChallenge: code => { codes.push(code); },
        createStream: settings => new DingtalkStream({
          ...settings,
          request: (async () => new Response(JSON.stringify({
            endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'private-ticket',
          }), { status: authenticated ? 200 : 401 })) as typeof fetch,
          socketFactory: () => { opened++; return socket.asSocket(); },
        }),
      });
      if (!authenticated) {
        await expect(job).rejects.toThrow('dingtalk_identify_connection_failed');
        expect(opened).toBe(0); expect(codes).toEqual([]);
      } else {
        await flushDingtalk();
        expect(opened).toBe(1); expect(codes).toEqual([]);
        socket.open(); await flushDingtalk();
        socket.frame({
          type: 'CALLBACK', headers: { topic: ROBOT_TOPIC, messageId: 'wire-id' },
          data: JSON.stringify(dingtalkMessage({ text: { content: codes[0] } })),
        });
        expect((await job).staffId).toBe('alice');
        expect(socket.terminated).toBe(true);
      }
    }
  });
});

describe('DingTalk identify private output (real temp files, explicit DI)', () => {
  function fixture(drain?: Promise<void>) {
    const temp = dingtalkTemp();
    const f = harness(drain);
    const output = join(temp.directory, 'identities', 'verified.json');
    const botRoot = join(temp.directory, 'bot');
    const input = { ...f.options, botRoot, output };
    return { ...temp, f, output, botRoot, input };
  }
  async function answer(f: ReturnType<typeof harness>) { await display(f); f.answer(); }

  it('holds the shared lock through Stream drain, then writes only the identity as exclusive 0600 and syncs file plus directory', async () => {
    const drain = deferred<void>();
    const t = fixture(drain.promise);
    const syncs: string[] = [];
    let flags: number | undefined;
    const job = runDingtalkIdentify(t.input, {
      createStream: t.f.createStream,
      files: {
        openSync: (path, mode, permissions) => {
          if (String(path) === t.output) flags = mode as number;
          return fs.openSync(path, mode, permissions);
        },
        fsyncSync: fd => {
          syncs.push(fs.fstatSync(fd).isDirectory() ? 'directory' : 'file');
          fs.fsyncSync(fd);
        },
      },
    });
    try {
      await answer(t.f);
      await t.f.stopping;
      expect(fs.existsSync(t.output)).toBe(false);
      expect(fs.existsSync(join(t.botRoot, 'gateway.lock'))).toBe(true);
      await expect(withDingtalkInstanceLock(t.botRoot, async () => 'unexpected', { timeoutMs: 0 }))
        .rejects.toMatchObject({ code: 'FILE_LOCK_TIMEOUT' });
      drain.resolve();
      const identity = await job;
      expect(JSON.parse(fs.readFileSync(t.output, 'utf8'))).toEqual(identity);
      expect(fs.statSync(t.output).mode & 0o777).toBe(0o600);
      const required = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
      expect(flags! & required).toBe(required);
      expect(syncs).toEqual(['file', 'directory']);
      expect(fs.readdirSync(t.botRoot)).toEqual([]);
    } finally { drain.resolve(); await job.catch(() => {}); t.cleanup(); }
  });

  it('resolves and pins parent aliases before connecting, including missing directories below a symlinked home', async () => {
    for (const nested of [false, true]) {
      const t = fixture();
      const abort = new AbortController();
      const home = join(t.directory, 'real-home');
      const alias = join(t.directory, 'home-alias');
      fs.mkdirSync(home);
      fs.symlinkSync(home, alias, 'dir');
      const suffix = nested ? ['.botmux', 'identities', 'verified.json'] : ['verified.json'];
      const output = join(alias, ...suffix);
      const canonical = join(home, ...suffix);
      let directory: number | undefined;
      let closed = false;
      let connections = 0;
      const syncs: string[] = [];
      const job = runDingtalkIdentify({ ...t.input, output, signal: abort.signal }, {
        createStream: settings => {
          connections++;
          expect(directory).toBeDefined();
          expect(fs.fstatSync(directory!).isDirectory()).toBe(true);
          expect(fs.existsSync(canonical)).toBe(false);
          return t.f.createStream(settings);
        },
        files: {
          openSync: (path, flags, mode) => {
            const fd = fs.openSync(path, flags, mode);
            if (fs.fstatSync(fd).isDirectory()) {
              directory = fd;
              expect(String(path)).toBe(dirname(canonical));
              expect((flags as number) & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW);
            }
            return fd;
          },
          fsyncSync: fd => {
            syncs.push(fs.fstatSync(fd).isDirectory() ? 'directory' : 'file');
            fs.fsyncSync(fd);
          },
          closeSync: fd => {
            if (fd === directory) closed = true;
            fs.closeSync(fd);
          },
        },
      });
      void job.catch(() => {});
      try {
        await Promise.race([display(t.f), job]);
        expect(t.f.codes).toHaveLength(1);
        expect(closed).toBe(false);
        if (nested) expect(fs.statSync(dirname(canonical)).mode & 0o777).toBe(0o700);
        t.f.answer();
        const identity = await job;
        expect(JSON.parse(fs.readFileSync(output, 'utf8'))).toEqual(identity);
        expect(JSON.parse(fs.readFileSync(canonical, 'utf8'))).toEqual(identity);
        expect(fs.statSync(canonical).mode & 0o777).toBe(0o600);
        expect(syncs).toEqual(['file', 'directory']);
        expect(connections).toBe(1);
        expect(t.f.stops()).toBe(1);
        expect(closed).toBe(true);
      } finally { abort.abort(); await job.catch(() => {}); t.cleanup(); }
    }
  });

  it('does not lose a consumed challenge or redirect output when the original parent alias is retargeted', async () => {
    const t = fixture();
    const abort = new AbortController();
    const home = join(t.directory, 'real-home');
    const other = join(t.directory, 'other-home');
    const alias = join(t.directory, 'home-alias');
    fs.mkdirSync(home);
    fs.mkdirSync(other);
    fs.symlinkSync(home, alias, 'dir');
    const job = runDingtalkIdentify({
      ...t.input, output: join(alias, 'identities', 'verified.json'), signal: abort.signal,
    }, { createStream: t.f.createStream });
    void job.catch(() => {});
    try {
      await Promise.race([display(t.f), job]);
      // Simulate an alias changing while the human has the displayed challenge.
      fs.unlinkSync(alias);
      fs.symlinkSync(other, alias, 'dir');
      t.f.answer();
      const identity = await job;
      expect(JSON.parse(fs.readFileSync(join(home, 'identities', 'verified.json'), 'utf8'))).toEqual(identity);
      expect(fs.readdirSync(other)).toEqual([]);
      expect(t.f.codes).toHaveLength(1);
      expect(t.f.stops()).toBe(1);
    } finally { abort.abort(); await job.catch(() => {}); t.cleanup(); }
  });

  it('rejects invalid or dangling parents before connecting without populating a dangling link target', async () => {
    for (const kind of ['file', 'dangling', 'loop']) {
      const t = fixture();
      const parent = join(t.directory, 'parent');
      const target = join(t.directory, 'missing-target');
      let connected = false;
      try {
        if (kind === 'file') fs.writeFileSync(parent, 'keep');
        else fs.symlinkSync(kind === 'loop' ? parent : target, parent, 'dir');
        await expect(runDingtalkIdentify({
          ...t.input, output: join(parent, 'missing', 'verified.json'),
        }, { createStream: settings => { connected = true; return t.f.createStream(settings); } }))
          .rejects.toThrow('dingtalk_identify_output_failed');
        expect(connected).toBe(false);
        expect(t.f.codes).toEqual([]);
        expect(fs.existsSync(target)).toBe(false);
        if (kind === 'file') expect(fs.readFileSync(parent, 'utf8')).toBe('keep');
        else expect(fs.lstatSync(parent).isSymbolicLink()).toBe(true);
      } finally { t.cleanup(); }
    }
  });

  it('refuses a symlink that wins creation of a missing parent, before opening a Stream', async () => {
    const t = fixture();
    const other = join(t.directory, 'other');
    fs.mkdirSync(other);
    let connected = false;
    try {
      await expect(runDingtalkIdentify(t.input, {
        createStream: settings => { connected = true; return t.f.createStream(settings); },
        files: { mkdirSync: (path, options) => {
          if (String(path) === dirname(t.output)) fs.symlinkSync(other, path, 'dir');
          return fs.mkdirSync(path, options);
        } },
      })).rejects.toThrow('dingtalk_identify_output_failed');
      expect(connected).toBe(false);
      expect(t.f.codes).toEqual([]);
      expect(fs.readdirSync(other)).toEqual([]);
    } finally { t.cleanup(); }
  });

  it('still forbids existing and dangling leaf symlinks through a parent alias, including after preflight', async () => {
    for (const late of [false, true]) for (const dangling of [false, true]) {
      const t = fixture();
      const abort = new AbortController();
      const alias = join(t.directory, 'parent-alias');
      fs.mkdirSync(dirname(t.output));
      fs.symlinkSync(dirname(t.output), alias, 'dir');
      const output = join(alias, 'verified.json');
      const target = join(t.directory, 'target');
      if (!dangling) fs.writeFileSync(target, 'keep');
      if (!late) fs.symlinkSync(target, t.output);
      let connected = false;
      const job = runDingtalkIdentify({ ...t.input, output, signal: abort.signal }, {
        createStream: settings => { connected = true; return t.f.createStream(settings); },
      });
      const outcome = job.catch(error => error);
      try {
        if (late) {
          await Promise.race([display(t.f), job]);
          fs.symlinkSync(target, t.output);
          t.f.answer();
        }
        expect(await outcome).toMatchObject({ message: 'dingtalk_identify_output_exists' });
        expect(connected).toBe(late);
        expect(fs.lstatSync(output).isSymbolicLink()).toBe(true);
        if (dangling) expect(fs.existsSync(target)).toBe(false);
        else expect(fs.readFileSync(target, 'utf8')).toBe('keep');
      } finally { abort.abort(); await job.catch(() => {}); t.cleanup(); }
    }
  });

  it('refuses replacement of the pinned canonical parent while pairing', async () => {
    const t = fixture();
    const abort = new AbortController();
    const job = runDingtalkIdentify({ ...t.input, signal: abort.signal }, { createStream: t.f.createStream });
    const outcome = job.catch(error => error);
    try {
      await Promise.race([display(t.f), job]);
      const moved = join(t.directory, 'moved-parent');
      fs.renameSync(dirname(t.output), moved);
      fs.mkdirSync(dirname(t.output));
      t.f.answer();
      expect(await outcome).toMatchObject({ message: 'dingtalk_identify_output_failed' });
      expect(fs.readdirSync(moved)).toEqual([]);
      expect(fs.readdirSync(dirname(t.output))).toEqual([]);
    } finally { abort.abort(); await job.catch(() => {}); t.cleanup(); }
  });

  it('keeps the preflight directory pinned through cancelled Stream drain, then closes it without creating a leaf', async () => {
    const drain = deferred<void>();
    const t = fixture(drain.promise);
    const abort = new AbortController();
    let directory: number | undefined;
    let closed = false;
    const job = runDingtalkIdentify({ ...t.input, signal: abort.signal }, {
      createStream: t.f.createStream,
      files: {
        openSync: (path, flags, mode) => {
          const fd = fs.openSync(path, flags, mode);
          if (fs.fstatSync(fd).isDirectory()) directory = fd;
          return fd;
        },
        closeSync: fd => {
          if (fd === directory) closed = true;
          fs.closeSync(fd);
        },
      },
    });
    const outcome = job.catch(error => error);
    try {
      await Promise.race([display(t.f), job]);
      expect(directory).toBeDefined();
      abort.abort();
      await t.f.stopping;
      expect(closed).toBe(false);
      expect(fs.fstatSync(directory!).isDirectory()).toBe(true);
      drain.resolve();
      expect(await outcome).toMatchObject({ message: 'dingtalk_identify_cancelled' });
      expect(closed).toBe(true);
      expect(fs.existsSync(t.output)).toBe(false);
      expect(fs.existsSync(join(t.botRoot, 'gateway.lock'))).toBe(false);
    } finally { abort.abort(); drain.resolve(); await job.catch(() => {}); t.cleanup(); }
  });

  it('refuses both existing files and dangling/live symlinks without connecting or modifying their contents', async () => {
    for (const kind of ['file', 'link', 'dangling']) {
      const t = fixture();
      try {
        fs.mkdirSync(join(t.directory, 'identities'));
        const target = join(t.directory, 'target');
        if (kind === 'file') fs.writeFileSync(t.output, 'keep');
        else {
          if (kind === 'link') fs.writeFileSync(target, 'keep');
          fs.symlinkSync(target, t.output);
        }
        let connected = false;
        await expect(runDingtalkIdentify(t.input, {
          createStream: settings => { connected = true; return t.f.createStream(settings); },
        })).rejects.toThrow('dingtalk_identify_output_exists');
        expect(connected).toBe(false);
        if (kind === 'file') expect(fs.readFileSync(t.output, 'utf8')).toBe('keep');
        else expect(fs.lstatSync(t.output).isSymbolicLink()).toBe(true);
        if (kind === 'link') expect(fs.readFileSync(target, 'utf8')).toBe('keep');
        if (kind === 'dangling') expect(fs.existsSync(target)).toBe(false);
      } finally { t.cleanup(); }
    }
  });

  it('atomic open refuses a file or symlink created after preflight, without overwriting it', async () => {
    for (const link of [false, true]) {
      const t = fixture();
      const job = runDingtalkIdentify(t.input, { createStream: t.f.createStream });
      const outcome = job.catch(error => error);
      try {
        await display(t.f);
        fs.mkdirSync(join(t.directory, 'identities'), { recursive: true });
        const target = join(t.directory, 'target');
        if (link) { fs.writeFileSync(target, 'keep'); fs.symlinkSync(target, t.output); }
        else fs.writeFileSync(t.output, 'keep');
        t.f.answer();
        expect(await outcome).toMatchObject({ message: 'dingtalk_identify_output_exists' });
        expect(fs.readFileSync(t.output, 'utf8')).toBe('keep');
        expect(fs.lstatSync(t.output).isSymbolicLink()).toBe(link);
      } finally { await job.catch(() => {}); t.cleanup(); }
    }
  });

  it('removes its own incomplete result on write/file-sync/directory-sync failure or cancellation during persistence', async () => {
    for (const failure of ['write', 'file', 'directory', 'cancel']) {
      const t = fixture();
      const abort = new AbortController();
      const files: DingtalkIdentifyDeps['files'] = {
        writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
          if (failure === 'write') throw new Error('private-test-secret');
          fs.writeFileSync(...args);
        },
        fsyncSync: fd => {
          const kind = fs.fstatSync(fd).isDirectory() ? 'directory' : 'file';
          if (failure === kind) throw new Error('private-test-secret');
          fs.fsyncSync(fd);
          if (failure === 'cancel') abort.abort('private reason');
        },
      };
      const job = runDingtalkIdentify({ ...t.input, signal: abort.signal }, { createStream: t.f.createStream, files });
      const outcome = job.catch(error => error);
      try {
        await answer(t.f);
        expect(await outcome).toMatchObject({
          message: failure === 'cancel' ? 'dingtalk_identify_cancelled' : 'dingtalk_identify_output_failed',
        });
        expect(fs.existsSync(t.output)).toBe(false);
        expect(fs.existsSync(join(t.botRoot, 'gateway.lock'))).toBe(false);
        expect(await withDingtalkInstanceLock(t.botRoot, async () => 'released')).toBe('released');
      } finally { await job.catch(() => {}); t.cleanup(); }
    }
  });

  it('does not remove a replacement file when persistence fails', async () => {
    const t = fixture();
    const job = runDingtalkIdentify(t.input, {
      createStream: t.f.createStream,
      files: { fsyncSync: () => {
        fs.unlinkSync(t.output);
        fs.writeFileSync(t.output, 'replacement');
        throw new Error('sync failed');
      } },
    });
    const outcome = job.catch(error => error);
    try {
      await answer(t.f);
      expect(await outcome).toMatchObject({ message: 'dingtalk_identify_output_failed' });
      expect(fs.readFileSync(t.output, 'utf8')).toBe('replacement');
    } finally { await job.catch(() => {}); t.cleanup(); }
  });

  it('does not report success if the output is replaced during directory sync', async () => {
    const t = fixture();
    const job = runDingtalkIdentify(t.input, {
      createStream: t.f.createStream,
      files: { fsyncSync: fd => {
        fs.fsyncSync(fd);
        if (fs.fstatSync(fd).isDirectory()) {
          fs.unlinkSync(t.output);
          fs.writeFileSync(t.output, 'replacement');
        }
      } },
    });
    const outcome = job.catch(error => error);
    try {
      await answer(t.f);
      expect(await outcome).toMatchObject({ message: 'dingtalk_identify_output_failed' });
      expect(fs.readFileSync(t.output, 'utf8')).toBe('replacement');
    } finally { await job.catch(() => {}); t.cleanup(); }
  });

  it('never connects when the gateway owns the lock, or after cancellation during lock acquisition', async () => {
    const t = fixture();
    const abort = new AbortController();
    let constructed = 0;
    const deps = { createStream: (settings: DingtalkStreamOptions) => {
      constructed++; return t.f.createStream(settings);
    } };
    try {
      await withDingtalkInstanceLock(t.botRoot, async () => {
        await expect(runDingtalkIdentify(t.input, deps)).rejects.toMatchObject({ code: 'FILE_LOCK_TIMEOUT' });
        const job = runDingtalkIdentify({ ...t.input, signal: abort.signal }, deps);
        abort.abort();
        await expect(job).rejects.toThrow('dingtalk_identify_cancelled');
      });
      await expect(runDingtalkIdentify({ ...t.input, signal: abort.signal }, deps))
        .rejects.toThrow('dingtalk_identify_cancelled');
      expect(constructed).toBe(0);
      expect(fs.existsSync(t.output)).toBe(false);
    } finally { t.cleanup(); }
  });

  it('writes nothing on cancellation during drain and on a deadline consumed by lock contention', async () => {
    const drain = deferred<void>();
    const t = fixture(drain.promise);
    const abort = new AbortController();
    const job = runDingtalkIdentify({ ...t.input, signal: abort.signal }, { createStream: t.f.createStream });
    const outcome = job.catch(error => error);
    try {
      await answer(t.f);
      await t.f.stopping;
      abort.abort();
      drain.resolve();
      expect(await outcome).toMatchObject({ message: 'dingtalk_identify_cancelled' });
      expect(fs.existsSync(t.output)).toBe(false);
      let connected = false;
      await withDingtalkInstanceLock(t.botRoot, async () => {
        await expect(runDingtalkIdentify({ ...t.input, timeoutMs: 5 }, {
          createStream: settings => { connected = true; return t.f.createStream(settings); },
        })).rejects.toThrow('dingtalk_identify_timeout');
      });
      expect(connected).toBe(false);
      expect(fs.existsSync(t.output)).toBe(false);
    } finally { drain.resolve(); await job.catch(() => {}); t.cleanup(); }
  });
});
