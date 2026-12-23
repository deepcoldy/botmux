import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SuperAgentStore, superAgentDbPath } from '../src/core/superagent/store.js';

/**
 * P2-2 回归：finalOnly 过期/关闭事件在 output-control 层必须返回正式 suppressed
 * receipt，而不是进入 TurnSendLedger 后因无 messageId 抛 output_publication_unconfirmed
 * （那会把有意抑制变成 pending/attention/重试）。
 *
 * 这里只驱动到外层函数的守卫早退分支：守卫在读取 control/ds 其它字段之前返回，
 * 因此用最小桩即可；DB 用真实 SQLite。
 */
describe('deliverFinalOutputWithOutputControl finalOnly 抑制收口', () => {
  const dirs: string[] = [];
  const prevSessionDataDir = process.env.SESSION_DATA_DIR;

  afterEach(() => {
    if (prevSessionDataDir === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = prevSessionDataDir;
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('工单关闭后以 home 落点调用：返回 suppressed receipt 且不抛 ledger 错误', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-sa-outctrl-'));
    dirs.push(dir);
    process.env.SESSION_DATA_DIR = dir;

    const turnId = 'sa-relay:cli_router:T-1:sess_w_1:turn_1';
    const store = new SuperAgentStore(superAgentDbPath(dir));
    try {
      store.createTicket({
        routerAppId: 'cli_router',
        title: '关闭',
        summary: 'x',
        originChatId: 'oc_origin',
        ownerOpenId: 'ou_owner',
        workerAppId: 'cli_router',
        workerChatId: 'oc_worker_pool',
        workerThreadRoot: 'om_root',
        workerSessionId: 'sess_w_1',
        now: 10_000,
      });
      store.beginTicketTurn('cli_router', 'T-1', 'turn_1');
      store.recordInternalCompletionDelivered({
        routerAppId: 'cli_router',
        turnId,
        ticketId: 'T-1',
        originChatId: 'oc_origin',
        targetChatId: 'oc_home',
        prompt: 'p',
        stale: false,
        workerSessionId: 'sess_w_1',
        workerTurnId: 'turn_1',
        receiptKind: 'explicit',
        now: 10_000,
      });
      store.updateTicket('cli_router', 'T-1', { status: 'closed', now: 20_000 });
    } finally {
      store.close();
    }

    const { __testOnly_deliverFinalOutputWithOutputControl: deliver } = await import('../src/core/worker-pool.js');
    const ds = { larkAppId: 'cli_router', chatId: 'oc_home' } as any;
    const msg = { turnId } as any;

    const receipt = await deliver(ds, msg, 'tag', {} as any);
    expect(receipt).toMatchObject({ status: 'suppressed' });
    expect(String(receipt?.owner ?? '')).toContain('ticket_closed');
  });
});
