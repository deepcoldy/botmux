import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  antigravitySessionStateDir,
  antigravityTerminalStateDir,
  antigravityTerminalStateName,
  prepareAntigravityTerminalState,
  syncAntigravityTerminalSharedLinks,
} from '../src/services/antigravity-acp-state.js';
import {
  resolveAntigravityCredentialLayoutFromCliDir,
  selectAntigravityTokenPath,
} from '../src/services/antigravity-credentials.js';
import { antigravityBridgeSpec, createAntigravityAdapter } from '../src/adapters/cli/antigravity.js';
import { readLiveCliAutoTitle } from '../src/core/cli-auto-title.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const roots: string[] = [];
const savedHomes: Array<string | undefined> = [];

afterEach(() => {
  while (savedHomes.length > 0) {
    const prev = savedHomes.pop();
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'agy-term-state-'));
  roots.push(home);
  const shared = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(join(shared, 'conversations'), { recursive: true });
  mkdirSync(join(shared, 'cache'), { recursive: true });
  return { home, shared };
}

function createConversation(path: string, initial = 'first') {
  const db = openDatabaseSyncOrThrow(path);
  db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE steps (text TEXT); INSERT INTO steps VALUES ('${initial}')`);
  return db;
}

describe('Antigravity terminal topic state isolation', () => {
  it('isolates restart-recovery state and history while sharing auth, settings and TUI onboarding via relative links', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'settings.json'), '{"trustedWorkspaces":["/repo"]}');
    writeFileSync(join(shared, 'antigravity-oauth-token'), 'token-v1');
    writeFileSync(join(shared, 'mcp_oauth_tokens.json'), '{"https://mcp.figma.com/mcp":{"token":"mcp-v1"}}');
    writeFileSync(join(shared, 'installation_id'), 'install-1');
    writeFileSync(join(shared, 'cache', 'onboarding.json'), '{"onboardingComplete":true}');
    writeFileSync(join(shared, 'cache', 'default_project_id.txt'), 'default-cli-project');
    writeFileSync(join(shared, 'cache', 'last_conversations.json'), '{"foreign":true}');
    writeFileSync(join(shared, 'conversation_summaries.db'), 'foreign active tasks');
    writeFileSync(join(shared, 'history.jsonl'), '{"display":"foreign prompt"}\n');

    const a = prepareAntigravityTerminalState({ home, sessionId: 'topic-a' });
    const b = prepareAntigravityTerminalState({ home, sessionId: 'topic-b' });
    expect(a).toBe(antigravityTerminalStateDir('topic-a', home));
    expect(b).toBe(antigravityTerminalStateDir('topic-b', home));
    expect(a).not.toBe(b);

    // Relative symlinks keep links valid across symlinked homes and sandbox overlays.
    for (const rel of ['settings.json', 'antigravity-oauth-token', 'mcp_oauth_tokens.json', 'installation_id', join('cache', 'onboarding.json'), join('cache', 'default_project_id.txt')]) {
      const target = join(b, rel);
      expect(lstatSync(target).isSymbolicLink()).toBe(true);
      expect(isAbsolute(readlinkSync(target))).toBe(false);
    }
    expect(readFileSync(join(b, 'settings.json'), 'utf8')).toContain('/repo');
    expect(readFileSync(join(b, 'cache', 'onboarding.json'), 'utf8')).toContain('"onboardingComplete":true');
    expect(readFileSync(join(b, 'cache', 'default_project_id.txt'), 'utf8')).toBe('default-cli-project');

    // Token rotation in shared store is visible immediately through the link.
    writeFileSync(join(shared, 'antigravity-oauth-token'), 'token-v2');
    expect(readFileSync(join(b, 'antigravity-oauth-token'), 'utf8')).toBe('token-v2');
    writeFileSync(join(shared, 'mcp_oauth_tokens.json'), '{"https://mcp.figma.com/mcp":{"token":"mcp-v2"}}');
    expect(readFileSync(join(b, 'mcp_oauth_tokens.json'), 'utf8')).toContain('"token":"mcp-v2"');

    // Never share restart-recovery databases, history or per-topic conversation caches.
    mkdirSync(join(a, 'conversations'));
    writeFileSync(join(a, 'conversations', 'active-a.db'), 'active');
    expect(existsSync(join(b, 'conversations', 'active-a.db'))).toBe(false);
    expect(existsSync(join(b, 'conversation_summaries.db'))).toBe(false);
    expect(existsSync(join(b, 'history.jsonl'))).toBe(false);
    expect(existsSync(join(b, 'cache', 'last_conversations.json'))).toBe(false);
  });

  it('imports only the exact legacy conversation with committed WAL on first cold resume and never resurrects stale global state', () => {
    const { home, shared } = fixture();
    const source = createConversation(join(shared, 'conversations', 'native-a.db'));
    try {
      source.exec("INSERT INTO steps VALUES ('committed in WAL')");
      writeFileSync(join(shared, 'conversations', 'native-b.db'), 'sibling active task');
      const logs = join(shared, 'brain', 'native-a', '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      writeFileSync(join(logs, 'transcript_full.jsonl'), 'legacy-history\n');

      const root = prepareAntigravityTerminalState({ home, sessionId: 'topic-a', nativeSessionId: 'native-a' });
      expect(readdirSync(join(root, 'conversations'))).toEqual(['native-a.db']);
      const targetPath = join(root, 'conversations', 'native-a.db');
      const target = openDatabaseSyncOrThrow(targetPath);
      try {
        expect(target.prepare('SELECT text FROM steps').all()).toEqual([{ text: 'first' }, { text: 'committed in WAL' }]);
        target.exec("INSERT INTO steps VALUES ('isolated progress')");
      } finally { target.close(); }
      expect(readFileSync(join(root, 'brain', 'native-a', '.system_generated', 'logs', 'transcript_full.jsonl'), 'utf8')).toBe('legacy-history\n');

      // Re-running prepare keeps the isolated progress and leaves source untouched.
      prepareAntigravityTerminalState({ home, sessionId: 'topic-a', nativeSessionId: 'native-a' });
      const reopened = openDatabaseSyncOrThrow(targetPath, { readOnly: true });
      try { expect(reopened.prepare('SELECT COUNT(*) AS count FROM steps').get()).toEqual({ count: 3 }); }
      finally { reopened.close(); }
      expect(source.prepare('SELECT COUNT(*) AS count FROM steps').get()).toEqual({ count: 2 });

      // Losing the authoritative isolated DB must fail closed, never re-import stale global copy.
      rmSync(targetPath);
      expect(() => prepareAntigravityTerminalState({ home, sessionId: 'topic-a', nativeSessionId: 'native-a' }))
        .toThrow(/stale global history/);
      expect(existsSync(targetPath)).toBe(false);
      expect(antigravitySessionStateDir('topic-a', home)).toBe(root);
    } finally { source.close(); }
  });

  it('imports from an isolated parent store during /fork without mutating the parent', () => {
    const { home } = fixture();
    const parentRoot = prepareAntigravityTerminalState({ home, sessionId: 'parent-topic' });
    mkdirSync(join(parentRoot, 'conversations'), { recursive: true });
    const parentDb = createConversation(join(parentRoot, 'conversations', 'parent-conv.db'), 'parent-step-1');
    try {
      parentDb.exec("INSERT INTO steps VALUES ('parent-wal-step-2')");
      const parentBrain = join(parentRoot, 'brain', 'parent-conv', '.system_generated', 'logs');
      mkdirSync(parentBrain, { recursive: true });
      writeFileSync(join(parentBrain, 'transcript_full.jsonl'), 'parent-transcript\n');

      const childRoot = prepareAntigravityTerminalState({
        home,
        sessionId: 'child-topic',
        nativeSessionId: 'parent-conv',
        forkSourceSessionId: 'parent-topic',
      });
      expect(childRoot).toBe(antigravityTerminalStateDir('child-topic', home));
      const childDb = openDatabaseSyncOrThrow(join(childRoot, 'conversations', 'parent-conv.db'));
      try {
        expect(childDb.prepare('SELECT text FROM steps').all()).toEqual([
          { text: 'parent-step-1' },
          { text: 'parent-wal-step-2' },
        ]);
        childDb.exec("INSERT INTO steps VALUES ('child-only')");
      } finally { childDb.close(); }
      expect(parentDb.prepare('SELECT COUNT(*) AS count FROM steps').get()).toEqual({ count: 2 });
      expect(readFileSync(join(childRoot, 'brain', 'parent-conv', '.system_generated', 'logs', 'transcript_full.jsonl'), 'utf8'))
        .toBe('parent-transcript\n');
    } finally { parentDb.close(); }
  });

  it('cleans failed imports and refuses missing conversations', () => {
    const { home, shared } = fixture();
    const corrupt = join(shared, 'conversations', 'broken.db');
    writeFileSync(corrupt, 'not-sqlite');
    expect(() => prepareAntigravityTerminalState({ home, sessionId: 'topic-c', nativeSessionId: 'broken' })).toThrow();
    const root = antigravityTerminalStateDir('topic-c', home);
    expect(readdirSync(root).some(name => name.startsWith('.import-'))).toBe(false);
    expect(antigravitySessionStateDir('topic-c', home)).toBe(shared);

    expect(() => prepareAntigravityTerminalState({ home, sessionId: 'topic-d', nativeSessionId: 'missing' }))
      .toThrow(/unavailable/);
  });

  it('resolves host readers, bridge spec, adapter buildArgs/writeInput/buildResumeCommand, and auto-title against the isolated store', async () => {
    const { home, shared } = fixture();
    savedHomes.push(process.env.HOME);
    process.env.HOME = home;

    // Warm-reattach / legacy topic without .store-ready stays on shared store.
    expect(antigravitySessionStateDir('legacy-topic', home)).toBe(shared);

    const isolated = prepareAntigravityTerminalState({ home, sessionId: 'isolated-topic' });
    expect(antigravitySessionStateDir('isolated-topic', home)).toBe(isolated);

    // Scratch view checks .store-ready through mapPath before picking isolated root.
    const scratchHome = join(home, 'scratch');
    mkdirSync(scratchHome, { recursive: true });
    prepareAntigravityTerminalState({ home: scratchHome, sessionId: 'scratch-topic' });
    const mapPath = (p: string) => p.replace(`${home}/`, `${scratchHome}/`);
    expect(antigravitySessionStateDir('scratch-topic', home)).toBe(shared);
    expect(antigravitySessionStateDir('scratch-topic', home, mapPath))
      .toBe(antigravityTerminalStateDir('scratch-topic', home));

    // Adapter emits --app_data_dir on fresh spawn, omits it on warm reattach.
    const adapter = createAntigravityAdapter('/usr/local/bin/agy');
    const freshArgs = adapter.buildArgs({
      sessionId: 'isolated-topic',
      resume: false,
      reattach: false,
      antigravityStateName: antigravityTerminalStateName('isolated-topic'),
      antigravityStateDir: isolated,
    });
    const appDirIdx = freshArgs.indexOf('--app_data_dir');
    expect(appDirIdx).toBeGreaterThan(-1);
    expect(freshArgs[appDirIdx + 1]).toBe('antigravity-cli/botmux-terminal/isolated-topic');

    const reattachArgs = adapter.buildArgs({
      sessionId: 'isolated-topic',
      resume: true,
      resumeSessionId: '11111111-1111-4111-8111-111111111111',
      reattach: true,
      antigravityStateName: antigravityTerminalStateName('isolated-topic'),
      antigravityStateDir: isolated,
    });
    expect(reattachArgs).not.toContain('--app_data_dir');

    // buildResumeCommand includes --app_data_dir only for isolated topics.
    expect(adapter.buildResumeCommand!({ sessionId: 'isolated-topic', cliSessionId: '11111111-1111-4111-8111-111111111111' }))
      .toBe('agy --app_data_dir antigravity-cli/botmux-terminal/isolated-topic --conversation 11111111-1111-4111-8111-111111111111');
    expect(adapter.buildResumeCommand!({ sessionId: 'legacy-topic', cliSessionId: '11111111-1111-4111-8111-111111111111' }))
      .toBe('agy --conversation 11111111-1111-4111-8111-111111111111');

    // Bridge spec locates transcript inside nativeSessionDir, not shared brain.
    const cid = '22222222-2222-4222-8222-222222222222';
    const isoLogs = join(isolated, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(isoLogs, { recursive: true });
    const isoTranscript = join(isoLogs, 'transcript_full.jsonl');
    writeFileSync(isoTranscript, '');
    expect(antigravityBridgeSpec.locate.bySessionId(cid, undefined, isolated)).toBe(isoTranscript);
    expect(antigravityBridgeSpec.locate.bySessionId(cid)).toBeUndefined();

    // Auto-title reads isolated conversation_summaries.db rather than shared store.
    const sharedSummaries = openDatabaseSyncOrThrow(join(shared, 'conversation_summaries.db'));
    sharedSummaries.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT);
      INSERT INTO conversation_summaries VALUES ('${cid}', 'Wrong Foreign Title')`);
    sharedSummaries.close();
    const isoSummaries = openDatabaseSyncOrThrow(join(isolated, 'conversation_summaries.db'));
    isoSummaries.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT);
      INSERT INTO conversation_summaries VALUES ('${cid}', 'Isolated Topic Title')`);
    isoSummaries.close();
    expect(await readLiveCliAutoTitle({ cliId: 'antigravity', sessionId: 'isolated-topic', cliSessionId: cid }))
      .toBe('Isolated Topic Title');

    // writeInput watches isolated history.jsonl, ignoring writes to shared history.jsonl.
    const isolatedAdapter = createAntigravityAdapter('/usr/local/bin/agy');
    isolatedAdapter.buildArgs({
      sessionId: 'isolated-topic',
      resume: false,
      reattach: false,
      antigravityStateName: antigravityTerminalStateName('isolated-topic'),
      antigravityStateDir: isolated,
    });
    const result = await isolatedAdapter.writeInput({
      write: () => {
        writeFileSync(join(shared, 'history.jsonl'), JSON.stringify({ display: 'wrong-shared-only', timestamp: Date.now() }) + '\n');
        writeFileSync(join(isolated, 'history.jsonl'), JSON.stringify({ display: 'isolated submit ok', timestamp: Date.now() }) + '\n');
      },
    }, 'isolated submit ok');
    expect(result).toMatchObject({ submitted: true });
  });

  it('allows explicit /adopt shared import into an already-isolated topic while keeping ordinary DB loss fail-closed', () => {
    const { home, shared } = fixture();
    // Topic was already initialized once, so .store-ready exists.
    const root = prepareAntigravityTerminalState({ home, sessionId: 'adopted-topic' });
    expect(existsSync(join(root, '.store-ready'))).toBe(true);

    // External conversation lives in the shared store alongside an unrelated sibling.
    const externalDb = createConversation(join(shared, 'conversations', 'external-conv.db'), 'external-step-1');
    try {
      externalDb.exec("INSERT INTO steps VALUES ('external-wal-step-2')");
      writeFileSync(join(shared, 'conversations', 'unrelated.db'), 'foreign');
      const externalBrain = join(shared, 'brain', 'external-conv', '.system_generated', 'logs');
      mkdirSync(externalBrain, { recursive: true });
      writeFileSync(join(externalBrain, 'transcript_full.jsonl'), 'external-transcript\n');

      // Without allowSharedImport, importing into an already-isolated store fails closed.
      expect(() => prepareAntigravityTerminalState({
        home, sessionId: 'adopted-topic', nativeSessionId: 'external-conv',
      })).toThrow(/stale global history/);

      // With one-shot allowSharedImport (explicit /adopt), exact DB + brain migrate cleanly.
      prepareAntigravityTerminalState({
        home, sessionId: 'adopted-topic', nativeSessionId: 'external-conv', allowSharedImport: true,
      });
      expect(readdirSync(join(root, 'conversations'))).toEqual(['external-conv.db']);
      const imported = openDatabaseSyncOrThrow(join(root, 'conversations', 'external-conv.db'));
      try {
        expect(imported.prepare('SELECT text FROM steps').all()).toEqual([
          { text: 'external-step-1' },
          { text: 'external-wal-step-2' },
        ]);
      } finally { imported.close(); }
      expect(readFileSync(join(root, 'brain', 'external-conv', '.system_generated', 'logs', 'transcript_full.jsonl'), 'utf8'))
        .toBe('external-transcript\n');

      // Once allowSharedImport is cleared, losing the isolated DB still fails closed.
      rmSync(join(root, 'conversations', 'external-conv.db'));
      expect(() => prepareAntigravityTerminalState({
        home, sessionId: 'adopted-topic', nativeSessionId: 'external-conv',
      })).toThrow(/stale global history/);
    } finally { externalDb.close(); }
  });

  it.each([
    ['legacy only', ['antigravity-oauth-token'], ['antigravity-oauth-token']],
    ['unified only', ['antigravity-oauth-token-unified'], ['antigravity-oauth-token-unified']],
    ['unified pair', ['antigravity-oauth-token-unified', 'antigravity-oauth-token-unified-session'], ['antigravity-oauth-token-unified', 'antigravity-oauth-token-unified-session']],
    ['legacy plus unified pair (coexistence)', [
      'antigravity-oauth-token',
      'antigravity-oauth-token-unified',
      'antigravity-oauth-token-unified-session',
    ], [
      'antigravity-oauth-token',
      'antigravity-oauth-token-unified',
      'antigravity-oauth-token-unified-session',
    ]],
  ])('links %s credential files into the isolated terminal store', (_label, present, expectedLinks) => {
    const { home, shared } = fixture();
    for (const name of present) writeFileSync(join(shared, name), `secret-${name}`);
    const root = prepareAntigravityTerminalState({ home, sessionId: `matrix-${present.length}` });

    for (const name of expectedLinks) {
      const target = join(root, name);
      expect(lstatSync(target).isSymbolicLink()).toBe(true);
      expect(isAbsolute(readlinkSync(target))).toBe(false);
      expect(readFileSync(target, 'utf8')).toBe(`secret-${name}`);
    }
    // The legacy token and unified token are never fabricated when absent.
    for (const name of ['antigravity-oauth-token', 'antigravity-oauth-token-unified']) {
      if (!present.includes(name)) expect(existsSync(join(root, name))).toBe(false);
    }
    // The unified selector flag travels as a link when the host has it; when the
    // unified token exists but the flag was pruned, Botmux synthesizes an empty
    // regular flag inside the isolated store (never a symlink to host state).
    const flagTarget = join(root, 'antigravity-oauth-token-unified-session');
    if (present.includes('antigravity-oauth-token-unified-session')) {
      expect(lstatSync(flagTarget).isSymbolicLink()).toBe(true);
    } else if (present.includes('antigravity-oauth-token-unified')) {
      expect(existsSync(flagTarget)).toBe(true);
      expect(lstatSync(flagTarget).isSymbolicLink()).toBe(false);
      expect(readFileSync(flagTarget, 'utf8')).toBe('');
    } else {
      expect(existsSync(flagTarget)).toBe(false);
    }
  });

  it('keeps the isolated slot consistent with legacy selection when both tokens are non-empty without a flag', () => {
    // Regression: host policy selects legacy (both tokens non-empty, no host
    // flag). Synthesizing a unified flag inside the isolated store would make
    // agy read the other unified identity while account switching writes legacy.
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'legacy@example.test' }));
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true, id_token_email: 'unified@example.test' }));

    const root = prepareAntigravityTerminalState({ home, sessionId: 'dual-no-flag' });

    const flagTarget = join(root, 'antigravity-oauth-token-unified-session');
    expect(existsSync(flagTarget)).toBe(false);
    // Both token flavors are still linked, but the isolated selector chooses
    // the same legacy slot the account service writes.
    expect(lstatSync(join(root, 'antigravity-oauth-token')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(root, 'antigravity-oauth-token-unified')).isSymbolicLink()).toBe(true);
    const isolatedLayout = resolveAntigravityCredentialLayoutFromCliDir(root);
    expect(selectAntigravityTokenPath(isolatedLayout)).toBe(isolatedLayout.legacyTokenPath);
  });

  it('migrates a stale synthesized unified flag away when the host flips back to legacy', () => {
    // Persistent-store migration: unified-only first prepare synthesizes an
    // empty regular flag; a later non-empty legacy token makes host policy
    // select legacy; re-preparing the SAME dir must remove the stale marker.
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true, id_token_email: 'u@example.test' }));
    const root = prepareAntigravityTerminalState({ home, sessionId: 'migrate' });
    const flagTarget = join(root, 'antigravity-oauth-token-unified-session');
    expect(existsSync(flagTarget)).toBe(true);

    writeFileSync(join(shared, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'l@example.test' }));
    prepareAntigravityTerminalState({ home, sessionId: 'migrate' });

    expect(existsSync(flagTarget)).toBe(false);
    const isolatedLayout = resolveAntigravityCredentialLayoutFromCliDir(root);
    expect(selectAntigravityTokenPath(isolatedLayout)).toBe(isolatedLayout.legacyTokenPath);
  });

  it('does not delete a non-empty regular unified marker it did not create', () => {
    // Ownership boundary: a real agy/user-written marker with content inside the
    // isolated store must survive a host policy flip to legacy.
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true }));
    writeFileSync(join(shared, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'l@example.test' }));
    const root = prepareAntigravityTerminalState({ home, sessionId: 'foreign-flag' });
    const flagTarget = join(root, 'antigravity-oauth-token-unified-session');
    // Simulate a foreign, content-bearing regular marker.
    writeFileSync(flagTarget, 'real-session-marker', { mode: 0o600 });
    prepareAntigravityTerminalState({ home, sessionId: 'foreign-flag' });
    expect(existsSync(flagTarget)).toBe(true);
    expect(readFileSync(flagTarget, 'utf8')).toBe('real-session-marker');
  });

  it('removes a stale dangling host-mirror flag symlink when host policy is legacy', () => {
    const { home, shared } = fixture();
    // Host flag present at first prepare -> botmux links it as a symlink.
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true }));
    writeFileSync(join(shared, 'antigravity-oauth-token-unified-session'), '');
    const root = prepareAntigravityTerminalState({ home, sessionId: 'dangling' });
    const flagTarget = join(root, 'antigravity-oauth-token-unified-session');
    expect(lstatSync(flagTarget).isSymbolicLink()).toBe(true);
    // Host migrates to legacy and removes its flag; the isolated link dangles.
    rmSync(join(shared, 'antigravity-oauth-token-unified-session'));
    writeFileSync(join(shared, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'l@example.test' }));
    prepareAntigravityTerminalState({ home, sessionId: 'dangling' });
    expect(existsSync(flagTarget)).toBe(false);
    expect(() => lstatSync(flagTarget)).toThrow();
  });

  it('preserves a foreign absolute symlink at the flag name during legacy migration', () => {
    // P2 ownership: only the exact Botmux mirror (`../../<flag>`) may be
    // removed; an absolute symlink to native state is user/agy-owned.
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'l@example.test' }));
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true }));
    const root = prepareAntigravityTerminalState({ home, sessionId: 'foreign-link' });
    const flagTarget = join(root, 'antigravity-oauth-token-unified-session');
    const nativeState = join(home, 'native-state');
    writeFileSync(nativeState, 'native-state');
    rmSync(flagTarget, { force: true });
    symlinkSync(nativeState, flagTarget);

    prepareAntigravityTerminalState({ home, sessionId: 'foreign-link' });

    expect(lstatSync(flagTarget).isSymbolicLink()).toBe(true);
    expect(readlinkSync(flagTarget)).toBe(nativeState);
    expect(readFileSync(nativeState, 'utf8')).toBe('native-state');
  });

  it('repairs a dangling Botmux mirror into a concrete marker while host still selects unified', () => {
    // Host flag existed at first prepare (canonical mirror linked), then the
    // host flag is removed while the unified token remains and no legacy is
    // present: host policy stays unified, so the dangling mirror must be
    // replaced by a real empty marker the consumer can stat.
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true }));
    writeFileSync(join(shared, 'antigravity-oauth-token-unified-session'), '');
    const root = prepareAntigravityTerminalState({ home, sessionId: 'repair-dangling' });
    const flagTarget = join(root, 'antigravity-oauth-token-unified-session');
    expect(lstatSync(flagTarget).isSymbolicLink()).toBe(true);

    rmSync(join(shared, 'antigravity-oauth-token-unified-session'));
    prepareAntigravityTerminalState({ home, sessionId: 'repair-dangling' });

    expect(existsSync(flagTarget)).toBe(true);
    expect(lstatSync(flagTarget).isSymbolicLink()).toBe(false);
    expect(readFileSync(flagTarget, 'utf8')).toBe('');
    const isolatedLayout = resolveAntigravityCredentialLayoutFromCliDir(root);
    expect(selectAntigravityTokenPath(isolatedLayout)).toBe(isolatedLayout.unifiedTokenPath);
  });

  it('leaves a dangling foreign symlink untouched while host selects unified', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true }));
    const root = prepareAntigravityTerminalState({ home, sessionId: 'foreign-dangling' });
    const flagTarget = join(root, 'antigravity-oauth-token-unified-session');
    rmSync(flagTarget, { force: true });
    symlinkSync(join(home, 'does-not-exist'), flagTarget);

    prepareAntigravityTerminalState({ home, sessionId: 'foreign-dangling' });

    expect(lstatSync(flagTarget).isSymbolicLink()).toBe(true);
  });

  it('creates no credential links for a not-signed-in shared store and stays usable', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'settings.json'), '{}');
    const root = prepareAntigravityTerminalState({ home, sessionId: 'signed-out' });
    for (const name of ['antigravity-oauth-token', 'antigravity-oauth-token-unified', 'antigravity-oauth-token-unified-session']) {
      expect(existsSync(join(root, name))).toBe(false);
    }
    expect(existsSync(join(root, '.store-ready'))).toBe(true);
    // A later login that creates the unified pair is picked up by the sync hook.
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), 'unified-token');
    writeFileSync(join(shared, 'antigravity-oauth-token-unified-session'), 'unified-session');
    syncAntigravityTerminalSharedLinks(root, home);
    expect(readFileSync(join(root, 'antigravity-oauth-token-unified'), 'utf8')).toBe('unified-token');
    expect(readFileSync(join(root, 'antigravity-oauth-token-unified-session'), 'utf8')).toBe('unified-session');
  });

  it('idempotently links shared oauth token restored after initial terminal store preparation', () => {
    const { home, shared } = fixture();
    // Shared live oauth token is absent when prepareAntigravityTerminalState runs.
    const root = prepareAntigravityTerminalState({ home, sessionId: 'pool-topic' });
    expect(existsSync(join(root, 'antigravity-oauth-token'))).toBe(false);
    expect(existsSync(join(root, 'mcp_oauth_tokens.json'))).toBe(false);

    // Managed account pool later restores the live token to the shared dir.
    writeFileSync(join(shared, 'antigravity-oauth-token'), 'restored-active-token');
    writeFileSync(join(shared, 'mcp_oauth_tokens.json'), '{"https://mcp.figma.com/mcp":{"token":"restored"}}');
    syncAntigravityTerminalSharedLinks(root, home);

    const linkPath = join(root, 'antigravity-oauth-token');
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(isAbsolute(readlinkSync(linkPath))).toBe(false);
    expect(readFileSync(linkPath, 'utf8')).toBe('restored-active-token');
    const mcpLinkPath = join(root, 'mcp_oauth_tokens.json');
    expect(lstatSync(mcpLinkPath).isSymbolicLink()).toBe(true);
    expect(isAbsolute(readlinkSync(mcpLinkPath))).toBe(false);
    expect(readFileSync(mcpLinkPath, 'utf8')).toContain('"token":"restored"');
    // Calling again is a safe no-op (no EEXIST).
    syncAntigravityTerminalSharedLinks(root, home);
    expect(readFileSync(linkPath, 'utf8')).toBe('restored-active-token');
    expect(readFileSync(mcpLinkPath, 'utf8')).toContain('"token":"restored"');
  });

  it('re-links detached regular oauth token files back to the shared host store on restart and sync', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'old-legacy@example.test' }));
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true, id_token_email: 'old-unified@example.test' }));
    writeFileSync(join(shared, 'antigravity-oauth-token-unified-session'), '');

    const root = prepareAntigravityTerminalState({ home, sessionId: 'detached-token' });
    const legacyTarget = join(root, 'antigravity-oauth-token');
    const unifiedTarget = join(root, 'antigravity-oauth-token-unified');
    expect(lstatSync(legacyTarget).isSymbolicLink()).toBe(true);
    expect(lstatSync(unifiedTarget).isSymbolicLink()).toBe(true);

    // Simulate agy refreshing OAuth tokens via atomic temp-file rename inside
    // --app_data_dir, replacing the Botmux symlinks with standalone regular files.
    const legacyTmp = join(root, '.antigravity-oauth-token.refresh');
    const unifiedTmp = join(root, '.antigravity-oauth-token-unified.refresh');
    writeFileSync(legacyTmp, JSON.stringify({ id_token_email: 'stale-legacy@example.test' }), { mode: 0o600 });
    renameSync(legacyTmp, legacyTarget);
    writeFileSync(unifiedTmp, JSON.stringify({ unified: true, id_token_email: 'stale-unified@example.test' }), { mode: 0o600 });
    renameSync(unifiedTmp, unifiedTarget);
    expect(lstatSync(legacyTarget).isFile()).toBe(true);
    expect(lstatSync(unifiedTarget).isFile()).toBe(true);

    // Host switches to a new subscription account.
    writeFileSync(join(shared, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'new-legacy@example.test' }));
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true, id_token_email: 'new-unified@example.test' }));

    // Restarting/re-preparing the same topic store must repair detached regular
    // token files back into relative symlinks pointing at the shared host files.
    prepareAntigravityTerminalState({ home, sessionId: 'detached-token' });
    for (const [name, target, expectedEmail] of [
      ['antigravity-oauth-token', legacyTarget, 'new-legacy@example.test'],
      ['antigravity-oauth-token-unified', unifiedTarget, 'new-unified@example.test'],
    ] as const) {
      expect(lstatSync(target).isSymbolicLink()).toBe(true);
      expect(readlinkSync(target)).toBe(join('..', '..', name));
      expect(readFileSync(target, 'utf8')).toContain(expectedEmail);
    }

    // Detached again later -> syncAntigravityTerminalSharedLinks also repairs it.
    writeFileSync(unifiedTmp, JSON.stringify({ unified: true, id_token_email: 'stale-again@example.test' }), { mode: 0o600 });
    renameSync(unifiedTmp, unifiedTarget);
    expect(lstatSync(unifiedTarget).isFile()).toBe(true);
    syncAntigravityTerminalSharedLinks(root, home);
    expect(lstatSync(unifiedTarget).isSymbolicLink()).toBe(true);
    expect(readlinkSync(unifiedTarget)).toBe(join('..', '..', 'antigravity-oauth-token-unified'));
    expect(readFileSync(unifiedTarget, 'utf8')).toContain('new-unified@example.test');
    expect(readdirSync(root).some(name => name.endsWith('.tmp'))).toBe(false);
  });

  it('preserves a detached oauth token when the host source is gone instead of deleting the only copy', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({
      id_token_email: 'old@example.test',
      token: { access_token: 'AT-OLD', refresh_token: 'RT-OLD', expiry: '2020-01-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    writeFileSync(join(shared, 'antigravity-oauth-token-unified-session'), '');
    const root = prepareAntigravityTerminalState({ home, sessionId: 'detached-logout' });
    const unifiedTarget = join(root, 'antigravity-oauth-token-unified');

    // agy detaches the token via atomic rename; the detached file is the only
    // copy of a freshly rotated credential once the host source is removed.
    const tmp = join(root, '.antigravity-oauth-token-unified.refresh');
    writeFileSync(tmp, JSON.stringify({
      id_token_email: 'old@example.test',
      token: { access_token: 'AT-NEW', refresh_token: 'RT-NEW-ROTATED', expiry: '2099-01-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    renameSync(tmp, unifiedTarget);
    rmSync(join(shared, 'antigravity-oauth-token-unified'));
    rmSync(join(shared, 'antigravity-oauth-token-unified-session'));

    prepareAntigravityTerminalState({ home, sessionId: 'detached-logout' });
    // The isolated credential must survive (master behavior) rather than being
    // unlinked before the account reconciliation can sync it back.
    expect(lstatSync(unifiedTarget).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(unifiedTarget, 'utf8')).token.refresh_token).toBe('RT-NEW-ROTATED');
  });

  it('keeps selector and token consistent across a unified -> legacy flavor switch with a non-empty marker', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({
      id_token_email: 'u@example.test',
      token: { access_token: 'AU', refresh_token: 'RU', expiry: '2099-01-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    writeFileSync(join(shared, 'antigravity-oauth-token-unified-session'), '');
    const root = prepareAntigravityTerminalState({ home, sessionId: 'flavor-nonempty' });
    const unifiedTarget = join(root, 'antigravity-oauth-token-unified');
    const flagTarget = join(root, 'antigravity-oauth-token-unified-session');

    // agy atomically rewrites the token and turns the selector into a non-empty
    // regular marker that the ownership boundary preserves.
    const tokenTmp = join(root, '.u.tmp');
    writeFileSync(tokenTmp, JSON.stringify({
      id_token_email: 'u@example.test',
      token: { access_token: 'AU2', refresh_token: 'RU2', expiry: '2099-02-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    renameSync(tokenTmp, unifiedTarget);
    const flagTmp = join(root, '.flag.tmp');
    writeFileSync(flagTmp, 'non-empty-session-selector');
    renameSync(flagTmp, flagTarget);

    // Host switches flavor: removes unified pair, adds legacy.
    rmSync(join(shared, 'antigravity-oauth-token-unified'));
    rmSync(join(shared, 'antigravity-oauth-token-unified-session'));
    writeFileSync(join(shared, 'antigravity-oauth-token'), JSON.stringify({
      id_token_email: 'l@example.test',
      token: { access_token: 'AL', refresh_token: 'RL', expiry: '2099-01-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    syncAntigravityTerminalSharedLinks(root, home);

    // The preserved non-empty marker keeps selecting unified, so the unified
    // token must still exist (never leave the selector pointing at a missing file).
    const layout = resolveAntigravityCredentialLayoutFromCliDir(root);
    const selected = selectAntigravityTokenPath(layout);
    expect(selected.endsWith('antigravity-oauth-token-unified')).toBe(true);
    expect(existsSync(selected)).toBe(true);
    expect(JSON.parse(readFileSync(unifiedTarget, 'utf8')).token.refresh_token).toBe('RU2');
    expect(lstatSync(join(root, 'antigravity-oauth-token')).isSymbolicLink()).toBe(true);
  });

  it('converges to legacy when the flavor switch removes the empty/botmux unified marker', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({
      id_token_email: 'u@example.test',
      token: { access_token: 'AU', refresh_token: 'RU', expiry: '2099-01-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    writeFileSync(join(shared, 'antigravity-oauth-token-unified-session'), '');
    const root = prepareAntigravityTerminalState({ home, sessionId: 'flavor-empty' });
    const unifiedTarget = join(root, 'antigravity-oauth-token-unified');
    const tokenTmp = join(root, '.u.tmp');
    writeFileSync(tokenTmp, JSON.stringify({
      id_token_email: 'u@example.test',
      token: { access_token: 'AU2', refresh_token: 'RU2', expiry: '2099-02-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    renameSync(tokenTmp, unifiedTarget);

    rmSync(join(shared, 'antigravity-oauth-token-unified'));
    rmSync(join(shared, 'antigravity-oauth-token-unified-session'));
    writeFileSync(join(shared, 'antigravity-oauth-token'), JSON.stringify({
      id_token_email: 'l@example.test',
      token: { access_token: 'AL', refresh_token: 'RL', expiry: '2099-01-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    syncAntigravityTerminalSharedLinks(root, home);

    const layout = resolveAntigravityCredentialLayoutFromCliDir(root);
    const selected = selectAntigravityTokenPath(layout);
    expect(selected.endsWith('antigravity-oauth-token')).toBe(true);
    expect(readFileSync(selected, 'utf8')).toContain('l@example.test');
  });

  it('preserves a newer same-account rotated detached token instead of rolling it back to the host', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({
      id_token_email: 'same@example.test',
      token: { access_token: 'AT-OLD', refresh_token: 'RT-OLD', expiry: '2026-12-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    writeFileSync(join(shared, 'antigravity-oauth-token-unified-session'), '');
    const root = prepareAntigravityTerminalState({ home, sessionId: 'rotate' });
    const unifiedTarget = join(root, 'antigravity-oauth-token-unified');
    const tmp = join(root, '.refresh.tmp');
    writeFileSync(tmp, JSON.stringify({
      id_token_email: 'same@example.test',
      token: { access_token: 'AT-NEW', refresh_token: 'RT-NEW-ROTATED', expiry: '2099-01-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    renameSync(tmp, unifiedTarget);

    prepareAntigravityTerminalState({ home, sessionId: 'rotate' });

    // The newer detached credential is kept as a regular file (not destroyed),
    // and the read-only link layer does not rewrite the host. Locked promotion
    // to host/vault is a separate account-service follow-up.
    expect(lstatSync(unifiedTarget).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(unifiedTarget, 'utf8')).token.refresh_token).toBe('RT-NEW-ROTATED');
    expect(JSON.parse(readFileSync(join(shared, 'antigravity-oauth-token-unified'), 'utf8')).token.refresh_token)
      .toBe('RT-OLD');
  });

  it('preserves a detached rotated token when freshness cannot be compared (missing/invalid expiry)', () => {
    for (const expiry of [undefined, 'not-a-date']) {
      const { home, shared } = fixture();
      writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({
        id_token_email: 'same@example.test',
        token: { access_token: 'AT-HOST', refresh_token: 'RT-NEW', expiry: '2099-01-01T00:00:00+08:00' },
      }), { mode: 0o600 });
      writeFileSync(join(shared, 'antigravity-oauth-token-unified-session'), '');
      const root = prepareAntigravityTerminalState({ home, sessionId: `unknown-expiry-${String(expiry)}` });
      const target = join(root, 'antigravity-oauth-token-unified');
      const detachedToken: Record<string, unknown> = { access_token: 'AT-OLD', refresh_token: 'RT-OLD' };
      if (expiry !== undefined) detachedToken.expiry = expiry;
      const tmp = join(root, '.old.tmp');
      writeFileSync(tmp, JSON.stringify({ id_token_email: 'same@example.test', token: detachedToken }), { mode: 0o600 });
      renameSync(tmp, target);

      prepareAntigravityTerminalState({ home, sessionId: `unknown-expiry-${String(expiry)}` });

      // Order unknown: the old-RT detached file must survive and the host's
      // explicitly newer RT must not be overwritten.
      expect(lstatSync(target).isFile()).toBe(true);
      expect(JSON.parse(readFileSync(target, 'utf8')).token.refresh_token).toBe('RT-OLD');
      expect(JSON.parse(readFileSync(join(shared, 'antigravity-oauth-token-unified'), 'utf8')).token.refresh_token)
        .toBe('RT-NEW');
    }
  });

  it('replaces a detached token when the host switched to a different account', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({
      id_token_email: 'new@example.test',
      token: { access_token: 'AT-NEW', refresh_token: 'RT-NEW', expiry: '2099-01-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    writeFileSync(join(shared, 'antigravity-oauth-token-unified-session'), '');
    const root = prepareAntigravityTerminalState({ home, sessionId: 'switch-acct' });
    const unifiedTarget = join(root, 'antigravity-oauth-token-unified');
    // Isolated detached file still holds the previous account.
    const tmp = join(root, '.old.tmp');
    writeFileSync(tmp, JSON.stringify({
      id_token_email: 'old@example.test',
      token: { access_token: 'AT-OLD', refresh_token: 'RT-OLD', expiry: '2099-01-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    renameSync(tmp, unifiedTarget);

    prepareAntigravityTerminalState({ home, sessionId: 'switch-acct' });

    expect(lstatSync(unifiedTarget).isSymbolicLink()).toBe(true);
    const body = JSON.parse(readFileSync(unifiedTarget, 'utf8'));
    expect(body.id_token_email).toBe('new@example.test');
    expect(body.token.refresh_token).toBe('RT-NEW');
  });

  it('preserves a same-account rotated detached token rather than ordering by access expiry', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token'), JSON.stringify({
      id_token_email: 'same@example.test',
      token: { access_token: 'AT-HOST', refresh_token: 'RT-HOST', expiry: '2099-12-31T00:00:00+08:00' },
    }), { mode: 0o600 });
    const root = prepareAntigravityTerminalState({ home, sessionId: 'older-detached' });
    const legacyTarget = join(root, 'antigravity-oauth-token');
    const tmp = join(root, '.old.tmp');
    writeFileSync(tmp, JSON.stringify({
      id_token_email: 'same@example.test',
      token: { access_token: 'AT-OLD', refresh_token: 'RT-OLD', expiry: '2020-01-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    renameSync(tmp, legacyTarget);

    prepareAntigravityTerminalState({ home, sessionId: 'older-detached' });

    // Access-token expiry is not a durable generation number across different
    // refresh tokens: the detached RT-OLD is preserved instead of being
    // destructively replaced by the host's RT-HOST. Locked reconciliation is a
    // separate follow-up.
    expect(lstatSync(legacyTarget).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(legacyTarget, 'utf8')).token.refresh_token).toBe('RT-OLD');
    expect(JSON.parse(readFileSync(join(shared, 'antigravity-oauth-token'), 'utf8')).token.refresh_token)
      .toBe('RT-HOST');
  });

  it('recovers an orphaned move-aside backup on the next prepare instead of marking ready without the token', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({
      id_token_email: 'same@example.test',
      token: { access_token: 'AT-H', refresh_token: 'RT-HOST', expiry: '2099-01-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    writeFileSync(join(shared, 'antigravity-oauth-token-unified-session'), '');
    const root = prepareAntigravityTerminalState({ home, sessionId: 'crash-backup' });
    const target = join(root, 'antigravity-oauth-token-unified');
    expect(lstatSync(target).isSymbolicLink()).toBe(true);

    // Simulate a crash right after move-aside: target gone, credential in backup.
    const credential = JSON.stringify({
      id_token_email: 'same@example.test',
      token: { access_token: 'AT-D', refresh_token: 'RT-ONLY-COPY', expiry: '2099-02-01T00:00:00+08:00' },
    });
    writeFileSync(join(root, '.antigravity-oauth-token-unified.backup-44444444-4444-4444-8444-444444444444'), credential, { mode: 0o600 });
    rmSync(target, { force: true });

    // Next prepare must recover the backup before linking/ready.
    prepareAntigravityTerminalState({ home, sessionId: 'crash-backup' });
    const backups = readdirSync(root).filter(name => name.startsWith('.antigravity-oauth-token-unified.backup-'));
    expect(backups).toHaveLength(0);
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, 'utf8')).toContain('RT-ONLY-COPY');
  });

  it('preserves an email-less detached token when identity cannot be proven', () => {
    const { home, shared } = fixture();
    // Host and detached both lack email; different RT cannot be classified as
    // a definitive account switch.
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({
      token: { access_token: 'AT-H', refresh_token: 'RT-HOST', expiry: '2099-01-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    writeFileSync(join(shared, 'antigravity-oauth-token-unified-session'), '');
    const root = prepareAntigravityTerminalState({ home, sessionId: 'email-less' });
    const target = join(root, 'antigravity-oauth-token-unified');
    const tmp = join(root, '.d.tmp');
    writeFileSync(tmp, JSON.stringify({
      token: { access_token: 'AT-D', refresh_token: 'RT-DETACHED', expiry: '2099-02-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    renameSync(tmp, target);

    prepareAntigravityTerminalState({ home, sessionId: 'email-less' });

    expect(lstatSync(target).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf8')).token.refresh_token).toBe('RT-DETACHED');
  });

  it('keeps a topic-local login when the host has no token at prepare time', () => {
    const { home } = fixture();
    const root = prepareAntigravityTerminalState({ home, sessionId: 'local-login' });
    const unifiedTarget = join(root, 'antigravity-oauth-token-unified');
    const tmp = join(root, '.login.tmp');
    writeFileSync(tmp, JSON.stringify({
      id_token_email: 'local@example.test',
      token: { access_token: 'AT-LOCAL', refresh_token: 'RT-LOCAL', expiry: '2099-01-01T00:00:00+08:00' },
    }), { mode: 0o600 });
    renameSync(tmp, unifiedTarget);

    prepareAntigravityTerminalState({ home, sessionId: 'local-login' });
    expect(lstatSync(unifiedTarget).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(unifiedTarget, 'utf8')).token.refresh_token).toBe('RT-LOCAL');
  });

  it('preserves foreign symlinks at oauth token names and regular files at non-oauth shared basenames', () => {
    const { home, shared } = fixture();
    writeFileSync(join(shared, 'antigravity-oauth-token-unified'), JSON.stringify({ unified: true, id_token_email: 'host@example.test' }));
    writeFileSync(join(shared, 'settings.json'), '{"theme":"host"}');
    writeFileSync(join(shared, 'mcp_oauth_tokens.json'), '{"host":true}');
    const root = prepareAntigravityTerminalState({ home, sessionId: 'foreign-token-link' });
    const unifiedTarget = join(root, 'antigravity-oauth-token-unified');
    const customToken = join(home, 'custom-oauth-token');
    writeFileSync(customToken, JSON.stringify({ unified: true, id_token_email: 'custom@example.test' }));
    rmSync(unifiedTarget, { force: true });
    symlinkSync(customToken, unifiedTarget);

    // Standalone regular files for non-oauth basenames must not be replaced.
    const settingsTarget = join(root, 'settings.json');
    const mcpTarget = join(root, 'mcp_oauth_tokens.json');
    rmSync(settingsTarget, { force: true });
    rmSync(mcpTarget, { force: true });
    writeFileSync(settingsTarget, '{"theme":"local-override"}');
    writeFileSync(mcpTarget, '{"local":true}');

    prepareAntigravityTerminalState({ home, sessionId: 'foreign-token-link' });
    syncAntigravityTerminalSharedLinks(root, home);

    expect(lstatSync(unifiedTarget).isSymbolicLink()).toBe(true);
    expect(readlinkSync(unifiedTarget)).toBe(customToken);
    expect(readFileSync(unifiedTarget, 'utf8')).toContain('custom@example.test');
    expect(lstatSync(settingsTarget).isFile()).toBe(true);
    expect(readFileSync(settingsTarget, 'utf8')).toBe('{"theme":"local-override"}');
    expect(lstatSync(mcpTarget).isFile()).toBe(true);
    expect(readFileSync(mcpTarget, 'utf8')).toBe('{"local":true}');
  });

  it.each(['../other', '/absolute', '..', 'a/b', 'a\\b', ''])('rejects unsafe topic identities: %s', id => {
    expect(() => antigravityTerminalStateName(id)).toThrow();
  });
});
