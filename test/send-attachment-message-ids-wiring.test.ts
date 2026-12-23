/**
 * `botmux send` 把**附件消息 id** 交给调用方（#1327）。
 *
 * `sendFileAttachments` / `sendVideoAttachments` 返回的 `sent` 在 cli-send-dispatch.test.ts
 * 里已有覆盖，但 helper 全绿不能证明 cmdSend 没有把它丢掉——缺陷恰好发生在这一层：
 * 调用处长期只解构 `failed`，`sent` 从未进入输出，于是调用方「核验刚发出的消息带不带
 * 附件」的判据永远不成立，把成功判成静默失败并重发（实测一份文件被重发 3 次）。
 *
 * 这里跑真实 CLI（fixtures/send-reply-card-capture.ts 截获全部飞书读写），检查成功 JSON：
 * 每个送达的附件都有 id；失败的附件进失败字段，且不冒充成功。
 *
 * Run: bunx vitest run test/send-attachment-message-ids-wiring.test.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { ReplyDeliveryStore } from '../src/services/reply-delivery-store.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { recordBridgeReplyMarkerSnapshot } from '../src/services/bridge-reply-marker.js';

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const repo = fileURLToPath(new URL('..', import.meta.url));

/** Run `botmux send` from a live topic turn; `@name` args become files in a temp dir. */
function send(args: string[], env: Record<string, string> = {}, prepareDataDir?: (data: string) => void): Record<string, any> {
  const root = mkdtempSync(join(tmpdir(), 'cli-send-attachment-ids-'));
  try {
    const data = join(root, 'data');
    mkdirSync(join(data, '.botmux-cli-pids'), { recursive: true });
    writeFileSync(join(data, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: 'sid', turnId: 'om_turn' }));
    writeFileSync(join(root, 'bots.json'), JSON.stringify([{
      larkAppId: 'cli_test', larkAppSecret: 'test', cliId: 'codex', replyCardMode: 'legacy',
    }]));
    seedPersistedSessionRows(data, 'cli_test', { sid: {
      sessionId: 'sid', status: 'active', cliId: 'codex', larkAppId: 'cli_test', chatId: 'oc_test',
      rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
    } });
    prepareDataDir?.(data);
    const resolved = args.map(arg => {
      if (!arg.startsWith('@')) return arg;
      const path = join(root, arg.slice(1));
      writeFileSync(path, 'attachment bytes');
      return path;
    });
    const result = spawnSyncTsScript(fixture, ['send', '--no-mention', ...resolved], {
      cwd: repo, encoding: 'utf8', timeout: 30000,
      env: { PATH: process.env.PATH, HOME: root, BOTS_CONFIG: join(root, 'bots.json'), SESSION_DATA_DIR: data,
        BOTMUX_SESSION_ID: 'sid', BOTMUX_TURN_ID: 'om_turn', BOTMUX_LARK_APP_ID: 'cli_test',
        BOTMUX_TEST_ALLOW_IMAGE_UPLOAD: '1', BOTMUX_TEST_DISTINCT_MESSAGE_IDS: '1', ...env },
    });
    expect(result.status, String(result.stderr)).toBe(0);
    const json = String(result.stdout).split('\n').find(line => line.startsWith('{') && line.includes('"messageId"'));
    expect(json, String(result.stdout)).toBeDefined();
    const value = JSON.parse(json!);
    const markerPath = join(data, 'turn-sends', 'sid.jsonl');
    const markers = existsSync(markerPath) ? readFileSync(markerPath, 'utf8').trim().split('\n').filter(Boolean)
      .map(line => JSON.parse(line)) : [];
    // 只在 CLI 声称建了交付记录时回读；记录建失败的用例里交付目录本身就是坏的。
    return { ...value, markers, ...(value.replyDeliveryId
      ? { delivery: new ReplyDeliveryStore(data).read('cli_test', value.messageId, 'oc_test') } : {}),
      ledger: new TurnSendLedger(data).read({ larkAppId: 'cli_test', sessionId: 'sid', turnId: 'om_turn' }) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('botmux send 成功 JSON 带出附件消息 id', () => {
  it('每个送达的文件附件都有消息 id，没有失败字段', () => {
    const out = send(['result', '--files', '@a.txt', '--files', '@b.txt']);
    expect(out.attachmentMessageIds).toHaveLength(2);
    expect(out.failedAttachments ?? []).toEqual([]);
    expect(out.replyDeliveryId).toBeDefined();
    expect(out.delivery.attachments.map((item: { messageId: string }) => item.messageId)).toEqual(out.attachmentMessageIds);
  }, 40000);

  it('final ledger snapshot 保留附件预期，replay 不会退回无证据状态', () => {
    const out = send(['result', '--response-kind', 'final', '--files', '@a.txt', '--files', '@b.txt']);
    expect(out.ledger.final.marker.attachmentsExpected).toBe(2);
    const root = mkdtempSync(join(tmpdir(), 'cli-send-replay-snapshot-'));
    try {
      const replay = recordBridgeReplyMarkerSnapshot({ ...out.ledger.final.marker,
        dataDir: root, sessionId: 'sid', sentAtMs: out.ledger.final.sentAtMs ?? out.ledger.final.deliveredAtMs,
        messageId: out.messageId, turnId: 'om_turn', responseKind: 'final' });
      expect(replay.attachmentsExpected).toBe(2);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 40000);

  it('纯文本 final 的聚合收据更新既有 primary，不新增竞争 marker 行', () => {
    const out = send(['result', '--response-kind', 'final']);
    expect(out.markers).toHaveLength(1);
    expect(out.markers[0]).toMatchObject({
      messageId: out.messageId, responseKind: 'final', attachmentsExpected: 0,
      terminalCarrier: 'standard_reply_card',
      deliveryReceipt: { status: 'delivered', messages: [{ messageId: out.messageId, kind: 'primary' }] },
    });
  }, 40000);

  it('附件 final 保持 primary 加尾部载体的行数，并把整组收据并入 primary', () => {
    const out = send(['result', '--response-kind', 'final', '--files', '@a.txt', '--files', '@b.txt']);
    expect(out.markers).toHaveLength(2);
    const primary = out.markers.filter((marker: any) => marker.messageId === out.messageId);
    expect(primary).toHaveLength(1);
    expect(primary[0]).toMatchObject({
      responseKind: 'final', attachmentsExpected: 2, terminalCarrier: 'standard_reply_card',
      deliveryReceipt: { status: 'delivered', messages: [
        { messageId: out.messageId, kind: 'primary' },
        ...out.attachmentMessageIds.map((messageId: string) => ({ messageId, kind: 'attachment' })),
      ] },
    });
    expect(out.markers.filter((marker: any) => marker.messageId !== out.messageId)).toHaveLength(1);
  }, 40000);

  it('附件全部上传失败时只报失败，不冒充成功', () => {
    const out = send(['result', '--files', '@a.txt'], { BOTMUX_TEST_FAIL_FILE_UPLOAD: '1' });
    expect(out.attachmentMessageIds).toBeUndefined();
    expect(out.failedAttachments).toHaveLength(1);
    expect(out.delivery.attachments[0].status).toBe('failed');
  }, 40000);

  it('视频附件在正文之后发送和纯视频发送两条路径上都带出消息 id', () => {
    const withText = send(['result', '--videos', '@v.mp4', '--video-covers', '@c.png']);
    expect(withText.videoMessageIds).toHaveLength(1);
    expect(withText.failedVideoAttachments ?? []).toEqual([]);
    expect(withText.delivery.attachments[0]).toMatchObject({ type: 'media', messageId: withText.videoMessageIds[0] });
    const pureVideo = send(['--videos', '@v.mp4', '--video-covers', '@c.png']);
    expect(pureVideo.videoMessageIds).toHaveLength(1);
  }, 80000);

  it('文件与视频混合发送时按 files 在前、media 偏移 files.length 的同一套槽位落回执', () => {
    // begin 的槽位顺序是 files 拼接 videos；视频 onResult 用 files.length + index 寻址。
    // 偏移写错时两条回执会错位或落到不存在的槽位（trackingErrors），这里端到端钉住。
    const out = send(['result', '--files', '@a.txt', '--videos', '@v.mp4', '--video-covers', '@c.png']);
    expect(out.attachmentMessageIds).toHaveLength(1);
    expect(out.videoMessageIds).toHaveLength(1);
    expect(out.failedAttachments ?? []).toEqual([]);
    expect(out.failedVideoAttachments ?? []).toEqual([]);
    expect(out.attachmentTrackingErrors ?? []).toEqual([]);
    expect(out.delivery.attachments).toMatchObject([
      { index: 0, type: 'file', status: 'sent', messageId: out.attachmentMessageIds[0] },
      { index: 1, type: 'media', status: 'sent', messageId: out.videoMessageIds[0] },
    ]);
  }, 80000);

  it('交付记录建不起来时正文与附件照常送达且成功退出，只单独报告 attachmentTrackingErrors', () => {
    // begin 发生在正文卡片已送达之后：它的异常若漏出 cmdSend，会被报成整体失败（exit 1），
    // 调用方据此重发就是重复正文，附件也不会再发出。这里让交付目录位置被普通文件占住。
    const out = send(['result', '--files', '@a.txt'], {}, data => {
      mkdirSync(join(data, 'attachments', 'cli_test'), { recursive: true });
      writeFileSync(join(data, 'attachments', 'cli_test', 'deliveries'), 'not a directory');
    });
    expect(out.attachmentMessageIds).toHaveLength(1);
    expect(out.failedAttachments ?? []).toEqual([]);
    expect(out.replyDeliveryId).toBeUndefined();
    expect(out.attachmentTrackingErrors).toHaveLength(1);
  }, 40000);
});
