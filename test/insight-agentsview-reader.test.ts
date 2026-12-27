import { mkdtempSync, rmSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabaseSyncOrThrow, sqliteEngineAvailable } from '../src/services/sqlite-compat.js';
import {
  cleanTrajectoryTitle,
  extractBotmuxSessionIdFromAgentsView,
  extractBotNameFromMessage,
  getAgentsViewSessionTrajectory,
  getAgentsViewTrajectoryStatus,
  listAgentsViewTrajectorySessions,
  parseAgentsViewInsight,
  searchAgentsViewTrajectories,
  updateAntigravityConfigToml,
} from '../src/services/insight/agentsview-reader.js';
import { buildSafeInsightReport } from '../src/services/insight/report.js';
import { handleInsightsTrajectoryApi } from '../src/dashboard/insights-trajectory-api.js';

const tempDirs: string[] = [];

function createFixtureAgentsViewDb(): { dataDir: string; dshBotmuxId: string; agyBotmuxId: string } {
  const dataDir = mkdtempSync(join(tmpdir(), 'botmux-av-reader-'));
  tempDirs.push(dataDir);
  const dbPath = join(dataDir, 'sessions.db');
  const dshBotmuxId = '00000000-0000-4000-8000-000000000001';
  const agyBotmuxId = '00000000-0000-4000-8000-000000000002';
  const db = openDatabaseSyncOrThrow(dbPath);
  try {
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        project TEXT,
        machine TEXT,
        agent TEXT NOT NULL,
        first_message TEXT,
        display_name TEXT,
        started_at TEXT,
        ended_at TEXT,
        message_count INTEGER,
        user_message_count INTEGER,
        file_path TEXT,
        parent_session_id TEXT,
        total_output_tokens INTEGER,
        peak_context_tokens INTEGER,
        compaction_count INTEGER,
        tool_failure_signal_count INTEGER,
        health_grade TEXT,
        health_score INTEGER,
        cwd TEXT,
        git_branch TEXT,
        source_session_id TEXT
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        thinking_text TEXT,
        timestamp TEXT,
        has_thinking INTEGER DEFAULT 0,
        has_tool_use INTEGER DEFAULT 0,
        model TEXT,
        token_usage TEXT,
        context_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        is_system INTEGER DEFAULT 0,
        source_type TEXT
      );
      CREATE TABLE tool_calls (
        id INTEGER PRIMARY KEY,
        message_id INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        tool_name TEXT,
        category TEXT,
        tool_use_id TEXT,
        input_json TEXT,
        result_content_length INTEGER,
        result_content TEXT,
        file_path TEXT,
        call_index INTEGER,
        observed_outcome TEXT
      );
    `);

    const dshAvId = `deepseek-harness:session-${dshBotmuxId}`;
    db.prepare(`
      INSERT INTO sessions VALUES (
        ?, 'demo-proj', 'host-1', 'deepseek-harness',
        '<botmux_identity>你是飞书群机器人「研发助手」</botmux_identity><user_message>检查单测失败原因</user_message>',
        '<botmux_identity>', '2026-12-26T10:00:00.000Z', '2026-12-26T10:02:00.000Z',
        3, 1, '/home/u/.dsh/sessions/demo/session-${dshBotmuxId}/session.v4.jsonl.zstd',
        NULL, 1200, 48000, 1, 1, 'B', 84, '/work/demo-proj', 'main', ?
      )
    `).run(dshAvId, dshBotmuxId);

    db.prepare(`
      INSERT INTO messages VALUES
        (1, ?, 0, 'user', '<user_message>检查单测失败原因</user_message>', '', '2026-12-26T10:00:01.000Z', 0, 0, '', NULL, 0, 0, 0, 'user'),
        (2, ?, 1, 'assistant', '先运行测试定位报错。', '思考：先跑 bash 检查，注意别暴露 sk-abcdef1234567890', '2026-12-26T10:00:05.000Z', 1, 1, 'deepseek-v4', '{"input_tokens":1200,"cache_read_input_tokens":40800,"cache_creation_input_tokens":0,"output_tokens":600}', 42000, 600, 0, 'assistant'),
        (3, ?, 2, 'assistant', '已定位到断言错误并修复。', '', '2026-12-26T10:01:30.000Z', 0, 1, 'deepseek-v4', '{"input_tokens":1500,"cache_read_input_tokens":46500,"cache_creation_input_tokens":0,"output_tokens":600}', 48000, 600, 0, 'assistant')
    `).run(dshAvId, dshAvId, dshAvId);

    db.prepare(`
      INSERT INTO tool_calls VALUES
        (10, 2, ?, 'bash', 'Bash', 'call_1', '{"command":"npm test","api_key":"json-secret-key-999","password":"json-password-999","env":"BOTMUX_API_TOKEN=supersecret123"}', 32, 'Command exited with code 1', NULL, 0, 'error'),
        (11, 3, ?, 'edit_file', 'Edit', 'call_2', '{"path":"/work/demo-proj/src/foo.ts"}', 12, 'ok', '/work/demo-proj/src/foo.ts', 0, 'ok')
    `).run(dshAvId, dshAvId);

    const agyAvId = 'antigravity-cli:00000000-0000-4000-8000-000000000003';
    db.prepare(`
      INSERT INTO sessions VALUES (
        ?, 'demo-proj', 'host-1', 'antigravity-cli',
        '<identity><name>分析助手</name></identity><user_message>查看轨迹方案</user_message>',
        '查看轨迹方案', '2026-12-26T11:00:00.000Z', '2026-12-26T11:05:00.000Z',
        2, 1, ?, NULL, 2400, 64000, 0, 0, 'A', 95, '/work/demo-proj', 'main', '00000000-0000-4000-8000-000000000003'
      )
    `).run(
      agyAvId,
      `/home/u/.gemini/antigravity-cli/botmux-terminal/${agyBotmuxId}/conversations/00000000-0000-4000-8000-000000000003.db`,
    );

    db.prepare(`
      INSERT INTO sessions VALUES (
        'claude:personal-non-botmux-1', 'personal-proj', 'host-1', 'claude',
        'personal local session', 'personal local session', '2026-12-26T12:00:00.000Z', '2026-12-26T12:05:00.000Z',
        1, 1, '/home/u/.claude/projects/personal/personal-non-botmux-1.jsonl', NULL, 100, 5000, 0, 0, 'A', 99, '/work/personal', 'main', 'personal-non-botmux-1'
      )
    `).run();

    db.prepare(`
      INSERT INTO messages VALUES
        (20, ?, 0, 'user', '<user_message>查看轨迹方案</user_message>', '', '2026-12-26T11:00:01.000Z', 0, 0, '', NULL, 0, 0, 0, 'user'),
        (21, ?, 1, 'assistant', '可以原生接入。', '分析多工具轨迹采集方案', '2026-12-26T11:00:10.000Z', 1, 0, 'gemini-4-neon', NULL, 64000, 2400, 0, 'assistant')
    `).run(agyAvId, agyAvId);
  } finally {
    db.close();
  }
  return { dataDir, dshBotmuxId, agyBotmuxId };
}

function invokeApi(
  method: string,
  path: string,
  deps: Parameters<typeof handleInsightsTrajectoryApi>[3],
): Promise<{ handled: boolean; status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = Readable.from([]) as unknown as IncomingMessage;
    req.method = method;
    req.url = path;
    req.headers = {};
    let status = 200;
    let raw = '';
    const res = {
      writeHead(code: number) { status = code; return this; },
      end(chunk?: string | Buffer) {
        if (chunk) raw += String(chunk);
        resolve({ handled: true, status, body: raw ? JSON.parse(raw) : null });
      },
    } as unknown as ServerResponse;

    handleInsightsTrajectoryApi(req, res, new URL(`http://127.0.0.1${path}`), deps)
      .then(handled => {
        if (!handled) resolve({ handled: false, status: 0, body: null });
      })
      .catch(reject);
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('agentsview-reader pure helpers', () => {
  it('updates [agents.antigravity-cli] dirs in config.toml idempotently while preserving custom dirs and other sections', () => {
    const input = '[agents.claude]\ndirs = ["/a"]\n\n[agents.antigravity-cli]\ndirs = [\n  "/custom/user-agy",\n  "/root/botmux-terminal/stale",\n]\nextra = true\n\n[custom]\nx = 1\n';
    const next = updateAntigravityConfigToml(input, ['/root', '/root/botmux-terminal/s1']);
    expect(next).toContain('[agents.claude]');
    expect(next).toContain('extra = true');
    expect(next).toContain('[custom]');
    expect(next).toContain('/custom/user-agy');
    expect(next).not.toContain('/root/botmux-terminal/stale');
    expect(next).toContain('/root/botmux-terminal/s1');
    expect(updateAntigravityConfigToml(next, ['/root', '/root/botmux-terminal/s1'])).toBe(next);
  });

  it('extracts deterministic botmux session IDs across dsh, omp, and antigravity-cli', () => {
    expect(extractBotmuxSessionIdFromAgentsView(
      'deepseek-harness:session-00000000-0000-4000-8000-000000000011',
      '/home/u/.dsh/sessions/p/session-00000000-0000-4000-8000-000000000011/session.v4.jsonl.zstd',
    )).toBe('00000000-0000-4000-8000-000000000011');

    expect(extractBotmuxSessionIdFromAgentsView(
      'omp:00000000-0000-4000-8000-000000000012',
      '/home/u/.omp/agent/sessions/botmux/00000000-0000-4000-8000-000000000013/2026-12-23.jsonl',
    )).toBe('00000000-0000-4000-8000-000000000013');

    expect(extractBotmuxSessionIdFromAgentsView(
      'antigravity-cli:00000000-0000-4000-8000-000000000014',
      '/home/u/.gemini/antigravity-cli/botmux-terminal/00000000-0000-4000-8000-000000000015/conversations/00000000-0000-4000-8000-000000000014.db',
    )).toBe('00000000-0000-4000-8000-000000000015');
  });

  it('cleans XML envelope boilerplate and extracts bot names', () => {
    const prompt = '<botmux_routing>noise</botmux_routing><identity><name>测试Bot</name></identity><user_message>\n排查报错\n</user_message>';
    expect(cleanTrajectoryTitle(prompt, '<role context="team">')).toBe('排查报错');
    expect(extractBotNameFromMessage(prompt)).toBe('测试Bot');
    expect(cleanTrajectoryTitle('<role context="team" chat_id="oc_1">', '<role cont')).toBe('(Botmux 会话)');
  });
});

describe.skipIf(!sqliteEngineAvailable())('agentsview-reader SQLite integration & Dashboard API', () => {
  it('parses dsh sessions into native InsightParseResult and populates buildSafeInsightReport fallback', () => {
    const { dataDir, dshBotmuxId } = createFixtureAgentsViewDb();
    const parsed = parseAgentsViewInsight({ sessionId: dshBotmuxId, cliId: 'dsh' }, { dataDir });
    expect(parsed).not.toBeNull();
    expect(parsed!.spans).toHaveLength(2);
    expect(parsed!.spans[0]).toMatchObject({ tool: 'bash', phase: 'run', status: 'error' });
    expect(parsed!.spans[1]).toMatchObject({ tool: 'edit_file', phase: 'edit', status: 'ok' });
    expect(parsed!.turnPrompts?.[0]?.text).toContain('检查单测失败原因');
    expect(parsed!.turnContext?.[0]?.contextTokens).toBe(48000);
    expect(parsed!.turnContext?.[0]?.inputTokens).toBe(1500);
    expect(parsed!.turnContext?.[0]?.cacheReadTokens).toBe(46500);
    expect(parsed!.compactions).toBe(1);

    const prevEnv = process.env.AGENTSVIEW_DATA_DIR;
    process.env.AGENTSVIEW_DATA_DIR = dataDir;
    try {
      const report = buildSafeInsightReport({ sessionId: dshBotmuxId, cliId: 'dsh', cwd: '/work/demo-proj' }, { detail: 'spans' });
      expect(report.status).toBe('ok');
      expect(report.agg.totalSpans).toBe(2);
      expect(report.agg.failedSpans).toBe(1);
      expect(report.spans).toHaveLength(2);
    } finally {
      if (prevEnv === undefined) delete process.env.AGENTSVIEW_DATA_DIR;
      else process.env.AGENTSVIEW_DATA_DIR = prevEnv;
    }
  });

  it('scrubs secrets in thinking and tool inputs when serving full trajectory detail', () => {
    const { dataDir, dshBotmuxId, agyBotmuxId } = createFixtureAgentsViewDb();
    const detail = getAgentsViewSessionTrajectory(dshBotmuxId, { dataDir });
    expect(detail.found).toBe(true);
    expect(detail.session?.botmuxSessionId).toBe(dshBotmuxId);
    expect(detail.session?.botmux?.botName).toBe('研发助手');
    expect(detail.thinkingCount).toBe(1);
    expect(detail.toolCallTotal).toBe(2);
    expect(detail.messages[1]?.thinkingText).not.toContain('sk-abcdef1234567890');
    expect(detail.messages[1]?.thinkingText).toContain('<redacted>');
    expect(detail.messages[1]?.toolCalls[0]?.inputJson).not.toContain('supersecret123');
    expect(detail.messages[1]?.toolCalls[0]?.inputJson).not.toContain('json-secret-key-999');
    expect(detail.messages[1]?.toolCalls[0]?.inputJson).not.toContain('json-password-999');
    expect(detail.aggregates.byTool.map(x => x.toolName)).toEqual(['bash', 'edit_file']);

    const agyDetail = getAgentsViewSessionTrajectory(agyBotmuxId, { dataDir });
    expect(agyDetail.found).toBe(true);
    expect(agyDetail.session?.agent).toBe('antigravity-cli');
    expect(agyDetail.session?.botmuxSessionId).toBe(agyBotmuxId);

    const searchRes = searchAgentsViewTrajectories('轨迹采集方案', { dataDir });
    expect(searchRes.results).toHaveLength(1);
    expect(searchRes.results[0]?.snippet).toContain('[Thinking]');
  });

  it('enforces canManageHost fail-closed auth on /api/insights/trajectory/* routes', async () => {
    const { dataDir, dshBotmuxId } = createFixtureAgentsViewDb();
    const denied = await invokeApi('GET', '/api/insights/trajectory/status', {
      canManageHost: false,
      listSessions: () => [],
      agentsViewPaths: { dataDir },
    });
    expect(denied.handled).toBe(true);
    expect(denied.status).toBe(403);

    const statusResp = await invokeApi('GET', '/api/insights/trajectory/status', {
      canManageHost: true,
      listSessions: () => [],
      agentsViewPaths: { dataDir },
    });
    expect(statusResp.status).toBe(200);
    expect(statusResp.body.totalSessions).toBe(3);

    // SQL LIKE wildcard `%` must NOT match arbitrary sessions
    const wildcard = await invokeApi('GET', '/api/insights/trajectory/by-session/%25', {
      canManageHost: true,
      listSessions: () => [],
      agentsViewPaths: { dataDir },
    });
    expect(wildcard.status).toBe(200);
    expect(wildcard.body.found).toBe(false);

    // Non-owner co-manager is restricted to Botmux-linked sessions and cannot POST /sync
    const coMgrList = await invokeApi('GET', '/api/insights/trajectory/sessions', {
      canManageHost: true,
      isHostOwner: false,
      listSessions: () => [],
      agentsViewPaths: { dataDir },
    });
    expect(coMgrList.status).toBe(200);
    expect(coMgrList.body.sessions.every((s: any) => Boolean(s.botmux))).toBe(true);

    const coMgrPersonal = await invokeApi('GET', '/api/insights/trajectory/by-session/claude:personal-non-botmux-1', {
      canManageHost: true,
      isHostOwner: false,
      listSessions: () => [],
      agentsViewPaths: { dataDir },
    });
    expect(coMgrPersonal.status).toBe(403);
    expect(coMgrPersonal.body.error).toBe('host_owner_required');

    const coMgrSync = await invokeApi('POST', '/api/insights/trajectory/sync', {
      canManageHost: true,
      isHostOwner: false,
      enforceCsrf: () => true,
      listSessions: () => [],
      agentsViewPaths: { dataDir },
    });
    expect(coMgrSync.status).toBe(403);
    expect(coMgrSync.body.error).toBe('host_owner_required');

    const bySession = await invokeApi('GET', `/api/insights/trajectory/by-session/${dshBotmuxId}`, {
      canManageHost: true,
      listSessions: () => [{ sessionId: dshBotmuxId, botName: '实时名称Bot', title: '实时标题' }],
      agentsViewPaths: { dataDir },
    });
    expect(bySession.status).toBe(200);
    expect(bySession.body.found).toBe(true);
    expect(bySession.body.session.botmux.botName).toBe('实时名称Bot');
    expect(bySession.body.session.cleanTitle).toBe('实时标题');

    const listed = listAgentsViewTrajectorySessions({ dataDir, botmuxOnly: true });
    expect(listed.total).toBe(2);
    expect(getAgentsViewTrajectoryStatus({ dataDir }).available).toBe(true);

    // Malformed percent-encoding returns 400 instead of throwing 500
    const badId = await invokeApi('GET', '/api/insights/trajectory/by-session/%zz', {
      canManageHost: true,
      listSessions: () => [],
      agentsViewPaths: { dataDir },
    });
    expect(badId.status).toBe(400);
    expect(badId.body.error).toBe('bad_session_id');

    // POST /sync fails closed when CSRF guard is absent or returns false
    const missingCsrf = await invokeApi('POST', '/api/insights/trajectory/sync', {
      canManageHost: true,
      listSessions: () => [],
      agentsViewPaths: { dataDir },
    });
    expect(missingCsrf.status).toBe(403);
    expect(missingCsrf.body.error).toBe('missing_csrf');

    let csrfChecked = false;
    const rejectedCsrf = await invokeApi('POST', '/api/insights/trajectory/sync', {
      canManageHost: true,
      enforceCsrf: () => { csrfChecked = true; return false; },
      listSessions: () => [],
      agentsViewPaths: { dataDir },
    });
    expect(csrfChecked).toBe(true);
    expect(rejectedCsrf.status).toBe(403);
  });
});
