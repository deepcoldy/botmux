import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { buildClosedSessionCard, buildClosedSessionCardAsync } from '../src/core/closed-session-card.js';
import { resetTerminalProxy, setTerminalProxyPort } from '../src/core/terminal-url.js';
import { buildOrdinaryRecoveryNoticeCard, buildSessionTurnFailedCard } from '../src/core/worker-pool.js';
import type { DaemonSession } from '../src/core/types.js';
import type { SessionWorktreeCleanupOutcome } from '../src/core/session-worktree-cleanup.js';
import type { Locale } from '../src/i18n/index.js';
import { localeForBot, t } from '../src/i18n/index.js';
import {
  buildRecoveryFailedCard,
  buildSessionClosedCard,
  buildTurnFailedCard,
  type RecoveryFailedCardOpts,
  type TurnFailedCardOpts,
} from '../src/im/lark/card-builder.js';
import { isLocalAddressUrl, redactLocalEndpointSpans } from '../src/im/lark/local-address-policy.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';
import type { OrdinaryRecoveryNoticeRecord } from '../src/services/ordinary-recovery-notice.js';
import type { Session } from '../src/types.js';

const APP_ID = 'cli_privacy_cards_test';
const VIEW_TOKEN = 'viewToken_secret_capability_0123456789abcdef';
const RAW_SESSION_ID = 'sess-host-internal-987654';
const RAW_CLI_SESSION_ID = 'native-cli-session-abcdef123456';
const LOCAL_WORKDIR = '/home/alice/secret-workspace';
const LOCAL_CLI_BIN = '/opt/local-tools/bin/claude-custom';
const LOCAL_ENV_HOME = '/home/alice/.claude-private';

const oldBotsConfig = process.env.BOTS_CONFIG;
const oldPublicUrl = process.env.BOTMUX_PUBLIC_URL;
const tempDirs: string[] = [];

function setupBot(overrides: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-card-privacy-'));
  tempDirs.push(dir);
  const botsPath = join(dir, 'bots.json');
  process.env.BOTS_CONFIG = botsPath;
  // BotConfig's per-bot language field is `lang`; `locale` is only the direct
  // card-builder option. Map the test shorthand so worker-level cards really
  // render the requested language instead of silently falling back to zh.
  const { locale, ...rest } = overrides;
  writeFileSync(botsPath, JSON.stringify([
    {
      larkAppId: APP_ID,
      larkAppSecret: 'fixture-secret',
      cliId: 'claude-code',
      ...rest,
      ...(locale !== undefined ? { lang: locale } : {}),
    },
  ]));
  loadBotConfigs().forEach(registerBot);
  return getBot(APP_ID);
}

function makeDaemonSession(opts: {
  chatType?: 'group' | 'p2p';
  cliId?: Session['cliId'];
  workingDir?: string;
  title?: string;
  userPrompt?: string;
} = {}): DaemonSession {
  const chatType = opts.chatType ?? 'group';
  const cliId = opts.cliId ?? 'claude-code';
  const workingDir = opts.workingDir ?? LOCAL_WORKDIR;
  const session: Session = {
    sessionId: RAW_SESSION_ID,
    cliSessionId: RAW_CLI_SESSION_ID,
    larkAppId: APP_ID,
    rootMessageId: 'om_root_privacy',
    chatId: chatType === 'group' ? 'oc_shared_group' : 'oc_p2p_chat',
    chatType,
    scope: 'thread',
    title: opts.title ?? 'Investigate flaky payment webhook',
    status: 'active',
    createdAt: '2026-12-13T00:00:00Z',
    cliId,
    workingDir,
    lastFailedTurn: {
      turnId: 'turn-failed-001',
      status: 'failed',
      errorCode: 'cli_exit',
      userPrompt: opts.userPrompt ?? `Check ${LOCAL_WORKDIR}/src/pay.ts and http://127.0.0.1:45678/debug for ${RAW_SESSION_ID}`,
      recordedAt: '2026-12-13T00:01:00Z',
    },
  } as Session;
  return {
    session,
    larkAppId: APP_ID,
    chatId: session.chatId,
    chatType,
    scope: 'thread',
    workingDir,
    worker: { killed: false } as any,
    workerPort: 45678,
    workerToken: 'write_token_secret_0123456789abcdef',
    workerViewToken: VIEW_TOKEN,
    workerCardViewToken: VIEW_TOKEN,
  } as DaemonSession;
}

function makeRecoveryRecord(opts: { task?: string } = {}): OrdinaryRecoveryNoticeRecord {
  return {
    logicalTurnId: 'om_logical_turn_1',
    createdAt: Date.parse('2026-12-13T00:02:00Z'),
    initiatorOpenId: 'ou_requester',
    causeErrorCode: 'provider_server_error',
    errorCode: 'recovery_outcome_unverified',
    recoveryStatus: 'attention_required',
    continuations: 2,
    task: opts.task ?? `Inspect ${LOCAL_WORKDIR}/logs/err.log at http://192.168.1.50:8800/s/${RAW_SESSION_ID}`,
    retry: {
      cliInput: '<user_message>retry me</user_message>',
      trustedCaller: {
        requestUserOpenId: 'ou_requester',
        requestLarkAppId: APP_ID,
        senderType: 'user',
      },
    },
    delivery: {
      state: 'pending',
      uuid: 'uuid-recovery-1',
      attempts: 0,
    },
  };
}

