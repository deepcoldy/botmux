import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createCliCaptureRunner } from './helpers/cli-capture-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { replyCardFinalTextHash, TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { TURN_SEND_LEDGER_COMPLETED_RETENTION_MS, TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { OncallGroupStore } from '../src/services/oncall-group-store.js';
import { attachOncallGroupButton } from '../src/im/lark/oncall-group.js';
import { projectGroupContextCard } from '../src/im/lark/group-context-card.js';
import { setGroupContextSettings } from '../src/services/group-context-settings-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { bindGroupContextDelivery, confirmGroupContextDelivery, getDeliveredGroupContextSeqs, writePreparedGroupContext } from '../src/services/group-context-delivery-store.js';
import { groupContextEpoch } from '../src/services/group-context-prompt.js';
import { DEFAULT_BRAND_LABEL } from '../src/im/lark/md-card.js';
import { t } from '../src/i18n/index.js';
import { REPLY_CARD_MENU_ACTION } from '../src/im/lark/reply-card-actions.js';
import {
  shouldEmitEmptyCompletedBridgeFallback,
  type BridgeSendMarker,
} from '../src/services/bridge-fallback-gate.js';
import MarkdownIt from 'markdown-it';

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const runCaptureCli = createCliCaptureRunner({ fixturePath: fixture });
const key = { larkAppId: 'cli_test', sessionId: 'sid_reply', turnId: 'om_turn' };
const presentation = { showProcess: true, showToolResults: true, canStop: true };

async function pruneCompletedFinalForTest(dataDir: string, key: { larkAppId: string; sessionId: string; turnId: string }): Promise<void> {
  const ledger = new TurnSendLedger(dataDir);
  try {
    const path = ledger.recordPath(key);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    record.final.deliveredAtMs = Date.now() - TURN_SEND_LEDGER_COMPLETED_RETENTION_MS - 1;
    writeFileSync(path, JSON.stringify(record));
    expect(await ledger.pruneCompleted(Date.now())).toMatchObject({ removed: 1 });
  } finally { ledger.close(); }
}

