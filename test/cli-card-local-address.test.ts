import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { CardRuntimeStatusBridge } from '../src/services/card-runtime-status-bridge.js';
import { CardStreamStore } from '../src/services/card-stream-store.js';
import { sanitizeLocalAddressText } from '../src/im/lark/local-address-policy.js';
import { localAddressContextForBot } from '../src/im/lark/local-address-context.js';
import { setHideLocalAddressesResolver } from '../src/im/lark/local-address-switch.js';

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const repo = fileURLToPath(new URL('..', import.meta.url));
const APP_ID = 'cli_card_local';
const SESSION_ID = 'sid_card_local';
const TURN_ID = 'om_card_local_turn';
const REF_ID = 'lr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const LINK_REF = `{{botmux_link:${REF_ID}}}`;
const EXPANDED_LOCAL_URL = 'http://localhost:3999/expanded';

function cardFixture(hideLocalAddresses: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-card-local-address-'));
  const dataDir = join(root, 'data');
  mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
  writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    linkRefMode: 'enabled',
  }));
  const botsPath = join(root, 'bots.json');
  writeFileSync(botsPath, JSON.stringify([{
    larkAppId: APP_ID,
    larkAppSecret: 'test-only-secret',
    cliId: 'codex',
    replyCardMode: 'legacy',
    ...(hideLocalAddresses ? { hideLocalAddresses } : {}),
  }]));
  seedPersistedSessionRows(dataDir, APP_ID, { [SESSION_ID]: {
    sessionId: SESSION_ID,
    status: 'active',
    cliId: 'codex',
    larkAppId: APP_ID,
    chatId: 'oc_card',
    rootMessageId: 'om_root',
    scope: 'thread',
    chatType: 'group',
    workingDir: root,
  } });
  return { root, dataDir, botsPath };
}

type CardFixture = ReturnType<typeof cardFixture>;

function runCard(state: CardFixture, args: string[], extraEnv: Record<string, string> = {}) {
  const result = spawnSyncTsScript(fixture, args, {
    cwd: repo,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      HOME: state.root,
      USERPROFILE: state.root,
      SESSION_DATA_DIR: state.dataDir,
      BOTS_CONFIG: state.botsPath,
      BOTMUX_SESSION_ID: SESSION_ID,
      BOTMUX_TURN_ID: TURN_ID,
      BOTMUX_LARK_APP_ID: APP_ID,
      BOTMUX_DAEMON_IPC_PORT: '49501',
      BOTMUX_NO_CLAIM: '1',
      BOTMUX_TEST_CARD_COMMAND: '1',
      ...extraEnv,
    },
  });
  const lines = String(result.stdout).split('\n');
  const captures = (prefix: string) => lines.filter(line => line.startsWith(prefix))
    .map(line => JSON.parse(line.slice(prefix.length)));
  return {
    result,
    cards: captures('CAPTURE_CARD='),
    replies: captures('CAPTURE_REPLY='),
    resolves: captures('CAPTURE_LINK_REF_RESOLVE='),
    successes: lines.filter(line => line.startsWith('{"success":true')).map(line => JSON.parse(line)),
  };
}

function expectStatusZero(output: ReturnType<typeof runCard>) {
  expect(output.result.status, String(output.result.stderr)).toBe(0);
}

function expectPathPolicy(captures: unknown, path: string, enabled: boolean) {
  const wire = JSON.stringify(captures);
  expect(captures).not.toEqual([]);
  if (enabled) {
    expect(wire).not.toContain(path);
    expect(wire).toContain('【内部文件】');
  } else {
    expect(wire).toContain(path);
  }
}

