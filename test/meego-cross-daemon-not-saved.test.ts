/** Cross-daemon completion of one Meego challenge: a late save failure must not
 * disappear when another process has already retired/replaced the challenge. */
import './helpers/require-fenced-data-dir.js';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSyncTsEvalWithRepoImports, spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { meegoHomeFor } from '../src/services/bytedcli-home.js';
import * as auth from '../src/services/meego-auth.js';

const realSetTimeout = globalThis.setTimeout;
const OPEN_ID = 'ou_cross_daemon_regression';

const notificationRace = vi.hoisted(() => ({
  lockPath: '',
  generationPath: '',
  onLockRelease: undefined as undefined | (() => void),
  onGenerationRead: undefined as undefined | ((lockHeld: boolean) => void),
}));

vi.mock('node:fs', async importOriginal => {
  const orig = await importOriginal<typeof import('node:fs')>();
  return {
    ...orig,
    readFileSync: (path: any, ...args: any[]) => {
      try { return orig.readFileSync(path, ...args); }
      finally {
        if (String(path) === notificationRace.generationPath) {
          notificationRace.onGenerationRead?.(orig.existsSync(notificationRace.lockPath));
        }
      }
    },
    unlinkSync: (path: any) => {
      orig.unlinkSync(path);
      if (String(path) === notificationRace.lockPath) notificationRace.onLockRelease?.();
    },
  };
});

function script(path: string, lines: string[]): void {
  writeFileSync(path, ['#!/bin/sh', ...lines, ''].join('\n'));
  chmodSync(path, 0o755);
}

