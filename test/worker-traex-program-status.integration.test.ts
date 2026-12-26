import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { SOURCE_WORKER_LOAD_TIMEOUT_MS, spawnLoadedSourceWorker, type LoadingSourceWorker } from './helpers/source-worker-boot.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { realTmuxBinary } from './helpers/tmux-fence.js';
import { preferredManagedTmuxSocket, tmuxSocketArgs } from '../src/adapters/backend/tmux-socket.js';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import { traexRestoredComposerReady } from '../src/adapters/cli/traex-footer.js';
import { WebSocket } from './helpers/node-ws.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

// Real worker + fake traecli. The fake draws the 0.214.1 cold-start frame
// with a footer row the composer predicate does not know (a future layout,
// like the shortcut-only row of #3307 and the truncated row of #3338 were),
// and reports OSC 7501 the way the recorded 0.214.1 does: `idle` once the
// composer takes input, then `working` → `done` for each submitted turn.
// Before OSC 7501 was parsed for traex this frame held the first prompt until
// the 90s hard timeout; a CLI version below 0.214.1 still does.
const RULE = '─'.repeat(58);
const UNKNOWN_FOOTER = '  ⓘ Plan mode · new footer layout';
const FRAME = ['  █ ◆ ◆ █  TRAE CLI (v0.214.1)', '  /tmp/repo', '  permissions: YOLO mode', RULE, '❯ Ask TRAE CLI to do anything', RULE, UNKNOWN_FOOTER];
const CUSTOM_STATUS_FOOTER = '  ✻ prompt-builtin.py · custom status line · no native context cells';
const customStatusFrame = (cols: number) => [
  '  █ ◆ ◆ █  TRAE CLI (v0.216.0)',
  '  /tmp/repo',
  '  ▍ earlier native request',
  '  Worked for 2s',
  '─'.repeat(cols),
  '❯ Ask TRAE CLI to do anything',
  '─'.repeat(cols),
  CUSTOM_STATUS_FOOTER,
];
const redraw = (rows: string[]) => '\x1b[2J\x1b[H' + rows.map((row, index) => `\x1b[${index + 1};1H${row}`).join('');
const report = (state: string) => `\x1b]7501;state=${state}:app=traecli\x1b\\`;

// Recorded traecli 0.214.1 resuming a session another process holds: the
// idle report and the session-lock page arrive in one output burst.
type Item = [number, 'out' | 'write' | 'key', string];
const { recordings } = JSON.parse(readFileSync(new URL('./fixtures/program-status/codex-traex-osc7501.json', import.meta.url), 'utf8')) as {
  recordings: Array<{ cli: string; version: string; scenario: string; items: Item[] }>;
};
const LOCK_OUTPUT = recordings.find(r => r.cli === 'traex' && r.version === '0.214.1' && r.scenario === 'resume-session-lock')!
  .items.filter(([, kind]) => kind === 'out').map(([t, , data]) => [t, data] as const);

const tmuxAvailable = probeTmuxFunctional().ok;
const cases = [
  // 0.214.1 reports: the first prompt goes in on screen quiescence.
  { cliVersion: '0.214.1\ninstallation: internal', reports: true, released: true },
  // A release before the gate: same frame, reports ignored → held as before.
  { cliVersion: '0.213.1', reports: true, released: false },
  // Reports missing despite a new version (e.g. a wrapper that eats them).
  { cliVersion: '0.214.1', reports: false, released: false },
] as const;

for (const backendType of ['tmux'] as const) {
  for (const c of cases) {
    it.skipIf(backendType === 'tmux' && !tmuxAvailable)(
      `TraeX ${backendType} cliVersion=${JSON.stringify(c.cliVersion.split('\n')[0])} reports=${c.reports}: unknown footer ${c.released ? 'released by the startup idle report' : 'stays held'}`,
      () => runScenario(backendType, c),
      SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000,
    );
  }
  // The idle report says no turn is running, not that the composer is on
  // screen. On the lock page the session must stay not-ready: a prompt_ready
  // there makes the daemon resolve the lock card raised for the held message
  // and drop its Retry key, leaving the message queued with nothing to press.
  it.skipIf(backendType === 'tmux' && !tmuxAvailable)(
    `TraeX ${backendType} 0.214.1: the idle reported with the session-lock page does not make the session ready`,
    () => runLockPage(backendType),
    SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000,
  );
}

