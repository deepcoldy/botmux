/**
 * `botmux send --mention <bot on this machine>` (D2): the real CLI asks the
 * daemon to register the handoff before the message leaves and binds it to the
 * exact message id afterwards. A send without such a mention, or a daemon that
 * declines, leaves the send exactly as before.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

let dir: string;
let server: Server;
let port: number;
let calls: Array<{ path: string; body: any }>;
let prepareReply: Record<string, unknown>;
const DELIVERY = '11111111-2222-4333-8444-555555555555';

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-mention-handoff-'));
  calls = [];
  prepareReply = { ok: true, delegated: true, deliveryId: DELIVERY, targetAppIds: ['cli_peer'] };
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      let body: any = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* recorded as empty */ }
      calls.push({ path: req.url ?? '', body });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/dispatch-user/mention-prepare') return res.end(JSON.stringify(prepareReply));
      if (req.url === '/api/dispatch-user/mention-bind') return res.end(JSON.stringify({ ok: true, bound: true }));
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'not_in_test' }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

async function send(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const botsPath = join(dir, 'bots.json');
  writeFileSync(botsPath, JSON.stringify([
    { larkAppId: 'cli_test', larkAppSecret: 'test', cliId: 'claude-code', allowedUsers: [], workingDir: dir },
  ]));
  // This machine's bots, and the open_id this app sees the peer bot as.
  writeFileSync(join(dataDir, 'bots-info.json'), JSON.stringify([
    { larkAppId: 'cli_test', botName: 'Self', botOpenId: 'ou_self_own' },
    { larkAppId: 'cli_peer', botName: 'Peer', botOpenId: 'ou_peer_own' },
  ]));
  writeFileSync(join(dataDir, 'bot-openids-cli_test.json'), JSON.stringify({ Peer: 'ou_69e9ce5ba90525d3f70e5b318403bd18' }));
  seedPersistedSessionRows(dataDir, 'cli_test', {
    'test-handoff': {
      sessionId: 'test-handoff', larkAppId: 'cli_test', chatId: 'oc_test',
      scope: 'chat', status: 'active', cliId: 'claude-code', workingDir: dir,
      ownerOpenId: 'ou_owner', createdAt: new Date(0).toISOString(),
    },
  });
  const child = spawnTsScript(fileURLToPath(new URL('./fixtures/send-mention-handoff-capture.ts', import.meta.url)), args, {
    env: {
      PATH: process.env.PATH, HOME: dir, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: botsPath,
      BOTMUX_LARK_APP_ID: 'cli_test', BOTMUX_SESSION_ID: 'test-handoff', BOTMUX_CHAT_ID: 'oc_test',
      BOTMUX_SESSION_SCOPE: 'chat', BOTMUX_DAEMON_IPC_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout!.on('data', chunk => { out += chunk; });
  child.stderr!.on('data', chunk => { err += chunk; });
  const code = await new Promise<number | null>(resolve => child.on('close', resolve));
  return { code, out, err };
}
const handoffCalls = () => calls.filter(call => call.path.startsWith('/api/dispatch-user/'));

describe('botmux send --mention handoff', () => {
  it('registers the handoff before the message leaves and binds it to the sent message id', async () => {
    const result = await send(['send', '--mention', 'ou_69e9ce5ba90525d3f70e5b318403bd18:Peer', '请接手这一步']);
    expect(result.code, result.err + result.out).toBe(0);
    const [prepare, bind] = handoffCalls();
    expect(prepare).toMatchObject({
      path: '/api/dispatch-user/mention-prepare',
      body: { sessionId: 'test-handoff', chatId: 'oc_test', targetAppIds: ['cli_peer'] },
    });
    expect(bind).toMatchObject({
      path: '/api/dispatch-user/mention-bind',
      body: { sessionId: 'test-handoff', deliveryId: DELIVERY, messageId: 'om_handoff_sent' },
    });
    // The process names target bots only; who the human is stays the daemon's call.
    expect(Object.keys(prepare.body).filter(key => /open|union|caller|user/i.test(key))).toEqual([]);
    expect(result.out).toContain('CAPTURE_MESSAGE=');
  });

  it('puts an explicit bot dispatch in the body instead of the signed reply footer', async () => {
    const peer = 'ou_69e9ce5ba90525d3f70e5b318403bd18';
    const result = await send(['send', '--mention', `${peer}:Peer`, '请接手这一步']);
    expect(result.code, result.err + result.out).toBe(0);
    const raw = result.out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
    expect(raw).toBeDefined();
    const card = JSON.parse(JSON.parse(raw!).content);
    const elements = card.body.elements as Array<any>;
    expect(elements[0]?.content).toContain(`<at id=${peer}></at>`);
    const footer = elements.find(element => element.element_id === 'botmux_reply_footer');
    expect(footer?.content ?? '').not.toContain(peer);
  });

  it('moves a known bot --mention into a custom schema-2 card body and leaves the footer without it', async () => {
    const peer = 'ou_69e9ce5ba90525d3f70e5b318403bd18';
    const customCard = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: '自定义卡片正文' }] },
    });
    const result = await send(['send', '--mention', `${peer}:Peer`, '--card-json', customCard]);
    expect(result.code, result.err + result.out).toBe(0);
    const raw = result.out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
    expect(raw).toBeDefined();
    const envelope = JSON.parse(raw!);
    const card = JSON.parse(envelope.content);
    const elements = card.body.elements as Array<any>;
    // The executable bot mention is prepended as its own body element; the
    // caller's original card elements are preserved after it.
    expect(elements[0]).toMatchObject({ tag: 'markdown', content: `<at id=${peer}></at>` });
    expect(elements.some(element => element.content === '自定义卡片正文')).toBe(true);
    const footer = elements.find(element => element.element_id === 'botmux_reply_footer');
    expect(footer?.content ?? '').not.toContain(peer);
  });

  it('renders a repeated identical --mention only once in the body (review R1 nit)', async () => {
    const peer = 'ou_69e9ce5ba90525d3f70e5b318403bd18';
    const atCount = (out: string): number => {
      const raw = out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
      expect(raw).toBeDefined();
      const card = JSON.parse(JSON.parse(raw!).content);
      return String(JSON.stringify(card)).match(new RegExp(`<at id=${peer}></at>`, 'g'))?.length ?? 0;
    };
    // Default layout card path.
    const defaultResult = await send(['send', '--mention', `${peer}:Peer`, '--mention', `${peer}:Peer`, '请接手']);
    expect(defaultResult.code, defaultResult.err + defaultResult.out).toBe(0);
    expect(atCount(defaultResult.out)).toBe(1);
    // Custom schema-2 card path.
    const customCard = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: '自定义卡片正文' }] },
    });
    const customResult = await send(['send', '--mention', `${peer}:Peer`, '--mention', `${peer}:Peer`, '--card-json', customCard]);
    expect(customResult.code, customResult.err + customResult.out).toBe(0);
    expect(atCount(customResult.out)).toBe(1);
  });

  it('moves an explicit --mention of a cross-ref-unknown bot to the body using live chat bot members (review R2 #1)', async () => {
    // This id is NOT in the seeded bot-openids cross-ref; the capture fixture's
    // /members/bots response lists it as a bot in the target chat.
    const peer = 'ou_a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const elementsOf = (out: string): Array<any> => {
      const raw = out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
      expect(raw).toBeDefined();
      const card = JSON.parse(JSON.parse(raw!).content);
      return card.body.elements as Array<any>;
    };
    const footerHas = (elements: Array<any>, id: string): boolean =>
      Boolean(elements.find(element => element.element_id === 'botmux_reply_footer')?.content?.includes(id));

    const defaultResult = await send(['send', '--mention', `${peer}:R2Peer`, '请接手这一步']);
    expect(defaultResult.code, defaultResult.err + defaultResult.out).toBe(0);
    const defaultElements = elementsOf(defaultResult.out);
    expect(defaultElements[0]?.content).toContain(`<at id=${peer}></at>`);
    expect(footerHas(defaultElements, peer)).toBe(false);

    const customCard = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: '自定义卡片正文' }] },
    });
    const customResult = await send(['send', '--mention', `${peer}:R2Peer`, '--card-json', customCard]);
    expect(customResult.code, customResult.err + customResult.out).toBe(0);
    const customElements = elementsOf(customResult.out);
    expect(customElements[0]).toMatchObject({ tag: 'markdown', content: `<at id=${peer}></at>` });
    expect(customElements.some(element => element.content === '自定义卡片正文')).toBe(true);
    expect(footerHas(customElements, peer)).toBe(false);
  });

  it('a bot woken by an @ written in the text is a handoff target too', async () => {
    const result = await send(['send', '--mention', 'ou_323704099e07e1f3291c92166ee5a9a8:Someone', '请 @Peer 接手这一步']);
    expect(result.code, result.err + result.out).toBe(0);
    expect(result.out).toContain('ou_69e9ce5ba90525d3f70e5b318403bd18');
    expect(handoffCalls()[0]).toMatchObject({
      path: '/api/dispatch-user/mention-prepare', body: { targetAppIds: ['cli_peer'] },
    });
  });

  it('asks nothing for a mention of a person', async () => {
    const result = await send(['send', '--mention', 'ou_323704099e07e1f3291c92166ee5a9a8:Someone', '看一下']);
    expect(result.code, result.err + result.out).toBe(0);
    expect(handoffCalls()).toEqual([]);
  });

  it('sends unchanged and binds nothing when the daemon declines', async () => {
    prepareReply = { ok: true, delegated: false, reason: 'delegate_on_mention_off' };
    const result = await send(['send', '--mention', 'ou_69e9ce5ba90525d3f70e5b318403bd18:Peer', '请接手这一步']);
    expect(result.code, result.err + result.out).toBe(0);
    expect(handoffCalls().map(call => call.path)).toEqual(['/api/dispatch-user/mention-prepare']);
    expect(result.out).toContain('CAPTURE_MESSAGE=');
  });
});
