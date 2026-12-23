/**
 * A live-card command button clicked mid-turn is held and delivered at the
 * session's next settled turn boundary (src/core/card-command-queue.ts). Real
 * worker-pool readiness predicates and a real session store; only the
 * passthrough write, the permission check and the notice are injected.
 */
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as registry from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import {
  cancelQueuedCardCommand,
  drainQueuedCardCommand,
  hasQueuedCardCommand,
  queueCardCommand,
  type CardCommandDrainDeps,
  type QueuedCardCommand,
} from '../src/core/card-command-queue.js';
import { streamingCardCommandDigest } from '../src/im/lark/streaming-card-buttons.js';
import { claudeAdvisorNoteFor, streamingCardCommandButtonsFor, buildWritableTerminalCard } from '../src/core/worker-pool.js';
import { resetClaudeAdvisorReceiptCache } from '../src/services/claude-advisor-note.js';

const app = 'card-command-queue-app';
const ADVISOR = { label: '🧠 Advisor', command: '/advisor fable' };
const COMPACT = { label: 'Compact', command: '/compact' };

let dir: string;
let previous: string;
let bot: any;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'card-command-queue-'));
  previous = config.session.dataDir;
  config.session.dataDir = dir;
  store.init(app);
  bot = { cliId: 'claude-code', streamingCardCommandButtons: [ADVISOR, COMPACT] };
  vi.spyOn(registry, 'getBot').mockImplementation(() => ({ config: bot }) as any);
});

