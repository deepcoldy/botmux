import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  makeRiffStdinReader,
  prepareRiffHostRequest,
  RiffSendPreflightError,
} from '../src/cli/riff-host-tools.js';
import { parseRiffHostRequest } from '../src/services/riff-host-tools.js';

function upload(name: string, text: string) {
  return { name, dataBase64: Buffer.from(text).toString('base64') };
}

describe('riff client send preflight', () => {
  it('rejects extra attachment paths before uploading or rewriting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-riff-preflight-'));
    try {
      const a = join(dir, 'a.sql');
      const b = join(dir, 'b.sql');
      writeFileSync(a, 'a');
      writeFileSync(b, 'b');
      await expect(prepareRiffHostRequest(
        ['send', '--files', a, b, '--no-mention'],
        async () => 'BODY',
      )).rejects.toBeInstanceOf(RiffSendPreflightError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts a single attachment and keeps stdin body', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-riff-preflight-'));
    try {
      const a = join(dir, 'a.sql');
      writeFileSync(a, 'a');
      const request = await prepareRiffHostRequest(
        ['send', '--files', a, '--no-mention'],
        async () => 'BODY',
      );
      expect(request.files).toHaveLength(1);
      expect(request.argv).toContain('riff-upload:0');
      expect(request.stdin).toBe('BODY');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads the underlying stdin at most once when the preflight cached it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-riff-preflight-'));
    try {
      const a = join(dir, 'a.sql');
      writeFileSync(a, 'a');
      const underlying = vi.fn(async () => 'LATE');
      const reader = makeRiffStdinReader('BODY', underlying);
      let readerCalls = 0;
      const countingReader = async () => {
        readerCalls++;
        return reader();
      };
      const request = await prepareRiffHostRequest(['send', '--files', a, '--no-mention'], countingReader);
      expect(readerCalls).toBe(1);
      expect(underlying).not.toHaveBeenCalled();
      expect(request.stdin).toBe('BODY');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to reading stdin when no cached body exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-riff-preflight-'));
    try {
      const a = join(dir, 'a.sql');
      writeFileSync(a, 'a');
      const underlying = vi.fn(async () => 'BODY');
      const reader = makeRiffStdinReader(undefined, underlying);
      const request = await prepareRiffHostRequest(['send', '--files', a, '--no-mention'], reader);
      expect(underlying).toHaveBeenCalledTimes(1);
      expect(request.stdin).toBe('BODY');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects hand-written placeholders and --content-file -', async () => {
    await expect(prepareRiffHostRequest(
      ['send', '--files', 'riff-upload:0', '--no-mention'],
      async () => 'BODY',
    )).rejects.toBeInstanceOf(RiffSendPreflightError);
    await expect(prepareRiffHostRequest(
      ['send', '--content-file', '-'],
      async () => 'BODY',
    )).rejects.toBeInstanceOf(RiffSendPreflightError);
  });
});

describe('riff client board receipt preflight (PR #4113)', () => {
  it('accepts board history --receipt at the client preflight and the host parser', async () => {
    const argv = ['board', 'history', '5', '已报 owner', '--receipt'];
    const prepared = await prepareRiffHostRequest(argv, async () => {
      throw new Error('board commands do not read stdin');
    });
    expect(prepared.argv).toEqual(argv);
    expect(prepared.files ?? []).toHaveLength(0);
    // 宿主边界用同一份白名单再校验一次
    expect(parseRiffHostRequest(prepared).argv).toEqual(argv);
  });

  it('rejects a board flag missing from the Riff whitelist at client preflight', async () => {
    await expect(prepareRiffHostRequest(
      ['board', 'history', '5', '已报', '--receipt-bogus'],
      async () => '',
    )).rejects.toThrow('riff_host_flag_unsupported:--receipt-bogus');
  });
});

describe('riff host request placeholder contract', () => {
  it('accepts canonical indexes and rejects malformed or out-of-range ones', () => {
    const valid = parseRiffHostRequest({
      operationId: 'op_12345678',
      argv: ['send', '--files', 'riff-upload:0', '--no-mention'],
      files: [upload('a.sql', 'a')],
    });
    expect(valid.files).toHaveLength(1);

    for (const value of ['riff-upload:99', 'riff-upload:00', 'riff-upload:+1', 'riff-upload:-1', 'riff-upload:1.0', 'riff-upload:0 ', ' riff-upload:0', 'riff-upload:0\n']) {
      expect(() => parseRiffHostRequest({
        operationId: 'op_12345678',
        argv: ['send', '--files', value, '--no-mention'],
        files: [upload('a.sql', 'a')],
      })).toThrow();
    }
  });
});
