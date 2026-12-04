// Real Dashboard route, browser audio player and localhost daemon fixture. Hold
// the unread tail of the first audio response to make an actual seek necessary.
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium, type Browser } from 'playwright';
import { expect, it } from 'vitest';
import { loadOrCreatePersistedToken } from '../src/dashboard/auth.js';
import { FeishuAudioPlayer } from '../src/dashboard/web/session-history/FeishuMediaRenderer.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

function wave(): Buffer {
  const rate = 16000;
  const file = Buffer.alloc(44 + 120 * rate);
  file.write('RIFF'); file.writeUInt32LE(file.length - 8, 4); file.write('WAVEfmt ', 8);
  file.writeUInt32LE(16, 16); file.writeUInt16LE(1, 20); file.writeUInt16LE(1, 22);
  file.writeUInt32LE(rate, 24); file.writeUInt32LE(rate, 28); file.writeUInt16LE(1, 32); file.writeUInt16LE(8, 34);
  file.write('data', 36); file.writeUInt32LE(file.length - 44, 40); file.fill(128, 44);
  return file;
}

it('seeks beyond the buffered part of a Feishu voice recording through the owner Dashboard', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bmx-history-seek-'));
  const botDir = join(root, '.botmux');
  const dataDir = join(botDir, 'data');
  const registry = join(dataDir, 'dashboard-daemons');
  mkdirSync(registry, { recursive: true });
  writeFileSync(join(botDir, '.data-dir'), dataDir + '\n');
  writeFileSync(join(botDir, '.env'), '');
  const bots = join(botDir, 'bots.json');
  writeFileSync(bots, '[]');
  const token = loadOrCreatePersistedToken(join(botDir, '.dashboard-token'));
  const cookie = 'botmux_dashboard_token=' + token;
  const file = wave();
  const mediaPath = '/api/sessions/voice/media/om_voice/file_voice';
  const daemon = createServer((req, res) => {
    if (req.url === '/api/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); return; }
    if (req.url?.includes('/media/om_denied/')) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'resource_unavailable' }));
      return;
    }
    if (req.url?.includes('/media/om_picture/')) {
      res.writeHead(200, { 'content-type': 'image/png', 'content-disposition': 'inline' });
      res.end('picture');
      return;
    }
    if (req.url?.includes('/media/om_video/')) {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-disposition': 'inline' });
      res.end('video fixture');
      return;
    }
    if (req.url?.startsWith(mediaPath)) {
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(file.length),
        'content-disposition': req.url.includes('download=1') ? 'attachment' : 'inline', 'cache-control': 'no-store' });
      res.end(file); return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(req.url === '/api/sessions' ? JSON.stringify({ sessions: [{ sessionId: 'voice', larkAppId: 'cli_fixture', status: 'idle' }] }) : '{}');
  });
  const daemonOrigin = await listen(daemon);
  writeFileSync(join(registry, 'cli_fixture.json'), JSON.stringify({ larkAppId: 'cli_fixture', botName: 'Recorder', botIndex: 0,
    ipcPort: Number(new URL(daemonOrigin).port), pid: process.pid, startedAt: Date.now(), lastHeartbeat: Date.now() }));
  const child = spawnTsScript(resolve('src/index-dashboard.ts'), [], { cwd: process.cwd(), env: {
    ...process.env, HOME: root, USERPROFILE: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: bots,
    BOTMUX_DASHBOARD_PORT: '0', BOTMUX_DASHBOARD_HOST: '127.0.0.1', BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
  }, stdio: 'ignore' });
  let browser: Browser | undefined;
  let network: Server | undefined;
  try {
    let dashboard = '';
    await expect.poll(async () => {
      try {
        dashboard = 'http://127.0.0.1:' + readFileSync(join(botDir, '.dashboard-port'), 'utf8').trim();
        const response = await fetch(dashboard + '/api/sessions', { headers: { cookie } });
        return (await response.json()).sessions?.some((s: any) => s.sessionId === 'voice') === true;
      } catch { return false; }
    }, { timeout: 16000 }).toBe(true);
    const get = (range: string, path = mediaPath, extraHeaders: Record<string, string> = {}) =>
      fetch(dashboard + path, { headers: { range, cookie, ...extraHeaders } });
    const paths: string[] = [];
    network = createServer(async (req, res) => {
      if (req.url === '/') {
        res.setHeader('content-type', 'text/html');
        res.end(renderToStaticMarkup(React.createElement(FeishuAudioPlayer, { sessionId: 'voice', messageId: 'om_voice', fileKey: 'file_voice' })));
        return;
      }
      if (!req.url?.startsWith(mediaPath)) { res.writeHead(404); res.end(); return; }
      const asked = req.headers.range ?? '';
      paths.push(asked);
      const response = await fetch(dashboard + req.url, { headers: { cookie, range: asked } });
      const body = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      if (asked && !/^bytes=0-/.test(asked)) { res.end(body); return; }
      res.write(body.subarray(0, 240000)); // 15 seconds of the 120-second clip.
      const timer = setTimeout(() => res.end(body.subarray(240000)), 30000);
      res.once('close', () => clearTimeout(timer));
    });
    const networkOrigin = await listen(network);
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.goto(networkOrigin, { waitUntil: 'domcontentloaded' });
    await page.locator('audio').evaluate(audio => { audio.preload = 'auto'; audio.load(); });
    await page.waitForFunction(() => document.querySelector('audio')!.readyState >= 1);
    const media = page.locator('audio');
    expect(await media.evaluate(audio => audio.buffered.end(0))).toBeLessThan(100);
    await media.evaluate(audio => { audio.currentTime = 100; });
    await expect.poll(() => media.evaluate(audio => !audio.seeking && audio.currentTime >= 99), { timeout: 3000 }).toBe(true);
    expect(paths.some(path => /^bytes=[1-9]\d*-/.test(path))).toBe(true);
    const suffix = await get('bytes=-2');
    expect([suffix.status, suffix.headers.get('content-range'), (await suffix.arrayBuffer()).byteLength])
      .toEqual([206, 'bytes ' + (file.length - 2) + '-' + (file.length - 1) + '/' + file.length, 2]);
    expect(suffix.headers.get('content-length')).toBe('2');
    const unsatisfiable = await get('bytes=99999999-');
    expect([unsatisfiable.status, unsatisfiable.headers.get('content-range'), await unsatisfiable.text()])
      .toEqual([416, 'bytes */' + file.length, '']);
    const video = await get('bytes=2-5', mediaPath.replace('om_voice', 'om_video'));
    expect([video.status, video.headers.get('content-length'), await video.text()]).toEqual([206, '4', 'deo ']);
    for (const response of [
      await get('bytes=3-6', mediaPath, { 'if-range': '"other-version"' }),
      await get('bytes=0-1,3-5'),
      await get('bytes=3-6', mediaPath + '?download=1'),
    ]) {
      expect([response.status, response.headers.get('content-range'), (await response.arrayBuffer()).byteLength])
        .toEqual([200, null, file.length]);
    }
    const image = await get('bytes=3-6', mediaPath.replace('om_voice', 'om_picture'));
    expect([image.status, image.headers.get('accept-ranges'), await image.text()]).toEqual([200, null, 'picture']);
    const denied = await get('bytes=99999999-', mediaPath.replace('om_voice', 'om_denied'));
    expect([denied.status, denied.headers.get('content-range'), await denied.json()])
      .toEqual([403, null, { error: 'resource_unavailable' }]);
    const absent = await get('bytes=99999999-', mediaPath.replace('/voice/', '/absent/'));
    expect([absent.status, absent.headers.get('content-range')]).toEqual([404, null]);
  } finally {
    await browser?.close();
    for (const server of [network, daemon]) {
      server?.closeAllConnections();
      if (server?.listening) await new Promise<void>(done => server.close(() => done()));
    }
    await killProcessTree(child);
    rmSync(root, { recursive: true, force: true });
  }
}, 45000);
