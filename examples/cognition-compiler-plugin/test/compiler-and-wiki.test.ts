import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initCompiledWiki, lintCompiledWiki } from '../../../src/core/wiki/index.js';
import { CompileBusyError, renderBijectiveIndex, runSingleWriterCompile } from '../src/compiler.js';
import { HeuristicCompilerDriver, HttpLlmCompilerDriver, MockCompilerDriver } from '../src/compiler-drivers.js';
import { PluginStorage } from '../src/storage.js';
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

    // Proposal patch file written inside stateDir/patches/.
    const proposals = storage.loadProposals();
    expect(proposals.length).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(stateDir, proposals[0]!.patchPath!))).toBe(true);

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
});
