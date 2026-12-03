import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnNodeTsScript, spawnTsScript } from './helpers/ts-runner.js';
import { upsertBridgeReplyMarker } from '../src/services/bridge-reply-marker.js';

const fixture = fileURLToPath(new URL('./fixtures/bridge-marker-once-race.ts', import.meta.url));
const upsertLockFixture = fileURLToPath(new URL('./fixtures/bridge-marker-upsert-lock-race.ts', import.meta.url));
const upsertLockProbe = fileURLToPath(new URL('./fixtures/bridge-marker-upsert-lock-race.test.ts', import.meta.url));
const vitestBin = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function waitFor(condition: () => boolean, description: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`);
    await new Promise<void>(resolve => { const timer = setTimeout(resolve, 10); timer.unref?.(); });
  }
}

describe('bridge reply marker replay idempotency', () => {
  it('serializes concurrent lock-free replay check-and-append under the journal lock', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bridge-marker-once-race-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const barrier = join(root, 'barrier');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(barrier, { recursive: true });
    const children = Array.from({ length: 6 }, () => {
      const child = spawnTsScript(fixture, [], {
        env: {
          ...process.env,
          BOTMUX_TEST_MARKER_DATA_DIR: dataDir,
          BOTMUX_TEST_MARKER_BARRIER: barrier,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      const exited = new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(`marker race child exited ${code}: ${stderr}`)));
      });
      return { child, exited };
    });
    try {
      await waitFor(() => children.every(({ child }) => existsSync(join(barrier, `${child.pid}.ready`))), 'all replay children to be ready');
      writeFileSync(join(barrier, 'release'), 'release');
      await Promise.all(children.map(({ exited }) => exited));
    } finally {
      if (!existsSync(join(barrier, 'release'))) writeFileSync(join(barrier, 'release'), 'release');
      for (const { child } of children) if (child.exitCode === null) child.kill('SIGTERM');
    }
    const markers = readFileSync(join(dataDir, 'turn-sends', 'sid.jsonl'), 'utf8')
      .trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({
      turnId: 'om_A', messageId: 'om_final', responseKind: 'final', sentAtMs: 1000,
    });
  }, 30_000);

  it('merges early and aggregate evidence into one identity without disturbing later turns', () => {
    const root = mkdtempSync(join(tmpdir(), 'bridge-marker-upsert-')); roots.push(root);
    const dataDir = join(root, 'data'); mkdirSync(join(dataDir, 'turn-sends'), { recursive: true });
    const primary = { sentAtMs: 100, sessionId: 'sid', turnId: 'om_A', messageId: 'om_A', responseKind: 'final',
      deliveryKind: 'current_session_send', terminalCarrier: 'standard_reply_card', attachmentsExpected: 1 };
    writeFileSync(join(dataDir, 'turn-sends', 'sid.jsonl'), [
      JSON.stringify(primary),
      JSON.stringify({ ...primary, deliveryReceipt: { status: 'delivered', messages: [{ messageId: 'om_A', kind: 'primary' }] } }),
      JSON.stringify({ ...primary, turnId: 'om_B', messageId: 'om_A', sentAtMs: 200 }),
    ].join('\n') + '\n');
    const merged = upsertBridgeReplyMarker({
      dataDir, sessionId: 'sid', sentAtMs: 100, messageId: 'om_A', turnId: 'om_A',
      deliveryKind: 'current_session_send', content: 'answer', responseKind: 'final', attachmentsExpected: 1,
      deliveryReceipt: { status: 'delivered', messages: [
        { messageId: 'om_A', kind: 'primary' }, { messageId: 'om_file', kind: 'attachment' },
      ] },
    });
    expect(merged.terminalCarrier).toBe('standard_reply_card');
    const markers = readFileSync(join(dataDir, 'turn-sends', 'sid.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(markers.map(marker => marker.turnId)).toEqual(['om_A', 'om_B']);
    expect(markers[0]).toMatchObject({ terminalCarrier: 'standard_reply_card', attachmentsExpected: 1,
      deliveryReceipt: { status: 'delivered', messages: [
        { messageId: 'om_A', kind: 'primary' }, { messageId: 'om_file', kind: 'attachment' },
      ] } });
  });

  it('blocks an independent append until an in-flight upsert rewrite completes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bridge-marker-upsert-lock-race-')); roots.push(root);
    const dataDir = join(root, 'data'); const barrier = join(root, 'barrier');
    mkdirSync(join(dataDir, 'turn-sends'), { recursive: true }); mkdirSync(barrier);
    writeFileSync(join(dataDir, 'turn-sends', 'sid.jsonl'), JSON.stringify({
      sentAtMs: 100, sessionId: 'sid', turnId: 'om_A', messageId: 'om_A', responseKind: 'final',
      deliveryKind: 'current_session_send', terminalCarrier: 'standard_reply_card', attachmentsExpected: 1,
    }) + '\n');
    const children: Array<{ child: ReturnType<typeof spawnTsScript>; exited: Promise<void> }> = [];
    const start = (mode: 'upsert' | 'append') => {
      const options = {
        env: { ...process.env, BOTMUX_TEST_MARKER_DATA_DIR: dataDir, BOTMUX_TEST_MARKER_BARRIER: barrier, BOTMUX_TEST_MARKER_MODE: mode },
        stdio: ['ignore', 'pipe', 'pipe'] as const,
      };
      const child = mode === 'upsert'
        ? spawnTsScript(vitestBin, ['run', upsertLockProbe], options)
        : spawnNodeTsScript(upsertLockFixture, [], options);
      let stderr = ''; child.stderr.on('data', chunk => { stderr += String(chunk); });
      const exited = new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${mode} child exited ${code}: ${stderr}`)));
      });
      children.push({ child, exited });
      return children.at(-1)!;
    };
    const upsert = start('upsert');
    let append: (typeof children)[number] | undefined;
    try {
      await waitFor(() => existsSync(join(barrier, 'upsert-ready')), 'upsert to pause before rename');
      append = start('append');
      await waitFor(() => existsSync(join(barrier, 'append-started')), 'append to start while upsert owns the lock');
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(existsSync(join(barrier, 'append-done'))).toBe(false);
      expect(existsSync(join(barrier, 'rename-finished'))).toBe(false);
      writeFileSync(join(barrier, 'release'), '1');
      await Promise.all([upsert.exited, append.exited]);
    } finally {
      if (!existsSync(join(barrier, 'release'))) writeFileSync(join(barrier, 'release'), '1');
      for (const { child } of children) if (child.exitCode === null) child.kill('SIGTERM');
    }
    const markers = readFileSync(join(dataDir, 'turn-sends', 'sid.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(markers.map(marker => marker.messageId)).toEqual(['om_A', 'om_concurrent_B']);
    expect(markers[0]).toMatchObject({ terminalCarrier: 'standard_reply_card',
      deliveryReceipt: { status: 'delivered', messages: [
        { messageId: 'om_A', kind: 'primary' }, { messageId: 'om_file', kind: 'attachment' },
      ] } });
  }, 30_000);
});
