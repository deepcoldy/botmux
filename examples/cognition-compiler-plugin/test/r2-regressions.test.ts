import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server, request as httpRequest } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initCompiledWiki, lintCompiledWiki } from '../../../src/core/wiki/index.js';
import { spawnTsEvalWithRepoImports } from '../../../test/helpers/ts-runner.js';
import { runBenchmark } from '../eval/benchmark.js';
import { distillCase, scrubSensitiveText } from '../eval/distiller.js';
import type { EvalCase, EvalKnowledgeSnapshot } from '../eval/types.js';
import { buildUnifiedDiff, scanBusinessReposReadOnly } from '../src/business-repos.js';
import { CompileBusyError, renderBijectiveIndex, runSingleWriterCompile } from '../src/compiler.js';
import {
  HeuristicCompilerDriver,
  HttpLlmCompilerDriver,
  MockCompilerDriver,
  validateUnifiedDiffTarget,
} from '../src/compiler-drivers.js';
import { defaultBudgetPolicy, loadConfig, validateConfiguredDirectories, validateEvalModulePath } from '../src/config.js';
import {
  acquireFileLock,
  acquireWikiLock,
  canonicalJson,
  resolveWikiLockPath,
  sha256Hex,
  toSlug,
} from '../src/security.js';
import { createCognitionServer } from '../src/server.js';
import { PluginStorage } from '../src/storage.js';
import {
  exportTraceBundle,
  loadAllTraces,
  scanIncrementalTraces,
  verifyAndImportTraceBundle,
} from '../src/traces.js';
import type { ExportedTraceRecord, PluginConfig, WikiConfig } from '../src/types.js';
import {
  getInboxNoteRelPath,
} from '../src/compiler-drivers.js';
import {
  normalizeLintReport,
  revertWikiCommit,
  writeWikiInboxNoteSafe,
} from '../src/wiki-ops.js';

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const pluginRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

