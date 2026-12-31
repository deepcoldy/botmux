import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';

interface CiStep { name?: string; run?: string }
const ci = parse(readFileSync(resolve(import.meta.dirname, '../.github/workflows/ci.yml'), 'utf8')) as {
  jobs: Record<string, { steps?: CiStep[] }>;
};
const setup = ci.jobs['bun-test-shards']?.steps?.find(step => step.name === 'Ensure ripgrep for guest-guard search tests');
if (!setup?.run) throw new Error('bun-test-shards must provide the ripgrep setup step');

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function executable(path: string, source: string): void {
  writeFileSync(path, source, { mode: 0o700 });
  chmodSync(path, 0o700);
}

function fixture(environment: 'github-hosted' | 'self-hosted', rgKind: 'ok' | 'missing' | 'broken') {
  const root = mkdtempSync(join(tmpdir(), 'botmux-ci-rg-setup-'));
  roots.push(root);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const log = join(root, 'node.log');
  const rg = join(bin, 'rg');
  // This fake node never invokes a package manager. It records the retry
  // wrapper arguments and simulates the one effect the workflow waits for:
  // after a successful install, rg is executable on the same private PATH.
  executable(join(bin, 'node'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(process.env.CI_RG_LOG, process.argv.slice(2).join(' ') + '\\n');
if (process.argv.includes('install') && process.argv.includes('ripgrep')) {
  fs.writeFileSync(process.env.CI_RG_PATH, '#!/bin/sh\\nexit 0\\n', { mode: 0o700 });
  fs.chmodSync(process.env.CI_RG_PATH, 0o700);
}
`);
  if (rgKind === 'ok') executable(rg, '#!/bin/sh\nexit 0\n');
  if (rgKind === 'broken') executable(rg, '#!/bin/sh\nexit 42\n');
  const result = spawnSync('/bin/bash', ['-c', setup.run!], {
    env: {
      ...process.env,
      PATH: bin,
      RUNNER_ENVIRONMENT: environment,
      CI_RG_LOG: log,
      CI_RG_PATH: rg,
    },
    encoding: 'utf8',
    timeout: 5_000,
  });
  return { result, log };
}

describe.skipIf(process.platform !== 'linux')('bun-test ripgrep setup', () => {
  it.each(['github-hosted', 'self-hosted'] as const)('does not invoke the package manager when rg already exists on %s', environment => {
    const { result, log } = fixture(environment, 'ok');
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(log)).toBe(false);
  });

  it('treats a present but non-runnable rg as unavailable on a persistent self-hosted runner', () => {
    const { result, log } = fixture('self-hosted', 'broken');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('preinstall ripgrep');
    expect(existsSync(log)).toBe(false);
  });

  it('fails closed on a persistent self-hosted runner without attempting installation', () => {
    const { result, log } = fixture('self-hosted', 'missing');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('preinstall ripgrep');
    expect(existsSync(log)).toBe(false);
  });

  it('repairs a disposable hosted runner through the network retry wrapper and verifies rg', () => {
    const { result, log } = fixture('github-hosted', 'missing');
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
      'scripts/ci-net-retry.mjs sudo -n apt-get -o Acquire::Retries=0 -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 -o APT::Update::Error-Mode=any update',
      'scripts/ci-net-retry.mjs sudo -n apt-get -o Acquire::Retries=0 -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 install -y ripgrep',
    ]);
  });
});
