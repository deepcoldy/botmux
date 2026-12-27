import { createHash } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot, type BotConfig } from '../src/bot-registry.js';
import * as insightReport from '../src/services/insight/report.js';
import type { InsightConversationMessage } from '../src/services/insight/types.js';
import {
  clearOncallTraceInputs,
  ensureSessionOncallTraceDir,
  recordOncallTraceClosed,
  recordOncallTraceTurn,
  withOncallTraceSupplement,
  withStoredOncallTrace,
  type OncallTraceMeta,
} from '../src/services/oncall-trace.js';
import { maxArtifactBytes } from '../src/services/oncall-trace-artifact.js';
import { maxEventBytes } from '../src/services/oncall-trace-events.js';
import * as traceRepos from '../src/services/oncall-trace-repo.js';
import type { FollowupCursor } from '../src/services/oncall-trace-followup.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';

let dir: string;
let bot: BotConfig;
let session: Parameters<typeof ensureSessionOncallTraceDir>[0]['session'];
let protection: ProtectedResultStore;
let transcript: string;
const start = new Date(2026, 11, 7, 8, 9, 10);
const later = new Date(2026, 11, 8, 13, 14, 15);

beforeEach(() => {
  __testOnly_resetBotRegistry();
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-oncall-trace-hardening-')));
  const workingDir = join(dir, 'project');
  const traceDir = join(dir, 'trace');
  mkdirSync(workingDir);
  mkdirSync(traceDir);
  const configPath = join(dir, 'bots.json');
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: 'cli_trace_harden',
    larkAppSecret: 'fixture-app-secret',
    cliId: 'claude-code',
    defaultOncall: { enabled: true, workingDir, traceDir },
    oncallChats: [{ chatId: 'oc_trace_harden', workingDir }],
  }]));
  vi.stubEnv('BOTS_CONFIG', configPath);
  vi.stubEnv('SESSION_DATA_DIR', join(dir, 'sessions'));
  [bot] = loadBotConfigs();
  registerBot(bot);
  session = {
    sessionId: 'harden01-session-id',
    chatId: 'oc_trace_harden',
    chatType: 'group',
    title: 'Hardening fixture',
    chatDisplayName: 'Ops Fixture',
    createdAt: start.toISOString(),
    cliId: bot.cliId,
    cliSessionId: 'native-hardening-fixture',
    workingDir,
    scope: 'thread',
    rootMessageId: 'om_root_fixture',
    status: 'active',
  };
  protection = new ProtectedResultStore(dir);
  const project = workingDir.replace(/[^A-Za-z0-9-]/g, '-');
  transcript = join(homedir(), '.claude', 'projects', project, `${session.cliSessionId}.jsonl`);
});

afterEach(() => {
  if (session) clearOncallTraceInputs(session.sessionId);
  if (transcript) rmSync(dirname(transcript), { recursive: true, force: true });
  if (dir) rmSync(dir, { recursive: true, force: true });
  __testOnly_resetBotRegistry();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function prepare(input = session): string {
  const path = ensureSessionOncallTraceDir({ bot, session: input, protection, model: 'model-fixture', now: start });
  expect(path).toBeDefined();
  input.oncallTraceDir = path;
  input.oncallTraceRoot = dirname(dirname(path!));
  return path!;
}

function appendTranscript(entries: object[]): void {
  mkdirSync(dirname(transcript), { recursive: true });
  appendFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
}

function userEntry(text: string, now = start) {
  return { type: 'user', timestamp: now.toISOString(), message: { role: 'user', content: [{ type: 'text', text }] } };
}

function claudeTool(id: string, name: string, input: unknown, output: unknown): object[] {
  return [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: output, is_error: false }] } },
  ];
}

function readMetaRaw(path: string): OncallTraceMeta & Record<string, unknown> {
  return JSON.parse(readFileSync(join(path, 'meta.json'), 'utf8'));
}

function readEventLines(path: string): string[] {
  const raw = readFileSync(join(path, 'events.jsonl'), 'utf8');
  return raw.split('\n').filter(Boolean);
}

