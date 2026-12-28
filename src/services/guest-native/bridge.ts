import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { inspectNative, type NativeAttempt } from '../../core/guest-governance/native-policy.js';
import type { GuestAgentRequest } from '../../core/guest-governance/workflow.js';
import { locateExecutable } from '../../utils/executable.js';
import { publicText } from '../../core/guest-governance/policy.js';

export type Evidence = (event: Record<string, string | boolean | number | null>) => void;
export type Guard = (attempt: NativeAttempt, source?: string, proposal?: boolean) => { allow: boolean; reason: string };

export function createGuard(request: GuestAgentRequest, cwd: string, evidence?: Evidence, onGrant?: (attempt: NativeAttempt) => void): Guard {
  const forwarded = new Map<string, string>();
  return (attempt, source = 'hook', proposal = false) => {
    request.signal.throwIfAborted();
    if (!request.beforeNative) throw new Error('guest_guard_missing');
    const intent = inspectNative(attempt, cwd);
    if (attempt.name !== 'finish' && publicText(JSON.stringify(attempt.input)) !== JSON.stringify(attempt.input)) intent.spec.effect = 'forbidden';
    // An app-server permission callback can follow a successful hook for
    // the very same tool call. Correlate both ID and exact command. A second
    // hook, another command, or another approval never reuses that decision.
    const id = attempt.callId;
    const repeated = source === 'approval' && !!id && forwarded.get(id) === intent.spec.revision;
    if (repeated) forwarded.delete(id!);
    const { decision, reason } = request.beforeNative(intent, proposal, repeated);
    if (source === 'hook' && decision === 'allow_granted') {
      if (id) forwarded.set(id, intent.spec.revision);
      onGrant?.(attempt);
    }
    evidence?.({ event: 'guard', source, effect: intent.spec.effect, decision,
      ...(attempt.stepIdx !== undefined ? { stepIdx: attempt.stepIdx } : {}),
      tool: intent.action.tool === 'python' ? 'python' : /^(?:bash|exec_command|shell|apply_patch|read|write|edit|run_command|read_file|finish)$/i.test(attempt.name) ? attempt.name : 'other' });
    return { allow: decision === 'allow_readonly' || decision === 'allow_granted', reason };
  };
}

export function normalizeHook(payload: any): NativeAttempt {
  const event = payload?.hook_event_name ?? payload?.hookEventName;
  if (event && event !== 'PreToolUse') throw new Error('guest_event_invalid');
  const name = payload?.toolCall?.name ?? payload?.tool_name ?? payload?.toolName;
  const input = payload?.toolCall?.args ?? payload?.tool_input ?? payload?.toolInput;
  if (typeof name !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) throw new Error('guest_input_invalid');
  const stepIdx = Number.isSafeInteger(payload.stepIdx) && payload.stepIdx >= 0 ? payload.stepIdx : undefined;
  const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId : undefined;
  return { name, input, stepIdx, conversationId, callId: payload.tool_use_id ?? payload.toolCall?.id, cwd: payload.cwd, remote: payload.tool_target_is_remote === true };
}

// Generated from literals for standalone builds too. Capability material only
// exists in the private per-turn profile. Never place it in argv, env or logs.
const client = String.raw`
export async function check(payload) {
  try {
    const res = await fetch(endpoint, { method:'POST', redirect:'error', signal:AbortSignal.timeout(5000),
      headers:{authorization:authorization,'content-type':'application/json'}, body:JSON.stringify(payload) });
    if (res.ok) {
      const answer=await res.json();
      if (typeof answer.allow==='boolean' && typeof answer.reason==='string') return answer;
    }
  } catch {}
  return {allow:false,reason:'Guest guard unavailable. Do not retry.'};
}
`;
const handler = String.raw`
import { check } from './client.mjs';
let result;
try {
  let body='';
  process.stdin.setEncoding('utf8');
  for await(const chunk of process.stdin) {
    body+=chunk;
    if (body.length>65536) throw Error();
  }
  result=await check(JSON.parse(body));
} catch { result={allow:false,reason:'Guest guard denied malformed request.'}; }
if (process.argv[2]==='agy') {
  if (!result.allow) console.log(JSON.stringify({decision:'deny',reason:result.reason}));
} else if (process.argv[2]==='codex' && result.allow) {
  // Codex 0.177.4 treats permissionDecision=allow as a failed hook.
  // A successful empty object continues under the existing sandbox.
  console.log('{}');
} else {
  console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',
    permissionDecision:result.allow?'allow':'deny',permissionDecisionReason:result.reason}}));
}
`;
const pi = String.raw`
import { check } from './client.mjs';
export default function guest(pi) {
  pi.on('tool_call',async event=>{
    const r=await check({tool_name:event.toolName,tool_input:event.input});
    if (!r.allow) return {block:true,reason:r.reason};
  });
}
`;
const open = String.raw`
import { check } from './client.mjs';
export const GuestGuard=async()=>({
  'tool.execute.before':async(input,output)=>{
    const r=await check({tool_name:input.tool,tool_input:output.args});
    if (!r.allow) throw new Error(r.reason);
  }
});
`;

export async function openBridge(dir: string, guard: Guard, agy = false) {
  const authorization = 'Bearer ' + randomBytes(32).toString('hex');
  const expected = Buffer.from(authorization);
  let closed = false;
  const server = createServer(async (req, res) => {
    const provided = Buffer.from(req.headers.authorization ?? '');
    if (closed || req.method !== 'POST' || req.url !== '/' ||
        provided.length !== expected.length || !timingSafeEqual(expected, provided)) {
      res.writeHead(403).end();
      return;
    }
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 65536) throw new Error();
      }
      if (closed) throw new Error();
      const reply = guard(normalizeHook(JSON.parse(body)));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
    } catch { res.writeHead(400).end(); }
  });
  server.requestTimeout = 6000;
  server.maxConnections = 32;
  const close = () => { closed = true; server.close(); server.closeAllConnections(); };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const put = (name: string, content: string) => {
      const path = join(dir, name);
      writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
      return path;
    };
    put('client.mjs', `const endpoint=${JSON.stringify(endpoint)},authorization=${JSON.stringify(authorization)};\n` + client);
    const script = put('hook.mjs', handler);
    const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
    const runner = locateExecutable('node') ?? locateExecutable('bun');
    if (!runner) throw new Error('guest_hook_runtime_unavailable');
    const command = quote(runner) + ' ' + quote(script);
    return { close, script, command: command + (agy ? ' agy' : ''), codexCommand: command + ' codex',
      pi: put('pi.mjs', pi), open: put('open.mjs', open) };
  } catch (err) { close(); throw err; }
}
