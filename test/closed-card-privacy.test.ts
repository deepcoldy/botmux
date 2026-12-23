import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fsp, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { getBotCardPrefs, updateBotCardPrefs } from '../src/services/card-prefs-store.js';
import { applyConfigField, findConfigField } from '../src/services/bot-config-store.js';
import { botDefaultsPayload, sparseOverridesFromRawBotConfig } from '../src/dashboard/bot-payload.js';
import { buildClosedSessionCard } from '../src/core/closed-session-card.js';
import type { Session } from '../src/types.js';
import type { DaemonSession } from '../src/core/types.js';
import type { CliId } from '../src/adapters/cli/types.js';
import type { SessionWorktreeCleanupOutcome } from '../src/core/session-worktree-cleanup.js';
import { createDurableConfigCoordinator } from '../src/services/durable-config-coordinator.js';
import { setDurableConfigCoordinator } from '../src/services/durable-config-mutation.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const fields = ['hideClosedCardWorkingDir', 'hideClosedCardResumeCommand'] as const;
const writeCases = fields.flatMap(field => (['prefs', 'botconfig'] as const).map(surface => ({ field, surface })));
function savePrivacy(surface: 'prefs' | 'botconfig', field: typeof fields[number], value: boolean) {
  return surface === 'prefs'
    ? updateBotCardPrefs('cli_closed_private', { [field]: value })
    : applyConfigField('cli_closed_private', findConfigField(field)!, value);
}
const oldBotsConfig = process.env.BOTS_CONFIG;
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  if (oldBotsConfig === undefined) delete process.env.BOTS_CONFIG;
  else process.env.BOTS_CONFIG = oldBotsConfig;
  dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
});

function fixture(cliId: CliId = 'codex') {
  const dir = mkdtempSync(join(tmpdir(), 'closed-card-privacy-'));
  dirs.push(dir);
  const path = join(dir, 'bots.json');
  process.env.BOTS_CONFIG = path;
  writeFileSync(path, JSON.stringify([
    { larkAppId: 'cli_closed_private', larkAppSecret: 'fixture', cliId },
    { larkAppId: 'cli_closed_other', larkAppSecret: 'fixture', cliId },
  ]));
  loadBotConfigs().forEach(registerBot);
  const session: Session = {
    sessionId: 'botmux-closed', cliSessionId: 'native-history-id', larkAppId: 'cli_closed_private',
    rootMessageId: 'om_root', chatId: 'oc_chat', chatType: 'group', title: 'Task',
    status: 'closed', createdAt: '2026-12-05T00:00:00Z', cliId, workingDir: '/private/project',
  } as Session;
  return { dir, path, session, read: () => JSON.parse(readFileSync(path, 'utf8')) };
}

function body(json: string): string {
  return JSON.parse(json).elements.filter((e: any) => e.tag === 'markdown').map((e: any) => e.content).join('\n');
}