describe('real CLI send into a running reply card', () => {
  it.each(['durable', 'lose-first', 'lose-fallback'])('recovers standalone Mermaid sends across processes (%s)', async scenario => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'standalone-mermaid-'));
    const dataDir = join(root, 'data');
    const content = 'Private final\n\n~~~mermaid\ngraph LR\nA --> B\n~~~';
    const ledger = new TurnSendLedger(dataDir);
    const configure = (enabled: boolean) => writeFileSync(join(root, 'bots.json'), JSON.stringify([{
      larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'codex', replyCardMode: 'legacy', replyCardMermaid: enabled,
    }]));
    const run = async (extra: Record<string, string>, auxiliary = false) => {
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', auxiliary ? 'auxiliary' : 'final',
        auxiliary ? 'Independent update' : content], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId, ...extra },
        timeout: 30_000,
      });
      const captured = (prefix: string) => String(result.stdout).split('\n')
        .filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length)).body);
      return { ...result, posts: captured('CAPTURE_REPLY='), queued: captured('CAPTURE_DURABLE=') };
    };
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify(key));
      configure(true);
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'codex', chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const { renderReplyMermaid } = await import('../src/im/lark/reply-mermaid.js');
      await renderReplyMermaid(content, {
        appId: key.larkAppId, dataDir, owns: () => true,
        render: async () => Buffer.from('89504e470d0a1a0a', 'hex'), upload: async () => 'img_v3_diagram',
      });
      if (scenario === 'durable') {
        const result = await run({ BOTMUX_COORDINATION_MODE: 'primary', BOTMUX_DAEMON_IPC_PORT: '7951', BOTMUX_TEST_DURABLE_SEND: '1' });
        expect(result.status, String(result.stderr)).toBe(0);
        expect(result.posts).toHaveLength(0);
        expect(result.queued).toHaveLength(1);
        expect(result.queued[0].content).toContain('![](img_v3_diagram)');
        expect(result.queued[0].content).not.toContain('bm_mermaid_');
        return;
      }
      const first = await run({ BOTMUX_TEST_DIAGRAM_FAULT: scenario });
      expect(first.status).not.toBe(0);
      // The provider gate can retry a lost ACK within the same process.
      const lost = first.posts.slice(scenario === 'lose-first' ? 0 : 1);
      expect(lost.length, String(first.stderr)).toBeGreaterThan(0);
      for (const post of lost) expect(post).toEqual(lost[0]);
      expect(first.posts[0].content).toContain('bm_mermaid_');
      const last = first.posts.at(-1);
      expect(last.uuid).toBeTruthy();
      expect(last.uuid).toBe(first.posts[0].uuid);
      expect(last.content).toContain('![](img_v3_diagram)');
      if (scenario === 'lose-fallback') expect(last.content).not.toContain('bm_mermaid_');
      configure(false); // Recovery must not depend on re-rendering or the current bot settings.
      const update = await run({}, true);
      expect(update.status, String(update.stderr)).toBe(0);
      expect(update.posts[0].content).toContain('Independent update');
      expect(update.posts[0].content).not.toContain('Private final');
      expect(update.posts[0].uuid).not.toBe(last.uuid);
      if (scenario === 'lose-first') {
        const rejected = await run({ BOTMUX_TEST_DIAGRAM_FAULT: 'reject' });
        expect(rejected.status).not.toBe(0);
        expect(rejected.posts).toEqual([last]); // a prior ambiguous send forbids changing layouts
      }
      const retry = await run({});
      expect(retry.status, String(retry.stderr)).toBe(0);
      expect(retry.posts).toEqual([last]);
      expect(ledger.read(key)?.publication).toBeUndefined();
    } finally { ledger.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it('replays a zero-width original when Mermaid width is enabled on retry', async () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'standalone-mermaid-zero-width-'));
    const dataDir = join(root, 'data');
    const content = '~~~mermaid\ngraph LR\nA --> B\n~~~';
    const ledger = new TurnSendLedger(dataDir);
    const configure = (replyCardMermaidMaxWidth: number) => writeFileSync(join(root, 'bots.json'), JSON.stringify([{
      larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'codex', replyCardMode: 'legacy',
      replyCardMermaid: true, replyCardMermaidMaxWidth,
    }]));
    const run = async (fault?: string) => runCaptureCli(['send', '--no-mention', '--response-kind', 'final', content], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
        BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
        ...(fault ? { BOTMUX_TEST_DIAGRAM_FAULT: fault } : {}) },
      timeout: 30_000,
    });
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify(key));
      configure(0);
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'codex', chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const { renderReplyMermaid } = await import('../src/im/lark/reply-mermaid.js');
      await renderReplyMermaid(content, {
        appId: key.larkAppId, dataDir, owns: () => true,
        render: async () => Buffer.from('89504e470d0a1a0a', 'hex'), upload: async () => 'img_v3_diagram',
      });
      const first = await run('lose-first');
      expect(first.status).not.toBe(0);
      const firstPosts = String(first.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)).body);
      expect(firstPosts.length).toBeGreaterThan(0);
      for (const post of firstPosts) expect(post).toEqual(firstPosts[0]);
      expect(firstPosts[0].content).not.toContain('bm_mermaid_');
      configure(360);
      const second = await run('reject');
      expect(second.status, String(second.stderr)).toBe(0);
      const secondPosts = String(second.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)).body);
      expect(secondPosts).toEqual([firstPosts[0]]);
    } finally { ledger.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it('fails closed when a retry disables Mermaid without a frozen original', async () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'standalone-mermaid-disabled-retry-'));
    const dataDir = join(root, 'data');
    const content = '~~~mermaid\ngraph LR\nA --> B\n~~~';
    const ledger = new TurnSendLedger(dataDir);
    const configure = (enabled: boolean) => writeFileSync(join(root, 'bots.json'), JSON.stringify([{
      larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'codex', replyCardMode: 'legacy',
      replyCardMermaid: enabled, replyCardMermaidMaxWidth: 0,
    }]));
    const run = async (fault?: string) => runCaptureCli(['send', '--no-mention', '--response-kind', 'final', content], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
        BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
        ...(fault ? { BOTMUX_TEST_DIAGRAM_FAULT: fault } : {}) },
      timeout: 30_000,
    });
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify(key));
      configure(true);
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'codex', chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const { renderReplyMermaid } = await import('../src/im/lark/reply-mermaid.js');
      await renderReplyMermaid(content, {
        appId: key.larkAppId, dataDir, owns: () => true,
        render: async () => Buffer.from('89504e470d0a1a0a', 'hex'), upload: async () => 'img_v3_diagram',
      });
      const first = await run('lose-first');
      expect(first.status).not.toBe(0);
      // Simulate an older in-flight publication that predates original freezing.
      const legacy = ledger.read(key)!;
      delete legacy.publication!.standaloneCard;
      writeFileSync(ledger.recordPath(key), JSON.stringify(legacy));
      configure(false);
      const second = await run('reject');
      expect(second.status).not.toBe(0);
      expect(String(second.stdout)).not.toContain('CAPTURE_REPLY=');
    } finally { ledger.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it.each([true, false])('keeps the original final text and renders only opted-in Mermaid cards (enabled=%s)', async enabled => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'reply-mermaid-'));
    const dataDir = join(root, 'data');
    const content = '~~~mermaid\ngraph LR\nA --> B\n~~~\n~~~mermaid\ngraph LR\nA --> C\n~~~';
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: key.sessionId, turnId: key.turnId }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'codex', replyCardMode: 'unified',
        ...(enabled ? { replyCardMermaid: true, replyCardMermaidMaxDiagrams: 1, replyCardMermaidMaxWidth: 420 } : {}),
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'codex', chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const store = new TurnReplyCardStore(dataDir);
      store.prepareSync(key, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root' });
      const { renderReplyMermaid } = await import('../src/im/lark/reply-mermaid.js');
      await renderReplyMermaid(content, {
        appId: key.larkAppId, dataDir, owns: () => true,
        render: async () => Buffer.from('89504e470d0a1a0a', 'hex'), upload: async () => 'img_v3_diagram',
      });
      for (const kind of ['progress', 'final']) {
        const result = await runCaptureCli(['send', '--no-mention', '--response-kind', kind, content], {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
            BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId },
          timeout: 30_000,
        });
        expect(result.status, String(result.stderr)).toBe(0);
        const record = store.read(key)!;
        if (kind === 'progress') {
          expect(record.progress).toContain(content);
          expect(record.finalCard).toBeUndefined();
        } else {
          expect(record.finalText).toBe(content);
          expect(record.finalCard?.includes('img_v3_diagram')).toBe(enabled);
          expect(record.finalCard).toContain('A --> C');
          if (enabled) expect(JSON.parse(record.finalCard!).body.elements).toContainEqual(expect.objectContaining({
            tag: 'column_set', flex_mode: 'none', columns: [expect.objectContaining({
              width: '420px', elements: [{ tag: 'markdown', content: '![](img_v3_diagram)' }],
            })],
          }));
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([true, false])('returns one remote progress and final receipt with cotEnabled=%s', async cotEnabled => {
    const root = mkdtempSync(join(tmpdir(), 'remote-reply-'));
    const dataDir = join(root, 'data');
    const cliId = 'remote-runner';
    try {
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId, replyCardMode: 'unified', replyCardNativeCot: true, cotEnabled,
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId, pid: process.pid, chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const store = new TurnReplyCardStore(dataDir);
      store.prepareSync(key, { mode: 'unified', nativeCot: true, chatId: 'oc_test', rootId: 'om_root' });
      const send = async (kind: string, text: string) => {
        const result = await runCaptureCli([
          'send', '--remote-runner-outbound', '--session-id', key.sessionId, '--no-mention', '--response-kind', kind, text,
        ], {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
            BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
            BOTMUX_HOST_RELAY_AUTHORIZED: '1', BOTMUX_DAEMON_IPC_PORT: '49501',
            BOTMUX_TEST_NATIVE_COT_BARRIER: cotEnabled ? 'ready' : 'ready-hidden' },
          timeout: 45_000,
        });
        expect(result.status, String(result.stderr)).toBe(0);
        return String(result.stdout);
      };
      const progress = await send('progress', 'Checking totals');
      const record = store.read(key)!;
      expect(record.messageId).toBeTruthy();
      expect(progress).toContain(JSON.stringify(record.messageId));
      expect(record.nativeCotVisible).toBeFalsy();
      if (cotEnabled) expect(record.nativeCotHandedBack).toBe(true);
      expect(record.lastCard).not.toContain('"stop_turn"');
      const final = await send('final', '12 records');
      expect(final).toContain(JSON.stringify(record.messageId));
      expect(store.read(key)).toMatchObject({ messageId: record.messageId, finalDelivered: true });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 100_000);

  it.each(['codex', 'codex-app', 'traex'])('keeps the latest %s progress visible across direct progress sends', async cliId => {
    const root = mkdtempSync(join(tmpdir(), 'codex-direct-summary-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify(key));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId, replyCardMode: 'unified', taskProgressInCard: true,
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId, chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const store = new TurnReplyCardStore(dataDir);
      await store.prepare(key, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root' });
      for (const text of ['isolated the issue', 'running checks']) {
        const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'progress', text], {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
            BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId },
          timeout: 30_000,
        });
        expect(result.status, String(result.stderr)).toBe(0);
        if (cliId === 'codex-app') expect(String(result.stderr)).not.toContain('--response-kind final');
      }
      const card = JSON.parse(store.read(key)!.lastCard!);
      const visible = card.body.elements.filter((e: any) => e.expanded !== false);
      expect(JSON.stringify(visible)).toContain('running checks');
      expect(JSON.stringify(visible)).not.toContain('isolated the issue');
      expect(store.read(key)!.lastCard).toContain('isolated the issue');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 75_000);

  it.concurrent.each([
    { cliId: 'traex', timing: 'first', unified: true },
    { cliId: 'traex', timing: 'final', unified: true },
    { cliId: 'codex', timing: 'final', unified: true },
    { cliId: 'codex-app', timing: 'final', unified: true },
    { cliId: 'codex', timing: 'final', unified: true, notify: true },
    { cliId: 'claude-code', timing: 'final', unified: false },
  ])('keeps a bare send as progress and attaches Oncall to the final answer ($cliId/$timing/$unified notify=$notify)', async ({ cliId, timing, unified, notify }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-kind-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: key.sessionId, turnId: key.turnId }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId,
        replyCardMode: unified ? 'unified' : 'legacy', cotEnabled: false, replyCardNativeCot: true,
        oncallGroup: { enabled: true, chatIds: ['oc_test'], button: { timing, minTurns: 1 } },
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId, chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const store = new TurnReplyCardStore(dataDir);
      if (unified) await store.prepare(key, { mode: 'unified', nativeCot: true, chatId: 'oc_test', rootId: 'om_root' });
      const send = (kind?: string) => runCaptureCli(['send',
        ...(kind === 'final' && notify ? ['--mention', 'ou_cfd751381de9686a255c242a0bc3e160:First', '--mention', 'ou_1367f33ee36907e7bac05391b726d068:Second'] : ['--no-mention']),
        ...(kind ? ['--response-kind', kind] : []), 'A complete answer.'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_DAEMON_IPC_PORT: '49501', BOTMUX_TEST_NATIVE_COT_BARRIER: 'ready' },
        timeout: 30_000,
      });
      const unclassified = await send();
      expect(unclassified.status, String(unclassified.stderr)).toBe(0);
      if (!unified || timing === 'first') expect(String(unclassified.stdout)).toContain('CAPTURE_REPLY=');
      else {
        expect(String(unclassified.stdout)).not.toContain('CAPTURE_REPLY=');
        expect(String(unclassified.stdout)).toContain('"delivered":false');
        if (cliId === 'codex-app') expect(String(unclassified.stderr)).not.toContain('--response-kind final');
        else expect(String(unclassified.stderr)).toContain('--response-kind final');
      }
      if (!unified) return;
      expect(store.read(key)).toMatchObject({ progress: ['A complete answer.'] });
      expect(store.read(key)?.finalCard).toBeUndefined();
      const final = await send('final');
      expect(final.status, String(final.stderr)).toBe(0);
      await store.update(key, { kind: 'terminal', phase: 'completed' }, {
        beforeEffect: () => {}, isWithdrawn: () => false,
        send: async () => { throw new Error('terminal must reuse the published answer'); }, patch: async () => {},
        render: record => {
          const raw = buildTurnReplyCard(record, { showProcess: false, showToolResults: false, canStop: false });
          return notify ? attachOncallGroupButton(raw, { enabled: true, chatIds: ['oc_test'], button: { timing, minTurns: 1 } },
            'oc_test', 'group', { appId: key.larkAppId, sessionId: key.sessionId, questionId: key.turnId, phase: 'final' }) : raw;
        },
      });
      const record = store.read(key)!;
      if (notify) {
        const captures = String(final.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='));
        expect(captures).toHaveLength(1);
        expect(captures[0]).toContain('ou_cfd751381de9686a255c242a0bc3e160');
        expect(captures[0]).toContain('ou_1367f33ee36907e7bac05391b726d068');
        expect(captures[0]).toContain('A complete answer.');
        expect(record.phase).toBe('completed');
        expect(record.messageId).toBeUndefined();
        expect(record.externalFinal).toBe(true);
        return;
      }
      expect(record.finalDelivered).toBe(true);
      expect(record.finalSource).toBe('explicit');
      const card = JSON.parse(record.lastCard!);
      expect(card.body.elements.some((element: any) => element.element_id === 'botmux_turn_status')).toBe(false);
      expect(record.lastCard).toContain('A complete answer.');
      expect(record.lastCard).toContain('oncall_group_create');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 35_000);

  it.concurrent.each([
    { barrier: 'ready', visible: true },
    { barrier: 'ready-hidden', visible: false },
    { barrier: 'ready-legacy', visible: false },
  ])('lets only a live native thinking display take over bare progress ($barrier)', async ({ barrier, visible }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-native-visible-cli-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: key.sessionId, turnId: key.turnId }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{ larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'codex', replyCardMode: 'unified', replyCardNativeCot: true }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'codex', larkAppId: key.larkAppId, chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const store = new TurnReplyCardStore(dataDir);
      store.prepareSync(key, { mode: 'unified', nativeCot: true, chatId: 'oc_test', rootId: 'om_root' });
      const result = await runCaptureCli(['send', '--no-mention', 'Still checking the logs'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_DAEMON_IPC_PORT: '49501', BOTMUX_TEST_NATIVE_COT_BARRIER: barrier },
        timeout: 30_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const stdout = String(result.stdout);
      expect(stdout).toContain('CAPTURE_NATIVE_READY');
      const record = store.read(key)!;
      expect(record).toMatchObject({ nativeCotReady: true, progress: ['Still checking the logs'] });
      if (visible) {
        expect(stdout).not.toContain('CAPTURE_REPLY=');
        expect(stdout).toContain('"delivered":false');
        expect(record).toMatchObject({ nativeCotVisible: true });
        expect(record.messageId).toBeUndefined();
      } else {
        expect(stdout.split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))).toHaveLength(1);
        expect(record.nativeCotVisible).toBeUndefined();
        expect(record.messageId).toBeTruthy();
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 35_000);

  it.concurrent('marks only a final in this conversation as closing the turn, and completes a lost mark on retry', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-external-final-cli-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: key.sessionId, turnId: key.turnId }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{ larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'codex', replyCardMode: 'unified', replyCardNativeCot: true }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'codex', larkAppId: key.larkAppId, chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const store = new TurnReplyCardStore(dataDir);
      const topLevelTurn = key;
      const notifyTurn = { ...key, turnId: 'om_turn_notify' };
      for (const turn of [topLevelTurn, notifyTurn]) store.prepareSync(turn, { mode: 'unified', nativeCot: true, chatId: 'oc_test', rootId: 'om_root' });
      const sendFinal = (turnId: string, ...args: string[]) => {
        writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: key.sessionId, turnId }));
        return runCaptureCli(['send', ...args, '--response-kind', 'final', 'Answer for everyone'], {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
            BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
            BOTMUX_DAEMON_IPC_PORT: '49501', BOTMUX_TEST_NATIVE_COT_BARRIER: 'ready' },
          timeout: 30_000,
        });
      };
      // A final posted at the group's top level leaves this topic without a closing message.
      const elsewhere = await sendFinal(topLevelTurn.turnId, '--no-mention', '--top-level');
      expect(elsewhere.status, String(elsewhere.stderr)).toBe(0);
      expect(String(elsewhere.stdout)).toContain('CAPTURE_REPLY=');
      expect(store.read(topLevelTurn)?.externalFinal).toBeUndefined();
      // A final that notifies others stays in this topic and closes the turn.
      const first = await sendFinal(notifyTurn.turnId, '--mention', 'ou_cfd751381de9686a255c242a0bc3e160:First');
      expect(first.status, String(first.stderr)).toBe(0);
      expect(String(first.stdout)).toContain('CAPTURE_REPLY=');
      expect(store.read(notifyTurn)?.externalFinal).toBe(true);
      // The mark is lost after delivery; the model retries the same final.
      const notifyPath = join(store.directory, `${store.id(notifyTurn)}.json`);
      const lost = JSON.parse(readFileSync(notifyPath, 'utf8'));
      delete lost.externalFinal;
      writeFileSync(notifyPath, JSON.stringify(lost));
      const retry = await sendFinal(notifyTurn.turnId, '--mention', 'ou_cfd751381de9686a255c242a0bc3e160:First');
      expect(retry.status, String(retry.stderr)).toBe(0);
      expect(String(retry.stdout)).toContain('"replayed":true');
      expect(String(retry.stdout)).not.toContain('CAPTURE_REPLY=');
      expect(store.read(notifyTurn)?.externalFinal).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 70_000);

  it.concurrent.each(['ready', 'denied'])('waits for the native thinking barrier before its first answer (%s)', async barrier => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-native-order-cli-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: key.sessionId, turnId: key.turnId }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{ larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'codex', replyCardMode: 'unified' }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'codex', larkAppId: key.larkAppId, chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      await new TurnReplyCardStore(dataDir).prepare(key, { mode: 'unified', nativeCot: true, chatId: 'oc_test', rootId: 'om_root' });
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', 'Ordered answer'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_DAEMON_IPC_PORT: '49501', BOTMUX_TEST_NATIVE_COT_BARRIER: barrier },
        timeout: 30_000,
      });
      const lines = String(result.stdout).split('\n');
      expect(lines.indexOf('CAPTURE_NATIVE_READY')).toBeGreaterThanOrEqual(0);
      if (barrier === 'ready') {
        expect(result.status, String(result.stderr)).toBe(0);
        expect(lines.findIndex(line => line.startsWith('CAPTURE_REPLY='))).toBeGreaterThan(lines.indexOf('CAPTURE_NATIVE_READY'));
      } else {
        expect(result.status).not.toBe(0);
        expect(lines.some(line => line.startsWith('CAPTURE_REPLY='))).toBe(false);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.concurrent.each([
    {
      name: 'Pi current-session --mention',
      cliId: 'pi',
      sendArgs: ['--mention', 'ou_0dc192ebacc934fda39c86a13fb33369:ReviewBot'],
      deliveryKind: 'current_session_send',
    },
    {
      name: 'Grok top-level detour',
      cliId: 'grok',
      sendArgs: ['--no-mention', '--top-level'],
      deliveryKind: 'detoured_send',
    },
  ].flatMap(scenario => (['progress', 'final', 'auxiliary'] as const)
    .map(responseKind => ({ ...scenario, responseKind }))))(
    'records $name/$responseKind and only treats final as completed delivery',
    async ({ cliId, sendArgs, deliveryKind, responseKind }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-visible-reply-marker-'));
    const dataDir = join(root, 'data');
    const turnId = `om_${cliId}_visible_reply`;
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: key.sessionId,
        turnId,
      }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId,
        larkAppSecret: 'test-secret',
        cliId,
        replyCardMode: 'legacy',
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        sessionId: key.sessionId,
        status: 'active',
        cliId,
        larkAppId: key.larkAppId,
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        scope: 'thread',
        chatType: 'group',
        workingDir: root,
      } });
      const result = await runCaptureCli(
        ['send', ...sendArgs,
          // A bare send defaults to progress; it must not mask missing final delivery.
          ...(responseKind === 'progress' ? [] : ['--response-kind', responseKind]),
          'Visible result already delivered.'],
        {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: {
            PATH: process.env.PATH,
            HOME: root,
            SESSION_DATA_DIR: dataDir,
            BOTS_CONFIG: join(root, 'bots.json'),
            BOTMUX_SESSION_ID: key.sessionId,
            BOTMUX_LARK_APP_ID: key.larkAppId,
          },
          timeout: 30_000,
        },
      );
      expect(result.status, String(result.stderr)).toBe(0);
      const markerPath = join(dataDir, 'turn-sends', `${key.sessionId}.jsonl`);
      const markers = readFileSync(markerPath, 'utf8').trim().split('\n')
        .map(line => JSON.parse(line) as BridgeSendMarker);
      expect(markers).toHaveLength(1);
      expect(markers[0]).toMatchObject({
        sessionId: key.sessionId,
        turnId,
        deliveryKind,
        targetChatId: 'oc_test',
        messageId: 'om_separate_message',
        responseKind,
      });
      expect(shouldEmitEmptyCompletedBridgeFallback({
        sessionId: key.sessionId,
        turnId,
        markTimeMs: undefined,
        isLocal: false,
        finalText: '',
        terminalStatus: 'completed',
      }, undefined, markers, false)).toBe(responseKind !== 'final');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 35_000);

  it.concurrent.each([
    ['table', '| A | B |\n| --- | --- |\n| 1 | 2 |', 'table'],
    ['image', '![Preview](img_v3_footer_test)', 'column_set'],
    ['chart', '```vega-lite\n{"data":{"values":[{"d":"a","v":1}]},"mark":"bar","encoding":{"x":{"field":"d"},"y":{"field":"v"}}}\n```', 'chart'],
    ['titled chart', '```vega-lite\n{"title":"Sales","data":{"values":[{"d":"a","v":1}]},"mark":"bar","encoding":{"x":{"field":"d"},"y":{"field":"v"}}}\n```', 'chart'],
  ])('keeps a pure %s final free of Footer while retaining group-context purpose', async (_kind, content, tag) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-footer-carrier-'));
    const dataDir = join(root, 'data');
    try {
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: 'codex',
        replyCardMode: 'legacy', replyFooterEnabled: false,
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        sessionId: key.sessionId, status: 'active', cliId: 'codex', larkAppId: key.larkAppId,
        chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', '--image-mode', 'medium', content], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId },
        timeout: 30_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const captured = String(result.stdout).split('\n').find(line => line.startsWith('CAPTURE_REPLY='));
      expect(captured).toBeDefined();
      const raw = JSON.parse(captured!.slice('CAPTURE_REPLY='.length)).body.content;
      const card = JSON.parse(raw);
      expect(card.body.elements.map((element: any) => element.tag)).toEqual([tag]);
      expect(raw).not.toContain('botmux_reply_footer');
      const projected = projectGroupContextCard(raw);
      expect(projected?.kind).toBe('conversation');
      if (projected?.kind !== 'conversation') throw new Error('Missing group-context message purpose');
      expect(projected.turnReply).toBe(false);
      expect(projected.content).not.toContain('\u2063');
      if (_kind === 'image') expect(projected.content).toContain('img_v3_footer_test');
      else if (tag === 'chart') {
        expect(card.body.elements[0].chart_spec.data.values).toEqual([{ d: 'a', v: 1 }]);
        expect(projected.content).toContain('"c1":1');
      } else expect(projected.content).toContain('"c0":"1"');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.concurrent.each<{ cliId: string; configuredCliId: string; frozenCliId?: string; mode?: 'legacy' | 'unified'; layout?: 'result'; footerOff?: boolean }>([
    { cliId: 'codex', configuredCliId: 'codex', footerOff: true },
    { cliId: 'claude-code', configuredCliId: 'claude-code', footerOff: true },
    { cliId: 'codex', configuredCliId: 'codex', mode: 'unified', footerOff: true },
    { cliId: 'cursor', configuredCliId: 'cursor' },
    { cliId: 'minimax', configuredCliId: 'minimax' },
    { cliId: 'codex', configuredCliId: 'codex' },
    { cliId: 'traex', configuredCliId: 'traex' },
    { cliId: 'claude-code', configuredCliId: 'claude-code' },
    { cliId: 'codex', configuredCliId: 'codex', layout: 'result' },
    { cliId: 'codex', configuredCliId: 'minimax' },
    { cliId: 'minimax', configuredCliId: 'codex' },
    { cliId: 'minimax', configuredCliId: 'minimax', frozenCliId: 'codex' },
    { cliId: 'codex', configuredCliId: 'codex', frozenCliId: 'minimax' },
    ...['minimax', 'traex', 'codex', 'claude-code'].map(cliId => ({ cliId, configuredCliId: cliId, mode: 'unified' as const })),
  ])('repairs reply fences for $cliId (default $configuredCliId, launch $frozenCliId, mode $mode, layout $layout)', async ({ cliId, configuredCliId, frozenCliId, mode = 'legacy', layout, footerOff }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-reply-markdown-'));
    const dataDir = join(root, 'data');
    const runtime = cliId === 'cursor'
      ? { model: 'claude-opus-5-5-high-fast' }
      : { model: 'selected-model', reasoningEffort: 'high' };
    const citation = '\uE200cite\uE202turn0search1\uE201';
    const title = layout ? [`# 依赖检查完成${citation}`, ''] : [];
    const content = [...title, '实际进程：```plain_text', '123 update', '└ 456 download', '```', '', '配置： ```JSON', '{\"workingDir\":\"/workspace\"}', '```', '', '执行： ```bash', 'echo ready', '```', '', '**请选择：**', '1. 保持下载', '2. 清理残留'].join('\n');
    try {
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: configuredCliId, replyCardMode: mode, ...(footerOff ? { replyFooterEnabled: false } : {}),
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        sessionId: key.sessionId, status: 'active', cliId, cliSessionId: 'native_reply', ...runtime,
        larkAppId: key.larkAppId, chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
        ...(frozenCliId ? { cliLaunchSnapshot: {
          version: 1, state: 'resolved', entryId: 'fixture', cliId: frozenCliId, cliRuntime: null,
          cliPathOverride: null, wrapperCli: null, model: null, reasoningEffort: null, launchShell: null, startupCommands: [],
        } } : {}),
      } });
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', ...(layout ? ['--layout', layout] : []), content], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId },
        timeout: 30_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const requests = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      expect(requests).toHaveLength(1);
      const card = JSON.parse(requests[0].body.content);
      const markdown = card.body.elements.filter((e: any) => e.tag === 'markdown').map((e: any) => e.content).join('\n');
      if (layout) {
        expect(card.header.title.content).toBe('结果 · 依赖检查完成');
        expect(markdown).not.toContain('# 依赖检查完成');
      }
      const code = new MarkdownIt().parse(markdown, {}).find(token => token.type === 'fence')!;
      expect(code.content).toBe('123 update\n└ 456 download\n');
      const blocks = new MarkdownIt().parse(markdown, {}).filter(token => token.type === 'fence');
      expect(blocks.map(b => b.info.toLowerCase())).toEqual(['plain_text', 'json', 'bash']);
      expect(blocks[2].content).toBe('echo ready\n');
      expect(markdown).toContain('**请选择：**');
      const footer = card.body.elements.find((e: any) => e.element_id === 'botmux_reply_footer');
      if (footerOff) {
        expect(footer).toBeUndefined();
        expect(card.body.elements.some((e: any) => e.tag === 'hr')).toBe(false);
      } else {
        expect(footer.content).toContain(`**${runtime.model}**`);
        if (runtime.reasoningEffort) expect(footer.content).toContain('high');
      }
      const store = openDatabaseSyncOrThrow(join(dataDir, 'session-stores', key.larkAppId, 'sessions.db'), { readOnly: true });
      try {
        const row = store.prepare('SELECT row FROM sessions WHERE session_id = ?').get(key.sessionId) as { row: string };
        expect(JSON.parse(row.row).cliId).toBe(cliId);
      } finally { store.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    // The sending turn (the marker's) is not the recorded input, as in an
    // automatic recovery turn, or in a running turn once a follow-up typed into
    // it was recorded: the button carries the recorded input.
    { case: 'its own session carries the recorded input, not the sending turn', sessionId: key.sessionId,
      source: { lastCliInputTurnId: 'om_recorded_input' }, stamp: 'om_recorded_input' },
    { case: 'a session restored without a recorded input falls back to the current reply turn', sessionId: key.sessionId,
      source: { currentReplyTarget: { rootMessageId: 'om_root', turnId: 'om_reply_turn', updatedAt: '2026-12-09T00:00:00.000Z' } },
      stamp: 'om_reply_turn' },
    { case: 'a card sent into another session carries none', sessionId: 'sid_other',
      source: { lastCliInputTurnId: 'om_recorded_input' }, stamp: undefined },
  ])('voice summary button: $case', async ({ sessionId, source, stamp }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-voice-button-turn-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: key.sessionId, turnId: key.turnId }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'legacy',
        voice: { engine: 'openai', openai: { baseUrl: 'https://tts.example.test/v1', model: 'test' } },
      }]));
      const row = (id: string, rootMessageId: string) => ({
        ...key, sessionId: id, status: 'active', cliId: 'claude-code', chatId: 'oc_test', rootMessageId,
        scope: 'thread', chatType: 'group', workingDir: root, ...source,
      });
      seedPersistedSessionRows(dataDir, key.larkAppId, {
        [key.sessionId]: row(key.sessionId, 'om_root'), sid_other: row('sid_other', 'om_other_root'),
      });
      const result = await runCaptureCli(['send', '--session-id', sessionId, '--no-mention', '--response-kind', 'final', 'A complete answer.'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId },
        timeout: 60_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const captured = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      expect(captured).toHaveLength(1);
      const voiceValues: Record<string, unknown>[] = [];
      const collect = (node: unknown): void => {
        if (Array.isArray(node)) { node.forEach(collect); return; }
        if (!node || typeof node !== 'object') return;
        const value = (node as { value?: Record<string, unknown> }).value;
        if (value?.action === 'voice_summary') voiceValues.push(value);
        Object.values(node).forEach(collect);
      };
      collect(JSON.parse(captured[0].body.content));
      // The card handler compares this stamp with the session's source at click
      // time to tell a card sent before a newer input from the latest reply.
      expect(voiceValues).toHaveLength(1);
      expect(voiceValues[0]).toMatchObject({ action: 'voice_summary', session_id: sessionId });
      expect(voiceValues[0].source_turn_id).toBe(stamp);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);

  it.each([
    { after: 0, shown: true, apart: true },
    { after: undefined, shown: true, apart: false },
    // Asked 10 minutes ago.
    { after: 300_000, shown: true, apart: true },
    { after: 3_600_000, shown: true, apart: false },
    // Nothing on screen yet: the answer card itself is the new message.
    { after: 0, shown: false, apart: false },
    // Too big for one card: the attachment route of the card itself.
    { after: 0, shown: true, apart: false, answer: '长'.repeat(20_000) },
  ])('sends the final apart only when the question has waited long enough and a card is already on screen ($after/$shown)', async ({ after, shown, apart, answer = 'The answer' }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-final-apart-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify(key));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'claude-code', replyCardMode: 'unified', replyCardFinalAsNewMessageAfterMs: after,
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'claude-code', chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const store = new TurnReplyCardStore(dataDir);
      await store.prepare(key, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root' });
      if (shown) await store.update(key, { kind: 'start' }, {
        beforeEffect: () => {}, isWithdrawn: () => false, send: async () => 'om_shown', patch: async () => {},
        render: record => buildTurnReplyCard(record, presentation),
      });
      const recordPath = join(store.directory, `${store.id(key)}.json`);
      writeFileSync(recordPath, JSON.stringify({ ...store.read(key), createdAtMs: Date.now() - 600_000 }));
      const send = (kind: string, text: string) => runCaptureCli(['send', '--no-mention', '--response-kind', kind, text], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId },
        timeout: 60_000,
      });
      if (shown) {
        // Progress keeps updating the card either way.
        const progress = await send('progress', 'Still working');
        expect(progress.status, String(progress.stderr)).toBe(0);
        expect(store.read(key)!.lastCard).toContain('Still working');
      }
      const result = await send('final', answer);
      expect(result.status, String(result.stderr)).toBe(0);
      const sent = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='));
      const attached = answer !== 'The answer';
      expect(sent).toHaveLength(attached ? 2 : 1);
      if (attached) expect(sent[0]).toContain('"msg_type":"file"');
      expect(sent.at(-1)!.includes('"method":"PATCH"')).toBe(shown && !apart);
      const record = store.read(key)!;
      if (apart) {
        expect(sent[0]).toContain('The answer');
        expect(record).toMatchObject({ messageId: 'om_shown', externalFinal: true, answerApart: true });
        expect(record.finalCard).toBeUndefined();
        expect(record.lastCard).not.toContain('The answer');
      } else {
        expect(record).toMatchObject({ finalDelivered: true, finalText: answer });
        expect(record.externalFinal).toBeUndefined();
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 150_000);

  it.each([
    { after: 3_600_000, refused: 230031 },
    { after: 3_600_000, refused: 230099 },
    // Too big for a card: only its attachment goes out.
    { after: 3_600_000, refused: 230031, answer: '长'.repeat(20_000) },
    { after: 3_600_000, refused: 230099, answer: '长'.repeat(20_000) },
    // Not a verdict on this card: the send still fails, and may be retried.
    { after: 3_600_000, refused: 230002 },
    { after: undefined, refused: 230031 },
  ])('sends the final apart when Feishu refuses its card update for good ($after/$refused)', async ({ after, refused, answer }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-final-refused-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify(key));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'claude-code', replyCardMode: 'unified', replyCardFinalAsNewMessageAfterMs: after,
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'claude-code', chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const store = new TurnReplyCardStore(dataDir);
      await store.prepare(key, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root' });
      await store.update(key, { kind: 'start' }, {
        beforeEffect: () => {}, isWithdrawn: () => false, send: async () => 'om_shown', patch: async () => {},
        render: record => buildTurnReplyCard(record, presentation),
      });
      if (!answer) {
        // An attachment left by an earlier, different answer of this turn is not this one.
        writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify({
          ...store.read(key), finalText: 'an earlier, longer answer', overflowMessageId: 'om_earlier_file' }));
      }
      const send = (text = 'The answer') => runCaptureCli(['send', '--no-mention', '--response-kind', 'final', text], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_TEST_REFUSE_PATCH_CODE: String(refused), BOTMUX_TEST_DISTINCT_MESSAGE_IDS: '1', BOTMUX_TEST_CARD_SIZE_LIMIT: '1' },
        timeout: 60_000,
      });
      const messages = (result: Awaited<ReturnType<typeof send>>) => String(result.stdout).split('\n')
        .filter(line => line.startsWith('CAPTURE_REPLY=')).map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)))
        .map(({ method, body }) => body.msg_type ? `${method} ${body.msg_type}` : method);
      const result = await send(answer);
      if (after === undefined || refused === 230002) {
        expect(result.status).toBe(1);
        expect(messages(result)).toEqual(['PATCH']);
        return;
      }
      expect(result.status, String(result.stderr)).toBe(0);
      expect(messages(result)).toEqual(answer ? ['POST file', 'PATCH'] : ['PATCH', 'POST interactive']);
      if (answer) expect(String(result.stdout)).toContain('"messageId":"om_sent_1"');
      const record = store.read(key)!;
      expect(record.overflowMessageId).toBeUndefined();
      expect(record).toMatchObject({ messageId: 'om_shown', externalFinal: true });
      expect(record.finalCard).toBeUndefined();
      // The same send again reuses the message that went out.
      const again = await send(answer);
      expect(again.status, String(again.stderr)).toBe(0);
      expect(messages(again)).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 200_000);

  it('does not post a second answer when the daemon already sent the final apart and recorded its message id', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-final-daemon-apart-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify(key));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'claude-code',
        replyCardMode: 'unified', replyCardFinalAsNewMessageAfterMs: 0,
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'claude-code', chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const store = new TurnReplyCardStore(dataDir);
      await store.prepare(key, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root' });
      await store.update(key, { kind: 'start' }, {
        beforeEffect: () => {}, isWithdrawn: () => false, send: async () => 'om_shown', patch: async () => {},
        render: record => buildTurnReplyCard(record, presentation),
      });
      // The daemon's apart delivery closed the receipt and persisted the answer id.
      await store.noteExternalFinal(key, 'oc_test', true, 'om_daemon_answer', 'The answer');

      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', 'The answer'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId },
        timeout: 60_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const httpCalls = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='));
      expect(httpCalls).toEqual([]);
      expect(`${result.stdout}\n${result.stderr}`).toContain('om_daemon_answer');
      expect(store.read(key)?.externalFinalMessageId).toBe('om_daemon_answer');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 120_000);

  it('rejects a late final with different text, no legacy proof, an extra attachment, or changed mention', async () => {
    const requester = `ou_${'d'.repeat(32)}`;
    for (const { daemonText, attemptedText, withAttachment, changedMention } of [
      { daemonText: 'The answer', attemptedText: 'A different late answer', withAttachment: false, changedMention: false },
      { daemonText: undefined, attemptedText: 'The answer', withAttachment: false, changedMention: false },
      { daemonText: 'The answer', attemptedText: 'The answer', withAttachment: true, changedMention: false },
      { daemonText: 'The answer', attemptedText: 'The answer', withAttachment: false, changedMention: true },
    ]) {
      const root = mkdtempSync(join(tmpdir(), 'botmux-final-apart-proof-'));
      const dataDir = join(root, 'data');
      try {
        mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
        writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify(key));
        writeFileSync(join(root, 'bots.json'), JSON.stringify([{
          larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'claude-code',
          replyCardMode: 'unified', replyCardFinalAsNewMessageAfterMs: 0,
        }]));
        seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
          ...key, status: 'active', cliId: 'claude-code', chatId: 'oc_test', rootMessageId: 'om_root',
          scope: 'thread', chatType: 'group', workingDir: root,
          quoteTargetSenderOpenId: requester, quoteTargetSenderIsBot: false,
          turnReplyContexts: { [key.turnId]: { target: { mode: 'thread', rootMessageId: 'om_root' },
            sourceMessageId: key.turnId, replyTargetSenderOpenId: requester, replyTargetSenderIsBot: false } },
        } });
        const store = new TurnReplyCardStore(dataDir);
        await store.prepare(key, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root' });
        await store.update(key, { kind: 'start' }, {
          beforeEffect: () => {}, isWithdrawn: () => false, send: async () => 'om_shown', patch: async () => {},
          render: record => buildTurnReplyCard(record, presentation),
        });
        await store.noteExternalFinal(key, 'oc_test', true, 'om_daemon_answer', daemonText);
        const attachmentArgs = withAttachment ? ['--files', join(root, 'extra.md')] : [];
        if (withAttachment) writeFileSync(join(root, 'extra.md'), 'additional attachment');
        const result = await runCaptureCli(['send', ...(changedMention ? ['--mention', requester] : ['--no-mention']), '--response-kind', 'final', ...attachmentArgs, attemptedText], {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
            BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId },
          timeout: 60_000,
        });
        expect(result.status, String(result.stderr)).not.toBe(0);
        expect(String(result.stdout)).not.toContain('CAPTURE_REPLY=');
        expect(String(result.stderr)).toContain('--response-kind auxiliary');
        expect(store.read(key)?.externalFinalMessageId).toBe('om_daemon_answer');
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  }, 120_000);

  it('keeps an uncertain final on the original card when a retry says it is expired', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-final-uncertain-expired-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify(key));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'claude-code',
        replyCardMode: 'unified', replyCardFinalAsNewMessageAfterMs: 3_600_000,
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'claude-code', chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const store = new TurnReplyCardStore(dataDir);
      await store.prepare(key, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root' });
      await store.update(key, { kind: 'start' }, {
        beforeEffect: () => {}, isWithdrawn: () => false, send: async () => 'om_shown', patch: async () => {},
        render: record => buildTurnReplyCard(record, presentation),
      });
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', 'The answer'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_LARK_GATE_RETRY_BASE_MS: '1', BOTMUX_LARK_QPS: '100000',
          BOTMUX_TEST_DROP_FIRST_PATCH: '1', BOTMUX_TEST_REFUSE_PATCH_CODE: '230031' },
        timeout: 60_000,
      });
      expect(result.status, String(result.stderr)).not.toBe(0);
      const calls = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='));
      expect(calls).toHaveLength(2);
      expect(calls.every(line => line.includes('"method":"PATCH"') && line.includes('The answer'))).toBe(true);
      expect(store.read(key)).toMatchObject({
        finalText: 'The answer', finalSource: 'explicit',
        pendingPatch: { final: true }, publishPending: true,
      });
      expect(store.read(key)?.externalFinal).toBeUndefined();
      expect(store.read(key)?.answerApart).toBeUndefined();

      // A new process no longer has the first error's in-memory marker. The
      // persisted final PATCH must still prevent a clean 230031 from duplicating it.
      const retry = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', 'The answer'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_LARK_GATE_RETRY_BASE_MS: '1', BOTMUX_LARK_QPS: '100000', BOTMUX_TEST_REFUSE_PATCH_CODE: '230031' },
        timeout: 60_000,
      });
      expect(retry.status, String(retry.stderr)).not.toBe(0);
      const retryCalls = String(retry.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='));
      expect(retryCalls).toHaveLength(1);
      expect(retryCalls[0]).toContain('"method":"PATCH"');
      expect(store.read(key)).toMatchObject({ finalText: 'The answer', pendingPatch: { final: true } });
      expect(store.read(key)?.answerApart).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 120_000);

  it('keeps a CLI-apart final fenced after the completed ledger is pruned', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-cli-apart-retention-'));
    const dataDir = join(root, 'data');
    const requester = `ou_${'m'.repeat(32)}`;
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify(key));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'claude-code',
        replyCardMode: 'unified', replyCardFinalAsNewMessageAfterMs: 0,
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'claude-code', chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
        quoteTargetSenderOpenId: requester, quoteTargetSenderIsBot: false,
        turnReplyContexts: { [key.turnId]: { target: { mode: 'thread', rootMessageId: 'om_root' },
          sourceMessageId: key.turnId, replyTargetSenderOpenId: requester, replyTargetSenderIsBot: false } },
      } });
      const store = new TurnReplyCardStore(dataDir);
      await store.prepare(key, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root' });
      await store.update(key, { kind: 'start' }, {
        beforeEffect: () => {}, isWithdrawn: () => false, send: async () => 'om_shown', patch: async () => {},
        render: record => buildTurnReplyCard(record, presentation),
      });
      const run = (text: string, extra: string[] = [], addressing = ['--mention', requester]) => runCaptureCli([
        'send', ...addressing, '--response-kind', 'final', ...extra, text,
      ], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_TEST_DISTINCT_MESSAGE_IDS: '1' },
        timeout: 60_000,
      });
      const first = await run('The answer');
      expect(first.status, String(first.stderr)).toBe(0);
      expect(String(first.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))).toHaveLength(1);
      const receipt = store.read(key)!;
      expect(receipt).toMatchObject({
        externalFinal: true, answerApart: true,
        externalFinalTextHash: replyCardFinalTextHash('The answer'),
      });
      expect(receipt.externalFinalMessageId).toBeTruthy();
      expect(receipt.externalFinalSentAtMs).toBeTruthy();
      expect(receipt.externalFinalRequestHash).toMatch(/^[a-f0-9]{64}$/);

      await pruneCompletedFinalForTest(dataDir, key);
      const replay = await run('The answer');
      expect(replay.status, String(replay.stderr)).toBe(0);
      expect(String(replay.stdout)).not.toContain('CAPTURE_REPLY=');
      expect(new TurnSendLedger(dataDir).read(key)?.final?.messageId).toBe(receipt.externalFinalMessageId);

      const different = await run('A different late answer');
      expect(different.status, String(different.stderr)).not.toBe(0);
      expect(String(different.stdout)).not.toContain('CAPTURE_REPLY=');
      const withoutMention = await run('The answer', [], ['--no-mention']);
      expect(withoutMention.status, String(withoutMention.stderr)).not.toBe(0);
      expect(String(withoutMention.stdout)).not.toContain('CAPTURE_REPLY=');
      const attachment = join(root, 'extra.md');
      writeFileSync(attachment, 'additional attachment');
      const withAttachment = await run('The answer', ['--files', attachment]);
      expect(withAttachment.status, String(withAttachment.stderr)).not.toBe(0);
      expect(String(withAttachment.stdout)).not.toContain('CAPTURE_REPLY=');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 120_000);

  it('restores a pruned apart ledger and completes queued-turn handoff on repeated replay', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-apart-replay-transition-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      const markerPath = join(dataDir, '.botmux-cli-pids', String(process.pid));
      writeFileSync(markerPath, JSON.stringify({ ...key, queuedTurns: [{ turnId: 'om_turn_2' }] }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'claude-code',
        replyCardMode: 'unified', replyCardFinalAsNewMessageAfterMs: 0,
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'claude-code', chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const store = new TurnReplyCardStore(dataDir);
      await store.prepare(key, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root' });
      await store.update(key, { kind: 'start' }, {
        beforeEffect: () => {}, isWithdrawn: () => false, send: async () => 'om_shown', patch: async () => {},
        render: record => buildTurnReplyCard(record, presentation),
      });
      await store.noteExternalFinal(key, 'oc_test', true, 'om_daemon_answer', 'The answer');
      const receiptPath = join(store.directory, `${store.id(key)}.json`);
      writeFileSync(receiptPath, JSON.stringify({ ...store.read(key),
        externalFinalSentAtMs: Date.now() - TURN_SEND_LEDGER_COMPLETED_RETENTION_MS - 1 }));
      const ledger = new TurnSendLedger(dataDir);
      await ledger.execute(key, 'final', 'daemon native output identity', async () => 'om_daemon_answer');
      await pruneCompletedFinalForTest(dataDir, key);

      const retry = () => runCaptureCli(['send', '--no-mention', '--response-kind', 'final', 'The answer'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_TEST_PRUNE_AFTER_RESTORE: '1' },
        timeout: 60_000,
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await retry();
        expect(result.status, String(result.stderr)).toBe(0);
        expect(String(result.stdout)).not.toContain('CAPTURE_REPLY=');
        expect(JSON.parse(readFileSync(markerPath, 'utf8')).turnId).toBe('om_turn_2');
        const restored = new TurnSendLedger(dataDir).read(key)?.final;
        expect(restored?.messageId).toBe('om_daemon_answer');
        expect(restored?.restoredAtMs).toBeGreaterThan(restored?.sentAtMs ?? 0);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 120_000);

  it('sends a Claude answer card with only the steps of its own turn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'claude-send-progress-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify(key));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'claude-code', replyCardMode: 'unified', taskProgressInCard: true,
      }]));
      const cliSessionId = '01234567-89ab-4def-8123-456789abcdef';
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'claude-code', cliSessionId, chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: '/repo',
      } });
      const store = new TurnReplyCardStore(dataDir);
      await store.prepare(key, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root' });
      const projects = join(root, '.claude', 'projects', '-repo');
      mkdirSync(projects, { recursive: true });
      const admitted = store.read(key)!.createdAtMs;
      const plan = (at: number, count: number, done: number) => JSON.stringify({
        type: 'assistant', timestamp: new Date(at).toISOString(), message: { content: [{ type: 'tool_use', id: 't', name: 'TodoWrite',
          input: { todos: Array.from({ length: count }, (_, i) => ({ content: `step${i}`, status: i < done ? 'completed' : 'pending' })) } }] },
      });
      writeFileSync(join(projects, `${cliSessionId}.jsonl`), `${plan(admitted - 60_000, 4, 4)}\n${plan(admitted + 1, 7, 5)}\n`);
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', 'Answer'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId },
        timeout: 60_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const card = store.read(key)!.lastCard!;
      expect(card).toContain('1/3');
      expect(card).not.toContain('step0');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 75_000);

  it('applies modelDisplayNames and the short session ID on the no-daemon send fallback footer', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-footer-display-name-'));
    const dataDir = join(root, 'data');
    try {
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: 'codex',
        modelDisplayNames: { 'selected-model': 'Readable Model' }, replyFooterSession: true,
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        sessionId: key.sessionId, status: 'active', cliId: 'codex', cliSessionId: 'native_reply',
        model: 'selected-model', reasoningEffort: 'high',
        larkAppId: key.larkAppId, chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', 'Answer with a mapped model label'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId },
        timeout: 60_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const captured = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      expect(captured).toHaveLength(1);
      const card = JSON.parse(captured[0].body.content);
      const footer = card.body.elements.find((e: any) => e.element_id === 'botmux_reply_footer');
      expect(footer.content).toContain(`sid: ${key.sessionId.slice(0, 8)}`);
      const footerText = String(footer.content).replace(/ /g, ' ');
      expect(footerText).toContain('**Readable Model**');
      expect(footerText).not.toContain('**selected-model**');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);

  it.concurrent.each<{
    cliId: string; args: string[]; senderIsBot: boolean | undefined; merged: boolean;
    sandbox?: boolean; sandboxEnv?: NodeJS.ProcessEnv; reserveCard?: boolean; oncall?: boolean;
    responseKind?: 'progress' | 'final' | 'auxiliary' | null;
  }>([
    { cliId: 'claude-code', args: ['--mention-back'], senderIsBot: false, merged: true },
    { cliId: 'codex', args: ['--mention-back'], senderIsBot: false, merged: true },
    { cliId: 'grok', args: ['--mention-back'], senderIsBot: false, merged: true },
    { cliId: 'traex', args: ['--mention-back'], senderIsBot: false, merged: true },
    { cliId: 'traex', args: ['--no-mention'], senderIsBot: false, merged: true, responseKind: 'progress' },
    { cliId: 'traex', args: ['--no-mention'], senderIsBot: false, merged: false, sandbox: true },
    { cliId: 'traex', args: ['--mention', 'ou_bbb8a7001a23792d9ecee879da159939'], senderIsBot: false, merged: false },
    { cliId: 'pi', args: ['--mention-back'], senderIsBot: false, merged: true },
    { cliId: 'pi', args: ['--no-mention'], senderIsBot: false, merged: true, responseKind: 'progress' },
    { cliId: 'pi', args: ['--no-mention'], senderIsBot: false, merged: false, sandbox: true },
    { cliId: 'pi', args: ['--mention', 'ou_bbb8a7001a23792d9ecee879da159939'], senderIsBot: false, merged: false },
    { cliId: 'grok', args: ['--no-mention'], senderIsBot: false, merged: true, responseKind: 'progress' },
    { cliId: 'grok', args: ['--no-mention'], senderIsBot: false, merged: false, sandbox: true },
    { cliId: 'claude-code', args: ['--mention', 'ou_f0b80d752021feb176cb5e31b597c7dd'], senderIsBot: false, merged: true },
    { cliId: 'claude-code', args: ['--no-mention'], senderIsBot: false, merged: true },
    { cliId: 'claude-code', args: ['--mention', 'ou_bbb8a7001a23792d9ecee879da159939'], senderIsBot: false, merged: false },
    { cliId: 'claude-code', args: ['--mention-back'], senderIsBot: true, merged: false },
    { cliId: 'claude-code', args: ['--mention-back'], senderIsBot: undefined, merged: false },
    { cliId: 'claude-code', args: ['--no-mention'], senderIsBot: false, merged: false, sandbox: true },
    { cliId: 'codex', args: ['--no-mention'], senderIsBot: false, merged: false, sandbox: true },
    { cliId: 'claude-code', args: ['--no-mention'], senderIsBot: false, merged: false, sandboxEnv: { BOTMUX_READ_ISOLATION: '1' } },
    { cliId: 'codex', args: ['--no-mention'], senderIsBot: false, merged: false, sandboxEnv: { BOTMUX_SANDBOX: '1' } },
    { cliId: 'codex', args: ['--no-mention'], senderIsBot: false, merged: false, sandboxEnv: { BOTMUX_SANDBOX: 'oncall' } },
    { cliId: 'claude-code', args: ['--no-mention'], senderIsBot: false, merged: false, sandboxEnv: { BOTMUX_SANDBOX: 'scratch' } },
    { cliId: 'claude-code', args: ['--no-mention'], senderIsBot: false, merged: false, sandbox: true, reserveCard: false },
    { cliId: 'claude-code', args: ['--no-mention'], senderIsBot: false, merged: true, oncall: true },
    { cliId: 'codex', args: ['--no-mention'], senderIsBot: false, merged: true, oncall: true },
    { cliId: 'claude-code', args: ['--mention', 'ou_bbb8a7001a23792d9ecee879da159939'], senderIsBot: false, merged: false, oncall: true },
    { cliId: 'claude-code', args: ['--no-mention'], senderIsBot: false, merged: false, reserveCard: false, responseKind: 'progress' },
    { cliId: 'claude-code', args: ['--no-mention'], senderIsBot: false, merged: false, reserveCard: false, responseKind: 'auxiliary' },
    { cliId: 'claude-code', args: ['--no-mention'], senderIsBot: false, merged: false, reserveCard: false, responseKind: null },
  ])('$cliId $args senderIsBot=$senderIsBot merged=$merged sandbox=$sandbox env=$sandboxEnv reserved=$reserveCard oncall=$oncall kind=$responseKind', async ({ cliId, args, senderIsBot, merged, sandbox, sandboxEnv, reserveCard = true, oncall = false, responseKind = 'final' }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-reply-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: key.sessionId, turnId: key.turnId,
      }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId, replyCardMode: 'unified',
        oncallGroup: { enabled: oncall, chatIds: ['oc_test'] },
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId, cliSessionId: 'native_reply', workerGeneration: 1, sandbox, chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
        replyTargets: { [key.turnId]: { updatedAt: new Date().toISOString(), senderOpenId: 'ou_f0b80d752021feb176cb5e31b597c7dd',
          participants: [{ openId: 'ou_f0b80d752021feb176cb5e31b597c7dd', isBot: senderIsBot }] } },
        turnReplyContexts: { [key.turnId]: { target: { mode: 'thread', rootMessageId: 'om_root' },
          replyTargetSenderOpenId: 'ou_f0b80d752021feb176cb5e31b597c7dd', replyTargetSenderIsBot: senderIsBot } },
      } });
      await setGroupContextSettings(key.larkAppId, 'oc_test', { enabled: true }, dataDir);
      const binding = { appId: key.larkAppId, chatId: 'oc_test', sessionId: key.sessionId, turnId: key.turnId, workerGeneration: 1,
        epoch: groupContextEpoch(key.sessionId, 'native_reply', cliId, key.turnId) };
      writePreparedGroupContext({ ...binding, progress: { scope: 'main', base: null, time: Date.now(), generation: '', advance: false }, createdAt: Date.now(), body: '', includedSeqs: [], throughSeq: 0, incomplete: false }, dataDir);
      bindGroupContextDelivery(binding, dataDir);
      const store = new TurnReplyCardStore(dataDir);
      // Bun 1.5 clears mock histories as sibling concurrent tests start. Keep
      // this per-case transport assertion in local state that they cannot reset.
      let sendCalls = 0;
      const send = vi.fn(async () => { sendCalls += 1; return 'om_original_card'; });
      const patch = vi.fn(async () => {});
      const io = { send, patch, beforeEffect: () => {}, isWithdrawn: () => false,
        render: (record: Parameters<typeof buildTurnReplyCard>[0]) => buildTurnReplyCard(record, presentation) };
      if (reserveCard) {
        await store.prepare(key, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root' });
        await store.update(key, { kind: 'start' }, io);
        await store.update(key, { kind: 'tools', tools: [{ id: 'tool1', name: 'Read', subject: 'README.md' }] }, io);
      }
      const result = await runCaptureCli(['send', ...args, ...(responseKind ? ['--response-kind', responseKind] : []), 'Hello! 这是完整答复。'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId, ...sandboxEnv },
        timeout: 30_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const requests = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      expect(requests).toHaveLength(1);
      const cardContent = requests[0].body?.content ?? '';
      if (responseKind === 'final') {
        expect(cardContent).toContain(DEFAULT_BRAND_LABEL);
      } else {
        expect(cardContent).not.toContain(DEFAULT_BRAND_LABEL);
      }
      expect(getDeliveredGroupContextSeqs(binding.appId, binding.chatId, binding.sessionId, binding.epoch, dataDir)).toEqual([]);
      expect(confirmGroupContextDelivery(binding, dataDir)).toBe(true);
      expect(existsSync(join(dataDir, 'group-context', `${key.larkAppId}.sqlite`))).toBe(false);
      if (!merged && responseKind !== null) {
        expect(projectGroupContextCard(requests[0].body.content)?.kind).toBe(responseKind === 'progress' ? 'runtime' : 'conversation');
        const purposeMarker = '\u2063'.repeat(responseKind === 'progress' ? 12 : 13);
        expect(requests[0].body.content).toContain(purposeMarker);
        const sentCard = JSON.parse(requests[0].body.content);
        if (responseKind === 'progress' || responseKind === 'auxiliary') {
          // The carrier can end an authored body row or sit inside a signed
          // footer before its closing </font>. Both forms must reuse a visible
          // Markdown row; neither may allocate a marker-only blank line.
          const carriers = sentCard.body.elements.filter((element: any) =>
            element.tag === 'markdown' && typeof element.content === 'string'
            && element.content.includes(purposeMarker));
          expect(carriers).toHaveLength(1);
          expect(carriers[0].content.replace(purposeMarker, '')
            .replace(/<[^>]+>/g, '').replace(/\u2063/g, '').trim()).not.toBe('');
        }
        expect(sentCard.body.elements.filter((element: any) =>
          element.tag === 'markdown' && typeof element.content === 'string'
          && element.content.replace(/<[^>]+>/g, '').replace(/\u2063/g, '').trim() === '')).toEqual([]);
      } else if (responseKind === null) {
        expect(requests[0].body.content).not.toContain('\u2063'.repeat(12));
      }
      expect(requests[0].body.content.includes('oncall_group_create')).toBe(oncall);
      const oncallSource = new OncallGroupStore(dataDir).findSource(key.larkAppId, merged ? 'om_original_card' : 'om_separate_message');
      if (oncall) expect(oncallSource).toMatchObject({ chatId: 'oc_test', questionId: key.turnId, answer: 'Hello! 这是完整答复。' });
      else expect(oncallSource).toBeUndefined();
      if (merged) {
        expect(requests[0]).toMatchObject({ method: 'PATCH', path: '/open-apis/im/v1/messages/om_original_card' });
        expect(requests[0].body.content).toContain('Hello! 这是完整答复。');
        if (responseKind === 'progress') {
          expect(store.read(key)?.progress).toContain('Hello! 这是完整答复。');
          expect(store.read(key)?.finalDelivered).not.toBe(true);
          expect(sendCalls).toBe(1);
          return;
        }
        expect(projectGroupContextCard(requests[0].body.content)?.kind).toBe('conversation');
        await store.update(key, { kind: 'terminal', phase: 'completed', durationMs: 1200 }, io);
        expect(sendCalls).toBe(1);
        expect(store.read(key)).toMatchObject({ messageId: 'om_original_card', finalDelivered: true, phase: 'completed' });
        expect(store.read(key)?.lastCard).toContain('README.md');
        expect(store.read(key)?.lastCard).not.toContain('本轮没有提供最终答复');
        expect(store.read(key)?.lastCard?.includes('oncall_group_create')).toBe(oncall);
        const markers = readFileSync(join(dataDir, 'turn-sends', `${key.sessionId}.jsonl`), 'utf8');
        expect(JSON.parse(markers.trim())).toMatchObject({
          messageId: 'om_original_card',
          replyCardResponseKind: 'final',
          terminalCarrier: 'standard_reply_card',
        });
      } else {
        expect(requests[0].method).toBe('POST');
        expect(requests[0].body.content).toContain('Hello! 这是完整答复。');
        expect(store.read(key)?.finalDelivered).not.toBe(true);
        const markers = readFileSync(join(dataDir, 'turn-sends', `${key.sessionId}.jsonl`), 'utf8');
        expect(JSON.parse(markers.trim())).not.toHaveProperty('replyCardResponseKind');
        expect(JSON.parse(markers.trim())).toMatchObject({ terminalCarrier: 'standard_reply_card' });
        if (!reserveCard) expect(store.read(key)).toBeUndefined();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 35_000);

  it.concurrent.each([
    [undefined, undefined, 'interactive'],
    [false, 'post', 'interactive'],
    [true, undefined, 'text'],
    [true, 'text', 'text'],
    [true, 'post', 'post'],
    [true, 'card', 'interactive'],
  ] as const)('adaptive replies enabled=%s format=%s deliver one %s', async (adaptiveReplies, format, expected) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-adaptive-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: key.sessionId, turnId: key.turnId,
      }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: 'claude-code',
        replyCardMode: 'legacy', adaptiveReplies,
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        sessionId: key.sessionId, status: 'active', cliId: 'claude-code', larkAppId: key.larkAppId,
        chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', ...(format ? ['--reply-format', format] : []), 'Hello! 这是完整答复。'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId },
        timeout: 30_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const requests = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      expect(requests).toHaveLength(1);
      expect(requests[0].body.content).toContain('Hello! 这是完整答复。');
      expect(requests[0].body.msg_type).toBe(expected);
      const body = JSON.parse(requests[0].body.content);
      if (expected === 'post') expect(body.zh_cn.content).toEqual([[{ tag: 'md', text: 'Hello! 这是完整答复。' }]]);
      if (expected === 'text') expect(body).toEqual({ text: 'Hello! 这是完整答复。' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 35_000);

  it('replays an unacknowledged bubble after switching adaptive replies off', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adaptive-retry-'));
    const dataDir = join(root, 'data');
    const content = 'Hello';
    const configure = (enabled: boolean) => writeFileSync(join(root, 'bots.json'), JSON.stringify([{
      larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'codex', replyCardMode: 'legacy', adaptiveReplies: enabled,
    }]));
    const run = async (extra: Record<string, string>) => {
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', content], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId, ...extra },
        timeout: 30_000,
      });
      const captured = (prefix: string) => String(result.stdout).split('\n')
        .filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length)).body);
      return { ...result, posts: captured('CAPTURE_REPLY=') };
    };
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify(key));
      configure(true);
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'codex', chatId: 'oc_test', rootMessageId: 'om_root',
        scope: 'thread', chatType: 'group', workingDir: root,
      } });

      const first = await run({ BOTMUX_TEST_DIAGRAM_FAULT: 'lose-first' });
      configure(false);
      const retry = await run({});
      expect(first.posts.length).toBeGreaterThan(0);
      for (const post of first.posts) expect(post).toEqual(first.posts[0]);
      expect(first.posts[0].msg_type).toBe('text');
      expect(first.posts[0].uuid).toBeTruthy();
      expect(retry.status, String(retry.stderr)).toBe(0);
      expect(retry.posts).toEqual([first.posts[0]]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);

  // The daemon's menu callback does not re-check the sandbox, so this send-side
  // exclusion is the only gate on the reply-card action menu.
  it.concurrent.each([
    { sandboxEnv: {}, menu: true },
    { sandboxEnv: { BOTMUX_SANDBOX: '1' }, menu: false },
    { sandboxEnv: { BOTMUX_SANDBOX: 'oncall' }, menu: false },
    { sandboxEnv: { BOTMUX_SANDBOX: 'scratch' }, menu: false },
  ])('final send with replyCardActions env=$sandboxEnv carries the action menu: $menu', async ({ sandboxEnv, menu }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-reply-menu-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: key.sessionId, turnId: key.turnId,
      }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: 'claude-code',
        replyCardMode: 'legacy', replyCardActions: true,
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        sessionId: key.sessionId, status: 'active', cliId: 'claude-code', larkAppId: key.larkAppId,
        chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', 'Hello! 这是完整答复。'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId, ...sandboxEnv },
        timeout: 30_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const requests = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      expect(requests).toHaveLength(1);
      expect(requests[0].body.content).toContain('Hello! 这是完整答复。');
      expect(requests[0].body.content.includes(`"action":"${REPLY_CARD_MENU_ACTION}"`)).toBe(menu);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 35_000);

  it('degrades footer feedback through a real CLI send when capability checking fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-footer-feedback-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: key.sessionId, turnId: key.turnId,
      }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'legacy',
        feedback: { enabled: true, audience: 'everyone', buttonPlacement: 'footer', buttonVariant: 'plain' },
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        sessionId: key.sessionId, status: 'active', cliId: 'claude-code', larkAppId: key.larkAppId,
        chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
      } });
      mkdirSync(join(dataDir, 'botmux-feedback.sqlite'));
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', 'Footer feedback'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_DAEMON_IPC_PORT: '7951', BOTMUX_TEST_DURABLE_SEND: '1' },
        timeout: 30_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const request = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)))[0];
      const card = JSON.parse(request.body.content);
      const feedback = card.body.elements.find((element: any) => element.element_id === 'botmux_feedback');
      expect(feedback).toBeDefined();
      expect(feedback.columns[0].elements[0].tag).toBe('button');
      expect(feedback.columns[0].elements[0].size).toBeUndefined();
      expect(String(result.stderr)).toContain('capability_check_failed');
      const relay = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_DURABLE='))
        .map(line => JSON.parse(line.slice('CAPTURE_DURABLE='.length)))
        .find(entry => entry.path === `/api/sessions/${key.sessionId}/turn-delivery`);
      // Only the presentation actually applied by the CLI crosses IPC; the
      // daemon still owns policy resolution and every correlation field.
      expect(relay?.body.feedbackDowngrade).toEqual({ buttonPlacement: 'standalone', buttonVariant: 'button' });
      expect(relay?.body).not.toHaveProperty('policy');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 35_000);

  it.concurrent.each([
    ['isolated (no host secret): hands the row to the daemon', false],
    // A CLI's own sandbox (e.g. a workspace-write policy) can deny the store
    // write while the host secret stays readable: the row must still reach
    // the daemon instead of being dropped.
    ['host secret readable (CLI-own sandbox): still hands the row to the daemon', true],
  ])('when the feedback store cannot be opened — %s', async (_label, hostSecret) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-index-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: key.sessionId,
        turnId: key.turnId,
      }));
      // A directory where the database file belongs: the open fails exactly
      // like a sandbox deny, without depending on the host's sandbox.
      mkdirSync(join(dataDir, 'botmux-feedback.sqlite'));
      if (hostSecret) {
        mkdirSync(join(root, '.botmux'), { recursive: true, mode: 0o700 });
        writeFileSync(join(root, '.botmux', '.dashboard-secret'), 'host-secret', { mode: 0o600 });
      }
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId,
        larkAppSecret: 'test-secret',
        cliId: 'claude-code',
        replyCardMode: 'unified',
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key,
        status: 'active',
        cliId: 'claude-code',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        scope: 'thread',
        chatType: 'group',
        workingDir: root,
        replyTargets: { [key.turnId]: {
          updatedAt: new Date().toISOString(),
          senderOpenId: 'ou_f0b80d752021feb176cb5e31b597c7dd',
          participants: [{ openId: 'ou_f0b80d752021feb176cb5e31b597c7dd', isBot: false }],
        } },
        turnReplyContexts: { [key.turnId]: {
          target: { mode: 'thread', rootMessageId: 'om_root' },
          replyTargetSenderOpenId: 'ou_f0b80d752021feb176cb5e31b597c7dd',
          replyTargetSenderIsBot: false,
        } },
      } });

      const result = await runCaptureCli([
        'send', '--no-mention', '--response-kind', 'final', 'Indexed final',
      ], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: {
          PATH: process.env.PATH,
          HOME: root,
          SESSION_DATA_DIR: dataDir,
          BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId,
          BOTMUX_TURN_ID: key.turnId,
          BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_COORDINATION_MODE: 'primary',
          BOTMUX_DAEMON_IPC_PORT: '7951',
          BOTMUX_TEST_DURABLE_SEND: '1',
        },
        timeout: 30_000,
      });

      expect(result.status, String(result.stderr)).toBe(0);
      const requests = String(result.stdout).split('\n')
        .filter(line => line.startsWith('CAPTURE_DURABLE='))
        .map(line => JSON.parse(line.slice('CAPTURE_DURABLE='.length)));
      const posts = requests.filter(r => r.method === 'POST');
      expect(posts[0]).toMatchObject({ path: `/api/sessions/${key.sessionId}/durable-send` });
      {
        expect(posts).toHaveLength(2);
        expect(posts[1]).toMatchObject({
          method: 'POST',
          path: `/api/sessions/${key.sessionId}/turn-delivery`,
          body: { messageId: 'om_durable_message' },
        });
        expect(posts[1].body.content).toContain('Indexed final');
        // The turn this CLI answered, so the daemon refuses rather than
        // indexing under a turn it has since moved on to.
        expect(posts[1].body.expectedTurnId).toBe(key.turnId);
        // Correlation fields are the daemon's to derive, never the CLI's.
        for (const field of ['turnId', 'sessionId', 'chatId', 'botAppId', 'policy', 'feedbackDowngrade']) {
          expect(posts[1].body).not.toHaveProperty(field);
        }
        expect(String(result.stderr)).not.toContain('turn delivery indexing failed');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 35_000);

  it.concurrent('routes a primary-mode final through daemon durable IPC without direct Lark delivery or card PATCH', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-durable-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: key.sessionId,
        turnId: key.turnId,
      }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId,
        larkAppSecret: 'test-secret',
        cliId: 'claude-code',
        replyCardMode: 'unified',
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key,
        status: 'active',
        cliId: 'claude-code',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        scope: 'thread',
        chatType: 'group',
        workingDir: root,
        replyTargets: { [key.turnId]: {
          updatedAt: new Date().toISOString(),
          senderOpenId: 'ou_f0b80d752021feb176cb5e31b597c7dd',
          participants: [{ openId: 'ou_f0b80d752021feb176cb5e31b597c7dd', isBot: false }],
        } },
        turnReplyContexts: { [key.turnId]: {
          target: { mode: 'thread', rootMessageId: 'om_root' },
          replyTargetSenderOpenId: 'ou_f0b80d752021feb176cb5e31b597c7dd',
          replyTargetSenderIsBot: false,
        } },
      } });

      const result = await runCaptureCli([
        'send', '--no-mention', '--response-kind', 'final', 'Durable final',
      ], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: {
          PATH: process.env.PATH,
          HOME: root,
          SESSION_DATA_DIR: dataDir,
          BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId,
          BOTMUX_TURN_ID: key.turnId,
          BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_COORDINATION_MODE: 'primary',
          BOTMUX_DAEMON_IPC_PORT: '7951',
          BOTMUX_TEST_DURABLE_SEND: '1',
        },
        timeout: 30_000,
      });

      expect(result.status, String(result.stderr)).toBe(0);
      expect(String(result.stdout)).not.toContain('CAPTURE_REPLY=');
      const requests = String(result.stdout).split('\n')
        .filter(line => line.startsWith('CAPTURE_DURABLE='))
        .map(line => JSON.parse(line.slice('CAPTURE_DURABLE='.length)));
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        method: 'POST',
        path: `/api/sessions/${key.sessionId}/durable-send`,
        body: {
          turnId: key.turnId,
          target: { kind: 'reply', messageId: 'om_root', replyInThread: true },
          msgType: 'interactive',
          providerUuid: expect.stringMatching(/^dps_/),
        },
      });
      expect(requests[0].body.content).toContain('Durable final');
      expect(String(result.stdout)).toContain('"messageId":"om_durable_message"');

      const attachment = join(root, 'attachment.txt');
      writeFileSync(attachment, 'must not upload');
      const blocked = await runCaptureCli([
        'send', '--no-mention', '--response-kind', 'auxiliary', '--files', attachment,
        'Unsupported multi-effect send',
      ], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: {
          PATH: process.env.PATH,
          HOME: root,
          SESSION_DATA_DIR: dataDir,
          BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId,
          BOTMUX_TURN_ID: key.turnId,
          BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_COORDINATION_MODE: 'primary',
          BOTMUX_DAEMON_IPC_PORT: '7951',
          BOTMUX_TEST_DURABLE_SEND: '1',
        },
        timeout: 30_000,
      });
      expect(blocked.status).toBe(2);
      expect(String(blocked.stderr)).toContain('durable primary 当前只支持单条文本/卡片消息');
      expect(String(blocked.stdout)).not.toContain('CAPTURE_DURABLE=');
      expect(String(blocked.stdout)).not.toContain('CAPTURE_REPLY=');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 35_000);

  it.concurrent.each([
    { choice: 'independent', token: 'botmux-as:v1:independent' },
    { choice: 'suggestion', token: 'botmux-as:v1:suggestion' },
  ] as const)('sends a bare --as $choice with empty stdin: the body is synthesized downstream', async ({ choice, token }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-as-empty-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: key.sessionId,
        turnId: key.turnId,
      }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId,
        larkAppSecret: 'test-secret',
        cliId: 'claude-code',
        replyCardMode: 'legacy',
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        sessionId: key.sessionId,
        status: 'active',
        cliId: 'claude-code',
        larkAppId: key.larkAppId,
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        scope: 'thread',
        chatType: 'group',
        workingDir: root,
      } });
      const result = await runCaptureCli(
        ['send', '--as', choice, '--no-mention'],
        {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: {
            PATH: process.env.PATH,
            HOME: root,
            SESSION_DATA_DIR: dataDir,
            BOTS_CONFIG: join(root, 'bots.json'),
            BOTMUX_SESSION_ID: key.sessionId,
            BOTMUX_TURN_ID: key.turnId,
            BOTMUX_LARK_APP_ID: key.larkAppId,
          },
          input: '',
          timeout: 30_000,
        },
      );
      expect(result.status, String(result.stderr)).toBe(0);
      const requests = String(result.stdout).split('\n')
        .filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      expect(requests).toHaveLength(1);
      expect(requests[0].body.content).toContain(token);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 35_000);

  it.concurrent('reports the --as usage error (not the empty-body error) for a bad --as with empty stdin', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-as-bad-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: key.sessionId,
        turnId: key.turnId,
      }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'legacy',
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        sessionId: key.sessionId, status: 'active', cliId: 'claude-code', larkAppId: key.larkAppId,
        chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
      } });
      const result = await runCaptureCli(
        ['send', '--as', 'bogus', '--no-mention'],
        {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: {
            PATH: process.env.PATH,
            HOME: root,
            SESSION_DATA_DIR: dataDir,
            BOTS_CONFIG: join(root, 'bots.json'),
            BOTMUX_SESSION_ID: key.sessionId,
            BOTMUX_TURN_ID: key.turnId,
            BOTMUX_LARK_APP_ID: key.larkAppId,
          },
          input: '',
          timeout: 30_000,
        },
      );
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('--as 仅支持 independent|suggestion');
      expect(result.stderr).not.toContain('正文为空');
      expect(String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_'))).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 35_000);

  it.concurrent('top-level send includes brand footer as a standalone card', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-toplevel-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: key.sessionId, turnId: key.turnId,
      }));
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: 'claude-code',
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        ...key, status: 'active', cliId: 'claude-code', cliSessionId: 'native_reply', workerGeneration: 1,
        chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
      } });

      const result = await runCaptureCli([
        'send', '--no-mention', '--top-level', 'Top level announcement',
      ], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: {
          PATH: process.env.PATH,
          HOME: root,
          SESSION_DATA_DIR: dataDir,
          BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId,
          BOTMUX_TURN_ID: key.turnId,
          BOTMUX_LARK_APP_ID: key.larkAppId,
        },
        timeout: 30_000,
      });

      expect(result.status, String(result.stderr)).toBe(0);
      const requests = String(result.stdout).split('\n')
        .filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      expect(requests).toHaveLength(1);
      expect(requests[0].body?.content).toContain(DEFAULT_BRAND_LABEL);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});


