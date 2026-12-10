import { describe, it, expect } from 'vitest';
import { cliIdFromCommArgv } from '../src/core/zellij-adopt-discovery.js';

describe('cliIdFromCommArgv', () => {
  it('detects a renamed-binary CLI by comm', () => {
    expect(cliIdFromCommArgv('codex', ['/usr/local/bin/codex'])).toBe('codex');
    expect(cliIdFromCommArgv('claude', ['claude'])).toBe('claude-code');
    expect(cliIdFromCommArgv('cursor-agent', ['cursor-agent'])).toBe('cursor');
    expect(cliIdFromCommArgv('mimo', ['mimo'])).toBe('mimocode');
    expect(cliIdFromCommArgv('agy-real', ['/home/u/.local/bin/agy-real'])).toBe('antigravity');
    expect(cliIdFromCommArgv('agy-real', ['/home/u/.local/bin/agy-real'], 'codex')).toBeUndefined();
  });

  it('detects a node-wrapped CLI by argv (fnm shim: comm is "node")', () => {
    // The real-world case: `node /run/user/0/fnm_multishells/…/bin/codex`
    expect(cliIdFromCommArgv('node', ['node', '/run/user/0/fnm_multishells/x/bin/codex'])).toBe('codex');
    expect(cliIdFromCommArgv('node', ['node', '/home/u/.local/bin/claude'])).toBe('claude-code');
    expect(cliIdFromCommArgv('node', ['node', '/home/u/.local/bin/cursor-agent'])).toBe('cursor');
    expect(cliIdFromCommArgv('node', ['node', '/home/u/.local/bin/agy-real'])).toBe('antigravity');
    expect(cliIdFromCommArgv('node', ['node', '--max-old-space-size=4096', '/home/u/.local/bin/agy-real'])).toBe('antigravity');
    expect(cliIdFromCommArgv('node', ['node', '/home/u/.local/bin/agy-real'], 'codex')).toBeUndefined();
    // Node 24 reports the main thread as MainThread while argv[0] is node.
    expect(cliIdFromCommArgv('MainThread', ['node', '/path/to/agy-real'])).toBe('antigravity');
    expect(cliIdFromCommArgv('MainThread', ['/usr/local/bin/node', '/path/to/agy-real'])).toBe('antigravity');
    expect(cliIdFromCommArgv('MainThread', ['node', '--max-old-space-size=4096', '/path/to/agy-real'])).toBe('antigravity');
    // Node 24 shebang `#!/usr/bin/env -S node --no-warnings` keeps the node
    // flag arity even though comm is the thread name MainThread.
    expect(cliIdFromCommArgv('MainThread', ['node', '--no-warnings', '/path/to/agy-real'])).toBe('antigravity');
    expect(cliIdFromCommArgv('MainThread', ['/usr/local/bin/node', '--no-warnings', '/path/to/agy-real'])).toBe('antigravity');
    expect(cliIdFromCommArgv('MainThread', ['node-v24.22.2', '/path/to/agy-real'])).toBe('antigravity');
    expect(cliIdFromCommArgv('MainThread', ['node', '/srv/unrelated.js', 'agy-real'])).toBeUndefined();
    // argv[0] 自身就是线程名 MainThread（不是解释器）时维持旧的排除边界；
    // 前导点归一化（.MainThread）也不能绕过该边界。
    expect(cliIdFromCommArgv('MainThread', ['MainThread', '/path/to/agy-real'])).toBeUndefined();
    expect(cliIdFromCommArgv('MainThread', ['/opt/MainThread', '/path/to/agy-real'])).toBeUndefined();
    expect(cliIdFromCommArgv('MainThread', ['.MainThread', '/path/to/agy-real'])).toBeUndefined();
    expect(cliIdFromCommArgv('MainThread', ['/opt/.MainThread', '/path/to/agy-real'])).toBeUndefined();
    // agy-real 仅允许出现在受限可执行槽位，绝不能因无关脚本的普通参数误入 /adopt
    expect(cliIdFromCommArgv('node', ['node', '/srv/unrelated.js', 'agy-real'], 'antigravity')).toBeUndefined();
    expect(cliIdFromCommArgv('node', ['node', '/srv/unrelated.js', '/tmp/agy-real'], 'antigravity')).toBeUndefined();
    expect(cliIdFromCommArgv('node', ['node', '/srv/unrelated.js', 'agy-real'])).toBeUndefined();
    expect(cliIdFromCommArgv('node', ['node', '/srv/unrelated.js', '.agy-real'], 'antigravity')).toBeUndefined();
    // MainThread 下的 Cursor 原生进程携带 agy-real 业务参数时，仍须保持识别为 cursor
    expect(cliIdFromCommArgv('MainThread', ['/opt/cursor-agent', 'agy-real'], 'cursor')).toBe('cursor');
    expect(cliIdFromCommArgv('MainThread', ['/opt/cursor-agent', 'agy-real'])).toBe('cursor');
  });

  it('detects Agent Local by native comm and by constrained MainThread executable argv', () => {
    expect(cliIdFromCommArgv('cursor-agent-local', ['/opt/cursor-agent-local'])).toBe('cursor');
    // Linux TASK_COMM_LEN truncates the 18-byte executable name to 15 bytes.
    expect(cliIdFromCommArgv('cursor-agent-lo', ['/opt/cursor-agent-local'])).toBe('cursor');
    expect(cliIdFromCommArgv('MainThread', ['/opt/cursor-agent-local', '--authless'], 'cursor')).toBe('cursor');
    expect(cliIdFromCommArgv('MainThread', ['/opt/cursor-agent-local'])).toBeUndefined();
    expect(cliIdFromCommArgv('MainThread', ['/opt/cursor-agent-local'], 'codex')).toBeUndefined();
    expect(cliIdFromCommArgv(
      'MainThread',
      ['node', '/srv/unrelated.js', '/opt/cursor-agent-local'],
      'cursor',
    )).toBeUndefined();
    // Zellij collapses ancestor matches after this shared classification. A
    // helper must never survive to replace the main process in that collapse.
    expect(cliIdFromCommArgv(
      'MainThread', ['/opt/cursor-agent-local', '--type=gpu-process'], 'cursor',
    )).toBeUndefined();
    expect(cliIdFromCommArgv(
      'cursor-agent-lo', ['/opt/cursor-agent-local', '--type=renderer'], 'cursor',
    )).toBeUndefined();
  });

  it('only treats generic agent as Cursor when the Cursor bot filters adopt sessions', () => {
    expect(cliIdFromCommArgv('agent', ['agent'])).toBeUndefined();
    expect(cliIdFromCommArgv('agent', ['agent'], 'cursor')).toBe('cursor');
    expect(cliIdFromCommArgv('node', ['node', '/home/u/.local/bin/agent'])).toBeUndefined();
    expect(cliIdFromCommArgv('node', ['node', '/home/u/.local/bin/agent'], 'cursor')).toBe('cursor');
    expect(cliIdFromCommArgv('MainThread', ['/home/u/.local/bin/agent'], 'cursor')).toBe('cursor');
    expect(cliIdFromCommArgv('MainThread', ['/home/u/.local/bin/agent'])).toBeUndefined();
  });

  it('skips flags when scanning argv', () => {
    expect(cliIdFromCommArgv('node', ['node', '--max-old-space-size=4096', '/x/bin/codex'])).toBe('codex');
  });

  it('returns undefined for a plain shell / unknown process', () => {
    expect(cliIdFromCommArgv('zsh', ['/usr/bin/zsh'])).toBeUndefined();
    expect(cliIdFromCommArgv('node', ['node', '/x/server.js'])).toBeUndefined();
    expect(cliIdFromCommArgv(undefined, [])).toBeUndefined();
  });

  it('honours the cliId filter', () => {
    // node-wrapped codex, but the bot is claude → no match
    expect(cliIdFromCommArgv('node', ['node', '/x/bin/codex'], 'claude-code')).toBeUndefined();
    expect(cliIdFromCommArgv('node', ['node', '/x/bin/codex'], 'codex')).toBe('codex');
    expect(cliIdFromCommArgv('cursor-agent', ['cursor-agent'], 'codex')).toBeUndefined();
    expect(cliIdFromCommArgv('cursor-agent', ['cursor-agent'], 'cursor')).toBe('cursor');
  });

  it('maps only the exact configured executable basename to Codex', () => {
    const executable = '/opt/Vendor Codex/vendorCodex';
    expect(cliIdFromCommArgv('vendorCodex', [executable], 'codex', executable)).toBe('codex');
    expect(cliIdFromCommArgv('codex', ['/usr/local/bin/codex'], 'codex', executable)).toBeUndefined();
    expect(cliIdFromCommArgv('claude', ['claude'], 'codex', executable)).toBeUndefined();
  });

  it('finds an exact custom runtime behind a generic launcher without matching official Codex', () => {
    const executable = '/opt/vendorCodex';
    expect(cliIdFromCommArgv(
      'node',
      ['node', '--enable-source-maps', executable],
      'codex',
      executable,
    )).toBe('codex');
    expect(cliIdFromCommArgv(
      'node',
      ['node', '/usr/local/bin/codex'],
      'codex',
      executable,
    )).toBeUndefined();
  });

  it('does not scan arbitrary program arguments after the generic launcher script slot', () => {
    const executable = '/opt/vendorCodex';
    expect(cliIdFromCommArgv(
      'node',
      ['node', '/srv/unrelated.js', executable],
      'codex',
      executable,
    )).toBeUndefined();
  });

  it('fails closed when an unknown launcher option makes the script slot ambiguous', () => {
    const executable = '/opt/vendorCodex';
    expect(cliIdFromCommArgv(
      'node',
      ['node', '--require', executable, '/srv/unrelated.js'],
      'codex',
      executable,
    )).toBeUndefined();
  });

  it('defensively refuses a custom executable that collides with official codex', () => {
    expect(cliIdFromCommArgv(
      'codex',
      ['/usr/local/bin/codex'],
      'codex',
      '/opt/vendor/bin/codex',
    )).toBeUndefined();
  });
});