describe('closed card privacy persistence and live rendering', () => {
  it.each(writeCases)('$surface/$field updates the current registry after a reload during atomic rename', async ({ field, surface }) => {
    const f = fixture();
    let now = Date.parse('2026-12-05T00:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let entered!: () => void;
    let release!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const rename = fsp.rename;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === f.path) { entered(); await blocked; }
      return rename(from, to);
    });
    const saving = savePrivacy(surface, field, true);
    try {
      await reached;
      now += 20_000;
      loadBotConfigs().forEach(registerBot);
      expect(getBotCardPrefs('cli_closed_private')[field]).toBe(false);
    } finally { release(); }
    expect(await saving).toMatchObject({ ok: true });
    expect(f.read()[0][field]).toBe(true);
    expect(getBotCardPrefs('cli_closed_private')[field]).toBe(true);
    expect(body(buildClosedSessionCard(f.session, 'en')))
      .not.toContain(field === 'hideClosedCardWorkingDir' ? '/private/project' : 'native-history-id');
  });

  it.each(writeCases)('$surface/$field is visible to card rendering after a committed write whose bookkeeping fails', async ({ field, surface }) => {
    const f = fixture();
    const now = Date.parse('2026-12-05T00:00:00Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const store = new SqliteDurableCoordinationStore(join(f.dir, 'coordination.db'), { now: () => now });
    setDurableConfigCoordinator(createDurableConfigCoordinator({ store, ownerId: 'closed-card-fixture', now: () => now }));
    const write = store.writeAuxiliaryState.bind(store);
    vi.spyOn(store, 'writeAuxiliaryState').mockImplementation(async request => {
      if ((request.value as any).phase === 'committed') throw new Error('fixture post-write bookkeeping failure');
      return write(request);
    });
    try {
      await expect(savePrivacy(surface, field, true))
        .rejects.toThrow('fixture post-write bookkeeping failure');
      expect(f.read()[0][field]).toBe(true);
      expect(getBotCardPrefs('cli_closed_private')[field]).toBe(true);
      expect(body(buildClosedSessionCard(f.session, 'en')))
        .not.toContain(field === 'hideClosedCardWorkingDir' ? '/private/project' : 'native-history-id');
    } finally { setDurableConfigCoordinator(undefined); store.close(); }
  });

  it.each(writeCases)('$surface/$field leaves disk and runtime unchanged when rename fails', async ({ field, surface }) => {
    const f = fixture();
    const rename = fsp.rename;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === f.path) throw new Error('fixture rename failure');
      return rename(from, to);
    });
    await expect(savePrivacy(surface, field, true)).rejects.toThrow('fixture rename failure');
    expect(f.read()[0]).not.toHaveProperty(field);
    expect(getBotCardPrefs('cli_closed_private')[field]).toBe(false);
    expect(body(buildClosedSessionCard(f.session, 'en')))
      .toContain(field === 'hideClosedCardWorkingDir' ? '/private/project' : 'native-history-id');
  });

  it.each(writeCases)('$surface/$field cannot overwrite a newer on choice when an older off finishes late', async ({ field, surface }) => {
    const f = fixture();
    let now = Date.parse('2026-12-05T00:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    await updateBotCardPrefs('cli_closed_private', { [field]: true });
    let entered!: () => void;
    let release!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const unlink = fsp.unlink;
    let first = true;
    vi.spyOn(fsp, 'unlink').mockImplementation(async path => {
      await unlink(path);
      if (first && String(path) === f.path + '.lock') {
        first = false;
        entered();
        await blocked;
      }
    });
    const olderOff = savePrivacy(surface, field, false);
    try {
      await reached;
      now += 1_000;
      expect((await updateBotCardPrefs('cli_closed_private', { [field]: true })).ok).toBe(true);
      expect(getBotCardPrefs('cli_closed_private')[field]).toBe(true);
    } finally { release(); }
    expect(await olderOff).toMatchObject({ ok: true });
    expect(f.read()[0][field]).toBe(true);
    expect(getBotCardPrefs('cli_closed_private')[field]).toBe(true);
    expect(body(buildClosedSessionCard(f.session, 'en')))
      .not.toContain(field === 'hideClosedCardWorkingDir' ? '/private/project' : 'native-history-id');
  });

  it.each(fields)('%s persists per bot, survives card-off and reload, and clears through /botconfig', async field => {
    const f = fixture();
    expect(getBotCardPrefs('cli_closed_private')[field]).toBe(false);
    const result = await updateBotCardPrefs('cli_closed_private', { [field]: true });
    expect(result).toMatchObject({ ok: true, prefs: { [field]: true } });
    expect(getBot('cli_closed_private').config[field]).toBe(true);
    expect(f.read()[0][field]).toBe(true);
    await updateBotCardPrefs('cli_closed_private', { disableStreamingCard: true });
    loadBotConfigs().forEach(registerBot);
    expect(getBotCardPrefs('cli_closed_private')[field]).toBe(true);
    expect(getBotCardPrefs('cli_closed_other')[field]).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'cli_closed_private' }, getBotCardPrefs('cli_closed_private'))[field]).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'cli_closed_private' }, sparseOverridesFromRawBotConfig(f.read()[0]))[field]).toBe(true);
    expect((await applyConfigField('cli_closed_private', findConfigField(field)!, false)).ok).toBe(true);
    expect(f.read()[0]).not.toHaveProperty(field);
    expect(getBotCardPrefs('cli_closed_private')[field]).toBe(false);
  });

  for (const cliId of ['claude-code', 'codex', 'traex'] as const) {
    it.each([[false, false], [true, false], [false, true], [true, true]])(`${cliId}: hide dir=%s command=%s on live and stored sessions`, async (hideDir, hideCommand) => {
      const f = fixture(cliId);
      const before = structuredClone(f.session);
      const baseline = buildClosedSessionCard(f.session, 'en');
      expect(body(baseline)).toContain('native-history-id');
      await updateBotCardPrefs('cli_closed_private', { hideClosedCardWorkingDir: hideDir, hideClosedCardResumeCommand: hideCommand });
      for (const source of [f.session, { session: f.session, larkAppId: 'cli_closed_private', scope: 'thread', chatType: 'group' } as DaemonSession]) {
        for (const locale of ['zh', 'en'] as const) {
          const card = buildClosedSessionCard(source, locale);
          expect(body(card).includes('/private/project')).toBe(!hideDir);
          expect(body(card).includes('native-history-id')).toBe(!hideCommand);
          const actions = JSON.parse(card).elements.find((e: any) => e.tag === 'action').actions;
          expect(actions.find((a: any) => a.value.action === 'resume').value)
            .toEqual({ action: 'resume', root_id: 'om_root', session_id: 'botmux-closed', cli_id: cliId });
        }
      }
      expect(f.session).toEqual(before);
    });
  }

  it.each(['copilot', 'opencode', 'remote-runner'] as const)('%s keeps its original recovery guidance when the command is hidden', async cliId => {
    const f = fixture(cliId);
    if (cliId === 'copilot') f.session.cliSessionId = undefined;
    const baseline = body(buildClosedSessionCard(f.session, 'en'));
    await updateBotCardPrefs('cli_closed_private', { hideClosedCardResumeCommand: true });
    expect(body(buildClosedSessionCard(f.session, 'en'))).toBe(baseline);
  });

  it('hides the entire decorated command including executable and environment paths, and can show it again', async () => {
    const f = fixture('atomcode');
    getBot('cli_closed_private').config.cliPathOverride = '/private/tool/atomcode';
    getBot('cli_closed_private').config.env = { ATOMCODE_HOME: '/private/atomcode-home' };
    const baseline = body(buildClosedSessionCard(f.session, 'en'));
    expect(baseline).toContain('/private/tool/atomcode');
    expect(baseline).toContain('/private/atomcode-home');
    await updateBotCardPrefs('cli_closed_private', { hideClosedCardWorkingDir: true, hideClosedCardResumeCommand: true });
    expect(body(buildClosedSessionCard(f.session, 'en'))).not.toContain('/private/');
    await updateBotCardPrefs('cli_closed_private', { hideClosedCardWorkingDir: false, hideClosedCardResumeCommand: false });
    expect(body(buildClosedSessionCard(f.session, 'en'))).toBe(baseline);
  });
});