describe('Riff footer host policy in a warm sandbox', () => {
  it.concurrent.each([
    { disk: {}, env: '{"replyFooterEnabled":false}', hidden: true },
    { disk: { replyFooterEnabled: true }, env: '{"replyFooterEnabled":false}', hidden: true },
    { disk: { replyFooterEnabled: false }, env: '{}', hidden: false },
    { disk: { replyFooterEnabled: false }, env: '{invalid', hidden: false },
  ])('honors host policy $env instead of stale disk $disk', async ({ disk, env, hidden }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-riff-footer-'));
    try {
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'stale-secret', cliId: 'riff', ...disk,
      }]));
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', 'BODY'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: join(root, 'data'), BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_LARK_APP_ID: key.larkAppId, BOTMUX_LARK_APP_SECRET: 'host-secret',
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_CHAT_ID: 'oc_test', BOTMUX_ROOT_MESSAGE_ID: 'om_root',
          BOTMUX_TURN_ID: key.turnId, BOTMUX_REPLY_FOOTER: env },
        timeout: 30_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const requests = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      expect(requests).toHaveLength(1);
      const card = JSON.parse(requests[0].body.content);
      expect(JSON.stringify(card)).toContain('BODY');
      expect(card.body.elements.some((e: any) => e.element_id === 'botmux_reply_footer')).toBe(!hidden);
      expect(card.body.elements.some((e: any) => e.tag === 'hr')).toBe(!hidden);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});


