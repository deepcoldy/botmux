import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runDoubaoAcp, DoubaoAcpTurnStopError, type DoubaoAcpOptions } from '../src/services/doubao-acp.js';
import { createDoubaoAcpAdapter } from '../src/adapters/cli/doubao-acp.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { doubaoTransport } from '../src/services/doubao-transport.js';
import { hasAppRunnerOscControlChannel, hasStructuredBridgeTurnTerminal } from '../src/services/turn-terminal-capability.js';
import { runnerFinalOutcome } from '../src/services/runner-final-outcome.js';
import { supportsTranscriptReplyDeliveryForBot, supportsZeroPromptInjection } from '../src/core/zero-prompt-support.js';
import { botConfigInvariantError, zeroPromptBackendChangeError } from '../src/services/bot-config-invariants.js';
import { normalizeDoubaoReplyImages } from '../src/services/doubao-rich-media.js';
import { supportsLocalLauncher } from '../src/core/cli-launcher-command.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(mode = '') {
  const root = mkdtempSync(join(tmpdir(), 'botmux-doubao-acp-')); roots.push(root);
  const executable = join(root, 'doubao');
  const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
  writeFileSync(executable, `#!/bin/sh\nexec ${[tsRunnerPrefix().command, resolve('test/fixtures/fake-doubao-acp.mjs')].map(quote).join(' ')} "$@"\n`, { mode: 0o700 });
  const log = join(root, 'calls.jsonl'); writeFileSync(log, '');
  const sessions: string[] = [];
  const options: DoubaoAcpOptions = {
    executable, cwd: root,
    env: {
      ...process.env, DOUBAO_TEST_LOG: log, DOUBAO_TEST_MODE: mode,
      BOTMUX_OWNER_OPEN_ID: 'ou_owner', __OWNER_OPEN_ID: 'ou_stale',
    },
    content: 'test prompt', permissionMode: 'bypass_permissions', onSession: id => sessions.push(id),
  };
  return {
    root, log, sessions, options,
    calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) as Array<Record<string, any>>,
  };
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Doubao ACP peer did not record the expected request');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe('Doubao ACP protocol', () => {
  it('initializes with a product name, creates a native session and streams only the clean final segment', async () => {
    const f = fixture();
    const thoughts: string[] = []; const tools: string[] = []; const updates: string[] = [];
    const content = '<user_message>\n中文 😀 line\n'.repeat(100) + '</user_message>';
    expect(await runDoubaoAcp({
      ...f.options, content, model: 'doubao-pro', effort: 'high', additionalDirectories: ['/workspace/dependency'],
      onThought: text => thoughts.push(text), onTool: title => tools.push(title),
      onUpdate: update => updates.push(String(update.sessionUpdate)),
    }, new AbortController().signal)).toBe('中文 clean answer');
    expect(f.sessions).toEqual(['38450922917357570']);
    expect(thoughts.join('')).toContain('thinking aloud');
    expect(tools.some(title => title.includes('Read fixture'))).toBe(true);
    expect(updates).toEqual(expect.arrayContaining(['agent_thought_chunk', 'plan', 'tool_call', 'tool_call_update', 'agent_message_chunk']));
    const calls = f.calls();
    expect(calls[0]?.method).toBe('initialize');
    expect(calls[0]?.params.clientInfo.name).toBe('botmux');
    const created = calls.find(call => call.method === 'session/new');
    expect(created?.params).toEqual({
      cwd: f.root, mcpServers: [], additionalDirectories: ['/workspace/dependency'],
    });
    expect(created?.params).not.toHaveProperty('systemPrompt');
    expect(created?.args).toEqual(expect.arrayContaining([
      'acp', 'serve', '--permission-mode', 'bypass_permissions', '-C', f.root,
      '--model', 'doubao-pro', '--effort', 'high',
    ]));
    expect(calls.find(call => call.method === 'session/prompt')?.params).toEqual({
      sessionId: '38450922917357570', prompt: [{ type: 'text', text: content }],
    });
    expect(calls.every(call => call.owner === 'ou_owner' && call.legacyOwner === 'ou_owner' && call.updateCheck === '1')).toBe(true);
  });

  it('restores only the exact native id and ignores replayed history', async () => {
    const f = fixture();
    expect(await runDoubaoAcp({ ...f.options, nativeSessionId: '38450922917357570' }, new AbortController().signal))
      .toBe('中文 clean answer');
    const calls = f.calls();
    expect(calls.some(call => call.method === 'session/new')).toBe(false);
    expect(calls.find(call => call.method === 'session/load')?.params).toEqual({
      cwd: f.root, mcpServers: [], sessionId: '38450922917357570',
    });
  });

  it.each(['wrong-load', 'no-restore'])('fails closed instead of creating a new session on %s', async mode => {
    const f = fixture(mode);
    await expect(runDoubaoAcp({ ...f.options, nativeSessionId: '38450922917357570' }, new AbortController().signal)).rejects.toThrow();
    expect(f.calls().some(call => call.method === 'session/new' || call.method === 'session/prompt')).toBe(false);
  });

  it('answers permission requests with the advertised allow-once id', async () => {
    const f = fixture('permission');
    await expect(runDoubaoAcp(f.options, new AbortController().signal)).resolves.toBe('中文 clean answer');
    const response = f.calls().find(call => call.id === 'permission-3');
    expect(response?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
  });

  it('cancels rather than inventing approval when no allow option exists', async () => {
    const f = fixture('no-allow');
    await expect(runDoubaoAcp(f.options, new AbortController().signal)).resolves.toBe('中文 clean answer');
    const response = f.calls().find(call => call.id === 'permission-3');
    expect(response?.result).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('uses the last native message when message ids change without a tool', async () => {
    const f = fixture('message-boundary');
    await expect(runDoubaoAcp(f.options, new AbortController().signal)).resolves.toBe('second answer');
  });

  it.each(['late-tool-update', 'late-tool-update-noid'])('keeps already-streamed answer when a late tool_call_update arrives (%s)', async mode => {
    const f = fixture(mode);
    await expect(runDoubaoAcp(f.options, new AbortController().signal)).resolves.toBe('BEFORE|MORE|AFTER');
  });

  it('keeps ACP final text compatible with native rich-media normalization', async () => {
    const f = fixture('rich-media');
    const content = await runDoubaoAcp(f.options, new AbortController().signal);
    expect(normalizeDoubaoReplyImages(content)).toBe('![图片 1](/tmp/chart%20%281%29.png)');
  });

  it('drops interim narration after a tool even when chunks have no message ids', async () => {
    const f = fixture('tool-no-message-id');
    await expect(runDoubaoAcp(f.options, new AbortController().signal)).resolves.toBe('中文 clean answer');
  });

  it.each(['max-tokens', 'refusal', 'native-cancel'])('does not report stopReason %s as success', async mode => {
    const f = fixture(mode);
    const error = await runDoubaoAcp(f.options, new AbortController().signal).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(DoubaoAcpTurnStopError);
    expect((error as DoubaoAcpTurnStopError).stopReason).toBe(mode === 'max-tokens' ? 'max_tokens' : mode === 'native-cancel' ? 'cancelled' : 'refusal');
  });

  it.each(['invalid-json', 'foreign-update', 'bad-id', 'crash'])('rejects protocol/process failure %s', async mode => {
    const f = fixture(mode);
    await expect(runDoubaoAcp(f.options, new AbortController().signal)).rejects.toThrow();
  });

  it('respawns after a child crash and resumes the exact learned session on the next turn', async () => {
    const f = fixture('crash-once');
    await expect(runDoubaoAcp(f.options, new AbortController().signal)).rejects.toThrow(/process exited/);
    expect(f.sessions).toEqual(['38450922917357570']);
    await expect(runDoubaoAcp({ ...f.options, nativeSessionId: f.sessions[0] }, new AbortController().signal))
      .resolves.toBe('中文 clean answer');
    const methods = f.calls().filter(call => call.method === 'session/new' || call.method === 'session/load').map(call => call.method);
    expect(methods).toEqual(['session/new', 'session/load']);
  });

  it('sends session/cancel and reaps only the owned native process', async () => {
    const f = fixture('hang');
    const controller = new AbortController();
    const rejected = runDoubaoAcp(f.options, controller.signal).catch((error: unknown) => error);
    await until(() => f.calls().some(call => call.method === 'session/prompt'));
    const pid = f.calls()[0]?.pid as number;
    controller.abort();
    expect(await rejected).toBeInstanceOf(Error);
    await until(() => f.calls().some(call => call.method === 'session/cancel'));
    expect(f.calls().find(call => call.method === 'session/cancel')?.params).toEqual({ sessionId: '38450922917357570' });
    await until(() => {
      try { return /^[ZX]/.test(execFileSync('ps', ['-p', String(pid), '-o', 'stat='], {
        encoding: 'utf8', timeout: 1_000, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()); } catch { return true; }
    });
    expect(() => process.kill(process.pid, 0)).not.toThrow();
  });
});

describe('Doubao ACP opt-in and delivery capabilities', () => {
  it('keeps terminal as the default and isolates ACP options from other CLIs', () => {
    expect(doubaoTransport(undefined)).toBe('terminal');
    expect(createCliAdapterSync('doubao', '/bin/true').runnerFramedInput).not.toBe(true);
    const terminal = createCliAdapterSync('doubao', '/bin/true');
    const acp = createCliAdapterSync('doubao', '/bin/true', { doubaoTransport: 'acp' });
    expect(acp.runnerFramedInput).toBe(true);
    expect(acp.reliableTurnTerminal).toBe(true);
    expect(acp.supportsTypeAhead).toBe(false);
    expect(acp.bridgeSpec).toBeUndefined();
    expect(terminal.bridgeSpec).toBeDefined();
    expect(createCliAdapterSync('codex', '/bin/true', { doubaoTransport: 'acp' }).runnerFramedInput).not.toBe(true);
    expect(hasAppRunnerOscControlChannel('doubao', terminal)).toBe(false);
    expect(hasAppRunnerOscControlChannel('doubao', acp)).toBe(true);
    expect(hasStructuredBridgeTurnTerminal({ cliId: 'doubao', adapter: terminal })).toBe(true);
    expect(hasStructuredBridgeTurnTerminal({ cliId: 'doubao', adapter: acp })).toBe(false);
    expect(supportsLocalLauncher('doubao')).toBe(true);
    expect(supportsLocalLauncher('doubao', 'terminal', 'acp')).toBe(false);
    expect(supportsLocalLauncher('codex', 'terminal', 'acp')).toBe(true);
  });

  it('builds framed runner input without TUI capture ids or screen reads', async () => {
    const adapter = createDoubaoAcpAdapter('/bin/true');
    const args = adapter.buildArgs({
      sessionId: 's', resume: true, resumeSessionId: '38450922917357570', workingDir: '/work',
      model: 'doubao-pro', reasoningEffort: 'high', additionalDirs: ['/dependency'],
    });
    expect(args).toEqual(expect.arrayContaining([
      '--doubao-bin', '/bin/true', '--permission-mode', 'bypass_permissions', '--native-session-id', '38450922917357570',
      '--cwd', '/work', '--model', 'doubao-pro', '--effort', 'high', '--additional-dir', '/dependency',
    ]));
    expect(() => adapter.buildArgs({ sessionId: 's', resume: false, disableCliBypass: true })).toThrow(/auto-approved tools/);
    expect(adapter.buildResumeCommand?.({ sessionId: 's', cliSessionId: '38450922917357570' })).toBe('doubao --resume 38450922917357570');
    let written = '';
    const result = await adapter.writeInput({ write: data => { written += data; } }, 'original\ncontent', { turnId: 'turn-1', dispatchAttempt: 2 });
    expect(result.submitted).toBe(true);
    const line = written.trimEnd();
    expect(line.startsWith('::botmux-doubao:')).toBe(true);
    expect(line).not.toContain('botmux_input_id');
    const frame = JSON.parse(Buffer.from(line.slice('::botmux-doubao:'.length), 'base64').toString('utf8'));
    expect(frame).toMatchObject({ type: 'message', content: 'original\ncontent', replyTurnId: 'turn-1', replyDispatchAttempt: 2 });
  });

  it('uses runner outcomes and permits ACP transcript delivery under scratch without relaxing terminal', () => {
    expect(runnerFinalOutcome('doubao', undefined).status).toBe('completed');
    expect(runnerFinalOutcome('doubao', 'cancelled').status).toBe('cancelled');
    expect(runnerFinalOutcome('doubao', 'execution_failed').status).toBe('failed');
    expect(supportsZeroPromptInjection('doubao', { sandbox: 'scratch' })).toBe(false);
    expect(supportsZeroPromptInjection('doubao', { sandbox: 'scratch', doubaoTransport: 'acp' })).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot('doubao', { sandbox: 'scratch' })).toBe(false);
    expect(supportsTranscriptReplyDeliveryForBot('doubao', { sandbox: 'scratch', doubaoTransport: 'acp' })).toBe(true);
    expect(botConfigInvariantError({ cliId: 'doubao', sandbox: 'scratch', replyDelivery: 'transcript' })).toBe('reply_delivery_unsupported');
    expect(botConfigInvariantError({ cliId: 'doubao', sandbox: 'scratch', replyDelivery: 'transcript', env: { DOUBAO_BOTMUX_TRANSPORT: 'acp' } })).toBeUndefined();
    expect(botConfigInvariantError({ cliId: 'doubao', sandbox: 'scratch', promptInjection: 'none', env: { DOUBAO_BOTMUX_TRANSPORT: 'acp' } })).toBeUndefined();
    expect(zeroPromptBackendChangeError(
      { cliId: 'doubao', backendType: 'pty', promptInjection: 'none', env: { DOUBAO_BOTMUX_TRANSPORT: 'acp' } },
      'doubao', 'zmx', 'pty',
    )).toBe('zero_prompt_zmx_unsupported');
    expect(zeroPromptBackendChangeError(
      { cliId: 'doubao', backendType: 'pty', promptInjection: 'none' }, 'doubao', 'zmx', 'pty',
    )).toBeUndefined();
  });
});
