import { waitInternalTaskBlock } from './internal-task-block.js';
import { validateInternalTaskBlockRequest } from '../services/internal-task-blocked-store.js';
import { INTERNAL_TASK_REPORT_ROUTE, validateInternalWorkerReport } from '../services/internal-task-worker-runtime.js';
import { readFileSync } from 'node:fs';
import { resolveBotmuxAncestorContext } from './current-actor.js';
import { loopbackFetchImpl } from '../core/loopback-fetch.js';
import { INTERNAL_TASK_CONTROL_ROUTE, parseInternalTaskCommand } from '../core/internal-task-control.js';

/** Normal accepted user tasks call this private host path, not assign run. No
 * user-supplied actor, host secret, target chat, or local target process is used. */
export async function cmdInternalTask(args: string[], deps: {
  context?: typeof resolveBotmuxAncestorContext;
  fetch?: typeof fetch;
  read?: (path: string) => string;
  out?: (value: unknown) => void;
} = {}): Promise<number> {
  const out = deps.out ?? (value => process.stdout.write(`${JSON.stringify(value)}\n`));
  try {
    let command: unknown;
    if (args.length === 2 && args[0] === 'agents' && args[1] === '--json') command = { action: 'agents' };
    else if (args.length === 3 && (args[0] === 'status' || args[0] === 'usage') && args[2] === '--json') command = { action: args[0], parentTaskId: args[1] };
    else if (args.length === 3 && (args[0] === 'submit' || args[0] === 'report' || args[0] === 'block') && args[1] === '--file') {
      const text = (deps.read ?? (path => readFileSync(path, 'utf8')))(args[2]);
      if (Buffer.byteLength(text) > 512 * 1024) throw new Error('internal_command_too_large');
      command = JSON.parse(text);
    } else throw new Error('usage: internal-task agents --json | (status|usage) <parent> --json | submit --file <json>');
    if (args[0] === 'block') {
      validateInternalTaskBlockRequest(command);
      const result = await waitInternalTaskBlock({action:'begin',request:command},{context:deps.context,fetch:deps.fetch});
      out({ok:result.status==='ready',...result});return result.status==='ready'?0:2;
    }
    const reporting = args[0] === 'report';
    if (reporting) validateInternalWorkerReport(command); else parseInternalTaskCommand(command);
    const context = (deps.context ?? resolveBotmuxAncestorContext)();
    const response = await (deps.fetch ?? loopbackFetchImpl)(`http://127.0.0.1:${context.ipcPort}${reporting ? INTERNAL_TASK_REPORT_ROUTE : INTERNAL_TASK_CONTROL_ROUTE}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ sessionId: context.sessionId, ...(reporting ? {report:command} : {command}) }),
    });
    const value = await response.json() as { ok?: boolean };
    out(value); return response.ok && value?.ok === true ? 0 : 2;
  } catch (error) { out({ ok: false, error: error instanceof Error ? error.message : 'internal_task_unavailable' }); return 2; }
}
