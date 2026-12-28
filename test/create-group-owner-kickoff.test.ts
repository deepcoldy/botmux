import { describe, expect, it, vi } from 'vitest';
import { StewardHostService } from '../src/core/steward/service.js';
import { runStewardCommand } from '../src/cli/steward-command.js';
import {
  createGroupOwnerKickoffRequestId,
  fetchCreateGroupOwnerTargetName,
  preflightCreateGroupOwnerKickoff,
  sendCreateGroupOwnerKickoff,
} from '../src/cli/create-group-owner-kickoff.js';

describe('create-group owner kickoff protocol', () => {
  it('preflights the exact prompt and structured bot mention without sending', async () => {
    const post = vi.fn(async () => Response.json({ ok: true, authorized: true, ownerUnionId: 'on_owner' }));
    await expect(preflightCreateGroupOwnerKickoff({ prompt: 'task body', targetBotName: 'Worker' }, { post }))
      .resolves.toEqual({ ok: true, ownerUnionId: 'on_owner' });
    expect(post).toHaveBeenCalledWith({
      action: 'check-send-as-owner', text: 'task body',
      mentions: [{ botName: 'Worker', name: 'Worker' }],
    });
  });

  it('uses the target app live profile instead of a stale cached display name', async () => {
    const fetchProfile = vi.fn(async () => ({ openId: 'ou_target_live', name: 'WorkerRenamed' }));
    await expect(fetchCreateGroupOwnerTargetName('cli_target', { fetchProfile })).resolves.toBe('WorkerRenamed');
    expect(fetchProfile).toHaveBeenCalledWith('cli_target');
    await expect(fetchCreateGroupOwnerTargetName('cli_target', {
      fetchProfile: async () => ({ openId: 'ou_target_live', name: '' }),
    })).rejects.toThrow('target_bot_display_name_unavailable');
  });

  it('requires the authenticated owner union id from preflight', async () => {
    const result = await preflightCreateGroupOwnerKickoff({ prompt: 'body' }, {
      post: async () => Response.json({ ok: true, authorized: true }),
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('owner_union_id_required') });
  });

  it('fails closed and sanitizes non-Steward/unauthorized preflight responses', async () => {
    const denied = await preflightCreateGroupOwnerKickoff({ prompt: 'body' }, {
      post: async () => Response.json({
        ok: false, error: 'owner_not_authorized', authorizeUrl: 'https://platform.example/authorize', token: 'do-not-leak',
      }, { status: 403 }),
    });
    expect(denied).toMatchObject({ ok: false, error: expect.stringContaining('owner_not_authorized') });
    expect(JSON.stringify(denied)).not.toContain('do-not-leak');

    const nonSteward = await preflightCreateGroupOwnerKickoff({ prompt: 'body' }, {
      post: async () => Response.json({ ok: false, error: 'steward_session_required' }, { status: 403 }),
    });
    expect(nonSteward).toMatchObject({ ok: false, error: expect.stringContaining('steward_session_required') });
    await expect(preflightCreateGroupOwnerKickoff({ prompt: 'body' }, {
      post: async () => { throw new Error('missing_session_context'); },
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('未创建群或 worktree') });
  });

  it('omits @ for a single-Bot chat and uses a stable per-chat idempotency key', async () => {
    const run = vi.fn(async () => ({ code: 0, stdout: JSON.stringify({ ok: true, messageId: 'om_owner' }) }));
    await expect(sendCreateGroupOwnerKickoff({ chatId: 'oc_task', prompt: 'body' }, { run }))
      .resolves.toEqual({
        ok: true, messageId: 'om_owner', clientRequestId: 'create-group:oc_task:kickoff-v1', replayed: false,
      });
    const argv = run.mock.calls[0]![0];
    expect(argv).toContain('--chat-id');
    expect(argv).toContain('oc_task');
    expect(argv).not.toContain('--mention');
    expect(argv).toContain(createGroupOwnerKickoffRequestId('oc_task'));
    expect(createGroupOwnerKickoffRequestId('oc_task')).toBe(createGroupOwnerKickoffRequestId('oc_task'));
    expect(createGroupOwnerKickoffRequestId('oc_other')).not.toBe(createGroupOwnerKickoffRequestId('oc_task'));
  });

  it('uses bot:<display-name> for a multi-Bot chat and preserves replay verdicts', async () => {
    const run = vi.fn(async () => ({ code: 0, stdout: JSON.stringify({ ok: true, messageId: 'om_replay', replayed: true }) }));
    await expect(sendCreateGroupOwnerKickoff({ chatId: 'oc_task', prompt: 'body', targetBotName: 'Worker:One' }, { run }))
      .resolves.toMatchObject({ ok: true, messageId: 'om_replay', replayed: true });
    const argv = run.mock.calls[0]![0];
    const mention = argv.indexOf('--mention');
    expect(argv[mention + 1]).toBe('bot:Worker:One');
  });

  it('never falls back to creator send after an uncertain owner result', async () => {
    const run = vi.fn(async () => ({
      code: 1,
      stdout: JSON.stringify({
        ok: false, error: 'steward_ipc_unavailable', outcomeUnknown: true,
        clientRequestId: 'create-group:oc_task:kickoff-v1', token: 'do-not-leak',
      }),
    }));
    const result = await sendCreateGroupOwnerKickoff({ chatId: 'oc_task', prompt: 'body' }, { run });
    expect(result).toMatchObject({
      ok: false, clientRequestId: 'create-group:oc_task:kickoff-v1',
      error: expect.stringContaining('不得改用 creator bot 补发'),
    });
    expect(run).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain('do-not-leak');
  });

  it('treats malformed or non-object runner JSON as an uncertain send, never a secondary exception', async () => {
    for (const stdout of ['not-json', 'null', '[]']) {
      const result = await sendCreateGroupOwnerKickoff({ chatId: 'oc_task', prompt: 'body' }, {
        run: async () => ({ code: 1, stdout }),
      });
      expect(result).toMatchObject({
        ok: false, clientRequestId: 'create-group:oc_task:kickoff-v1',
        error: expect.stringContaining('结果不确定'),
      });
    }
  });

  it('runs single/multi-Bot sends through the real Steward CLI and service with replay protection', async () => {
    const sender = vi.fn(async (_request: any) => ({ ok: true as const, messageId: 'om_native_owner' }));
    const service = new StewardHostService({
      bot: () => ({ larkAppId: 'cli_steward', larkAppSecret: 'unused', steward: { enabled: true, chatId: 'oc_steward' } }),
      owner: () => ({ openId: 'ou_owner', unionId: 'on_owner' }),
      localMachineId: () => 'machine_local', listLocalSessions: async () => [],
      readLocalSessionMessages: async () => ({ status: 404, body: { ok: false, error: 'session_not_found' } }),
      platformCredentialsUrl: () => null,
      send: sender,
    });
    const run = async (argv: string[]) => {
      let stdout = '';
      const code = await runStewardCommand(argv, {
        resolveSession: async () => ({ sessionId: 'sess_steward', ipcPort: 1234 }),
        post: async (_port, _sessionId, body) => {
          try {
            const result = await service.handle(body, {
              sessionId: 'sess_steward', chatId: 'oc_steward', assertCurrent: () => {},
            });
            return Response.json({ ok: true, ...result });
          } catch (error) {
            const failure = error as { code?: string; status?: number; details?: Record<string, unknown> };
            return Response.json({ ok: false, error: failure.code ?? 'steward_failed', ...failure.details }, { status: failure.status ?? 500 });
          }
        },
        readFile: () => '', readStdin: async () => '',
        write: text => { stdout += text; }, writeError: () => {},
      });
      return { code, stdout };
    };

    const single = { chatId: 'oc_single', prompt: 'single body' };
    expect(await sendCreateGroupOwnerKickoff(single, { run })).toMatchObject({ ok: true, replayed: false });
    expect(await sendCreateGroupOwnerKickoff(single, { run })).toMatchObject({ ok: true, replayed: true });
    expect(sender).toHaveBeenCalledTimes(1);
    expect(sender.mock.calls[0]![0]).toMatchObject({
      target: { chatId: 'oc_single' }, text: 'single body', mentions: [],
    });

    expect(await sendCreateGroupOwnerKickoff({
      chatId: 'oc_multi', prompt: 'multi body', targetBotName: 'Worker',
    }, { run })).toMatchObject({ ok: true, messageId: 'om_native_owner' });
    expect(sender).toHaveBeenCalledTimes(2);
    expect(sender.mock.calls[1]![0]).toMatchObject({
      target: { chatId: 'oc_multi' }, text: 'multi body',
      mentions: [{ botName: 'Worker', name: 'Worker' }],
    });
  });
});
