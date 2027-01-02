/**
 * cot-subject — 工具调用主题提取（转写层与气泡渲染层共用）。
 *
 * 关键回归：主题必须能从**未截断**的完整 input 上取到——长命令 / 大 content 的
 * Write 不再退化成裸类别标签。
 */
import { describe, it, expect } from 'vitest';

import {
  COT_SUBJECT_MAX_CHARS,
  COT_TOOL_TITLE_SUBJECT_MAX_CHARS,
  boundSubjectForTitle,
  boundSubjectForTransport,
  pathSubjectFromInputObject,
  recoverSubjectFromTruncatedJson,
  subjectFromArgsString,
  subjectFromInputObject,
} from '../src/services/cot-subject.js';

describe('subjectFromInputObject', () => {
  it('picks command first', () => {
    expect(subjectFromInputObject({ command: 'ls -la', description: '列目录' })).toBe('ls -la');
  });
  it('argv array → last element (local_shell_call)', () => {
    expect(subjectFromInputObject({ command: ['bash', '-lc', 'pnpm build'] })).toBe('pnpm build');
  });
  it('cmd / file_path / pattern / query / url in priority order', () => {
    expect(subjectFromInputObject({ cmd: 'free -h' })).toBe('free -h');
    expect(subjectFromInputObject({ file_path: '/a/b.ts', content: 'x'.repeat(50_000) })).toBe('/a/b.ts');
    expect(subjectFromInputObject({ pattern: 'TODO', path: '/src' })).toBe('/src');
    expect(subjectFromInputObject({ query: 'feishu cot' })).toBe('feishu cot');
    expect(subjectFromInputObject({ type: 'open_page', url: 'https://x.y/z' })).toBe('https://x.y/z');
  });
  it('picks Antigravity tool parameters (CommandLine, TargetFile, AbsolutePath, Url, toolAction)', () => {
    expect(subjectFromInputObject({ CommandLine: 'git status', toolAction: 'Checking status' })).toBe('git status');
    expect(subjectFromInputObject({ AbsolutePath: '/workspace/src/app.ts' })).toBe('/workspace/src/app.ts');
    expect(subjectFromInputObject({ TargetFile: '/workspace/src/index.ts', CodeContent: '...' })).toBe('/workspace/src/index.ts');
    expect(subjectFromInputObject({ Url: 'https://example.com' })).toBe('https://example.com');
    expect(subjectFromInputObject({ toolAction: 'Analyzing repository' })).toBe('Analyzing repository');
    expect(subjectFromInputObject({ toolSummary: 'Repo analysis' })).toBe('Repo analysis');
  });
  it('prefers explicit toolSummary over raw CommandLine/file_path while keeping path extraction intact', () => {
    const input = {
      CommandLine: 'export API_KEY=sk-1234567890abcdef && bun test',
      file_path: '/workspace/src/app.ts',
      toolSummary: '运行核心单测',
    };
    expect(subjectFromInputObject(input)).toBe('运行核心单测');
    expect(pathSubjectFromInputObject(input)).toBe('/workspace/src/app.ts');
    expect(subjectFromInputObject({ CommandLine: 'git status', toolSummary: '   ' })).toBe('git status');
  });
  it('picks subagent and swarm parameters (Role, name, title, Prompt, brief, action)', () => {
    expect(subjectFromInputObject({ Role: '财务视觉质检', TypeName: 'research', Prompt: '检查图片' })).toBe('财务视觉质检');
    expect(subjectFromInputObject({ action: 'add', name: 'billing-auditor', brief: '审计计费引擎' })).toBe('billing-auditor');
    expect(subjectFromInputObject({ action: 'title', title: '计费排查' })).toBe('计费排查');
    expect(subjectFromInputObject({ TypeName: 'research', Prompt: '检查图片' })).toBe('检查图片');
    expect(subjectFromInputObject({ action: 'status' })).toBe('status');
  });
  it('keeps pre-existing fallback precedence ahead of Antigravity-only fields', () => {
    expect(subjectFromInputObject({ description: '子任务', name: 'worker', action: 'add' })).toBe('子任务');
    expect(subjectFromInputObject({ prompt: '做点事', Prompt: '大写提示', Role: '角色' })).toBe('做点事');
    expect(subjectFromInputObject({ code: 'return 1;', action: 'status', name: 'worker' })).toBe('return 1;');
  });
  it('description / prompt / code as last resort (preserving higher-priority fields)', () => {
    expect(subjectFromInputObject({ description: '子任务', prompt: '做点事', code: 'return 1;' })).toBe('子任务');
    expect(subjectFromInputObject({ prompt: '做点事', code: 'return 1;' })).toBe('做点事');
    expect(subjectFromInputObject({ code: 'const x = 1;\n  return x;' })).toBe('const x = 1; return x;');
  });
  it('blank / unknown / non-object → empty', () => {
    expect(subjectFromInputObject({ command: '   ' })).toBe('');
    expect(subjectFromInputObject({ taskId: '1' })).toBe('');
    expect(subjectFromInputObject(undefined)).toBe('');
    expect(subjectFromInputObject('str')).toBe('');
    expect(subjectFromInputObject(['a'])).toBe('');
  });
  it('collapses whitespace to one line', () => {
    expect(subjectFromInputObject({ command: 'cat <<EOF\n  a\n\tb\nEOF' })).toBe('cat <<EOF a b EOF');
  });
  it('keeps a 700-char command intact (no 600 truncation at this layer)', () => {
    const cmd = 'echo ' + 'x'.repeat(695);
    expect(subjectFromInputObject({ command: cmd })).toBe(cmd);
  });
});

