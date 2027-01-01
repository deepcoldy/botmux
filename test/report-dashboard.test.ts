import { mkdir, mkdtemp, open, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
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
async function writeManifest(dir: string, status: 'running' | 'complete', groups: Array<{ dumps: string[] }> = [
  { dumps: ['data/group-1.json'] }, { dumps: ['data/group-2.json'] },
]) {
  await writeFile(join(dir, 'report.json'), JSON.stringify({
    runner: 'data/runner.json',
    status,
    groups: groups.map(g => ({ ...g, status })),
  }));
}
async function directory(id: string, name: string) {
  const dir = join(reports(id), name);
  await mkdir(join(dir, 'data'), { recursive: true });
  await writeFile(join(dir, 'index.html'), '<title>External report</title>');
  await writeManifest(dir, 'complete');
  await writeFile(join(dir, 'data/runner.json'), dump('not a group', 'error'));
  await writeFile(join(dir, 'data/group-1.json'), dump('Open a thread', 'finished'));
  await writeFile(join(dir, 'data/group-2.json'), dump('Reply', 'failed'));
  return dir;
}
const cacheRow = async (id: string, file: string) => {
  const cache = JSON.parse(await readFile(join(root, 'midscene_run', '.dashboard-cache.json'), 'utf8'));
  return cache[`${id}/${file}`] as { status: string } | undefined;
};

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
    await writeManifest(dir, 'running', []);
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
    // The intact sibling group still carries its known failure even though the
    // malformed group cannot be parsed; the temporary result is not cached.
    expect(cases).toContainEqual(expect.objectContaining({ file: 'unfinished/index.html', status: 'fail' }));
    expect(cases).toContainEqual(expect.objectContaining({ file: 'ok/index.html', status: 'fail' }));
    await vi.waitFor(async () => {
      expect(await cacheRow('partial', 'unfinished/index.html')).toBeUndefined();
    }, { timeout: 3000 });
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

  it('derives failure from Assert output=false and error fields, but not WaitFor false', async () => {
    const task = (t: unknown) => JSON.stringify({ executions: [{ name: 'step', tasks: [t] }] });
    const casesOf = async (id: string) =>
      (await (await fetch(base + '/api/batches/' + id)).json()).cases;

    const assertDir = await directory('assert-false', 'case');
    await writeFile(join(assertDir, 'data/group-1.json'), task({ status: 'finished', subType: 'Assert', output: false }));
    await writeFile(join(assertDir, 'data/group-2.json'), task({ status: 'finished' }));
    expect((await casesOf('assert-false'))[0]).toMatchObject({ status: 'fail' });

    const errorDir = await directory('error-message', 'case');
    await writeFile(join(errorDir, 'data/group-1.json'), task({ status: 'finished', errorMessage: 'boom' }));
    await writeFile(join(errorDir, 'data/group-2.json'), task({ status: 'finished' }));
    expect((await casesOf('error-message'))[0]).toMatchObject({ status: 'fail' });

    const waitDir = await directory('waitfor-warning', 'case');
    await writeFile(join(waitDir, 'data/group-1.json'), task({ status: 'finished', subType: 'WaitFor', output: false }));
    await writeFile(join(waitDir, 'data/group-2.json'), task({ status: 'finished' }));
    expect((await casesOf('waitfor-warning'))[0]).toMatchObject({ status: 'pass' });
  });

  it('keeps a running manifest unknown and uncached until all groups complete', async () => {
    const dir = await directory('running', 'case');
    const passing = JSON.stringify({ executions: [{ name: 'ok', tasks: [{ status: 'finished' }] }] });
    await writeFile(join(dir, 'data/group-1.json'), passing);
    await writeFile(join(dir, 'data/group-2.json'), passing);
    await writeManifest(dir, 'running');

    const status = async () => (await (await fetch(base + '/api/batches/running')).json()).cases[0].status;
    expect(await status()).toBe('unknown');
    await vi.waitFor(async () => {
      expect(await cacheRow('running', 'case/index.html')).toBeUndefined();
    }, { timeout: 3000 });

    await writeManifest(dir, 'complete');
    expect(await status()).toBe('pass');
    await vi.waitFor(async () => {
      expect((await cacheRow('running', 'case/index.html'))?.status).toBe('pass');
    }, { timeout: 3000 });

    // A known failure still wins while the report is running; it is not cached.
    await writeFile(join(dir, 'data/group-2.json'), dump('Reply', 'failed'));
    await writeManifest(dir, 'running');
    expect(await status()).toBe('fail');
  });

  it('keeps a known failure from a complete dump when a later inline script is truncated', async () => {
    const id = 'truncated-html';
    await mkdir(reports(id), { recursive: true });
    const goodFail = `<script type="midscene_web_dump">${dump('Legacy', 'failed')}</script>`;
    const broken = `<script type="midscene_web_dump">{"executions":[{"tasks":[</script>`;
    await writeFile(join(reports(id), 'fail.html'), goodFail + broken);
    await writeFile(join(reports(id), 'pass.html'), `<script type="midscene_web_dump">${dump('Legacy', 'finished')}</script>` + broken);

    const cases = (await (await fetch(base + '/api/batches/' + id)).json()).cases;
    expect(cases).toContainEqual(expect.objectContaining({ file: 'fail.html', status: 'fail' }));
    expect(cases).toContainEqual(expect.objectContaining({ file: 'pass.html', status: 'unknown' }));
    await vi.waitFor(async () => {
      expect(await cacheRow(id, 'pass.html')).toBeUndefined();
    }, { timeout: 3000 });
  });

  it('does not resurrect a batch deleted while its own summary is paused', async () => {
    if (process.platform === 'win32') return; // FIFO rendezvous is POSIX-only
    const id = 'zzz-race';
    const blockerDir = await directory(id, 'case');
    const fifo = join(blockerDir, 'data', 'blocked.json');
    await rm(join(blockerDir, 'data', 'group-1.json'), { force: true });
    await rm(join(blockerDir, 'data', 'group-2.json'), { force: true });
    const mk = spawnSync('mkfifo', [fifo]);
    if (mk.status !== 0) throw new Error(`mkfifo failed: ${mk.stderr?.toString()}`);
    await writeManifest(blockerDir, 'complete', [{ dumps: ['data/blocked.json'] }]);

    const listRequest = fetch(base + '/api/batches');
    // Opening the FIFO writer rendezvous with the server blocked reading it.
    const writer = await open(fifo, 'w');
    const deleteRes = await fetch(base + '/api/batches/' + id, { method: 'DELETE' });
    expect(deleteRes.ok).toBe(true);
    await writer.writeFile(JSON.stringify({ executions: [{ name: 'blocked', tasks: [{ status: 'finished' }] }] }));
    await writer.close();

    const data = await listRequest;
    const ids = (await data.json()).batches.map((b: { id: string }) => b.id);
    expect(ids).not.toContain(id);
  });

  it('removes a deleted row immediately instead of waiting for the batch refresh', async () => {
    const page = await (await fetch(base + '/')).text();
    const script = page.match(/<script>([\s\S]*?)<\/script>/)![1];
    let rowClick!: () => Promise<void>;
    const rowButton = {
      dataset: { file: 'case/index.html' },
      addEventListener: (_type: string, fn: () => Promise<void>) => { rowClick = fn; },
    };
    const casesEl = {
      innerHTML: '',
      querySelectorAll: (selector: string) => selector === '.row-del' ? [rowButton] : [],
    };
    const controls = { addEventListener() {}, querySelectorAll: () => [] };
    let refreshed = false;
    const request = async (url: string, options?: { method?: string }) => {
      if (options?.method === 'DELETE') return { ok: true };
      if (url === '/api/batches') {
        if (refreshed) return new Promise(() => {});
        refreshed = true;
        return { ok: true, json: async () => ({ batches: [{ id: 'b1' }] }) };
      }
      return { ok: true, json: async () => ({ cases: [{ title: 'T', file: 'case/index.html', ts: 1, size: 1, status: 'pass' }] }) };
    };
    runInNewContext(script, {
      document: { getElementById: (id: string) => id === 'cases' ? casesEl : controls },
      fetch: request,
      confirm: () => true,
    });
    await vi.waitFor(() => expect(typeof rowClick).toBe('function'));
    await rowClick();
    expect(casesEl.innerHTML).not.toContain('href=');
  });

  it('does not remove a same-named row in a batch opened after delete started', async () => {
    const page = await (await fetch(base + '/')).text();
    const script = page.match(/<script>([\s\S]*?)<\/script>/)![1];
    const batchHandlers = new Map<string, (event: { target: { dataset: object } }) => void>();
    const batchEls = ['bA', 'bB'].map(id => ({
      dataset: { id },
      addEventListener: (_type: string, fn: (event: { target: { dataset: object } }) => void) => batchHandlers.set(id, fn),
    }));
    const rows: Array<{ click: () => Promise<void> }> = [];
    const casesEl = {
      innerHTML: '',
      querySelectorAll: (selector: string) => {
        if (selector !== '.row-del') return [];
        const button: { dataset: { file: string }; addEventListener: (t: string, fn: () => Promise<void>) => void; click: () => Promise<void> } = {
          dataset: { file: 'case/index.html' },
          addEventListener: (_type, fn) => { button.click = fn; },
          click: async () => {},
        };
        rows.push(button);
        return [button];
      },
    };
    const controls = {
      addEventListener() {},
      querySelectorAll: (selector: string) => selector === '.batch' ? batchEls : [],
    };
    let refreshed = false;
    let releaseDelete!: (response: { ok: boolean }) => void;
    const deleteGate = new Promise<{ ok: boolean }>(resolve => { releaseDelete = resolve; });
    const request = async (url: string, options?: { method?: string }) => {
      if (options?.method === 'DELETE') return deleteGate;
      if (url === '/api/batches') {
        if (refreshed) return new Promise(() => {});
        refreshed = true;
        return { ok: true, json: async () => ({ batches: [{ id: 'bA' }, { id: 'bB' }] }) };
      }
      const title = url.endsWith('/bA') ? 'A row' : 'B row';
      return { ok: true, json: async () => ({ cases: [{ title, file: 'case/index.html', ts: 1, size: 1, status: 'pass' }] }) };
    };
    runInNewContext(script, {
      document: { getElementById: (id: string) => id === 'cases' ? casesEl : controls },
      fetch: request,
      confirm: () => true,
    });
    await vi.waitFor(() => expect(rows[0]).toBeTruthy());

    // Start deleting the bA row, then switch to bB while DELETE is in flight.
    const deleteStarted = rows[0].click();
    batchHandlers.get('bB')!({ target: { dataset: { id: 'bB' } } });
    await vi.waitFor(() => expect(casesEl.innerHTML).toContain('B row'));

    releaseDelete({ ok: true });
    await deleteStarted;
    expect(casesEl.innerHTML).toContain('B row');
    expect(casesEl.innerHTML).toContain('href="/report/bB/case/index.html"');
  });
});
