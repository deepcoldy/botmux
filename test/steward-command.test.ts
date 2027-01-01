import { describe, expect, it, vi } from 'vitest';
import { runStewardCommand, STEWARD_IPC_TIMEOUT_MS, STEWARD_ACK_CLI_HEADROOM_MS, type StewardCommandDeps } from '../src/cli/steward-command.js';
import { OWNER_PLATFORM_SEND_TOTAL_TIMEOUT_MS } from '../src/core/owner-platform-send.js';

function fixture(response: { status?: number; body: Record<string, unknown> } = { body: { ok: true, messageId: 'om_sent' } }) {
  let stdout = '';
  let stderr = '';
  const post = vi.fn(async () => Response.json(response.body, { status: response.status ?? 200 }));
  const resolveSession = vi.fn(async () => ({ sessionId: 'sess_steward', ipcPort: 1234 }));
  const readStdin = vi.fn(async () => 'stdin body');
  const readFile = vi.fn((path: string) => `file body from ${path}`);
  const deps: StewardCommandDeps = {
    resolveSession,
    post: post as any,
    readStdin,
    readFile,
    newClientRequestId: () => 'generated-request-id',
    write: text => { stdout += text; },
    writeError: text => { stderr += text; },
  };
  return { deps, post, resolveSession, readStdin, readFile, stdout: () => stdout, stderr: () => stderr };
}

