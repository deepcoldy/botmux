import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initCompiledWiki, lintCompiledWiki } from '../../../src/core/wiki/index.js';
import { scanBusinessReposReadOnly } from '../src/business-repos.js';
import { CompileBusyError, renderBijectiveIndex, runSingleWriterCompile } from '../src/compiler.js';
import { HeuristicCompilerDriver, HttpLlmCompilerDriver, MockCompilerDriver } from '../src/compiler-drivers.js';
import { loadConfig } from '../src/config.js';
import { PluginStorage } from '../src/storage.js';
import { scanIncrementalTraces } from '../src/traces.js';
import type { ExportedTraceRecord, WikiConfig } from '../src/types.js';
import {
  getWikiHistory,
  normalizeLintReport,
  RevertLintFailedError,
  revertWikiCommit,
  runBotmuxWikiLint,
  writeWikiInboxNoteSafe,
} from '../src/wiki-ops.js';

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function git(cwd: string, args: string[]) {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', shell: false });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function createGitWiki(root: string): WikiConfig {
  initCompiledWiki(root, { template: 'team', now: new Date('2026-12-18T00:00:00.000Z') });
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.name', 'test']);
  git(root, ['config', 'user.email', 'test@local']);
  git(root, ['add', '-A']);
  git(root, ['commit', '--no-gpg-sign', '-m', 'init wiki']);
  return {
    id: 'team',
    label: 'Team',
    root,
    template: 'team',
    strictPrivacy: true,
    indexMaxLines: 200,
  };
}

