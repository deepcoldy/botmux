#!/usr/bin/env tsx
/**
 * Midscene 报告 dashboard：本地 http 服务，按 run 批次聚合展示 case，
 * 支持状态标记、搜索、删除。
 *
 * 数据布局（依赖 scripts/run-e2e.ts 生成）：
 *   midscene_run/runs/<run-id>/report/*.html
 *   midscene_run/runs/<run-id>/report/<case>/index.html + report.json
 *
 * 启动：
 *   bun run report:dashboard          # :7788
 *   bun run report:dashboard --port 8080 --host 0.0.0.0
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createReadStream } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

// ──────────────────────────────────────────────────────── 配置 & 参数

const ROOT = resolve(process.cwd(), 'midscene_run');
const RUNS_DIR = join(ROOT, 'runs');
const CACHE_FILE = join(ROOT, '.dashboard-cache.json');

interface Args { port: number; host: string; }
function parseArgs(): Args {
  const a: Args = { port: 7788, host: '127.0.0.1' };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--port') a.port = Number(argv[++i]);
    else if (k === '--host') a.host = argv[++i];
  }
  return a;
}

// ──────────────────────────────────────────────────────── Case 元数据

type Status = 'pass' | 'fail' | 'unknown';
interface TaskDump {
  status?: string;
  subType?: string;
  error?: unknown;
  errorMessage?: string;
  output?: unknown;
}
interface GroupDump {
  groupName?: string;
  executions?: Array<{ name?: string; tasks?: TaskDump[] }>;
}
interface ReportManifest {
  status?: string;
  groups?: Array<{ status?: string }>;
}
const { loadReportDumps }: {
  loadReportDumps(
    html: string,
    reportFile?: string,
    options?: { tolerateErrors?: boolean },
  ): Promise<{
    dumps: Array<{ dump: GroupDump }>;
    manifest: ReportManifest | null;
    parseErrors: unknown[];
  }>;
} = await import(new URL('./midscene-report-evidence.mjs', import.meta.url).href);

interface CaseMeta {
  file: string;       // URL path relative to report/, including index.html
  size: number;
  mtime: number;      // ms
  ts: number;         // ms, from filename timestamp (falls back to mtime)
  title: string;
  status: Status;
}

/** 磁盘缓存：key = "<runId>/<file>" */
let cache: Record<string, CaseMeta & { _v: number; _inputs?: string }> = {};
const CACHE_VERSION = 2;