describe('Riff adaptive reply environment snapshot', () => {
  it.concurrent.each([
    { name: 'enabled without a readable bots.json', snapshot: '1', disk: undefined, expected: 'text' },
    { name: 'disabled wins over a stale disk opt-in', snapshot: '0', disk: { adaptiveReplies: true }, expected: 'interactive' },
    { name: 'an older worker without a snapshot stays off', snapshot: undefined, disk: { adaptiveReplies: true }, expected: 'interactive' },
  ])('$name', async ({ snapshot, disk, expected }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-riff-adaptive-'));
    try {
      const dataDir = join(root, 'data');
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: key.sessionId, turnId: key.turnId }));
      const botsPath = join(root, 'bots.json');
      if (disk) writeFileSync(botsPath, JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'stale-secret', cliId: 'riff', ...disk,
      }]));
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', '--reply-format', 'text', 'BODY'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: botsPath,
          BOTMUX_LARK_APP_ID: key.larkAppId, BOTMUX_LARK_APP_SECRET: 'host-secret',
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_CHAT_ID: 'oc_test', BOTMUX_ROOT_MESSAGE_ID: 'om_root',
          BOTMUX_TURN_ID: key.turnId, ...(snapshot === undefined ? {} : { BOTMUX_ADAPTIVE_REPLIES: snapshot }) },
        timeout: 30_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const requests = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      expect(requests).toHaveLength(1);
      expect(requests[0].body.msg_type).toBe(expected);
      if (expected === 'text') expect(JSON.parse(requests[0].body.content)).toEqual({ text: 'BODY' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 35_000);
});


