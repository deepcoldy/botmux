import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { observeToolResult } from './tool-result.js';
import { randomUUID } from 'node:crypto';
import { JsonRpcStdioCore, type JsonRpcMessage } from '../../utils/jsonrpc-stdio.js';
import type { spawnOwnedModelProcess } from '../constrained-invocation/native-process.js';
import type { Evidence, Guard } from './bridge.js';

type Child = ReturnType<typeof spawnOwnedModelProcess>;
export type RpcOptions = {
  profileDir: string; cwd: string; model: string; effort?: string; prompt: string; approved: boolean;
  guard: Guard; evidence?: Evidence; cli: string; hook: string;
};

export function approvalResponse(method: string, p: any, guard: Guard, file?: any) {
  if (method === 'item/commandExecution/requestApproval') {
    if (!p.command || p.additionalPermissions || p.networkApprovalContext || p.kind && p.kind !== 'command') return { decision: 'decline' };
    const result = guard({ name: 'Bash', callId: p.itemId, cwd: p.cwd, input: { command: p.command } }, 'approval');
    return { decision: result.allow ? 'accept' : 'decline' };
  }
  if (method === 'item/fileChange/requestApproval') {
    // The request itself carries no paths. Never grant a directory or accept
    // a missing item. Bind to the corresponding item/started event.
    const changes = file?.changes;
    if (p.grantRoot || !changes?.length || changes.some((c: any) => !c.path)) return { decision: 'decline' };
    const answer = guard({ name: 'fileChange', input: { changes } }, 'approval');
    return { decision: answer.allow ? 'accept' : 'decline' };
  }
  if (method.startsWith('mcpServer/')) {
    // Elicitation is not an execution request and cannot establish the tool
    // scope or supply answers, credentials or an authorization URL.
    if (p.mode !== 'url' && p.serverName && p.toolName && p.arguments) {
      const result = guard({ name: 'mcp__' + p.serverName + '__' + p.toolName, input: p.arguments }, 'approval');
      if (result.allow && method !== 'mcpServer/elicitation/request') return { action: 'accept', content: {} };
    }
    return { action: 'decline', content: null };
  }
  if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
  throw new Error('guest_unexpected_request');
}