describe('botmux steward CLI', () => {
  it('parses owner send flags, repeated mentions and a stable generated request id', async () => {
    const f = fixture();
    const code = await runStewardCommand([
      'send-as-owner', '--chat-id=oc_target', '--reply-to', 'om_root', '--thread',
      '--mention', 'ou_one:One', '--mention=ou_two:Two:Two', '--text', 'hello', '--json',
    ], f.deps);
    expect(code).toBe(0);
    expect(f.post).toHaveBeenCalledWith(1234, 'sess_steward', {
      action: 'send-as-owner', text: 'hello', chatId: 'oc_target', replyToMessageId: 'om_root', replyInThread: true,
      mentions: [{ openId: 'ou_one', name: 'One' }, { openId: 'ou_two', name: 'Two:Two' }],
      clientRequestId: 'generated-request-id',
    }, expect.any(AbortSignal));
    expect(JSON.parse(f.stdout())).toEqual({ ok: true, messageId: 'om_sent' });
  });

  it('parses bot display names, including colons, into the isolated bot mention identity', async () => {
    const f = fixture();
    expect(await runStewardCommand([
      'send-as-owner', '--chat-id', 'oc_target', '--mention', 'bot:  值班机器人  ',
      '--mention', 'bot:CI:Alert', '--text', 'hello',
    ], f.deps)).toBe(0);
    expect(f.post.mock.calls[0]![2]).toMatchObject({
      mentions: [
        { botName: '值班机器人', name: '值班机器人' },
        { botName: 'CI:Alert', name: 'CI:Alert' },
      ],
    });
  });

  it('forwards the explicit plain-text opt-out and documents the Markdown default', async () => {
    const f = fixture();
    expect(await runStewardCommand([
      'send-as-owner', '--chat-id', 'oc_target', '--text', '**literal**', '--plain',
    ], f.deps)).toBe(0);
    expect(f.post.mock.calls[0]![2]).toMatchObject({ text: '**literal**', plain: true });

    const help = fixture();
    expect(await runStewardCommand(['send-as-owner', '--help'], help.deps)).toBe(0);
    expect(help.stdout()).toContain('Markdown');
    expect(help.stdout()).toContain('--plain');
    expect(help.resolveSession).not.toHaveBeenCalled();
  });

  it('rejects bot mentions on replies before touching IPC', async () => {
    const f = fixture();
    expect(await runStewardCommand([
      'send-as-owner', '--chat-id', 'oc_target', '--reply-to', 'om_root',
      '--mention', 'bot:Bot', '--text', 'hello',
    ], f.deps)).toBe(2);
    expect(f.resolveSession).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
  });

  it('rejects empty bot names and cli_ app IDs before touching IPC', async () => {
    for (const spec of ['bot:', 'bot:   ', 'bot:bad\nname', `bot:${'B'.repeat(201)}`]) {
      const f = fixture();
      expect(await runStewardCommand([
        'send-as-owner', '--chat-id', 'oc_target', '--mention', spec, '--text', 'hello',
      ], f.deps)).toBe(2);
      expect(f.stderr()).toContain('bot:机器人名');
      expect(f.resolveSession).not.toHaveBeenCalled();
    }
    const appId = fixture();
    expect(await runStewardCommand([
      'send-as-owner', '--chat-id', 'oc_target', '--mention', 'cli_xxx:Bot', '--text', 'hello',
    ], appId.deps)).toBe(2);
    expect(appId.stderr()).toContain('bot:<机器人名>');
    expect(appId.resolveSession).not.toHaveBeenCalled();
  });

  it('parses tenant user_id and developer union_id as distinct cross-app mention identities', async () => {
    const f = fixture();
    expect(await runStewardCommand([
      'send-as-owner', '--chat-id', 'oc_target', '--mention', 'tenant_user_1:One', '--mention=on_two:Two', '--text', 'hello',
    ], f.deps)).toBe(0);
    expect(f.post.mock.calls[0]![2]).toMatchObject({
      mentions: [{ userId: 'tenant_user_1', name: 'One' }, { unionId: 'on_two', name: 'Two' }],
    });
  });

  it('explains the cross-app mention boundary on malformed identifiers without touching IPC', async () => {
    const f = fixture();
    expect(await runStewardCommand([
      'send-as-owner', '--chat-id', 'oc_target', '--mention', 'not valid:Target', '--text', 'hello',
    ], f.deps)).toBe(2);
    expect(f.stderr()).toContain('on_union_id');
    expect(f.stderr()).toContain('ou_');
    expect(f.resolveSession).not.toHaveBeenCalled();
  });

  it('reads text from a content file or stdin without requiring a plugin', async () => {
    const file = fixture();
    expect(await runStewardCommand(['send-as-owner', '--chat-id', 'oc_target', '--content-file', 'message.txt'], file.deps)).toBe(0);
    expect(file.readFile).toHaveBeenCalledWith('message.txt');
    expect(file.post.mock.calls[0]![2]).toMatchObject({ text: 'file body from message.txt' });

    const stdin = fixture();
    expect(await runStewardCommand(['send-as-owner', '--chat-id', 'oc_target'], stdin.deps)).toBe(0);
    expect(stdin.readStdin).toHaveBeenCalledOnce();
    expect(stdin.post.mock.calls[0]![2]).toMatchObject({ text: 'stdin body' });
  });

  it('parses local/all-machine filters and bounded message reads', async () => {
    const sessions = fixture({ body: { ok: true, sessions: [], total: 0 } });
    expect(await runStewardCommand([
      'sessions', '--all-machines', '--bot', 'cli_a', '--status', 'idle,working', '--status=closed', '--query', 'needle', '--json',
    ], sessions.deps)).toBe(0);
    expect(sessions.post.mock.calls[0]![2]).toEqual({
      action: 'sessions', allMachines: true, botAppId: 'cli_a', query: 'needle', statuses: ['idle', 'working', 'closed'],
    });

    const messages = fixture({ body: { ok: true, messages: [], total: 0 } });
    expect(await runStewardCommand([
      'session-messages', '--session-id', 'sess_target', '--machine=machine_remote', '--limit', '25', '--json',
    ], messages.deps)).toBe(0);
    expect(messages.post.mock.calls[0]![2]).toEqual({
      action: 'session-messages', targetSessionId: 'sess_target', machineId: 'machine_remote', limit: '25',
    });
  });

  it('parses snapshot filters and maps digest to the same action with defaults', async () => {
    const f = fixture({ body: { ok: true } });
    expect(await runStewardCommand([
      'snapshot', '--view', 'waiting', '--stale-hours=24', '--all-machines', '--include-pr',
      '--message-preview-chars', '80', '--json',
    ], f.deps)).toBe(0);
    expect(f.post.mock.calls[0]![2]).toEqual({
      action: 'snapshot', view: 'waiting', staleHours: 24, allMachines: true, includePr: true, messagePreviewChars: 80,
    });

    const alias = fixture({ body: { ok: true } });
    expect(await runStewardCommand(['digest', '--json'], alias.deps)).toBe(0);
    expect(alias.post.mock.calls[0]![2]).toEqual({
      action: 'snapshot', view: 'all', staleHours: 72, allMachines: false, includePr: false, messagePreviewChars: 160,
    });
  });

  it('renders a compact bounded snapshot and keeps degradation visible without duplicate warnings', async () => {
    const f = fixture({ body: {
      ok: true, kind: 'steward_task_snapshot', schemaVersion: 1, generatedAt: 0,
      view: 'all', staleHours: 72, scope: 'all-machines', partial: true, degraded: 'platform_endpoint_unsupported',
      overview: { total: 1, decide: 0, accept: 0, active: 1, waiting: 0, pendingDecisions: 0, overdueChecks: 0, staleItems: 1 },
      items: [{
        seq: 2, title: '调研\n报告', state: 'active', overdue: false, stale: true, idleHours: 80, pendingDecisions: 0,
        sessions: [{ sessionId: 'sess_research', botName: 'Research', turnState: 'idle', messagePreview: {
          messageId: 'om_1', text: '结论已交付', truncated: false,
        } }],
      }],
      truncated: { items: 0, sessions: 0, messagePreviews: 0, prLookups: 0 },
    } });
    expect(await runStewardCommand(['snapshot'], f.deps)).toBe(0);
    expect(f.stdout()).toContain('#2 [active] 调研 报告');
    expect(f.stdout()).toContain('最新: 结论已交付');
    expect(f.stdout()).toContain('已降级为本机');
    expect(f.stderr()).toBe('');
  });
  it('rejects malformed arguments before resolving a session', async () => {
    for (const argv of [
      ['unknown'], ['sessions', '--all-machines', '--machine', 'm'], ['send-as-owner', '--text', 'a', '--content-file', 'f'],
      ['session-messages', '--limit', '10'], ['send-as-owner', '--chat-id', 'oc_a', '--wat'],
      ['send-as-owner', '--chat-id', 'oc_a', '--text', 'a', '--plain=yes'], ['sessions', '--plain'],
      ['snapshot', '--view', 'done'], ['snapshot', '--stale-hours', '-1'], ['snapshot', '--stale-hours', '1.5'],
      ['snapshot', '--message-preview-chars', '2001'], ['snapshot', '--include-pr=true'], ['sessions', '--include-pr'],
    ]) {
      const f = fixture();
      expect(await runStewardCommand(argv, f.deps)).toBe(2);
      expect(f.resolveSession).not.toHaveBeenCalled();
      expect(f.post).not.toHaveBeenCalled();
    }
  });

  it('returns actionable authorization JSON without copying credential-shaped response fields', async () => {
    const f = fixture({
      status: 403,
      body: {
        ok: false, error: 'owner_not_authorized', authorizeUrl: 'https://platform.example/credentials',
        token: 'must-not-leak', message: 'must-not-leak',
      },
    });
    expect(await runStewardCommand([
      'send-as-owner', '--chat-id', 'oc_target', '--text', 'body', '--client-request-id', 'stable', '--json',
    ], f.deps)).toBe(1);
    const result = JSON.parse(f.stdout());
    expect(result).toEqual({
      ok: false, error: 'owner_not_authorized', status: 403, authorizeUrl: 'https://platform.example/credentials',
      clientRequestId: 'stable',
    });
    expect(f.stdout()).not.toContain('must-not-leak');
  });

  it('returns the generated request id after an uncertain send so the caller can retry safely', async () => {
    const f = fixture({ status: 502, body: {
      ok: false, error: 'lark_send_network', providerAttempted: true, outcomeUnknown: true,
    } });
    expect(await runStewardCommand([
      'send-as-owner', '--chat-id', 'oc_target', '--text', 'body', '--json',
    ], f.deps)).toBe(1);
    expect(JSON.parse(f.stdout())).toEqual({
      ok: false, error: 'lark_send_network', status: 502, providerAttempted: true, outcomeUnknown: true,
      clientRequestId: 'generated-request-id',
    });
  });

  it('marks malformed IPC send verdicts as uncertain while preserving the retry key', async () => {
    for (const response of [
      new Response('not-json', { status: 502, headers: { 'content-type': 'text/plain' } }),
      Response.json({}, { status: 200 }),
      new Response(null, { status: 204 }),
    ]) {
      const f = fixture();
      f.post.mockResolvedValueOnce(response);
      expect(await runStewardCommand([
        'send-as-owner', '--chat-id', 'oc_target', '--text', 'body',
        '--client-request-id', 'retry-key', '--json',
      ], f.deps)).toBe(1);
      expect(JSON.parse(f.stdout())).toEqual({
        ok: false, error: `http_${response.status}`, status: response.status,
        outcomeUnknown: true, clientRequestId: 'retry-key',
      });
    }
  });

  it('keeps the daemon send deadline below the CLI IPC wait', () => {
    expect(OWNER_PLATFORM_SEND_TOTAL_TIMEOUT_MS).toBeLessThan(STEWARD_IPC_TIMEOUT_MS);
  });

  it('marks an IPC timeout as an uncertain send and preserves the retry key', async () => {
    const f = fixture();
    f.post.mockRejectedValueOnce(new Error('TimeoutError'));
    expect(await runStewardCommand([
      'send-as-owner', '--chat-id', 'oc_target', '--text', 'body', '--json',
    ], f.deps)).toBe(1);
    expect(JSON.parse(f.stdout())).toEqual({
      ok: false, error: 'steward_ipc_unavailable', outcomeUnknown: true,
      clientRequestId: 'generated-request-id',
    });
  });

  it('reports all-machine local fallback as a visible warning in human mode', async () => {
    const f = fixture({ body: {
      ok: true, scope: 'all-machines', sessions: [], total: 0, partial: true, degraded: 'platform_endpoint_unsupported',
    } });
    expect(await runStewardCommand(['sessions', '--all-machines'], f.deps)).toBe(0);
    expect(f.stderr()).toContain('仅为本机结果');
  });

  it('does not touch session or IPC for help', async () => {
    const f = fixture();
    expect(await runStewardCommand(['--help'], f.deps)).toBe(0);
    expect(f.stdout()).toContain('send-as-owner');
    expect(f.stdout()).toContain('steward snapshot');
    expect(f.stdout()).toContain('--include-pr');
    expect(f.stdout()).toContain('user_id');
    expect(f.stdout()).toContain('union_id');
    expect(f.stdout()).toContain('open_id');
    expect(f.stdout()).toContain('--wait-ack');
    expect(f.resolveSession).not.toHaveBeenCalled();
  });

  it('sends wait-ack flags and extends the IPC deadline by the ack budget', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const f = fixture();
    expect(await runStewardCommand([
      'send-as-owner', '--chat-id', 'oc_target', '--text', 'hello',
      '--wait-ack', '--wait-ack-timeout', '5000', '--json',
    ], f.deps)).toBe(0);
    expect(f.post.mock.calls[0]![2]).toMatchObject({ waitAck: true, waitAckTimeoutMs: 5000 });
    expect(timeoutSpy).toHaveBeenCalledWith(STEWARD_IPC_TIMEOUT_MS + 5000 + STEWARD_ACK_CLI_HEADROOM_MS);
    timeoutSpy.mockRestore();
  });

  it('uses the default ack timeout when only --wait-ack is given', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const f = fixture();
    expect(await runStewardCommand([
      'send-as-owner', '--chat-id', 'oc_target', '--text', 'hello', '--wait-ack',
    ], f.deps)).toBe(0);
    expect(f.post.mock.calls[0]![2]).toMatchObject({ waitAck: true });
    expect(f.post.mock.calls[0]![2]).not.toHaveProperty('waitAckTimeoutMs');
    expect(timeoutSpy).toHaveBeenCalledWith(STEWARD_IPC_TIMEOUT_MS + 10_000 + STEWARD_ACK_CLI_HEADROOM_MS);
    timeoutSpy.mockRestore();
  });

  it('rejects invalid wait-ack timeout values before IPC', async () => {
    for (const argv of [
      ['send-as-owner', '--chat-id', 'oc_target', '--text', 'a', '--wait-ack', '--wait-ack-timeout', '0'],
      ['send-as-owner', '--chat-id', 'oc_target', '--text', 'a', '--wait-ack', '--wait-ack-timeout', '499'],
      ['send-as-owner', '--chat-id', 'oc_target', '--text', 'a', '--wait-ack', '--wait-ack-timeout', '30001'],
      ['send-as-owner', '--chat-id', 'oc_target', '--text', 'a', '--wait-ack', '--wait-ack-timeout', '1.5'],
      ['send-as-owner', '--chat-id', 'oc_target', '--text', 'a', '--wait-ack', '--wait-ack-timeout', 'abc'],
      ['send-as-owner', '--chat-id', 'oc_target', '--text', 'a', '--wait-ack-timeout', '1000'],
    ]) {
      const f = fixture();
      expect(await runStewardCommand(argv, f.deps)).toBe(2);
      expect(f.resolveSession).not.toHaveBeenCalled();
      expect(f.post).not.toHaveBeenCalled();
      expect(f.stderr()).toContain('--wait-ack-timeout');
    }
  });

  it('renders the ack receipt in human output without changing the send verdict', async () => {
    const buffered = fixture({
      body: {
        ok: true, messageId: 'om_sent', replayed: false,
        ack: {
          status: 'buffered', reason: 'queued_activation_ack', botAppId: 'cli_target',
          sessionId: 'sess_t', waitedMs: 1234, checkedDaemons: 1,
        },
      },
    });
    expect(await runStewardCommand([
      'send-as-owner', '--chat-id', 'oc_target', '--text', 'hello', '--wait-ack',
    ], buffered.deps)).toBe(0);
    expect(buffered.stdout()).toContain('已以 owner 身份发送：om_sent');
    expect(buffered.stdout()).toContain('buffered');
    expect(buffered.stdout()).toContain('queued_activation_ack');
    expect(buffered.stdout()).toContain('请勿重发');

    const timeout = fixture({
      body: {
        ok: true, messageId: 'om_sent',
        ack: { status: 'unconfirmed_timeout', waitedMs: 10000, checkedDaemons: 3 },
      },
    });
    expect(await runStewardCommand([
      'send-as-owner', '--chat-id', 'oc_target', '--text', 'hello', '--wait-ack', '--json',
    ], timeout.deps)).toBe(0);
    expect(JSON.parse(timeout.stdout()).ack).toMatchObject({
      status: 'unconfirmed_timeout', checkedDaemons: 3,
    });
  });
});