describe('normal CLI send reply rendering snapshot', () => {
  it.concurrent.each([false, true])('uses measured timing independently of usage and footer master=%s', async (hidden) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-render-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(root, '.botmux'), { recursive: true, mode: 0o700 });
      writeFileSync(join(root, '.botmux', '.dashboard-secret'), 'host-secret', { mode: 0o600 });
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{ larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: 'codex', usageDisplay: 'off' }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        sessionId: key.sessionId, status: 'active', cliId: 'codex', larkAppId: key.larkAppId,
        chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
      } });
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: key.sessionId, turnId: key.turnId }));
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', 'TIMED BODY'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_DAEMON_IPC_PORT: '7951', BOTMUX_TEST_REPLY_RENDER_SNAPSHOT: JSON.stringify({
            usage: { context: null, tokens: null, replyCost: {
              input: 500, output: 20, cacheRead: 300, mode: 'compact', currency: 'usd', amount: 0.0032,
            } }, footerPreferences: { replyFooterEnabled: !hidden, replyFooterSession: true },
            shortSessionId: key.sessionId.slice(0, 8),
            consoleUrl: 'https://m-example.botmux.example/',
            timing: { executionDurationMs: 5000, waitingDurationMs: 2000, executionInProgress: true },
          }) }, timeout: 30_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const query = new URLSearchParams(String(result.stdout).match(/CAPTURE_RENDER_QUERY=(.*)/)?.[1]);
      expect(query.get('turnId')).toBe('om_turn');
      expect(query.get('final')).toBe('1');
      const captured = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      expect(captured).toHaveLength(1);
      const card = captured[0].body.content;
      expect(card).toContain('TIMED BODY');
      expect(card.includes('$0.0032')).toBe(!hidden);
      expect(card.includes('执行至回复 5.0')).toBe(!hidden);
      expect(card.includes('等待 2.0')).toBe(!hidden);
      expect(card.includes('执行至回复')).toBe(!hidden);
      expect(card.includes('botmux_reply_footer')).toBe(!hidden);
      expect(card.includes(`sid: ${key.sessionId.slice(0, 8)}`)).toBe(!hidden);
      expect(card.includes('](https://m-example.botmux.example/)')).toBe(!hidden);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps the session-global native state out of the per-turn render query', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-pi-native-query-'));
    const dataDir = join(root, 'data');
    const nativeA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const nativeB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    try {
      mkdirSync(join(root, '.botmux'), { recursive: true, mode: 0o700 });
      writeFileSync(join(root, '.botmux', '.dashboard-secret'), 'host-secret', { mode: 0o600 });
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{ larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: 'pi' }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        sessionId: key.sessionId, status: 'active', cliId: 'pi', cliSessionId: nativeA, larkAppId: key.larkAppId,
        adoptedFrom: { cliId: 'pi', sessionId: nativeA, cwd: root },
        chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
      } });
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: key.sessionId, turnId: key.turnId }));
      const stateFile = join(root, 'pi-active-session.json');
      writeFileSync(stateFile, JSON.stringify({ sessionId: nativeB, sessionFile: join(root, `session_${nativeB}.jsonl`), updatedAtMs: Date.now() }));
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', '--reply-format', 'text', 'BODY'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_DAEMON_IPC_PORT: '7951', BOTMUX_PI_SESSION_STATE_FILE: stateFile,
          BOTMUX_TEST_REPLY_RENDER_SNAPSHOT: JSON.stringify({ usage: { context: null, tokens: null }, footerPreferences: {} }) },
        timeout: 30_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const query = new URLSearchParams(String(result.stdout).match(/CAPTURE_RENDER_QUERY=(.*)/)?.[1]);
      expect(query.get('turnId')).toBe('om_turn');
      expect(query.get('final')).toBe('1');
      expect(query.get('piNativeSessionId')).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 35_000);

  it.concurrent.each([
    { name: 'home chat', args: [], shown: true, sharing: 'on' },
    { name: 'off status hidden in home chat', args: [], shown: false, sharing: 'off' },
    { name: '--chat-id elsewhere', args: ['--top-level', '--chat-id', 'oc_other'], shown: false, sharing: 'on' },
    { name: '--quote', args: ['--quote', 'om_foreign'], shown: false, sharing: 'on' },
  ])('shows context sharing status only in the home chat: $name', async ({ args, shown, sharing }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-sharing-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(root, '.botmux'), { recursive: true, mode: 0o700 });
      writeFileSync(join(root, '.botmux', '.dashboard-secret'), 'host-secret', { mode: 0o600 });
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{ larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: 'codex', usageDisplay: 'off' }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        sessionId: key.sessionId, status: 'active', cliId: 'codex', larkAppId: key.larkAppId,
        chatId: 'oc_test', rootMessageId: 'om_root', scope: 'chat', chatType: 'group', workingDir: root,
      } });
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: key.sessionId, turnId: key.turnId }));
      const result = await runCaptureCli(['send', '--no-mention', ...args, 'SHARING BODY'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_DAEMON_IPC_PORT: '7951', BOTMUX_TEST_REPLY_RENDER_SNAPSHOT: JSON.stringify({
            usage: { context: null, tokens: null }, footerPreferences: {}, contextSharing: sharing,
          }) }, timeout: 30_000,
      });
      const output = `${String(result.stdout)}${String(result.stderr)}`;
      expect(result.status, output).toBe(0);
      expect(output).toContain('SHARING BODY');
      expect(output.includes(t('card.context_sharing.on', undefined, 'zh'))).toBe(shown);
      expect(output.includes(t('card.context_sharing.off', undefined, 'zh'))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);

  it('binds the local display map and keeps effort source on a successful old-daemon render snapshot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-send-render-ipc-map-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(root, '.botmux'), { recursive: true, mode: 0o700 });
      writeFileSync(join(root, '.botmux', '.dashboard-secret'), 'host-secret', { mode: 0o600 });
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: 'codex',
        modelDisplayNames: { 'selected-model': 'Readable Model' },
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        sessionId: key.sessionId, status: 'active', cliId: 'codex', larkAppId: key.larkAppId,
        chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
      } });
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: key.sessionId, turnId: key.turnId }));
      // An older daemon answers /reply-render-snapshot successfully but returns
      // a raw model snapshot (no modelDisplayName) with the last-execution source.
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', 'IPC MAPPED BODY'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId,
          BOTMUX_DAEMON_IPC_PORT: '7951',
          BOTMUX_TEST_REPLY_RENDER_SNAPSHOT: JSON.stringify({
            usage: { context: null, tokens: null, model: 'selected-model', reasoningEffort: 'high', reasoningEffortSource: 'last-execution' },
            footerPreferences: { replyFooterEnabled: true },
          }) },
        timeout: 60_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      expect(String(result.stdout)).toContain('CAPTURE_RENDER_QUERY=');
      const captured = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      expect(captured).toHaveLength(1);
      const card = JSON.parse(captured[0].body.content);
      const footer = card.body.elements.find((e: any) => e.element_id === 'botmux_reply_footer');
      expect(footer, 'footer should render with replyFooterEnabled').toBeDefined();
      const footerText = String(footer.content).replace(/ /g, ' ');
      expect(footerText).toContain('**Readable Model**');
      expect(footerText).toMatch(/最近执行|last run/);
      expect(footerText).not.toContain('**selected-model**');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);
});

