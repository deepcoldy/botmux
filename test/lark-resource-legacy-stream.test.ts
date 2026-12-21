import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  writeHook: undefined as undefined | ((...args: any[]) => boolean),
}));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    write(...args: any[]) {
      if (mocks.writeHook?.(...args)) return;
      return (actual.write as any)(...args);
    },
  };
});
vi.mock('../src/bot-registry.js', () => ({
  getBotClient: () => ({ request: mocks.request }),
  getAllBots: () => [],
  getBot: () => ({ config: { larkAppId: 'cli_test', larkAppSecret: 'test-only', brand: 'feishu' } }),
  formatLarkError: String,
  LarkTransportDisabledError: class extends Error {},
}));

import * as fs from 'node:fs';
import { downloadMessageResource } from '../src/im/lark/client.js';

/** A legacy v1 readable: pipe/on/emit only, deliberately NO async iterator.
 *  pipeline() consumed this shape; the fd-ownership refactor must still do so. */
function pipeOnlyReadable(chunks: string[], options: { error?: Error; prematureEvent?: 'close' | 'aborted' } = {}) {
  const s = new EventEmitter() as EventEmitter & { readable: boolean; pipe: (dest: unknown) => unknown };
  s.readable = true;
  s.pipe = (dest: any) => {
    s.on('data', (d: Buffer) => dest.write(d));
    s.on('end', () => dest.end());
    s.on('error', (e: Error) => dest.destroy(e));
    // Legacy sources start flowing when pipe() attaches their listeners. Do not
    // emit before the consumer subscribes: nextTick/microtask ordering differs
    // between runtimes and would test a stream that ended before it was read.
    process.nextTick(() => {
      for (const c of chunks) s.emit('data', Buffer.from(c));
      if (options.error) s.emit('error', options.error);
      else if (options.prematureEvent) s.emit(options.prematureEvent);
      else s.emit('end');
    });
    return dest;
  };
  return s;
}

