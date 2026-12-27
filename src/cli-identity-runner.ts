import { resolveBotmuxAncestorContext, resolveCurrentActor } from './cli/current-actor.js';
import { parseArgs } from 'node:util';
import { CurrentExecutionIdentityError, resolveCurrentExecutionIdentity, resolveGitWebhookTurn } from './cli/current-execution.js';
import { IDENTITY_ROUTE_TOOLS } from './services/trigger-user-auth.js';
import { isBytedcliIdentityRegion } from './platform/bytedcli-grant-regions.js';
import { identityRefusalLines } from './cli/identity-refusal-guidance.js';
import { writeAndFlush } from './cli/stdout-flush.js';

// Governed tools plus the Codebase and Bits CLI companions that mirror bytedcli's
// identity; kept in sync with the companion tools in core/cli-identity.ts
// (a compile-entry test pins the runner wiring end to end).
const IDENTITY_TOOLS = IDENTITY_ROUTE_TOOLS;

let requestedTool = 'tool';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === '__cli-identity-runner') args.shift();
  if (args.length === 1 && args[0] === '--git-actor-email') {
    const { ipcPort, fallbackIpcPort, sessionId } = resolveBotmuxAncestorContext();
    const { actor } = await resolveCurrentActor({ ipcPort, fallbackIpcPort, sessionId });
    process.stdout.write(actor.email);
    return;
  }
  const { values } = parseArgs({ args, options: {
    'git-webhook-turn': { type: 'boolean' },
    'data-dir': { type: 'string' }, 'session-id': { type: 'string' },
    'app-id': { type: 'string' }, 'ipc-port': { type: 'string' }, tool: { type: 'string' }, region: { type: 'string' },
    codebase: { type: 'boolean' }, 'codebase-jwt': { type: 'boolean' },
  } });
  if (values['git-webhook-turn']) {
    process.stdout.write(await resolveGitWebhookTurn({
      ipcPort: Number(values['ipc-port']), sessionId: values['session-id'] ?? '', larkAppId: values['app-id'] ?? '',
    }));
    return;
  }
  const { tool, region, codebase } = values;
  if (tool && (IDENTITY_TOOLS as readonly string[]).includes(tool)) requestedTool = tool;
  if (!values['session-id'] || !values['app-id']
    || !(IDENTITY_TOOLS as readonly string[]).includes(tool ?? '')
    || (region !== undefined && (tool !== 'bytedcli' || !isBytedcliIdentityRegion(region)))
    || (codebase && (tool !== 'bytedcli' || region !== undefined))) {
    throw new CurrentExecutionIdentityError('current_execution_route_unavailable', 'invalid_invocation');
  }
  const execution = await resolveCurrentExecutionIdentity({
    ipcPort: Number(values['ipc-port']), sessionId: values['session-id'], larkAppId: values['app-id'],
    tool: tool!, as: process.env.BOTMUX_AS || undefined, region, codebase: codebase || undefined,
    needsCodebase: values['codebase-jwt'],
  });
  // The daemon proved the caller's lineage and returns the identity env
  // ASSIGNMENTS themselves. Print only the body for the wrapper to eval. The
  // body is chosen by the daemon alone; the only path it may carry is the
  // per-person HOME the daemon derived (bytedcli), never one the session picks.
  // The compiled entry calls process.exit() immediately after this module
  // settles (src/cli.ts __cli-identity-runner dispatch). Await the write
  // callback: on a saturated or degraded pipe the chunk is still buffered in
  // user space when write() returns, and exiting then truncates the body the
  // wrapper evals. The callback only fires once the stream has flushed.
  await writeAndFlush(process.stdout, execution.env);
}

await main().catch(error => {
  // The wrapper exits 77 on any failure here; these lines are all the person
  // and their agent get, so name the failing step and what to do about it.
  const lines = error instanceof CurrentExecutionIdentityError
    ? identityRefusalLines(requestedTool, error.code, error.reason,
      error.authorizeUrl ? { authorizeUrl: error.authorizeUrl } : undefined)
    : [`botmux: ${error instanceof Error ? error.message : 'current_execution_unverified'}`];
  process.stderr.write(`${lines.join('\n')}\n`);
  process.exitCode = 77;
});
