import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { existsSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

/**
 * BEHAVIORAL zero-touch test for the root-dispatch transport gate (codex round-10
 * requirement — real subprocess, not source-lock). Proves the gate is
 * TAMPER-RESISTANT: the managed origin is resolved via the pid-marker ancestry
 * (a `.botmux-cli-pids/<ppid>` file the worker writes), NOT the mutable
 * BOTMUX_SESSION_ID env — so `env -u BOTMUX_SESSION_ID … botmux create-group`
 * still gets refused. The spawned CLI's parent is THIS test process, so a marker
 * at our own pid is on the CLI's ancestry chain.
 *
 * Requires the compiled artifact; skips if dist is absent.
 */
const CLI = resolve('dist/cli.js');
const LARK_FACING = [
  'send',
  'post',
  'dispatch',
  'card',
  'history',
  'quoted',
  'bots',
  'create-group',
  'grant',
  'react',
  'thread',
  'vc-agent',
  'report',
  'actor',
];

let DATA_DIR = '';
const VIRTUAL_SID = 'sess_behavior_virtual';
const HEADLESS_SID = 'sess_behavior_headless';
const REAL_SID = 'sess_behavior_real';

function writeSession(sid: string, chatId: string, larkAppId: string) {
  // 会话行只有 SQLite 一种持久层，且按 larkAppId 分库；旧夹具往单个
  // sessions.json 里 push 数组的写法（靠 JSON 读侧容忍数组形状）已不适用。
  seedPersistedSessionRows(DATA_DIR, larkAppId, {
    [sid]: { sessionId: sid, chatId, larkAppId, rootMessageId: '', scope: 'chat', status: 'active' },
  });
}

/** Put a marker at THIS process's pid so a spawned child (whose ppid == our pid)
 *  resolves `sid` via the ancestry walk — the tamper-proof anchor. */
function writeAncestryMarker(sid: string) {
  const dir = join(DATA_DIR, '.botmux-cli-pids');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, String(process.pid)), JSON.stringify({ sessionId: sid }));
}