describe('single-writer compiler, wiki ops, lint rollback, and git revert', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cog-comp-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('writes bounded <=50 line inbox notes, runs real botmux wiki lint CLI, compiles with heuristic driver, and commits', async () => {
    const wikiRoot = join(tmp, 'wiki');
    const stateDir = join(tmp, 'state');
    const wiki = createGitWiki(wikiRoot);
    const storage = new PluginStorage(stateDir, 'L0');

    // Write a huge inbox note with a secret and raw IM ID; it must be truncated to <=50 lines and scrubbed.
    const longBody = Array.from({ length: 80 }, (_, i) => `Line ${i + 1}: ou_1234567890abcdef sk-proj-1234567890abcdef1234`).join('\n');
    const written = writeWikiInboxNoteSafe(wiki, {
      source: 'oncall',
      entity: 'order-service',
      title: 'Order DB timeout note',
      body: longBody,
      kind: 'entity',
      confidence: 'low',
    }, storage.redactionSalt);
    expect(written.lineCount).toBeLessThanOrEqual(50);

    // Real CLI lint invocation via `bun src/cli.ts wiki lint`.
    const cliLint = runBotmuxWikiLint(wiki, process.execPath, [join(repoRoot, 'src', 'cli.ts')]);
    expect(cliLint.ok).toBe(true);

    const traces: ExportedTraceRecord[] = [
      {
        traceId: 'tr-100',
        sessionId: 'tr-100',
        mode: 'oncall',
        scope: 'thread',
        status: 'closed',
        chatRef: 'c_111111111111',
        createdAt: '2026-12-19T01:00:00.000Z',
        updatedAt: '2026-12-19T01:10:00.000Z',
        turnCount: 7,
        loadedSkills: [],
        meta: {},
        origin: { text: 'order-service 504 gateway timeout' },
        summary: {
          signal: 'order-service 504 spike',
          finding: 'Primary DB pool saturated; add retry backoff and inspect slow query.',
        },
        events: [
          { type: 'tool_call', error: 'timeout after 5000ms' },
          { type: 'tool_call', error: 'timeout after 5000ms' },
        ],
        metrics: { toolCallCount: 4, errorCount: 2 },
      },
    ];

    const realLintRunner = (w: WikiConfig) => normalizeLintReport(lintCompiledWiki(w.root, { strictPrivacy: w.strictPrivacy }));
    const run = await runSingleWriterCompile({
      wiki,
      storage,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLintRunner,
      newTraces: traces,
      businessRepoSummaries: [],
      now: new Date('2026-12-19T02:00:00.000Z'),
    });

    expect(run.status).toBe('completed');
    expect(run.lintOk).toBe(true);
    expect(run.inboxConsumed).toBe(1);
    expect(run.wikiPagesCreated).toBeGreaterThanOrEqual(1);
    expect(run.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(run.openLoopsCreated).toBeGreaterThanOrEqual(1);
    expect(run.skillProposalsCreated).toBeGreaterThanOrEqual(1);

    // Inbox note moved to consumed-inbox archive.
    expect(existsSync(join(wikiRoot, 'inbox', written.filename))).toBe(false);
    const archivedRuns = readdirSync(join(stateDir, 'consumed-inbox', 'team'));
    expect(archivedRuns).toContain(run.runId);
    expect(existsSync(join(stateDir, 'consumed-inbox', 'team', run.runId, written.filename))).toBe(true);

    // Real lint passes on the compiled repo, and index.md contains exact bijection.
    expect(lintCompiledWiki(wikiRoot, { strictPrivacy: true }).ok).toBe(true);
    expect(git(wikiRoot, ['status', '--porcelain'])).toBe('');

    // Proposal patch file is NOT written during compile (only on approval).
    const proposals = storage.loadProposals();
    expect(proposals.length).toBeGreaterThanOrEqual(1);
    expect(proposals[0]!.patchPath).toBeUndefined();
    expect(existsSync(join(stateDir, 'patches', `${proposals[0]!.proposalId}.patch`))).toBe(false);

    // Safe git revert succeeds and keeps lint green.
    const reverted = revertWikiCommit(wiki, run.commitSha!, realLintRunner);
    expect(reverted.lint.ok).toBe(true);
    expect(reverted.newSha).not.toBe(run.commitSha);
    expect(getWikiHistory(wiki, 10).length).toBe(3);
  });

  it('atomically rolls back working tree and inbox when lint fails', async () => {
    const wikiRoot = join(tmp, 'wiki-rb');
    const stateDir = join(tmp, 'state-rb');
    const wiki = createGitWiki(wikiRoot);
    const storage = new PluginStorage(stateDir, 'L0');

    const note = writeWikiInboxNoteSafe(wiki, {
      source: 'user',
      entity: 'billing-api',
      title: 'Keep me on rollback',
      body: 'This note must survive a failed compile.',
      kind: 'entity',
    }, storage.redactionSalt);

    const indexBefore = readFileSync(join(wikiRoot, 'index.md'), 'utf8');
    const headBefore = git(wikiRoot, ['rev-parse', 'HEAD']);

    // Emit a broken relative markdown link so Gate 3 fails.
    const badDriver = new MockCompilerDriver(() => ({
      wikiUpdates: [
        {
          path: 'entities/billing-api.md',
          title: 'Billing API',
          type: 'entity',
          summary: 'Contains broken link.',
          body: 'See [missing page](../topics/does-not-exist.md) for details.',
          sources: ['test'],
          mode: 'create',
        },
      ],
      skillProposals: [
        {
          kind: 'skill',
          targetPath: 'skills/should-not-persist/SKILL.md',
          title: 'Should not persist',
          rationale: 'Rollback test',
          evidenceIds: [],
          beforeContent: '',
          afterContent: '# nope',
        },
      ],
      openLoops: [
        { kind: 'question', title: 'Should not persist', entities: [], evidenceRefs: [] },
      ],
      summary: 'Bad compile',
    }));

    const realLintRunner = (w: WikiConfig) => normalizeLintReport(lintCompiledWiki(w.root, { strictPrivacy: w.strictPrivacy }));
    const run = await runSingleWriterCompile({
      wiki,
      storage,
      driver: badDriver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLintRunner,
      newTraces: [],
      businessRepoSummaries: [],
    });

    expect(run.status).toBe('rolled_back');
    expect(run.lintOk).toBe(false);
    expect(run.error).toContain('Gate 3');

    // Working tree restored: bad page deleted, index.md intact, inbox note intact, HEAD unchanged.
    expect(existsSync(join(wikiRoot, 'entities', 'billing-api.md'))).toBe(false);
    expect(readFileSync(join(wikiRoot, 'index.md'), 'utf8')).toBe(indexBefore);
    expect(existsSync(join(wikiRoot, 'inbox', note.filename))).toBe(true);
    expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(existsSync(join(stateDir, 'consumed-inbox', 'team', run.runId))).toBe(false);
    expect(storage.loadProposals().length).toBe(0);
    expect(storage.loadOpenLoops().length).toBe(0);
  });

  it('restores working tree without committing on dryRun', async () => {
    const wikiRoot = join(tmp, 'wiki-dry');
    const stateDir = join(tmp, 'state-dry');
    const wiki = createGitWiki(wikiRoot);
    const storage = new PluginStorage(stateDir, 'L0');
    writeWikiInboxNoteSafe(wiki, {
      source: 'user',
      entity: 'auth-api',
      title: 'Dry run note',
      body: 'Valid content.',
      kind: 'entity',
    }, storage.redactionSalt);
    const headBefore = git(wikiRoot, ['rev-parse', 'HEAD']);

    const run = await runSingleWriterCompile({
      wiki,
      storage,
      driver: new MockCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: (w) => normalizeLintReport(lintCompiledWiki(w.root)),
      newTraces: [],
      businessRepoSummaries: [],
      dryRun: true,
    });
    expect(run.dryRun).toBe(true);
    expect(run.lintOk).toBe(true);
    expect(existsSync(join(wikiRoot, 'topics', 'mock-compiled.md'))).toBe(false);
    expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(headBefore);
  });

  it('prevents concurrent compiles on the same wiki via single-writer lock', async () => {
    const wikiRoot = join(tmp, 'wiki-lock');
    const stateDir = join(tmp, 'state-lock');
    const wiki = createGitWiki(wikiRoot);
    const storage = new PluginStorage(stateDir, 'L0');

    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });
    const slowDriver = new MockCompilerDriver(async () => {
      await gate;
      return { wikiUpdates: [], skillProposals: [], openLoops: [], summary: 'slow' };
    });

    const p1 = runSingleWriterCompile({
      wiki,
      storage,
      driver: slowDriver,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: (w) => normalizeLintReport(lintCompiledWiki(w.root)),
      newTraces: [],
      businessRepoSummaries: [],
    });

    await expect(
      runSingleWriterCompile({
        wiki,
        storage,
        driver: new MockCompilerDriver(),
        botmuxBin: 'botmux',
        botmuxArgs: [],
        lintRunner: (w) => normalizeLintReport(lintCompiledWiki(w.root)),
        newTraces: [],
        businessRepoSummaries: [],
      }),
    ).rejects.toBeInstanceOf(CompileBusyError);

    releaseFirst();
    await p1;
  });

  it('resets HEAD when git revert fails lint', () => {
    const wikiRoot = join(tmp, 'wiki-rev-fail');
    const wiki = createGitWiki(wikiRoot);
    mkdirSync(join(wikiRoot, 'topics'), { recursive: true });
    writeFileSync(
      join(wikiRoot, 'topics', 'base.md'),
      '---\ntitle: "Base"\ntype: topic\nupdated: 2026-12-19\nsummary: "Base page"\n---\n\n# Base\n',
    );
    const idx = readFileSync(join(wikiRoot, 'index.md'), 'utf8');
    writeFileSync(join(wikiRoot, 'index.md'), `${idx}\n- [Base](topics/base.md) — Base page\n`);
    git(wikiRoot, ['add', '-A']);
    git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'add base']);
    const headBefore = git(wikiRoot, ['rev-parse', 'HEAD']);

    expect(() =>
      revertWikiCommit(wiki, headBefore, () => ({
        ok: false,
        errors: [{ gate: 'Gate 3', message: 'simulated broken link after revert' }],
        warnings: [],
        stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 },
      })),
    ).toThrow(RevertLintFailedError);

    expect(git(wikiRoot, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(existsSync(join(wikiRoot, 'topics', 'base.md'))).toBe(true);
  });

  it('keeps rendered bijective index within 200 lines and 16 KiB for 150 pages', () => {
    const pages = Array.from({ length: 150 }, (_, i) => ({
      path: `entities/svc-${String(i).padStart(3, '0')}.md`,
      type: 'entity' as const,
      title: `Service ${i}`,
      summary: 'A relatively verbose summary describing operational details and architecture notes for this entity.'.repeat(2),
    }));
    const indexMd = renderBijectiveIndex('team', pages, 200, 16 * 1024);
    const lines = indexMd.trimEnd().split('\n').length;
    expect(lines).toBeLessThanOrEqual(200);
    expect(Buffer.byteLength(indexMd, 'utf8')).toBeLessThanOrEqual(16 * 1024);
    for (const p of pages) {
      expect(indexMd).toContain(`(${p.path})`);
    }
  });

  it('invokes http-llm driver over loopback without leaking API key in errors', async () => {
    const { createServer } = await import('node:http');
    let seenAuth = '';
    let mode: 'ok' | 'fail' = 'ok';
    const srv = createServer((req, res) => {
      seenAuth = String(req.headers.authorization ?? '');
      req.resume();
      req.on('end', () => {
        if (mode === 'fail') {
          res.writeHead(500);
          res.end('boom');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                wikiUpdates: [{
                  path: 'topics/llm-out.md',
                  title: 'LLM Out',
                  type: 'topic',
                  summary: 'Generated',
                  body: '## Result\n\n- ok',
                  sources: ['llm'],
                  mode: 'create',
                }],
                skillProposals: [],
                openLoops: [],
                summary: 'ok',
              }),
            },
          }],
        }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const addr = srv.address() as { port: number };
    const envName = 'TEST_COG_LLM_KEY_123';
    const secretVal = 'secret-llm-key-do-not-leak';
    process.env[envName] = secretVal;
    try {
      const driver = new HttpLlmCompilerDriver({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        model: 'test-model',
        apiKeyEnv: envName,
      });
      const out = await driver.compile({
        wiki: { id: 't', label: 'T', root: tmp, template: 'team', strictPrivacy: true },
        inboxNotes: [{ filename: 'a.md', content: 'hello' }],
        newTraces: [],
        existingIndex: '',
        relevantPages: [],
        businessRepoSummaries: [],
        salt: 's',
      });
      expect(seenAuth).toBe(`Bearer ${secretVal}`);
      expect(out.wikiUpdates.length).toBe(1);
      // Omitting consumedInboxPaths / processedTraceKeys must NOT acknowledge the batch (R2-P0-03).
      expect(out.consumedInboxPaths).toEqual([]);
      expect(out.processedTraceKeys).toEqual([]);

      mode = 'fail';
      try {
        await driver.compile({
          wiki: { id: 't', label: 'T', root: tmp, template: 'team', strictPrivacy: true },
          inboxNotes: [{ filename: 'a.md', content: 'hello' }],
          newTraces: [],
          existingIndex: '',
          relevantPages: [],
          businessRepoSummaries: [],
          salt: 's',
        });
        expect.unreachable();
      } catch (err) {
        expect(String(err)).not.toContain(secretVal);
      }
    } finally {
      delete process.env[envName];
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('computes real beforeBytes, negative deltaPct, and real unified diff for bloated skill slimming proposals, and deduplicates summary counts', async () => {
    const wikiRoot = join(tmp, 'wiki-bloat');
    const stateDir = join(tmp, 'state-bloat');
    const bizRepo = join(tmp, 'biz-bloat');
    const wiki: WikiConfig = { ...createGitWiki(wikiRoot), allowedBusinessRepos: ['biz'] };
    const storage = new PluginStorage(stateDir, 'L0');

    const skillDir = join(bizRepo, 'skills', 'legacy-release-checklist');
    mkdirSync(skillDir, { recursive: true });
    const bloatedLines = [
      '---',
      'name: legacy-release-checklist',
      '---',
      '# Legacy Release Checklist',
      ...Array.from({ length: 60 }, (_, idx) => `- Legacy step ${idx + 1}: ${'verbose architecture history '.repeat(9)}`),
    ];
    const bloatedContent = `${bloatedLines.join('\n')}\n`;
    const skillPath = join(skillDir, 'SKILL.md');
    writeFileSync(skillPath, bloatedContent, 'utf8');
    const expectedBeforeBytes = Buffer.byteLength(bloatedContent, 'utf8');
    expect(expectedBeforeBytes).toBeGreaterThan(10_000);

    const { snapshots, skillContents } = scanBusinessReposReadOnly(
      [{ name: 'biz', root: bizRepo, skillGlobs: ['**/SKILL.md'], knowledgeGlobs: ['docs/**/*.md'] }],
      [],
    );
    const realLintRunner = (w: WikiConfig) => normalizeLintReport(lintCompiledWiki(w.root, { strictPrivacy: w.strictPrivacy }));

    // When there are 0 inbox notes and 0 new traces, heuristic driver must return noop immediately.
    const noopRun = await runSingleWriterCompile({
      wiki,
      storage,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLintRunner,
      newTraces: [],
      businessRepoSummaries: snapshots,
      businessSkillContents: skillContents,
    });
    expect(noopRun.status).toBe('noop');
    expect(noopRun.skillProposalsCreated).toBe(0);
    expect(storage.loadProposals().length).toBe(0);

    // Add an inbox note so compile runs and produces the slimming proposal with real beforeBytes/diff.
    writeWikiInboxNoteSafe(wiki, {
      source: 'oncall',
      entity: 'release-service',
      title: 'Release check note',
      body: 'Keep checklist lean.',
      kind: 'entity',
    }, storage.redactionSalt);

    const run1 = await runSingleWriterCompile({
      wiki,
      storage,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLintRunner,
      newTraces: [],
      businessRepoSummaries: snapshots,
      businessSkillContents: skillContents,
    });
    expect(run1.status).toBe('completed');
    expect(run1.skillProposalsCreated).toBe(1);
    expect(run1.summary).toContain('1 proposal(s)');

    const proposals = storage.loadProposals();
    expect(proposals.length).toBe(1);
    const prop = proposals[0]!;
    expect(prop.beforeBytes).toBe(expectedBeforeBytes);
    expect(prop.afterBytes).toBeLessThan(expectedBeforeBytes);
    expect(prop.deltaBytes).toBe(prop.afterBytes - expectedBeforeBytes);
    expect(prop.deltaBytes).toBeLessThan(0);
    expect(prop.deltaPct).toBeLessThan(-50);
    expect(prop.bloatRisk).toBe('low');
    expect(prop.diff).toContain('--- a/skills/legacy-release-checklist/SKILL.md');
    expect(prop.diff).not.toContain('-# Legacy Release Checklist');
    expect(readFileSync(skillPath, 'utf8')).toBe(bloatedContent);

    // Second compile with another inbox note deduplicates the existing pending proposal,
    // and summary text must report 0 proposal(s) rather than 1.
    writeWikiInboxNoteSafe(wiki, {
      source: 'oncall',
      entity: 'release-service',
      title: 'Second note',
      body: 'Follow-up note.',
      kind: 'entity',
    }, storage.redactionSalt);
    const run2 = await runSingleWriterCompile({
      wiki,
      storage,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLintRunner,
      newTraces: [],
      businessRepoSummaries: snapshots,
      businessSkillContents: skillContents,
    });
    expect(run2.skillProposalsCreated).toBe(0);
    expect(run2.summary).toContain('0 proposal(s)');
  });

  it('isolates traces per wiki using traceModes and independent per-wiki cursors (with legacy cursor compat)', () => {
    const traceDir = join(tmp, 'mode-traces');
    const hubDir = join(tmp, 'mode-hub');
    const stateDir = join(tmp, 'mode-state');
    const storage = new PluginStorage(stateDir, 'L0');

    const writeTrace = (sessionId: string, mode: 'oncall' | 'general') => {
      const dir = join(traceDir, '2026-12-19', sessionId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'meta.json'), JSON.stringify({
        schemaVersion: 1,
        sessionId,
        mode,
        status: 'closed',
        createdAt: '2026-12-19T01:00:00.000Z',
        updatedAt: '2026-12-19T01:05:00.000Z',
        turnCount: 2,
      }));
    };
    writeTrace('tr-oncall-1', 'oncall');
    writeTrace('tr-general-1', 'general');

    // Oncall wiki scans only oncall traces and saves its own cursor.
    const oncallScan = scanIncrementalTraces({
      traceDirs: [traceDir],
      traceHubDir: hubDir,
      cursor: storage.loadTraceCursor('oncall'),
      salt: storage.redactionSalt,
      allowedModes: ['oncall'],
    });
    expect(oncallScan.newTraces.map((t) => t.traceId)).toEqual(['tr-oncall-1']);
    storage.saveTraceCursor(oncallScan.nextCursor, 'oncall');

    // Personal wiki still sees general traces independently despite oncall wiki having scanned!
    const personalScan = scanIncrementalTraces({
      traceDirs: [traceDir],
      traceHubDir: hubDir,
      cursor: storage.loadTraceCursor('personal'),
      salt: storage.redactionSalt,
      allowedModes: ['general'],
    });
    expect(personalScan.newTraces.map((t) => t.traceId)).toEqual(['tr-general-1']);
    storage.saveTraceCursor(personalScan.nextCursor, 'personal');

    // Re-scanning either wiki yields 0 new traces.
    expect(
      scanIncrementalTraces({
        traceDirs: [traceDir],
        traceHubDir: hubDir,
        cursor: storage.loadTraceCursor('oncall'),
        salt: storage.redactionSalt,
        allowedModes: ['oncall'],
      }).newTraces.length,
    ).toBe(0);
    expect(
      scanIncrementalTraces({
        traceDirs: [traceDir],
        traceHubDir: hubDir,
        cursor: storage.loadTraceCursor('personal'),
        salt: storage.redactionSalt,
        allowedModes: ['general'],
      }).newTraces.length,
    ).toBe(0);

    // Config parsing validates traceModes.
    const cfgPath = join(tmp, 'cfg.json');
    writeFileSync(cfgPath, JSON.stringify({
      wikis: [
        { id: 'oncall', root: join(tmp, 'w1'), template: 'team', traceModes: ['oncall'] },
        { id: 'personal', root: join(tmp, 'w2'), template: 'personal', traceModes: ['general'] },
      ],
    }));
    const parsed = loadConfig({ configPath: cfgPath, env: {} });
    expect(parsed.wikis[0]?.traceModes).toEqual(['oncall']);
    expect(parsed.wikis[1]?.traceModes).toEqual(['general']);

    const badCfgPath = join(tmp, 'bad-cfg.json');
    writeFileSync(badCfgPath, JSON.stringify({
      wikis: [{ id: 'bad', root: join(tmp, 'w3'), traceModes: ['invalid_mode'] }],
    }));
    expect(() => loadConfig({ configPath: badCfgPath, env: {} })).toThrow(/traceMode/i);
  });

  it('compiles distinct pages for mixed non-ASCII titles sharing an ASCII suffix without colliding or merging', async () => {
    const wikiRoot = join(tmp, 'wiki-mixed-slug');
    const stateDir = join(tmp, 'state-mixed-slug');
    const wiki = createGitWiki(wikiRoot);
    const storage = new PluginStorage(stateDir, 'L0');
    const realLintRunner = (w: WikiConfig) => normalizeLintReport(lintCompiledWiki(w.root, { strictPrivacy: w.strictPrivacy }));
    const existingEntities = new Set(
      existsSync(join(wikiRoot, 'entities'))
        ? readdirSync(join(wikiRoot, 'entities')).filter((f) => f.endsWith('.md'))
        : [],
    );
    const existingTopics = new Set(
      existsSync(join(wikiRoot, 'topics'))
        ? readdirSync(join(wikiRoot, 'topics')).filter((f) => f.endsWith('.md'))
        : [],
    );

    writeWikiInboxNoteSafe(wiki, {
      source: 'user',
      entity: '支付系统 API',
      title: '支付系统 API',
      body: '支付回调接口要求幂等键必填。',
      kind: 'entity',
    }, storage.redactionSalt);
    writeWikiInboxNoteSafe(wiki, {
      source: 'user',
      entity: '订单系统 API',
      title: '订单系统 API',
      body: '订单状态机仅允许从待支付切到已支付。',
      kind: 'entity',
    }, storage.redactionSalt);

    const run1 = await runSingleWriterCompile({
      wiki,
      storage,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLintRunner,
      newTraces: [],
      businessRepoSummaries: [],
      now: new Date('2026-12-19T03:00:00.000Z'),
    });

    expect(run1.status).toBe('completed');
    expect(run1.lintOk).toBe(true);
    expect(run1.wikiPagesCreated).toBe(2);
    expect(run1.wikiPagesUpdated).toBe(0);

    const createdEntityFiles = readdirSync(join(wikiRoot, 'entities'))
      .filter((f) => f.endsWith('.md') && !existingEntities.has(f))
      .sort();
    expect(createdEntityFiles.length).toBe(2);
    expect(createdEntityFiles).not.toContain('api.md');
    for (const file of createdEntityFiles) {
      expect(file).toMatch(/^api-[0-9a-f]{8}\.md$/);
    }

    const pageEntries = createdEntityFiles.map((file) => ({
      file,
      content: readFileSync(join(wikiRoot, 'entities', file), 'utf8'),
    }));
    const payEntry = pageEntries.find((e) => e.content.includes('支付系统 API'));
    const orderEntry = pageEntries.find((e) => e.content.includes('订单系统 API'));
    expect(payEntry).toBeDefined();
    expect(orderEntry).toBeDefined();
    expect(payEntry!.content).toContain('支付回调接口要求幂等键必填');
    expect(payEntry!.content).not.toContain('订单状态机');
    expect(orderEntry!.content).toContain('订单状态机仅允许从待支付切到已支付');
    expect(orderEntry!.content).not.toContain('支付回调接口');

    // Re-compiling a follow-up note with extra whitespace/lowercase merges idempotently into the same page.
    writeWikiInboxNoteSafe(wiki, {
      source: 'user',
      entity: '支付系统   api',
      title: '支付系统   api',
      body: '补充：超时阈值默认 5 秒。',
      kind: 'entity',
    }, storage.redactionSalt);
    const run2 = await runSingleWriterCompile({
      wiki,
      storage,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLintRunner,
      newTraces: [],
      businessRepoSummaries: [],
      now: new Date('2026-12-19T04:00:00.000Z'),
    });
    expect(run2.status).toBe('completed');
    expect(run2.lintOk).toBe(true);
    expect(run2.wikiPagesCreated).toBe(0);
    expect(run2.wikiPagesUpdated).toBe(1);
    const entityFilesAfterMerge = readdirSync(join(wikiRoot, 'entities'))
      .filter((f) => f.endsWith('.md') && !existingEntities.has(f))
      .sort();
    expect(entityFilesAfterMerge).toEqual(createdEntityFiles);
    const mergedPayPage = readFileSync(join(wikiRoot, 'entities', payEntry!.file), 'utf8');
    expect(mergedPayPage).toContain('支付回调接口要求幂等键必填');
    expect(mergedPayPage).toContain('补充：超时阈值默认 5 秒');
    expect(readFileSync(join(wikiRoot, 'entities', orderEntry!.file), 'utf8')).not.toContain('超时阈值默认 5 秒');

    // Driver output omitting `path` also derives non-colliding topic paths for mixed titles.
    const driverWithoutPaths = new MockCompilerDriver(() => ({
      wikiUpdates: [
        {
          path: '',
          title: '支付系统 API',
          type: 'topic',
          summary: '支付接口规范',
          body: '## 规范\n\n- 支付接口使用签名校验',
          sources: ['test:pay'],
          mode: 'create',
        },
        {
          path: '',
          title: '订单系统 API',
          type: 'topic',
          summary: '订单接口规范',
          body: '## 规范\n\n- 订单接口使用分页游标',
          sources: ['test:order'],
          mode: 'create',
        },
      ],
      skillProposals: [],
      openLoops: [],
      summary: 'mixed topic updates',
    }));

    const run3 = await runSingleWriterCompile({
      wiki,
      storage,
      driver: driverWithoutPaths,
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLintRunner,
      newTraces: [],
      businessRepoSummaries: [],
      now: new Date('2026-12-19T05:00:00.000Z'),
    });
    expect(run3.status).toBe('completed');
    expect(run3.lintOk).toBe(true);
    expect(run3.wikiPagesCreated).toBe(2);
    const createdTopicFiles = readdirSync(join(wikiRoot, 'topics'))
      .filter((f) => f.endsWith('.md') && !existingTopics.has(f))
      .sort();
    expect(createdTopicFiles.length).toBe(2);
    expect(createdTopicFiles).not.toContain('api.md');
    for (const file of createdTopicFiles) {
      expect(file).toMatch(/^api-[0-9a-f]{8}\.md$/);
    }
  });

  it('reuses legacy ASCII-only mixed-title page when title and type match, and isolates distinct titles', async () => {
    const realLintRunner = (w: WikiConfig) => normalizeLintReport(lintCompiledWiki(w.root, { strictPrivacy: w.strictPrivacy }));

    // Case 1: Legacy entities/api.md with matching title "支付系统 API" is reused for both normal and corrected updates.
    const wikiReuseRoot = join(tmp, 'wiki-legacy-reuse');
    const stateReuseDir = join(tmp, 'state-legacy-reuse');
    const wikiReuse = createGitWiki(wikiReuseRoot);
    const storageReuse = new PluginStorage(stateReuseDir, 'L0');
    const initialTopicsReuse = new Set(
      existsSync(join(wikiReuseRoot, 'topics'))
        ? readdirSync(join(wikiReuseRoot, 'topics')).filter((f) => f.endsWith('.md'))
        : [],
    );

    mkdirSync(join(wikiReuseRoot, 'entities'), { recursive: true });
    writeFileSync(
      join(wikiReuseRoot, 'entities', 'api.md'),
      [
        '---',
        'title: "支付系统 API"',
        'type: entity',
        'updated: 2026-12-18',
        'summary: "旧版支付系统 API 页面"',
        '---',
        '',
        '# 支付系统 API',
        '',
        '- 历史记录：旧版默认超时 3 秒。',
        '',
      ].join('\n'),
      'utf8',
    );
    const reuseIdx = readFileSync(join(wikiReuseRoot, 'index.md'), 'utf8');
    writeFileSync(
      join(wikiReuseRoot, 'index.md'),
      `${reuseIdx}\n- [支付系统 API](entities/api.md) — 旧版支付系统 API 页面\n`,
      'utf8',
    );
    git(wikiReuseRoot, ['add', '-A']);
    git(wikiReuseRoot, ['commit', '--no-gpg-sign', '-m', 'seed legacy payment api page']);

    const baselineEntitiesReuse = new Set(
      readdirSync(join(wikiReuseRoot, 'entities')).filter((f) => f.endsWith('.md')),
    );

    writeWikiInboxNoteSafe(wikiReuse, {
      source: 'user',
      entity: '支付系统 API',
      title: '支付系统 API',
      body: '普通更新：回调接口要求幂等键必填。',
      kind: 'entity',
    }, storageReuse.redactionSalt);
    writeWikiInboxNoteSafe(wikiReuse, {
      source: 'user',
      entity: '支付系统 API',
      title: '修正超时阈值',
      body: '纠正：超时阈值应改为 5 秒。',
      kind: 'corrected',
    }, storageReuse.redactionSalt);

    const reuseRun = await runSingleWriterCompile({
      wiki: wikiReuse,
      storage: storageReuse,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLintRunner,
      newTraces: [],
      businessRepoSummaries: [],
      now: new Date('2026-12-19T06:00:00.000Z'),
    });

    expect(reuseRun.status).toBe('completed');
    expect(reuseRun.lintOk).toBe(true);
    expect(reuseRun.wikiPagesCreated).toBe(0);
    expect(reuseRun.wikiPagesUpdated).toBe(1);

    const entitiesAfterReuse = readdirSync(join(wikiReuseRoot, 'entities')).filter((f) => f.endsWith('.md')).sort();
    expect(entitiesAfterReuse).toEqual([...baselineEntitiesReuse].sort());
    expect(entitiesAfterReuse.filter((f) => /^api-[0-9a-f]{8}\.md$/.test(f))).toEqual([]);

    const topicsAfterReuse = existsSync(join(wikiReuseRoot, 'topics'))
      ? readdirSync(join(wikiReuseRoot, 'topics')).filter((f) => f.endsWith('.md') && !initialTopicsReuse.has(f))
      : [];
    expect(topicsAfterReuse).toEqual([]);

    const reusedPage = readFileSync(join(wikiReuseRoot, 'entities', 'api.md'), 'utf8');
    expect(reusedPage).toContain('历史记录：旧版默认超时 3 秒');
    expect(reusedPage).toContain('普通更新：回调接口要求幂等键必填');
    expect(reusedPage).toContain('纠正：超时阈值应改为 5 秒');

    // Case 2: Legacy entities/api.md with different title "订单系统 API" is NOT polluted by "支付系统 API".
    const wikiIsolateRoot = join(tmp, 'wiki-legacy-isolate');
    const stateIsolateDir = join(tmp, 'state-legacy-isolate');
    const wikiIsolate = createGitWiki(wikiIsolateRoot);
    const storageIsolate = new PluginStorage(stateIsolateDir, 'L0');

    mkdirSync(join(wikiIsolateRoot, 'entities'), { recursive: true });
    writeFileSync(
      join(wikiIsolateRoot, 'entities', 'api.md'),
      [
        '---',
        'title: "订单系统 API"',
        'type: entity',
        'updated: 2026-12-18',
        'summary: "旧版订单系统 API 页面"',
        '---',
        '',
        '# 订单系统 API',
        '',
        '- 订单状态机仅允许从待支付切到已支付。',
        '',
      ].join('\n'),
      'utf8',
    );
    const isolateIdx = readFileSync(join(wikiIsolateRoot, 'index.md'), 'utf8');
    writeFileSync(
      join(wikiIsolateRoot, 'index.md'),
      `${isolateIdx}\n- [订单系统 API](entities/api.md) — 旧版订单系统 API 页面\n`,
      'utf8',
    );
    git(wikiIsolateRoot, ['add', '-A']);
    git(wikiIsolateRoot, ['commit', '--no-gpg-sign', '-m', 'seed legacy order api page']);

    const baselineEntitiesIsolate = new Set(
      readdirSync(join(wikiIsolateRoot, 'entities')).filter((f) => f.endsWith('.md')),
    );

    writeWikiInboxNoteSafe(wikiIsolate, {
      source: 'user',
      entity: '支付系统 API',
      title: '支付系统 API',
      body: '支付回调接口要求幂等键必填。',
      kind: 'entity',
    }, storageIsolate.redactionSalt);

    const isolateRun = await runSingleWriterCompile({
      wiki: wikiIsolate,
      storage: storageIsolate,
      driver: new HeuristicCompilerDriver(),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      lintRunner: realLintRunner,
      newTraces: [],
      businessRepoSummaries: [],
      now: new Date('2026-12-19T06:30:00.000Z'),
    });

    expect(isolateRun.status).toBe('completed');
    expect(isolateRun.lintOk).toBe(true);
    expect(isolateRun.wikiPagesCreated).toBe(1);
    expect(isolateRun.wikiPagesUpdated).toBe(0);

    const newlyCreatedEntities = readdirSync(join(wikiIsolateRoot, 'entities'))
      .filter((f) => f.endsWith('.md') && !baselineEntitiesIsolate.has(f));
    expect(newlyCreatedEntities.length).toBe(1);
    expect(newlyCreatedEntities[0]).toMatch(/^api-[0-9a-f]{8}\.md$/);

    const untouchedLegacyOrderPage = readFileSync(join(wikiIsolateRoot, 'entities', 'api.md'), 'utf8');
    expect(untouchedLegacyOrderPage).toContain('订单状态机仅允许从待支付切到已支付');
    expect(untouchedLegacyOrderPage).not.toContain('支付回调接口要求幂等键必填');

    const newPaymentPage = readFileSync(join(wikiIsolateRoot, 'entities', newlyCreatedEntities[0]!), 'utf8');
    expect(newPaymentPage).toContain('支付系统 API');
    expect(newPaymentPage).toContain('支付回调接口要求幂等键必填');
    expect(newPaymentPage).not.toContain('订单状态机');
  });
});