function extractActions(cardJson: string): any[] {
  const card = JSON.parse(cardJson);
  const elements = card.body?.elements ?? card.elements ?? [];
  return elements.filter((e: any) => e.tag === 'action').flatMap((e: any) => e.actions ?? []);
}

function extractMarkdown(cardJson: string): string {
  const card = JSON.parse(cardJson);
  const elements = card.body?.elements ?? card.elements ?? [];
  return elements.filter((e: any) => e.tag === 'markdown').map((e: any) => e.content).join('\n');
}

function extractHeaderTitle(cardJson: string): string {
  const card = JSON.parse(cardJson);
  return String(card.header?.title?.content ?? '');
}

beforeEach(() => {
  resetTerminalProxy();
  delete process.env.BOTMUX_PUBLIC_URL;
});

afterEach(() => {
  resetTerminalProxy();
  if (oldPublicUrl === undefined) delete process.env.BOTMUX_PUBLIC_URL;
  else process.env.BOTMUX_PUBLIC_URL = oldPublicUrl;
  if (oldBotsConfig === undefined) delete process.env.BOTS_CONFIG;
  else process.env.BOTS_CONFIG = oldBotsConfig;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('isLocalAddressUrl', () => {
  it('detects loopback, private LAN IPs, single-label hosts, local schemes, and wrapped local applinks', () => {
    for (const url of [
      `http://127.0.0.1:45678/?viewToken=${VIEW_TOKEN}`,
      `http://localhost:8800/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`,
      `http://[::1]:8800/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`,
      `http://192.168.1.42:8800/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`,
      `http://10.20.30.40:8800/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`,
      `http://172.16.5.9:8800/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`,
      `http://169.254.1.2:8800/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`,
      `http://100.64.10.20:8800/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`,
      `http://[fd00::1]:8800/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`,
      `http://devbox:8800/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`,
      `http://my-host.local:8800/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`,
      `file://${LOCAL_WORKDIR}/report.html`,
      `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent(`http://192.168.1.42:8800/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`)}`,
    ]) {
      expect(isLocalAddressUrl(url), url).toBe(true);
    }
  });

  it('allows genuinely public remote HTTPS URLs', () => {
    for (const url of [
      `https://t-machine.botmux.example/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`,
      'https://term.example/s/1',
      'https://github.com/org/repo',
    ]) {
      expect(isLocalAddressUrl(url), url).toBe(false);
    }
  });
});

describe('default config preserves exact existing card output', () => {
  it.each(['zh', 'en'] as const)('preserves terminalUrl, workingDir, cliResumeCommand, and sessionId when switches are unset (%s)', async (locale: Locale) => {
    setupBot({
      locale,
      cliId: 'atomcode',
      cliPathOverride: LOCAL_CLI_BIN,
      env: { ATOMCODE_HOME: LOCAL_ENV_HOME },
    });
    // Precondition: the worker-level card resolves the requested language via
    // the `lang` config field (the old `locale` override was silently ignored).
    expect(localeForBot(APP_ID)).toBe(locale);
    setTerminalProxyPort(8800);
    const ds = makeDaemonSession({ cliId: 'atomcode', chatType: 'group' });

    const turnFailedJson = buildSessionTurnFailedCard(ds, {
      status: 'failed',
      errorCode: 'cli_exit',
      reason: `Process exited in ${LOCAL_WORKDIR} for ${RAW_SESSION_ID}`,
    });
    expect(turnFailedJson).toContain(VIEW_TOKEN);
    expect(turnFailedJson).toContain(`/s/${RAW_SESSION_ID}`);
    expect(extractMarkdown(turnFailedJson)).toContain(LOCAL_WORKDIR);
    expect(extractActions(turnFailedJson).some(a => a.multi_url)).toBe(true);
    expect(extractActions(turnFailedJson).some(a => a.value?.action === 'retry_turn')).toBe(true);

    const recoveryJson = buildOrdinaryRecoveryNoticeCard(ds, makeRecoveryRecord());
    expect(recoveryJson).toContain(VIEW_TOKEN);
    expect(recoveryJson).toContain(`/s/${RAW_SESSION_ID}`);
    expect(extractActions(recoveryJson).some(a => a.multi_url)).toBe(true);
    expect(extractActions(recoveryJson).some(a => a.value?.action === 'retry_recovery_turn')).toBe(true);

    const closedSync = buildClosedSessionCard(ds, locale);
    const closedAsync = await buildClosedSessionCardAsync(ds, locale);
    for (const closedJson of [closedSync, closedAsync]) {
      expect(extractMarkdown(closedJson)).toContain(LOCAL_WORKDIR);
      expect(extractMarkdown(closedJson)).toContain(LOCAL_CLI_BIN);
      expect(extractMarkdown(closedJson)).toContain(LOCAL_ENV_HOME);
      expect(extractMarkdown(closedJson)).toContain(RAW_CLI_SESSION_ID);
      expect(extractActions(closedJson).find(a => a.value?.action === 'resume')?.value).toEqual({
        action: 'resume',
        root_id: 'om_root_privacy',
        session_id: RAW_SESSION_ID,
        cli_id: 'atomcode',
      });
    }
  });

  it('produces byte-identical card JSON for buildSessionClosedCard, buildTurnFailedCard, and buildRecoveryFailedCard when options are false/unset', () => {
    const baseTurnOpts: TurnFailedCardOpts = {
      rootId: 'om_root',
      sessionId: RAW_SESSION_ID,
      cliId: 'claude-code',
      cliName: 'Claude',
      status: 'failed',
      errorCode: 'cli_exit',
      reason: `Error in ${LOCAL_WORKDIR}`,
      task: `Fix ${LOCAL_WORKDIR}/app.ts`,
      retryOffer: 'caveated',
      retryTurnId: 'turn-1',
      terminalUrl: `https://term.example/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`,
      locale: 'en',
    };
    expect(buildTurnFailedCard(baseTurnOpts)).toBe(
      buildTurnFailedCard({ ...baseTurnOpts, hideLocalAddresses: false, hiddenButtons: [] }),
    );

    const baseRecoveryOpts: RecoveryFailedCardOpts = {
      rootId: 'om_root',
      sessionId: RAW_SESSION_ID,
      cliId: 'claude-code',
      cliName: 'Claude',
      logicalTurnId: 'om_turn_1',
      causeKey: 'card.recovery_failed.cause.provider_server_error',
      outcomeKey: 'card.recovery_failed.outcome.exhausted',
      continuations: 2,
      errorCodes: ['provider_server_error'],
      task: `Check ${LOCAL_WORKDIR}/app.ts`,
      retry: { kind: 'available' },
      terminalUrl: `https://term.example/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`,
      locale: 'zh',
    };
    expect(buildRecoveryFailedCard(baseRecoveryOpts)).toBe(
      buildRecoveryFailedCard({ ...baseRecoveryOpts, hideLocalAddresses: false, hiddenButtons: [] }),
    );

    expect(buildSessionClosedCard(
      RAW_SESSION_ID, 'om_root', 'My task', 'claude-code', LOCAL_WORKDIR, `claude --resume ${RAW_CLI_SESSION_ID}`, 'en',
    )).toBe(buildSessionClosedCard(
      RAW_SESSION_ID, 'om_root', 'My task', 'claude-code', LOCAL_WORKDIR, `claude --resume ${RAW_CLI_SESSION_ID}`, 'en',
      undefined, undefined, undefined, undefined, { hideLocalAddresses: false, hideWorkingDir: false, hideResumeCommand: false },
    ));
  });
});

describe('hiddenStreamingCardButtons: ["terminal"]', () => {
  it.each([
    ['zh', 'group'],
    ['en', 'group'],
    ['zh', 'p2p'],
    ['en', 'p2p'],
  ] as const)('omits terminalUrl and viewToken from turn-failed and recovery cards while keeping Retry/error intact (%s, %s)', (locale, chatType) => {
    setupBot({
      locale,
      hiddenStreamingCardButtons: ['terminal'],
    });
    // Use a public reverse-proxy URL to prove hiddenStreamingCardButtons hides even public terminal URLs.
    process.env.BOTMUX_PUBLIC_URL = 'https://term.botmux.example';
    setTerminalProxyPort(8800);
    const ds = makeDaemonSession({ chatType });

    const turnFailedJson = buildSessionTurnFailedCard(ds, {
      status: 'failed',
      errorCode: 'cli_exit',
      reason: 'CLI exited unexpectedly',
    });
    expect(turnFailedJson).not.toContain('viewToken');
    expect(turnFailedJson).not.toContain(VIEW_TOKEN);
    expect(turnFailedJson).not.toContain('term.botmux.example');
    expect(turnFailedJson).not.toContain(t('card.btn.open_terminal', undefined, locale));
    expect(extractActions(turnFailedJson).some(a => a.multi_url || a.url)).toBe(false);
    expect(extractActions(turnFailedJson).find(a => a.value?.action === 'retry_turn')).toBeTruthy();
    expect(extractMarkdown(turnFailedJson)).toContain('cli_exit');
    expect(extractMarkdown(turnFailedJson)).toContain('CLI exited unexpectedly');

    const recoveryJson = buildOrdinaryRecoveryNoticeCard(ds, makeRecoveryRecord());
    expect(recoveryJson).not.toContain('viewToken');
    expect(recoveryJson).not.toContain(VIEW_TOKEN);
    expect(recoveryJson).not.toContain('term.botmux.example');
    expect(recoveryJson).not.toContain(t('card.btn.open_terminal', undefined, locale));
    expect(extractActions(recoveryJson).some(a => a.multi_url || a.url)).toBe(false);
    expect(extractActions(recoveryJson).find(a => a.value?.action === 'retry_recovery_turn')).toBeTruthy();
    expect(extractMarkdown(recoveryJson)).toContain('provider_server_error');
  });

  it('also respects hiddenButtons: ["terminal"] directly in buildTurnFailedCard and buildRecoveryFailedCard', () => {
    const publicUrl = `https://term.botmux.example/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`;
    const turnJson = buildTurnFailedCard({
      rootId: 'om_root',
      sessionId: RAW_SESSION_ID,
      cliId: 'claude-code',
      cliName: 'Claude',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryOffer: 'safe',
      retryTurnId: 'turn-1',
      terminalUrl: publicUrl,
      hiddenButtons: ['terminal'],
      locale: 'en',
    });
    expect(turnJson).not.toContain('viewToken');
    expect(turnJson).not.toContain(publicUrl);
    expect(extractActions(turnJson)).toHaveLength(1);
    expect(extractActions(turnJson)[0].value.action).toBe('retry_turn');

    const recoveryJson = buildRecoveryFailedCard({
      rootId: 'om_root',
      sessionId: RAW_SESSION_ID,
      cliId: 'claude-code',
      cliName: 'Claude',
      logicalTurnId: 'om_turn_1',
      causeKey: 'card.recovery_failed.cause.provider_server_error',
      outcomeKey: 'card.recovery_failed.outcome.exhausted',
      continuations: 1,
      errorCodes: ['provider_server_error'],
      retry: { kind: 'available' },
      terminalUrl: publicUrl,
      hiddenButtons: ['terminal'],
      locale: 'zh',
    });
    expect(recoveryJson).not.toContain('viewToken');
    expect(recoveryJson).not.toContain(publicUrl);
    expect(extractActions(recoveryJson)).toHaveLength(1);
    expect(extractActions(recoveryJson)[0].value.action).toBe('retry_recovery_turn');
  });

  it('keeps terminal button when hiddenStreamingCardButtons hides other buttons only', () => {
    setupBot({ hiddenStreamingCardButtons: ['stop', 'close'] });
    setTerminalProxyPort(8800);
    const ds = makeDaemonSession();
    const turnJson = buildSessionTurnFailedCard(ds, { status: 'failed', errorCode: 'cli_exit' });
    expect(turnJson).toContain(VIEW_TOKEN);
    expect(extractActions(turnJson).some(a => a.multi_url)).toBe(true);
  });
});

describe('hideLocalAddresses: true', () => {
  it.each([
    ['zh', 'group'],
    ['en', 'group'],
    ['zh', 'p2p'],
    ['en', 'p2p'],
  ] as const)('omits workingDir, local CLI binary, env dirs, cliResumeCommand, and raw cliSessionId in session-closed cards (%s, %s)', async (locale, chatType) => {
    setupBot({
      locale,
      cliId: 'atomcode',
      cliPathOverride: LOCAL_CLI_BIN,
      env: { ATOMCODE_HOME: LOCAL_ENV_HOME },
      hideLocalAddresses: true,
    });
    const ds = makeDaemonSession({
      cliId: 'atomcode',
      chatType,
      title: `Audit ${LOCAL_WORKDIR} and http://127.0.0.1:9000/status (${RAW_SESSION_ID})`,
    });

    const cards = [
      buildClosedSessionCard(ds, locale),
      buildClosedSessionCard(ds.session, locale),
      await buildClosedSessionCardAsync(ds, locale),
    ];

    for (const cardJson of cards) {
      // Assert against the ENTIRE serialized Lark Card JSON for host secrets / native resume data.
      expect(cardJson).not.toContain(LOCAL_WORKDIR);
      expect(cardJson).not.toContain(LOCAL_CLI_BIN);
      expect(cardJson).not.toContain(LOCAL_ENV_HOME);
      expect(cardJson).not.toContain(RAW_CLI_SESSION_ID);
      expect(cardJson).not.toContain('127.0.0.1');
      expect(cardJson).not.toContain('--resume');

      // Visible markdown must not contain the raw host sessionId either.
      const md = extractMarkdown(cardJson);
      expect(md).not.toContain(RAW_SESSION_ID);
      expect(md).toContain(t('card.body.click_resume_only', undefined, locale));
      expect(extractHeaderTitle(cardJson)).toBe(t('card.status.session_closed', undefined, locale));

      // Resume callback button remains intact and functional.
      const resumeBtn = extractActions(cardJson).find(a => a.value?.action === 'resume');
      expect(resumeBtn?.value).toEqual({
        action: 'resume',
        root_id: 'om_root_privacy',
        session_id: RAW_SESSION_ID,
        cli_id: 'atomcode',
      });
    }
  });

  it('also hides worktree cleanup result paths on closed cards when hideLocalAddresses is true', () => {
    setupBot({ cliId: 'codex', hideLocalAddresses: true });
    const ds = makeDaemonSession({ cliId: 'codex' });
    const outcomes: SessionWorktreeCleanupOutcome[] = [
      { status: 'removed', dir: LOCAL_WORKDIR, branch: 'feat/clean' },
      { status: 'gone', dir: LOCAL_WORKDIR },
      { status: 'failed', dir: LOCAL_WORKDIR, error: `EACCES: ${LOCAL_WORKDIR}/.git/index.lock` },
      {
        status: 'blocked',
        dir: LOCAL_WORKDIR,
        reasons: [
          { kind: 'uncommitted', count: 1 },
          { kind: 'status_unknown', error: `fatal: ${LOCAL_WORKDIR}` },
        ],
      },
    ];
    for (const locale of ['zh', 'en'] as const) {
      for (const outcome of outcomes) {
        const cardJson = buildClosedSessionCard(ds, locale, { phase: 'result', outcome });
        expect(cardJson).not.toContain(LOCAL_WORKDIR);
        expect(cardJson).not.toContain(RAW_CLI_SESSION_ID);
      }
    }
  });

  it('supports hideLocalAddresses directly in buildSessionClosedCard', () => {
    for (const locale of ['zh', 'en'] as const) {
      const cardJson = buildSessionClosedCard(
        RAW_SESSION_ID,
        'om_root',
        `Review ${LOCAL_WORKDIR}/README.md`,
        'claude-code',
        LOCAL_WORKDIR,
        `${LOCAL_CLI_BIN} --resume ${RAW_CLI_SESSION_ID}`,
        locale,
        undefined,
        false,
        undefined,
        undefined,
        { hideLocalAddresses: true },
      );
      expect(cardJson).not.toContain(LOCAL_WORKDIR);
      expect(cardJson).not.toContain(LOCAL_CLI_BIN);
      expect(cardJson).not.toContain(RAW_CLI_SESSION_ID);
      expect(extractMarkdown(cardJson)).toContain(t('card.body.click_resume_only', undefined, locale));
    }
  });

  it.each([
    ['zh', 'group'],
    ['en', 'group'],
    ['zh', 'p2p'],
    ['en', 'p2p'],
  ] as const)('omits local terminal URLs, local paths, workingDir, and raw sessionId prose from turn-failed and recovery cards (%s, %s)', (locale, chatType) => {
    setupBot({
      locale,
      hideLocalAddresses: true,
    });
    delete process.env.BOTMUX_PUBLIC_URL;
    setTerminalProxyPort(8800);
    const ds = makeDaemonSession({ chatType });

    const turnFailedJson = buildSessionTurnFailedCard(ds, {
      status: 'failed',
      errorCode: 'cli_exit',
      reason: `Worker crashed in ${LOCAL_WORKDIR} (http://127.0.0.1:45678/?viewToken=${VIEW_TOKEN}, session ${RAW_SESSION_ID})`,
    });
    // Local terminal URL & viewToken must be completely absent from serialized JSON.
    expect(turnFailedJson).not.toContain('viewToken');
    expect(turnFailedJson).not.toContain(VIEW_TOKEN);
    expect(turnFailedJson).not.toContain('127.0.0.1');
    expect(turnFailedJson).not.toContain(LOCAL_WORKDIR);
    expect(turnFailedJson).not.toContain(t('card.btn.open_terminal', undefined, locale));
    expect(extractActions(turnFailedJson).some(a => a.multi_url || a.url)).toBe(false);

    // Visible markdown must scrub raw sessionId while keeping errorCode & retry intact.
    const turnMd = extractMarkdown(turnFailedJson);
    expect(turnMd).not.toContain(RAW_SESSION_ID);
    expect(turnMd).toContain('cli_exit');
    expect(extractActions(turnFailedJson).find(a => a.value?.action === 'retry_turn')?.value).toMatchObject({
      action: 'retry_turn',
      turn_id: 'turn-failed-001',
      session_id: RAW_SESSION_ID,
    });

    const recoveryJson = buildOrdinaryRecoveryNoticeCard(ds, makeRecoveryRecord());
    expect(recoveryJson).not.toContain('viewToken');
    expect(recoveryJson).not.toContain(VIEW_TOKEN);
    expect(recoveryJson).not.toContain('127.0.0.1');
    expect(recoveryJson).not.toContain('192.168.1.50');
    expect(recoveryJson).not.toContain(LOCAL_WORKDIR);
    expect(recoveryJson).not.toContain(t('card.btn.open_terminal', undefined, locale));
    expect(extractActions(recoveryJson).some(a => a.multi_url || a.url)).toBe(false);

    const recoveryMd = extractMarkdown(recoveryJson);
    expect(recoveryMd).not.toContain(RAW_SESSION_ID);
    expect(recoveryMd).toContain('provider_server_error');
    expect(extractActions(recoveryJson).find(a => a.value?.action === 'retry_recovery_turn')?.value).toMatchObject({
      action: 'retry_recovery_turn',
      logical_turn_id: 'om_logical_turn_1',
      session_id: RAW_SESSION_ID,
    });
  });

  it('omits local terminal URLs directly in buildTurnFailedCard / buildRecoveryFailedCard when hideLocalAddresses is true, while allowing public URLs unless terminal button is hidden', () => {
    const localLanUrl = `http://192.168.1.50:8800/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`;
    const publicUrl = `https://t-machine.botmux.example/s/${RAW_SESSION_ID}?viewToken=${VIEW_TOKEN}`;

    const turnLocalHidden = buildTurnFailedCard({
      rootId: 'om_root',
      sessionId: RAW_SESSION_ID,
      cliId: 'claude-code',
      cliName: 'Claude',
      status: 'failed',
      errorCode: 'cli_exit',
      reason: `Failed at ${LOCAL_WORKDIR} with ${localLanUrl}`,
      retryOffer: 'caveated',
      retryTurnId: 'turn-1',
      terminalUrl: localLanUrl,
      hideLocalAddresses: true,
      workingDir: LOCAL_WORKDIR,
      locale: 'en',
    });
    expect(turnLocalHidden).not.toContain('viewToken');
    expect(turnLocalHidden).not.toContain('192.168.1.50');
    expect(turnLocalHidden).not.toContain(LOCAL_WORKDIR);
    expect(extractActions(turnLocalHidden).some(a => a.multi_url)).toBe(false);
    expect(extractActions(turnLocalHidden).some(a => a.value?.action === 'retry_turn')).toBe(true);

    const turnPublicAllowed = buildTurnFailedCard({
      rootId: 'om_root',
      sessionId: RAW_SESSION_ID,
      cliId: 'claude-code',
      cliName: 'Claude',
      status: 'failed',
      errorCode: 'cli_exit',
      retryOffer: 'caveated',
      retryTurnId: 'turn-1',
      terminalUrl: publicUrl,
      hideLocalAddresses: true,
      locale: 'en',
    });
    expect(turnPublicAllowed).toContain(publicUrl);
    expect(extractActions(turnPublicAllowed).some(a => a.multi_url)).toBe(true);

    const turnPublicHiddenByButton = buildTurnFailedCard({
      rootId: 'om_root',
      sessionId: RAW_SESSION_ID,
      cliId: 'claude-code',
      cliName: 'Claude',
      status: 'failed',
      errorCode: 'cli_exit',
      retryOffer: 'caveated',
      retryTurnId: 'turn-1',
      terminalUrl: publicUrl,
      hideLocalAddresses: true,
      hiddenButtons: ['terminal'],
      locale: 'en',
    });
    expect(turnPublicHiddenByButton).not.toContain('viewToken');
    expect(turnPublicHiddenByButton).not.toContain(publicUrl);
    expect(extractActions(turnPublicHiddenByButton).some(a => a.multi_url)).toBe(false);

    const recoveryLocalHidden = buildRecoveryFailedCard({
      rootId: 'om_root',
      sessionId: RAW_SESSION_ID,
      cliId: 'claude-code',
      cliName: 'Claude',
      logicalTurnId: 'om_turn_1',
      causeKey: 'card.recovery_failed.cause.provider_server_error',
      outcomeKey: 'card.recovery_failed.outcome.exhausted',
      continuations: 1,
      errorCodes: ['provider_server_error'],
      task: `Open ${localLanUrl} and ${LOCAL_WORKDIR}`,
      retry: { kind: 'available' },
      terminalUrl: localLanUrl,
      hideLocalAddresses: true,
      workingDir: LOCAL_WORKDIR,
      locale: 'zh',
    });
    expect(recoveryLocalHidden).not.toContain('viewToken');
    expect(recoveryLocalHidden).not.toContain('192.168.1.50');
    expect(recoveryLocalHidden).not.toContain(LOCAL_WORKDIR);
    expect(extractActions(recoveryLocalHidden).some(a => a.multi_url)).toBe(false);
    expect(extractActions(recoveryLocalHidden).some(a => a.value?.action === 'retry_recovery_turn')).toBe(true);
  });
});

describe('R1 review regressions: whole-span endpoint redaction and .home.arpa', () => {
  // Alphanumeric only so markdown escaping cannot hide a leaked token.
  const SECRET = 'R1TOKEN0123456789ABCDEF';
  const SID = 'sess-r1-regression-77';

  it('redacts bracket-IPv6, parenthesized-path, non-http and bare private endpoints through the turn-failed card', () => {
    const reasons = [
      `see http://[fd00::1]:8800/s/${SID}?viewToken=${SECRET} now`,
      `see http://[fe80::1]:8800/s/${SID}?viewToken=${SECRET} now`,
      `(see http://192.168.1.50:8800/s/${SID}?a=(1)&viewToken=${SECRET})`,
      `http://192.168.1.50:8800/s/${SID}/(path)?viewToken=${SECRET} tail`,
      `connect to 10.0.0.2:8800 and retry`,
      `ssh://10.0.0.2:22/home/alice then exit`,
      `endpoint 172.16.4.5:9000/debug?viewToken=${SECRET}`,
    ];
    const leakedLiterals = ['fd00::1', 'fe80::1', '192.168.1.50', '10.0.0.2', '172.16.4.5', SECRET, 'viewToken'];
    for (const locale of ['en', 'zh'] as const) {
      for (const reason of reasons) {
        const cardJson = buildTurnFailedCard({
          rootId: 'om_root',
          sessionId: SID,
          cliId: 'claude-code',
          cliName: 'Claude',
          status: 'failed',
          errorCode: 'cli_exit',
          reason,
          retryOffer: 'caveated',
          retryTurnId: 'turn-r1',
          hideLocalAddresses: true,
          workingDir: LOCAL_WORKDIR,
          locale,
        });
        const md = extractMarkdown(cardJson);
        for (const literal of leakedLiterals) {
          expect(md, `${locale} reason=${reason} literal=${literal}`).not.toContain(literal);
        }
        expect(cardJson).not.toContain(SECRET);
        // Retry action remains.
        expect(extractActions(cardJson).some(a => a.value?.action === 'retry_turn')).toBe(true);
      }
    }
  });

  it('redacts the same spans through the recovery-failed card task field', () => {
    const task = `Open http://[fd00::1]:8800/s/${SID}?viewToken=${SECRET} and ssh://10.0.0.9:22`;
    const cardJson = buildRecoveryFailedCard({
      rootId: 'om_root',
      sessionId: SID,
      cliId: 'claude-code',
      cliName: 'Claude',
      logicalTurnId: 'om_turn_r1',
      causeKey: 'card.recovery_failed.cause.provider_server_error',
      outcomeKey: 'card.recovery_failed.outcome.exhausted',
      continuations: 1,
      errorCodes: ['provider_server_error'],
      task,
      retry: { kind: 'available' },
      hideLocalAddresses: true,
      workingDir: LOCAL_WORKDIR,
      locale: 'zh',
    });
    const md = extractMarkdown(cardJson);
    expect(md).not.toContain('fd00::1');
    expect(md).not.toContain('10.0.0.9');
    expect(cardJson).not.toContain(SECRET);
  });

  it('keeps public endpoints and ordinary prose intact while hiding local spans', () => {
    const publicText = 'see https://github.com/org/repo/pull/123 and status:500 / error:429, plus 8.8.8.8:53';
    expect(redactLocalEndpointSpans(publicText, '[internal]')).toBe(publicText);
    const localText = 'ssh://10.0.0.2:22 and 192.168.1.1:8080 and http://[fd00::1]:1/x?viewToken=z';
    const redacted = redactLocalEndpointSpans(localText, '[internal]');
    expect(redacted).not.toContain('10.0.0.2');
    expect(redacted).not.toContain('192.168.1.1');
    expect(redacted).not.toContain('fd00::1');
    expect(redacted).not.toContain('viewToken');
    expect(redacted).toContain('[internal]');
  });

  it('classifies RFC 8375 .home.arpa (and subdomains) as local but not look-alike public domains', () => {
    for (const url of [
      `http://term.home.arpa:8800/s/${SID}?viewToken=${SECRET}`,
      'http://home.arpa:8800/',
      'http://a.b.home.arpa:8443/',
    ]) {
      expect(isLocalAddressUrl(url), url).toBe(true);
    }
    expect(isLocalAddressUrl('http://home.arpa.evil.com/')).toBe(false);
    expect(isLocalAddressUrl('https://example.com/home.arpa')).toBe(false);
  });

  it('drops the viewToken terminal button for a real WEB_EXTERNAL_HOST=*.home.arpa buildTerminalUrl chain', () => {
    // Fresh process so config reads WEB_EXTERNAL_HOST at module load; the helper
    // resolves the right runner for both Node/tsx and Bun.
    const source = [
      "process.env.WEB_EXTERNAL_HOST = 'term.home.arpa';",
      "process.env.BOTMUX_PUBLIC_URL = '';",
      "const { buildTerminalUrl } = await import('./src/core/terminal-url.js');",
      "const { buildTurnFailedCard } = await import('./src/im/lark/card-builder.js');",
      "const url = buildTerminalUrl({ session: { sessionId: 'sess-homearpa-123' }, workerPort: 8800, workerToken: null, workerCardViewToken: 'HOMEARPATOKEN0123456789' });",
      "const card = buildTurnFailedCard({ rootId: 'r', sessionId: 'sess-homearpa-123', cliId: 'claude-code', cliName: 'Claude', status: 'failed', errorCode: 'x', terminalUrl: url, hideLocalAddresses: true, locale: 'en' });",
      "process.stdout.write('@@R@@' + JSON.stringify({ url, hasToken: card.includes('HOMEARPATOKEN0123456789'), hasMultiUrl: card.includes('multi_url') }));",
    ].join('\n');
    const res = spawnSyncTsEvalWithRepoImports(source, { cwd: process.cwd(), encoding: 'utf8', timeout: 90_000 });
    expect(res.status, `child stderr: ${res.stderr}`).toBe(0);
    const match = /@@R@@(\{.*\})/.exec(res.stdout ?? '');
    expect(match, `missing result marker; stdout=${res.stdout}`).not.toBeNull();
    const out = JSON.parse(match![1]!) as { url: string; hasToken: boolean; hasMultiUrl: boolean };
    expect(out.url).toContain('term.home.arpa');
    expect(out.hasToken).toBe(false);
    expect(out.hasMultiUrl).toBe(false);
  });
});

describe('R2 review regressions: canonical IPv6 authorities and suffix boundaries', () => {
  const MAPPED = 'MAPPEDTOKEN0123456789';
  const LOOPBACK = 'LOOPBACKTOKEN0123456789';
  const LOCALHOST = 'LOCALHOSTTOKEN0123456789';

  const localSpans: Array<[string, string[]]> = [
    ['dotted mapped IPv6 bare', `[::ffff:192.168.1.1]:8800/private?viewToken=${MAPPED}`, ['192.168.1.1', MAPPED, 'viewToken']],
    ['expanded loopback bare', `[0:0:0:0:0:0:0:1]:8800/private?viewToken=${LOOPBACK}`, ['0:0:0:0:0:0:0:1', LOOPBACK, 'viewToken']],
    ['*.localhost bare host', `build.localhost:8800/debug?viewToken=${LOCALHOST}`, ['build.localhost', LOCALHOST, 'viewToken']],
    ['dotted mapped URL', `http://[::ffff:192.168.1.1]:8800/private?viewToken=${MAPPED}`, ['192.168.1.1', MAPPED]],
    ['expanded loopback URL', `http://[0:0:0:0:0:0:0:1]:8800/private?viewToken=${LOOPBACK}`, [LOOPBACK]],
  ];

  it('replaces the whole endpoint (authority + port + path + token) in the production turn card', () => {
    for (const [name, reason, leaked] of localSpans) {
      const json = buildTurnFailedCard({
        rootId: 'om_root',
        sessionId: 'sess-r2-0001',
        cliId: 'claude-code',
        cliName: 'Claude',
        status: 'failed',
        errorCode: 'cli_exit',
        reason,
        hideLocalAddresses: true,
        locale: 'en',
      });
      const md = extractMarkdown(json);
      for (const literal of leaked) {
        expect(md, `${name}: ${literal}`).not.toContain(literal);
      }
    }
  });

  it('replaces whole spans at the pure scanner too', () => {
    for (const [, span, leaked] of localSpans) {
      const out = redactLocalEndpointSpans(span, '[internal]');
      for (const literal of leaked) expect(out).not.toContain(literal);
      expect(out).toContain('[internal]');
    }
  });

  it('keeps public look-alikes and public URL paths untouched (positive controls)', () => {
    const publicCases = [
      'home.arpa.evil.com',
      'localhost.evil.com',
      'http://home.arpa.evil.com/x',
      'http://localhost.evil.com/x',
      'https://example.com/home.arpa?a=1',
      'http://[2001:db8::1]',
      'http://[2001:db8::1]/x',
      'https://www.example.com/.localhost/team',
      'example.com/home.arpa',
      'status:500 and build:42',
    ];
    for (const text of publicCases) {
      expect(redactLocalEndpointSpans(text, '[internal]'), text).toBe(text);
      const json = buildTurnFailedCard({
        rootId: 'om_root',
        sessionId: 'sess-r2-0002',
        cliId: 'claude-code',
        cliName: 'Claude',
        status: 'failed',
        errorCode: 'x',
        reason: text,
        hideLocalAddresses: true,
        locale: 'en',
      });
      // The public host core must survive in the card; brackets are markdown /
      // JSON escaped, so assert on the bracket-free authority before the path.
      const authority = text.replace(/^https?:\/\//, '').split(/[/?#]/)[0]!.replace(/[[\]]/g, '');
      expect(json, text).toContain(authority);
      expect(json, text).not.toContain('internal file');
    }
  });

  it('classifies canonical IPv6 forms directly', () => {
    expect(isLocalAddressUrl('http://[::ffff:192.168.1.1]:8800/')).toBe(true);
    expect(isLocalAddressUrl('http://[0:0:0:0:0:0:0:1]:8800/')).toBe(true);
    expect(isLocalAddressUrl('http://[::1]/')).toBe(true);
    expect(isLocalAddressUrl('http://build.localhost:8800/')).toBe(true);
    expect(isLocalAddressUrl('http://home.arpa.evil.com/')).toBe(false);
    expect(isLocalAddressUrl('http://localhost.evil.com/')).toBe(false);
    expect(isLocalAddressUrl('http://[2001:db8::1]/')).toBe(false);
  });
});

describe('R3 review regressions: protocol-relative URLs, root-dot FQDNs, linear tail scan', () => {
  const TOK = 'R3TOKEN0123456789ABCDEF';

  const spans: Array<[string, string[]]> = [
    ['protocol-relative IPv4', `//192.168.1.50:8800/private?viewToken=${TOK}`, ['192.168.1.50', TOK, 'viewToken']],
    ['protocol-relative bracket IPv6', `//[fd00::1]:8800/private?viewToken=${TOK}`, ['fd00::1', TOK]],
    ['root-dot localhost', `localhost.:8080/p?viewToken=${TOK}`, ['localhost', TOK]],
    ['root-dot *.localhost', `build.localhost.:8800/d?viewToken=${TOK}`, ['build.localhost', TOK]],
    ['root-dot home.arpa', `home.arpa.:8443/x?viewToken=${TOK}`, ['home.arpa', TOK]],
    ['root-dot IPv4', `192.168.1.50.:80/p?viewToken=${TOK}`, ['192.168.1.50', TOK]],
  ];

  it('redacts protocol-relative and root-dot endpoints in the production turn card', () => {
    for (const [name, reason, needles] of spans) {
      const json = buildTurnFailedCard({
        rootId: 'om_root',
        sessionId: 'sess-r3-0001',
        cliId: 'claude-code',
        cliName: 'Claude',
        status: 'failed',
        errorCode: 'cli_exit',
        reason,
        hideLocalAddresses: true,
        locale: 'en',
      });
      const md = extractMarkdown(json);
      for (const literal of needles) {
        expect(md, `${name}: ${literal}`).not.toContain(literal);
      }
    }
  });

  it('redacts the same spans at the scanner level', () => {
    for (const [, span, needles] of spans) {
      const out = redactLocalEndpointSpans(span, '[internal]');
      for (const literal of needles) expect(out, `${span} :: ${literal}`).not.toContain(literal);
      expect(out).toContain('[internal]');
    }
  });

  it('keeps root-dot look-alike public hosts untouched', () => {
    for (const text of [
      'localhost.evil.com/x',
      'home.arpa.evil.com',
      '10.0.0.2.evil.com/path',
      'http://localhost.evil.com/',
      '//8.8.8.8/x',
      '//[2001:db8::1]/',
    ]) {
      expect(redactLocalEndpointSpans(text, '[internal]'), text).toBe(text);
    }
  });

  it('redacts a bare private IPv4 root dot but not an IP-looking public FQDN in a card', () => {
    const hidden = buildTurnFailedCard({
      rootId: 'om_root',
      sessionId: 'sess-r3b-0001',
      cliId: 'claude-code',
      cliName: 'Claude',
      status: 'failed',
      errorCode: 'cli_exit',
      reason: 'connect 10.0.0.2.:80/p?viewToken=R3BTOKEN0123456789 now',
      hideLocalAddresses: true,
      locale: 'en',
    });
    expect(extractMarkdown(hidden)).not.toContain('10.0.0.2');
    expect(hidden).not.toContain('R3BTOKEN0123456789');

    const kept = buildTurnFailedCard({
      rootId: 'om_root',
      sessionId: 'sess-r3b-0002',
      cliId: 'claude-code',
      cliName: 'Claude',
      status: 'failed',
      errorCode: 'cli_exit',
      reason: 'see 10.0.0.2.evil.com/path',
      hideLocalAddresses: true,
      locale: 'en',
    });
    expect(extractMarkdown(kept)).toContain('10.0.0.2.evil.com');
  });

  it('handles a very long run of unmatched trailing brackets in linear time', () => {
    // Regression guard for the O(n²) per-character core rescan. At 160k `)` the
    // quadratic implementation takes ~75-145s while the linear one is ~20ms, so
    // the wide bound still bites the regression on both Node and Bun without
    // relying on a tight timing margin (40k/5s could false-green on Node).
    const input = `http://10.0.0.1/x?viewToken=${TOK}` + ')'.repeat(160_000);
    const started = performance.now();
    const out = redactLocalEndpointSpans(input, '[internal]');
    const elapsed = performance.now() - started;
    expect(out).not.toContain('10.0.0.1');
    expect(out).not.toContain(TOK);
    expect(elapsed).toBeLessThan(15_000);
  }, 60_000);
});