function runCli(args: string[], env: Record<string, string | undefined>): { code: number; out: string } {
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('BOTMUX_') && v !== undefined) base[k] = v;
  }
  base.SESSION_DATA_DIR = DATA_DIR;
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete base[k]; else base[k] = v; }
  try {
    const out = execFileSync('node', [CLI, ...args], { env: base, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
    return { code: 0, out };
  } catch (e: any) {
    return { code: typeof e.status === 'number' ? e.status : 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

// Like runCli but pipes a real stdin body. send's preflight reads stdin BEFORE
// cmdSend's transport gate, so a non-empty stdin send is the shape that proves
// the gate still refuses a *valid* send (an empty/ignored stdin would die in
// the preflight's empty-body check and prove nothing about the gate).
function runCliWithInput(args: string[], env: Record<string, string | undefined>, input: string): { code: number; out: string } {
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('BOTMUX_') && v !== undefined) base[k] = v;
  }
  base.SESSION_DATA_DIR = DATA_DIR;
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete base[k]; else base[k] = v; }
  const r = spawnSync('node', [CLI, ...args], { env: base, encoding: 'utf8', input, timeout: 15_000 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

const distReady = existsSync(CLI);
const d = distReady ? describe : describe.skip;

d('root-dispatch transport gate — behavioral, tamper-resistant (built CLI)', () => {
  beforeAll(() => {
    DATA_DIR = join(tmpdir(), `botmux-gate-test-${process.pid}`);
  });
  afterAll(() => { if (DATA_DIR) rmSync(DATA_DIR, { recursive: true, force: true }); });

  // Rebuild a clean fixture before EVERY test so a prior CLI subprocess that
  // wrote into DATA_DIR (or a marker toggle) can't bleed state across tests.
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
    writeSession(VIRTUAL_SID, 'http_async_behaviorzero', 'cli_test_bot');
    writeSession(HEADLESS_SID, 'headless_hl_behaviorzero', 'cli_test_bot');
    writeSession(REAL_SID, 'oc_real_behavior', 'cli_test_bot');
    writeAncestryMarker(VIRTUAL_SID);
  });

  it('managed virtual turn (honest env): every Lark-facing command exits 2', () => {
    for (const cmd of LARK_FACING) {
      // `send` needs valid argv so the transport gate — not the body preflight
      // — is the first refusal this test proves.
      const args = cmd === 'send' ? ['send', 'hello'] : [cmd];
      const { code, out } = runCli(args, {
        BOTMUX_SESSION_ID: VIRTUAL_SID, BOTMUX_CHAT_ID: 'http_async_behaviorzero', BOTMUX_LARK_APP_ID: 'cli_test_bot',
      });
      expect(code, `${cmd} honest exit`).toBe(2);
      expect(out, `${cmd} msg`).toMatch(/unavailable|no Feishu|HTTP control-API/);
    }
    // The loop spawns 14 built-CLI subprocesses sequentially (each with a
    // 15s per-command cap). Under shard 2/3 runner overload the file itself
    // took 34-60s in CI and this it twice hit the default 30s timeout
    // (issue #4381, runs 46878826966 attempts 1 and 3). Relax the whole-loop
    // budget rather than weakening any assertion; the gate checks stay exact.
  }, 120_000);

  it('managed virtual turn with a non-empty stdin body is still refused by the transport gate', () => {
    // send's preflight reads stdin before cmdSend's workflow/transport gates.
    // This pins the ordering trade-off: a VALID implicit-stdin send must still
    // die at the transport gate — if preflight swallowed it (empty-body error)
    // or the gate ever moved ahead of stdin, the assertion loses its meaning.
    const { code, out } = runCliWithInput(['send', '--no-mention'], {
      BOTMUX_SESSION_ID: VIRTUAL_SID, BOTMUX_CHAT_ID: 'http_async_behaviorzero', BOTMUX_LARK_APP_ID: 'cli_test_bot',
    }, 'real body from stdin\n');
    expect(code, out).toBe(2);
    expect(out).toMatch(/unavailable|no Feishu|HTTP control-API/);
    expect(out).not.toContain('正文为空');
  });

  it('managed headless turn: every Lark-facing command exits 2', () => {
    writeAncestryMarker(HEADLESS_SID);
    for (const cmd of LARK_FACING) {
      const args = cmd === 'send' ? ['send', 'hello'] : [cmd];
      const { code, out } = runCli(args, {
        BOTMUX_SESSION_ID: HEADLESS_SID, BOTMUX_CHAT_ID: 'headless_hl_behaviorzero', BOTMUX_LARK_APP_ID: 'cli_test_bot',
      });
      expect(code, `${cmd} headless exit`).toBe(2);
      expect(out, `${cmd} headless msg`).toMatch(/unavailable|no Feishu|headless automation session|HTTP control-API/);
    }
    // Same 14-subprocess cumulative budget as the honest-env loop above
    // (union of this branch's 120s ceiling and #4375's 60s pool fix).
  }, 120_000);

  it('TAMPERED env (env -u all BOTMUX_*) with a --session-id target: still refused', () => {
    // Env-tamper resistance. Two anchors survive `env -u BOTMUX_*`:
    //  (a) the pid-marker ancestry (verified manually; see NOTE below), and
    //  (b) an explicit `--session-id <virtual>` — the per-command target-aware
    //      gate loads THAT session record and refuses regardless of env.
    // We assert (b) here; (a) is covered by the env-stripped `src/cli.ts` spawn in
    // api-only-mode-wiring.test.ts (marker at the spawning test's own pid).
    // NOTE (manual repro, matches codex's): with a marker at the CLI's real parent
    // pid, `env -u BOTMUX_SESSION_ID -u BOTMUX_CHAT_ID -u BOTMUX_LARK_APP_ID node
    // dist/cli.js create-group --bot x` exits 2 via ancestry — confirmed by hand.
    // We assert with `history --session-id` (deterministic, no other required
    // args before the target-aware gate). `quoted` needs a message-id positional
    // and `send` needs a body/more session fields, so their arg-parse trips
    // before the gate in this minimal fixture — the gate itself is identical.
    const { code, out } = runCli(['history', '--session-id', VIRTUAL_SID], {
      BOTMUX_SESSION_ID: undefined, BOTMUX_CHAT_ID: undefined, BOTMUX_LARK_APP_ID: undefined,
    });
    expect(code, 'history tampered exit').toBe(2);
    expect(out, 'history tampered msg').toMatch(/unavailable|no Feishu|control-API/);
  });

  it('negative control: managed REAL-chat turn is NOT gated', () => {
    // Point the ancestry marker at the real-chat session for this case.
    writeAncestryMarker(REAL_SID);
    const { out } = runCli(['history'], {
      BOTMUX_SESSION_ID: REAL_SID, BOTMUX_CHAT_ID: 'oc_real_behavior', BOTMUX_LARK_APP_ID: 'cli_test_bot',
    });
    expect(out).not.toMatch(/HTTP control-API session|core-only apiOnly/);
    writeAncestryMarker(VIRTUAL_SID); // restore for any later cases
  });

  it('negative control: bare operator (no marker, no env) is NOT gated', () => {
    // Remove the ancestry marker so no managed origin resolves.
    rmSync(join(DATA_DIR, '.botmux-cli-pids'), { recursive: true, force: true });
    const { out } = runCli(['create-group', '--bot', 'x'], {
      BOTMUX_SESSION_ID: undefined, BOTMUX_CHAT_ID: undefined, BOTMUX_LARK_APP_ID: undefined,
    });
    expect(out).not.toMatch(/this managed turn has no Feishu transport/);
    writeAncestryMarker(VIRTUAL_SID);
  });

  it('topic omt_ lookup honors virtual, headless, apiOnly and conflict gates while local reads stay available', () => {
    mkdirSync(join(DATA_DIR, 'queues'), { recursive: true });
    writeFileSync(join(DATA_DIR, 'queues/om_root.jsonl'),
      JSON.stringify({ messageId: 'om_message', content: 'local topic body', createTime: 1000 }) + '\n');
    const reindex = runCli(['topic', 'reindex'], { BOTMUX_TOPIC_SEARCH: '1' });
    expect(reindex.code, reindex.out).toBe(0);
    for (const [sid, chatId, pattern] of [
      [VIRTUAL_SID, 'http_async_behaviorzero', /unavailable|no Feishu|HTTP control-API/],
      [HEADLESS_SID, 'headless_hl_behaviorzero', /unavailable|no Feishu|headless automation session|HTTP control-API/],
    ] as const) {
      writeAncestryMarker(sid);
      const result = runCli(['topic', 'show', 'omt_native'], {
        BOTMUX_SESSION_ID: sid, BOTMUX_CHAT_ID: chatId, BOTMUX_LARK_APP_ID: 'cli_test_bot', BOTMUX_TOPIC_SEARCH: '1',
      });
      expect(result.code, result.out).toBe(2);
      expect(result.out).toMatch(pattern);
    }
    writeAncestryMarker(REAL_SID);
    const botsPath = join(DATA_DIR, 'bots.json');
    writeFileSync(botsPath, JSON.stringify([{ larkAppId: 'cli_test_bot', larkAppSecret: '', cliId: 'claude-code', apiOnly: true }]));
    const apiOnly = runCli(['topic', 'show', 'omt_native'], {
      BOTS_CONFIG: botsPath, BOTMUX_SESSION_ID: REAL_SID, BOTMUX_CHAT_ID: 'oc_real_behavior',
      BOTMUX_LARK_APP_ID: 'cli_test_bot', BOTMUX_TOPIC_SEARCH: '1',
    });
    expect(apiOnly.code, apiOnly.out).toBe(2);
    expect(apiOnly.out).toMatch(/unavailable|no Feishu|apiOnly/);
    rmSync(botsPath, { force: true });
    const conflict = runCli(['topic', 'show', 'omt_native'], {
      BOTMUX_SESSION_ID: VIRTUAL_SID, BOTMUX_CHAT_ID: 'http_async_behaviorzero',
      BOTMUX_LARK_APP_ID: 'cli_test_bot', BOTMUX_TOPIC_SEARCH: '1',
    });
    expect(conflict.code, conflict.out).toBe(2);
    expect(conflict.out).toMatch(/ancestor process marker names session|unavailable|no Feishu|HTTP control-API/);
    writeAncestryMarker(REAL_SID);
    const local = runCli(['topic', 'show', 'om_root'], {
      BOTMUX_SESSION_ID: VIRTUAL_SID, BOTMUX_CHAT_ID: 'http_async_behaviorzero',
      BOTMUX_LARK_APP_ID: 'cli_test_bot', BOTMUX_TOPIC_SEARCH: '1',
    });
    expect(local.code, local.out).toBe(0);
    expect(local.out).not.toMatch(/HTTP control-API session|core-only apiOnly/);
  }, 120_000);

  it('native WeCom send path refuses an ancestry/env session conflict before dispatching (cross-session guard)', () => {
    // The native-gateway send branch intentionally bypasses the Feishu transport
    // gate (a WeCom core session is apiOnly/virtual by design), but it must
    // still honor the tamper-resistant ancestry-vs-env conflict verdict. The
    // marker at THIS test process names session A; the spawned CLI's ppid is
    // this process, while BOTMUX_SESSION_ID names a different session B.
    writeAncestryMarker(VIRTUAL_SID);
    const nativeDataDir = join(DATA_DIR, 'native-gateway-core-mark');
    mkdirSync(nativeDataDir, { recursive: true });
    writeFileSync(join(nativeDataDir, '.native-gateway-core'), '{"schemaVersion":1}\n');
    const envSessionB = 'sess_behavior_conflict_B_4851';
    const { code, out } = runCli(['send', 'hello'], {
      BOTMUX_CORE_ONLY_DATA_DIR: nativeDataDir,
      BOTMUX_SESSION_ID: envSessionB,
    });
    expect(code, `conflict send exit code, output: ${out}`).toBe(2);
    expect(out).toMatch(/ancestor process marker names session/);
    expect(out).toContain(VIRTUAL_SID);
    expect(out).toContain(envSessionB);
  });
});