function loadCache(): void {
  if (!existsSync(CACHE_FILE)) return;
  try {
    const data = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
    if (data && typeof data === 'object') cache = data;
  } catch { cache = {}; }
}
let cacheDirty = false;
let cacheFlushTimer: NodeJS.Timeout | null = null;
function scheduleCacheFlush(): void {
  if (cacheFlushTimer) return;
  cacheFlushTimer = setTimeout(() => {
    cacheFlushTimer = null;
    if (!cacheDirty) return;
    cacheDirty = false;
    try { writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch {}
  }, 500);
}

/** 从文件名提取时间戳（ms），失败返回 NaN */
function tsFromName(name: string): number {
  const m = name.match(/(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/);
  if (!m) return NaN;
  const [, y, mo, d, h, mi, s] = m;
  return new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}`).getTime();
}

/**
 * Failure semantics mirror Midscene's deriveTaskStatus for the cases that can
 * appear in a dump: an Assert task can finish with output:false without its
 * orchestration throwing, and a finished task may still carry an error.
 * Cancelled keeps the dashboard's historical "not a pass" grouping.
 */
function taskFailed(t: TaskDump): boolean {
  const st = typeof t?.status === 'string' ? t.status.toLowerCase() : '';
  if (st === 'failed' || st === 'error' || st === 'cancelled') return true;
  if (st === 'finished' && (t.error || t.errorMessage)) return true;
  if (st === 'finished' && t.subType === 'Assert' && t.output === false) return true;
  return false;
}

function taskUnfinished(t: TaskDump): boolean {
  const st = typeof t?.status === 'string' ? t.status.toLowerCase() : '';
  return st === 'running' || st === 'pending';
}

interface DumpVerdict {
  failed: boolean;
  unfinished: boolean;
  sawTask: boolean;
}

function analyzeDump(dump: GroupDump): DumpVerdict {
  const verdict: DumpVerdict = { failed: false, unfinished: false, sawTask: false };
  if (!dump?.executions || !Array.isArray(dump.executions)) return verdict;
  for (const exec of dump.executions) {
    const tasks = exec?.tasks;
    if (!Array.isArray(tasks)) continue;
    for (const task of tasks) {
      verdict.sawTask = true;
      if (taskFailed(task)) verdict.failed = true;
      if (taskUnfinished(task)) verdict.unfinished = true;
    }
  }
  return verdict;
}

/** Directory reports publish running/complete on both the manifest and groups. */
function manifestComplete(manifest: ReportManifest | null): boolean {
  if (!manifest || manifest.status !== 'complete') return false;
  return (manifest.groups ?? []).every(group => group?.status === 'complete');
}

// The HTML shell is static in directory mode. Count all its assets, and
// invalidate cached case metadata when the manifest or a group changes.
function reportStats(absPath: string, directory: boolean) {
  if (!directory) {
    const { size, mtimeMs } = statSync(absPath);
    return { size, mtimeMs, inputs: undefined };
  }
  const root = dirname(absPath);
  const inputs: string[] = [];
  let size = 0, mtimeMs = 0;
  function visit(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      if (entry.isFile()) {
        const st = statSync(path);
        // A newer screenshot can hide a same-size edit from the aggregate mtime.
        if (entry.name.endsWith('.json')) {
          inputs.push(JSON.stringify([relative(root, path), st.size, st.mtimeMs, st.ctimeMs]));
        }
        size += st.size;
        mtimeMs = Math.max(mtimeMs, st.mtimeMs);
      }
    }
  }
  visit(root);
  return { size, mtimeMs, inputs: inputs.sort().join('\n') };
}

async function parseMeta(runId: string, file: string): Promise<CaseMeta> {
  const absPath = join(RUNS_DIR, runId, 'report', file);
  const directory = file.includes('/');
  const st = reportStats(absPath, directory);
  const cacheKey = `${runId}/${file}`;
  const cached = cache[cacheKey];
  if (cached && cached._v === CACHE_VERSION && cached.size === st.size && cached.mtime === st.mtimeMs && cached._inputs === st.inputs) {
    const { _v, _inputs, ...clean } = cached;
    return clean;
  }
  const ts = tsFromName(file);
  const meta: CaseMeta = {
    file,
    size: st.size,
    mtime: st.mtimeMs,
    ts: Number.isFinite(ts) ? ts : st.mtimeMs,
    title: file,
    status: 'unknown',
  };
  let complete = !directory;
  let parseError = false;
  try {
    const loaded = directory
      ? await loadReportDumps('', absPath, { tolerateErrors: true })
      : await loadReportDumps(readFileSync(absPath, 'utf8'), undefined, { tolerateErrors: true });
    const { dumps, manifest, parseErrors } = loaded;
    parseError = parseErrors.length > 0;
    complete = directory ? manifestComplete(manifest) : !parseError;

    let failed = false;
    let unfinished = false;
    let sawTask = false;
    for (const { dump } of dumps) {
      const name = dump?.executions?.[0]?.name || dump?.groupName;
      if (name && meta.title === file) meta.title = String(name);
      const verdict = analyzeDump(dump);
      if (verdict.failed) failed = true;
      if (verdict.unfinished) unfinished = true;
      if (verdict.sawTask) sawTask = true;
    }

    // A known failure stays visible even if another group is unreadable; an
    // in-progress or partially readable report is never reported as pass.
    if (failed) meta.status = 'fail';
    else if (complete && !unfinished && sawTask) meta.status = 'pass';
    else meta.status = 'unknown';
  } catch {
    // Partially written reports must be retried even when file times don't change.
    return meta;
  }
  // Do not cache transient results (running manifests, truncated scripts,
  // missing tasks): the next request re-reads them once the write finishes.
  if (!complete || parseError || meta.status === 'unknown') return meta;
  // Reading a group yields to other requests. A delete or replacement must
  // not be undone by the older read publishing its result into the cache.
  if (directory && reportStats(absPath, true).inputs !== st.inputs) return meta;
  cache[cacheKey] = { ...meta, _v: CACHE_VERSION, _inputs: st.inputs };
  cacheDirty = true;
  scheduleCacheFlush();
  return meta;
}

// ──────────────────────────────────────────────────────── Batch

interface BatchSummary {
  id: string;
  createdAt: number;
  caseCount: number;
  passCount: number;
  failCount: number;
  unknownCount: number;
  totalSize: number;
}

function listRuns(): string[] {
  if (!existsSync(RUNS_DIR)) return [];
  return readdirSync(RUNS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && isSafeRunId(d.name))
    .map((d) => d.name)
    // 最新在前：run-id 是 YYYY-MM-DD_HH-MM-SS，字符串降序即时间降序
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
}

function reportEntries(runId: string): string[] {
  const root = join(RUNS_DIR, runId, 'report');
  if (!isDirectory(root)) return [];
  const entries: string[] = [];
  function visit(prefix: string) {
    const dir = join(root, prefix);
    const files = readdirSync(dir, { withFileTypes: true });
    const hasFile = (name: string) => files.some(f => f.name === name && f.isFile());
    // A directory report is one unit. Its other HTML files are assets.
    if (prefix && hasFile('index.html') && hasFile('report.json')) {
      entries.push(prefix + 'index.html');
      return;
    }
    for (const f of files) {
      if (!isSafePart(f.name)) continue;
      if (f.isDirectory()) visit(prefix + f.name + '/');
      else if (!prefix && f.isFile() && f.name.endsWith('.html')) entries.push(f.name);
    }
  }
  visit('');
  return entries;
}

async function listCasesInRun(runId: string): Promise<CaseMeta[]> {
  const cases: CaseMeta[] = [];
  for (const file of reportEntries(runId)) {
    try {
      cases.push(await parseMeta(runId, file));
    } catch (error) {
      // A concurrent delete may finish while we await another group.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return cases;
}

async function summarizeBatch(runId: string): Promise<BatchSummary> {
  const cases = await listCasesInRun(runId);
  let pass = 0, fail = 0, unk = 0, size = 0, createdAt = 0;
  for (const c of cases) {
    if (c.status === 'pass') pass++;
    else if (c.status === 'fail') fail++;
    else unk++;
    size += c.size;
    if (!createdAt || c.ts < createdAt) createdAt = c.ts;
  }
  if (!createdAt) {
    // 兜底：没有 case 时用 run-id 解析
    const ts = tsFromName(runId);
    createdAt = Number.isFinite(ts) ? ts : Date.now();
  }
  return {
    id: runId,
    createdAt,
    caseCount: cases.length,
    passCount: pass,
    failCount: fail,
    unknownCount: unk,
    totalSize: size,
  };
}

// ──────────────────────────────────────────────────────── HTTP

function send(res: ServerResponse, status: number, body: string | Buffer, type = 'application/json; charset=utf-8'): void {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}
function sendJson(res: ServerResponse, status: number, data: unknown): void {
  send(res, status, JSON.stringify(data));
}

/** run-id 校验：只允许字母数字和 `_` `-`，避免路径穿越 */
function isSafeRunId(id: string): boolean {
  return /^[A-Za-z0-9_.-]+$/.test(id) && isSafePart(id);
}
function isSafePart(name: string): boolean {
  return !!name && name !== '.' && !name.includes('..') && !/[\\/:\0]/.test(name);
}
function isDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let path: string;
  try {
    path = decodeURIComponent((req.url ?? '/').split('?')[0]);
  } catch {
    return sendJson(res, 400, { error: 'bad path' });
  }
  const method = req.method ?? 'GET';

  if (path === '/' && method === 'GET') {
    return send(res, 200, INDEX_HTML, 'text/html; charset=utf-8');
  }
  if (path === '/api/batches' && method === 'GET') {
    const runs = listRuns();
    const batches: BatchSummary[] = [];
    for (const id of runs) {
      const runDir = join(RUNS_DIR, id);
      if (!isDirectory(runDir)) continue;
      const summary = await summarizeBatch(id);
      // A batch deleted while its cases were read must not reappear as an
      // empty summary in this snapshot.
      if (!isDirectory(runDir)) continue;
      batches.push(summary);
    }
    batches.sort((a, b) => b.createdAt - a.createdAt);
    return sendJson(res, 200, { batches });
  }

  let m = path.match(/^\/api\/batches\/([^/]+)$/);
  if (m) {
    const id = m[1];
    if (!isSafeRunId(id)) return sendJson(res, 400, { error: 'bad id' });
    if (!isDirectory(join(RUNS_DIR, id))) return sendJson(res, 404, { error: 'not found' });
    if (method === 'GET') {
      const cases = (await listCasesInRun(id)).sort((a, b) => b.ts - a.ts);
      return sendJson(res, 200, { id, cases });
    }
    if (method === 'DELETE') {
      rmSync(join(RUNS_DIR, id), { recursive: true, force: true });
      // 清缓存里该 run 的条目
      for (const k of Object.keys(cache)) if (k.startsWith(`${id}/`)) delete cache[k];
      cacheDirty = true; scheduleCacheFlush();
      return sendJson(res, 200, { ok: true });
    }
  }

  m = path.match(/^\/(api\/reports|report)\/([^/]+)\/(.+)$/);
  if (m) {
    const [, route, id, file] = m;
    const parts = file.split('/');
    if (!isSafeRunId(id) || !parts.every(isSafePart)) return sendJson(res, 400, { error: 'bad path' });
    const run = join(RUNS_DIR, id);
    const root = join(run, 'report');
    if (!isDirectory(run) || !isDirectory(root)) return sendJson(res, 404, { error: 'not found' });
    const abs = join(root, file);
    if (route === 'api/reports' && method === 'DELETE') {
      // Only entries returned by discovery are deletable. Never accept an asset
      // or the report root as the target of a recursive removal.
      if (!reportEntries(id).includes(file)) return sendJson(res, 404, { error: 'not found' });
      if (parts.length === 1) rmSync(abs, { force: true });
      else rmSync(dirname(abs), { recursive: true, force: true });
      delete cache[`${id}/${file}`];
      cacheDirty = true; scheduleCacheFlush();
      return sendJson(res, 200, { ok: true });
    }
    if (route === 'report' && method === 'GET') {
      let dir = root;
      for (const part of parts.slice(0, -1)) {
        dir = join(dir, part);
        if (!isDirectory(dir)) return sendJson(res, 404, { error: 'not found' });
      }
      if (!lstatSync(abs, { throwIfNoEntry: false })?.isFile()) return sendJson(res, 404, { error: 'not found' });
      const ext = file.split('.').pop()?.toLowerCase();
      if (parts.length === 1 && ext !== 'html') return sendJson(res, 400, { error: 'bad path' });
      const type =
        ext === 'html' ? 'text/html; charset=utf-8' :
        ext === 'json' ? 'application/json; charset=utf-8' :
        ext === 'webp' ? 'image/webp' :
        ext === 'png' ? 'image/png' :
        ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' :
        ext === 'js' ? 'application/javascript' :
        ext === 'css' ? 'text/css' :
        'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type });
      createReadStream(abs).on('error', () => res.destroy()).pipe(res);
      return;
    }
  }

  send(res, 404, 'not found', 'text/plain');
}

// ──────────────────────────────────────────────────────── 前端 HTML

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Midscene Reports</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif; color: #222; background: #f5f6f8; }
  header { padding: 12px 16px; background: #fff; border-bottom: 1px solid #e5e7eb; display: flex; align-items: center; gap: 12px; }
  header h1 { margin: 0; font-size: 16px; font-weight: 600; }
  header .muted { color: #6b7280; font-size: 12px; }
  main { display: flex; height: calc(100vh - 49px); }
  aside { width: 280px; flex: none; overflow-y: auto; background: #fff; border-right: 1px solid #e5e7eb; }
  .batch { padding: 10px 14px; border-bottom: 1px solid #f1f2f4; cursor: pointer; }
  .batch:hover { background: #f8fafc; }
  .batch.active { background: #eef4ff; border-left: 3px solid #3b82f6; padding-left: 11px; }
  .batch .title { font-weight: 500; font-size: 13px; color: #111827; }
  .batch .stats { margin-top: 4px; font-size: 12px; color: #6b7280; display: flex; gap: 8px; align-items: center; }
  .batch .del { margin-left: auto; color: #9ca3af; font-size: 12px; display: none; border: none; background: transparent; cursor: pointer; }
  .batch:hover .del { display: inline; }
  .batch .del:hover { color: #ef4444; }
  section { flex: 1; overflow-y: auto; padding: 16px; }
  .toolbar { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; }
  .toolbar input { flex: 1; padding: 6px 10px; border: 1px solid #d1d5db; border-radius: 6px; font-size: 13px; }
  .toolbar select { padding: 6px 8px; border: 1px solid #d1d5db; border-radius: 6px; font-size: 13px; background: #fff; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; }
  th, td { text-align: left; padding: 8px 12px; border-bottom: 1px solid #f1f2f4; font-size: 13px; }
  th { background: #f9fafb; color: #6b7280; font-weight: 500; font-size: 12px; }
  tr:last-child td { border-bottom: none; }
  tr:hover { background: #fafbfc; }
  .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; vertical-align: middle; }
  .dot.pass { background: #22c55e; }
  .dot.fail { background: #ef4444; }
  .dot.unknown { background: #d1d5db; }
  .pill { display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 10px; font-size: 11px; background: #f3f4f6; color: #374151; }
  .pill.pass { background: #dcfce7; color: #166534; }
  .pill.fail { background: #fee2e2; color: #991b1b; }
  td a { color: #2563eb; text-decoration: none; }
  td a:hover { text-decoration: underline; }
  .num { color: #6b7280; font-variant-numeric: tabular-nums; }
  .empty { color: #6b7280; padding: 40px; text-align: center; }
  button.row-del { border: none; background: transparent; color: #9ca3af; cursor: pointer; font-size: 12px; }
  button.row-del:hover { color: #ef4444; }
</style>
</head>
<body>
<header>
  <h1>Midscene Reports</h1>
  <span class="muted" id="hint">加载中…</span>
  <span style="flex:1"></span>
  <button id="refresh" style="padding:4px 10px;border:1px solid #d1d5db;background:#fff;border-radius:6px;cursor:pointer;font-size:12px;">刷新</button>
</header>
<main>
  <aside id="batches"></aside>
  <section>
    <div class="toolbar">
      <input id="search" placeholder="过滤当前批次的标题…">
      <select id="sort">
        <option value="ts-desc">时间 ↓</option>
        <option value="ts-asc">时间 ↑</option>
        <option value="size-desc">大小 ↓</option>
        <option value="size-asc">大小 ↑</option>
        <option value="status">状态</option>
      </select>
    </div>
    <div id="cases"></div>
  </section>
</main>
<script>
const fmtSize = (n) => {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
};
const fmtTime = (ts) => new Date(ts).toLocaleString('zh-CN', { hour12: false });
const fmtTimeShort = (ts) => {
  const d = new Date(ts), pad = (n) => String(n).padStart(2, '0');
  return \`\${d.getFullYear()}-\${pad(d.getMonth()+1)}-\${pad(d.getDate())} \${pad(d.getHours())}:\${pad(d.getMinutes())}:\${pad(d.getSeconds())}\`;
};

let state = { batches: [], activeId: null, cases: [], filter: '', sort: 'ts-desc' };

let batchRequest = 0, caseRequest = 0;
async function loadBatches() {
  const request = ++batchRequest;
  const res = await fetch('/api/batches');
  const data = await res.json();
  if (request !== batchRequest) return;
  state.batches = data.batches;
  if (!state.batches.length) {
    state.activeId = null;
    state.cases = [];
    document.getElementById('hint').textContent = '0 个批次';
    document.getElementById('batches').innerHTML = '<div class="empty">还没有测试报告。<br>运行 <code>pnpm test:e2e-browser</code> 生成。</div>';
    document.getElementById('cases').innerHTML = '';
    return;
  }
  document.getElementById('hint').textContent = state.batches.length + ' 个批次';
  // 默认选最新
  if (!state.activeId || !state.batches.find(b => b.id === state.activeId)) {
    state.activeId = state.batches[0].id;
  }
  renderBatches();
  loadCases(state.activeId);
}

function renderBatches() {
  const root = document.getElementById('batches');
  root.innerHTML = state.batches.map(b => {
    const active = b.id === state.activeId ? 'active' : '';
    const parts = [];
    if (b.passCount) parts.push(\`<span class="pill pass">✓ \${b.passCount}</span>\`);
    if (b.failCount) parts.push(\`<span class="pill fail">✗ \${b.failCount}</span>\`);
    if (b.unknownCount) parts.push(\`<span class="pill">? \${b.unknownCount}</span>\`);
    return \`
      <div class="batch \${active}" data-id="\${b.id}">
        <div class="title">\${fmtTimeShort(b.createdAt)}</div>
        <div class="stats">
          \${parts.join(' ')}
          <span class="num">\${fmtSize(b.totalSize)}</span>
          <button class="del" data-del="\${b.id}" title="删除整批">🗑</button>
        </div>
      </div>\`;
  }).join('');
  root.querySelectorAll('.batch').forEach(el => {
    el.addEventListener('click', (e) => {
      if (e.target.dataset.del) return;
      state.activeId = el.dataset.id;
      renderBatches();
      loadCases(state.activeId);
    });
  });
  root.querySelectorAll('[data-del]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.del;
      if (!confirm('删除批次 ' + id + ' ？此操作不可恢复')) return;
      const res = await fetch('/api/batches/' + encodeURIComponent(id), { method: 'DELETE' });
      if (res.ok) {
        // Invalidate list/case responses that were in flight before the delete.
        batchRequest++;
        caseRequest++;
        if (state.activeId === id) {
          // Search and sort can run before the new batch list arrives.
          state.activeId = null;
          state.cases = [];
          document.getElementById('cases').innerHTML = '';
        }
      }
      loadBatches();
    });
  });
}

async function loadCases(id) {
  const request = ++caseRequest;
  state.cases = [];
  const root = document.getElementById('cases');
  root.innerHTML = '<div class="empty">加载中…</div>';
  try {
    const res = await fetch('/api/batches/' + encodeURIComponent(id));
    if (!res.ok) throw new Error('batch unavailable');
    const data = await res.json();
    if (request !== caseRequest || id !== state.activeId) return;
    state.cases = data.cases;
    renderCases();
  } catch {
    if (request === caseRequest && id === state.activeId) root.innerHTML = '<div class="empty">加载失败</div>';
  }
}

// Keep slashes in the URL so relative data/ and screenshots/ URLs resolve.
const reportPath = file => file.split('/').map(encodeURIComponent).join('/');

function renderCases() {
  const runId = state.activeId;
  let cases = state.cases.slice();
  if (state.filter) {
    const q = state.filter.toLowerCase();
    cases = cases.filter(c => c.title.toLowerCase().includes(q) || c.file.toLowerCase().includes(q));
  }
  const [key, dir] = state.sort.split('-');
  cases.sort((a, b) => {
    if (key === 'status') {
      const rank = { fail: 0, unknown: 1, pass: 2 };
      return rank[a.status] - rank[b.status];
    }
    const cmp = key === 'size' ? a.size - b.size : a.ts - b.ts;
    return dir === 'asc' ? cmp : -cmp;
  });
  const root = document.getElementById('cases');
  if (!cases.length) {
    root.innerHTML = '<div class="empty">这批没有匹配的 case</div>';
    return;
  }
  root.innerHTML = \`
    <table>
      <thead><tr><th style="width:60px">状态</th><th style="width:160px">时间</th><th style="width:90px">大小</th><th>标题</th><th style="width:40px"></th></tr></thead>
      <tbody>
        \${cases.map(c => \`
          <tr>
            <td><span class="dot \${c.status}"></span>\${c.status}</td>
            <td class="num">\${fmtTime(c.ts)}</td>
            <td class="num">\${fmtSize(c.size)}</td>
            <td><a href="/report/\${encodeURIComponent(runId)}/\${reportPath(c.file)}" target="_blank" title="\${escapeHtml(c.file)}">\${escapeHtml(c.title)}</a></td>
            <td><button class="row-del" data-file="\${escapeHtml(c.file)}" title="删除">✕</button></td>
          </tr>\`).join('')}
      </tbody>
    </table>\`;
  root.querySelectorAll('.row-del').forEach(btn => {
    btn.addEventListener('click', async () => {
      const file = btn.dataset.file;
      const action = file.includes('/') ? '删除整份目录报告及其资源 ' : '删除报告 ';
      if (!confirm(action + file + ' ？')) return;
      const res = await fetch('/api/reports/' + encodeURIComponent(runId) + '/' + reportPath(file), { method: 'DELETE' });
      // The user may have switched batches while the delete was in flight.
      // Only mutate the rows that belong to the batch this button was rendered
      // for; a same-named row in the new batch must stay untouched.
      if (res.ok && state.activeId === runId) {
        caseRequest++;
        state.cases = state.cases.filter(c => c.file !== file);
        renderCases();
      }
      loadBatches();
    });
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

document.getElementById('search').addEventListener('input', (e) => { state.filter = e.target.value; renderCases(); });
document.getElementById('sort').addEventListener('change', (e) => { state.sort = e.target.value; renderCases(); });
document.getElementById('refresh').addEventListener('click', () => loadBatches());

loadBatches();
</script>
</body>
</html>`;

// ──────────────────────────────────────────────────────── 启动

function main(): void {
  if (!existsSync(ROOT)) mkdirSync(ROOT, { recursive: true });
  loadCache();
  const { port, host } = parseArgs();
  const server = createServer((req, res) => {
    handle(req, res).catch(() => sendJson(res, 500, { error: 'report unavailable' }));
  });
  server.listen(port, host, () => {
    const bound = server.address();
    const url = `http://${host}:${bound && typeof bound !== 'string' ? bound.port : port}/`;
    console.log(`[report-dashboard] listening on ${url}`);
    console.log(`[report-dashboard] report root: ${RUNS_DIR}`);
  });
}

main();