describe('Meego not-saved evidence across daemons', () => {
  let dir = '';
  let savedPath: string | undefined;
  const children = new Set<ChildProcess>();

  afterEach(() => {
    notificationRace.lockPath = '';
    notificationRace.generationPath = '';
    notificationRace.onLockRelease = undefined;
    notificationRace.onGenerationRead = undefined;
    auth.stopAllMeegoPollers();
    vi.useRealTimers();
    for (const child of children) child.kill('SIGKILL');
    children.clear();
    process.env.PATH = savedPath;
    delete process.env.STUB_DIR;
    delete process.env.PROBE_OPEN_ID;
    if (dir) rmSync(dir, { recursive: true, force: true });
    rmSync(meegoHomeFor(OPEN_ID), { recursive: true, force: true });
  });

  const requestSource = `
    const auth = await import('./src/services/meego-auth.js');
    const result = await auth.requestMeegoLogin(process.env.PROBE_OPEN_ID, undefined, undefined,
      { retryNotSaved: process.env.PROBE_RETRY === '1' });
    auth.stopAllMeegoPollers();
    process.stdout.write(JSON.stringify(result));
  `;

  async function requestInNewDaemon(retryNotSaved = false): Promise<{ state: string; authUrl?: string }> {
    const child = spawnTsEvalWithRepoImports(requestSource, {
      env: { ...process.env, PROBE_RETRY: retryNotSaved ? '1' : '' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', chunk => { stdout += String(chunk); });
    child.stderr!.on('data', chunk => { stderr += String(chunk); });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    children.delete(child);
    if (code !== 0) throw new Error(`daemon worker exited ${code}: ${stderr}\n${stdout}`);
    return JSON.parse(stdout.trim().split('\n').at(-1)!);
  }

  function requestInNewDaemonSync(retryNotSaved = false): { state: string; authUrl?: string } {
    const child = spawnSyncTsEvalWithRepoImports(requestSource, {
      env: { ...process.env, PROBE_RETRY: retryNotSaved ? '1' : '' }, encoding: 'utf8', timeout: 15_000,
    });
    if (child.error) throw child.error;
    if (child.status !== 0) throw new Error(`daemon worker exited ${child.status}: ${child.stderr}\n${child.stdout}`);
    return JSON.parse(String(child.stdout).trim().split('\n').at(-1)!);
  }

  beforeEach(() => {
    notificationRace.lockPath = '';
    notificationRace.generationPath = '';
    notificationRace.onLockRelease = undefined;
    notificationRace.onGenerationRead = undefined;
    dir = mkdtempSync(join(tmpdir(), 'botmux-meego-cross-daemon-'));
    savedPath = process.env.PATH;
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    script(join(bin, 'bytedcli'), [
      'hold() {',
      '  [ -f "$STUB_DIR/hold-$1" ] || return 0',
      '  : > "$STUB_DIR/checking-$1"',
      '  i=0; while [ -f "$STUB_DIR/hold-$1" ]; do',
      '    [ $i -lt 400 ] || { echo "timed out waiting for release of $1" >&2; exit 1; }',
      '    sleep 0.05; i=$((i + 1))',
      '  done',
      '}',
      'case "$3 $4" in',
      '  "status ")',
      '    authenticated=false',
      // A one-shot answer is already known before its response is released.
      '    if [ -f "$STUB_DIR/authorized" ] && [ -f "$STUB_DIR/consume-authorized" ] && [ -z "$BYTEDCLI_MEEGO_TENANT" ]; then',
      '      authenticated=true; rm -f "$STUB_DIR/authorized"',
      '    fi',
      '    if [ "$PROBE_RETRY" != 1 ]; then hold status; fi',
      '    if [ -f "$STUB_DIR/authorized" ] && [ -z "$BYTEDCLI_MEEGO_TENANT" ]; then authenticated=true; fi',
      '    printf \'{"status":"success","data":{"official_meegle_cli_authenticated":%s}}\\n\' "$authenticated" ;;',
      '  "login --begin")',
      '    if [ "$PROBE_RETRY" = 1 ]; then hold begin; else hold begin-old; fi',
      '    if [ -f "$STUB_DIR/begins" ]; then n=$(($(wc -c < "$STUB_DIR/begins") + 1)); else n=1; fi',
      '    printf x >> "$STUB_DIR/begins"',
      '    printf \'{"status":"success","data":{"verification_uri_complete":"https://meego.example/device?code=%s","complete_token":"token-%s"}}\\n\' "$n" "$n" ;;',
      '  "login --complete")',
      '    if [ -f "$STUB_DIR/race" ]; then',
      '      if mkdir "$STUB_DIR/first-complete" 2>/dev/null; then',
      '        if [ -n "$PROBE_ROLE" ]; then printf %s "$PROBE_ROLE" > "$STUB_DIR/first-poller"; fi',
      // A daemon that starts too late finds this challenge already replaced and never polls it.
      '        i=0; while [ -f "$STUB_DIR/wait-for-late" ] && [ ! -d "$STUB_DIR/late-complete" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i + 1)); done',
      '        first_result=$(cat "$STUB_DIR/first-result")',
      '        hold complete',
      '        case "$first_result" in',
      '          pending) printf \'%s\\n\' \'{"status":"error","error":{"code":"MEEGO_LOGIN_TIMEOUT"}}\' ;;',
      '          error) printf \'%s\\n\' \'{"status":"error","error":{"code":"NETWORK"}}\' ;;',
      '          success) printf \'%s\\n\' \'{"status":"success","data":{"login_status":"success"}}\' ;;',
      '          expired) printf \'%s\\n\' \'{"status":"success","data":{"login_status":"expired"}}\' ;;',
      '        esac',
      '      else',
      '        mkdir "$STUB_DIR/late-complete" 2>/dev/null',
      '        if [ -f "$STUB_DIR/hold-late" ]; then hold late; else sleep 1; fi',
      '        late_result=$(cat "$STUB_DIR/late-result")',
      '        case "$late_result" in',
      '          timeout) printf \'%s\\n\' \'{"status":"error","error":{"code":"MEEGO_LOGIN_TIMEOUT"}}\' ;;',
      '          unreadable) printf \'%s\\n\' \'{"status":"error","error":{"code":"MEEGLE_AUTH_LOGIN_FAILED","message":"Official meegle device-code login did not persist a usable profile session."}}\' ;;',
      '        esac',
      '      fi',
      '    else',
      '      printf \'%s\\n\' \'{"status":"error","error":{"code":"MEEGO_LOGIN_TIMEOUT"}}\'',
      '    fi ;;',
      'esac',
    ]);
    process.env.STUB_DIR = dir;
    process.env.PROBE_OPEN_ID = OPEN_ID;
    process.env.PATH = `${bin}:${savedPath}`;
  });

  async function watchDaemon(): Promise<{ initial: { state: string }; siblingState: string; events: string[] }> {
    const source = `
      const auth = await import('./src/services/meego-auth.js');
      const { spawnSyncTsEvalWithRepoImports } = await import('./test/helpers/ts-runner.js');
      const events = [];
      auth.onMeegoLoginNotSaved(() => events.push('not_saved'));
      const initial = await auth.requestMeegoLogin(process.env.PROBE_OPEN_ID);
      // The fake CLI's begin marker precedes publication. Wait for the real
      // request to return, then keep this event loop from polling until the
      // sibling has finished, even when that process takes longer to start.
      const sibling = spawnSyncTsEvalWithRepoImports(${JSON.stringify(requestSource)}, {
        env: { ...process.env, PROBE_ROLE: 'sibling', PROBE_RETRY: '' },
        encoding: 'utf8', timeout: 10_000,
      });
      if (sibling.error) throw sibling.error;
      if (sibling.status !== 0) throw new Error('sibling failed: ' + sibling.stderr);
      const siblingState = JSON.parse(sibling.stdout.trim().split('\\n').at(-1)).state;
      await new Promise(resolve => setTimeout(resolve, 6500));
      auth.stopAllMeegoPollers();
      process.stdout.write(JSON.stringify({ initial, siblingState, events }));
    `;
    const child = spawnTsEvalWithRepoImports(source, {
      env: { ...process.env, PROBE_ROLE: 'watcher' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', chunk => { stdout += String(chunk); });
    child.stderr!.on('data', chunk => { stderr += String(chunk); });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    children.delete(child);
    if (code !== 0) throw new Error(`watcher exited ${code}: ${stderr}\n${stdout}`);
    return JSON.parse(stdout.trim().split('\n').at(-1)!);
  }

  it('retains a late explicit save failure after another daemon replaced the challenge', { timeout: 30_000 }, async () => {
    expect((await requestInNewDaemon()).state).toBe('link');
    writeFileSync(join(dir, 'wait-for-late'), '1');
    writeFileSync(join(dir, 'first-result'), 'expired');
    writeFileSync(join(dir, 'late-result'), 'unreadable');
    writeFileSync(join(dir, 'race'), '1');
    const concurrent = await Promise.all([requestInNewDaemon(), requestInNewDaemon()]);
    rmSync(join(dir, 'race'));
    const next = await requestInNewDaemon();

    expect(concurrent.map(result => result.state)).toContain('not_saved');
    expect(next.state).toBe('not_saved');
    expect(readFileSync(join(dir, 'begins'), 'utf8')).toHaveLength(2);
    const home = meegoHomeFor(OPEN_ID);
    expect(existsSync(join(home, '.botmux-meego-not-saved'))).toBe(true);
    expect(readFileSync(join(home, '.botmux-meego-not-saved'), 'utf8')).toContain('token-1');
  });

  it('does not let a late pending answer clear another daemon\'s terminal result', { timeout: 30_000 }, async () => {
    expect((await requestInNewDaemon()).state).toBe('link');
    writeFileSync(join(dir, 'first-result'), 'success');
    writeFileSync(join(dir, 'late-result'), 'timeout');
    writeFileSync(join(dir, 'race'), '1');
    const results = await Promise.all([requestInNewDaemon(), requestInNewDaemon()]);
    rmSync(join(dir, 'race'));
    expect(results.map(result => result.state)).toEqual(['not_saved', 'not_saved']);
    expect((await requestInNewDaemon()).state).toBe('not_saved');
    expect(readFileSync(join(dir, 'begins'), 'utf8')).toHaveLength(1);
    expect(existsSync(join(meegoHomeFor(OPEN_ID), '.botmux-meego-not-saved'))).toBe(true);
  });

  it('does not let an older token\'s late failure suppress an explicit retry generation', { timeout: 30_000 }, async () => {
    expect((await requestInNewDaemon()).state).toBe('link');
    writeFileSync(join(dir, 'wait-for-late'), '1');
    writeFileSync(join(dir, 'hold-late'), '1');
    writeFileSync(join(dir, 'first-result'), 'success');
    writeFileSync(join(dir, 'late-result'), 'unreadable');
    writeFileSync(join(dir, 'race'), '1');
    const racing = [requestInNewDaemon(), requestInNewDaemon()];
    // Both processes polled the original token. Keep the second response
    // pending until the first failure and the explicit retry are durable.
    await waitForProvider('late');
    expect((await Promise.race(racing)).state).toBe('not_saved');
    const fresh = await requestInNewDaemon(true);
    rmSync(join(dir, 'hold-late'));
    await Promise.all(racing);
    rmSync(join(dir, 'race'));
    const next = await requestInNewDaemon();
    expect(fresh.state).toBe('link');
    expect(next.state).toBe('link');
    expect(next.authUrl).toBe(fresh.authUrl);
    expect(next.authUrl).toContain('code=2');
    expect(readFileSync(join(dir, 'begins'), 'utf8')).toHaveLength(2);
  });

  it.each(['publishing', 'published'])('does not start a third login after a delayed status read (retry %s)', { timeout: 30_000 }, async phase => {
    expect((await requestInNewDaemon()).state).toBe('link');
    writeFileSync(join(dir, 'first-result'), 'success');
    writeFileSync(join(dir, 'race'), '1');
    writeFileSync(join(dir, 'hold-status'), '1');
    const old = requestInNewDaemon();
    await waitForProvider('status');
    rmSync(join(dir, 'race'));

    // The old request has retired its token and is checking whether it was
    // saved. Let an explicit retry advance the generation during that read.
    if (phase === 'publishing') writeFileSync(join(dir, 'hold-begin'), '1');
    const retry = requestInNewDaemon(true);
    if (phase === 'publishing') await waitForProvider('begin');
    else await retry;
    rmSync(join(dir, 'hold-status'));
    const delayed = await old;
    rmSync(join(dir, 'hold-begin'), { force: true });
    const fresh = await retry;
    expect(fresh.state).toBe('link');
    expect(fresh.authUrl).toContain('code=2');
    expect(await requestInNewDaemon()).toEqual(fresh);
    expect(readFileSync(join(dir, 'begins'), 'utf8')).toHaveLength(2);
    if (phase === 'publishing') expect(delayed.state).toBe('unavailable');
    else expect(delayed).toEqual(fresh);
  });

  it.each(['publishing', 'published'])('does not start a third login after a delayed missing status read without a challenge (retry %s)', { timeout: 30_000 }, async phase => {
    expect((await requestInNewDaemon()).state).toBe('link');
    rmSync(join(meegoHomeFor(OPEN_ID), '.botmux-meego-challenge'));
    writeFileSync(join(dir, 'hold-status'), '1');
    const old = requestInNewDaemon();
    await waitForProvider('status');

    // The old request has no challenge and is reading status before its begin.
    // Let an explicit retry advance the generation during that read.
    if (phase === 'publishing') writeFileSync(join(dir, 'hold-begin'), '1');
    const retry = requestInNewDaemon(true);
    if (phase === 'publishing') await waitForProvider('begin');
    else await retry;
    rmSync(join(dir, 'hold-status'));
    const delayed = await old;
    rmSync(join(dir, 'hold-begin'), { force: true });
    const fresh = await retry;
    expect(fresh.state).toBe('link');
    expect(fresh.authUrl).toContain('code=2');
    expect(readFileSync(join(dir, 'begins'), 'utf8')).toHaveLength(2);
    if (phase === 'publishing') expect(delayed.state).toBe('unavailable');
    else expect(delayed).toEqual(fresh);
  });

  it.each(['old-first', 'retry-first'])('does not publish a pre-retry begin token under the new generation (%s)', { timeout: 30_000 }, async order => {
    expect((await requestInNewDaemon()).state).toBe('link');
    const home = meegoHomeFor(OPEN_ID);
    const challengePath = join(home, '.botmux-meego-challenge');
    rmSync(challengePath);
    // Hold the old request's provider begin, then start an explicit retry whose
    // own begin is held too. The retry advances the generation while both calls
    // are in flight.
    writeFileSync(join(dir, 'hold-begin-old'), '1');
    const old = requestInNewDaemon();
    let retry: Promise<{ state: string; authUrl?: string }> | undefined;
    try {
      await waitForProvider('begin-old');
      writeFileSync(join(dir, 'hold-begin'), '1');
      retry = requestInNewDaemon(true);
      await waitForProvider('begin');

      let delayed: { state: string; authUrl?: string };
      let fresh: { state: string; authUrl?: string };
      if (order === 'old-first') {
        rmSync(join(dir, 'hold-begin-old'));
        delayed = await old;
        // The old token must not be stamped with the retry's generation; no
        // current challenge exists yet, so it reports superseded.
        expect(delayed.state).toBe('unavailable');
        rmSync(join(dir, 'hold-begin'));
        fresh = await retry;
      } else {
        rmSync(join(dir, 'hold-begin'));
        fresh = await retry;
        rmSync(join(dir, 'hold-begin-old'));
        delayed = await old;
        // The retry published its own token first; the old begin reuses it.
        expect(delayed).toEqual(fresh);
      }

      expect(fresh.state).toBe('link');
      const stored = JSON.parse(readFileSync(challengePath, 'utf8'));
      expect(stored.generation).toBe(1);
      expect(stored.authUrl).toBe(fresh.authUrl);
      // The provider calls cannot be withdrawn, but only the retry's token is
      // published; the old request never adopts or overwrites it.
      expect(readFileSync(join(dir, 'begins'), 'utf8')).toHaveLength(3);
      expect((await requestInNewDaemon()).authUrl).toBe(fresh.authUrl);
    } finally {
      rmSync(join(dir, 'hold-begin-old'), { force: true });
      rmSync(join(dir, 'hold-begin'), { force: true });
      await Promise.allSettled([old, retry]);
    }
  });

  it.each(['counter-advanced', 'same-generation'])('begin only reuses a challenge of the current generation (%s)', { timeout: 30_000 }, async scenario => {
    const home = meegoHomeFor(OPEN_ID);
    const challengePath = join(home, '.botmux-meego-challenge');
    const generationPath = join(home, '.botmux-meego-retry-generation');
    const generation = scenario === 'counter-advanced' ? 1 : 0;
    mkdirSync(home, { recursive: true });
    writeFileSync(generationPath, JSON.stringify({ generation }), { mode: 0o600 });
    writeFileSync(challengePath, JSON.stringify({
      token: 'token-1',
      authUrl: 'https://meego.example/device?code=1',
      createdAt: Date.now(),
      generation: 0,
    }), { mode: 0o600 });

    const outcome = await auth.begin({ home }, Date.now(), generation);
    const stored = JSON.parse(readFileSync(challengePath, 'utf8'));
    if (scenario === 'counter-advanced') {
      // The counter advanced but the old challenge has not been removed yet.
      // begin must not hand the old-generation link to a current-generation caller.
      expect(outcome.result.state).toBe('unavailable');
      expect(stored.token).toBe('token-1');
      expect(stored.generation).toBe(0);
    } else {
      expect(outcome.result).toEqual({ state: 'link', authUrl: 'https://meego.example/device?code=1' });
      expect(stored.token).toBe('token-1');
    }
  });

  it.each(['superseded', 'not_saved', 'late_authorized'])('rejects an obsolete foreground readback (%s)', { timeout: 30_000 }, async mode => {
    expect((await requestInNewDaemon()).state).toBe('link');
    writeFileSync(join(dir, 'first-result'), 'success');
    writeFileSync(join(dir, 'race'), '1');
    writeFileSync(join(dir, 'hold-status'), '1');
    if (mode === 'late_authorized') {
      writeFileSync(join(dir, 'authorized'), '1');
      writeFileSync(join(dir, 'consume-authorized'), '1');
    }
    const events: string[] = [];
    const off = auth.onMeegoLoginCompleted(id => events.push(id));
    try {
      const old = auth.requestMeegoLogin(OPEN_ID);
      await waitForProvider('status');
      expect((await requestInNewDaemon(true)).authUrl).toContain('code=2');
      const home = meegoHomeFor(OPEN_ID);
      const path = join(home, '.botmux-meego-challenge');
      const { token, generation } = JSON.parse(readFileSync(path, 'utf8'));
      if (mode === 'superseded') {
        // A second retry advanced the counter but has not retired the link yet.
        writeFileSync(join(home, '.botmux-meego-retry-generation'), JSON.stringify({ generation: generation + 1 }));
      } else {
        if (mode === 'late_authorized') rmSync(path);
        writeFileSync(join(home, '.botmux-meego-not-saved'), JSON.stringify({ token, generation, at: Date.now() }), { mode: 0o600 });
      }
      rmSync(join(dir, 'hold-status'));
      expect((await old).state).toBe('unavailable');
      expect(events).toEqual([]);
      if (mode !== 'superseded') expect((await requestInNewDaemon()).state).toBe('not_saved');
      expect(readFileSync(join(dir, 'begins'), 'utf8')).toHaveLength(2);
    } finally {
      off();
    }
  });

  it.each(['held', 'missing_challenge'])('does not let an obsolete status readback clear a newer-generation record (%s)', { timeout: 30_000 }, async mode => {
    expect((await requestInNewDaemon()).state).toBe('link');
    const home = meegoHomeFor(OPEN_ID);
    const challengePath = join(home, '.botmux-meego-challenge');
    const notSavedPath = join(home, '.botmux-meego-not-saved');
    const first = JSON.parse(readFileSync(challengePath, 'utf8'));
    if (mode === 'held') {
      // The foreground request finds the failed generation's marker and starts
      // its status readback while the marker is still current.
      writeFileSync(notSavedPath, JSON.stringify({ token: first.token, generation: 0, at: Date.now() }), { mode: 0o600 });
    } else {
      // The challenge was already retired before this request read state.
      rmSync(challengePath);
    }
    writeFileSync(join(dir, 'authorized'), '1');
    writeFileSync(join(dir, 'consume-authorized'), '1');
    writeFileSync(join(dir, 'hold-status'), '1');
    const events: string[] = [];
    const off = auth.onMeegoLoginCompleted(id => events.push(id));
    try {
      const old = auth.requestMeegoLogin(OPEN_ID);
      await waitForProvider('status');
      expect((await requestInNewDaemon(true)).authUrl).toContain('code=2');
      const second = JSON.parse(readFileSync(challengePath, 'utf8'));
      // The replacement round leaves its own terminal record before the old
      // status response is released.
      writeFileSync(notSavedPath, JSON.stringify({ token: second.token, generation: 1, at: Date.now() }), { mode: 0o600 });
      rmSync(join(dir, 'hold-status'));
      expect((await old).state).toBe('unavailable');
      expect(events).toEqual([]);
      expect(existsSync(notSavedPath)).toBe(true);
      expect(readFileSync(join(dir, 'begins'), 'utf8')).toHaveLength(2);
    } finally {
      off();
    }
  });

  it('still completes a current-generation held status readback', { timeout: 30_000 }, async () => {
    expect((await requestInNewDaemon()).state).toBe('link');
    const home = meegoHomeFor(OPEN_ID);
    const challengePath = join(home, '.botmux-meego-challenge');
    const notSavedPath = join(home, '.botmux-meego-not-saved');
    const first = JSON.parse(readFileSync(challengePath, 'utf8'));
    writeFileSync(notSavedPath, JSON.stringify({ token: first.token, generation: 0, at: Date.now() }), { mode: 0o600 });
    writeFileSync(join(dir, 'authorized'), '1');
    writeFileSync(join(dir, 'consume-authorized'), '1');
    writeFileSync(join(dir, 'hold-status'), '1');
    const events: string[] = [];
    const off = auth.onMeegoLoginCompleted(id => events.push(id));
    try {
      const old = auth.requestMeegoLogin(OPEN_ID);
      await waitForProvider('status');
      rmSync(join(dir, 'hold-status'));
      expect((await old).state).toBe('ready');
      expect(events).toEqual([OPEN_ID]);
      expect(existsSync(notSavedPath)).toBe(false);
    } finally {
      off();
    }
  });

  async function waitForProvider(step: 'complete' | 'status' | 'late' | 'begin' | 'begin-old'): Promise<void> {
    const checking = join(dir, 'checking-' + step);
    const deadline = performance.now() + 15_000;
    while (!existsSync(checking) && performance.now() < deadline) {
      await new Promise(resolve => realSetTimeout(resolve, 20));
    }
    expect(existsSync(checking), 'waiting for provider to enter ' + step).toBe(true);
  }

  it.each([
    ['success', 'unchanged'],
    ['success', 'stopped'],
    ['success', 'retried'],
    ['pending', 'retried'],
    ['error', 'retried'],
  ])('only reports a current login after a delayed poll (%s, %s)', { timeout: 30_000 }, async (outcome, mode) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const step = outcome === 'success' ? 'status' : 'complete';
    const hold = join(dir, 'hold-' + step);
    const authorized = join(dir, 'authorized');
    const events: string[] = [];
    const off = auth.onMeegoLoginCompleted(id => events.push(id));
    const offFailure = auth.onMeegoLoginNotSaved(() => events.push('not_saved'));
    try {
      expect((await auth.requestMeegoLogin(OPEN_ID)).state).toBe('link');
      writeFileSync(join(dir, 'first-result'), outcome);
      writeFileSync(join(dir, 'race'), '1');
      writeFileSync(hold, '1');
      await vi.advanceTimersToNextTimerAsync();
      await waitForProvider(step);
      expect(events).toEqual([]);
      if (mode === 'stopped') auth.stopMeegoPollersForUser(OPEN_ID);
      const failedAt = Date.now();
      if (mode === 'retried') {
        // Start a real retry in another process, then place its terminal
        // record on this clock so we can check both ends of the hold.
        expect((await requestInNewDaemon(true)).authUrl).toContain('code=2');
        const home = meegoHomeFor(OPEN_ID);
        const path = join(home, '.botmux-meego-challenge');
        const { token, generation } = JSON.parse(readFileSync(path, 'utf8'));
        rmSync(path);
        writeFileSync(join(home, '.botmux-meego-not-saved'), JSON.stringify({ at: failedAt, token, generation }), { mode: 0o600 });
        await vi.advanceTimersByTimeAsync(12_000);
      }
      writeFileSync(authorized, '1');
      rmSync(hold);
      // Requests for the same user serialize across tenants. The other tenant
      // waits for the poll to finish without producing its own completion.
      expect((await auth.requestMeegoLogin(OPEN_ID, 'dcar')).state).toBe('link');
      rmSync(authorized);
      expect(events).toEqual(mode === 'unchanged' ? [OPEN_ID] : []);
      if (mode === 'retried') {
        expect((await auth.requestMeegoLogin(OPEN_ID)).state).toBe('not_saved');
        vi.setSystemTime(failedAt + auth.MEEGO_NOT_SAVED_HOLD_MS);
        expect((await auth.requestMeegoLogin(OPEN_ID)).state).toBe('link');
      }
    } finally {
      off();
      offFailure();
      rmSync(hold, { force: true });
    }
  });

  it.each(['background', 'foreground'])('does not publish an old authorized result after a replacement login (%s)', { timeout: 30_000 }, async source => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const home = meegoHomeFor(OPEN_ID);
    const challengePath = join(home, '.botmux-meego-challenge');
    const generationPath = join(home, '.botmux-meego-retry-generation');
    const hold = join(dir, 'hold-status');
    const events: number[] = [];
    const off = auth.onMeegoLoginCompleted(() => {
      events.push(existsSync(generationPath)
        ? JSON.parse(readFileSync(generationPath, 'utf8')).generation
        : 0);
    });
    let retry: { state: string; authUrl?: string } | undefined;
    try {
      expect((await auth.requestMeegoLogin(OPEN_ID)).state).toBe('link');
      writeFileSync(join(dir, 'first-result'), 'success');
      writeFileSync(join(dir, 'race'), '1');
      writeFileSync(join(dir, 'authorized'), '1');
      // Consume the authorized answer so the retry sees a missing login and
      // actually creates its replacement link instead of returning ready.
      writeFileSync(join(dir, 'consume-authorized'), '1');
      writeFileSync(hold, '1');
      const foreground = source === 'foreground' ? auth.requestMeegoLogin(OPEN_ID) : undefined;
      if (!foreground) await vi.advanceTimersToNextTimerAsync();
      await waitForProvider('status');
      notificationRace.lockPath = `${challengePath}.lock`;
      notificationRace.onLockRelease = () => {
        notificationRace.onLockRelease = undefined;
        // The real lock has been released. If notification is outside the
        // critical section, this retry overtakes it; otherwise it follows it.
        retry = requestInNewDaemonSync(true);
      };
      rmSync(hold);
      if (foreground) expect((await foreground).state).toBe('ready');
      else await auth.requestMeegoLogin(OPEN_ID, 'dcar');
      expect(retry?.state).toBe('link');
      expect(retry?.authUrl).toContain('code=2');
      expect(events).toEqual([0]);
    } finally {
      off();
      rmSync(hold, { force: true });
    }
  });

  it('does not publish an old not-saved result after a replacement login', { timeout: 30_000 }, async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const home = meegoHomeFor(OPEN_ID);
    const challengePath = join(home, '.botmux-meego-challenge');
    const generationPath = join(home, '.botmux-meego-retry-generation');
    const hold = join(dir, 'hold-status');
    const events: number[] = [];
    const off = auth.onMeegoLoginNotSaved(() => {
      events.push(JSON.parse(readFileSync(generationPath, 'utf8')).generation);
    });
    let retry: { state: string; authUrl?: string } | undefined;
    try {
      expect((await auth.requestMeegoLogin(OPEN_ID)).state).toBe('link');
      writeFileSync(generationPath, JSON.stringify({ generation: 0 }), { mode: 0o600 });
      writeFileSync(join(dir, 'first-result'), 'success');
      writeFileSync(join(dir, 'race'), '1');
      writeFileSync(hold, '1');
      await vi.advanceTimersToNextTimerAsync();
      await waitForProvider('status');
      notificationRace.lockPath = `${challengePath}.lock`;
      notificationRace.generationPath = generationPath;
      notificationRace.onLockRelease = () => {
        notificationRace.onLockRelease = undefined;
        // This release belongs to rememberNotSaved. Arm only the final read so
        // the child never waits on a lock held by an earlier critical section.
        notificationRace.onGenerationRead = lockHeld => {
          notificationRace.onGenerationRead = undefined;
          if (lockHeld) {
            // A correct implementation notifies before this release. Defer the
            // real retry until then rather than deadlocking the held lock.
            notificationRace.onLockRelease = () => {
              notificationRace.onLockRelease = undefined;
              retry = requestInNewDaemonSync(true);
            };
          } else {
            // The vulnerable implementation has already released the lock:
            // overtake its subsequent reportNotSaved with a real new generation.
            retry = requestInNewDaemonSync(true);
          }
        };
      };
      rmSync(hold);
      await auth.requestMeegoLogin(OPEN_ID, 'dcar');
      expect(retry?.state).toBe('link');
      expect(retry?.authUrl).toContain('code=2');
      expect(events).toEqual([0]);
    } finally {
      off();
      rmSync(hold, { force: true });
    }
  });

  it.each(['unchanged', 'retried', 'stopped'])('rechecks a missing challenge while a sibling reads back the login (%s)', { timeout: 45_000 }, async mode => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const home = meegoHomeFor(OPEN_ID);
    const hold = join(dir, 'hold-status');
    const checking = join(dir, 'checking-status');
    const events: string[] = [];
    const off = auth.onMeegoLoginNotSaved(id => events.push(id));
    try {
      expect((await auth.requestMeegoLogin(OPEN_ID)).state).toBe('link');
      writeFileSync(join(dir, 'first-result'), 'success');
      writeFileSync(join(dir, 'race'), '1');
      writeFileSync(hold, '1');
      const sibling = requestInNewDaemon();
      // The sibling has removed the challenge but cannot publish its result
      // until the fake provider is released. Run the watcher inside that gap.
      await waitForProvider('status');
      expect(existsSync(join(home, '.botmux-meego-challenge'))).toBe(false);
      expect(existsSync(join(home, '.botmux-meego-not-saved'))).toBe(false);
      await vi.advanceTimersToNextTimerAsync();
      expect(events).toEqual([]);
      rmSync(hold);
      expect((await sibling).state).toBe('not_saved');
      // The sibling uses the real clock, which can be ahead on loaded hosts.
      const marker = JSON.parse(readFileSync(join(home, '.botmux-meego-not-saved'), 'utf8'));
      vi.setSystemTime(Math.max(Date.now(), marker.at));
      rmSync(checking);
      writeFileSync(hold, '1');
      await vi.advanceTimersToNextTimerAsync();
      await waitForProvider('status');
      expect(readFileSync(join(dir, 'begins'), 'utf8')).toBe('x');
      expect(existsSync(join(dir, 'late-complete'))).toBe(false);
      if (mode === 'retried') {
        // A human retry during the watcher's own status call supersedes this result.
        expect((await requestInNewDaemon(true)).authUrl).toContain('code=2');
        const fresh = JSON.parse(readFileSync(join(home, '.botmux-meego-challenge'), 'utf8'));
        vi.setSystemTime(Math.max(Date.now(), fresh.createdAt));
      } else if (mode === 'stopped') {
        auth.stopMeegoPollersForUser(OPEN_ID);
      }
      rmSync(hold);
      // A foreground request for this user runs after the watcher, so its
      // return is a barrier even when no notification is expected.
      rmSync(join(dir, 'race'));
      const next = await auth.requestMeegoLogin(OPEN_ID);
      expect(next.state).toBe(mode === 'retried' ? 'link' : 'not_saved');
      expect(events).toEqual(mode === 'unchanged' ? [OPEN_ID] : []);
      expect(readFileSync(join(dir, 'begins'), 'utf8')).toBe(mode === 'retried' ? 'xx' : 'x');
    } finally {
      off();
      rmSync(hold, { force: true });
    }
  });

  it('does not reconcile a terminal record from a newer generation for an old poller', { timeout: 30_000 }, async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const home = meegoHomeFor(OPEN_ID);
    const challengePath = join(home, '.botmux-meego-challenge');
    const generationPath = join(home, '.botmux-meego-retry-generation');
    const notSavedPath = join(home, '.botmux-meego-not-saved');
    const hold = join(dir, 'hold-status');
    const checking = join(dir, 'checking-status');
    const events: string[] = [];
    const off = auth.onMeegoLoginNotSaved(id => events.push(id));
    const waitForFile = async (path: string, timeoutMs: number): Promise<boolean> => {
      const deadline = performance.now() + timeoutMs;
      while (!existsSync(path) && performance.now() < deadline) {
        await new Promise(resolve => realSetTimeout(resolve, 20));
      }
      return existsSync(path);
    };
    try {
      expect((await auth.requestMeegoLogin(OPEN_ID)).state).toBe('link');
      const token = JSON.parse(readFileSync(challengePath, 'utf8')).token as string;
      // A generation advance in another process can remove the challenge while a
      // current-generation terminal record for this token is already durable.
      writeFileSync(generationPath, JSON.stringify({ generation: 1 }), { mode: 0o600 });
      rmSync(challengePath, { force: true });
      writeFileSync(notSavedPath, JSON.stringify({ at: Date.now(), token, generation: 1 }), { mode: 0o600 });
      writeFileSync(hold, '1');
      await vi.advanceTimersByTimeAsync(3_000);
      const reachedStatus = await waitForFile(checking, 3_000);
      if (reachedStatus) {
        rmSync(hold, { force: true });
        const deadline = performance.now() + 5_000;
        while (events.length === 0 && performance.now() < deadline) {
          await new Promise(resolve => realSetTimeout(resolve, 20));
        }
      }
      expect(events).toEqual([]);
    } finally {
      off();
      rmSync(hold, { force: true });
    }
  });

  it('reconciles a sibling daemon\'s terminal after the local challenge disappears', { timeout: 30_000 }, async () => {
    writeFileSync(join(dir, 'first-result'), 'success');
    writeFileSync(join(dir, 'late-result'), 'timeout');
    writeFileSync(join(dir, 'race'), '1');
    const watched = await watchDaemon();
    expect(watched.initial.state).toBe('link');
    expect(watched.siblingState).toBe('not_saved');
    expect(readFileSync(join(dir, 'first-poller'), 'utf8')).toBe('sibling');
    expect(readFileSync(join(dir, 'begins'), 'utf8')).toHaveLength(1);
    expect(watched.events).toEqual(['not_saved']);
  });
});
