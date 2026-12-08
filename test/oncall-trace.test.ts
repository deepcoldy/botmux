import { createHash } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, parse, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildBotmuxEnvAssignments } from '../src/adapters/backend/tmux-backend.js';
import { botHomePath } from '../src/adapters/cli/read-isolation.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot, type BotConfig } from '../src/bot-registry.js';
import {
  ensureSessionOncallTraceDir, isOncallTraceEligible, recordOncallTraceClosed, recordOncallTraceTurn,
  suggestOncallTraceDir, validateOncallTraceDir, type OncallTraceMeta,
} from '../src/services/oncall-trace.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import { applyOncallTraceDirEnv, scrubSessionTurnMarkerEnv } from '../src/utils/child-env.js';
import { acquireFileLockSync } from '../src/utils/file-lock.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { once } from 'node:events';

let dir: string;
let bot: BotConfig;
let session: Parameters<typeof ensureSessionOncallTraceDir>[0]['session'];
let protection: ProtectedResultStore;
let transcript: string;
const start = new Date(2026, 11, 7, 8, 9, 10);
const later = new Date(2026, 11, 8, 13, 14, 15);

beforeEach(() => {
  __testOnly_resetBotRegistry();
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-oncall-trace-')));
  const workingDir = join(dir, 'project');
  const traceDir = join(dir, 'trace');
  mkdirSync(workingDir);
  mkdirSync(traceDir);
  const configPath = join(dir, 'bots.json');
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: 'cli_oncall_trace',
    larkAppSecret: 'test-secret',
    cliId: 'claude-code',
    defaultOncall: { enabled: true, workingDir, traceDir },
    oncallChats: [{ chatId: 'oc_traced', workingDir }],
  }]));
  vi.stubEnv('BOTS_CONFIG', configPath);
  vi.stubEnv('SESSION_DATA_DIR', join(dir, 'sessions'));
  [bot] = loadBotConfigs();
  registerBot(bot);
  session = {
    sessionId: 'abcdefgh-rest-of-id', chatId: 'oc_traced', chatType: 'group', title: 'First message',
    chatDisplayName: '业务 // Ops', createdAt: start.toISOString(), cliId: bot.cliId, cliSessionId: 'native-trace-fixture',
    workingDir, scope: 'thread', rootMessageId: 'om_first', status: 'active',
  };
  protection = new ProtectedResultStore(dir);
  const project = workingDir.replace(/[^A-Za-z0-9-]/g, '-');
  transcript = join(homedir(), '.claude', 'projects', project, `${session.cliSessionId}.jsonl`);
});