it.skipIf(!tmuxAvailable)(
  'TraeX tmux cold resume: custom statusline recovers from the real viewport after a writable Web resize',
  async () => {
    expect(traexRestoredComposerReady(customStatusFrame(211).join('\n'), { resumedSession: true })).toBe(false);
    const fake = ({ doneFile }: FakePaths) => `
// Build each row at the actual pane width so a stale 160-col worker renderer
// wraps the 211-col redraw while capture-pane keeps the native 211-col rows.
function draw() {
  const cols = process.stdout.columns || 160;
  const rows = ${JSON.stringify(customStatusFrame(1))}.map((row, index) =>
    index === 4 || index === 6 ? '─'.repeat(cols) : row);
  process.stdout.write(${JSON.stringify(redraw([]))} + rows.map((row, index) =>
    '\\x1b[' + (index + 1) + ';1H' + row).join(''));
}
draw();
for (const delay of [200, 500]) setTimeout(draw, delay);
process.stdout.on('resize', () => {
  fs.appendFileSync(${JSON.stringify(doneFile)}, 'r');
  draw();
  process.stdout.write(${JSON.stringify(report('idle'))});
});
`;
    await withTraexWorker('tmux', '0.216.0', fake, async ({ messages, logs, pasted, doneFile, waitFor }) => {
      await new Promise(resolveWait => setTimeout(resolveWait, 800));
      expect(pasted(), logs.join('')).not.toContain('first-traex-input');
      await waitFor(() => messages.some(message => message.type === 'ready'), 'writable Web terminal');
      const ready = messages.find(message => message.type === 'ready') as Extract<WorkerToDaemon, { type: 'ready' }>;
      const web = new WebSocket(`ws://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`);
      try {
        await new Promise<void>((resolveOpen, rejectOpen) => {
          web.once('open', resolveOpen);
          web.once('error', rejectOpen);
        });
        web.send(JSON.stringify({ type: 'resize', cols: 211, rows: 45 }));
        await waitFor(() => existsSync(doneFile), 'fake TraeX observed the tmux resize');
        await waitFor(
          () => pasted().includes('first-traex-input'),
          'custom statusline admitted from the resized native tmux viewport',
          10_000,
        );
        expect(pasted().match(/first-traex-input/g)).toHaveLength(1);
      } finally {
        web.terminate();
      }
    }, {
      resume: true,
      env: {
        BOTMUX_TEST_IDLE_QUIESCENCE_MS: '300',
        BOTMUX_TEST_IDLE_SPINNER_GUARD_MS: '400',
        BOTMUX_TEST_TRAEX_FIRST_PROMPT_FAST_POLL_MS: '100',
        BOTMUX_TEST_SCREEN_UPDATE_INTERVAL_MS: '100',
      },
    });
  },
  SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000,
);

it.skipIf(!tmuxAvailable)(
  'TraeX tmux hard timeout: a completed manual Web turn releases external idle and flushes the queued IM once',
  async () => {
    const fake = ({ rolloutFd }: FakePaths) => `
const draw = () => process.stdout.write(${JSON.stringify(redraw(customStatusFrame(160)))});
draw();
let buffered = '', turn = 0;
process.stdin.on('data', chunk => {
  buffered += chunk.toString();
  while (true) {
    const match = buffered.match(/\\x1b\\[200~([\\s\\S]*?)\\x1b\\[201~[^\\x1b]*\\r/);
    if (!match) break;
    buffered = buffered.slice(match.index + match[0].length);
    const text = match[1];
    const nativeTurn = 'native-manual-' + (++turn);
    process.stdout.write('\\x1b[2J\\x1b[H◆ Working… (1s • esc to interrupt)');
    setTimeout(() => {
      fs.writeSync(${rolloutFd}, JSON.stringify({type:'event_msg', payload:{type:'user_message', message:text, turn_id:nativeTurn, images:[], local_images:[]}})+'\\n');
      fs.writeSync(${rolloutFd}, JSON.stringify({type:'response_item', payload:{type:'message', role:'assistant', phase:'final_answer', content:[{type:'output_text', text:'manual answer'}]}})+'\\n');
      fs.writeSync(${rolloutFd}, JSON.stringify({type:'event_msg', payload:{type:'task_complete', turn_id:nativeTurn, last_agent_message:'manual answer'}})+'\\n');
      // Deliberately no OSC idle/done: the structured native terminal must be
      // the evidence that releases startup admission on this custom footer.
      draw();
    }, 200);
  }
});
`;
    await withTraexWorker('tmux', '0.216.0', fake, async ({ messages, logs, pasted, waitFor }) => {
      await waitFor(
        () => messages.some(message => message.type === 'user_notify'
          && message.message.includes('首次输入超过')),
        'TraeX startup hard-timeout notice',
        10_000,
      );
      expect(pasted(), logs.join('')).not.toContain('first-traex-input');
      const ready = messages.find(message => message.type === 'ready') as Extract<WorkerToDaemon, { type: 'ready' }>;
      const web = new WebSocket(`ws://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`);
      try {
        await new Promise<void>((resolveOpen, rejectOpen) => {
          web.once('open', resolveOpen);
          web.once('error', rejectOpen);
        });
        web.send(JSON.stringify({ type: 'input', data: '\x1b[200~manual-web-turn\x1b[201~\r' }));
        await waitFor(
          () => logs.join('').includes('Prompt detected (idle) source=external'),
          'structured manual-turn completion produced external idle',
        );
        await waitFor(
          () => pasted().includes('first-traex-input'),
          'queued IM flushed after the completed native Web turn',
          10_000,
        );
        expect(pasted().match(/manual-web-turn/g)).toHaveLength(1);
        expect(pasted().match(/first-traex-input/g)).toHaveLength(1);
      } finally {
        web.terminate();
      }
    }, {
      resume: true,
      env: {
        BOTMUX_TEST_FIRST_PROMPT_TIMEOUT_MS: '300',
        BOTMUX_TEST_FIRST_PROMPT_HARD_TIMEOUT_MS: '1200',
        BOTMUX_TEST_IDLE_QUIESCENCE_MS: '300',
        BOTMUX_TEST_IDLE_SPINNER_GUARD_MS: '400',
        BOTMUX_TEST_TRAEX_FIRST_PROMPT_FAST_POLL_MS: '100',
      },
    });
  },
  SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000,
);