describe('closed card cleanup result privacy', () => {
  const outcomes: SessionWorktreeCleanupOutcome[] = [
    { status: 'removed', dir: '/private/project', branch: 'feature/task' },
    { status: 'gone', dir: '/private/project' },
    { status: 'failed', dir: '/private/project', error: 'denied /private/another/file' },
    { status: 'blocked', dir: '/private/project', reasons: [
      { kind: 'uncommitted', count: 2 },
      { kind: 'sessions_unknown', error: 'denied /private/session-store' },
      { kind: 'processes_unknown', error: 'denied /private/process-info' },
      { kind: 'status_unknown', error: 'denied /private/git-state' },
    ] },
  ];
  it.each(outcomes)('omits paths in $status results in both locales and retains action semantics', async outcome => {
    const f = fixture();
    const state = { phase: 'result' as const, outcome };
    const baseline = JSON.parse(buildClosedSessionCard(f.session, 'en', state));
    expect(JSON.stringify(baseline)).toContain('/private/project');
    await updateBotCardPrefs('cli_closed_private', { hideClosedCardWorkingDir: true, hideClosedCardResumeCommand: true });
    for (const locale of ['zh', 'en'] as const) {
      const card = JSON.parse(buildClosedSessionCard(f.session, locale, state));
      expect(JSON.stringify(card)).not.toContain('/private/');
      const actions = (c: any) => c.elements.find((e: any) => e.tag === 'action').actions.map((a: any) => ({ type: a.type, value: a.value }));
      expect(actions(card)).toEqual(actions(baseline));
    }
  });
});
