/**
 * P2 regression for the history/quoted no-relay hosted bypass.
 *
 * The relay gate validates a live hosted lookup and its credential file, then
 * registerSelfFromCredFile() must consume that SAME snapshot. Reading the
 * registry a second time can diverge (entry removed or bots.json made invalid
 * between the two reads); with no BOTMUX_LARK_HOSTED marker and a leftover
 * direct send-cred.json from a previous transport form, the second read used to
 * fall through and reconstruct a client carrying the old AppSecret. These
 * tests pin the atomic hand-off; the K3 guard pins the cli.ts wiring that passes
 * the snapshot at both call sites.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeWorkerSendCred } from '../src/adapters/cli/read-isolation.js';
import {
  canUseLiveHostedCredentialWithoutRelay,
  lookupCliLiveBotConfig,
  registerSelfFromCredFile,
} from '../src/cli/self-credential-registration.js';
import { __testOnly_resetBotRegistry, getBot } from '../src/bot-registry.js';

const APP = 'cli_p5252_divergence';
const DIRECT_CANARY = 'direct-app-secret-canary-P5252';
const roots: string[] = [];
let root: string;
let prevAppId: string | undefined;
let prevSessionData: string | undefined;
let prevBotsConfig: string | undefined;
let prevHosted: string | undefined;
let prevRelay: string | undefined;
let prevIsolation: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'p5252-divergence-'));
  roots.push(root);
  __testOnly_resetBotRegistry();
  prevAppId = process.env.BOTMUX_LARK_APP_ID;
  prevSessionData = process.env.SESSION_DATA_DIR;
  prevBotsConfig = process.env.BOTS_CONFIG;
  prevHosted = process.env.BOTMUX_LARK_HOSTED;
  prevRelay = process.env.BOTMUX_SEND_RELAY;
  prevIsolation = process.env.BOTMUX_READ_ISOLATION;
  process.env.BOTMUX_LARK_APP_ID = APP;
  process.env.SESSION_DATA_DIR = join(root, 'data');
  process.env.BOTS_CONFIG = join(root, 'bots.json');
  delete process.env.BOTMUX_LARK_HOSTED;
  delete process.env.BOTMUX_SEND_RELAY;
  delete process.env.BOTMUX_READ_ISOLATION;
  delete process.env.BOTMUX_CORE_ONLY;
  delete process.env.BOTMUX_API_ONLY;
});

afterEach(() => {
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  restore('BOTMUX_LARK_APP_ID', prevAppId);
  restore('SESSION_DATA_DIR', prevSessionData);
  restore('BOTS_CONFIG', prevBotsConfig);
  restore('BOTMUX_LARK_HOSTED', prevHosted);
  restore('BOTMUX_SEND_RELAY', prevRelay);
  restore('BOTMUX_READ_ISOLATION', prevIsolation);
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function seedHosted(seedStaleDirectCred = true) {
  const ref = join(root, 'hbt.json');
  writeFileSync(ref, JSON.stringify({ hbt: 'synthetic-hbt', hostedBotId: 'hb_p5252', generation: 1, incarnation: 1 }));
  chmodSync(ref, 0o600);
  writeFileSync(join(root, 'bots.json'), JSON.stringify([{
    larkAppId: APP,
    cliId: 'claude-code',
    larkTransport: { mode: 'hosted', platformUrl: 'https://p.example.test', credentialRef: ref, hostedBotId: 'hb_p5252' },
  }]));
  if (seedStaleDirectCred) {
    writeWorkerSendCred(join(root, 'data'), { larkAppId: APP, larkAppSecret: DIRECT_CANARY });
  }
  return ref;
}

function expectHostedWithoutDirectSecret() {
  const cfg = getBot(APP).config;
  expect(cfg.larkTransport?.mode).toBe('hosted');
  expect(cfg.larkAppSecret ?? '').not.toBe(DIRECT_CANARY);
  expect(cfg.larkAppSecret ?? '').toBe('');
}

describe('session-tool gate → registration snapshot hand-off', () => {
  it('keeps the hosted verdict when the live entry disappears before registration', async () => {
    seedHosted();
    const gateLookup = lookupCliLiveBotConfig(APP);
    expect(canUseLiveHostedCredentialWithoutRelay(gateLookup)).toBe(true);
    // Divergence: the second registry read would now find no entry.
    writeFileSync(join(root, 'bots.json'), '[]');
    await registerSelfFromCredFile(gateLookup);
    expectHostedWithoutDirectSecret();
  });

  it('keeps the hosted verdict when the registry becomes unreadable before registration', async () => {
    seedHosted();
    const gateLookup = lookupCliLiveBotConfig(APP);
    expect(canUseLiveHostedCredentialWithoutRelay(gateLookup)).toBe(true);
    writeFileSync(join(root, 'bots.json'), '{broken');
    await registerSelfFromCredFile(gateLookup);
    expectHostedWithoutDirectSecret();
  });

  it('registers the validated hosted snapshot even without the spawn marker or a cred file', async () => {
    seedHosted(false);
    const gateLookup = lookupCliLiveBotConfig(APP);
    expect(canUseLiveHostedCredentialWithoutRelay(gateLookup)).toBe(true);
    await registerSelfFromCredFile(gateLookup);
    expectHostedWithoutDirectSecret();
  });
});

describe('cli.ts gate wiring', () => {
  // 源码结构护栏(K3)：relaySessionToolIfSecretWithheld 与 cmdHistory/cmdQuoted
  // 都在 cli.ts 入口闭包内、无法 import 做行为断言；而 P2 正是「gate 校验的
  // lookup 没有传给注册、注册二次读回退旧 direct AppSecret」。纯注册单测直接传
  // snapshot 无法证明真实 caller 传了，删接线时全套行为测试仍绿，故钉死两处
  // 「gate 返回值 → registerSelfFromCredFile」的接线与旁路 return liveLookup。
  it('threads the validated lookup into registration and session resolution at both sites', () => {
    const source = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
    expect(source).toContain("const historyLiveLookup = await relaySessionToolIfSecretWithheld('history', rest);");
    expect(source).toContain('await registerSelfFromCredFile(historyLiveLookup);');
    expect(source).toContain("resolveSessionAppId(sessionIdArg, { protectedLookup: historyLiveLookup })");
    expect(source).toContain("const quotedLiveLookup = await relaySessionToolIfSecretWithheld('quoted', rest);");
    expect(source).toContain('await registerSelfFromCredFile(quotedLiveLookup);');
    expect(source).toContain("resolveSessionAppId(sessionIdArg, { protectedLookup: quotedLiveLookup })");
    expect(source).toContain('if (canUseLiveHostedCredentialWithoutRelay(liveLookup)) return liveLookup;');
    // The bulk re-register in resolveSessionAppId must skip the pinned app so a
    // duplicate/late direct row cannot be last-write-wins.
    expect(source).toContain('if (protectedAppId && cfg.larkAppId === protectedAppId) continue;');
  });
});
