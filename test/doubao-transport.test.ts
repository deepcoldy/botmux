import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doubaoTransport, verifyDoubaoTransport } from '../src/services/doubao-transport.js';

const dirs: string[] = [];
function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-doubao-transport-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('doubaoTransport', () => {
  it('is terminal by default and accepts only the two explicit modes', () => {
    expect(doubaoTransport(undefined)).toBe('terminal');
    expect(doubaoTransport({})).toBe('terminal');
    expect(doubaoTransport({ DOUBAO_BOTMUX_TRANSPORT: 'terminal' })).toBe('terminal');
    expect(doubaoTransport({ DOUBAO_BOTMUX_TRANSPORT: 'acp' })).toBe('acp');
    expect(() => doubaoTransport({ DOUBAO_BOTMUX_TRANSPORT: 'auto' })).toThrow(/DOUBAO_BOTMUX_TRANSPORT/);
    expect(() => doubaoTransport({ DOUBAO_BOTMUX_TRANSPORT: '' })).toThrow(/DOUBAO_BOTMUX_TRANSPORT/);
  });

  it('persists the selected transport across a cold worker restart', () => {
    const dir = dataDir();
    verifyDoubaoTransport({ dataDir: dir, sessionId: 'topic/a', transport: 'acp', reattach: false });
    expect(() => verifyDoubaoTransport({ dataDir: dir, sessionId: 'topic/a', transport: 'acp', reattach: true })).not.toThrow();
    expect(() => verifyDoubaoTransport({ dataDir: dir, sessionId: 'topic/a', transport: 'terminal', reattach: true })).toThrow(/transport differs/);
  });

  it('treats an unmarked surviving or native session as legacy terminal', () => {
    const dir = dataDir();
    expect(() => verifyDoubaoTransport({ dataDir: dir, sessionId: 'legacy', transport: 'acp', reattach: true })).toThrow(/transport differs/);
    expect(() => verifyDoubaoTransport({ dataDir: dir, sessionId: 'legacy', transport: 'terminal', reattach: true })).not.toThrow();
    expect(() => verifyDoubaoTransport({
      dataDir: dir, sessionId: 'native', transport: 'acp', reattach: false, nativeSessionId: '38450922917357570',
    })).toThrow(/transport differs/);
  });

  it('does not let one topic selection leak into another topic', () => {
    const dir = dataDir();
    verifyDoubaoTransport({ dataDir: dir, sessionId: 'one', transport: 'acp', reattach: false });
    expect(() => verifyDoubaoTransport({ dataDir: dir, sessionId: 'two', transport: 'terminal', reattach: false })).not.toThrow();
  });
});
