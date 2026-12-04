// Real Dashboard process and HTTP routing for the browser board snapshot (`GET /api/sessions?view=board`):
// it tells the host admin whether DingTalk connections exist, and says nothing when there are none.
// The daemon reply is an isolated fixture; HOME is a temp dir, so no real DingTalk config is read.
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { ChildProcess } from 'node:child_process';
import { spawnTsScript } from './helpers/ts-runner.js';
import { loadOrCreatePersistedToken } from '../src/dashboard/auth.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
import { dingtalkConfigId, dingtalkConfigPath } from '../src/im/dingtalk/config/discovery.js';
import { testDingtalkConfig } from './helpers/dingtalk.js';
import { dirname } from 'node:path';
import { request as httpRequest } from 'node:http';

async function request(url: string, headers: Record<string, string> = {}) {
  const response = await loopbackFetch(url, { headers, signal: AbortSignal.timeout(2_000) });
  const text = await response.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, text };
}

async function stopChild(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
  timer.unref();
  try { await closed; } finally { clearTimeout(timer); }
}

describe('Dashboard board snapshot and DingTalk connections', () => {
  let root = '';
  let child: ChildProcess | undefined;
  let daemon: Server | undefined;

  afterEach(async () => {
    await stopChild(child); child = undefined;
    if (daemon) {
      daemon.closeAllConnections();
      if (daemon.listening) await new Promise<void>(done => daemon!.close(() => done()));
    }
    daemon = undefined;
    if (root) rmSync(root, { recursive: true, force: true });
    root = '';
  });

  it('omits every DingTalk field without connections and reports the count to the host admin once one exists', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-board-dingtalk-count-')));
    const isolatedHome = join(root, 'home');
    const botmuxDir = join(isolatedHome, '.botmux');
    const dataDir = join(botmuxDir, 'data');
    const registryDir = join(dataDir, 'dashboard-daemons');
    const botsPath = join(botmuxDir, 'bots.json');
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(join(botmuxDir, '.dashboard-secret'), 'isolated-board-dingtalk-count-secret', { mode: 0o600 });
    writeFileSync(join(botmuxDir, '.data-dir'), `${dataDir}\n`, { mode: 0o600 });
    writeFileSync(join(botmuxDir, '.env'), '', { mode: 0o600 });
    writeFileSync(botsPath, JSON.stringify([{ larkAppId: 'cli-board-count', larkAppSecret: 'fixture-only', botName: 'Board bot', cliId: 'codex' }]));
    const token = loadOrCreatePersistedToken(join(botmuxDir, '.dashboard-token'));

    daemon = createServer((req, res) => {
      const route = req.url ?? '/';
      if (req.method === 'GET' && route === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': fixture stream\n\n');
        return;
      }
      if (req.method === 'GET' && route === '/api/sessions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ sessions: [{ sessionId: 'live-1', status: 'active', title: 'Live', larkAppId: 'cli-board-count', cliId: 'codex', lastMessageAt: 1 }] }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"ok":false,"error":"unexpected_route"}');
    });
    daemon.listen(0, '127.0.0.1'); await once(daemon, 'listening');
    const port = (daemon.address() as import('node:net').AddressInfo).port;
    writeFileSync(join(registryDir, 'cli-board-count.json'), JSON.stringify({ larkAppId: 'cli-board-count',
      botName: 'Board bot', botIndex: 0, ipcPort: port, pid: process.pid, startedAt: Date.now(), lastHeartbeat: Date.now() }));

    const indexFile=join(root,'index.html');
    writeFileSync(indexFile,'<!doctype html><html><head></head><body>Dashboard integration fixture</body></html>');
    child = spawnTsScript(resolve('test/helpers/dashboard-with-fixture-index.ts'), [], {
      cwd: resolve('.'),
      env: { ...process.env, HOME: isolatedHome, USERPROFILE: isolatedHome, SESSION_DATA_DIR: dataDir,
        BOTS_CONFIG: botsPath, BOTMUX_DASHBOARD_PORT: '7891', BOTMUX_DASHBOARD_HOST: '127.0.0.1',
        BOTMUX_DASHBOARD_PUBLIC_READONLY: 'true', BOTMUX_DINGTALK_ROOT: join(botmuxDir, 'dingtalk'),
        BOTMUX_ONBOARDING_TEST_INDEX:indexFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout?.on('data', chunk => { logs += String(chunk); });
    child.stderr?.on('data', chunk => { logs += String(chunk); });
    const admin = { cookie: `botmux_dashboard_token=${token}` };
    let origin = '';
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) throw Error(`Dashboard exited early\n${logs}`);
      try {
        const dashboardPort = Number(readFileSync(join(botmuxDir, '.dashboard-port'), 'utf8').trim());
        const candidate = `http://127.0.0.1:${dashboardPort}`;
        const snapshot = await request(`${candidate}/api/sessions?view=board`, admin);
        if (snapshot.status === 200 && snapshot.body.sessions?.length === 1) { origin = candidate; break; }
      } catch { /* Wait for the real process and the daemon snapshot. */ }
      await new Promise(done => setTimeout(done, 50));
    }
    expect(origin, logs).not.toBe('');
    const board = (headers: Record<string, string> = admin) => request(`${origin}/api/sessions?view=board`, headers);

    // 没有钉钉连接：响应里没有任何钉钉字段（与企微接入前的响应体同形）。
    const feishuOnly = await board();
    expect(feishuOnly.status).toBe(200);
    expect(feishuOnly.body).not.toHaveProperty('dingtalkConnectionCount');
    expect(feishuOnly.body).not.toHaveProperty('dingtalkSessionIds');

    const dingtalkDir=join(botmuxDir,'dingtalk');
    const configFile=dingtalkConfigPath('client-test',dingtalkDir);
    mkdirSync(dirname(configFile),{recursive:true,mode:0o700});
    expect((await board()).body).not.toHaveProperty('dingtalkConnectionCount'); // cancelled pairing has no config
    writeFileSync(configFile,JSON.stringify({...testDingtalkConfig(),displayName:'Integration bot',managedCore:{
      botId:'local_dingtalk_fixture',cli:'codex',backend:'pty',workingDirectory:root,
      stateDir:join(dirname(configFile),'core-data'),port:19130,
    }}),{mode:0o600});
    expect((await board()).body.dingtalkConnectionCount).toBe(1);
    const visitor=await board({});
    expect(visitor.status).toBe(200);expect(visitor.body).not.toHaveProperty('dingtalkConnectionCount');
    const id=dingtalkConfigId(configFile),api=`${origin}/api/dingtalk/connections/${id}`;
    const call=async(url:string,init:RequestInit={})=>{
      const response=await loopbackFetch(url,{...init,signal:AbortSignal.timeout(3_000)});
      return {status:response.status,cache:response.headers.get('cache-control'),body:await response.json() as any};
    };
    const unauthorized=await call(api+'/config');
    expect(unauthorized).toMatchObject({status:403,cache:'no-store',body:{error:'dingtalk_host_admin_required'}});
    expect(await call(api+'/start',{method:'POST',headers:admin})).toMatchObject({status:403,cache:'no-store'});
    const html=await (await loopbackFetch(origin+'/',{headers:admin,signal:AbortSignal.timeout(3_000)})).text();
    const csrf=html.match(/name="botmux-csrf" content="([^"]+)"/)?.[1];
    expect(csrf).toBeTruthy();
    const headers={...admin,origin,'content-type':'application/json','x-botmux-csrf':csrf!};
    const view=await call(api+'/config',{headers:admin});
    expect(view).toMatchObject({status:200,cache:'no-store'});
    expect(await call(api+'/config',{method:'PATCH',headers,body:JSON.stringify({revision:view.body.revision,displayName:'Updated'})}))
      .toMatchObject({status:200,cache:'no-store',body:{displayName:'Updated',restartFieldsChanged:false}});
    expect(await call(api+'/config',{method:'PATCH',headers,body:'{broken'}))
      .toMatchObject({status:400,cache:'no-store',body:{error:'dingtalk_invalid_json'}});
    expect(await call(api+'/config',{method:'PATCH',headers,body:JSON.stringify({padding:'x'.repeat(64*1024)})}))
      .toMatchObject({status:413,cache:'no-store',body:{error:'dingtalk_body_too_large'}});
    // No Content-Length: the streaming size guard must also return a bounded
    // JSON 413, rather than destroy the socket before its response is delivered.
    const chunked=await new Promise<{status:number|undefined;cache:string|undefined}>( (done,fail)=>{
      const req=httpRequest(api+'/config',{method:'PATCH',headers:{...headers,'transfer-encoding':'chunked'}},res=>{
        res.resume();res.on('end',()=>done({status:res.statusCode,cache:res.headers['cache-control']}));
      });
      req.setTimeout(3_000,()=>req.destroy(new Error('chunked body response timeout')));
      req.on('error',fail);req.write('x'.repeat(64*1024));req.end('extra');
    });
    expect(chunked).toMatchObject({status:413,cache:'no-store'});
    writeFileSync(join(dingtalkDir,'fleet-desired.json'),'{broken',{mode:0o600});
    expect(await call(api+'/logs',{headers:admin})).toMatchObject({status:200,cache:'no-store'});
    chmodSync(dingtalkDir,0o755);
    expect((await board()).status).toBe(200);
    expect((await board()).body.dingtalkConnectionCount).toBe(1); // diagnostic sentinel, never a board 500
    expect(await call(origin+'/api/dingtalk/connections',{headers:admin}))
      .toMatchObject({status:409,cache:'no-store',body:{error:'dingtalk_registry_unavailable'}});
  }, 60_000);
});