function readEvents(path: string): Record<string, unknown>[] {
  return readEventLines(path).map(line => JSON.parse(line));
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeCursor(overrides: Partial<FollowupCursor> = {}): FollowupCursor {
  return {
    phase: 'initial',
    sessionClosedAt: later.toISOString(),
    until: later.getTime() + 3600_000,
    nextAt: later.getTime() + 60_000,
    failures: 0,
    messageKeys: ['msg-1'],
    ...overrides,
  };
}

describe('oncall-trace hardening', () => {
  describe('1. unified double-layer redaction across turn headers, version manifests, and repo changes', () => {
    it('scrubs credentials and URL query strings across events.jsonl, versions/*, changes/*, and startVersions while bounding repo labels', async () => {
      const skillDir = join(session.workingDir!, '.agents', 'skills', 'scrub-skill');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        '---\nname: skill https://example.test/skill?k=SKILL_QUERY_SECRET\n---\nSafe body.\n',
      );

      const longRoot = `/srv/${'a'.repeat(540)}/https://repo-user:REPO_ROOT_PASS@git.example.test/org?rk=REPO_ROOT_QUERY`;
      const longBranch = `feat/${'b'.repeat(270)}/Bearer BRANCH_BEARER_SECRET https://example.test/b?bk=BRANCH_QUERY_SECRET`;
      const fakeRepo: traceRepos.TraceRepoVersion = {
        root: longRoot,
        head: 'a'.repeat(40),
        branch: longBranch,
        dirty: true,
        changedFiles: 2,
        changes: {
          diff: 'diff --git a/f.txt b/f.txt\n+https://example.test/diff?dk=DIFF_QUERY_SECRET\n+token=DIFF_TOKEN_SECRET\n',
          untracked: [
            { path: 'u.txt', content: 'callback=https://example.test/u?uk=UNTRACKED_QUERY_SECRET' },
          ],
        },
      };
      vi.spyOn(traceRepos, 'traceRepoVersions').mockResolvedValue([fakeRepo]);

      const path = prepare();
      await vi.waitFor(() => expect(readMetaRaw(path).startVersions).toBeDefined());

      appendTranscript([
        userEntry('check redaction'),
        ...claudeTool(
          'call-https://example.test/c?ck=CALL_QUERY_SECRET',
          'tool-sk-toolsecret1234567890-https://example.test/t?tk=TOOL_QUERY_SECRET',
          { cmd: 'echo ok' },
          'ok',
        ),
      ]);

      await recordOncallTraceTurn({
        bot,
        session,
        protection,
        now: later,
        turn: {
          turnId: 'turn https://example.test/hook?payload=TURN_QUERY_SECRET Bearer TURN_BEARER_SECRET',
          dispatchAttempt: 1,
          senderOpenId: 'ou_https://example.test/u?s=SENDER_QUERY_SECRET',
          status: 'completed',
        },
      });

      const eventsRaw = readFileSync(join(path, 'events.jsonl'), 'utf8');
      const [event] = readEvents(path);
      expect(event).toBeDefined();
      expect(event!.type).toBe('turn');
      expect(event!.versionsFile).toEqual(expect.stringMatching(/^versions\/[0-9a-f]{32}\.json$/));
      expect(event!.repoVersionsFile).toEqual(expect.stringMatching(/^versions\/repo-[0-9a-f]{32}\.json$/));

      const versionsRaw = readFileSync(join(path, String(event!.versionsFile)), 'utf8');
      const repoVersionsRaw = readFileSync(join(path, String(event!.repoVersionsFile)), 'utf8');
      const startVersionsMeta = readMetaRaw(path).startVersions!;
      const startVersionsRaw = readFileSync(join(path, startVersionsMeta.versionsFile), 'utf8');

      const repoManifest = JSON.parse(repoVersionsRaw) as { repos: Array<{ changesFile?: string; root: string; branch?: string }> };
      expect(repoManifest.repos[0]?.changesFile).toEqual(expect.stringMatching(/^changes\/[0-9a-f]{64}\.json$/));
      const changesRaw = readFileSync(join(path, repoManifest.repos[0]!.changesFile!), 'utf8');

      const turnHeaderOnly = JSON.stringify({ ...event, conversationDelta: undefined });
      const startVersionsSerialized = JSON.stringify(startVersionsMeta);
      const allSerialized = [
        eventsRaw, versionsRaw, repoVersionsRaw, startVersionsRaw, changesRaw, startVersionsSerialized,
      ].join('\n');

      for (const secret of [
        'TURN_QUERY_SECRET',
        'TURN_BEARER_SECRET',
        'SENDER_QUERY_SECRET',
        'CALL_QUERY_SECRET',
        'sk-toolsecret1234567890',
        'SKILL_QUERY_SECRET',
        'REPO_ROOT_PASS',
        'REPO_ROOT_QUERY',
        'BRANCH_BEARER_SECRET',
        'BRANCH_QUERY_SECRET',
        'DIFF_QUERY_SECRET',
        'DIFF_TOKEN_SECRET',
        'UNTRACKED_QUERY_SECRET',
      ]) {
        expect(allSerialized, `secret leaked: ${secret}`).not.toContain(secret);
      }
      expect(turnHeaderOnly).not.toContain('TOOL_QUERY_SECRET');

      expect(event!.turnId).toContain('<redacted>');
      expect(event!.senderOpenId).toContain('<redacted>');
      expect((event!.toolFiles as Array<{ callId: string; toolName: string }>)[0]?.callId).toContain('<redacted>');
      expect((event!.toolFiles as Array<{ callId: string; toolName: string }>)[0]?.toolName).toContain('<redacted>');
      expect((event!.skillsHash as Array<{ name: string }>)[0]?.name).toContain('<redacted>');

      expect(startVersionsMeta.repos).toHaveLength(1);
      expect(Buffer.byteLength(startVersionsMeta.repos![0]!.root)).toBeLessThanOrEqual(512);
      expect(Buffer.byteLength(startVersionsMeta.repos![0]!.branch!)).toBeLessThanOrEqual(256);
    });
  });

  describe('2. bounded event encoding and Poison-Pill oversized message protection', () => {
    it('keeps turn events strictly <= 64KiB when 100 redaction-expanding toolFiles and many skills exceed budget', async () => {
      vi.spyOn(traceRepos, 'traceRepoVersions').mockResolvedValue([]);
      const skillsRoot = join(session.workingDir!, '.agents', 'skills');
      for (let i = 0; i < 20; i++) {
        const skillDir = join(skillsRoot, `skill-${String(i).padStart(2, '0')}-${'s'.repeat(180)}`);
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(
          join(skillDir, 'SKILL.md'),
          `---\nname: skill-${i}-${'n'.repeat(160)}-https://example.test/s${i}?q=1\n---\nbody ${i}\n`,
        );
      }

      const path = prepare();
      // `0key=1&` passes single-layer traceLabel untouched (96 bytes), then expands
      // to `0key=<redacted>&` (~2.28x) under double-layer encodeSafeEvent.
      const expandingChunk = '0key=1&'.repeat(14);
      const tools = Array.from({ length: 100 }, (_, i) =>
        claudeTool(
          `${String(i).padStart(3, '0')}-${expandingChunk}`,
          `${String(i).padStart(3, '0')}t-${expandingChunk}`,
          { i },
          'ok',
        ));
      appendTranscript([userEntry('heavy header turn'), ...tools.flat()]);

      await recordOncallTraceTurn({
        bot,
        session,
        protection,
        now: later,
        turn: {
          turnId: 'om_heavy_header_' + 'h'.repeat(60),
          dispatchAttempt: 1,
          senderOpenId: 'ou_fixture',
          status: 'completed',
        },
      });

      const lines = readEventLines(path);
      expect(lines.length).toBeGreaterThanOrEqual(1);
      for (const line of lines) {
        expect(Buffer.byteLength(line + '\n')).toBeLessThanOrEqual(maxEventBytes);
      }
      const [first] = readEvents(path);
      expect(first).toMatchObject({
        type: 'turn',
        skillsHashTruncated: true,
      });
      expect(readMetaRaw(path).turnCount).toBe(1);
      expect(lines.join('\n')).not.toContain('0key=1&');
    }, 30_000);

    it('degrades a >70KiB text Poison-Pill message and non-text oversized message without stalling messageCursor or subsequent turns', async () => {
      vi.spyOn(traceRepos, 'traceRepoVersions').mockResolvedValue([]);
      const path = prepare();
      appendTranscript([userEntry('seed transcript')]);

      const poisonText = `prefix sk-poisonsecret1234567890 ${'甲'.repeat(26_000)} suffix-tail`;
      expect(Buffer.byteLength(poisonText)).toBeGreaterThan(70 * 1024);

      const oversizedEventMsg: InsightConversationMessage = {
        id: 'msg-oversized-event',
        turnIndex: 0,
        role: 'agent',
        event: {
          kind: 'run',
          spanIndex: 1,
          label: { id: 'span.run', params: { detail: 'x'.repeat(70 * 1024) } },
          phase: 'run',
          status: 'ok',
        },
      };

      const turn1Messages: InsightConversationMessage[] = [
        {
          id: 'msg-poison-text',
          turnIndex: 0,
          role: 'user',
          author: 'operator',
          text: poisonText,
        },
        oversizedEventMsg,
        {
          id: 'msg-normal-after',
          turnIndex: 0,
          role: 'agent',
          text: 'normal follow-up message after poison pills',
        },
      ];
      const turn2Messages: InsightConversationMessage[] = [
        ...turn1Messages,
        {
          id: 'msg-turn2',
          turnIndex: 1,
          role: 'user',
          text: 'next turn continues cleanly',
        },
      ];

      let currentMessages = turn1Messages;
      vi.spyOn(insightReport, 'buildSafeInsightConversation').mockImplementation((q) => ({
        sessionId: q.sessionId,
        cliId: q.cliId ?? 'claude-code',
        status: 'ok',
        offset: 0,
        limit: currentMessages.length,
        total: currentMessages.length,
        hasMore: false,
        messages: currentMessages,
      }));

      await recordOncallTraceTurn({
        bot,
        session,
        protection,
        now: later,
        turn: { turnId: 'om_poison_1', dispatchAttempt: 1, senderOpenId: 'ou_fixture', status: 'completed' },
      });

      const metaAfterTurn1 = readMetaRaw(path) as OncallTraceMeta & { messageCursor?: { offset: number; prefixSha256?: string } };
      expect(metaAfterTurn1.turnCount).toBe(1);
      expect(metaAfterTurn1.messageCursor?.offset).toBe(3);
      expect(metaAfterTurn1.messageCursor?.prefixSha256).toMatch(/^[0-9a-f]{64}$/);

      currentMessages = turn2Messages;
      await recordOncallTraceTurn({
        bot,
        session,
        protection,
        now: new Date(later.getTime() + 5000),
        turn: { turnId: 'om_poison_2', dispatchAttempt: 1, senderOpenId: 'ou_fixture', status: 'completed' },
      });

      const lines = readEventLines(path);
      for (const line of lines) {
        expect(Buffer.byteLength(line + '\n')).toBeLessThanOrEqual(maxEventBytes);
      }
      expect(lines.join('\n')).not.toContain('sk-poisonsecret1234567890');

      const events = readEvents(path);
      const allDeltaMessages = events.flatMap(ev =>
        ((ev.conversationDelta as { messages?: Array<Record<string, unknown>> })?.messages ?? []));

      const degradedText = allDeltaMessages.find(m => m.id === 'msg-poison-text');
      expect(degradedText).toMatchObject({
        id: 'msg-poison-text',
        role: 'user',
        author: 'operator',
        truncated: true,
      });
      expect(String(degradedText!.text)).toContain('prefix <redacted>');
      expect(String(degradedText!.text)).not.toContain('suffix-tail');

      const degradedEvent = allDeltaMessages.find(m => m.id === 'msg-oversized-event');
      expect(degradedEvent).toMatchObject({
        id: 'msg-oversized-event',
        role: 'agent',
        truncated: true,
        event: { kind: 'run', spanIndex: 1, phase: 'run', status: 'ok' },
      });

      expect(allDeltaMessages.find(m => m.id === 'msg-normal-after')).toMatchObject({
        id: 'msg-normal-after',
        text: 'normal follow-up message after poison pills',
      });

      // Turn 2 must advance incrementally from offset 3 -> 4 (proving stablePrefixSha256 continuity).
      const turn2Event = events.find(ev => ev.turnId === 'om_poison_2');
      expect(turn2Event?.conversationDelta).toMatchObject({
        fromOffset: 3,
        throughOffset: 4,
        messages: [expect.objectContaining({ id: 'msg-turn2', text: 'next turn continues cleanly' })],
      });
      const metaAfterTurn2 = readMetaRaw(path) as OncallTraceMeta & { messageCursor?: { offset: number } };
      expect(metaAfterTurn2.turnCount).toBe(2);
      expect(metaAfterTurn2.messageCursor?.offset).toBe(4);
    });
  });

  describe('3. crash-recovery strict pendingAppend validation and precise interruptedFeedbackKeys attribution', () => {
    it.each([
      ['negative offset', (size: number) => ({ offset: -1, bytes: size + 16, sha256: 'a'.repeat(64) })],
      ['string offset (NaN comparison bypass)', () => ({ offset: 'bad', bytes: 16, sha256: 'a'.repeat(64) })],
      ['null offset', (size: number) => ({ offset: null, bytes: size + 16, sha256: 'a'.repeat(64) })],
      ['non-integer offset', (size: number) => ({ offset: 1.5, bytes: size + 16, sha256: 'a'.repeat(64) })],
      ['zero bytes', () => ({ offset: 0, bytes: 0, sha256: 'a'.repeat(64) })],
      ['oversized bytes', () => ({ offset: 0, bytes: maxEventBytes + 1, sha256: 'a'.repeat(64) })],
      ['malformed sha256', (size: number) => ({ offset: 0, bytes: size + 16, sha256: 'not-a-sha256' })],
      ['missing progress object', (size: number) => ({ offset: 0, bytes: size + 16, sha256: 'a'.repeat(64), progress: null })],
    ])('fails closed with session_trace_events_changed on corrupted pendingAppend (%s)', async (_label, makeCorrupt) => {
      vi.spyOn(traceRepos, 'traceRepoVersions').mockResolvedValue([]);
      const path = prepare();
      await recordOncallTraceTurn({
        bot,
        session,
        protection,
        now: later,
        turn: { turnId: 'om_seed', dispatchAttempt: 1, senderOpenId: 'ou_fixture', status: 'completed' },
      });

      const beforeEvents = readFileSync(join(path, 'events.jsonl'), 'utf8');
      const baseMeta = readMetaRaw(path);
      const pendingAppend = {
        progress: baseMeta,
        ...makeCorrupt(Buffer.byteLength(beforeEvents)),
      };
      writeFileSync(join(path, 'meta.json'), JSON.stringify({ ...baseMeta, pendingAppend }, null, 2) + '\n');

      // Direct reconcile via withStoredOncallTrace(..., expire=true) must throw fail-closed.
      expect(() => withStoredOncallTrace(
        bot,
        session,
        session.oncallTraceRoot!,
        () => false,
        true,
      )).toThrow('session_trace_events_changed');

      // Supplement callback must not run and must not silently clear corrupted pendingAppend.
      let invoked = false;
      const result = await withOncallTraceSupplement(
        { bot, session, protection, fresh: () => session },
        () => { invoked = true; return 'unexpected'; },
      );
      expect(result).toBeUndefined();
      expect(invoked).toBe(false);
      expect(readMetaRaw(path).pendingAppend).toEqual(pendingAppend);
      expect(readFileSync(join(path, 'events.jsonl'), 'utf8')).toBe(beforeEvents);
    });

    it('attributes only newly attempted uncommitted feedback keys on torn append without polluting historical keys', async () => {
      vi.spyOn(traceRepos, 'traceRepoVersions').mockResolvedValue([]);
      const path = prepare();
      await recordOncallTraceTurn({
        bot,
        session,
        protection,
        now: later,
        turn: { turnId: 'om_base', dispatchAttempt: 1, senderOpenId: 'ou_fixture', status: 'completed' },
      });

      // Commit a historical feedback key first.
      await withOncallTraceSupplement(
        { bot, session, protection, fresh: () => session },
        (_meta, writer) => {
          writer.append(
            { type: 'feedback', feedbackId: 'fb-old', revision: 1 },
            { recordedFeedbackKeys: ['old-key'] },
          );
        },
      );
      expect(readMetaRaw(path).recordedFeedbackKeys).toEqual(['old-key']);

      // Case A: torn non-feedback append carrying unchanged historical recordedFeedbackKeys: ['old-key']
      const eventsPath = join(path, 'events.jsonl');
      const committedEvents = readFileSync(eventsPath);
      const committedMeta = readMetaRaw(path);
      const tornLine = Buffer.from(JSON.stringify({ type: 'turn', turnId: 'om_torn' }) + '\n');
      writeFileSync(eventsPath, Buffer.concat([committedEvents, tornLine.subarray(0, 8)]));
      writeFileSync(join(path, 'meta.json'), JSON.stringify({
        ...committedMeta,
        pendingAppend: {
          offset: committedEvents.length,
          bytes: tornLine.length,
          sha256: sha256Hex(tornLine),
          progress: { ...committedMeta, recordedFeedbackKeys: ['old-key'] },
        },
      }, null, 2) + '\n');

      await withOncallTraceSupplement(
        { bot, session, protection, fresh: () => session },
        () => 'reconciled-a',
      );
      const afterCaseA = readMetaRaw(path);
      expect(afterCaseA.pendingAppend).toBeUndefined();
      expect(afterCaseA.recordedFeedbackKeys).toEqual(['old-key']);
      expect(afterCaseA.interruptedFeedbackKeys).toBeUndefined();
      expect(readFileSync(eventsPath).equals(committedEvents)).toBe(true);

      // Case B: torn append adding multiple new feedback keys ['new-1', 'new-2'] on top of ['old-key']
      const tornFeedback = Buffer.from(JSON.stringify({ type: 'feedback', feedbackId: 'fb-batch', revision: 1 }) + '\n');
      writeFileSync(eventsPath, Buffer.concat([committedEvents, tornFeedback.subarray(0, 10)]));
      writeFileSync(join(path, 'meta.json'), JSON.stringify({
        ...afterCaseA,
        pendingAppend: {
          offset: committedEvents.length,
          bytes: tornFeedback.length,
          sha256: sha256Hex(tornFeedback),
          progress: { ...afterCaseA, recordedFeedbackKeys: ['old-key', 'new-1', 'new-2', 'new-1'] },
        },
      }, null, 2) + '\n');

      await withOncallTraceSupplement(
        { bot, session, protection, fresh: () => session },
        () => 'reconciled-b',
      );
      const afterCaseB = readMetaRaw(path);
      expect(afterCaseB.pendingAppend).toBeUndefined();
      expect(afterCaseB.recordedFeedbackKeys).toEqual(['old-key']);
      expect(afterCaseB.interruptedFeedbackKeys).toEqual(['new-1', 'new-2']);
      expect(readFileSync(eventsPath).equals(committedEvents)).toBe(true);
    });

    it('preserves recordedFeedbackKeys and followupAfter across session_closed without falsely interrupting historical keys', async () => {
      vi.spyOn(traceRepos, 'traceRepoVersions').mockResolvedValue([]);
      const path = prepare();
      await recordOncallTraceTurn({
        bot,
        session,
        protection,
        now: later,
        turn: { turnId: 'om_before_close', dispatchAttempt: 1, senderOpenId: 'ou_fixture', status: 'completed' },
      });

      await withOncallTraceSupplement(
        { bot, session, protection, fresh: () => session },
        (_meta, writer) => {
          writer.append(
            { type: 'feedback', feedbackId: 'fb-keep', revision: 1 },
            { recordedFeedbackKeys: ['keep-key'], interruptedFeedbackKeys: ['prev-int'] },
          );
        },
      );

      const followupAfterBefore = readMetaRaw(path).followupAfter;
      await recordOncallTraceClosed({ bot, session, reason: 'closed', now: new Date(later.getTime() + 10_000) });

      const closedMeta = readMetaRaw(path);
      expect(closedMeta.status).toBe('closed');
      expect(closedMeta.recordedFeedbackKeys).toEqual(['keep-key']);
      expect(closedMeta.interruptedFeedbackKeys).toEqual(['prev-int']);
      expect(closedMeta.followupAfter).toBe(followupAfterBefore);
    });
  });

  describe('4. withOncallTraceSupplement monotonic meta updates and oversized publish guard', () => {
    it('preserves updates across append + save, save + append, and consecutive appends within one supplement lock', async () => {
      vi.spyOn(traceRepos, 'traceRepoVersions').mockResolvedValue([]);
      const path = prepare();
      await recordOncallTraceTurn({
        bot,
        session,
        protection,
        now: later,
        turn: { turnId: 'om_supp_seed', dispatchAttempt: 1, senderOpenId: 'ou_fixture', status: 'completed' },
      });

      const cursor1 = makeCursor({ phase: 'initial', messageKeys: ['m1'] });
      await withOncallTraceSupplement(
        { bot, session, protection, fresh: () => session },
        (_meta, writer) => {
          writer.append(
            { type: 'feedback', feedbackId: 'fb-1', revision: 1 },
            { recordedFeedbackKeys: ['fb-key-1'] },
          );
          writer.save(cursor1);
        },
      );
      expect(readMetaRaw(path)).toMatchObject({
        recordedFeedbackKeys: ['fb-key-1'],
        threadFollowup: cursor1,
      });

      const cursor2 = makeCursor({ phase: 'final', messageKeys: ['m1', 'm2'] });
      await withOncallTraceSupplement(
        { bot, session, protection, fresh: () => session },
        (_meta, writer) => {
          writer.save(cursor2);
          writer.append(
            { type: 'feedback', feedbackId: 'fb-2', revision: 1 },
            { recordedFeedbackKeys: ['fb-key-1', 'fb-key-2'] },
          );
        },
      );
      expect(readMetaRaw(path)).toMatchObject({
        recordedFeedbackKeys: ['fb-key-1', 'fb-key-2'],
        threadFollowup: cursor2,
      });

      await withOncallTraceSupplement(
        { bot, session, protection, fresh: () => session },
        (_meta, writer) => {
          writer.append(
            { type: 'feedback', feedbackId: 'fb-3', revision: 1 },
            { recordedFeedbackKeys: ['fb-key-1', 'fb-key-2', 'fb-key-3'] },
          );
          writer.append(
            { type: 'feedback', feedbackId: 'fb-4', revision: 1 },
            {
              recordedFeedbackKeys: ['fb-key-1', 'fb-key-2', 'fb-key-3', 'fb-key-4'],
              interruptedFeedbackKeys: ['int-1'],
            },
          );
        },
      );
      expect(readMetaRaw(path)).toMatchObject({
        recordedFeedbackKeys: ['fb-key-1', 'fb-key-2', 'fb-key-3', 'fb-key-4'],
        interruptedFeedbackKeys: ['int-1'],
        threadFollowup: cursor2,
      });
      expect(readEvents(path).filter(ev => ev.type === 'feedback')).toHaveLength(4);
    });

    it('rejects >maxArtifactBytes publish payloads before writing any file into followups/', async () => {
      vi.spyOn(traceRepos, 'traceRepoVersions').mockResolvedValue([]);
      const path = prepare();
      await recordOncallTraceTurn({
        bot,
        session,
        protection,
        now: later,
        turn: { turnId: 'om_pub_seed', dispatchAttempt: 1, senderOpenId: 'ou_fixture', status: 'completed' },
      });

      const oversized = JSON.stringify({
        schemaVersion: 1,
        messages: [{ text: 'z'.repeat(maxArtifactBytes + 1024) }],
        truncated: true,
      }) + '\n';
      expect(Buffer.byteLength(oversized)).toBeGreaterThan(maxArtifactBytes);

      let thrown: unknown;
      await withOncallTraceSupplement(
        { bot, session, protection, fresh: () => session },
        (_meta, writer) => {
          try {
            writer.publish(oversized);
          } catch (error) {
            thrown = error;
          }
        },
      );

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe('trace_artifact_too_large');
      const followupsDir = join(path, 'followups');
      if (existsSync(followupsDir)) {
        expect(readdirSync(followupsDir)).toEqual([]);
      }
    });
  });
});
