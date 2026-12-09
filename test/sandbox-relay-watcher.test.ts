import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { startOutboxWatcher } from '../src/adapters/backend/sandbox.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('sandbox relay watcher host handoff', () => {
  it('re-execs send on the host with every expected link preserved', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-relay-expected-link-'));
    roots.push(root);
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);
    const fixture = join(root, 'send-echo.mjs');
    writeFileSync(fixture, `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }));`);
    const id = 'expected-link-1';
    const first = 'https://example.test/problem';
    const second = 'https://example.test/problem';
    writeFileSync(join(outbox, `${id}.content`), `${first}\n${second}`);
    writeFileSync(join(outbox, `${id}.req.json`), JSON.stringify({
      contentFile: `${id}.content`,
      flags: ['--expected-link', first, '--expected-link', second, '--no-mention'],
    }));
    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-source', { cliPath: fixture });
    try {
      const responsePath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(responsePath)).toBe(true), { timeout: 5_000 });
      const response = JSON.parse(readFileSync(responsePath, 'utf8')) as { code: number; stdout: string; stderr: string };
      expect(response.code, response.stderr).toBe(0);
      const child = JSON.parse(response.stdout) as { argv: string[] };
      expect(child.argv).toEqual([
        'send', '--expected-link', first, '--expected-link', second, '--no-mention',
        '--content-file', expect.any(String), '--session-id', 'forced-source',
      ]);
    } finally {
      stop();
    }
  });

  it('hands relayed images to the host send as --images staged outside the outbox, not as --files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-relay-image-'));
    roots.push(root);
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);
    const fixture = join(root, 'send-echo-image.mjs');
    writeFileSync(fixture, `
      import { readFileSync } from 'node:fs';
      const argv = process.argv.slice(2);
      const imagePath = argv[argv.indexOf('--images') + 1];
      process.stdout.write(JSON.stringify({ argv, imageBytes: readFileSync(imagePath, 'utf8') }));
    `);
    const id = 'image-1';
    const imageName = `${id}-deadbeef-chart.png`;
    writeFileSync(join(outbox, `${id}.content`), 'look at this chart');
    writeFileSync(join(outbox, imageName), 'PNG-BYTES');
    writeFileSync(join(outbox, `${id}.req.json`), JSON.stringify({
      contentFile: `${id}.content`,
      images: [imageName],
      flags: ['--no-mention'],
    }));
    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-source', { cliPath: fixture });
    try {
      const responsePath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(responsePath)).toBe(true), { timeout: 5_000 });
      const response = JSON.parse(readFileSync(responsePath, 'utf8')) as { code: number; stdout: string; stderr: string };
      expect(response.code, response.stderr).toBe(0);
      const argv = (JSON.parse(response.stdout) as { argv: string[] }).argv;
      expect(argv).not.toContain('--files');
      expect(argv).toEqual([
        'send', '--no-mention',
        '--content-file', expect.any(String),
        '--images', expect.any(String),
        '--session-id', 'forced-source',
      ]);
      const stagedImage = argv[argv.indexOf('--images') + 1];
      // Staged under the original basename (outbox prefix stripped) in a per-file dir.
      expect(basename(stagedImage)).toBe('chart.png');
      // The bytes cross via the host-private staging dir, a sibling of the outbox —
      // never via a path that still names the sandbox-writable outbox. The fixture
      // reads them while the child runs because finish() deletes staging right after.
      expect(dirname(dirname(stagedImage))).toBe(join(root, 'relay-staging'));
      expect(stagedImage.startsWith(outbox)).toBe(false);
      const { imageBytes } = JSON.parse(response.stdout) as { imageBytes: string };
      expect(imageBytes).toBe('PNG-BYTES');
    } finally {
      stop();
    }
  });

  it('uploads relayed files under their original names and cleans the per-file staging dirs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-relay-files-'));
    roots.push(root);
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);
    const fixture = join(root, 'send-echo-files.mjs');
    writeFileSync(fixture, `
      import { readFileSync } from 'node:fs';
      const argv = process.argv.slice(2);
      const files = argv.flatMap((a, i) => a === '--files' ? [argv[i + 1]] : []);
      process.stdout.write(JSON.stringify({ argv, files, bytes: files.map(f => readFileSync(f, 'utf8')) }));
    `);
    const id = 'files-1';
    // Two attachments that share an original basename must not collide in staging.
    const first = `${id}-0a1b2c3d-报告.xlsx`;
    const second = `${id}-4e5f6a7b-报告.xlsx`;
    const plain = 'notes.txt';
    writeFileSync(join(outbox, `${id}.content`), 'files attached');
    writeFileSync(join(outbox, first), 'ONE');
    writeFileSync(join(outbox, second), 'TWO');
    writeFileSync(join(outbox, plain), 'THREE');
    writeFileSync(join(outbox, `${id}.req.json`), JSON.stringify({
      contentFile: `${id}.content`,
      attachments: [first, second, plain],
      flags: ['--no-mention'],
    }));
    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-source', { cliPath: fixture });
    try {
      const responsePath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(responsePath)).toBe(true), { timeout: 5_000 });
      const response = JSON.parse(readFileSync(responsePath, 'utf8')) as { code: number; stdout: string; stderr: string };
      expect(response.code, response.stderr).toBe(0);
      const { files, bytes } = JSON.parse(response.stdout) as { files: string[]; bytes: string[] };
      expect(files.map(f => basename(f))).toEqual(['报告.xlsx', '报告.xlsx', 'notes.txt']);
      expect(new Set(files.map(f => dirname(f))).size).toBe(3);
      for (const f of files) expect(dirname(dirname(f))).toBe(join(root, 'relay-staging'));
      expect(bytes).toEqual(['ONE', 'TWO', 'THREE']);
      expect(readdirSync(join(root, 'relay-staging'))).toEqual([]);
    } finally {
      stop();
    }
  });

  it('re-execs dispatch on the host with a forced source session and bounded routing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-relay-dispatch-'));
    roots.push(root);
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);
    const fixture = join(root, 'dispatch-echo.mjs');
    writeFileSync(fixture, `
      import { readFileSync } from 'node:fs';
      const argv = process.argv.slice(2);
      const value = flag => argv[argv.indexOf(flag) + 1];
      process.stdout.write(JSON.stringify({ command: argv[0], argv, sessionId: value('--session-id'), brief: readFileSync(value('--brief-file'), 'utf8') }));
    `);
    const id = 'dispatch-1';
    writeFileSync(join(outbox, `${id}.content`), 'bounded task');
    writeFileSync(join(outbox, `${id}.req.json`), JSON.stringify({
      command: 'dispatch',
      contentFile: `${id}.content`,
      flags: ['--title', 'work', '--bot-app', 'cli_target', '--chat-id', 'oc_target', '--delegate', 'schedule:create'],
    }));
    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-source', { cliPath: fixture });
    try {
      const responsePath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(responsePath)).toBe(true), { timeout: 5_000 });
      const response = JSON.parse(readFileSync(responsePath, 'utf8')) as { code: number; stdout: string; stderr: string };
      expect(response.code, response.stderr).toBe(0);
      const child = JSON.parse(response.stdout) as { command: string; argv: string[]; sessionId: string; brief: string };
      expect(child.command).toBe('dispatch');
      expect(child.sessionId).toBe('forced-source');
      expect(child.brief).toBe('bounded task');
      expect(child.argv).toContain('cli_target');
      expect(child.argv).toContain('oc_target');
      expect(child.argv).toContain('schedule:create');
    } finally {
      stop();
    }
  });

  it('supplies only the host-authorized live turn to a dispatch re-exec', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-relay-dispatch-turn-'));
    roots.push(root);
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);
    const fixture = join(root, 'dispatch-turn-echo.mjs');
    writeFileSync(fixture, `
      process.stdout.write(JSON.stringify({
        authorized: process.env.BOTMUX_HOST_RELAY_AUTHORIZED ?? null,
        turnId: process.env.BOTMUX_TURN_ID ?? null,
      }));
    `);
    const id = 'dispatch-turn';
    writeFileSync(join(outbox, `${id}.content`), 'task');
    writeFileSync(join(outbox, `${id}.req.json`), JSON.stringify({
      command: 'dispatch', contentFile: `${id}.content`,
      flags: ['--bot-app', 'cli_target', '--into', 'om_existing'],
    }));
    const stop = startOutboxWatcher(outbox, {
      ...process.env,
      BOTMUX_HOST_RELAY_AUTHORIZED: '',
      BOTMUX_TURN_ID: 'stale-inherited-turn',
    }, 'forced-source', {
      cliPath: fixture,
      authorize: () => ({ ok: true as const, origin: { turnId: 'om_active_turn' } }),
    });
    try {
      const responsePath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(responsePath)).toBe(true), { timeout: 5_000 });
      const response = JSON.parse(readFileSync(responsePath, 'utf8')) as { code: number; stdout: string; stderr: string };
      expect(response.code, response.stderr).toBe(0);
      expect(JSON.parse(response.stdout)).toEqual({ authorized: '1', turnId: 'om_active_turn' });
    } finally {
      stop();
    }
  });

  it('rejects forged or legacy dispatch targets before spawning the host child', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-relay-dispatch-reject-'));
    roots.push(root);
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);
    const fixture = join(root, 'should-not-run.mjs');
    writeFileSync(fixture, `process.stdout.write('ran');`);
    const id = 'dispatch-reject';
    writeFileSync(join(outbox, `${id}.content`), 'task');
    writeFileSync(join(outbox, `${id}.req.json`), JSON.stringify({
      command: 'dispatch', contentFile: `${id}.content`, flags: ['--bot', 'friendly-name'],
    }));
    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-source', { cliPath: fixture });
    try {
      const responsePath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(responsePath)).toBe(true), { timeout: 5_000 });
      const response = JSON.parse(readFileSync(responsePath, 'utf8')) as { code: number; stdout: string; stderr: string };
      expect(response.code).toBe(1);
      expect(response.stdout).toBe('');
      expect(response.stderr).toContain('dispatch flag not allowed');
    } finally {
      stop();
    }
  });

  it('relays exactly one bounded dispatch --into root to the host child', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-relay-dispatch-into-'));
    roots.push(root);
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);
    const fixture = join(root, 'dispatch-host.mjs');
    writeFileSync(fixture, `
      const argv = process.argv.slice(2);
      process.stdout.write(JSON.stringify({ argv }));
    `);
    const id = 'dispatch-into';
    writeFileSync(join(outbox, `${id}.content`), 'task');
    writeFileSync(join(outbox, `${id}.req.json`), JSON.stringify({
      command: 'dispatch',
      contentFile: `${id}.content`,
      flags: ['--bot-app', 'cli_target', '--into', 'om_existing_root'],
    }));
    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-source', { cliPath: fixture });
    try {
      const responsePath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(responsePath)).toBe(true), { timeout: 5_000 });
      const response = JSON.parse(readFileSync(responsePath, 'utf8')) as { code: number; stdout: string; stderr: string };
      expect(response.code, response.stderr).toBe(0);
      const { argv } = JSON.parse(response.stdout) as { argv: string[] };
      expect(argv[0]).toBe('dispatch');
      expect(argv[argv.indexOf('--into') + 1]).toBe('om_existing_root');
      expect(argv.filter(token => token === '--into')).toHaveLength(1);
      // Still the worker-forced source session.
      expect(argv[argv.indexOf('--session-id') + 1]).toBe('forced-source');
    } finally {
      stop();
    }
  });

  it.each([
    ['a malformed root', ['--bot-app', 'cli_target', '--into', 'oc_not_a_message'], 'dispatch --into is invalid'],
    ['a path-like root', ['--bot-app', 'cli_target', '--into', 'om_../../x'], 'dispatch --into is invalid'],
    ['two roots', ['--bot-app', 'cli_target', '--into', 'om_a', '--into', 'om_b'], 'dispatch --into may only be specified once'],
  ])('rejects a hand-written dispatch request with %s before spawning the host child', async (_label, flags, error) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-relay-dispatch-into-reject-'));
    roots.push(root);
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);
    const fixture = join(root, 'should-not-run.mjs');
    writeFileSync(fixture, `process.stdout.write('ran');`);
    const id = 'dispatch-into-reject';
    writeFileSync(join(outbox, `${id}.content`), 'task');
    writeFileSync(join(outbox, `${id}.req.json`), JSON.stringify({
      command: 'dispatch', contentFile: `${id}.content`, flags,
    }));
    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-source', { cliPath: fixture });
    try {
      const responsePath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(responsePath)).toBe(true), { timeout: 5_000 });
      const response = JSON.parse(readFileSync(responsePath, 'utf8')) as { code: number; stdout: string; stderr: string };
      expect(response.code).toBe(1);
      expect(response.stdout).toBe('');
      expect(response.stderr).toContain(error);
    } finally {
      stop();
    }
  });

  it('relays task-tree metadata flags (--kind/--task-id/--task-url) through to the host child', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-relay-dispatch-tree-'));
    roots.push(root);
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);
    const fixture = join(root, 'dispatch-tree-echo.mjs');
    writeFileSync(fixture, `
      process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }));
    `);
    const id = 'dispatch-tree';
    writeFileSync(join(outbox, `${id}.content`), 'review task');
    writeFileSync(join(outbox, `${id}.req.json`), JSON.stringify({
      command: 'dispatch',
      contentFile: `${id}.content`,
      flags: ['--title', 'work', '--bot-app', 'cli_target',
        '--kind', 'review', '--task-id', 'REQ-1', '--task-url', 'https://example.com/req/1'],
    }));
    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-source', { cliPath: fixture });
    try {
      const responsePath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(responsePath)).toBe(true), { timeout: 5_000 });
      const response = JSON.parse(readFileSync(responsePath, 'utf8')) as { code: number; stdout: string; stderr: string };
      expect(response.code, response.stderr).toBe(0);
      const { argv } = JSON.parse(response.stdout) as { argv: string[] };
      expect(argv).toContain('review');
      expect(argv).toContain('REQ-1');
      expect(argv).toContain('https://example.com/req/1');
      expect(argv[argv.indexOf('--kind') + 1]).toBe('review');
    } finally {
      stop();
    }
  });

  it.each([
    ['a bad --kind enum', ['--title', 't', '--kind', 'bogus'], 'dispatch --kind must be task or review'],
    ['a non-https --task-url', ['--title', 't', '--task-url', 'http://insecure/x'], 'dispatch --task-url must be an https URL'],
    ['a javascript --task-url', ['--title', 't', '--task-url', 'javascript:alert(1)'], 'dispatch --task-url must be an https URL'],
  ])('rejects task-tree metadata with %s before spawning the host child', async (_label, flags, error) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-relay-dispatch-tree-reject-'));
    roots.push(root);
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);
    const fixture = join(root, 'should-not-run.mjs');
    writeFileSync(fixture, `process.stdout.write('ran');`);
    const id = 'dispatch-tree-reject';
    writeFileSync(join(outbox, `${id}.content`), 'task');
    writeFileSync(join(outbox, `${id}.req.json`), JSON.stringify({
      command: 'dispatch', contentFile: `${id}.content`, flags,
    }));
    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-source', { cliPath: fixture });
    try {
      const responsePath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(responsePath)).toBe(true), { timeout: 5_000 });
      const response = JSON.parse(readFileSync(responsePath, 'utf8')) as { code: number; stdout: string; stderr: string };
      expect(response.code).toBe(1);
      expect(response.stdout).toBe('');
      expect(response.stderr).toContain(error);
    } finally {
      stop();
    }
  });

  it('materializes prepared card bytes and passes only the private path to the host child', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-relay-watcher-'));
    roots.push(root);
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);

    const fixture = join(root, 'relay-host-fixture.mjs');
    writeFileSync(fixture, `
      import { readFileSync } from 'node:fs';
      const argv = process.argv.slice(2);
      const value = flag => {
        const index = argv.indexOf(flag);
        return index >= 0 ? argv[index + 1] : undefined;
      };
      const rawPath = value('--content-file');
      const preparedPath = process.env.BOTMUX_CARD_PREPARED_CONTENT_FILE;
      process.stdout.write(JSON.stringify({
        command: argv[0],
        argv,
        raw: readFileSync(rawPath, 'utf8'),
        prepared: readFileSync(preparedPath, 'utf8'),
        selected: preparedPath ? readFileSync(preparedPath, 'utf8') : readFileSync(rawPath, 'utf8'),
        rawPath,
        preparedPath,
        localLinkMode: process.env.BOTMUX_CARD_LOCAL_LINK_MODE,
        relayEnv: process.env.BOTMUX_SEND_RELAY ?? null,
        originChannel: process.env.BOTMUX_ORIGIN_CHANNEL_ID ?? null,
        sessionId: value('--session-id'),
      }));
    `);

    const id = 'request-1';
    const rawName = `${id}.content`;
    const preparedName = `${id}.card-content`;
    const reqName = `${id}.req.json`;
    writeFileSync(join(outbox, rawName), 'RAW');
    writeFileSync(join(outbox, preparedName), 'PREPARED');
    writeFileSync(join(outbox, reqName), JSON.stringify({
      contentFile: rawName,
      preparedContentFile: preparedName,
      flags: ['--no-mention'],
    }));

    const stop = startOutboxWatcher(outbox, {
      ...process.env,
      BOTMUX_SEND_RELAY: outbox,
      BOTMUX_ORIGIN_CHANNEL_ID: 'ab'.repeat(32),
      BOTMUX_CARD_PREPARED_CONTENT_FILE: '/untrusted/stale-prepared.md',
    }, 'forced-session', { cliPath: fixture });

    try {
      const responsePath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(responsePath)).toBe(true), { timeout: 5_000 });

      const response = JSON.parse(readFileSync(responsePath, 'utf8')) as {
        code: number;
        stdout: string;
        stderr: string;
      };
      expect(response.code, response.stderr).toBe(0);
      const child = JSON.parse(response.stdout) as {
        command: string;
        argv: string[];
        raw: string;
        prepared: string;
        selected: string;
        rawPath: string;
        preparedPath: string;
        localLinkMode: string;
        relayEnv: string | null;
        originChannel: string | null;
        sessionId: string;
      };

      expect(child).toMatchObject({
        command: 'send',
        raw: 'RAW',
        prepared: 'PREPARED',
        selected: 'PREPARED',
        localLinkMode: 'disabled',
        relayEnv: null,
        originChannel: null,
        sessionId: 'forced-session',
      });
      expect(dirname(child.rawPath)).toBe(join(root, 'relay-staging'));
      expect(dirname(child.preparedPath)).toBe(join(root, 'relay-staging'));
      expect(child.argv).toContain(child.rawPath);
      expect(child.argv).not.toContain(child.preparedPath);
      expect(child.preparedPath.startsWith(`${outbox}/`)).toBe(false);

      expect(existsSync(join(outbox, reqName))).toBe(false);
      expect(existsSync(child.rawPath)).toBe(false);
      expect(existsSync(child.preparedPath)).toBe(false);
      expect(readdirSync(join(root, 'relay-staging'))).toEqual([]);
    } finally {
      stop();
    }
  });

  it.each([false, true])('only host authorization supplies reply addressing (%s)', async (authorized) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-relay-forged-'));
    roots.push(root);
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);

    const fixture = join(root, 'origin-echo.mjs');
    writeFileSync(fixture, `
      process.stdout.write(JSON.stringify({
        authorized: process.env.BOTMUX_HOST_RELAY_AUTHORIZED ?? null,
        turnId: process.env.BOTMUX_TURN_ID ?? null,
        replyMessageId: process.env.BOTMUX_REPLY_MESSAGE_ID ?? null,
        dispatchAttempt: process.env.BOTMUX_DISPATCH_ATTEMPT ?? null,
        sessionId: process.env.BOTMUX_SESSION_ID ?? null,
      }));
    `);

    const id = 'forged-1';
    writeFileSync(join(outbox, `${id}.content`), 'RAW');
    writeFileSync(join(outbox, `${id}.req.json`), JSON.stringify({
      contentFile: `${id}.content`,
      flags: ['--no-mention'],
      // Sandbox-forged durable origin — the sandbox controls every byte here and
      // must never have it promoted to a trusted origin without a host authorize.
      originTurnId: 'forged-turn',
      originDispatchAttempt: 99,
    }));

    // baseEnv also carries stale/inherited trust markers that must be scrubbed.
    const stop = startOutboxWatcher(outbox, {
      ...process.env,
      BOTMUX_TURN_ID: 'stale-inherited-turn',
      BOTMUX_REPLY_MESSAGE_ID: 'om_forged',
      BOTMUX_DISPATCH_ATTEMPT: '7',
      BOTMUX_HOST_RELAY_AUTHORIZED: '',
    }, 'forced-session', { cliPath: fixture, ...(authorized ? { authorize: () => ({ ok: true as const, origin: { turnId: 'om_active', replyMessageId: 'om_latest' } }) } : {}) });

    try {
      const responsePath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(responsePath)).toBe(true), { timeout: 5_000 });
      const response = JSON.parse(readFileSync(responsePath, 'utf8')) as { code: number; stdout: string; stderr: string };
      expect(response.code, response.stderr).toBe(0);
      const child = JSON.parse(response.stdout) as {
        authorized: string | null; turnId: string | null; replyMessageId: string | null; dispatchAttempt: string | null; sessionId: string | null;
      };
      // The host re-exec itself is trusted, but with no authorize decision the
      // durable origin is dropped and inherited markers scrubbed — the forged
      // originTurnId/dispatchAttempt never reach the host send.
      expect(child.authorized).toBe('1');
      expect(child.turnId).toBe(authorized ? 'om_active' : null);
      expect(child.replyMessageId).toBe(authorized ? 'om_latest' : null);
      expect(child.dispatchAttempt).toBeNull();
      expect(child.sessionId).toBe('forced-session');
    } finally {
      stop();
    }
  });

  it('rejects a relay whose claimed origin capability fails host authorization', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-relay-reject-'));
    roots.push(root);
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);

    const fixture = join(root, 'should-not-run.mjs');
    writeFileSync(fixture, `process.stdout.write(JSON.stringify({ ran: true }));`);

    const id = 'reject-1';
    writeFileSync(join(outbox, `${id}.content`), 'RAW');
    writeFileSync(join(outbox, `${id}.req.json`), JSON.stringify({
      contentFile: `${id}.content`,
      flags: ['--no-mention'],
      originCapability: 'deadbeef'.repeat(4), // 32-char hex, but the host rejects it
    }));

    const authorize = vi.fn(() => ({ ok: false as const, error: 'origin_mismatch: relay capability is stale' }));
    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-session', { cliPath: fixture, authorize });

    try {
      const responsePath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(responsePath)).toBe(true), { timeout: 5_000 });
      const response = JSON.parse(readFileSync(responsePath, 'utf8')) as { code: number; stdout: string; stderr: string };
      // Rejected before any host child is spawned; the fixture never runs.
      expect(response.code).toBe(2);
      expect(response.stdout).toBe('');
      expect(response.stderr).toContain('relay rejected');
      expect(authorize).toHaveBeenCalledWith({ capability: 'deadbeef'.repeat(4), command: 'send' });
    } finally {
      stop();
    }
  });
});

