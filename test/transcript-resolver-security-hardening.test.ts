import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Control homedir() without relying on vitest-only helpers (keeps bun test & vitest in sync).
vi.mock('node:os', () => {
  const actual = require('node:os') as typeof import('node:os');
  return { ...actual, homedir: vi.fn(() => actual.homedir()) };
});

const mockedSessions = new Map<string, Record<string, unknown>>();
let mockedSessionStoreError: Error | null = null;

vi.mock('../src/services/session-store.js', () => ({
  getSession: (id: string) => {
    if (mockedSessionStoreError) throw mockedSessionStoreError;
    return mockedSessions.get(id);
  },
}));

import { homedir } from 'node:os';
import { config } from '../src/config.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { qoderProjectSlug } from '../src/services/qoder-usage.js';
import {
  __resetTranscriptResolverCacheForTest,
  cachedTranscriptPathLookup,
  getClaudeSessionJsonlPath,
  resolveSessionTranscriptPath,
  resolveSessionTranscriptPaths,
} from '../src/services/transcript-resolver.js';

const APP_ID = 'cli_sec_hardening';

function claudeProjectKey(cwd: string): string {
  return realpathSync(cwd).replace(/[^A-Za-z0-9-]/g, '-');
}

function writeScratchMeta(dataDir: string, sessionId: string, mappings: Array<{ from: string; to: string }>): void {
  const sandboxDir = join(dataDir, 'sandboxes', sessionId);
  mkdirSync(sandboxDir, { recursive: true });
  writeFileSync(join(sandboxDir, 'scratch.json'), JSON.stringify({ mappings }));
}

function writeCodexRollout(
  codexHome: string,
  sid: string,
  opts: { year?: string; month?: string; day?: string; hour?: string; minute?: string; second?: string } = {},
): string {
  const year = opts.year ?? '2026';
  const month = opts.month ?? '07';
  const day = opts.day ?? '29';
  const hour = opts.hour ?? '12';
  const minute = opts.minute ?? '00';
  const second = opts.second ?? '00';
  const dir = join(codexHome, 'sessions', year, month, day);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-${year}-${month}-${day}T${hour}-${minute}-${second}-${sid}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: sid } }) + '\n');
  return file;
}