afterEach(() => {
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

function user(text: string, now = start) {
  return { type: 'user', timestamp: now.toISOString(), message: { role: 'user', content: [{ type: 'text', text }] } };
}

function readMeta(path: string): OncallTraceMeta {
  return JSON.parse(readFileSync(join(path, 'meta.json'), 'utf8'));
}

function readEvents(path: string): Record<string, unknown>[] {
  return readFileSync(join(path, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function record(turnId: string, dispatchAttempt = 1, input = session) {
  return recordOncallTraceTurn({
    bot, session: input, protection, now: later,
    turn: { turnId, dispatchAttempt, senderOpenId: 'ou_sender', status: 'completed' },
  });
}

describe('Oncall trace selection and path validation', () => {
  it.each([
    ['/data00/home/user/vca-knowledge', '/data00/home/user/vca-knowledge-oncall-trace'],
    ['/data00/home/user/vca-knowledge/', '/data00/home/user/vca-knowledge-oncall-trace'],
    ['~/vca-knowledge', '~/vca-knowledge-oncall-trace'],
    ['/repos/my:project?', '/repos/myproject-oncall-trace'],
    ['/', '~/botmux-oncall-trace'],
    ['~/', '~/botmux-oncall-trace'],
    ['', '~/botmux-oncall-trace'],
  ])('suggests a sibling for %s', (workingDir, expected) => {
    expect(suggestOncallTraceDir(workingDir)).toBe(expected);
  });

  it('canonicalizes an existing directory and only creates a missing path when requested', () => {
    const root = bot.defaultOncall!.traceDir!;
    const alias = join(dir, 'alias');
    symlinkSync(root, alias);
    expect(validateOncallTraceDir(alias + '/')).toEqual({ ok: true, resolvedPath: root });
    const missing = join(alias, 'parent', 'new');
    expect(validateOncallTraceDir(missing, { createIfMissing: false })).toEqual({ ok: false, error: 'traceDir_not_found' });
    expect(existsSync(missing)).toBe(false);
    expect(validateOncallTraceDir(missing, { createIfMissing: true })).toEqual({
      ok: true, resolvedPath: join(root, 'parent', 'new'),
    });
    expect(statSync(missing).mode & 0o777).toBe(0o700);
    expect(statSync(dirname(missing)).mode & 0o777).toBe(0o700);
    expect(validateOncallTraceDir('~/')).toEqual({ ok: true, resolvedPath: realpathSync(homedir()) });
  });

  it('rejects unsafe paths, including symlinks into .git and dangling ancestors', () => {
    const git = join(dir, '.git');
    const file = join(dir, 'file');
    const link = join(dir, 'linked-file');
    const gitLink = join(dir, 'linked-git');
    const dangling = join(dir, 'dangling');
    mkdirSync(git);
    writeFileSync(file, '');
    symlinkSync(file, link);
    symlinkSync(git, gitLink);
    symlinkSync(join(dir, 'gone'), dangling);
    symlinkSync('/', join(dir, 'linked-root'));
    const rootEscape = join(dir, ...dir.split(sep).filter(Boolean).map(() => '..'));
    expect(rootEscape).toBe(parse(dir).root);
    for (const path of [
      'relative', '/', rootEscape, dir + '/bad\0path', git, join(git, 'logs'), file,
      link, join(link, 'new'), gitLink, join(gitLink, 'new'), dangling, join(dangling, 'new'),
      join(dir, 'linked-root'),
    ]) {
      expect(validateOncallTraceDir(path, { createIfMissing: true }).ok, path).toBe(false);
    }
  });

  it('enables only currently bound groups of an enabled and configured bot', () => {
    expect(isOncallTraceEligible(bot, session)).toBe(true);
    expect(isOncallTraceEligible(bot, { ...session, chatType: 'p2p' })).toBe(false);
    expect(isOncallTraceEligible(bot, { ...session, chatId: 'oc_other' })).toBe(false);
    expect(isOncallTraceEligible({ ...bot, larkAppId: 'cli_other' }, session)).toBe(false);
    const defaultOncall = bot.defaultOncall!;
    expect(isOncallTraceEligible({ ...bot, defaultOncall: { ...defaultOncall, enabled: false } }, session)).toBe(false);
    expect(isOncallTraceEligible({ ...bot, defaultOncall: { ...defaultOncall, traceDir: ' ' } }, session)).toBe(false);
    expect(ensureSessionOncallTraceDir({ bot, session: { ...session, chatType: 'p2p' }, protection })).toBeUndefined();
  });
});

describe('Oncall session trace files', () => {
  it('creates private files, snapshots scoped skills, and reuses the persisted directory on a later date', async () => {
    const projectSkill = join(session.workingDir!, '.agents', 'skills', 'project');
    const boundSkill = join(dir, 'linked-skills', 'bound');
    const explicitSkill = join(homedir(), '.agents', 'skills', basename(dir) + '-explicit');
    const unusedSkill = join(homedir(), '.agents', 'skills', basename(dir) + '-unused');
    const text = '---\nname: example\n---\nSkill fixture.\n';
    try {
      for (const [folder, name] of [[projectSkill, 'project'], [boundSkill, 'bound'], [explicitSkill, 'explicit'], [unusedSkill, 'unused']]) {
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, 'SKILL.md'), text.replace('example', name));
      }
      bot.oncallSelfImprovement = {
        enabled: true, time: '18:00', timezone: 'UTC', analyzer: { kind: 'isolated-cli' }, teamRole: false,
        skillPaths: [join(projectSkill, 'SKILL.md'), join(boundSkill, 'SKILL.md'), join(dir, 'missing', 'SKILL.md')],
      };
      bot.skills = { include: ['skill:explicit'] };

      const path = prepare();
      expect(path).toBe(join(bot.defaultOncall!.traceDir!, '2026-12-07', '080910-业务-Ops-abcdefgh'));
      expect(statSync(path).mode & 0o777).toBe(0o700);
      expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
      expect(statSync(join(path, 'meta.json')).mode & 0o777).toBe(0o600);
      const hash = (name: string) => createHash('sha256').update(text.replace('example', name)).digest('hex');
      expect(readMeta(path)).toMatchObject({
        schemaVersion: 1, sessionId: session.sessionId, chatId: session.chatId, larkAppId: bot.larkAppId,
        chatName: session.chatDisplayName, rootMessageId: 'om_first', scope: 'thread', workingDir: session.workingDir,
        cliId: 'claude-code', model: 'model-fixture', status: 'active', createdAt: start.toISOString(),
        updatedAt: start.toISOString(), closedAt: null, turnCount: 0, recordedTurnIds: [],
        loadedSkills: expect.arrayContaining([
          { name: 'project', path: join(projectSkill, 'SKILL.md'), sha256: hash('project') },
          { name: 'bound', path: join(boundSkill, 'SKILL.md'), sha256: hash('bound') },
          { name: 'explicit', path: realpathSync(join(explicitSkill, 'SKILL.md')), sha256: hash('explicit') },
        ]),
      });
      expect(readMeta(path).loadedSkills).toHaveLength(3);
      const restored = { ...session, chatDisplayName: 'Renamed chat' };
      writeFileSync(join(projectSkill, 'SKILL.md'), text.replace('example', 'updated'));
      expect(ensureSessionOncallTraceDir({ bot, session: restored, protection, now: later })).toBe(path);
      expect(readMeta(path).loadedSkills).toContainEqual({
        name: 'updated', path: join(projectSkill, 'SKILL.md'), sha256: hash('updated'),
      });
    } finally {
      rmSync(explicitSkill, { recursive: true, force: true });
      rmSync(unusedSkill, { recursive: true, force: true });
    }
  });

  it('writes only new structured messages, scrubs secrets, and deduplicates with the dispatch attempt', async () => {
    const path = prepare();
    appendTranscript([
      user('first request token=sk-1234567890abcdef'),
      {
        type: 'assistant', timestamp: start.toISOString(), message: { role: 'assistant', content: [
          { type: 'tool_use', id: 'tool1', name: 'Bash', input: { command: 'echo --password synthetic-do-not-log' } },
        ] },
      },
      {
        type: 'user', timestamp: start.toISOString(), message: { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'tool1', content: 'done' },
        ] },
      },
    ]);
    await record('om_first');
    await record('om_first', 1, { ...session });
    appendTranscript([user('follow-up request', later)]);
    await record('om_second');
    await record('om_second', 2);
    const events = readEvents(path);
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      type: 'turn', at: later.toISOString(), turnId: 'om_first', dispatchAttempt: 1, status: 'success',
      terminalStatus: 'completed', senderOpenId: 'ou_sender',
      conversationDelta: { status: 'ok', messages: expect.arrayContaining([
        expect.objectContaining({ role: 'user', text: 'first request token=<redacted>' }),
        expect.objectContaining({ role: 'agent', event: expect.objectContaining({ kind: 'run' }) }),
      ]) },
    });
    expect(events[1]).toMatchObject({ conversationDelta: { messages: [expect.objectContaining({ text: 'follow-up request' })] } });
    expect(events[2]).toMatchObject({ turnId: 'om_second', dispatchAttempt: 2, conversationDelta: { status: 'ok', messages: [] } });
    const log = JSON.stringify(events);
    expect(log).not.toContain('1234567890abcdef');
    expect(log).not.toContain('synthetic-do-not-log');
    expect(statSync(join(path, 'events.jsonl')).mode & 0o777).toBe(0o600);
    expect(readMeta(path)).toMatchObject({ turnCount: 3, updatedAt: later.toISOString() });
    expect(readMeta(path).recordedTurnIds).toHaveLength(3);
  });

  it('does not replay earlier messages when a later identical command marks them as retries', async () => {
    const path = prepare();
    const tool = (id: string, now = start) => ({
      type: 'assistant', timestamp: now.toISOString(), message: { role: 'assistant', content: [
        { type: 'tool_use', id, name: 'Bash', input: { command: 'git status --short' } },
      ] },
    });
    const result = (id: string, now = start) => ({
      type: 'user', timestamp: now.toISOString(), message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: id, content: 'done' },
      ] },
    });
    appendTranscript([user('first request'), tool('tool-one'), result('tool-one')]);
    await record('om_first_command');
    const firstDelta = readEvents(path)[0].conversationDelta as { throughOffset: number };
    appendTranscript([user('second request', later), tool('tool-two', later), result('tool-two', later)]);
    await record('om_second_command');
    const secondDelta = readEvents(path)[1].conversationDelta as {
      fromOffset: number; throughOffset: number; messages: Array<{ text?: string }>;
    };
    expect(secondDelta.fromOffset).toBe(firstDelta.throughOffset);
    expect(secondDelta.throughOffset).toBe(firstDelta.throughOffset + 2);
    expect(secondDelta.messages).toHaveLength(2);
    expect(secondDelta.messages[0]).toMatchObject({ text: 'second request' });
    expect(JSON.stringify(secondDelta.messages)).not.toContain('first request');
  });

  it.each(['session flag', 'durable protection store'])('writes only the redacted placeholder when protected by %s', async source => {
    const path = prepare();
    const secret = 'undelivered protected result';
    appendTranscript([user(secret)]);
    if (source === 'session flag') session.protectedResults = true;
    else protection.begin({
      appId: bot.larkAppId, chatId: session.chatId, sessionId: session.sessionId,
      turnId: 'om_protected', ownerUnionId: 'on_fixture', pluginId: 'test-plugin',
    }, 'receipt_synthetic', 'a'.repeat(64));
    await record('om_protected');
    await record('om_protected');
    await record('om_protected', 2);
    const placeholder = {
      type: 'turn_redacted', at: later.toISOString(), turnId: 'om_protected', status: 'success',
      terminalStatus: 'completed', reason: 'protected_results',
    };
    expect(readEvents(path)).toEqual([placeholder, placeholder]);
    expect(readFileSync(join(path, 'meta.json'), 'utf8')).not.toContain(secret);
    expect(readMeta(path).turnCount).toBe(2);
  });

  it('bounds each UTF-8 event, drains every message, and closes only once', async () => {
    const path = prepare();
    appendTranscript(Array.from({ length: 150 }, (_, i) => user(`${i} ${'长'.repeat(350)}`)));
    await record('om_long');
    await recordOncallTraceClosed({ bot, session, reason: 'user_closed', now: later });
    await recordOncallTraceClosed({ bot, session: { ...session }, reason: 'duplicate' });
    await record('om_after_close');
    const log = readFileSync(join(path, 'events.jsonl'), 'utf8');
    for (const line of log.trim().split('\n')) expect(Buffer.byteLength(line + '\n')).toBeLessThanOrEqual(64 * 1024);
    const events = readEvents(path);
    const turns = events.filter(event => event.type === 'turn');
    expect(turns.length).toBeGreaterThan(1);
    let offset = 0;
    let messageCount = 0;
    for (const event of turns) {
      const delta = event.conversationDelta as { fromOffset: number; throughOffset: number; messages: unknown[] };
      expect(delta.fromOffset).toBe(offset);
      offset = delta.throughOffset;
      messageCount += delta.messages.length;
    }
    expect({ offset, messageCount }).toEqual({ offset: 150, messageCount: 150 });
    expect(events.at(-1)).toEqual({ type: 'session_closed', at: later.toISOString(), reason: 'user_closed' });
    expect(readMeta(path)).toMatchObject({
      status: 'closed', closedAt: later.toISOString(), turnCount: 1, messageCursor: { offset: 150 },
    });
  });

  it('drains projection pages without skipping the first message beyond the page limit', async () => {
    const path = prepare();
    appendTranscript(Array.from({ length: 201 }, (_, i) => user(`message ${i}`)));
    await record('om_page');
    let events = readEvents(path);
    expect(events).toHaveLength(2);
    expect(events.map(event => (event.conversationDelta as { messages: unknown[] }).messages.length)).toEqual([200, 1]);
    expect(events.map(event => event.conversationDelta)).toEqual([
      expect.objectContaining({ fromOffset: 0, throughOffset: 200 }),
      expect.objectContaining({ fromOffset: 200, throughOffset: 201 }),
    ]);
    expect(readMeta(path)).toMatchObject({ turnCount: 1, recordedTurnIds: [JSON.stringify(['om_page', 1])], messageCursor: { offset: 201 } });
    appendTranscript([user('message 201')]);
    await record('om_after_page');
    events = readEvents(path);
    expect(events.at(-1)?.conversationDelta).toMatchObject({
      fromOffset: 201, throughOffset: 202, messages: [expect.objectContaining({ text: 'message 201' })],
    });
  });

  it.each(['completed', 'torn'])('recovers a %s append when the final metadata update was interrupted', async shape => {
    const path = prepare();
    await record('om_prior');
    const metaPath = join(path, 'meta.json');
    const eventsPath = join(path, 'events.jsonl');
    const previous = readMeta(path);
    const before = readFileSync(eventsPath);
    await record('om_retry');
    const after = readFileSync(eventsPath);
    const tail = after.subarray(before.length);
    const progress = readMeta(path);
    writeFileSync(metaPath, JSON.stringify({
      ...previous,
      pendingAppend: {
        offset: before.length, bytes: tail.length,
        sha256: createHash('sha256').update(tail).digest('hex'), progress,
      },
    }));
    if (shape === 'torn') writeFileSync(eventsPath, after.subarray(0, before.length + 12));
    await record('om_retry');
    expect(readEvents(path).map(event => event.turnId)).toEqual(['om_prior', 'om_retry']);
    expect(readMeta(path)).toMatchObject({ turnCount: 2 });
    expect(readMeta(path)).not.toHaveProperty('pendingAppend');
  });

  it('keeps the same directory and history when an explicitly closed session resumes', async () => {
    const path = prepare();
    await record('om_before');
    await recordOncallTraceClosed({ bot, session, reason: 'closed', now: later });
    expect(readMeta(path).status).toBe('closed');
    expect(ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, now: later })).toBe(path);
    expect(readMeta(path)).toMatchObject({ status: 'active', closedAt: null, turnCount: 1 });
    await record('om_resumed');
    expect(readEvents(path).map(event => event.type)).toEqual(['turn', 'session_closed', 'turn']);
    expect(readMeta(path).turnCount).toBe(2);
  });

  it('keeps the 200 latest receipt keys without removing event history', async () => {
    const path = prepare();
    session.protectedResults = true;
    for (let i = 0; i < 202; i++) await record(`om_${i}`);
    await record('om_2');
    await record('om_201');
    expect(readMeta(path).recordedTurnIds).toHaveLength(200);
    expect(readMeta(path).turnCount).toBe(202);
    expect(readEvents(path)).toHaveLength(202);
  });

  it('fails softly for replaced directories and linked files, with no writes outside the root', async () => {
    const path = prepare();
    const outside = join(dir, 'outside');
    const sentinel = join(outside, 'external.jsonl');
    mkdirSync(outside);
    writeFileSync(sentinel, 'keep me');
    symlinkSync(sentinel, join(path, 'events.jsonl'));
    await record('om_blocked_file');
    await recordOncallTraceClosed({ bot, session, reason: 'closed' });
    expect(readFileSync(sentinel, 'utf8')).toBe('keep me');
    expect(readMeta(path).turnCount).toBe(0);

    const displaced = path + '-old';
    renameSync(path, displaced);
    symlinkSync(outside, path);
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBeUndefined();
    await record('om_blocked_dir');
    await recordOncallTraceClosed({ bot, session, reason: 'closed' });
    expect(existsSync(join(outside, 'meta.json'))).toBe(false);
    expect(readMeta(displaced).status).toBe('active');

    bot.defaultOncall!.traceDir = join(dir, 'missing-root');
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBeUndefined();
  });

  it('leaves an existing session trace unchanged when its binding or mode is disabled', async () => {
    const path = prepare();
    bot.defaultOncall!.enabled = false;
    await record('om_disabled');
    expect(existsSync(join(path, 'events.jsonl'))).toBe(false);
    expect(readMeta(path).turnCount).toBe(0);
  });

  it('rejects an oversized, valid meta file before opening events', async () => {
    const path = prepare();
    const oversized = JSON.stringify({ ...readMeta(path), padding: 'x'.repeat(600 * 1024) });
    writeFileSync(join(path, 'meta.json'), oversized);
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBeUndefined();
    await record('om_oversized');
    await recordOncallTraceClosed({ bot, session, reason: 'closed' });
    expect(existsSync(join(path, 'events.jsonl'))).toBe(false);
    expect(readFileSync(join(path, 'meta.json'), 'utf8')).toBe(oversized);
  });

  it('serializes 80 settlements from four independent host writers', async () => {
    const path = prepare();
    const input = JSON.stringify({ ...session, protectedResults: true });
    const children = Array.from({ length: 4 }, (_, writer) => {
      const child = spawnTsEvalWithRepoImports(`
        import { loadBotConfigs, registerBot } from './src/bot-registry.js';
        import { recordOncallTraceTurn } from './src/services/oncall-trace.js';
        const [bot] = loadBotConfigs();
        registerBot(bot);
        const session = ${input};
        for (let i = 0; i < 20; i++) {
          await recordOncallTraceTurn({ bot, session, protection: { sessionHasProtection: () => false },
            turn: { turnId: 'om_' + ${writer} + '_' + i, dispatchAttempt: 1, status: 'completed' } });
        }
      `, { stdio: ['ignore', 'ignore', 'ignore'], env: process.env });
      return once(child, 'close');
    });
    for (const result of await Promise.all(children)) expect(result).toEqual([0, null]);
    const events = readEvents(path);
    expect(events).toHaveLength(80);
    expect(new Set(events.map(event => event.turnId)).size).toBe(80);
    expect(readMeta(path).turnCount).toBe(80);
    expect(readMeta(path).recordedTurnIds).toHaveLength(80);
  }, 20_000);

  it('keeps existing archives writable after a root change and puts new sessions under the new root', async () => {
    const path = prepare();
    await record('om_before_root_change');
    const nextRoot = join(dir, 'trace-next');
    mkdirSync(nextRoot);
    bot.defaultOncall!.traceDir = nextRoot;
    const restored = { ...session };
    expect(ensureSessionOncallTraceDir({ bot, session: restored, protection })).toBe(path);
    await record('om_after_root_change', 1, restored);
    const nextPath = prepare({ ...session, sessionId: 'newtrace-other-id', oncallTraceDir: undefined, oncallTraceRoot: undefined });
    expect(dirname(dirname(nextPath))).toBe(nextRoot);
    delete bot.defaultOncall!.traceDir;
    await recordOncallTraceClosed({ bot, session: restored, reason: 'closed', now: later });
    expect(readEvents(path).map(event => event.type)).toEqual(['turn', 'turn', 'session_closed']);
    expect(readMeta(path)).toMatchObject({ status: 'closed', turnCount: 2 });
  });

  it('resumes an interrupted continuation without counting the settlement twice', async () => {
    const path = prepare();
    appendTranscript(Array.from({ length: 201 }, (_, i) => user(`message ${i}`)));
    await record('om_interrupted_page');
    const eventsPath = join(path, 'events.jsonl');
    const completed = readFileSync(eventsPath, 'utf8');
    const finalMeta = readMeta(path) as OncallTraceMeta & {
      messageCursor: { transcript: string; offset: number; prefixSha256?: string };
    };
    const firstDelta = JSON.parse(completed.split('\n')[0]).conversationDelta as {
      messages: Array<{ id: string; text?: string; event?: { kind: string; intent?: object } }>;
    };
    let firstAnchor = 'oncall-trace-prefix-v1';
    for (const message of firstDelta.messages) {
      const messageHash = createHash('sha256').update(JSON.stringify([
        message.id, message.text, message.event?.kind, message.event?.intent,
      ])).digest('hex');
      firstAnchor = createHash('sha256').update(`${firstAnchor}:${messageHash}`).digest('hex');
    }
    writeFileSync(eventsPath, completed.split('\n')[0] + '\n');
    writeFileSync(join(path, 'meta.json'), JSON.stringify({
      ...finalMeta, messageCursor: { ...finalMeta.messageCursor, offset: 200, prefixSha256: firstAnchor },
    }));
    await record('om_interrupted_page');
    const events = readEvents(path);
    expect(events).toHaveLength(2);
    expect(events.map(event => event.conversationDelta)).toEqual([
      expect.objectContaining({ fromOffset: 0, throughOffset: 200 }),
      expect.objectContaining({ fromOffset: 200, throughOffset: 201 }),
    ]);
    expect(readMeta(path)).toMatchObject({
      turnCount: 1, recordedTurnIds: [JSON.stringify(['om_interrupted_page', 1])], messageCursor: { offset: 201 },
    });
  });

  it('replays a transcript that shrank within the same resolved path', async () => {
    const path = prepare();
    appendTranscript([user('old first'), user('old second'), user('old third')]);
    await record('om_before_rewind');
    writeFileSync(transcript, JSON.stringify(user('after rewind')) + '\n');
    await record('om_after_rewind');
    expect(readEvents(path)[1]).toMatchObject({
      conversationDelta: {
        fromOffset: 0, throughOffset: 1,
        messages: [expect.objectContaining({ text: 'after rewind' })],
      },
    });
  });

  it('replays a same-path replacement whose new projection is longer than the old offset', async () => {
    const path = prepare();
    appendTranscript([user('old zero'), user('old one'), user('old two')]);
    await record('om_before_replace');
    writeFileSync(transcript, ['new zero', 'new one', 'new two', 'new three']
      .map(text => JSON.stringify(user(text))).join('\n') + '\n');
    await record('om_after_replace');
    expect(readEvents(path)[1]).toMatchObject({
      conversationDelta: {
        fromOffset: 0, throughOffset: 4,
        messages: [
          expect.objectContaining({ text: 'new zero' }), expect.objectContaining({ text: 'new one' }),
          expect.objectContaining({ text: 'new two' }), expect.objectContaining({ text: 'new three' }),
        ],
      },
    });
  });

  it('replays when earlier content changes even if the last consumed message is preserved', async () => {
    const path = prepare();
    appendTranscript([user('old zero'), user('stable one')]);
    await record('om_before_preserved_anchor');
    writeFileSync(transcript, ['new zero', 'stable one', 'new two']
      .map(text => JSON.stringify(user(text))).join('\n') + '\n');
    await record('om_after_preserved_anchor');
    expect(readEvents(path)[1]).toMatchObject({
      conversationDelta: {
        fromOffset: 0, throughOffset: 3,
        messages: [
          expect.objectContaining({ text: 'new zero' }), expect.objectContaining({ text: 'stable one' }),
          expect.objectContaining({ text: 'new two' }),
        ],
      },
    });
  });

  it('infers the original root for a legacy directory-only row after a root edit', async () => {
    const path = prepare();
    await record('om_legacy_before');
    const legacy = { ...session, oncallTraceRoot: undefined };
    bot.defaultOncall!.traceDir = join(dir, 'trace-after-legacy');
    mkdirSync(bot.defaultOncall!.traceDir);
    expect(ensureSessionOncallTraceDir({ bot, session: legacy, protection })).toBe(path);
    await record('om_legacy_after', 1, legacy);
    await recordOncallTraceClosed({ bot, session: legacy, reason: 'closed', now: later });
    expect(readEvents(path).map(event => event.type)).toEqual(['turn', 'turn', 'session_closed']);
    expect(readMeta(path)).toMatchObject({ status: 'closed', turnCount: 2 });
  });

  it('marks unavailable projections and leaves an over-budget transcript cursor untouched', async () => {
    const path = prepare();
    await record('om_unsupported', 1, { ...session, cliId: 'grok' });
    appendTranscript([user('initial request')]);
    await record('om_initial');
    truncateSync(transcript, 33 * 1024 * 1024);
    await record('om_oversized_transcript');
    const [unsupported, , oversized] = readEvents(path);
    expect(unsupported).toMatchObject({ status: 'success', conversationDelta: { status: 'unsupported_cli', messages: [] } });
    expect(oversized).toMatchObject({ status: 'success', conversationDelta: { status: 'ok', partial: true, fromOffset: 1, throughOffset: 1, messages: [] } });
    expect(readMeta(path)).toMatchObject({ messageCursor: { offset: 1 } });
  });

  it('resets the transcript cursor on a project move even if the native ID stays fixed', async () => {
    const path = prepare();
    appendTranscript([user('project A first'), user('project A second'), user('project A third')]);
    await record('om_project_a');
    const originalTranscript = transcript;
    const workingDir = join(dir, 'other-project');
    mkdirSync(workingDir);
    transcript = join(homedir(), '.claude', 'projects', workingDir.replace(/[^A-Za-z0-9-]/g, '-'),
      `${session.cliSessionId}.jsonl`);
    try {
      appendTranscript([user('project B first')]);
      await record('om_project_b', 1, { ...session, workingDir });
      expect(readEvents(path)[1]).toMatchObject({
        conversationDelta: { fromOffset: 0, throughOffset: 1, messages: [expect.objectContaining({ text: 'project B first' })] },
      });
      expect(readMeta(path).workingDir).toBe(workingDir);
    } finally { rmSync(dirname(originalTranscript), { recursive: true, force: true }); }
  });

  it('resets the cursor when the resolver switches transcript files within one cwd', async () => {
    const path = prepare();
    appendTranscript([user('global first'), user('global second')]);
    await record('om_global');
    const originalTranscript = transcript;
    const project = session.workingDir!.replace(/[^A-Za-z0-9-]/g, '-');
    const claudeHome = join(botHomePath(dirname(process.env.SESSION_DATA_DIR!), bot.larkAppId), 'claude');
    transcript = join(claudeHome, 'projects', project, `${session.cliSessionId}.jsonl`);
    try {
      appendTranscript([user('global first'), user('global second'), user('sandbox third'), user('sandbox fourth')]);
      await record('om_sandbox');
      expect(readEvents(path)[1]).toMatchObject({
        conversationDelta: {
          fromOffset: 0, throughOffset: 4,
          messages: [
            expect.objectContaining({ text: 'global first' }), expect.objectContaining({ text: 'global second' }),
            expect.objectContaining({ text: 'sandbox third' }), expect.objectContaining({ text: 'sandbox fourth' }),
          ],
        },
      });
    } finally { rmSync(dirname(originalTranscript), { recursive: true, force: true }); }
  });

  it('labels a conversation delta independently of out-of-order settlement IDs', async () => {
    const path = prepare();
    appendTranscript([user('native A'), user('native B')]);
    await record('om_b');
    await record('om_a');
    const [b, a] = readEvents(path);
    expect(b).not.toHaveProperty('messages');
    expect(b).toMatchObject({ turnId: 'om_b', conversationDelta: {
      fromOffset: 0, throughOffset: 2,
      messages: [expect.objectContaining({ text: 'native A' }), expect.objectContaining({ text: 'native B' })],
    } });
    expect(a).toMatchObject({ turnId: 'om_a', conversationDelta: { fromOffset: 2, throughOffset: 2, messages: [] } });
  });

  it('refreshes the effective model at settlement without a new worker allocation', async () => {
    const path = prepare();
    expect(readMeta(path).model).toBe('model-fixture');
    await record('om_model_changed', 1, { ...session, model: 'model-after-respawn' });
    expect(readMeta(path).model).toBe('model-after-respawn');
  });

  it('clears a stale launch model when an in-worker restart returns to the CLI default', async () => {
    const path = prepare();
    expect(readMeta(path).model).toBe('model-fixture');
    await record('om_model_cleared', 1, { ...session, model: undefined });
    expect(readMeta(path).model).toBeUndefined();
  });

  it('queues reactivation before later settlements when another writer holds the lock', async () => {
    const path = prepare();
    await record('om_before_close');
    await recordOncallTraceClosed({ bot, session, reason: 'closed', now: start });
    const key = createHash('sha256').update(JSON.stringify([bot.larkAppId, session.sessionId])).digest('hex');
    const lease = acquireFileLockSync(join(process.env.SESSION_DATA_DIR!, 'oncall-trace-locks', key));
    let settled: Promise<void>;
    try {
      expect(ensureSessionOncallTraceDir({ bot, session, protection, stillActive: () => true, now: later })).toBe(path);
      settled = record('om_reopened');
      expect(readMeta(path)).toMatchObject({ status: 'closed', turnCount: 1 });
    } finally { lease.release(); }
    await settled;
    expect(readMeta(path)).toMatchObject({ status: 'active', turnCount: 2, closedAt: null });
    expect(readEvents(path).map(event => event.type)).toEqual(['turn', 'session_closed', 'turn']);
  });
});

it('scrubs inherited trace paths and forwards the assigned path to tmux and Codex tool shells', () => {
  const env = { BOTMUX_ONCALL_TRACE_DIR: '/stale/path' };
  scrubSessionTurnMarkerEnv(env);
  expect(env.BOTMUX_ONCALL_TRACE_DIR).toBeUndefined();
  applyOncallTraceDirEnv(env, '/my trace/path');
  expect(buildBotmuxEnvAssignments(env)).toContain('BOTMUX_ONCALL_TRACE_DIR=/my trace/path');
  const codex = createCliAdapterSync('codex');
  const args = codex.buildArgs({ sessionId: 'test-session', resume: false, shellSubprocessEnv: env });
  expect(args).toContain('shell_environment_policy.set.BOTMUX_ONCALL_TRACE_DIR="/my trace/path"');
  applyOncallTraceDirEnv(env, undefined);
  expect(buildBotmuxEnvAssignments(env)).not.toContain('BOTMUX_ONCALL_TRACE_DIR=/my trace/path');
  expect(codex.buildArgs({ sessionId: 'test-session', resume: false, shellSubprocessEnv: env }))
    .not.toContain('shell_environment_policy.set.BOTMUX_ONCALL_TRACE_DIR="/my trace/path"');
});