it.skipIf(!tmuxAvailable)(
  'TraeX tmux hard timeout: native completion keeps queued IM behind an unsubmitted custom-footer draft',
  async () => {
    const emptyFrame = redraw(customStatusFrame(160));
    const draftFrame = redraw(customStatusFrame(160).map((row, index) =>
      index === 5 ? '❯ hold-the-human-draft' : row));
    const fake = ({ history, doneFile, nativeId, rolloutFd }: FakePaths) => `
const emptyFrame = ${JSON.stringify(emptyFrame)};
const draftFrame = ${JSON.stringify(draftFrame)};
const draw = () => process.stdout.write(draft ? draftFrame : emptyFrame);
let buffered = '', draft = '';
process.stdout.write('\\x1b[?2004h');
draw();
process.stdin.on('data', chunk => {
  buffered += chunk.toString();
  // A real Web-terminal keystroke updates the composer without submitting it.
  if (buffered === 'hold-the-human-draft') {
    draft = buffered;
    buffered = '';
    draw();
    return;
  }
  // Backspace is the human clearing their own unfinished draft. PTY chunking
  // may split the key run, so consume however many arrived in this chunk.
  if (draft && /^\\x7f+$/.test(buffered)) {
    draft = draft.slice(buffered.length);
    buffered = '';
    draw();
    return;
  }
  while (true) {
    const match = buffered.match(/\\x1b\\[200~([\\s\\S]*?)\\x1b\\[201~[^\\x1b]*\\r/);
    if (!match) break;
    buffered = buffered.slice(match.index + match[0].length);
    // Bracketed paste appends to an existing native composer; it never replaces it.
    const text = draft + match[1];
    draft = '';
    fs.appendFileSync(${JSON.stringify(history)}, JSON.stringify({session_id:${JSON.stringify(nativeId)}, text, ts:Date.now()/1000})+'\\n');
    if (text === 'manual-web-turn') {
      fs.appendFileSync(${JSON.stringify(doneFile)}, 's');
      process.stdout.write('\\x1b[2J\\x1b[H◆ Working… (1s • esc to interrupt)');
      setTimeout(() => {
        fs.writeSync(${rolloutFd}, JSON.stringify({type:'event_msg', payload:{type:'user_message', message:text, turn_id:'native-manual', images:[], local_images:[]}})+'\\n');
        fs.writeSync(${rolloutFd}, JSON.stringify({type:'response_item', payload:{type:'message', role:'assistant', phase:'final_answer', content:[{type:'output_text', text:'manual answer'}]}})+'\\n');
        fs.writeSync(${rolloutFd}, JSON.stringify({type:'event_msg', payload:{type:'task_complete', turn_id:'native-manual', last_agent_message:'manual answer'}})+'\\n');
        // No OSC idle/done. The transcript terminal is the only completion evidence,
        // and the human draft typed during the turn remains on the custom footer.
        draw();
      }, 800);
    }
  }
});
`;
    await withTraexWorker('tmux', '0.216.0', fake, async ({ messages, logs, pasted, doneFile, submittedTexts, waitFor }) => {
      await waitFor(
        () => messages.some(message => message.type === 'user_notify'
          && message.message.includes('首次输入超过')),
        'TraeX startup hard-timeout notice',
        10_000,
      );
      expect(pasted(), logs.join('')).not.toContain('first-traex-input');
      const ready = messages.find(message => message.type === 'ready') as Extract<WorkerToDaemon, { type: 'ready' }>;
      const web = new WebSocket(`ws://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`);
      try {
        await new Promise<void>((resolveOpen, rejectOpen) => {
          web.once('open', resolveOpen);
          web.once('error', rejectOpen);
        });
        web.send(JSON.stringify({ type: 'input', data: '\x1b[200~manual-web-turn\x1b[201~\r' }));
        await waitFor(() => existsSync(doneFile), 'manual native turn started');
        web.send(JSON.stringify({ type: 'input', data: 'hold-the-human-draft' }));
        await waitFor(
          () => logs.join('').includes('Prompt detected (idle) source=external'),
          'structured manual-turn completion produced external idle',
        );
        // Completion alone is not permission to paste into the draft. Cross the
        // 5s native-viewport recheck as well as the immediate Web-settle paths:
        // none may time the human's unsubmitted draft out into a merged delivery.
        await new Promise(resolveWait => setTimeout(resolveWait, 6_000));
        expect(pasted(), logs.join('')).not.toContain('first-traex-input');

        // Once the human clears the draft, the same queued IM must recover without
        // another native turn, timeout, duplicate paste, or manual daemon action.
        web.send(JSON.stringify({ type: 'input', data: '\x7f'.repeat('hold-the-human-draft'.length) }));
        await waitFor(
          () => submittedTexts().length === 2 && /^first-traex-input(?:\r|\n|$)/.test(submittedTexts()[1] ?? ''),
          'queued IM admitted after the custom-footer draft was cleared',
          12_000,
        );
        expect(submittedTexts()).toHaveLength(2);
        expect(submittedTexts()[0]).toBe('manual-web-turn');
        expect(submittedTexts()[1]).toMatch(/^first-traex-input(?:\r|\n|$)/);
      } finally {
        web.terminate();
      }
    }, {
      resume: true,
      env: {
        BOTMUX_TEST_FIRST_PROMPT_TIMEOUT_MS: '300',
        BOTMUX_TEST_FIRST_PROMPT_HARD_TIMEOUT_MS: '1200',
        BOTMUX_TEST_IDLE_QUIESCENCE_MS: '300',
        BOTMUX_TEST_IDLE_SPINNER_GUARD_MS: '400',
        BOTMUX_TEST_TRAEX_FIRST_PROMPT_FAST_POLL_MS: '100',
        BOTMUX_TEST_SCREEN_UPDATE_INTERVAL_MS: '100',
      },
    });
  },
  SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000,
);

