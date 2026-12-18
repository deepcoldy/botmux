import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  __testOnly_resetBotRegistry, effectiveDefaultWorkingDir, findOncallChat, loadBotConfigs, registerBot,
} from '../src/bot-registry.js';
import { evaluateTalk } from '../src/im/lark/event-dispatcher.js';
import { ensureDefaultOncallBound, setOncallTraceSettings } from '../src/services/oncall-store.js';
import { ensureSessionOncallTraceDir, recordOncallTraceClosed } from '../src/services/oncall-trace.js';
import { createOncallTraceFollowupSweeper } from '../src/services/oncall-trace-runtime.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import * as sessions from '../src/services/session-store.js';

it('resumes group-name followup from SQLite without granting talk, binding the group or pinning a directory', async () => {
  const app = 'cli_trace_only';
  const chat = 'oc_alerts';
  const root = 'om_alert';
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trace-only-')));
  const traceDir = join(dir, 'trace');
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'bots.json');
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
  vi.stubEnv('BOTS_CONFIG', configPath);
  try {
    mkdirSync(traceDir);
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: app, larkAppSecret: 'fixture', cliId: 'codex', allowedUsers: ['ou_owner'],
    }]));
    const [bot] = loadBotConfigs();
    registerBot(bot);
    sessions.init(app);
    const talk = () => evaluateTalk(app, chat, 'ou_guest', undefined, undefined, 'group');
    expect(talk().allowed).toBe(false);
    await setOncallTraceSettings(app, traceDir, 0, () => true, undefined, { enabled: true }, undefined, '告警', true);
    const session = sessions.createSession(chat, root, 'test', 'group', 'thread');
    session.chatDisplayName = '服务告警';
    const protection = new ProtectedResultStore(dataDir);
    const path = ensureSessionOncallTraceDir({ bot, session, protection });
    expect(path).toBeDefined();
    session.oncallTraceDir = path;
    session.oncallTraceRoot = traceDir;
    sessions.updateSession(session);
    expect(await ensureDefaultOncallBound(app, chat, 'group')).toBeUndefined();
    expect(talk().allowed).toBe(false);
    expect(findOncallChat(app, chat)).toBeUndefined();
    expect(effectiveDefaultWorkingDir(bot)).toBeFalsy();
    expect(bot.defaultOncall?.enabled).toBe(false);
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).not.toHaveProperty('oncallChats');

    sessions.closeSession(session.sessionId);
    const time = Date.parse(session.createdAt) + 60_000;
    await recordOncallTraceClosed({ bot, session, reason: 'closed', now: new Date(time) });
    sessions.init(app);
    expect(sessions.getSessionFresh(session.sessionId)?.chatDisplayName).toBe('服务告警');
    const read = vi.fn(async () => ({ threadId: 'omt_alert', messages: [{
      message_id: 'om_reply', root_id: root, thread_id: 'omt_alert', chat_id: chat, sender: { sender_type: 'user' },
      create_time: String(time - 1), msg_type: 'text', body: { content: JSON.stringify({ text: 'resolved' }) },
    }] }));
    const sweep = createOncallTraceFollowupSweeper(app, { read, now: () => time });
    await setOncallTraceSettings(app, traceDir, 0, () => true, undefined, undefined, undefined, undefined, false);
    await sweep();
    expect(read).not.toHaveBeenCalled();
    await setOncallTraceSettings(app, traceDir, 0, () => true, undefined, undefined, undefined, undefined, true);
    await sweep();
    expect(read).toHaveBeenCalledWith(app, chat, root, expect.any(Number));
    const events = readFileSync(join(path!, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(events.at(-1)).toMatchObject({ type: 'thread_followup', count: 1 });
  } finally {
    sessions.init(app, { owner: false });
    __testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
