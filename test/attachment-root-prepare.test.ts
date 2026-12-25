import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    lstatSync: vi.fn((path: string, options?: Parameters<typeof actual.lstatSync>[1]) => {
      if (path === rootPath && !mkdirRan) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return actual.lstatSync(path, options);
    }),
    mkdirSync: vi.fn((path: string, options?: Parameters<typeof actual.mkdirSync>[1]) => {
      // Simulate another process winning the mkdir between lstat and mkdir.
      mkdirRan = true;
      actual.mkdirSync(path, options);
      throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
    }),
  };
});

let rootPath = '';
let mkdirRan = false;

beforeEach(() => {
  mkdirRan = false;
  rootPath = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-attachment-eexist-')));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('prepareRealAttachmentRoot concurrent mkdir', () => {
  // Bun's vi.mock(importOriginal) path wraps the fs module recursively here;
  // the branch is runtime-independent and covered by the Node/Vitest leg.
  const itNode = typeof Bun === 'undefined' ? it : it.skip;
  itNode('rechecks a directory created by another process after EEXIST', async () => {
    const { prepareRealAttachmentRoot } = await import('../src/core/attachment-write.js');
    const attachmentRoot = join(rootPath, 'attachments');
    expect(() => prepareRealAttachmentRoot(attachmentRoot, rootPath)).not.toThrow();
    expect(actualFs.existsSync(attachmentRoot)).toBe(true);
  });
});