for (const inputChannel of ['web', 'direct-tmux'] as const) {
it.skipIf(!tmuxAvailable)(
  `TraeX tmux hard timeout: a ${inputChannel} draft inside the adapter picker capture revokes first-write admission`,
  async () => {
    const wrapperRoot = mkdtempSync('/tmp/bmx-traex-capture-gate-');
    const wrapper = join(wrapperRoot, 'tmux');
    const realTmux = realTmuxBinary();
    if (!realTmux) throw new Error('real tmux is required for the capture gate');
    const gate = join(wrapperRoot, 'enabled');
    const captureLog = join(wrapperRoot, 'captures');
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    writeFileSync(wrapper, `#!/bin/sh
if [ -f ${quote(gate)} ]; then
  case " $* " in
    *" capture-pane "*)
      printf 'capture\\n' >> ${quote(captureLog)}
      sleep 0.75
      ;;
  esac
fi
if [ "\${BOTMUX_TEST_TMUX_WRAPPER_ACTIVE:-}" = ${quote(wrapper)} ]; then
  echo 'recursive TraeX tmux wrapper refused' >&2
  exit 97
fi
BOTMUX_TEST_TMUX_WRAPPER_ACTIVE=${quote(wrapper)}
export BOTMUX_TEST_TMUX_WRAPPER_ACTIVE
exec ${quote(realTmux)} "$@"
`);
    chmodSync(wrapper, 0o755);
    const emptyFrame = redraw(customStatusFrame(160));
    const draftFrame = redraw(customStatusFrame(160).map((row, index) =>
      index === 5 ? '❯ late-human-draft' : row));
    const fake = ({ history, nativeId, rolloutFd }: FakePaths) => `
const emptyFrame = ${JSON.stringify(emptyFrame)};
const draftFrame = ${JSON.stringify(draftFrame)};
const draw = () => process.stdout.write(draft ? draftFrame : emptyFrame);
let buffered = '', draft = '';
process.stdout.write('\\x1b[?2004h');
draw();
process.stdin.on('data', chunk => {
  buffered += chunk.toString();
  if (buffered === 'late-human-draft') {
    draft = buffered;
    buffered = '';
    draw();
    return;
  }
  if (draft && /^\\x7f+$/.test(buffered)) {
    draft = draft.slice(buffered.length);
    buffered = '';
    draw();
    return;
  }
  while (true) {
    const match = buffered.match(/\\x1b\\[200~([\\s\\S]*?)\\x1b\\[201~[^\\x1b]*\\r/);
    if (!match) break;
    buffered = buffered.slice(match.index + match[0].length);
    const text = draft + match[1];
    draft = '';
    fs.appendFileSync(${JSON.stringify(history)}, JSON.stringify({session_id:${JSON.stringify(nativeId)}, text, ts:Date.now()/1000})+'\\n');
    if (text === 'manual-web-turn') {
      process.stdout.write('\\x1b[2J\\x1b[H◆ Working… (1s • esc to interrupt)');
      setTimeout(() => {
        fs.writeSync(${rolloutFd}, JSON.stringify({type:'event_msg', payload:{type:'user_message', message:text, turn_id:'native-manual', images:[], local_images:[]}})+'\\n');
        fs.writeSync(${rolloutFd}, JSON.stringify({type:'response_item', payload:{type:'message', role:'assistant', phase:'final_answer', content:[{type:'output_text', text:'manual answer'}]}})+'\\n');
        fs.writeSync(${rolloutFd}, JSON.stringify({type:'event_msg', payload:{type:'task_complete', turn_id:'native-manual', last_agent_message:'manual answer'}})+'\\n');
        draw();
      }, 200);
    }
  }
});
`;
    try {
      await withTraexWorker('tmux', '0.216.0', fake, async ({ messages, logs, pasted, submittedTexts, directInput, waitFor }) => {
        await waitFor(
          () => messages.some(message => message.type === 'user_notify'
            && message.message.includes('首次输入超过')),
          'TraeX startup hard-timeout notice',
          10_000,
        );
        writeFileSync(gate, '');
        const ready = messages.find(message => message.type === 'ready') as Extract<WorkerToDaemon, { type: 'ready' }>;
        const web = new WebSocket(`ws://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`);
        try {
          await new Promise<void>((resolveOpen, rejectOpen) => {
            web.once('open', resolveOpen);
            web.once('error', rejectOpen);
          });
          const messageBaseline = messages.length;
          const unexpectedFailureEvents = () => messages.slice(messageBaseline).filter(message =>
            ['turn_input_rejected', 'turn_terminal'].includes(message.type)
            || (message.type === 'user_notify'
              && (inputChannel === 'web' || message.message.includes('没有安全写入'))));
          web.send(JSON.stringify({ type: 'input', data: '\x1b[200~manual-web-turn\x1b[201~\r' }));
          await waitFor(
            () => logs.join('').includes('Prompt detected (idle) source=external'),
            'structured manual-turn completion produced external idle',
          );
          await waitFor(
            () => logs.join('').includes('TraeX first-input adapter precheck started'),
            'queued IM reached the adapter pre-write capture',
            12_000,
          );
          if (inputChannel === 'web') {
            web.send(JSON.stringify({ type: 'input', data: 'late-human-draft' }));
          } else {
            directInput('late-human-draft');
          }
          await waitFor(() => pasted().includes('late-human-draft'), 'late human draft reached the real pane');
          await new Promise(resolveWait => setTimeout(resolveWait, 6_000));
          expect(existsSync(captureLog) ? readFileSync(captureLog, 'utf8') : '', logs.join('')).toContain('capture');
          expect(submittedTexts(), logs.join('')).toEqual(['manual-web-turn']);
          expect(pasted(), logs.join('')).not.toContain('first-traex-input');
          expect(unexpectedFailureEvents(), logs.join('')).toEqual([]);

          // The slow capture has already proved that a draft observed during
          // the picker capture revokes admission. Do not keep injecting that
          // artificial 750ms delay into the recovery phase being measured here.
          rmSync(gate, { force: true });
          if (inputChannel === 'web') {
            web.send(JSON.stringify({ type: 'input', data: '\x7f'.repeat('late-human-draft'.length) }));
          } else {
            directInput('\x7f'.repeat('late-human-draft'.length));
          }
          await waitFor(
            () => submittedTexts().length === 2 && /^first-traex-input(?:\r|\n|$)/.test(submittedTexts()[1] ?? ''),
            'queued IM recovered after the late draft was cleared',
            15_000,
          );
          expect(submittedTexts()).toHaveLength(2);
          expect(unexpectedFailureEvents(), logs.join('')).toEqual([]);
        } finally {
          web.terminate();
        }
      }, {
        resume: true,
        env: {
          PATH: `${wrapperRoot}:${process.env.PATH ?? ''}`,
          BOTMUX_TEST_FIRST_PROMPT_TIMEOUT_MS: '300',
          BOTMUX_TEST_FIRST_PROMPT_HARD_TIMEOUT_MS: '1200',
          BOTMUX_TEST_IDLE_QUIESCENCE_MS: '300',
          BOTMUX_TEST_IDLE_SPINNER_GUARD_MS: '400',
          BOTMUX_TEST_TRAEX_FIRST_PROMPT_FAST_POLL_MS: '100',
          BOTMUX_TEST_SCREEN_UPDATE_INTERVAL_MS: '100',
        },
      });
    } finally {
      rmSync(wrapperRoot, { recursive: true, force: true });
    }
  },
  SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000,
);
}

