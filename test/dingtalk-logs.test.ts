import {
  chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ts from 'typescript';
import {
  readDingtalkLogStreams, resolveDingtalkLogFiles, type DingtalkLogTarget,
} from '../src/im/dingtalk/config/logs.js';
import { dingtalkConfigId, dingtalkConfigPath } from '../src/im/dingtalk/config/discovery.js';
import { dingtalkFleetMemberName } from '../src/im/dingtalk/contract/fleet-member.js';
import { dingtalkDesiredStatePath } from '../src/im/dingtalk/config/fleet-desired-state.js';
import { runDingtalkCli, DINGTALK_USAGE } from '../src/cli/dingtalk/command.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';
import { spawnSyncTsEval } from './helpers/ts-runner.js';

describe('shared DingTalk diagnostic log leaves', () => {
  let f: Awaited<ReturnType<typeof dingtalkRuntimeFixture>>;
  let target: DingtalkLogTarget;
  beforeEach(async () => {
    f = await dingtalkRuntimeFixture();
    const logDir = join(f.directory, 'logs');
    mkdirSync(logDir);
    target = { file: f.file, root: f.root, logDir, source: 'gateway' };
  });
  afterEach(() => f.cleanup());

  it('resolves only the fixed gateway/core out and err names', () => {
    const member = dingtalkFleetMemberName(dingtalkConfigId(f.file));
    expect(resolveDingtalkLogFiles(target)).toEqual({
      out: join(target.logDir, `${member}-out.log`), err: join(target.logDir, `${member}-err.log`),
    });
    expect(resolveDingtalkLogFiles({ ...target, source: 'core', lines: 100 })).toEqual({
      out: join(f.botRoot, 'core-out.log'), err: join(f.botRoot, 'core-err.log'),
    });
  });

  it.each(['gateway', 'core'] as const)('reads both %s streams without parsing config or desired state', source => {
    const input = { ...target, source, lines: 2 };
    const files = resolveDingtalkLogFiles(input);
    writeFileSync(files.out, 'discard\nolder-out\nlast-out');
    writeFileSync(files.err, 'last-err');
    writeFileSync(f.file, '{broken-config');
    writeFileSync(dingtalkDesiredStatePath(f.root), '{broken-desired', { mode: 0o600 });
    expect(readDingtalkLogStreams(input)).toEqual({
      out: { status: 'ok', text: 'older-out\nlast-out', truncated: true },
      err: { status: 'ok', text: 'last-err', truncated: false },
    });
    rmSync(f.file);
    symlinkSync(join(f.directory, 'absent-config'), f.file);
    expect(readDingtalkLogStreams(input).out.text).toBe('older-out\nlast-out');
    rmSync(f.file);
    expect(readDingtalkLogStreams(input).err.text).toBe('last-err');
  });

  it('distinguishes a missing stream from an existing empty stream', () => {
    const files = resolveDingtalkLogFiles(target);
    expect(readDingtalkLogStreams({ ...target, lines: 100 })).toEqual({
      out: { status: 'missing', text: '', truncated: false },
      err: { status: 'missing', text: '', truncated: false },
    });
    writeFileSync(files.out, '');
    expect(readDingtalkLogStreams({ ...target, lines: 100 })).toEqual({
      out: { status: 'ok', text: '', truncated: false },
      err: { status: 'missing', text: '', truncated: false },
    });
  });

  it.each(['symlink', 'dangling', 'directory', 'fifo'])('refuses a %s stream without reading its contents or hiding its sibling', kind => {
    const files = resolveDingtalkLogFiles(target);
    writeFileSync(files.out, 'safe-sibling');
    const outside = join(f.directory, 'not-a-log');
    if (kind === 'directory') mkdirSync(files.err);
    else if (kind === 'fifo') {
      if (process.platform === 'win32') return;
      // Use the repository child runner, with inherited HOME/tmux fences.
      const made = spawnSyncTsEval(`import { execFileSync } from 'node:child_process';
        execFileSync('mkfifo', [${JSON.stringify(files.err)}]);`, { timeout: 5000 });
      expect(made.status).toBe(0);
    } else {
      if (kind === 'symlink') writeFileSync(outside, 'private-non-log-content');
      symlinkSync(outside, files.err);
    }
    expect(readDingtalkLogStreams({ ...target, lines: 100 })).toEqual({
      out: { status: 'ok', text: 'safe-sibling', truncated: false },
      err: { status: 'unreadable', text: '', truncated: false },
    });
  });

  it.each(['é', '中', '😀'])('bounds a large %s tail without splitting UTF-8 at the leading edge', character => {
    const files = resolveDingtalkLogFiles(target);
    const suffix = 'Z'.repeat(Buffer.byteLength(character) - 1);
    writeFileSync(files.out, `old\n${character.repeat(200000)}${suffix}`);
    const stream = readDingtalkLogStreams({ ...target, lines: 2000 }).out;
    const count = Math.floor((256 * 1024 - suffix.length) / Buffer.byteLength(character));
    expect(stream).toEqual({ status: 'ok', text: `${character.repeat(count)}${suffix}`, truncated: true });
    expect(Buffer.byteLength(stream.text)).toBeLessThanOrEqual(256 * 1024);
    expect(stream.text).not.toContain('\ufffd');
  });

  it('does not introduce replacement characters when an append ends with an incomplete UTF-8 sequence', () => {
    const files = resolveDingtalkLogFiles(target);
    writeFileSync(files.out, Buffer.from('complete中😀').subarray(0, -1));
    expect(readDingtalkLogStreams({ ...target, lines: 100 }).out).toEqual({
      status: 'ok', text: 'complete中', truncated: true,
    });
  });

  it('enforces the line bound and preserves v2 trailing-newline selection semantics', () => {
    const files = resolveDingtalkLogFiles(target);
    const lines = Array.from({ length: 3000 }, (_, i) => `line-${i}`);
    writeFileSync(files.out, lines.join('\n'));
    expect(readDingtalkLogStreams({ ...target, lines: 2000 }).out).toEqual({
      status: 'ok', text: lines.slice(-2000).join('\n'), truncated: true,
    });
    writeFileSync(files.out, 'first\nsecond\n');
    expect(readDingtalkLogStreams({ ...target, lines: 2 }).out).toEqual({
      status: 'ok', text: 'second\n', truncated: true,
    });
    expect(readDingtalkLogStreams({ ...target, lines: 3 }).out.truncated).toBe(false);
  });

  it('rejects invalid line counts and sources instead of accepting unbounded or arbitrary selectors', () => {
    for (const lines of [0, -1, 2001, 1.5, NaN, Infinity, '2']) {
      expect(() => readDingtalkLogStreams({ ...target, lines: lines as number })).toThrow('dingtalk_log_lines_invalid');
    }
    for (const source of ['../core', '', 'stdout', null]) {
      expect(() => readDingtalkLogStreams({ ...target, source: source as 'gateway', lines: 1 }))
        .toThrow('dingtalk_log_target_invalid');
    }
  });

  it('rejects nonregistered paths and nonexistent connection directories', () => {
    for (const file of [
      join(f.directory, 'config.json'), join(f.root, 'config.json'),
      join(f.botRoot, 'other.json'), dingtalkConfigPath('unregistered-client', f.root),
    ]) {
      expect(() => resolveDingtalkLogFiles({ ...target, file })).toThrow('dingtalk_log_target_invalid');
    }
    const wrongFolder = join(f.root, 'connections', 'arbitrary');
    mkdirSync(wrongFolder, { mode: 0o700 });
    expect(() => resolveDingtalkLogFiles({ ...target, file: join(wrongFolder, 'config.json') }))
      .toThrow('dingtalk_log_target_invalid');
  });

  it.each(['root', 'connections', 'connection'])('rejects a %s private-tree symlink before canonicalization', kind => {
    const path = kind === 'root' ? f.root : kind === 'connections' ? dirname(f.botRoot) : f.botRoot;
    const elsewhere = join(f.directory, 'elsewhere');
    renameSync(path, elsewhere);
    symlinkSync(elsewhere, path);
    for (const source of ['gateway', 'core'] as const) {
      expect(() => readDingtalkLogStreams({ ...target, source, lines: 100 })).toThrow('dingtalk_log_target_invalid');
    }
  });

  it.each(['gateway', 'core'] as const)('cannot redirect %s diagnostics to another registered connection through an internal link', source => {
    const otherFile = dingtalkConfigPath('another-client', f.root);
    mkdirSync(dirname(otherFile), { mode: 0o700 });
    const otherLogs = resolveDingtalkLogFiles({ ...target, file: otherFile, source });
    writeFileSync(otherLogs.out, 'another-connections-private-log');
    renameSync(f.botRoot, join(f.directory, 'original-connection'));
    symlinkSync(dirname(otherFile), f.botRoot);
    expect(() => readDingtalkLogStreams({ ...target, source, lines: 100 })).toThrow('dingtalk_log_target_invalid');
  });

  it.each(['root', 'connections', 'connection'])('rejects nonprivate %s permissions', kind => {
    chmodSync(kind === 'root' ? f.root : kind === 'connections' ? dirname(f.botRoot) : f.botRoot, 0o755);
    expect(() => readDingtalkLogStreams({ ...target, source: 'core', lines: 1 })).toThrow('dingtalk_log_target_invalid');
  });

  it.each([true, false])('preserves canonical host aliases without changing gateway labels (%s)', useAliasFile => {
    const alias = join(f.directory, 'home-alias');
    symlinkSync(f.directory, alias);
    const aliased = {
      ...target,
      file: useAliasFile ? join(alias, relative(f.directory, f.file)) : f.file,
      root: useAliasFile ? f.root : join(alias, relative(f.directory, f.root)),
    };
    expect(resolveDingtalkLogFiles(aliased)).toEqual(resolveDingtalkLogFiles(target));
    writeFileSync(join(f.botRoot, 'core-out.log'), 'aliased-core');
    expect(readDingtalkLogStreams({ ...aliased, source: 'core', lines: 1 }).out.text).toBe('aliased-core');
  });

  it.each(['gateway', 'core'] as const)('keeps CLI %s headers, stream selection, and success/error exits', async source => {
    const files = resolveDingtalkLogFiles({ ...target, source });
    const args = ['logs', '--config', f.file, '--lines', '1', ...(source === 'core' ? ['--core'] : [])];
    const output: string[] = [];
    const options = { root: f.root, logDir: target.logDir, sandbox: { inSandbox: false, hostProcessesHidden: false },
      print: (line: string) => output.push(line) };
    expect(await runDingtalkCli(args, options)).toBe(0);
    expect(output).not.toContain(DINGTALK_USAGE);
    expect(output).toHaveLength(1);
    writeFileSync(files.out, 'old\nchosen-out');
    writeFileSync(files.err, 'chosen-err');
    output.length = 0;
    expect(await runDingtalkCli(args, options)).toBe(0);
    expect(output).toEqual([`--- ${files.out} ---\nchosen-out`, `--- ${files.err} ---\nchosen-err`]);
    rmSync(files.err); symlinkSync(join(f.directory, 'missing'), files.err);
    output.length = 0;
    expect(await runDingtalkCli(args, options)).toBe(1);
    expect(output).toHaveLength(2);
    expect(output[0]).toBe(`--- ${files.out} ---\nchosen-out`);
    expect(output).not.toContain(DINGTALK_USAGE);
  });
});

// 源码结构护栏(K1)：共享日志叶模块的依赖闭包不能通过 CLI 引入 gateway/core/dashboard。
it('keeps shared log imports inside the approved leaf boundary', () => {
  const source = ts.createSourceFile('logs.ts',
    readFileSync(new URL('../src/im/dingtalk/config/logs.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const runtimeAllowed = new Set(['node:fs', 'node:path', './discovery.js', '../contract/fleet-member.js']);
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      expect(runtimeAllowed.has(node.moduleSpecifier.text)
        || (node.importClause?.isTypeOnly === true && node.moduleSpecifier.text === '../contract/dashboard-dto.js')).toBe(true);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      expect(node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]!)
        && runtimeAllowed.has((node.arguments[0] as ts.StringLiteral).text)).toBe(true);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
});
