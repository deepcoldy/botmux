import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAtomcodeAdapter } from '../src/adapters/cli/atomcode.js';
import {
  atomcodeResumeTargetExists,
  atomcodeWorkingDirsMatch,
  discoverAtomcodeSessions,
  parseAtomcodeWireSessionId,
  shouldSkipScratchResumeProbe,
} from '../src/services/atomcode-sessions.js';
import { collectAdoptCandidates } from '../src/services/adopt-picker.js';
import { resolveAtomcodeAdoptEnv } from '../src/core/session-env-resolve.js';
import { assistantUserHome, assistantWorkDir } from '../src/core/assistant-mode.js';
import { isIsolatedResumeImportTargetUnavailable } from '../src/core/command-handler.js';
import { GOAL_COMMAND_OBJECTIVE } from '../src/workflows/v3/contract.js';

const NATIVE_ID = '768dcd96-0438-470a-a4f8-557d90bf450b';
const WIRE_ID = `acp-${NATIVE_ID}`;
const BUCKET = '1df654cc66e2728f';

let root: string;
let workDir: string;
let otherDir: string;
let prevAtomcodeHome: string | undefined;

function writeAtomcodeSession(opts: {
  home?: string;
  bucket?: string;
  nativeId?: string;
  workingDir?: string;
  indexOverrides?: Record<string, unknown>;
  indexRaw?: string;
  omitIndex?: boolean;
  omitEvents?: boolean;
  eventsRaw?: string;
  userMessages?: string[];
  headerId?: unknown;
  headerVersion?: unknown;
} = {}) {
  const home = opts.home ?? root;
  const bucket = opts.bucket ?? BUCKET;
  const nativeId = opts.nativeId ?? NATIVE_ID;
  const cwd = opts.workingDir ?? workDir;
  const bucketDir = join(home, 'sessions', bucket);
  mkdirSync(bucketDir, { recursive: true });

  const indexPath = join(bucketDir, `${nativeId}.index`);
  const eventsPath = join(bucketDir, `${nativeId}.events`);

  if (!opts.omitIndex) {
    if (opts.indexRaw !== undefined) {
      writeFileSync(indexPath, opts.indexRaw);
    } else {
      const index = {
        v: 1,
        id: nativeId,
        name: (opts.userMessages?.[0] ?? 'Hello world').slice(0, 40),
        user_renamed: false,
        ai_named: false,
        owner: 'native',
        origin: 'manual',
        working_dir: cwd,
        created_at: 1_795_849_900_000,
        updated_at: 1_795_849_905_000,
        turn_count: 1,
        message_count: 3,
        turn_stats: [],
        format_version: 15,
        ...opts.indexOverrides,
      };
      writeFileSync(indexPath, JSON.stringify(index));
    }
  }

  if (!opts.omitEvents) {
    if (opts.eventsRaw !== undefined) {
      writeFileSync(eventsPath, opts.eventsRaw);
    } else {
      const header: Record<string, unknown> = {
        version: opts.headerVersion !== undefined ? opts.headerVersion : 15,
        id: opts.headerId !== undefined ? opts.headerId : nativeId,
        created_at: 1_795_849_900_000,
        cwd,
        inherited: 0,
        context: `=== SESSION CONTEXT ===\nWorking directory: ${cwd}`,
      };
      const lines: string[] = [
        JSON.stringify({ header }),
        JSON.stringify({
          seq: 1,
          at: 1_795_849_900_010,
          event: { kind: 'injected', turn: 0, text: '<system-reminder>auto mode</system-reminder>' },
        }),
      ];
      let seq = 2;
      const msgs = opts.userMessages ?? ['Fix the login race condition'];
      for (let i = 0; i < msgs.length; i++) {
        const text = msgs[i]!;
        lines.push(JSON.stringify({ seq: seq++, at: 1_795_849_900_020 + i, event: { kind: 'turn_start', turn: i + 1 } }));
        lines.push(JSON.stringify({ seq: seq++, at: 1_795_849_900_025 + i, event: { kind: 'user_message', turn: i + 1, text } }));
      }
      writeFileSync(eventsPath, `${lines.join('\n')}\n`);
    }
  }

  return { bucketDir, indexPath, eventsPath, nativeId, wireId: `acp-${nativeId}` };
}

beforeEach(() => {
  prevAtomcodeHome = process.env.ATOMCODE_HOME;
  root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sess-'));
  workDir = join(root, 'work-a');
  otherDir = join(root, 'work-b');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  process.env.ATOMCODE_HOME = join(root, 'atomcode-home');
});

afterEach(() => {
  if (prevAtomcodeHome === undefined) delete process.env.ATOMCODE_HOME;
  else process.env.ATOMCODE_HOME = prevAtomcodeHome;
  rmSync(root, { recursive: true, force: true });
});

describe('AtomCode wire ID, workingDir, scratch gate, & env helpers', () => {
  it('accepts strict acp-<nativeId> wire IDs and rejects bare/whitespace/traversal IDs', () => {
    expect(parseAtomcodeWireSessionId(WIRE_ID)).toBe(NATIVE_ID);
    expect(parseAtomcodeWireSessionId('acp-abc_123-XYZ')).toBe('abc_123-XYZ');
    for (const bad of [
      undefined,
      '',
      NATIVE_ID, // bare native ID rejected by AtomCode ACP session/resume
      ` ${WIRE_ID}`,
      `${WIRE_ID} `,
      'acp-',
      'acp-../escape',
      'acp-a/b',
      'acp-a\\b',
      'acp-id with space',
      'acp-id\0null',
      `acp-${'a'.repeat(129)}`,
    ]) {
      expect(parseAtomcodeWireSessionId(bad)).toBeNull();
    }
  });

  it('matches working directories across ~ expansion, root /, trailing slashes, backslashes, and symlink aliases', () => {
    const symlinkDir = join(root, 'work-a-link');
    symlinkSync(workDir, symlinkDir);
    const fakeHome = join(root, 'fake-home');
    const homeProj = join(fakeHome, 'proj');
    mkdirSync(homeProj, { recursive: true });

    expect(atomcodeWorkingDirsMatch(workDir, workDir)).toBe(true);
    expect(atomcodeWorkingDirsMatch(workDir, `${workDir}/`)).toBe(true);
    expect(atomcodeWorkingDirsMatch(workDir, symlinkDir)).toBe(true);
    expect(atomcodeWorkingDirsMatch(symlinkDir, workDir)).toBe(true);
    expect(atomcodeWorkingDirsMatch(homeProj, '~/proj', { HOME: fakeHome })).toBe(true);
    expect(atomcodeWorkingDirsMatch(fakeHome, '~', { HOME: fakeHome })).toBe(true);
    expect(atomcodeWorkingDirsMatch('/', '/')).toBe(true);
    expect(atomcodeWorkingDirsMatch(`${workDir}///`, workDir)).toBe(true);
    expect(atomcodeWorkingDirsMatch(workDir, otherDir)).toBe(false);
    expect(atomcodeWorkingDirsMatch('', workDir)).toBe(false);
    expect(atomcodeWorkingDirsMatch(workDir, '   ')).toBe(false);
  });

  it('skips the Tier-1 host probe for AtomCode and Qoder scratch sessions only', () => {
    expect(shouldSkipScratchResumeProbe('atomcode', true)).toBe(true);
    expect(shouldSkipScratchResumeProbe('qodercli', true)).toBe(true);
    expect(shouldSkipScratchResumeProbe('atomcode', false)).toBe(false);
    expect(shouldSkipScratchResumeProbe('qodercli', false)).toBe(false);
    expect(shouldSkipScratchResumeProbe('claude-code', true)).toBe(false);
    expect(shouldSkipScratchResumeProbe(undefined, true)).toBe(false);
  });

  it('resolves AtomCode adopt env with envUnset, strict envPolicy, and skipBotSet for /cli snapshots', () => {
    const baseEnv = { ...process.env, ATOMCODE_HOME: '/ambient/home', EXTRA_SECRET: 'drop-me' };
    const bot = {
      env: { ATOMCODE_HOME: '/bot/home' },
      envUnset: ['ATOMCODE_HOME'],
      envPolicy: { mode: 'strict' as const, inherit: ['HOME'] },
    };

    // Normal bot topic: bot env.set wins over envUnset and strict drops ambient vars
    const normalEnv = resolveAtomcodeAdoptEnv(baseEnv, bot);
    expect(normalEnv?.ATOMCODE_HOME).toBe('/bot/home');
    expect(normalEnv?.EXTRA_SECRET).toBeUndefined();

    // Topic switched via /cli snapshot: skipBotSet drops bot.env while envUnset still strips ambient ATOMCODE_HOME
    const cliSwitchedEnv = resolveAtomcodeAdoptEnv(baseEnv, bot, { cliLaunchSnapshot: { cliId: 'atomcode' } });
    expect(cliSwitchedEnv?.ATOMCODE_HOME).toBeUndefined();
    expect(cliSwitchedEnv?.EXTRA_SECRET).toBeUndefined();

    // Native instance binding also honors skipBotSet
    const boundEnv = resolveAtomcodeAdoptEnv(baseEnv, bot, { cliInstanceBinding: { instanceId: 'inst-1' } });
    expect(boundEnv?.ATOMCODE_HOME).toBeUndefined();

    expect(resolveAtomcodeAdoptEnv(baseEnv, undefined)).toBeUndefined();
  });
});

