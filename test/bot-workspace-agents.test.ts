import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_WORKSPACE_AGENTS_BYTES, readWorkspaceAgents, saveWorkspaceAgents } from '../src/services/bot-workspace-agents.js';
import { workspaceAgentsSaveContent } from '../src/services/workspace-agents-format.js';
import * as atomic from '../src/utils/atomic-write.js';

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function workspace() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-agents-')));
  roots.push(path);
  const file = join(path, 'AGENTS.md');
  return { path, file, config: { defaultWorkingDir: path } };
}

describe('bot workspace AGENTS.md', () => {
  it('reads the saved default or oncall workspace and refuses ambiguous/unconfigured roots', () => {
    const { path, file, config } = workspace();
    writeFileSync(file, '# rules\n');
    expect(readWorkspaceAgents(config)).toMatchObject({ path: file, exists: true, content: '# rules\n' });
    expect(readWorkspaceAgents({ defaultOncall: { enabled: true, workingDir: path, since: 0 } }).content).toBe('# rules\n');
    expect(readWorkspaceAgents({ workingDir: path }).path).toBe(file);
    expect(() => readWorkspaceAgents({})).toThrow('workspace_unconfigured');
    expect(() => readWorkspaceAgents({ workingDirs: [path, path + '-other'] })).toThrow('workspace_ambiguous');
    expect(() => readWorkspaceAgents({ defaultWorkingDir: path + '-missing' })).toThrow('workspace_unavailable');
    expect(existsSync(path + '-missing')).toBe(false);
  });

  it('creates only uppercase AGENTS.md, writes UTF-8 and keeps existing modes and CRLF/BOM', () => {
    const { file, config, path } = workspace();
    writeFileSync(join(path, 'Agent.md'), 'unchanged');
    const absent = readWorkspaceAgents(config);
    expect(absent.exists).toBe(false);
    const saved = saveWorkspaceAgents(() => config, { ...absent, content: '# 中文\n' });
    expect(saved.exists).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('# 中文\n');
    expect(readFileSync(join(path, 'Agent.md'), 'utf8')).toBe('unchanged');
    writeFileSync(file, '\ufeffone\r\ntwo\r\n');
    chmodSync(file, 0o640);
    const original = readWorkspaceAgents(config);
    saveWorkspaceAgents(() => config, { ...original, content: 'one\nchanged\n' });
    expect(readFileSync(file, 'utf8')).toBe('\ufeffone\r\nchanged\r\n');
    expect(statSync(file).mode & 0o777).toBe(0o640);
  });

  it('rejects external edits, concurrent stale creation and directory reconfiguration without overwriting either root', () => {
    const first = workspace(), second = workspace();
    const missing = readWorkspaceAgents(first.config);
    saveWorkspaceAgents(() => first.config, { ...missing, content: 'first editor' });
    expect(() => saveWorkspaceAgents(() => first.config, { ...missing, content: 'second editor' })).toThrow('agents_changed');
    const original = readWorkspaceAgents(first.config);
    writeFileSync(first.file, 'external change');
    expect(() => saveWorkspaceAgents(() => first.config, { ...original, content: 'stale edit' })).toThrow('agents_changed');
    expect(readFileSync(first.file, 'utf8')).toBe('external change');
    expect(() => saveWorkspaceAgents(() => second.config, { ...original, content: 'wrong directory' })).toThrow('workspace_changed');
    expect(existsSync(second.file)).toBe(false);
    const getConfig = vi.fn().mockReturnValueOnce(first.config).mockReturnValue(second.config);
    expect(() => saveWorkspaceAgents(getConfig, { ...readWorkspaceAgents(first.config), content: 'changed during save' })).toThrow('workspace_changed');
    expect(readFileSync(first.file, 'utf8')).toBe('external change');
  });

  it('rejects a directory replaced at the same path while permitting a configured directory symlink', () => {
    const { path, file, config } = workspace();
    const before = readWorkspaceAgents(config);
    const moved = path + '-moved';
    roots.push(moved);
    renameSync(path, moved);
    mkdirSync(path);
    expect(() => saveWorkspaceAgents(() => config, { ...before, content: 'stale' })).toThrow('workspace_changed');
    expect(existsSync(file)).toBe(false);
    const alias = join(path, 'alias');
    symlinkSync(moved, alias, 'dir');
    const aliased = { defaultWorkingDir: alias };
    saveWorkspaceAgents(() => aliased, { ...readWorkspaceAgents(aliased), content: 'safe target' });
    expect(readFileSync(join(moved, 'AGENTS.md'), 'utf8')).toBe('safe target');
  });

  it('refuses symlink, dangling link, directory, hard link, oversized and non-UTF8 targets', () => {
    const { path, file, config } = workspace();
    const target = join(path, 'outside');
    writeFileSync(target, 'do not touch');
    for (const linkTarget of [target, target + '-missing']) {
      symlinkSync(linkTarget, file);
      expect(() => readWorkspaceAgents(config)).toThrow('agents_unreadable');
      rmSync(file);
    }
    mkdirSync(file);
    expect(() => readWorkspaceAgents(config)).toThrow('agents_unsafe');
    rmSync(file, { recursive: true });
    linkSync(target, file);
    expect(() => readWorkspaceAgents(config)).toThrow('agents_unsafe');
    rmSync(file);
    writeFileSync(file, Buffer.alloc(MAX_WORKSPACE_AGENTS_BYTES + 1));
    expect(() => readWorkspaceAgents(config)).toThrow('agents_too_large');
    writeFileSync(file, Buffer.from([0xff, 0xfe]));
    expect(() => readWorkspaceAgents(config)).toThrow('agents_not_utf8');
    rmSync(file);
    const missing = readWorkspaceAgents(config);
    expect(() => saveWorkspaceAgents(() => config, { ...missing, content: '中'.repeat(MAX_WORKSPACE_AGENTS_BYTES) })).toThrow('agents_too_large');
    symlinkSync(target, file);
    expect(() => saveWorkspaceAgents(() => config, { ...missing, content: 'overwrite' })).toThrow('agents_unreadable');
    expect(readFileSync(target, 'utf8')).toBe('do not touch');
  });

  it('keeps the previous file after a failed write and lets a lost success response retry without rewriting', () => {
    const { file, config } = workspace();
    writeFileSync(file, 'before');
    const before = readWorkspaceAgents(config);
    const method = process.platform === 'linux' ? 'atomicWriteFileAtSync' : 'atomicWriteFileSync';
    const write = vi.spyOn(atomic, method).mockImplementationOnce(() => { throw new Error('disk_full'); });
    expect(() => saveWorkspaceAgents(() => config, { ...before, content: 'after' })).toThrow('disk_full');
    expect(readFileSync(file, 'utf8')).toBe('before');
    const result = saveWorkspaceAgents(() => config, { ...before, content: 'after' });
    const calls = write.mock.calls.length;
    expect(saveWorkspaceAgents(() => config, { ...before, content: 'after' })).toEqual(result);
    expect(write.mock.calls).toHaveLength(calls);
  });

  it('checks the final encoded size after preserving CRLF and does not replace the original on overflow', () => {
    const { file, config } = workspace();
    writeFileSync(file, '\ufefforiginal\r\n');
    const before = readWorkspaceAgents(config);
    expect(() => saveWorkspaceAgents(() => config, { ...before, content: '\n'.repeat(MAX_WORKSPACE_AGENTS_BYTES / 2) })).toThrow('agents_too_large');
    expect(readFileSync(file, 'utf8')).toBe('\ufefforiginal\r\n');
  });

  it('R2: preserves a second leading U+FEFF as content while restoring the encoding BOM', () => {
    // A double-BOM file is the shape the earlier strip + startsWith-guess
    // contract collapsed. The editor strips exactly the encoding BOM; the
    // remaining leading U+FEFF is draft content and must survive the save.
    const { file, config } = workspace();
    writeFileSync(file, '\ufeff\ufeff# rules\n');
    const snap = readWorkspaceAgents(config);
    const draft = snap.content.replace(/^\ufeff/, '').replace(/\r\n/g, '\n') + 'X';
    expect(draft.charCodeAt(0)).toBe(0xfeff);
    const saved = saveWorkspaceAgents(() => config, { ...snap, content: draft });
    expect(readFileSync(file, 'utf8')).toBe('\ufeff\ufeff# rules\nX');
    expect(saved.content).toBe('\ufeff\ufeff# rules\nX');
  });

  it('R2: keeps a U+FEFF typed at the draft start as content on a single-BOM file', () => {
    const { file, config } = workspace();
    writeFileSync(file, '\ufeff# rules\n');
    const snap = readWorkspaceAgents(config);
    const draft = '\ufeff' + snap.content.replace(/^\ufeff/, '');
    saveWorkspaceAgents(() => config, { ...snap, content: draft });
    expect(readFileSync(file, 'utf8')).toBe('\ufeff\ufeff# rules\n');
  });

  it('R2: lost-response retry keeps BOM-content bytes and does not rewrite the inode', () => {
    const { file, config } = workspace();
    writeFileSync(file, '\ufeff\ufeff# rules\n');
    const snap = readWorkspaceAgents(config);
    const draft = snap.content.replace(/^\ufeff/, '').replace(/\r\n/g, '\n') + 'X';
    const edit = { ...snap, content: draft };
    const first = saveWorkspaceAgents(() => config, edit);
    const inodeAfterFirst = statSync(file).ino;
    const retry = saveWorkspaceAgents(() => config, edit);
    expect(retry.content).toBe(first.content);
    expect(statSync(file).ino).toBe(inodeAfterFirst);
    expect(readFileSync(file, 'utf8')).toBe('\ufeff\ufeff# rules\nX');
  });

  it('R2: combines a leading content U+FEFF with the original CRLF convention', () => {
    const { file, config } = workspace();
    writeFileSync(file, '\ufeff# rules\r\n- a\r\n');
    const snap = readWorkspaceAgents(config);
    const draft = '\ufeff# rules\n- a\n';
    saveWorkspaceAgents(() => config, { ...snap, content: draft });
    expect(readFileSync(file)).toEqual(Buffer.from('\ufeff\ufeff# rules\r\n- a\r\n', 'utf8'));
  });

  it('R3: lost-response retry stays idempotent when a no-BOM file migrates to a BOM-leading draft', () => {
    // The client binds the retry target to the OLD snapshot format via
    // expectedContent; re-deriving from the current (already migrated) file
    // would double-restore the BOM and falsely report agents_changed.
    const { file, config } = workspace();
    writeFileSync(file, '# rules\n');
    const snap = readWorkspaceAgents(config);
    const draft = '\ufeff# changed\n'; // operator-typed leading U+FEFF is draft content
    const expectedContent = workspaceAgentsSaveContent(snap.content, draft);
    expect(expectedContent).toBe('\ufeff# changed\n');
    const edit = { ...snap, content: draft, expectedContent };
    const first = saveWorkspaceAgents(() => config, edit);
    expect(first.content).toBe('\ufeff# changed\n');
    const inodeAfterFirst = statSync(file).ino;
    const retry = saveWorkspaceAgents(() => config, edit);
    expect(retry.content).toBe('\ufeff# changed\n');
    expect(statSync(file).ino).toBe(inodeAfterFirst);
    expect(readFileSync(file, 'utf8')).toBe('\ufeff# changed\n');
  });

  it('R3: retry of a create whose draft starts with U+FEFF is idempotent', () => {
    const { file, config } = workspace();
    const snap = readWorkspaceAgents(config); // file does not exist yet
    expect(snap.exists).toBe(false);
    const draft = '\ufeff# new\n';
    const expectedContent = workspaceAgentsSaveContent(snap.content, draft);
    const edit = { ...snap, content: draft, expectedContent };
    const first = saveWorkspaceAgents(() => config, edit);
    expect(first.exists).toBe(true);
    const retry = saveWorkspaceAgents(() => config, edit);
    expect(retry.content).toBe(first.content);
    expect(readFileSync(file, 'utf8')).toBe('\ufeff# new\n');
  });

  it('R3: stale retry still reports agents_changed when another editor changed the file', () => {
    const { file, config } = workspace();
    writeFileSync(file, '# rules\n');
    const snap = readWorkspaceAgents(config);
    const draft = '# changed\n';
    const expectedContent = workspaceAgentsSaveContent(snap.content, draft);
    const edit = { ...snap, content: draft, expectedContent };
    saveWorkspaceAgents(() => config, edit);
    writeFileSync(file, 'human edit after save');
    expect(() => saveWorkspaceAgents(() => config, edit)).toThrow('agents_changed');
    expect(readFileSync(file, 'utf8')).toBe('human edit after save');
  });

  it('R4: max-size BOM-migration save retries idempotently without a re-derived size rejection', () => {
    // Draft is exactly MAX UTF-8 bytes: one leading U+FEFF (3 bytes) plus
    // MAX-3 ASCII bytes. The first write stores exactly 256 KiB with a leading
    // BOM; on retry the re-derived target adds another BOM (262147 bytes), so
    // the size guard must not run before the expectedContent idempotency match.
    const { file, config } = workspace();
    writeFileSync(file, '# rules\n'); // existing no-BOM file
    const snap = readWorkspaceAgents(config);
    const draft = '\uFEFF' + 'a'.repeat(MAX_WORKSPACE_AGENTS_BYTES - 3);
    expect(Buffer.byteLength(draft, 'utf8')).toBe(MAX_WORKSPACE_AGENTS_BYTES);
    const expectedContent = workspaceAgentsSaveContent(snap.content, draft);
    expect(Buffer.byteLength(expectedContent, 'utf8')).toBe(MAX_WORKSPACE_AGENTS_BYTES);
    const edit = { ...snap, content: draft, expectedContent };
    const first = saveWorkspaceAgents(() => config, edit);
    expect(Buffer.byteLength(first.content, 'utf8')).toBe(MAX_WORKSPACE_AGENTS_BYTES);
    const inodeAfterFirst = statSync(file).ino;
    const retry = saveWorkspaceAgents(() => config, edit);
    expect(retry.content).toBe(first.content);
    expect(statSync(file).ino).toBe(inodeAfterFirst);
    expect(readFileSync(file).length).toBe(MAX_WORKSPACE_AGENTS_BYTES);
  });

  it('R4: max-size BOM-leading create retries idempotently', () => {
    const { file, config } = workspace();
    const snap = readWorkspaceAgents(config); // file does not exist yet
    const draft = '\uFEFF' + 'a'.repeat(MAX_WORKSPACE_AGENTS_BYTES - 3);
    const expectedContent = workspaceAgentsSaveContent(snap.content, draft);
    const edit = { ...snap, content: draft, expectedContent };
    const first = saveWorkspaceAgents(() => config, edit);
    expect(first.exists).toBe(true);
    const retry = saveWorkspaceAgents(() => config, edit);
    expect(retry.content).toBe(first.content);
    expect(readFileSync(file).length).toBe(MAX_WORKSPACE_AGENTS_BYTES);
  });

  it('does not confirm another editor\'s post-write replacement as the submitted content', async () => {
    vi.useFakeTimers();
    try {
      const { file, config } = workspace();
      writeFileSync(file, 'original');
      const before = readWorkspaceAgents(config);
      const method = process.platform === 'linux' ? 'atomicWriteFileAtSync' : 'atomicWriteFileSync';
      const actual = atomic[method];
      vi.spyOn(atomic, method).mockImplementation((...args: any[]) => {
        (actual as (...values: any[]) => void)(...args);
        writeFileSync(file, 'external replacement');
      });
      setTimeout(() => {
        expect(() => saveWorkspaceAgents(() => config, { ...before, content: 'submitted' })).toThrow('agents_changed');
      }, 100);
      await vi.advanceTimersByTimeAsync(100);
      expect(readFileSync(file, 'utf8')).toBe('external replacement');
    } finally { vi.useRealTimers(); }
  });
});