describe('CLI local fallback snapshot selects the host console entry', () => {
  // No BOTMUX_DAEMON_IPC_PORT and an empty data dir means the daemon IPC route
  // is unreachable, so the CLI builds the render snapshot itself — the second
  // production generation point that must carry consoleUrl.
  const consoleEntry = 'https://m-mtest.console.example.com/';
  it.concurrent.each([
    { name: 'remote on + bound', remoteAccess: true, bound: true, linked: true },
    { name: 'remote on + unbound', remoteAccess: true, bound: false, linked: false },
    { name: 'remote off + bound', remoteAccess: false, bound: true, linked: false },
    // 新默认：config 里没有 remoteAccess 键，但 platform.json 有效 → 仍走平台入口。
    { name: 'remote unset + bound defaults on', remoteAccess: undefined, bound: true, linked: true },
  ])('$name', async ({ remoteAccess, bound, linked }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-local-console-'));
    const dataDir = join(root, 'data');
    try {
      mkdirSync(join(root, '.botmux'), { recursive: true, mode: 0o700 });
      writeFileSync(join(root, '.botmux', 'config.json'), JSON.stringify({ remoteAccess }), { mode: 0o600 });
      if (bound) {
        writeFileSync(join(root, '.botmux', 'platform.json'), JSON.stringify({
          platformUrl: 'https://console.example.com', machineId: 'mtest', machineToken: 'tok',
        }), { mode: 0o600 });
      }
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{
        larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: 'codex', replyCardMode: 'legacy',
      }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: {
        sessionId: key.sessionId, status: 'active', cliId: 'codex', larkAppId: key.larkAppId,
        chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
      } });
      await setGroupContextSettings(key.larkAppId, 'oc_test', { enabled: true, allowHistoryLookup: true }, dataDir);
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', 'LOCAL FALLBACK BODY'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId },
        timeout: 30_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      // The daemon snapshot route was unreachable: nothing should have answered it.
      expect(String(result.stdout)).not.toContain('CAPTURE_RENDER_QUERY=');
      const captured = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      expect(captured).toHaveLength(1);
      const card = captured[0].body.content as string;
      expect(card).toContain('LOCAL FALLBACK BODY');
      expect(card).toContain(DEFAULT_BRAND_LABEL);
      expect(card).toContain(t('card.context_sharing.on', undefined, 'zh'));
      expect(card.includes(`](${consoleEntry})`)).toBe(linked);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 35_000);
});