describe('AtomCode checkResumeTargetExists (Tier-1 preflight)', () => {
  it('returns true when .index and .events header exist and workingDir matches (including symlink, trailing slash, CRLF, multi-byte UTF-8 across 16 KiB boundary, and forked header.id)', () => {
    const home = process.env.ATOMCODE_HOME!;
    writeAtomcodeSession({ home, workingDir: workDir });
    const symlinkDir = join(root, 'cwd-alias');
    symlinkSync(workDir, symlinkDir);

    const adapter = createAtomcodeAdapter('/usr/bin/atomcode');
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: WIRE_ID, workingDir: workDir })).toBe(true);
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: WIRE_ID, workingDir: `${workDir}/` })).toBe(true);
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: WIRE_ID, workingDir: symlinkDir })).toBe(true);
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: WIRE_ID })).toBe(true);

    // Multi-byte CJK character straddling the exact 16 KiB chunk boundary + CRLF terminator
    const padLen = 16 * 1024 - 65;
    const utf8Header = `{"header":{"version":15,"id":"utf8-hdr","created_at":1,"context":"${'a'.repeat(padLen)}中文字节边界"}}\r\n`;
    writeAtomcodeSession({ home, nativeId: 'utf8-hdr', workingDir: workDir, eventsRaw: utf8Header });
    expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-utf8-hdr', workingDir: workDir, dataDir: home })).toBe(true);

    // Forked session whose header.id is a non-empty parent id (accepted by real AtomCode 5.2.9)
    writeAtomcodeSession({ home, nativeId: 'forked-child', workingDir: workDir, headerId: 'parent-session-id' });
    expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-forked-child', workingDir: workDir, dataDir: home })).toBe(true);
  });

  it('honors per-bot env ATOMCODE_HOME and explicit dataDir', () => {
    const customHome = join(root, 'bot-custom-home');
    writeAtomcodeSession({ home: customHome, workingDir: workDir });

    const adapter = createAtomcodeAdapter('/usr/bin/atomcode');
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: WIRE_ID, workingDir: workDir })).toBe(false);
    expect(adapter.checkResumeTargetExists?.({
      sessionId: 'bm-1',
      cliSessionId: WIRE_ID,
      workingDir: workDir,
      env: { ...process.env, ATOMCODE_HOME: customHome },
    })).toBe(true);
    expect(adapter.checkResumeTargetExists?.({
      sessionId: 'bm-1',
      cliSessionId: WIRE_ID,
      workingDir: workDir,
      dataDir: customHome,
    })).toBe(true);
  });

  it('returns false for every shape empirically rejected by real AtomCode 5.2.9', () => {
    const home = process.env.ATOMCODE_HOME!;
    const adapter = createAtomcodeAdapter('/usr/bin/atomcode');

    // Missing sessions/ directory
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: WIRE_ID, workingDir: workDir })).toBe(false);

    // Bare native ID (no acp- prefix)
    writeAtomcodeSession({ home, workingDir: workDir });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: NATIVE_ID, workingDir: workDir })).toBe(false);

    // WorkingDir mismatch (e.g. after /cd)
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: WIRE_ID, workingDir: otherDir })).toBe(false);

    // Missing .events / missing .index / empty .events
    writeAtomcodeSession({ home, nativeId: 'no-events-1', omitEvents: true });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-no-events-1', workingDir: workDir })).toBe(false);
    writeAtomcodeSession({ home, nativeId: 'no-index-1', omitIndex: true });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-no-index-1', workingDir: workDir })).toBe(false);
    writeAtomcodeSession({ home, nativeId: 'empty-events-1', eventsRaw: '' });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-empty-events-1', workingDir: workDir })).toBe(false);

    // Unterminated 1-line .events without trailing '\n' (AtomCode 5.2.9 rejects as `no header`)
    writeAtomcodeSession({ home, nativeId: 'unterminated-hdr', eventsRaw: '{"header":{"version":15,"id":"unterminated-hdr","created_at":1}}' });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-unterminated-hdr', workingDir: workDir })).toBe(false);

    // Leading UTF-8 BOM (including space-before-BOM) on .events line 1 (AtomCode 5.2.9 rejects)
    writeAtomcodeSession({ home, nativeId: 'bom-hdr', eventsRaw: '\uFEFF{"header":{"version":15,"id":"bom-hdr","created_at":1}}\n' });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-bom-hdr', workingDir: workDir })).toBe(false);
    writeAtomcodeSession({ home, nativeId: 'space-bom-hdr', eventsRaw: ' \uFEFF{"header":{"version":15,"id":"space-bom-hdr","created_at":1}}\n' });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-space-bom-hdr', workingDir: workDir })).toBe(false);

    // Header schema violations rejected by AtomCode 5.2.9 (missing version/created_at, version > 15, null id)
    writeAtomcodeSession({ home, nativeId: 'bad-events-1', eventsRaw: '{"seq":1,"event":{"kind":"turn_start"}}\n' });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-bad-events-1', workingDir: workDir })).toBe(false);
    writeAtomcodeSession({ home, nativeId: 'no-ver-hdr', eventsRaw: '{"header":{"id":"no-ver-hdr","created_at":1}}\n' });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-no-ver-hdr', workingDir: workDir })).toBe(false);
    writeAtomcodeSession({ home, nativeId: 'no-ts-hdr', eventsRaw: '{"header":{"version":15,"id":"no-ts-hdr"}}\n' });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-no-ts-hdr', workingDir: workDir })).toBe(false);
    writeAtomcodeSession({ home, nativeId: 'high-ver-hdr', eventsRaw: '{"header":{"version":16,"id":"high-ver-hdr","created_at":1}}\n' });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-high-ver-hdr', workingDir: workDir })).toBe(false);
    writeAtomcodeSession({ home, nativeId: 'null-id-hdr', eventsRaw: '{"header":{"version":15,"id":null,"created_at":1}}\n' });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-null-id-hdr', workingDir: workDir })).toBe(false);

    // Index schema violations: id mismatch, invalid v (-1, 1.5, 2), blank/relative working_dir, oversized >4 MiB
    writeAtomcodeSession({ home, nativeId: 'idx-id-mismatch', indexOverrides: { id: 'wrong-id' } });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-idx-id-mismatch', workingDir: workDir })).toBe(false);
    writeAtomcodeSession({ home, nativeId: 'idx-neg-v', indexOverrides: { v: -1 } });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-idx-neg-v', workingDir: workDir })).toBe(false);
    writeAtomcodeSession({ home, nativeId: 'idx-float-v', indexOverrides: { v: 1.5 } });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-idx-float-v', workingDir: workDir })).toBe(false);
    writeAtomcodeSession({ home, nativeId: 'future-v-1', indexOverrides: { v: 2 } });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-future-v-1', workingDir: workDir })).toBe(false);
    writeAtomcodeSession({ home, nativeId: 'blank-wd', indexOverrides: { working_dir: '   ' } });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-blank-wd', workingDir: workDir })).toBe(false);
    writeAtomcodeSession({ home, nativeId: 'rel-wd', indexOverrides: { working_dir: 'relative/path' } });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-rel-wd', workingDir: workDir })).toBe(false);
    writeAtomcodeSession({
      home,
      nativeId: 'oversized-idx',
      indexRaw: JSON.stringify({ v: 1, id: 'oversized-idx', working_dir: workDir, pad: 'x'.repeat(4 * 1024 * 1024 + 128) }),
    });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-oversized-idx', workingDir: workDir })).toBe(false);

    // Reserved harness bucket ignored
    writeAtomcodeSession({ home, bucket: 'harness', nativeId: 'in-harness-1' });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'bm-1', cliSessionId: 'acp-in-harness-1', workingDir: workDir })).toBe(false);
  });

  it('rejects ambiguous duplicate valid .index across >= 2 buckets (matching AtomCode 5.2.9), while ignoring a corrupt second copy', () => {
    const home = process.env.ATOMCODE_HOME!;
    writeAtomcodeSession({ home, bucket: 'aaaa1111', nativeId: 'dup-valid', workingDir: workDir });
    writeAtomcodeSession({ home, bucket: 'bbbb2222', nativeId: 'dup-valid', workingDir: otherDir });
    expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-dup-valid', workingDir: workDir, dataDir: home })).toBe(false);
    expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-dup-valid', workingDir: otherDir, dataDir: home })).toBe(false);

    // Second deserializable .index with blank working_dir still makes the ID ambiguous in AtomCode 5.2.9
    writeAtomcodeSession({ home, bucket: 'aaaa1111', nativeId: 'dup-blank-wd', workingDir: workDir });
    writeAtomcodeSession({ home, bucket: 'bbbb2222', nativeId: 'dup-blank-wd', indexOverrides: { working_dir: '' }, omitEvents: true });
    expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-dup-blank-wd', workingDir: workDir, dataDir: home })).toBe(false);

    // Corrupt second bucket copy is ignored by AtomCode 5.2.9 -> single valid copy remains resumable
    writeAtomcodeSession({ home, bucket: 'aaaa1111', nativeId: 'dup-one-corrupt', workingDir: workDir });
    writeAtomcodeSession({ home, bucket: 'bbbb2222', nativeId: 'dup-one-corrupt', indexRaw: '{not-valid-json', omitEvents: true });
    expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-dup-one-corrupt', workingDir: workDir, dataDir: home })).toBe(true);
  });

  it('blocks symlinked bucket, symlinked .index, symlinked .events, and FIFO without hanging; stays conservative on symlinked sessions root, oversized header, or EACCES', () => {
    const home = process.env.ATOMCODE_HOME!;
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'sym-idx.index'), JSON.stringify({ v: 1, id: 'sym-idx', working_dir: workDir }));
    writeFileSync(join(outside, 'sym-idx.events'), `${JSON.stringify({ header: { version: 15, id: 'sym-idx', created_at: 1 } })}\n`);

    const bucketDir = join(home, 'sessions', BUCKET);
    mkdirSync(bucketDir, { recursive: true });
    symlinkSync(join(outside, 'sym-idx.index'), join(bucketDir, 'sym-idx.index'));
    writeFileSync(join(bucketDir, 'sym-idx.events'), `${JSON.stringify({ header: { version: 15, id: 'sym-idx', created_at: 1 } })}\n`);
    expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-sym-idx', workingDir: workDir, dataDir: home })).toBe(false);

    // Symlinked .events leaf
    writeAtomcodeSession({ home, nativeId: 'sym-ev', omitEvents: true });
    symlinkSync(join(outside, 'sym-idx.events'), join(bucketDir, 'sym-ev.events'));
    expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-sym-ev', workingDir: workDir, dataDir: home })).toBe(false);

    // Symlinked bucket directory
    symlinkSync(outside, join(home, 'sessions', 'linked-bucket'));
    expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-sym-idx', workingDir: workDir, dataDir: home })).toBe(false);

    // FIFO planted as .events must not hang openSync (O_NONBLOCK)
    if (process.platform === 'linux') {
      writeAtomcodeSession({ home, nativeId: 'fifo-ev', omitEvents: true });
      const fifoPath = join(bucketDir, 'fifo-ev.events');
      execFileSync('mkfifo', [fifoPath]);
      expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-fifo-ev', workingDir: workDir, dataDir: home })).toBe(false);
    }

    // Oversized >512 KiB first line in .events -> conservative undefined
    writeAtomcodeSession({
      home,
      nativeId: 'huge-hdr',
      eventsRaw: `{"header":{"version":15,"id":"huge-hdr","created_at":1,"context":"${'x'.repeat(600 * 1024)}"}}\n`,
    });
    expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-huge-hdr', workingDir: workDir, dataDir: home })).toBeUndefined();

    // Symlinked sessions/ root -> conservative undefined
    const altHome = join(root, 'alt-sym-home');
    mkdirSync(altHome, { recursive: true });
    symlinkSync(join(home, 'sessions'), join(altHome, 'sessions'));
    expect(atomcodeResumeTargetExists({ cliSessionId: WIRE_ID, workingDir: workDir, dataDir: altHome })).toBeUndefined();

    // Unreadable .events / .index (EACCES) when running as non-root -> conservative undefined
    if (process.getuid && process.getuid() !== 0) {
      const { eventsPath } = writeAtomcodeSession({ home, nativeId: 'perm-ev-1', workingDir: workDir });
      chmodSync(eventsPath, 0o000);
      try {
        expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-perm-ev-1', workingDir: workDir, dataDir: home })).toBeUndefined();
      } finally {
        chmodSync(eventsPath, 0o600);
      }

      const { indexPath } = writeAtomcodeSession({ home, nativeId: 'perm-idx-1', workingDir: workDir });
      chmodSync(indexPath, 0o000);
      try {
        expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-perm-idx-1', workingDir: workDir, dataDir: home })).toBeUndefined();
      } finally {
        chmodSync(indexPath, 0o600);
      }
    }
  });

  it('returns undefined when an unreadable same-id copy sits beside one valid copy (mixed inconclusive contract)', () => {
    // root bypasses mode bits; the non-root CI runner exercises the EACCES path.
    if (!process.getuid || process.getuid() === 0) return;
    const home = process.env.ATOMCODE_HOME!;
    writeAtomcodeSession({ home, bucket: 'good-bucket', nativeId: 'mixed-perm', workingDir: workDir });
    const { indexPath: badIndex } = writeAtomcodeSession({
      home, bucket: 'bad-bucket', nativeId: 'mixed-perm', workingDir: workDir, omitEvents: true,
    });
    chmodSync(badIndex, 0o000);
    try {
      expect(atomcodeResumeTargetExists({ cliSessionId: 'acp-mixed-perm', workingDir: workDir, dataDir: home })).toBeUndefined();
    } finally {
      chmodSync(badIndex, 0o600);
    }
  });
});

