import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildModelChoicesResponse } from '../src/services/model-catalog.js';
import { createDshAdapter } from '../src/adapters/cli/dsh.js';

it('uses the selected DSH profile and provider, preserving raw IDs across sync and launch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-models-'));
  try {
    const bin = join(root, 'dsh');
    writeFileSync(bin, `#!/bin/sh
[ "$1" = --profile ] && [ "$3" = --dump-config ] || exit 1
cat "$DSH_HOME/$2.yml"
`, { mode: 0o755 });
    const opts = { runtimeExecutable: bin, probeEnv: { ...process.env, DSH_HOME: root }, dshProfile: 'sdk' };
    const ids = Array.from({ length: 9 }, (_, i) => `plan:0:model-${i}`);
    const sync = (models: string[]) => writeFileSync(join(root, 'sdk.yml'), JSON.stringify([
      { id: 'agent-default-model', config: { provider: 'local', model: models[0] } },
      { id: 'llm-pi-ai', config: { providers: {
        other: { models: [{ id: 'foreign' }] },
        local: { models: models.map(id => ({ id, name: 'display' })) },
      } } },
    ]));
    sync([...ids, ids[0]]);
    expect(await buildModelChoicesResponse('dsh', opts)).toMatchObject({ source: 'live', models: ids });
    sync(ids.slice(3));
    expect((await buildModelChoicesResponse('dsh', opts)).models).toEqual(ids.slice(3));
    expect((await buildModelChoicesResponse('dsh', { ...opts, dshProfile: 'missing' })).source).toBe('static');
    writeFileSync(join(root, 'settings.yaml'), 'agent-default-model: {provider: other}');
    expect((await buildModelChoicesResponse('dsh', opts)).models).toEqual(['foreign']);
    const args = createDshAdapter(bin).buildArgs({
      sessionId: 'test', workingDir: root, model: ids[4], dshProfile: 'sdk', resume: false,
    });
    expect(args[args.indexOf('--model') + 1]).toBe(ids[4]);
    expect(args[args.indexOf('--dsh-profile') + 1]).toBe('sdk');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('keeps the live model catalog when reasoningEffort is dynamic or non-literal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-models-effort-'));
  try {
    const bin = join(root, 'dsh');
    writeFileSync(bin, `#!/bin/sh
[ "$1" = --profile ] && [ "$3" = --dump-config ] || exit 1
cat "$DSH_HOME/$2.yml"
`, { mode: 0o755 });
    for (const effort of ['!!js process.env.EFFORT', '42', 'true']) {
      writeFileSync(join(root, 'sdk.yml'), [
        '- id: agent-default-model',
        '  config:',
        '    provider: local',
        '    model: m1',
        `    reasoningEffort: ${effort}`,
        '- id: llm-pi-ai',
        '  config:',
        '    providers:',
        '      local:',
        '        models:',
        '          - id: custom-model',
        '',
      ].join('\n'));
      const models = await createDshAdapter(bin).detectModels!({
        env: { ...process.env, DSH_HOME: root, HOME: root },
        dshProfile: 'sdk',
      });
      expect(models).toEqual(['custom-model']);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('resolves a bare dsh name through the same rc-shell entry as launch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-rc-'));
  const savedShell = process.env.SHELL;
  try {
    const bin = join(root, 'dsh');
    writeFileSync(bin, `#!/bin/sh
[ "$1" = --profile ] && [ "$3" = --dump-config ] || exit 1
cat "$DSH_HOME/$2.yml"
`, { mode: 0o755 });
    writeFileSync(join(root, 'sdk.yml'), JSON.stringify([
      { id: 'agent-default-model', config: { provider: 'local', model: 'rc-only-model' } },
      { id: 'llm-pi-ai', config: { providers: { local: { models: [{ id: 'rc-only-model' }] } } } },
    ]));
    // A shell that only "finds" dsh via rc discovery (it prints the absolute
    // entry) while the bare name is absent from the real PATH.
    const fakeShell = join(root, 'fake-shell');
    writeFileSync(fakeShell, `#!/bin/sh
echo "${bin}"
`, { mode: 0o755 });
    process.env.SHELL = fakeShell;
    const adapter = createDshAdapter('dsh');
    const models = await adapter.detectModels!({
      env: { ...process.env, DSH_HOME: root, HOME: root, PATH: `/usr/bin:/bin` },
      dshProfile: 'sdk',
    });
    expect(models).toEqual(['rc-only-model']);
  } finally {
    if (savedShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = savedShell;
    rmSync(root, { recursive: true, force: true });
  }
});
