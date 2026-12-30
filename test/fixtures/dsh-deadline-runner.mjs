// A clock local to this runner. Clock ticks travel on the fake engine's
// stdout so a delayed reader always observes them in order with native events.
import { appendFileSync } from 'node:fs';
import { mock } from 'node:test';
import { JsonRpcStdioCore } from '../../src/utils/jsonrpc-stdio.js';

mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const push = JsonRpcStdioCore.prototype.push;
let tail = '';
let elapsed = 0;
JsonRpcStdioCore.prototype.push = function (chunk) {
  const lines = (tail + chunk).split('\n');
  tail = lines.pop();
  for (const line of lines) {
    if (!line) continue;
    const { method, params } = JSON.parse(line);
    if (method === 'fixture/clock') {
      const { at } = params;
      process.stderr.write(`[clock ${at}]\n`);
      mock.timers.tick(at - elapsed);
      elapsed = at;
      continue;
    }
    push.call(this, line + '\n');
    const event = params?.event;
    if (elapsed && event?.type === 'turn/start') {
      appendFileSync(process.env.FAKE_DSH_LOG,
        JSON.stringify({ advTimerSummaryTurn: event.data.turn, at: elapsed }) + '\n');
    }
  }
};

await import('../../src/dsh-runner.js');
