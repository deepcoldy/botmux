import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashFilePrefix } from '../src/services/file-prefix-hash.js';

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-prefix-hash-'));
  path = join(dir, 'native.jsonl');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('file prefix continuity', () => {
  it('rejects a same-size rewrite even when mtime is unchanged', () => {
    writeFileSync(path, 'old');
    utimesSync(path, 0, 0);
    const before = statSync(path);
    const first = hashFilePrefix(path, 3, before);
    expect(first).not.toBeNull();
    writeFileSync(path, 'new');
    utimesSync(path, 0, 0);
    expect(statSync(path).size).toBe(before.size);
    expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
    expect(hashFilePrefix(path, 3, before)).not.toBe(first);
  });

  it('accepts the exact consumed prefix after an append', () => {
    writeFileSync(path, 'old');
    const before = statSync(path);
    const first = hashFilePrefix(path, 3, before);
    appendFileSync(path, '\nnew');
    expect(hashFilePrefix(path, 3, before)).toBe(first);
  });
});
