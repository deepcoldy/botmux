import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { WorkerToDaemon } from '../src/types.js';
import { createBracketedPasteCollector } from './helpers/bracketed-paste-collector.js';
import { fenceHomeRootedEnv } from './helpers/fence-home-env.js';
import { cleanupPrivateTmuxRoot } from './helpers/private-tmux-cleanup.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { useWorkerTestModulesCleanup, workerTestModules, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS } from './helpers/worker-test-modules.js';
import { normaliseTraexInputNewlines, stripTraexInputCorrelation } from '../src/services/traex-skill-input.js';

const delay = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
/** Longest gap between two polls that still counts against a step budget. */
const MAX_POLL_CHARGE_MS = 250;
const DEFERRED_RECHECK_MS = 2_500;
type Submission = { text: string; nativeTurnId: string };

beforeAll(() => {
  workerTestModules({ forceSource: !!process.env.BOTMUX_TEST_WORKER_BINARY });
}, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS);
useWorkerTestModulesCleanup();
const activeCleanups = new Set<() => Promise<void>>();
afterEach(async () => {
  const errors: unknown[] = [];
  for (const cleanup of [...activeCleanups]) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw errors[0];
});

describe('TraeX input delivery evidence ordering', () => {
  it.each(['early-terminal', 'early-send', 'late-terminal', 'history', 'unknown',
    'skill-adopt-history', 'skill-adopt-terminal', 'parked-rescue', 'parked-manual'] as const)(
    'delivers successors exactly once with %s evidence',
    async mode => {
      // Keep the UNIX socket path short on POSIX (104/108-byte socket limit).
      // Every CLI/home and tmux
      // server belongs to this fixture; inherited fleet pointers are removed.
      const root = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'bmx-rcpt-'));
      const dataDir = join(root, 'session');
      const traeHome = join(root, '.trae');
      const socketRoot = join(root, 'tmux');
      const nativeSessionId = randomUUID();
      const sessionId = randomUUID();
      const date = new Date().toISOString().slice(0, 10);
      const rolloutDir = join(traeHome, 'cli', 'sessions', ...date.split('-'));
      const sendDir = join(dataDir, 'turn-sends');
      for (const dir of [dataDir, socketRoot, rolloutDir, sendDir]) mkdirSync(dir, { recursive: true });
      const rollout = join(rolloutDir, `rollout-${date}T00-00-00-${nativeSessionId}.jsonl`);
      const history = join(traeHome, 'cli', 'history.jsonl');
      const submissions = join(root, 'submissions.jsonl');
      const release = join(root, 'release');
      const sendMarker = join(sendDir, `${sessionId}.jsonl`);
      for (const file of [rollout, history, submissions]) writeFileSync(file, '');
      const fake = join(root, 'fake-traex');
      writeFileSync(fake, `#!/usr/bin/env node
const fs = require('node:fs');
const crypto = require('node:crypto');
const rollout = ${JSON.stringify(rollout)};
const history = ${JSON.stringify(history)};
const submissions = ${JSON.stringify(submissions)};
const release = ${JSON.stringify(release)};
const mode = ${JSON.stringify(mode)};
const sid = ${JSON.stringify(nativeSessionId)};
const sendMarker = ${JSON.stringify(sendMarker)};
let count = 0, firstId, completed = false, parkedText = '', enters = 0;
process.stdin.setRawMode?.(true);
process.stdin.setEncoding('utf8');
process.stdout.write('\\x1b[?2004h');
function line(payload) {
  fs.appendFileSync(rollout, JSON.stringify({timestamp:new Date().toISOString(),type:'event_msg',payload})+'\\n');
}
function idle() {
  process.stdout.write('\\x1b[2J\\x1b[H╭──────────────────────────────────────────╮\\n│ model: GPT-6-Astra xhigh /model to change │\\n│ directory: ${dataDir} │\\n╰──────────────────────────────────────────╯\\n❯ Ask TraeCode CLI to do anything\\n  GPT-6-Astra xhigh · Context 99% left\\n');
}
function complete(id) {
  line({type:'task_complete',turn_id:id,last_agent_message:'VERSION_EXECUTED_AND_REPLIED',duration_ms:300});
  idle();
}
idle();
for (const ms of [150,350]) setTimeout(() => { if (!count && !parkedText) idle(); }, ms);
setInterval(() => { if (!count && !parkedText) idle(); }, 5_000);
const collect = (${createBracketedPasteCollector.toString()})(text => {
  count++;
  const id = crypto.randomUUID();
  fs.appendFileSync(submissions,JSON.stringify({text,nativeTurnId:id})+'\\n');
  const skill = count === 1 && mode.startsWith('skill-adopt-');
  if (count > 1 || mode === 'history' || mode === 'skill-adopt-history' || mode.startsWith('parked-')) {
    const recorded = skill ? text.replace('/receipt', '[$receipt](/tmp/fixture/receipt/SKILL.md)') : text;
    fs.appendFileSync(history,JSON.stringify({session_id:sid,ts:Date.now()/1000,text:recorded})+'\\n');
  }
  if (count > 1 || !['early-send','unknown'].includes(mode)) {
    line({type:'task_started',turn_id:id,root_turn_id:id});
    if (skill) {
      fs.appendFileSync(rollout, JSON.stringify({ timestamp:new Date().toISOString(), type:'history_mutation',
        payload: {operation:'append', turn_id:id, items:[], display_completions:[{thread_id:sid,turn_id:id,
          item:{type:'UserMessage',id:'message-'+id,content:[{type:'text',text:text.replace('/receipt','$receipt')},
            {type:'skill',name:'receipt',path:'/tmp/fixture/receipt/SKILL.md'}]}}]}})+'\\n');
    } else line({type:'user_message',message:text,turn_id:id,images:[],local_images:[],text_elements:[]});
  }
  process.stdout.write('\\x1b[2J\\x1b[H◆ Working… (1s • esc to interrupt)\\nContext 99% left\\n');
  if (count === 1) {
    firstId = id;
    if (mode === 'early-send') setTimeout(() => {
      fs.appendFileSync(sendMarker,JSON.stringify({sentAtMs:Date.now(),turnId:'om_first',deliveryKind:'explicit_reply',chatId:'oc_test',messageId:'om_reply'})+'\\n');
      idle();
    },300);
    else if (mode === 'unknown') setTimeout(idle,300);
    else if (mode !== 'late-terminal' && mode !== 'skill-adopt-terminal') setTimeout(() => complete(id),300);
  } else setTimeout(() => complete(id),300);
}, text => {
  if (!mode.startsWith('parked-') || count) return true;
  enters++;
  parkedText = text;
  process.stdout.write('\\x1b[2J\\x1b[H──────────────────────────────────────────\\n❯ [Pasted Content '+Array.from(text).length+' chars]\\n  GPT-6-Astra xhigh · Context 99% left\\n  ? for shortcuts\\n');
  return mode === 'parked-rescue' ? enters > 4 : fs.existsSync(release);
});
process.stdin.on('data',collect);
setInterval(() => {
  if (!count && parkedText && fs.existsSync(release)) collect('\\r');
  if (!completed && firstId && fs.existsSync(release)) {completed=true;complete(firstId);}
},25);
`);
      chmodSync(fake, 0o755);
      const env = privateTmuxEnv(socketRoot, { HOME: root, USERPROFILE: root, SHELL: '/bin/bash' });
      fenceHomeRootedEnv(root, env);
      Object.assign(env, {
        TRAE_HOME: traeHome, SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId, CLI_ID: 'traex',
        BOTMUX_TIME_SCALE: '1',
        BOTMUX_TEST_SUBMIT_DEFERRED_RECHECK_MS: String(DEFERRED_RECHECK_MS),
        BOTMUX_TEST_STRUCTURED_SUBMIT_START_GRACE_MS: '3000',
        // Force the adapter write to outlive both pre-start leases. On the old
        // worker this deterministically drops om_first before its quarantine and
        // deferred recheck exist, instead of depending on a loaded CI runner.
        BOTMUX_TEST_STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS: mode === 'parked-manual' ? '100' : '3000',
        BOTMUX_TEST_STRUCTURED_SUBMIT_VERIFICATION_GRACE_MS: mode === 'parked-manual' ? '100' : '5000',
        BOTMUX_TEST_IDLE_QUIESCENCE_MS: '700',
        BOTMUX_TEST_IDLE_SPINNER_GUARD_MS: '900',
        BOTMUX_TEST_TRAEX_FIRST_PROMPT_FAST_POLL_MS: '300',
        LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'dummy_test_secret',
      });
      delete env.CLI_EXTRA_ARGS;
      delete env.BOTMUX_GOAL_PATH;
      delete env.BOTMUX_V3_GOAL;
      const messages: WorkerToDaemon[] = [];
      const logs: string[] = [];
      const options: SpawnOptions = { cwd: resolve('.'), env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] };
      const binary = process.env.BOTMUX_TEST_WORKER_BINARY;
      const modules = workerTestModules({ forceSource: !!binary });
      const child: ChildProcess = binary
        ? spawn(binary, ['__worker'], options)
        : modules.spawn(modules.path('worker.ts'), [], options);
      child.on('message', message => messages.push(message as WorkerToDaemon));
      child.stdout?.on('data', chunk => logs.push(chunk.toString()));
      child.stderr?.on('data', chunk => logs.push(chunk.toString()));
      const sent = (content: string, turnId: string) => child.send({ type: 'message', content, turnId });
      const received = (): Submission[] => readFileSync(submissions, 'utf8')
        .split('\n').filter(Boolean).map(line => JSON.parse(line));
      // A step budget counts only time this process was scheduled. A runner
      // stall suspends the worker and this test together, and a wall-clock
      // deadline would charge all of it to whichever step happened to wait.
      const wait = async (predicate: () => boolean, label: string, budgetMs = 12_000) => {
        let spent = 0;
        let last = performance.now();
        while (!predicate()) {
          if (child.exitCode !== null || child.signalCode !== null) throw new Error(`worker exited: ${label}\n${logs.join('')}`);
          if (spent >= budgetMs) throw new Error(`timeout: ${label}\n${logs.join('')}`);
          await delay(25);
          const now = performance.now();
          spent += Math.min(now - last, MAX_POLL_CHARGE_MS);
          last = now;
        }
      };
      const nativeEvent = (payload: unknown) => appendFileSync(rollout,
        `${JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload })}\n`);
      let cleaned = false;
      const cleanup = async (): Promise<void> => {
        if (cleaned) return;
        cleaned = true;
        activeCleanups.delete(cleanup);
        const evidenceRoot = process.env.BOTMUX_ISOLATION_EVIDENCE;
        if (evidenceRoot) {
          mkdirSync(evidenceRoot, { recursive: true });
          writeFileSync(join(evidenceRoot, `${mode}.json`), JSON.stringify({
            mode, binary: binary ?? 'source-node-tsx', submissions: received(), messages,
            logs: logs.join(''), rollout: readFileSync(rollout, 'utf8'),
            sendMarkers: existsSync(sendMarker) ? readFileSync(sendMarker, 'utf8') : '',
          }, null, 2));
        }
        if (child.exitCode === null && child.signalCode === null) {
          const exited = new Promise<void>(done => child.once('exit', () => done()));
          child.kill('SIGKILL');
          await Promise.race([exited, delay(2_000)]);
        }
        const tmuxErrors = cleanupPrivateTmuxRoot(socketRoot, env, ['default', 'botmux']);
        if (tmuxErrors.length) throw new Error(tmuxErrors.join('\n'));
        rmSync(root, { recursive: true, force: true });
      };
      activeCleanups.add(cleanup);
      try {
        const adopt = mode.startsWith('skill-adopt-');
        let adoptCliPid: number | undefined;
        if (adopt) {
          execFileSync('tmux', ['new-session', '-d', '-s', 'skill-fixture', '-x', '160', '-y', '50', fake],
            { env, timeout: 5_000 });
          adoptCliPid = Number(execFileSync('tmux', ['display-message', '-p', '-t', 'skill-fixture:0.0', '#{pane_pid}'],
            { env, timeout: 2_000, encoding: 'utf8' }).trim());
        }
        child.send({
          type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root', workingDir: dataDir,
          cliId: 'traex', cliPathOverride: fake, cliSessionId: nativeSessionId, resume: true,
          backendType: 'tmux', prompt: '', larkAppId: 'app_test', larkAppSecret: 'dummy_test_secret', locale: 'zh',
          ...(adopt ? { adoptMode: true, adoptSource: 'tmux', adoptTmuxTarget: 'skill-fixture:0.0',
            adoptCliPid, adoptPaneCols: 160, adoptPaneRows: 50 } : {}),
        });
        // Loading worker.ts through tsx on a cold cache took 22-25s on a starved
        // runner; that is harness cost, so it gets its own budget.
        await wait(() => logs.join('').includes('Worker started, waiting for init'), 'worker booted', 60_000);
        await wait(() => messages.some(m => m.type === 'prompt_ready'), 'initial readiness', 30_000);
        sent(adopt ? '/receipt check version' : 'check version', 'om_first');
        if (mode.startsWith('parked-')) {
          await wait(() => logs.join('').includes(`deferred ${DEFERRED_RECHECK_MS}ms recheck queued`), 'parked submit budget exhausted');
          sent('diagnose one', 'om_follow_one');
          sent('diagnose two', 'om_follow_two');
          if (mode === 'parked-manual') {
            await wait(() => messages.some(m => m.type === 'user_notify' && m.kind === 'input_not_submitted'),
              'single parked draft warning', 90_000);
            expect(received()).toHaveLength(0);
            writeFileSync(release, 'manual submit');
          }
          await wait(() => received().length === 3, 'parked draft and successors received', 90_000);
          await wait(() => messages.some(m => m.type === 'turn_terminal'
            && m.turnId === 'om_follow_two' && m.status === 'completed'), 'successors completed');
          expect(received()[0]!.text.startsWith('check version')).toBe(true);
          expect(received().slice(1).map(row => row.text)).toEqual(['diagnose one', 'diagnose two']);
          expect(messages.filter(m => m.type === 'user_notify' && m.kind === 'input_not_submitted'))
            .toHaveLength(mode === 'parked-manual' ? 1 : 0);
          expect(logs.join('')).toContain('Released input-delivery quarantine');
          return;
        }
        await wait(() => received().length === 1, 'first input received');
        if (mode === 'early-terminal' || mode === 'history' || mode === 'skill-adopt-history') {
          await wait(() => messages.some(m => m.type === 'turn_terminal'
            && m.turnId === 'om_first' && m.status === 'completed'), 'native completion before adapter receipt');
          expect(messages.some(m => m.type === 'final_output' && m.turnId === 'om_first'
            && m.content === 'VERSION_EXECUTED_AND_REPLIED')).toBe(true);
        }
        if (mode === 'early-send') await wait(() => existsSync(sendMarker), 'send during adapter wait');
        if (mode !== 'history' && mode !== 'early-terminal' && mode !== 'skill-adopt-history') {
          await wait(() => logs.join('').includes(`deferred ${DEFERRED_RECHECK_MS}ms recheck queued`), 'adapter receipt exhausted');
        }
        sent('diagnose one', 'om_follow_one');
        sent('diagnose two', 'om_follow_two');
        // Exercise a genuinely deferred native completion: worker scheduling
        // or fd probing must not let it race ahead of the receipt timeout.
        if (mode === 'skill-adopt-terminal') writeFileSync(release, 'complete after receipt exhausted');
        if (mode === 'late-terminal' || mode === 'unknown') {
          await wait(() => logs.join('').includes('Holding 2 pending message(s) behind unconfirmed input delivery'),
            'unknown input holds successors');
          expect(received()).toHaveLength(1);
          if (mode === 'unknown') {
            // A quiet composer and another native turn's terminal must not
            // unlock this generation or replay the ambiguous first input.
            nativeEvent({ type: 'task_complete', turn_id: randomUUID(), last_agent_message: 'unrelated completion' });
            await delay(1_000);
            expect(received()).toHaveLength(1);
            expect(logs.join('')).not.toContain('Released input-delivery quarantine');
            nativeEvent({
              type: 'user_message', message: received()[0]!.text, turn_id: received()[0]!.nativeTurnId,
              images: [], local_images: [], text_elements: [],
            });
          }
          writeFileSync(release, 'complete');
        }
        await wait(() => received().length === 3, 'two successors delivered', mode === 'early-send' ? 55_000 : 12_000);
        await wait(() => messages.some(m => m.type === 'turn_terminal'
          && m.turnId === 'om_follow_two' && m.status === 'completed'), 'successors completed',
        mode === 'early-send' ? 35_000 : 12_000);
        expect(received()[0]!.text.startsWith(adopt ? '/receipt check version' : 'check version')).toBe(true);
        expect(received().slice(1).map(row => stripTraexInputCorrelation(row.text))).toEqual(['diagnose one', 'diagnose two']);
        if (adopt) {
          // tmux transports the paste with CR separators. The routing block is
          // submit evidence; it must not become part of the native skill args
          // used to settle the original IM turn or hold its successors.
          const markers = received().map(row => normaliseTraexInputNewlines(row.text)
            .match(/\n\n<botmux_routing>\nbotmux_input_id: ([0-9a-f]{32})\n<\/botmux_routing>$/)?.[1]);
          expect(markers.every(Boolean)).toBe(true);
          expect(new Set(markers).size).toBe(3);
          for (const turnId of ['om_first', 'om_follow_one', 'om_follow_two']) {
            expect(messages.filter(m => m.type === 'final_output' && m.turnId === turnId))
              .toEqual([expect.objectContaining({ content: 'VERSION_EXECUTED_AND_REPLIED' })]);
            expect(messages.filter(m => m.type === 'turn_terminal' && m.turnId === turnId))
              .toEqual([expect.objectContaining({ status: 'completed' })]);
          }
        }
        expect(messages.some(m => (m.type === 'user_notify' && m.kind === 'input_not_submitted')
          || (m.type === 'turn_terminal' && m.errorCode === 'submit_unconfirmed'))).toBe(false);
        expect(messages.filter(m => m.type === 'user_notify')).toEqual([]);
        if (mode === 'early-terminal' || mode === 'history' || mode === 'skill-adopt-history') {
          expect(logs.join('')).not.toContain('Quarantined input delivery');
        } else {
          expect(logs.join('')).toContain('Released input-delivery quarantine');
        }
      } finally {
        await cleanup();
      }
    },
    // Wall clock: unlike the step budgets it includes runner stalls.
    120_000,
  );
});