// inotify reports a directory's entries in the order they changed; macOS
// FSEvents may coalesce them, so the ordering proof runs where workers run.
describe.skipIf(process.platform !== 'linux')('sandbox relay watcher completion order', () => {
  it.each([
    ['served', JSON.stringify({ contentFile: 'order-1.content', flags: [] }), 0],
    ['rejected', '{', 1],
  ] as const)('consumes a %s request before its response becomes visible', async (_label, request, code) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-relay-order-'));
    roots.push(root);
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);
    const fixture = join(root, 'send-ok.mjs');
    writeFileSync(fixture, `process.stdout.write('ok');`);
    const id = 'order-1';
    writeFileSync(join(outbox, `${id}.content`), 'pong');
    writeFileSync(join(outbox, `${id}.req.json`), request);
    // Armed after the request exists, so its only rename is its removal.
    const renamed: string[] = [];
    const observer = watch(outbox, (event, name) => {
      if (event === 'rename' && name) renamed.push(String(name));
    });
    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-source', { cliPath: fixture });
    try {
      await vi.waitFor(() => expect(renamed).toEqual(
        expect.arrayContaining([`${id}.req.json`, `${id}.res.json`]),
      ), { timeout: 10_000 });
      // Whoever sees the response must find its request already consumed: a
      // watcher taking over this outbox would otherwise run it a second time.
      expect(renamed.indexOf(`${id}.req.json`)).toBeLessThan(renamed.indexOf(`${id}.res.json`));
      const response = JSON.parse(readFileSync(join(outbox, `${id}.res.json`), 'utf8')) as { code: number };
      expect(response.code).toBe(code);
    } finally {
      stop();
      observer.close();
    }
  });
});
