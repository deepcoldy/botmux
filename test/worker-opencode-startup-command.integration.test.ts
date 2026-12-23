import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { killPrivateTmuxServer } from '../scripts/test-process-reaper.mjs';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import type { DaemonToWorker } from '../src/types.js';
import { killProcessTree } from './helpers/process-tree.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { readJsonLines } from './helpers/read-json-lines.js';
import { spawnLoadedSourceWorker } from './helpers/source-worker-boot.js';

// `expect.poll` is vitest-only (Bun 1.4 has no such matcher) and the Bun-leg
// selector guard bans it across the whole suite (test/bun-runner-selectors.test.ts).
// Same 100ms cadence and bounded deadline as vitest's expect.poll.
async function pollUntil<T>(read: () => T | false | undefined, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    last = read();
    if (last) return last as T;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

it.skipIf(!probeTmuxFunctional().ok)('keeps the OpenCode startup command and first message in order across a blank startup screen', async () => {
  const root = mkdtempSync('/tmp/bmx-oc-commands-');
  const data = join(root, 'data');
  mkdirSync(data);
  const fakeCli = join(root, 'opencode');
  const release = join(root, 'draw-composer');
  const journal = join(root, 'input.jsonl');
  const sessionId = randomUUID();
  writeFileSync(fakeCli, `#!/usr/bin/env node
const fs = require('node:fs');
let drawn = false;
let draft = '';
const record = (kind, text) => fs.appendFileSync(${JSON.stringify(journal)}, JSON.stringify({kind, text}) + '\\n');
const draw = () => process.stdout.write('\\x1b[2J\\x1b[H   ┃  Ask anything…\\r\\n   ╹▀▀▀▀▀▀▀▀▀▀▀▀\\r\\n');
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(release)})) { drawn = true; draw(); clearInterval(timer); }
}, 20);
process.stdin.setRawMode(true);
process.stdin.on('data', chunk => {
  const value = chunk.toString().replace(/\\x1b\\[20[01]~/g, '');
  if (!drawn) { record('lost', value); return; }
  for (const char of value) {
    if (char === '\\r' || char === '\\n') {
      if (draft) record('submit', draft);
      draft = '';
      setTimeout(draw, 120);
    } else draft += char;
  }
});
`, { mode: 0o755 });
  const { child, loaded } = spawnLoadedSourceWorker({
    cwd: resolve('.'), env: privateTmuxEnv(root, { SESSION_DATA_DIR: data, BOTMUX_SESSION_ID: sessionId, XDG_DATA_HOME: root }),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let log = '';
  child.stdout?.on('data', slice => { log += slice; });
  child.stderr?.on('data', slice => { log += slice; });
  const events = () => readJsonLines<{ kind: string; text: string }>(journal);
  try {
    await loaded;
    child.send({
      type: 'init', sessionId, chatId: 'oc_fixture', rootMessageId: 'om_root',
      larkAppId: 'app_test', larkAppSecret: 'test', workingDir: root,
      cliId: 'opencode', cliPathOverride: fakeCli, backendType: 'tmux',
      startupCommands: ['/models'], prompt: 'fixture first input', turnId: 'om_first',
    } satisfies DaemonToWorker);
    await pollUntil(() => log.includes('Running 1 startup command'), 30_000, 'startup log line');
    // Keep the composer blank beyond the ordinary first-write gate.
    await new Promise(done => setTimeout(done, 800));
    writeFileSync(release, '');
    expect(events().filter(e => e.kind === 'lost')).toEqual([]);
    const submitted = await pollUntil(
      () => {
        const texts = events().filter(e => e.kind === 'submit').map(e => e.text);
        return texts.length === 2 ? texts : undefined;
      },
      20_000,
      'two submitted commands',
    );
    expect(submitted).toEqual(['/models', 'fixture first input']);
  } finally {
    await killProcessTree(child);
    killPrivateTmuxServer('tmux', join(root, `tmux-${process.getuid?.() ?? 0}`, 'default'), { env: privateTmuxEnv(root) });
    rmSync(root, { recursive: true, force: true });
  }
  // Outer cap must stay above the sum of the internal poll/boot budgets
  // (worker load 30s + startup-log poll 30s + blank hold 0.8s + submit poll 20s),
  // otherwise a slow CI runner trips the outer timeout before the inner waits.
}, 120_000);
