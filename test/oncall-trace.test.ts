import { createHash } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, parse, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildBotmuxEnvAssignments } from '../src/adapters/backend/tmux-backend.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot, type BotConfig } from '../src/bot-registry.js';
import {
  ensureSessionOncallTraceDir, isOncallTraceEligible, recordOncallTraceClosed, recordOncallTraceTurn,
  suggestOncallTraceDir, validateOncallTraceDir, type OncallTraceMeta,
} from '../src/services/oncall-trace.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import { applyOncallTraceDirEnv, scrubSessionTurnMarkerEnv } from '../src/utils/child-env.js';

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
  recordOncallTraceTurn({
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
  it('creates private files, snapshots scoped skills, and reuses the persisted directory on a later date', () => {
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
          { name: 'explicit', path: join(explicitSkill, 'SKILL.md'), sha256: hash('explicit') },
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

  it('writes only new structured messages, scrubs secrets, and deduplicates with the dispatch attempt', () => {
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
    record('om_first');
    record('om_first', 1, { ...session });
    appendTranscript([user('follow-up request', later)]);
    record('om_second');
    record('om_second', 2);
    const events = readEvents(path);
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      type: 'turn', at: later.toISOString(), turnId: 'om_first', dispatchAttempt: 1, status: 'success',
      terminalStatus: 'completed', senderOpenId: 'ou_sender',
      messages: expect.arrayContaining([
        expect.objectContaining({ role: 'user', text: 'first request token=<redacted>' }),
        expect.objectContaining({ role: 'agent', event: expect.objectContaining({ kind: 'run' }) }),
      ]),
    });
    expect(events[1]).toMatchObject({ messages: [expect.objectContaining({ text: 'follow-up request' })] });
    expect(events[2]).toMatchObject({ turnId: 'om_second', dispatchAttempt: 2, messages: [] });
    const log = JSON.stringify(events);
    expect(log).not.toContain('1234567890abcdef');
    expect(log).not.toContain('synthetic-do-not-log');
    expect(statSync(join(path, 'events.jsonl')).mode & 0o777).toBe(0o600);
    expect(readMeta(path)).toMatchObject({ turnCount: 3, updatedAt: later.toISOString() });
    expect(readMeta(path).recordedTurnIds).toHaveLength(3);
  });

  it.each(['session flag', 'durable protection store'])('writes only the redacted placeholder when protected by %s', source => {
    const path = prepare();
    const secret = 'undelivered protected result';
    appendTranscript([user(secret)]);
    if (source === 'session flag') session.protectedResults = true;
    else protection.begin({
      appId: bot.larkAppId, chatId: session.chatId, sessionId: session.sessionId,
      turnId: 'om_protected', ownerUnionId: 'on_fixture', pluginId: 'test-plugin',
    }, 'receipt_synthetic', 'a'.repeat(64));
    record('om_protected');
    record('om_protected');
    record('om_protected', 2);
    const placeholder = {
      type: 'turn_redacted', at: later.toISOString(), turnId: 'om_protected', status: 'success',
      terminalStatus: 'completed', reason: 'protected_results',
    };
    expect(readEvents(path)).toEqual([placeholder, placeholder]);
    expect(readFileSync(join(path, 'meta.json'), 'utf8')).not.toContain(secret);
    expect(readMeta(path).turnCount).toBe(2);
  });

  it('bounds each UTF-8 event and closes only once', () => {
    const path = prepare();
    appendTranscript(Array.from({ length: 150 }, (_, i) => user(`${i} ${'长'.repeat(350)}`)));
    record('om_long');
    recordOncallTraceClosed({ bot, session, reason: 'user_closed', now: later });
    recordOncallTraceClosed({ bot, session: { ...session }, reason: 'duplicate' });
    record('om_after_close');
    const log = readFileSync(join(path, 'events.jsonl'), 'utf8');
    expect(log.trim().split('\n')).toHaveLength(2);
    for (const line of log.trim().split('\n')) expect(Buffer.byteLength(line + '\n')).toBeLessThanOrEqual(64 * 1024);
    expect(readEvents(path)).toEqual([
      expect.objectContaining({ type: 'turn', truncated: true }),
      { type: 'session_closed', at: later.toISOString(), reason: 'user_closed' },
    ]);
    expect(readMeta(path)).toMatchObject({ status: 'closed', closedAt: later.toISOString(), turnCount: 1 });
  });

  it.each(['completed', 'torn'])('recovers a %s append when the final metadata update was interrupted', shape => {
    const path = prepare();
    record('om_prior');
    const metaPath = join(path, 'meta.json');
    const eventsPath = join(path, 'events.jsonl');
    const previous = readMeta(path);
    const before = readFileSync(eventsPath);
    record('om_retry');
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
    record('om_retry');
    expect(readEvents(path).map(event => event.turnId)).toEqual(['om_prior', 'om_retry']);
    expect(readMeta(path)).toMatchObject({ turnCount: 2 });
    expect(readMeta(path)).not.toHaveProperty('pendingAppend');
  });

  it('keeps the same directory and history when an explicitly closed session resumes', () => {
    const path = prepare();
    record('om_before');
    recordOncallTraceClosed({ bot, session, reason: 'closed', now: later });
    expect(readMeta(path).status).toBe('closed');
    expect(ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, now: later })).toBe(path);
    expect(readMeta(path)).toMatchObject({ status: 'active', closedAt: null, turnCount: 1 });
    record('om_resumed');
    expect(readEvents(path).map(event => event.type)).toEqual(['turn', 'session_closed', 'turn']);
    expect(readMeta(path).turnCount).toBe(2);
  });

  it('keeps the 200 latest receipt keys without removing event history', () => {
    const path = prepare();
    session.protectedResults = true;
    for (let i = 0; i < 202; i++) record(`om_${i}`);
    record('om_2');
    record('om_201');
    expect(readMeta(path).recordedTurnIds).toHaveLength(200);
    expect(readMeta(path).turnCount).toBe(202);
    expect(readEvents(path)).toHaveLength(202);
  });

  it('fails softly for replaced directories and linked files, with no writes outside the root', () => {
    const path = prepare();
    const outside = join(dir, 'outside');
    const sentinel = join(outside, 'external.jsonl');
    mkdirSync(outside);
    writeFileSync(sentinel, 'keep me');
    symlinkSync(sentinel, join(path, 'events.jsonl'));
    record('om_blocked_file');
    recordOncallTraceClosed({ bot, session, reason: 'closed' });
    expect(readFileSync(sentinel, 'utf8')).toBe('keep me');
    expect(readMeta(path).turnCount).toBe(0);

    const displaced = path + '-old';
    renameSync(path, displaced);
    symlinkSync(outside, path);
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBeUndefined();
    record('om_blocked_dir');
    recordOncallTraceClosed({ bot, session, reason: 'closed' });
    expect(existsSync(join(outside, 'meta.json'))).toBe(false);
    expect(readMeta(displaced).status).toBe('active');

    bot.defaultOncall!.traceDir = join(dir, 'missing-root');
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBeUndefined();
  });

  it('leaves an existing session trace unchanged when its binding or mode is disabled', () => {
    const path = prepare();
    bot.defaultOncall!.enabled = false;
    record('om_disabled');
    expect(existsSync(join(path, 'events.jsonl'))).toBe(false);
    expect(readMeta(path).turnCount).toBe(0);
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
