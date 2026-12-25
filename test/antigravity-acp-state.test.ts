import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { antigravityAcpStateDir, antigravityAcpStateName, antigravitySessionStateDir, classifyDetachedTokenConvergence, commitDetachedTokenLink, createFirstLinkBounded, createSymlinkOrRecover, prepareAntigravityAcpState, recoverDetachedTokenBackup } from '../src/services/antigravity-acp-state.js';
import { resolveAntigravityCredentialLayoutFromCliDir, selectAntigravityTokenPath } from '../src/services/antigravity-credentials.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'agy-state-')); roots.push(home);
  const shared = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(join(shared, 'conversations'), { recursive: true });
  return { home, shared };
}
function createConversation(path: string) {
  const db = openDatabaseSyncOrThrow(path);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps (text TEXT); INSERT INTO steps VALUES (\'first\')');
  return db;
}

describe('Antigravity topic state', () => {
  it('keeps restart recovery stores separate while preserving shared settings and credentials', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'settings.json'), '{"trustedWorkspaces":["/repo"]}');
    writeFileSync(join(shared, 'antigravity-oauth-token'), 'test-token');
    writeFileSync(join(shared, 'mcp_oauth_tokens.json'), '{"https://mcp.figma.com/mcp":{"token":"v1"}}');
    writeFileSync(join(shared, 'conversation_summaries.db'), 'foreign active tasks');
    const a = prepareAntigravityAcpState({ home, sessionId: 'topic-a' });
    const b = prepareAntigravityAcpState({ home, sessionId: 'topic-b' });
    expect(a).not.toBe(b);
    mkdirSync(join(a, 'conversations')); writeFileSync(join(a, 'conversations', 'foreign.db'), 'active');
    expect(existsSync(join(b, 'conversations', 'foreign.db'))).toBe(false);
    expect(existsSync(join(b, 'conversation_summaries.db'))).toBe(false);
    expect(readFileSync(join(b, 'settings.json'), 'utf8')).toContain('/repo');
    writeFileSync(join(shared, 'antigravity-oauth-token'), 'refreshed-token');
    expect(readFileSync(join(b, 'antigravity-oauth-token'), 'utf8')).toBe('refreshed-token');
    writeFileSync(join(shared, 'mcp_oauth_tokens.json'), '{"https://mcp.figma.com/mcp":{"token":"v2"}}');
    expect(readFileSync(join(b, 'mcp_oauth_tokens.json'), 'utf8')).toContain('"token":"v2"');
    expect(readFileSync(join(shared, 'conversation_summaries.db'), 'utf8')).toBe('foreign active tasks');
  });

  it.each([
    ['legacy', ['antigravity-oauth-token']],
    ['unified', ['antigravity-oauth-token-unified', 'antigravity-oauth-token-unified-session']],
    ['coexistence', [
      'antigravity-oauth-token',
      'antigravity-oauth-token-unified',
      'antigravity-oauth-token-unified-session',
    ]],
  ])('ACP store links %s credential layout', (_label, files) => {
    const { home, shared } = fixture();
    for (const name of files) writeFileSync(join(shared, name), `secret-${name}`);
    const root = prepareAntigravityAcpState({ home, sessionId: `acp-matrix-${files.length}` });
    for (const name of files) {
      const target = join(root, name);
      expect(lstatSync(target).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, 'utf8')).toBe(`secret-${name}`);
    }
  });

  it('ACP store links no credential file when not signed in', () => {
    const { home } = fixture();
    const root = prepareAntigravityAcpState({ home, sessionId: 'acp-signed-out' });
    for (const name of ['antigravity-oauth-token', 'antigravity-oauth-token-unified', 'antigravity-oauth-token-unified-session']) {
      expect(existsSync(join(root, name))).toBe(false);
    }
  });

  it('does not synthesize a unified flag when both tokens are non-empty without a host flag', () => {
    // Regression for the slot mismatch: the host/account policy selects legacy,
    // so the ACP isolated store must not gain a selector that picks unified.
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'legacy@example.test' }));
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true, id_token_email: 'unified@example.test' }));
    const root = prepareAntigravityAcpState({ home, sessionId: 'acp-dual-no-flag' });
    expect(existsSync(join(root, 'antigravity-oauth-token-unified-session'))).toBe(false);
    const isolatedLayout = resolveAntigravityCredentialLayoutFromCliDir(root);
    expect(selectAntigravityTokenPath(isolatedLayout)).toBe(isolatedLayout.legacyTokenPath);
  });

  it('migrates a stale synthesized unified flag away after the host flips to legacy', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true }));
    const root = prepareAntigravityAcpState({ home, sessionId: 'acp-migrate' });
    const flag = join(root, 'antigravity-oauth-token-unified-session');
    expect(existsSync(flag)).toBe(true);
    writeFileSync(join(shared, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'l@example.test' }));
    prepareAntigravityAcpState({ home, sessionId: 'acp-migrate' });
    expect(existsSync(flag)).toBe(false);
    const layout = resolveAntigravityCredentialLayoutFromCliDir(root);
    expect(selectAntigravityTokenPath(layout)).toBe(layout.legacyTokenPath);
  });

  it('preserves a non-empty regular unified marker it did not create during migration', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true }));
    writeFileSync(join(shared, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'l@example.test' }));
    const root = prepareAntigravityAcpState({ home, sessionId: 'acp-foreign-flag' });
    const flag = join(root, 'antigravity-oauth-token-unified-session');
    writeFileSync(flag, 'real-session-marker');
    prepareAntigravityAcpState({ home, sessionId: 'acp-foreign-flag' });
    expect(readFileSync(flag, 'utf8')).toBe('real-session-marker');
  });

  it('preserves a foreign absolute symlink during legacy migration', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'l@e' }));
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true }));
    const root = prepareAntigravityAcpState({ home, sessionId: 'acp-foreign-link' });
    const flag = join(root, 'antigravity-oauth-token-unified-session');
    const native = join(home, 'native-state');
    writeFileSync(native, 'native-state');
    rmSync(flag, { force: true });
    symlinkSync(native, flag);
    prepareAntigravityAcpState({ home, sessionId: 'acp-foreign-link' });
    expect(lstatSync(flag).isSymbolicLink()).toBe(true);
    expect(readlinkSync(flag)).toBe(native);
  });

  it('repairs a dangling Botmux mirror into a concrete marker while host stays unified', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true }));
    writeFileSync(join(shared, 'antigravity-oauth-token-unified-session'), '');
    const root = prepareAntigravityAcpState({ home, sessionId: 'acp-repair' });
    const flag = join(root, 'antigravity-oauth-token-unified-session');
    expect(lstatSync(flag).isSymbolicLink()).toBe(true);
    rmSync(join(shared, 'antigravity-oauth-token-unified-session'));
    prepareAntigravityAcpState({ home, sessionId: 'acp-repair' });
    expect(existsSync(flag)).toBe(true);
    expect(lstatSync(flag).isSymbolicLink()).toBe(false);
    expect(readFileSync(flag, 'utf8')).toBe('');
  });

  it('imports only the exact conversation, including committed WAL data, and preserves subsequent isolated progress', () => {
    const { home, shared } = fixture();
    const source = createConversation(join(shared, 'conversations', 'native-a.db'));
    try {
      source.exec("INSERT INTO steps VALUES ('committed in WAL')");
      writeFileSync(join(shared, 'conversations', 'native-b.db'), 'unrelated conversation');
      const logs = join(shared, 'brain', 'native-a', '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true }); writeFileSync(join(logs, 'transcript_full.jsonl'), 'history');
      const root = prepareAntigravityAcpState({ home, sessionId: 'topic-a', nativeSessionId: 'native-a' });
      expect(readdirSync(join(root, 'conversations'))).toEqual(['native-a.db']);
      const target = openDatabaseSyncOrThrow(join(root, 'conversations', 'native-a.db'));
      try {
        expect(target.prepare('SELECT text FROM steps').all()).toEqual([{ text: 'first' }, { text: 'committed in WAL' }]);
        target.exec("INSERT INTO steps VALUES ('isolated progress')");
      } finally { target.close(); }
      expect(readFileSync(join(root, 'brain', 'native-a', '.system_generated', 'logs', 'transcript_full.jsonl'), 'utf8')).toBe('history');
      prepareAntigravityAcpState({ home, sessionId: 'topic-a', nativeSessionId: 'native-a' });
      const reopened = openDatabaseSyncOrThrow(join(root, 'conversations', 'native-a.db'), { readOnly: true });
      try { expect(reopened.prepare('SELECT COUNT(*) AS count FROM steps').get()).toEqual({ count: 3 }); }
      finally { reopened.close(); }
      expect(source.prepare('SELECT COUNT(*) AS count FROM steps').get()).toEqual({ count: 2 });
    } finally { source.close(); }
  });

  it('does not create an empty replacement when the exact saved conversation is missing', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'conversations', 'other.db'), 'most recent');
    expect(() => prepareAntigravityAcpState({ home, sessionId: 'topic-a', nativeSessionId: 'missing' })).toThrow(/unavailable/);
    expect(existsSync(join(antigravityAcpStateDir('topic-a', home), 'conversations', 'missing.db'))).toBe(false);
  });

  it('never restores an older global copy after an authoritative isolated database is lost', () => {
    const { home, shared } = fixture();
    const db = createConversation(join(shared, 'conversations', 'native-a.db')); db.close();
    const root = prepareAntigravityAcpState({ home, sessionId: 'topic-a', nativeSessionId: 'native-a' });
    const path = join(root, 'conversations', 'native-a.db');
    const isolated = openDatabaseSyncOrThrow(path);
    isolated.exec("INSERT INTO steps VALUES ('isolated progress')"); isolated.close();
    rmSync(path);
    expect(() => prepareAntigravityAcpState({ home, sessionId: 'topic-a', nativeSessionId: 'native-a' })).toThrow(/stale global history/);
    expect(existsSync(path)).toBe(false);
    expect(antigravitySessionStateDir('topic-a', home)).toBe(root);
  });

  it('cleans a failed import and can retry without overwriting or deleting the source', () => {
    const { home, shared } = fixture();
    const path = join(shared, 'conversations', 'native-a.db');
    writeFileSync(path, 'broken snapshot');
    expect(() => prepareAntigravityAcpState({ home, sessionId: 'topic-a', nativeSessionId: 'native-a' })).toThrow();
    const root = antigravityAcpStateDir('topic-a', home);
    expect(readdirSync(root).some(name => name.startsWith('.import-'))).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe('broken snapshot');
    expect(antigravitySessionStateDir('topic-a', home)).toBe(shared);
    rmSync(path); const db = createConversation(path); db.close();
    prepareAntigravityAcpState({ home, sessionId: 'topic-a', nativeSessionId: 'native-a' });
    expect(existsSync(join(root, 'conversations', 'native-a.db'))).toBe(true);
  });

  it('refuses a fresh launch into a store whose exact native identity was lost', () => {
    const { home } = fixture();
    const root = prepareAntigravityAcpState({ home, sessionId: 'topic-a' });
    mkdirSync(join(root, 'conversations')); writeFileSync(join(root, 'conversations', 'old.db'), 'old work');
    expect(() => prepareAntigravityAcpState({ home, sessionId: 'topic-a' })).toThrow(/exact native session ID/);
  });

  it('host readers never fall back to another copy after an isolated store exists', () => {
    const { home, shared } = fixture();
    expect(antigravitySessionStateDir('topic-a', home)).toBe(shared);
    const isolated = prepareAntigravityAcpState({ home, sessionId: 'topic-a' });
    expect(antigravitySessionStateDir('topic-a', home)).toBe(isolated);
  });

  it('checks authority in the scratch view before choosing the transcript root', () => {
    const { home, shared } = fixture();
    const scratchHome = join(home, 'scratch'); mkdirSync(scratchHome);
    prepareAntigravityAcpState({ home: scratchHome, sessionId: 'topic-a' });
    const mapPath = (path: string) => path.replace(home + '/', scratchHome + '/');
    expect(antigravitySessionStateDir('topic-a', home)).toBe(shared);
    expect(antigravitySessionStateDir('topic-a', home, mapPath)).toBe(antigravityAcpStateDir('topic-a', home));
  });

  it('re-links detached regular oauth token files back to the shared host store on re-prepare', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true, id_token_email: 'old@example.test' }));
    const root = prepareAntigravityAcpState({ home, sessionId: 'topic-detached' });
    const unifiedTarget = join(root, 'antigravity-oauth-token-unified');
    expect(lstatSync(unifiedTarget).isSymbolicLink()).toBe(true);

    const tmp = join(root, '.refresh-token');
    writeFileSync(tmp, JSON.stringify({ unified: true, id_token_email: 'stale@example.test' }), { mode: 0o600 });
    renameSync(tmp, unifiedTarget);
    expect(lstatSync(unifiedTarget).isFile()).toBe(true);

    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true, id_token_email: 'new@example.test' }));
    prepareAntigravityAcpState({ home, sessionId: 'topic-detached' });

    expect(lstatSync(unifiedTarget).isSymbolicLink()).toBe(true);
    expect(readlinkSync(unifiedTarget)).toBe(join('..', '..', 'antigravity-oauth-token-unified'));
    expect(readFileSync(unifiedTarget, 'utf8')).toContain('new@example.test');
  });

  it('createSymlinkOrRecover creates the link on the happy path', () => {
    const { home } = fixture();
    const target = join(home, 'tok');
    const result = createSymlinkOrRecover(target, '../../tok');
    expect(result.status).toBe('created');
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    expect(readlinkSync(target)).toBe(join('..', '..', 'tok'));
  });

  it('createSymlinkOrRecover recovers when a concurrent creator wins EEXIST', () => {
    const { home } = fixture();
    const target = join(home, 'tok');
    const winner = join(home, 'winner');
    writeFileSync(winner, 'winner');
    // Fault injection: simulate losing the race — our symlink call throws
    // EEXIST while the winning creator has already published the link.
    const ops = {
      lstat: lstatSync,
      symlink: ((linkTarget: string, path: string) => {
        symlinkSync(winner, path);
        const err = new Error('EEXIST') as NodeJS.ErrnoException;
        err.code = 'EEXIST';
        throw err;
      }) as typeof symlinkSync,
    };
    const result = createSymlinkOrRecover(target, '../../tok', ops);
    expect(result.status).toBe('existing');
    if (result.status === 'existing') expect(result.stat.isSymbolicLink()).toBe(true);
    expect(readlinkSync(target)).toBe(winner);
  });

  it('createSymlinkOrRecover reports missing when EEXIST racer vanished', () => {
    const { home } = fixture();
    const target = join(home, 'tok');
    const ops = {
      lstat: lstatSync,
      symlink: (() => {
        const err = new Error('EEXIST') as NodeJS.ErrnoException;
        err.code = 'EEXIST';
        throw err;
      }) as typeof symlinkSync,
    };
    expect(createSymlinkOrRecover(target, '../../tok', ops).status).toBe('missing');
    expect(existsSync(target)).toBe(false);
  });

  it('createSymlinkOrRecover rethrows non-EEXIST errors', () => {
    const { home } = fixture();
    const target = join(home, 'tok');
    const ops = {
      lstat: lstatSync,
      symlink: (() => {
        const err = new Error('EACCES') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }) as typeof symlinkSync,
    };
    expect(() => createSymlinkOrRecover(target, '../../tok', ops)).toThrow(/EACCES/);
  });

  const tokenEnvelope = (refreshToken: string, expiry?: string, email?: string, withRefresh = true) => JSON.stringify({
    ...(email === undefined ? {} : { id_token_email: email }),
    token: {
      access_token: `AT-${refreshToken}`,
      ...(withRefresh ? { refresh_token: refreshToken } : {}),
      ...(expiry === undefined ? {} : { expiry }),
    },
  });

  it('classifies detached token convergence only on positive authority', () => {
    const far = '2099-01-01T00:00:00+08:00';
    const older = '2020-01-01T00:00:00+08:00';
    // Host/detached unreadable -> preserve.
    expect(classifyDetachedTokenConvergence({ detachedRaw: tokenEnvelope('RT_D', far), hostRaw: undefined })).toBe('preserve');
    expect(classifyDetachedTokenConvergence({ detachedRaw: undefined, hostRaw: tokenEnvelope('RT_H', far) })).toBe('preserve');
    // Detached is not a usable token -> replace (opaque/corrupt cleanup).
    expect(classifyDetachedTokenConvergence({ detachedRaw: 'not-json', hostRaw: tokenEnvelope('RT_H', far) })).toBe('replace');
    // Valid detached but host unparseable -> preserve the working credential.
    expect(classifyDetachedTokenConvergence({ detachedRaw: tokenEnvelope('RT_D', far), hostRaw: '{unified:true' })).toBe('preserve');
    // Definitive account switch: both emails present and differ -> replace.
    expect(classifyDetachedTokenConvergence({
      detachedRaw: tokenEnvelope('RT_OLD', far, 'old@example.test'),
      hostRaw: tokenEnvelope('RT_NEW', far, 'new@example.test'),
    })).toBe('replace');
    // Same account + identical non-empty RT -> same generation -> replace, even
    // if expiry differs.
    expect(classifyDetachedTokenConvergence({
      detachedRaw: tokenEnvelope('RT_SAME', older, 'a@example.test'),
      hostRaw: tokenEnvelope('RT_SAME', far, 'a@example.test'),
    })).toBe('replace');
    // Email-less on either side with different RT -> identity unknown -> preserve.
    expect(classifyDetachedTokenConvergence({
      detachedRaw: tokenEnvelope('RT_NEW', far),
      hostRaw: tokenEnvelope('RT_OLD', older),
    })).toBe('preserve');
    expect(classifyDetachedTokenConvergence({
      detachedRaw: tokenEnvelope('RT_NEW', far, 'h@example.test'),
      hostRaw: tokenEnvelope('RT_OLD', older),
    })).toBe('preserve');
    expect(classifyDetachedTokenConvergence({
      detachedRaw: tokenEnvelope('RT_OLD', older),
      hostRaw: tokenEnvelope('RT_NEW', far, 'h@example.test'),
    })).toBe('preserve');
    // Same email but rotated RT -> cannot order generations safely -> preserve
    // regardless of access-token expiry.
    expect(classifyDetachedTokenConvergence({
      detachedRaw: tokenEnvelope('RT_OLD', older, 'a@example.test'),
      hostRaw: tokenEnvelope('RT_NEW', far, 'a@example.test'),
    })).toBe('preserve');
    expect(classifyDetachedTokenConvergence({
      detachedRaw: tokenEnvelope('RT_NEW', far, 'a@example.test'),
      hostRaw: tokenEnvelope('RT_OLD', older, 'a@example.test'),
    })).toBe('preserve');
    // Access-only matrices (empty RT) never prove a generation -> preserve.
    expect(classifyDetachedTokenConvergence({
      detachedRaw: tokenEnvelope('AT_NEW', far, 'a@example.test', false),
      hostRaw: tokenEnvelope('AT_OLD', older, 'a@example.test', false),
    })).toBe('preserve');
    expect(classifyDetachedTokenConvergence({
      detachedRaw: tokenEnvelope('RT_DURABLE', older, 'a@example.test', true),
      hostRaw: tokenEnvelope('AT_HOST', far, 'a@example.test', false),
    })).toBe('preserve');
  });

  it('commitDetachedTokenLink commits the host link and removes the backup', () => {
    const { home } = fixture();
    const source = join(home, 'host-token');
    const target = join(home, 'isolated-token');
    const backup = join(home, '.backup');
    writeFileSync(source, 'host-new');
    writeFileSync(target, 'detached');
    const outcome = commitDetachedTokenLink({ source, target, backup, linkTarget: 'host-token' });
    expect(outcome).toBe('committed');
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('host-new');
    expect(existsSync(backup)).toBe(false);
  });

  it('commitDetachedTokenLink accepts a host token that is itself a symlink', () => {
    const { home } = fixture();
    const realHost = join(home, 'real-host');
    const source = join(home, 'host-link');
    const target = join(home, 'isolated-token');
    const backup = join(home, '.backup');
    writeFileSync(realHost, 'host-via-symlink');
    symlinkSync('real-host', source);
    writeFileSync(target, 'detached');
    const outcome = commitDetachedTokenLink({ source, target, backup, linkTarget: 'host-link' });
    expect(outcome).toBe('committed');
    expect(readFileSync(target, 'utf8')).toBe('host-via-symlink');
  });

  it('commitDetachedTokenLink aborts untouched when the host is absent', () => {
    const { home } = fixture();
    const source = join(home, 'host-token');
    const target = join(home, 'isolated-token');
    const backup = join(home, '.backup');
    writeFileSync(target, 'detached-only');
    const outcome = commitDetachedTokenLink({ source, target, backup, linkTarget: 'host-token' });
    expect(outcome).toBe('aborted');
    expect(lstatSync(target).isFile()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('detached-only');
    expect(existsSync(backup)).toBe(false);
  });

  it('commitDetachedTokenLink keeps a usable concurrent publisher and drops the backup', () => {
    const { home } = fixture();
    const source = join(home, 'host-token');
    const target = join(home, 'isolated-token');
    const backup = join(home, '.backup');
    const concurrentToken = JSON.stringify({ id_token_email: 'new@x.test', token: { refresh_token: 'RT-NEW' } });
    writeFileSync(source, 'host');
    writeFileSync(target, 'old-detached');
    // Simulate a concurrent writer publishing a VALID new regular token at target
    // in the move-aside -> symlink window.
    const ops = {
      lstat: lstatSync,
      stat: statSync,
      read: readFileSync,
      rename: renameSync,
      unlink: unlinkSync,
      symlink: ((linkTarget: string, path: string) => {
        writeFileSync(path, concurrentToken);
        const err = new Error('EEXIST') as NodeJS.ErrnoException;
        err.code = 'EEXIST';
        throw err;
      }) as typeof symlinkSync,
    };
    const outcome = commitDetachedTokenLink({ source, target, backup, linkTarget: 'host-token' }, ops);
    expect(outcome).toBe('aborted');
    expect(lstatSync(target).isFile()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(concurrentToken);
    expect(existsSync(backup)).toBe(false);
  });

  it('commitDetachedTokenLink restores the backup when the EEXIST winner is a dangling link', () => {
    const { home } = fixture();
    const source = join(home, 'host-token');
    const target = join(home, 'isolated-token');
    const backup = join(home, '.backup');
    const detachedRaw = JSON.stringify({ id_token_email: 'a@x.test', token: { refresh_token: 'RT-ONLY' } });
    writeFileSync(source, 'host');
    writeFileSync(target, detachedRaw);
    // The EEXIST winner is another prepare's dangling symlink (host logged out).
    const ops = {
      lstat: lstatSync,
      stat: statSync,
      read: readFileSync,
      rename: renameSync,
      unlink: unlinkSync,
      symlink: ((linkTarget: string, path: string) => {
        symlinkSync('gone-host', path);
        const err = new Error('EEXIST') as NodeJS.ErrnoException;
        err.code = 'EEXIST';
        throw err;
      }) as typeof symlinkSync,
    };
    const outcome = commitDetachedTokenLink({ source, target, backup, linkTarget: 'host-token' }, ops);
    expect(outcome).toBe('restored-detached');
    expect(lstatSync(target).isFile()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(detachedRaw);
    expect(existsSync(backup)).toBe(false);
  });

  it('commitDetachedTokenLink restores a concurrently published newer inode when the move window changed target', () => {
    const { home } = fixture();
    const source = join(home, 'host-token');
    const target = join(home, 'isolated-token');
    const backup = join(home, '.backup');
    writeFileSync(source, 'host');
    writeFileSync(target, 'old-classified');
    const pinned = (() => { const s = statSync(target); return { dev: s.dev, ino: s.ino }; })();
    // In the move call, a concurrent writer first publishes a brand-new inode
    // (temp + rename) at target; the move then relocates that newer inode to backup.
    let renameCalls = 0;
    const ops = {
      stat: statSync,
      unlink: unlinkSync,
      symlink: symlinkSync,
      rename: ((oldPath: string, newPath: string) => {
        renameCalls += 1;
        if (renameCalls === 1) {
          const agyTmp = join(home, 'agy-publish.tmp');
          writeFileSync(agyTmp, 'NEW_PUBLISHED_BY_AGY');
          renameSync(agyTmp, oldPath);
        }
        return renameSync(oldPath, newPath);
      }) as typeof renameSync,
    };
    const outcome = commitDetachedTokenLink({ source, target, backup, linkTarget: 'host-token', pinned }, ops);
    expect(outcome).toBe('aborted');
    expect(lstatSync(target).isFile()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('NEW_PUBLISHED_BY_AGY');
  });

  it('commitDetachedTokenLink restores the moved-aside credential when the host vanishes', () => {
    const { home } = fixture();
    const source = join(home, 'host-token');
    const target = join(home, 'isolated-token');
    const backup = join(home, '.backup');
    const detachedRaw = JSON.stringify({ id_token_email: 'a@x.test', token: { refresh_token: 'RT-D' } });
    writeFileSync(source, 'host');
    writeFileSync(target, detachedRaw);
    // Host is removed after the move but before the link is verified, so the
    // installed symlink dangles and the protocol restores the backup inode.
    const ops = {
      stat: statSync,
      rename: renameSync,
      unlink: unlinkSync,
      symlink: ((linkTarget: string, path: string) => {
        rmSync(source, { force: true });
        return symlinkSync(linkTarget, path);
      }) as typeof symlinkSync,
    };
    const outcome = commitDetachedTokenLink({ source, target, backup, linkTarget: 'host-token' }, ops);
    expect(outcome).toBe('restored-detached');
    expect(lstatSync(target).isFile()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(detachedRaw);
  });

  it('commitDetachedTokenLink commits when the host is recreated before restore', () => {
    const { home } = fixture();
    const source = join(home, 'host-token');
    const target = join(home, 'isolated-token');
    const backup = join(home, '.backup');
    writeFileSync(source, 'host-old');
    writeFileSync(target, 'detached-old-account');
    let sourceStatCalls = 0;
    const ops = {
      rename: renameSync,
      unlink: unlinkSync,
      symlink: ((linkTarget: string, path: string) => {
        rmSync(source, { force: true });
        return symlinkSync(linkTarget, path);
      }) as typeof symlinkSync,
      // First source stat is the pre-check (exists); the second is the restore
      // re-check, where the host has been recreated with the new account.
      stat: ((p: string) => {
        if (p === source) {
          sourceStatCalls += 1;
          if (sourceStatCalls === 2) writeFileSync(source, 'HOST_RECREATED_NEW_ACCOUNT');
        }
        return statSync(p);
      }) as typeof statSync,
    };
    const outcome = commitDetachedTokenLink({ source, target, backup, linkTarget: 'host-token' }, ops);
    expect(outcome).toBe('committed');
    expect(readFileSync(target, 'utf8')).toBe('HOST_RECREATED_NEW_ACCOUNT');
    expect(existsSync(backup)).toBe(false);
  });

  it('commitDetachedTokenLink throws and retains the backup when the atomic restore fails', () => {
    const { home } = fixture();
    const source = join(home, 'host-token');
    const target = join(home, 'isolated-token');
    const backup = join(home, '.backup');
    writeFileSync(source, 'host');
    writeFileSync(target, 'detached');
    let renameCalls = 0;
    const ops = {
      stat: statSync,
      unlink: unlinkSync,
      symlink: ((linkTarget: string, path: string) => {
        rmSync(source, { force: true });
        return symlinkSync(linkTarget, path);
      }) as typeof symlinkSync,
      rename: ((oldPath: string, newPath: string) => {
        renameCalls += 1;
        if (renameCalls === 2) {
          const err = new Error('EACCES') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return renameSync(oldPath, newPath);
      }) as typeof renameSync,
    };
    expect(() => commitDetachedTokenLink({ source, target, backup, linkTarget: 'host-token' }, ops)).toThrow(/EACCES/);
    // The moved-aside inode must survive for retry; no false success.
    expect(existsSync(backup)).toBe(true);
  });

  it('createFirstLinkBounded fails explicitly after repeated vanished EEXIST races', () => {
    const target = join(tmpdir(), `bounded-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const eexist = Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
    const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const ops = {
      symlink: () => { throw eexist; },
      lstat: () => { throw enoent; },
    };
    const result = createFirstLinkBounded(target, '../../tok', 2, ops);
    expect(result.kind).toBe('failed');
    rmSync(target, { force: true });
  });

  it('recoverDetachedTokenBackup restores when target is absent (crash after move-aside)', () => {
    const { home } = fixture();
    const file = 'antigravity-oauth-token-unified';
    const target = join(home, file);
    const backup = join(home, `.${file}.backup-11111111-1111-4111-8111-111111111111`);
    writeFileSync(backup, 'credential-only-copy');
    const outcome = recoverDetachedTokenBackup(home, file);
    expect(outcome).toBe('restored');
    expect(lstatSync(target).isFile()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('credential-only-copy');
    expect(existsSync(backup)).toBe(false);
  });

  it('recoverDetachedTokenBackup restores over a dangling link', () => {
    const { home } = fixture();
    const file = 'antigravity-oauth-token';
    const target = join(home, file);
    const backup = join(home, `.${file}.backup-11111111-1111-4111-8111-111111111111`);
    writeFileSync(backup, 'backed-up');
    symlinkSync('missing-host', target);
    const outcome = recoverDetachedTokenBackup(home, file);
    expect(outcome).toBe('restored');
    expect(lstatSync(target).isFile()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('backed-up');
  });

  it('recoverDetachedTokenBackup removes a stale backup when the link resolves', () => {
    const { home } = fixture();
    const file = 'antigravity-oauth-token';
    const target = join(home, file);
    const host = join(home, 'host');
    const backup = join(home, `.${file}.backup-11111111-1111-4111-8111-111111111111`);
    writeFileSync(host, 'host-content');
    symlinkSync('host', target);
    writeFileSync(backup, 'redundant');
    const outcome = recoverDetachedTokenBackup(home, file);
    expect(outcome).toBe('removed-stale');
    expect(readFileSync(target, 'utf8')).toBe('host-content');
    expect(existsSync(backup)).toBe(false);
  });

  it('recoverDetachedTokenBackup fails closed when a regular target coexists with a backup', () => {
    const { home } = fixture();
    const file = 'antigravity-oauth-token';
    const target = join(home, file);
    const backup = join(home, `.${file}.backup-11111111-1111-4111-8111-111111111111`);
    writeFileSync(target, 'concurrent-new');
    writeFileSync(backup, 'older');
    expect(() => recoverDetachedTokenBackup(home, file)).toThrow(/refusing to overwrite/);
  });

  it('recoverDetachedTokenBackup fails closed on multiple backups', () => {
    const { home } = fixture();
    const file = 'antigravity-oauth-token';
    writeFileSync(join(home, `.${file}.backup-22222222-2222-4222-9222-222222222222`), 'a');
    writeFileSync(join(home, `.${file}.backup-33333333-3333-4333-a333-333333333333`), 'b');
    expect(() => recoverDetachedTokenBackup(home, file)).toThrow(/Multiple/);
  });

  it('recoverDetachedTokenBackup leaves non-UUID manual backups untouched', () => {
    const { home } = fixture();
    const file = 'antigravity-oauth-token';
    const manual = join(home, `.${file}.backup-before-account-switch`);
    writeFileSync(manual, 'manual-keep');
    expect(recoverDetachedTokenBackup(home, file)).toBe('none');
    expect(readFileSync(manual, 'utf8')).toBe('manual-keep');
  });

  it('commitDetachedTokenLink propagates failure to move a mismatched inode back', () => {
    const { home } = fixture();
    const source = join(home, 'host-token');
    const target = join(home, 'isolated-token');
    const backup = join(home, '.backup');
    writeFileSync(source, 'host');
    writeFileSync(target, 'old');
    const pinned = { dev: 1, ino: 2 };
    let renameCalls = 0;
    const ops = {
      stat: statSync,
      unlink: unlinkSync,
      symlink: symlinkSync,
      rename: ((oldPath: string, newPath: string) => {
        renameCalls += 1;
        if (renameCalls === 2) {
          const err = new Error('EACCES') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return renameSync(oldPath, newPath);
      }) as typeof renameSync,
    };
    expect(() => commitDetachedTokenLink({ source, target, backup, linkTarget: 'host-token', pinned }, ops)).toThrow(/EACCES/);
    // Backup retained for the recovery sweep; no false aborted success.
    expect(existsSync(backup)).toBe(true);
  });

  it.each(['../other', '/absolute', '..', 'a/b', 'a\\b', ''])('rejects unsafe topic identities: %s', id => {
    expect(() => antigravityAcpStateName(id)).toThrow();
  });
});
