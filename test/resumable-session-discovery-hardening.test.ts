import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  discoverAntigravitySessions,
  discoverClaudeFamilySessions,
  discoverRolloutSessions,
  findLatestClaudeTitles,
} from '../src/services/resumable-session-discovery.js';
import {
  traexRolloutUserInputs,
  traexSessionIdFromRolloutPath,
} from '../src/services/traex-transcript.js';
import { GOAL_COMMAND_OBJECTIVE } from '../src/workflows/v3/contract.js';

const TRAEX = {
  dialect: 'traex' as const,
  userInputTexts: traexRolloutUserInputs,
  sessionIdFromPath: traexSessionIdFromRolloutPath,
};

const jsonl = (...lines: unknown[]): string => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';

function traexUserTurn(sessionId: string, text: string, turnId = 'turn-1', threadId = sessionId) {
  return {
    type: 'history_mutation',
    payload: {
      operation: 'append',
      turn_id: turnId,
      items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }],
      display_completions: [{
        thread_id: threadId,
        turn_id: turnId,
        item: { type: 'UserMessage', content: [{ type: 'text', text }] },
      }],
    },
  };
}

describe('resumable-session-discovery hardening', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ─── 1. Symlink escape, directory traversal & tree-root boundary ──────────

  describe('symlink and tree-root boundary protection', () => {
    it('Claude: skips leaf symlinks, symlinked subdirectories, and symlinked projects root', async () => {
      const outside = makeTempDir('bmx-hard-outside-');
      const outsideFile = join(outside, 'secret.jsonl');
      writeFileSync(outsideFile, jsonl(
        { type: 'user', cwd: '/work/secret', message: { role: 'user', content: 'top secret outside prompt' } },
      ));

      const dataDir = makeTempDir('bmx-hard-claude-');
      const projDir = join(dataDir, 'projects', '-work-ok');
      mkdirSync(projDir, { recursive: true });
      writeFileSync(join(projDir, 'legit-session.jsonl'), jsonl(
        { type: 'user', cwd: '/work/ok', message: { role: 'user', content: 'legit prompt' } },
      ));
      // Leaf symlink inside projects tree pointing outside.
      symlinkSync(outsideFile, join(projDir, 'symlink-leaf.jsonl'));
      // Subdirectory symlink inside projects tree pointing outside.
      symlinkSync(outside, join(dataDir, 'projects', '-evil-dir'));

      const out = await discoverClaudeFamilySessions(dataDir, 10);
      expect(out.map((s) => s.cliSessionId)).toEqual(['legit-session']);

      // Symlinked projects root itself must fail closed.
      const symlinkRootDataDir = makeTempDir('bmx-hard-claude-root-');
      symlinkSync(join(dataDir, 'projects'), join(symlinkRootDataDir, 'projects'));
      expect(await discoverClaudeFamilySessions(symlinkRootDataDir, 10)).toEqual([]);
    });

    it('findLatestClaudeTitles: rejects leaf symlinks and symlinked parent directories under writableTreeRoot', async () => {
      const outside = makeTempDir('bmx-hard-title-outside-');
      const outsideFile = join(outside, 'outside.jsonl');
      writeFileSync(outsideFile, jsonl(
        { type: 'custom-title', customTitle: 'Leaked Outside Title' },
      ));

      const root = makeTempDir('bmx-hard-title-root-');
      const subDir = join(root, '-sub');
      mkdirSync(subDir, { recursive: true });
      const leafLink = join(subDir, 'leaf.jsonl');
      symlinkSync(outsideFile, leafLink);

      expect(await findLatestClaudeTitles(leafLink, { writableTreeRoot: root })).toEqual({
        customTitle: '',
        aiTitle: '',
      });

      // Simulate TOCTOU directory swap: a symlinked parent dir leads to a real file outside root.
      const dirLink = join(root, '-swapped');
      symlinkSync(outside, dirLink);
      expect(await findLatestClaudeTitles(join(dirLink, 'outside.jsonl'), { writableTreeRoot: root })).toEqual({
        customTitle: '',
        aiTitle: '',
      });
    });

    it('pins the writable tree root across a deterministic root-to-symlink swap', async () => {
      const parent = makeTempDir('bmx-hard-root-swap-');
      const root = join(parent, 'projects');
      const movedRoot = join(parent, 'projects-moved');
      const outside = join(parent, 'outside');
      const relativeFile = join('hash', 'session.jsonl');
      mkdirSync(join(root, 'hash'), { recursive: true });
      mkdirSync(join(outside, 'hash'), { recursive: true });
      writeFileSync(join(root, relativeFile), jsonl({ customTitle: 'inside-title' }));
      writeFileSync(join(outside, relativeFile), jsonl({ customTitle: 'outside-secret-title' }));

      type Lstat = typeof fsPromises.lstat;
      type Realpath = typeof fsPromises.realpath;
      const mutableFs = fsPromises as unknown as { lstat: Lstat; realpath: Realpath };
      const originalLstat = mutableFs.lstat;
      const originalRealpath = mutableFs.realpath;
      let swapped = false;
      const swapRoot = () => {
        if (swapped) return;
        swapped = true;
        renameSync(root, movedRoot);
        symlinkSync(outside, root, 'dir');
      };
      try {
        // Hook both sides of the fix boundary: the old implementation reaches
        // lstat before opening the leaf; the pinned implementation reaches
        // realpath after opening the root descriptor. The swap is deterministic
        // in either version, so this test fails if the pin is removed.
        mutableFs.lstat = (async (path: Parameters<Lstat>[0], options?: Parameters<Lstat>[1]) => {
          const stat = await originalLstat(path, options as never);
          if (String(path) === root) swapRoot();
          return stat;
        }) as Lstat;
        mutableFs.realpath = (async (path: Parameters<Realpath>[0], options?: Parameters<Realpath>[1]) => {
          const real = await originalRealpath(path, options as never);
          if (String(path) === root) swapRoot();
          return real;
        }) as Realpath;

        expect(await findLatestClaudeTitles(join(root, relativeFile), { writableTreeRoot: root })).toEqual({
          customTitle: '',
          aiTitle: '',
        });
        expect(swapped).toBe(true);
      } finally {
        mutableFs.lstat = originalLstat;
        mutableFs.realpath = originalRealpath;
      }
    });

    it('Rollout (Codex & TraeX): skips leaf symlinks, symlinked subdirs, and symlinked sessionsRoot', async () => {
      const outside = makeTempDir('bmx-hard-rollout-outside-');
      const outsideRollout = join(outside, 'rollout-secret.jsonl');
      writeFileSync(outsideRollout, jsonl(
        { type: 'session_meta', payload: { id: 'outside-secret', cwd: '/work/secret' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'secret rollout prompt' } },
      ));

      const sessionsRoot = makeTempDir('bmx-hard-rollout-');
      const dayDir = join(sessionsRoot, '2026', '12', '27');
      mkdirSync(dayDir, { recursive: true });
      writeFileSync(join(dayDir, 'rollout-legit.jsonl'), jsonl(
        { type: 'session_meta', payload: { id: 'legit-rollout', cwd: '/work/ok' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'legit rollout prompt' } },
      ));
      symlinkSync(outsideRollout, join(dayDir, 'rollout-leaf-link.jsonl'));
      symlinkSync(outside, join(sessionsRoot, '2026', '12', 'evil-day'));

      const codexOut = await discoverRolloutSessions(sessionsRoot, 10);
      expect(codexOut.map((s) => s.cliSessionId)).toEqual(['legit-rollout']);

      const traexOut = await discoverRolloutSessions(sessionsRoot, 10, undefined, TRAEX);
      expect(traexOut.map((s) => s.cliSessionId)).toEqual(['legit-rollout']);

      // Symlinked sessionsRoot itself must fail closed.
      const linkParent = makeTempDir('bmx-hard-rollout-rootlink-');
      const linkedRoot = join(linkParent, 'sessions');
      symlinkSync(sessionsRoot, linkedRoot);
      expect(await discoverRolloutSessions(linkedRoot, 10)).toEqual([]);
    });

    it('Antigravity: rejects a symlinked history.jsonl file', async () => {
      const outside = makeTempDir('bmx-hard-agy-outside-');
      const target = join(outside, 'real-history.jsonl');
      writeFileSync(target, jsonl(
        { display: 'outside prompt', timestamp: 1000, workspace: '/work/outside', conversationId: 'conv-outside' },
      ));

      const dir = makeTempDir('bmx-hard-agy-link-');
      const historyLink = join(dir, 'history.jsonl');
      symlinkSync(target, historyLink);

      expect(await discoverAntigravitySessions(historyLink, 10)).toEqual([]);
    });
  });

  // ─── 2. FIFO named pipe non-blocking DoS protection ───────────────────────

  describe.skipIf(process.platform === 'win32')('FIFO named pipe non-blocking protection', () => {
    it('returns promptly without blocking when encountering FIFOs across all discovery paths', async () => {
      // Claude directory with a FIFO alongside a valid transcript
      const claudeDir = makeTempDir('bmx-hard-fifo-claude-');
      const projDir = join(claudeDir, 'projects', '-work-fifo');
      mkdirSync(projDir, { recursive: true });
      const claudeFifo = join(projDir, 'fifo-trap.jsonl');
      execFileSync('mkfifo', [claudeFifo]);
      writeFileSync(join(projDir, 'valid-claude.jsonl'), jsonl(
        { type: 'user', cwd: '/work/ok', message: { role: 'user', content: 'still discovered' } },
      ));

      // Rollout directory with a FIFO alongside a valid rollout
      const rolloutDir = makeTempDir('bmx-hard-fifo-rollout-');
      const dayDir = join(rolloutDir, '2026', '12', '27');
      mkdirSync(dayDir, { recursive: true });
      const rolloutFifo = join(dayDir, 'rollout-fifo-trap.jsonl');
      execFileSync('mkfifo', [rolloutFifo]);
      writeFileSync(join(dayDir, 'rollout-valid.jsonl'), jsonl(
        { type: 'session_meta', payload: { id: 'valid-rollout', cwd: '/work/ok' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'rollout ok' } },
      ));

      // Direct FIFO path for Antigravity and findLatestClaudeTitles
      const agyDir = makeTempDir('bmx-hard-fifo-agy-');
      const agyFifo = join(agyDir, 'history.jsonl');
      execFileSync('mkfifo', [agyFifo]);

      const t0 = performance.now();
      const [claudeOut, rolloutOut, agyOut, titleOut] = await Promise.all([
        discoverClaudeFamilySessions(claudeDir, 10),
        discoverRolloutSessions(rolloutDir, 10),
        discoverAntigravitySessions(agyFifo, 10),
        findLatestClaudeTitles(claudeFifo, { writableTreeRoot: join(claudeDir, 'projects') }),
      ]);
      const elapsedMs = performance.now() - t0;

      expect(elapsedMs).toBeLessThan(2_000);
      expect(claudeOut.map((s) => s.cliSessionId)).toEqual(['valid-claude']);
      expect(rolloutOut.map((s) => s.cliSessionId)).toEqual(['valid-rollout']);
      expect(agyOut).toEqual([]);
      expect(titleOut).toEqual({ customTitle: '', aiTitle: '' });
    });
  });

  // ─── 3. Oversized line OOM protection & bounded scan / limit cap ──────────

  describe('oversized line and bounded scan protection', () => {
    it('drops >2 MiB malformed/oversized lines without OOM and still parses following valid lines', async () => {
      const oversizedPayload = 'x'.repeat(2 * 1024 * 1024 + 128 * 1024);

      // Claude head + tail
      const claudeDir = makeTempDir('bmx-hard-bigline-claude-');
      const projDir = join(claudeDir, 'projects', '-work-big');
      mkdirSync(projDir, { recursive: true });
      const claudeFile = join(projDir, 'survives-huge-line.jsonl');
      writeFileSync(claudeFile, [
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: oversizedPayload } }),
        JSON.stringify({ type: 'user', cwd: '/work/big', message: { role: 'user', content: 'valid prompt after huge line' } }),
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: oversizedPayload } }),
        JSON.stringify({ type: 'custom-title', customTitle: 'Title After Huge Tail Line' }),
        '',
      ].join('\n'));

      const claudeOut = await discoverClaudeFamilySessions(claudeDir, 10);
      expect(claudeOut).toHaveLength(1);
      expect(claudeOut[0]).toMatchObject({
        cliSessionId: 'survives-huge-line',
        cwd: '/work/big',
        title: 'Title After Huge Tail Line',
      });

      // Codex rollout
      const rolloutDir = makeTempDir('bmx-hard-bigline-rollout-');
      const dayDir = join(rolloutDir, '2026', '12', '27');
      mkdirSync(dayDir, { recursive: true });
      writeFileSync(join(dayDir, 'rollout-huge.jsonl'), [
        JSON.stringify({ type: 'session_meta', payload: { id: 'rollout-after-huge', cwd: '/work/big' } }),
        JSON.stringify({ type: 'assistant', payload: { blob: oversizedPayload } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'valid rollout after huge line' } }),
        '',
      ].join('\n'));

      const rolloutOut = await discoverRolloutSessions(rolloutDir, 10);
      expect(rolloutOut).toEqual([
        expect.objectContaining({
          cliSessionId: 'rollout-after-huge',
          cwd: '/work/big',
          title: 'valid rollout after huge line',
        }),
      ]);

      // Antigravity
      const agyDir = makeTempDir('bmx-hard-bigline-agy-');
      const historyPath = join(agyDir, 'history.jsonl');
      writeFileSync(historyPath, [
        JSON.stringify({ display: oversizedPayload, timestamp: 1000, workspace: '/work/big', conversationId: 'conv-huge' }),
        JSON.stringify({ display: 'valid agy prompt', timestamp: 2000, workspace: '/work/big', conversationId: 'conv-ok' }),
        '',
      ].join('\n'));

      const agyOut = await discoverAntigravitySessions(historyPath, 10);
      expect(agyOut).toEqual([
        expect.objectContaining({
          cliSessionId: 'conv-ok',
          cwd: '/work/big',
          title: 'valid agy prompt',
        }),
      ]);
    });

    it('Antigravity: reads the newest tail beyond 64 MiB without forgetting an earlier botmux marker', async () => {
      const agyDir = makeTempDir('bmx-hard-agy-large-log-');
      const historyPath = join(agyDir, 'history.jsonl');
      writeFileSync(historyPath, jsonl(
        { display: 'old one', timestamp: 1000, workspace: '/work/old', conversationId: 'conv-old' },
        {
          display: '<user_message>@agy hi</user_message>\n<sender type="user" open_id="ou_z" />',
          timestamp: 1001,
          workspace: '/work/bmx',
          conversationId: 'conv-bmx',
        },
      ));
      const paddingLine = jsonl({
        display: `padding ${'p'.repeat(2 * 1024 * 1024 - 1024)}`,
        timestamp: 2000,
        workspace: '/work/pad',
        conversationId: 'conv-pad',
      });
      for (let i = 0; i < 34; i++) appendFileSync(historyPath, paddingLine);
      appendFileSync(historyPath, jsonl(
        {
          display: 'external use after an old botmux submit',
          timestamp: 8_000_000,
          workspace: '/work/bmx',
          conversationId: 'conv-bmx',
        },
        { display: 'brand new', timestamp: 9_000_000, workspace: '/work/new', conversationId: 'conv-new' },
      ));
      expect(statSync(historyPath).size).toBeGreaterThan(64 * 1024 * 1024);

      const out = await discoverAntigravitySessions(historyPath, 10);
      expect(out.map((s) => s.cliSessionId)).toEqual(['conv-new', 'conv-pad', 'conv-old']);
      expect(out[0]).toMatchObject({ cwd: '/work/new', title: 'brand new', lastActivityAt: 9_000_000 });
    });

    it('Antigravity: fails closed instead of evicting a botmux taint at conversation capacity', async () => {
      const agyDir = makeTempDir('bmx-hard-agy-taint-cap-');
      const historyPath = join(agyDir, 'history.jsonl');
      const display = '<user_message>@agy hi</user_message>\n<sender type="user" open_id="ou_z" />';
      const lines = [JSON.stringify({
        display,
        timestamp: 1,
        workspace: '/work/victim',
        conversationId: 'conv-victim',
      })];
      for (let i = 0; i < 50_000; i++) {
        lines.push(JSON.stringify({
          display,
          timestamp: 2 + i,
          workspace: '/work/bmx',
          conversationId: `conv-bmx-${i}`,
        }));
      }
      lines.push(JSON.stringify({
        display: 'later external submit',
        timestamp: 100_000,
        workspace: '/work/victim',
        conversationId: 'conv-victim',
      }));
      writeFileSync(historyPath, `${lines.join('\n')}\n`);

      expect(await discoverAntigravitySessions(historyPath, 10)).toEqual([]);
    });

    it('clamps excessive finite limits to the upper discovery cap and preserves mtime order under concurrency', async () => {
      const agyDir = makeTempDir('bmx-hard-cap-agy-');
      const historyPath = join(agyDir, 'history.jsonl');
      const agyLines: string[] = [];
      for (let i = 0; i < 550; i++) {
        agyLines.push(JSON.stringify({
          display: `task ${i}`,
          timestamp: 1_000 + i,
          workspace: '/work/cap',
          conversationId: `conv-${i}`,
        }));
      }
      writeFileSync(historyPath, agyLines.join('\n') + '\n');

      const agyOut = await discoverAntigravitySessions(historyPath, 10_000);
      expect(agyOut).toHaveLength(500);
      expect(agyOut[0]?.cliSessionId).toBe('conv-549');
      expect(agyOut[499]?.cliSessionId).toBe('conv-50');

      // Claude bounded concurrency: 30 sessions, request top 15 -> strictly ordered newest first
      const claudeDir = makeTempDir('bmx-hard-conc-claude-');
      const projDir = join(claudeDir, 'projects', '-work-conc');
      mkdirSync(projDir, { recursive: true });
      for (let i = 0; i < 30; i++) {
        const file = join(projDir, `sess-${String(i).padStart(2, '0')}.jsonl`);
        writeFileSync(file, jsonl(
          { type: 'user', cwd: '/work/conc', message: { role: 'user', content: `prompt ${i}` } },
        ));
        const ts = 1_790_000_000 + i * 10;
        utimesSync(file, ts, ts);
      }
      const claudeOut = await discoverClaudeFamilySessions(claudeDir, 15);
      expect(claudeOut).toHaveLength(15);
      expect(claudeOut[0]?.cliSessionId).toBe('sess-29');
      expect(claudeOut[14]?.cliSessionId).toBe('sess-15');
    });
  });

  // ─── 4. limit boundary normalization ──────────────────────────────────────

  describe('limit boundary normalization', () => {
    let claudeDir: string;
    let rolloutDir: string;
    let historyPath: string;

    beforeEach(() => {
      claudeDir = makeTempDir('bmx-hard-limit-claude-');
      const projDir = join(claudeDir, 'projects', '-work-lim');
      mkdirSync(projDir, { recursive: true });
      for (let i = 0; i < 3; i++) {
        const p = join(projDir, `claude-${i}.jsonl`);
        writeFileSync(p, jsonl(
          { type: 'user', cwd: '/work/lim', message: { role: 'user', content: `claude prompt ${i}` } },
        ));
        utimesSync(p, 1_790_000_000 + i * 10, 1_790_000_000 + i * 10);
      }

      rolloutDir = makeTempDir('bmx-hard-limit-rollout-');
      const dayDir = join(rolloutDir, '2026', '12', '27');
      mkdirSync(dayDir, { recursive: true });
      for (let i = 0; i < 3; i++) {
        const p = join(dayDir, `rollout-${i}.jsonl`);
        writeFileSync(p, jsonl(
          { type: 'session_meta', payload: { id: `roll-${i}`, cwd: '/work/lim' } },
          { type: 'event_msg', payload: { type: 'user_message', message: `rollout prompt ${i}` } },
        ));
        utimesSync(p, 1_790_000_000 + i * 10, 1_790_000_000 + i * 10);
      }

      const agyDir = makeTempDir('bmx-hard-limit-agy-');
      historyPath = join(agyDir, 'history.jsonl');
      writeFileSync(historyPath, jsonl(
        { display: 'agy 0', timestamp: 1000, workspace: '/work/lim', conversationId: 'agy-0' },
        { display: 'agy 1', timestamp: 2000, workspace: '/work/lim', conversationId: 'agy-1' },
        { display: 'agy 2', timestamp: 3000, workspace: '/work/lim', conversationId: 'agy-2' },
      ));
    });

    it.each([0, -1, -10, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.5])(
      'returns [] for invalid or non-positive limit=%s across all discovery functions',
      async (badLimit) => {
        expect(await discoverClaudeFamilySessions(claudeDir, badLimit)).toEqual([]);
        expect(await discoverRolloutSessions(rolloutDir, badLimit)).toEqual([]);
        expect(await discoverRolloutSessions(rolloutDir, badLimit, undefined, TRAEX)).toEqual([]);
        expect(await discoverAntigravitySessions(historyPath, badLimit)).toEqual([]);
      },
    );

    it('floors positive fractional limits (e.g. 1.9 -> 1) across all discovery functions', async () => {
      expect(await discoverClaudeFamilySessions(claudeDir, 1.9)).toHaveLength(1);
      expect(await discoverRolloutSessions(rolloutDir, 1.9)).toHaveLength(1);
      expect(await discoverRolloutSessions(rolloutDir, 1.9, undefined, TRAEX)).toHaveLength(1);
      expect(await discoverAntigravitySessions(historyPath, 1.9)).toHaveLength(1);
    });
  });

  // ─── 5. State machine & metadata injection hardening ──────────────────────

  describe('session state machine and metadata validation', () => {
    it('rejects dangerous cliSessionId values (flags, path separators, control chars, whitespace, shell metachars)', async () => {
      // Claude filenames become cliSessionId
      const claudeDir = makeTempDir('bmx-hard-id-claude-');
      const projDir = join(claudeDir, 'projects', '-work-id');
      mkdirSync(projDir, { recursive: true });
      for (const badName of ['--dangerously-skip-permissions', '-x', ' padded ', 'bad\ttab']) {
        const p = join(projDir, `${badName}.jsonl`);
        writeFileSync(p, jsonl(
          { type: 'user', cwd: '/work/id', message: { role: 'user', content: 'malicious id prompt' } },
        ));
        utimesSync(p, 1_799_000_000, 1_799_000_000);
      }
      const legitClaude = join(projDir, 'sess-legit-1.jsonl');
      writeFileSync(legitClaude, jsonl(
        { type: 'user', cwd: '/work/id', message: { role: 'user', content: 'legit prompt' } },
      ));
      utimesSync(legitClaude, 1_790_000_000, 1_790_000_000);

      const claudeOut = await discoverClaudeFamilySessions(claudeDir, 1);
      expect(claudeOut.map((s) => s.cliSessionId)).toEqual(['sess-legit-1']);

      // Rollout session_meta.id
      const rolloutDir = makeTempDir('bmx-hard-id-rollout-');
      const dayDir = join(rolloutDir, '2026', '12', '27');
      mkdirSync(dayDir, { recursive: true });
      const badIds = [
        '--dangerously-skip-permissions',
        '-resume',
        '../escape',
        'dir/sub',
        'dir\\sub',
        '.',
        '..',
        'id\x00null',
        'id\nnewline',
        ' leading',
        'trailing ',
        'codex$(touch pwned)',
        'codex`touch pwned`',
        'codex;touch pwned',
        'codex with spaces',
      ];
      badIds.forEach((id, idx) => {
        writeFileSync(join(dayDir, `rollout-bad-${idx}.jsonl`), jsonl(
          { type: 'session_meta', payload: { id, cwd: '/work/id' } },
          { type: 'event_msg', payload: { type: 'user_message', message: `bad ${idx}` } },
        ));
      });
      writeFileSync(join(dayDir, 'rollout-good.jsonl'), jsonl(
        { type: 'session_meta', payload: { id: 'external-wrapped', cwd: '/work/id' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'good rollout' } },
      ));

      const rolloutOut = await discoverRolloutSessions(rolloutDir, 20);
      expect(rolloutOut.map((s) => s.cliSessionId)).toEqual(['external-wrapped']);

      // Antigravity conversationId
      const agyDir = makeTempDir('bmx-hard-id-agy-');
      const historyPath = join(agyDir, 'history.jsonl');
      writeFileSync(historyPath, jsonl(
        ...badIds.map((id, idx) => ({
          display: `bad ${idx}`,
          timestamp: 1000 + idx,
          workspace: '/work/id',
          conversationId: id,
        })),
        { display: 'good agy', timestamp: 9000, workspace: '/work/id', conversationId: 'conv-valid-1' },
      ));

      const agyOut = await discoverAntigravitySessions(historyPath, 20);
      expect(agyOut.map((s) => s.cliSessionId)).toEqual(['conv-valid-1']);
    });

    it('rejects relative, traversal, control-char, or blank cwd values while allowing valid POSIX and Windows paths', async () => {
      const badCwds = [
        '',
        '   ',
        'relative/path',
        './relative',
        '/work/../etc',
        '/work/..',
        'C:\\Users\\..\\Windows',
        '/work/null\x00byte',
        '/work/new\nline',
        ' /work/leading-space',
      ];
      const goodCwds = [
        '/work/repo..v2/app',
        'C:\\Users\\dev\\project',
        'D:/workspace/service',
      ];

      // Claude
      const claudeDir = makeTempDir('bmx-hard-cwd-claude-');
      const projDir = join(claudeDir, 'projects', '-work-cwd');
      mkdirSync(projDir, { recursive: true });
      badCwds.forEach((cwd, i) => {
        writeFileSync(join(projDir, `bad-cwd-${i}.jsonl`), jsonl(
          { type: 'user', cwd, message: { role: 'user', content: `bad cwd ${i}` } },
        ));
      });
      goodCwds.forEach((cwd, i) => {
        writeFileSync(join(projDir, `good-cwd-${i}.jsonl`), jsonl(
          { type: 'user', cwd, message: { role: 'user', content: `good cwd ${i}` } },
        ));
      });
      const claudeOut = await discoverClaudeFamilySessions(claudeDir, 20);
      expect(claudeOut.map((s) => s.cwd).sort()).toEqual([...goodCwds].sort());

      // Rollout (including nativeMetadata.cwd override validation)
      const rolloutDir = makeTempDir('bmx-hard-cwd-rollout-');
      const dayDir = join(rolloutDir, '2026', '12', '27');
      mkdirSync(dayDir, { recursive: true });
      badCwds.forEach((cwd, i) => {
        writeFileSync(join(dayDir, `rollout-bad-cwd-${i}.jsonl`), jsonl(
          { type: 'session_meta', payload: { id: `bad-cwd-${i}`, cwd } },
          { type: 'event_msg', payload: { type: 'user_message', message: `bad ${i}` } },
        ));
      });
      writeFileSync(join(dayDir, 'rollout-bad-native-cwd.jsonl'), jsonl(
        { type: 'session_meta', payload: { id: 'bad-native-cwd', cwd: '/work/ok' } },
        traexUserTurn('bad-native-cwd', 'hello'),
      ));
      writeFileSync(join(dayDir, 'rollout-good-win.jsonl'), jsonl(
        { type: 'session_meta', payload: { id: 'good-win', cwd: 'C:\\Users\\dev\\project' } },
        traexUserTurn('good-win', 'hello win'),
      ));
      const traexOut = await discoverRolloutSessions(rolloutDir, 20, undefined, {
        ...TRAEX,
        metadataById: new Map([
          ['bad-native-cwd', { cwd: '/work/../etc/passwd' }],
        ]),
      });
      expect(traexOut.map((s) => [s.cliSessionId, s.cwd])).toEqual([
        ['good-win', 'C:\\Users\\dev\\project'],
      ]);

      // Antigravity
      const agyDir = makeTempDir('bmx-hard-cwd-agy-');
      const historyPath = join(agyDir, 'history.jsonl');
      writeFileSync(historyPath, jsonl(
        ...badCwds.map((workspace, i) => ({
          display: `bad ${i}`,
          timestamp: 1000 + i,
          workspace,
          conversationId: `agy-bad-${i}`,
        })),
        ...goodCwds.map((workspace, i) => ({
          display: `good ${i}`,
          timestamp: 5000 + i,
          workspace,
          conversationId: `agy-good-${i}`,
        })),
      ));
      const agyOut = await discoverAntigravitySessions(historyPath, 20);
      expect(agyOut.map((s) => s.cwd).sort()).toEqual([...goodCwds].sort());
    });

    it('Codex: deduplicates repeated session_meta.id segments and never resurrects a rejected or excluded session', async () => {
      const rolloutDir = makeTempDir('bmx-hard-codex-dedup-');
      const dayDir = join(rolloutDir, '2026', '12', '27');
      mkdirSync(dayDir, { recursive: true });

      // Duplicate external segments for sid-dup + another session sid-other
      const dupNew = join(dayDir, 'rollout-dup-new.jsonl');
      const dupOld = join(dayDir, 'rollout-dup-old.jsonl');
      const other = join(dayDir, 'rollout-other.jsonl');
      writeFileSync(dupNew, jsonl(
        { type: 'session_meta', payload: { id: 'sid-dup', cwd: '/work/dup-new' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'newest dup segment' } },
      ));
      writeFileSync(dupOld, jsonl(
        { type: 'session_meta', payload: { id: 'sid-dup', cwd: '/work/dup-old' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'older dup segment' } },
      ));
      writeFileSync(other, jsonl(
        { type: 'session_meta', payload: { id: 'sid-other', cwd: '/work/other' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'other external session' } },
      ));
      utimesSync(dupNew, 1_792_300_300, 1_792_300_300);
      utimesSync(dupOld, 1_792_300_200, 1_792_300_200);
      utimesSync(other, 1_792_300_100, 1_792_300_100);

      // Botmux-origin newer segment + clean-looking older segment for sid-bmx
      const bmxNew = join(dayDir, 'rollout-bmx-new.jsonl');
      const bmxOld = join(dayDir, 'rollout-bmx-old.jsonl');
      writeFileSync(bmxNew, jsonl(
        { type: 'session_meta', payload: { id: 'sid-bmx', cwd: '/work/bmx' } },
        { type: 'event_msg', payload: { type: 'user_message', message: '<session_id>bmx-1</session_id>\n<user_message>managed</user_message>' } },
      ));
      writeFileSync(bmxOld, jsonl(
        { type: 'session_meta', payload: { id: 'sid-bmx', cwd: '/work/bmx' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'clean older segment' } },
      ));
      utimesSync(bmxNew, 1_792_300_500, 1_792_300_500);
      utimesSync(bmxOld, 1_792_300_400, 1_792_300_400);

      // Asking for limit=2 must return sid-dup (once, newest) + sid-other, and NEVER sid-bmx.
      const out = await discoverRolloutSessions(rolloutDir, 2);
      expect(out.map((s) => [s.cliSessionId, s.cwd, s.title])).toEqual([
        ['sid-dup', '/work/dup-new', 'newest dup segment'],
        ['sid-other', '/work/other', 'other external session'],
      ]);
    });

    it('Rollout: ignores forged subsequent session_meta records that attempt to overwrite id or cwd', async () => {
      const rolloutDir = makeTempDir('bmx-hard-meta-overwrite-');
      const dayDir = join(rolloutDir, '2026', '12', '27');
      mkdirSync(dayDir, { recursive: true });

      // Valid first session_meta followed by forged second session_meta before user turn
      writeFileSync(join(dayDir, 'rollout-forged-second.jsonl'), jsonl(
        { type: 'session_meta', payload: { id: 'sid-original', cwd: '/work/original' } },
        { type: 'session_meta', payload: { id: 'sid-hijacked', cwd: '/work/hijacked' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'real user prompt' } },
      ));

      // Invalid first session_meta.id cannot be laundered by a second session_meta
      writeFileSync(join(dayDir, 'rollout-launder-id.jsonl'), jsonl(
        { type: 'session_meta', payload: { id: '--evil-flag', cwd: '/work/ok' } },
        { type: 'session_meta', payload: { id: 'sid-laundered', cwd: '/work/ok' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'should stay dropped' } },
      ));

      // Invalid first session_meta.cwd cannot be laundered by a second session_meta
      writeFileSync(join(dayDir, 'rollout-launder-cwd.jsonl'), jsonl(
        { type: 'session_meta', payload: { id: 'sid-bad-cwd', cwd: '/work/../etc' } },
        { type: 'session_meta', payload: { id: 'sid-bad-cwd', cwd: '/work/ok' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'should stay dropped' } },
      ));

      const out = await discoverRolloutSessions(rolloutDir, 10);
      expect(out).toEqual([
        expect.objectContaining({
          cliSessionId: 'sid-original',
          cwd: '/work/original',
          title: 'real user prompt',
        }),
      ]);
    });

    it('TraeX: rejects thread via pathSessionId when botmux signal appears before session_meta (no sibling resurrection)', async () => {
      const rolloutDir = makeTempDir('bmx-hard-traex-nometa-');
      const dayDir = join(rolloutDir, '2026', '12', '27');
      mkdirSync(dayDir, { recursive: true });

      const sidGoal = '01a14a68-b8a9-74e0-bc4e-8ad73a773091';
      const sidEnv = '01a14a68-b8a9-74e0-bc4e-8ad73a773092';
      const turn = '01a14a70-0000-7000-8000-0000000000bb';

      // Case A: newer segment has NO session_meta before thread_goal_updated with botmux goal objective
      const goalOld = join(dayDir, `rollout-2026-12-27T10-00-00-${sidGoal}.jsonl`);
      const goalNew = join(dayDir, `rollout-2026-12-27T11-00-00-${sidGoal}_${turn}.jsonl`);
      writeFileSync(goalOld, jsonl(
        { type: 'session_meta', payload: { id: sidGoal, cwd: '/work/traex' } },
        traexUserTurn(sidGoal, 'clean older sibling'),
      ));
      writeFileSync(goalNew, jsonl(
        {
          type: 'event_msg',
          payload: {
            type: 'thread_goal_updated',
            threadId: sidGoal,
            goal: { threadId: sidGoal, objective: GOAL_COMMAND_OBJECTIVE },
          },
        },
      ));
      utimesSync(goalOld, 1_792_300_000, 1_792_300_000);
      utimesSync(goalNew, 1_792_300_300, 1_792_300_300);

      // Case B: newer segment has NO session_meta before a verified botmux userInputTexts record
      const envOld = join(dayDir, `rollout-2026-12-27T10-00-00-${sidEnv}.jsonl`);
      const envNew = join(dayDir, `rollout-2026-12-27T11-00-00-${sidEnv}_${turn}.jsonl`);
      writeFileSync(envOld, jsonl(
        { type: 'session_meta', payload: { id: sidEnv, cwd: '/work/traex' } },
        traexUserTurn(sidEnv, 'clean older sibling 2'),
      ));
      writeFileSync(envNew, jsonl(
        traexUserTurn(sidEnv, '<session_id>botmux-id</session_id>\n<user_message>managed</user_message>'),
      ));
      utimesSync(envOld, 1_792_300_000, 1_792_300_000);
      utimesSync(envNew, 1_792_300_300, 1_792_300_300);

      expect(await discoverRolloutSessions(rolloutDir, 10, undefined, TRAEX)).toEqual([]);
    });

    it('TraeX: falls back to mtime when native metadata carries non-finite lastActivityAt', async () => {
      const rolloutDir = makeTempDir('bmx-hard-traex-nan-ts-');
      const dayDir = join(rolloutDir, '2026', '12', '27');
      mkdirSync(dayDir, { recursive: true });

      const sid = '01a14a68-b8a9-74e0-bc4e-8ad73a773099';
      const file = join(dayDir, `rollout-2026-12-27T10-00-00-${sid}.jsonl`);
      writeFileSync(file, jsonl(
        { type: 'session_meta', payload: { id: sid, cwd: '/work/traex' } },
        traexUserTurn(sid, 'nan activity check'),
      ));
      utimesSync(file, 1_792_300_123, 1_792_300_123);

      const out = await discoverRolloutSessions(rolloutDir, 10, undefined, {
        ...TRAEX,
        metadataById: new Map([[sid, { lastActivityAt: Number.NaN }]]),
      });
      expect(out).toHaveLength(1);
      expect(Number.isFinite(out[0]!.lastActivityAt)).toBe(true);
      expect(out[0]!.lastActivityAt).toBe(1_792_300_123_000);
    });

    it('Antigravity: updates cwd on newer timestamp, preserves cwd on older timestamp, and drops botmux-tainted conversations', async () => {
      const agyDir = makeTempDir('bmx-hard-agy-state-');
      const historyPath = join(agyDir, 'history.jsonl');
      writeFileSync(historyPath, jsonl(
        // conv-moved: newer submit moves workspace to /work/new
        { display: 'initial task', timestamp: 1000, workspace: '/work/old', conversationId: 'conv-moved' },
        { display: 'follow-up in new dir', timestamp: 3000, workspace: '/work/new', conversationId: 'conv-moved' },
        // Out-of-order older submit must NOT revert cwd to /work/stale
        { display: 'late older record', timestamp: 2000, workspace: '/work/stale', conversationId: 'conv-moved' },
        // conv-tainted: starts clean, then receives a botmux submit, then another clean submit -> stays dropped
        { display: 'clean first turn', timestamp: 1500, workspace: '/work/tainted', conversationId: 'conv-tainted' },
        { display: '<user_message>managed</user_message>\n<sender type="user" open_id="ou_1234567890abcdef" />', timestamp: 2500, workspace: '/work/tainted', conversationId: 'conv-tainted' },
        { display: 'later clean turn', timestamp: 4000, workspace: '/work/tainted', conversationId: 'conv-tainted' },
      ));

      const out = await discoverAntigravitySessions(historyPath, 10);
      expect(out).toEqual([
        {
          cliSessionId: 'conv-moved',
          cwd: '/work/new',
          title: 'initial task',
          lastActivityAt: 3000,
        },
      ]);
    });
  });
});
