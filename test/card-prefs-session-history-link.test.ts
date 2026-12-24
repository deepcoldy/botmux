/**
 * Streaming-card session-history links, including their card-prefs round trip.
 *
 * This is a standalone static-import suite: the card-builder/registry graph is
 * loaded during file setup, while the test body only exercises behavior. It
 * needs no vi.resetModules(), so the same test runs on both Vitest and Bun.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as registry from '../src/bot-registry.js';
import * as store from '../src/services/card-prefs-store.js';
import { sessionHistoryLinkFor, streamingCardSession } from '../src/core/session-history-link.js';
import { sessionHistoryRedirect } from '../src/core/session-history-route.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';

let tempDir: string;
let configPath: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'botmux-card-history-link-'));
  configPath = join(tempDir, 'bots.json');
  process.env.BOTS_CONFIG = configPath;
});

afterEach(() => {
  delete process.env.BOTS_CONFIG;
  rmSync(tempDir, { recursive: true, force: true });
});

function writeConfig(entry: Record<string, unknown> = {}) {
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: 'app_default',
    larkAppSecret: 'secret',
    cliId: 'claude-code',
    ...entry,
  }], null, 2), 'utf-8');
}

function readConfig(): any {
  return JSON.parse(readFileSync(configPath, 'utf-8'))[0];
}

describe('streaming card session-history link', () => {
  it('adds a credential-free history link to streaming cards only when enabled and supported', async () => {
    writeConfig({ writableTerminalLinkInCard: false });
    registry.loadBotConfigs().forEach(config => registry.registerBot(config));
    const session = { sessionId: 'session-test', larkAppId: 'app_default', chatId: 'oc_test', chatType: 'group', cliId: 'codex-app' };
    const daemonSession = { larkAppId: session.larkAppId, session } as Parameters<typeof streamingCardSession>[0];
    const links = (card: string): string[] => JSON.parse(card).elements.flatMap(
      (row: { actions?: Array<{ multi_url?: { url: string } }> }) => (row.actions ?? []).flatMap(button => button.multi_url?.url ?? []),
    ).filter((url: string) => new URL(url).pathname.startsWith('/session-history/'));
    const render = () => [
      buildStreamingCard(streamingCardSession(daemonSession), 'oc_test', '', 'Task', '', 'idle', 'codex-app'),
    ];
    expect(render().map(links)).toEqual([[]]);
    expect(await store.updateBotCardPrefs('app_default', { sessionHistoryLinkInCard: true }))
      .toMatchObject({ ok: true, prefs: { sessionHistoryLinkInCard: true, writableTerminalLinkInCard: false } });
    expect(registry.loadBotConfigs()[0].sessionHistoryLinkInCard).toBe(true);
    for (const card of render()) {
      const urls = links(card);
      expect(urls).toHaveLength(1);
      const url = new URL(urls[0]);
      expect(url.search).toBe('');
      expect(url.hash).toBe('');
      expect(sessionHistoryRedirect(url.pathname)).toBe('/#/sessions?history=session-test');
    }
    expect(sessionHistoryLinkFor({ ...daemonSession, session: { ...daemonSession.session, chatType: 'p2p' } })).toBeUndefined();
    await store.updateBotCardPrefs('app_default', { sessionHistoryLinkInCard: false });
    expect(readConfig().sessionHistoryLinkInCard).toBeUndefined();
    expect(render().map(links)).toEqual([[]]);
  });
});
