/**
 * E2E and integration tests for Issue #4835:
 *   1. Deduplicate `<at>` when `mentionedOpenId === answererOpenId`
 *   2. Reach `quick` one-click mode from `botmux ask buttons` CLI and `--questions-file`
 *   3. Include allowed responder in unauthorized-click rejection toast (and remove `"ask"` jargon)
 *   4. Support click-only asks (`allowTextReply: false` / `--no-text-reply`)
 */
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ASK_ANSWERER_LABEL_MAX_CHARS,
  AskArgsError,
  parseAskAnswererLabel,
  parseAskQuestionsFile,
  sanitizeAskAnswererLabel,
} from '../src/core/ask-args.js';
import { parseAskBody } from '../src/core/ask-api.js';
import {
  _getPending,
  _resetForTest as resetBroker,
  findPendingAskByAnchor,
  listPendingAsksByAnchor,
  registerAsk,
  registerHostAsk,
  restorePersistedAsks,
  setAskPersistStore,
  setCanTalkChecker,
  setCardDispatcher,
  submitCustomReply,
} from '../src/core/ask-broker.js';
import { createAskPersistStore } from '../src/core/ask-persist-store.js';
import { AskDispatchError } from '../src/core/ask-types.js';
import type { AskQuestion, AskResult, PendingAsk } from '../src/core/ask-types.js';
import { setBotLookup, setDefaultLocale, t } from '../src/i18n/index.js';
import {
  ASK_SELECT_ACTION,
  ASK_SUBMIT_ACTION,
  ASK_TOGGLE_ACTION,
  CLICK_ONLY_CARD_NOT_INTERACTIVE,
  askCardBodyHasControls,
  buildAskCard,
  createLarkAskCardDispatcher,
  handleAskCardAction,
} from '../src/im/lark/ask-card.js';
import {
  askPresentation,
  askReplyHint,
  deadlineLine,
} from '../src/im/lark/ask-card-look.js';
import {
  askAcceptsTextReply,
  askCustomReplyCandidate,
} from '../src/im/lark/event-dispatcher.js';
import { learnFromMentions } from '../src/im/lark/identity-cache.js';
import { readRequestBodyJson } from './helpers/read-request-body.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const CLI_PATH = join(__dirname, '..', 'src', 'cli.ts');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePending(overrides: Partial<PendingAsk> = {}): PendingAsk {
  return {
    askId: 'ask-4835',
    nonce: 'nonce-4835',
    larkAppId: 'cli_4835',
    chatId: 'oc_4835',
    rootMessageId: 'om_root_4835',
    sessionId: 'sess-4835',
    originKind: 'explicit',
    questions: [{
      prompt: '确认执行发布吗？',
      multiSelect: false,
      allowCustom: false,
      options: [
        { key: 'go', label: '继续' },
        { key: 'stop', label: '取消' },
      ],
    }],
    createdAt: Date.UTC(2026, 3, 10, 10, 0, 0),
    deadlineAt: Date.UTC(2026, 3, 10, 10, 5, 0),
    settled: false,
    ...overrides,
  };
}

function allNodes(node: unknown): Array<Record<string, any>> {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(allNodes);
  return [node as Record<string, any>, ...Object.values(node).flatMap(allNodes)];
}