describe('transcript-resolver security hardening', () => {
  let base: string;
  let fakeHome: string;
  let workDir: string;
  let savedDataDir: string;
  let savedSessionDataDir: string | undefined;
  let savedCodexHome: string | undefined;
  let savedAtomcodeHome: string | undefined;
  let savedQoderConfigDir: string | undefined;
  let savedGrokHome: string | undefined;
  const chmodCleanup: string[] = [];

  beforeEach(() => {
    savedDataDir = config.session.dataDir;
    savedSessionDataDir = process.env.SESSION_DATA_DIR;
    savedCodexHome = process.env.CODEX_HOME;
    savedAtomcodeHome = process.env.ATOMCODE_HOME;
    savedQoderConfigDir = process.env.QODER_CONFIG_DIR;
    savedGrokHome = process.env.GROK_HOME;

    delete process.env.CODEX_HOME;
    delete process.env.ATOMCODE_HOME;
    delete process.env.QODER_CONFIG_DIR;
    delete process.env.GROK_HOME;

    mockedSessions.clear();
    mockedSessionStoreError = null;
    __resetTranscriptResolverCacheForTest();

    const shortRoot = process.platform !== 'win32' && tmpdir().length > 32 ? '/tmp' : tmpdir();
    base = realpathSync(mkdtempSync(join(shortRoot, 'bmx-trsec-')));
    fakeHome = join(base, 'home');
    workDir = join(base, 'work');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    vi.mocked(homedir).mockReturnValue(fakeHome);
    config.session.dataDir = join(base, '.botmux', 'data');
    process.env.SESSION_DATA_DIR = config.session.dataDir;
  });

  afterEach(() => {
    for (const dir of chmodCleanup.splice(0)) {
      try { chmodSync(dir, 0o755); } catch { /* best effort */ }
    }
    vi.restoreAllMocks();
    mockedSessions.clear();
    mockedSessionStoreError = null;
    __resetTranscriptResolverCacheForTest();

    config.session.dataDir = savedDataDir;
    if (savedSessionDataDir === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = savedSessionDataDir;
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedCodexHome;
    if (savedAtomcodeHome === undefined) delete process.env.ATOMCODE_HOME;
    else process.env.ATOMCODE_HOME = savedAtomcodeHome;
    if (savedQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
    else process.env.QODER_CONFIG_DIR = savedQoderConfigDir;
    if (savedGrokHome === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = savedGrokHome;

    rmSync(base, { recursive: true, force: true });
  });

  describe('Claude path traversal and long-slug symlink defense', () => {
    it('rejects traversal and unsafe sessionId values in both follow and noFollow modes', () => {
      const dataDir = join(fakeHome, '.claude');
      const otherProject = join(dataDir, 'projects', 'other-project');
      const currentProject = join(dataDir, 'projects', claudeProjectKey(workDir));
      mkdirSync(otherProject, { recursive: true });
      mkdirSync(currentProject, { recursive: true });

      writeFileSync(join(otherProject, 'secret.jsonl'), '{"secret":true}\n');
      writeFileSync(join(dataDir, 'outside.jsonl'), '{"outside":true}\n');
      writeFileSync(join(currentProject, 'nested-target.jsonl'), '{"ok":true}\n');
      mkdirSync(join(currentProject, 'sub'), { recursive: true });
      writeFileSync(join(currentProject, 'sub', 'child.jsonl'), '{"child":true}\n');

      const unsafeIds = [
        '../other-project/secret',
        '../../outside',
        'sub/child',
        'sub\\child',
        'nested-target\0',
        '..',
        '.',
        '',
        'a'.repeat(256),
      ];

      for (const badId of unsafeIds) {
        expect(getClaudeSessionJsonlPath(badId, workDir, dataDir)).toBeNull();
        expect(getClaudeSessionJsonlPath(badId, workDir, dataDir, { noFollow: true })).toBeNull();
        expect(resolveSessionTranscriptPath({
          cliId: 'claude-code',
          sessionId: 'safe-botmux-session',
          cliSessionId: badId || undefined,
          cwd: workDir,
        })).toBeNull();
      }

      // Legitimate UUID and synthetic sessionIds keep working.
      const uuid = '12345678-1234-4123-8123-123456789abc';
      const expected = join(currentProject, `${uuid}.jsonl`);
      writeFileSync(expected, '{}');
      expect(getClaudeSessionJsonlPath(uuid, workDir, dataDir)).toBe(expected);
      expect(getClaudeSessionJsonlPath(uuid, workDir, dataDir, { noFollow: true })).toBe(expected);
    });

    it('blocks symlinked dataDir and symlinked long-slug project dirs in noFollow mode while ignoring decoy symlinks', () => {
      const longCwd = '/' + 'a'.repeat(240);
      const slug = longCwd.replace(/[^A-Za-z0-9-]/g, '-');
      const prefix = slug.slice(0, 200);
      const sid = '01234567-89ab-4def-8123-456789abcdef';

      // Case 1: dataDir itself is a symlink to an external tree with a real long-slug transcript.
      const externalDataDir = join(base, 'ext-claude');
      const extBucket = join(externalDataDir, 'projects', `${prefix}-real01`);
      mkdirSync(extBucket, { recursive: true });
      writeFileSync(join(extBucket, `${sid}.jsonl`), '{}');

      const symlinkedDataDir = join(base, 'linked-claude');
      symlinkSync(externalDataDir, symlinkedDataDir, 'dir');
      expect(getClaudeSessionJsonlPath(sid, longCwd, symlinkedDataDir, { noFollow: true })).toBeNull();

      // Case 2: real dataDir/projects, but matching long-slug dir is a symlink outside.
      const botClaude = join(base, 'bot-claude');
      const botProjects = join(botClaude, 'projects');
      mkdirSync(botProjects, { recursive: true });
      symlinkSync(extBucket, join(botProjects, `${prefix}-evil01`), 'dir');
      expect(getClaudeSessionJsonlPath(sid, longCwd, botClaude, { noFollow: true })).toBeNull();

      // Case 3: decoy symlink directory AND decoy symlink leaf must NOT poison the unique hit of a genuine dir.
      const decoyLeafDir = join(botProjects, `${prefix}-decoy2`);
      mkdirSync(decoyLeafDir, { recursive: true });
      symlinkSync(join(extBucket, `${sid}.jsonl`), join(decoyLeafDir, `${sid}.jsonl`), 'file');

      const legitDir = join(botProjects, `${prefix}-legit3`);
      mkdirSync(legitDir, { recursive: true });
      const legitFile = join(legitDir, `${sid}.jsonl`);
      writeFileSync(legitFile, '{}');

      expect(getClaudeSessionJsonlPath(sid, longCwd, botClaude, { noFollow: true })).toBe(legitFile);
    });
  });

  describe('writable-tree symlink enforcement for atomcode, qodercli, and codex', () => {
    it('rejects atomcode scratch escape when an ancestor directory under writableTreeRoot is a symlink', () => {
      const sid = 'atom-scratch-1';
      const nativeId = '768dcd96-0438-470a-a4f8-557d90bf450b';
      const hostAtomcode = join(base, 'host-atomcode');
      const hostBucket = join(hostAtomcode, 'sessions', 'bucket-host');
      mkdirSync(hostBucket, { recursive: true });
      writeFileSync(join(hostBucket, `${nativeId}.index`), JSON.stringify({ v: 1, id: nativeId, working_dir: workDir }));

      process.env.ATOMCODE_HOME = hostAtomcode;
      const merged = join(config.session.dataDir, 'sandboxes', sid, 'merged');
      writeScratchMeta(config.session.dataDir, sid, [{ from: '/', to: merged }]);
      mockedSessions.set(sid, { larkAppId: APP_ID, sandbox: 'scratch' });

      const scratchAtomcode = join(merged, hostAtomcode);
      const scratchBucket = join(scratchAtomcode, 'sessions', 'bucket-scratch');
      mkdirSync(scratchBucket, { recursive: true });
      const scratchIndex = join(scratchBucket, `${nativeId}.index`);
      writeFileSync(scratchIndex, JSON.stringify({ v: 1, id: nativeId, working_dir: join(merged, workDir) }));

      const query = {
        cliId: 'atomcode' as const,
        sessionId: sid,
        cliSessionId: `acp-${nativeId}`,
        cwd: workDir,
        larkAppId: APP_ID,
        fresh: true,
      };
      expect(resolveSessionTranscriptPath(query)).toEqual({
        path: scratchIndex,
        kind: 'atomcode',
        writableTreeRoot: merged,
      });

      // Replace <merged>/<hostAtomcode> (parent of sessions/) with a symlink to the host dir.
      rmSync(scratchAtomcode, { recursive: true, force: true });
      symlinkSync(hostAtomcode, scratchAtomcode, 'dir');

      expect(resolveSessionTranscriptPath(query)).toBeNull();
    });

    it('rejects qodercli scratch and BOT_HOME escapes when intermediate directories become symlinks', () => {
      const qoderSid = 'f1e2d3c4-5b6a-4789-8abc-def012345678';
      const hostQoder = join(base, 'host-qoder');
      const hostSlugDir = join(hostQoder, 'projects', qoderProjectSlug(workDir));
      mkdirSync(hostSlugDir, { recursive: true });
      writeFileSync(join(hostSlugDir, `${qoderSid}.jsonl`), '{}\n');
      process.env.QODER_CONFIG_DIR = hostQoder;

      // Part A: scratch view intermediate symlink.
      const scratchSid = 'qoder-scratch-1';
      const merged = join(config.session.dataDir, 'sandboxes', scratchSid, 'merged');
      writeScratchMeta(config.session.dataDir, scratchSid, [{ from: '/', to: merged }]);
      mockedSessions.set(scratchSid, { larkAppId: APP_ID, sandbox: 'scratch' });

      const scratchQoder = join(merged, hostQoder);
      const scratchSlugDir = join(scratchQoder, 'projects', qoderProjectSlug(workDir));
      mkdirSync(scratchSlugDir, { recursive: true });
      const scratchJsonl = join(scratchSlugDir, `${qoderSid}.jsonl`);
      writeFileSync(scratchJsonl, '{}\n');

      const scratchQuery = {
        cliId: 'qodercli' as const,
        sessionId: scratchSid,
        cliSessionId: qoderSid,
        cwd: workDir,
        larkAppId: APP_ID,
        fresh: true,
      };
      expect(resolveSessionTranscriptPath(scratchQuery)).toEqual({
        path: scratchJsonl,
        kind: 'qoder-jsonl',
        writableTreeRoot: merged,
      });

      rmSync(scratchQoder, { recursive: true, force: true });
      symlinkSync(hostQoder, scratchQoder, 'dir');
      expect(resolveSessionTranscriptPath(scratchQuery)).toBeNull();

      // Part B: BOT_HOME symlink escape.
      const emptyHostQoder = join(base, 'empty-host-qoder');
      mkdirSync(emptyHostQoder, { recursive: true });
      process.env.QODER_CONFIG_DIR = emptyHostQoder;

      const botQoder = join(base, '.botmux', 'bots', APP_ID, 'qoder');
      const botProjects = join(botQoder, 'projects');
      mkdirSync(botProjects, { recursive: true });
      symlinkSync(hostSlugDir, join(botProjects, qoderProjectSlug(workDir)), 'dir');

      expect(resolveSessionTranscriptPath({
        cliId: 'qodercli',
        sessionId: 'qoder-bothome-sym',
        cliSessionId: qoderSid,
        cwd: workDir,
        larkAppId: APP_ID,
        fresh: true,
      })).toBeNull();
    });

    it('degrades gracefully when getSession throws in codex branch', () => {
      const sid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const codexHome = join(base, 'codex-fallback');
      process.env.CODEX_HOME = codexHome;
      const expected = writeCodexRollout(codexHome, sid);

      mockedSessionStoreError = new Error('session store unreadable');
      expect(resolveSessionTranscriptPath({
        cliId: 'codex',
        sessionId: 'broken-store-session',
        cliSessionId: sid,
        fresh: true,
      })).toEqual({
        path: expected,
        kind: 'codex',
      });
    });

    it('maps codex frozenHome and cliInstanceBinding into scratch views and rejects symlinks escaping scratch', () => {
      const sid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const hostFrozen = join(base, 'codex-frozen-host');
      const hostBinding = join(base, 'codex-binding-host');
      writeCodexRollout(hostFrozen, sid);
      writeCodexRollout(hostBinding, sid);

      // Frozen home under scratch.
      const frozenSid = 'codex-scratch-frozen';
      const frozenMerged = join(config.session.dataDir, 'sandboxes', frozenSid, 'merged');
      writeScratchMeta(config.session.dataDir, frozenSid, [{ from: '/', to: frozenMerged }]);
      mockedSessions.set(frozenSid, {
        larkAppId: APP_ID,
        sandbox: 'scratch',
        cliConfigDir: hostFrozen,
      });

      const scratchFrozenHome = join(frozenMerged, hostFrozen);
      const scratchFrozenRollout = writeCodexRollout(scratchFrozenHome, sid);

      const frozenQuery = {
        cliId: 'codex' as const,
        sessionId: frozenSid,
        cliSessionId: sid,
        larkAppId: APP_ID,
        fresh: true,
      };
      expect(resolveSessionTranscriptPath(frozenQuery)).toEqual({
        path: scratchFrozenRollout,
        kind: 'codex',
        writableTreeRoot: frozenMerged,
      });

      // Replace scratch frozen home with a symlink pointing to the host copy -> must fail closed.
      rmSync(scratchFrozenHome, { recursive: true, force: true });
      symlinkSync(hostFrozen, scratchFrozenHome, 'dir');
      expect(resolveSessionTranscriptPath(frozenQuery)).toBeNull();

      // Legacy cliInstanceBinding under scratch (noFollow must still be enforced for scratch).
      const bindingSid = 'codex-scratch-binding';
      const bindingMerged = join(config.session.dataDir, 'sandboxes', bindingSid, 'merged');
      writeScratchMeta(config.session.dataDir, bindingSid, [{ from: '/', to: bindingMerged }]);
      mockedSessions.set(bindingSid, {
        larkAppId: APP_ID,
        sandbox: 'scratch',
        cliInstanceBinding: {
          cliId: 'codex',
          instanceId: 'legacy-1',
          codexHome: hostBinding,
          source: 'legacy',
        },
      });

      const scratchBindingHome = join(bindingMerged, hostBinding);
      const scratchBindingRollout = writeCodexRollout(scratchBindingHome, sid);
      const bindingQuery = {
        cliId: 'codex' as const,
        sessionId: bindingSid,
        cliSessionId: sid,
        larkAppId: APP_ID,
        fresh: true,
      };
      expect(resolveSessionTranscriptPath(bindingQuery)).toEqual({
        path: scratchBindingRollout,
        kind: 'codex',
        writableTreeRoot: bindingMerged,
      });

      rmSync(scratchBindingHome, { recursive: true, force: true });
      symlinkSync(hostBinding, scratchBindingHome, 'dir');
      expect(resolveSessionTranscriptPath(bindingQuery)).toBeNull();
    });
  });

  describe('cache isolation, stale-hit refresh, anti-thrashing, and LRU eviction', () => {
    it('isolates cursor and grok cache entries across scratch and host sessions sharing the same cliSessionId', () => {
      const sharedSid = '11111111-2222-4333-8444-555555555555';

      // Set up Cursor host transcript + two distinct scratch overlays.
      const hostCursorFile = join(
        fakeHome,
        '.cursor',
        'projects',
        'proj-a',
        'agent-transcripts',
        sharedSid,
        `${sharedSid}.jsonl`,
      );
      mkdirSync(join(fakeHome, '.cursor', 'projects', 'proj-a', 'agent-transcripts', sharedSid), { recursive: true });
      writeFileSync(hostCursorFile, '{}\n');

      const mergedA = join(config.session.dataDir, 'sandboxes', 'sess-a', 'merged');
      const mergedC = join(config.session.dataDir, 'sandboxes', 'sess-c', 'merged');
      writeScratchMeta(config.session.dataDir, 'sess-a', [{ from: '/', to: mergedA }]);
      writeScratchMeta(config.session.dataDir, 'sess-c', [{ from: '/', to: mergedC }]);
      mockedSessions.set('sess-a', { larkAppId: APP_ID, sandbox: 'scratch' });
      mockedSessions.set('sess-c', { larkAppId: APP_ID, sandbox: 'scratch' });

      const cursorA = join(mergedA, hostCursorFile);
      const cursorC = join(mergedC, hostCursorFile);
      mkdirSync(join(mergedA, fakeHome, '.cursor', 'projects', 'proj-a', 'agent-transcripts', sharedSid), { recursive: true });
      mkdirSync(join(mergedC, fakeHome, '.cursor', 'projects', 'proj-a', 'agent-transcripts', sharedSid), { recursive: true });
      writeFileSync(cursorA, '{}\n');
      writeFileSync(cursorC, '{}\n');

      // Warm scratch session A first.
      expect(resolveSessionTranscriptPath({ cliId: 'cursor', sessionId: 'sess-a', cliSessionId: sharedSid }))
        .toEqual({ path: cursorA, kind: 'cursor', writableTreeRoot: mergedA });
      // Host session B must NOT receive A's scratch path.
      expect(resolveSessionTranscriptPath({ cliId: 'cursor', sessionId: 'sess-b', cliSessionId: sharedSid }))
        .toEqual({ path: hostCursorFile, kind: 'cursor' });
      // Scratch session C must receive C's own scratch path, not fail on A's path.
      expect(resolveSessionTranscriptPath({ cliId: 'cursor', sessionId: 'sess-c', cliSessionId: sharedSid }))
        .toEqual({ path: cursorC, kind: 'cursor', writableTreeRoot: mergedC });

      // Same isolation check for Grok.
      const grokHome = join(base, 'grok-home');
      process.env.GROK_HOME = grokHome;
      const hostGrokFile = join(grokHome, 'sessions', encodeURIComponent(workDir), sharedSid, 'updates.jsonl');
      mkdirSync(join(grokHome, 'sessions', encodeURIComponent(workDir), sharedSid), { recursive: true });
      writeFileSync(hostGrokFile, '{}\n');

      const grokA = join(mergedA, hostGrokFile);
      const grokC = join(mergedC, hostGrokFile);
      mkdirSync(join(mergedA, grokHome, 'sessions', encodeURIComponent(workDir), sharedSid), { recursive: true });
      mkdirSync(join(mergedC, grokHome, 'sessions', encodeURIComponent(workDir), sharedSid), { recursive: true });
      writeFileSync(grokA, '{}\n');
      writeFileSync(grokC, '{}\n');

      expect(resolveSessionTranscriptPath({ cliId: 'grok', sessionId: 'sess-a', cliSessionId: sharedSid, cwd: workDir }))
        .toEqual({ path: grokA, kind: 'grok', writableTreeRoot: mergedA });
      expect(resolveSessionTranscriptPath({ cliId: 'grok', sessionId: 'sess-b', cliSessionId: sharedSid, cwd: workDir }))
        .toEqual({ path: hostGrokFile, kind: 'grok' });
      expect(resolveSessionTranscriptPath({ cliId: 'grok', sessionId: 'sess-c', cliSessionId: sharedSid, cwd: workDir }))
        .toEqual({ path: grokC, kind: 'grok', writableTreeRoot: mergedC });
    });

    it('refreshes stale or rotated cursor, grok, and pi cached paths when files disappear or fresh=true is requested', () => {
      const chatId = '22222222-3333-4444-8555-666666666666';

      // Cursor: file moves from proj-1 to proj-2.
      const cursorOldDir = join(fakeHome, '.cursor', 'projects', 'proj-1', 'agent-transcripts', chatId);
      const cursorOld = join(cursorOldDir, `${chatId}.jsonl`);
      mkdirSync(cursorOldDir, { recursive: true });
      writeFileSync(cursorOld, '{}\n');

      const cursorQuery = { cliId: 'cursor' as const, sessionId: 'cursor-rotate', cliSessionId: chatId };
      expect(resolveSessionTranscriptPath(cursorQuery)?.path).toBe(cursorOld);

      const cursorNewDir = join(fakeHome, '.cursor', 'projects', 'proj-2', 'agent-transcripts', chatId);
      const cursorNew = join(cursorNewDir, `${chatId}.jsonl`);
      mkdirSync(cursorNewDir, { recursive: true });
      writeFileSync(cursorNew, '{}\n');
      unlinkSync(cursorOld);

      // Even non-fresh call detects deleted file and refreshes to new path.
      expect(resolveSessionTranscriptPath(cursorQuery)?.path).toBe(cursorNew);
      // Deleting the new file too yields null instead of returning a dead cached path.
      unlinkSync(cursorNew);
      expect(resolveSessionTranscriptPath({ ...cursorQuery, fresh: true })).toBeNull();

      // Grok: file deleted and recreated in another bucket.
      const grokHome = join(base, 'grok-rotate');
      process.env.GROK_HOME = grokHome;
      const grokOldDir = join(grokHome, 'sessions', encodeURIComponent(workDir), chatId);
      const grokOld = join(grokOldDir, 'updates.jsonl');
      mkdirSync(grokOldDir, { recursive: true });
      writeFileSync(grokOld, '{}\n');

      const grokQuery = { cliId: 'grok' as const, sessionId: 'grok-rotate', cliSessionId: chatId, cwd: workDir };
      expect(resolveSessionTranscriptPath(grokQuery)?.path).toBe(grokOld);

      unlinkSync(grokOld);
      const grokFallbackDir = join(grokHome, 'sessions', 'other-bucket', chatId);
      const grokFallback = join(grokFallbackDir, 'updates.jsonl');
      mkdirSync(grokFallbackDir, { recursive: true });
      writeFileSync(grokFallback, '{}\n');
      expect(resolveSessionTranscriptPath({ ...grokQuery, fresh: true })?.path).toBe(grokFallback);

      // Pi: saved profile directory rotates while old file stays on disk -> fresh=true refreshes.
      const piSessionId = '33333333-3333-4333-8333-333333333333';
      const piCliSid = '44444444-4444-4444-8444-444444444444';
      const profile1 = join(base, 'pi-profile-1');
      const profile2 = join(base, 'pi-profile-2');
      mkdirSync(join(config.session.dataDir, 'sessions'), { recursive: true });
      mkdirSync(profile1, { recursive: true });
      mkdirSync(profile2, { recursive: true });
      const piFile1 = join(profile1, `2026-12-03T01-00-00-000Z_${piCliSid}.jsonl`);
      const piFile2 = join(profile2, `2026-12-03T02-00-00-000Z_${piCliSid}.jsonl`);
      writeFileSync(piFile1, JSON.stringify({ type: 'session', id: piCliSid, cwd: workDir }) + '\n');
      writeFileSync(piFile2, JSON.stringify({ type: 'session', id: piCliSid, cwd: workDir }) + '\n');
      writeFileSync(join(config.session.dataDir, 'sessions', `${piSessionId}.pi-transcript-dir`), JSON.stringify(profile1));

      const piQuery = { cliId: 'pi' as const, sessionId: piSessionId, cliSessionId: piCliSid, cwd: workDir };
      expect(resolveSessionTranscriptPath(piQuery)?.path).toBe(piFile1);

      // Delete piFile1 while keeping profile1 dir -> stale hit must refresh to null.
      unlinkSync(piFile1);
      expect(resolveSessionTranscriptPath(piQuery)).toBeNull();
      // Point saved profile to profile2 and request fresh=true -> immediately resolves piFile2.
      writeFileSync(join(config.session.dataDir, 'sessions', `${piSessionId}.pi-transcript-dir`), JSON.stringify(profile2));
      expect(resolveSessionTranscriptPath({ ...piQuery, fresh: true })?.path).toBe(piFile2);
    });

    it('caches invalid symlink candidates as misses in codex and atomcode so non-fresh polling backs off instead of thrashing', () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);

      // Codex BOT_HOME symlink candidate.
      const codexSid = '55555555-5555-4555-8555-555555555555';
      const outsideCodex = join(base, 'outside-codex');
      const outsideRollout = writeCodexRollout(outsideCodex, codexSid);

      const botCodexDay = join(base, '.botmux', 'bots', APP_ID, 'codex', 'sessions', '2026', '07', '29');
      mkdirSync(botCodexDay, { recursive: true });
      const botCodexLeaf = join(botCodexDay, `rollout-2026-07-29T12-00-00-${codexSid}.jsonl`);
      symlinkSync(outsideRollout, botCodexLeaf, 'file');

      const codexQuery = {
        cliId: 'codex' as const,
        sessionId: 'codex-thrash-check',
        cliSessionId: codexSid,
        larkAppId: APP_ID,
      };
      expect(resolveSessionTranscriptPath(codexQuery)).toBeNull();

      // Immediately replace the symlink with a real file: within the 30s miss window,
      // a non-fresh poll must stay on the cached miss (proving no repeated disk scan).
      unlinkSync(botCodexLeaf);
      writeFileSync(botCodexLeaf, JSON.stringify({ type: 'session_meta', payload: { id: codexSid } }) + '\n');
      clock.mockReturnValue(101_000);
      expect(resolveSessionTranscriptPath(codexQuery)).toBeNull();

      // Once the miss window expires (or fresh=true), the real file is picked up.
      clock.mockReturnValue(130_001);
      expect(resolveSessionTranscriptPath(codexQuery)?.path).toBe(botCodexLeaf);

      // AtomCode BOT_HOME symlink candidate.
      clock.mockReturnValue(200_000);
      const nativeId = 'atom-thrash-1';
      const outsideAtom = join(base, 'outside-atom');
      mkdirSync(outsideAtom, { recursive: true });
      const outsideIndex = join(outsideAtom, `${nativeId}.index`);
      writeFileSync(outsideIndex, JSON.stringify({ v: 1, id: nativeId, working_dir: workDir }));

      const botAtomBucket = join(base, '.botmux', 'bots', APP_ID, 'atomcode', 'sessions', 'bucket-1');
      mkdirSync(botAtomBucket, { recursive: true });
      const botAtomLeaf = join(botAtomBucket, `${nativeId}.index`);
      symlinkSync(outsideIndex, botAtomLeaf, 'file');

      const atomQuery = {
        cliId: 'atomcode' as const,
        sessionId: 'atom-thrash-check',
        cliSessionId: `acp-${nativeId}`,
        cwd: workDir,
        larkAppId: APP_ID,
      };
      expect(resolveSessionTranscriptPath(atomQuery)).toBeNull();

      unlinkSync(botAtomLeaf);
      writeFileSync(botAtomLeaf, JSON.stringify({ v: 1, id: nativeId, working_dir: workDir }));
      clock.mockReturnValue(201_000);
      expect(resolveSessionTranscriptPath(atomQuery)).toBeNull();

      expect(resolveSessionTranscriptPath({ ...atomQuery, fresh: true })?.path).toBe(botAtomLeaf);
    });

    it('evicts the least-recently-used entry instead of the oldest inserted hot key', () => {
      const calls = new Map<string, number>();
      const run = (key: string) => cachedTranscriptPathLookup(key, null, () => {
        calls.set(key, (calls.get(key) ?? 0) + 1);
        return `/path/${key}`;
      });

      for (let i = 0; i < 1024; i++) {
        expect(run(`k${i}`)).toBe(`/path/k${i}`);
      }
      // Touch k0 so it moves to the most-recently-used position; k1 is now the LRU victim.
      expect(run('k0')).toBe('/path/k0');
      expect(calls.get('k0')).toBe(1);

      // Inserting k1024 evicts k1, keeping hot k0 cached.
      expect(run('k1024')).toBe('/path/k1024');
      expect(run('k0')).toBe('/path/k0');
      expect(calls.get('k0')).toBe(1);

      expect(run('k1')).toBe('/path/k1');
      expect(calls.get('k1')).toBe(2);
    });
  });

  describe('resolveSessionTranscriptPaths continuation scan hardening', () => {
    it('fails closed when dirname(year) escapes above current.writableTreeRoot', () => {
      const sid = '66666666-6666-4666-8666-666666666666';
      const sessionId = 'codex-escape-root';
      const hostCodex = join(base, 'codex-escape-host');
      process.env.CODEX_HOME = hostCodex;

      const merged = join(config.session.dataDir, 'sandboxes', sessionId, 'merged');
      const scratchCodex = join(merged, hostCodex);
      const subViewRoot = join(scratchCodex, 'sessions', '2026', '01');
      // Two mappings: the longer sub-view root covers 2026/01/*, so writableTreeRoot
      // is .../sessions/2026/01 while dirname(year) is .../sessions (outside writableTreeRoot).
      writeScratchMeta(config.session.dataDir, sessionId, [
        { from: '/', to: merged },
        { from: '/sub-view-placeholder', to: subViewRoot },
      ]);
      mockedSessions.set(sessionId, { larkAppId: APP_ID, sandbox: 'scratch' });

      // Outside-writableTreeRoot earlier sibling that must NOT be scanned or returned.
      writeCodexRollout(scratchCodex, sid, { year: '2025', month: '12', day: '31', hour: '10' });
      const current = writeCodexRollout(scratchCodex, sid, { year: '2026', month: '01', day: '02', hour: '10' });

      expect(resolveSessionTranscriptPaths({
        cliId: 'codex',
        sessionId,
        cliSessionId: sid,
        larkAppId: APP_ID,
      })).toEqual([current]);
    });

    it('excludes symlinked sibling date dirs and symlinked rollout files from continuation chains', () => {
      const sid = '77777777-7777-4777-8777-777777777777';
      const codexHome = join(base, 'codex-sym-cont');
      const outsideCodex = join(base, 'codex-sym-outside');
      process.env.CODEX_HOME = codexHome;

      const outsideDayDirRollout = writeCodexRollout(outsideCodex, sid, { year: '2026', month: '01', day: '01', hour: '08' });
      const outsideLeafRollout = writeCodexRollout(outsideCodex, sid, { year: '2026', month: '01', day: '02', hour: '09' });

      const realEarlier = writeCodexRollout(codexHome, sid, { year: '2026', month: '01', day: '02', hour: '10' });
      const current = writeCodexRollout(codexHome, sid, { year: '2026', month: '01', day: '03', hour: '12' });

      // Symlinked sibling day directory + symlinked sibling leaf file.
      symlinkSync(
        join(outsideCodex, 'sessions', '2026', '01', '01'),
        join(codexHome, 'sessions', '2026', '01', '01'),
        'dir',
      );
      symlinkSync(
        outsideLeafRollout,
        join(codexHome, 'sessions', '2026', '01', '02', `rollout-2026-01-02T09-00-00-${sid}.jsonl`),
        'file',
      );
      expect(outsideDayDirRollout).toBeTruthy();

      expect(resolveSessionTranscriptPaths({
        cliId: 'codex',
        sessionId: 'codex-sym-cont-session',
        cliSessionId: sid,
      })).toEqual([realEarlier, current]);
    });

    it.skipIf(process.getuid?.() === 0)(
      'isolates per-directory read errors so one unreadable sibling date dir does not discard earlier continuations',
      () => {
        const sid = '88888888-8888-4888-8888-888888888888';
        const codexHome = join(base, 'codex-eacces-cont');
        process.env.CODEX_HOME = codexHome;

        const day1 = writeCodexRollout(codexHome, sid, { year: '2026', month: '01', day: '01', hour: '10' });
        const blockedDayDir = join(codexHome, 'sessions', '2026', '01', '02');
        mkdirSync(blockedDayDir, { recursive: true });
        writeCodexRollout(codexHome, sid, { year: '2026', month: '01', day: '02', hour: '10' });
        const day3 = writeCodexRollout(codexHome, sid, { year: '2026', month: '01', day: '03', hour: '10' });
        // Index day3 in state_5.sqlite so single-path resolution succeeds and exercises
        // resolveSessionTranscriptPaths's sibling directory walk directly.
        const db = openDatabaseSyncOrThrow(join(codexHome, 'state_5.sqlite'));
        try {
          db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
          db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(sid, day3);
        } finally {
          db.close();
        }

        chmodSync(blockedDayDir, 0o000);
        chmodCleanup.push(blockedDayDir);

        expect(resolveSessionTranscriptPaths({
          cliId: 'codex',
          sessionId: 'codex-eacces-session',
          cliSessionId: sid,
        })).toEqual([day1, day3]);
      },
    );

    it('caps continuation header checks so large sibling trees stay bounded and always preserve current.path', () => {
      const sid = '99999999-9999-4999-8999-999999999999';
      const codexHome = join(base, 'codex-bounded-cont');
      process.env.CODEX_HOME = codexHome;

      // Create 270 valid earlier rollouts across 5 hours on 2026/01/01 (exceeds the 256 header-check budget).
      const earlierDir = join(codexHome, 'sessions', '2026', '01', '01');
      mkdirSync(earlierDir, { recursive: true });
      const headerLine = JSON.stringify({ type: 'session_meta', payload: { id: sid } }) + '\n';
      for (let i = 0; i < 270; i++) {
        const hour = String(Math.floor(i / 60)).padStart(2, '0');
        const minute = String(i % 60).padStart(2, '0');
        writeFileSync(
          join(earlierDir, `rollout-2026-01-01T${hour}-${minute}-00-${sid}.jsonl`),
          headerLine,
        );
      }
      const current = writeCodexRollout(codexHome, sid, { year: '2026', month: '01', day: '02', hour: '12' });

      const result = resolveSessionTranscriptPaths({
        cliId: 'codex',
        sessionId: 'codex-bounded-session',
        cliSessionId: sid,
      });

      expect(result[result.length - 1]).toBe(current);
      expect(result.length).toBeLessThanOrEqual(257);
      expect(result.length).toBeGreaterThan(1);
    });
  });
});