let root = '';
function observeDownload(download: Promise<void>) {
  let settled = false;
  const outcome = download.then(
    () => ({ error: undefined as unknown }),
    error => ({ error: error as unknown }),
  ).then(result => { settled = true; return result; });
  return { outcome, settled: () => settled };
}
function outcomeWithin500ms(outcome: Promise<{ error: unknown }>) {
  return Promise.race([
    outcome,
    new Promise<null>(resolve => { const timer = setTimeout(() => resolve(null), 500); timer.unref?.(); }),
  ]);
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.writeHook = undefined;
  root = fs.mkdtempSync(join(tmpdir(), 'botmux-legacy-stream-'));
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('download accepts a pipe-only legacy readable', () => {
  it('drains it onto the pinned descriptor without an async iterator', async () => {
    const dir = join(root, 'attachments', 'cli_test', 'om_legacy');
    fs.mkdirSync(dir, { recursive: true });
    const savePath = join(dir, 'a.bin');
    const legacy = pipeOnlyReadable(['LE', 'GA', 'CY']);
    expect(Symbol.asyncIterator in legacy).toBe(false);
    mocks.request.mockResolvedValueOnce({ getReadableStream: () => legacy });

    await downloadMessageResource(
      'cli_test', 'om_legacy', 'file_k', 'file', savePath, undefined,
      { withinRoot: join(root, 'attachments') },
    );

    expect(fs.readFileSync(savePath, 'utf8')).toBe('LEGACY');
  });

  it('propagates a source error without publishing a partial file', async () => {
    const dir = join(root, 'attachments', 'cli_test', 'om_legacy_error');
    fs.mkdirSync(dir, { recursive: true });
    const savePath = join(dir, 'error.bin');
    const failure = new Error('legacy source failed');
    const legacy = pipeOnlyReadable(['PARTIAL'], { error: failure });
    mocks.request.mockResolvedValueOnce({ getReadableStream: () => legacy });

    await expect(downloadMessageResource(
      'cli_test', 'om_legacy_error', 'file_k', 'file', savePath, undefined,
      { withinRoot: join(root, 'attachments'), allowUserTokenFallback: false },
    )).rejects.toBe(failure);

    expect(fs.existsSync(savePath)).toBe(false);
    expect(fs.readdirSync(dir).filter(name => name.endsWith('.part'))).toEqual([]);
  });

  it('waits for a held partial write before an error can release the descriptor', async () => {
    const dir = join(root, 'attachments', 'cli_test', 'om_partial');
    fs.mkdirSync(dir, { recursive: true });
    const savePath = join(dir, 'partial.bin');
    const unrelated = join(root, 'unrelated.bin');
    const failure = new Error('source failed during a partial write');
    const legacy = pipeOnlyReadable(['PARTIAL'], { error: failure });
    mocks.request.mockResolvedValueOnce({ getReadableStream: () => legacy });

    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    let stagingFd = -1;
    let releaseWrite: (() => void) | undefined;
    let markWriteReady!: () => void;
    const writeReady = new Promise<void>(resolve => { markWriteReady = resolve; });
    mocks.writeHook = (fd, buffer, offset, length, position, callback) => {
      mocks.writeHook = undefined;
      stagingFd = fd;
      (actualFs.write as any)(fd, buffer, offset, Math.min(1, length), position, (error: Error | null, written: number) => {
        releaseWrite = () => callback(error, error ? 0 : written);
        markWriteReady();
      });
      return true;
    };

    const observed = observeDownload(downloadMessageResource(
      'cli_test', 'om_partial', 'file_k', 'file', savePath, undefined,
      { withinRoot: join(root, 'attachments'), allowUserTokenFallback: false },
    ));
    await writeReady;
    await new Promise(resolve => setTimeout(resolve, 25));
    const settledBeforeRelease = observed.settled();
    const opened: number[] = [];
    let result: { error: unknown } | undefined;
    try {
      fs.writeFileSync(unrelated, 'ZZZZZZZZZZ');
      // Before the fix the rejected download has already closed stagingFd, so
      // this loop reuses it for an unrelated file. After the fix it stays open.
      for (let attempt = 0; attempt < (settledBeforeRelease ? 64 : 1); attempt++) {
        const fd = fs.openSync(unrelated, 'r+');
        opened.push(fd);
        if (fd === stagingFd) break;
      }
      releaseWrite!();
      result = await observed.outcome;
    } finally {
      releaseWrite?.();
      for (const fd of opened.reverse()) { try { fs.closeSync(fd); } catch { /* already closed */ } }
    }

    expect(result?.error).toBe(failure);
    expect(settledBeforeRelease).toBe(false);
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('ZZZZZZZZZZ');
    expect(fs.existsSync(savePath)).toBe(false);
  });

  it.each(['close', 'aborted'] as const)('rejects a source %s without end and cleans staging', async prematureEvent => {
    const dir = join(root, 'attachments', 'cli_test', `om_${prematureEvent}`);
    fs.mkdirSync(dir, { recursive: true });
    const savePath = join(dir, 'premature.bin');
    const legacy = pipeOnlyReadable(['PARTIAL'], { prematureEvent });
    mocks.request.mockResolvedValueOnce({ getReadableStream: () => legacy });
    const observed = observeDownload(downloadMessageResource(
      'cli_test', `om_${prematureEvent}`, 'file_k', 'file', savePath, undefined,
      { withinRoot: join(root, 'attachments'), allowUserTokenFallback: false },
    ));

    const result = await outcomeWithin500ms(observed.outcome);
    expect(result).not.toBeNull();
    expect(result?.error).toMatchObject({ code: 'ERR_STREAM_PREMATURE_CLOSE' });
    expect(fs.existsSync(savePath)).toBe(false);
    expect(fs.readdirSync(dir).filter(name => name.endsWith('.part'))).toEqual([]);
  });

  it('settles with AbortError when legacy destroy emits only close', async () => {
    const dir = join(root, 'attachments', 'cli_test', 'om_abort');
    fs.mkdirSync(dir, { recursive: true });
    const savePath = join(dir, 'abort.bin');
    const legacy = new EventEmitter() as EventEmitter & {
      readable: boolean;
      pipe: (dest: unknown) => unknown;
      destroy: () => unknown;
    };
    legacy.readable = true;
    let sink: any;
    let destroyCalls = 0;
    legacy.pipe = (dest: any) => {
      sink = dest;
      legacy.on('data', chunk => dest.write(chunk));
      legacy.on('end', () => dest.end());
      return dest;
    };
    legacy.destroy = () => { destroyCalls++; legacy.emit('close'); return legacy; };
    mocks.request.mockResolvedValueOnce({ getReadableStream: () => legacy });
    const controller = new AbortController();
    const observed = observeDownload(downloadMessageResource(
      'cli_test', 'om_abort', 'file_k', 'file', savePath, undefined,
      { withinRoot: join(root, 'attachments'), allowUserTokenFallback: false, signal: controller.signal },
    ));
    await vi.waitFor(() => expect(sink).toBeDefined());
    controller.abort();

    const result = await outcomeWithin500ms(observed.outcome);
    expect(result).not.toBeNull();
    expect(result?.error).toMatchObject({ name: 'AbortError' });
    expect(destroyCalls).toBeGreaterThan(0);
    expect(fs.existsSync(savePath)).toBe(false);
    expect(fs.readdirSync(dir).filter(name => name.endsWith('.part'))).toEqual([]);
  });

  it('still consumes a modern async-iterable readable', async () => {
    const dir = join(root, 'attachments', 'cli_test', 'om_modern');
    fs.mkdirSync(dir, { recursive: true });
    const savePath = join(dir, 'b.bin');
    mocks.request.mockResolvedValueOnce({
      getReadableStream: () => Readable.from([Buffer.from('MODERN')]),
    });

    await downloadMessageResource(
      'cli_test', 'om_modern', 'file_k', 'file', savePath, undefined,
      { withinRoot: join(root, 'attachments') },
    );

    expect(fs.readFileSync(savePath, 'utf8')).toBe('MODERN');
  });
});
