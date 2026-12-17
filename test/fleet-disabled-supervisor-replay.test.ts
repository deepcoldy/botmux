import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetSupervisor } from '../src/core/fleet-supervisor.js';
import type { FleetCommand } from '../src/core/fleet-command-queue.js';

describe('FleetSupervisor disabled-slot start replay', () => {
  let dir: string;
  let statePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'p5450-sup-'));
    statePath = join(dir, 'fleet-state.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeSupervisor() {
    return new FleetSupervisor({
      statePath,
      distDir: dir,
      cwd: dir,
      daemonEnv: {},
      log: () => {},
    });
  }

  function startCommand(overrides: Partial<FleetCommand> = {}): FleetCommand {
    return {
      id: 'cmd-1',
      op: 'start-bot',
      name: 'botmux-1',
      appId: 'cli_off',
      botIndex: 1,
      at: new Date().toISOString(),
      ...overrides,
    };
  }

  it('discards a queued start-bot whose slot is now disabled (no spawn)', async () => {
    writeFileSync(join(dir, 'bots.json'), JSON.stringify([
      { larkAppId: 'cli_on' },
      { larkAppId: 'cli_off', disabled: true },
    ]));
    const sup = makeSupervisor();
    const startSpy = vi.spyOn(sup as any, 'startOneBot').mockImplementation(() => {});

    await sup.drainCommands([startCommand()]);

    expect(startSpy).not.toHaveBeenCalled();
  });

  it('still replays a queued start-bot for an enabled slot (positive control)', async () => {
    writeFileSync(join(dir, 'bots.json'), JSON.stringify([
      { larkAppId: 'cli_on' },
      { larkAppId: 'cli_off' },
    ]));
    const sup = makeSupervisor();
    const startSpy = vi.spyOn(sup as any, 'startOneBot').mockImplementation(() => {});

    await sup.drainCommands([startCommand({ appId: 'cli_off', botIndex: 1 })]);

    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  it('reindexes a drifted start by appId before spawning', async () => {
    writeFileSync(join(dir, 'bots.json'), JSON.stringify([
      { larkAppId: 'cli_on' },
      { larkAppId: 'cli_off', disabled: true },
      { larkAppId: 'cli_c', name: 'c-custom' },
    ]));
    const sup = makeSupervisor();
    const startSpy = vi.spyOn(sup as any, 'startOneBot').mockImplementation(() => {});

    await sup.drainCommands([startCommand({ appId: 'cli_c', botIndex: 1, name: 'botmux-1' })]);

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy.mock.calls[0][0]).toMatchObject({
      appId: 'cli_c',
      botIndex: 2,
      name: 'botmux-c-custom',
    });
  });

  it('trusts the exact indexed row when duplicate appIds also have a disabled row', async () => {
    writeFileSync(join(dir, 'bots.json'), JSON.stringify([
      { larkAppId: 'cli_a' },
      { larkAppId: 'cli_a', disabled: true },
    ]));
    const sup = makeSupervisor();
    const startSpy = vi.spyOn(sup as any, 'startOneBot').mockImplementation(() => {});

    await sup.drainCommands([startCommand({ appId: 'cli_a', botIndex: 0, name: 'botmux-0' })]);

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy.mock.calls[0][0]).toMatchObject({ appId: 'cli_a', botIndex: 0 });
  });

  it('fails open when bots.json is unreadable so healthy starts are not blocked', async () => {
    // No bots.json written.
    const sup = makeSupervisor();
    const startSpy = vi.spyOn(sup as any, 'startOneBot').mockImplementation(() => {});

    await sup.drainCommands([startCommand()]);

    expect(startSpy).toHaveBeenCalledTimes(1);
  });
});
