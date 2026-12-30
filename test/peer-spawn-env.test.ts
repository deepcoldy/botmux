import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostPluginMarket } from '../src/dashboard/plugin-market.js';
import { queryTopicSearchOffMainThread } from '../src/dashboard/topic-search-client.js';
import { probeBinaryRestartTargetVersionAsync, verifyBinaryRestartTarget } from '../src/core/maintenance.js';
import { resetGithubReleaseTokenCache, resolveOptionalGithubApiToken } from '../src/core/plugins/github-release.js';
import { initPlugin } from '../src/core/plugins/init.js';
import { resolveGlobalInstallPlan } from '../src/utils/global-install.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

const SECRET = 'probe-only-peer-signing-key-0123456789abcdef';
const dirs: string[] = [];
const originalFetch = globalThis.fetch;

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetGithubReleaseTokenCache();
  globalThis.fetch = originalFetch;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('Dashboard child-process peer-secret isolation', () => {
  it('keeps the secret out of the real plugin-market package-manager spawn', async () => {
    const dir = tempDir('peer-plugin-market-env-');
    const npm = join(dir, 'npm');
    const output = join(dir, 'captured-secret');
    const integrity = `sha512-${'A'.repeat(86)}==`;
    writeFileSync(npm, '#!/bin/sh\nprintf "%s" "${BOTMUX_PEER_FORWARD_SECRET-<unset>}" > "$CAPTURE_PATH"\nprintf "%s" "$PROBE_JSON" > "$CAPTURE_JSON"\nprintf "%s\\n" "$PROBE_JSON"\n');
    chmodSync(npm, 0o700);
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('CAPTURE_PATH', output);
    vi.stubEnv('CAPTURE_JSON', join(dir, 'captured-json'));
    vi.stubEnv('PROBE_JSON', JSON.stringify({ version: '1.0.0', 'dist.integrity': integrity }));
    vi.stubEnv('BOTMUX_PEER_FORWARD_SECRET', SECRET);
    globalThis.fetch = async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [{
      id: 'probe',
      package: 'probe-plugin',
      displayName: 'Probe',
      description: 'Probe',
      repo: 'https://example.com/probe',
      categories: ['tools'],
      compatibility: { botmux: '>=1.0.0' },
      distribution: { type: 'npm' },
    }] }), { status: 200, headers: { 'content-type': 'application/json' } });

    const market = createHostPluginMarket(() => false, { runCli: async () => undefined });
    const plan = await market.prepare('probe', 'probe-principal');
    expect(plan.version).toBe('1.0.0');
    expect(readFileSync(output, 'utf8')).toBe('<unset>');
  });

  it('keeps the secret out of the real restart-candidate version probe', async () => {
    const dir = tempDir('peer-binary-verify-env-');
    const candidate = join(dir, 'candidate-botmux');
    const output = join(dir, 'captured-secret');
    writeFileSync(candidate, '#!/bin/sh\nprintf "%s" "${BOTMUX_PEER_FORWARD_SECRET-<unset>}" > "$CAPTURE_PATH"\nprintf "999.0.0\\n"\n');
    chmodSync(candidate, 0o700);
    vi.stubEnv('BOTMUX_PEER_FORWARD_SECRET', SECRET);
    vi.stubEnv('CAPTURE_PATH', output);

    expect(verifyBinaryRestartTarget({ target: candidate, version: '1.0.0' })).toBe('999.0.0');
    expect(await probeBinaryRestartTargetVersionAsync(candidate)).toBe('999.0.0');
    expect(readFileSync(output, 'utf8')).toBe('<unset>');
  });

  it('keeps the secret out of the real topic-search worker spawn', async () => {
    const dir = tempDir('peer-topic-search-env-');
    const worker = join(dir, 'worker.ts');
    const output = join(dir, 'captured-secret');
    writeFileSync(worker, [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "readFileSync(0, 'utf8');",
      "writeFileSync(process.env.CAPTURE_PATH!, process.env.BOTMUX_PEER_FORWARD_SECRET ?? '<unset>');",
      "writeFileSync(process.argv.at(-1)!, JSON.stringify({ ok: true, result: { query: 'slow', results: [], truncated: false } }));",
    ].join('\n'));
    vi.stubEnv('BOTMUX_PEER_FORWARD_SECRET', SECRET);
    vi.stubEnv('CAPTURE_PATH', output);
    const { command, prefixArgs } = tsRunnerPrefix();

    await queryTopicSearchOffMainThread(dir, { query: 'slow' }, { sessions: [] }, {
      command,
      args: [...prefixArgs, worker],
    });
    expect(readFileSync(output, 'utf8')).toBe('<unset>');
  });

  it('keeps the secret out of gh auth while preserving gh\'s own token channel', async () => {
    const dir = tempDir('peer-github-cli-env-');
    const gh = join(dir, 'gh');
    const output = join(dir, 'captured-secret');
    writeFileSync(gh, '#!/bin/sh\nprintf "%s" "${BOTMUX_PEER_FORWARD_SECRET-<unset>}" > "$CAPTURE_PATH"\nprintf "%s\\n" "$GH_TOKEN"\n');
    chmodSync(gh, 0o700);
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('CAPTURE_PATH', output);
    vi.stubEnv('BOTMUX_PEER_FORWARD_SECRET', SECRET);
    vi.stubEnv('GH_TOKEN', 'fixture-gh-token');
    resetGithubReleaseTokenCache();

    const token = await resolveOptionalGithubApiToken({ readEnvHeaders: () => ({}) });
    expect(token).toBe('fixture-gh-token');
    expect(readFileSync(output, 'utf8')).toBe('<unset>');
    resetGithubReleaseTokenCache();
  });

  it('keeps the secret out of template-controlled npm install/test self-checks', () => {
    const dir = tempDir('peer-plugin-self-test-env-');
    const template = join(dir, 'template-src');
    const project = join(template, 'template');
    mkdirSync(join(project, 'scripts'), { recursive: true });
    writeJson(join(template, 'package.json'), {
      name: '@botmux-ai/plugin-test-template',
      version: '0.0.0',
      files: ['template.json', 'template/'],
    });
    writeJson(join(template, 'template.json'), {
      package: {
        version: '0.1.0',
        description: 'Botmux plugin: {{displayName}}.',
        type: 'module',
        keywords: ['botmux-plugin'],
        scripts: { test: 'node ./scripts/validate.mjs' },
        botmux: { schemaVersion: 1, service: { mode: 'manual' } },
      },
    });
    writeFileSync(join(project, 'scripts', 'validate.mjs'), 'console.log("ok");\n');
    const npm = join(dir, 'npm');
    writeFileSync(npm, '#!/bin/sh\nprintf "%s" "${BOTMUX_PEER_FORWARD_SECRET-<unset>}" > "$CAPTURE_DIR/npm-$1.secret"\n');
    chmodSync(npm, 0o700);
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('HOME', dir);
    vi.stubEnv('CAPTURE_DIR', dir);
    vi.stubEnv('BOTMUX_PEER_FORWARD_SECRET', SECRET);

    const result = initPlugin('@botmux-ai/plugin-agent-chrome', {
      cwd: dir,
      templateSource: template,
    });
    expect(result.selfTestRan).toBe(true);
    expect(readFileSync(join(dir, 'npm-install.secret'), 'utf8')).toBe('<unset>');
    expect(readFileSync(join(dir, 'npm-test.secret'), 'utf8')).toBe('<unset>');
  });

  it('keeps the secret out of the pnpm v11 ownership probe', () => {
    const dir = tempDir('peer-pnpm-plan-env-');
    const packageRoot = join(dir, 'pnpm', 'store', 'v11', 'links', '@', 'botmux', 'linux-x64', '1.0.0', 'node_modules', 'botmux');
    mkdirSync(packageRoot, { recursive: true });
    const globalDir = join(dir, 'global');
    const runtimeRoot = join(dir, 'runtime');
    mkdirSync(join(runtimeRoot, 'node_modules'), { recursive: true });
    execFileSync('ln', ['-s', packageRoot, join(runtimeRoot, 'node_modules', 'botmux')]);
    mkdirSync(join(globalDir, 'v11'), { recursive: true });
    execFileSync('ln', ['-s', runtimeRoot, join(globalDir, 'v11', 'stable')]);
    const pnpm = join(dir, 'bin', 'pnpm');
    const output = join(dir, 'captured-secret');
    mkdirSync(join(dir, 'bin'));
    writeFileSync(pnpm, '#!/bin/sh\nprintf "%s" "${BOTMUX_PEER_FORWARD_SECRET-<unset>}" > "$CAPTURE_PATH"\nprintf "[{\\"path\\":\\"%s\\"}]\\n" "$PROBE_GLOBAL_DIR/v11"\n');
    chmodSync(pnpm, 0o700);
    vi.stubEnv('PATH', `${join(dir, 'bin')}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('CAPTURE_PATH', output);
    vi.stubEnv('PROBE_GLOBAL_DIR', globalDir);
    vi.stubEnv('BOTMUX_PEER_FORWARD_SECRET', SECRET);

    const plan = resolveGlobalInstallPlan(packageRoot);
    expect(plan.manager).toBe('pnpm');
    expect(plan.activePackageRoot).toBe(join(globalDir, 'v11', 'stable', 'node_modules', 'botmux'));
    expect(readFileSync(output, 'utf8')).toBe('<unset>');
  });
});
