import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { resolveDshModel } from '../src/dsh-runner-config.js';

const PROFILE = 'botmux';

interface Harness {
  resolve: (model?: string) => ReturnType<typeof resolveDshModel>;
  cleanup: () => void;
}

function setup(profileYaml: string, settingsYaml?: string): Harness {
  const root = mkdtempSync(join(tmpdir(), 'dsh-effort-config-'));
  const bin = join(root, 'dsh');
  writeFileSync(bin, `#!/bin/sh
[ "$1" = --profile ] && [ "$3" = --dump-config ] || exit 1
cat "$DSH_HOME/$2.yml"
`, { mode: 0o755 });
  writeFileSync(join(root, `${PROFILE}.yml`), profileYaml);
  if (settingsYaml !== undefined) {
    writeFileSync(join(root, 'settings.yaml'), settingsYaml);
  }
  const env = { ...process.env, DSH_HOME: root };
  return {
    resolve: (model?: string) => resolveDshModel({
      dshBin: bin,
      launchArgs: ['--profile', PROFILE],
      cwd: root,
      env,
      dshHome: root,
      model,
    }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function profileConfig(effortLine?: string): string {
  return [
    '- id: agent-default-model',
    '  name: \'@deepseek-ai/dsh-agent-default-model\'',
    '  config:',
    '    provider: flatkey',
    '    model: profile-model',
    ...(effortLine ? [`    reasoningEffort: ${effortLine}`] : []),
    '- id: unrelated-plugin',
    '  config: {}',
    '',
  ].join('\n');
}

const SETTINGS_ROUTE = `
agent-default-model:
  provider: legacy-provider
  model: legacy-model
`;

let harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses) h.cleanup();
  harnesses = [];
});

function makeHarness(profileYaml: string, settingsYaml?: string): Harness {
  const h = setup(profileYaml, settingsYaml);
  harnesses.push(h);
  return h;
}

it('parses a literal reasoningEffort from the composed dump and trims it', () => {
  const h = makeHarness(profileConfig('  high  '));
  expect(h.resolve()).toMatchObject({
    provider: 'flatkey', model: 'profile-model',
    reasoningEffort: 'high', reasoningEffortSource: 'profile',
  });
});

it.each(['high', 'low'])('reads the effective effort after profile/user composition (%s)', effort => {
  // dsh --dump-config already composes the user-layer override into the single
  // effective entry; the parser must trust that final literal value.
  const h = makeHarness(profileConfig(effort));
  expect(h.resolve().reasoningEffort).toBe(effort);
});

it('keeps reasoningEffort undefined when the field is absent', () => {
  const h = makeHarness(profileConfig());
  const selection = h.resolve();
  expect(selection.reasoningEffort).toBeUndefined();
  expect(selection.reasoningEffortSource).toBeUndefined();
});

it.each([
  ['field absent', undefined],
  ['blank scalar (YAML null)', '   '],
  ['empty quoted string', '""'],
  ['whitespace-only quoted string', '"   "'],
  ['explicit null', 'null'],
])('treats an empty or null effort as unset (%s)', (_label, effort) => {
  const h = makeHarness(profileConfig(effort));
  expect(h.resolve().reasoningEffort).toBeUndefined();
});

it.each([
  ['!!js process.env.REASONING_EFFORT', 'dynamic expression'],
  ['42', 'non-string'],
  ['true', 'non-string boolean'],
])('rejects an unusable reasoningEffort (%s) with the module error convention', (effort) => {
  const h = makeHarness(profileConfig(effort));
  expect(() => h.resolve()).toThrow(/agent-default-model\.reasoningEffort must be a literal string/);
});

it('keeps the profile effort when legacy settings do not override the route', () => {
  const h = makeHarness(profileConfig('high'), `
llm-pi-ai:
  providers: {}
`);
  expect(h.resolve()).toMatchObject({
    provider: 'flatkey', model: 'profile-model',
    reasoningEffort: 'high', reasoningEffortSource: 'profile',
  });
});

it('drops the composed effort when legacy settings override provider/model without their own effort', () => {
  const h = makeHarness(profileConfig('high'), SETTINGS_ROUTE);
  expect(h.resolve()).toEqual({
    provider: 'legacy-provider',
    model: 'legacy-model',
    providerSource: 'settings.yaml',
    modelSource: 'settings.yaml',
  });
});

it('uses the legacy effort when settings.yaml overrides the route and states one', () => {
  const h = makeHarness(profileConfig('high'), `
agent-default-model:
  provider: legacy-provider
  model: legacy-model
  reasoningEffort: medium
`);
  expect(h.resolve()).toMatchObject({
    provider: 'legacy-provider', model: 'legacy-model',
    reasoningEffort: 'medium', reasoningEffortSource: 'settings.yaml',
  });
});

it('uses a legacy effort even when settings.yaml leaves provider/model to the profile', () => {
  const h = makeHarness(profileConfig('high'), `
agent-default-model:
  reasoningEffort: xhigh
`);
  expect(h.resolve()).toMatchObject({
    provider: 'flatkey', model: 'profile-model',
    reasoningEffort: 'xhigh', reasoningEffortSource: 'settings.yaml',
  });
});

it('drops the composed effort when only the legacy provider is overridden', () => {
  const h = makeHarness(profileConfig('high'), `
agent-default-model:
  provider: legacy-provider
`);
  const selection = h.resolve();
  expect(selection).toMatchObject({
    provider: 'legacy-provider', model: 'profile-model',
  });
  expect(selection.reasoningEffort).toBeUndefined();
});

it('rejects an invalid legacy reasoningEffort', () => {
  const h = makeHarness(profileConfig('high'), `
agent-default-model:
  provider: legacy-provider
  model: legacy-model
  reasoningEffort: !!js process.env.EFFORT
`);
  expect(() => h.resolve()).toThrow(/settings\.yaml.*reasoningEffort/);
});

it('drops every effort when --model overrides the final model route', () => {
  const withProfile = makeHarness(profileConfig('high'));
  const profileSelection = withProfile.resolve('custom-model');
  expect(profileSelection).toMatchObject({
    provider: 'flatkey', model: 'custom-model', modelSource: '--model',
  });
  expect(profileSelection.reasoningEffort).toBeUndefined();

  const withLegacy = makeHarness(profileConfig('high'), `
agent-default-model:
  provider: legacy-provider
  model: legacy-model
  reasoningEffort: medium
`);
  const legacySelection = withLegacy.resolve('custom-model');
  expect(legacySelection).toMatchObject({
    provider: 'legacy-provider', model: 'custom-model', modelSource: '--model',
  });
  expect(legacySelection.reasoningEffort).toBeUndefined();
});

it('does not let a blank --model value override the route', () => {
  const h = makeHarness(profileConfig('high'));
  expect(h.resolve('   ')).toMatchObject({
    model: 'profile-model', modelSource: 'profile', reasoningEffort: 'high',
  });
});
