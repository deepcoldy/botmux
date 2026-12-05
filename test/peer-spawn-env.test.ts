import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostPluginMarket } from '../src/dashboard/plugin-market.js';
import { queryTopicSearchOffMainThread } from '../src/dashboard/topic-search-client.js';
import { verifyBinaryRestartTarget } from '../src/core/maintenance.js';
import { resetGithubReleaseTokenCache, resolveOptionalGithubApiToken } from '../src/core/plugins/github-release.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

const SECRET = 'probe-only-peer-signing-key-0123456789abcdef';
const dirs: string[] = [];
const originalFetch = globalThis.fetch;

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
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

  it('keeps the secret out of the real restart-candidate version probe', () => {
    const dir = tempDir('peer-binary-verify-env-');
    const candidate = join(dir, 'candidate-botmux');
    const output = join(dir, 'captured-secret');
    writeFileSync(candidate, '#!/bin/sh\nprintf "%s" "${BOTMUX_PEER_FORWARD_SECRET-<unset>}" > "$CAPTURE_PATH"\nprintf "999.0.0\\n"\n');
    chmodSync(candidate, 0o700);
    vi.stubEnv('BOTMUX_PEER_FORWARD_SECRET', SECRET);
    vi.stubEnv('CAPTURE_PATH', output);

    expect(verifyBinaryRestartTarget({ target: candidate, version: '1.0.0' })).toBe('999.0.0');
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
});
