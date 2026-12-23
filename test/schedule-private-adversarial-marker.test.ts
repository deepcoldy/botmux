import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { spawnTsEvalWithRepoImports, spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { config } from '../src/config.js';
import * as markers from '../src/services/p2p-force-topic-store.js';

let directory: string;
let previousDirectory: string;
beforeEach(() => {
  // Keep file-lock retry timers real while controlling Date on both runtimes.
  vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
  directory = mkdtempSync(join(tmpdir(), 'botmux-private-marker-review-'));
  previousDirectory = config.session.dataDir; config.session.dataDir = directory;
  markers.__resetP2pForceTopicRootsForTest();
});
afterEach(() => {
  vi.useRealTimers();
  config.session.dataDir = previousDirectory;
  markers.__resetP2pForceTopicRootsForTest();
  rmSync(directory, { recursive: true, force: true });
});

function writeExternal(rootId: string) {
  const result = spawnSyncTsEvalWithRepoImports(`
    import { recordP2pForceTopicRoot } from './src/services/p2p-force-topic-store.js';
    Date.now = () => Date.parse('2026-12-13T00:00:00Z');
    recordP2pForceTopicRoot('cli_review', process.env.TEST_PRIVATE_ROOT, 'oc_private', { durable: true });
  `, {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, SESSION_DATA_DIR: directory, TEST_PRIVATE_ROOT: rootId },
    encoding: 'utf8', timeout: 15_000,
  });
  expect(result.status, String(result.stderr)).toBe(0);
}

describe('private topic markers across processes', () => {
  it('a daemon with an existing cache sees a private topic written by a CLI process', async () => {
    const daemon = markers;
    expect(daemon.isP2pForceTopicRoot('cli_review', 'om_private', 'oc_private')).toBe(false);
    writeExternal('om_private');
    vi.setSystemTime(new Date(Date.now() + 60_000));
    expect(daemon.isP2pForceTopicRoot('cli_review', 'om_private', 'oc_private')).toBe(true);
  });

  it('interleaved CLI and daemon writes keep both topic roots through restart', async () => {
    const daemon = markers;
    daemon.recordP2pForceTopicRoot('cli_review', 'om_daemon_first', 'oc_private', { durable: true });
    writeExternal('om_cli');
    vi.setSystemTime(new Date(Date.now() + 60_000));
    daemon.recordP2pForceTopicRoot('cli_review', 'om_daemon_next', 'oc_private', { durable: true });
    markers.__resetP2pForceTopicRootsForTest();
    const restarted = markers;
    expect(restarted.isP2pForceTopicRoot('cli_review', 'om_daemon_first', 'oc_private')).toBe(true);
    expect(restarted.isP2pForceTopicRoot('cli_review', 'om_daemon_next', 'oc_private')).toBe(true);
    expect(restarted.isP2pForceTopicRoot('cli_review', 'om_cli', 'oc_private')).toBe(true);
  });

  it('concurrent real CLI writers retain every acknowledged root after restart', async () => {
    const source = `
      import { once } from 'node:events';
      import { recordP2pForceTopicRoot } from './src/services/p2p-force-topic-store.js';
      Date.now = () => Date.parse('2026-12-13T00:00:00Z');
      process.send({ ready: true });
      await once(process, 'message');
      for (let i = 0; i < 60; i++) {
        recordP2pForceTopicRoot('cli_review', 'om_' + process.env.REVIEW_WRITER + '_' + i,
          'oc_private', { durable: true });
      }
    `;
    const children = ['a', 'b'].map(prefix => spawnTsEvalWithRepoImports(source, {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, SESSION_DATA_DIR: directory, REVIEW_WRITER: prefix },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    }));
    const diagnostics = ['', ''];
    children.forEach((child, index) => child.stderr?.on('data', data => { diagnostics[index] += data; }));
    try {
      await Promise.all(children.map(child => once(child, 'message')));
      const exited = children.map(child => once(child, 'exit'));
      children.forEach(child => child.send('start'));
      const results = await Promise.all(exited);
      expect(results, diagnostics.join('\n')).toEqual([[0, null], [0, null]]);
      markers.__resetP2pForceTopicRootsForTest();
    const restarted = markers;
      for (const prefix of ['a', 'b']) for (let i = 0; i < 60; i++) {
        expect(restarted.isP2pForceTopicRoot('cli_review', 'om_' + prefix + '_' + i, 'oc_private')).toBe(true);
      }
    } finally {
      children.forEach(child => { if (child.exitCode === null) child.kill('SIGKILL'); });
    }
  });
});