function runAskCli(
  dataDir: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawnTsScript(CLI_PATH, args, {
      env: {
        ...process.env,
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: 'sess_4835',
        BOTMUX_CHAT_ID: 'oc_4835',
        BOTMUX_LARK_APP_ID: 'cli_4835',
        BOTMUX_ROOT_MESSAGE_ID: 'om_root_4835',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function isAskRoute(req: IncomingMessage): boolean {
  return req.method === 'POST'
    && (req.url === '/api/asks' || req.url === '/api/asks/form-v1' || req.url === '/api/asks/no-deadline-v1');
}

beforeEach(() => {
  resetBroker();
  setDefaultLocale('zh');
  setBotLookup((appId) => {
    if (appId === 'cli_4835_en') return { config: { lang: 'en' } };
    if (appId === 'cli_4835_zh') return { config: { lang: 'zh' } };
    return undefined;
  });
});

afterEach(() => {
  resetBroker();
  setDefaultLocale('zh');
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. Deduplicate `<at>` when mentionedOpenId === answererOpenId
// ---------------------------------------------------------------------------
describe('Part 1: deduplicate <at> when mentionedOpenId === answererOpenId', () => {
  it.each([
    ['quick', { questions: [{ prompt: 'Deploy?', multiSelect: false, allowCustom: false, options: [{ key: 'y', label: 'Yes' }, { key: 'n', label: 'No' }] }] }],
    ['form', { questions: [{ prompt: 'Deploy?', multiSelect: false, options: [{ key: 'y', label: 'Yes' }, { key: 'n', label: 'No' }] }] }],
    ['input_form', { questions: [{ prompt: 'Reason', multiSelect: false, options: [], input: { type: 'text' as const } }] }],
    ['text_reply', { originKind: 'hook', questions: [{ prompt: 'Explain', multiSelect: false, allowCustom: false, inputMode: 'text' as const, options: [] }] }],
  ])('%s card: renders <at> once at top and non-notifying <person> in footer when mentionedOpenId === answererOpenId', (_label, over) => {
    const ask = makePending({
      ...over,
      mentionedOpenId: 'ou_alice_4835',
      answererOpenId: 'ou_alice_4835',
    });
    const json = buildAskCard(ask);
    const atMatches = json.match(/<at id=ou_alice_4835><\/at>/g) ?? [];
    expect(atMatches).toHaveLength(1);
    expect(json).toContain("<person id='ou_alice_4835' show_name=true show_avatar=false style='normal'></person>");
    // Top mention appears before the prompt; <person> appears in the footer at the end.
    const parsed = JSON.parse(json);
    const footer = parsed.body.elements.at(-1);
    expect(footer.tag).toBe('markdown');
    expect(footer.content).toContain("<person id='ou_alice_4835' show_name=true show_avatar=false style='normal'></person>");
    expect(footer.content).not.toContain('<at id=ou_alice_4835>');
  });

  it('keeps <at> in footer when mentionedOpenId is unset or mentions a different user', () => {
    const onlyAnswerer = makePending({ answererOpenId: 'ou_alice_4835' });
    expect(deadlineLine(onlyAnswerer, 'zh')).toContain('<at id=ou_alice_4835></at>');
    expect(deadlineLine(onlyAnswerer, 'en')).toContain('<at id=ou_alice_4835></at>');
    expect(deadlineLine(onlyAnswerer, 'zh')).not.toContain('<person');

    const distinctMention = makePending({
      mentionedOpenId: 'ou_bob_4835',
      answererOpenId: 'ou_alice_4835',
    });
    const json = buildAskCard(distinctMention);
    const parsed = JSON.parse(json);
    const topMention = parsed.body.elements[0];
    const footer = parsed.body.elements.at(-1);
    expect(json.match(/<at id=ou_bob_4835><\/at>/g)).toHaveLength(1);
    expect(topMention.content).toBe('<at id=ou_bob_4835></at>');
    for (const view of [footer.content, footer.i18n_content.zh_cn, footer.i18n_content.en_us]) {
      expect(view.match(/<at id=ou_alice_4835><\/at>/g)).toHaveLength(1);
    }
    expect(json).not.toContain("<person id='ou_alice_4835'");
  });

  it('settled timedOut/invalidated card with mentionedOpenId === answererOpenId emits zero <at> and keeps <person>', () => {
    const ask = makePending({
      mentionedOpenId: 'ou_alice_4835',
      answererOpenId: 'ou_alice_4835',
    });
    const timedOut: AskResult = { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true };
    const json = buildAskCard(ask, timedOut);
    expect(json).not.toContain('<at id=ou_alice_4835');
    expect(json).toContain("<person id='ou_alice_4835' show_name=true show_avatar=false style='normal'></person>");
  });
});

// ---------------------------------------------------------------------------
// 2. Make `quick` one-click mode reachable from CLI and `--questions-file`
// ---------------------------------------------------------------------------
describe('Part 2: quick one-click mode from CLI and --questions-file', () => {
  it('parseAskQuestionsFile does not coerce omitted defaultSelectedKeys to [], making quick reachable', () => {
    const raw = JSON.stringify([{
      prompt: 'Choose action',
      multiSelect: false,
      allowCustom: false,
      options: [{ key: 'a', label: 'Alpha' }, { key: 'b', label: 'Beta' }],
    }]);
    const parsed = parseAskQuestionsFile(raw);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.defaultSelectedKeys).toBeUndefined();
    expect(parsed[0]!.allowCustom).toBe(false);
    expect(askPresentation({ originKind: 'explicit', questions: parsed })).toBe('quick');

    // Explicit `defaultSelectedKeys: []` still keeps `form` presentation.
    const withEmptyDefaults = parseAskQuestionsFile(JSON.stringify([{
      prompt: 'Choose action',
      multiSelect: false,
      allowCustom: false,
      defaultSelectedKeys: [],
      options: [{ key: 'a', label: 'Alpha' }, { key: 'b', label: 'Beta' }],
    }]));
    expect(withEmptyDefaults[0]!.defaultSelectedKeys).toEqual([]);
    expect(askPresentation({ originKind: 'explicit', questions: withEmptyDefaults })).toBe('form');
  });

  it('E2E: botmux ask buttons --no-custom --answerer reaches quick mode, enforces answerer lock + nonce, and resolves via ask_select', async () => {
    const dataDir = makeTempDir('botmux-4835-quick-');
    let capturedAsk: PendingAsk | undefined;
    let capturedRawBody: Record<string, unknown> | undefined;
    let serverError: unknown;

    setCanTalkChecker((_app, _chat, openId) => openId === 'ou_alice_4835' || openId === 'ou_bob_4835');
    setCardDispatcher({
      async send(ask) {
        capturedAsk = ask;
        return { messageId: 'om_card_quick' };
      },
    });

    const server = createServer(async (req, res) => {
      try {
        if (!isAskRoute(req)) { req.resume(); res.writeHead(404).end(); return; }
        const raw = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
        if (!raw) { res.writeHead(400).end(); return; }
        if (raw.acknowledge === true) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ kind: 'answered', answers: [['a']], by: 'ou_alice_4835', comment: null, timedOut: false }));
          return;
        }
        capturedRawBody = raw;
        const parsed = parseAskBody(raw);
        if ('error' in parsed) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: parsed.error }));
          return;
        }
        const askPromise = registerAsk({
          larkAppId: parsed.larkAppId,
          chatId: parsed.chatId,
          rootMessageId: parsed.rootMessageId,
          sessionId: parsed.sessionId,
          questions: parsed.questions,
          timeoutMs: parsed.timeoutMs,
          originKind: parsed.originKind,
          answererOpenId: parsed.answererOpenId,
          answererLabel: parsed.answererLabel,
          allowTextReply: parsed.allowTextReply,
          mentionedOpenId: parsed.mentionedOpenId,
        });

        // Wait until the broker dispatches the card, then inspect card + exercise callbacks.
        await vi.waitFor(() => expect(capturedAsk).toBeDefined());
        const ask = capturedAsk!;
        expect(askPresentation(ask)).toBe('quick');
        const card = JSON.parse(buildAskCard(ask));
        const quickRows = allNodes(card).filter(n => n.tag === 'interactive_container');
        expect(quickRows).toHaveLength(2);
        expect(allNodes(card).filter(n => n.tag === 'form')).toHaveLength(0);
        expect(allNodes(card).filter(n => n.tag === 'button')).toHaveLength(0);

        const firstCallback = quickRows[0]!.behaviors[0].value;
        expect(firstCallback).toEqual({
          action: ASK_SELECT_ACTION,
          ask_id: ask.askId,
          nonce: ask.nonce,
          key: 'a',
        });

        // 1) Wrong nonce → rejected with stale toast (no "ask" jargon)
        const staleRes: any = await handleAskCardAction({
          operator: { open_id: 'ou_alice_4835' },
          action: { value: { ...firstCallback, nonce: 'wrong-nonce' } },
        });
        expect(staleRes.toast.type).toBe('warning');
        expect(staleRes.toast.content).not.toMatch(/\bask\b/i);
        expect(_getPending(ask.askId)?.settled).toBe(false);

        // 2) Wrong responder → rejected with responder-specific toast
        const requestGrant = vi.fn(() => 'sent' as const);
        const unauthRes: any = await handleAskCardAction({
          operator: { open_id: 'ou_bob_4835' },
          action: { value: firstCallback },
        }, { requestGrant });
        expect(requestGrant).not.toHaveBeenCalled();
        expect(unauthRes.toast).toEqual({ type: 'warning', content: '仅 Alice 可提交此确认' });
        expect(_getPending(ask.askId)?.settled).toBe(false);

        // 3) Authorized responder with valid nonce → accepted and returns settled card
        const okRes: any = await handleAskCardAction({
          operator: { open_id: 'ou_alice_4835' },
          action: { value: firstCallback },
        });
        expect(okRes.toast).toBeUndefined();
        expect(okRes.header.template).toBe('green');

        const result = await askPromise;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        serverError = err;
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'test_assertion_failed' }));
      }
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const registry = join(dataDir, 'dashboard-daemons');
      mkdirSync(registry, { recursive: true });
      writeFileSync(
        join(registry, 'cli_4835.json'),
        JSON.stringify({ larkAppId: 'cli_4835', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now() }),
      );

      const cli = await runAskCli(dataDir, [
        'ask', 'buttons',
        '--options', 'a=Alpha,b=Beta',
        '--no-custom',
        '--answerer', 'ou_alice_4835',
        '--answerer-label', 'Alice',
        '--mention', 'ou_alice_4835',
        'Pick one',
      ]);

      if (serverError) throw serverError;
      expect(cli.status).toBe(0);
      expect(cli.stdout).toBe('a\n');
      expect(capturedRawBody?.questions).toEqual([{
        prompt: 'Pick one',
        options: [{ key: 'a', label: 'Alpha' }, { key: 'b', label: 'Beta' }],
        multiSelect: false,
        allowCustom: false,
      }]);
      expect((capturedRawBody?.questions as any[])[0]).not.toHaveProperty('defaultSelectedKeys');
      expect(capturedRawBody?.answererLabel).toBe('Alice');
      expect(capturedRawBody?.mentionedOpenId).toBe('ou_alice_4835');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 20_000);

  it('--quick alias reaches quick mode; invalid flag combinations fail fast with exit 2', async () => {
    const dataDir = makeTempDir('botmux-4835-quick-alias-');
    let capturedBody: Record<string, unknown> | undefined;

    const server = createServer(async (req, res) => {
      if (!isAskRoute(req)) { req.resume(); res.writeHead(404).end(); return; }
      const raw = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (raw && !raw.acknowledge) capturedBody = raw;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'answered', answers: [['b']], by: 'ou_u', comment: null, timedOut: false }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

    try {
      const registry = join(dataDir, 'dashboard-daemons');
      mkdirSync(registry, { recursive: true });
      writeFileSync(
        join(registry, 'cli_4835.json'),
        JSON.stringify({ larkAppId: 'cli_4835', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now() }),
      );

      const quickCli = await runAskCli(dataDir, [
        'ask', 'buttons', '--quick', '--options', 'a=A,b=B', 'Go?',
      ]);
      expect(quickCli.status).toBe(0);
      expect(quickCli.stdout).toBe('b\n');
      const parsed = parseAskBody(capturedBody);
      expect('error' in parsed).toBe(false);
      if (!('error' in parsed)) {
        expect(askPresentation({ originKind: 'explicit', questions: parsed.questions })).toBe('quick');
      }

      // --quick with --multi is rejected with exit 2
      const badCombo = await runAskCli(dataDir, [
        'ask', 'buttons', '--quick', '--multi', '--options', 'a,b', 'Go?',
      ]);
      expect(badCombo.status).toBe(2);
      expect(badCombo.stderr).toContain('--quick');

      // --answerer-label without --answerer is rejected with exit 2
      const orphanLabel = await runAskCli(dataDir, [
        'ask', 'buttons', '--answerer-label', 'Alice', '--options', 'a,b', 'Go?',
      ]);
      expect(orphanLabel.status).toBe(2);
      expect(orphanLabel.stderr).toContain('--answerer-label');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 20_000);
});

// ---------------------------------------------------------------------------
// 3. Allowed responder in unauthorized-click rejection toast + non-jargon copy
// ---------------------------------------------------------------------------
describe('Part 3: unauthorized toast names allowed responder and removes "ask" jargon', () => {
  it('sanitizeAskAnswererLabel / parseAskAnswererLabel strips control chars and bounds length safely', () => {
    expect(sanitizeAskAnswererLabel('  Alice\n\t\x00\x1b\u202eBob  ')).toBe('Alice Bob');
    expect(sanitizeAskAnswererLabel('\x00\r\n\t   ')).toBeUndefined();
    const longEmoji = '👩‍💻'.repeat(40);
    const bounded = sanitizeAskAnswererLabel(longEmoji)!;
    expect([...bounded].length).toBeLessThanOrEqual(ASK_ANSWERER_LABEL_MAX_CHARS);
    // No broken UTF-16 surrogate pairs
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(bounded)).toBe(false);

    expect(parseAskAnswererLabel(undefined)).toBeUndefined();
    expect(parseAskAnswererLabel('Alice\nChen')).toBe('Alice Chen');
    expect(() => parseAskAnswererLabel('\x00\x07  ')).toThrow(AskArgsError);
  });

  it('parseAskBody validates answererLabel preconditions and sanitizes valid values', () => {
    const baseExplicit = {
      sessionId: 's', chatId: 'oc_1', larkAppId: 'cli_1', rootMessageId: 'om_1',
      timeoutMs: 60_000, originKind: 'explicit', requestId: 'req-1',
      questions: [{ prompt: 'ok?', multiSelect: false, options: [{ key: 'y', label: 'Yes' }, { key: 'n', label: 'No' }] }],
    };

    const ok = parseAskBody({ ...baseExplicit, answererOpenId: 'ou_alice', answererLabel: '  Alice\n\x07Chen  ' });
    expect('error' in ok).toBe(false);
    if (!('error' in ok)) expect(ok.answererLabel).toBe('Alice Chen');

    // Missing answererOpenId → rejected
    expect(parseAskBody({ ...baseExplicit, answererLabel: 'Alice' })).toEqual({ error: 'bad_answererLabel' });
    // Non-explicit origin → rejected
    expect(parseAskBody({ ...baseExplicit, originKind: 'hook', answererOpenId: undefined, answererLabel: 'Alice' }))
      .toEqual({ error: 'bad_answererLabel' });
    // Empty/control-only → rejected
    expect(parseAskBody({ ...baseExplicit, answererOpenId: 'ou_alice', answererLabel: '\x00\n  ' }))
      .toEqual({ error: 'bad_answererLabel' });
    // Non-string → rejected
    expect(parseAskBody({ ...baseExplicit, answererOpenId: 'ou_alice', answererLabel: 123 }))
      .toEqual({ error: 'bad_answererLabel' });
  });

  it.each([
    ['cli_4835_zh', 'zh', '仅 Alice Chen 可提交此确认', '仅 缓存名字 可提交此确认', '你没有权限提交此确认'],
    ['cli_4835_en', 'en', 'Only Alice Chen can submit this confirmation', 'Only Cached Name can submit this confirmation', "You're not allowed to submit this confirmation"],
  ] as const)('locale %s: shows answererLabel → cached name → clean fallback without "ask" jargon', async (appId, locale, withLabel, withCached, fallback) => {
    setCanTalkChecker((_a, _c, openId) => openId === 'ou_alice_4835' || openId === 'ou_bob_4835');
    const sent: PendingAsk[] = [];
    setCardDispatcher({ async send(ask) { sent.push(ask); return { messageId: `om_${sent.length}` }; } });

    const q: AskQuestion = {
      prompt: 'Approve?', multiSelect: false, allowCustom: false,
      options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }],
    };

    // Case A: explicit answererLabel
    void registerAsk({
      larkAppId: appId, chatId: 'oc_1', rootMessageId: 'om_r', sessionId: 's1',
      originKind: 'explicit', answererOpenId: 'ou_alice_4835', answererLabel: 'Alice\nChen',
      questions: [q], timeoutMs: 30_000,
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const requestGrant = vi.fn(() => 'sent' as const);
    const resA: any = await handleAskCardAction({
      operator: { open_id: 'ou_bob_4835' },
      action: { value: { action: ASK_SELECT_ACTION, ask_id: sent[0]!.askId, nonce: sent[0]!.nonce, key: 'yes' } },
    }, { requestGrant });
    expect(requestGrant).not.toHaveBeenCalled();
    expect(resA.toast).toEqual({ type: 'warning', content: withLabel });

    // Case B: no answererLabel → resolves cached display name from identity-cache
    const cachedOpenId = `ou_cached_${locale}_4835`;
    learnFromMentions(appId, [{ openId: cachedOpenId, name: locale === 'zh' ? '缓存名字' : 'Cached Name' }]);
    void registerAsk({
      larkAppId: appId, chatId: 'oc_1', rootMessageId: 'om_r', sessionId: 's2',
      originKind: 'explicit', answererOpenId: cachedOpenId,
      questions: [q], timeoutMs: 30_000,
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    const resB: any = await handleAskCardAction({
      operator: { open_id: 'ou_bob_4835' },
      action: { value: { action: ASK_SELECT_ACTION, ask_id: sent[1]!.askId, nonce: sent[1]!.nonce, key: 'yes' } },
    }, { requestGrant });
    expect(requestGrant).not.toHaveBeenCalled();
    expect(resB.toast).toEqual({ type: 'warning', content: withCached });

    // Case C: no answererLabel and unknown identity → clean fallback (no "ask" jargon)
    const unknownOpenId = `ou_unknown_${locale}_4835`;
    void registerAsk({
      larkAppId: appId, chatId: 'oc_1', rootMessageId: 'om_r', sessionId: 's3',
      originKind: 'explicit', answererOpenId: unknownOpenId,
      questions: [q], timeoutMs: 30_000,
    });
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    const resC: any = await handleAskCardAction({
      operator: { open_id: 'ou_bob_4835' },
      action: { value: { action: ASK_SELECT_ACTION, ask_id: sent[2]!.askId, nonce: sent[2]!.nonce, key: 'yes' } },
    }, { requestGrant });
    expect(requestGrant).not.toHaveBeenCalled();
    expect(resC.toast).toEqual({ type: 'warning', content: fallback });
    expect(resC.toast.content).not.toMatch(/\bask\b/i);

    // Case D: general canTalk denial (no answererOpenId) still escalates grant card and falls back cleanly
    void registerAsk({
      larkAppId: appId, chatId: 'oc_1', rootMessageId: 'om_r', sessionId: 's4',
      originKind: 'explicit', questions: [q], timeoutMs: 30_000,
    });
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    const grantUnavailable = vi.fn(() => 'unavailable' as const);
    const resD: any = await handleAskCardAction({
      operator: { open_id: 'ou_stranger_4835' },
      action: { value: { action: ASK_SELECT_ACTION, ask_id: sent[3]!.askId, nonce: sent[3]!.nonce, key: 'yes' } },
    }, { requestGrant: grantUnavailable });
    expect(grantUnavailable).toHaveBeenCalledTimes(1);
    expect(resD.toast).toEqual({ type: 'warning', content: fallback });

    // Verify stale and already_settled toasts also omit internal "ask" jargon
    expect(t('card.ask.toast.unauthorized', undefined, locale)).not.toMatch(/\bask\b/i);
    expect(t('card.ask.toast.already_settled', undefined, locale)).not.toMatch(/\bask\b/i);
    expect(t('card.ask.toast.stale', undefined, locale)).not.toMatch(/\bask\b/i);
  });
});

// ---------------------------------------------------------------------------
// 4. Support click-only asks (allowTextReply: false / --no-text-reply)
// ---------------------------------------------------------------------------
describe('Part 4: click-only asks (allowTextReply: false / --no-text-reply)', () => {
  it('parseAskBody validates allowTextReply and rejects invalid uses', () => {
    const baseExplicit = {
      sessionId: 's', chatId: 'oc_1', larkAppId: 'cli_1', rootMessageId: 'om_1',
      timeoutMs: 60_000, originKind: 'explicit', requestId: 'req-click-only',
      questions: [{ prompt: 'Confirm?', multiSelect: false, allowCustom: false, options: [{ key: 'y', label: 'Yes' }, { key: 'n', label: 'No' }] }],
    };

    expect(parseAskBody({ ...baseExplicit, allowTextReply: false })).toMatchObject({ allowTextReply: false });
    expect(parseAskBody({ ...baseExplicit, allowTextReply: true })).toMatchObject({ allowTextReply: true });
    expect(parseAskBody({ ...baseExplicit, allowTextReply: 'false' })).toEqual({ error: 'bad_allowTextReply' });
    expect(parseAskBody({ ...baseExplicit, originKind: 'hook', allowTextReply: false })).toEqual({ error: 'bad_allowTextReply' });
    expect(parseAskBody({
      ...baseExplicit,
      allowTextReply: false,
      questions: [{ prompt: 'Write text', multiSelect: false, inputMode: 'text', options: [] }],
    })).toEqual({ error: 'bad_allowTextReply' });
  });

  it('askReplyHint returns undefined and buildAskCard omits custom_reply_hint when allowTextReply === false', () => {
    const clickOnly = makePending({ allowTextReply: false });
    expect(askReplyHint(clickOnly, 'zh')).toBeUndefined();
    expect(askReplyHint(clickOnly, 'en')).toBeUndefined();

    const cardZh = buildAskCard(clickOnly);
    expect(cardZh).not.toContain(t('card.ask.custom_reply_hint', undefined, 'zh'));

    const cardEn = buildAskCard({ ...clickOnly, larkAppId: 'cli_4835_en' });
    expect(cardEn).not.toContain(t('card.ask.custom_reply_hint', undefined, 'en'));

    // Default (omitted / true) keeps existing hint intact
    const normal = makePending();
    expect(askReplyHint(normal, 'zh')).toBe(t('card.ask.custom_reply_hint', undefined, 'zh'));
    expect(askReplyHint({ ...normal, allowTextReply: true }, 'en')).toBe(t('card.ask.custom_reply_hint', undefined, 'en'));
    expect(buildAskCard(normal)).toContain(t('card.ask.custom_reply_hint', undefined, 'zh'));
  });

  it('thread-reply interception and broker submitCustomReply refuse free text while button click still settles', async () => {
    // Event-dispatcher predicates
    expect(askCustomReplyCandidate({
      senderOpenId: 'ou_alice_4835',
      chatId: 'oc_4835',
      cmdContent: '继续',
      resourceCount: 0,
      isWorkflowGrillTrigger: false,
      allowTextReply: false,
    })).toBeUndefined();
    expect(askCustomReplyCandidate({
      senderOpenId: 'ou_alice_4835',
      chatId: 'oc_4835',
      cmdContent: '继续',
      resourceCount: 0,
      isWorkflowGrillTrigger: false,
    })).toEqual({ senderOpenId: 'ou_alice_4835', chatId: 'oc_4835', text: '继续' });
    expect(askAcceptsTextReply({ allowTextReply: false })).toBe(false);
    expect(askAcceptsTextReply({ allowTextReply: true })).toBe(true);
    expect(askAcceptsTextReply({})).toBe(true);

    // Broker E2E: anchor lookup skips click-only ask, submitCustomReply refuses it, button click settles it
    setCanTalkChecker(() => true);
    let sentAsk: PendingAsk | undefined;
    setCardDispatcher({ async send(ask) { sentAsk = ask; return { messageId: 'om_click_only' }; } });

    const waiting = registerAsk({
      larkAppId: 'cli_4835',
      chatId: 'oc_4835',
      rootMessageId: 'om_root_4835',
      sessionId: 'sess_4835',
      originKind: 'explicit',
      allowTextReply: false,
      questions: [{
        prompt: 'Confirm?',
        multiSelect: false,
        allowCustom: false,
        options: [{ key: 'go', label: 'Go' }, { key: 'stop', label: 'Stop' }],
      }],
      timeoutMs: 30_000,
    });
    await vi.waitFor(() => expect(sentAsk).toBeDefined());
    const ask = sentAsk!;

    // Thread anchor lookups do NOT return click-only asks for free-text interception
    const anchor = { larkAppId: 'cli_4835', chatId: 'oc_4835', anchor: 'om_root_4835', messageRootId: 'om_root_4835' };
    expect(findPendingAskByAnchor(anchor)).toBeUndefined();
    expect(listPendingAsksByAnchor(anchor)).toEqual([]);

    // Defense in depth: direct submitCustomReply refuses to settle
    expect(submitCustomReply({ askId: ask.askId, by: 'ou_alice_4835', text: 'go' })).toBe('stale');
    expect(_getPending(ask.askId)?.settled).toBe(false);

    // Clicking the button DOES settle the ask
    const clickRes: any = await handleAskCardAction({
      operator: { open_id: 'ou_alice_4835' },
      action: { value: { action: ASK_SELECT_ACTION, ask_id: ask.askId, nonce: ask.nonce, key: 'go' } },
    });
    expect(clickRes.toast).toBeUndefined();
    await expect(waiting).resolves.toMatchObject({
      kind: 'answered',
      answers: [['go']],
      by: 'ou_alice_4835',
      comment: null,
    });
  });

  it('persists allowTextReply and answererLabel across broker restart and rejects identity mutation on replay', async () => {
    const storeDir = makeTempDir('botmux-4835-persist-');
    const wire = () => {
      setCanTalkChecker((_a, _c, openId) => openId === 'ou_alice_4835' || openId === 'ou_bob_4835');
      setAskPersistStore(createAskPersistStore(storeDir));
    };
    let sentAsk: PendingAsk | undefined;
    wire();
    setCardDispatcher({ async send(ask) { sentAsk = ask; return { messageId: 'om_persisted' }; } });

    const baseInput = {
      larkAppId: 'cli_4835_zh',
      chatId: 'oc_4835',
      rootMessageId: 'om_root_4835',
      sessionId: 'sess_4835',
      originKind: 'host_explicit' as const,
      requestId: 'req-persist-4835',
      answererOpenId: 'ou_alice_4835',
      answererLabel: '持久化审批人',
      allowTextReply: false,
      questions: [{
        prompt: 'Confirm deploy?',
        multiSelect: false,
        allowCustom: false,
        options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }],
      }],
      timeoutMs: 60_000,
    };

    void registerHostAsk(baseInput);
    await vi.waitFor(() => expect(sentAsk).toBeDefined());
    const askId = sentAsk!.askId;
    const nonce = sentAsk!.nonce;

    // Simulate daemon restart
    resetBroker();
    wire();
    setCardDispatcher({ async send(ask) { sentAsk = ask; return { messageId: 'om_persisted' }; } });
    expect(restorePersistedAsks(Date.now(), 'cli_4835_zh')).toBe(1);

    const restored = _getPending(askId)!;
    expect(restored.allowTextReply).toBe(false);
    expect(restored.answererLabel).toBe('持久化审批人');
    expect(askReplyHint(restored, 'zh')).toBeUndefined();
    expect(submitCustomReply({ askId, by: 'ou_alice_4835', text: 'yes' })).toBe('stale');

    // Unauthorized click after restart still reports persisted answererLabel
    const unauth: any = await handleAskCardAction({
      operator: { open_id: 'ou_bob_4835' },
      action: { value: { action: ASK_SELECT_ACTION, ask_id: askId, nonce, key: 'yes' } },
    });
    expect(unauth.toast).toEqual({ type: 'warning', content: '仅 持久化审批人 可提交此确认' });

    // Replaying same requestId with flipped allowTextReply is rejected as identity mismatch
    const mismatch = await registerHostAsk({ ...baseInput, allowTextReply: true });
    expect(mismatch.kind).toBe('invalidated');

    // Authorized click still settles the restored ask cleanly
    const reattached = registerHostAsk(baseInput);
    const okRes: any = await handleAskCardAction({
      operator: { open_id: 'ou_alice_4835' },
      action: { value: { action: ASK_SELECT_ACTION, ask_id: askId, nonce, key: 'yes' } },
    });
    expect(okRes.toast).toBeUndefined();
    await expect(reattached).resolves.toMatchObject({ kind: 'answered', answers: [['yes']], by: 'ou_alice_4835' });
  });

  it('CLI --no-text-reply passes allowTextReply: false to daemon', async () => {
    const dataDir = makeTempDir('botmux-4835-notext-cli-');
    let capturedBody: Record<string, unknown> | undefined;

    const server = createServer(async (req, res) => {
      if (!isAskRoute(req)) { req.resume(); res.writeHead(404).end(); return; }
      const raw = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (raw && !raw.acknowledge) capturedBody = raw;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'answered', answers: [['go']], by: 'ou_alice', comment: null, timedOut: false }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

    try {
      const registry = join(dataDir, 'dashboard-daemons');
      mkdirSync(registry, { recursive: true });
      writeFileSync(
        join(registry, 'cli_4835.json'),
        JSON.stringify({ larkAppId: 'cli_4835', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now() }),
      );

      const cli = await runAskCli(dataDir, [
        'ask', 'buttons',
        '--options', 'go=Go,stop=Stop',
        '--no-custom',
        '--no-text-reply',
        'Click only',
      ]);
      expect(cli.status).toBe(0);
      expect(cli.stdout).toBe('go\n');
      expect(capturedBody?.allowTextReply).toBe(false);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 20_000);
});

// ---------------------------------------------------------------------------
// 5. Oversized click-only asks must be rejected before a control-free dead card
// ---------------------------------------------------------------------------
describe('Part 5: click-only capacity gate on the REAL rendered card (P2 dead-card guard)', () => {
  function choiceQuestions(qCount: number, oCount: number, labelLength = 4): AskQuestion[] {
    return Array.from({ length: qCount }, (_, qi) => ({
      prompt: `问题 ${qi + 1}：请选择第 ${qi + 1} 项`,
      multiSelect: false,
      allowCustom: false,
      options: Array.from({ length: oCount }, (_, oi) => ({
        key: `q${qi}o${oi}`,
        label: `选项${oi + 1}`.padEnd(labelLength, '甲').slice(0, labelLength),
      })),
    }));
  }

  /** Drive the real Lark dispatcher with transport mocks and return the
   *  interactive card it actually sent (or the rejection + send count). */
  async function dispatchClickOnly(questions: AskQuestion[], opts: { chatId?: string; mention?: boolean } = {}) {
    let cardJson = '';
    let sendCalls = 0;
    const transport = {
      sendMessage: async (_app: string, _chat: string, content: unknown, msgType?: string) => {
        sendCalls += 1;
        if (msgType === 'interactive') cardJson = String(content);
        return { messageId: 'om_sent' };
      },
      replyMessage: async (_app: string, _root: string, content: unknown, msgType?: string) => {
        sendCalls += 1;
        if (msgType === 'interactive') cardJson = String(content);
        return { messageId: 'om_sent' };
      },
      sendUserMessage: async () => ({ messageId: 'om_sent' }),
      uploadFile: async () => 'file_key',
    };
    const ask = makePending({
      questions,
      allowTextReply: false,
      // Realistic long app-scoped chat id + the verified mention/answerer that
      // add wire bytes the synthetic pre-render used to omit.
      chatId: opts.chatId ?? 'oc_536129201a8ee150e21c20790695ebe7',
      answererOpenId: 'ou_alice_4835',
      ...(opts.mention === false ? {} : { mentionedOpenId: 'ou_alice_4835' }),
      dispatchUuid: `ask-${'a'.repeat(40)}`,
    });
    const dispatcher = createLarkAskCardDispatcher(transport as any);
    let error: unknown;
    try {
      await dispatcher.send(ask);
    } catch (err) {
      error = err;
    }
    return { error, sendCalls, cardJson, controls: cardJson ? askCardBodyHasControls(cardJson) : false };
  }

  it('rejects the huge-label card (Kimi R3 case A) and never sends a control-free card', async () => {
    const huge = '甲'.repeat(4721);
    const questions: AskQuestion[] = [{
      prompt: '确认执行发布吗？', multiSelect: false, allowCustom: false,
      options: [{ key: 'a', label: huge }, { key: 'b', label: '乙'.repeat(4721) }],
    }];
    const out = await dispatchClickOnly(questions);
    expect(out.error).toBeDefined();
    expect((out.error as { code?: string }).code).toBe(CLICK_ONLY_CARD_NOT_INTERACTIVE);
    expect(out.sendCalls).toBe(0);
    expect(out.cardJson).toBe('');
  });

  it('sends a normal small click-only card with controls', async () => {
    const out = await dispatchClickOnly(choiceQuestions(1, 2));
    expect(out.error).toBeUndefined();
    expect(out.sendCalls).toBeGreaterThan(0);
    expect(out.controls).toBe(true);
  });

  it.each([
    [40, 10, 4],
    [20, 10, 4],
    [10, 10, 4],
    [5, 10, 476],
    [5, 10, 4],
    [1, 10, 476],
    [3, 4, 4],
  ])('invariant Q=%s O=%s labelLen=%s: never send a control-free click-only card', async (q, o, len) => {
    const out = await dispatchClickOnly(choiceQuestions(q, o, len));
    if (out.error) {
      // Rejected exactly by the control gate, before any transport call.
      expect((out.error as { code?: string }).code).toBe(CLICK_ONLY_CARD_NOT_INTERACTIVE);
      expect(out.sendCalls).toBe(0);
    } else {
      // Resolved send must carry real controls.
      expect(out.controls).toBe(true);
    }
  });

  it('propagates the gate code through the broker as AskResult.failureCode', async () => {
    setCanTalkChecker(() => true);
    setCardDispatcher({
      async send() {
        throw new AskDispatchError('click-only card has no controls', false, {
          code: CLICK_ONLY_CARD_NOT_INTERACTIVE,
        });
      },
    });
    const result = await registerAsk({
      larkAppId: 'cli_4835', chatId: 'oc_4835', rootMessageId: 'om_root', sessionId: 'sess_code',
      originKind: 'explicit', allowTextReply: false, timeoutMs: 30_000,
      questions: choiceQuestions(2, 2),
    });
    expect(result.kind).toBe('invalidated');
    expect((result as { failureCode?: string }).failureCode).toBe(CLICK_ONLY_CARD_NOT_INTERACTIVE);
  });

  it('an oversized click-only card renders no chat-reply hint in the list fallback', () => {
    const dead = makePending({
      allowTextReply: false,
      questions: choiceQuestions(20, 10),
    });
    const json = buildAskCard(dead);
    // The list fallback must not instruct a text reply that the broker rejects.
    expect(json).not.toContain('请直接在对话里回复你的答案');
    expect(json).not.toContain('reply with your answer in the chat');
    // It is still a valid card, just a list; the dispatcher gate blocks it.
    expect(json).toContain('问题 20');
  });

  it('CLI still accepts a small --no-text-reply questions-file end to end', async () => {
    const dataDir = makeTempDir('botmux-4835-capacity-ok-');
    const file = join(dataDir, 'small.json');
    writeFileSync(file, JSON.stringify(choiceQuestions(1, 2)));
    const server = createServer(async (req, res) => {
      try {
        if (!isAskRoute(req)) { req.resume(); res.writeHead(404).end(); return; }
        await readRequestBodyJson(req, { strict: true });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ kind: 'answered', answers: [['a']], by: 'ou_alice', comment: null, timedOut: false }));
      } catch {
        res.writeHead(500).end();
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const registry = join(dataDir, 'dashboard-daemons');
      mkdirSync(registry, { recursive: true });
      writeFileSync(
        join(registry, 'cli_4835.json'),
        JSON.stringify({ larkAppId: 'cli_4835', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now() }),
      );
      const cli = await runAskCli(dataDir, [
        'ask', 'buttons', '--questions-file', file, '--no-text-reply',
      ]);
      expect(cli.status).toBe(0);
      expect(JSON.parse(cli.stdout).answers).toEqual([['a']]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 30_000);
  it('CLI maps the gate failureCode to a actionable exit 2', async () => {
    const dataDir = makeTempDir('botmux-4835-cli-code-');
    const server = createServer(async (req, res) => {
      try {
        if (!isAskRoute(req)) { req.resume(); res.writeHead(404).end(); return; }
        const raw = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
        if (raw?.acknowledge === true) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          kind: 'invalidated',
          reason: 'card dispatch failed: click-only confirmation is too large',
          failureCode: CLICK_ONLY_CARD_NOT_INTERACTIVE,
          selected: null, by: null, comment: null, timedOut: false,
        }));
      } catch {
        res.writeHead(500).end();
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const registry = join(dataDir, 'dashboard-daemons');
      mkdirSync(registry, { recursive: true });
      writeFileSync(
        join(registry, 'cli_4835.json'),
        JSON.stringify({ larkAppId: 'cli_4835', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now() }),
      );
      const cli = await runAskCli(dataDir, [
        'ask', 'buttons', '--options', 'a=A,b=B', '--no-text-reply', 'Too many?',
      ]);
      expect(cli.status).toBe(2);
      expect(cli.stderr).toContain('--no-text-reply');
      expect(cli.stderr).toMatch(/减少题目或选项|可点选控件/);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 6. --answerer-label missing value must not swallow the next flag (P3)
// ---------------------------------------------------------------------------
describe('Part 6: --answerer-label missing value', () => {
  it('rejects `--answerer-label --quick` instead of treating --quick as the label', async () => {
    const dataDir = makeTempDir('botmux-4835-label-missing-');
    const cli = await runAskCli(dataDir, [
      'ask', 'buttons',
      '--answerer-label', '--quick',
      '--answerer', 'ou_alice_4835',
      '--options', 'a=A,b=B',
      'Go?',
    ]);
    expect(cli.status).toBe(2);
    expect(cli.stderr).toContain('--answerer-label');
    expect(cli.stderr).toMatch(/缺少显示名|不能为空/);
  }, 20_000);

  it('accepts the explicit `--answerer-label=Name` form', async () => {
    const dataDir = makeTempDir('botmux-4835-label-eq-');
    let capturedBody: Record<string, unknown> | undefined;
    const server = createServer(async (req, res) => {
      if (!isAskRoute(req)) { req.resume(); res.writeHead(404).end(); return; }
      const raw = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
      if (raw && !raw.acknowledge) capturedBody = raw;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ kind: 'answered', answers: [['a']], by: 'ou_alice', comment: null, timedOut: false }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const registry = join(dataDir, 'dashboard-daemons');
      mkdirSync(registry, { recursive: true });
      writeFileSync(
        join(registry, 'cli_4835.json'),
        JSON.stringify({ larkAppId: 'cli_4835', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now() }),
      );
      const cli = await runAskCli(dataDir, [
        'ask', 'buttons',
        '--answerer-label=Alice',
        '--answerer', 'ou_alice_4835',
        '--options', 'a=A,b=B',
        'Go?',
      ]);
      expect(cli.status).toBe(0);
      expect(capturedBody?.answererLabel).toBe('Alice');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 20_000);
});

// ---------------------------------------------------------------------------
// 7. R4: synchronous re-render variants (empty-confirm arm / toggle) must keep
//    the same click-only control invariant as the first render.
// ---------------------------------------------------------------------------
describe('Part 7: click-only invariant across armed/toggle re-renders', () => {
  function multiSelectQuestions(qCount: number, oCount: number, labelLen: number): AskQuestion[] {
    return Array.from({ length: qCount }, (_, qi) => ({
      prompt: `问题 ${qi + 1}：请多选`,
      multiSelect: true,
      allowCustom: false,
      options: Array.from({ length: oCount }, (_, oi) => ({
        key: `q${qi}o${oi}`,
        label: `选项${oi + 1}`.padEnd(labelLen, '甲').slice(0, labelLen),
      })),
    }));
  }

  it('send gate also rejects when the confirm-empty ARMED variant loses controls (Kimi R4)', async () => {
    // Reproduce the boundary found against the real renderer: 15x5 labels at
    // length 84 keep the normal card interactive but the extra armed confirm
    // button pushes the armed variant into the control-free list.
    const qCount = 15;
    const oCount = 5;
    const labelLen = 84;
    const questions: AskQuestion[] = Array.from({ length: qCount }, (_, qi) => ({
      prompt: `问题 ${qi + 1}：请选择第 ${qi + 1} 项`,
      multiSelect: true,
      allowCustom: false,
      options: Array.from({ length: oCount }, (_, oi) => ({
        key: `q${qi}o${oi}`,
        label: `选项${oi + 1}`.padEnd(labelLen, '甲').slice(0, labelLen),
      })),
    }));
    const probeAsk = makePending({
      questions, allowTextReply: false,
      chatId: 'oc_536129201a8ee150e21c20790695ebe7',
      answererOpenId: 'ou_alice_4835', mentionedOpenId: 'ou_alice_4835',
      dispatchUuid: `ask-${'a'.repeat(40)}`,
    });
    // Guard against renderer drift: if this exact boundary no longer diverges,
    // scan nearby label lengths to keep the regression meaningful.
    let chosen = questions;
    if (!(askCardBodyHasControls(buildAskCard(probeAsk))
      && !askCardBodyHasControls(buildAskCard(probeAsk, undefined, { confirmEmptyArmed: true })))) {
      let found: AskQuestion[] | undefined;
      for (let len = 40; len <= 400 && !found; len += 4) {
        const qs = Array.from({ length: qCount }, (_, qi) => ({
          prompt: `问题 ${qi + 1}：请选择第 ${qi + 1} 项`, multiSelect: true, allowCustom: false,
          options: Array.from({ length: oCount }, (_, oi) => ({
            key: `q${qi}o${oi}`, label: `选项${oi + 1}`.padEnd(len, '甲').slice(0, len),
          })),
        }));
        const a = makePending({ questions: qs, allowTextReply: false, chatId: probeAsk.chatId,
          answererOpenId: 'ou_alice_4835', mentionedOpenId: 'ou_alice_4835', dispatchUuid: probeAsk.dispatchUuid });
        if (askCardBodyHasControls(buildAskCard(a))
          && !askCardBodyHasControls(buildAskCard(a, undefined, { confirmEmptyArmed: true }))) found = qs;
      }
      if (found) chosen = found;
    }

    let sends = 0;
    const dispatcher = createLarkAskCardDispatcher({
      replyMessage: async () => { sends += 1; return { messageId: 'om' } as any; },
      sendMessage: async () => { sends += 1; return { messageId: 'om' } as any; },
      sendUserMessage: async () => ({ messageId: 'om' } as any),
      uploadFile: async () => 'fk',
    } as any);
    const ask = makePending({
      questions: chosen,
      allowTextReply: false,
      chatId: 'oc_536129201a8ee150e21c20790695ebe7',
      answererOpenId: 'ou_alice_4835',
      mentionedOpenId: 'ou_alice_4835',
      dispatchUuid: `ask-${'a'.repeat(40)}`,
    });
    let error: unknown;
    try { await dispatcher.send(ask); } catch (e) { error = e; }
    expect((error as { code?: string } | undefined)?.code).toBe(CLICK_ONLY_CARD_NOT_INTERACTIVE);
    expect(sends).toBe(0);
  });

  it('empty-submit arm callback never returns a control-free card for an oversized ask', async () => {
    setCanTalkChecker(() => true);
    let sent: PendingAsk | undefined;
    setCardDispatcher({ async send(ask) { sent = ask; return { messageId: 'om_arm' }; } });
    const questions = multiSelectQuestions(15, 6, 300);
    void registerAsk({
      larkAppId: 'cli_4835', chatId: 'oc_4835', rootMessageId: 'om_root', sessionId: 'sess_arm',
      originKind: 'explicit', allowTextReply: false, timeoutMs: 30_000, questions,
    });
    await vi.waitFor(() => expect(sent).toBeDefined());

    const res: any = await handleAskCardAction({
      operator: { open_id: 'ou_alice_4835' },
      action: {
        value: { action: ASK_SUBMIT_ACTION, ask_id: sent!.askId, nonce: sent!.nonce },
      },
    });
    // Either a toast-only fallback (previous card kept) or a card that has controls.
    if (res?.card?.data) {
      expect(askCardBodyHasControls(JSON.stringify(res.card.data))).toBe(true);
    } else {
      expect(res?.toast?.content).toBeTruthy();
    }
  });

  it('toggle redraw never returns a control-free card for an oversized ask', async () => {
    setCanTalkChecker(() => true);
    let sent: PendingAsk | undefined;
    setCardDispatcher({ async send(ask) { sent = ask; return { messageId: 'om_toggle' }; } });
    const questions = multiSelectQuestions(15, 6, 300);
    void registerAsk({
      larkAppId: 'cli_4835', chatId: 'oc_4835', rootMessageId: 'om_root', sessionId: 'sess_toggle',
      originKind: 'explicit', allowTextReply: false, timeoutMs: 30_000, questions,
    });
    await vi.waitFor(() => expect(sent).toBeDefined());

    const res: any = await handleAskCardAction({
      operator: { open_id: 'ou_alice_4835' },
      action: {
        value: {
          action: ASK_TOGGLE_ACTION, ask_id: sent!.askId, nonce: sent!.nonce,
          question_index: 0, key: 'q0o0',
        },
      },
    });
    // The legacy toggle path returns the raw card JSON directly; a toast-only
    // fallback is the shaped { toast } response.
    if (res && res.schema) {
      expect(askCardBodyHasControls(JSON.stringify(res))).toBe(true);
    } else {
      expect(res?.toast?.content).toBeTruthy();
    }
  });

  it('CLI --no-wait maps the gate failureCode to exit 2 (P3)', async () => {
    const dataDir = makeTempDir('botmux-4835-nowait-');
    const server = createServer(async (req, res) => {
      try {
        if (!isAskRoute(req)) { req.resume(); res.writeHead(404).end(); return; }
        const raw = await readRequestBodyJson<Record<string, unknown>>(req, { strict: true });
        if (raw?.acknowledge === true) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          kind: 'invalidated',
          reason: 'card dispatch failed: too large',
          failureCode: CLICK_ONLY_CARD_NOT_INTERACTIVE,
          selected: null, by: null, comment: null, timedOut: false,
        }));
      } catch {
        res.writeHead(500).end();
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const registry = join(dataDir, 'dashboard-daemons');
      mkdirSync(registry, { recursive: true });
      writeFileSync(
        join(registry, 'cli_4835.json'),
        JSON.stringify({ larkAppId: 'cli_4835', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now() }),
      );
      const cli = await runAskCli(dataDir, [
        'ask', 'buttons', '--no-wait', '--options', 'a=A,b=B', '--no-text-reply', 'Go?',
      ]);
      expect(cli.status).toBe(2);
      expect(cli.stderr).toMatch(/减少题目或选项|可点选控件/);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 30_000);
});