afterEach(() => {
  vi.restoreAllMocks();
  config.session.dataDir = previous;
  store.init(app);
  rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const s = store.createSession('chat', crypto.randomUUID(), 'topic');
  Object.assign(s, { larkAppId: app, cliId: 'claude-code', backendType: 'tmux', cliSessionId: 'native-1' });
  store.updateSession(s);
  const worker: any = Object.assign(new EventEmitter(), { killed: false, send: vi.fn(), kill: vi.fn() });
  const ds: any = {
    session: s, worker, workerReady: true, cliReady: true, workerGeneration: 1,
    initConfig: { cliId: 'claude-code', backendType: 'tmux' },
    larkAppId: app, chatId: 'chat', scope: 'thread', lastScreenStatus: 'working', hasHistory: true,
  };
  return ds;
}

function click(ds: any, button = ADVISOR, index = 0): QueuedCardCommand {
  return {
    index,
    digest: streamingCardCommandDigest(button),
    label: button.label,
    operatorOpenId: 'ou_clicker',
    cardMessageId: 'om_card',
    rootId: 'om_root',
    sessionId: ds.session.sessionId,
    nativeSessionId: ds.session.cliSessionId,
  };
}

function deps(overrides: Partial<CardCommandDrainDeps> = {}) {
  const deliver = vi.fn((_ds: any, _command: string, opts: any) => { opts.onDelivered?.(); return true; });
  const notifyDropped = vi.fn();
  return {
    deliver,
    notifyDropped,
    value: { isCurrent: () => true, canOperate: () => true, deliver, notifyDropped, ...overrides } as CardCommandDrainDeps,
  };
}

describe('queued live-card command', () => {
  it('marks a writable session card busy when a queued card command is the only live work', () => {
    const ds = fixture();
    ds.lastScreenStatus = 'idle';
    ds.workerPort = 12_345;
    ds.workerToken = 'write-token';
    queueCardCommand(ds, click(ds));

    const card = JSON.parse(buildWritableTerminalCard(ds)!);
    const close = card.elements.filter((element: any) => element.tag === 'action')
      .flatMap((element: any) => element.actions ?? [])
      .find((button: any) => button.value?.action === 'close');
    expect(close.value.confirm_busy).toBe('1');
    expect(close.value.visibility).toBe('private');
    expect(close.confirm).toBeDefined();
  });

  it('waits through the turn and is typed once at the settled boundary', () => {
    const ds = fixture();
    queueCardCommand(ds, click(ds));
    const d = deps();
    expect(drainQueuedCardCommand(ds, d.value)).toBe('waiting');
    expect(d.deliver).not.toHaveBeenCalled();

    ds.lastScreenStatus = 'idle';
    expect(drainQueuedCardCommand(ds, d.value)).toBe('delivered');
    expect(drainQueuedCardCommand(ds, d.value)).toBe('none');
    expect(d.deliver).toHaveBeenCalledTimes(1);
    const [target, command, opts] = d.deliver.mock.calls[0]!;
    expect(target).toBe(ds);
    expect(command).toBe('/advisor fable');
    expect(opts).toMatchObject({ senderOpenId: 'ou_clicker', senderIsBot: false, messageId: 'om_card', replyRootId: 'om_root' });
    expect(opts.turnId).toMatch(/^card-command-/);
    expect(d.notifyDropped).not.toHaveBeenCalled();
  });

  it('an idle frame while accepted input is still unsettled is not a boundary', () => {
    const ds = fixture();
    ds.lastScreenStatus = 'idle';
    ds.acceptedInputTurns = new Map([['turn-1#0', { workerGeneration: 1, turnId: 'turn-1', at: Date.now() }]]);
    queueCardCommand(ds, click(ds));
    const d = deps();
    expect(drainQueuedCardCommand(ds, d.value)).toBe('waiting');
    expect(d.deliver).not.toHaveBeenCalled();

    ds.acceptedInputTurns.clear();
    expect(drainQueuedCardCommand(ds, d.value)).toBe('delivered');
  });

  it('waits until the CLI reports ready', () => {
    const ds = fixture();
    ds.lastScreenStatus = 'idle';
    ds.cliReady = false;
    queueCardCommand(ds, click(ds));
    const d = deps();
    expect(drainQueuedCardCommand(ds, d.value)).toBe('waiting');
    ds.cliReady = true;
    expect(drainQueuedCardCommand(ds, d.value)).toBe('delivered');
  });

  it('a newer click replaces an older one and returns the displaced entry', () => {
    const ds = fixture();
    const first = click(ds, ADVISOR, 0);
    queueCardCommand(ds, first);
    const second = click(ds, COMPACT, 1);
    expect(queueCardCommand(ds, second)).toBe(first);
    ds.lastScreenStatus = 'idle';
    const d = deps();
    expect(drainQueuedCardCommand(ds, d.value)).toBe('delivered');
    expect(d.deliver).toHaveBeenCalledTimes(1);
    expect(d.deliver.mock.calls[0]![1]).toBe('/compact');
  });

  it('cancelling returns the entry it removed', () => {
    const ds = fixture();
    const entry = click(ds);
    queueCardCommand(ds, entry);
    expect(cancelQueuedCardCommand(ds)).toBe(entry);
    expect(cancelQueuedCardCommand(ds)).toBeUndefined();
    expect(hasQueuedCardCommand(ds)).toBe(false);
  });

  it('keeps waiting while the worker is down, then delivers to a new worker on the same conversation', () => {
    const ds = fixture();
    queueCardCommand(ds, click(ds));
    const worker = ds.worker;
    ds.worker = null;
    ds.lastScreenStatus = 'idle';
    const d = deps();
    expect(drainQueuedCardCommand(ds, d.value)).toBe('waiting');
    ds.worker = worker;
    ds.workerGeneration = 2;
    ds.session.workerGeneration = 2;
    expect(drainQueuedCardCommand(ds, d.value)).toBe('delivered');
    expect(d.notifyDropped).not.toHaveBeenCalled();
  });

  it('waits while the session row names a newer worker than the live one', () => {
    const ds = fixture();
    ds.lastScreenStatus = 'idle';
    ds.session.workerGeneration = 2;
    queueCardCommand(ds, click(ds));
    const d = deps();
    expect(drainQueuedCardCommand(ds, d.value)).toBe('waiting');
    ds.workerGeneration = 2;
    expect(drainQueuedCardCommand(ds, d.value)).toBe('delivered');
  });

  it('drops with a notice when the native conversation was replaced', () => {
    const ds = fixture();
    queueCardCommand(ds, click(ds));
    ds.session.cliSessionId = 'native-2';
    const d = deps();
    // Dropped as soon as it is seen, even before the new conversation is idle.
    expect(drainQueuedCardCommand(ds, d.value)).toBe('dropped');
    expect(d.deliver).not.toHaveBeenCalled();
    expect(d.notifyDropped).toHaveBeenCalledWith(expect.objectContaining({ label: ADVISOR.label }), 'session_changed');
    expect(hasQueuedCardCommand(ds)).toBe(false);
  });

  it.each([
    ['the button was removed', () => { bot.streamingCardCommandButtons = [COMPACT]; }],
    ['the command at that position changed', () => { bot.streamingCardCommandButtons = [{ ...ADVISOR, command: '/advisor opus' }, COMPACT]; }],
    ['all buttons were removed', () => { delete bot.streamingCardCommandButtons; }],
  ])('drops with a notice when %s', (_name, change) => {
    const ds = fixture();
    queueCardCommand(ds, click(ds));
    change();
    ds.lastScreenStatus = 'idle';
    const d = deps();
    expect(drainQueuedCardCommand(ds, d.value)).toBe('dropped');
    expect(d.deliver).not.toHaveBeenCalled();
    expect(d.notifyDropped).toHaveBeenCalledWith(expect.anything(), 'config_changed');
  });

  it('drops with a notice when the clicker can no longer operate the session', () => {
    const ds = fixture();
    queueCardCommand(ds, click(ds));
    ds.lastScreenStatus = 'idle';
    const d = deps({ canOperate: () => false });
    expect(drainQueuedCardCommand(ds, d.value)).toBe('dropped');
    expect(d.deliver).not.toHaveBeenCalled();
    expect(d.notifyDropped).toHaveBeenCalledWith(expect.anything(), 'forbidden');
  });

  it.each([
    ['refuses', () => false],
    ['throws', () => { throw new Error('ipc closed'); }],
  ])('tells the chat when the CLI write %s, and does not retry', (_name, write) => {
    const ds = fixture();
    queueCardCommand(ds, click(ds));
    ds.lastScreenStatus = 'idle';
    const d = deps({ deliver: vi.fn(write) as any });
    expect(drainQueuedCardCommand(ds, d.value)).toBe('dropped');
    expect(d.notifyDropped).toHaveBeenCalledWith(expect.anything(), 'failed');
    expect(hasQueuedCardCommand(ds)).toBe(false);
  });

  it('a write that throws after the CLI took the command counts as sent: no notice', () => {
    const ds = fixture();
    queueCardCommand(ds, click(ds));
    ds.lastScreenStatus = 'idle';
    // e.g. the session store fails while recording the turn the worker took.
    const d = deps({ deliver: vi.fn((_ds: any, _command: string, opts: any) => {
      opts.onDelivered?.();
      throw new Error('session store write failed');
    }) as any });
    expect(drainQueuedCardCommand(ds, d.value)).toBe('delivered');
    expect(d.notifyDropped).not.toHaveBeenCalled();
    expect(hasQueuedCardCommand(ds)).toBe(false);
  });

  it.each([
    ['the daemon no longer routes to it', (_ds: any) => ({ isCurrent: () => false })],
    ['its row was closed', (ds: any) => { ds.session.status = 'closed'; return {}; }],
    ['it now carries another session', (ds: any) => {
      const next = store.createSession('chat', crypto.randomUUID(), 'topic');
      Object.assign(next, { larkAppId: app, cliId: 'claude-code', cliSessionId: 'native-1' });
      ds.session = next;
      return {};
    }],
  ])('a session that is gone forgets the click silently: %s', (_name, change) => {
    const ds = fixture();
    queueCardCommand(ds, click(ds));
    ds.lastScreenStatus = 'idle';
    const d = deps(change(ds));
    expect(drainQueuedCardCommand(ds, d.value)).toBe('dropped');
    expect(d.deliver).not.toHaveBeenCalled();
    expect(d.notifyDropped).not.toHaveBeenCalled();
    expect(hasQueuedCardCommand(ds)).toBe(false);
  });

  it('a cancelled click is not delivered later', () => {
    const ds = fixture();
    queueCardCommand(ds, click(ds));
    cancelQueuedCardCommand(ds);
    ds.lastScreenStatus = 'idle';
    expect(drainQueuedCardCommand(ds, deps().value)).toBe('none');
  });

  it('a chat-scope card replies in the chat: its root id is the chat id, not a thread root', () => {
    const ds = fixture();
    ds.scope = 'chat';
    queueCardCommand(ds, { ...click(ds), rootId: 'chat' });
    ds.lastScreenStatus = 'idle';
    const d = deps();
    expect(drainQueuedCardCommand(ds, d.value)).toBe('delivered');
    expect(d.deliver.mock.calls[0]![2].replyRootId).toBeUndefined();
  });

  it('waits while a passthrough cascade is between items', () => {
    const ds = fixture();
    ds.lastScreenStatus = 'idle';
    ds.cascadeInFlight = true;
    queueCardCommand(ds, click(ds));
    const d = deps();
    expect(drainQueuedCardCommand(ds, d.value)).toBe('waiting');
    ds.cascadeInFlight = false;
    expect(drainQueuedCardCommand(ds, d.value)).toBe('delivered');
  });
});

describe('which sessions offer the command buttons', () => {
  const offered = [ADVISOR, COMPACT].map(button => ({ label: button.label, digest: streamingCardCommandDigest(button) }));

  it('a Claude Code session botmux launched gets the configured buttons in order', () => {
    expect(streamingCardCommandButtonsFor(fixture())).toEqual(offered);
  });

  it.each([
    ['no buttons configured', (ds: any) => { delete bot.streamingCardCommandButtons; return ds; }],
    ['another CLI', (ds: any) => {
      bot.cliId = 'codex';
      ds.session.cliId = 'codex';
      ds.initConfig.cliId = 'codex';
      return ds;
    }],
    ['a remote backend', (ds: any) => { ds.initConfig.backendType = 'remote-runner'; return ds; }],
    ['an adopted pane', (ds: any) => { ds.adoptedFrom = { tmuxTarget: 'x:0.0' }; return ds; }],
    ['adopt mode', (ds: any) => { ds.initConfig.adoptMode = true; return ds; }],
    ['a headless session', (ds: any) => { ds.session.headless = true; return ds; }],
  ])('offers none for %s', (_name, change) => {
    expect(streamingCardCommandButtonsFor(change(fixture()))).toBeUndefined();
  });
});

describe('the Advisor switch on a session', () => {
  const ON = { claudeAdvisorButton: true, claudeAdvisorButtonModel: 'fable' };

  /** A Claude Code session launched on a config profile, with its transcript
   *  where the resolver looks for it. */
  function withTranscript(ds: any, lines: string[]): any {
    const profile = join(dir, 'profile');
    const cwd = join(dir, 'repo');
    mkdirSync(cwd, { recursive: true });
    ds.workingDir = cwd;
    ds.session.cliConfigDir = profile;
    store.updateSession(ds.session);
    const project = join(profile, 'projects', realpathSync(cwd).replace(/[^A-Za-z0-9-]/g, '-'));
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, `${ds.session.cliSessionId}.jsonl`), lines.map(line => `${line}\n`).join(''));
    return ds;
  }
  const line = (sessionId: string, uuid: string, content: string) => JSON.stringify({
    type: 'user', isSidechain: false, sessionId, uuid, timestamp: '2026-12-03T05:45:14.246Z', message: { role: 'user', content },
  });
  const advisorRan = (ds: any, output = 'Advisor set to Fable 5.2') => [
    line(ds.session.cliSessionId, 'u1', '<command-name>/advisor</command-name>\n            <command-message>advisor</command-message>\n            <command-args>fable</command-args>'),
    line(ds.session.cliSessionId, 'u2', `<local-command-stdout>${output}</local-command-stdout>`),
  ];

  beforeEach(() => resetClaudeAdvisorReceiptCache());

  it('adds no command button: the picker lives on the card, not in the button row', () => {
    Object.assign(bot, ON);
    expect(streamingCardCommandButtonsFor(fixture())).toEqual([ADVISOR, COMPACT]
      .map(button => ({ label: button.label, digest: streamingCardCommandDigest(button) })));
    delete bot.streamingCardCommandButtons;
    expect(streamingCardCommandButtonsFor(fixture())).toBeUndefined();
  });

  it('the note shows the latest /advisor result in this conversation', () => {
    Object.assign(bot, ON);
    const ds = fixture();
    expect(claudeAdvisorNoteFor(withTranscript(ds, advisorRan(ds)))).toEqual({ kind: 'on', name: 'Fable 5.2' });
    const off = fixture();
    expect(claudeAdvisorNoteFor(withTranscript(off, advisorRan(off, 'Advisor disabled')))).toBeUndefined();
  });

  it.each([
    ['the switch off', (ds: any) => { delete bot.claudeAdvisorButton; return ds; }],
    ['another CLI', (ds: any) => {
      bot.cliId = 'codex';
      ds.session.cliId = 'codex';
      ds.initConfig.cliId = 'codex';
      return ds;
    }],
    ['a headless session', (ds: any) => { ds.session.headless = true; return ds; }],
    ['an adopted pane', (ds: any) => { ds.adoptedFrom = { tmuxTarget: 'x:0.0' }; return ds; }],
    ['no native conversation yet', (ds: any) => { ds.session.cliSessionId = undefined; return ds; }],
  ])('no note with %s', (_name, change) => {
    Object.assign(bot, ON);
    const ds = fixture();
    withTranscript(ds, advisorRan(ds));
    expect(claudeAdvisorNoteFor(change(ds))).toBeUndefined();
  });
});
