import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

function send(args: string[], coordinator: 'dispatch' | 'none' = 'dispatch', secretaryStatus?: 'on' | 'off') {
  const directory = mkdtempSync(join(tmpdir(), 'coordinator-topic-at-'));
  try {
    const dataDir = join(directory, 'data'); mkdirSync(dataDir);
    const botsPath = join(directory, 'bots.json');
    writeFileSync(botsPath, JSON.stringify([{ larkAppId: 'cli_test', larkAppSecret: 'test', cliId: 'codex', allowedUsers: ['ou_efd05e8ed643eb061e77ac5f98d0eaeb'] }]));
    writeFileSync(join(dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_test', botName: 'Self' }, { larkAppId: 'cli_peer', botName: 'Peer' },
    ]));
    writeFileSync(join(dataDir, 'bot-openids-cli_test.json'), JSON.stringify({ Peer: 'ou_7af27be9ebf80fef0bb33a14432ce2fd' }));
    seedPersistedSessionRows(dataDir, 'cli_test', { 'topic-mentions': {
      sessionId: 'topic-mentions', larkAppId: 'cli_test', chatId: 'oc_test', rootMessageId: 'om_topic',
      scope: 'thread', status: 'active', cliId: 'codex', workingDir: directory, ownerOpenId: 'ou_efd05e8ed643eb061e77ac5f98d0eaeb',
      quoteTargetSenderOpenId: 'ou_efd05e8ed643eb061e77ac5f98d0eaeb', lastCallerOpenId: 'ou_efd05e8ed643eb061e77ac5f98d0eaeb', createdAt: new Date(0).toISOString(),
    } });
    if (coordinator === 'dispatch') writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify({
      om_topic: { orchAppId: 'cli_test', orchChatId: 'oc_test', targetChatId: 'oc_test' },
    }));
    if (secretaryStatus) {
      mkdirSync(join(dataDir, 'secretary-v2'), { recursive: true });
      writeFileSync(join(dataDir, 'secretary-v2', 'bindings.json'), JSON.stringify({ version: 1, bindings: {
        cli_test: {
          secretaryAppId: 'cli_test', ownerUnionId: 'on_owner', ownerOpenId: 'ou_efd05e8ed643eb061e77ac5f98d0eaeb',
          dmChatId: 'oc_owner_dm', status: secretaryStatus, revision: secretaryStatus === 'on' ? 1 : 2,
          enabledAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
        },
      } }));
    }
    const result = spawnSyncTsScript(fileURLToPath(new URL('./fixtures/send-mention-handoff-capture.ts', import.meta.url)), ['send', ...args], {
      env: { PATH: process.env.PATH, HOME: directory, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: botsPath,
        BOTMUX_LARK_APP_ID: 'cli_test', BOTMUX_SESSION_ID: 'topic-mentions', BOTMUX_CHAT_ID: 'oc_test', BOTMUX_SESSION_SCOPE: 'thread' },
      encoding: 'utf8', timeout: 30_000,
    });
    expect(result.status, String(result.stderr) + String(result.stdout)).toBe(0);
    const captured = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_MESSAGE='));
    expect(captured.length, String(result.stdout)).toBe(1);
    return JSON.parse(captured[0].slice('CAPTURE_MESSAGE='.length));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

describe('single human mention destination for coordinators', () => {
  it('silences topic human mentions from a dispatch coordinator on normal user turns', () => {
    const sent = send(['--mention', 'ou_efd05e8ed643eb061e77ac5f98d0eaeb:Owner', '进展已记录，请 @Owner 确认']);
    expect(sent.content).toContain('进展已记录');
    expect(sent.content).not.toMatch(/<at\b/);
  });

  it('keeps the bound secretary owner mention in a dispatch topic', () => {
    const sent = send(['--mention', 'ou_efd05e8ed643eb061e77ac5f98d0eaeb:Owner', '进展已记录，请 @Owner 确认'], 'dispatch', 'on');
    expect(sent.content).toContain('ou_efd05e8ed643eb061e77ac5f98d0eaeb');
    expect(sent.content).toMatch(/<at\b/);
  });

  it('still silences the owner mention while the secretary binding is off', () => {
    const sent = send(['--mention', 'ou_efd05e8ed643eb061e77ac5f98d0eaeb:Owner', '进展已记录，请 @Owner 确认'], 'dispatch', 'off');
    expect(sent.content).not.toMatch(/<at\b/);
  });

  it('silences raw card mentions and the addressing footer inside the topic', () => {
    const sent = send(['--mention', 'ou_efd05e8ed643eb061e77ac5f98d0eaeb:Owner', '--card-json', JSON.stringify({ schema: '2.0', body: {
      elements: [{ tag: 'markdown', content: '请 <at id=ou_efd05e8ed643eb061e77ac5f98d0eaeb></at> 确认' }],
    } })]);
    expect(sent.content).not.toMatch(/<at\b/);
  });

  it('keeps the human mention at the top level', () => {
    const sent = send(['--top-level', '--mention', 'ou_efd05e8ed643eb061e77ac5f98d0eaeb:Owner', '请 @Owner 验收']);
    expect(sent.receive_id).toBe('oc_test');
    expect(sent.content.match(/<at\b/g)).toHaveLength(1);
  });

  it('silences implicit human addressing without removing bot handoffs', () => {
    const implicit = send(['--no-mention', '进展已记录']);
    expect(implicit.content).not.toMatch(/<at\b/);
    const handoff = send(['--mention', 'ou_7af27be9ebf80fef0bb33a14432ce2fd:Peer', '请 @Peer 继续检查']);
    expect(handoff.content).toContain('ou_7af27be9ebf80fef0bb33a14432ce2fd');
    expect(handoff.content).toMatch(/<at\b/);
    expect(handoff.content).not.toContain('ou_efd05e8ed643eb061e77ac5f98d0eaeb');
  });

  it('does not silence unrelated personal topic conversations', () => {
    const sent = send(['--mention', 'ou_efd05e8ed643eb061e77ac5f98d0eaeb:Owner', '请 @Owner 回复'], 'none');
    expect(sent.content).toMatch(/<at\b/);
  });
});
