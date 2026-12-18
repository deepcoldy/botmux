import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePluginCardActionResponse } from '../../../src/core/plugins/card-actions/protocol.js';
import { initCompiledWiki, lintCompiledWiki } from '../../../src/core/wiki/index.js';
import { defaultBudgetPolicy } from '../src/config.js';
import { loadEvalBridge } from '../src/eval-bridge.js';
import { createCognitionServer, type CognitionServerHandle } from '../src/server.js';
import type { PluginConfig } from '../src/types.js';
import { normalizeLintReport } from '../src/wiki-ops.js';

function git(cwd: string, args: string[]) {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', shell: false });
  if (res.status !== 0) throw new Error(`git failed: ${res.stderr}`);
}

describe('all 4 upstream endpoints, all 28 Console REST APIs, static hosting, and eval bridge', () => {
  let tmp: string;
  let handle: CognitionServerHandle;
  let baseUrl: string;
  let wikiRoot: string;
  let bizRepo: string;
  const consoleToken = 'console-secret-123';
  const obsToken = 'obs-secret-123';
  const cardToken = 'card-secret-123';
  const telToken = 'tel-secret-123';

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'cog-api-'));
    wikiRoot = join(tmp, 'wiki');
    bizRepo = join(tmp, 'biz');
    const traceDir = join(tmp, 'traces');
    const webDir = join(tmp, 'web-fixture');

    initCompiledWiki(wikiRoot, { template: 'team', now: new Date('2026-12-18T00:00:00.000Z') });
    git(wikiRoot, ['init', '-b', 'main']);
    git(wikiRoot, ['config', 'user.name', 'test']);
    git(wikiRoot, ['config', 'user.email', 'test@local']);
    git(wikiRoot, ['add', '-A']);
    git(wikiRoot, ['commit', '--no-gpg-sign', '-m', 'init']);

    mkdirSync(join(bizRepo, 'skills', 'checkout-debug'), { recursive: true });
    writeFileSync(join(bizRepo, 'skills', 'checkout-debug', 'SKILL.md'), '# Checkout Debug\nCheck payment-gateway.\n');

    const tDir = join(traceDir, '2026-12-19', 'tr-01');
    mkdirSync(tDir, { recursive: true });
    writeFileSync(join(tDir, 'meta.json'), JSON.stringify({
      schemaVersion: 1,
      sessionId: 'tr-01',
      mode: 'oncall',
      larkAppId: 'cli_001122334455',
      chatId: 'oc_001122334455',
      status: 'closed',
      createdAt: '2026-12-19T01:00:00.000Z',
      updatedAt: '2026-12-19T01:05:00.000Z',
      turnCount: 7,
      loadedSkills: [],
      workingDir: '/Users/bob/secret',
    }));
    writeFileSync(join(tDir, 'summary.json'), JSON.stringify({
      schemaVersion: 1,
      kind: 'summary.json',
      value: {
        signal: 'payment-gateway 502 spike',
        finding: 'Upstream TLS handshake timeout; add retry backoff.',
      },
    }));
    writeFileSync(join(tDir, 'events.jsonl'), JSON.stringify({ type: 'tool', error: 'TLS timeout' }) + '\n' + JSON.stringify({ type: 'tool', error: 'TLS timeout' }) + '\n');

    mkdirSync(join(webDir, 'assets'), { recursive: true });
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><html><body>console</body></html>');
    writeFileSync(join(webDir, 'assets', 'app.js'), 'console.log("ok");');
    writeFileSync(join(webDir, '.hidden'), 'nope');

    const cfg: PluginConfig = {
      host: '127.0.0.1',
      port: 0,
      stateDir: join(tmp, 'state'),
      botmuxBin: 'botmux',
      botmuxArgs: [],
      wikis: [{ id: 'team', label: 'Team Wiki', root: wikiRoot, template: 'team', strictPrivacy: true, allowedBusinessRepos: ['biz'] }],
      traceDirs: [traceDir],
      traceHubDir: join(tmp, 'hub'),
      evalDir: join(tmp, 'eval'),
      webDir,
      businessRepos: [{ name: 'biz', root: bizRepo, skillGlobs: ['**/SKILL.md'], knowledgeGlobs: ['docs/**/*.md'] }],
      compiler: { driver: 'heuristic' },
      budget: { ...defaultBudgetPolicy(), timezone: 'UTC', quietHoursStart: 22, quietHoursEnd: 6 },
      tokens: {
        consoleToken,
        observationsToken: obsToken,
        cardActionToken: cardToken,
        telemetryToken: telToken,
      },
    };

    handle = await createCognitionServer({
      config: cfg,
      lintRunner: (w) => normalizeLintReport(lintCompiledWiki(w.root, { strictPrivacy: w.strictPrivacy })),
      now: () => new Date('2026-12-19T12:00:00.000Z'),
      env: {},
    });
    const { port } = await handle.start();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await handle.stop();
    rmSync(tmp, { recursive: true, force: true });
  });

  const postWrite = async (path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Console-Token': consoleToken,
        Origin: baseUrl,
      },
      body: body !== undefined ? JSON.stringify(body) : '{}',
    });

  it('exercises upstream endpoints and all 28 Console REST APIs', async () => {
    // Upstream: GET /health
    const health = await (await fetch(`${baseUrl}/health`)).json() as any;
    expect(health.ok).toBe(true);
    expect(health.pluginId).toBe('cognition-compiler');

    // Favicon returns 204 No Content (zero 404 console errors)
    const favGet = await fetch(`${baseUrl}/favicon.ico`);
    expect(favGet.status).toBe(204);
    expect(favGet.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(favGet.headers.get('cache-control')).toBe('no-store');
    const favHead = await fetch(`${baseUrl}/favicon.ico`, { method: 'HEAD' });
    expect(favHead.status).toBe(204);

    // Upstream: POST /observations (including trace.settled + dedup)
    const obsEnvelope = {
      schemaVersion: 1,
      deliveryId: 'd-1',
      larkAppId: 'cli_001122334455',
      sentAt: '2026-12-19T12:00:00.000Z',
      droppedSinceLastDelivery: 1,
      events: [
        { eventId: 'ev-1', ts: '2026-12-19T12:00:00.000Z', source: 'im.message', channelRef: {}, kind: 'message', state: 'info' },
        { eventId: 'ev-2', ts: '2026-12-19T12:00:00.000Z', source: 'trace.settled', channelRef: { sessionId: 'tr-01' }, kind: 'trace_settled', state: 'failed', textPreview: 'trace failed' },
        { eventId: 'ev-1', ts: '2026-12-19T12:00:00.000Z', source: 'im.message', channelRef: {}, kind: 'message', state: 'info' },
      ],
    };
    const obsRes = await (await fetch(`${baseUrl}/observations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${obsToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(obsEnvelope),
    })).json() as any;
    expect(obsRes).toEqual({ ok: true, ingested: 2, deduplicated: 1 });

    // Upstream: GET /telemetry
    const telHttp = await fetch(`${baseUrl}/telemetry`, { headers: { Authorization: `Bearer ${telToken}` } });
    expect(telHttp.status).toBe(200);
    expect(telHttp.headers.get('cache-control')).toBe('no-store');
    const tel = await telHttp.json() as any;
    expect(tel.schemaVersion).toBe(1);
    expect(tel.trustLevel).toBe('L0');
    expect(tel.observationStream.eventsIngested).toBe(2);
    expect(tel.observationStream.droppedReported).toBe(1);
    expect(tel.openLoops.totalActive).toBe(1);
    expect(JSON.stringify(tel)).not.toContain('cli_001122334455');

    // 28. POST /api/auth/verify
    const authRes = await (await postWrite('/api/auth/verify')).json() as any;
    expect(authRes).toEqual({ ok: true, data: { valid: true } });

    // 1. GET /api/overview
    const overview = await (await fetch(`${baseUrl}/api/overview`)).json() as any;
    expect(overview.ok).toBe(true);
    expect(overview.data.trustLevel).toBe('L0');
    expect(overview.data.authRequiredForWrites).toBe(true);
    expect(overview.data.traces.total).toBe(1);

    // 2. GET /api/wikis
    const wikis = await (await fetch(`${baseUrl}/api/wikis`)).json() as any;
    expect(wikis.data.length).toBe(1);

    // 8. POST /api/wikis/:wikiId/lint
    const lintRes = await (await postWrite('/api/wikis/team/lint')).json() as any;
    expect(lintRes.data.lint.ok).toBe(true);

    // 9. POST /api/wikis/:wikiId/inbox
    const inboxRes = await (await postWrite('/api/wikis/team/inbox', {
      source: 'console',
      entity: 'payment-gateway',
      title: 'TLS note',
      body: 'Keep TLS keepalive at 60s.',
      kind: 'entity',
      confidence: 'medium',
      ref: 'tr-01',
    })).json() as any;
    expect(inboxRes.ok).toBe(true);
    expect(inboxRes.data.filename).toMatch(/\.md$/);

    // 10. POST /api/compile
    const compileRes = await (await postWrite('/api/compile', { wikiId: 'team', scanTraces: true })).json() as any;
    expect(compileRes.ok).toBe(true);
    expect(compileRes.data.status).toBe('completed');
    const commitSha = compileRes.data.commitSha as string;
    expect(commitSha).toMatch(/^[0-9a-f]{40}$/);

    // 3. GET /api/wikis/:wikiId/tree
    const treeRes = await (await fetch(`${baseUrl}/api/wikis/team/tree`)).json() as any;
    expect(treeRes.data.pages.some((p: any) => p.path === 'entities/payment-gateway.md')).toBe(true);

    // 4. GET /api/wikis/:wikiId/page (plus traversal rejection)
    expect((await fetch(`${baseUrl}/api/wikis/team/page?path=../../etc/passwd`)).status).toBe(403);
    const pageRes = await (await fetch(`${baseUrl}/api/wikis/team/page?path=entities/payment-gateway.md`)).json() as any;
    expect(pageRes.data.path).toBe('entities/payment-gateway.md');
    expect(pageRes.data.backlinks).toContain('index.md');

    // 5. GET /api/wikis/:wikiId/history
    const histRes = await (await fetch(`${baseUrl}/api/wikis/team/history?limit=10`)).json() as any;
    expect(histRes.data.commits.length).toBeGreaterThanOrEqual(2);

    // 6. GET /api/wikis/:wikiId/diff (plus strict SHA / flag-injection / unknown commit rejection)
    expect((await fetch(`${baseUrl}/api/wikis/team/diff?sha=--exec=id`)).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/wikis/team/diff?sha=deadbeef01234567`)).status).toBe(404);
    const diffRes = await (await fetch(`${baseUrl}/api/wikis/team/diff?sha=${commitSha}`)).json() as any;
    expect(diffRes.data.diff).toContain('payment-gateway');

    // 11. GET /api/traces
    const tracesRes = await (await fetch(`${baseUrl}/api/traces?mode=oncall&limit=10&offset=0`)).json() as any;
    expect(tracesRes.data.total).toBe(1);
    expect(tracesRes.data.items[0].traceId).toBe('tr-01');
    expect(JSON.stringify(tracesRes)).not.toContain('cli_001122334455');

    // 12. GET /api/traces/:traceId
    const traceOne = await (await fetch(`${baseUrl}/api/traces/tr-01`)).json() as any;
    expect(traceOne.data.traceId).toBe('tr-01');

    // 13. GET /api/traces/analytics
    const analytics = await (await fetch(`${baseUrl}/api/traces/analytics`)).json() as any;
    expect(analytics.data.totalTraces).toBe(1);
    expect(analytics.data.byMode.oncall).toBe(1);

    // 14. POST /api/traces/export (and reject redact: false)
    expect((await postWrite('/api/traces/export', { redact: false })).status).toBe(400);
    const expRes = await (await postWrite('/api/traces/export', { contributor: 'ci' })).json() as any;
    expect(expRes.data.format).toBe('botmux-trace-bundle');
    expect(expRes.data.redacted).toBe(true);

    // 15. POST /api/traces/import
    const impRes = await (await postWrite('/api/traces/import', expRes.data)).json() as any;
    expect(impRes.data).toEqual({
      imported: 1,
      skipped: 0,
      total: 1,
      envelopeVerified: true,
      claimsUnauthenticated: true,
    });

    // 16. POST /api/traces/:traceId/distill-eval
    const distillRes = await (await postWrite('/api/traces/tr-01/distill-eval')).json() as any;
    expect(distillRes.data.evalCase.sourceTraceId).toBe('tr-01');

    // 17. GET /api/loops
    const loopsRes = await (await fetch(`${baseUrl}/api/loops?status=active`)).json() as any;
    expect(loopsRes.data.items.length).toBeGreaterThanOrEqual(1);
    const teamLoop = loopsRes.data.items.find((l: any) => l.wikiId === 'team');
    const loopId = (teamLoop ?? loopsRes.data.items[0]).loopId as string;

    // 23. POST /api/settings/trust-level
    const trustRes = await (await postWrite('/api/settings/trust-level', { trustLevel: 'L1' })).json() as any;
    expect(trustRes.data.trustLevel).toBe('L1');

    // 19. GET /api/digest/preview
    const digestRes = await (await fetch(`${baseUrl}/api/digest/preview`)).json() as any;
    expect(digestRes.data.trustLevel).toBe('L1');
    expect(digestRes.data.allowed).toBe(true);
    expect(digestRes.data.cardJson).not.toBeNull();

    // Upstream: POST /card-actions (compatible with Botmux parsePluginCardActionResponse + idempotent)
    const caPayload = {
      schemaVersion: 1,
      eventId: 'ca-1',
      larkAppId: 'cli_001122334455',
      operator: { open_id: 'ou_001122334455' },
      context: { open_message_id: 'om_001122334455' },
      actionName: 'botmux.micro_feedback.snoozed',
      action: { name: null, value: {}, option: null, formValue: {} },
      microFeedback: {
        schemaVersion: 1,
        verdict: 'snoozed',
        targetId: loopId,
        snoozeMinutes: 60,
        idempotencyKey: 'a'.repeat(64),
      },
    };
    const ca1 = await (await fetch(`${baseUrl}/card-actions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cardToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(caPayload),
    })).json() as any;
    expect(ca1.ok).toBe(true);
    expect(ca1.duplicate).toBe(false);
    expect(ca1.verdict).toBe('snoozed');
    expect(() => parsePluginCardActionResponse(ca1)).not.toThrow();

    const ca2 = await (await fetch(`${baseUrl}/card-actions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cardToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(caPayload),
    })).json() as any;
    expect(ca2.duplicate).toBe(true);

    // 18. POST /api/loops/:loopId/feedback (corrected -> creates inbox note)
    const fbRes = await (await postWrite(`/api/loops/${encodeURIComponent(loopId)}/feedback`, {
      verdict: 'corrected',
      correctionText: 'Actually DNS timeout, not TLS.',
    })).json() as any;
    expect(fbRes.data.verdict).toBe('corrected');

    // 20. GET /api/proposals
    const propsRes = await (await fetch(`${baseUrl}/api/proposals?status=pending`)).json() as any;
    expect(propsRes.data.items.length).toBeGreaterThanOrEqual(1);
    const propId = propsRes.data.items[0].proposalId as string;

    // 21. POST /api/proposals/:proposalId/decision (never modifies bizRepo)
    const decRes = await (await postWrite(`/api/proposals/${propId}/decision`, {
      decision: 'approved',
      note: 'Looks good',
    })).json() as any;
    expect(decRes.data.status).toBe('approved');
    expect(decRes.data.patchPath).toBe(`patches/${propId}.patch`);
    expect(existsSync(join(tmp, 'state', decRes.data.patchPath))).toBe(true);
    expect(existsSync(join(bizRepo, propsRes.data.items[0].targetPath))).toBe(false);

    // 22. GET /api/business-repos
    const reposRes = await (await fetch(`${baseUrl}/api/business-repos`)).json() as any;
    expect(reposRes.data.repos.length).toBe(1);
    expect(reposRes.data.repos[0].skillsCount).toBe(1);

    // 24. GET /api/eval/cases
    const casesRes = await (await fetch(`${baseUrl}/api/eval/cases`)).json() as any;
    expect(casesRes.data.cases.length).toBe(1);

    // 27. POST /api/eval/run
    const evalRunRes = await (await postWrite('/api/eval/run', { wikiId: 'team' })).json() as any;
    expect(evalRunRes.data.caseCount).toBe(1);
    expect(evalRunRes.data.baselineLabel).toBe('empty-wiki');
    expect(evalRunRes.data.candidateLabel).toMatch(/^current-wiki \(/);
    expect(evalRunRes.data.skillsCompared).toBe(false);
    expect(evalRunRes.data.candidate.accuracy).toBeGreaterThanOrEqual(evalRunRes.data.baseline.accuracy);
    const runId = evalRunRes.data.runId as string;

    // 25. GET /api/eval/runs
    const runsRes = await (await fetch(`${baseUrl}/api/eval/runs`)).json() as any;
    expect(runsRes.data.runs.some((r: any) => r.runId === runId)).toBe(true);

    // 26. GET /api/eval/runs/:runId
    const runOne = await (await fetch(`${baseUrl}/api/eval/runs/${runId}`)).json() as any;
    expect(runOne.data.runId).toBe(runId);

    // 7. POST /api/wikis/:wikiId/rollback (clean tree first by removing correction inbox note)
    const rbInbox = (await (await fetch(`${baseUrl}/api/wikis/team/tree`)).json() as any).data.inbox;
    for (const n of rbInbox) {
      rmSync(join(wikiRoot, 'inbox', n.filename));
    }
    const rbRes = await (await postWrite('/api/wikis/team/rollback', { sha: commitSha })).json() as any;
    expect(rbRes.ok).toBe(true);
    expect(rbRes.data.lint.ok).toBe(true);
    expect(rbRes.data.newSha).not.toBe(commitSha);

    // Static web/ hosting & dotfile protection
    const htmlHttp = await fetch(`${baseUrl}/`);
    expect(htmlHttp.status).toBe(200);
    expect(htmlHttp.headers.get('content-type')).toContain('text/html');
    expect(htmlHttp.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(await htmlHttp.text()).toContain('console');

    const jsHttp = await fetch(`${baseUrl}/assets/app.js`);
    expect(jsHttp.status).toBe(200);
    expect(jsHttp.headers.get('content-type')).toContain('text/javascript');

    expect((await fetch(`${baseUrl}/.hidden`)).status).toBe(403);
    const { request: httpRequest } = await import('node:http');
    const rawTraversalStatus = await new Promise<number>((resStatus, rejStatus) => {
      const u = new URL(baseUrl);
      const r = httpRequest({ hostname: u.hostname, port: Number(u.port), path: '/%2e%2e/state/state.json' }, (resp) => {
        resp.resume();
        resStatus(resp.statusCode ?? 0);
      });
      r.on('error', rejStatus);
      r.end();
    });
    expect(rawTraversalStatus).toBe(403);
  });

  it('dynamically loads an external eval module when evalModulePath is provided', async () => {
    const extEvalPath = join(tmp, 'fake-eval.mjs');
    writeFileSync(extEvalPath, `
      export function createEvalEngine() {
        return {
          distillCase: () => ({ caseId: 'ext-1', schemaVersion: 1, createdAt: '', sourceTraceId: 't', mode: 'oncall', title: 'ext', tags: [], difficulty: 'easy', inputSignal: '', keyEvidence: [], expectedCheckpoints: [], referenceConclusion: '', baselineMetrics: { turnCount: 0, toolCallCount: 0, errorCount: 0 }, trustScore: 1 }),
          listCases: () => [],
          saveCase: () => {},
          deleteCase: () => false,
          computeAnalytics: () => ({ generatedAt: '', totalTraces: 42, byMode: { oncall: 42, general: 0 }, byStatus: {}, byContributor: [], byDay: [], avgTurns: 0, avgToolCalls: 0, errorRate: 0, topSkills: [], uncoveredTraces: 0, detourTraces: [], topKeywords: [], feedbackSummary: { accepted: 0, snoozed: 0, dismissed_noisy: 0, corrected: 0, noisyRate: 0 } }),
          runBenchmark: () => { throw new Error('unused'); },
          listRuns: () => [],
          getRun: () => null,
        };
      }
    `);
    const bridge = await loadEvalBridge({ evalDir: join(tmp, 'eval-ext'), stateDir: tmp, evalModulePath: extEvalPath });
    expect(bridge.isExternalModule).toBe(true);
    expect(bridge.engine.computeAnalytics([]).totalTraces).toBe(42);
    expect(readFileSync(extEvalPath, 'utf8')).toContain('createEvalEngine');
  });
});
