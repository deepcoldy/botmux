import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCodexAppThreadSelectCard } from '../src/im/lark/card-builder.js';
import { listCodexAppThreads, type CodexAppThreadSummary } from '../src/services/codex-app-threads.js';
import { matchNamedThreads, parseNamedAdopt, rememberNamedPicker, takeNamedPicker } from '../src/services/codex-named-adopt.js';

const dirs: string[] = [];
function fixture() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'adopt-by-name-')));
  dirs.push(cwd);
  const file = join(cwd, 'projects.json');
  writeFileSync(file, JSON.stringify([{ name: 'demo', path: cwd }, { name: 'team space', path: tmpdir() }]));
  const query = parseNamedAdopt('demo 搜索', file)!;
  const thread = (id: string, name?: string): CodexAppThreadSummary => ({
    threadId: id, name, preview: '搜索', cwd,
  });
  return { cwd, file, query, thread };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Codex project and title adoption', () => {
  it('resolves configured project labels and preserves spaces and punctuation in titles', () => {
    const { file, cwd } = fixture();
    expect(parseNamedAdopt('DEMO   搜索 (2) + filters', file)).toEqual({ project: 'demo', cwd, title: '搜索 (2) + filters' });
    expect(parseNamedAdopt('"team space" “My Title”', file)?.title).toBe('my title');
    expect(parseNamedAdopt('other 搜索', file)).toBeUndefined();
    expect(parseNamedAdopt('demo ""', file)).toBeUndefined();
    expect(parseNamedAdopt('01234567-89ab', file)).toBeUndefined();
    writeFileSync(file, JSON.stringify([{ name: 'DEMO', path: cwd }, { name: 'demo', path: tmpdir() }]));
    expect(parseNamedAdopt('demo 搜索', file)).toBeUndefined();
  });

  it('prefers exact titles, preserves ties and never uses previews or other projects', () => {
    const { query, thread } = fixture();
    const other = { ...thread('other', '搜索'), cwd: '/different/workspace' };
    const partial = [thread('a', '搜索 (2) + filters'), thread('b', '优化搜索')];
    const matches = [thread('one', '搜索'), thread('two', '搜索')];
    expect(matchNamedThreads(query, [other, thread('empty')])).toEqual([]);
    expect(matchNamedThreads(query, [other, ...partial])).toEqual(partial);
    expect(matchNamedThreads(query, [...partial, ...matches, other])).toEqual(matches);
    expect(matchNamedThreads(query, [...partial, matches[0], other])).toEqual([matches[0]]);
  });

  it('binds choices to a single operator and session and invalidates stale cards', () => {
    const { query, thread } = fixture();
    const session = {};
    const choices = [thread('first', '搜索'), thread('second', '搜索')];
    const old = rememberNamedPicker(session, 'owner', query, choices);
    const id = rememberNamedPicker(session, 'owner', query, choices);
    const card = JSON.parse(buildCodexAppThreadSelectCard(choices, 'root', 'zh', { pickerId: id, project: query.project }));
    const menu = card.elements.find((e: any) => e.tag === 'action').actions[0];
    expect(menu.value.picker_id).toBe(id);
    expect(menu.options.map((o: any) => JSON.parse(o.value).threadId)).toEqual(['first', 'second']);
    expect(menu.options[0].text.content).not.toBe(menu.options[1].text.content);
    expect(JSON.stringify(card)).not.toContain(query.cwd);
    expect(takeNamedPicker(session, 'owner', old, 'first')).toBeUndefined();
    expect(takeNamedPicker({}, 'owner', id, 'first')).toBeUndefined();
    expect(takeNamedPicker(session, 'other', id, 'first')).toBeUndefined();
    expect(takeNamedPicker(session, 'owner', id, 'forged')).toBeUndefined();
    expect(takeNamedPicker(session, 'owner', id, 'second')?.query).toEqual(query);
    expect(takeNamedPicker(session, 'owner', id, 'first')).toBeUndefined();
  });

  it('reads every matching project page before deciding uniqueness and rejects a stuck cursor', async () => {
    const { cwd, query } = fixture();
    const codexBin = join(cwd, 'codex');
    writeFileSync(codexBin, `#!/usr/bin/env node
const lines = require('node:readline').createInterface({input: process.stdin});
lines.on('line', raw => {
  const {id,method,params:p} = JSON.parse(raw);
  if (id === undefined) return;
  let result = {};
  if (method === 'thread/list') {
    const row = id => ({ id, name: '搜索', cwd: p.cwd });
    result = {data: p.cursor ? [row('1'), row('2')] : [row('1')], nextCursor: !p.cursor || p.limit===7 ? 'more' : null};
  }
  console.log(JSON.stringify({id,result}));
});
`, { mode: 0o700 });
    const opts = { codexBin, cwd, projectCwd: cwd };
    const rows = await listCodexAppThreads(opts);
    expect(matchNamedThreads(query, rows).map(row => row.threadId)).toEqual(['1', '2']);
    await expect(listCodexAppThreads({ ...opts, limit: 7 })).rejects.toThrow();
  });
});