interface FakePaths {
  inputFile: string;
  history: string;
  doneFile: string;
  nativeId: string;
  rolloutFd: string;
  gateFile: string;
  reportFile: string;
}

interface Harness {
  messages: WorkerToDaemon[];
  logs: string[];
  pasted: () => string;
  submittedTexts: () => string[];
  directInput: (text: string) => void;
  doneFile: string;
  reportFile: string;
  send: (message: DaemonToWorker) => void;
  waitFor: (predicate: () => boolean, description: string, timeoutMs?: number) => Promise<void>;
}

/** Wait until the worker's private tmux pane has a pipe-pane subscription.
 *  tmux pipe-pane only streams bytes emitted after attachment; the fake CLI
 *  therefore starts behind a release file, making subscribe-before-output
 *  deterministic instead of relying on the 800ms report delay. */
async function waitForTmuxPipeAttached(env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<void> {
  const socketArgs = tmuxSocketArgs(preferredManagedTmuxSocket(env));
  const deadline = Date.now() + timeoutMs;
  let output = '';
  while (Date.now() < deadline) {
    try {
      const callTimeoutMs = Math.max(1, Math.min(5_000, deadline - Date.now()));
      output = execFileSync('tmux', [
        ...socketArgs, 'list-panes', '-a', '-F', '#{pane_pipe}',
      ], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: callTimeoutMs,
        killSignal: 'SIGKILL',
      });
      if (output.split(/\r?\n/).some(line => line.trim() === '1')) return;
    } catch (error) {
      output = error instanceof Error ? error.message : String(error);
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  throw new Error(`timed out waiting for tmux pipe-pane attachment\n${output}`);
}

/** A real worker on a fake traecli. `body` is the fake's script after a
 *  common prologue that opens the rollout (as `fd`), writes its session_meta,
 *  puts stdin in raw mode and appends every byte the worker types to
 *  `inputFile`. */
async function withTraexWorker(
  backendType: 'tmux',
  cliVersion: string,
  body: (paths: FakePaths) => string,
  run: (h: Harness) => Promise<void>,
  opts: { resume?: boolean; env?: NodeJS.ProcessEnv; gateOutput?: boolean } = {},
): Promise<void> {
  const root = mkdtempSync('/tmp/bmx-traex-osc7501-');
  const sessionId = randomUUID();
  const nativeId = randomUUID();
  const dataDir = join(root, 'data');
  const traeHome = join(root, '.trae');
  const sessionsDir = join(traeHome, 'cli', 'sessions', '2026', '11', '12');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  const rollout = join(sessionsDir, `rollout-2026-11-12T00-00-00-${nativeId}.jsonl`);
  const history = join(traeHome, 'cli', 'history.jsonl');
  const inputFile = join(root, 'input');
  const pidFile = join(root, 'pid');
  const fakeCli = join(root, 'traex');
  const doneFile = join(root, 'done');
  const gateFile = join(root, 'startup-gate');
  const reportFile = join(root, 'startup-report');
  writeFileSync(history, '');
  writeFileSync(fakeCli, [
    '#!/usr/bin/env node',
    `const fs = require('node:fs');`,
    `const fd = fs.openSync(${JSON.stringify(rollout)}, 'a');`,
    `fs.writeSync(fd, JSON.stringify({type:'session_meta', payload:{id:${JSON.stringify(nativeId)}, cwd:process.cwd()}})+'\\n');`,
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    'process.stdin.setRawMode(true);',
    `process.stdin.on('data', chunk => fs.appendFileSync(${JSON.stringify(inputFile)}, chunk));`,
    ...(opts.gateOutput ? [`while (!fs.existsSync(${JSON.stringify(gateFile)})) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
}`] : []),
    body({ inputFile, history, doneFile, nativeId, rolloutFd: 'fd', gateFile, reportFile }),
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'));
  chmodSync(fakeCli, 0o755);
  const env = privateTmuxEnv(root, {
    HOME: root, TRAE_HOME: traeHome, SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId,
    CLI_EXTRA_ARGS: '', LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'test',
    ...opts.env,
  });
  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  let child: ChildProcess | undefined;
  const pasted = () => (existsSync(inputFile) ? readFileSync(inputFile, 'utf8') : '');
  const submittedTexts = () => readFileSync(history, 'utf8').split('\n').filter(Boolean)
    .map(line => (JSON.parse(line) as { text: string }).text);
  const directInput = (text: string) => {
    const socket = tmuxSocketArgs(preferredManagedTmuxSocket(env));
    const panes = execFileSync('tmux', [...socket, 'list-panes', '-a', '-F', '#{pane_id}'], {
      env, encoding: 'utf8',
    }).trim().split('\n').filter(Boolean);
    if (panes.length !== 1) throw new Error(`expected one private fake TraeX pane, got ${panes.join(',')}`);
    const keys = /^\x7f+$/.test(text) ? Array.from(text, () => 'BSpace') : ['-l', text];
    execFileSync('tmux', [...socket, 'send-keys', '-t', panes[0]!, ...keys], { env, stdio: 'ignore' });
  };
  const waitFor = async (predicate: () => boolean, description: string, timeoutMs = 15_000) => {
    const until = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() >= until || child?.exitCode != null) throw new Error(`${description}\n${logs.join('')}`);
      await new Promise(r => setTimeout(r, 25));
    }
  };
  try {
    const options = { cwd: resolve('.'), env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] as any };
    // A source worker's deadlines start once its modules are loaded: the first
    // worker of a Bun-leg file compiles cold (fresh TMPDIR), which took 7–8s of
    // the 10s first-input budget on CI. The compiled worker has no such phase.
    let source: LoadingSourceWorker | undefined;
    if (process.env.BOTMUX_TEST_WORKER_BINARY) {
      child = spawn(process.env.BOTMUX_TEST_WORKER_BINARY, ['__worker'], options);
    } else {
      source = spawnLoadedSourceWorker(options);
      child = source.child;
    }
    child.on('message', message => messages.push(message as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));
    await source?.loaded.catch((error: Error) => { throw new Error(`${error.message}\n${logs.join('')}`); });
    const send = (message: DaemonToWorker) => { child!.send(message); };
    send({
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_test',
      workingDir: dataDir, cliId: 'traex', cliPathOverride: fakeCli, backendType,
      cliVersion,
      ...(opts.resume ? { resume: true, cliSessionId: nativeId } : {}),
      prompt: 'first-traex-input', turnId: 'om_first',
      larkAppId: 'app_test', larkAppSecret: 'test',
    });
    if (opts.gateOutput) {
      await waitForTmuxPipeAttached(env);
      writeFileSync(gateFile, 'go');
    }
    await run({ messages, logs, pasted, submittedTexts, directInput, doneFile, reportFile, send, waitFor });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(r => child!.once('exit', () => r()));
      child.kill('SIGKILL');
      await Promise.race([exited, new Promise(r => setTimeout(r, 2_000))]);
    }
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* exited */ }
    }
    if (backendType === 'tmux') {
      try {
        execFileSync('tmux', [...tmuxSocketArgs(preferredManagedTmuxSocket(env)), 'kill-server'], { env, stdio: 'ignore' });
      } catch { /* exited */ }
    }
    rmSync(root, { recursive: true, force: true });
  }
}

