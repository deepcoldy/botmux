import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { killProcessTree } from './helpers/process-tree.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const root = await mkdtemp(join(tmpdir(), 'botmux-report-dashboard-'));
const reports = (id: string) => join(root, 'midscene_run', 'runs', id, 'report');
let server: ReturnType<typeof spawnTsEvalWithRepoImports>;
let base: string;

beforeAll(async () => {
  const script = pathToFileURL(resolve('scripts/report-dashboard.ts')).href;
  server = spawnTsEvalWithRepoImports(`
    process.chdir(${JSON.stringify(root)});
    process.argv = [process.execPath, 'report-dashboard', '--port', '0'];
    await import(${JSON.stringify(script)});
  `, { stdio: ['ignore', 'pipe', 'pipe'] });
  base = await new Promise<string>((ready, reject) => {
    let logs = '';
    server.stderr?.on('data', chunk => { logs += chunk; });
    server.stdout?.on('data', chunk => {
      logs += chunk;
      const url = logs.match(/listening on (http:\/\/127\.0\.0\.1:\d+)\//);
      if (url) ready(url[1]);
    });
    server.once('error', reject);
    server.once('exit', code => reject(new Error(`dashboard exited (${code}): ${logs}`)));
  });
}, 30_000);

afterAll(async () => {
  if (server) await killProcessTree(server);
  await rm(root, { recursive: true, force: true });
});

const dump = (name: string, status: string) => JSON.stringify({ executions: [{ name, tasks: [{ status }] }] });
async function directory(id: string, name: string) {
  const dir = join(reports(id), name);
  await mkdir(join(dir, 'data'), { recursive: true });
  await writeFile(join(dir, 'index.html'), '<title>External report</title>');
  await writeFile(join(dir, 'report.json'), JSON.stringify({
    runner: 'data/runner.json',
    groups: [{ dumps: ['data/group-1.json'] }, { dumps: ['data/group-2.json'] }],
  }));
  await writeFile(join(dir, 'data/runner.json'), dump('not a group', 'error'));
  await writeFile(join(dir, 'data/group-1.json'), dump('Open a thread', 'finished'));
  await writeFile(join(dir, 'data/group-2.json'), dump('Reply', 'failed'));
  return dir;
}

describe('report dashboard', () => {
  it('lists nested reports alongside old HTML, follows groups and observes changes without rewriting index.html', async () => {
    const dir = await directory('mixed', 'lane/case');
    await writeFile(join(reports('mixed'), 'old.html'), `<script type="midscene_web_dump">${dump('Legacy', 'finished')}</script>`);
    const list = async () => (await (await fetch(base + '/api/batches/mixed')).json()).cases;
    expect(await list()).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'old.html', title: 'Legacy', status: 'pass' }),
      expect.objectContaining({ file: 'lane/case/index.html', title: 'Open a thread', status: 'fail' }),
    ]));
    const { batches } = await (await fetch(base + '/api/batches')).json();
    expect(batches.find((b: { id: string }) => b.id === 'mixed')).toMatchObject({ caseCount: 2, passCount: 1, failCount: 1 });
    await writeFile(join(dir, 'data/group-2.json'), dump('Reply', 'finished'));
    expect(await list()).toContainEqual(expect.objectContaining({ file: 'lane/case/index.html', status: 'pass' }));
  });

  it('invalidates a same-size group edit even if an unrelated asset has the latest timestamp', async () => {
    const dir = await directory('refresh', 'case');
    const shell = join(dir, 'index.html');
    const later = new Date(Date.UTC(2099, 0, 1));
    await utimes(shell, later, later);
    const group = join(dir, 'data/group-2.json');
    const status = async () => (await (await fetch(base + '/api/batches/refresh')).json()).cases[0].status;
    expect(await status()).toBe('fail');
    await writeFile(group, dump('Reply', 'passed'));
    const edited = new Date(Date.UTC(2025, 0, 1));
    await utimes(group, edited, edited);
    expect(await status()).toBe('pass');
  });

  it('does not persist a missing dump as a final result across restarts', async () => {
    const dir = await directory('pending', 'incomplete');
    await writeFile(join(dir, 'report.json'), JSON.stringify({ groups: [] }));
    await directory('pending', 'complete');
    const { cases } = await (await fetch(base + '/api/batches/pending')).json();
    expect(cases).toContainEqual(expect.objectContaining({ file: 'incomplete/index.html', status: 'unknown' }));
    // Wait for the sibling to reach disk before checking what a restart would see.
    await vi.waitFor(async () => {
      const cache = JSON.parse(await readFile(join(root, 'midscene_run', '.dashboard-cache.json'), 'utf8'));
      const rows = Object.values(cache);
      expect(rows).toContainEqual(expect.objectContaining({ file: 'complete/index.html', status: 'fail' }));
      expect(rows).not.toContainEqual(expect.objectContaining({ file: 'incomplete/index.html' }));
    }, { timeout: 3000 });
  });

  it('serves nested HTML and its relative assets with their content types', async () => {
    const dir = await directory('serve', 'case');
    await mkdir(join(dir, 'screenshots'));
    await writeFile(join(dir, 'screenshots/frame.webp'), 'frame');
    const url = base + '/report/serve/case/index.html';
    const page = await fetch(url);
    expect(page.headers.get('content-type')).toMatch(/^text\/html/);
    expect(await page.text()).toContain('External report');
    const data = await fetch(new URL('data/group-2.json', url));
    expect(data.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await data.text()).toBe(dump('Reply', 'failed'));
    const image = await fetch(new URL('screenshots/frame.webp', url));
    expect(image.headers.get('content-type')).toBe('image/webp');
    expect(await image.text()).toBe('frame');
  });

  it('keeps report links with the selected run across late responses and deletion', async () => {
    const page = await (await fetch(base + '/')).text();
    const script = page.match(/<script>([\s\S]*?)<\/script>/)![1];
    type Click = (event: { target: { dataset: object } }) => void;
    const clicks = new Map<string, Click>();
    const batches = ['first', 'second'].map(id => ({
      dataset: { id },
      addEventListener: (_: string, callback: Click) => clicks.set(id, callback),
    }));
    const cases = { innerHTML: '', querySelectorAll: () => [] };
    let remove!: (event: { stopPropagation(): void }) => Promise<void>;
    let search!: (event: { target: { value: string } }) => void;
    const button = { dataset: { del: 'second' }, addEventListener: (_: string, fn: typeof remove) => { remove = fn; } };
    const controls = {
      addEventListener: (type: string, fn: typeof search) => { if (type === 'input') search = fn; },
      querySelectorAll: (selector: string) => selector === '.batch' ? batches : selector === '[data-del]' ? [button] : [],
    };
    const result = (title: string) => ({
      ok: true,
      json: async () => ({ cases: [{ title, file: 'case/index.html', ts: 1, size: 1, status: 'pass' }] }),
    });
    let release!: (response: ReturnType<typeof result>) => void;
    const first = new Promise<ReturnType<typeof result>>(resolve => { release = resolve; });
    let deleted = false;
    const request = async (url: string, options?: { method: string }) => {
      if (options?.method === 'DELETE') {
        deleted = true;
        return { ok: true };
      }
      if (deleted && url === '/api/batches') return new Promise(() => {});
      if (url === '/api/batches') return { json: async () => ({ batches: batches.map(b => b.dataset) }) };
      return url.endsWith('/first') ? first : result('New selection');
    };
    runInNewContext(script, {
      document: { getElementById: (id: string) => id === 'cases' ? cases : controls },
      fetch: request, confirm: () => true,
    });
    await vi.waitFor(() => expect(clicks.has('second')).toBe(true));
    clicks.get('second')!({ target: batches[1] });
    await vi.waitFor(() => expect(cases.innerHTML).toContain('New selection'));
    release(result('Stale selection'));
    await new Promise(resolve => setImmediate(resolve));
    expect(cases.innerHTML).toContain('New selection');
    expect(cases.innerHTML).toContain('href="/report/second/case/index.html"');

    // The DELETE finished but the refreshed batch list has not arrived.
    await remove({ stopPropagation() {} });
    expect(deleted).toBe(true);
    expect(cases.innerHTML).not.toContain('href=');
    search({ target: { value: 'New' } });
    expect(cases.innerHTML).not.toContain('href=');
  });

  it('deletes only the selected case, never an individual asset or a sibling', async () => {
    const dir = await directory('remove', 'first');
    const sibling = await directory('remove', 'other');
    await writeFile(join(reports('remove'), 'old.html'), 'legacy');
    const del = (file: string) => fetch(base + '/api/reports/remove/' + file, { method: 'DELETE' });
    expect((await del('first/data/group-1.json')).ok).toBe(false);
    expect(await readFile(join(dir, 'data/group-1.json'), 'utf8')).toContain('Open a thread');
    expect((await del('first/index.html')).status).toBe(200);
    await expect(readFile(join(dir, 'report.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await del('old.html')).status).toBe(200);
    expect(await readFile(join(sibling, 'index.html'), 'utf8')).toContain('External report');
    expect((await (await fetch(base + '/api/batches/remove')).json()).cases).toHaveLength(1);
  });

  it('ignores linked entries and keeps malformed reports local to their own row', async () => {
    const bad = await directory('partial', 'unfinished');
    await writeFile(join(bad, 'data/group-1.json'), '{');
    const intact = await directory('partial', 'ok');
    await symlink(intact, join(reports('partial'), 'alias'), 'junction');
    const { cases } = await (await fetch(base + '/api/batches/partial')).json();
    expect(cases).toHaveLength(2);
    expect(cases).toContainEqual(expect.objectContaining({ file: 'unfinished/index.html', status: 'unknown' }));
    expect(cases).toContainEqual(expect.objectContaining({ file: 'ok/index.html', status: 'fail' }));
    expect((await fetch(base + '/report/partial/alias/index.html')).ok).toBe(false);
    for (const file of ['alias/index.html', '%2Fok%2Findex.html', '..%2Fok%2Findex.html', '%ZZ']) {
      expect((await fetch(base + '/api/reports/partial/' + file, { method: 'DELETE' })).ok).toBe(false);
    }
    expect(await readFile(join(intact, 'index.html'), 'utf8')).toContain('External report');
  });

  it('rejects traversal to an existing file outside the report root', async () => {
    const id = 'traversal';
    await directory(id, 'case');
    // The target exists one level above report/, so the filesystem cannot mask
    // a missing path check with a 404.
    const outside = join(reports(id), '..', 'run-secret.txt');
    await writeFile(outside, 'SECRET-OUTSIDE-REPORT');

    const url = base + '/report/' + id + '/..%2Frun-secret.txt';
    const page = await fetch(url);
    expect(page.status).toBe(400);
    expect(await page.text()).not.toContain('SECRET-OUTSIDE-REPORT');

    const del = await fetch(base + '/api/reports/' + id + '/..%2Frun-secret.txt', { method: 'DELETE' });
    expect(del.ok).toBe(false);
    expect(await readFile(outside, 'utf8')).toBe('SECRET-OUTSIDE-REPORT');

    // Positive control: the real report entry is still served.
    const ok = await fetch(base + '/report/' + id + '/case/index.html');
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('External report');
  });

  it('does not list an index.html directory without report.json as a report', async () => {
    const id = 'manifest';
    const loose = join(reports(id), 'loose');
    await mkdir(loose, { recursive: true });
    await writeFile(join(loose, 'index.html'), '<title>Loose HTML</title>');

    const before = await (await fetch(base + '/api/batches/' + id)).json();
    expect(before.cases).toHaveLength(0);

    // Positive control: a valid directory report is discovered alongside it.
    await directory(id, 'valid');
    const after = await (await fetch(base + '/api/batches/' + id)).json();
    expect(after.cases).toHaveLength(1);
    expect(after.cases[0]).toMatchObject({ file: 'valid/index.html', status: 'fail' });
  });
});
