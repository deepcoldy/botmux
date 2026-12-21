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
  unlinkSync,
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
  buildSkeletonSlimmedSkill,
  getInboxNoteRelPath,
  HeuristicCompilerDriver,
  HttpLlmCompilerDriver,
  MockCompilerDriver,
  validateUnifiedDiffTarget,
} from '../src/compiler-drivers.js';
import { defaultBudgetPolicy, loadConfig, validateConfiguredDirectories, validateEvalModulePath } from '../src/config.js';
import {
  acquireFileLock,
  acquireWikiLock,
  atomicWriteFile,
  canonicalJson,
  ensureSafeSubdir,
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOrigin,
  resolveWikiLockPath,
  SecurityError,
  sha256Hex,
  toSlug,
  writeFileExclusiveAtomic,
} from '../src/security.js';
import { createCognitionServer } from '../src/server.js';
import { MAX_STATE_FILE_BYTES, PluginStorage } from '../src/storage.js';
import {
  exportTraceBundle,
  hasTurnRedactedTypeMarker,
  isProtectedTraceRecord,
  loadAllTraces,
  normalizeIsoTimestamp,
  redactTraceRecord,
  scanIncrementalTraces,
  TurnRedactedJsonlScanner,
  verifyAndImportTraceBundle,
} from '../src/traces.js';
import type { ExportedTraceRecord, PluginConfig, WikiConfig } from '../src/types.js';
import {
  normalizeLintReport,
  RevertLintFailedError,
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
        body: 'Observed note.',
        sources: ['trace:tr-oncall-01'],
        mode: 'create',
      }],
      skillProposals: [
        {
          kind: 'business_skill',
          repoName: 'biz',
          targetPath: 'skills/billing-api-triage/SKILL.md',
          title: 'Sneaky cross-domain',
          rationale: 'Should be blocked',
          beforeContent: '',
          afterContent: 'PRIVATE_CONCLUSION_MARKER_XYZ\n',
          diff: '--- /dev/null\n+++ b/skills/billing-api-triage/SKILL.md\n@@ -0,0 +1,1 @@\n+PRIVATE_CONCLUSION_MARKER_XYZ\n',
          evidenceIds: ['tr-priv-01'],
        },
        {
          kind: 'business_skill',
          repoName: 'biz',
          targetPath: 'skills/topic-0123456789ab/SKILL.md',
          title: 'Hash slug should be rejected',
          rationale: 'No explicit service entity',
          beforeContent: '',
          afterContent: 'bad\n',
          diff: '--- /dev/null\n+++ b/skills/topic-0123456789ab/SKILL.md\n@@ -0,0 +1,1 @@\n+bad\n',
          evidenceIds: ['tr-oncall-01'],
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
        wikiUpdates: [{
          path: 'topics/dry.md',
          type: 'topic',
          title: 'Dry',
          summary: 'Dry',
          body: 'Dry body.',
          sources: input.inboxNotes.map((n) => `inbox:${n.filename}`),
          mode: 'create',
        }],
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
        wikiUpdates: [{
          path: 'topics/fail.md',
          type: 'topic',
          title: 'Fail',
          summary: 'Fail',
          body: 'Fail body.',
          sources: input.inboxNotes.map((n) => `inbox:${n.filename}`),
          mode: 'create',
        }],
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
        wikiUpdates: [{
          path: 'topics/queue.md',
          type: 'topic',
          title: 'Queue',
          summary: 'Q',
          body: 'Queue body.',
          sources: input.inboxNotes.map((n) => `inbox:${n.filename}`),
          mode: 'create',
        }],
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

    // revertWikiCommit lints inside isolated staging (no reset --hard on live wiki), so concurrent HEAD moves during lint stay untouched.
    let movedHead = '';
    expect(() => revertWikiCommit(wiki, compileSha, () => {
      writeFileSync(join(wikiRoot, 'during-revert.txt'), 'do not wipe\n');
      git(wikiRoot, ['add', 'during-revert.txt']);
      git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'moved during revert']);
      movedHead = git(wikiRoot, ['rev-parse', 'HEAD']);
      return { ok: false, errors: [{ gate: 'Gate 3', message: 'fail' }], warnings: [], stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 } };
    }, { locksDir: storage.locksDir(), stateDir })).toThrow(RevertLintFailedError);
    expect(movedHead).toMatch(/^[0-9a-f]{40}$/);
    expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(movedHead);
    expect(existsSync(join(wikiRoot, 'during-revert.txt'))).toBe(true);

    // Even when isolated lint succeeds, a concurrent HEAD move during lint aborts with 409 without touching live HEAD or files.
    let movedHead2 = '';
    expect(() => revertWikiCommit(wiki, compileSha, () => {
      writeFileSync(join(wikiRoot, 'during-revert-ok.txt'), 'keep me too\n');
      git(wikiRoot, ['add', 'during-revert-ok.txt']);
      git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'moved during passing lint']);
      movedHead2 = git(wikiRoot, ['rev-parse', 'HEAD']);
      return { ok: true, errors: [], warnings: [], stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 } };
    }, { locksDir: storage.locksDir(), stateDir })).toThrow(/head|concurrent/i);
    expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(movedHead2);
    expect(existsSync(join(wikiRoot, 'during-revert-ok.txt'))).toBe(true);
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

  // ---- R2-2 Section 8 Regression Matrix (items 1-11; item 12 in web-helpers.test.ts) ----

  // [R2-2-01] R2-P0-01 + R2-P1-01: mixed general/oncall input splits driver calls; unknown ID, forged repo: path, and hash-slug bypass rejected; approval re-verifies repo/wiki binding
  it('[R2-2-01] splits mixed general/oncall batches across isolated driver calls, rejects unknown/forged evidence and hash-slug bypasses, and re-verifies on approval', async () => {
    const wikiRoot = join(tmp, 'wiki-team');
    const stateDir = join(tmp, 'state');
    const bizRepo = join(tmp, 'biz-repo');
    mkdirSync(join(bizRepo, 'skills', 'checkout-triage'), { recursive: true });
    writeFileSync(join(bizRepo, 'skills', 'checkout-triage', 'SKILL.md'), '---\nname: checkout-triage\n---\n# Checkout\n');
    const wiki = createGitWiki(wikiRoot, {
      id: 'team',
      template: 'team',
      traceModes: ['oncall', 'general'],
      allowedBusinessRepos: ['biz'],
    });
    const storage = new PluginStorage(stateDir, 'L0');
    const { snapshots, skillContents } = scanBusinessReposReadOnly(
      [{ name: 'biz', root: bizRepo, skillGlobs: ['**/SKILL.md'], knowledgeGlobs: [] }],
      [],
    );

    const generalSecret = 'GENERAL_ONLY_SECRET_MARKER_9988';
    const generalTrace = makeTrace({
      traceId: 'tr-gen-mix',
      mode: 'general',
      scope: 'chat',
      summary: { signal: generalSecret, conclusion: generalSecret },
    });
    const oncallTrace = makeTrace({
      traceId: 'tr-oncall-mix',
      mode: 'oncall',
      scope: 'thread',
      summary: { signal: 'orders-api latency spike', conclusion: 'Inspect connection pool.' },
    });

    // 1) HTTP LLM driver splits into 2 requests; business pass NEVER receives general trace text.
    const seenRequests: Array<{ system: string; user: Record<string, unknown> }> = [];
    const sockets = new Set<Socket>();
    const llmServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: string }>;
        };
        const system = parsed.messages[0]?.content ?? '';
        const user = JSON.parse(parsed.messages[1]?.content ?? '{}') as Record<string, unknown>;
        seenRequests.push({ system, user });
        const isBizPass = Array.isArray(user.businessRepos) && user.businessRepos.length > 0;
        const reply = isBizPass
          ? {
              wikiUpdates: [],
              skillProposals: [
                {
                  kind: 'business_skill',
                  repoName: 'biz',
                  targetPath: 'skills/unknown-ev/SKILL.md',
                  title: 'Unknown evidence',
                  rationale: 'Should be rejected',
                  evidenceIds: ['tr-does-not-exist'],
                  beforeContent: '',
                  afterContent: '# Bad\n',
                },
                {
                  kind: 'business_skill',
                  repoName: 'biz',
                  targetPath: 'skills/forged-repo/SKILL.md',
                  title: 'Forged repo evidence',
                  rationale: 'Should be rejected',
                  evidenceIds: ['repo:biz:skills/nonexistent/SKILL.md'],
                  beforeContent: '',
                  afterContent: '# Bad\n',
                },
                {
                  kind: 'business_skill',
                  repoName: 'biz',
                  targetPath: 'skills/pref-0123456789ab/SKILL.md',
                  title: 'Hash slug bypass via beforeContent and repo ref',
                  rationale: 'Should be rejected by R2-P1-01',
                  evidenceIds: ['repo:biz:skills/checkout-triage/SKILL.md'],
                  beforeContent: 'forged previous content',
                  afterContent: '# Bypass attempt\n',
                },
                {
                  kind: 'business_skill',
                  repoName: 'biz',
                  targetPath: 'skills/orders-api/SKILL.md',
                  title: 'Valid oncall business skill',
                  rationale: 'Grounded in real oncall trace',
                  evidenceIds: ['tr-oncall-mix'],
                  beforeContent: 'forged before for new file',
                  afterContent: '# Orders API\n',
                },
              ],
              openLoops: [],
              consumedInboxPaths: [],
              processedTraceKeys: ['tr-oncall-mix'],
              summary: 'biz pass',
            }
          : {
              wikiUpdates: [],
              skillProposals: [
                {
                  kind: 'business_skill',
                  repoName: 'biz',
                  targetPath: 'skills/leaked-from-wiki-pass/SKILL.md',
                  title: 'Must be discarded from wiki pass',
                  rationale: 'Wiki pass cannot emit business_skill',
                  evidenceIds: ['tr-oncall-mix'],
                  beforeContent: '',
                  afterContent: '# Leaked\n',
                },
              ],
              openLoops: [],
              consumedInboxPaths: [],
              processedTraceKeys: ['tr-gen-mix', 'tr-oncall-mix'],
              summary: 'wiki pass',
            };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
      });
    });
    llmServer.on('connection', (s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });
    await new Promise<void>((r) => llmServer.listen(0, '127.0.0.1', () => r()));
    openServers.push({ server: llmServer, sockets });
    const llmPort = (llmServer.address() as { port: number }).port;

    const envName = 'TEST_R22_LLM_KEY';
    process.env[envName] = 'synthetic-key-r22';
    try {
      const llmDriver = new HttpLlmCompilerDriver({
        baseUrl: `http://127.0.0.1:${llmPort}/v1`,
        model: 'test-model',
        apiKeyEnv: envName,
      });
      await runSingleWriterCompile({
        wiki,
        storage,
        driver: llmDriver,
        botmuxBin: 'botmux',
        botmuxArgs: [],
        lintRunner: realLint,
        newTraces: [generalTrace, oncallTrace],
        businessRepoSummaries: snapshots,
        businessSkillContents: skillContents,
      });
    } finally {
      delete process.env[envName];
    }

    expect(seenRequests.length).toBe(2);
    const wikiReq = seenRequests[0]!;
    const bizReq = seenRequests[1]!;
    expect(wikiReq.user.businessRepos).toEqual([]);
    expect(JSON.stringify(bizReq.user)).not.toContain(generalSecret);
    expect(JSON.stringify(bizReq.user)).not.toContain('tr-gen-mix');
    expect((bizReq.user.inboxNotes as unknown[]).length).toBe(0);
    expect((bizReq.user.relevantPages as unknown[]).length).toBe(0);

    const saved = storage.loadProposals();
    expect(saved.length).toBe(1);
    expect(saved[0]!.targetPath).toBe('skills/orders-api/SKILL.md');
    expect(saved[0]!.beforeBytes).toBe(0);

    // 2) Even when ONLY oncall non-P2P traces are present, a team wiki with scoped business repos
    // still splits into isolated `wiki` and `business` calls so historical wiki context never enters business requests (R2-3 P1-A);
    // without scoped business repos it stays a single `wiki` call.
    const seenTracks: string[] = [];
    const mockDriver = new MockCompilerDriver(async (inp) => {
      seenTracks.push(inp.compileTrack ?? 'wiki');
      return { wikiUpdates: [], skillProposals: [], openLoops: [], consumedInboxPaths: [], processedTraceKeys: [], summary: 'ok' };
    });
    await runSingleWriterCompile({
      wiki,
      storage,
      driver: mockDriver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [oncallTrace],
      businessRepoSummaries: snapshots,
      businessSkillContents: skillContents,
    });
    expect(seenTracks).toEqual(['wiki', 'business']);

    seenTracks.length = 0;
    await runSingleWriterCompile({
      wiki,
      storage,
      driver: mockDriver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [oncallTrace],
      businessRepoSummaries: [],
    });
    expect(seenTracks).toEqual(['wiki']);

    // 2b) Heuristic driver on mixed general/oncall batch keeps general trace out of business_skill while still proposing oncall business_skill.
    const heurStorage = new PluginStorage(join(tmp, 'state-heur-mix'), 'L0');
    const heurRoot = join(tmp, 'wiki-heur-mix');
    const heurWiki = createGitWiki(heurRoot, {
      id: 'team-heur',
      template: 'team',
      traceModes: ['oncall', 'general'],
      allowedBusinessRepos: ['biz'],
    });
    const heurRes = await runSingleWriterCompile({
      wiki: heurWiki,
      storage: heurStorage,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [generalTrace, oncallTrace],
      businessRepoSummaries: snapshots,
      businessSkillContents: skillContents,
    });
    expect(heurRes.status).toBe('completed');
    const heurBizProps = heurStorage.loadProposals().filter((p) => p.kind === 'business_skill');
    expect(heurBizProps.length).toBe(1);
    expect(heurBizProps[0]!.evidenceIds).toEqual(['tr-oncall-mix']);
    expect(JSON.stringify(heurBizProps)).not.toContain(generalSecret);

    // 3) Approval re-verifies wikiId/template/privacyDomain/allowedBusinessRepos/config.businessRepos.
    const consoleToken = 'tok-r22-01';
    const srv = await createCognitionServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        stateDir,
        botmuxBin: 'botmux',
        botmuxArgs: [],
        wikis: [{ ...wiki, allowedBusinessRepos: [] }], // revoked after proposal creation!
        traceDirs: [],
        traceHubDir: join(tmp, 'hub'),
        evalDir: join(tmp, 'eval'),
        businessRepos: [{ name: 'biz', root: bizRepo, skillGlobs: ['**/SKILL.md'], knowledgeGlobs: [] }],
        compiler: { driver: 'heuristic' },
        budget: defaultBudgetPolicy(),
        tokens: { consoleToken },
      },
      lintRunner: realLint,
      env: {},
    });
    const { port } = await srv.start();
    try {
      const rejectRevoked = await rawHttp({
        port,
        method: 'POST',
        path: `/api/proposals/${saved[0]!.proposalId}/decision`,
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: `http://127.0.0.1:${port}` },
        body: JSON.stringify({ decision: 'approved' }),
      });
      expect([403, 409]).toContain(rejectRevoked.status);
      expect(storage.loadProposals()[0]!.status).toBe('pending');
    } finally {
      await srv.stop();
    }
  });

  // [R2-2-02] R2-P0-03: HTTP LLM omitting consumedInboxPaths/processedTraceKeys acknowledges nothing; proposal/loop caps and invalid filtered items narrow ack
  it('[R2-2-02] refuses full-batch ack when HTTP LLM omits manifests and narrows ack on proposal/openLoop caps or invalid filtered outputs', async () => {
    const sockets = new Set<Socket>();
    let scenario: 'omit' | 'overcap-proposals' | 'overcap-loops' | 'invalid-filtered' = 'omit';
    const llmServer = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        let content: Record<string, unknown>;
        if (scenario === 'omit') {
          content = {
            wikiUpdates: [{
              path: 'topics/only-one.md',
              type: 'topic',
              title: 'Only One',
              summary: 'One',
              body: 'Body.',
              sources: ['inbox:n1.md', 'trace:tr-1'],
              mode: 'create',
            }],
            skillProposals: [],
            openLoops: [],
            summary: 'partial without manifests',
          };
        } else if (scenario === 'overcap-proposals') {
          content = {
            wikiUpdates: [],
            skillProposals: Array.from({ length: 12 }, (_, i) => ({
              kind: 'skill',
              targetPath: `skills/s-${i}/SKILL.md`,
              title: `Skill ${i}`,
              rationale: 'Needed',
              evidenceIds: [`tr-${i}`],
              beforeContent: '',
              afterContent: `# Skill ${i}\n`,
            })),
            openLoops: [],
            consumedInboxPaths: [],
            processedTraceKeys: Array.from({ length: 12 }, (_, i) => `k-${i}`),
            summary: '12 proposals',
          };
        } else if (scenario === 'overcap-loops') {
          content = {
            wikiUpdates: [],
            skillProposals: [],
            openLoops: Array.from({ length: 17 }, (_, i) => ({
              kind: 'question',
              title: `Loop ${i}`,
              entities: ['api'],
              evidenceRefs: [`trace:tr-${i}`],
            })),
            consumedInboxPaths: [],
            processedTraceKeys: Array.from({ length: 17 }, (_, i) => `k-${i}`),
            summary: '17 loops',
          };
        } else {
          content = {
            wikiUpdates: [
              { path: 'topics/valid.md', type: 'topic', title: 'Valid', summary: 'V', body: 'Real body', sources: ['inbox:n1.md'], mode: 'create' },
              { path: 'topics/bad.md', type: 'topic', title: 'Bad', summary: 'B', body: '', sources: ['inbox:n2.md'], mode: 'create' },
            ],
            skillProposals: [],
            openLoops: [],
            consumedInboxPaths: ['inbox/n1.md', 'inbox/n2.md'],
            processedTraceKeys: [],
            summary: 'mixed valid and invalid',
          };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
      });
    });
    llmServer.on('connection', (s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });
    await new Promise<void>((r) => llmServer.listen(0, '127.0.0.1', () => r()));
    openServers.push({ server: llmServer, sockets });
    const port = (llmServer.address() as { port: number }).port;

    const envName = 'TEST_R22_02_KEY';
    process.env[envName] = 'synthetic-key-02';
    const wiki: WikiConfig = { id: 'team', label: 'Team', root: tmp, template: 'team', strictPrivacy: true };
    try {
      const driver = new HttpLlmCompilerDriver({ baseUrl: `http://127.0.0.1:${port}/v1`, model: 'm', apiKeyEnv: envName });

      scenario = 'omit';
      const omitOut = await driver.compile({
        wiki,
        inboxNotes: [{ filename: 'n1.md', content: 'a' }, { filename: 'n2.md', content: 'b' }],
        newTraces: [makeTrace({ traceId: 'tr-1' }), makeTrace({ traceId: 'tr-2' })],
        traceKeysById: { 'tr-1': 'k-1', 'tr-2': 'k-2' },
        existingIndex: '',
        relevantPages: [],
        businessRepoSummaries: [],
        salt: 's',
      });
      expect(omitOut.consumedInboxPaths).toEqual([]);
      expect(omitOut.processedTraceKeys).toEqual([]);

      scenario = 'overcap-proposals';
      const propTraces = Array.from({ length: 12 }, (_, i) => makeTrace({ traceId: `tr-${i}` }));
      const propKeys = Object.fromEntries(propTraces.map((t, i) => [t.traceId, `k-${i}`]));
      const propOut = await driver.compile({
        wiki,
        inboxNotes: [],
        newTraces: propTraces,
        traceKeysById: propKeys,
        existingIndex: '',
        relevantPages: [],
        businessRepoSummaries: [],
        salt: 's',
      });
      expect(propOut.skillProposals.length).toBe(10);
      expect(propOut.processedTraceKeys).toEqual(Array.from({ length: 10 }, (_, i) => `k-${i}`));

      scenario = 'overcap-loops';
      const loopTraces = Array.from({ length: 17 }, (_, i) => makeTrace({ traceId: `tr-${i}` }));
      const loopKeys = Object.fromEntries(loopTraces.map((t, i) => [t.traceId, `k-${i}`]));
      const loopOut = await driver.compile({
        wiki,
        inboxNotes: [],
        newTraces: loopTraces,
        traceKeysById: loopKeys,
        existingIndex: '',
        relevantPages: [],
        businessRepoSummaries: [],
        salt: 's',
      });
      expect(loopOut.openLoops.length).toBe(15);
      expect(loopOut.processedTraceKeys).toEqual(Array.from({ length: 15 }, (_, i) => `k-${i}`));

      scenario = 'invalid-filtered';
      const invOut = await driver.compile({
        wiki,
        inboxNotes: [{ filename: 'n1.md', content: 'a' }, { filename: 'n2.md', content: 'b' }],
        newTraces: [],
        existingIndex: '',
        relevantPages: [],
        businessRepoSummaries: [],
        salt: 's',
      });
      expect(invOut.wikiUpdates.length).toBe(1);
      expect(invOut.consumedInboxPaths).toEqual(['inbox/n1.md']);
    } finally {
      delete process.env[envName];
    }
  });

  // [R2-2-03] R2-P0-03: all proposals rejected by privacy check -> cursor does not advance; noop fast-return skips cursor when lint fails or dryRun
  it('[R2-2-03] does not advance trace cursor when all proposals are rejected by privacy checks or when noop fast-return fails lint', async () => {
    const wikiRoot = join(tmp, 'wiki');
    const stateDir = join(tmp, 'state');
    const wiki = createGitWiki(wikiRoot, { id: 'team', template: 'team', allowedBusinessRepos: ['biz'] });
    const storage = new PluginStorage(stateDir, 'L0');
    const trace = makeTrace({ traceId: 'tr-rej-1', mode: 'oncall', scope: 'thread' });
    const cursorKey = 'raw:tr-rej-1';
    const nextCursor = { [cursorKey]: { mtimeMs: 1, updatedAt: trace.updatedAt, size: 10, traceId: trace.traceId } };

    // All proposals rejected by privacy check (repo not scanned / unknown evidence).
    const res1 = await runSingleWriterCompile({
      wiki,
      storage,
      driver: new MockCompilerDriver(async () => ({
        wikiUpdates: [],
        skillProposals: [{
          kind: 'business_skill',
          repoName: 'biz',
          targetPath: 'skills/x/SKILL.md',
          title: 'Rejected',
          rationale: 'Unverified evidence',
          evidenceIds: ['unknown-id'],
          beforeContent: '',
          afterContent: '# X\n',
        }],
        openLoops: [],
        consumedInboxPaths: [],
        processedTraceKeys: [cursorKey],
        summary: 'only rejected proposal',
      })),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [trace],
      traceKeysById: { [trace.traceId]: cursorKey },
      nextTraceCursor: nextCursor,
      businessRepoSummaries: [],
    });
    expect(res1.status).toBe('noop');
    expect(storage.loadTraceCursor('team')[cursorKey]).toBeUndefined();

    // Clean 0-output review with explicit ack, but lint fails -> cursor must NOT advance.
    const cleanDriver = new MockCompilerDriver(async () => ({
      wikiUpdates: [],
      skillProposals: [],
      openLoops: [],
      consumedInboxPaths: [],
      processedTraceKeys: [cursorKey],
      summary: 'reviewed clean',
    }));
    const res2 = await runSingleWriterCompile({
      wiki,
      storage,
      driver: cleanDriver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: () => ({ ok: false, errors: [{ gate: 'Gate 1', message: 'broken' }], warnings: [], stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 } }),
      newTraces: [trace],
      traceKeysById: { [trace.traceId]: cursorKey },
      nextTraceCursor: nextCursor,
      businessRepoSummaries: [],
    });
    expect(res2.lintOk).toBe(false);
    expect(storage.loadTraceCursor('team')[cursorKey]).toBeUndefined();

    // Clean 0-output review with dryRun -> cursor must NOT advance.
    await runSingleWriterCompile({
      wiki,
      storage,
      driver: cleanDriver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [trace],
      traceKeysById: { [trace.traceId]: cursorKey },
      nextTraceCursor: nextCursor,
      businessRepoSummaries: [],
      dryRun: true,
    });
    expect(storage.loadTraceCursor('team')[cursorKey]).toBeUndefined();

    // Clean 0-output review with lint passing -> explicit ack advances cursor.
    await runSingleWriterCompile({
      wiki,
      storage,
      driver: cleanDriver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [trace],
      traceKeysById: { [trace.traceId]: cursorKey },
      nextTraceCursor: nextCursor,
      businessRepoSummaries: [],
    });
    expect(storage.loadTraceCursor('team')[cursorKey]?.traceId).toBe(trace.traceId);
  });

  // [R2-2-04] R2-P0-02: first real file written then concurrently edited, second file fails to publish -> preserve live edit, recreated inbox, and backup dir
  it('[R2-2-04] preserves concurrent live edits, recreated inbox notes, and backup directory on rollback conflict', async () => {
    const wikiRoot = join(tmp, 'wiki');
    const stateDir = join(tmp, 'state');
    const wiki = createGitWiki(wikiRoot);
    const storage = new PluginStorage(stateDir, 'L0');

    mkdirSync(join(wikiRoot, 'topics'), { recursive: true });
    const aPath = join(wikiRoot, 'topics', 'alpha.md');
    const bPath = join(wikiRoot, 'topics', 'beta.md');
    writeFileSync(aPath, '---\ntitle: "Alpha"\ntype: topic\nupdated: 2026-12-18\nsummary: "A"\n---\n\n# Alpha\n\nOriginal A.\n');
    writeFileSync(bPath, '---\ntitle: "Beta"\ntype: topic\nupdated: 2026-12-18\nsummary: "B"\n---\n\n# Beta\n\nOriginal B.\n');
    git(wikiRoot, ['add', '-A']);
    git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'add alpha and beta']);

    const driver = new MockCompilerDriver(async () => ({
      wikiUpdates: [
        { path: 'topics/alpha.md', type: 'topic', title: 'Alpha', summary: 'A2', body: 'Compiled A', sources: ['s'], mode: 'replace' },
        { path: 'topics/beta.md', type: 'topic', title: 'Beta', summary: 'B2', body: 'Compiled B', sources: ['s'], mode: 'replace' },
        { path: 'topics/gamma-new.md', type: 'topic', title: 'Gamma', summary: 'G', body: 'Compiled G', sources: ['s'], mode: 'create' },
      ],
      skillProposals: [],
      openLoops: [],
      consumedInboxPaths: [],
      processedTraceKeys: [],
      summary: 'multi write',
    }));

    // actualWrites is sorted ASCII: index.md, log.md, topics/alpha.md, topics/beta.md, topics/gamma-new.md
    // Right after alpha.md is written, user concurrently edits alpha.md AND modifies beta.md so beta.md publish aborts.
    const res = await runSingleWriterCompile({
      wiki,
      storage,
      driver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [],
      businessRepoSummaries: [],
      onFileWritten: (relPath) => {
        if (relPath === 'topics/alpha.md') {
          writeFileSync(aPath, 'USER_CONCURRENT_EDIT_ALPHA\n');
          writeFileSync(bPath, 'USER_CONCURRENT_EDIT_BETA\n');
        }
      },
    });
    expect(res.status).toBe('failed');
    expect(readFileSync(aPath, 'utf8')).toBe('USER_CONCURRENT_EDIT_ALPHA\n');
    expect(readFileSync(bPath, 'utf8')).toBe('USER_CONCURRENT_EDIT_BETA\n');
    expect(existsSync(join(wikiRoot, 'topics', 'gamma-new.md'))).toBe(false);
    expect(res.error).toMatch(/backup preserved at /i);
    const match = /backup preserved at ([^)]+)\)/.exec(res.error ?? '');
    expect(match?.[1]).toBeTruthy();
    expect(existsSync(match![1]!)).toBe(true);
    expect(readFileSync(join(match![1]!, 'topics', 'alpha.md'), 'utf8')).toContain('Original A.');

    // Recreated deleted inbox note & concurrently edited newly created file during post-publish failure are also preserved.
    const wikiRoot2 = join(tmp, 'wiki2');
    const stateDir2 = join(tmp, 'state2');
    const wiki2 = createGitWiki(wikiRoot2);
    const storage2 = new PluginStorage(stateDir2, 'L0');
    const note = writeWikiInboxNoteSafe(wiki2, {
      source: 'user',
      entity: 'delta-api',
      title: 'Delta',
      body: 'Original inbox note',
      kind: 'entity',
      deterministicFilename: 'delta.md',
    }, storage2.redactionSalt);
    const origAppendRun = storage2.appendCompilerRun.bind(storage2);
    let injected = false;
    storage2.appendCompilerRun = (run) => {
      if (!injected) {
        injected = true;
        // Recreate deleted inbox file and concurrently edit the newly created page before failing run persistence.
        writeFileSync(join(wikiRoot2, 'inbox', note.filename), 'RECREATED_BY_OTHER_PROCESS\n');
        writeFileSync(join(wikiRoot2, 'topics', 'delta-new.md'), 'USER_EDITED_NEW_FILE\n');
        throw new Error('simulated appendCompilerRun failure');
      }
      origAppendRun(run);
    };
    const res2 = await runSingleWriterCompile({
      wiki: wiki2,
      storage: storage2,
      driver: new MockCompilerDriver(async (input) => ({
        wikiUpdates: [{ path: 'topics/delta-new.md', type: 'topic', title: 'Delta New', summary: 'D', body: 'Compiled D', sources: [`inbox:${note.filename}`], mode: 'create' }],
        skillProposals: [],
        openLoops: [],
        consumedInboxPaths: input.inboxNotes.map((n) => getInboxNoteRelPath(n)),
        processedTraceKeys: [],
        summary: 'delta',
      })),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [],
      businessRepoSummaries: [],
    });
    expect(res2.status).toBe('failed');
    expect(readFileSync(join(wikiRoot2, 'inbox', note.filename), 'utf8')).toBe('RECREATED_BY_OTHER_PROCESS\n');
    expect(readFileSync(join(wikiRoot2, 'topics', 'delta-new.md'), 'utf8')).toBe('USER_EDITED_NEW_FILE\n');
  });

  // [R2-2-05] R2-P0-04 + R2-P0-07 + R2-P1-12: cursor stays untouched when appendCompilerRun fails, rolls back when saveTraceCursor fails, hash-object stages exact published bytes, and initial commit rolls back safely
  it('[R2-2-05] keeps cursor consistent on run-record or cursor failure, stages exact published bytes, and compensates initial commits', async () => {
    const wikiRoot = join(tmp, 'wiki');
    const stateDir = join(tmp, 'state');
    const wiki = createGitWiki(wikiRoot);
    const storage = new PluginStorage(stateDir, 'L0');
    const trace = makeTrace({ traceId: 'tr-cur-1', mode: 'oncall', scope: 'thread' });
    const key = 'raw:tr-cur-1';
    const nextCursor = { [key]: { mtimeMs: 100, updatedAt: trace.updatedAt, size: 50, traceId: trace.traceId } };
    const headBefore = git(wikiRoot, ['rev-parse', 'HEAD']);

    // 1) appendCompilerRun throws -> cursor is NEVER saved and wiki commit rolls back.
    const origAppend = storage.appendCompilerRun.bind(storage);
    let saveCursorCalls = 0;
    const origSaveCursor = storage.saveTraceCursor.bind(storage);
    storage.saveTraceCursor = (cur, wikiId) => {
      saveCursorCalls += 1;
      origSaveCursor(cur, wikiId);
    };
    let failOnce = true;
    storage.appendCompilerRun = (run) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('disk full on compiler-runs.json');
      }
      origAppend(run);
    };
    const driver = new MockCompilerDriver(async () => ({
      wikiUpdates: [{ path: 'topics/cur.md', type: 'topic', title: 'Cur', summary: 'C', body: 'Compiled body', sources: ['trace:tr-cur-1'], mode: 'create' }],
      skillProposals: [],
      openLoops: [],
      consumedInboxPaths: [],
      processedTraceKeys: [key],
      summary: 'cur',
    }));
    const r1 = await runSingleWriterCompile({
      wiki,
      storage,
      driver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [trace],
      traceKeysById: { [trace.traceId]: key },
      nextTraceCursor: nextCursor,
      businessRepoSummaries: [],
    });
    expect(r1.status).toBe('failed');
    expect(saveCursorCalls).toBe(0);
    expect(storage.loadTraceCursor('team')[key]).toBeUndefined();
    expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(existsSync(join(wikiRoot, 'topics', 'cur.md'))).toBe(false);

    // 2) saveTraceCursor mutates disk and then throws -> catch restores previous cursor snapshot.
    const prevKey = 'raw:tr-prev';
    origSaveCursor({ [prevKey]: { mtimeMs: 1, updatedAt: '2026-12-18T00:00:00.000Z', size: 1, traceId: 'tr-prev' } }, 'team');
    let throwCursorOnce = true;
    storage.saveTraceCursor = (cur, wikiId) => {
      origSaveCursor(cur, wikiId);
      if (throwCursorOnce) {
        throwCursorOnce = false;
        throw new Error('simulated post-write cursor failure');
      }
    };
    const r2 = await runSingleWriterCompile({
      wiki,
      storage,
      driver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [trace],
      traceKeysById: { [trace.traceId]: key },
      nextTraceCursor: nextCursor,
      businessRepoSummaries: [],
    });
    expect(r2.status).toBe('failed');
    expect(storage.loadTraceCursor('team')[key]).toBeUndefined();
    expect(storage.loadTraceCursor('team')[prevKey]?.traceId).toBe('tr-prev');
    expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(headBefore);

    // 3) hash-object stages exact in-memory published bytes even if working tree is edited before commit.
    storage.saveTraceCursor = origSaveCursor;
    const r3 = await runSingleWriterCompile({
      wiki,
      storage,
      driver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [trace],
      traceKeysById: { [trace.traceId]: key },
      nextTraceCursor: nextCursor,
      businessRepoSummaries: [],
      onFileWritten: (relPath) => {
        if (relPath === 'topics/cur.md') {
          writeFileSync(join(wikiRoot, 'topics', 'cur.md'), 'CONCURRENT_LIVE_EDIT_NOT_COMMITTED\n');
        }
      },
    });
    expect(r3.status).toBe('completed');
    const committedBlob = git(wikiRoot, ['show', `${r3.commitSha}:topics/cur.md`]);
    expect(committedBlob).toContain('Compiled body');
    expect(committedBlob).not.toContain('CONCURRENT_LIVE_EDIT_NOT_COMMITTED');
    expect(readFileSync(join(wikiRoot, 'topics', 'cur.md'), 'utf8')).toBe('CONCURRENT_LIVE_EDIT_NOT_COMMITTED\n');
    expect(r3.warnings?.some((w) => w.includes('topics/cur.md'))).toBe(true);

    // 4) Initial commit (!headBefore) rollback deletes refs/heads/main when state persistence fails.
    const unbornRoot = join(tmp, 'wiki-unborn');
    const unbornState = join(tmp, 'state-unborn');
    initCompiledWiki(unbornRoot, { template: 'team', now: new Date('2026-12-18T00:00:00.000Z') });
    git(unbornRoot, ['init', '-b', 'main']);
    const unbornWiki: WikiConfig = { id: 'unborn', label: 'Unborn', root: unbornRoot, template: 'team', strictPrivacy: true };
    const unbornStorage = new PluginStorage(unbornState, 'L0');
    const origUnbornAppend = unbornStorage.appendCompilerRun.bind(unbornStorage);
    let failUnborn = true;
    unbornStorage.appendCompilerRun = (run) => {
      if (failUnborn) {
        failUnborn = false;
        throw new Error('fail after initial commit');
      }
      origUnbornAppend(run);
    };
    const r4 = await runSingleWriterCompile({
      wiki: unbornWiki,
      storage: unbornStorage,
      driver: new MockCompilerDriver(async () => ({
        wikiUpdates: [{ path: 'topics/first.md', type: 'topic', title: 'First', summary: 'F', body: 'First body', sources: ['s'], mode: 'create' }],
        skillProposals: [],
        openLoops: [],
        consumedInboxPaths: [],
        processedTraceKeys: [],
        summary: 'first',
      })),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [],
      businessRepoSummaries: [],
    });
    expect(r4.status).toBe('failed');
    const headCheck = spawnSync('git', ['-C', unbornRoot, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' });
    expect(headCheck.status).not.toBe(0);
    expect(existsSync(join(unbornRoot, 'topics', 'first.md'))).toBe(false);
  });

  // [R2-2-06] R2-P0-05: streaming turn_redacted scan beyond 200 events and > 4 MiB, fail-closed on unreadable events.jsonl, display cap stays 200
  it('[R2-2-06] detects turn_redacted past 200 events and 4 MiB via streaming scan while keeping 200-event display cap and failing closed on unreadable files', () => {
    // Unit checks for linear-time scanner: escaped quote ignored, even backslashes & whitespace matched.
    expect(hasTurnRedactedTypeMarker(Buffer.from('{"type":"turn_redacted"}'))).toBe(true);
    expect(hasTurnRedactedTypeMarker(Buffer.from('{"type"  \t :   "turn_redacted"}'))).toBe(true);
    expect(hasTurnRedactedTypeMarker(Buffer.from('{"text":"\\"type\\":\\"turn_redacted\\""}'))).toBe(false);
    expect(hasTurnRedactedTypeMarker(Buffer.from('{"a":"\\\\","type":"turn_redacted"}'))).toBe(true);
    expect(hasTurnRedactedTypeMarker(Buffer.from('{"a":"\\\\\\"type\\":\\"turn_redacted\\""}'))).toBe(false);

    const rawDir = join(tmp, 'raw');
    const hubDir = join(tmp, 'hub');
    mkdirSync(rawDir, { recursive: true });

    // 1) turn_redacted at event #201.
    const events201 = [
      ...Array.from({ length: 200 }, (_, i) => ({ type: 'tool', seq: i })),
      { type: 'turn_redacted', reason: 'secret' },
    ];
    makeRawTraceDir(rawDir, 'tr-201', { mode: 'oncall', scope: 'thread' }, { events: events201 });

    // 2) 250 clean events -> display capped at 200, NOT protected.
    const events250Clean = Array.from({ length: 250 }, (_, i) => ({
      type: 'tool',
      seq: i,
      note: 'quoted \\"type\\":\\"turn_redacted\\" inside text',
    }));
    makeRawTraceDir(rawDir, 'tr-250-clean', { mode: 'oncall', scope: 'thread' }, { events: events250Clean });

    // 3) > 4 MiB events.jsonl with turn_redacted split right across a 64 KiB boundary at 4 MiB + 64 KiB.
    const bigDir = makeRawTraceDir(rawDir, 'tr-over-4m', { mode: 'oncall', scope: 'thread' });
    const bigPath = join(bigDir, 'events.jsonl');
    const firstLine = `${JSON.stringify({ type: 'note', text: 'first' })}\n`;
    const targetBoundary = 4 * 1024 * 1024 + 64 * 1024;
    const prefix = '{"type":"note","pad":"';
    const marker = '","type"\t: "turn_redacted"}\n';
    // Place the marker so `"type"` starts before targetBoundary and `"turn_redacted"` ends after it.
    const padLen = targetBoundary - firstLine.length - prefix.length - 6;
    writeFileSync(bigPath, `${firstLine}${prefix}${'a'.repeat(padLen)}${marker}`, 'utf8');

    // 4) Unreadable / non-regular events.jsonl (directory & symlink) -> fail-closed protected/unverifiable.
    const badDirTrace = makeRawTraceDir(rawDir, 'tr-unreadable-dir', { mode: 'oncall', scope: 'thread' });
    mkdirSync(join(badDirTrace, 'events.jsonl'));
    const badLinkTrace = makeRawTraceDir(rawDir, 'tr-unreadable-link', { mode: 'oncall', scope: 'thread' });
    const extEvents = join(tmp, 'ext-events.jsonl');
    writeFileSync(extEvents, '{"type":"note"}\n');
    symlinkSync(extEvents, join(badLinkTrace, 'events.jsonl'));

    const visible = loadAllTraces({ traceDirs: [rawDir], traceHubDir: hubDir, salt: 's', redact: true });
    const visibleIds = visible.map((t) => t.traceId);
    expect(visibleIds).toEqual(['tr-250-clean']);
    expect(visible[0]!.events.length).toBe(200);

    const scanned = scanIncrementalTraces({ traceDirs: [rawDir], traceHubDir: hubDir, cursor: {}, salt: 's' });
    expect(scanned.newTraces.map((t) => t.traceId)).toEqual(['tr-250-clean']);

    const bundle = exportTraceBundle({ traceDirs: [rawDir], traceHubDir: hubDir, salt: 's', redact: true });
    expect(bundle.traces.map((t) => t.traceId)).toEqual(['tr-250-clean']);

    const withProtected = loadAllTraces({ traceDirs: [rawDir], traceHubDir: hubDir, salt: 's', redact: true, includeProtected: true });
    const byId = new Map(withProtected.map((t) => [t.traceId, t]));
    expect(isProtectedTraceRecord(byId.get('tr-201'))).toBe(true);
    expect(isProtectedTraceRecord(byId.get('tr-over-4m'))).toBe(true);
    expect(isProtectedTraceRecord(byId.get('tr-unreadable-dir'))).toBe(true);
    expect(isProtectedTraceRecord(byId.get('tr-unreadable-link'))).toBe(true);
    expect(byId.get('tr-unreadable-dir')?.meta.unverifiable).toBe(true);
    expect(() => distillCase(byId.get('tr-over-4m'))).toThrow();
    expect(() => distillCase(byId.get('tr-unreadable-dir'))).toThrow();
    expect(() => distillCase({ traceId: 't-raw', meta: { unverifiable: true }, events: [] })).toThrow();
  });

  // [R2-2-07] R2-P0-06: tracked file modified during revert lint while HEAD stays unchanged -> edit preserved
  it('[R2-2-07] preserves uncommitted tracked-file edits when revert lint fails or passes with unchanged HEAD', () => {
    const wikiRoot = join(tmp, 'wiki');
    const stateDir = join(tmp, 'state');
    const wiki = createGitWiki(wikiRoot);
    new PluginStorage(stateDir, 'L0');

    mkdirSync(join(wikiRoot, 'topics'), { recursive: true });
    writeFileSync(join(wikiRoot, 'topics', 'keep.md'), '---\ntitle: "Keep"\ntype: topic\nupdated: 2026-12-18\nsummary: "K"\n---\n\n# Keep\n\nv1\n');
    git(wikiRoot, ['add', '-A']);
    git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'add keep']);

    writeFileSync(join(wikiRoot, 'topics', 'revert-me.md'), '---\ntitle: "Rev"\ntype: topic\nupdated: 2026-12-18\nsummary: "R"\n---\n\n# Rev\n');
    const idx = readFileSync(join(wikiRoot, 'index.md'), 'utf8');
    writeFileSync(join(wikiRoot, 'index.md'), `${idx.trimEnd()}\n- [Rev](topics/revert-me.md) — R\n`);
    git(wikiRoot, ['add', '-A']);
    git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'add revert-me']);
    const headBefore = git(wikiRoot, ['rev-parse', 'HEAD']);

    // Case 1: lint fails while user edits tracked file keep.md (HEAD unchanged).
    expect(() => revertWikiCommit(wiki, headBefore, () => {
      writeFileSync(join(wikiRoot, 'topics', 'keep.md'), 'UNCOMMITTED_USER_EDIT_DURING_LINT\n');
      return { ok: false, errors: [{ gate: 'Gate 3', message: 'fail' }], warnings: [], stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 } };
    }, { stateDir })).toThrow(RevertLintFailedError);
    expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(readFileSync(join(wikiRoot, 'topics', 'keep.md'), 'utf8')).toBe('UNCOMMITTED_USER_EDIT_DURING_LINT\n');
    expect(existsSync(join(wikiRoot, 'topics', 'revert-me.md'))).toBe(true);

    // Restore clean tree for Case 2: lint passes while user edits keep.md -> aborts 409 dirty_working_tree and keeps edit.
    git(wikiRoot, ['checkout', '--', 'topics/keep.md']);
    expect(() => revertWikiCommit(wiki, headBefore, () => {
      writeFileSync(join(wikiRoot, 'topics', 'keep.md'), 'UNCOMMITTED_USER_EDIT_PASS_LINT\n');
      return { ok: true, errors: [], warnings: [], stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 } };
    }, { stateDir })).toThrow(/dirty|uncommitted|changed concurrently/i);
    expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(readFileSync(join(wikiRoot, 'topics', 'keep.md'), 'utf8')).toBe('UNCOMMITTED_USER_EDIT_PASS_LINT\n');
  });

  // [R2-2-08] R2-P1-04 + R2-P1-05 + R2-P1-06: git worktree (.git file) shares lock across two different stateDirs; dead-PID lock reclaimed cleanly via renameSync
  it('[R2-2-08] shares wiki lock across different stateDirs for a git worktree (.git file) and reclaims stale dead-PID locks safely', async () => {
    const mainRoot = join(tmp, 'wiki-main');
    const wtRoot = join(tmp, 'wiki-wt');
    const stateA = join(tmp, 'state-a');
    const stateB = join(tmp, 'state-b');
    createGitWiki(mainRoot);
    git(mainRoot, ['worktree', 'add', '-b', 'wt-branch', wtRoot]);
    expect(lstatSync(join(wtRoot, '.git')).isFile()).toBe(true);

    const storageA = new PluginStorage(stateA, 'L0');
    const storageB = new PluginStorage(stateB, 'L0');
    const lockA = resolveWikiLockPath(wtRoot, storageA.locksDir());
    const lockB = resolveWikiLockPath(wtRoot, storageB.locksDir());
    const lockMain = resolveWikiLockPath(mainRoot, storageB.locksDir());
    expect(lockA).toBe(lockB);
    expect(lockA).toBe(lockMain);

    const wtWiki: WikiConfig = { id: 'wt', label: 'WT', root: wtRoot, template: 'team', strictPrivacy: true };
    let entered!: () => void;
    let releaseDriver!: () => void;
    const enteredPromise = new Promise<void>((r) => { entered = r; });
    const releasePromise = new Promise<void>((r) => { releaseDriver = r; });

    const p1 = runSingleWriterCompile({
      wiki: wtWiki,
      storage: storageA,
      driver: new MockCompilerDriver(async () => {
        entered();
        await releasePromise;
        return { wikiUpdates: [], skillProposals: [], openLoops: [], consumedInboxPaths: [], processedTraceKeys: [], summary: 'ok' };
      }),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [],
      businessRepoSummaries: [],
    });
    await enteredPromise;

    await expect(runSingleWriterCompile({
      wiki: wtWiki,
      storage: storageB,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [],
      businessRepoSummaries: [],
    })).rejects.toBeInstanceOf(CompileBusyError);

    releaseDriver();
    await p1;

    // Stale dead-PID lock is reclaimed via renameSync without leaving .lock-reclaim-* leftovers.
    const staleLock = join(tmp, 'stale.lock');
    writeFileSync(staleLock, JSON.stringify({ pid: 999_999, token: 'dead-token', startedAt: '2020-01-01T00:00:00.000Z' }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(staleLock, old, old);
    const rel = acquireFileLock(staleLock, { staleMs: 1000, corruptGraceMs: 1000, waitMs: 0 });
    rel();
    expect(readdirSync(tmp).filter((f) => f.startsWith('.lock-reclaim-'))).toEqual([]);
  });

  // [R2-2-09] R2-P1-02 + R2-P1-03: crash after feedback log append before tx completion does not duplicate log; bound wiki & pending retry re-verify privacyDomain
  it('[R2-2-09] deduplicates feedback log on crash replay and re-verifies privacyDomain for bound wiki and pending tx retry', async () => {
    const personalRoot = join(tmp, 'wiki-personal');
    const stateDir = join(tmp, 'state');
    const personalWiki = createGitWiki(personalRoot, { id: 'pwiki', template: 'personal' });
    const storage = new PluginStorage(stateDir, 'L1');
    storage.updateOpenLoops((loops) => {
      loops.push({
        schemaVersion: 1,
        loopId: 'loop-r22-9',
        wikiId: 'pwiki',
        privacyDomain: 'personal',
        kind: 'question',
        title: 'Personal question',
        entities: ['notes'],
        status: 'watching',
        openedAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
        lastEvidenceAt: '2026-12-19T00:00:00.000Z',
        evidenceRefs: [],
      });
    });

    // Inject crash on the saveState call right after appendFeedbackLog succeeds (when tx.logAppended becomes true).
    const origSaveState = storage.saveState.bind(storage);
    let crashedOnce = false;
    storage.saveState = (st) => {
      const tx = st.feedbackTransactions?.['idem-r22-09'];
      if (!crashedOnce && tx?.logAppended && tx.status === 'pending') {
        crashedOnce = true;
        throw new Error('simulated crash after appendFeedbackLog');
      }
      origSaveState(st);
    };

    const consoleToken = 'tok-r22-09';
    const srv = await createCognitionServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        stateDir,
        botmuxBin: 'botmux',
        botmuxArgs: [],
        wikis: [personalWiki],
        traceDirs: [],
        traceHubDir: join(tmp, 'hub'),
        evalDir: join(tmp, 'eval'),
        businessRepos: [],
        compiler: { driver: 'heuristic' },
        budget: defaultBudgetPolicy(),
        tokens: { consoleToken },
      },
      storage,
      lintRunner: realLint,
      env: {},
    });
    const { port } = await srv.start();
    try {
      const first = await rawHttp({
        port,
        method: 'POST',
        path: '/api/loops/loop-r22-9/feedback',
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: `http://127.0.0.1:${port}` },
        body: JSON.stringify({ verdict: 'accepted', idempotencyKey: 'idem-r22-09' }),
      });
      expect(first.status).toBe(500);
      expect(crashedOnce).toBe(true);
      expect(storage.loadState().feedbackTransactions?.['idem-r22-09']?.logAppended).toBe(false);
      expect(storage.loadFeedbackLog().filter((e) => e.idempotencyKey === 'idem-r22-09').length).toBe(1);

      const retry = await rawHttp({
        port,
        method: 'POST',
        path: '/api/loops/loop-r22-9/feedback',
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: `http://127.0.0.1:${port}` },
        body: JSON.stringify({ verdict: 'accepted', idempotencyKey: 'idem-r22-09' }),
      });
      expect(retry.status).toBe(200);
      expect(storage.loadState().feedbackTransactions?.['idem-r22-09']?.status).toBe('applied');
      expect(storage.loadFeedbackLog().filter((e) => e.idempotencyKey === 'idem-r22-09').length).toBe(1);
    } finally {
      await srv.stop();
    }

    // R2-P1-02: if `pwiki` is reconfigured to `team`, bound loop correction AND pending tx retry both reject 400.
    storage.updateState((st) => {
      st.feedbackTransactions = {
        ...(st.feedbackTransactions ?? {}),
        'idem-pending-priv': {
          status: 'pending',
          targetId: 'loop-r22-9',
          verdict: 'corrected',
          source: 'console',
          createdAt: '2026-12-19T00:00:00.000Z',
          updatedAt: '2026-12-19T00:00:00.000Z',
          stateApplied: true,
          logAppended: true,
          inboxWritten: false,
          inboxWikiId: 'pwiki',
          inboxPrivacyDomain: 'personal',
          inboxFilename: 'fb-pending-priv.md',
          correctionText: 'Private correction must not enter team wiki',
        },
      };
    });
    const srvReconf = await createCognitionServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        stateDir,
        botmuxBin: 'botmux',
        botmuxArgs: [],
        wikis: [{ ...personalWiki, template: 'team' }],
        traceDirs: [],
        traceHubDir: join(tmp, 'hub'),
        evalDir: join(tmp, 'eval'),
        businessRepos: [],
        compiler: { driver: 'heuristic' },
        budget: defaultBudgetPolicy(),
        tokens: { consoleToken },
      },
      storage,
      lintRunner: realLint,
      env: {},
    });
    const { port: port2 } = await srvReconf.start();
    try {
      const boundRes = await rawHttp({
        port: port2,
        method: 'POST',
        path: '/api/loops/loop-r22-9/feedback',
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: `http://127.0.0.1:${port2}` },
        body: JSON.stringify({ verdict: 'corrected', correctionText: 'Should reject' }),
      });
      expect(boundRes.status).toBe(400);

      const pendingRes = await rawHttp({
        port: port2,
        method: 'POST',
        path: '/api/loops/loop-r22-9/feedback',
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: `http://127.0.0.1:${port2}` },
        body: JSON.stringify({ verdict: 'corrected', correctionText: 'Should reject', idempotencyKey: 'idem-pending-priv' }),
      });
      expect(pendingRes.status).toBe(400);
      expect(listInboxNotes(personalRoot).length).toBe(0);
    } finally {
      await srvReconf.stop();
    }
  });

  // [R2-2-10] R2-P1-07 + R2-P1-06 + R2-P1-08 + R2-P1-09 + R2-P1-10 + R2-P2-01/02/03/06
  it('[R2-2-10] rejects symlinked staging/backup ancestors, enforces proposal decision atomicity/FSM, 16 MiB write cap, evidence scrubbing, strict HTTP headers, and ISO timestamps', async () => {
    const wikiRoot = join(tmp, 'wiki');
    const stateDir = join(tmp, 'state');
    const outsideDir = join(tmp, 'outside-target');
    mkdirSync(outsideDir, { recursive: true });
    const wiki = createGitWiki(wikiRoot);
    const storage = new PluginStorage(stateDir, 'L0');

    // Pre-existing symlink at stateDir/staging must be rejected without creating subdir outside and must release wiki lock.
    symlinkSync(outsideDir, join(stateDir, 'staging'));
    expect(() => storage.stagingDir('team')).toThrow(/symbolic link|symlink/i);
    expect(() => ensureSafeSubdir(stateDir, ['staging', 'team'])).toThrow(/symbolic link|symlink/i);
    expect(() => atomicWriteFile(join(stateDir, 'staging', 'team', 'x.txt'), 'nope', 0o600, stateDir)).toThrow(/symbolic link|symlink/i);
    expect(readdirSync(outsideDir)).toEqual([]);

    const runRes = await runSingleWriterCompile({
      wiki,
      storage,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [],
      businessRepoSummaries: [],
    });
    expect(runRes.status).toBe('failed');
    expect(runRes.error).toMatch(/symlink_rejected|symbolic link/i);
    expect(existsSync(resolveWikiLockPath(wikiRoot, storage.locksDir()))).toBe(false);
    rmSync(join(stateDir, 'staging'));

    // Also verify pre-existing symlink at stateDir/backups is rejected without writing outside.
    symlinkSync(outsideDir, join(stateDir, 'backups'));
    expect(() => storage.backupsDir('team')).toThrow(/symbolic link|symlink/i);
    expect(readdirSync(outsideDir)).toEqual([]);
    rmSync(join(stateDir, 'backups'));

    // R2-P1-09: symmetric 16 MiB write limit.
    const hugeStateDir = join(tmp, 'state-huge');
    const hugeStorage = new PluginStorage(hugeStateDir, 'L0');
    expect(() => hugeStorage.saveProposals([{
      proposalId: 'prop-huge',
      createdAt: '2026-12-19T00:00:00.000Z',
      status: 'pending',
      kind: 'skill',
      targetPath: 'skills/huge/SKILL.md',
      title: 'Huge',
      rationale: 'x'.repeat(MAX_STATE_FILE_BYTES + 1024),
      evidenceIds: [],
      diff: '--- /dev/null\n+++ b/skills/huge/SKILL.md\n@@ -0,0 +1,1 @@\n+x\n',
      beforeBytes: 0,
      afterBytes: 2,
      deltaBytes: 2,
      deltaPct: 100,
      bloatRisk: 'low',
    }])).toThrow(/exceeds|too_large|limit/i);
    expect(existsSync(join(hugeStateDir, 'proposals.json'))).toBe(false);

    // R2-P1-10: evidenceIds validated and scrubbed before persistence.
    await runSingleWriterCompile({
      wiki,
      storage,
      driver: new MockCompilerDriver(async () => ({
        wikiUpdates: [],
        skillProposals: [{
          kind: 'skill',
          targetPath: 'skills/scrub/SKILL.md',
          title: 'Scrub evidence',
          rationale: 'Check evidence scrubbing',
          evidenceIds: ['sk-proj-1234567890abcdef123456', 'ou_1234567890abcdef\n\x00bad', 'trace:ok'],
          beforeContent: '',
          afterContent: '# Scrub\n',
        }],
        openLoops: [],
        consumedInboxPaths: [],
        processedTraceKeys: [],
        summary: 'scrub',
      })),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [],
      businessRepoSummaries: [],
    });
    const scrubbedProp = storage.loadProposals()[0]!;
    expect(scrubbedProp.evidenceIds.join(',')).not.toContain('sk-proj-1234567890abcdef123456');
    expect(scrubbedProp.evidenceIds.join(',')).not.toContain('ou_1234567890abcdef');
    expect(scrubbedProp.evidenceIds.some((e) => /[\x00-\x1f\x7f]/.test(e))).toBe(false);

    // R2-P1-08: orphan patch removed on saveProposals failure; approved -> rejected returns 409.
    const consoleToken = 'tok-r22-10';
    const origSaveProposals = storage.saveProposals.bind(storage);
    let failPropSaveOnce = true;
    storage.saveProposals = (list) => {
      if (failPropSaveOnce) {
        failPropSaveOnce = false;
        throw new Error('simulated proposals.json write failure');
      }
      origSaveProposals(list);
    };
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
      storage,
      lintRunner: realLint,
      env: {},
    });
    const { port } = await srv.start();
    try {
      const failApprove = await rawHttp({
        port,
        method: 'POST',
        path: `/api/proposals/${scrubbedProp.proposalId}/decision`,
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: `http://127.0.0.1:${port}` },
        body: JSON.stringify({ decision: 'approved' }),
      });
      expect(failApprove.status).toBe(500);
      expect(existsSync(join(stateDir, 'patches', `${scrubbedProp.proposalId}.patch`))).toBe(false);
      expect(storage.loadProposals()[0]!.status).toBe('pending');

      const okApprove = await rawHttp({
        port,
        method: 'POST',
        path: `/api/proposals/${scrubbedProp.proposalId}/decision`,
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: `http://127.0.0.1:${port}` },
        body: JSON.stringify({ decision: 'approved' }),
      });
      expect(okApprove.status).toBe(200);
      expect(existsSync(join(stateDir, 'patches', `${scrubbedProp.proposalId}.patch`))).toBe(true);

      const reReject = await rawHttp({
        port,
        method: 'POST',
        path: `/api/proposals/${scrubbedProp.proposalId}/decision`,
        headers: { 'Content-Type': 'application/json', 'X-Console-Token': consoleToken, Origin: `http://127.0.0.1:${port}` },
        body: JSON.stringify({ decision: 'rejected' }),
      });
      expect(reReject.status).toBe(409);

      // R2-P2-01/02/03: omitted Host port, localhost Origin on 127.0.0.1 Host, and combined Sec-Fetch-Site all return 403.
      expect((await rawHttp({ port, method: 'GET', path: '/api/overview', headers: { Host: '127.0.0.1' } })).status).toBe(403);
      expect((await rawHttp({ port, method: 'GET', path: '/api/overview', headers: { Host: `127.0.0.1:${port}`, Origin: `http://localhost:${port}` } })).status).toBe(403);
      expect((await rawHttp({ port, method: 'GET', path: '/api/overview', headers: { Host: `localhost:${port}`, Origin: `http://localhost:${port}` } })).status).toBe(200);
      expect((await rawHttp({ port, method: 'GET', path: '/api/overview', headers: { 'Sec-Fetch-Site': 'cross-site, same-origin' } })).status).toBe(403);
      expect((await rawHttp({ port, method: 'GET', path: '/api/overview', headers: { 'Sec-Fetch-Site': 'same-origin, same-origin' } })).status).toBe(403);
      expect((await rawHttp({ port, method: 'GET', path: '/api/overview', headers: { 'Sec-Fetch-Site': 'unknown-value' } })).status).toBe(403);
      expect((await rawHttp({ port, method: 'GET', path: '/api/overview', headers: { 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(200);
    } finally {
      await srv.stop();
    }

    // R2-P2-06: strict ISO-8601 / finite timestamp validation & normalization.
    expect(normalizeIsoTimestamp('2026-12-19T01:02:03+08:00')).toBe('2026-12-18T17:02:03.000Z');
    expect(normalizeIsoTimestamp(1_700_000_000_000)).toBe('2023-11-14T22:13:20.000Z');
    expect(normalizeIsoTimestamp('2026-02-31T00:00:00.000Z')).toBeUndefined();
    expect(normalizeIsoTimestamp('2026-12-19 ou_secret_leak')).toBeUndefined();
    expect(normalizeIsoTimestamp('not-a-date')).toBeUndefined();
    const dirtyTrace = makeTrace({
      traceId: 'tr-dirty-ts',
      createdAt: 'arbitrary text ou_secret123',
      updatedAt: 'sk-proj-1234567890abcdef123456',
      closedAt: '<script>bad</script>',
    });
    const cleaned = redactTraceRecord(dirtyTrace, { salt: 's' });
    expect(cleaned.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(cleaned.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(cleaned.closedAt).toBeNull();
  });

  // [R2-2-11] R2-P1-11: no-newline last line turning into middle line, CRLF preservation, and non-destructive SOP slimming
  it('[R2-2-11] builds exact unified diffs when no-newline EOF becomes middle line or file is CRLF, and keeps SOP/code blocks intact when slimming', () => {
    const repo = join(tmp, 'diff-r22');
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-b', 'main']);

    // before = "A" -> after = "A\nB\n"
    const diffA = buildUnifiedDiff('a.txt', 'A', 'A\nB\n');
    expect(diffA).toContain('-A\n\\ No newline at end of file\n+A\n+B\n');
    writeFileSync(join(repo, 'a.txt'), 'A', 'utf8');
    writeFileSync(join(tmp, 'a.patch'), diffA, 'utf8');
    expect(spawnSync('git', ['-C', repo, 'apply', '--check', join(tmp, 'a.patch')], { encoding: 'utf8' }).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'apply', join(tmp, 'a.patch')], { encoding: 'utf8' }).status).toBe(0);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('A\nB\n');

    // CRLF file with LF incoming replacement preserves CRLF and passes git apply --check.
    const crlfBefore = 'line1\r\nline2\r\nline3\r\n';
    const lfAfter = 'line1\nline2-updated\nline3\n';
    const diffCrlf = buildUnifiedDiff('crlf.txt', crlfBefore, lfAfter);
    writeFileSync(join(repo, 'crlf.txt'), crlfBefore, 'utf8');
    writeFileSync(join(tmp, 'crlf.patch'), diffCrlf, 'utf8');
    expect(spawnSync('git', ['-C', repo, 'apply', '--check', join(tmp, 'crlf.patch')], { encoding: 'utf8' }).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'apply', join(tmp, 'crlf.patch')], { encoding: 'utf8' }).status).toBe(0);
    expect(readFileSync(join(repo, 'crlf.txt'), 'utf8')).toBe('line1\r\nline2-updated\r\nline3\r\n');

    // SOP slimming: prunes Background/History, keeps Steps/Rollback/Verify and fenced code blocks verbatim.
    const sopSkill = [
      '---',
      'name: db-failover',
      '---',
      '# DB Failover',
      '',
      '## Background & History',
      ...Array.from({ length: 80 }, (_, i) => `Historical anecdote line ${i}: ${'long context '.repeat(8)}`),
      '',
      '## 排查步骤 (Steps)',
      '1. Check primary replica lag.',
      '2. Confirm quorum health.',
      '3. Freeze write traffic.',
      '4. Promote standby.',
      '5. Re-point connection pool.',
      '6. Re-enable write traffic.',
      '',
      '## Rollback & Verify',
      '```bash',
      'line_1=check_primary',
      'line_2=check_replica',
      'line_3=switch_dns',
      'line_4=drain_connections',
      'line_5=verify_healthz',
      'line_6=verify_metrics',
      '```',
      '',
    ].join('\n');
    const slimmed = buildSkeletonSlimmedSkill('DB Failover', sopSkill, Buffer.byteLength(sopSkill, 'utf8'), sopSkill.split('\n').length);
    expect(Buffer.byteLength(slimmed, 'utf8')).toBeLessThan(Buffer.byteLength(sopSkill, 'utf8'));
    expect(slimmed).toContain('TODO(review)');
    expect(slimmed).toContain('5. Re-point connection pool.');
    expect(slimmed).toContain('6. Re-enable write traffic.');
    expect(slimmed).toContain('line_5=verify_healthz');
    expect(slimmed).toContain('line_6=verify_metrics');
    expect(slimmed).not.toContain('code block omitted');

    // Pure SOP/Runbook with NO prunable background section -> returned unchanged (no destructive truncation).
    const pureSop = [
      '# Pure Runbook',
      '## Runbook Steps',
      ...Array.from({ length: 60 }, (_, i) => `${i + 1}. Execute critical step ${i + 1} with verification.`),
      '',
    ].join('\n');
    const untouched = buildSkeletonSlimmedSkill('Pure Runbook', pureSop, Buffer.byteLength(pureSop, 'utf8'), pureSop.split('\n').length);
    expect(untouched).toBe(pureSop);
  });

  // [R2-3-01] P0-A: 25 distinct inbox pages + mixed general/oncall batch (oncall has loaded skill and needs a new page)
  // -> business track must NOT advance wiki-skipped trace cursor or consume inbox notes; next round still scans & compiles it.
  it('[R2-3-01] prevents business track from advancing wiki-skipped trace cursor or inbox ack under page/loop/bullet caps', async () => {
    const wikiRoot = join(tmp, 'wiki-r23-01');
    const stateDir = join(tmp, 'state-r23-01');
    const bizRepo = join(tmp, 'biz-r23-01');
    const rawDir = join(tmp, 'raw-r23-01');
    const hubDir = join(tmp, 'hub-r23-01');
    mkdirSync(join(bizRepo, 'skills', 'existing-triage'), { recursive: true });
    writeFileSync(join(bizRepo, 'skills', 'existing-triage', 'SKILL.md'), '---\nname: existing-triage\n---\n# Existing\n');
    const wiki = createGitWiki(wikiRoot, {
      id: 'team-r23',
      template: 'team',
      traceModes: ['oncall', 'general'],
      allowedBusinessRepos: ['biz'],
    });
    const storage = new PluginStorage(stateDir, 'L0');
    const repoConfigs = [{ name: 'biz', root: bizRepo, skillGlobs: ['**/SKILL.md'], knowledgeGlobs: ['docs/**/*.md'] }];
    const { snapshots, skillContents } = scanBusinessReposReadOnly(repoConfigs, []);

    // Seed 25 inbox notes targeting 25 distinct entity pages (saturates MAX_WIKI_UPDATES = 25).
    for (let i = 0; i < 25; i += 1) {
      writeWikiInboxNoteSafe(wiki, {
        source: 'user',
        entity: `inbox-cap-${String(i).padStart(2, '0')}-service`,
        title: `Inbox cap note ${i}`,
        body: `Fact ${i} for distinct page.`,
        kind: 'entity',
      }, storage.redactionSalt);
    }

    makeRawTraceDir(rawDir, 'tr-gen-r23-01', { mode: 'general', scope: 'chat', loadedSkills: [] }, {
      summary: { signal: 'general-cap-service discussion', conclusion: 'Needs its own general page.' },
    });
    makeRawTraceDir(rawDir, 'tr-oncall-r23-01', { mode: 'oncall', scope: 'thread', loadedSkills: ['existing-triage'] }, {
      summary: { signal: 'oncall-cap-service outage', conclusion: 'Needs its own new wiki page despite loaded skill.' },
    });

    const scan1 = scanIncrementalTraces({
      traceDirs: [rawDir],
      traceHubDir: hubDir,
      cursor: storage.loadTraceCursor(wiki.id),
      salt: storage.redactionSalt,
      allowedModes: wiki.traceModes,
    });
    expect(scan1.newTraces.map((t) => t.traceId).sort()).toEqual(['tr-gen-r23-01', 'tr-oncall-r23-01']);

    const run1 = await runSingleWriterCompile({
      wiki,
      storage,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: scan1.newTraces,
      traceKeysById: scan1.traceKeysById,
      nextTraceCursor: scan1.nextCursor,
      businessRepoSummaries: snapshots,
      businessRepoConfigs: repoConfigs,
      businessSkillContents: skillContents,
    });
    expect(run1.status).toBe('completed');
    expect(run1.inboxConsumed).toBe(25);
    expect(listInboxNotes(wikiRoot).length).toBe(0);

    // Neither the general nor the oncall trace may advance in cursor because wiki track hit MAX_WIKI_UPDATES.
    const cursorAfter1 = storage.loadTraceCursor(wiki.id);
    const oncallKey = scan1.traceKeysById['tr-oncall-r23-01']!;
    const genKey = scan1.traceKeysById['tr-gen-r23-01']!;
    expect(cursorAfter1[oncallKey]).toBeUndefined();
    expect(cursorAfter1[genKey]).toBeUndefined();
    expect(existsSync(join(wikiRoot, 'entities', 'oncall-cap-service.md'))).toBe(false);

    // Verify heuristic explicitly flags truncatedOrFiltered on page overflow.
    const heurCheck = await new HeuristicCompilerDriver().compile({
      wiki,
      inboxNotes: Array.from({ length: 26 }, (_, i) => ({
        filename: `n-${i}.md`,
        entity: `overflow-${i}-service`,
        content: `Line ${i}`,
        kind: 'entity',
      })),
      newTraces: [],
      existingIndex: '',
      relevantPages: [],
      businessRepoSummaries: [],
      salt: 's',
      compileTrack: 'wiki',
      allowBusinessProposals: false,
    });
    expect(heurCheck.truncatedOrFiltered).toBe(true);
    expect(heurCheck.consumedInboxPaths.length).toBe(25);

    // Second pass: both traces are still returned by incremental scan, compiled into wiki pages, and advance cursor.
    const scan2 = scanIncrementalTraces({
      traceDirs: [rawDir],
      traceHubDir: hubDir,
      cursor: cursorAfter1,
      salt: storage.redactionSalt,
      allowedModes: wiki.traceModes,
    });
    expect(scan2.newTraces.map((t) => t.traceId).sort()).toEqual(['tr-gen-r23-01', 'tr-oncall-r23-01']);
    const run2 = await runSingleWriterCompile({
      wiki,
      storage,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: scan2.newTraces,
      traceKeysById: scan2.traceKeysById,
      nextTraceCursor: scan2.nextCursor,
      businessRepoSummaries: snapshots,
      businessRepoConfigs: repoConfigs,
      businessSkillContents: skillContents,
    });
    expect(run2.status).toBe('completed');
    const cursorAfter2 = storage.loadTraceCursor(wiki.id);
    expect(cursorAfter2[oncallKey]?.traceId).toBe('tr-oncall-r23-01');
    expect(cursorAfter2[genKey]?.traceId).toBe('tr-gen-r23-01');
    expect(existsSync(join(wikiRoot, 'entities', 'oncall-cap-service.md'))).toBe(true);

    // Business track returning consumedInboxPaths or rejecting a proposal gates cursor without consuming inbox.
    const inboxFile = writeWikiInboxNoteSafe(wiki, {
      source: 'user',
      entity: 'gate-service',
      title: 'Gate note',
      body: 'Keep unconsumed if wiki omits it.',
      kind: 'entity',
    }, storage.redactionSalt);
    const gateTrace = makeTrace({ traceId: 'tr-gate-r23', mode: 'oncall', scope: 'thread' });
    const gateKey = 'raw:tr-gate-r23';
    const gateNext = { [gateKey]: { mtimeMs: 99, updatedAt: gateTrace.updatedAt, size: 10, traceId: gateTrace.traceId } };
    const gateDriver = new MockCompilerDriver(async (inp) => {
      if (inp.compileTrack === 'business') {
        return {
          wikiUpdates: [],
          skillProposals: [],
          openLoops: [],
          consumedInboxPaths: [`inbox/${inboxFile.filename}`], // ignored because business track owns no inbox
          processedTraceKeys: [gateKey],
          summary: 'biz ack',
        };
      }
      return {
        wikiUpdates: [],
        skillProposals: [],
        openLoops: [],
        consumedInboxPaths: [],
        processedTraceKeys: [], // wiki did NOT confirm gateTrace
        summary: 'wiki unconfirmed',
      };
    });
    await runSingleWriterCompile({
      wiki,
      storage,
      driver: gateDriver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [gateTrace],
      traceKeysById: { [gateTrace.traceId]: gateKey },
      nextTraceCursor: gateNext,
      businessRepoSummaries: snapshots,
      businessRepoConfigs: repoConfigs,
      businessSkillContents: skillContents,
    });
    expect(listInboxNotes(wikiRoot)).toContain(inboxFile.filename);
    expect(storage.loadTraceCursor(wiki.id)[gateKey]).toBeUndefined();
  });

  // [R2-3-02] P0-B: cross-chunk finite-state JSONL scanner detects arbitrary JSON whitespace, Unicode escapes,
  // and split \u005f across 64 KiB boundary (past 200 events and past 4 MiB); zero false positives on escaped
  // string values and valid multi-byte UTF-8; fails closed on malformed JSONL / >128 nesting depth.
  it('[R2-3-02] detects non-compact and Unicode-escaped turn_redacted across 64 KiB boundaries with zero false positives and fail-closed malformed handling', () => {
    // 1-byte chunking unit checks.
    const scanByteByByte = (raw: string) => {
      const s = new TurnRedactedJsonlScanner();
      const buf = Buffer.from(raw, 'utf8');
      for (let i = 0; i < buf.length; i += 1) {
        s.feed(buf.subarray(i, i + 1));
      }
      return s.finish();
    };
    expect(scanByteByByte('{"type":         "turn_redacted"}\n')).toEqual({ hasProtectedMarker: true, malformed: false });
    expect(scanByteByByte('{"type":"turn\\u005fredacted"}\n')).toEqual({ hasProtectedMarker: true, malformed: false });
    expect(scanByteByByte('{"\\u0074ype":"turn_redacted"}\n')).toEqual({ hasProtectedMarker: true, malformed: false });
    expect(scanByteByByte('{\n  "\\u006bind"\t\r\n:\n  "turn\\u005Fredacted"\n}\n')).toEqual({ hasProtectedMarker: true, malformed: false });
    expect(scanByteByByte('{"note":"{\\"type\\":\\"turn_redacted\\"}"}\n')).toEqual({ hasProtectedMarker: false, malformed: false });
    expect(scanByteByByte('{"note":"turn\\\\u005fredacted"}\n')).toEqual({ hasProtectedMarker: false, malformed: false });
    expect(scanByteByByte('{"type":"turn\\\\u005fredacted"}\n')).toEqual({ hasProtectedMarker: false, malformed: false });
    expect(scanByteByByte('{"type":["turn_redacted"],"nested":{"other":"turn_redacted"}}\n')).toEqual({ hasProtectedMarker: false, malformed: false });
    expect(scanByteByByte('{"note":"中文告警🚀与代理对\\uD83D\\uDE00正常日志"}\n\n   \t\n')).toEqual({ hasProtectedMarker: false, malformed: false });
    expect(scanByteByByte('{"broken": "unclosed}\n').malformed).toBe(true);
    expect(scanByteByByte('{"type": "turn\\u005gredacted"}\n').malformed).toBe(true);
    expect(scanByteByByte('{type: "tool"}\n').malformed).toBe(true);
    expect(scanByteByByte('{"a":'.repeat(129) + '1' + '}'.repeat(129)).malformed).toBe(true);

    const rawDir = join(tmp, 'raw-r23-02');
    const hubDir = join(tmp, 'hub-r23-02');
    mkdirSync(rawDir, { recursive: true });
    const header200 = `${Array.from({ length: 200 }, (_, i) => JSON.stringify({ type: 'tool', seq: i })).join('\n')}\n`;

    // After line 200: wide whitespace, \u005f value escape, \u0074 key escape.
    const dWs = makeRawTraceDir(rawDir, 'tr-201-ws', { mode: 'oncall', scope: 'thread' });
    writeFileSync(join(dWs, 'events.jsonl'), `${header200}{"type":            "turn_redacted"}\n`);

    const dValEsc = makeRawTraceDir(rawDir, 'tr-201-valesc', { mode: 'oncall', scope: 'thread' });
    writeFileSync(join(dValEsc, 'events.jsonl'), `${header200}{"type":"turn\\u005fredacted"}\n`);

    const dKeyEsc = makeRawTraceDir(rawDir, 'tr-201-keyesc', { mode: 'oncall', scope: 'thread' });
    writeFileSync(join(dKeyEsc, 'events.jsonl'), `${header200}{"\\u0074ype":"turn_redacted"}\n`);

    // Past 4 MiB with `\u005f` split directly across a 64 KiB chunk boundary (`\u00` before, `5f` after).
    const writeSplitAtBoundary = (id: string, marker: string, splitOffsetInsideMarker: number) => {
      const dir = makeRawTraceDir(rawDir, id, { mode: 'oncall', scope: 'thread' });
      const firstLine = `${JSON.stringify({ type: 'note', text: 'ok' })}\n`;
      const boundary = 4 * 1024 * 1024 + 64 * 1024;
      const prefix = '{"type":"note","pad":"';
      const padLen = boundary - firstLine.length - prefix.length - splitOffsetInsideMarker;
      writeFileSync(join(dir, 'events.jsonl'), `${firstLine}${prefix}${'a'.repeat(padLen)}${marker}\n`);
    };
    writeSplitAtBoundary('tr-4m-split-u005f', '","type":"turn\\u005fredacted"}', '","type":"turn\\u00'.length);
    writeSplitAtBoundary('tr-4m-split-key', '","\\u0074ype":          "turn_redacted"}', '","\\u00'.length);
    writeSplitAtBoundary('tr-4m-split-ws', '","type":                    "turn_redacted"}', '","type":          '.length);

    // Malformed line past 200 -> fail-closed protected/unverifiable.
    const dBad = makeRawTraceDir(rawDir, 'tr-201-malformed', { mode: 'oncall', scope: 'thread' });
    writeFileSync(join(dBad, 'events.jsonl'), `${header200}{"type":"tool","bad":"\\u12zz"}\n`);

    // Clean trace past 4 MiB containing pseudo-markers inside string values & multi-byte UTF-8 across chunk boundary.
    const dClean = makeRawTraceDir(rawDir, 'tr-4m-clean-utf8', { mode: 'oncall', scope: 'thread' });
    const cleanFirst = `${JSON.stringify({ type: 'note', text: 'hello' })}\n`;
    const cleanBoundary = 4 * 1024 * 1024 + 64 * 1024;
    const cleanPrefix = '{"type":"note","pad":"';
    const utf8Filler = '中文🚀'; // 10 UTF-8 bytes
    const cleanPadLen = cleanBoundary - cleanFirst.length - cleanPrefix.length - 1;
    const cleanTail = `${utf8Filler}","note":"{\\"type\\":\\"turn_redacted\\"}","esc":"turn\\\\u005fredacted"}\n`;
    writeFileSync(join(dClean, 'events.jsonl'), `${cleanFirst}${cleanPrefix}${'b'.repeat(cleanPadLen)}${cleanTail}`);

    const visible = loadAllTraces({ traceDirs: [rawDir], traceHubDir: hubDir, salt: 's', redact: true });
    expect(visible.map((t) => t.traceId)).toEqual(['tr-4m-clean-utf8']);
    expect(visible[0]!.events.length).toBe(1);

    const all = new Map(
      loadAllTraces({ traceDirs: [rawDir], traceHubDir: hubDir, salt: 's', redact: true, includeProtected: true })
        .map((t) => [t.traceId, t]),
    );
    for (const id of ['tr-201-ws', 'tr-201-valesc', 'tr-201-keyesc', 'tr-4m-split-u005f', 'tr-4m-split-key', 'tr-4m-split-ws']) {
      expect(isProtectedTraceRecord(all.get(id))).toBe(true);
    }
    expect(all.get('tr-201-malformed')?.meta.unverifiable).toBe(true);
    expect(isProtectedTraceRecord(all.get('tr-201-malformed'))).toBe(true);
    expect(hasTurnRedactedTypeMarker(Buffer.from('{"note":"{\\"type\\":\\"turn_redacted\\"}"}'))).toBe(false);
  });

  // [R2-3-03] P0-C: revert binds expected hashes to prevHead OIDs/modes, refusing to overwrite gitignored files
  // at `A` paths, refusing symlink/file parent paths, and refusing M/D edits occurring between post-lint status and publish.
  it('[R2-3-03] refuses to overwrite gitignored local files or post-lint M/D edits during isolated revert', () => {
    const wikiRoot = join(tmp, 'wiki-r23-03');
    const stateDir = join(tmp, 'state-r23-03');
    const wiki = createGitWiki(wikiRoot);
    new PluginStorage(stateDir, 'L0');

    mkdirSync(join(wikiRoot, 'topics'), { recursive: true });
    const localPage = join(wikiRoot, 'topics', 'local.md');
    writeFileSync(localPage, '---\ntitle: "Local"\ntype: topic\nupdated: 2026-12-18\nsummary: "L"\n---\n\n# Local\n\nold tracked\n');
    writeFileSync(join(wikiRoot, 'topics', 'edit.md'), '---\ntitle: "Edit"\ntype: topic\nupdated: 2026-12-18\nsummary: "E"\n---\n\n# Edit\n\nv1\n');
    const baseIdx = readFileSync(join(wikiRoot, 'index.md'), 'utf8').trimEnd();
    writeFileSync(join(wikiRoot, 'index.md'), `${baseIdx}\n- [Local](topics/local.md) — L\n- [Edit](topics/edit.md) — E\n`);
    git(wikiRoot, ['add', '-A']);
    git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'add local and edit']);

    // Commit deleting topics/local.md and updating index.md.
    unlinkSync(localPage);
    writeFileSync(join(wikiRoot, 'index.md'), `${baseIdx}\n- [Edit](topics/edit.md) — E\n`);
    git(wikiRoot, ['add', '-A']);
    git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'delete local']);
    const deleteSha = git(wikiRoot, ['rev-parse', 'HEAD']);

    // Ignore topics/local.md and create a brand-new untracked user file at the same path.
    writeFileSync(join(wikiRoot, '.gitignore'), 'topics/local.md\n');
    git(wikiRoot, ['add', '.gitignore']);
    git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'ignore local']);
    const headBefore = git(wikiRoot, ['rev-parse', 'HEAD']);
    const userLocalBytes = Buffer.from('PRECIOUS_UNTRACKED_IGNORED_USER_FILE_BYTES\n', 'utf8');
    writeFileSync(localPage, userLocalBytes);
    expect(git(wikiRoot, ['status', '--porcelain', '--'])).toBe('');

    expect(() => revertWikiCommit(wiki, deleteSha, realLint, { stateDir })).toThrow(/already exists|concurrent/i);
    expect(readFileSync(localPage).equals(userLocalBytes)).toBe(true);
    expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(headBefore);

    // Also verify M path edited strictly AFTER post-lint git status check (before publish) is rejected & preserved.
    unlinkSync(localPage);
    writeFileSync(join(wikiRoot, 'topics', 'edit.md'), '---\ntitle: "Edit"\ntype: topic\nupdated: 2026-12-18\nsummary: "E"\n---\n\n# Edit\n\nv2\n');
    git(wikiRoot, ['add', '-A']);
    git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'update edit v2']);
    const editV2Sha = git(wikiRoot, ['rev-parse', 'HEAD']);

    const concurrentEdit = 'POST_LINT_WINDOW_MANUAL_EDIT\n';
    expect(() => revertWikiCommit(wiki, editV2Sha, realLint, {
      stateDir,
      onBeforePublish: () => {
        writeFileSync(join(wikiRoot, 'topics', 'edit.md'), concurrentEdit, 'utf8');
      },
    })).toThrow(/modified concurrently/i);
    expect(readFileSync(join(wikiRoot, 'topics', 'edit.md'), 'utf8')).toBe(concurrentEdit);
    expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(editV2Sha);

    // Also verify parent directory replaced with a regular file blocks `A` revert cleanly.
    const wikiRoot2 = join(tmp, 'wiki-r23-03b');
    const wiki2 = createGitWiki(wikiRoot2);
    mkdirSync(join(wikiRoot2, 'topics', 'nested'), { recursive: true });
    writeFileSync(join(wikiRoot2, 'topics', 'nested', 'item.md'), '---\ntitle: "Item"\ntype: topic\nupdated: 2026-12-18\nsummary: "I"\n---\n\n# Item\n');
    git(wikiRoot2, ['add', '-A']);
    git(wikiRoot2, ['commit', '--no-gpg-sign', '-m', 'add nested']);
    rmSync(join(wikiRoot2, 'topics', 'nested'), { recursive: true, force: true });
    git(wikiRoot2, ['add', '-A']);
    git(wikiRoot2, ['commit', '--no-gpg-sign', '-m', 'remove nested']);
    const rmNestedSha = git(wikiRoot2, ['rev-parse', 'HEAD']);
    writeFileSync(join(wikiRoot2, '.gitignore'), 'topics/nested\n');
    git(wikiRoot2, ['add', '.gitignore']);
    git(wikiRoot2, ['commit', '--no-gpg-sign', '-m', 'ignore nested']);
    writeFileSync(join(wikiRoot2, 'topics', 'nested'), 'I_AM_A_FILE_NOT_A_DIR\n');
    expect(() => revertWikiCommit(wiki2, rmNestedSha, () => ({ ok: true, errors: [], warnings: [], stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 } }), { stateDir })).toThrow(/not a directory|unsafe/i);
    expect(readFileSync(join(wikiRoot2, 'topics', 'nested'), 'utf8')).toBe('I_AM_A_FILE_NOT_A_DIR\n');
  });

  // [R2-3-04] P1-A & P1-B: historical general wiki page + oncall-only batch keeps business HTTP request free
  // of historical index/page summaries/inbox; kind:skill + repoName rejected; hash slug blocked for all new
  // business targets (incl. business_knowledge); 17th invalid evidenceId is NOT sliced away before validation;
  // approval re-verifies kind/repo/targetPath consistency.
  it('[R2-3-04] isolates business HTTP pass on oncall-only batches and enforces kind/repo/hash-slug/full-evidenceIds validation', async () => {
    const wikiRoot = join(tmp, 'wiki-r23-04');
    const stateDir = join(tmp, 'state-r23-04');
    const bizRepo = join(tmp, 'biz-r23-04');
    mkdirSync(join(bizRepo, 'skills', 'checkout'), { recursive: true });
    writeFileSync(join(bizRepo, 'skills', 'checkout', 'SKILL.md'), '---\nname: checkout\n---\n# Checkout\n');
    mkdirSync(join(bizRepo, 'docs'), { recursive: true });
    writeFileSync(join(bizRepo, 'docs', 'topic-0123456789ab.md'), '# Existing legacy hash doc\n');

    const wiki = createGitWiki(wikiRoot, {
      id: 'team-r23-04',
      template: 'team',
      traceModes: ['oncall', 'general'],
      allowedBusinessRepos: ['biz'],
    });
    const histSecret = 'HISTORICAL_GENERAL_WIKI_SECRET_R23';
    const inboxSecret = 'PENDING_INBOX_SECRET_R23';
    mkdirSync(join(wikiRoot, 'topics'), { recursive: true });
    writeFileSync(join(wikiRoot, 'topics', 'hist.md'), `---\ntitle: "Hist"\ntype: topic\nupdated: 2026-12-18\nsummary: "${histSecret}"\n---\n\n# Hist\n\n${histSecret}\n`);
    writeFileSync(join(wikiRoot, 'index.md'), `${readFileSync(join(wikiRoot, 'index.md'), 'utf8').trimEnd()}\n- [Hist](topics/hist.md) — ${histSecret}\n`);
    git(wikiRoot, ['add', '-A']);
    git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'add historical general page']);

    const storage = new PluginStorage(stateDir, 'L0');
    writeWikiInboxNoteSafe(wiki, { source: 'user', entity: 'note-service', title: 'Inbox', body: inboxSecret, kind: 'entity' }, storage.redactionSalt);

    const repoConfigs = [{ name: 'biz', root: bizRepo, skillGlobs: ['**/SKILL.md'], knowledgeGlobs: ['docs/**/*.md'] }];
    const { snapshots, skillContents } = scanBusinessReposReadOnly(repoConfigs, []);
    const oncallTrace = makeTrace({ traceId: 'tr-oncall-only-r23', mode: 'oncall', scope: 'thread' });

    const seenReqs: Array<Record<string, unknown>> = [];
    const sockets = new Set<Socket>();
    const llmServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages: Array<{ content: string }> };
        const user = JSON.parse(parsed.messages[1]?.content ?? '{}') as Record<string, unknown>;
        seenReqs.push(user);
        const isBiz = Array.isArray(user.businessRepos) && user.businessRepos.length > 0;
        const reply = isBiz
          ? {
              wikiUpdates: [],
              skillProposals: [
                // 1) kind: 'skill' smuggling repoName -> MUST be rejected.
                {
                  kind: 'skill',
                  repoName: 'biz',
                  targetPath: 'skills/smuggled/SKILL.md',
                  title: 'Smuggled',
                  rationale: 'Should fail kind/repo check',
                  evidenceIds: ['tr-oncall-only-r23'],
                  beforeContent: '',
                  afterContent: '# Bad\n',
                },
                // 2) business_knowledge targeting a NEW hash-fallback slug -> MUST be rejected.
                {
                  kind: 'business_knowledge',
                  repoName: 'biz',
                  targetPath: 'docs/topic-abcdef123456.md',
                  title: 'Hash knowledge',
                  rationale: 'Should fail hash slug check for non-business_skill',
                  evidenceIds: ['tr-oncall-only-r23'],
                  beforeContent: '',
                  afterContent: '# Bad hash doc\n',
                },
                // 3) business_skill targeting non-skill knowledge path -> MUST be rejected.
                {
                  kind: 'business_skill',
                  repoName: 'biz',
                  targetPath: 'docs/wrong-kind.md',
                  title: 'Wrong target path',
                  rationale: 'business_skill must target skill pattern',
                  evidenceIds: ['tr-oncall-only-r23'],
                  beforeContent: '',
                  afterContent: '# Bad\n',
                },
                // 4) 16 valid evidenceIds + 17th unresolvable ID -> MUST be rejected (no premature slice(0, 16)).
                {
                  kind: 'business_skill',
                  repoName: 'biz',
                  targetPath: 'skills/ev17-bad/SKILL.md',
                  title: '17th bad evidence',
                  rationale: 'Must inspect item #17',
                  evidenceIds: [...Array.from({ length: 16 }, () => 'tr-oncall-only-r23'), 'tr-forged-17th'],
                  beforeContent: '',
                  afterContent: '# Bad 17th\n',
                },
                // 5) Existing scanned hash-slug file updated as business_knowledge -> ALLOWED.
                {
                  kind: 'business_knowledge',
                  repoName: 'biz',
                  targetPath: 'docs/topic-0123456789ab.md',
                  title: 'Update existing hash doc',
                  rationale: 'File exists in scan',
                  evidenceIds: ['tr-oncall-only-r23', 'repo:biz:docs/topic-0123456789ab.md'],
                  beforeContent: '# Existing legacy hash doc\n',
                  afterContent: '# Existing legacy hash doc updated\n',
                },
              ],
              openLoops: [],
              consumedInboxPaths: [],
              processedTraceKeys: ['tr-oncall-only-r23'],
              summary: 'biz',
            }
          : {
              wikiUpdates: [],
              skillProposals: [],
              openLoops: [],
              consumedInboxPaths: [],
              processedTraceKeys: ['tr-oncall-only-r23'],
              summary: 'wiki',
            };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
      });
    });
    llmServer.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    await new Promise<void>((r) => llmServer.listen(0, '127.0.0.1', () => r()));
    openServers.push({ server: llmServer, sockets });
    const llmPort = (llmServer.address() as { port: number }).port;

    const envName = 'TEST_R23_04_KEY';
    process.env[envName] = 'synthetic-key-r23-04';
    try {
      await runSingleWriterCompile({
        wiki,
        storage,
        driver: new HttpLlmCompilerDriver({ baseUrl: `http://127.0.0.1:${llmPort}/v1`, model: 'm', apiKeyEnv: envName }),
        botmuxBin: 'botmux',
        botmuxArgs: [],
        lintRunner: realLint,
        newTraces: [oncallTrace], // oncall-only batch!
        businessRepoSummaries: snapshots,
        businessRepoConfigs: repoConfigs,
        businessSkillContents: skillContents,
      });
    } finally {
      delete process.env[envName];
    }

    expect(seenReqs.length).toBe(2);
    const bizReq = seenReqs[1]!;
    expect(JSON.stringify(bizReq)).not.toContain(histSecret);
    expect(JSON.stringify(bizReq)).not.toContain(inboxSecret);
    expect(bizReq.existingIndex).toBe('');
    expect(bizReq.relevantPages).toEqual([]);
    expect(bizReq.inboxNotes).toEqual([]);

    const saved = storage.loadProposals();
    expect(saved.map((p) => p.targetPath)).toEqual(['docs/topic-0123456789ab.md']);

    // Approval endpoint rejects legacy illegal combinations directly stored in proposals.json.
    storage.updateProposals((list) => {
      list.push(
        {
          proposalId: 'prop-legacy-kind-mismatch',
          createdAt: '2026-12-19T00:00:00.000Z',
          status: 'pending',
          wikiId: wiki.id,
          privacyDomain: 'team',
          kind: 'skill',
          repoName: 'biz',
          targetPath: 'skills/smuggled/SKILL.md',
          title: 'Legacy mismatch',
          rationale: 'r',
          evidenceIds: ['tr-oncall-only-r23'],
          diff: '--- /dev/null\n+++ b/skills/smuggled/SKILL.md\n@@ -0,0 +1 @@\n+# X\n',
          beforeBytes: 0,
          afterBytes: 4,
          deltaBytes: 4,
          deltaPct: 100,
          bloatRisk: 'low',
        },
        {
          proposalId: 'prop-legacy-hash-new',
          createdAt: '2026-12-19T00:00:00.000Z',
          status: 'pending',
          wikiId: wiki.id,
          privacyDomain: 'team',
          kind: 'business_knowledge',
          repoName: 'biz',
          targetPath: 'docs/pref-abcdef123456.md',
          title: 'Legacy hash',
          rationale: 'r',
          evidenceIds: ['tr-oncall-only-r23'],
          diff: '--- /dev/null\n+++ b/docs/pref-abcdef123456.md\n@@ -0,0 +1 @@\n+# X\n',
          beforeBytes: 0,
          afterBytes: 4,
          deltaBytes: 4,
          deltaPct: 100,
          bloatRisk: 'low',
        },
      );
    });
    const tok = 'tok-r23-04';
    const srv = await createCognitionServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        stateDir,
        botmuxBin: 'botmux',
        botmuxArgs: [],
        wikis: [wiki],
        traceDirs: [],
        traceHubDir: join(tmp, 'hub-r23-04'),
        evalDir: join(tmp, 'eval-r23-04'),
        businessRepos: repoConfigs,
        compiler: { driver: 'heuristic' },
        budget: defaultBudgetPolicy(),
        tokens: { consoleToken: tok },
      },
      lintRunner: realLint,
      env: {},
    });
    const { port } = await srv.start();
    try {
      for (const pid of ['prop-legacy-kind-mismatch', 'prop-legacy-hash-new']) {
        const res = await rawHttp({
          port,
          method: 'POST',
          path: `/api/proposals/${pid}/decision`,
          headers: { 'Content-Type': 'application/json', 'X-Console-Token': tok, Origin: `http://127.0.0.1:${port}` },
          body: JSON.stringify({ decision: 'approved' }),
        });
        expect([400, 403]).toContain(res.status);
      }
      const after = new Map(storage.loadProposals().map((p) => [p.proposalId, p.status]));
      expect(after.get('prop-legacy-kind-mismatch')).toBe('pending');
      expect(after.get('prop-legacy-hash-new')).toBe('pending');
    } finally {
      await srv.stop();
    }
  });

  // [R2-3-05] P1-C & P1-D & P1-E:
  // - saveTraceCursor failure rolls back proposals/openLoops/state/compiler-runs/trace-cursor BEFORE releasing .state.lock,
  //   and compiler-runs.json contains strictly ONE record (failed) for runId (no completed+failed duplicate).
  // - stale lock reclaim uses <lockPath>.reclaim arbiter and preserves displaced lock as .lock-conflict-* when linkSync fails.
  // - Git exact-byte commit and revert preserve 100755 executable mode and reject 120000 symlink entries.
  it('[R2-3-05] rolls back all 5 state files under one lock on cursor failure, arbitrates stale lock reclaim, and preserves 100755 Git modes', async () => {
    // 1) P1-C: single-lock rollback of all 5 state files + unique runId upsert.
    const wikiRoot = join(tmp, 'wiki-r23-05');
    const stateDir = join(tmp, 'state-r23-05');
    const wiki = createGitWiki(wikiRoot);
    const storage = new PluginStorage(stateDir, 'L0');
    const headBefore = git(wikiRoot, ['rev-parse', 'HEAD']);
    const stateBefore = storage.loadState();
    const prevKey = 'raw:tr-prev-r23';
    storage.saveTraceCursor({ [prevKey]: { mtimeMs: 1, updatedAt: '2026-12-18T00:00:00.000Z', size: 1, traceId: 'tr-prev-r23' } }, wiki.id);
    storage.saveProposals([]);
    storage.saveOpenLoops([]);

    let stateLockHeldDuringRestore = false;
    const origRestore = storage.restoreStateFileSnapshots.bind(storage);
    storage.restoreStateFileSnapshots = (snaps, names) => {
      stateLockHeldDuringRestore = existsSync(join(stateDir, '.state.lock'));
      return origRestore(snaps, names);
    };
    const origSaveCursor = storage.saveTraceCursor.bind(storage);
    let failCursor = true;
    storage.saveTraceCursor = (cur, wikiId) => {
      origSaveCursor(cur, wikiId); // mutate disk before failing
      if (failCursor) {
        failCursor = false;
        throw new Error('simulated cursor disk error');
      }
    };

    const trace = makeTrace({ traceId: 'tr-p1c-1', mode: 'oncall', scope: 'thread' });
    const traceKey = 'raw:tr-p1c-1';
    const nextCursor = { [traceKey]: { mtimeMs: 2, updatedAt: trace.updatedAt, size: 10, traceId: trace.traceId } };
    const failRun = await runSingleWriterCompile({
      wiki,
      storage,
      driver: new MockCompilerDriver(async () => ({
        wikiUpdates: [{ path: 'topics/p1c.md', type: 'topic', title: 'P1C', summary: 'S', body: 'Body', sources: ['trace:tr-p1c-1'], mode: 'create' }],
        skillProposals: [{ kind: 'skill', targetPath: 'skills/p1c/SKILL.md', title: 'P1C Skill', rationale: 'r', evidenceIds: ['tr-p1c-1'], beforeContent: '', afterContent: '# P1C\n' }],
        openLoops: [{ kind: 'question', title: 'P1C Loop', entities: ['api'], evidenceRefs: ['trace:tr-p1c-1'] }],
        consumedInboxPaths: [],
        processedTraceKeys: [traceKey],
        summary: 'p1c',
      })),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [trace],
      traceKeysById: { [trace.traceId]: traceKey },
      nextTraceCursor: nextCursor,
      businessRepoSummaries: [],
    });
    expect(failRun.status).toBe('failed');
    expect(stateLockHeldDuringRestore).toBe(true);
    expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(existsSync(join(wikiRoot, 'topics', 'p1c.md'))).toBe(false);
    expect(storage.loadProposals()).toEqual([]);
    expect(storage.loadOpenLoops()).toEqual([]);
    expect(storage.loadState().wikiStatus[wiki.id]).toEqual(stateBefore.wikiStatus[wiki.id]);
    expect(storage.loadTraceCursor(wiki.id)[traceKey]).toBeUndefined();
    expect(storage.loadTraceCursor(wiki.id)[prevKey]?.traceId).toBe('tr-prev-r23');
    const runsForId = storage.loadCompilerRuns().filter((r) => r.runId === failRun.runId);
    expect(runsForId.length).toBe(1);
    expect(runsForId[0]!.status).toBe('failed');

    // Direct upsertCompilerRun uniqueness check: completed followed by failed with same runId replaces it.
    storage.appendCompilerRun({ ...failRun, status: 'completed', error: undefined });
    storage.appendCompilerRun({ ...failRun, status: 'failed' });
    const deduped = storage.loadCompilerRuns().filter((r) => r.runId === failRun.runId);
    expect(deduped.length).toBe(1);
    expect(deduped[0]!.status).toBe('failed');

    // 2) P1-D: active .reclaim arbiter blocks concurrent reclaimer; linkSync failure preserves .lock-conflict-*.
    const lockDir = join(tmp, 'locks-r23-05');
    mkdirSync(lockDir, { recursive: true });
    const lockPath = join(lockDir, 'target.lock');
    const oldTime = new Date(Date.now() - 60_000);
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999, token: 'dead-a', startedAt: '2020-01-01T00:00:00.000Z' }));
    utimesSync(lockPath, oldTime, oldTime);
    const arbPath = `${lockPath}.reclaim`;
    writeFileSync(arbPath, JSON.stringify({ pid: process.pid, token: 'live-arb', startedAt: new Date().toISOString() }));
    expect(() => acquireFileLock(lockPath, { staleMs: 1000, corruptGraceMs: 1000, waitMs: 0 })).toThrow(/lock_busy|currently held/i);
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).token).toBe('dead-a');
    unlinkSync(arbPath);

    let conflictReported = '';
    let arbiterExistedDuringRename = false;
    let errThrown: unknown;
    try {
      acquireFileLock(lockPath, {
        staleMs: 1000,
        corruptGraceMs: 1000,
        waitMs: 0,
        onConflict: (p) => { conflictReported = p; },
        onBeforeReclaimRename: () => {
          arbiterExistedDuringRename = existsSync(arbPath);
          // Holder C replaces dead-a right before renameSync (new inode + live PID + new token).
          unlinkSync(lockPath);
          writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'holder-c', startedAt: new Date().toISOString() }));
        },
        onBeforeReclaimRestore: () => {
          // Holder D occupies canonicalLock before linkSync restore runs.
          writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'holder-d', startedAt: new Date().toISOString() }));
        },
      });
    } catch (e) {
      errThrown = e;
    }
    expect(arbiterExistedDuringRename).toBe(true);
    expect(existsSync(arbPath)).toBe(false);
    expect(errThrown).toBeInstanceOf(SecurityError);
    expect((errThrown as SecurityError).code).toBe('lock_reclaim_conflict');
    expect(conflictReported).toContain('.lock-conflict-');
    expect(existsSync(conflictReported)).toBe(true);
    expect(JSON.parse(readFileSync(conflictReported, 'utf8')).token).toBe('holder-c');
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).token).toBe('holder-d');

    // 3) P1-E: 100755 executable mode preserved on compile update and revert; 120000 symlink rejected.
    const modeRoot = join(tmp, 'wiki-mode-r23-05');
    const modeState = join(tmp, 'state-mode-r23-05');
    const modeWiki = createGitWiki(modeRoot);
    const modeStorage = new PluginStorage(modeState, 'L0');
    mkdirSync(join(modeRoot, 'topics'), { recursive: true });
    const execPage = join(modeRoot, 'topics', 'runbook.md');
    writeFileSync(execPage, '---\ntitle: "Runbook"\ntype: topic\nupdated: 2026-12-18\nsummary: "R"\n---\n\n# Runbook\n\nv1\n');
    chmodSync(execPage, 0o755);
    writeFileSync(join(modeRoot, 'index.md'), `${readFileSync(join(modeRoot, 'index.md'), 'utf8').trimEnd()}\n- [Runbook](topics/runbook.md) — R\n`);
    git(modeRoot, ['add', '-A']);
    git(modeRoot, ['update-index', '--chmod=+x', 'topics/runbook.md']);
    git(modeRoot, ['commit', '--no-gpg-sign', '-m', 'add executable runbook']);
    expect(git(modeRoot, ['ls-tree', 'HEAD', 'topics/runbook.md'])).toMatch(/^100755 /);

    const updRes = await runSingleWriterCompile({
      wiki: modeWiki,
      storage: modeStorage,
      driver: new MockCompilerDriver(async () => ({
        wikiUpdates: [{ path: 'topics/runbook.md', type: 'topic', title: 'Runbook', summary: 'R2', body: 'v2 body', sources: ['s'], mode: 'merge' }],
        skillProposals: [],
        openLoops: [],
        consumedInboxPaths: [],
        processedTraceKeys: [],
        summary: 'upd',
      })),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [],
      businessRepoSummaries: [],
    });
    expect(updRes.status).toBe('completed');
    expect(git(modeRoot, ['ls-tree', 'HEAD', 'topics/runbook.md'])).toMatch(/^100755 /);
    expect(git(modeRoot, ['ls-files', '--stage', 'topics/runbook.md'])).toMatch(/^100755 /);
    if (process.platform !== 'win32') {
      expect((lstatSync(execPage).mode & 0o100) !== 0).toBe(true);
    }

    // Downgrade mode 100755 -> 100644, commit, then revert -> 100755 restored!
    chmodSync(execPage, 0o644);
    git(modeRoot, ['update-index', '--chmod=-x', 'topics/runbook.md']);
    git(modeRoot, ['commit', '--no-gpg-sign', '-m', 'drop exec bit']);
    const dropExecSha = git(modeRoot, ['rev-parse', 'HEAD']);
    expect(git(modeRoot, ['ls-tree', 'HEAD', 'topics/runbook.md'])).toMatch(/^100644 /);

    revertWikiCommit(modeWiki, dropExecSha, realLint, { stateDir: modeState });
    expect(git(modeRoot, ['ls-tree', 'HEAD', 'topics/runbook.md'])).toMatch(/^100755 /);
    expect(git(modeRoot, ['ls-files', '--stage', 'topics/runbook.md'])).toMatch(/^100755 /);
    if (process.platform !== 'win32') {
      expect((lstatSync(execPage).mode & 0o100) !== 0).toBe(true);
    }

    // Reject 120000 symlink entry in revert AND in compile.
    const symRoot = join(tmp, 'wiki-sym-r23-05');
    const symWiki = createGitWiki(symRoot);
    git(symRoot, ['config', 'core.symlinks', 'false']);
    symlinkSync('SCHEMA.md', join(symRoot, 'topics-link.md'));
    git(symRoot, ['add', 'topics-link.md']);
    git(symRoot, ['commit', '--no-gpg-sign', '-m', 'add symlink']);
    const symSha = git(symRoot, ['rev-parse', 'HEAD']);
    expect(git(symRoot, ['ls-tree', 'HEAD', 'topics-link.md'])).toMatch(/^120000 /);
    expect(() => revertWikiCommit(symWiki, symSha, realLint, { stateDir: modeState })).toThrow(/symlink|unsafe_revert_entry/i);
  });

  // [R2-3-06] P2-B: pure HTTP Host validation treats only port 80 as omittable default (rejects omitted port on 443).
  it('[R2-3-06] rejects Host without explicit port on plain HTTP 443 while allowing port 80 and explicit :443', async () => {
    expect(isAllowedLoopbackHostHeader('127.0.0.1', 80)).toBe(true);
    expect(isAllowedLoopbackHostHeader('localhost', 80)).toBe(true);
    expect(isAllowedLoopbackHostHeader('127.0.0.1', 443)).toBe(false);
    expect(isAllowedLoopbackHostHeader('localhost', 443)).toBe(false);
    expect(isAllowedLoopbackHostHeader('127.0.0.1:443', 443)).toBe(true);
    expect(isAllowedLoopbackOrigin('http://127.0.0.1', 443, '127.0.0.1')).toBe(false);
    expect(isAllowedLoopbackOrigin('http://127.0.0.1:443', 443, '127.0.0.1:443')).toBe(true);
    expect(isAllowedLoopbackOrigin('http://127.0.0.1', 80, '127.0.0.1')).toBe(true);

    // Live server rejects omitted non-80 port with HTTP 403.
    const stateDir = join(tmp, 'state-r23-06');
    const wikiRoot = join(tmp, 'wiki-r23-06');
    const wiki = createGitWiki(wikiRoot);
    const srv = await createCognitionServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        stateDir,
        botmuxBin: 'botmux',
        botmuxArgs: [],
        wikis: [wiki],
        traceDirs: [],
        traceHubDir: join(tmp, 'hub-r23-06'),
        evalDir: join(tmp, 'eval-r23-06'),
        businessRepos: [],
        compiler: { driver: 'heuristic' },
        budget: defaultBudgetPolicy(),
        tokens: { consoleToken: 'tok-r23-06' },
      },
      lintRunner: realLint,
      env: {},
    });
    const { port } = await srv.start();
    try {
      expect((await rawHttp({ port, method: 'GET', path: '/api/overview', headers: { Host: '127.0.0.1' } })).status).toBe(403);
      expect((await rawHttp({ port, method: 'GET', path: '/api/overview', headers: { Host: `127.0.0.1:${port}` } })).status).toBe(200);
    } finally {
      await srv.stop();
    }
  });

  // [R2-4-01] P1-1: atomicWriteFile/writeFileExclusiveAtomic apply exact mode via fchmodSync before publish,
  // and publishWikiFiles registers appliedWrites immediately after file publish (before post-publish mode sync)
  // so injected EPERM during mode sync cleanly rolls back both updated and newly created files, HEAD, and index.
  it('[R2-4-01] sets exact mode pre-publish and rolls back updated/new files cleanly when post-publish mode sync fails with EPERM', async () => {
    // 1. Verify exactMode sets exact permissions via fchmodSync even under restrictive umask (non-win32).
    if (process.platform !== 'win32') {
      const modeDir = join(tmp, 'exact-mode-r24-01');
      mkdirSync(modeDir, { recursive: true });
      const prevUmask = process.umask(0o077);
      try {
        const atomicPath = join(modeDir, 'atomic-exec.sh');
        const exclPath = join(modeDir, 'excl-exec.sh');
        atomicWriteFile(atomicPath, '#!/bin/sh\n', 0o755, modeDir, true);
        expect(writeFileExclusiveAtomic(exclPath, '#!/bin/sh\n', 0o755, modeDir, true)).toBe(true);
        expect(lstatSync(atomicPath).mode & 0o777).toBe(0o755);
        expect(lstatSync(exclPath).mode & 0o777).toBe(0o755);
      } finally {
        process.umask(prevUmask);
      }
    }

    // 2. Compile updating an existing 100755 file: inject EPERM in syncFileMode and verify full rollback.
    const updRoot = join(tmp, 'wiki-upd-r24-01');
    const updStateDir = join(tmp, 'state-upd-r24-01');
    const updWiki = createGitWiki(updRoot);
    const execPageRel = 'topics/exec-runbook.md';
    const execPageAbs = join(updRoot, execPageRel);
    const origExecContent = '---\ntitle: "Exec Runbook"\ntype: topic\nupdated: 2026-12-18\nsummary: "Executable runbook"\n---\n\n# Exec Runbook\n\nOriginal executable body.\n';
    writeFileSync(execPageAbs, origExecContent, 'utf8');
    if (process.platform !== 'win32') chmodSync(execPageAbs, 0o755);
    const origIndexBase = readFileSync(join(updRoot, 'index.md'), 'utf8').trimEnd();
    writeFileSync(
      join(updRoot, 'index.md'),
      `${origIndexBase}\n- [Exec Runbook](topics/exec-runbook.md) — Executable runbook\n`,
      'utf8',
    );
    git(updRoot, ['add', '-A']);
    git(updRoot, ['update-index', '--chmod=+x', execPageRel]);
    git(updRoot, ['commit', '--no-gpg-sign', '-m', 'add executable runbook']);
    const headBeforeUpd = git(updRoot, ['rev-parse', 'HEAD']);
    const indexBeforeUpd = git(updRoot, ['ls-files', '--stage', execPageRel]);
    const origIndexContent = readFileSync(join(updRoot, 'index.md'), 'utf8');

    const updStorage = new PluginStorage(updStateDir, 'L0');
    const updDriver = new MockCompilerDriver(() => ({
      wikiUpdates: [{
        path: execPageRel,
        type: 'topic',
        title: 'Exec Runbook',
        summary: 'Updated runbook',
        body: 'Mutated body for rollback test.',
        sources: ['trace:t-upd'],
        mode: 'merge',
      }],
      consumedInboxPaths: [],
      processedTraceKeys: ['t-upd'],
      skillProposals: [],
      openLoops: [],
      summary: 'update exec runbook',
    }));
    let updSyncThrown = false;
    const updSummary = await runSingleWriterCompile({
      wiki: updWiki,
      storage: updStorage,
      driver: updDriver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [makeTrace({ traceId: 't-upd', mode: 'oncall', summary: { signal: 'exec runbook update' } })],
      businessRepoSummaries: [],
      syncFileMode: (targetAbs) => {
        if (targetAbs.endsWith('exec-runbook.md')) {
          updSyncThrown = true;
          throw Object.assign(new Error('EPERM: simulated chmod failure'), { code: 'EPERM' });
        }
      },
    });
    expect(updSyncThrown).toBe(true);
    expect(updSummary.status).toBe('failed');
    expect(updSummary.error).toContain('EPERM');
    expect(updSummary.error).not.toContain('rollback incomplete');
    expect(readFileSync(execPageAbs, 'utf8')).toBe(origExecContent);
    expect(readFileSync(join(updRoot, 'index.md'), 'utf8')).toBe(origIndexContent);
    expect(git(updRoot, ['rev-parse', 'HEAD'])).toBe(headBeforeUpd);
    expect(git(updRoot, ['ls-files', '--stage', execPageRel])).toBe(indexBeforeUpd);
    expect(git(updRoot, ['status', '--porcelain'])).toBe('');
    if (process.platform !== 'win32') {
      expect(lstatSync(execPageAbs).mode & 0o777).toBe(0o755);
    }

    // 3. Compile creating a brand-new file: inject EPERM in syncFileMode and verify new file is removed & repo clean.
    const newPageRel = 'topics/brand-new-r24.md';
    const newPageAbs = join(updRoot, newPageRel);
    const newDriver = new MockCompilerDriver(() => ({
      wikiUpdates: [{
        path: newPageRel,
        type: 'topic',
        title: 'Brand New',
        summary: 'New topic',
        body: 'Should be removed on EPERM.',
        sources: ['trace:t-new'],
        mode: 'replace',
      }],
      consumedInboxPaths: [],
      processedTraceKeys: ['t-new'],
      skillProposals: [],
      openLoops: [],
      summary: 'create new topic',
    }));
    let newSyncThrown = false;
    const newSummary = await runSingleWriterCompile({
      wiki: updWiki,
      storage: updStorage,
      driver: newDriver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLint,
      newTraces: [makeTrace({ traceId: 't-new', mode: 'oncall', summary: { signal: 'new page trace' } })],
      businessRepoSummaries: [],
      syncFileMode: (targetAbs) => {
        if (targetAbs.endsWith('brand-new-r24.md')) {
          newSyncThrown = true;
          throw Object.assign(new Error('EPERM: simulated chmod failure on new file'), { code: 'EPERM' });
        }
      },
    });
    expect(newSyncThrown).toBe(true);
    expect(newSummary.status).toBe('failed');
    expect(newSummary.error).toContain('EPERM');
    expect(newSummary.error).not.toContain('rollback incomplete');
    expect(existsSync(newPageAbs)).toBe(false);
    expect(readFileSync(join(updRoot, 'index.md'), 'utf8')).toBe(origIndexContent);
    expect(git(updRoot, ['rev-parse', 'HEAD'])).toBe(headBeforeUpd);
    expect(git(updRoot, ['status', '--porcelain'])).toBe('');

    // 4. Revert commit (both M update and A re-creation paths): inject EPERM in syncFileMode and verify full rollback.
    const revRoot = join(tmp, 'wiki-rev-r24-01');
    const revStateDir = join(tmp, 'state-rev-r24-01');
    mkdirSync(revStateDir, { recursive: true });
    const revWiki = createGitWiki(revRoot);
    const revExecAbs = join(revRoot, execPageRel);
    const revDelRel = 'topics/deleted-then-restored.md';
    const revDelAbs = join(revRoot, revDelRel);
    writeFileSync(revExecAbs, origExecContent, 'utf8');
    if (process.platform !== 'win32') chmodSync(revExecAbs, 0o755);
    writeFileSync(
      revDelAbs,
      '---\ntitle: "Deleted Page"\ntype: topic\nupdated: 2026-12-18\nsummary: "Restorable"\n---\n\n# Deleted Page\n\nRestorable content.\n',
      'utf8',
    );
    const revIndexBase = readFileSync(join(revRoot, 'index.md'), 'utf8').trimEnd();
    writeFileSync(
      join(revRoot, 'index.md'),
      `${revIndexBase}\n- [Deleted Page](topics/deleted-then-restored.md) — Restorable\n- [Exec Runbook](topics/exec-runbook.md) — Executable\n`,
      'utf8',
    );
    git(revRoot, ['add', '-A']);
    git(revRoot, ['update-index', '--chmod=+x', execPageRel]);
    git(revRoot, ['commit', '--no-gpg-sign', '-m', 'base commit with exec and deletable page']);
    expect(realLint(revWiki).ok).toBe(true);

    // Commit to revert: drops exec bit on exec-runbook.md and deletes deleted-then-restored.md.
    const modifiedExecContent = '---\ntitle: "Exec Runbook"\ntype: topic\nupdated: 2026-12-19\nsummary: "Non-exec"\n---\n\n# Exec Runbook\n\nNon-exec version.\n';
    writeFileSync(revExecAbs, modifiedExecContent, 'utf8');
    if (process.platform !== 'win32') chmodSync(revExecAbs, 0o644);
    unlinkSync(revDelAbs);
    writeFileSync(
      join(revRoot, 'index.md'),
      `${revIndexBase}\n- [Exec Runbook](topics/exec-runbook.md) — Non-exec\n`,
      'utf8',
    );
    git(revRoot, ['add', '-A']);
    git(revRoot, ['update-index', '--chmod=-x', execPageRel]);
    git(revRoot, ['commit', '--no-gpg-sign', '-m', 'drop exec and delete page']);
    expect(realLint(revWiki).ok).toBe(true);
    const targetRevertSha = git(revRoot, ['rev-parse', 'HEAD']);
    const indexBeforeRevert = git(revRoot, ['ls-files', '--stage', execPageRel]);

    // Case 4a: fail on newly re-created file (A path).
    let revNewSyncThrown = false;
    expect(() => revertWikiCommit(revWiki, targetRevertSha, realLint, {
      stateDir: revStateDir,
      syncFileMode: (targetAbs) => {
        if (targetAbs.endsWith('deleted-then-restored.md')) {
          revNewSyncThrown = true;
          throw Object.assign(new Error('EPERM: revert new file chmod'), { code: 'EPERM' });
        }
      },
    })).toThrow(/EPERM: revert new file chmod/);
    expect(revNewSyncThrown).toBe(true);
    expect(existsSync(revDelAbs)).toBe(false);
    expect(readFileSync(revExecAbs, 'utf8')).toBe(modifiedExecContent);
    expect(git(revRoot, ['rev-parse', 'HEAD'])).toBe(targetRevertSha);
    expect(git(revRoot, ['ls-files', '--stage', execPageRel])).toBe(indexBeforeRevert);
    expect(git(revRoot, ['status', '--porcelain'])).toBe('');

    // Case 4b: fail on updated file (M path restoring 100755 from 100644).
    let revUpdSyncThrown = false;
    expect(() => revertWikiCommit(revWiki, targetRevertSha, realLint, {
      stateDir: revStateDir,
      syncFileMode: (targetAbs) => {
        if (targetAbs.endsWith('exec-runbook.md')) {
          revUpdSyncThrown = true;
          throw Object.assign(new Error('EPERM: revert update chmod'), { code: 'EPERM' });
        }
      },
    })).toThrow(/EPERM: revert update chmod/);
    expect(revUpdSyncThrown).toBe(true);
    expect(existsSync(revDelAbs)).toBe(false);
    expect(readFileSync(revExecAbs, 'utf8')).toBe(modifiedExecContent);
    expect(git(revRoot, ['rev-parse', 'HEAD'])).toBe(targetRevertSha);
    expect(git(revRoot, ['ls-files', '--stage', execPageRel])).toBe(indexBeforeRevert);
    expect(git(revRoot, ['status', '--porcelain'])).toBe('');
    if (process.platform !== 'win32') {
      expect((lstatSync(revExecAbs).mode & 0o100) === 0).toBe(true);
    }
  });

  // [R2-4-03] P1-B: heuristic driver marks hasMoreInput=true (NOT truncatedOrFiltered) when 40-inbox (non-business)
  // or 30-trace input batch slicing leaves overflow items for a later round, avoiding head-of-line blocking on empty items.
  it('[R2-4-03] sets hasMoreInput=true (without truncatedOrFiltered) when heuristic slices >30 empty traces or >40 inbox notes', async () => {
    const driver = new HeuristicCompilerDriver();
    const baseWiki: WikiConfig = {
      id: 'team',
      label: 'Team',
      root: join(tmp, 'wiki-r24-03'),
      template: 'team',
      traceModes: ['oncall', 'general'],
      allowedBusinessRepos: ['svc-repo'],
    };

    const makeEmptyTrace = (idx: number): ExportedTraceRecord => ({
      schemaVersion: 1,
      traceId: `trace-empty-${String(idx).padStart(3, '0')}`,
      sessionId: `sess-empty-${idx}`,
      mode: 'oncall',
      scope: 'chat',
      status: 'closed',
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:05:00.000Z',
      turnCount: 1,
      loadedSkills: [],
      summary: {},
      origin: {},
      events: [],
      metrics: { toolCallCount: 0, errorCount: 0 },
    });

    // 31 empty traces on wiki track -> sliced to 30, hasMoreInput=true and truncatedOrFiltered=false.
    const traces31 = Array.from({ length: 31 }, (_, i) => makeEmptyTrace(i + 1));
    const res31Traces = await driver.compile({
      wiki: baseWiki,
      compileTrack: 'wiki',
      existingIndex: '# Index\n',
      relevantPages: [],
      inboxNotes: [],
      newTraces: traces31,
      businessRepoSummaries: [],
      businessSkillContents: [],
      nowIso: '2026-12-19T00:10:00.000Z',
    });
    expect(res31Traces.hasMoreInput).toBe(true);
    expect(Boolean(res31Traces.truncatedOrFiltered)).toBe(false);
    expect(res31Traces.processedTraceKeys?.length).toBe(30);

    // 41 minimal inbox notes on wiki track -> sliced to 40, hasMoreInput=true and truncatedOrFiltered=false.
    const inbox41 = Array.from({ length: 41 }, (_, i) => ({
      filename: `note-${String(i + 1).padStart(3, '0')}.md`,
      relPath: `inbox/note-${String(i + 1).padStart(3, '0')}.md`,
      title: `Empty Note ${i + 1}`,
      entity: `svc-${i + 1}`,
      kind: 'topic',
      confidence: 'high',
      content: '---\ntitle: Empty\n---\n\n# Empty\n',
    }));
    const res41Inbox = await driver.compile({
      wiki: baseWiki,
      compileTrack: 'wiki',
      existingIndex: '# Index\n',
      relevantPages: [],
      inboxNotes: inbox41,
      newTraces: [],
      businessRepoSummaries: [],
      businessSkillContents: [],
      nowIso: '2026-12-19T00:10:00.000Z',
    });
    expect(res41Inbox.hasMoreInput).toBe(true);
    expect(Boolean(res41Inbox.truncatedOrFiltered)).toBe(false);
    expect(res41Inbox.consumedInboxPaths?.length).toBe(40);

    // Business track ignores inboxNotes (inbox belongs only to wiki track), so 41 inbox + 2 empty traces has neither flag;
    // whereas 31 eligible oncall traces on business track sets hasMoreInput=true without truncatedOrFiltered.
    const resBizInboxOnly = await driver.compile({
      wiki: baseWiki,
      compileTrack: 'business',
      existingIndex: '',
      relevantPages: [],
      inboxNotes: inbox41,
      newTraces: traces31.slice(0, 2),
      businessRepoSummaries: [],
      businessSkillContents: [],
      nowIso: '2026-12-19T00:10:00.000Z',
    });
    expect(Boolean(resBizInboxOnly.hasMoreInput)).toBe(false);
    expect(Boolean(resBizInboxOnly.truncatedOrFiltered)).toBe(false);

    const resBiz31Traces = await driver.compile({
      wiki: baseWiki,
      compileTrack: 'business',
      existingIndex: '',
      relevantPages: [],
      inboxNotes: [],
      newTraces: traces31,
      businessRepoSummaries: [],
      businessSkillContents: [],
      nowIso: '2026-12-19T00:10:00.000Z',
    });
    expect(resBiz31Traces.hasMoreInput).toBe(true);
    expect(Boolean(resBiz31Traces.truncatedOrFiltered)).toBe(false);
    expect(resBiz31Traces.processedTraceKeys?.length).toBe(30);
  });

  // [R2-4-04] P2-2: TurnRedactedJsonlScanner enforces RFC 3629 UTF-8 across the entire stream (including fast path
  // and byte-by-byte chunk boundaries) and rejects forbidden prototype keys anywhere in the file (including line 201
  // and \uXXXX escapes), while passing valid multi-byte UTF-8 split across chunks.
  it('[R2-4-04] rejects malformed UTF-8 and forbidden prototype keys across full stream/chunks while passing valid multi-byte UTF-8', () => {
    const scanAllAndByteByByte = (buf: Buffer) => {
      const whole = new TurnRedactedJsonlScanner();
      whole.feed(buf);
      const rWhole = whole.finish();

      const bytewise = new TurnRedactedJsonlScanner();
      for (let i = 0; i < buf.length; i += 1) {
        bytewise.feed(buf.subarray(i, i + 1));
      }
      const rByte = bytewise.finish();
      expect(rByte).toEqual(rWhole);
      return rWhole;
    };

    const wrapMsg = (rawBytes: number[]): Buffer =>
      Buffer.concat([Buffer.from('{"msg":"'), Buffer.from(rawBytes), Buffer.from('"}\n')]);

    // Invalid UTF-8 sequences in normal string values (fast path):
    const invalidUtf8Cases: Array<{ name: string; buf: Buffer }> = [
      { name: 'isolated 0xFF', buf: wrapMsg([0xff]) },
      { name: 'isolated continuation 0x80', buf: wrapMsg([0x80]) },
      { name: 'overlong 2-byte 0xC0 0xAF', buf: wrapMsg([0xc0, 0xaf]) },
      { name: 'overlong 2-byte 0xC1 0x80', buf: wrapMsg([0xc1, 0x80]) },
      { name: 'overlong 3-byte 0xE0 0x80 0xAF', buf: wrapMsg([0xe0, 0x80, 0xaf]) },
      { name: 'overlong 4-byte 0xF0 0x80 0x80 0xAF', buf: wrapMsg([0xf0, 0x80, 0x80, 0xaf]) },
      { name: 'UTF-8 surrogate U+D800', buf: wrapMsg([0xed, 0xa0, 0x80]) },
      { name: 'UTF-8 surrogate U+DFFF', buf: wrapMsg([0xed, 0xbf, 0xbf]) },
      { name: 'above U+10FFFF (0xF4 0x90)', buf: wrapMsg([0xf4, 0x90, 0x80, 0x80]) },
      { name: 'invalid lead 0xF5', buf: wrapMsg([0xf5, 0x80, 0x80, 0x80]) },
      { name: 'truncated 3-byte before quote', buf: wrapMsg([0xe4, 0xb8]) },
      { name: 'truncated 3-byte at EOF', buf: Buffer.concat([Buffer.from('{"msg":"'), Buffer.from([0xe4, 0xb8])]) },
      { name: 'invalid UTF-8 inside object key', buf: Buffer.concat([Buffer.from('{"'), Buffer.from([0xff]), Buffer.from('":1}\n')]) },
    ];
    for (const tc of invalidUtf8Cases) {
      const res = scanAllAndByteByByte(tc.buf);
      expect(res.malformed).toBe(true);
      expect(res.hasProtectedMarker).toBe(false);
    }

    // Valid multi-byte UTF-8 (2-byte, 3-byte CJK, 4-byte emoji, max U+10FFFF) split byte-by-byte passes cleanly.
    const validUtf8 = Buffer.concat([
      Buffer.from('{"café":"中文🚀'),
      Buffer.from([0xf4, 0x8f, 0xbf, 0xbf]),
      Buffer.from('","type":"user_message"}\n'),
    ]);
    const validRes = scanAllAndByteByByte(validUtf8);
    expect(validRes.malformed).toBe(false);
    expect(validRes.hasProtectedMarker).toBe(false);

    // Forbidden prototype keys past line 200 (including \uXXXX escapes) fail closed in scanner AND loadAllTraces.
    const filler200 = Array.from({ length: 200 }, (_, i) => JSON.stringify({ type: 'user_message', idx: i })).join('\n');
    const forbiddenCases = [
      { id: 'trace-proto-201', line201: '{"__proto__":{}}' },
      { id: 'trace-ctor-201', line201: '{"constructor":{}}' },
      { id: 'trace-prototype-201', line201: '{"prototype":{}}' },
      { id: 'trace-proto-esc-201', line201: '{"\\u005f_proto__":{}}' },
      { id: 'trace-bad-utf8-201', raw201: wrapMsg([0x61, 0xff, 0x62]) },
    ];
    const traceRoot = join(tmp, 'traces-r24-04');
    mkdirSync(traceRoot, { recursive: true });
    for (const fc of forbiddenCases) {
      const payload = fc.raw201
        ? Buffer.concat([Buffer.from(`${filler200}\n`), fc.raw201])
        : Buffer.from(`${filler200}\n${fc.line201}\n`, 'utf8');
      const scanRes = scanAllAndByteByByte(payload);
      expect(scanRes.malformed).toBe(true);

      const dir = join(traceRoot, fc.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'meta.json'), JSON.stringify({
        sessionId: fc.id,
        mode: 'oncall',
        scope: 'chat',
        status: 'closed',
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:01:00.000Z',
      }), 'utf8');
      writeFileSync(join(dir, 'events.jsonl'), payload);
    }

    // Control case: "__proto__" as a string VALUE on line 201 is valid JSON and must NOT be flagged malformed.
    const ctrlId = 'trace-proto-value-ok-201';
    const ctrlBuf = Buffer.from(`${filler200}\n{"msg":"__proto__","ok":"中文🚀"}\n`, 'utf8');
    expect(scanAllAndByteByByte(ctrlBuf)).toEqual({ hasProtectedMarker: false, malformed: false });
    const ctrlDir = join(traceRoot, ctrlId);
    mkdirSync(ctrlDir, { recursive: true });
    writeFileSync(join(ctrlDir, 'meta.json'), JSON.stringify({
      sessionId: ctrlId,
      mode: 'oncall',
      scope: 'chat',
      status: 'closed',
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:01:00.000Z',
    }), 'utf8');
    writeFileSync(join(ctrlDir, 'events.jsonl'), ctrlBuf);

    const loadedAll = loadAllTraces({
      traceDirs: [traceRoot],
      traceHubDir: join(tmp, 'hub-r24-04'),
      salt: 'salt-r24-04',
      includeProtected: true,
    });
    const loadedSafeOnly = loadAllTraces({
      traceDirs: [traceRoot],
      traceHubDir: join(tmp, 'hub-r24-04'),
      salt: 'salt-r24-04',
      includeProtected: false,
    });
    for (const fc of forbiddenCases) {
      const rec = loadedAll.find((t) => t.traceId === fc.id);
      expect(rec).toBeDefined();
      expect(rec?.meta?.eventsUnverifiable).toBe(true);
      expect(rec?.meta?.unverifiable).toBe(true);
      expect(rec?.meta?.protected).toBe(true);
      expect(isProtectedTraceRecord(rec!)).toBe(true);
      expect(loadedSafeOnly.find((t) => t.traceId === fc.id)).toBeUndefined();
    }
    const ctrlRec = loadedAll.find((t) => t.traceId === ctrlId);
    expect(ctrlRec).toBeDefined();
    expect(ctrlRec?.meta?.eventsUnverifiable).toBeUndefined();
    expect(isProtectedTraceRecord(ctrlRec!)).toBe(false);
    expect(loadedSafeOnly.find((t) => t.traceId === ctrlId)).toBeDefined();
  });

  // [R2-5-01] P1-A: decouple Git mode (100644/100755) from POSIX group/other bits so publishing,
  // creating, reverting, and rolling back never widen 0600/0640/0700 or violate restrictive umask.
  it('[R2-5-01] preserves exact 0600/0640/0700 permissions on publish, rollback, restrictive umask creation, and revert', async () => {
    if (process.platform === 'win32') return;

    const wikiRoot = join(tmp, 'wiki-r25-01');
    const stateDir = join(tmp, 'state-r25-01');
    const wiki = createGitWiki(wikiRoot);
    const priv600Rel = 'topics/private-600.md';
    const grp640Rel = 'topics/group-640.md';
    const exec700Rel = 'topics/exec-700.md';
    const priv600Abs = join(wikiRoot, priv600Rel);
    const grp640Abs = join(wikiRoot, grp640Rel);
    const exec700Abs = join(wikiRoot, exec700Rel);

    const origPriv600 = '---\ntitle: "Private 600"\ntype: topic\nupdated: 2026-12-18\nsummary: "Private page"\n---\n\n# Private 600\n\nSecret body.\n';
    const origGrp640 = '---\ntitle: "Group 640"\ntype: topic\nupdated: 2026-12-18\nsummary: "Group page"\n---\n\n# Group 640\n\nGroup body.\n';
    const origExec700 = '---\ntitle: "Exec 700"\ntype: topic\nupdated: 2026-12-18\nsummary: "Exec page"\n---\n\n# Exec 700\n\nExec body.\n';

    writeFileSync(priv600Abs, origPriv600, 'utf8');
    writeFileSync(grp640Abs, origGrp640, 'utf8');
    writeFileSync(exec700Abs, origExec700, 'utf8');
    chmodSync(priv600Abs, 0o600);
    chmodSync(grp640Abs, 0o640);
    chmodSync(exec700Abs, 0o700);
    const baseIdx = readFileSync(join(wikiRoot, 'index.md'), 'utf8').trimEnd();
    writeFileSync(
      join(wikiRoot, 'index.md'),
      `${baseIdx}\n- [Exec 700](${exec700Rel}) — Exec page\n- [Group 640](${grp640Rel}) — Group page\n- [Private 600](${priv600Rel}) — Private page\n`,
      'utf8',
    );
    git(wikiRoot, ['add', '-A']);
    git(wikiRoot, ['update-index', '--chmod=+x', exec700Rel]);
    git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'add 0600, 0640, and 0700 pages']);
    // Ensure live modes match the exact test preconditions after commit.
    chmodSync(priv600Abs, 0o600);
    chmodSync(grp640Abs, 0o640);
    chmodSync(exec700Abs, 0o700);
    expect(realLint(wiki).ok).toBe(true);

    const storage = new PluginStorage(stateDir, 'L0');
    const prevUmask = process.umask(0o077);
    try {
      // 1. Successful update of 0600, 0640 (100644) and 0700 (100755) under umask 0077 preserves exact modes.
      const okDriver = new MockCompilerDriver(() => ({
        wikiUpdates: [
          {
            path: priv600Rel,
            type: 'topic',
            title: 'Private 600',
            summary: 'Private page updated',
            body: 'Updated secret body.',
            sources: ['trace:t-perm-ok'],
            mode: 'merge',
          },
          {
            path: grp640Rel,
            type: 'topic',
            title: 'Group 640',
            summary: 'Group page updated',
            body: 'Updated group body.',
            sources: ['trace:t-perm-ok'],
            mode: 'merge',
          },
          {
            path: exec700Rel,
            type: 'topic',
            title: 'Exec 700',
            summary: 'Exec page updated',
            body: 'Updated exec body.',
            sources: ['trace:t-perm-ok'],
            mode: 'merge',
          },
        ],
        consumedInboxPaths: [],
        processedTraceKeys: ['t-perm-ok'],
        skillProposals: [],
        openLoops: [],
        summary: 'update private/group/exec pages',
      }));
      const okRes = await runSingleWriterCompile({
        wiki,
        storage,
        driver: okDriver,
        botmuxBin: 'botmux',
        botmuxArgs: [],
        lintRunner: realLint,
        newTraces: [makeTrace({ traceId: 't-perm-ok', mode: 'oncall', summary: { signal: 'perm ok' } })],
        businessRepoSummaries: [],
      });
      expect(okRes.status).toBe('completed');
      expect(lstatSync(priv600Abs).mode & 0o777).toBe(0o600);
      expect(lstatSync(grp640Abs).mode & 0o777).toBe(0o640);
      expect(lstatSync(exec700Abs).mode & 0o777).toBe(0o700);
      expect(git(wikiRoot, ['ls-files', '--stage', priv600Rel]).startsWith('100644 ')).toBe(true);
      expect(git(wikiRoot, ['ls-files', '--stage', grp640Rel]).startsWith('100644 ')).toBe(true);
      expect(git(wikiRoot, ['ls-files', '--stage', exec700Rel]).startsWith('100755 ')).toBe(true);
      expect(git(wikiRoot, ['status', '--porcelain'])).toBe('');

      // 2. EPERM injected in syncFileMode during update of 0600 & 0640 rolls back exact 0600/0640, HEAD, index, and bytes.
      const headBeforeFail = git(wikiRoot, ['rev-parse', 'HEAD']);
      const privBytesBeforeFail = readFileSync(priv600Abs, 'utf8');
      const grpBytesBeforeFail = readFileSync(grp640Abs, 'utf8');
      const idxBeforeFail = git(wikiRoot, ['ls-files', '--stage', priv600Rel, grp640Rel]);
      const failDriver = new MockCompilerDriver(() => ({
        wikiUpdates: [
          {
            path: priv600Rel,
            type: 'topic',
            title: 'Private 600',
            summary: 'Should roll back',
            body: 'Should not persist.',
            sources: ['trace:t-perm-fail'],
            mode: 'merge',
          },
          {
            path: grp640Rel,
            type: 'topic',
            title: 'Group 640',
            summary: 'Should roll back',
            body: 'Should not persist.',
            sources: ['trace:t-perm-fail'],
            mode: 'merge',
          },
        ],
        consumedInboxPaths: [],
        processedTraceKeys: ['t-perm-fail'],
        skillProposals: [],
        openLoops: [],
        summary: 'fail on syncFileMode',
      }));
      let failThrown = false;
      const failRes = await runSingleWriterCompile({
        wiki,
        storage,
        driver: failDriver,
        botmuxBin: 'botmux',
        botmuxArgs: [],
        lintRunner: realLint,
        newTraces: [makeTrace({ traceId: 't-perm-fail', mode: 'oncall', summary: { signal: 'perm fail' } })],
        businessRepoSummaries: [],
        syncFileMode: (targetAbs) => {
          if (targetAbs.endsWith('private-600.md')) {
            failThrown = true;
            throw Object.assign(new Error('EPERM: simulated chmod failure on 0600'), { code: 'EPERM' });
          }
        },
      });
      expect(failThrown).toBe(true);
      expect(failRes.status).toBe('failed');
      expect(failRes.error).toContain('EPERM');
      expect(failRes.error).not.toContain('rollback incomplete');
      expect(lstatSync(priv600Abs).mode & 0o777).toBe(0o600);
      expect(lstatSync(grp640Abs).mode & 0o777).toBe(0o640);
      expect(readFileSync(priv600Abs, 'utf8')).toBe(privBytesBeforeFail);
      expect(readFileSync(grp640Abs, 'utf8')).toBe(grpBytesBeforeFail);
      expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(headBeforeFail);
      expect(git(wikiRoot, ['ls-files', '--stage', priv600Rel, grp640Rel])).toBe(idxBeforeFail);
      expect(git(wikiRoot, ['status', '--porcelain'])).toBe('');

      // 3a. New 100644 file created under umask 0077 has mode 0600 (never widened to 0644).
      const new100644Rel = 'topics/new-umask-600.md';
      const new100644Abs = join(wikiRoot, new100644Rel);
      const newFileDriver = new MockCompilerDriver(() => ({
        wikiUpdates: [{
          path: new100644Rel,
          type: 'topic',
          title: 'New Umask 600',
          summary: 'Created under umask 0077',
          body: 'Private by umask.',
          sources: ['trace:t-new-600'],
          mode: 'replace',
        }],
        consumedInboxPaths: [],
        processedTraceKeys: ['t-new-600'],
        skillProposals: [],
        openLoops: [],
        summary: 'create new file under umask 0077',
      }));
      const newRes = await runSingleWriterCompile({
        wiki,
        storage,
        driver: newFileDriver,
        botmuxBin: 'botmux',
        botmuxArgs: [],
        lintRunner: realLint,
        newTraces: [makeTrace({ traceId: 't-new-600', mode: 'oncall', summary: { signal: 'new file 0077' } })],
        businessRepoSummaries: [],
      });
      expect(newRes.status).toBe('completed');
      expect(lstatSync(new100644Abs).mode & 0o777).toBe(0o600);
      expect(git(wikiRoot, ['ls-files', '--stage', new100644Rel]).startsWith('100644 ')).toBe(true);

      // 3b. New 100755 file created under umask 0177 gets owner exec 0700 while keeping group/other bits 000.
      const umask177Dir = join(tmp, 'umask-177-r25-01');
      mkdirSync(umask177Dir, { recursive: true });
      process.umask(0o177);
      const exclExec177 = join(umask177Dir, 'new-exec-177.sh');
      const exclNonExec177 = join(umask177Dir, 'new-plain-177.md');
      expect(writeFileExclusiveAtomic(exclExec177, '#!/bin/sh\n', 0o755, umask177Dir, 'ensure-owner-exec')).toBe(true);
      expect(writeFileExclusiveAtomic(exclNonExec177, '# plain\n', 0o644, umask177Dir, 'ensure-owner-exec')).toBe(true);
      const exec177Mode = lstatSync(exclExec177).mode & 0o777;
      const nonExec177Mode = lstatSync(exclNonExec177).mode & 0o777;
      expect(exec177Mode).toBe(0o700);
      expect(exec177Mode & 0o077).toBe(0);
      expect(nonExec177Mode).toBe(0o600);
      expect(nonExec177Mode & 0o077).toBe(0);

      // 4. Revert a 0600 file back to Git 100755: EPERM rollback restores exact 0600; clean revert yields 0700 (0077 === 0).
      process.umask(0o077);
      const revRoot = join(tmp, 'wiki-rev-r25-01');
      const revStateDir = join(tmp, 'state-rev-r25-01');
      mkdirSync(revStateDir, { recursive: true });
      const revWiki = createGitWiki(revRoot);
      const revTargetRel = 'topics/revert-exec-600.md';
      const revTargetAbs = join(revRoot, revTargetRel);
      const revV1 = '---\ntitle: "Revert Exec"\ntype: topic\nupdated: 2026-12-18\nsummary: "Exec v1"\n---\n\n# Revert Exec\n\nExec v1 body.\n';
      const revV2 = '---\ntitle: "Revert Exec"\ntype: topic\nupdated: 2026-12-19\nsummary: "Plain v2"\n---\n\n# Revert Exec\n\nPlain v2 body.\n';
      writeFileSync(revTargetAbs, revV1, 'utf8');
      chmodSync(revTargetAbs, 0o700);
      const revBaseIdx = readFileSync(join(revRoot, 'index.md'), 'utf8').trimEnd();
      writeFileSync(join(revRoot, 'index.md'), `${revBaseIdx}\n- [Revert Exec](${revTargetRel}) — Exec v1\n`, 'utf8');
      git(revRoot, ['add', '-A']);
      git(revRoot, ['update-index', '--chmod=+x', revTargetRel]);
      git(revRoot, ['commit', '--no-gpg-sign', '-m', 'v1 executable']);
      expect(realLint(revWiki).ok).toBe(true);

      writeFileSync(revTargetAbs, revV2, 'utf8');
      chmodSync(revTargetAbs, 0o600);
      writeFileSync(join(revRoot, 'index.md'), `${revBaseIdx}\n- [Revert Exec](${revTargetRel}) — Plain v2\n`, 'utf8');
      git(revRoot, ['add', '-A']);
      git(revRoot, ['update-index', '--chmod=-x', revTargetRel]);
      git(revRoot, ['commit', '--no-gpg-sign', '-m', 'v2 non-executable']);
      chmodSync(revTargetAbs, 0o600);
      expect(realLint(revWiki).ok).toBe(true);

      const shaToRevert = git(revRoot, ['rev-parse', 'HEAD']);
      const idxBeforeRev = git(revRoot, ['ls-files', '--stage', revTargetRel]);

      // 4a. EPERM on syncFileMode rolls back to exact 0600 (never widened to 0644).
      let revPermThrown = false;
      expect(() => revertWikiCommit(revWiki, shaToRevert, realLint, {
        stateDir: revStateDir,
        syncFileMode: (targetAbs) => {
          if (targetAbs.endsWith('revert-exec-600.md')) {
            revPermThrown = true;
            throw Object.assign(new Error('EPERM: revert 0600 -> 100755 failure'), { code: 'EPERM' });
          }
        },
      })).toThrow(/EPERM: revert 0600 -> 100755 failure/);
      expect(revPermThrown).toBe(true);
      expect(lstatSync(revTargetAbs).mode & 0o777).toBe(0o600);
      expect(readFileSync(revTargetAbs, 'utf8')).toBe(revV2);
      expect(git(revRoot, ['rev-parse', 'HEAD'])).toBe(shaToRevert);
      expect(git(revRoot, ['ls-files', '--stage', revTargetRel])).toBe(idxBeforeRev);
      expect(git(revRoot, ['status', '--porcelain'])).toBe('');

      // 4b. Successful revert turns 0600 into 0700 (owner exec added, group/other bits stay 0).
      const reverted = revertWikiCommit(revWiki, shaToRevert, realLint, { stateDir: revStateDir });
      expect(reverted.newSha).not.toBe(shaToRevert);
      const afterRevMode = lstatSync(revTargetAbs).mode & 0o777;
      expect(afterRevMode).toBe(0o700);
      expect(afterRevMode & 0o077).toBe(0);
      expect(readFileSync(revTargetAbs, 'utf8')).toBe(revV1);
      expect(git(revRoot, ['ls-files', '--stage', revTargetRel]).startsWith('100755 ')).toBe(true);
      expect(git(revRoot, ['status', '--porcelain'])).toBe('');
    } finally {
      process.umask(prevUmask);
    }
  });

  // [R2-5-02] P1-B: real runSingleWriterCompile across two consecutive rounds advances past 40 empty inbox notes,
  // 30 empty-signal traces without prematurely acknowledging out-of-batch items, and still narrows on MAX_PAGES overflow.
  it('[R2-5-02] advances 41 inbox notes, 31 traces, and MAX_PAGES overflow across consecutive compile rounds without head-of-line blocking', async () => {
    const okLint = () => ({
      ok: true,
      errors: [],
      warnings: [],
      stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 },
    });
    const driver = new HeuristicCompilerDriver();

    // 1. 41 inbox notes sorted by name: first 40 H1-only empty notes + 41st valid note.
    const inboxWikiRoot = join(tmp, 'wiki-r25-02-inbox');
    const inboxStateDir = join(tmp, 'state-r25-02-inbox');
    const inboxWiki = createGitWiki(inboxWikiRoot);
    const inboxStorage = new PluginStorage(inboxStateDir, 'L0');
    const inboxDir = join(inboxWikiRoot, 'inbox');
    mkdirSync(inboxDir, { recursive: true });
    for (let i = 1; i <= 40; i += 1) {
      const num = String(i).padStart(3, '0');
      writeFileSync(
        join(inboxDir, `${num}-empty.md`),
        `---\ntitle: Empty Note ${num}\nkind: topic\nconfidence: high\n---\n\n# Empty Note ${num}\n`,
        'utf8',
      );
    }
    writeFileSync(
      join(inboxDir, '041-valid.md'),
      '---\ntitle: Payment Gateway Runbook\nkind: entity\nentity: payment-gateway\nconfidence: high\n---\n\n# Payment Gateway Runbook\n\n- Always verify connection pool limits before restarting payment-gateway pods.\n',
      'utf8',
    );

    const inboxRun1 = await runSingleWriterCompile({
      wiki: inboxWiki,
      storage: inboxStorage,
      driver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: okLint,
      newTraces: [],
      businessRepoSummaries: [],
    });
    expect(inboxRun1.status).toBe('completed');
    expect(inboxRun1.inboxConsumed).toBe(40);
    expect(listInboxNotes(inboxWikiRoot)).toEqual(['041-valid.md']);

    const inboxRun2 = await runSingleWriterCompile({
      wiki: inboxWiki,
      storage: inboxStorage,
      driver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: okLint,
      newTraces: [],
      businessRepoSummaries: [],
    });
    expect(inboxRun2.status).toBe('completed');
    expect(inboxRun2.inboxConsumed).toBe(1);
    expect(inboxRun2.wikiPagesCreated + inboxRun2.wikiPagesUpdated).toBeGreaterThanOrEqual(1);
    expect(listInboxNotes(inboxWikiRoot)).toEqual([]);
    const pgPage = join(inboxWikiRoot, 'entities', 'payment-gateway.md');
    expect(existsSync(pgPage)).toBe(true);
    expect(readFileSync(pgPage, 'utf8')).toContain('connection pool limits');

    // 2. 31 traces: first 30 empty-signal traces + 31st valid trace with content.
    const traceWikiRoot = join(tmp, 'wiki-r25-02-trace');
    const traceStateDir = join(tmp, 'state-r25-02-trace');
    const traceWiki = createGitWiki(traceWikiRoot);
    const traceStorage = new PluginStorage(traceStateDir, 'L0');
    const traces31: ExportedTraceRecord[] = [];
    const nextCursor31: Record<string, { mtimeMs: number; updatedAt: string; size: number; traceId: string }> = {};
    const keysById31: Record<string, string> = {};
    for (let i = 1; i <= 30; i += 1) {
      const id = `trace-r25-empty-${String(i).padStart(3, '0')}`;
      const key = `hub:${id}`;
      traces31.push({
        schemaVersion: 1,
        traceId: id,
        sessionId: `sess-${id}`,
        mode: 'oncall',
        scope: 'chat',
        status: 'closed',
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:05:00.000Z',
        turnCount: 1,
        loadedSkills: [],
        summary: {},
        origin: {},
        events: [],
        metrics: { toolCallCount: 0, errorCount: 0 },
      });
      keysById31[id] = key;
      nextCursor31[key] = { mtimeMs: 1000 + i, updatedAt: '2026-12-19T00:05:00.000Z', size: 120, traceId: id };
    }
    const validTraceId = 'trace-r25-valid-031';
    const validTraceKey = `hub:${validTraceId}`;
    const validTrace = makeTrace({
      traceId: validTraceId,
      mode: 'oncall',
      summary: {
        signal: 'checkout-service elevated 502 latency',
        finding: 'Restart stale checkout-service worker pool after Redis failover.',
      },
    });
    traces31.push(validTrace);
    keysById31[validTraceId] = validTraceKey;
    nextCursor31[validTraceKey] = { mtimeMs: 2031, updatedAt: '2026-12-19T01:10:00.000Z', size: 420, traceId: validTraceId };

    const traceRun1 = await runSingleWriterCompile({
      wiki: traceWiki,
      storage: traceStorage,
      driver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: okLint,
      newTraces: traces31,
      traceKeysById: keysById31,
      nextTraceCursor: nextCursor31,
      businessRepoSummaries: [],
    });
    expect(traceRun1.status).toBe('noop');
    const cursorAfterRun1 = traceStorage.loadTraceCursor(traceWiki.id);
    expect(Object.keys(cursorAfterRun1).length).toBe(30);
    expect(cursorAfterRun1[validTraceKey]).toBeUndefined();
    for (let i = 1; i <= 30; i += 1) {
      expect(cursorAfterRun1[`hub:trace-r25-empty-${String(i).padStart(3, '0')}`]).toBeDefined();
    }

    const remainingTraces = traces31.filter((t) => !cursorAfterRun1[keysById31[t.traceId]!]);
    expect(remainingTraces.map((t) => t.traceId)).toEqual([validTraceId]);
    const traceRun2 = await runSingleWriterCompile({
      wiki: traceWiki,
      storage: traceStorage,
      driver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: okLint,
      newTraces: remainingTraces,
      traceKeysById: keysById31,
      nextTraceCursor: nextCursor31,
      businessRepoSummaries: [],
    });
    expect(traceRun2.status).toBe('completed');
    expect(traceRun2.wikiPagesCreated + traceRun2.wikiPagesUpdated).toBeGreaterThanOrEqual(1);
    const cursorAfterRun2 = traceStorage.loadTraceCursor(traceWiki.id);
    expect(Object.keys(cursorAfterRun2).length).toBe(31);
    expect(cursorAfterRun2[validTraceKey]).toBeDefined();
    const checkoutPage = join(traceWikiRoot, 'entities', 'checkout-service.md');
    expect(existsSync(checkoutPage)).toBe(true);
    expect(readFileSync(checkoutPage, 'utf8')).toContain('Redis failover');

    // 3. 41 distinct valid entity inbox notes triggering MAX_WIKI_UPDATES=25 overflow:
    // round 1 narrows via truncatedOrFiltered to only the 25 notes that entered pages; round 2 consumes remaining 16.
    const capWikiRoot = join(tmp, 'wiki-r25-02-cap');
    const capStateDir = join(tmp, 'state-r25-02-cap');
    const capWiki = createGitWiki(capWikiRoot);
    const capStorage = new PluginStorage(capStateDir, 'L0');
    const capInboxDir = join(capWikiRoot, 'inbox');
    mkdirSync(capInboxDir, { recursive: true });
    for (let i = 1; i <= 41; i += 1) {
      const num = String(i).padStart(3, '0');
      writeFileSync(
        join(capInboxDir, `${num}-entity.md`),
        `---\ntitle: Service Alpha ${num}\nkind: entity\nentity: svc-alpha-${num}\nconfidence: high\n---\n\n# Service Alpha ${num}\n\n- Service svc-alpha-${num} requires health check timeout 5s.\n`,
        'utf8',
      );
    }

    const capRun1 = await runSingleWriterCompile({
      wiki: capWiki,
      storage: capStorage,
      driver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: okLint,
      newTraces: [],
      businessRepoSummaries: [],
    });
    expect(capRun1.status).toBe('completed');
    expect(capRun1.wikiPagesCreated).toBe(25);
    expect(capRun1.inboxConsumed).toBe(25);
    const remainingInboxAfterCap1 = [...listInboxNotes(capWikiRoot)].sort();
    expect(remainingInboxAfterCap1).toEqual(
      Array.from({ length: 16 }, (_, i) => `${String(26 + i).padStart(3, '0')}-entity.md`),
    );

    const capRun2 = await runSingleWriterCompile({
      wiki: capWiki,
      storage: capStorage,
      driver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: okLint,
      newTraces: [],
      businessRepoSummaries: [],
    });
    expect(capRun2.status).toBe('completed');
    expect(capRun2.wikiPagesCreated).toBe(16);
    expect(capRun2.inboxConsumed).toBe(16);
    expect(listInboxNotes(capWikiRoot)).toEqual([]);
    expect(existsSync(join(capWikiRoot, 'entities', 'svc-alpha-001.md'))).toBe(true);
    expect(existsSync(join(capWikiRoot, 'entities', 'svc-alpha-026.md'))).toBe(true);
    expect(existsSync(join(capWikiRoot, 'entities', 'svc-alpha-041.md'))).toBe(true);
  });
});
