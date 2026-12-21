import { useCallback, useEffect, useRef, useState } from 'react';
import type { WecomScheduleBot, WecomScheduleRequest, WecomScheduleTask } from '../../im/wecom/contract/gateway-control.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { useProviderRoster } from './provider-roster.js';
import { ui, t } from './ui.js';

const path = '/api/wecom/schedules';
const emptyBots: WecomScheduleBot[] = [];

export interface WecomScheduleDefinition {
  connectionId: string;
  chatId: string;
  expectedGroupRevision: string;
  name: string;
  prompt: string;
  schedule: string;
}

export function postWecomSchedule(connectionId: string, body: WecomScheduleRequest, signal?: AbortSignal): Promise<Response> {
  return fetch(`${path}/${encodeURIComponent(connectionId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...controlCsrfHeaders() },
    body: JSON.stringify(body),
    signal,
  });
}

export function wecomScheduleError(error: string): string {
  const code = error.replace(/^wecom_schedule_/, '');
  switch (code) {
    case 'connection_not_found':
      return t('schedules.wecom.unavailable');
    case 'invalid_request':
    case 'invalid_time':
    case 'group_unavailable':
    case 'stale':
    case 'already_running':
    case 'not_found':
    case 'unavailable':
    case 'delivery_uncertain':
    case 'send_failed':
    case 'cancelled':
    case 'execution_failed':
      return t(`schedules.wecom.${code}`);
    default: return error;
  }
}

interface Snapshot {
  bots: WecomScheduleBot[];
  unavailableCount: number;
}

function isScheduleTask(value: unknown): value is WecomScheduleTask {
  const task = value as Partial<WecomScheduleTask> | null;
  return typeof task?.id === 'string' && typeof task.revision === 'string'
    && typeof task.name === 'string' && typeof task.prompt === 'string'
    && typeof task.schedule === 'string' && typeof task.chatId === 'string'
    && typeof task.enabled === 'boolean' && typeof task.parsed?.kind === 'string';
}

/** The gateway owns these rows. Never inject them into the Lark SSE store:
 * its reconciliation and its action routes both identify tasks by bare id. */
export function useWecomSchedules() {
  const { hasWecomBots } = useProviderRoster();
  const enabled = ui.authed && ui.hostTerminal && hasWecomBots;
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const active = useRef(false);

  // Close the editor on the acknowledged definition, without waiting for all
  // gateways to refresh. A late reply cannot replace a newer edit or deletion.
  function applySave(connectionId: string, task: unknown, previous?: { taskId: string; revision: string }) {
    if (!active.current || !isScheduleTask(task) || (previous && previous.taskId !== task.id)) return;
    setSnapshot(current => {
      if (!current) return current;
      const bots = current.bots.map(bot => {
        if (bot.connectionId !== connectionId) return bot;
        const index = bot.tasks.findIndex(row => row.id === task.id);
        if (previous ? bot.tasks[index]?.revision !== previous.revision : index !== -1) return bot;
        const tasks = [...bot.tasks];
        tasks[index === -1 ? tasks.length : index] = task;
        return { ...bot, tasks };
      });
      return { ...current, bots };
    });
  }

  const refresh = useCallback(async () => {
    if (!active.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const result = await fetch(path, { cache: 'no-store', signal: controller.signal });
      const data: Snapshot | null = result.ok ? await result.json() : null;
      if (controller.signal.aborted) return;
      if (!data || !Array.isArray(data.bots) || !data.bots.every(bot =>
        typeof bot?.connectionId === 'string' && typeof bot.name === 'string'
        && typeof bot.timeZone === 'string' && Array.isArray(bot.groups)
        && Array.isArray(bot.tasks) && bot.tasks.every(isScheduleTask))) {
        throw new Error('invalid_response');
      }
      setSnapshot(data);
      setFailed(false);
    } catch {
      if (!controller.signal.aborted) {
        setSnapshot(undefined);
        setFailed(true);
      }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      setSnapshot(undefined);
      setFailed(false);
      return;
    }
    active.current = true;
    void refresh();
    const poll = () => { if (!document.hidden && !request.current) void refresh(); };
    const timer = setInterval(poll, 10_000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      active.current = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
      request.current?.abort();
    };
  }, [enabled, refresh]);

  return {
    bots: enabled && snapshot ? snapshot.bots : emptyBots,
    loading: enabled && !snapshot && !failed,
    unavailable: enabled && (failed || Boolean(snapshot?.unavailableCount)),
    applySave,
    refresh,
  };
}
