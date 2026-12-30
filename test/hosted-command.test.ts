import './helpers/require-fenced-data-dir.js';
import { describe, expect, it, vi } from 'vitest';
import { runHostedCommand } from '../src/cli/hosted-command.js';
import type { HostedBotEnrollmentRequest } from '../src/im/lark/hosted/hosted-enrollment.js';

function deps(service: { apply: (request: HostedBotEnrollmentRequest) => Promise<any> }) {
  return {
    managedContext: false,
    serviceFactory: () => service,
    isRunning: () => false,
    startBot: vi.fn(async () => ({ ok: true })),
    stopBot: vi.fn(async () => ({ ok: true })),
    log: vi.fn(),
    error: vi.fn(),
    env: { BOTMUX_HOSTED_ENROLLMENT_CODE: 'hbe_cli_canary' },
  };
}

describe('botmux hosted enroll', () => {
  it('accepts the one-time code from env and emits only the public result', async () => {
    const apply = vi.fn(async (request: HostedBotEnrollmentRequest) => ({
      ok: true as const, appId: request.appId, hostedBotId: request.hostedBotId,
      transportMode: 'hosted' as const, restarted: false,
    }));
    const output: string[] = [];
    const dependencies = deps({ apply });
    dependencies.log = message => { output.push(message); };
    const code = await runHostedCommand([
      'enroll', '--app-id', 'cli_cli1', '--hosted-bot-id', 'hb_cli',
      '--platform-url', 'https://platform.example.com', '--generation', '2', '--incarnation=3', '--json',
    ], dependencies);
    expect(code).toBe(0);
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({
      appId: 'cli_cli1', hostedBotId: 'hb_cli', enrollmentCode: 'hbe_cli_canary',
      generation: 2, incarnation: 3, mode: 'ws', authMode: 'client_assertion',
    }));
    expect(output).toHaveLength(1);
    expect(output[0]).not.toContain('hbe_cli_canary');
    expect(JSON.parse(output[0]!)).toMatchObject({ ok: true, transportMode: 'hosted' });
  });

  it('maps explicit cross-platform replacement flags onto the enrollment request', async () => {
    const apply = vi.fn(async (request: HostedBotEnrollmentRequest) => ({
      ok: true as const, appId: request.appId, hostedBotId: request.hostedBotId,
      transportMode: 'hosted' as const, restarted: true,
    }));
    const dependencies = deps({ apply });
    const code = await runHostedCommand([
      'enroll', '--app-id', 'cli_cli1', '--hosted-bot-id', 'hb_cli',
      '--platform-url', 'https://platform.example.com', '--generation', '2', '--incarnation', '3',
      '--replace-other-platform', '--force-replace', '--json',
    ], dependencies);

    expect(code).toBe(0);
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({
      allowCrossPlatformOverride: true,
      forceCrossPlatformOverride: true,
    }));
  });

  it('forwards an explicit OpenAPI base URL to the enrollment service', async () => {
    const apply = vi.fn(async (request: HostedBotEnrollmentRequest) => ({
      ok: true as const, appId: request.appId, hostedBotId: request.hostedBotId,
      transportMode: 'hosted' as const, restarted: false,
    }));
    const dependencies = deps({ apply });
    const code = await runHostedCommand([
      'enroll', '--app-id', 'cli_cli1', '--hosted-bot-id', 'hb_cli',
      '--platform-url', 'https://platform.example.com', '--generation', '2', '--incarnation', '3',
      '--open-api-base-url', 'https://open.feishu.cn', '--json',
    ], dependencies);
    expect(code).toBe(0);
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({
      openApiBaseUrl: 'https://open.feishu.cn',
    }));
  });

  it('prints both override flags in help without starting enrollment', async () => {
    const apply = vi.fn();
    const dependencies = deps({ apply });
    const output: string[] = [];
    dependencies.log = message => { output.push(message); };

    await expect(runHostedCommand(['enroll', '--help'], dependencies)).resolves.toBe(0);
    expect(output.join('\n')).toContain('--replace-other-platform');
    expect(output.join('\n')).toContain('--force-replace');
    expect(apply).not.toHaveBeenCalled();
  });

  it('fails before applying in a managed AI context', async () => {
    const apply = vi.fn();
    const dependencies = deps({ apply });
    dependencies.managedContext = true;
    const errors: string[] = [];
    dependencies.error = message => { errors.push(message); };
    await expect(runHostedCommand(['enroll'], dependencies)).resolves.toBe(1);
    expect(apply).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain('宿主终端');
  });

  it('never reflects arbitrary errors containing code or credential material', async () => {
    const apply = vi.fn(async () => {
      throw new Error('upstream saw hbe_cli_canary and hbt_cli_canary');
    });
    const dependencies = deps({ apply });
    const output: string[] = [];
    dependencies.log = message => { output.push(message); };
    const code = await runHostedCommand([
      'enroll', '--app-id', 'cli_cli1', '--hosted-bot-id', 'hb_cli',
      '--platform-url', 'https://platform.example.com', '--generation', '2', '--incarnation', '3', '--json',
    ], dependencies);
    expect(code).toBe(1);
    expect(output).toHaveLength(1);
    expect(output[0]).not.toContain('hbe_cli_canary');
    expect(output[0]).not.toContain('hbt_cli_canary');
    expect(JSON.parse(output[0]!)).toMatchObject({ ok: false, error: 'hosted_command_failed' });
  });

  it('rejects invalid generations and duplicate flags before calling the service', async () => {
    const apply = vi.fn();
    const dependencies = deps({ apply });
    await expect(runHostedCommand([
      'enroll', '--app-id', 'cli_cli1', '--hosted-bot-id', 'hb_cli',
      '--platform-url', 'https://platform.example.com', '--generation', '0', '--incarnation', '3',
    ], dependencies)).resolves.toBe(1);
    expect(apply).not.toHaveBeenCalled();
  });
});