describe('session Oncall after the CLI turn lease retires', () => {
  it.concurrent('retains the proven session turn and group on an independently sent final card', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-oncall-retired-turn-')); const dataDir = join(root, 'data');
    try {
      writeFileSync(join(root, 'bots.json'), JSON.stringify([{ larkAppId: key.larkAppId, larkAppSecret: 'test-secret', cliId: 'claude-code',
        replyCardMode: 'legacy', oncallGroup: { enabled: true, chatIds: ['oc_test'], flowMode: 'classify', formDisplay: 'thread_card' } }]));
      seedPersistedSessionRows(dataDir, key.larkAppId, { [key.sessionId]: { sessionId: key.sessionId, status: 'active', cliId: 'claude-code',
        larkAppId: key.larkAppId, chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root } });
      const source = { appId: key.larkAppId, sessionId: key.sessionId, chatId: 'oc_test', messageId: 'om_progress', questionId: key.turnId, answer: '' };
      const store = new OncallGroupStore(dataDir); store.registerTurn(key.larkAppId, key.sessionId, key.turnId); store.recordSource(source);
      store.claim(source); store.finish(source, { status: 'succeeded', openChatId: 'oc_existing' }, store.getRequest(source)!.attemptId);
      const result = await runCaptureCli(['send', '--no-mention', '--response-kind', 'final', 'Delivered final'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)), env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir,
          BOTS_CONFIG: join(root, 'bots.json'), BOTMUX_SESSION_ID: key.sessionId, BOTMUX_LARK_APP_ID: key.larkAppId }, timeout: 30_000 });
      expect(result.status, String(result.stderr)).toBe(0);
      const delivered = String(result.stdout).split('\n').find(line => line.startsWith('CAPTURE_REPLY='));
      expect(delivered).toContain('oncall_group_join');
      expect(delivered).not.toContain('oncall_group_create');
      expect(store.getRequest(source)?.openChatId).toBe('oc_existing');
      expect(store.findSource(key.larkAppId, 'om_separate_message')?.questionId).toBe(key.turnId);
      store.recordSource(source); expect(store.latest(key.larkAppId, key.sessionId)?.messageId).toBe('om_separate_message');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 35_000);
});