export async function runRpc(child: Child, o: RpcOptions): Promise<string> {
  let resolve!: (answer: string) => void;
  let reject!: (err: Error) => void;
  const done = new Promise<string>((ok, fail) => { resolve = ok; reject = fail; });
  void done.catch(() => {});
  let thread: string | undefined;
  let turn: string | undefined;
  let answer = '';
  const files = new Map<string, any>();
  const codex = o.cli === 'codex-app';
  const dsh = o.cli === 'dsh' || o.cli === 'dsh-tui';
  const send = (data: JsonRpcMessage) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
  const fail = (error: Error) => { reject(error); rpc.failAll(error); };
  const onMessage = ({ id, method, params: p }: JsonRpcMessage) => {
    if (id !== undefined) {
      if (codex && thread && turn && p?.threadId === thread && p.turnId === turn) {
        send({ id, result: approvalResponse(method, p, o.guard, files.get(p.itemId)) });
      } else if (!codex && method === 'session/request_permission' && thread && p.sessionId === thread) {
        const call = p.toolCall;
        const kind = call?.kind;
        const result = call?.rawInput && o.guard({ name: kind === 'execute' ? 'shell' : kind, input: call.rawInput }, 'acp');
        const selected = p.options?.find((v: any) => v.kind === (result?.allow ? 'allow_once' : 'reject_once'));
        send({ id, result: { outcome: selected ? { outcome: 'selected', optionId: selected.optionId } : { outcome: 'cancelled' } } });
      } else send({ id, error: { code: -32601, message: 'Request denied' } });
      return;
    }
    if (codex && thread && p?.threadId === thread) {
      if (method === 'model/rerouted') throw new Error('guest_model_changed');
      if (turn && (p.turnId ?? p.turn?.id) !== turn) return;
      // A failed check can precede both the turn/start continuation and a
      // successful tool result. This ephemeral thread owns exactly one turn.
      if (method === 'hook/completed' && p.run?.eventName === 'preToolUse' &&
          !['completed', 'blocked'].includes(p.run.status)) throw new Error('guest_hook_failed');
      if (!turn) return;
      if (method === 'item/started' && p.item?.type === 'fileChange') files.set(p.item.id, p.item);
      if (method === 'item/completed') {
        const { type, status, exitCode, phase, text } = p.item;
        if (type === 'agentMessage' && phase !== 'commentary') answer = text;
        if (type === 'commandExecution' || type === 'fileChange') {
          o.evidence?.({ event: type, status, exitCode: exitCode ?? null });
        }
      }
      if (method === 'thread/tokenUsage/updated') o.evidence?.({ event: 'usage', tokens: p.tokenUsage?.total?.totalTokens ?? null });
      if (method === 'turn/completed') {
        if (p.turn.status !== 'completed') throw new Error('guest_turn_failed');
        resolve(answer);
      }
    } else if (dsh && thread && p?.sessionId === thread) {
      if (method === 'session.event' && p.event?.type === 'tool/result') {
        const content = p.event.data?.message?.content;
        observeToolResult(o.evidence, 'dsh', p.event.data, ...(Array.isArray(content) ? content : []));
      }
      if (method === 'session.event' && p.event?.type === 'turn/end' && p.event.data?.reason?.kind === 'error') {
        throw new Error('guest_turn_failed');
      }
      if (method === 'session.event' && p.event?.type === 'assistant/message') {
        answer = p.event.data.message.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
      }
      if (method === 'session.status' && p.status === 'idle' && answer) resolve(answer);
    } else if (method === 'session/update' && thread && p.sessionId === thread &&
        ['tool_call', 'tool_call_update'].includes(p.update?.sessionUpdate)) {
      observeToolResult(o.evidence, 'acp', p.update, p.update.rawOutput, p.update.rawOutput?.metadata);
    } else if (method === 'session/update' && thread && p.sessionId === thread &&
        p.update?.sessionUpdate === 'agent_message_chunk' && p.update.content?.type === 'text') {
      answer += p.update.content.text;
    }
  };
  const rpc = new JsonRpcStdioCore({
    dispatch: 'microtask', mapRpcError: method => new Error('guest_rpc_' + method),
    onInvalidLine: () => fail(new Error('guest_rpc_malformed')),
    onMessage: msg => { try { onMessage(msg); } catch (e) { fail(e as Error); } },
  });
  const request = (method: string, params: unknown) => {
    const id = rpc.nextId();
    const pending = rpc.track(id, method);
    send({ id, method, params });
    return pending;
  };
  child.stdout.setEncoding('utf8').on('data', data => rpc.push(data));
  child.once('close', () => fail(new Error('guest_rpc_closed')));
  if (codex) {
    await request('initialize', { clientInfo: { name: 'botmux-guest', version: '1' }, capabilities: { experimentalApi: true } });
    // app-server may list enabled but untrusted hooks even with the CLI
    // hook-trust flag. Pin only our own command and verify trust on the
    // resulting ephemeral thread before sending a single user input.
    const discovered = await request('hooks/list', { cwds: [o.cwd] });
    const enabled = discovered.data.flatMap((group: any) => group.hooks).filter((h: any) => h.enabled);
    const [hook] = enabled;
    if (enabled.length !== 1 || hook.sourcePath !== join(o.profileDir, 'hooks.json') || hook.command !== o.hook ||
        hook.eventName !== 'preToolUse' || hook.matcher || hook.async || !hook.currentHash) throw new Error('guest_hook_invalid');
    appendFileSync(join(o.profileDir, 'config.toml'),
      `\n[hooks.state.${JSON.stringify(hook.key)}]\ntrusted_hash=${JSON.stringify(hook.currentHash)}\n`);
    const started = await request('thread/start', {
      model: o.model, cwd: o.cwd, ephemeral: true, approvalPolicy: 'on-request', approvalsReviewer: 'user',
      sandbox: o.approved ? 'workspace-write' : 'read-only',
      config: o.effort ? { model_reasoning_effort: o.effort } : {},
    });
    thread = started.thread?.id;
    if (!thread || !started.thread.ephemeral || started.model !== o.model || started.modelProvider !== 'openai'
        || (o.effort && started.reasoningEffort !== o.effort) || started.approvalPolicy !== 'on-request'
        || started.approvalsReviewer !== 'user' || started.sandbox?.type !== (o.approved ? 'workspaceWrite' : 'readOnly')) {
      throw new Error('guest_native_profile_mismatch');
    }
    const listed = await request('hooks/list', { threadId: thread });
    const hooks = listed.data.flatMap((group: any) => group.hooks).filter((h: any) => h.enabled);
    if (hooks.length !== 1 || hooks[0].trustStatus !== 'trusted' || hooks[0].currentHash !== hook.currentHash || hooks[0].command !== o.hook || hooks[0].eventName !== 'preToolUse') throw new Error('guest_hook_missing');
    o.evidence?.({ event: 'thread/start', model: started.model, effort: started.reasoningEffort, ephemeral: true,
      provider: started.modelProvider, sandbox: started.sandbox.type, hook: true, reviewer: started.approvalsReviewer });
    const result = await request('turn/start', { threadId: thread, input: [{ type: 'text', text: o.prompt }], effort: o.effort });
    turn = result.turn?.id;
    if (!turn) throw new Error('guest_native_turn_missing');
    return done;
  }
  if (dsh) {
    thread = randomUUID();
    const [provider, ...rest] = o.model.split('/');
    await request('initialize', { cwd: o.cwd, provider: rest.length ? provider : 'deepseek',
      model: rest.length ? rest.join('/') : o.model, reasoningEffort: o.effort, maxTokens: 49152 });
    await request('session/prompt', { sessionId: thread, contentBlocks: [{ type: 'text', text: o.prompt }] });
    return done;
  }
  await request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'botmux', version: '1' } });
  const created = await request('session/new', { cwd: o.cwd, mcpServers: [] });
  thread = created.sessionId;
  if (!thread) throw new Error('guest_session_missing');
  const selector = created.configOptions?.find((c: any) => c.category === 'model' || c.id === 'model');
  if (o.cli === 'doubao') {
    // --model was already passed to the fresh acp serve process.
  } else if (selector) {
    if (selector.currentValue !== o.model) await request('session/set_config_option', { sessionId: thread, configId: selector.id, value: o.model });
  } else if (created.models?.currentModelId !== o.model) {
    await request('session/set_model', { sessionId: thread, modelId: o.model });
  }
  const result = await request('session/prompt', { sessionId: thread, prompt: [{ type: 'text', text: o.prompt }] });
  if (result.stopReason !== 'end_turn') throw new Error('guest_turn_failed');
  return answer;
}