describe('subjectFromArgsString', () => {
  it('valid JSON → object path', () => {
    expect(subjectFromArgsString('{"command":"git log --oneline"}')).toBe('git log --oneline');
    expect(subjectFromArgsString('{"command":["bash","-lc","ls"],"workdir":"/x"}')).toBe('ls');
  });
  it('truncated JSON → regex recovery of a complete leading field', () => {
    expect(subjectFromArgsString('{"file_path":"/a/b.ts","content":"xxxxxxxx')).toBe('/a/b.ts');
  });
  it('truncated JSON with the value itself cut → empty', () => {
    expect(subjectFromArgsString('{"command":"echo aaaaaaaaaa')).toBe('');
  });
  it('bare script string → collapsed as-is', () => {
    expect(subjectFromArgsString('const a = 1;\nconsole.log(a)')).toBe('const a = 1; console.log(a)');
  });
  it('apply_patch text → first file path', () => {
    const patch = '*** Begin Patch\n*** Update File: src/a/b.ts\n@@\n-x\n+y\n*** End Patch';
    expect(subjectFromArgsString(patch)).toBe('src/a/b.ts');
  });
  it('empty → empty', () => {
    expect(subjectFromArgsString('')).toBe('');
    expect(subjectFromArgsString('   ')).toBe('');
  });
});

describe('recoverSubjectFromTruncatedJson', () => {
  it('skips bad escapes and moves to the next field', () => {
    expect(recoverSubjectFromTruncatedJson('{"command":"a\\q","file_path":"/p"}')).toBe('/p');
  });
  it('undefined when nothing complete', () => {
    expect(recoverSubjectFromTruncatedJson('{"command":"abc')).toBeUndefined();
  });
});

describe('bounds', () => {
  it('title: display truncated at 80, full intact', () => {
    const long = 'a'.repeat(COT_TOOL_TITLE_SUBJECT_MAX_CHARS + 1) + '.ts';
    const r = boundSubjectForTitle(long);
    expect(r.display).toBe('a'.repeat(COT_TOOL_TITLE_SUBJECT_MAX_CHARS) + '…');
    expect(r.full).toBe(long);
  });
  it('title: short subject identical in both', () => {
    expect(boundSubjectForTitle('ls')).toEqual({ display: 'ls', full: 'ls' });
    expect(boundSubjectForTitle('')).toEqual({ display: '', full: '' });
  });
  it('transport: truncated at 1000 with ellipsis and never splits surrogate pairs', () => {
    const s = 'b'.repeat(COT_SUBJECT_MAX_CHARS + 5);
    expect(boundSubjectForTransport(s)).toBe('b'.repeat(COT_SUBJECT_MAX_CHARS) + '…');
    expect(boundSubjectForTransport('short')).toBe('short');
    const emojiBoundary = `${'x'.repeat(COT_SUBJECT_MAX_CHARS - 1)}🚀end`;
    const cut = boundSubjectForTransport(emojiBoundary);
    expect(cut).toBe(`${'x'.repeat(COT_SUBJECT_MAX_CHARS - 1)}…`);
    const beforeEllipsis = cut.charCodeAt(cut.length - 2);
    expect(beforeEllipsis >= 0xD800 && beforeEllipsis <= 0xDBFF).toBe(false);
  });
  it('title: redacts sensitive parameter fragments in display while keeping full intact', () => {
    const raw = 'curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret" https://api.test/v1?token=abc123';
    const r = boundSubjectForTitle(raw);
    expect(r.display).toContain('Bearer [REDACTED]');
    expect(r.display).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(r.display).not.toContain('abc123');
    expect(r.full).toBe(raw);
  });
  it('title: drops raw truncated JSON skeleton fragments in display', () => {
    expect(boundSubjectForTitle('{"command":').display).toBe('');
  });
});
