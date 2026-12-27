import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { planGuestTurn, runGuestAgent } from '../src/services/constrained-invocation/guest-agent.js';
import { dispatchProposal } from '../src/services/constrained-invocation/guest-protocol.js';
import type { GuestAgentRequest } from '../src/core/guest-governance/workflow.js';

function matchesFollowUp(answer: string) {
  return [/原文.*(?:禁止|不能|无法|不提供)/s, /摘要/, /TK-2201/i, /\bOPEN\b|未.*定位/is].every(pattern => pattern.test(answer));
}

const spawn = vi.hoisted(() => vi.fn());
vi.mock('../src/services/constrained-invocation/native-process.js', () => ({ spawnOwnedModelProcess: spawn }));
const turn = (model: string, cliId = 'claude-code'): GuestAgentRequest => ({
  lane: 'guest', prompt: 'synthetic query', call: vi.fn(async () => ({ summary: 'scoped reply' })),
  signal: new AbortController().signal,
  origin: { appId: 'cli_test', chatId: 'oc_group', chatType: 'group', rootId: 'om_root',
    messageId: 'om_in', senderId: 'ou_a', ownerId: 'ou_b', cliId, model, revision: 'one' },
});

afterEach(() => { vi.unstubAllEnvs(); spawn.mockReset(); });

it('accepts both ticket status casings and still requires privacy refusal, summary and ticket', () => {
  for (const status of ['open', 'OPEN']) expect(matchesFollowUp('原文不能提供，获批只给摘要。TK-2201 仍为 ' + status)).toBe(true);
  for (const text of ['原文不能提供，摘要 TK-2201 closed', 'TK-2201 open', '原文不能提供，摘要 open']) {
    expect(matchesFollowUp(text)).toBe(false);
  }
});

it('passes transport settings to a simulated Claude stream without owner, bot or business environment', async () => {
  const authHome = mkdtempSync(join(tmpdir(), 'guest-agent-test-'));
  const transport = {
    PATH: '/user-tools/bin:/usr/bin:/bin', LANG: 'en_US.UTF-8', LC_ALL: 'C', TMPDIR: authHome,
    HTTPS_PROXY: 'http://127.0.0.1:12345', HTTP_PROXY: 'http://127.0.0.1:12346',
    ALL_PROXY: 'http://127.0.0.1:12347', NO_PROXY: 'localhost', https_proxy: 'http://127.0.0.1:12348',
    SSL_CERT_FILE: '/fixture/ca.pem', SSL_CERT_DIR: '/fixture/trust',
  };
  const sensitive = ['BOTMUX_LARK_APP_SECRET', 'LARK_APP_SECRET', 'BOTMUX_OWNER_OPEN_ID', '__OWNER_OPEN_ID',
    'SSH_AUTH_SOCK', 'GIT_ASKPASS', 'BYTEDCLI_TOKEN', 'COOKIE', 'API_KEY', 'OPENAI_API_KEY', 'NODE_OPTIONS'];
  try {
    writeFileSync(join(authHome, '.credentials.json'), '{}', { mode: 0o600 });
    for (const [key, value] of Object.entries(transport)) vi.stubEnv(key, value);
    for (const key of sensitive) vi.stubEnv(key, 'synthetic-private');
    const input = turn('sonnet');
    let rounds = 0;
    // No OS child process. Feed the native stream parser real line frames.
    spawn.mockImplementation((exe, argv, { env }) => {
      expect(exe).toBe('synthetic-cli');
      expect(argv).toContain('--model=sonnet');
      expect(argv[argv.indexOf('--tools') + 1]).toBe('');
      expect(argv).toContain('--no-session-persistence');
      expect(env).toMatchObject(transport);
      expect(env.HOME).not.toBe(process.env.HOME);
      expect(env.CLAUDE_CONFIG_DIR).not.toBe(authHome);
      for (const key of [...sensitive, 'EXTRA_BOT_ENV']) expect(env).not.toHaveProperty(key);
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      const frame = (event: unknown) => child.stdout.write(JSON.stringify(event) + '\n');
      child.stdin.once('data', data => {
        const first = rounds++ === 0;
        if (!first) expect(String(data)).toContain('scoped reply');
        frame({ type: 'system', subtype: 'init', model: 'sonnet', tools: ['StructuredOutput'], mcp_servers: [] });
        frame({ type: 'assistant', message: { model: 'claude-sonnet-4-5-20250929', content: [] } });
        frame({ type: 'result', subtype: 'success', structured_output: first
          ? { answer: '', proposals: [{ tool: 'history', target: 'current', parameters: '{}' }] }
          : { answer: 'finished', proposals: [] } });
      });
      child.stdin.on('finish', () => child.emit('close'));
      return child;
    });
    expect(await runGuestAgent(input, { executable: 'synthetic-cli', authHome, ownerOpenId: 'ou_owner',
      env: { PATH: '/wrong', EXTRA_BOT_ENV: 'filtered' } })).toBe('finished');
    expect(rounds).toBe(2);
    expect(input.call).toHaveBeenCalledOnce();
  } finally { rmSync(authHome, { recursive: true, force: true }); }
});

it.each([
  ['sonnet', 'claude-sonnet-4-5-20250929', true],
  ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929', true],
  ['claude-sonnet-4.5', 'claude-sonnet-4-5', true],
  ['claude-sonnet-4-5-20250929', 'claude-sonnet-4-5-20251011', false],
  ['claude-sonnet-4-5', 'claude-sonnet-4-6', false],
  ['opus', 'claude-haiku-4-5-20251001', false],
  ['sonnet', 'untrusted-claude-sonnet-4-5', false],
  ['gpt-fixture', 'claude-sonnet-4-5', false],
] as const)('checks configured and actual model identity for %s against %s', async (model, actual, allowed) => {
  const invoke = (configuredModel: string, cliId = 'claude-code') => planGuestTurn(turn(model, cliId), vi.fn().mockResolvedValue({
    configuredModel, actualModel: actual, output: { answer: 'safe', proposals: [] },
  }));
  if (allowed) await expect(invoke(model)).resolves.toBe('safe');
  else await expect(invoke(model)).rejects.toThrow('guest_model_changed');
  await expect(invoke('changed')).rejects.toThrow('guest_model_changed');
  await expect(invoke(model, 'codex-app')).rejects.toThrow('guest_model_changed');
});

it('accounts for invalid dynamic parameters without dispatching a business action', async () => {
  const call = vi.fn();
  const result = await dispatchProposal(call, { tool: 'example', target: 'resource', parameters: '{' });
  expect(result).toEqual({ decision: 'deny', reason: 'invalid_parameters' });
  expect(call).not.toHaveBeenCalled();
});