async function runScenario(backendType: 'tmux', c: typeof cases[number]): Promise<void> {
  const fastStartupEnv = {
    BOTMUX_TEST_IDLE_QUIESCENCE_MS: '300',
    BOTMUX_TEST_IDLE_SPINNER_GUARD_MS: '400',
    BOTMUX_TEST_TRAEX_FIRST_PROMPT_FAST_POLL_MS: '100',
    BOTMUX_TEST_SCREEN_UPDATE_INTERVAL_MS: '100',
  };
  // The predicate really does not know this footer (else the test proves nothing).
  expect(traexRestoredComposerReady(FRAME.join('\n'))).toBe(false);
  const fake = ({ inputFile, history, doneFile, nativeId, rolloutFd, reportFile }: FakePaths) => `
const reports = ${JSON.stringify(c.reports)};
const report = s => reports ? ${JSON.stringify(report('STATE'))}.replace('STATE', s) : '';
const frame = ${JSON.stringify(redraw(FRAME))};
process.stdout.write('\\x1b[?2004h' + frame);
// Redraw as the recorded 0.214.1 does, then report idle and go silent, as
// the recorded 0.214.1 does once its composer takes input. The harness gate
// below has already guaranteed that pipe-pane was attached before this starts.
for (const d of [200, 500]) setTimeout(() => process.stdout.write(frame), d);
setTimeout(() => {
  process.stdout.write(report('idle'));
  fs.appendFileSync(${JSON.stringify(reportFile)}, 'idle\\n');
}, 800);
let turns = 0;
process.stdin.on('data', () => {
  const input = fs.readFileSync(${JSON.stringify(inputFile)}, 'utf8');
  // Every paste followed by its Enter is one submitted turn.
  const submitted = [...input.matchAll(/\\x1b\\[200~([\\s\\S]*?)\\x1b\\[201~[^\\x1b]*\\r/g)];
  while (submitted.length > turns) {
    const text = submitted[turns][1];
    turns++;
    fs.appendFileSync(${JSON.stringify(history)}, JSON.stringify({session_id:${JSON.stringify(nativeId)}, text, ts:Date.now()/1000})+'\\n');
    process.stdout.write(report('idle') + report('working') + ${JSON.stringify('\r\n◆ Working… (0s • esc to interrupt)')});
    const turn = turns;
    setTimeout(() => {
      fs.writeSync(${rolloutFd}, JSON.stringify({type:'event_msg', payload:{type:'user_message', message:text, images:[], local_images:[]}})+'\\n');
      fs.writeSync(${rolloutFd}, JSON.stringify({type:'response_item', payload:{type:'message', role:'assistant', phase:'final_answer', content:[{type:'output_text', text:'reply ' + turn}]}})+'\\n');
      fs.writeSync(${rolloutFd}, JSON.stringify({type:'event_msg', payload:{type:'task_complete', turn_id:'t' + turn, last_agent_message:'reply ' + turn}})+'\\n');
      fs.appendFileSync(${JSON.stringify(doneFile)}, 'd');
      process.stdout.write(report('done') + frame);
    }, 600);
  }
});
`;
  await withTraexWorker(backendType, c.cliVersion, fake, async ({ messages, logs, pasted, doneFile, reportFile, send, waitFor }) => {
    if (!c.released) {
      // Past screen quiescence and the spinner guard, well short of the 90s
      // hard cap: the old behaviour keeps the input queued.
      await new Promise(r => setTimeout(r, 9_000));
      expect(pasted(), logs.join('')).not.toContain('first-traex-input');
      expect(messages.some(m => m.type === 'prompt_ready')).toBe(false);
      if (c.reports) expect(logs.join('')).toContain('reports not parsed');
      return;
    }
    // The fake is released only after pipe-pane is attached. Wait for its
    // report marker, then measure admission latency from the report itself;
    // worker spawn and CLI cold start are not part of that functional budget.
    await waitFor(() => existsSync(reportFile), 'fake emitted the startup idle report', 30_000);
    // Well before the 15s soft timeout, let alone the 90s hard cap.
    await waitFor(() => /first-traex-input\x1b\[201~[^\x1b]*\r/.test(pasted()), 'first input written on the startup idle report', 10_000);
    expect(logs.join('')).not.toContain('First prompt hard timeout');
    await waitFor(() => existsSync(doneFile), 'first turn done');
    // A second turn rides on its own working → done.
    send({ type: 'message', content: 'second-traex-input', turnId: 'om_second' });
    await waitFor(() => /second-traex-input\x1b\[201~[^\x1b]*\r/.test(pasted()), `second paste + Enter\n${JSON.stringify(pasted())}`);
    await waitFor(() => existsSync(doneFile) && readFileSync(doneFile, 'utf8').length === 2, 'second turn done');
    expect(pasted().match(/first-traex-input/g)).toHaveLength(1);
    expect(pasted().match(/second-traex-input/g), JSON.stringify(pasted())).toHaveLength(1);
  }, { gateOutput: c.released, env: c.released ? fastStartupEnv : undefined });
}

async function runLockPage(backendType: 'tmux'): Promise<void> {
  // The recorded burst really carries the idle report ahead of the page.
  const burst = LOCK_OUTPUT.find(([, data]) => data.includes('This conversation is open in another app'))![1];
  expect(burst.indexOf('\x1b]7501;state=idle')).toBeGreaterThanOrEqual(0);
  expect(burst.indexOf('\x1b]7501;state=idle')).toBeLessThan(burst.indexOf('This conversation is open in another app'));
  // Replay the recorded output on its own clock; the page then stays put.
  const fake = () => `
for (const [t, data] of ${JSON.stringify(LOCK_OUTPUT)}) setTimeout(() => process.stdout.write(data), t);
`;
  await withTraexWorker(backendType, '0.214.1', fake, async ({ messages, logs, pasted, waitFor }) => {
    // The held message raises the lock card...
    await waitFor(
      () => messages.some(m => m.type === 'stuck_warning' && m.reason === 'input_held' && m.matchedPattern === 'session lock'),
      'lock card for the held first message',
    );
    // ...and nothing retires it: past screen quiescence, the spinner guard and
    // the viewport poller's rechecks, the session is still not ready.
    await new Promise(r => setTimeout(r, 7_000));
    expect(messages.filter(m => m.type === 'prompt_ready'), logs.join('')).toEqual([]);
    expect(pasted()).not.toContain('first-traex-input');
  });
}
