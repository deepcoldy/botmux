import { describe, expect, it } from 'vitest';

import {
  LocalCopyError,
  classifyLocalCopyErrno,
  createLocalCopyRollbackError,
  extractErrno,
  isLocalCopyError,
  isLocalCopyRollbackError,
  redactLocalCopyText,
  sanitizeLocalCopyRelativePath,
  sanitizeLocalCopySourceLabel,
  wrapLocalCopyError,
} from '../src/core/skills/local-copy-error.js';
import { normalizeLocalCopyMode } from '../src/services/skill-registry-store.js';

describe('local copy error diagnostics and redaction', () => {
  it('sanitizes source labels down to basename without leaking parent directories', () => {
    expect(sanitizeLocalCopySourceLabel('/Users/alice/private/my-skill')).toBe('my-skill');
    expect(sanitizeLocalCopySourceLabel('/Users/alice/private/my-skill/')).toBe('my-skill');
    expect(sanitizeLocalCopySourceLabel('C:\\Users\\alice\\skills\\deploy\\')).toBe('deploy');
    expect(sanitizeLocalCopySourceLabel('deploy')).toBe('deploy');
    expect(sanitizeLocalCopySourceLabel('/')).toBeUndefined();
    expect(sanitizeLocalCopySourceLabel('   ')).toBeUndefined();
    expect(sanitizeLocalCopySourceLabel(undefined)).toBeUndefined();
  });

  it('sanitizes relative paths and rejects escaping or unrooted absolute paths', () => {
    expect(sanitizeLocalCopyRelativePath('/tmp/root', '/tmp/root')).toBe('.');
    expect(sanitizeLocalCopyRelativePath('/tmp/root', '/tmp/root/references/guide.md')).toBe('references/guide.md');
    expect(sanitizeLocalCopyRelativePath('/tmp/root', '/tmp/other/secret.txt')).toBeUndefined();
    expect(sanitizeLocalCopyRelativePath(undefined, './nested\\file.txt')).toBe('nested/file.txt');
    expect(sanitizeLocalCopyRelativePath(undefined, '../escape.txt')).toBeUndefined();
    expect(sanitizeLocalCopyRelativePath(undefined, '/etc/passwd')).toBeUndefined();
    expect(sanitizeLocalCopyRelativePath(undefined, 'C:\\secret\\file.txt')).toBeUndefined();
  });

  it('redacts known roots and quoted or bare POSIX/Windows absolute paths', () => {
    const raw = "EACCES: permission denied, copyfile '/Users/alice/my dir/secret.txt' -> '/var/folders/tmp/store/x'";
    const redacted = redactLocalCopyText(raw, ['/Users/alice/my dir', '/var/folders/tmp']);

    expect(redacted).not.toContain('/Users/alice');
    expect(redacted).not.toContain('/var/folders');
    expect(redacted).not.toContain('secret.txt');
    expect(redacted).toContain('<path>');

    const winRaw = 'failed opening "C:\\Users\\Alice\\Desktop\\skill\\SKILL.md" and C:\\temp\\out';
    const winRedacted = redactLocalCopyText(winRaw);
    expect(winRedacted).not.toContain('Alice');
    expect(winRedacted).not.toContain('C:\\');
    expect(winRedacted).toContain('<path>');

    const bareUnix = 'stat failed at /home/bob/project/skill while checking references/guide.md';
    const bareRedacted = redactLocalCopyText(bareUnix);
    expect(bareRedacted).not.toContain('/home/bob');
    expect(bareRedacted).toContain('references/guide.md');
  });

  it('extracts errno from direct and nested cause errors and classifies standard codes', () => {
    const leaf = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    const wrapped = new Error('outer', { cause: leaf });
    expect(extractErrno(leaf)).toBe('EACCES');
    expect(extractErrno(wrapped)).toBe('EACCES');
    expect(extractErrno(new Error('plain'))).toBeUndefined();

    expect(classifyLocalCopyErrno('EACCES')).toBe('local_copy_permission_denied');
    expect(classifyLocalCopyErrno('EPERM')).toBe('local_copy_permission_denied');
    expect(classifyLocalCopyErrno('EROFS')).toBe('local_copy_permission_denied');
    expect(classifyLocalCopyErrno('ENOENT')).toBe('local_copy_not_found');
    expect(classifyLocalCopyErrno('ENOTDIR')).toBe('local_copy_not_found');
    expect(classifyLocalCopyErrno('ENOSPC')).toBe('local_copy_no_space');
    expect(classifyLocalCopyErrno('EDQUOT')).toBe('local_copy_no_space');
    expect(classifyLocalCopyErrno('EMFILE')).toBe('local_copy_too_many_open_files');
    expect(classifyLocalCopyErrno('ENFILE')).toBe('local_copy_too_many_open_files');
    expect(classifyLocalCopyErrno('EIO')).toBe('local_copy_io_error');
  });

  it('wraps known errors and Node fs errors with structured diagnostics and no host paths', () => {
    const fsErr = Object.assign(
      new Error("EACCES: permission denied, open '/Users/alice/secret/skills/locked/nested/a.txt'"),
      { code: 'EACCES' },
    );
    const wrapped = wrapLocalCopyError(fsErr, {
      stage: 'copy',
      sourceLabel: '/Users/alice/secret/skills/locked',
      relativePath: 'nested/a.txt',
      redactRoots: ['/Users/alice/secret/skills/locked'],
    });

    expect(isLocalCopyError(wrapped)).toBe(true);
    expect(isLocalCopyRollbackError(wrapped)).toBe(false);
    expect(wrapped.message.startsWith('local_copy_failed:')).toBe(true);
    expect(wrapped.message).toContain('local_copy_permission_denied');
    expect(wrapped.message).toContain('EACCES');
    expect(wrapped.message).toContain('nested/a.txt');
    expect(wrapped.message).not.toContain('/Users/alice');
    expect(wrapped.toDiagnostic()).toEqual({
      code: 'local_copy_permission_denied',
      stage: 'copy',
      sourceLabel: 'locked',
      relativePath: 'nested/a.txt',
      errno: 'EACCES',
    });

    // Re-wrapping an existing LocalCopyError is idempotent and preserves inner stage/relativePath.
    const rewrapped = wrapLocalCopyError(wrapped, { stage: 'validate', sourceLabel: 'other' });
    expect(rewrapped).toBe(wrapped);
    expect(rewrapped.message).not.toMatch(/local_copy_failed:.*local_copy_failed:/);
  });

  it('fills missing sourceLabel on an inner LocalCopyError without duplicating prefixes', () => {
    const inner = new LocalCopyError({
      code: 'local_skill_symlink_outside_source',
      stage: 'copy',
      relativePath: 'links/escape.txt',
    });
    const outer = wrapLocalCopyError(inner, {
      stage: 'copy',
      sourceLabel: '/Users/alice/skills/demo',
    });

    expect(outer.sourceLabel).toBe('demo');
    expect(outer.relativePath).toBe('links/escape.txt');
    expect(outer.code).toBe('local_skill_symlink_outside_source');
    expect(outer.message).toBe('local_copy_failed:demo:copy:local_skill_symlink_outside_source:links/escape.txt');
  });

  it('redacts absolute paths even when constructing LocalCopyError directly', () => {
    const err = new LocalCopyError({
      code: 'local_copy_commit_failed',
      stage: 'commit',
      sourceLabel: '/private/tmp/work/deploy',
      detail: "rename '/private/tmp/work/deploy' failed",
    });

    expect(err.sourceLabel).toBe('deploy');
    expect(err.detail).not.toContain('/private/tmp');
    expect(err.message).not.toContain('/private/tmp');
  });

  it('creates structured rollback errors with rollbackErrors attached', () => {
    const primary = new Error("rename '/Users/alice/.botmux/skills/store/a' failed");
    const rollbackErr = new Error('rollback rename failed');
    const err = createLocalCopyRollbackError(primary, [rollbackErr], {
      sourceLabel: 'deploy',
      redactRoots: ['/Users/alice/.botmux/skills/store'],
    });

    expect(isLocalCopyError(err)).toBe(true);
    expect(isLocalCopyRollbackError(err)).toBe(true);
    expect(err.stage).toBe('rollback');
    expect(err.code).toBe('local_copy_rollback_failed');
    expect(err.rollbackErrors).toEqual([rollbackErr]);
    expect(err.message).toContain('local_copy_rollback_failed');
    expect(err.message).not.toContain('/Users/alice');
  });

  it('normalizes copied file and directory modes to ensure owner writeability and strip setuid/setgid', () => {
    expect(normalizeLocalCopyMode(0o555, 'directory')).toBe(0o755);
    expect(normalizeLocalCopyMode(0o40555, 'directory')).toBe(0o755);
    expect(normalizeLocalCopyMode(0o400, 'directory')).toBe(0o700);
    expect(normalizeLocalCopyMode(0o42555, 'directory')).toBe(0o755);
    expect(normalizeLocalCopyMode(0o6750, 'directory')).toBe(0o750);

    expect(normalizeLocalCopyMode(0o444, 'file')).toBe(0o644);
    expect(normalizeLocalCopyMode(0o100444, 'file')).toBe(0o644);
    expect(normalizeLocalCopyMode(0o100555, 'file')).toBe(0o755);
    expect(normalizeLocalCopyMode(0o104755, 'file')).toBe(0o755);
    expect(normalizeLocalCopyMode(0o2644, 'file')).toBe(0o644);
    expect(normalizeLocalCopyMode(0o400, 'file')).toBe(0o600);
  });
});