describe('AtomCode listResumableSessions (/adopt discovery)', () => {
  it('lists external sessions newest-first with acp- wire IDs, full .events titles, control-char cleanup, deterministic tie-break, and activity fallbacks', async () => {
    const home = process.env.ATOMCODE_HOME!;
    const longPrompt = 'Investigate why the production checkout retry queue stalls after database failover in EU-west';
    writeAtomcodeSession({
      home,
      nativeId: 'sess-tie-b',
      workingDir: workDir,
      indexOverrides: { updated_at: 10_000, name: 'Tie B' },
      userMessages: ['Tie\x1b[31m\x00prompt\x7fB'],
    });
    writeAtomcodeSession({
      home,
      nativeId: 'sess-tie-a',
      workingDir: workDir,
      indexOverrides: { updated_at: 10_000, name: 'Tie A' },
      userMessages: ['   ', 'Real prompt after blank first turn <botmux_formatting>ignore</botmux_formatting>'],
    });
    writeAtomcodeSession({
      home,
      nativeId: 'sess-newer',
      workingDir: otherDir,
      indexOverrides: { updated_at: 20_000, name: longPrompt.slice(0, 40) },
      userMessages: [longPrompt, 'Follow-up turn'],
    });
    // Fallback updated_at -> created_at
    writeAtomcodeSession({
      home,
      nativeId: 'sess-created-fb',
      workingDir: workDir,
      indexOverrides: { updated_at: 0, created_at: 15_000 },
      userMessages: ['Uses created_at fallback'],
    });
    // Fallback updated_at/created_at -> mtimeMs
    const { indexPath: mtimeIdx } = writeAtomcodeSession({
      home,
      nativeId: 'sess-mtime-fb',
      workingDir: workDir,
      indexOverrides: { updated_at: null, created_at: null },
      userMessages: ['Uses mtime fallback'],
    });
    utimesSync(mtimeIdx, new Date(12_000), new Date(12_000));

    const adapter = createAtomcodeAdapter('/usr/bin/atomcode');
    expect(await adapter.listResumableSessions!({ limit: 0 })).toEqual([]);
    expect(await adapter.listResumableSessions!({ limit: -5 })).toEqual([]);
    expect(await adapter.listResumableSessions!({ limit: Number.NaN })).toEqual([]);
    expect(await adapter.listResumableSessions!({ limit: Number.POSITIVE_INFINITY })).toEqual([]);

    const rows = await adapter.listResumableSessions!({ limit: 10 });
    expect(rows).toEqual([
      {
        cliSessionId: 'acp-sess-newer',
        cwd: otherDir,
        title: `${longPrompt.slice(0, 79)}…`,
        lastActivityAt: 20_000,
      },
      {
        cliSessionId: 'acp-sess-created-fb',
        cwd: workDir,
        title: 'Uses created_at fallback',
        lastActivityAt: 15_000,
      },
      {
        cliSessionId: 'acp-sess-mtime-fb',
        cwd: workDir,
        title: 'Uses mtime fallback',
        lastActivityAt: 12_000,
      },
      {
        cliSessionId: 'acp-sess-tie-a',
        cwd: workDir,
        title: 'Real prompt after blank first turn',
        lastActivityAt: 10_000,
      },
      {
        cliSessionId: 'acp-sess-tie-b',
        cwd: workDir,
        title: 'Tie [31m prompt B',
        lastActivityAt: 10_000,
      },
    ]);
  });

  it('prefers user_renamed / ai_named native titles ONLY after origin check passes, falling back to first prompt if blank', async () => {
    const home = process.env.ATOMCODE_HOME!;
    writeAtomcodeSession({
      home,
      nativeId: 'renamed-ext',
      indexOverrides: { updated_at: 30_000, name: 'Custom Renamed Session', user_renamed: true },
      userMessages: ['Original external prompt'],
    });
    writeAtomcodeSession({
      home,
      nativeId: 'renamed-blank',
      indexOverrides: { updated_at: 28_000, name: '   ', user_renamed: true },
      userMessages: ['Fallback to first prompt'],
    });
    writeAtomcodeSession({
      home,
      nativeId: 'ainamed-ext',
      indexOverrides: { updated_at: 25_000, name: 'AI Summary Title', ai_named: true },
      userMessages: ['Another external prompt'],
    });
    // Renamed botmux-origin session MUST STILL BE DROPPED
    writeAtomcodeSession({
      home,
      nativeId: 'renamed-botmux',
      indexOverrides: { updated_at: 40_000, name: 'Sneaky Renamed Title', user_renamed: true },
      userMessages: ['<session_id>bm-1</session_id>\n<user_message>hello from lark</user_message>'],
    });

    const rows = await discoverAtomcodeSessions({ limit: 10, dataDir: home });
    expect(rows.map(r => ({ id: r.cliSessionId, title: r.title }))).toEqual([
      { id: 'acp-renamed-ext', title: 'Custom Renamed Session' },
      { id: 'acp-renamed-blank', title: 'Fallback to first prompt' },
      { id: 'acp-ainamed-ext', title: 'AI Summary Title' },
    ]);
  });

  it('drops botmux-origin prompts (envelopes, <botmux_credentials>, and v3 /goal objectives) and keeps external sessions later resumed by botmux', async () => {
    const home = process.env.ATOMCODE_HOME!;
    writeAtomcodeSession({
      home,
      nativeId: 'bm-envelope',
      indexOverrides: { updated_at: 50_000 },
      userMessages: ['<botmux_routing>r</botmux_routing><session_id>s1</session_id><user_message>hi</user_message>'],
    });
    writeAtomcodeSession({
      home,
      nativeId: 'bm-credentials',
      indexOverrides: { updated_at: 48_000 },
      userMessages: ['<botmux_credentials>isolated</botmux_credentials>\n<session_id>s2</session_id>\n<user_message>check ticket</user_message>'],
    });
    writeAtomcodeSession({
      home,
      nativeId: 'bm-goal',
      indexOverrides: { updated_at: 45_000 },
      userMessages: [GOAL_COMMAND_OBJECTIVE],
    });
    // External turn 1 followed by botmux turn 2 remains external (first turn decides origin)
    writeAtomcodeSession({
      home,
      nativeId: 'ext-then-resumed',
      indexOverrides: { updated_at: 35_000 },
      userMessages: [
        'Start debugging memory leak locally',
        '<session_id>bm-2</session_id><user_message>continue in feishu</user_message>',
      ],
    });
    // External session mentioning botmux tags in prose is NOT mis-flagged
    writeAtomcodeSession({
      home,
      nativeId: 'ext-discusses-tags',
      indexOverrides: { updated_at: 30_000 },
      userMessages: ['Please explain how <botmux_routing> works in this repository'],
    });

    const rows = await discoverAtomcodeSessions({ limit: 10, dataDir: home });
    expect(rows.map(r => r.cliSessionId)).toEqual(['acp-ext-then-resumed', 'acp-ext-discusses-tags']);
  });

  it('applies exclude (both acp-<id> and bare <id>) BEFORE limit so live sessions never starve the picker', async () => {
    const home = process.env.ATOMCODE_HOME!;
    writeAtomcodeSession({ home, nativeId: 'live-wire', indexOverrides: { updated_at: 50_000 }, userMessages: ['t1'] });
    writeAtomcodeSession({ home, nativeId: 'live-bare', indexOverrides: { updated_at: 40_000 }, userMessages: ['t2'] });
    writeAtomcodeSession({ home, nativeId: 'free-1', indexOverrides: { updated_at: 30_000 }, userMessages: ['t3'] });
    writeAtomcodeSession({ home, nativeId: 'free-2', indexOverrides: { updated_at: 20_000 }, userMessages: ['t4'] });

    const rows = await discoverAtomcodeSessions({
      limit: 1,
      exclude: new Set(['acp-live-wire', 'live-bare']),
      dataDir: home,
    });
    expect(rows.map(r => r.cliSessionId)).toEqual(['acp-free-1']);
  });

  it('skips empty, relative/missing cwd, missing/corrupt/BOM/oversized .events, non-manual/non-native, harness, symlinks/FIFOs, and ambiguous duplicate buckets', async () => {
    const home = process.env.ATOMCODE_HOME!;
    writeAtomcodeSession({ home, nativeId: 'valid-one', indexOverrides: { updated_at: 10_000 }, userMessages: ['Keep me'] });
    writeAtomcodeSession({ home, nativeId: 'empty-turn0', indexOverrides: { updated_at: 90_000, turn_count: 0, message_count: 0 }, userMessages: [] });
    writeAtomcodeSession({ home, nativeId: 'gone-dir', workingDir: join(root, 'deleted-dir'), indexOverrides: { updated_at: 85_000 }, userMessages: ['Gone dir'] });
    writeAtomcodeSession({ home, nativeId: 'rel-dir', indexOverrides: { updated_at: 84_000, working_dir: '.' }, userMessages: ['Relative dir'] });
    writeAtomcodeSession({ home, nativeId: 'no-events', omitEvents: true, indexOverrides: { updated_at: 80_000 } });
    writeAtomcodeSession({ home, nativeId: 'bad-header', eventsRaw: '{"not_header":1}\n', indexOverrides: { updated_at: 75_000 } });
    writeAtomcodeSession({ home, nativeId: 'bom-header', eventsRaw: '\uFEFF{"header":{"version":15,"id":"bom-header","created_at":1}}\n{"seq":1,"event":{"kind":"user_message","text":"hi"}}\n', indexOverrides: { updated_at: 74_000 } });
    writeAtomcodeSession({ home, nativeId: 'space-bom-header', eventsRaw: ' \uFEFF{"header":{"version":15,"id":"space-bom-header","created_at":1}}\n{"seq":1,"event":{"kind":"user_message","text":"hi"}}\n', indexOverrides: { updated_at: 73_000 } });
    writeAtomcodeSession({ home, nativeId: 'scheduled-one', indexOverrides: { updated_at: 70_000, origin: 'scheduled' }, userMessages: ['Cron run'] });
    writeAtomcodeSession({ home, nativeId: 'subagent-one', indexOverrides: { updated_at: 65_000, owner: 'subagent' }, userMessages: ['Child task'] });
    writeAtomcodeSession({ home, bucket: 'harness', nativeId: 'harness-one', indexOverrides: { updated_at: 60_000 }, userMessages: ['Harness'] });
    writeAtomcodeSession({
      home,
      nativeId: 'oversized-idx',
      indexRaw: JSON.stringify({ v: 1, id: 'oversized-idx', working_dir: workDir, pad: 'x'.repeat(4 * 1024 * 1024 + 128) }),
      userMessages: ['Oversized index'],
    });

    // Duplicate valid .index across two buckets -> unresumable in AtomCode 5.2.9, MUST be dropped
    writeAtomcodeSession({ home, bucket: 'bucket-new', nativeId: 'dup-ambig', indexOverrides: { updated_at: 55_000 }, userMessages: ['Copy A'] });
    writeAtomcodeSession({ home, bucket: 'bucket-old', nativeId: 'dup-ambig', indexOverrides: { updated_at: 5_000 }, userMessages: ['Copy B'] });

    // Symlinked bucket, symlinked .index, symlinked .events, and FIFO must all be skipped cleanly
    const outside = join(root, 'outside-adopt');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'sym-only.index'), JSON.stringify({ v: 1, id: 'sym-only', working_dir: workDir, updated_at: 54_000, message_count: 2 }));
    writeFileSync(join(outside, 'sym-only.events'), '{"header":{"version":15,"id":"sym-only","created_at":1}}\n{"seq":1,"event":{"kind":"user_message","text":"outside"}}\n');
    symlinkSync(outside, join(home, 'sessions', 'linked-adopt-bucket'));
    symlinkSync(join(outside, 'sym-only.index'), join(home, 'sessions', BUCKET, 'sym-leaf.index'));
    writeFileSync(join(home, 'sessions', BUCKET, 'sym-leaf.events'), '{"header":{"version":15,"id":"sym-leaf","created_at":1}}\n{"seq":1,"event":{"kind":"user_message","text":"leaf"}}\n');
    writeAtomcodeSession({ home, nativeId: 'sym-ev-adopt', omitEvents: true, indexOverrides: { updated_at: 53_000 } });
    symlinkSync(join(outside, 'sym-only.events'), join(home, 'sessions', BUCKET, 'sym-ev-adopt.events'));
    if (process.platform === 'linux') {
      writeAtomcodeSession({ home, nativeId: 'fifo-adopt', omitEvents: true, indexOverrides: { updated_at: 52_000 } });
      execFileSync('mkfifo', [join(home, 'sessions', BUCKET, 'fifo-adopt.events')]);
    }

    // 1 valid .index + 1 corrupt .index -> single valid copy IS accepted
    writeAtomcodeSession({ home, bucket: 'bucket-good', nativeId: 'dup-one-valid', indexOverrides: { updated_at: 11_000 }, userMessages: ['Valid copy'] });
    writeAtomcodeSession({ home, bucket: 'bucket-bad', nativeId: 'dup-one-valid', indexRaw: '{corrupt', omitEvents: true });

    const rows = await discoverAtomcodeSessions({ limit: 10, dataDir: home });
    expect(rows.map(r => r.cliSessionId)).toEqual(['acp-dup-one-valid', 'acp-valid-one']);
  });

  it('handles 64 KiB chunk-boundary multi-byte UTF-8, CRLF, missing trailing newline on non-header line, and enforces 4 MiB / 5000-line scan caps', async () => {
    const home = process.env.ATOMCODE_HOME!;
    // Line 1 + padding pushes multi-byte UTF-8 user_message right across the 64 KiB read chunk boundary
    const headerLine = JSON.stringify({ header: { version: 15, id: 'utf8-64k', created_at: 1, cwd: workDir } });
    const fillerText = 'x'.repeat(64 * 1024 - headerLine.length - 60);
    const fillerLine = JSON.stringify({ seq: 1, event: { kind: 'injected', text: fillerText } });
    const msgLine = JSON.stringify({ seq: 2, event: { kind: 'user_message', turn: 1, text: '中文跨块标题验证测试' } });
    writeAtomcodeSession({
      home,
      nativeId: 'utf8-64k',
      indexOverrides: { updated_at: 30_000 },
      eventsRaw: `${headerLine}\r\n${fillerLine}\r\n${msgLine}`,
    });

    // Exceeds 5,000-line cap before any user_message -> skipped cleanly
    const tooManyLines = [
      JSON.stringify({ header: { version: 15, id: 'many-lines', created_at: 1, cwd: workDir } }),
      ...Array.from({ length: 5_010 }, (_, i) => JSON.stringify({ seq: i + 1, event: { kind: 'notice', text: 'n' } })),
      JSON.stringify({ seq: 5_011, event: { kind: 'user_message', turn: 1, text: 'Too late' } }),
    ].join('\n');
    writeAtomcodeSession({ home, nativeId: 'many-lines', indexOverrides: { updated_at: 40_000 }, eventsRaw: `${tooManyLines}\n` });

    // Exceeds 4 MiB scan cap before any user_message -> skipped cleanly
    const hugeInjected = [
      JSON.stringify({ header: { version: 15, id: 'huge-scan', created_at: 1, cwd: workDir } }),
      JSON.stringify({ seq: 1, event: { kind: 'injected', text: 'z'.repeat(4 * 1024 * 1024 + 512) } }),
      JSON.stringify({ seq: 2, event: { kind: 'user_message', turn: 1, text: 'Past 4 MiB' } }),
    ].join('\n');
    writeAtomcodeSession({ home, nativeId: 'huge-scan', indexOverrides: { updated_at: 45_000 }, eventsRaw: `${hugeInjected}\n` });

    // Deleted mid-scan
    const { eventsPath } = writeAtomcodeSession({ home, nativeId: 'vanished', userMessages: ['Will vanish'] });
    unlinkSync(eventsPath);

    const rows = await discoverAtomcodeSessions({ limit: 10, dataDir: home });
    expect(rows.map(r => ({ id: r.cliSessionId, title: r.title }))).toEqual([
      { id: 'acp-utf8-64k', title: '中文跨块标题验证测试' },
    ]);
  });

  it('forwards per-bot env through adapter.listResumableSessions and collectAdoptCandidates', async () => {
    const customHome = join(root, 'bot-adopt-home');
    writeAtomcodeSession({ home: customHome, nativeId: 'bot-home-sess', indexOverrides: { updated_at: 20_000 }, userMessages: ['From custom ATOMCODE_HOME'] });
    writeAtomcodeSession({ home: process.env.ATOMCODE_HOME!, nativeId: 'default-home-sess', indexOverrides: { updated_at: 30_000 }, userMessages: ['From default ATOMCODE_HOME'] });

    const botEnv = { ...process.env, ATOMCODE_HOME: customHome };
    const adapter = createAtomcodeAdapter('/usr/bin/atomcode');
    const viaAdapter = await adapter.listResumableSessions!({ limit: 10, env: botEnv });
    expect(viaAdapter.map(r => r.cliSessionId)).toEqual(['acp-bot-home-sess']);

    let receivedEnv: NodeJS.ProcessEnv | undefined;
    const collected = await collectAdoptCandidates(
      'atomcode',
      undefined,
      new Map(),
      async (_cliId, _path, _active, limit, exclude, env) => {
        receivedEnv = env;
        return adapter.listResumableSessions!({ limit: limit ?? 20, exclude, env });
      },
      20,
      undefined,
      { botEnv, enrichLive: async s => s },
    );
    expect(receivedEnv).toBe(botEnv);
    expect(collected.resumable.map(r => r.cliSessionId)).toEqual(['acp-bot-home-sess']);
  });

  it('does not let 150 newer subagent/empty .index files starve an older valid external session', async () => {
    const home = process.env.ATOMCODE_HOME!;
    const { indexPath: oldIdx } = writeAtomcodeSession({
      home,
      nativeId: 'older-valid-ext',
      indexOverrides: { updated_at: 10_000 },
      userMessages: ['Older valid external session'],
    });
    utimesSync(oldIdx, new Date(10_000), new Date(10_000));

    for (let i = 0; i < 150; i++) {
      const { indexPath } = writeAtomcodeSession({
        home,
        nativeId: `sub-${String(i).padStart(3, '0')}`,
        indexOverrides: {
          updated_at: 20_000 + i,
          owner: i % 2 === 0 ? 'subagent' : 'native',
          message_count: i % 2 === 0 ? 3 : 0,
        },
        omitEvents: true,
      });
      utimesSync(indexPath, new Date(20_000 + i), new Date(20_000 + i));
    }

    const rows = await discoverAtomcodeSessions({ limit: 5, dataDir: home });
    expect(rows.map(r => r.cliSessionId)).toEqual(['acp-older-valid-ext']);
  });

  it('targetId narrows discovery to one exact id and reaches a session beyond the limit cap (direct /adopt path)', async () => {
    const home = process.env.ATOMCODE_HOME!;
    // 20 newer sessions fill the default page; the explicit target is the oldest (21st).
    for (let i = 0; i < 20; i++) {
      writeAtomcodeSession({
        home,
        nativeId: `cap-new-${String(i).padStart(2, '0')}`,
        indexOverrides: { updated_at: 20_000 + i },
        userMessages: [`new session ${i}`],
      });
    }
    const { indexPath: oldIdx } = writeAtomcodeSession({
      home,
      nativeId: 'old-target',
      indexOverrides: { updated_at: 1_000 },
      userMessages: ['The oldest explicit target'],
    });
    utimesSync(oldIdx, new Date(1_000), new Date(1_000));

    const capped = await discoverAtomcodeSessions({ limit: 20, dataDir: home });
    expect(capped).toHaveLength(20);
    expect(capped.some(r => r.cliSessionId === 'acp-old-target')).toBe(false);

    const byBare = await discoverAtomcodeSessions({ limit: 20, dataDir: home, targetId: 'old-target' });
    expect(byBare.map(r => r.cliSessionId)).toEqual(['acp-old-target']);
    expect(byBare[0]?.title).toBe('The oldest explicit target');

    const byWire = await discoverAtomcodeSessions({ limit: 20, dataDir: home, targetId: 'acp-old-target' });
    expect(byWire.map(r => r.cliSessionId)).toEqual(['acp-old-target']);

    // Invalid / empty target ids narrow to nothing rather than scanning everything.
    expect(await discoverAtomcodeSessions({ limit: 20, dataDir: home, targetId: 'bad/id' })).toEqual([]);
    expect(await discoverAtomcodeSessions({ limit: 20, dataDir: home, targetId: 'acp-' })).toEqual([]);
    expect(await discoverAtomcodeSessions({ limit: 20, dataDir: home, targetId: '   ' })).toEqual([]);
  });

  it('truncates titles by code point so an emoji at the cut boundary is kept whole', async () => {
    const home = process.env.ATOMCODE_HOME!;
    const prefix = 'a'.repeat(78);
    writeAtomcodeSession({
      home,
      nativeId: 'emoji-cut',
      indexOverrides: { updated_at: 5_000, name: `${prefix}😀tail`, user_renamed: true },
    });

    const rows = await discoverAtomcodeSessions({ limit: 5, dataDir: home });
    const title = rows.find(r => r.cliSessionId === 'acp-emoji-cut')?.title;
    expect(title).toBe(`${prefix}😀…`);
  });

  it('targetId reaches an old valid session when 200 newer event-less candidates exhaust the default scan caps', async () => {
    const home = process.env.ATOMCODE_HOME!;
    // 200 newer native/manual indexes without .events consume the events-inspection cap.
    for (let i = 0; i < 200; i++) {
      writeAtomcodeSession({
        home,
        nativeId: `starve-${String(i).padStart(3, '0')}`,
        indexOverrides: { updated_at: 30_000 + i },
        omitEvents: true,
      });
    }
    const { indexPath: oldIdx } = writeAtomcodeSession({
      home,
      nativeId: 'old-target',
      indexOverrides: { updated_at: 1_000 },
      userMessages: ['Old valid target'],
    });
    utimesSync(oldIdx, new Date(1_000), new Date(1_000));

    // The capped listing starves before the oldest valid session.
    const capped = await discoverAtomcodeSessions({ limit: 20, dataDir: home });
    expect(capped).toEqual([]);

    // The ID-precise query narrows to the target and still validates it fully.
    const precise = await discoverAtomcodeSessions({ limit: 20, dataDir: home, targetId: 'old-target' });
    expect(precise.map(r => r.cliSessionId)).toEqual(['acp-old-target']);
    expect(precise[0]?.title).toBe('Old valid target');
  });

  it('targeted lookup skips per-bucket readdir, short-circuits on exclude, handles >4KB events growth, and forwards targetId through collectAdoptCandidates', async () => {
    const home = process.env.ATOMCODE_HOME!;
    const { promises: fsp } = await import('node:fs');
    writeAtomcodeSession({
      home,
      bucket: 'bucket-alpha',
      nativeId: 'direct-hit',
      indexOverrides: { updated_at: 50_000 },
      eventsRaw: [
        JSON.stringify({ header: { version: 15, id: 'direct-hit', created_at: 1, cwd: workDir } }),
        JSON.stringify({ seq: 1, event: { kind: 'system_note', text: 'p'.repeat(12_000) } }),
        JSON.stringify({ seq: 2, event: { kind: 'user_message', turn: 1, text: 'Past 4KB buffer growth prompt' } }),
      ].join('\n') + '\n',
    });
    writeAtomcodeSession({
      home,
      bucket: 'bucket-beta',
      nativeId: 'unrelated-other',
      indexOverrides: { updated_at: 60_000 },
      userMessages: ['Unrelated'],
    });

    // 1. Targeted lookup reads sessionsRoot once and NEVER calls fs.readdir on bucket subdirectories.
    const readdirSpy = vi.spyOn(fsp, 'readdir');
    try {
      const hit = await discoverAtomcodeSessions({ limit: 20, dataDir: home, targetId: 'acp-direct-hit' });
      expect(hit.map(r => ({ id: r.cliSessionId, title: r.title }))).toEqual([
        { id: 'acp-direct-hit', title: 'Past 4KB buffer growth prompt' },
      ]);
      const readdirPaths = readdirSpy.mock.calls.map(c => String(c[0]));
      expect(readdirPaths).toEqual([join(home, 'sessions')]);

      // 2. Excluded targetId short-circuits before touching the filesystem at all.
      readdirSpy.mockClear();
      expect(await discoverAtomcodeSessions({
        limit: 20, dataDir: home, targetId: 'acp-direct-hit', exclude: new Set(['acp-direct-hit']),
      })).toEqual([]);
      expect(await discoverAtomcodeSessions({
        limit: 20, dataDir: home, targetId: 'direct-hit', exclude: new Set(['direct-hit']),
      })).toEqual([]);
      expect(readdirSpy).not.toHaveBeenCalled();
    } finally {
      readdirSpy.mockRestore();
    }

    // 3. Ambiguous multi-bucket duplicate is still dropped on targeted direct-lstat lookup.
    writeAtomcodeSession({
      home,
      bucket: 'bucket-beta',
      nativeId: 'direct-hit',
      indexOverrides: { updated_at: 55_000 },
      userMessages: ['Duplicate copy in second bucket'],
    });
    expect(await discoverAtomcodeSessions({ limit: 20, dataDir: home, targetId: 'acp-direct-hit' })).toEqual([]);

    // 4. collectAdoptCandidates forwards options.targetId to discoverResumable.
    let forwardedTarget: string | undefined;
    await collectAdoptCandidates(
      'atomcode',
      undefined,
      new Map(),
      async (_cliId, _path, _active, _limit, _exclude, _env, targetId) => {
        forwardedTarget = targetId;
        return [];
      },
      20,
      undefined,
      { targetId: 'acp-direct-hit', enrichLive: async s => s },
    );
    expect(forwardedTarget).toBe('acp-direct-hit');
  });

  it('targeted lookup resolves a bare native id that itself starts with "acp-" via the literal-bare fallback', async () => {
    const home = process.env.ATOMCODE_HOME!;
    // A native id "acp-demo" has wire id "acp-acp-demo". Wire-first
    // normalization of the user-typed "acp-demo" would strip one prefix and
    // look for "demo.index", missing the real "acp-demo.index".
    writeAtomcodeSession({
      home,
      bucket: 'bucket-acp-prefix',
      nativeId: 'acp-demo',
      indexOverrides: { updated_at: 50_000 },
      userMessages: ['Double prefix native session'],
    });
    const hit = await discoverAtomcodeSessions({ limit: 20, dataDir: home, targetId: 'acp-demo' });
    expect(hit.map(r => ({ id: r.cliSessionId, title: r.title }))).toEqual([
      { id: 'acp-acp-demo', title: 'Double prefix native session' },
    ]);

    // A normal wire id keeps wire-first priority and must not be broken by the
    // added literal-bare fallback.
    writeAtomcodeSession({
      home,
      bucket: 'bucket-normal',
      nativeId: NATIVE_ID,
      indexOverrides: { updated_at: 60_000 },
      userMessages: ['Normal uuid session'],
    });
    const wire = await discoverAtomcodeSessions({ limit: 20, dataDir: home, targetId: WIRE_ID });
    expect(wire.map(r => r.cliSessionId)).toEqual([WIRE_ID]);
  });

  it('terminates for a fractional limit whose cap carries a tiny float remainder', async () => {
    const home = process.env.ATOMCODE_HOME!;
    // 1002 groups with a present but unparseable .index: each counts as an
    // inspected group but yields no session. limit=20.000000000000004 makes
    // maxIndexInspected carry a ~1e-13 fractional tail; without integer
    // normalization the batch cursor advances by sub-integer steps and the
    // loop never reaches the cap (observed as a probe timeout).
    const garbageBucket = 'bucket-garbage';
    const bucketDir = join(home, 'sessions', garbageBucket);
    mkdirSync(bucketDir, { recursive: true });
    for (let i = 0; i < 1002; i++) {
      writeFileSync(join(bucketDir, `garbage-${String(i).padStart(4, '0')}.index`), 'not-json');
    }
    const out = await discoverAtomcodeSessions({ limit: 20.000000000000004, dataDir: home });
    expect(out).toEqual([]);
  }, 20_000);

  it.each([
    ['corrupt primary index', 'corrupt'],
    ['ambiguous primary copies', 'ambiguous'],
    ['subagent primary filtered', 'subagent'],
  ])('literal-bare fallback runs after the primary interpretation fails full validation (%s)', async (_label, shape) => {
    const home = process.env.ATOMCODE_HOME!;
    // The literal interpretation "acp-demo" is a valid session in its own bucket.
    writeAtomcodeSession({
      home,
      bucket: 'bucket-literal',
      nativeId: 'acp-demo',
      indexOverrides: { updated_at: 50_000 },
      userMessages: ['Literal double prefix session'],
    });
    // The wire-first primary interpretation "demo" has a raw index but cannot
    // yield a recoverable session.
    if (shape === 'corrupt') {
      writeAtomcodeSession({ home, bucket: 'bucket-primary', nativeId: 'demo', indexRaw: 'not-json' });
    } else if (shape === 'ambiguous') {
      writeAtomcodeSession({ home, bucket: 'bucket-primary-a', nativeId: 'demo', indexOverrides: { updated_at: 40_000 }, userMessages: ['Primary demo A'] });
      writeAtomcodeSession({ home, bucket: 'bucket-primary-b', nativeId: 'demo', indexOverrides: { updated_at: 41_000 }, userMessages: ['Primary demo B'] });
    } else {
      writeAtomcodeSession({
        home, bucket: 'bucket-primary', nativeId: 'demo',
        indexOverrides: { owner: 'subagent' }, userMessages: ['Primary demo subagent'],
      });
    }
    const out = await discoverAtomcodeSessions({ limit: 20, dataDir: home, targetId: 'acp-demo' });
    expect(out.map(r => r.cliSessionId)).toEqual(['acp-acp-demo']);
    expect(out[0]?.title).toBe('Literal double prefix session');
  });

  it('applies exclude per interpretation: a bare "demo" exclusion does not block the literal "acp-demo" fallback', async () => {
    const home = process.env.ATOMCODE_HOME!;
    writeAtomcodeSession({
      home,
      bucket: 'bucket-literal',
      nativeId: 'acp-demo',
      indexOverrides: { updated_at: 50_000 },
      userMessages: ['Literal session not excluded by demo'],
    });
    // The exclude set contains only the PRIMARY bare native id "demo"; the
    // literal candidate forms "acp-acp-demo" / "acp-demo" are not excluded.
    const out = await discoverAtomcodeSessions({
      limit: 20, dataDir: home, targetId: 'acp-demo', exclude: new Set(['demo']),
    });
    expect(out.map(r => r.cliSessionId)).toEqual(['acp-acp-demo']);

    // The literal candidate's own bare form is still honored as an exclusion.
    const blocked = await discoverAtomcodeSessions({
      limit: 20, dataDir: home, targetId: 'acp-demo', exclude: new Set(['acp-demo']),
    });
    expect(blocked).toEqual([]);
  });

  it('re-validates the bucket real directory before reading events (parent-symlink swap race)', async () => {
    const home = process.env.ATOMCODE_HOME!;
    const { promises: fsp } = await import('node:fs');
    const bucketDir = join(home, 'sessions', 'bucket-race');
    // Legitimate inside-session fixture (real bucket directory).
    writeAtomcodeSession({
      home,
      bucket: 'bucket-race',
      nativeId: 'race-victim',
      indexOverrides: { updated_at: 50_000 },
      userMessages: ['INSIDE_RACE_TITLE'],
    });
    // External bucket tree OUTSIDE the AtomCode sessions root, holding the
    // swapped-in contents with the attacker-controlled title.
    const outsideBucket = join(root, 'outside-evil', 'bucket-race');
    mkdirSync(outsideBucket, { recursive: true });
    writeFileSync(join(outsideBucket, 'race-victim.index'), JSON.stringify({
      v: 1, id: 'race-victim', name: 'race-victim', user_renamed: false, ai_named: false,
      owner: 'native', origin: 'manual', working_dir: workDir,
      created_at: 1, updated_at: 2, turn_count: 1, message_count: 3,
      turn_stats: [], format_version: 15,
    }));
    writeFileSync(join(outsideBucket, 'race-victim.events'), [
      JSON.stringify({ header: { version: 15, id: 'race-victim', created_at: 1, cwd: workDir } }),
      JSON.stringify({ seq: 1, event: { kind: 'user_message', turn: 1, text: 'OUTSIDE_AFTER_PARENT_SYMLINK_SWAP' } }),
    ].join('\n') + '\n');

    // Swap the real bucket dir for the outside symlink at the events-read
    // directory re-check (the 2nd lstat of the bucket path; the 1st is the
    // index-read check). A cached bucket verdict or a skipped per-open check
    // would miss this and adopt the outside session.
    const realLstat = fsp.lstat;
    let bucketLstatCount = 0;
    const lstatSpy = vi.spyOn(fsp, 'lstat');
    lstatSpy.mockImplementation((async (path: unknown, ...rest: unknown[]) => {
      if (String(path) === bucketDir) {
        bucketLstatCount += 1;
        if (bucketLstatCount === 2) {
          rmSync(bucketDir, { recursive: true, force: true });
          symlinkSync(outsideBucket, bucketDir);
        }
      }
      return (realLstat as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as typeof fsp.lstat);
    try {
      const out = await discoverAtomcodeSessions({ limit: 20, dataDir: home, targetId: 'race-victim' });
      // The parent-symlink swap must be rejected by the per-open real-dir
      // check; no session from outside the sessions tree is adopted.
      expect(out).toEqual([]);
      // Positive control: the swap really fired during the scan.
      expect(bucketLstatCount).toBeGreaterThanOrEqual(2);
      expect(lstatSync(bucketDir).isSymbolicLink()).toBe(true);
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it('checks working-dir existence per candidate without memoizing across shared-cwd sessions (cross-batch deletion)', async () => {
    const home = process.env.ATOMCODE_HOME!;
    const { promises: fsp } = await import('node:fs');
    // 12 valid sessions sharing the beforeEach workDir, plus one oldest session
    // processed last (the 13th candidate).
    for (let i = 0; i < 12; i++) {
      const nativeId = `cwdkeep-${String(i).padStart(2, '0')}`;
      const w = writeAtomcodeSession({
        home,
        bucket: 'bucket-cwd',
        nativeId,
        indexOverrides: { updated_at: 1_795_849_900_000 + i },
        userMessages: [`keep prompt ${i}`],
      });
      const t = new Date(1_800_000_000_000 + (i + 1) * 1000);
      utimesSync(w.indexPath, t, t);
    }
    const last = writeAtomcodeSession({
      home,
      bucket: 'bucket-cwd',
      nativeId: 'cwdlast',
      indexOverrides: { updated_at: 1_795_849_900_000 - 1 },
      userMessages: ['last prompt'],
    });
    const oldT = new Date(1_800_000_000_000);
    utimesSync(last.indexPath, oldT, oldT);

    // Count real cwd stats and remove the shared cwd right before the 13th
    // check (the last-processed session). A memoized existence verdict would
    // serve the first "exists" result to all 13 candidates and keep the
    // deleted-cwd session; per-candidate fresh checks reject it.
    const realStat = fsp.stat;
    let workDirStatCount = 0;
    const statSpy = vi.spyOn(fsp, 'stat');
    statSpy.mockImplementation((async (path: unknown, ...rest: unknown[]) => {
      if (String(path) === workDir) {
        workDirStatCount += 1;
        if (workDirStatCount === 13) rmSync(workDir, { recursive: true, force: true });
      }
      return (realStat as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as typeof fsp.stat);
    try {
      const out = await discoverAtomcodeSessions({ limit: 20, dataDir: home });
      const ids = out.map(r => r.cliSessionId).sort();
      expect(ids).toHaveLength(12);
      expect(ids).not.toContain('acp-cwdlast');
      expect(ids).toEqual(
        Array.from({ length: 12 }, (_, i) => `acp-cwdkeep-${String(i).padStart(2, '0')}`).sort(),
      );
      // Positive control: the deletion hook fired on the 13th fresh check.
      expect(workDirStatCount).toBe(13);
      expect(existsSync(workDir)).toBe(false);
    } finally {
      statSpy.mockRestore();
    }
  });
});

describe('AtomCode /adopt preflight symlink-root chain parity with Qoder', () => {
  const APP = 'cli_atom_sym_guard';
  const OWNER_OPEN_ID = 'ou_0123456789abcdef0123456789abcdef';

  function guardInput(
    targetCwd: string,
    wireId: string,
    overrides: {
      assistantOwnerOpenId?: string;
      botAssistantMode?: boolean;
    } = {},
  ) {
    return {
      larkAppId: APP,
      session: {
        sessionId: 'sess-atom-sym',
        chatId: 'oc_atom',
        rootMessageId: 'om_atom',
        title: 'Atom sym',
        status: 'active',
        createdAt: new Date().toISOString(),
        scope: 'thread',
        chatType: 'group',
        larkAppId: APP,
        workingDir: targetCwd,
        cliId: 'atomcode',
        ...(overrides.assistantOwnerOpenId ? { assistantOwnerOpenId: overrides.assistantOwnerOpenId } : {}),
      } as unknown as Parameters<typeof isIsolatedResumeImportTargetUnavailable>[0]['session'],
      initConfig: {
        cliId: 'atomcode',
        readIsolation: true,
        backendType: 'pty',
        ...(overrides.assistantOwnerOpenId ? { assistantOwnerOpenId: overrides.assistantOwnerOpenId } : {}),
      } as Parameters<typeof isIsolatedResumeImportTargetUnavailable>[0]['initConfig'],
      cliId: 'atomcode',
      botReadIsolation: true,
      ...(overrides.botAssistantMode ? { botAssistantMode: true } : {}),
      sessionDataDir: join(root, 'data'),
      envSandbox: '',
      target: { cliSessionId: wireId, cwd: targetCwd },
    };
  }

  it.skipIf(process.platform === 'win32')(
    'fails closed when <BOT_HOME>/atomcode is a symlink to a real AtomCode home',
    () => {
      const botHome = join(root, 'bots', APP);
      const atomRoot = join(botHome, 'atomcode');
      const targetCwd = workDir;

      // Positive control A: a real (non-symlink) isolated root with a valid
      // fixture passes the preflight.
      mkdirSync(atomRoot, { recursive: true });
      const realFixture = writeAtomcodeSession({ home: atomRoot, workingDir: targetCwd });
      expect(isIsolatedResumeImportTargetUnavailable(guardInput(targetCwd, realFixture.wireId))).toBe(false);

      // Replace the real root with a symlink to a separate valid AtomCode home.
      rmSync(atomRoot, { recursive: true, force: true });
      const linkedHome = join(root, 'real-atom-home');
      const linkFixture = writeAtomcodeSession({ home: linkedHome, workingDir: targetCwd });
      mkdirSync(botHome, { recursive: true });
      symlinkSync(linkedHome, atomRoot);

      // The raw target probe follows the link and accepts the valid transcript...
      expect(atomcodeResumeTargetExists({
        cliSessionId: linkFixture.wireId,
        workingDir: targetCwd,
        dataDir: atomRoot,
      })).toBe(true);
      // ...but the preflight must apply the no-follow chain gate (parity with the
      // Qoder branch and worker.secureAtomcodeHome) and refuse before mutation.
      expect(isIsolatedResumeImportTargetUnavailable(guardInput(targetCwd, linkFixture.wireId))).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails closed when <BOT_HOME> itself is a symlink to a real bot home',
    () => {
      const botsDir = join(root, 'bots');
      const botHomeLink = join(botsDir, APP);
      const realBotHome = join(root, 'real-bot-home');
      const realAtomRoot = join(realBotHome, 'atomcode');
      const targetCwd = workDir;

      const fixture = writeAtomcodeSession({
        home: realAtomRoot,
        nativeId: 'bot-home-sym-target',
        workingDir: targetCwd,
      });
      mkdirSync(botsDir, { recursive: true });
      symlinkSync(realBotHome, botHomeLink);

      expect(atomcodeResumeTargetExists({
        cliSessionId: fixture.wireId,
        workingDir: targetCwd,
        dataDir: join(botHomeLink, 'atomcode'),
      })).toBe(true);
      expect(isIsolatedResumeImportTargetUnavailable(guardInput(targetCwd, fixture.wireId))).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails closed when assistantMode <BOT_HOME>/users/<owner> is a symlink',
    () => {
      const botHome = join(root, 'bots', APP);
      const usersDir = join(botHome, 'users');
      const ownerHome = assistantUserHome(botHome, OWNER_OPEN_ID);
      const targetCwd = assistantWorkDir(ownerHome);

      // Positive control A: a real owner-scoped isolated tree passes preflight.
      mkdirSync(targetCwd, { recursive: true });
      const realFixture = writeAtomcodeSession({
        home: join(ownerHome, 'atomcode'),
        nativeId: 'owner-real-ok',
        workingDir: targetCwd,
      });
      expect(isIsolatedResumeImportTargetUnavailable(guardInput(targetCwd, realFixture.wireId, {
        assistantOwnerOpenId: OWNER_OPEN_ID,
        botAssistantMode: true,
      }))).toBe(false);

      // Replace users/<owner> with a symlink to an external real owner home.
      rmSync(ownerHome, { recursive: true, force: true });
      const realOwnerHome = join(root, 'real-owner-home');
      const linkFixture = writeAtomcodeSession({
        home: join(realOwnerHome, 'atomcode'),
        nativeId: 'owner-sym-target',
        workingDir: targetCwd,
      });
      mkdirSync(usersDir, { recursive: true });
      symlinkSync(realOwnerHome, ownerHome);

      // Positive control B: raw probe follows the symlinked owner dir and returns true.
      expect(atomcodeResumeTargetExists({
        cliSessionId: linkFixture.wireId,
        workingDir: targetCwd,
        dataDir: join(ownerHome, 'atomcode'),
      })).toBe(true);

      expect(isIsolatedResumeImportTargetUnavailable(guardInput(targetCwd, linkFixture.wireId, {
        assistantOwnerOpenId: OWNER_OPEN_ID,
        botAssistantMode: true,
      }))).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails closed when assistantMode <BOT_HOME>/users is a symlink',
    () => {
      const botHome = join(root, 'bots', APP);
      const usersLink = join(botHome, 'users');
      const ownerHome = assistantUserHome(botHome, OWNER_OPEN_ID);
      const targetCwd = assistantWorkDir(ownerHome);

      const realUsersDir = join(root, 'real-users-dir');
      const realOwnerAtomRoot = join(realUsersDir, OWNER_OPEN_ID, 'atomcode');
      const fixture = writeAtomcodeSession({
        home: realOwnerAtomRoot,
        nativeId: 'users-dir-sym-target',
        workingDir: targetCwd,
      });
      mkdirSync(botHome, { recursive: true });
      symlinkSync(realUsersDir, usersLink);

      // Positive control: raw probe follows the symlinked users/ component and returns true.
      expect(atomcodeResumeTargetExists({
        cliSessionId: fixture.wireId,
        workingDir: targetCwd,
        dataDir: join(ownerHome, 'atomcode'),
      })).toBe(true);

      expect(isIsolatedResumeImportTargetUnavailable(guardInput(targetCwd, fixture.wireId, {
        assistantOwnerOpenId: OWNER_OPEN_ID,
        botAssistantMode: true,
      }))).toBe(true);
    },
  );
});