describe('model-authored card commands apply hideLocalAddresses after LinkRef expansion', () => {
  it.each([true, false])('stream open/write/reanchor/finish sanitize every visible text entry (enabled=%s)', enabled => {
    const state = cardFixture(enabled);
    try {
      const openPath = '/opt/app/open.log';
      const open = runCard(state, ['card', 'stream', 'open', '--message-id', 'om_card_open', '--summary', `打开 ${openPath}`]);
      expectStatusZero(open);
      expectPathPolicy(open.cards, openPath, enabled);
      const streamId = open.successes[0]?.streamId;
      expect(typeof streamId).toBe('string');

      const writePath = '/opt/app/write.log';
      const write = runCard(state, ['card', 'stream', 'write', '--stream-id', streamId, '--element-id', 'work_log',
        '--content', `日志 ${writePath}，服务 http://localhost:3000/health`]);
      expectStatusZero(write);
      expectPathPolicy(write.cards, writePath, enabled);
      if (enabled) expect(JSON.stringify(write.cards)).not.toContain('localhost:3000');
      else expect(JSON.stringify(write.cards)).toContain('localhost:3000');

      const reanchorPath = '/opt/app/reanchor.log';
      const reanchor = runCard(state, ['card', 'stream', 'reanchor', '--stream-id', streamId,
        '--message-id', 'om_card_next', '--summary', `迁移 ${reanchorPath}`]);
      expectStatusZero(reanchor);
      expectPathPolicy(reanchor.cards, reanchorPath, enabled);
      const nextStreamId = reanchor.successes[0]?.streamId;
      expect(typeof nextStreamId).toBe('string');

      const finishPath = '/opt/app/finish.log';
      const finish = runCard(state, ['card', 'stream', 'finish', '--stream-id', nextStreamId,
        '--summary', `完成 ${finishPath}`]);
      expectStatusZero(finish);
      expectPathPolicy(finish.cards, finishPath, enabled);
    } finally {
      rmSync(state.root, { recursive: true, force: true });
    }
  }, 120_000);

  it.each([true, false])('card patch sanitizes the expanded replacement card (enabled=%s)', enabled => {
    const state = cardFixture(enabled);
    const path = '/opt/app/patch.log';
    const content = `补丁日志 ${path}`;
    try {
      const card = { schema: '2.0', body: { elements: [{ tag: 'markdown', content }] } };
      const patch = runCard(state, ['card', 'patch', '--message-id', 'om_card_patch', '--card-json', JSON.stringify(card)]);
      expectStatusZero(patch);
      expectPathPolicy(patch.replies, path, enabled);
      const sentCard = JSON.parse(patch.replies[0].body.content);
      if (enabled) expect(sentCard.body.elements[0].content).not.toContain(path);
      else expect(sentCard.body.elements[0].content).toBe(content);
    } finally {
      rmSync(state.root, { recursive: true, force: true });
    }
  }, 60_000);

  it('stream sanitizes local addresses introduced by LinkRef expansion in summary and content', () => {
    const state = cardFixture(true);
    const linkEnv = { BOTMUX_TEST_LINK_REF_ID: REF_ID, BOTMUX_TEST_LINK_REF_URL: EXPANDED_LOCAL_URL };
    try {
      const open = runCard(state, ['card', 'stream', 'open', '--message-id', 'om_card_ref', '--summary', `入口 ${LINK_REF}`], linkEnv);
      expectStatusZero(open);
      expect(open.resolves).toHaveLength(1);
      expect(JSON.stringify(open.cards)).not.toContain(LINK_REF);
      expect(JSON.stringify(open.cards)).not.toContain('localhost:3999');
      const streamId = open.successes[0]?.streamId;

      const write = runCard(state, ['card', 'stream', 'write', '--stream-id', streamId, '--element-id', 'work_log',
        '--content', `服务 ${LINK_REF}`], linkEnv);
      expectStatusZero(write);
      expect(write.resolves).toHaveLength(1);
      expect(JSON.stringify(write.cards)).not.toContain(LINK_REF);
      expect(JSON.stringify(write.cards)).not.toContain('localhost:3999');
    } finally {
      rmSync(state.root, { recursive: true, force: true });
    }
  }, 60_000);

  it('card patch sanitizes a local address introduced only by LinkRef expansion', () => {
    const state = cardFixture(true);
    try {
      const card = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: `入口 ${LINK_REF}` }] } };
      const patch = runCard(state, ['card', 'patch', '--message-id', 'om_card_ref_patch', '--card-json', JSON.stringify(card)], {
        BOTMUX_TEST_LINK_REF_ID: REF_ID,
        BOTMUX_TEST_LINK_REF_URL: EXPANDED_LOCAL_URL,
      });
      expectStatusZero(patch);
      expect(patch.resolves).toHaveLength(1);
      expect(JSON.stringify(patch.replies)).not.toContain(LINK_REF);
      expect(JSON.stringify(patch.replies)).not.toContain('localhost:3999');
    } finally {
      rmSync(state.root, { recursive: true, force: true });
    }
  }, 60_000);

  it('runtime labels stay raw in storage but publish sanitized before and after reanchor', async () => {
    const state = cardFixture(true);
    const restore = setHideLocalAddressesResolver(app => app === APP_ID);
    const linkEnv = { BOTMUX_TEST_LINK_REF_ID: REF_ID, BOTMUX_TEST_LINK_REF_URL: EXPANDED_LOCAL_URL };
    const updates: any[] = [];
    try {
      const open = runCard(state, ['card', 'stream', 'open', '--message-id', 'om_runtime_card', '--summary', 'runtime']);
      expectStatusZero(open);
      const streamId = open.successes[0]?.streamId;
      const localLabel = '/tmp/runtime-private.log';
      const bound = runCard(state, ['card', 'stream', 'bind-runtime', '--stream-id', streamId,
        '--status-element-id', 'status_badge', '--image-element-id', 'loader_img',
        '--active-image-key', 'img_active_12345678', '--inactive-image-key', 'img_inactive_12345678',
        '--labels-json', JSON.stringify({ working: localLabel, idle: LINK_REF })], linkEnv);
      expectStatusZero(bound);
      expect(bound.resolves).toHaveLength(1);

      const makeBridge = () => new CardRuntimeStatusBridge(state.dataDir, new CardStreamStore(state.dataDir), {
        updateContent: async input => { updates.push(input); },
        patchElement: async () => undefined,
      }, label => sanitizeLocalAddressText(label, localAddressContextForBot(APP_ID, state.root)));
      expect(await makeBridge().publish({ sessionId: SESSION_ID, larkAppId: APP_ID, status: 'working' })).toBe(true);
      expect(updates).toHaveLength(1);
      expect(JSON.stringify(updates)).not.toContain(localLabel);
      expect(JSON.stringify(updates)).toContain('【内部文件】');

      const reanchor = runCard(state, ['card', 'stream', 'reanchor', '--stream-id', streamId,
        '--message-id', 'om_runtime_next', '--summary', 'runtime migrated']);
      expectStatusZero(reanchor);
      const bridge = makeBridge();
      expect(await bridge.publish({ sessionId: SESSION_ID, larkAppId: APP_ID, status: 'idle' })).toBe(true);
      expect(updates).toHaveLength(2);
      expect(JSON.stringify(updates)).not.toContain('localhost:3999');
      expect(JSON.stringify(updates)).not.toContain(LINK_REF);
      expect(await bridge.publish({ sessionId: SESSION_ID, larkAppId: APP_ID, status: 'idle' })).toBe(false);
      expect(updates).toHaveLength(2);
    } finally {
      restore();
      rmSync(state.root, { recursive: true, force: true });
    }
  }, 60_000);
});
