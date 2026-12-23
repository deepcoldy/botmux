import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { readPrivateGuidanceMessages } from '../src/services/codex-app-threads.js';

const executable = process.env.BOTMUX_CONSTRAINED_CODEX;
it.skipIf(!executable)('reads the selected original thread through the real app server', async () => {
  const home = mkdtempSync(join(tmpdir(), 'private-guidance-native-'));
  const session = randomUUID();
  const turn = randomUUID();
  const date = new Date().toISOString();
  const folder = join(home, 'sessions', ...date.slice(0,10).split('-'));
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'rollout-' + date.slice(0,19).replace(/:/g, '-') + '-' + session + '.jsonl');
  const seed = [
    ['session_meta', { id: session, timestamp: date, cwd: home, originator: 'codex_cli_rs', cli_version: '0.169.0', source: 'cli', model_provider: 'fixture' }],
    ['event_msg', { type: 'task_started', turn_id: turn }],
    ['event_msg', { type: 'user_message', message: 'original user question', images: [], local_images: [], text_elements: [] }],
    ['response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'original user question' }] }],
    ['response_item', { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'original assistant answer' }] }],
    ['event_msg', { type: 'agent_message', message: 'original assistant answer', phase: 'final_answer' }],
    ['event_msg', { type: 'task_complete', turn_id: turn }],
  ].map(([type, payload]) => JSON.stringify({ timestamp: date, type, payload })).join('\n') + '\n';
  writeFileSync(file, seed);
  try {
    const conversation = await readPrivateGuidanceMessages({ threadId: session, codexBin: executable,
      env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home } });
    expect(conversation).toEqual([
      { role: 'user', text: 'original user question' }, { role: 'assistant', text: 'original assistant answer' },
    ]);
    expect(readFileSync(file, 'utf8')).toBe(seed);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
