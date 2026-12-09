import { readPersistedBotNameMap } from './bot-display-name.js';
import { assertReplayWindow, effectId, sharedCard, sharedEffectLock, sharedRow, sharedTransaction, type SharedStore } from '../core/shared-dispatch.js';
import { computeInputHash } from '../utils/canonical-input-hash.js';
import { getMessageThreadId, updateMessage, replyMessage, sendMessage } from '../im/lark/client.js';
import { isTaskTreeCardGone, TASK_TREE_CARD_VERIFY_MS } from './dispatch-task-tree-card.js';
import type { Brand } from '../im/lark/lark-hosts.js';
import { isDispatchTaskTreeCardEnabled } from '../global-config.js';

import { buildOrchestratorReportTrigger } from '../core/report-session-relay.js';
import { findOnlineDaemon } from '../utils/daemon-discovery.js';
import { fetchDaemonIpc } from '../core/daemon-ipc-auth.js';

async function relay(app: string, body: Record<string, unknown>) {
  const daemon = findOnlineDaemon(app);
  if (!daemon) throw new Error('controller_offline');
  const res = await fetchDaemonIpc(daemon.ipcPort, '/api/trigger', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error('controller_relay_http_' + res.status);
}
const transport = { relay, replyMessage, updateMessage, sendMessage, getMessageThreadId, isDispatchTaskTreeCardEnabled, isTaskTreeCardGone };
/** Only the source daemon publishes the signed run's outbox and owns its card. */
export async function projectSharedRun(store: SharedStore, id: string, app: string, brand?: Brand, io = transport, resolveName?: (larkAppId: string) => string | undefined) {
  return sharedEffectLock(store, id, 'projection', async () => {
    const read = () => sharedTransaction(store, id, async current => current);
    let run = await read();
    if (run.sourceApp !== app || !run.root.id) return;
    const root = run.root.id;
    for (const row of run.rows) {
      for (const report of row.reports) {
        const save = () => sharedTransaction(store, id, async (current, commit) => {
          const targetRow = sharedRow(current, row.target);
          const entry = targetRow.reports.find(r => r.id === report.id)!;
          entry.publish = report.publish;
          entry.relay = report.relay;
          targetRow.updatedAt = Date.now();
          commit();
        });
        if (report.publish.id) continue;
        if (report.publish.unknown) continue;
        if (report.publish.at === undefined) { report.publish.at = Date.now(); await save(); }
        const fence = () => assertReplayWindow(report.publish);
        try {
          fence();
          report.publish.id = await io.replyMessage(app, root, row.target + ' · ' + report.status + '\n' + report.content,
            'text', true, effectId(id, row.target, report.id, 'publish'), { chatId: run.chat }, { beforeWrite: fence });
          delete report.publish.error;
          await save();
        } catch (error) {
          report.publish.error = String(error).slice(0, 200);
          if (Date.now() - report.publish.at >= 50 * 60_000) report.publish.unknown = true;
          await save();
          // A resumable send retains ordering. An expired send must not strand later updates.
          if (!report.publish.unknown) break;
        }
      }
    }
    for (const row of run.rows) {
      for (const report of row.reports) {
        const save = () => sharedTransaction(store, id, async (current, commit) => {
          const targetRow = sharedRow(current, row.target);
          const entry = targetRow.reports.find(r => r.id === report.id)!;
          entry.relay = report.relay;
          targetRow.updatedAt = Date.now();
          commit();
        });
        if (!report.relay || report.relay.id || report.relay.unknown || !report.publish.id) continue;
        if (report.relay.at === undefined) { report.relay.at = Date.now(); await save(); }
        const requestId = effectId(run.id, row.target, report.id, 'relay');
        try {
          assertReplayWindow(report.relay);
          await io.relay(app, buildOrchestratorReportTrigger({
            ok: true, dispatchRoot: root, source: { sessionId: report.session, larkAppId: row.target, chatId: run.chat },
            target: { sessionId: run.sourceSession, larkAppId: app }, sourceName: row.target,
            content: report.content, projectUpdate: { status: report.status },
          }, { requestId, turnIdempotencyKey: requestId, receivedAt: new Date(report.relay.at).toISOString(), publishedMessageId: report.publish.id }));
          report.relay.id = requestId;
          delete report.relay.error;
        } catch (err) {
          report.relay.error = String(err).slice(0, 200);
          if (Date.now() - report.relay.at >= 50 * 60_000) report.relay.unknown = true;
        }
        await save();
        if (!report.relay.id) break;
      }
    }
    if (!io.isDispatchTaskTreeCardEnabled()) return;
    run = await read();
    const save = () => sharedTransaction(store, id, async (current, commit) => {
      current.card = run.card;
      current.thread = run.thread;
      current.cardDigest = run.cardDigest;
      current.cardGeneration = run.cardGeneration;
      current.checkedAt = run.checkedAt;
      commit();
    });
    const persistedNames = readPersistedBotNameMap(store.dir);
    // Honor the unified display-name priority (bots.json displayName > live >
    // persisted Feishu name) when the daemon injects a resolver; otherwise the
    // persisted map alone (unit tests / standalone callers) is used.
    const names = new Map<string, string>();
    for (const row of run.rows) {
      const resolved = resolveName?.(row.target) ?? persistedNames.get(row.target);
      if (resolved) names.set(row.target, resolved);
    }
    const digest = computeInputHash([run.title, run.thread ?? null, run.rows.map(row => [row.target, names.get(row.target) ?? row.target, row.role ?? '', row.kickoff?.id ?? '',
      row.accepted ?? false, row.timedOut ?? false, row.error ?? '', row.reports.at(-1)?.id ?? ''])]);
    if (run.card?.id && run.cardDigest === digest && Date.now() - (run.checkedAt ?? 0) < TASK_TREE_CARD_VERIFY_MS) return;
    if (!run.thread) run.thread = await io.getMessageThreadId(app, root, { timeoutMs: 2000 }).catch(() => null) ?? undefined;
    const content = JSON.stringify(sharedCard(run, brand, names));
    if (run.card?.id) {
      try { await io.updateMessage(app, run.card.id, content); }
      catch (err) {
        if (!io.isTaskTreeCardGone(err)) throw err;
        run.card = undefined;
        run.cardGeneration++;
        await save();
      }
    }
    if (!run.card?.id) {
      run.card ??= { at: Date.now() };
      await save();
      const fence = () => assertReplayWindow(run.card!);
      fence();
      run.card.id = await io.sendMessage(app, run.chat, content, 'interactive', effectId(id, 'card', String(run.cardGeneration)), undefined, { beforeWrite: fence });
    }
    run.cardDigest = digest;
    run.checkedAt = Date.now();
    await save();
  });
}