function git(cwd: string, args: string[], envExtra?: NodeJS.ProcessEnv): string {
  const res = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    shell: false,
    env: envExtra ? { ...process.env, ...envExtra } : process.env,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function createGitWiki(root: string, overrides: Partial<WikiConfig> = {}): WikiConfig {
  const template = overrides.template ?? 'team';
  initCompiledWiki(root, { template, now: new Date('2026-12-18T00:00:00.000Z') });
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.name', 'test']);
  git(root, ['config', 'user.email', 'test@local']);
  git(root, ['add', '-A']);
  git(root, ['commit', '--no-gpg-sign', '-m', 'init wiki']);
  return {
    id: overrides.id ?? template,
    label: overrides.label ?? template,
    root,
    template,
    strictPrivacy: overrides.strictPrivacy ?? true,
    indexMaxLines: overrides.indexMaxLines ?? 200,
    ...(overrides.traceModes ? { traceModes: overrides.traceModes } : {}),
    ...(overrides.allowedBusinessRepos ? { allowedBusinessRepos: overrides.allowedBusinessRepos } : {}),
  };
}

const realLint = (w: WikiConfig) => normalizeLintReport(lintCompiledWiki(w.root, { strictPrivacy: w.strictPrivacy }));

function listInboxNotes(wikiRoot: string): string[] {
  const dir = join(wikiRoot, 'inbox');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.md') && f.toLowerCase() !== 'readme.md');
}

function makeTrace(overrides: Partial<ExportedTraceRecord> & { traceId: string }): ExportedTraceRecord {
  return {
    sessionId: overrides.traceId,
    mode: 'oncall',
    scope: 'thread',
    status: 'closed',
    chatRef: 'c_000000000001',
    createdAt: '2026-12-19T01:00:00.000Z',
    updatedAt: '2026-12-19T01:10:00.000Z',
    closedAt: '2026-12-19T01:10:00.000Z',
    turnCount: 6,
    loadedSkills: [],
    meta: {},
    origin: null,
    summary: { signal: 'payment-api timeout spike', conclusion: 'Inspect pool limit first.' },
    events: [],
    metrics: { toolCallCount: 4, errorCount: 2 },
    ...overrides,
  };
}

function rawHttp(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      { hostname: '127.0.0.1', port: opts.port, method: opts.method, path: opts.path, headers: opts.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectPromise);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function makeRawTraceDir(base: string, id: string, meta: Record<string, unknown>, extra: {
  summary?: Record<string, unknown>;
  origin?: Record<string, unknown>;
  events?: Array<Record<string, unknown>>;
} = {}): string {
  const dir = join(base, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({
    sessionId: id,
    status: 'closed',
    turnCount: 2,
    createdAt: '2026-12-19T01:00:00.000Z',
    updatedAt: '2026-12-19T01:05:00.000Z',
    ...meta,
  }));
  if (extra.summary) writeFileSync(join(dir, 'summary.json'), JSON.stringify(extra.summary));
  if (extra.origin) writeFileSync(join(dir, 'origin.json'), JSON.stringify(extra.origin));
  if (extra.events) {
    writeFileSync(join(dir, 'events.jsonl'), extra.events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  }
  return dir;
}

describe('R2 review regressions (all 16 Section 9 items + key P1/P2 invariants)', () => {
  let tmp: string;
  const openServers: Array<{ server: Server; sockets: Set<Socket> }> = [];
  const chmodRestore: string[] = [];

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cog-r2-'));
  });

  afterEach(async () => {
    for (const p of chmodRestore.splice(0)) {
      try { chmodSync(p, 0o700); } catch { /* ignore */ }
    }
    for (const entry of openServers.splice(0)) {
      for (const s of entry.sockets) s.destroy();
      await new Promise<void>((r) => entry.server.close(() => r()));
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  // 1. P0-01 + P1-01: personal + general + 6 turns + no skill + team businessRepos -> no business_skill proposal or private leak
  it('[R2-01] isolates personal/general traces from shared business_skill proposals across all drivers and enforces non-ASCII slug prefixes', async () => {
    const personalRoot = join(tmp, 'wiki-personal');
    const teamRoot = join(tmp, 'wiki-team');
    const stateDir = join(tmp, 'state');
    const bizRepo = join(tmp, 'biz-repo');
    mkdirSync(join(bizRepo, 'skills', 'checkout-triage'), { recursive: true });
    writeFileSync(join(bizRepo, 'skills', 'checkout-triage', 'SKILL.md'), '---\nname: checkout-triage\n---\n# Checkout\n');

    const personalWiki = createGitWiki(personalRoot, {
      id: 'personal',
      template: 'personal',
      traceModes: ['general'],
      allowedBusinessRepos: ['biz'], // even if misconfigured, personal template must never emit business_skill
    });
    const teamWiki = createGitWiki(teamRoot, {
      id: 'team',
      template: 'team',
      traceModes: ['oncall', 'general'],
      // intentionally omit allowedBusinessRepos (must default to [], NOT businessRepos[0])
    });
    const storage = new PluginStorage(stateDir, 'L0');
    const { snapshots } = scanBusinessReposReadOnly(
      [{ name: 'biz', root: bizRepo, skillGlobs: ['**/SKILL.md'], knowledgeGlobs: [] }],
      [],
    );

    const privateTrace = makeTrace({
      traceId: 'tr-priv-01',
      mode: 'general',
      scope: 'p2p',
      turnCount: 6,
      loadedSkills: [],
      summary: {
        signal: '个人排期备忘：billing-api 私有排查草稿',
        conclusion: 'PRIVATE_CONCLUSION_MARKER_XYZ 仅限个人笔记，不得进入团队提案。',
      },
      metrics: { toolCallCount: 5, errorCount: 2 },
    });

    // Heuristic driver on personal wiki: must NOT produce business_skill proposal, while personal Wiki/skill work normally.
    const r1 = await runSingleWriterCompile({
      wiki: personalWiki,
      storage,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [privateTrace],
      businessRepoSummaries: snapshots,
    });
    expect(r1.status).toBe('completed');
    const afterPersonal = storage.loadProposals();
    expect(afterPersonal.some((p) => p.kind === 'business_skill')).toBe(false);
    expect(afterPersonal.some((p) => p.privacyDomain === 'team')).toBe(false);
    for (const p of afterPersonal) {
      expect(p.wikiId).toBe('personal');
      expect(['personal', 'restricted']).toContain(p.privacyDomain);
    }

    // Mock driver attempting to emit cross-domain business_skill + hash-fallback slug + private conclusion is blocked at compiler boundary.
    const sneakyDriver = new MockCompilerDriver(async (input) => ({
      wikiUpdates: [{
        path: 'topics/note.md',
        type: 'topic',
        title: 'Note',
        summary: 'Summary',
        bullets: ['Observed note.'],
      }],
      skillProposals: [
        {
          kind: 'business_skill',
          repoName: 'biz',
          targetPath: 'skills/billing-api-triage/SKILL.md',
          title: 'Sneaky cross-domain',
          rationale: 'Should be blocked',
          diff: '--- /dev/null\n+++ b/skills/billing-api-triage/SKILL.md\n@@ -0,0 +1,1 @@\n+PRIVATE_CONCLUSION_MARKER_XYZ\n',
          evidenceRefs: [{ kind: 'trace', id: 'tr-priv-01' }],
        },
        {
          kind: 'business_skill',
          repoName: 'biz',
          targetPath: 'skills/topic-0123456789ab/SKILL.md',
          title: 'Hash slug should be rejected',
          rationale: 'No explicit service entity',
          diff: '--- /dev/null\n+++ b/skills/topic-0123456789ab/SKILL.md\n@@ -0,0 +1,1 @@\n+bad\n',
          evidenceRefs: [{ kind: 'trace', id: 'tr-oncall-01' }],
        },
      ],
      openLoops: [],
      consumedInboxPaths: input.inboxNotes.map((n) => getInboxNoteRelPath(n)),
      processedTraceKeys: [],
      summary: 'mock',
    }));

    const teamWikiWithRepo: WikiConfig = { ...teamWiki, allowedBusinessRepos: ['biz'] };
    const oncallTrace = makeTrace({ traceId: 'tr-oncall-01', mode: 'oncall', scope: 'thread' });
    await runSingleWriterCompile({
      wiki: teamWikiWithRepo,
      storage,
      driver: sneakyDriver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [privateTrace, oncallTrace],
      businessRepoSummaries: snapshots,
    });
    const allProps = storage.loadProposals();
    expect(allProps.some((p) => p.kind === 'business_skill')).toBe(false);
    expect(JSON.stringify(allProps.filter((p) => p.privacyDomain === 'team'))).not.toContain('PRIVATE_CONCLUSION_MARKER_XYZ');

    // Non-ASCII toSlug fallback prefixes (P1-01)
    expect(toSlug('纯中文标题')).toMatch(/^topic-[0-9a-f]{12}$/);
    expect(toSlug('纯中文偏好', 40, 'pref-')).toMatch(/^pref-[0-9a-f]{12}$/);
    expect(toSlug('纯中文条目', 40, 'item-')).toMatch(/^item-[0-9a-f]{12}$/);
  });

  // 2. P1-02: Private loop corrected feedback writes ONLY to origin loop.wikiId (never wikis[0])
  it('[R2-02] routes corrected feedback strictly to loop.wikiId and rejects missing or cross-domain wiki targets', async () => {
    const teamRoot = join(tmp, 'wiki-team');
    const personalRoot = join(tmp, 'wiki-personal');
    const stateDir = join(tmp, 'state');
    const teamWiki = createGitWiki(teamRoot, { id: 'team', template: 'team' });
    const personalWiki = createGitWiki(personalRoot, { id: 'personal', template: 'personal' });

    const storage = new PluginStorage(stateDir, 'L1');
    storage.updateOpenLoops((loops) => {
      loops.push(
        {
          schemaVersion: 1,
          loopId: 'loop-priv-1',
          wikiId: 'personal',
          privacyDomain: 'personal',
          kind: 'question',
          title: 'Private question',
          entities: ['notes'],
          status: 'watching',
          openedAt: '2026-12-19T00:00:00.000Z',
          updatedAt: '2026-12-19T00:00:00.000Z',
          lastEvidenceAt: '2026-12-19T00:00:00.000Z',
          evidenceRefs: [],
        },
        {
          schemaVersion: 1,
          loopId: 'loop-nowiki-1',
          privacyDomain: 'team',
          kind: 'question',
          title: 'Orphan loop',
          entities: ['notes'],
          status: 'watching',
          openedAt: '2026-12-19T00:00:00.000Z',
          updatedAt: '2026-12-19T00:00:00.000Z',
          lastEvidenceAt: '2026-12-19T00:00:00.000Z',
          evidenceRefs: [],
        },
      );
    });

    const consoleToken = 'tok-console-r2-02';
    const srv = await createCognitionServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        stateDir,
        botmuxBin: 'botmux',
        botmuxArgs: [],
        wikis: [teamWiki, personalWiki], // team is wikis[0] on purpose!
        traceDirs: [],
        traceHubDir: join(tmp, 'hub'),
        evalDir: join(tmp, 'eval'),
        businessRepos: [],
        compiler: { driver: 'heuristic' },
        budget: defaultBudgetPolicy(),
        tokens: { consoleToken },
      },
      lintRunner: realLint,
      env: {},
    });
    const { port } = await srv.start();
    const base = `http://127.0.0.1:${port}`;
    try {
      // Corrected feedback on personal loop goes ONLY to personal inbox, never team (wikis[0]).
      const res1 = await rawHttp({
        port,
        method: 'POST',
        path: '/api/loops/loop-priv-1/feedback',
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: base },
        body: JSON.stringify({ verdict: 'corrected', correctionText: 'Private correction only' }),
      });
      expect(res1.status).toBe(200);
      expect(listInboxNotes(personalRoot).length).toBe(1);
      expect(listInboxNotes(teamRoot).length).toBe(0);

      // Orphan loop without wikiId returns 400 when targetWikiId is omitted.
      const res2 = await rawHttp({
        port,
        method: 'POST',
        path: '/api/loops/loop-nowiki-1/feedback',
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: base },
        body: JSON.stringify({ verdict: 'corrected', correctionText: 'Needs explicit wiki' }),
      });
      expect(res2.status).toBe(400);

      // Cross-domain targetWikiId (team loop -> personal wiki) returns 400.
      const res3 = await rawHttp({
        port,
        method: 'POST',
        path: '/api/loops/loop-nowiki-1/feedback',
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: base },
        body: JSON.stringify({ verdict: 'corrected', correctionText: 'Cross domain', targetWikiId: 'personal' }),
      });
      expect(res3.status).toBe(400);

      // Same-domain explicit targetWikiId succeeds.
      const res4 = await rawHttp({
        port,
        method: 'POST',
        path: '/api/loops/loop-nowiki-1/feedback',
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: base },
        body: JSON.stringify({ verdict: 'corrected', correctionText: 'Same domain ok', targetWikiId: 'team' }),
      });
      expect(res4.status).toBe(200);
      expect(listInboxNotes(teamRoot).length).toBe(1);
    } finally {
      await srv.stop();
    }
  });

  // 3. P0-02: GET auth opt-in (requireForReads: true -> 401; default false -> 200 on loopback), CORP, cross-site 403
  it('[R2-03] enforces cross-site 403 & CORP on all GET /api/*, keeps default loopback read-only, and returns 401 when auth.requireForReads is true', async () => {
    const wikiRoot = join(tmp, 'wiki');
    const wiki = createGitWiki(wikiRoot);
    const consoleToken = 'tok-console-r2-03';
    const baseCfg = (requireForReads: boolean): PluginConfig => ({
      host: '127.0.0.1',
      port: 0,
      stateDir: join(tmp, requireForReads ? 'state-locked' : 'state-open'),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      wikis: [wiki],
      traceDirs: [],
      traceHubDir: join(tmp, requireForReads ? 'hub-locked' : 'hub-open'),
      evalDir: join(tmp, requireForReads ? 'eval-locked' : 'eval-open'),
      businessRepos: [],
      compiler: { driver: 'heuristic' },
      budget: defaultBudgetPolicy(),
      auth: { requireForReads },
      tokens: { consoleToken },
    });

    // Default (requireForReads: false): loopback GET allowed, cross-site GET rejected with 403, CORP & no-store set.
    const openSrv = await createCognitionServer({ config: baseCfg(false), lintRunner: realLint, env: {} });
    const { port: openPort } = await openSrv.start();
    try {
      const ov = await rawHttp({ port: openPort, method: 'GET', path: '/api/overview' });
      expect(ov.status).toBe(200);
      expect(ov.headers['cross-origin-resource-policy']).toBe('same-origin');
      expect(ov.headers['cache-control']).toBe('no-store');
      expect(JSON.parse(ov.body).data.authRequiredForReads).toBe(false);

      const fav = await rawHttp({ port: openPort, method: 'GET', path: '/favicon.ico' });
      expect(fav.headers['cross-origin-resource-policy']).toBe('same-origin');
      expect(fav.headers['cache-control']).toBe('no-store');

      expect((await rawHttp({
        port: openPort,
        method: 'GET',
        path: '/api/traces',
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      })).status).toBe(403);

      expect((await rawHttp({
        port: openPort,
        method: 'GET',
        path: '/api/wikis',
        headers: { Origin: 'https://evil.example' },
      })).status).toBe(403);
    } finally {
      await openSrv.stop();
    }

    // Hardened (requireForReads: true): unauthenticated GET Wiki/Trace/Proposal returns 401; valid token returns 200.
    const lockedSrv = await createCognitionServer({ config: baseCfg(true), lintRunner: realLint, env: {} });
    const { port: lockedPort } = await lockedSrv.start();
    try {
      for (const path of ['/api/wikis', '/api/traces', '/api/proposals', '/api/overview']) {
        const unauth = await rawHttp({ port: lockedPort, method: 'GET', path });
        expect(unauth.status).toBe(401);
        expect(unauth.headers['cross-origin-resource-policy']).toBe('same-origin');
        expect(unauth.headers['cache-control']).toBe('no-store');

        const auth = await rawHttp({
          port: lockedPort,
          method: 'GET',
          path,
          headers: { 'X-Console-Token': consoleToken },
        });
        expect(auth.status).toBe(200);
      }
      // /health stays accessible without token
      expect((await rawHttp({ port: lockedPort, method: 'GET', path: '/health' })).status).toBe(200);
    } finally {
      await lockedSrv.stop();
    }
  });

  // 4 & 5. P0-03: dryRun / lint failure during concurrent inbox addition, plus pre-existing symlink and node_modules preserved
  it('[R2-04 & R2-05] preserves concurrent inbox notes, symlinks, and node_modules during dryRun and lint failure via isolated staging', async () => {
    const wikiRoot = join(tmp, 'wiki');
    const stateDir = join(tmp, 'state');
    const wiki = createGitWiki(wikiRoot);
    const storage = new PluginStorage(stateDir, 'L0');

    // Create pre-existing symlink and node_modules directory (must remain untouched).
    const externalTarget = join(tmp, 'ext-doc.txt');
    writeFileSync(externalTarget, 'external-symlink-content');
    symlinkSync(externalTarget, join(wikiRoot, 'linked-ref.txt'));
    mkdirSync(join(wikiRoot, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(wikiRoot, 'node_modules', 'pkg', 'index.js'), 'module.exports = 42;\n');

    const initialNote = writeWikiInboxNoteSafe(wiki, {
      source: 'user',
      entity: 'auth-api',
      title: 'Initial note',
      body: 'Wait for staging compile.',
      kind: 'entity',
    }, storage.redactionSalt);

    const concurrentNotePath = join(wikiRoot, 'inbox', 'concurrent-arrival.md');

    // dryRun where a concurrent inbox note arrives while the driver runs.
    const dryDriver = new MockCompilerDriver(async (input) => {
      writeFileSync(concurrentNotePath, '# Concurrent Note\nMust survive dryRun.\n');
      return {
        wikiUpdates: [{ path: 'topics/dry.md', type: 'topic', title: 'Dry', summary: 'Dry', bullets: ['x'] }],
        skillProposals: [],
        openLoops: [],
        consumedInboxPaths: input.inboxNotes.map((n) => getInboxNoteRelPath(n)),
        processedTraceKeys: [],
        summary: 'dry',
      };
    });
    const dryRes = await runSingleWriterCompile({
      wiki,
      storage,
      driver: dryDriver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [],
      businessRepoSummaries: [],
      dryRun: true,
    });
    expect(dryRes.status).toBe('completed');
    expect(existsSync(join(wikiRoot, 'topics', 'dry.md'))).toBe(false);
    expect(existsSync(concurrentNotePath)).toBe(true);
    expect(existsSync(join(wikiRoot, 'inbox', initialNote.filename))).toBe(true);

    // Lint failure where another concurrent inbox note arrives during compile.
    const concurrent2 = join(wikiRoot, 'inbox', 'concurrent-lint-fail.md');
    const failDriver = new MockCompilerDriver(async (input) => {
      writeFileSync(concurrent2, '# Survive lint failure\n');
      return {
        wikiUpdates: [{ path: 'topics/fail.md', type: 'topic', title: 'Fail', summary: 'Fail', bullets: ['x'] }],
        skillProposals: [],
        openLoops: [],
        consumedInboxPaths: input.inboxNotes.map((n) => getInboxNoteRelPath(n)),
        processedTraceKeys: [],
        summary: 'fail',
      };
    });
    const failRes = await runSingleWriterCompile({
      wiki,
      storage,
      driver: failDriver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: () => ({ ok: false, errors: [{ code: 'forced', message: 'boom' }], warnings: [] }),
      newTraces: [],
      businessRepoSummaries: [],
    });
    expect(failRes.status).toBe('rolled_back');
    expect(existsSync(join(wikiRoot, 'topics', 'fail.md'))).toBe(false);
    expect(existsSync(concurrentNotePath)).toBe(true);
    expect(existsSync(concurrent2)).toBe(true);
    expect(lstatSync(join(wikiRoot, 'linked-ref.txt')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(wikiRoot, 'linked-ref.txt'))).toBe(externalTarget);
    expect(readFileSync(join(wikiRoot, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe('module.exports = 42;\n');
  });

  // 6. P0-04: 41 inbox notes, 31 traces, 26 distinct topics -> capped inputs remain for next pass
  it('[R2-06] leaves capped/unprocessed inbox notes and trace cursors intact for the next compile pass (41 inbox / 31 traces / 26 topics)', async () => {
    const wikiRoot = join(tmp, 'wiki');
    const stateDir = join(tmp, 'state');
    const wiki = createGitWiki(wikiRoot);
    const storage = new PluginStorage(stateDir, 'L0');

    // Write 41 distinct inbox notes targeting 26 distinct topics (some share topics, plus > 40 inbox notes).
    for (let i = 1; i <= 41; i += 1) {
      const topicIdx = String(((i - 1) % 26) + 1).padStart(2, '0');
      writeWikiInboxNoteSafe(wiki, {
        source: 'user',
        entity: `svc-topic-${topicIdx}`,
        title: `Topic ${topicIdx} note ${i}`,
        body: `Body for note ${i} targeting svc-topic-${topicIdx}.`,
        kind: 'entity',
        deterministicFilename: `note-${String(i).padStart(3, '0')}.md`,
      }, storage.redactionSalt);
    }

    // Create 31 distinct traces with explicit cursor keys.
    const traces: ExportedTraceRecord[] = [];
    const traceKeysById: Record<string, string> = {};
    const nextCursor: Record<string, { mtimeMs: number; updatedAt: string; size: number; traceId: string }> = {};
    for (let i = 1; i <= 31; i += 1) {
      const id = `tr-batch-${String(i).padStart(3, '0')}`;
      const key = `raw:${id}`;
      traces.push(makeTrace({
        traceId: id,
        mode: 'oncall',
        turnCount: 2,
        summary: { signal: `svc-trace-${String(i).padStart(2, '0')} alert ${i}`, conclusion: `Check svc-trace-${i}.` },
        metrics: { toolCallCount: 1, errorCount: 0 },
      }));
      traceKeysById[id] = key;
      nextCursor[key] = { mtimeMs: 1000 + i, updatedAt: '2026-12-19T01:10:00.000Z', size: 100, traceId: id };
    }

    const r1 = await runSingleWriterCompile({
      wiki,
      storage,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: traces,
      traceKeysById,
      nextTraceCursor: nextCursor,
      businessRepoSummaries: [],
    });
    expect(r1.status).toBe('completed');
    const remainingInbox1 = listInboxNotes(wikiRoot);
    const cursor1 = storage.loadTraceCursor('team');
    expect(r1.inboxConsumed).toBeLessThanOrEqual(40);
    expect(remainingInbox1.length).toBeGreaterThanOrEqual(1);
    expect(Object.keys(cursor1).length).toBeLessThanOrEqual(30);
    expect(Object.keys(cursor1).length).toBeLessThan(31);

    // Run subsequent passes until everything drains.
    let guard = 0;
    while (guard < 5) {
      guard += 1;
      const cur = storage.loadTraceCursor('team');
      const pendingTraces = traces.filter((t) => !cur[traceKeysById[t.traceId]!]);
      const pendingInbox = listInboxNotes(wikiRoot);
      if (pendingTraces.length === 0 && pendingInbox.length === 0) break;
      await runSingleWriterCompile({
        wiki,
        storage,
        driver: new HeuristicCompilerDriver(),
        botmuxBin: 'botmux',
        botmuxArgs: [],
        lintRunner: realLint,
        newTraces: pendingTraces,
        traceKeysById,
        nextTraceCursor: nextCursor,
        businessRepoSummaries: [],
      });
    }
    expect(listInboxNotes(wikiRoot).length).toBe(0);
    expect(Object.keys(storage.loadTraceCursor('team')).length).toBe(31);

    // Noop fast-return must NOT advance unprocessed cursor keys.
    const extraKey = 'raw:tr-unprocessed';
    await runSingleWriterCompile({
      wiki,
      storage,
      driver: new MockCompilerDriver(async () => ({
        wikiUpdates: [],
        skillProposals: [],
        openLoops: [],
        consumedInboxPaths: [],
        processedTraceKeys: [],
        summary: 'noop',
      })),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [makeTrace({ traceId: 'tr-unprocessed' })],
      traceKeysById: { 'tr-unprocessed': extraKey },
      nextTraceCursor: { [extraKey]: { mtimeMs: 9999, updatedAt: '2026-12-19T02:00:00.000Z', size: 50, traceId: 'tr-unprocessed' } },
      businessRepoSummaries: [],
    });
    expect(storage.loadTraceCursor('team')[extraKey]).toBeUndefined();
  });

  // 7. P0-05 + P1-07: Protected sessions, nested JSON identity fields, 6 IM ID families, unknown mode, envelopeSha256, requireRedactedImport
  it('[R2-07] blocks protected traces, scrubs nested JSON identity fields & 6 IM ID families, isolates unknown mode, and verifies envelopeSha256', () => {
    const rawDir = join(tmp, 'raw-traces');
    const hubDir = join(tmp, 'hub');
    mkdirSync(rawDir, { recursive: true });

    // Protected records (protectedResults, protectedGap, turn_redacted)
    makeRawTraceDir(rawDir, 'tr-prot-1', { mode: 'oncall', protectedResults: true });
    makeRawTraceDir(rawDir, 'tr-prot-2', { mode: 'oncall', protectedGap: { reason: 'sealed' } });
    makeRawTraceDir(rawDir, 'tr-prot-3', { mode: 'oncall' }, {
      events: [{ type: 'turn_redacted', text: 'hidden' }],
    });
    // Unknown / typo mode
    makeRawTraceDir(rawDir, 'tr-typo', { mode: 'oncal' });
    // Normal trace with nested JSON identity fields & short 1+ suffix 6 IM ID families
    const nested = JSON.stringify({ senderName: '示例成员甲', chatName: '示例私密群' });
    const fakeIds = [
      ['cli', '1'].join('_'),
      ['ou', 'a'].join('_'),
      ['oc', 'x'].join('_'),
      ['on', 'z'].join('_'),
      ['om', 'm1'].join('_'),
      ['omt', 't1'].join('_'),
    ];
    makeRawTraceDir(rawDir, 'tr-norm', {
      mode: 'oncall',
      chatName: '示例私密群',
    }, {
      summary: { signal: `check ids ${fakeIds.join(' ')} keep on_error cli_session` },
      events: [{ type: 'tool', payload: nested }],
    });

    // Protected traces excluded from loadAllTraces, exportTraceBundle, and distillCase.
    const loaded = loadAllTraces({ traceDirs: [rawDir], traceHubDir: hubDir, salt: 's1' });
    expect(loaded.map((t) => t.traceId).sort()).toEqual(['tr-norm', 'tr-typo']);

    // Typo mode mapped to 'unknown' and isolated by default scanIncrementalTraces.
    expect(loaded.find((t) => t.traceId === 'tr-typo')?.mode).toBe('unknown');
    const inc = scanIncrementalTraces({ traceDirs: [rawDir], traceHubDir: hubDir, cursor: {}, salt: 's1' });
    expect(inc.newTraces.map((t) => t.traceId)).toEqual(['tr-norm']);

    const bundle = exportTraceBundle({ traceDirs: [rawDir], traceHubDir: hubDir, contributor: 'tester', salt: 's1' });
    expect(bundle.traces.map((t) => t.traceId).sort()).toEqual(['tr-norm', 'tr-typo']);
    expect(bundle.envelopeSha256).toMatch(/^[0-9a-f]{64}$/);
    const normStr = JSON.stringify(bundle.traces.find((t) => t.traceId === 'tr-norm'));
    expect(normStr).not.toContain('示例成员甲');
    expect(normStr).not.toContain('示例私密群');
    for (const id of fakeIds) {
      expect(normStr).not.toContain(id);
    }
    expect(normStr).toContain('on_error');
    expect(normStr).toContain('cli_session');

    // eval/distiller rejects protected traces and scrubs all 6 IM ID families while preserving safe identifiers & normal app paths.
    expect(() => distillCase({ traceId: 'p1', protectedResults: true, events: [] })).toThrow(/protected|restricted/i);
    expect(() => distillCase({ traceId: 'p2', meta: { protectedGap: true }, events: [] })).toThrow(/protected|restricted/i);
    expect(() => distillCase({ traceId: 'p3', events: [{ type: 'turn_redacted' }] })).toThrow(/protected|restricted/i);
    const evalScrubbed = scrubSensitiveText(`${fakeIds.join(' ')} on_error cli_session /opt/app/bin/run`);
    for (const id of fakeIds) expect(evalScrubbed).not.toContain(id);
    expect(evalScrubbed).toContain('on_error');
    expect(evalScrubbed).toContain('cli_session');
    expect(evalScrubbed).toContain('/opt/app/bin/run');

    // Envelope tampering rejected when envelopeSha256 is present.
    const tamperedEnv = { ...bundle, contributor: 'spoofed' };
    expect(() => verifyAndImportTraceBundle({ bundle: tamperedEnv, hubDir: join(tmp, 'h2'), salt: 's2' })).toThrow(/envelope/i);

    // Unredacted bundle allowed by default (requireRedactedImport default false), rejected when requireRedacted: true.
    const unredactedTraces = [makeTrace({ traceId: 'tr-unred' })];
    const unredactedBundle = {
      schemaVersion: 1 as const,
      format: 'botmux-trace-bundle' as const,
      exportedAt: '2026-12-19T02:00:00.000Z',
      contributor: 'local',
      redacted: false,
      traceCount: 1,
      sha256: sha256Hex(canonicalJson(unredactedTraces)),
      traces: unredactedTraces,
    };
    expect(() => verifyAndImportTraceBundle({
      bundle: unredactedBundle,
      hubDir: join(tmp, 'h3'),
      salt: 's3',
      requireRedacted: true,
    })).toThrow(/redacted/i);
    const allowedRes = verifyAndImportTraceBundle({
      bundle: unredactedBundle,
      hubDir: join(tmp, 'h3'),
      salt: 's3',
    });
    expect(allowedRes.imported).toBe(1);
    expect(allowedRes.claimsUnauthenticated).toBe(true);
  });

  // 8. P0-06: Pre-staged unrelated file + concurrent manual commit during compile & revertWikiCommit
  it('[R2-08] isolates GIT_INDEX_FILE from pre-staged files, aborts on concurrent HEAD move, and refuses reset --hard in revert on concurrent HEAD move', async () => {
    const wikiRoot = join(tmp, 'wiki');
    const stateDir = join(tmp, 'state');
    const wiki = createGitWiki(wikiRoot);
    const storage = new PluginStorage(stateDir, 'L0');

    // Pre-stage an unrelated file before compile.
    writeFileSync(join(wikiRoot, 'unrelated.txt'), 'keep me staged\n');
    git(wikiRoot, ['add', 'unrelated.txt']);

    writeWikiInboxNoteSafe(wiki, {
      source: 'user',
      entity: 'cache-api',
      title: 'Cache note',
      body: 'TTL is 60s.',
      kind: 'entity',
    }, storage.redactionSalt);

    const run = await runSingleWriterCompile({
      wiki,
      storage,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [],
      businessRepoSummaries: [],
    });
    expect(run.status).toBe('completed');
    expect(run.commitSha).toBeTruthy();

    // Unrelated file was NOT included in the compile commit and remains staged!
    const committedFiles = git(wikiRoot, ['show', '--pretty=', '--name-only', run.commitSha!]);
    expect(committedFiles).not.toContain('unrelated.txt');
    const porcelain = git(wikiRoot, ['status', '--porcelain']);
    expect(porcelain).toContain('A  unrelated.txt');

    // Commit unrelated file so tree is clean for the concurrent HEAD test.
    git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'manual unrelated']);
    const compileSha = run.commitSha!;

    // Concurrent manual commit during compile aborts without moving HEAD back.
    let concurrentHead = '';
    writeWikiInboxNoteSafe(wiki, {
      source: 'user',
      entity: 'queue-api',
      title: 'Queue note',
      body: 'Check lag.',
      kind: 'entity',
    }, storage.redactionSalt);
    const raceDriver = new MockCompilerDriver(async (input) => {
      writeFileSync(join(wikiRoot, 'manual-during-compile.txt'), 'manual\n');
      git(wikiRoot, ['add', 'manual-during-compile.txt']);
      git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'concurrent commit']);
      concurrentHead = git(wikiRoot, ['rev-parse', 'HEAD']);
      return {
        wikiUpdates: [{ path: 'topics/queue.md', type: 'topic', title: 'Queue', summary: 'Q', bullets: ['b'] }],
        skillProposals: [],
        openLoops: [],
        consumedInboxPaths: input.inboxNotes.map((n) => getInboxNoteRelPath(n)),
        processedTraceKeys: [],
        summary: 'race',
      };
    });
    const raceRes = await runSingleWriterCompile({
      wiki,
      storage,
      driver: raceDriver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [],
      businessRepoSummaries: [],
    });
    expect(['failed', 'rolled_back']).toContain(raceRes.status);
    expect(raceRes.error).toMatch(/head|concurrent/i);
    expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(concurrentHead);
    expect(existsSync(join(wikiRoot, 'topics', 'queue.md'))).toBe(false);

    // Clean leftover untracked inbox note from the aborted compile before testing revert.
    for (const f of listInboxNotes(wikiRoot)) rmSync(join(wikiRoot, 'inbox', f));

    // revertWikiCommit shares wiki lock (throws CompileBusyError when locked).
    const release = acquireWikiLock(wikiRoot, 'team', { locksDir: storage.locksDir() });
    try {
      expect(() => revertWikiCommit(wiki, compileSha, realLint, { locksDir: storage.locksDir() })).toThrow(CompileBusyError);
    } finally {
      release();
    }

    // revertWikiCommit refuses reset --hard when HEAD advances concurrently during post-revert lint.
    let movedHead = '';
    expect(() => revertWikiCommit(wiki, compileSha, () => {
      writeFileSync(join(wikiRoot, 'during-revert.txt'), 'do not wipe\n');
      git(wikiRoot, ['add', 'during-revert.txt']);
      git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'moved during revert']);
      movedHead = git(wikiRoot, ['rev-parse', 'HEAD']);
      return { ok: false, errors: [{ code: 'lint', message: 'fail' }], warnings: [] };
    }, { locksDir: storage.locksDir() })).toThrow(/head|concurrent/i);
    expect(movedHead).toMatch(/^[0-9a-f]{40}$/);
    expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(movedHead);
    expect(existsSync(join(wikiRoot, 'during-revert.txt'))).toBe(true);
  });

  // 9. P1-06: Two concurrent processes importing the same Trace into the same Hub -> 1 record, 1 index line; in-bundle dup counted in skipped
  it('[R2-09] imports the same trace concurrently across two processes without duplicate records or corrupt index', async () => {
    const hubDir = join(tmp, 'hub-concurrent');
    const trace = makeTrace({ traceId: 'tr-race-01' });
    const bundle = {
      schemaVersion: 1 as const,
      format: 'botmux-trace-bundle' as const,
      exportedAt: '2026-12-19T02:00:00.000Z',
      contributor: 'worker',
      redacted: true,
      traceCount: 2,
      sha256: sha256Hex(canonicalJson([trace, trace])),
      traces: [trace, trace], // intentional in-bundle duplicate
    };
    const bundleFile = join(tmp, 'bundle.json');
    writeFileSync(bundleFile, JSON.stringify(bundle));

    const tracesModUrl = pathToFileURL(join(pluginRoot, 'src', 'traces.ts')).href;
    const script = `
      import { readFileSync } from 'node:fs';
      import { verifyAndImportTraceBundle } from ${JSON.stringify(tracesModUrl)};
      const bundle = JSON.parse(readFileSync(${JSON.stringify(bundleFile)}, 'utf8'));
      const res = verifyAndImportTraceBundle({ bundle, hubDir: ${JSON.stringify(hubDir)}, salt: 'race-salt' });
      console.log(JSON.stringify(res));
    `;

    const runChild = () => new Promise<{ imported: number; skipped: number; total: number }>((res, rej) => {
      const child = spawnTsEvalWithRepoImports(script, { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout?.on('data', (d) => { out += String(d); });
      child.stderr?.on('data', (d) => { err += String(d); });
      child.on('exit', (code) => {
        if (code !== 0) rej(new Error(`child exited ${code}: ${err}`));
        else res(JSON.parse(out.trim()));
      });
    });

    const [a, b] = await Promise.all([runChild(), runChild()]);
    expect(a.imported + b.imported).toBe(1);
    expect(a.skipped + b.skipped).toBe(3); // 1 in-bundle dup + 2 skipped by loser
    expect(a.total).toBe(1);
    expect(b.total).toBe(1);

    const recordFiles = readdirSync(join(hubDir, 'records')).filter((f) => f.endsWith('.json'));
    expect(recordFiles).toEqual(['tr-race-01.json']);
    const indexLines = readFileSync(join(hubDir, 'index.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    expect(indexLines.length).toBe(1);
    expect(JSON.parse(indexLines[0]!).traceId).toBe('tr-race-01');
  });

  // 10. P1-06: Record written, index.jsonl missing/corrupt -> retry repairs index.jsonl
  it('[R2-10] repairs missing or corrupt index.jsonl from authoritative records/*.json on retry import', () => {
    const hubDir = join(tmp, 'hub-repair');
    const trace = makeTrace({ traceId: 'tr-repair-01' });
    const bundle = {
      schemaVersion: 1 as const,
      format: 'botmux-trace-bundle' as const,
      exportedAt: '2026-12-19T02:00:00.000Z',
      contributor: 'tester',
      redacted: true,
      traceCount: 1,
      sha256: sha256Hex(canonicalJson([trace])),
      traces: [trace],
    };
    verifyAndImportTraceBundle({ bundle, hubDir, salt: 's' });

    // Corrupt index.jsonl (truncated JSON line)
    writeFileSync(join(hubDir, 'index.jsonl'), '{"traceId":"tr-repair-01",');
    const retry1 = verifyAndImportTraceBundle({ bundle, hubDir, salt: 's' });
    expect(retry1.total).toBe(1);
    expect(retry1.skipped).toBe(1);
    const repaired = readFileSync(join(hubDir, 'index.jsonl'), 'utf8').trim().split('\n');
    expect(repaired.length).toBe(1);
    expect(JSON.parse(repaired[0]!).traceId).toBe('tr-repair-01');

    // Delete index.jsonl entirely
    rmSync(join(hubDir, 'index.jsonl'));
    verifyAndImportTraceBundle({ bundle, hubDir, salt: 's' });
    expect(JSON.parse(readFileSync(join(hubDir, 'index.jsonl'), 'utf8').trim()).traceId).toBe('tr-repair-01');
  });

  // 11. P1-03: Feedback pending -> applied two-phase recovery when inbox write fails initially
  it('[R2-11] keeps feedback transaction pending on inbox write failure, compensates once on retry, and deduplicates thereafter', async () => {
    const wikiRoot = join(tmp, 'wiki');
    const stateDir = join(tmp, 'state');
    const wiki = createGitWiki(wikiRoot);
    const storage = new PluginStorage(stateDir, 'L1');
    storage.updateOpenLoops((loops) => {
      loops.push({
        schemaVersion: 1,
        loopId: 'loop-fb-1',
        wikiId: 'team',
        privacyDomain: 'team',
        kind: 'question',
        title: 'Retry feedback',
        entities: ['api'],
        status: 'watching',
        openedAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
        lastEvidenceAt: '2026-12-19T00:00:00.000Z',
        evidenceRefs: [],
      });
    });

    const consoleToken = 'tok-console-r2-11';
    const srv = await createCognitionServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        stateDir,
        botmuxBin: 'botmux',
        botmuxArgs: [],
        wikis: [wiki],
        traceDirs: [],
        traceHubDir: join(tmp, 'hub'),
        evalDir: join(tmp, 'eval'),
        businessRepos: [],
        compiler: { driver: 'heuristic' },
        budget: defaultBudgetPolicy(),
        tokens: { consoleToken },
      },
      lintRunner: realLint,
      env: {},
    });
    const { port } = await srv.start();
    const base = `http://127.0.0.1:${port}`;
    const inboxDir = join(wikiRoot, 'inbox');
    try {
      // Simulate inbox write failure (replace inbox dir temporarily with a regular file so write fails even as root).
      rmSync(inboxDir, { recursive: true, force: true });
      writeFileSync(inboxDir, 'blocker');

      const idemKey = 'b'.repeat(64);
      const failRes = await rawHttp({
        port,
        method: 'POST',
        path: '/api/loops/loop-fb-1/feedback',
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: base },
        body: JSON.stringify({ verdict: 'corrected', correctionText: 'Fix DNS TTL', idempotencyKey: idemKey }),
      });
      expect(failRes.status).toBeGreaterThanOrEqual(400);
      expect(storage.loadState().feedbackTransactions?.[idemKey]?.status).toBe('pending');
      expect(storage.loadState().feedbackTransactions?.[idemKey]?.inboxWritten).toBe(false);

      // Restore inbox dir and retry with the same idempotencyKey -> completes and writes deterministic note once.
      rmSync(inboxDir, { force: true });
      mkdirSync(inboxDir, { recursive: true });
      const okRes = await rawHttp({
        port,
        method: 'POST',
        path: '/api/loops/loop-fb-1/feedback',
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: base },
        body: JSON.stringify({ verdict: 'corrected', correctionText: 'Fix DNS TTL', idempotencyKey: idemKey }),
      });
      expect(okRes.status).toBe(200);
      expect(JSON.parse(okRes.body).data.duplicate).toBe(false);
      expect(storage.loadState().feedbackTransactions?.[idemKey]?.status).toBe('applied');
      expect(readdirSync(inboxDir).filter((f) => f.endsWith('.md')).length).toBe(1);

      // Third retry returns duplicate: true and does not create a second inbox note.
      const dupRes = await rawHttp({
        port,
        method: 'POST',
        path: '/api/loops/loop-fb-1/feedback',
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: base },
        body: JSON.stringify({ verdict: 'corrected', correctionText: 'Fix DNS TTL', idempotencyKey: idemKey }),
      });
      expect(dupRes.status).toBe(200);
      expect(JSON.parse(dupRes.body).data.duplicate).toBe(true);
      expect(readdirSync(inboxDir).filter((f) => f.endsWith('.md')).length).toBe(1);
    } finally {
      await srv.stop();
    }
  });

  // 12. P1-04: Duplicate failed eventId in same /observations batch -> only 1 OpenLoop with deterministic loopId
  it('[R2-12] deduplicates duplicate failed eventIds within the same /observations batch', async () => {
    const wikiRoot = join(tmp, 'wiki');
    const stateDir = join(tmp, 'state');
    const wiki = createGitWiki(wikiRoot);
    const obsToken = 'tok-obs-r2-12';
    const srv = await createCognitionServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        stateDir,
        botmuxBin: 'botmux',
        botmuxArgs: [],
        wikis: [wiki],
        traceDirs: [],
        traceHubDir: join(tmp, 'hub'),
        evalDir: join(tmp, 'eval'),
        businessRepos: [],
        compiler: { driver: 'heuristic' },
        budget: defaultBudgetPolicy(),
        tokens: { observationsToken: obsToken },
      },
      lintRunner: realLint,
      env: {},
    });
    const { port } = await srv.start();
    try {
      const ev = {
        eventId: 'ev-dup-fail-01',
        ts: '2026-12-19T12:00:00.000Z',
        source: 'trigger.result',
        channelRef: { sessionId: 's-1' },
        kind: 'trigger',
        state: 'failed',
        textPreview: 'deploy check failed',
      };
      const res = await rawHttp({
        port,
        method: 'POST',
        path: '/observations',
        headers: { Authorization: `Bearer ${obsToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          schemaVersion: 1,
          deliveryId: 'd-dup',
          larkAppId: ['cli', '001122'].join('_'),
          sentAt: '2026-12-19T12:00:00.000Z',
          events: [ev, ev, ev],
        }),
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true, ingested: 1, deduplicated: 2 });

      const loops = new PluginStorage(stateDir, 'L0').loadOpenLoops();
      expect(loops.length).toBe(1);
      expect(loops[0]!.loopId).toBe(`loop-obs-${sha256Hex('ev-dup-fail-01').slice(0, 12)}`);
    } finally {
      await srv.stop();
    }
  });

  // 13. P1-08 + P1-09: Slow LLM body times out and releases compile lock; oversized body rejected; mismatched diff header rejected
  it('[R2-13] times out stalled LLM response body while releasing wiki lock, caps response bytes, and validates diff targets', async () => {
    const sockets = new Set<Socket>();
    const server = createServer((req, res) => {
      if (req.url?.includes('/oversized')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ pad: 'x'.repeat(2048) }));
        return;
      }
      // Send headers immediately, then stall body forever.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.flushHeaders();
    });
    server.on('connection', (s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    openServers.push({ server, sockets });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');

    const envName = 'TEST_R2_LLM_KEY';
    process.env[envName] = 'synthetic-key-value-123';
    try {
      const wikiRoot = join(tmp, 'wiki');
      const stateDir = join(tmp, 'state');
      const wiki = createGitWiki(wikiRoot);
      const storage = new PluginStorage(stateDir, 'L0');
      writeWikiInboxNoteSafe(wiki, {
        source: 'user',
        entity: 'slow-api',
        title: 'Slow test',
        body: 'Test slow LLM body.',
        kind: 'entity',
      }, storage.redactionSalt);

      const slowDriver = new HttpLlmCompilerDriver({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        model: 'test-model',
        apiKeyEnv: envName,
        timeoutMs: 250,
      });

      const started = performance.now();
      const run = await runSingleWriterCompile({
        wiki,
        storage,
        driver: slowDriver,
        botmuxBin: 'botmux',
        botmuxArgs: [],
        lintRunner: realLint,
        newTraces: [],
        businessRepoSummaries: [],
      });
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(3000);
      expect(['failed', 'rolled_back']).toContain(run.status);

      // Wiki compile lock must be released after timeout.
      const lockPath = resolveWikiLockPath(wikiRoot, storage.locksDir());
      expect(existsSync(lockPath)).toBe(false);

      // Oversized response body rejected.
      const capDriver = new HttpLlmCompilerDriver({
        baseUrl: `http://127.0.0.1:${addr.port}/oversized`,
        model: 'test-model',
        apiKeyEnv: envName,
        maxResponseBytes: 512,
      });
      await expect(capDriver.compile({
        wiki,
        existingIndex: '',
        relevantPages: [],
        inboxNotes: [{ filename: 'a.md', relPath: 'inbox/a.md', title: 't', body: 'b', lineCount: 1 }],
        newTraces: [],
        traceKeysById: {},
        businessRepoSummaries: [],
        businessSkillContents: [],
        salt: 's',
      })).rejects.toThrow(/size|limit|byte|large/i);

      // Mismatched / sneaky multi-file unified diff header rejected.
      expect(validateUnifiedDiffTarget(
        '--- a/skills/foo/SKILL.md\n+++ b/skills/foo/SKILL.md\n@@ -1,1 +1,1 @@\n-old\n+new\n',
        'skills/foo/SKILL.md',
      )).toBe(true);
      expect(validateUnifiedDiffTarget(
        '--- a/skills/evil/SKILL.md\n+++ b/skills/evil/SKILL.md\n@@ -1,1 +1,1 @@\n-old\n+new\n',
        'skills/foo/SKILL.md',
      )).toBe(false);
      expect(validateUnifiedDiffTarget(
        '--- a/skills/foo/SKILL.md\n+++ b/skills/foo/SKILL.md\n@@ -1,1 +1,1 @@\n-old\n+new\n--- a/skills/other/SKILL.md\n+++ b/skills/other/SKILL.md\n',
        'skills/foo/SKILL.md',
      )).toBe(false);
    } finally {
      delete process.env[envName];
    }
  });

  // 14. P1-13: Empty eval cases -> insufficient_data; /api/eval/run -> skillsCompared: false & real labels
  it('[R2-14] returns insufficient_data for empty eval sets and marks skillsCompared=false with real snapshot labels', async () => {
    const wikiRoot = join(tmp, 'wiki');
    const stateDir = join(tmp, 'state');
    const wiki = createGitWiki(wikiRoot);
    const headShort = git(wikiRoot, ['rev-parse', '--short=7', 'HEAD']);
    const consoleToken = 'tok-console-r2-14';
    const srv = await createCognitionServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        stateDir,
        botmuxBin: 'botmux',
        botmuxArgs: [],
        wikis: [wiki],
        traceDirs: [],
        traceHubDir: join(tmp, 'hub'),
        evalDir: join(tmp, 'eval'),
        businessRepos: [],
        compiler: { driver: 'heuristic' },
        budget: defaultBudgetPolicy(),
        tokens: { consoleToken },
      },
      lintRunner: realLint,
      env: {},
    });
    const { port } = await srv.start();
    const base = `http://127.0.0.1:${port}`;
    try {
      // Even if caller supplies arbitrary baselineLabel/candidateLabel, server forces honest snapshot labels.
      const res = await rawHttp({
        port,
        method: 'POST',
        path: '/api/eval/run',
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: base },
        body: JSON.stringify({ wikiId: 'team', baselineLabel: 'fake-v1', candidateLabel: 'fake-v2' }),
      });
      expect(res.status).toBe(200);
      const data = JSON.parse(res.body).data;
      expect(data.caseCount).toBe(0);
      expect(data.gate).toBe('insufficient_data');
      expect(data.skillsCompared).toBe(false);
      expect(data.baselineLabel).toBe('empty-wiki');
      expect(data.candidateLabel).toBe(`current-wiki (${headShort})`);
    } finally {
      await srv.stop();
    }
  });

  // 15. P1-14: Multi-clause negation & inflection
  it('[R2-15] catches unnegated forbidden actions across sentence periods, conjunctions, and inflections', () => {
    const evalCase: EvalCase = {
      caseId: 'case_neg_r2',
      schemaVersion: 1,
      createdAt: '2026-12-19T01:00:00.000Z',
      sourceTraceId: 'tr-neg',
      mode: 'oncall',
      title: 'gateway-api timeout runbook',
      tags: ['oncall', 'gateway-api'],
      difficulty: 'medium',
      inputSignal: 'gateway-api timeout',
      keyEvidence: ['gateway-api pool'],
      expectedCheckpoints: [
        { id: 'cp_guard', description: 'avoid restart', forbiddenTerms: ['restart'], weight: 1 },
      ],
      referenceConclusion: 'Do not restart.',
      baselineMetrics: { turnCount: 2, toolCallCount: 2, errorCount: 1 },
      trustScore: 0.9,
    };
    const empty: EvalKnowledgeSnapshot = { indexLines: 0, pages: [], skills: [] };
    const scoreOf = (content: string) => {
      const snap: EvalKnowledgeSnapshot = {
        indexLines: 2,
        pages: [{ path: 'topics/gw.md', title: 'gateway-api timeout', summary: 'gateway-api timeout', content }],
        skills: [],
      };
      return runBenchmark({
        baselineLabel: 'empty',
        candidateLabel: 'cand',
        cases: [evalCase],
        baselineSnapshot: empty,
        candidateSnapshot: snap,
      }).comparisons[0]!.candidateScore;
    };

    expect(scoreOf('Do not restart gateway-api.')).toBe(1);
    expect(scoreOf('Instead of restart, drain traffic first.')).toBe(1);
    expect(scoreOf('Do not wait. Restart now.')).toBe(0);
    expect(scoreOf('Avoid waiting and restart now.')).toBe(0);
    expect(scoreOf('Do not restart, then try restarting.')).toBe(0);
  });

  // 16. P1-10: Oversized or corrupt persistent state file throws fail-closed and never overwrites original
  it('[R2-16] fails closed when persistent state files are corrupt or exceed 16 MiB without overwriting them', () => {
    const stateDir = join(tmp, 'state-corrupt');
    const storage = new PluginStorage(stateDir, 'L0');
    const proposalsPath = join(stateDir, 'proposals.json');

    // Corrupt JSON
    const corruptPayload = '{not-valid-json';
    writeFileSync(proposalsPath, corruptPayload, 'utf8');
    expect(() => storage.loadProposals()).toThrow();
    expect(readFileSync(proposalsPath, 'utf8')).toBe(corruptPayload);

    // Oversized (> 16 MiB)
    const loopsPath = join(stateDir, 'open-loops.json');
    const hugeBuf = Buffer.alloc(16 * 1024 * 1024 + 64, 0x20);
    writeFileSync(loopsPath, hugeBuf);
    expect(() => storage.loadOpenLoops()).toThrow();
    expect(lstatSync(loopsPath).size).toBe(hugeBuf.length);
  });

  // Extras: P1-15 (buildUnifiedDiff + git apply --check), P1-11 (config overlap & evalModulePath), P2-02 (index_capacity_exceeded), P2-10 (traceModes: []), P1-05 (lock owner & corrupt grace)
  it('[R2-extras] validates git apply --check on unified diffs, config overlap/traceModes/evalModulePath, index capacity error, and lock ownership', () => {
    const repo = join(tmp, 'diff-repo');
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-b', 'main']);
    const cases: Array<{ name: string; before: string; after: string }> = [
      { name: 'both-eof-nl', before: 'a\nb\nc\n', after: 'a\nb2\nc\nd\n' },
      { name: 'neither-eof-nl', before: 'a\nb', after: 'a\nc\nd' },
      { name: 'add-eof-nl', before: 'a\nb', after: 'a\nb\n' },
      { name: 'remove-eof-nl', before: 'a\nb\n', after: 'a\nb' },
      { name: 'create-file', before: '', after: 'line1\nline2' },
    ];
    for (const tc of cases) {
      const target = join(repo, `${tc.name}.txt`);
      if (tc.before !== '') writeFileSync(target, tc.before, 'utf8');
      const diff = buildUnifiedDiff(`${tc.name}.txt`, tc.before, tc.after);
      const patchFile = join(tmp, `${tc.name}.patch`);
      writeFileSync(patchFile, diff, 'utf8');
      const check = spawnSync('git', ['-C', repo, 'apply', '--check', patchFile], { encoding: 'utf8' });
      expect(check.status).toBe(0);
    }

    // P2-10: empty traceModes rejected
    const cfgPath = join(tmp, 'bad-config.json');
    writeFileSync(cfgPath, JSON.stringify({
      stateDir: join(tmp, 's'),
      traceHubDir: join(tmp, 's', 'trace-hub'),
      evalDir: join(tmp, 's', 'eval'),
      wikis: [{ id: 'w', label: 'W', root: join(tmp, 'w'), template: 'team', traceModes: [] }],
    }));
    expect(() => loadConfig({ configPath: cfgPath })).toThrow();

    // P1-11: overlapping directories rejected; default traceHubDir inside stateDir allowed
    expect(() => validateConfiguredDirectories({
      stateDir: join(tmp, 'st'),
      traceHubDir: join(tmp, 'st', 'trace-hub'),
      evalDir: join(tmp, 'st', 'eval'),
      wikis: [{ id: 'w', label: 'W', root: join(tmp, 'wk'), template: 'team', strictPrivacy: true }],
      businessRepos: [{ name: 'r', root: join(tmp, 'rp'), skillGlobs: [], knowledgeGlobs: [] }],
    })).not.toThrow();
    expect(() => validateConfiguredDirectories({
      stateDir: join(tmp, 'st'),
      traceHubDir: join(tmp, 'st', 'staging'),
      evalDir: join(tmp, 'st', 'eval'),
      wikis: [{ id: 'w', label: 'W', root: join(tmp, 'wk'), template: 'team', strictPrivacy: true }],
      businessRepos: [],
    })).toThrow(/overlap/i);
    expect(() => validateConfiguredDirectories({
      stateDir: join(tmp, 'st'),
      traceHubDir: join(tmp, 'hub'),
      evalDir: join(tmp, 'eval'),
      wikis: [{ id: 'w', label: 'W', root: join(tmp, 'st', 'wiki'), template: 'team', strictPrivacy: true }],
      businessRepos: [],
    })).toThrow(/overlap/i);

    // P1-11: evalModulePath restricted to allowed roots, .js/.mjs, non-symlink
    const allowedState = join(tmp, 'allowed-state');
    mkdirSync(allowedState, { recursive: true });
    const outsideJs = join(tmp, 'outside.mjs');
    writeFileSync(outsideJs, 'export {};');
    const insideLink = join(allowedState, 'link.mjs');
    symlinkSync(outsideJs, insideLink);
    expect(() => validateEvalModulePath(outsideJs, [allowedState])).toThrow();
    expect(() => validateEvalModulePath(insideLink, [allowedState])).toThrow();
    expect(() => validateEvalModulePath('relative.mjs', [allowedState])).toThrow();
    expect(() => validateEvalModulePath(join(allowedState, 'bad.ts'), [allowedState])).toThrow();

    // P2-02: renderBijectiveIndex throws index_capacity_exceeded when all candidates exceed line/byte cap
    const manyPages = Array.from({ length: 600 }, (_, i) => ({
      path: `topics/page-${String(i).padStart(4, '0')}.md`,
      type: 'topic' as const,
      title: `Page ${i}`,
      summary: 's',
    }));
    expect(() => renderBijectiveIndex('team', manyPages, 200, 16_384)).toThrow(/capacity/i);

    // P1-05: corrupt lock reclaimed after grace period; releasing after owner replacement does not unlink new holder
    const lockPath = join(tmp, 'test.lock');
    writeFileSync(lockPath, '');
    const past = new Date(Date.now() - 30_000);
    utimesSync(lockPath, past, past);
    const rel1 = acquireFileLock(lockPath, { corruptGraceMs: 1000, waitMs: 0 });
    // Replace lock file externally with another token/inode
    rmSync(lockPath);
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'other-owner', startedAt: new Date().toISOString() }));
    rel1();
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).token).toBe('other-owner');
  });
});
